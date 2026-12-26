import { Router } from 'express'
import { query, queryOne, execute } from '../db.js'
import { removeLocalUploads, filterUnreferencedUploadUrls } from '../ai/shared.js'
import { config } from '../config.js'
import { uploadsDir } from '../paths.js'
import { ensureDefaultScriptMetaLabels, loadScriptMetaLabels, replaceScriptMetaLabels } from '../ai/scriptMetaLabels.js'

const router = Router()


const ASPECT_RATIO_WHITELIST = new Set(config.video.aspectRatios)

function normalizeAspectRatio(v) {
  if (v === undefined || v === null || v === '') return null
  return ASPECT_RATIO_WHITELIST.has(v) ? v : null
}

router.get('/', (req, res) => {
  const projects = query(`
    SELECT p.*, COUNT(e.id) AS episode_count
    FROM projects p
    LEFT JOIN episodes e ON e.project_id = p.id
    GROUP BY p.id
    ORDER BY p.updated_at DESC
  `)
  res.json(projects)
})

router.get('/:id', (req, res) => {
  const project = queryOne('SELECT * FROM projects WHERE id = ?', [req.params.id])
  if (!project) return res.status(404).json({ error: '项目不存在' })
  res.json(project)
})

router.get('/:id/script-meta-labels', (req, res) => {
  const project = queryOne('SELECT id FROM projects WHERE id = ?', [req.params.id])
  if (!project) return res.status(404).json({ error: '项目不存在' })
  res.json({ labels: loadScriptMetaLabels(project.id) })
})

router.put('/:id/script-meta-labels', (req, res) => {
  const project = queryOne('SELECT id FROM projects WHERE id = ?', [req.params.id])
  if (!project) return res.status(404).json({ error: '项目不存在' })
  try {
    const labels = replaceScriptMetaLabels(project.id, req.body?.labels)
    res.json({ success: true, labels })
  } catch (e) {
    res.status(400).json({ error: e.message || '舞台说明标签保存失败' })
  }
})

router.post('/', (req, res) => {
  const { title = '新项目', theme = '', art_style = config.defaultArtStyle } = req.body
  const aspectRatio = normalizeAspectRatio(req.body.aspect_ratio) || config.video.defaultAspectRatio
  const result = execute(
    'INSERT INTO projects (title, theme, art_style, aspect_ratio) VALUES (?, ?, ?, ?)',
    [title, theme, art_style, aspectRatio]
  )
  ensureDefaultScriptMetaLabels(result.lastInsertRowid)
  execute(
    'INSERT INTO episodes (project_id, episode_number, title) VALUES (?, 1, ?)',
    [result.lastInsertRowid, '第 1 集']
  )
  const project = queryOne('SELECT * FROM projects WHERE id = ?', [result.lastInsertRowid])
  res.status(201).json(project)
})

router.put('/:id', (req, res) => {
  const { title, theme, art_style } = req.body
  const aspectRatio = normalizeAspectRatio(req.body.aspect_ratio)
  if (aspectRatio === null && req.body.aspect_ratio !== undefined && req.body.aspect_ratio !== '') {
    return res.status(400).json({ error: `aspect_ratio 非法：${req.body.aspect_ratio}（白名单：${[...ASPECT_RATIO_WHITELIST].join(' / ')}）` })
  }
  const sets = [
    'title = COALESCE(?, title)',
    'theme = COALESCE(?, theme)',
    'art_style = COALESCE(?, art_style)',
  ]
  const params = [title, theme, art_style]
  if (aspectRatio !== null) {
    sets.push('aspect_ratio = ?')
    params.push(aspectRatio)
  }
  sets.push('updated_at = CURRENT_TIMESTAMP')
  params.push(req.params.id)
  execute(`UPDATE projects SET ${sets.join(', ')} WHERE id = ?`, params)
  const project = queryOne('SELECT * FROM projects WHERE id = ?', [req.params.id])
  res.json(project)
})

router.delete('/:id', (req, res) => {
  execute('PRAGMA foreign_keys = ON')
  const candidates = []
  const epRows = query('SELECT id FROM episodes WHERE project_id = ?', [req.params.id])
  const epIds = epRows.map((r) => r.id)
  for (const ep of epRows) {
    const rows = query(
      `SELECT c.image_url u FROM characters c WHERE c.episode_id = ?
       UNION ALL SELECT c2.audio_url FROM characters c2 WHERE c2.episode_id = ?
       UNION ALL SELECT p.image_url FROM props p WHERE p.episode_id = ?
       UNION ALL SELECT sc.image_url FROM scenes sc WHERE sc.episode_id = ?
       UNION ALL SELECT sc2.grid_image_url FROM scenes sc2 WHERE sc2.episode_id = ?
       UNION ALL SELECT s.frame_url FROM shots s JOIN storyboard_scenes ss ON s.storyboard_scene_id = ss.id WHERE ss.episode_id = ?
       UNION ALL SELECT s.frame_url2 FROM shots s JOIN storyboard_scenes ss ON s.storyboard_scene_id = ss.id WHERE ss.episode_id = ?
       UNION ALL SELECT s.video_url FROM shots s JOIN storyboard_scenes ss ON s.storyboard_scene_id = ss.id WHERE ss.episode_id = ?
       UNION ALL SELECT s.continuity_url FROM shots s JOIN storyboard_scenes ss ON s.storyboard_scene_id = ss.id WHERE ss.episode_id = ?
       UNION ALL SELECT s.keyframe_url FROM shots s JOIN storyboard_scenes ss ON s.storyboard_scene_id = ss.id WHERE ss.episode_id = ?
       UNION ALL SELECT ss2.grid_image_url FROM storyboard_scenes ss2 WHERE ss2.episode_id = ?
       UNION ALL SELECT g.video_url FROM segments g JOIN storyboard_scenes ss3 ON ss3.id = g.storyboard_scene_id WHERE ss3.episode_id = ?
       UNION ALL SELECT g.continuity_url FROM segments g JOIN storyboard_scenes ss4 ON ss4.id = g.storyboard_scene_id WHERE ss4.episode_id = ?
       UNION ALL SELECT g.storyboard_sheet_url FROM segments g JOIN storyboard_scenes ss5 ON ss5.id = g.storyboard_scene_id WHERE ss5.episode_id = ?
       UNION ALL SELECT a.image_url FROM scene_anchors a WHERE a.episode_id = ?
       UNION ALL SELECT v.image_url FROM scene_views v WHERE v.episode_id = ?
       UNION ALL SELECT o.url FROM compose_outputs o WHERE o.episode_id = ?`,
      [ep.id, ep.id, ep.id, ep.id, ep.id, ep.id, ep.id, ep.id, ep.id, ep.id, ep.id, ep.id, ep.id, ep.id, ep.id, ep.id, ep.id]
    )
    candidates.push(...rows.map((r) => r.u))
  }
  const pcRows = query(
    'SELECT image_url u FROM project_characters WHERE project_id = ? UNION ALL SELECT audio_url FROM project_characters WHERE project_id = ?',
    [req.params.id, req.params.id]
  )
  candidates.push(...pcRows.map((r) => r.u))

  // 资产图历史按 asset_type+asset_id 记且无外键：删项目前先收集本项目资产 id，删后再清就找不到了。
  const assetIds = { character: [], prop: [], scene: [] }
  for (const ep of epRows) {
    assetIds.character.push(...query('SELECT id FROM characters WHERE episode_id = ?', [ep.id]).map((r) => r.id))
    assetIds.prop.push(...query('SELECT id FROM props WHERE episode_id = ?', [ep.id]).map((r) => r.id))
    assetIds.scene.push(...query('SELECT id FROM scenes WHERE episode_id = ?', [ep.id]).map((r) => r.id))
  }

  // 无外键的表不会随集级联删除：此前删项目只手动清 video_jobs，库里留下孤儿告警/调用台账/
  // 合成片/配乐/场景视图/进度/断点/打捞记录（实测 283 + 7231 + 63 + 7 + 8 条）。这里按集显式清。
  if (epIds.length) {
    const ph = epIds.map(() => '?').join(',')
    execute(`DELETE FROM system_alerts WHERE episode_id IN (${ph})`, epIds)
    execute(
      `DELETE FROM system_alerts WHERE shot_id IN (
         SELECT s.id FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
          WHERE ss.episode_id IN (${ph}))`,
      epIds
    )
    execute(`DELETE FROM ai_calls WHERE episode_id IN (${ph})`, epIds)
    execute(`DELETE FROM compose_outputs WHERE episode_id IN (${ph})`, epIds)
    execute(`DELETE FROM bgm_cues WHERE episode_id IN (${ph})`, epIds)
    execute(`DELETE FROM scene_views WHERE episode_id IN (${ph})`, epIds)
    execute(`DELETE FROM progress_snapshots WHERE episode_id IN (${ph})`, epIds)
    execute(`DELETE FROM storyboard_scene_checkpoints WHERE episode_id IN (${ph})`, epIds)
    execute(`DELETE FROM salvage_queue WHERE episode_id IN (${ph})`, epIds)
    execute(`DELETE FROM video_jobs WHERE episode_id IN (${ph})`, epIds)
  }
  execute('DELETE FROM project_asset_aliases WHERE project_id = ?', [req.params.id])
  for (const [assetType, ids] of Object.entries(assetIds)) {
    if (!ids.length) continue
    execute(
      `DELETE FROM asset_image_history WHERE asset_type = ? AND asset_id IN (${ids.map(() => '?').join(',')})`,
      [assetType, ...ids]
    )
  }
  execute('DELETE FROM projects WHERE id = ?', [req.params.id])
  removeLocalUploads(filterUnreferencedUploadUrls(candidates), uploadsDir)
  res.json({ success: true })
})

router.get('/:id/assets', (req, res) => {
  const projectId = req.params.id
  const type = req.query.type 

  const validTypes = {
    characters: 'SELECT c.* FROM characters c JOIN episodes e ON c.episode_id = e.id WHERE e.project_id = ? ORDER BY c.id',
    scenes: 'SELECT s.* FROM scenes s JOIN episodes e ON s.episode_id = e.id WHERE e.project_id = ? ORDER BY s.id',
    props: 'SELECT p.* FROM props p JOIN episodes e ON p.episode_id = e.id WHERE e.project_id = ? ORDER BY p.id',
  }

  if (type && validTypes[type]) {
    const items = query(validTypes[type], [projectId])
    return res.json(items)
  }

  const characters = query(validTypes.characters, [projectId])
  const scenes = query(validTypes.scenes, [projectId])
  const props = query(validTypes.props, [projectId])
  res.json({ characters, scenes, props })
})

export default router
