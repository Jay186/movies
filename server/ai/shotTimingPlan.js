import { config } from '../config.js'
import { parseDialogue } from './dialogue.js'
import { measureDialogueLine } from './dialogueTiming.js'
import { normalizeBeatText } from './scriptBeats.js'
import { perfGoalSegs, reactionReceiversOf } from './shared.js'
import { OFFSCREEN_STATE_MARKERS_CN } from './videoSemantics.js'
import { evaluateTimingPlan, timingPlanValue, timingSource, explicitHoldWindows, normalizeHoldScope } from '../../shared/storyboardTiming.js'

export { timingPlanValue, timingSource }
const rawPlan = (shot) => shot.timingPlan !== undefined ? shot.timingPlan : shot.timing_plan_json
const TIME_MARKER = /(?:\bAt\s*\d|\d+(?:\.\d+)?\s*(?:s\b|秒))/i

export function shotTimingEvaluation(shot) {
  const plan = timingPlanValue(rawPlan(shot))
  if (plan == null) return null
  const dialogue = parseDialogue(shot.dialogue)
  const result = evaluateTimingPlan(plan, {
    source: timingSource(shot, dialogue), lines: dialogue.map(measureDialogueLine),
    durationMin: config.storyboard.cutDurationMin, durationMax: config.storyboard.cutDurationMax ?? config.storyboard.durationMax,
  })
  let names = shot.characters
  if (typeof names === 'string') { try { names = JSON.parse(names) } catch { names = [] } }
  const declared = new Set(Array.isArray(names) ? names.map((entry) => String(entry?.name || entry)) : [])
  for (const event of Array.isArray(plan.events) ? plan.events : []) {
    const { scope } = normalizeHoldScope(event?.scope)
    if (scope && scope.targets !== 'all' && scope.targets.some((name) => !declared.has(name))) result.errors.push(`事件 ${event.id} 的保持目标不在本镜角色名单内`)
    if (event?.visibleEvidence !== undefined) {
      const evidence = typeof event.visibleEvidence === 'string' ? normalizeBeatText(event.visibleEvidence) : ''
      if (!['action', 'hold'].includes(event.kind) || !evidence) result.errors.push(`事件 ${event.id} 的可见证据须是非空的动作或保持描述`)
    }
  }
  if (TIME_MARKER.test(String(shot.actionNote ?? shot.action_note ?? ''))) result.errors.push('时间计划模式下，动作栏只写完整动作过程；原有秒数请在计划内核对，避免两份时间安排互相冲突')
  return { ...result, plan, dialogue }
}

const roundSec = (n) => Math.round((Number(n) || 0) * 1000) / 1000
const clipText = (text, max = 36) => {
  const value = String(text || '').trim()
  return value.length > max ? `${value.slice(0, max)}…` : value
}
const characterNamesOf = (shot) => {
  const raw = shot?.characters
  if (Array.isArray(raw)) return raw.map((x) => String(x || '').trim()).filter(Boolean)
  if (typeof raw !== 'string') return []
  try {
    const list = JSON.parse(raw)
    return Array.isArray(list) ? list.map((x) => String(x || '').trim()).filter(Boolean) : []
  } catch { return [] }
}

// 反应段写明「画外 / 未入画」或「无人 / 无反应」时，本镜没有可落地的画内反应：
// 台词贴切点与群像时长两条预算都不适用（2026-12-28 ep55 实测：18 条贴切点告警里 7 条是画外/无人）。
const OFFSCREEN_REACTION_RE = new RegExp([
  ...OFFSCREEN_STATE_MARKERS_CN, '画外', '画面之外', '镜头外',
].join('|'))
const NO_VISIBLE_REACTION_RE = /(无人|无反应|没有反应|没有任何反应)/

// 反应时间预算（仅提示，不阻断）：① 最后一句台词贴着镜尾切点、且时间计划无反应事件，
// 表演行反应段的反应没有时间落地；② 多人无台词镜的**主变化就是群像反应**、却短于下限。
// 只读时间计划与结构化字段，不猜剧情；无计划 / 计划本身有错（另有 error 上报）时跳过。
export function reactionPacingIssues(shot) {
  const result = shotTimingEvaluation(shot)
  if (!result || result.errors.length) return []
  const reactionText = String(perfGoalSegs(String(shot?.goal ?? ''))[3] || '').trim()
  if (!reactionText) return []
  if (OFFSCREEN_REACTION_RE.test(reactionText) || NO_VISIBLE_REACTION_RE.test(reactionText)) return []
  const windows = Array.isArray(result.windows) ? result.windows : []
  const hasReactionEvent = windows.some((w) => w?.id === 'react_receiver' || (w?.kind === 'action' && w?.phase === 'reaction'))
  const dialogueEnds = windows
    .filter((w) => w?.kind === 'dialogue')
    .map((w) => roundSec(w.end))
  const lastDialogueEnd = dialogueEnds.length ? Math.max(...dialogueEnds) : null
  const duration = roundSec(result.duration)
  const issues = []
  const charNames = characterNamesOf(shot)
  // 统一与自动排期同一份反应主体识别（shared.js reactionReceiversOf）：反应段必须点名至少一个
  // 本镜 characters 内、处于主语位的画内角色，才认为「本镜有反应需要落地」（2026-12-28 收紧误报）。
  const receivers = reactionReceiversOf(shot.goal, charNames)

  const tailMin = Math.max(0, Number(config.storyboard?.dialogueTailReactionMinSec ?? 0.4) || 0)
  if (receivers.length > 0 && lastDialogueEnd != null && tailMin > 0 && !hasReactionEvent) {
    const gap = roundSec(duration - lastDialogueEnd)
    if (gap < tailMin - 0.001) {
      issues.push({
        code: 'DIALOGUE_TAIL_NO_REACTION',
        message: `镜长 ${duration}s，最后一句台词在 ${lastDialogueEnd}s 收口，距镜尾只剩 ${Math.max(0, gap)}s（少于 ${tailMin}s），且时间计划里没有反应事件；表演行反应段「${clipText(reactionText)}」没有时间落地。请把台词提前收口、加反应事件或留足尾拍，或把反应归到下一镜`,
      })
    }
  }

  // 群像预算只判「主变化就是群像反应」的镜：反应主体复用上方 receivers（排除「留意/看向 X」宾语），
  // 执行事件的主体（→ 之前）必须点到其中一个反应主体。定场/准备/物证镜里顺带写到的静立反应不在此列。
  const groupMin = Math.max(0, Number(config.storyboard?.groupReactionMinSec ?? 1.8) || 0)
  const execWindow = windows.find((w) => w?.kind === 'action' && w?.phase === 'execution')
  const execSubjectText = String(execWindow?.visibleEvidence || '').split('→')[0]
  const reactionIsMainAction = receivers.some((name) => execSubjectText.includes(name))
  if (groupMin > 0 && lastDialogueEnd == null && charNames.length >= 2 && duration < groupMin - 0.001 && reactionIsMainAction) {
    issues.push({
      code: 'GROUP_REACTION_TOO_SHORT',
      message: `本镜的主变化是多人反应（${charNames.length} 名角色在场、无台词）但时长仅 ${duration}s（参考下限 ${groupMin}s）——群像反应在这么短的时间内演不完，容易切碎或看不清；请延长镜长或把这拍拆到下一镜`,
    })
  }
  return issues
}

// 所有生产与保存入口共用。声明的派生值发生冲突则拒写；平移不改镜内源或英文。
export function applyShotTimingPlan(shot, { checkDerived = true } = {}) {
  const result = shotTimingEvaluation(shot)
  if (!result) return shot
  if (result.errors.length) throw Object.assign(new Error(result.errors.join('；')), { code: 'TIMING_PLAN_INVALID', status: 422 })
  const start = Number(shot.startTime ?? shot.start_time) || 0
  if (checkDerived && shot.duration != null && Number(shot.duration) !== result.duration) throw Object.assign(new Error(`时间计划推导镜长 ${result.duration}s，与提交 ${shot.duration}s 冲突，请在时间计划中调整`), { code: 'TIMING_PLAN_CONFLICT', status: 422 })
  const windows = new Map(result.windows.filter((w) => w.kind === 'dialogue').map((w) => [w.dialogueIndex, w]))
  const dialogue = result.dialogue.map((d, i) => {
    const w = windows.get(i)
    const startTime = Math.round((start + w.start) * 1000) / 1000
    const endTime = Math.round((start + w.end) * 1000) / 1000
    if (checkDerived && ((d.startTime != null && Math.abs(Number(d.startTime) - startTime) > 0.001) || (d.endTime != null && Math.abs(Number(d.endTime) - endTime) > 0.001))) throw Object.assign(new Error(`第 ${i + 1} 句的时间与时间计划冲突`), { code: 'TIMING_PLAN_CONFLICT', status: 422 })
    return { ...d, startTime, endTime }
  })
  if (checkDerived && (shot.endTime ?? shot.end_time) != null && Math.abs(Number(shot.endTime ?? shot.end_time) - start - result.duration) > 0.001) throw Object.assign(new Error('镜尾时间与时间计划冲突'), { code: 'TIMING_PLAN_CONFLICT', status: 422 })
  return { ...shot, timingPlan: result.plan, duration: result.duration, startTime: start, endTime: Math.round((start + result.duration) * 1000) / 1000, dialogue }
}

export function shotTimingView(shot) {
  const result = shotTimingEvaluation(shot)
  return result ? { ...result, plan: undefined, dialogue: undefined } : {
    mode: 'legacy', lines: parseDialogue(shot.dialogue).map(measureDialogueLine),
    message: '台词时间为估算；动作尚未安排阶段，不能据此判断整镜最低完成时间',
  }
}

const mmssMmm = (sec) => {
  const totalMs = Math.max(0, Math.round(Number(sec || 0) * 1000))
  const m = Math.floor(totalMs / 60000)
  const s = Math.floor((totalMs % 60000) / 1000)
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(totalMs % 1000).padStart(3, '0')}`
}

// 阶段只引用当前动作正文；结构英文由固定阶段枚举生成。
// 时间戳一律用与切点行 `[Shot N] At MM:SS.mmm` 相同的片段时间钟（MM:SS.mmm），不用裸 S.SSs 镜内秒：
// 后镜裸写 `2.5-3.5s` 会与全局切点 `00:04.000` 时钟冲突（段 556 首镜声明 4s 实测 3.08s 根因之一）。
export function renderTimingPlan(shot, { cjk = false, compact = false, clipOffsetSeconds = 0, isLastInClip = true } = {}) {
  const result = shotTimingEvaluation(shot)
  if (!result) return ''
  if (result.errors.length) throw Object.assign(new Error(result.errors.join('；')), { code: 'TIMING_PLAN_INVALID' })
  const labels = cjk
    ? { dialogue: '台词演绎', preparation: '动作准备', execution: compact ? '所述动作' : '所述主要动作的执行', result: '所述动作结果', reaction: compact ? '反应' : '对所述动作的反应', pause: '停顿', hold: compact ? '保持姿态' : '保持所述姿态并延续允许的微动', actionDialogue: '所述动作与台词演绎同步进行' }
    : { dialogue: 'dialogue delivery', preparation: compact ? 'prepare' : 'Preparation for the described action', execution: compact ? 'action' : 'Execution of the described primary action', result: compact ? 'result' : 'Result of the described action', reaction: compact ? 'reaction' : 'Reaction to the described action', pause: 'pause', hold: compact ? 'hold + micro-movement' : 'Maintain the established pose with declared micro-movements continuing', actionDialogue: 'the described action continuing together with dialogue delivery' }
  const offset = Math.max(0, Number(clipOffsetSeconds) || 0)
  const clipStart = mmssMmm(offset)
  const clipEnd = mmssMmm(offset + result.duration)
  // 带 scope 的保持由 renderExplicitHoldEn 精确渲染一次；其余窗口（含台词）共同铺满本镜时间轴。
  const pool = result.windows.filter((w) => !(w.kind === 'hold' && w.scope !== undefined))
  // 整镜只有「执行主要动作」一个窗口且正好铺满镜长 = 没有阶段结构可交代，只是把动作正文复述成空话
  //（2026-12-19 实测段 539）。判据读时间计划结构，不做文本匹配。
  const only = pool.length === 1 ? pool[0] : null
  if (only && (only.phase || only.kind) === 'execution' && only.start === 0 && only.end === result.duration) return ''

  const tail = Math.max(0, Number(result.plan?.tailHoldSeconds) || 0)
  const contentEnd = result.contentSeconds
  const rows = pool.map((w) => ({ ...w, start: Math.round(w.start * 1000) / 1000, end: Math.round(w.end * 1000) / 1000 }))
  if (tail > 0) rows.push({ kind: 'hold', start: contentEnd, end: result.duration })
  const maxEnd = Math.max(0, ...rows.map((w) => w.end))
  if (maxEnd < result.duration - 0.0005) {
    rows.push({ kind: 'continue', start: Math.round(maxEnd * 1000) / 1000, end: result.duration })
  }

  // 时间切点扫描合并（2026-12-27 治本）：支持并行事件（台词与动作重叠推进）渲染为严格单调、
  // 无重叠区间的连续片段时间轴——每个小区间标注该时段内所有活跃行为，相邻同标签区间自动合并。
  // 旧版只按 start 排序拼接，遇并行事件会输出「00:00-01.200 action; 00:00.2-02.2 dialogue」重叠区间。
  const labelOfWindow = (w) => labels[w.phase || w.kind] || labels.execution
  const bounds = [...new Set([0, result.duration, ...rows.flatMap((w) => [w.start, w.end])]
    .map((n) => Math.round(Number(n) * 1000) / 1000))].filter((t) => t >= 0 && t <= result.duration).sort((a, b) => a - b)
  const segments = []
  for (let i = 0; i < bounds.length - 1; i++) {
    const s = bounds[i], e = bounds[i + 1]
    if (!(e > s + 0.0005)) continue
    const active = rows.filter((w) => w.start < e - 0.0005 && w.end > s + 0.0005)
    if (!active.length) continue
    const kinds = new Set(active.map((w) => w.kind))
    const phases = new Set(active.map((w) => w.phase || w.kind))
    let text
    if ((kinds.has('action') && kinds.has('dialogue'))) {
      text = labels.actionDialogue
    } else {
      const uniq = [...new Set(active.map(labelOfWindow))]
      text = uniq.join(cjk ? '与' : ' with ')
    }
    const last = segments[segments.length - 1]
    if (last && last.text === text && Math.abs(last.end - s) < 0.0015) last.end = e
    else segments.push({ start: s, end: e, text, isActionTail: kinds.has('action') || phases.has('continue') })
  }
  const cutTarget = isLastInClip ? (cjk ? `至 ${clipEnd}` : `until ${clipEnd}`) : (cjk ? `直至切点 ${clipEnd}` : `until the cut at ${clipEnd}`)
  const parts = segments.map((w, i) => {
    const range = `${mmssMmm(offset + w.start)}-${mmssMmm(offset + w.end)}`
    if (i === segments.length - 1) {
      return cjk
        ? `${range} ${w.text}，延续自然节奏${cutTarget}`
        : `${range} ${w.text} continuing at a measured natural pace ${cutTarget}`
    }
    return `${range} ${w.text}`
  })
  if (!parts.length) return ''
  return cjk
    ? `片内时间轴（本镜为 ${clipStart} 至 ${clipEnd}）：${parts.join('；')}。`
    : `${compact ? 'Clip timeline' : 'Clip timeline (within-shot phase schedule)'} (this shot spans ${clipStart} to ${clipEnd}): ${parts.join('; ')}.`
}

export function renderExplicitHoldEn(shot, { nameEnOf = (name) => name } = {}) {
  const result = shotTimingEvaluation(shot)
  if (!result) return ''
  if (result.errors.length) throw Object.assign(new Error(result.errors.join('；')), { code: 'TIMING_PLAN_INVALID' })
  return explicitHoldWindows(shot, { windows: result.windows }).map(({ start, end, scope }) => {
    const targets = scope.targets === 'all' ? 'all characters' : scope.targets.map(nameEnOf).join(' and ')
    const parts = scope.parts?.length ? `the ${scope.parts.map((part) => part.replace(/_/g, ' ')).join(' and ')} of ${targets}` : targets
    const action = scope.mode === 'freeze' ? `keep ${parts} completely still` : `maintain the established pose of ${parts} while declared micro-movements continue`
    return `Within this shot (local time), from ${start.toFixed(3)}s to ${end.toFixed(3)}s, ${action}.`
  }).join(' ')
}

// 中文简报用的同款：窗口与 renderExplicitHoldEn 同源（explicitHoldWindows），只换措辞，不另算时间。
export function renderExplicitHoldZh(shot) {
  const result = shotTimingEvaluation(shot)
  if (!result) return ''
  if (result.errors.length) throw Object.assign(new Error(result.errors.join('；')), { code: 'TIMING_PLAN_INVALID' })
  return explicitHoldWindows(shot, { windows: result.windows }).map(({ start, end, scope }) => {
    const names = scope.targets === 'all' ? '全体角色' : scope.targets.join('与')
    const parts = scope.parts?.length ? `${names}的${scope.parts.map((part) => part.replace(/_/g, ' ')).join('与')}` : names
    const action = scope.mode === 'freeze' ? `${parts}完全静止` : `${parts}保持既定姿态，已声明的微动继续`
    return `本镜第 ${start} 秒至 ${end} 秒：${action}。`
  }).join('')
}
