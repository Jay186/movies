import { query, queryOne, execute, transaction } from './db.js'
import crypto from 'node:crypto'
import { snapshotBeforeExtract } from './ai/extractGuard.js'
import { findIpCharacterForName } from './ai/ipRouter.js'
import { recordAlert } from './ai/alerts.js'
import { guardAssetDescription } from './ai/assetDescGuard.js'
import { assetNameKey } from './ai/shared.js'
import { propagateAssetRename } from './ai/assetIds.js'

// performance_profile（角色表演档案）进主档字段表：否则 updateProjectCharacter 会把它当
// 未知字段丢掉，用户在资产页填的档案保存后即蒸发（字段存在但读写链断一截 = 死字段）。
// 【2026-10-25 下线】age_anchor/body_type/identity_markers（人物锚卡三件套）全链路零消费。
// 【2026-11-05 下线】anti_drift（反漂移）/design_system（造型体系）全链路摘除：与
// description 双事实源冲突（出片稿实测互斥，模型各取一段自由拼装），存量数据经迁移清空。
const MASTER_FIELDS = ['name', 'role', 'description', 'appearance', 'image_url', 'audio_url', 'color', 'name_en', 'description_en', 'performance_profile']

// 中文外观事实源指纹（中英同步根治 2026-10-24）：sha256(description+'||'+appearance)
// 前 16 位。翻译落库时写入 description_en_source_fp；任何写入口改动中文外观时必须清空
// （见 updateProjectCharacter 与 generate-image 修图写回）；读侧（characterEnglish 两个
// ensure）校验「英文缺失或指纹不符即重译」。2026-11-05 起指纹不再含 anti_drift
// （字段下线）——指纹算法变化使存量英文一次性判失效，下次出片前按纯 description 重译。
export function charDescSourceFp(row = {}) {
  const s = [row.description || '', row.appearance || ''].join('||').trim()
  return s ? crypto.createHash('sha256').update(s).digest('hex').slice(0, 16) : ''
}

// 英文只有与当前中文源、其落库指纹同时一致才可消费；缺指纹不等于已经核实同源。
export function resolveCharacterDescriptionEnglish(row = {}, source = row) {
  const sourceFp = charDescSourceFp(source)
  const descriptionEn = String(row.description_en || '').trim()
  const fresh = Boolean(descriptionEn && sourceFp
    && String(row.description_en_source_fp || '') === sourceFp
    && charDescSourceFp(row) === sourceFp)
  return { descriptionEn: fresh ? descriptionEn : '', sourceFp: fresh ? sourceFp : '' }
}

export function getProjectCharacters(projectId) {
  if (!projectId) return []
  return query('SELECT * FROM project_characters WHERE project_id = ? ORDER BY id', [projectId])
}

export function findProjectCharacter(projectId, { id, name }) {
  if (!projectId) return null
  if (id) {
    const row = queryOne('SELECT * FROM project_characters WHERE id = ? AND project_id = ?', [id, projectId])
    if (row) return row
  }
  const n = String(name || '').trim()
  if (n) {
    const exact = queryOne('SELECT * FROM project_characters WHERE project_id = ? AND name = ?', [projectId, n])
    if (exact) return exact
  }
  // 归一化兜底（与资产名统一口径 shared.assetNameKey）：剧本/提取侧的名字只差
  // 空白/句读标点/大小写时视为同一角色，避免「查不到主档 → 新建重复角色、
  // 旧主档的图悬空」。精确命中优先，兜底只在上面的精确查找落空时才触发。
  const key = assetNameKey(n)
  if (!key) return null
  return query('SELECT * FROM project_characters WHERE project_id = ?', [projectId])
    .find((r) => assetNameKey(r.name) === key) || null
}

// IP 命中时的主档定位：先按名/ID 找（保留「原创角色撞名 IP → 纠正外观并绑定」的
// 既有行为），落空再按 ip_character_id 绑定关系找。剧本用别名/变体称呼 IP 角色时
//（提取名「熊猫滚滚」vs IP 规范名「滚滚」），主档名是规范名——只按名查永远落空，
// 每次重提取都会新建一个绑定同一 IP 的重复主档（2026-10-25 修，存量重复需一次性清理）。
export function findMasterForIp(projectId, ip, { id, name } = {}) {
  const byRef = findProjectCharacter(projectId, { id, name })
  if (byRef || !ip) return byRef
  return queryOne(
    'SELECT * FROM project_characters WHERE project_id = ? AND ip_character_id = ?',
    [projectId, ip.id]
  ) || null
}

// 角色描述闸门：可见性否定措辞（「爪子收拢时不可见」/ "hidden claws"）在 H3 正向通道会被
// 全额执行，等于把该特征点名进提示词。三类资产里只有角色有 appearance 字段，一并查。
// 主档是项目级资产，无集归属 → episodeId 传 null。
const characterDescFields = (o = {}) => ([
  { label: 'description', value: o.description || '', lang: 'zh' },
  { label: 'description_en', value: o.description_en || o.descriptionEn || '', lang: 'en' },
  { label: 'appearance', value: o.appearance || '', lang: 'zh' },
])

export function createProjectCharacter(projectId, data = {}) {
  const name = String(data.name || '').trim()
  if (!name) return null
  try {
    guardAssetDescription({ kind: 'character', name, fields: characterDescFields(data), episodeId: null, mode: 'pipeline' })
  } catch { /* 闸门绝不阻断写入 */ }
  const r = execute(
    `INSERT INTO project_characters (project_id, name, role, description, appearance, image_url, audio_url, color, name_en, description_en, description_en_source_fp, performance_profile)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      projectId,
      name,
      data.role || '配角',
      data.description || '',
      data.appearance || '',
      data.image_url || data.imageUrl || '',
      data.audio_url || data.audioUrl || '',
      data.color || '#6b9bd1',
      data.name_en || data.nameEn || '',
      data.description_en || data.descriptionEn || '',
      // 同载荷自带英文（提取双产）视为新鲜：记下指纹，避免下次保存被误判失效白跑重译。
      (data.description_en || data.descriptionEn) ? charDescSourceFp(data) : '',
      data.performance_profile || '',
    ]
  )
  return queryOne('SELECT * FROM project_characters WHERE id = ?', [r.lastInsertRowid])
}

export function updateProjectCharacter(masterId, data = {}, { allowClear = false } = {}) {
  const current = queryOne('SELECT * FROM project_characters WHERE id = ?', [masterId])
  if (!current) return null
  const next = {}
  for (const f of MASTER_FIELDS) {
    const incoming = data[f]
    if (incoming === undefined || incoming === null) continue
    const value = String(incoming)
    if (value === '' && !allowClear) continue
    next[f] = value
  }
  // 改名后旧英文名不再对应当前名字：未显式提交「新英文名」一律清空，由 ensureCharactersEnglish
  // 按新名字重译（否则出片 subject_definitions 仍用旧英文名指代新角色）。
  const nameChanged = next.name !== undefined && next.name !== (current.name || '')
  if (nameChanged) {
    const incomingNameEn = next.name_en
    if (incomingNameEn === undefined || incomingNameEn === '' || incomingNameEn === (current.name_en || '')) {
      next.name_en = ''
    }
  }
  // 中英同步根治（2026-10-24）：中文外观变更 → 英文派生必须失效，否则出片英文
  // 通道照旧值渲染（seg218 黑白熊猫事故：修图改了中文「棕白」，旧英文 black-and-white 仍在 refs）。
  // 调用方自带「新英文」（≠ 库内旧值，如提取契约双产、手动改英文）→ 保留并记新指纹；
  // 否则（表单带回旧英文 / 未提交英文）→ 清空英文与指纹，由资产准备通道按当前中文重译。
  const zhChanged = (next.description !== undefined && next.description !== (current.description || ''))
    || (next.appearance !== undefined && next.appearance !== (current.appearance || ''))
  if (zhChanged) {
    const incomingEn = next.description_en
    if (incomingEn !== undefined && incomingEn !== '' && incomingEn !== (current.description_en || '')) {
      next.description_en_source_fp = charDescSourceFp({ ...current, ...next })
    } else {
      next.description_en = ''
      next.description_en_source_fp = ''
    }
  } else if (next.description_en !== undefined
    && next.description_en !== (current.description_en || '')) {
    // 单独提交新英文同样维护源指纹；原样带回旧英文不能把存量未知源升级为新鲜。
    next.description_en_source_fp = next.description_en.trim() ? charDescSourceFp({ ...current, ...next }) : ''
  }
  if (Object.keys(next).length === 0) return current
  // 描述类字段变更时校验（含可见性否定 / 末端特征无介质）。
  // 只告警不抛错：本函数常在事务里被调用（projectCharacters PUT / replaceEpisodeCharacters），
  // 抛错会整批回滚，代价远大于一条脏描述。需要阻断的入口在路由层用 collectAssetDescIssues 自判。
  try {
    guardAssetDescription({
      kind: 'character',
      name: String(next.name || current.name || ''),
      fields: characterDescFields({ ...current, ...next }),
      episodeId: null,
      mode: 'pipeline',
    })
  } catch { /* 闸门绝不阻断写入 */ }
  const sets = Object.keys(next).map((f) => `${f} = ?`).join(', ')
  execute(
    `UPDATE project_characters SET ${sets}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
    [...Object.values(next), masterId]
  )
  return queryOne('SELECT * FROM project_characters WHERE id = ?', [masterId])
}

export function syncProjectCharacterToEpisodes(masterId) {
  const master = queryOne('SELECT * FROM project_characters WHERE id = ?', [masterId])
  if (!master) return 0
  const english = resolveCharacterDescriptionEnglish(master)
  const r = execute(
    `UPDATE characters SET
       name = ?, role = ?, description = ?, appearance = ?,
       image_url = ?, audio_url = ?, color = ?, name_en = ?, description_en = ?, description_en_source_fp = ?,
       performance_profile = ?,
       appearance_version = CASE
         WHEN IFNULL(description, '') != ? OR IFNULL(appearance, '') != ?
         THEN COALESCE(appearance_version, 1) + 1
         ELSE COALESCE(appearance_version, 1)
       END
     WHERE project_character_id = ?`,
    [master.name, master.role, master.description || '', master.appearance || '',
      master.image_url || '', master.audio_url || '', master.color || '#6b9bd1',
      master.name_en || '', english.descriptionEn, english.sourceFp,
      master.performance_profile || '',
      master.description || '', master.appearance || '', masterId]
  )
  return r.changes || 0
}

export function unlinkProjectCharacter(masterId) {
  const r = execute('UPDATE characters SET project_character_id = NULL WHERE project_character_id = ?', [masterId])
  return r.changes || 0
}

export function mergeMasterIntoEpisodeCharacters(rows = []) {
  if (!rows.length) return rows
  const ids = [...new Set(rows.map((r) => r.project_character_id).filter(Boolean))]
  if (!ids.length) return rows
  const masters = new Map(
    query(`SELECT * FROM project_characters WHERE id IN (${ids.map(() => '?').join(',')})`, ids).map((m) => [m.id, m])
  )
  return rows.map((row) => {
    const master = masters.get(row.project_character_id)
    if (!master) return row
    // 描述不一致告警：主档与分集描述不同，不覆盖，记录告警
    const masterDesc = String(master.description || '').trim()
    const rowDesc = String(row.description || '').trim()
    if (masterDesc && rowDesc && masterDesc !== rowDesc) {
      recordAlert({
        level: 'warn',
        source: 'characterDrift',
        episodeId: row.episode_id ?? null,
        message: `角色「${master.name}」本体描述不一致：主档「${masterDesc.slice(0, 50)}...」 vs 分集「${rowDesc.slice(0, 50)}...」（出片以主档为准，分集旧描述已被覆盖）`,
        detail: JSON.stringify({ characterId: row.id, masterId: master.id, masterDesc, rowDesc }).slice(0, 2000),
      })
    }
    const source = { description: master.description ?? row.description, appearance: master.appearance ?? row.appearance }
    const masterEnglish = resolveCharacterDescriptionEnglish(master, source)
    const english = masterEnglish.descriptionEn ? masterEnglish : resolveCharacterDescriptionEnglish(row, source)
    return {
      ...row,
      name: master.name,
      role: master.role,
      description: master.description ?? row.description,
      appearance: master.appearance ?? row.appearance,
      // 表演档案主档优先；主档为空时退回集级行（主档未填时不抹掉集级已填的值）
      performance_profile: master.performance_profile ?? row.performance_profile ?? '',
      image_url: master.image_url ?? row.image_url,
      audio_url: master.audio_url ?? row.audio_url,
      color: master.color || row.color,
      name_en: master.name_en || row.name_en || '',
      description_en: english.descriptionEn,
      description_en_source_fp: english.sourceFp,
      projectCharacterId: master.id,
      linkedToProject: true,
    }
  })
}

// 角色：整表重建 + 主档（project_characters）联动写入，返回 { pendingEnglish }。
// source='extract'（资产提取，权威风险预检在 assetPipeline.persistAssets 三表统一做）
// 与 'edit'（资产页手工保存，无预检）共用本函数。历史版本本函数内还有一份角色
// guard（与 persistAssets 重复实现），唯一触发条件——/episodes/:id/characters 收到
// source='extract' 且 guard=true——前端已无调用方，2026-10-25 删除。
export function replaceEpisodeCharacters(episodeId, projectId, characters = [], { source = 'edit', mergeStrategy = 'preserve' } = {}) {
  const isExtractWrite = source === 'extract'

  if (isExtractWrite) {
    snapshotBeforeExtract({ episodeId, trigger: 'extract-characters', tables: ['characters'] })
  }
  // IP 锚定纠正了外观的 master：其英文外观需按正确中文重译（事务内不能调 LLM），
  // 收集后由 async 调用方在事务外补齐。
  const pendingEnglish = []
  // 批量编辑保存显式改写/清空形象或音色时，被替换的旧文件候选（由调用方在事务提交后走引用过滤回收）
  const staleFiles = []
  // 服饰版本快照（video_refs_json.version）跨整表重建沿用：重建前旧行版本 + 本次外观是否变化，
  // 否则每次保存/提取都把该集版本重置为 1，版本比对漏报「服饰版本变更」。
  const previousRows = query('SELECT project_character_id, name, description, appearance, appearance_version FROM characters WHERE episode_id = ?', [episodeId])
  const previousByMaster = new Map()
  const previousByName = new Map()
  for (const r of previousRows) {
    if (r.project_character_id != null) previousByMaster.set(Number(r.project_character_id), r)
    previousByName.set(assetNameKey(r.name), r)
  }
  transaction(() => {
    execute('DELETE FROM characters WHERE episode_id = ?', [episodeId])
    for (const c of characters) {
      const name = String(c.name || '').trim()
      if (!name) continue
      const incoming = {
        name,
        role: c.role || '配角',
        description: c.description || '',
        appearance: c.appearance || '',
        image_url: c.image_url || c.imageUrl || '',
        audio_url: c.audio_url || c.audioUrl || '',
        // 空=提取未提供（下游 INSERT/createProjectCharacter 均有默认色兜底），
        // 不能在这里预填默认色——否则 overwrite 的 carry 判断失效，用户自定义色被冲掉
        color: c.color || '',
        name_en: c.name_en || c.nameEn || '',
        description_en: c.description_en || c.descriptionEn || '',
        // 刻意用 undefined 表示"本次没提交"：updateProjectCharacter 遇到 undefined 会跳过该列，
        // 抽取保存（allowClear=true）才不会把主档已填的表演档案清成空串；
        // 资产页编辑保存会显式带上该字段（含空串=用户主动清空），行为不变。
        performance_profile: c.performance_profile ?? undefined,
        project_character_id: c.projectCharacterId || c.project_character_id || null,
      }

      // 落库前 IP 锚定（治本闸门）：抽取流程中角色名命中 IP 库时，外观以 IP 为唯一
      // 事实源，LLM 提取的外观（含把白熊猫写成浅棕熊这类错误）一律不采信、不入库。
      const ip = isExtractWrite ? findIpCharacterForName(name) : null
      let master = ip
        ? findMasterForIp(projectId, ip, { id: incoming.project_character_id, name })
        : findProjectCharacter(projectId, { id: incoming.project_character_id, name })

      if (ip) {
        const ipFacts = {
          name: ip.name,
          role: ip.role || '主角',
          description: ip.description || '',
          appearance: ip.appearance || '',
          image_url: ip.image_url || '',
          audio_url: ip.audio_url || '',
          color: ip.color || '#6b9bd1',
        }
        const imageNorm = (u) => String(u || '').split('?')[0]
        const sameBind = master && Number(master.ip_character_id) === ip.id
        const appearanceDrift = !master
          || (master.description || '') !== ipFacts.description
          || (master.appearance || '') !== ipFacts.appearance
          || imageNorm(master.image_url) !== imageNorm(ipFacts.image_url)
        if (!master) {
          // 新 IP 角色：直接按 IP 外观建档、绑定，英文留空待补
          master = createProjectCharacter(projectId, { ...incoming, ...ipFacts, name_en: '', description_en: '' })
          execute('UPDATE project_characters SET ip_character_id = ? WHERE id = ?', [ip.id, master.id])
          master = queryOne('SELECT * FROM project_characters WHERE id = ?', [master.id])
          pendingEnglish.push(master.id)
        } else if (appearanceDrift) {
          // 外观被 LLM 写错：纠正回 IP、绑定，并清空英文外观触发按正确中文重译
          // 【无 assetDescGuard，备案】本处直接 UPDATE 写描述列，未经资产描述可见性否定闸门。
          // 评估为可接受：写入内容是 IP 策展库的可信外观，不是用户手输文本，也不是 LLM 产物。
          // 若要收紧这条路径，从这里入手（判脏则不覆盖 incoming，改为只绑定 + 告警）。
          // 被 IP 覆盖/清掉的原项目主档旧图先补入版本带（未入历史时，裸 URL 去重）便于对照回退，
          // 旧形象/音色 URL 记入 staleFiles 由调用方在写库提交后过引用过滤回收。
          const prevIpDriftImage = String(master.image_url || '')
          const prevIpDriftAudio = String(master.audio_url || '')
          if (prevIpDriftImage && imageNorm(prevIpDriftImage) !== imageNorm(ipFacts.image_url)) {
            const histRows = query("SELECT image_url FROM asset_image_history WHERE asset_type = 'character' AND asset_id = ?", [master.id])
            if (!histRows.some((h) => imageNorm(h.image_url) === imageNorm(prevIpDriftImage))) {
              execute(
                'INSERT INTO asset_image_history (asset_type, asset_id, image_url, description, source, instruction) VALUES (?, ?, ?, ?, ?, ?)',
                ['character', master.id, imageNorm(prevIpDriftImage), String(master.description || ''), 'initial', 'IP 锚定前历史形象']
              )
            }
            staleFiles.push(prevIpDriftImage)
          }
          if (prevIpDriftAudio && imageNorm(prevIpDriftAudio) !== imageNorm(ipFacts.audio_url)) staleFiles.push(prevIpDriftAudio)
          const prevMasterNameBeforeIp = String(master.name || '')
          execute(
            `UPDATE project_characters
               SET ip_character_id=?, name=?, role=?, description=?, appearance=?, image_url=?,
                    audio_url=?, color=?, name_en=?, description_en=?, description_en_source_fp='', updated_at=CURRENT_TIMESTAMP
             WHERE id=?`,
            [ip.id, ipFacts.name, ipFacts.role, ipFacts.description, ipFacts.appearance,
              ipFacts.image_url, ipFacts.audio_url, ipFacts.color, '', '', master.id]
          )
          master = queryOne('SELECT * FROM project_characters WHERE id = ?', [master.id])
          // 与主档改名（projectCharacters PUT）同口径：IP 纠正覆盖主档后同步全部绑定集级行，
          // 避免其它集 DB 行还是旧描述/旧名而读侧 mergeMaster 展示新主档名、分镜 shots 又指旧名；
          // 若主档名也被改成 IP 规范名，对绑定过该主档的全部集（含本集，幂等）按主档 ID 传播分镜引用。
          syncProjectCharacterToEpisodes(master.id)
          if (prevMasterNameBeforeIp && prevMasterNameBeforeIp !== ipFacts.name) {
            const epIds = new Set([Number(episodeId)])
            for (const r of query('SELECT DISTINCT episode_id FROM characters WHERE project_character_id = ?', [master.id])) epIds.add(Number(r.episode_id))
            for (const eid of epIds) {
              propagateAssetRename(eid, { kind: 'character', assetId: master.id, oldName: prevMasterNameBeforeIp, newName: ipFacts.name })
            }
          }
          pendingEnglish.push(master.id)
        } else if (!sameBind) {
          // 外观正确但未绑定：只回填绑定，保留已有（正确的）英文
          execute('UPDATE project_characters SET ip_character_id=?, updated_at=CURRENT_TIMESTAMP WHERE id=?', [ip.id, master.id])
          master = queryOne('SELECT * FROM project_characters WHERE id = ?', [master.id])
        }
        // 已绑定且外观一致：外观保持 IP，incoming 一律不覆盖，无需动作
      } else if (!master) {
        // 编辑保存（非提取）同样只信中文：不接受前端回传的旧英文，英文留空由 ensureCharactersEnglish 补齐。
        master = createProjectCharacter(projectId, isExtractWrite ? incoming : { ...incoming, name_en: '', description_en: '' })
      } else if (isExtractWrite) {
        if (mergeStrategy === 'overwrite') {
          // 提取值覆盖主设定（含清空），并同步到所有引用集。
          // 提取契约给不出 image_url/audio_url（用户出图/配音资产）、color（UI 分配）、
          // appearance（IP 锚定链路在写）——空串按 allowClear 写回会把参考图等
          // 全部清空（与 staleAssets「图保留 + 提示重出」的设计矛盾），一律沿用主档现值。
          const carry = {}
          for (const f of ['image_url', 'audio_url', 'color', 'appearance']) {
            if (!incoming[f] && master[f]) carry[f] = master[f]
          }
          master = updateProjectCharacter(master.id, { ...incoming, ...carry }, { allowClear: true })
          syncProjectCharacterToEpisodes(master.id)
        } else {
          // 默认 preserve：只补主设定上的空字段，非空一律不覆盖
          const fill = {}
          for (const f of ['image_url', 'audio_url', 'description', 'appearance', 'name_en']) {
            if (!master[f] && incoming[f]) fill[f] = incoming[f]
          }
          // 分别补空不能把新提取英文配给被保留的旧中文；只接纳完整中文源一致的英文。
          const effectiveSourceFp = charDescSourceFp({ ...master, ...fill })
          if (!master.description_en && incoming.description_en && effectiveSourceFp
            && charDescSourceFp(incoming) === effectiveSourceFp) {
            fill.description_en = incoming.description_en
          }
          if (Object.keys(fill).length) {
            master = updateProjectCharacter(master.id, fill)
            syncProjectCharacterToEpisodes(master.id)
          }
        }
      } else {
        // 编辑保存：英文是派生数据，不接受前端回传的旧英文直接覆写中文源指纹。只 patch 调用方实际提交的键——
        // 未提交的字段（如补建调用方只传 { name }）绝不能用 '' 当「主动清空」去抹掉共享主档的参考图/音色/描述
        // 并经 syncProjectCharacterToEpisodes 清空其它集；显式传 '' 的字段仍按 allowClear 清空（表单清空调语义不变）。
        const prevImageUrl = String(master.image_url || '')
        const prevAudioUrl = String(master.audio_url || '')
        const prevDescription = String(master.description || '')
        const masterPatch = { performance_profile: incoming.performance_profile }
        for (const [col, altKey] of [
          ['name', null], ['role', null], ['description', null], ['appearance', null],
          ['image_url', 'imageUrl'], ['audio_url', 'audioUrl'], ['color', null],
        ]) {
          if (c[col] !== undefined || (altKey && c[altKey] !== undefined)) masterPatch[col] = incoming[col]
        }
        master = updateProjectCharacter(master.id, masterPatch, { allowClear: true })
        syncProjectCharacterToEpisodes(master.id)
        // 批量编辑保存显式改写形象：补版本带（旧图初始版 + 新图留存），旧图文件候选交引用过滤；
        // 音色无版本带，旧文件直接进回收候选（仍被其它角色/主档/IP 引用时过滤保护保留）。
        const normSavedUrl = (u) => String(u || '').split('?')[0]
        const nextImageUrl = String(master?.image_url || '')
        const nextAudioUrl = String(master?.audio_url || '')
        if (prevImageUrl && normSavedUrl(prevImageUrl) !== normSavedUrl(nextImageUrl)) {
          staleFiles.push(prevImageUrl)
        }
        if (normSavedUrl(prevImageUrl) !== normSavedUrl(nextImageUrl)) {
          const histRows = query("SELECT image_url FROM asset_image_history WHERE asset_type = 'character' AND asset_id = ?", [master.id])
          if (prevImageUrl && !histRows.some((h) => normSavedUrl(h.image_url) === normSavedUrl(prevImageUrl))) {
            execute(
              'INSERT INTO asset_image_history (asset_type, asset_id, image_url, description, source, instruction) VALUES (?, ?, ?, ?, ?, ?)',
              ['character', master.id, normSavedUrl(prevImageUrl), prevDescription, 'initial', '历史版本']
            )
          }
          if (normSavedUrl(nextImageUrl) && !histRows.some((h) => normSavedUrl(h.image_url) === normSavedUrl(nextImageUrl))) {
            execute(
              'INSERT INTO asset_image_history (asset_type, asset_id, image_url, description, source, instruction) VALUES (?, ?, ?, ?, ?, ?)',
              ['character', master.id, normSavedUrl(nextImageUrl), String(master.description || ''), 'upload', '编辑保存换图']
            )
          }
        }
        if (prevAudioUrl && normSavedUrl(prevAudioUrl) !== normSavedUrl(nextAudioUrl)) staleFiles.push(prevAudioUrl)
      }

      const effective = master || incoming
      const english = resolveCharacterDescriptionEnglish(master || {
        ...incoming, description_en_source_fp: incoming.description_en ? charDescSourceFp(incoming) : '',
      })
      const previous = (master?.id != null ? previousByMaster.get(Number(master.id)) : null)
        || previousByName.get(assetNameKey(effective.name))
      const appearanceChanged = Boolean(previous)
        && ((previous.description || '') !== (effective.description || '')
          || (previous.appearance || '') !== (effective.appearance || ''))
      const appearanceVersion = previous
        ? Math.max(1, Number(previous.appearance_version) || 1) + (appearanceChanged ? 1 : 0)
        : 1
      execute(
        'INSERT INTO characters (episode_id, name, role, description, appearance, image_url, color, audio_url, project_character_id, name_en, description_en, description_en_source_fp, performance_profile, appearance_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
          episodeId,
          effective.name,
          effective.role || '配角',
          effective.description || '',
          effective.appearance || '',
          effective.image_url || '',
          effective.color || '#6b9bd1',
          effective.audio_url || '',
          master?.id ?? null,
          effective.name_en || '',
          english.descriptionEn,
          english.sourceFp,
          // 主档优先（effective 已是 master || incoming）：主档没填时保住集级行自己填的
          effective.performance_profile || incoming.performance_profile || '',
          appearanceVersion,
        ]
      )
    }
  })
  return { risk: false, pendingEnglish, staleFiles }
}

// 存量项目角色的 IP 锚定 reconcile：对名字命中 IP 但未绑定 / 外观漂移的 master，
// 自动绑定并以 IP 外观纠正（修复历史错误数据，如白熊猫被错写成浅棕熊），
// 返回需重译英文的 masterIds。不改动未命中 IP 的原创角色；幂等，无漂移即零写入。
export function reconcileProjectCharactersToIp(projectId) {
  if (!projectId) return { fixed: 0, pendingEnglish: [] }
  const pendingEnglish = []
  let fixed = 0
  const imageNorm = (u) => String(u || '').split('?')[0]
  for (const master of query('SELECT * FROM project_characters WHERE project_id = ? ORDER BY id', [projectId])) {
    const ip = findIpCharacterForName(master.name)
    if (!ip) continue
    const sameBind = Number(master.ip_character_id) === ip.id
    const drift = (master.description || '') !== (ip.description || '')
      || (master.appearance || '') !== (ip.appearance || '')
      || imageNorm(master.image_url) !== imageNorm(ip.image_url)
    if (sameBind && !drift) continue
    if (drift) {
      // 外观漂移：绑定（如需）+ 纠正为 IP 外观 + 清英文触发重译
      // 【无 assetDescGuard，备案】同上：写入源为 IP 策展外观，评估为可接受，不做判定。
      execute(
        `UPDATE project_characters
           SET ip_character_id=?, role=?, description=?, appearance=?, image_url=?, audio_url=?,
                color=?, name_en=?, description_en=?, description_en_source_fp='', updated_at=CURRENT_TIMESTAMP
         WHERE id=?`,
        [ip.id, ip.role || master.role, ip.description || '', ip.appearance || '',
          ip.image_url || '', ip.audio_url || master.audio_url, ip.color || master.color,
          '', '', master.id]
      )
      pendingEnglish.push(master.id)
    } else {
      // 外观正确但未绑定：只回填绑定，保留已有英文
      execute('UPDATE project_characters SET ip_character_id=?, updated_at=CURRENT_TIMESTAMP WHERE id=?', [ip.id, master.id])
    }
    fixed++
    syncProjectCharacterToEpisodes(master.id)
  }
  return { fixed, pendingEnglish }
}

export function countEpisodeUsage(projectId) {
  if (!projectId) return new Map()
  const rows = query(
    `SELECT pc.id AS master_id, COUNT(DISTINCT c.episode_id) AS episodes, COUNT(c.id) AS rows_count
     FROM project_characters pc
     LEFT JOIN characters c ON c.project_character_id = pc.id
     WHERE pc.project_id = ?
     GROUP BY pc.id`,
    [projectId]
  )
  return new Map(rows.map((r) => [r.master_id, { episodes: r.episodes || 0, rows: r.rows_count || 0 }]))
}
