// 事实抽取的纯核心：供显式提取与生成运行内准备共用，不访问数据库或模型。
import { FACT_KINDS, RELATION_TYPES, POSTURE_TYPES } from './shotSemantics.js'

const text = (value) => String(value || '').trim()
export const beatSourceText = (beat) => text(beat?.sourceText ?? beat?.source_text)

export function evidenceInSource(evidence, sourceText) {
  const e = text(evidence)
  if (!e) return false
  const strip = (value) => String(value || '').replace(/[“”‘’「」『』"']/g, '')
  return String(sourceText || '').includes(e) || strip(sourceText).includes(strip(e))
}

// 子串只证明证据来自原文，不证明抽取的主体、对象和动作解释正确；后续仍需语义复核。
export function sanitizeFacts(beat, facts) {
  const sourceText = beatSourceText(beat)
  const out = []
  const seen = new Set()
  let dropped = 0
  for (const raw of Array.isArray(facts) ? facts : []) {
    const kind = text(raw?.kind)
    const type = text(raw?.type)
    const subject = text(raw?.subject)
    const object = text(raw?.object)
    const evidence = text(raw?.evidence)
    if (!FACT_KINDS.includes(kind)
      || (kind === 'relation' && !RELATION_TYPES.includes(type))
      || (kind === 'posture' && !POSTURE_TYPES.includes(type))
      || (['action', 'state'].includes(kind) && (!type || type.length > 24))
      || !subject || subject.length > 24 || !evidenceInSource(evidence, sourceText)) {
      dropped++
      continue
    }
    const key = JSON.stringify([kind, type, subject, object])
    if (seen.has(key)) { dropped++; continue }
    seen.add(key)
    out.push({ factId: `f${out.length + 1}`, kind, type, subject,
      ...(object ? { object } : {}), required: raw.required !== false, evidence })
  }
  return { facts: out, dropped }
}

export function buildBeatFactMessages(beats, { stableKey = '' } = {}) {
  return [{ role: 'system', content: [
    '你是剧本制片助理。为每个动作/定格拍点抽取原文明确要求的原子事实。剧本原文是权威，候选事实不是改写剧本的权限。',
    '不得推断、补全或从题材常识造事实。主体/对象必须按原文指代解释，每条 evidence 必须逐字来自该拍点。',
    `relation.type 只取 ${RELATION_TYPES.join('/')}；subject/object 是角色名。`,
    `posture.type 只取 ${POSTURE_TYPES.join('/')}。`,
    'action.type 是不超过12字的动宾短语；subject 是发出者，object 是作用对象（可省）。',
    'state.type 是不超过12字的原文状态；subject 是物或角色。不得另建身体结构或外貌设定。',
    '必须逐一返回全部输入 ordinal，不能遗漏或重复。确无明确事实时 facts:[]，同时给 emptyReason；空数组表示已检查，不表示可以略过该拍。',
    '只输出 JSON：{"beats":[{"ordinal":1,"facts":[{"kind":"action","type":"原文动作","subject":"原文主体","evidence":"原文逐字片段","required":true}],"emptyReason":"仅空数组时说明"}]}。',
  ].join('\n') }, { role: 'user', content: JSON.stringify({ stableKey,
    beats: beats.map((beat) => ({ ordinal: Number(beat.ordinal), kind: beat.kind, sourceText: beatSourceText(beat) })) }) }]
}

export function parseBeatFactCandidates(parsed, beats) {
  if (!Array.isArray(parsed?.beats)) throw new Error('事实候选缺少 beats 数组')
  const expected = new Map(beats.map((beat) => [Number(beat.ordinal), beat]))
  const result = new Map()
  for (const row of parsed.beats) {
    const ordinal = Number(row?.ordinal)
    if (!expected.has(ordinal) || result.has(ordinal) || !Array.isArray(row?.facts)) throw new Error('事实候选拍点缺失、重复或越界')
    const checked = sanitizeFacts(expected.get(ordinal), row.facts)
    if (checked.dropped) throw new Error(`拍点 ${ordinal} 的事实候选含无效来源或结构`)
    if (!checked.facts.length && !text(row.emptyReason)) throw new Error(`拍点 ${ordinal} 的空事实缺少核对说明`)
    result.set(ordinal, { facts: checked.facts, ...(checked.facts.length ? {} : { emptyReason: text(row.emptyReason) }) })
  }
  if (result.size !== expected.size) throw new Error('事实候选未覆盖全部动作/定格拍点')
  return result
}
