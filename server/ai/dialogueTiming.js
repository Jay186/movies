import { config } from '../config.js'
import { ruleIdForCode } from './ruleRegistry.js'
import { parseDialogue } from './dialogue.js'
import { toneSpeedTier } from './toneLexicon.js'
import { explicitTailHoldSeconds } from './postHooks.js'

const seconds = (value) => Math.round(value * 1000) / 1000
const numberOf = (value) => value == null || value === '' ? null : Number.isFinite(Number(value)) ? Number(value) : null

export function dialogueTailHoldSeconds(shot) {
  return explicitTailHoldSeconds(shot)
}

// 创作、落库、校验共用；短句保留最短发声占用，中西文混合按各自单位相加。
export function measureDialogueLine(line = {}) {
  line = line || {}
  const text = String(line.text ?? line.line ?? line.content ?? '').trim()
  const cfg = config.storyboard
  const cjk = (text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu) || []).length
  const words = (text.match(/[\p{Script=Latin}\p{N}]+(?:['’\-][\p{Script=Latin}\p{N}]+)*/gu) || []).length
  const tier = toneSpeedTier(line.tone)
  const slow = cjk > 0 && tier === 'slow'
  const charRate = slow ? cfg.speechRateSlowCharsPerSec : tier === 'fast' ? cfg.speechRateFailCharsPerSec : cfg.speechRateMaxCharsPerSec
  const charFailRate = slow ? charRate : cfg.speechRateFailCharsPerSec
  const pause = Math.max(0, numberOf(line.pauseSeconds) ?? 0)
  const minLine = text ? cfg.speechMinLineSec : 0
  return {
    text, cjk, words, slow, isWestern: !cjk,
    planSeconds: seconds(Math.max(minLine, cjk / charRate + words / cfg.speechRateMaxWordsPerSec) + pause),
    minimumSeconds: seconds(Math.max(minLine, cjk / charFailRate + words / cfg.speechRateFailWordsPerSec) + pause),
  }
}

export function dialogueStartOffset(line, { sourceStart = 0, duration = Infinity, timeBase = 'auto' } = {}) {
  const declared = numberOf(line?.startTime ?? line?.start_time)
  if (declared == null) return null
  if (timeBase === 'relative') return declared
  const relative = seconds(declared - sourceStart)
  if (timeBase === 'absolute') return relative
  // 旧生产形状同时出现镜内秒与全片秒；只有原解释越窗而镜内解释有效时兼容转换。
  return (relative < 0 || relative > duration) && declared >= 0 && declared <= duration ? declared : relative
}

export function scheduleDialogue(raw, { shotStart = 0, sourceStart = shotStart, duration = Infinity, timeBase = 'auto' } = {}) {
  const entries = parseDialogue(raw).filter((line) => measureDialogueLine(line).text)
    .map((line, index) => ({ line, index, offset: dialogueStartOffset(line, { sourceStart, duration, timeBase }) }))
    .sort((a, b) => (a.offset ?? 0) - (b.offset ?? 0) || a.index - b.index)
  let cursor = 0
  return entries.map(({ line, offset }) => {
    const timing = measureDialogueLine(line)
    const start = offset != null && offset < 0 ? offset : Math.max(cursor, offset ?? 0)
    const end = seconds(start + timing.planSeconds)
    cursor = seconds(Math.max(cursor, end) + config.storyboard.speechLineGapSec)
    return { ...line, startTime: seconds(shotStart + start), endTime: seconds(shotStart + end) }
  })
}

export function dialogueContentSeconds(shot = {}) {
  const sourceStart = numberOf(shot.startTime ?? shot.start_time) ?? 0
  const lines = scheduleDialogue(shot.dialogue, { sourceStart, shotStart: 0, duration: numberOf(shot.duration) ?? Infinity })
  return lines.reduce((end, line) => Math.max(end, line.endTime), 0)
}

// 校验真实窗口，不重排或截短声明的台词。无时间的旧载荷按规划位置估算后仍参与容量检查。
export function dialogueTimingIssues(shot = {}, { tailHold = 0 } = {}) {
  const issues = []
  const start = numberOf(shot.startTime ?? shot.start_time)
  const duration = numberOf(shot.duration)
  if (start == null || !(duration > 0)) return issues
  const label = shot.shotNumber || shot.shot_number || shot.id || ''
  const end = start + duration
  const budget = duration - tailHold
  let cursor = start
  const windows = []
  for (const line of parseDialogue(shot.dialogue)) {
    const timing = measureDialogueLine(line)
    if (!timing.text) continue
    const t = numberOf(line.startTime ?? line.start_time) ?? cursor
    const offset = t - start
    const lineEnd = numberOf(line.endTime ?? line.end_time)
    const add = (code, message, level = 'error') => {
      const ruleId = ruleIdForCode(code)
      issues.push({ code, ...(ruleId ? { ruleId } : {}), message, level })
    }
    if (t < start || t > end) add('DIALOGUE_OUTSIDE_SHOT', `镜 ${label} 台词开口 ${t}s 超出 ${start}-${end}s`)
    if (lineEnd != null && (lineEnd <= t || lineEnd > end + 0.001)) {
      add('DIALOGUE_END_OUTSIDE_SHOT', `镜 ${label} 台词窗口 ${t}-${lineEnd}s 无效或超出镜尾 ${end}s，请调整时间安排`)
    }
    if (line.pauseSeconds != null && (numberOf(line.pauseSeconds) == null || Number(line.pauseSeconds) < 0)) {
      add('DIALOGUE_PAUSE_INVALID', `镜 ${label} 台词停顿必须为非负秒数`)
    }
    if (offset + timing.minimumSeconds > budget + 0.001) {
      add('DIALOGUE_TOO_LONG_FOR_SHOT', `镜 ${label} 台词「${timing.text.slice(0, 12)}」按${timing.slow ? '已声明慢语气' : '最快可行语速'}也约需 ${timing.minimumSeconds.toFixed(1)}s，从镜内 ${offset.toFixed(2)}s 开始，超过可用 ${budget}s；请调整时间安排或拆镜，保留原台词`)
    } else if (offset + timing.planSeconds > budget + 0.001) {
      add('DIALOGUE_FAST_SPEECH', `镜 ${label} 台词按规划语速约需 ${timing.planSeconds.toFixed(1)}s，从镜内 ${offset.toFixed(2)}s 开始超过可用 ${budget}s；最快档可行，请核对语速或增加时长`, 'warn')
    }
    const plannedEnd = seconds(t + timing.planSeconds)
    windows.push({ t, end: Math.max(plannedEnd, lineEnd ?? plannedEnd), text: timing.text.slice(0, 12) })
    cursor = seconds(Math.max(cursor, plannedEnd) + config.storyboard.speechLineGapSec)
  }
  windows.sort((a, b) => a.t - b.t)
  for (let i = 1; i < windows.length; i++) if (windows[i].t < windows[i - 1].end - 0.001) {
    issues.push({ code: 'DIALOGUE_OVERLAP', level: 'warn', message: `镜 ${label} 台词「${windows[i - 1].text}」与「${windows[i].text}」时间窗重叠，请核对说话次序` })
  }
  return issues
}
