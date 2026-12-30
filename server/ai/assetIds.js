// L3③（2026-10-10）资产 ID 契约：名字数组 → 稳定 ID 数组（位置对齐，未匹配位 null）。
// 角色 = project_character_id（主档身份，与 compileShot pushRef assetId 同口径）；
// 场景 = scenes.id（同集同名多行优先本镜所属场次）；道具 = props.id（resolvePropName 模糊匹配）。
// 保存路径与存量回填共用同一套映射口径，杜绝两份实现日后漂移。
import { query, execute } from '../db.js'
import { recordAlert } from './alerts.js'
import { mergeMasterIntoEpisodeCharacters } from '../characterLibrary.js'
import { resolvePropName } from './propNameMatch.js'
import { parseDialogue, serializeDialogue } from './dialogue.js'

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

// 版本回退专用：名字优先匹配当前资产表；旧名因资产改名已不存在时，用快照里保存的绑定 ID 回退对齐，
// 并返回「当前资产名 + 当前绑定 ID」成对结果——避免只按旧名重算得到「旧名 + null id」的悬空引用
// （保存后出片必因「引用的资产不存在」422）。
// 角色 ID 是项目级主档 id（整表重建不变，改名后仍指向同一主档）；场景/道具 ID 是本集行 id（行仍在即同一资产）。
export function resolveRestoreShotAssets(episodeId, snapshot = {}, sceneNumber = null) {
  const chars = mergeMasterIntoEpisodeCharacters(
    query('SELECT id, project_character_id, name FROM characters WHERE episode_id = ?', [episodeId])
  )
  const sceneRows = query('SELECT id, scene_number, title FROM scenes WHERE episode_id = ?', [episodeId])
  const propRows = query('SELECT id, name FROM props WHERE episode_id = ?', [episodeId])
  const propNames = propRows.map((r) => r.name)
  const charIdOf = (c) => (c ? (c.projectCharacterId ?? c.project_character_id ?? null) : null)
  const masterOf = (id) => (id != null ? chars.find((c) => charIdOf(c) != null && Number(charIdOf(c)) === Number(id)) : null)

  const namesOf = (v) => {
    if (Array.isArray(v)) return v.map(String)
    try { const a = JSON.parse(String(v || '[]')); return Array.isArray(a) ? a.map(String) : [] } catch { return [] }
  }
  const savedIdsOf = (raw, len) => {
    try {
      const a = JSON.parse(String(raw || '[]'))
      if (Array.isArray(a) && a.length === len) return a.map((x) => (x == null || x === '' ? null : Number(x)))
    } catch { }
    return new Array(len).fill(null)
  }

  const charIn = namesOf(snapshot.characters)
  const sceneIn = namesOf(snapshot.scene_assets)
  const propIn = namesOf(snapshot.prop_assets)
  const charSaved = savedIdsOf(snapshot.character_ids_json, charIn.length)
  const sceneSaved = savedIdsOf(snapshot.scene_ids_json, sceneIn.length)
  const propSaved = savedIdsOf(snapshot.prop_ids_json, propIn.length)

  const characters = []
  const charIds = []
  charIn.forEach((n, i) => {
    const byName = chars.find((c) => c.name === n)
    if (byName) { characters.push(n); charIds.push(charIdOf(byName)); return }
    const byId = masterOf(charSaved[i])
    if (byId) { characters.push(String(byId.name)); charIds.push(charIdOf(byId)); return }
    characters.push(n); charIds.push(null)
  })

  const sceneAssets = []
  const sceneIds = []
  sceneIn.forEach((n, i) => {
    const sameTitle = sceneRows.filter((x) => x.title === n)
    const byName = sameTitle.find((x) => sceneNumber != null && Number(x.scene_number) === Number(sceneNumber)) || sameTitle[0] || null
    if (byName) { sceneAssets.push(byName.title); sceneIds.push(Number(byName.id)); return }
    const byId = sceneSaved[i] != null ? sceneRows.find((s) => Number(s.id) === Number(sceneSaved[i])) : null
    if (byId) { sceneAssets.push(byId.title); sceneIds.push(Number(byId.id)); return }
    sceneAssets.push(n); sceneIds.push(null)
  })

  const propAssets = []
  const propIds = []
  propIn.forEach((n, i) => {
    const matched = resolvePropName(n, propNames)
    const byName = matched ? propRows.find((x) => x.name === matched) : null
    if (byName) { propAssets.push(byName.name); propIds.push(Number(byName.id)); return }
    const byId = propSaved[i] != null ? propRows.find((p) => Number(p.id) === Number(propSaved[i])) : null
    if (byId) { propAssets.push(byId.name); propIds.push(Number(byId.id)); return }
    propAssets.push(n); propIds.push(null)
  })

  return { characters, sceneAssets, propAssets, charIds, sceneIds, propIds }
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

// 结构化首末态里的精确角色/道具引用同步（非自由文本替换）。
// 首末态条目含角色 name、facing（允许角色名）与 occludedBy 的实体遮挡引用（kind=prop/character）。
const renameStateCover = (cover, kind, oldName, newName) => {
  if (!cover || typeof cover !== 'object' || Array.isArray(cover)) return { cover, changed: false }
  if (cover.kind !== kind || cover.name !== oldName) return { cover, changed: false }
  return { cover: { ...cover, name: newName }, changed: true }
}
const renameStateJson = (raw, kind, oldName, newName) => {
  let arr = null
  try { const v = JSON.parse(String(raw || '')); if (Array.isArray(v)) arr = v } catch { arr = null }
  if (!arr) return null
  let changed = false
  const next = arr.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry
    let out = entry
    const set = (field, value) => { out = { ...out, [field]: value }; changed = true }
    if (kind === 'character') {
      if (out.name === oldName) set('name', newName)
      if (out.facing === oldName) set('facing', newName)
    } else if (kind === 'prop' && out.holding === oldName) {
      set('holding', newName)
    }
    const cover = out.occludedBy
    if (cover && typeof cover === 'object' && !Array.isArray(cover)) {
      if (cover.kind) {
        const r = renameStateCover(cover, kind, oldName, newName)
        if (r.changed) set('occludedBy', r.cover)
      } else {
        let nextCover = cover
        let coverChanged = false
        for (const key of ['physicalCover', 'viewOccluder']) {
          if (cover[key] === undefined) continue
          const r = renameStateCover(cover[key], kind, oldName, newName)
          if (r.changed) { nextCover = { ...nextCover, [key]: r.cover }; coverChanged = true }
        }
        if (coverChanged) set('occludedBy', nextCover)
      }
    }
    return out
  })
  return changed ? JSON.stringify(next) : null
}

const renameRelationsJson = (raw, oldName, newName) => {
  let arr = null
  try { const v = JSON.parse(String(raw || '')); if (Array.isArray(v)) arr = v } catch { arr = null }
  if (!arr) return null
  let changed = false
  const next = arr.map((rel) => {
    if (!rel || typeof rel !== 'object' || Array.isArray(rel)) return rel
    let out = rel
    if (out.a === oldName) { out = { ...out, a: newName }; changed = true }
    if (out.b === oldName) { out = { ...out, b: newName }; changed = true }
    return out
  })
  return changed ? JSON.stringify(next) : null
}

// L3③-c 改名传播：资产改名后，按 ID 定位该集 shots 名字数组中的旧名并替换为新名
// （位置对齐，ID 为唯一权威——不看旧名字符串，防止旧名已被改过的行漏同步）。
// 只动名字数组字段：镜头描述/台词正文中的 @提及与名字【不自动替换】
// （2026-10-09 用户拍板：中文名多为常用词，自动替换误伤风险不可接受），
// 告警里明示请人工检查正文。返回受影响镜号清单。
export function propagateAssetRename(episodeId, { kind, assetId, oldName, newName }) {
  const meta = RENAME_META[kind]
  const cleanOld = String(oldName || '').trim()
  const cleanNew = String(newName || '').trim()
  if (!meta || !cleanNew || !cleanOld || cleanOld === cleanNew) return []
  // 角色/场景以稳定 ID 定位（character_ids_json 存 project_character_id）；
  // 道具在整表重建后 id 全变、无跨重建稳定 ID，按 prop_assets 精确元素匹配（非子串替换）。
  if (kind !== 'prop' && assetId == null) return []
  const targetId = assetId != null ? Number(assetId) : null
  const rows = query(
    `SELECT s.id, s.shot_number, s.characters, s.scene_assets, s.prop_assets,
            s.character_ids_json, s.scene_ids_json, s.prop_ids_json,
            s.action_intent_json, s.dialogue, s.timing_plan_json, s.character_presence_json, s.asset_states_json,
            s.initial_state_json, s.final_state_json, s.shot_relations_json
     FROM shots s JOIN storyboard_scenes ss ON s.storyboard_scene_id = ss.id WHERE ss.episode_id = ?`,
    [episodeId]
  )
  const touched = []
  const renameInList = (arr) => arr.map((x) => (x === cleanOld ? cleanNew : x))

  for (const r of rows) {
    let names
    try { const a = JSON.parse(String(r[meta.namesCol] || '[]')); names = Array.isArray(a) ? a : [] } catch { continue }
    const ids = parseIdArr(r[meta.idsCol])
    const idMatched = targetId != null && ids.some((x) => x === targetId)
    const propNameMatched = kind === 'prop' && names.some((n) => String(n) === cleanOld)
    if (!idMatched && !propNameMatched) continue

    const pairedNext = []
    for (let i = 0; i < names.length; i++) {
      const n = names[i]
      const hit = (idMatched && ids[i] === targetId) || (propNameMatched && String(n) === cleanOld)
      const name = hit ? cleanNew : n
      // 同名目标已存在时去重，但名字与 ID 必须成对收缩——只去重名字不动 character_ids_json
      // 会让两个数组长度与下标错位（旧 master id 错绑到新角色名）。
      if (!pairedNext.some((p) => p.name === name)) pairedNext.push({ name, id: ids[i] })
    }
    const next = pairedNext.map((p) => p.name)
    const updates = {}
    if (JSON.stringify(next) !== JSON.stringify(names)) updates[meta.namesCol] = JSON.stringify(next)
    if (kind !== 'prop' && ids.length) updates[meta.idsCol] = JSON.stringify(pairedNext.map((p) => p.id ?? null))
    if (kind === 'prop') {
      const propIds = resolveShotAssetIds(episodeId, { characters: [], sceneAssets: [], propAssets: next }).propIds
      updates.prop_ids_json = JSON.stringify(propIds)
    }

    // 结构化字段内的精确同名引用同步（不是自由文本替换）：描述/动作正文与台词 text 一字不动。
    if (kind === 'character' || kind === 'prop') {
      let intent = null
      try { intent = JSON.parse(r.action_intent_json || 'null') } catch { intent = null }
      if (intent && typeof intent === 'object' && !Array.isArray(intent)) {
        let intentChanged = false
        for (const key of ['subject', 'subjectOwner', 'target']) {
          if (intent[key] === cleanOld) { intent[key] = cleanNew; intentChanged = true }
        }
        if (Array.isArray(intent.stateChanges)) {
          intent.stateChanges = intent.stateChanges.map((entry) => {
            if (entry && typeof entry === 'object' && entry.name === cleanOld) { intentChanged = true; return { ...entry, name: cleanNew } }
            return entry
          })
        }
        if (intentChanged) updates.action_intent_json = JSON.stringify(intent)
      }
      // 结构化首末态（initial/final_state_json）内的角色/道具引用（name/facing/holding/occludedBy）。
      for (const col of ['initial_state_json', 'final_state_json']) {
        const nextState = renameStateJson(r[col], kind, cleanOld, cleanNew)
        if (nextState) updates[col] = nextState
      }
    }

    if (kind === 'character') {
      // 在场形态按 name 对 characters：不同步会触发「可见但不在本镜 characters 声明内」
      let presence = null
      try { const p = JSON.parse(r.character_presence_json || 'null'); if (Array.isArray(p)) presence = p } catch { presence = null }
      if (presence && presence.some((item) => item && item.name === cleanOld)) {
        updates.character_presence_json = JSON.stringify(presence.map((item) => (item && item.name === cleanOld ? { ...item, name: cleanNew } : item)))
      }

      // 说话人标签（不是台词正文 text）同步，并同步 timing_plan.source.dialogue 保持排轴绑定一致。
      const rawLines = parseDialogue(r.dialogue)
      const dlgChanged = rawLines.some((d) => d && (d.character === cleanOld || d.speaker === cleanOld))
      if (dlgChanged) {
        const nextDlg = rawLines.map((d) => {
          if (!d) return d
          const o = { ...d }
          if (o.character === cleanOld) o.character = cleanNew
          if (o.speaker === cleanOld) o.speaker = cleanNew
          return o
        })
        updates.dialogue = serializeDialogue(nextDlg)
      }

      if (r.timing_plan_json) {
        let tp = null
        try { tp = JSON.parse(r.timing_plan_json) } catch { tp = null }
        if (tp && typeof tp === 'object' && Array.isArray(tp.events)) {
          let tpChanged = false
          const nextEvents = tp.events.map((e) => {
            if (!e || typeof e !== 'object') return e
            let copy = e
            if (Array.isArray(e.subjects) && e.subjects.includes(cleanOld)) { copy = { ...copy, subjects: renameInList(e.subjects) }; tpChanged = true }
            if (e.scope && Array.isArray(e.scope.targets) && e.scope.targets.includes(cleanOld)) {
              copy = { ...copy, scope: { ...e.scope, targets: renameInList(e.scope.targets) } }; tpChanged = true
            }
            if (Array.isArray(e.stateChanges) && e.stateChanges.some((sc) => sc && typeof sc === 'object' && sc.name === cleanOld)) {
              copy = { ...copy, stateChanges: e.stateChanges.map((sc) => (sc && typeof sc === 'object' && sc.name === cleanOld ? { ...sc, name: cleanNew } : sc)) }
              tpChanged = true
            }
            return copy
          })
          let nextSource = tp.source
          if (tp.source && Array.isArray(tp.source.dialogue) && tp.source.dialogue.some((d) => d && d.character === cleanOld)) {
            nextSource = { ...tp.source, dialogue: tp.source.dialogue.map((d) => (d && d.character === cleanOld ? { ...d, character: cleanNew } : d)) }
            tpChanged = true
          }
          if (tpChanged) {
            updates.timing_plan_json = JSON.stringify({ ...tp, events: nextEvents, ...(nextSource !== undefined ? { source: nextSource } : {}) })
          }
        }
      }
      // 角色间关系声明（a/b 为角色名）：不同步会导致出片稿 relEntityLabel 认不出新名、退回旧名。
      const nextRelations = renameRelationsJson(r.shot_relations_json, cleanOld, cleanNew)
      if (nextRelations) updates.shot_relations_json = nextRelations
    }

    if (kind === 'prop' && r.asset_states_json) {
      let st = null
      try { st = JSON.parse(r.asset_states_json) } catch { st = null }
      if (st && st.prop && typeof st.prop === 'object' && Object.hasOwn(st.prop, cleanOld)) {
        const nextPropStates = {}
        for (const [k, v] of Object.entries(st.prop)) {
          const key = k === cleanOld ? cleanNew : k
          if (!(key in nextPropStates) || k !== cleanOld) nextPropStates[key] = v
        }
        updates.asset_states_json = JSON.stringify({ ...st, prop: nextPropStates })
      }
    }

    if (!Object.keys(updates).length) continue
    const cols = Object.keys(updates)
    execute(`UPDATE shots SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, [...cols.map((c) => updates[c]), r.id])
    if (updates[meta.namesCol] !== undefined) touched.push(r.shot_number || String(r.id))
  }
  // 资产状态模板表 asset_states 按 asset_key（资产名）关联且跨集共享：改名为新名复制状态行，
  // 保留旧名行（其它集可能仍在用旧名，不能删），避免改名后新名状态查不到或恢复回旧键成孤儿。
  if ((kind === 'prop' || kind === 'character') && cleanOld !== cleanNew) {
    try {
      const srcStates = query('SELECT * FROM asset_states WHERE asset_type = ? AND asset_key = ?', [kind, cleanOld])
      for (const sr of srcStates) {
        const cols = Object.keys(sr).filter((c) => c !== 'id')
        execute(
          `INSERT OR IGNORE INTO asset_states (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
          cols.map((c) => (c === 'asset_key' ? cleanNew : sr[c]))
        )
      }
    } catch (e) {
      console.warn(`[assetRename] 状态行复制到新名失败（不影响分镜改名）: ${e.message}`)
    }
  }
  // 道具归属角色（props.owner）是角色名的结构化引用：不同步会让「专属角色」提示与出片归属锚定
  // 继续指向旧名（compileShot 按 owner 找角色 ref 会找不到 → 归属句静默失效）。
  if (kind === 'character') {
    try {
      execute('UPDATE props SET owner = ? WHERE episode_id = ? AND owner = ?', [cleanNew, episodeId, cleanOld])
    } catch (e) {
      console.warn(`[assetRename] 道具 owner 同步失败: ${e.message}`)
    }
  }
  // 场景关联道具清单（scenes.prop_names）是道具名的结构化引用：不同步会让分镜规划提示里的
  // 「该场景关联道具」丢失改名后的道具。
  if (kind === 'prop') {
    try {
      for (const scene of query('SELECT id, prop_names FROM scenes WHERE episode_id = ?', [episodeId])) {
        let arr = null
        try { const v = JSON.parse(String(scene.prop_names || '[]')); if (Array.isArray(v)) arr = v } catch { arr = null }
        if (!arr || !arr.some((n) => String(n) === cleanOld)) continue
        const next = [...new Set(arr.map((n) => (String(n) === cleanOld ? cleanNew : String(n))))]
        execute('UPDATE scenes SET prop_names = ? WHERE id = ?', [JSON.stringify(next), scene.id])
      }
    } catch (e) {
      console.warn(`[assetRename] 场景关联道具同步失败: ${e.message}`)
    }
  }

  if (touched.length) {
    const head = touched.slice(0, 10).join('、')
    const tail = touched.length > 10 ? ` 等 ${touched.length} 镜` : ''
    recordAlert({
      episodeId, shotId: null, shotNumber: '',
      source: 'assetRename', level: 'info',
      message: `${meta.label}「${oldName}」已改名为「${newName}」：${touched.length} 个镜头的名字引用及结构化引用已同步（${head}${tail}）。镜头描述/动作正文与台词文本未自动替换（防误伤），请人工检查`,
    })
  }
  return touched
}

// 道具批量改名（同时映射，非顺序逐个改）：同批 A→B、B→C 时，shot 里原 A 直接变成道具1的新名 B、
// 原 B 直接变成道具2的新名 C；若顺序调两次单改名函数，第一轮刚把 A 改成 B，第二轮 B→C 会把它们再改成 C。
// 互换改名 A↔B 同理一次到位。只改结构化字段精确同名引用，不动描述/动作正文与台词文本。
export function propagatePropRenameMap(episodeId, renames = []) {
  const cleanPairs = []
  const seenOld = new Set()
  for (const r of Array.isArray(renames) ? renames : []) {
    const oldName = String(r?.oldName || '').trim()
    const newName = String(r?.newName || '').trim()
    if (!oldName || !newName || oldName === newName || seenOld.has(oldName)) continue
    seenOld.add(oldName)
    cleanPairs.push({ oldName, newName })
  }
  if (!cleanPairs.length) return []
  const nameMap = new Map(cleanPairs.map((p) => [p.oldName, p.newName]))
  const mapName = (n) => nameMap.get(String(n)) ?? String(n)

  const mapCover = (cover) => {
    if (!cover || typeof cover !== 'object' || Array.isArray(cover)) return { cover, changed: false }
    if (cover.kind !== 'prop' || !nameMap.has(cover.name)) return { cover, changed: false }
    return { cover: { ...cover, name: mapName(cover.name) }, changed: true }
  }
  const mapStateJson = (raw) => {
    let arr = null
    try { const v = JSON.parse(String(raw || '')); if (Array.isArray(v)) arr = v } catch { arr = null }
    if (!arr) return null
    let changed = false
    const next = arr.map((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry
      let out = entry
      const set = (field, value) => { out = { ...out, [field]: value }; changed = true }
      if (nameMap.has(out.holding)) set('holding', mapName(out.holding))
      const cover = out.occludedBy
      if (cover && typeof cover === 'object' && !Array.isArray(cover)) {
        if (cover.kind) {
          const r = mapCover(cover)
          if (r.changed) set('occludedBy', r.cover)
        } else {
          let nextCover = cover
          let coverChanged = false
          for (const key of ['physicalCover', 'viewOccluder']) {
            if (cover[key] === undefined) continue
            const r = mapCover(cover[key])
            if (r.changed) { nextCover = { ...nextCover, [key]: r.cover }; coverChanged = true }
          }
          if (coverChanged) set('occludedBy', nextCover)
        }
      }
      return out
    })
    return changed ? JSON.stringify(next) : null
  }

  const rows = query(
    `SELECT s.id, s.shot_number, s.prop_assets, s.prop_ids_json, s.action_intent_json, s.asset_states_json,
            s.initial_state_json, s.final_state_json
     FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id WHERE ss.episode_id = ?`,
    [episodeId]
  )
  const touched = []
  for (const r of rows) {
    let names = null
    try { const v = JSON.parse(String(r.prop_assets || '[]')); if (Array.isArray(v)) names = v } catch { names = null }
    if (!names) continue
    const nextNames = [...new Set(names.map((n) => mapName(n)))]
    const updates = {}
    if (JSON.stringify(nextNames) !== JSON.stringify(names)) {
      updates.prop_assets = JSON.stringify(nextNames)
      updates.prop_ids_json = JSON.stringify(resolveShotAssetIds(episodeId, { characters: [], sceneAssets: [], propAssets: nextNames }).propIds)
    }

    try {
      const intent = JSON.parse(r.action_intent_json || 'null')
      if (intent && typeof intent === 'object' && !Array.isArray(intent)) {
        let intentChanged = false
        for (const key of ['subject', 'subjectOwner', 'target']) {
          if (nameMap.has(intent[key])) { intent[key] = mapName(intent[key]); intentChanged = true }
        }
        if (Array.isArray(intent.stateChanges)) {
          intent.stateChanges = intent.stateChanges.map((entry) => {
            if (entry && typeof entry === 'object' && nameMap.has(entry.name)) { intentChanged = true; return { ...entry, name: mapName(entry.name) } }
            return entry
          })
        }
        if (intentChanged) updates.action_intent_json = JSON.stringify(intent)
      }
    } catch { }

    for (const col of ['initial_state_json', 'final_state_json']) {
      const nextState = mapStateJson(r[col])
      if (nextState) updates[col] = nextState
    }

    if (r.asset_states_json) {
      try {
        const st = JSON.parse(r.asset_states_json)
        if (st && st.prop && typeof st.prop === 'object') {
          const nextPropStates = {}
          for (const [k, v] of Object.entries(st.prop)) {
            const key = mapName(k)
            if (!(key in nextPropStates) || k === key) nextPropStates[key] = v
          }
          if (JSON.stringify(nextPropStates) !== JSON.stringify(st.prop)) {
            updates.asset_states_json = JSON.stringify({ ...st, prop: nextPropStates })
          }
        }
      } catch { }
    }

    if (!Object.keys(updates).length) continue
    const cols = Object.keys(updates)
    execute(`UPDATE shots SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, [...cols.map((c) => updates[c]), r.id])
    touched.push(r.shot_number || String(r.id))
  }

  try {
    for (const scene of query('SELECT id, prop_names FROM scenes WHERE episode_id = ?', [episodeId])) {
      let arr = null
      try { const v = JSON.parse(String(scene.prop_names || '[]')); if (Array.isArray(v)) arr = v } catch { arr = null }
      if (!arr || !arr.some((n) => nameMap.has(String(n)))) continue
      const next = [...new Set(arr.map((n) => mapName(n)))]
      execute('UPDATE scenes SET prop_names = ? WHERE id = ?', [JSON.stringify(next), scene.id])
    }
    for (const p of cleanPairs) {
      const srcStates = query("SELECT * FROM asset_states WHERE asset_type = 'prop' AND asset_key = ?", [p.oldName])
      for (const sr of srcStates) {
        const cols = Object.keys(sr).filter((c) => c !== 'id')
        execute(`INSERT OR IGNORE INTO asset_states (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
          cols.map((c) => (c === 'asset_key' ? p.newName : sr[c])))
      }
    }
  } catch (e) {
    console.warn(`[assetRename] 道具批量改名关联同步失败: ${e.message}`)
  }

  if (touched.length) {
    const pairsLabel = cleanPairs.slice(0, 6).map((p) => `${p.oldName}→${p.newName}`).join('、')
    const head = touched.slice(0, 10).join('、')
    const tail = touched.length > 10 ? ` 等 ${touched.length} 镜` : ''
    recordAlert({
      episodeId, shotId: null, shotNumber: '',
      source: 'assetRename', level: 'info',
      message: `道具改名已同步（${pairsLabel}${cleanPairs.length > 6 ? ' 等' : ''}）：${touched.length} 个镜头的名字引用及结构化引用已同步（${head}${tail}）。镜头描述/动作正文与台词文本未自动替换（防误伤），请人工检查`,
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
  // 场景关联道具清单同步移除被删道具名（否则分镜规划仍把它当作本场关联道具来源残留）。
  try {
    for (const scene of query('SELECT id, prop_names FROM scenes WHERE episode_id = ?', [episodeId])) {
      let arr = null
      try { const v = JSON.parse(String(scene.prop_names || '[]')); if (Array.isArray(v)) arr = v } catch { arr = null }
      if (!arr || !arr.some((n) => targets.has(String(n || '').trim()))) continue
      const next = arr.filter((n) => !targets.has(String(n || '').trim()))
      execute('UPDATE scenes SET prop_names = ? WHERE id = ?', [JSON.stringify(next), scene.id])
    }
  } catch (e) {
    console.warn(`[assetDelete] 场景关联道具清理失败: ${e.message}`)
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
