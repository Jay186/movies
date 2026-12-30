// 出片投喂前门禁（feed gate · 2026-10-23）
// 定位：Skill 要求「稿子写完后、投喂之前，对最终投喂稿跑一遍机检」。平台此前这一步完全空着——
//       86 条护栏只在分镜态（中文）跑，编译成 H3 英文稿后再无人检查，而英文稿才是真正喂给模型的。
//
// 边界（重要，别越界加码）：
//   · 只判「编译期才会产生、中文态查不到」的问题；中文态已有判据的不在这里重跑
//     （重跑会把分镜页质检条原样复制一份到告警面板，用户看到同一条问题两遍）。
//   · H3 没有独立 negative 槽，官方做法就是把负面约束写进正文（config.video.h3GlobalNegativeBlock
//     与 Director guidance 首句都是成片的否定句）。这是格式要求不是病——所以**不做「裸禁令」判据**，
//     判据跑之前必须先把这几块固定注入文本剥离（见 STRIP_BLOCKS）。
//   · 全部 WARN 级、只报不拦。拦错一次 = 用户白等几十秒 + 无从下手。
import { config } from '../config.js'
import { recordAlert } from './alerts.js'

export const FEED_GATE_SOURCE = 'feedGate'

// H3 六段骨架的段头（缺失 = 结构不完整，模型可能只读到半截稿）
const REQUIRED_SECTIONS = [
  'subject_definitions:',
  'summary:',
  'retention_analysis:',
  'detailed_description:',
  'overall_soundscape:',
  'non_diegetic_music:',
]

// H3 实测：并列主体句式会把同一主体的手与脸渲染成两张脸（H12b）
// alongside 收窄（2026-11-08 ep47 误报实证）：裸 alongside 会命中单主体部位罗列
// （"its short limbs … complete its form, alongside a small white round tail"——尾巴不是
// 第二主体）。只有 alongside 后面紧跟另一主体（<Subject N> / a second|other|another X）
// 才是并列主体句式。
const SHARED_FRAME_EN = [
  /\bin the same frame\b/i,
  /\bin one frame\b/i,
  /\balongside\s+(?:<subject\s+\d+>|(?:a|an|the)\s+(?:second|other|another)\b)/i,
  /\btogether with\b/i,
  /\bboth\s+\w+\s+and\s+\w+\s+appear\b/i,
]

// 悬空部位只拦「不定冠词 + 单数部位」（H12c）：a hand / an eye 可能凭空造出肢体。
// 不再扫描所有无所有格部位词——in both front paws / the two round ears / Its fur …
// 都是正常英文，按旧口径几乎必然误报。
// (?![\w-]) 排除 eye-level / hand-drawn 等连字符复合词（\b 会把连字符当词边界误中 eye/hand）；
// hem/sleeve 补衣物局部归属检查，仍只发 WARN 不阻断。
const BODY_PART_EN = /\b(?:a|an)\s+(?:[\w'-]+\s+){0,2}(hand|face|foot|arm|leg|eye|ear|paw|tail|hem|sleeve)(?![\w-])/gi
// 复合名词豁免（2026-11-08 ep47 实证误报）：「a foot bath（足浴）」里 foot 是修饰语，
// 不是部位。这类「部位词作定语 + 物体名词」是英语固定复合词，扫描前先剥掉。
// 只收英语构词层面的通用复合物名词，不收任何业务词。
const COMPOUND_BODY_MODIFIER_EN = /\b(?:a|an)\s+(?:[\w'-]+\s+){0,2}(?:foot\s+baths?|foot\s+rests?|foot\s+stools?|hand\s+towels?|hand\s+creams?|hand\s+rails?|eye\s+shadows?|eye\s+drops|eye\s+masks?|eye\s+creams?|arm\s+chairs?|leg\s+rests?|face\s+masks?|face\s+creams?|face\s+powders?|ear\s+drops)\b/gi
// 归属可以是代词、任意 's 所有格、或同句已点名的 <Subject N>（2026-11-08 ep47 实证：
// "<Subject 1> appears as a light-brown bear dumpling with … a continuous light-brown face"
// 句句有主，但 <Subject N> 不在归属词表里 → 误报三连）。按**同一句内前文**判断，允许自然语序：
// its two round ears / her left hand / Yi Er's paw pads / Its fur … the two round ears 都有主。
const OWNER_IN_SENTENCE_EN = /\b(?:(?:her|his|its|their)|[\w'-]+(?:'s|’s))\b|<subject\s+\d+>/i

// 摄影机理论废话：稀释动作权重，出片出现怪异微晃（C20m）
const CAMERA_THEORY_EN = [
  /\bfocal plane\b/i,
  /\bbreathing micro[- ]?movement\b/i,
  /\bmm[- ]level\b/i,
  /\brack focus drift\b/i,
  /\baperture simulation\b/i,
]

// 道具自带光效：模型给道具加发光描边，塑料感（C20d）
const PROP_GLOW_EN = /\b(glowing|emits? light|radiant|luminescent)\b/i

// 判据跑之前要剥离的固定注入块：它们是平台按 H3 格式要求主动写进正文的，不是分镜内容。
// 不剥离会让摄影机/光效类判据 100% 误报在官方块上。
function stripBlocks() {
  return [
    String(config.video?.h3GlobalNegativeBlock || ''),
    String(config.video?.h3SegmentEndHoldBlock || ''),
    'no on-screen text, subtitles, watermark or logo',
  ].filter(Boolean)
}

function stripInjected(prompt) {
  let s = String(prompt || '')
  for (const b of stripBlocks()) {
    // 全局替换而非只剥第一处：段路径按段内去重开关可能把同一块注入多次，
    // 只剥一次会让残留那一份照常命中光效/摄影机类判据（冒烟用例实测）。
    if (b) s = s.split(b).join('')
  }
  for (const re of STYLE_DECLARATION_EN) s = s.replace(re, ' ')
  return s
}

// 画风声明句（2026-12-16 根治 FEED_SHARED_FRAME 误报）：编译器把画风预设正文嵌进固定声明句
// 注入出片稿，预设的「禁项」段天然全是禁令句——"mixing two or more art registers in one frame"
// 逐字命中 SHARED_FRAME_EN 的 in one frame。存量出片稿语料（ai_calls 存档 83 稿）实测：
// 命中 28 稿，全部来自这句话，分镜正文零命中。预设正文是画风数据不是分镜内容，与上面
// 几块同性质：语义判据前连外壳一起剥。外壳与 compileShot.js 的注入句式同形，改一处必须
// 同步另一处（剥离自检见 checkFeedPrompt）：
//   · 结构化预设：The target video must strictly follow a single art register — <画风>. Never mix art registers.
//   · 散文预设：  The target video is in a cinematic, <画风> style.
//   · summary 括注：… in the reference style (<画风短名，缺则画风全文>) …
//   · Context-IR 稿的画风句由模型自写（实测 "The target video is in a clean 2D hand-drawn …
//     illustration style …"），无固定结尾词，按「The target video is in …style…」整句剥。
const STYLE_DECLARATION_EN = [
  /The target video must strictly follow a single art register — [^]*?\. Never mix art registers\./g,
  /The target video is in a cinematic, [^]*? style\./g,
  /\bin the reference style \([^)\n]*\)/g,
  /The target video is in [^.\n]*?\bstyles?\b[^.\n]*\./g,
]
// 剥离自检用的声明句头：剥离后的正文里还能看到它 = 编译器模板已改、上面的镜像失效。
const STYLE_DECLARATION_HEAD_EN = /The target video (?:must strictly follow|is in a cinematic,)/

function parseCutTimes(prompt) {
  const times = []
  const re = /At\s+(\d+):(\d{2})\.(\d{3})/g
  for (const m of String(prompt || '').matchAll(re)) {
    times.push(Number(m[1]) * 60 + Number(m[2]) + Number(m[3]) / 1000)
  }
  return times
}

/**
 * 对一份编译好的 H3 出片稿跑投喂前机检。只返回命中项，不落库（落库由调用方决定时机）。
 * @returns {Array<{code:string, message:string}>}
 */
export function checkFeedPrompt(prompt) {
  const raw = String(prompt || '')
  if (!raw.trim()) return []
  const hits = []
  const push = (code, message) => hits.push({ code, message })

  // ── 结构门：六段骨架 ──
  const missing = REQUIRED_SECTIONS.filter((s) => !raw.includes(s))
  if (missing.length) {
    push('FEED_SECTION_MISSING', `出片稿缺少 H3 段头：${missing.join('、')}——模型可能只读到半截稿，请在分镜页重新同步英文版后重出`)
  }

  // ── 结构门：切点时间戳必须递增（倒挂 = 模型按错误顺序排镜）──
  const cuts = parseCutTimes(raw)
  for (let i = 1; i < cuts.length; i += 1) {
    if (cuts[i] <= cuts[i - 1]) {
      push('FEED_CUT_TIME_NOT_ASCENDING', `出片稿切点时间倒挂：第 ${i + 1} 个切点 ${cuts[i]}s ≤ 前一个 ${cuts[i - 1]}s——模型会按错误顺序排镜，请检查分镜时长`)
      break
    }
  }

  // ── 语义门：只判剥离固定注入块之后剩下的分镜内容 ──
  const body = stripInjected(raw)
  // 剥离自检：声明句头仍在 = 编译器模板已变、STYLE_DECLARATION_EN 镜像失效，语义判据会
  // 退回误报。这里出声，不静默降级（门禁本身仍只报不拦）。
  if (STYLE_DECLARATION_HEAD_EN.test(body)) {
    console.warn('[feedGate] 画风声明句剥离失效：剥离后正文仍含声明句头——compileShot.js 的声明句模板可能已变更，请同步 feedGate.js 的 STYLE_DECLARATION_EN')
  }

  for (const re of SHARED_FRAME_EN) {
    const m = body.match(re)
    if (m) {
      push('FEED_SHARED_FRAME', `出片稿出现并列主体句式「${m[0]}」——H3 会把两个主体渲染成两张脸；多人各写各的位置与朝向即可，不要用同框词收束`)
      break
    }
  }

  // 悬空部位只查 detailed_description 自由文本（2026-10-26）：subject_definitions 的
  // "small black dot eyes / face structure" 等角色身份描述本来就不要求 her/his 归属，
  // 全稿扫描会对平台自有模板近乎必中，告警失去意义。缺该段时结构门已报，此处不扫。
  const detail = raw.match(/detailed_description:\s*([\s\S]*?)(?=\n(?:overall_soundscape|non_diegetic_music):|$)/)
  const detailBody = stripInjected(detail ? detail[1] : '')
  let dangling = null
  // 先剥「部位词作定语」的复合名词（a foot bath 的 foot 不是部位），再扫悬空部位
  const scanBody = detailBody.replace(COMPOUND_BODY_MODIFIER_EN, ' ')
  for (const m of scanBody.matchAll(BODY_PART_EN)) {
    const sentenceStart = Math.max(
      scanBody.lastIndexOf('.', m.index),
      scanBody.lastIndexOf('\n', m.index),
      scanBody.lastIndexOf(';', m.index),
    ) + 1
    const before = scanBody.slice(sentenceStart, m.index)
    if (OWNER_IN_SENTENCE_EN.test(before)) continue
    dangling = m[0]
    break
  }
  if (dangling) {
    push('FEED_DANGLING_PART', `出片稿出现无归属部位词「${dangling}」——部位必须写明是谁的（her hand / his face），否则模型会凭空造出不属于任何角色的肢体`)
  }

  for (const re of CAMERA_THEORY_EN) {
    const m = body.match(re)
    if (m) {
      push('FEED_CAMERA_THEORY', `出片稿出现摄影机理论废话「${m[0]}」——这类词会稀释动作权重，出片易出现无意义微晃；改成可见的画面动作`)
      break
    }
  }

  const glow = body.match(PROP_GLOW_EN)
  if (glow) {
    push('FEED_PROP_GLOW', `出片稿出现道具光效描写「${glow[0]}」——模型会给道具加发光描边，塑料感；道具外观交给参考图，正文只写材质与形态`)
  }

  return hits
}

/**
 * 投喂前跑一遍门禁并落告警。全程 try/catch：门禁失败绝不能挡住出片。
 * @returns {Array<{code:string, message:string}>} 命中项（供日志与后续统计误报率）
 */
export function runFeedGate({ prompt, episodeId, shotId, shotNumber, unitLabel = '' }) {
  try {
    const hits = checkFeedPrompt(prompt)
    for (const h of hits) {
      recordAlert({
        episodeId,
        shotId: shotId ?? null,
        shotNumber: String(shotNumber || ''),
        source: FEED_GATE_SOURCE,
        level: 'warn',
        message: `${unitLabel ? `${unitLabel}：` : ''}${h.message}`,
        detail: `code=${h.code}`,
      })
    }
    if (hits.length) {
      console.warn(`[feedGate] ${unitLabel || `shot ${shotId}`} 命中 ${hits.length} 条：${hits.map((h) => h.code).join(', ')}`)
    }
    return hits
  } catch (e) {
    console.warn('[feedGate] 门禁异常（不阻断出片）:', e?.message)
    return []
  }
}
