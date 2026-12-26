// 状态修饰词治理（叶子模块，零依赖）
// 2026-10-22 治理 seg212 耳朵被当形态重画：部位染情（耳朵尖泛红/ears flattened back）
// 会被视频模型当形态指令重画整只部位。本模块提供编译期 + DB 层的清治纯函数。
// 抽到独立模块避免 compileShot.js ↔ shotEnglish.js 循环依赖（两者都需用）。
// 记忆纪律：零依赖叶子惯例——共享纯函数放叶子模块，别放查库模块。

// 形态偏移词（会被视频模型当形态指令重画）。★不含程度副词 slightly/somewhat/faintly
//（2026-11-13 段499 实证）：程度副词与部位词共现时曾被整段 3-gram 删除——
// "parts its mouth slightly to deliver"→"parts its to deliver"、"tail slightly lifts and
// taps"→尾巴蒸发、"corners of its mouth slightly droop"→"corners of its"——台词镜的
// 口型/动作指令被系统性销毁（白名单动词表保护不全，dedupe 路径更完全不设防）。
// 染情类（flush/tinge/redden/blush/deepen）由 STATE_PROCESS_WORDS 独立承载，不受本表影响；
// 程度副词属合法修饰（代码原注释亦自述「纯程度副词单命中不删」），不再是删除触发词。
const STATE_MODIFIER_KEYWORDS = [
  'messy', 'disheveled', 'tousled', 'ruffled', 'wrinkled', 'crumpled',
  'dirty', 'smudged', 'stained',
  'flattened', 'bent', 'curled', 'askew', 'lopsided',
]
// 姿态类词：这三个词既可修饰部位形态（ears flattened / tail curled），也是全身与四肢的
// 姿态指令（bent at the waist / paws flattened against the floor）。姿态在出片稿里按格式
// 本来就要在画面描述、开场状态、动作、末帧各写一遍，不属于「跨字段复述」。
// 2026-12-18 段541 实证：镜 3-6 的 "bent over at the waist" 全段第 3 次起被去重删除，
// 四处变成 "the waist," / "keeps the waist"，弯腰姿态整镜丢失。
// 故无部位词共现时不参与去重；与部位词共现（重画形态的风险场景）仍走原规则。
const POSTURE_SHAPE_KEYWORDS = ['bent', 'curled', 'flattened']
const APPEARANCE_MODIFIER_RE = new RegExp(
  `\\b(${STATE_MODIFIER_KEYWORDS.filter((k) => !POSTURE_SHAPE_KEYWORDS.includes(k)).join('|')})\\b`, 'i')
const STATE_MODIFIER_RE = new RegExp(`\\b(${STATE_MODIFIER_KEYWORDS.join('|')})\\b`, 'i')

// 部位形态敏感词。"部位词 + 状态过程词"共现才命中，避免误伤角色卡设定句
// （pink nose / round ears / pink blush 是静态属性，ear tips flushed 是瞬态过程）。
// 不加裸颜色词 red/pink：靠过程词 flush/tinge/blush/deepen 共现区分瞬态，裸颜色会误伤设定句。
// 不含 eye/eyes：设定句高频（"black dot eyes"），误伤面大；眼睛状态主要是颜色变化不重画形态。
// C 端通用：ear/nose/tail/mouth/lip 是通用解剖词，跨剧本通用，不写死特定角色。
const STATE_BODY_PARTS = ['ear', 'ears', 'nose', 'tail', 'mouth', 'lip', 'lips']
const STATE_PROCESS_WORDS = [
  'flush', 'flushed', 'flushing', 'tinge', 'tinged', 'tingeing',
  'redden', 'reddened', 'reddening', 'blush', 'blushed', 'blushing',
  'deepen', 'deepened', 'deepening',
]
const STATE_BODY_PARTS_RE = new RegExp(`\\b(${STATE_BODY_PARTS.join('|')})\\b`, 'i')
const STATE_PROCESS_WORDS_RE = new RegExp(`\\b(${STATE_PROCESS_WORDS.join('|')})\\b`, 'i')

// 「站姿/立姿」是身体形态类目，不代表静止；同一状态条目显式写了运动态时，
// 下游不得把它补成 standing / Standing still 这类静止锚。
const MOTION_STATE_RE = /(奔跑|行走|跑动|跳跃|游动|飞行|移动|行进|追赶)中/
export function hasMotionState(text) {
  return MOTION_STATE_RE.test(String(text || ''))
}

export function extractStatePhrases(text) {
  const en = String(text).replace(/[^a-zA-Z\s]/g, ' ').trim().split(/\s+/).filter(Boolean)
  const phrases = []
  for (let i = 0; i + 3 <= en.length; i++) {
    const phrase = en.slice(i, i + 3).join(' ').toLowerCase()
    if (STATE_BODY_PARTS_RE.test(phrase) && STATE_MODIFIER_RE.test(phrase)) { phrases.push(phrase); continue }
    if (APPEARANCE_MODIFIER_RE.test(phrase)) phrases.push(phrase)
    if (STATE_BODY_PARTS_RE.test(phrase) && STATE_PROCESS_WORDS_RE.test(phrase)) {
      phrases.push(phrase)
    }
  }
  return phrases
}

// 句边界切分：识别句末 `.` `;` `\n`（避开小数点如 "0.5s"——前后是数字的 `.` 不算句末）。
// **分隔符必须记位带回**：段级六段式的换行是结构（六个段头各占一行、`[Shot N]` 段落各自
// 成行），把它与句末标点同等对待，去重一触发就会把整篇压成单行（段 1-1 实测 0 换行，
// 而同集段 2-1 未触发去重、保持 28 行）。故改为返回「句体 + 原分隔符」，重建时原样回填。
function splitSegments(text) {
  const src = String(text)
  const re = /(?<!\d)\.(?!\d)|(?<!\d);|\n+/g
  const out = []
  let last = 0
  let m
  while ((m = re.exec(src)) !== null) {
    const piece = src.slice(last, m.index).trim()
    if (piece) out.push({ text: piece, delim: m[0] })
    else if (out.length) out[out.length - 1].delim += m[0] // 连续分隔符（如 ".\n\n"）合并到前一句
    last = m.index + m[0].length
  }
  const tail = src.slice(last).trim()
  if (tail) out.push({ text: tail, delim: '' })
  return out
}

// 按原始分隔符重建。分隔符常同时含标点与换行（"…ears flattened back.\n[Shot 2]…" 切成
// 句体 + ".\n"），两者都要回填——只留换行会吞掉句点，只留句点会压平结构。
function joinSegments(segments) {
  return segments.map(({ text, delim }) => {
    if (!delim) return text
    const norm = delim.replace(/[ \t]+/g, '')
    return /\n/.test(norm) ? `${text}${norm}` : `${text}${norm} `
  }).join('')
}

// 部位词根归一（ear/ears→ear, lip/lips→lip），用于按部位归并计数而非按完整 3-gram。
// seg212 实证：6 处耳朵描述措辞不同（flush/flushed/flushing/tinge/blush），每个 3-gram 只 1 次，
// 旧版"完整 3-gram ≥3 次"阈值不触发；按部位根归并后 ear+ears 合计 ≥3 次才触发。
function bodyPartRoot(phrase) {
  for (const b of STATE_BODY_PARTS) {
    if (new RegExp(`\\b${b}\\b`, 'i').test(phrase)) return b.replace(/s$/, '')
  }
  return null
}

// 状态修饰跨字段复述去重：含部位词的短语按部位根归并，≥3 次触发，保留首次、第 2+ 次只删
// 句内状态子串保 blocking 主体。旧版按"句签名"整句删会误丢 blocking 主体。
export function dedupeStateModifierPhrases(prompt) {
  if (!prompt || typeof prompt !== 'string') return prompt
  const counts = new Map()
  for (const p of extractStatePhrases(prompt)) {
    const key = bodyPartRoot(p) || p
    counts.set(key, (counts.get(key) || 0) + 1)
  }
  const overdup = new Set([...counts.entries()].filter(([, n]) => n >= 3).map(([k]) => k))
  if (!overdup.size) return prompt

  const segments = splitSegments(prompt)
  const seenKeys = new Set()
  let anyDeleted = false
  const kept = []
  for (const seg of segments) {
    const s = seg.text
    const sentencePhrases = extractStatePhrases(s).filter(p => {
      const k = bodyPartRoot(p) || p
      return overdup.has(k)
    })
    if (sentencePhrases.length === 0) {
      kept.push({ ...seg })
      continue
    }
    const sentenceKeys = [...new Set(sentencePhrases.map(p => bodyPartRoot(p) || p))]
    let cleaned = s
    for (const key of sentenceKeys) {
      if (seenKeys.has(key)) {
        const phrasesToDelete = sentencePhrases.filter(p => (bodyPartRoot(p) || p) === key)
        for (const p of phrasesToDelete) {
          const re = new RegExp(p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')
          cleaned = cleaned.replace(re, '')
          anyDeleted = true
        }
      } else {
        seenKeys.add(key)
      }
    }
    cleaned = cleaned
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/\s+([.;,!?])/g, '$1')
      .replace(/,\s*,+/g, ',')
      .replace(/,\s*\./g, '.')
      .replace(/^\s+|\s+$/g, '')
    if (cleaned) kept.push({ text: cleaned, delim: seg.delim })
  }
  if (!anyDeleted) return prompt
  // 不再逐个补句末句号：分隔符已原样带回，原文没句号的（如 `N/A`、非 ASCII 尾段）保持原样，
  // 补句号只会造出破句。全局只做空白与"标点前空格"的收尾清理。
  return joinSegments(kept)
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([.;,!?])/g, '$1')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/^\s+/gm, '')
}

// 部位染情命中即清（不限重复次数）——比 dedupe 更源头，连首次也删。
// 用于编译期 compiled_prompt + DB 层英文字段：部位染情（部位词 + 状态词共现）会被视频模型
// 当形态指令重画（seg212 实证："ear tips red" 仅 1 次即致耳朵红毛球）。
// 只删"部位词 + (过程词|形态偏移词) 共现"的子串（ears flattened / ear tips flushed），
// 不删 STATE_MODIFIER_KEYWORDS 单命中的纯程度副词（slightly bluish / faintly visible 是
// 合法程度描述，无部位词不构成部位染情；交给 dedupe ≥3 去重处理）。避免误伤 119/130 镜。
// ★动作性部位短语白名单（2026-11-08 段451 实证）："mouth slightly open" 是**姿态动作**
//（台词镜口型硬约束要求的合法状态），不是染情——被删后 goal_en 剩 "holds its open"，
// 名词中心语蒸发成残句，出片嘴部动作丢失。同族 "ears angled backward" 是受控朝向动作，
// 与染情词 flush/redden 性质不同，一并保真。判定先剥白名单短语再跑染情清洗。
const STATE_ACTION_PHRASES = [
  /\b(?:small\s+)?mouth\s+(?:slightly\s+)?(?:open|opens|opened|parted|parting|closing|moves|moving)\b/gi,
  /\bmouths?\s+(?:stay|stays|held|hold|holds|helds?|remain|remains)\s+(?:slightly\s+)?open\b/gi,
  /\b(?:both\s+)?ears?\s+(?:angled|angle|angles|tilted|tilt|tilts|perk|perks|perked|twitch|twitches|twitching|droop|droops|flattens? (?:down|against)|press(?:es|ed)? (?:down|flat))\b/gi,
]
function protectActionPhrases(text) {
  const stash = []
  let out = text
  for (const re of STATE_ACTION_PHRASES) {
    out = out.replace(re, (m) => {
      stash.push(m)
      return `\u0000${stash.length - 1}\u0000`
    })
  }
  return { out, restore: (s) => s.replace(/\u0000(\d+)\u0000/g, (_, i) => stash[Number(i)] ?? '') }
}
export function stripStateModifiers(text) {
  if (!text || typeof text !== 'string') return text
  const { out: guarded, restore } = protectActionPhrases(text)
  const en = guarded.replace(/[^a-zA-Z\s]/g, ' ').trim().split(/\s+/).filter(Boolean)
  const phrases = new Set()
  for (let i = 0; i + 3 <= en.length; i++) {
    const phrase = en.slice(i, i + 3).join(' ').toLowerCase()
    // 部位词 + (过程词 或 形态偏移词) 共现才删——纯程度副词（slightly/faintly）单命中不删
    if (STATE_BODY_PARTS_RE.test(phrase) && (STATE_PROCESS_WORDS_RE.test(phrase) || STATE_MODIFIER_RE.test(phrase))) {
      phrases.add(phrase)
    }
  }
  if (!phrases.size) return text
  let result = guarded
  for (const p of phrases) {
    const re = new RegExp(p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')
    result = result.replace(re, '')
  }
  return restore(result)
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([.;,!?])/g, '$1')
    .replace(/,\s*,+/g, ',')
    .replace(/,\s*\./g, '.')
    .replace(/^\s+|\s+$/g, '')
}
