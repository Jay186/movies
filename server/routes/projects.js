import { Router } from 'express'
import { query, queryOne, execute } from '../db.js'
import { removeLocalUploads, filterUnreferencedUploadUrls } from '../ai/shared.js'
import { uploadRefEpisodeSql } from '../ai/assetTypes.js'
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
  // 本集产出文件统一走 UPLOAD_REF_SOURCES 单一事实源（与删集/清空分镜同口径），
  // 不再手写一份容易漏表（场景锚点/布局历史/剧情格/SHOT_TEXT 卡/出片历史等）的清单。
  const { sql: refSql, paramCount } = uploadRefEpisodeSql()
  if (paramCount) {
    for (const ep of epRows) {
      const rows = query(refSql, new Array(paramCount).fill(ep.id))
      candidates.push(...rows.map((r) => r.u))
    }
  }
  const pcRows = query(
    'SELECT image_url u FROM project_characters WHERE project_id = ? UNION ALL SELECT audio_url FROM project_characters WHERE project_id = ?',
    [req.params.id, req.params.id]
  )
  candidates.push(...pcRows.map((r) => r.u))

  // 资产图历史按 asset_type+asset_id 记且无外键：删项目前先收集本项目资产 id，删后再清就找不到了。
  // 角色历史的 asset_id 是项目主档 id（project_characters.id），不是集级 characters 行 id；
  // 用错 id 会删不到真历史、还可能撞号误删别的主档。删除前把历史图片 URL 并入候选回收。
  const assetIds = { character: [], prop: [], scene: [] }
  assetIds.character.push(...query('SELECT id FROM project_characters WHERE project_id = ?', [req.params.id]).map((r) => r.id))
  for (const ep of epRows) {
    assetIds.prop.push(...query('SELECT id FROM props WHERE episode_id = ?', [ep.id]).map((r) => r.id))
    assetIds.scene.push(...query('SELECT id FROM scenes WHERE episode_id = ?', [ep.id]).map((r) => r.id))
  }
  for (const [assetType, ids] of Object.entries(assetIds)) {
    if (!ids.length) continue
    const ph = ids.map(() => '?').join(',')
    const histRows = query(
      `SELECT image_url AS u FROM asset_image_history WHERE asset_type = ? AND asset_id IN (${ph})`,
      [assetType, ...ids]
    )
    candidates.push(...histRows.map((r) => r.u))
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
    execute(`DELETE FROM storyboard_runs WHERE episode_id IN (${ph})`, epIds)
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
