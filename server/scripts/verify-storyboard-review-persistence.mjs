// 真实UI形状的审核证明/扫描回写验证。所有写入限完整DB副本，无模型或外网。
// node server/scripts/verify-storyboard-review-persistence.mjs --db <snapshot.db> --episode <id>
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const option = (key) => { const i = process.argv.indexOf(key); return i >= 0 ? process.argv[i + 1] : null }
assert(option('--db') && option('--episode'), '必须显式提供只读源快照 --db 和 --episode')
const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const generated = path.join(serverDir, 'generated')
fs.mkdirSync(generated, { recursive: true })
const dir = fs.mkdtempSync(path.join(generated, 'review-proof-verify-'))
const source = path.resolve(option('--db'))
const copy = path.join(dir, 'data.db')
assert.notEqual(source, copy)
for (const suffix of ['', '-wal', '-shm']) if (fs.existsSync(source + suffix)) fs.copyFileSync(source + suffix, copy + suffix)
process.env.DB_PATH = copy
globalThis.fetch = () => { throw new Error('验证禁止网络请求') }
const { query, queryOne, execute, getDB } = await import('../db.js')
const { loadStoryboardReviewContext, scopeForStoryboardScene, semanticStateForStoredShot, persistStoryboardReviewProofs } = await import('../ai/storyboardReviewPersistence.js')
const { createManualReviewProof, semanticSourceFingerprint, storyboardReviewShotFingerprint } = await import('../ai/storyboardSemanticReview.js')
const { validateScriptBeatContract } = await import('../ai/scriptBeatCoverage.js')
const { mergeMasterIntoEpisodeCharacters } = await import('../characterLibrary.js')
const { loadEpisodeBeats } = await import('../ai/scriptBeatFacts.js')
const { applyContractScan } = await import('../routes/storyboardScan.js')
const episodeId = Number(option('--episode'))
const checks = []
try {
  const ctx = loadStoryboardReviewContext(episodeId)
  assert(ctx)
  const rows = query(`SELECT s.*,ss.scene_number,ss.script_scene_id FROM shots s JOIN storyboard_scenes ss ON ss.id=s.storyboard_scene_id
    WHERE ss.episode_id=? ORDER BY ss.scene_number,s.start_time,s.id`, [episodeId])
  assert(rows.length, '源快照必须包含真实镜头')
  const generationAssets = {
    characters: mergeMasterIntoEpisodeCharacters(query('SELECT name,name_en,description,appearance,description_en,description_en_source_fp,image_url,project_character_id,performance_profile FROM characters WHERE episode_id=?', [episodeId])),
    scenes: query('SELECT id,title AS name,title_en,summary AS description,summary_en,image_url,prop_names,lighting_en,spatial_context,space_type,space_evidence FROM scenes WHERE episode_id=?', [episodeId]),
    props: query('SELECT name,name_en,description,description_en,image_url,owner FROM props WHERE episode_id=?', [episodeId]),
  }
  const episodeBeats = loadEpisodeBeats(episodeId).beats
  for (const row of rows) {
    const scope = scopeForStoryboardScene(ctx, row)
    assert(scope)
    const scriptScene = ctx.scriptScenes.find((scene) => scene.id === row.script_scene_id)
    assert(scriptScene)
    const generationScope = { text: scriptScene.source_text, beats: episodeBeats.filter((beat) => beat.stableKey === scriptScene.stable_key) }
    assert.equal(semanticSourceFingerprint(scope, ctx.assets), semanticSourceFingerprint(generationScope, generationAssets), '生成/GET源指纹不一致')
    const temporary = scopeForStoryboardScene({ ...ctx, beats: [] }, row)
    assert.equal(semanticSourceFingerprint(scope, ctx.assets), semanticSourceFingerprint(temporary, ctx.assets), '持久/临时拍点指纹不一致')
  }
  checks.push('真实镜头的生成资产/GET资产、持久/临时拍点源指纹一致')

  const oldIssues = rows.map((row) => JSON.parse(row.contract_issues_json || '{}'))
  const entries = rows.map((row) => ({ shotId: row.id, proof: createManualReviewProof(row, { scope: scopeForStoryboardScene(ctx, row), assets: ctx.assets }) }))
  assert.equal(persistStoryboardReviewProofs(episodeId, entries).updated.length, rows.length)
  assert.equal(persistStoryboardReviewProofs(episodeId, [{ shotId: rows[0].id }]).rejected.length, 1)
  for (const [index, row] of rows.entries()) {
    const saved = queryOne('SELECT * FROM shots WHERE id=?', [row.id])
    const savedIssues = JSON.parse(saved.contract_issues_json)
    assert.deepEqual(savedIssues.errors, oldIssues[index].errors)
    assert.deepEqual(savedIssues.warnings, oldIssues[index].warnings)
    assert.equal(semanticStateForStoredShot(saved, ctx).status, 'pass')
    assert.equal(storyboardReviewShotFingerprint(saved), storyboardReviewShotFingerprint(row), '保存证明改变创作指纹')
  }
  const scan = applyContractScan(episodeId)
  assert.equal(scan.semanticSummary.pass, rows.length)
  for (const row of rows) assert(JSON.parse(queryOne('SELECT contract_issues_json FROM shots WHERE id=?', [row.id]).contract_issues_json).semanticReview, '扫描丢失证明')
  checks.push('真实保存shape证明落库/重读有效，扫描保留证明和原有错误建议')

  const currentShot = queryOne('SELECT * FROM shots WHERE id=?', [rows[0].id])
  const uncertain = { ...entries[0].proof, reviewer: 'model', status: 'uncertain' }
  assert.equal(persistStoryboardReviewProofs(episodeId, [{ shotId: currentShot.id, semanticReview: uncertain }]).updated.length, 1)
  assert.equal(applyContractScan(episodeId).semanticSummary.uncertain, 1)
  assert.equal(persistStoryboardReviewProofs(episodeId, [{ shotId: currentShot.id }], { manual: true }).updated.length, 1)
  const conflict = { ...entries[0].proof, reviewer: 'model', status: 'clear-conflict' }
  assert.equal(persistStoryboardReviewProofs(episodeId, [{ shotId: currentShot.id, proof: conflict }]).updated.length, 1)
  const conflicted = applyContractScan(episodeId)
  assert.equal(conflicted.semanticSummary.clearConflict, 1)
  assert(conflicted.result.errors.some((issue) => issue.code === 'SEMANTIC_REVIEW_CONFLICT'))
  assert.equal(persistStoryboardReviewProofs(episodeId, [{ shotId: currentShot.id }], { manual: true }).rejected.length, 1)
  execute('UPDATE shots SET action_note=? WHERE id=?', [currentShot.action_note + ' 角色保持现有位置。', currentShot.id])
  assert.equal(applyContractScan(episodeId).semanticSummary.stale, 1)
  assert.equal(persistStoryboardReviewProofs(episodeId, [entries[0]]).rejected.length, 1)
  assert.equal(persistStoryboardReviewProofs(episodeId, [{ shotId: currentShot.id }], { manual: true }).updated.length, 1)
  checks.push('uncertain人工确认出口；明确冲突不静默覆盖；旧证明不能写入已改正文')

  const nonTiming = rows.at(-1)
  execute("UPDATE shots SET timing_plan_json='',contract_issues_json=? WHERE id=?", [JSON.stringify({ errors: [], warnings: [] }), nonTiming.id])
  assert.equal(persistStoryboardReviewProofs(episodeId, [{ shotId: nonTiming.id }], { manual: true }).updated.length, 1)
  const nonTimingSaved = queryOne('SELECT * FROM shots WHERE id=?', [nonTiming.id])
  assert.equal(nonTimingSaved.timing_plan_json, '')
  assert.equal(semanticStateForStoredShot(nonTimingSaved, ctx).status, 'pass')
  const noProof = { ...nonTimingSaved, contract_issues_json: '{}' }
  assert.equal(semanticStateForStoredShot(noProof, ctx).status, 'not_checked')
  checks.push('无timing导入只存contract证明，未审核旧稿不产生模型调用或假通过')

  const prop = queryOne('SELECT id,description FROM props WHERE episode_id=? ORDER BY id LIMIT 1', [episodeId])
  assert(prop, '真实样本需有道具资产以验证权威来源变化')
  execute('UPDATE props SET description=? WHERE id=?', [prop.description + ' 核对来源已变更。', prop.id])
  const changedContext = loadStoryboardReviewContext(episodeId)
  assert.equal(semanticStateForStoredShot(queryOne('SELECT * FROM shots WHERE id=?', [rows[1].id]), changedContext).status, 'stale')
  assert.equal(persistStoryboardReviewProofs(episodeId, [entries[1]]).rejected.length, 1)
  execute('UPDATE props SET description=? WHERE id=?', [prop.description, prop.id])
  checks.push('写证明时重新核当前资产来源，拒收旧sourceFp；缺少proof不清空现有证明')

  const facts = [{ id: 1, ordinal: 1, reviewStatus: 'confirmed', kind: 'action', sourceText: '甲扬手', requirements: [{ factId: 'f1', kind: 'action', type: '扬手', subject: '甲', evidence: '甲扬手' }] },
    { id: 2, ordinal: 2, reviewStatus: 'confirmed', kind: 'action', sourceText: '乙垂手', requirements: [{ factId: 'f1', kind: 'action', type: '垂手', subject: '乙', evidence: '乙垂手' }] }]
  const baseShot = { id: 1, shot_number: '1-1', characters: '["甲","乙"]', action_note: '甲扬手；乙垂手',
    character_presence_json: '[{"name":"甲","mode":"full"},{"name":"乙","mode":"full"}]',
    shot_fact_bindings_json: '[{"factId":"f1","carrier":"actionNote","evidence":"甲扬手"}]' }
  const bindingRows = [{ shotId: 1, beatId: 1 }, { shotId: 1, beatId: 2 }]
  assert(validateScriptBeatContract({ beats: facts, bindings: bindingRows, shots: [baseShot] }).errors.some((issue) => issue.code === 'SCRIPT_FACT_SOURCE_AMBIGUOUS'))
  const qualified = { ...baseShot, shot_fact_bindings_json: JSON.stringify([{ beatId: 1, factId: 'f1', carrier: 'actionNote', evidence: '甲扬手' },
    { beatId: 2, factId: 'f1', carrier: 'actionNote', evidence: '乙垂手' }]) }
  assert(!validateScriptBeatContract({ beats: facts, bindings: bindingRows, shots: [qualified] }).errors.some((issue) => /^SCRIPT_FACT_/.test(issue.code)))
  checks.push('扫描读侧复合事实身份；两拍f1不再被同一声明冒领')
  console.log(JSON.stringify({ ok: true, shots: rows.length, checks, productionWrites: 0, modelCalls: 0 }, null, 2))
} finally {
  getDB().close()
  assert.equal(path.dirname(path.resolve(dir)), path.resolve(generated))
  fs.rmSync(dir, { recursive: true, force: true })
}
