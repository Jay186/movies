// 语义审核证明的库内读写适配；只消费现有原文、资产和证明，不调用模型。
import { query, queryOne, execute, transaction } from '../db.js'
import { mergeMasterIntoEpisodeCharacters } from '../characterLibrary.js'
import { parseScriptDocument } from './scriptDocument.js'
import { currentBeatsForSource, temporaryReviewBeats } from './storyboardReviewFlow.js'
import { createManualReviewProof, semanticReviewStatus } from './storyboardSemanticReview.js'

const clean = (value) => String(value ?? '').trim()
const parse = (value, fallback) => {
  if (value && typeof value === 'object') return value
  try { return JSON.parse(value || '') ?? fallback } catch { return fallback }
}
const array = (value) => { const parsed = parse(value, []); return Array.isArray(parsed) ? parsed : [] }

export function loadStoryboardReviewContext(episodeId) {
  const episode = queryOne('SELECT id,project_id,script_content FROM episodes WHERE id=?', [episodeId])
  if (!episode) return null
  // 与主生成入口取相同资产列与主档合并结果。顺序沿用查询顺序，不按镜头裁资产或另造描述。
  const characters = mergeMasterIntoEpisodeCharacters(query(
    'SELECT name,name_en,description,appearance,description_en,description_en_source_fp,image_url,project_character_id,performance_profile FROM characters WHERE episode_id=?', [episodeId]))
  const scenes = query(
    'SELECT id,title AS name,title_en,summary AS description,summary_en,image_url,prop_names,lighting_en,spatial_context,space_type,space_evidence FROM scenes WHERE episode_id=?', [episodeId])
    .map((scene) => ({ ...scene, props: array(scene.prop_names) }))
  const props = query('SELECT name,name_en,description,description_en,image_url,owner FROM props WHERE episode_id=?', [episodeId])
  const scriptScenes = query('SELECT * FROM episode_script_scenes WHERE episode_id=? ORDER BY scene_number,id', [episodeId])
  const beats = query(`SELECT id,stable_key AS stableKey,ordinal,kind,source_text AS sourceText,
    actors_json,requirements_json,review_status AS reviewStatus FROM episode_script_beats WHERE episode_id=? ORDER BY stable_key,ordinal,id`, [episodeId])
    .map((beat) => ({ ...beat, actors: array(beat.actors_json), facts: array(beat.requirements_json), requirements: array(beat.requirements_json) }))
  const storyboardScenes = query('SELECT id,scene_number,script_scene_id,title FROM storyboard_scenes WHERE episode_id=? ORDER BY scene_number,id', [episodeId])
  const metaLabels = query('SELECT label FROM project_script_meta_labels WHERE project_id=? ORDER BY sort_order,id', [episode.project_id]).map((row) => row.label)
  return { episodeId: Number(episodeId), episode, assets: { characters, scenes, props }, scriptScenes, beats, storyboardScenes, metaLabels }
}

export function scopeForStoryboardScene(context, scene = {}) {
  if (!context) return null
  const stored = context.storyboardScenes.find((row) => Number(row.id) === Number(scene.storyboard_scene_id ?? scene.id))
  const sourceId = scene.scriptSceneId ?? scene.script_scene_id ?? stored?.script_scene_id
  const number = scene.sceneNumber ?? scene.scene_number ?? stored?.scene_number
  const source = sourceId
    ? context.scriptScenes.find((row) => Number(row.id) === Number(sourceId))
    : context.scriptScenes.find((row) => Number(row.scene_number) === Number(number))
  if (sourceId && !source) return null
  if (source && clean(source.source_text)) {
    const persisted = context.beats.filter((beat) => beat.stableKey === source.stable_key).sort((a, b) => a.ordinal - b.ordinal)
    const text = clean(source.source_text)
    return { text, title: source.title, scriptSceneId: source.id, stableKey: source.stable_key,
      beats: currentBeatsForSource(text, persisted, source.stable_key) }
  }
  // 没有持久分场的旧稿按现有解析器构造当前场，不能拿全集当每场原文。
  const document = parseScriptDocument(context.episode.script_content, { source: 'edited', episodeId: context.episodeId,
    metaLabels: context.metaLabels, stableKeys: context.scriptScenes.map((row) => row.stable_key) })
  const parsed = document.scenes?.[Number(number) - 1]
  if (!parsed) return null
  const text = clean(parsed.sourceText ?? parsed.text)
  if (!text) return null
  return { text, title: parsed.title, stableKey: parsed.stableKey || parsed.id, beats: temporaryReviewBeats(text) }
}

export function semanticStateForStoredShot(shot, context, scene) {
  const scope = scopeForStoryboardScene(context, scene || shot)
  if (!scope) return { status: 'not_checked', sourceChecked: false, reason: '当前镜头尚未关联可核对的剧本分场' }
  return semanticReviewStatus(shot, { scope, assets: context.assets })
}

export function storyboardReadiness(episodeId) {
  const context = loadStoryboardReviewContext(episodeId)
  const rows = query(`SELECT s.*,ss.scene_number,ss.script_scene_id FROM shots s
    JOIN storyboard_scenes ss ON ss.id=s.storyboard_scene_id WHERE ss.episode_id=? ORDER BY ss.scene_number,s.start_time,s.id`, [episodeId])
  const semanticPending = rows.filter((shot) => {
    const state = semanticStateForStoredShot(shot, context)
    return state.status !== 'pass' || !state.sourceChecked
  }).map((shot) => shot.shot_number)
  // （2026-11-22 中英双轨退役）englishPending 字段已随英文列体系删除：出片英文编译期现编，无待更新态。
  return { total: rows.length, semanticPending,
    ready: rows.length > 0 && !semanticPending.length }
}

export function persistStoryboardReviewProofs(episodeId, entries = [], { manual = false } = {}) {
  return transaction(() => {
    const context = loadStoryboardReviewContext(episodeId)
    const result = { updated: [], rejected: [] }
    if (!context) return { ...result, rejected: entries.map((entry) => ({ shotId: entry.shotId, reason: '剧集不存在' })) }
    for (const entry of entries) {
      const shotId = Number(entry.shotId ?? entry.id)
      const shot = queryOne(`SELECT s.*,ss.script_scene_id,ss.scene_number FROM shots s
        JOIN storyboard_scenes ss ON ss.id=s.storyboard_scene_id WHERE s.id=? AND ss.episode_id=?`, [shotId, episodeId])
      const reject = (reason) => result.rejected.push({ shotId, reason })
      if (!shot) { reject('镜头已删除或不属于本集'); continue }
      const scope = scopeForStoryboardScene(context, shot)
      if (!scope) { reject('镜头未关联可核对的剧本分场'); continue }
      const current = semanticReviewStatus(shot, { scope, assets: context.assets })
      if (manual && current.status === 'clear-conflict' && current.sourceChecked) { reject('当前稿有明确语义冲突，不能静默用人工确认覆盖'); continue }
      const proof = manual ? createManualReviewProof(shot, { scope, assets: context.assets }) : (entry.semanticReview ?? entry.proof)
      if (!proof || typeof proof !== 'object' || Array.isArray(proof)) { reject('缺少对应当前稿的审核证明'); continue }
      const state = semanticReviewStatus(shot, { scope, assets: context.assets, proof })
      if (!['pass', 'clear-conflict', 'uncertain'].includes(state.status) || !state.sourceChecked) { reject('审核证明与当前原文、资产或镜头内容不匹配'); continue }
      const issues = parse(shot.contract_issues_json, {})
      const contract = issues && typeof issues === 'object' && !Array.isArray(issues) ? issues : {}
      const timing = parse(shot.timing_plan_json, null)
      const contractJson = JSON.stringify({ ...contract, semanticReview: proof })
      if (timing && typeof timing === 'object' && !Array.isArray(timing) && Array.isArray(timing.events)) {
        execute('UPDATE shots SET contract_issues_json=?,timing_plan_json=? WHERE id=?', [contractJson, JSON.stringify({ ...timing, semanticReview: proof }), shotId])
      } else execute('UPDATE shots SET contract_issues_json=? WHERE id=?', [contractJson, shotId])
      result.updated.push(shotId)
    }
    return result
  })
}
