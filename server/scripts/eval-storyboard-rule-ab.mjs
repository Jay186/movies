// 创作层规则 A/B 受控评测脚本（A=现行创作规则，B=creative-slim）。
//
// 安全默认：不带 --yes 时只做只读样本选取与预算预估，绝不创建副本、绝不发起任何 LLM 调用。
// 正式运行：加 --yes 后复制 data.db（含 -wal/-shm）到 server/generated/rule-ab-*/ 下运行，
// 所有 checkpoint / ai_calls / alerts / storyboard_runs 均只写副本；结果只在内存汇总并落该目录。
// 预算护栏：每次完整场景运行前检查累计 LLM 调用数与输入 tokens，达到 --max-calls 或 --budget-tokens
// 即停止后续运行（单次运行内部的调用无法再中途截断，统计里会如实报实际值）。
//
// 用法示例（先看预估，零付费）：
//   node server/scripts/eval-storyboard-rule-ab.mjs --scenes 6 --repeats 3
// 确认预算后真实运行（付费，产生文本模型 token 消耗）：
//   node server/scripts/eval-storyboard-rule-ab.mjs --yes --scenes 6 --repeats 3 --max-calls 600
// 也可直接用 DB 副本跑（跳过复制）：设置 DB_PATH 指向副本后再加 --db-is-copy
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(path.join(serverRoot, 'package.json'))
const Database = require('better-sqlite3')

function parseArgs(argv) {
  const out = {
    yes: false, mock: false, scenes: 6, repeats: 3, episode: null, maxCalls: 600, budgetTokens: 5_000_000,
    seed: 42, dbIsCopy: false, filterCategory: '', explicitCaps: { calls: false, tokens: false },
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--yes') out.yes = true
    else if (a === '--mock') out.mock = true
    else if (a === '--scenes') out.scenes = Math.max(1, Number(argv[++i]) || 6)
    else if (a === '--repeats') out.repeats = Math.max(1, Number(argv[++i]) || 3)
    else if (a === '--episode') out.episode = Number(argv[++i]) || null
    else if (a === '--max-calls') { out.maxCalls = Math.max(1, Number(argv[++i]) || 600); out.explicitCaps.calls = true }
    else if (a === '--budget-tokens') { out.budgetTokens = Math.max(1, Number(argv[++i]) || 5_000_000); out.explicitCaps.tokens = true }
    else if (a === '--seed') out.seed = Number(argv[++i]) || 42
    else if (a === '--filter-category') out.filterCategory = String(argv[++i] || '')
    else if (a === '--db-is-copy') out.dbIsCopy = true
    else if (a === '--help' || a === '-h') {
      console.log('用法: node server/scripts/eval-storyboard-rule-ab.mjs [--yes] [--scenes 6] [--repeats 3] [--episode ID] [--max-calls 600] [--budget-tokens N] [--seed 42]')
      process.exit(0)
    }
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
if (args.mock) {
  if (!args.explicitCaps.calls) args.maxCalls = 50_000
  if (!args.explicitCaps.tokens) args.budgetTokens = 500_000_000
}
const sourceDbPath = process.env.DB_PATH || path.join(serverRoot, 'data.db')
if (!fs.existsSync(sourceDbPath)) {
  console.error(`找不到数据库：${sourceDbPath}`)
  process.exit(1)
}

// ── 分层抽样（只读源库；不依赖 LLM） ──
function makeRng(seed) {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 0x100000000
  }
}

async function selectSamples() {
  const { sceneHasCombat } = await import('../ai/shotClassifier.js')
  const { parseScriptDocument } = await import('../ai/scriptDocument.js')
  const { buildScriptBeats } = await import('../ai/scriptBeats.js')
  const db = new Database(sourceDbPath, { readonly: true })
  db.pragma('query_only = ON')
  const rows = db.prepare(
    `SELECT sc.*, e.id AS ep_id, e.script_confirmed, p.art_style AS ep_style
       FROM episode_script_scenes sc
       JOIN episodes e ON e.id = sc.episode_id
       LEFT JOIN projects p ON p.id = e.project_id
      WHERE (? IS NULL OR sc.episode_id = ?)
      ORDER BY sc.episode_id DESC, sc.scene_number ASC`
  ).all(args.episode, args.episode)
  const hasCharsStmt = db.prepare('SELECT COUNT(*) AS n FROM characters WHERE episode_id = ?')
  const hasScenesStmt = db.prepare('SELECT COUNT(*) AS n FROM scenes WHERE episode_id = ?')
  const buckets = new Map()
  for (const row of rows) {
    const text = String(row.source_text || '').trim()
    if (text.length < 30 || text.length > 4000) continue
    if (!row.stable_key) continue
    if (!hasCharsStmt.get(row.episode_id)?.n || !hasScenesStmt.get(row.episode_id)?.n) continue
    let beats = []
    try {
      const doc = parseScriptDocument(text)
      // 与 storyboardReviewFlow.temporaryReviewBeats 同口径：临时解析的场景没有稳定键时用 scene.id 兜底，否则 buildScriptBeats 会全部跳过。
      for (const scene of doc.scenes || []) scene.stableKey ||= scene.id
      beats = buildScriptBeats(doc)
    } catch { beats = [] }
    const hasDialogue = beats.some((b) => b.kind === 'dialogue')
    let cast = []
    try { cast = JSON.parse(row.cast_json || '[]') } catch { cast = [] }
    const combat = sceneHasCombat(text)
    let category = ''
    if (combat) category = 'combat'
    else if (hasDialogue && cast.length >= 2) category = 'dialogue-multi'
    else if (hasDialogue) category = 'dialogue-solo'
    else if (Array.isArray(cast) && cast.length === 1) category = 'solo-action'
    else category = 'action-nodlg'
    if (args.filterCategory && category !== args.filterCategory) continue
    if (!buckets.has(category)) buckets.set(category, [])
    buckets.get(category).push({
      key: `${row.episode_id}:${row.scene_number}`,
      episodeId: row.episode_id,
      sceneNumber: row.scene_number,
      title: row.title || '',
      sourceText: text,
      stableKey: row.stable_key,
      beat: row.beat || '',
      cast,
      props: safeParseArr(row.props_json),
      location: row.location || '',
      category,
      artStyle: row.ep_style || '',
    })
  }
  db.close()
  const rng = makeRng(args.seed)
  for (const list of buckets.values()) {
    for (let i = list.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1))
      ;[list[i], list[j]] = [list[j], list[i]]
    }
  }
  // 优先跨类别轮换抽，保证样本覆盖不同场景型；同类别不够时自动从剩余池补齐到 N
  const categories = [...buckets.keys()].sort()
  const chosen = []
  const chosenKeys = new Set()
  let round = 0
  while (chosen.length < args.scenes && round < 20) {
    let added = 0
    for (const cat of categories) {
      if (chosen.length >= args.scenes) break
      // 一轮内尽量不重复同一集（除非样本池本身很少）
      const list = buckets.get(cat) || []
      const candidate = list.find((s) => !chosenKeys.has(s.key) && (round === 0 ? !chosen.some((c) => c.episodeId === s.episodeId) : true))
        || list.find((s) => !chosenKeys.has(s.key))
      if (candidate) {
        chosen.push(candidate)
        chosenKeys.add(candidate.key)
        added++
      }
    }
    if (!added) break
    round++
  }
  return { samples: chosen, bucketSizes: Object.fromEntries([...buckets.entries()].map(([k, v]) => [k, v.length])) }
}

function safeParseArr(value) {
  try { const v = JSON.parse(value || '[]'); return Array.isArray(v) ? v : [] } catch { return [] }
}

const { samples, bucketSizes } = await selectSamples()
if (!samples.length) {
  console.log(JSON.stringify({ ok: false, reason: '未找到符合条件的场景样本（需要分场与角色/场景资产齐全）', bucketSizes }, null, 2))
  process.exit(1)
}

const estShotsTotal = samples.reduce((n, s) => n + Math.max(2, Math.round(s.sourceText.length / 120)), 0)
const avgShotsPerScene = estShotsTotal / samples.length
const roughRuns = samples.length * args.repeats * 2
// 粗估单次场景运行：计划/事实提炼/计划与创作复核约 4 次 + 每镜创作调用（含 50% 重试余量）；roughRuns 已含 2 组。
const roughLlmCalls = roughRuns * (4 + avgShotsPerScene * 1.5)
console.log(JSON.stringify({
  mode: args.mock ? 'MOCK (local OpenAI-compatible mock server, zero external LLM calls)' : (args.yes ? 'EXECUTE (paid LLM calls)' : 'DRY-RUN (zero LLM calls, zero writes)'),
  samples: samples.map((s) => ({ key: s.key, category: s.category, title: s.title, chars: s.sourceText.length, cast: s.cast.length })),
  bucketSizes, repeats: args.repeats,
  coverageNote: bucketSizes.combat
    ? '含 combat 桶样本'
    : '注意：当前有角色/场景资产的集里没有命中 sceneHasCombat 的打戏场，B 的打戏选档改动将不被充分触发（可在提取打戏资产后用 --episode 指定打戏集）',
  roughEstimate: {
    sceneRuns: roughRuns,
    approxLlmCalls: Math.round(roughLlmCalls),
    hardCaps: { maxCalls: args.maxCalls, budgetInputTokens: args.budgetTokens },
    note: '估算仅供参考；脚本在每次完整场景运行前按真实累计 ai_calls 调用数与输入 tokens 检查预算上限，达到上限即不再发起后续场景运行（单次运行内部不截断）',
  },
}, null, 2))

if (!args.yes && !args.mock) {
  console.log('\n未加 --yes：未复制数据库、未发起任何 LLM 调用。确认预估预算后加 --yes 再运行真实 A/B。')
  process.exit(0)
}

// ── 以下仅在 --yes 后执行（付费 LLM 调用；只写 DB 副本） ──
let workDir
if (args.dbIsCopy) {
  workDir = path.dirname(sourceDbPath)
} else {
  const generated = path.join(serverRoot, 'generated')
  fs.mkdirSync(generated, { recursive: true })
  workDir = fs.mkdtempSync(path.join(generated, 'rule-ab-'))
  const dest = path.join(workDir, 'data.db')
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(sourceDbPath + suffix)) fs.copyFileSync(sourceDbPath + suffix, dest + suffix)
  }
  process.env.DB_PATH = dest
}
const dbPath = process.env.DB_PATH
const { config } = await import('../config.js')
config.db.path = dbPath

const doubao = await import('../ai/doubao.js')
const { query, queryOne, getDB, execute } = await import('../db.js')
const { loadScriptSceneRows } = await import('../ai/scriptBreakdown.js')
const { mergeMasterIntoEpisodeCharacters } = await import('../characterLibrary.js')
const { clearSceneCheckpoints } = await import('../ai/storyboardCheckpoint.js')
const { createStoryboardRun, runInStoryboardContext } = await import('../ai/storyboardRuns.js')
const { validateStoryboardImport } = await import('../ai/storyboardContractValidator.js')
const { computeSpanCoverageGaps } = await import('../ai/spanCoverage.js')
const { parseScriptDocument } = await import('../ai/scriptDocument.js')
const { buildScriptBeats } = await import('../ai/scriptBeats.js')

let mockServer = null
function executeMockAccounts(baseUrl) {
  const db = getDB()
  db.prepare("UPDATE ai_accounts SET base_url = ?, api_key = 'mock-key' WHERE provider_key = 'text'").run(baseUrl)
}
process.on('uncaughtException', async (err) => {
  console.error('[eval] 未捕获异常:', err)
  try { if (mockServer) await mockServer.close() } catch { /* ignore */ }
  try { getDB()?.close?.() } catch { /* ignore */ }
  process.exit(1)
})
process.on('unhandledRejection', async (err) => {
  console.error('[eval] 未处理 Promise 异常:', err)
  try { if (mockServer) await mockServer.close() } catch { /* ignore */ }
  try { getDB()?.close?.() } catch { /* ignore */ }
  process.exit(1)
})

fs.mkdirSync(path.join(workDir, 'runs'), { recursive: true })

function loadAssetsForEpisode(episodeId) {
  const episode = queryOne('SELECT * FROM episodes WHERE id = ?', [episodeId])
  const project = queryOne('SELECT * FROM projects WHERE id = ?', [episode.project_id])
  const characters = mergeMasterIntoEpisodeCharacters(
    query('SELECT name, name_en, description, appearance, description_en, description_en_source_fp, image_url, project_character_id, performance_profile FROM characters WHERE episode_id = ?', [episodeId])
  )
  const props = query('SELECT name, name_en, description, description_en, image_url, owner FROM props WHERE episode_id = ?', [episodeId])
  const scenes = query('SELECT id, title AS name, title_en, summary AS description, summary_en, image_url, prop_names, lighting_en, spatial_context, space_type, space_evidence FROM scenes WHERE episode_id = ?', [episodeId]).map((s) => ({
    ...s, props: safeParseArr(s.prop_names),
  }))
  return {
    style: project?.art_style || config.defaultArtStyle,
    assets: { characters, props, scenes, styleLabelEn: '' },
    scriptContent: episode.script_content || '',
    assetsRaw: { characters, props, scenes },
  }
}

const ctxCache = new Map()
function episodeContext(episodeId) {
  if (!ctxCache.has(episodeId)) ctxCache.set(episodeId, loadAssetsForEpisode(episodeId))
  return ctxCache.get(episodeId)
}

const allResults = []
let totalCalls = 0
let totalInTokens = 0
let stoppedReason = ''

if (args.mock) {
  const { startMockLlmServer } = await import('./storyboard-mock-llm.mjs')
  const { extractScriptDialogue } = await import('../ai/scriptBlocks.js')
  const { getEffectiveLlm, invalidate } = await import('../modelConfig.js')
  mockServer = await startMockLlmServer({
    samples,
    assetsByEpisode: new Map(samples.map((s) => [s.episodeId, episodeContext(s.episodeId).assets])),
    extractDialogue: extractScriptDialogue,
  })
  executeMockAccounts(mockServer.baseUrl)
  invalidate()
  const eff = getEffectiveLlm()
  if (!String(eff.baseURL || '').startsWith(mockServer.baseUrl)) {
    throw new Error(`mock 模式拒绝在非本地通道运行：${eff.baseURL}`)
  }
  console.log(`[mock] 本地 mock LLM 已启动：${mockServer.baseUrl}（不会访问外部模型接口）`)
}

async function runOne(sample, variant, rep) {
  const runId = crypto.randomUUID()
  const epCtx = episodeContext(sample.episodeId)
  const sceneRows = loadScriptSceneRows(sample.episodeId)
  const target = sceneRows.find((r) => r.stableKey === sample.stableKey)
    || sceneRows.find((r) => Number(r.sceneNumber) === Number(sample.sceneNumber))
  if (!target) throw new Error(`找不到场景行 ${sample.key}`)
  const scriptScenes = [{
    id: target.id, stableKey: target.stableKey, sceneNumber: target.sceneNumber,
    title: target.title, sourceText: target.sourceText, beat: target.beat, cast: target.cast,
    props: target.props, location: target.location,
  }]

  clearSceneCheckpoints(sample.episodeId)
  const t0 = Date.now()
  const run = createStoryboardRun({ episodeId: sample.episodeId, runId, trigger: 'extract' })
  let storyboard = null
  let thrownError = ''
  try {
    storyboard = await runInStoryboardContext(run, () => doubao.generateStoryboard(
      target.sourceText, epCtx.style, epCtx.assets,
      {
        episodeId: sample.episodeId,
        scriptScenes,
        styleCategory: '',
        onProgress: () => {},
        ...(variant === 'B' ? { creativeRuleVariant: 'creative-slim' } : {}),
      }
    ))
  } catch (e) {
    thrownError = String(e?.message || e)
  }
  const wallMs = Date.now() - t0
  const llmAgg = queryOne(
    `SELECT COUNT(*) AS calls, SUM(CASE WHEN success=0 THEN 1 ELSE 0 END) AS failures,
            COALESCE(SUM(in_tokens),0) AS inTokens, COALESCE(SUM(out_tokens),0) AS outTokens,
            COALESCE(SUM(latency_ms),0) AS llmLatencyMs
       FROM ai_calls WHERE run_id = ? AND kind = 'llm'`,
    [runId]
  ) || {}
  const byTask = query(
    `SELECT task, COUNT(*) AS calls, COALESCE(SUM(in_tokens),0) AS inTokens, COALESCE(SUM(out_tokens),0) AS outTokens,
            COALESCE(SUM(latency_ms),0) AS latencyMs
       FROM ai_calls WHERE run_id = ? AND kind = 'llm' GROUP BY task`,
    [runId]
  )
  const taskMap = Object.fromEntries(byTask.map((r) => [r.task, r]))

  const scenes = Array.isArray(storyboard?.scenes) ? storyboard.scenes : []
  const shots = scenes.flatMap((s) => s.shots || [])
  let validationErrors = 0
  const validationCodes = {}
  const { backfillStoryboardAssets, backfillStoryboardSpace } = await import('../ai/assetBackfill.js')
  backfillStoryboardAssets(storyboard || { scenes: [] }, epCtx.assets)
  backfillStoryboardSpace(storyboard || { scenes: [] }, epCtx.assets.scenes)
  if (storyboard) {
    try {
      const v = validateStoryboardImport(storyboard, {
        script: epCtx.scriptContent, ...epCtx.assetsRaw, requireReferenceImages: false,
      })
      validationErrors = (v.errors || []).length
      for (const issue of v.errors || []) {
        const code = issue?.code || 'UNKNOWN'
        validationCodes[code] = (validationCodes[code] || 0) + 1
      }
    } catch (e) {
      validationErrors = -1
      validationCodes.VALIDATOR_EXCEPTION = 1
      console.warn(`[eval] validator exception: ${e.message}`)
    }
  }
  let coverage = null
  try {
    // 与生成链路口径一致：补 scene.stableKey 后再解析拍点，避免场头/人物/节拍行混进覆盖率分母
    const doc = parseScriptDocument(target.sourceText)
    for (const sc of doc.scenes || []) sc.stableKey ||= sc.id
    const beats = buildScriptBeats(doc)
    const cov = computeSpanCoverageGaps({
      blockText: target.sourceText,
      spans: shots.map((s) => String(s.scriptSpan || s.script_span || '')),
      requiredSpans: beats.map((b) => b.sourceText),
    })
    coverage = { coverage: cov.coverage, gapCount: (cov.gaps || []).length, beatCount: beats.length, beatCoverageGaps: (cov.beatGaps || cov.missingRequiredSpans || []).length }
  } catch { /* 覆盖计算异常不中断评测 */ }

  const semantic = { pass: 0, uncertain: 0, clearConflict: 0, other: 0 }
  for (const shot of shots) {
    const st = shot?.semanticReview?.status || ''
    if (st === 'pass') semantic.pass++
    else if (st === 'uncertain') semantic.uncertain++
    else if (st === 'clear-conflict') semantic.clearConflict++
    else semantic.other++
  }

  run.finish({
    status: thrownError ? 'failed' : (validationErrors > 0 ? 'draft_invalid' : 'success'),
    saved: false, errorMessage: thrownError,
    validationErrorCount: Math.max(0, validationErrors),
    semanticPending: semantic.uncertain + semantic.clearConflict + semantic.other,
    sceneCount: scenes.length, shotCount: shots.length,
  })

  totalCalls += Number(llmAgg.calls) || 0
  totalInTokens += Number(llmAgg.inTokens) || 0

  const runRecord = {
    index: allResults.length + 1, sampleKey: sample.key, episodeId: sample.episodeId,
    sceneNumber: target.sceneNumber, category: sample.category, variant, rep, runId,
    ok: Boolean(storyboard && !thrownError), thrownError, wallMs,
    llm: {
      calls: Number(llmAgg.calls) || 0, failures: Number(llmAgg.failures) || 0,
      inTokens: Number(llmAgg.inTokens) || 0, outTokens: Number(llmAgg.outTokens) || 0,
      byTask: taskMap,
    },
    shotCount: shots.length, durationSum: shots.reduce((n, s) => n + (Number(s.duration) || 0), 0),
    validationErrors, validationCodes, coverage, semantic,
  }
  fs.writeFileSync(
    path.join(workDir, 'runs', `${String(runRecord.index).padStart(4, '0')}-${variant}-${sample.key.replace(':', '-')}-r${rep}.json`),
    JSON.stringify({ meta: runRecord, storyboard }, null, 2),
    'utf8'
  )
  allResults.push(runRecord)
  console.log(`[run ${runRecord.index}] ${sample.key} ${sample.category} ${variant}#${rep} ok=${runRecord.ok} shots=${shots.length} valErr=${validationErrors} llmCalls=${runRecord.llm.calls} inTok=${runRecord.llm.inTokens} wall=${(wallMs / 1000).toFixed(1)}s | 累计 calls=${totalCalls} inTok=${totalInTokens}`)
  return runRecord
}

const runPairs = []
for (const sample of samples) {
  for (let rep = 1; rep <= args.repeats; rep++) {
    // 交替执行顺序，抵消时间段/服务负载漂移
    const order = (rep + samples.indexOf(sample)) % 2 === 0 ? ['A', 'B'] : ['B', 'A']
    const pair = { sampleKey: sample.key, category: sample.category, rep, A: null, B: null }
    for (const arm of order) {
      // 预算护栏：在每次完整场景运行前检查累计量，达到上限即不再发起后续运行（单次运行内部不截断）。
      if (totalCalls >= args.maxCalls) {
        stoppedReason = `触发 --max-calls 预算护栏（累计调用 ${totalCalls} 次 >= 上限 ${args.maxCalls}）`
        break
      }
      if (totalInTokens >= args.budgetTokens) {
        stoppedReason = `触发 --budget-tokens 预算护栏（累计输入 ${totalInTokens} tokens >= 上限 ${args.budgetTokens}）`
        break
      }
      pair[arm] = await runOne(sample, arm, rep)
    }
    runPairs.push(pair)
    if (stoppedReason) break
  }
  if (stoppedReason) break
}

// ── 汇总与匿名盲评对导出 ──
function aggRuns(runs) {
  const n = runs.length || 1
  const sum = (fn) => runs.reduce((a, r) => a + fn(r), 0)
  const okRuns = runs.filter((r) => r.ok)
  const avgIn = runs.length ? sum((r) => r.llm.inTokens) / n : 0
  return {
    runs: runs.length, okRuns: okRuns.length,
    okRate: runs.length ? Number((okRuns.length / runs.length * 100).toFixed(1)) : 0,
    avgWallSec: Number((sum((r) => r.wallMs) / 1000 / n).toFixed(1)),
    avgLlmCalls: Number((sum((r) => r.llm.calls) / n).toFixed(1)),
    llmFailuresTotal: sum((r) => r.llm.failures || 0),
    okRunFailuresCount: runs.filter((r) => r.ok && (r.llm.failures || 0) === 0).length,
    avgInTokens: Math.round(avgIn),
    avgOutTokens: Math.round(sum((r) => r.llm.outTokens) / n),
    avgPlanInTokens: Math.round(sum((r) => r.llm.byTask['storyboard-plan']?.inTokens || 0) / n),
    avgPlanOutTokens: Math.round(sum((r) => r.llm.byTask['storyboard-plan']?.outTokens || 0) / n),
    avgCreativeInTokens: Math.round(sum((r) => (r.llm.byTask.storyboard?.inTokens || 0)) / n),
    avgCreativeCallSec: Number((runs.length
      ? sum((r) => {
        const t = r.llm.byTask.storyboard
        return t?.calls ? (t.latencyMs || 0) / t.calls / 1000 : 0
      }) / runs.length
      : 0).toFixed(1)),
    avgShotCount: Number((sum((r) => r.shotCount) / n).toFixed(1)),
    avgValidationErrors: Number((sum((r) => Math.max(0, r.validationErrors)) / n).toFixed(2)),
    avgCoverage: Number((sum((r) => r.coverage?.coverage ?? 0) / n).toFixed(3)),
    avgShotsWithClearConflict: Number((sum((r) => r.semantic.clearConflict) / n).toFixed(2)),
    avgShotsWithUncertain: Number((sum((r) => r.semantic.uncertain) / n).toFixed(2)),
    note: '当前通道流式创作调用返回的 SSE 不带 usage，ai_calls 对 task=storyboard 记录的 in_tokens/out_tokens 为 0（latency_ms 正常）；因此 avgInTokens 只反映非流式调用（计划与复核），创作层成本对比请同时看 avgCreativeInTokens 是否非 0 及 avgCreativeCallSec/调用次数。semanticReview 为模型复核口径。',
  }
}

function anonymizedShot(shot) {
  return {
    shotNumber: shot.shotNumber || shot.shot_number || '',
    duration: shot.duration,
    shotType: shot.shotType || shot.shot_type || '',
    cameraAngle: shot.cameraAngle || shot.camera_angle || '',
    cameraMovement: shot.cameraMovement || shot.camera_movement || '',
    description: shot.description || '',
    actionNote: shot.actionNote || shot.action_note || '',
    dialogue: shot.dialogue || null,
    finalFrame: shot.finalFrame || shot.final_frame || '',
    goal: shot.goal || '',
  }
}

function readRunStoryboard(metaRecord) {
  const file = path.join(workDir, 'runs', `${String(metaRecord.index).padStart(4, '0')}-${metaRecord.variant}-${metaRecord.sampleKey.replace(':', '-')}-r${metaRecord.rep}.json`)
  try { return JSON.parse(fs.readFileSync(file, 'utf8')).storyboard } catch { return null }
}

const blindPairs = []
const blindKey = {}
for (const pair of runPairs) {
  if (!pair.A?.ok || !pair.B?.ok) continue
  const sa = readRunStoryboard(pair.A)
  const sb = readRunStoryboard(pair.B)
  if (!sa?.scenes?.length || !sb?.scenes?.length) continue
  const pairId = `${pair.sampleKey}-r${pair.rep}`
  const aFirst = crypto.randomInt(0, 2) === 0
  const left = aFirst ? sa : sb
  const right = aFirst ? sb : sa
  blindPairs.push({
    pairId,
    scriptSceneText: (samples.find((s) => s.key === pair.sampleKey) || {}).sourceText || '',
    甲: { scenes: (left.scenes || []).map((sc) => ({ title: sc.title, shots: (sc.shots || []).map(anonymizedShot) })) },
    乙: { scenes: (right.scenes || []).map((sc) => ({ title: sc.title, shots: (sc.shots || []).map(anonymizedShot) })) },
  })
  blindKey[pairId] = { 甲: aFirst ? 'A' : 'B', 乙: aFirst ? 'B' : 'A' }
}

fs.mkdirSync(path.join(workDir, 'blind-key'), { recursive: true })
fs.writeFileSync(path.join(workDir, 'blind-pairs.json'), JSON.stringify(blindPairs, null, 2), 'utf8')
fs.writeFileSync(path.join(workDir, 'blind-key', 'blind-key.json'), JSON.stringify(blindKey, null, 2), 'utf8')

const allA = allResults.filter((r) => r.variant === 'A')
const allB = allResults.filter((r) => r.variant === 'B')
const summary = {
  ok: true, finishedAt: new Date().toISOString(), stoppedReason, mock: args.mock,
  mockStats: mockServer ? mockServer.stats() : undefined,
  args: { scenes: args.scenes, repeats: args.repeats, maxCalls: args.maxCalls, budgetTokens: args.budgetTokens, seed: args.seed },
  workDir, totals: { llmCalls: totalCalls, inTokens: totalInTokens },
  A: aggRuns(allA), B: aggRuns(allB),
  blindPairsCount: blindPairs.length,
  howToRead: [
    'B 相对 A 的 avgInTokens / avgCreativeInTokens 差值用于衡量「省了多少输入」。',
    '是否提质看 okRate / avgValidationErrors / avgCoverage 以及人工盲评 blind-pairs.json（盲评期间不要打开 blind-key/blind-key.json）。',
    'LLM 温度随机性大，样本与 repeats 不足时只能得到方向性线索，不要据此宣称显著提升或提升成片质量。',
  ],
}
fs.writeFileSync(path.join(workDir, 'summary.json'), JSON.stringify(summary, null, 2), 'utf8')
console.log('\n=== A/B 汇总 ===')
console.log(JSON.stringify({ A: summary.A, B: summary.B, stoppedReason, blindPairsCount: blindPairs.length }, null, 2))
console.log(`\n评测目录（generated 易失，请按需备份）：${workDir}`)

try { getDB()?.close?.() } catch { /* ignore */ }
if (mockServer) await mockServer.close()
