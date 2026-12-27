// L3③（2026-10-10）资产 ID 契约：名字数组 → 稳定 ID 数组（位置对齐，未匹配位 null）。
// 角色 = project_character_id（主档身份，与 compileShot pushRef assetId 同口径）；
// 场景 = scenes.id（同集同名多行优先本镜所属场次）；道具 = props.id（resolvePropName 模糊匹配）。
// 保存路径与存量回填共用同一套映射口径，杜绝两份实现日后漂移。
import { query, execute } from '../db.js'
import { recordAlert } from './alerts.js'
import { mergeMasterIntoEpisodeCharacters } from '../characterLibrary.js'
import { resolvePropName } from './propNameMatch.js'

const toNames = (v) => (Array.isArray(v) ? v.map(String) : [])

// 返回 { charIds, sceneIds, propIds }：与传入名字数组等长，未匹配位为 null（如实记录，不猜）。
export function resolveShotAssetIds(episodeId, { characters = [], sceneAssets = [], propAssets = [] } = {}, sceneNumber = null) {
  const chars = mergeMasterIntoEpisodeCharacters(
    query('SELECT id, project_character_id, name FROM characters WHERE episode_id = ?', [episodeId])
  )
  const sceneRows = query('SELECT id, scene_number, title FROM scenes WHERE episode_id = ?', [episodeId])
  const propRows = query('SELECT id, name FROM props WHERE episode_id = ?', [episodeId])
  const propNames = propRows.map((r) => r.name)

  const charIds = toNames(characters).map((n) => {
    const c = chars.find((x) => x.name === n)
    return c ? (c.projectCharacterId ?? c.project_character_id ?? null) : null
  })
  const sceneIds = toNames(sceneAssets).map((n) => {
    const sameTitle = sceneRows.filter((x) => x.title === n)
    const s = sameTitle.find((x) => sceneNumber != null && Number(x.scene_number) === Number(sceneNumber)) || sameTitle[0] || null
    return s ? s.id : null
  })
  const propIds = toNames(propAssets).map((n) => {
    const matched = resolvePropName(n, propNames)
    const p = matched ? propRows.find((x) => x.name === matched) : null
    return p ? p.id : null
  })
  return { charIds, sceneIds, propIds }
}

// ID 数组解析（shots.*_ids_json 列）：与 parseNames 同容错，元素为 number 或 null。
export function parseIdArr(v) {
  try {
    const a = JSON.parse(String(v || '[]'))
    return Array.isArray(a) ? a.map((x) => (x == null || x === '' ? null : Number(x))) : []
  } catch {
    return []
  }
}

// 镜级道具状态触发（2026-10-25 补链）：分镜契约的 shot.propStates（{"道具名": "状态key"}）
// → shots.asset_states_json（{"prop": {"道具名": "state_key"}}，compileShot.propStateDescEn
// 的消费格式）。校验口径：道具名按 resolvePropName 对到本集道具表；state_key 必须在该道具
// 的 asset_states 行里真实存在（大小写不敏感，落库规范化为库内原键）。
// 2026-12-27 状态机修正：显式声明默认态（如 intact / __default__）必须保留！旧版把 intact 直接过滤丢弃，
// 导致道具从「非默认开启态」切回「默认闭合态」时无法显式合回（Opened 会一直滞留）。
// __default__ 解析为该道具 is_default=1 的真实 state_key；显式 {} 仍返回 json:''（清空状态标注）。
// 返回 { json, dropped }：dropped 为未匹配项（调用方告警，不静默）。
export function resolveShotPropStates(episodeId, raw) {
  const dropped = []
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { json: '', dropped }
  const entries = Object.entries(raw)
    .map(([n, k]) => {
      // 值兼容字符串与 {state: 'key'} 对象两种形态（resolveState 消费端本就双态支持）
      const key = (k && typeof k === 'object' && !Array.isArray(k)) ? k.state : k
      return [String(n || '').trim(), String(key ?? '').trim()]
    })
    .filter(([n, k]) => Boolean(n && k))
  if (!entries.length) return { json: '', dropped }
  const propNames = query('SELECT name FROM props WHERE episode_id = ?', [episodeId]).map((r) => r.name)
  const out = {}
  for (const [name, key] of entries) {
    const matched = resolvePropName(name, propNames)
    if (!matched) { dropped.push({ name, key, reason: 'prop-not-found' }); continue }
    const rows = query(
      "SELECT state_key, is_default FROM asset_states WHERE asset_type = 'prop' AND asset_key = ?",
      [matched]
    )
    const defaultRow = rows.find((r) => r.is_default === 1 || r.is_default === true) || rows[0]
    const hit = key.toLowerCase() === '__default__'
      ? defaultRow
      : rows.find((r) => String(r.state_key || '').toLowerCase() === key.toLowerCase())
    if (!hit) { dropped.push({ name: matched, key, reason: 'state-not-found' }); continue }
    out[matched] = hit.state_key
  }
  return { json: Object.keys(out).length ? JSON.stringify({ prop: out }) : '', dropped }
}

const RENAME_META = {
  character: { namesCol: 'characters', idsCol: 'character_ids_json', label: '角色' },
  scene: { namesCol: 'scene_assets', idsCol: 'scene_ids_json', label: '场景' },
  prop: { namesCol: 'prop_assets', idsCol: 'prop_ids_json', label: '道具' },
}

// L3③-c 改名传播：资产改名后，按 ID 定位该集 shots 名字数组中的旧名并替换为新名
// （位置对齐，ID 为唯一权威——不看旧名字符串，防止旧名已被改过的行漏同步）。
// 只动名字数组字段：镜头描述/台词正文中的 @提及与名字【不自动替换】
// （2026-10-09 用户拍板：中文名多为常用词，自动替换误伤风险不可接受），
// 告警里明示请人工检查正文。返回受影响镜号清单。
export function propagateAssetRename(episodeId, { kind, assetId, oldName, newName }) {
  const meta = RENAME_META[kind]
  if (!meta || assetId == null || !String(newName || '').trim()) return []
  if (String(oldName || '') === String(newName || '')) return []
  const rows = query(
    `SELECT s.id, s.shot_number, s.${meta.namesCol} AS names, s.${meta.idsCol} AS ids
     FROM shots s JOIN storyboard_scenes ss ON s.storyboard_scene_id = ss.id WHERE ss.episode_id = ?`,
    [episodeId]
  )
  const touched = []
  for (const r of rows) {
    const ids = parseIdArr(r.ids)
    if (!ids.some((x) => x === Number(assetId))) continue
    let names
    try { const a = JSON.parse(String(r.names || '[]')); names = Array.isArray(a) ? a : [] } catch { continue }
    let changed = false
    const next = names.map((n, i) => {
      if (ids[i] === Number(assetId) && String(n) !== String(newName)) { changed = true; return String(newName) }
      return n
    })
    if (changed) {
      execute(`UPDATE shots SET ${meta.namesCol} = ? WHERE id = ?`, [JSON.stringify(next), r.id])
      touched.push(r.shot_number || String(r.id))
    }
  }
  if (touched.length) {
    const head = touched.slice(0, 10).join('、')
    const tail = touched.length > 10 ? ` 等 ${touched.length} 镜` : ''
    recordAlert({
      episodeId, shotId: null, shotNumber: '',
      source: 'assetRename', level: 'info',
      message: `${meta.label}「${oldName}」已改名为「${newName}」：${touched.length} 个镜头的名字引用已按资产 ID 自动同步（${head}${tail}）。镜头描述/台词正文里的名字未自动替换（防误伤），请人工检查是否需要同步`,
    })
  }
  return touched
}

// 道具删除联动（2026-10-29）：删除道具后，把分镜 prop_assets 里对它的名字引用一并移除，
// 并按新数组全量重算 prop_ids_json（不手工 splice：名字与 ID 数组必须等长同序）。
// 为什么由调用方显式传被删名字，而不在这里按重建前后名字差集推断：道具保存走整表重建
// （rebuildEpisodeProps，id 全变），"旧名消失"既可能是删除也可能是改名——差集推断会把
// 改名误判成删除，把分镜引用整个清空。删除动作只有前端知道（用户点的删除按钮）。
// 只动名字/ID 数组：正文里的 @提及与名字不自动替换（同 propagateAssetRename 的误伤纪律），
// 告警里明示人工检查正文。返回受影响镜号清单。
export function propagatePropDelete(episodeId, names = []) {
  const targets = new Set((Array.isArray(names) ? names : []).map((n) => String(n || '').trim()).filter(Boolean))
  if (!targets.size) return []
  const rows = query(
    `SELECT s.id, s.shot_number, s.characters, s.scene_assets, s.prop_assets, s.prop_ids_json
       FROM shots s JOIN storyboard_scenes ss ON s.storyboard_scene_id = ss.id
      WHERE ss.episode_id = ?`,
    [episodeId]
  )
  const touched = []
  for (const r of rows) {
    let list
    try { const a = JSON.parse(String(r.prop_assets || '[]')); list = Array.isArray(a) ? a : [] } catch { continue }
    const next = list.filter((n) => !targets.has(String(n || '').trim()))
    const removed = next.length !== list.length
    const ids = resolveShotAssetIds(episodeId, {
      characters: (() => { try { return JSON.parse(String(r.characters || '[]')) } catch { return [] } })(),
      sceneAssets: (() => { try { return JSON.parse(String(r.scene_assets || '[]')) } catch { return [] } })(),
      propAssets: next,
    })
    // 名字没变但 ID 数组已失效（资产整表重建后旧 id 残留，名字兜底能出片、ID 却对不上行）
    // 时一并按当前道具表重算——纯映射、幂等，不改变任何引用关系。
    const idsFresh = JSON.stringify(parseIdArr(r.prop_ids_json)) === JSON.stringify(ids.propIds)
    if (!removed && idsFresh) continue
    execute('UPDATE shots SET prop_assets = ?, prop_ids_json = ? WHERE id = ?',
      [JSON.stringify(next), JSON.stringify(ids.propIds), r.id])
    if (removed) touched.push(r.shot_number || String(r.id))
  }
  if (touched.length) {
    const head = touched.slice(0, 10).join('、')
    const tail = touched.length > 10 ? ` 等 ${touched.length} 镜` : ''
    recordAlert({
      episodeId, shotId: null, shotNumber: '',
      source: 'assetDelete', level: 'info',
      message: `道具「${[...targets].join('、')}」已删除：${touched.length} 个镜头的道具引用已自动移除（${head}${tail}）。镜头描述/动作正文里提到的名字未自动替换（防误伤），请人工检查是否需要调整`,
    })
  }
  return touched
}
