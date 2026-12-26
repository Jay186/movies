// 资产命名别名规则的纯函数工具（不读写数据库）：供后端规则接口、落库归一与剧本标签统一共用。
import { parseScriptDocument, canonicalScriptText } from './scriptDocument.js'
import { validateScriptDocument } from './scriptValidation.js'

// 由规则行构建 alias → canonical 映射，并把链式规则展平到终点（A→B、B→C 展平为 A→C），循环引用安全跳出。
export function buildAliasMapFromRules(rules = []) {
  const direct = {}
  for (const r of rules || []) {
    const a = String(r?.alias || '').trim()
    const c = String(r?.canonical || '').trim()
    if (!a || !c || a === c) continue
    direct[a] = c
  }
  const flat = {}
  for (const start of Object.keys(direct)) {
    let cur = start
    const seen = new Set([start])
    for (let i = 0; i < 8; i++) {
      const next = direct[cur]
      if (!next || seen.has(next)) break
      seen.add(next)
      cur = next
    }
    if (cur !== start) flat[start] = cur
  }
  return flat
}

export function canonicalizeName(name, map = {}) {
  let cur = String(name || '').trim()
  const seen = new Set([cur])
  for (let i = 0; i < 8; i++) {
    const next = map[cur]
    if (!next || seen.has(next)) break
    seen.add(next)
    cur = next
  }
  return cur
}

// 在剧本文档模型上统一说话人标签与人物行（只改 speaker/cast 标签，不动 speech 台词正文与动作描述）。
// 用平台自己的 canonicalScriptText 重新序列化，天然同步人物行去重与场号，保留原轨道格式。
export function applyCharacterAliasesToScriptText(text, map = {}) {
  const raw = String(text || '')
  const pairSet = new Set()
  if (!raw.trim() || !map || !Object.keys(map).length) return { text: raw, changes: 0, errors: [], pairs: [] }
  const doc = parseScriptDocument(raw, { source: 'edited' })
  let changes = 0
  for (const scene of doc.scenes || []) {
    const oldCast = Array.isArray(scene.cast) ? scene.cast : []
    const newCast = []
    for (const c of oldCast) {
      const mapped = canonicalizeName(c, map)
      if (mapped !== c) { changes++; pairSet.add(`${c}\u0000${mapped}`) }
      if (mapped && !newCast.includes(mapped)) newCast.push(mapped)
    }
    scene.cast = newCast
    for (const b of scene.blocks || []) {
      if (b.type !== 'dialogue') continue
      const mapped = canonicalizeName(b.speaker, map)
      if (mapped !== b.speaker) {
        const oldSpeaker = String(b.speaker || '')
        if (oldSpeaker && String(b.text || '').startsWith(oldSpeaker)) {
          b.text = mapped + String(b.text).slice(oldSpeaker.length)
        }
        b.speaker = mapped
        changes++
        pairSet.add(`${oldSpeaker}\u0000${mapped}`)
      }
    }
  }
  if (!changes) return { text: raw, changes: 0, errors: [], pairs: [] }
  const format = doc.sourceFormat === 'redfruit' ? 'redfruit' : 'platform'
  const nextText = canonicalScriptText({ scenes: doc.scenes, preamble: doc.preamble }, { format })
  const validation = validateScriptDocument(parseScriptDocument(nextText, { source: 'edited' }))
  return { text: nextText, changes, errors: validation.errors || [], pairs: [...pairSet].map((s) => s.split('\u0000')) }
}
