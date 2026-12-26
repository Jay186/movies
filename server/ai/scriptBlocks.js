// 剧本场次切分（叶子模块 · 零依赖，可被 doubao.js / 校验器 / 路由同层引用）
//
import { isMetaLabel } from './scriptMetaLabelDefaults.js'
import { config } from '../config.js'

// 抽出来的唯一理由：`storyboardContractValidator.js` 需要按「场次块」比对话剧台词承接
// （SCRIPT_DIALOGUE_DROPPED）。该解析原先定义在 ai/doubao.js —— doubao 反过来 import 校验器，
// 校验器再 import doubao 就是循环引用。放叶子即可让生成路径与两条扫描路径共用同一份切分口径。
//
// 口径纪律：这三处必须同改，否则出现「生成时按 A 切、扫描时按 B 切」的幽灵差异。
//   ① 本文件（唯一实现）② ai/doubao.js（分场生成 + 提示词场次边界）
//   ③ ai/storyboardContractValidator.js（台词承接比对）

// 场次标题解析（2026-09-26 修复）：原正则有两处失配——① 要求行首即「场次」，遇 Markdown
// 标题（`### 场次 1：...`）全灭；② 要求「场次」与数字紧邻，遇「场次 1」（中间有空格）失配。
// 两者叠加导致 8 场剧本被判为"无分场标记"→ 退化成按段落瞎切块，场次一一对应约束整体失效。
export const SCENE_TITLE_RE = /^#{0,6}\s*场次\s*[一二三四五六七八九十\d]+\s*[：:]\s*(.+?)\s*#*\s*$/

// 行业标准场标（2026-10-27 双格式兼容）：
//   中文「1. 外景 熊猫馆玻璃围栏 日」；好莱坞「EXT. PARK - DAY」。
// 与平台「场次N：标题」并存识别。行业场标没有概括标题概念，title 取地点；
// film 标记供地点类判据区分——平台场标的 title 是概括词（如「期待与初见」），不能当地点。
const CN_FILM_SCENE_RE = /^\s*(\d+)\s*[.、．]\s*(?:内景|外景|内|外|日内|日外|夜内|夜外)\s+(.+?)\s+(?:日|夜|晨|昏|清晨|早晨|黄昏|傍晚|凌晨|白天|夜晚)\s*$/
const EN_FILM_SCENE_RE = /^\s*(?:INT\.?|EXT\.?|INT\.?\/EXT\.?|I\/E\.?)\s+(.+?)(?:\s*[-—–]\s*(?:DAY|NIGHT|DAWN|DUSK|CONTINUOUS|LATER|SAME|MORNING|EVENING|AFTERNOON))?\s*$/i
// 平台宽松形：「场次1 标题」（空格分隔无冒号），与原 scriptFormat.SCENE_LINE_RE 同口径
const SCENE_HEADING_LOOSE_RE = /^[\t ]*场次\s*([一二三四五六七八九十\d]+)\s*[：:\s]\s*(.+)$/

// 红果短剧场标（2026-10-27 双格式兼容补口）：「1-1 日 内 九重天」——
// 集-场编号 + 时间在前 + 内外景在中 + 地点在后，与 CN_FILM 的「N. 内景 地点 日」顺序相反。
// 格式化器（前端 redfruitFormatter）会产出此形；不识别则整场切分失效（2026-09-26 同类事故）。
// title 取地点（film 口径），numberText 保留「1-1」原文（chineseNumeralToInt 解析不了会
// 回退顺序号，护栏场号判据不受影响）。
const RF_TIME_SLOT = '(清晨|早晨|黎明|拂晓|白天|上午|中午|正午|午后|下午|日|黄昏|傍晚|夜晚|深夜|凌晨|夜|雨夜|雪夜|晨|昏|（待补充）)'
const RF_SET_SLOT = '(内景|外景|日内|日外|夜内|夜外|内|外|（待补充）)'
const REDFRUIT_SCENE_RE = new RegExp(
  `^\\s*(\\d+)\\s*[-–—]\\s*(\\d+)\\s+${RF_TIME_SLOT}\\s+${RF_SET_SLOT}\\s+(.+?)\\s*$`
)

// 场标统一识别入口（切场/标题清单/地点判据共用同一份口径）。
// 返回 { title, numberText, film }；numberText 为场号原文（中文数字或阿拉伯数字，无序号时为 ''）。
export function matchSceneHeading(line) {
  const l = String(line || '').trim()
  if (!l) return null
  const canon = l.match(SCENE_TITLE_RE)
  if (canon) {
    const num = l.match(/场次\s*([一二三四五六七八九十\d]+)/)
    return { title: canon[1].trim(), numberText: num?.[1] || '', film: false }
  }
  // 常见文本场标变体：【场次一】、第1场：标题、Scene 1: Title。
  const variant = l.match(/^(?:【\s*场次\s*([^】]*)\s*】|第\s*([0-9一二三四五六七八九十百]+)\s*场|Scene\s*(\d+))\s*[：:、.\-～—\s]?\s*(.*)$/i)
  if (variant) return { title: String(variant[4] || '').trim(), numberText: variant[1] || variant[2] || variant[3] || '', film: false }
  const cn = l.match(CN_FILM_SCENE_RE)
  if (cn) return { title: cn[2].trim(), numberText: cn[1], film: true }
  const en = l.match(EN_FILM_SCENE_RE)
  if (en) return { title: en[1].trim(), numberText: '', film: true }
  const rf = l.match(REDFRUIT_SCENE_RE)
  if (rf) return { title: rf[5].trim(), numberText: `${rf[1]}-${rf[2]}`, film: true, redfruit: true }
  const loose = l.match(SCENE_HEADING_LOOSE_RE)
  if (loose) return { title: loose[2].trim(), numberText: loose[1], film: false }
  return null
}

// 场次块的地点（场景对账/地点一致性判据共用，2026-10-27）：
//   ①场景行「场景：内景·地点·时间·天气」取第二段（地点）；占位行（待补充…）不算；
//   ②无场景行时回退行业场标（title 即地点）；平台「场次N：概括标题」不是地点，
//     不参与——标题↔场景名对账天然口径错位（"期待与初见"对不上"动物园小径"）。
export function sceneLocationOf(sceneText) {
  const lines = String(sceneText || '').split('\n')
  for (const line of lines) {
    const m = line.match(/^\s*场景\s*[：:]\s*(.+)$/)
    if (!m) continue
    const raw = String(m[1] || '').trim()
    if (!raw || /待补充|待补|待定/.test(raw)) return ''
    const parts = raw.split(/[·•・|｜]/).map((s) => s.trim()).filter(Boolean)
    if (parts.length < 2) return ''
    return parts[1] || ''
  }
  const h = matchSceneHeading(lines[0] || '')
  if (h?.film) return h.title
  return ''
}

// 标题清单从切块结果派生（2026-10-25）：原先逐行匹配、与 parseScriptSceneBlocks 各走一路，
// 头块过滤后两者会不一致（整本路径拿含头块的清单做「场次一一对应」硬约束 → 必触发无谓重试）。
export function parseScriptSceneTitles(script) {
  return parseScriptSceneBlocks(script).map((b) => b.title)
}

// 作品信息/角色设定头块判定（2026-10-25 实测 ep39）：剧本开头常见
//   场次1：期待与初见
//   一二和布布的动物园·遇见七仔
//   类型：温馨治愈日常 · 日系治愈风
//   时长：30 秒（2 段 × 15s）
//   角色
//   一二：熊猫造型 Q 版二头身……
// 这种块不是戏，此前被当成一个独立场次生成——模型拿不到剧情只能脑补，实测整场 7 个镜头
// 全是剧本外内容，还多烧一次主调用 + 一轮修复（本次实测 323s，占整集 40%）。
// 判据（保守，宁漏勿错）：
//   · 含台词引号「『的一律是戏，直接否决；
//   · 须同时有「结构信号」（角色花名册小标题，或 类型/时长/画幅 等元信息行）
//     和「密度信号」（≥2 行 短名：长描述 的键值行）才判为资料块；
//   · 纯动作场（无台词无元信息）两个信号都不满足，不会误判。
const HEADER_ROSTER_RE = /^(角色|人物|出场人物|主要角色|角色设定|人物设定)$/
const HEADER_META_RE = /^(类型|题材|风格|时长|画幅|集数|受众|基调)\s*[：:]/
const HEADER_KV_RE = /^[^\s（(「『"《·]{1,12}[：:].{8,}$/
const DURATION_UNIT = '(分钟|分|minutes?|mins?|秒钟|秒|seconds?|secs?|s)(?![A-Za-z])'
const DURATION_VALUE_RE = new RegExp(`^(\\d+(?:\\.\\d+)?)\\s*(?:[-~～–—]\\s*(\\d+(?:\\.\\d+)?))?\\s*${DURATION_UNIT}(?:\\s*(\\d+(?:\\.\\d+)?)\\s*${DURATION_UNIT})?`, 'i')
const durationUnitScale = (unit) => /^(?:分钟|分|min)/i.test(unit) ? 60 : 1

// 只读显式单位和结构化标注；场级标注不升级为全集预算，估计值不升级为硬目标。
export function parseScriptDurationHint(text, { scope = 'episode' } = {}) {
  const lines = String(text || '').split('\n')
  let inScene = false
  const candidates = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim().replace(/^#{1,6}\s*/, '')
    if (matchSceneHeading(line)) {
      let end = i + 1
      while (end < lines.length && !matchSceneHeading(lines[end])) end++
      inScene = !isScriptHeaderBlock(lines.slice(i, end).join('\n'))
    }
    const label = line.match(/^(?:(全集|全片|本集|总|本场|场级)\s*)?(?:(预估|预计|推荐|目标|最长|最大|精确|硬上限)\s*)?时长\s*(上限|目标|预算)?\s*[：:]\s*(.+)$/)
    if (!label) continue
    const explicitEpisode = /^(?:全集|全片|本集|总)$/.test(label[1] || '')
    const explicitScene = /^(?:本场|场级)$/.test(label[1] || '')
    const actualScope = explicitEpisode ? 'episode' : explicitScene || inScene ? 'scene' : 'episode'
    if (actualScope !== scope) continue
    const value = label[4].match(DURATION_VALUE_RE)
    if (!value) continue
    const scale = durationUnitScale(value[3])
    const extra = value[4] ? Number(value[4]) * durationUnitScale(value[5]) : 0
    const minSeconds = Number(value[1]) * scale + extra
    const maxSeconds = Number(value[2] || value[1]) * scale + extra
    if (!(minSeconds > 0 && maxSeconds >= minSeconds && maxSeconds <= config.storyboard.durationBudgetMax)) continue
    const qualifier = `${label[2] || ''}${label[3] || ''}`
    const kind = /预估|预计/.test(qualifier) ? 'estimate'
      : /最长|最大|硬上限|上限/.test(qualifier) ? 'maximum'
      : /精确/.test(qualifier) ? 'exact' : 'target'
    candidates.push({ scope, kind, seconds: maxSeconds, minSeconds, maxSeconds, source: line, explicit: explicitEpisode || explicitScene })
  }
  const relevant = candidates.some((hint) => hint.explicit) ? candidates.filter((hint) => hint.explicit) : candidates
  if (new Set(relevant.map((hint) => JSON.stringify([hint.kind, hint.minSeconds, hint.maxSeconds]))).size > 1) {
    return { scope, kind: 'ambiguous', candidates: relevant }
  }
  return relevant[0] || null
}

// 兼容只需要硬数值预算的消费方；推荐与预估应通过完整 hint 显示。
export function parseScriptDurationBudget(text) {
  const hint = parseScriptDurationHint(text)
  return hint && ['maximum', 'exact'].includes(hint.kind) ? hint.seconds : null
}

// 生成、保存与扫描共用；预算仅校验，不改镜长。场预算通过既有场次对位取源。
export function storyboardDurationBudgetIssues(document, { script = '', durationBudget = null } = {}) {
  const issues = []
  const scenes = Array.isArray(document?.scenes) ? document.scenes.filter((scene) => scene && typeof scene === 'object') : []
  const check = (hint, shots, scene = '') => {
    if (!hint || hint.kind === 'estimate') return
    if (hint.kind === 'ambiguous') {
      issues.push({ code: 'DURATION_BUDGET_AMBIGUOUS', scope: hint.scope, scene, level: 'warn',
        message: `${scene ? `场「${scene}」` : '全集'}存在多个不同的时长标注（${hint.candidates.map((candidate) => `${candidate.minSeconds}-${candidate.maxSeconds}s`).join('、')}），请在剧本中明确本次采用的标注，系统未自动选择或拉伸镜头` })
      return
    }
    const total = shots.reduce((sum, shot) => sum + (Number(shot?.duration) || 0), 0)
    const min = Number(hint.minSeconds ?? hint.seconds)
    const max = Number(hint.maxSeconds ?? hint.seconds)
    if (!(max > 0 && min > 0)) return
    const conflict = hint.kind === 'maximum' ? total > max : total < min || total > max
    if (!conflict) return
    issues.push({ code: 'DURATION_BUDGET_CONFLICT', scope: hint.scope || 'episode', scene,
      shotNumber: shots[0]?.shotNumber || shots[0]?.shot_number || '',
      budget: max, total, shotCount: shots.length, kind: hint.kind,
      level: ['maximum', 'exact'].includes(hint.kind) ? 'error' : 'warn',
      message: `${scene ? `场「${scene}」` : '全集'}当前 ${total}s ${hint.kind === 'maximum' ? '超过明确上限' : '偏离时长目标'} ${min === max ? max : min + '-' + max}s；请调整时间安排或重规划，系统未按比例改写镜头`,
    })
  }
  const hint = durationBudget && typeof durationBudget === 'object' ? durationBudget
    : Number(durationBudget) > 0 ? { kind: 'target', seconds: Number(durationBudget) } : parseScriptDurationHint(script)
  check(hint, scenes.flatMap((scene) => scene.shots || scene.segments?.flatMap((seg) => seg.shots || []) || []))
  const blocks = parseScriptSceneBlocks(script)
  scenes.forEach((scene, index) => {
    const match = matchScriptBlock(scene, blocks, index)
    if (match) check(parseScriptDurationHint(match.block.text, { scope: 'scene' }),
      scene.shots || scene.segments?.flatMap((seg) => seg.shots || []) || [], scene.title || match.block.title)
  })
  return issues
}
export function isScriptHeaderBlock(text) {
  const body = String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(1)
  if (!body.length) return false
  if (body.some((l) => /[「『]/.test(l))) return false
  const hasSignal = body.some((l) => HEADER_ROSTER_RE.test(l) || HEADER_META_RE.test(l))
  if (!hasSignal) return false
  return body.filter((l) => HEADER_KV_RE.test(l)).length >= 2
}

// 返回 [{ title, text }]，text 含完整场次标题行（供生成侧识别场次边界）
// 资料头块在唯一切分点剔除：三处调用方（分场生成 / 台词承接比对 / deriveScriptSpan）自动同口径，
// 头部块不含台词，剔除不影响台词承接比对。
export function parseScriptSceneBlocks(script) {
  const lines = String(script || '').split('\n')
  const blocks = []
  let current = null
  for (const line of lines) {
    const h = matchSceneHeading(line)
    if (h) {
      if (current) blocks.push(current)
      // 块文本保留完整的场次标题行，供生成侧识别场次边界
      current = { title: h.title, text: line.trim() + '\n' }
    } else if (current) {
      current.text += line + '\n'
    }
  }
  if (current) blocks.push(current)
  return blocks
    .map((b) => ({ title: b.title, text: b.text.trim() }))
    .filter((b) => {
      if (!isScriptHeaderBlock(b.text)) return true
      console.log(`[scriptBlocks] 「${b.title}」判为作品信息/角色设定块，不作为场次生成分镜`)
      return false
    })
}

// ── 剧本台词提取与承接匹配（生成侧回填 / 校验侧断言共用同一份口径）────────
// 这组函数是「剧本台词 → 分镜」链路的唯一事实源：
//   · extractScriptDialogue：从场次块文本里抽出 { speaker, tone, text }
//   · normDialogueText / dialogueTextMatches：归一化与“精确 / 双向包含”承接判定
//   · matchScriptBlock：分镜场 ↔ 剧本块对位（标题优先，顺序兜底）
// 生成侧的确定性回填与校验侧的 SCRIPT_DIALOGUE_DROPPED 必须共用这里，
// 否则会出现「回填按 A 判承接、校验按 B 判丢失」的幽灵差异。
export const normDialogueText = (s) => String(s || '').replace(/[^\p{Script=Han}\p{L}\p{N}]/gu, '')

export const dialogueTextMatches = (a, b) => {
  if (!a || !b) return false
  return a === b || a.includes(b) || b.includes(a)
}

const SCRIPT_DIALOGUE_RE = /^([^：:（）()【】△\[\]]{1,16})(\s*[（(][^）)]*[）)])?\s*[：:]\s*(.+?)\s*$/
const SCRIPT_DIALOGUE_SPEAKER_STOP = /^(?:场次|幕|段|镜头|备注|注|第|场景|人物|角色|道具|时长|预估时长|地点|时间|天气|情绪|氛围|画面|动作|声音|音效|字幕|节拍)/
const PLATFORM_DIALOGUE_WRAP_RE = /^\*{0,2}台词\*{0,2}\s*[：:]\s*["“]?\s*【\s*([^：:（(【】]{1,12})\s*(?:[（(]([^）)]{1,40})[）)])?\s*[：:]\s*(.+?)\s*】\s*["”]?\s*$/

export function extractScriptDialogue(text, metaLabels = [], { knownSpeakers = [] } = {}) {
  const cast = new Set(knownSpeakers)
  const lines = []
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim()
    const wrapped = line.match(PLATFORM_DIALOGUE_WRAP_RE)
    if (wrapped) {
      const inner = String(wrapped[3] || '').trim()
      const q = inner.match(/^[「"“](.+?)[」"”]\s*$/)
      const t = String(q ? q[1] : inner).trim()
      const wrappedSpeaker = wrapped[1].trim()
      if (t && !isMetaLabel(wrappedSpeaker, metaLabels)) lines.push({ speaker: wrappedSpeaker, tone: String(wrapped[2] || '').trim(), text: t })
      continue
    }
    const m = line.match(SCRIPT_DIALOGUE_RE)
    if (!m) continue
    const speaker = m[1].trim()
    if ((!cast.has(speaker) && SCRIPT_DIALOGUE_SPEAKER_STOP.test(speaker)) || isMetaLabel(speaker, metaLabels)) continue
    const tone = String(m[2] || '').replace(/[（()）]/g, '').trim()
    const rest = String(m[3] || '').trim()
    if (!rest) continue
    const quoted = rest.match(/^[「"“](.+?)[」"”]\s*$/)
    if (quoted) {
      lines.push({ speaker, tone, text: quoted[1].trim() })
      continue
    }
    // 无引号行只在带语气括注时按台词处理，否则视为元信息行跳过
    if (tone || cast.has(speaker)) lines.push({ speaker, tone, text: rest })
  }
  return lines
}

export function matchScriptBlock(scene, blocks, sceneIndex = -1) {
  if (!blocks.length) return null
  // 稳定场关联优先：分镜场若已挂剧本场号，直接对位，不再靠标题互包含或顺序猜测。
  const stableNumber = Number(scene?.scriptSceneNumber ?? scene?.script_scene_number)
  if (Number.isInteger(stableNumber) && stableNumber > 0 && stableNumber <= blocks.length) {
    return { block: blocks[stableNumber - 1], via: 'stable-id' }
  }
  const title = String(scene?.title || '').trim()
  if (title) {
    const byTitle = blocks.find((b) => {
      const bt = String(b?.title || '').trim()
      return bt && (bt.includes(title) || title.includes(bt))
    })
    if (byTitle) return { block: byTitle, via: 'title' }
  }
  const byOrder = sceneIndex >= 0 && sceneIndex < blocks.length ? blocks[sceneIndex] : null
  return byOrder ? { block: byOrder, via: 'order' } : null
}
