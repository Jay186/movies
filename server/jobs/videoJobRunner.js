import { randomUUID } from 'node:crypto'
import { uploadsUrl, uploadsDir, shotVideoRelName } from '../paths.js'
import { query, queryOne, execute } from '../db.js'
import { config } from '../config.js'
import { insecureDownload, isPlausibleMp4, queryTaskOutput } from '../ai/runninghub.js'
import { recordAlert } from '../ai/alerts.js'
import { enqueueSalvage, segmentHasTitleCardsById } from '../salvageWorker.js'
import { shouldCarryContinuityToNextShot } from '../ai/postHooks.js'
import { DEFAULT_VIDEO_ENGINE } from '../ai/videoEngines.js'
import { classifyVideoFailure } from '../ai/videoFailure.js'

import fs from 'node:fs'
import path from 'node:path'

// ── 出片任务执行器 ─────────────────────────────────────────────
// 提交与执行分离：POST /video-v4|v3 只做校验+建单（毫秒级返回 jobId），
// 真正的生成在这里排队执行。状态全量落 video_jobs 表——页面刷新、
// 浏览器关闭、服务重启都能凭 jobId/shotId 查到任务现状。
//
// 执行器与生成实现解耦：generate-video.js 启动时调用
// registerVideoJobExecutor(engine, fn) 注入具体生成函数，避免循环依赖。

const executors = new Map()   // engine -> async (job) => { success, url, taskId, warning, ... }
let runningCount = 0

export function registerVideoJobExecutor(engine, fn) {
  executors.set(engine, fn)
}

function concurrency() {
  const n = Number(config.video?.jobConcurrency)
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1
}

// 暴露给路由层做配置下发（前端文案跟随实际并发数，不写死）
export function videoJobConcurrency() {
  return concurrency()
}

export function getActiveJobForShot(shotId, engine) {
  return queryOne(
    `SELECT * FROM video_jobs WHERE shot_id = ? AND status IN ('queued','running') ORDER BY created_at DESC LIMIT 1`,
    [Number(shotId)]
  )
}

// 段任务查重（2026-10-13，任务#4）：同段并发提交只建一个任务——否则前端连点
// 同段 3 个镜会提交 3 个段任务，双份/三份扣费。
export function getActiveJobForSegment(segmentId) {
  return queryOne(
    `SELECT * FROM video_jobs WHERE segment_id = ? AND status IN ('queued','running') ORDER BY created_at DESC LIMIT 1`,
    [Number(segmentId)]
  )
}

// ── 集级任务（2026-10-07 批5 任务系统合一）────────────────────────────
// 一键全流程等进程内执行的长任务：状态即真相落 video_jobs（kind='full'），
// 不排队（kickQueue 只取 kind='video'）、不参与到拍出片的重试/自愈链路。
// shot_id 约定 0（sqlite 松弛 NOT NULL 成本过高，0=集级；镜头 id 从 1 起不冲突）。
export const EPISODE_JOB_SHOT_ID = 0

export function createEpisodeJob({ episodeId, kind = 'full', params = {} }) {
  const job = {
    id: randomUUID(),
    episode_id: Number(episodeId),
    shot_id: EPISODE_JOB_SHOT_ID,
    kind,
    engine: kind,
    status: 'running',
    phase: '准备中',
    provider_task_id: '',
    error: '',
    result_url: '',
    message: '',
    progress: 0,
    params_json: JSON.stringify(params || {}),
  }
  execute(
    `INSERT INTO video_jobs (id, episode_id, shot_id, kind, engine, status, phase, provider_task_id, error, result_url, message, progress, params_json, attempts)
     VALUES (@id, @episode_id, @shot_id, @kind, @engine, @status, @phase, @provider_task_id, @error, @result_url, @message, @progress, @params_json, 0)`,
    job
  )
  return job
}

// 集级任务进度更新：tasks 表的 updateTask 语义等价物（status/progress/message/result/error/phase）。
export function updateEpisodeJob(jobId, updates = {}) {
  const fields = []
  const values = []
  const direct = { status: 'status', progress: 'progress', message: 'message', error: 'error', phase: 'phase' }
  for (const [key, column] of Object.entries(direct)) {
    if (updates[key] !== undefined) {
      fields.push(`${column} = ?`)
      values.push(updates[key])
    }
  }
  if (updates.result !== undefined) {
    fields.push('result_json = ?')
    values.push(typeof updates.result === 'object' ? JSON.stringify(updates.result) : String(updates.result || ''))
  }
  if (updates.status === 'completed' || updates.status === 'failed' || updates.status === 'interrupted') {
    fields.push('finished_at = CURRENT_TIMESTAMP')
  }
  if (!fields.length) return
  values.push(jobId)
  execute(`UPDATE video_jobs SET ${fields.join(', ')} WHERE id = ? AND kind != 'video'`, values)
}

// 参数指纹：同镜已有任务在跑时，判断新提交是不是「同一件事的重复点击」。
// 2026-10-04：原先只看「有没有任务在跑」就返回旧任务，导致两类假成功——
// ①打斗任务在跑时提交普通出片，返回的是打斗任务（引擎都不对）；
// ②排队中改了画幅/时长/seed 再提交，返回的还是旧参数那条，用户以为新参数生效了。
// 现在引擎或关键参数不一致时明确报错，让用户看到真实原因。
function jobParamsFingerprint(engine, params = {}) {
  const p = params || {}
  return JSON.stringify({
    engine: String(engine || ''),
    // 管线纳入指纹（设计定稿 v2 §5.4）：换管线 = 不同 params，不触发同任务 409 拦截——
    // 换管线重出正是 A/B 操作流。缺省 builtin（在途旧任务无该键时与显式 builtin 同指纹）。
    pipeline: String(p.pipeline ?? 'builtin'),
    aspectRatio: String(p.aspectRatio ?? ''),
    megapixels: String(p.megapixels ?? ''),
    duration: String(p.duration ?? ''),
    seed: String(p.seed ?? ''),
    // 任务级 A/B 参数（refImageSize / h3VideoContinuation）也会改出片输入（见 compileShot.js 参数覆盖）：
    // 不进指纹时，不同 A/B 参数的同段/同镜重复提交会被误判 sameParams 返回旧任务，静默吃掉用户新参数。
    refImageSize: String(p.refImageSize ?? ''),
    h3VideoContinuation: p.h3VideoContinuation ?? null,
  })
}

export function createVideoJob({ episodeId, shotId, segmentId = null, engine, params }) {
  const useEngine = engine || DEFAULT_VIDEO_ENGINE
  // 段任务（任务#4）：查重按段；镜任务保持原口径。两种任务互不阻塞。
  const existing = segmentId ? getActiveJobForSegment(segmentId) : getActiveJobForShot(shotId, useEngine)
  if (existing) {
    const sameEngine = String(existing.engine) === String(useEngine)
    const sameParams = jobParamsFingerprint(existing.engine, JSON.parse(existing.params_json || '{}'))
      === jobParamsFingerprint(useEngine, params)
    if (sameEngine && sameParams) return { job: existing, duplicated: true }
    const segRow = segmentId
      ? queryOne(`SELECT g.segment_number, ss.scene_number,
          (SELECT s.shot_number FROM shots s WHERE s.segment_id = g.id ORDER BY s.start_time, s.id LIMIT 1) AS first_shot_number
          FROM segments g LEFT JOIN storyboard_scenes ss ON ss.id = g.storyboard_scene_id WHERE g.id = ?`, [segmentId])
      : null
    const shotRow = shotId ? queryOne('SELECT shot_number FROM shots WHERE id = ?', [shotId]) : null
    const unitLabel = segRow
      ? formatSegmentLabel(segRow.segment_number, segRow.scene_number, segRow.first_shot_number, shotId)
      : `分镜 ${shotRow?.shot_number || `#${shotId}`}`
    const err = new Error(sameEngine
      ? `${unitLabel} 已有出片任务在跑（${existing.status === 'queued' ? '排队中' : '执行中'}），但这次提交的参数与在跑的任务不同（画幅/时长/seed 等）。请等当前任务完成后再提交，避免参数被静默忽略。`
      : `${unitLabel} 已有另一种出片任务在跑（引擎 ${existing.engine}），不能同时提交${useEngine}。请等当前任务完成后再提交。`)
    err.status = 409
    err.shotId = Number(shotId)
    throw err
  }
  const job = {
    id: randomUUID(),
    episode_id: Number(episodeId),
    shot_id: Number(shotId),
    segment_id: segmentId ? Number(segmentId) : null,
    engine: useEngine,
    status: 'queued',
    phase: '排队中',
    provider_task_id: '',
    error: '',
    result_url: '',
    params_json: JSON.stringify(params || {}),
    attempts: 0,
  }
  execute(
    `INSERT INTO video_jobs (id, episode_id, shot_id, segment_id, engine, status, phase, provider_task_id, error, result_url, params_json, attempts)
     VALUES (@id, @episode_id, @shot_id, @segment_id, @engine, @status, @phase, @provider_task_id, @error, @result_url, @params_json, @attempts)`,
    job
  )
  kickQueue()
  return { job, duplicated: false }
}

export function updateJobProgress(jobId, { phase, providerTaskId } = {}) {
  try {
    // 只给仍在执行的任务写进度：已取消任务的 phase 不得被在途回调覆盖回「上传素材…」等文案。
    if (providerTaskId) {
      execute("UPDATE video_jobs SET phase = COALESCE(?, phase), provider_task_id = ? WHERE id = ? AND status = 'running'", [phase || null, String(providerTaskId), jobId])
    } else if (phase) {
      execute("UPDATE video_jobs SET phase = ? WHERE id = ? AND status = 'running'", [String(phase), jobId])
    }
  } catch (e) {
    console.warn('[videoJobs] 进度更新失败（不影响任务）:', e.message)
  }
}

function finishJob(jobId, patch) {
  // cancelled（镜头被删除/集被重置）优先：执行中的任务跑完后不得覆盖取消态
  const r = execute(
    `UPDATE video_jobs SET status = ?, phase = ?, error = ?, result_url = ?, finished_at = CURRENT_TIMESTAMP WHERE id = ? AND status != 'cancelled'`,
    [patch.status, patch.phase || '', patch.error || '', patch.resultUrl || '', jobId]
  )
  return r.changes > 0
}

// 镜头被删除（清空/覆盖保存分镜、删集）或内容变更（L10 统一失效口径）时取消其未完成任务：
// queued 的直接作废不再执行；running 的标记取消，跑完后回写守卫会拦截结果不落库。
// 连带作废该镜的待打捞记录（salvage 的落库守卫只认"库里是否已有本地新片"，
// 内容变更会清掉 video_url——不一并作废打捞，旧内容的成片会从打捞通道复活）。
export function cancelJobsForShots(shotIds) {
  const ids = (Array.isArray(shotIds) ? shotIds : []).map(Number).filter(Number.isFinite)
  if (!ids.length) return 0
  const marks = ids.map(() => '?').join(',')
  // interrupted（重启后待云端找回的任务）也必须纳入：recoverByTaskId 仍在凭旧 taskId 异步下载回写，
  // 不取消的话回写守卫只查 cancelled 会放行旧片，甚至按当前新内容补盖指纹。
  const r = execute(
    `UPDATE video_jobs SET status = 'cancelled', phase = '镜头已删除/内容已变更，任务取消', finished_at = CURRENT_TIMESTAMP
     WHERE status IN ('queued','running','interrupted') AND shot_id IN (${marks})`,
    ids
  )
  // 段内切（2026-10-13，任务#4）：段任务的取消入口也是镜 id 列表——按「镜所属段」
  // 追打段任务，否则编辑段内一镜漏取消段任务，旧片会随 finalize 复活（L10 同类）。
  const segCancel = execute(
    `UPDATE video_jobs SET status = 'cancelled', phase = '段内镜头已删除/内容已变更，任务取消', finished_at = CURRENT_TIMESTAMP
     WHERE status IN ('queued','running','interrupted') AND segment_id IN (SELECT segment_id FROM shots WHERE id IN (${marks}) AND segment_id IS NOT NULL)`,
    ids
  )
  if (segCancel.changes) console.log(`[videoJobs] 镜头删除联动：已取消 ${segCancel.changes} 个段任务`)
  if (r.changes) console.log(`[videoJobs] 镜头删除联动：已取消 ${r.changes} 个未完成任务`)
  try {
    // 段级打捞行的 shot_id 只记「段首镜 id」：只改段内非首镜时，按 shot_id IN 单键匹配会漏作废该段打捞。
    // 同时按受影响段 id（shots 与 video_jobs 双源，兼容先删镜后调用的场景）联动作废整段待打捞记录。
    const segIds = [...new Set([
      ...query(`SELECT DISTINCT segment_id AS sid FROM shots WHERE id IN (${marks}) AND segment_id IS NOT NULL`, ids).map((r) => Number(r.sid)),
      ...query(`SELECT DISTINCT segment_id AS sid FROM video_jobs WHERE shot_id IN (${marks}) AND segment_id IS NOT NULL`, ids).map((r) => Number(r.sid)),
    ].filter((n) => Number.isInteger(n) && n > 0))]
    const segMarks = segIds.length ? segIds.map(() => '?').join(',') : ''
    const segScopeSql = segIds.length
      ? ` OR segment_id IN (${segMarks}) OR shot_id IN (SELECT id FROM shots WHERE segment_id IN (${segMarks}))`
      : ''
    const rs = execute(
      `UPDATE salvage_queue SET status = 'dead', last_attempt_at = ?, last_error = '镜头已删除/内容已变更，打捞作废' WHERE status = 'pending' AND (shot_id IN (${marks})${segScopeSql})`,
      [new Date().toISOString(), ...ids, ...(segIds.length ? [...segIds, ...segIds] : [])]
    )
    if (rs.changes) console.log(`[videoJobs] 镜头删除联动：已作废 ${rs.changes} 条待打捞记录`)
  } catch { /* salvage_queue 不存在等场景不影响取消本身 */ }
  return r.changes
}

// ── 手动取消（2026-12-28）────────────────────────────────────
// 用户主动取消与「镜头被删除/内容变更」的失效联动是两回事，不能借用 cancelJobsForShots：
// 后者按 shot_id 连带取消同镜任务并把该镜待打捞记录置 dead（手动取消一个任务会误杀
// 之前超时任务等待捞回的成片），phase 还会写成「镜头已删除/内容已变更」。
// 这里只按任务 id / 集范围精确改状态，不碰 salvage_queue，也不连带 shots/segments。
// 运行中任务的即时停止沿用既有链路：jobCancelToken 读 DB status → RunningHub 轮询
// 调 cancelTask / 提交前检查点；finishJob 与 finalize 的 cancelled 守卫拦成片写回。
export function cancelJobById(jobId) {
  const id = String(jobId || '').trim()
  if (!id) return 0
  const r = execute(
    `UPDATE video_jobs SET status = 'cancelled',
       phase = CASE WHEN status = 'running' THEN '用户已取消（执行中）' ELSE '用户已取消（排队中）' END,
       finished_at = CURRENT_TIMESTAMP
     WHERE id = ? AND kind = 'video' AND status IN ('queued','running')`,
    [id]
  )
  return r.changes
}

export function cancelVideoJobsBatch(episodeId, { includeRunning = false } = {}) {
  const ep = Number(episodeId)
  if (!Number.isFinite(ep) || ep <= 0) return { cancelled: 0, queued: 0, running: 0 }
  const queued = execute(
    `UPDATE video_jobs SET status = 'cancelled', phase = '用户已取消（排队中）', finished_at = CURRENT_TIMESTAMP
     WHERE episode_id = ? AND kind = 'video' AND status = 'queued'`,
    [ep]
  ).changes
  let running = 0
  if (includeRunning) {
    running = execute(
      `UPDATE video_jobs SET status = 'cancelled', phase = '用户已取消（执行中）', finished_at = CURRENT_TIMESTAMP
       WHERE episode_id = ? AND kind = 'video' AND status = 'running'`,
      [ep]
    ).changes
  }
  return { cancelled: queued + running, queued, running }
}

// 孤儿任务清理（2026-11-01，清空/重建分镜彻底化）：cancelJobsForShots 只把任务标
// cancelled（行保留，供 finishJob 回写守卫与「任务已取消」记录），但被剪枝/清空的
// 镜与段的任务行从此无人引用——listJobsForEpisode 按集全列，清空分镜后旧任务以
// 幽灵条目常驻任务面板（ep41 实证 31 条孤儿任务行），result_url 文件也不在任何
// 回收清单里。删除流程末尾调用：先收走孤儿行的 result_url（调用方并入回收站清单），
// 再删行。只动本集、只动已无属主（镜与段均已不存在）的行，存活镜的任务不受影响。
// 必须在删除镜头/段的事务提交之后调用，孤儿判定才成立。
export function deleteOrphanJobs(episodeId) {
  const ep = Number(episodeId)
  if (!Number.isFinite(ep)) return []
  const orphanWhere = `
    (shot_id IS NULL OR shot_id NOT IN (SELECT id FROM shots))
    AND (segment_id IS NULL OR segment_id NOT IN (SELECT id FROM segments))`
  const urls = query(
    `SELECT DISTINCT result_url AS u FROM video_jobs
     WHERE episode_id = ? AND result_url LIKE '/uploads/%' AND ${orphanWhere}`,
    [ep]
  ).map((r) => r.u).filter(Boolean)
  const r = execute(
    `DELETE FROM video_jobs WHERE episode_id = ? AND ${orphanWhere}`,
    [ep]
  )
  if (r.changes) console.log(`[videoJobs] 孤儿任务清理：已删除 ${r.changes} 个无属主任务行（镜/段已不存在）`)
  return urls
}

export function listJobsForEpisode(episodeId, { activeOnly = false } = {}) {
  // 关联镜头号与段号：失败提示和任务面板要显示「镜 3-1」这类编号。此前接口只有数据库
  // 内部 id，提示只能显示「镜 2317 出片失败」，用户对不上是哪一镜。镜头已删除时关联不到，回退内部 id。
  const from = `FROM video_jobs v
    LEFT JOIN shots s ON s.id = v.shot_id
    LEFT JOIN segments g ON g.id = v.segment_id
    LEFT JOIN storyboard_scenes ss ON ss.id = COALESCE(g.storyboard_scene_id, s.storyboard_scene_id)`
  const sql = activeOnly
    ? `SELECT v.*, s.shot_number AS shot_number, g.segment_number AS segment_number, ss.scene_number AS scene_number ${from}
       WHERE v.episode_id = ? AND v.status IN ('queued','running') ORDER BY v.created_at`
    : `SELECT v.*, s.shot_number AS shot_number, g.segment_number AS segment_number, ss.scene_number AS scene_number ${from}
       WHERE v.episode_id = ? ORDER BY v.created_at DESC LIMIT 100`
  // params 展开（设计定稿 v2 §5.4）：队列面板渲染「标准/增强」管线角标按 params.pipeline 读；
  // params_json 原样保留，解析失败置空对象不阻塞列表。
  return query(sql, [Number(episodeId)]).map((row) => {
    let params = {}
    try { params = JSON.parse(row.params_json || '{}') || {} } catch { params = {} }
    // 失败原因在读列表时现算（阶段 + 原因 + 是否值得重试 + 该做什么），不改表结构，
    // 历史失败记录同样带分类。非失败任务为 null。
    const failure = classifyVideoFailure(row)
    return {
      ...row,
      params: typeof params === 'object' && params !== null ? params : {},
      failure,
      target_label: jobTargetLabel(row),
    }
  })
}

// 任务的显示名称与短片页卡片/队列面板一致：页面「分镜」即一个 segment（分镜 ${场号}-${段内序号}），
// 括号里补首镜的镜头号（shot_number）供定位。不再对外写「段 2」这种缺场号的内部叫法。
function formatSegmentLabel(segmentNumber, sceneNumber, firstShotNumber, fallbackShotId) {
  const code = sceneNumber != null ? `${sceneNumber}-${segmentNumber}` : String(segmentNumber)
  const first = firstShotNumber ? `（首镜 ${firstShotNumber}）` : (fallbackShotId ? `（首镜 #${fallbackShotId}）` : '')
  return `分镜 ${code}${first}`
}

function jobTargetLabel(row) {
  if (row.segment_id != null && row.segment_number != null) {
    return formatSegmentLabel(row.segment_number, row.scene_number, row.shot_number, row.shot_id)
  }
  return row.shot_number ? `分镜 ${row.shot_number}` : `分镜 #${row.shot_id}`
}

export function kickQueue() {
  const free = concurrency() - runningCount
  if (free <= 0) return
  const next = query(
    // created_at 为秒级精度：批量入队的任务常落在同一秒，需用 rowid 兜底保持提交顺序。
    `SELECT * FROM video_jobs WHERE status = 'queued' AND kind = 'video' ORDER BY created_at, rowid LIMIT ?`,
    [free]
  )
  for (const job of next) {
    runningCount++
    runJob(job).finally(() => {
      runningCount--
      setImmediate(kickQueue)
    })
  }
}

// N4（2026-10-10）串行断链告警：串行队列里一镜失败后队列不会停，排在后面、声明了「承接」的镜
// 会照常计费出片但拿不到上一镜尾帧（无锚软接续失败）——串行的成本付了，锚链收益为零。
// 此处点亮告警让用户知道哪些在排队的承接镜会受影响（可选择先重出失败镜/改硬切）。
// 按裁定本批只做"标记+告警"，不自动暂停队列（自动跳过属行为变更，留待拍板）。
// 段内切（2026-10-14，任务#6）段语义：段任务失败时锚链断点是「段」——时间轴起点取段首镜
//（防从段中镜提交的入口偏移），受影响段按段归组只报一次（承接判定用段首镜 transition_in，
// 与 compileSegment 同口径），不再把段内每镜各报一条。
function alertQueuedContinuityAfterFailure(job) {
  const failedRow = queryOne('SELECT shot_number, start_time FROM shots WHERE id = ?', [job.shot_id])
  let failedStart = Number(failedRow?.start_time)
  let failedLabel = `镜 ${failedRow?.shot_number || job.shot_id}`
  if (job.segment_id) {
    const segRow = queryOne(
      `SELECT g.segment_number, ss.scene_number,
          (SELECT s.shot_number FROM shots s WHERE s.segment_id = g.id ORDER BY s.start_time, s.id LIMIT 1) AS first_shot_number,
          (SELECT MIN(s.start_time) FROM shots s WHERE s.segment_id = g.id) AS seg_start
         FROM segments g LEFT JOIN storyboard_scenes ss ON ss.id = g.storyboard_scene_id WHERE g.id = ?`,
      [job.segment_id]
    )
    if (!segRow) return
    failedStart = Number(segRow.seg_start)
    failedLabel = formatSegmentLabel(segRow.segment_number, segRow.scene_number, segRow.first_shot_number, job.shot_id)
  }
  if (!Number.isFinite(failedStart)) return
  const rows = query(
    `SELECT j.id, j.segment_id, s.shot_number, s.transition_in
       FROM video_jobs j JOIN shots s ON s.id = j.shot_id
      WHERE j.status = 'queued' AND j.kind = 'video' AND j.episode_id = ?
        AND s.start_time > ?`,
    [job.episode_id, failedStart]
  )
  const seenSeg = new Set()
  const affected = []
  for (const r of rows) {
    if (r.segment_id) {
      if (seenSeg.has(r.segment_id)) continue
      seenSeg.add(r.segment_id)
      const segFirst = queryOne(
        `SELECT s.shot_number, s.transition_in, g.segment_number, ss.scene_number
          FROM shots s JOIN segments g ON g.id = s.segment_id
          LEFT JOIN storyboard_scenes ss ON ss.id = g.storyboard_scene_id
          WHERE s.segment_id = ? ORDER BY s.start_time, s.id LIMIT 1`,
        [r.segment_id]
      )
      if (segFirst && shouldCarryContinuityToNextShot(segFirst)) {
        affected.push(formatSegmentLabel(segFirst.segment_number, segFirst.scene_number, segFirst.shot_number))
      }
    } else if (shouldCarryContinuityToNextShot(r)) {
      affected.push(`分镜 ${r.shot_number || r.id}`)
    }
  }
  if (!affected.length) return
  recordAlert({
    episodeId: job.episode_id, shotId: Number(job.shot_id) || null, shotNumber: failedRow?.shot_number || '',
    source: 'videoJob', level: 'warn',
    message: `${failedLabel} 出片失败：队列里还有 ${affected.length} 个声明「承接」的出片单元（${affected.join('、')}）将继续出片但拿不到上一单元尾帧，接缝会跳变。建议先重出失败的单元再让后续承接单元出片，或到分镜把受影响首镜的转场改为「切」`,
  })
}

async function runJob(job) {
  const executor = executors.get(job.engine)
  execute(`UPDATE video_jobs SET status = 'running', phase = '准备中', started_at = CURRENT_TIMESTAMP, attempts = attempts + 1 WHERE id = ?`, [job.id])
  if (!executor) {
    finishJob(job.id, { status: 'failed', error: `出片引擎 ${job.engine} 未注册执行器`, phase: '执行器缺失' })
    return
  }
  console.log(`[videoJobs] 开始执行 ${job.engine} job ${job.id.slice(0, 8)}（镜 ${job.shot_id}）`)
  try {
    const result = await executor(job, { updateProgress: (p) => updateJobProgress(job.id, p) })
    if (result?.success && result.url) {
      finishJob(job.id, { status: 'succeeded', resultUrl: result.url, phase: '完成' })
      console.log(`[videoJobs] ✓ job ${job.id.slice(0, 8)}（镜 ${job.shot_id}）→ ${result.url}`)
    } else {
      // L19（2026-10-09）：超时不白扔——云端任务可能仍在跑或已出片（费用已按提交扣）。
      // 此前超时只置失败，taskId 闲置无任何路径再查，偶发慢任务钱片双空。
      // 凭 taskId 登记打捞（24h 窗口、每 5 分钟回查），捞回即自动下载落库回写。
      // 超时与连续查询失败都不能丢已提交任务：两者云端可能已成功或仍在跑。
      // cancelled 是用户显式取消，不能进打捞；普通 FAILED 表示云端确认失败，也不进打捞。
      // 任务在跑期间可能已被内容变更/用户操作联动取消（status 已是 cancelled）：此时云端超时或查询失败
      // 返回 timeout/queryFailure 也不能入打捞，否则 cancelJobsForShots 刚作废完打捞又新增一条 pending 旧片打捞。
      const jobStillActive = queryOne('SELECT status FROM video_jobs WHERE id = ?', [job.id])?.status !== 'cancelled'
      if ((result?.timeout || result?.queryFailure) && result.taskId && jobStillActive && !segmentHasTitleCardsById(job.segment_id)) {
        try {
          const shotRow = queryOne('SELECT shot_number FROM shots WHERE id = ?', [job.shot_id])
          const segLabel = job.segment_id
            ? (() => {
                const g = queryOne(`SELECT g.segment_number, ss.scene_number,
                    (SELECT s.shot_number FROM shots s WHERE s.segment_id = g.id ORDER BY s.start_time, s.id LIMIT 1) AS first_shot_number
                    FROM segments g LEFT JOIN storyboard_scenes ss ON ss.id = g.storyboard_scene_id WHERE g.id = ?`, [job.segment_id])
                return g
                  ? formatSegmentLabel(g.segment_number, g.scene_number, g.first_shot_number, job.shot_id)
                  : `分镜 ${shotRow?.shot_number || job.shot_id}`
              })()
            : `分镜 ${shotRow?.shot_number || job.shot_id}`
          // 段内切（任务#6）：段任务超时转打捞带 segmentId——打捞成功回写 segments
          //（salvageWorker 段级化），镜级 shotId 仍登记（去重键与告警定位用）。
          enqueueSalvage({
            shotId: job.shot_id,
            shotNumber: shotRow?.shot_number || String(job.shot_id),
            episodeId: job.episode_id,
            segmentId: job.segment_id || null,
            taskId: result.taskId,
            url: null,
          })
          const salvageReason = result?.queryFailure ? '查询云端状态连续失败' : '出片等待超时'
          recordAlert({
            episodeId: job.episode_id, shotId: Number(job.shot_id) || null, shotNumber: shotRow?.shot_number || '',
            source: 'videoJob', level: 'warn',
            message: `${segLabel} ${salvageReason}：已登记打捞（24 小时内每 5 分钟自动回查云端），捞回会自动落库；如急需可稍后在卡片上重出`,
          })
        } catch (e) {
          console.warn(`[videoJobs] 超时转打捞登记失败（job ${job.id.slice(0, 8)}，不影响失败标记）:`, e.message)
        }
      }
      // N4：失败后点亮"后续承接镜将无锚"的告警（超时转打捞的场景同样适用——打捞回片前后续镜拿不到锚）
      try { alertQueuedContinuityAfterFailure(job) } catch { /* 告警失败不影响任务状态 */ }
      finishJob(job.id, { status: 'failed', error: result?.error || '出片失败', phase: result?.phase || '失败' })
      console.warn(`[videoJobs] ✗ job ${job.id.slice(0, 8)}（镜 ${job.shot_id}）: ${result?.error || '出片失败'}`)
    }
  } catch (e) {
    finishJob(job.id, { status: 'failed', error: String(e?.message || e).slice(0, 500), phase: '异常' })
    console.warn(`[videoJobs] ✗ job ${job.id.slice(0, 8)}（镜 ${job.shot_id}）异常: ${e?.message || e}`)
  }
}

// ── 重启自愈 ─────────────────────────────────────────────────
// 1) queued 的任务直接重新排队执行；
// 2) running 的任务标记 interrupted，若已拿到云端 taskId 则异步凭 taskId
//    回查 RunningHub：成片已出就下载落盘、回写 shots、任务置 succeeded；
//    还在跑/已失败则保留 interrupted，前端显示"可重新出片"。
export function resumeInterruptedJobs() {
  const queued = query(`SELECT id FROM video_jobs WHERE status = 'queued' AND kind = 'video'`)
  const running = query(`SELECT * FROM video_jobs WHERE status = 'running' AND kind = 'video'`)

  // 集级任务（kind='full'）进程内执行、随服务死亡，无云端 taskId 可找回：
  // 重启即标记 interrupted（真相收口），不进入出片自愈链。
  const deadEpisodeJobs = execute(
    `UPDATE video_jobs SET status = 'interrupted', phase = '服务重启，任务中断', message = '服务重启，任务中断', finished_at = CURRENT_TIMESTAMP
     WHERE status = 'running' AND kind != 'video'`
  )
  if (deadEpisodeJobs.changes) console.log(`[videoJobs] 重启自愈：${deadEpisodeJobs.changes} 个集级任务标记 interrupted`)

  for (const job of running) {
    execute(`UPDATE video_jobs SET status = 'interrupted', phase = '服务重启，任务中断', finished_at = CURRENT_TIMESTAMP WHERE id = ?`, [job.id])
    console.log(`[videoJobs] 重启自愈：job ${job.id.slice(0, 8)}（镜 ${job.shot_id}）标为 interrupted`)
    if (job.provider_task_id) recoverByTaskId(job)
  }
  if (queued.length) {
    console.log(`[videoJobs] 重启自愈：${queued.length} 个排队任务重新入队`)
    setImmediate(kickQueue)
  }
}

async function recoverByTaskId(job) {
  try {
    const q = await queryTaskOutput(job.provider_task_id)
    const urls = (Array.isArray(q?.allResults) ? q.allResults : [])
      .map((r) => String(r?.url || '')).filter(Boolean)
    if (!urls.length) {
      // 2026-10-23：云端还在跑或已失败时，此前直接 return → 成片必丢（段 191 实证）。
      // 改为入打捞队列：salvageWorker 5 分钟轮询按 taskId 重查，找回成片即落盘。
      // （顶部已静态 import enqueueSalvage，无循环依赖。）
      try {
        // 回查期间用户已删片/改内容把任务取消（interrupted → cancelled）：不再登记打捞复活旧片
        if (queryOne('SELECT status FROM video_jobs WHERE id = ?', [job.id])?.status !== 'interrupted') return
        if (segmentHasTitleCardsById(job.segment_id)) {
          console.log(`[videoJobs] 重启自愈：job ${job.id.slice(0, 8)} 含本地字卡拆分段，跳过单任务打捞入队，保留 interrupted 待整段重出`)
          return
        }
        enqueueSalvage({
          shotId: job.shot_id,
          shotNumber: job.shot_number,
          episodeId: job.episode_id,
          segmentId: job.segment_id ?? null,
          taskId: job.provider_task_id,
          url: '',
        })
        console.log(`[videoJobs] 重启自愈：job ${job.id.slice(0, 8)}（镜 ${job.shot_id}）云端暂无结果，已入打捞队列待 5 分钟轮询重查`)
      } catch (salvageErr) {
        console.warn(`[videoJobs] 重启自愈入打捞失败（job ${job.id.slice(0, 8)}，保持 interrupted）:`, salvageErr?.message)
      }
      return
    }
    const finalize = executors.get(`${job.engine}:finalize`)
    if (!finalize) return
    console.log(`[videoJobs] 重启自愈：job ${job.id.slice(0, 8)} 凭云端任务找回 ${urls.length} 个候选成片，尝试落盘`)
    let buf = null
    for (const u of urls) {
      try {
        const b = await insecureDownload(u)
        if (isPlausibleMp4(b)) { buf = b; break }
      } catch {  }
    }
    if (!buf) return
    // 下载成片期间任务可能已被内容变更联动取消（interrupted → cancelled）：落盘与 finalize 前复查状态
    if (queryOne('SELECT status FROM video_jobs WHERE id = ?', [job.id])?.status !== 'interrupted') {
      console.warn(`[videoJobs] 重启自愈回写前任务已被取消（job ${job.id.slice(0, 8)}），放弃写入旧片`)
      return
    }
    const filename = shotVideoRelName(job.shot_id, 'recovered')
    const absRecovered = path.join(uploadsDir, filename)
    fs.mkdirSync(path.dirname(absRecovered), { recursive: true })
    fs.writeFileSync(absRecovered, buf)
    const r = await finalize(job, { localUrl: `${uploadsUrl(filename)}`, cloudUrl: urls[0], buf })
    if (r?.success) {
      execute(`UPDATE video_jobs SET status = 'succeeded', result_url = ?, phase = '重启自愈找回', error = '', finished_at = CURRENT_TIMESTAMP WHERE id = ? AND status != 'cancelled'`, [`${uploadsUrl(filename)}`, job.id])
      console.log(`[videoJobs] ✓ 重启自愈找回成功：镜 ${job.shot_id} → /uploads/${filename}`)
    }
  } catch (e) {
    console.warn(`[videoJobs] 重启自愈回查失败（job ${job.id.slice(0, 8)}，保持 interrupted）:`, e.message)
  }
}
