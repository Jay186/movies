// 跨集资产主档对齐（治本：防同一角色/道具跨集裂名、防场景道具跨集重复出图描述漂移）。
// 两个接入点：
//   1. 提取前 buildMasterContextForExtraction(projectId)：把项目已锁定主档名单与命名规则注入 extractAssets 提示词；
//   2. 落库前 alignAssetsWithProjectMasters(projectId, episodeId, norm)：在 persistAssets 统一入口做代码级强制归一、
//      同名合并去重与场景/道具跨集继承（描述+英文+参考图整套同源），不依赖模型自觉。
import { query } from '../db.js'
import { config } from '../config.js'
import { assetNameKey } from './shared.js'
import { findProjectCharacter } from '../characterLibrary.js'
import { buildAliasMapFromRules, canonicalizeName } from './assetAliasRules.js'

const TYPE_LABEL = { character: '角色', prop: '道具', scene: '场景' }

// 项目命名别名规则的统一读取口（提取提示词注入、落库归一、计划层资产归一共用，避免各写一条 SQL）。
export function loadAssetAliasRules(projectId) {
  if (!projectId) return []
  return query('SELECT asset_type, alias, canonical FROM project_asset_aliases WHERE project_id = ? AND enabled = 1 ORDER BY asset_type, id', [projectId])
}

export function buildMasterContextForExtraction(projectId) {
  if (!projectId) return ''
  const masters = query('SELECT name, description FROM project_characters WHERE project_id = ? ORDER BY id LIMIT 80', [projectId])
  const propNames = query('SELECT DISTINCT p.name FROM props p JOIN episodes e ON e.id = p.episode_id WHERE e.project_id = ? ORDER BY p.name LIMIT 150', [projectId]).map((r) => r.name)
  const sceneNames = query('SELECT DISTINCT s.title FROM scenes s JOIN episodes e ON e.id = s.episode_id WHERE e.project_id = ? ORDER BY s.title LIMIT 150', [projectId]).map((r) => r.title)
  const rules = loadAssetAliasRules(projectId)

  if (!masters.length && !propNames.length && !sceneNames.length && !rules.length) return ''

  const lines = ['【本项目已锁定资产名单与命名规则（最高优先级命名约束）】']
  lines.push('下列角色、场景、道具已在本项目建档。只要本集出现的是同一个实体（哪怕剧本用了简称、职务、别名或描述措辞不同），输出的 name 必须逐字使用给定的主档名，禁止改用它的全称/简称/近义词另起新名；只有确定是全新的实体才允许使用新名字。')
  if (masters.length) {
    lines.push('已建角色主档（name 必须逐字沿用）：')
    for (const m of masters) lines.push(`- ${m.name}${m.description ? `（外观摘要：${String(m.description).slice(0, 70)}…）` : ''}`)
  }
  if (sceneNames.length) lines.push(`已建场景名（同一空间逐字沿用）：${sceneNames.join('、')}`)
  if (propNames.length) lines.push(`已建道具名（同一物件逐字沿用）：${propNames.join('、')}`)

  if (rules.length) {
    lines.push('本剧统一命名规则（无论原文出现哪个别名，提取出的 name 一律写成对应的统一主名）：')
    const grouped = new Map()
    for (const r of rules) {
      const label = TYPE_LABEL[r.asset_type] || '角色'
      if (!grouped.has(label)) grouped.set(label, new Map())
      const g = grouped.get(label)
      if (!g.has(r.canonical)) g.set(r.canonical, [])
      if (!g.get(r.canonical).includes(r.alias)) g.get(r.canonical).push(r.alias)
    }
    for (const [label, g] of grouped) {
      for (const [canonical, aliases] of g) lines.push(`- ${label}：${aliases.join(' / ')} → 统一叫「${canonical}」`)
    }
  }
  lines.push('注意：对已在上方列出的实体，即使本集有同名或外观描述更详细的版本，name 也只能用主档名；外观描述照常写本集可见特征（落库时已有参考图的主档不会被覆盖）。')
  return lines.join('\n')
}

// 跨集角色原文证据：只用「角色名」纯字符串匹配检索原句（零业务称谓词表），分两块产出——
//   ① 全剧身份线索（其他已确认集）：只供模型认本体身份（性别/年龄/是否宦官等），严禁后文身份改本集穿衣；
//   ② 本段穿戴线索（相邻前后各一集）：只在本集没写服饰时参考穿戴，防隐藏身份剧提前套后期换装。
export function buildCrossEpisodeCharacterEvidence(projectId, episodeId, { scriptScenes = [], scriptContent = '' } = {}) {
  if (!projectId || !episodeId) return ''
  const masterNames = query('SELECT name FROM project_characters WHERE project_id = ? ORDER BY id', [projectId]).map((r) => r.name)
  const castNames = (Array.isArray(scriptScenes) ? scriptScenes : [])
    .flatMap((s) => (Array.isArray(s?.cast) ? s.cast : []))
  const names = [...new Set([...masterNames, ...castNames]
    .map((n) => String(n || '').trim())
    .filter((n) => n.length >= 2 && (!scriptContent || scriptContent.includes(n))))]
  if (!names.length) return ''

  let episodes = query(
    "SELECT id, episode_number, script_content FROM episodes WHERE project_id = ? AND script_confirmed = 1 AND script_content IS NOT NULL AND TRIM(script_content) != '' ORDER BY episode_number, id",
    [projectId],
  )
  if (!episodes.length) {
    episodes = query(
      "SELECT id, episode_number, script_content FROM episodes WHERE project_id = ? AND script_content IS NOT NULL AND TRIM(script_content) != '' ORDER BY episode_number, id",
      [projectId],
    )
  }
  const current = episodes.find((e) => Number(e.id) === Number(episodeId))
  if (!current) return ''
  const currentNum = Number(current.episode_number)
  const otherEps = episodes.filter((e) => Number(e.id) !== Number(episodeId))
  if (!otherEps.length) return ''

  // 严格按集号 ±1 判相邻：缺中间集（如只有第1集与第30集）时严禁把第30集当第1集的相邻集
  const adjacentEps = otherEps.filter((e) => Math.abs(Number(e.episode_number) - currentNum) === 1)

  const epLines = new Map(episodes.map((e) => [e.id, String(e.script_content || '').split(/\r?\n/).map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean)]))
  const perChar = Number(config.assetExtraction?.crossEpisodePerCharLines) || 32
  const maxChars = Number(config.assetExtraction?.crossEpisodeMaxChars) || 24000

  // 「人物：A B C」这类名单/结构行去掉名字与标点后剩余文字极少，对认人穿衣零信息量，直接滤掉。
  const isNoiseLine = (line, name) =>
    line.split(name).join('').replace(/[\s：:，。、,.！!？?（）()"“”‘’'·—\-0-9]/g, '').length < 6

  // 片段带下一行短对白：跨行揭示身份（如「△角色登场」下一行「参见太子殿下」）不会丢。
  const snippetOf = (lines, k, name) => {
    const line = lines[k]
    const idx = line.indexOf(name)
    const start = Math.max(0, idx - 40)
    const end = Math.min(line.length, idx + name.length + 130)
    let text = `${start > 0 ? '…' : ''}${line.slice(start, end)}${end < line.length ? '…' : ''}`
    const nxt = lines[k + 1] || ''
    if (nxt && nxt.length <= 90 && !/^\d+[-－—]\d+/.test(nxt)) text += ` ／ ${nxt}`
    return text.length > 280 ? text.slice(0, 280) : text
  }

  // 身份高优信号只用通用语法结构（名字附近第一人称「我」自述、名字后「那个/这个」回指称谓），
  // 判定窗口只取本行、不取拼接的下一行（防邻行第一人称污染），且零身份业务词表。
  const isIdentityHint = (line, name) => {
    const idx = line.indexOf(name)
    const before = line.slice(Math.max(0, idx - 20), idx)
    const after = line.slice(idx + name.length, idx + name.length + 30)
    return before.includes('我') || after.includes('我') || /那个|这个/.test(after)
  }

  const sampleEvenly = (list, cap) => {
    if (list.length <= cap) return list
    const out = []
    const idxSet = new Set()
    for (let i = 0; i < cap; i++) {
      const pickIdx = cap === 1 ? 0 : Math.round((i * (list.length - 1)) / (cap - 1))
      if (idxSet.has(pickIdx)) continue
      idxSet.add(pickIdx)
      out.push(list[pickIdx])
    }
    return out
  }

  const identityLinesFor = (name) => {
    const pri = []
    const rest = []
    const seen = new Set()
    for (const ep of otherEps) {
      const lines = epLines.get(ep.id) || []
      for (let k = 0; k < lines.length; k++) {
        const line = lines[k]
        if (!line.includes(name) || isNoiseLine(line, name)) continue
        const snip = snippetOf(lines, k, name)
        if (seen.has(snip)) continue
        seen.add(snip)
        const item = { epNum: ep.episode_number, text: snip }
        if (isIdentityHint(line, name)) pri.push(item)
        else rest.push(item)
      }
    }
    // 高优身份句优先全保留（超名额才均匀抽），余量再用普通行补齐；高优排前，按字符预算截断先砍低优补充句。
    const priPicked = sampleEvenly(pri, perChar)
    const restPicked = priPicked.length >= perChar ? [] : sampleEvenly(rest, perChar - priPicked.length)
    return [...priPicked, ...restPicked].map((s) => `（第${s.epNum}集）${s.text}`)
  }

  const wearLinesFor = (name) => {
    const out = []
    const seen = new Set()
    for (const ep of adjacentEps) {
      const lines = epLines.get(ep.id) || []
      for (let k = 0; k < lines.length; k++) {
        const line = lines[k]
        if (!line.includes(name) || isNoiseLine(line, name)) continue
        const snip = snippetOf(lines, k, name)
        if (seen.has(snip)) continue
        seen.add(snip)
        out.push({ epNum: ep.episode_number, text: snip })
      }
    }
    return sampleEvenly(out, Math.min(8, perChar)).map((s) => `（第${s.epNum}集）${s.text}`)
  }

  const joinLen = (arr) => (arr.length ? arr.join('\n').length : 0)
  const fitLines = (lines, budget) => {
    const out = []
    let used = 0
    for (const l of lines || []) {
      const add = (out.length ? 1 : 0) + l.length
      if (used + add > budget) break
      out.push(l)
      used += add
    }
    return out
  }

  const header = [
    '【跨集剧本原文证据（平台按角色名检索的原句，非主档摘要）】',
    '使用硬规则（优先级高于上方主档外观摘要）：',
    '1. 认人看全剧：下方【全剧身份线索】只用于确认角色的生理本体与长期身份事实（如性别、年龄段、物种、是否宦官等被后文原句明确点破的本体属性），纠正本集未明写身份造成的误判。',
    '2. 穿衣只看本段：角色服装只写本集剧本实际可见穿戴；本集未写服饰时，才可参考【本段穿戴线索】里相邻集的穿戴（相邻集若已明确写换装则除外）。严禁用后期才揭晓的身份头衔、身份制服或后期换装去改本集穿着——微服私访、伪装、隐藏身份期间，前期伪装打扮就是本段正确外观。',
    '3. 上方主档外观摘要只用于对齐名字；当主档摘要与下方原文证据冲突时，按原文证据写出本集正确的角色 description（平台会把差异列给用户拍板，不会静默覆盖）。',
  ].join('\n')

  const items = []
  for (const name of names) {
    const idLines = identityLinesFor(name)
    const wearLines = wearLinesFor(name)
    if (!idLines.length && !wearLines.length) continue
    items.push({ name, idLines, wearLines, need: joinLen(idLines) + joinLen(wearLines) })
  }
  if (!items.length) return ''

  // 按角色水位线分预算：小需求角色先全额满足，剩余预算再均分给需求大的角色，防话多的角色挤没其他角色。
  let pool = Math.max(1000, maxChars - header.length - 200)
  const grants = new Array(items.length).fill(0)
  let pending = items.map((_, i) => i)
  while (pending.length && pool > 0) {
    const share = pool / pending.length
    const fit = pending.filter((i) => items[i].need <= share)
    if (!fit.length) break
    for (const i of fit) { grants[i] = items[i].need; pool -= items[i].need }
    const fitSet = new Set(fit)
    pending = pending.filter((i) => !fitSet.has(i))
  }
  for (const i of pending) grants[i] = Math.max(0, pool / pending.length)

  const identityBlocks = []
  const wearBlocks = []
  for (let i = 0; i < items.length; i++) {
    const { name, idLines, wearLines } = items[i]
    const g = grants[i]
    // 预算充足时原样全给；只有该角色总需求超配额时才压缩穿戴区（上限 25%，保底首条完整句），余额还给身份区。
    const wBudget = !wearLines.length
      ? 0
      : (items[i].need <= g
          ? joinLen(wearLines)
          : Math.min(joinLen(wearLines), Math.max(wearLines[0].length, Math.floor(g * 0.25))))
    const wPicked = wearLines.length ? fitLines(wearLines, wBudget) : []
    const wLen = joinLen(wPicked)
    const idPicked = fitLines(idLines, Math.max(0, g - wLen))
    if (idPicked.length) identityBlocks.push(`◆ ${name}\n${idPicked.join('\n')}`)
    if (wPicked.length) wearBlocks.push(`◆ ${name}\n${wPicked.join('\n')}`)
  }
  if (!identityBlocks.length && !wearBlocks.length) return ''

  const part1 = `一、全剧身份线索（只认本体，不改本集衣服）：\n${identityBlocks.join('\n')}`
  const part2 = wearBlocks.length ? `\n\n二、本段穿戴线索（仅本集未写服饰时参考相邻集穿戴）：\n${wearBlocks.join('\n')}` : ''
  const full = `${header}\n\n${part1}${part2}`
  return full.length > maxChars ? `${full.slice(0, maxChars)}\n…（证据过长按预算截断）` : full
}

function mergeByKey(list, keyOf, mergeFields) {
  const order = []
  const byKey = new Map()
  for (const item of list || []) {
    const k = keyOf(item)
    if (!k) continue
    if (!byKey.has(k)) { byKey.set(k, { ...item }); order.push(k) }
    else mergeFields(byKey.get(k), item)
  }
  return order.map((k) => byKey.get(k))
}

export function alignAssetsWithProjectMasters(projectId, episodeId, norm = {}) {
  if (!projectId) return norm
  const rules = loadAssetAliasRules(projectId)
  const charMap = buildAliasMapFromRules(rules.filter((r) => r.asset_type === 'character'))
  const propMap = buildAliasMapFromRules(rules.filter((r) => r.asset_type === 'prop'))
  const sceneMap = buildAliasMapFromRules(rules.filter((r) => r.asset_type === 'scene'))

  // ── 角色：别名归一 → 命中项目主档逐字沿用主档名 → 同名合并 ──
  const charList = (Array.isArray(norm.characters) ? norm.characters : []).map((c) => {
    const isStr = typeof c === 'string'
    const rawName = isStr ? c : (c?.name || '')
    let name = canonicalizeName(rawName, charMap)
    const master = findProjectCharacter(projectId, { name })
    if (master) name = master.name
    return isStr ? { name } : { ...c, name }
  })
  const characters = mergeByKey(charList, (c) => assetNameKey(c.name), (acc, cur) => {
    if (!acc.description && cur.description) {
      acc.description = cur.description
      acc.descriptionEn = cur.descriptionEn ?? cur.description_en
    }
    if (!acc.role && cur.role) acc.role = cur.role
  })

  // ── 跨集其他集已有行（有图优先、其次最新行），同时按原名与归一后别名索引 ──
  const otherProps = query(
    `SELECT p.* FROM props p JOIN episodes e ON e.id = p.episode_id
     WHERE e.project_id = ? AND p.episode_id != ? ORDER BY (p.image_url != '') DESC, p.id DESC`,
    [projectId, episodeId]
  )
  const propSources = new Map()
  for (const r of otherProps) {
    for (const key of [assetNameKey(r.name), assetNameKey(canonicalizeName(r.name, propMap))]) {
      if (key && !propSources.has(key)) propSources.set(key, r)
    }
  }

  const otherScenes = query(
    `SELECT s.* FROM scenes s JOIN episodes e ON e.id = s.episode_id
     WHERE e.project_id = ? AND s.episode_id != ? ORDER BY (s.image_url != '') DESC, s.id DESC`,
    [projectId, episodeId]
  )
  const sceneSources = new Map()
  for (const r of otherScenes) {
    for (const key of [assetNameKey(r.title), assetNameKey(canonicalizeName(r.title, sceneMap))]) {
      if (key && !sceneSources.has(key)) sceneSources.set(key, r)
    }
  }

  // ── 道具：名字别名归一 + owner 角色别名归一 + 同名合并 + 跨集继承描述/英文/图片 ──
  const propList = (Array.isArray(norm.props) ? norm.props : []).map((p) => {
    const isStr = typeof p === 'string'
    const rawName = isStr ? p : (p?.name || '')
    const name = canonicalizeName(rawName, propMap)
    if (isStr) return { name }
    const owner = p.owner ? canonicalizeName(p.owner, charMap) : p.owner
    return { ...p, name, owner }
  })
  const propsMerged = mergeByKey(propList, (p) => assetNameKey(p.name), (acc, cur) => {
    if (!acc.description && cur.description) {
      acc.description = cur.description
      acc.descriptionEn = cur.descriptionEn ?? cur.description_en
    }
    if ((!acc.states || !acc.states.length) && cur.states?.length) acc.states = cur.states
  })
  const props = propsMerged.map((p) => {
    const src = propSources.get(assetNameKey(p.name))
    if (!src) return p
    const next = { ...p }
    if (src.description) {
      next.description = src.description
      next.descriptionEn = src.description_en || ''
      next.description_en = src.description_en || ''
    }
    if (src.name_en) next.nameEn = src.name_en
    if (src.image_url) { next.image_url = src.image_url; next.imageUrl = src.image_url }
    return next
  })

  // ── 场景：名字别名归一 + 场景内道具引用同步归一 + 跨集继承 summary/英文/图片 ──
  const sceneList = (Array.isArray(norm.scenes) ? norm.scenes : []).map((s) => {
    const isStr = typeof s === 'string'
    const rawName = isStr ? s : (s?.name || s?.title || '')
    const name = canonicalizeName(rawName, sceneMap)
    if (isStr) return { name }
    const next = { ...s, name }
    if (Array.isArray(s.props)) next.props = [...new Set(s.props.map((pn) => canonicalizeName(pn, propMap)))]
    return next
  })
  const scenesMerged = mergeByKey(sceneList, (s) => assetNameKey(s.name), (acc, cur) => {
    if (!acc.description && cur.description) {
      acc.description = cur.description
      acc.summaryEn = cur.summaryEn ?? cur.summary_en
    }
  })
  const scenes = scenesMerged.map((s) => {
    const src = sceneSources.get(assetNameKey(s.name))
    if (!src) return s
    const next = { ...s }
    if (src.summary) {
      next.description = src.summary
      next.summaryEn = src.summary_en || ''
      next.summary_en = src.summary_en || ''
    }
    if (src.title_en) next.titleEn = src.title_en
    if (src.image_url) { next.image_url = src.image_url; next.imageUrl = src.image_url }
    return next
  })

  return { ...norm, characters, props, scenes }
}
