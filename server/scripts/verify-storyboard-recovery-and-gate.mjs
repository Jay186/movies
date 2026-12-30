// 分镜提取恢复闭环 + 出片语义门解耦验证（零付费）：
// 1) 语义门纯函数（clear-conflict 硬拦 / uncertain 等需二次确认 / 确认与预检放行）；
// 2) 运行台账（DB 副本上建 storyboard_runs / ai_calls.run_id 并写入校验）；
// 3) 关键接线静态断言（防止后续改动把恢复文案/草稿/确认流删掉）。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = path.resolve(serverRoot, '..')
const generated = path.join(serverRoot, 'generated')

// ── 1) 语义门纯函数 ──
{
  const { evaluateVideoSemanticGate } = await import('../ai/videoSemanticGate.js')
  const shots = [
    { id: 11, shot_number: '1-1', segment_id: null },
    { id: 12, shot_number: '1-2', segment_id: 3 },
  ]
  const states = { 11: { status: 'pass', sourceChecked: true }, 12: { status: 'uncertain', sourceChecked: true } }
  const stateOf = (row) => states[row.id]

  const mixed = evaluateVideoSemanticGate(shots, stateOf, { unitLabel: '段 1' })
  assert.equal(mixed.ok, false)
  assert.equal(mixed.needSemanticConfirm, true)
  assert.equal(mixed.needSemanticReview, true)
  assert.equal(mixed.semanticWarnings.length, 1)
  assert.equal(mixed.semanticWarnings[0].shotNumber, '1-2')
  assert.equal(mixed.semanticWarnings[0].segmentId, 3)
  assert.match(mixed.error, /有 1 镜内容尚未核对或复核不确定/)

  const confirmed = evaluateVideoSemanticGate(shots, stateOf, { unitLabel: '段 1', confirmUnverified: true })
  assert.equal(confirmed.ok, true)
  assert.equal(confirmed.semanticWarnings.length, 1, '确认放行仍须保留警告供留痕')

  const preview = evaluateVideoSemanticGate(shots, stateOf, { unitLabel: '段 1', preview: true })
  assert.equal(preview.ok, true, '预检不得因 uncertain 阻断，只报 warn')
  assert.equal(preview.semanticWarnings.length, 1)

  for (const status of ['uncertain', 'stale', 'not_checked', '']) {
    const gate = evaluateVideoSemanticGate([{ id: 21, shot_number: '2-1' }], () => ({ status, sourceChecked: false }))
    assert.equal(gate.ok, false, `${status || '无proof'} 未确认前应请求确认（非硬拦）`)
    assert.equal(gate.needSemanticConfirm, true)
  }

  // clear-conflict 恒硬拦，确认/预检都不放行
  const conflictStates = { 11: { status: 'clear-conflict', sourceChecked: true }, 12: { status: 'pass', sourceChecked: true } }
  for (const opts of [{}, { confirmUnverified: true }, { preview: true }, { preview: true, confirmUnverified: true }]) {
    const gate = evaluateVideoSemanticGate(shots, (row) => conflictStates[row.id], opts)
    assert.equal(gate.ok, false, 'clear-conflict 必须硬拦')
    assert.equal(gate.hardConflict, true)
    assert.equal(gate.needSemanticConfirm, undefined)
    assert.match(gate.error, /存在已定位的内容冲突/)
  }

  const allPass = evaluateVideoSemanticGate([shots[0]], () => ({ status: 'pass', sourceChecked: true }))
  assert.equal(allPass.ok, true)
  assert.equal(allPass.semanticWarnings.length, 0)
  console.log('semantic gate OK')
}

// ── 2) 运行台账：DB 副本上动态加载（设置 DB_PATH 后导入 db.js 触发 schema/migration） ──
const sourceDbPath = process.env.DB_PATH || path.join(serverRoot, 'data.db')
if (!fs.existsSync(sourceDbPath)) {
  console.log(`skip ledger test: source db not found at ${sourceDbPath}`)
} else {
  fs.mkdirSync(generated, { recursive: true })
  const workDir = fs.mkdtempSync(path.join(generated, 'verify-sb-recovery-'))
  const copyPath = path.join(workDir, 'data.db')
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(sourceDbPath + suffix)) fs.copyFileSync(sourceDbPath + suffix, copyPath + suffix)
  }
  process.env.DB_PATH = copyPath
  try {
    const runsMod = await import('../ai/storyboardRuns.js')
    const { logAiCall } = await import('../ai/aiLog.js')
    const { getDB, queryOne, query } = await import('../db.js')
    const db = getDB()

    const cols = db.prepare('PRAGMA table_info(ai_calls)').all().map((c) => c.name)
    assert(cols.includes('run_id'), 'ai_calls.run_id 迁移缺失')
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='storyboard_runs'").get()
    assert(table, 'storyboard_runs 表缺失')

    const runId = `verify-run-${Date.now()}`
    const run = runsMod.createStoryboardRun({ episodeId: 999999, runId, trigger: 'extract' })
    assert.equal(run.runId, runId)
    await runsMod.runInStoryboardContext(run, async () => {
      assert.equal(runsMod.currentStoryboardRunId(), runId)
      logAiCall({ kind: 'llm', task: 'storyboard-plan', episodeId: 999999, runId: runsMod.currentStoryboardRunId(), inTokens: 120, outTokens: 30, latencyMs: 50, success: true })
      logAiCall({ kind: 'llm', task: 'storyboard-plan-review', episodeId: 999999, runId: runsMod.currentStoryboardRunId(), inTokens: 10, outTokens: 2, latencyMs: 20, success: false, errorFamily: 'timeout', errorMsg: 'timeout' })
    })
    const summary = runsMod.failureSummary({ validationErrors: [{ code: 'A' }, { code: 'A' }, { code: 'B' }], alerts: [{ source: 'x' }, { source: 'x' }], error: 'boom' })
    assert.deepEqual(summary, { validation: { A: 2, B: 1 }, alerts: { x: 2 }, error: 'boom' })
    run.finish({
      status: 'draft_invalid', saved: false, validationErrorCount: 3, semanticPending: 2,
      sceneCount: 2, shotCount: 4, errorMessage: '终验失败', failure: summary,
    })
    run.finish({ status: 'success', saved: true }) // 幂等：第二次 finish 不得改写
    const row = queryOne('SELECT * FROM storyboard_runs WHERE run_id = ?', [runId])
    assert(row, '运行台账未落库')
    assert.equal(row.status, 'draft_invalid')
    assert.equal(row.saved, 0)
    assert.equal(row.scene_count, 2)
    assert.equal(row.shot_count, 4)
    assert.equal(row.validation_error_count, 3)
    assert.equal(row.semantic_pending, 2)
    assert.equal(row.llm_calls, 2, '台账应聚合本 run_id 的 llm 调用数')
    assert.equal(row.llm_failures, 1)
    assert.equal(row.in_tokens, 130)
    assert.equal(row.out_tokens, 32)
    assert.equal(JSON.parse(row.failure_json).validation.A, 2)
    const calls = query('SELECT run_id FROM ai_calls WHERE run_id = ?', [runId])
    assert.equal(calls.length, 2, 'ai_calls.run_id 归因缺失')
    console.log('run ledger OK')
    try { db.close() } catch { /* ignore */ }
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }) } catch { /* Windows 句柄占用时残留由 generated 定期覆盖 */ }
  }
}

// ── 3) 接线静态断言（结构性回归护栏，不涉及网络/LLM） ──
{
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8')
  const generateScript = read('server/routes/generate-script.js')
  assert(generateScript.includes("sbRun.finish({"), '/storyboard 未写运行台账')
  assert(generateScript.includes('status: \'draft_invalid\''), '422 分支未记 draft_invalid')
  assert(generateScript.includes('422 也落未确认草稿'), '422 分支未自动落草稿')
  assert(generateScript.includes('resumable: completedCount > 0'), '500 部分成果响应未带可续跑标记')
  assert(generateScript.includes('fileRun.finish({'), '/storyboard-from-file 未写运行台账')

  const projectStore = read('src/stores/project.js')
  assert(projectStore.includes('e.data.saved !== true'), '前端 422 未识别服务端已落草稿')
  assert(projectStore.includes('分镜生成中途结束，部分成果已保留'), '前端 500 部分成果未提示可续跑')
  assert(projectStore.includes('e?.data?.resumable') || projectStore.includes('e.data.resumable'), '前端 500 未识别可续跑标记')
  assert(projectStore.includes('e?.data?.needSemanticConfirm'), '前端未接语义门二次确认')
  assert(projectStore.includes('confirmUnverified: overrides.confirmUnverified === true'), '前端未透传 confirmUnverified')

  const videoView = read('src/views/VideoView.vue')
  assert(videoView.includes('semanticConfirmNotes'), '批量出片预检未收集语义确认项')
  assert(videoView.includes('confirmUnverified: true'), '批量出片确认后未透传 confirmUnverified')

  const videoRoute = read('server/routes/generate-video.js')
  assert(videoRoute.includes('evaluateVideoSemanticGate'), '出片门未使用语义门纯函数')
  assert(videoRoute.includes('needSemanticConfirm'), '出片路由未处理二次确认')
  assert(videoRoute.includes('preview: true, forceRetry: true'), '预检未按 preview 模式放行语义警告')
  assert(videoRoute.includes('confirmUnverified: params.confirmUnverified === true'), '队列执行前复核未继承确认标记')
  assert(videoRoute.includes('confirmUnverified: confirmUnverified === true'), '出片任务参数未固化确认标记')

  const doubao = read('server/ai/doubao.js')
  assert(doubao.includes('生成后复核基线异常'), '单镜重抽未做复核异常降级保留')
  assert(doubao.includes('RULE_ASSEMBLY_VERSION'), '规则装配版本未进指纹')
  assert(doubao.includes('planRuleContextOf'), '计划层未按场路由规则')
  assert(doubao.includes('currentStoryboardRunId'), 'chatCompletion 未消费 run 上下文')

  const episodes = read('server/routes/episodes.js')
  assert(episodes.includes("STORYBOARD_SOURCE_UNPREPARED' ? 422 : 502"), '单镜重抽复核基线异常未映射 422')
  assert(episodes.includes('failRegenRun('), '单镜重抽运行台账在失败/409/410 早退路径未收口')

  const cfg = read('server/config.js')
  assert(cfg.includes('STORYBOARD_RULE_ROUTING'), '规则路由开关缺失')
  assert(fs.existsSync(path.join(serverRoot, 'scripts/report-storyboard-metrics.mjs')), '报表脚本缺失')
  console.log('static wiring OK')
}

console.log('verify-storyboard-recovery-and-gate OK')
