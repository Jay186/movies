import { Router } from 'express'
import { UPLOADS_URL_SLASH, UPLOADS_PREFIX_RE, uploadsUrl, serverDir, uploadsDir } from '../paths.js'
import fs from 'fs'
import path from 'path'
import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from 'node:crypto'

import { removeLocalUploads as removeLocalUploadsShared, filterUnreferencedUploadUrls, moveUploadsToTrash, computeSegmentContentFp, segmentContentFpById, CJK_DIRTY_RE, foldDuplicateEnNames, stripCjkParentheticals, uploadsUrlToAbs } from '../ai/shared.js'
import { analyzeReferenceAudio, compareReferenceVoices, auditReferenceAudio, auditReferenceDistinctness, publicAudioMetrics } from '../ai/audioQuality.js'
import { enforceEpisodeSegmentInvariants } from '../storyboard/segmentInvariant.js'
import { checkSegmentAssembly, segmentAssemblyCandidates } from '../storyboard/segmentAssembly.js'
import { query, queryOne, execute, transaction } from '../db.js'
import { scriptGuardrailWarnings } from '../ai/scriptGuardrails.js'
import { scriptHash } from '../scriptHash.js'
import {
  mergeMasterIntoEpisodeCharacters,
  replaceEpisodeCharacters,
  updateProjectCharacter,
  syncProjectCharacterToEpisodes,
  charDescSourceFp,
} from '../characterLibrary.js'
import { updateIpCharacter } from '../ipLibrary.js'
import { backfillShotAssets, backfillSceneByTitle, backfillShotSpaceFromScene, normalizeBlockingPlanFrameSides } from '../ai/assetBackfill.js'
import { classifyShotCombat } from '../ai/shotClassifier.js'
import { buildShotVideoPromptV4, compileShotCard, createRefCollector, loadStyleAndAssetRows } from '../ai/compileShot.js'
import { compileSegmentCard, loadSegment, collectSegmentReferences, buildSegmentAudioRefs, segmentRepairFeedbackOf } from '../ai/compileSegment.js'
import { buildIrBrief } from '../ai/ctxirBrief.js'
import { getStoryboardProvider } from '../storyboard/providers/index.js'
import { currentBaselineUrlForGroup, loadSceneSpatialGroups } from '../ai/sceneAnchors.js'
import { parseDialogue, parseDialogueDetailed, serializeDialogue } from '../ai/dialogue.js'
import { scheduleDialogue, dialogueTimingIssues } from '../ai/dialogueTiming.js'
import { applyShotTimingPlan, shotTimingEvaluation, shotTimingView, timingPlanValue } from '../ai/shotTimingPlan.js'
import { bindDirectorTiming } from '../ai/storyboardDirectorPlan.js'
import { timingPlanContent } from '../../shared/storyboardTiming.js'
import { resolveAlertsByShot, recordAlert, clearAlertsByRef, clearStoryboardVersionAlerts, withReadOnlyCompile } from '../ai/alerts.js'
import { createStoryboardRun, runInStoryboardContext, failureSummary } from '../ai/storyboardRuns.js'
import { resolveShotAssetIds, resolveRestoreShotAssets, resolveShotPropStates, propagateAssetRename, propagatePropRenameMap, propagatePropDelete } from '../ai/assetIds.js'
import {
  guardAssetBatch,
  resolveClearedAssetDescAlerts,
  collectPropStateFields,
  shouldBlockAssetDesc,
  descGuardRejection,
  screenDerivedEnglish,
} from '../ai/assetDescGuard.js'
import { cancelJobsForShots, deleteOrphanJobs } from '../jobs/videoJobRunner.js'
import { snapshotAssetStatesForNames, restoreAssetStates, rebuildEpisodeProps } from '../ai/assetPipeline.js'
import { ensureCharactersEnglish, translateCharacterAppearance } from '../ai/characterEnglish.js'
import { correctCharacterDescriptionFromImage } from '../ai/characterVision.js'
import { ensurePropsEnglish, ensureScenesEnglish } from '../ai/assetEnglish.js'
import { regenerateShot, chatCompletion } from '../ai/doubao.js'
import { normalizeActionIntent } from '../ai/actionIntent.js'
import { parseScriptSceneBlocks, matchSceneHeading } from '../ai/scriptBlocks.js'
import { splitScriptScenes, DIALOGUE_LINE_RE } from '../ai/scriptFormat.js'
import { parseScriptDocument, canonicalScriptText } from '../ai/scriptDocument.js'
import { validateScriptDocument, compareScriptContent, buildLineDiff, lossReportFromComparison } from '../ai/scriptValidation.js'
import { loadScriptMetaLabels } from '../ai/scriptMetaLabels.js'
import { isMetaLabel } from '../ai/scriptMetaLabelDefaults.js'
import { extractBeatFacts, loadEpisodeBeats, updateBeatRequirements, confirmBeatReview, syncShotBeatBindings, resolveShotBeatIds } from '../ai/scriptBeatFacts.js'
import { validateScriptBeatContract } from '../ai/scriptBeatCoverage.js'
import { parseSemanticArray } from '../ai/shotSemantics.js'
import { getQualitySummary, recordQualitySnapshot, loadLockedShotNumbers } from '../ai/qualitySnapshots.js'
import { applyContractScan } from './storyboardScan.js'
import { loadStoryboardReviewContext, scopeForStoryboardScene, semanticStateForStoredShot, persistStoryboardReviewProofs, storyboardReadiness } from '../ai/storyboardReviewPersistence.js'
import { reviewCreativeScene, reviewProofForShot } from '../ai/storyboardSemanticReview.js'
import { storyboardReviewOptions, prepareSceneReview, semanticReviewNotes } from '../ai/storyboardReviewFlow.js'
import {
  getOutline,
  applyOutlineOperations,
  updateOutlineScene,
  confirmOutline,
  syncScriptDocument,
  syncScriptDraft,
} from '../ai/scriptOutlineService.js'
import { config } from '../config.js'
import { ASSET_META, uploadRefEpisodeSql, normalizeSceneAssetName } from '../ai/assetTypes.js'
import { fingerprintOf, analysisFingerprint, normalizeSceneGrouping, distributeGroupRelations } from '../ai/sceneAnchors.js'
import {
  withShotVersionSnapshot,
  hasShotVersionNumberCol,
  refreshWorldStateIn,
  autoFixActionBeatTimes,
  healFinalFrameAnchors,
} from '../ai/storyboardMaintenance.js'
import { isContinuityTransition, parseTransition, normalizeTransitionValue } from '../ai/postHooks.js'
import { isUserActionable, hintForError, isAutoFixable } from '../ai/contractUserView.js'
import { spaceEvidenceConstrained } from '../ai/storyboardContractValidator.js'
import { reconcileStaleAlerts } from '../ai/alertReconcile.js'
import {
  FIELD_SOURCE,
  buildFieldSourcesForInput,
  buildPromptProvenanceForInput,
  buildStructuralFieldsForInput,
  buildShotRelationGraph,
  ensureShotUid,
  mergeFieldSources,
  normalizeStoryboardDocument,
  parseRelatedShots,
  resolveStoryboardSource,
} from '../storyboard/model.js'
import { validateStoryboardImport, validateStoryboardPerformance, validateStoryboardDocument, validateStoryboardCoverage, formatStoryboardValidationError } from '../ai/storyboardContractValidator.js'
import { loadPerfContext } from '../ai/perfContext.js'
import { storyboardSheetFp } from '../ai/storyboardSheet.js'
import { plotGridContentFp } from '../ai/plotDeductionGrid.js'
import { shotTextContentFp } from '../ai/shotTextCard.js'
import { segmentVideoReview, recordSegmentVideoReview } from '../ai/videoReview.js'
import { videoRefsVerdict } from '../ai/videoRefsFreshness.js'
import { sourceFingerprint as videoSourceFingerprint } from '../ai/videoSemantics.js'
import { loadStateAssets, prepareLocationRefs, prepareShotStateInput, persistShotStateFields, shotStateIssues } from '../storyboard/statePersistence.js'
import { stateLocationRefs, locationRefKey, locationRefsForShot } from '../../shared/storyboardState.js'
import { physicalStatePrevious } from '../ai/storyboardStateContinuity.js'
import { buildStoryboardStageContext, listWorkbenchVideoJobs } from '../ai/storyboardStageContext.js'

if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true })
const removeLocalUploads = (urls) => removeLocalUploadsShared(urls, uploadsDir)

const router = Router()
router.get('/:id/segments/:segmentId/video-review', (req, res) => {
  const review = segmentVideoReview(Number(req.params.id), Number(req.params.segmentId))
  if (!review) return res.status(404).json({ error: '段不存在或不属于本集' })
  res.json({ review })
})
router.post('/:id/segments/:segmentId/video-review', (req, res) => {
  try { res.json({ review: recordSegmentVideoReview(Number(req.params.id), Number(req.params.segmentId), req.body) }) }
  catch (e) { res.status(e.status || 500).json({ error: e.message }) }
})
router.post('/:id/segment-assembly-preview', (req, res) => {
  if (!queryOne('SELECT id FROM episodes WHERE id = ?', [req.params.id])) return res.status(404).json({ error: '集不存在' })
  res.json({ candidates: segmentAssemblyCandidates(Number(req.params.id), req.body.engine) })
})

// 只读计算；使用真实镜行及当前编辑内容，不调用模型、不写库。
router.post('/:id/shots/:shotId/timing-preview', (req, res) => {
  const row = queryOne(`SELECT s.* FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id WHERE s.id = ? AND ss.episode_id = ?`, [req.params.shotId, req.params.id])
  if (!row) return res.status(404).json({ error: '镜头不存在或不属于该集' })
  const input = { ...row, ...req.body, actionNote: req.body.actionNote ?? row.action_note }
  const advice = shotTimingView(input)
  res.json({ advice, cutMin: config.storyboard.cutDurationMin, cutMax: config.storyboard.cutDurationMax ?? config.storyboard.durationMax })
})

// ── 分镜工作台（三栏舞台版）只读数据端点：默认零 LLM、不写库、不触发 system_alerts ──
// 1) 段参考包（真实槽位编号/出现镜次/音色槽/超槽预警）+ 本场剧本原文
router.get('/:id/storyboard-stage-context', async (req, res) => {
  try {
    const r = await buildStoryboardStageContext(req.params.id, { engine: req.query.engine })
    res.status(r.status).json(r.body)
  } catch (e) {
    console.error('[storyboard-stage-context] 读取失败:', e)
    res.status(e.status || 500).json({ error: e.message || '工作台数据读取失败' })
  }
})

// 2b) 工作台生成历史列表（本集全量按创建时间+rowid 稳定倒序，零 LLM）
router.get('/:id/storyboard-video-jobs', (req, res) => {
  try {
    const r = listWorkbenchVideoJobs(req.params.id)
    res.status(r.status).json(r.body)
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message || '生成历史读取失败' })
  }
})

// 2c) 单次出片任务的当次提示词归档（纯 DB 读 result_json，零 LLM、不写库）：
// 归档由 generate-video.js 在编译成功后写入；历史旧任务无归档时如实返回 found:false。
router.get('/:id/video-jobs/:jobId/prompt', (req, res) => {
  try {
    const row = queryOne('SELECT id, episode_id, result_json FROM video_jobs WHERE id = ?', [String(req.params.jobId)])
    if (!row || Number(row.episode_id) !== Number(req.params.id)) {
      return res.status(404).json({ error: '出片任务不存在或不属于该集' })
    }
    let parsed = {}
    try { parsed = JSON.parse(row.result_json || '{}') || {} } catch { parsed = {} }
    const prompt = String(parsed.prompt || '')
    return res.json({
      found: !!prompt,
      prompt,
      promptZh: String(parsed.briefZh || ''),
      pipeline: String(parsed.pipeline || ''),
      message: prompt ? '' : '该任务没有本地英文提交归档。',
    })
  } catch (e) {
    return res.status(500).json({ error: e.message || '提示词归档读取失败' })
  }
})

// 2c-2) 删除一条出片历史版本（2026-12-29）：只删这一版的任务行，它的成片文件移入回收站。
// 当前采用版（segments/shots.video_url 仍指向的那一版）不可删——删历史版本不能把页面上的视频清掉；
// 要清空某个分镜的成片仍走「删除视频」。在途任务先取消再删。
router.delete('/:id/video-jobs/:jobId', (req, res) => {
  const episode = queryOne('SELECT id FROM episodes WHERE id = ?', [req.params.id])
  if (!episode) return res.status(404).json({ error: '集不存在' })
  try {
    const job = queryOne(
      'SELECT id, status, result_url FROM video_jobs WHERE id = ? AND episode_id = ?',
      [String(req.params.jobId), episode.id],
    )
    if (!job) return res.status(404).json({ error: '出片任务不存在或不属于该集' })
    if (job.status === 'queued' || job.status === 'running') {
      return res.status(409).json({ error: '任务还在进行，请先取消再删除' })
    }
    const url = String(job.result_url || '').trim()
    if (url) {
      const adopted = queryOne("SELECT 1 AS hit FROM segments WHERE TRIM(COALESCE(video_url, '')) = ?", [url])
        || queryOne("SELECT 1 AS hit FROM shots WHERE TRIM(COALESCE(video_url, '')) = ?", [url])
      if (adopted) {
        return res.status(409).json({ error: '这是当前采用版，不能删除；要清空成片请用「删除视频」' })
      }
    }
    execute('DELETE FROM video_jobs WHERE id = ?', [job.id])
    // 同一文件被别的任务行引用（打捞/重出复用同一 URL）时不回收，避免别的版本变成「已清理」。
    const otherJob = url
      ? queryOne("SELECT 1 AS hit FROM video_jobs WHERE TRIM(COALESCE(result_url, '')) = ?", [url])
      : null
    const movedFiles = otherJob
      ? 0
      : moveUploadsToTrash(
        filterUnreferencedUploadUrls([url]),
        path.join(serverDir, '..', '_video_trash', `job_${Date.now()}`),
      )
    res.json({ success: true, jobId: job.id, movedFiles })
  } catch (e) {
    console.error('[删除出片历史版本失败]', e)
    res.status(500).json({ error: e.message || '删除出片历史版本失败' })
  }
})

// 2d) 指定分镜（段）当前库内稿子的中文简报（纯 CPU buildIrBrief，零 LLM、不写告警不写库）：
// 供短片页看片弹窗「中文对照」在无归档 promptZh 时读取当前对照稿。
router.get('/:id/segments/:segmentId/prompt-brief', async (req, res) => {
  try {
    const segmentId = Number(req.params.segmentId)
    if (!Number.isInteger(segmentId) || segmentId <= 0) return res.status(400).json({ error: 'segmentId 不合法' })
    const segmentData = loadSegment(segmentId)
    if (!segmentData || Number(segmentData.segment?.episode_id) !== Number(req.params.id)) {
      return res.status(404).json({ error: '分镜不存在或不属于该集' })
    }
    const { segment, shots } = segmentData
    if (!shots?.length) return res.status(422).json({ error: '分镜内没有镜头' })
    const engine = String(req.query.engine || '')
    const ratio = queryOne('SELECT p.aspect_ratio FROM episodes e JOIN projects p ON p.id = e.project_id WHERE e.id = ?', [segment.episode_id])?.aspect_ratio || ''
    const sumDuration = shots.reduce((n, s) => n + (Number(s.duration) || 0), 0)
    const segDuration = Math.min(
      Number(config.video?.shotDurationMax) || 15,
      Math.max(Number(config.video?.shotDurationMin) || 4, Math.ceil(Number(segment.duration) || sumDuration || 5)),
    )
    const brief = await withReadOnlyCompile(() => {
      const prep = collectSegmentReferences({ segment, shots, engine })
      const { audioRefs } = buildSegmentAudioRefs(shots, prep.collector, prep.audioSlotCount)
      return buildIrBrief({
        segment,
        shot: shots[0],
        shots,
        refs: prep.collector.refs || [],
        audioRefs,
        ctx: prep.ctx,
        duration: segDuration,
        ratio,
        repairFeedback: segmentRepairFeedbackOf(segment),
      }).brief || ''
    })
    return res.json({ promptZh: brief })
  } catch (e) {
    return res.status(e.status || 422).json({ error: e.message || '中文简报生成失败' })
  }
})

function applyShotMetadataUpdate(shotId, input = {}) {
  const values = { ...buildStructuralFieldsForInput(input), ...buildPromptProvenanceForInput(input) }
  const entries = Object.entries(values).filter(([, value]) => value !== undefined)
  if (!entries.length) return
  const setSql = entries.map(([column]) => `${column} = COALESCE(?, ${column})`).join(', ')
  execute(`UPDATE shots SET ${setSql} WHERE id = ?`, [...entries.map(([, value]) => value), shotId])
}

// 版本快照/接力刷新/锚点自愈已迁移至 ai/storyboardMaintenance.js（2026-10-08，
// 生成管线 generate-script.js 与本文件共用同一套维护，单一事实源）。
// （2026-11-22 中英双轨退役：英文回写/同步机制已随英文列体系删除，出片英文编译期现编。）

// 删除 shots 行前的无条件快照（行即将消失，不做变化检测）
function forceSnapshotShot(shotId, episodeId, reason, editedBy) {
  const row = queryOne('SELECT * FROM shots WHERE id = ?', [shotId])
  if (!row) return
  row.location_refs_json = queryOne('SELECT location_refs_json FROM storyboard_scenes WHERE id = ?', [row.storyboard_scene_id])?.location_refs_json || ''
  row.scriptBeatIds = query('SELECT beat_id FROM shot_script_beats WHERE shot_id = ? ORDER BY ordinal, beat_id', [shotId]).map((binding) => binding.beat_id)
  execute(
    `INSERT INTO shot_versions (shot_id, episode_id, storyboard_scene_id, version, edited_by, reason, snapshot, shot_number)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [shotId, episodeId, row.storyboard_scene_id, row.version || 1, editedBy || '', reason || '', JSON.stringify(row), row.shot_number || '']
  )
}

// 台词绝对秒平移（共享：时轴顺延 #4 与 auto-fix 重排共用同一口径）
function shiftDialogueTimes(dialogue, delta) {
  if (!delta) return null
  const dlg = parseDialogue(dialogue)
  if (!Array.isArray(dlg) || !dlg.length) return null
  return dlg.map((d) => ({
    ...d,
    startTime: Math.round(((Number(d.startTime) || 0) + delta) * 1000) / 1000,
    endTime: Math.round(((Number(d.endTime) || 0) + delta) * 1000) / 1000,
  }))
}

// 时间统一按毫秒（3 位小数）落库，避免 22.320999999999998 这类浮点尾差落库后触发误报。
function roundMs3(v) {
  if (v === undefined || v === null || v === '' || !Number.isFinite(Number(v))) return v
  return Math.round(Number(v) * 1000) / 1000
}

// 时轴顺延（#4 编辑侧联动）：本镜 duration/start_time 变化后，
// 强制 end_time = start_time + duration，并把同集时间序后续镜整体平移 delta（对白绝对秒同步平移）
function shiftFollowingShots(episodeId, shotId, oldEndTime) {
  const row = queryOne('SELECT start_time, duration, end_time FROM shots WHERE id = ?', [shotId])
  if (!row) return 0
  const start = Number(row.start_time) || 0
  const duration = Number(row.duration) || 0
  const newEndTime = Math.round((start + duration) * 1000) / 1000
  const delta = Math.round((newEndTime - (Number(oldEndTime) || 0)) * 1000) / 1000
  if (!delta) return 0
  execute('UPDATE shots SET end_time = ? WHERE id = ?', [newEndTime, shotId])
  const followers = query(
    `SELECT s.id, s.dialogue FROM shots s
       JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
      WHERE ss.episode_id = ?
        AND (s.start_time > ? OR (s.start_time = ? AND s.id > ?))
      ORDER BY s.start_time ASC, s.id ASC`,
    [episodeId, row.start_time, row.start_time, shotId]
  )
  for (const f of followers) {
    const shiftedDlg = shiftDialogueTimes(f.dialogue, delta)
    execute(
      'UPDATE shots SET start_time = ROUND(start_time + ?, 3), end_time = ROUND(end_time + ?, 3), dialogue = COALESCE(?, dialogue) WHERE id = ?',
      [delta, delta, shiftedDlg ? serializeDialogue(shiftedDlg) : null, f.id]
    )
  }
  return followers.length
}

// 时轴重排计划（纯函数，auto-fix 与行为验证共用）：
// 按传入顺序视为时间序；首镜 start=0，逐镜 end=start+duration、start=前镜 end。
// delta 为台词绝对秒平移量（跟随本镜 start 的位移）。
export function computeRepackPlan(orderedShots) {
  const plan = new Map()
  let cursor = 0
  for (const row of orderedShots) {
    const start = cursor
    const duration = Number(row.duration) || 0
    const end = Math.round((start + duration) * 1000) / 1000
    const prevStart = Number(row.start_time) || 0
    const prevEnd = Number(row.end_time) || 0
    plan.set(row.id, {
      start,
      end,
      delta: Math.round((start - prevStart) * 1000) / 1000,
      changed: start !== prevStart || end !== prevEnd,
    })
    cursor = end
  }
  return plan
}

// 一键修复·时间轴重排：调用方须保证无锁定镜（锁定镜是时间轴锚点，动了反而错位）。
// 只动 start_time/end_time/dialogue 三列——不在内容失效集内，已生成分镜图/视频不受影响。
// 每镜变更写版本快照（reason='auto_fix'），返回修复清单。
function repackTimeline(episodeId) {
  const rows = query(
    `SELECT s.id, s.shot_number, s.start_time, s.end_time, s.duration, s.dialogue
       FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
      WHERE ss.episode_id = ? ORDER BY ss.scene_number, s.start_time, s.id`,
    [episodeId]
  )
  if (!rows.length) return []
  const plan = computeRepackPlan(rows)
  const fixed = []
  for (const row of rows) {
    const p = plan.get(row.id)
    if (!p || !p.changed) continue
    const shiftedDlg = shiftDialogueTimes(row.dialogue, p.delta)
    withShotVersionSnapshot(row.id, episodeId, 'auto_fix', 'auto_fix', () => {
      execute(
        'UPDATE shots SET start_time = ?, end_time = ?, dialogue = COALESCE(?, dialogue) WHERE id = ?',
        [p.start, p.end, shiftedDlg ? serializeDialogue(shiftedDlg) : null, row.id]
      )
    })
    fixed.push({ shotId: row.id, shotNumber: row.shot_number, action: 'timeline' })
  }
  return fixed
}

router.get('/project/:projectId', (req, res) => {
  const episodes = query(
    'SELECT * FROM episodes WHERE project_id = ? ORDER BY episode_number',
    [req.params.projectId]
  )
  res.json(episodes)
})

router.post('/', (req, res) => {
  const { project_id, title } = req.body || {}
  if (!project_id) return res.status(400).json({ error: 'project_id 必填' })
  const project = queryOne('SELECT id FROM projects WHERE id = ?', [project_id])
  if (!project) return res.status(404).json({ error: '项目不存在' })
  try {
    // 取号与插入放同一事务：并发新增不再靠运气，同项目集号唯一索引兜底。
    const episode = transaction(() => {
      const maxRow = queryOne('SELECT MAX(episode_number) AS m FROM episodes WHERE project_id = ?', [project_id])
      const nextNumber = (maxRow && maxRow.m ? maxRow.m : 0) + 1
      const epTitle = title && String(title).trim() ? String(title).trim() : `第 ${nextNumber} 集`
      const result = execute(
        'INSERT INTO episodes (project_id, episode_number, title) VALUES (?, ?, ?)',
        [project_id, nextNumber, epTitle]
      )
      return queryOne('SELECT * FROM episodes WHERE id = ?', [result.lastInsertRowid])
    })
    res.status(201).json(episode)
  } catch (e) {
    if (String(e?.code || '').startsWith('SQLITE_CONSTRAINT')) {
      return res.status(409).json({ error: '集号冲突（并发新增），请重试' })
    }
    throw e
  }
})

router.put('/:id', (req, res) => {
  const { title } = req.body || {}
  if (!title || !String(title).trim()) return res.status(400).json({ error: 'title 必填' })
  const episode = queryOne('SELECT id FROM episodes WHERE id = ?', [req.params.id])
  if (!episode) return res.status(404).json({ error: '集不存在' })
  execute('UPDATE episodes SET title = ? WHERE id = ?', [String(title).trim(), req.params.id])
  const updated = queryOne('SELECT * FROM episodes WHERE id = ?', [req.params.id])
  res.json(updated)
})

router.delete('/:id', (req, res) => {
  const episode = queryOne('SELECT id, project_id, style_anchor_url FROM episodes WHERE id = ?', [req.params.id])
  if (!episode) return res.status(404).json({ error: '集不存在' })
  const countRow = queryOne('SELECT COUNT(*) AS c FROM episodes WHERE project_id = ?', [episode.project_id])
  if (countRow.c <= 1) return res.status(400).json({ error: '项目至少保留 1 集，无法删除最后一集' })
  const { sql: refSql, paramCount } = uploadRefEpisodeSql()
  const rows = paramCount ? query(refSql, new Array(paramCount).fill(episode.id)) : []
  // W2 补漏：画风锚图（episodes.style_anchor_url）不在 uploadRefEpisodeSql 收集范围
  // （episodes 表无 episode_id 列），删集时显式纳入文件清理候选。
  if (episode.style_anchor_url) rows.push({ u: episode.style_anchor_url })
  // 先取出本集名下「行级历史」资产类型的 id（删集后再查可能已被其他清理逻辑影响）。
  // 角色图片历史 asset_id 是项目主档 id（project_characters.id）、跨集共享（historyScope='project'），
  // 删单集不得连带清，更不能拿集级 characters 行 id 去撞号删别的主档版本带。
  const ownedAssetIds = Object.entries(ASSET_META)
    .filter(([, meta]) => meta.historyScope === 'episode')
    .map(([assetType, meta]) => [
      assetType,
      query(`SELECT ${meta.idField} FROM ${meta.table} WHERE episode_id = ?`, [episode.id]).map((r) => r[meta.idField]),
    ])
  // F6（2026-10-18）：删集必须级联清本集告警。此前不清理——ep29 删掉后仍留 2 条未处置
  // 告警挂在告警中心（孤儿告警无从定位，也无法通过重新生成消解）。
  const clearedAlerts = execute('DELETE FROM system_alerts WHERE episode_id = ?', [episode.id])
  if (clearedAlerts?.changes) console.log(`[episodes] 删集 ${episode.id} 连带清理 ${clearedAlerts.changes} 条告警`)
  // 只挂镜号、没挂集号的告警（episode_id 为空）同样属于本集，删集前按镜号一并清。
  const episodeShotIds = query(
    'SELECT s.id FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id WHERE ss.episode_id = ?',
    [episode.id]
  ).map((r) => r.id)
  if (episodeShotIds.length) {
    execute(`DELETE FROM system_alerts WHERE shot_id IN (${episodeShotIds.map(() => '?').join(',')})`, episodeShotIds)
  }
  execute('DELETE FROM episodes WHERE id = ?', [episode.id])

  try {
    // 资产历史按类型清理：类型清单来自 ASSET_META 的 historyScope 标记，新增资产类型不用改这里。
    // 删除前把历史图片 URL 并入文件回收候选，否则删掉历史行后这些图片没人认领、泄漏在 uploads。
    for (const [assetType, ids] of ownedAssetIds) {
      if (!ids.length) continue
      const ph = ids.map(() => '?').join(',')
      const histRows = query(
        `SELECT image_url AS u FROM asset_image_history WHERE asset_type = ? AND asset_id IN (${ph})`,
        [assetType, ...ids]
      )
      for (const h of histRows) if (h.u) rows.push({ u: h.u })
      execute(
        `DELETE FROM asset_image_history WHERE asset_type = ? AND asset_id IN (${ph})`,
        [assetType, ...ids]
      )
    }
    execute('DELETE FROM ai_calls WHERE episode_id = ?', [episode.id])
    execute('DELETE FROM video_jobs WHERE episode_id = ?', [episode.id])
    execute('DELETE FROM compose_outputs WHERE episode_id = ?', [episode.id])
    // 其余无外键表（不会随集级联删除）：配乐、场景视图、进度快照、断点、打捞队列。
    execute('DELETE FROM bgm_cues WHERE episode_id = ?', [episode.id])
    execute('DELETE FROM scene_views WHERE episode_id = ?', [episode.id])
    execute('DELETE FROM progress_snapshots WHERE episode_id = ?', [episode.id])
    execute('DELETE FROM storyboard_scene_checkpoints WHERE episode_id = ?', [episode.id])
    execute('DELETE FROM storyboard_runs WHERE episode_id = ?', [episode.id])
    execute('DELETE FROM salvage_queue WHERE episode_id = ?', [episode.id])
    clearAlertsByRef('episode', [episode.id])
  } catch (e) {
    console.warn(`[episodes] 无外键表清理失败（删除已生效，仅残留日志/历史）: ${e.message}`)
  }

  removeLocalUploads(filterUnreferencedUploadUrls(rows.map((r) => r.u)))
  res.json({ success: true })
})

router.get('/:id', (req, res) => {
  const episode = queryOne('SELECT * FROM episodes WHERE id = ?', [req.params.id])
  if (!episode) return res.status(404).json({ error: '集不存在' })

  const characters = mergeMasterIntoEpisodeCharacters(
    query('SELECT * FROM characters WHERE episode_id = ? ORDER BY id', [req.params.id])
  )
  const props = query('SELECT * FROM props WHERE episode_id = ? ORDER BY id', [req.params.id])
  // 道具状态（镜级触发链路，2026-10-25 激活）：随道具行下发，详情弹窗据此展示/出状态版图。
  // 表按道具名全局键控（无集列），同名道具共享状态——与提取写入端/出片消费端同口径。
  if (config.assetState?.enabled && props.length) {
    try {
      const stateRows = query("SELECT * FROM asset_states WHERE asset_type = 'prop'")
      const byKey = new Map()
      for (const r of stateRows) {
        if (!byKey.has(r.asset_key)) byKey.set(r.asset_key, [])
        byKey.get(r.asset_key).push(r)
      }
      for (const p of props) p.states = byKey.get(p.name) || []
    } catch { }
  }
  const roleBySceneId = (() => {
    try {
      const rows = query(
        'SELECT scene_id, spatial_group, spatial_role, elements_json, shared_env_json, relations_json FROM scene_analysis WHERE episode_id = ?',
        [req.params.id]
      )
      return new Map(rows.map((r) => [r.scene_id, r]))
    } catch (e) {
      console.warn('[GET /episodes/:id] scene_analysis 读取失败（降级为无机位声明）:', e.message)
      return new Map()
    }
  })()
  // 组级空间关系按「本场有没有这些东西」分发后再下发：前端预览必须与出图实际注入的口径一致，
  // 否则卧室预览里会混进「操作台/吊柜/玄关门」（见 sceneAnchors.distributeGroupRelations）
  const relationsByScene = (() => {
    try { return distributeGroupRelations(req.params.id) } catch { return new Map() }
  })()
  const scenes = query('SELECT * FROM scenes WHERE episode_id = ? ORDER BY scene_number', [req.params.id]).map((s) => ({
    ...s,
    propNames: (() => {
      try { return JSON.parse(s.prop_names || '[]') } catch { return [] }
    })(),
    spatialGroup: String(roleBySceneId.get(s.id)?.spatial_group || ''),
    spatialRole: String(roleBySceneId.get(s.id)?.spatial_role || ''),
    elements: (() => {
      try {
        const v = JSON.parse(roleBySceneId.get(s.id)?.elements_json || '[]')
        return Array.isArray(v) ? v : []
      } catch { return [] }
    })(),
    sharedEnv: (() => {
      try {
        const v = JSON.parse(roleBySceneId.get(s.id)?.shared_env_json || '[]')
        return Array.isArray(v) ? v : []
      } catch { return [] }
    })(),
    relations: relationsByScene.has(s.id)
      ? relationsByScene.get(s.id)
      : (() => {
          try {
            const v = JSON.parse(roleBySceneId.get(s.id)?.relations_json || '[]')
            return Array.isArray(v) ? v : []
          } catch { return [] }
        })(),
  }))
  let aiChatHistory = []
  try {
    aiChatHistory = JSON.parse(episode.ai_chat_history || '[]')
  } catch {
    aiChatHistory = []
  }

  const storyboardScenes = query(
    'SELECT * FROM storyboard_scenes WHERE episode_id = ? ORDER BY scene_number',
    [req.params.id]
  )
  const sceneIds = storyboardScenes.map((s) => s.id)
  const shotsByScene = new Map()
  if (sceneIds.length) {
    const placeholders = sceneIds.map(() => '?').join(', ')
    const allShots = query(
      `SELECT s.*, ss.location_refs_json FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id WHERE s.storyboard_scene_id IN (${placeholders}) ORDER BY s.start_time, s.id`,
      sceneIds
    )
    for (const shot of allShots) {
      const list = shotsByScene.get(shot.storyboard_scene_id)
      if (list) list.push(shot)
      else shotsByScene.set(shot.storyboard_scene_id, [shot])
    }
  }

  // §3.2 剧情分镜格（每场一张，场级挂载）
  const plotGridsByScene = new Map()
  if (sceneIds.length) {
    const placeholders = sceneIds.map(() => '?').join(', ')
    const grids = query(
      `SELECT * FROM plot_deduction_grids WHERE storyboard_scene_id IN (${placeholders})`,
      sceneIds
    )
    for (const g of grids) plotGridsByScene.set(g.storyboard_scene_id, g)
  }

  // §3.3 SHOT_TEXT 卡（每镜一张，镜级挂载）
  const shotTextCardsByShot = new Map()
  const beatIdsByShot = new Map()
  const allShotIds = [...shotsByScene.values()].flat().map((s) => s.id)
  if (allShotIds.length) {
    const placeholders = allShotIds.map(() => '?').join(', ')
    const cards = query(
      `SELECT * FROM shot_text_cards WHERE shot_id IN (${placeholders})`,
      allShotIds
    )
    for (const c of cards) shotTextCardsByShot.set(c.shot_id, c)
    for (const binding of query(`SELECT shot_id, beat_id FROM shot_script_beats WHERE shot_id IN (${placeholders}) ORDER BY ordinal, beat_id`, allShotIds)) {
      if (!beatIdsByShot.has(binding.shot_id)) beatIdsByShot.set(binding.shot_id, [])
      beatIdsByShot.get(binding.shot_id).push(binding.beat_id)
    }
  }

  const semanticContext = loadStoryboardReviewContext(req.params.id)
  for (const s of storyboardScenes) {
    s.locationRefs = semanticResponseValue(s.location_refs_json)
    try { s.locationRefIssues = prepareLocationRefs(undefined, s.location_refs_json, { characters, scenes, props }).warnings }
    catch (e) { s.locationRefIssues = [e.message] }
    s.shots = (shotsByScene.get(s.id) || []).map((shot) => ({
      ...shot,
      characters: JSON.parse(shot.characters || '[]'),
      characterPresence: semanticResponseValue(shot.character_presence_json),
      visibleScope: shot.visible_scope || '',
      initialStateJson: shot.initial_state_json || '',
      finalStateJson: shot.final_state_json || '',
      stateIssues: shotStateIssues(shot, s.locationRefs || [], { characters, props }),
      semanticReviewState: semanticStateForStoredShot(shot, semanticContext, s),
      semanticReview: (() => { try { return timingPlanValue(shot.timing_plan_json)?.semanticReview || JSON.parse(shot.contract_issues_json || '{}').semanticReview || null } catch { return null } })(),
      timingPlan: timingPlanValue(shot.timing_plan_json),
      timingAdvice: shotTimingView(shot),
      relations: semanticResponseValue(shot.shot_relations_json),
      factBindings: semanticResponseValue(shot.shot_fact_bindings_json),
      scriptBeatIds: beatIdsByShot.get(shot.id) || [],
      sceneAssets: JSON.parse(shot.scene_assets || '[]'),
      propAssets: JSON.parse(shot.prop_assets || '[]'),
      // 镜级道具状态（2026-10-25 激活）：回传 {道具名: 状态key} 供前端整本保存原样回传，
      // 命中出片 propStateDescEn 的消费格式 {"prop": {...}} 的内层结构。
      propStates: (() => {
        try { return shot.asset_states_json ? (JSON.parse(shot.asset_states_json).prop || null) : null } catch { return null }
      })(),
      videoGenerated: !!shot.video_generated,
      shotNumber: shot.shot_number || '',
      shotType: shot.shot_type || '',
      startTime: shot.start_time || 0,
      endTime: shot.end_time || 0,
      actionNote: shot.action_note || '',
      soundEffects: shot.sound_effects || '',
      cameraMovement: shot.camera_movement || '',
      cameraAngle: shot.camera_angle || '',
      cameraElevation: shot.camera_elevation || '',
      overallSoundscape: shot.overall_soundscape || '',
      nonDiegeticMusic: shot.non_diegetic_music || '',
      blockingPlan: (() => {
        try { return shot.blocking_plan ? JSON.parse(shot.blocking_plan) : null } catch { return null }
      })(),
      finalFrame: shot.final_frame || '',
      purpose: shot.purpose || '',
      goal: shot.goal || '',
      emotionTone: shot.emotion_tone || '',
      // 情绪锚点必须回传（2026-10-24 ep39）：不回传 → 前端下拉恒显空 + 整本保存 payload
      // 缺该字段 → 落库映射若不用 `|| null` 保护就会把库内锚点静默抹掉（当日实证）。
      emotionAnchor: shot.emotion_anchor || '',
      shotRole: shot.shot_role || '',
      infoPoints: (() => {
        try { const v = JSON.parse(shot.info_points || '[]'); return Array.isArray(v) ? v : [] } catch { return [] }
      })(),
      worldStateIn: shot.world_state_in || '',
      worldStateOut: shot.world_state_out || '',
      dialogue: (() => {
        const lines = parseDialogue(shot.dialogue)
        return lines.length ? lines : null
      })(),
      description: shot.description || '',
      frameUrl: shot.frame_url || '',
      frameUrl2: shot.frame_url2 || '',
      videoUrl: shot.video_url || '',
      segmentId: shot.segment_id || null,
      continuityUrl: shot.continuity_url || '',
      keyframeUrl: shot.keyframe_url || '',
      seamCheck: (() => {
        try { return shot.seam_check ? JSON.parse(shot.seam_check) : null } catch { return null }
      })(),
      fieldSources: (() => {
        try { return shot.field_sources_json ? JSON.parse(shot.field_sources_json) : {} } catch { return {} }
      })(),
      shotUid: shot.shot_uid || '',
      beatId: shot.beat_id || '',
      coverageId: shot.coverage_id || '',
      relationType: shot.relation_type || '',
      relatedShots: parseRelatedShots(shot.related_shots_json),
      composition: shot.composition || '',
      lens: shot.lens || '',
      depthOfField: shot.depth_of_field || '',
      transitionIn: shot.transition_in || '',
      transitionOut: shot.transition_out || '',
      colorLighting: shot.color_lighting || '',
      spaceType: shot.space_type || '',
      spaceEvidence: shot.space_evidence || '',
      anchorSnapshot: (() => {
        try { return shot.anchor_refs_snapshot ? JSON.parse(shot.anchor_refs_snapshot) : null } catch { return null }
      })(),
      videoRefsSnapshot: (() => {
        try {
          const v = shot.video_refs_json ? JSON.parse(shot.video_refs_json) : null
          return Array.isArray(v) ? v : null
        } catch { return null }
      })(),
    }))
  }

  // 段内切（2026-10-13，任务#4）：成片挂段级——查询期把段成片派生到段内各镜
  //（纯派生不落库，前端过渡期零改动读镜级 videoUrl；任务#5 前端改读段后收敛此派生）。
  // videoStale 角标因此自动按段的资产快照（segments.video_refs_json）判定。
  //
  const segById = new Map(
    query(
      `SELECT g.id, g.storyboard_scene_id, g.segment_number, g.duration, g.video_url, g.video_generated,
              g.video_refs_json, g.continuity_url, g.locked,
              g.overall_soundscape, g.non_diegetic_music, g.contract_issues_json, g.video_content_fp, g.blocking_plan,
              g.blocking_plan_en, g.storyboard_sheet_url, g.storyboard_sheet_meta
       FROM segments g JOIN storyboard_scenes ss ON g.storyboard_scene_id = ss.id WHERE ss.episode_id = ?`,
      [req.params.id]
    ).map((g) => [g.id, g])
  )
  // 改动③（设计修订 v2，2026-10-14）·成片「过时」内容口径：出片成功时落
  // segments.video_content_fp（内容指纹），此处用已加载的 raw 镜行现算比对——
  // 段内镜内容（描述/动作/末帧/台词/时长）或段级声景/配乐任一变动 → 指纹不一致 → 过时。
  // 与资产口径（video_refs_json 快照比对，见下方 videoStale 循环）合并：任一命中即过时；
  // 两种记录都缺（存量成片）→ null，角标不显示（不出假阳性）。判定与落点共用
  // ai/shared.js computeSegmentContentFp —— 改口径必须两侧同步，否则全库假过时。
  const segFpVerdict = new Map() // segmentId → true(过时)/false(一致)
  {
    const rawShotsBySeg = new Map()
    for (const rows of shotsByScene.values()) {
      for (const r of rows) {
        if (r.segment_id == null) continue
        if (!rawShotsBySeg.has(r.segment_id)) rawShotsBySeg.set(r.segment_id, [])
        rawShotsBySeg.get(r.segment_id).push(r)
      }
    }
    for (const [segId, seg] of segById) {
      if (!String(seg.video_url || '').trim() || !seg.video_content_fp) continue
      segFpVerdict.set(segId, computeSegmentContentFp(seg, rawShotsBySeg.get(segId) || []) !== seg.video_content_fp)
    }
  }
  for (const s of storyboardScenes) {
    for (const shot of s.shots) {
      const seg = shot.segmentId ? segById.get(shot.segmentId) : null
      if (!seg) continue
      if (!String(seg.video_url || '').trim()) continue
      shot.videoUrl = seg.video_url
      shot.videoGenerated = !!seg.video_generated
      shot.continuityUrl = seg.continuity_url || shot.continuityUrl
      try {
        const v = seg.video_refs_json ? JSON.parse(seg.video_refs_json) : null
        shot.videoRefsSnapshot = Array.isArray(v) ? v : null
      } catch { shot.videoRefsSnapshot = null }
    }
    // 段内切（任务#5）：scene 级段表（前端段卡片的数据源）。shotIds 按镜的 segmentId 归组，
    // 与上方派生同根——段信息只有一份真相（segments 表），这里只是换形。
    const shotIdsBySeg = new Map()
    for (const shot of s.shots) {
      if (!shot.segmentId) continue
      if (!shotIdsBySeg.has(shot.segmentId)) shotIdsBySeg.set(shot.segmentId, [])
      shotIdsBySeg.get(shot.segmentId).push(shot.id)
    }
    s.segments = [...shotIdsBySeg.entries()].map(([segId, shotIds]) => {
      const g = segById.get(segId)
      if (!g) return null
      let contractIssues = null
      try { contractIssues = g.contract_issues_json ? JSON.parse(g.contract_issues_json) : null } catch { contractIssues = null }
      // 故事板面板链（段级产物）：meta 解析后下发，前端据此显示"几格/什么版式"与过时判断
      let sheetMeta = null
      try { sheetMeta = g.storyboard_sheet_meta ? JSON.parse(g.storyboard_sheet_meta) : null } catch { sheetMeta = null }
      return {
        id: g.id,
        segmentNumber: g.segment_number,
        duration: g.duration,
        videoUrl: g.video_url || '',
        // 本地成片文件是否仍在：/uploads/ 下查磁盘，非本机路径的非空地址（远程 URL）视为可用。
        videoFileExists: !String(g.video_url || '').trim()
          ? false
          : (String(g.video_url).startsWith(UPLOADS_URL_SLASH) ? !!uploadsUrlToAbs(g.video_url, uploadsDir) : true),
        videoGenerated: !!g.video_generated,
        continuityUrl: g.continuity_url || '',
        locked: !!g.locked,
        overallSoundscape: g.overall_soundscape || '',
        nonDiegeticMusic: g.non_diegetic_music || '',
        blockingPlan: g.blocking_plan || '',
        contractIssues,
        storyboardSheetUrl: g.storyboard_sheet_url || '',
        storyboardSheet: sheetMeta,
        // 过时判定：分镜改到「影响画面」的字段（景别/机位/运镜/画面/动作/人物）后，
        // 故事板面板图就与当前分镜对不上了。声景/配乐改动不计入（改音乐不重画面板）。
        storyboardSheetStale: (() => {
          if (!g.storyboard_sheet_url || !sheetMeta?.contentFp) return null
          const segShots = s.shots.filter((x) => x.segmentId === segId)
          return storyboardSheetFp(segShots) !== sheetMeta.contentFp
        })(),
        shotIds,
      }
    }).filter(Boolean)
  }

  // 空间锚「依据已变」判定：快照里记的是出图当时的组基准，与当前已确认基准比对；
  // 组级缓存，一次列表加载每组最多查一次。
  const baselineNowByGroup = new Map()
  for (const s of storyboardScenes) {
    for (const shot of s.shots) {
      const snapGroup = shot.anchorSnapshot?.scene?.group || ''
      const snapBaseline = shot.anchorSnapshot?.scene?.baseline_url || ''
      if (snapGroup && snapBaseline) {
        if (!baselineNowByGroup.has(snapGroup)) {
          baselineNowByGroup.set(snapGroup, currentBaselineUrlForGroup(req.params.id, snapGroup))
        }
        shot.anchorStale = baselineNowByGroup.get(snapGroup) !== snapBaseline
      } else {
        shot.anchorStale = false
      }
    }
  }

  // L3②（2026-10-10）成片资产过时判定：出片成功时记录的参考资产（名字/URL/英文字段）
  // 与当前资产逐项比对，任一不同即过时——改图/改文字/改名/删除资产都会命中。
  // 纯字符串比对（资产图文件名带时间戳，重生成必是新 URL；URL 比对剥查询串防缓存戳误报）。
  // 只提示不动作废：重不重出由用户拍板（出片按 RunningHub 计费）。
  // null = 存量成片无记录（角标不显示，不出假阳性）；false = 一致。
  // 注意：道具 stateEn 是镜级状态（shots.asset_states_json），不属于资产表，不参与比对。
  for (const s of storyboardScenes) {
    for (const shot of s.shots) {
      // ①资产口径（原有）：仅当有资产快照可判；无记录 = null（角标不显示，不出假阳性）
      let refsVerdict = null
      if (shot.videoUrl && Array.isArray(shot.videoRefsSnapshot) && shot.videoRefsSnapshot.length) {
        refsVerdict = videoRefsVerdict(shot.videoRefsSnapshot, { characters, scenes, props })
      }
      // ②内容口径（改动③）：成片挂段级，段内各镜同判（segmentId → 指纹 verdict，上方已算）
      const fpVerdict = shot.segmentId != null ? (segFpVerdict.get(shot.segmentId) ?? null) : null
      const verdicts = [refsVerdict, fpVerdict].filter((v) => v !== null)
      shot.videoStale = verdicts.length ? verdicts.some((v) => v === true) : null
    }
  }

  const reviews = new Map()
  for (const scene of storyboardScenes) for (const shot of scene.shots) {
    if (!shot.segmentId || !shot.videoUrl) continue
    if (!reviews.has(shot.segmentId)) reviews.set(shot.segmentId, segmentVideoReview(Number(req.params.id), shot.segmentId))
    const review = reviews.get(shot.segmentId)
    shot.videoReviewStatus = shot.videoStale ? 'needs_review' : review?.status || 'pending'
  }
  res.json({
    ...episode,
    scriptConfirmed: !!episode.script_confirmed,
    scriptSource: episode.script_source || 'edited',
    scriptFormat: episode.script_format || '',
    outlineVersion: episode.outline_version || 0,
    outlineConfirmed: !!episode.outline_confirmed,
    confirmedOutlineVersion: episode.confirmed_outline_version || 0,
    scriptHash: scriptHash(episode.script_content),
    assetsScriptFp: episode.assets_script_fp || '',
    storyboardScriptFp: episode.storyboard_script_fp || '',
    storyboardSource: episode.storyboard_source || 'generated',
    aiChatHistory,
    characters,
    props,
    scenes,
    storyboardScenes: storyboardScenes.map((scene, sceneIndex) => {
      // §3.2 剧情分镜格（场级挂载，含过时判定）
      const plotGrid = plotGridsByScene.get(scene.id)
      let plotGridMeta = null
      try { plotGridMeta = plotGrid?.meta_json ? JSON.parse(plotGrid.meta_json) : null } catch { plotGridMeta = null }
      const plotGridStale = (() => {
        if (!plotGrid?.image_url || !plotGridMeta?.contentFp) return null
        return plotGridContentFp(scene.shots) !== plotGridMeta.contentFp
      })()
      return {
        ...scene,
        scene_number: sceneIndex + 1,
        plotGridUrl: plotGrid?.image_url || '',
        plotGridMeta,
        plotGridStale,
        shots: scene.shots.map((shot, shotIndex) => {
          // §3.3 SHOT_TEXT 卡（镜级挂载，含过时判定）
          const card = shotTextCardsByShot.get(shot.id)
          let shotTextMeta = null
          try { shotTextMeta = card?.meta_json ? JSON.parse(card.meta_json) : null } catch { shotTextMeta = null }
          const shotTextStale = (() => {
            if (!card?.shotcard_url || !shotTextMeta?.contentFp) return null
            return shotTextContentFp(shot) !== shotTextMeta.contentFp
          })()
          return {
            ...shot,
            shot_number: shot.shot_number || `${sceneIndex + 1}-${shotIndex + 1}`,
            shotTextTopviewUrl: card?.topview_url || '',
            shotTextCardUrl: card?.shotcard_url || '',
            shotTextMeta,
            shotTextStale,
          }
        }),
      }
    }),
    storyboardConfirmed: !!episode.storyboard_confirmed,
  })
})

// ── 资产台账（漫剧老李「台账三件」的平台移植：素材清单状态汇总表 / 素材接线单 / M形态声明）──
// 平台不养静态台账文档——三件套从 DB 实时推导，永远不过期：
//   状态：✅已生成(有图,M2) / ⏳待生成(无图,M1) / 🔄沿用已有(项目级角色复用,M1) / ❌待确认(缺描述)
//   接线单：按资产类型给「只控制什么 / 不控制什么」，口径与 compileShot 参考图分工注记一致
//   M形态：M0 纯提示词 / M1 编号已定图未出 / M2 图已入库（平台恒不养 M0）
router.get('/:id/asset-ledger', (req, res) => {
  const episodeId = Number(req.params.id)
  const episode = queryOne('SELECT id, title FROM episodes WHERE id = ?', [episodeId])
  if (!episode) return res.status(404).json({ error: '集不存在' })
  const sceneRows = query('SELECT id, scene_number, title, summary, image_url, space_type FROM scenes WHERE episode_id = ? ORDER BY scene_number, id', [episodeId])
  const charRows = query('SELECT id, name, description, image_url, project_character_id, audio_url FROM characters WHERE episode_id = ? ORDER BY id', [episodeId])
  const propRows = query('SELECT id, name, description, image_url, owner FROM props WHERE episode_id = ? ORDER BY id', [episodeId])

  const stripQ = (u) => String(u || '').split('?')[0].trim()
  const brief = (s, n = 24) => {
    const v = String(s || '').replace(/\s+/g, ' ').trim()
    return v.length > n ? v.slice(0, n) + '…' : v
  }
  // 状态 → M形态 映射（Skill asset-delivery-modes §七）
  const STATUS_FORM = { '✅已生成': 'M2', '⏳待生成': 'M1', '🔄沿用已有': 'M1', '❌待确认': '' }
  const rows = []
  let seq = 0
  const pushRow = (typeLabel, assetType, id, name, desc, imageUrl, reused, note) => {
    seq += 1
    const status = !String(desc || '').trim() ? '❌待确认'
      : stripQ(imageUrl) ? (reused ? '🔄沿用已有' : '✅已生成')
      : '⏳待生成'
    rows.push({
      seq, assetKey: `图${seq}`, type: typeLabel, assetType, assetId: id, name,
      content: desc ? `${name}（${brief(desc)}）` : name,
      status, form: STATUS_FORM[status], hasImage: !!stripQ(imageUrl), note: note || '',
    })
  }
  for (const s of sceneRows) {
    const noteParts = []
    if (s.space_type) noteParts.push(`空间${s.space_type}`)
    pushRow('场景图', 'scene', s.id, s.title, s.summary, s.image_url, false, noteParts.join('；'))
  }
  for (const c of charRows) {
    const noteParts = []
    if (c.project_character_id) noteParts.push('项目角色库复用')
    noteParts.push(stripQ(c.audio_url) ? '音色✅' : '音色⏳')
    pushRow('角色图', 'character', c.id, c.name, c.description, c.image_url, !!c.project_character_id, noteParts.join('；'))
  }
  for (const p of propRows) {
    pushRow('道具图', 'prop', p.id, p.name, p.description, p.image_url, false, p.owner ? `持有：${p.owner}` : '')
  }

  // 接线单：每张图喂给出片时「只控制什么 / 不控制什么」（与 compileShot pushRef 分工注记同口径）
  const WIRING = {
    character: { controls: '角色形象：五官、体型比例、发型、服装与配色', notControls: '姿态、表情、动作、构图、光线、场景' },
    scene: { controls: '空间结构、固定陈设、门窗位置、光源方向、透视与环境氛围', notControls: '人物、剧情动作、可移动道具（道具由其独立设定图锁定）' },
    prop: { controls: '道具外观、材质、颜色、结构细节与尺寸比例', notControls: '手持方式、摆放角度、光效、所在场景' },
  }
  const wiring = rows.map((r) => ({
    assetKey: r.assetKey, name: r.name, type: r.type, refReady: r.hasImage,
    controls: WIRING[r.assetType]?.controls || '', notControls: WIRING[r.assetType]?.notControls || '',
  }))

  const summary = {
    total: rows.length,
    done: rows.filter((r) => r.status === '✅已生成').length,
    reused: rows.filter((r) => r.status === '🔄沿用已有').length,
    pending: rows.filter((r) => r.status === '⏳待生成').length,
    unconfirmed: rows.filter((r) => r.status === '❌待确认').length,
  }
  // 最近 H3 出片的参考图槽位清单：v4Video 提交前把 9 图槽 + 音色槽的
  // 最终形态落 ai_calls（kind='audit'/task='slot-audit'），此处取本集最近 3 次回显——
  // 各资产参考到底喂没喂进 H3 在台账一眼可见，不再需要查库或看服务端日志。
  const h3Feeds = query(
    "SELECT id, created_at, payload FROM ai_calls WHERE kind = 'audit' AND task = 'slot-audit' AND episode_id = ? ORDER BY id DESC LIMIT 3",
    [episodeId]
  ).map((r) => {
    let p = null
    try { p = JSON.parse(r.payload || '') } catch { p = null }
    return {
      id: r.id,
      createdAt: r.created_at,
      shotId: p && p.shotId != null ? p.shotId : null,
      slots: (p && Array.isArray(p.slots) ? p.slots : []).filter((x) => x && !x.blank)
        .map((x) => ({ slot: x.slot, kind: x.kind, source: x.source })),
    }
  })
  res.json({ episodeId, title: episode.title || '', statusTable: rows, wiringSheet: wiring, summary, h3Feeds })
})

router.get('/:id/storyboard-graph', (req, res) => {
  const episode = queryOne('SELECT id FROM episodes WHERE id = ?', [req.params.id])
  if (!episode) return res.status(404).json({ error: '集不存在' })
  const scenes = query('SELECT id, scene_number, title FROM storyboard_scenes WHERE episode_id = ? ORDER BY scene_number', [req.params.id])
  const sceneIds = scenes.map((scene) => scene.id)
  const shotsByScene = new Map()
  if (sceneIds.length) {
    const placeholders = sceneIds.map(() => '?').join(', ')
    const shots = query(
      `SELECT id, storyboard_scene_id, shot_uid, shot_number, beat_id, coverage_id, relation_type, related_shots_json
       FROM shots WHERE storyboard_scene_id IN (${placeholders}) ORDER BY start_time, id`,
      sceneIds,
    )
    for (const shot of shots) {
      const list = shotsByScene.get(shot.storyboard_scene_id) || []
      list.push({
        ...shot,
        shotUid: shot.shot_uid || '',
        shotNumber: shot.shot_number || '',
        beatId: shot.beat_id || '',
        coverageId: shot.coverage_id || '',
        relationType: shot.relation_type || '',
        relatedShots: parseRelatedShots(shot.related_shots_json),
      })
      shotsByScene.set(shot.storyboard_scene_id, list)
    }
  }
  const document = {
    scenes: scenes.map((scene) => ({
      ...scene,
      sceneNumber: scene.scene_number,
      shots: shotsByScene.get(scene.id) || [],
    })),
  }
  res.json({ success: true, graph: buildShotRelationGraph(document) })
})

router.put('/:id/script', async (req, res) => {
  const { script_content, script_confirmed, ai_chat_history, script_source } = req.body
  const current = queryOne('SELECT * FROM episodes WHERE id = ?', [req.params.id])
  if (!current) return res.status(404).json({ error: '集不存在' })

  try {
    let outline = null
    if (script_content !== undefined) {
      const source = script_source || current.script_source || 'edited'
      outline = script_confirmed
        ? syncScriptDocument({ episodeId: Number(req.params.id), text: String(script_content), source, rawText: String(script_content) })
        : syncScriptDraft({ episodeId: Number(req.params.id), text: String(script_content), source, rawText: String(script_content) })
      if (script_confirmed) outline = confirmOutline({ episodeId: Number(req.params.id), baseVersion: outline.outlineVersion })
    } else if (script_confirmed) {
      const currentOutline = getOutline(Number(req.params.id))
      outline = confirmOutline({ episodeId: Number(req.params.id), baseVersion: currentOutline.outlineVersion })
    }

    if (ai_chat_history !== undefined) {
      execute('UPDATE episodes SET ai_chat_history = ? WHERE id = ?', [JSON.stringify(ai_chat_history), req.params.id])
    }
    const episode = queryOne('SELECT * FROM episodes WHERE id = ?', [req.params.id])
    // 剧本侧护栏（2026-10-18）：只报不阻断；结构硬错误由统一校验器在确认阶段拦截。
    res.json({
      ...episode,
      outline: outline || undefined,
      scriptWarnings: scriptGuardrailWarnings(episode?.script_content || '', { metaLabels: loadScriptMetaLabels(episode?.project_id) }),
    })
  } catch (e) {
    const status = e.status || 500
    if (status >= 500) console.error('[script] 保存失败:', e)
    res.status(status).json({
      error: e.message || '剧本保存失败',
      code: e.code || '',
      issues: e.issues || undefined,
      currentVersion: e.currentVersion ?? undefined,
    })
  }
})

// ── 剧本拍点（批次2 · 2026-11-12 剧本合同化）：行级拍点行内事实的查看/抽取/核对/确认 ──
// GET：全集拍点 + 场标题 + 镜绑定数（分场面板「拍点」核对区数据源）。
router.get('/:id/script/beats', (req, res) => {
  const id = Number(req.params.id)
  if (!id) return res.status(400).json({ error: '缺少 episodeId' })
  try {
    const { beats, pendingReview } = loadEpisodeBeats(id)
    res.json({ success: true, beats, pendingReview })
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message || '拍点读取失败' })
  }
})

// POST extract：LLM 抽取行内事实（evidence 必须是拍原文子串，不合格整条拒收）。
// body { stableKey? }：缺省全集逐场抽取；已核对（confirmed）拍点不被覆盖。
router.post('/:id/script/beats/extract', async (req, res) => {
  const id = Number(req.params.id)
  if (!id) return res.status(400).json({ error: '缺少 episodeId' })
  try {
    const summary = await extractBeatFacts({ episodeId: id, stableKey: String(req.body?.stableKey || '') })
    const { beats, pendingReview } = loadEpisodeBeats(id)
    res.json({ success: true, summary, beats, pendingReview })
  } catch (e) {
    const status = e.status || 500
    if (status >= 500) console.error('[script-beats] 抽取失败:', e)
    res.status(status).json({ error: e.message || '拍点事实抽取失败', code: e.code || '' })
  }
})

// PUT 核对写入：手工增删改事实 / 标记核对状态；evidence 逐字规则与抽取侧同校验。
router.put('/:id/script/beats/:beatId', (req, res) => {
  const id = Number(req.params.id)
  const beatId = Number(req.params.beatId)
  if (!id || !beatId) return res.status(400).json({ error: '缺少 episodeId 或 beatId' })
  try {
    const { requirements, reviewStatus } = req.body || {}
    const beat = updateBeatRequirements({ episodeId: id, beatId, requirements, reviewStatus })
    res.json({ success: true, beat })
  } catch (e) {
    const status = e.status || 500
    if (status >= 500) console.error('[script-beats] 核对写入失败:', e)
    res.status(status).json({ error: e.message || '拍点核对写入失败', code: e.code || '' })
  }
})

// POST confirm：核对确认（一场或全集）；confirmed 后语义机检对该场按 error 级计。
router.post('/:id/script/beats/confirm', (req, res) => {
  const id = Number(req.params.id)
  if (!id) return res.status(400).json({ error: '缺少 episodeId' })
  try {
    const { updated } = confirmBeatReview({ episodeId: id, stableKey: String(req.body?.stableKey || '') })
    const { beats, pendingReview } = loadEpisodeBeats(id)
    res.json({ success: true, updated, beats, pendingReview })
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message || '拍点确认失败' })
  }
})

// POST /:id/script/scan —— 剧本侧护栏扫描（对标 storyboard/scan-contract，但剧本是单字段、
// 无需按镜回写，故不落库，纯实时推导）。前端「剧本提示」面板的数据源。
router.post('/:id/script/scan', (req, res) => {
  const id = Number(req.params.id)
  if (!id) return res.status(400).json({ error: '缺少 episodeId' })
  const row = queryOne('SELECT script_content, project_id, outline_version, storyboard_source FROM episodes WHERE id = ?', [id])
  if (!row) return res.status(404).json({ error: '剧集不存在' })
  const warnings = scriptGuardrailWarnings(row.script_content || '', { metaLabels: loadScriptMetaLabels(row.project_id) })
  try {
    recordQualitySnapshot({
      episodeId: id,
      stage: 'script',
      triggerType: 'script-scan',
      status: warnings.length ? 'issues' : 'pass',
      warnings,
      outlineVersion: row.outline_version || 0,
      storyboardSource: row.storyboard_source || '',
    })
  } catch (e) {
    console.warn('[quality-snapshot] script scan 记录失败:', e.message)
  }
  res.json({
    ok: true,
    scannedAt: new Date().toISOString(),
    warnings,
    quality: getQualitySummary(id),
  })
})

function outlineError(res, e) {
  const status = e.status || 500
  if (status >= 500) console.error('[script-outline] 操作失败:', e)
  return res.status(status).json({
    error: e.message || '分场大纲操作失败',
    code: e.code || '',
    issues: e.issues || undefined,
    currentVersion: e.currentVersion ?? undefined,
  })
}

router.get('/:id/script-outline', (req, res) => {
  try {
    res.json({ success: true, outline: getOutline(Number(req.params.id)) })
  } catch (e) {
    outlineError(res, e)
  }
})

router.post('/:id/script-outline/operations', (req, res) => {
  try {
    const outline = applyOutlineOperations({
      episodeId: Number(req.params.id),
      baseVersion: req.body?.baseVersion,
      operations: req.body?.operations,
    })
    res.json({ success: true, outline })
  } catch (e) {
    outlineError(res, e)
  }
})

router.put('/:id/script-outline/scenes/:sceneId', (req, res) => {
  try {
    const outline = updateOutlineScene({
      episodeId: Number(req.params.id),
      baseVersion: req.body?.baseVersion,
      sceneId: req.params.sceneId,
      patch: req.body?.patch || {},
    })
    res.json({ success: true, outline })
  } catch (e) {
    outlineError(res, e)
  }
})

router.post('/:id/script-outline/confirm', (req, res) => {
  try {
    const outline = confirmOutline({
      episodeId: Number(req.params.id),
      baseVersion: req.body?.baseVersion,
    })
    res.json({ success: true, outline })
  } catch (e) {
    outlineError(res, e)
  }
})

// 格式体检摘要（preview / format-suggest 两端点共用）：对 raw 算，回答"原文被看懂了多少"
function computeFormatSummary(raw, metaLabels = []) {
  let platformHeads = 0
  let filmHeads = 0
  for (const line of String(raw).split('\n')) {
    const h = matchSceneHeading(line.trim())
    if (h) {
      if (h.film) filmHeads += 1
      else platformHeads += 1
    }
  }
  const formatType = !platformHeads && !filmHeads
    ? 'none'
    : platformHeads && filmHeads
      ? 'mixed'
      : platformHeads
        ? 'platform'
        : 'industry'
  const speakers = []
  let dialogueCount = 0
  for (const line of String(raw).split('\n')) {
    const m = line.match(DIALOGUE_LINE_RE)
    if (!m) continue
    dialogueCount += 1
    const name = String(m[1] || '').trim()
    if (name && !isMetaLabel(name, metaLabels) && !speakers.includes(name)) speakers.push(name)
  }
  return { formatType, dialogueCount, speakers: speakers.slice(0, 12), speakerOverflow: Math.max(0, speakers.length - 12) }
}

// 台词序列与保留校验在 scriptFormat.js（可回归断言，2026-10-27）

router.post('/:id/script/preview', async (req, res) => {
  const { text } = req.body
  if (!text || !String(text).trim()) return res.status(400).json({ error: '请粘贴或上传剧本内容' })

  try {
    const raw = String(text)
    const episode = queryOne('SELECT project_id, script_format FROM episodes WHERE id = ?', [req.params.id])
    const metaLabels = loadScriptMetaLabels(episode?.project_id)
    let document = parseScriptDocument(raw, { source: 'imported', episodeId: Number(req.params.id), metaLabels })
    // 覆盖语义（与 syncScriptDocument 的 imported 一致）：导入预览一律按红果格式归一化——
    // 用户点「解析预览」是在导入新剧本（覆盖），预览的应该是覆盖后的红果格式，不是存量轨道格式。
    if (document.scenes.length && document.sourceFormat !== 'redfruit') {
      const redfruitText = canonicalScriptText({ scenes: document.scenes, preamble: document.preamble }, { format: 'redfruit' })
      document = parseScriptDocument(redfruitText, { source: 'imported', episodeId: Number(req.params.id), metaLabels })
    }
    const validation = validateScriptDocument(document)
    const unparsedBlocks = [
      ...(document.preamble || []).filter((p) => p.type === 'preamble'),
      ...(document.scenes || []).flatMap((s) => (s.blocks || []).filter((b) => b.type === 'unknown')),
    ]

    res.json({
      success: true,
      sceneCount: document.scenes.length,
      unparsedCount: unparsedBlocks.length,
      unparsedLines: unparsedBlocks.map((b) => b.text).slice(0, 20),
      changed: document.normalizedText !== raw,
      method: document.normalizedText !== raw ? 'regex' : 'standard',
      normalizedText: document.normalizedText,
      formatSummary: computeFormatSummary(raw, metaLabels),
      issues: { errors: validation.errors, warnings: validation.warnings },
      canImport: validation.errors.length === 0,
      scenes: document.scenes.map((scene) => ({
        id: scene.id,
        number: scene.number,
        title: scene.title,
        setType: scene.setType,
        location: scene.location,
        time: scene.time,
        weather: scene.weather,
        cast: scene.cast,
        summary: scene.summary,
        lineStart: scene.lineStart,
        lineEnd: scene.lineEnd,
        sourceStart: scene.sourceStart,
        sourceEnd: scene.sourceEnd,
      })),
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// AI 语义整理（2026-10-27）：规则层只做形状规整；删伪场头/补场景人物行/资料归位/
// 说话人补全属语义判断，交给 LLM 输出完整整理稿。硬门槛：台词序列逐字保留校验，
// 不过即拒收——AI 无权改用户的台词。应用走前端「确认导入」（含自动备份），不静默改写。
router.post('/:id/script/format-suggest', async (req, res) => {
  const { text } = req.body
  const raw = String(text || '')
  if (!raw.trim()) return res.status(400).json({ error: '请粘贴或上传剧本内容' })
  const plainLen = raw.replace(/\s/g, '').length
  if (plainLen > 12000) return res.status(400).json({ error: '文本过长（>12000 字），请分集整理后再导入' })
  const episode = queryOne('SELECT project_id, script_format FROM episodes WHERE id = ?', [req.params.id])
  const metaLabels = loadScriptMetaLabels(episode?.project_id)
  // 覆盖语义（2026-11-03）：AI 整理格式是导入流程——用户拿新剧本覆盖，一律按红果格式修复，
  // 不看存量轨道。落库时 syncScriptDocument 的 normalizeByTrack 同口径转红果。
  const track = 'redfruit'

  const messages = [
    {
      role: 'system',
      content: `你是专业剧本修复助手。把用户给的剧本修复为可拍摄的标准短剧格式，并输出整理后的完整剧本。

标准格式${track === 'redfruit' ? '（红果短剧格式）' : ''}：
${track === 'redfruit'
  ? `- 每场以「集号-场号 时段 内/外 地点」场标开头（集号固定写 1，时段用「日/夜/清晨/黄昏」四值，场号从 1 连续递增），如「1-1 日 内 诊所」「1-2 夜 外 天台」
- 场标下一行写「人物：名1 名2」（本场出场角色，空格分隔；依据原文推断，推断不出写「人物：（待补充）」）
- 再下一行写「节拍：钩子|建立|升级|转折|高潮」之一（本场在五节拍骨架中的位置）
- 对白一行一条：角色（动作/情绪提示）：台词（无提示可省略括号；不加引号），如「张三（低声）：别出声。」
- 动作行以「△」开头，必须写可见、可听、可表演的内容；推断不出内外景/时段/地点时场标对应槽位写「（待补充）」`
  : `- 每场以「场次N：标题」开头（场次与数字之间无空格，N 从 1 连续递增）
- 场头下一行写「场景：内景/外景·地点·时间」（依据原文推断；推断不出写「场景：（待补充：内景/外景·地点·时间·天气）」）
- 再下一行写「人物：姓名、姓名」（本场出场角色）
- 对白一行一条：角色（动作/情绪提示）："台词"（无提示可省略括号；引号用英文直引号）
- 动作/场景描述顶格成段，必须写可见、可听、可表演的内容`}

修复权限与边界：
1. 可以修复场标、场次顺序、缺失的说话人、重复场头、制作信息归属和明显不可拍的抽象心理描述
2. 可以补全每场内外景、地点、时间和出场人物；确实无法可靠推断时保留待补充标记
3. 不得无故改写剧情、删除事件或台词；确需为可拍性调整正文时，必须保持人物动机与事件因果不变
4. 片名、类型、时长、画幅等制作信息与角色设定卡移到文首资料区保留（片名用《》包裹，角色设定标题写「角色」）
5. 直接输出修复后的完整剧本，不要任何解释、前后缀或代码块标记`,
    },
    { role: 'user', content: raw },
  ]

  try {
    const llmText = String(await chatCompletion(messages, { temperature: 0.2, maxTokens: 8000 }) || '').trim()
    if (!llmText) return res.status(502).json({ error: 'AI 未返回内容，请重试' })

    const repaired = parseScriptDocument(llmText, { source: 'imported', episodeId: Number(req.params.id), metaLabels })
    const repairedValidation = validateScriptDocument(repaired)
    if (repairedValidation.errors.length) {
      return res.status(422).json({
        error: 'AI 修复稿未通过结构校验，已拒收：' + repairedValidation.errors[0].message,
        issues: { errors: repairedValidation.errors, warnings: repairedValidation.warnings },
      })
    }

    // 全量内容对账（动作与台词都参与）：允许用户授权的语义修复，但必须展示差异。
    const comparison = compareScriptContent(raw, llmText, { metaLabels })
    if (comparison.beforeCount > 1 && comparison.afterCount < Math.max(1, Math.floor(comparison.beforeCount * 0.5))) {
      return res.status(422).json({ error: 'AI 输出疑似截断或大量丢失内容，已拒收；可重试' })
    }
    const lossReport = lossReportFromComparison(comparison)
    const diff = buildLineDiff(raw, llmText)
    const sourceScenes = parseScriptDocument(raw, { source: 'imported', episodeId: Number(req.params.id), metaLabels }).scenes
    const sceneMap = repaired.scenes.map((scene, index) => {
      const source = sourceScenes.find((s) => s.title && s.title === scene.title) || sourceScenes[index] || null
      return {
        beforeSceneNumber: source?.number || null,
        afterSceneNumber: scene.number,
        beforeTitle: source?.title || '',
        afterTitle: scene.title || '',
        status: source ? (source.title === scene.title ? 'matched' : 'title-changed') : 'added',
      }
    })

    const sceneLinesAdded = llmText.split('\n').filter((l) => /^场景[：:]/.test(l.trim())).length
    const castLinesAdded = llmText.split('\n').filter((l) => /^人物[：:]/.test(l.trim())).length
    res.json({
      success: true,
      method: 'llm-format',
      changed: llmText !== raw,
      sceneCount: repaired.scenes.length,
      normalizedText: repaired.normalizedText,
      formatSummary: computeFormatSummary(raw, metaLabels),
      issues: { errors: [], warnings: repairedValidation.warnings },
      canImport: true,
      requiresConfirmation: true,
      diff,
      lossReport,
      sceneMap,
      suggestions: {
        scenesBefore: sourceScenes.length,
        scenesAfter: repaired.scenes.length,
        sceneLinesAdded,
        castLinesAdded,
        contentBeforeCount: comparison.beforeCount,
        contentAfterCount: comparison.afterCount,
      },
    })
  } catch (e) {
    res.status(502).json({ error: 'AI 整理失败：' + (e.message || '未知错误') })
  }
})

router.post('/:id/characters', async (req, res) => {
  // 外层兜底 try/catch：Express 4 不接 async rejected promise，DB/约束异常必须转 JSON 防请求挂起
  try {
  const { characters = [], source = 'edit', mergeStrategy = 'preserve', allowEmpty = false } = req.body
  // allowEmpty 仅信任人工编辑入口（前端资产页删光最后一个角色是合法状态），
  // 口径同 scenes(:738)：抽取等自动化来源仍拒绝空列表，防误清空。
  if (!Array.isArray(characters) || (characters.length === 0 && !(source === 'edit' && allowEmpty === true))) {
    return res.status(400).json({ error: '角色列表不能为空，已拒绝保存以保护现有数据' })
  }
  const episode = queryOne('SELECT project_id FROM episodes WHERE id = ?', [req.params.id])
  // 编辑保存只维护中文（前端不再提交英文字段）：落库前先留一份主档中文快照，
  // 保存后据此找出「中文变了 / 英文缺失」的角色，事务外按新中文重译并同步所有集级行。
  const masterDescBefore = episode?.project_id && source !== 'extract'
    ? new Map(
      query('SELECT id, description FROM project_characters WHERE project_id = ?', [episode.project_id])
        .map((r) => [r.id, r.description || ''])
    )
    : null
  // 资产描述可见性否定闸门：与 props(:641) / scenes(:724) 同构。此前三类资产共用同一个
  // UI 保存入口（AssetsView → saveCharacters/saveProps/saveScenes），却只有两类接了 route
  // 判定，角色是唯一的结构性缺口。角色独有 appearance 字段一并查——漏了就是半个门。
  // 在事务外判定：默认只告警，ASSET_DESC_GUARD_BLOCK=1 时升级为 400。
  // 口径同 props/scenes：只校验本次提交的字段（不合并库内旧值），本门管的是「新脏文本入库」；
  // 主档里既有的脏描述由 projectCharacters PUT(:62) 的合并口径那一道管。
  const guardItems = (Array.isArray(characters) ? characters : []).map((c) => ({
    name: c?.name || '',
    fields: [
      { label: 'description', value: c?.description || '', lang: 'zh' },
      // 编辑保存只维护中文（路由随后忽略/清空回传英文并按新中文重译），不再拿前端回传的旧英文
      // 去触发闸门（否则旧英文含否定词会把正常中文保存误拦/重复记告警）；extract 来源才校验载荷英文。
      ...(source === 'extract' ? [{ label: 'description_en', value: c?.descriptionEn ?? c?.description_en ?? '', lang: 'en' }] : []),
      { label: 'appearance', value: c?.appearance || '', lang: 'zh' },
    ],
  }))
  const descGuardIssues = guardAssetBatch({
    kind: 'character',
    episodeId: Number(req.params.id),
    mode: 'route',
    items: guardItems,
  }).issues
  if (shouldBlockAssetDesc(descGuardIssues)) return res.status(400).json(descGuardRejection(descGuardIssues))

  // 提取路径的角色风险预检在 assetPipeline.persistAssets（/generate/assets）统一做；
  // 本路由的 source 只用于空列表策略与英文补齐分支，不再携带 guard/decision。
  const epNumForCharRename = Number(req.params.id)
  const prevMasterName = new Map(query('SELECT project_character_id, name FROM characters WHERE episode_id = ? AND project_character_id IS NOT NULL', [epNumForCharRename])
    .map((r) => [Number(r.project_character_id), String(r.name)]))
  // 主档改名跨集同步：replaceEpisodeCharacters 内部 syncProjectCharacterToEpisodes 会把所有绑定集级行名改掉，
  // 分镜 shots 也必须按稳定主档 id 同步全部受影响集，否则出现「其它集角色行已是新名、分镜引用仍旧名」断链。
  const projectIdForRename = episode?.project_id || null
  const prevProjectMasterNames = projectIdForRename
    ? new Map(query('SELECT id, name FROM project_characters WHERE project_id = ?', [projectIdForRename]).map((r) => [Number(r.id), String(r.name)]))
    : new Map()
  const prevBoundEpByMaster = new Map()
  if (projectIdForRename) {
    for (const r of query(
      `SELECT c.project_character_id AS mid, c.episode_id AS eid FROM characters c
        JOIN episodes e ON e.id = c.episode_id
       WHERE e.project_id = ? AND c.project_character_id IS NOT NULL`,
      [projectIdForRename]
    )) {
      const mid = Number(r.mid)
      if (!prevBoundEpByMaster.has(mid)) prevBoundEpByMaster.set(mid, new Set())
      prevBoundEpByMaster.get(mid).add(Number(r.eid))
    }
  }
  // 角色表写入 + 分镜改名传播放同一事务：传播中途异常整体回滚，不留「角色已改名、分镜引用只改一半」
  const writeResult = transaction(() => {
    const wr = replaceEpisodeCharacters(
      req.params.id,
      episode?.project_id || null,
      characters,
      { source, mergeStrategy }
    )
    // 资产页改角色名（source='edit'）与主档改名的下游一致：按稳定 project_character_id 配对前后名字同步分镜引用。
    if (prevMasterName.size) {
      for (const row of query('SELECT project_character_id, name FROM characters WHERE episode_id = ? AND project_character_id IS NOT NULL', [epNumForCharRename])) {
        const oldName = prevMasterName.get(Number(row.project_character_id))
        if (oldName && row.name && row.name !== oldName) {
          propagateAssetRename(epNumForCharRename, { kind: 'character', assetId: Number(row.project_character_id), oldName, newName: row.name })
        }
      }
    }
    // 主档名变化跨集补齐：对保存前后绑定过该主档的所有集按主档 ID 传播分镜引用（同主档 PUT 口径，幂等）。
    if (projectIdForRename && prevProjectMasterNames.size) {
      for (const row of query('SELECT id, name FROM project_characters WHERE project_id = ?', [projectIdForRename])) {
        const mid = Number(row.id)
        const oldName = prevProjectMasterNames.get(mid)
        if (!oldName || !row.name || row.name === oldName) continue
        const epIds = new Set(prevBoundEpByMaster.get(mid) || [])
        for (const r of query('SELECT DISTINCT episode_id FROM characters WHERE project_character_id = ?', [mid])) epIds.add(Number(r.episode_id))
        for (const eid of epIds) {
          propagateAssetRename(eid, { kind: 'character', assetId: mid, oldName, newName: row.name })
        }
      }
    }
    return wr
  })
  // 提交后英文补译/告警/旧文件收尾为非致命项：补译内部 LLM 失败已自消化，此处再兜 DB 写异常（只记 warn 仍返回已提交结果）
  try {
    // 批量保存显式改写/清空角色形象与音色时，被替换且无其它引用的旧文件在事务外回收（旧图已入版本带者受引用保护保留）
    if (writeResult?.staleFiles?.length) {
      removeLocalUploads(filterUnreferencedUploadUrls(writeResult.staleFiles))
    }
    // 抽取保存且闸门纠正了 IP 角色外观：事务外按正确中文补齐英文外观（出片消费英文）
    if (episode?.project_id && source === 'extract') {
      await ensureCharactersEnglish(episode.project_id, writeResult?.pendingEnglish || [])
    }
    // 编辑保存：中文是唯一事实源，英文一律按当前中文重建（同中文命中翻译缓存，零重复扣费）
    if (episode?.project_id && masterDescBefore) {
      const changedIds = query(
        'SELECT id, description, name_en, description_en FROM project_characters WHERE project_id = ?',
        [episode.project_id]
      )
        .filter((m) => (masterDescBefore.get(m.id) ?? null) !== (m.description || '')
          || !String(m.name_en || '').trim() || !String(m.description_en || '').trim())
        .map((m) => m.id)
      if (changedIds.length) await ensureCharactersEnglish(episode.project_id, changedIds)
    }

    resolveClearedAssetDescAlerts({ items: guardItems, issues: descGuardIssues, episodeId: Number(req.params.id) })
  } catch (postErr) {
    console.warn('[/characters] 保存后英文补译/告警收尾失败（角色已提交落库，仍正常返回）:', postErr.message)
  }
  const result = mergeMasterIntoEpisodeCharacters(
    query('SELECT * FROM characters WHERE episode_id = ? ORDER BY id', [req.params.id])
  )
  return res.json(result)
  } catch (e) {
    console.error('[/characters] 保存失败:', e)
    return res.status(e.status || 500).json({ error: e.message || '保存角色失败' })
  }
})

router.post('/:id/props', async (req, res) => {
  // 外层兜底 try/catch：Express 4 不接 async rejected promise，核心写库异常必须转 JSON 响应
  try {
  const { props = [], source = 'edit', allowEmpty = false, removedNames = [] } = req.body
  // allowEmpty 仅信任人工编辑入口（前端资产页删光最后一个道具是合法状态），
  // 口径同 scenes(:738)：抽取等自动化来源仍拒绝空列表，防误清空。
  if (!Array.isArray(props) || (props.length === 0 && !(source === 'edit' && allowEmpty === true))) {
    return res.status(400).json({ error: '道具列表不能为空，已拒绝保存以保护现有数据' })
  }
  const episodeId = Number(req.params.id)

  // 资产描述可见性否定闸门（人工编辑/抽取保存统一入口）：在事务外判定，默认只告警，
  // ASSET_DESC_GUARD_BLOCK=1 时升级为 400。stateEn 一并查（出片注入的是 descEn + stateEn）。
  const guardItems = (Array.isArray(props) ? props : []).map((p) => ({
    name: p?.name || '',
    fields: [
      { label: 'description', value: p?.description || '', lang: 'zh' },
      // 与保存语义同口：编辑保存忽略载荷英文并按旧英文/新中文重译，只对 extract 载荷校验英文。
      ...(source === 'extract' ? [{ label: 'description_en', value: p?.descriptionEn ?? p?.description_en ?? '', lang: 'en' }] : []),
      ...collectPropStateFields(p?.name),
    ],
  }))
  const descGuardIssues = guardAssetBatch({
    kind: 'prop',
    episodeId,
    mode: 'route',
    items: guardItems,
  }).issues
  if (shouldBlockAssetDesc(descGuardIssues)) return res.status(400).json(descGuardRejection(descGuardIssues))

  // 提取路径的风险预检/快照在 assetPipeline.persistAssets（/generate/assets）统一做；
  // 本路由只服务资产页手工保存（source='extract' 的历史 guard 入口已删，2026-10-25）。
  // 重建走与提取共用的唯一实现（isExtract 分支承载两侧各自既有的字段语义）。
  // 道具整表重建后 id 全变，不能用新 id 反推旧引用。前端详情保存是原地改 target.name、保留旧 p.id 提交，
  // 新建项用 makeLocalId()（Date.now()*1000 量级）不会撞上库内自增旧 id——按提交里的旧 p.id 精确配对改名。
  const prevPropRows = query('SELECT id, name, image_url FROM props WHERE episode_id = ?', [episodeId])
  const prevPropNameById = new Map(prevPropRows.map((r) => [Number(r.id), String(r.name)]))
  const propRenames = []
  const seenRenameOld = new Set()
  for (const p of Array.isArray(props) ? props : []) {
    if (!p || typeof p !== 'object') continue
    const prevName = prevPropNameById.get(Number(p.id))
    const nextName = String(p.name || '').trim()
    if (prevName && nextName && prevName !== nextName && !seenRenameOld.has(prevName)) {
      seenRenameOld.add(prevName)
      propRenames.push({ oldName: prevName, newName: nextName })
    }
  }
  // 人工编辑保存同批道具名唯一预检：撞名改名会让两个不同道具同名，传播时名字引用合并丢失。
  if (source !== 'extract') {
    const seenPropNames = new Set()
    for (const p of Array.isArray(props) ? props : []) {
      const nm = String(typeof p === 'string' ? p : (p?.name || '')).trim()
      if (!nm) continue
      if (seenPropNames.has(nm)) {
        return res.status(409).json({ code: 'DUPLICATE_PROP_NAME', error: `本集道具名称重复：「${nm}」。同一集内道具名称需唯一，请先改名或合并后再保存` })
      }
      seenPropNames.add(nm)
    }
  }

  // 先重建道具表，再「单遍同时」传播改名（A→B、B→C 或互换改名不能顺序单改两次，否则会二次串名），
  // 最后处理显式删除（只信 removedNames）；三者包在同一事务，中途异常整体回滚不留半改名状态。
  transaction(() => {
    rebuildEpisodeProps(episodeId, props, { isExtract: source === 'extract' })
    if (propRenames.length) propagatePropRenameMap(episodeId, propRenames)
    if (Array.isArray(removedNames) && removedNames.length) propagatePropDelete(episodeId, removedNames)
  })

  // 提交后收尾（英文补译/告警/历史与文件清理）为非致命项：任何异常只记 warn，仍返回已提交结果
  try {
    // 英文名/英文描述为空且中文非空的道具，按中文补译（同中文命中缓存，不重复扣费）
    await ensurePropsEnglish(episodeId)
    resolveClearedAssetDescAlerts({ items: guardItems, issues: descGuardIssues, episodeId })
    // 删道具后的版本带与文件闭环：存活/改名道具的历史已在 rebuildEpisodeProps 内重挂到新 id，
    // 仍挂在旧道具 id 下的历史行只属于已删除道具（此前删道具后历史行永久孤儿、图不回收）。
    // 文件清理统一走引用过滤：仍被新道具行或其它记录引用的共享文件不会被删。
    const prevPropIds = prevPropRows.map((r) => Number(r.id))
    const removedFileCandidates = prevPropRows.map((r) => r.image_url).filter(Boolean)
    if (prevPropIds.length) {
      const ph = prevPropIds.map(() => '?').join(',')
      for (const h of query(
        `SELECT image_url AS u FROM asset_image_history WHERE asset_type = 'prop' AND asset_id IN (${ph})`,
        prevPropIds
      )) {
        if (h.u) removedFileCandidates.push(h.u)
      }
      execute(`DELETE FROM asset_image_history WHERE asset_type = 'prop' AND asset_id IN (${ph})`, prevPropIds)
    }
    try {
      if (removedFileCandidates.length) removeLocalUploads(filterUnreferencedUploadUrls(removedFileCandidates))
    } catch (e) {
      console.warn('[props] 删除道具文件回收失败（不回滚已保存数据）:', e.message)
    }
  } catch (postErr) {
    console.warn('[/props] 保存后补译/收尾清理失败（道具已提交落库，仍正常返回）:', postErr.message)
  }
  const result = query('SELECT * FROM props WHERE episode_id = ? ORDER BY id', [episodeId])
  return res.json(result)
  } catch (e) {
    console.error('[/props] 保存失败:', e)
    return res.status(e.status || 500).json({ error: e.message || '保存道具失败' })
  }
})

router.post('/:id/scenes', async (req, res) => {
  // 外层兜底 try/catch：Express 4 不接 async rejected promise，核心写库异常必须转 JSON 响应
  try {
  const { scenes = [], source = 'edit', allowEmpty = false } = req.body
  if (!Array.isArray(scenes) || (scenes.length === 0 && !(source === 'edit' && allowEmpty === true))) {
    return res.status(400).json({ error: '场景列表不能为空，已拒绝保存以保护现有数据' })
  }
  const episodeId = Number(req.params.id)

  // 资产描述可见性否定闸门：场景的 DB 字段是 summary / summary_en（不是 description）。
  // 「无人物/空镜」属存在性否定，是空镜规范里的合法表述，闸门已豁免，不会误拦。
  const guardItems = (Array.isArray(scenes) ? scenes : []).map((s) => ({
    name: s?.name || s?.title || '',
    fields: [
      { label: 'summary', value: s?.description ?? s?.summary ?? '', lang: 'zh' },
      // 编辑保存忽略载荷英文并按旧英文/新中文重译，只对 extract 载荷校验英文（同角色/道具口径）。
      ...(source === 'extract' ? [{ label: 'summary_en', value: s?.summaryEn ?? s?.summary_en ?? '', lang: 'en' }] : []),
    ],
  }))
  const descGuardIssues = guardAssetBatch({
    kind: 'scene',
    episodeId,
    mode: 'route',
    items: guardItems,
  }).issues
  if (shouldBlockAssetDesc(descGuardIssues)) return res.status(400).json(descGuardRejection(descGuardIssues))

  // 场景资产名治理：手工保存同样剥离混入名称的内外景/时间元信息，保留图片与描述。
  for (const scene of scenes) {
    const rawName = String(scene?.name || scene?.title || '').trim()
    if (!rawName) continue
    const normalizedName = normalizeSceneAssetName(rawName)
    if (!normalizedName || normalizedName === rawName) continue
    if (scene.name !== undefined) scene.name = normalizedName
    if (scene.title !== undefined) scene.title = normalizedName
  }

  // 同集场景标题必须唯一：scenes 无 (episode_id,title) 唯一约束兜底，改名撞名或同批提交两个同名场景
  // 会落出两条同名场景资产，令 shots.scene_assets 与提示词主体指代歧义。事务前整批预检，重名 409 零写库。
  const seenSceneTitles = new Set()
  for (let i = 0; i < scenes.length; i++) {
    const title = String(scenes[i]?.name || scenes[i]?.title || `场景${i + 1}`).trim()
    if (!title) continue
    if (seenSceneTitles.has(title)) {
      return res.status(409).json({ code: 'DUPLICATE_SCENE_NAME', error: `本集场景名称重复：「${title}」。同一集内场景名称需唯一，请先改名或合并后再保存` })
    }
    seenSceneTitles.add(title)
  }

  // 提取路径的风险预检/快照在 assetPipeline.persistAssets（/generate/assets）统一做；
  // 本路由只服务资产页手工保存（source='extract' 的历史 guard 入口已删，2026-10-25）。
  // 场景重建与提取侧刻意不同：编辑按 id 就地更新（保住场景行 id、改名联动分镜名字数组），
  // 提取整表重删重插 + 引用重挂（LLM 输出无 id）——两套策略各有其因，不合并。

  // 删场景/锚点后的文件回收候选（事务提交后统一做引用过滤删除，失败不回滚数据）
  const removedFileCandidates = []
  transaction(() => {
    // 旧值兜底源必须取全要兜底的列（2026-10-24）：此前漏 air_medium/time_of_day，
    // 下方 `old?.air_medium` 恒 undefined，重提取时介质/时段旧值会被静默清空。
    const oldEn = new Map(
      query('SELECT title, title_en, summary_en, lighting_en, location, summary, air_medium, time_of_day, air_medium_en, time_of_day_en FROM scenes WHERE episode_id = ?', [episodeId])
        .map((r) => [r.title, r])
    )
    const stateSnapshot = snapshotAssetStatesForNames('scene', [
      ...oldEn.keys(),
      ...scenes.map((s, i) => s.name || s.title || `场景${i + 1}`),
    ])
    const oldRowsTx = query('SELECT * FROM scenes WHERE episode_id = ? ORDER BY scene_number', [episodeId])
    const oldById = new Map(oldRowsTx.map((r) => [r.id, r]))
    const oldByTitle = new Map(oldRowsTx.map((r) => [r.title, r]))
    const seenOldIds = new Set()
    let inserted = 0
    let contentChanged = 0

    for (let i = 0; i < scenes.length; i++) {
      const s = scenes[i]
      const name = s.name || s.title || `场景${i + 1}`
      const imgUrl = s.image_url || s.imageUrl || ''
      const rawProps = Array.isArray(s.propNames) ? s.propNames : (Array.isArray(s.props) ? s.props : [])
      let finalSceneId = null
      const propNames = rawProps.map(String).filter(Boolean)
      const old = oldEn.get(name)
      const finalSummary = s.description || s.summary || ''
      const finalLightingEn = s.lightingEn ?? old?.lighting_en ?? ''
      const finalLocation = s.location
        ?? (source === 'extract' ? old?.location : undefined)
        ?? name
      // 编辑保存只维护中文（前端不再提交英文字段，传入值一律忽略）：
      // 中文摘要没变保留库内旧英文（出片文本稳定，不调 LLM）；变了/新建清空英文，
      // 由事务外 ensureScenesEnglish 按新中文重译回填（旧实现变了仍保留旧英文，
      // ensure 只补空不重译 → 出片英文与新中文不符，2026-10-25 对齐注释承诺的语义）。
      // lighting_en 由空间组流程承载，不在派生范围。抽取保存语义不变（extractGuard 契约）。
      const zhSummaryUnchanged = Boolean(old) && (old.summary || '') === finalSummary
      const keptSceneEn = source !== 'extract'
        ? (zhSummaryUnchanged
          ? { title_en: old.title_en || '', summary_en: old.summary_en || '' }
          : { title_en: '', summary_en: '' })
        : { title_en: s.titleEn ?? old?.title_en ?? '', summary_en: s.summaryEn ?? old?.summary_en ?? '' }
      const finalTitleEn = keptSceneEn.title_en
      const finalSummaryEn = keptSceneEn.summary_en
      const finalSpaceType = (s.spaceType || s.space_type)
        || (source === 'extract' ? old?.space_type : undefined)
        || ''
      const finalSpaceEvidence = (s.spaceEvidence || s.space_evidence)
        || (source === 'extract' ? old?.space_evidence : undefined)
        || ''
      // 空气介质层（Skill §四C）：留空=模型自由发挥，默认「清洁空气，无介质」。
      // 字段缺失 ≠ 清空：编辑保存没带 air_medium（老前端/其它调用方）时保留库内旧值，
      // 只有显式传空串（用户在弹窗里清空）才落 ''。否则设定页任何一次场景保存
      // 都会把提取时填好的介质/时段连带英文版一起抹掉。
      const finalAirMedium = source === 'extract'
        ? ((s.airMedium || s.air_medium) || old?.air_medium || '')
        : String(s.airMedium ?? s.air_medium ?? old?.air_medium ?? '')
      // 时段（防跨镜光线漂移）：从剧本时间描写提取，旧值兜底，口径同 air_medium
      const finalTimeOfDay = source === 'extract'
        ? ((s.timeOfDay || s.time_of_day) || old?.time_of_day || '')
        : String(s.timeOfDay ?? s.time_of_day ?? old?.time_of_day ?? '')
      // 出片消费的英文版（2026-10-24）：与 title_en/summary_en 同纪律（见上方 keptSceneEn
      // 与 assetEnglish.js 头注释）——编辑保存只维护中文。
      // ★ edit 模式必须忽略传入英文：前端提交的是完整 scene 对象（GET /:id 全列展开），
      //   会把库内旧英文原样回传，那不是「新英文」。若凭「有英文传入」判定已同步，
      //   中文改介质后旧英文会被保留 → 中文「浓雾」配旧英文「clean air」，出片画晴天。
      //   故只看中文是否变化：没变 → 保留库内旧英文（出片文本稳定，不调 LLM）；
      //   变了 → 清空，由事务外 ensureScenesEnglish 按新中文重译回填。
      // extract 模式采用 LLM 新产出（CJK 校验，含中文丢空），旧值兜底。
      const pickSceneFieldEn = (incoming, prev, zhChanged) => {
        if (source !== 'extract') return zhChanged ? '' : String(prev || '')
        const v = String(incoming || '').trim()
        return v && !CJK_DIRTY_RE.test(v) ? v : String(prev || '')
      }
      const airMediumZhChanged = Boolean(old) && String(old.air_medium || '').trim() !== String(finalAirMedium || '').trim()
      const timeOfDayZhChanged = Boolean(old) && String(old.time_of_day || '').trim() !== String(finalTimeOfDay || '').trim()
      const finalAirMediumEn = pickSceneFieldEn(s.airMediumEn || s.air_medium_en, old?.air_medium_en, airMediumZhChanged)
      const finalTimeOfDayEn = pickSceneFieldEn(s.timeOfDayEn || s.time_of_day_en, old?.time_of_day_en, timeOfDayZhChanged)

      let target = null
      const rawId = Number(s.id)
      if (rawId && oldById.has(rawId)) {
        target = oldById.get(rawId)
      } else {
        const byTitle = oldByTitle.get(name)
        if (byTitle && !seenOldIds.has(byTitle.id)) target = byTitle
      }

      if (target) {
        seenOldIds.add(target.id)
        if (target.scene_number !== i + 1 || target.title !== name || (target.summary || '') !== finalSummary) contentChanged++
        // 键未提交 ≠ 清空：部分载荷只传 id/name/description 时不把未带的 summary 与参考图抹成空串；
        // 显式提交 '' 仍按清空处理（原有表单语义不变）。imgChanged/gen_context 以最终图地址计算。
        const finalSummaryVal = (s.description !== undefined || s.summary !== undefined) ? finalSummary : String(target.summary || '')
        const finalImgUrl = (s.image_url !== undefined || s.imageUrl !== undefined) ? imgUrl : String(target.image_url || '')
        const imgChanged = String(finalImgUrl || '').split('?')[0] !== String(target.image_url || '').split('?')[0]
        const genContext = imgChanged ? '' : (target.gen_context || '')
        // 手工换图（素材库换封面等）同步进版本带：旧图未入过历史先补 initial、新图补一行，
        // 否则换图后旧图不可回退、新图也不在当前版本带里（is_current 无对应行）。
        if (imgChanged) {
          const normHistUrl = (u) => String(u || '').split('?')[0]
          const prevImgBare = normHistUrl(target.image_url)
          const nextImgBare = normHistUrl(imgUrl)
          const histRows = query("SELECT image_url FROM asset_image_history WHERE asset_type = 'scene' AND asset_id = ?", [target.id])
          if (prevImgBare && !histRows.some((h) => normHistUrl(h.image_url) === prevImgBare)) {
            execute("INSERT INTO asset_image_history (asset_type, asset_id, image_url, description, source, instruction) VALUES ('scene', ?, ?, ?, 'initial', '历史版本')",
              [target.id, prevImgBare, target.summary || ''])
          }
          if (nextImgBare && !histRows.some((h) => normHistUrl(h.image_url) === nextImgBare)) {
            execute("INSERT INTO asset_image_history (asset_type, asset_id, image_url, description, source, instruction) VALUES ('scene', ?, ?, ?, 'upload', '替换封面')",
              [target.id, nextImgBare, finalSummaryVal || ''])
          }
        }
        execute(
          'UPDATE scenes SET scene_number = ?, title = ?, summary = ?, image_url = ?, prop_names = ?, title_en = ?, summary_en = ?, lighting_en = ?, location = ?, space_type = ?, space_evidence = ?, air_medium = ?, time_of_day = ?, air_medium_en = ?, time_of_day_en = ?, gen_context = ? WHERE id = ?',
          [i + 1, name, finalSummaryVal, finalImgUrl, JSON.stringify(propNames),
            (s.description === undefined && s.summary === undefined && target.title === name) ? String(target.title_en || '') : finalTitleEn,
            (s.description === undefined && s.summary === undefined) ? String(target.summary_en || '') : finalSummaryEn,
            finalLightingEn, finalLocation, finalSpaceType, finalSpaceEvidence, finalAirMedium, finalTimeOfDay, finalAirMediumEn, finalTimeOfDayEn, genContext, target.id]
        )
        // L3③-c 场景改名传播：title 变化时按场景行 id 同步 shots 名字数组
        if (String(target.title || '') !== String(name || '')) {
          propagateAssetRename(episodeId, { kind: 'scene', assetId: target.id, oldName: target.title, newName: name })
        }
        finalSceneId = target.id
      } else {
        inserted++
        const ins = execute(
          'INSERT INTO scenes (episode_id, scene_number, title, summary, image_url, prop_names, title_en, summary_en, lighting_en, location, space_type, space_evidence, air_medium, time_of_day, air_medium_en, time_of_day_en) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [episodeId, i + 1, name, finalSummary, imgUrl, JSON.stringify(propNames), finalTitleEn, finalSummaryEn, finalLightingEn, finalLocation, finalSpaceType, finalSpaceEvidence, finalAirMedium, finalTimeOfDay, finalAirMediumEn, finalTimeOfDayEn]
        )
        finalSceneId = Number(ins.lastInsertRowid) || null
      }
    }

    const deletedRows = oldRowsTx.filter((r) => !seenOldIds.has(r.id))
    for (const r of deletedRows) {
      execute('DELETE FROM scenes WHERE id = ?', [r.id])
      if (r.image_url) removedFileCandidates.push(r.image_url)
    }
    // 被删场景的图片历史行与旧图一并清理（存活场景 id 保持不变、历史不受影响）；
    // 此前删场景后历史行永久孤儿、文件无人回收（与删道具/删集同口径）。
    if (deletedRows.length) {
      const delIds = deletedRows.map((r) => Number(r.id))
      const ph = delIds.map(() => '?').join(',')
      for (const h of query(
        `SELECT image_url AS u FROM asset_image_history WHERE asset_type = 'scene' AND asset_id IN (${ph})`,
        delIds
      )) {
        if (h.u) removedFileCandidates.push(h.u)
      }
      execute(`DELETE FROM asset_image_history WHERE asset_type = 'scene' AND asset_id IN (${ph})`, delIds)
    }

    execute('DELETE FROM scene_analysis WHERE episode_id = ? AND scene_id NOT IN (SELECT id FROM scenes WHERE episode_id = ?)', [episodeId, episodeId])
    const deadSpatial = query(
      `SELECT anchor_key, image_url FROM scene_anchors WHERE episode_id = ? AND anchor_type = 'spatial' AND scene_id NOT IN (SELECT id FROM scenes WHERE episode_id = ?)`,
      [episodeId, episodeId]
    )
    for (const row of deadSpatial) {
      if (row.image_url) removedFileCandidates.push(row.image_url)
      execute(`UPDATE spatial_group_review SET status = 'pending', baseline_image_url = '', updated_at = CURRENT_TIMESTAMP WHERE episode_id = ? AND spatial_group = ?`, [episodeId, row.anchor_key])
      execute(`DELETE FROM scene_anchors WHERE episode_id = ? AND anchor_type = 'spatial' AND anchor_key = ?`, [episodeId, row.anchor_key])
    }
    const deadSceneAnchors = query(
      `SELECT image_url FROM scene_anchors WHERE episode_id = ? AND anchor_type = 'scene' AND scene_id NOT IN (SELECT id FROM scenes WHERE episode_id = ?)`,
      [episodeId, episodeId]
    )
    for (const row of deadSceneAnchors) if (row.image_url) removedFileCandidates.push(row.image_url)
    execute(`DELETE FROM scene_anchors WHERE episode_id = ? AND anchor_type = 'scene' AND scene_id NOT IN (SELECT id FROM scenes WHERE episode_id = ?)`, [episodeId, episodeId])

    restoreAssetStates(stateSnapshot)

    // 手动保存（source != extract）不做 AI 重析：把尚未归组的场景兜底补成「一场一组」，
    // 让新场景直接以组卡形态出现；再把指纹对齐到当前场景列表，让 ensureSceneAnalysis
    // 命中缓存、不触发 LLM。只有「重新提取资产」（source='extract'）才会让 AI 重新分组。
    if (source !== 'extract') {
      normalizeSceneGrouping(episodeId)
      const live = query('SELECT id, scene_number, title, summary, image_url FROM scenes WHERE episode_id = ? ORDER BY scene_number', [episodeId])
      execute('UPDATE scene_analysis SET fingerprint = ? WHERE episode_id = ?', [analysisFingerprint(live), episodeId])
    }
  })

  // 提交后收尾（英文补译/告警/文件回收）为非致命项：任何异常只记 warn，仍返回已提交结果
  try {
    // 英文名/英文摘要为空且中文摘要非空的场景，按中文补译（同中文命中缓存，不重复扣费）
    await ensureScenesEnglish(episodeId)
    resolveClearedAssetDescAlerts({ items: guardItems, issues: descGuardIssues, episodeId })
    // 删场景/失效锚点后的文件回收（引用过滤保护仍被其它记录引用的共享文件）
    try {
      if (removedFileCandidates.length) removeLocalUploads(filterUnreferencedUploadUrls(removedFileCandidates))
    } catch (e) {
      console.warn('[scenes] 删除场景文件回收失败（不回滚已保存数据）:', e.message)
    }
  } catch (postErr) {
    console.warn('[/scenes] 保存后补译/收尾清理失败（场景已提交落库，仍正常返回）:', postErr.message)
  }

  const result = query('SELECT * FROM scenes WHERE episode_id = ? ORDER BY scene_number', [episodeId])

  return res.json(result)
  } catch (e) {
    console.error('[/scenes] 保存失败:', e)
    return res.status(e.status || 500).json({ error: e.message || '保存场景失败' })
  }
})

router.post('/:id/extract-info', (req, res) => {
  const { assetsScriptFp } = req.body
  if (!assetsScriptFp || !String(assetsScriptFp).trim()) {
    return res.status(400).json({ error: 'assetsScriptFp 必填' })
  }
  const episode = queryOne('SELECT id FROM episodes WHERE id = ?', [req.params.id])
  if (!episode) return res.status(404).json({ error: '集不存在' })
  execute('UPDATE episodes SET assets_script_fp = ? WHERE id = ?', [String(assetsScriptFp), req.params.id])
  res.json({ success: true })
})

// 分镜文档落库（生成/导入/前端保存共用入口）：normalize → 契约校验 → diff 合并场次与镜头 →
// 剪枝回收 → 指纹/确认态/英文同步。2026-10-11 从 POST /:id/storyboard 提取为可复用函数：
// 生成路由改为服务端直接落库，杜绝「生成完成但页面已刷新，结果无人保存」（实测 2026-10-11
// 用户生成中途刷新，旧分镜已清空、新分镜无人落库，整集分镜丢失）。
// 返回 { body } 或 { error: true, status, body }，HTTP 映射由调用方负责。
const semanticReviewRuns = new Set()
// 显式用户操作才调用模型；GET、普通扫描和部署升级均不自动收费核对旧稿。
router.post('/:id/storyboard/semantic-review', async (req, res) => {
  const episodeId = Number(req.params.id)
  if (semanticReviewRuns.has(episodeId)) return res.status(409).json({ error: '本集正在核对内容，请等待本次结果' })
  const context = loadStoryboardReviewContext(episodeId)
  if (!context) return res.status(404).json({ error: '剧集不存在' })
  semanticReviewRuns.add(episodeId)
  let reviewed = 0
  const issues = []
  try {
    for (const scene of context.storyboardScenes) {
      const shots = query('SELECT * FROM shots WHERE storyboard_scene_id=? ORDER BY start_time,id', [scene.id])
      if (!shots.length) continue
      const scope = scopeForStoryboardScene(context, scene)
      if (!scope) { issues.push({ message: `场 ${scene.scene_number} 尚未关联剧本原文` }); continue }
      try {
        const options = await prepareSceneReview(scope, context.assets, storyboardReviewOptions(episodeId, chatCompletion))
        const result = await reviewCreativeScene(scope, { shots }, context.assets, options)
        const saved = persistStoryboardReviewProofs(episodeId, shots.map((shot) => ({
          shotId: shot.id, semanticReview: reviewProofForShot(shot, result),
        })))
        reviewed += saved.updated.length
        issues.push(...(result.issues || []), ...saved.rejected.map((entry) => ({ shotId: entry.shotId, message: entry.reason })))
        // 只有真正带疑点（或复核没跑通）的 uncertain 才提示待核对；「空 uncertain」已被判定为
        // 无效复核并按 pass 落库，再报「仍需核对」会让用户看到「8 镜全过 + 仍需核对」自相矛盾。
        if (result.verdict === 'uncertain' && (result.issues?.length || result.failed)) issues.push({ message: '本场仍需核对：' + semanticReviewNotes(result) })
      } catch (error) { issues.push({ message: `场 ${scene.scene_number} 核对未完成：${error.message}` }) }
    }
    const scan = applyContractScan(episodeId)
    const summary = scan.semanticSummary
    // 确认态不再因单镜 clear-conflict 整集清零（2026-11-23「红条只卡那一镜」）：冲突镜自身的
    // 证明状态就会挡住它的出片，其余镜不该被牵连；稿子变了导致确认失真的场景由 proof 指纹
    // （shotFp / sourceFp → stale）覆盖，不靠这里连坐。
    return res.json({ success: true, reviewed, total: summary?.total || 0, passed: summary?.pass || 0,
      pending: summary?.pending || 0, issues })
  } catch (error) {
    return res.status(error.status || 502).json({ error: `内容核对未完成：${error.message}` })
  } finally { semanticReviewRuns.delete(episodeId) }
})

export function saveStoryboardDocument(episodeId, { storyboardScenes: incomingStoryboardScenes = [], storyboard_confirmed, storyboard_source } = {}) {
  const defaultFieldSource = resolveStoryboardSource(storyboard_source)
  const storyboardScenes = normalizeStoryboardDocument({ scenes: incomingStoryboardScenes, source: defaultFieldSource }).scenes
  if (!Array.isArray(storyboardScenes) || storyboardScenes.length === 0) {
    return { error: true, status: 400, body: { error: 'storyboardScenes 不能为空' } }
  }
  // 草稿与确认分流：只有未确认草稿走前置校验兜底（保证 JSON 列合法、时长为正数、草稿能落库可编辑）；
  // wantsConfirmed 路径的所有硬校验与 422 行为一字不动。
  const wantsConfirmed = storyboard_confirmed === true || storyboard_confirmed === 1 || storyboard_confirmed === '1' || storyboard_confirmed === 'true'
  const draftWarnings = []

  const episode = queryOne('SELECT id, script_content FROM episodes WHERE id = ?', [episodeId])
  if (!episode) return { error: true, status: 404, body: { error: '集不存在' } }
  // 校验与写入使用同一份有效语义；旧客户端未提交字段时先合并既有值。
  const previousShots = query(`SELECT s.*, ss.scene_number, ss.location_refs_json FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id WHERE ss.episode_id = ? ORDER BY ss.scene_number, s.start_time, s.id`, [episodeId])
  const previousBindings = new Map()
  for (const binding of query(`SELECT sb.shot_id, sb.beat_id FROM shot_script_beats sb JOIN shots s ON s.id = sb.shot_id JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id WHERE ss.episode_id = ? ORDER BY sb.ordinal, sb.beat_id`, [episodeId])) {
    if (!previousBindings.has(binding.shot_id)) previousBindings.set(binding.shot_id, [])
    previousBindings.get(binding.shot_id).push(binding.beat_id)
  }
  const previousByInput = new WeakMap()
  const claimed = new Set()
  const semanticFields = [['characterPresence', 'character_presence_json'], ['relations', 'shot_relations_json'], ['factBindings', 'shot_fact_bindings_json']]
  const stateAssets = loadStateAssets(episodeId)
  const previousStateScenes = query('SELECT * FROM storyboard_scenes WHERE episode_id = ?', [episodeId])
  for (const [sceneIndex, scene] of storyboardScenes.entries()) {
    const previousScene = previousStateScenes.find((row) => row.id === scene.id) || previousStateScenes.find((row) => row.scene_number === sceneIndex + 1)
    try {
      let bound
      try {
        bound = prepareLocationRefs(scene.locationRefs ?? scene.location_refs_json, previousScene?.location_refs_json, stateAssets)
      } catch (e) {
        // 草稿一定能落库：位置引用校验失败（中文标签过期/结构非法）时不阻断草稿保存，
        // 保留原有场级位置引用并写草稿告警；确认态与已锁定镜冲突（409）仍走原硬门。
        if (wantsConfirmed || e.status === 409) throw e
        let fallbackBound = { refs: [], json: '', warnings: [] }
        if (previousScene?.location_refs_json) {
          try {
            const prevBound = prepareLocationRefs(previousScene.location_refs_json, previousScene.location_refs_json, stateAssets)
            fallbackBound = { refs: prevBound.refs, json: prevBound.json, warnings: [] }
          } catch { /* 旧引用也不合法时退回空目录 */ }
        }
        bound = fallbackBound
        draftWarnings.push({
          code: e.code || 'STORYBOARD_LOCATION_REFS_INVALID',
          sceneNumber: sceneIndex + 1,
          message: `场 ${sceneIndex + 1} 位置引用未通过校验（草稿已保留原有位置引用，确认分镜前请核对）：${e.message}`,
        })
      }
      for (const lockedShot of previousShots.filter((row) => row.storyboard_scene_id === previousScene?.id && row.locked)) {
        if (JSON.stringify(locationRefsForShot(lockedShot, previousScene.location_refs_json)) !== JSON.stringify(locationRefsForShot(lockedShot, bound.refs))) {
          throw Object.assign(new Error(`位置引用变更会影响已锁定的镜 ${lockedShot.shot_number}，请先解锁后修改`), { status: 409 })
        }
      }
      scene.locationRefs = bound.refs
      scene.location_refs_json = bound.json
    } catch (e) { return { error: true, status: e.status || 422, body: { error: e.message, code: e.code } } }
    const pool = () => previousShots.filter((row) => row.scene_number === sceneIndex + 1 && !claimed.has(row.id))
    for (const shot of scene.shots || []) {
      const uid = shot.shotUid || shot.shot_uid
      const desc = String(shot.description || '').trim()
      let previous = previousShots.find((row) => uid && row.shot_uid === uid && !claimed.has(row.id))
        || pool().find((row) => row.shot_number === shot.shotNumber)
      if (previous && desc && String(previous.description || '').trim() !== desc) {
        previous = pool().find((row) => String(row.description || '').trim() === desc) || previous
      }
      previous ||= (desc && pool().find((row) => String(row.description || '').trim() === desc)) || pool()[0]
      if (previous) { previousByInput.set(shot, previous); claimed.add(previous.id) }
      try { Object.assign(shot, prepareShotStateInput(shot, previous || {}, { assets: stateAssets, locationRefs: scene.locationRefs })) }
      catch (e) {
        if (wantsConfirmed) return { error: true, status: e.status || 422, body: { error: `镜 ${shot.shotNumber}：${e.message}`, code: e.code, issues: e.issues } }
        // 草稿状态结构准备失败：不写半截坏结构，三组别名全置 ''（persistShotStateFields 写空列、保留文本列），确认前再修。
        for (const key of ['initialState', 'initialStateJson', 'initial_state_json']) shot[key] = ''
        for (const key of ['finalState', 'finalStateJson', 'final_state_json']) shot[key] = ''
        draftWarnings.push({ code: e.code || 'SHOT_STATE_INVALID', shotNumber: shot.shotNumber,
          message: `镜 ${shot.shotNumber} 状态结构未通过准备校验（草稿已保留文本并暂存空状态列，确认分镜前请核对）：${e.message}` })
      }
      for (const [camel, column] of semanticFields) {
        const raw = shot[camel] !== undefined ? shot[camel] : shot[column]
        if (raw === undefined && previous) shot[camel] = semanticResponseValue(previous[column])
        else if (raw !== undefined) shot[camel] = raw
        if (parseSemanticArray(shot[camel]).status === 'invalid') {
          if (wantsConfirmed) return { error: true, status: 422, body: { error: `镜 ${shot.shotNumber} 的 ${camel} 必须是数组或有效的 JSON 数组`, code: 'SCRIPT_SEMANTICS_JSON_INVALID' } }
          shot[camel] = []
          draftWarnings.push({ code: 'SCRIPT_SEMANTICS_JSON_INVALID', shotNumber: shot.shotNumber, message: `镜 ${shot.shotNumber} 的 ${camel} 不是有效数组，草稿已暂置为空数组，请核对后确认` })
        }
      }
      if (shot.scriptBeatIds === undefined && previous) {
        const submittedSpan = shot.scriptSpan ?? shot.script_span
        if (submittedSpan === undefined || String(submittedSpan || '').trim() === String(previous.script_span || '').trim()) {
          shot.scriptBeatIds = previousBindings.get(previous.id) || []
          if (submittedSpan === undefined) shot.scriptSpan = previous.script_span || ''
        }
      }
      if (shot.scriptBeatIds !== undefined && parseSemanticArray(shot.scriptBeatIds).status !== 'valid') {
        if (wantsConfirmed) return { error: true, status: 422, body: { error: `镜 ${shot.shotNumber} 的 scriptBeatIds 必须是数组`, code: 'SCRIPT_SEMANTICS_JSON_INVALID' } }
        shot.scriptBeatIds = []
        draftWarnings.push({ code: 'SCRIPT_SEMANTICS_JSON_INVALID', shotNumber: shot.shotNumber, message: `镜 ${shot.shotNumber} 的 scriptBeatIds 不是有效数组，草稿已暂置为空数组，请核对后确认` })
      }
      if (shot.scriptBeatIds !== undefined) shot.scriptBeatIds = parseSemanticArray(shot.scriptBeatIds).entries
      if (shot.timingPlan === undefined && shot.timing_plan_json === undefined && previous) shot.timingPlan = timingPlanValue(previous.timing_plan_json)
      // 草稿 dialogue 预清洗：坏 JSON 绝不写库（GET/编译会 JSON.parse 崩），回退旧合法台词或 '[]'，保证 legacy scheduleDialogue 可执行。
      if (!wantsConfirmed && shot.dialogue !== undefined && parseDialogueDetailed(shot.dialogue).error) {
        const previousUsable = previous?.dialogue !== undefined && !parseDialogueDetailed(previous.dialogue).error
        shot.dialogue = previousUsable ? previous.dialogue : '[]'
        draftWarnings.push({ code: 'DIALOGUE_JSON_INVALID', shotNumber: shot.shotNumber, message: `镜 ${shot.shotNumber} 台词 JSON 无法解析，草稿已暂用${previousUsable ? '原有台词' : '空台词数组'}，请核对后确认` })
      }
      try { Object.assign(shot, applyShotTimingPlan(shot)) } catch (e) {
        if (wantsConfirmed) return { error: true, status: 422, body: { error: e.message, code: e.code } }
        if (e?.code === 'TIMING_PLAN_INVALID') {
          // 先尝试重绑 source 快照（改了 actionNote/dialogue 但未重绑时最常见）；仍非法则清空坏时间计划回 legacy 模式。
          let recovered = false
          try {
            const basePlan = timingPlanValue(shot.timingPlan ?? shot.timing_plan_json)
            if (basePlan) {
              const rebound = bindDirectorTiming(shot, basePlan)
              Object.assign(shot, applyShotTimingPlan({ ...shot, timingPlan: rebound }))
              recovered = true
            }
          } catch { recovered = false }
          if (!recovered) {
            shot.timingPlan = null
            shot.timing_plan_json = ''
          }
          draftWarnings.push({ code: 'TIMING_PLAN_INVALID', shotNumber: shot.shotNumber,
            message: `镜 ${shot.shotNumber} 时间计划未通过校验（${recovered ? '已重绑当前内容快照' : '草稿已暂退回无时间计划模式'}），确认分镜前请核对` })
        } else if (e?.code === 'TIMING_PLAN_CONFLICT') {
          try { Object.assign(shot, applyShotTimingPlan(shot, { checkDerived: false })) } catch { /* 下方面时长底线兜底 */ }
          draftWarnings.push({ code: 'TIMING_PLAN_CONFLICT', shotNumber: shot.shotNumber, message: `镜 ${shot.shotNumber} 提交时长/台词时间与时间计划不一致，草稿已按时间计划对齐，确认分镜前请核对` })
        } else {
          if (!wantsConfirmed) {
            shot.timingPlan = null
            shot.timing_plan_json = ''
            draftWarnings.push({ code: e?.code || 'TIMING_PLAN_INVALID', shotNumber: shot.shotNumber, message: `镜 ${shot.shotNumber} 时间计划校验异常，草稿已暂退回无时间计划模式` })
          }
        }
      }
      if (!wantsConfirmed && (!Number.isFinite(Number(shot.duration)) || Number(shot.duration) <= 0)) {
        shot.duration = Number(previous?.duration) || Number(config.storyboard?.cutDurationMin) || 4
        draftWarnings.push({ code: 'DURATION_INVALID', shotNumber: shot.shotNumber, message: `镜 ${shot.shotNumber} 时长非正数，草稿已暂用有效默认时长，请核对后确认` })
      }
      if (shot.dialogue !== undefined && !previous?.locked && !timingPlanValue(shot.timingPlan ?? shot.timing_plan_json)) {
        const parsed = parseDialogueDetailed(shot.dialogue)
        if (parsed.error) return { error: true, status: 422, body: { error: parsed.error, code: 'DIALOGUE_JSON_INVALID' } }
        const start = Number(shot.startTime ?? shot.start_time) || 0
        shot.dialogue = scheduleDialogue(parsed.lines, { shotStart: start, sourceStart: start, duration: Number(shot.duration), timeBase: 'absolute' })
      }
    }
  }
  const scriptSceneRows = query('SELECT id, scene_number, title, source_text, source_start, source_end, stable_key FROM episode_script_scenes WHERE episode_id = ? ORDER BY scene_number, id', [episodeId])
  const scriptSceneById = new Map(scriptSceneRows.map((row) => [Number(row.id), row]))
  const scriptSceneByNum = new Map(scriptSceneRows.map((row) => [Number(row.scene_number), row]))
  const findScriptScene = (scene, sceneNumber) => {
    const explicit = Number(scene.scriptSceneId ?? scene.script_scene_id)
    if (Number.isInteger(explicit) && scriptSceneById.has(explicit)) return scriptSceneById.get(explicit)
    const title = String(scene.title || '').trim()
    const titleMatches = title
      ? scriptSceneRows.filter((row) => {
        const candidate = String(row.title || '').trim()
        return candidate && (candidate === title || candidate.includes(title) || title.includes(candidate))
      })
      : []
    if (titleMatches.length === 1) return titleMatches[0]
    return scriptSceneByNum.get(sceneNumber) || null
  }

  const episodeCharacters = query('SELECT name, name_en, image_url FROM characters WHERE episode_id = ?', [episodeId])
  const episodeScenes = query('SELECT scene_number, title, space_type, space_evidence, image_url FROM scenes WHERE episode_id = ?', [episodeId])
  const episodeProps = query('SELECT name, image_url FROM props WHERE episode_id = ?', [episodeId])
  const episodeAssetNames = {
    characters: episodeCharacters,
    scenes: episodeScenes.map((r) => r.title),
    props: episodeProps.map((r) => r.name),
  }
  const sceneSpaceByNumber = new Map(episodeScenes.map((row) => [Number(row.scene_number), row]))
  for (const [sceneIndex, scene] of storyboardScenes.entries()) {
    const sceneNumber = Number(scene.sceneNumber ?? scene.scene_number ?? sceneIndex + 1)
    const sceneContext = sceneSpaceByNumber.get(sceneNumber) || episodeScenes.find((row) => {
      const title = String(scene.title || '').trim()
      const candidate = String(row.title || '').trim()
      return title && candidate && (title === candidate || title.includes(candidate) || candidate.includes(title))
    })
    for (const shot of scene.shots || []) {
      backfillShotAssets(shot, episodeAssetNames)
      backfillSceneByTitle(shot, scene.title, episodeAssetNames.scenes)
      backfillShotSpaceFromScene(shot, sceneContext)
    }
  }
  // 校验前先解析稳定场关联：覆盖校验优先按该字段对位，不再只猜标题/顺序。
  for (const [sceneIndex, scene] of storyboardScenes.entries()) {
    const resolved = findScriptScene(scene, sceneIndex + 1)
    if (resolved) {
      scene.scriptSceneId = resolved.id
      scene.scriptSceneNumber = resolved.scene_number
    }
  }
  const importResult = validateStoryboardImport({ scenes: storyboardScenes }, {
    script: episode.script_content,
    characters: episodeCharacters,
    scenes: episodeScenes,
    props: episodeProps,
    // 场景空间分组：跨空间挂载判据的事实源，与出片侧同源（详见 loadSceneSpatialGroups）。
    // 漏传 = 每条保存/确认路径都报 SCENE_GROUP_CONTEXT_MISSING 且跨空间检查静默失效
    // （2026-10-14 实锤：确认分镜错误串末条即此告警，来源正是本调用）。
    sceneGroups: loadSceneSpatialGroups(episodeId),
    requireReferenceImages: true,
  })
  // 内容完整性门禁（2026-10-21）：确认态的前提是「内容不缺」——台词全承接、
  // 场次对得上剧本。此前本路径只跑结构校验（validateStoryboardImport），
  // 缺掉整段台词/时长减半（ep34 缺段2）也能确认通过。覆盖判据只取硬完整性
  // 子集（不含 R 系启发式，那些属导演裁量）；error 进门禁拦确认，warn 只透传。
  const coverageResult = validateStoryboardCoverage({ scenes: storyboardScenes }, { script: episode.script_content, scriptScenes: scriptSceneRows })
  // 拍点级原文锚硬校验：任何保存来源都不得把不属于当前剧本的区间写进镜头。
  const normalizedEpisodeScript = String(episode.script_content || '').replace(/\s+/g, '')
  const scriptSpanErrors = []
  for (const scene of storyboardScenes) {
    for (const shot of scene.shots || []) {
      const span = String(shot.scriptSpan || shot.script_span || '').trim()
      if (!span) continue
      if (!normalizedEpisodeScript.includes(span.replace(/\s+/g, ''))) {
        scriptSpanErrors.push({
          code: 'SCRIPT_SPAN_NOT_IN_SCRIPT',
          message: `镜 ${shot.shotNumber || shot.shot_number || ''} 的 scriptSpan 不在当前剧本原文中`,
          sceneNumber: scene.sceneNumber,
        })
      }
    }
  }
  const effectiveImportResult = { ...importResult, errors: [...importResult.errors, ...scriptSpanErrors] }
  // 剧本合同机检（批次2c）：确认门前同跑第二层语义校验——已核对拍点的事实违约 = error
  // 拦确认，未核对 = warning 只透传（D1 分级，与扫描/出片闸同一判据源 scriptBeatCoverage）。
  // 绑定按「保存后将要落库的口径」预演（resolveShotBeatIds 与落库同步共用）：显式
  // scriptBeatIds 优先、span 回映射兜底——确认即可见，不等保存后的下一轮扫描。
  let beatGateResult = { errors: [], warnings: [] }
  try {
    const { beats } = loadEpisodeBeats(episodeId)
    if (storyboardScenes.length) {
      const stableKeyById = new Map(scriptSceneRows.map((r) => [Number(r.id), r.stable_key || '']))
      const previewShots = []
      const previewBindings = []
      let seq = 0
      for (const scene of storyboardScenes) {
        const stableKey = stableKeyById.get(Number(scene.scriptSceneId)) || ''
        for (const shot of scene.shots || []) {
          seq += 1
          const previewId = shot.shotUid || shot.shot_uid || shot.id || `preview-${seq}`
          const scriptSpan = String(shot.scriptSpan || shot.script_span || '').trim()
          const ids = resolveShotBeatIds({ beatRows: beats, stableKey, scriptSpan, beatIds: shot.scriptBeatIds })
          previewShots.push({
            id: previewId,
            shotNumber: shot.shotNumber || shot.shot_number || '',
            description: shot.description || '',
            actionNote: shot.actionNote || shot.action_note || '',
            finalStateJson: shot.finalStateJson ?? shot.final_state_json ?? '',
            relations: shot.relations ?? [],
            factBindings: shot.factBindings ?? [],
            characterPresence: shot.characterPresence ?? [],
            characters: shot.characters || [],
            dialogue: shot.dialogue,
          })
          for (const id of ids) previewBindings.push({ shotId: previewId, beatId: id })
        }
      }
      beatGateResult = validateScriptBeatContract({ beats, bindings: previewBindings, shots: previewShots, knownCharacters: new Set(episodeCharacters.map((c) => c.name)) })
    }
  } catch (e) {
    console.warn('[storyboard-save] 剧本合同门检失败:', e.message)
    if (wantsConfirmed) return { error: true, status: 422, body: { error: `分镜语义校验失败：${e.message}`, code: 'STORYBOARD_CONTRACT_INVALID' } }
    beatGateResult = { errors: [], warnings: [] }
    draftWarnings.push({ code: 'STORYBOARD_CONTRACT_CHECK_FAILED', message: `草稿保存时剧本合同预检异常（未阻断草稿落库），确认分镜前请核对：${e.message}` })
  }
  const validation = {
    ok: effectiveImportResult.ok && coverageResult.errors.length === 0 && beatGateResult.errors.length === 0,
    errors: [...effectiveImportResult.errors, ...coverageResult.errors, ...beatGateResult.errors],
    warnings: [...effectiveImportResult.warnings, ...coverageResult.warnings, ...beatGateResult.warnings, ...draftWarnings],
  }
  // 「红条只卡那一镜」（2026-11-23）：此前只要有任一镜 clear-conflict 就整集 422 拒绝确认，
  // 一条语义意见能卡死整本分镜。改为确认照常通过、只出提示：该镜的人工签字会在
  // persistStoryboardReviewProofs 里被拒（证明保持 clear-conflict），出片闸再单独拦它，
  // 其余镜正常确认、正常出片。
  if (wantsConfirmed) {
    const context = loadStoryboardReviewContext(episodeId)
    for (const [sceneIndex, scene] of storyboardScenes.entries()) for (const shot of scene.shots || []) {
      const previous = previousShots.find((row) => Number(row.id) === Number(shot.id)) || {}
      const state = semanticStateForStoredShot({ ...previous, ...shot }, context, { ...scene, scene_number: sceneIndex + 1 })
      if (state.status === 'clear-conflict' && state.sourceChecked) {
        validation.warnings.push({ code: 'STORYBOARD_SEMANTIC_CONFLICT', shotNumber: shot.shotNumber,
          message: `镜 ${shot.shotNumber} 存在有原文证据的内容冲突，该镜不会被人工确认覆盖，出片前仍需修正` })
      }
    }
  }
  if (wantsConfirmed && !validation.ok) {
    return { error: true, status: 422, body: {
      error: formatStoryboardValidationError(validation),
      code: 'STORYBOARD_CONTRACT_INVALID',
      errors: validation.errors,
      warnings: validation.warnings,
    } }
  }

  const pendingReviewProofs = []
  const staleVideoUrls = []
  const trashCandidates = []
  // 内容变更的镜：事务提交后统一失效所属段级旧成片（段是成片单元）
  const segmentInvalidationShotIds = new Set()

  transaction(() => {
    const existingScenes = query('SELECT id, scene_number FROM storyboard_scenes WHERE episode_id = ?', [episodeId])
    const sceneIdByNum = new Map(existingScenes.map((s) => [s.scene_number, s.id]))
    const existingShots = query(
      `SELECT s.id, s.shot_uid, s.storyboard_scene_id, s.shot_number, s.description, s.segment_id
       FROM shots s JOIN storyboard_scenes ss ON s.storyboard_scene_id = ss.id
       WHERE ss.episode_id = ?
       ORDER BY ss.scene_number, s.start_time, s.id`,
      [episodeId]
    )
    // 段分组还原用：shotUid → 现段归属（过渡期前端不带 segments 保存时保住多切段，见 saveStoryboardDocument 段块注释）
    const existingSegIdByUid = new Map(
      existingShots.filter((s) => s.shot_uid && s.segment_id).map((s) => [s.shot_uid, s.segment_id])
    )

    const episodeAssetNames = {
      characters: episodeCharacters,
      scenes: episodeScenes.map((r) => r.title),
      props: episodeProps.map((r) => r.name),
    }
    const shotIdByKey = new Map(existingShots.map((s) => [`${s.storyboard_scene_id}:${s.shot_number}`, s.id]))
    const shotIdByUid = new Map(existingShots.filter((s) => s.shot_uid).map((s) => [s.shot_uid, s.id]))
    // 兜底定位（镜号重排/本地镜号漂移时，避免把既有镜头误判成「新增+删除」而重建，令版本链断裂）
    // 分两级，均要求既有镜头尚未被认领、且同场次：
    //   1) 描述精确匹配 —— 内容未改动的镜头稳定命中（重排场景下最可靠）
    //   2) 同理时间轴起点 —— 描述也改过时就近对位，避免整体错位
    // 两者都不中才按新增插入，从而保留「真新增」语义
    const bySceneUnclaimed = (sceneId) =>
      existingShots.filter((s) => s.storyboard_scene_id === sceneId && !keepShotIds.has(s.id))

    const keepSceneIds = new Set()
    const keepShotIds = new Set()
    const keepSegmentIds = new Set()
    // 剧本合同化（批次2b）：本镜↔拍点绑定收集（镜 id 在 INSERT/UPDATE 后回填），事务尾同步
    const pendingBeatBindings = []
    // 语义结构三列的入库形态：数组→JSON；字符串原样（前端整本回传列原值）；undefined→null（COALESCE 保旧值）
    const semanticJson = semanticJsonValue
    for (let si = 0; si < storyboardScenes.length; si++) {
      const s = storyboardScenes[si]
      const sceneNumber = si + 1
      const sceneTitle = s.title || `场次${sceneNumber}`
      const scriptScene = findScriptScene(s, sceneNumber)
      let sceneId = sceneIdByNum.get(sceneNumber)
      if (sceneId == null) {
        const r = execute(
          'INSERT INTO storyboard_scenes (episode_id, scene_number, title, script_scene_id, location_refs_json) VALUES (?, ?, ?, ?, ?)',
          [episodeId, sceneNumber, sceneTitle, scriptScene?.id || null, s.location_refs_json || '']
        )
        sceneId = r.lastInsertRowid
      } else {
        const beforeRefs = queryOne('SELECT location_refs_json FROM storyboard_scenes WHERE id = ?', [sceneId])?.location_refs_json || ''
        execute('UPDATE storyboard_scenes SET title = ?, script_scene_id = COALESCE(?, script_scene_id), location_refs_json = ? WHERE id = ?', [sceneTitle, scriptScene?.id || null, s.location_refs_json || '', sceneId])
        if (beforeRefs !== (s.location_refs_json || '')) {
          for (const row of query('SELECT * FROM shots WHERE storyboard_scene_id = ?', [sceneId])) {
            if (JSON.stringify(locationRefsForShot(row, beforeRefs)) !== JSON.stringify(locationRefsForShot(row, s.location_refs_json))) segmentInvalidationShotIds.add(row.id)
          }
        }
      }
      keepSceneIds.add(sceneId)

      // ── 段内切（2026-10-13，任务#3/#4）：upsert segments + 建立 镜序号→段 映射 ──
      // 入站 scene.segments 来自 normalizeStoryboard 三层规整。过渡期前端（任务#5 之前）
      // 按镜读写、不带 segments——若直接每镜包一段，会把 LLM 生成的多切段在每次保存时
      // 拍扁成 1:1 段（2026-10-13 23:00 实锤：21:18 生成的 [3,2] 多切段，用户编辑保存后
      // 全部变成单切段，全库多切段归零）。改为按既有 shots.segment_id（shotUid 对位）
      // 还原分组：连续同段的镜归一组，无段信息的新镜并入当前组。
      const existingSegments = query('SELECT id, segment_number FROM segments WHERE storyboard_scene_id = ? ORDER BY segment_number', [sceneId])
      const segIdByNumber = new Map(existingSegments.map((r) => [r.segment_number, r.id]))
      let incomingSegments
      if (Array.isArray(s.segments) && s.segments.length) {
        // 前端已段化（任务#5）：按 scene 内顺序对位既有段（复用 id——段的成片/编译稿随保存保留）
        incomingSegments = s.segments.map((seg, idx) => ({ ...seg, __existingSegId: segIdByNumber.get(idx + 1) ?? null }))
      } else {
        const groups = []
        let cur = null
        for (const shot of (s.shots || [])) {
          const uid = String(shot.shotUid || shot.shot_uid || '').trim()
          const segId = uid ? (existingSegIdByUid.get(uid) ?? null) : null
          if (!cur || cur.__existingSegId !== segId) {
            cur = { __existingSegId: segId, duration: 0, shots: [] }
            groups.push(cur)
          }
          cur.shots.push(shot)
        }
        incomingSegments = groups
      }
      const usedSegIds = new Set()
      const segIdForFlatShot = []
      let segNumber = 0
      for (const seg of incomingSegments) {
        segNumber += 1
        const segDuration = Number(seg.duration) || (seg.shots || []).reduce((acc, x) => acc + (Number(x?.duration) || 0), 0)
        const segSound = seg.overallSoundscape || seg.overall_soundscape || ''
        const segMusic = seg.nonDiegeticMusic || seg.non_diegetic_music || ''
        const segBlocking = normalizeBlockingPlanFrameSides(String(seg.blockingPlan || seg.blocking_plan || '').trim())
        let segId = (seg.__existingSegId != null && !usedSegIds.has(seg.__existingSegId)) ? seg.__existingSegId : null
        if (segId != null) {
          usedSegIds.add(segId)
          const previousSegment = queryOne('SELECT * FROM segments WHERE id = ?', [segId])
          // blocking_plan 用 NULLIF 护住旧值：本次提交没带站位字段时不把已有站位抹空
          execute("UPDATE segments SET segment_number = ?, duration = ?, overall_soundscape = ?, non_diegetic_music = ?, blocking_plan = COALESCE(NULLIF(?, ''), blocking_plan) WHERE id = ?",
            [segNumber, segDuration, segSound, segMusic, segBlocking, segId])
          if (computeSegmentContentFp(previousSegment, []) !== computeSegmentContentFp(queryOne('SELECT * FROM segments WHERE id = ?', [segId]), [])) {
            cancelJobsForShots(query('SELECT id FROM shots WHERE segment_id = ?', [segId]).map((row) => row.id))
          }
        } else {
          const r = execute(
            'INSERT INTO segments (storyboard_scene_id, segment_number, duration, overall_soundscape, non_diegetic_music, blocking_plan) VALUES (?, ?, ?, ?, ?, ?)',
            [sceneId, segNumber, segDuration, segSound, segMusic, segBlocking]
          )
          segId = r.lastInsertRowid
        }
        keepSegmentIds.add(segId)
        for (let k = 0; k < (seg.shots || []).length; k++) segIdForFlatShot.push(segId)
      }

      for (let shi = 0; shi < (s.shots || []).length; shi++) {
        const shot = s.shots[shi]
        const shotNumber = shot.shotNumber || shot.shot_number || `${sceneNumber}-${shi + 1}`
        const desc = String(shot.description || '').trim()
        const incomingShotUid = shot.shotUid || shot.shot_uid || ''
        let shotId = previousByInput.get(shot)?.id ?? (incomingShotUid ? shotIdByUid.get(incomingShotUid) : null)
        if (shotId == null) shotId = shotIdByKey.get(`${sceneId}:${shotNumber}`)
        // 内容优先：镜号命中行的描述与本次提交不符、而同场次另有未认领镜头描述精确匹配时，
        // 说明镜号不可信（重排/漂移），改认内容一致的那个，避免把既有镜头覆盖成别的镜
        if (shotId != null && desc) {
          const keyed = existingShots.find((s) => s.id === shotId)
          if (keyed && String(keyed.description || '').trim() !== desc) {
            const hit = bySceneUnclaimed(sceneId).find((s) => String(s.description || '').trim() === desc)
            if (hit) shotId = hit.id
          }
        }
        if (shotId == null) {
          const pool = bySceneUnclaimed(sceneId)
          // 1) 描述精确匹配：内容未改的镜头稳定命中
          if (desc) {
            const hit = pool.find((s) => String(s.description || '').trim() === desc)
            if (hit) shotId = hit.id
          }
          // 2) 描述也改过：按同场次内未认领镜头的时间轴顺序就近对位
          if (shotId == null) {
            const hit = pool[0]
            if (hit) shotId = hit.id
          }
        }

        // 锁定镜冻结：整场重存时既不删除、也不被新数据覆盖（人工精修优先于重生成结果）
        // 必须计入 keepShotIds，否则该镜会被下面 droppedShots 判定为「已删除」
        let frozenByLock = false
        if (shotId != null) {
          const existingLocked = queryOne('SELECT locked FROM shots WHERE id = ?', [shotId])
          if (existingLocked && existingLocked.locked) {
            keepShotIds.add(shotId)
            frozenByLock = true
            console.log(`[storyboard-save] 锁定镜头 ${shotNumber} 跳过重存覆盖`)
          }
        }
        if (frozenByLock) continue

        // 确定性回填已在校验前完成；这里再次调用仅覆盖锁定/并发场景下的输入保护。
        backfillShotAssets(shot, episodeAssetNames)
        backfillSceneByTitle(shot, sceneTitle, episodeAssetNames.scenes)
        backfillShotSpaceFromScene(shot, sceneSpaceByNumber.get(sceneNumber))

        // is_combat：显式布尔 → 1/0；显式 0/1 → 原值；否则 INSERT 走 classifyShotCombat 兜底、
        // UPDATE 传 null（配合 COALESCE 保留库中旧值）。
        const isCombatValue = shot.isCombat === true || shot.isCombat === false
          ? (shot.isCombat ? 1 : 0)
          : (shot.is_combat === 0 || shot.is_combat === 1
              ? shot.is_combat
              : (shotId == null ? (classifyShotCombat(shot) ? 1 : 0) : null))
        const priorShot = shotId == null ? null : queryOne('SELECT * FROM shots WHERE id = ?', [shotId])
        const incomingDialogue = serializeDialogue(shot.dialogue)
        const savedDialogue = priorShot && isDeepStrictEqual(parseDialogue(incomingDialogue), parseDialogue(priorShot.dialogue)) ? priorShot.dialogue : incomingDialogue
        const fields = [
          shot.duration || config.storyboard?.defaultDuration || 8,
          shot.description || '',
          JSON.stringify(shot.characters || []),
          JSON.stringify(shot.sceneAssets || []),
          JSON.stringify(shot.propAssets || []),
          shot.frameUrl || '',
          // 段内切（2026-10-14）：video_url / video_generated 是 shots 表废弃死列（成片挂段级，
          // MOVE 迁移后恒空）——整本保存不从这里写值，成片状态的唯一真相是 segments 表。
          // 此前前端映射漏读驼峰 videoUrl 恒传空，所以侥幸无事；前端一修好回传段成片 URL，
          // 若这里照收，会让下方 W2「内容变更失效」路径读到非空 prevRow.video_url，
          // 把段成片文件当旧片推进回收站（段行还指着它 → 播放 404）。恒写空/0 封死该通道。
          '',
          0,
          shot.shotType || shot.shot_type || '',
          Math.round(Number(shot.startTime || shot.start_time || 0) * 1000) / 1000,
          Math.round(Number(shot.endTime || shot.end_time || 0) * 1000) / 1000,
          shot.actionNote || shot.action_note || '',
          shot.soundEffects || shot.sound_effects || '',
          savedDialogue,
          shot.cameraMovement || shot.camera_movement || '',
          shot.overallSoundscape || shot.overall_soundscape || '',
          shot.nonDiegeticMusic || shot.non_diegetic_music || '',
          // final_frame 硬约束是纯 ASCII 英文：生成/导入时 LLM 会写 `Yi Er (一二)` 这类中文注脚，
          // 落库边界确定性剥掉（括号内含 CJK 的短注脚），避免脏值直通出片提示词
          // （2026-11-05 ep47 镜1-2 实证：提取期直落、后续英文同步按「已含中文」跳过清洗）。
          stripCjkParentheticals(String(shot.finalFrame || shot.final_frame || '')),
          isCombatValue,
        ]
        // 驼峰优先（2026-11-22 减法补正）：prepareShotStateInput 会带入上一镜 row 的 snake 别名，
        // 旧写法优先读 shot.camera_angle 会把新机位静默覆盖回旧值（ep48 重生成实测：5 镜机位未更新）。
        const camAngle = shot.cameraAngle || shot.camera_angle || null
        // 叙事层字段：空值传 null，配合 COALESCE 在 UPDATE 时保留库中旧值
        const narrativeFields = [
          shot.purpose || null,
          shot.goal || null,
          shot.emotionTone || shot.emotion_tone || null,
          // ★ 必须 `|| null`（2026-10-24 ep39 实证）：前端整本保存不回传 emotionAnchor 时，
          //   裸 String(...).trim() 得到 '' 而非 null，UPDATE 的 COALESCE('', emotion_anchor)
          //   会把 9 镜锚点一次保存全部抹空（shot_versions 快照证实保存前仍是 E01…E12）。
          //   与同组 purpose/goal/emotionTone 的「空值传 null、COALESCE 保留旧值」口径一致。
          String(shot.emotionAnchor || shot.emotion_anchor || '').trim() || null,
          String(shot.shotRole || shot.shot_role || '').trim() || null,
          shot.infoPoints?.length ? JSON.stringify(shot.infoPoints)
            : (shot.info_points?.length ? JSON.stringify(shot.info_points) : null),
        // 进镜态（2026-10-19）：Skill 单镜头模板「状态：前 → 后」的前半，出片首帧构图约束
        // 的唯一来源。此前 INSERT/UPDATE 都没有这两列 ⇒ 模型写了也被静默丢弃（全库仅 22%
        // 有值，其余全靠出片模型自由开场）。
        shot.worldStateIn || shot.world_state_in || null,
        shot.worldStateOut || shot.world_state_out || null,
        ]
        const hasExplicitFieldSources = shot.fieldSources && Object.keys(shot.fieldSources).length > 0
        const incomingFieldSources = hasExplicitFieldSources
          ? mergeFieldSources({}, shot.fieldSources)
          : buildFieldSourcesForInput(shot, defaultFieldSource)
        const existingFieldSources = shotId == null
          ? {}
          : queryOne('SELECT field_sources_json FROM shots WHERE id = ?', [shotId])?.field_sources_json
        const fieldSourcesValue = JSON.stringify(mergeFieldSources(existingFieldSources, incomingFieldSources))

        // L3③（2026-10-10）资产 ID 契约：名字数组落库的同时写稳定 ID 副本（位置对齐），
        // 出片编译 ID 优先匹配——此后资产改名不再断链（改名传播按 ID 定位）。
        const assetIds = resolveShotAssetIds(episodeId, {
          characters: shot.characters || [],
          sceneAssets: shot.sceneAssets || shot.scene_assets || [],
          propAssets: shot.propAssets || shot.prop_assets || [],
        }, sceneNumber)
        const assetIdsJson = [
          JSON.stringify(assetIds.charIds),
          JSON.stringify(assetIds.sceneIds),
          JSON.stringify(assetIds.propIds),
        ]

        // 拍点级原文锚：优先模型返回的 scriptSpan；缺失时先按台词/动作在该场原文内定位，
        // 仍定位不到才回退整场原文（单镜重生成由此获得可追溯上下文）。
        const explicitScriptSpan = String(shot.scriptSpan || shot.script_span || '').trim()
        const inferScriptSpanFromScene = () => {
          const sourceText = String(scriptScene?.source_text || '').trim()
          if (!sourceText) return null
          const candidates = [
            ...(Array.isArray(shot.dialogue) ? shot.dialogue.map((d) => String(d?.text || '').trim()) : []),
            String(shot.actionNote || shot.action_note || '').trim(),
            String(shot.description || '').trim(),
          ].filter((text) => text.length >= 4)
          const normalizedSource = sourceText.replace(/\s+/g, '')
          for (const candidate of candidates) {
            const normalized = candidate.replace(/\s+/g, '')
            if (normalizedSource.includes(normalized)) return candidate
          }
          return sourceText
        }
        const scriptSpanValue = explicitScriptSpan || inferScriptSpanFromScene()
        const actionIntent = normalizeActionIntent(shot.actionIntent ?? shot.action_intent_json)
        const actionIntentValue = actionIntent ? JSON.stringify(actionIntent) : ''

        // 镜级道具状态触发（2026-10-25 激活）：分镜契约 propStates → shots.asset_states_json
        //（出片 propStateDescEn 的消费格式）。字段未提交（前端整本回传旧值场景由映射保证；
        // 兜底 null=保留库内旧值）——显式提交空对象 = 清空状态标注，显式提交映射 = 校验后落库，
        // 未匹配项告警不静默（模型自造状态 key / 道具名漂移均在此可见）。
        const propStatesInput = shot.propStates ?? shot.prop_states
        const propStatesResolved = propStatesInput === undefined || propStatesInput === null
          ? { json: null, dropped: [] }
          : resolveShotPropStates(episodeId, propStatesInput)
        if (propStatesResolved.dropped.length) {
          recordAlert({
            level: 'warn', source: 'propStateUnresolved', episodeId, shotNumber,
            message: `镜 ${shotNumber} 的道具状态标注未匹配（已忽略）：${propStatesResolved.dropped
              .map((d) => `${d.name}→${d.key}（${d.reason === 'prop-not-found' ? '道具不在本集道具表' : '该状态未登记'}）`)
              .join('、')}。propStates 只能标「道具清单【可用状态】」里登记过的 key`,
          })
        }

        // 衔接声明归一（2026-12-27 读写贯通）：此前 transitionIn 进了指纹与前端回传，却漏在所有 SQL 列清单外导致全库恒空。
        const transitionInValue = shot.transitionIn !== undefined || shot.transition_in !== undefined
          ? normalizeTransitionValue(shot.transitionIn ?? shot.transition_in) : ''
        const transitionOutValue = String(shot.transitionOut ?? shot.transition_out ?? '').trim()
        // 主体可见范围声明（方案 A 第二刀）：未传（undefined）→ null，UPDATE 走 COALESCE 保库内旧值，
        // 避免前端整本保存时把生成期落库的声明抹空；INSERT 新镜直接落值。
        const visibleScopeValue = shot.visibleScope !== undefined || shot.visible_scope !== undefined
          ? String(shot.visibleScope ?? shot.visible_scope ?? '').trim() : null
        // 整本保存同口径：景别或画面文字被改写后，原样回传/未传的旧 visibleScope 声明已过期 → 清空。
        const incomingShotType = String(shot.shotType || shot.shot_type || '')
        const contentOrSizeEdited = shotId != null && priorShot && (
          String(priorShot.shot_type || '') !== incomingShotType
          || String(priorShot.description || '') !== String(shot.description || '')
          || String(priorShot.action_note || '') !== String(shot.actionNote || shot.action_note || '')
          || String(priorShot.final_frame || '') !== stripCjkParentheticals(String(shot.finalFrame || shot.final_frame || ''))
        )
        const scopeEchoedOrAbsent = visibleScopeValue == null || visibleScopeValue === String(priorShot?.visible_scope || '')
        const visibleScopeUpdateValue = contentOrSizeEdited && scopeEchoedOrAbsent ? '' : visibleScopeValue
        if (shotId == null) {
          const r = execute(
            `INSERT INTO shots (storyboard_scene_id, segment_id, shot_number, duration, description, characters, scene_assets, prop_assets, frame_url, video_url, video_generated, shot_type, start_time, end_time, action_note, sound_effects, dialogue, camera_movement, overall_soundscape, non_diegetic_music, final_frame, is_combat, camera_angle, purpose, goal, emotion_tone, emotion_anchor, shot_role, info_points, world_state_in, world_state_out, field_sources_json, character_ids_json, scene_ids_json, prop_ids_json, asset_states_json, script_span, final_state_json, action_intent_json, shot_fact_bindings_json, shot_relations_json, character_presence_json, visible_scope, human_voice, transition_in, transition_out)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [sceneId, segIdForFlatShot[shi] ?? null, shotNumber, ...fields, camAngle || '', ...narrativeFields, fieldSourcesValue, ...assetIdsJson, propStatesResolved.json || '', scriptSpanValue, String(shot.finalStateJson ?? shot.final_state_json ?? ''), actionIntentValue,
              semanticJson(shot.factBindings), semanticJson(shot.relations), semanticJson(shot.characterPresence), visibleScopeValue || '', String(shot.humanVoice || shot.human_voice || ''), transitionInValue, transitionOutValue]
          )
          const newShotId = r.lastInsertRowid
          execute('UPDATE shots SET shot_uid = ? WHERE id = ?', [ensureShotUid(incomingShotUid), newShotId])
          applyShotMetadataUpdate(newShotId, shot)
          persistShotStateFields(newShotId, shot)
          if (shot.semanticReview) pendingReviewProofs.push({ shotId: newShotId, semanticReview: shot.semanticReview })
          pendingBeatBindings.push({ shotId: newShotId, stableKey: scriptScene?.stable_key || '', scriptSpan: scriptSpanValue, beatIds: shot.scriptBeatIds })
          keepShotIds.add(newShotId)
        } else {
          const planValue = shot.blockingPlan ? JSON.stringify(shot.blockingPlan) : ''
          const frameUrl2Value = shot.frameUrl2 !== undefined ? shot.frameUrl2 : ''
          const continuityUrlValue = shot.continuityUrl !== undefined ? shot.continuityUrl : ''
          const keyframeUrlValue = shot.keyframeUrl !== undefined ? shot.keyframeUrl : ''
          // W2 内容指纹失效：分镜关键列（画面/动作/末帧/台词）变更时，旧成片必须作废——
          // 此前 video 字段直接采用前端传值：AI 重生成响应无 video 字段，导致「字段清了文件成孤儿」
          // 或「旧成片配新分镜」两种脏态（删除审计 2026-10-08）。与单镜重生成路由失效口径对齐。
          const prevRow = priorShot
          const storyboardContentChanged = prevRow && (
            (prevRow.description || '') !== (shot.description || '')
            || (prevRow.action_note || '') !== (shot.actionNote || shot.action_note || '')
            || (prevRow.final_frame || '') !== (shot.finalFrame || shot.final_frame || '')
            || (prevRow.dialogue || '') !== savedDialogue
          )
          if (storyboardContentChanged && prevRow?.video_url) {
            staleVideoUrls.push(prevRow.video_url)
            fields[8] = ''
            fields[9] = 0
            execute("UPDATE shots SET video_refs_json = '' WHERE id = ?", [shotId])
          }
            withShotVersionSnapshot(shotId, episodeId, 'save_overwrite', 'save', () => {
              execute(
                `UPDATE shots SET segment_id=?, duration=?, description=?, characters=?, scene_assets=?, prop_assets=?, frame_url=?, video_url=?, video_generated=?, shot_type=?, start_time=?, end_time=?, action_note=?, sound_effects=?, dialogue=?, camera_movement=?, overall_soundscape=COALESCE(NULLIF(?, ''), overall_soundscape), non_diegetic_music=COALESCE(?, non_diegetic_music), final_frame=?, is_combat=COALESCE(?, is_combat), camera_angle=COALESCE(?, camera_angle), purpose=COALESCE(?, purpose), goal=COALESCE(?, goal), emotion_tone=COALESCE(?, emotion_tone), emotion_anchor=COALESCE(?, emotion_anchor), shot_role=COALESCE(?, shot_role), info_points=COALESCE(?, info_points), world_state_in=COALESCE(?, world_state_in), world_state_out=COALESCE(?, world_state_out), blocking_plan=?, frame_url2=?, continuity_url=?, keyframe_url=COALESCE(NULLIF(?, ''), keyframe_url), field_sources_json=?, character_ids_json=?, scene_ids_json=?, prop_ids_json=?, asset_states_json=COALESCE(?, asset_states_json), script_span=COALESCE(NULLIF(?, ''), script_span), final_state_json=COALESCE(?, final_state_json), action_intent_json=COALESCE(NULLIF(?, ''), action_intent_json), shot_fact_bindings_json=COALESCE(?, shot_fact_bindings_json), shot_relations_json=COALESCE(?, shot_relations_json), character_presence_json=COALESCE(?, character_presence_json), visible_scope=COALESCE(?, visible_scope), human_voice=COALESCE(?, human_voice), transition_in=?, transition_out=? WHERE id=?`,
                [segIdForFlatShot[shi] ?? null, ...fields, camAngle, ...narrativeFields, planValue, frameUrl2Value, continuityUrlValue, keyframeUrlValue, fieldSourcesValue, ...assetIdsJson, propStatesResolved.json, scriptSpanValue, shot.finalStateJson ?? shot.final_state_json ?? null, actionIntentValue,
                  semanticJson(shot.factBindings), semanticJson(shot.relations), semanticJson(shot.characterPresence), visibleScopeUpdateValue, shot.humanVoice || shot.human_voice || null, transitionInValue, transitionOutValue, shotId]
              )
              applyShotMetadataUpdate(shotId, shot)
              persistShotStateFields(shotId, shot, prevRow)
              syncShotBeatBindings(episodeId, [{ shotId, stableKey: scriptScene?.stable_key || '', scriptSpan: scriptSpanValue, beatIds: shot.scriptBeatIds }])
              if (shot.semanticReview) pendingReviewProofs.push({ shotId, semanticReview: shot.semanticReview })
            })
            const savedRow = queryOne('SELECT * FROM shots WHERE id = ?', [shotId])
            if (videoSourceFingerprint(prevRow) !== videoSourceFingerprint(savedRow) || Number(prevRow.duration) !== Number(savedRow.duration) || prevRow.segment_id !== savedRow.segment_id) {
              segmentInvalidationShotIds.add(Number(shotId))
              cancelJobsForShots([shotId])
            }
            keepShotIds.add(shotId)
        }
      }
    }

    const droppedShots = existingShots.filter((s) => !keepShotIds.has(s.id))
    const prunedShotIds = []
    for (const s of droppedShots) {
      const lockedRow = queryOne('SELECT locked FROM shots WHERE id = ?', [s.id])
      if (lockedRow && lockedRow.locked) {
        console.log(`[storyboard-save] 锁定镜头 ${s.shot_number || s.id} 跳过删除`)
        continue
      }
      forceSnapshotShot(s.id, episodeId, 'save_prune', 'save')
      // W2 删除审计：剪枝镜的产出文件（分镜帧/成片/尾帧）随镜一并回收，不再孤儿化
      const prunedRow = queryOne('SELECT frame_url, frame_url2, video_url, continuity_url, keyframe_url FROM shots WHERE id = ?', [s.id])
      for (const u of Object.values(prunedRow || {})) if (u) trashCandidates.push(u)
      // SHOT_TEXT 卡随 shot_id 外键级联删除，图片 URL 同样先入回收清单
      for (const row of query('SELECT topview_url, shotcard_url FROM shot_text_cards WHERE shot_id = ?', [s.id])) {
        for (const u of Object.values(row)) if (u) trashCandidates.push(u)
      }
      execute('DELETE FROM shots WHERE id = ?', [s.id])
      prunedShotIds.push(s.id)
    }
    clearAlertsByRef('shot', prunedShotIds)

    // 段剪枝（2026-10-13，任务#3）：未保留且不含任何存活镜的段删除；含锁定镜的段保留
    const existingSegmentsAll = query('SELECT id FROM segments WHERE storyboard_scene_id IN (SELECT id FROM storyboard_scenes WHERE episode_id = ?)', [episodeId])
    const prunedSegmentIds = []
    for (const seg of existingSegmentsAll) {
      if (keepSegmentIds.has(seg.id)) continue
      const hasKeptShot = queryOne('SELECT id FROM shots WHERE segment_id = ? LIMIT 1', [seg.id])
      if (hasKeptShot) continue
      // 段级产出（成片/尾帧接力/故事板）与段内 SHOT_TEXT 卡随段删除，URL 先入回收清单
      const segRow = queryOne('SELECT video_url, continuity_url, storyboard_sheet_url FROM segments WHERE id = ?', [seg.id])
      for (const u of Object.values(segRow || {})) if (u) trashCandidates.push(u)
      for (const row of query('SELECT topview_url, shotcard_url FROM shot_text_cards WHERE segment_id = ?', [seg.id])) {
        for (const u of Object.values(row)) if (u) trashCandidates.push(u)
      }
      execute('DELETE FROM segments WHERE id = ?', [seg.id])
      prunedSegmentIds.push(seg.id)
    }
    const droppedSceneIds = existingScenes.filter((s) => !keepSceneIds.has(s.id)).map((s) => s.id)
    const prunedSceneIds = []
    const prunedSceneShotIds = []
    for (const s of droppedSceneIds) {
      const hasLocked = queryOne('SELECT id FROM shots WHERE storyboard_scene_id = ? AND locked = 1 LIMIT 1', [s])
      if (hasLocked) {
        console.log(`[storyboard-save] 场次 ${s} 含锁定镜头，跳过删除`)
        continue
      }
      const sceneShotIds = query('SELECT id FROM shots WHERE storyboard_scene_id = ?', [s]).map((r) => r.id)
      for (const sid of sceneShotIds) forceSnapshotShot(sid, episodeId, 'scene_prune', 'save')
      // W2 删除审计：场次剪枝的网格图与各镜产出文件一并回收，不再孤儿化
      const sceneRow = queryOne('SELECT grid_image_url FROM storyboard_scenes WHERE id = ?', [s])
      if (sceneRow?.grid_image_url) trashCandidates.push(sceneRow.grid_image_url)
      for (const row of query('SELECT frame_url, frame_url2, video_url, continuity_url, keyframe_url FROM shots WHERE storyboard_scene_id = ?', [s])) {
        for (const u of Object.values(row)) if (u) trashCandidates.push(u)
      }
      // 场次级联删除的剧情分镜格 / 段产出 / 段内 SHOT_TEXT 卡文件同样入回收清单
      for (const row of query('SELECT image_url FROM plot_deduction_grids WHERE storyboard_scene_id = ?', [s])) {
        if (row.image_url) trashCandidates.push(row.image_url)
      }
      for (const row of query('SELECT video_url, continuity_url, storyboard_sheet_url FROM segments WHERE storyboard_scene_id = ?', [s])) {
        for (const u of Object.values(row)) if (u) trashCandidates.push(u)
      }
      for (const row of query(
        `SELECT t.topview_url, t.shotcard_url FROM shot_text_cards t JOIN shots sh ON sh.id = t.shot_id WHERE sh.storyboard_scene_id = ?`,
        [s]
      )) {
        for (const u of Object.values(row)) if (u) trashCandidates.push(u)
      }
      execute('DELETE FROM storyboard_scenes WHERE id = ?', [s])
      prunedSceneIds.push(s)
      prunedSceneShotIds.push(...sceneShotIds)
    }
    cancelJobsForShots([...prunedShotIds, ...prunedSceneShotIds])
    clearAlertsByRef('scene', prunedSceneIds)
    clearAlertsByRef('shot', prunedSceneShotIds)
    // 剧本合同化（批次2b）：镜↔拍点绑定同步——显式 scriptBeatIds 优先（生成链），
    // 否则按 span↔拍点原文归一化回映射（导入/手工路径）；剪枝镜与孤儿行一并清扫。
    syncShotBeatBindings(episodeId, pendingBeatBindings, { prunedShotIds: [...prunedShotIds, ...prunedSceneShotIds] })
    execute(
      `UPDATE shots SET shot_number = (
         SELECT ss.scene_number || '-' || (
           (SELECT COUNT(*) FROM shots s2
            WHERE s2.storyboard_scene_id = shots.storyboard_scene_id
              AND (s2.start_time < shots.start_time
                   OR (s2.start_time = shots.start_time AND s2.id < shots.id))
           ) + 1
         )
         FROM storyboard_scenes ss WHERE ss.id = shots.storyboard_scene_id
       )
       WHERE storyboard_scene_id IN (SELECT id FROM storyboard_scenes WHERE episode_id = ?)`,
      [episodeId]
    )
    // 镜号重排后同步刷新版本冗余镜号：历史版本始终跟随后端当前镜号，避免按旧镜号回溯落空
    if (hasShotVersionNumberCol()) {
      execute(
        `UPDATE shot_versions SET shot_number = COALESCE((
           SELECT s.shot_number FROM shots s WHERE s.id = shot_versions.shot_id
         ), shot_number)
         WHERE shot_id IN (
           SELECT s.id FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
           WHERE ss.episode_id = ?
         )`,
        [episodeId]
      )
    }
    refreshWorldStateIn(episodeId)
    // 段级不变量（2026-10-14 生产管线治理）：任何整本写入出口即合规——段时长重算为 Σ、
    // Σ<4 末镜补齐（与提取口径逐字一致）、时间轴跨场顺延。>15s 不机械处理（拆段是创作
    // 裁决），记 violations 走扫描红条与出片硬门。幂等，详见 storyboard/segmentInvariant.js。
    const segInv = enforceEpisodeSegmentInvariants(episodeId)
    if (segInv.adjusted.length) {
      console.log(`[storyboard-save] 段级归一：${segInv.adjusted.length} 段收齐段下限（${segInv.adjusted.map((a) => `段${a.segmentId ?? '?'} ${a.from}s→${a.to}s`).join('、')}）`)
    }
    if (segInv.violations.length) {
      console.warn(`[storyboard-save] ${segInv.violations.length} 段超出段上限 15s（不机械处理，走扫描/出片门）: ${segInv.violations.map((v) => `${v.shotNumbers.join('、')}=${v.sum}s`).join('；')}`)
    }
  })
  // W2 删除审计：内容失效与剪枝的产出文件统一移入回收站（引用过滤保护跨集共享文件；
  // 事务已完成，文件操作在库外，失败不影响保存结果只记日志）。
  // 段级成片失效必须在事务外做文件回收；helper 只清当前 shot 所属段，不扩散到无关段。
  for (const shotId of segmentInvalidationShotIds) {
    invalidateSegmentVideoForShot(episodeId, shotId, 'save_overwrite')
  }
  try {
    // 剪枝镜/段的孤儿出片任务行一并清（行 + result_url 进回收清单）——事务已提交，
    // 镜/段不存在即孤儿成立；存活镜的任务行不受影响（ep41 实证孤儿任务常驻任务面板）。
    const orphanJobUrls = deleteOrphanJobs(episodeId)
    const allTrash = [...staleVideoUrls, ...trashCandidates, ...orphanJobUrls]
    if (allTrash.length) {
      const trashDir = path.join(serverDir, '..', '_video_trash', String(Date.now()))
      const moved = moveUploadsToTrash(filterUnreferencedUploadUrls(allTrash), trashDir)
      if (moved) console.log(`[storyboard-save] 内容失效/剪枝回收：${moved} 个文件已移入 _video_trash`)
    }
  } catch (e) {
    console.warn(`[storyboard-save] 回收站移动失败（数据已保存，仅文件残留）: ${e.message}`)
  }
  const epForFp = queryOne('SELECT script_content FROM episodes WHERE id = ?', [episodeId])
  if (epForFp?.script_content) {
    execute('UPDATE episodes SET storyboard_script_fp = ? WHERE id = ?', [scriptHash(epForFp.script_content), episodeId])
  }
  // 来源诚实化（2026-10-21）：此前非 imported 一律写 'generated'，人工在编辑器
  // 搭的分镜也自称"生成"（ep34 实证：无任何生成调用，source 却是 generated）。
  // 前端只按 'imported' 二分，manual 与 generated 同侧消费，无 UI 影响。
  const normalizedSource = storyboard_source === 'imported' ? 'imported' : storyboard_source === 'generated' ? 'generated' : 'manual'
  execute('UPDATE episodes SET storyboard_source = ? WHERE id = ?', [normalizedSource, episodeId])
  const confirmed = storyboard_confirmed === true || storyboard_confirmed === 1 || storyboard_confirmed === '1' || storyboard_confirmed === 'true'
  // 草稿始终保持未确认；只有通过完整契约校验的提交才能进入确认态。
  if (pendingReviewProofs.length) {
    const result = persistStoryboardReviewProofs(episodeId, pendingReviewProofs)
    if (result.rejected.length) console.warn('[semantic-review] 新稿证明未匹配当前内容，保持待核对：', result.rejected)
  }
  if (confirmed && validation.ok) {
    const rows = query('SELECT s.id AS shotId FROM shots s JOIN storyboard_scenes ss ON ss.id=s.storyboard_scene_id WHERE ss.episode_id=?', [episodeId])
    const result = persistStoryboardReviewProofs(episodeId, rows, { manual: true })
    // 被拒的镜（有明确冲突，不接受人工静默覆盖）不连坐整本：确认照常落地，只有那些镜保持
    // 未通过状态，由出片闸逐镜拦（2026-11-23 同上一条口径）。
    if (result.rejected.length) validation.warnings.push(...result.rejected.map((item) => ({ code: 'STORYBOARD_SEMANTIC_CONFLICT', message: item.reason })))
  }
  execute('UPDATE episodes SET storyboard_confirmed = ? WHERE id = ?', [confirmed && validation.ok ? 1 : 0, episodeId])
  // 整本保存后刷新契约扫描（批次3）：此前整本保存不刷 contract_issues_json——红条/出片闸
  // 停在上次快照，新落库的剧本合同 error（SCRIPT_*）要到下一次单镜编辑才可见。事务已提交，
  // 扫描为纯 CPU 判定 + 按镜回写，失败不阻断保存（下次任意编辑路径会再刷）。
  try {
    applyContractScan(episodeId)
  } catch (e) {
    console.warn('[storyboard-save] 保存后契约扫描刷新失败（不阻断保存）:', e.message)
  }
  const savedMeta = queryOne('SELECT outline_version, storyboard_source FROM episodes WHERE id = ?', [episodeId])
  try {
    recordQualitySnapshot({
      episodeId,
      stage: 'storyboard',
      triggerType: confirmed ? 'storyboard-save-confirm' : 'storyboard-save',
      status: validation.errors.length ? 'issues' : 'pass',
      errors: validation.errors,
      warnings: validation.warnings,
      outlineVersion: savedMeta?.outline_version || 0,
      storyboardSource: savedMeta?.storyboard_source || '',
    })
  } catch (e) {
    console.warn('[quality-snapshot] storyboard save 记录失败:', e.message)
  }
  return { body: { success: true, validation, storyboard_confirmed: confirmed && validation.ok, quality: getQualitySummary(episodeId) } }
}

router.post('/:id/storyboard', (req, res) => {
  const r = saveStoryboardDocument(req.params.id, req.body)
  if (r.error) return res.status(r.status || 400).json(r.body)
  res.json(r.body)
})

// 段级字段编辑（设计修订 v2 · 改动②，2026-10-14）：仅开放段级声景 / 配乐两个字段
// （段时长 = Σ镜时长的派生值，v1 只读；段结构手工调整另立设计，不挤进本入口）。
// 白名单 + 归属校验；不自动重出成片——加载期内容指纹（改动③）会把该段标为
// 「成片过时」，由用户在段头自行点「重出」，不替用户花钱。
router.put('/:id/segments/:segmentId', (req, res) => {
  const { id: episodeId, segmentId } = req.params
  const seg = queryOne(
    `SELECT g.* FROM segments g JOIN storyboard_scenes ss ON g.storyboard_scene_id = ss.id
     WHERE g.id = ? AND ss.episode_id = ?`,
    [segmentId, episodeId]
  )
  if (!seg) return res.status(404).json({ error: '段不存在或不属于本集' })
  const body = req.body || {}
  const updates = []
  const params = []
  if (body.overallSoundscape !== undefined || body.overall_soundscape !== undefined) {
    updates.push('overall_soundscape = ?')
    params.push(String(body.overallSoundscape ?? body.overall_soundscape ?? ''))
  }
  if (body.nonDiegeticMusic !== undefined || body.non_diegetic_music !== undefined) {
    updates.push('non_diegetic_music = ?')
    params.push(String(body.nonDiegeticMusic ?? body.non_diegetic_music ?? ''))
  }
  // 段级站位（2026-10-17 对齐 Skill）：契约扫描 SEGMENT_BLOCKING_MISSING 提示后，用户在段头手工补写的落点
  if (body.blockingPlan !== undefined || body.blocking_plan !== undefined) {
    updates.push('blocking_plan = ?')
    params.push(normalizeBlockingPlanFrameSides(String(body.blockingPlan ?? body.blocking_plan ?? '')))
  }
  if (!updates.length) {
    return res.status(400).json({ error: '没有可更新的字段（支持 overallSoundscape / nonDiegeticMusic / blockingPlan）' })
  }
  // 段级字段已变（出片英文为编译期现编，无预编译稿可失效）。
  execute(`UPDATE segments SET ${updates.join(', ')} WHERE id = ?`, [...params, segmentId])
  if (computeSegmentContentFp(seg, []) !== computeSegmentContentFp(queryOne('SELECT * FROM segments WHERE id = ?', [segmentId]), [])) {
    cancelJobsForShots(query('SELECT id FROM shots WHERE segment_id = ?', [segmentId]).map((row) => row.id))
  }
  const fresh = queryOne('SELECT id, overall_soundscape, non_diegetic_music, blocking_plan, video_url, video_generated FROM segments WHERE id = ?', [segmentId])
  res.json({
    success: true,
    segment: {
      id: fresh.id,
      overallSoundscape: fresh.overall_soundscape || '',
      nonDiegeticMusic: fresh.non_diegetic_music || '',
      blockingPlan: fresh.blocking_plan || '',
      videoUrl: fresh.video_url || '',
      videoGenerated: !!fresh.video_generated,
    },
  })
})

router.post('/:id/segments/:segmentId/split', (req, res) => {
  const { id: episodeId, segmentId } = req.params
  const shotId = Number(req.body?.shotId)
  const seg = queryOne(
    `SELECT g.id, g.storyboard_scene_id, g.segment_number, g.duration, g.video_url
       FROM segments g JOIN storyboard_scenes ss ON g.storyboard_scene_id = ss.id
      WHERE g.id = ? AND ss.episode_id = ?`,
    [segmentId, episodeId]
  )
  if (!seg) return res.status(404).json({ error: '段不存在或不属于本集' })
  if (!Number.isInteger(shotId) || shotId <= 0) return res.status(400).json({ error: 'shotId 必填' })

  const shots = query(
    'SELECT id, shot_number, duration, locked FROM shots WHERE segment_id = ? ORDER BY start_time, id',
    [seg.id]
  )
  const splitIndex = shots.findIndex((s) => Number(s.id) === shotId)
  if (splitIndex <= 0) return res.status(400).json({ error: '只能在段内第二个及之后的镜头前拆段' })
  const before = shots.slice(0, splitIndex)
  const after = shots.slice(splitIndex)
  const segMin = Math.max(1, Number(config.storyboard?.durationMin) || 4)
  const sumOf = (rows) => rows.reduce((n, s) => n + (Number(s.duration) || 0), 0)
  if (sumOf(before) < segMin || sumOf(after) < segMin) {
    return res.status(422).json({ error: `拆出的两段都至少需要 ${segMin}s；当前拆分点前 ${sumOf(before)}s、后 ${sumOf(after)}s，请换一个拆分点` })
  }
  const afterIds = after.map((s) => Number(s.id))
  const currentShotIds = shots.map((s) => Number(s.id))
  const prevVideoUrl = String(seg.video_url || '').trim()
  let createdSegmentId = null

  transaction(() => {
    const r = execute(
      'INSERT INTO segments (storyboard_scene_id, segment_number, duration, overall_soundscape, non_diegetic_music, blocking_plan) VALUES (?, ?, ?, ?, ?, ?)',
      [seg.storyboard_scene_id, Number(seg.segment_number) + 1, sumOf(after), '', '', '']
    )
    createdSegmentId = Number(r.lastInsertRowid)
    execute('UPDATE shots SET segment_id = ? WHERE id IN (' + afterIds.join(',') + ')', [createdSegmentId])
    execute('UPDATE segments SET duration = ? WHERE id = ?', [sumOf(before), seg.id])
    // 拆段后原段成片已不对应任何一段的完整内容：作废并取消任务，避免旧片被当成新段结果。
    execute(
      "UPDATE segments SET video_url = '', video_generated = 0, video_refs_json = '', video_content_fp = '', contract_issues_json = '', retry_feedback = '' WHERE id = ?",
      [seg.id]
    )
    cancelJobsForShots(currentShotIds)
  })
  resequenceSceneSegments(seg.storyboard_scene_id)
  enforceEpisodeSegmentInvariants(episodeId)
  // 拆段后自动复检：段归属变了，同段相邻类判据（R2X 冻结收尾等）与时长账需要刷新
  try { applyContractScan(Number(episodeId)) } catch (e) { console.warn('[contract-rescan] 拆段后复检失败（拆段已生效）:', e.message) }
  execute('UPDATE episodes SET storyboard_confirmed = 0 WHERE id = ?', [episodeId])
  try {
    if (prevVideoUrl) moveUploadsToTrash(filterUnreferencedUploadUrls([prevVideoUrl]), path.join(serverDir, '..', '_video_trash', `split_${Date.now()}`))
  } catch (e) { console.warn(`[segment-split] 旧成片回收失败（数据已拆分）: ${e.message}`) }
  res.json({ success: true, segmentId: seg.id, reviewSegmentIds: [seg.id, createdSegmentId] })
})

router.post('/:id/segments/:segmentId/merge-next', (req, res) => {
  const { id: episodeId, segmentId } = req.params
  const current = queryOne(
    `SELECT g.id, g.storyboard_scene_id, g.segment_number, g.duration, g.video_url, g.overall_soundscape, g.blocking_plan
       FROM segments g JOIN storyboard_scenes ss ON g.storyboard_scene_id = ss.id
      WHERE g.id = ? AND ss.episode_id = ?`,
    [segmentId, episodeId]
  )
  if (!current) return res.status(404).json({ error: '段不存在或不属于本集' })
  const next = (() => {
    const currentFirstStart = queryOne(
      'SELECT MIN(start_time) AS first_start FROM shots WHERE segment_id = ?',
      [current.id]
    )?.first_start
    if (currentFirstStart == null) return null
    return queryOne(
      `SELECT g.id, g.segment_number, g.duration, g.video_url, g.overall_soundscape, g.blocking_plan
         FROM segments g LEFT JOIN shots s ON s.segment_id = g.id
        WHERE g.storyboard_scene_id = ? AND g.id != ?
        GROUP BY g.id
       HAVING MIN(s.start_time) IS NOT NULL AND MIN(s.start_time) > ?
        ORDER BY MIN(s.start_time) LIMIT 1`,
      [current.storyboard_scene_id, current.id, currentFirstStart]
    )
  })()
  if (!next) return res.status(400).json({ error: '本段已经是本场最后一段，没有可合并的下一段' })
  const assemblyShots = query('SELECT * FROM shots WHERE segment_id IN (?, ?) ORDER BY start_time, id', [current.id, next.id])
  const assembly = checkSegmentAssembly(Number(episodeId), assemblyShots, { engine: req.body.engine })
  if (!assembly.ok) return res.status(422).json({ error: assembly.errors.join('；'), assembly })
  const totalDuration = (Number(current.duration) || 0) + (Number(next.duration) || 0)
  const segMax = Math.max(1, Number(config.storyboard?.durationMax) || 15)
  if (totalDuration > segMax) return res.status(422).json({ error: `合并后 ${totalDuration}s，超过段上限 ${segMax}s；请先拆分或移动镜头再合并` })
  const nextShots = query('SELECT id FROM shots WHERE segment_id = ? ORDER BY start_time, id', [next.id]).map((s) => Number(s.id))
  const currentShotIds = query('SELECT id FROM shots WHERE segment_id = ? ORDER BY start_time, id', [current.id]).map((s) => Number(s.id))
  const videoUrls = [current.video_url, next.video_url].map((u) => String(u || '').trim()).filter(Boolean)

  transaction(() => {
    if (nextShots.length) execute('UPDATE shots SET segment_id = ? WHERE id IN (' + nextShots.join(',') + ')', [current.id])
    execute('DELETE FROM segments WHERE id = ?', [next.id])
    execute(
      "UPDATE segments SET duration = ?, overall_soundscape = COALESCE(NULLIF(?, ''), overall_soundscape), video_url = '', video_generated = 0, video_refs_json = '', video_content_fp = '', contract_issues_json = '', retry_feedback = '' WHERE id = ?",
      [totalDuration, current.overall_soundscape || next.overall_soundscape || '', current.id]
    )
    cancelJobsForShots([...currentShotIds, ...nextShots])
  })
  resequenceSceneSegments(current.storyboard_scene_id)
  enforceEpisodeSegmentInvariants(episodeId)
  // 合并后自动复检：段归属变了，同段相邻类判据与时长账需要刷新（同拆段口径）
  try { applyContractScan(Number(episodeId)) } catch (e) { console.warn('[contract-rescan] 合并后复检失败（合并已生效）:', e.message) }
  execute('UPDATE episodes SET storyboard_confirmed = 0 WHERE id = ?', [episodeId])
  try {
    if (videoUrls.length) moveUploadsToTrash(filterUnreferencedUploadUrls(videoUrls), path.join(serverDir, '..', '_video_trash', `merge_${Date.now()}`))
  } catch (e) { console.warn(`[segment-merge] 旧成片回收失败（数据已合并）: ${e.message}`) }
  res.json({ success: true, segmentId: current.id, reviewSegmentIds: [current.id] })
})

router.post('/:id/shots/:shotId/segment', (req, res) => {
  const { id: episodeId, shotId } = req.params
  const targetSegmentId = Number(req.body?.targetSegmentId)
  const shot = queryOne(
    `SELECT s.id, s.locked, s.duration, s.segment_id, s.start_time, s.storyboard_scene_id
       FROM shots s JOIN storyboard_scenes ss ON s.storyboard_scene_id = ss.id
      WHERE s.id = ? AND ss.episode_id = ?`,
    [shotId, episodeId]
  )
  if (!shot) return res.status(404).json({ error: '镜头不存在或不属于本集' })
  if (shot.locked) return res.status(409).json({ error: '锁定镜不可移动，请先解锁' })
  if (!Number.isInteger(targetSegmentId) || targetSegmentId <= 0) return res.status(400).json({ error: 'targetSegmentId 必填' })
  if (Number(shot.segment_id) === targetSegmentId) return res.status(400).json({ error: '镜头已经属于目标段' })
  const target = queryOne(
    'SELECT id, storyboard_scene_id, duration, video_url FROM segments WHERE id = ?',
    [targetSegmentId]
  )
  if (!target || target.storyboard_scene_id !== shot.storyboard_scene_id) {
    return res.status(400).json({ error: '目标段不存在或不在同一场次' })
  }
  const sourceId = Number(shot.segment_id)
  const source = sourceId ? queryOne('SELECT id, duration, video_url FROM segments WHERE id = ?', [sourceId]) : null
  const sceneShots = query(
    'SELECT id, duration, dialogue, segment_id, start_time FROM shots WHERE storyboard_scene_id = ? ORDER BY start_time, id',
    [shot.storyboard_scene_id]
  )
  const sourceOtherDuration = sceneShots.filter((s) => s.segment_id === sourceId && Number(s.id) !== Number(shot.id))
    .reduce((n, s) => n + (Number(s.duration) || 0), 0)
  const targetDuration = (Number(target.duration) || 0) + (Number(shot.duration) || 0)
  const segMin = Math.max(1, Number(config.storyboard?.durationMin) || 4)
  const segMax = Math.max(segMin, Number(config.storyboard?.durationMax) || 15)
  if (sourceOtherDuration < segMin) return res.status(422).json({ error: `移出后原段只剩 ${sourceOtherDuration}s，低于段下限 ${segMin}s` })
  if (targetDuration > segMax) return res.status(422).json({ error: `移入后目标段 ${targetDuration}s，超过段上限 ${segMax}s` })
  const videoUrls = [source?.video_url, target.video_url].map((u) => String(u || '').trim()).filter(Boolean)
  const sourceShotIds = sceneShots.filter((s) => s.segment_id === sourceId).map((s) => Number(s.id))
  const targetShotIds = sceneShots.filter((s) => s.segment_id === targetSegmentId).map((s) => Number(s.id))

  transaction(() => {
    execute('UPDATE shots SET segment_id = ? WHERE id = ?', [targetSegmentId, shot.id])
    for (const segId of [sourceId, targetSegmentId]) {
      if (!segId) continue
      execute(
        "UPDATE segments SET duration = (SELECT COALESCE(SUM(duration), 0) FROM shots WHERE segment_id = segments.id), video_url = '', video_generated = 0, video_refs_json = '', video_content_fp = '', contract_issues_json = '', retry_feedback = '' WHERE id = ?",
        [segId]
      )
    }
    cancelJobsForShots([...sourceShotIds, ...targetShotIds, Number(shot.id)])
  })
  reorderSceneShotsAfterMove(shot.storyboard_scene_id, Number(shot.id), targetSegmentId)
  enforceEpisodeSegmentInvariants(episodeId)
  execute('UPDATE episodes SET storyboard_confirmed = 0 WHERE id = ?', [episodeId])
  try {
    if (videoUrls.length) moveUploadsToTrash(filterUnreferencedUploadUrls(videoUrls), path.join(serverDir, '..', '_video_trash', `move_${Date.now()}`))
  } catch (e) { console.warn(`[segment-move] 旧成片回收失败（数据已移动）: ${e.message}`) }
  res.json({ success: true, segmentId: targetSegmentId, reviewSegmentIds: [sourceId, targetSegmentId].filter(Boolean) })
})

function resequenceSceneSegments(sceneId) {
  // 段顺序的事实源是段首镜时间轴，不是 segment_number/id：拆段插入的新段若先拿了
  // 临时段号，按 id/段号重排会把既有后段排到它前面，进而让「合并下一段」选错对象。
  const rows = query(
    `SELECT g.id, MIN(s.start_time) AS first_start
       FROM segments g LEFT JOIN shots s ON s.segment_id = g.id
      WHERE g.storyboard_scene_id = ?
      GROUP BY g.id
      ORDER BY CASE WHEN MIN(s.start_time) IS NULL THEN 1 ELSE 0 END, MIN(s.start_time), g.segment_number, g.id`,
    [sceneId]
  )
  rows.forEach((row, index) => execute('UPDATE segments SET segment_number = ? WHERE id = ?', [index + 1, row.id]))
}

function reorderSceneShotsAfterMove(sceneId, movedShotId, targetSegmentId) {
  const shots = query(
    'SELECT id, duration, dialogue, segment_id, start_time FROM shots WHERE storyboard_scene_id = ? ORDER BY start_time, id',
    [sceneId]
  )
  const moved = shots.find((s) => Number(s.id) === movedShotId)
  if (!moved) return
  const rest = shots.filter((s) => Number(s.id) !== movedShotId)
  const targetRows = rest.filter((s) => Number(s.segment_id) === Number(targetSegmentId))
  const lastTargetId = targetRows.length ? Number(targetRows[targetRows.length - 1].id) : null
  const ordered = []
  for (const s of rest) {
    if (lastTargetId != null && Number(s.id) === lastTargetId) {
      ordered.push(s, moved)
    } else {
      ordered.push(s)
    }
  }
  if (!ordered.includes(moved)) ordered.push(moved)
  // 移镜改变了镜头的时间顺序，镜号必须同步重排，否则 UI/告警/版本记录仍按旧顺序指镜。
  const sceneNumber = Number(queryOne('SELECT scene_number FROM storyboard_scenes WHERE id = ?', [sceneId])?.scene_number) || 1
  ordered.forEach((s, index) => {
    execute('UPDATE shots SET shot_number = ? WHERE id = ?', [`${sceneNumber}-${index + 1}`, s.id])
  })
  if (hasShotVersionNumberCol()) {
    execute(
      `UPDATE shot_versions SET shot_number = COALESCE((
         SELECT s.shot_number FROM shots s WHERE s.id = shot_versions.shot_id
       ), shot_number)
       WHERE shot_id IN (
         SELECT s.id FROM shots s WHERE s.storyboard_scene_id = ?
       )`,
      [sceneId]
    )
  }
  const baseStart = Number(shots[0]?.start_time) || 0
  let cursor = baseStart
  for (const s of ordered) {
    const duration = Number(s.duration) || 0
    const start = Math.round(cursor * 1000) / 1000
    const end = Math.round((cursor + duration) * 1000) / 1000
    const delta = Math.round((start - Number(s.start_time)) * 1000) / 1000
    if (delta !== 0) {
      const dlg = parseDialogue(s.dialogue)
      const shifted = Array.isArray(dlg) && dlg.length
        ? serializeDialogue(dlg.map((d) => ({
          ...d,
          startTime: Math.round(((Number(d.startTime) || 0) + delta) * 1000) / 1000,
          endTime: Math.round(((Number(d.endTime) || 0) + delta) * 1000) / 1000,
        })))
        : null
      execute('UPDATE shots SET start_time = ?, end_time = ?, dialogue = COALESCE(?, dialogue) WHERE id = ?', [start, end, shifted, s.id])
    }
    cursor += duration
  }
  refreshWorldStateIn(sceneIdToEpisodeId(sceneId))
}

function sceneIdToEpisodeId(sceneId) {
  return Number(queryOne('SELECT episode_id FROM storyboard_scenes WHERE id = ?', [sceneId])?.episode_id) || 0
}

// ── 一键修复 ────────────────────────────────────────────────────────────
// 只修纯机械、确定性问题：时间轴重排 + 接力声明刷新（refreshWorldStateIn）
// + 空间字段从场景资产继承（SPACE_PAIR_REQUIRED / SPACE_TYPE_INVALID，C 端不可自助）
// + 台词时间钳制（DIALOGUE_OUTSIDE_SHOT，纯机械夹回镜头窗口）。
// 不触碰任何创作内容列（description/action_note/final_frame 语义不变，dialogue 仅时间戳夹回）。
// 存在锁定镜时时间轴整体跳过（锁定镜是时间轴锚点），失败安全。
// 用户可见性分类（人话提示/启发式/内部规则）统一在 ai/contractUserView.js——
// 扫描端点的 userIssueCount 与此处 remaining 必须同口径，否则红条会出现"永远修不掉"的计数。

// 空间字段自动修：与保存端点 backfillShotSpaceFromScene 同口径——镜上缺失或类型非法时
// 从场景资产继承，不推断新的空间类型；场景登记事实优先于镜上脏值。
function autoFixSpaceFields(episodeId, storyboardScenes) {
  const sceneRows = query('SELECT scene_number, title, space_type, space_evidence FROM scenes WHERE episode_id = ? ORDER BY scene_number', [episodeId])
  if (!sceneRows.length) return []
  const byNumber = new Map(sceneRows.map((r) => [Number(r.scene_number), r]))
  const sbById = new Map(storyboardScenes.map((s) => [s.id, s]))
  const rows = query(
    `SELECT s.id, s.shot_number, s.storyboard_scene_id, s.space_type, s.space_evidence FROM shots s
       JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
      WHERE ss.episode_id = ? ORDER BY ss.scene_number, s.start_time, s.id`,
    [episodeId]
  )
  const fixedRows = []
  for (const s of rows) {
    const sb = sbById.get(s.storyboard_scene_id)
    let ctx = byNumber.get(Number(sb?.scene_number))
    if (!ctx) {
      const t = String(sb?.title || '').trim()
      ctx = t ? sceneRows.find((r) => {
        const c = String(r.title || '').trim()
        return c && (t === c || t.includes(c) || c.includes(t))
      }) : null
    }
    const sceneType = String(ctx?.space_type || '').trim()
    const sceneEvidence = String(ctx?.space_evidence || '').trim()
    if (!sceneType && !sceneEvidence) continue
    const curType = String(s.space_type || '').trim()
    const curEvidence = String(s.space_evidence || '').trim()
    const sceneTypeValid = /^(S[1-4]|O[12]|X)$/.test(sceneType)
    // 缺失补齐；镜上类型非法且场景值合法时覆盖
    const nextType = (!curType || (!/^(S[1-4]|O[12]|X)$/.test(curType) && sceneTypeValid)) ? sceneType : curType
    // B2 弱证据覆盖（2026-11-03）：此前只灌"空证据"镜头——用户按 FIX_HINTS 到资产页补的场景
    // 强证据对"已填但弱"的镜头永远不生效，红条死计数。现增判：镜头类型为 O2、场景证据含
    // 受限事实而镜头证据不含时，以场景证据覆盖（与 validateSpace 共用 spaceEvidenceConstrained，
    // 词表/豁免同源）。镜头类型非 O2 的不动，避免给 O1 镜灌入矛盾证据。
    const weakerThanScene = curType === 'O2' && curEvidence && sceneEvidence
      && spaceEvidenceConstrained(sceneEvidence) && !spaceEvidenceConstrained(curEvidence)
    const nextEvidence = !curEvidence ? sceneEvidence : (weakerThanScene ? sceneEvidence : curEvidence)
    if (nextType === curType && nextEvidence === curEvidence) continue
    withShotVersionSnapshot(s.id, episodeId, 'auto_fix', 'auto_fix', () => {
      execute('UPDATE shots SET space_type = ?, space_evidence = ? WHERE id = ?', [nextType, nextEvidence, s.id])
    })
    fixedRows.push({ shotId: s.id, shotNumber: s.shot_number, action: 'space' })
  }
  return fixedRows
}

// 仅修有唯一有效解释的旧镜内相对秒，不把明确晚开口夹到镜首或截短台词。
function autoFixDialogueTimes(episodeId) {
  const locked = loadLockedShotNumbers(episodeId)
  const rows = query(
    `SELECT s.id, s.shot_number, s.start_time, s.end_time, s.duration, s.dialogue, s.timing_plan_json FROM shots s
       JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
      WHERE ss.episode_id = ? ORDER BY ss.scene_number, s.start_time, s.id`, [episodeId])
  const fixedRows = []
  for (const shot of rows) {
    if (locked.has(String(shot.shot_number)) || timingPlanValue(shot.timing_plan_json)) continue
    const start = Number(shot.start_time)
    const end = Number(shot.end_time)
    const duration = Number(shot.duration)
    let changed = false
    const lines = parseDialogue(shot.dialogue).map((line) => {
      const t = Number(line.startTime ?? line.start_time)
      if (!Number.isFinite(t) || t >= start && t <= end || t < 0 || t > duration) return line
      changed = true
      return { ...line, startTime: start + t }
    })
    if (!changed) continue
    const next = scheduleDialogue(lines, { shotStart: start, duration, timeBase: 'absolute' })
    if (dialogueTimingIssues({ ...shot, dialogue: next }).some((issue) => issue.level === 'error')) continue
    withShotVersionSnapshot(shot.id, episodeId, 'auto_fix', 'auto_fix', () => {
      execute('UPDATE shots SET dialogue = ? WHERE id = ?', [serializeDialogue(next), shot.id])
    })
    fixedRows.push({ shotId: shot.id, shotNumber: shot.shot_number, action: 'dialogue' })
  }
  return fixedRows
}

// 错峰只在完整窗口装得下时应用，与生成/保存的估时同源；锁定镜保持原值。
export function autoFixDialogueOverlap(episodeId) {
  const locked = loadLockedShotNumbers(episodeId)
  const rows = query(
    `SELECT s.id, s.shot_number, s.start_time, s.end_time, s.duration, s.dialogue, s.timing_plan_json FROM shots s
       JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
      WHERE ss.episode_id = ? ORDER BY ss.scene_number, s.start_time, s.id`, [episodeId])
  const fixedRows = []
  for (const shot of rows) {
    if (locked.has(String(shot.shot_number)) || timingPlanValue(shot.timing_plan_json)) continue
    if (!dialogueTimingIssues(shot).some((issue) => issue.code === 'DIALOGUE_OVERLAP')) continue
    const next = scheduleDialogue(shot.dialogue, { shotStart: Number(shot.start_time), duration: Number(shot.duration), timeBase: 'absolute' })
    if (dialogueTimingIssues({ ...shot, dialogue: next }).some((issue) => issue.level === 'error')) continue
    withShotVersionSnapshot(shot.id, episodeId, 'auto_fix', 'auto_fix', () => {
      execute('UPDATE shots SET dialogue = ? WHERE id = ?', [serializeDialogue(next), shot.id])
    })
    fixedRows.push({ shotId: shot.id, shotNumber: shot.shot_number, action: 'dialogue_overlap' })
  }
  return fixedRows
}

router.post('/:id/storyboard/auto-fix', (req, res) => {
  const episodeId = Number(req.params.id)
  if (!episodeId) return res.status(400).json({ error: '缺少 episodeId' })
  const scenes = query('SELECT id, scene_number, title FROM storyboard_scenes WHERE episode_id = ? ORDER BY scene_number', [episodeId])
  const episodeMeta = queryOne('SELECT outline_version, storyboard_source FROM episodes WHERE id = ?', [episodeId])
  if (!scenes.length) {
    try {
      recordQualitySnapshot({ episodeId, stage: 'storyboard', triggerType: 'auto-fix', status: 'pass', outlineVersion: episodeMeta?.outline_version || 0, storyboardSource: episodeMeta?.storyboard_source || '' })
    } catch (e) {
      console.warn('[quality-snapshot] auto-fix 空分镜记录失败:', e.message)
    }
    return res.json({ ok: true, fixed: [], remaining: [], timelineSkipped: false, scannedAt: new Date().toISOString(), quality: getQualitySummary(episodeId) })
  }

  const shotRows = query(
    `SELECT s.* FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
      WHERE ss.episode_id = ? ORDER BY ss.scene_number, s.start_time, s.id`,
    [episodeId]
  )
  // 与 validator 同口径（S5 空值语义统一后）：只查声明承接的镜——空 transition_in
  // 属自主构图，不要求 world_state_in；场内首镜豁免，不纳入修复统计
  const beforeInMissing = new Set()
  {
    let prevSceneKey = null
    for (const s of shotRows) {
      const isSceneFirst = s.storyboard_scene_id !== prevSceneKey
      prevSceneKey = s.storyboard_scene_id
      if (isSceneFirst) continue
      const chars = (() => { try { const v = JSON.parse(s.characters || '[]'); return Array.isArray(v) ? v.filter(Boolean) : [] } catch { return [] } })()
      if (chars.length && !(s.world_state_in || '').trim() && isContinuityTransition(s.transition_in)) beforeInMissing.add(String(s.shot_number || ''))
    }
  }

  // 1) 时间轴重排（锁定镜存在时整体跳过）
  const lockedCount = queryOne(
    `SELECT COUNT(*) AS n FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
      WHERE ss.episode_id = ? AND s.locked = 1`, [episodeId]
  )?.n || 0
  const timelineSkipped = lockedCount > 0
  const fixed = timelineSkipped ? [] : repackTimeline(episodeId)

  // 2) 接力刷新（in ← 上一镜 out，硬切置空，中英同步；时间轴须先重排，"上一镜"才正确）
  refreshWorldStateIn(episodeId)

  // 2.5) C 端不可自助/纯机械的确定性修复：空间字段从场景资产继承 + 台词时间钳制 + 拍点重定基
  fixed.push(...autoFixSpaceFields(episodeId, scenes), ...autoFixDialogueTimes(episodeId), ...autoFixDialogueOverlap(episodeId), ...autoFixActionBeatTimes(episodeId))

  // 2.6) finalFrame 状态锚点自愈：与保存链路的后台自愈同一份修复器（单一事实源），
  // 一键修复后立即收敛，不必等下次保存才触发后台任务。
  for (const h of healFinalFrameAnchors(episodeId)) {
    fixed.push({ shotId: h.shotId, shotNumber: h.shotNumber, action: 'anchor_heal' })
  }

  // 2.7) 自愈完成后即时对账（原只在启动时跑）：刚被自愈的镜，其历史告警按同一判据
  // （补丁算不出=已修复）立即归档——否则用户点完修复，出片页横幅要到下次重启才消。
  try {
    const archived = reconcileStaleAlerts()
    if (archived) console.log(`[auto-fix] 自愈后对账归档 ${archived} 条历史告警`)
  } catch (e) {
    console.warn('[auto-fix] 告警对账失败（不影响修复结果）:', e.message)
  }

  // 3) 修复后重扫统一走唯一事实源 applyContractScan（与 scan-contract 完全同口径）：
  //    旧实现另跑 doc+perf 双校验并直接覆盖 contract_issues_json 的 errors/warnings——漏掉
  //    validateScriptBeatContract 的 confirmed 拍点违约硬错误（出片闸会读 contract_issues_json 硬拦）、
  //    漏传 script 导致 SCRIPT_SPAN_NOT_IN_SCRIPT 不判、且丢语义复核黄条；跑完一键修复会把这些
  //    未修好的硬错误从库里抹掉，直到下次手动扫描前出片闸读不到它们。单一入口消除分叉。
  const scan = applyContractScan(episodeId)
  const scannedAt = scan.scannedAt
  const afterInMissing = new Set()
  for (const row of query(
    `SELECT s.shot_number, s.contract_issues_json FROM shots s
       JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id WHERE ss.episode_id = ?`,
    [episodeId]
  )) {
    if (!beforeInMissing.has(String(row.shot_number))) continue
    let errs = []
    try { errs = JSON.parse(row.contract_issues_json || '{}')?.errors || [] } catch { }
    if (Array.isArray(errs) && errs.some((e) => e.code === 'WORLD_STATE_IN_MISSING')) {
      afterInMissing.add(String(row.shot_number))
    }
  }
  // 接力补齐成功 = 修复前缺失、修复后不再报
  for (const num of beforeInMissing) {
    if (!afterInMissing.has(num) && !fixed.some((f) => f.shotNumber === num)) {
      fixed.push({ shotId: null, shotNumber: num, action: 'handoff' })
    }
  }

  // 5) remaining：全套错误中过滤（a）R 系启发式（b）预警（c）C 端不可自助的内部规则——
  //    只留用户真能自己处理的必修项，附人话提示（带具体资产名/字段名）。
  //    分类单一事实源 ai/contractUserView.js：此处 remaining 与扫描端点 userIssueCount 同口径。
  const scanShotNumById = new Map((scan.shots || []).map((s) => [Number(s.id), String(s.shot_number || '')]))
  const remaining = []
  const seen = new Set()
  for (const e of (scan.result?.errors || [])) {
    if (!isUserActionable(e)) continue
    const num = String(e.shotNumber || (e.shotId != null ? scanShotNumById.get(Number(e.shotId)) || '' : ''))
    const key = `${num}:${e.code}`
    if (seen.has(key)) continue
    seen.add(key)
    remaining.push({
      shotNumber: num,
      code: e.code,
      hint: hintForError(e),
      fixable: isAutoFixable(e.code), // B2：前端按此渲染「一键修复」/「去编辑」动作分流
    })
  }
  if (timelineSkipped) {
    remaining.unshift({ shotNumber: '', code: 'LOCKED_TIMELINE', hint: `存在 ${lockedCount} 个锁定镜头，时间轴未自动调整；如需修复请先解锁` })
  }
  remaining.sort((a, b) => String(a.shotNumber).localeCompare(String(b.shotNumber), undefined, { numeric: true }))

  try {
    recordQualitySnapshot({
      episodeId,
      stage: 'storyboard',
      triggerType: 'auto-fix',
      status: (scan.result?.errors?.length || 0) ? 'issues' : 'pass',
      errors: scan.result?.errors || [],
      warnings: scan.result?.warnings || [],
      outlineVersion: episodeMeta?.outline_version || 0,
      storyboardSource: episodeMeta?.storyboard_source || '',
    })
  } catch (e) {
    console.warn('[quality-snapshot] auto-fix 记录失败:', e.message)
  }

  res.json({ ok: true, fixed, remaining, timelineSkipped, scannedAt, quality: getQualitySummary(episodeId) })
})

// ── 开拍前小助手：批次快照 + 白名单自动修 + 一键精确撤回（2026-12-28）──────────────
// 为什么不用单镜版本恢复接口：改时长/repack 会连带顺延后续多镜，只 restore 当前镜会把时轴
// 再次弄乱。这里按「本次调整前」把全集合本集 shots 业务行与 segments.duration 存内存快照，
// 撤回时按行精确还原并重算复检；同时撤回前再给每镜 forceSnapshotShot 进 shot_versions 表，
// 即使服务重启内存快照失效，用户仍可在「历史版本」里找回任意一版（双保险）。
const ASSIST_SNAPSHOT_TTL_MS = 30 * 60 * 1000
const ASSIST_SNAPSHOT_MAX = 60
const assistSnapshots = new Map()
const ASSIST_UNDO_SKIP_COLS = new Set([
  'id', 'version', 'edited_by', 'field_sources_json', 'created_at', 'updated_at',
  'storyboard_scene_id', 'segment_id', 'shot_number', 'contract_issues_json',
  'english_source_fp', 'goal_en_source_fp', 'blocking_en_source_fp', 'sound_en_source_fp',
])

function episodeShotsForAssist(episodeId) {
  return query(
    `SELECT s.* FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
      WHERE ss.episode_id = ? ORDER BY ss.scene_number, s.start_time, s.id`,
    [episodeId]
  )
}

function saveAssistSnapshot(episodeId) {
  const now = Date.now()
  for (const [k, v] of assistSnapshots) {
    if (now - v.createdAt > ASSIST_SNAPSHOT_TTL_MS) assistSnapshots.delete(k)
  }
  while (assistSnapshots.size >= ASSIST_SNAPSHOT_MAX) {
    assistSnapshots.delete(assistSnapshots.keys().next().value)
  }
  const token = randomUUID()
  const segs = query(
    'SELECT id, duration FROM segments WHERE storyboard_scene_id IN (SELECT id FROM storyboard_scenes WHERE episode_id = ?)',
    [episodeId]
  ).map((r) => ({ id: r.id, duration: r.duration }))
  assistSnapshots.set(token, { episodeId: Number(episodeId), shots: episodeShotsForAssist(episodeId), segments: segs, createdAt: now })
  return token
}

router.post('/:id/storyboard/assist-snapshot', (req, res) => {
  const episodeId = Number(req.params.id)
  if (!episodeId || !queryOne('SELECT id FROM episodes WHERE id = ?', [episodeId])) return res.status(404).json({ error: '剧集不存在' })
  const token = saveAssistSnapshot(episodeId)
  res.json({ ok: true, token })
})

const ASSIST_AUTO_KEYS = new Set(['timeline', 'carry', 'dialogueTimes', 'dialogueOverlap', 'beatTimes', 'space', 'anchors'])

router.post('/:id/storyboard/assist-auto-fix', (req, res) => {
  const episodeId = Number(req.params.id)
  const autoKey = String(req.body?.autoKey || '')
  if (!episodeId || !queryOne('SELECT id FROM episodes WHERE id = ?', [episodeId])) return res.status(404).json({ error: '剧集不存在' })
  if (!ASSIST_AUTO_KEYS.has(autoKey)) return res.status(400).json({ error: '不支持的自动修复类型' })

  if (autoKey === 'timeline') {
    const lockedCount = queryOne(
      `SELECT COUNT(*) AS n FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id WHERE ss.episode_id = ? AND s.locked = 1`,
      [episodeId]
    )?.n || 0
    if (lockedCount > 0) {
      applyContractScan(episodeId)
      return res.json({ ok: false, skipped: true, changed: false, token: null, fixedCount: 0,
        error: `当前有 ${lockedCount} 个镜头已锁定，自动排时间不会生效。请先解锁，或手动调整这一镜的时长。` })
    }
  }

  const token = saveAssistSnapshot(episodeId)
  let result = []
  if (autoKey === 'timeline') result = repackTimeline(episodeId)
  else if (autoKey === 'carry') result = refreshWorldStateIn(episodeId)
  else if (autoKey === 'dialogueTimes') result = autoFixDialogueTimes(episodeId)
  else if (autoKey === 'dialogueOverlap') result = autoFixDialogueOverlap(episodeId)
  else if (autoKey === 'beatTimes') result = autoFixActionBeatTimes(episodeId)
  else if (autoKey === 'space') {
    const scenes = query('SELECT id, scene_number, title FROM storyboard_scenes WHERE episode_id = ? ORDER BY scene_number', [episodeId])
    result = autoFixSpaceFields(episodeId, scenes)
  } else if (autoKey === 'anchors') result = healFinalFrameAnchors(episodeId)

  const fixedCount = typeof result === 'number' ? result : (Array.isArray(result) ? result.length : 0)
  // refreshWorldStateIn 内部直写 UPDATE 不自带快照，给实际发生变更的镜补写 shot_versions，
  // 保证重启后内存快照失效时仍能在「历史版本」找回旧稿。
  if (autoKey === 'carry' && fixedCount > 0 && assistSnapshots.has(token)) {
    const beforeMap = new Map(assistSnapshots.get(token).shots.map((r) => [r.id, r]))
    const withNum = hasShotVersionNumberCol()
    transaction(() => {
      for (const cur of episodeShotsForAssist(episodeId)) {
        const b = beforeMap.get(cur.id)
        if (!b || String(b.world_state_in || '') === String(cur.world_state_in || '')) continue
        const sql = `INSERT INTO shot_versions (shot_id, episode_id, storyboard_scene_id, version, edited_by, reason, snapshot${withNum ? ', shot_number' : ''})
                     VALUES (?, ?, ?, ?, ?, ?, ?${withNum ? ', ?' : ''})`
        const params = [cur.id, episodeId, b.storyboard_scene_id, b.version || 1, 'auto_fix', 'auto_fix', JSON.stringify(b)]
        if (withNum) params.push(b.shot_number || '')
        execute(sql, params)
        execute('UPDATE shots SET version = COALESCE(version, 1) + 1, edited_by = ? WHERE id = ?', ['auto_fix', cur.id])
      }
    })
  }

  try { applyContractScan(episodeId) } catch (e) { console.warn('[assist-auto-fix] 复检失败:', e.message) }
  if (fixedCount > 0) reconcileStaleAlertsSafe()
  else assistSnapshots.delete(token)
  res.json({ ok: true, changed: fixedCount > 0, token: fixedCount > 0 ? token : null, fixedCount })
})

function reconcileStaleAlertsSafe() {
  try { reconcileStaleAlerts() } catch { /* 告警对账失败不影响主流程 */ }
}

router.post('/:id/storyboard/assist-undo', (req, res) => {
  const episodeId = Number(req.params.id)
  const token = String(req.body?.token || '')
  const snap = token ? assistSnapshots.get(token) : null
  if (!snap || snap.episodeId !== episodeId) {
    return res.status(404).json({ error: '这次调整的快捷撤销已失效（可能已重启服务）。可点镜头「更多 → 历史版本」恢复改前稿。' })
  }
  let restoredCount = 0
  let skippedLockedCount = 0
  const restoredIds = []
  transaction(() => {
    for (const beforeRow of snap.shots) {
      const cur = queryOne('SELECT * FROM shots WHERE id = ?', [beforeRow.id])
      if (!cur) continue
      if (Number(cur.locked) === 1) { skippedLockedCount += 1; continue }
      // 撤回前把当前状态也存一份到历史版本，撤销本身也能反悔
      forceSnapshotShot(beforeRow.id, episodeId, 'assist_undo_before', 'manual')
      const cols = Object.keys(beforeRow).filter((c) => !ASSIST_UNDO_SKIP_COLS.has(c))
      const setSql = cols.map((c) => `${c} = ?`).join(', ')
      execute(`UPDATE shots SET ${setSql}, version = COALESCE(version, 1) + 1 WHERE id = ?`, [...cols.map((c) => beforeRow[c]), beforeRow.id])
      restoredCount += 1
      restoredIds.push(Number(beforeRow.id))
    }
    for (const seg of snap.segments) {
      execute('UPDATE segments SET duration = ? WHERE id = ?', [seg.duration, seg.id])
    }
  })
  assistSnapshots.delete(token)
  for (const id of restoredIds) {
    cancelJobsForShots([id])
    invalidateSegmentVideoForShot(episodeId, id, 'assist_undo')
  }
  try { applyContractScan(episodeId) } catch (e) { console.warn('[assist-undo] 复检失败:', e.message) }
  res.json({ ok: true, restoredCount, skippedLockedCount })
})

router.delete('/:id/storyboard', (req, res) => {
  const episodeId = req.params.id
  // W2 删除审计：清空分镜前先收集本集全部产出文件（分镜帧/成片/尾帧/网格图/资产图），
  // 事务成功后统一移入回收站——此前此路由只删数据库，uploads 里视频与图全部孤儿化。
  const { sql: resetRefSql, paramCount: resetRefCount } = uploadRefEpisodeSql()
  const resetFiles = resetRefCount
    ? query(resetRefSql, new Array(resetRefCount).fill(episodeId)).map((r) => r.u)
    : []
  try {
    transaction(() => {
      const droppedShotIds = query(
        `SELECT shots.id FROM shots
         JOIN storyboard_scenes ss ON ss.id = shots.storyboard_scene_id
         WHERE ss.episode_id = ?`,
        [episodeId]
      ).map((r) => r.id)
      for (const id of droppedShotIds) forceSnapshotShot(id, episodeId, 'storyboard_reset', 'save')
      if (droppedShotIds.length) console.log(`[storyboard-reset] 删除前已快照 ${droppedShotIds.length} 个镜头进 shot_versions`)
      for (const id of droppedShotIds) execute('DELETE FROM shots WHERE id = ?', [id])
      // shot_script_beats 只对 beat_id 有外键级联、shot_id 无级联：不显式清理会残留孤儿绑定，
      // 拍点面板仍显示已绑定、validateScriptBeatContract 误以为仍有镜头承接，直到下次保存才清扫。
      if (droppedShotIds.length) {
        execute(`DELETE FROM shot_script_beats WHERE shot_id IN (${droppedShotIds.map(() => '?').join(',')})`, droppedShotIds)
      }
      cancelJobsForShots(droppedShotIds)
      // 清空彻底化（2026-11-01）：打捞队列与进度快照同属本集分镜的衍生物，分镜没了
      // 就一并清——打捞行此前只标 dead（ep41 实证遗留 1 条死行），进度快照留着过期
      // 的"分镜生成完成"卡。出片任务行在事务外由 deleteOrphanJobs 清（先收
      // result_url 并入回收清单再删行，见下方回收块）。
      execute('DELETE FROM salvage_queue WHERE episode_id = ?', [episodeId])
      execute('DELETE FROM progress_snapshots WHERE episode_id = ?', [episodeId])
      // 场级续传检查点同属分镜衍生物：用户主动清空分镜=要从头生成，
      // 不能因上次运行（如落库兜底/中途失败）残留的检查点在同指纹下复读旧分镜。
      execute('DELETE FROM storyboard_scene_checkpoints WHERE episode_id = ?', [episodeId])
      clearAlertsByRef('shot', droppedShotIds)
      const droppedSceneIds = query('SELECT id FROM storyboard_scenes WHERE episode_id = ?', [episodeId]).map((r) => r.id)
      execute('DELETE FROM storyboard_scenes WHERE episode_id = ?', [episodeId])
      clearAlertsByRef('scene', droppedSceneIds)
      // 清空分镜：没有镜头 ID 的拆段/面部/时长等旧版衍生提醒也失去事实依据，一并清除。
      clearStoryboardVersionAlerts(episodeId)
      execute('UPDATE episodes SET storyboard_script_fp = NULL, storyboard_confirmed = 0, storyboard_source = ? WHERE id = ?', ['unknown', episodeId])
    })
    // W2 删除审计：库已删净，产出文件移入回收站（引用过滤保护跨集共享资产图）。
    // 孤儿出片任务行（镜/段已不存在）先收 result_url 并删行，文件一并进回收清单——
    // 此前任务行常驻任务面板、旧版本成片文件泄漏在 uploads（ep41 实证 31 条）。
    try {
      const orphanJobUrls = deleteOrphanJobs(episodeId)
      if (resetFiles.length || orphanJobUrls.length) {
        const trashDir = path.join(serverDir, '..', '_video_trash', String(Date.now()))
        const moved = moveUploadsToTrash(filterUnreferencedUploadUrls([...resetFiles, ...orphanJobUrls]), trashDir)
        if (moved) console.log(`[storyboard-reset] 清空分镜回收：${moved} 个文件已移入 _video_trash`)
      }
    } catch (e) {
      console.warn(`[storyboard-reset] 回收站移动失败（分镜已清空，仅文件残留）: ${e.message}`)
    }
    res.json({ success: true })
  } catch (e) {
    console.error('[清空分镜失败]', e)
    res.status(500).json({ error: e.message || '清空分镜失败' })
  }
})

router.put('/:id/shots/:shotId', (req, res) => {
  const stateExisting = queryOne(`SELECT s.*, ss.location_refs_json FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id WHERE s.id = ? AND ss.episode_id = ?`, [req.params.shotId, req.params.id])
  if (!stateExisting) return res.status(404).json({ error: '镜头不存在或不属于该集' })
  // 沿用DB列优先的既有选择口径，先统一别名，保证状态预检和SQL消费同一份语义。
  const semanticValues = {}
  for (const [camel, column] of [['characterPresence', 'character_presence_json'], ['relations', 'shot_relations_json'], ['factBindings', 'shot_fact_bindings_json']]) {
    const raw = req.body[column] !== undefined ? req.body[column] : req.body[camel]
    const parsed = parseSemanticArray(raw)
    if (parsed.status === 'invalid') return res.status(422).json({ error: `${camel} 必须是数组或有效的 JSON 数组`, code: 'SCRIPT_SEMANTICS_JSON_INVALID' })
    const value = raw === undefined ? undefined : parsed.entries
    semanticValues[camel] = semanticJsonValue(value)
    if (raw !== undefined) {
      req.body[camel] = value
      if (req.body[column] !== undefined) req.body[column] = value
    }
  }
  let stateLocationUpdate = null
  let stateAssetsForEdit = null
  const stateLocationNeighbors = []
  const stateFields = ['initialState', 'initialStateJson', 'initial_state_json', 'finalState', 'finalStateJson', 'final_state_json', 'worldStateIn', 'world_state_in', 'worldStateOut', 'world_state_out', 'finalFrame', 'final_frame', 'characterPresence', 'character_presence_json', 'actionIntent', 'action_intent_json', 'locationRefs', 'location_refs_json', 'characters', 'timingPlan', 'timing_plan_json', 'transitionIn', 'transition_in', 'actionNote', 'action_note']
  if (stateFields.some((key) => req.body[key] !== undefined)) {
    try {
      stateAssetsForEdit = loadStateAssets(req.params.id)
      const refs = prepareLocationRefs(req.body.locationRefs ?? req.body.location_refs_json, stateExisting.location_refs_json, stateAssetsForEdit)
      stateLocationUpdate = refs.json !== (stateExisting.location_refs_json || '') ? refs : null
      if (req.body.actionIntent !== undefined || req.body.action_intent_json !== undefined) {
        const raw = req.body.actionIntent ?? req.body.action_intent_json
        const intent = raw == null || raw === '' ? null : normalizeActionIntent(raw)
        if (raw != null && raw !== '' && !intent) throw Object.assign(new Error('动作变化说明必须是有效的结构对象'), { status: 422 })
        req.body.actionIntent = intent
      }
      const { prev } = getTimelineNeighbors(req.params.id, stateExisting)
      const stateHistory = query('SELECT * FROM shots WHERE storyboard_scene_id = ? AND (start_time < ? OR (start_time = ? AND id < ?)) ORDER BY start_time, id', [stateExisting.storyboard_scene_id, stateExisting.start_time, stateExisting.start_time, stateExisting.id])
      const prepared = prepareShotStateInput(req.body, stateExisting, { assets: stateAssetsForEdit, locationRefs: refs.refs,
        previousShot: physicalStatePrevious(stateHistory, { ...stateExisting, ...req.body }), continuousWorld: prev?.storyboard_scene_id === stateExisting.storyboard_scene_id && parseTransition(req.body.transitionIn ?? req.body.transition_in ?? stateExisting.transition_in).technique?.id !== 'ellipsis' })
      for (const key of ['initialStateJson', 'finalStateJson', 'worldStateIn', 'worldStateOut', 'finalFrame']) {
        if (prepared[key] !== undefined) req.body[key] = prepared[key]
      }
      for (const [snake, camel] of [['world_state_in', 'worldStateIn'], ['world_state_out', 'worldStateOut'], ['final_frame', 'finalFrame']]) {
        if (prepared[camel] !== undefined && req.body[snake] !== undefined) req.body[snake] = prepared[camel]
      }
      if (stateLocationUpdate) for (const row of query('SELECT * FROM shots WHERE storyboard_scene_id = ? AND id <> ?', [stateExisting.storyboard_scene_id, req.params.shotId])) {
        if (JSON.stringify(locationRefsForShot(row, stateExisting.location_refs_json)) === JSON.stringify(locationRefsForShot(row, stateLocationUpdate.refs))) continue
        if (row.locked) throw Object.assign(new Error(`位置引用变更会影响已锁定的镜 ${row.shot_number}，请先解锁后修改`), { status: 409 })
        const rebound = prepareShotStateInput(row, { ...row, location_refs_json: stateExisting.location_refs_json }, { assets: stateAssetsForEdit, locationRefs: stateLocationUpdate.refs })
        stateLocationNeighbors.push({ row, rebound })
      }
    } catch (e) { return res.status(e.status || 422).json({ error: e.message, code: e.code, issues: e.issues }) }
  }
  const {
    frame_url, frame_url2, video_url, video_generated,
    description, duration, shot_type, start_time, end_time, action_note, actionNote,
    world_state_in, worldStateIn,
    sound_effects, dialogue, camera_movement, overall_soundscape,
    non_diegetic_music, blocking_plan, blockingPlan, final_frame, finalFrame,
    is_combat,
    locked,
    camera_angle, cameraAngle,
    characters,
    purpose, goal,
    emotion_tone, emotionTone,
    emotion_anchor, emotionAnchor,
    shot_role, shotRole,
    info_points, infoPoints,
    world_state_out, worldStateOut,
    script_span, scriptSpan,
    // 剧本合同化（批次3）：语义结构三列读写两侧——前端整镜回传/未来语义编辑入口可显式写；
    // 未传（undefined）走 COALESCE 保库内旧值（只写不读=一次保存抹空）。
    shot_fact_bindings_json, factBindings,
    shot_relations_json, relations,
    character_presence_json, characterPresence,
  } = req.body
  console.log('[/episodes/:id/shots/:shotId] update', { episodeId: req.params.id, shotId: req.params.shotId, hasFrameUrl: !!frame_url, hasFrameUrl2: frame_url2 !== undefined, hasBlockingPlan: blocking_plan !== undefined })

  const ownedShot = queryOne(
    `SELECT s.id FROM shots s
       JOIN storyboard_scenes ss ON s.storyboard_scene_id = ss.id
      WHERE s.id = ? AND ss.episode_id = ?`,
    [req.params.shotId, req.params.id]
  )
  if (!ownedShot) {
    return res.status(404).json({ error: '镜头不存在或不属于该集' })
  }
  const scriptSpanValue = script_span !== undefined ? String(script_span || '').trim() : String(scriptSpan || '').trim()
  if (scriptSpanValue) {
    const scriptContent = queryOne('SELECT script_content FROM episodes WHERE id = ?', [req.params.id])?.script_content || ''
    const normalizedScript = String(scriptContent).replace(/\s+/g, '')
    const normalizedSpan = scriptSpanValue.replace(/\s+/g, '')
    if (!normalizedScript.includes(normalizedSpan)) {
      return res.status(422).json({ error: 'scriptSpan 不在当前剧本原文中，无法保存' })
    }
  }
  // 锁定镜拒写：锁定 = 冻结，仅放行"单独解锁"（body 只含 locked: 0），其余编辑一律 409
  const existingShot = queryOne('SELECT * FROM shots WHERE id = ?', [req.params.shotId])
  if (existingShot?.locked) {
    const bodyKeys = Object.keys(req.body || {}).filter((k) => req.body[k] !== undefined)
    const isUnlockOnly = bodyKeys.length === 1 && bodyKeys[0] === 'locked' && !req.body.locked
    if (!isUnlockOnly) {
      return res.status(409).json({ error: '镜头已锁定，编辑被拒绝；请先解锁（锁定镜仅允许单独的解锁操作）' })
    }
  }
  const submittedTiming = req.body.timingPlan !== undefined ? req.body.timingPlan : req.body.timing_plan_json
  const effectiveTiming = timingPlanValue(submittedTiming === undefined ? existingShot.timing_plan_json : submittedTiming)
  let derivedTiming = null
  if (effectiveTiming != null) {
    // 用户只改时长（未提交新时间计划）时，把差额并入末尾保持余量，让计划推导镜长等于目标时长后再顺延。
    const targetDuration = Number(req.body.duration)
    let adjustedTiming = effectiveTiming
    let submittedDuration = req.body.duration
    if (submittedTiming === undefined && Number.isFinite(targetDuration) && targetDuration > 0) {
      const probe = shotTimingEvaluation({ ...existingShot,
        actionNote: req.body.action_note ?? req.body.actionNote ?? existingShot.action_note,
        dialogue: req.body.dialogue ?? parseDialogue(existingShot.dialogue).map(({ startTime, endTime, ...d }) => d),
        timingPlan: effectiveTiming,
      })
      const contentSeconds = Number(probe?.contentSeconds)
      if (probe && !probe.errors.length && Number.isFinite(contentSeconds)) {
        const tail = Math.round((targetDuration - contentSeconds) * 1000) / 1000
        if (tail < 0) {
          return res.status(422).json({
            error: `本镜按当前时间计划至少约需 ${contentSeconds}s，${targetDuration}s 装不下现有动作/台词；请先点「时间计划」精简事件时长，或把时长调到 ${contentSeconds}s 以上`,
            code: 'DURATION_BELOW_CONTENT',
          })
        }
        adjustedTiming = { ...effectiveTiming, tailHoldSeconds: tail,
          tailReason: tail > 0 ? String(effectiveTiming.tailReason || '').trim() || '保持末态以匹配设定时长' : String(effectiveTiming.tailReason || '') }
        submittedDuration = Math.round(targetDuration * 1000) / 1000
      }
    }
    const effective = { ...existingShot, ...req.body, timingPlan: adjustedTiming,
      actionNote: req.body.action_note ?? req.body.actionNote ?? existingShot.action_note,
      startTime: req.body.start_time ?? existingShot.start_time,
      // 派生值未提交时留给计划计算；现有值不冒充本次声明。
      duration: submittedDuration, endTime: req.body.end_time,
      end_time: undefined,
      dialogue: req.body.dialogue ?? parseDialogue(existingShot.dialogue).map(({ startTime, endTime, ...d }) => d),
    }
    try { derivedTiming = applyShotTimingPlan(effective) } catch (e) { return res.status(422).json({ error: e.message, code: e.code }) }
  }
  let blockingPlanValue
  if (blocking_plan !== undefined) {
    blockingPlanValue = typeof blocking_plan === 'object' ? JSON.stringify(blocking_plan) : blocking_plan
  } else if (blockingPlan !== undefined) {
    blockingPlanValue = typeof blockingPlan === 'object' ? JSON.stringify(blockingPlan) : blockingPlan
  } else {
    blockingPlanValue = null
  }
  const finalFrameValue = final_frame !== undefined ? final_frame : (finalFrame !== undefined ? finalFrame : null)
  // 与 cameraAngle/emotionTone 等字段同口径补齐 camelCase；world_state_in 此前漏收，
  // 直接编辑进镜态会被静默丢弃（2026-10-26 写回 1-1 实证）。
  const actionNoteValue = action_note !== undefined ? action_note : actionNote
  const worldStateInValue = world_state_in !== undefined ? world_state_in : worldStateIn
  const worldStateOutValue = world_state_out !== undefined ? world_state_out : worldStateOut
  // 主体可见范围声明（visibleScope）是生成期对「当时那段画面/景别」的声明：
  // 手工改了景别或画面文字后旧声明不再可信（特写写全貌会变成永久假告警、写局部又会把出片稿锁窄），
  // 未显式提交新声明时清空它，回落到景别上限/存量词表兜底；显式提交才写新值。
  const visibleScopeProvided = req.body.visibleScope !== undefined || req.body.visible_scope !== undefined
  const visibleScopeValue = visibleScopeProvided ? String(req.body.visibleScope ?? req.body.visible_scope ?? '').trim() : null
  const visibleScopeStale = !visibleScopeProvided && (
    String(existingShot.shot_type || '') !== (shot_type !== undefined ? String(shot_type || '') : String(existingShot.shot_type || ''))
    || String(existingShot.description || '') !== (description !== undefined ? String(description ?? '') : String(existingShot.description || ''))
    || String(existingShot.action_note || '') !== (actionNoteValue !== undefined ? String(actionNoteValue ?? '') : String(existingShot.action_note || ''))
    || String(existingShot.final_frame || '') !== (finalFrameValue !== null && finalFrameValue !== undefined ? String(finalFrameValue ?? '') : String(existingShot.final_frame || ''))
  )
  let dialogueValue = null
  if (derivedTiming) {
    dialogueValue = serializeDialogue(derivedTiming.dialogue)
  } else if (dialogue !== undefined) {
    const parsed = parseDialogueDetailed(dialogue)
    if (parsed.error) return res.status(422).json({ error: parsed.error, code: 'DIALOGUE_JSON_INVALID' })
    const nextStart = start_time !== undefined ? Number(start_time) : Number(existingShot.start_time)
    const nextDuration = duration !== undefined ? Number(duration) : Number(existingShot.duration)
    dialogueValue = serializeDialogue(scheduleDialogue(parsed.lines, { shotStart: nextStart, sourceStart: nextStart, duration: nextDuration, timeBase: 'absolute' }))
  }
  // 内容及窗口相同则保留原 JSON，避免键顺序变化使成片指纹假过时。
  if (dialogueValue != null && isDeepStrictEqual(parseDialogue(dialogueValue), parseDialogue(existingShot.dialogue))) dialogueValue = existingShot.dialogue
  let bindingEntry = null
  const submittedSpan = script_span !== undefined ? script_span : scriptSpan
  if (req.body.scriptBeatIds !== undefined || (submittedSpan !== undefined && String(submittedSpan || '').trim() !== String(existingShot.script_span || '').trim())) {
    const stableKey = queryOne(`SELECT sc.stable_key FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id LEFT JOIN episode_script_scenes sc ON sc.id = ss.script_scene_id WHERE s.id = ?`, [req.params.shotId])?.stable_key || ''
    try {
      const { beats } = loadEpisodeBeats(req.params.id)
      const ids = resolveShotBeatIds({ beatRows: beats, stableKey, scriptSpan: submittedSpan ?? existingShot.script_span, beatIds: req.body.scriptBeatIds })
      bindingEntry = { shotId: Number(req.params.shotId), stableKey, scriptSpan: submittedSpan ?? existingShot.script_span, beatIds: ids }
    } catch (e) { return res.status(422).json({ error: e.message, code: e.code || 'SCRIPT_BEAT_IDS_INVALID' }) }
  }
  const infoPointsValue = (() => {
    const v = info_points ?? infoPoints
    if (Array.isArray(v)) return v.length ? JSON.stringify(v) : null
    if (typeof v === 'string' && v.trim()) return v
    return null
  })()
  // narrativeValues 必须与 SQL 占位符一一对应——多传一个参数整个端点 500
  // （"Too many parameter values were provided"，单镜编辑全挂）。
  const narrativeValues = [
    purpose ?? null,
    goal ?? null,
    emotion_tone ?? emotionTone ?? null,
    // P0-1 补（2026-10-23 复查）：单镜 PUT 此前不收 emotion_anchor——ShotRow 下拉
    // 保存后被静默丢弃（五层铁律③漏改这里）。空串=NULLIF 保留旧值（防误清空——
    // 契约①每镜必挂，清空=造机检红条；真要清空走整本保存路径）。
    String(emotion_anchor ?? emotionAnchor ?? '').trim() || null,
    String(shot_role ?? shotRole ?? '').trim() || null,
    infoPointsValue,
    worldStateOutValue ?? null,
  ]
  const manualFieldSources = JSON.stringify(mergeFieldSources(
    queryOne('SELECT field_sources_json FROM shots WHERE id = ?', [req.params.shotId])?.field_sources_json,
    buildFieldSourcesForInput(req.body, FIELD_SOURCE.MANUAL),
  ))
  // 契约五件套已退役（2026-10-01）：不再写入。出片英文在编译期现场翻译，无同步环节。
  // 非剧情配乐允许显式 '' 清空（2026-11-18，审计 P1-2 死锁修复）：契约要求恒空、
  // 校验器 NON_DIEGETIC_MUSIC_FORBIDDEN 判 error——旧 NULLIF 口径让存量脏值永远
  // 清不掉（任何入口传 '' 都被转成保留旧值），永久红条无自助出口。undefined 仍=保旧。
  withShotVersionSnapshot(req.params.shotId, req.params.id, 'manual_edit', 'manual', () => {
    if (stateLocationUpdate) {
      for (const { row: other } of stateLocationNeighbors) {
        forceSnapshotShot(other.id, req.params.id, 'location_refs_edit', 'manual')
        execute('UPDATE shots SET version = COALESCE(version, 1) + 1 WHERE id = ?', [other.id])
      }
      execute('UPDATE storyboard_scenes SET location_refs_json = ? WHERE id = ?', [stateLocationUpdate.json, stateExisting.storyboard_scene_id])
    }
    if (bindingEntry) syncShotBeatBindings(req.params.id, [bindingEntry])
    execute(
      `UPDATE shots SET
         frame_url = COALESCE(?, frame_url),
         frame_url2 = COALESCE(?, frame_url2),
         video_url = COALESCE(?, video_url),
         video_generated = COALESCE(?, video_generated),
         description = COALESCE(?, description),
         duration = COALESCE(?, duration),
         shot_type = COALESCE(?, shot_type),
         start_time = COALESCE(?, start_time),
         end_time = COALESCE(?, end_time),
         action_note = COALESCE(?, action_note),
         sound_effects = COALESCE(?, sound_effects),
         dialogue = COALESCE(?, dialogue),
         camera_movement = COALESCE(?, camera_movement),
         overall_soundscape = COALESCE(NULLIF(?, ''), overall_soundscape),
         non_diegetic_music = COALESCE(?, non_diegetic_music),
        world_state_in = COALESCE(?, world_state_in),
        blocking_plan = COALESCE(?, blocking_plan),
         final_frame = COALESCE(?, final_frame),
         is_combat = COALESCE(?, is_combat),
         locked = COALESCE(?, locked),
         camera_angle = COALESCE(?, camera_angle),
         characters = COALESCE(?, characters),
         purpose = COALESCE(?, purpose),
         goal = COALESCE(?, goal),
         emotion_tone = COALESCE(?, emotion_tone),
         emotion_anchor = COALESCE(?, emotion_anchor),
         shot_role = COALESCE(?, shot_role),
         info_points = COALESCE(?, info_points),
        world_state_out = COALESCE(?, world_state_out),
        script_span = COALESCE(NULLIF(?, ''), script_span),
        shot_fact_bindings_json = COALESCE(?, shot_fact_bindings_json),
        shot_relations_json = COALESCE(?, shot_relations_json),
        character_presence_json = COALESCE(?, character_presence_json),
        visible_scope = CASE WHEN ? IS NOT NULL THEN ? WHEN ? = 1 THEN '' ELSE visible_scope END,
        transition_in = COALESCE(?, transition_in),
        transition_out = COALESCE(?, transition_out),
        asset_states_json = COALESCE(?, asset_states_json),
        field_sources_json = ?
      WHERE id = ?`,
      [frame_url, frame_url2, video_url, video_generated, description, derivedTiming?.duration ?? duration,
        shot_type, roundMs3(start_time), roundMs3(derivedTiming?.endTime ?? end_time), actionNoteValue, sound_effects, dialogueValue,
        camera_movement, overall_soundscape, non_diegetic_music,
        worldStateInValue, blockingPlanValue, finalFrameValue,
        is_combat !== undefined ? (is_combat ? 1 : 0) : null,
        locked !== undefined ? (locked ? 1 : 0) : null,
        (camera_angle !== undefined ? camera_angle : cameraAngle) || null,
        characters !== undefined ? JSON.stringify(characters) : null,
        ...narrativeValues,
        scriptSpanValue || null,
        // 剧本合同化（批次3）：语义结构三列（数组→JSON / 字符串原样 / undefined→null 保旧值）
        semanticValues.factBindings,
        semanticValues.relations,
        semanticValues.characterPresence,
        visibleScopeValue, visibleScopeValue, visibleScopeStale ? 1 : 0,
        (req.body.transitionIn ?? req.body.transition_in) !== undefined ? normalizeTransitionValue(req.body.transitionIn ?? req.body.transition_in) : null,
        (req.body.transitionOut ?? req.body.transition_out) !== undefined ? String(req.body.transitionOut ?? req.body.transition_out).trim() : null,
        (() => {
          const psInput = req.body.propStates ?? req.body.prop_states
          if (psInput === undefined || psInput === null) return null
          const pr = resolveShotPropStates(Number(req.params.id), psInput)
          if (pr.dropped.length) recordAlert({ level: 'warn', source: 'propStateUnresolved', episodeId: Number(req.params.id), shotNumber: stateExisting.shot_number || '', message: `镜 ${stateExisting.shot_number} 的道具状态标注未匹配（已忽略）：${pr.dropped.map((d) => `${d.name}→${d.key}`).join('、')}` })
          return pr.json
        })(),
        manualFieldSources,
        req.params.shotId,
      ]
    )
    applyShotMetadataUpdate(req.params.shotId, req.body)
    if (derivedTiming) execute('UPDATE shots SET timing_plan_json = ? WHERE id = ?', [JSON.stringify(derivedTiming.timingPlan), req.params.shotId])
    if (characters !== undefined) {
      // characters 变更后同步重算 ID 绑定副本（与整本保存同 resolveShotAssetIds 口径），
      // 否则旧 ID 残留：声明数与绑定数错位（R8_ASSET_ID_UNBOUND），出片退回名字匹配。
      // 场次号必须随行传入：同集同名场景（不同场次各一行）要靠本镜所属场次选行，
      // 缺它 resolveShotAssetIds 会固定取第一条同名场景，把本镜绑到别的场次行。
      const shotNow = queryOne(
        `SELECT s.characters, s.scene_assets, s.prop_assets, ss.scene_number
           FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id WHERE s.id = ?`,
        [req.params.shotId]
      )
      const assetIds = resolveShotAssetIds(req.params.id, {
        characters: JSON.parse(shotNow?.characters || '[]'),
        sceneAssets: JSON.parse(shotNow?.scene_assets || '[]'),
        propAssets: JSON.parse(shotNow?.prop_assets || '[]'),
      }, shotNow?.scene_number ?? null)
      execute('UPDATE shots SET character_ids_json = ?, scene_ids_json = ?, prop_ids_json = ? WHERE id = ?',
        [JSON.stringify(assetIds.charIds), JSON.stringify(assetIds.sceneIds), JSON.stringify(assetIds.propIds), req.params.shotId])
    }
    // 手工改写渲染产物后，旧 finalState 不再是事实源：清空结构避免“新文本 + 旧结构”混配。
    const finalStateBecameStale = [
      ['world_state_out', worldStateOutValue],
      ['final_frame', finalFrameValue],
    ].some(([col, incoming]) => incoming !== undefined && incoming !== null
      && String(incoming ?? '') !== String(existingShot?.[col] ?? ''))
    if (finalStateBecameStale && existingShot?.final_state_json && req.body.finalStateJson === undefined && req.body.finalState === undefined && req.body.final_state_json === undefined) {
      execute("UPDATE shots SET final_state_json = '' WHERE id = ?", [req.params.shotId])
    }
    persistShotStateFields(req.params.shotId, req.body, existingShot)
    if (stateLocationUpdate) {
      for (const { row: other, rebound } of stateLocationNeighbors) {
        persistShotStateFields(other.id, rebound, other)
        cancelJobsForShots([other.id])
        invalidateSegmentVideoForShot(req.params.id, other.id, 'location_refs_edit')
      }
    }
    // 比较实际写入结果；未提交字段经 COALESCE 保留，不能把 null 当成内容清空。
    // 复用出片语义指纹，机位、人声、时间计划等变更都取消旧输入的任务。
    const contentChangedForInvalidation = videoSourceFingerprint({ ...existingShot, location_refs_json: stateExisting.location_refs_json }) !== videoSourceFingerprint({ ...queryOne('SELECT * FROM shots WHERE id = ?', [req.params.shotId]), location_refs_json: stateLocationUpdate?.json ?? stateExisting.location_refs_json })
      || Number(existingShot.duration) !== Number(derivedTiming?.duration ?? duration ?? existingShot.duration)
    if (contentChangedForInvalidation) {
      const prevVideo = String(existingShot?.video_url || '').trim()
      execute("UPDATE shots SET video_url = '', video_generated = 0, video_refs_json = '' WHERE id = ?", [req.params.shotId])
      const cancelled = cancelJobsForShots([Number(req.params.shotId)])
      const segmentInvalidation = invalidateSegmentVideoForShot(req.params.id, req.params.shotId, 'edit')
      if (prevVideo) {
        try {
          moveUploadsToTrash(filterUnreferencedUploadUrls([prevVideo]), path.join(serverDir, '..', '_video_trash', `edit_${Date.now()}`))
        } catch { /* 回收失败不阻塞编辑，文件留待统一清理 */ }
      }
      console.log(`[PUT shot] 镜 ${req.params.shotId} 画面内容已变更：旧成片作废${cancelled ? `、已取消 ${cancelled} 个在途任务` : ''}，需重新出片`)
    }
  })
  // 时轴顺延（#4）：duration/start_time/end_time 任一被编辑时，重算本镜 end_time 并平移后续镜
  const timelineTouched = !!derivedTiming || duration !== undefined || start_time !== undefined || end_time !== undefined
  if (timelineTouched && existingShot) {
    const shiftedCount = shiftFollowingShots(req.params.id, req.params.shotId, existingShot.end_time)
    if (shiftedCount) console.log(`[PUT shot] 时轴顺延：后续 ${shiftedCount} 镜已平移`)
  }
  // 段级不变量（2026-10-14 生产管线治理）：单镜编辑出口即合规——此前 duration 直写不联动
  // 段表（segments.duration 与 Σ 脱钩、Σ<4 可静默入库）。此处重算段时长 + Σ<4 末镜补齐 +
  // 时间轴复核（幂等）。
  const segInvEdit = enforceEpisodeSegmentInvariants(req.params.id)
  if (segInvEdit.adjusted.length) {
    console.log(`[PUT shot] 段级归一：${segInvEdit.adjusted.length} 段收齐段下限（${segInvEdit.adjusted.map((a) => `段${a.segmentId ?? '?'} ${a.from}s→${a.to}s`).join('、')}）`)
  }
  if (segInvEdit.violations.length) {
    console.warn(`[PUT shot] ${segInvEdit.violations.length} 段超出段上限 15s（不机械处理，走扫描/出片门）`)
  }
  // 段首镜开场画面改动提示（2026-12-18 镜 3-11 实证）：段首镜的进镜态取自调度卡【人物初始位】，
  // 出片稿会把 description 与进镜态两句一起下发。只改 description 时进镜态不会跟随，两句可能
  // 互相矛盾（首帧已拿着道具 vs 进镜态空手）。按数据来源判断，不按措辞猜测。
  if (description !== undefined && String(description || '') !== String(existingShot?.description ?? '')
    && worldStateInValue === undefined && existingShot?.segment_id) {
    const head = queryOne('SELECT id FROM shots WHERE segment_id = ? ORDER BY start_time, id LIMIT 1', [existingShot.segment_id])
    const section = String(queryOne('SELECT blocking_plan FROM segments WHERE id = ?', [existingShot.segment_id])?.blocking_plan || '')
      .match(/【人物初始位】([\s\S]*?)(?=【[^】]+】|$)/)?.[1]?.trim() || ''
    const stored = String(existingShot.world_state_in || '').replace(/（画面外）/g, '').trim()
    if (head?.id === existingShot.id && section && stored === section) {
      recordAlert({
        level: 'warn', source: 'openingStateSource', episodeId: Number(req.params.id),
        shotId: Number(req.params.shotId), shotNumber: existingShot.shot_number || '',
        message: `镜 ${existingShot.shot_number || req.params.shotId} 是本段第一镜，你修改了开场画面，但它的进镜态仍取自调度卡【人物初始位】、没有跟着变化。出片时这两句会一起下发给模型，开场姿态或持物若不一致，首帧会出现矛盾。改了姿态或持物时，请同步修改调度卡【人物初始位】或本镜进镜态`,
      })
    }
  }
  refreshWorldStateIn(req.params.id)
  // 编辑后自动复检（2026-11-04）：contract_issues_json 此前只在进页面/手动扫描时刷新，
  // 编辑会话内红绿灯停留在旧快照——改好了红条不消、改坏了绿灯不亮；出片提交门只跑
  // Import 层（台词时长类问题查不到），旧绿灯可能放走坏数据。纯 CPU 复检、失败不阻断编辑。
  try { applyContractScan(Number(req.params.id)) } catch (e) { console.warn('[contract-rescan] 编辑后复检失败（编辑已生效）:', e.message) }
  const shot = queryOne('SELECT * FROM shots WHERE id = ?', [req.params.shotId])
  // 单镜编辑可能破坏整集契约；合法编辑保留确认态，失败则自动撤销，阻止旧确认状态绕过 H3 门禁。
  const episodeRows = query(
    `SELECT s.*, ss.scene_number, ss.title AS scene_title, ss.location_refs_json
       FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
      WHERE ss.episode_id = ? ORDER BY ss.scene_number, s.start_time, s.id`,
    [req.params.id]
  )
  const editValidation = validateStoryboardImport(
    { scenes: (() => {
      const byScene = new Map()
      for (const row of episodeRows) {
        const key = Number(row.scene_number)
        if (!byScene.has(key)) byScene.set(key, { sceneNumber: key, title: row.scene_title, locationRefs: semanticResponseValue(row.location_refs_json) || [], shots: [] })
        byScene.get(key).shots.push(row)
      }
      return [...byScene.values()]
    })() },
    {
      characters: query('SELECT name, image_url FROM characters WHERE episode_id = ?', [req.params.id]),
      script: queryOne('SELECT script_content FROM episodes WHERE id = ?', [req.params.id])?.script_content || '',
      scenes: query('SELECT title, image_url FROM scenes WHERE episode_id = ?', [req.params.id]),
      props: query('SELECT name, image_url FROM props WHERE episode_id = ?', [req.params.id]),
      // 场景空间分组：与保存/出片调用点同源（漏传会让单镜编辑在这里误报 context 缺失）。
      sceneGroups: loadSceneSpatialGroups(req.params.id),
      requireReferenceImages: true,
    }
  )
  const currentEpisode = queryOne('SELECT storyboard_confirmed FROM episodes WHERE id = ?', [req.params.id])
  if (currentEpisode?.storyboard_confirmed && !editValidation.ok) {
    execute('UPDATE episodes SET storyboard_confirmed = 0 WHERE id = ?', [req.params.id])
  }
  res.json({ ...shot, storyboardConfirmed: !!(currentEpisode?.storyboard_confirmed && editValidation.ok), validation: editValidation })
})

// ---- 单镜重生成 + 版本链（#2）----

// 时间轴相邻镜（跨场口径，与 refreshWorldStateIn 一致）：prev 供 Airlock 继承，next 供出画状态约束
// （2026-11-04）补 shot_type/camera_angle/camera_elevation：重生成提示词的机位连排禁令需要
// 前后镜的机位签名做对照——AI 看不到邻居机位就无从避让，连排禁令形同虚设。
function getTimelineNeighbors(episodeId, shotRow) {
  const prev = queryOne(
    `SELECT s.*, ss.location_refs_json FROM shots s
       JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
      WHERE ss.episode_id = ?
        AND (s.start_time < ? OR (s.start_time = ? AND s.id < ?))
      ORDER BY s.start_time DESC, s.id DESC LIMIT 1`,
    [episodeId, shotRow.start_time, shotRow.start_time, shotRow.id]
  )
  const next = queryOne(
    `SELECT s.*, ss.location_refs_json FROM shots s
       JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
      WHERE ss.episode_id = ?
        AND (s.start_time > ? OR (s.start_time = ? AND s.id > ?))
      ORDER BY s.start_time ASC, s.id ASC LIMIT 1`,
    [episodeId, shotRow.start_time, shotRow.start_time, shotRow.id]
  )
  return { prev: prev || null, next: next || null }
}

// 供 AI 使用的资产清单（名字 + 描述 + 参考图标记，喂给 buildAssetListPrompt）
function getEpisodeAssetsForAi(episodeId) {
  const characters = mergeMasterIntoEpisodeCharacters(query(
    'SELECT name, name_en, description, appearance, description_en, description_en_source_fp, image_url, project_character_id, performance_profile FROM characters WHERE episode_id = ?',
    [episodeId]
  ))
  const scenes = query(
    'SELECT id, title, title_en, summary, summary_en, image_url, prop_names, lighting_en, space_type, space_evidence, spatial_context FROM scenes WHERE episode_id = ?',
    [episodeId]
  ).map((s) => {
    let propNames = []
    try { propNames = JSON.parse(s.prop_names || '[]') } catch { propNames = [] }
    return { ...s, description: s.summary, props: propNames }
  })
  const props = query(
    'SELECT name, name_en, description, description_en, image_url, owner FROM props WHERE episode_id = ?',
    [episodeId]
  )
  return { characters, scenes, props }
}

function parseJsonArraySafe(raw, fallback = []) {
  try {
    const v = JSON.parse(raw || '[]')
    return Array.isArray(v) ? v : fallback
  } catch { return fallback }
}

// 剧本合同化语义三列的入库形态（整本保存与单镜 PUT 共用口径）：
// 数组 → JSON 串（显式 [] 即清空）；字符串原样透传（前端整本回传列原值）；undefined → null
// （SQL 侧 COALESCE 保库内旧值——只写不读=一次保存抹空，读写两侧纪律）。
function semanticJsonValue(v) {
  if (v === undefined) return null
  const parsed = parseSemanticArray(v)
  if (parsed.status === 'invalid') throw new Error('语义字段必须是数组或有效的 JSON 数组')
  return JSON.stringify(parsed.entries)
}

function semanticResponseValue(v) {
  const parsed = parseSemanticArray(v)
  return parsed.status === 'invalid' ? v : parsed.entries
}

// 剧本锚的确定性兜底（2026-10-12，专家团核查）：shots.script_span 这一列**从建库起
// 就没有写入方**——全库 101 镜 100% 为空，分镜生成的输出契约（doubao.generateStoryboard）
// 也从未向模型索取该字段；而单镜重生成的提示词里【本镜对应的剧本片段】一直在消费它
// （doubao.regenerateShot）——读者有、写者无，所以那段永远是空的。
// 本函数按分镜场次号取剧本对应场次的原文，复用分场解析这一唯一权威（与分镜生成的
// 「场次一一对应」约束同源），零 LLM、零库写、对任何剧本通用。
// 口径说明：这是**场次级**锚（整场原文），不是拍点级锚——拍点级锚必须由生成侧落库，
// 属未实现的契约缺口，不在此处假装做到。
function deriveScriptSpan(scriptContent, sceneNumber) {
  const n = Number(sceneNumber)
  if (!Number.isFinite(n) || n <= 0) return ''
  const blocks = parseScriptSceneBlocks(scriptContent)
  return blocks[n - 1]?.text || ''
}

// 单镜重生成：锁定镜拒绝；重写内容字段 + 清空衍生产出物（旧图/旧视频与新内容不符，回退版本可找回）
router.post('/:id/shots/:shotId/regenerate', async (req, res) => {
  // 外层兜底：覆盖 LLM try 之外的准备段与落库段，任何异常返回 JSON 并把未完结 regenRun 标失败，防挂起/假 running
  let runFailSafe = null
  try {
  const { instruction = '' } = req.body || {}
  const ownedShot = queryOne(
    `SELECT s.id FROM shots s
       JOIN storyboard_scenes ss ON s.storyboard_scene_id = ss.id
      WHERE s.id = ? AND ss.episode_id = ?`,
    [req.params.shotId, req.params.id]
  )
  if (!ownedShot) {
    return res.status(404).json({ error: '镜头不存在或不属于该集' })
  }
  const row = queryOne('SELECT * FROM shots WHERE id = ?', [req.params.shotId])
  if (!row) return res.status(404).json({ error: '镜头不存在' })
  const prevVideo = String(row.video_url || '').trim()
  if (row.locked) {
    return res.status(409).json({ error: '镜头已锁定，锁定镜头不会被重生成覆盖，请先解锁' })
  }

  const episode = queryOne('SELECT * FROM episodes WHERE id = ?', [req.params.id])
  if (!episode) return res.status(404).json({ error: '集不存在' })
  const project = queryOne('SELECT p.art_style, sp.category_key AS style_category FROM projects p LEFT JOIN style_presets sp ON sp.label = p.art_style WHERE p.id = ?', [episode.project_id])
  const scene = queryOne('SELECT title, scene_number, script_scene_id, location_refs_json FROM storyboard_scenes WHERE id = ?', [row.storyboard_scene_id])
  const scriptScene = scene?.script_scene_id
    ? queryOne('SELECT scene_number, title, source_text, beat FROM episode_script_scenes WHERE id = ?', [scene.script_scene_id])
    : null
  const { prev, next } = getTimelineNeighbors(req.params.id, row)
  // Fix4（2026-11-10 站位镜像治本）：段调度卡（方位基+机位锚+人物初始位）是重生成时
  // 画面左/右的唯一事实源——此前 ctx 没带它，重生成只能脑补画面方位，镜像照样复发。
  const segRow = row.segment_id
    ? queryOne('SELECT blocking_plan FROM segments WHERE id = ?', [row.segment_id])
    : null
  // 段首标记（与主生成 plannedIdx === 0 同口径）：段首镜进镜态取调度卡【人物初始位】，
  // 创作提示也按它写第一帧；此前这条路径漏传，重生成段首镜会改成继承上一段末帧。
  const segmentHeadRow = row.segment_id
    ? queryOne('SELECT id FROM shots WHERE segment_id = ? ORDER BY start_time, id LIMIT 1', [row.segment_id])
    : null
  const assets = getEpisodeAssetsForAi(req.params.id)

  // 剧本合同化（批次2b）：重生成按当前镜的绑定拍点重载事实——不允许只拿 scriptSpan
  // 重新自由发挥；绑定来自 shot_script_beats（生成链显式绑定或保存时 span 回映射）。
  const regenBeatFacts = query(
    `SELECT b.id, b.ordinal, b.kind, b.source_text, b.requirements_json
     FROM shot_script_beats sb JOIN episode_script_beats b ON b.id = sb.beat_id
     WHERE sb.shot_id = ? ORDER BY b.ordinal`,
    [req.params.shotId]
  ).map((r) => ({
    id: r.id,
    ordinal: r.ordinal,
    kind: r.kind,
    sourceText: r.source_text,
    facts: (() => { try { return JSON.parse(r.requirements_json || '[]') || [] } catch { return [] } })(),
  }))

  const reviewContext = loadStoryboardReviewContext(req.params.id)
  const ctx = {
    reviewScope: scopeForStoryboardScene(reviewContext, scene),
    reviewAssets: reviewContext.assets,
    current: {
      shotNumber: row.shot_number,
      duration: row.duration,
      startTime: row.start_time,
      shotType: row.shot_type,
      cameraMovement: row.camera_movement,
      cameraAngle: row.camera_angle,
      cameraElevation: row.camera_elevation,
      description: row.description,
      actionNote: row.action_note,
      soundEffects: row.sound_effects,
      overallSoundscape: row.overall_soundscape,
      nonDiegeticMusic: row.non_diegetic_music,
      isCombat: !!row.is_combat,
      shotRole: row.shot_role,
      emotionAnchor: row.emotion_anchor,
      actionIntent: normalizeActionIntent(row.action_intent_json),
      initialStateJson: row.initial_state_json || '',
      finalStateJson: row.final_state_json || '',
      characterPresence: semanticResponseValue(row.character_presence_json),
      visibleScope: row.visible_scope || '',
      worldStateIn: row.world_state_in,
      transitionIn: row.transition_in,
      transitionOut: row.transition_out,
      spaceType: row.space_type,
      spaceEvidence: row.space_evidence,
      lens: row.lens,
      colorLighting: row.color_lighting,
      humanVoice: row.human_voice,
      timingPlan: timingPlanValue(row.timing_plan_json),
      characters: parseJsonArraySafe(row.characters),
      sceneAssets: parseJsonArraySafe(row.scene_assets),
      propAssets: parseJsonArraySafe(row.prop_assets),
      dialogue: parseDialogue(row.dialogue),
      purpose: row.purpose,
      goal: row.goal,
      emotionTone: row.emotion_tone,
      infoPoints: parseJsonArraySafe(row.info_points),
      worldStateOut: row.world_state_out,
    },
    prev,
    next,
    previousShots: query('SELECT * FROM shots WHERE storyboard_scene_id = ? AND (start_time < ? OR (start_time = ? AND id < ?)) ORDER BY start_time, id', [row.storyboard_scene_id, row.start_time, row.start_time, row.id]),
    locationRefs: semanticResponseValue(scene?.location_refs_json) || [],
    continuousWorld: prev?.storyboard_scene_id === row.storyboard_scene_id && parseTransition(row.transition_in).technique?.id !== 'ellipsis',
    sceneTitle: scene?.title || '',
    scriptSceneId: scriptScene?.scene_number || null,
    scriptSceneTitle: scriptScene?.title || '',
    // 库内拍点级锚优先；其次按稳定关联取持久化场原文；最后才退到旧式整本解析。
    scriptSpan: String(row.script_span || '').trim()
      || String(scriptScene?.source_text || '').trim()
      || deriveScriptSpan(episode.script_content, scene?.scene_number),
    instruction: String(instruction || '').trim(),
    blockingPlan: String(segRow?.blocking_plan || ''),
    beatFacts: regenBeatFacts,
    isSegmentLast: !next || next.segment_id !== row.segment_id,
    segmentHead: row.segment_id != null && segmentHeadRow?.id === row.id,
  }

  let regen
  const regenRun = createStoryboardRun({ episodeId: Number(req.params.id), trigger: 'regenerate' })
  let runClosed = false
  const failRegenRun = (message) => {
    if (runClosed) return
    runClosed = true
    regenRun.finish({
      status: 'failed', saved: false, errorMessage: String(message || '').slice(0, 500),
      sceneCount: 1, shotCount: 1, failure: failureSummary({ error: message || '' }),
    })
  }
  runFailSafe = failRegenRun
  try {
    regen = await runInStoryboardContext(regenRun, () => regenerateShot(ctx, assets, project?.art_style || config.defaultArtStyle, {
      styleCategory: project?.style_category || '',
      // 单镜重生成的校验上下文（画幅/剧本/角色描述）——缺它 F4/C1/C5 在该路径静默跳过。
      episodeId: Number(req.params.id),
    }))
  } catch (e) {
    console.error('[单镜重生成] 失败', e)
    failRegenRun(e?.message || e)
    const status = e?.code === 'STORYBOARD_SOURCE_UNPREPARED' ? 422 : 502
    return res.status(status).json({
      error: e.message || '单镜重生成失败',
      ...(e?.code ? { code: e.code } : {}),
    })
  }

  const shot = regen.shot
  // G2（2026-10-10）：单镜重写若触发时长钳制（4-15s 物理边界），与生成/文件导入两入口同口径告警
  const regenClamps = Array.isArray(regen.durationClamps) ? regen.durationClamps : []
  if (regenClamps.length) {
    const minD = config.storyboard?.durationMin ?? 4
    const maxD = config.storyboard?.durationMax ?? 15
    recordAlert({
      level: 'warn', source: 'durationClamp', episodeId: Number(req.params.id),
      shotId: Number(req.params.shotId), shotNumber: row.shot_number || '',
      message: `镜 ${row.shot_number || req.params.shotId} 重生成时长越界或低于台词/拍点所需（${minD}-${maxD} 秒内、台词按最快语速也念不完的镜已抬到内容下限），已自动归一：${regenClamps.map((c) => `${c.shotNumber} ${c.raw}s→${c.clamped}s`).join('、')}。按原时长设计的台词/动作节奏请人工复核`,
    })
  }
  // 对白时间从镜内相对秒换算为全片绝对秒（与整场生成的存储口径一致）
  const baseStart = Number(row.start_time) || 0
  const dialogueList = Array.isArray(shot.dialogue)
    ? shot.dialogue.map((d) => ({
        ...d,
        startTime: Math.round(((Number(d.startTime) || 0) + baseStart) * 1000) / 1000,
        endTime: Math.round(((Number(d.endTime) || 0) + baseStart) * 1000) / 1000,
      }))
    : null

  const aiFieldSources = JSON.stringify(mergeFieldSources(
    row.field_sources_json,
    buildFieldSourcesForInput(shot, FIELD_SOURCE.AI),
  ))

  // L3③：重生成改写名字数组时同步刷新 ID 副本（场次号用于同集同名场景优先本场的口径）。
  const regenSceneRow = queryOne(
    `SELECT ss.scene_number FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id WHERE s.id = ?`,
    [req.params.shotId]
  )
  const regenAssetIds = resolveShotAssetIds(Number(req.params.id), {
    characters: shot.characters || [],
    sceneAssets: shot.sceneAssets || [],
    propAssets: shot.propAssets || [],
  }, regenSceneRow?.scene_number ?? null)

  // 镜级道具状态（2026-11-04 与整本保存同口径）：重生成产出 propStates 时校验落
  // asset_states_json；未产出传 null（COALESCE 保留旧值）；未匹配项告警不静默。
  const regenPropStatesInput = shot.propStates ?? shot.prop_states
  const regenPropStates = regenPropStatesInput === undefined || regenPropStatesInput === null
    ? { json: null, dropped: [] }
    : resolveShotPropStates(Number(req.params.id), regenPropStatesInput)
  if (regenPropStates.dropped.length) {
    recordAlert({
      level: 'warn', source: 'propStateUnresolved', episodeId: Number(req.params.id),
      shotId: Number(req.params.shotId), shotNumber: row.shot_number || '',
      message: `镜 ${row.shot_number || req.params.shotId} 重生成的道具状态标注未匹配（已忽略）：${regenPropStates.dropped
        .map((d) => `${d.name}→${d.key}（${d.reason === 'prop-not-found' ? '道具不在本集道具表' : '该状态未登记'}）`)
        .join('、')}。propStates 只能标「资产清单【可用状态】」里登记过的 key`,
    })
  }

  // shot_role 列补写（2026-11-09 修复）：参数数组一直有 shotRole，但 SET 列漏写——
  // 31 参数 vs 30 占位符，better-sqlite3 必抛 Too many parameter values，
  // 过期基线守卫（2026-11-18，审计 P1-4）：LLM 分钟级 await 期间，用户可能整本保存/单镜
  // 编辑/删除该镜——此前无条件按捕获时的旧行覆盖写（last-write-wins），分钟窗口内的手工
  // 编辑被整体丢弃；镜被删除则 UPDATE 命中 0 行静默「成功」。回写前重读行：删除 → 明确报错；
  // 内容有变 → 409 拒写（AI 结果丢弃，提示先确认手工版本再重生成）。
  {
    const freshRow = queryOne('SELECT id, description, action_note, final_frame, dialogue, locked FROM shots WHERE id = ?', [req.params.shotId])
    if (!freshRow) {
      failRegenRun('该镜头已被删除，AI 重生成结果未写入')
      return res.status(410).json({ error: '该镜头已被删除，AI 重生成结果未写入' })
    }
    if (freshRow.locked) {
      failRegenRun('重生成等待期间该镜被锁定，AI 结果未写入')
      return res.status(409).json({ error: '重生成等待期间该镜被锁定，AI 结果未写入；请解锁后重新生成' })
    }
    const baselineChanged = [
      ['description', row.description],
      ['action_note', row.action_note],
      ['final_frame', row.final_frame],
      ['dialogue', row.dialogue],
    ].some(([col, base]) => String(freshRow[col] ?? '') !== String(base ?? ''))
    if (baselineChanged) {
      failRegenRun('重生成等待期间该镜内容已被手工编辑，AI 结果未写入')
      return res.status(409).json({
        error: '重生成等待期间该镜内容已被手工编辑：为不覆盖你的修改，本次 AI 结果未写入。请确认保留手工版本后重新点「重新生成」',
      })
    }
  }
  // 单镜重生成落库（2026-12-24 复核更正）：旧注释「从未成功」已不成立——2026-11-09 修掉
  // 参数与占位符不匹配后落库正常（库副本实测 200 + reason='regenerate' 快照）。生产库看不到
  // 快照，是因为 11-12 那批重生成全在已删除的集上，shot_versions 随集级联删除。
  // 本次重写清空的旧媒体列（UPDATE 里置 ''）：按事务前最新行取 URL，落库事务成功后按全局引用过滤回收
  const preClearMediaRow = queryOne('SELECT frame_url, frame_url2, keyframe_url, continuity_url FROM shots WHERE id = ?', [req.params.shotId]) || {}
  const replacedMediaUrls = [preClearMediaRow.frame_url, preClearMediaRow.frame_url2, preClearMediaRow.keyframe_url, preClearMediaRow.continuity_url].filter(Boolean)
  transaction(() => {
  withShotVersionSnapshot(req.params.shotId, req.params.id, 'regenerate', 'ai', () => {
    execute(
      `UPDATE shots SET
         description = ?, shot_type = ?, camera_movement = ?, camera_angle = COALESCE(?, camera_angle),
         action_note = ?, sound_effects = ?,
         overall_soundscape = COALESCE(NULLIF(?, ''), overall_soundscape),
         non_diegetic_music = COALESCE(NULLIF(?, ''), non_diegetic_music),
         final_frame = ?,
         is_combat = COALESCE(?, is_combat),
         purpose = COALESCE(?, purpose), goal = COALESCE(?, goal),
         emotion_tone = COALESCE(?, emotion_tone),
         shot_role = COALESCE(?, shot_role),
         info_points = COALESCE(?, info_points),
         world_state_out = COALESCE(?, world_state_out),
         dialogue = ?, characters = ?, scene_assets = ?, prop_assets = ?,
         frame_url = '', frame_url2 = '', continuity_url = '', keyframe_url = '',
         blocking_plan = NULL, video_url = '', video_generated = 0,
         video_refs_json = '',
         field_sources_json = ?,
         character_ids_json = ?, scene_ids_json = ?, prop_ids_json = ?,
         asset_states_json = COALESCE(?, asset_states_json),
        script_span = COALESCE(NULLIF(?, ''), script_span),
         final_state_json = ?, action_intent_json = ?,
         shot_fact_bindings_json = COALESCE(?, shot_fact_bindings_json),
         shot_relations_json = COALESCE(?, shot_relations_json),
         character_presence_json = COALESCE(?, character_presence_json),
         visible_scope = ?,
         human_voice = ?,
         non_diegetic_music = COALESCE(?, non_diegetic_music),
         timing_plan_json = COALESCE(?, timing_plan_json),
         transition_in = COALESCE(?, transition_in)
       WHERE id = ?`,
      [
        shot.description || '', shot.shotType || '', shot.cameraMovement || '',
        // 机位方向：规整白名单产出驼峰 cameraAngle（合法 9 档值）；兼容旧下划线键。
        // 此前只读 camera_angle，模型按驼峰契约输出的合法值被丢成 null、COALESCE 保留旧机位
        //（与 2026-11-04「单镜改机位不生效」同链路的另一半断点）。
        shot.cameraAngle || shot.camera_angle || null,
        shot.actionNote || '', shot.soundEffects || '',
        shot.overallSoundscape || '', shot.nonDiegeticMusic || '',
        shot.finalFrame || '',
        typeof shot.isCombat === 'boolean' ? (shot.isCombat ? 1 : 0) : null,
        shot.purpose || null, shot.goal || null,
        shot.emotionTone || null,
        String(shot.shotRole || shot.shot_role || '').trim() || null,
        shot.infoPoints?.length ? JSON.stringify(shot.infoPoints) : null,
        shot.worldStateOut || null,
        dialogueList?.length ? serializeDialogue(dialogueList) : null,
        JSON.stringify(shot.characters || []), JSON.stringify(shot.sceneAssets || []), JSON.stringify(shot.propAssets || []), aiFieldSources,
        JSON.stringify(regenAssetIds.charIds), JSON.stringify(regenAssetIds.sceneIds), JSON.stringify(regenAssetIds.propIds),
        (regenPropStatesInput !== undefined && regenPropStatesInput !== null) ? (regenPropStates.json ?? '') : null,
        String(shot.scriptSpan || shot.script_span || '').trim(),
        // P1 第一刀：finalState 结构化末帧（regenerateShot 渲染产出；无结构 = ''，旧链路语义）
        String(shot.final_state_json ?? shot.finalStateJson ?? ''),
        JSON.stringify(normalizeActionIntent(shot.actionIntent) || normalizeActionIntent(row.action_intent_json) || {}),
        // 剧本合同化（批次2b）+ 断链修复（2026-11-18）：语义三列随重生成产出覆写（重生成是内容
        // 权威）。生成层白名单此前把这三列整组丢弃 → 恒落 '[]' 盲覆写旧结构；白名单已补齐，
        // 此处改为「产出才覆写、未产出保旧值」，不再静默抹掉旧语义（缺了交机检报，不交盲写）。
        shot.factBindings !== undefined ? JSON.stringify(shot.factBindings || []) : null,
        shot.relations !== undefined ? JSON.stringify(shot.relations || []) : null,
        shot.characterPresence !== undefined ? JSON.stringify(shot.characterPresence || []) : null,
        // 主体可见范围声明：重生成会改写画面/动作/末帧文本，未产出新声明时旧声明已过期，必须清空回落兜底
        //（与单镜 PUT / 整本保存同口径），不能保留重写前的旧声明去锁窄新画面；产出合法新值才写新值。
        String(shot.visibleScope ?? shot.visible_scope ?? '').trim(),
        // 表演性人声（2026-11-18 启用）：重生成是内容权威，未产出（契约已教，模型漏了）写 '' 清空。
        String(shot.humanVoice || shot.human_voice || ''),
        // 非剧情配乐允许显式清空（契约要求恒空；与整本保存同口径，undefined→null 保旧）。
        shot.nonDiegeticMusic !== undefined ? String(shot.nonDiegeticMusic || '') : (shot.non_diegetic_music !== undefined ? String(shot.non_diegetic_music || '') : null),
        shot.timingPlan ? JSON.stringify(shot.timingPlan) : null,
        shot.transitionIn !== undefined || shot.transition_in !== undefined ? normalizeTransitionValue(shot.transitionIn ?? shot.transition_in) : null,
        req.params.shotId,
      ]
    )
    applyShotMetadataUpdate(req.params.shotId, shot)
    persistShotStateFields(req.params.shotId, shot, row)
    // P1 第一刀闭环（2026-11-09）：finalState 渲染后三列天然同构，该镜的姿态/侧位
    // 冲突告警（anchorHealConflict）数据已不存在——立即归档，不等下次对账。
    // （末帧状态结构化后，这条路径产出的镜不会再触发该类告警。）
    resolveAlertsByShot(Number(req.params.shotId), 'regen', 'anchorHealConflict')
  })
  // 台词时长根治（2026-11-04）：重生成此前锁死时长（durationLock 固定值 + UPDATE 不写时长列）
  // ——台词塞不下的镜单镜重生成永远修不好。现在 durationLock 按台词字数放行延长（见
  // doubao.regenerateShot），归一层（normalizeStoryboard 内容下限 + cutDurationMin/Max clamp）已把时长
  // 规整为可信值；此处落库并与 PUT 时长编辑同口径平移后续镜/重算段账（只接受延长）。
  const regenDuration = Number(shot.duration)
  const rowDuration = Number(row.duration) || 0
  const durationCeilRegen = Math.max(1, Number(config.storyboard?.durationMax) || 15)
  if (Number.isFinite(regenDuration) && regenDuration > rowDuration && regenDuration <= durationCeilRegen) {
    execute('UPDATE shots SET duration = ? WHERE id = ?', [regenDuration, req.params.shotId])
    const shiftedByDuration = shiftFollowingShots(req.params.id, req.params.shotId, row.end_time)
    enforceEpisodeSegmentInvariants(req.params.id)
    recordAlert({
      level: 'warn', source: 'regenDurationExtend', episodeId: Number(req.params.id),
      shotId: Number(req.params.shotId), shotNumber: row.shot_number || '',
      message: `镜 ${row.shot_number || req.params.shotId} 台词时长根治：重生成时长 ${rowDuration}s → ${regenDuration}s${shiftedByDuration ? `，后续 ${shiftedByDuration} 镜时间轴已平移` : ''}。段时长账已重算，超 15s 的段请复核拆分`,
    })
  }
  })
  // 镜头内容/快照/时长/后续镜平移/段不变量已同事务提交；被清空且无其它引用的旧帧文件在此回收
  try {
    if (replacedMediaUrls.length) removeLocalUploads(filterUnreferencedUploadUrls(replacedMediaUrls))
  } catch { }
  // G1（2026-10-10 专家团核查）：AI 重写属内容变更——与整本保存/PUT 编辑/enrich/删成片同口径：
  // 取消在途出片任务（finalize 回写守卫只认 cancelled 态，不取消会把旧内容成片回写到新分镜=旧片复活），
  // 旧成片文件移回收站（上方 UPDATE 已置空 video_url/video_generated/video_refs_json）。
  const regenCancelled = cancelJobsForShots([Number(req.params.shotId)])
  invalidateSegmentVideoForShot(req.params.id, req.params.shotId, 'regenerate')
  if (prevVideo) {
    try { moveUploadsToTrash(filterUnreferencedUploadUrls([prevVideo]), path.join(serverDir, '..', '_video_trash', `regen_${Date.now()}`)) } catch { /* 回收失败不阻塞重写 */ }
  }
  if (regenCancelled) console.log(`[regenerate] 镜 ${req.params.shotId} 内容重写：已取消 ${regenCancelled} 个在途出片任务，旧成片已作废`)
  refreshWorldStateIn(req.params.id)
  if (shot.semanticReview) persistStoryboardReviewProofs(req.params.id, [{ shotId: req.params.shotId, semanticReview: shot.semanticReview }])
  // AI 重写后自动复检：内容整体换血，旧 contract_issues_json 全部作废（同 PUT 编辑口径）
  try { applyContractScan(Number(req.params.id)) } catch (e) { console.warn('[contract-rescan] 重生成后复检失败（重写已生效）:', e.message) }
  const updated = queryOne('SELECT * FROM shots WHERE id = ?', [req.params.shotId])
  if (regen.planFallback) {
    try {
      recordAlert({
        level: 'warn', source: 'storyboardSemanticReview',
        episodeId: Number(req.params.id), shotId: Number(req.params.shotId), shotNumber: updated?.shot_number,
        message: '单镜重抽旧拍摄计划未通过核对，已按降级方案继续重写画面并保存草稿（出片前仍需通过门禁）',
        detail: JSON.stringify(regen.planFallback).slice(0, 1000),
      })
    } catch { /* 告警失败不影响已落库成果 */ }
  }
  const regenMeta = queryOne('SELECT outline_version, storyboard_source FROM episodes WHERE id = ?', [req.params.id])
  const regenSemanticErrors = Array.isArray(regen.semanticErrors) ? regen.semanticErrors : []
  const regenWarnings = regenClamps.map((clamp) => ({
    code: 'DURATION_CLAMP',
    message: `镜 ${clamp.shotNumber} 重生成时长归一：${clamp.raw}s → ${clamp.clamped}s`,
  }))
  try {
    recordQualitySnapshot({
      episodeId: Number(req.params.id),
      stage: 'storyboard',
      triggerType: 'regenerate-shot',
      status: regenSemanticErrors.length ? 'issues' : 'pass',
      errors: regenSemanticErrors,
      warnings: regenWarnings,
      outlineVersion: regenMeta?.outline_version || 0,
      storyboardSource: regenMeta?.storyboard_source || '',
    })
  } catch (e) {
    console.warn('[quality-snapshot] regenerate shot 记录失败:', e.message)
  }
  runClosed = true
  regenRun.finish({
    status: 'success',
    saved: true,
    validationErrorCount: regenSemanticErrors.length,
    semanticPending: regenSemanticErrors.length ? 1 : 0,
    sceneCount: 1,
    shotCount: 1,
    failure: regenSemanticErrors.length ? failureSummary({ validationErrors: regenSemanticErrors }) : {},
  })
  return res.json({ success: true, shot: updated, quality: getQualitySummary(Number(req.params.id)) })
  } catch (err) {
    try { runFailSafe?.(err?.message || err) } catch { }
    console.error('[/regenerate] 失败:', err)
    if (!res.headersSent) return res.status(err?.status || 500).json({ error: err?.message || '单镜重生成失败' })
  }
})

// 版本列表：当前版（shots 行）+ 历史快照（shot_versions 倒序）
router.get('/:id/shots/:shotId/versions', (req, res) => {
  const ownedShot = queryOne(
    `SELECT s.id FROM shots s
       JOIN storyboard_scenes ss ON s.storyboard_scene_id = ss.id
      WHERE s.id = ? AND ss.episode_id = ?`,
    [req.params.shotId, req.params.id]
  )
  if (!ownedShot) {
    return res.status(404).json({ error: '镜头不存在或不属于该集' })
  }
  const current = queryOne('SELECT * FROM shots WHERE id = ?', [req.params.shotId])
  if (!current) return res.status(404).json({ error: '镜头不存在' })
  const versions = query(
    'SELECT id, version, edited_by, reason, snapshot, created_at FROM shot_versions WHERE shot_id = ? ORDER BY version DESC, id DESC',
    [req.params.shotId]
  ).map((v) => {
    let snapshot = null
    try { snapshot = JSON.parse(v.snapshot || '{}') } catch { snapshot = {} }
    return {
      id: v.id,
      version: v.version,
      editedBy: v.edited_by,
      reason: v.reason,
      createdAt: v.created_at,
      snapshot,
    }
  })
  res.json({
    current: {
      version: current.version || 1,
      editedBy: current.edited_by || '',
      shot: current,
    },
    versions,
  })
})

// 版本内容字段清单：回退时恢复"内容 + 衍生产出物"，不恢复时轴位置/锁定/结构字段
// 2026-11-04 补全（体检高危⑥）：资产 ID 副本与名字数组必须同版恢复——出片编译 ID 优先匹配，
// 只回名字不回 ID 会让回退后出片按旧 ID 绑到别的角色/场景/道具参考图（付费出片错人）。
// 同补：emotion_anchor（机检每镜必挂）、script_span（拍点锚）、asset_states_json（镜级道具状态）。
// final_state_json 必须与渲染文本同版恢复——只恢复文本会留下旧结构与旧/新文本混配。
// （2026-11-22 中英双轨退役：goal_en/emotion_tone_en/world_state_*_en/compiled_prompt 系列
//   已随英文列体系退役，不再进入回退清单。）
const SHOT_RESTORE_CONTENT_COLS = [
  'description', 'shot_type', 'camera_movement', 'camera_angle', 'camera_elevation', 'action_note', 'sound_effects',
  'overall_soundscape', 'non_diegetic_music', 'final_frame', 'final_state_json',
  'is_combat', 'purpose', 'goal', 'emotion_tone', 'emotion_anchor', 'shot_role', 'info_points',
  'world_state_in', 'world_state_out', 'script_span', 'action_intent_json', 'asset_states_json',
  'dialogue', 'characters', 'scene_assets', 'prop_assets',
  // 语义结构三列 + 表演人声与 final_state_json 同版恢复（2026-11-18，审计 P1-3）：
  // 只回退文本会留下「旧文本 + 新语义结构」混配，剧本合同机检在混配数据上给出假红/假绿。
  'shot_fact_bindings_json', 'shot_relations_json', 'character_presence_json',
  'human_voice', 'timing_plan_json', 'initial_state_json',
  'character_ids_json', 'scene_ids_json', 'prop_ids_json',
  'frame_url', 'frame_url2', 'continuity_url', 'keyframe_url', 'blocking_plan',
  'video_url', 'video_generated',
  'beat_id', 'coverage_id', 'relation_type', 'related_shots_json',
  'composition', 'lens', 'depth_of_field', 'transition_in', 'transition_out', 'color_lighting',
  'space_type', 'space_evidence',
]

// 英文稿恒走正式编译器即时只读现编（2026-11-22 中英双轨退役：无预编译存档，
// 英文在编译期现场翻译，预览与出片同一组装器同一翻译来源）。
router.get('/:id/shots/:shotId/video-prompt', async (req, res) => {
  try {
    const shot = queryOne(
      `SELECT s.*, ss.episode_id, ss.scene_number, ss.location_refs_json FROM shots s
         JOIN storyboard_scenes ss ON s.storyboard_scene_id = ss.id
        WHERE s.id = ? AND ss.episode_id = ?`,
      [req.params.shotId, req.params.id]
    )
    if (!shot) return res.status(404).json({ error: '镜头不存在或不属于该集' })

    let en = ''
    let englishCompiledAt = ''
    let englishSource = ''
    let englishError = ''
    try {
      const segmentData = shot.segment_id ? loadSegment(shot.segment_id) : null
      const params = { readOnly: true }
      const live = await withReadOnlyCompile(() => segmentData
        ? compileSegmentCard({ ...segmentData, params })
        : compileShotCard({ shot, shotId: shot.id, params }))
      if (live.effectivePrompt?.trim()) {
        en = live.effectivePrompt
        englishSource = 'current'
        englishCompiledAt = new Date().toISOString()
      }
    } catch (e) {
      englishError = e.message || '当前英文稿组装失败'
    }

    // 中文版：组装器复用出片同一函数，只把翻译源换成中文列（pickInjectableEnglish 的逆：
    // 英文版用 translateFromColumns 取英列，中文版直接把中文列塞进去）。
    let zh = ''
    let zhError = ''
    try {
      const ctx = loadStyleAndAssetRows(shot.episode_id)
      const collector = createRefCollector({ episodeId: shot.episode_id, ctx, scopeLabel: '镜', reportAlerts: false })
      collector.collectShot(shot, shot.id)
      collector.normalizeLayout()
      collector.trimToMax()
      zh = await withReadOnlyCompile(() => buildShotVideoPromptV4(shot, {
        charRowsAll: ctx.charRowsAll,
        sceneRows: ctx.sceneRows,
        propRows: ctx.propRows,
        // 中文版查看态：refs/翻译槽里的中文原样直出，不过 pickEnglish（组装器 cjk 分支）。
        // 仅限本查看路由使用——出片链路不传此开关，英文生产路径不变。
        allowCjk: true,
        stylePrompt: ctx.stylePrompt,
        styleLabelEn: '',
        // 中文版的参考图描述也用中文列（desc → descEn 槽），否则会出现
        // 「英文结构 + 空描述」或中英混排，读起来像坏了。
        refs: collector.refs.map((r) => ({ ...r, descEn: r.desc || r.descEn })),
        audioRefs: [],
        isCombat: !!Number(shot.is_combat),
        speakerIds: new Map(),
        retryNote: '',
        combatNote: '',
        continuationVideo: false,
        translate: (s) => ({
          description_en: s.description || '',
          action_note_en: s.action_note || '',
          soundscape_en: s.overall_soundscape || '',
          music_en: s.non_diegetic_music || '',
          tone_en: '',
          final_frame_en: s.final_frame || '',
          world_state_en: s.world_state_in || '',
          world_state_end_en: s.world_state_out || '',
        }),
      }))
    } catch (e) {
      zhError = e.message || '中文版组装失败'
    }

    return res.json({
      shotId: shot.id,
      shotNumber: shot.shot_number,
      english: en,
      chinese: zh,
      stale: false,
      hasEnglishSnapshot: !!en,
      englishCompiledAt,
      englishSource,
      englishError,
      error: zhError,
    })
  } catch (e) {
    console.error('[video-prompt] 读取出片提示词失败:', e)
    return res.status(500).json({ error: e.message || '读取失败' })
  }
})

// 回退到指定版本快照：先快照当前值（回退本身可撤销），再用快照覆盖内容与产出物
router.post('/:id/shots/:shotId/versions/:versionId/restore', (req, res) => {
  const ownedShot = queryOne(
    `SELECT s.id FROM shots s
       JOIN storyboard_scenes ss ON s.storyboard_scene_id = ss.id
      WHERE s.id = ? AND ss.episode_id = ?`,
    [req.params.shotId, req.params.id]
  )
  if (!ownedShot) {
    return res.status(404).json({ error: '镜头不存在或不属于该集' })
  }
  const current = queryOne('SELECT * FROM shots WHERE id = ?', [req.params.shotId])
  if (!current) return res.status(404).json({ error: '镜头不存在' })
  if (current.locked) {
    return res.status(409).json({ error: '镜头已锁定，锁定镜头不回退版本，请先解锁' })
  }
  const versionRow = queryOne(
    'SELECT * FROM shot_versions WHERE id = ? AND shot_id = ?',
    [req.params.versionId, req.params.shotId]
  )
  if (!versionRow) return res.status(404).json({ error: '版本不存在' })
  let snapshot
  try { snapshot = JSON.parse(versionRow.snapshot || '{}') } catch { snapshot = null }
  if (!snapshot || !Object.keys(snapshot).length) {
    return res.status(422).json({ error: '版本快照数据损坏，无法回退' })
  }
  // 恢复本镜引用时只补回缺失项；不能回滚整个场级目录而抹掉邻镜的新位置。
  const currentLocationJson = queryOne('SELECT location_refs_json FROM storyboard_scenes WHERE id = ?', [current.storyboard_scene_id])?.location_refs_json || ''
  // 资产整表重建/改名后历史快照里的旧资产 id 与旧 locationRefs 会悬空：恢复前按当前本集资产对齐。
  // 场景位置引用按 localKey 对齐当前场目录（场景 id 已重挂、内容变化时指纹仍保留当前核对口径），
  // 首末态里 supportRef/occludedBy 的 sourceSceneId 同步改写；资产 ID 副本按当前资产重算。
  {
    const currentRefEntries = parseSemanticArray(currentLocationJson).entries
    const currentRefByKey = new Map(currentRefEntries.map((ref) => [locationRefKey(ref), ref]))
    const currentRefByLocal = new Map()
    for (const ref of currentRefEntries) {
      const lk = String(ref?.localKey || '').trim()
      if (!lk) continue
      if (!currentRefByLocal.has(lk)) currentRefByLocal.set(lk, [])
      currentRefByLocal.get(lk).push(ref)
    }
    const refOldToNewScene = new Map()
    const normalizedSnapshotRefs = parseSemanticArray(snapshot.location_refs_json).entries.map((ref) => {
      if (!ref || typeof ref !== 'object' || Array.isArray(ref)) return ref
      if (currentRefByKey.has(locationRefKey(ref))) return ref
      const lk = String(ref?.localKey || '').trim()
      const hits = lk ? (currentRefByLocal.get(lk) || []) : []
      if (hits.length !== 1) return ref
      const mapped = {
        ...ref,
        sourceSceneId: hits[0].sourceSceneId,
        sourceFingerprint: hits[0].sourceFingerprint || ref.sourceFingerprint || '',
      }
      if (Number(mapped.sourceSceneId) !== Number(ref.sourceSceneId) && lk) {
        refOldToNewScene.set(`${Number(ref.sourceSceneId)}:${lk}`, Number(mapped.sourceSceneId))
      }
      return mapped
    })
    if (normalizedSnapshotRefs.length) snapshot.location_refs_json = JSON.stringify(normalizedSnapshotRefs)
    if (refOldToNewScene.size) {
      const remapStateObj = (value) => {
        if (Array.isArray(value)) return value.map(remapStateObj)
        if (!value || typeof value !== 'object') return value
        const out = {}
        for (const [k, v] of Object.entries(value)) out[k] = remapStateObj(v)
        if (out.sourceSceneId != null && out.localKey != null) {
          const mapped = refOldToNewScene.get(`${Number(out.sourceSceneId)}:${String(out.localKey).trim()}`)
          if (mapped != null) out.sourceSceneId = mapped
        }
        return out
      }
      for (const col of ['initial_state_json', 'final_state_json']) {
        const raw = String(snapshot[col] || '').trim()
        if (!raw) continue
        let parsed
        try { parsed = JSON.parse(raw) } catch { continue }
        const next = remapStateObj(parsed)
        if (JSON.stringify(next) !== JSON.stringify(parsed)) snapshot[col] = JSON.stringify(next)
      }
    }
    const parseArrCol = (raw) => {
      if (Array.isArray(raw)) return raw.map(String)
      try { const v = JSON.parse(String(raw || '[]')); return Array.isArray(v) ? v.map(String) : [] } catch { return [] }
    }
    const restoreSceneNumber = queryOne('SELECT scene_number FROM storyboard_scenes WHERE id = ?', [current.storyboard_scene_id])?.scene_number ?? null
    // 名字优先、快照绑定 ID 回退：改名后旧名已不在资产表时，按快照保存的稳定 ID 对齐到当前资产
    // 并同步新名，同时恢复名字数组与 ID 数组（保持成对一致），不制造「旧名 + null id」悬空引用。
    const restoredAssets = resolveRestoreShotAssets(req.params.id, snapshot, restoreSceneNumber)
    snapshot.characters = JSON.stringify(restoredAssets.characters)
    snapshot.scene_assets = JSON.stringify(restoredAssets.sceneAssets)
    snapshot.prop_assets = JSON.stringify(restoredAssets.propAssets)
    snapshot.character_ids_json = JSON.stringify(restoredAssets.charIds)
    snapshot.scene_ids_json = JSON.stringify(restoredAssets.sceneIds)
    snapshot.prop_ids_json = JSON.stringify(restoredAssets.propIds)
  }
  const restoredLocations = [...parseSemanticArray(currentLocationJson).entries]
  const neededLocations = new Set(stateLocationRefs(snapshot).map(locationRefKey))
  for (const ref of parseSemanticArray(snapshot.location_refs_json).entries) {
    if (neededLocations.has(locationRefKey(ref)) && !restoredLocations.some((entry) => locationRefKey(entry) === locationRefKey(ref))) restoredLocations.push(ref)
  }
  let restoreStateAssets
  try {
    restoreStateAssets = loadStateAssets(req.params.id)
    const rebound = prepareShotStateInput(snapshot, snapshot, { assets: restoreStateAssets, locationRefs: restoredLocations,
      forceRender: JSON.stringify(restoredLocations) !== JSON.stringify(parseSemanticArray(snapshot.location_refs_json).entries) && neededLocations.size > 0 })
    Object.assign(snapshot, rebound)
  } catch (e) { return res.status(e.status || 422).json({ error: e.message, code: e.code, issues: e.issues }) }
  if (timingPlanValue(snapshot.timing_plan_json)) {
    try {
      const applied = applyShotTimingPlan({ ...snapshot, timingPlan: timingPlanValue(snapshot.timing_plan_json),
        startTime: current.start_time, end_time: undefined,
        dialogue: parseDialogue(snapshot.dialogue).map(({ startTime, endTime, ...d }) => d),
      })
      snapshot.dialogue = serializeDialogue(applied.dialogue)
      snapshot.duration = applied.duration
    } catch (e) { return res.status(422).json({ error: e.message, code: e.code }) }
  } else {
    const shifted = shiftDialogueTimes(snapshot.dialogue, Number(current.start_time) - Number(snapshot.start_time))
    if (shifted) snapshot.dialogue = serializeDialogue(shifted)
  }

  let restoredDuration = null
  withShotVersionSnapshot(req.params.shotId, req.params.id, 'version_restore', 'manual', () => {
    if (restoredLocations.length || currentLocationJson) execute('UPDATE storyboard_scenes SET location_refs_json = ? WHERE id = ?', [JSON.stringify(restoredLocations), current.storyboard_scene_id])
    const sets = SHOT_RESTORE_CONTENT_COLS.map((c) => `${c} = ?`).join(', ')
    // 快照里的旧媒体文件若已不在本地盘（典型：旧成片已被移入 _video_trash），不要恢复成指向
    // 不存在文件的悬空 URL（video_url / video_generated 成对保留当前值；帧字段同理保留当前值）。
    const localFileExists = (u) => {
      const s = String(u || '').trim()
      if (!s.startsWith(UPLOADS_URL_SLASH)) return true
      return fs.existsSync(path.join(uploadsDir, s.replace(UPLOADS_PREFIX_RE, '')))
    }
    const snapshotVideoMissing = !localFileExists(snapshot.video_url)
    const values = SHOT_RESTORE_CONTENT_COLS.map((c) => {
      if (c === 'video_url' && snapshotVideoMissing) return current.video_url ?? null
      if (c === 'video_generated' && snapshotVideoMissing) return current.video_generated ?? 0
      if (['frame_url', 'frame_url2', 'continuity_url', 'keyframe_url'].includes(c) && !localFileExists(snapshot[c])) return current[c] ?? null
      return snapshot[c] ?? null
    })
    const restoredFieldSources = JSON.stringify(mergeFieldSources(
      current.field_sources_json,
      buildFieldSourcesForInput(snapshot, FIELD_SOURCE.VERSION_RESTORE),
    ))
    // duration 属于内容属性：恢复并同步本镜 end_time（后续镜时轴由顺延逻辑/质检处理）
    restoredDuration = Number.isFinite(Number(snapshot.duration)) ? Number(snapshot.duration) : null
    const setClause = restoredDuration != null
      ? `${sets}, field_sources_json = ?, duration = ?, end_time = ? + start_time, video_refs_json = ''`
      : `${sets}, field_sources_json = ?, video_refs_json = ''`
    const tail = restoredDuration != null
      ? [restoredFieldSources, restoredDuration, restoredDuration]
      : [restoredFieldSources]
    execute(
      `UPDATE shots SET ${setClause} WHERE id = ?`,
      [...values, ...tail, req.params.shotId]
    )
    persistShotStateFields(req.params.shotId, snapshot, snapshot)
    const stableKey = queryOne(`SELECT sc.stable_key FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id LEFT JOIN episode_script_scenes sc ON sc.id = ss.script_scene_id WHERE s.id = ?`, [req.params.shotId])?.stable_key || ''
    syncShotBeatBindings(req.params.id, [{ shotId: Number(req.params.shotId), stableKey, scriptSpan: snapshot.script_span || '', beatIds: snapshot.scriptBeatIds }])
  })
  // G3（2026-10-10）：回退改写内容列，在途出片任务完成后会回写覆盖恢复结果——与编辑路径同口径取消。
  cancelJobsForShots([Number(req.params.shotId)])
  // 段级旧成片失效：回退内容会改变段内容指纹；只有确实影响出片内容时才清旧片。
  const segmentRow = queryOne(
    `SELECT g.id AS segment_id, g.video_url, g.video_content_fp
       FROM shots s
       JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
       LEFT JOIN segments g ON g.id = s.segment_id
      WHERE s.id = ? AND ss.episode_id = ?`,
    [req.params.shotId, req.params.id]
  )
  if (segmentRow?.segment_id && String(segmentRow.video_url || '').trim()) {
    const restoredFp = segmentContentFpById(segmentRow.segment_id)
    if (!segmentRow.video_content_fp || restoredFp !== segmentRow.video_content_fp) {
      invalidateSegmentVideoForShot(req.params.id, req.params.shotId, 'version_restore')
    }
  }
  if (restoredDuration != null && Number(restoredDuration) !== Number(current.duration)) {
    shiftFollowingShots(req.params.id, req.params.shotId, current.end_time)
  }
  refreshWorldStateIn(req.params.id)
  // 版本回退后自动复检：内容列已换旧值，旧 contract_issues_json 与当前内容脱钩（同 PUT 编辑口径）
  try { applyContractScan(Number(req.params.id)) } catch (e) { console.warn('[contract-rescan] 回退后复检失败（回退已生效）:', e.message) }
  const updated = queryOne('SELECT * FROM shots WHERE id = ?', [req.params.shotId])
  res.json({ success: true, shot: updated })
})

// 内容变化保留段级旧片和制作指纹供看片/恢复；GET 与正式合成按当前指纹判过时。
// 仅清编译缓存。在途任务由调用方取消，明确删除和段结构变更仍走各自回收路径。
function invalidateSegmentVideoForShot(episodeId, shotId, reason) {
  const episodeIdNum = Number(episodeId)
  const shotIdNum = Number(shotId)
  if (!Number.isInteger(episodeIdNum) || !Number.isInteger(shotIdNum)) return { movedFiles: 0 }
  const row = queryOne(
    `SELECT g.id AS segment_id, g.video_url
       FROM shots s
       JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
       LEFT JOIN segments g ON g.id = s.segment_id
      WHERE s.id = ? AND ss.episode_id = ?`,
    [shotIdNum, episodeIdNum]
  )
  if (!row?.segment_id) return { movedFiles: 0 }
  execute(
    "UPDATE segments SET contract_issues_json = '', retry_feedback = '' WHERE id = ?",
    [row.segment_id]
  )
  return { segmentId: Number(row.segment_id), movedFiles: 0 }
}

function deleteShotVideos(episodeId, rawShotIds) {
  const skipped = []
  const requested = [...new Set(
    (Array.isArray(rawShotIds) ? rawShotIds : []).map(Number).filter((n) => Number.isInteger(n) && n > 0)
  )]

  // 段内切（2026-10-13，任务#5）：成片挂【段】级（MOVE 迁移后 shots.video_url 恒空）——
  // 按「镜所属段」归并删除：一段无论点哪个镜的删除，都删整段成片（段是生成/成片单元）。
  const epShots = query(
    `SELECT s.id, s.shot_number, s.segment_id, g.video_url AS seg_video
       FROM shots s JOIN storyboard_scenes ss ON s.storyboard_scene_id = ss.id
       LEFT JOIN segments g ON g.id = s.segment_id
       WHERE ss.episode_id = ?`,
    [episodeId]
  )
  const shotById = new Map(epShots.map((s) => [Number(s.id), s]))

  const segToClear = new Map() // segment_id → { video, shotIds }
  for (const sid of requested) {
    const shot = shotById.get(sid)
    if (!shot) { skipped.push({ shotId: sid, reason: '镜头不存在' }); continue }
    if (!shot.segment_id || !String(shot.seg_video || '').trim()) {
      skipped.push({ shotId: sid, reason: '该镜头（所属段）没有成片' })
      continue
    }
    if (!segToClear.has(shot.segment_id)) segToClear.set(shot.segment_id, { video: shot.seg_video, shotIds: [] })
    segToClear.get(shot.segment_id).shotIds.push(sid)
  }
  const shotIdsToClear = new Set([...segToClear.values()].flatMap((v) => v.shotIds))
  const fileCandidates = [...segToClear.values()].map((v) => v.video).filter(Boolean)
  // N8/L10（2026-10-10）：删除成片同时取消在途出片任务（cancelJobsForShots 已含段任务追打）；
  // 打捞记录已在下方事务里清理。
  cancelJobsForShots([...shotIdsToClear])
  transaction(() => {
    for (const [segId] of segToClear) {
      execute(
        "UPDATE segments SET video_url = '', video_generated = 0, video_refs_json = '', contract_issues_json = '', retry_feedback = '' WHERE id = ?",
        [segId]
      )
    }
    // shots 成片列随 MOVE 已恒空，此处同步清一次保口径一致（旧数据兜底）
    for (const sid of shotIdsToClear) {
      execute(
        "UPDATE shots SET video_url = '', video_generated = 0, video_refs_json = '', shot_review = NULL, seam_check = '', retry_feedback = '' WHERE id = ?",
        [sid]
      )
    }
    for (const [segId] of segToClear) {
      try { execute('DELETE FROM salvage_queue WHERE segment_id = ?', [segId]) } catch {  }
    }
    for (const sid of shotIdsToClear) {
      try { execute('DELETE FROM salvage_queue WHERE shot_id = ?', [sid]) } catch {  }
    }
  })

  // keepSticky：删成片只清「本镜自愈型」告警。跨镜一致性类（promptRefOverflow /
  // firstFrameAnchorMismatch / promptBudgetThin 等）删了成片问题并未消失——同场其他镜
  // 仍保留着场景图，本镜重出还会再触发一轮降级。漏传 keepSticky 会让这些告警随删除
  // 静默消失，与 alerts.js 的 STICKY_ALERT_SOURCES 意图相反（2026-10-03 实锤）。
  let alertsCleared = 0
  for (const sid of shotIdsToClear) alertsCleared += resolveAlertsByShot(sid, 'del', '', { keepSticky: true })

  const trashDir = path.join(serverDir, '..', '_video_trash', String(Date.now()))
  const movedFiles = moveUploadsToTrash(filterUnreferencedUploadUrls(fileCandidates), trashDir)
  const shotsOut = [...shotIdsToClear]
    .sort((a, b) => a - b)
    .map((sid) => ({ id: sid, shotNumber: shotById.get(sid)?.shot_number || '' }))
  return { ok: true, episodeId: Number(episodeId), shots: shotsOut, movedFiles, alertsCleared, skipped }
}

router.delete('/:episodeId/shots/:shotId/video', (req, res) => {
  const episode = queryOne('SELECT id FROM episodes WHERE id = ?', [req.params.episodeId])
  if (!episode) return res.status(404).json({ error: '集不存在' })
  try {
    res.json(deleteShotVideos(episode.id, [req.params.shotId]))
  } catch (e) {
    console.error('[删除成片失败]', e)
    res.status(500).json({ error: e.message || '删除成片失败' })
  }
})

router.post('/:episodeId/shots/video-delete', (req, res) => {
  const episode = queryOne('SELECT id FROM episodes WHERE id = ?', [req.params.episodeId])
  if (!episode) return res.status(404).json({ error: '集不存在' })
  const { shotIds } = req.body || {}
  if (!Array.isArray(shotIds)) return res.status(400).json({ error: 'shotIds 必须是数组' })
  try {
    res.json(deleteShotVideos(episode.id, shotIds))
  } catch (e) {
    console.error('[批量删除成片失败]', e)
    res.status(500).json({ error: e.message || '批量删除成片失败' })
  }
})

// 角色参考音色上传/删除的旧文件回收候选：仅本地上传 URL、剥 ?t= 归一，排除与新值同物理文件
const normRefAudioUrl = (u) => String(u || '').split(/[?#]/)[0]
const staleAudioUrls = (prevUrls, nextUrl = '') => {
  const keep = new Set([normRefAudioUrl(nextUrl)].filter(Boolean))
  return [...new Set((prevUrls || []).map(normRefAudioUrl).filter((u) => u.startsWith(UPLOADS_URL_SLASH) && !keep.has(u)))]
}

// 注意：本路由是 async —— 上传后会跑参考音体检（ffmpeg 解码 + 分析），
// 必须等它完成才能把结论随响应回给前端。
router.post('/:id/characters/:characterId/audio', async (req, res) => {
  let writtenAudioUrl = ''
  try {
    const { audioBase64 } = req.body
    if (!audioBase64) {
      return res.status(400).json({ error: '缺少音频数据' })
    }

    const target = queryOne('SELECT * FROM characters WHERE id = ?', [req.params.characterId])
    if (!target) {
      return res.status(404).json({ error: '角色不存在' })
    }

    const base64Data = audioBase64.replace(/^data:audio\/\w+;base64,/, '')
    const extMatch = audioBase64.match(/^data:audio\/(\w+);base64,/)
    let ext = extMatch ? extMatch[1] : 'mp3'
    if (ext === 'mpeg') ext = 'mp3'

    const timestamp = Date.now()
    const random = Math.random().toString(36).substring(2, 8)
    const filename = `char_audio_${timestamp}_${random}.${ext}`
    const filepath = path.join(uploadsDir, filename)

    fs.writeFileSync(filepath, Buffer.from(base64Data, 'base64'))

    const audioUrl = `${uploadsUrl(filename)}`
    writtenAudioUrl = audioUrl

    // 绑定主档存在时：主档 + 全部绑定集级行一起写（事务原子）；主档缺失（悬空绑定）按集级行直写兜底。
    const master = target.project_character_id
      ? queryOne('SELECT * FROM project_characters WHERE id = ?', [target.project_character_id])
      : null
    const prevAudioUrls = []
    if (master) {
      prevAudioUrls.push(master.audio_url)
      for (const row of query('SELECT audio_url FROM characters WHERE project_character_id = ?', [master.id])) prevAudioUrls.push(row.audio_url)
      transaction(() => {
        updateProjectCharacter(master.id, { audio_url: audioUrl })
        syncProjectCharacterToEpisodes(master.id)
      })
    } else {
      prevAudioUrls.push(target.audio_url)
      execute('UPDATE characters SET audio_url = ? WHERE id = ?', [audioUrl, target.id])
    }
    // 写库提交后再回收被覆盖且已无其它引用的旧音色文件（版本带/其它角色行/主档仍引用则保留）
    const staleAudio = staleAudioUrls(prevAudioUrls, audioUrl)
    if (staleAudio.length) {
      try { removeLocalUploads(filterUnreferencedUploadUrls(staleAudio)) } catch (e) { console.warn('[参考音上传] 旧音色文件回收失败:', e.message) }
    }

    const character = queryOne('SELECT * FROM characters WHERE id = ?', [req.params.characterId])

    // ── 参考音色准入体检（2026-10-20）──────────────────────────────────
    // 上传接口此前是「原样写盘 + 什么都不说」：素材太短、爆音、底噪大、两个角色
    // 音色太像，全都要等成片出来靠耳朵听才能发现。
    // 现在在上传时就给出量化结论，随响应回给前端展示。
    //
    // 设计原则：
    //   ① **绝不阻断上传** —— 体检是建议，不是门禁。素材再差也比没有强，
    //      而且 verdict 里有 fail 项时前端只是高亮提示，用户可以选择忽略。
    //   ② **失败也要静默降级** —— ffmpeg 缺失/解码异常都不能让上传 500。
    //   ③ 与剧本、角色、台词无关，换任何内容都同样生效。
    let audioQuality = null
    try {
      const metrics = await analyzeReferenceAudio(filepath)
      const issues = auditReferenceAudio(metrics)

      // 区分度：与本集其他已上传参考音的角色逐一比较
      const episodeId = target?.episode_id || req.params.id
      const others = query(
        `SELECT id, name, audio_url FROM characters
         WHERE episode_id = ? AND audio_url != '' AND id != ?`,
        [episodeId, req.params.characterId]
      )
      const against = []
      let selfM = metrics
      for (const o of others) {
        const op = path.join(uploadsDir, path.basename(String(o.audio_url || '')))
        if (!fs.existsSync(op)) continue
        const om = await analyzeReferenceAudio(op)
        const cmp = compareReferenceVoices(selfM, om)
        const cmpIssues = auditReferenceDistinctness(cmp)
        if (cmpIssues.length) {
          against.push({ other: o.name, ...cmp, issues: cmpIssues })
        }
      }

      const fails = issues.filter((i) => i.level === 'fail')
      // H3 官方对参考音频的职能定义是 "Voice timbre and delivery"：语气、语速、
      // 节奏会随音色一起迁移（段436 实证：两段祝福朗读素材 → 女王对白带祝福腔）。
      // 语气合不合只能由用户判断，机检测不出（audioQuality.js 已自陈此边界），
      // 故不判 fail、不拦截上传；用独立字段回显，不污染 issues / verdict 语义。
      audioQuality = {
        metrics: publicAudioMetrics(metrics),
        issues,
        tooCloseTo: against,
        verdict: fails.length ? 'fail' : (issues.length || against.length ? 'warn' : 'pass'),
        deliveryNote: '参考音的语气、语速、节奏会随音色一起被模型迁移（H3 官方 Voice timbre and delivery）。请确认素材语气与角色对白一致；平台无法自动判定语气是否合适，也不拦截上传。',
      }
      console.log(`[参考音体检] 角色「${character?.name || req.params.characterId}」 verdict=${audioQuality.verdict} `
        + `时长=${audioQuality.metrics?.durationSec}s 发声=${audioQuality.metrics?.voicedRatio} `
        + `F0=${audioQuality.metrics?.f0MedianHz}Hz 底噪=${audioQuality.metrics?.noiseFloorDb}dB `
        + `问题=${issues.length} 撞音色=${against.length}`)
    } catch (qe) {
      console.warn('[参考音体检跳过]', qe?.message || qe)
    }

    res.json({ ...character, audioQuality })
  } catch (e) {
    // 写盘后落库失败等异常：本次新写音色文件若无引用则回收
    if (writtenAudioUrl) {
      try { removeLocalUploads(filterUnreferencedUploadUrls([writtenAudioUrl])) } catch { /* 清理失败不掩盖原始错误 */ }
    }
    console.error('[AUDIO UPLOAD ERROR]', e)
    res.status(500).json({ error: '上传失败: ' + e.message })
  }
})

router.delete('/:id/characters/:characterId/audio', (req, res) => {
  try {
    const character = queryOne('SELECT * FROM characters WHERE id = ?', [req.params.characterId])
    if (!character) {
      return res.status(404).json({ error: '角色不存在' })
    }

    // 绑定主档存在时：主档 + 全部绑定集级行一起清空（事务原子）；主档缺失（悬空绑定）按集级行直写兜底。
    const master = character.project_character_id
      ? queryOne('SELECT * FROM project_characters WHERE id = ?', [character.project_character_id])
      : null
    const prevAudioUrls = []
    if (master) {
      prevAudioUrls.push(master.audio_url)
      for (const row of query('SELECT audio_url FROM characters WHERE project_character_id = ?', [master.id])) prevAudioUrls.push(row.audio_url)
      transaction(() => {
        updateProjectCharacter(master.id, { audio_url: '' }, { allowClear: true })
        syncProjectCharacterToEpisodes(master.id)
      })
    } else {
      prevAudioUrls.push(character.audio_url)
      execute('UPDATE characters SET audio_url = ? WHERE id = ?', ['', character.id])
    }

    // 写库提交后回收主档与各绑定集级行被清空且已无其它引用的旧音色文件
    const staleAudio = staleAudioUrls(prevAudioUrls)
    if (staleAudio.length) {
      try { removeLocalUploads(filterUnreferencedUploadUrls(staleAudio)) } catch (e) { console.warn('[参考音删除] 旧音色文件回收失败:', e.message) }
    }

    const updated = queryOne('SELECT * FROM characters WHERE id = ?', [req.params.characterId])
    res.json(updated)
  } catch (e) {
    console.error('[AUDIO DELETE ERROR]', e)
    res.status(500).json({ error: '删除失败: ' + e.message })
  }
})

// 参考图三层级联换图（2026-10-28）：剧集角色 → 项目主档 → IP 库。
// 三层共享同一文件引用，只换一层会留下两层裂图（mine_* 文件丢失事故的止血通道）。
// 返回旧 URL 清单，由调用方在换库后做引用保护清理。
// 上传图是身体结构的视觉事实源：校正仍写入 description，不新增字段；失败不阻断换图。
async function applyCharacterImage(character, imageUrl) {
  const oldUrls = [character.image_url]
  const master = character.project_character_id
    ? queryOne('SELECT * FROM project_characters WHERE id = ?', [character.project_character_id])
    : null
  const source = master || character
  const vision = await correctCharacterDescriptionFromImage({
    name: source.name,
    description: source.description,
    imageUrl,
    episodeId: character.episode_id,
  })
  const nextDescription = vision.changed ? vision.description : (source.description || '')
  let ipUpdated = false
  // 三层换图（集级行/主档/IP 库）+ 版本带保存在同一事务：任一步写库失败整体回滚，
  // 避免出现「集级行已换新图、主档或 IP 仍是旧图 / 版本带缺行」的半改状态。
  transaction(() => {
    if (master) {
      oldUrls.push(master.image_url)
      updateProjectCharacter(master.id, {
        image_url: imageUrl,
        ...(vision.changed ? { description: nextDescription } : {}),
      })
      syncProjectCharacterToEpisodes(master.id)
    } else if (vision.changed) {
      // 中文描述被图像校正改写 → 英文副本与指纹同清（2026-11-18 补齐，与 generate-image.js 同纪律）：
      // 只清 en 不清 fp 会立刻判 stale 重翻一次（白花一轮 LLM）——fp 清了才是一致状态。
      execute('UPDATE characters SET image_url = ?, description = ?, description_en = \'\', description_en_source_fp = \'\' WHERE id = ?', [imageUrl, nextDescription, character.id])
    } else {
      execute('UPDATE characters SET image_url = ? WHERE id = ?', [imageUrl, character.id])
    }
    if (master?.ip_character_id) {
      const ip = queryOne('SELECT image_url FROM ip_characters WHERE id = ?', [master.ip_character_id])
      if (ip) {
        oldUrls.push(ip.image_url)
        updateIpCharacter(master.ip_character_id, {
          image_url: imageUrl,
          ...(vision.changed ? { description: nextDescription } : {}),
        })
        ipUpdated = true
      }
    }
    // 进版本带（与 AI 出图同一历史口径）：图与校正后的描述必须同版，回滚才不会重新错配。
    // 换图前旧图若从未入过历史（导入/存量图），先补一条 initial（与 /asset-image/upload 同口径）——
    // 否则旧图既不在版本带，换图后的引用清理还会把它当无引用文件删掉，换图前形象永久丢失。
    const histAssetId = master?.id || character.id
    const normHistUrl = (u) => String(u || '').split('?')[0]
    const prevImgBare = normHistUrl(master?.image_url ?? character.image_url)
    const nextImgBare = normHistUrl(imageUrl)
    const histRows = query('SELECT image_url FROM asset_image_history WHERE asset_type = ? AND asset_id = ?', ['character', histAssetId])
    if (prevImgBare && prevImgBare !== nextImgBare && !histRows.some((h) => normHistUrl(h.image_url) === prevImgBare)) {
      execute('INSERT INTO asset_image_history (asset_type, asset_id, image_url, description, source, instruction) VALUES (?, ?, ?, ?, ?, ?)',
        ['character', histAssetId, prevImgBare, String((master?.description ?? character.description) || ''), 'initial', '历史版本'])
    }
    if (nextImgBare && !histRows.some((h) => normHistUrl(h.image_url) === nextImgBare)) {
      execute('INSERT INTO asset_image_history (asset_type, asset_id, image_url, description, source, instruction) VALUES (?, ?, ?, ?, ?, ?)',
        ['character', histAssetId, nextImgBare, nextDescription, 'generate', '手动上传参考图'])
    }
  })
  if (vision.changed && master) {
    const episode = queryOne('SELECT project_id FROM episodes WHERE id = ?', [character.episode_id])
    if (episode?.project_id) await ensureCharactersEnglish(episode.project_id, [master.id])
  } else if (vision.changed) {
    const translated = await translateCharacterAppearance({ ...character, description: nextDescription })
    const screened = screenDerivedEnglish({
      kind: 'character', name: character.name, value: translated.descriptionEn,
      sourceZh: [nextDescription, character.appearance].filter(Boolean).join('；'), episodeId: character.episode_id,
    })
    // 英文落库同笔写指纹（2026-11-18 补齐）：此前只写 description_en，新英文立刻被判 stale
    // 再翻一次（白花一轮 LLM）；指纹按落库后的中文源计算，与 ensureCharactersEnglish 同口径。
    execute('UPDATE characters SET description_en = ?, description_en_source_fp = ? WHERE id = ?', [screened.value, charDescSourceFp({ ...character, description: nextDescription }), character.id])
  }
  return { oldUrls, ipUpdated, descriptionCorrected: vision.changed }
}

// 手动重传本地图片（imageBase64）：素材文件丢失（磁盘事故/误删）或手里有现成图时，
// 在角色卡上原位重传，级联三层。
router.post('/:id/characters/:characterId/image', async (req, res) => {
  let writtenImageUrl = ''
  try {
    const { imageBase64 } = req.body || {}
    const match = String(imageBase64 || '').match(/^data:image\/(\w+);base64,/)
    if (!match) return res.status(400).json({ error: '缺少图片数据（需 data:image/...;base64 格式）' })
    const ext = match[1].toLowerCase()
    const UPLOAD_EXT_WHITELIST = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'])
    if (!UPLOAD_EXT_WHITELIST.has(ext)) {
      return res.status(400).json({ error: `不支持的图片格式：${ext}（仅支持 png / jpg / jpeg / webp / gif / bmp）` })
    }
    const character = queryOne('SELECT * FROM characters WHERE id = ?', [req.params.characterId])
    if (!character) return res.status(404).json({ error: '角色不存在' })

    const timestamp = Date.now()
    const random = Math.random().toString(36).substring(2, 8)
    const filename = `char_image_${timestamp}_${random}.${ext}`
    fs.writeFileSync(path.join(uploadsDir, filename), Buffer.from(String(imageBase64).replace(/^data:image\/\w+;base64,/, ''), 'base64'))
    const imageUrl = uploadsUrl(filename)
    writtenImageUrl = imageUrl

    const { oldUrls, ipUpdated, descriptionCorrected } = await applyCharacterImage(character, imageUrl)
    removeLocalUploadsShared(filterUnreferencedUploadUrls(oldUrls.filter(Boolean)), uploadsDir)

    res.json({
      success: true,
      imageUrl,
      ipUpdated,
      descriptionCorrected,
      character: queryOne('SELECT * FROM characters WHERE id = ?', [character.id]),
    })
  } catch (e) {
    // 写盘后写库/后续步骤失败：新图若未被任何库行引用则回收（已提交引用的新图受引用过滤保护不会被删）
    if (writtenImageUrl) {
      try { removeLocalUploadsShared(filterUnreferencedUploadUrls([writtenImageUrl]), uploadsDir) } catch { /* 清理失败不掩盖原始错误 */ }
    }
    console.error('[CHAR IMAGE UPLOAD ERROR]', e)
    res.status(500).json({ error: '上传失败: ' + e.message })
  }
})

// 应用一个已存在的本地图 URL（素材库选图入口）：与手动重传同一套三层级联，
// 但文件已在本地上，不写盘。
router.post('/:id/characters/:characterId/apply-image', async (req, res) => {
  try {
    const imageUrl = String(req.body?.imageUrl || '')
    if (!imageUrl.startsWith(UPLOADS_URL_SLASH)) {
      return res.status(400).json({ error: '仅支持本地上传的图片（/uploads/ 前缀）' })
    }
    const character = queryOne('SELECT * FROM characters WHERE id = ?', [req.params.characterId])
    if (!character) return res.status(404).json({ error: '角色不存在' })

    const { oldUrls, ipUpdated, descriptionCorrected } = await applyCharacterImage(character, imageUrl)
    removeLocalUploadsShared(filterUnreferencedUploadUrls(oldUrls.filter(Boolean)), uploadsDir)

    res.json({
      success: true,
      imageUrl,
      ipUpdated,
      descriptionCorrected,
      character: queryOne('SELECT * FROM characters WHERE id = ?', [character.id]),
    })
  } catch (e) {
    console.error('[CHAR APPLY IMAGE ERROR]', e)
    res.status(500).json({ error: '换图失败: ' + e.message })
  }
})

export default router
