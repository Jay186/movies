// 仅验证语义复核管道/证据/指纹；模型全部显式mock，不把mock当作真实语义判断能力。
// 真实UI九镜回放：node server/scripts/verify-storyboard-semantic-review.mjs --source <source.json>
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { prepareStoryboardSource, reviewDirectorPlan, reviewCreativeScene, reviewProofForShot,
  semanticReviewStatus, semanticSourceFingerprint, validateDirectorSourceBindings } from '../ai/storyboardSemanticReview.js'
import { storyboardReviewShotFingerprint, createManualReviewProof } from '../ai/storyboardSemanticReview.js'
import { parseBeatFactCandidates, sanitizeFacts } from '../ai/scriptBeatFactCore.js'
import { normalizeFactBindings } from '../ai/shotSemantics.js'
import { ensureRegenerationPlan } from '../ai/storyboardPlanRepair.js'
import { validateDirectorDialogue } from '../ai/storyboardDirectorPlan.js'

const originalFetch = globalThis.fetch
globalThis.fetch = () => { throw new Error('验证禁止外部网络请求') }
const checks = []
const check = (label) => checks.push(label)
const scope = { text: '甲抬起右手，乙轻轻碰到甲的手背。', beats: [
  { id: 10, ordinal: 1, kind: 'action', sourceText: '甲抬起右手，乙轻轻碰到甲的手背。', facts: [], reviewStatus: 'auto' },
] }
const assets = { characters: [{ name: '甲', description: '圆弧小短手，无分指。' }, { name: '乙', description: '白色小圆尾巴。' }], scenes: [], props: [] }
const shot = { shotNumber: '1-1', scriptSpan: scope.text, scriptBeatIds: [10], characters: ['甲', '乙'],
  description: '甲的手在画面中央，乙在右侧。', actionNote: '甲扬手，乙的小短手轻落在甲的手背上。',
  initialState: [{ name: '甲', posture: 'standing' }, { name: '乙', posture: 'standing' }],
  finalState: [{ name: '甲', posture: 'standing' }, { name: '乙', posture: 'standing' }],
  timingPlan: { version: 1, events: [{ id: 'touch', kind: 'action', phase: 'execution', after: [], offsetSeconds: 0, durationSeconds: 2,
    visibleEvidence: '乙碰到甲手背', subjects: ['乙'], sourceRefs: [{ beatOrdinal: 1 }] }], tailHoldSeconds: 0, tailReason: '' } }
const parsedEmpty = { beats: [{ ordinal: 1, facts: [], emptyReason: 'mock显式空结果，用于检验空基线状态' }] }
const pass = (messages) => {
  const payload = JSON.parse(messages[1].content)
  return { verdict: 'pass', reviewedShots: payload.candidate.shots.map((row) => row.shotNumber), issues: [] }
}
const complete = async (messages, options) => options.usageContext.task === 'storyboard-source-prepare' ? JSON.stringify(parsedEmpty) : JSON.stringify(pass(messages))

try {
  const originalScope = structuredClone(scope)
  const baseline = await prepareStoryboardSource(scope, { complete, assets })
  assert.equal(baseline.status, 'prepared')
  assert.equal(baseline.beats[0].baselineStatus, 'prepared-empty')
  assert.equal(baseline.beats[0].reviewStatus, 'auto')
  assert.deepEqual(scope, originalScope)
  const missing = await prepareStoryboardSource(scope, { assets })
  assert.equal(missing.status, 'unprepared')
  assert.throws(() => parseBeatFactCandidates({ beats: [] }, scope.beats), /未覆盖/)
  assert.throws(() => parseBeatFactCandidates({ beats: [{ ordinal: 1, facts: [] }] }, scope.beats), /说明/)
  assert.throws(() => parseBeatFactCandidates({ beats: [parsedEmpty.beats[0], parsedEmpty.beats[0]] }, scope.beats), /重复/)
  const fixed = { ...scope, beats: [{ ...scope.beats[0], reviewStatus: 'confirmed', facts: [] }] }
  const confirmed = await prepareStoryboardSource(fixed, { assets, complete: () => { throw new Error('不应重抽用户已确认事实') } })
  assert.equal(confirmed.beats[0].baselineStatus, 'confirmed')
  check('未准备、明确空、已确认三态；候选不写原对象、不冒充confirmed')

  const validFact = { factId: 'f1', kind: 'action', type: '抬手', subject: '甲', evidence: '甲抬起右手' }
  assert.equal(sanitizeFacts(scope.beats[0], [validFact]).facts.length, 1)
  assert.equal(sanitizeFacts(scope.beats[0], [{ ...validFact, evidence: '原文不存在' }]).dropped, 1)
  const beatFacts = [{ id: 10, ordinal: 1, facts: [validFact] }, { id: 11, ordinal: 2, facts: [{ ...validFact, subject: '乙' }] }]
  const bare = { factId: 'f1', carrier: 'actionNote', evidence: '甲扬手' }
  assert.equal(normalizeFactBindings([bare], { beatFacts, fields: { actionNote: shot.actionNote } }).bindings.length, 0)
  assert(normalizeFactBindings([bare], { beatFacts, fields: { actionNote: shot.actionNote } }).errors.some((e) => e.includes('多个拍点')))
  const qualified = normalizeFactBindings([{ ...bare, beatId: 10 }], { beatFacts, fields: { actionNote: shot.actionNote } })
  assert.equal(qualified.errors.length, 0)
  assert.equal(qualified.bindings[0].beatId, 10)
  assert.equal(normalizeFactBindings([bare], { beatFacts: [beatFacts[0]], fields: { actionNote: shot.actionNote } }).errors.length, 0)
  check('跨拍f1碰撞拒绝、限定beatId通过、旧唯一裸引用兼容')

  const plan = await reviewDirectorPlan(scope, [{ shots: [shot] }], assets,
    { complete, sourceBaseline: baseline, requireEventBindings: true })
  assert.equal(plan.verdict, 'pass')
  assert.deepEqual(validateDirectorSourceBindings(scope, [{ shots: [shot] }], { required: true }), [])
  const wrongRef = structuredClone(shot)
  wrongRef.timingPlan.events[0].sourceRefs[0].beatOrdinal = 99
  assert.equal((await reviewDirectorPlan(scope, [{ shots: [wrongRef] }], assets,
    { complete, sourceBaseline: baseline, requireEventBindings: true })).verdict, 'clear-conflict')
  const proofResult = await reviewCreativeScene(scope, { shots: [shot] }, assets, { complete, sourceBaseline: baseline })
  const proof = reviewProofForShot(shot, proofResult)
  assert(proof)
  const stamped = { ...shot, semanticReview: proof }
  assert.equal(semanticReviewStatus(stamped, { scope, assets }).status, 'pass')
  assert.equal(semanticReviewStatus(stamped).sourceChecked, false)
  assert.equal(semanticReviewStatus({ ...stamped, actionNote: shot.actionNote + '额外动作' }, { scope, assets }).status, 'stale')
  assert.equal(semanticReviewStatus({ ...stamped, goal: '改变表演目标' }, { scope, assets }).status, 'stale')
  assert.equal(semanticReviewStatus({ ...stamped, purpose: '改变叙事任务' }, { scope, assets }).status, 'stale')
  assert.equal(semanticReviewStatus({ ...stamped, colorLighting: '光色已变' }, { scope, assets }).status, 'stale')
  assert.equal(semanticReviewStatus({ ...stamped, humanVoice: '轻轻呼气' }, { scope, assets }).status, 'stale')
  const changedAssets = structuredClone(assets)
  changedAssets.characters[0].description += '戴帽子。'
  assert.equal(semanticReviewStatus(stamped, { scope, assets: changedAssets }).status, 'stale')
  assert.equal(semanticReviewStatus({ ...shot, contract_issues_json: JSON.stringify({ semanticReview: proof }) }, { scope, assets }).status, 'pass')
  assert.equal(semanticReviewStatus({ ...shot, timingPlan: { ...shot.timingPlan, semanticReview: proof } }, { scope, assets }).status, 'pass')
  assert.equal(semanticReviewStatus({ ...shot, semanticReview: reviewProofForShot(shot, plan) }, { scope, assets }).status, 'not_checked')
  assert.equal(semanticSourceFingerprint(scope, assets), baseline.sourceFp)
  const humanProof = createManualReviewProof(shot, { scope, assets })
  assert.equal(humanProof.reviewer, 'human')
  assert.equal(semanticReviewStatus({ ...shot, semanticReview: humanProof }, { scope, assets }).reviewer, 'human')
  assert.equal(semanticReviewStatus({ ...shot, actionNote: '内容已变', semanticReview: humanProof }, { scope, assets }).status, 'stale')
  assert.throws(() => createManualReviewProof(shot), /缺少/)
  check('来源绑定与proof；正文/资产变更过期，plan证明不冒充creative通过')

  const ungrounded = await reviewCreativeScene(scope, { shots: [shot] }, assets, { sourceBaseline: baseline,
    complete: () => ({ verdict: 'clear-conflict', reviewedShots: ['1-1'], issues: [{ shotNumber: '1-1', field: 'shots[0].description', code: 'X',
      message: '伪造的冲突', sourceEvidence: { ref: 'script', quote: '原文没有这句话' }, candidateEvidence: { field: 'shots[0].description', quote: '甲' } }] }) })
  assert.equal(ungrounded.verdict, 'uncertain')
  const uncovered = await reviewCreativeScene(scope, { shots: [shot] }, assets,
    { sourceBaseline: baseline, complete: () => ({ verdict: 'pass', reviewedShots: [], issues: [] }) })
  assert.equal(uncovered.verdict, 'uncertain')
  const unavailable = await reviewCreativeScene(scope, { shots: [shot] }, assets,
    { sourceBaseline: baseline, complete: () => { throw new Error('mock模型不可用') } })
  assert.equal(unavailable.verdict, 'uncertain')
  check('伪造来源、漏审镜头、模型不可用均不放行')

  // 更名与同义动作不触发机械字面匹配门；三个说话人和跨场是输入透传口径验证。
  for (const names of [['丙', '丁'], ['北辰', '南星']]) {
    const renamedScope = { text: `${names[0]}扬手，${names[1]}搭住对方手背。` }
    renamedScope.beats = [{ ordinal: 1, kind: 'action', sourceText: renamedScope.text, facts: [] }]
    const renamedShot = { ...structuredClone(shot), shotNumber: '2-1', scriptSpan: renamedScope.text,
      description: `${names[0]}在左，${names[1]}在右。`, actionNote: renamedScope.text, characters: names, timingPlan: null }
    const renamedAssets = { characters: names.map((name) => ({ name, description: '圆弧短手。' })) }
    assert.equal((await reviewCreativeScene(renamedScope, { shots: [renamedShot] }, renamedAssets, { complete })).verdict, 'pass')
  }
  const trio = { ...shot, dialogue: ['甲', '乙', '丙'].map((character) => ({ character, text: '到。', tone: '轻声' })), sceneAssets: ['室外'] }
  const trioScope = { text: '三人应答后切至室外。', beats: [{ ordinal: 1, kind: 'action', sourceText: '三人应答后切至室外。', facts: [] }] }
  assert.equal((await reviewCreativeScene(trioScope, { shots: [trio] }, assets, { complete })).verdict, 'pass')
  check('合格更名/同义表达/三人对白/跨场输入管道（语义应答为mock）')

  const compatibilityShot = { ...shot, timingPlan: null, director: { viewpoint: '兼容顶层视点', composition: '兼容顶层构图' }, humanVoice: '甲轻轻呼气' }
  assert.equal((await reviewCreativeScene(scope, { shots: [compatibilityShot] }, assets, { sourceBaseline: baseline,
    complete: (messages) => {
      const candidate = JSON.parse(messages[1].content).candidate.shots[0]
      assert.deepEqual(candidate.director, compatibilityShot.director)
      assert.equal(candidate.humanVoice, compatibilityShot.humanVoice)
      return pass(messages)
    } })).verdict, 'pass')
  check('无嵌套导演时兼容顶层视点；非空非台词人声原样送审')

  const narrative = '△甲拿起写着“请进”的纸条。'
  const dialogueSource = narrative + '\n甲（轻声）：到。\n乙（轻声）：到。'
  const ordered = [{ character: '甲', text: '到。' }, { character: '乙', text: '到。' }]
  validateDirectorDialogue(narrative, [{ dialogue: [] }], ['甲', '乙'])
  validateDirectorDialogue(dialogueSource, [{ dialogue: ordered }], ['甲', '乙'])
  validateDirectorDialogue('台词：【甲（轻声）：「到。」】', [{ dialogue: [ordered[0]] }], ['甲'])
  assert.throws(() => validateDirectorDialogue(narrative, [{ dialogue: [{ character: '甲', text: '请进' }] }], ['甲']), /台词/)
  assert.throws(() => validateDirectorDialogue(dialogueSource, [{ dialogue: [...ordered, { character: '甲', text: '请进' }] }], ['甲', '乙']), /台词/)
  assert.throws(() => validateDirectorDialogue(dialogueSource, [{ dialogue: [{ character: '乙', text: '到。' }] }], ['甲', '乙']), /台词/)
  const swapped = [{ dialogue: ordered.map((line) => ({ ...line, character: line.character === '甲' ? '乙' : '甲' })) }]
  validateDirectorDialogue(dialogueSource, swapped, ['甲', '乙'])
  assert.deepEqual(swapped[0].dialogue, ordered)
  check('主生成全量台词守恒：无对白/合法包裹格式通过，旁述新增台词拒绝；同文错说话人原地改回原文说话人')

  const dbArg = process.argv.indexOf('--db')
  if (dbArg >= 0) {
    const episodeArg = process.argv.indexOf('--episode')
    assert(process.argv[dbArg + 1] && episodeArg >= 0 && process.argv[episodeArg + 1], '真实DB回放必须显式提供--db和--episode')
    const realDb = new Database(path.resolve(process.argv[dbArg + 1]), { readonly: true, fileMustExist: true })
    const episodeId = Number(process.argv[episodeArg + 1])
    let rows, realEpisode, realBeats, realAssets
    try {
      realEpisode = realDb.prepare('SELECT script_content FROM episodes WHERE id=?').get(episodeId)
      rows = realDb.prepare(`SELECT s.shot_number,s.description,s.action_note,s.goal,s.purpose,s.final_frame,s.human_voice,s.color_lighting,
        s.shot_role,s.script_span,s.action_intent_json,s.dialogue,s.characters,s.scene_assets,s.prop_assets,
        s.initial_state_json,s.final_state_json,s.character_presence_json,s.shot_relations_json,s.shot_fact_bindings_json,
        s.timing_plan_json,s.camera_angle,s.camera_elevation,s.camera_movement,s.lens,s.shot_type,s.duration,s.start_time,s.end_time
        FROM shots s JOIN storyboard_scenes ss ON ss.id=s.storyboard_scene_id WHERE ss.episode_id=? ORDER BY s.start_time,s.id`).all(episodeId)
      realBeats = realDb.prepare('SELECT id,ordinal,kind,source_text AS sourceText,requirements_json AS facts,review_status AS reviewStatus FROM episode_script_beats WHERE episode_id=? ORDER BY ordinal').all(episodeId)
      realAssets = {
        characters: realDb.prepare('SELECT name,description FROM characters WHERE episode_id=?').all(episodeId),
        scenes: realDb.prepare('SELECT title AS name,summary AS description FROM scenes WHERE episode_id=?').all(episodeId),
        props: realDb.prepare('SELECT name,description FROM props WHERE episode_id=?').all(episodeId),
      }
    } finally { realDb.close() }
    assert(rows.length && realEpisode, '真实DB回放需要现有剧本和UI产出的镜头')
    const parse = (value, fallback = []) => { try { return JSON.parse(value || '') ?? fallback } catch { return fallback } }
    const ui = rows.map((row) => ({ ...row, shotNumber: row.shot_number, scriptSpan: row.script_span,
      actionNote: row.action_note, finalFrame: row.final_frame, humanVoice: row.human_voice, colorLighting: row.color_lighting,
      actionIntent: parse(row.action_intent_json, null), characters: parse(row.characters), dialogue: parse(row.dialogue),
      sceneAssets: parse(row.scene_assets), propAssets: parse(row.prop_assets), timingPlan: parse(row.timing_plan_json, null),
      shotType: row.shot_type, cameraAngle: row.camera_angle, cameraElevation: row.camera_elevation, cameraMovement: row.camera_movement,
      lens: row.lens, shotRole: row.shot_role,
      duration: row.duration, startTime: row.start_time }))
    const realScope = { text: realEpisode.script_content, beats: realBeats }
    const realComplete = (messages, options) => options.usageContext.task === 'storyboard-source-prepare'
      ? { beats: JSON.parse(messages[1].content).beats.map((beat) => ({ ordinal: beat.ordinal, facts: [], emptyReason: 'mock只核传递，不替用户确认事实' })) }
      : pass(messages)
    const realBaseline = await prepareStoryboardSource(realScope, { assets: realAssets, complete: realComplete })
    assert.equal(realBaseline.status, 'prepared')
    const result = await reviewCreativeScene(realScope, { shots: ui }, realAssets, { sourceBaseline: realBaseline,
      complete: (messages) => {
        const payload = JSON.parse(messages[1].content)
        for (const [index, row] of ui.entries()) {
          assert.equal(payload.candidate.shots[index].colorLighting, String(row.colorLighting || '').trim())
          assert.equal(payload.candidate.shots[index].humanVoice, String(row.humanVoice || '').trim())
          const expected = row.timingPlan?.director
          if (expected) assert.deepEqual(payload.candidate.shots[index].director, { viewpoint: expected.viewpoint.trim(), composition: expected.composition.trim() })
        }
        return pass(messages)
      } })
    for (const [index, row] of ui.entries()) {
      assert.equal(storyboardReviewShotFingerprint(row), storyboardReviewShotFingerprint(rows[index]))
      const proof = reviewProofForShot(row, result)
      assert(proof)
      assert.equal(semanticReviewStatus({ ...row, humanVoice: row.humanVoice ? '' : '轻轻呼气' }, { proof, scope: realScope, assets: realAssets }).status, 'stale')
      if (row.colorLighting) assert.equal(semanticReviewStatus({ ...row, colorLighting: '' }, { proof, scope: realScope, assets: realAssets }).status, 'stale')
      if (row.timingPlan?.director) assert.equal(storyboardReviewShotFingerprint({ ...row, director: ui[(index + 1) % ui.length].timingPlan?.director }), storyboardReviewShotFingerprint(row), '持久时间计划导演上下文优先，顶层兼容字段不得覆盖它')
    }
    const planned = ui.find((row) => row.timingPlan && row.duration > 0)
    assert(planned)
    const planResult = await ensureRegenerationPlan(planned, realScope, realAssets, { sourceBaseline: realBaseline, repairAttempts: 0,
      complete: (messages) => {
        const candidate = JSON.parse(messages[1].content).candidate.shots[0]
        assert.equal(candidate.colorLighting, String(planned.colorLighting || '').trim())
        return pass(messages)
      } })
    assert.strictEqual(planResult.current, planned, '核对通过不得丢弃持久光色字段')
    check(`真实UI ${rows.length} 镜：DB/camel指纹同构；嵌套导演、光色与非台词人声送审；光色/人声改动使旧proof过期；重生成计划投影保光色`)

    // 真实持久对象回放有界补丁；复核与补丁回复仍是显式mock，不验证模型语义判断质量。
    const colorPlan = ui.find((row) => row.colorLighting.includes('毛茸茸') && row.timingPlan && row.duration > 0)
      || ui.find((row) => row.colorLighting && row.timingPlan && row.duration > 0)
    assert(colorPlan, '光色补丁回放必须来自真实UI持久字段')
    const repairedColor = (row) => row.colorLighting.includes('毛茸茸')
      ? row.colorLighting.replace('毛茸茸的', '') : row.colorLighting + '；光线保持柔和'
    const colorMock = (row, { override, field = 'colorLighting' } = {}) => {
      const calls = []
      return { calls, complete: (messages, options) => {
        const task = options.usageContext.task
        calls.push(task)
        const payload = JSON.parse(messages[1].content)
        if (task === 'storyboard-plan-review') {
          const candidate = payload.candidate.shots[0]
          if (candidate.colorLighting === repairedColor(row)) return pass(messages)
          assert.equal(candidate.colorLighting, row.colorLighting)
          const origin = payload.sources.find((entry) => entry.kind === 'asset')
          assert(origin)
          return { verdict: 'clear-conflict', reviewedShots: [candidate.shotNumber], issues: [{
            shotNumber: candidate.shotNumber, field: `shots[0].${field}`, code: 'MOCK_COLOR_PATCH_SCOPE',
            message: '显式mock责任字段，用于验证真实对象的有界光色修复通道',
            sourceEvidence: { ref: origin.ref, quote: origin.quote },
            candidateEvidence: { field: 'shots[0].colorLighting', quote: candidate.colorLighting },
          }] }
        }
        assert.equal(task, 'storyboard-plan-repair')
        assert(messages[0].content.includes('colorLighting'))
        assert.equal(payload.currentPlan.colorLighting, row.colorLighting)
        assert.equal(payload.currentPlan.duration, row.duration)
        assert.deepEqual(payload.currentPlan.dialogue, row.dialogue)
        return { patch: override ? override(payload) : { colorLighting: repairedColor(row) } }
      } }
    }
    const dialogueColorPlan = ui.find((row) => row.dialogue.length && row.colorLighting && row.timingPlan && row.duration > 0)
    for (const row of [...new Set([colorPlan, dialogueColorPlan].filter(Boolean))]) {
      const before = structuredClone(row)
      const mock = colorMock(row)
      const result = await ensureRegenerationPlan(row, realScope, realAssets, { ...mock, sourceBaseline: realBaseline, repairAttempts: 1 })
      assert.equal(result.changed, true)
      assert.equal(result.review.verdict, 'pass')
      assert.deepEqual(mock.calls, ['storyboard-plan-review', 'storyboard-plan-repair', 'storyboard-plan-review'])
      assert.deepEqual(row, before, '不得覆盖真实旧镜对象')
      const expected = { ...row, colorLighting: repairedColor(row), color_lighting: repairedColor(row) }
      delete expected.semanticReview
      assert.deepEqual(result.current, expected, '光色单字段补丁必须保留原时轴/台词/机位/焦段/资产/正文所有其它字段')
    }
    const colorBefore = structuredClone(colorPlan)
    for (const [label, options, expected] of [
      ['非字符串光色', { override: () => ({ colorLighting: 1 }) }, /必须为字符串/],
      ['非规范别名补丁', { override: () => ({ color_lighting: repairedColor(colorPlan) }) }, /锁定字段/],
      ['未指认光色', { field: 'goal' }, /未被本次复核指认/],
      ['顺手改目标', { override: () => ({ colorLighting: repairedColor(colorPlan), goal: colorPlan.goal + '补写' }) }, /未被本次复核指认/],
      ['顺手改机位', { override: () => ({ colorLighting: repairedColor(colorPlan), cameraAngle: '背面' }) }, /锁定字段/],
    ]) {
      const mock = colorMock(colorPlan, options)
      await assert.rejects(ensureRegenerationPlan(colorPlan, realScope, realAssets, { ...mock, sourceBaseline: realBaseline, repairAttempts: 1 }), expected, label)
      assert.deepEqual(colorPlan, colorBefore)
      assert.deepEqual(mock.calls, ['storyboard-plan-review', 'storyboard-plan-repair'])
    }
    check('真实UI光色定向补丁：双侧别名同步、所有其它持久字段守恒；非字符串/别名键/未指认光色/越权目标和机位均拒绝（回复mock）')
  }

  const arg = process.argv.indexOf('--source')
  if (arg >= 0) {
    const sourceFile = path.resolve(process.argv[arg + 1])
    const source = JSON.parse(fs.readFileSync(sourceFile, 'utf8'))
    assert.equal(source.shots.length, 9, '本回放要求真实UI九镜样本')
    for (const row of source.shots) {
      const camel = { shotNumber: row.shot_number, scriptSpan: row.script_span, description: row.description,
        actionNote: row.action_note, goal: row.goal, purpose: row.purpose, actionIntent: JSON.parse(row.action_intent_json || 'null'), dialogue: JSON.parse(row.dialogue || '[]'),
        characters: JSON.parse(row.characters || '[]'), sceneAssets: JSON.parse(row.scene_assets || '[]'), propAssets: JSON.parse(row.prop_assets || '[]'),
        initialState: JSON.parse(row.initial_state_json || '[]'), finalState: JSON.parse(row.final_state_json || '[]'),
        characterPresence: JSON.parse(row.character_presence_json || '[]'), relations: JSON.parse(row.shot_relations_json || '[]'),
        factBindings: JSON.parse(row.shot_fact_bindings_json || '[]'), timingPlan: JSON.parse(row.timing_plan_json || 'null'),
        cameraAngle: row.camera_angle, cameraElevation: row.camera_elevation, shotType: row.shot_type,
        finalFrame: row.final_frame, humanVoice: row.human_voice, colorLighting: row.color_lighting,
        scriptBeatIds: [123], startTime: 999, endTime: 1000 }
      assert.equal(storyboardReviewShotFingerprint(camel), storyboardReviewShotFingerprint(row), `${row.shot_number} camel/DB指纹不同`)
      const changedNumber = { ...camel, shotNumber: '重排后的镜号' }
      assert.equal(storyboardReviewShotFingerprint(changedNumber), storyboardReviewShotFingerprint(row))
    }
    check('真实九镜camel生成→持久snake指纹一致；排轴/镜号不假stale，光色/人声/末帧取实际持久值')
    const db = new Database(path.join(path.dirname(sourceFile), 'data.db'), { readonly: true, fileMustExist: true })
    let beats
    try { beats = db.prepare('SELECT id,ordinal,kind,source_text AS sourceText,requirements_json AS facts,review_status AS reviewStatus FROM episode_script_beats WHERE episode_id=? ORDER BY ordinal').all(source.episode.id) }
    finally { db.close() }
    const realScope = { text: source.episode.script_content, beats }
    const realBaseline = await prepareStoryboardSource(realScope, { assets: source.assets, complete: (messages) => ({ beats: JSON.parse(messages[1].content).beats.map((beat) => ({
      ordinal: beat.ordinal, facts: [], emptyReason: '真实源的mock空候选；仅验证管道，非事实质量验收',
    })) }) })
    assert.equal(realBaseline.status, 'prepared')
    const seen = []
    const reviewReal = async (messages) => {
      const payload = JSON.parse(messages[1].content)
      const issues = []
      const eventQuotes = ['黑色小圆尾巴', '布布嘴角上扬，一二尾巴尖端上翘']
      payload.candidate.shots.forEach((row, i) => {
        for (const [j, event] of (row.timingPlan?.events || []).entries()) {
          const quote = eventQuotes.find((value) => String(event.visibleEvidence).includes(value))
          if (!quote) continue
          const origin = quote === eventQuotes[0] ? payload.sources.find((s) => s.kind === 'asset' && s.quote.includes('白色的小圆尾巴'))
            : payload.sources.find((s) => s.kind === 'beat' && s.quote.includes('布布嘴角翘起，尾巴跟着一翘'))
          assert(origin)
          issues.push({ shotNumber: row.shotNumber, field: `shots[${i}].timingPlan.events[${j}].visibleEvidence`, code: 'MOCK_KNOWN_CONFLICT', message: '人工已确认样本的模型回复回放',
            sourceEvidence: { ref: origin.ref, quote: origin.quote }, candidateEvidence: { field: `shots[${i}].timingPlan.events[${j}].visibleEvidence`, quote } })
        }
      })
      seen.push(payload)
      return { verdict: issues.length ? 'clear-conflict' : 'pass', reviewedShots: payload.candidate.shots.map((row) => row.shotNumber), issues }
    }
    const result = await reviewDirectorPlan(realScope, [{ shots: source.shots }], source.assets,
      { sourceBaseline: realBaseline, complete: reviewReal })
    assert.equal(result.verdict, 'clear-conflict')
    assert.equal(result.issues.length, 2)
    assert.equal(seen[0].candidate.shots.length, 9)
    assert(result.issues.some((issue) => issue.shotNumber === '1-5'))
    assert(result.issues.some((issue) => issue.shotNumber === '1-7'))
    assert.equal(result.shotProofs.filter((proof) => proof.status === 'clear-conflict').length, 2)
    assert.equal(result.shotProofs.filter((proof) => proof.status === 'pass').length, 7)
    assert(result.shotProofs.filter((proof) => proof.status === 'clear-conflict').every((proof) => proof.issues.length))
    const creativeResult = await reviewCreativeScene(realScope, { shots: source.shots }, source.assets,
      { sourceBaseline: realBaseline, complete: (messages) => {
        const payload = JSON.parse(messages[1].content)
        const row = payload.candidate.shots.findIndex((entry) => entry.actionNote.includes('手指微微放松'))
        const origin = payload.sources.find((entry) => entry.kind === 'asset' && entry.quote.includes('无四肢分指'))
        assert(row >= 0 && origin)
        return { verdict: 'clear-conflict', reviewedShots: payload.candidate.shots.map((entry) => entry.shotNumber), issues: [{
          shotNumber: payload.candidate.shots[row].shotNumber, field: `shots[${row}].actionNote`, code: 'MOCK_KNOWN_ANATOMY_CONFLICT', message: '人工已确认的无分指冲突回放',
          sourceEvidence: { ref: origin.ref, quote: '无四肢分指' }, candidateEvidence: { field: `shots[${row}].actionNote`, quote: '手指微微放松' },
        }] }
      } })
    assert.equal(creativeResult.verdict, 'clear-conflict')
    assert.equal(creativeResult.issues[0].shotNumber, '1-3')
    check('真实UI九镜：黑尾/错主体/新增手指的证据定位回放（模型mock）')
  }
  console.log(JSON.stringify({ ok: true, checks, realSourceReplay: arg >= 0, modelCalls: 'mock only', semanticQualityVerified: false }, null, 2))
} finally { globalThis.fetch = originalFetch }
