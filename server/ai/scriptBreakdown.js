// 逐场制片拆解与资产来源证据。
// 三类视觉资产仍由 assetPipeline 落库；服装/化妆/群众/车辆/动物/特技/视效/声音/设备
// 只作为分场级生产标签，不扩张成新的图片资产库。
import { query, execute } from '../db.js'
import { assetNameKey } from './shared.js'

export const BREAKDOWN_CATEGORIES = [
  { key: 'cast', label: '角色', visualAsset: true },
  { key: 'prop', label: '道具', visualAsset: true },
  { key: 'scene', label: '场景', visualAsset: true },
  { key: 'wardrobe', label: '服装', visualAsset: false },
  { key: 'makeup', label: '化妆', visualAsset: false },
  { key: 'extras', label: '群众演员', visualAsset: false },
  { key: 'vehicle', label: '车辆', visualAsset: false },
  { key: 'animal', label: '动物', visualAsset: false },
  { key: 'stunt', label: '动作特技', visualAsset: false },
  { key: 'vfx', label: '视效', visualAsset: false },
  { key: 'special_sound', label: '特殊声音', visualAsset: false },
  { key: 'special_equipment', label: '特殊设备', visualAsset: false },
]

const CATEGORY_BY_KEY = new Map(BREAKDOWN_CATEGORIES.map((c) => [c.key, c]))
const BREAKDOWN_KEY_ALIASES = {
  productionBreakdown: ['productionBreakdown', 'production_breakdown', 'breakdown', 'productionElements', '制片拆解'],
}

export function loadScriptSceneRows(episodeId) {
  return query('SELECT * FROM episode_script_scenes WHERE episode_id = ? ORDER BY scene_number', [episodeId])
    .map((row) => ({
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
      cast: parseJsonArray(row.cast_json),
      props: parseJsonArray(row.props_json),
      sourceText: row.source_text || '',
      sourceStart: row.source_start || 0,
      sourceEnd: row.source_end || 0,
      beat: row.beat || '',
    }))
}

export function buildAssetSceneContext(sceneRows = []) {
  const lines = sceneRows.map((scene) => {
    const cast = Array.isArray(scene.cast) ? scene.cast.join('、') : ''
    return [
      `场次${scene.sceneNumber}｜${scene.title || '未命名'}`,
      `时空：${[scene.setType, scene.location, scene.time, scene.weather].filter(Boolean).join('·') || '未标注'}`,
      `人物：${cast || '未标注'}`,
      `原文：${String(scene.sourceText || '').replace(/\n+/g, ' / ')}`,
    ].join('\n')
  })
  return lines.join('\n\n')
}

function parseJsonArray(value) {
  try {
    const parsed = JSON.parse(value || '[]')
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function evidenceSpan(scene, needle) {
  const text = String(needle || '').trim()
  if (!text) return null
  const sourceText = String(scene.sourceText || '')
  const index = sourceText.indexOf(text)
  if (index < 0) return null
  const start = (Number(scene.sourceStart) || 0) + index
  return { start, end: start + text.length, quote: text.slice(0, 120) }
}

export function normalizeProductionBreakdown(input = [], sceneRows = []) {
  const byNumber = new Map(sceneRows.map((scene) => [Number(scene.sceneNumber), scene]))
  const seen = new Set()
  const out = []
  for (const raw of Array.isArray(input) ? input : []) {
    if (!raw || typeof raw !== 'object') continue
    const sceneNumber = Number(raw.sceneNumber ?? raw.scene_number)
    const scene = byNumber.get(sceneNumber)
    const key = String(raw.category || raw.type || '').trim()
    const name = String(raw.name || raw.label || '').trim()
    if (!scene || !CATEGORY_BY_KEY.has(key) || !name) continue
    const evidence = evidenceSpan(scene, raw.evidence || raw.sourceText || raw.quote || name)
    if (!evidence) continue
    const stableId = `${scene.stableKey || sceneNumber}:${key}:${assetNameKey(name)}`
    if (seen.has(stableId)) continue
    seen.add(stableId)
    out.push({
      id: stableId,
      category: key,
      categoryLabel: CATEGORY_BY_KEY.get(key).label,
      name,
      sceneNumber,
      sceneTitle: scene.title || '',
      source: 'extract',
      evidence,
    })
  }
  return out
}

// 提取成功后写回 episode_script_scenes.breakdown_json：同类别同名的旧提取标签被替换，
// 手工添加或非提取来源标签保留。
export function persistSceneBreakdown(episodeId, extractedItems = []) {
  const rows = query('SELECT * FROM episode_script_scenes WHERE episode_id = ? ORDER BY scene_number', [episodeId])
  for (const row of rows) {
    const existing = parseJsonArray(row.breakdown_json).filter((item) => item && typeof item === 'object' && item.source !== 'extract')
    const next = [...existing, ...extractedItems.filter((item) => item.sceneNumber === row.scene_number)]
    execute('UPDATE episode_script_scenes SET breakdown_json = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [JSON.stringify(next), row.id])
  }
  return extractedItems.length
}

// 给资产提取响应附加来源场：不改资产表结构，供 UI 展示与排查漏提。
export function attachAssetSourceScenes(saved = {}, sceneRows = []) {
  const attach = (items, kind) => {
    if (!Array.isArray(items)) return
    for (const item of items) {
      const rawName = kind === 'scene' ? (item.title || item.name) : item.name
      const key = assetNameKey(rawName || '')
      if (!key) continue
      const hits = sceneRows.filter((scene) => {
        if (kind === 'character') return (scene.cast || []).some((name) => assetNameKey(name) === key)
        if (kind === 'prop') {
          return (scene.props || []).some((name) => assetNameKey(name) === key)
            || String(scene.sourceText || '').includes(String(rawName || ''))
        }
        return assetNameKey(scene.location || '') === key
          || assetNameKey(scene.title || '') === key
          || String(scene.sourceText || '').includes(String(rawName || ''))
      })
      item.sourceScenes = hits.map((scene) => ({
        sceneNumber: scene.sceneNumber,
        title: scene.title || '',
        stableKey: scene.stableKey || '',
      }))
    }
  }
  attach(saved.characters, 'character')
  attach(saved.props, 'prop')
  attach(saved.scenes, 'scene')
  return saved
}

export function extractBreakdownList(assetObject) {
  if (!assetObject || typeof assetObject !== 'object') return []
  for (const key of BREAKDOWN_KEY_ALIASES.productionBreakdown) {
    if (Array.isArray(assetObject[key])) return assetObject[key]
  }
  return []
}
