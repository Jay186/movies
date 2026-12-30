import { createHash } from 'node:crypto'
import { query, queryOne, execute } from '../db.js'
import { computeSegmentContentFp } from './shared.js'
import { collectSegmentInputs } from '../storyboard/segmentAssembly.js'
import { DEFAULT_VIDEO_ENGINE } from './videoEngines.js'
import { videoRefsVerdict } from './videoRefsFreshness.js'
import { sourceFingerprint } from './videoSemantics.js'
import { PROMPT_COMPILER_VERSION } from './promptCompilerVersion.js'

const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const recordsOf = (raw) => { if (!raw) return []; try { const value = JSON.parse(raw); return Array.isArray(value) ? value : [] } catch { return [] } }

export function segmentVideoReview(episodeId, segmentId) {
  const segment = queryOne(`SELECT g.*, ss.episode_id FROM segments g JOIN storyboard_scenes ss ON ss.id = g.storyboard_scene_id WHERE g.id = ? AND ss.episode_id = ?`, [segmentId, episodeId])
  if (!segment) return null
  const history = recordsOf(segment.video_review_json)
  const videoUrl = String(segment.video_url || '').trim()
  if (!videoUrl) return { status: 'no_artifact', history, fingerprint: '', videoUrl }
  const shots = query(`SELECT s.*, ss.episode_id, ss.scene_number, ss.location_refs_json FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id WHERE s.segment_id = ? ORDER BY s.start_time, s.id`, [segment.id])
  const contentFp = computeSegmentContentFp(segment, shots)
  const engine = queryOne(`SELECT engine FROM video_jobs WHERE segment_id = ? AND status = 'succeeded' AND result_url = ? ORDER BY created_at DESC, id DESC LIMIT 1`, [segment.id, videoUrl])?.engine || DEFAULT_VIDEO_ENGINE
  const { collector, ctx, audio, pack } = collectSegmentInputs(Number(episodeId), shots, { engine })
  const dependencyFp = hash({ engine, compilerVersion: PROMPT_COMPILER_VERSION, shots: shots.map(sourceFingerprint), style: [ctx.stylePrompt, ctx.stylePromptEn, ctx.styleLabelEn, ctx.styleSlotEn],
    refs: collector.refs.map((r) => ({ kind: r.kind, assetId: r.assetId, label: r.label, labelEn: r.labelEn, descEn: r.descEn, image: r.image, version: r.version, lightingEn: r.lightingEn, airMediumEn: r.airMediumEn, timeOfDayEn: r.timeOfDayEn, stateEn: r.stateEn })), audio,
  })
  const fingerprint = hash({ videoUrl, contentFp, dependencyFp, generatedContentFp: segment.video_content_fp, generatedRefs: segment.video_refs_json })
  const current = history.findLast((r) => r.fingerprint === fingerprint)
  const previous = history.findLast((r) => r.videoUrl === videoUrl)
  const staleContent = !!segment.video_content_fp && segment.video_content_fp !== contentFp
  let savedRefs = null
  try { savedRefs = JSON.parse(segment.video_refs_json || 'null') } catch { }
  const staleAssets = videoRefsVerdict(savedRefs, { characters: ctx.charRowsAll, scenes: ctx.sceneRows, props: ctx.propRows }) === true
  return { status: staleContent || staleAssets ? 'needs_review' : current?.status || (previous ? 'needs_review' : 'pending'), history, fingerprint, videoUrl,
    canAccept: !!pack && !staleContent && !staleAssets, contentFp, dependencyFp, engine, current: current || null,
    reason: staleContent || staleAssets ? '分镜内容或制作素材已改变，此视频对应旧版本；请重新制作或明确作为检查版导出' : previous && !current ? (previous.compilerVersion !== PROMPT_COMPILER_VERSION ? '提示词编译规则已更新，请重新看片核对；原视频与接受记录已保留' : '该视频的相关输入或素材已改变，请重新看片核对') : '',
  }
}

export function recordSegmentVideoReview(episodeId, segmentId, { fingerprint, status, notes = '' } = {}) {
  if (!['accepted', 'rejected'].includes(status)) throw Object.assign(new Error('看片结果必须为接受或需修复'), { status: 422 })
  const current = segmentVideoReview(episodeId, segmentId)
  if (!current) throw Object.assign(new Error('段不存在或不属于本集'), { status: 404 })
  if (!current.videoUrl || fingerprint !== current.fingerprint) throw Object.assign(new Error('视频或输入版本已改变，请重新打开看片界面核对'), { status: 409 })
  if (status === 'accepted' && !current.canAccept) throw Object.assign(new Error(current.reason || '工作流未就绪，无法接受当前版本'), { status: 409 })
  const cleanNotes = String(notes).trim()
  const history = [...current.history, { fingerprint, videoUrl: current.videoUrl, contentFp: current.contentFp, dependencyFp: current.dependencyFp, compilerVersion: PROMPT_COMPILER_VERSION, status, notes: cleanNotes, reviewedAt: new Date().toISOString() }]
  // 驳回写入最新修复要求；接受清空反馈并归零连续返工计数——否则上次接受的残留 retry_count
  // 会让未来新的驳回在下一次重出时直接撞返工门（门禁文案是「已连续返工 N 轮」）。
  execute(
    `UPDATE segments SET video_review_json = ?, retry_feedback = ?,
       retry_count = CASE WHEN ? = 'accepted' THEN 0 ELSE retry_count END WHERE id = ?`,
    [JSON.stringify(history), status === 'rejected' ? cleanNotes : '', status, segmentId],
  )
  return segmentVideoReview(episodeId, segmentId)
}
