import { Router } from 'express'
import { uploadsUrl, uploadsDir } from '../paths.js'
import fs from 'fs'
import path from 'path'
import { query, queryOne } from '../db.js'
import { removeLocalUploads, filterUnreferencedUploadUrls } from '../ai/shared.js'
import { ensureCharactersEnglish } from '../ai/characterEnglish.js'

import {
  listIpCharacters,
  getIpCharacter,
  findIpCharacterByName,
  createIpCharacter,
  updateIpCharacter,
  deleteIpCharacter,
  applyIpToProject,
  applyIpToAllProjects,
  promoteProjectCharacterToIp,
  cleanupStaleIpUploads,
} from '../ipLibrary.js'

if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true })

const router = Router()

router.get('/', (req, res) => {
  res.json(listIpCharacters())
})

router.get('/projects', (req, res) => {
  res.json(query('SELECT id, title FROM projects ORDER BY id'))
})

router.post('/', (req, res) => {
  const name = String(req.body.name || '').trim()
  if (!name) return res.status(400).json({ error: '角色名必填' })
  const existing = findIpCharacterByName(name)
  if (existing) return res.json(existing)
  const created = createIpCharacter({ ...req.body, name })
  res.json(created)
})

router.put('/:id', (req, res) => {
  const id = Number(req.params.id)
  const current = getIpCharacter(id)
  if (!current) return res.status(404).json({ error: 'IP 角色不存在' })
  const updated = updateIpCharacter(id, req.body, { allowClear: true })
  const stale = []
  if (current.image_url && updated?.image_url !== current.image_url) stale.push(current.image_url)
  if (current.audio_url && updated?.audio_url !== current.audio_url) stale.push(current.audio_url)
  if (stale.length) {
    try { cleanupStaleIpUploads(stale) } catch (e) { console.warn('[ip-characters] 旧形象/音色文件回收失败:', e.message) }
  }
  res.json(updated)
})

router.delete('/:id', (req, res) => {
  const id = Number(req.params.id)
  const ip = getIpCharacter(id)
  const result = deleteIpCharacter(id)
  if (result.error) return res.status(404).json(result)
  // 行已删除后再回收：仍被项目主档/集级角色行引用的文件受引用过滤保护
  if (ip) {
    try { cleanupStaleIpUploads([ip.image_url, ip.audio_url]) } catch (e) { console.warn('[ip-characters] 移出库后文件回收失败:', e.message) }
  }
  res.json(result)
})

router.post('/:id/apply', async (req, res) => {
  const id = Number(req.params.id)
  if (!getIpCharacter(id)) return res.status(404).json({ error: 'IP 角色不存在' })
  const ensureFor = async (projectId) => {
    if (!projectId) return
    try {
      await ensureCharactersEnglish(projectId)
    } catch (e) {
      console.warn('[ip-characters] 英文外观补齐失败（不影响 IP 同步）:', e.message)
    }
  }
  try {
    if (req.body?.all) {
      const onlyExisting = req.body.onlyExisting !== false
      const results = applyIpToAllProjects(id, { onlyExisting })
      // IP 外观写入会改写主档中文描述并失效旧英文（源指纹不符），同步后立即按新中文补齐英文，
      // 否则集级英文为空会把后续出片卡在 422。
      for (const r of results) {
        if (r && !r.skipped) await ensureFor(r.projectId)
      }
      return res.json({ success: true, results })
    }
    const projectId = Number(req.body?.projectId)
    if (!projectId) return res.status(400).json({ error: 'projectId 必填（或传 all: true）' })
    const onlyExisting = req.body.create !== true
    const { staleUrls, ...result } = applyIpToProject(id, projectId, { onlyExisting }) || {}
    if (result && !result.skipped) await ensureFor(projectId)
    // 写库事务已提交：回收被 IP 覆盖/清空后不再被引用的旧形象/音色文件
    if (staleUrls?.length) {
      try { cleanupStaleIpUploads(staleUrls) } catch (e) { console.warn('[ip-characters] 同步后旧文件回收失败:', e.message) }
    }
    res.json({ success: true, results: [result] })
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message || '同步失败' })
  }
})

router.post('/promote', (req, res) => {
  const projectCharacterId = Number(req.body?.projectCharacterId)
  if (!projectCharacterId) return res.status(400).json({ error: 'projectCharacterId 必填' })
  // 提升到已有同名 IP 会用项目非空形象/音色覆盖 IP：先记旧值，覆盖成功后回收不再被引用的旧文件
  const pc = queryOne('SELECT name FROM project_characters WHERE id = ?', [projectCharacterId])
  const beforeIp = pc ? findIpCharacterByName(pc.name) : null
  const result = promoteProjectCharacterToIp(projectCharacterId)
  if (result.error) return res.status(404).json(result)
  const ip = getIpCharacter(result.ipCharacterId)
  if (beforeIp && ip) {
    const stale = []
    if (beforeIp.image_url && beforeIp.image_url !== ip.image_url) stale.push(beforeIp.image_url)
    if (beforeIp.audio_url && beforeIp.audio_url !== ip.audio_url) stale.push(beforeIp.audio_url)
    if (stale.length) {
      try { cleanupStaleIpUploads(stale) } catch (e) { console.warn('[ip-characters] 提升后旧文件回收失败:', e.message) }
    }
  }
  res.json({ success: true, ...result, ip })
})

router.post('/:id/audio', (req, res) => {
  let newAudioUrl = ''
  try {
    const id = Number(req.params.id)
    const current = getIpCharacter(id)
    if (!current) return res.status(404).json({ error: 'IP 角色不存在' })
    const { audioBase64 } = req.body
    if (!audioBase64) return res.status(400).json({ error: '缺少音频数据' })

    const base64Data = audioBase64.replace(/^data:audio\/\w+;base64,/, '')
    const extMatch = audioBase64.match(/^data:audio\/(\w+);base64,/)
    let ext = extMatch ? extMatch[1] : 'mp3'
    if (ext === 'mpeg') ext = 'mp3'

    const filename = `ip_audio_${Date.now()}_${Math.random().toString(36).substring(2, 8)}.${ext}`
    fs.writeFileSync(path.join(uploadsDir, filename), Buffer.from(base64Data, 'base64'))
    newAudioUrl = `${uploadsUrl(filename)}`
    updateIpCharacter(id, { audio_url: newAudioUrl })
    // 覆盖旧音色：库行已指向新文件后再回收旧文件（仍被项目/集级行引用时引用过滤会保留）
    const oldAudioUrl = current.audio_url || ''
    if (oldAudioUrl && oldAudioUrl !== newAudioUrl) {
      try { cleanupStaleIpUploads([oldAudioUrl]) } catch (e) { console.warn('[ip-characters] 旧音色文件回收失败:', e.message) }
    }
    res.json(getIpCharacter(id))
  } catch (e) {
    // 落库失败等异常：本次新写文件若无引用则回收，避免落盘孤儿
    if (newAudioUrl) {
      try { cleanupStaleIpUploads([newAudioUrl]) } catch { /* 清理失败不掩盖原始错误 */ }
    }
    console.error('[IP AUDIO UPLOAD ERROR]', e)
    res.status(500).json({ error: '上传失败: ' + e.message })
  }
})

router.delete('/:id/audio', (req, res) => {
  const id = Number(req.params.id)
  const ip = getIpCharacter(id)
  if (!ip) return res.status(404).json({ error: 'IP 角色不存在' })
  const oldAudioUrl = ip.audio_url
  updateIpCharacter(id, { audio_url: '' })
  if (oldAudioUrl) {
    removeLocalUploads(filterUnreferencedUploadUrls([oldAudioUrl]), uploadsDir)
  }
  res.json(getIpCharacter(id))
})

export default router
