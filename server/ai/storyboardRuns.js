// 分镜提取运行台账（2026-12-27 评测闭环）：只做追加式审计，失败不影响生成主链。
// run_id 经 AsyncLocalStorage 传播，chatCompletion 据此把 ai_calls 归因到本次运行。
import { AsyncLocalStorage } from 'node:async_hooks'
import crypto from 'node:crypto'
import { execute, queryOne } from '../db.js'

const runStorage = new AsyncLocalStorage()

export function newStoryboardRunId() {
  return crypto.randomUUID()
}

export function currentStoryboardRunId() {
  return runStorage.getStore()?.runId || ''
}

export function createStoryboardRun({ episodeId = null, runId = '', trigger = 'extract' } = {}) {
  const id = String(runId || '').trim() || newStoryboardRunId()
  const startedAt = Date.now()
  let finished = false
  return {
    runId: id,
    episodeId: episodeId ?? null,
    trigger: trigger || 'extract',
    startedAt,
    finish(details = {}) {
      if (finished) return
      finished = true
      recordStoryboardRun({ runId: id, episodeId, trigger, startedAt, ...details })
    },
  }
}

export function runInStoryboardContext(run, fn) {
  const store = {
    runId: run?.runId || '',
    episodeId: run?.episodeId ?? null,
    trigger: run?.trigger || '',
  }
  return runStorage.run(store, fn)
}

function countCodes(items, pick) {
  const out = {}
  for (const item of Array.isArray(items) ? items : []) {
    const key = String(pick(item) || '').trim()
    if (!key) continue
    out[key] = (out[key] || 0) + 1
  }
  return out
}

// 失败原因摘要：校验错误码 + 本轮告警来源计数 + 顶层错误信息，落 failure_json。
export function failureSummary({ validationErrors = [], alerts = [], error = '' } = {}) {
  const out = {}
  const validation = countCodes(validationErrors, (item) => (typeof item === 'string' ? item : item?.code))
  const alertSources = countCodes(alerts, (item) => item?.source)
  if (Object.keys(validation).length) out.validation = validation
  if (Object.keys(alertSources).length) out.alerts = alertSources
  const message = String(error || '').trim()
  if (message) out.error = message.slice(0, 500)
  return out
}

export function recordStoryboardRun({
  runId, episodeId = null, trigger = 'extract', startedAt, finishedAt = Date.now(),
  status = 'failed', saved = false, errorMessage = '', validationErrorCount = 0, semanticPending = 0,
  sceneCount = 0, shotCount = 0, failure = null, llm = null,
} = {}) {
  if (!runId) return
  try {
    const agg = llm || queryOne(
      `SELECT COUNT(*) AS calls,
              SUM(CASE WHEN success = 0 THEN 1 ELSE 0 END) AS failures,
              SUM(COALESCE(in_tokens, 0)) AS inTokens,
              SUM(COALESCE(out_tokens, 0)) AS outTokens
         FROM ai_calls WHERE run_id = ? AND kind = 'llm'`,
      [runId]
    ) || {}
    const end = Number(finishedAt) || Date.now()
    const start = Number(startedAt) || end
    execute(
      `INSERT INTO storyboard_runs
        (run_id, episode_id, trigger, started_at, finished_at, wall_ms, status, saved, error_message,
         validation_error_count, semantic_pending, scene_count, shot_count, llm_calls, llm_failures,
         in_tokens, out_tokens, failure_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        runId, episodeId ?? null, trigger || 'extract', start, end, Math.max(0, end - start),
        String(status || 'failed'), saved ? 1 : 0, String(errorMessage || '').slice(0, 500),
        Number(validationErrorCount) || 0, Number(semanticPending) || 0,
        Number(sceneCount) || 0, Number(shotCount) || 0,
        Number(agg.calls) || 0, Number(agg.failures) || 0,
        Number(agg.inTokens) || 0, Number(agg.outTokens) || 0,
        JSON.stringify(failure && typeof failure === 'object' ? failure : (failure || {})),
      ]
    )
  } catch (e) {
    console.warn('[storyboardRuns] 记录运行台账失败（已忽略）:', e.message)
  }
}
