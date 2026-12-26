// 段级不变量（2026-10-14 生产管线治理）：段 = 一次 H3 生成单元，官方物理边界 4-15 整数秒
//（platform.minimax.io，config.js:391）。此前该口径只活在提取路径（ai/doubao.js
// normalizeStoryboard：Σ<4 末镜补齐、>15 留给创作裁决），其余所有「镜↔段」写入口——
// MOVE「每镜一段」迁移 / 整本保存 / 单镜时长编辑——都没有段级守护：
// ep29 存量 11 个 2-3s 段即迁移未归一的产物，单镜编辑还会让 segments.duration 与 Σ 脱钩。
//
// 本模块把不变量升格为全管线单一事实源，所有写入口出口处统一调用：
//   ① 段时长 = Σ镜时长（单一真相重算，消灭 stale）
//   ② Σ 超出段边界 → 保留镜内时长并记录 violations；组合或调整属于导演决策
//   ③ 锁定与非锁定镜均不自动延长来凑段长；结构扫描与出片门呈现实际冲突
//   ④ 时间轴按集连续重排（跨场链式顺延 + 台词绝对秒平移，与 shiftFollowingShots 同语义；
//      只推不拉——场首 start 晚于游标视为既有间隙，保留不闭合）
// 幂等：合规数据零写入，可安全反复执行（启动补课 / 保存后 / 编辑后共用）。
import { query, execute } from '../db.js'
import { config } from '../config.js'
import { parseDialogue, serializeDialogue } from '../ai/dialogue.js'

const r1 = (n) => Math.round((Number(n) || 0) * 1000) / 1000

function shiftDialogue(raw, delta) {
  const dlg = parseDialogue(raw)
  if (!Array.isArray(dlg) || !dlg.length) return null
  return serializeDialogue(dlg.map((d) => ({
    ...d,
    startTime: r1((Number(d.startTime) || 0) + delta),
    endTime: r1((Number(d.endTime) || 0) + delta),
  })))
}

// 单集归一。返回 { adjusted, violations }；调用方自行决定日志与呈现。
export function enforceEpisodeSegmentInvariants(episodeId) {
  const segMin = Math.max(1, Number(config.storyboard?.durationMin) || 4)
  const segMax = Math.max(segMin, Number(config.storyboard?.durationMax) || 15)
  const scenes = query('SELECT id FROM storyboard_scenes WHERE episode_id = ? ORDER BY scene_number', [episodeId])
  const adjusted = []
  const violations = []
  let cursor = null
  for (const scene of scenes) {
    const shots = query(
      `SELECT id, shot_number, duration, start_time, end_time, dialogue, segment_id, locked
       FROM shots WHERE storyboard_scene_id = ? ORDER BY start_time, id`,
      [scene.id]
    )
    if (!shots.length) continue
    const firstStart = r1(shots[0].start_time)
    // 只推不拉：上游增长把游标推过本场首镜起点则顺延；本场首镜起点晚于游标（既有间隙）则保留
    cursor = cursor == null ? firstStart : (firstStart > cursor ? firstStart : cursor)
    // 归组：连续同 segment_id 一段（与整本保存 buildSegments 同口径）；segment_id 为空的链自成一组
    const groups = []
    let cur = null
    for (const s of shots) {
      if (!cur || cur.segId !== (s.segment_id ?? null)) {
        cur = { segId: s.segment_id ?? null, shots: [] }
        groups.push(cur)
      }
      cur.shots.push(s)
    }
    for (const g of groups) {
      const sum = r1(g.shots.reduce((n, s) => n + (Number(s.duration) || 0), 0))
      if (sum < segMin || sum > segMax) {
        // 段边界用于校验制作请求，不授权改写镜内时间（包括锁定镜）。
        violations.push({ segmentId: g.segId, sceneId: scene.id, sum, min: segMin, max: segMax,
          lockedShotNumbers: g.shots.filter((s) => s.locked).map((s) => s.shot_number),
          shotNumbers: g.shots.map((s) => s.shot_number) })
      }
      for (const s of g.shots) {
        const dur = Number(s.duration) || 0
        const start = r1(cursor)
        const end = r1(start + dur)
        const shift = r1(start - s.start_time)
        const endDelta = r1(end - s.end_time)
        if (shift !== 0 || endDelta !== 0) {
          // 台词跟随 start 位移平移（窗口加宽不动台词——与 shiftFollowingShots 同语义）
          const dlg = shift !== 0 ? shiftDialogue(s.dialogue, shift) : null
          execute(
            'UPDATE shots SET start_time = ?, end_time = ?, dialogue = COALESCE(?, dialogue) WHERE id = ?',
            [start, end, dlg, s.id]
          )
        }
        cursor = end
      }
      if (g.segId != null) execute('UPDATE segments SET duration = ? WHERE id = ? AND (duration IS NULL OR duration != ?)', [sum, g.segId, sum])
    }
  }
  return { adjusted, violations }
}

// 全库补课（启动时调用一次；幂等，合规库零写入）。日志列出每处调整，可审计可回滚（纯时长/时间轴）。
export function enforceAllEpisodesSegmentInvariants() {
  const eps = query('SELECT id FROM episodes ORDER BY id')
  const allAdjusted = []
  const allViolations = []
  for (const ep of eps) {
    try {
      const r = enforceEpisodeSegmentInvariants(ep.id)
      allAdjusted.push(...r.adjusted.map((a) => ({ episodeId: ep.id, ...a })))
      allViolations.push(...r.violations.map((v) => ({ episodeId: ep.id, ...v })))
    } catch (e) {
      console.warn(`[segmentInvariant] 集 ${ep.id} 归一失败（跳过，不阻断启动）: ${e.message}`)
    }
  }
  if (allAdjusted.length) {
    console.log(`[segmentInvariant] 启动补课：${allAdjusted.length} 段收齐段下限 → ${allAdjusted.map((a) => `集${a.episodeId}段${a.segmentId ?? '?'} ${a.from}s→${a.to}s(镜${a.bumpedShotNumber})`).join('、')}`)
  }
  if (allViolations.length) {
    console.warn(`[segmentInvariant] ${allViolations.length} 段超出段边界（保留镜内时长，走扫描与出片门）: ${allViolations.map((v) => `集${v.episodeId}段${v.segmentId ?? '?'} ${v.sum}s`).join('、')}`)
  }
  return { adjusted: allAdjusted, violations: allViolations }
}
