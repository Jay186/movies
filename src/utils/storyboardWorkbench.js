// 分镜工作台纯函数工具集：不返回 HTML 字符串，全部返回结构化 token / 片段供 Vue 模板渲染（零 v-html、零 XSS 风险）。
import { parseStateArray } from '../../shared/storyboardState.js'
import { timingPlanValue } from '../../shared/storyboardTiming.js'

export const H3_SIX_KEYS = [
  'subject_definitions:',
  'summary:',
  'retention_analysis:',
  'detailed_description:',
  'overall_soundscape:',
  'non_diegetic_music:',
]

export const H3_SEC_META = [
  { h: H3_SIX_KEYS[0], zh: '主体定义', short: '主体' },
  { h: H3_SIX_KEYS[1], zh: '任务概述', short: '概述' },
  { h: H3_SIX_KEYS[2], zh: '留存分析', short: '留存' },
  { h: H3_SIX_KEYS[3], zh: '详细描述', short: '详细描述' },
  { h: H3_SIX_KEYS[4], zh: '整体声景', short: '声景' },
  { h: H3_SIX_KEYS[5], zh: '非叙事配乐', short: '配乐' },
]

export function cleanSceneTitle(rawTitle) {
  const raw = String(rawTitle || '').trim()
  const stripped = raw.replace(/^\d+-\d+\s*/, '').trim()
  return stripped || raw || '未命名场次'
}

export function formatUtc8(value, { withYear = false } = {}) {
  const raw = String(value || '').trim()
  if (!raw) return ''
  const normalized = /[zZ]$|[+-]\d{2}:?\d{2}$/.test(raw) ? raw : `${raw.replace(' ', 'T')}Z`
  const d = new Date(normalized)
  if (Number.isNaN(d.getTime())) return raw.slice(5, 16)
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    ...(withYear ? { year: 'numeric' } : {}),
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(d)
  const get = (type) => parts.find((p) => p.type === type)?.value || ''
  return `${withYear ? `${get('year')}-` : ''}${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`
}

export function formatClock(seconds) {
  const s = Math.max(0, Number(seconds) || 0)
  const m = Math.floor(s / 60)
  const sec = Math.floor(s % 60)
  return `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
}

const asBool = (v) => v === true || v === 1 || String(v ?? '').trim().toLowerCase() === 'true'

export function parseDialogueRows(raw) {
  let value = raw
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw || '[]') } catch { value = [] }
  }
  const rows = Array.isArray(value) ? value : (value && typeof value === 'object' ? [value] : [])
  return rows.map((d) => ({
    ...d,
    character: String(d?.character || d?.speaker || ''),
    tone: String(d?.tone || ''),
    text: String(d?.text || d?.line || d?.content || ''),
    startTime: Number(d?.startTime ?? d?.start_time),
    endTime: Number(d?.endTime ?? d?.end_time),
    pauseSeconds: Number(d?.pauseSeconds) || 0,
    offscreen: asBool(d?.offscreen ?? d?.offScreen),
    voiceover: asBool(d?.voiceover ?? d?.voiceOver),
  }))
}

export function hasTimingPlan(shot) {
  return !!timingPlanValue(shot?.timingPlan)
}

export function hasStructuredState(shot, phase) {
  const raw = phase === 'initial' ? shot?.initialStateJson : shot?.finalStateJson
  return parseStateArray(raw).status === 'valid'
}

// 将文本按当前资产表名字切成片段（保留原文 @ 符号与文本完整性，供模板着色）
export function createAssetMentionTokenizer({ characters = [], scenes = [], props = [] } = {}) {
  const map = new Map()
  for (const name of props) if (name) map.set(name, 'prop')
  for (const name of scenes) if (name) map.set(name, 'scene')
  for (const name of characters) if (name) map.set(name, 'character')
  const names = [...map.keys()].sort((a, b) => b.length - a.length || a.localeCompare(b))
  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = names.length ? new RegExp(`(@)?(${names.map(escapeRe).join('|')})`, 'g') : null
  return (text) => {
    const src = String(text ?? '')
    if (!re) return [{ text: src, kind: 'text' }]
    const out = []
    let last = 0
    re.lastIndex = 0
    let m
    while ((m = re.exec(src)) !== null) {
      if (m.index > last) out.push({ text: src.slice(last, m.index), kind: 'text' })
      out.push({ text: m[0], kind: map.get(m[2]) || 'character' })
      last = m.index + m[0].length
    }
    if (last < src.length) out.push({ text: src.slice(last), kind: 'text' })
    return out.length ? out : [{ text: src, kind: 'text' }]
  }
}

export function splitSixSections(promptText) {
  const p = String(promptText || '')
  const out = {}
  const posList = H3_SIX_KEYS.map((h) => {
    const idx = p.indexOf('\n' + h)
    if (idx >= 0) return { h, start: idx + 1, bodyStart: idx + 1 + h.length }
    if (p.startsWith(h)) return { h, start: 0, bodyStart: h.length }
    return { h, start: -1, bodyStart: -1 }
  })
  for (let i = 0; i < H3_SIX_KEYS.length; i++) {
    const cur = posList[i]
    if (cur.start < 0) { out[H3_SIX_KEYS[i]] = { body: '', start: -1, bodyStart: -1 }; continue }
    let end = p.length
    for (let j = i + 1; j < H3_SIX_KEYS.length; j++) {
      if (posList[j].start >= cur.bodyStart) { end = posList[j].start - 1; break }
    }
    out[H3_SIX_KEYS[i]] = { body: p.slice(cur.bodyStart, end).trim(), start: cur.start, bodyStart: cur.bodyStart }
  }
  return out
}

// 排除括号/列表引用中的 [Shot 1], [Shot 2]，顺序匹配真正切点起点（已在多份真实中英文稿验证）
export function findShotStartsInBody(body, kCount) {
  const pos = []
  let cursor = 0
  for (let k = 1; k <= kCount; k++) {
    const needle = `[Shot ${k}] `
    let found = -1
    let from = cursor
    while (true) {
      const idx = body.indexOf(needle, from)
      if (idx === -1) break
      const before = body.slice(Math.max(0, idx - 6), idx)
      const after = body.slice(idx + needle.length, idx + needle.length + 30)
      const openParen = before.lastIndexOf('(')
      const closeParen = before.lastIndexOf(')')
      const isRef = (before.includes(',') && /[\(,、]\s*$/.test(before)) || before.trim().endsWith('(') || after.startsWith(',') || after.startsWith(']')
      if (openParen > closeParen || isRef) { from = idx + needle.length; continue }
      found = idx
      break
    }
    if (found === -1) return null
    pos.push(found)
    cursor = found + needle.length
  }
  return pos
}

export function parseShotBlocks(promptText, kCount) {
  const six = splitSixSections(promptText)
  const dd = six[H3_SIX_KEYS[3]]
  if (!dd || !dd.body) return { preamble: '', blocks: [], six, fallback: false }
  const body = dd.body
  const pos = findShotStartsInBody(body, kCount)
  if (!pos) return { preamble: body.slice(0, 200), blocks: [body], six, fallback: true }
  const blocks = pos.map((p, i) => body.slice(p, i + 1 < pos.length ? pos[i + 1] : body.length).trim())
  return { preamble: body.slice(0, pos[0]).trim(), blocks, six, fallback: false }
}

// 提示词标签切 token：<d>…</d> / <Subject N> / <Picture N> / <Audio N> / <Video N> / [Shot N]
const TOKEN_RE = /(<d>[^\n]*?(?:<\/d>|$)|<Subject\s+\d+>|<Picture\s+\d+>|<Audio\s+\d+>|<Video\s+\d+>|\[Shot\s+\d+\])/g
export function tokenizePromptLine(line) {
  const src = String(line ?? '')
  const out = []
  let last = 0
  TOKEN_RE.lastIndex = 0
  let m
  while ((m = TOKEN_RE.exec(src)) !== null) {
    if (m.index > last) out.push({ text: src.slice(last, m.index), kind: 'plain' })
    const tok = m[0]
    let kind = 'plain'
    let num = null
    if (tok.startsWith('<d>')) kind = 'dlg'
    else if (tok.startsWith('<Subject')) { kind = 'subject'; num = Number(tok.match(/\d+/)?.[0]) || null }
    else if (tok.startsWith('<Picture')) { kind = 'pic'; num = Number(tok.match(/\d+/)?.[0]) || null }
    else if (tok.startsWith('<Audio')) { kind = 'aud'; num = Number(tok.match(/\d+/)?.[0]) || null }
    else if (tok.startsWith('<Video')) { kind = 'video'; num = Number(tok.match(/\d+/)?.[0]) || null }
    else if (tok.startsWith('[Shot')) { kind = 'shot' }
    out.push({ text: tok, kind, num })
    last = m.index + tok.length
  }
  if (last < src.length) out.push({ text: src.slice(last), kind: 'plain' })
  return out.length ? out : [{ text: src, kind: 'plain' }]
}

export function aspectRatioValue(raw) {
  const m = String(raw || '').match(/(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)/)
  if (!m) return 16 / 9
  const w = Number(m[1]), h = Number(m[2])
  return w > 0 && h > 0 ? w / h : 16 / 9
}

export function cleanRefLabel(label) {
  const parts = String(label || '').split('·')
  return (parts.length > 1 ? parts[parts.length - 1] : parts[0])?.trim() || String(label || '')
}

export function issueText(item) {
  if (typeof item === 'string') return item
  return String(item?.message || item?.hint || item?.code || '')
}

export function issueCode(item) {
  return String(typeof item === 'object' && item ? item.code || '' : '')
}

// 创作层结构化状态表已退役：这类「尚未登记结构化状态」的模板提醒不算位置问题，避免全库每镜都挂黄点。
const BOILERPLATE_STATE_CODES = new Set(['STATE_INITIAL_UNREVIEWED', 'STATE_FINAL_UNREVIEWED'])

export function isBoilerplateStateIssue(item) {
  const code = issueCode(item)
  if (BOILERPLATE_STATE_CODES.has(code)) return true
  return /尚未登记结构化(开场|结束)状态/.test(issueText(item))
}

const POSITION_CODE_RE = /SEGMENT_BLOCKING|BLOCKING|POSITION|LOCATION|TIMING_PLAN_CONFLICT|STATE_(?!INITIAL_UNREVIEWED|FINAL_UNREVIEWED)/
const POSITION_MSG_RE = /站位|位置|朝向|轴线|遮挡|承接|开场状态|末态|位置引用/

export function isPositionIssueItem(item) {
  if (isBoilerplateStateIssue(item)) return false
  const code = issueCode(item)
  const msg = issueText(item)
  return POSITION_CODE_RE.test(code) || POSITION_MSG_RE.test(msg)
}

export function shortErrorText(err, maxLen = 18) {
  const s = String(err || '').replace(/\s+/g, ' ').trim()
  if (!s) return '未返回错误详情'
  return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s
}
