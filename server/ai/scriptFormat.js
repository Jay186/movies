import { DIALOGUE_LINE_RE } from './scriptSyntax.js'
import { parseScriptDocument } from './scriptDocument.js'

export { DIALOGUE_LINE_RE } from './scriptSyntax.js'

// 台词序列（去引号、trim）：AI 整理的原文保留校验基准。带说话人台词与引号独行台词都提取。
export function dialogueSequenceOf(text) {
  const out = []
  for (const line of String(text || '').split('\n')) {
    const l = line.trim()
    if (!l) continue
    const m = l.match(DIALOGUE_LINE_RE)
    if (m) {
      const s = String(m[4] ?? m[5] ?? '').trim()
      if (s) out.push(s)
      continue
    }
    const q = l.match(/^[「『“"]([^」』”"]+)[」』”"]$/)
    if (q) out.push(q[1].trim())
  }
  return out
}

// AI 整理输出的硬校验：台词序列逐字保留（不漏/不增/不改字/不换序）。
// 返回 null=通过；否则返回可读的错误说明（中文，直接给用户看）。
export function checkDialoguePreserved(raw, normalized) {
  const before = dialogueSequenceOf(raw)
  const after = dialogueSequenceOf(normalized)
  if (JSON.stringify(before) === JSON.stringify(after)) return null
  const setAfter = new Set(after)
  const lost = before.filter((t) => !setAfter.has(t))
  if (lost.length) return `AI 丢失了 ${lost.length} 条台词（如「${lost[0].slice(0, 20)}…」），已拒收`
  const setBefore = new Set(before)
  const added = after.filter((t) => !setBefore.has(t))
  if (added.length) return `AI 新增/改写了 ${added.length} 条台词（如「${added[0].slice(0, 20)}…」），已拒收`
  return 'AI 调整了台词顺序，已拒收'
}

// 兼容入口：统一从 ScriptDocument 派生。无有效场标时不再伪造「场次1」，
// 由 scriptValidation 返回 SCRIPT_NO_SCENE_HEADING 阻断，AI 修复走显式差异确认接口。
export function splitScriptScenes(script, metaLabels = []) {
  const document = parseScriptDocument(script, { metaLabels })
  return (document.scenes || []).map((scene, index) => ({
    sceneNumber: index + 1,
    title: scene.title || '',
    text: scene.sourceText || '',
  }))
}

export function normalizeScriptFormat(script) {
  const original = String(script || '')
  if (!original.trim()) return { text: original, changed: false, status: 'empty' }
  const document = parseScriptDocument(original)
  if (!document.scenes.length) return { text: original, changed: false, status: 'none' }
  const changed = document.normalizedText !== original
  return { text: document.normalizedText, changed, status: changed ? 'variant' : 'standard' }
}

export async function ensureStandardScript(script, opts = {}) {
  const original = String(script || '')
  if (!original.trim()) return { text: original, changed: false, method: 'standard' }
  const result = normalizeScriptFormat(original)
  return {
    text: result.text,
    changed: result.changed,
    method: result.status === 'standard' ? 'standard' : 'regex',
  }
}
