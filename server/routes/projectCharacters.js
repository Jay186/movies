import { Router } from 'express'
import { query, queryOne, execute, transaction } from '../db.js'
import {
  getProjectCharacters,
  createProjectCharacter,
  updateProjectCharacter,
  syncProjectCharacterToEpisodes,
  unlinkProjectCharacter,
  countEpisodeUsage,
} from '../characterLibrary.js'
import { propagateAssetRename } from '../ai/assetIds.js'
import { collectAssetDescIssues, descGuardRejection, shouldBlockAssetDesc } from '../ai/assetDescGuard.js'

// 角色描述闸门（人工编辑入口）：可见性否定措辞在 H3 正向通道会被全额执行，等于把特征点名
// 进提示词。默认只告警；ASSET_DESC_GUARD_BLOCK=1 时升级为 400 阻断（在事务外判定，不回滚）。
const characterFieldsOf = (o = {}) => ([
  { label: 'description', value: o.description ?? '', lang: 'zh' },
  { label: 'description_en', value: o.description_en ?? o.descriptionEn ?? '', lang: 'en' },
  { label: 'appearance', value: o.appearance ?? '', lang: 'zh' },
])

const router = Router()

router.get('/', (req, res) => {
  const projectId = Number(req.query.projectId)
  if (!projectId) return res.status(400).json({ error: 'projectId 必填' })
  const usage = countEpisodeUsage(projectId)
  const list = getProjectCharacters(projectId).map((c) => {
    const u = usage.get(c.id) || { episodes: 0, rows: 0 }
    return {
      ...c,
      imageUrl: c.image_url || '',
      audioUrl: c.audio_url || '',
      usageEpisodes: u.episodes,
      usageRows: u.rows,
    }
  })
  res.json(list)
})

router.post('/', (req, res) => {
  const projectId = Number(req.body.projectId)
  if (!projectId) return res.status(400).json({ error: 'projectId 必填' })
  const name = String(req.body.name || '').trim()
  if (!name) return res.status(400).json({ error: '角色名必填' })
  const existing = queryOne('SELECT * FROM project_characters WHERE project_id = ? AND name = ?', [projectId, name])
  if (existing) return res.json(existing)
  const guardIssues = collectAssetDescIssues({ kind: 'character', name, fields: characterFieldsOf(req.body) })
  if (shouldBlockAssetDesc(guardIssues)) return res.status(400).json(descGuardRejection(guardIssues))
  const created = createProjectCharacter(projectId, { ...req.body, name })
  res.json(created)
})

router.put('/:id', (req, res) => {
  const id = Number(req.params.id)
  const master = queryOne('SELECT * FROM project_characters WHERE id = ?', [id])
  if (!master) return res.status(404).json({ error: '角色不存在' })
  // L3③-c 改名传播：同步前记录各集行的旧名，同步后按 ID 把 shots 名字数组的旧名换为新名
  const prevRows = query('SELECT id, episode_id, name FROM characters WHERE project_character_id = ?', [id])
  // 事务外判定：库内旧值与本次传入合并后再校（只补空字段的保存不该被旧值卡住，
  // 但被显式改坏的描述必须拦下）。
  const guardIssues = collectAssetDescIssues({
    kind: 'character',
    name: String(req.body.name || master.name || ''),
    fields: characterFieldsOf({ ...master, ...(req.body || {}) }),
  })
  if (shouldBlockAssetDesc(guardIssues)) return res.status(400).json(descGuardRejection(guardIssues))
  let synced = 0
  transaction(() => {
    updateProjectCharacter(id, req.body, { allowClear: true })
    synced = syncProjectCharacterToEpisodes(id)
    const newName = queryOne('SELECT name FROM project_characters WHERE id = ?', [id])?.name
    if (newName) {
      for (const prev of prevRows) {
        propagateAssetRename(prev.episode_id, { kind: 'character', assetId: id, oldName: prev.name, newName })
      }
    }
  })
  res.json({
    ...queryOne('SELECT * FROM project_characters WHERE id = ?', [id]),
    syncedEpisodeRows: synced,
  })
})

router.post('/:id/sync', (req, res) => {
  const id = Number(req.params.id)
  if (!queryOne('SELECT id FROM project_characters WHERE id = ?', [id])) {
    return res.status(404).json({ error: '角色不存在' })
  }
  const synced = syncProjectCharacterToEpisodes(id)
  res.json({ success: true, syncedEpisodeRows: synced })
})

router.delete('/:id', (req, res) => {
  const id = Number(req.params.id)
  if (!queryOne('SELECT id FROM project_characters WHERE id = ?', [id])) {
    return res.status(404).json({ error: '角色不存在' })
  }
  const unlinked = unlinkProjectCharacter(id)
  execute('DELETE FROM project_characters WHERE id = ?', [id])
  res.json({ success: true, unlinkedEpisodeRows: unlinked })
})

router.post('/link-episode', (req, res) => {
  const { episodeId } = req.body || {}
  if (!episodeId) return res.status(400).json({ error: 'episodeId 必填' })
  const episode = queryOne('SELECT project_id FROM episodes WHERE id = ?', [episodeId])
  if (!episode) return res.status(404).json({ error: '集不存在' })
  const rows = query('SELECT * FROM characters WHERE episode_id = ?', [episodeId])
  let linked = 0
  let created = 0
  transaction(() => {
    for (const row of rows) {
      let master = queryOne('SELECT * FROM project_characters WHERE project_id = ? AND name = ?', [episode.project_id, row.name])
      if (!master) {
        master = createProjectCharacter(episode.project_id, row)
        created++
      }
      execute('UPDATE characters SET project_character_id = ? WHERE id = ?', [master.id, row.id])
      linked++
    }
  })
  res.json({ success: true, linked, created })
})

export default router
