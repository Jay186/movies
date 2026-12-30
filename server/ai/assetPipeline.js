// 资产提取管线的统一落库模块。
// 「提取 → 合并 → 写库」逻辑收敛到这一个实现：
//   归一化（去重/家具过滤）→ guard 风险预检（三表全有或全无）→ 快照 → 三表写入
//   → 场景引用重挂 + 孤儿清理 → 光影校验 → 指纹回写。
// 调用路径：独立提取（POST /generate/assets）：guard=true，有风险先返回决策报告，
// 拍板后带 decision 重入。（一键全流程 runFullPipeline 已删除，2026-10-10 用户拍板：
// 前端零入口的死管线；原 guard=false 不拦截路径随之退役。）
import { query, queryOne, execute, transaction } from '../db.js'
import { scriptHash } from '../scriptHash.js'
import { CJK_DIRTY_RE, assetNameKey, filterUnreferencedUploadUrls, removeLocalUploads } from './shared.js'
import { uploadsDir } from '../paths.js'
import {
  replaceEpisodeCharacters,
  mergeMasterIntoEpisodeCharacters,
  findProjectCharacter,
  findMasterForIp,
} from '../characterLibrary.js'
import {
  snapshotBeforeExtract,
  computeExtractDiff,
  applyKeepForCharacters,
  applyKeepForProps,
  applyKeepForScenes,
} from './extractGuard.js'
import { recordAlert } from './alerts.js'
import { findIpCharacterForName } from './ipRouter.js'
import { remapSceneRefs } from './sceneIdRemap.js'
import { config } from '../config.js'
import { ASSET_TYPES, normalizeSceneAssetName } from './assetTypes.js'
import { ensureCharactersEnglish } from './characterEnglish.js'
import { ensurePropsEnglish, ensureScenesEnglish } from './assetEnglish.js'
import { guardAssetBatch, collectPropStateFields, resolveClearedAssetDescAlerts } from './assetDescGuard.js'
import { alignAssetsWithProjectMasters } from './assetMasterAlign.js'
import { locationSourceFingerprint, locationSourceContentKey } from './shotState.js'
import { analysisFingerprint } from './sceneAnchors.js'

// ───────────────────────── 归一化（从 generate-script.js 移入） ─────────────────────────

// 合并两组资产：保留已有条目，补提结果中不重复的新条目追加到末尾。
// 用于提取后对账补提——第一次提取漏了角色/场景，补提结果只含遗漏部分，merge 后得到完整集。
export function mergeAssetSets(existing, supplement) {
  if (!supplement) return existing
  const mergeList = (existingList, supList) => {
    if (!Array.isArray(supList) || !supList.length) return existingList || []
    const seen = new Set((existingList || []).map((item) => assetNameKey(typeof item === 'string' ? item : (item?.name || ''))))
    const added = []
    for (const item of supList) {
      const name = typeof item === 'string' ? item : (item?.name || '')
      if (name && !seen.has(assetNameKey(name))) {
        seen.add(assetNameKey(name))
        added.push(item)
      }
    }
    return [...(existingList || []), ...added]
  }
  return {
    characters: mergeList(existing?.characters, supplement?.characters),
    scenes: mergeList(existing?.scenes, supplement?.scenes),
    props: mergeList(existing?.props, supplement?.props),
    productionBreakdown: supplement?.productionBreakdown || existing?.productionBreakdown,
  }
}

export function dedupeAssets(list, keyFn) {
  if (!Array.isArray(list)) return list || []
  const seen = new Set()
  const result = []
  for (const item of list) {
    const raw = keyFn(item)
    if (!raw) continue
    const norm = assetNameKey(raw)
    if (!norm || seen.has(norm)) continue
    seen.add(norm)
    result.push(item)
  }
  return result
}

// 提取结果的统一入口整形：数组兜底、空结果抛错、按名去重。
// 不再做家具词表过滤（2026-11-04 用户拍板）：提取契约已写明物件归属（doubao.js 契约硬约束
// 「场景 description 严禁出现可移动道具（手机/书本/食物/家具陈设），那些归 props」），
// AI 提取什么就保留什么；事后按中文名关键词二次删减只会误删/漏删——长度 +2 的判定漏过
// 「红色沙发」，且词表只覆盖现代家居，换题材即失效，与提取指令本身也互相矛盾。
// 幂等，extract 与 persist 两处调用无副作用。
export function normalizeExtractedAssets(assets) {
  const out = assets && typeof assets === 'object' ? assets : {}
  out.characters = Array.isArray(out.characters) ? out.characters : []
  out.props = Array.isArray(out.props) ? out.props : []
  out.scenes = Array.isArray(out.scenes) ? out.scenes : []
  out.scenes = out.scenes.map((scene) => {
    if (typeof scene === 'string') return normalizeSceneAssetName(scene) || scene
    const rawName = String(scene?.name || scene?.title || '').trim()
    const normalized = normalizeSceneAssetName(rawName) || rawName
    return { ...scene, name: normalized }
  })
  if (!out.characters.length && !out.props.length && !out.scenes.length) {
    throw new Error('AI 未提取到任何资产，请重试')
  }
  // 群演/群体不建卡（2026-12-29）：提取契约要求群体条目标 crowd:true；此处按结构化标记剔除，
  // 不做中文词表判定（换题材即失效）。被剔除的条目名记在 out.droppedCrowd 供调用方告警。
  out.droppedCrowd = []
  out.characters = (Array.isArray(out.characters) ? out.characters : []).filter((c) => {
    if (c && typeof c === 'object' && c.crowd === true) {
      const n = String(c.name || '').trim()
      if (n) out.droppedCrowd.push(n)
      return false
    }
    return true
  })
  out.characters = dedupeAssets(out.characters, (c) => (typeof c === 'string' ? c : c.name))
  out.props = dedupeAssets(out.props, (p) => (typeof p === 'string' ? p : p.name))
  out.scenes = dedupeAssets(out.scenes, (s) => (typeof s === 'string' ? s : s.name))
  return out
}

// ───────────────── 提取结果暂存（决策重试用，避免重复烧 LLM） ─────────────────

const STAGE_TTL_MS = 30 * 60 * 1000
const stagedAssets = new Map()

function pruneStaged(now = Date.now()) {
  for (const [k, v] of stagedAssets) {
    if (now - v.at > STAGE_TTL_MS) stagedAssets.delete(k)
  }
}

export function stageAssets(episodeId, assets) {
  if (episodeId == null || !assets) return
  pruneStaged()
  const ep = queryOne('SELECT script_content FROM episodes WHERE id = ?', [episodeId])
  const scriptFp = scriptHash(ep?.script_content || '')
  stagedAssets.set(String(episodeId), { assets, at: Date.now(), scriptFp })
}

// 非破坏性读取暂存结果（供 risk 拍板重试在剧本未变时复用）；成功落库后由 clearStagedAssets 清理，
// 落库抛错时不丢暂存，避免用户点一次重试就重付一次 LLM 提取。
export function getStagedAssets(episodeId) {
  pruneStaged()
  return stagedAssets.get(String(episodeId)) || null
}

export function clearStagedAssets(episodeId) {
  stagedAssets.delete(String(episodeId))
}

// ─────────────── asset_states 行快照（从 routes/episodes.js 移入共享） ───────────────

const STATE_COLS = ['asset_type', 'asset_key', 'state_key', 'label_zh', 'description', 'description_en', 'image_url', 'is_default', 'source', 'effective_from', 'effective_to']

export function snapshotAssetStatesForNames(assetType, names) {
  if (!config.assetState?.enabled) return []
  if (!ASSET_TYPES.includes(assetType)) return []
  const keys = [...new Set((names || []).map((n) => String(n || '').trim()).filter(Boolean))]
  if (!keys.length) return []
  try {
    const out = []
    for (const k of keys) {
      const rows = query(
        `SELECT ${STATE_COLS.join(', ')} FROM asset_states WHERE asset_type = ? AND asset_key = ?`,
        [assetType, k]
      )
      out.push(...rows)
    }
    return out
  } catch (e) {
    console.warn(`[assetPipeline] 状态行快照失败（不阻断保存）: ${e.message}`)
    return []
  }
}

export function restoreAssetStates(rows) {
  if (!config.assetState?.enabled) return 0
  if (!Array.isArray(rows) || !rows.length) return 0
  let n = 0
  try {
    for (const r of rows) {
      execute(
        `INSERT OR IGNORE INTO asset_states (${STATE_COLS.join(', ')})
         VALUES (${STATE_COLS.map(() => '?').join(', ')})`,
        STATE_COLS.map((c) => r[c])
      )
      n++
    }
  } catch (e) {
    console.warn(`[assetPipeline] 状态行回写失败（不阻断保存）: ${e.message}`)
  }
  return n
}

// ───────────────── 场景重建后的引用 reconcile（原 generate-script.js 私有函数） ─────────────────

export function remapSceneReferencesAfterRebuild(episodeId, oldScenes) {
  try {
    const newScenes = query('SELECT id, title, scene_number, summary, spatial_context, space_type, space_evidence FROM scenes WHERE episode_id = ?', [episodeId])
    for (const table of ['scene_group_locks', 'scene_anchors']) {
      const refs = query(`SELECT id, scene_id FROM ${table} WHERE episode_id = ?`, [episodeId])
      const { updates, unmatched } = remapSceneRefs(oldScenes, newScenes, refs)
      for (const u of updates) {
        execute(`UPDATE ${table} SET scene_id = ? WHERE id = ?`, [u.to, u.id])
      }
      if (updates.length) {
        console.log(`[sceneIdRemap] ${table}: ${updates.length} 行 scene_id 已按稳定键重挂到新场景 id（episode=${episodeId}）`)
      }
      if (unmatched.length) {
        recordAlert({
          level: 'warn', source: 'sceneIdRemap', episodeId,
          message: `场景重建后有 ${unmatched.length} 条 ${table} 引用无法按标题/场次重挂（对应旧场景已不存在，行已保留待人工处置）`,
          detail: JSON.stringify(unmatched).slice(0, 2000),
        })
      }
    }
    // 场景整表重建后自增 id 全变：分镜场位置引用（storyboard_scenes.location_refs_json）及镜头
    // 首末态里的 sourceSceneId（supportRef / kind=location 遮挡位置）必须按旧→新场景 id 重挂，
    // 否则出片编译 bindLocationRefs 会判「位置引用的来源场景资产不存在」直接 422。
    const oldIdRows = (Array.isArray(oldScenes) ? oldScenes : [])
      .map((s) => ({ id: Number(s?.id), scene_id: Number(s?.id) }))
      .filter((r) => Number.isInteger(r.id) && r.id > 0)
    const idMap = new Map()
    if (oldIdRows.length) {
      const idRemap = remapSceneRefs(oldScenes, newScenes, oldIdRows)
      for (const u of idRemap.updates) idMap.set(Number(u.from), Number(u.to))
    }
    if (idMap.size) {
      const mapId = (value) => {
        const n = Number(value)
        return idMap.has(n) ? idMap.get(n) : value
      }
      let locRowsChanged = 0
      const oldSceneById = new Map((Array.isArray(oldScenes) ? oldScenes : []).map((s) => [Number(s?.id), s]))
      const newSceneById = new Map(newScenes.map((s) => [Number(s.id), s]))
      // 场景整表重建后 scene_analysis.scene_id 同样重挂，避免被 cleanupOrphanedSceneRefs 整集清空
      // （分组/元素/空间关系/基准锚引用丢失，且同内容也会因 id 变而重跑分析 LLM）。
      const analysisRows = query('SELECT id, scene_id, scene_number FROM scene_analysis WHERE episode_id = ?', [episodeId])
      let analysisRowsChanged = 0
      for (const row of analysisRows) {
        const mapped = idMap.get(Number(row.scene_id))
        if (!mapped) continue
        const newNo = Number(newSceneById.get(Number(mapped))?.scene_number ?? row.scene_number)
        execute('UPDATE scene_analysis SET scene_id = ?, scene_number = ? WHERE id = ?', [mapped, newNo, row.id])
        analysisRowsChanged++
      }
      if (analysisRowsChanged && analysisRows.length) {
        // 内容（除 id 外）完全一致才把集级指纹同步成新 id 指纹（否则保持旧指纹，ensureSceneAnalysis
        // 仍会按指纹失配重析，符合「场景内容变了要重析」语义）。
        const storedFp = String(queryOne('SELECT fingerprint FROM scene_analysis WHERE episode_id = ? LIMIT 1', [episodeId])?.fingerprint || '')
        const oldList = Array.isArray(oldScenes) ? oldScenes : []
        const contentSame = oldList.length === newScenes.length && oldList.every((oldS) => {
          const mapped = idMap.get(Number(oldS?.id))
          const ns = mapped != null ? newSceneById.get(Number(mapped)) : null
          if (!ns) return false
          return Number(oldS.scene_number) === Number(ns.scene_number)
            && String(oldS.title ?? '') === String(ns.title ?? '')
            && String(oldS.summary ?? '') === String(ns.summary ?? '')
            && String(oldS.spatial_context ?? '') === String(ns.spatial_context ?? '')
        })
        if (contentSame && storedFp && storedFp === analysisFingerprint(oldList)) {
          execute('UPDATE scene_analysis SET fingerprint = ? WHERE episode_id = ?', [analysisFingerprint(newScenes), episodeId])
        }
      }
      if (analysisRowsChanged) console.log(`[sceneIdRemap] 场景重建后 scene_analysis 已重挂 scene_id：${analysisRowsChanged} 行`)
      for (const row of query(`SELECT id, location_refs_json FROM storyboard_scenes
        WHERE episode_id = ? AND COALESCE(location_refs_json, '') NOT IN ('', '[]')`, [episodeId])) {
        let refs
        try { refs = JSON.parse(row.location_refs_json); if (!Array.isArray(refs)) continue } catch { continue }
        let changed = false
        const next = refs.map((ref) => {
          if (!ref || typeof ref !== 'object' || ref.sourceSceneId == null) return ref
          const mapped = mapId(ref.sourceSceneId)
          if (Number(mapped) === Number(ref.sourceSceneId)) return ref
          changed = true
          const nextRef = { ...ref, sourceSceneId: mapped }
          // 场景整表重建只换行 id：来源指纹含 id，若内容（除 id 外）完全一致须同步刷新指纹，
          // 否则内容没变也会被 LOCATION_SOURCE_STALE 拦死出片；内容确有变化则保留旧指纹强制人工复核。
          const oldScene = oldSceneById.get(Number(ref.sourceSceneId))
          const newScene = newSceneById.get(Number(mapped))
          if (oldScene && newScene && ref.sourceFingerprint
            && String(ref.sourceFingerprint) === locationSourceFingerprint(oldScene)
            && locationSourceContentKey(oldScene) === locationSourceContentKey(newScene)) {
            nextRef.sourceFingerprint = locationSourceFingerprint(newScene)
          }
          return nextRef
        })
        if (!changed) continue
        execute('UPDATE storyboard_scenes SET location_refs_json = ? WHERE id = ?', [JSON.stringify(next), row.id])
        locRowsChanged++
      }
      const remapDeep = (value) => {
        if (Array.isArray(value)) return value.map(remapDeep)
        if (value && typeof value === 'object') {
          const out = {}
          for (const [k, v] of Object.entries(value)) {
            if (k === 'sourceSceneId' && v != null) {
              const mapped = mapId(v)
              out[k] = Number(mapped) === Number(v) ? v : mapped
            } else out[k] = remapDeep(v)
          }
          return out
        }
        return value
      }
      let stateRowsChanged = 0
      for (const row of query(`SELECT s.id, s.initial_state_json, s.final_state_json
        FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
        WHERE ss.episode_id = ? AND (COALESCE(s.initial_state_json, '') != '' OR COALESCE(s.final_state_json, '') != '')`, [episodeId])) {
        const updates = {}
        for (const col of ['initial_state_json', 'final_state_json']) {
          const raw = String(row[col] || '').trim()
          if (!raw) continue
          let parsed
          try { parsed = JSON.parse(raw) } catch { continue }
          const next = remapDeep(parsed)
          if (JSON.stringify(next) !== JSON.stringify(parsed)) updates[col] = JSON.stringify(next)
        }
        const cols = Object.keys(updates)
        if (!cols.length) continue
        execute(`UPDATE shots SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, [...cols.map((c) => updates[c]), row.id])
        stateRowsChanged++
      }
      if (locRowsChanged || stateRowsChanged) {
        console.log(`[sceneIdRemap] 场景重建后位置引用已重挂：分镜场 location_refs ${locRowsChanged} 行、镜头首末态 sourceSceneId ${stateRowsChanged} 行`)
      }
      // 镜头 scene_ids_json 同样是本集 scenes.id 副本：重建后按旧→新重挂（已删除场景置 null），
      // 保持 ID 与 scene_assets 位置对齐、不再退化成按名兜底或指向失效行。
      let shotSceneIdsChanged = 0
      for (const row of query(
        `SELECT s.id, s.scene_ids_json FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
          WHERE ss.episode_id = ? AND COALESCE(s.scene_ids_json, '') NOT IN ('', '[]')`, [episodeId]
      )) {
        let ids = null
        try { const v = JSON.parse(row.scene_ids_json); if (Array.isArray(v)) ids = v } catch { ids = null }
        if (!ids) continue
        let changed = false
        const next = ids.map((id) => {
          if (id == null) return id
          const n = Number(id)
          if (idMap.has(n)) {
            const mapped = idMap.get(n)
            if (String(mapped) !== String(id)) changed = true
            return mapped
          }
          if (oldSceneById.has(n)) { changed = true; return null }
          return id
        })
        if (!changed) continue
        execute('UPDATE shots SET scene_ids_json = ? WHERE id = ?', [JSON.stringify(next), row.id])
        shotSceneIdsChanged++
      }
      if (shotSceneIdsChanged) console.log(`[sceneIdRemap] 场景重建后镜头 scene_ids_json 已重挂：${shotSceneIdsChanged} 行`)
      // 资产图片历史（asset_image_history）按 asset_id 记场景行 id：整表重建换 id 后旧版本
      // 全部失联（版本带查不到历史行，GET history 还会把当前图重新插成 initial）。
      // 同口径按旧→新 id 重挂；已删除场景的行保持原样（清理脚本兜底）。
      let historyRowsChanged = 0
      for (const [oldId, newId] of idMap.entries()) {
        if (Number(oldId) === Number(newId)) continue
        const r = execute("UPDATE asset_image_history SET asset_id = ? WHERE asset_type = 'scene' AND asset_id = ?", [newId, oldId])
        historyRowsChanged += Number(r?.changes || 0)
      }
      if (historyRowsChanged) console.log(`[sceneIdRemap] 场景重建后图片历史已重挂：${historyRowsChanged} 行`)
    }
  } catch (e) {
    console.warn(`[sceneIdRemap] 引用重挂失败（不影响重建结果）: ${e.message}`)
  }
}

// 场景整表重建后的孤儿清理（对齐 routes/episodes.js 场景保存的清理口径）：
// 挂到已删除场景的 scene_analysis / scene 锚点直接删；spatial 锚点连带重置空间组评审。
export function cleanupOrphanedSceneRefs(episodeId) {
  try {
    execute('DELETE FROM scene_analysis WHERE episode_id = ? AND scene_id NOT IN (SELECT id FROM scenes WHERE episode_id = ?)', [episodeId, episodeId])
    const deadSpatial = query(
      `SELECT anchor_key FROM scene_anchors WHERE episode_id = ? AND anchor_type = 'spatial' AND scene_id NOT IN (SELECT id FROM scenes WHERE episode_id = ?)`,
      [episodeId, episodeId]
    )
    for (const row of deadSpatial) {
      execute(`UPDATE spatial_group_review SET status = 'pending', baseline_image_url = '', updated_at = CURRENT_TIMESTAMP WHERE episode_id = ? AND spatial_group = ?`, [episodeId, row.anchor_key])
      execute(`DELETE FROM scene_anchors WHERE episode_id = ? AND anchor_type = 'spatial' AND anchor_key = ?`, [episodeId, row.anchor_key])
    }
    execute(`DELETE FROM scene_anchors WHERE episode_id = ? AND anchor_type = 'scene' AND scene_id NOT IN (SELECT id FROM scenes WHERE episode_id = ?)`, [episodeId, episodeId])
  } catch (e) {
    console.warn(`[assetPipeline] 场景孤儿引用清理失败（不影响重建结果）: ${e.message}`)
  }
}

// ───────────────── 覆盖风险告警（一键全流程不拦截，留证即可） ─────────────────

export function recordPipelineDiff(trigger, episodeId, table, oldMap, incoming, label = '资产提取') {
  try {
    const oldRows = [...oldMap.values()]
    const incomingRows = buildIncomingForDiff(table, oldMap, incoming)
    const report = computeExtractDiff({ table, oldRows, incoming: incomingRows })
    if (report.hasRisk) {
      const MAX_DETAIL = 5
      const owDetail = (report.overwrites || []).map(
        (o) => `${o.name}(${(o.fields || []).map((f) => f.field).join(',')})`
      )
      const delDetail = (report.deletions || []).map((d) => `${d.name}(整条删除)`)
      const allDetail = [...owDetail, ...delDetail]
      const shown = allDetail.slice(0, MAX_DETAIL).join('；')
      const more = allDetail.length > MAX_DETAIL ? ` 等共 ${allDetail.length} 项` : ''
      const detailText = allDetail.length ? `明细：${shown}${more}。` : ''
      recordAlert({
        level: 'warn',
        source: 'extract-overwrite',
        episodeId,
        message: `${label}重建 ${table} 检测到覆盖风险（${trigger}，集 ${episodeId}）：`
          + `字段覆盖 ${report.counts.overwrites} 项、条目删除 ${report.counts.deletions} 项。`
          + `${detailText}已写入覆盖前快照，可在资产的「还原快照」里回退。`,
      })
    }
  } catch (e) {
    console.warn(`[extract-overwrite] ${trigger} 留证失败（已忽略）:`, e.message)
  }
}

// ───────────────── diff 用的 incoming 行构造（风险预检与告警共用） ─────────────────

// 角色：镜像 accept 写入的真实产物（2026-10-25 改口径）。文本字段用提取值
//（overwrite 分支会写入的值），图/音色/颜色/服装锁用主档现值（提取契约给不出
// 这些字段，写入时沿用主档，见 replaceEpisodeCharacters 的 overwrite 分支）。
// 旧口径「主设定优先」两侧都取主档值：已挂主档的角色字段级覆盖风险永远不出现在
// 报告里，而 accept 却按提取值整体覆盖主档——报告与写入两套口径打架。
// IP 命中时按 IP 库镜像（提取值不采信、最终行名是规范名）：否则报告显示
// 「改成 LLM 值」而实际写入的是 IP 值——幻影风险项会拦停整次三表提取。
function buildIncomingCharacters(projectId, characters) {
  return characters.map((c) => {
    const isStr = typeof c === 'string'
    const name = isStr ? String(c).trim() : String(c.name || '').trim()
    const refId = c?.projectCharacterId || c?.project_character_id
    const ip = findIpCharacterForName(name)
    const master = ip
      ? findMasterForIp(projectId, ip, { id: refId, name })
      : findProjectCharacter(projectId, { id: refId, name })
    const keep = master || {}
    if (ip) {
      const llm = isStr ? {} : c
      return {
        // 最终集级行名 = 主档名（IP 分支建档/纠偏都写规范名；按名/绑定找不到才新建）
        name: keep.name || ip.name,
        role: ip.role || '主角',
        description: ip.description || '',
        appearance: ip.appearance || '',
        image_url: ip.image_url || keep.image_url || '',
        audio_url: ip.audio_url || keep.audio_url || '',
        color: ip.color || keep.color || '#6b9bd1',
        name_en: keep.name_en || '',
        description_en: keep.description_en || '',
      }
    }
    const llm = isStr ? {} : c
    return {
      name,
      role: llm.role || '配角',
      description: llm.description || '',
      appearance: llm.appearance || keep.appearance || '',
      image_url: llm.image_url || llm.imageUrl || keep.image_url || '',
      audio_url: llm.audio_url || llm.audioUrl || keep.audio_url || '',
      color: llm.color || keep.color || '#6b9bd1',
      name_en: llm.nameEn || llm.name_en || '',
      description_en: llm.descriptionEn || llm.description_en || '',
    }
  })
}

function buildIncomingForDiff(table, oldMap, incoming) {
  return (incoming || []).map((item) => {
    const isStr = typeof item === 'string'
    const name = isStr ? item : (item.name || '')
    const old = oldMap.get(assetNameKey(name))
    if (table === 'props') {
      return {
        name,
        description: isStr ? '' : (item.description || ''),
        owner: old?.owner || (isStr ? '' : (item.owner || '')) || '',
        image_url: old?.image_url || '',
        name_en: old?.name_en || (isStr ? '' : (item.nameEn ?? item.name_en ?? '')) || '',
      }
    }
    return {
      title: name,
      summary: isStr ? '' : (item.description || ''),
      image_url: old?.image_url || '',
      prop_names: JSON.stringify(isStr ? [] : (item.props || item.propNames || [])),
      title_en: old?.title_en || '',
      summary_en: old?.summary_en || '',
      lighting_en: old?.lighting_en || '',
      location: old?.location ?? (isStr ? '' : (item.location ?? item.location_en ?? '')) ?? '',
      space_type: (isStr ? '' : (item.spaceType || item.space_type)) || old?.space_type || '',
      space_evidence: (isStr ? '' : (item.spaceEvidence || item.space_evidence)) || old?.space_evidence || '',
      spatial_context: (isStr ? '' : (item.spatialContext || item.spatial_context)) || old?.spatial_context || '',
    }
  })
}

// ───────────────── 核心：统一落库 ─────────────────

// 道具整表重建的唯一实现：提取（persistAssets）与资产页手工保存（episodes 路由）共用，
// 2026-10-25 前两处各写一份且已漂移（图片兜底一边有一边无、名字匹配口径不一）。
// isExtract=true：提取契约语义——图/英文/归属以库内旧值兜底（LLM 给不出的字段沿用现值）。
// isExtract=false：编辑保存语义——图/归属信任载荷；中文描述没变保留旧英文
//   （出片文本稳定，不调 LLM），中文变了按载荷/旧值取，由调用方 ensurePropsEnglish 重译。
// collectBound：提取侧传入 Map，记录「提取项→落库行」的显式对应（persistAssets 契约）。
// writeStates：是否把提取契约的 props[].states 写入 asset_states（出片 propStateDescEn
//   与描述闸门 collectPropStateFields 的数据源）。此前该链路只有读没有写——LLM 按契约
//   产出的状态被落库 silently 丢弃（2026-10-25 补链）。决策 keep 时须传 false：
//   「保留我的」= 库内行优先，LLM 状态文本不落；编辑保存路径恒 false（UI 无状态载荷）。
export function rebuildEpisodeProps(episodeId, props = [], { isExtract = false, collectBound = null, writeStates = false } = {}) {
  transaction(() => {
    const oldPropRowsAll = query('SELECT id, name, name_en, description_en, owner, description, image_url FROM props WHERE episode_id = ?', [episodeId])
    const oldByName = new Map(oldPropRowsAll.map((r) => [assetNameKey(r.name), r]))
    const oldById = new Map(oldPropRowsAll.map((r) => [Number(r.id), r]))
    const historyIdMap = new Map()
    const claimedHistOld = new Set()
    const imageHistoryOps = []
    const stateSnapshot = snapshotAssetStatesForNames('prop', [
      ...oldByName.keys(),
      ...props.map((p) => (typeof p === 'string' ? p : (p.name || ''))).filter(Boolean),
    ])
    execute('DELETE FROM props WHERE episode_id = ?', [episodeId])
    const oldToNewPropId = new Map()
    for (const p of props) {
      const isStr = typeof p === 'string'
      const name = isStr ? p : (p.name || '')
      if (!name) continue
      const old = oldByName.get(assetNameKey(name))
      const idPairOld = !isExtract && !isStr && p.id != null ? oldById.get(Number(p.id)) : null
      const description = isStr ? '' : (p.description !== undefined ? (p.description || '') : (idPairOld ? (idPairOld.description || '') : ''))
      const finalOwner = isStr ? (old?.owner || '') : (p.owner ?? old?.owner ?? '')
      // 手工编辑未提交图片键（imageUrl/image_url 均 undefined）时保留旧行参考图，不被缺省 '' 抹掉。
      const imgUrl = isExtract
        ? (isStr ? (old?.image_url || '') : (p.imageUrl || p.image_url || old?.image_url || ''))
        : (isStr ? '' : (p.imageUrl !== undefined || p.image_url !== undefined
          ? (p.imageUrl || p.image_url || '')
          : String(idPairOld?.image_url || old?.image_url || '')))
      let finalNameEn = ''
      let finalDescriptionEn = ''
      if (isExtract) {
        // 中英同步不变式（2026-10-25 补）：旧英文只在中文未变时保留，与下方编辑保存路径同一口径。
        // 旧实现「旧英文无条件优先」→ 重提取改写中文后英文永久停在上一版
        // （实测：竹子中文已扩写 60-80cm/竖条纹/牙印毛边，英文还是旧短版），出片读英文描述与实物不符。
        // 中文变了取本轮新英文，缺则留空，由本函数调用方的 ensurePropsEnglish 按新中文重译。
        const zhUnchanged = Boolean(old) && (old.description || '') === description
        finalNameEn = (zhUnchanged ? (old.name_en || '') : (isStr ? '' : (p.nameEn ?? p.name_en))) || ''
        finalDescriptionEn = (zhUnchanged ? (old.description_en || '') : (isStr ? '' : (p.descriptionEn ?? p.description_en))) || ''
      } else {
        // 编辑保存只维护中文：中文没变保留旧英文（出片文本稳定）；变了/新建清空英文，
        // 由调用方 ensurePropsEnglish 按新中文重译。旧实现变了也保留旧英文——
        // ensure 只补空不重译，出片英文会与新中文不符（2026-10-25 对齐注释承诺的语义）。
        const zhUnchanged = old && (old.description || '') === description
        finalNameEn = zhUnchanged ? (old.name_en || '') : ''
        finalDescriptionEn = zhUnchanged ? (old.description_en || '') : ''
      }
      const ins = execute(
        'INSERT INTO props (episode_id, name, description, owner, image_url, name_en, description_en) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [episodeId, name, description, finalOwner, imgUrl, finalNameEn, finalDescriptionEn]
      )
      // 手工编辑（!isExtract）前端原地改名会保留真实库行 id（新建行用 makeLocalId 不会撞旧自增 id）：
      // id 配对优先于名字配对——否则链式/互换改名（A→B、B→C）按新名查 oldByName 会拿到另一个道具的旧行，
      // 把它的图片历史与旧→新 id 映射错挂到本行名下（同名字段继承口径仍用上方 old，不变）。idPairOld 已在上方声明。
      const mapOld = idPairOld || old
      if (mapOld?.id != null) oldToNewPropId.set(Number(mapOld.id), Number(ins.lastInsertRowid))
      // 图片历史重挂：优先按提交的旧行 id 配对，再退回同名配对；仅用于 asset_image_history 重挂。
      const histOld = idPairOld || old || (!isStr && p.id != null ? oldById.get(Number(p.id)) : null)
      if (histOld?.id != null) {
        const histOldId = Number(histOld.id)
        if (!claimedHistOld.has(histOldId)) {
          claimedHistOld.add(histOldId)
          historyIdMap.set(histOldId, Number(ins.lastInsertRowid))
        }
      }
      // 换图进版本带（素材库换封面等保存路径会改 image_url）：旧图与新图差异在事务末尾统一补历史行
      const prevHistImg = String(histOld?.image_url || '').split('?')[0]
      const nextHistImg = String(imgUrl || '').split('?')[0]
      if (histOld?.id != null && prevHistImg && prevHistImg !== nextHistImg) {
        imageHistoryOps.push({
          newId: Number(ins.lastInsertRowid),
          prevImg: prevHistImg,
          prevDesc: String(histOld.description || ''),
          nextImg: nextHistImg,
          nextDesc: String(description || ''),
        })
      }
      collectBound?.set(assetNameKey(name), {
        id: ins.lastInsertRowid, name, description,
        owner: finalOwner, image_url: imgUrl, name_en: finalNameEn, description_en: finalDescriptionEn,
      })
    }
    // 道具整表重建后自增 id 全变：镜头 prop_ids_json 必须按旧→新 id 重挂（已删除/改名道具置 null，
    // 由随后的改名传播/保存路径补算），否则全库镜头的 ID 绑定副本全部悬空。
    if (oldPropRowsAll.length) {
      const oldIdSet = new Set(oldPropRowsAll.map((r) => Number(r.id)))
      for (const row of query(
        `SELECT s.id, s.prop_ids_json FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
          WHERE ss.episode_id = ? AND COALESCE(s.prop_ids_json, '') NOT IN ('', '[]')`, [episodeId]
      )) {
        let ids = null
        try { const v = JSON.parse(row.prop_ids_json); if (Array.isArray(v)) ids = v } catch { ids = null }
        if (!ids) continue
        let changed = false
        const next = ids.map((id) => {
          if (id == null) return id
          const n = Number(id)
          if (!oldIdSet.has(n)) return id
          const mapped = oldToNewPropId.has(n) ? oldToNewPropId.get(n) : null
          if (mapped !== id) changed = true
          return mapped
        })
        if (changed) execute('UPDATE shots SET prop_ids_json = ? WHERE id = ?', [JSON.stringify(next), row.id])
      }
    }
    // 道具整表重建换 id 后图片历史失联：按旧→新行 id 重挂（已删除道具的行保持原样，清理脚本兜底）。
    let historyRowsChanged = 0
    for (const [oldId, newId] of historyIdMap.entries()) {
      if (oldId === newId) continue
      const r = execute("UPDATE asset_image_history SET asset_id = ? WHERE asset_type = 'prop' AND asset_id = ?", [newId, oldId])
      historyRowsChanged += Number(r?.changes || 0)
    }
    if (historyRowsChanged) console.log(`[assetPipeline] 道具整表重建后图片历史已重挂：${historyRowsChanged} 行（episode=${episodeId}）`)
    // 道具换图进版本带（同 /asset-image 口径）：旧图未入过历史先补 initial，新图补一行；
    // 否则手动换图后旧图无版本可回、新图也不在当前版本带（GET history 的 is_current 无对应行）。
    const normHistUrl = (u) => String(u || '').split('?')[0]
    for (const op of imageHistoryOps) {
      const histRows = query('SELECT image_url FROM asset_image_history WHERE asset_type = ? AND asset_id = ?', ['prop', op.newId])
      if (op.prevImg && !histRows.some((h) => normHistUrl(h.image_url) === op.prevImg)) {
        execute('INSERT INTO asset_image_history (asset_type, asset_id, image_url, description, source, instruction) VALUES (?, ?, ?, ?, ?, ?)',
          ['prop', op.newId, op.prevImg, op.prevDesc, 'initial', '历史版本'])
      }
      if (op.nextImg && !histRows.some((h) => normHistUrl(h.image_url) === op.nextImg)) {
        execute('INSERT INTO asset_image_history (asset_type, asset_id, image_url, description, source, instruction) VALUES (?, ?, ?, ?, ?, ?)',
          ['prop', op.newId, op.nextImg, op.nextDesc, 'upload', '替换封面'])
      }
    }
    restoreAssetStates(stateSnapshot)

    // 道具状态入库（upsert 文本字段）：image_url 不在更新列——用户出的状态版图不随重提取
    // 丢失；未出现在本次提取的旧状态行不删（保守：删行可能丢状态图）。所有文本字段与
    // 生效区间同纪律：新值非空才覆盖，空 = 本次没给（如 LLM 漏产出/英文判脏落空），
    // 保留库内旧值——否则一次漏产出就把已落库的好英文清空，出片状态注入被打灭。
    // is_default 只认 intact（契约首项固定 intact）：LLM 违约把别的状态排第一位时
    // 不得标记默认，且写入 intact 默认态时清掉同道具其它行的默认标记，保证唯一。
    if (isExtract && writeStates && config.assetState?.enabled) {
      for (const p of props) {
        if (typeof p === 'string' || !Array.isArray(p.states) || !p.states.length) continue
        const name = String(p.name || '').trim()
        if (!name) continue
        p.states.forEach((st, i) => {
          const key = String(st?.stateKey ?? st?.state_key ?? '').trim() || (i === 0 ? 'intact' : '')
          if (!key) return
          const rawEn = String(st?.descriptionEn ?? st?.description_en ?? '').trim()
          const descEn = rawEn && !CJK_DIRTY_RE.test(rawEn) ? rawEn : ''
          const isDefault = key === 'intact' ? 1 : 0
          execute(
            `INSERT INTO asset_states (asset_type, asset_key, state_key, label_zh, description, description_en, image_url, is_default, source, effective_from, effective_to)
             VALUES ('prop', ?, ?, ?, ?, ?, '', ?, 'extract', ?, ?)
             ON CONFLICT(asset_type, asset_key, state_key) DO UPDATE SET
               label_zh = CASE WHEN excluded.label_zh != '' THEN excluded.label_zh ELSE asset_states.label_zh END,
               description = CASE WHEN excluded.description != '' THEN excluded.description ELSE asset_states.description END,
               description_en = CASE WHEN excluded.description_en != '' THEN excluded.description_en ELSE asset_states.description_en END,
               is_default = excluded.is_default,
               source = 'extract',
               effective_from = CASE WHEN excluded.effective_from != '' THEN excluded.effective_from ELSE asset_states.effective_from END,
               effective_to = CASE WHEN excluded.effective_to != '' THEN excluded.effective_to ELSE asset_states.effective_to END`,
            [
              name, key,
              String(st?.labelZh ?? st?.label_zh ?? '').trim(),
              String(st?.description ?? '').trim(),
              descEn,
              isDefault,
              String(st?.effectiveFrom ?? st?.effective_from ?? '').trim(),
              String(st?.effectiveTo ?? st?.effective_to ?? '').trim(),
            ]
          )
          if (isDefault) {
            execute(
              "UPDATE asset_states SET is_default = 0 WHERE asset_type = 'prop' AND asset_key = ? AND state_key != 'intact' AND is_default != 0",
              [name]
            )
          }
        })
      }
    }
  })
}

// 资产名归一化键：实现已收敛到 shared.js（diff/keep/绑定/孤儿图/主档查找统一口径）。
// 此处 re-export 维持既有导入路径（generate-script.js 等从本模块取）。
export { assetNameKey }

// options:
//   guard          独立提取路径=true：先三表风险预检，有风险且未拍板则整体不写，返回 { risk, reports }
//   decision       '' | 'keep'（保留现有字段/补回被删项） | 'accept'（按提取结果覆盖）
//   mergeStrategy  角色与主设定合并策略：'preserve'（默认，只补空） | 'overwrite'（提取值覆盖主设定）
//   trigger        快照/告警前缀（独立提取 'extract-assets'，全流程 'pipeline'）
//   recordAlerts   不拦截但留证覆盖风险（全流程=true）
// 成功返回 { risk: false, saved, staleAssets, scriptFp, bound, orphanImages }
//   bound          { characters/props/scenes: Map<assetNameKey, 最终行> }：提取项与落库行的
//                  显式对应（批4）：correspondence 在写入时刻即已知，消灭下游按名二次回填的失配静默丢图
//   orphanImages   旧行有图但未被本次提取继承的条目（典型=角色改名后旧图悬在旧名上），
//                  由调用方告警提示人工迁移，不再静默
export async function persistAssets(episodeId, assets, options = {}) {
  const {
    guard = false,
    decision = '',
    mergeStrategy = 'preserve',
    trigger = 'extract-assets',
    recordAlerts = false,
  } = options

  const episode = queryOne('SELECT id, project_id, script_content, assets_script_fp FROM episodes WHERE id = ?', [episodeId])
  if (!episode) throw new Error(`集不存在：${episodeId}`)
  const projectId = episode.project_id

  const norm = alignAssetsWithProjectMasters(projectId, episodeId, normalizeExtractedAssets(assets))
  const { characters, props, scenes } = norm

  const wantsKeep = decision === 'keep'
  const wantsAccept = decision === 'accept'

  // 旧行快照（stale 判定、字段保留、diff 留证共用）
  const oldCharRows = query('SELECT * FROM characters WHERE episode_id = ? ORDER BY id', [episodeId])
  const oldPropRows = query('SELECT * FROM props WHERE episode_id = ? ORDER BY id', [episodeId])
  const oldSceneRows = query('SELECT * FROM scenes WHERE episode_id = ? ORDER BY scene_number', [episodeId])
  const oldCharByName = new Map(oldCharRows.map((r) => [assetNameKey(r.name), r]))
  const oldPropByName = new Map(oldPropRows.map((r) => [assetNameKey(r.name), r]))
  const oldSceneByTitle = new Map(oldSceneRows.map((r) => [assetNameKey(r.title), r]))

  // ── 风险预检：guard 模式且未拍板时，三表任一有风险 → 整体不写库 ──
  if (guard && !wantsKeep && !wantsAccept) {
    const reports = {}
    if (characters.length) {
      const oldEffective = mergeMasterIntoEpisodeCharacters(oldCharRows)
      const report = computeExtractDiff({ table: 'characters', oldRows: oldEffective, incoming: buildIncomingCharacters(projectId, characters) })
      if (report.hasRisk) reports.characters = report
    }
    if (props.length) {
      const report = computeExtractDiff({ table: 'props', oldRows: oldPropRows, incoming: buildIncomingForDiff('props', oldPropByName, props) })
      if (report.hasRisk) reports.props = report
    }
    if (scenes.length) {
      const report = computeExtractDiff({ table: 'scenes', oldRows: oldSceneRows, incoming: buildIncomingForDiff('scenes', oldSceneByTitle, scenes) })
      if (report.hasRisk) reports.scenes = report
    }
    if (Object.keys(reports).length) return { risk: true, reports }
  }

  const effectiveCharacters = wantsKeep ? applyKeepForCharacters(characters, oldCharRows) : characters
  const effectiveProps = wantsKeep ? applyKeepForProps(props, oldPropRows) : props
  const effectiveScenes = wantsKeep ? applyKeepForScenes(scenes, oldSceneRows) : scenes

  const staleAssets = []
  // 批4：提取项→落库行的显式绑定（写入时刻捕获）+ 旧图孤儿检测（改名丢图的可见化）
  const bound = { characters: new Map(), props: new Map(), scenes: new Map() }
  const orphanImages = []
  // 提取重建删掉的资产/失效锚点文件回收候选（全部落库完成后按引用过滤真删）
  const removedFileCandidates = []

  // ── 角色：走 characterLibrary 的主设定联动写入（含其内部快照） ──
  if (effectiveCharacters.length) {
    if (recordAlerts) recordPipelineDiff(trigger, episodeId, 'characters', oldCharByName, effectiveCharacters, '一键全流程')
    const charWrite = replaceEpisodeCharacters(episodeId, projectId, effectiveCharacters, {
      source: 'extract', mergeStrategy,
    })
    if (charWrite?.staleFiles?.length) removedFileCandidates.push(...charWrite.staleFiles)
    // 落库闸门纠正了 IP 角色外观：事务外按正确中文补齐英文外观（出片消费英文）
    await ensureCharactersEnglish(projectId, charWrite?.pendingEnglish || [])
    for (const r of query('SELECT name, description, image_url FROM characters WHERE episode_id = ? ORDER BY id', [episodeId])) {
      const old = oldCharByName.get(assetNameKey(r.name))
      if (old?.image_url && (old.description || '') !== (r.description || '')) {
        staleAssets.push({ type: 'character', name: r.name })
      }
    }
  }

  // ── 道具：整表重建，旧行的图/英文/归属保留 ──
  if (effectiveProps.length) {
    // 资产描述可见性否定闸门：提取写入只告警（本处在事务里，抛错会整批回滚）。
    // stateEn 一并查——出片注入的是 propStateDescEn() 拆分后的 descEn + stateEn，只查原始描述会漏。
    const propGuardItems = effectiveProps.map((p) => {
      const isStr = typeof p === 'string'
      const name = isStr ? p : (p.name || '')
      return {
        name,
        fields: [
          { label: 'description', value: isStr ? '' : (p.description || ''), lang: 'zh' },
          { label: 'description_en', value: isStr ? '' : (p.descriptionEn ?? p.description_en ?? ''), lang: 'en' },
          ...collectPropStateFields(name),
        ],
      }
    })
    const propGuard = guardAssetBatch({
      kind: 'prop',
      episodeId,
      mode: 'pipeline',
      items: propGuardItems,
    })
    if (recordAlerts) recordPipelineDiff(trigger, episodeId, 'props', oldPropByName, effectiveProps, '一键全流程')
    snapshotBeforeExtract({ episodeId, trigger: `${trigger}-props`, tables: ['props'] })
    // writeStates=!wantsKeep：拍板「保留我的」时库内状态行优先（快照回放已保），LLM 状态文本不落
    rebuildEpisodeProps(episodeId, effectiveProps, { isExtract: true, collectBound: bound.props, writeStates: !wantsKeep })
    // 提取重建删掉的道具：历史行与文件回收（同资产页删道具口径）。存活/同名道具的历史已在
    // rebuildEpisodeProps 内重挂到新 id，仍留在旧道具 id 下的历史行只属于本次不再存在的道具。
    if (oldPropRows.length) {
      const oldPropIds = oldPropRows.map((r) => Number(r.id))
      const ph = oldPropIds.map(() => '?').join(',')
      for (const r of oldPropRows) if (r.image_url) removedFileCandidates.push(r.image_url)
      for (const h of query(`SELECT image_url AS u FROM asset_image_history WHERE asset_type = 'prop' AND asset_id IN (${ph})`, oldPropIds)) {
        if (h.u) removedFileCandidates.push(h.u)
      }
      execute(`DELETE FROM asset_image_history WHERE asset_type = 'prop' AND asset_id IN (${ph})`, oldPropIds)
    }
    for (const r of query('SELECT name, description, image_url FROM props WHERE episode_id = ? ORDER BY id', [episodeId])) {
      const old = oldPropByName.get(assetNameKey(r.name))
      if (old?.image_url && (old.description || '') !== (r.description || '')) {
        staleAssets.push({ type: 'prop', name: r.name })
      }
    }
    // 事务外按新中文补齐被不变式清空的英文（同角色侧 ensureCharactersEnglish 的位置纪律）
    await ensurePropsEnglish(episodeId)
    // 落库与英文补齐完成后，撤掉本批已改干净道具的旧描述否定告警
    resolveClearedAssetDescAlerts({ items: propGuardItems, issues: propGuard.issues, episodeId })
  }

  // ── 场景：整表重建，旧行的图/英文/光效/空间类型保留，图未换则保留出图快照 ──
  if (effectiveScenes.length) {
    // 资产描述可见性否定闸门：场景字段是 summary / summary_en。「无人物/空镜」属存在性否定
    // （空镜规范合法表述），闸门已豁免。
    const sceneGuardItems = effectiveScenes.map((s, i) => {
      const isStr = typeof s === 'string'
      return {
        name: isStr ? s : (s.name || `场景${i + 1}`),
        fields: [
          { label: 'summary', value: isStr ? '' : (s.description || ''), lang: 'zh' },
          { label: 'summary_en', value: isStr ? '' : (s.summaryEn ?? s.summary_en ?? ''), lang: 'en' },
        ],
      }
    })
    const sceneGuard = guardAssetBatch({
      kind: 'scene',
      episodeId,
      mode: 'pipeline',
      items: sceneGuardItems,
    })
    if (recordAlerts) recordPipelineDiff(trigger, episodeId, 'scenes', oldSceneByTitle, effectiveScenes, '一键全流程')
    snapshotBeforeExtract({ episodeId, trigger: `${trigger}-scenes`, tables: ['scenes'] })
    const oldSceneIdSnapshot = query('SELECT id, title, scene_number, summary, spatial_context, space_type, space_evidence FROM scenes WHERE episode_id = ?', [episodeId])
    transaction(() => {
      const oldByTitle = new Map(
        query('SELECT * FROM scenes WHERE episode_id = ? ORDER BY scene_number', [episodeId]).map((r) => [assetNameKey(r.title), r])
      )
      const stateSnapshot = snapshotAssetStatesForNames('scene', [
        ...oldByTitle.keys(),
        ...effectiveScenes.map((s, i) => (typeof s === 'string' ? s : (s.name || `场景${i + 1}`))),
      ])
      execute('DELETE FROM scenes WHERE episode_id = ?', [episodeId])
      let sceneNum = 0
      for (const s of effectiveScenes) {
        sceneNum++
        const isStr = typeof s === 'string'
        const name = isStr ? s : (s.name || `场景${sceneNum}`)
        const description = isStr ? '' : (s.description || '')
        const rawProps = isStr ? [] : (s.props || s.propNames || [])
        const propNames = rawProps.map(String).filter(Boolean)
        const old = oldByTitle.get(assetNameKey(name))
        const imgUrl = isStr ? (old?.image_url || '') : (s.image_url || s.imageUrl || old?.image_url || '')
        const llmLighting = isStr ? '' : String(s.lightingEn || '').trim()
        const llmLightingEn = llmLighting && !CJK_DIRTY_RE.test(llmLighting) ? llmLighting : ''
        // lighting_en 已退出提取契约：重提取以 LLM 新值为准（通常为空），不再保留旧值——
        // 旧值若为提取期错例会被永久固化（详见 extractGuard 的字段保护说明）
        const finalLightingEn = llmLightingEn || ''
        const finalLocation = old?.location ?? (isStr ? '' : (s.location ?? s.location_en ?? '')) ?? ''
        // 中英同步不变式（2026-10-25）：旧英文只在中文未变时保留。旧实现「old?.title_en || 新值」
        // 让重提取永远带回上一版英文——实测 242 中文改成「两米高玻璃幕墙/混凝土基座」，
        // 英文仍是上一版的 "chest-height fence ... metal base"。中文变了取本轮新英文，
        // 缺则留空，由函数末尾的 ensureScenesEnglish 按新中文重译。
        const zhTitleUnchanged = Boolean(old) && (old.title || '') === name
        const zhSummaryUnchanged = Boolean(old) && (old.summary || '') === description
        const finalTitleEn = (zhTitleUnchanged ? (old.title_en || '') : (isStr ? '' : (s.titleEn || s.title_en))) || ''
        const finalSummaryEn = (zhSummaryUnchanged ? (old.summary_en || '') : (isStr ? '' : (s.summaryEn || s.summary_en))) || ''
        const finalSpaceType = (isStr ? '' : (s.spaceType || s.space_type)) || old?.space_type || ''
        const finalSpaceEvidence = (isStr ? '' : (s.spaceEvidence || s.space_evidence)) || old?.space_evidence || ''
        // 空气介质层（Skill asset-spatial-ledger §四C）：留空=模型自由发挥，默认「清洁空气，无介质」
        const finalAirMedium = (isStr ? '' : String(s.airMedium || s.air_medium || '').trim()) || old?.air_medium || ''
        // 空气介质英文版（出片消费，2026-10-24）：必须纯英文，含 CJK 一律丢空——
        // 出片提示词走英文通道（官方 ref-en 要求六 section 全英文），中文残留会被模型当台词误读。
        // 与 lighting_en 同纪律（见上方 :499-503）；旧值兜底保证重提取不丢已产出的英文。
        const llmAirMediumEn = isStr ? '' : String(s.airMediumEn || s.air_medium_en || '').trim()
        const finalAirMediumEn = (llmAirMediumEn && !CJK_DIRTY_RE.test(llmAirMediumEn) ? llmAirMediumEn : '') || old?.air_medium_en || ''
        // 时段（防跨镜光线漂移）：从剧本时间描写提取，旧值兜底
        const finalTimeOfDay = (isStr ? '' : String(s.timeOfDay || s.time_of_day || '').trim()) || old?.time_of_day || ''
        // 时段英文版（出片消费）：同上，纯英文校验 + 旧值兜底
        const llmTimeOfDayEn = isStr ? '' : String(s.timeOfDayEn || s.time_of_day_en || '').trim()
        const finalTimeOfDayEn = (llmTimeOfDayEn && !CJK_DIRTY_RE.test(llmTimeOfDayEn) ? llmTimeOfDayEn : '') || old?.time_of_day_en || ''
        // 同空间关联：LLM 按契约为 camelCase 三字段（spatialGroup/spatialRole/sharedLandmarks），
        // 在此组装成 {group, role, landmarks} JSON 落库；sceneAnchors 读该 JSON 做"采用+补全"。
        // 兼容直接传入 JSON 字符串（spatialContext/spatial_context）的情况；本次无产出时保留旧值。
        // 坐标系扩展（Skill §四A）：coordinateSystem 子对象（方位基/垂直层级/入口/固定物/禁入区），复杂场景填，简单场景留空
        let finalSpatialContext = (isStr ? '' : (s.spatialContext || s.spatial_context)) || ''
        if (!finalSpatialContext && !isStr) {
          const g = String(s.spatialGroup || '').trim()
          const r = String(s.spatialRole || '').trim()
          const lm = Array.isArray(s.sharedLandmarks) ? s.sharedLandmarks.map((x) => String(x || '').trim()).filter(Boolean) : []
          const cs = s.coordinateSystem || s.coordinate_system || null
          const sa = Array.isArray(s.subAreas) ? s.subAreas.map((x) => String(x || '').trim()).filter(Boolean)
            : (Array.isArray(s.sub_areas) ? s.sub_areas.map((x) => String(x || '').trim()).filter(Boolean) : [])
          if (g || r || lm.length || cs || sa.length) finalSpatialContext = JSON.stringify({ group: g, role: r, landmarks: lm, ...(cs ? { coordinate_system: cs } : {}), ...(sa.length ? { sub_areas: sa } : {}) })
        }
        if (!finalSpatialContext) finalSpatialContext = old?.spatial_context || ''
        // 「独立空间」组名规范化（无条件不变式）：提取契约让 LLM 给所有独立空间写固定字面量
        // 「独立空间」——一集多个不相干独立场景会被同名并成一组、被迫共享参考图。
        // 落库时改成场景名（集内唯一，normalizeSceneGrouping 兜底同约定）；场景名缺失则丢空组名。
        if (finalSpatialContext) {
          try {
            const obj = JSON.parse(finalSpatialContext)
            if (obj && typeof obj === 'object' && String(obj.group || '').trim() === '独立空间') {
              obj.group = String(name || '').trim()
              finalSpatialContext = JSON.stringify(obj)
            }
          } catch { /* 非法 JSON 走原样落库，由 parseSpatialContext 兜底 */ }
        }
        // 出图快照属于旧图：图没换才保留 gen_context，换了（或新场景）清空
        const imgChanged = String(imgUrl || '').split('?')[0] !== String(old?.image_url || '').split('?')[0]
        const genContext = imgChanged ? '' : (old?.gen_context || '')
        const ins = execute(
          'INSERT INTO scenes (episode_id, scene_number, title, summary, image_url, prop_names, title_en, summary_en, lighting_en, location, space_type, space_evidence, spatial_context, gen_context, air_medium, time_of_day, air_medium_en, time_of_day_en) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [episodeId, sceneNum, name, description, imgUrl, JSON.stringify(propNames), finalTitleEn, finalSummaryEn, finalLightingEn, finalLocation, finalSpaceType, finalSpaceEvidence, finalSpatialContext, genContext, finalAirMedium, finalTimeOfDay, finalAirMediumEn, finalTimeOfDayEn]
        )
        bound.scenes.set(assetNameKey(name), {
          id: ins.lastInsertRowid, title: name, summary: description, image_url: imgUrl,
          title_en: finalTitleEn, summary_en: finalSummaryEn, lighting_en: finalLightingEn,
          space_type: finalSpaceType, space_evidence: finalSpaceEvidence, air_medium: finalAirMedium, time_of_day: finalTimeOfDay,
          air_medium_en: finalAirMediumEn, time_of_day_en: finalTimeOfDayEn,
        })
      }
      restoreAssetStates(stateSnapshot)
    })
    remapSceneReferencesAfterRebuild(episodeId, oldSceneIdSnapshot)
    // 提取重建删掉的场景与失效锚点：历史行与文件回收（同资产页删场景口径）。
    // 存活的同名/同场次场景历史已在 remapSceneReferencesAfterRebuild 内重挂到新 id；
    // 仍留在旧场景 id 上的历史行只属于本次不再存在的场景。
    const liveSceneIdSet = new Set(query('SELECT id FROM scenes WHERE episode_id = ?', [episodeId]).map((r) => Number(r.id)))
    const deletedSceneIds = oldSceneRows.map((r) => Number(r.id)).filter((id) => !liveSceneIdSet.has(id))
    if (deletedSceneIds.length) {
      const ph = deletedSceneIds.map(() => '?').join(',')
      for (const r of oldSceneRows) if (deletedSceneIds.includes(Number(r.id)) && r.image_url) removedFileCandidates.push(r.image_url)
      for (const h of query(`SELECT image_url AS u FROM asset_image_history WHERE asset_type = 'scene' AND asset_id IN (${ph})`, deletedSceneIds)) {
        if (h.u) removedFileCandidates.push(h.u)
      }
      execute(`DELETE FROM asset_image_history WHERE asset_type = 'scene' AND asset_id IN (${ph})`, deletedSceneIds)
    }
    // cleanupOrphanedSceneRefs 会删除挂到已删场景的 spatial/scene 锚点：先把它们的图并入回收候选
    for (const row of query(
      `SELECT image_url FROM scene_anchors WHERE episode_id = ? AND anchor_type IN ('spatial', 'scene')
         AND scene_id NOT IN (SELECT id FROM scenes WHERE episode_id = ?)`,
      [episodeId, episodeId]
    )) {
      if (row.image_url) removedFileCandidates.push(row.image_url)
    }
    cleanupOrphanedSceneRefs(episodeId)
    // 事务外按新中文补齐被不变式清空的英文（同角色/道具纪律）
    await ensureScenesEnglish(episodeId)
    // 落库与英文补齐完成后，撤掉本批已改干净场景的旧描述否定告警
    resolveClearedAssetDescAlerts({ items: sceneGuardItems, issues: sceneGuard.issues, episodeId })
    for (const r of query('SELECT title, summary, image_url FROM scenes WHERE episode_id = ? ORDER BY scene_number', [episodeId])) {
      const old = oldSceneByTitle.get(assetNameKey(r.title))
      if (old?.image_url && (old.summary || '') !== (r.summary || '')) {
        staleAssets.push({ type: 'scene', name: r.title })
      }
    }
  }

  // ── 指纹回写：按类别判定「是否已随本版剧本同步」（2026-10-25 门控修复）──
  // 旧实现无条件回写：某类本版产出为空（LLM 漏返回该类）而库内仍有旧行时，
  // 该类被跳过重建却随整体标「新鲜」，assertNotStale 从此放行——漏提的类别
  // 永无补提机会且零告警。现口径：三类均「非空产出，或空产出且库内本就为空」
  // 才回写指纹；存在可疑类别时保留旧指纹（过期守卫继续生效）并回报调用方告警。
  // 合法空类（如纯对话戏无道具）的出路：先在设定页清空该类，再提取即满足「库内为空」。
  const fpHeldCategories = []
  if (!effectiveCharacters.length && oldCharRows.length) fpHeldCategories.push('character')
  if (!effectiveProps.length && oldPropRows.length) fpHeldCategories.push('prop')
  if (!effectiveScenes.length && oldSceneRows.length) fpHeldCategories.push('scene')
  let scriptFp = scriptHash(episode.script_content || '')
  if (fpHeldCategories.length) {
    scriptFp = String(episode.assets_script_fp || '')
  } else {
    execute('UPDATE episodes SET assets_script_fp = ? WHERE id = ?', [scriptFp, episodeId])
  }

  const saved = {
    characters: mergeMasterIntoEpisodeCharacters(
      query('SELECT * FROM characters WHERE episode_id = ? ORDER BY id', [episodeId])
    ),
    props: query('SELECT * FROM props WHERE episode_id = ? ORDER BY id', [episodeId]),
    scenes: query('SELECT * FROM scenes WHERE episode_id = ? ORDER BY scene_number', [episodeId]),
  }

  // 批4：角色绑定（角色行经 characterLibrary 联动写入，此处按归一化名后置对应）+
  // 孤儿图检测：旧行有图、但归一化名未出现在本次提取集合 → 图悬在旧名上（改名场景），
  // 交由调用方告警提示人工迁移——历史上这一步静默发生，是「改名丢图」事故的根源。
  for (const c of effectiveCharacters) {
    const name = typeof c === 'string' ? c : (c.name || '')
    if (!name) continue
    const key = assetNameKey(name)
    const row = saved.characters.find((r) => assetNameKey(r.name) === key)
    if (row) bound.characters.set(key, row)
  }
  const consumedCharKeys = new Set((effectiveCharacters || []).map((c) => assetNameKey(typeof c === 'string' ? c : (c.name || ''))))
  const consumedPropKeys = new Set((effectiveProps || []).map((p) => assetNameKey(typeof p === 'string' ? p : (p.name || ''))))
  const consumedSceneKeys = new Set((effectiveScenes || []).map((s) => assetNameKey(typeof s === 'string' ? s : (s.name || ''))))
  for (const old of oldCharRows) {
    if (String(old.image_url || '').trim() && !consumedCharKeys.has(assetNameKey(old.name))) {
      orphanImages.push({ type: 'character', extractedName: '', oldName: old.name, imageUrl: old.image_url })
    }
  }
  for (const old of oldPropRows) {
    if (String(old.image_url || '').trim() && !consumedPropKeys.has(assetNameKey(old.name))) {
      orphanImages.push({ type: 'prop', extractedName: '', oldName: old.name, imageUrl: old.image_url })
    }
  }
  for (const old of oldSceneRows) {
    if (String(old.image_url || '').trim() && !consumedSceneKeys.has(assetNameKey(old.title))) {
      orphanImages.push({ type: 'scene', extractedName: '', oldName: old.title, imageUrl: old.image_url })
    }
  }

  // 提取重建删除资产后的文件回收（全部落库完成后做引用过滤：仍被其它记录引用的共享文件不动）
  try {
    if (removedFileCandidates.length) removeLocalUploads(filterUnreferencedUploadUrls(removedFileCandidates), uploadsDir)
  } catch (e) {
    console.warn('[assetPipeline] 提取重建删除资产的文件回收失败（不影响已落库结果）:', e.message)
  }

  return { risk: false, saved, staleAssets, scriptFp, bound, orphanImages, fpHeldCategories }
}
