// 启动对账 · 镜头级过期告警（2026-11-01，C 端降噪）
// ---------------------------------------------------------------------------
// 出片页的告警应只包含「当前数据仍然成立的问题」。本模块在启动时按当前镜数据客观复核
// 镜头级告警，数据已证明修复的标记处置（留 resolved_at 供审计，不删除）：
//   · anchorHealConflict         末帧锚补丁对当前数据已算不出（锚齐了 / 冲突声明已撤）
//   · performanceLineNoReaction  表演行已有「反应」段（判据同产生侧，含英文标签）
// （2026-11-22 中英双轨退役：原 compileNegConstraint / renderMediumGuard /
//   faceFeatureGuard / renderMediumCompileGuard 四类的自动归档判据依赖英文列与编译稿
//   快照，随英文列体系一并删除——这些告警改为人工处置，产出侧不受影响。）
// 判据一律从产生侧模块导入（compileShot.js / storyboardMaintenance.js），不抄第二份词表。
// 只做「能被数据客观证明已过期」的；主观判定类（资产对账/空间组等）仍由用户处置。
// 幂等：重复执行 0 行。复发不受影响——recordAlert 指纹口径下，处置后再触发 = 新议题落新行。
import { query, queryOne, execute } from '../db.js'
import { config } from '../config.js'
import { computeFinalFrameAnchorPatch } from './storyboardMaintenance.js'
import { hasPerformanceReactionSegment } from './compileShot.js'
import { RUN_ALERT_SOURCES } from './alerts.js'

export function reconcileStaleAlerts() {
  let resolved = 0
  try {
    const rows = query(
      `SELECT id, source, shot_id, created_at FROM system_alerts
       WHERE (resolved_at IS NULL OR resolved_at = '')
         AND source IN ('anchorHealConflict', 'performanceLineNoReaction',
                        'generateStoryboard', 'generateStoryboardFromFile', 'finalStateSkipped',
                        'sceneCoverageGap', 'creativeLanguageHard')
      `
    )
    for (const row of rows) {
      // 运行级失败告警的时效归档（2026-11-09 C 端体验）：一次运行的失败记录不是持续
      // 状态——修复后或用户放弃后挂着只会吓人（历史失败被当「现在还在失败」）。
      // 超 runtimeErrorStaleHours（默认 24h）自动归档；新一轮运行开始时的即时归档
      // 见 alerts.archivePreviousRunAlerts（generate-script 入口调用）。名单直接
      // import alerts.RUN_ALERT_SOURCES（单一来源，不再两处同步改）。
      if (RUN_ALERT_SOURCES.includes(row.source)) {
        const staleHours = Number(config.alerts?.runtimeErrorStaleHours) || 24
        const createdAt = new Date(String(row.created_at || '').replace(' ', 'T') + 'Z') // 库内 UTC
        const timedOut = !Number.isNaN(createdAt.getTime())
          && (Date.now() - createdAt.getTime()) > staleHours * 3600e3
        if (timedOut) {
          execute(
            "UPDATE system_alerts SET resolved_at = ? WHERE id = ? AND (resolved_at IS NULL OR resolved_at = '')",
            [`${new Date().toISOString()} #stale-run`, row.id]
          )
          resolved++
        }
        continue
      }
      const shot = queryOne(
        `SELECT final_frame, world_state_out, goal FROM shots WHERE id = ?`,
        [row.shot_id]
      )
      if (!shot) continue // 镜已删除的归孤儿清扫管，不在此处理
      let stale = false
      if (row.source === 'anchorHealConflict') {
        // 归档判据 = 当前无冲突（2026-11-09）：旧判据要求 patch === null，但冲突镜的
        // patch 恒返回 { conflicts:[...] } 非 null——判据与返回值错位，真修好的镜也
        // 永不归档，保存/同步每跑一遍自愈就重报一次（occurrences 滚成 ×22 的机制）。
        // 改为「补丁为 null（无需补）或补丁无冲突（可按角色归属补齐）」。
        const patch = computeFinalFrameAnchorPatch(shot.final_frame, shot.world_state_out, '')
        stale = !patch || !(patch.conflicts || []).length
      } else if (row.source === 'performanceLineNoReaction') {
        stale = hasPerformanceReactionSegment(shot.goal)
      }
      if (!stale) continue
      execute(
        "UPDATE system_alerts SET resolved_at = ? WHERE id = ? AND (resolved_at IS NULL OR resolved_at = '')",
        [`${new Date().toISOString()} #stale-data`, row.id]
      )
      resolved++
    }
  } catch (e) {
    console.warn('[alerts] 镜头级过期告警对账失败（不影响启动）:', e.message)
    return 0
  }
  return resolved
}
