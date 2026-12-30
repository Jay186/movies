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
import { ensureCharactersEnglish } from '../ai/characterEnglish.js'
import { removeLocalUploads, filterUnreferencedUploadUrls } from '../ai/shared.js'
import { uploadsDir } from '../paths.js'

// 角色描述闸门（人工编辑入口）：可见性否定措辞在 H3 正向通道会被全额执行，等于把特征点名
// 进提示词。默认只告警；ASSET_DESC_GUARD_BLOCK=1 时升级为 400 阻断（在事务外判定，不回滚）。
const characterFieldsOf = (o = {}) => ([
  { label: 'description', value: o.description ?? '', lang: 'zh' },
  { label: 'description_en', value: o.description_en ?? o.descriptionEn ?? '', lang: 'en' },
  { label: 'appearance', value: o.appearance ?? '', lang: 'zh' },
])

// PUT 只校验本次提交的字段（口径同 episodes.js 三角色/道具/场景保存路由）：本门管的是
// 「新脏文本入库」，不把库内旧值合并进校验——主档存量脏英文不该把只改中文/其它字段的保存
// 400 拦下；英文仅在显式提交了不同于库内旧值的新文本时校验（中文改动后旧英文会被
// updateProjectCharacter 清空并按新中文重译，重译产物由 screenDerivedEnglish 另记告警）。
const submittedCharacterFields = (body = {}, current = {}) => {
  const out = []
  if (body.description !== undefined) out.push({ label: 'description', value: body.description ?? '', lang: 'zh' })
  if (body.appearance !== undefined) out.push({ label: 'appearance', value: body.appearance ?? '', lang: 'zh' })
  const incomingDescEn = body.description_en ?? body.descriptionEn
  if (incomingDescEn !== undefined && String(incomingDescEn ?? '') !== String(current.description_en || '')) {
    out.push({ label: 'description_en', value: incomingDescEn ?? '', lang: 'en' })
  }
  return out
}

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

router.put('/:id', async (req, res) => {
  try {
    const id = Number(req.params.id)
    const master = queryOne('SELECT * FROM project_characters WHERE id = ?', [id])
    if (!master) return res.status(404).json({ error: '角色不存在' })
    const body = req.body || {}
    const nextName = body.name !== undefined ? String(body.name).trim() : String(master.name || '').trim()
    if (!nextName) return res.status(400).json({ error: '角色名不能为空' })
    // project_characters 有 UNIQUE(project_id, name)：重名会直接抛 SQLITE_CONSTRAINT_UNIQUE，
    // 而本 handler 为 async（Express 4 不接 rejected promise）会让请求挂起。预检返回明确 409。
    const dupMaster = queryOne('SELECT id FROM project_characters WHERE project_id = ? AND name = ? AND id != ?', [master.project_id, nextName, id])
    if (dupMaster) return res.status(409).json({ error: `已存在同名角色主档「${nextName}」，请换一个名字或先合并角色` })
    // L3③-c 改名传播：同步前记录各集行的旧名，同步后按 ID 把 shots 名字数组的旧名换为新名
    const prevRows = query('SELECT id, episode_id, name FROM characters WHERE project_character_id = ?', [id])
    // 事务外判定：只校本次提交字段（见 submittedCharacterFields），不合并库内旧值。
    const guardIssues = collectAssetDescIssues({
      kind: 'character',
      name: nextName,
      fields: submittedCharacterFields(body, master),
    })
    if (shouldBlockAssetDesc(guardIssues)) return res.status(400).json(descGuardRejection(guardIssues))
    let synced = 0
    transaction(() => {
      updateProjectCharacter(id, { ...body, name: nextName }, { allowClear: true })
      synced = syncProjectCharacterToEpisodes(id)
      const newName = queryOne('SELECT name FROM project_characters WHERE id = ?', [id])?.name
      if (newName) {
        for (const prev of prevRows) {
          propagateAssetRename(prev.episode_id, { kind: 'character', assetId: id, oldName: prev.name, newName })
        }
      }
    })
    // 主档中文外观改动后 description_en/指纹已由 updateProjectCharacter 清空，事务外立即按新中文重译补齐；
    // 不补则集级行英文为空，出片前校验直接 422（与资产页保存路由同口径）。
    try {
      await ensureCharactersEnglish(master.project_id)
    } catch (e) {
      console.warn('[projectCharacters] 英文外观补齐失败（不影响主档保存）:', e.message)
    }
    res.json({
      ...queryOne('SELECT * FROM project_characters WHERE id = ?', [id]),
      syncedEpisodeRows: synced,
    })
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message || '保存角色主档失败' })
  }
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
  const master = queryOne('SELECT * FROM project_characters WHERE id = ?', [id])
  if (!master) {
    return res.status(404).json({ error: '角色不存在' })
  }
  // 删除前收集主档形象/音色与版本带旧图：删行后无其它引用（项目主档、集级角色行、IP 库、素材库等）的文件才回收
  const fileCandidates = [master.image_url, master.audio_url].filter(Boolean)
  for (const h of query(
    "SELECT image_url AS u FROM asset_image_history WHERE asset_type = 'character' AND asset_id = ?",
    [id]
  )) {
    if (h.u) fileCandidates.push(h.u)
  }
  let unlinked = 0
  // 解除集级行绑定 + 清该主档版本带 + 删主档行放同一事务：中途失败整体回滚，不留「已解绑但主档/历史仍在」半删状态
  transaction(() => {
    unlinked = unlinkProjectCharacter(id)
    execute("DELETE FROM asset_image_history WHERE asset_type = 'character' AND asset_id = ?", [id])
    execute('DELETE FROM project_characters WHERE id = ?', [id])
  })
  // 写库提交后再回收文件（仍被保留的集级角色行/IP 库/素材库共享引用时受引用过滤保护）
  if (fileCandidates.length) {
    try { removeLocalUploads(filterUnreferencedUploadUrls(fileCandidates), uploadsDir) } catch (e) { console.warn('[project-characters] 删除主档后文件回收失败:', e.message) }
  }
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
