// 出片语义门（2026-12-27 解耦）：只有已定位的内容冲突(clear-conflict)硬拦；
// uncertain / stale / not_checked / 未核源 收集为警告，需用户二次确认（confirmUnverified）后放行。
// 纯函数：状态由调用方注入，便于脚本零 DB 验证。
export function evaluateVideoSemanticGate(
  unitShots = [],
  stateOf = () => ({ status: 'not_checked', sourceChecked: false }),
  { unitLabel = '镜', preview = false, confirmUnverified = false } = {}
) {
  const semanticWarnings = []
  for (const row of Array.isArray(unitShots) ? unitShots : []) {
    const state = stateOf(row) || { status: 'not_checked', sourceChecked: false }
    if (state.status === 'pass' && state.sourceChecked) continue
    if (state.status === 'clear-conflict') {
      return {
        ok: false, needSemanticReview: true, hardConflict: true, semanticWarnings: [],
        shotId: row.id, shotNumber: row.shot_number,
        error: `${unitLabel} 镜 ${row.shot_number} 存在已定位的内容冲突，请先修正。结构检查无错误不能代替内容核对`,
      }
    }
    const label = state.status === 'uncertain' ? '内容复核为不确定（未发现明确冲突，尚未人工确认）'
      : state.status === 'stale' ? '内容核对已过期（原文/镜头已改动），尚未重新核对'
        : state.status === 'not_checked' ? '内容尚未核对'
          : '内容未完成来源核对'
    semanticWarnings.push({
      shotId: row.id,
      shotNumber: row.shot_number,
      segmentId: row.segment_id ?? null,
      status: state.status,
      sourceChecked: !!state.sourceChecked,
      code: 'SEMANTIC_REVIEW_PENDING',
      message: `镜 ${row.shot_number} ${label}`,
    })
  }
  if (semanticWarnings.length && !preview && !confirmUnverified) {
    return {
      ok: false, needSemanticReview: true, needSemanticConfirm: true, semanticWarnings,
      shotId: semanticWarnings[0].shotId, shotNumber: semanticWarnings[0].shotNumber,
      error: `${unitLabel} 有 ${semanticWarnings.length} 镜内容尚未核对或复核不确定（未发现明确冲突）。确认继续出片请二次确认后重试；也可先到分镜页核对内容`,
    }
  }
  return { ok: true, semanticWarnings }
}
