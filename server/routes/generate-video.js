import { Router } from 'express'
import { uploadsUrl, uploadsDir, shotVideoRelName, segmentVideoRelName, continuityTailImagePath, uploadsRelative } from '../paths.js'
import path from 'node:path'
import fs from 'node:fs'
import { query, queryOne, execute } from '../db.js'

import { insecureDownload, queryTaskOutput, isPlausibleMp4 } from '../ai/runninghub.js'
import { generateShotVideoV4, extractLastFrameForContinuity } from '../ai/v4Video.js'
import { assertScriptConfirmed, assertNotStale } from '../ai/guards.js'
import { recordAlert, resolveAlertsByShot, buildPromptDegradeAlert, withReadOnlyCompile } from '../ai/alerts.js'
import { enqueueSalvage } from '../salvageWorker.js'
import { config } from '../config.js'
import { loadStoryboardReviewContext, semanticStateForStoredShot } from '../ai/storyboardReviewPersistence.js'
import { evaluateVideoSemanticGate } from '../ai/videoSemanticGate.js'
import { compileShotCard, createRefCollector, loadStyleAndAssetRows } from '../ai/compileShot.js'
import { compileSegmentCard, loadSegment } from '../ai/compileSegment.js'
import { runFfmpeg } from '../ai/ffmpeg.js'
import { validateStoryboardImport, validateContinuityGovernance } from '../ai/storyboardContractValidator.js'
import { isUserActionable } from '../ai/contractUserView.js'
import { loadContinuityContext } from '../ai/continuityContext.js'
import { shouldCarryContinuityToNextShot, isHardCutTransition } from '../ai/postHooks.js'
import { recordQualitySnapshot } from '../ai/qualitySnapshots.js'
import { qcRenderAfterRender } from '../ai/qcRender.js'
import { qcSemanticAfterRender, qcIdentityAfterRender } from '../ai/semanticQc.js'
import { CUT_TOLERANCE_SECONDS, matchRenderedCuts, alignDeclaredCuts, buildBestEffortRenderedTimeline } from '../ai/semanticQcTimeline.js'
import { qcDialogueAudioAfterRender, qcAudioTailCutAfterRender } from '../ai/audioSyncQc.js'
import { runFeedGate } from '../ai/feedGate.js'
import { loadSceneSpatialGroups } from '../ai/sceneAnchors.js'
import { segmentContentFpById, cleanupStaleUploadTempDirs } from '../ai/shared.js'
import { isPureTitleCardShot, isLocalStillShot, isLocalRenderShot, extractTitleCardText, segmentHasTitleCards, segmentHasLocalRender, segmentEndsWithTitleCard, splitTitleCardRuns, flattenTitleCardItems, alignLiveRunShots, subRunBlockingPlan } from '../ai/titleCard.js'
import { parseDialogue } from '../ai/dialogue.js'
import { validateActionIntent } from '../ai/actionIntent.js'
import { renderTitleCardMp4, renderStillClip, concatRunsToMp4, probeVideoMedia, countVideoFrames, resolveTitleCardFontFile, TITLE_CARD_FPS } from '../ai/titleCardRender.js'
import { segmentVideoReview, recordSegmentVideoReview } from '../ai/videoReview.js'
import { createVideoJob, listJobsForEpisode, registerVideoJobExecutor, videoJobConcurrency, cancelJobById, cancelVideoJobsBatch } from '../jobs/videoJobRunner.js'
import { VIDEO_ENGINES, DEFAULT_VIDEO_ENGINE, listEnginePacks, workflowKeyForEngine, getEnginePack, engineForWorkflowKey } from '../ai/videoEngines.js'
import { resolveWorkflowId, getDefaultVideoWorkflowKey } from '../modelConfig.js'
// 出片提示词管线（builtin/ctxir/sixseg，设计定稿 v2）：可用性判定与白名单（引擎白名单同款 fail loud）
import { isCtxirReady, ctxirUnavailableReason, isKnownPipelineValue, DEFAULT_PIPELINE } from '../ai/ctxir.js'
import { isSixsegReady, sixsegUnavailableReason } from '../ai/sixsegPrompt.js'
// 保证引擎表已就绪再注册执行器：本路由可能在 server/index.js 之外的入口被加载
// （脚本 / 测试），若此时 engines/index.js 尚未执行，下面的注册循环会一个引擎都注册不到，
// 任务就永远不执行。ESM 模块缓存保证重复导入零成本。
import '../engines/index.js'
const router = Router()

// 默认出片引擎跟随「AI 模型配置」里标默认的视频工作流（页面配哪个就用哪个），
// 不再由代码写死；页面没配、或标默认的工作流键映射不到已注册引擎时，才回落到内置默认。
function resolveDefaultEngine() {
  try {
    return engineForWorkflowKey(getDefaultVideoWorkflowKey()) || DEFAULT_VIDEO_ENGINE
  } catch {
    return DEFAULT_VIDEO_ENGINE
  }
}

function loadShot(shotId) {
  return queryOne(
    `SELECT s.*, ss.episode_id, ss.scene_number, ss.location_refs_json FROM shots s JOIN storyboard_scenes ss ON s.storyboard_scene_id = ss.id WHERE s.id = ?`,
    [shotId]
  )
}

// 本地任务取消 → 云端任务取消。轮询循环会读这个 getter；
// 状态查询失败时保守返回 false，避免瞬时 DB 异常把在跑任务误判成取消。
function jobCancelToken(jobId) {
  return {
    get cancelled() {
      try {
        return queryOne('SELECT status FROM video_jobs WHERE id = ?', [jobId])?.status === 'cancelled'
      } catch {
        return false
      }
    },
  }
}

// 管线追溯回写（设计定稿 v2 §5.4）：完成时把 { pipeline, irTaskId, usage } 落进
// video_jobs.result_json——irTaskId 供超时任务人工打捞对账，usage 供 token 计费对账。
// 零库迁移：result_json 本就是 TEXT JSON。builtin 任务也落 pipeline（irTaskId/usage 为 null），
// 队列面板角标才能对全部任务生效。恢复类路径（重启自愈）无 meta 时不写，不覆盖既有值。
function mergeJobResultJson(jobId, patch) {
  if (!jobId || !patch || typeof patch !== 'object') return
  try {
    const row = queryOne('SELECT result_json FROM video_jobs WHERE id = ?', [jobId])
    if (!row) return
    let prev = {}
    try { prev = JSON.parse(row.result_json || '{}') || {} } catch { prev = {} }
    execute('UPDATE video_jobs SET result_json = ? WHERE id = ?',
      [JSON.stringify({ ...prev, ...patch }), jobId])
  } catch (e) {
    console.warn(`[/generate/video-v4] result_json 合并回写失败（不影响成片）: job ${jobId}: ${e.message}`)
  }
}

function writeJobPipelineMeta(jobId, { pipeline, irTaskId, usage } = {}) {
  if (!jobId || !pipeline) return
  mergeJobResultJson(jobId, { pipeline: String(pipeline), irTaskId: irTaskId ?? null, usage: usage ?? null })
}

// 当次出片提示词归档：编译成功即把最终提交英文稿与中文简报存进 video_jobs.result_json
// （零表结构迁移，合并写不覆盖 pipeline/usage），供短片页看片弹窗只读回看历史当次稿。
function writeJobPromptArchive(jobId, { prompt, briefZh } = {}) {
  const text = String(prompt || '').trim()
  if (!jobId || !text) return
  mergeJobResultJson(jobId, { prompt: String(prompt), briefZh: String(briefZh || '') })
}

// 提交前校验（轻量、纯库内查询）：分镜容器契约 + 重试保护 + 参考图预检。
// 任何一项不过都快速 4xx 失败，不建任务单不排队。
// （2026-11-22 中英双轨退役：原「英文版就绪 422 门」随英文列体系删除——英文在编译期现场翻译，
//  翻译失败直接报错可重试，不再有预存英文的 stale 概念。）
// 与短片页卡片、任务队列面板一致的对外称呼：页面上的「分镜」= 内部一个 segment（一次生成单元），
// 编号为「场号-段内序号」（如 分镜 1-2）；镜头本身用 shot_number（如 镜 1-3），不再混用「段 N」。
function segmentUnitLabel(segment, shots = [], segmentId = segment?.id) {
  if (!segment) return ''
  const segNo = segment.segment_number
  const sceneNo = segment.scene_number ?? shots[0]?.scene_number
  const code = segNo != null && sceneNo != null ? `${sceneNo}-${segNo}` : String(segNo ?? segmentId ?? '?')
  return `分镜 ${code}`
}

export function validateVideoSubmission(requestedShot, { forceRetry, segmentData = null, preview = false, confirmUnverified = false } = {}) {
  const segment = segmentData?.segment
  const unitShots = segmentData?.shots ?? [requestedShot]
  if (!unitShots.length) return { ok: false, status: 422, error: '分镜内没有镜头' }
  const shot = unitShots[0]
  const unitLabel = segment ? segmentUnitLabel(segment, unitShots) : `分镜 ${shot.shot_number || shot.id}`
  const cardShotNumbers = new Set(unitShots.filter(isLocalRenderShot).map((row) => String(row.shot_number)))
  const allCard = unitShots.every(isLocalRenderShot)
  const isCardDurationIssue = (code, shotNumber) =>
    (code === 'DURATION_INVALID' && cardShotNumbers.has(String(shotNumber)))
    || (allCard && code === 'SEGMENT_DURATION_INVALID')
  // 段按镜头总长提交，避免工作流静默拉长或截断越界时长（纯本地字卡段不受 AI 4s 下限限制）。
  if (segment) {
    const sum = unitShots.reduce((total, row) => total + (Number(row.duration) || 0), 0)
    const min = Math.max(1, Number(config.storyboard?.durationMin) || 4)
    const max = Math.max(min, Number(config.storyboard?.durationMax) || 15)
    if ((!allCard && sum < min - 0.001) || sum > max + 0.001) {
      return { ok: false, status: 422, segmentDurationInvalid: true,
        error: `${unitLabel} 总时长 ${sum}s 超出单次生成时长范围 ${min}-${max}s。请调整分镜内镜头时长，或拆分分镜、精简内容。` }
    }
  }
  // 误诊守门（2026-10-13，镜 1425/段 124 实锤）：episode_id 缺位时（段路径的 shots 行
  // 曾因裸查不带此列），下面契约查询会把它绑成 NULL → 恒查空 → 误报「分镜至少需要一个
  // 镜头」，把程序缺陷伪装成数据问题。loadSegment 已随行补 episode_id（同批治本），
  // 此守卫防复发：宁可显式报内部错误，也不放一个指错方向的契约错误出去。
  if (!shot.episode_id) {
    return { ok: false, status: 500, error: `内部错误：镜头 ${shot.shot_number || shot.id || '?'} 缺少 episode_id，无法完成出片前置校验（程序缺陷，非数据问题，请勿按数据问题处理）` }
  }
  const contractRows = query(
    `SELECT s.*, ss.scene_number, ss.title AS scene_title, ss.location_refs_json
     FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
     WHERE ss.episode_id = ? ORDER BY ss.scene_number, s.start_time, s.id`,
    [shot.episode_id]
  )
  // 已定稿/导入的分镜不得再经过生成期美学与连续性规则拦截；这里只确认
  // 数据容器可被 provider 读取。H3 的实际字段限制由 provider/API 返回。
  const contractScenes = new Map()
  for (const row of contractRows) {
    if (!contractScenes.has(row.scene_number)) contractScenes.set(row.scene_number, { sceneNumber: row.scene_number, title: row.scene_title, location_refs_json: row.location_refs_json || '', shots: [] })
    contractScenes.get(row.scene_number).shots.push(row)
  }
  // 出片门与 C 端可见性同一口径（2026-12-18 规则治理批次 A）：扫描端点 / 一键修复 /
  // 质量快照对契约错误统一按 isUserActionable 过滤（R 系启发式 + INTERNAL_ONLY 不进
  // 用户列表、不计红条），此前只有出片门读未过滤的全量错误——页面显示无问题，点出片
  // 却被一条用户看不见、也无入口修复的内部规则拦成 422。现按同一口径：只有用户可见、
  // 可自助的错误才硬阻断；被放行的内部项不丢弃，转成警告随预检返回（见 internalNotices）。
  const internalNotices = []
  const contractValidation = validateStoryboardImport({ scenes: [...contractScenes.values()] }, {
    script: queryOne('SELECT script_content FROM episodes WHERE id = ?', [shot.episode_id])?.script_content || '',
    characters: query('SELECT name FROM characters WHERE episode_id = ?', [shot.episode_id]),
    scenes: query('SELECT title, scene_number AS sceneNumber FROM scenes WHERE episode_id = ?', [shot.episode_id]),
    props: query('SELECT name FROM props WHERE episode_id = ?', [shot.episode_id]),
    // 场景空间分组（场景名 → scene_analysis.spatial_group）：跨空间挂载判据的事实源，
    // 必须与 QC 路径（episodes.js / storyboardScan.js）同源——不接的话出片与 QC 对同一件
    // 事有两套判据，将来会出现「能出片但过不了 QC」或反之、且极难查的分裂。
    // 纯 SELECT：不调 ensureSceneAnalysis（async + 可能触发 LLM + 写库）。
    sceneGroups: loadSceneSpatialGroups(shot.episode_id),
  })
  const userContractErrors = (contractValidation.errors || []).filter((e) => isUserActionable(e) && !isCardDurationIssue(e?.code, e?.shotNumber))
  for (const issue of (contractValidation.errors || []).filter((e) => !isUserActionable(e))) {
    const row = issue.shotNumber ? contractRows.find((r) => String(r.shot_number) === String(issue.shotNumber)) : null
    internalNotices.push({ shotId: issue.shotId ?? row?.id ?? null, shotNumber: issue.shotNumber || '', code: issue.code, message: issue.message })
  }
  if (userContractErrors.length) {
    const first = userContractErrors[0]
    const failedRow = first?.shotNumber ? contractRows.find((row) => row.shot_number === first.shotNumber) : null
    return { ok: false, status: 422, shotId: first?.shotId ?? failedRow?.id, shotNumber: first?.shotNumber,
      error: `分镜未通过 MiniMax H3 Ref2VA 契约校验：${formatStoryboardValidationError({ ...contractValidation, errors: userContractErrors })}` }
  }

  // 出片前连续性硬门：结构通过不代表角色/场景前后一致。与扫描路径共用同一纯函数，
  // 但只拦截当前镜或当前段范围内的错误，避免别的镜头的历史问题误挡本次提交。
  const continuityValidation = validateContinuityGovernance(
    { scenes: [{ shots: contractRows }] },
    { continuity: loadContinuityContext(shot.episode_id) },
  )
  const continuityScope = new Set(unitShots.map((row) => String(row.id)))
  const inScope = (issue) => issue.shotId != null ? continuityScope.has(String(issue.shotId))
    : unitShots.some((row) => String(row.shot_number) === String(issue.shotNumber))
  const scopedContinuityErrors = (continuityValidation.errors || []).filter(inScope)
  const scopedContinuityWarnings = (continuityValidation.warnings || []).filter(inScope)
  if (scopedContinuityErrors.length) {
    return {
      ok: false,
      status: 422,
      error: `${unitLabel} 存在出片前一致性硬错误：${scopedContinuityErrors.map((issue) => issue.message).join('；')}`,
      shotId: scopedContinuityErrors[0].shotId,
      shotNumber: scopedContinuityErrors[0].shotNumber,
      continuityIssues: scopedContinuityErrors,
    }
  }

  // 出片前契约错误硬门（2026-11-11，段 493 实证）：扫描链路落库的
  // shots.contract_issues_json.errors（表演层 GOAL_REACTION_NOT_ACTED 等）此前只进
  // 前端红条，本门从不读它——带 error 的分镜照样出片，qc_status 与契约两套体系
  // 完全解耦。这里按当前提交范围（单镜=本镜 / 段=段内各镜）
  // 把已落库 error 拦在出片之前；warning 不拦。errors 由扫描器在编辑/重生成/
  // 回退后自动复检刷新（applyContractScan），读库即读最新判定。
  // 同样按 isUserActionable 过滤（与上方结构门及扫描页同口径）：内部规则不阻断，转为警告。
  const contractScopeIds = unitShots.map((row) => row.id)
  const seenStoredMessages = new Set()
  const contractErrorMessages = []
  const contractIssues = []
  if (contractScopeIds.length) {
    const issueRows = query(
      `SELECT id, shot_number, contract_issues_json FROM shots WHERE id IN (${contractScopeIds.map(() => '?').join(',')}) ORDER BY start_time, id`,
      contractScopeIds
    )
    for (const row of issueRows) {
      let parsed = null
      try { parsed = JSON.parse(row.contract_issues_json || 'null') } catch { parsed = null }
      const errs = Array.isArray(parsed?.errors) ? parsed.errors : []
      for (const issue of errs) {
        const message = (issue && issue.message) || JSON.stringify(issue)
        if (!isUserActionable(issue) || isCardDurationIssue(issue?.code, row.shot_number)) {
          if (!isUserActionable(issue)) internalNotices.push({ shotId: row.id, shotNumber: row.shot_number || String(row.id), code: issue?.code || '', message })
          continue
        }
        // 同一镜完全相同的已落库报错只列一次（多层校验同码重复落库时 422 文案不再重复堆叠）；
        // 阻断判定仍由 contractErrorMessages.length 决定，集合非空即拦，行为不变。
        const seenKey = `${row.id}:${issue?.code || ''}:${message}`
        if (seenStoredMessages.has(seenKey)) continue
        seenStoredMessages.add(seenKey)
        contractErrorMessages.push(`镜 ${row.shot_number || row.id}：${message}`)
        contractIssues.push({ shotId: row.id, shotNumber: row.shot_number || String(row.id), code: issue?.code || '', message })
      }
    }
  }
  if (contractErrorMessages.length) {
    return {
      ok: false,
      status: 422,
      error: `${unitLabel} 出片前契约机检未通过：${contractErrorMessages.join('；')}。请到分镜页按提示修复后重新出片（重出不会修复分镜本身的问题）`,
      shotId: contractIssues[0].shotId,
      shotNumber: contractIssues[0].shotNumber,
      contractIssues,
    }
  }

  // 出片主体契约硬门（2026-12-29）：动作主体必须在计划期声明主体类型；旧孤儿主体
  // （不在 characters 中的群演、下摆/衣物等）在这里被拦下，要求回分镜重新规划。
  const subjectGateErrors = []
  for (const row of unitShots) {
    if (isLocalRenderShot(row)) continue
    // 不预过滤 subject 为空的 intent：有 action 但缺 subject/subjectKind 同样违反主体契约
    // （ACTION_SUBJECT_REQUIRED / KIND_REQUIRED），由 validateActionIntent 内部统一判空。
    const subjectIssues = validateActionIntent(row, [], { checkCamera: false, checkSpatial: false, requireSubjectKind: true })
      .filter((issue) => String(issue?.code || '').startsWith('ACTION_SUBJECT_'))
    for (const issue of subjectIssues) subjectGateErrors.push(`镜 ${row.shot_number || row.id}：${issue.message}`)
  }
  if (subjectGateErrors.length) {
    return { ok: false, status: 422, error: `${unitLabel} 动作主体契约未通过：${subjectGateErrors.join('；')}` }
  }

  // 出片字段显式预检：容器结构通过不代表 provider 可读内容齐全；缺任一字段都直接 422，
  // 不带病进入 compileShot/任务队列。
  const requiredShotFields = [
    ['description', '画面描述'],
    ['final_frame', '结尾帧'],
    ['world_state_out', '出镜状态'],
    ['script_span', '剧本锚'],
    ['camera_angle', '机位'],
  ]
  for (const row of unitShots) {
    const missingShotFields = requiredShotFields.filter(([field]) => !String(row[field] ?? '').trim()).map(([, label]) => label)
    if (missingShotFields.length) {
      return { ok: false, status: 422, shotId: row.id, shotNumber: row.shot_number,
        error: `镜 ${row.shot_number} 缺少出片必需字段：${missingShotFields.join('、')}。请回分镜页补齐或重新生成本镜后再出片` }
    }
  }

  try {
    assertScriptConfirmed(shot.episode_id)
    assertNotStale(shot.episode_id, 'storyboard')
  } catch (err) {
    return { ok: false, status: err.status || 400, error: err.message }
  }

  const ctx = loadStyleAndAssetRows(shot.episode_id)
  const semanticContext = loadStoryboardReviewContext(shot.episode_id)
  // 2026-12-27 出片语义门解耦：仅 clear-conflict 硬拦；uncertain/stale/未核对 需用户二次确认放行。
  const liveUnitShots = unitShots.filter((row) => !isLocalRenderShot(row))
  const semanticGate = liveUnitShots.length
    ? evaluateVideoSemanticGate(
      liveUnitShots,
      (row) => semanticStateForStoredShot(row, semanticContext),
      { unitLabel, preview, confirmUnverified }
    )
    : { ok: true, semanticWarnings: [] }
  const semanticWarnings = semanticGate.semanticWarnings || []
  if (!semanticGate.ok) {
    return {
      ok: false, status: 422, needSemanticReview: true,
      ...(semanticGate.needSemanticConfirm ? { needSemanticConfirm: true, semanticWarnings } : {}),
      shotId: semanticGate.shotId, shotNumber: semanticGate.shotNumber,
      error: semanticGate.error,
    }
  }
  const referenceImageMissing = new Map()
  const nameEnMissing = new Map()
  for (const row of unitShots) {
    if (isLocalRenderShot(row)) continue
    const refCheck = validateShotReferences(row, ctx)
    if (!refCheck.ok) return { ...refCheck, shotId: row.id, shotNumber: row.shot_number }
    for (const item of refCheck.referenceImageMissing) referenceImageMissing.set(`${item.kind}:${item.label}`, item)
    for (const label of refCheck.nameEnMissing || []) nameEnMissing.set(label, label)
  }

  // 段的返工历史独立于每个镜头；只有所有硬门通过后才提示是否强制重出。
  const retryIssue = forceRetry ? null : videoRetryIssue(segment ?? shot, unitLabel)
  if (retryIssue) return retryIssue

  // 被放行的内部规则项只提示当前提交范围内的镜头，并并入既有的非阻断警告通道（预检接口按 level:'warn' 展示）。
  return { ok: true, referenceImageMissing: [...referenceImageMissing.values()],
    nameEnMissing: [...nameEnMissing.keys()],
    semanticWarnings,
    continuityWarnings: [...scopedContinuityWarnings, ...internalNotices.filter(inScope)] }
}

function videoRetryIssue(row, label) {
  const priorRetries = Number(row.retry_count) || 0
  if (priorRetries < 2 || !String(row.retry_feedback || '').trim()) return null
  return { ok: false, status: 409, retryGate: true,
    error: `${label} 已连续返工 ${priorRetries} 轮且仍有失败反馈。建议先看片并调整分镜内容；确认要用同样的数据再出一次，请选择「强制重出」。` }
}

function validateShotReferences(shot, ctx) {
  const collector = createRefCollector({ episodeId: shot.episode_id, ctx, scopeLabel: '镜', reportAlerts: false })
  collector.collectShot(shot, shot.id)
  // 资产存在但没图 = 允许文字出片；资产名解析不到 = 仍阻断（那是数据断链，不是「没生图」）。
  const missingAssets = collector.missing.filter((item) => item.reason === 'asset')
  const referenceImageMissing = collector.missing.filter((item) => item.reason === 'image')
  if (missingAssets.length) {
    const labels = missingAssets.map((item) => `${item.kind}:${item.label}`).join('、')
    return { ok: false, status: 422, error: `镜 ${shot.shot_number} 引用的资产在资产表中不存在，无法判定文字外观：${labels}。请在设定页核对资产名，或改引现有资产` }
  }
  // 角色英文外观就绪（2026-10-04）：原先这里靠出片执行器里的 ensureShotRefsEnglish
  // 现场调 LLM 翻译兜底——那等于出片时偷偷改角色库并扣 token，且批量出片按镜重复。
  // 摘掉兜底后必须在此拦住，否则缺英文会以空 <Subject N> 声明进 prompt 静默出片。
  const noEnAppearance = collector.refs
    .filter((r) => r.kind === 'character' && !String(r.descEn || '').trim())
    .map((r) => r.label)
  if (noEnAppearance.length) {
    return { ok: false, status: 422, error: `镜 ${shot.shot_number} 的角色英文外观缺失，出片已阻断：${noEnAppearance.join('、')}。出片只消费定稿数据、不再自动翻译，请到设定页对这些角色重新生成英文外观后重试` }
  }
  // 场景/道具英文描述缺失同样会让 subject_definitions 出现空壳；有中文描述但英文为空
  // 是“翻译链没跑完”的确定断点，不再静默放行。纯无描述资产不拦。
  const noEnSubjectKinds = { scene: '场景', prop: '道具' }
  const noEnSubjects = [...new Set(collector.refs
    .filter((r) => noEnSubjectKinds[r.kind]
      && String(r.desc || '').trim()
      && !String(r.descEn || '').trim())
    .map((r) => `${noEnSubjectKinds[r.kind]}「${r.label}」`))]
  if (noEnSubjects.length) {
    return { ok: false, status: 422, error: `镜 ${shot.shot_number} 的${noEnSubjects.join('、')}英文描述缺失，出片已阻断：出片只消费定稿数据、不再自动翻译。请到设定页重新保存对应资产以补齐英文后重试` }
  }
  // 主体英文名缺失（2026-12-30，与编译期 assetNameEnMissing 告警同口径）：不做 422 硬阻断
  // （compile 会安全退化为通用占位 reference N），但在预检阶段提前给出可行动提示。
  const nameEnMissing = [...new Set(collector.refs
    .filter((r) => ['character', 'scene', 'prop'].includes(r.kind) && !String(r.labelEn || '').trim())
    .map((r) => `${({ character: '角色', scene: '场景', prop: '道具' })[r.kind]}「${r.label}」`))]
  return { ok: true, referenceImageMissing, nameEnMissing }
}

function formatStoryboardValidationError(v) {
  return (v.errors || []).map((e) => e.message).join('；')
}

function localUploadUrlToAbs(u) {
  if (!/^\/uploads\//i.test(String(u || ''))) return ''
  return path.join(uploadsDir, uploadsRelative(u))
}

async function resolveTitleCardSize(episodeId, excludeSegmentId = 0, aspectRatio = '') {
  try {
    const rows = query(
      `SELECT g.video_url FROM segments g JOIN storyboard_scenes ss ON ss.id = g.storyboard_scene_id
       WHERE ss.episode_id = ? AND g.id != ? AND g.video_generated = 1 AND g.video_url LIKE '/uploads/%'
       ORDER BY g.id DESC LIMIT 5`,
      [episodeId, Number(excludeSegmentId) || 0]
    )
    for (const r of rows) {
      const abs = localUploadUrlToAbs(r.video_url)
      if (!abs || !fs.existsSync(abs)) continue
      const m = await probeVideoMedia(abs)
      if (m.w > 0 && m.h > 0) return { width: m.w - (m.w % 2), height: m.h - (m.h % 2) }
    }
  } catch { }
  const map = config.video?.titleCardSizeByRatio || { '9:16': [720, 1280] }
  const key = Object.keys(map).find((k) => String(aspectRatio || '').startsWith(k)) || '9:16'
  const [w, h] = map[key] || [720, 1280]
  return { width: w - (w % 2), height: h - (h % 2) }
}

function prevSegmentCarryInfo(segment, shots, episodeId) {
  const headShot = shots[0]
  const segStartSec = Number(headShot?.start_time ?? headShot?.startTime) || 0
  const prevSegRow = queryOne(
    `SELECT g.id, g.segment_number, ss.scene_number AS scene_no, g.video_url, g.video_generated,
            (SELECT MAX(t.end_time) FROM shots t WHERE t.segment_id = g.id) AS seg_end
       FROM segments g JOIN storyboard_scenes ss ON g.storyboard_scene_id = ss.id
      WHERE ss.episode_id = ? AND g.id != ? AND seg_end IS NOT NULL AND seg_end <= ?
      ORDER BY seg_end DESC, g.id DESC LIMIT 1`,
    [episodeId, segment.id, segStartSec]
  ) || null
  const prevEndsWithCard = prevSegRow
    ? segmentEndsWithTitleCard(query('SELECT * FROM shots WHERE segment_id = ? ORDER BY start_time, id', [prevSegRow.id]))
    : false
  const prevTailReady = Boolean(prevSegRow && prevSegRow.video_generated === 1
    && String(prevSegRow.video_url || '').trim() !== ''
    && fs.existsSync(continuityTailImagePath(prevSegRow.id)))
  return { prevSegRow, prevEndsWithCard, prevTailReady }
}

// ── V4 执行器：校验 → 编译（compileShot.js 唯一编译器）→ 提交 → 回写 ──
// 2026-10-07 批3 拆解：原 ~520 行单体执行器的编译段（参考收集/锚决策/预算摘除/
// 快照/增强）整体迁入 ai/compileShot.js，本函数只保留四段式骨架。
// 段内切（2026-10-13，任务#4）：job.segment_id 非空走段路径（编译/提交/回写均以段为单位，
// duration=段总时长、一次生成含全部段内切点）；否则走原镜路径（在途旧任务兼容）。
async function executeVideoV4Job(job, { updateProgress }) {
  if (job.segment_id) return executeSegmentV4Job(job, { updateProgress })
  const shotId = job.shot_id
  const shot = loadShot(shotId)
  if (!shot) return { success: false, error: '镜头不存在' }
  const params = JSON.parse(job.params_json || '{}')
  const { forceRetry } = params
  // 引擎跟随任务落库（video_jobs.engine），执行时按任务自己的引擎出片——
  // 用户切换引擎不会把在途任务的链路串掉。
  const engine = job.engine || resolveDefaultEngine()
  const cancelToken = jobCancelToken(job.id)

  const check = validateVideoSubmission(shot, { forceRetry, confirmUnverified: params.confirmUnverified === true })
  if (!check.ok) return { ...check, success: false }

  try {
    if (isPureTitleCardShot(shot)) {
      updateProgress({ phase: '本地字卡渲染中...' })
      resolveTitleCardFontFile()
      const { width, height } = await resolveTitleCardSize(shot.episode_id, 0, params.aspectRatio)
      const rel = shotVideoRelName(shotId, 'titlecard')
      await renderTitleCardMp4({ text: extractTitleCardText(shot), outPath: path.join(uploadsDir, rel), width, height, frames: Math.max(1, Math.round(shot.duration * TITLE_CARD_FPS)) })
      if (cancelToken.cancelled) return { success: false, cancelled: true, error: '任务已取消', phase: '已取消' }
      const final = await finalizeV4Video({
        shot, shotId, episodeId: shot.episode_id, cloudUrl: uploadsUrl(rel), jobId: job.id,
        tailAnchorUrl: '', rawFeedback: '', videoRefs: [], pipeline: params.pipeline || 'builtin', localTitleCard: true,
      })
      return { success: final.success, url: final.url, warning: final.warning, error: final.error }
    }
    if (isLocalStillShot(shot)) {
      updateProgress({ phase: '本地静帧渲染中...' })
      const stillUrl = String(shot.frame_url || shot.keyframe_url || '').trim()
      const imageAbs = localUploadUrlToAbs(stillUrl)
      if (!imageAbs || !fs.existsSync(imageAbs)) {
        return { success: false, error: '本地静帧镜头缺少可读取的静帧图：请先在镜头生成或填写首帧图' }
      }
      const { width, height } = await resolveTitleCardSize(shot.episode_id, 0, params.aspectRatio)
      const rel = shotVideoRelName(shotId, 'stillcard')
      await renderStillClip({ imageAbs, outPath: path.join(uploadsDir, rel), width, height, frames: Math.max(1, Math.round(shot.duration * TITLE_CARD_FPS)) })
      if (cancelToken.cancelled) return { success: false, cancelled: true, error: '任务已取消', phase: '已取消' }
      const final = await finalizeV4Video({
        shot, shotId, episodeId: shot.episode_id, cloudUrl: uploadsUrl(rel), jobId: job.id,
        tailAnchorUrl: '', rawFeedback: '', videoRefs: [], pipeline: params.pipeline || 'builtin', localTitleCard: true,
      })
      return { success: final.success, url: final.url, warning: final.warning, error: final.error }
    }
    const compiled = await compileShotCard({ shot, shotId, params, updateProgress, engine })
    writeJobPromptArchive(job.id, { prompt: compiled.effectivePrompt, briefZh: compiled.briefZh || '' })
    // 投喂前门禁（2026-10-23）：与段路径同口径，对编译好的英文稿跑一遍机检，只报不拦。
    runFeedGate({ prompt: compiled.effectivePrompt, episodeId: shot.episode_id, shotId, shotNumber: shot.shot_number, unitLabel: `镜 ${shot.shot_number || shotId}` })
    if (cancelToken.cancelled) return { success: false, cancelled: true, error: '任务已取消', phase: '已取消' }
    updateProgress({ phase: '上传素材并提交云端...' })
    // refImageSize 支持 A/B 覆盖（2026-11-04）：params.refImageSize 可按任务覆盖全局默认。
    // 用法：同一镜出两次——一次默认（match），一次传 refImageSize='max'——对比角色一致性后决定常开哪个。
    const result = await generateShotVideoV4({ shotId: String(shotId), engine, prompt: compiled.effectivePrompt, refs: compiled.refs, audioRefs: compiled.audioList, aspectRatio: compiled.normalizedAspectRatio, megapixels: compiled.normalizedMegapixels, duration: compiled.normalizedDuration, refImageSize: params.refImageSize || config.video?.refImageSize || 'match',
      combatLoraStrength: compiled.isCombat ? String(config.video?.combatLoraStrength ?? '0.5') : '0',
      // 是否武戏：与上面 combatLoraStrength 同一判定口径，但语义更干净（布尔，不带 V5 的
      // LoRA 强度含义），供引擎包按镜型分档——例如双采按文戏/武戏给不同运动强度。
      // 段路径的 isCombat 是「段内任一镜是武戏」（resolveSegmentCombat.anyCombat），
      // 因为一段出一整条片，只要有打斗就该按武戏档跑。
      isCombat: compiled.isCombat === true, seed: compiled.seed != null ? compiled.seed : undefined, ...compiled.sampling, continuationVideoSrc: compiled.continuationVideoSrc || undefined },
      // usageContext.episodeId：v4Video 的 slot-audit 审计与 ai_calls 落库
      // 都靠它按集归档——此前两处调用都没传，slot-audit 记录 episode_id 为空，台账按集查不到。
      { cancelToken, usageContext: { episodeId: shot.episode_id }, onProgress: (phase, info) => {
      updateProgress({ phase })
      if (info?.taskId) updateProgress({ providerTaskId: String(info.taskId) })
      console.log(`[/generate/video-v4] shot ${shotId} ${phase}${info?.message ? ': ' + info.message : ''}`)
    },
      onTaskId: (taskId) => updateProgress({ providerTaskId: String(taskId) }) })

    if (!result.success || !result.videoUrl) {
      // L19：透传 timeout / queryFailure 标志——队列层凭它们把超时与连续查询失败任务转打捞（24h 内可捞回），见 videoJobRunner
      return { success: false, error: result.error || '出片失败', taskId: result.taskId, timeout: result.timeout, queryFailure: result.queryFailure, cancelled: result.cancelled, phase: result.cancelled ? '已取消' : '云端出片失败' }
    }

    const final = await finalizeV4Video({
      shot, shotId, episodeId: shot.episode_id,
      cloudUrl: result.videoUrl, taskId: result.taskId, jobId: job.id,
      promptDegrades: compiled.promptDegrades, tailAnchorUrl: compiled.tailAnchorUrl, rawFeedback: compiled.rawFeedback, warning: result.warning || '',
      // L3②：把本次实际送模的参考资产轻量快照（名字/URL/英文字段）随成片落库，
      // 分镜接口据此比对当前资产得出"资产已变更"角标。
      videoRefs: compiled.refs,
      // 管线追溯（设计定稿 v2 §5.4）：result_json 回写 { pipeline, irTaskId, usage }
      pipeline: compiled.pipeline || params.pipeline || 'builtin',
      irTaskId: compiled.irTaskId ?? null,
      usage: compiled.usage ?? null,
    })
    return { success: final.success, url: final.url, taskId: result.taskId, warning: final.warning, error: final.error }
  } catch (err) {
    console.error('[/generate/video-v4] error', { shotId, error: err.message })
    return { success: false, error: err.message }
  }
}

// ── 段路径执行器（任务#4）：compileSegmentCard → 一次生成（duration=Σ镜）→ finalizeV4Segment ──
export async function executeSegmentV4Job(job, { updateProgress, compileSegment = compileSegmentCard, generateVideo = generateShotVideoV4, renderCard = renderTitleCardMp4, renderStill = renderStillClip, concatRuns = concatRunsToMp4 } = {}) {
  const segmentId = job.segment_id
  const loaded = loadSegment(segmentId)
  if (!loaded) return { success: false, error: '分镜不存在' }
  const { segment, shots } = loaded
  const params = JSON.parse(job.params_json || '{}')
  // 引擎跟随任务落库（与镜路径同口径）
  const engine = job.engine || resolveDefaultEngine()
  const cancelToken = jobCancelToken(job.id)

  const titleCardRuns = splitTitleCardRuns(shots)
  if (titleCardRuns.some((r) => r.type === 'card' || r.type === 'still')) {
    return executeTitleCardSegmentJob({ job, segment, shots, runs: titleCardRuns, params, engine, cancelToken, updateProgress, deps: { compileSegment, generateVideo, renderCard, renderStill, concatRuns } })
  }

  // 入队后数据仍可能变化，执行前复用同一套生成单元校验。
  const check = validateVideoSubmission(shots[0], { forceRetry: params.forceRetry, segmentData: loaded, confirmUnverified: params.confirmUnverified === true })
  if (!check.ok) return { ...check, success: false }

  // 声明「承接」的跨段接力前置门（2026-12-27）：在 LLM 编译与云端提交之前校验紧邻上一段成片与尾帧已就绪。
  // 未就绪直接失败返回（零 LLM 翻译费、零云端视频生成扣费、不挂起不占并发槽），不静默降级为无锚扣费出片，
  // 也不跨缺段抓更早段尾帧。批量并发时紧邻承接段须先出前段再出本段（避免靠尾帧锚的镜段在未就绪时裸奔）。
  const prevCarry = prevSegmentCarryInfo(segment, shots, segment.episode_id)
  const prevHasCardTail = prevCarry.prevEndsWithCard
  const headShotForCarry = shots[0]
  const carryTrIn = headShotForCarry?.transition_in ?? headShotForCarry?.transitionIn ?? ''
  if (!prevHasCardTail && headShotForCarry && !isHardCutTransition(carryTrIn) && shouldCarryContinuityToNextShot(headShotForCarry)) {
    const segStartSec = Number(headShotForCarry.start_time ?? headShotForCarry.startTime) || 0
    const prevSegRow = queryOne(
      `SELECT g.id, g.segment_number, ss.scene_number AS scene_no, g.video_url, g.video_generated,
              (SELECT MAX(t.end_time) FROM shots t WHERE t.segment_id = g.id) AS seg_end
         FROM segments g JOIN storyboard_scenes ss ON g.storyboard_scene_id = ss.id
        WHERE ss.episode_id = ? AND g.id != ? AND seg_end IS NOT NULL AND seg_end <= ?
        ORDER BY seg_end DESC, g.id DESC LIMIT 1`,
      [segment.episode_id, segmentId, segStartSec],
    )
    const prevTailReady = prevSegRow && prevSegRow.video_generated === 1
      && String(prevSegRow.video_url || '').trim() !== ''
      && fs.existsSync(continuityTailImagePath(prevSegRow.id))
    if (!prevTailReady) {
      const prevDesc = prevSegRow ? `紧邻的前一个分镜（编号 ${prevSegRow.scene_no}-${prevSegRow.segment_number}）` : '时间轴上方的前置分镜（上方存在缺失分镜）'
      return {
        success: false,
        phase: '承接前置检查未通过',
        error: `${segmentUnitLabel(segment, shots)} 首镜声明了「承接」，但${prevDesc}尚未出片或尾帧未就绪。平台已在扣费前拦截无锚出片：请先生成前一个分镜的视频，待成片落地后再重出本分镜（不会跨缺失分镜错配更早分镜的尾帧）。`,
      }
    }
  }

  try {
    const compiled = await compileSegmentCard({ segment, shots, params, updateProgress, engine, allowTailAnchor: !prevHasCardTail })
    writeJobPromptArchive(job.id, { prompt: compiled.effectivePrompt, briefZh: compiled.briefZh || '' })
    // 投喂前门禁（2026-10-23）：对编译好的英文稿跑一遍机检，全部 WARN、只报不拦。
    // 此前这一步完全空着——86 条护栏只在分镜中文态跑，而英文稿才是真正喂给模型的东西。
    runFeedGate({ prompt: compiled.effectivePrompt, episodeId: segment.episode_id, shotId: shots[0]?.id ?? null, shotNumber: shots[0]?.shot_number || '', unitLabel: segmentUnitLabel(segment, shots) })
    if (cancelToken.cancelled) return { success: false, cancelled: true, error: '任务已取消', phase: '已取消' }
    updateProgress({ phase: '上传素材并提交云端...' })
    const result = await generateShotVideoV4({
      shotId: `seg-${segmentId}`,
      engine,
      prompt: compiled.effectivePrompt,
      refs: compiled.refs,
      audioRefs: compiled.audioList,
      aspectRatio: compiled.normalizedAspectRatio,
      megapixels: compiled.normalizedMegapixels,
      duration: compiled.normalizedDuration,
      refImageSize: config.video?.refImageSize || 'match',
      // 打斗段路径（2026-10-14）：与镜路径同款显式传参——此前未传会吃 v4Video 的配置默认值
      // （0.5），等于给每个段都挂上打斗 LoRA；非打斗段必须显式传 0。
      combatLoraStrength: compiled.isCombat ? String(config.video?.combatLoraStrength ?? '0.5') : '0',
      // 同上：段路径的 isCombat = 「段内任一镜是武戏」（anyCombat）
      isCombat: compiled.isCombat === true,
      seed: params.seed != null ? params.seed : undefined,
    }, { cancelToken, usageContext: { episodeId: segment.episode_id }, onProgress: (phase, info) => {
      updateProgress({ phase })
      if (info?.taskId) updateProgress({ providerTaskId: String(info.taskId) })
      console.log(`[/generate/video-v4] segment ${segmentId} ${phase}${info?.message ? ': ' + info.message : ''}`)
    },
      onTaskId: (taskId) => updateProgress({ providerTaskId: String(taskId) }) })

    if (!result.success || !result.videoUrl) {
      // 与镜路径一致透传 queryFailure：runninghub 连续查询失败（queryFailure:true）必须能到 runJob 触发打捞
      return { success: false, error: result.error || '出片失败', taskId: result.taskId, timeout: result.timeout, queryFailure: result.queryFailure, cancelled: result.cancelled, phase: result.cancelled ? '已取消' : '云端出片失败' }
    }

    const final = await finalizeV4Segment({
      segment, shots, segmentId, episodeId: segment.episode_id,
      cloudUrl: result.videoUrl, taskId: result.taskId, jobId: job.id,
      promptDegrades: compiled.promptDegrades, tailAnchorUrl: compiled.tailAnchorUrl,
      rawFeedback: compiled.rawFeedback, warning: result.warning || '', videoRefs: compiled.refs,
      // 管线追溯（设计定稿 v2 §5.4）：result_json 回写 { pipeline, irTaskId, usage }
      pipeline: compiled.pipeline || params.pipeline || 'builtin',
      irTaskId: compiled.irTaskId ?? null,
      usage: compiled.usage ?? null,
    })
    return { success: final.success, url: final.url, taskId: result.taskId, warning: final.warning, error: final.error }
  } catch (err) {
    console.error('[/generate/video-v4] segment error', { segmentId, error: err.message })
    return { success: false, error: err.message }
  }
}

// 含纯字卡段的拆分渲染：连续字卡本地程序出黑底白字，连续实拍照原管线云端出，再按原帧数本地拼回该段。
// 不改分镜分段、segment_number 或 shots.segment_id；最终视频写回该段原有 video_url 位置，合成器照常读取。
async function executeTitleCardSegmentJob({ job, segment, shots, runs, params, engine, cancelToken, updateProgress, deps }) {
  const segmentId = segment.id
  const loaded = { segment, shots }
  const check = validateVideoSubmission(shots[0], { forceRetry: params.forceRetry, segmentData: loaded, confirmUnverified: params.confirmUnverified === true })
  if (!check.ok) return { ...check, success: false }

  if (runs.some((r) => r.type === 'card')) {
    try {
      resolveTitleCardFontFile()
    } catch (e) {
      return { success: false, error: e.message, phase: '字卡渲染环境检查失败' }
    }
  }

  const prevCarry = prevSegmentCarryInfo(segment, shots, segment.episode_id)
  const headShot = shots[0]
  const carryTrIn = headShot?.transition_in ?? headShot?.transitionIn ?? ''
  if (!prevCarry.prevEndsWithCard && headShot && !isHardCutTransition(carryTrIn) && shouldCarryContinuityToNextShot(headShot) && !prevCarry.prevTailReady) {
    return {
      success: false,
      phase: '承接前置检查未通过',
      error: `${segmentUnitLabel(segment, shots)} 首镜声明了「承接」，但紧邻的前一个分镜尚未出片或尾帧未就绪。平台已在扣费前拦截无锚出片，请先生成前一个分镜。`,
    }
  }

  const items = flattenTitleCardItems(runs)
  const renderStill = deps.renderStill || renderStillClip
  const pureLocal = items.every((it) => it.type !== 'live')
  const roundMs = (n) => Math.round(Number(n || 0) * 1000) / 1000
  // 本地字卡/静帧按各自计划时长精确取帧（不再被 live 取整差额按比例缩放）；
  // 实拍子串先把每个实拍镜向上对齐到整数秒、子串总时长补足云端最短整数秒，
  // 使「计划总时长 = 提交云端时长」，云端返回后按实际帧数整段保留（concatRuns 不裁任何一帧实拍）。
  const localItemFrames = items.map((it) => (it.type === 'live' ? 0 : Math.max(1, Math.round(it.duration * TITLE_CARD_FPS))))
  let alignedLiveByItem = []

  const liveTimeline = []
  const liveDeclaredCuts = []
  const audioMappedShots = []
  const itemSpans = []
  let concatCursorFrames = 0
  const recordItemSpan = (i, type, frames) => {
    const startFrame = concatCursorFrames
    concatCursorFrames += frames
    const span = { index: i, type, startFrame, frames, startSec: roundMs(startFrame / TITLE_CARD_FPS), endSec: roundMs(concatCursorFrames / TITLE_CARD_FPS) }
    itemSpans.push(span)
    return span
  }
  // 把某镜映射到拼接后成片的真实秒区间（段内相对秒，0 起），供音频/尾部硬切 QC 按真实位置检测；
  // 首镜 start_time=0 使 QC 内 min(start_time) 的段首偏移恒为 0。
  const pushAudioMappedShot = (s, t0, t1) => {
    const origStart = Number(s.start_time ?? s.startTime) || 0
    const dlg = parseDialogue(s.dialogue).map((d) => ({
      ...d,
      ...(Number.isFinite(Number(d.startTime)) ? { startTime: roundMs(t0 + (Number(d.startTime) - origStart)) } : {}),
      ...(Number.isFinite(Number(d.endTime)) ? { endTime: roundMs(t0 + (Number(d.endTime) - origStart)) } : {}),
    }))
    audioMappedShots.push({
      ...s,
      start_time: t0,
      end_time: t1,
      non_diegetic_music: s.non_diegetic_music || segment.non_diegetic_music || '',
      dialogue: dlg.length ? JSON.stringify(dlg) : '[]',
    })
  }

  const { width, height } = await resolveTitleCardSize(segment.episode_id, segment.id, params.aspectRatio)
  cleanupStaleUploadTempDirs()
  const tmpDir = fs.mkdtempSync(path.join(uploadsDir, '.titlecard_tmp_'))
  const ownedLiveAbsPaths = []
  const concatItems = []
  const promptParts = []
  const briefParts = []
  const mergedRefs = new Map()
  const mergedPromptDegrades = []
  const runRecords = []
  let firstLiveTailAnchorUrl = ''
  let lastTaskId = null
  let lastIrTaskId = null
  let lastUsage = null

  const cancelledResult = () => ({ success: false, cancelled: true, error: '任务已取消', phase: '已取消' })

  try {
    alignedLiveByItem = items.map((it) => (it.type === 'live'
      ? alignLiveRunShots(it.shots, {
          minDuration: config.video?.shotDurationMin ?? 4,
          maxDuration: config.video?.shotDurationMax ?? 15,
          tailSilenceMinSec: config.storyboard?.dialogueTailSilenceMinSec ?? 0.4,
        })
      : null))
    for (let i = 0; i < items.length; i++) {
      if (cancelToken.cancelled) return cancelledResult()
      const it = items[i]
      const phasePrefix = `片段 ${i + 1}/${items.length}`
      const scopedProgress = (info) => {
        if (typeof info === 'string') updateProgress({ phase: `${phasePrefix}｜${info}` })
        else if (info && typeof info === 'object') {
          updateProgress({ ...info, ...(info.phase ? { phase: `${phasePrefix}｜${info.phase}` } : {}) })
        }
      }

      if (it.type === 'card') {
        scopedProgress({ phase: '本地字卡渲染中...' })
        const cardAbs = path.join(tmpDir, `card-${i}.mp4`)
        const frames = localItemFrames[i]
        await deps.renderCard({ text: it.text, outPath: cardAbs, width, height, frames })
        concatItems.push({ absPath: cardAbs, hasAudio: true, frames })
        const span = recordItemSpan(i, 'card', frames)
        it.shots.forEach((s, j) => {
          const t0 = roundMs(span.startSec + (j * it.duration) / Math.max(1, it.shots.length))
          const t1 = j === it.shots.length - 1 ? span.endSec : roundMs(span.startSec + ((j + 1) * it.duration) / Math.max(1, it.shots.length))
          pushAudioMappedShot(s, t0, t1)
        })
        runRecords.push({ type: 'card', shotIds: it.shots.map((s) => s.id), duration: it.duration, frames })
        continue
      }

      if (it.type === 'still') {
        scopedProgress({ phase: '本地静帧渲染中...' })
        const stillAbs = localUploadUrlToAbs(it.stillUrl)
        if (!stillAbs || !fs.existsSync(stillAbs)) {
          return { success: false, error: `镜 ${it.shots[0]?.shot_number || ''} 的本地静帧图不存在或不可读：${it.stillUrl || '（空）'}`, phase: '本地静帧缺失' }
        }
        const stillAbsOut = path.join(tmpDir, `still-${i}.mp4`)
        const frames = localItemFrames[i]
        await renderStill({ imageAbs: stillAbs, outPath: stillAbsOut, width, height, frames })
        concatItems.push({ absPath: stillAbsOut, hasAudio: true, frames })
        const span = recordItemSpan(i, 'still', frames)
        it.shots.forEach((s) => pushAudioMappedShot(s, span.startSec, span.endSec))
        runRecords.push({ type: 'still', shotIds: it.shots.map((s) => s.id), duration: it.duration, frames, source: it.stillUrl })
        continue
      }

      const alignedRun = alignedLiveByItem[i]
      const runShots = alignedRun.shots
      const isSubRun = i > 0 || items[0]?.type !== 'live'
      const runSegCopy = {
        ...segment,
        duration: alignedRun.duration,
        // 保留空间坐标系与调度信息、段级声景与配乐：非段首子串只把整段【人物初始位】替换为本子串承接声明。
        blocking_plan: isSubRun ? subRunBlockingPlan(segment.blocking_plan) : segment.blocking_plan,
        overall_soundscape: segment.overall_soundscape || '',
        non_diegetic_music: segment.non_diegetic_music || '',
        retry_feedback: '',
        // 实拍子串口径：整数秒对齐后计划总时长 = 云端提交时长，拼接不再裁尾。
        clipIsSubRun: isSubRun,
        clipWillBeTrimmed: false,
      }
      const allowAnchor = i === 0 && !prevCarry.prevEndsWithCard
      const compiled = await deps.compileSegment({
        segment: runSegCopy, shots: runShots, params, updateProgress: scopedProgress, engine, allowTailAnchor: allowAnchor,
      })
      if (cancelToken.cancelled) return cancelledResult()

      promptParts.push(String(compiled.effectivePrompt || ''))
      briefParts.push(String(compiled.briefZh || ''))
      writeJobPromptArchive(job.id, { prompt: promptParts.filter(Boolean).join('\n\n'), briefZh: briefParts.filter(Boolean).join('\n\n') })
      try {
        runFeedGate({ prompt: compiled.effectivePrompt, episodeId: segment.episode_id, shotId: it.shots[0]?.id ?? null, shotNumber: it.shots.map((s) => s.shot_number).join('、'), unitLabel: `${segmentUnitLabel(segment, shots)}（片段 ${i + 1}）` })
      } catch { }

      let itemTaskId = null
      updateProgress({ phase: `${phasePrefix}｜上传素材并提交云端...` })
      const result = await deps.generateVideo({
        shotId: `seg-${segmentId}-r${i}`,
        engine,
        prompt: compiled.effectivePrompt,
        refs: compiled.refs,
        audioRefs: compiled.audioList,
        aspectRatio: compiled.normalizedAspectRatio,
        megapixels: compiled.normalizedMegapixels,
        duration: compiled.normalizedDuration,
        refImageSize: config.video?.refImageSize || 'match',
        combatLoraStrength: compiled.isCombat ? String(config.video?.combatLoraStrength ?? '0.5') : '0',
        isCombat: compiled.isCombat === true,
        seed: params.seed != null ? params.seed : undefined,
      }, {
        cancelToken,
        usageContext: { episodeId: segment.episode_id },
        onProgress: (phase, info) => {
          scopedProgress({ phase })
          if (info?.taskId) { itemTaskId = String(info.taskId); updateProgress({ providerTaskId: itemTaskId }) }
        },
        onTaskId: (taskId) => { itemTaskId = String(taskId); updateProgress({ providerTaskId: itemTaskId }) },
      })

      if (!result?.success || !result?.videoUrl) {
        // 不返回 timeout/queryFailure：单个子串任务不能进整段打捞队列（videoJobRunner 与 salvageWorker 另有双保险）。
        return { success: false, error: result?.error || '出片失败', phase: '云端出片失败' }
      }
      if (cancelToken.cancelled) return cancelledResult()

      let liveAbs = localUploadUrlToAbs(result.videoUrl)
      if (!liveAbs || !fs.existsSync(liveAbs)) {
        liveAbs = path.join(tmpDir, `live-${i}.mp4`)
        let downloaded = false
        for (let attempt = 1; attempt <= 3 && !downloaded; attempt++) {
          try {
            const buf = await insecureDownload(result.videoUrl)
            if (!isPlausibleMp4(buf)) throw new Error(`下载内容不是有效 mp4（${buf ? buf.length : 0} 字节）`)
            fs.writeFileSync(liveAbs, buf)
            downloaded = true
          } catch (e) {
            if (attempt === 3) return { success: false, error: `实拍片段本地化失败：${e.message}`, phase: '成片本地化失败' }
            await new Promise((r) => setTimeout(r, 2000 * attempt))
          }
        }
      } else if (path.basename(liveAbs).includes(`shot_seg-${segmentId}-r${i}_`)) {
        ownedLiveAbsPaths.push(liveAbs)
      }

      const media = await probeVideoMedia(liveAbs)
      // 不裁尾硬约束：读取云端返回片的真实总帧数，拼接区间 [0, liveFrames) 即全集（一帧不裁、一秒不剪）。
      const probedFrames = await countVideoFrames(liveAbs).catch(() => 0)
      const liveFrames = Math.max(1, probedFrames || Math.round((media.duration || alignedRun.duration) * TITLE_CARD_FPS))
      concatItems.push({ absPath: liveAbs, hasAudio: media.hasAudio, frames: liveFrames })
      const span = recordItemSpan(i, 'live', liveFrames)
      const runBaseStart = Number(runShots[0]?.start_time) || 0
      runShots.forEach((s, j) => {
        const t0 = j === 0 ? span.startSec : roundMs(span.startSec + ((Number(s.start_time) - runBaseStart) || 0))
        const t1 = j === runShots.length - 1 ? span.endSec : roundMs(span.startSec + ((Number(runShots[j + 1].start_time) - runBaseStart) || 0))
        // 语义/身份质检抽帧按 shot 的 timing_plan 与 plannedDuration 对齐窗口：必须传对齐后的镜副本，
        // 且子串首镜的进镜态用本镜 description（与简报同源，不混本地字卡/上一镜元素）。
        const shotForQc = {
          ...s,
          ...(isSubRun && j === 0 ? { world_state_in: s.description || s.world_state_in } : {}),
        }
        liveTimeline.push({ shot: shotForQc, start: t0, end: t1, plannedDuration: s.duration, confident: true })
        if (j > 0) liveDeclaredCuts.push(t0)
        pushAudioMappedShot(s, t0, t1)
      })

      if (i === 0) firstLiveTailAnchorUrl = compiled.tailAnchorUrl || ''
      for (const r of compiled.refs || []) {
        const key = `${r.kind}|${r.assetId ?? ''}|${r.image || ''}|${r.label || ''}`
        if (!mergedRefs.has(key)) mergedRefs.set(key, r)
      }
      for (const pd of compiled.promptDegrades || []) mergedPromptDegrades.push(pd)
      lastTaskId = result.taskId || itemTaskId || lastTaskId
      lastIrTaskId = compiled.irTaskId ?? lastIrTaskId
      lastUsage = compiled.usage ?? lastUsage
      runRecords.push({
        type: 'live', shotIds: it.shots.map((s) => s.id), duration: alignedRun.duration, frames: liveFrames,
        cloudDuration: compiled.normalizedDuration, providerTaskId: result.taskId || itemTaskId || null, irTaskId: compiled.irTaskId || null,
      })
    }

    if (cancelToken.cancelled) return cancelledResult()
    const finalRel = segmentVideoRelName(segmentId, 'titlecard')
    const finalAbs = path.join(uploadsDir, finalRel)
    const finalUrl = uploadsUrl(finalRel)
    updateProgress({ phase: '拼接实拍与本地字卡...' })
    if (pureLocal && concatItems.length === 1) {
      fs.copyFileSync(concatItems[0].absPath, finalAbs)
    } else {
      await deps.concatRuns({ items: concatItems, outPath: finalAbs, width, height, fps: TITLE_CARD_FPS })
    }

    const final = await finalizeV4Segment({
      segment, shots, segmentId, episodeId: segment.episode_id,
      cloudUrl: finalUrl, taskId: lastTaskId || null, jobId: job.id,
      promptDegrades: mergedPromptDegrades,
      tailAnchorUrl: items[0]?.type === 'live' ? firstLiveTailAnchorUrl : '',
      rawFeedback: pureLocal ? '' : String(segment.retry_feedback || '').trim(),
      videoRefs: [...mergedRefs.values()],
      pipeline: params.pipeline || 'builtin', irTaskId: lastIrTaskId ?? null, usage: lastUsage ?? null,
      titleCardFinalize: {
        pureLocal,
        skipTailAnchor: segmentEndsWithTitleCard(shots),
        liveShots: items.filter((it) => it.type === 'live').flatMap((it) => it.shots),
        liveTimeline,
        audioShots: audioMappedShots,
        spliceCuts: itemSpans.slice(0, -1).map((sp) => sp.endSec),
        liveDeclaredCuts,
      },
    })
    mergeJobResultJson(job.id, {
      titleCard: { mode: pureLocal ? 'pure-local' : 'mixed', fps: TITLE_CARD_FPS, totalFrames: concatCursorFrames, width, height, runs: runRecords },
    })
    return { success: final.success, url: final.url, taskId: lastTaskId || undefined, warning: final.warning, error: final.error, cancelled: final.cancelled || undefined }
  } catch (err) {
    console.error('[/generate/video-v4] 字卡拆分渲染失败', { segmentId, error: err.message })
    return { success: false, error: err.message }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch { }
    for (const abs of ownedLiveAbsPaths) {
      try { if (fs.existsSync(abs)) fs.unlinkSync(abs) } catch { }
    }
  }
}

// 切点校验门（PoC 遗留项，任务#4）：ffmpeg 场景切换检测与声明切点对账。
// 阈值口径来自 PoC 实测（scdet 0.3 稳定复现；0.5s 容差内为合格）。
// 只对多切点段检测；误报面（闪光/叠化/快运动）按 warning 落库，不阻断。
async function detectSceneCuts(absVideoPath) {
  const scdThreshold = Number(config.video?.cutDetectScdThreshold) || 8
  // 用现代 scdet 的 lavfi.scd.score（0–100 量纲）替代旧 scene（0–1 量纲）单阈值。
  // metadata=print:key=...:file=- 输出到 stdout；按行序配对学生 (pts_time, lavfi.scd.score)。
  const { stdout } = await runFfmpeg([
    '-hide_banner', '-nostats', '-copyts', '-start_at_zero', '-i', absVideoPath,
    '-map', '0:v:0', '-an', '-vf', `scdet=threshold=${scdThreshold},metadata=mode=print:key=lavfi.scd.score:file=-`, '-f', 'null', '-',
  ])
  const lines = String(stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  const detected = []
  for (let i = 0; i < lines.length; i++) {
    const pm = lines[i].match(/pts_time:([\d.]+)/)
    if (!pm) continue
    for (let j = i + 1; j < Math.min(lines.length, i + 4); j++) {
      const sm = lines[j].match(/lavfi\.scd\.score=([\d.]+)/)
      if (sm) {
        if (Number(sm[1]) >= scdThreshold) detected.push(Number(Number(pm[1]).toFixed(4)))
        break
      }
      if (/pts_time:/.test(lines[j])) break
    }
  }
  const uniqueDetected = [...new Set(detected.map((t) => Number(t.toFixed(4))))].sort((a, b) => a - b)
  return uniqueDetected
}

async function checkSegmentCutPoints(absVideoPath, shots) {
  const k = shots.length
  if (k < 2) return null
  const declared = []
  let acc = 0
  for (let i = 0; i < k; i++) {
    if (i > 0) declared.push(acc)
    // 亚秒切点：与 compileShot 切点表同一累计口径（毫秒精度），否则对账门按整数判亚秒切点必偏
    acc += Math.max(0.1, Math.round((Number(shots[i].duration) || 0) * 1000) / 1000)
    acc = Math.round(acc * 1000) / 1000
  }
  const durationApprox = acc
  try {
    const uniqueDetected = await detectSceneCuts(absVideoPath)
    const aligned = alignDeclaredCuts(declared, uniqueDetected, { tolerance: CUT_TOLERANCE_SECONDS })
    // deviations 只对一对一保序匹配成功的切点对计算（杜绝把多个声明切点 nearest 到同一个实测切点）。
    const deviations = aligned.pairs.map((p) => ({ cut: p.cut, nearest: p.nearest, deviation: p.deviation }))
    const bad = deviations.filter((d) => Math.abs(d.deviation) > CUT_TOLERANCE_SECONDS)
    const renderedCuts = matchRenderedCuts(declared, uniqueDetected)
    const ok = Boolean(renderedCuts)
    const maxDev = deviations.length ? Math.max(...deviations.map((d) => Math.abs(d.deviation))) : 0
    const unmatchedTexts = aligned.unmatchedDeclared.map((u) => `${u.cut}s`)
    const detail = ok
      ? `切点全部命中（一对一匹配 ${aligned.pairs.length} 个，最大偏差 ${maxDev}s）`
      : !uniqueDetected.length
        ? `未检测到场景切换（声明切点 ${declared.length} 个）——分镜内切镜可能未执行或同色调不可分，需人工看片核对`
        : [
            `切点部分匹配（一对一命中 ${aligned.pairs.length}/${declared.length} 个，已匹配最大偏差 ${maxDev}s）`,
            unmatchedTexts.length ? `未检出独立切换的声明切点：${unmatchedTexts.join('、')}（需人工看片确认是否合并）` : '',
            bad.length ? `超偏切点：${bad.map((d) => `声明 ${d.cut}s / 实测 ${d.nearest}s（${d.deviation > 0 ? '+' : ''}${d.deviation}s）`).join('；')}` : '',
          ].filter(Boolean).join('；')
    // 供 QC 帧归属用的部分对齐时间轴（未配对切点用插值 + 置信度标记），与 renderedCuts 严格口径分离。
    const fallback = buildBestEffortRenderedTimeline(shots, declared, uniqueDetected, durationApprox, { tolerance: CUT_TOLERANCE_SECONDS, minGap: Number(config.video?.cutMinPairGapSeconds) || 0.1 })
    const alignment = { timeline: fallback.timeline, matchedCount: fallback.matchedCount, unmatchedCuts: fallback.unmatchedCuts }
    return { ok, detail, declared, detected: uniqueDetected, deviations, unmatchedCuts: unmatchedTexts, unmatchedDetected: aligned.unmatchedDetected, renderedCuts, alignment }
  } catch (e) {
    return { ok: false, detail: `切点检测失败，逐镜画面待复核：${e.message}` }
  }
}

// 高频闪烁/抖动连发簇过滤（纯函数）：相邻检出间隔 ≤ clusterGapSec 归为同一簇；
// 单点检出保留（真切点）；多帧连发且整簇跨度 < minSpanSec 判为闪光/频闪抖动整簇剔除。
export function dropFlickerCutClusters(detected = [], { clusterGapSec = 0.35, minSpanSec = 0.3 } = {}) {
  const det = (Array.isArray(detected) ? detected : []).map(Number).filter(Number.isFinite).sort((a, b) => a - b)
  const clusters = []
  for (const t of det) {
    const last = clusters[clusters.length - 1]
    if (last && t - last.end <= clusterGapSec + 1e-6) { last.end = t; last.count += 1 }
    else clusters.push({ start: t, end: t, count: 1 })
  }
  return clusters
    .filter((c) => c.count === 1 || (c.end - c.start) >= minSpanSec - 1e-6)
    .map((c) => c.start)
}

// 只挑「多切出来的镜头」所对应的切点（纯函数，最小总偏差一对一分配）：
// 声明切点数 >= 实测切点数说明没有多出镜头（切点提前/推迟属时间偏差，不按自加切镜硬拦）；
// 实测切点数 > 声明切点数时，先把每个声明切点分配给互不相同的最近似实测切点（总偏差最小），
// 剩余未分配到的实测切点才是真正多出镜头的切点。真片标定：15 段真片命中 2 段，抽帧核实 2 段均为多切镜头，0 误报。
export function extraCutsAfterAssignment(declared = [], detected = []) {
  const dec = (Array.isArray(declared) ? declared : []).map(Number).filter(Number.isFinite).sort((a, b) => a - b)
  const det = (Array.isArray(detected) ? detected : []).map(Number).filter(Number.isFinite).sort((a, b) => a - b)
  if (det.length <= dec.length) return []
  const n = dec.length, m = det.length
  if (m <= 18) {
    const size = 1 << m
    const dp = new Float64Array(size).fill(Infinity)
    const parent = new Int32Array(size).fill(-1)
    dp[0] = 0
    let reachable = [0]
    for (let i = 0; i < n; i++) {
      const next = []
      for (const mask of reachable) {
        const base = dp[mask]
        for (let j = 0; j < m; j++) {
          if (mask & (1 << j)) continue
          const nm = mask | (1 << j)
          const cost = base + Math.abs(det[j] - dec[i])
          if (cost < dp[nm] - 1e-9) {
            if (dp[nm] === Infinity) next.push(nm)
            dp[nm] = cost
            parent[nm] = mask
          }
        }
      }
      reachable = next
    }
    let bestMask = -1, bestCost = Infinity
    for (let mask = 0; mask < size; mask++) {
      if (dp[mask] < bestCost) {
        let bits = 0, mm = mask
        while (mm) { bits += mm & 1; mm >>= 1 }
        if (bits === n) { bestCost = dp[mask]; bestMask = mask }
      }
    }
    if (bestMask < 0) return []
    return det.filter((_, j) => !(bestMask & (1 << j)))
  }
  const used = new Set()
  for (const d of dec) {
    let bestJ = -1, bestD = Infinity
    for (let j = 0; j < m; j++) if (!used.has(j) && Math.abs(det[j] - d) < bestD) { bestD = Math.abs(det[j] - d); bestJ = j }
    if (bestJ >= 0) used.add(bestJ)
  }
  return det.filter((_, j) => !used.has(j))
}

// 混合段切点对账（纯函数，可确定性验证）：
// ① 平台自身拼接边界 spliceCuts（字卡/静帧 ↔ 实拍的精确帧交接点）± spliceTol 内的实测切换全部豁免；
// ② 剩余实测切换先过滤高频闪烁连发簇，再与实拍子串声明切点做最小总偏差一对一分配；
// ③ 只有「分配完声明切点后仍多出来的切点」（= 模型自加镜头造成的额外切镜）才进 errors 拦截；
//    声明切点提前/推迟/未独立检出只进 warnings，不误拦时间偏差。
export function evaluateMixedCutAlignment({ uniqueDetected = [], spliceCuts = [], liveDeclaredCuts = [], duration = 0, spliceTol = 0.15 } = {}) {
  const det = (Array.isArray(uniqueDetected) ? uniqueDetected : []).map(Number).filter(Number.isFinite).sort((a, b) => a - b)
  const splices = (Array.isArray(spliceCuts) ? spliceCuts : []).map(Number).filter(Number.isFinite).sort((a, b) => a - b)
  const declaredInner = (Array.isArray(liveDeclaredCuts) ? liveDeclaredCuts : []).map(Number).filter(Number.isFinite).sort((a, b) => a - b)
  const isSplice = (t) => splices.some((s) => Math.abs(t - s) <= spliceTol)
  const spliceExempted = det.filter(isSplice)
  const rawInnerDetected = det.filter((t) => !isSplice(t))
  const innerDetected = dropFlickerCutClusters(rawInnerDetected, {
    clusterGapSec: Number(config.video?.cutFlickerClusterGapSec) || 0.35,
    minSpanSec: Number(config.video?.cutFlickerMinSpanSec) || 0.3,
  })
  const durationKnown = Number(duration) > 0
  const tailIgnore = Math.max(0, Number(config.video?.cutTailIgnoreSec) || 0)
  const unexpectedCuts = extraCutsAfterAssignment(declaredInner, innerDetected)
    .filter((t) => !durationKnown || t <= Number(duration) - tailIgnore)
  const aligned = alignDeclaredCuts(declaredInner, innerDetected, { tolerance: CUT_TOLERANCE_SECONDS })
  const missingInnerCuts = (aligned.unmatchedDeclared || []).map((u) => Number(u.cut)).filter(Number.isFinite)
  const warnings = missingInnerCuts.length
    ? [`未检出 ${missingInnerCuts.length} 个声明的实拍内切点独立切换：${missingInnerCuts.map((t) => `${t}s`).join('、')}（可能切镜合并或同色调不可分）`]
    : []
  const errors = unexpectedCuts.length
    ? [`实拍片段内检出 ${unexpectedCuts.length} 处多余切镜（模型自加了计划外镜头）：${unexpectedCuts.map((t) => `${t.toFixed(2)}s`).join('、')}——已豁免平台拼接点与声明切点，判定为非预期切镜`]
    : []
  return { ok: errors.length === 0, unexpectedCuts, missingInnerCuts, spliceExempted, innerDetected, warnings, errors }
}

export async function checkMixedSegmentCuts(absVideoPath, { spliceCuts = [], liveDeclaredCuts = [] } = {}) {
  try {
    const uniqueDetected = await detectSceneCuts(absVideoPath)
    const duration = Number((await probeVideoMedia(absVideoPath))?.duration) || 0
    const spliceTol = Number(config.video?.spliceCutExemptSec) || 0.15
    return { ...evaluateMixedCutAlignment({ uniqueDetected, spliceCuts, liveDeclaredCuts, duration, spliceTol }), detected: uniqueDetected, spliceCuts, declaredInnerCuts: liveDeclaredCuts }
  } catch (e) {
    // 检测器自身异常不伪造成「模型切镜」：降级为提示，不误拦正常片
    return { ok: true, skipped: true, detail: `含字卡分镜的切点检测失败：${e.message}`, unexpectedCuts: [], warnings: [`含字卡分镜的切点检测未完成：${e.message}`], errors: [] }
  }
}

// ── QC 完成态管线（2026-11-04）────────────────────────────────────────────
// 成片落地 → pending → 三道 QC 并行跑完 → 终态回写。
// 合成门读 qc_status 列，"没有告警"不再伪装成"已验完"——pending = 正在查，空 = 没跑过。
// 异步调用（不阻塞出片响应）；内部全 try/catch，管线自身异常标 error 不留死 pending。
async function runQcPipeline({ episodeId, shotId = null, segmentId = null, shotNumber = '', resultUrl, absPath, videoRefs = [], shots: qcShots = [], renderedCuts, cutAlignment = null, skipRenderQc = false, allowExpectedSkips = false, audioShots = null, extraHardFail = false }) {
  const table = segmentId ? 'segments' : 'shots'
  const rowId = segmentId || shotId
  if (!rowId) return
  try {
    execute(`UPDATE ${table} SET qc_status = 'pending' WHERE id = ?`, [rowId])
    // 四道检查的名称与下方数组一一对应，用于向用户说明是哪一项没有完成。
    const QC_CHECK_NAMES = ['画面质检', '语义质检', '台词音频质检', '角色身份质检', '尾部硬切质检']
    const results = await Promise.allSettled([
      skipRenderQc ? Promise.resolve({ ok: true, alerts: 0 }) : qcRenderAfterRender({ resultUrl, absPath, episodeId, shotId, shotNumber }),
      qcSemanticAfterRender({ resultUrl, absPath, episodeId, shotId, shotNumber, videoRefs, shots: qcShots, renderedCuts, cutAlignment }),
      qcDialogueAudioAfterRender({ resultUrl, absPath, episodeId, shotId, shotNumber, shots: audioShots || qcShots }),
      qcIdentityAfterRender({ resultUrl, absPath, episodeId, shotId, shotNumber, videoRefs, shots: qcShots, renderedCuts, cutAlignment }),
      qcAudioTailCutAfterRender({ resultUrl, absPath, episodeId, shotId, shotNumber, shots: audioShots || qcShots }),
    ])
    // 身份门实锤（高置信角色漂移）优先于一切：判 fail，合成门默认拒收。
    // 其次看「是否有质检项没跑完（degraded/skipped）」：此前 hasAlerts 排在 hasDegraded 前，导致
    //「检出了几条 warn + 身份质检根本没跑成」被标成 warn 而非 degraded，绕过合成门的 qc_status 检查。
    const identityFail = results.some(r => r.status === 'fulfilled' && r.value?.identityFail)
    const semanticHardFail = results[1]?.status === 'fulfilled' && results[1].value?.hardFail === true
    // 尾部硬切（声明到镜末的台词在拼接点被剪断）= 结构化事实 + 声学证据同时成立，判 fail。
    const audioTailFail = results[4]?.status === 'fulfilled' && results[4].value?.hardFail === true
    const hasAlerts = results.some(r => r.status === 'fulfilled' && (r.value?.alerts || 0) > 0)
    const hasDegraded = allowExpectedSkips
      ? results.some((r) => r.status === 'rejected' || (r.status === 'fulfilled' && r.value?.degraded === true))
      : results.some((r) => r.status === 'fulfilled' && (r.value?.degraded || r.value?.skipped))
    const status = (identityFail || semanticHardFail || audioTailFail || extraHardFail) ? 'fail' : (hasDegraded ? 'degraded' : (hasAlerts ? 'warn' : 'pass'))
    // 降级/跳过原因落告警（2026-12-18）：此前只写 qc_status='degraded'，原因仅进控制台，
    // 合成门对 degraded 又没有分支，等于默认通过。只提醒不拦截。
    if (hasDegraded) {
      const reasons = results.flatMap((r, i) => {
        if (r.status !== 'fulfilled') return [`${QC_CHECK_NAMES[i]}异常：${String(r.reason?.message || r.reason).slice(0, 120)}`]
        const v = r.value || {}
        if (!v.skipped && !v.degraded) return []
        return [`${QC_CHECK_NAMES[i]}未能完成：${String(v.reason || (v.degraded ? '结果不完整' : '')).slice(0, 160)}`]
      })
      if (reasons.length && status !== 'fail') recordAlert({ episodeId, shotId, shotNumber, source: 'qcStatus', level: 'warn', message: `${shotNumber ? `${shotNumber} ` : ''}成片质检有 ${reasons.length} 项没有完成，结果不完整：${reasons.join('；')}`, detail: JSON.stringify({ table, rowId, status, reasons }).slice(0, 2000) })
    }
    execute(`UPDATE ${table} SET qc_status = ? WHERE id = ?`, [status, rowId])
    console.log(`[qc-pipeline] ${table} ${rowId} QC 完成：${status}（identityFail=${identityFail}，alerts=${results.filter(r => r.value?.alerts).map(r => r.value.alerts).join(',')}）`)
  } catch (e) {
    console.warn(`[qc-pipeline] ${table} ${rowId} QC 管线异常:`, e.message)
    try { execute(`UPDATE ${table} SET qc_status = 'error' WHERE id = ?`, [rowId]) } catch { }
  }
}

// 段成片落地 + 回写：finalizeV4Video 的段版（回写 segments 表 + 段级尾帧锚 + 切点校验门）。
function isVideoJobCancelled(jobId) {
  if (!jobId) return false
  try { return queryOne('SELECT status FROM video_jobs WHERE id = ?', [jobId])?.status === 'cancelled' } catch { return false }
}

export async function finalizeV4Segment({ segment, shots, segmentId, episodeId, cloudUrl, taskId, jobId = '', promptDegrades = [], tailAnchorUrl = '', rawFeedback = '', warning: upstreamWarning = '', videoRefs = [], pipeline = '', irTaskId = null, usage = null, titleCardFinalize = null } = {}) {
  // 入口先拦已取消任务：避免在 9 秒+下载重试后才查取消态，导致失败分支已提前写入打捞与误报告警。
  if (isVideoJobCancelled(jobId)) {
    return { success: false, cancelled: true, url: '', warning: '任务已被取消（分镜内镜头内容已变更），成片未写入' }
  }
  // 管线追溯（设计定稿 v2 §5.4）：先落 result_json，再走成片落地流程（回写失败不影响成片）
  writeJobPipelineMeta(jobId, { pipeline, irTaskId, usage })
  let resultUrl = cloudUrl
  let warning = upstreamWarning || ''
  if (!/^\/uploads\//i.test(resultUrl)) {
    const localName = segmentVideoRelName(segmentId, 'v4')
    const localPath = path.join(uploadsDir, localName)
    fs.mkdirSync(path.dirname(localPath), { recursive: true })
    let localized = false
    let lastSegErr = null
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const buf = await insecureDownload(resultUrl)
        if (!isPlausibleMp4(buf)) throw new Error(`下载内容不是有效 mp4（${buf ? buf.length : 0} 字节）`)
        fs.writeFileSync(localPath, buf)
        localized = true
        break
      } catch (e) {
        lastSegErr = e
        if (attempt < 3) await new Promise((r) => setTimeout(r, 3000 * attempt))
      }
    }
    if (localized) {
      resultUrl = `${uploadsUrl(localName)}`
    } else if (!isVideoJobCancelled(jobId)) {
      // 段内切（2026-10-14，任务#6）：段任务本地化失败与镜路径对齐——登记段级打捞队列，
      // 此前只落 warning 不打捞，云端 URL 24h 过期后这条成片就永久丢了（镜路径有 enqueueSalvage）。
      recordAlert({ episodeId, shotId: shots[0]?.id ?? null, shotNumber: shots.map((s) => s.shot_number).join('、'), source: 'writeback', level: 'error',
        message: `${segmentUnitLabel(segment, shots, segmentId)}（镜 ${shots.map((s) => s.shot_number).join('、')}）成片本地化失败（3 次重试全灭）：分镜仍是云端视频链接——已登记打捞队列，后台每 5 分钟自动重捞（24 小时窗口）`,
        detail: lastSegErr })
      enqueueSalvage({ segmentId, shotId: shots[0]?.id ?? 0, shotNumber: shots.map((s) => s.shot_number).join('、'), episodeId, taskId: taskId || null, url: resultUrl })
      warning = [warning, '成片本地化失败，分镜仍是云端视频链接（已登记打捞队列）'].filter(Boolean).join('；')
    }
  }
  if (jobId) {
    try {
      const jobStatus = queryOne('SELECT status FROM video_jobs WHERE id = ?', [jobId])?.status
      if (jobStatus === 'cancelled') {
        return { success: false, cancelled: true, url: '', warning: '任务已被取消（分镜内镜头内容已变更），成片未写入' }
      }
    } catch { }
  }
  const videoRefsJson = JSON.stringify(
    (Array.isArray(videoRefs) ? videoRefs : [])
      .filter((r) => r && (r.kind === 'character' || r.kind === 'scene' || r.kind === 'prop'))
      .map((r) => ({
        kind: String(r.kind || ''), name: String(r.label || ''), nameEn: String(r.labelEn || ''),
        url: String(r.image || ''), descEn: String(r.descEn || ''), lightingEn: String(r.lightingEn || ''),
        audioUrl: String(r.audioUrl || ''),
        stateEn: String(r.stateEn || ''),
        // 场景结构化字段（2026-10-24）：与镜路径同口径进快照，改介质/时段后段成片同样判过时。
        airMediumEn: String(r.airMediumEn || ''), timeOfDayEn: String(r.timeOfDayEn || ''),
        version: r.kind === 'character' && r.version != null ? Number(r.version) : null,
      }))
  )
  // 段级返工计数落脚（任务#6，2026-10-14）：与镜路径 finalizeV4Video 的 shots 回写同款——
  // 有云端返工反馈（rawFeedback）则记入 retry_feedback 并 +1，成功且无反馈则清空。
  // 改动③（设计修订 v2，2026-10-14）：同时落成片内容指纹 video_content_fp——
  // 加载期（routes/episodes.js）以此为基准比对当前内容，判定「成片过时」。
  // 两侧必须共用 ai/shared.js computeSegmentContentFp（口径漂移 = 全库假过时）。
  const contentFp = segmentContentFpById(segmentId)
  execute('UPDATE segments SET video_url = ?, video_generated = 1, video_refs_json = ?, retry_feedback = ?, retry_count = COALESCE(retry_count, 0) + CASE WHEN ? != \'\' THEN 1 ELSE 0 END, video_content_fp = ? WHERE id = ?',
    [resultUrl, videoRefsJson, rawFeedback || '', rawFeedback || '', contentFp, segmentId])

  // ── 段出片成功后的告警结算（任务#6，2026-10-14：镜路径 finalizeV4Video 同款移植）──
  // 段内各镜的可清告警（数据未就绪/参考图缺失等过程态）随成片落地而消解；段首镜为代表
  // 挂点。跨镜一致性类（keepSticky）保留——段出片成功不代表段内资产问题消失。
  // 降级告警必须在 clear 之后落（描述「本次」成片由降级 prompt 产出，不能随旧告警被清）。
  try {
    const headShot = shots[0]
    const cleared = resolveAlertsByShot(headShot?.id, 'regen', '', { keepSticky: true })
    if (cleared) console.log(`[/generate/video-v4] segment ${segmentId} 出片成功，清掉段首镜 ${cleared} 条旧告警`)
  } catch (e) {
    console.warn(`[/generate/video-v4] segment ${segmentId} 段首镜旧告警清理失败（不影响成片）: ${e.message}`)
  }
  const segDegradeAlert = buildPromptDegradeAlert(promptDegrades, {
    episodeId, shotId: shots[0]?.id ?? null, shotNumber: shots[0]?.shot_number || '',
    unitLabel: `${segmentUnitLabel(segment, shots, segmentId)}（首镜 ${shots[0]?.shot_number || '?'}）`,
  })
  if (segDegradeAlert) {
    recordAlert(segDegradeAlert)
    console.warn(`[/generate/video-v4] segment ${segmentId} 出片落库但 prompt 降级，已记 warn 告警：${segDegradeAlert.message}`)
  }

  // 切点校验门：本地成片与声明切点对账。普通段对账声明切点偏差（warning 级）；
  // 混合段豁免平台自身拼接点后，只拦截实拍片段内模型自生成的非预期切镜（error 级 + qc_status=fail 拒收）。
  if (/^\/uploads\//i.test(String(resultUrl || ''))) {
    const abs = path.join(uploadsDir, String(resultUrl).replace(/^\/?uploads\//i, ''))
    if (fs.existsSync(abs)) {
      let renderedCuts, cutAlignment = null
      let mixedCutHardFail = false
      if (titleCardFinalize) {
        for (const s of shots) {
          for (const src of ['qc-render', 'qcStatus', 'audioTailCutQc']) resolveAlertsByShot(s.id, 'regen', src)
          resolveAlertsByShot(s.id, 'regen', 'cutPointGate')
        }
        if (titleCardFinalize.pureLocal) {
          execute(`UPDATE segments SET contract_issues_json = '' WHERE id = ?`, [segmentId])
        } else {
          const cut = await checkMixedSegmentCuts(abs, {
            spliceCuts: titleCardFinalize.spliceCuts || [],
            liveDeclaredCuts: titleCardFinalize.liveDeclaredCuts || [],
          })
          if (cut.skipped) {
            execute(`UPDATE segments SET contract_issues_json = ? WHERE id = ?`,
              [JSON.stringify({ scannedAt: new Date().toISOString(), source: 'cut-point-gate', warnings: cut.warnings || [], errors: [] }), segmentId])
            recordAlert({ episodeId, shotId: shots[0]?.id ?? null, shotNumber: shots[0]?.shot_number || '', source: 'cutPointGate', level: 'warn',
              message: `${segmentUnitLabel(segment, shots, segmentId)} 切点校验：${cut.detail || '检测未完成'}` })
          } else if (!cut.ok) {
            mixedCutHardFail = true
            execute(`UPDATE segments SET contract_issues_json = ? WHERE id = ?`,
              [JSON.stringify({ scannedAt: new Date().toISOString(), source: 'cut-point-gate', mode: 'mixed-exempt-splice', warnings: cut.warnings || [], errors: cut.errors, unexpectedCuts: cut.unexpectedCuts, spliceCuts: cut.spliceCuts, declaredInnerCuts: cut.declaredInnerCuts, detected: cut.detected }), segmentId])
            recordAlert({ episodeId, shotId: shots[0]?.id ?? null, shotNumber: shots[0]?.shot_number || '', source: 'cutPointGate', level: 'error',
              message: `${segmentUnitLabel(segment, shots, segmentId)} 切点门拦截：${cut.errors.join('；')}` })
            console.warn(`[/generate/video-v4] segment ${segmentId} 混合段检出模型自加切镜，判不合格：${cut.unexpectedCuts.join(', ')}`)
          } else {
            execute(`UPDATE segments SET contract_issues_json = ? WHERE id = ?`,
              [(cut.warnings && cut.warnings.length)
                ? JSON.stringify({ scannedAt: new Date().toISOString(), source: 'cut-point-gate', mode: 'mixed-exempt-splice', warnings: cut.warnings, errors: [] })
                : '', segmentId])
          }
        }
      } else {
        try {
          const cut = await checkSegmentCutPoints(abs, shots)
          renderedCuts = cut?.renderedCuts
          cutAlignment = cut?.alignment || null
          if (cut && !cut.ok) {
            // 只记录真实超差（一对一匹配后 |偏差|>容差）与未检出声明切点，不再写一对多 nearest 的假 -3.9s 偏差。
            const deviations = Array.isArray(cut.deviations) ? cut.deviations : []
            const errors = deviations.filter((d) => Math.abs(d.deviation) > CUT_TOLERANCE_SECONDS)
              .map((d) => `切点偏差超 ${CUT_TOLERANCE_SECONDS}s：声明 ${d.cut}s / 实测 ${d.nearest}s（${d.deviation > 0 ? '+' : ''}${d.deviation}s）`)
            const missingCutNotes = (cut.unmatchedCuts || []).map((t) => `未检出声明切点 ${t} 处的独立画面切换（可能切镜合并或同色调不可分，请人工看片核对）`)
            execute(`UPDATE segments SET contract_issues_json = ? WHERE id = ?`,
              [JSON.stringify({ scannedAt: new Date().toISOString(), source: 'cut-point-gate', warnings: [cut.detail], errors: [...errors, ...missingCutNotes], deviations, unmatchedCuts: cut.unmatchedCuts || [] }), segmentId])
            recordAlert({ episodeId, shotId: shots[0]?.id ?? null, shotNumber: shots[0]?.shot_number || '', source: 'cutPointGate', level: 'warn',
              message: `${segmentUnitLabel(segment, shots, segmentId)} 切点校验：${cut.detail}` })
          } else if (cut && cut.ok) {
            // 切点已达标时清掉上一版失败记录（本列在 segments 上只由本门写入，重置接口也写 ''），
            // 避免新片已合格但段详情仍挂旧片的「切点超偏」报错。
            execute(`UPDATE segments SET contract_issues_json = '' WHERE id = ?`, [segmentId])
          }
        } catch (e) {
          console.warn(`[/generate/video-v4] segment ${segmentId} 切点校验异常（不影响成片）: ${e.message}`)
        }
      }
      if (titleCardFinalize?.skipTailAnchor) {
        // 段末是本地字卡：黑底白字尾帧不能当下一段的承接锚，清掉旧尾帧 jpg。
        try { fs.rmSync(continuityTailImagePath(segmentId), { force: true }) } catch { }
      } else {
        try {
          await extractLastFrameForContinuity(segmentId, abs)
        } catch (e) {
          console.warn(`[/generate/video-v4] segment ${segmentId} 尾帧抽取失败（不影响成片）: ${e.message}`)
        }
      }
      if (titleCardFinalize?.pureLocal) {
        for (const s of shots) {
          for (const src of ['semanticQc', 'identityQc', 'audioSyncQc']) resolveAlertsByShot(s.id, 'regen', src)
        }
        execute(`UPDATE segments SET qc_status = 'pass' WHERE id = ?`, [segmentId])
      } else if (titleCardFinalize) {
        runQcPipeline({
          episodeId, shotId: shots[0]?.id ?? null, segmentId, shotNumber: shots[0]?.shot_number || '', resultUrl, absPath: abs,
          videoRefs, shots: titleCardFinalize.liveShots || shots, renderedCuts: null,
          cutAlignment: titleCardFinalize.liveTimeline ? { timeline: titleCardFinalize.liveTimeline } : null,
          skipRenderQc: true, allowExpectedSkips: true, audioShots: titleCardFinalize.audioShots || shots,
          extraHardFail: mixedCutHardFail,
        })
      } else {
        // 出片后自动质检（2026-11-04 QC 完成态升级）：三道检测统一走 runQcPipeline，
        // 落 pending → 跑完回写终态；合成门读 qc_status，不再把"还没查完"伪装成"没有问题"。
        runQcPipeline({ episodeId, shotId: shots[0]?.id ?? null, segmentId, shotNumber: shots[0]?.shot_number || '', resultUrl, absPath: abs, videoRefs, shots, renderedCuts, cutAlignment })
      }
    }
  }
  try {
    // 每次都写本次真实挂锚结果（空串=本次未用锚），不再只在非空时写——旧版重出未挂锚会残留上一版锚标记，
    // 导致合成 decideSeamDissolve 的「锚状态双查」误信旧值而对不连续画面做叠化鬼影。
    execute('UPDATE segments SET continuity_url = ? WHERE id = ?', [tailAnchorUrl || '', segmentId])
  } catch { }
  if (titleCardFinalize?.pureLocal) {
    try {
      const review = segmentVideoReview(episodeId, segmentId)
      if (review?.canAccept && review.status !== 'accepted') {
        recordSegmentVideoReview(episodeId, segmentId, { fingerprint: review.fingerprint, status: 'accepted', notes: '本地确定性字卡，自动验收' })
      }
    } catch (e) {
      console.warn(`[/generate/video-v4] segment ${segmentId} 本地字卡自动验收失败（不影响成片）: ${e.message}`)
    }
  }
  return { success: true, url: resultUrl, warning }
}

// 成片落地 + 回写：V4 执行器与「重启自愈凭云端 taskId 找回」共用此函数。
// cloudUrl 非 /uploads 时下载本地化（含备用节点与 salvage 兜底），然后回写 shots。
async function finalizeV4Video({ shot, shotId, episodeId, cloudUrl, taskId, jobId = '', promptDegrades = [], tailAnchorUrl = '', rawFeedback = '', warning: upstreamWarning = '', videoRefs = [], pipeline = '', irTaskId = null, usage = null, localTitleCard = false } = {}) {
  if (isVideoJobCancelled(jobId)) {
    return { success: false, cancelled: true, url: '', warning: '任务已被取消（镜头内容已变更），成片未写入' }
  }
  // 管线追溯（设计定稿 v2 §5.4）：先落 result_json，再走成片落地流程（回写失败不影响成片）
  writeJobPipelineMeta(jobId, { pipeline, irTaskId, usage })
  let resultUrl = cloudUrl
  let warning = upstreamWarning || ''
  if (!/^\/uploads\//i.test(resultUrl)) {
    const localName = shotVideoRelName(shotId, 'v4')
    const localPath = path.join(uploadsDir, localName)
    fs.mkdirSync(path.dirname(localPath), { recursive: true })
    let localized = false, lastErr = null
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const buf = await insecureDownload(resultUrl)
        if (!isPlausibleMp4(buf)) throw new Error(`下载内容不是有效 mp4（${buf ? buf.length : 0} 字节，疑为错误页/残片）`)
        fs.writeFileSync(localPath, buf)
        console.log(`[/generate/video-v4] shot ${shotId} 云端成片已本地化 → /uploads/${localName}（第 ${attempt} 次）`)
        localized = true
        break
      } catch (e) {
        lastErr = e
        console.warn(`[/generate/video-v4] shot ${shotId} 成片本地化第 ${attempt} 次失败:`, e.message)
        if (attempt < 3) await new Promise((r) => setTimeout(r, 3000 * attempt))
      }
    }
    if (localized) {
      resultUrl = `${uploadsUrl(localName)}`
    } else if (taskId) {
      try {
        const q = await queryTaskOutput(taskId)
        const altUrls = (Array.isArray(q?.allResults) ? q.allResults : [])
          .map((r) => String(r?.url || '')).filter(Boolean)
          .filter((u) => u !== resultUrl)
        console.log(`[/generate/video-v4] shot ${shotId} 主 URL 下载失败，尝试备用节点（${altUrls.length} 个）`)
        for (const u of altUrls) {
          try {
            const buf = await insecureDownload(u)
            if (!isPlausibleMp4(buf)) continue
            fs.writeFileSync(localPath, buf)
            console.log(`[/generate/video-v4] shot ${shotId} 备用节点下载成功 → /uploads/${localName}（${(buf.length / 1048576).toFixed(1)}MB）`)
            localized = true
            break
          } catch {  }
        }
      } catch (e) {
        console.warn(`[/generate/video-v4] shot ${shotId} 备用节点查询失败:`, e.message)
      }
      if (localized) {
        resultUrl = `${uploadsUrl(localName)}`
      } else if (!isVideoJobCancelled(jobId)) {
        recordAlert({ episodeId, shotId, shotNumber: shot.shot_number, source: 'writeback', level: 'error',
          message: `镜 ${shot.shot_number} 成片本地化失败（3 次重试 + 备用节点全灭）：video_url 仍是云端 URL——已登记打捞队列，后台每 5 分钟自动重捞（24 小时窗口）`,
          detail: lastErr })
        enqueueSalvage({ shotId, shotNumber: shot.shot_number, episodeId, taskId, url: resultUrl })
      }
    } else if (!isVideoJobCancelled(jobId)) {
      recordAlert({ episodeId, shotId, shotNumber: shot.shot_number, source: 'writeback', level: 'error',
        message: `镜 ${shot.shot_number} 成片本地化失败（3 次重试耗尽）：video_url 仍是云端 URL——已登记打捞队列，后台每 5 分钟自动重捞（24 小时窗口）`,
        detail: lastErr })
      enqueueSalvage({ shotId, shotNumber: shot.shot_number, episodeId, taskId: null, url: resultUrl })
    }
  }
  let wbWarning = ''
  let wbErrCaught = null
  // L10（2026-10-10）回写守卫：出片期间镜头内容被编辑/成片被删除时，取消联动会把任务标记
  // cancelled——此处回写前核对任务态，已取消则不落库。此前 finalize 无条件回写旧内容成片并置
  // "已出片"，"已出片"三个字不可信（旧片复活）。finishJob 的守卫只保护任务状态，保护不了 shots。
  if (jobId) {
    try {
      const jobStatus = queryOne('SELECT status FROM video_jobs WHERE id = ?', [jobId])?.status
      if (jobStatus === 'cancelled') {
        console.warn(`[/generate/video-v4] shot ${shotId} 任务已取消（内容变更/删除联动），成片 ${resultUrl} 不回写，文件保留在 uploads 目录`)
        return { success: false, cancelled: true, url: '', warning: '任务已被取消（镜头内容已变更），成片未写入' }
      }
    } catch { /* 查询失败不拦截正常回写 */ }
  }
  try {
    // L3②：video_refs_json 随成片一并落库——只记进比对的轻量字段（打捞/自愈路径无 refs
    // 传参时记空串，角标对这类旧成片不显示，不出假阳性）。
    const videoRefsJson = JSON.stringify(
      (Array.isArray(videoRefs) ? videoRefs : [])
        .filter((r) => r && (r.kind === 'character' || r.kind === 'scene' || r.kind === 'prop'))
        .map((r) => ({
          kind: String(r.kind || ''),
          name: String(r.label || ''),
          nameEn: String(r.labelEn || ''),
          url: String(r.image || ''),
          descEn: String(r.descEn || ''),
          lightingEn: String(r.lightingEn || ''),
          audioUrl: String(r.audioUrl || ''),
          stateEn: String(r.stateEn || ''),
          // 场景结构化字段（2026-10-24）：已进出片提示词，必须进快照——
          // 否则改介质/时段后 videoStale 判不出过时（改了不生效的静默形态）。
          airMediumEn: String(r.airMediumEn || ''),
          timeOfDayEn: String(r.timeOfDayEn || ''),
          // 角色服饰版本快照：与 GET /episodes/:id 的 videoStale 比对（version 变更即「资产已变更」）
          version: r.kind === 'character' && r.version != null ? Number(r.version) : null,
        }))
    )
    const wbResult = execute('UPDATE shots SET video_url = ?, video_generated = 1, video_refs_json = ?, retry_feedback = \'\', shot_review = NULL, retry_count = COALESCE(retry_count, 0) + CASE WHEN ? != \'\' THEN 1 ELSE 0 END WHERE id = ?', [resultUrl, videoRefsJson, rawFeedback, shotId])
    if (wbResult.changes === 0) {
      // 镜头在出片期间被删除/重建（清空或覆盖保存分镜）：成片文件已落盘但无处回写，
      // 保留文件并提示，避免用户在 uploads 里找不到来源。
      console.warn(`[/generate/video-v4] shot ${shotId} 已被删除（分镜被清空/覆盖），成片 ${resultUrl} 未回写，文件保留在 uploads 目录`)
    }
  } catch (wbErr) {
    wbErrCaught = wbErr
    wbWarning = `回写失败：成片已生成（地址：${resultUrl}）+ 数据库回写失败，请勿重复出片，需人工排查`
  }
  console.log('[/generate/video-v4] saved video_url for shot', shotId, resultUrl)
  // 尾帧锚（2026-10-04）：尾帧抽取原本只挂在 generateShotVideoV4 的正常出片路径里，
  // 恢复类入口（重启自愈 recoverByTaskId → 本函数、打捞 salvageShotRow → 直接写库）
  // 都不抽 → 下一镜的软接续锚静默断链
  // 形成告警循环（重出若又走恢复路径依然不抽）。此处按「本镜已有本地成片」统一补一次，
  // 与正常出片路径口径一致；抽失败只告警不影响成片。
  if (/^\/uploads\//i.test(String(resultUrl || ''))) {
    const rel = String(resultUrl).replace(/^\/?uploads\//i, '')
    const abs = path.join(uploadsDir, rel)
    if (fs.existsSync(abs)) {
      if (localTitleCard) {
        try { fs.rmSync(continuityTailImagePath(shotId), { force: true }) } catch { }
        for (const src of ['qc-render', 'qcStatus', 'semanticQc', 'identityQc', 'audioSyncQc']) resolveAlertsByShot(shotId, 'regen', src)
        execute(`UPDATE shots SET qc_status = 'pass' WHERE id = ?`, [shotId])
      } else {
        try {
          await extractLastFrameForContinuity(shotId, abs)
        } catch (e) {
          console.warn(`[/generate/video-v4] shot ${shotId} 恢复路径尾帧抽取失败（不影响成片，仅影响下一镜续接锚）: ${e.message}`)
        }
        // 出片后自动质检（2026-11-04 QC 完成态升级）：与段路径同款 runQcPipeline。
        runQcPipeline({ episodeId, shotId, shotNumber: shot.shot_number, resultUrl, absPath: abs, videoRefs, shots: [shot] })
      }
    }
  }
  // 重生成功只清「本镜自愈型」告警：跨镜一致性类（降级摘参考图、锚画幅失配、余量过薄、
  // 打斗标记存疑、跨场挂载）必须保留——它们描述的是「需要人工重出/改数据」，
  // 不是本镜出片成功就能消解的事实（keepSticky，2026-10-03 实锤：1-2 摘了场景图而同场
  // 1-1 保留着，两镜环境基准不一致，重出恰好又会触发新一轮降级）。
  const clearedAlerts = resolveAlertsByShot(shotId, 'regen', '', { keepSticky: true })
  if (clearedAlerts) console.log(`[/generate/video-v4] shot ${shotId} 重生成功，清掉 ${clearedAlerts} 条旧告警`)
  // 降级告警必须在 clear 之后落：它描述的是「本次」成片由降级 prompt 产出，
  // 属于本镜的既有事实（重生成功不代表 prompt 没问题），不能随旧告警一起被清掉。
  const degradeAlert = buildPromptDegradeAlert(promptDegrades, { episodeId, shotId, shotNumber: shot.shot_number })
  if (degradeAlert) {
    recordAlert(degradeAlert)
    console.warn(`[/generate/video-v4] shot ${shotId} 出片落库但 prompt 降级，已记 warn 告警（前端告警面板可见）：${degradeAlert.message}`)
  }
  if (wbWarning) {
    recordAlert({ episodeId, shotId, shotNumber: shot.shot_number, source: 'writeback', level: 'error',
      message: `镜 ${shot.shot_number} ${wbWarning}`,
      detail: wbErrCaught })
  }
  // 尾帧软接续：本镜实际使用了尾帧锚（tailAnchorUrl）时回写 continuity_url，
  // 仅作本镜接力事实的记录，供后续排查与可能的续写通道使用。
  try {
    execute('UPDATE shots SET continuity_url = ? WHERE id = ?', [tailAnchorUrl || '', shotId])
  } catch (e) {
    console.warn(`[/generate/video-v4] 尾帧锚回写失败（不影响成片）: shot ${shotId}: ${e.message}`)
  }
  if (wbWarning) return { success: true, url: resultUrl, warning: [warning, wbWarning].filter(Boolean).join('；') }
  return { success: true, url: resultUrl, warning }
}

// V3 打斗执行器已整体移除（2026-10-10 用户拍板：打斗工作流是冗余残留）：
// 打斗镜头统一走 V4 全能通道——V4 工作流本就内置 combat LoRA（武戏镜挂
// combatLoraName + 触发词 + 强度 0.5，见 v4Video/compileShot），且保留全套
// 角色/场景/道具参考图与承接尾帧。旧 combat 引擎的在途任务会在
// 队列层以「出片引擎 combat 未注册执行器」明确失败，不会静默。

// ── 任务化路由：提交即返回 jobId，进度走 GET /video-jobs ──
// 可插拔出片引擎包清单（server/engines/*）：前端引擎下拉与工作流键选项的来源。
// 内置引擎的展示信息仍在前端表里（单一事实源不搬），这里只下发引擎包自带的 meta。
// 删除某个引擎包目录后，本接口自动少一项，前端无需改动。
router.get('/video/engines', (req, res) => {
  res.json({
    engines: listEnginePacks().map((p) => ({
      value: p.engine,
      workflowKey: p.workflowKey,
      ...p.meta,
      // 结构化槽位能力下发（前端分镜参考包配额展示用；不从 desc 文案反推）
      capabilities: {
        imageRefs: Math.max(1, Number(p.capabilities?.imageRefs) || Number(config.video?.h3RefImageSlots) || 9),
        audioRefs: Math.max(0, Number(p.capabilities?.audioRefs) || 0),
      },
    })),
    // 页面标「默认」的那个工作流对应的引擎：前端在用户没选过引擎时用它当初值。
    defaultEngine: resolveDefaultEngine(),
  })
})

// 出片提示词管线可用性（设计定稿 v2 §5.5）：前端 promptPipelines.js 的合并源。
// builtin 恒可用（默认管线）；ctxir 按通道 Key 就绪判定（无独立总开关，页面下拉即开关），
// 不可用时下发 reason 供 UI 置灰提示。
router.get('/video/pipelines', (req, res) => {
  const ctxirReady = isCtxirReady()
  const sixsegReady = isSixsegReady()
  res.json({
    pipelines: [
      { value: 'builtin', enabled: true, reason: '' },
      { value: 'ctxir', enabled: ctxirReady, reason: ctxirReady ? '' : ctxirUnavailableReason() },
      { value: 'sixseg', enabled: sixsegReady, reason: sixsegReady ? '' : sixsegUnavailableReason() },
    ],
  })
})

// 出片时长上下限由后端配置下发：前端不再写死 3/5/15，换环境只改 SHOT_DURATION_*
router.get('/video/duration-limits', (req, res) => {
  res.json({
    min: config.storyboard?.durationMin ?? 4,
    max: config.storyboard?.durationMax ?? 15,
    default: config.storyboard?.defaultDuration ?? 8,
    // 出片并发数下发：前端批量出片文案跟随实际值（串行 1 / 并行 N），不写死
    concurrency: videoJobConcurrency(),
  })
})

router.post('/video-v4', (req, res) => {
  // refImageSize / h3VideoContinuation（2026-11-18 补解构）：编译器早已支持任务级 A/B 覆盖
  //（compileShot.js refImageSizeOverride / videoContOverride，2026-11-04 注释声称已支持），
  // 但本入口此前不解构这两个字段 → params 固化时永远丢掉 → 两个 A/B 特性全链不可达、无报错。
  const { shotId, aspectRatio, megapixels, duration, seed, forceRetry, refImageSize, h3VideoContinuation, pipeline: rawPipeline, confirmUnverified } = req.body
  if (!shotId) return res.status(400).json({ error: 'shotId 必填' })
  // 引擎（2026-10-15）：缺省 = 默认引擎（兼容老前端）；给了但不在白名单内 → fail loud 400，
  // 不静默回落到别的引擎——用错链路等于按 A 的价格出 B 的片，事后无法从成片分辨。
  const rawEngine = req.body?.engine
  if (rawEngine != null && !VIDEO_ENGINES.includes(String(rawEngine))) {
    return res.status(400).json({ error: `未知出片引擎「${rawEngine}」` })
  }
  const engine = rawEngine == null ? resolveDefaultEngine() : String(rawEngine)
  // 出片提示词管线（设计定稿 v2 §5.1/F1）：缺省 builtin；未知值 400 fail loud（引擎白名单同款，
  // 不静默回落——用错管线=实验结论被污染）；ctxir 通道 Key 未配置也 400（提交期拦截）。
  let pipeline = DEFAULT_PIPELINE
  if (rawPipeline != null) {
    const p = String(rawPipeline)
    if (!isKnownPipelineValue(p)) {
      return res.status(400).json({ error: `未知出片管线「${p}」` })
    }
    pipeline = p
  }
  // 出片链路审计（2026-10-16）：把「前端传的什么引擎 → 实际用哪套工作流」当场打进日志。
  // 出片按引擎计费且成片事后无法分辨用了哪套图，引擎选错必须当场可见——
  // 尤其是前端仍停在默认引擎（rawEngine 缺省）这种情况。
  {
    const auditKey = workflowKeyForEngine(engine)
    const tier = getEnginePack(engine)?.nodeMap?.instanceType || 'default'
    console.log(`[video-v4] shot=${shotId} 引擎=${engine}（前端原始值=${rawEngine == null ? '缺省→默认' : rawEngine}）→ 工作流键=${auditKey} 工作流ID=${resolveWorkflowId(auditKey) || '(未配置)'} 实例=${tier} 管线=${pipeline}${pipeline === 'ctxir' ? `（通道=${config.ctxir.channel}）` : pipeline === 'sixseg' ? '（自写六段整稿）' : '（缺省→标准编译）'}`)
  }
  const shot = loadShot(shotId)
  if (!shot) return res.status(404).json({ error: '镜头不存在' })
  const segmentId = shot.segment_id || null
  const segmentData = segmentId ? loadSegment(segmentId) : null
  if (segmentId && !segmentData?.shots.length) {
    return res.status(422).json({ error: '分镜不存在或分镜内没有镜头', shotId: shot.id, shotNumber: shot.shot_number, segmentId })
  }
  // 纯本地字卡渲染不调用文本/IR 模型，无需对应通道 Key 就绪；混合段与非字卡段保持原通道就绪校验。
  const allCardUnit = segmentData ? segmentData.shots.every(isLocalRenderShot) : isLocalRenderShot(shot)
  if (!allCardUnit) {
    if (pipeline === 'ctxir' && !isCtxirReady()) {
      return res.status(400).json({ error: `智能增强通道未就绪：${ctxirUnavailableReason()}` })
    }
    if (pipeline === 'sixseg' && !isSixsegReady()) {
      return res.status(400).json({ error: `自写六段通道未就绪：${sixsegUnavailableReason()}` })
    }
  }
  const submissionShot = segmentData?.shots[0] || shot

  // 画幅兜底（2026-10-23）：请求体没带画幅时回落到项目设置。此前出片链路完全不读
  // projects.aspect_ratio（generate-video / compileShot / compileSegment / v4Video 四处零命中），
  // 混画幅项目会按前端默认值出片且无任何提示。请求体显式给了就以请求体为准。
  const resolvedAspectRatio = aspectRatio
    || queryOne(`SELECT p.aspect_ratio AS ar FROM episodes e JOIN projects p ON p.id = e.project_id WHERE e.id = ?`, [shot.episode_id])?.ar
    || ''

  const check = validateVideoSubmission(submissionShot, { forceRetry, segmentData, confirmUnverified: confirmUnverified === true })
  if (!check.ok) {
    return res.status(check.status).json({
      ...videoSubmissionIssue(check, submissionShot, segmentId),
      retryGate: check.retryGate === true,
      ...(check.needSemanticReview ? { needSemanticReview: true } : {}),
      ...(check.needSemanticConfirm ? { needSemanticConfirm: true, semanticWarnings: check.semanticWarnings || [] } : {}),
      ...(check.segmentDurationInvalid ? { segmentDurationInvalid: true } : {}),
    })
  }

  // createVideoJob 在「同镜已有任务但引擎/参数不同」时抛 409（不再静默返回旧任务），
  // 这里接住转成响应，避免冒泡成 500。
  let job
  let duplicated
  try {
    ;({ job, duplicated } = createVideoJob({
      episodeId: shot.episode_id,
      shotId: shot.id,
      // 段内切（任务#4）：镜已挂段 → 建段任务（同段多镜提交在 createVideoJob 按段查重去重）
      segmentId,
      engine,
      params: { aspectRatio: resolvedAspectRatio, megapixels, duration, seed, forceRetry, refImageSize, h3VideoContinuation, pipeline, confirmUnverified: confirmUnverified === true },
    }))
  } catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.message, shotId: shot.id })
    throw e
  }
  res.status(duplicated ? 200 : 201).json({
    success: true,
    jobId: job.id,
    status: job.status,
    duplicated,
  })
})
router.get('/video-jobs', (req, res) => {
  const episodeId = Number(req.query.episodeId)
  if (!episodeId) return res.status(400).json({ error: 'episodeId 必填' })
  const activeOnly = req.query.activeOnly === '1' || req.query.activeOnly === 'true'
  res.json({ jobs: listJobsForEpisode(episodeId, { activeOnly }) })
})

// U7（2026-10-10）批量出片前置预检：数据校验 + 只读编译。
// 编译只用于发现错误/提醒，不写快照、不改库、不补翻译、不上传、不提交。
async function compileSubmissionPrecheck(shot, segmentData = null, engine = DEFAULT_VIDEO_ENGINE) {
  if (segmentData) {
    const { segment, shots } = segmentData
    return withReadOnlyCompile(() => compileSegmentCard({
      segment, shots, params: { readOnly: true }, engine,
    }))
  }
  return withReadOnlyCompile(() => compileShotCard({
    shot, shotId: shot.id, params: { readOnly: true }, engine,
  }))
}

function videoSubmissionIssue(check, shot, segmentId) {
  return {
    error: check.error,
    shotId: check.shotId ?? shot.id,
    shotNumber: check.shotNumber || shot.shot_number,
    segmentId,
    contractIssues: check.contractIssues || [],
    ...(check.continuityIssues?.length ? {
      code: check.continuityIssues[0].code,
      codes: [...new Set(check.continuityIssues.map((issue) => issue.code))],
      continuityIssues: check.continuityIssues,
    } : {}),
  }
}

// retryGate（返工超限）按警告返回：可强制重出，不算阻断。
router.post('/video-precheck', async (req, res) => {
  const raw = Array.isArray(req.body?.shotIds) ? req.body.shotIds : []
  const shotIds = [...new Set(raw.map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 200)
  if (!shotIds.length) return res.status(400).json({ error: 'shotIds 必填且为非空数组' })
  const issues = []
  const checkedSegments = new Set()
  let currentEpisodeId = null
  // 预检用提交侧真实引擎编译（2026-11-18）：此前恒按默认引擎预检，6 槽引擎任务的
  // 超槽/音色口径预检失真。前端提交时带什么引擎，预检就按什么引擎算。
  const precheckEngine = VIDEO_ENGINES.includes(String(req.body?.engine)) ? String(req.body.engine) : resolveDefaultEngine()
  // 自写六段预检零 LLM：写稿在正式任务编译期一次完成，预检不再重复烧文本模型 token。
  const precheckPipeline = String(req.body?.pipeline || 'builtin')
  for (const sid of shotIds) {
    let shot = null
    let segmentId = null
    try {
      shot = loadShot(sid)
      if (shot?.episode_id) currentEpisodeId = currentEpisodeId || shot.episode_id
      if (!shot) {
        issues.push({ shotId: sid, shotNumber: String(sid), level: 'error', message: '镜头不存在' })
        continue
      }
      segmentId = Number(shot.segment_id) || null
      if (segmentId && checkedSegments.has(segmentId)) continue
      if (segmentId) checkedSegments.add(segmentId)
      const segmentData = segmentId ? loadSegment(segmentId) : null
      if (segmentId && (!segmentData || !segmentData.shots.length)) {
        issues.push({ shotId: shot.id, shotNumber: shot.shot_number, segmentId, level: 'error', message: '分镜不存在或分镜内没有镜头' })
        continue
      }
      const submissionShot = segmentData?.shots?.[0] || shot
      // 即使需要强制重出，仍应完成编译预检，确保真正的硬错误不会藏在返工提示后面。
      const check = validateVideoSubmission(submissionShot, { segmentData, preview: true, forceRetry: true })
      if (!check.ok) {
        const { error: message, ...issue } = videoSubmissionIssue(check, submissionShot, segmentId)
        issues.push({ ...issue, level: 'error', message,
      ...(check.needSemanticReview ? { needSemanticReview: true } : {}),
        })
        continue
      }
      const segment = segmentData?.segment
      const retryIssue = videoRetryIssue(segment ?? submissionShot, segment ? segmentUnitLabel(segment, segmentData?.shots) : `分镜 ${submissionShot.shot_number}`)
      if (retryIssue) {
        issues.push({ shotId: submissionShot.id, shotNumber: submissionShot.shot_number, segmentId,
          level: 'warn', needForceRetry: true, message: retryIssue.error })
      }
      if (check.referenceImageMissing?.length) {
        issues.push({
          shotId: submissionShot.id, shotNumber: submissionShot.shot_number, segmentId, level: 'warn',
          message: `无参考图，将按文字描述出片：${check.referenceImageMissing.map((r) => `${r.kind}:${r.label}`).join('、')}`,
        })
      }
      if (check.nameEnMissing?.length) {
        issues.push({
          shotId: submissionShot.id, shotNumber: submissionShot.shot_number, segmentId, level: 'warn',
          message: `主体英文名缺失：${check.nameEnMissing.join('、')}——出片提示词里该主体会退化为通用占位 reference N，建议到设定页重新保存对应资产补齐英文名`,
        })
      }
      for (const warning of check.continuityWarnings || []) {
        issues.push({
          shotId: warning.shotId || submissionShot.id,
          shotNumber: warning.shotNumber || submissionShot.shot_number,
          segmentId,
          level: 'warn',
          code: warning.code,
          message: warning.message,
        })
      }
      for (const warning of check.semanticWarnings || []) {
        issues.push({
          shotId: warning.shotId || submissionShot.id,
          shotNumber: warning.shotNumber || submissionShot.shot_number,
          segmentId,
          level: 'warn',
          code: 'SEMANTIC_REVIEW_PENDING',
          needSemanticReview: true,
          needSemanticConfirm: true,
          status: warning.status,
          message: warning.message,
        })
      }
      if (precheckPipeline === 'sixseg') continue
      if (!segmentData && isLocalRenderShot(submissionShot)) continue
      if (segmentData && segmentHasLocalRender(segmentData.shots)) {
        // 字卡/静帧部分本地出片不进预检编译；纯本地段直接跳过编译（严格零 LLM）。混合段只编译实拍串，
        // 口径与运行时 executeTitleCardSegmentJob 一致（整数秒对齐 + 非段首子串替换调度卡）。
        const items = flattenTitleCardItems(splitTitleCardRuns(segmentData.shots))
        for (let i = 0; i < items.length; i++) {
          const it = items[i]
          if (it.type !== 'live') continue
          const aligned = alignLiveRunShots(it.shots, {
            minDuration: config.video?.shotDurationMin ?? 4,
            maxDuration: config.video?.shotDurationMax ?? 15,
            tailSilenceMinSec: config.storyboard?.dialogueTailSilenceMinSec ?? 0.4,
          })
          const isSubRun = i > 0 || items[0]?.type !== 'live'
          const runSegCopy = {
            ...segment,
            duration: aligned.duration,
            blocking_plan: isSubRun ? subRunBlockingPlan(segment.blocking_plan) : segment.blocking_plan,
            overall_soundscape: segment.overall_soundscape || '',
            non_diegetic_music: segment.non_diegetic_music || '',
            retry_feedback: '',
            // 与运行时 executeTitleCardSegmentJob 同口径：子串标记必须带上，ctxir 简报的
            // 开场态/承接声明依赖 clipIsSubRun，缺了预检简报会退化成整段首镜态。
            clipIsSubRun: isSubRun,
            clipWillBeTrimmed: false,
          }
          const compiled = await compileSubmissionPrecheck(aligned.shots[0], { segment: runSegCopy, shots: aligned.shots }, precheckEngine)
          const promptChars = String(compiled?.effectivePrompt || '').length
          const limit = Number(config.storyboard?.h3PromptCharLimit) || 20000
          if (promptChars > limit) {
            console.log(`[video-precheck:internal] 段 ${segment.segment_number} 实拍片段提示词 ${promptChars} 字，超过内部参考线 ${limit} 字（已放行且不提示用户）`)
          }
          if (compiled?.promptDegrades?.length) {
            issues.push({
              shotId: submissionShot.id, shotNumber: submissionShot.shot_number, segmentId, level: 'warn',
              message: `提示词有 ${compiled.promptDegrades.length} 处内容降级；提交前请检查英文数据与首尾状态`,
            })
          }
        }
        continue
      }
      const compiled = await compileSubmissionPrecheck(submissionShot, segmentData, precheckEngine)
      const promptChars = String(compiled?.effectivePrompt || '').length
      const limit = Number(config.storyboard?.h3PromptCharLimit) || 20000
      if (promptChars > limit) {
        console.log(`[video-precheck:internal] 镜 ${submissionShot.shot_number || submissionShot.id} 提示词 ${promptChars} 字，超过内部参考线 ${limit} 字（已放行且不提示用户）`)
      }
      if (compiled?.promptDegrades?.length) {
        issues.push({
          shotId: submissionShot.id, shotNumber: submissionShot.shot_number, segmentId, level: 'warn',
          message: `提示词有 ${compiled.promptDegrades.length} 处内容降级；提交前请检查英文数据与首尾状态`,
        })
      }
    } catch (e) {
      issues.push({ shotId: shot?.id || sid, shotNumber: shot?.shot_number || String(sid), segmentId, level: 'error', message: `编译预检失败：${e.message}` })
    }
  }
  if (currentEpisodeId) {
    try {
      recordQualitySnapshot({
        episodeId: currentEpisodeId,
        stage: 'video',
        triggerType: 'video-precheck',
        status: issues.some((issue) => issue.level === 'error') ? 'issues' : 'pass',
        errors: issues.filter((issue) => issue.level === 'error'),
        warnings: issues.filter((issue) => issue.level === 'warn'),
      })
    } catch (e) {
      console.warn('[quality-snapshot] video precheck 记录失败:', e.message)
    }
  }
  res.json({ success: true, checked: shotIds.length, issues })
})

// 手动批量取消本集出片任务（2026-12-28）：只按 episode_id + kind='video' 精确改任务状态，
// 不连带镜头/段，也不作废打捞队列（与删镜/内容变更联动的 cancelJobsForShots 分开）。
// includeRunning=false 只取消排队中（不产生费用）；true 连执行中一起取消（云端已产生费用不退）。
router.post('/video-jobs/cancel-batch', (req, res) => {
  const episodeId = Number(req.body?.episodeId)
  if (!Number.isInteger(episodeId) || episodeId <= 0) return res.status(400).json({ error: 'episodeId 必填且为正整数' })
  const counts = cancelVideoJobsBatch(episodeId, { includeRunning: req.body?.includeRunning === true })
  res.json({ success: true, ...counts })
})

// U3（2026-10-10）取消在途出片任务：queued 直接作废不再执行；running 标记取消——
// L10 回写守卫会拦住已取消任务的成片落库，云端已提交的费用无法退还（提示里如实说）。
// 2026-12-28：手动取消改用 cancelJobById，只改这一条任务行，不按 shot_id 连带、不作废打捞。
router.post('/video-jobs/:jobId/cancel', (req, res) => {
  const job = queryOne('SELECT * FROM video_jobs WHERE id = ?', [req.params.jobId])
  if (!job) return res.status(404).json({ error: '任务不存在' })
  if (!['queued', 'running'].includes(job.status)) {
    return res.status(409).json({ error: `任务已是「${job.status}」状态，无需取消` })
  }
  const n = cancelJobById(job.id)
  res.json({ success: true, cancelled: n > 0, jobId: job.id })
})

// ── 执行器注册（服务启动即生效） ──
// 两条引擎共用同一个 V4 执行器：差异只在 generateShotVideoV4 内部按 engine 选工作流键，
// 编译（compileShot/compileSegment）、回写、打捞、告警全部复用，不存在分叉的制片逻辑。
for (const engine of VIDEO_ENGINES) {
  registerVideoJobExecutor(engine, executeVideoV4Job)
  registerVideoJobExecutor(`${engine}:finalize`, async (job, { localUrl }) => {
    // 段内切（任务#4）：段任务的自愈找回按段回写（双轨，与主执行器分派同口径）
    if (job.segment_id) {
      const loaded = loadSegment(job.segment_id)
      if (!loaded) return { success: false }
      if (segmentHasLocalRender(loaded.shots)) {
        return { success: false, error: '含本地字卡/静帧的拆分分镜，拒绝将单个云端子片段回写为整个分镜成片，请重新出片该分镜' }
      }
      return finalizeV4Segment({ segment: loaded.segment, shots: loaded.shots, segmentId: job.segment_id, episodeId: job.episode_id, cloudUrl: localUrl, jobId: job.id })
    }
    const shot = loadShot(job.shot_id)
    if (!shot) return { success: false }
    return finalizeV4Video({ shot, shotId: job.shot_id, episodeId: job.episode_id, cloudUrl: localUrl, jobId: job.id })
  })
}

export default router
