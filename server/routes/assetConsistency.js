// 项目级资产命名规则（别名 → 统一主名）与「人物别名应用到剧本」接口。
import { Router } from 'express'
import { query, queryOne, execute, transaction } from '../db.js'
import { scriptHash } from '../scriptHash.js'
import { syncScriptDocument, confirmOutline } from '../ai/scriptOutlineService.js'
import { findProjectCharacter, updateProjectCharacter, createProjectCharacter, syncProjectCharacterToEpisodes } from '../characterLibrary.js'
import { ensureCharactersEnglish } from '../ai/characterEnglish.js'
import { buildAliasMapFromRules, applyCharacterAliasesToScriptText } from '../ai/assetAliasRules.js'
import { removeLocalUploads, filterUnreferencedUploadUrls } from '../ai/shared.js'
import { uploadsDir } from '../paths.js'

const router = Router()
const VALID_TYPES = new Set(['character', 'prop', 'scene'])

function cleanRulesPayload(raw = []) {
  const map = new Map()
  for (const r of Array.isArray(raw) ? raw : []) {
    const assetType = VALID_TYPES.has(r?.asset_type || r?.assetType) ? (r.asset_type || r.assetType) : 'character'
    const alias = String(r?.alias || '').trim()
    const canonical = String(r?.canonical || '').trim()
    if (!alias || !canonical || alias === canonical) continue
    if (alias.length > 60 || canonical.length > 60) continue
    map.set(`${assetType}\u0000${alias}`, {
      asset_type: assetType,
      alias,
      canonical,
      enabled: r?.enabled === false || r?.enabled === 0 ? 0 : 1,
    })
  }
  return [...map.values()].slice(0, 500)
}

function listAliases(projectId) {
  return query('SELECT id, asset_type, alias, canonical, enabled FROM project_asset_aliases WHERE project_id = ? ORDER BY asset_type, id', [projectId])
}

// 把已应用的别名同步到本集已有角色资产行（保持引用主档一致；不删有图资产，重名合并保留已绑主档的行）。
// 返回需要在事务外补译英文名的主档 id 列表（主档改名/新建都会按纪律清空 name_en），
// 以及被覆盖/合并删除的旧形象/音色文件候选（由调用方在事务提交后走引用过滤回收）。
function syncEpisodeCharactersAfterRename(episodeId, projectId, pairs = [], staleFiles = new Set()) {
  const touchedMasterIds = new Set()
  const englishMasterIds = new Set()
  const rememberFiles = (...rows) => {
    for (const r of rows) {
      if (r?.image_url) staleFiles.add(r.image_url)
      if (r?.audio_url) staleFiles.add(r.audio_url)
    }
  }
  const rememberBoundRows = (masterId) => {
    if (!masterId) return
    for (const r of query('SELECT image_url, audio_url FROM characters WHERE project_character_id = ?', [masterId])) rememberFiles(r)
  }
  // 未绑定行自身版本带（asset_id = characters.id）在其被合并删除时迁到存活行（或其绑定主档）；
  // 目标已有同图历史行则直接删重复行，避免无主档 id 的孤儿历史留在库里。
  const migrateHistory = (fromAssetId, toAssetId) => {
    if (!fromAssetId || !toAssetId || Number(fromAssetId) === Number(toAssetId)) return
    const norm = (u) => String(u || '').split(/[?#]/)[0]
    const rows = query("SELECT id, image_url FROM asset_image_history WHERE asset_type = 'character' AND asset_id = ?", [fromAssetId])
    if (!rows.length) return
    const existing = new Set(query("SELECT image_url FROM asset_image_history WHERE asset_type = 'character' AND asset_id = ?", [toAssetId]).map((h) => norm(h.image_url)))
    for (const h of rows) {
      if (existing.has(norm(h.image_url))) {
        execute('DELETE FROM asset_image_history WHERE id = ?', [h.id])
      } else {
        execute('UPDATE asset_image_history SET asset_id = ? WHERE id = ?', [toAssetId, h.id])
        existing.add(norm(h.image_url))
      }
    }
  }
  for (const [from, to] of pairs) {
    const fromRows = query('SELECT * FROM characters WHERE episode_id = ? AND name = ?', [episodeId, from])
    if (!fromRows.length) continue
    const targetMaster = findProjectCharacter(projectId, { name: to })
    for (const row of fromRows) {
      rememberFiles(row)
      if (targetMaster) {
        touchedMasterIds.add(targetMaster.id)
        const existingTarget = queryOne('SELECT id, project_character_id, image_url, audio_url FROM characters WHERE episode_id = ? AND (project_character_id = ? OR name = ?) AND id != ?', [episodeId, targetMaster.id, to, row.id])
        if (existingTarget) {
          // 被合并行若为未绑定孤儿行，其版本带历史随存活行（或其主档）迁移，不留孤儿历史
          if (!row.project_character_id) migrateHistory(row.id, existingTarget.project_character_id || existingTarget.id)
          execute('DELETE FROM characters WHERE id = ?', [row.id])
        } else {
          execute('UPDATE characters SET project_character_id = ?, name = ? WHERE id = ?', [targetMaster.id, to, row.id])
        }
        continue
      }
      const ownMaster = row.project_character_id
        ? queryOne('SELECT * FROM project_characters WHERE id = ?', [row.project_character_id])
        : null
      if (!ownMaster) {
        // 无主档孤儿行改名也要先查目标名是否已存在：旧版直接 UPDATE 再靠末尾按 id 去重，
        // 会盲目删掉 id 较大的原目标行（其参考图/音色随之丢失）。此处保留已有目标行，并迁移参考图/音色与版本带。
        const orphanTarget = queryOne('SELECT * FROM characters WHERE episode_id = ? AND name = ? AND id != ? ORDER BY id LIMIT 1', [episodeId, to, row.id])
        if (orphanTarget) {
          const patch = {}
          if (row.image_url && !orphanTarget.image_url) patch.image_url = row.image_url
          if (row.audio_url && !orphanTarget.audio_url) patch.audio_url = row.audio_url
          if (Object.keys(patch).length) {
            const sets = Object.keys(patch).map((k) => `${k} = ?`).join(', ')
            execute(`UPDATE characters SET ${sets} WHERE id = ?`, [...Object.values(patch), orphanTarget.id])
          }
          const targetHistoryAssetId = orphanTarget.project_character_id || orphanTarget.id
          migrateHistory(row.id, targetHistoryAssetId)
          if (row.project_character_id) migrateHistory(row.project_character_id, targetHistoryAssetId)
          execute('DELETE FROM characters WHERE id = ?', [row.id])
        } else {
          execute('UPDATE characters SET name = ?, project_character_id = NULL WHERE id = ?', [to, row.id])
        }
        continue
      }
      // 共享主档红线：applyCharacterAliasesForProject 明确跳过已做分镜的集；若本主档同时被
      // 其它已做分镜的集引用，直接改主档名 + syncProjectCharacterToEpisodes 会把那些集的
      // characters 行也改名（而它们的 shots.characters / 剧本仍是旧名），跨集污染。此时给本集
      // 克隆一份新主档，原主档与被跳过的集保持原样。
      const sharedWithStoryboard = queryOne(
        `SELECT COUNT(*) AS n FROM characters c
          WHERE c.project_character_id = ? AND c.episode_id != ?
            AND EXISTS (SELECT 1 FROM storyboard_scenes ss WHERE ss.episode_id = c.episode_id)`,
        [ownMaster.id, episodeId]
      )?.n || 0
      let master = null
      if (sharedWithStoryboard === 0 && ownMaster.name === from) {
        master = updateProjectCharacter(ownMaster.id, { name: to }, { allowClear: true })
        touchedMasterIds.add(ownMaster.id)
      } else {
        master = createProjectCharacter(projectId, {
          ...ownMaster, name: to, name_en: '', nameEn: '',
        })
        // 外观未变，沿用原主档的外观英文与源指纹（对齐 updateProjectCharacter 改名保留 description_en 语义）；
        // name_en 留空由下方 ensureCharactersEnglish 按新名补齐。
        if (master && ownMaster.description_en) {
          execute('UPDATE project_characters SET description_en = ?, description_en_source_fp = ? WHERE id = ?',
            [ownMaster.description_en, ownMaster.description_en_source_fp || '', master.id])
        }
        englishMasterIds.add(master?.id)
      }
      if (master?.id) {
        englishMasterIds.add(master.id)
        rememberBoundRows(master.id)
        execute('UPDATE characters SET project_character_id = ? WHERE id = ?', [master.id, row.id])
        syncProjectCharacterToEpisodes(master.id)
      }
    }
  }
  for (const id of touchedMasterIds) rememberBoundRows(id)
  for (const id of touchedMasterIds) syncProjectCharacterToEpisodes(id)
  // 兜底按名去重（同集同名字符行只留第一条）：被去重删掉的行同样记旧文件候选并迁走其未绑定版本带
  const rows = query('SELECT * FROM characters WHERE episode_id = ? ORDER BY id', [episodeId])
  const seen = new Map()
  for (const r of rows) {
    if (seen.has(r.name)) {
      const keeper = seen.get(r.name)
      rememberFiles(r)
      if (!r.project_character_id) migrateHistory(r.id, keeper.project_character_id || keeper.id)
      execute('DELETE FROM characters WHERE id = ?', [r.id])
    } else {
      seen.set(r.name, r)
    }
  }
  return { englishMasterIds: [...englishMasterIds].filter(Boolean), staleFiles }
}

// 可复用内部函数：把角色别名规则应用到该项目尚未生成分镜的剧集正文说话人标签。
export async function applyCharacterAliasesForProject(projectId, rules = []) {
  const map = buildAliasMapFromRules(rules)
  if (!map || !Object.keys(map).length) return { appliedEpisodes: 0, skippedEpisodes: 0, totalChanges: 0, skippedWithStoryboard: [] }

  const episodes = query('SELECT * FROM episodes WHERE project_id = ? ORDER BY episode_number, id', [projectId])
  const result = { appliedEpisodes: 0, skippedEpisodes: 0, totalChanges: 0, skippedWithStoryboard: [], details: [] }
  const englishMasterIds = new Set()
  const staleFiles = new Set()

  transaction(() => {
    for (const ep of episodes) {
      if (!String(ep.script_content || '').trim()) continue
      const sbCount = queryOne('SELECT COUNT(*) AS n FROM storyboard_scenes WHERE episode_id = ?', [ep.id])?.n || 0
      const transformed = applyCharacterAliasesToScriptText(ep.script_content, map)
      if (!transformed.changes) continue
      if (sbCount > 0) {
        result.skippedWithStoryboard.push(`第 ${ep.episode_number} 集（已做分镜）`)
        continue
      }
      if (transformed.errors.length) {
        throw Object.assign(new Error(`第 ${ep.episode_number} 集应用别名后结构校验未通过：${transformed.errors[0].message}`), { status: 422 })
      }
      const outline = syncScriptDocument({
        episodeId: ep.id,
        text: transformed.text,
        source: ep.script_source || 'edited',
        rawText: transformed.text,
      })
      confirmOutline({ episodeId: ep.id, baseVersion: outline.outlineVersion })
      const syncRes = syncEpisodeCharactersAfterRename(ep.id, projectId, transformed.pairs, staleFiles)
      for (const mid of syncRes.englishMasterIds) englishMasterIds.add(mid)
      const updatedRow = queryOne('SELECT script_content, assets_script_fp FROM episodes WHERE id = ?', [ep.id])
      if (String(updatedRow.assets_script_fp || '').trim()) {
        execute('UPDATE episodes SET assets_script_fp = ? WHERE id = ?', [scriptHash(updatedRow.script_content), ep.id])
      }
      result.appliedEpisodes++
      result.totalChanges += transformed.changes
      result.details.push({ episodeId: ep.id, episodeNumber: ep.episode_number, changes: transformed.changes })
    }
  })
  // 事务提交后回收别名合并/同步覆盖后无其它引用的旧形象/音色文件（版本带/其它行/主档仍引用则保留）
  if (staleFiles.size) {
    try { removeLocalUploads(filterUnreferencedUploadUrls([...staleFiles]), uploadsDir) } catch (e) { console.warn('[assetConsistency] 别名应用后旧文件回收失败:', e.message) }
  }
  // 主档改名会清空 name_en（updateProjectCharacter 纪律），必须在事务外补译——否则角色英文主档名
  // 及同步到各集行的 name_en 长期为空（出片只能退化为 reference N，并触发缺英文名告警）。
  if (englishMasterIds.size) await ensureCharactersEnglish(projectId, [...englishMasterIds])
  return result
}

router.get('/project/:projectId', (req, res) => {
  const projectId = Number(req.params.projectId)
  if (!projectId) return res.status(400).json({ error: 'projectId 必填' })
  const masters = query('SELECT id, name, description, role FROM project_characters WHERE project_id = ? ORDER BY id', [projectId])
  const props = query('SELECT DISTINCT p.name FROM props p JOIN episodes e ON e.id = p.episode_id WHERE e.project_id = ? ORDER BY p.name', [projectId]).map((r) => r.name)
  const scenes = query('SELECT DISTINCT s.title FROM scenes s JOIN episodes e ON e.id = s.episode_id WHERE e.project_id = ? ORDER BY s.title', [projectId]).map((r) => r.title)
  const sbEpCount = queryOne('SELECT COUNT(DISTINCT episode_id) AS n FROM storyboard_scenes s JOIN episodes e ON e.id = s.episode_id WHERE e.project_id = ?', [projectId])?.n || 0
  res.json({ aliases: listAliases(projectId), masters, props, scenes, storyboardedEpisodes: Number(sbEpCount) || 0 })
})

router.post('/project/:projectId/save', (req, res) => {
  const projectId = Number(req.params.projectId)
  if (!queryOne('SELECT id FROM projects WHERE id = ?', [projectId])) return res.status(404).json({ error: '项目不存在' })
  const rules = cleanRulesPayload(req.body?.aliases)
  transaction(() => {
    execute('DELETE FROM project_asset_aliases WHERE project_id = ?', [projectId])
    for (const r of rules) {
      execute('INSERT INTO project_asset_aliases (project_id, asset_type, alias, canonical, enabled) VALUES (?, ?, ?, ?, ?)', [projectId, r.asset_type, r.alias, r.canonical, r.enabled])
    }
  })
  res.json({ success: true, aliases: listAliases(projectId) })
})

router.post('/project/:projectId/apply-character-aliases', async (req, res) => {
  try {
    const projectId = Number(req.params.projectId)
    if (!queryOne('SELECT id FROM projects WHERE id = ?', [projectId])) return res.status(404).json({ error: '项目不存在' })
    let rules = Array.isArray(req.body?.rules) ? cleanRulesPayload(req.body.rules).filter((r) => r.asset_type === 'character' && r.enabled === 1) : null
    if (!rules) {
      rules = query('SELECT asset_type, alias, canonical, enabled FROM project_asset_aliases WHERE project_id = ? AND asset_type = ? AND enabled = 1', [projectId, 'character'])
    }
    const result = await applyCharacterAliasesForProject(projectId, rules)
    res.json({ success: true, ...result })
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message || '应用别名失败，已回滚' })
  }
})

export default router
