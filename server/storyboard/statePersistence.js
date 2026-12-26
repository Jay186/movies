import { query, queryOne, execute } from '../db.js'
import { applyShotStates } from '../ai/shotState.js'
import { bindLocationRefs } from '../ai/storyboardStateContract.js'
import { parseStateArray, stateValue, validateShotStates, locationRefsForShot, locationRefKey } from '../../shared/storyboardState.js'

const stateKeys = {
  initial: ['initialState', 'initialStateJson', 'initial_state_json'],
  final: ['finalState', 'finalStateJson', 'final_state_json'],
}
const pick = (value, keys) => keys.find((key) => value?.[key] !== undefined)
const textKeys = {
  initial: [['worldStateIn', 'world_state_in']],
  final: [['worldStateOut', 'world_state_out'], ['finalFrame', 'final_frame']],
}

export function loadStateAssets(episodeId) {
  return {
    characters: query('SELECT * FROM characters WHERE episode_id = ?', [episodeId]),
    scenes: query('SELECT * FROM scenes WHERE episode_id = ?', [episodeId]),
    props: query('SELECT * FROM props WHERE episode_id = ?', [episodeId]),
  }
}

export function stateNameResolver(assets) {
  const names = new Map([
    ...assets.characters.map((row) => [row.name, row.name_en]),
    ...assets.props.map((row) => [row.name, row.name_en]),
    ...assets.scenes.map((row) => [row.title, row.title_en]),
  ])
  return (name) => names.get(name) || name
}

export function prepareLocationRefs(raw, previousRaw, assets, options = {}) {
  const value = raw === undefined ? previousRaw : raw
  if (value === undefined || value === null || value === '') return { refs: [], json: '', warnings: [] }
  const result = bindLocationRefs(value, assets, options)
  const incoming = parseStateArray(value)
  const previous = parseStateArray(previousRaw)
  const previousRefs = new Map(previous.entries.map((ref) => [locationRefKey(ref), ref]))
  for (const ref of incoming.entries) {
    if (!ref || typeof ref !== 'object' || Array.isArray(ref)) continue
    const before = previousRefs.get(locationRefKey(ref))
    if (before && String(ref.labelZh || '') !== String(before.labelZh || '') && String(ref.labelEn || '') === String(before.labelEn || '')) {
      throw Object.assign(new Error(`位置「${ref.labelZh || ref.localKey}」的中文已改变，请核对并同步英文位置名后保存，不能沿用旧英文`), { status: 422, code: 'LOCATION_LABEL_EN_STALE' })
    }
  }
  const unchanged = incoming.status === 'valid' && previous.status === 'valid' && JSON.stringify(incoming.entries) === JSON.stringify(previous.entries)
  if (result.errors.length && !unchanged) {
    throw Object.assign(new Error(result.errors.join('；')), { status: 422, code: 'STORYBOARD_LOCATION_REFS_INVALID', issues: result.errors })
  }
  return { refs: result.refs, json: JSON.stringify(result.refs), warnings: [...(result.warnings || []), ...(unchanged ? result.errors : [])] }
}

// 调用方先合并缺省；显式自由文本改写会退出对应结构通道，避免新文本配旧结构。
export function prepareShotStateInput(input, previous = {}, { assets, locationRefs = [], ...options }) {
  const merged = { ...previous, ...input }
  let explicitDerivedEdit = false
  // null是明确退出计划/动作依据；不能被共享读取的??别名回退重新拿到旧JSON。
  for (const [camel, column] of [['timingPlan', 'timing_plan_json'], ['actionIntent', 'action_intent_json'], ['characterPresence', 'character_presence_json']]) {
    const key = input[camel] !== undefined ? camel : input[column] !== undefined ? column : null
    if (key) { merged[camel] = input[key] ?? ''; merged[column] = input[key] ?? '' }
  }
  for (const [phase, keys] of Object.entries(stateKeys)) {
    const submitted = pick(input, keys)
    const previousKey = pick(previous, keys)
    let raw = submitted ? input[submitted] : previousKey ? previous[previousKey] : undefined
    if (submitted && parseStateArray(raw).status === 'valid' && textKeys[phase].some((aliases) => {
      const key = pick(input, aliases)
      return key && String(input[key] ?? '') !== String(previous[aliases[1]] ?? previous[aliases[0]] ?? '')
    })) explicitDerivedEdit = true
    if (!submitted && textKeys[phase].some((aliases) => {
      const key = pick(input, aliases)
      return key && String(input[key] ?? '') !== String(previous[aliases[1]] ?? previous[aliases[0]] ?? '')
    })) raw = ''
    for (const key of keys) delete merged[key]
    if (raw !== undefined) merged[`${phase}StateJson`] = raw
  }
  const directoryChanged = JSON.stringify(locationRefsForShot(merged, locationRefs)) !== JSON.stringify(locationRefsForShot(previous))
  const prepared = applyShotStates(merged, { assets, locationRefs, forceRender: directoryChanged || explicitDerivedEdit, nameEnOf: stateNameResolver(assets),
    knownCharacters: new Set(assets.characters.map((row) => row.name)), knownProps: new Set(assets.props.map((row) => row.name)), existingShot: previous, ...options })
  // 新文字契约以末帧为唯一末态来源；显式保存末帧时同时维护派生值与两种别名。
  // 存量合法结构仍由 applyShotStates 确定性渲染，不用自由文本覆盖结构事实。
  const submittedFrame = pick(input, ['finalFrame', 'final_frame'])
  if (submittedFrame && parseStateArray(stateValue(prepared, 'final')).status !== 'valid') {
    const frame = String(input[submittedFrame] ?? '')
    prepared.finalFrame = frame
    prepared.final_frame = frame
    prepared.worldStateOut = frame
    prepared.world_state_out = frame
  }
  return prepared
}

export function persistShotStateFields(shotId, input, previous = null) {
  const updates = []
  for (const [phase, keys] of Object.entries(stateKeys)) {
    const key = pick(input, keys)
    if (!key) continue
    const raw = input[key]
    updates.push([`${phase}_state_json`, raw == null || raw === '' ? '' : typeof raw === 'string' ? raw : JSON.stringify(raw)])
    const pairs = phase === 'initial'
      ? [['world_state_in', 'worldStateIn']]
      : [['world_state_out', 'worldStateOut'], ['final_frame', 'finalFrame']]
    // 清空结构只保留调用方显式的高级文本，不能从旧结构重新渲染。
    if (raw != null && raw !== '') for (const [column, camel] of pairs) {
      const value = input[camel] ?? input[column]
      if (value !== undefined) updates.push([column, String(value ?? '')])
    }
  }
  if (!updates.length) return
  execute(`UPDATE shots SET ${updates.map(([column]) => `${column} = ?`).join(', ')} WHERE id = ?`, [...updates.map(([, value]) => value), shotId])
  // （2026-11-22 中英双轨退役）原「确定性渲染回填 english_source_fp 指纹」环节已随英文列体系删除：
  // 英文视图改为编译期从结构化状态现场渲染，中文/结构变化天然反映在下一次编译里，无需指纹维护。
}

export function shotStateIssues(shot, locationRefs, assets) {
  const result = validateShotStates(shot, { locationRefs, knownCharacters: new Set(assets.characters.map((row) => row.name)),
    knownProps: Array.isArray(assets.props) ? new Set(assets.props.map((row) => row.name)) : null })
  if (result.initial.status === 'missing') result.warnings.push({ code: 'STATE_INITIAL_UNREVIEWED', message: '本镜尚未登记结构化开场状态，请核对；已有文本保留' })
  return { errors: result.errors, warnings: result.warnings }
}
