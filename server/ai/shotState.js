// 状态适配仅做纯计算；持久化、源资产查询与英文指纹事务由调用方负责。
import crypto from 'node:crypto'
import { parseStateArray, stateValue, validateShotStates } from '../../shared/storyboardState.js'
import { renderInitialStateViews, renderFinalStateViews } from './renderFinalState.js'

function locationSourceFields(scene = {}) {
  return {
    id: Number(scene.id) || null,
    title: String(scene.title ?? scene.name ?? '').trim(),
    summary: String(scene.summary ?? scene.description ?? '').trim(),
    spatialContext: scene.spatial_context ?? scene.spatialContext ?? '',
    spaceType: String(scene.space_type ?? scene.spaceType ?? '').trim(),
    spaceEvidence: String(scene.space_evidence ?? scene.spaceEvidence ?? '').trim(),
  }
}

export function locationSourceFingerprint(scene = {}) {
  return crypto.createHash('sha256').update(JSON.stringify(locationSourceFields(scene))).digest('hex')
}

// 不含行 id 的来源内容键：用于判断场景整表重建（只换 id）前后内容是否一致。
export function locationSourceContentKey(scene = {}) {
  const { id, ...content } = locationSourceFields(scene)
  return JSON.stringify(content)
}

const normalizedJson = (raw) => {
  const parsed = parseStateArray(raw)
  return parsed.status === 'valid' ? JSON.stringify(parsed.entries) : ''
}

export function applyShotStates(input = {}, { assets = null, locationRefs = [], nameEnOf = (n) => n, knownCharacters = assets ? new Set((assets.characters || []).map((row) => row.name)) : null, knownProps = assets ? new Set((assets.props || []).map((row) => row.name)) : null, previousShot = null, continuousWorld = false, requireInitial = false, requireFinal = false, existingShot = null, forceRender = false, finalLight = input.finalLight || '' } = {}) {
  const result = validateShotStates(input, { locationRefs, knownCharacters, knownProps, previousShot, continuousWorld, requireInitial, requireFinal })
  if (result.errors.length) throw Object.assign(new Error(result.errors.map((e) => e.message).join('；')), { status: 422, code: 'SHOT_STATE_INVALID', issues: result.errors })
  const shot = { ...input }
  for (const [phase, parsed] of [['initial', result.initial], ['final', result.final]]) {
    if (parsed.status !== 'valid') continue
    const value = JSON.stringify(parsed.entries)
    const camel = phase === 'initial' ? 'initialStateJson' : 'finalStateJson'
    const column = phase === 'initial' ? 'initial_state_json' : 'final_state_json'
    shot[camel] = value
    shot[column] = value
    const changed = forceRender || !existingShot || normalizedJson(stateValue(existingShot, phase)) !== value
    if (changed) {
      const views = phase === 'initial' ? renderInitialStateViews(parsed.entries, { nameEnOf, locationRefs }) : renderFinalStateViews(parsed.entries, { nameEnOf, locationRefs, light: finalLight })
      if (phase === 'final' && !finalLight) {
        // 准备阶段可能已经按新结构渲染并附有光位；保存/编译再次派生时优先保留
        // 与新base完全匹配的输入后缀，不能回到旧结构取尾而丢失新光位。
        const currentFrame = [input.finalFrame, input.final_frame].filter((value) => typeof value === 'string')
          .map((value) => value.trim()).find((value) => value.startsWith(views.finalFrame))
        if (currentFrame !== undefined) views.finalFrame = currentFrame
        else {
          const previous = parseStateArray(stateValue(existingShot || input, 'final'))
          const oldBase = previous.status === 'valid' ? renderFinalStateViews(previous.entries, { nameEnOf, locationRefs }).finalFrame : ''
          const oldFrame = [(existingShot || input).finalFrame, (existingShot || input).final_frame].filter((value) => typeof value === 'string')
            .map((value) => value.trim()).find((value) => oldBase && value.startsWith(oldBase))
          if (oldFrame !== undefined) views.finalFrame += oldFrame.slice(oldBase.length)
        }
      }
      if (phase === 'initial') {
        shot.worldStateIn = views.zh; shot.world_state_in = views.zh
        shot.worldStateInEn = views.en; shot.world_state_in_en = views.en
      } else {
        shot.worldStateOut = views.zh; shot.world_state_out = views.zh
        shot.worldStateOutEn = views.en; shot.world_state_out_en = views.en
        shot.finalFrame = views.finalFrame; shot.final_frame = views.finalFrame
      }
    }
    delete shot[phase === 'initial' ? 'initialState' : 'finalState']
  }
  return shot
}

// 编译侧不凭旧文本重写事实：调用方拿派生值组装prompt，缺结构的旧镜保持兼容。
export function stateViewsForShot(shot = {}, options = {}) {
  return applyShotStates(shot, { ...options, forceRender: true })
}
