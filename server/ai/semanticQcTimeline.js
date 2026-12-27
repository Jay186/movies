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
// 一对一保序单调匹配（动态规划）：每个声明切点最多对应一个实测切点，每个实测切点最多服务一个声明切点。
// 替代旧的「各声明切点独立找 nearest」——旧算法会把 2.4 和 3.6 同时配给 2.54、8.25 和 12.65 同时配给 8.75，
// 算出一对多的 -3.9s 假超差。代价设计：合法配对代价 = |偏差|（≤tolerance），跳过任一方罚 2*tolerance，
// 因此任何容差内可配的对都优于拆成两次跳过，且绝不会为凑数强配超差点。
export function alignDeclaredCuts(declared, detected, { tolerance = CUT_TOLERANCE_SECONDS } = {}) {
  const dec = (Array.isArray(declared) ? declared : []).map(Number)
  const det = [...(Array.isArray(detected) ? detected : [])].map(Number).filter(Number.isFinite).sort((a, b) => a - b)
  const n = dec.length, m = det.length
  const skipCost = tolerance * 2
  const NEG = Number.POSITIVE_INFINITY
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(NEG))
  const from = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(null))
  dp[0][0] = 0
  for (let i = 0; i <= n; i++) {
    for (let j = 0; j <= m; j++) {
      if (dp[i][j] === NEG) continue
      const base = dp[i][j]
      if (i < n && base + skipCost < dp[i + 1][j]) { dp[i + 1][j] = base + skipCost; from[i + 1][j] = [i, j, 'skipD'] }
      if (j < m && base + skipCost < dp[i][j + 1]) { dp[i][j + 1] = base + skipCost; from[i][j + 1] = [i, j, 'skipT'] }
      if (i < n && j < m) {
        const d = Math.abs(det[j] - dec[i])
        if (d <= tolerance && base + d < dp[i + 1][j + 1]) { dp[i + 1][j + 1] = base + d; from[i + 1][j + 1] = [i, j, 'pair'] }
      }
    }
  }
  const pairs = []
  const unmatchedD = new Set(dec.map((_, i) => i))
  const unmatchedT = new Set(det.map((_, j) => j))
  let i = n, j = m
  while (i > 0 || j > 0) {
    const step = from[i]?.[j]
    if (!step) break
    const [pi, pj, kind] = step
    if (kind === 'pair') {
      const cut = dec[pi], nearest = det[pj]
      pairs.push({ declaredIndex: pi, detectedIndex: pj, cut, nearest, deviation: Math.round((nearest - cut) * 1000) / 1000 })
      unmatchedD.delete(pi)
      unmatchedT.delete(pj)
    }
    i = pi; j = pj
  }
  pairs.reverse()
  return {
    pairs,
    unmatchedDeclared: [...unmatchedD].sort((a, b) => a - b).map((k) => ({ declaredIndex: k, cut: dec[k] })),
    unmatchedDetected: [...unmatchedT].sort((a, b) => a - b).map((k) => det[k]),
  }
}

export function matchRenderedCuts(declared, detected, { tolerance = CUT_TOLERANCE_SECONDS } = {}) {
  if (!Array.isArray(declared) || !declared.length || !Array.isArray(detected)) return null
  if (detected.length !== declared.length) return null
  if (!detected.every((t, i) => Number.isFinite(t) && t > (detected[i - 1] ?? -Infinity) && t > 0)) return null
  const aligned = alignDeclaredCuts(declared, detected, { tolerance })
  if (aligned.pairs.length !== declared.length || aligned.unmatchedDeclared.length || aligned.unmatchedDetected.length) return null
  if (aligned.pairs.some((p) => Math.abs(p.nearest - p.cut) > tolerance)) return null
  return [...detected]
}

// 部分切点未检出时的兜底时间轴：已一对一配对的切点用实测时刻，未配对切点在前后实测锚点之间按声明比例插值。
// 区间边界为插值的镜标记 confident:false——供语义/身份质检只对有把握的区间做逐镜判定，不整段连坐 skip。
export function buildBestEffortRenderedTimeline(shots, declared, detected, duration, { tolerance = CUT_TOLERANCE_SECONDS, minGap = 0.1 } = {}) {
  if (!(duration > 0) || !Array.isArray(shots) || !shots.length || shots.some((s) => !(Number(s?.duration) > 0))) {
    return { timeline: null, renderedCuts: null, matchedCount: 0, unmatchedCuts: [] }
  }
  const rows = [...shots].sort((a, b) => Number(a.start_time ?? a.startTime) - Number(b.start_time ?? b.startTime))
  const k = rows.length
  if (k === 1) return { timeline: [{ shot: rows[0], start: 0, end: duration, plannedDuration: Number(rows[0].duration), confident: true }], renderedCuts: [], matchedCount: 0, unmatchedCuts: [] }
  const decl = Array.isArray(declared) && declared.length === k - 1
    ? declared.map(Number)
    : (() => { let a = 0; const out = []; for (let i = 0; i < k - 1; i++) { a += Number(rows[i].duration); out.push(a) } return out })()
  const det = Array.isArray(detected) ? detected : []
  const aligned = alignDeclaredCuts(decl, det, { tolerance })
  const byIdx = new Map(aligned.pairs.map((p) => [p.declaredIndex, p.nearest]))
  const anchors = [{ idx: -1, decl: 0, real: 0 }, ...aligned.pairs.map((p) => ({ idx: p.declaredIndex, decl: p.cut, real: p.nearest })), { idx: k - 1, decl: decl[k - 2] + Number(rows[k - 2]?.duration || 0), real: duration }]
  const gap = Math.max(0.04, Math.min(Number(minGap) || 0.1, duration / (k * 4)))
  const cuts = new Array(k - 1).fill(0)
  const isMatched = Array.from({ length: k - 1 }, (_, idx) => byIdx.has(idx))
  for (let a = 0; a < anchors.length - 1; a++) {
    const L = anchors[a], R = anchors[a + 1]
    const spanDecl = Math.max(0.001, R.decl - L.decl)
    for (let idx = L.idx + 1; idx < R.idx; idx++) {
      const t = L.real + ((decl[idx] - L.decl) / spanDecl) * (R.real - L.real)
      cuts[idx] = Math.round(t * 1000) / 1000
    }
  }
  // 前向 + 后向松弛保证严格递增且落在 (0, duration)
  for (let idx = 0; idx < k - 1; idx++) {
    const lo = (idx > 0 ? cuts[idx - 1] : 0) + gap
    if (cuts[idx] < lo) cuts[idx] = Math.round(lo * 1000) / 1000
  }
  for (let idx = k - 2; idx >= 0; idx--) {
    const hi = (idx < k - 2 ? cuts[idx + 1] : duration) - gap
    if (cuts[idx] > hi) cuts[idx] = Math.round(hi * 1000) / 1000
  }
  if (cuts.some((t, idx) => !(t > 0 && t < duration && (idx === 0 || t > cuts[idx - 1])))) {
    return { timeline: null, renderedCuts: null, matchedCount: aligned.pairs.length, unmatchedCuts: aligned.unmatchedDeclared.map((u) => u.cut) }
  }
  const timeline = rows.map((shot, i) => {
    const leftOk = i === 0 || isMatched[i - 1]
    const rightOk = i === k - 1 || isMatched[i]
    return { shot, start: i === 0 ? 0 : cuts[i - 1], end: i === k - 1 ? duration : cuts[i], plannedDuration: Number(shot.duration), confident: leftOk && rightOk }
  })
  return {
    timeline,
    renderedCuts: aligned.pairs.length === k - 1 ? [...cuts] : null,
    matchedCount: aligned.pairs.length,
    unmatchedCuts: aligned.unmatchedDeclared.map((u) => u.cut),
  }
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
