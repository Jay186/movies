// 纯黑底白字字卡的纯函数判定与拆串：不 import db / ffmpeg，不写死任何业务字卡文案。
import { hasDialogue, parseDialogue, serializeDialogue } from './dialogue.js'
import { applyShotTimingPlan, shotTimingEvaluation, timingPlanValue } from './shotTimingPlan.js'
import { bindDirectorTiming, replacePlanSection } from './storyboardDirectorPlan.js'

const BLACK_BG_RE = /黑底|纯黑底色|黑色背景|黑幕|black\s+background/i
const WHITE_TEXT_RE = /白字|白色字|冷白字|冷白字体|白色字体|白色楷书|白.{0,4}字样|white\s+text/i

const round3 = (n) => Math.round(Number(n) * 1000) / 1000

function hasNoCharacters(characters) {
  if (characters == null || characters === '') return true
  if (Array.isArray(characters)) return characters.length === 0
  if (typeof characters !== 'string') return false
  try {
    const v = JSON.parse(characters)
    return Array.isArray(v) && v.length === 0
  } catch {
    return false
  }
}

const cleanCardText = (raw) => {
  let s = String(raw || '').trim().replace(/^△\s*/, '')
  if (!s || s.length > 80 || /[\r\n]/.test(s)) return ''
  const quoted = s.match(/^“([^”]+)”$/)
  if (quoted) s = quoted[1]
  s = s.replace(/\s+$/, '').replace(/。$/, '').trim()
  return s
}

export function extractTitleCardText(shot = {}) {
  const span = String(shot.script_span ?? shot.scriptSpan ?? '').trim()
  if (span) {
    const cnQuote = span.match(/“([^”]+)”/)
    if (cnQuote) return cleanCardText(cnQuote[1])
    const straightQuote = span.match(/"([^"\n]+)"/)
    if (straightQuote) return cleanCardText(straightQuote[1])
    const dashPart = span.match(/——\s*([^—\n]+)$/)
    if (dashPart) return cleanCardText(dashPart[1])
    const colonPart = span.match(/[:：]\s*([^:：\n]+)$/)
    if (colonPart) return cleanCardText(colonPart[1])
  }
  const desc = String(shot.description || '')
  const descQuote = desc.match(/“([^”]+)”/)
  if (descQuote) return cleanCardText(descQuote[1])
  return ''
}

export function isPureTitleCardShot(shot = {}) {
  if (!hasNoCharacters(shot.characters)) return false
  if (hasDialogue(shot.dialogue)) return false
  if (String(shot.human_voice || shot.humanVoice || '').trim()) return false
  if (!(Number(shot.duration) > 0)) return false
  const textBlob = `${shot.script_span || ''}\n${shot.description || ''}\n${shot.action_note || ''}`
  if (!BLACK_BG_RE.test(textBlob) || !WHITE_TEXT_RE.test(textBlob)) return false
  return Boolean(extractTitleCardText(shot))
}

export const segmentHasTitleCards = (shots = []) => Array.isArray(shots) && shots.some(isPureTitleCardShot)
export const segmentEndsWithTitleCard = (shots = []) => Array.isArray(shots) && shots.length > 0 && isPureTitleCardShot(shots[shots.length - 1])
// 含任一本地渲染镜（纯字卡或 [LOCAL_STILL] 静帧）的段：出片走拆分执行器、拼接按实际帧长，
// 任何单个云端子任务都只是整段的一部分，不可整段打捞/自愈覆盖，预检也不得把整段当云端段编译。
export const segmentHasLocalRender = (shots = []) => Array.isArray(shots) && shots.some(isLocalRenderShot)

// 本地静帧镜头：action_note 以 [LOCAL_STILL] 开头 + frame_url/keyframe_url 提供静帧图，
// 无台词/无人声；由本机 ffmpeg 渲染静止画面，不提交云端视频模型。
export const LOCAL_STILL_MARKER = '[LOCAL_STILL]'
export function isLocalStillShot(shot = {}) {
  if (hasDialogue(shot.dialogue)) return false
  if (String(shot.human_voice || shot.humanVoice || '').trim()) return false
  if (!(Number(shot.duration) > 0)) return false
  const note = String(shot.action_note ?? shot.actionNote ?? '').trim()
  if (!note.includes(LOCAL_STILL_MARKER)) return false
  return Boolean(String(shot.frame_url ?? shot.frameUrl ?? shot.keyframe_url ?? shot.keyframeUrl ?? '').trim())
}
export const isLocalRenderShot = (shot = {}) => isPureTitleCardShot(shot) || isLocalStillShot(shot)

// 连续实拍镜合并为一个 live run；字卡先按连续段归组。
export function splitTitleCardRuns(shots = []) {
  const runs = []
  for (const shot of shots) {
    const type = isPureTitleCardShot(shot) ? 'card' : (isLocalStillShot(shot) ? 'still' : 'live')
    const last = runs[runs.length - 1]
    if (last && last.type === type) last.shots.push(shot)
    else runs.push({ type, shots: [shot] })
  }
  for (const r of runs) r.duration = round3(r.shots.reduce((a, s) => a + (Number(s.duration) || 0), 0))
  return runs
}

// 把连续 card run 展开成「一镜一个字卡小视频」，避免相邻不同文字的字卡合并丢字。
export function flattenTitleCardItems(runs = []) {
  const items = []
  for (const run of runs) {
    if (run.type === 'card' || run.type === 'still') {
      for (const s of run.shots) {
        if (run.type === 'card') items.push({ type: 'card', shots: [s], duration: round3(Number(s.duration) || 0), text: extractTitleCardText(s) })
        else items.push({ type: 'still', shots: [s], duration: round3(Number(s.duration) || 0), stillUrl: String(s.frame_url ?? s.frameUrl ?? s.keyframe_url ?? s.keyframeUrl ?? '') })
      }
    } else {
      items.push({ type: 'live', shots: run.shots, duration: run.duration, text: '' })
    }
  }
  return items
}

// 最大余数法分配整数帧：总和精确等于 max(1, round(totalDuration*fps))，每项至少 1 帧。
export function allocateRunFrames(durations = [], totalDuration = 0, fps = 24) {
  const n = durations.length
  if (!n) return []
  const totalFrames = Math.max(n, Math.round(Number(totalDuration || durations.reduce((a, b) => a + Number(b || 0), 0)) * fps))
  const exact = durations.map((d) => Math.max(0, Number(d) || 0) * fps)
  const exactSum = exact.reduce((a, b) => a + b, 0)
  const scaled = exactSum > 0 ? exact.map((v) => (v / exactSum) * totalFrames) : exact.map(() => totalFrames / n)
  const base = scaled.map((v) => Math.max(1, Math.floor(v)))
  let assigned = base.reduce((a, b) => a + b, 0)
  const remainders = scaled.map((v, i) => ({ i, frac: v - Math.floor(v) })).sort((a, b) => b.frac - a.frac)
  let cursor = 0
  while (assigned < totalFrames) {
    base[remainders[cursor % remainders.length].i] += 1
    assigned += 1
    cursor += 1
  }
  while (assigned > totalFrames) {
    const idx = [...base.keys()].sort((a, b) => (base[b] - scaled[b]) - (base[a] - scaled[a])).find((i) => base[i] > 1)
    if (idx == null) break
    base[idx] -= 1
    assigned -= 1
  }
  return base
}

const ALIGN_EPS = 1e-4
const ceilSec = (n) => Math.ceil(Number(n) - ALIGN_EPS)

// 混合段实拍子串整数秒对齐（通用机制，2026-12-29）：
// 把每个实拍镜向上取整到整数秒，并把子串总时长补到云端单次生成最短秒数，使
// Σ镜时长 = 子串计划时长 = 云端提交整数秒时长（物理上不再产生「云端整数秒 vs 计划小数秒」的尾部裁剪差）。
// 同时保证每镜最后一句台词距镜尾 ≥ tailSilenceMinSec 静默余量；台词相对本镜起点的偏移不变，
// 多出的时长全部落在镜尾保持（时间计划走 tailHoldSeconds 重算，duration 与时间计划严格自洽）。
export function alignLiveRunShots(shots = [], { minDuration = 4, maxDuration = 15, tailSilenceMinSec = 0.4 } = {}) {
  const list = Array.isArray(shots) ? shots : []
  if (!list.length) return { shots: [], duration: 0 }
  const baseStart = Number(list[0]?.start_time ?? list[0]?.startTime) || 0
  const tailMin = Math.max(0, Number(tailSilenceMinSec) || 0)
  let cursor = 0

  const applyIntDuration = (s, targetDur, targetStart) => {
    const plan = timingPlanValue(s.timingPlan ?? s.timing_plan_json)
    if (plan && typeof plan === 'object' && Array.isArray(plan.events)) {
      const contentSec = Number(shotTimingEvaluation({ ...s, timingPlan: plan })?.contentSeconds) || 0
      const tail = Math.max(0, round3(targetDur - contentSec))
      const draft = { ...s, startTime: targetStart, start_time: targetStart, endTime: undefined, end_time: undefined }
      const withTail = {
        ...bindDirectorTiming(draft, plan),
        tailHoldSeconds: tail,
        tailReason: tail > 0 ? (String(plan.tailReason || '').trim() || '整数秒对齐并保留台词尾部静默余量') : String(plan.tailReason || '').trim(),
      }
      const applied = applyShotTimingPlan({ ...draft, timingPlan: withTail }, { checkDerived: false })
      // 以时间计划推导值为准（目标时长低于计划内容时长时推导值更大），保证 duration 与时间计划恒自洽
      const finalDur = round3(Number(applied.duration) || targetDur)
      return {
        ...s,
        duration: finalDur,
        start_time: targetStart, startTime: targetStart,
        end_time: round3(targetStart + finalDur), endTime: round3(targetStart + finalDur),
        timingPlan: applied.timingPlan,
        timing_plan_json: JSON.stringify(applied.timingPlan),
        dialogue: serializeDialogue(applied.dialogue),
      }
    }
    const origStart = Number(s.start_time ?? s.startTime) || 0
    const delta = round3(targetStart - origStart)
    const dlgLines = parseDialogue(s.dialogue)
    const shifted = dlgLines.map((line) => {
      const st = Number(line?.startTime), en = Number(line?.endTime)
      return {
        ...line,
        ...(Number.isFinite(st) ? { startTime: round3(st + delta) } : {}),
        ...(Number.isFinite(en) ? { endTime: round3(en + delta) } : {}),
      }
    })
    return {
      ...s,
      duration: targetDur,
      start_time: targetStart, startTime: targetStart,
      end_time: round3(targetStart + targetDur), endTime: round3(targetStart + targetDur),
      dialogue: dlgLines.length ? serializeDialogue(shifted) : s.dialogue,
    }
  }

  const aligned = list.map((s) => {
    const origStart = Number(s.start_time ?? s.startTime) || 0
    const targetStart = round3(baseStart + cursor)
    const d = Number(s.duration) || 0
    let targetDur = Math.max(1, ceilSec(d))
    const plan = timingPlanValue(s.timingPlan ?? s.timing_plan_json)
    if (plan && typeof plan === 'object' && Array.isArray(plan.events)) {
      const probe = shotTimingEvaluation({ ...s, timingPlan: plan })
      if (probe && !probe.errors.length) {
        const contentSec = Number(probe.contentSeconds) || 0
        const dlgEnds = (probe.windows || []).filter((w) => w?.kind === 'dialogue').map((w) => Number(w.end) || 0)
        const lastDlg = dlgEnds.length ? Math.max(...dlgEnds) : 0
        targetDur = Math.max(targetDur, ceilSec(contentSec), ceilSec(lastDlg + tailMin))
      }
    } else {
      let lastDlgOffset = 0
      for (const line of parseDialogue(s.dialogue)) {
        const e = Number(line?.endTime)
        if (String(line?.text || line?.line || line?.content || '').trim() && Number.isFinite(e)) lastDlgOffset = Math.max(lastDlgOffset, e - origStart)
      }
      if (lastDlgOffset > 0) targetDur = Math.max(targetDur, ceilSec(lastDlgOffset + tailMin))
    }
    cursor = round3(cursor + targetDur)
    return applyIntDuration(s, targetDur, targetStart)
  })

  // 云端单次生成最短时长下限（默认 4s）：子串总计划不足下限时，差额并入末镜保持窗口，
  // 使计划总时长直接等于云端提交时长（而非生成后再裁掉差额）。
  const minRun = Math.max(1, Math.round(Number(minDuration) || 4))
  const maxRun = Math.max(minRun, Math.round(Number(maxDuration) || 15))
  const total = aligned.reduce((sum, s) => sum + s.duration, 0)
  if (total > maxRun) {
    // 逐镜向上取整会把子串顶破云端单次生成上限（提交层会静默夹到上限、末镜内容被挤掉）。
    // 退回原计划镜长，只把「云端整数秒 − 计划总时长」的差额并入末镜：
    // 云端时长 = clamp(ceil(计划总时长)) ≥ 计划总时长，拼接按实际帧数整段保留，仍不裁尾。
    const plannedTotal = round3(list.reduce((sum, s) => sum + (Number(s.duration) || 0), 0))
    const runDuration = Math.min(maxRun, Math.max(minRun, ceilSec(plannedTotal)))
    const fallback = list.map((s) => ({ ...s }))
    const lastIdx = fallback.length - 1
    const othersSum = round3(fallback.slice(0, -1).reduce((sum, s) => sum + (Number(s.duration) || 0), 0))
    const last = fallback[lastIdx]
    fallback[lastIdx] = applyIntDuration(last, round3(runDuration - othersSum), Number(last.start_time ?? last.startTime) || 0)
    return { shots: fallback, duration: round3(fallback.reduce((sum, s) => sum + s.duration, 0)) }
  }
  if (total < minRun) {
    const last = aligned[aligned.length - 1]
    aligned[aligned.length - 1] = applyIntDuration(last, last.duration + (minRun - total), last.start_time)
  }
  return { shots: aligned, duration: aligned.reduce((sum, s) => sum + s.duration, 0) }
}

// 非段首的实拍子串调度卡：完整保留空间坐标系、方位基与节拍信息，只把整段「首镜」的【人物初始位】
// 换成本子串的承接声明（与超长段拆分续段同款机制），避免模型把本地字卡前的初始站位画进子串。
const SUB_RUN_INITIAL_POSITIONS = '【人物初始位】本片段是段内实拍子片段（紧接本地字卡/静帧之后独立起镜），人物开场位置、姿态与朝向以本片段【硬性约束】的开场画面状态及各镜描述为准，空间坐标系与绝对方位仍服从本卡【场景坐标系】，不套用整段首镜的初始站位。\n'
export function subRunBlockingPlan(blockingPlan = '') {
  const text = String(blockingPlan || '').trim()
  if (!text) return ''
  if (!text.includes('【人物初始位】')) return `${text}\n${SUB_RUN_INITIAL_POSITIONS.trim()}`
  return replacePlanSection(text, '【人物初始位】', SUB_RUN_INITIAL_POSITIONS).trim()
}
