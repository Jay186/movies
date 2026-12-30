import { extractScriptDialogue } from './scriptBlocks.js'
import { normalizeBeatText } from './scriptBeats.js'
import { parseDialogue } from './dialogue.js'
import { measureDialogueLine } from './dialogueTiming.js'
import { applyShotTimingPlan, timingSource } from './shotTimingPlan.js'
import { TIMING_PLAN_VERSION, evaluateTimingPlan } from '../../shared/storyboardTiming.js'
import { isMainAnchorShot } from './anchorSignatures.js'
import { planSectionOf } from './blockingDirection.js'
import { perfGoalSegs, reactionReceiversOf } from './shared.js'
import { normalizeActionIntent } from './actionIntent.js'
import { config } from '../config.js'
import { normalizeTransitionValue } from './postHooks.js'

const clean = (value) => typeof value === 'string' ? value.trim() : ''
const sourceText = (value) => clean(value).replace(/\s+/g, '')
const finiteNumber = (v) => typeof v === 'number' && Number.isFinite(v)
const textOf = (line) => clean(line?.text ?? line?.line ?? line?.content)

// ── 时间计划：确定性归一 + 程序生成（2026-12-26 治根）──────────────────────
// 实测背景：让模型手写每镜事件表（等几秒 / 谁先谁后 / 依赖谁 / 主体是谁）是把「精密计算」
// 塞进创意输出——一个数值失手就整份计划作废，重试还照抄错误（ep55 场2：3 次重试，负数秒
// 2→3→4 个，前两次输出还变残缺）。治根做法：
//   ① 模型没给 timingPlan → 由 buildDirectorTimingPlan 按「动作 → 台词 → 接收者反应」确定性生成；
//   ② 模型给了 → normalizeDirectorTimingPlan 只修「无意义数值」（负数秒/缺依据/挂错类型/无效依赖），
//      不改内容意图、不整单否决。真正无法确定性补的内容问题（漏台词、缺主体、缺时长）仍由校验拦下。

export function normalizeDirectorTimingPlan(plan) {
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.events)) return { plan, notes: [] }
  const notes = []
  const events = plan.events.map((event) => {
    if (!event || typeof event !== 'object') return event
    const next = { ...event }
    const label = `事件 ${next.id || '?'}`
    // 等待秒数：不是有限数字或为负 → 0（= 紧接依赖事件完成；「反应不得早于诱因」由平台口径保证）
    if (!finiteNumber(next.offsetSeconds) || next.offsetSeconds < 0) {
      if (next.offsetSeconds !== 0) notes.push(`${label} 的等待秒数 ${JSON.stringify(next.offsetSeconds)} 按 0 处理`)
      next.offsetSeconds = 0
    }
    if (Array.isArray(next.after)) {
      const dedup = [...new Set(next.after.filter((id) => typeof id === 'string' && id))]
      if (dedup.length !== next.after.length) notes.push(`${label} 的先后依赖去重`)
      next.after = dedup
    }
    if (!clean(next.reason)) {
      next.reason = next.kind === 'dialogue' ? '按原文顺序发声' : '按剧本顺序推进'
      notes.push(`${label} 补时间安排依据`)
    }
    const duration = finiteNumber(next.durationSeconds) ? next.durationSeconds : null
    if (next.minimumSeconds != null && !(finiteNumber(next.minimumSeconds) && next.minimumSeconds > 0 && (duration == null || next.minimumSeconds <= duration))) {
      delete next.minimumSeconds
      notes.push(`${label} 剥离矛盾的最低建议秒数`)
    }
    if (next.maximumSeconds != null && !(finiteNumber(next.maximumSeconds) && (duration == null || next.maximumSeconds >= duration))) {
      delete next.maximumSeconds
      notes.push(`${label} 剥离矛盾的伸缩上限秒数`)
    }
    if (next.scope !== undefined && next.kind !== 'hold') {
      delete next.scope
      notes.push(`${label} 剥离挂错类型的保持作用域`)
    }
    if (next.stateChanges !== undefined && next.kind !== 'action') {
      delete next.stateChanges
      notes.push(`${label} 剥离挂错类型的状态变化`)
    }
    return next
  })
  const ids = new Set(events.filter((e) => e && typeof e === 'object' && typeof e.id === 'string' && e.id).map((e) => e.id))
  for (const event of events) {
    if (!event || typeof event !== 'object' || !Array.isArray(event.after)) continue
    const kept = event.after.filter((id) => ids.has(id))
    if (kept.length !== event.after.length) {
      notes.push(`事件 ${event.id} 剔除指向不存在事件的依赖`)
      event.after = kept
    }
  }
  let tailHoldSeconds = plan.tailHoldSeconds
  if (!finiteNumber(tailHoldSeconds) || tailHoldSeconds < 0) {
    if (tailHoldSeconds !== 0) notes.push('末尾保持秒数非法按 0 处理')
    tailHoldSeconds = 0
  }
  let tailReason = clean(plan.tailReason)
  if (tailHoldSeconds > 0 && !tailReason) {
    tailReason = '延续末尾姿态和已声明的微动作'
    notes.push('末尾保持补依据')
  }
  return { plan: { ...plan, events, tailHoldSeconds, tailReason }, notes }
}

// 程序生成时间计划：只依赖内容级字段（动作意图 / 台词原文与顺序 / 表演行反应段 / 入画角色 / 拍点），
// 零业务词表、零文本反推语义；生成后自检必须过 evaluateTimingPlan。
export function buildDirectorTimingPlan(shot = {}, { beatOrdinals } = {}) {
  const notes = []
  const lines = parseDialogue(shot.dialogue).filter((line) => textOf(line))
  const sourceRefs = (Array.isArray(shot.scriptBeatIds) ? shot.scriptBeatIds : [])
    .map(Number).filter((n) => Number.isFinite(n))
    .filter((n) => !beatOrdinals || beatOrdinals.has(n))
    .map((beatOrdinal) => ({ beatOrdinal }))
  const actionSeconds = Math.max(0.1, Number(config.storyboard?.autoActionSeconds) || 1.2)
  // 注意：上游 preparePlanSegments 在调用本函数之后才 normalizeActionIntent，
  // 这里必须自己归一读取（含 dialogueOrder），不能假设输入已是归一后的对象。
  const intent = normalizeActionIntent(shot.actionIntent ?? shot.action_intent_json) || {}
  const subject = clean(intent.subject)
  const action = clean(intent.action)
  const target = clean(intent.target)
  const hasAction = Boolean(subject && action)
  const reactionText = clean(perfGoalSegs(shot.goal || '')[3])
  const dialogueOrder = intent.dialogueOrder === 'after_action' ? 'after_action' : 'parallel'
  let rawChars = shot.characters
  if (typeof rawChars === 'string') {
    try { const v = JSON.parse(rawChars || '[]'); rawChars = Array.isArray(v) ? v : [] } catch { rawChars = [] }
  }
  const characters = [...new Set((Array.isArray(rawChars) ? rawChars : []).map((c) => clean(c && typeof c === 'object' ? c.name : c)).filter(Boolean))]
  const receivers = reactionReceiversOf(shot.goal || '', characters)

  const dialogueLeadIn = Math.max(0, Number(config.storyboard?.dialogueLeadInSeconds ?? 0.2) || 0)
  const events = []
  let lastDialogueId = null
  const push = (event) => { events.push(event); return event }
  const dialogueEvent = (index, after, offsetSeconds = 0, reason = '按原文顺序发声') => ({
    id: `dlg_${index + 1}`, kind: 'dialogue', dialogueIndex: index,
    after: after ? [after] : [], offsetSeconds, reason, sourceRefs,
  })

  // 动作是否由某句台词触发（causeSpan 逐字落在该句台词里）→ 该句台词排在动作之前
  const causeSpan = sourceText(intent.causeSpan)
  const triggerIndex = hasAction && causeSpan
    ? lines.findIndex((line) => sourceText(textOf(line)).includes(causeSpan))
    : -1

  let actionId = null
  if (hasAction && triggerIndex < 0) {
    actionId = push({
      id: 'act_main', kind: 'action', phase: 'execution', after: [], offsetSeconds: 0,
      durationSeconds: actionSeconds, reason: '按动作意图执行本镜主动作', sourceRefs, subjects: [subject],
      visibleEvidence: `${subject}${action}${target ? `→${target}` : ''}`,
    }).id
  }
  // 显式「主动作完成后开口」（actionIntent.dialogueOrder='after_action'）：只在声明且存在前置主动作、
  // 且非 causeSpan 触发时生效；causeSpan（台词触发动作）方向相反，优先于 after_action 以防成环。
  const afterActionOpening = dialogueOrder === 'after_action' && Boolean(actionId) && triggerIndex < 0
  lines.forEach((line, index) => {
    // 台词并发排布（2026-12-27 治本）：
    // 默认第 1 句 after=[]（无前置依赖，offset=dialogueLeadIn 换气缓冲）：非触发主动作从 0 起演，与台词并行推进，
    // 修复旧版「dlg_1 强制 after=act_main(1.2s)」导致台词全部晚 1.2s 起声、镜首空演死寂的问题。
    // 第 2+ 句一律 after 上一句台词（同镜多句不重叠抢话）；显式 causeSpan 触发动作 after 触发句台词（先听诱因后动作）；
    // 显式 dialogueOrder='after_action' 时首句 after 主动作完成后再开口。
    const depends = index === 0 ? (afterActionOpening ? actionId : null) : lastDialogueId
    const offset = index === 0 ? dialogueLeadIn : 0
    const reason = index === 0
      ? (afterActionOpening ? '主动作完成后开口' : actionId ? '首句台词与主动作并行推进，开场仅留换气缓冲' : '首句台词留短促换气缓冲后发声')
      : '按原文顺序接续发声'
    const dlgId = push(dialogueEvent(index, depends, offset, reason)).id
    lastDialogueId = dlgId
    if (index === 0 && afterActionOpening) notes.push('首句台词在主动作完成后开口')
    else if (index === 0 && actionId) notes.push('首句台词与主动作并行起声（保留短促换气缓冲）')
    else if (index === 0 && dialogueOrder === 'after_action' && !actionId) notes.push('声明首句台词在主动作完成后开口，但本镜无前置主动作可等，按原排布处理')
    if (index === triggerIndex) {
      actionId = push({
        id: 'act_main', kind: 'action', phase: 'execution', after: [dlgId], offsetSeconds: 0,
        durationSeconds: actionSeconds, reason: '由触发台词引出的本镜主动作', sourceRefs, subjects: [subject],
        visibleEvidence: `${subject}${action}${target ? `→${target}` : ''}`,
      }).id
    }
  })
  if (receivers.length && reactionText) {
    // 接收者反应排在动作与台词都落定之后（after 同时引用 actionId 与 lastDialogueId 去重，取两者较晚完成时刻）。
    // 多接收者共用一个 react_receiver 事件、subjects 放全部识别到的接收者：
    // 既避免无主动作时拆出多个 phase=execution 事件违反「每镜恰好一个 execution」，
    // 也保持 id='react_receiver' 与 reactionPacingIssues 的识别口径兼容。
    const reactAfter = [...new Set([actionId, lastDialogueId].filter(Boolean))]
    push({
      id: 'react_receiver', kind: 'action', phase: actionId ? 'reaction' : 'execution', after: reactAfter, offsetSeconds: 0,
      durationSeconds: actionSeconds, reason: actionId ? '接收者在本镜内的可见反应（待主动作与发言落定后呈现）' : '本镜唯一的可见变化是接收者反应，按主要动作排布',
      sourceRefs, subjects: receivers, visibleEvidence: reactionText,
    })
  }
  if (!events.length) {
    if (!characters.length) {
      // 纯空镜/物证静帧/字幕卡（无角色、无台词、无主动作）：没有主体可「保持」，排成停顿事件。
      // 停顿不需要 subjects，也不带 visibleEvidence（时间校验只允许动作/保持事件登记可见证据）。
      // 实测（ep55 场1 干跑）：这类镜是合法内容，不能因为「没东西可排」把整份计划打回重试。
      const pauseSeconds = Math.max(0.1, Number(config.storyboard?.autoPauseSeconds) || 2)
      push({
        id: 'pause_frame', kind: 'pause', after: [], offsetSeconds: 0, durationSeconds: pauseSeconds,
        reason: '本镜无角色、无台词、无主动作：空镜/物证静帧/字幕卡按画面停留排布', sourceRefs,
      })
    } else {
      push({
        id: 'hold_state', kind: 'hold', after: [], offsetSeconds: 0, durationSeconds: actionSeconds,
        reason: '保持当前姿态与已声明的微动作', sourceRefs, subjects: [characters[0]],
        visibleEvidence: clean(shot.visualIntent) || clean(shot.purpose) || '维持当前姿态，仅呼吸微动',
      })
    }
  }

  const plan = { version: TIMING_PLAN_VERSION, events, tailHoldSeconds: 0, tailReason: '' }
  // 自检必须按生产口径绑定当前动作正文与台词（prepareDirectorShot 落库前同样走 bindDirectorTiming），
  // 否则 evaluateTimingPlan 会判「绑定的动作或台词已改变」——计划里没有 source 快照就是未绑定。
  const draft = { actionNote: [clean(shot.visualIntent) || clean(shot.purpose), ...events.map((e) => e.visibleEvidence)].filter(Boolean).join('\n') }
  const source = timingSource(draft, lines)
  const bound = { ...plan, source }
  const check = evaluateTimingPlan(bound, { source, lines: lines.map((line) => measureDialogueLine(line)) })
  if (check.errors.length) return { plan: null, error: `自动排布的时间计划未通过校验：${check.errors.join('；')}`, notes }
  return { plan: bound, notes, duration: check.duration }
}

export function bindDirectorTiming(shot, timingPlan) {
  return { ...timingPlan, source: timingSource(shot, parseDialogue(shot.dialogue)) }
}

const round3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000

// 台词尾部静默余量不变式：有台词的镜，推导镜长必须比最后一句台词收口至少晚 tailMinSec。
// 只上调末尾保持 tailHoldSeconds 把镜长撑出余量，不移动任何事件（不推迟台词、不改动作顺序）。
// dialogue 必须传完整台词数组（evaluateTimingPlan 按 dialogueIndex 索引 lines）。
export function ensureDialogueTailSilence(plan, dialogue = [], { tailMinSec = config.storyboard?.dialogueTailSilenceMinSec ?? 0.4, actionNote = '' } = {}) {
  if (!plan || !Array.isArray(plan.events) || !(Number(tailMinSec) > 0)) return { plan, notes: [] }
  const lines = Array.isArray(dialogue) ? dialogue : []
  if (!lines.length || lines.some((d) => !textOf(d))) return { plan, notes: [] }
  const source = timingSource({ actionNote: clean(actionNote) || '台词尾部余量核算' }, lines)
  const probe = evaluateTimingPlan({ ...plan, source }, { source, lines: lines.map((line) => measureDialogueLine(line)) })
  if (probe.errors.length) return { plan, notes: [] }
  const dlgEnds = probe.windows.filter((w) => w?.kind === 'dialogue').map((w) => Number(w.end)).filter(Number.isFinite)
  if (!dlgEnds.length) return { plan, notes: [] }
  const lastEnd = Math.max(...dlgEnds)
  const currentTail = Math.max(0, Number(plan.tailHoldSeconds) || 0)
  if (probe.contentSeconds + currentTail - lastEnd >= Number(tailMinSec) - 1e-6) return { plan, notes: [] }
  const nextTail = round3(lastEnd + Number(tailMinSec) - probe.contentSeconds)
  const prevReason = clean(plan.tailReason)
  const tailReason = prevReason ? (prevReason.includes('静默') ? prevReason : `${prevReason}；含台词收尾静默余量`) : '台词收尾后保留静默余量并延续末态'
  return {
    plan: { ...plan, tailHoldSeconds: nextTail, tailReason },
    notes: [`台词尾部预留 ${tailMinSec}s 静默余量（末尾保持调至 ${nextTail}s）`],
  }
}

export function prepareDirectorShot(shot, { sceneText, beatOrdinals, previousOrdinals }) {
  if (!sourceText(sceneText).includes(sourceText(shot.scriptSpan))) throw new Error('scriptSpan 必须逐字引用本场连续原文')
  const director = shot.director
  if (!clean(director?.viewpoint) || !clean(director?.composition)) throw new Error('缺少导演视点或确保关键动作可见的构图')
  // 揭示依赖不再作为硬约束：保留兼容字段位置与原数组值（不改值 → 存量 shotFp 与审核证明不受影响），
  // 缺失或非法类型只补空数组，不再因模型多填/填错序号把整场计划打回重跑。
  const revealAfterBeatOrdinals = Array.isArray(director.revealAfterBeatOrdinals) ? director.revealAfterBeatOrdinals : []
  const notes = []
  let timing = shot.timingPlan
  const autoTiming = config.storyboard?.autoTimingPlan !== false
  const usable = timing && timing.version === TIMING_PLAN_VERSION && Array.isArray(timing.events) && timing.events.length
  if (!usable && autoTiming) {
    const built = buildDirectorTimingPlan(shot, { beatOrdinals })
    if (!built.plan) throw new Error(built.error || '缺少版本 1 的导演时间计划')
    timing = built.plan
    notes.push('模型未给时间计划，平台按动作/台词/反应自动排布', ...built.notes)
  } else if (usable) {
    const normalized = normalizeDirectorTimingPlan(timing)
    timing = normalized.plan
    notes.push(...normalized.notes)
  }
  if (timing?.version !== TIMING_PLAN_VERSION || !Array.isArray(timing.events)) throw new Error('缺少版本 1 的导演时间计划')
  shot.timingPlan = timing
  const dialogue = (Array.isArray(shot.dialogue) ? shot.dialogue : []).map((line) => {
    if (!clean(line?.character) || !clean(line?.text) || !sourceText(shot.scriptSpan).includes(sourceText(line.text))) {
      throw new Error('台词必须保留本镜剧本片段的原句和说话人')
    }
    const { startTime, endTime, start_time, end_time, ...content } = line
    return content
  })
  // 生成端常把台词事件混写成动作形状并漏掉 dialogueIndex。合同对应本是镜内顺序一对一
  //（每句恰好一次），缺失时按最小未占用句号确定性补绑；显式给出非法值不改绑，
  // 仍由时间校验拒绝，不静默掩盖错误绑定。
  const claimedDialogueIndexes = new Set(timing.events
    .filter((event) => event?.kind === 'dialogue' && Number.isInteger(event.dialogueIndex))
    .map((event) => event.dialogueIndex))
  let nextDialogueIndex = 0
  const events = timing.events.map((event) => {
    if (!event || typeof event !== 'object') return event
    const { visibleEvidence, phase, ...fields } = event
    // 生成端混用了事件类别与动作阶段。对白仍按原句估时，保持仍保留时长、依赖与可见目标。
    if (event.kind === 'dialogue') {
      const { durationSeconds, ...dialogueFields } = fields
      if (dialogueFields.dialogueIndex == null) {
        while (nextDialogueIndex < dialogue.length && claimedDialogueIndexes.has(nextDialogueIndex)) nextDialogueIndex++
        dialogueFields.dialogueIndex = nextDialogueIndex
        claimedDialogueIndexes.add(nextDialogueIndex)
        nextDialogueIndex++
      }
      return dialogueFields
    }
    const evidence = clean(visibleEvidence)
    const isUnambiguousHold = event.kind === 'action' && phase === 'hold'
      && event.stateChanges === undefined && event.dialogueIndex === undefined
    if (event.kind === 'hold' || isUnambiguousHold) {
      return { ...fields, kind: 'hold', ...(evidence ? { visibleEvidence: evidence } : {}) }
    }
    if (event.kind !== 'action') return fields
    if (event.phase === 'execution' && !normalizeBeatText(evidence)) throw new Error('主要动作缺少可见结果 visibleEvidence')
    return { ...fields, phase, ...(evidence ? { visibleEvidence: evidence } : {}) }
  })
  // 合同明确：只拍反应或结果时，所拍变化本身就是本镜唯一 execution，reaction/result
  // 仅承载主动作的附加阶段。生成端常把这一变化直接标成 reaction/result；单动作事件时
  // 确定性提升为 execution，多事件无 execution 属真实缺口，仍由时间校验拒绝走重试。
  const actionEvents = events.filter((event) => event?.kind === 'action')
  if (actionEvents.length === 1 && ['reaction', 'result'].includes(actionEvents[0]?.phase)) {
    if (!normalizeBeatText(clean(actionEvents[0]?.visibleEvidence))) throw new Error('主要动作缺少可见结果 visibleEvidence')
    actionEvents[0].phase = 'execution'
  }
  const tailReason = clean(timing.tailReason) || (timing.tailHoldSeconds > 0 ? '延续末尾姿态和已声明的微动作' : '')
  const plan = {
    version: TIMING_PLAN_VERSION, events,
    tailHoldSeconds: timing.tailHoldSeconds, tailReason,
    director: { viewpoint: clean(director.viewpoint), composition: clean(director.composition), revealAfterBeatOrdinals },
  }
  // 暂借拍摄意图校验阶段容量，单镜写完后再绑定真实动作正文。
  const draft = { ...shot, dialogue, startTime: 0,
    actionNote: [shot.visualIntent || shot.purpose, ...events.map((event) => event?.visibleEvidence)].filter(Boolean).join('\n') }
  const silenced = ensureDialogueTailSilence(plan, dialogue, { actionNote: draft.actionNote })
  notes.push(...silenced.notes)
  const finalPlan = silenced.plan
  const scheduled = applyShotTimingPlan({ ...draft, timingPlan: bindDirectorTiming(draft, finalPlan) }, { checkDerived: false })
  // 拍摄计划衔接选择器：显式产出受控值「硬切」/「承接」/技巧标准名；模型漏填或非法空值默认「硬切」，
  // 消除全库 transition_in 为空导致下游 shouldCarryContinuityToNextShot 永远判 false 的断链。
  const normalizedTransitionIn = normalizeTransitionValue(shot.transitionIn ?? shot.transition_in) || '硬切'
  return { duration: scheduled.duration, dialogue, timingPlan: finalPlan, transitionIn: normalizedTransitionIn, notes }
}

// 续段的【人物初始位】确定性承接声明（2026-12-26）：续段首镜承接上一段末镜的既有站位，
// 不是原段开场的初始位——沿用原初始位会让段首镜像防线把「已经位移的人」判成镜像（error 级误报），
// 整段丢弃又让调度卡在下游（创作层段首分支、ctxir/sixseg 简报）静默失去站位基线。
// 声明里刻意不写绝对方位、画面左/右与 @人名：不进 expectedInitialFrameSides / parsePersonAbsPositions，
// 也就不会新增镜像、跨段映射冲突与站位锚点告警（实测见 generated/card-preserve-measure.txt）。
const CONTINUATION_INITIAL_POSITIONS = '【人物初始位】本段由超长段拆分而来，是上一段的续段：首镜开场承接上一段末镜的既有站位与姿态，不得回退到原段开场的初始位。'

export function replacePlanSection(plan, section, replacement) {
  const text = String(plan || '')
  const at = text.indexOf(section)
  if (at < 0) return `${text}\n${replacement}`.trim()
  const next = text.indexOf('【', at + section.length)
  return text.slice(0, at) + replacement + (next > at ? text.slice(next) : '')
}

export function splitOverlongDirectorSegment(segment, { minSeconds, maxSeconds }) {
  const { shots } = segment
  if (Math.round(shots.reduce((sum, shot) => sum + shot.duration, 0) * 1000) / 1000 <= maxSeconds) return [segment]
  const sceneNames = new Set(shots.flatMap((shot) => shot.sceneAssets || []))
  if (sceneNames.size !== 1 || shots.some((shot) => !Array.isArray(shot.sceneAssets) || shot.sceneAssets.length !== 1)) return [segment]
  const cast = new Set(shots.flatMap((shot) => shot.characters || []))
  const layout = planSectionOf(segment.blockingPlan, '【场景坐标系】').trim()
  const opening = planSectionOf(segment.blockingPlan, '【人物初始位】').trim()
  if (cast.size > 1 && (!layout || !opening)) return [segment]
  // 用现成镜界找合法切分。短镜可和邻镜成段，每段保留计划中原有的主镜。
  const nextCut = new Array(shots.length + 1).fill(-1)
  nextCut[shots.length] = shots.length
  for (let start = shots.length - 1; start >= 0; start--) {
    let duration = 0
    let hasMain = false
    for (let end = start; end < shots.length; end++) {
      // 毫秒取整累加：避免理论恰为 minSeconds 的切点被 3.9999999999999996 误判跳过
      duration = Math.round((duration + shots[end].duration) * 1000) / 1000
      if (duration > maxSeconds) break
      hasMain ||= isMainAnchorShot(shots[end])
      if (duration >= minSeconds && hasMain && nextCut[end + 1] >= 0) nextCut[start] = end + 1
    }
  }
  if (nextCut[0] < 0) return [segment]
  const parts = []
  for (let start = 0; start < shots.length; start = nextCut[start]) {
    // 拆段不再裁调度卡（2026-12-26 实测：生产 16 段里 6 段只剩【场景坐标系】，段首镜像防线、
    // 创作层段首分支与下游简报的站位基线全部静默失效；拆后也不再跑 directorPlanIssues）。
    // 首段保留整卡；续段保留整卡但把【人物初始位】换成确定性承接声明。
    // 实测（generated/card-preserve-measure.txt，生产 16 段 + 失败转储 93 张卡）：
    // 保留整卡新增 error 0 条（门禁①②）、新增跨段映射冲突 0 条、续段应然画面侧 0 个，
    // 仅新增原本被裁掉的 warning（权力几何缺场末 3 / 道具离手无落点 1）——与未拆段口径一致。
    const blockingPlan = start === 0
      ? String(segment.blockingPlan || '')
      : replacePlanSection(segment.blockingPlan, '【人物初始位】', CONTINUATION_INITIAL_POSITIONS)
    parts.push({ ...segment, blockingPlan, shots: shots.slice(start, nextCut[start]) })
  }
  return parts
}

// 场景级重分组（2026-12-26）：段内拆不动时，把整场镜序当成一条序列重新找合法切分。
// 实测（ep55 场3 第 2 次规划）：末段 1.2+1.2+4.4+14.15+1.2 = 22.15s，段内任何切法都落不进
// 4-15s——14.15s 长镜与 1.2s 尾镜既不能同段（15.35s 超上限），各自又成不了段（<4s），
// 整份计划被打回重试，而模型并不写镜长、只能靠猜着改内容。镜序与镜内内容都不变，只重新分组；
// 只有「不重分组就必然被拒」时才动，已合法的计划零改动（第一行即返回原数组）。
// 边界：镜序是硬约束，所以「小镜正好落在全场末尾」时重分组同样无解（它只能和它后面的镜成组），
// 这类只能由模型改内容切分（并入相邻镜或拆长镜），平台不替模型合并镜头。
export function resegmentDirectorScene(segments, { minSeconds, maxSeconds }) {
  const secondsOf = (seg) => Math.round((seg.shots || []).reduce((sum, shot) => sum + (Number(shot.duration) || 0), 0) * 1000) / 1000
  const inBounds = (seg) => { const total = secondsOf(seg); return total >= minSeconds && total <= maxSeconds }
  if (segments.every(inBounds)) return segments
  const shots = segments.flatMap((seg, origin) => (seg.shots || []).map((shot) => ({ shot, origin })))
  // 单镜就超上限：无解，只能由模型拆内容，保持原样让上层报错重试。
  if (shots.some(({ shot }) => (Number(shot.duration) || 0) > maxSeconds)) return segments
  const nextCut = new Array(shots.length + 1).fill(-1)
  nextCut[shots.length] = shots.length
  for (let start = shots.length - 1; start >= 0; start--) {
    let duration = 0
    let hasMain = false
    for (let end = start; end < shots.length; end++) {
      duration = Math.round((duration + (Number(shots[end].shot.duration) || 0)) * 1000) / 1000
      if (duration > maxSeconds) break
      hasMain ||= isMainAnchorShot(shots[end].shot)
      if (duration >= minSeconds && hasMain && nextCut[end + 1] >= 0) nextCut[start] = end + 1
    }
  }
  if (nextCut[0] < 0) return segments
  // 调度卡口径与段内拆分一致：从某张原卡的首镜起头的组整卡保留，其余组按续段口径换掉【人物初始位】
  //（原卡描述的是整段调度，中途起头的组不能再声明原段开场的初始位）。
  const headOfOrigin = new Map()
  shots.forEach((entry, index) => { if (!headOfOrigin.has(entry.origin)) headOfOrigin.set(entry.origin, index) })
  const groups = []
  for (let start = 0; start < shots.length; start = nextCut[start]) {
    const end = nextCut[start]
    const origin = shots[start].origin
    const source = segments[origin]
    const blockingPlan = headOfOrigin.get(origin) === start
      ? String(source.blockingPlan || '')
      : replacePlanSection(source.blockingPlan, '【人物初始位】', CONTINUATION_INITIAL_POSITIONS)
    groups.push({ ...source, blockingPlan, shots: shots.slice(start, end).map((entry) => entry.shot) })
  }
  return groups
}

export function validateDirectorDialogue(sceneText, shots, knownSpeakers) {
  const wanted = extractScriptDialogue(sceneText, [], { knownSpeakers })
  const actual = shots.flatMap((shot) => shot.dialogue || [])
  // 说话人错标（常见：原文说话人未建角色卡，模型把 character 改成了清单内的群体角色名）
  // 在句数、顺序与每句文本完全一致时原地回写为原文说话人——分镜层无权改说话人，确定性纠正
  // 优于打回重试（避免与 characters 资产白名单互相拉扯、空耗计划重试）。调用方 shots 内的
  // dialogue 对象引用被原地更新。
  if (actual.length === wanted.length && wanted.every((line, index) => actual[index]?.text === line.text)) {
    wanted.forEach((line, index) => { actual[index].character = line.speaker })
    return
  }
  const firstMismatch = wanted.findIndex((line, index) => actual[index]?.text !== line.text)
  if (firstMismatch >= 0) {
    const expected = wanted[firstMismatch]
    const unexpected = actual[firstMismatch]
    const detail = unexpected
      ? `第 ${firstMismatch + 1} 句原文为「${expected.speaker}：${expected.text}」，计划写成「${unexpected.character || ''}：${unexpected.text || ''}」`
      : `缺第 ${firstMismatch + 1} 句「${expected.speaker}：${expected.text}」`
    throw new Error(`台词文本、顺序或句数与原文不符（原文 ${wanted.length} 句、计划 ${actual.length} 句）：${detail}——请逐句保留本场原文台词与顺序，说话人照抄原文（即使不在角色资产清单）`)
  }
  const extra = actual[wanted.length]
  throw new Error(`台词句数超出原文（原文 ${wanted.length} 句、计划 ${actual.length} 句）：多出的第 ${wanted.length + 1} 句「${extra?.character || ''}：${extra?.text || ''}」不在本场原文台词中——请只保留本场原文台词，旁白/字幕/动作叙述不得写入 dialogue`)
}

