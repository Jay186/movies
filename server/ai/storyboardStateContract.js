// 创作/忠实导入/保存共用的位置引用绑定；不推断家具身份或从文本生成新位置。
import { normalizeLocationRefs } from '../../shared/storyboardState.js'
import { locationSourceFingerprint } from './shotState.js'

export function bindLocationRefs(raw, assets = {}, { sceneAssetNames, sourceText = '' } = {}) {
  const normalized = normalizeLocationRefs(raw)
  const errors = [...normalized.errors]
  const warnings = []
  const issues = []
  const known = new Map((assets.scenes || []).filter((row) => row && typeof row === 'object').map((row) => [Number(row.id), row]))
  const allowed = Array.isArray(sceneAssetNames) ? new Set(sceneAssetNames.map(String)) : null
  const refs = normalized.refs.map((ref) => {
    const source = known.get(Number(ref.sourceSceneId))
    if (!source) { errors.push(`位置引用 ${ref.localKey} 的来源场景资产不存在`); return ref }
    const name = String(source.title ?? source.name ?? '')
    if (allowed && !allowed.has(name)) errors.push(`位置引用 ${ref.localKey} 的来源场景未被本场镜头引用`)
    const fingerprint = locationSourceFingerprint(source)
    if (ref.sourceFingerprint && ref.sourceFingerprint !== fingerprint) {
      const message = `位置引用 ${ref.localKey} 的来源场景已变化，请核对位置后重新绑定`
      warnings.push(message)
      issues.push({ code: 'LOCATION_SOURCE_STALE', message, sourceSceneId: ref.sourceSceneId, localKey: ref.localKey })
    }
    // 证据仅核对来源，不拿相似文字认定两个位置是同一家具。
    const evidence = String(ref.evidence || '').replace(/\s+/g, '')
    const sources = [source.summary, source.description, source.spatial_context, sourceText].map((s) => String(s || '').replace(/\s+/g, ''))
    if (evidence && !sources.some((s) => s.includes(evidence))) {
      const message = `位置引用 ${ref.localKey} 的证据不是来源场景或本场原文中的片段`
      warnings.push(message)
      issues.push({ code: 'LOCATION_EVIDENCE_UNMATCHED', message, sourceSceneId: ref.sourceSceneId, localKey: ref.localKey })
    }
    return { ...ref, sourceFingerprint: ref.sourceFingerprint || fingerprint }
  })
  return { refs, errors: [...new Set(errors)], warnings: [...new Set(warnings)], issues }
}

export function storyboardCharacterScopeRule() {
  return 'characters 列出本镜全部实际可见角色（包含仅局部、前景、焦外或被遮挡后仍可见的角色）以及画外说话人，不是主要表演者名单。主要表演者仍由动作主体、时间事件 subjects 与 goal 表达，不增设字段。全程没有可见片段且不开口的角色无需列入；合法单人特写可以让听者留在画外，不要求所有在场角色每镜露脸。角色身体局部须写成该角色的从属部分，不把同一角色的前景局部与主体写成两个实例。视线落点、接触对象或台词提到某角色，不单独证明该角色入画；以本镜明确的取景和可见部位为准。'
}

export function storyboardCreativeScopeRule() {
  return 'description 只写本镜第一帧已成立的画面、姿态、可见部位和光影；一次性动作、道具转移及遮挡变化只写 actionNote 的起因、过程和结果；finalFrame 用中文一句话写本镜最后一刻实际可见的画面，不写景别、机位或焦段。进出镜状态由平台从这些文字派生，不输出第二份结构状态。原文或此前已明确成立的身体接触、支撑、持物与实体覆盖关系，持续到动作明确改变或解除；换机位、裁切或暂时画外本身不改变这些物理关系。接触与支撑要在 description / actionNote / finalFrame 对应时刻写清谁的哪个身体部位接触或托住谁、落点在哪里，不能只用 goal 中的意图或氛围词代替可见事实；原文未说明且无法确定的左右手、身体部位或位置不得编造。角色暂时画外时可交代仍维持已成立关系，不强行补入画；没有描写某个部位不等于其物理关系已经解除。'
}

// 朝向写在初末态里。机位相对的 facing 不是连续性台账中的物理变化字段。
// 仅移除模型重复声明的 facing，其他未知字段继续由契约拒绝。
export function normalizeCreativeStateChanges(value) {
  if (!Array.isArray(value)) return value
  return value.flatMap((entry) => {
    if (!Array.isArray(entry?.fields) || !entry.fields.includes('facing')) return [entry]
    const fields = entry.fields.filter((field) => field !== 'facing')
    return fields.length ? [{ ...entry, fields }] : []
  })
}
