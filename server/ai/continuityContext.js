// 出片前连续性事实上下文：把角色外观、场景布局、空间分析和道具状态装载成统一结构。
// 只读现有表，不新增业务表；所有连续性校验从这里取事实，避免扫描/生成/预检各查一份。
import { query, queryOne } from '../db.js'
import { mergeMasterIntoEpisodeCharacters } from '../characterLibrary.js'
import { deriveCharacterVisualFacts } from './continuityGovernance.js'

function parseList(raw) {
  try {
    const parsed = JSON.parse(String(raw || '[]'))
    return Array.isArray(parsed) ? parsed.map((x) => String(x || '').trim()).filter(Boolean) : []
  } catch {
    return []
  }
}

export function loadContinuityContext(episodeId) {
  const id = Number(episodeId)
  if (!Number.isInteger(id) || id <= 0) {
    return { characters: [], scenes: [], assetStates: [] }
  }

  const characters = mergeMasterIntoEpisodeCharacters(
    query(`SELECT id, project_character_id, name, name_en, description, description_en, appearance, image_url
           FROM characters WHERE episode_id = ? ORDER BY id`, [id])
  ).map((row) => {
    const facts = deriveCharacterVisualFacts(row)
    return {
      id: row.id,
      name: row.name || facts.name,
      nameEn: row.name_en || row.nameEn || facts.nameEn,
      description: row.description || '',
      descriptionEn: row.description_en || row.descriptionEn || '',
      appearance: row.appearance || '',
      imageUrl: row.image_url || row.imageUrl || '',
      visualFacts: facts,
    }
  })

  const sceneRows = query(`SELECT s.id, s.scene_number, s.title, s.summary, s.location, s.time_of_day,
      s.space_type, s.space_evidence, s.lighting_en,
      sa.spatial_group, sa.props_json, sa.elements_json, sa.shared_env_json, sa.relations_json
    FROM scenes s
    LEFT JOIN scene_analysis sa ON sa.episode_id = s.episode_id AND sa.scene_id = s.id
    WHERE s.episode_id = ?
    ORDER BY s.scene_number, s.id`, [id])

  const scenes = sceneRows.map((row) => {
    const elements = parseList(row.elements_json)
    const props = parseList(row.props_json)
    const sharedEnv = parseList(row.shared_env_json)
    const relations = parseList(row.relations_json)
    return {
      id: row.id,
      sceneNumber: row.scene_number,
      title: row.title || '',
      summary: row.summary || '',
      location: row.location || '',
      timeOfDay: row.time_of_day || '',
      // 当前 scenes 表没有独立 weather 列；天气事实暂由 summary/shared_env 承载，不虚构字段。
      weather: '',
      spaceType: row.space_type || '',
      spaceEvidence: row.space_evidence || '',
      lightingEn: row.lighting_en || '',
      spatialGroup: row.spatial_group || '',
      elements,
      props,
      sharedEnv,
      relations,
      layoutElements: [...new Set([...elements, ...props, ...sharedEnv, ...relations])],
    }
  })

  const assetStates = query(`SELECT asset_type, asset_key, state_key, label_zh, is_default
    FROM asset_states
    WHERE asset_key IN (
      SELECT name FROM characters WHERE episode_id = ?
      UNION SELECT title FROM scenes WHERE episode_id = ?
      UNION SELECT name FROM props WHERE episode_id = ?
    )`, [id, id, id]).map((row) => ({
    assetType: row.asset_type,
    assetKey: row.asset_key,
    stateKey: row.state_key,
    label: row.label_zh || '',
    isDefault: !!row.is_default,
  }))

  const episodeMeta = queryOne('SELECT outline_version, storyboard_source FROM episodes WHERE id = ?', [id]) || {}
  return {
    episodeId: id,
    outlineVersion: episodeMeta.outline_version || 0,
    storyboardSource: episodeMeta.storyboard_source || '',
    characters,
    scenes,
    assetStates,
  }
}
