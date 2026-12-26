import { extractScriptDialogue } from './scriptBlocks.js'
import { normalizeBeatText } from './scriptBeats.js'
import { parseDialogue } from './dialogue.js'
import { applyShotTimingPlan, timingSource } from './shotTimingPlan.js'
import { TIMING_PLAN_VERSION } from '../../shared/storyboardTiming.js'
import { isMainAnchorShot } from './anchorSignatures.js'
import { planSectionOf } from './blockingDirection.js'

const clean = (value) => typeof value === 'string' ? value.trim() : ''
const sourceText = (value) => clean(value).replace(/\s+/g, '')

export function bindDirectorTiming(shot, timingPlan) {
  return { ...timingPlan, source: timingSource(shot, parseDialogue(shot.dialogue)) }
}

export function prepareDirectorShot(shot, { sceneText, beatOrdinals, previousOrdinals }) {
  if (!sourceText(sceneText).includes(sourceText(shot.scriptSpan))) throw new Error('scriptSpan 必须逐字引用本场连续原文')
  const director = shot.director
  if (!clean(director?.viewpoint) || !clean(director?.composition)) throw new Error('缺少导演视点或确保关键动作可见的构图')
  const revealAfterBeatOrdinals = director.revealAfterBeatOrdinals
  if (!Array.isArray(revealAfterBeatOrdinals) || new Set(revealAfterBeatOrdinals).size !== revealAfterBeatOrdinals.length
    || revealAfterBeatOrdinals.some((id) => !beatOrdinals.has(id) || !previousOrdinals.has(id))) {
    throw new Error('揭示依赖必须引用前镜已呈现的本场拍点；同镜的先后关系请用事件依赖')
  }
  const timing = shot.timingPlan
  if (timing?.version !== TIMING_PLAN_VERSION || !Array.isArray(timing.events)) throw new Error('缺少版本 1 的导演时间计划')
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
  const scheduled = applyShotTimingPlan({ ...draft, timingPlan: bindDirectorTiming(draft, plan) }, { checkDerived: false })
  return { duration: scheduled.duration, dialogue, timingPlan: plan }
}

// 续段的【人物初始位】确定性承接声明（2026-12-26）：续段首镜承接上一段末镜的既有站位，
// 不是原段开场的初始位——沿用原初始位会让段首镜像防线把「已经位移的人」判成镜像（error 级误报），
// 整段丢弃又让调度卡在下游（创作层段首分支、ctxir/sixseg 简报）静默失去站位基线。
// 声明里刻意不写绝对方位、画面左/右与 @人名：不进 expectedInitialFrameSides / parsePersonAbsPositions，
// 也就不会新增镜像、跨段映射冲突与站位锚点告警（实测见 generated/card-preserve-measure.txt）。
const CONTINUATION_INITIAL_POSITIONS = '【人物初始位】本段由超长段拆分而来，是上一段的续段：首镜开场承接上一段末镜的既有站位与姿态，不得回退到原段开场的初始位。'

function replacePlanSection(plan, section, replacement) {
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

