// 渲染媒介一致性出口闸（2026-11-07）：
// 与 faceFeatureGuard 同构（摘句 → 每字段 1 次 LLM 定向改写 → 配对校验 → 原位拼回 →
// 失败保留原文 + 告警）。面部闸管「脸上多出零件」，本闸管「平涂角色被写成写实材质
// 与真人电影摄影」。
// ---------------------------------------------------------------------------
// 实证链（seg442/443，非推测）：
//   角色声明 flat 2D cartoon / smooth furless surface，翻译为凑 350-500 词扩写进：
//     "pure white fur" / "individual soft fur fibers gently catch the ambient glow"
//     / "velvety coat" / "plush volume" / "soft texture of its fur"
//     / "shallow depth of field" / "dust motes drift" / "softly out of focus"
//   → 平涂贴纸团子被画成毛绒 3D、背景写实虚化（14 帧视觉复核 13 帧背景写实）。
// 为什么是封闭词表而不是情绪词黑名单：材质名词（fur/fibers/coat）与摄影名词
// （depth of field/bokeh/grain/halation）是语言里的有限封闭集，不像情绪强度词
// （luminous intensity / unwavering determination…）可无限换说法。
//
// 触发条件（数据驱动，同面部闸红线）：
//   本镜出场角色至少一人的 description_en 声明了平涂/无毛发媒介
//   （flat 2D / furless / without fluff / sticker / cel-shaded）才启用；
//   写实角色的 "soft fur in warm light"、胶片色彩句都是合法的，整闸休眠。
//
// cfg=1 纪律（同面部闸）：H3 无负面分支，"no fur present" 会被反向渲染成有毛。
// 故材质/摄影词不论肯定否定一律摘取，改写为正向平涂措辞。
import { chatCompletion } from './doubao.js'
import { CJK_DIRTY_RE, FLAT_MEDIUM_RE } from './shared.js'
import { sentenceSpans, _parseRewrites } from './positivePhrasing.js'
import { declaredFacesOf } from './faceFeatureGuard.js'
import { config } from '../config.js'

export { FLAT_MEDIUM_RE } from './shared.js'

// ── 封闭词类（机制词表，非业务数据）──────────────────────────────────────
// 写实毛发/材质：裸 fur 用词边界，天然不命中 furless（r|l 之间无词边界）。
// plush/velvety/silky 必须与身体/材质名词共现——plush cushion（毛绒靠垫）是场景合法物件。
const MATERIAL_RE = new RegExp([
  String.raw`\bfur(?:\s+fibers?)?\b`,
  String.raw`\bfibers?\s+of\s+fur\b`,
  String.raw`\bfluff\w*\b`,
  String.raw`\b(?:velvet(?:y)?|silky|plush)\s+(?:coat|fur|fuzz|volume|texture|silhouette|body|surface)\b`,
  String.raw`\b(?:soft|fine|tactile)\s+texture\s+of\s+(?:its|his|her|their|the)\s+(?:fur|coat|fluff)\b`,
  String.raw`\b(?:realistic|photoreal(?:istic)?|three[\s-]dimensional|3d\s+rendered)\s+(?:fur|coat|texture|shading|lighting)\b`,
].join('|'), 'gi')

// 真人电影摄影/氛围词：这些是「镜头机内效果」，平涂贴纸世界不存在。
// 注意 85mm / medium-telephoto 等真实镜头参数不收（那是机位信息，不等于景深特效）；
// 运动模糊不收（合法运镜结果）。
const PHOTOGRAPHY_RE = new RegExp([
  String.raw`\bshallow\s+depth\s+of\s+field\b`,
  String.raw`\bdepth\s+of\s+field\b`,
  String.raw`\bbokeh\b`,
  String.raw`\bdust\s+motes?\b`,
  String.raw`\bsoftly\s+out\s+of\s+focus\b`,
  String.raw`\b(?:softly\s+|gently\s+|heavily\s+)?blurred?\s+background\b`,
  String.raw`\bbackground\s+(?:is\s+|remains\s+|stays\s+)?(?:softly\s+|gently\s+)?(?:out\s+of\s+focus|blurred?|bokeh)\b`,
  String.raw`\bfilm\s+grain\b`,
  String.raw`\bhalation\b`,
  String.raw`\blens\s+flares?\b`,
  String.raw`\bvolumetric\s+(?:light|lighting|glow)\b`,
  String.raw`\blight\s+shafts?\b`,
  String.raw`\brays?\s+of\s+light\b`,
].join('|'), 'gi')

// 编译期锁定区标记：这些句子由模板/资产定义生成，不是翻译表演描述——
//   · "Visual fidelity constraints ..." 视觉自律锁句（内含 halation/lens flare 否定枚举）
//   · "Color grade: ... fine grain, subtle halation" 色彩风格句（grain/halation 是合法风格成分）
//   · "<Subject N> is ..." 资产定义行（从 characters.description_en 注入，含
//     "smooth surface without fluff" 等档案原文，是身份锚而非表演措辞）
// L3 全文扫描 compiled_prompt 时整句豁免；L2 扫 *_en 翻译字段，正常不含这些句子。
const LOCKED_SECTION_RE = /^(?:visual\s+fidelity\s+constraints|color\s*grade|<subject\s+\d+>)/i

// 字段标签前缀容差（2026-11-10 ep48 实证修复）：
// 编译稿里的 "detailed_description:" / "final-frame:" 等标签行没有终止标点，sentenceSpans
// 会把标签粘进下一句——句首变成 "detailed_description:\nVisual fidelity constraints..."
// 原 ^ 锚点失配，锁句豁免形同虚设，平台自己写的「no ... lens flares」禁令被当成违禁词告警。
// 更糟的是对账（alertReconcile.guardAlertStale）复用同一扫描函数 → 复扫仍命中 → 告警
// 永远无法归档，钉子一样挂在面板上，用户看到的就是「问题反反复复」。
const LOCKED_LABEL_PREFIX_RE = /^(?:[A-Za-z_][\w .()\-]{0,40}:\s*)+/

function isLockedSentence(s) {
  // 先按原句判（"Color grade: ..." 这类本身就是锁定区标题，不能被前缀剥离误伤）
  if (LOCKED_SECTION_RE.test(s)) return true
  const body = s.replace(LOCKED_LABEL_PREFIX_RE, '').trim()
  if (body !== s && LOCKED_SECTION_RE.test(body)) return true
  // 配置化全局负面约束块（config.video.h3GlobalNegativeBlock）：句内含该块前 60 字即豁免。
  // 它由平台注入，是「禁止项」的枚举（no glowing edges, halos or lens flares…）——
  // 词表命中的是禁令清单本身，不是要渲染的写实内容。
  const negBlock = String(config.video?.h3GlobalNegativeBlock || '').trim()
  return !!negBlock && s.includes(negBlock.slice(0, 60))
}

const testWith = (re, s) => { re.lastIndex = 0; return re.test(s) }

// 句子命中的词（供告警与 LLM 上下文）
export function mediumHitsInSentence(sentence) {
  const hits = []
  for (const re of [MATERIAL_RE, PHOTOGRAPHY_RE]) {
    re.lastIndex = 0
    for (const m of sentence.matchAll(re)) hits.push(m[0])
  }
  return hits
}

// ── 病句摘取 ─────────────────────────────────────────────────────────────
// options.skipLocked：跳过编译期模板锁句/色彩句（L3 扫描 compiled_prompt 全文时用）。
export function findMediumConflictSentences(text, { skipLocked = false, refs = [], field = '', shotNumber = '' } = {}) {
  text = String(text || '')
  // 定义块是一整行、可含多句。按行保留来源，不能在第二句丢掉 <Subject> 归属，
  // 再把被子的 fluffy 材质误认为角色长毛。编译器仍可扫描后面的实际镜头正文。
  const lines = []
  let offset = 0
  let section = field
  for (const line of text.split('\n')) {
    if (/^[a-z_]+:\s*$/i.test(line.trim())) section = line.trim().slice(0, -1)
    const definition = line.match(/^\s*<Subject\s+(\d+)>\s+is\s+.+?\(([^)]+)\)/i)
    lines.push({ start: offset, end: offset + line.length, line, section, definition })
    offset += line.length + 1
  }
  return sentenceSpans(String(text || ''))
    .filter((sp) => {
      const s = text.slice(sp.start, sp.end)
      const trimmed = s.trim()
      const line = lines.find((row) => row.end > sp.start && row.start < sp.end)
      if (skipLocked && line?.definition) return false
      if (skipLocked && isLockedSentence(trimmed)) return false
      return testWith(MATERIAL_RE, s) || testWith(PHOTOGRAPHY_RE, s)
    })
    .map((sp) => ({
      ...sp,
      sentence: text.slice(sp.start, sp.end).trim(),
      hits: mediumHitsInSentence(text.slice(sp.start, sp.end)),
      ...(() => {
        const sentence = text.slice(sp.start, sp.end).trim()
        const line = lines.find((row) => row.end > sp.start && row.start < sp.end)
        const shot = [...text.slice(0, sp.end).matchAll(/\[Shot\s+(\d+)\]/gi)].at(-1)?.[1]
        const subjects = [...sentence.matchAll(/<Subject\s+(\d+)>/gi)].map((m) => ({ slot: Number(m[1]), kind: refs[Number(m[1]) - 1]?.kind || '' }))
        // 否定提及单独分类，不把“没有毛发”报告成“角色有毛发”。出口可仍改成正向平涂句。
        const negated = /\b(?:no|without|devoid\s+of|free\s+of|rather\s+than)\b[^.!?]*(?:fur|fluff|depth.of.field|bokeh|halation|lens.flare)/i.test(sentence)
        return { classification: negated ? 'negated_mention' : 'positive_conflict', source: { field: line?.section || field || 'translated_text', shotNumber, localShotIndex: shot ? Number(shot) : null, subjects } }
      })(),
    }))
}

// 零 LLM 扫描（L3 编译期守卫复用）：返回 [{ sentence, hits }]。
// declaredFlat 为 false 时调用方不应调用（整闸休眠），此处不重复判定。
export function scanMediumConflicts(text, options = {}) {
  return findMediumConflictSentences(text, options)
}

// ── LLM 定向改写 ─────────────────────────────────────────────────────────
const REWRITE_SYSTEM = [
  'You are an English prompt editor for AI video generation (MiniMax H3, cfg=1: anything written in the positive prompt is rendered literally, and negations are rendered as their opposite — state positive facts only).',
  'The characters in this shot are declared as FLAT 2D cartoon/sticker renderings: solid flat color blocks, clean thin outlines, even matte shading, smooth surface, no photographic rendering. The reference images carry the actual appearance.',
  'Task: rewrite ONLY the given sentence(s), removing realistic material and live-action camera wording that would force the video model to render fur, texture or photographic optics on a flat cartoon character:',
  '- Fur/hair words ("fur", "fur fibers", "fluff", "velvety/silky/plush coat/volume/texture", "texture of its fur"): express the same visual beat with flat rendering — "smooth even color blocks", "clean flat shading", "crisp outlines", "soft flat tonal shapes".',
  '- Photographic optics ("shallow depth of field", "bokeh", "blurred/out-of-focus background", "dust motes", "film grain", "halation", "lens flare", "volumetric light", "light shafts", "rays of light"): replace with flat-picture equivalents — keep all spatial layers sharply readable ("foreground and background separated by clear shapes and outlines", "clean even ambient light"), keep the exact same composition, subject placement and action.',
  '- Negated forms are forbidden too ("no fur present", "without depth of field"): cfg=1 renders the named concept; always restate as the positive flat fact instead.',
  '- Keep every action, timing, posture, orientation, character identity and dialogue instruction exactly as in the original. Only the material/optics wording changes.',
  '- Keep English, same register, similar length. Do not merge or drop sentences.',
  'Return STRICT JSON only: {"rewrites":[{"original":"<exact input sentence>","rewritten":"<flat-rendering version>"}]} — one entry for EVERY input sentence, originals copied verbatim.',
].join('\n')

const normApos = (s) => String(s).replace(/[\u2019\u02BC]/g, "'")

async function rewriteField(fieldName, text, faces, debug = false, shot = {}) {
  const offending = findMediumConflictSentences(text)
  if (!offending.length) return { ok: false, before: text, after: text, reason: 'no-hit', residual: 0 }

  const user = [
    `Field: ${fieldName}.`,
    'Declared character appearances (flat 2D/sticker renderings — single source of truth):',
    ...faces.map((f) => `- ${f.name}: ${f.face}`),
    'Flagged words in these sentences:',
    ...offending.map((o) => `- ${o.hits.join(', ')}`),
    'Sentences to rewrite (copy each "original" verbatim into your reply):',
    ...offending.map((o, i) => `${i + 1}. ${o.sentence}`),
  ].join('\n')

  let raw = await chatCompletion(
    [
      { role: 'system', content: REWRITE_SYSTEM },
      { role: 'user', content: user },
    ],
    { temperature: 0.2, maxTokens: 1200, disableThinking: true, usageContext: { task: 'render-medium-repair', episodeId: shot.episode_id ?? null } }
  )
  let pairs = _parseRewrites(raw)
  if (debug) console.log('[renderMediumGuard:debug] raw LLM:', String(raw).slice(0, 2000))
  if (!pairs) {
    raw = await chatCompletion(
      [
        { role: 'system', content: REWRITE_SYSTEM + ' Output MUST be a single JSON object only, no prose, no markdown fences.' },
        { role: 'user', content: user },
      ],
      { temperature: 0.2, maxTokens: 1200, disableThinking: true, usageContext: { task: 'render-medium-repair', episodeId: shot.episode_id ?? null } }
    )
    pairs = _parseRewrites(raw)
  }
  if (!pairs) return { ok: false, before: text, after: text, reason: 'unparseable', residual: offending.length }

  const validateSentence = (candidate) => {
    if (!candidate || CJK_DIRTY_RE.test(candidate)) return false
    // 改写结果不得残留任一材质/摄影词（肯定否定都不许）
    if (testWith(MATERIAL_RE, candidate) || testWith(PHOTOGRAPHY_RE, candidate)) return false
    return true
  }

  let after = text
  const used = new Set()
  for (const p of pairs) {
    const hit = offending.find((o) => normApos(o.sentence) === normApos(p.original.trim()) && !used.has(o.sentence))
    if (!hit) continue
    if (!validateSentence(p.rewritten)) continue
    after = after.slice(0, hit.start) + p.rewritten + after.slice(hit.end)
    used.add(hit.sentence)
    for (const o of offending) {
      if (used.has(o.sentence)) continue
      const idx = after.indexOf(o.sentence)
      if (idx >= 0) { o.start = idx; o.end = idx + o.sentence.length }
    }
  }
  const residual = offending.filter((o) => !used.has(o.sentence)).length
  if (after === text) return { ok: false, before: text, after: text, reason: 'no-valid-pair', residual }
  if (CJK_DIRTY_RE.test(after) || !after.trim()) {
    return { ok: false, before: text, after: text, reason: 'gate-failed', residual: offending.length }
  }
  return { ok: true, before: text, after, reason: 'rewritten', residual }
}

/**
 * 渲染媒介一致性出口闸：就地检查并改写 obj 上指定字符串字段（默认所有 *_en）。
 * 触发条件（数据驱动）：本镜至少一名出场角色声明平涂/无毛发媒介，否则整闸静默跳过。
 * @returns {Promise<Array<{field, ok, reason, residual?}>>} 仅返回发生命中的字段报告。
 */
export async function enforceRenderMediumConsistency(obj = {}, { shot = {}, fields = null } = {}) {
  const report = []
  try {
    const faces = declaredFacesOf(shot)
    if (!faces.length) return report
    if (!faces.some((f) => FLAT_MEDIUM_RE.test(f.face))) return report

    const keys = Array.isArray(fields) && fields.length
      ? fields.filter((k) => typeof obj[k] === 'string' && obj[k].trim())
      : Object.keys(obj).filter((k) => k.endsWith('_en') && typeof obj[k] === 'string' && obj[k].trim())
    for (const field of keys) {
      const conflicts = findMediumConflictSentences(obj[field], { field, shotNumber: shot.shot_number || '' })
      const r = await rewriteField(field, obj[field], faces, false, shot)
      if (r.ok) obj[field] = r.after
      if (r.reason !== 'no-hit') report.push({ field, ok: r.ok, reason: r.reason, conflicts, ...(r.residual ? { residual: r.residual } : {}) })
    }
  } catch (e) {
    console.warn('[renderMediumGuard] 出口闸异常（保留原文）:', e.message)
  }
  return report
}
