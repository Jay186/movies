// 前后端共用的镜内时间计算；不依赖环境、数据库或模型。估时参数由服务端提供。
import { normalizeStateChanges } from './storyboardState.js'
export const TIMING_PLAN_VERSION = 1
export const ACTION_PHASES = Object.freeze({ preparation: '准备', execution: '主要动作', result: '结果', reaction: '反应' })
const round = (n) => Math.round(n * 1000) / 1000
const num = (v) => typeof v === 'number' && Number.isFinite(v) ? v : NaN

export function timingPlanValue(raw) {
  if (raw == null || raw === '') return null
  if (typeof raw === 'string') {
    try { return JSON.parse(raw) } catch { return raw }
  }
  return raw
}

export function timingSource(shot, lines) {
  return {
    actionNote: String(shot.actionNote ?? shot.action_note ?? '').trim(),
    dialogue: lines.map((d) => ({ character: String(d.character || ''), text: String(d.text || ''), tone: String(d.tone || ''), pauseSeconds: Number(d.pauseSeconds) || 0 })),
  }
}

// 备注及可伸缩建议不进入成片指纹；只投递实际时间安排。
export function timingPlanContent(raw) {
  const plan = timingPlanValue(raw)
  if (plan == null) return null
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.events)) return { invalid: plan }
  return { version: plan.version, tailHoldSeconds: plan.tailHoldSeconds, events: plan.events.map((e) => ({
    id: e?.id, kind: e?.kind, phase: e?.phase, dialogueIndex: e?.dialogueIndex,
    after: e?.after, offsetSeconds: e?.offsetSeconds, durationSeconds: e?.durationSeconds,
    ...(e?.sourceRefs !== undefined ? { sourceRefs: e.sourceRefs } : {}),
    ...(e?.subjects !== undefined ? { subjects: e.subjects } : {}),
    ...(e?.scope !== undefined ? { scope: e.scope } : {}),
    ...(e?.stateChanges !== undefined ? { stateChanges: e.stateChanges } : {}),
  })) }
}

export function normalizeHoldScope(raw) {
  if (raw === undefined) return { scope: null, errors: [] }
  const errors = []
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { scope: null, errors: ['保持作用域必须是对象'] }
  const targets = raw.targets === 'all' ? 'all' : Array.isArray(raw.targets) ? raw.targets.map((name) => String(name || '').trim()) : []
  if (!['pose', 'freeze'].includes(raw.mode)) errors.push('保持作用域 mode 必须是 pose 或 freeze')
  if (targets !== 'all' && (!targets.length || targets.some((name) => !name) || new Set(targets).size !== targets.length)) errors.push('保持作用域须指定 all 或不重复的角色名数组')
  if (raw.parts !== undefined && (!Array.isArray(raw.parts) || raw.parts.some((part) => typeof part !== 'string' || !/^[a-z][a-z0-9_]*$/.test(part)) || new Set(raw.parts).size !== raw.parts.length)) errors.push('保持部位须为不重复的英文部位标识数组；空数组表示所选角色全身')
  if (raw.trimSafe !== undefined && typeof raw.trimSafe !== 'boolean') errors.push('trimSafe 必须为布尔值')
  if (raw.trimSafe === true && (raw.mode !== 'freeze' || targets !== 'all' || raw.parts?.length)) errors.push('仅全体全身冻结可显式声明安全裁尾')
  return { scope: errors.length ? null : { mode: raw.mode, targets, ...(raw.parts?.length ? { parts: [...raw.parts] } : {}), ...(raw.trimSafe !== undefined ? { trimSafe: raw.trimSafe } : {}) }, errors }
}

// after 表示完成后才开始；无依赖的事件可以同时发生。offset 是依赖完成后的等待。
// 动作秒数来自明确的导演提议，不能当作文本推算出的物理下限。
export function evaluateTimingPlan(plan, { source, lines = [], durationMin, durationMax } = {}) {
  const errors = [], warnings = [], windows = [], memo = new Map(), visiting = new Set()
  const fail = (message) => errors.push(message)
  if (!plan || typeof plan !== 'object' || Array.isArray(plan) || plan.version !== TIMING_PLAN_VERSION || !Array.isArray(plan.events)) {
    return { errors: ['时间计划必须是版本 1 的事件对象'], warnings, windows }
  }
  if (source && (plan.source?.actionNote !== source.actionNote || !Array.isArray(plan.source?.dialogue)
    || plan.source.dialogue.length !== source.dialogue.length || source.dialogue.some((line, i) => Object.keys(line).some((key) => line[key] !== plan.source.dialogue[i]?.[key])))) fail('时间计划绑定的动作或台词已改变，请重新核对并绑定当前内容')
  if (!plan.events.length) fail('时间计划至少需要一个事件；无动作和台词时可明确安排保持')
  if (!Number.isFinite(num(plan.tailHoldSeconds)) || plan.tailHoldSeconds < 0) fail('末尾保持必须是非负秒数')
  if (plan.tailHoldSeconds > 0 && !String(plan.tailReason || '').trim()) fail('请说明末尾保持的用途')
  const byId = new Map(), dialogueRefs = new Set()
  let executions = 0
  for (const e of plan.events) {
    if (!e || typeof e !== 'object' || !String(e.id || '').trim() || byId.has(e.id)) { fail('事件编号缺失或重复'); continue }
    byId.set(e.id, e)
    if (!['action', 'dialogue', 'pause', 'hold'].includes(e.kind)) fail(`事件 ${e.id} 类型无效`)
    if (!Array.isArray(e.after) || e.after.some((id) => typeof id !== 'string') || new Set(e.after).size !== e.after.length) fail(`事件 ${e.id} 的先后依赖无效`)
    if (!Number.isFinite(num(e.offsetSeconds)) || e.offsetSeconds < 0) fail(`事件 ${e.id} 的等待秒数无效`)
    if (!String(e.reason || '').trim()) fail(`事件 ${e.id} 缺少时间安排依据`)
    if (e.scope !== undefined) {
      if (e.kind !== 'hold') fail(`事件 ${e.id} 只有保持事件可以登记 scope`)
      for (const message of normalizeHoldScope(e.scope).errors) fail(`事件 ${e.id} ${message}`)
    }
    if (e.stateChanges !== undefined) {
      if (e.kind !== 'action') fail(`事件 ${e.id} 只有动作事件可以登记 stateChanges`)
      for (const message of normalizeStateChanges(e.stateChanges).errors) fail(`事件 ${e.id} ${message}`)
    }
    if (e.kind === 'dialogue') {
      if (!Number.isInteger(e.dialogueIndex) || !lines[e.dialogueIndex] || dialogueRefs.has(e.dialogueIndex)) fail(`事件 ${e.id} 台词引用缺失或重复`)
      dialogueRefs.add(e.dialogueIndex)
    } else {
      if (!(num(e.durationSeconds) > 0)) fail(`事件 ${e.id} 时长必须为正数`)
      if (e.minimumSeconds != null && (!(num(e.minimumSeconds) > 0) || e.minimumSeconds > e.durationSeconds)) fail(`事件 ${e.id} 最低建议不能超过当前安排`)
      if (e.maximumSeconds != null && (!Number.isFinite(num(e.maximumSeconds)) || e.maximumSeconds < e.durationSeconds)) fail(`事件 ${e.id} 伸缩上限不能小于当前安排`)
    }
    if (e.kind === 'action') {
      if (!ACTION_PHASES[e.phase]) fail(`事件 ${e.id} 动作阶段无效`)
      if (!String(source?.actionNote ?? plan.source?.actionNote ?? '').trim()) fail('动作阶段需要当前动作内容')
      if (e.phase === 'execution') executions++
    }
  }
  if (executions > 1) fail('一个镜头只能安排一个主要动作；复杂任务请拆镜')
  if (plan.events.some((e) => e?.kind === 'action') && executions !== 1) fail('动作阶段必须包含一个主要动作——把承载本镜可见变化的事件标为 execution（每镜恰好一个），其余改为 preparation/result/reaction；整镜无可见变化就只用 hold，不排动作事件')
  for (let i = 0; i < lines.length; i++) if (!dialogueRefs.has(i)) fail(`第 ${i + 1} 句台词未进入时间计划`)
  const visit = (id) => {
    if (memo.has(id)) return memo.get(id)
    const e = byId.get(id)
    if (!e) { fail(`依赖事件 ${id} 不存在`); return { end: 0, minEnd: 0 } }
    if (visiting.has(id)) { fail(`事件 ${id} 存在循环依赖`); return { end: 0, minEnd: 0 } }
    visiting.add(id)
    const parents = (Array.isArray(e.after) ? e.after : []).map(visit)
    const offset = Number.isFinite(num(e.offsetSeconds)) ? e.offsetSeconds : 0
    const start = round(Math.max(0, ...parents.map((p) => p.end)) + offset)
    const minStart = round(Math.max(0, ...parents.map((p) => p.minEnd)) + offset)
    const line = e.kind === 'dialogue' ? lines[e.dialogueIndex] : null
    const length = line?.planSeconds ?? (Number.isFinite(num(e.durationSeconds)) ? e.durationSeconds : 0)
    const minLength = line?.minimumSeconds ?? e.minimumSeconds ?? length
    const w = { ...e, start, end: round(start + length), minEnd: round(minStart + minLength), planSeconds: length, minimumSeconds: minLength }
    visiting.delete(id)
    memo.set(id, w)
    windows.push(w)
    return w
  }
  for (const id of byId.keys()) visit(id)
  windows.sort((a, b) => a.start - b.start || plan.events.indexOf(byId.get(a.id)) - plan.events.indexOf(byId.get(b.id)))
  const execution = windows.find((w) => w.kind === 'action' && w.phase === 'execution')
  if (execution) for (const w of windows.filter((w) => w.kind === 'action')) {
    if (w.phase === 'preparation' && w.end > execution.start) fail('动作准备必须在主要动作执行前完成，请设置先后依赖')
    if (w.phase === 'result' && w.start < execution.end) fail('动作结果必须在主要动作执行后呈现，请设置先后依赖')
  }
  for (const hold of windows.filter((w) => w.kind === 'hold' && w.scope?.mode === 'freeze' && w.scope.targets === 'all' && !w.scope.parts?.length)) {
    for (const action of windows.filter((w) => w.kind === 'action')) if (Math.min(hold.end, action.end) > Math.max(hold.start, action.start)) fail(`全体冻结事件 ${hold.id} 与动作事件 ${action.id} 时间重叠，请调整作用域或先后依赖`)
  }
  const tail = Number.isFinite(num(plan.tailHoldSeconds)) ? plan.tailHoldSeconds : 0
  const contentSeconds = round(Math.max(0, ...windows.map((w) => w.end)))
  const recommendedSeconds = round(contentSeconds + tail)
  const minimumSeconds = round(Math.max(0, ...windows.map((w) => w.minEnd)))
  // 镜长按内容计划毫秒精度（支持亚秒切点），不再逐镜向上取整；
  // 单次 H3 生成的段提交整数秒由出片编译层向上对齐（不改写任何单镜时长）。
  const duration = round(Math.max(durationMin || 0, recommendedSeconds))
  if (durationMax && duration > durationMax) fail(`时间安排需要 ${duration}s，超过本镜 ${durationMax}s 上限，请重排或拆镜`)
  const dialogueWindows = windows.filter((w) => w.kind === 'dialogue')
  for (let i = 0; i < dialogueWindows.length; i++) for (let j = i + 1; j < dialogueWindows.length; j++) {
    const a = dialogueWindows[i], b = dialogueWindows[j]
    if (Math.min(a.end, b.end) > Math.max(a.start, b.start)) warnings.push(`第 ${a.dialogueIndex + 1} 与第 ${b.dialogueIndex + 1} 句同时发声，请核对是否有意抢话`)
  }
  return { errors: [...new Set(errors)], warnings: [...new Set(warnings)], windows, minimumSeconds, recommendedSeconds, contentSeconds, duration, roundingHoldSeconds: round(duration - recommendedSeconds) }
}

// 只解析显式作用域；文字里的“其余静止”或旧tailHoldSeconds都不能升级为全体冻结。
// 已持久化的对白窗口给出准确依赖时长；窗口缺失时保守不产生冻结指令。
export function explicitHoldWindows(shot = {}, { windows = null } = {}) {
  if (!shot || typeof shot !== 'object') return []
  const plan = timingPlanValue(shot.timingPlan ?? shot.timing_plan_json)
  if (!plan || !Array.isArray(plan.events)) return []
  let evaluated = windows
  if (!evaluated) {
    let dialogue = shot.dialogue
    if (typeof dialogue === 'string') { try { dialogue = JSON.parse(dialogue) } catch { return [] } }
    const lines = Array.isArray(dialogue) ? dialogue : []
    if (plan.events.some((e) => e?.kind === 'dialogue' && (!(Number(lines[e.dialogueIndex]?.endTime ?? lines[e.dialogueIndex]?.end_time) > Number(lines[e.dialogueIndex]?.startTime ?? lines[e.dialogueIndex]?.start_time))))) return []
    const source = Object.hasOwn(shot, 'actionNote') || Object.hasOwn(shot, 'action_note') ? timingSource(shot, lines) : undefined
    const result = evaluateTimingPlan(plan, { source, lines: lines.map((line) => {
      const seconds = Number(line.endTime ?? line.end_time) - Number(line.startTime ?? line.start_time)
      return { planSeconds: seconds, minimumSeconds: seconds }
    }) })
    if (result.errors.length) return []
    evaluated = result.windows
  }
  return evaluated.filter((w) => w.kind === 'hold' && w.scope !== undefined).flatMap((w) => {
    const { scope, errors } = normalizeHoldScope(w.scope)
    return errors.length || !(w.end > w.start) ? [] : [{ start: w.start, end: w.end, scope }]
  })
}
