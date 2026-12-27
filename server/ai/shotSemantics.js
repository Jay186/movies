// 镜头语义结构：校验器 + 确定性渲染器（批次2b · 2026-11-12 剧本合同化）
// ---------------------------------------------------------------------------
// 定位：relations（角色间关系）/ characterPresence（在场形态）/ factBindings（事实承载）
// 三个结构化字段的唯一校验与渲染口径。纯函数叶子模块——不依赖 DB / LLM / config。
//   · 校验器供生成链（doubao.js 主生成与单镜重生成）与机检（scriptBeatCoverage）共用；
//   · 渲染器供出片编译（compileShot）确定性生成中/英文——与 renderFinalState 同模式，
//     不在出片时现场翻译；结构列不设 _en 副本（编译期渲染即英文事实源）。
// 词域对齐：posture 与 renderFinalState.FINAL_STATE_POSTURES 同源；relation 六型覆盖
// 剧本合同最常见的关系链（背对→趋近→接触→拥抱→叠合，facing 为正向面对）。
import { parseDialogue } from './dialogue.js'

export const RELATION_TYPES = Object.freeze(['back_to', 'approaching', 'contact', 'embracing', 'stacked', 'facing', 'occluded_by'])
export const POSTURE_TYPES = Object.freeze(['standing', 'seated', 'kneeling', 'prone', 'lying'])
export const FACT_KINDS = Object.freeze(['relation', 'posture', 'action', 'state'])
export const PRESENCE_MODES = Object.freeze(['full', 'partial', 'offscreen'])
export const FACT_CARRIERS = Object.freeze(['description', 'actionNote', 'relations', 'finalState'])

// 主创作、文件规整与纠偏共用格式；示例中的枚举必须是可实际通过校验的单值。
export function characterPresenceOutputRule({ required = true } = {}) {
  return `${required ? 'characterPresence 必填数组，逐一覆盖本镜 characters' : 'characterPresence 被输出时必须是数组，只登记原稿已明确的角色形态'}。每条必须包含 name 和 mode 两个键；role、parts 或姿态不能代替 mode。mode 必须从 ${PRESENCE_MODES.join('、')} 中选择一个非空字符串，不能填选项列表。
full=本镜有画内片段（不要求全身）；partial=仅明确局部入画，必须 parts 和 sameInstance:true；offscreen=整镜没有可见片段。台词 offscreen 只表示出声时刻，不覆盖整镜可见性。空镜允许 []。
以下是三种互斥形态的独立格式示例，name 替换为本镜资产名，按实际画面选择；不能给同一角色同时输出三条，也不能照示例把所有角色判成 full：
full 示例：{"name":"角色名","mode":"full"}
partial 示例：{"name":"角色名","mode":"partial","parts":["back_of_head"],"sameInstance":true}
offscreen 示例：{"name":"角色名","mode":"offscreen"}`
}

const RELATION_ZH = Object.freeze({
  back_to: '背对', approaching: '蹭近', contact: '接触', embracing: '拥抱', stacked: '叠合', facing: '面对', occluded_by: '被遮挡（仅局部可见）',
})
const RELATION_EN = Object.freeze({
  back_to: 'with their back to', approaching: 'edging closer to', contact: 'touching', embracing: 'embracing', stacked: 'stacked on', facing: 'facing', occluded_by: 'partially behind',
})
const POSTURE_ZH = Object.freeze({ standing: '站姿', seated: '坐姿', kneeling: '跪姿', prone: '趴姿', lying: '躺姿' })
const POSTURE_EN = Object.freeze({ standing: 'standing', seated: 'seated', kneeling: 'kneeling', prone: 'lying prone', lying: 'lying' })

function asTrimmedString(v) {
  return String(v || '').trim()
}

// 语义数组跨生成 JSON / DB JSON 文本 / UI 数组三种边界的统一读取口径。
// missing 保留旧空列语义；有效 [] 是显式空；损坏数据不能静默当成无登记。
export function parseSemanticArray(raw) {
  const provided = raw !== undefined
  if (raw === undefined || raw === null || (typeof raw === 'string' && !raw.trim())) {
    return { status: 'missing', entries: [], provided }
  }
  if (Array.isArray(raw)) return { status: 'valid', entries: raw, provided }
  if (typeof raw === 'string') {
    try {
      const entries = JSON.parse(raw)
      if (Array.isArray(entries)) return { status: 'valid', entries, provided }
    } catch { /* 下方统一报告非法数组 */ }
  }
  return { status: 'invalid', entries: [], provided }
}

const semanticNames = (raw) => parseSemanticArray(raw).entries
  .map((item) => asTrimmedString(item?.name || item)).filter(Boolean)

// relations: [{ a, b, type, phase('start'|'end'), aPart?, bPart? }]
export function normalizeRelations(raw) {
  const parsed = parseSemanticArray(raw)
  const errors = parsed.status === 'invalid' ? ['relations 必须是数组或有效的 JSON 数组'] : []
  const out = []
  for (const item of parsed.entries) {
    const a = asTrimmedString(item?.a)
    const b = asTrimmedString(item?.b)
    const type = asTrimmedString(item?.type)
    const phase = asTrimmedString(item?.phase) || 'end'
    if (!a || !b) { errors.push(`关系缺少主体/对象（${a || '?'}→${b || '?'}）`); continue }
    if (a === b) { errors.push(`关系主体与对象相同（${a}）`); continue }
    if (!RELATION_TYPES.includes(type)) { errors.push(`关系类型 ${type} 不在受控枚举`); continue }
    if (!['start', 'end'].includes(phase)) { errors.push(`关系 phase=${phase} 非法（start|end）`); continue }
    const entry = { a, b, type, phase }
    const aPart = asTrimmedString(item?.aPart)
    const bPart = asTrimmedString(item?.bPart)
    if (aPart) entry.aPart = aPart
    if (bPart) entry.bPart = bPart
    out.push(entry)
  }
  return { relations: out, errors }
}

// characterPresence: [{ name, mode('full'|'partial'|'offscreen'), parts?, role?, sameInstance? }]
// partial + sameInstance=true = 同一角色的局部入画（过肩后脑/手臂）——治「整只复制成第二个实例」。
export function normalizePresence(raw, { characters = [], knownCharacters = null, requireComplete = false } = {}) {
  const parsed = parseSemanticArray(raw)
  const errors = parsed.status === 'invalid' ? ['characterPresence 必须是数组或有效的 JSON 数组'] : []
  const declared = new Set(semanticNames(characters))
  const known = knownCharacters instanceof Set ? knownCharacters
    : knownCharacters ? new Set(semanticNames(knownCharacters)) : declared
  const out = []
  for (const item of parsed.entries) {
    const name = asTrimmedString(item?.name)
    const mode = asTrimmedString(item?.mode)
    if (!name) { errors.push('在场形态缺少角色名'); continue }
    if (!mode) { errors.push(`角色 ${name} 的 characterPresence.mode 缺失，必须选择 ${PRESENCE_MODES.join('、')} 中的一个`); continue }
    if (!PRESENCE_MODES.includes(mode)) { errors.push(`角色 ${name} 在场形态 ${JSON.stringify(mode)} 非法，必须选择 ${PRESENCE_MODES.join('、')} 中的一个`); continue }
    if (!known.has(name)) { errors.push(`角色 ${name} 不在合法角色名单内`); continue }
    if (mode !== 'offscreen' && !declared.has(name)) { errors.push(`角色 ${name} 可见但不在本镜 characters 声明内`); continue }
    const entry = { name, mode }
    const parts = (Array.isArray(item?.parts) ? item.parts : []).map((p) => asTrimmedString(p)).filter(Boolean)
    if (parts.length) entry.parts = parts
    if (mode === 'partial' && !parts.length) { errors.push(`角色 ${name} 局部入画必须声明 parts（如 back_of_head/shoulder）`); continue }
    if (mode === 'partial' && (item?.sameInstance === false || (requireComplete && item?.sameInstance !== true))) {
      errors.push(`角色 ${name} 局部入画必须声明 sameInstance:true（同一角色只有一个实例）`); continue
    }
    const role = asTrimmedString(item?.role)
    if (role) entry.role = role
    if (mode === 'partial' || item?.sameInstance === true) entry.sameInstance = true
    out.push(entry)
  }
  // 同一角色不得同时 full 与 partial（第二实例的另一种写法）
  const seen = new Map()
  for (const e of out) seen.set(e.name, (seen.get(e.name) || new Set()).add(e.mode))
  for (const [name, modes] of seen) {
    if (modes.size > 1) errors.push(`角色 ${name} 同时声明多种在场形态（${[...modes].join('/')}）——同一角色只有一个实例`)
  }
  if (requireComplete) {
    for (const name of declared) if (!seen.has(name)) errors.push(`角色 ${name} 缺少 characterPresence 在场形态声明`)
  }
  return { presence: out, errors }
}

// 在场形态描述整镜的可见片段，台词 offscreen 只描述出声时刻。
// 显式 full/partial 不被全画外台词覆盖；旧镜缺登记时保持原台词兼容口径。
// 此处不从首末 worldState 反推整镜，也不替生成/写入侧判定资产是否真实存在。
export function resolveCharacterVisibility(shot = {}, { knownCharacters = null } = {}) {
  const characters = semanticNames(shot.characters)
  const raw = shot.characterPresence !== undefined ? shot.characterPresence : shot.character_presence_json
  const parsed = parseSemanticArray(raw)
  const allowed = knownCharacters || new Set([
    ...characters,
    ...parsed.entries.filter((item) => item?.mode === 'offscreen').map((item) => asTrimmedString(item?.name)).filter(Boolean),
  ])
  const normalized = normalizePresence(raw, { characters, knownCharacters: allowed })
  const errors = [...normalized.errors]
  const byName = new Map(normalized.presence.map((item) => [item.name, item]))
  const onScreenSpeakers = new Set()
  const offscreenSpeakers = new Set()
  for (const line of parseDialogue(shot.dialogue)) {
    const name = asTrimmedString(line?.character || line?.speaker || line?.name)
    if (!name) continue
    if (line?.offscreen === true || line?.offScreen === true || line?.offscreen === 1) offscreenSpeakers.add(name)
    else onScreenSpeakers.add(name)
  }
  const offscreenSpeakerNames = [...offscreenSpeakers].filter((name) => !onScreenSpeakers.has(name))
  const legacyOffscreen = new Set(offscreenSpeakerNames)
  const visibleNames = []
  const offscreenNames = []
  const partialByName = new Map()
  for (const name of new Set([...characters, ...byName.keys()])) {
    const entry = byName.get(name)
    if (entry?.mode === 'offscreen' || (!entry && legacyOffscreen.has(name))) offscreenNames.push(name)
    else if (characters.includes(name)) {
      visibleNames.push(name)
      if (entry?.mode === 'partial') partialByName.set(name, entry)
    }
    if (entry?.mode === 'offscreen' && onScreenSpeakers.has(name)) errors.push(`角色 ${name} 整镜画外声明与画内台词冲突`)
  }
  return { visibleNames, partialByName, offscreenNames, offscreenSpeakerNames, offscreenSpeechNames: [...offscreenSpeakers], errors, presenceStatus: parsed.status }
}

// factBindings: [{ factId, carrier, evidence? }]——factId 必须在本镜绑定拍点的事实集内；
// carrier 为 actionNote/description/finalState 时 evidence 必须是对应字段的真实子串（假绑定防线）。
export function normalizeFactBindings(raw, { beatFacts = [], fields = {} } = {}) {
  const parsed = parseSemanticArray(raw)
  const errors = parsed.status === 'invalid' ? ['factBindings 必须是数组或有效的 JSON 数组'] : []
  const factIndex = new Map()
  for (const bf of Array.isArray(beatFacts) ? beatFacts : []) {
    for (const fact of Array.isArray(bf?.facts) ? bf.facts : []) {
      const key = String(fact.factId)
      if (!factIndex.has(key)) factIndex.set(key, [])
      factIndex.get(key).push({ fact, beatId: bf.id ?? bf.beatId, beatOrdinal: bf.ordinal })
    }
  }
  const out = []
  for (const item of parsed.entries) {
    let factId = asTrimmedString(item?.factId)
    let beatOrdinal = item?.beatOrdinal
    // 模型偶发把清单展示标签「拍点#1/f1」整体抄进 factId（2026-11-22 ep48 提取实证）：
    // 拆回编号与拍点序号——提示词侧已同步澄清格式，此处做容错兜底，合法输入不受影响。
    const tag = factId.match(/^(?:拍点)?\s*#?(\d+)\/(f\d+)$/i)
    if (tag) { factId = tag[2]; if (beatOrdinal === undefined) beatOrdinal = Number(tag[1]) }
    const carrier = asTrimmedString(item?.carrier)
    const evidence = asTrimmedString(item?.evidence)
    if (!factIndex.size) { errors.push('本镜没有已绑定拍点的事实，不能声明 factBindings'); break }
    const matches = (factIndex.get(factId) || []).filter((entry) =>
      (item?.beatId === undefined || String(entry.beatId) === String(item.beatId))
      && (beatOrdinal === undefined || Number(entry.beatOrdinal) === Number(beatOrdinal)))
    if (!matches.length) { errors.push(`factId ${factId} 不在本镜绑定拍点的事实集内`); continue }
    if (matches.length > 1) { errors.push(`factId ${factId} 在多个拍点中重复，必须用 beatId 或 beatOrdinal 明确来源`); continue }
    if (!FACT_CARRIERS.includes(carrier)) { errors.push(`事实 ${factId} 承载位 ${carrier} 非法`); continue }
    if (carrier === 'actionNote' || carrier === 'description' || carrier === 'finalState') {
      const host = String(fields[carrier] || '')
      if (!evidence) { errors.push(`事实 ${factId} 承载于 ${carrier} 必须给 evidence 子串`); continue }
      if (!host.includes(evidence)) { errors.push(`事实 ${factId} 的 evidence 不在 ${carrier} 原文中（假绑定）`); continue }
    }
    out.push({ factId, ...(item.beatId !== undefined ? { beatId: matches[0].beatId } : {}),
      ...(beatOrdinal !== undefined ? { beatOrdinal: Number(matches[0].beatOrdinal) } : {}),
      carrier, ...(evidence ? { evidence } : {}) })
  }
  return { bindings: out, errors }
}

// 事实的中文一行式（提示词注入与机检文案共用）：背对(一二→布布) / 躺(一二) / 轻拍床单(一二→床单)。
export function factLabelZh(fact) {
  if (!fact) return ''
  const subject = asTrimmedString(fact.subject)
  const object = asTrimmedString(fact.object)
  if (fact.kind === 'relation') return `${RELATION_ZH[fact.type] || fact.type}(${subject}${object ? `→${object}` : ''})`
  if (fact.kind === 'posture') return `${POSTURE_ZH[fact.type] || fact.type}(${subject})`
  return `${fact.type}(${subject}${object ? `→${object}` : ''})`
}

// 生成链合并口径：三项一起校验，errors 汇总给定向重试注记。
// 2026-11-22 减法第一刀：relations/factBindings 不再是必出字段——
// 剧本事实由 description/actionNote 文字承载，AI 不再填机器表格。
// 仍保留结构校验：存量分镜若带有这两个结构，按原格式校验，读写两侧不变。
export function normalizeShotSemantics(creative, { characters = [], knownCharacters = null, requireComplete = false, beatFacts = [], fields = {} } = {}) {
  const rel = normalizeRelations(creative?.relations)
  const pre = normalizePresence(creative?.characterPresence, { characters, knownCharacters, requireComplete })
  const bind = normalizeFactBindings(creative?.factBindings, { beatFacts, fields })
  const errors = [...rel.errors, ...pre.errors, ...bind.errors]
  return {
    relations: rel.relations,
    presence: pre.presence,
    bindings: bind.bindings,
    errors,
    required: requireComplete,
  }
}

// ── 确定性渲染（编译期消费；结构列不设 _en 副本）────────────────────────────
export function renderRelationsZh(relations) {
  const list = Array.isArray(relations) ? relations : []
  if (!list.length) return ''
  return list.map((r) => {
    const aPart = r.aPart ? `${r.a}的${r.aPart}` : r.a
    const bPart = r.bPart ? `${r.b}的${r.bPart}` : r.b
    const phase = r.phase === 'start' ? '开场' : '收尾'
    return `${phase}${aPart}${RELATION_ZH[r.type] || r.type}${bPart}`
  }).join('；')
}

// 遮挡窥见可见部位英文词域（ snake_case → 自然英文短语；未列入键按通用下划线转空格处理，零 LLM 翻译）。
export const OCCLUSION_PART_EN = Object.freeze({
  robe_hem: 'hem of the garment',
  hem: 'hem edge',
  garment_edge: 'edge of the garment',
  sleeve_cuff: 'sleeve cuff',
  sleeve: 'sleeve',
  collar: 'collar edge',
  shoulder_edge: 'shoulder edge',
  silhouette_edge: 'outer edge of the silhouette',
  side_profile: 'side outline of the head',
  back_of_head: 'back of the head',
  hand: 'hand',
})
const occlusionPartEn = (part) => OCCLUSION_PART_EN[part] || String(part || '').trim().replace(/_/g, ' ')

export function renderRelationsEn(relations) {
  const list = Array.isArray(relations) ? relations : []
  if (!list.length) return ''
  return list.map((r) => {
    if (r.type === 'occluded_by') {
      // 纯正向物理遮挡句（避免 not/no 等负向词与 frame/composition 等 H13 禁用词根）：
      // 遮挡物置于主体与镜头之间，仅声明可见的部位出现在画面中。
      const partEn = r.aPart ? occlusionPartEn(r.aPart) : 'a small visible portion of the garment'
      return `${r.b} sits between the viewer and ${r.a}, and only the ${partEn} of ${r.a} is visible behind ${r.b}`
    }
    const aPart = r.aPart ? `${r.a}'s ${r.aPart}` : r.a
    const bPart = r.bPart ? `${r.b}'s ${r.bPart}` : r.b
    return `${aPart} ${RELATION_EN[r.type] || r.type} ${bPart}`
  }).join('; ')
}

// 局部入画只表达可见部位和同一实例，不推断前后景、机位或占幅。
// nameEn（2026-11-18）：结构列的 name 是中文名，英文稿必须用英文名指称（调用方从参考图行
// 取 labelEn 传入），否则 CJK 残留 + 与 <Subject N> 两套指称削弱同实例绑定。
// 同实例句改正面措辞（2026-11-18）：旧句 "(not a second instance)" 携带否定+「second instance」
// 概念词，违反本项目 cfg=1 正向通道措辞纪律（写 no X 反而引出 X）——改为正面陈述。
export function renderPresenceEntryEn(entry, opts = {}) {
  if (!entry || entry.mode !== 'partial') return ''
  const parts = (Array.isArray(entry.parts) ? entry.parts : []).map((part) => String(part || '').replace(/_/g, ' ')).filter(Boolean).join(' and ')
  if (!parts) return ''
  const nameEn = String(opts.nameEn || '').trim() || String(entry.name || '').trim()
  return `In this shot, only the following parts of ${nameEn} are visible: ${parts}. They belong to the same single character.`
}

export function renderPresenceEn(presence) {
  const list = Array.isArray(presence) ? presence : []
  const partial = list.filter((p) => p.mode === 'partial')
  if (!partial.length) return ''
  return partial.map((p) => renderPresenceEntryEn(p).replace(/\.$/, '')).join('; ')
}
