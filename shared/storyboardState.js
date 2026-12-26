// 初末态共用契约；只比较显式结构，不从剧名、动作词或身体部位词猜测事实。
export const STATE_SIDES = Object.freeze(['frame-left', 'frame-right', 'frame-center', 'offscreen'])
export const STATE_POSTURES = Object.freeze(['standing', 'seated', 'kneeling', 'prone', 'lying'])
export const LYING_POSES = Object.freeze(['supine', 'prone', 'left_side', 'right_side'])
export const STATE_CHANGE_FIELDS = Object.freeze(['posture', 'supportRef', 'lyingPose', 'visibleParts', 'occludedBy', 'holding'])
export const STATE_CHANGE_FIELD_LABELS = Object.freeze({ posture: '姿态', supportRef: '支撑位置', lyingPose: '卧姿', visibleParts: '可见部位', occludedBy: '遮挡对象', holding: '持物' })
export const PHYSICAL_STATE_FIELDS = Object.freeze(['posture', 'supportRef', 'lyingPose', 'holding'])
const clean = (v) => String(v ?? '').trim()
const owns = (v, key) => !!v && Object.prototype.hasOwnProperty.call(v, key)
const issue = (code, message, field) => ({ code, message, ...(field ? { field } : {}) })
const canonical = (v) => {
  if (Array.isArray(v)) return v.map(canonical).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])]))
  return v
}
const equal = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b))

// 旧引用没有声明持续性，不能按资产名猜成实体覆盖或本镜视线遮挡。
export function occlusionState(value) {
  const object = value && typeof value === 'object' && !Array.isArray(value) ? value : null
  return {
    legacy: object?.kind ? object : null,
    physicalKnown: value === null || (owns(object, 'physicalCover') && object.physicalCover !== undefined),
    physicalCover: value === null ? null : object?.physicalCover,
    viewKnown: value === null || (owns(object, 'viewOccluder') && object.viewOccluder !== undefined),
    viewOccluder: value === null ? null : object?.viewOccluder,
  }
}

export function occlusionReferences(value) {
  const state = occlusionState(value)
  return [state.legacy, state.physicalCover, state.viewOccluder].filter((ref) => ref && typeof ref === 'object')
}

// 物理账本只存实体事实；没有 side/facing/visibleParts/本镜视线遮挡。
export function physicalStateOf(entry = {}) {
  const state = { name: entry.name }
  for (const field of PHYSICAL_STATE_FIELDS) if (owns(entry, field) && entry[field] !== undefined) state[field] = entry[field]
  const cover = occlusionState(entry.occludedBy)
  if (cover.physicalKnown) state.occludedBy = { physicalCover: cover.physicalCover }
  if (state.posture && !['lying', 'prone'].includes(state.posture)) delete state.lyingPose
  return state
}

function stateChangeSets(shot) {
  const read = (value) => { if (typeof value !== 'string') return value; try { return JSON.parse(value) } catch { return null } }
  const intent = read(shot.actionIntent ?? shot.action_intent_json)
  const timing = read(shot.timingPlan ?? shot.timing_plan_json)
  return { intent, timing, sets: [normalizeStateChanges(intent?.stateChanges), ...(Array.isArray(timing?.events) ? timing.events : []).map((event) => normalizeStateChanges(event?.stateChanges))] }
}

// 返回有效首末态，不修改输入；仅补已确认且没有动作声明改变的物理事实。
export function resolveShotStateEntries(shot = {}, { previousShot = null, continuousWorld = false } = {}) {
  const initial = parseStateArray(stateValue(shot, 'initial')), final = parseStateArray(stateValue(shot, 'final'))
  const before = continuousWorld ? parseStateArray(stateValue(previousShot || {}, 'final')).entries : []
  const { sets } = stateChangeSets(shot), changes = sets.flatMap((set) => set.changes), errors = [], warnings = []
  const inherit = (entry, known, phase) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry
    const result = { ...entry }
    const changed = (field) => phase === 'final' && changes.some((change) => change.name === entry.name && change.fields.includes(field))
    for (const field of PHYSICAL_STATE_FIELDS) {
      if (field === 'lyingPose' && result.posture && !['lying', 'prone'].includes(result.posture) && !owns(result, field)) continue
      if (owns(result, field) && result[field] !== undefined) continue
      if (changed(field)) errors.push(issue('STATE_CHANGE_VALUE_MISSING', `角色 ${entry.name} 声明改变 ${field}，结束状态必须给出新值；明确解除用 null`, 'finalState'))
      else if (owns(known, field) && known[field] !== undefined) result[field] = known[field]
    }
    const cover = occlusionState(result.occludedBy), previousCover = occlusionState(known?.occludedBy)
    if (phase === 'initial' && previousCover.legacy && !cover.physicalKnown && !cover.legacy) warnings.push(issue('STATE_OCCLUSION_SCOPE_UNKNOWN', `角色 ${entry.name} 的前镜旧遮挡类别尚未核对，无法认定实体覆盖已解除；请核对后登记本镜实体覆盖或明确解除`, 'initialState'))
    if (cover.legacy) {
      // 旧稿的单一遮挡引用没有分类。旧的“无覆盖”不能替这条引用补分类。
      if (changed('occludedBy') && previousCover.physicalCover) errors.push(issue('STATE_CHANGE_VALUE_MISSING', `角色 ${entry.name} 声明改变已有实体覆盖，结束状态须明确 physicalCover 的新值或 null`, 'finalState'))
      else if (previousCover.physicalCover) result.occludedBy = { ...result.occludedBy, physicalCover: previousCover.physicalCover }
    } else if (!cover.physicalKnown && previousCover.physicalKnown) {
      if (changed('occludedBy')) errors.push(issue('STATE_CHANGE_VALUE_MISSING', `角色 ${entry.name} 声明改变已有实体覆盖，结束状态须明确 physicalCover 的新值或 null`, 'finalState'))
      else result.occludedBy = { ...(result.occludedBy && typeof result.occludedBy === 'object' ? result.occludedBy : {}), physicalCover: previousCover.physicalCover }
    }
    // 同一个实体覆盖引用中省略范围，仍沿用已经确认的范围；不靠取景部位反推。
    if (cover.physicalCover && previousCover.physicalCover && !owns(cover.physicalCover, 'coveredParts') && owns(previousCover.physicalCover, 'coveredParts')) {
      const identity = ({ coveredParts, ...ref }) => ref
      if (equal(identity(cover.physicalCover), identity(previousCover.physicalCover))) result.occludedBy = {
        ...result.occludedBy, physicalCover: { ...cover.physicalCover, coveredParts: previousCover.physicalCover.coveredParts },
      }
    }
    return result
  }
  if (initial.status === 'valid') initial.entries = initial.entries.map((entry) => inherit(entry, before.find((old) => old?.name === entry?.name) || {}, 'initial'))
  if (final.status === 'valid') final.entries = final.entries.map((entry) => inherit(entry, initial.entries.find((old) => old?.name === entry?.name) || before.find((old) => old?.name === entry?.name) || {}, 'final'))
  return { initial, final, errors, warnings, changes }
}

export function parseStateArray(raw) {
  const provided = raw !== undefined
  if (raw == null || raw === '') return { status: 'missing', entries: [], provided }
  if (Array.isArray(raw)) return { status: 'valid', entries: raw, provided }
  if (typeof raw === 'string') {
    try { const entries = JSON.parse(raw); if (Array.isArray(entries)) return { status: 'valid', entries, provided } } catch { /* 统一报非法 */ }
  }
  return { status: 'invalid', entries: [], provided }
}

export function stateValue(shot = {}, phase = 'initial') {
  const keys = phase === 'initial' ? ['initialState', 'initialStateJson', 'initial_state_json'] : ['finalState', 'finalStateJson', 'final_state_json']
  for (const key of keys) if (shot[key] !== undefined) return shot[key]
  return undefined
}

export function locationRefKey(ref) {
  return ref && Number.isInteger(Number(ref.sourceSceneId)) && Number(ref.sourceSceneId) > 0 && clean(ref.localKey)
    ? `${Number(ref.sourceSceneId)}:${clean(ref.localKey)}` : ''
}

export function stateLocationRefs(shot = {}) {
  const refs = new Map()
  for (const phase of ['initial', 'final']) for (const entry of parseStateArray(stateValue(shot, phase)).entries) {
    for (const ref of [entry?.supportRef, ...occlusionReferences(entry?.occludedBy).filter((cover) => cover.kind === 'location')]) {
      const key = locationRefKey(ref)
      if (key) refs.set(key, { sourceSceneId: Number(ref.sourceSceneId), localKey: clean(ref.localKey) })
    }
  }
  return [...refs.values()]
}

export function locationRefsForShot(shot = {}, raw = shot.locationRefs ?? shot.location_refs_json) {
  const used = new Set(stateLocationRefs(shot).map(locationRefKey))
  if (!used.size) return { status: 'missing', entries: [] }
  const parsed = parseStateArray(raw)
  if (parsed.status !== 'valid') return { status: parsed.status, entries: [] }
  const entries = normalizeLocationRefs(parsed.entries).refs.filter((entry) => used.has(locationRefKey(entry)))
    .sort((a, b) => locationRefKey(a).localeCompare(locationRefKey(b)))
  return { status: 'valid', entries }
}

export function normalizeLocationRefs(raw) {
  const parsed = parseStateArray(raw), errors = [], refs = [], seen = new Set()
  if (parsed.status === 'invalid') errors.push('locationRefs 必须是数组或有效 JSON 数组')
  for (const value of parsed.entries) {
    const key = locationRefKey(value)
    if (!key) { errors.push('局部位置需要有效 sourceSceneId 与非空 localKey'); continue }
    if (seen.has(key)) { errors.push(`局部位置 ${key} 重复登记`); continue }
    seen.add(key)
    const entry = { sourceSceneId: Number(value.sourceSceneId), localKey: clean(value.localKey), labelZh: clean(value.labelZh), labelEn: clean(value.labelEn), sourceFingerprint: clean(value.sourceFingerprint), evidence: clean(value.evidence) }
    if (!entry.labelZh || !entry.labelEn) errors.push(`局部位置 ${key} 缺少中英文标签`)
    if (/[\u3400-\u9fff]/.test(entry.labelEn)) errors.push(`局部位置 ${key} 的英文标签含中文`)
    if (!entry.evidence) errors.push(`局部位置 ${key} 缺少来源证据`)
    refs.push(entry)
  }
  return { refs, errors }
}

export function normalizeStateChanges(raw) {
  const parsed = parseStateArray(raw), changes = [], errors = []
  if (parsed.status === 'invalid') errors.push('stateChanges 必须是数组')
  for (const entry of parsed.entries) {
    const name = clean(entry?.name)
    const fields = Array.isArray(entry?.fields) ? [...new Set(entry.fields.map(clean))] : []
    if (!name || !fields.length || fields.some((f) => !STATE_CHANGE_FIELDS.includes(f))) {
      errors.push('状态变化需要角色 name 及有效 fields 数组'); continue
    }
    changes.push({ name, fields })
  }
  return { changes, errors }
}

function namesOf(raw) {
  if (raw instanceof Set) return [...raw].map((e) => clean(e?.name ?? e)).filter(Boolean)
  return parseStateArray(raw).entries.map((e) => clean(e?.name ?? e)).filter(Boolean)
}

export function validateStateEntries(raw, { phase = 'final', characters = [], knownCharacters = null, locationRefs = [], knownProps = null } = {}) {
  const parsed = parseStateArray(raw), errors = [], warnings = []
  if (parsed.status === 'missing') return { ...parsed, errors, warnings }
  const label = phase === 'initial' ? 'initialState' : 'finalState'
  if (parsed.status === 'invalid') return { ...parsed, errors: [issue('STATE_JSON_INVALID', `${label} 必须是数组`, label)], warnings }
  const declared = new Set(namesOf(characters)), known = knownCharacters instanceof Set ? knownCharacters : new Set(namesOf(knownCharacters ?? characters))
  const props = knownProps == null ? null : new Set(namesOf(knownProps))
  const facingNames = new Set([...declared, ...parsed.entries.filter((entry) => entry?.side === 'offscreen' && known.has(clean(entry.name))).map((entry) => clean(entry.name))])
  const refs = normalizeLocationRefs(locationRefs), refKeys = new Set(refs.refs.map(locationRefKey)), seen = new Set()
  for (const entry of parsed.entries) {
    const name = clean(entry?.name), prefix = `${label} 的「${name || '?'}」`
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || !name) { errors.push(issue('STATE_ENTRY_INVALID', `${label} 条目缺少角色名`, label)); continue }
    if (seen.has(name)) errors.push(issue('STATE_CHARACTER_DUPLICATE', `${prefix} 重复登记`, label))
    seen.add(name)
    if (!declared.has(name) && !(entry.side === 'offscreen' && known.has(name))) errors.push(issue('STATE_CHARACTER_UNKNOWN', `${prefix} 不在本镜角色或合法画外名单中`, label))
    if (!STATE_SIDES.includes(entry.side)) errors.push(issue('STATE_SIDE_INVALID', `${prefix} side 非法`, label))
    if ((entry.side !== 'offscreen' || entry.posture != null) && !STATE_POSTURES.includes(entry.posture)) errors.push(issue('STATE_POSTURE_INVALID', `${prefix} posture 非法`, label))
    if (entry.facing != null && entry.facing !== '' && !['camera', 'away', 'left', 'right', ...facingNames].includes(entry.facing)) errors.push(issue('STATE_FACING_INVALID', `${prefix} facing 非法`, label))
    if (entry.holding != null && typeof entry.holding !== 'string') errors.push(issue('STATE_HOLDING_INVALID', `${prefix} holding 需为道具名或 null`, label))
    else if (clean(entry.holding) && props && !props.has(clean(entry.holding))) errors.push(issue('STATE_HOLDING_INVALID', `${prefix} 持物道具不在合法名单内`, label))
    if (entry.supportRef != null) {
      const key = locationRefKey(entry.supportRef)
      if (!key || !refKeys.has(key)) errors.push(issue('STATE_SUPPORT_UNRESOLVED', `${prefix} 支撑位置未在本场 locationRefs 登记`, label))
    }
    if (entry.lyingPose != null && (!LYING_POSES.includes(entry.lyingPose) || !['lying', 'prone'].includes(entry.posture) || entry.posture === 'prone' && entry.lyingPose !== 'prone')) errors.push(issue('STATE_LYING_POSE_INVALID', `${prefix} 卧姿子态与姿态不兼容`, label))
    if (owns(entry, 'visibleParts')) {
      if (!Array.isArray(entry.visibleParts) || entry.visibleParts.some((part) => typeof part !== 'string' || !/^[a-z][a-z0-9_]*$/.test(part)) || new Set(entry.visibleParts).size !== entry.visibleParts.length) errors.push(issue('STATE_VISIBLE_PARTS_INVALID', `${prefix} visibleParts 需为不重复的英文部位标识数组`, label))
      else if (entry.side !== 'offscreen' && !entry.visibleParts.length && !occlusionReferences(entry.occludedBy).length) errors.push(issue('STATE_OCCLUDER_MISSING', `${prefix} 完全不可见时须登记遮挡对象或画面外`, label))
    }
    if (entry.occludedBy != null) {
      const value = entry.occludedBy
      const object = value && typeof value === 'object' && !Array.isArray(value)
      if (!object || (!value.kind && !owns(value, 'physicalCover') && !owns(value, 'viewOccluder'))) errors.push(issue('STATE_OCCLUDER_INVALID', `${prefix} occludedBy 须登记实体覆盖 physicalCover 或本镜视线遮挡 viewOccluder`, label))
      const state = occlusionState(value)
      if (state.legacy) warnings.push(issue('STATE_OCCLUSION_SCOPE_UNKNOWN', `${prefix} 的旧遮挡尚未区分实体持续覆盖与本镜视线遮挡，请在状态编辑中核对；不按物名自动推断`, label))
      if (state.physicalCover) {
        const parts = state.physicalCover.coveredParts
        if (parts !== undefined && (!Array.isArray(parts) || parts.some((part) => typeof part !== 'string' || !/^[a-z][a-z0-9_]*$/.test(part)) || new Set(parts).size !== parts.length)) errors.push(issue('STATE_COVERAGE_PARTS_INVALID', `${prefix} 实体覆盖 coveredParts 需为不重复的英文部位标识数组`, label))
        else if (!parts?.length) warnings.push(issue('STATE_COVERAGE_RANGE_UNKNOWN', `${prefix} 已登记实体覆盖，但覆盖部位范围尚未核对；请按实际事实填写 coveredParts，不从旧取景反推`, label))
        else {
          const overlap = (Array.isArray(entry.visibleParts) ? entry.visibleParts : []).filter((part) => parts.includes(part))
          if (overlap.length) errors.push(issue('STATE_COVERED_PART_VISIBLE', `${prefix} 的 ${overlap.join('、')} 同时登记为实体覆盖和本镜可见；请核对覆盖范围或揭露动作`, label))
        }
      }
      for (const [key, cover] of [['旧遮挡', state.legacy], ['physicalCover', state.physicalCover], ['viewOccluder', state.viewOccluder]]) {
        if (cover == null) continue
        if (cover?.kind === 'location') {
          const key = locationRefKey(cover)
          if (!key || !refKeys.has(key)) errors.push(issue('STATE_OCCLUDER_INVALID', `${prefix} 场景局部遮挡位置未在本场 locationRefs 登记`, label))
        } else if (!cover || Array.isArray(cover) || !['prop', 'character'].includes(cover.kind) || !clean(cover.name)) errors.push(issue('STATE_OCCLUDER_INVALID', `${prefix} ${key} 需为prop/character加name，或location加sourceSceneId/localKey`, label))
        else if (cover.kind === 'character' && (!known.has(cover.name) || cover.name === name)) errors.push(issue('STATE_OCCLUDER_INVALID', `${prefix} 遮挡角色不合法`, label))
        else if (cover.kind === 'prop' && props && !props.has(cover.name)) errors.push(issue('STATE_OCCLUDER_INVALID', `${prefix} 遮挡道具不在合法名单内`, label))
      }
    }
  }
  for (const name of declared) if (!seen.has(name)) errors.push(issue('STATE_CHARACTER_MISSING', `${label} 未登记角色 ${name}`, label))
  return { ...parsed, errors, warnings }
}

// 不比较换机位自然会改变的画面side/facing；物理状态只比两端都明确登记的属性。
function stateDifferences(a, b) {
  if (!a || !b) return []
  return STATE_CHANGE_FIELDS.filter((field) => owns(a, field) && owns(b, field) && !equal(a[field], b[field]))
}

export function validateShotStates(shot = {}, { characters = shot.characters ?? [], knownCharacters = null, knownProps = null, locationRefs = [], previousShot = null, continuousWorld = false, requireInitial = false, requireFinal = false } = {}) {
  const options = { characters, knownCharacters, knownProps, locationRefs }
  const resolved = resolveShotStateEntries(shot, { previousShot, continuousWorld })
  const initial = validateStateEntries(resolved.initial.status === 'valid' ? resolved.initial.entries : stateValue(shot, 'initial'), { ...options, phase: 'initial' })
  const final = validateStateEntries(resolved.final.status === 'valid' ? resolved.final.entries : stateValue(shot, 'final'), { ...options, phase: 'final' })
  const errors = [...resolved.errors, ...initial.errors, ...final.errors], warnings = [...resolved.warnings, ...initial.warnings, ...final.warnings]
  for (const [phase, required, result] of [['initial', requireInitial, initial], ['final', requireFinal, final]]) if (required && result.status === 'missing') errors.push(issue('STATE_REQUIRED', `缺少 ${phase}State 结构`, `${phase}State`))
  const refs = normalizeLocationRefs(locationRefs)
  for (const message of refs.errors) errors.push(issue('LOCATION_REFS_INVALID', message, 'locationRefs'))
  const { intent, timing, sets: changeSets } = stateChangeSets(shot)
  for (const set of changeSets) for (const message of set.errors) errors.push(issue('STATE_CHANGE_INVALID', message, 'actionIntent'))
  const changes = changeSets.flatMap((set) => set.changes)
  const changeNames = new Set([...namesOf(characters), ...initial.entries.map((e) => clean(e?.name)), ...final.entries.map((e) => clean(e?.name))].filter(Boolean))
  for (const change of changes) if (!changeNames.has(change.name)) errors.push(issue('STATE_CHANGE_CHARACTER_UNKNOWN', `状态变化引用了未登记角色 ${change.name}`, 'actionIntent'))
  if (changeSets[0].changes.length && !clean(intent?.action) && !clean(shot.actionNote ?? shot.action_note)) errors.push(issue('STATE_CHANGE_WITHOUT_ACTION', '动作意图登记了状态变化，但没有动作过程或动作意图内容', 'actionIntent'))
  if (Array.isArray(timing?.events)) timing.events.forEach((event, index) => {
    if (changeSets[index + 1]?.changes.length && event.kind !== 'action') errors.push(issue('STATE_CHANGE_WITHOUT_ACTION', '时间事件只有动作类型可以负责状态变化', 'timingPlan'))
  })
  if (initial.status === 'valid' && final.status === 'valid') {
    for (const entry of initial.entries) {
      const end = final.entries.find((e) => e?.name === entry?.name)
      const physicalChanged = (a, b) => { const left = occlusionState(a?.occludedBy), right = occlusionState(b?.occludedBy); return left.physicalKnown && right.physicalKnown && !equal(left.physicalCover, right.physicalCover) }
      const differences = stateDifferences(entry, end).filter((field) => field !== 'occludedBy')
      if (physicalChanged(entry, end) || (occlusionState(entry.occludedBy).legacy && occlusionState(end?.occludedBy).legacy && !equal(entry.occludedBy, end?.occludedBy))) differences.push('occludedBy')
      const missing = differences.filter((field) => !changes.some((c) => c.name === entry.name && c.fields.includes(field)))
      if (missing.length) errors.push(issue('STATE_CHANGE_UNEXPLAINED', `角色 ${entry.name} 的 ${missing.join('、')} 在镜内变化，但动作意图或时间事件未登记相应 stateChanges`, 'actionIntent'))
    }
  }
  if (continuousWorld && previousShot && initial.status === 'valid') {
    const previous = parseStateArray(stateValue(previousShot, 'final'))
    if (previous.status === 'valid') for (const entry of initial.entries) {
      const before = previous.entries.find((e) => e?.name === entry?.name)
      const differences = stateDifferences(before, entry)
      const changed = differences.filter((field) => !['visibleParts', 'occludedBy'].includes(field))
      const a = occlusionState(before?.occludedBy), b = occlusionState(entry.occludedBy)
      if (a.physicalKnown && b.physicalKnown && !equal(a.physicalCover, b.physicalCover)) changed.push('occludedBy.physicalCover')
      if (changed.length) errors.push(issue('STATE_CONTINUITY_CONFLICT', `角色 ${entry.name} 的开场 ${changed.join('、')} 与上一镜末态不连续；换机位不能重置物理状态`, 'initialState'))
      if (differences.includes('occludedBy') && (a.legacy || b.legacy)) warnings.push(issue('STATE_OCCLUSION_REVIEW', `角色 ${entry.name} 的未分类遮挡发生变化，请核对实体覆盖是否持续`, 'initialState'))
    }
  }
  const presence = parseStateArray(shot.characterPresence ?? shot.character_presence_json)
  if (presence.status === 'valid') for (const declaration of presence.entries) {
    for (const [phase, result] of [['initialState', initial], ['finalState', final]]) {
      const state = result.entries.find((e) => e?.name === declaration?.name)
      if (!state) continue
      if (declaration.mode === 'offscreen' && state.side !== 'offscreen') errors.push(issue('STATE_PRESENCE_CONFLICT', `角色 ${state.name} 声明整镜画外却有画内${phase}`, phase))
      if (declaration.mode === 'partial' && Array.isArray(state.visibleParts) && state.visibleParts.some((part) => !(declaration.parts || []).includes(part))) errors.push(issue('STATE_PRESENCE_CONFLICT', `角色 ${state.name} 的${phase}显示了整镜局部声明之外的部位`, phase))
    }
  }
  return { errors, warnings, initial, final, locationRefs: refs.refs }
}
