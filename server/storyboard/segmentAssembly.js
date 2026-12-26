import { query } from '../db.js'
import { config } from '../config.js'
import { getEnginePack, DEFAULT_VIDEO_ENGINE } from '../ai/videoEngines.js'
import { loadStyleAndAssetRows, createRefCollector } from '../ai/compileShot.js'
import { parseDialogue } from '../ai/dialogue.js'
const names = (raw) => { if (Array.isArray(raw)) return raw; try { return JSON.parse(raw || '[]') } catch { return [] } }

export function collectSegmentInputs(episodeId, shots, { engine = DEFAULT_VIDEO_ENGINE, context } = {}) {
  const pack = getEnginePack(engine)
  const imageSlots = Number(pack?.capabilities?.imageRefs) || Number(config.video.h3RefImageSlots), audioSlots = Number(pack?.capabilities?.audioRefs) || 0
  const ctx = context || loadStyleAndAssetRows(episodeId)
  const collector = createRefCollector({ episodeId, ctx, scopeLabel: '段组合核对', maxVideoRefs: imageSlots, reportAlerts: false, segmentProps: true })
  for (const shot of shots) collector.collectShot(shot, shot.id)
  collector.normalizeLayout(); collector.trimToMax()
  const speakers = new Set(shots.flatMap((s) => parseDialogue(s.dialogue)).filter((d) => String(d.text || '').trim()).map((d) => String(d.character || '').trim()).filter(Boolean))
  const audio = audioSlots > 0 ? collector.buildAudioRefs(speakers, audioSlots, [...speakers]) : []
  return { collector, ctx, speakers, audio, imageSlots, audioSlots, pack }
}

// 实际素材收集器共用；纯 SELECT，不写告警或生成素材。
export function checkSegmentAssembly(episodeId, shots, { engine = DEFAULT_VIDEO_ENGINE, context } = {}) {
  const errors = [], warnings = [], pack = getEnginePack(engine)
  if (!pack) errors.push('当前出片工作流尚未加载，无法核对制作能力')
  const min = config.storyboard.durationMin, max = config.storyboard.durationMax
  const duration = shots.reduce((n, s) => n + Number(s.duration || 0), 0)
  if (duration < min || duration > max) errors.push(`合段 ${duration}s 超出当前 ${min}–${max}s 段边界`)
  if (new Set(shots.map((s) => s.storyboard_scene_id)).size > 1) errors.push('候选镜头跨分场，请分别规划段边界')
  for (let i = 1; i < shots.length; i++) {
    const a = shots[i - 1], b = shots[i]
    if (Math.abs(Number(b.start_time) - Number(a.end_time)) > 0.001) errors.push('镜头时间不连续，请先核对时间轴')
    if (JSON.stringify(names(a.scene_assets).slice().sort()) !== JSON.stringify(names(b.scene_assets).slice().sort())) errors.push('候选镜头引用不同场景，不能为填满时长自动合段')
    if (!b.transition_in) warnings.push(`镜 ${b.shot_number} 未声明衔接方式，请核对切镜理由和首末状态`)
  }
  const { collector, speakers, audio, imageSlots, audioSlots } = collectSegmentInputs(episodeId, shots, { engine, context })
  if (collector.droppedByTrim.length) errors.push(`参考图超出 ${imageSlots} 槽，合段会丢失 ${collector.droppedByTrim.length} 项参考`)
  if (collector.missing.length) warnings.push(`有 ${collector.missing.length} 项素材缺少参考，出片前需要处理`)
  if (collector.droppedOverLimitSpeakers.length) errors.push(`合段说话人音色超过 ${audioSlots} 槽，需拆段或调整声音安排`)
  if (speakers.size && audio.length < speakers.size) warnings.push('部分说话人没有可用音色参考，请核对声音连续性')
  return { ok: errors.length === 0, duration, imageRefs: collector.refs.filter((r) => r.image).length, imageSlots, audioRefs: audio.length, audioSlots, errors: [...new Set(errors)], warnings: [...new Set(warnings)] }
}

export function segmentAssemblyCandidates(episodeId, engine) {
  const rows = query(`SELECT s.*, ss.episode_id, ss.scene_number FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id WHERE ss.episode_id = ? ORDER BY ss.scene_number, s.start_time, s.id`, [episodeId])
  const groups = []
  for (const row of rows) {
    let group = groups[groups.length - 1]
    if (!group || group.segmentId !== row.segment_id || group.sceneId !== row.storyboard_scene_id) { group = { segmentId: row.segment_id, sceneId: row.storyboard_scene_id, shots: [] }; groups.push(group) }
    group.shots.push(row)
  }
  const context = loadStyleAndAssetRows(episodeId)
  return groups.slice(0, -1).flatMap((g, i) => {
    const next = groups[i + 1]
    if (!g.segmentId || !next.segmentId || g.sceneId !== next.sceneId) return []
    return [{ ...checkSegmentAssembly(episodeId, [...g.shots, ...next.shots], { engine, context }), segmentId: g.segmentId, nextSegmentId: next.segmentId, shotNumbers: [...g.shots, ...next.shots].map((s) => s.shot_number) }]
  })
}
