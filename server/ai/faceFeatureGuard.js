// 面部结构一致性出口闸（2026-11-06 v2）：
// 翻译交卷后，对照「出场角色声明的外观」校验眼神/面部措辞，不一致的病句做一次
// LLM 定向改写，改写以角色声明外观为准绳——不预设任何具体角色长相。
// ---------------------------------------------------------------------------
// 背景（实证链，非推测）：
//   seg 443 出片两只极简脸角色（参考图与角色描述均无眉）凭空长出眉毛，match/max
//   两档各出一次都长。A/B 对照（同角色/同参考图/同管线）：441/442 无"惊愕族"措辞
//   → 脸干净；443 有 startle/surprise/daze/stare/intensity/pupil → 长眉。
//   根因在翻译层：CN 源只写「突然睁开小黑眼僵住」，英译自行扩写成
//   "snap open wide / surprise within the pupils / intensity of the stare"——
//   卡通里"惊愕=抬眉"，模型照这族词补画面部结构。H3 侧 cfg=1、负面槽接
//   ConditioningZeroOut，正向稿里的否定句（"no eyebrows"）权重为 1 会被反向执行，
//   所以唯一可行方向是改写正向措辞本身，而不是往里加否定禁令。
//
// v1 撤销教训（违反 AGENTS §4「禁止硬编码」）：
//   v1 把 23 条正则与替换文本（"two small black dot eyes..."）写死在代码里——
//   规则摘自 443 单段稿（换剧即静默失效，违反防线设计「无条件不变式」），替换文本
//   是本剧角色设定（换正常五官角色会洗出错误内容）。v2 改为：
//     · 词表只保留通用封闭词类（面部零件名词/眼神强度搭配），同 negationRules 的
//       WEAK_NEGATION_RE、styleLockChecks 的 VFX_WORDS 先例——语言类别非业务数据；
//     · 改写目标由 LLM 按角色声明外观（characters.description_en，单一事实源）对齐；
//     · 触发条件数据驱动：本镜至少一名出场角色声明了极简脸才启用，正常五官角色
//       的 "eyes widen / startled" 是合法表演，不进闸——误报面收敛在实证人群内。
//
// 设计红线（对齐 positivePhrasing）：
//   · 只重写病句、整字段其余部分字节级不动；每字段最多 1 次 LLM，绝不循环；
//   · LLM 失败/解析失败/校验不过 → 保留原文降级放行，闸故障不得变成生产故障；
//   · 挂在英文同步链路（shotEnglish），出片路径零新增 LLM 延迟。
import { chatCompletion } from './doubao.js'
import { CJK_DIRTY_RE, isMinimalFaceDescription } from './shared.js'
import { sentenceSpans, _parseRewrites } from './positivePhrasing.js'
import { query } from '../db.js'

// ── 通用封闭词类（机制词表，非业务数据）─────────────────────────────────
// 面部零件名词：说出即可能被画出来的"结构"。合法性不看词表，看角色声明外观——
// 声明里有的零件（如正常角色的 pupils）合法，没有的即为凭空发明。
const FACIAL_STRUCTURE_RE = /\b(eyebrows?|brows?|eyelids?|eyelashes?|pupils?|irises|eyeballs?)\b/gi

// 眼神强度搭配（整词组，不收裸词 wide——那是机位词，误伤面大）：
// 极简脸（实心圆点眼）物理上做不出这些动作，模型为兑现它们会补画结构。
// 变体来源实测：eyes snap open wide / eyes widen / opens its eyes wide（动词在
// eyes 前）/ eyes wide open / wide earnest eyes（形容词夹在中间）/ wide-eyed。
const EYE_INTENSITY_RE = /\b(?:eyes?\s+(?:snap\s+open\s+wide|widen\w*|are\s+wide(?:\s+open)?|open\s+wide(?:r|ly)?)|open\w*\s+(?:\w+\s+)?eyes?\s+wide(?:r|ly)?|eyes?\s+wide\s+open|wide(?:ly)?[- ](?:open|eyed)|wide\s+\w+\s+eyes|the\s+intensity\s+of\s+the\s+stare|intense\s+stare|staring\s+intently)\b/gi

// 凝视/眼形变体（2026-11-07 seg443 二轮实证）：
//   "eyes become rounder in a fixed stare" / "rounder eyes" —— 圆点眼没有可形变的
//   眼睑与瞳孔，模型为兑现"变圆/定住凝视"会补画眼眶与眉；
//   "intense, unwavering determination/devotion" 不直接修饰 stare 但与 gaze/locking
//   同句出现时，被模型当作眼神强度指令（布布 1-6 实证长眉）。
const EYE_STARE_RE = /\b(?:eyes?\s+become\s+rounder|rounder\s+eyes?|fixed\s+stare|unwavering\s+(?:determination|devotion|gaze|focus|resolve)|intense\w*\s*,\s*unwavering)\b/gi

// 眼部光效词（2026-11-07 seg442/443 实证）：黑点眼物理上不能发光/反光，模型为兑现
// 光效会把黑点改画成带白色高光的大眼。必须「眼/目光词」与「发光词」在同句共现才摘，
// 双向 60 词窗口——裸 gleam 可能是道具/地面反光（"polished floor gleams"），不拦。
const EYE_GLEAM_WORDS = String.raw`gleam\w*|glisten\w*|glossy|glints?(?:\s+of\s+light)?|pinpoint\s+glints?|shin(?:e|ing|es|y|es)|sparkl\w*|luminous(?:\s+intensity)?|luminescence`
const EYE_GLEAM_RE = new RegExp(
  String.raw`\b(?:eyes?|gaze|stare|pupils?|irises?|bead\s+eyes|dot\s+eyes|black[\s-]?dot\s+eyes)\b[^.!?]{0,60}?\b(?:${EYE_GLEAM_WORDS})\b`
  + String.raw`|\b(?:${EYE_GLEAM_WORDS})\b[^.!?]{0,60}?\b(?:eyes?|gaze|stare|pupils?|irises?)\b`,
  'gi'
)

// 任一眼部强度/光效搭配命中（摘取与改写后校验共用同一口径）。
const hitsEyeIntensity = (s) => testWith(EYE_INTENSITY_RE, s)
  || testWith(EYE_STARE_RE, s)
  || testWith(EYE_GLEAM_RE, s)

// 情绪形容词（弱信号，单独出现也值得让 LLM 对齐一遍，但不作为硬校验禁词）：
// 注意 "startled tone / surprised tone" 是配音音色指令，改写必须原样保留。
const EMOTION_RE = /\b(?:startled?|surprised|astonish\w*|in a daze|dazed)\b/gi

// 极简脸声明标记搬到 shared.js：中文生成约束、英文出口闸、过期告警对账共用。

// ── 角色声明外观装载（单一事实源）─────────────────────────────────────
// 返回 [{ name, face }]：本镜出场角色的中文名与声明外观英文。
// 查不到 description_en 的角色不入列（外观未声明时本闸无从对齐，交给人工）。
// 2026-11-07 导出供 renderMediumGuard / 翻译档案注入复用，禁止复制第二份装载查询。
export function declaredFacesOf(shot = {}) {
  const episodeId = Number(shot.episode_id) || 0
  // shot.characters 是 JSON 字符串（shots.characters 列 DEFAULT '[]'）——
  // v2 首跑实证：按数组判空会让整闸静默跳过（条件不满足时静默失效）。
  let names = []
  try {
    const parsed = JSON.parse(String(shot.characters || '[]'))
    if (Array.isArray(parsed)) names = parsed.map(String)
  } catch {
    names = []
  }
  if (!episodeId || !names.length) return []
  let rows
  try {
    rows = query('SELECT name, description_en FROM characters WHERE episode_id = ?', [episodeId])
  } catch {
    return []
  }
  const byName = new Map(rows.map((r) => [String(r.name || ''), String(r.description_en || '').trim()]))
  return names
    .map((name) => ({ name, face: byName.get(name) || '' }))
    .filter((c) => c.face)
}

// 结构词合法性：某个面部零件词在本镜任一声明外观里出现过即合法
// （混合镜里正常角色可以拥有 pupils，不能一刀切）。
function structureWordIsDeclared(word, faces) {
  const stem = String(word).replace(/s$/, '')
  const re = new RegExp(`\\b${stem}s?\\b`, 'i')
  return faces.some((f) => re.test(f.face))
}

// ── 病句摘取 ───────────────────────────────────────────────────────────
// /g 正则的 .test() 有 lastIndex 状态：跨句子/跨字段复用会从上次命中的位置继续找，
// 同一文本第一次命中、第二次 miss（v2 调试实证，行为飘忽的根源）。统一走本助手清零。
const testWith = (re, s) => { re.lastIndex = 0; return re.test(s) }

function findOffendingFaceSentences(text, faces, { includeWeakEmotion = true } = {}) {
  return sentenceSpans(String(text || ''))
    .filter((sp) => {
      const s = text.slice(sp.start, sp.end)
      let invented = false
      for (const m of s.matchAll(FACIAL_STRUCTURE_RE)) {
        if (!structureWordIsDeclared(m[1], faces)) { invented = true; break }
      }
      return invented || hitsEyeIntensity(s) || (includeWeakEmotion && testWith(EMOTION_RE, s))
    })
    .map((sp) => ({ ...sp, sentence: text.slice(sp.start, sp.end).trim() }))
}

// 对账只核「硬冲突」：弱情绪词会触发一次改写，但改写后允许保留，不能用来判定告警过期。
export function findHardFaceSentences(text, faces) {
  return findOffendingFaceSentences(text, faces, { includeWeakEmotion: false })
}

// ── LLM 定向改写 ───────────────────────────────────────────────────────
const REWRITE_SYSTEM = [
  'You are an English prompt editor for AI video generation (MiniMax H3, cfg=1: anything written in the positive prompt is rendered literally, and negations ("no eyebrows", "without brows") are rendered as their opposite — so the wording must state positive facts only).',
  'Task: rewrite ONLY the given sentence(s) so that all eye / face wording stays consistent with each character\'s declared appearance (given below). The video model draws whatever facial structure the text names or implies: if the declared appearance has simple solid dot eyes, wording like "eyes snap open wide", "eyes widen", "wide-open eyes", "pupils", "eyelids" or "eyebrows" invents face parts the character does not have, and the model will render them.',
  'Hard rules:',
  '- Express the same beat with what the declared face CAN do (dot eyes becoming rounder, holding still, fixed in place) and through body / posture / pose freeze; keep the original timing and action content.',
  '- Solid dot eyes cannot emit or reflect light: delete any eye/face light wording ("gleam", "glisten", "glossy", "glint", "pinpoint glint", "shine/shiny", "sparkle", "luminous", "luminescence", "luminous intensity") and convert the emotion into body action (chin lift, chest forward, hands pressed together, steady facing).',
  '- Do not render emotional intensity through the eyes: remove "fixed stare", "eyes become rounder", "rounder eyes", "unwavering determination/devotion/gaze", "intense, unwavering ..."; express the same feeling with posture, facing direction and held pose.',
  '- The rewritten sentences MUST NOT contain any of these phrases: "eyes widen", "eyes wide open", "wide open eyes", "wide-eyed", "pupils", "irises", "eyeballs", "eyelids", "eyelashes", "eyebrows", "brows", and none of the eye-light or eye-intensity phrases listed above.',
  '- Do not add objects, actions or intensity absent from the original sentence; keep every posture, orientation, prop state and identity detail exactly as stated.',
  '- Gleam/glossy wording about non-face surfaces (floor, props, fabric) is out of scope and never appears in the sentences you are given; do not touch anything unrelated to the face/eyes.',
  '- Voice / timbre directions (e.g. "in a startled tone") are audio instructions, not face instructions — keep them verbatim.',
  '- No negations. Keep English, same register, similar length. Do not merge or drop sentences.',
  'Return STRICT JSON only: {"rewrites":[{"original":"<exact input sentence>","rewritten":"<consistent version>"}]} — one entry for EVERY input sentence, originals copied verbatim.',
].join('\n')

// 撇号归一化：LLM 复述 original 时常把 U+2019 写成 U+0027，逐字比对会整对丢弃。
const normApos = (s) => String(s).replace(/[\u2019\u02BC]/g, "'")

// 对单个字段执行一次定向改写：摘病句 → 一次 LLM → 配对校验 → 原位拼回。
// 返回 { ok, before, after, reason, residual }；ok=false 时 before/after 相同（调用方零差异）。
// residual：改写后仍残留的病句数（部分接受时 >0，调用方须透出）。
// debug=true 时打印 LLM 原始回复与逐对校验结果（诊断用，生产不传）。
async function rewriteField(fieldName, text, faces, debug = false) {
  const offending = findOffendingFaceSentences(text, faces)
  if (!offending.length) return { ok: false, before: text, after: text, reason: 'no-hit', residual: 0 }

  const user = [
    `Field: ${fieldName}.`,
    'Declared character appearances (the single source of truth for what each face contains):',
    ...faces.map((f) => `- ${f.name}: ${f.face}`),
    'Sentences to rewrite (copy each "original" verbatim into your reply):',
    ...offending.map((o, i) => `${i + 1}. ${o.sentence}`),
  ].join('\n')

  let raw = await chatCompletion(
    [
      { role: 'system', content: REWRITE_SYSTEM },
      { role: 'user', content: user },
    ],
    { temperature: 0.2, maxTokens: 1200, disableThinking: true }
  )
  let pairs = _parseRewrites(raw)
  if (debug) console.log('[faceFeatureGuard:debug] raw LLM:', String(raw).slice(0, 2000))
  if (!pairs) {
    // 第一次不可解析：带更强 JSON 约束重试 1 次（positivePhrasing 同款），仍失败才降级
    raw = await chatCompletion(
      [
        { role: 'system', content: REWRITE_SYSTEM + ' Output MUST be a single JSON object only, no prose, no markdown fences.' },
        { role: 'user', content: user },
      ],
      { temperature: 0.2, maxTokens: 1200, disableThinking: true }
    )
    pairs = _parseRewrites(raw)
    if (debug) console.log('[faceFeatureGuard:debug] retry raw LLM:', String(raw).slice(0, 2000))
  }
  if (!pairs) return { ok: false, before: text, after: text, reason: 'unparseable', residual: offending.length }

  const validateSentence = (candidate) => {
    if (!candidate || CJK_DIRTY_RE.test(candidate)) return false
    // 硬校验 1：不得含声明外观之外的面部零件词
    for (const m of candidate.matchAll(FACIAL_STRUCTURE_RE)) {
      if (!structureWordIsDeclared(m[1], faces)) return false
    }
    // 硬校验 2：极简脸镜内的眼神强度/凝视/光效搭配必须清除——除非声明外观本身
    // 能支撑睁闭眼结构（有 eyelids/pupils 描述的角色 wide open 合法）
    const canOpenWide = faces.some((f) => /\b(?:eyelids?|pupils?|irises?)\b/i.test(f.face))
    if (!canOpenWide && hitsEyeIntensity(candidate)) return false
    return true
  }

  // 配对校验：original 与某条病句撇号归一化后逐字一致；改写结果过硬校验才拼回。
  // 部分接受：改写成功的病句拼回、没改写成的保留原文——比整字段回滚（连坐丢弃
  // 已成功的改写）严格更优；残留数如实上报，由调用方告警透出。
  let after = text
  const used = new Set()
  for (const p of pairs) {
    const hit = offending.find((o) => normApos(o.sentence) === normApos(p.original.trim()) && !used.has(o.sentence))
    if (!hit) {
      if (debug) console.log('[faceFeatureGuard:debug] pair dropped (no match):', String(p.original).slice(0, 120))
      continue
    }
    if (!validateSentence(p.rewritten)) {
      if (debug) console.log('[faceFeatureGuard:debug] pair rejected (validation):', String(p.rewritten).slice(0, 200))
      continue
    }
    after = after.slice(0, hit.start) + p.rewritten + after.slice(hit.end)
    used.add(hit.sentence)
    // 拼回后跨度失效：按原文重新定位（positivePhrasing 同款）
    for (const o of offending) {
      if (used.has(o.sentence)) continue
      const idx = after.indexOf(o.sentence)
      if (idx >= 0) { o.start = idx; o.end = idx + o.sentence.length }
    }
  }
  const residual = offending.filter((o) => !used.has(o.sentence)).length
  if (after === text) return { ok: false, before: text, after: text, reason: 'no-valid-pair', residual }

  // 整字段关：CJK 残留 / 空 → 整体回滚（这类损伤是改写自身引入的，不是残留病句）
  if (CJK_DIRTY_RE.test(after) || !after.trim()) {
    return { ok: false, before: text, after: text, reason: 'gate-failed', residual: offending.length }
  }
  return { ok: true, before: text, after, reason: 'rewritten', residual }
}

/**
 * 面部结构一致性出口闸：就地检查并改写 obj 上指定字符串字段。
 * 默认扫 obj 上所有 *_en 字段；纯英文源存非 _en 列的场景（如 final_frame 双语混住列，
 * 纯英文时 final_frame_en 为空、不流经 *_en 路径）用 fields 显式点名。
 * 触发条件（数据驱动）：本镜至少一名出场角色声明了极简脸（圆点眼），否则整闸
 * 静默跳过——正常五官角色的眼神/情绪措辞是合法表演，不适用本闸。
 * @returns {Promise<Array<{field, ok, reason, residual?}>>} 仅返回发生命中的字段报告。
 * 任何异常都在函数内消化——本闸故障不得影响英文同步主流程。
 */
export async function enforceFaceFeatureConsistency(obj = {}, { shot = {}, fields = null } = {}) {
  const report = []
  try {
    const faces = declaredFacesOf(shot)
    if (!faces.length) return report
    if (!faces.some((f) => isMinimalFaceDescription(f.face))) return report

    const keys = Array.isArray(fields) && fields.length
      ? fields.filter((k) => typeof obj[k] === 'string' && obj[k].trim())
      : Object.keys(obj).filter((k) => k.endsWith('_en') && typeof obj[k] === 'string' && obj[k].trim())
    for (const field of keys) {
      const r = await rewriteField(field, obj[field], faces)
      if (r.ok) obj[field] = r.after
      if (r.reason !== 'no-hit') report.push({ field, ok: r.ok, reason: r.reason, ...(r.residual ? { residual: r.residual } : {}) })
    }
  } catch (e) {
    console.warn('[faceFeatureGuard] 出口闸异常（保留原文）:', e.message)
  }
  return report
}

// 诊断导出（先例：positivePhrasing._parseRewrites）：给 generated/ 下的验证脚本
// 复现单字段改写用，生产链路不消费。
export { findOffendingFaceSentences as _findOffendingFaceSentences, findHardFaceSentences as _findHardFaceSentences, rewriteField as _rewriteField }
