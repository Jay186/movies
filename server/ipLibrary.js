import { query, queryOne, execute, transaction } from './db.js'
import { syncProjectCharacterToEpisodes } from './characterLibrary.js'
import { propagateAssetRename } from './ai/assetIds.js'
import { guardAssetDescription } from './ai/assetDescGuard.js'
import { removeLocalUploads, filterUnreferencedUploadUrls } from './ai/shared.js'
import { uploadsDir, UPLOADS_URL_SLASH } from './paths.js'

const normUploadUrl = (u) => String(u || '').split(/[?#]/)[0]

// 被替换/清空后的旧形象、音色候选：只保留本地上传 URL，排除新值同物理文件（含 ?t= 差异）。
function staleUploadUrls(prevUrls, nextUrls) {
  const keep = new Set((nextUrls || []).map(normUploadUrl).filter(Boolean))
  return [...new Set((prevUrls || []).map(normUploadUrl).filter((u) => u.startsWith(UPLOADS_URL_SLASH) && !keep.has(u)))]
}

// IP 库形象/音色旧文件回收：调用方必须在数据库写入（含事务）成功后再调用；
// 是否真无其它引用（版本带 asset_image_history / 其它项目主档 / 集级行 / 素材库共享引用）由全局引用过滤裁定。
export function cleanupStaleIpUploads(urls) {
  const stale = [...new Set((urls || []).map((u) => String(u || '')).filter(Boolean))]
  if (!stale.length) return
  removeLocalUploads(filterUnreferencedUploadUrls(stale), uploadsDir)
}

const IP_FIELDS = ['name', 'role', 'description', 'appearance', 'image_url', 'audio_url', 'color']

// IP 库是项目主档的上游事实源，却长期没有描述闸门（2026-11-08 实证：一二缺媒介声明
// 从这里一路复制进项目主档与集级行，三层机制空转）。与 characterLibrary 同闸：
// pipeline 模式只告警不阻断，IP 角色无集归属 → episodeId 传 null。
function guardIpDesc(data = {}) {
  try {
    guardAssetDescription({
      kind: 'character',
      name: String(data.name || ''),
      fields: [
        { label: 'description', value: data.description || '', lang: 'zh' },
        { label: 'appearance', value: data.appearance || '', lang: 'zh' },
      ],
      episodeId: null,
      mode: 'pipeline',
    })
  } catch { /* 闸门绝不阻断写入 */ }
}

export function listIpCharacters() {
  const rows = query('SELECT * FROM ip_characters ORDER BY id')
  const usage = query(
    `SELECT ip_character_id AS ip_id, COUNT(DISTINCT project_id) AS projects
     FROM project_characters WHERE ip_character_id IS NOT NULL GROUP BY ip_character_id`
  )
  const map = new Map(usage.map((u) => [u.ip_id, u.projects]))
  return rows.map((r) => ({
    ...r,
    imageUrl: r.image_url || '',
    audioUrl: r.audio_url || '',
    usedByProjects: map.get(r.id) || 0,
    ...getIpSyncSummary(r.id),
  }))
}

function getIpSyncStatus(ipId) {
  const ip = getIpCharacter(ipId)
  if (!ip) return null
  const projects = query('SELECT id, title FROM projects ORDER BY id').map((p) => {
    // 与 applyIpToProject 同口径：绑定 ip_character_id 的主档优先，避免把同名无关主档当成该 IP 的同步状态行
    const pc = queryOne(
      'SELECT * FROM project_characters WHERE project_id = ? AND (name = ? OR ip_character_id = ?) ORDER BY CASE WHEN ip_character_id = ? THEN 0 ELSE 1 END LIMIT 1',
      [p.id, ip.name, ipId, ipId]
    )
    if (!pc) {
      return { projectId: p.id, title: p.title, status: 'missing', projectCharacterId: null, diffFields: [], stale: false }
    }
    const diffFields = []
    if (pc.image_url !== (ip.image_url || '')) diffFields.push('image')
    if (pc.description !== (ip.description || '')) diffFields.push('description')
    if (pc.audio_url !== (ip.audio_url || '')) diffFields.push('audio')
    if (diffFields.length === 0) {
      return { projectId: p.id, title: p.title, status: 'synced', projectCharacterId: pc.id, diffFields: [], stale: false }
    }
    const stale = (pc.updated_at || '') < (ip.updated_at || '')
    return {
      projectId: p.id,
      title: p.title,
      status: 'modified',
      projectCharacterId: pc.id,
      diffFields,
      stale,
    }
  })
  return { ipId, projects }
}

function getIpSyncSummary(ipId) {
  const sync = getIpSyncStatus(ipId)
  const projects = sync ? sync.projects : []
  return {
    projects,
    modifiedCount: projects.filter((p) => p.status === 'modified').length,
    missingCount: projects.filter((p) => p.status === 'missing').length,
  }
}

export function getIpCharacter(id) {
  return queryOne('SELECT * FROM ip_characters WHERE id = ?', [id]) || null
}

export function findIpCharacterByName(name) {
  return queryOne('SELECT * FROM ip_characters WHERE name = ?', [String(name || '').trim()]) || null
}

export function createIpCharacter(data = {}) {
  const name = String(data.name || '').trim()
  if (!name) return null
  guardIpDesc({ ...data, name })
  const r = execute(
    `INSERT INTO ip_characters (name, role, description, appearance, image_url, audio_url, color)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      name,
      data.role || '主角',
      data.description || '',
      data.appearance || '',
      data.image_url || data.imageUrl || '',
      data.audio_url || data.audioUrl || '',
      data.color || '#6b9bd1',
    ]
  )
  return queryOne('SELECT * FROM ip_characters WHERE id = ?', [r.lastInsertRowid])
}

export function updateIpCharacter(id, data = {}, { allowClear = true } = {}) {
  const current = getIpCharacter(id)
  if (!current) return null
  const next = {}
  for (const f of IP_FIELDS) {
    const incoming = data[f]
    if (incoming === undefined || incoming === null) continue
    const value = String(incoming)
    if (value === '' && !allowClear) continue
    next[f] = value
  }
  if (Object.keys(next).length === 0) return current
  guardIpDesc({ ...current, ...next })
  const sets = Object.keys(next).map((f) => `${f} = ?`).join(', ')
  execute(
    `UPDATE ip_characters SET ${sets}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
    [...Object.values(next), id]
  )
  return getIpCharacter(id)
}

export function applyIpToProject(ipId, projectId, { onlyExisting = false } = {}) {
  const ip = getIpCharacter(ipId)
  if (!ip) return { error: 'IP 角色不存在' }
  if (!projectId) return { error: 'projectId 必填' }

  // 绑定关系优先于名字：IP 改名或用户本地改过主档名后，先按当前 ip.name 查会命中另一个不相关的同名主档
  // 并把 IP 的外观/描述/图整份覆盖到它身上，而真正绑定该 IP 的角色（旧名）反而没更新。
  let pc = queryOne('SELECT * FROM project_characters WHERE project_id = ? AND ip_character_id = ?', [projectId, ipId])
    || queryOne('SELECT * FROM project_characters WHERE project_id = ? AND name = ?', [projectId, ip.name])

  // IP 改名回写时若新名已被项目内另一个主档占用（非当前绑定行），改名会撞 UNIQUE(project_id, name)，
  // 且在批量同步事务里会连累全部项目回滚。此处显式跳过本项目并说明原因，不覆盖也不半改绑定角色。
  if (pc && pc.ip_character_id && Number(pc.ip_character_id) === Number(ipId) && pc.name !== ip.name) {
    const nameOwner = queryOne('SELECT id FROM project_characters WHERE project_id = ? AND name = ?', [projectId, ip.name])
    if (nameOwner && Number(nameOwner.id) !== Number(pc.id)) {
      return { skipped: true, reason: `项目中已有另一个同名角色主档「${ip.name}」，为避免覆盖同名主档与角色绑定，已跳过本项目同步（IP 绑定角色「${pc.name}」保持不变）` }
    }
  }

  let created = false
  if (!pc && onlyExisting) {
    return { skipped: true, reason: '该项目没有同名角色，已跳过' }
  }
  // IP 改名会同步改写主档及其集级角色行名；分镜里的名字引用需按稳定 ID 同步（否则成片引用旧名断链）。
  const oldName = pc ? String(pc.name || '') : ''
  const prevEpisodes = pc
    ? query('SELECT DISTINCT episode_id FROM characters WHERE project_character_id = ?', [pc.id]).map((r) => r.episode_id)
    : []
  // 覆盖前记录主档与全部绑定集级行的形象/音色：写库同步后不再被引用的旧文件由调用方在事务提交后回收
  const prevUrls = []
  if (pc) {
    prevUrls.push(pc.image_url, pc.audio_url)
    for (const row of query('SELECT image_url, audio_url FROM characters WHERE project_character_id = ?', [pc.id])) {
      prevUrls.push(row.image_url, row.audio_url)
    }
  }
  const values = [ip.name, ip.role || '主角', ip.description || '', ip.appearance || '', ip.image_url || '', ip.audio_url || '', ip.color || '#6b9bd1', ip.id]
  let synced = 0
  transaction(() => {
    if (!pc) {
      const r = execute(
        `INSERT INTO project_characters (project_id, name, role, description, appearance, image_url, audio_url, color, ip_character_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [projectId, ...values]
      )
      pc = queryOne('SELECT * FROM project_characters WHERE id = ?', [r.lastInsertRowid])
      created = true
    } else {
      const nameChanged = Boolean(oldName) && oldName !== ip.name
      // 改名后旧英文名失效（清空，由后续 ensureCharactersEnglish 按新名字重译）。
      execute(
        `UPDATE project_characters SET name=?, role=?, description=?, appearance=?, image_url=?, audio_url=?, color=?, ip_character_id=?${nameChanged ? ", name_en=''" : ''}, updated_at=CURRENT_TIMESTAMP WHERE id=?`,
        [...values, pc.id]
      )
    }
    synced = syncProjectCharacterToEpisodes(pc.id)
    if (pc && oldName && oldName !== ip.name) {
      for (const episodeId of prevEpisodes) {
        propagateAssetRename(episodeId, { kind: 'character', assetId: pc.id, oldName, newName: ip.name })
      }
    }
  })
  return {
    projectCharacterId: pc.id,
    created,
    syncedEpisodeRows: synced,
    renamedFrom: oldName && oldName !== ip.name ? oldName : '',
    staleUrls: staleUploadUrls(prevUrls, [ip.image_url, ip.audio_url]),
  }
}

export function applyIpToAllProjects(ipId, { onlyExisting = true } = {}) {
  const projects = query('SELECT id, title FROM projects ORDER BY id')
  const results = []
  const stale = []
  transaction(() => {
    for (const p of projects) {
      const { staleUrls, ...r } = applyIpToProject(ipId, p.id, { onlyExisting })
      results.push({ projectId: p.id, title: p.title, ...r })
      if (staleUrls?.length) stale.push(...staleUrls)
    }
  })
  // 外层事务提交后再回收旧形象/音色文件：事务回滚时库里仍引用旧文件，不能提前删
  if (stale.length) {
    try { cleanupStaleIpUploads(stale) } catch (e) { console.warn('[ipLibrary] 同步后旧文件回收失败:', e.message) }
  }
  return results
}

export function promoteProjectCharacterToIp(projectCharacterId) {
  const pc = queryOne('SELECT * FROM project_characters WHERE id = ?', [projectCharacterId])
  if (!pc) return { error: '项目角色不存在' }
  const existing = findIpCharacterByName(pc.name)
  let ip
  transaction(() => {
    if (existing) {
      // 与 updateIpCharacter 同防空值清空纪律：项目角色缺参考图/音色/外观时，不能用空串把已有同名 IP 的
      // 参考图、音色与描述抹掉。非空字段仍以项目角色为准完成提升更新。
      execute(
        `UPDATE ip_characters SET role=?, description=?, appearance=?, image_url=?, audio_url=?, color=?, updated_at=CURRENT_TIMESTAMP WHERE id=?`,
        [
          pc.role || existing.role || '配角',
          pc.description || existing.description || '',
          pc.appearance || existing.appearance || '',
          pc.image_url || existing.image_url || '',
          pc.audio_url || existing.audio_url || '',
          pc.color || existing.color || '#6b9bd1',
          existing.id,
        ]
      )
      ip = getIpCharacter(existing.id)
    } else {
      ip = createIpCharacter(pc)
    }
    execute('UPDATE project_characters SET ip_character_id = ? WHERE id = ?', [ip.id, pc.id])
  })
  return { ipCharacterId: ip.id, created: !existing }
}

export function deleteIpCharacter(id) {
  const ip = getIpCharacter(id)
  if (!ip) return { error: 'IP 角色不存在' }
  let unlinked = 0
  transaction(() => {
    const r = execute('UPDATE project_characters SET ip_character_id = NULL WHERE ip_character_id = ?', [id])
    unlinked = r.changes || 0
    execute('DELETE FROM ip_characters WHERE id = ?', [id])
  })
  return { success: true, unlinkedProjectCharacters: unlinked }
}
