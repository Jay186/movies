import path from 'node:path'
import { createHash } from 'node:crypto'
import { UPLOADS_URL_SLASH, UPLOADS_PREFIX_RE, uploadsDir } from '../paths.js'
import fs from 'node:fs'
import { isIP } from 'node:net'
import { lookup } from 'node:dns/promises'
import { query } from '../db.js'
import { config } from '../config.js'
import { uploadRefGlobalSql } from './assetTypes.js'
import { parseSemanticArray } from './shotSemantics.js'
import { timingPlanContent } from '../../shared/storyboardTiming.js'
import { locationRefsForShot } from '../../shared/storyboardState.js'

export function allowHosts() {
  return config.security?.downloadAllowHosts || []
}

// 资产名归一化键：全项目「是不是同一个资产/角色」的统一判定口径
//（剥离空白与常见中英文句读标点 + 小写）。diff 预检 / keep 回填 / 落库绑定 /
// 孤儿图检测 / 主档按名查找共用本函数，避免名字只差标点/空白/大小写时
// 被误判为「删旧建新」（旧图悬空丢图）或查不到主档而新建重复角色。
export function assetNameKey(s) {
  return String(s || '').replace(/[\s，。！？、,.\s]/g, '').toLowerCase()
}

export function bareUrl(u) {
  return String(u || '').split('?')[0].trim()
}

export function clean(s) {
  return String(s || '')
    .replace(/@/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

export function cleanDesc(s) {
  return clean(s).replace(/[。.]+$/, '')
}

// 平涂/无毛发媒介声明：创作提示词与英文出口闸共用同一判据，避免两侧触发口径漂移。
export const FLAT_MEDIUM_RE = /\b(?:flat[\s-]*\d?d\b|furless|without\s+fluff|sticker(?:[\s-]?texture)?|cel[\s-]*shad\w*|matte\s+(?:finish|surface|shading))|平涂|贴纸|无绒毛|光滑无毛/i

// 中文标点 → 英文标点（2026-09-27）：world_state 的中文源用「：」分隔主体、「·」分隔字段，
// 分镜 LLM 产出英文副本时容易把这些标点原样带进英文句（实测 1-2/1-3 compiled_prompt 里
// 出现 "Character A：center frame·paused·head raised" 与 "Character B：frame left·standing
// at the cliff edge·面向into scene depth"）——这对英文 prompt 是非法标点，模型理解全凭运气。
// 此处做「标点归一」而非「字符删除」：「·」是字段分隔符，直接删会把 "frame centerpaused"
// 粘成一个词，故按位置语义分别处理。
//   「：」→ 逗号（"X：A·B" → "X, A, B" 的自然断句）
//   「·」→ 逗号（字段分隔，保留断句语义）
// 其余全角标点统一降级为半角等价物。
const UNICODE_PUNCT_MAP = [
  [/[：]/g, ', '],
  [/[·・]/g, ', '],
  [/[，、]/g, ', '],
  [/[。；]/g, '; '],
  [/[！]/g, '! '],
  [/[？]/g, '? '],
  [/[（]/g, ' ('],
  [/[）]/g, ') '],
  [/[「『]/g, ' "'],
  [/[」』]/g, '" '],
  [/[～]/g, '~'],
]

export function normalizeCjkPunct(s) {
  let out = String(s || '')
  for (const [re, rep] of UNICODE_PUNCT_MAP) out = out.replace(re, rep)
  return out
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/,\s*,/g, ',')
    .trim()
}

export function lowerFirst(s) {
  return s ? s.charAt(0).toLowerCase() + s.slice(1) : ''
}

// MiniMax H3 Ref2VA 官方 ref-en.txt §5.2 L231 / §5.3 L246：重要主体必须在 detailed_description
// 的首次出现处打 <Subject N> 标签（"at their first appearance"；标签全篇含义一致见 L35）。
// 只处理 <d>...</d> 之外的文本——官方 §7 范例（L330-332）台词 <d> 内保持自然语言不打标签。
// 匹配规则：名字首字母可能因句首大写/lowerFirst 变形，故同时匹配原样与首字母大小写翻转
// 两个变体；前后必须是非字母边界（防 "Ann" 命中 "Anna"）；长名优先（防 "Lin" 抢 "Lin Xiao"）。
// 每次调用内每个主体只标首次出现。
//
// 保护句（2026-09-26 修复）：首尾状态句是 0.00s 与末帧的构图硬约束，句式固定为
// "The opening frame at 0.00s must show exactly:${...}" / "By the final frame, ... must be exactly:${...}"，
// 其内容是「谁在画面哪个位置、什么姿态」的直陈事实。若在此处打 <Subject N> 标签，
// 名字会被替换成裸标签（"<Subject 1> begins seated at frame left"），姿态与位置信息与主体名的
// 绑定被切断；同时因为「每主体只标首次」名额已被这些前置句消耗，后文真正需要标签的
// 主体描述句反而标不上。故这两处区间整体跳过，标签顺延到其后的自然叙事句。
const PROTECTED_CLAUSES = [
  /The opening frame at 0\.00s must show exactly:[^.]*\./g,
  /By the final frame, the blocking and object state must be exactly:[^.]*\./g,
  // 2026-11-05：末帧状态句收敛为 finalFrame 一处（compileShot 不再另发 worldStateEnd 句），
  // 若不打保护，<Subject N> 会把这里的角色名换成裸标签，末帧的位置与姿态就与主体名脱钩——
  // 与上面两条同因，故一并保护。
  /The shot ends on this final frame:[^.]*\./g,
]

export function tagSubjectFirstMentions(text, subjectRefs) {
  const src = String(text || '')
  if (!src || !Array.isArray(subjectRefs) || !subjectRefs.length) return src
  const refs = [...subjectRefs]
    .map((r) => ({ index: Number(r.index) || 0, name: String(r.name || '').trim() }))
    .filter((r) => r.index > 0 && r.name)
    .sort((a, b) => b.name.length - a.name.length)
  if (!refs.length) return src
  const claimed = new Set()
  const tagChunk = (chunk) => {
    let s = chunk
    for (const r of refs) {
      if (claimed.has(r.index)) continue
      const hit = findNameOccurrence(s, r.name)
      if (!hit) continue
      s = s.slice(0, hit.start) + `<Subject ${r.index}>` + s.slice(hit.end)
      claimed.add(r.index)
    }
    return s
  }
  // 先把受保护区间切出来原样保留，只对区间外的文本做打标
  const guards = []
  for (const re of PROTECTED_CLAUSES) {
    let gm
    while ((gm = re.exec(src))) guards.push({ start: gm.index, end: gm.index + gm[0].length })
  }
  guards.sort((a, b) => a.start - b.start)
  const D_RE = /<d>[\s\S]*?<\/d>/g
  const out = []
  let last = 0
  let m
  // 逐段推进：受保护区间与 <d> 台词区间都原样透传，其余文本走打标
  const flush = (end) => {
    if (end <= last) return
    let segStart = last
    while (segStart < end) {
      const guard = guards.find((g) => g.start >= segStart && g.start < end)
      if (!guard) { out.push(tagChunk(src.slice(segStart, end))); break }
      if (guard.start > segStart) out.push(tagChunk(src.slice(segStart, guard.start)))
      out.push(src.slice(guard.start, Math.min(guard.end, end)))
      segStart = Math.min(guard.end, end)
    }
  }
  while ((m = D_RE.exec(src))) {
    flush(m.index)
    out.push(m[0])
    last = m.index + m[0].length
  }
  flush(src.length)
  return out.join('')
}

function findNameOccurrence(s, name) {
  const head = name.charAt(0)
  const flipped = (head === head.toUpperCase() ? head.toLowerCase() : head.toUpperCase()) + name.slice(1)
  const variants = flipped === name ? [name] : [name, flipped]
  // 各变体分别找最早合法命中，再取 start 最小者：同一段里可能同时存在
  // "Lin Xiao"（句中大写）与 "lin Xiao"（lowerFirst 句首变形），首现必须按位置而非变体顺序定。
  let best = null
  for (const v of variants) {
    let from = 0
    while (true) {
      const i = s.indexOf(v, from)
      if (i < 0) break
      const before = i === 0 ? '' : s.charAt(i - 1)
      const after = s.charAt(i + v.length)
      if (!/[A-Za-z]/.test(before) && !/[A-Za-z]/.test(after)) {
        if (!best || i < best.start) best = { start: i, end: i + v.length }
        break
      }
      from = i + 1
    }
  }
  return best
}

// 去重：出片层句式是 `[Shot N] A <shotSize>`，后面接 `, <visualDesc>`。
// LLM 扩写的 description_en 常以景别词开头（如 "medium shot captures..."），
// 会拼成 "A medium shot, medium shot captures..." 的重复。此处剥掉描述开头的景别词，
// 并同时吃掉紧随的标点，避免拼出 ", captures..." 这种逗号悬空。
//
// 守卫：若景别词后紧跟 shot/frame/view/angle 等名词（说明它是在作定语，如 "the close-up shot is reviewed"），
// 视为普通描述而非景别声明，不剥——避免误伤正文。
// 去重：出片层句式是 `[Shot N] A <shotSize>`，后面接 `, <visualDesc>`。
// LLM 扩写的 description_en 常以景别词开头（如 "medium shot captures..."），
// 会拼成 "A medium shot, medium shot captures..." 的重复。此处剥掉描述开头的景别词，
// 并同时吃掉紧随的标点，避免拼出 ", captures..." 这种逗号悬空。
//
// 只在「景别词 = 一个完整的名词短语（后面紧跟动词/逗号/介词）」时才剥；
// 若景别词后面还跟着名词（作定语，如 "the close-up shot is reviewed" / "wide shot frames" 里的 frames 是动词则照剥），
// 交给下方的动词白名单判断——命中动词才剥，否则保留，避免误伤正文。
const SHOT_SIZE_HEAD_RE = /^(?:a|an|the)?\s*(?:extreme\s+close-?up|medium\s+close-?up|close-?up|medium-?wide(?:\s+shot)?|extreme\s+wide(?:\s+shot)?|wide\s+shot|medium\s+shot|long\s+shot|establishing\s+shot|full\s+shot)\b/i
// 景别词后紧跟这些词，说明它在句中作主语的谓语（是陈述景别本身，可剥）
const SHOT_SIZE_FOLLOW_VERB_RE = /^\s*[\s,，:：\-—]*(?:captures?|capturing|frames?|framing|shows?|showing|establishes?|establishing|follows?|following|depicts?|depicting|reveals?|revealing|holds?|holding|renders?|opening|opens?|begins?|starts?|closes?|ends?|cuts?|fades?|pans?|tracks?|pushes?|pulls?|zooms?|tilts?|arcs?|is|are|was|were)\b/i
export function stripLeadingShotSize(desc) {
  const v = String(desc || '').trim()
  if (!v) return v
  const head = SHOT_SIZE_HEAD_RE.exec(v)
  if (!head) return v
  const rest = v.slice(head[0].length)
  // 情形一：景别词后直接跟标点（"medium shot, the woman..." / "close-up: her eyes..."）→ 剥
  // 情形二：景别词后无标点但紧跟谓语动词（"wide shot frames the riverbank"）→ 剥
  // 其余（"the close-up shot is reviewed" 中景别词作定语）→ 保留
  const afterPunct = /^[\s]*[,，:：\-—]/.test(rest)
  const stripped = rest.replace(/^[\s,，:：\-—]+/, '').trim()
  if (afterPunct) return stripped || v
  if (SHOT_SIZE_FOLLOW_VERB_RE.test(rest)) return stripped || v
  return v
}

export const CJK_DIRTY_RE = /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af\u3000-\u303f\ufe30-\ufe4f\ufe10-\ufe19\u2e80-\u2eff\u2f00-\u2fdf\u31c0-\u31ef\uff00-\uffef]/

// 极简脸声明（中文生成约束、英文出口闸、过期告警对账共用同一事实判据）。
// 判定数据来自角色外观描述；具体角色名不进代码。
export const MINIMAL_FACE_RE = /\b(?:dot eyes|bead eyes)\b|圆点眼|点状眼/i
export const isMinimalFaceDescription = (text) => MINIMAL_FACE_RE.test(String(text || ''))

// 景别强度序（越紧越大）：用于判定「描述里的景别词是否比 shot_type 更极端」。
// 根因（2026-09-27 实拍事故 1-3）：shot_type=特写 → shotSize="A close-up"，
// 而同一条 prompt 的 visualDesc 被 LLM 扩写成 "extreme close-up focuses on ... hands"，
// 拼出 "A close-up, extreme close-up focuses on ..." —— 两个景别词叠加且后者更极端，
// 尺度自相矛盾；同一 prompt 的 final_frame 又要求拍脸（facing forward, expression tense）。
// 模型被同时要求"极端特写拍手"与"中近景拍脸"，只能把五官挤变形。
// 解法：景别是分镜阶段的权威决策（shot_type 字段），描述里的景别词只应作修辞；
// 当描述里的景别比 shot_type 更极端时，按 shot_type 的档位把它降回同档或剔除——
// 让整条 prompt 的尺度只有一个权威来源，而不是靠事后校验去发现冲突。
const SHOT_SIZE_RANK = {
  'extreme wide': 0, 'extreme long': 0, 'long shot': 1, 'wide shot': 2,
  'medium-wide': 4, 'medium wide': 4, 'medium shot': 5, 'medium close-up': 7, 'medium close up': 7,
  'close-up': 8, 'close up': 8, 'extreme close-up': 9, 'extreme close up': 9,
}
const SHOT_SIZE_TOKEN_RE = /(extreme\s+close-?\s?up|medium\s+close-?\s?up|close-?\s?up|medium-?wide(?:\s+shot)?|extreme\s+wide(?:\s+shot)?|wide\s+shot|medium\s+shot|long\s+shot|establishing\s+shot|full\s+shot)/gi
function rankOfToken(token) {
  const k = String(token || '').toLowerCase().replace(/\s+/g, ' ').trim()
  return SHOT_SIZE_RANK[k]
}
// 把描述里「比基准景别更极端」的景别词降回基准档（更紧的改写成基准的写法），
// 基准档之上的（更松的）保持原样——描述比 shot_type 更松是合法的叙事铺垫，不算冲突。
// 占位角色名归一（2026-09-27）：分镜阶段产出的 world_state_*_en 由 LLM 自由书写，
// 实测出现「Character A / Character B」这类自造占位名（全库 6/19 镜），而资产库真实英文名是
// 资产表登记的英文名。后果：首帧/末帧硬约束里的主体名与 subject_definitions
// 的参考图标签对不上，模型当成两个不同角色处理——主体漂移与人物变形的直接来源之一。
// 修法是确定性归一，不是校验：中文 world_state 里的 @主体名 是权威，按出现顺序
// 把占位名逐一对位换成本镜真实角色的英文标签；对不上（主体少于占位）就不换，绝不瞎猜。
const PLACEHOLDER_SUBJECT_RE = /\bCharacter\s+[A-Z]\b/g
const ZH_SUBJECT_RE = /@?([^@：:·\n]{1,40}?)\s*[：:]/g
export function resolvePlaceholderSubjectNames(en, zh, zhToEn) {
  const src = String(en || '').trim()
  const zhSrc = String(zh || '').trim()
  if (!src || !zhSrc) return src
  const placeholders = [...new Set(src.match(PLACEHOLDER_SUBJECT_RE) || [])]
  if (!placeholders.length) return src
  const subjects = []
  for (const m of zhSrc.matchAll(ZH_SUBJECT_RE)) {
    const name = String(m[1] || '').trim()
    if (name) subjects.push(name)
  }
  if (!subjects.length) return src
  const enNames = subjects
    .map((n) => (typeof zhToEn === 'function' ? zhToEn(n) : n))
    .filter(Boolean)
  // 占位按字母序（A→第1个主体、B→第2个）与中文主体对位
  const ordered = [...placeholders].sort((a, b) => a.localeCompare(b))
  if (ordered.length > enNames.length) return src
  let out = src
  ordered.forEach((ph, i) => {
    out = out.split(ph).join(enNames[i])
  })
  return out.trim().replace(/\s{2,}/g, ' ')
}

export function reconcileShotSizeScale(desc, baseShotSizeEn) {
  const base = rankOfToken(baseShotSizeEn)
  if (base == null) return String(desc || '')
  return String(desc || '').replace(SHOT_SIZE_TOKEN_RE, (m) => {
    const r = rankOfToken(m)
    if (r == null || r <= base) return m
    return baseShotSizeEn
  })
}

// 官方 ref-en：正文全英文，仅 <d> 内对白/歌词与画面可见文字保留原语言。
// 判「中文残留」与清洗残留时先剥 <d>…</d> 块，否则合规的 <d>[Chinese] …</d> 会被误判/误删（2026-12-22）。
const DIALOGUE_BLOCK_RE = /<d>[\s\S]*?<\/d>/gi
const VISIBLE_TEXT_QUOTE_RE = /"[^"\n]+"/g

// 官方 base-en §4.5：实物表面画内文字用英文半角双引号包住原语言原文，属于合规原文而非漏翻中文。
export function stripQuotedVisibleText(text = '') {
  return String(text || '').replace(VISIBLE_TEXT_QUOTE_RE, '')
}

// 对 <d> 台词块与 "..." 画内文字块以外的文本执行 fn，块内原文（含中文/标点）原样保留。
export function protectQuotedSpans(text = '', fn) {
  const s = String(text || '')
  const spans = []
  const re = /(?:<d>[\s\S]*?<\/d>|"[^"\n]+")/gi
  const masked = s.replace(re, (m) => {
    spans.push(m)
    return `\u0000${spans.length - 1}\u0000`
  })
  const out = fn(masked)
  return out.replace(/\u0000(\d+)\u0000/g, (_, i) => spans[Number(i)] ?? '')
}

export function stripDialogueBlocks(text = '') {
  return String(text || '').replace(DIALOGUE_BLOCK_RE, '')
}
export function hasCjkOutsideDialogue(text = '') {
  return CJK_DIRTY_RE.test(stripQuotedVisibleText(stripDialogueBlocks(text)))
}

export function pickEnglish(s) {
  const v = clean(s)
  return v && !hasCjkOutsideDialogue(v) ? v : ''
}

const RESIDUAL_CJK_RE = new RegExp(CJK_DIRTY_RE.source + '+', 'g')

const cleanCjkChunk = (chunk) => String(chunk || '')
  .replace(RESIDUAL_CJK_RE, ' ')
  .replace(/\s{2,}/g, ' ')
  .replace(/\s+([,.;:!?])/g, '$1')
  .trim()

export function stripResidualCjk(s) {
  const v = clean(s)
  if (!v) return ''
  if (!/<d>/i.test(v) && !v.includes('"')) return cleanCjkChunk(v)
  // <d>…</d> 台词与 "..." 画内文字块原样保留，块外照旧清洗。
  const re = /(?:<d>[\s\S]*?<\/d>|"[^"\n]+")/gi
  const parts = []
  let last = 0
  let m
  while ((m = re.exec(v)) !== null) {
    const before = cleanCjkChunk(v.slice(last, m.index))
    if (before) parts.push(before)
    parts.push(m[0])
    last = m.index + m[0].length
  }
  const tail = cleanCjkChunk(v.slice(last))
  if (tail) parts.push(tail)
  return parts.join(' ').replace(/\s{2,}/g, ' ').trim()
}

const ASCII_LETTER_RE = /[A-Za-z]/

export function pickInjectableEnglish(s) {
  const v = stripResidualCjk(s)
  return v && ASCII_LETTER_RE.test(v) ? v : ''
}

export function resolveAssetName(nameEn, nameCn) {
  return pickEnglish(nameEn) || stripResidualCjk(nameEn) || pickEnglish(nameCn)
}

/**
 * 按剧集资产名映射把英文里的中文资产名换成英文（长名优先整体替换，
 * 避免「红色果酱」先被「果酱」吃掉）。翻译期删残前与落库清洗共用同一份实现，
 * 保证两处口径一致——口径分叉会出现"翻译期换过的名字落库期又按另一套顺序换一遍"。
 * @returns {{ text: string, replaced: string[] }}
 */
export function applyAssetNameMap(text, nameMap) {
  const src = String(text || '')
  const replaced = []
  if (!src || !(nameMap instanceof Map) || !nameMap.size) return { text: src, replaced }
  const entries = [...nameMap.entries()].sort((a, b) => b[0].length - a[0].length)
  // "..." 画内文字按官方 §4.5 保留原文，不做资产名替换（<d> 内保持既有映射行为不变）。
  let out = src
  const quoteSpans = []
  out = out.replace(VISIBLE_TEXT_QUOTE_RE, (m) => {
    quoteSpans.push(m)
    return `\u0000Q${quoteSpans.length - 1}\u0000`
  })
  for (const [zh, en] of entries) {
    if (out.includes(zh)) { replaced.push(zh); out = out.split(zh).join(en) }
  }
  out = out.replace(/\u0000Q(\d+)\u0000/g, (_, i) => quoteSpans[Number(i)] ?? '')
  return { text: out, replaced }
}

// ── 专名重复折叠（2026-11-05，ep47 实证）────────────────────────────────
// 资产清单以「中文名 / 英文名」呈现（doubao buildAssetListPrompt 的 `label = name / nameEn`），
// LLM 在英文字段里常产出「音译 + 括号规范名」双写——实测 `Yi Er (Yi Er)`、`Bu Bu (Bubu)`
// 直落 goal_en / world_state_in_en。括号内与括号前词干的某个尾部序列归一相等
// （assetNameKey：去空白/标点+小写——拼音音译与规范名只差空格/大小写）时折叠为规范名。
// 只碰纯 ASCII 词干的成对圆括号：中文、数字标记 (S1)/<Picture N>、正常英文附注
// （"the panda (a white dumpling)"）归一不等，原样保留。
export function foldDuplicateEnNames(text) {
  let out = String(text || '')
  // 最多三轮收敛：处理同一句里连续多组重复（"A (A) meets B (B)" 一轮即可，留余量防嵌套）。
  for (let round = 0; round < 3; round++) {
    const next = out.replace(
      /([A-Za-z][A-Za-z'-]*(?:\s+[A-Za-z][A-Za-z'-]*)*)\s*\(([A-Za-z][A-Za-z'-]*(?:\s+[A-Za-z][A-Za-z'-]*)*)\)/g,
      (full, x, y) => {
        // 括号前词干可能贪婪多吃前文动词（"summon Bu Bu (Bubu)" 的 x 吃到 summon）：
        // 对 x 的每个尾部词序列与括号内 y 归一比较，任一相等即把该尾部折叠为 y。
        const words = String(x).split(/\s+/)
        for (let n = 1; n <= words.length; n++) {
          if (assetNameKey(words.slice(-n).join(' ')) === assetNameKey(y)) {
            const head = words.slice(0, -n).join(' ')
            return head ? `${head} ${y}` : y
          }
        }
        return full
      },
    )
    if (next === out) break
    out = next
  }
  return out
}

// ── 中文括号注脚清理（2026-11-05，ep47 镜1-2 实证）────────────────────────
// LLM 在英文字段里给专名加中文注脚：`Yi Er (一二) stands …`、`Bubu (布布) nods …`。
// foldDuplicateEnNames 只折叠「英文 (英文)」双写（两侧都过 ASCII 词干正则），
// 括号内是中文时整组原样留存——final_frame 硬约束是纯 ASCII 英文，这属于确定性违规。
// 平台口径：final_frame 不得含任何中文，故凡是「括号内含 CJK」的注脚一律删除
// （括号内是正常英文附注如 (off-screen)、(a white dumpling) 不碰）。
// 只处理长度 ≤24 的短括号组：长括号里出现中文说明不是名字注脚而是真中文句子，
// 交给 stripResidualCjk/翻译流程处理，避免这里把整句删成残句。
export function stripCjkParentheticals(text) {
  let out = String(text || '')
  for (let round = 0; round < 3; round++) {
    const next = out
      // 只剥「英文名 + (中文注脚)」形态（括号前紧邻/隔一个空格是 ASCII 字母，如 Yi Er (一二)、Bubu（布布））。
      // 原先见「含中文括号」就剥，对中文 final_frame 会把合法姿态括注（如「甲站在门口（双手持剑）」）误删成
      // 「甲站在门口」。中文主体后的括号内容属创作正文，不属英文注脚。
      // 前导保留原字母并补空格而非空串：全角括号紧贴单词时不会粘成 `Bubustands`，空格由下方折叠收干净。
      .replace(/([A-Za-z])[ \t]*[（(]\s*([^()（）]{1,24}?)\s*[)）]/g, (full, letter, inner) => (/[\u3400-\u9fff]/.test(inner) ? `${letter} ` : full))
      // 删掉注脚后留下的双空格、以及标点前的悬空空格（"Yi Er  stands" / " , "）
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/\s+([,.;:!?])/g, '$1')
      .replace(/\(\s*\)/g, '')
    if (next === out) break
    out = next
  }
  return out.trim()
}

// ── 删残疤痕检测（2026-10-19 ep32 2-4 实证）────────────────────────────
// stripResidualCjk 只删不补：中文被换成空格后，原先挂在它上面的属格 's、介词 of/in
// 就成了悬空结构——句子仍"看着像英文"（有主谓、有标点、长度正常），所以长度校验、
// CJK 校验、词数校验全部放行，破损就这样静静落库并原样进 H3 提示词。
// 实测病例（shot 1519 的 description_en，全部来自同一次删残）：
//   @一二's round face      → 's round face          （属主整段消失，'s 悬空）
//   a dollop of 红色果酱     → a dollop of            （介词悬空）
//   the surface of 吐司      → the surface of is visible（介词后直接接谓语）
//   the faint outline of 一二 → the faint outline of. （末尾 \s+([,.;:!?]) 把 of . 压成 of.）
// 四类疤痕各自独立判据，互不覆盖；返回疤痕类型数组，空数组=无疤痕。
// 合法英文的排除项已内建：`<Subject 1>'s` 前导为 `>`（不算悬空）、`in between` 是合法搭配。
// 前导字符排除三类合法情况：\w（Yi Er's）、`>`（<Subject 1>'s）、CJK（大白熊's）。
// 最后一项是回归实测出来的：库内大量译文残留中文角色名（大白熊's / 一二's），
// 那是"中文残留"问题（CJK_DIRTY_RE + nameMap 那一码负责），不是删残疤痕，不能混算。
const SCAR_ORPHAN_POSSESSIVE_RE = /(^|[^\w<>一-鿿])'s\b/
// 后三类只盯 `of`，不碰 in/from/at/to/with/by——全库回归实测的语言学分界：
// in/from/at 可作副词，句末介词（preposition stranding）是合法英文，
// 「where rock came from.」「fog creeps in.」「streams in from the right」全库共 14 处，
// 照单全收会让误报率飙到 2.9% 且绝大多数是合法句。而 `of` 后面**必须**接名词，
// 悬空即病句——所以 `of.` / `of is` / `of between` 才是真疤，与这几条误报天然分离。
const SCAR_PREP_TRAILING_RE = /\bof\s*[.,;:]/
const SCAR_PREP_BE_RE = /\bof\s+(?:is|are|was|were|has|have|had|be|been|being)\b/i
const SCAR_PREP_PREP_RE = /\bof\s+(?:at|in|on|with|from|to|for|by|between|among|through)\b/i

/**
 * 扫描英文里"被剥掉中文后留下的语法窟窿"。
 * @param {string} en 待检英文（通常是删残后的译文）
 * @returns {string[]} 疤痕类型：orphan-possessive / prep-trailing / prep-be / prep-prep
 */
export function detectRescueScars(en) {
  const s = String(en || '')
  if (!s.trim()) return []
  const scars = []
  if (SCAR_ORPHAN_POSSESSIVE_RE.test(s)) scars.push('orphan-possessive')
  if (SCAR_PREP_TRAILING_RE.test(s)) scars.push('prep-trailing')
  if (SCAR_PREP_BE_RE.test(s)) scars.push('prep-be')
  if (SCAR_PREP_PREP_RE.test(s)) scars.push('prep-prep')
  return scars
}

export function resolveDesc(descEn, descCn) {
  return lowerFirst(cleanDesc(pickEnglish(descEn) || pickEnglish(descCn)))
}

// —— 出片提示词的「身份识别特征」压缩（官方 ref2va subject_definitions 口径）——
// 依据（MiniMax 官方《Full-Reference Mode Rewrite Output Format Guide》，即 ref-en.txt）：
//   L37：subject_definitions 每条只需写「the main features to follow」（要跟随的主要特征），
//        而非复述完整外观；官方示例 L51 / L312-315 每条 130-165 字符。
//   L68：「If an image is used only to define a character, scene, costume, or style, do not
//        create a standalone picture entry. Instead, cite the image source inside the
//        corresponding <Subject N> definition.」
//        —— 即：定义用图的外观由图片本身承载，文字只给锚点与少量特征，
//           项目里 9 张图走 RunningHub 独立 image0~image8 节点，本就不占 ≤7000 字符预算。
// 背景：项目 description_en 是**生图**用的完整外观（实测 478-660 字符），出片原样复述后
// 4 refs 即吃掉 3029 字符、5 refs 约 3947，把官方 §5.2 要求的 detailed_description
//（生成任务 350-500 英文词 ≈2200-3100 字符）挤到 1476，是撑爆官方 ≤7000 的真正成因。
// 选取规则（确定性，无随机、无 LLM）：
//   P0 首句：品类/体型/物种/性别——资产按 asset-rules 的固定要素顺序撰写，身份核心在前。
//   P1 服装/配饰句：串件（围巾/帽子跨角色漂移）是实测第一大漂移源，必须存活。
//   其余按原文顺序补足（原文顺序即要素重要度顺序），放不下则按子句边界截断。
//   硬约束：**只允许出现完整句或完整子句**。可选填充句凑不出完整子句时整句让位，绝不产出
//   半截英文——实测词边界退路会给出「Large rounded head with two small round ears set.」
//   「The slope runs.」「an old tree.」「stacked forest canopy spreading.」这类残缺句，
//   在 subject_definitions 的指令句流里会被当成未完成的指令读。按官方 L68「外观由参考图
//   承载」+ L37「只写 main features」，少一条完整特征优于给半句残句。
//   cap 取值须保证「身份特征句」（服装句、体色句等）存活——两只以上同形态角色时，
//   单边丢体色会加剧混淆。实测标定见 config.video.h3SubjectFeaturesCap 注释。
// 词表里刻意不含 crown/cap 等「头顶/盖子」多义词：实测某角色外观描述中 "the sides of the crown"
// 会被 crown 误命中，把体色句挤掉。声明"没有穿戴"的句子（No clothing and no accessories.）
// 同样是身份锚，必须一并纳入。
const GARMENT_RE = /\b(wears?|wearing|dressed|clad|scarf|scarves|cloak|cape|hood|hat|helm(?:et)?|armou?r|garment|clothing|accessories|attire|outfit|costume|collar|belt|boots?|gloves?|glasses|necklace|earrings?|bracelet|satchel|bag|sash|ribbon|coat|jacket|dress|shirt|tunic|apron|armband|bandana|mask|kimono|robe|suit|uniform)\b/i
// 面部特征子句（2026-10-26 实证：七仔单句外观被前缀截断后 "small round eyeballs"
// 整句丢失，出片只剩禁止句 "Never anthropomorphic facial features" 无正向锚定，
// Shot 1 正脸被画成拟人化大眼——禁止性约束替代不了"眼睛长什么样"的正向描述）。
// 与服装句同级列为 P1：体色区分角色、五官区分同形态角色的脸，挤预算时不得牺牲。
// FACE_CAP 限制预留额度：五官句过长时只取眼睛所在的完整子句前缀（鼻/嘴可让位，
// 眼睛是表情与"拟人/写实"分界的最大漂移源），避免面部句反挤体色句。
const FACE_RE = /\b(eyeballs?|eyes?|pupils?|irises|nose|nostrils?|muzzle|mouth|lips?|tongue|teeth|fangs?|whiskers?)\b/i
// 眼睛"形态"已保住的判据要严于 FACE_RE："eye patches light brown"（眼圈体色）会
// 命中宽泛的 eyes? 但不是眼睛形态描述——七仔实证它拦住了真正的 eyeballs 子句补位。
const EYE_SHAPE_RE = /\b(eyeballs?|pupils?|irises|bead eyes|dot eyes|round eyes|small eyes)\b|\beyes\b/i
const FACE_CAP = 140
// 渲染媒介子句（2026-11-07 一二/布布实证）：描述结尾的 "...a smooth, furless surface."
// 是平涂/无毛发的正向锁定句，被 500 字上限按逗号分片截断后只剩 "...a smooth."，
// furless surface 丢失——出片 subject 定义带着残句，模型收不到「光滑无毛」锚点。
// 与服装句/眼睛句同级预留额度。触发完全数据驱动：描述里写了哪种媒介就保哪种，
// 写实角色（无此类措辞）本正则不命中、行为不变。
const MEDIUM_RE = /\b(?:flat[\s-]*\d?d\b|furless|without\s+fluff|sticker(?:[\s-]?texture)?|cel[\s-]*shad\w*|smooth\s+surface|matte\s+(?:finish|surface|shading))\b/i
// 媒介锚点是否「真正保住」的判据严于 MEDIUM_RE：前缀里有 "flat 2D cartoon style with
// clean thin outlines and a smooth" 时 MEDIUM_RE 已命中，但中心词 surface/furless 在
// 被切掉的后续分片里——必须保到表面材质短语本身才算数。
// non-fuzzy（2026-11-08）：一二/布布的现行声明措辞是 "a smooth, non-fuzzy surface"，
// "smooth, non-fuzzy surface" 不命中 smooth\s+surface（中间隔着 ", non-fuzzy"），
// 漏收会让锚点判据误判未保住 → 截断路径把声明尾句切掉。
const MEDIUM_ANCHOR_RE = /\b(?:furless|without\s+fluff|non[\s-]?fuzz\w*|smooth\s+surface|sticker(?:[\s-]?texture)?|cel[\s-]*shad\w*|matte\s+(?:finish|surface|shading))\b/i
const MEDIUM_CAP = 200
const MIN_CLAUSE_CHARS = 24
// 逗号并列名词被拦腰切断的残片形态："a smooth, furless surface" 按逗号取到 "a smooth"
// （冠词 + 单个修饰词收尾，中心词在后续分片）。这种分片单独保留就是残缺名词短语，
// 出片指令流会把它读成未完成描述。只在「源文其后还有分片」时拒收（宁少不残）。
const DANGLING_MODIFIER_RE = /\b(?:a|an)\s+[a-z][a-z-]*$/i
// 词边界退路会留下半截尾巴（"runs up to the" / "fur with no"），收尾时反复剥掉这些悬空词
const DANGLING_TAIL_RE = /\s+(?:a|an|the|and|or|but|of|to|with|in|on|at|for|from|by|into|over|under|through|across|against|towards?|beneath|beside|behind|near|onto|upon|its|his|her|their|this|that|these|those|which|than|as|no|very|extremely|quite|slightly|faintly|softly|heavily|more|most|less|up|out|off|away|down)$/i

// 子句前缀：按 , ; 边界累加到 max 以内，返回完整子句拼成的前缀；凑不出任何完整子句则返回空串
function clausePrefix(s, max) {
  const v = String(s || '')
  if (v.length <= max) return v
  const clauses = v.split(/(?<=[;,])\s+/)
  let out = ''
  for (let i = 0; i < clauses.length; i++) {
    const c = clauses[i]
    const piece = out ? `${out} ${c}` : c
    if (piece.length > max) break
    // 冠词+孤立修饰词收尾（"a smooth,"）而其后还有分片（", furless surface"）：
    // 中心词在后面，这片是残缺名词短语，到此为止不收（宁少不残）。
    if (i < clauses.length - 1 && DANGLING_MODIFIER_RE.test(c.trim().replace(/[,;]+$/, ''))) break
    out = piece
  }
  return out.trim()
}

// 无子句边界可用时的最后退路（只用于单句资产）：退到词边界，宁可半截也不能整条落空
function truncateAtClause(s, max) {
  const out = clausePrefix(s, max)
  if (out) return out
  const v = String(s || '')
  const cut = v.slice(0, max)
  const i = cut.lastIndexOf(' ')
  return (i >= Math.floor(max * 0.5) ? cut.slice(0, i) : cut).trim()
}

// 含眼分片截尾：眼睛词后只保留紧跟的介词短语（inside/on/with/of...），
// 遇到并列 and 即截——"eyeballs inside the brown patches and a black" 这类
// 半截并列尾巴语义残缺，进指令流会被读成未完成描述。
function trimAfterEye(piece) {
  const m = EYE_SHAPE_RE.exec(piece)
  if (!m) return piece
  const rest = piece.slice(m.index + m[0].length)
  const tail = rest.match(/^(\s+(?:inside|on|with|of|in|within)\s+[^,;]+?)(?=\s+and\s|\s+[,;]|$)/i)
  return piece.slice(0, m.index + m[0].length) + (tail ? tail[1] : '')
}

// 面部子句内部截断：按逗号分片累加，拿到含眼睛形态的分片即停——
// 眼睛之后的鼻/嘴尾巴不带（"and a black"这类半截短语会跟随进入，语义残缺）。
function faceClausePrefix(clause) {
  const pieces = String(clause || '').split(/(?<=[;,])\s+/)
  let out = ''
  for (const raw of pieces) {
    const hasEye = EYE_SHAPE_RE.test(raw)
    const p = hasEye ? trimAfterEye(raw) : raw
    const piece = out ? `${out} ${p}` : p
    if (piece.length > FACE_CAP) break
    out = piece
    if (hasEye) break
  }
  return out.trim()
}

// 渲染媒介子句提取：从命中 MEDIUM_RE 的分片起，吞并后续分片直到表面材质锚点
// （MEDIUM_ANCHOR_RE）出现——锚点未保住前，「冠词+孤立修饰词」残片（", and a smooth,"）
// 与 and/with 并列延续（"with a smooth, non-fuzzy surface"）都要继续吞（2026-11-08 实证：
// 命中分片是完整短语 "flat 2D cartoon style," 而锚点在下一分片，旧判据到此即停，
// 锚点整句丢失且与前缀重复）。逗号/分号分片与句号整句两种调用都适用。
// 返回 { text, head }：head 是提取文本的首个分片原文，供调用方做「前缀已含声明开头」去重。
const MEDIUM_ANCHOR_HINT_RE = /surface|furless|fuzz|matte|cel[\s-]*shad/i
function mediumClauseText(clauses, cap = MEDIUM_CAP) {
  const idx = clauses.findIndex((c) => MEDIUM_RE.test(c))
  if (idx < 0) return { text: '', head: '' }
  // 声明惯用三件套「描边 + 平涂 + 表面」：紧邻前一片是描边句（clean/thin outlines）时一并带上
  const start = (idx > 0 && /\boutlines?\b/i.test(clauses[idx - 1])) ? idx - 1 : idx
  const head = String(clauses[start]).trim()
  let joined = head
  for (let k = start + 1; k < clauses.length; k += 1) {
    // 定位分片（idx）之前无条件吞并——描边句与平涂句是同一声明的两半；
    // 过了定位分片才按「锚点已到 / 残片 / 并列延续 / 锚点词预告」判断是否继续。
    if (k > idx) {
      if (MEDIUM_ANCHOR_RE.test(joined)) break
      const dangling = DANGLING_MODIFIER_RE.test(joined.replace(/[,;]+$/, ''))
      const continuation = /^(?:and|with)\b/i.test(String(clauses[k]).trim())
      if (!dangling && !continuation && !MEDIUM_ANCHOR_HINT_RE.test(clauses[k])) break
    }
    const next = `${joined.replace(/[,;]+$/, '')} ${String(clauses[k]).trim()}`
    if (next.length > cap) break
    joined = next
  }
  return { text: joined.length > cap ? clausePrefix(joined, cap) : joined, head }
}

// 单句资产带面部/媒介子句的截断：普通前缀截断丢掉边界外的五官句时（七仔实证），
// 缩前缀腾出额度把眼睛子句保回来；前缀已含眼睛形态则维持原样。媒介子句同构
//（一二实证：单句长文结尾 "..., furless surface." 被 500 字上限切掉）。
function truncateAtClauseKeepingFace(s, max) {
  const prefix = clausePrefix(s, max)
  const clauses = String(s).split(/(?<=[;,])\s+/)
  // 眼睛形态子句优先（"the eye patches light brown" 这类眼圈体色会命中宽泛 FACE_RE，
  // 但不是形态描述）；找不到形态再找任一面部子句（鼻/嘴好歹是正向锚）。
  const faceClause = clauses.find((c) => EYE_SHAPE_RE.test(c)) || clauses.find((c) => FACE_RE.test(c))
  const faceText = faceClause ? faceClausePrefix(faceClause) : ''
  // 渲染媒介子句（平涂/无毛发表面），残片分片自动吞并后续到名词短语完整。
  const { text: mediumText, head: mediumHead } = mediumClauseText(clauses)
  // 前缀已同时保住眼睛形态与媒介锚点：无需缩前缀。
  if (EYE_SHAPE_RE.test(prefix) && (!mediumText || MEDIUM_ANCHOR_RE.test(prefix))) {
    return finishFeatureText(prefix)
  }
  // 需要补回的锚点（前缀里缺失的才补，避免重复）。
  const anchors = []
  if (faceText && !EYE_SHAPE_RE.test(prefix)) anchors.push(faceText)
  if (mediumText && !MEDIUM_ANCHOR_RE.test(prefix)) anchors.push(mediumText)
  if (!anchors.length) return finishFeatureText(prefix || truncateAtClause(s, max))
  const reserve = anchors.reduce((n, a) => n + a.length + 1, 0)
  let rest = clausePrefix(s, Math.max(MIN_CLAUSE_CHARS, max - reserve))
  if (!rest) rest = truncateAtClause(s, Math.max(MIN_CLAUSE_CHARS, max - reserve))
  // 去重（2026-11-08 一二实证）：rest 预算够大时会把媒介声明的定位分片一并吞进
  // （"…, flat 2D cartoon style,"），再追加完整媒介子句就出现两遍——剥掉前缀里
  // 的声明开头残片再拼，保证声明只出现一次且完整。
  if (mediumText && anchors.includes(mediumText) && mediumHead) {
    const headTrim = mediumHead.replace(/[,;\s]+$/, '')
    const restTrim = rest.replace(/[,;\s]+$/, '')
    if (headTrim && restTrim.endsWith(headTrim)) {
      rest = restTrim.slice(0, restTrim.length - headTrim.length).replace(/[,;\s]+$/, '')
    }
  }
  for (const a of anchors) rest = appendFeature(rest, a)
  return rest || finishFeatureText(truncateAtClause(s, max))
}

export function identityFeatures(desc, cap = config.video?.h3SubjectFeaturesCap ?? 300) {
  const text = clean(String(desc || ''))
  if (!text) return ''
  const limit = Math.max(MIN_CLAUSE_CHARS, Number(cap) || 300)
  if (text.length <= limit) return text
  const sentences = text.split(/(?<=\.)\s+/).filter(Boolean)
  // 单句资产没有整句收口的余地：优先取子句前缀，无子句边界才退到词边界
  if (sentences.length <= 1) return truncateAtClauseKeepingFace(text, limit)
  const first = sentences[0]
  // 服装句先按完整长度预留额度，其余内容只在剩余额度内按原文顺序填充——
  // 否则长填充句会把服装句整个挤掉（串件是实测第一大漂移源，不能让它被牺牲）。
  const garment = sentences.slice(1).find((s) => GARMENT_RE.test(s))
  // 面部特征句（含眼睛形态）与服装句同级预留：同形态角色靠脸区分，五官句被挤掉后
  // 只剩禁止性反锁句，无正向锚定（七仔拟人化大眼实证）。
  const face = sentences.slice(1).find((s) => EYE_SHAPE_RE.test(s)) || sentences.slice(1).find((s) => FACE_RE.test(s))
  // 渲染媒介句与服装/五官同级预留（2026-11-07）：平涂/无毛发锁定句被截断后，
  // 出片 subject 定义缺媒介锚点，模型按写实材质渲染（一二 furless surface 实证）。
  const medium = sentences.slice(1).find((s) => MEDIUM_RE.test(s))
  const reserved = (garment ? garment.length + 1 : 0)
    + (face ? Math.min(face.length, FACE_CAP) + 1 : 0)
    + (medium ? Math.min(medium.length, MEDIUM_CAP) + 1 : 0)
  const fillLimit = Math.max(first.length, limit - reserved)
  let joined = first
  for (const s of sentences.slice(1)) {
    if (s === garment || s === face || s === medium) continue
    if (joined.length + 1 + s.length <= fillLimit) { joined += ` ${s}`; continue }
    const room = fillLimit - joined.length - 1
    if (room >= MIN_CLAUSE_CHARS) joined = appendFeature(joined, clausePrefix(s, room))
    break
  }
  if (face) {
    const faceText = face.length > FACE_CAP ? faceClausePrefix(face) : face
    if (faceText) joined = appendFeature(joined, faceText)
  }
  if (medium) {
    const { text: mediumText } = mediumClauseText(medium.split(/(?<=[;,])\s+/))
    if (mediumText) joined = appendFeature(joined, mediumText)
  }
  if (garment) {
    const room = limit - joined.length - 1
    if (room >= garment.length) joined = appendFeature(joined, garment)
    else if (room >= MIN_CLAUSE_CHARS) joined = appendFeature(joined, clausePrefix(garment, room))
  }
  return finishFeatureText(joined)
}

// 拼接前先把片段收成完整句：截断片段若带着悬空介词（"ears set against"）直接接下一句，
// 会被读成反义（"ears set against no clothing"）——每个片段独立断句即可避免。
function appendFeature(base, piece) {
  const tail = finishFeatureText(piece)
  return tail ? `${base} ${tail}` : base
}

// 收尾：剥悬空尾词与连接标点、补句号，保证拼进 <Subject N> 定义行后是完整句
function finishFeatureText(s) {
  let v = String(s || '').trim()
  for (let i = 0; i < 4; i++) {
    const next = v.replace(DANGLING_TAIL_RE, '').replace(/[,;:\s]+$/, '').trim()
    if (next === v || !next) break
    v = next
  }
  if (!v) return ''
  return /[.!?]$/.test(v) ? v : `${v}.`
}

export function normalizeTone(t) {
  const v = clean(t)
  if (!v) return ''
  if (/^(in|with|through|at|while)\b/i.test(v)) return v
  if (/ly$/i.test(v)) return v
  // 首词就是副词（urgently, with urgency / softly and slowly）：整串是副词短语，不能再套
  // "in a … tone"——旧判定只看整串结尾，逗号续接时会生成 "in a urgently"。以 -ly 结尾的
  // 形容词（friendly / lively 等）仍按原规则包装。
  if (/^[a-z]+(?:-[a-z]+)*ly\b/i.test(v) && !/^(?:friendly|lonely|lovely|silly|ugly|jolly|lively|bubbly|motherly|fatherly|manly|homely|cowardly|scholarly|neighborly|comradely)\b/i.test(v)) return v
  return `in a ${v.replace(/\s+tone$/i, '')} tone`
}

const ARTICLE_REPEAT_PAIRS = [
  [/\b(the)\s+the\b/gi, 'the'],
  [/\b(a)\s+a\b/gi, 'a'],
  [/\b(an)\s+an\b/gi, 'an'],
]

export function dedupeArticles(s) {
  let out = String(s || '')
  let prev = ''
  while (prev !== out) {
    prev = out
    for (const [re, rep] of ARTICLE_REPEAT_PAIRS) out = out.replace(re, rep)
  }
  return out.replace(/\s+/g, ' ').trim()
}

export function truncateStyle(s, max = 300) {
  const v = clean(s)
  if (v.length <= max) return v
  const cut = v.slice(0, max)
  const i = cut.lastIndexOf(' ')
  return i >= max * 0.5 ? cut.slice(0, i) : cut
}

export function formatCutTimestamp(sec) {
  const t = Math.max(0, Math.round(Number(sec) * 1000))
  const total = Math.floor(t / 1000)
  const mmm = String(t % 1000).padStart(3, '0')
  const mm = String(Math.floor(total / 60)).padStart(2, '0')
  const ss = String(total % 60).padStart(2, '0')
  return `${mm}:${ss}.${mmm}`
}

export function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const AUDIO_MIME_MAP = {
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac',
  ogg: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac', webm: 'audio/webm',
  wma: 'audio/x-ms-wma', amr: 'audio/amr', mpeg: 'audio/mpeg',
}

export function mimeFromExt(filename) {
  const ext = (String(filename || '').split('.').pop() || '').toLowerCase()
  if (AUDIO_MIME_MAP[ext]) return AUDIO_MIME_MAP[ext]
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg'
  if (ext === 'webp') return 'image/webp'
  return 'image/png'
}

export function netErrMsg(e) {
  const cause = e?.cause?.code || e?.cause?.message
  return cause ? `${e.message} (${cause})` : e?.message
}

export function removeLocalUploads(urls, uploadDir) {
  const root = path.resolve(uploadDir)
  for (const u of urls || []) {
    if (!u || !String(u).startsWith(UPLOADS_URL_SLASH)) continue
    try {
      const rel = decodeURIComponent(String(u).split(/[?#]/)[0]).replace(UPLOADS_PREFIX_RE, '')
      const abs = path.resolve(root, rel)
      if (abs !== root && !abs.startsWith(root + path.sep)) continue
      fs.rmSync(abs, { force: true })
    } catch {  }
  }
}

// 生成产物的「软删除」：把 uploads 下的文件移入回收目录（保留相对路径），不硬删。
// 与删集/删项目的 removeLocalUploads（真删）区分；回收目录由调用方给。
export function moveUploadsToTrash(urls, trashDir) {
  const root = path.resolve(uploadsDir)
  let moved = 0
  for (const u of urls || []) {
    if (!u || !String(u).startsWith(UPLOADS_URL_SLASH)) continue
    try {
      const rel = decodeURIComponent(String(u).split(/[?#]/)[0]).replace(UPLOADS_PREFIX_RE, '')
      const abs = path.resolve(root, rel)
      if (abs === root || !abs.startsWith(root + path.sep)) continue
      if (!fs.existsSync(abs)) continue
      const dest = path.join(trashDir, rel)
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      try {
        fs.renameSync(abs, dest)
      } catch {
        fs.copyFileSync(abs, dest)
        fs.unlinkSync(abs)
      }
      moved++
    } catch {  }
  }
  return moved
}

// 强杀重启（taskkill /F 不执行 finally）遗留的合成/字卡隐藏临时目录兜底回收。
// 仅匹配 .compose_tmp_ / .titlecard_tmp_ 前缀且 mtime 早于阈值的目录，不碰任何业务文件。
export function cleanupStaleUploadTempDirs(rootDir = uploadsDir, maxAgeMs = Number(config.video?.tempScratchMaxAgeMs) || 3600000) {
  let removed = 0
  try {
    const cutoff = Date.now() - Math.max(0, Number(maxAgeMs) || 0)
    for (const e of fs.readdirSync(rootDir, { withFileTypes: true })) {
      if (!e.isDirectory() || !/^\.(?:compose_tmp|titlecard_tmp)_/.test(e.name)) continue
      const abs = path.join(rootDir, e.name)
      try {
        const st = fs.statSync(abs)
        if (st.mtimeMs > cutoff) continue
        fs.rmSync(abs, { recursive: true, force: true })
        removed++
      } catch { }
    }
  } catch { }
  return removed
}

export function uploadsUrlToAbs(url, uploadDir) {
  if (!url || typeof url !== 'string' || !url.startsWith(UPLOADS_URL_SLASH)) return null
  try {
    const root = path.resolve(uploadDir)
    const rel = decodeURIComponent(String(url).split(/[?#]/)[0]).replace(UPLOADS_PREFIX_RE, '')
    if (!rel) return null
    const abs = path.resolve(root, rel)
    if (abs !== root && !abs.startsWith(root + path.sep)) return null
    return fs.existsSync(abs) ? abs : null
  } catch {
    return null 
  }
}

// ── 「内容分段」外壳识别（2026-12-18，实测 qwen4-max）────────────────────────
// 部分模型不直接输出 JSON，而是模仿 OpenAI/Anthropic 的内容分段格式，把答案当文本
// 包在 [{"type":"text","text":"```json\n{…}\n```"}] 里（诊断日志实证：整镜翻译首轮）。
// 此时第一个配平的 {...} 是外壳 {type,text} 而不是答案，调用方取不到业务键——
// 整镜译文十个字段全空，只有必填字段进修复重试，非必填字段（soundscape_en 等）静默丢失。
// 判据从严：键只能是 text/type、type 只能是 text 或缺省、text 必须是字符串；
// 业务契约（*_en / ok+issues / rewrites / entries）都不是这个形状。
// 命中返回各段正文拼接后的字符串（数组=多段，正文可能被拆开），未命中返回 null。
// 思考段（2026-12-19 实测 qwen4-max，落盘 translate-repair-non-answer-raw-1797609819227）：模型把回答写成
// [{"type":"thinking","text":"推理过程"},{"type":"text","text":"{…}"}]，答案在正文段里。旧判据要求每段都是
// 正文段，遇到思考段就整体不认，转而按括号扫描，把第一个思考段当成了答案：待修字段取不到译文，
// 被判成「模型答非所问」白重试一次（那次模型其实已给出正确译文）。思考段只认下列 type，其正文一律跳过；
// 数组里至少要有一个正文段才算外壳。
const THINKING_PART_TYPES = new Set(['thinking', 'reasoning', 'redacted_thinking'])
const isContentPart = (v) => !!v && typeof v === 'object' && !Array.isArray(v)
  && typeof v.text === 'string'
  && Object.keys(v).every((k) => k === 'text' || k === 'type')
const isTextPart = (v) => isContentPart(v) && (v.type === undefined || v.type === 'text')
const isThinkingPart = (v) => isContentPart(v) && THINKING_PART_TYPES.has(String(v.type))
// 「insert」外壳（2026-12-19 实测 qwen4-max，落盘 translate-all-empty-raw-1797611088012 / …1223676）：
// [{"insert":"{…}"}]，整份答案放在 insert 字符串里，十个字段全部取空。判据同样从严：
// 每项都是只有 insert 一个键、值为字符串的对象。
const isInsertPart = (v) => !!v && typeof v === 'object' && !Array.isArray(v)
  && typeof v.insert === 'string' && Object.keys(v).length === 1
const partText = (v) => (isTextPart(v) ? v.text : isInsertPart(v) ? v.insert : null)
function textPartsText(value) {
  const single = partText(value)
  if (single !== null) return single
  if (Array.isArray(value) && value.length && value.every((v) => partText(v) !== null || isThinkingPart(v))) {
    const texts = value.map(partText).filter((t) => t !== null)
    return texts.length ? texts.join('') : null
  }
  return null
}

// 分段外壳 → 正文里的业务 JSON；不是外壳、或正文解不出 JSON 时原样返回（与改前一致）。
// 供「先整体 JSON.parse 再取业务键」的调用方使用。
export function unwrapTextParts(value) {
  const inner = textPartsText(value)
  if (inner === null) return value
  let parsed
  try { parsed = JSON.parse(inner) } catch { return parseLlmJson(inner) ?? value }
  // 正文整体解析后仍是一层外壳（套娃）：继续拆。
  return textPartsText(parsed) === null ? parsed : unwrapTextParts(parsed)
}

// 分句对照式回答 → 一段译文（2026-12-18，实测 qwen4-max）。
// 「把一句话译成英文」类请求的原文常是逗号连成的多条要求，模型有时不返回约定的
// {"xxx_en": "…"}，而是逐条返回 [{"zh": "原文片段", "en": "译文"}, …]。约定解析取不到业务键，
// 格式重试后模型仍原样再答，调用方只能静默丢弃这一句（构图优先项实证：段 539 镜 2-4）。
// 采信条件从严：每项 zh/en 都是非空字符串，且各段 zh 按顺序拼起来与原文逐字一致
//（忽略标点与空白）——不增、不漏、不改序，拼接 en 等价于整句翻译；对不上返回空串，由调用方按解析失败处理。
export function joinClausePairTranslation(value, sourceZh) {
  const squash = (s) => String(s || '').replace(/[\s\p{P}]/gu, '')
  const source = squash(sourceZh)
  if (!Array.isArray(value) || !value.length || !source) return ''
  const itemsOk = value.every((item) => item && typeof item === 'object' && !Array.isArray(item)
    && typeof item.zh === 'string' && item.zh.trim()
    && typeof item.en === 'string' && item.en.trim())
  if (!itemsOk) return ''
  if (squash(value.map((item) => item.zh).join('')) !== source) return ''
  return value.map((item) => item.en.trim()).join('; ')
}

export function extractFirstJson(text) {
  const t = String(text == null ? '' : text)
  // 外壳是分段数组时先整体解析：多段的正文合起来才是完整 JSON，逐字扫描只会扫到第一段。
  const stripped = t.replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/i, '').trim()
  if (stripped.startsWith('[')) {
    try {
      const joined = textPartsText(JSON.parse(stripped))
      if (joined !== null) return extractFirstJson(joined)
    } catch { /* 不是完整 JSON（前后带说明文字或被截断）：按下面的括号配平提取 */ }
  }
  let start = t.indexOf('{')
  while (start !== -1) {
    const obj = scanBalancedObject(t, start)
    // 从这个 '{' 起直到结尾都没有配平：后面也不可能有完整对象（未闭合=被截断），交重试。
    if (obj === null) return null
    // 单个分段对象 {"type":"text","text":"{…}"}：正文在外壳的字符串里（带转义），
    // 原样返回会让 JSON.parse(extractFirstJson()) 的调用方拿到 {type,text}。
    const innerJson = textPartInnerJson(obj)
    if (innerJson) return innerJson
    // 思考段 {"type":"thinking","text":"推理过程"}：正文不是答案。整段跳过后再找下一个 '{'，
    // 不在它的正文里找（正文里常有 objective{…} 这类片段）。
    if (isThinkingPartJson(obj)) { start = t.indexOf('{', start + obj.length); continue }
    // 合法 JSON 对象必然以 {" 开头。不是的（如模型写在正文里的思考文字引用了
    // 「objective{让一二…}」）不是答案，跳过去看下一个 '{'（2026-12-18 实测 qwen4-max
    // 把推理过程写进正文、之后才给 JSON，落盘 translate-raw-1797605131138）。
    // 以 {" 开头但语法有误的对象仍原样返回，交给调用方按原口径处理（解析失败→重试）。
    if (/^\{\s*"/.test(obj)) return obj
    start = t.indexOf('{', start + 1)
  }
  return null
}

// 从 start 处的 '{' 起截一段括号配平的对象子串（字符串内的引号与转义不计入 depth）；未闭合返回 null。
function scanBalancedObject(t, start) {
  let depth = 0
  let inStr = false
  let escaped = false
  let out = ''
  for (let i = start; i < t.length; i++) {
    const ch = t[i]
    if (inStr) {
      if (escaped) { escaped = false; out += ch; continue }
      if (ch === '\\') { escaped = true; out += ch; continue }
      if (ch === '"') { inStr = false; out += ch; continue }
      // JSON 字符串字面量内的裸控制字符（LLM/剪贴板高频病：值里直接换行）：
      // 转义保义——\n/\r/\t 用标准转义，其余控制字符 \uXXXX。不转义则 JSON.parse
      // 必抛 Bad control character，且重试只会炸在同一位置（确定性输入）。
      const code = ch.charCodeAt(0)
      if (code < 0x20) {
        out += code === 0x0a ? '\\n' : code === 0x0d ? '\\r' : code === 0x09 ? '\\t'
          : '\\u' + code.toString(16).padStart(4, '0')
        continue
      }
      out += ch
      continue
    }
    if (ch === '"') inStr = true
    else if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return out + ch
    }
    else if (ch.charCodeAt(0) < 0x20 && ch !== '\n' && ch !== '\r' && ch !== '\t') {
      // 结构位置的裸控制字符（\t\n\r 之外）：非法空白，直接丢弃
      continue
    }
    out += ch
  }
  return null
}

// obj（JSON 子串）是思考段对象时返回 true；先用前缀粗筛再解析。
function isThinkingPartJson(obj) {
  if (!/^\{\s*"(?:text|type)"\s*:/.test(obj)) return false
  try { return isThinkingPart(JSON.parse(obj)) } catch { return false }
}

// obj 是「内容分段」外壳对象时，解出其正文里的 JSON 子串；不是外壳、或正文解不出 JSON 时
// 返回 null（调用方按原样返回外壳，与改前行为一致）。先用前缀粗筛再解析，正常输出零额外开销。
function textPartInnerJson(obj) {
  if (!/^\{\s*"(?:text|type|insert)"\s*:/.test(obj)) return null
  try {
    const inner = textPartsText(JSON.parse(obj))
    if (inner === null) return null
    return extractFirstJson(inner)
  } catch {
    return null
  }
}

// ── 表演行（goal）四段切分与空段判据（2026-11-11 自 storyboardContractValidator 下沉）──
// 校验器的 GOAL_EN_FABRICATED 与 shotEnglish 的空段机械保真闸（fixGoalEnNoneSegments）
// 共用同一套切段/判据——单一事实源。原放 validator：validator:13 已 import shotEnglish
//（finalFrameHasUndeclaredChinese），shotEnglish 反向引用会成环，故落到本模块（底层共用件）。
// 中英四段顺序一致：中文「目标|障碍|战术|反应」与英文「objective|obstacle|tactic|reaction」。
export const GOAL_EN_NONE_RE = /^(?:none|no\s+obstacle|nothing|not\s+applicable|n\/a)[.!]?$/i
export const GOAL_ZH_NONE_SEG_RE = /^(?:无|没有|空|none|n\/a|—|-|待定)$/i
export function perfGoalSegs(raw) {
  const parts = String(raw || '').split('|').map((t) => {
    const m = t.match(/^[A-Za-z_ \u4e00-\u9fa5]*[{(]([\s\S]*)[})]\s*$/) || t.match(/^[A-Za-z_ \u4e00-\u9fa5]*[：:]\s*([\s\S]*)$/)
    return (m ? m[1] : t).trim().replace(/[.。\s]+$/, '')
  })
  return [0, 1, 2, 3].map((i) => parts[i] || '')
}

// 反应段统一取第 4 段位置（与 perfGoalSegs 一致，不 filter(Boolean) 防空段错位）。
export function reactionSegmentOf(goal) {
  return String(perfGoalSegs(goal)[3] || '').trim()
}

// 反应主体位引导动词前的名字是「被观察/被看向/被递到/被移向的人」，不是反应主体。
// 含视线/手势/位移指向宾语动词（盯住、移向、压向、递到、绕到等），避免把接收动作的目标误判成接收者；
// 不含「与/跟/和/让」（「让 X 一惊」的 X 恰是反应者、「A 与 B 齐齐抬头」的 B 也是反应者）。
const REACTION_OBJECT_LEAD_SHARED_RE = /(?:等待|等候|静候|观察|看向|望向|注视|凝望|留意|看着|注意|打量|面向|朝向|察觉|移向|转向|压向|递到|递给|交到|塞到|绕到|拉到|退到|等|听|看|望|盯)(?:着|了|住)?\s*@?$/

// 反应段的全部画内接收者（2026-12-28）：只认 characters 内、在子句里处于主语位的角色名。
// 与 reactionReceiverOf（validator/计划硬校验专用，保留「唯一命中才认」）不同：
// 这里服务于自动时间计划与反应预算提示，多接收者返回全部命中名（去重、按文中出现顺序）；
// 宾语位（观察/看向 X）与名字包含关系（大白熊内嵌白熊）不计，避免一人拆成两人。
export function reactionReceiversOf(goal, characters) {
  const seg = reactionSegmentOf(goal)
  let rawChars = characters
  if (typeof rawChars === 'string') {
    try { const v = JSON.parse(rawChars || '[]'); rawChars = Array.isArray(v) ? v : [] } catch { rawChars = [] }
  }
  const names = []
  for (const item of (Array.isArray(rawChars) ? rawChars : [])) {
    const name = String((item && typeof item === 'object' ? item.name : item) || '').replace(/^@/, '').trim()
    if (name && !names.includes(name)) names.push(name)
  }
  if (!seg || !names.length) return []
  const byLength = [...names].sort((a, b) => b.length - a.length)
  const found = []
  for (const clause of seg.split(/[，,。；;！!？?\n、]/).map((s) => s.trim()).filter(Boolean)) {
    const occupied = []
    for (const name of byLength) {
      let from = 0
      while (from <= clause.length - name.length) {
        const at = clause.indexOf(name, from)
        if (at < 0) break
        from = at + 1
        if (occupied.some(([s, e]) => at < e && at + name.length > s)) continue
        if (REACTION_OBJECT_LEAD_SHARED_RE.test(clause.slice(Math.max(0, at - 8), at))) continue
        occupied.push([at, at + name.length])
        if (!found.includes(name)) found.push(name)
        break
      }
    }
  }
  return found
}

// 统一的「LLM 输出 → JSON 对象」解析入口（2026-11-10 收敛重复实现）。
// 背景：全库曾有三份各写各的「剥围栏 + 括号配平」提取器（本文件 extractFirstJson、
// h3PromptTranslator.extractJsonFromText、positivePhrasing._parseRewrites、
// geometryQc._parseQcVerdict）——只有这里带「字符串内裸控制字符转义」，另外三份没有，
// 于是同一个病（模型在 JSON 值里直接换行）在翻译/改写/质检路径上确定性失败、
// 重试炸同一位置、全部降级。教训：解析能力必须单一实现，修一份就全修。
// 行为：失败返回 null（不抛），由各调用方按自己的语义降级。截断输出返回 null——
// 半截 JSON 无法据以判断字段完整性，交给重试（带预算加倍）而不是修补出残缺数据。
// 内容分段外壳 [{"type":"text","text":"{…}"}] 由 extractFirstJson 统一解开（见该函数上方说明）。
export function parseLlmJson(raw) {
  const sub = extractFirstJson(raw)
  if (!sub) return null
  try {
    return JSON.parse(sub)
  } catch {
    return null
  }
}

export function parseJsonLoose(raw, fallback) {
  const text = String(raw == null ? '' : raw)
  const candidates = [text, extractFirstJson(text)]
  for (const c of candidates) {
    if (!c) continue
    try {
      // 整体解析成功但内容是分段外壳 [{type,text}]：取正文里的业务 JSON（见 textPartsText）。
      return unwrapTextParts(JSON.parse(c))
    } catch { }
  }
  if (fallback === undefined) throw new Error('返回内容不是合法 JSON')
  return fallback
}

export function parseDefectReview(raw, allowedTypes = [], defaultType = '') {
  try {
    const parsed = parseJsonLoose(raw, null)
    if (!parsed) return { defects: [], summary: '' }
    const fallback = defaultType || allowedTypes[0] || ''
    const defects = Array.isArray(parsed.defects)
      ? parsed.defects
          .filter((d) => d && typeof d.type === 'string')
          .map((d) => ({
            type: allowedTypes.includes(d.type) ? d.type : fallback,
            evidence: String(d.evidence || '').slice(0, 200),
          }))
      : []
    return { defects, summary: String(parsed.summary || '').slice(0, 200) }
  } catch {
    return { defects: [], summary: '' }
  }
}

// ── 成片内容指纹（设计修订 v2 · 改动③，2026-10-14）────────────────────────
// 段=生成单元：段内任一镜的内容（镜号/时长/描述/动作/末帧/台词）或段级声景/配乐
// 变动，都会改变出片提示词 → 已出的成片即「过时」。纯内容拼接 + SHA1 前 16 位。
// ⚠ GET 判定（routes/episodes.js）与出片落点（routes/generate-video.js）必须用同一
// 函数、同一输入口径（raw 行、OFFSET 同序：start_time, id）——任何一侧改口径都会
// 让全库现有成片集体假「过时」。dialogue 用原始列字符串（不做 parse/serialize 往返，
// 防格式化差异引入假阳性）。
export function computeSegmentContentFp(segment = {}, shots = []) {
  const parts = []
  parts.push(`soundscape:${String(segment.overall_soundscape ?? segment.overallSoundscape ?? '')}`)
  parts.push(`music:${String(segment.non_diegetic_music ?? segment.nonDiegeticMusic ?? '')}`)
  // 段级站位（2026-10-17）：blocking_plan 已进段出片稿（buildSegmentVideoPromptV4 末段），
  // 改动它必须让指纹变化、触发「成片过时」，否则改了站位成片不标旧。
  parts.push(`blocking:${String(segment.blocking_plan ?? segment.blockingPlan ?? '')}`)
  // 站位英文版（2026-10-18 镜句化）：_en 生效时提示词消费的是织入句而非中文尾段。
  // 仅 _en 非空才加本项——否则全库 100+ 个无站位段的指纹会因一个空字段集体漂移，
  // 把无关段的存量成片全部误标「过时」（假过时事故，GET/落点两侧同受此保护）。
  const blockingEn = String(segment.blocking_plan_en ?? segment.blockingPlanEn ?? '')
  if (blockingEn) parts.push(`blockingEn:${blockingEn}`)
  for (const s of (shots || [])) {
    const presence = parseSemanticArray(s.characterPresence !== undefined ? s.characterPresence : s.character_presence_json)
    if (presence.status === 'invalid') parts.push(`presence-invalid:${String(s.characterPresence ?? s.character_presence_json)}`)
    else if (presence.entries.length) parts.push(`presence:${JSON.stringify(presence.entries)}`)
    const humanVoice = String(s.human_voice ?? s.humanVoice ?? '')
    if (humanVoice) parts.push(`humanVoice:${humanVoice}`)
    const timingPlan = timingPlanContent(s.timingPlan ?? s.timing_plan_json)
    if (timingPlan) parts.push(`timingPlan:${JSON.stringify(timingPlan)}`)
    const initialState = parseSemanticArray(s.initialState ?? s.initialStateJson ?? s.initial_state_json)
    const finalState = parseSemanticArray(s.finalState ?? s.finalStateJson ?? s.final_state_json)
    if (initialState.status === 'valid' && initialState.entries.length) parts.push(`initialState:${JSON.stringify(initialState.entries)}`)
    // 旧粗末态已由world_state_out/final_frame覆盖；新增扩展结构才增加依赖，避免空列漂移。
    if (finalState.status === 'valid' && finalState.entries.some((e) => e && ['supportRef', 'lyingPose', 'visibleParts', 'occludedBy'].some((key) => e[key] !== undefined))) parts.push(`finalState:${JSON.stringify(finalState.entries)}`)
    const locationRefs = locationRefsForShot(s)
    if (locationRefs.status === 'valid' && locationRefs.entries.length) parts.push(`locationRefs:${JSON.stringify(locationRefs.entries)}`)
    parts.push([
      String(s.shot_number ?? s.shotNumber ?? ''),
      String(Number(s.duration) || 0),
      String(s.description ?? ''),
      String(s.action_note ?? s.actionNote ?? ''),
      String(s.final_frame ?? s.finalFrame ?? ''),
      String(s.dialogue ?? ''),
      // F1（2026-10-18）：以下 8 字段均实证进入出片提示词/生成决策（compileShot.js
      // 消费点：shot_type :629、camera_movement :635、world_state_in/out :510-511、
      // transition_in :213 硬切判定、characters/scene_assets/prop_assets :398/:926/:965/:1089
      // 参考图装配），此前漏进指纹 = 改了不标旧。transition_out 无消费点、start_time
      // 只影响单镜路径，不进指纹（防假阳性）。
      String(s.shot_type ?? s.shotType ?? ''),
      String(s.camera_movement ?? s.cameraMovement ?? ''),
      String(s.world_state_in ?? s.worldStateIn ?? ''),
      String(s.world_state_out ?? s.worldStateOut ?? ''),
      String(s.transition_in ?? s.transitionIn ?? ''),
      String(s.characters ?? ''),
      String(s.scene_assets ?? s.sceneAssets ?? ''),
      String(s.prop_assets ?? s.propAssets ?? ''),
      // F1 补口（2026-10-29）：以下字段同样实证进 H3 出片稿/工作流参数。
      // 改了不标旧 = 旧片继续参与合成。camera_angle/elevation/lens/color_lighting
      // 由 compileShot.js translate* 消费；is_combat 决定打斗 LoRA；
      // asset_states_json 只取 .prop 内层，避免 JSON 格式化差异造成假过时。
      String(s.camera_angle ?? s.cameraAngle ?? ''),
      String(s.camera_elevation ?? s.cameraElevation ?? ''),
      String(s.lens ?? ''),
      String(s.color_lighting ?? s.colorLighting ?? ''),
      String(s.is_combat ?? s.isCombat ?? ''),
      (() => {
        try {
          const parsed = JSON.parse(String(s.asset_states_json || s.assetStatesJson || '{}') || '{}')
          return JSON.stringify(parsed?.prop ?? null)
        } catch { return 'null' }
      })(),
    ].join('\u0001'))
  }
  return createHash('sha1').update(parts.join('\u0002')).digest('hex').slice(0, 16)
}

// 从库读段+段内镜（同序）现算指纹——出片落点使用；GET 侧用已加载的 raw 行现算（避免 N 查）。
export function segmentContentFpById(segmentId) {
  const seg = query('SELECT id, overall_soundscape, non_diegetic_music, blocking_plan, blocking_plan_en FROM segments WHERE id = ?', [segmentId])[0]
  if (!seg) return ''
  const shots = query(
    'SELECT s.*, ss.location_refs_json FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id WHERE s.segment_id = ? ORDER BY s.start_time, s.id',
    [segmentId]
  )
  return computeSegmentContentFp(seg, shots)
}

export function filterUnreferencedUploadUrls(urls) {
  // 与 removeLocalUploads 按「剥查询串的物理路径」删除保持同一判定单位：库里 props.image_url 常带 ?t= 缓存串，
  // 而 asset_image_history.image_url 存裸 URL——若按原始字符串比，同一物理文件的裸 URL 候选会被误判「无引用」而删掉仍被 ?t= 引用的活图。
  const normRef = (u) => {
    const bare = String(u || '').split(/[?#]/)[0]
    try { return decodeURIComponent(bare) } catch { return bare }
  }
  const candidates = [...new Set((urls || []).map(normRef).filter((u) => u.startsWith(UPLOADS_URL_SLASH)))]
  if (!candidates.length) return []
  const referenced = new Set()
  for (const sql of uploadRefGlobalSql()) {
    try {
      for (const row of query(sql)) { if (row.u) referenced.add(normRef(row.u)) }
    } catch {  }
  }
  return candidates.filter((u) => !referenced.has(u))
}


function isPrivateIPv4(ip) {
  const p = String(ip).split('.').map(Number)
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b] = p
  if (a === 0) return true                              
  if (a === 10) return true                             
  if (a === 127) return true                            
  if (a === 169 && b === 254) return true               
  if (a === 172 && b >= 16 && b <= 31) return true      
  if (a === 192 && b === 168) return true               
  if (a === 192 && b === 0 && p[2] === 0) return true   
  if (a === 100 && b >= 64 && b <= 127) return true     
  if (a === 198 && (b === 18 || b === 19)) return true  
  if (a >= 224) return true                             
  return false
}

function hexGroupsToIPv4(rest) {
  const gs = String(rest).split(':').filter(Boolean)
  if (gs.length < 2) return ''
  const hi = parseInt(gs[gs.length - 2], 16)
  const lo = parseInt(gs[gs.length - 1], 16)
  if (!Number.isInteger(hi) || !Number.isInteger(lo) || hi < 0 || lo < 0) return ''
  return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`
}

function isPrivateIPv6(ip) {
  const s = String(ip).toLowerCase().replace(/^\[|\]$/g, '')
  if (s === '::' || s === '::1') return true            
  if (s.startsWith('fe80')) return true                 
  if (s.startsWith('fec0')) return true                 
  if (/^f[cd]/.test(s)) return true                     
  if (s.startsWith('ff')) return true                   

  const mapped = s.match(/^::ffff:(.+)$/) || s.match(/^::(?!1$|ffff:)(.+)$/)
  if (mapped) {
    const rest = mapped[1]
    const v4 = rest.includes('.') ? rest : hexGroupsToIPv4(rest)
    if (!v4 || isIP(v4) !== 4) return true
    return isPrivateIPv4(v4)
  }
  return false
}

export async function assertSafeDownloadTarget(rawUrl, allowHosts = []) {
  let u
  try {
    u = new URL(String(rawUrl))
  } catch {
    throw new Error(`下载地址不是合法 URL：${String(rawUrl).slice(0, 120)}`)
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`下载地址协议不受支持（仅允许 http/https）：${u.protocol}`)
  }
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase()

  if (allowHosts.some((h) => host === h || host.endsWith('.' + h))) return

  if (/^(localhost|.*\.localhost|.*\.local|.*\.internal|.*\.home\.arpa)$/.test(host)) {
    throw new Error(`下载地址指向本机/内网主机名，已拒绝（SSRF 防护）：${host}`)
  }

  const ipVer = isIP(host)
  if (ipVer === 4) {
    if (isPrivateIPv4(host)) throw new Error(`下载地址指向内网/保留 IP，已拒绝（SSRF 防护）：${host}`)
    return
  }
  if (ipVer === 6) {
    if (isPrivateIPv6(host)) throw new Error(`下载地址指向内网/保留 IP，已拒绝（SSRF 防护）：${host}`)
    return
  }

  let addrs = []
  try {
    addrs = await lookup(host, { all: true })
  } catch (e) {
    throw new Error(`下载地址无法解析：${host}（${e?.code || e?.message || 'DNS 失败'}）`)
  }
  if (!addrs.length) throw new Error(`下载地址无法解析：${host}`)
  for (const a of addrs) {
    const bad = a.family === 4 ? isPrivateIPv4(a.address) : isPrivateIPv6(a.address)
    if (bad) throw new Error(`下载地址解析到内网/保留 IP，已拒绝（SSRF 防护）：${host} → ${a.address}`)
  }
}

