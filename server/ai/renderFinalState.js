// 末帧状态结构化渲染器（P1 第一刀 · 2026-11-09）
// ---------------------------------------------------------------------------
// 定位：末帧实体状态的【单一事实源】是结构化数组 finalState（LLM 只输出它），
// world_state_out / world_state_out_en / final_frame 三列全部由本模块确定性渲染——
// 一致性由构造保证（同源渲染），不再靠词表对账 + 锚点自愈事后追。
//
// 设计口径（与现有链路的对齐点，改任何一侧都要同步核）：
//   - side/posture/facing 枚举值与 stateAnchorRequirements 的锚名同源
//     （frame-left/right/center、standing/seated/…），渲染文本天然包含对应锚词，
//     FINAL_FRAME_STATE_MISMATCH / computeFinalFrameAnchorPatch 对渲染产物恒通过；
//   - 中文渲染「面向/背对」前缀会被 stateAnchorRequirements 的方向语境剥离正则
//     剥掉，朝向不误触发位置锚（validator:301 同口径）；
//   - zh/en 逐条目同构渲染（含 offscreen 条目两侧都渲染），pairingOk 恒真——
//     修复 ep47 镜 1-4「中文 2 条（含画面外）、英文 1 条」导致自愈放弃的结构性缺口；
//   - 角色英文名由调用方传入 nameEnOf（资产库 name→name_en）；无英文名的角色
//     保留中文名（finalFrameHasUndeclaredChinese 允许已声明资产名，同口径）。
//
// 边界：本模块是纯函数（无 DB / 无 LLM / 无 config），供三条生产路径复用。
// 初末态同构扩展支撑位置、卧姿与遮挡；只渲染明确登记的事实，未知值保持省略。

import { STATE_SIDES, STATE_POSTURES, validateStateEntries, normalizeLocationRefs, locationRefKey, parseStateArray, stateValue, occlusionState } from '../../shared/storyboardState.js'

export const FINAL_STATE_SIDES = STATE_SIDES
export const FINAL_STATE_POSTURES = STATE_POSTURES
export const FINAL_STATE_FACINGS = ['camera', 'away', 'left', 'right']

// 输出格式与本文件校验枚举同源，示例是合法单值，不能把枚举说明塞入 JSON 值。
export function finalStateOutputRule() {
  return `finalState 必须是数组，逐角色一条，覆盖本镜 characters。每条包含 name 和 side；画内条目必须包含 posture。name 取资产清单内角色名；side 从 ${FINAL_STATE_SIDES.join('、')} 中选一个；posture 从 ${FINAL_STATE_POSTURES.join('、')} 中选一个；facing 从 ${FINAL_STATE_FACINGS.join('、')} 或本镜另一角色名中选一个；holding 取资产清单内道具名或 JSON null。所有枚举必须按实际末帧选一个值，不能填选项串。
两种互斥形态的独立合法示例（不能给同一角色同时登记两条，按实际末帧选择）：画内条目 {"name":"角色名","side":"frame-center","posture":"standing","facing":"camera","holding":null}；画外条目 {"name":"角色名","side":"offscreen"}。画外可保留已确认的物理姿态/支撑/持物/实体覆盖，但不因此把角色画入镜头。站姿示例仅说明格式，不得把躺卧等实际姿态改成站姿。${stateDetailOutputRule()}`
}

export function stateDetailOutputRule() {
  return '只登记已知事实：supportRef={sourceSceneId,localKey} 必须引用本场 locationRefs；lyingPose 从 supine/prone/left_side/right_side 选择实际卧姿。连续世界中物理字段省略表示沿用已确认值，没有历史事实时才是未知；明确解除支撑/持物/覆盖用 null，动作声明改变的字段必须给结束新值。遮挡使用同一 occludedBy 对象内的两项：physicalCover 是实体持续覆盖，viewOccluder 是本镜视线遮挡，两者可并存、各自用 null 明确解除。每项引用为 {kind:"prop"或"character",name:"资产名"}，或 {kind:"location",sourceSceneId,localKey}；不能从物名猜类别。physicalCover 同时用 coveredParts:["英文部位ID"] 登记已确认实际覆盖的部位，只写资产及本段已明确的部位，不编造身体结构；范围未知时省略并待复核，不从 visibleParts 反推补全。覆盖者和覆盖范围都持续到动作明确改变，范围改变同样声明 occludedBy 的 stateChanges。physicalCover 省略不抹已知覆盖；viewOccluder 不跨镜继承。visibleParts 是本时刻可见部位英文标识数组，不能与同一ID的 coveredParts 重叠；完全被挡用 [] 并登记有效遮挡。side/facing/visibleParts 随本镜取景确定，不机械复制上镜。旧式 occludedBy 保持未知类别、待核对，不自动升级。有画内片段但末尾仅露耳朵时整镜仍可为 full。'
}

export function initialStateOutputRule() {
  return 'initialState 为与本次 finalState 完全同构的数组，逐角色登记本镜 t=0 已成立的状态，字段、枚举、支撑引用与遮挡格式均复用下方 finalState 契约。它是开场状态唯一结构源，不把动作结果提前写入，也不从末态反推缺失的首态；未知细节省略，初末态允许相同。'
}

export function locationRefsOutputRule() {
  return 'locationRefs 是本分镜场次使用的局部位置目录，每条为 {sourceSceneId,localKey,labelZh,labelEn,evidence}，sourceSceneId 引用当前集真实场景资产ID，localKey在同一来源资产内稳定，labelZh/labelEn是该位置的中英文标签，evidence必须是源场景或当前剧本中的原文证据。sourceFingerprint由平台根据真实资产补入，不得编造。目录只登记实际需要引用的支撑位置，不重建空间组、灯光或房间布局；缺证据时不登记、不伪造supportRef。'
}

const SIDE_ZH = { 'frame-left': '画面左', 'frame-right': '画面右', 'frame-center': '画面中央', 'offscreen': '画面外' }
const POSTURE_ZH = { standing: '站姿', seated: '坐姿', kneeling: '跪姿', prone: '趴卧', lying: '躺卧' }
const FACING_ZH = { camera: '面向镜头方向', away: '背对镜头', left: '面向左侧', right: '面向右侧' }
// finalFrame 的姿态谓语：standing 用主动态 stands，其余用静态描述
const POSTURE_EN_PREDICATE = {
  standing: (s) => `${s} stands`,
  seated: (s) => `${s} is seated`,
  kneeling: (s) => `${s} kneels`,
  prone: (s) => `${s} lies face down`,
  lying: (s) => `${s} lies`,
}
const FACING_EN = { camera: 'facing the camera', away: 'with its back to the camera', left: 'facing left', right: 'facing right' }

/**
 * 结构断言（error 级判据，零误报——枚举与集合比对，不做文本反推）。
 * @param {Array} entries LLM 输出的 finalState 数组
 * @param {{characters?: string[]}} opts 本镜 characters 数组（在场覆盖校验用）
 * @returns {string[]} 错误列表；空数组 = 结构合法
 */
export function normalizeFinalStateEntries(entries) {
  if (!Array.isArray(entries)) return entries
  return entries.map((entry) => {
    if (!entry || typeof entry !== 'object') return entry
    const holding = entry.holding
    if (holding === 'null' || holding === '无' || holding === '') return { ...entry, holding: null }
    return entry
  })
}

export function validateFinalState(entries, { characters = [], knownCharacters = null, locationRefs = [], knownProps = null } = {}) {
  const errors = []
  if (!Array.isArray(entries) || (!entries.length && characters.length)) {
    return ['finalState 必须是数组，且覆盖本镜 characters']
  }
  const seen = new Set()
  entries.forEach((e, i) => {
    const label = `finalState[${i}]`
    if (!e || typeof e !== 'object') { errors.push(`${label} 必须是对象`); return }
    const name = String(e.name || '').trim()
    if (!name) errors.push(`${label}.name 不能为空`)
    else if (seen.has(name)) errors.push(`${label}.name「${name}」重复登记`)
    else seen.add(name)
    if (!FINAL_STATE_SIDES.includes(e.side)) errors.push(`${label}.side「${e.side}」非法（合法：${FINAL_STATE_SIDES.join('/')}）`)
    if ((e.side !== 'offscreen' || e.posture != null) && !FINAL_STATE_POSTURES.includes(e.posture)) {
      errors.push(`${label}.posture「${e.posture}」非法（合法：${FINAL_STATE_POSTURES.join('/')}）`)
    }
    if (e.facing != null && e.facing !== '') {
      const offscreenTarget = entries.some((entry) => entry?.side === 'offscreen' && entry?.name === e.facing && knownCharacters?.has(e.facing))
      const ok = FINAL_STATE_FACINGS.includes(e.facing) || characters.includes(e.facing) || offscreenTarget
      if (!ok) errors.push(`${label}.facing「${e.facing}」非法（合法：${FINAL_STATE_FACINGS.join('/')} 或本镜角色名）`)
    }
  })
  // 在场覆盖：characters 的每个名字都必须登记（画内→side 非 offscreen；画外说话人→offscreen）
  for (const c of characters) {
    const entry = entries.find((e) => String(e?.name || '').trim() === c)
    if (!entry) errors.push(`characters 里的「${c}」未在 finalState 登记（画外者须以 side=offscreen 登记）`)
  }
  // 反向：finalState 里不得出现 characters 之外的名字（防凭空造人）
  const charSet = new Set(characters)
  for (const e of entries) {
    const name = String(e?.name || '').trim()
    if (name && !charSet.has(name) && !(e.side === 'offscreen' && knownCharacters?.has(name))) errors.push(`finalState 的「${name}」不在本镜 characters 或合法画外登记里`)
  }
  const detailCodes = new Set(['STATE_HOLDING_INVALID', 'STATE_SUPPORT_UNRESOLVED', 'STATE_LYING_POSE_INVALID', 'STATE_VISIBLE_PARTS_INVALID', 'STATE_OCCLUDER_MISSING', 'STATE_OCCLUDER_INVALID', 'STATE_COVERAGE_PARTS_INVALID', 'STATE_COVERED_PART_VISIBLE'])
  for (const error of validateStateEntries(entries, { characters, knownCharacters, locationRefs, knownProps }).errors) if (detailCodes.has(error.code)) errors.push(error.message)
  // frame-left/right只是画面区域，不是精确坐标；相同区域/朝向不能证明重叠。
  return errors
}

/**
 * 渲染三视图（zh = world_state_out；en = world_state_out_en；finalFrame = final_frame）。
 * @param {Array} entries 已通过 validateFinalState 的结构数组
 * @param {{nameEnOf?: (zh: string) => string, light?: string}} opts
 *        nameEnOf：中文角色名→英文名（缺省保留中文名）；light：镜级光位英文短语（透传追加）
 */
export function renderFinalStateViews(entries, { nameEnOf = (n) => n, light = '', locationRefs = [] } = {}) {
  const list = Array.isArray(entries) ? entries : []
  const refs = new Map(normalizeLocationRefs(locationRefs).refs.map((entry) => [locationRefKey(entry), entry]))
  const poseZh = { supine: '仰卧', prone: '俯卧', left_side: '左侧卧', right_side: '右侧卧' }
  const poseEn = { supine: 'lying on its back', prone: 'lying on its front', left_side: 'lying on its left side', right_side: 'lying on its right side' }
  const details = (e, english) => {
    const parts = [], support = refs.get(locationRefKey(e.supportRef))
    if (support) parts.push(english ? `supported on ${support.labelEn}` : `支撑于${support.labelZh}`)
    if (e.lyingPose) parts.push(english ? poseEn[e.lyingPose] : poseZh[e.lyingPose])
    if (Array.isArray(e.visibleParts) && e.visibleParts.length) parts.push(english ? `only its ${e.visibleParts.map((part) => part.replace(/_/g, ' ')).join(' and ')} visible` : `仅露出${e.visibleParts.join('、')}`)
    const occlusion = occlusionState(e.occludedBy)
    for (const [scope, ref] of [['legacy', occlusion.legacy], ['physical', occlusion.physicalCover], ['view', occlusion.viewOccluder]]) {
      if (!ref) continue
      const location = ref.kind === 'location' ? refs.get(locationRefKey(ref)) : null
      const cover = location ? (english ? location.labelEn : location.labelZh) : english ? nameEnOf(ref.name) : ref.name
      if (scope === 'physical') {
        const covered = Array.isArray(ref.coveredParts) ? ref.coveredParts : []
        parts.push(english ? covered.length ? `with ${cover} physically covering its ${covered.map((part) => part.replace(/_/g, ' ')).join(' and ')}` : `with the physical covering by ${cover} maintained`
          : covered.length ? `由${cover}持续覆盖${covered.join('、')}` : `维持由${cover}实体覆盖`)
      }
      else if (scope === 'view') parts.push(english ? `occluded in this view by ${cover}` : `本镜视线由${cover}遮挡`)
      else parts.push(english ? `${Array.isArray(e.visibleParts) && !e.visibleParts.length ? 'fully' : 'otherwise'} occluded by ${cover}` : `由${cover}遮挡${Array.isArray(e.visibleParts) && !e.visibleParts.length ? '全身' : '其余部分'}`)
    }
    return parts.filter(Boolean)
  }
  const zh = list.map((e) => {
    const name = String(e.name || '').trim()
    if (e.side === 'offscreen') return `@${name}：画面外`
    const parts = [SIDE_ZH[e.side] || e.side, POSTURE_ZH[e.posture] || '']
    if (e.facing) parts.push(FACING_ZH[e.facing] || `面向${e.facing}`)
    if (e.holding) parts.push(`手持${e.holding}`)
    parts.push(...details(e, false))
    return `@${name}：${parts.filter(Boolean).join('·')}`
  }).join('；')

  const en = list.map((e) => {
    const enName = nameEnOf(String(e.name || '').trim())
    if (e.side === 'offscreen') return `${enName} is offscreen.`
    const pos = e.side === 'frame-center' ? 'at the center of the frame' : `at ${e.side.replace('frame-', 'frame ')}`
    const parts = [pos, (POSTURE_ZH[e.posture] && e.posture) || '']
    if (e.facing) parts.push(FACING_EN[e.facing] || `facing ${nameEnOf(e.facing)}`)
    if (e.holding) parts.push(`holding the ${nameEnOf(String(e.holding).trim())}`)
    parts.push(...details(e, true))
    return `${enName} is ${parts.filter(Boolean).join(', ')}.`
  }).join(' ')

  const finalFrame = (() => {
    const sentences = list.map((e) => {
      const enName = nameEnOf(String(e.name || '').trim())
      if (e.side === 'offscreen') return `${enName} is offscreen.`
      const predicate = (POSTURE_EN_PREDICATE[e.posture] || POSTURE_EN_PREDICATE.standing)(enName)
      const pos = e.side === 'frame-center' ? 'at the center of the frame' : `at ${e.side.replace('frame-', 'frame ')}`
      const tail = [
        e.facing ? (FACING_EN[e.facing] || `facing ${nameEnOf(e.facing)}`) : '',
        e.holding ? `holding the ${nameEnOf(String(e.holding).trim())}` : '',
        ...details(e, true),
      ].filter(Boolean).join(', ')
      return `${predicate} ${pos}${tail ? `, ${tail}` : ''}.`
    })
    const lightPhrase = String(light || '').trim()
    if (lightPhrase) {
      const normalized = /[.。]\s*$/.test(lightPhrase) ? lightPhrase.trim() : `${lightPhrase.trim()}.`
      // 首字母大写（透传短语可能是小写开头）
      sentences.push(normalized.charAt(0).toUpperCase() + normalized.slice(1))
    }
    return `The final frame: ${sentences.join(' ')}`.replace(/\s+/g, ' ').trim()
  })()

  return { zh, en, finalFrame }
}

export function renderInitialStateViews(entries, options = {}) {
  const { zh, en } = renderFinalStateViews(entries, options)
  return { zh, en }
}

export function renderStoryboardInitialStates(storyboard, { nameEnOf = (n) => n, isKnownCharacter = null, knownProps = null, locationRefs = [] } = {}) {
  let rendered = 0, skipped = 0
  const skippedShots = []
  for (const scene of storyboard?.scenes || []) for (const segment of Array.isArray(scene.segments) && scene.segments.length ? scene.segments : [{ shots: scene.shots || [] }]) for (const shot of segment.shots || []) {
    const parsed = parseStateArray(stateValue(shot, 'initial'))
    if (parsed.status === 'missing') continue
    const knownCharacters = typeof isKnownCharacter === 'function' ? new Set(parsed.entries.map((e) => e?.name).filter(isKnownCharacter)) : null
    const directory = scene.locationRefs ?? scene.location_refs_json ?? locationRefs
    const result = validateStateEntries(stateValue(shot, 'initial'), { phase: 'initial', characters: shot.characters || [], knownCharacters, knownProps, locationRefs: directory })
    if (result.errors.length) {
      skipped++; skippedShots.push({ shotNumber: String(shot.shotNumber || ''), reason: 'invalid', errors: result.errors.map((e) => e.message) }); continue
    }
    const views = renderInitialStateViews(result.entries, { nameEnOf, locationRefs: directory })
    shot.initial_state_json = JSON.stringify(result.entries)
    shot.initialStateJson = shot.initial_state_json
    shot.worldStateIn = views.zh
    shot.worldStateInEn = views.en
    delete shot.initialState
    rendered++
  }
  return { rendered, skipped, skippedShots }
}

/**
 * 整树遍历渲染（P1 第二刀 · 主生成路径）：对 LLM 输出的 scenes 树逐镜处理 finalState。
 * 结构合法 → 渲染三列 + final_state_json 落库字段；
 * 结构非法或未输出 → 保留 LLM 手写三列（旧链路兜底，不炸流程；词表机检/告警链兜底）。
 * @returns {{ rendered: number, skipped: number, skippedShots: Array<{shotNumber: string, reason: 'missing'|'invalid'|'legacy', errors: string[]}> }}
 *          Fix1（2026-11-10）：skippedShots 携带 errors（validateFinalState 的枚举断言错误），
 *          供调用方构造定向重试提示；reason 补 legacy（未输出结构但手写了旧字段——
 *          同样是契约失手，调用方据此决定重试，不再静默走旧链路）。
 */
export function renderStoryboardFinalStates(storyboard, { nameEnOf = (n) => n, isKnownCharacter = null, knownProps = null, locationRefs = [] } = {}) {
  const scenes = Array.isArray(storyboard?.scenes) ? storyboard.scenes : []
  let rendered = 0
  let skipped = 0
  const skippedShots = []
  for (const scene of scenes) {
    for (const seg of Array.isArray(scene?.segments) && scene.segments.length ? scene.segments : [{ shots: scene.shots || [] }]) {
      for (const shot of Array.isArray(seg?.shots) ? seg.shots : []) {
        if (!shot || typeof shot !== 'object') continue
        if (Array.isArray(shot.finalState)) shot.finalState = normalizeFinalStateEntries(shot.finalState)
        if (!Array.isArray(shot.finalState) || (!shot.finalState.length && (shot.characters || []).length)) {
          const handWso = String(shot.worldStateOut ?? shot.world_state_out ?? '').trim()
          if (!handWso) {
            skipped++
            // 未输出 finalState 且手写 wso 也缺 → 末帧中文静默缺失（出片缺约束），必须可见
            skippedShots.push({
              shotNumber: String(shot.shotNumber || ''),
              reason: 'missing',
              errors: ['未输出 finalState 结构数组，且手写 worldStateOut 也缺失——末帧无任何约束'],
            })
          } else {
            skipped++
            // 契约失手但旧链路有兜底文本：仍记 skip（reason=legacy）——静默降级必须可见，
            // 且调用方可据此定向重试让结构路径成功
            skippedShots.push({
              shotNumber: String(shot.shotNumber || ''),
              reason: 'legacy',
              errors: ['未按契约输出 finalState 结构数组（手写了旧字段 worldStateOut）'],
            })
          }
          continue
        }
        const characters = Array.isArray(shot.characters)
          ? shot.characters.map((c) => String(c || '').trim()).filter(Boolean)
          : []
        // 治本（2026-11-13）：finalState 是末帧真实画面，其角色是比 characters 更可信的在场
        // 证据；characters 是计划/LLM 声明，过肩镜常漏报虚化前景角色，反向校验会误判为
        // 「凭空造人」而整镜末帧渲染被跳过。把 finalState 里资产清单内的合法角色补入
        // characters（防凭空造人仍由 isKnownCharacter 拦住资产清单外角色），双向校验与
        // 出片提示词才一致。
        if (typeof isKnownCharacter === 'function' && Array.isArray(shot.finalState)) {
          const declared = new Set(characters)
          const added = []
          for (const e of shot.finalState) {
            const name = String(e?.name || '').trim()
            if (name && e.side !== 'offscreen' && !declared.has(name) && isKnownCharacter(name)) {
              declared.add(name)
              added.push(name)
            }
          }
          if (added.length) {
            shot.characters = [...(Array.isArray(shot.characters) ? shot.characters : []), ...added]
            characters.push(...added)
          }
        }
        const knownCharacters = new Set(shot.finalState.map((entry) => entry?.name).filter((name) => typeof isKnownCharacter === 'function' && isKnownCharacter(name)))
        const directory = scene.locationRefs ?? scene.location_refs_json ?? locationRefs
        const structureErrors = validateFinalState(shot.finalState, { characters, knownCharacters, knownProps, locationRefs: directory })
        if (structureErrors.length) {
          skipped++
          skippedShots.push({ shotNumber: String(shot.shotNumber || ''), reason: 'invalid', errors: structureErrors })
          continue
        }
        const views = renderFinalStateViews(shot.finalState, {
          nameEnOf,
          light: String(shot.finalLight || '').trim(),
          locationRefs: directory,
        })
        shot.worldStateOut = views.zh
        shot.worldStateOutEn = views.en
        shot.finalFrame = views.finalFrame
        shot.final_state_json = JSON.stringify(shot.finalState)
        shot.finalStateJson = shot.final_state_json
        delete shot.finalState
        delete shot.finalLight
        rendered++
      }
    }
  }
  return { rendered, skipped, skippedShots }
}
