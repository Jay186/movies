// 校验时的最后已知物理状态台账；从已确认结构派生，绝不补写真实镜头或可见角色。
import { parseStateArray, physicalStateOf, resolveShotStateEntries, PHYSICAL_STATE_FIELDS, occlusionState } from '../../shared/storyboardState.js'
import { parseTransition } from './postHooks.js'

const names = (raw) => parseStateArray(raw).entries.map((value) => String(value?.name ?? value ?? '').trim()).filter(Boolean)
const sceneIdOf = (shot) => shot?.storyboard_scene_id ?? shot?.storyboardSceneId ?? null
const spacesOf = (shot, context) => names(shot?.sceneAssets ?? shot?.scene_assets).map((name) => {
  const group = context.sceneGroups?.get?.(name)
  return group ? `group:${group}` : `asset:${name}`
})

export function createPhysicalStateLedger() {
  return { states: new Map(), sceneId: null, spaces: [], hasShot: false }
}

export function preparePhysicalStateLedger(ledger, shot, context = {}) {
  const sceneId = sceneIdOf(shot), spaces = spacesOf(shot, context)
  const changedScene = ledger.hasShot && ((sceneId != null || ledger.sceneId != null) && String(sceneId) !== String(ledger.sceneId))
  const changedSpace = ledger.spaces.length && spaces.length && !spaces.some((space) => ledger.spaces.includes(space))
  const timeJump = parseTransition(shot?.transitionIn ?? shot?.transition_in).technique?.id === 'ellipsis'
  if (changedScene || changedSpace || timeJump) ledger.states.clear()
  ledger.sceneId = sceneId
  if (spaces.length) ledger.spaces = spaces
  ledger.hasShot = true
  return { finalState: [...ledger.states.values()].map((entry) => ({ ...entry })) }
}

export function advancePhysicalStateLedger(ledger, shot) {
  const { initial, final, changes } = resolveShotStateEntries(shot, { previousShot: { finalState: [...ledger.states.values()] }, continuousWorld: true })
  const record = (entry) => {
    if (!entry?.name) return
    const known = { ...(ledger.states.get(entry.name) || { name: entry.name }) }
    Object.assign(known, physicalStateOf(entry))
    if (entry.posture && !['lying', 'prone'].includes(entry.posture)) delete known.lyingPose
    if (Object.keys(known).length > 1) ledger.states.set(entry.name, known)
  }
  if (initial.status === 'valid') initial.entries.forEach(record)
  if (final.status !== 'valid') {
    // 完全没有末态资料的旧镜不等于“明确画外但状态没变”。
    for (const name of new Set([...names(shot?.characters), ...initial.entries.map((entry) => entry?.name).filter(Boolean)])) ledger.states.delete(name)
    return
  }
  // 这类镜头会被共享校验拒绝；扫描继续时也不能把动作前的旧值冒充动作后事实。
  for (const change of changes) {
    const known = ledger.states.get(change.name), end = final.entries.find((entry) => entry?.name === change.name)
    if (!known) continue
    for (const field of change.fields) {
      if (PHYSICAL_STATE_FIELDS.includes(field) && !Object.hasOwn(end || {}, field)) {
        delete known[field]
        if (field === 'posture') delete known.lyingPose
      }
      if (field === 'occludedBy' && !occlusionState(end?.occludedBy).physicalKnown) delete known.occludedBy
    }
  }
  final.entries.forEach(record)
}

export function physicalStatePrevious(history = [], current = {}, context = {}) {
  const ledger = createPhysicalStateLedger()
  for (const shot of history) {
    if (!shot || typeof shot !== 'object' || Array.isArray(shot)) continue
    preparePhysicalStateLedger(ledger, shot, context)
    advancePhysicalStateLedger(ledger, shot)
  }
  return preparePhysicalStateLedger(ledger, current, context)
}
