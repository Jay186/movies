// 分场大纲持久化与编辑服务：正文、结构化场、版本和确认状态在同一事务演进。
// 场排序只改显示场号，stable_key 不变；拆分/合并只调整场边界，不静默删除正文。
import { randomUUID } from 'node:crypto'
import { query, queryOne, execute, transaction } from '../db.js'
import { parseScriptDocument, canonicalScriptText, detectSourceFormat } from './scriptDocument.js'
import { validateScriptDocument } from './scriptValidation.js'
import { loadScriptMetaLabels } from './scriptMetaLabels.js'
import { recordQualitySnapshot } from './qualitySnapshots.js'
import { buildScriptBeats } from './scriptBeats.js'

const EDITABLE_FIELDS = new Set([
  'title', 'summary', 'purpose', 'setType', 'location', 'time', 'weather',
  'cast', 'props', 'sourceText', 'beat',
])

function httpError(status, message, extra = {}) {
  const err = new Error(message)
  err.status = status
  Object.assign(err, extra)
  return err
}

function parseJson(value, fallback) {
  try {
    const parsed = JSON.parse(value)
    return parsed ?? fallback
  } catch {
    return fallback
  }
}

function metaLabelsForEpisode(episode) {
  return loadScriptMetaLabels(episode?.project_id)
}

function episodeOrThrow(episodeId) {
  const episode = queryOne('SELECT * FROM episodes WHERE id = ?', [episodeId])
  if (!episode) throw httpError(404, '集不存在')
  return episode
}

function rowToScene(row) {
  return {
    id: row.id,
    stableKey: row.stable_key || '',
    sceneNumber: row.scene_number,
    title: row.title || '',
    summary: row.summary || '',
    purpose: row.purpose || '',
    setType: row.set_type || '',
    location: row.location || '',
    time: row.time || '',
    weather: row.weather || '',
    cast: parseJson(row.cast_json, []),
    props: parseJson(row.props_json, []),
    beat: row.beat || '',
    breakdown: parseJson(row.breakdown_json, []),
    sourceText: row.source_text || '',
    sourceStart: row.source_start || 0,
    sourceEnd: row.source_end || 0,
    headingKind: row.heading_kind || '',
    parseMethod: row.parse_method || 'auto',
    updatedAt: row.updated_at || '',
  }
}

function serializeOutline(episodeId) {
  const episode = episodeOrThrow(episodeId)
  const rows = query('SELECT * FROM episode_script_scenes WHERE episode_id = ? ORDER BY scene_number, id', [episodeId])
  return {
    episodeId,
    scriptContent: episode.script_content || '',
    scriptSource: episode.script_source || 'edited',
    scriptFormat: episode.script_format || '',
    outlineVersion: episode.outline_version || 0,
    outlineConfirmed: !!episode.outline_confirmed,
    confirmedOutlineVersion: episode.confirmed_outline_version || 0,
    scriptConfirmed: !!episode.script_confirmed,
    scenes: rows.map(rowToScene),
  }
}

function stableKeysForNextVersion(episodeId, count) {
  const existing = query('SELECT stable_key FROM episode_script_scenes WHERE episode_id = ? ORDER BY scene_number, id', [episodeId])
    .map((r) => r.stable_key || '')
  return Array.from({ length: count }, (_, i) => existing[i] || randomUUID())
}

function documentWithStableKeys(document, stableKeys) {
  document.scenes.forEach((scene, index) => {
    scene.id = stableKeys[index]
    scene.stableKey = stableKeys[index]
  })
  return document
}

// 轨道二值化（无条件不变式，2026-11-03 红果格式全链路重构）：
//   script_format 为空或 'redfruit' → 红果轨道（新集默认走红果，与「不要搞多套」裁定一致）；
//   其余非空值（platform/industry/mixed/production-info/none）→ 平台轨道（存量永久锁平台）。
// 存量剧本永久保持平台格式：任何输入不转红果——防线是无条件不变式，不依赖模式检测。
// 改 episodes.script_format 的取值域必须同步此处判定。
function isRedfruitTrack(episode) {
  const fmt = String(episode?.script_format || '').trim()
  return fmt === '' || fmt === 'redfruit'
}

// 轨道锁定归一化（2026-11-03 修正「覆盖 vs 编辑」语义）：
//   · 覆盖语义（source='imported'/'generated'）：导入新剧本或 AI 生成是"拿新内容覆盖"，
//     无视存量轨道一律转红果——用户重新导入就是要红果格式，不该被旧轨道锁回平台。
//     覆盖后 persistParsedDocument 会把 script_format 更新为 redfruit，后续编辑走红果轨道。
//   · 编辑语义（source='edited'）：直接编辑保存已有内容才锁轨道——存量平台集编辑后仍是
//     平台格式（保护存量不被顺手改动变形），新集（script_format 空）编辑仍走红果。
//   · 一致 → 原样
function normalizeByTrack(episode, raw, source, metaLabels) {
  const episodeId = Number(episode?.id)
  const doc = parseScriptDocument(raw, { source, episodeId, metaLabels })
  if (!doc.scenes.length) return doc
  const isOverwrite = source === 'imported' || source === 'generated'
  const track = isOverwrite ? 'redfruit' : (isRedfruitTrack(episode) ? 'redfruit' : 'platform')
  if (track === 'redfruit' && doc.sourceFormat !== 'redfruit') {
    const redfruitText = canonicalScriptText({ scenes: doc.scenes, preamble: doc.preamble }, { format: 'redfruit' })
    return parseScriptDocument(redfruitText, { source, episodeId, metaLabels })
  }
  if (track === 'platform' && doc.sourceFormat === 'redfruit') {
    const platformText = canonicalScriptText({ scenes: doc.scenes, preamble: doc.preamble }, { format: 'platform' })
    return parseScriptDocument(platformText, { source, episodeId, metaLabels })
  }
  return doc
}

// 剧本拍点同事务重建（批次1 · 2026-11-12）：与分场行同生命周期演进。按
// (episode_id, stable_key, beat_key) ON CONFLICT——beat_key 未变的行保留 id 与未触碰列
// （requirements_json / review_status 由批次2 抽取与核对流程维护），本次解析没有的键删除
// （其镜绑定失效由覆盖机检报出，不静默视为完成）。
function rebuildScriptBeats(episodeId, document) {
  const beats = buildScriptBeats(document)
  const upsert = `INSERT INTO episode_script_beats (
    episode_id, stable_key, beat_key, ordinal, kind, source_text, source_start, source_end,
    actors_json, updated_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
  ON CONFLICT(episode_id, stable_key, beat_key) DO UPDATE SET
    ordinal = excluded.ordinal, kind = excluded.kind, source_text = excluded.source_text,
    source_start = excluded.source_start, source_end = excluded.source_end,
    actors_json = excluded.actors_json, updated_at = CURRENT_TIMESTAMP`
  for (const b of beats) {
    execute(upsert, [
      episodeId, b.stableKey, b.beatKey, b.ordinal, b.kind,
      b.sourceText, b.sourceStart, b.sourceEnd, JSON.stringify(b.actors),
    ])
  }
  const keep = new Set(beats.map((b) => `${b.stableKey}\u0000${b.beatKey}`))
  for (const row of query('SELECT id, stable_key, beat_key FROM episode_script_beats WHERE episode_id = ?', [episodeId])) {
    if (!keep.has(`${row.stable_key}\u0000${row.beat_key}`)) execute('DELETE FROM episode_script_beats WHERE id = ?', [row.id])
  }
  return beats.length
}

function persistParsedDocument({ episodeId, document, source, rawText, method, expectedVersion = null, forceWrite = false }) {
  const episode = episodeOrThrow(episodeId)
  if (expectedVersion != null && Number(episode.outline_version || 0) !== Number(expectedVersion)) {
    throw httpError(409, '分场大纲已被其他操作更新，请刷新后重试', {
      code: 'SCRIPT_OUTLINE_VERSION_CONFLICT',
      currentVersion: episode.outline_version || 0,
    })
  }
  if (!document.scenes.length) {
    throw httpError(422, '未识别到有效场标题，无法保存分场大纲', {
      code: 'SCRIPT_NO_SCENE_HEADING',
      issues: { errors: [{ code: 'SCRIPT_NO_SCENE_HEADING', message: '未识别到有效场标题' }], warnings: [] },
    })
  }
  const normalizedText = document.normalizedText || document.rawText || ''
  const metaLabels = metaLabelsForEpisode(episode)
  const normalizedDoc = parseScriptDocument(normalizedText, { source, episodeId, metaLabels })
  if (!normalizedDoc.scenes.length) throw httpError(422, '规范剧本无法解析出有效场次')
  const existingCount = queryOne('SELECT COUNT(*) AS n FROM episode_script_scenes WHERE episode_id = ?', [episodeId])?.n || 0
  if (!forceWrite && normalizedText === (episode.script_content || '') && existingCount === normalizedDoc.scenes.length) {
    const currentValidation = validateScriptDocument(normalizedDoc)
    return {
      ...serializeOutline(episodeId),
      issues: currentValidation,
      canConfirm: currentValidation.errors.length === 0,
      unchanged: true,
    }
  }
  // 调用方（大纲操作 applyOutlineOperations / persistOutlineRows）已给每场带稳定 stableKey
  // （排序保留原键、拆分给新场 UUID、合并保留首场键）：优先沿用，不能被按位置下标重排覆盖
  // ——否则场排序会把 A 场的 stable_key 错配给 B 场，拍点 beat_key（含 stableKey）随之漂移、
  // 旧拍点行被删、镜头↔拍点绑定级联丢失。纯文本保存/导入没有自带键时才按既有规则按位续用旧键。
  const incomingKeys = (Array.isArray(document.scenes) ? document.scenes : []).map((s) => String(s?.stableKey || '').trim())
  const useIncomingKeys = incomingKeys.length === normalizedDoc.scenes.length
    && incomingKeys.every(Boolean)
    && new Set(incomingKeys).size === incomingKeys.length
  const stableKeys = useIncomingKeys ? incomingKeys : stableKeysForNextVersion(episodeId, normalizedDoc.scenes.length)
  documentWithStableKeys(normalizedDoc, stableKeys)
  // 规范序列化会重新推导摘要；用户显式编辑的摘要/用途优先保留。
  normalizedDoc.scenes.forEach((scene, index) => {
    scene.purpose = document.scenes[index]?.purpose || ''
    if (document.scenes[index]?.summary) scene.summary = document.scenes[index].summary
  })

  transaction(() => {
    // 场行整表删插后自增 id 全变；先记录旧 id→stable_key 与分镜场现有关联，插完按 stable_key 重挂
    // （找不到同键旧场——如被删——则置 NULL，让下游按场号/标题兜底，不留悬空旧 id）。
    const oldSceneKeyById = new Map(query('SELECT id, stable_key FROM episode_script_scenes WHERE episode_id = ?', [episodeId])
      .map((r) => [Number(r.id), String(r.stable_key || '')]))
    const storyboardLinks = query('SELECT id, script_scene_id FROM storyboard_scenes WHERE episode_id = ? AND script_scene_id IS NOT NULL', [episodeId])
    execute('DELETE FROM episode_script_scenes WHERE episode_id = ?', [episodeId])
    const insert = `INSERT INTO episode_script_scenes (
      episode_id, stable_key, scene_number, title, summary, purpose,
      set_type, location, time, weather, cast_json, props_json, breakdown_json,
      source_text, source_start, source_end, heading_kind, parse_method, beat, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`
    normalizedDoc.scenes.forEach((scene, index) => {
      const breakdown = [
        ...(scene.cast || []).map((name) => ({ category: 'cast', name, sceneNumber: index + 1, sourceText: name })),
        ...(scene.props || []).map((name) => ({ category: 'prop', name, sceneNumber: index + 1, sourceText: name })),
      ]
      execute(insert, [
        episodeId, scene.stableKey, index + 1, scene.title || '', scene.summary || '', scene.purpose || '',
        scene.setType || '', scene.location || '', scene.time || '', scene.weather || '',
        JSON.stringify(scene.cast || []), JSON.stringify(scene.props || []), JSON.stringify(breakdown),
        scene.sourceText || '', scene.sourceStart || 0, scene.sourceEnd || 0,
        scene.headingKind || '', method || source, scene.beat || '',
      ])
    })
    execute(`UPDATE episodes SET
      script_content = ?, script_source = ?, script_raw_content = ?, script_format = ?,
      outline_version = outline_version + 1, outline_confirmed = 0,
      script_confirmed = 0, storyboard_confirmed = 0
      WHERE id = ?`, [normalizedText, source, rawText || '', detectSourceFormat(normalizedDoc.scenes, normalizedDoc.preamble), episodeId])
    if (storyboardLinks.length) {
      const newIdByKey = new Map(query('SELECT id, stable_key FROM episode_script_scenes WHERE episode_id = ?', [episodeId])
        .map((r) => [String(r.stable_key || ''), Number(r.id)]))
      for (const link of storyboardLinks) {
        const oldKey = oldSceneKeyById.get(Number(link.script_scene_id))
        const newId = oldKey ? newIdByKey.get(oldKey) : null
        if (newId == null || Number(link.script_scene_id) === newId) {
          if (newId == null) execute('UPDATE storyboard_scenes SET script_scene_id = NULL WHERE id = ?', [link.id])
          continue
        }
        execute('UPDATE storyboard_scenes SET script_scene_id = ? WHERE id = ?', [newId, link.id])
      }
    }
    rebuildScriptBeats(episodeId, normalizedDoc)
  })

  const validation = validateScriptDocument(normalizedDoc)
  return {
    ...serializeOutline(episodeId),
    issues: validation,
    canConfirm: validation.errors.length === 0,
  }
}

// 供 AI 生成、文本/DOCX 导入、整本保存共用：先解析校验，再同事务替换正文与分场草稿。
// 走轨道锁定归一化：新集（script_format 空）强制红果、存量非空锁平台——存量不变形。
export function syncScriptDocument({ episodeId, text, source = 'edited', rawText = '', expectedVersion = null }) {
  const raw = String(text || '')
  if (!raw.trim()) throw httpError(400, '剧本内容为空')
  const episode = episodeOrThrow(episodeId)
  const metaLabels = metaLabelsForEpisode(episode)
  const initialDoc = normalizeByTrack(episode, raw, source, metaLabels)
  const validation = validateScriptDocument(initialDoc)
  if (validation.errors.length) {
    throw httpError(422, validation.errors[0].message, {
      code: validation.errors[0].code,
      issues: validation,
    })
  }
  return persistParsedDocument({
    episodeId,
    document: initialDoc,
    source,
    rawText: String(rawText || raw),
    method: source,
    expectedVersion,
  })
}

// 草稿保存：允许存在结构错误（确认门禁会拦截），但没有有效场标题时仍拒绝，
// 避免回到“整篇文本伪装成一场”的旧问题。同样走轨道锁定归一化。
export function syncScriptDraft({ episodeId, text, source = 'edited', rawText = '' }) {
  const raw = String(text || '')
  if (!raw.trim()) throw httpError(400, '剧本内容为空')
  const episode = episodeOrThrow(episodeId)
  const metaLabels = metaLabelsForEpisode(episode)
  const document = normalizeByTrack(episode, raw, source, metaLabels)
  return persistParsedDocument({
    episodeId,
    document,
    source,
    rawText: String(rawText || raw),
    method: source,
  })
}

export function getOutline(episodeId) {
  const outline = serializeOutline(episodeId)
  const episode = queryOne('SELECT project_id FROM episodes WHERE id = ?', [episodeId])
  const metaLabels = metaLabelsForEpisode(episode)
  if (outline.scenes.length) return { ...outline, issues: validateScriptDocument(parseScriptDocument(outline.scriptContent, { source: outline.scriptSource, episodeId, metaLabels })) }
  const document = parseScriptDocument(outline.scriptContent || '', { source: outline.scriptSource || 'edited', episodeId, metaLabels })
  return {
    ...outline,
    derivedScenes: (document.scenes || []).map((scene, index) => ({
      id: scene.id,
      stableKey: '',
      sceneNumber: index + 1,
      title: scene.title,
      summary: scene.summary,
      purpose: '',
      setType: scene.setType,
      location: scene.location,
      time: scene.time,
      weather: scene.weather,
      cast: scene.cast,
      props: scene.props,
      beat: scene.beat,
      breakdown: [],
      sourceText: scene.sourceText,
      sourceStart: scene.sourceStart,
      sourceEnd: scene.sourceEnd,
      headingKind: scene.headingKind,
      parseMethod: 'derived',
      updatedAt: '',
    })),
    issues: validateScriptDocument(document),
  }
}

function assertVersion(episode, baseVersion) {
  if (baseVersion == null) throw httpError(400, '缺少 baseVersion')
  if (Number(episode.outline_version || 0) !== Number(baseVersion)) {
    throw httpError(409, '分场大纲已被其他操作更新，请刷新后重试', {
      code: 'SCRIPT_OUTLINE_VERSION_CONFLICT',
      currentVersion: episode.outline_version || 0,
    })
  }
}

function sceneLineBlocks(sourceText, metaLabels = []) {
  const doc = parseScriptDocument(sourceText || '', { metaLabels })
  if (doc.scenes.length === 1) return doc.scenes[0]
  if (doc.scenes.length > 1) throw httpError(422, '一个分场条目只能包含一个场次')
  return null
}

function makeSceneFromInput(input, stableKey, metaLabels = []) {
  const title = String(input.title || '').trim() || '（标题待补）'
  const sourceText = String(input.sourceText || '').trim()
  const parsed = sourceText ? sceneLineBlocks(sourceText, metaLabels) : null
  if (parsed) {
    return {
      ...parsed,
      id: stableKey,
      stableKey,
      title: String(input.title || parsed.title || '').trim() || '（标题待补）',
      summary: String(input.summary || parsed.summary || ''),
      purpose: String(input.purpose || ''),
      setType: input.setType ?? parsed.setType,
      location: input.location ?? parsed.location,
      time: input.time ?? parsed.time,
      weather: input.weather ?? parsed.weather,
      cast: Array.isArray(input.cast) ? input.cast : parsed.cast,
      props: Array.isArray(input.props) ? input.props : parsed.props,
      beat: String(input.beat ?? parsed.beat ?? ''),
    }
  }
  // 无场标题的条目不猜测正文：必须补出完整场标题后再保存。
  throw httpError(422, '分场条目缺少完整场标题，无法保存')
}

function rowsToDocument(rows, metaLabels = [], track = 'platform') {
  if (!rows.length) throw httpError(422, '分场大纲不能为空')
  const keys = new Set()
  const scenes = rows.map((row, index) => {
    const stableKey = String(row.stableKey || randomUUID())
    if (keys.has(stableKey)) throw httpError(422, '分场 stableKey 重复，无法保存')
    keys.add(stableKey)
    const scene = makeSceneFromInput(row, stableKey, metaLabels)
    scene.number = index + 1
    return scene
  })
  // 按该集轨道序列化正文：红果轨道产红果形（场标 1-N 时段 内/外 地点 + 人物/节拍行 + △动作 + 无引号对白），
  // 平台轨道维持现行为。拆分/合并生成的 sourceText 场标格式不限（makeSceneFromInput 能解析任意格式），
  // 最终正文格式由这里决定——保证编辑后保存不跨轨道漂移。
  const format = track === 'redfruit' ? 'redfruit' : 'platform'
  const normalizedText = canonicalScriptText({ scenes }, { format })
  const document = parseScriptDocument(normalizedText, { source: 'edited', metaLabels })
  documentWithStableKeys(document, scenes.map((s) => s.stableKey))
  document.scenes.forEach((scene, index) => {
    scene.purpose = rows[index].purpose || ''
    scene.summary = rows[index].summary || scene.summary || ''
    // beat 优先取编辑值（用户在面板改过的），回落解析值（sourceText 里节拍行提取）
    scene.beat = rows[index].beat || scene.beat || ''
  })
  return { document, normalizedText }
}

function persistOutlineRows({ episodeId, rows, expectedVersion, parseMethod = 'edit' }) {
  const episode = episodeOrThrow(episodeId)
  assertVersion(episode, expectedVersion)
  const track = isRedfruitTrack(episode) ? 'redfruit' : 'platform'
  const { document, normalizedText } = rowsToDocument(rows, metaLabelsForEpisode(episode), track)
  return persistParsedDocument({
    episodeId,
    document,
    source: episode.script_source || 'edited',
    rawText: normalizedText,
    method: parseMethod,
    expectedVersion,
    forceWrite: true,
  })
}

function findSceneIndex(rows, key) {
  const id = String(key || '')
  const index = rows.findIndex((s) => String(s.id) === id || String(s.stableKey) === id)
  if (index < 0) throw httpError(404, '要操作的分场不存在，请刷新后重试')
  return index
}

function cloneRows(episodeId) {
  const outline = serializeOutline(episodeId)
  if (!outline.scenes.length) {
    // 迁移未覆盖或无场标旧数据：先按当前正文建立草稿，再应用操作。
    const episode = queryOne('SELECT project_id FROM episodes WHERE id = ?', [episodeId])
    const document = parseScriptDocument(outline.scriptContent || '', { source: outline.scriptSource, episodeId, metaLabels: metaLabelsForEpisode(episode) })
    if (!document.scenes.length) throw httpError(422, '当前剧本没有有效场标题，无法编辑分场')
    syncScriptDocument({ episodeId, text: outline.scriptContent, source: outline.scriptSource, rawText: outline.scriptContent })
    return serializeOutline(episodeId).scenes
  }
  return outline.scenes.map((s) => ({ ...s, cast: [...s.cast], props: [...s.props] }))
}

function splitScene(rows, index, operation) {
  const scene = rows[index]
  const lines = String(scene.sourceText || '').split('\n')
  const lineIndex = Number(operation.afterLineIndex)
  if (!Number.isInteger(lineIndex) || lineIndex <= 0 || lineIndex >= lines.length - 1) {
    throw httpError(422, '拆分点无效：请选择一个场正文行，且拆分后两侧都保留内容')
  }
  if (!lines[lineIndex].trim()) throw httpError(422, '拆分点不能是空行')
  const metaLines = lines.slice(1).filter((l) => /^\s*(?:场景|人物|角色|道具|天气|时长|预估时长|节拍)\s*[：:]/.test(l))
  const first = { ...scene, cast: [...scene.cast], props: [...scene.props] }
  first.sourceText = lines.slice(0, lineIndex + 1).join('\n')
  const secondTitle = String(operation.newTitle || `${scene.title || '分场'}·下`).trim()
  const second = {
    ...scene,
    id: 0,
    stableKey: randomUUID(),
    title: secondTitle,
    summary: '',
    cast: [...scene.cast],
    props: [...scene.props],
    sourceText: [`场次${index + 2}：${secondTitle}`, ...metaLines, ...lines.slice(lineIndex + 1)].join('\n'),
  }
  rows.splice(index, 1, first, second)
}

function stripSceneShell(text, metaLabels = []) {
  const doc = parseScriptDocument(text || '', { metaLabels })
  const scene = doc.scenes[0]
  if (!scene) return String(text || '').trim()
  return (scene.blocks || [])
    .filter((b) => !(b.type === 'action' && /^\s*(?:场景|人物|角色|道具|天气|时长|预估时长|节拍)\s*[：:]/.test(b.text)))
    .filter((b) => b.type !== 'beat')
    .map((b) => b.text)
    .join('\n')
    .trim()
}

function mergeScenes(rows, index, targetIndex, operation = {}, metaLabels = []) {
  const a = rows[index]
  const b = rows[targetIndex]
  if (!a || !b || index === targetIndex) throw httpError(422, '合并目标无效')
  const patch = operation.patch || {}
  const mergedSetType = patch.setType || a.setType
  const mergedLocation = patch.location || a.location
  const mergedTime = patch.time || a.time
  if ((a.setType && b.setType && a.setType !== b.setType && !patch.setType)
    || (a.location && b.location && a.location !== b.location && !patch.location)
    || (a.time && b.time && a.time !== b.time && !patch.time)) {
    throw httpError(422, '合并的场地点或时间不同，请确认合并后的内外景、地点和时间')
  }
  const title = String(patch.title || `${a.title || '未命名'} / ${b.title || '未命名'}`).trim()
  const cast = [...new Set([...(a.cast || []), ...(b.cast || [])])]
  const props = [...new Set([...(a.props || []), ...(b.props || [])])]
  a.title = title
  a.summary = patch.summary || [a.summary, b.summary].filter(Boolean).join('；')
  a.purpose = patch.purpose || a.purpose || ''
  a.setType = mergedSetType
  a.location = mergedLocation
  a.time = mergedTime
  a.weather = patch.weather || a.weather || b.weather || ''
  a.cast = cast
  a.props = props
  a.beat = patch.beat || a.beat || ''
  const body = [stripSceneShell(a.sourceText, metaLabels), stripSceneShell(b.sourceText, metaLabels)].filter(Boolean).join('\n')
  a.sourceText = [
    `场次${index + 1}：${title}`,
    mergedSetType || mergedLocation || mergedTime ? `场景：${[mergedSetType, mergedLocation, mergedTime, a.weather].filter(Boolean).join('·')}` : '',
    cast.length ? `人物：${cast.join('、')}` : '',
    body,
  ].filter(Boolean).join('\n')
  rows.splice(targetIndex, 1)
}

// 显式编辑操作：update / move / split / merge。全部在服务端重建正文，避免前端本地拼接漂移。
export function applyOutlineOperations({ episodeId, baseVersion, operations = [] }) {
  const episode = episodeOrThrow(episodeId)
  assertVersion(episode, baseVersion)
  if (!Array.isArray(operations) || !operations.length) throw httpError(400, '缺少要执行的大纲操作')
  const rows = cloneRows(episodeId)
  for (const operation of operations) {
    const type = String(operation.type || '')
    if (type === 'update') {
      const index = findSceneIndex(rows, operation.sceneId)
      const patch = operation.patch || {}
      for (const [key, value] of Object.entries(patch)) {
        if (!EDITABLE_FIELDS.has(key)) continue
        if (['cast', 'props'].includes(key) && !Array.isArray(value)) continue
        rows[index][key] = value
      }
    } else if (type === 'move') {
      const index = findSceneIndex(rows, operation.sceneId)
      const toIndex = Math.max(0, Math.min(rows.length - 1, Number(operation.toIndex)))
      if (!Number.isInteger(toIndex)) throw httpError(422, '排序目标无效')
      const [scene] = rows.splice(index, 1)
      rows.splice(toIndex, 0, scene)
    } else if (type === 'split') {
      const index = findSceneIndex(rows, operation.sceneId)
      splitScene(rows, index, operation)
    } else if (type === 'merge') {
      const index = findSceneIndex(rows, operation.sceneId)
      const targetIndex = findSceneIndex(rows, operation.targetSceneId)
      mergeScenes(rows, index, targetIndex, operation, metaLabelsForEpisode(episode))
    } else {
      throw httpError(400, `未知的大纲操作：${type || '(空)'}`)
    }
  }
  return persistOutlineRows({ episodeId, rows, expectedVersion: baseVersion, parseMethod: 'edit-operation' })
}

export function updateOutlineScene({ episodeId, baseVersion, sceneId, patch }) {
  return applyOutlineOperations({ episodeId, baseVersion, operations: [{ type: 'update', sceneId, patch }] })
}

export function confirmOutline({ episodeId, baseVersion }) {
  const episode = episodeOrThrow(episodeId)
  assertVersion(episode, baseVersion)
  const document = parseScriptDocument(episode.script_content || '', { source: episode.script_source || 'edited', episodeId, metaLabels: metaLabelsForEpisode(episode) })
  const validation = validateScriptDocument(document)
  if (validation.errors.length) {
    throw httpError(422, '分场大纲仍有结构错误，不能确认：' + validation.errors[0].message, {
      code: validation.errors[0].code,
      issues: validation,
    })
  }
  const rowCount = queryOne('SELECT COUNT(*) AS n FROM episode_script_scenes WHERE episode_id = ?', [episodeId])?.n || 0
  if (rowCount !== document.scenes.length) {
    throw httpError(409, '正文与分场大纲不一致，请重新保存大纲后再确认', {
      code: 'SCRIPT_OUTLINE_MISMATCH',
    })
  }
  const metadataWarnings = document.scenes
    .filter((scene) => !String(scene.summary || '').trim() || !String(scene.purpose || '').trim())
    .map((scene) => ({
      code: 'OUTLINE_SCENE_METADATA_MISSING',
      severity: 'warning',
      sceneNumber: scene.number,
      message: `场次${scene.number}「${scene.title || '未命名'}」缺少${!String(scene.summary || '').trim() ? '摘要' : ''}${!String(scene.summary || '').trim() && !String(scene.purpose || '').trim() ? '和' : ''}${!String(scene.purpose || '').trim() ? '拍摄用途' : ''}，确认不会中断，但导演工作台信息不完整`,
    }))
  validation.warnings.push(...metadataWarnings)
  try {
    recordQualitySnapshot({
      episodeId,
      stage: 'outline',
      triggerType: 'confirm-outline',
      status: validation.warnings.length ? 'issues' : 'pass',
      errors: validation.errors,
      warnings: validation.warnings,
      outlineVersion: episode.outline_version || 0,
      storyboardSource: episode.storyboard_source || '',
    })
  } catch (e) {
    console.warn('[quality-snapshot] outline confirm 记录失败:', e.message)
  }
  transaction(() => {
    execute(`UPDATE episodes SET outline_confirmed = 1, confirmed_outline_version = outline_version, script_confirmed = 1 WHERE id = ?`, [episodeId])
  })
  return { ...serializeOutline(episodeId), issues: validation }
}
