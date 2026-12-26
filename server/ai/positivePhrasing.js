// 否定措辞出口闸（2026-11-01 一期）：翻译交卷即查危险词，命中定向重写病句，查干净才入库。
// ---------------------------------------------------------------------------
// 背景：翻译器的否定改写纪律（h3PromptTranslator 规则 11/12）只是写给 LLM 的指令，无出口
// 校验——LLM 偶发不遵守、且只覆盖"否定性约束"不管描述性比喻（镜 3-4 "the invisible wake"
// 实证漏网）。本闸在英文字段落库前补一道机械检查：命中即摘出病句、一次 LLM 定向重写、
// 三关校验通过才原位拼回；任何一关不过保留原文，走编译期 compileNegConstraint 告警兜底。
//
// 设计红线（每条都有先例或实测依据）：
//   · 只重写病句、整字段其余部分字节级不动——翻译纪律"逐字忠实"要求最小干预，
//     整字段重写会让 LLM 顺手改掉其他部分（Self-Refine 类修订的已知风险）；
//   · 每字段最多重写 1 次，绝不循环——九宫格"一天 9 条提醒"的教训（无上限防烧额度）；
//   · LLM 调用失败/解析失败/校验不过 → 保留原文降级放行——geometryQc 同款哲学，
//     质检链路故障不得变成生产链路故障；
//   · 后台英文同步时机（保存分镜/重新翻译），出片同步路径零延迟。
import { chatCompletion } from './doubao.js'
import { WEAK_NEGATION_RE } from './negationRules.js'
import { CJK_DIRTY_RE, parseLlmJson } from './shared.js'

// 句子边界扫描（带小数点保护）：.!? 后跟空白/结尾为界；数字.数字不是边界。
// 与 compileShot 的 firstSentenceEnd 同款经验（旧实现见点就断，把 "At 3.5s" 腰斩过）。
// 2026-11-06 导出：faceFeatureGuard 出口闸复用同款切句（口径必须一致，两份实现必然漂移）。
export function sentenceSpans(text) {
  const spans = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch !== '.' && ch !== '!' && ch !== '?') continue
    if (ch === '.' && /\d/.test(text[i - 1] || '') && /\d/.test(text[i + 1] || '')) continue
    const next = text[i + 1]
    if (next === undefined || next === ' ' || next === '\n' || next === '\r') {
      spans.push({ start, end: i + 1 })
      start = i + 1
    }
  }
  if (start < text.length) spans.push({ start, end: text.length })
  return spans
}

// 摘出含危险词的病句（含跨度，供原位拼回）。
export function findOffendingSentences(text) {
  return sentenceSpans(String(text || ''))
    .filter((sp) => WEAK_NEGATION_RE.test(text.slice(sp.start, sp.end)))
    .map((sp) => ({ ...sp, sentence: text.slice(sp.start, sp.end).trim() }))
}

// 解析重写 LLM 的回复：严格 JSON {"rewrites":[{"original","rewritten"}]}。
// 2026-11-10 收敛：改用 shared.parseLlmJson（统一实现，含字符串内控制字符转义）——
// 此前本文件的括号配平版在模型值内换行时必失败，且重试炸同一位置。
export function _parseRewrites(raw) {
  const v = parseLlmJson(raw)
  if (!v) return null
  const list = Array.isArray(v?.rewrites) ? v.rewrites : null
  if (!list) return null
  return list
    .map((x) => ({ original: String(x?.original ?? ''), rewritten: String(x?.rewritten ?? '').trim() }))
    .filter((x) => x.original && x.rewritten)
}

const REWRITE_SYSTEM = [
  'You are an English prompt editor for AI video generation (MiniMax H3, cfg=1: negated wording in the positive prompt is rendered literally, so negations must be expressed as positive facts).',
  'Task: rewrite ONLY the given sentence(s) so that every negation ("not visible", "invisible", "no visible X") becomes a positive, verifiable physical state or a visible occlusion/effect fact, without changing what the scene shows.',
  'Hard rules:',
  '- Do not add any object, character, action, plot or intensity word absent from the original sentence.',
  '- Keep every spatial relation, posture, orientation, prop state and identity detail exactly as stated.',
  '- If the negation merely qualifies an already-described visible effect (e.g. reeds bending under an "invisible" wake), simply drop the negation word and keep the visible effect.',
  '- Otherwise describe the subject\'s actual physical state (covered / fully inside / turned away / sheathed); do not invent an occluder the sentence does not mention.',
  '- Keep English, same register, similar length. Do not merge or drop sentences.',
  'Return STRICT JSON only: {"rewrites":[{"original":"<exact input sentence>","rewritten":"<positive version>"}]} — one entry per input sentence, originals copied verbatim.',
].join('\n')

// 对单个字段执行一次定向重写：摘病句 → 一次 LLM → 校验配对 → 原位拼回。
// 返回 { ok, before, after, reason }；ok=false 时 before/after 相同（调用方零差异）。
async function rewriteField(fieldName, text) {
  const offending = findOffendingSentences(text)
  if (!offending.length) return { ok: false, before: text, after: text, reason: 'no-hit' }

  const user = [
    `Field: ${fieldName}.`,
    'Sentences to rewrite (copy each "original" verbatim into your reply):',
    ...offending.map((o, i) => `${i + 1}. ${o.sentence}`),
  ].join('\n')

  let raw = await chatCompletion(
    [
      { role: 'system', content: REWRITE_SYSTEM },
      { role: 'user', content: user },
    ],
    { temperature: 0.2, maxTokens: 900, disableThinking: true }
  )
  let pairs = _parseRewrites(raw)
  if (!pairs) {
    // 第一次不可解析：带更强 JSON 约束重试 1 次（geometryQc 同款），仍失败才降级
    raw = await chatCompletion(
      [
        { role: 'system', content: REWRITE_SYSTEM + ' Output MUST be a single JSON object only, no prose, no markdown fences.' },
        { role: 'user', content: user },
      ],
      { temperature: 0.2, maxTokens: 900, disableThinking: true }
    )
    pairs = _parseRewrites(raw)
  }
  if (!pairs) return { ok: false, before: text, after: text, reason: 'unparseable' }

  // 配对校验：original 必须与某条病句逐字一致（LLM 改写了原文就没法安全拼回 → 丢弃该对）
  let after = text
  const used = new Set()
  for (const p of pairs) {
    const hit = offending.find((o) => o.sentence === p.original.trim() && !used.has(o.sentence))
    if (!hit) continue
    const candidate = p.rewritten
    // 单句三关：①不再含危险词 ②无中文残留（防改写退回中文；与 shotEnglish 的 CJK 清洗同一失败模式）③非空
    if (WEAK_NEGATION_RE.test(candidate) || CJK_DIRTY_RE.test(candidate) || !candidate) continue
    after = after.slice(0, hit.start) + candidate + after.slice(hit.end)
    used.add(hit.sentence)
    // 拼回后文本长度变化，后续病句的跨度失效 → 按原文重新定位（下一对配对用新跨度）
    for (const o of offending) {
      if (used.has(o.sentence)) continue
      const idx = after.indexOf(o.sentence)
      if (idx >= 0) { o.start = idx; o.end = idx + o.sentence.length }
    }
  }
  const spliced = after !== text
  if (!spliced) return { ok: false, before: text, after: text, reason: 'no-valid-pair' }

  // 整字段三关：①再扫不再命中（重写自身引入否定词也算失败）②无中文残留 ③非空
  if (WEAK_NEGATION_RE.test(after) || CJK_DIRTY_RE.test(after) || !after.trim()) {
    return { ok: false, before: text, after: text, reason: 'gate-failed' }
  }
  return { ok: true, before: text, after, reason: 'rewritten' }
}

/**
 * 否定措辞出口闸：就地检查并改写 obj 上所有 *_en 字符串字段。
 * @returns {Promise<Array<{field, before, after, ok, reason}>>} 仅返回发生命中的字段报告
 * （未命中的字段零成本零痕迹）。任何异常都在函数内消化——本闸故障不得影响英文同步主流程。
 */
export async function enforcePositivePhrasing(obj = {}) {
  const report = []
  try {
    const fields = Object.keys(obj).filter((k) => k.endsWith('_en') && typeof obj[k] === 'string' && obj[k].trim())
    for (const field of fields) {
      if (!WEAK_NEGATION_RE.test(obj[field])) continue
      const r = await rewriteField(field, obj[field])
      if (r.ok) obj[field] = r.after
      report.push({ field, ok: r.ok, reason: r.reason, before: r.before, after: r.after })
    }
  } catch (e) {
    // 降级：保留原文（编译期告警兜底），不向上抛
    console.warn('[positivePhrasing] 出口闸异常（保留原文）:', e.message)
  }
  return report
}
