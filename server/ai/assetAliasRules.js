// 资产命名别名规则的纯函数工具（不读写数据库）：供后端规则接口、落库归一与剧本标签统一共用。
import { parseScriptDocument, canonicalScriptText } from './scriptDocument.js'
import { validateScriptDocument } from './scriptValidation.js'

// 由直接映射 { from: to } 构建「幂等终态映射」：
//   · 普通链 A→B→C（C 非键）→ { A:C, B:C }（A、B 都直达 C，二次应用不变）；
//   · 环引用 A→B、B→A（或更长环）→ 环上所有名字统一收敛到「字典序最小成员」作确定性代表，
//     代表自身不进 map（如 A 最小则 { B:A }）——绝不产出 { A:B, B:A } 互换映射。
// 旧版 8 步硬截断 + 遇环 break 会留下非幂等 map（{A:B,B:A} 或链没走完停在中途），
// 在单跳消费处（applySpeakerAlias）或跨层多次归一处造成名字互换 / 层间乒乓。
export function buildIdempotentAliasMap(direct = {}) {
  const flat = {}
  const keys = Object.keys(direct || {}).filter((k) => String(direct[k] || '').trim() && String(direct[k] || '').trim() !== k)
  for (const start of keys) {
    const seq = [start]
    const seen = new Map([[start, 0]])
    let cur = start
    let target = start
    for (let step = 0; step < 10000; step++) {
      const next = String(direct[cur] || '').trim()
      if (!next || next === cur) { target = cur; break }
      if (seen.has(next)) {
        const cycleNodes = seq.slice(seen.get(next))
        target = [...cycleNodes].sort()[0]
        break
      }
      seen.set(next, seq.length)
      seq.push(next)
      cur = next
      target = next
    }
    if (target && target !== start) flat[start] = target
  }
  return flat
}

// 由规则行构建 alias → canonical 幂等映射（链式直达终点，循环安全收敛到同一点）。
export function buildAliasMapFromRules(rules = []) {
  const direct = {}
  for (const r of rules || []) {
    const a = String(r?.alias || '').trim()
    const c = String(r?.canonical || '').trim()
    if (!a || !c || a === c) continue
    direct[a] = c
  }
  return buildIdempotentAliasMap(direct)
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
