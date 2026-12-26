// 风格与引用词表 · 单一事实源（2026-10-07 W2 一致性治理）
//
// 本模块是三类词表的唯一权威源，下游全部 import、禁止各自维护：
//   1. 锚类素材的合法引用形态（别名表）——增强稿/自建稿引用锚图时的 @词 必须命中本表
//   2. 画风登记词表（按族分组）——风格预设落库的混搭检测、增强稿风格词白名单共用
//   3. 资产引用归一——分镜校验与出片翻译共用的「别名/集合指代 → 规范资产名」入口
//
// 背景（W2 事故）：1168/1169 两镜增强稿对同一画风锚分别写出 photorealistic 与
// soft painterly 互相矛盾的登记词；1169 增强稿引用已被预算摘除的 @雪山窄道 形成死引用。
// 根治手段 = 词表收口 + 编译期校验，而不是相信 LLM 的自觉。

// ── 1. 锚类素材合法引用形态 ──────────────────────────────────────────────
// key = ref.kind；value = 该锚在提示词中的合法 @引用词（中英都收，小写比对）。
// 增强稿/自建稿引用锚图时，@词 经 normalizeAnchorRef 归一后必须能落到其中之一。
export const ANCHOR_REF_ALIASES = {
  continuity: ['上一镜尾帧', 'previous shot final frame', 'previous shot tail frame', 'continuity', '尾帧锚'],
  endframe: ['末帧', '目标末帧', 'target last frame', 'end frame', 'final frame target'],
}

// kind → 默认展示名（brief 组装与校验报错共用）
export const ANCHOR_DEFAULT_LABEL = {
  continuity: '上一镜尾帧',
  endframe: '目标末帧',
}

// 把提示词里出现的 @词 归一成锚 kind；非锚词返回 null。
export function matchAnchorRef(word) {
  const w = String(word || '').trim().toLowerCase()
  if (!w) return null
  for (const [kind, aliases] of Object.entries(ANCHOR_REF_ALIASES)) {
    for (const a of aliases) {
      if (w === a.toLowerCase()) return kind
    }
  }
  return null
}

// ── 2. 画风登记词表（按族分组）───────────────────────────────────────────
// 同族词=同一画风登记；一个风格预设的正文（禁项段除外）只允许命中一个族。
// 增强稿白名单同源：稿中出现的风格登记词必须在「项目预设命中的族 ∪ 禁项语境」内。
export const STYLE_REGISTER_FAMILIES = {
  watercolor: ['水彩', 'watercolor', '水彩手绘', '水彩薄涂'],
  gouache: ['水粉', 'gouache'],
  ink: ['水墨', 'ink wash', '水墨动画', '浮世绘', 'ukiyo-e'],
  oil: ['油画', 'oil painting', '厚涂', 'impasto', 'oil-impasto'],
  photoreal: ['照片写实', '照片级', '写实', 'photorealistic', 'photoreal', 'live-action', '实拍', 'hyperreal', 'hyper-realistic'],
  cgi3d: ['3d', '3d渲染', 'cgi', '三维', 'three-dimensional', '低多边形', 'low poly', '塑料质感'],
  cel: ['赛璐璐', 'cel shading', 'cel-shaded', '平涂'],
  pixel: ['像素', 'pixel art', '像素风'],
  clay: ['黏土', 'claymation', '定格'],
  chibi: ['q版', 'chibi', 'sd角色', '二头身'],
  lineart: ['线稿', 'line art', '线稿风', '白描'],
  vector: ['矢量', '扁平矢量', 'flat vector', '扁平插画'],
}

// 采集文本命中的画风族（去重、小写比对）。返回 ['watercolor', 'cgi3d', ...]
export function hitStyleFamilies(text, { excludeForbiddenContext = false } = {}) {
  const t = String(text || '').toLowerCase()
  if (!t) return []
  const hits = new Set()
  for (const [family, words] of Object.entries(STYLE_REGISTER_FAMILIES)) {
    for (const w of words) {
      const wl = w.toLowerCase()
      if (!t.includes(wl)) continue
      // 命中位置若处于「禁止/never/no」否决语境且调用方要求排除禁项 → 不计
      if (excludeForbiddenContext) {
        const idx = t.indexOf(wl)
        const window = t.slice(Math.max(0, idx - 24), idx + wl.length + 8)
        if (/禁|never|not |no |without|不得|不允许/.test(window)) continue
      }
      hits.add(family)
      break
    }
  }
  return [...hits]
}

// ── 3. 资产引用归一 ─────────────────────────────────────────────────────
// 分镜 actionNote/description 与出片编译共用的引用归一：
//   · 集合指代展开需要调用方提供资产清单（本模块只做单名归一）
//   · 归一口径与 assetPipeline.assetNameKey 一致（空白/全半角标点不敏感）
export function normalizeAssetRef(name) {
  return String(name || '').replace(/[\s，。！？、,.\s]/g, '').toLowerCase()
}

// 常见别名→规范名映射按项目维护（当前集4实证：actionNote 里「白熊」指大白熊、
// 「两只小团子」指 一二+布布）。这是【项目级数据】，不该写死在代码里——
// 由调用方把「别名→规范名」映射传入；本函数只做归一与查表。
export function resolveRefAlias(name, aliasMap = null) {
  const key = normalizeAssetRef(name)
  if (!aliasMap) return { key, canonical: String(name || '').trim() }
  for (const [canonical, aliases] of Object.entries(aliasMap)) {
    if (normalizeAssetRef(canonical) === key) return { key: normalizeAssetRef(canonical), canonical }
    for (const a of aliases || []) {
      if (normalizeAssetRef(a) === key) return { key: normalizeAssetRef(canonical), canonical }
    }
  }
  return { key, canonical: String(name || '').trim() }
}

// ── 4. 风格预设结构解析（八段式）────────────────────────────────────────
// 八段式段落标签（渲染方式/线条/上色/光影/材质质感/色彩基调/氛围气质/禁项）。
// 结构化预设可被 compactVideoStyle 压成视频编译用的短行；非结构化（旧散文）返回 null。
export const STYLE_SECTION_LABELS_V2 = ['渲染方式', '线条', '上色', '光影', '材质质感', '色彩基调', '氛围气质', '禁项']

// 段落标签的英文写法（2026-10-09）：词表取自全库预设 prompt_en 的**实际写法**，不是凭经验杜撰。
// 背景（2026-10-09 二次核实修正）：英文生产线（stylePromptEn.js）产出的是英文标签，而旧解析器
// 只认中文标签 → parseStyleSections(promptEn) 恒为 null。旧 compactVideoStyle 里有
// else-if(zh) 中文回退分支——吉卜力的中文八段式可解析，故实际生产行为是**中文紧凑行直通
// 英文生产 prompt**（已出片 5 镜实证：「a single art register — 手绘二维动画水彩风，…严格禁止：…」，
// 英文锚句+中文正文混排）。本修复删掉该中文回退分支、加英文标签别名表，画风行恢复纯英文。
// （首版注释曾误判为「truncateStyle 300 硬截断丢禁项」——那是对兜底链的推演，非实际路径。）
const SECTION_LABEL_ALIASES = {
  渲染方式: ['rendering', 'render style'],
  线条: ['linework', 'line work'],
  上色: ['coloring', 'colouring'],
  光影: ['lighting'],
  材质质感: ['texture', 'material'],
  色彩基调: ['palette', 'color palette', 'colour palette'],
  氛围气质: ['mood', 'atmosphere'],
  禁项: ['forbidden'],
}

// 归一后的「标签 token → 规范段名」查找表：中英同表，**精确匹配（非子串）**。
// 精确匹配是硬要求：库里另有「光影关键词 / 色彩关键词 / 材质关键词」这类资产图专用标签，
// 若按子串匹配会被误当成「光影 / 色彩基调 / 材质质感」，直接改变生图提示词的组装结果。
const SECTION_LABEL_LOOKUP = (() => {
  const m = new Map()
  for (const canonical of STYLE_SECTION_LABELS_V2) m.set(canonical.toLowerCase(), canonical)
  for (const [canonical, aliases] of Object.entries(SECTION_LABEL_ALIASES)) {
    for (const a of aliases) m.set(a.toLowerCase(), canonical)
  }
  return m
})()

// 扫描「句首/段首的 标签：」位置。边界只认 行首/换行/。/；/;/句点，**不认逗号**（避免正文误命中）。
// 英文预设是单行文本、段落之间靠 ". " 分隔，故句点必须在边界集合里。
const SECTION_LABEL_SCAN_RE = /(?:^|[\n。；;.]\s*)([^：:\n]{1,24}?)\s*[：:]/g

export function parseStyleSections(prompt) {
  const text = String(prompt || '')
  if (!text) return null
  const found = []
  SECTION_LABEL_SCAN_RE.lastIndex = 0
  let m
  while ((m = SECTION_LABEL_SCAN_RE.exec(text))) {
    const canonical = SECTION_LABEL_LOOKUP.get(String(m[1] || '').trim().toLowerCase())
    if (!canonical) continue
    const bodyStart = m.index + m[0].length
    found.push({ canonical, labelStart: bodyStart - 1 - String(m[1]).trim().length, bodyStart })
  }
  if (!found.length) return null
  found.sort((a, b) => a.labelStart - b.labelStart)
  // 只保留真正的段标签：同一位置取先到者；落在上一段正文内的（正文里提到段名）一律丢弃
  const picked = []
  for (const f of found) {
    const last = picked[picked.length - 1]
    if (last && (f.labelStart === last.labelStart || f.labelStart < last.bodyStart)) continue
    picked.push(f)
  }
  if (picked.length < 5) return null
  const sections = {}
  picked.forEach((p, i) => {
    const end = i + 1 < picked.length ? picked[i + 1].labelStart : text.length
    const body = text.slice(p.bodyStart, end).trim().replace(/^[。；;\s]+/, '').replace(/[。\s]+$/, '')
    if (body && !sections[p.canonical]) sections[p.canonical] = body
  })
  return Object.keys(sections).length >= 5 ? sections : null
}

// 取 max 字符以内、断在子句边界（, ; 破折号 句点）的最长完整前缀——绝不产出半截子句。
function firstClause(s, max) {
  let v = String(s || '').trim()
  if (!v) return ''
  // 破折号后是「never 3D, never photorealistic, never oil-impasto」这类否定列举，
  // 与「禁项」段语义重复；出片登记行只需寄存器名，故从破折号处截断，
  // 避免切出 "— never 3D." 这种半截否定列举（比不切更难读）。
  const dash = v.search(/\s+[—–]\s+/)
  if (dash > 0) v = v.slice(0, dash).trim()
  if (v.length <= max) return v
  const head = v.slice(0, max)
  const cut = Math.max(
    head.lastIndexOf(', '), head.lastIndexOf('; '),
    head.lastIndexOf(' — '), head.lastIndexOf('. '),
  )
  return (cut >= Math.floor(max * 0.4) ? head.slice(0, cut) : head).trim()
}

// ── 4.5 画风文本里的镜头语言剥离（2026-11-06 段442 实证根治）─────────────
// 事故链（三段都有实证，不是推演）：
//   ① 数据：老预设是逗号分隔短语串（如「豆豆眼Q版」286 字符），没有八段式标签
//      → parseStyleSections 返回 null → compactVideoStyle 返回 null。
//   ② 代码：compileShot 的散文兜底分支是 truncateStyle(pickEnglish(stylePromptEn), 300)，
//      而该预设 286 字符 < 300，**整条全文原样进视频 prompt**，结尾正是
//      「... sticker texture, full body shot, solid color background style」。
//      已用真实编译产物核对（generated/seg442_review/prompt-seg442-fixed.txt）。
//   ③ 后果：画风行声明「全身 + 纯色背景」，与镜级 shot_type（近景）和真实场景图同时出现，
//      模型两边都听 → 同段内一镜半身、一镜全身；纯色背景还和客厅场景直接打架。
// 行业分工依据：画风归美术指导（线条/上色/材质/光影/色彩/氛围），景别机位归摄影指导；
// 所以这些词本来就不该出现在画风声明里，剥离后画风语义不损。
// 剥离只在**视频**画风行做（生图不剥：资产图要全身、要纯底，那是它的正确语法）。
// 只删镜头语言，绝不动画风固有特征（浮世绘的 flat color、厚涂的 three-dimensional
// tactile quality、剪影的 silhouette 都不是镜头语言，删了就是毁画风）。
const SHOT_LANGUAGE_PATTERNS = [
  // 景别（含「full body silhouette」这种混合短语：只删 full body，留住 silhouette）
  /\bfull[\s-]?body\s+(?=silhouette\b)/gi,
  // 「half-body or full-body view」这类并列必须先整段吃掉：否则删掉 full-body view 后
  // 会留下「half-body or」这种断句残渣（#60 定格动画实测）。
  /\bhalf[\s-]?body\s+or\s+full[\s-]?body\s+(?:shots?|views?|compositions?|portraits?)\b/gi,
  /\b(?:extreme\s+)?(?:full[\s-]?body|half[\s-]?body)\s+(?:shots?|views?|compositions?|portraits?)\b/gi,
  /\b(?:medium[\s-]?close[\s-]?up|medium|close[\s-]?up|wide|long|establishing|master)\s+(?:shots?|views?|compositions?|portraits?)\b/gi,
  /\b(?:extreme\s+)?close[\s-]?up\b/gi,
  // 机位角度 / 运镜
  /\b(?:low|high|eye[\s-]?level|dutch|canted)[\s-]?angle(?:d)?\s+(?:shots?|action\s+shots?|tracking\s+shots?|views?|sculptural\s+shots?)/gi,
  /\b(?:low|high|eye[\s-]?level|dutch|canted)[\s-]?angle(?:d)?\b/gi,
  /\beye[\s-]?level\b/gi,
  /\b(?:tracking|dolly|crane|handheld|static|panning|tilt)\s+shots?\b/gi,
  /\bmacro\s+lens\b/gi,
  /\bisometric\s+views?\b/gi,
  /\bCCTV\s+perspective\b/gi,
  /\bsurveillance\s+camera\s+composition\b/gi,
  /\bcamera\s+(?:positions?|angles?|movements?|framing)\b/gi,
  // 镜头焦段 / 景深 / 画幅（均由镜级与平台决定，画风不得声明）
  /\b(?:wide|telephoto|macro|long)[\s-]?angle\s+lens\b/gi,
  /\bwide[\s-]?angle\b/gi,
  /\bshallow\s+depth\s+of\s+field\b/gi,
  /\bwide\s+aspect\s+ratio\b/gi,
  // 「composition with negative space」「black or dark background」这类并列式：必须**排在
  // 通用 composition 规则之前**整段吃掉。反例实测：#62/#155 先被 `symmetrical composition`
  // 删掉主语，只剩 `with negative space` 悬空；#93 先被 `dark background` 删掉，只剩 `black or`。
  /\b[a-z-]+\s+composition\s+with\b[^,.;]*/gi,
  /\bblack\s+or\s+dark\s+backgrounds?\b/gi,
  /\b(?:stable|consistent)\s+model\s+reusability\b/gi,
  /\bclean\s+minimal\s+(?:two-tone\s+)?gradient\s+background\b/gi,
  // 构图与版式（封面/分镜稿/图鉴版式，都不是剧集镜头）。
  // 白名单而非「任意词 + composition」：material composition（材质构成）、
  // color composition（配色构成）是画风固有描述，被正则吞掉就是毁画风。
  /\b(?:centered\s+balanced|dynamic\s+storyboard|keyframe|minimalist\s+negative\s+space|clean|graphic|schematic|technical\s+illustration|deep\s+perspective|candid\s+documentary|detached\s+documentary|symmetric(?:al)?|balanced|cinematic|formal|suspenseful|uneasy|unsettling|character[\s-](?:centric|centered)|dramatic|oppressive|elegant|free|front[\s-]?facing|simple|structured|open\s+spatial|poster(?:[\s-]?like)?|dramatic\s+panel|experimental\s+picture\s+book|storybook\s+spread|long\s+scroll|flat\s+(?:decorative|patchwork)|three-dimensional\s+frontal|frontal\s+illustration|minimalist\s+(?:flat\s+geometric|high\s+contrast)|strong\s+flat\s+decorative)\s+composition\b/gi,
  /\bcover\s+composition\b/gi,
  /\bpanel\s+layout\b/gi,
  // 3D 资产转盘展示语法（角色资产库用语，不是剧集镜头）
  /\bcharacter\s+turntable(?:\s+views?)?\b/gi,
  /\basset\s+showcase(?:\s+compositions?)?\b/gi,
  /\b(?:studio\s+)?display\s+stand(?:\s+background)?\b/gi,
  /\bmodel\s+reusability\b/gi,
  /\bturntable\s+views?\b/gi,
  // 背景硬编码（场景由场景图权威决定，画风不得锁底色）。
  // `black background with fine white line art` 这类必须连 with 一起吃掉，
  // 否则会留下「with fine white line art」这种断句（#121 实测）。
  /\b(?:solid[\s-]?color|plain|neutral|clean\s+white|white|black|dark|grey|gray|two-tone\s+gradient|aurora|gradient)\s+backgrounds?\s+(?:with|featuring)\b/gi,
  /\bon\s+(?:a\s+)?(?:solid[\s-]?color|plain|neutral|white|black|dark|pure\s+white)\s+background\b/gi,
  /\b(?:solid[\s-]?color|plain|neutral|clean\s+white|white|black|dark|grey|gray|two-tone\s+gradient|aurora|gradient)\s+backgrounds?\b/gi,
]

// 删完短语后清理残渣：空片段、双逗号、句首/句尾悬空标点。
// 还要丢掉「被删得只剩镜头名词」的孤立片段：`eye-level shots` 删掉 eye-level 后
// 剩下的 `shots` 没有语义，`empty wide-angle shot` 剩下的 `empty shot` 同样没有——
// 留着反而是「画风要求拍镜头」的噪音。允许 0–3 个修饰词前缀，覆盖
// `action shots` / `high contrast background` / `abstract paper background` /
// `cinematic character showcase composition` 这几种实际写法（全部取自库内原文）。
// portraits 刻意**不在**名词列表里：`bright elegant aristocratic portrait`（#9 巴洛克）
// 是画作题材描述，不是镜位指令，删了就是毁画风；真正的景别 portrait 由上方
// `medium close-up portraits` 等主规则覆盖。
// `asset` 单独列出：#72 的 `asset display stand, neutral background` 删完会剩孤立的 asset。
const ORPHAN_SHOT_NOUN = /^(?:[a-z][a-z-]*\s+){0,3}(?:shots?|views?|compositions?|backgrounds?|framings?|angles?)$/i
const ORPHAN_TOKEN = /^(?:asset|assets|shot|view|frame|angle|with|or|and|of|in|on|to)$/i
function tidyStyleText(s) {
  return String(s || '')
    // 分片同时认逗号/分号/句号：`suspenseful composition. Cold grayscale palette` 是
    // 句号分隔的两片（#39 实测），只按逗号切会让后一片整段躲过清理。
    .split(/\s*[,;]\s*|\.\s+/)
    .map((seg) => seg.replace(/\s{2,}/g, ' ').replace(/^[\s,;.]+|[\s,;.]+$/g, '').trim())
    // 兜底：短语被删后可能悬空一个连词（`macro lens with` → `macro lens`），一并清掉；
    // 也可能整片以连词开头（`character-centric composition with sharp silhouettes` 删掉
    // 前半后剩 `with sharp silhouettes`，而 sharp silhouettes 是画风词必须留住）→ 只去连词。
    .map((seg) => seg.replace(/\s+(?:with|or|and|of|in|on|to)$/i, '').replace(/^(?:with|or|and|of|in|on|to)\s+/i, '').trim())
    .filter((seg) => seg && !ORPHAN_SHOT_NOUN.test(seg) && !ORPHAN_TOKEN.test(seg))
    .join(', ')
    .replace(/\s{2,}/g, ' ')
    .replace(/,\s*,/g, ',')
    .replace(/\s+([.;,])/g, '$1')
    .replace(/^[,;\s]+|[,;\s]+$/g, '')
}

// 剥离画风声明中的镜头语言。返回值仍是画风文本，只是不再指挥镜位与背景。
// minLen 保护：剥完不足 minLen 时原样返回，避免产出半截画风（正常画风声明用默认 24）。
// 但「短名兜底」场景必须传 minLen: 0——`shallow depth of field` 这类整条就是镜头语言的
// 短语，剥完应为空并由调用点退回中性锚，而不是回退成一个假的画风名（#6 失焦美学）。
export function stripShotLanguage(styleText, { minLen = 24 } = {}) {
  const src = String(styleText || '').trim()
  if (!src) return ''
  let out = src
  for (const re of SHOT_LANGUAGE_PATTERNS) out = out.replace(re, ' ')
  out = tidyStyleText(out)
  return out.length >= minLen ? out : (minLen > 0 ? src : '')
}

// 中文侧剥离（2026-11-06 同一根因，第二个入口）：中文预设用的是「镜头关键词：」「环境关键词：」
// 这类标签，**不属八段式**（八段式只认渲染方式/线条/上色/光影/材质质感/色彩基调/氛围气质/禁项），
// 所以 parseStyleSections 返回 null → zhStyleCompact 返回 '' → 落到 truncateStyle(中文全文)。
// 实测项目当前画风「豆豆眼Q版」的中文原文就写着「镜头关键词：Q版全身展示」「环境关键词：纯色背景」，
// 且全文约 180 字 < 300，整条原文进**提示词增强的中文 brief**——增强 LLM 会把「全身展示」译成
// full body shot 写进英文稿（1168 事故同型：LLM 读到什么就写什么）。故中文侧同样要剥。
const ZH_SHOT_LANGUAGE_PATTERNS = [
  // 镜头类关键词整段删除（整段都是镜位语言，无保留价值）
  /(?:镜头|景别|机位|机位角度|运镜|构图|版式|画幅)关键词\s*[：:][^。]*(?:。|$)/g,
  // 环境/背景类关键词只删**标签**，不整段吞：「环境关键词：纯色背景、生成时需要把风格落实到
  // 角色造型、服装材质、神态动作、背景空间和整体画面气质中」里的后半句是有用的元指令，
  // 整段删掉会削弱画风落实要求（实测原文如此）。背景词由下方规则单独清。
  /(?:环境|背景|底色)关键词\s*[：:]\s*/g,
  // 散落的中文镜位词（含「Q版全身展示」这类组合）
  /(?:Q版)?(?:全身|半身|大特写|特写|近景|中景|远景|全景)(?:展示|镜头|构图|画面)?/g,
  /纯色背景|单色背景|白色背景|黑色背景|深色背景|浅色背景|渐变色?背景|中性背景|干净背景/g,
  /(?:低|高|平)角度(?:镜头|拍摄)?|俯拍|仰拍|正面平视/g,
  /微距镜头|浅景深|大光圈|广角镜头|广角|长焦/g,
]
export function stripShotLanguageZh(styleText) {
  const src = String(styleText || '').trim()
  if (!src) return ''
  let out = src
  for (const re of ZH_SHOT_LANGUAGE_PATTERNS) out = out.replace(re, '')
  out = out
    .replace(/[。；]{2,}/g, '。')
    .replace(/[、，,]{2,}/g, '、')
    .replace(/^[。；、，\s]+|[。；、，\s]+$/g, '')
    .replace(/([。；])\s*(?:[、，,])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim()
  return out.length >= 20 ? out : src
}

// 视频编译用的紧凑风格行：画风登记（渲染方式首句）+ 禁项（全量）。
// 预算考量：全量八段约 560/1040 字符，视频稿里放不下也不需要——
// 视频稿要的是「登记寄存器 + 最高优先级禁项」，资产图才吃全量
//（生图没有跨镜参考图兜底，必须一次画对；出片有画风锚参考图承载外观）。
// 省下的 6 段（线条/上色/光影/材质/色彩/氛围，合计约 660 字符）正是 7000 硬上限下
// 最该让给「空间关系/动作时间轴」的预算——那部分没有任何图片能兜底。
// 中文预设不得进英文生产 prompt（2026-10-09 修复）：en 不可达时返回 null，
// 由调用点的现成英文兜底（compileShot 的 pickEnglish 截断 / styleLabelEn）接管。
const VIDEO_STYLE_RENDER_CAP = 70
export function compactVideoStyle(prompt, promptEn) {
  const en = parseStyleSections(promptEn)
  if (!en) return null
  const parts = []
  // 渲染方式首句同样要剥镜头语言：八段式预设里也有「4K cinematic, low-angle wide shot」
  // 这类混写（见 stripShotLanguage 注释）。禁项段不剥——「严禁出现特写」是合法禁令。
  const render = firstClause(stripShotLanguage(en['渲染方式']), VIDEO_STYLE_RENDER_CAP)
  if (render) parts.push(render.replace(/\s+animation$/i, '').replace(/[.,;]+$/, ''))
  const forbidden = String(en['禁项'] || '').trim().replace(/[。\s]+$/, '')
  // 视频稿只需要最高优先级禁项；完整禁项留在画风预设里，避免把 350–500 词正文预算
  // 被重复的否定清单吃掉。全局文字/水印/光效纪律由编译器的单一短块承载。
  if (forbidden) {
    const cap = forbidden.slice(0, 50)
    const boundary = cap.lastIndexOf(',')
    const clipped = (boundary > 20 ? cap.slice(0, boundary) : cap.replace(/\s+\S*$/, '')).trim()
    const compactForbidden = clipped
      .replace(/\b3D rendering\b/gi, '3D')
      .replace(/\bor plastic look\b/gi, 'plastic look')
    if (compactForbidden) parts.push(`Forbidden: ${compactForbidden}`)
  }
  return parts.length ? parts.join('. ') : null
}

// ── 5. 风格预设落库质量校验（W2）────────────────────────────────────────
// 「画风声明过薄能合法入库」是本次事故的制度性根因（约 20 个 54~119 字预设）。
// 返回错误文案（拒收）或 null（通过）。
export function validateStyleDeclarationQuality(prompt) {
  const text = String(prompt || '').trim()
  if (!text) return '请填写风格提示词'
  const sections = parseStyleSections(text)
  if (sections) {
    const n = Object.keys(sections).length
    if (n < 4) return `八段式声明至少需要 4 个可解析段落（当前 ${n} 段）。段落标签：${STYLE_SECTION_LABELS_V2.join('/')}`
    if (!sections['禁项']) return '八段式声明必须包含「禁项：」段落（列出本画风禁止出现的元素与渲染方式）'
  } else if (text.length < 300) {
    return `风格声明过薄（${text.length} 字符 < 300）：画风锁不住就会跨镜漂移（W2 事故实证）。请按八段式扩写（渲染方式/线条/上色/光影/材质质感/色彩基调/氛围气质/禁项），或至少写满 300 字并包含禁项`
  } else if (!/禁止|避免|不要|never|forbidden/i.test(text)) {
    return '风格声明缺少禁项约束（需包含「禁止…」式否定条款，如：禁止照片写实、禁止3D渲染）'
  }
  const families = hitStyleFamilies(text, { excludeForbiddenContext: true })
  if (families.length > 1) {
    return `一个画风预设只能声明一种画风登记，检测到混搭：[${families.join('、')}]。请拆分或统一（禁项段中提及其它画风不受限）`
  }
  return null
}
