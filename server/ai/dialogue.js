
// F5（2026-10-18）：解析失败必须留痕——此前静默 return [] 会让"台词整段消失"无声发生
// （界面显示该镜无台词，实际是 JSON 坏了）。本函数在扫描/校验热路径上高频调用，
// 同一条坏数据会被反复解析，故按内容前缀去重、上限 50 条，避免日志刷屏。
const parseWarned = new Set()
function warnBadDialogue(s) {
  const key = s.slice(0, 40)
  if (parseWarned.size >= 50 || parseWarned.has(key)) return
  parseWarned.add(key)
  console.warn('[dialogue] parseDialogue JSON 解析失败，已按"无台词"处理（该镜台词可能整段消失）:', key)
}

// 详细解析结果供校验/预检使用：lines 保持旧调用方语义，error 让坏数据不再静默变成无台词。
export function parseDialogueDetailed(raw) {
  if (Array.isArray(raw)) return { lines: raw, error: '' }
  if (raw && typeof raw === 'object') return { lines: [raw], error: '' }

  const s = String(raw ?? '').trim()
  if (!s) return { lines: [], error: '' }

  let p
  try {
    p = JSON.parse(s)
  } catch {
    warnBadDialogue(s)
    return { lines: [], error: '台词不是有效的 JSON' }
  }
  if (Array.isArray(p)) return { lines: p, error: '' }
  if (p && typeof p === 'object') return { lines: Object.keys(p).length ? [p] : [], error: '' }
  warnBadDialogue(s)
  return { lines: [], error: '台词 JSON 必须是对象或对象数组' }
}

export function parseDialogue(raw) {
  return parseDialogueDetailed(raw).lines
}

const TEXT_KEYS = ['text', 'line', 'content']

export function hasDialogue(raw) {
  return parseDialogue(raw).some((d) =>
    TEXT_KEYS.some((k) => String(d?.[k] ?? '').trim() !== '')
  )
}

export function serializeDialogue(v) {
  if (v == null) return ''
  if (typeof v === 'string') return v
  if (typeof v === 'object') {
    try {
      return JSON.stringify(v)
    } catch {
      return ''
    }
  }
  return ''
}
