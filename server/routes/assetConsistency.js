// 项目级资产命名规则（别名 → 统一主名）与「人物别名应用到剧本」接口。
import { Router } from 'express'
import { query, queryOne, execute, transaction } from '../db.js'
import { scriptHash } from '../scriptHash.js'
import { syncScriptDocument, confirmOutline } from '../ai/scriptOutlineService.js'
import { findProjectCharacter, updateProjectCharacter, syncProjectCharacterToEpisodes } from '../characterLibrary.js'
import { buildAliasMapFromRules, applyCharacterAliasesToScriptText } from '../ai/assetAliasRules.js'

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
function syncEpisodeCharactersAfterRename(episodeId, projectId, pairs = []) {
  const touchedMasterIds = new Set()
  for (const [from, to] of pairs) {
    const fromRows = query('SELECT * FROM characters WHERE episode_id = ? AND name = ?', [episodeId, from])
    if (!fromRows.length) continue
    const targetMaster = findProjectCharacter(projectId, { name: to })
    for (const row of fromRows) {
      if (targetMaster) {
        touchedMasterIds.add(targetMaster.id)
        const existingTarget = queryOne('SELECT id FROM characters WHERE episode_id = ? AND (project_character_id = ? OR name = ?) AND id != ?', [episodeId, targetMaster.id, to, row.id])
        if (existingTarget) {
          execute('DELETE FROM characters WHERE id = ?', [row.id])
        } else {
          execute('UPDATE characters SET project_character_id = ? WHERE id = ?', [targetMaster.id, row.id])
        }
      } else if (row.project_character_id) {
        const ownMaster = queryOne('SELECT id, name FROM project_characters WHERE id = ?', [row.project_character_id])
        const conflict = findProjectCharacter(projectId, { name: to })
        if (ownMaster && ownMaster.name === from && !conflict) {
          touchedMasterIds.add(ownMaster.id)
          updateProjectCharacter(ownMaster.id, { name: to }, { allowClear: true })
        } else {
          execute('UPDATE characters SET name = ? WHERE id = ?', [to, row.id])
        }
      } else {
        execute('UPDATE characters SET name = ? WHERE id = ?', [to, row.id])
      }
    }
  }
  for (const id of touchedMasterIds) syncProjectCharacterToEpisodes(id)
  // 兜底按名去重（同集同名字符行只留第一条）
  const rows = query('SELECT id, name FROM characters WHERE episode_id = ? ORDER BY id', [episodeId])
  const seen = new Set()
  for (const r of rows) {
    if (seen.has(r.name)) execute('DELETE FROM characters WHERE id = ?', [r.id])
    else seen.add(r.name)
  }
}

// 可复用内部函数：把角色别名规则应用到该项目尚未生成分镜的剧集正文说话人标签。
export function applyCharacterAliasesForProject(projectId, rules = []) {
  const map = buildAliasMapFromRules(rules)
  if (!map || !Object.keys(map).length) return { appliedEpisodes: 0, skippedEpisodes: 0, totalChanges: 0, skippedWithStoryboard: [] }

  const episodes = query('SELECT * FROM episodes WHERE project_id = ? ORDER BY episode_number, id', [projectId])
  const result = { appliedEpisodes: 0, skippedEpisodes: 0, totalChanges: 0, skippedWithStoryboard: [], details: [] }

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
      syncEpisodeCharactersAfterRename(ep.id, projectId, transformed.pairs)
      const updatedRow = queryOne('SELECT script_content, assets_script_fp FROM episodes WHERE id = ?', [ep.id])
      if (String(updatedRow.assets_script_fp || '').trim()) {
        execute('UPDATE episodes SET assets_script_fp = ? WHERE id = ?', [scriptHash(updatedRow.script_content), ep.id])
      }
      result.appliedEpisodes++
      result.totalChanges += transformed.changes
      result.details.push({ episodeId: ep.id, episodeNumber: ep.episode_number, changes: transformed.changes })
    }
  })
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

router.post('/project/:projectId/apply-character-aliases', (req, res) => {
  try {
    const projectId = Number(req.params.projectId)
    if (!queryOne('SELECT id FROM projects WHERE id = ?', [projectId])) return res.status(404).json({ error: '项目不存在' })
    let rules = Array.isArray(req.body?.rules) ? cleanRulesPayload(req.body.rules).filter((r) => r.asset_type === 'character' && r.enabled === 1) : null
    if (!rules) {
      rules = query('SELECT asset_type, alias, canonical, enabled FROM project_asset_aliases WHERE project_id = ? AND asset_type = ? AND enabled = 1', [projectId, 'character'])
    }
    const result = applyCharacterAliasesForProject(projectId, rules)
    res.json({ success: true, ...result })
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message || '应用别名失败，已回滚' })
  }
})

export default router
