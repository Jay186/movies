// 时间计划 ↔ 镜长不变量（2026-12-26）：时间计划推导出的镜长必须等于镜头 duration。
// 出片契约门（storyboardContractValidator.validateActionTiming → applyShotTimingPlan）逐镜硬校验
// 且校验整集——任一镜不一致，整集所有段都出不了片。
// 成因：2026-12-25「亚秒切点」把推导规则从「逐镜向上取整」改为「毫秒精度」
//（shared/storyboardTiming.js）。规则变更前落库的镜仍是取整后的整数 duration，事件不变、
// 推导值变小，没有任何入口回头对齐——ep51/ep52 共 12 镜冲突、16 段全部被拦（代码回归，不是数据问题）。
// 对齐口径沿用平台既有机制（PUT 只改时长 / 单镜重写 / 计划补丁三处同款）：镜长不动，把原取整
// 余量并入 tailHoldSeconds，使推导镜长精确等于原 duration。只处理能证明是取整产物的行
//（duration 恰等于旧规则推导值 ceil）；其余不一致是真实冲突，照实返回、不碰。
// 幂等：合规库与已对齐库零写入，可反复执行（启动补课；所有写入口出口由 applyShotTimingPlan 守护）。
import { query, execute } from '../db.js'
import { config } from '../config.js'
import { applyShotTimingPlan, shotTimingEvaluation, timingPlanValue } from '../ai/shotTimingPlan.js'

const round3 = (n) => Math.round(n * 1000) / 1000

// 单集对齐。返回 { adjusted, conflicts }；调用方自行决定复检、日志与呈现。
export function alignEpisodeTimingPlanDurations(episodeId) {
  const rows = query(
    `SELECT s.* FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
     WHERE ss.episode_id = ? AND s.timing_plan_json > ''
     ORDER BY ss.scene_number, s.start_time, s.id`,
    [episodeId]
  )
  const durationMin = Number(config.storyboard?.cutDurationMin) || 0
  const adjusted = []
  const conflicts = []
  for (const row of rows) {
    const plan = timingPlanValue(row.timing_plan_json)
    if (!plan || typeof plan !== 'object') continue
    const stored = Number(row.duration)
    const current = shotTimingEvaluation(row)
    // 已一致，或计划本身另有错误（不属本不变量，交给扫描呈现）——都不动。
    if (!current || current.errors.length || stored === current.duration) continue
    const legacy = Math.max(durationMin, Math.ceil(current.recommendedSeconds))
    const report = (extra = {}) => conflicts.push({ episodeId, shotId: row.id, shotNumber: row.shot_number, duration: stored, derived: current.duration, ...extra })
    // 镜长不等于旧规则的取整结果 = 不是取整产物（手改过时长等真实冲突），保留原值。
    if (stored !== legacy) { report(); continue }
    const tail = round3((Number(plan.tailHoldSeconds) || 0) + stored - current.duration)
    const aligned = {
      ...plan,
      tailHoldSeconds: tail,
      tailReason: tail > 0 ? String(plan.tailReason || '').trim() || '延续末态以保持原镜长' : String(plan.tailReason || ''),
    }
    const candidate = shotTimingEvaluation({ ...row, timingPlan: aligned })
    // 自证：对齐后必须零错误且推导镜长恰等于原镜长，否则不落库。
    if (!candidate || candidate.errors.length || candidate.duration !== stored) { report(); continue }
    execute('UPDATE shots SET timing_plan_json = ? WHERE id = ?', [JSON.stringify(aligned), row.id])
    adjusted.push({ episodeId, shotId: row.id, shotNumber: row.shot_number, from: current.duration, to: stored, tailHoldSeconds: tail })
    // 与出片门同一函数做整行复核；仍抛错说明另有独立问题（如台词时间冲突），照实上报。
    try { applyShotTimingPlan({ ...row, timingPlan: aligned }) } catch (e) { report({ derived: stored, message: e.message }) }
  }
  return { adjusted, conflicts }
}

// 全库补课（启动时调用一次；幂等，合规库零写入）。日志列出每处调整，可审计可回滚（仅 timing_plan_json 的末尾保持字段）。
export function enforceAllEpisodesTimingPlanInvariants() {
  const eps = query('SELECT id FROM episodes ORDER BY id')
  const adjusted = []
  const conflicts = []
  const episodeIds = []
  for (const ep of eps) {
    try {
      const r = alignEpisodeTimingPlanDurations(ep.id)
      adjusted.push(...r.adjusted)
      conflicts.push(...r.conflicts)
      if (r.adjusted.length) episodeIds.push(ep.id)
    } catch (e) {
      console.warn(`[timingPlanInvariant] 集 ${ep.id} 对齐失败（跳过，不阻断启动）: ${e.message}`)
    }
  }
  if (adjusted.length) {
    console.log(`[timingPlanInvariant] 启动补课：${adjusted.length} 镜按末尾保持对齐镜长 → ${adjusted.map((a) => `集${a.episodeId}镜${a.shotNumber} ${a.from}s→${a.to}s(末尾保持${a.tailHoldSeconds}s)`).join('、')}`)
  }
  if (conflicts.length) {
    console.warn(`[timingPlanInvariant] ${conflicts.length} 镜时间计划推导镜长与提交不一致且不是取整产物（保留原值，走扫描与出片门）: ${conflicts.map((c) => `集${c.episodeId}镜${c.shotNumber} ${c.derived}s≠${c.duration}s${c.message ? `（${c.message}）` : ''}`).join('、')}`)
  }
  return { adjusted, conflicts, episodeIds }
}
