// 生产质量快照：记录阶段级错误码计数，供趋势统计和前端质量状态展示。
// 只写元数据，不记录完整剧本、提示词或敏感配置。
import { query, queryOne, execute, transaction } from '../db.js'
import { isUserActionable } from './contractUserView.js'

// 用户口径计数：与 auto-fix remaining / scan userIssueCount 同一过滤口径
// （contractUserView.isUserActionable）——R 系启发式与 INTERNAL_ONLY 码不计入。
// 红条只数用户真能处理的，原始计数保留在 errorCount/warningCount 供内部趋势。
function countUserScope(issueCounts = {}) {
  let userErrorCount = 0
  let userWarningCount = 0
  for (const [code, n] of Object.entries(issueCounts.errors || {})) {
    if (isUserActionable({ code })) userErrorCount += Number(n) || 0
  }
  for (const [code, n] of Object.entries(issueCounts.warnings || {})) {
    if (isUserActionable({ code })) userWarningCount += Number(n) || 0
  }
  return { userErrorCount, userWarningCount }
}

// B4 锁定豁免（2026-11-03）：锁定=已人工确认定稿的镜头（含所属分段整体锁定）。
// 扫描结果中其条目被过滤、回写清空——定稿后不再反复报同一问题、不再产生
// "锁定了却永远红条"的死计数。跨镜校验的输入仍保留全集（衔接/密度类规则需要
// 相邻镜上下文），仅呈现层与计数豁免。返回镜头号集合（字符串）。
export function loadLockedShotNumbers(episodeId) {
  const id = Number(episodeId)
  if (!Number.isInteger(id) || id <= 0) return new Set()
  const rows = query(
    `SELECT s.shot_number FROM shots s
       JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
       LEFT JOIN segments g ON g.id = s.segment_id
     WHERE ss.episode_id = ? AND (s.locked = 1 OR g.locked = 1)`,
    [id]
  )
  return new Set(rows.map((r) => String(r.shot_number || '')).filter(Boolean))
}

const VALID_STAGES = new Set(['script', 'outline', 'assets', 'storyboard', 'video'])

function countByCode(items = []) {
  const counts = {}
  for (const item of Array.isArray(items) ? items : []) {
    const code = String(item?.code || 'UNKNOWN')
    counts[code] = (counts[code] || 0) + 1
  }
  return counts
}

function normalizeIssueInput(issues = []) {
  return (Array.isArray(issues) ? issues : [])
    .map((item) => ({ code: String(item?.code || 'UNKNOWN'), message: String(item?.message || '') }))
    .filter((item) => item.code)
}

export function recordQualitySnapshot({
  episodeId,
  stage,
  triggerType = '',
  status = 'unknown',
  errors = [],
  warnings = [],
  outlineVersion = 0,
  storyboardSource = '',
}) {
  const id = Number(episodeId)
  const normalizedStage = String(stage || '').trim()
  if (!Number.isInteger(id) || id <= 0) throw new Error('episodeId 无效')
  if (!VALID_STAGES.has(normalizedStage)) throw new Error(`未知质量阶段：${normalizedStage || '(空)'}`)
  const normalizedErrors = normalizeIssueInput(errors)
  const normalizedWarnings = normalizeIssueInput(warnings)
  execute(
    `INSERT INTO quality_snapshots
      (episode_id, stage, trigger_type, status, outline_version, storyboard_source, error_count, warning_count, issue_counts_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      normalizedStage,
      String(triggerType || '').trim(),
      String(status || 'unknown').trim(),
      Number(outlineVersion) || 0,
      String(storyboardSource || '').trim(),
      normalizedErrors.length,
      normalizedWarnings.length,
      JSON.stringify({ errors: countByCode(normalizedErrors), warnings: countByCode(normalizedWarnings) }),
    ]
  )
  return {
    stage: normalizedStage,
    triggerType: String(triggerType || '').trim(),
    status: String(status || 'unknown').trim(),
    errorCount: normalizedErrors.length,
    warningCount: normalizedWarnings.length,
  }
}

export function getQualitySummary(episodeId) {
  const id = Number(episodeId)
  if (!Number.isInteger(id) || id <= 0) return { stages: [], totals: { errorCount: 0, warningCount: 0, checkedStageCount: 0 } }
  const episode = queryOne('SELECT outline_version, storyboard_source FROM episodes WHERE id = ?', [id])
  const rows = query(
    `SELECT * FROM quality_snapshots
     WHERE episode_id = ? AND id IN (
       SELECT MAX(id) FROM quality_snapshots WHERE episode_id = ? GROUP BY stage
     )
     ORDER BY created_at DESC, id DESC`,
    [id, id]
  )
  const stages = rows.map((row) => ({
    stage: row.stage,
    triggerType: row.trigger_type || '',
    status: row.status,
    outlineVersion: row.outline_version || 0,
    storyboardSource: row.storyboard_source || '',
    errorCount: row.error_count || 0,
    warningCount: row.warning_count || 0,
    ...countUserScope(JSON.parse(row.issue_counts_json || '{}')),
    issueCounts: JSON.parse(row.issue_counts_json || '{}'),
    createdAt: row.created_at,
  }))
  return {
    episodeId: id,
    outlineVersion: episode?.outline_version || 0,
    storyboardSource: episode?.storyboard_source || '',
    stages,
    totals: {
      errorCount: stages.reduce((sum, stage) => sum + stage.errorCount, 0),
      warningCount: stages.reduce((sum, stage) => sum + stage.warningCount, 0),
      userErrorCount: stages.reduce((sum, stage) => sum + (stage.userErrorCount || 0), 0),
      userWarningCount: stages.reduce((sum, stage) => sum + (stage.userWarningCount || 0), 0),
      checkedStageCount: stages.length,
    },
  }
}

// 清理某集全部质量快照（随分镜重置等操作使用）；独立导出，避免直接暴露 DELETE。
export function clearQualitySnapshotsForEpisode(episodeId) {
  execute('DELETE FROM quality_snapshots WHERE episode_id = ?', [Number(episodeId) || 0])
}

export function transactionRecordQualitySnapshot(payload) {
  return transaction(() => recordQualitySnapshot(payload))
}
