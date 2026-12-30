// 整本剧本自动分集（第一期 · 纯函数模块，不读写数据库）。
// 职责：把已分集文本（第N集标题 / 红果 N-M 集号段 / 一集一个多文件）确定性切成集，
// 剥 Markdown 壳与附加资料行、归一场头与人物行、按用户确认的别名表统一说话人/人物行，
// 产出可直接走 syncScriptDocument + confirmOutline 的红果剧本正文。
// 铁律：只在场界下刀（预览页可手动改切缝位置）；剧情动作与台词正文逐字搬运，别名映射只改标签不改台词内容。
import { parseScriptDocument, canonicalScriptText, isScriptMetaActionLine } from './scriptDocument.js'
import { validateScriptDocument } from './scriptValidation.js'
import { parseScriptDurationHint, matchSceneHeading } from './scriptBlocks.js'
import { measureDialogueLine } from './dialogueTiming.js'
import { buildIdempotentAliasMap } from './assetAliasRules.js'

const CN_DIGITS = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
function cnToInt(raw) {
  const s = String(raw || '').trim()
  if (!s) return null
  if (/^\d+$/.test(s)) return Number(s)
  if (!/^[零一二两三四五六七八九十百]+$/.test(s)) return null
  let total = 0
  let section = 0
  for (const ch of s) {
    if (ch === '百') { section = (section || 1) * 100; total += section; section = 0 }
    else if (ch === '十') { total += (section || 1) * 10; section = 0 }
    else section = CN_DIGITS[ch] ?? 0
  }
  return total + section
}

const EP_HEAD_RE = /^第\s*([0-9一二三四五六七八九十百]+)\s*集(?:\s*[：:、—–-]\s*|\s+)?(.*)$/
// 方括号写法的集标题（【第1集】雪夜 / 【第 1 集】）：与裸写法同一语义，避免整本被当成未记账行拦死。
const EP_HEAD_BRACKET_RE = /^【\s*第\s*([0-9一二三四五六七八九十百]+)\s*集\s*】\s*(.*)$/
const BARE_SCENE_RE = /^场次\s*([一二三四五六七八九十\d]+)\s*(.*)$/
const CAST_META_RE = /^(?:人物|角色|出场人物)\s*[：:]\s*(.*)$/
const SCENE_META_RE = /^场景\s*[：:]\s*(.+)$/
const MUSIC_LINE_RE = /^(?:[♪♫🎵🎶]\s*|音乐提示\s*[：:])/
const HOOK_RE = /^(?:🎣\s*)?本集钩子\s*[：:]\s*(.+)$/
const PREVIEW_RE = /^(?:📺\s*)?下集预告\s*[：:]\s*(.+)$/
const DIALOGUE_HEAD_RE = /^([^（(：:\s]{1,12})(（[^）]*）)?[：:]/
const SPEAKER_EXCLUDE_RE = /^(?:场景|人物|角色|出场人物|道具|天气|时长|预估时长|目标时长|节拍|时刻|备注|音乐|声音|音效)/
// 相对间隔词（只含时间跨度、不含白天黑夜）：时段沿用前场，原文跨度写进「时刻：」行
const RELATIVE_TIME_RE = /^(?:片刻后|片刻以后|稍后|一会儿后|.{1,4}(?:时辰|小时|刻钟|分钟)后)$/
// 时段裸词（已完整表达场标四槽位之一，无需再重复写「时刻：」）
const PLAIN_SLOT_WORDS = new Set(['日', '白天', '上午', '中午', '正午', '午后', '下午', '夜', '夜晚', '深夜', '凌晨', '清晨', '早晨', '黄昏', '傍晚', '晨', '昏', '雪夜', '雨夜'])
const WEATHER_PAREN_RE = /晴|阴|多云|雨|雪|雾|风|雷|雹/
// 跳跃性时间提示（用于跨集开场衔接建议：判 gap 不判 continuous）
export const TIME_JUMP_DETAIL_RE = /(片刻后|片刻以后|稍后|时辰后|小时后|刻钟后|分钟后|天后|次日|翌日|第二天)/
// 卷首资料行：允许「标签：」「【标签】」「标签」三种外壳（方括号写法此前不被识别，
// 会把整本导入判成「有原文没用上」而拦死）。标签集合只覆盖剧本卷首的通用栏目名，
// 不认识的写法由用户在前端勾选「标记为资料并忽略」兜底，不靠无限扩词表。
const FRONT_META_LINE_RE = /^【?\s*(?:《[^》]+》|片名|书名|标题|作者|编剧|类型|题材|风格|画幅|集数|受众|基调|出品|备注|总纲|故事简介|剧情简介|内容简介|简介|人物小传|人物表|角色小传|本集梗概|梗概|分集梗概)\s*】?\s*[：:]?/

function stripInline(line) {
  return String(line || '').replace(/\*\*/g, '').replace(/\r/g, '').trim()
}

function cleanBareLine(line) {
  return stripInline(line).replace(/^#{1,6}\s*/, '').replace(/\s*#+\s*$/, '').trim()
}

// 把时间片段拆成：红果四槽位之一（清晨/日/黄昏/夜，相对间隔词为空槽待继承）+ 时刻细节 + 天气
function parseTimeToken(raw) {
  const rawStr = String(raw || '').trim()
  if (!rawStr) return { slot: '', detail: '', weather: '', relative: false, matched: false }
  const parenMatch = rawStr.match(/[（(]([^（）()]+)[）)]/)
  const core = rawStr.replace(/（[^）]*）|\([^)]*\)/g, '').trim()
  let weather = ''
  let parenDetail = ''
  if (parenMatch) {
    const inner = parenMatch[1].trim()
    if (WEATHER_PAREN_RE.test(inner)) weather = inner
    else if (/子|丑|寅|卯|辰|巳|午|未|申|酉|戌|亥|更|晨|夜/.test(inner)) parenDetail = inner
  }
  const relative = RELATIVE_TIME_RE.test(core)
  let slot = ''
  if (relative) {
    slot = ''
  } else if (/^(?:清晨|早晨|黎明|拂晓|晨|卯时|翌晨)$/.test(core) || /^次日(?:清晨|晨)$/.test(core)) {
    slot = '清晨'
  } else if (/^(?:黄昏|傍晚|昏|酉时)$/.test(core)) {
    slot = '黄昏'
  } else if (/夜|更/.test(core) || /^(?:子时|丑时|寅时)$/.test(core)) {
    slot = '夜'
    if (core === '雪夜' && !weather) weather = '雪'
  } else if (/日|上午|中午|午后|下午|当日|次日|翌日|巳时|午时|未时/.test(core) || core === '辰时') {
    slot = core === '辰时' ? '清晨' : (/晚上/.test(core) ? '夜' : '日')
  }
  const detailBase = PLAIN_SLOT_WORDS.has(core) ? '' : core
  const detail = [detailBase, parenDetail].filter(Boolean).join(' ')
  const matched = Boolean(slot || relative)
  return { slot, detail, weather, relative, matched }
}

function isCanonicalSlot(t) {
  return t === '清晨' || t === '日' || t === '黄昏' || t === '夜'
}

// 按角色分类解析「场景：」行（不写死第 1 段是内外景；支持 · / ｜ / | 分隔；地点余段全部保留）
function parseSceneMetaLine(line) {
  const m = String(line || '').match(SCENE_META_RE)
  if (!m) return null
  const parts = m[1].split(/[·•・｜|]/).map((s) => s.trim()).filter(Boolean)
  let set = ''
  let timeToken = null
  const locParts = []
  let compoundSet = false
  const setOf = (v) => {
    if (/^(?:内景|内)$/.test(v)) return '内'
    if (/^(?:外景|外)$/.test(v)) return '外'
    return ''
  }
  for (const part of parts) {
    // 「外景 / 内景」这类用斜杠并列内外景的写法：取首段作内外景并标记复合待确认，绝不当地点
    if (/^(?:内景|外景|内|外)(?:\s*[/／]\s*(?:内景|外景|内|外))+$/.test(part)) {
      const firstSet = setOf(part.split(/[/／]/)[0].trim())
      if (firstSet && !set) set = firstSet
      compoundSet = true
      continue
    }
    const pureSet = setOf(part)
    if (pureSet) {
      if (!set) set = pureSet
      else if (set !== pureSet) compoundSet = true
      continue
    }
    if (/^(?:日内|日外|夜内|夜外)$/.test(part)) {
      const cs = /内/.test(part) ? '内' : '外'
      if (!set) set = cs
      else if (set !== cs) compoundSet = true
      if (!timeToken) timeToken = { slot: part.startsWith('日') ? '日' : '夜', detail: '', weather: '', relative: false }
      continue
    }
    const tt = parseTimeToken(part)
    if (tt.matched) {
      if (!timeToken) timeToken = tt
      else if (tt.weather && !timeToken.weather) timeToken.weather = tt.weather
      continue
    }
    const parenW = part.match(/[（(]([^（）()]+)[）)]/)
    let locPart = part.replace(/（[^）]*）/g, '').replace(/\([^)]*\)/g, '').trim()
    // 跨内外景复合写法（如「宁王府角门 / 内景 · 宁王府书房」）剥掉粘连在地点尾部的内外景残词
    locPart = locPart.replace(/\s*[/／]\s*(?:内景|外景|内|外)\s*$/, '').trim()
    if (/\s*[/／]\s*(?:内景|外景|内|外)/.test(part)) compoundSet = true
    if (parenW && WEATHER_PAREN_RE.test(parenW[1])) {
      if (!timeToken) timeToken = { slot: '', detail: '', weather: parenW[1].trim(), relative: false }
      else if (!timeToken.weather) timeToken.weather = parenW[1].trim()
    }
    if (locPart) locParts.push(locPart)
  }
  const t = timeToken || { slot: '', detail: '', weather: '', relative: false }
  return {
    set,
    timeSlot: t.slot || '',
    relativeTime: Boolean(t.relative),
    timeDetail: t.detail || '',
    weather: t.weather || '',
    location: locParts.join(' · '),
    compound: compoundSet || locParts.length > 1 || !set,
  }
}

function normalizeCastLine(line, aliasMap = {}) {
  const m = String(line || '').match(CAST_META_RE)
  if (!m) return null
  const cleaned = m[1].replace(/（[^）]*）/g, '').replace(/\([^)]*\)/g, '')
  const names = cleaned.split(/[、,，;；/|｜·•\s]+/)
    .map((s) => s.trim())
    .filter((s) => s && !/待补充/.test(s))
    .map((s) => aliasMap[s] || s)
  return [...new Set(names)]
}

function applySpeakerAlias(line, aliasMap = {}) {
  const s = String(line || '')
  if (s.startsWith('△') || s.startsWith('∆') || s.startsWith('>')) return s
  const m = s.match(DIALOGUE_HEAD_RE)
  if (!m || SPEAKER_EXCLUDE_RE.test(m[1])) return s
  const mapped = aliasMap[m[1]]
  if (!mapped || mapped === m[1]) return s
  return `${mapped}${m[2] || ''}${s.slice(m[1].length + (m[2] || '').length)}`
}

function metaLabelOf(text) {
  const hook = text.match(HOOK_RE)
  if (hook) return { type: 'hook', value: hook[1].trim() }
  const preview = text.match(PREVIEW_RE)
  if (preview) return { type: 'preview', value: preview[1].trim() }
  return { type: 'other', value: text }
}

// 引用块（>）里的内心独白/OS 转成正规对白（说话人保留本名，提示进 tone，不污染 cast）
function parseInnerVoiceLine(probe) {
  const p = String(probe || '').trim()
  const m1 = p.match(/^([^（(：:\s]{1,8})[（(](内心|心声|OS|os)[）)]\s*[：:]\s*(.+)$/)
  if (m1) return `${m1[1]}（${m1[2].toUpperCase() === 'OS' ? 'OS' : m1[2]}）：${m1[3].trim()}`
  const m2 = p.match(/^([^（(：:\s]{1,8})(?:内心独白|内心OS)\s*[：:]\s*(.+)$/)
  if (m2) return `${m2[1]}（内心）：${m2[2].trim()}`
  return ''
}

function prepareLines(raw, { keepMusic = false, fileIndex = 0, fileName = '' } = {}) {
  const out = []
  const removedLines = []
  const rawLines = String(raw || '').split(/\r?\n/)
  rawLines.forEach((original, idx) => {
    const lineNo = idx + 1
    const line = cleanBareLine(original)
    if (!line) return // 纯空行是排版空白，不计内容账
    if (/^---+$/.test(line)) {
      removedLines.push({ fileIndex, fileName, lineNo, bucket: 'sep', reason: '分隔线', text: line })
      return
    }
    const plain = stripInline(original)
    const probe = plain.startsWith('>') ? plain.slice(1).trim() : line
    if (plain.startsWith('>')) {
      const voice = parseInnerVoiceLine(probe)
      if (voice) {
        out.push({ kind: 'line', text: voice, fileIndex, fileName, lineNo })
        return
      }
    }
    if (plain.startsWith('>') || HOOK_RE.test(probe) || PREVIEW_RE.test(probe)) {
      const ml = metaLabelOf(probe)
      out.push({ kind: 'note', ...ml, fileIndex, fileName, lineNo, text: probe })
      removedLines.push({ fileIndex, fileName, lineNo, bucket: 'meta', reason: ml.type === 'hook' ? '本集钩子（切集参考）' : ml.type === 'preview' ? '下集预告' : '资料/引用行', text: probe })
      return
    }
    if (MUSIC_LINE_RE.test(line)) {
      if (keepMusic) out.push({ kind: 'line', text: '△' + line.replace(MUSIC_LINE_RE, '音乐提示：'), fileIndex, fileName, lineNo })
      else removedLines.push({ fileIndex, fileName, lineNo, bucket: 'music', reason: '音乐提示（未开启保留）', text: line })
      return
    }
    if (/^【?\s*本集完\s*】?$/.test(line) || /^（本集完）$/.test(line)) {
      removedLines.push({ fileIndex, fileName, lineNo, bucket: 'meta', reason: '本集完标记', text: line })
      return
    }
    const bracketHead = !/^[△∆]/.test(line) ? line.match(EP_HEAD_BRACKET_RE) : null
    if (bracketHead && (bracketHead[2] || '').length <= 40) {
      out.push({ kind: 'ephead', num: cnToInt(bracketHead[1]), title: (bracketHead[2] || '').trim(), text: line, fileIndex, fileName, lineNo })
      return
    }
    if (EP_HEAD_RE.test(line) && !/^[△∆]/.test(line) && (line.match(EP_HEAD_RE)[2] || '').length <= 40) {
      const m = line.match(EP_HEAD_RE)
      out.push({ kind: 'ephead', num: cnToInt(m[1]), title: (m[2] || '').trim(), text: line, fileIndex, fileName, lineNo })
      return
    }
    if (BARE_SCENE_RE.test(line)) {
      out.push({ kind: 'scenehead', bare: true, text: line, fileIndex, fileName, lineNo })
      return
    }
    const h = matchSceneHeading(line)
    if (h) {
      out.push({ kind: 'scenehead', bare: false, text: line, numberText: h.numberText || '', fileIndex, fileName, lineNo })
      return
    }
    out.push({ kind: 'line', text: line, fileIndex, fileName, lineNo })
  })
  return { lines: out, removedLines }
}

// 逐行消费记录：凡进到场块（场标/人物/天气/时刻/正文）的 item 都登记进 usedItems，
// 组内场标前的行不再静默跳过——由 analyzeFullScript 汇总为 unaccountedLines。
function groupToSceneBlocks(groupLines, aliasMap, keepMusic, { usedItems, timeTracker }) {
  const blocks = []
  const notes = []
  const blockMeta = []
  let sceneLocal = 0
  let i = 0
  while (i < groupLines.length) {
    const item = groupLines[i]
    if (item.kind === 'ephead') { i++; continue }
    if (item.kind === 'note') { notes.push(item); i++; continue }
    if (item.kind === 'scenehead') {
      sceneLocal++
      usedItems.add(item)
      i++
      const body = []
      let meta = null
      let rawMetaText = ''
      while (i < groupLines.length && groupLines[i].kind !== 'scenehead' && groupLines[i].kind !== 'ephead') {
        const cur = groupLines[i]
        i++
        if (cur.kind === 'note') { notes.push(cur); continue }
        if (cur.kind !== 'line') continue
        usedItems.add(cur)
        if (SCENE_META_RE.test(cur.text)) {
          const parsed = parseSceneMetaLine(cur.text)
          if (parsed) {
            if (!meta) { meta = parsed; rawMetaText = cur.text }
            else {
              // 同场多行「场景：」时补齐未填字段与天气/时刻细节，不覆盖已确定值
              if (!meta.set && parsed.set) meta.set = parsed.set
              if (!meta.location && parsed.location) meta.location = parsed.location
              if (!meta.timeSlot && parsed.timeSlot) meta.timeSlot = parsed.timeSlot
              if (!meta.timeDetail && parsed.timeDetail) meta.timeDetail = parsed.timeDetail
              if (!meta.weather && parsed.weather) meta.weather = parsed.weather
            }
          }
          continue
        }
        if (CAST_META_RE.test(cur.text)) {
          const names = normalizeCastLine(cur.text, aliasMap)
          if (names.length) body.push(`人物：${names.join(' ')}`)
          continue
        }
        body.push(applySpeakerAlias(cur.text, aliasMap))
      }
      // 非裸场标（如红果 1-1 或行业场标）自带字段作为兜底，「场景：」行解析结果优先
      const headScene = parseScriptDocument(item.text, { source: 'imported' }).scenes?.[0] || {}
      const set = (meta?.set || (headScene.setType ? (/内/.test(headScene.setType) ? '内' : '外') : '')) || '（待补充）'
      const location = meta?.location || headScene.location || '（待补充）'
      const headTimeSlot = parseTimeToken(headScene.time || '').slot
      let time = meta?.timeSlot || headTimeSlot || ''
      if (!time) time = timeTracker.lastSlot || '' // 相对间隔词或未写时间：沿用前一场时段
      if (!isCanonicalSlot(time)) time = '（待补充）'
      if (isCanonicalSlot(time)) timeTracker.lastSlot = time
      const timeDetail = meta?.timeDetail || ''
      const weather = meta?.weather || headScene.weather || ''
      const header = `1-${sceneLocal} ${time} ${set} ${location}`
      const block = [header]
      if (weather) block.push(`天气：${weather}`)
      if (timeDetail) block.push(`时刻：${timeDetail}`)
      block.push(...body)
      blocks.push(block)
      blockMeta.push({
        header,
        rawMeta: rawMetaText,
        compound: Boolean(meta?.compound),
        unresolved: time === '（待补充）' || set === '（待补充）' || location === '（待补充）',
      })
      continue
    }
    i++
  }
  return { blocks, notes, blockMeta }
}

function parseSceneBlockToModel(blockLines) {
  const doc = parseScriptDocument(blockLines.join('\n'), { source: 'imported' })
  if (doc.scenes.length !== 1) return null
  const sc = doc.scenes[0]
  const canonical = canonicalScriptText({ scenes: [sc], preamble: [] }, { format: 'redfruit' }).trim()
  const contentBlocks = (sc.blocks || []).filter((b) => b.type === 'action' || b.type === 'dialogue')
  const lastBlock = contentBlocks[contentBlocks.length - 1]
  const lastLine = lastBlock ? (lastBlock.type === 'dialogue' ? `${lastBlock.speaker}：${lastBlock.speech}` : lastBlock.text) : ''
  const speakerCounts = {}
  let speechSec = 0
  let actionLines = 0
  for (const b of (sc.blocks || [])) {
    if (b.type === 'dialogue') {
      if (b.speaker) speakerCounts[b.speaker] = (speakerCounts[b.speaker] || 0) + 1
      const m = measureDialogueLine({ text: b.speech || b.text, tone: b.tone })
      // 面向用户的听感估时：3.4 字/秒（接近真人舒适语速，不用最快规划语速 4.5）+ 句间 0.25s 停顿。
      speechSec += (m.cjk / 3.4) + (m.words / 2.5) + 0.25
    } else if (b.type === 'action' && !isScriptMetaActionLine(b.text)) {
      if (b.text.trim()) actionLines++
    }
  }
  const minEst = Math.round(speechSec + Math.min(actionLines * 1.5, speechSec * 0.25))
  const maxEst = Math.round(speechSec * 1.12 + Math.min(actionLines * 2.5, speechSec * 0.4))
  return {
    blockText: canonical,
    location: sc.location || '',
    time: sc.time || '',
    timeDetail: sc.timeDetail || '',
    weather: sc.weather || '',
    setType: sc.setType || '',
    cast: sc.cast || [],
    speakerCounts,
    declaredCast: blockLines.filter((l) => CAST_META_RE.test(l)).flatMap((l) => (l.match(CAST_META_RE)?.[1] || '').split(/\s+/).filter(Boolean)),
    charCount: sc.sourceText.length,
    lastLine: lastLine.slice(0, 120),
    estMin: minEst,
    estMax: maxEst,
  }
}

export function buildAliasMapFromChoices(choices = [], fallbackMap = null) {
  // 统一产出幂等终态映射：多组勾选重叠成链（乙→甲、甲→丙）时单跳消费也必须直达终点，
  // 用户勾出环（甲↔乙）时收敛到同一点而不是把两个角色名互换。
  const direct = {}
  if (Array.isArray(choices)) {
    for (const c of choices) {
      const selected = String(c?.selected || '').trim()
      const names = Array.isArray(c?.names) ? c.names.map((n) => String(n || '').trim()).filter(Boolean) : []
      if (!selected || !names.length) continue
      if (c.enabled === false) continue
      for (const n of names) if (n !== selected) direct[n] = selected
    }
    return buildIdempotentAliasMap(direct)
  }
  return fallbackMap && typeof fallbackMap === 'object' ? buildIdempotentAliasMap(fallbackMap) : {}
}

function computeAliasSuggestions(scenesPreAlias, declaredSetPre) {
  const speakerFreq = new Map()
  for (const s of scenesPreAlias) {
    for (const [name, n] of Object.entries(s.speakerCounts || {})) speakerFreq.set(name, (speakerFreq.get(name) || 0) + n)
  }
  // 每个说话人挑「人物行里包含它且额外字数最少」的一个候选全称；全部 enabled=false 默认不合并，
  // 由用户在预览页勾选确认（避免「番役 / 番役头目」这类包含关系其实是两个人的误并）。
  const suggestions = []
  const sortedSpeakers = [...speakerFreq.entries()].filter(([s]) => s.length >= 2).sort((a, b) => b[1] - a[1])
  const usedLong = new Set()
  const GROUP_SUFFIX_RE = /(?:的人|旧部|手下|夫妇|亲兵|众人)$/
  for (const [shortName, count] of sortedSpeakers) {
    const matches = [...declaredSetPre].filter((d) => d.length > shortName.length && d.includes(shortName) && !usedLong.has(d) && !GROUP_SUFFIX_RE.test(d))
    if (!matches.length) continue
    matches.sort((a, b) => a.length - b.length || Number(speakerFreq.get(a) || 0) - Number(speakerFreq.get(b) || 0))
    const longName = matches[0]
    usedLong.add(longName)
    const longFreq = speakerFreq.get(longName) || 0
    suggestions.push({
      enabled: false,
      names: [shortName, longName],
      selected: count >= longFreq ? shortName : longName,
      shortCount: count,
      longCount: longFreq,
    })
  }
  return suggestions
}

export function analyzeFullScript(texts = [], options = {}) {
  const inputList = (Array.isArray(texts) ? texts : [])
    .map((t, idx) => ({ name: String(t?.name || `输入${idx + 1}`), text: String(t?.text || ''), idx }))
    .filter((t) => t.text.trim())
  const keepMusic = Boolean(options.keepMusic)

  const allLines = []
  const allRemovedLines = []
  for (const item of inputList) {
    const prep = prepareLines(item.text, { keepMusic, fileIndex: item.idx, fileName: item.name })
    allLines.push(...prep.lines)
    allRemovedLines.push(...prep.removedLines)
  }

  const groups = []
  const frontMatter = []
  let mode = 'single'
  const epHeadIdx = allLines.map((l, i) => (l.kind === 'ephead' ? i : -1)).filter((i) => i >= 0)

  if (epHeadIdx.length >= 2) {
    mode = 'episode-title'
    for (let i = 0; i < epHeadIdx[0]; i++) if (allLines[i].kind === 'line') frontMatter.push(allLines[i].text)
    for (let k = 0; k < epHeadIdx.length; k++) {
      const start = epHeadIdx[k]
      const end = k + 1 < epHeadIdx.length ? epHeadIdx[k + 1] : allLines.length
      groups.push({ title: allLines[start].title || `第 ${k + 1} 集`, lines: allLines.slice(start, end) })
    }
  } else {
    const rfSceneIdx = allLines.map((l, i) => (l.kind === 'scenehead' && /^\d+\s*-\s*\d+$/.test(l.numberText || '')) ? i : -1).filter((i) => i >= 0)
    const prefixes = rfSceneIdx.map((i) => Number(allLines[i].numberText.split(/[-–—]/)[0]))
    const distinctIncreasing = []
    for (const p of prefixes) if (!distinctIncreasing.includes(p)) distinctIncreasing.push(p)
    const isIncreasing = distinctIncreasing.every((p, i) => i === 0 || p > distinctIncreasing[i - 1])
    if (rfSceneIdx.length >= 2 && distinctIncreasing.length >= 2 && isIncreasing) {
      mode = 'redfruit-episode'
      const cutsAt = new Set([rfSceneIdx[0]])
      let lastP = prefixes[0]
      for (let k = 1; k < rfSceneIdx.length; k++) {
        if (prefixes[k] !== lastP && prefixes[k] > lastP) cutsAt.add(rfSceneIdx[k])
        lastP = prefixes[k]
      }
      const starts = [...cutsAt].sort((a, b) => a - b)
      if (starts[0] > 0) frontMatter.push(...allLines.slice(0, starts[0]).filter((l) => l.kind === 'line').map((l) => l.text))
      for (let k = 0; k < starts.length; k++) {
        const start = starts[k]
        const end = k + 1 < starts.length ? starts[k + 1] : allLines.length
        const p = Number(allLines[start].numberText.split(/[-–—]/)[0])
        groups.push({ title: `第 ${p} 集`, lines: allLines.slice(start, end) })
      }
    } else if (inputList.length > 1) {
      mode = 'multi-file'
      const fileGroups = inputList.map((item) => {
        const lines = allLines.filter((l) => l.fileIndex === item.idx)
        const head = lines.find((l) => l.kind === 'ephead')
        const fnNum = item.name.match(/第\s*([0-9一二三四五六七八九十百]+)\s*集/)?.[1] || item.name.match(/ep\s*0*(\d+)/i)?.[1]
        return { num: head?.num ?? (fnNum ? Number(fnNum) : null), title: head?.title || item.name.replace(/\.[^.]+$/, ''), lines, order: item.idx }
      })
      const sorted = [...fileGroups].sort((a, b) => {
        if (a.num != null && b.num != null && a.num !== b.num) return a.num - b.num
        return a.order - b.order
      })
      for (const g of sorted) groups.push({ title: g.title || `第 ${groups.length + 1} 集`, lines: g.lines })
    } else {
      groups.push({ title: epHeadIdx.length === 1 ? (allLines[epHeadIdx[0]].title || '第 1 集') : '第 1 集', lines: allLines })
    }
  }

  // 第一遍：未应用别名，只用于算高置信别名候选
  const preScenes = []
  const declaredSet = new Set()
  for (const g of groups) {
    const { blocks } = groupToSceneBlocks(g.lines, {}, keepMusic, {
      usedItems: new Set(), timeTracker: { lastSlot: '' },
    })
    for (const b of blocks) {
      const m = parseSceneBlockToModel(b)
      if (m) {
        preScenes.push(m)
        for (const c of m.declaredCast) declaredSet.add(c)
      }
    }
  }
  const defaultSuggestions = computeAliasSuggestions(preScenes, declaredSet)
  // 未显式传 aliasChoices 时默认不做任何人名合并（只剥括号小注），防止把不同角色误并；
  // 前端把用户勾选后的 aliasChoices 传回即按勾选合并。
  const hasUserAlias = Array.isArray(options.aliasChoices) || (options.aliasMap && typeof options.aliasMap === 'object')
  const effectiveAlias = hasUserAlias
    ? buildAliasMapFromChoices(options.aliasChoices, options.aliasMap)
    : {}

  // 第二遍：应用有效别名，生成最终场模型（timeTracker 跨组延续，保证跨集「片刻后」也能继承上一场时段）
  const scenes = []
  const groupsMeta = []
  const badScenes = []
  const usedItems = new Set()
  const timeTracker = { lastSlot: '' }
  const compoundScenes = []
  const unresolvedMetaScenes = []
  for (const g of groups) {
    const { blocks, notes, blockMeta } = groupToSceneBlocks(g.lines, effectiveAlias, keepMusic, { usedItems, timeTracker })
    let added = 0
    for (let j = 0; j < blocks.length; j++) {
      const model = parseSceneBlockToModel(blocks[j])
      if (!model) { badScenes.push(blocks[j][0]); continue }
      scenes.push(model)
      added++
      if (blockMeta[j]?.compound) compoundScenes.push({ sceneIndex: scenes.length - 1, header: model.blockText.split('\n')[0], rawMeta: blockMeta[j].rawMeta })
      if (blockMeta[j]?.unresolved) unresolvedMetaScenes.push({ sceneIndex: scenes.length - 1, header: model.blockText.split('\n')[0], rawMeta: blockMeta[j].rawMeta || blocks[j][0] })
    }
    const hookNote = notes.find((n) => n.type === 'hook')
    groupsMeta.push({ title: g.title, hook: hookNote?.value || '', sceneCount: added, sceneStart: scenes.length - added })
  }

  // 未进任何场块的正文行：明确卷首资料行归入已剔除资料（界面可见明细），其余一律列为未记账行并阻断导入。
  // ignoreLines 是用户在前端勾选「标记为资料并忽略」的结构化行标识（fileIndex + lineNo），
  // 不是文本反推：未知的卷首写法由用户拍板，代码不扩词表。
  const ignoreKeys = new Set((Array.isArray(options.ignoreLines) ? options.ignoreLines : [])
    .map((k) => `${Number(k?.fileIndex ?? 0)}:${Number(k?.lineNo ?? 0)}`))
  const unaccountedLines = []
  for (const item of allLines) {
    if (item.kind !== 'line' || usedItems.has(item)) continue
    if (ignoreKeys.has(`${item.fileIndex}:${item.lineNo}`)) {
      allRemovedLines.push({ fileIndex: item.fileIndex, fileName: item.fileName, lineNo: item.lineNo, bucket: 'meta', reason: '用户标记为资料（忽略）', text: item.text })
      continue
    }
    if (FRONT_META_LINE_RE.test(item.text) || /^《[^》]+》$/.test(item.text)) {
      allRemovedLines.push({ fileIndex: item.fileIndex, fileName: item.fileName, lineNo: item.lineNo, bucket: 'meta', reason: '卷首资料', text: item.text })
    } else {
      unaccountedLines.push({ fileIndex: item.fileIndex, fileName: item.fileName, lineNo: item.lineNo, text: item.text })
    }
  }

  // 疑似多集未识别（仅 mode=single 时判断）：场号里出现多个集号前缀、或同一集号的场号
  // 多次从 1 重新开始——这类输入无法自动按集切分，必须显式提示用户手动下刀。
  let multiEpisodeSuspect = null
  if (mode === 'single') {
    const numbered = allLines.filter((l) => l.kind === 'scenehead' && /^\d+\s*-\s*\d+$/.test(l.numberText || ''))
    if (numbered.length >= 2) {
      const parsed = numbered.map((l) => String(l.numberText).split(/[-–—]/).map((n) => Number(n.trim())))
      const distinctPrefixes = [...new Set(parsed.map(([p]) => p))]
      const startCount = new Map()
      for (const [p, s] of parsed) if (s === 1) startCount.set(p, (startCount.get(p) || 0) + 1)
      const restartCount = [...startCount.values()].filter((n) => n > 1).length
      if (distinctPrefixes.length >= 2 || restartCount > 0) {
        multiEpisodeSuspect = {
          reason: distinctPrefixes.length >= 2
            ? '场号里出现多个集号前缀，但集号不是递增顺序，系统无法自动按集切分'
            : '同一集号的场号多次从 1 重新开始，疑似一集一段的多集剧本',
          distinctPrefixes,
          restartCount,
        }
      }
    }
  }
  allRemovedLines.sort((a, b) => a.fileIndex - b.fileIndex || a.lineNo - b.lineNo)
  const removedCounts = {
    music: allRemovedLines.filter((r) => r.bucket === 'music').length,
    meta: allRemovedLines.filter((r) => r.bucket === 'meta').length,
    separators: allRemovedLines.filter((r) => r.bucket === 'sep').length,
  }

  const defaultCuts = groupsMeta.slice(1).map((g) => g.sceneStart)
  let titleSuggestion = ''
  for (const l of frontMatter) {
    const m = l.match(/^《?([^《》\n]{2,30})》?$/)
    if (m && !/^(类型|编剧|集数|目标|画幅|单集|题材|风格|故事|角色|分集|正文|创作|元信息)/.test(l)) { titleSuggestion = m[1]; break }
  }

  return {
    mode,
    titleSuggestion,
    scenes,
    groupsMeta,
    defaultCuts,
    removedCounts,
    removedLines: allRemovedLines,
    unaccountedLines,
    compoundScenes,
    unresolvedMetaScenes,
    aliasSuggestions: hasUserAlias && Array.isArray(options.aliasChoices)
      ? defaultSuggestions.map((s) => {
          const hit = options.aliasChoices.find((c) => Array.isArray(c?.names) && c.names.includes(s.names[0]) && c.names.includes(s.names[1]))
          return hit ? { ...s, enabled: hit.enabled !== false, selected: hit.selected || s.selected } : s
        })
      : defaultSuggestions,
    appliedAliasMap: effectiveAlias,
    badScenes,
    multiEpisodeSuspect,
    frontMatterPreview: frontMatter.slice(0, 30),
  }
}

function extractPlotSequence(text) {
  const doc = parseScriptDocument(text, { source: 'imported' })
  const out = []
  for (const sc of doc.scenes || []) {
    for (const b of (sc.blocks || [])) {
      if (b.type === 'dialogue') {
        const v = String(b.speech || '').replace(/\s+/g, '').replace(/["“”「」『』]/g, '')
        if (v) out.push('D:' + v)
      } else if (b.type === 'action') {
        if (isScriptMetaActionLine(b.text)) continue
        if (/^(?:全集|全片|本集|总)?(?:预估|预计|推荐|目标|最长|最大|精确|硬上限)?\s*时长\s*(?:上限|目标|预算)?\s*[：:]/.test(b.text.trim())) continue
        const v = String(b.text || '').replace(/^[△∆\s]+/, '').replace(/\s+/g, '')
        if (v) out.push('A:' + v)
      }
    }
  }
  return out
}

// 跨集开场衔接建议单一规则（后端产出，前端按 sceneStart 读取）：
// 有跳跃时间提示 → gap；同地点 + 非空时段相同 + 无跳跃提示 → continuous；其余 → scene。
function suggestOpeningMode(prevScene, curScene) {
  if (!prevScene || !curScene) return 'scene'
  if (TIME_JUMP_DETAIL_RE.test(prevScene.timeDetail || '') || TIME_JUMP_DETAIL_RE.test(curScene.timeDetail || '')) return 'gap'
  if (prevScene.location && prevScene.location === curScene.location
    && prevScene.time && curScene.time && prevScene.time === curScene.time
    && prevScene.time !== '（待补充）' && prevScene.timeDetail === curScene.timeDetail) return 'continuous'
  return 'scene'
}

export function buildEpisodesFromAnalysis(analysis, options = {}) {
  const totalScenes = analysis.scenes.length
  // 硬上限模式下允许「只导入合规集」：超上限的集标记 skipped，不参与守恒对账与落库。
  const skipOverMax = options.skipOverMax === true
  const durationMode = ['natural', 'target', 'maximum'].includes(options.durationMode) ? options.durationMode : 'natural'
  const seconds = Math.max(0, Number(options.durationSeconds) || 0)
  const maxSeconds = Math.max(seconds, Number(options.durationMaxSeconds) || 0)
  let durationLine = ''
  if (durationMode === 'target' && seconds > 0) durationLine = `目标时长：${maxSeconds > seconds ? `${seconds}-${maxSeconds}` : seconds}秒`
  if (durationMode === 'maximum' && seconds > 0) durationLine = `时长上限：${seconds}秒`

  // maximum 且未指定手动刀口时：按每场 estMax 在场界贪心装箱，绝不从一场中间下刀。
  // 用户手动微调过刀口（传入 cuts）则尊重手动结果，超上限的集在下方标 canImport=false。
  let cuts
  if (durationMode === 'maximum' && seconds > 0 && !Array.isArray(options.cuts)) {
    cuts = []
    let accMax = 0
    let start = 0
    for (let s = 0; s < totalScenes; s++) {
      const est = Number(analysis.scenes[s]?.estMax) || 0
      if (s > start && accMax + est > seconds) {
        cuts.push(s)
        start = s
        accMax = est
      } else {
        accMax += est
      }
    }
  } else {
    cuts = Array.isArray(options.cuts)
      ? options.cuts.map(Number).filter((n) => Number.isInteger(n) && n > 0 && n < totalScenes)
      : analysis.defaultCuts
  }
  cuts = [...new Set(cuts)].sort((a, b) => a - b)
  const bounds = [0, ...cuts, totalScenes]

  const titles = Array.isArray(options.titles) ? options.titles : []
  const episodes = []
  for (let k = 0; k < bounds.length - 1; k++) {
    const slice = analysis.scenes.slice(bounds[k], bounds[k + 1])
    const body = slice.map((s) => s.blockText).join('\n\n')
    const joined = durationLine ? `${durationLine}\n\n${body}\n` : `${body}\n`
    const doc = parseScriptDocument(joined, { source: 'imported' })
    const validation = validateScriptDocument(doc)
    const hint = parseScriptDurationHint(doc.normalizedText)
    const matchedGroup = analysis.groupsMeta.find((g) => g.sceneCount > 0 && bounds[k] >= g.sceneStart && bounds[k] < g.sceneStart + g.sceneCount)
    const isGroupBoundary = Boolean(matchedGroup && bounds[k] === matchedGroup.sceneStart)
    const defaultTitle = isGroupBoundary && matchedGroup.title ? matchedGroup.title : `第 ${k + 1} 集`
    const estMin = slice.reduce((sum, s) => sum + (s.estMin || 0), 0)
    const estMax = slice.reduce((sum, s) => sum + (s.estMax || 0), 0)
    const overMax = durationMode === 'maximum' && seconds > 0 && estMax > seconds
    const importBlockReason = overMax
      ? (slice.length === 1
        ? `单场「${slice[0].location || `第 ${bounds[k] + 1} 场`}」估算时长已达 ${slice[0].estMin}~${estMax} 秒，超过上限 ${seconds} 秒且场界内不可再切分。请调大上限、改用目标时长或精简该场`
        : `本集估算时长 ${estMin}~${estMax} 秒超过上限 ${seconds} 秒，请拆出部分场次或调大上限`)
      : ''
    const prevScene = bounds[k] > 0 ? analysis.scenes[bounds[k] - 1] : null
    const curScene = analysis.scenes[bounds[k]]
    episodes.push({
      index: k,
      title: String(titles[k] || '').trim() || defaultTitle,
      sceneCount: doc.scenes.length,
      sceneStart: bounds[k],
      sceneEnd: bounds[k + 1],
      charCount: body.length,
      estMin,
      estMax,
      firstLocation: slice[0]?.location || '',
      lastLocation: slice[slice.length - 1]?.location || '',
      lastLine: slice[slice.length - 1]?.lastLine || '',
      hook: isGroupBoundary ? (matchedGroup?.hook || '') : '',
      durationLabel: durationLine,
      durationKind: hint?.kind || 'natural',
      text: doc.normalizedText,
      issues: validation,
      overMax,
      skipped: overMax && skipOverMax,
      importBlockReason,
      suggestedOpeningMode: suggestOpeningMode(prevScene, curScene),
      canImport: validation.errors.length === 0 && slice.length > 0 && (!overMax || skipOverMax),
    })
  }

  const unaccounted = Array.isArray(analysis.unaccountedLines) ? analysis.unaccountedLines : []
  // 守恒对账只覆盖「会被导入的集」：被跳过（超上限）的集不进正文，也不该算进守恒。
  const kept = episodes.filter((e) => !e.skipped)
  const keptSceneIdx = new Set()
  for (const e of kept) for (let i = e.sceneStart; i < e.sceneEnd; i++) keptSceneIdx.add(i)
  const expected = analysis.scenes.filter((_, i) => keptSceneIdx.has(i)).flatMap((s) => extractPlotSequence(s.blockText))
  const actual = kept.flatMap((e) => extractPlotSequence(e.text))
  const plotConserved = expected.length === actual.length && expected.every((v, i) => v === actual[i])
  const conservationOk = unaccounted.length === 0 && plotConserved
  const suggestedOpeningModes = episodes.map((e) => (e.index === 0 ? 'scene' : e.suggestedOpeningMode))
  const errors = []
  if (unaccounted.length) {
    errors.push(`有 ${unaccounted.length} 行原文未被切分使用（如第 ${unaccounted[0].lineNo} 行「${unaccounted[0].text.slice(0, 30)}」），已阻止导入；请先清理或在预览中查看明细`)
  }
  if (!plotConserved) errors.push('剧情内容守恒校验未通过（动作或台词与切分前不一致），已阻止生成')

  return {
    episodes,
    cuts,
    conservationOk,
    unaccountedLines: unaccounted,
    suggestedOpeningModes,
    durationLine,
    errors,
    skippedCount: episodes.length - kept.length,
  }
}
