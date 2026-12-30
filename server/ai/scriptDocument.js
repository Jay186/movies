// 统一剧本文档模型（AI 生成 / 粘贴 / TXT / DOCX 共用的唯一结构事实源）
//
// 行业依据：Master Scene Format 以场为单位，场标题至少包含内/外景、地点与时间；
// 动作写可见/可听内容；角色与台词分离。本模块只负责结构化与规范化，不负责创意判断。
// 页面排版（Courier、页边距、页码）不属于本系统文本结构校验项。
import { createHash } from 'node:crypto'
import { matchSceneHeading } from './scriptBlocks.js'
import { DIALOGUE_LINE_RE } from './scriptSyntax.js'
import { isMetaLabel, normalizeMetaLabels } from './scriptMetaLabelDefaults.js'
import { normalizeBeat } from './beatTypes.js'

export const SCRIPT_SOURCE_GENERATED = 'generated'
export const SCRIPT_SOURCE_IMPORTED = 'imported'
export const SCRIPT_SOURCE_EDITED = 'edited'

export const SCENE_SET_TYPES = ['内景', '外景']
export const SCENE_TIME_VALUES = ['日', '夜', '晨', '昏', '清晨', '早晨', '上午', '中午', '正午', '午后', '下午', '白天', '黄昏', '傍晚', '夜晚', '深夜', '凌晨']

const META_LINE_RE = /^\s*场景\s*[：:]\s*(.+?)\s*$/
const CAST_LINE_RE = /^\s*(?:人物|角色)\s*[：:]\s*(.+?)\s*$/
const PROP_LINE_RE = /^\s*道具\s*[：:]\s*(.+?)\s*$/
const WEATHER_LINE_RE = /^\s*天气\s*[：:]\s*(.+?)\s*$/
// 时长标注行（整集或单场）：支持「时长：」「预估/目标/精确时长：」「时长上限：」「本集/全集时长…」等写法。
// 必须与带冒号的角色对白区分：本正则先于对白判定命中为 action 元信息行，避免「目标时长/时长上限」
// 被当成说话人污染 scene.cast 与人物行；序列化时原样回写不加 △。
const DURATION_LINE_RE = /^\s*(?:(?:全集|全片|本集|总)\s*)?(?:预估|预计|推荐|目标|最长|最大|精确|硬上限)?\s*时长\s*(?:上限|目标|预算)?\s*[：:]\s*\S.*$/
// 节拍元信息行（2026-11-03 红果格式全链路重构）：场标下「节拍：钩子|建立|升级|转折|高潮」。
// 与「场景：/人物：/道具：/时长：」同模式——解析提取落 scene.beat，序列化时按格式轨道决定
// 是否回写正文（红果轨道场标下输出节拍行，平台轨道不输出）。取值域见 ai/beatTypes.js。
const BEAT_LINE_RE = /^\s*节拍\s*[：:]\s*(.+?)\s*$/
// 时刻细节行（整本导入分集：承接原「场景：」行里的「次日/片刻后/三更」等跨度信息）：
// 与天气/节拍同为结构化元信息——落 scene.timeDetail、不进人物栏与剧情拍点、双格式序列化回写。
const TIME_DETAIL_LINE_RE = /^\s*时刻\s*[：:]\s*(\S.*)$/

// 红果场标时段归一词表（2026-11-03）：与前端 src/utils/redfruitFormatter.js TIME_MAP 严格同口径——
// 红果场标时段槽位只认「日/夜/清晨/黄昏」四值，其余时间词归一到这四值（白天/上午/中午→日 等）。
// 表外词原样保留（只会退回黏连现状，不会误删地点）。改任一边必须同步另一边。
const REDFRUIT_TIME_MAP = {
  白天: '日', 日: '日', 上午: '日', 中午: '日', 正午: '日', 午后: '日', 下午: '日',
  夜晚: '夜', 夜: '夜', 深夜: '夜', 凌晨: '夜', 雨夜: '夜', 雪夜: '夜',
  清晨: '清晨', 早晨: '清晨', 黎明: '清晨', 拂晓: '清晨',
  黄昏: '黄昏', 傍晚: '黄昏',
}
const TRANSITION_RE = /^\s*(?:切至|淡入|淡出|闪回|转场至|CUT\s*TO\s*:|SMASH\s+CUT|FADE\s+(?:IN|OUT|TO\s+BLACK))\s*$/i
const STRUCTURE_MARKER_RE = /^\s*(?:#{1,6}\s*第?\s*[0-9一二三四五六七八九十百]+\s*[场幕章节]|第\s*[0-9一二三四五六七八九十百]+\s*[幕章节卷]|Act\s+\d+|Part\s+\d+|镜头\s*\d+|分场\s*\d+|【\s*场次)/i
// 章节占位标记（2026-11-21 ep48 实证）：模板残留的「△剧本正文」整行是结构标签不是故事内容。
// 此前被当成 action 拍点 → 计划层「每拍点必须被承接」与「事件来源必须在 scriptSpan 内」两条
// 硬规则对它互相矛盾（不承接=漏拍点毙；承接=来源不在原文毙），整单死锁，两次提取均因此失败。
// 与 STRUCTURE_MARKER_RE（第X幕/Act N）同类：整行恰为占位标签才命中，正常剧情行不会整行等于它。
const PLACEHOLDER_SECTION_RE = /^[△∆\s]*【?\s*(?:剧本正文|正文)\s*】?\s*[：:]?\s*$/
const PRODUCTION_INFO_RE = /^\s*(?:《[^》]+》|片名|标题|作者|编剧|类型|题材|风格|时长|画幅|集数|受众|基调|出品|备注)\s*[：:]?/

function shortHash(text) {
  return createHash('sha256').update(String(text || '')).digest('hex').slice(0, 12)
}

function cleanLine(line) {
  return String(line || '').replace(/\s+$/, '')
}

function splitList(value) {
  return String(value || '')
    // 红果人物行用空格分隔（人物：名1 名2），平台用顿号（人物：名1、名2）——
    // 两种都支持：分隔符含空格。中文人物名不含空格，安全。
    .split(/[、,，;；/|｜·•\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function normalizeDialogueLine(line) {
  const m = String(line || '').match(DIALOGUE_LINE_RE)
  if (!m) return line
  const name = String(m[1] || '').trim()
  const tone = String(m[3] || '').trim()
  const speech = String(m[4] ?? m[5] ?? '').trim()
  if (!name || !speech) return line
  return `${name}${tone ? `（${tone}）` : ''}："${speech}"`
}

function parseMetaValue(value) {
  const raw = String(value || '').trim()
  const placeholder = !raw || /待补充|待补|待定/.test(raw)
  const parts = raw.split(/[·•・|｜]/).map((s) => s.trim()).filter(Boolean)
  const setType = parts.find((p) => SCENE_SET_TYPES.includes(p)) || ''
  const time = parts.find((p) => SCENE_TIME_VALUES.includes(p) || /^(白天|夜晚|雨夜|雪夜)$/.test(p)) || ''
  const weather = parts.find((p) => /晴|阴|多云|雨|雪|雾|风|雷/.test(p) && !SCENE_SET_TYPES.includes(p) && p !== time) || ''
  const locationParts = parts.filter((p) => p !== setType && p !== time && p !== weather)
  return {
    raw,
    placeholder,
    setType,
    location: locationParts.join('·'),
    time,
    weather,
    parts,
  }
}

function headingDetails(line, heading) {
  if (!heading) return {}
  const l = String(line || '').trim()
  if (!heading.film) return { title: heading.title }
  const cn = l.match(/^\s*(\d+)\s*[.、．]\s*(内景|外景|内|外|日内|日外|夜内|夜外)\s+(.+?)\s+(清晨|早晨|上午|中午|正午|午后|下午|白天|日|黄昏|傍晚|夜晚|夜|深夜|凌晨|晨|昏)\s*$/)
  if (cn) {
    const location = cn[3].trim()
    return {
      title: location,
      setType: /内/.test(cn[2]) ? '内景' : '外景',
      location,
      time: cn[4],
    }
  }
  const en = l.match(/^\s*(INT\.?\/EXT\.?|INT\.?|EXT\.?|I\/E\.?)\s+(.+?)(?:\s*[-—–]\s*(DAY|NIGHT|DAWN|DUSK|CONTINUOUS|LATER|SAME|MORNING|EVENING|AFTERNOON))?\s*$/i)
  if (en) {
    const location = en[2].trim()
    const timeMap = { DAY: '日', NIGHT: '夜', DAWN: '清晨', DUSK: '黄昏', MORNING: '早晨', EVENING: '傍晚', AFTERNOON: '下午' }
    return {
      title: location,
      setType: /EXT/i.test(en[1]) && !/INT/i.test(en[1]) ? '外景' : '内景',
      location,
      time: timeMap[String(en[3] || '').toUpperCase()] || '',
    }
  }
  const rf = l.match(/^\s*(\d+)\s*[-–—]\s*(\d+)\s+(清晨|早晨|黎明|拂晓|白天|上午|中午|正午|午后|下午|日|黄昏|傍晚|夜晚|深夜|凌晨|夜|雨夜|雪夜|晨|昏|（待补充）)\s+(内景|外景|日内|日外|夜内|夜外|内|外|（待补充）)\s+(.+?)\s*$/)
  if (rf) {
    // 红果场标「（待补充）」占位是合法中间态（用户尚未填的场景信息），解析为空而非
    // 误判内外景（原逻辑 /内/.test('（待补充）') 会落到 else 分支判成「外景」）。
    // 占位时 setType/location/time 为空，校验器对红果轨道降为 WARN 不阻断。
    const rawTime = rf[3]
    const rawSet = rf[4]
    const rawLoc = rf[5].trim()
    const isPlaceholder = (v) => /待补充/.test(v)
    return {
      title: isPlaceholder(rawLoc) ? '' : rawLoc,
      setType: isPlaceholder(rawSet) ? '' : (/内/.test(rawSet) ? '内景' : '外景'),
      location: isPlaceholder(rawLoc) ? '' : rawLoc,
      time: isPlaceholder(rawTime) ? '' : rawTime,
    }
  }
  return { title: heading.title, location: heading.title }
}

// 动作块里的结构化元信息行（场景/人物/道具/天气/时长）——是结构元数据不是故事内容。
// 拍点构建（scriptBeats.js）与红果序列化共用同一排除口径；时长行序列化时原样保留不加 △。
export function isScriptMetaActionLine(text) {
  return META_LINE_RE.test(text) || CAST_LINE_RE.test(text) || PROP_LINE_RE.test(text)
    || WEATHER_LINE_RE.test(text) || DURATION_LINE_RE.test(text) || TIME_DETAIL_LINE_RE.test(text)
}

function parseLineBlock(line, lineIndex, lineStart, metaLabels = []) {
  const text = cleanLine(line)
  const span = { lineStart, lineEnd: lineStart + line.length }
  const transition = TRANSITION_RE.test(text)
  if (transition) return { type: 'transition', text, span, lineIndex }
  // 节拍元信息行优先于对白判断：「节拍：钩子」不该被当成说话人「节拍」的台词。
  // DIALOGUE_LINE_RE 已在排除词表里加了「节拍」，这里是双保险——beat block 单独标记，
  // 便于 parseScriptDocument 提取 beat 值、canonicalScriptText 按轨道决定是否回写正文。
  if (BEAT_LINE_RE.test(text)) return { type: 'beat', text, span, lineIndex }
  // 时长标注先于对白判定：无说话人，不进入 cast，也不进入剧情拍点。
  if (DURATION_LINE_RE.test(text)) return { type: 'action', text, span, lineIndex }
  if (TIME_DETAIL_LINE_RE.test(text)) return { type: 'action', text, span, lineIndex }
  const dialogue = text.match(DIALOGUE_LINE_RE)
  if (dialogue) {
    const speaker = String(dialogue[1] || '').trim()
    // 项目配置的舞台说明标签不得进入 cast，也不得作为台词说话人参与承接对账。
    if (isMetaLabel(speaker, metaLabels)) {
      return { type: 'action', text, span, lineIndex, metaLabel: speaker }
    }
    return {
      type: 'dialogue',
      text,
      span,
      lineIndex,
      speaker,
      tone: String(dialogue[3] || '').trim(),
      speech: String(dialogue[4] ?? dialogue[5] ?? '').trim(),
    }
  }
  if (STRUCTURE_MARKER_RE.test(text) || PLACEHOLDER_SECTION_RE.test(text)) return { type: 'unknown', text, span, lineIndex }
  return { type: 'action', text, span, lineIndex }
}

// 解析为统一文档。空行不参与块；原文行号与字符区间保留给诊断、差异和分镜 script_span。
export function parseScriptDocument(rawText, options = {}) {
  const raw = String(rawText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const source = options.source || SCRIPT_SOURCE_EDITED
  const episodeId = options.episodeId || null
  const metaLabels = normalizeMetaLabels(options.metaLabels || [])
  const lines = raw.split('\n')
  const lineStarts = []
  let offset = 0
  for (const line of lines) {
    lineStarts.push(offset)
    offset += line.length + 1
  }

  const scenes = []
  const preamble = []
  let current = null
  let displayNumber = 0

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const trimmed = line.trim()
    const lineStart = lineStarts[i]
    if (!trimmed) continue

    const heading = matchSceneHeading(line)
    if (heading) {
      if (current) scenes.push(current)
      displayNumber += 1
      const details = headingDetails(line, heading)
      const sourceEnd = lineStart + line.length
      current = {
        id: `sc-${episodeId || 'new'}-${displayNumber}-${shortHash(line)}`,
        stableKey: options.stableKeys?.[displayNumber - 1] || '',
        number: displayNumber,
        sourceNumber: heading.numberText,
        title: details.title || heading.title || '',
        summary: '',
        purpose: '',
        setType: details.setType || '',
        location: details.location || '',
        time: details.time || '',
        weather: details.weather || '',
        cast: [],
        props: [],
        beat: '',
        timeDetail: '',
        rawHeading: line.trim(),
        // 三轨道：红果场标 → 'redfruit'（场标即地点，下游资产对账天然对齐）；
        // 行业场标（中文/英文/分隔符）→ 'film'；平台「场次N：标题」→ 'platform'。
        // detectSourceFormat 据此判源格式，canonicalScriptText 据此选序列化轨道。
        headingKind: heading.redfruit ? 'redfruit' : heading.film ? 'film' : 'platform',
        sourceStart: lineStart,
        sourceEnd,
        lineStart: i,
        lineEnd: i,
        blocks: [],
        contentText: '',
        sourceText: line,
      }
      continue
    }

    const block = parseLineBlock(line, i, lineStart, metaLabels)
    if (!current) {
      const kind = PRODUCTION_INFO_RE.test(trimmed) || DURATION_LINE_RE.test(trimmed) ? 'production-info' : 'preamble'
      preamble.push({ ...block, type: kind, text: trimmed, span: block.span })
      continue
    }
    current.blocks.push(block)
    current.lineEnd = i
    current.sourceEnd = lineStart + line.length
    current.sourceText += `\n${line}`

    if (block.type === 'dialogue') {
      if (block.speaker && !current.cast.includes(block.speaker)) current.cast.push(block.speaker)
    } else if (block.type === 'beat') {
      // 节拍元信息行：提取归一化后的节拍值落 scene.beat；脏值回落空串（未标注）。
      // block 已 push 到 blocks，canonicalScriptText 按轨道决定是否回写正文（红果轨道
      // 场标下输出「节拍：xxx」行，平台轨道不输出），不依赖 block.text 直接序列化。
      const bm = trimmed.match(BEAT_LINE_RE)
      if (bm) {
        const beat = normalizeBeat(bm[1])
        if (beat) current.beat = beat
      }
    } else if (block.type === 'action') {
      const meta = trimmed.match(META_LINE_RE)
      if (meta) {
        const parsedMeta = parseMetaValue(meta[1])
        if (!current.setType && parsedMeta.setType) current.setType = parsedMeta.setType
        if (!current.location && parsedMeta.location) current.location = parsedMeta.location
        if (!current.time && parsedMeta.time) current.time = parsedMeta.time
        if (!current.weather && parsedMeta.weather) current.weather = parsedMeta.weather
        continue
      }
      const cast = trimmed.match(CAST_LINE_RE)
      if (cast) {
        for (const rawName of splitList(cast[1])) {
          // 人物行括注是年龄/身份说明（如「甲（青年）」「乙(侍女)」）而非名字本体，与整本导入
          // normalizeCastLine 同口径剥离；否则 cast 同时出现「甲（青年）」与对白 speaker「甲」两条，
          // 既污染大纲 cast/breakdown 与资产匹配，又使按本名建 key 的别名规则漏改人物行旧名。
          const name = rawName.replace(/（[^（）]*）/g, '').replace(/\([^()]*\)/g, '').trim()
          if (!name) continue
          // △/∆ 是红果动作行前缀符号，人物名里出现只可能是历史序列化污染
          // （「∆定格」曾被误判台词进 cast、随人物行回写正文）——解析侧剥离，
          // 下次保存人物行自愈，不做一次性数据修复（2026-11-12）。
          if (/[△∆]/.test(name)) continue
          if (!current.cast.includes(name)) current.cast.push(name)
        }
        continue
      }
      const props = trimmed.match(PROP_LINE_RE)
      if (props) {
        for (const name of splitList(props[1])) if (!current.props.includes(name)) current.props.push(name)
        continue
      }
      const weather = trimmed.match(WEATHER_LINE_RE)
      if (weather) {
        if (!current.weather) current.weather = weather[1].trim()
      }
      const timeDetail = trimmed.match(TIME_DETAIL_LINE_RE)
      if (timeDetail) {
        if (!current.timeDetail) current.timeDetail = timeDetail[1].trim()
      }
    }
  }
  if (current) scenes.push(current)

  for (const scene of scenes) {
    const firstContent = scene.blocks.find((b) => b.type === 'action' && b.text.trim() && !isScriptMetaActionLine(b.text)) || scene.blocks.find((b) => b.type === 'dialogue')
    scene.summary = firstContent ? firstContent.text.replace(/^场景\s*[：:].*$/, '').trim().slice(0, 80) : ''
    scene.contentText = scene.blocks.filter((b) => !['production-info', 'preamble'].includes(b.type)).map((b) => b.text).join('\n')
  }

  const sourceFormat = detectSourceFormat(scenes, preamble)
  // 格式感知归一化（双轨核心）：红果轨道按红果形序列化（场标 1-N 时段 内/外 地点 +
  // 人物/节拍行 + △动作 + 无引号对白），其余轨道维持平台归一化现行为（存量剧本不变形）。
  // 保存入口的轨道判定（新集 script_format 空→红果、存量非空→锁平台）在此之上叠加：
  // 新集输入平台格式文本时，由入口先转红果再解析，此处检测到的即为 redfruit。
  const normalizedText = canonicalScriptText({ scenes, preamble }, {
    format: sourceFormat === 'redfruit' ? 'redfruit' : 'platform',
  })
  return {
    rawText: raw,
    normalizedText,
    source,
    sourceFormat,
    episodeId,
    metaLabels,
    preamble,
    scenes,
    generatedAt: new Date().toISOString(),
  }
}

export function detectSourceFormat(scenes = [], preamble = []) {
  const redfruit = scenes.filter((s) => s.headingKind === 'redfruit').length
  const platform = scenes.filter((s) => s.headingKind === 'platform').length
  const film = scenes.filter((s) => s.headingKind === 'film').length
  if (!scenes.length && preamble.length) return 'production-info'
  if (!scenes.length) return 'none'
  // 红果优先：含红果场标即判红果轨道（与平台场标共存时判 mixed，提示格式混杂）。
  // 行业场标（中文/英文/分隔符）单独存在时仍判 industry，保持存量行为不变。
  if (redfruit && platform) return 'mixed'
  if (redfruit) return 'redfruit'
  if (platform && film) return 'mixed'
  return platform ? 'platform' : 'industry'
}

// ── 红果格式序列化器（服务端，2026-11-03）─────────────────────────────────────
// 与前端 src/utils/scriptFormatConverter.js serializeRedfruitScene 严格同口径——
// 集号段恒为 1（单集编辑器内场号从 1 起；解析时 REDFRUIT_SCENE_RE 只取第二段当场号，
// 集号忽略）；时段归一到「日/夜/清晨/黄昏」（REDFRUIT_TIME_MAP）；缺槽位显「（待补充）」
// 不编造；动作行加 △ 前缀（已有 △/标记行【】/分隔线原样保留）；对白无引号。
// 改任一边必须同步另一边（项目既有前后端双实现惯例，注释互指）。
const RF_PENDING_SLOT = '（待补充）'
const RF_MARKER_RE = /^\s*【[^】]*】\s*$/
const RF_RULE_RE = /^\s*[-=]{3,}\s*$/

function redfruitTimeOf(time) {
  return REDFRUIT_TIME_MAP[time] || time || RF_PENDING_SLOT
}
function redfruitSettingOf(setType) {
  if (setType === '外景') return '外'
  if (setType === '内景') return '内'
  return RF_PENDING_SLOT
}

function serializeRedfruitScene(scene, index) {
  const out = []
  const locKnown = scene.location && scene.location !== '未注明地点'
  const time = redfruitTimeOf(scene.time)
  const setting = redfruitSettingOf(scene.setType)
  const location = locKnown ? scene.location : RF_PENDING_SLOT
  out.push(`1-${index + 1}  ${time} ${setting} ${location}`)
  if (scene.cast?.length) out.push(`人物：${scene.cast.join(' ')}`)
  if (scene.beat) out.push(`节拍：${scene.beat}`)
  // 道具/天气是下游资产与环境描述的结构化输入，红果场标没有专用槽位——
  // 以可选元信息行保留，严禁在格式转换时丢弃（实测平台→红果曾丢失）。
  if (scene.props?.length) out.push(`道具：${scene.props.join(' ')}`)
  if (scene.weather) out.push(`天气：${scene.weather}`)
  if (scene.timeDetail) out.push(`时刻：${scene.timeDetail}`)
  for (const block of scene.blocks || []) {
    // 节拍行已从 scene.beat 派生输出，不重复输出 block（beat block 仅作解析中间产物）
    if (block.type === 'beat') continue
    if (block.type === 'transition') {
      out.push(block.text.trim())
      continue
    }
    if (block.type === 'action') {
      // 场标/人物/道具/天气由上方结构化元信息行承载，正文跳过避免重复；
      // 时长行原样保留（不得加 △），否则 parseScriptDurationBudget 失效。
      if (META_LINE_RE.test(block.text)) continue
      if (CAST_LINE_RE.test(block.text)) continue
      if (PROP_LINE_RE.test(block.text)) continue
      if (WEATHER_LINE_RE.test(block.text)) continue
      if (TIME_DETAIL_LINE_RE.test(block.text)) continue
      if (DURATION_LINE_RE.test(block.text)) {
        out.push(block.text.trim())
        continue
      }
      for (const l of String(block.text || '').split('\n')) {
        const t = l.trim()
        if (!t) continue
        // 动作行统一归一成单 △ 前缀：历史轮次曾给 ∆ 行再叠 △ 产出「△∆」双前缀并随
        // 正文往返——这里对已有前缀（含 △/∆ 混叠）剥净后补单 △，红果往返幂等（2026-11-12）。
        if (RF_MARKER_RE.test(t) || RF_RULE_RE.test(t)) {
          out.push(t)
          continue
        }
        out.push(`△${t.replace(/^[△∆]+\s*/, '')}`)
      }
      continue
    }
    if (block.type === 'dialogue') {
      // 红果对白无引号：直接用 speaker/tone/speech 组装，天然不带引号
      const tone = block.tone ? `（${block.tone}）` : ''
      out.push(`${block.speaker || ''}${tone}：${block.speech || ''}`)
      continue
    }
    out.push(block.text)
  }
  return out
}

export function canonicalScriptText(document, options = {}) {
  const scenes = Array.isArray(document?.scenes) ? document.scenes : []
  if (!scenes.length) return ''
  const format = options.format === 'redfruit' ? 'redfruit' : 'platform'
  const out = []
  // 文首全集时长标注持久保留：parseScriptDurationHint 默认只认场外的全集时长行（scope='episode'），
  // 此前 preamble 一律不序列化导致标注在保存后丢失。仅回写全集时长行（不带「本场/场级」前缀），
  // 并按行去重避免多集/重复标注触发 ambiguous；其他 preamble 资料行维持原行为不写入正文。
  const preambleDurations = [...new Set(
    (Array.isArray(document?.preamble) ? document.preamble : [])
      .map((p) => String(p?.text || '').trim())
      .filter((text) => DURATION_LINE_RE.test(text) && !/^(?:本场|场级)/.test(text))
  )]
  if (preambleDurations.length) {
    out.push(...preambleDurations, '')
  }
  scenes.forEach((scene, index) => {
    if (format === 'redfruit') {
      out.push(...serializeRedfruitScene(scene, index))
      out.push('')
      return
    }
    const number = index + 1
    out.push(`场次${number}：${scene.title || '（标题待补）'}`)
    if (scene.setType || scene.location || scene.time || scene.weather) {
      const meta = [scene.setType, scene.location, scene.time, scene.weather].filter(Boolean).join('·')
      out.push(`场景：${meta}`)
    }
    if (scene.cast?.length) out.push(`人物：${scene.cast.join('、')}`)
    if (scene.timeDetail) out.push(`时刻：${scene.timeDetail}`)
    let propsWritten = false
    for (const block of scene.blocks || []) {
      // 节拍行不进平台正文（beat 存 scene.beat 字段，平台格式不输出节拍行）
      if (block.type === 'beat') continue
      if (block.type === 'action' && META_LINE_RE.test(block.text)) continue
      if (block.type === 'action' && TIME_DETAIL_LINE_RE.test(block.text)) continue
      if (block.type === 'action' && CAST_LINE_RE.test(block.text)) continue
      if (block.type === 'action' && PROP_LINE_RE.test(block.text)) {
        if (!propsWritten) {
          out.push(`道具：${scene.props.join('、')}`)
          propsWritten = true
        }
        continue
      }
      out.push(block.type === 'dialogue' ? normalizeDialogueLine(block.text) : block.text)
    }
    out.push('')
  })
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n'
}

export function sceneByStableKey(document, stableKey) {
  return (document?.scenes || []).find((s) => s.stableKey && s.stableKey === stableKey) || null
}

// 供差异与丢失对账：抽取可承载剧情的动作/台词序列；结构元信息不参与比较。
export function contentSequenceOf(text, metaLabels = []) {
  const out = []
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim()
    if (!line) continue
    if (matchSceneHeading(line)) continue
    if (META_LINE_RE.test(line) || CAST_LINE_RE.test(line) || PROP_LINE_RE.test(line) || WEATHER_LINE_RE.test(line) || DURATION_LINE_RE.test(line) || TIME_DETAIL_LINE_RE.test(line) || BEAT_LINE_RE.test(line) || TRANSITION_RE.test(line)) continue
    const d = line.match(DIALOGUE_LINE_RE)
    if (d && isMetaLabel(String(d[1] || '').trim(), metaLabels)) continue
    const value = d ? String(d[4] ?? d[5] ?? '').trim() : line
    if (value) out.push(value.replace(/\s+/g, ''))
  }
  return out
}

export function lineSpanOf(document, lineIndex) {
  const raw = String(document?.rawText || '')
  const lines = raw.split('\n')
  let start = 0
  for (let i = 0; i < lineIndex; i++) start += (lines[i]?.length || 0) + 1
  return { start, end: start + (lines[lineIndex]?.length || 0), line: lines[lineIndex] || '' }
}
