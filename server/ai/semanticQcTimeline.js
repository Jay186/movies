import { resolveCharacterVisibility } from './shotSemantics.js'
import { shotTimingEvaluation } from './shotTimingPlan.js'
import { parseDialogue } from './dialogue.js'
import { ACTION_PHASES } from '../../shared/storyboardTiming.js'

export const CUT_TOLERANCE_SECONDS = 0.5
export const EVENT_FRAME_LIMIT = 8
const PER_SHOT_FRAME_LIMIT = 4
const EDGE_SAMPLE_SECONDS = 0.1
const compact = (value, max = 230) => String(value ?? '').trim().replace(/\s+/g, ' ').slice(0, max)

export function videoDurationFromLog(log) {
  const m = String(log || '').match(/Duration: (\d+):(\d+):([\d.]+)/)
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0
}

// 只用与声明一一对应的画面突变做归镜。额外闪光、相邻切点竞争同一帧等情形需要复核。
export function matchRenderedCuts(declared, detected) {
  if (!declared.length || detected.length !== declared.length) return null
  if (!detected.every((t, i) => Number.isFinite(t) && t > (detected[i - 1] ?? 0))) return null
  if (detected.some((t, i) => Math.abs(t - declared[i]) > CUT_TOLERANCE_SECONDS
    || declared.some((want, j) => j !== i && Math.abs(t - want) <= CUT_TOLERANCE_SECONDS))) return null
  return [...detected]
}

export function buildRenderedTimeline(shots, renderedCuts, duration) {
  if (!(duration > 0) || !Array.isArray(shots) || !shots.length) return null
  if (shots.some((shot) => !(Number(shot?.duration) > 0))) return null
  const rows = [...shots].sort((a, b) => Number(a.start_time ?? a.startTime) - Number(b.start_time ?? b.startTime))
  const cuts = rows.length === 1 ? [] : renderedCuts
  if (!Array.isArray(cuts) || cuts.length !== rows.length - 1
    || cuts.some((t, i) => !Number.isFinite(t) || t <= (cuts[i - 1] ?? 0) || t >= duration)) return null
  return rows.map((shot, i) => ({
    shot, start: cuts[i - 1] ?? 0, end: cuts[i] ?? duration, plannedDuration: Number(shot.duration),
  }))
}

export function frameToRenderedShot(t, timeline) {
  if (!Number.isFinite(t)) return null
  return timeline?.find(({ start, end }) => t >= start && t < end) ?? null
}

// 只解析显式时间标记，不用动作词推时间或角色。文本已分配了阶段，保留各阶段原话。
const NUMBER = '\\d+(?:\\.\\d+)?'
const LEGACY_MARKER = new RegExp(`(?:^|(?<=[。；;!?！？\\n])|(?<=\\.\\s)|(?<=\\s))(?:(?:from\\s+(?:local\\s+)?)?(${NUMBER})\\s*(?:s\\b|秒)?\\s*(?:[-~–—至到]|\\bto\\b)\\s*(${NUMBER})\\s*(?:seconds?\\b|s\\b|秒)\\s*[：:,，]?|(?:at\\s+(${NUMBER})\\s*(?:seconds?\\b|s\\b)|(${NUMBER})\\s*秒\\s*[：:])\\s*[：:,，]?)`, 'gi')

export function legacyActionWindows(action, duration) {
  const text = String(action || '').trim()
  const markers = [...text.matchAll(LEGACY_MARKER)]
  return markers.flatMap((m, i) => {
    const start = Number(m[1] ?? m[3] ?? m[4])
    const next = markers[i + 1]
    const end = Number(m[2] ?? (next?.[1] ?? next?.[3] ?? next?.[4] ?? duration))
    const evidence = compact(text.slice(m.index + m[0].length, next?.index))
    return evidence && start >= 0 && end > start && end <= duration
      ? [{ id: `legacy-action-${i + 1}`, kind: 'action', start, end, evidence, point: m[2] === undefined }]
      : []
  })
}

function lineEvidence(line) {
  const text = compact(line?.text ?? line?.line ?? line?.content, 110)
  if (!text) return ''
  const speaker = compact(line.character ?? line.speaker ?? line.name, 36)
  const offscreen = line.offscreen === true || line.offScreen === true || line.offscreen === 1
  return `${offscreen ? '画外' : '画内'}台词 ${speaker ? `${speaker} ` : ''}「${text}」`
}

function plannedWindows(shot, duration) {
  const action = shot.actionNote ?? shot.action_note
  const lines = parseDialogue(shot.dialogue)
  const result = shotTimingEvaluation(shot)
  if (result && !result.errors.length && result.duration === duration) {
    return result.windows.flatMap((window) => {
      const { id, kind, phase, start, end } = window
      const visibleEvidence = typeof window.visibleEvidence === 'string' ? compact(window.visibleEvidence) : ''
      let evidence = ''
      if (kind === 'dialogue') evidence = lineEvidence(lines[window.dialogueIndex])
      if (kind === 'action') {
        evidence = visibleEvidence || `${ACTION_PHASES[phase]}阶段（本镜动作上下文：${compact(action, 160)}）`
      }
      if (kind === 'hold') evidence = visibleEvidence
      return evidence && end > start && end <= duration
        ? [{ id: String(id), kind, phase, start, end, evidence, specific: Boolean(visibleEvidence) }]
        : []
    })
  }
  const startTime = Number(shot.start_time ?? shot.startTime) || 0
  const speech = lines.flatMap((line, i) => {
    const start = Number(line.startTime) - startTime
    const end = Number(line.endTime) - startTime
    const evidence = lineEvidence(line)
    return evidence && start >= 0 && end > start && end <= duration ? [{ id: `legacy-dialogue-${i + 1}`, kind: 'dialogue', start, end, evidence }] : []
  })
  return [...legacyActionWindows(action, duration), ...speech]
    .map((event) => ({ ...event, specific: event.kind === 'action' && !event.point }))
}

function samplesForShot(span) {
  const { shot, plannedDuration, start, end } = span
  const actual = end - start
  const scale = actual / plannedDuration
  const sample = (kind, t, evidence, id = kind, window = { start, end }) => ({ t, shot, kind, evidence, eventId: id, window })
  const edge = Math.min(EDGE_SAMPLE_SECONDS, actual / 4)
  const windows = plannedWindows(shot, plannedDuration)
  const priority = (event) => event.kind === 'dialogue' || event.phase === 'execution' || !event.phase ? 0 : 1
  const events = windows.sort((a, b) => priority(a) - priority(b)).map((evt) => {
    const window = { start: start + evt.start * scale, end: start + evt.end * scale }
    const t = evt.point ? window.start : (window.start + window.end) / 2
    if (evt.point) window.end = Math.min(window.end, window.start + EDGE_SAMPLE_SECONDS)
    return { ...sample(evt.kind, t, evt.evidence, evt.id, window), specific: evt.specific }
  })
  const entryState = compact(shot.worldStateIn ?? shot.world_state_in)
  const entry = entryState || compact(shot.description)
  const exit = compact(shot.worldStateOut ?? shot.world_state_out ?? shot.finalFrame ?? shot.final_frame)
  return [
    ...events,
    { ...sample('entry', start + edge, entry && `进镜态：${entry}`), specific: Boolean(entryState) },
    { ...sample('exit', end - edge, exit && `出镜态：${exit}`), specific: Boolean(exit) },
  ].slice(0, PER_SHOT_FRAME_LIMIT)
}

export function selectEventSamples(timeline, duration) {
  if (!timeline?.length) return (duration > 0.4 ? [duration * 0.25, duration * 0.75] : [0]).map((t) => ({ t }))
  const pending = timeline.map(samplesForShot)
  const picked = []
  // 先给每一镜至少一份证据，再补事件。最后一镜在镜数超过上限时仍要被检查。
  if (pending.length > EVENT_FRAME_LIMIT) {
    for (let i = 0; i < EVENT_FRAME_LIMIT; i++) {
      picked.push(pending[Math.round(i * (pending.length - 1) / (EVENT_FRAME_LIMIT - 1))].shift())
    }
  }
  while (picked.length < EVENT_FRAME_LIMIT && pending.some((items) => items.length)) {
    for (const items of pending) {
      if (items.length && picked.length < EVENT_FRAME_LIMIT) picked.push(items.shift())
    }
  }
  return picked.sort((a, b) => a.t - b.t)
}

export function describeEvidenceFrame(sample, actualTime, timeline) {
  const actualShot = frameToRenderedShot(actualTime, timeline)?.shot ?? null
  const matched = actualShot && actualShot === sample.shot && sample.window && actualTime >= sample.window.start && actualTime < sample.window.end
  const offscreen = actualShot ? resolveCharacterVisibility(actualShot).offscreenNames : []
  return {
    shot: actualShot,
    event: matched && sample.evidence
      ? { id: sample.eventId, kind: sample.kind, evidence: sample.evidence, specific: sample.specific }
      : null,
    offscreen,
  }
}
