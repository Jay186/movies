// 分镜提取只读评测报表（2026-12-27）：基于 storyboard_runs / ai_calls / shot_versions / proof。
// 只读打开数据库（readonly），不写任何表；数据库改动请先启动后端走 migrations。
//
// 用法：
//   node server/scripts/report-storyboard-metrics.mjs [--since 2026-12-01 | --since 2026-12-01T08:00:00Z]
//        [--episode 55] [--limit 10] [--json]
//
// 口径：
//   - 一次通过率 = storyboard_runs.status='success' 且 validation_error_count=0 的运行占比（run 级，按 run_id 去重）。
//   - 失败 Top = failure_json.validation / failure_json.alerts / ai_calls.error_family 计数（本次运行台账口径）。
//   - LLM 成本 = ai_calls(kind='llm') JOIN storyboard_runs.run_id，按 task 聚合。
//   - 语义复核分布 = shots.contract_issues_json/timing_plan_json 里的 semanticReview 原始状态
//     （不重算指纹过期，stale 需在 UI/scan-contract 侧实时看）。
//   - 人工修改量 = shot_versions 中 edited_by='manual' 且 reason IN (manual_edit, location_refs_edit)
//     的首条「编辑前快照」与当前 shots 行对比（近似口径，无字段级编辑事件表；auto_fix/regenerate 单列）。
import Database from 'better-sqlite3'
import { config } from '../config.js'

function parseArgs(argv) {
  const args = { since: '', episode: null, limit: 10, json: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--json') args.json = true
    else if (a === '--since') args.since = String(argv[++i] || '')
    else if (a === '--episode') args.episode = Number(argv[++i]) || null
    else if (a === '--limit') args.limit = Math.max(1, Number(argv[++i]) || 10)
    else if (a === '--help' || a === '-h') {
      console.log('用法: node server/scripts/report-storyboard-metrics.mjs [--since ISO|YYYY-MM-DD] [--episode ID] [--limit N] [--json]')
      process.exit(0)
    }
  }
  return args
}

function parseSince(value) {
  const s = String(value || '').trim()
  if (!s) return null
  // 纯日期按本地日界起算；带时间按 Date.parse（ISO 无时区按本地）。
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T00:00:00` : s
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : null
}

function safeJson(value, fallback) {
  if (value && typeof value === 'object') return value
  try { const parsed = JSON.parse(value || 'null'); return parsed ?? fallback } catch { return fallback }
}

function parseIntOrZero(v) { return Number.isFinite(Number(v)) ? Number(v) : 0 }

function normalizeDiffValue(value) {
  if (value == null) return ''
  if (typeof value === 'string') return value.trim()
  try { return JSON.stringify(value) } catch { return String(value) }
}

const EDIT_FIELDS = [
  'description', 'action_note', 'final_frame', 'dialogue', 'duration',
  'shot_type', 'camera_angle', 'camera_elevation', 'camera_movement',
  'characters', 'scene_assets', 'prop_assets', 'purpose', 'goal',
  'transition_in', 'human_voice', 'world_state_in', 'world_state_out',
]

function buildReport(args) {
  const db = new Database(config.db.path, { readonly: true })
  const report = {
    generatedAt: new Date().toISOString(),
    dbPath: config.db.path,
    filters: { since: args.since || '', episode: args.episode, limit: args.limit },
    notes: [
      '一次通过率 = status=success 且 validation_error_count=0 的运行占比',
      '语义复核分布为库内原始 proof 状态，未重算指纹过期（过期判定以 UI/scan-contract 为准）',
      '人工修改量来自 shot_versions 首条人工编辑前快照与当前行对比（近似口径）',
    ],
  }
  try {
    const hasRuns = Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='storyboard_runs'").get())
    if (!hasRuns) {
      report.error = 'storyboard_runs 表不存在：请先启动一次后端完成 schema/migration'
      return report
    }
    const sinceMs = parseSince(args.since)
    const where = []
    const params = []
    if (sinceMs != null) { where.push('started_at >= ?'); params.push(sinceMs) }
    if (args.episode != null) { where.push('episode_id = ?'); params.push(args.episode) }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
    const runs = db.prepare(`SELECT * FROM storyboard_runs ${whereSql} ORDER BY started_at DESC, id DESC`).all(...params)

    // ── 运行概览 ──
    const statusCounts = {}
    const triggerCounts = {}
    const wallLens = []
    let firstPass = 0
    for (const run of runs) {
      statusCounts[run.status] = (statusCounts[run.status] || 0) + 1
      triggerCounts[run.trigger] = (triggerCounts[run.trigger] || 0) + 1
      if (Number(run.wall_ms) > 0) wallLens.push(Number(run.wall_ms))
      if (run.status === 'success' && parseIntOrZero(run.validation_error_count) === 0) firstPass += 1
    }
    wallLens.sort((a, b) => a - b)
    const avg = (arr) => arr.length ? Math.round(arr.reduce((n, x) => n + x, 0) / arr.length) : 0
    const p50 = (arr) => arr.length ? arr[Math.floor(arr.length / 2)] : 0
    report.runs = {
      total: runs.length,
      byStatus: statusCounts,
      byTrigger: triggerCounts,
      firstPass,
      firstPassRate: runs.length ? Number((firstPass / runs.length * 100).toFixed(1)) : 0,
      wallMs: {
        avg: avg(wallLens),
        p50: p50(wallLens),
        max: wallLens.length ? wallLens[wallLens.length - 1] : 0,
      },
      llmCalls: runs.reduce((n, r) => n + parseIntOrZero(r.llm_calls), 0),
      llmFailures: runs.reduce((n, r) => n + parseIntOrZero(r.llm_failures), 0),
      inTokens: runs.reduce((n, r) => n + parseIntOrZero(r.in_tokens), 0),
      outTokens: runs.reduce((n, r) => n + parseIntOrZero(r.out_tokens), 0),
    }

    // ── 失败原因 Top ──
    const failureCounts = { validation: {}, alerts: {}, aiErrors: {}, runErrors: {} }
    const bump = (bucket, key) => {
      const k = String(key || '').trim()
      if (!k) return
      bucket[k] = (bucket[k] || 0) + 1
    }
    for (const run of runs) {
      const failure = safeJson(run.failure_json, {})
      for (const [k, n] of Object.entries(failure?.validation || {})) failureCounts.validation[k] = (failureCounts.validation[k] || 0) + parseIntOrZero(n)
      for (const [k, n] of Object.entries(failure?.alerts || {})) failureCounts.alerts[k] = (failureCounts.alerts[k] || 0) + parseIntOrZero(n)
      if (failure?.error) bump(failureCounts.runErrors, String(failure.error).slice(0, 60))
    }
    const runIds = runs.map((r) => r.run_id).filter(Boolean)
    if (runIds.length) {
      const placeholders = runIds.map(() => '?').join(',')
      const errRows = db.prepare(
        `SELECT error_family, COUNT(*) AS n FROM ai_calls
          WHERE kind='llm' AND success=0 AND run_id IN (${placeholders}) GROUP BY error_family`
      ).all(...runIds)
      for (const row of errRows) failureCounts.aiErrors[row.error_family || 'unknown'] = parseIntOrZero(row.n)
    }
    const topOf = (bucket) => Object.entries(bucket).sort((a, b) => b[1] - a[1]).slice(0, args.limit).map(([key, count]) => ({ key, count }))
    report.failureTop = {
      validation: topOf(failureCounts.validation),
      alerts: topOf(failureCounts.alerts),
      aiErrors: topOf(failureCounts.aiErrors),
      runErrors: topOf(failureCounts.runErrors),
    }

    // ── 按 task 的 LLM 调用与耗时 ──
    if (runIds.length) {
      const placeholders = runIds.map(() => '?').join(',')
      report.llmByTask = db.prepare(
        `SELECT task,
                COUNT(*) AS calls,
                SUM(CASE WHEN success=0 THEN 1 ELSE 0 END) AS failures,
                ROUND(AVG(latency_ms)) AS avgLatencyMs,
                SUM(COALESCE(in_tokens, 0)) AS inTokens,
                SUM(COALESCE(out_tokens, 0)) AS outTokens
           FROM ai_calls
          WHERE kind='llm' AND run_id IN (${placeholders})
          GROUP BY task ORDER BY calls DESC`
      ).all(...runIds)
    } else {
      report.llmByTask = []
    }

    // ── 语义复核原始 proof 分布（限制在本报表涉及的集） ──
    const episodeIds = [...new Set(runs.map((r) => r.episode_id).filter((id) => id != null))]
    if (args.episode != null && !episodeIds.includes(args.episode)) episodeIds.push(args.episode)
    const semantic = { totalShots: 0, status: {}, reviewer: {} }
    const manual = { totalShots: 0, editedShots: 0, changedShots: 0, changeFields: {}, avgChangedFields: 0, aiRegenShots: 0, autoFixShots: 0 }
    if (episodeIds.length) {
      const placeholders = episodeIds.map(() => '?').join(',')
      const shotRows = db.prepare(
        `SELECT s.id, s.contract_issues_json, s.timing_plan_json
           FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
          WHERE ss.episode_id IN (${placeholders})`
      ).all(...episodeIds)
      semantic.totalShots = shotRows.length
      for (const row of shotRows) {
        const contract = safeJson(row.contract_issues_json, {})
        const timing = safeJson(row.timing_plan_json, {})
        const proof = contract?.semanticReview || timing?.semanticReview || null
        const status = proof?.status || 'none'
        const reviewer = proof?.reviewer || 'none'
        semantic.status[status] = (semantic.status[status] || 0) + 1
        semantic.reviewer[reviewer] = (semantic.reviewer[reviewer] || 0) + 1
      }

      manual.totalShots = shotRows.length
      const currentRows = db.prepare(
        `SELECT s.* FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
          WHERE ss.episode_id IN (${placeholders})`
      ).all(...episodeIds)
      const currentById = new Map(currentRows.map((row) => [row.id, row]))
      const versionRows = db.prepare(
        `SELECT shot_id, version, edited_by, reason, snapshot FROM shot_versions
          WHERE episode_id IN (${placeholders}) ORDER BY version ASC, id ASC`
      ).all(...episodeIds)
      const firstManual = new Map()
      const regenShots = new Set()
      const autoFixShots = new Set()
      for (const row of versionRows) {
        if (row.edited_by === 'manual' && ['manual_edit', 'location_refs_edit'].includes(row.reason) && !firstManual.has(row.shot_id)) {
          firstManual.set(row.shot_id, row)
        }
        if (row.reason === 'regenerate') regenShots.add(row.shot_id)
        if (row.reason === 'auto_fix') autoFixShots.add(row.shot_id)
      }
      manual.editedShots = firstManual.size
      manual.aiRegenShots = regenShots.size
      manual.autoFixShots = autoFixShots.size
      let changedFieldTotal = 0
      for (const [shotId, before] of firstManual) {
        const current = currentById.get(shotId)
        if (!current) continue
        const snapshot = safeJson(before.snapshot, {})
        const changed = []
        for (const field of EDIT_FIELDS) {
          if (normalizeDiffValue(snapshot[field]) !== normalizeDiffValue(current[field])) changed.push(field)
        }
        if (changed.length) {
          manual.changedShots += 1
          changedFieldTotal += changed.length
          for (const field of changed) manual.changeFields[field] = (manual.changeFields[field] || 0) + 1
        }
      }
      manual.avgChangedFields = manual.changedShots ? Number((changedFieldTotal / manual.changedShots).toFixed(2)) : 0
      manual.editRate = manual.totalShots ? Number((manual.editedShots / manual.totalShots * 100).toFixed(1)) : 0
      manual.changeFields = Object.entries(manual.changeFields).sort((a, b) => b[1] - a[1]).slice(0, args.limit).map(([field, count]) => ({ field, count }))
    }
    report.semantic = semantic
    report.manualEdit = manual
    return report
  } finally {
    try { db.close() } catch { /* ignore */ }
  }
}

function renderMarkdown(report) {
  const lines = []
  const pct = (n) => `${n}%`
  lines.push('# 分镜提取评测报表')
  lines.push('')
  lines.push(`- 生成时间：${report.generatedAt}（UTC）`)
  lines.push(`- 过滤：since=${report.filters.since || '(全部)'}，episode=${report.filters.episode ?? '(全部)'}`)
  lines.push('- 口径：')
  for (const note of report.notes) lines.push(`  - ${note}`)
  lines.push('')
  if (report.error) { lines.push(`> ${report.error}`); return lines.join('\n') }
  const r = report.runs
  lines.push('## 1. 运行概览')
  lines.push('')
  lines.push(`- 运行次数：${r.total}（trigger: ${Object.entries(r.byTrigger).map(([k, v]) => `${k}=${v}`).join(' / ') || '无'}）`)
  lines.push(`- 状态分布：${Object.entries(r.byStatus).map(([k, v]) => `${k}=${v}`).join(' / ') || '无'}`)
  lines.push(`- 一次通过率：${r.firstPass}/${r.total} = ${pct(r.firstPassRate)}`)
  lines.push(`- 墙钟耗时：avg ${r.wallMs.avg}ms / p50 ${r.wallMs.p50}ms / max ${r.wallMs.max}ms`)
  lines.push(`- LLM 调用：${r.llmCalls} 次（失败 ${r.llmFailures}）；tokens：in ${r.inTokens} / out ${r.outTokens}`)
  lines.push('')
  lines.push('## 2. 失败原因 Top')
  lines.push('')
  for (const [label, items] of [
    ['校验错误码', report.failureTop.validation],
    ['生成期告警来源', report.failureTop.alerts],
    ['LLM 错误族', report.failureTop.aiErrors],
    ['运行错误', report.failureTop.runErrors],
  ]) {
    lines.push(`- ${label}：${items.length ? items.map((x) => `${x.key}×${x.count}`).join('、') : '无'}`)
  }
  lines.push('')
  lines.push('## 3. 按 task 的 LLM 调用')
  lines.push('')
  if (!report.llmByTask.length) lines.push('- 无（需要 storyboard_runs 与 ai_calls.run_id 有对应记录）')
  else {
    lines.push('| task | 调用 | 失败 | 平均耗时(ms) | in tokens | out tokens |')
    lines.push('|---|---:|---:|---:|---:|---:|')
    for (const row of report.llmByTask) {
      lines.push(`| ${row.task} | ${row.calls} | ${row.failures} | ${row.avgLatencyMs ?? 0} | ${row.inTokens ?? 0} | ${row.outTokens ?? 0} |`)
    }
  }
  lines.push('')
  lines.push('## 4. 语义复核原始 proof 分布')
  lines.push('')
  const sem = report.semantic
  lines.push(`- 镜头总数：${sem.totalShots}`)
  lines.push(`- proof 状态：${Object.entries(sem.status).map(([k, v]) => `${k}=${v}`).join(' / ') || '无'}`)
  lines.push(`- proof 复核方：${Object.entries(sem.reviewer).map(([k, v]) => `${k}=${v}`).join(' / ') || '无'}`)
  lines.push('')
  lines.push('## 5. 人工修改量（近似）')
  lines.push('')
  const m = report.manualEdit
  lines.push(`- 镜头总数：${m.totalShots}；有人工编辑快照：${m.editedShots}（${m.editRate ?? 0}%）；相对编辑前有改动：${m.changedShots}`)
  lines.push(`- 手工改动镜平均改动字段数：${m.avgChangedFields}`)
  lines.push(`- 改动字段 Top：${m.changeFields.length ? m.changeFields.map((x) => `${x.field}×${x.count}`).join('、') : '无'}`)
  lines.push(`- 另外：AI 重生成镜=${m.aiRegenShots}，自动修复镜=${m.autoFixShots}`)
  return lines.join('\n')
}

const args = parseArgs(process.argv.slice(2))
let report
try {
  report = buildReport(args)
} catch (e) {
  console.error(`[report-storyboard-metrics] 失败：${e.message}`)
  process.exit(1)
}
if (args.json) console.log(JSON.stringify(report, null, 2))
else console.log(renderMarkdown(report))
