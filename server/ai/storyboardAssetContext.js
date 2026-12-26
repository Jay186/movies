import { assetNameKey } from './shared.js'

const GROUPS = ['characters', 'scenes', 'props']
const nameOf = (asset) => typeof asset === 'string' ? asset : (asset?.name || asset?.title || '')
const englishNameOf = (asset) => typeof asset === 'string' ? '' : (asset?.name_en || asset?.title_en || '')

function arrayOf(value) {
  if (Array.isArray(value)) return value
  if (typeof value !== 'string' || !value.trim()) return null
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed : null
  } catch { return null }
}

function objectOf(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value
  try { return JSON.parse(value || 'null') } catch { return null }
}

// 只缩小给 LLM 的资产视图；校验、英文编译与落库仍使用调用方的完整资产集。
// 结构化关联为主，原文中已登记的名字只作保守补充，不按题材词表猜资产。
// 缺少/无法解析当前范围时按类别回退完整详情，不能把“没登记”当成“没出现”。
export function selectStoryboardContextAssets(assets, context = {}) {
  if (!assets) return assets
  const catalog = Object.fromEntries(GROUPS.map((group) => [group, Array.isArray(assets[group]) ? assets[group] : []]))
  const wanted = Object.fromEntries(GROUPS.map((group) => [group, new Set()]))
  const scoped = Object.fromEntries(GROUPS.map((group) => [group, false]))
  const indexes = Object.fromEntries(GROUPS.map((group) => {
    const index = new Map()
    for (const asset of catalog[group]) {
      for (const name of [nameOf(asset), englishNameOf(asset)]) {
        const key = assetNameKey(name)
        if (key) {
          if (!index.has(key)) index.set(key, [])
          index.get(key).push(asset)
        }
      }
    }
    return [group, index]
  }))
  const add = (name, groups = GROUPS) => {
    const key = assetNameKey(typeof name === 'object' ? nameOf(name) : name)
    if (!key) return false
    let found = false
    for (const group of groups) {
      for (const asset of indexes[group].get(key) || []) {
        wanted[group].add(asset)
        found = true
      }
    }
    return found
  }
  const declareScope = (group, raw, allowEmpty = true) => {
    const names = arrayOf(raw)
    if (!names) return
    const resolved = names.map((name) => add(name, [group]))
    scoped[group] = (allowEmpty || names.length > 0) && resolved.every(Boolean)
  }
  const texts = [context.blockingPlan, context.instruction]
  const current = context.current
  const scene = context.scene
  if (current) {
    declareScope('characters', current.characters)
    declareScope('scenes', current.sceneAssets ?? current.scene_assets, false)
    declareScope('props', current.propAssets ?? current.prop_assets)
  } else if (scene) {
    // 分场的空 cast/props 也可能来自旧库缺字段，不能据此裁掉整类资产。
    declareScope('characters', scene.cast, false)
    declareScope('props', scene.props, false)
    scoped.scenes = add(scene.location, ['scenes'])
    texts.push(scene.text || scene.sourceText)
  }
  for (const shot of [current, context.prev, context.next].filter(Boolean)) {
    for (const [group, raw] of [
      ['characters', shot.characters], ['scenes', shot.sceneAssets ?? shot.scene_assets], ['props', shot.propAssets ?? shot.prop_assets],
    ]) {
      for (const name of arrayOf(raw) || []) add(name, [group])
    }
    for (const line of arrayOf(shot.dialogue) || []) add(line?.character, ['characters'])
    const intent = objectOf(shot.actionIntent ?? shot.action_intent_json)
    add(intent?.subject)
    add(intent?.target)
    for (const entry of arrayOf(shot.characterPresence ?? shot.character_presence_json) || []) add(entry?.name, ['characters'])
    for (const entry of arrayOf(shot.relations ?? shot.shot_relations_json) || []) {
      add(entry?.a, ['characters'])
      add(entry?.b, ['characters'])
    }
    for (const entry of arrayOf(shot.finalState ?? shot.finalStateJson ?? shot.final_state_json) || []) {
      add(entry?.name, ['characters'])
      add(entry?.facing, ['characters'])
      add(entry?.holding, ['props'])
    }
    // 邻镜只取实际传给创作层的衔接状态，不把邻镜整段剧情再拉进本镜。
    texts.push(shot.worldStateIn ?? shot.world_state_in, shot.worldStateOut ?? shot.world_state_out,
      shot.finalFrame ?? shot.final_frame, shot.finalFrameEn ?? shot.final_frame_en)
    if (shot === current) texts.push(shot.scriptSpan ?? shot.script_span, shot.description,
      shot.actionNote ?? shot.action_note, shot.visualIntent, shot.purpose)
  }
  for (const beat of arrayOf(context.beatFacts) || []) {
    for (const fact of arrayOf(beat?.facts) || []) {
      add(fact?.subject)
      add(fact?.object)
    }
  }
  const source = texts.filter((text) => typeof text === 'string').join('\n').toLowerCase()
  for (const group of GROUPS) {
    for (const asset of catalog[group]) {
      if ([nameOf(asset), englishNameOf(asset)].some((name) => String(name || '').trim()
        && source.includes(String(name).trim().toLowerCase()))) wanted[group].add(asset)
    }
  }
  // 场景挂载道具仍约束模型的合法选择；保留其详情、状态键与持有者约束。
  for (const sceneAsset of scoped.scenes ? wanted.scenes : catalog.scenes) {
    for (const name of arrayOf(sceneAsset?.props ?? sceneAsset?.propNames ?? sceneAsset?.prop_names) || []) add(name, ['props'])
  }
  return {
    ...assets,
    ...Object.fromEntries(GROUPS.map((group) => [group, scoped[group]
      ? catalog[group].filter((asset) => wanted[group].has(asset)) : catalog[group]])),
  }
}
