import { Router } from 'express'
import { config } from '../config.js'
import { uploadsUrl, uploadsDir, composeRelName, serverDir } from '../paths.js'
import path from 'node:path'
import fs from 'node:fs'
import { query, queryOne, execute, transaction } from '../db.js'
import { isAutoBgmCueRow } from '../ai/bgmAutoCue.js'

import { extractBlockingForScene, assembleBlockingPlan } from '../ai/doubao.js'
import { assertScriptConfirmed } from '../ai/guards.js'
import { uploadsUrlToAbs, segmentContentFpById, filterUnreferencedUploadUrls, moveUploadsToTrash, cleanupStaleUploadTempDirs } from '../ai/shared.js'
import { segmentVideoReview } from '../ai/videoReview.js'
import { listAlerts, countUnresolved, resolveAlert, resolveAlertsByShot, resolveAlertsByScene, recordAlert } from '../ai/alerts.js'
import { mergeMasterIntoEpisodeCharacters } from '../characterLibrary.js'
import { measureLoudness, normalizeFinalLoudness, FINAL_TARGET } from '../audioLoudnorm.js'
import { runFfmpeg, probeTailStillness, detectSilences, detectSilencesRms, probeSpeechTailCut } from '../ai/ffmpeg.js'
import { qcVideoFile } from '../ai/qcRender.js'
import { decideSeamDissolve, tailHoldTrimSafe } from '../ai/postHooks.js'
import { isLocalRenderShot } from '../ai/titleCard.js'

const router = Router()

fs.mkdirSync(uploadsDir, { recursive: true })

router.get('/bgm-list', (req, res) => {
  try {
    const bgmDir = path.join(uploadsDir, 'bgm')
    fs.mkdirSync(bgmDir, { recursive: true })
    const files = fs.readdirSync(bgmDir)
      .filter((f) => /\.(mp3|wav|m4a|aac|ogg|flac)$/i.test(f) && fs.statSync(path.join(bgmDir, f)).isFile())
    res.json({ files })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// ── BGM Cue Sheet（2026-10-18 · Skill post-music-sound-design 落地）────────────
// Skill 的核心纪律：音乐不要从第一秒铺满到最后一秒，静默点是设计（某段没有 cue = 静默）。
// 平台只落九列里的可执行子集（进出点/曲目/音量/淡入淡出/备注）；音乐类型、搜索词、
// 情绪强度属设计层文档，不入库。无 cue 的集完全沿用旧的整片单曲循环行为。
function resolveBgmName(name) {
  const raw = String(name || '').trim()
  const base = path.basename(raw)
  if (!base || base !== raw) return ''
  if (!/\.(mp3|wav|m4a|aac|ogg|flac)$/i.test(base)) return ''
  const abs = path.join(uploadsDir, 'bgm', base)
  return fs.existsSync(abs) ? base : ''
}

function loadCues(episodeId) {
  // 只认用户显式保存的 cue（UI 保存 note 恒为空）；历史机器自动写入的 cue 不再劫持合成与对话框。
  // 用户下次保存段落音乐时 PUT 全量覆盖写会顺带把这些历史自动行从库中清掉。
  return query(
    'SELECT cue_no, start_sec, end_sec, file, volume, fade_in_sec, fade_out_sec, note FROM bgm_cues WHERE episode_id = ? ORDER BY cue_no',
    [episodeId],
  ).filter((c) => !isAutoBgmCueRow(c))
}

router.get('/bgm-cues', (req, res) => {
  const episodeId = Number(req.query.episodeId)
  if (!episodeId) return res.status(400).json({ error: 'episodeId 必填' })
  res.json({ cues: loadCues(episodeId) })
})

// 全量覆盖写：cue 表是「这一版编排」，逐条 delta 会让顺序与时间轴对不上。
router.put('/bgm-cues', (req, res) => {
  const episodeId = Number(req.body?.episodeId)
  const raw = Array.isArray(req.body?.cues) ? req.body.cues : []
  if (!episodeId) return res.status(400).json({ error: 'episodeId 必填' })
  if (raw.length > 50) return res.status(400).json({ error: '单集 cue 上限 50 条' })
  const cues = []
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i] || {}
    const start = Math.max(0, Number(c.startSec) || 0)
    const end = Math.max(0, Number(c.endSec) || 0)
    if (!(end > start)) return res.status(400).json({ error: `第 ${i + 1} 条 cue 的结束时间必须晚于开始时间` })
    const file = resolveBgmName(c.file)
    if (!file) return res.status(400).json({ error: `第 ${i + 1} 条 cue 的音乐文件不可用：${String(c.file || '(空)')}` })
    const len = end - start
    cues.push({
      no: i + 1,
      start,
      end,
      file,
      volume: Math.min(1, Math.max(0, Number(c.volume) || 0.22)),
      fadeIn: Math.min(len, Math.max(0, Number(c.fadeInSec) || 0)),
      fadeOut: Math.min(len, Math.max(0, Number(c.fadeOutSec) || 0)),
      note: String(c.note || '').slice(0, 120),
    })
  }
  transaction(() => {
    execute('DELETE FROM bgm_cues WHERE episode_id = ?', [episodeId])
    for (const c of cues) {
      execute(
        'INSERT INTO bgm_cues (episode_id, cue_no, start_sec, end_sec, file, volume, fade_in_sec, fade_out_sec, note) VALUES (?,?,?,?,?,?,?,?,?)',
        [episodeId, c.no, c.start, c.end, c.file, c.volume, c.fadeIn, c.fadeOut, c.note],
      )
    }
  })
  res.json({ success: true, cues: loadCues(episodeId) })
})

router.get('/alerts', (req, res) => {
  try {
    const episodeId = req.query.episodeId != null && req.query.episodeId !== '' ? Number(req.query.episodeId) : null
    const includeResolved = req.query.includeResolved === '1' || req.query.includeResolved === 'true'
    const alerts = listAlerts({ episodeId, includeResolved })
    res.json({ alerts, unresolved: countUnresolved(episodeId) })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

router.post('/alerts/resolve', (req, res) => {
  try {
    const { id, shotId, sceneId, source } = req.body || {}
    if (id != null) {
      const okFlag = resolveAlert(Number(id), 'manual')
      return res.json({ success: okFlag, resolved: okFlag ? 1 : 0, unresolved: countUnresolved() })
    }
    if (shotId != null) {
      const n = resolveAlertsByShot(Number(shotId), 'manual', source ? String(source) : '')
      return res.json({ success: true, resolved: n, unresolved: countUnresolved() })
    }
    if (sceneId != null) {
      const n = resolveAlertsByScene(Number(sceneId), 'manual', source ? String(source) : '')
      return res.json({ success: true, resolved: n, unresolved: countUnresolved() })
    }
    res.status(400).json({ error: '需提供 id（处置单条）、shotId（处置某镜全部）或 sceneId（处置某场全部）' })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

router.get('/video/compositions', (req, res) => {
  const episodeId = Number(req.query.episodeId)
  if (!episodeId) return res.status(400).json({ error: 'episodeId 必填' })
  try {
    const rows = query(
      'SELECT * FROM compose_outputs WHERE episode_id = ? ORDER BY id DESC LIMIT 50',
      [episodeId]
    )
    // 核对「这条合成片生成后，是否已有段被重出/删除」：新记录按版本快照精确比对；
    // 无快照的历史记录用当前段成片文件落盘时间晚于合成时间做确定性判定。
    const curSegs = query(
      `SELECT g.id, g.video_url, g.video_content_fp,
              ('段' || ss.scene_number || '-' || g.segment_number) AS label
         FROM segments g JOIN storyboard_scenes ss ON ss.id = g.storyboard_scene_id
        WHERE ss.episode_id = ?`,
      [episodeId]
    )
    const curById = new Map(curSegs.map((s) => [s.id, s]))
    const segFileMtimeMs = (s) => {
      const abs = uploadsUrlToAbs(s.video_url, uploadsDir)
      if (!abs) return 0
      try { return fs.statSync(abs).mtimeMs } catch { return 0 }
    }
    const compositions = rows.map((row) => {
      let params = {}
      try { params = JSON.parse(row.params_json || '{}') || {} } catch { params = {} }
      const items = Array.isArray(params.items) ? params.items : []
      const hasVersionSnapshot = items.length > 0
      const outdatedLabels = []
      if (hasVersionSnapshot) {
        for (const it of items) {
          const cur = curById.get(it.segmentId)
          if (!cur || cur.video_url !== it.videoUrl
            || (it.videoContentFp && cur.video_content_fp && it.videoContentFp !== cur.video_content_fp)) {
            outdatedLabels.push(cur?.label || it.label || `段ID ${it.segmentId}`)
          }
        }
      } else {
        const createdMs = Date.parse(`${String(row.created_at || '').replace(' ', 'T')}Z`)
        if (Number.isFinite(createdMs)) {
          for (const s of curSegs) {
            if (!s.video_url) continue
            if (segFileMtimeMs(s) > createdMs + 1500) outdatedLabels.push(s.label)
          }
        }
      }
      return {
        ...row,
        hasVersionSnapshot,
        segmentCount: hasVersionSnapshot ? items.length : row.shot_count,
        shotCount: Number.isFinite(Number(params.shotCount)) ? Number(params.shotCount) : null,
        totalSegmentCount: Number(params.totalSegmentCount) || null,
        isPartial: typeof params.isPartial === 'boolean' ? params.isPartial : null,
        missingShotsAtCompose: Array.isArray(params.missingShots) ? params.missingShots : [],
        outdatedLabels,
        outdatedCount: outdatedLabels.length,
        bgmUsed: String(params.bgm || ''),
      }
    })
    res.json({ compositions })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// 删除一条已导出整集（2026-12-29）：删记录行 + 文件移入 _video_trash，
// 与删分镜成片同口径（软删文件、硬删记录），不硬删磁盘文件。
router.delete('/video/compositions/:id', (req, res) => {
  const id = Number(req.params.id)
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'id 必填且为正整数' })
  try {
    const row = queryOne('SELECT id, episode_id, url FROM compose_outputs WHERE id = ?', [id])
    if (!row) return res.status(404).json({ error: '导出记录不存在' })
    execute('DELETE FROM compose_outputs WHERE id = ?', [id])
    // 先删行再判引用：这条记录本身可能就是该文件的唯一引用。
    const movedFiles = moveUploadsToTrash(
      filterUnreferencedUploadUrls([row.url]),
      path.join(serverDir, '..', '_video_trash', `compose_${Date.now()}`),
    )
    res.json({ success: true, id, episodeId: Number(row.episode_id) || null, movedFiles })
  } catch (err) {
    console.error('[删除导出整集失败]', err)
    res.status(500).json({ error: err.message || '删除导出整集失败' })
  }
})

// 各段画幅一致性（2026-12-16）：画幅是项目级设置，做到一半改过项目画幅，旧段会保留旧画幅。
// 归一化按面积最大的段定目标尺寸，其余段缩放后用黑边补齐——竖屏段混进横屏成片就是左右
// 两条黑边，成片能出但画面铺不满，用户自己看不出原因。按探测到的真实宽高比分簇：
// 同画幅不同清晰度的宽高比有偏差（实测 1088×1856 与标准 9:16 差 4.2%），而最接近的两种
// 常用画幅 3:4 与 2:3 也相差 12.5%，取 8% 容差可区分两者。返回 null（一致）或
// { main, off }：main 为段数最多的一簇，off 为画幅不同的段。
function detectAspectMismatch(probes) {
  const TOL = 0.08
  const clusters = []
  for (const p of probes) {
    if (!p.w || !p.h) continue
    const ratio = p.w / p.h
    const hit = clusters.find((c) => Math.abs(ratio / c.ratio - 1) <= TOL)
    if (hit) {
      hit.members.push(p)
      hit.area += p.w * p.h
    } else {
      clusters.push({ ratio, members: [p], area: p.w * p.h })
    }
  }
  if (clusters.length < 2) return null
  clusters.sort((a, b) => (b.members.length - a.members.length) || (b.area - a.area))
  return { main: clusters[0], off: clusters.slice(1).flatMap((c) => c.members) }
}

router.post('/video/compose', async (req, res) => {
  // smoothSameScene 参数废弃（2026-10-08 C 端化）：同场衔接改由分镜逐镜声明的
  // transition_in 派生（见下方 dissolvePlan），老客户端继续传该字段时不报错、不生效。
  const {
    episodeId, fade = true, bgm = '', loudnorm = true,
    // 缺段/过时段/未处置质检错误默认拦截；前端确认后才显式放行。
    allowPartial = false,
    allowQualityIssues = false,
  } = req.body
  if (!episodeId) return res.status(400).json({ error: 'episodeId 必填' })

  let bgmPath = ''
  if (String(bgm || '').trim()) {
    const bgmName = path.basename(String(bgm).trim())
    const cand = path.join(uploadsDir, 'bgm', bgmName)
    if (bgmName !== String(bgm).trim() || !/\.(mp3|wav|m4a|aac|ogg|flac)$/i.test(bgmName) || !fs.existsSync(cand)) {
      return res.status(400).json({ error: `背景音乐「${bgm}」不可用，请重新选择一个有效的音频文件（mp3/wav/m4a 等）后重试` })
    }
    bgmPath = cand
  }

  // BGM 唯一优先级规则：用户显式保存的段落配乐（bgm_cues）优先；为空则完全按请求传入的下拉
  // bgm（空串 = 无 BGM）。绝不自动写 bgm_cues——旧逻辑曾导致选「无 BGM」仍加音乐、清空音乐
  // 后下次合成又复活、409 拦截取消也会偷写配置（2026-12-23 隔离干跑实证）。

  // 段内切（2026-10-13，任务#4）：拼接单元从【镜】改【段】——段内切点已在成片内部，
  // 接缝只剩段边界。transition_in 取段首镜声明（接缝接续语义按段判定，与出片层同根）；
  // shot_number 列以「段N-M」形态输出，下游报错/告警文案零改动。
  const allShots = query(
    `SELECT g.id, ('段' || ss.scene_number || '-' || g.segment_number) AS shot_number,
            g.duration, g.video_url, g.continuity_url, g.video_content_fp, ss.scene_number,
            (SELECT t.transition_in FROM shots t WHERE t.segment_id = g.id ORDER BY t.start_time, t.id LIMIT 1) AS transition_in,
            (SELECT t.action_note FROM shots t WHERE t.segment_id = g.id ORDER BY t.end_time DESC, t.id DESC LIMIT 1) AS tail_action_note,
            (SELECT t.timing_plan_json FROM shots t WHERE t.segment_id = g.id ORDER BY t.end_time DESC, t.id DESC LIMIT 1) AS tail_timing_plan_json,
            (SELECT t.duration FROM shots t WHERE t.segment_id = g.id ORDER BY t.end_time DESC, t.id DESC LIMIT 1) AS tail_duration,
            (SELECT t.dialogue FROM shots t WHERE t.segment_id = g.id ORDER BY t.end_time DESC, t.id DESC LIMIT 1) AS tail_dialogue,
            (SELECT COUNT(*) FROM shots t WHERE t.segment_id = g.id) AS cut_count
     FROM segments g JOIN storyboard_scenes ss ON g.storyboard_scene_id = ss.id
     WHERE ss.episode_id = ?
     ORDER BY ss.scene_number, g.segment_number, g.id`,
    [episodeId]
  )
  // 含本地字卡/静帧的混合段：段视频已由 concatRunsToMp4 按帧精确拼好（实拍子串整数秒不裁尾 + 本地精确帧），
  // 不再按 Σ计划镜长（segments.duration）二次裁切，否则会把整数秒对齐多出来的实拍尾部在导出时砍回去。
  const localRenderSegIds = new Set()
  {
    const segShotRows = query(
      `SELECT t.segment_id, t.characters, t.dialogue, t.human_voice, t.duration, t.action_note, t.frame_url, t.keyframe_url,
              t.script_span, t.description
         FROM shots t JOIN segments g ON g.id = t.segment_id JOIN storyboard_scenes ss ON ss.id = g.storyboard_scene_id
        WHERE ss.episode_id = ? AND t.segment_id IS NOT NULL`,
      [episodeId]
    )
    const bySeg = new Map()
    for (const r of segShotRows) {
      if (!bySeg.has(r.segment_id)) bySeg.set(r.segment_id, [])
      bySeg.get(r.segment_id).push(r)
    }
    for (const [segId, rows] of bySeg.entries()) if (rows.some(isLocalRenderShot)) localRenderSegIds.add(Number(segId))
  }
  const withVideo = allShots.filter((s) => s.video_url && String(s.video_url).trim())
  // missingShots 与下方合成探测（uploadsUrlToAbs 为 null 即报视频文件缺失）同口径：
  // 本地文件已清理的分镜在 409 预检阶段就如实列出，不再等确认导出后才 400 中断。
  const missingShots = allShots
    .filter((s) => !String(s.video_url || '').trim() || !uploadsUrlToAbs(s.video_url, uploadsDir))
    .map((s) => s.shot_number || String(s.id))
  if (!withVideo.length) {
    return res.status(400).json({ error: '还没有已生成的镜头视频，请先出片' })
  }

  // 合成门禁：缺失段会让剧情断层；内容指纹不一致的段会把旧画面混进新剧情。
  // 这里不替用户判断“能不能导出”，但默认要求显式确认 allowPartial 才继续。
  const staleShots = []
  for (const s of withVideo) {
    if (!s.video_content_fp) continue
    const currentFp = segmentContentFpById(s.id)
    if (currentFp && currentFp !== s.video_content_fp) staleShots.push(s.shot_number || String(s.id))
  }
  // 未处置质检错误：黑帧/静止、语义不一致、台词窗异常会直接影响成片可用性。
  // 这里只取自动质检源，不把普通运营告警混进导出门禁。
  // 把真实影响成片可用性的自动质检与降级源纳入 409 确认明细（此前只有前 3 个，导致 cutPointGate /
  // identityQc 待复核项 / prompt-degrade 缺失 / continuityBreak 尾帧断链全部在确认框里隐身）。
  // qcStatus 不重复加入：它与 segments.qc_status 的 degraded/fail 虚拟告警同源，避免一条问题报两遍。
  const QUALITY_GATE_SOURCES = ['qc-render', 'semanticQc', 'audioSyncQc', 'identityQc', 'cutPointGate', 'prompt-degrade', 'continuityBreak']
  const qualityAlerts = query(
    `SELECT id, level, source, shot_number, message
       FROM system_alerts
      WHERE episode_id = ?
        AND IFNULL(resolved_at, '') = ''
        AND level IN ('error', 'warn')
        AND source IN (${QUALITY_GATE_SOURCES.map(() => '?').join(',')})
      ORDER BY
        CASE level WHEN 'error' THEN 0 ELSE 1 END,
        id DESC
      LIMIT 20`,
    [episodeId, ...QUALITY_GATE_SOURCES]
  ).map((r) => ({
    id: r.id,
    level: r.level,
    source: r.source,
    shotNumber: r.shot_number || '',
    message: r.message,
  }))
  // ── QC 完成态检查（2026-11-04）──────────────────────────────────────────
  // 合成门此前只看"有没有告警"——没有告警可能等于"还没查完"或"根本没跑"。
  // 现在读 segments.qc_status：pending = 正在查；空 = 没跑过（存量兼容）。
  // 两类都以虚拟告警条目进 qualityAlerts，用户看到后可选"确认继续合成"。
  const qcStatusRows = query(
    `SELECT g.id, IFNULL(g.qc_status, '') AS qc_status,
            ('段' || ss.scene_number || '-' || g.segment_number) AS shot_number
       FROM segments g
       JOIN storyboard_scenes ss ON ss.id = g.storyboard_scene_id
      WHERE ss.episode_id = ? AND g.video_generated = 1`,
    [Number(episodeId)]
  )
  for (const r of qcStatusRows) {
    if (r.qc_status === 'fail') {
      // 角色身份门实锤（2026-11-07）：逐帧比对发现高置信漂移（新增眉毛/眼内高光/尾巴/
      // 平涂变写实 3D）。默认硬拦，必须重出该段；如人工看片确认是视觉模型误判，
      // 可带显式强制参数继续（与其它质检告警同一个 allowQualityIssues 口子）。
      qualityAlerts.push({
        id: 0, level: 'error', source: 'qc-status', shotNumber: r.shot_number,
        message: `段 ${r.shot_number} 成片质检未通过（qc_status=fail）：存在角色漂移、语义不符、台词尾部硬切或模型自加切镜等硬伤，请查看该段质检提醒并重出；若人工看片确认误判，可显式选择忽略质检结果继续`,
      })
    } else if (r.qc_status === 'pending') {
      qualityAlerts.push({
        id: 0, level: 'warn', source: 'qc-status', shotNumber: r.shot_number,
        message: `段 ${r.shot_number} 质检尚未完成（后台仍在运行），此时合成可能未检出问题`,
      })
    } else if (r.qc_status === 'degraded') {
      qualityAlerts.push({
        id: 0, level: 'warn', source: 'qc-status', shotNumber: r.shot_number,
        message: `段 ${r.shot_number} 质检有项目没有完成（qc_status=degraded），无法确认是否通过；具体原因见该集的质检提醒`,
      })
    } else if (r.qc_status === '' || r.qc_status === 'error') {
      qualityAlerts.push({
        id: 0, level: 'warn', source: 'qc-status', shotNumber: r.shot_number,
        message: r.qc_status === 'error'
          ? `段 ${r.shot_number} 质检管线异常，无法确认是否通过`
          : `段 ${r.shot_number} 质检未运行（旧数据或非标准路径），无法确认是否通过`,
      })
    }
  }
  for (const segment of withVideo) {
    const review = segmentVideoReview(Number(episodeId), segment.id)
    if (review?.status !== 'accepted') qualityAlerts.push({ id: 0, level: 'warn', source: 'video-review', shotNumber: `段${segment.scene_number}-${segment.segment_number}`,
      message: review?.status === 'needs_review' ? '已接受视频的输入发生变化，需要重新看片核对' : review?.status === 'rejected' ? '此视频已标记需要修复，请处理后接受当前版本' : '此视频尚未由用户看片接受；正式合成默认使用已接受版本，检查版可显式继续',
    })
  }
  const hasQualityGate = qualityAlerts.length > 0
  const hasPartialGate = missingShots.length > 0 || staleShots.length > 0
  if ((!allowPartial && hasPartialGate) || (!allowQualityIssues && hasQualityGate)) {
    const reasons = []
    if (hasPartialGate) reasons.push('缺失/过时段')
    if (hasQualityGate) reasons.push('未处置质检告警')
    return res.status(409).json({
      error: `本集存在${reasons.join('、')}，请先处理或确认继续合成`,
      canCompose: false,
      missingShots,
      staleShots,
      qualityAlerts,
    })
  }

  cleanupStaleUploadTempDirs()
  const tmpDir = path.join(uploadsDir, `.compose_tmp_${episodeId}_${Date.now()}`)
  fs.mkdirSync(tmpDir, { recursive: true })
  try {
    const probeMedia = async (f) => {
      const { stderr } = await runFfmpeg(['-hide_banner', '-i', f, '-frames:v', '1', '-f', 'null', '-'])
      const s = String(stderr)
      const dm = s.match(/Duration: ([\d:.]+),/)
      const vm = s.match(/Video:.*?, (\d+)x(\d+)/)
      return {
        duration: dm ? dm[1].split(':').reduce((a, p) => a * 60 + Number(p), 0) : 0,
        w: vm ? Number(vm[1]) : 0,
        h: vm ? Number(vm[2]) : 0,
        hasAudio: /Audio:/.test(s),
      }
    }

    const probes = []
    for (const s of withVideo) {
      const absSrc = uploadsUrlToAbs(s.video_url, uploadsDir)
      if (!absSrc) {
        const shown = String(s.video_url).split('/').pop().split('?')[0]
        return res.status(400).json({ error: `镜头 ${s.shot_number || s.id} 的视频文件缺失（${shown}），请重新生成该镜` })
      }
      probes.push({ s, absSrc, ...(await probeMedia(absSrc)) })
    }
    const target = probes.reduce((best, p) => (p.w * p.h > best.w * best.h ? p : best), { w: 0, h: 0 })
    if (!target.w) return res.status(400).json({ error: '无法读取镜头视频信息（分辨率探测失败）' })
    // 画幅不一致只报不拦：合成照常进行（少数派段被黑边补齐），结果在合成成功后记提醒。
    const aspectMismatch = detectAspectMismatch(probes)

    // 段末定格保护的两个旋钮（config.video，env 可覆盖）：最少保留多少秒定格、
    // 判定"还在动"的帧差阈值。
    const holdMin = Number(config.video?.segmentHoldMin) || 1
    const holdMad = Number(config.video?.segmentHoldMad) || 1.2
    const peakCeilingRaw = Number(config.video?.composeShotPeakCeiling)
    const peakCeiling = Number.isFinite(peakCeilingRaw) ? peakCeilingRaw : -2
    const perShotLoud = { applied: 0, skipped: 0 }
    const DEFAULT_FADE = 0.5
    // 同场切镜短叠化时长（transition_in 声明承接/匹配时生效，见下方 dissolvePlan）：
    const SAME_SCENE_FADE = 0.3

    // ── 先算接缝接续方案（纯内存决策，不依赖转码产物）──
    // M1 缺镜不跨接 + S1 跨场尊重声明 + L22 锚状态双查：与出片层 shouldCarryContinuityToNextShot 同源。
    const withVideoIds = new Set(withVideo.map((s) => s.id))
    const timelinePos = new Map(allShots.map((s, idx) => [s.id, idx]))
    const gapCuts = []
    const unanchoredCuts = []
    const dissolvePlan = []
    for (let i = 1; i < probes.length; i++) {
      const cur = probes[i].s
      const curPos = timelinePos.get(cur.id)
      const prevTimelineShot = curPos > 0 ? allShots[curPos - 1] : null
      const seamAcrossGap = !prevTimelineShot || !withVideoIds.has(prevTimelineShot.id)
      const decision = decideSeamDissolve(cur, { fade, seamAcrossGap, defaultFade: DEFAULT_FADE, sameSceneFade: SAME_SCENE_FADE })
      if (decision.degraded === 'gap') gapCuts.push(cur.shot_number || String(cur.id))
      if (decision.degraded === 'unanchored') unanchoredCuts.push(cur.shot_number || String(cur.id))
      dissolvePlan.push({ dissolve: decision.dissolve, fade: decision.fadeSec })
    }
    if (gapCuts.length) {
      recordAlert({
        episodeId: Number(episodeId), shotId: null, shotNumber: '',
        source: 'compose', level: 'warn',
        message: `本集有 ${missingShots.length} 个镜头未出片（${missingShots.join('、')}），${gapCuts.length} 处接缝（镜 ${gapCuts.join('、')} 前）已降级为硬切——承接叠化不会跨缺镜错配；补出所缺镜头后重新合成即可恢复`,
      })
    }
    if (unanchoredCuts.length) {
      recordAlert({
        episodeId: Number(episodeId), shotId: null, shotNumber: '',
        source: 'compose', level: 'warn',
        message: `${unanchoredCuts.length} 处声明承接的接缝（镜 ${unanchoredCuts.join('、')} 前）其成片实际未使用尾帧锚（出片时上一镜未就绪或旧版出片），已按硬切拼接——对无连续性的两段画面叠化会产生鬼影；重出对应镜头后重新合成即可恢复软接续`,
      })
    }
    const dissolveCount = dissolvePlan.filter((p) => p.dissolve).length
    const cutCount = dissolvePlan.length - dissolveCount
    const useChain = dissolveCount > 0

    // ── 逐段预算切点帧数与峰值衰减（纯探测，不先转码视频）──
    // 帧对齐：exactDur = targetFrames / 24，使音频裁剪长度与视频帧数严格相等，
    // 消除旧版「-t + -shortest + AAC 帧填充」导致的视频被音频帧尾提前砍帧与容器时长漂移。
    const seamFadeOutSec = Math.min(0.2, Math.max(0.01, Number(config.video?.composeSeamAudioFadeSec) || 0.06))
    const segNormSpecs = new Array(probes.length)
    let normCursor = 0
    const prepareSpec = async () => {
      while (normCursor < probes.length) {
        const i = normCursor++
        const p = probes[i]
        const targetDuration = localRenderSegIds.has(Number(p.s.id))
          ? (p.duration || Math.max(0.1, Number(p.s.duration) || 0.1))
          : Math.max(0.1, Number(p.s.duration) || p.duration || 0.1)
        let holdCut = targetDuration
        const tailShot = { duration: p.s.tail_duration, timing_plan_json: p.s.tail_timing_plan_json, dialogue: p.s.tail_dialogue, action_note: p.s.tail_action_note }
        if (tailHoldTrimSafe(tailShot) && p.duration > targetDuration + 0.01) {
          const still = await probeTailStillness(p.absSrc, { madThreshold: holdMad })
          if (still && still.frameCount > 0) {
            const fps = still.frameCount / p.duration
            const holdStart = still.startFrame / fps
            holdCut = Math.min(p.duration, Math.max(targetDuration, holdStart + holdMin))
          } else {
            holdCut = p.duration
          }
        } else if (p.hasAudio && p.duration > targetDuration + 0.01) {
          const tail = await probeSpeechTailCut(p.absSrc, targetDuration, {
            sourceDuration: p.duration,
            maxExtra: config.video?.composeSpeechTailMaxExtra,
            tailPad: config.video?.composeSpeechTailPad,
          })
          if (tail?.holdCut > targetDuration) holdCut = Math.min(p.duration, Number(tail.holdCut))
        }
        const targetFrames = Math.max(1, Math.round(holdCut * 24))
        const exactDur = Math.round((targetFrames / 24) * 1000000) / 1000000
        const gains = []
        if (loudnorm && p.hasAudio) {
          const lm = await measureLoudness(p.absSrc, FINAL_TARGET)
          const tp = lm ? Number(lm.tp) : NaN
          if (Number.isFinite(tp)) {
            const gainDb = Math.min(0, peakCeiling - tp)
            if (gainDb < -0.05) {
              gains.push(`volume=${gainDb.toFixed(2)}dB`)
              perShotLoud.applied++
            } else {
              perShotLoud.skipped++
            }
          } else {
            perShotLoud.skipped++
          }
        }
        const fadeInSec = Math.min(0.012, exactDur / 4)
        const fadeOutDur = Math.min(seamFadeOutSec, exactDur / 4)
        const fadeOutStart = Math.max(0, exactDur - fadeOutDur)
        segNormSpecs[i] = { targetFrames, exactDur, gains, fadeInSec, fadeOutDur, fadeOutStart }
      }
    }
    const SPEC_CONCURRENCY = 3
    await Promise.all(Array.from({ length: Math.min(SPEC_CONCURRENCY, probes.length) }, prepareSpec))
    const normDurations = segNormSpecs.map((s) => s.exactDur)

    const outName = composeRelName(episodeId)
    const outPath = path.join(uploadsDir, outName)
    fs.mkdirSync(path.dirname(outPath), { recursive: true })
    const encodePreset = String(config.video?.composeX264Preset || 'medium')
    const normList = new Array(probes.length)
    const audioFilterForSpec = (spec) => [
      ...spec.gains,
      'apad',
      `atrim=start=0:end=${spec.exactDur.toFixed(6)}`,
      'asetpts=PTS-STARTPTS',
      `afade=t=in:st=0:d=${spec.fadeInSec.toFixed(4)}`,
      `afade=t=out:st=${spec.fadeOutStart.toFixed(4)}:d=${spec.fadeOutDur.toFixed(4)}`,
    ].join(',')

    let finalSeconds = 0
    // 每段在成片实际时间轴上的起点（秒）；叠化会扣减重叠时长，硬切严格按 exactDur 累加。
    const actualStarts = []
    actualStarts[0] = 0

    if (useChain) {
      // 叠化路径：仍先逐段归一化到临时文件，但同样用帧精确 trim + setpts（不用 -shortest），避免切片黑帧与时长漂移。
      const NORM_CONCURRENCY = 3
      let tc = 0
      const normalizeOne = async () => {
        while (tc < probes.length) {
          const i = tc++
          const p = probes[i]
          const spec = segNormSpecs[i]
          const normPath = path.join(tmpDir, `${p.s.id}.mp4`)
          const audioMap = p.hasAudio ? ['-map', '0:v:0', '-map', '0:a:0'] : ['-map', '0:v:0', '-map', '1:a:0']
          await runFfmpeg([
            '-y', '-i', p.absSrc, '-f', 'lavfi', '-t', '600', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000',
            ...audioMap,
            '-vf', `scale=${target.w}:${target.h}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${target.w}:${target.h}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,fps=24,trim=start_frame=0:end_frame=${spec.targetFrames},setpts=N/(24*TB)`,
            '-c:v', 'libx264', '-preset', encodePreset, '-crf', '18', '-r', '24', '-pix_fmt', 'yuv420p', '-video_track_timescale', '12288',
            '-af', audioFilterForSpec(spec),
            '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2',
            '-movflags', '+faststart',
            normPath,
          ])
          normList[i] = normPath
        }
      }
      await Promise.all(Array.from({ length: Math.min(NORM_CONCURRENCY, probes.length) }, normalizeOne))

      const durations = normDurations
      const vChain = []
      const aChain = []
      for (let i = 0; i < normList.length; i++) {
        vChain.push(`[${i}:v]settb=AVTB,setpts=PTS-STARTPTS[vi${i}]`)
        aChain.push(`[${i}:a]asettb=AVTB,asetpts=PTS-STARTPTS[ai${i}]`)
      }
      let vLast = '[vi0]'
      let aLast = '[ai0]'
      let acc = durations[0] || 0
      for (let i = 1; i < normList.length; i++) {
        const tag = `j${i}`
        const plan = dissolvePlan[i - 1]
        if (plan.dissolve) {
          const fadeDur = plan.fade
          const offset = Math.max(0, acc - fadeDur)
          actualStarts[i] = offset
          vChain.push(`${vLast}[vi${i}]xfade=transition=fade:duration=${fadeDur}:offset=${offset.toFixed(3)}[v${tag}]`)
          aChain.push(`${aLast}[ai${i}]acrossfade=d=${fadeDur}[a${tag}]`)
          acc = acc + durations[i] - fadeDur
        } else {
          actualStarts[i] = acc
          vChain.push(`${vLast}[vi${i}]concat=n=2:v=1:a=0[v${tag}]`)
          aChain.push(`${aLast}[ai${i}]concat=n=2:v=0:a=1[a${tag}]`)
          acc = acc + durations[i]
        }
        vLast = `[v${tag}]`
        aLast = `[a${tag}]`
      }
      const args = ['-y']
      for (const p of normList) args.push('-i', p)
      args.push(
        '-filter_complex', [...vChain, ...aChain].join(';'),
        '-map', vLast, '-map', aLast,
        '-c:v', 'libx264', '-preset', encodePreset, '-crf', '18', '-r', '24', '-pix_fmt', 'yuv420p', '-video_track_timescale', '12288',
        '-c:a', 'aac', '-b:a', '160k', '-ar', '48000',
        '-movflags', '+faststart',
        outPath,
      )
      await runFfmpeg(args)
      finalSeconds = (await probeMedia(outPath)).duration || acc
    } else {
      // 硬切单遍精确合成（2026-12-27 治本）：旧版「normalizeOne 逐段 veryfast crf20 转码 + concat -c:v copy
      // 只重排音频不重排视频 PTS」把 AAC 帧填充算进了下一段视频 PTS 偏移（实测接缝出现 76ms 帧间空洞、
      // 首帧偏移 +0.02s、avg_frame_rate 变 23.97），且 veryfast 掉码率损画质。
      // 现改为源片直接进 concat 滤镜一次编码（crf 18 medium，画质更好且无中间重编码往返）：
      // 每段视频 trim 到精确 targetFrames + setpts=N/(24*TB)，音频 apad+atrim 到同一 exactDur，
      // 再 concat=n 拼接，保证全程严格 CFR 24、零时间洞、音画等长。
      const args = ['-y']
      for (const p of probes) args.push('-i', p.absSrc)
      const silenceInputIdx = probes.length
      const totalAudioSec = normDurations.reduce((a, b) => a + b, 0) + 1
      args.push('-f', 'lavfi', '-t', totalAudioSec.toFixed(3), '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000')
      const fc = []
      for (let i = 0; i < probes.length; i++) {
        const spec = segNormSpecs[i]
        fc.push(`[${i}:v]scale=${target.w}:${target.h}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${target.w}:${target.h}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,fps=24,trim=start_frame=0:end_frame=${spec.targetFrames},setpts=N/(24*TB)[vi${i}]`)
        const aIdx = probes[i].hasAudio ? i : silenceInputIdx
        fc.push(`[${aIdx}:a]aresample=48000,${audioFilterForSpec(spec)}[ai${i}]`)
        if (i > 0) actualStarts[i] = Number((actualStarts[i - 1] + normDurations[i - 1]).toFixed(6))
      }
      const concatInputs = probes.map((_, i) => `[vi${i}][ai${i}]`).join('')
      fc.push(`${concatInputs}concat=n=${probes.length}:v=1:a=1[vout][aout]`)
      args.push(
        '-filter_complex', fc.join(';'),
        '-map', '[vout]', '-map', '[aout]',
        '-c:v', 'libx264', '-preset', encodePreset, '-crf', '18', '-r', '24', '-pix_fmt', 'yuv420p', '-video_track_timescale', '12288',
        '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2',
        '-movflags', '+faststart',
        outPath,
      )
      await runFfmpeg(args)
      finalSeconds = (await probeMedia(outPath)).duration || normDurations.reduce((a, b) => a + b, 0)
    }

    let bgmUsed = ''
    // Cue 编排优先（Skill：音乐不要从第一秒铺满到最后一秒，无 cue 的区段就是静默）。
    // 每条 cue 独立循环取一段、按音量/淡入淡出整形、延时到自己的起点，最后与对白轨混音。
    // 没有任何有效 cue 时退回旧的「整片单曲循环」——旧行为完全不变。
    const cuePlan = loadCues(Number(episodeId))
      .map((c) => ({ ...c, abs: path.join(uploadsDir, 'bgm', c.file) }))
      .filter((c) => {
        if (fs.existsSync(c.abs)) return true
        console.warn(`[/generate/video/compose] cue ${c.cue_no} 的音乐文件缺失，已跳过: ${c.file}`)
        return false
      })
    if (cuePlan.length) {
      const total = finalSeconds || 30
      // 分镜时间轴（前端按段边界算出的 cue 坐标）→ 成片时间轴。
      // 无叠化时两轴一致；有叠化时按每段实际起点平移，段内偏移保留。
      // 两个坐标系必须分清：
      //   planStarts = 分镜轴（前端写 cue 时用的坐标，按分镜时长累计）→ 只用于**定位 cue 属于哪一段**；
      //   actualStarts = 成片实际轴（叠化扣减 + 源片不足 target 时长）→ 用于给出该段在成片里的真实起点。
      // 混用会错位：实测 ep7 段9 分镜起点 37，但源片只有 4.4s、且前面 3 处叠化，
      // 真实起点 36.7——按分镜轴找段、按实际轴落点是唯一正确组合。
      const planStarts = []
      let accPlan = 0
      for (const p of probes) {
        planStarts.push(accPlan)
        accPlan += Math.max(0.1, Number(p.s.duration) || Number(p.duration) || 0.1)
      }
      const axisStarts = planStarts.map((v, i) => (actualStarts.length ? actualStarts[i] : v))
      const mapToFilm = (sec) => {
        let idx = 0
        for (let i = 0; i < planStarts.length; i++) if (sec >= planStarts[i] - 0.01) idx = i
        return (axisStarts[idx] ?? 0) + Math.max(0, sec - planStarts[idx])
      }
      const tmpMix = path.join(tmpDir, 'mix.mp4')
      const args = ['-y', '-i', outPath]
      const chains = []
      const mix = ['[0:a]']
      cuePlan.forEach((c, i) => {
        args.push('-stream_loop', '-1', '-i', c.abs)
        const start = Math.max(0, Math.min(mapToFilm(Number(c.start_sec) || 0), total))
        const end = Math.max(start + 0.1, Math.min(mapToFilm(Number(c.end_sec) || 0), total))
        const len = Math.max(0.1, end - start)
        const gain = Math.min(1, Math.max(0, Number(c.volume) || 0.22))
        const fi = Math.min(len, Math.max(0, Number(c.fade_in_sec) || 0))
        const fo = Math.min(len, Math.max(0, Number(c.fade_out_sec) || 0))
        const f = [`atrim=0:${len.toFixed(3)}`, 'asetpts=PTS-STARTPTS', `volume=${gain.toFixed(3)}`]
        if (fi > 0) f.push(`afade=t=in:st=0:d=${fi.toFixed(3)}`)
        if (fo > 0) f.push(`afade=t=out:st=${Math.max(0, len - fo).toFixed(3)}:d=${fo.toFixed(3)}`)
        f.push(`adelay=${Math.round(start * 1000)}:all=1`)
        chains.push(`[${i + 1}:a]${f.join(',')}[c${i}]`)
        mix.push(`[c${i}]`)
      })
      chains.push(`${mix.join('')}amix=inputs=${mix.length}:duration=first:normalize=0[aout]`)
      args.push(
        '-filter_complex', chains.join(';'),
        '-map', '0:v', '-map', '[aout]',
        '-t', String(total),
        '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k', '-ar', '48000',
        '-movflags', '+faststart',
        tmpMix,
      )
      await runFfmpeg(args)
      fs.copyFileSync(tmpMix, outPath)
      bgmUsed = [...new Set(cuePlan.map((c) => c.file))].join('、')
    } else if (bgmPath) {
      const total = finalSeconds || 30
      const tmpMix = path.join(tmpDir, 'mix.mp4')
      await runFfmpeg([
        '-y',
        '-i', outPath,
        '-stream_loop', '-1', '-i', bgmPath,
        '-filter_complex',
        `[1:a]volume=0.22,afade=t=out:st=${Math.max(0, total - 2).toFixed(2)}:d=2[bg];` +
        `[0:a][bg]amix=inputs=2:duration=first:normalize=0[aout]`,
        '-map', '0:v', '-map', '[aout]',
        '-t', String(total),
        '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k', '-ar', '48000',
        '-movflags', '+faststart',
        tmpMix,
      ])
      fs.copyFileSync(tmpMix, outPath)
      bgmUsed = path.basename(bgmPath)
    }

    let loudFinal = { applied: false, reason: 'off' }
    if (loudnorm) {
      loudFinal = await normalizeFinalLoudness(outPath, tmpDir, {
        target: FINAL_TARGET,
        lra: Number(config.video?.finalLoudnormLra) || 20,
      })
    }

    // 新成片已完整产出：把上一轮合成验收/静音提醒归档为过期（#previous-run，不冒充用户手动处置），
    // 避免修好重出后仍挂着旧成片的「最终成片黑帧/静音」提醒。仅归档 compose-qc / silentGap——
    // 本轮更早写入的 compose 接缝提醒不在此列，避免把本轮刚记的提醒抹掉。
    execute(
      `UPDATE system_alerts SET resolved_at = ?
       WHERE episode_id = ? AND (resolved_at IS NULL OR resolved_at = '') AND source IN ('compose-qc', 'silentGap')`,
      [`${new Date().toISOString()} #previous-run`, Number(episodeId)],
    )

    // 死寂检测（2026-10-19 ep32 实测）：H3 源视频在段末定格时会连带停掉声音
    //（seg177/178/179 的静音全落在定格区，最长 1.46s），而本平台 BGM 需用户手工编排
    //（全库 bgm_cues 0 条）——没配就是纯死寂。平台改不了 H3 音轨，至少让它在合成结果里被看见：
    // 落一条告警 + 把区间回给前端，用户才能知道"该去配音乐了"。检测点在 BGM 混音之后，
    // 配了音乐的集不会误报。
    // 死寂检测（2026-12-27 改滑动 RMS 窗）：单段 silencedetect 会被 0.05s 的小声响切断漏报，
    // 先用滑窗均方能量检测（config 可调窗口/阈值），探测失败回退旧 silencedetect。
    const rmsSilences = await detectSilencesRms(outPath, {
      minDur: 0.8,
      windowSec: config.video?.composeSilenceRmsWindowSec,
      thresholdDb: config.video?.composeSilenceRmsThresholdDb,
    })
    const longSilences = (rmsSilences ?? await detectSilences(outPath, { minDur: 0.8 })).filter((s) => s.dur >= 0.8)
    if (longSilences.length) {
      const desc = longSilences.map((s) => `${s.start.toFixed(1)}~${s.end.toFixed(1)}s(${s.dur.toFixed(1)}s)`).join('、')
      recordAlert({
        episodeId: Number(episodeId),
        level: 'warn',
        source: 'silentGap',
        message: `成片有 ${longSilences.length} 处超过 0.8s 的无声音区间：${desc}。H3 在段末定格时会连带停掉声音，而本集未编排背景音乐导致无垫底——请到合成页配置 BGM，或缩短段末定格时长`,
        detail: JSON.stringify(longSilences).slice(0, 1000),
      })
    }

    // ── 最终文件验收（2026-11-04）──────────────────────────────────────────
    // 段级 QC 在出片后跑，但合成还会经过裁时/转码/叠化/混音/重编码——这些步骤可能引入
    // 新问题（叠化鬼影、时长漂移、音轨丢失、编码损坏）。合成后再跑一次技术验收。
    const finalProbe = await probeMedia(outPath)
    const finalQcResult = await qcVideoFile(outPath)
    // 无条件时间戳不变式验收（2026-12-27）：逐帧读取实际 PTS，任何相邻帧间隔偏离标准帧周期超 4ms
    // 都直接落 compose-qc 提醒（不再只比对总时长 1s 容差而漏掉接缝处 76ms 卡顿洞）。
    try {
      const { stderr: showLog } = await runFfmpeg(['-hide_banner', '-nostats', '-i', outPath, '-map', '0:v:0', '-an', '-vf', 'showinfo', '-frames:v', '10000', '-f', 'null', '-'])
      const ptsList = [...String(showLog || '').matchAll(/pts_time:([\d.]+)/g)].map((m) => Number(m[1])).filter(Number.isFinite)
      const expectedStep = 1 / 24
      const holes = []
      for (let i = 1; i < ptsList.length; i++) {
        const step = ptsList[i] - ptsList[i - 1]
        if (Math.abs(step - expectedStep) > 0.004) holes.push(`第 ${i} 帧处间隔 ${(step * 1000).toFixed(1)}ms（${ptsList[i - 1].toFixed(3)}s→${ptsList[i].toFixed(3)}s）`)
      }
      if (holes.length || (ptsList.length && ptsList[0] > 0.04)) {
        finalQcResult.alerts.push({
          level: 'warn',
          message: `最终成片视频时间轴存在 ${holes.length} 处帧间隔不均${ptsList.length && ptsList[0] > 0.04 ? `、首帧偏移 ${(ptsList[0] * 1000).toFixed(1)}ms` : ''}：${holes.slice(0, 3).join('；')}（可能影响接缝流畅度，请重新合成）`,
        })
      }
    } catch (e) {
      console.warn('[/generate/video/compose] PTS 不变式探测异常（不影响合成结果）:', e.message)
    }
    const finalQcAlertCount = finalQcResult.alerts.length
    // 实际时长 vs 计划时长（叠化会扣减、源片不足会缩短——超 1s 偏差值得关注）
    if (finalProbe.duration > 0 && Math.abs(finalProbe.duration - finalSeconds) > 1) {
      const drift = (finalProbe.duration - finalSeconds).toFixed(1)
      recordAlert({
        episodeId: Number(episodeId), level: 'warn', source: 'compose-qc',
        message: `最终成片时长 ${finalProbe.duration.toFixed(1)}s 与计划 ${finalSeconds.toFixed(1)}s 偏差 ${drift}s（可能由叠化扣减/源片时长不足导致）`,
      })
      finalQcResult.alerts.push({ level: 'warn', message: `时长偏差 ${drift}s` })
    }
    // 最终文件的黑帧/冻结/音量告警落库
    for (const a of finalQcResult.alerts) {
      recordAlert({
        episodeId: Number(episodeId), level: a.level || 'warn', source: 'compose-qc',
        message: `最终成片验收：${a.message}`,
        detail: finalQcResult.detail.slice(0, 2000),
      })
    }
    // 无音频轨
    if (!finalProbe.hasAudio) {
      recordAlert({
        episodeId: Number(episodeId), level: 'warn', source: 'compose-qc',
        message: '最终成片无音频轨（混音/重编码可能丢失了音轨）',
      })
    }
    // 各段画幅不一致（检测见 detectAspectMismatch）
    if (aspectMismatch) {
      const label = (p) => `${p.s.shot_number || p.s.id}（${p.w}×${p.h}）`
      recordAlert({
        episodeId: Number(episodeId), level: 'warn', source: 'compose-qc',
        detail: 'code=COMPOSE_ASPECT_MISMATCH',
        message: `成片各段画幅不一致：${aspectMismatch.off.map(label).join('、')} 这 ${aspectMismatch.off.length} 段的画幅与其余 ${aspectMismatch.main.members.length} 段不同，拼接后画面不会铺满、会出现黑边。请把项目画幅统一后重新生成这几段，再重新合成`,
      })
    }

    // 段版本快照：记录本次合成实际拼入的每一条段成片地址与内容指纹，供历史记录核对「含旧版段」。
    const composeItems = probes.map((p, i) => ({
      segmentId: p.s.id,
      label: p.s.shot_number,
      videoUrl: p.s.video_url,
      videoContentFp: p.s.video_content_fp || '',
      duration: Math.round((normDurations[i] || 0) * 100) / 100,
      startSec: Math.round((actualStarts[i] ?? 0) * 1000) / 1000,
      cuts: Math.max(1, Number(p.s.cut_count) || 1),
    }))
    const shotCutCount = composeItems.reduce((n, it) => n + it.cuts, 0)
    const isPartial = missingShots.length > 0

    const composeRow = execute(
      `INSERT INTO compose_outputs (episode_id, url, shot_count, total_seconds, params_json)
       VALUES (?, ?, ?, ?, ?)`,
      [Number(episodeId), `${uploadsUrl(outName)}`, shotCutCount, Math.round(finalSeconds * 10) / 10,
        JSON.stringify({
          fade, bgm: bgmUsed, cues: cuePlan.length, loudnorm,
          segmentCount: normList.length, shotCount: shotCutCount,
          totalSegmentCount: allShots.length, isPartial, missingShots,
          items: composeItems,
        })]
    )

    res.json({
      success: true,
      url: `${uploadsUrl(outName)}`,
      composeId: Number(composeRow.lastInsertRowid),
      shotCount: shotCutCount,
      segmentCount: normList.length,
      totalSegmentCount: allShots.length,
      isPartial,
      totalSeconds: Math.round(finalSeconds * 10) / 10,
      fade: dissolveCount > 0,
      transitions: {
        policy: fade === false ? 'hard-cut' : fade === 'all' ? 'all-dissolve' : 'smart',
        dissolveCount,
        cutCount,
        dissolveSeconds: dissolvePlan.filter((p) => p.dissolve).map((p) => p.fade),
      },
      bgmUsed,
      silences: longSilences,
      cues: cuePlan.length,
      loudnorm: loudnorm ? {
        perShotMode: 'peak-ceiling',
        perShotPeakCeilingDb: peakCeiling,
        finalTarget: FINAL_TARGET,
        finalLra: Number(config.video?.finalLoudnormLra) || 20,
        perShot: perShotLoud,
        final: loudFinal,
      } : null,
      resolution: `${target.w}x${target.h}`,
      canCompose: true,
      missingShots,
      staleShots,
      qualityAlerts,
      gapCuts,
      totalShots: shotCutCount,
      // 最终文件验收（2026-11-04）：合成后技术检查结果
      finalQc: {
        actualDuration: Math.round((finalProbe.duration || 0) * 10) / 10,
        plannedDuration: Math.round(finalSeconds * 10) / 10,
        resolution: finalProbe.w && finalProbe.h ? `${finalProbe.w}x${finalProbe.h}` : '',
        hasAudio: finalProbe.hasAudio,
        // 画幅不一致与「无音频轨」同样逐条落库（source=compose-qc），计数口径保持一致。
        alerts: finalQcResult.alerts.length + (finalProbe.hasAudio ? 0 : 1) + (aspectMismatch ? 1 : 0),
        messages: [
          ...finalQcResult.alerts.slice(0, 5).map((a) => a.message),
          ...(!finalProbe.hasAudio ? ['最终成片无音频轨'] : []),
          ...(aspectMismatch ? ['部分段画幅与主画幅不一致（已加黑边补齐）'] : []),
        ],
      },
    })
  } catch (err) {
    console.error('[/generate/video/compose] error:', err.message)
    res.status(500).json({ error: `成片合成失败：${err.message}` })
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {  }
  }
})

router.post('/continuity-frame', async (req, res) => {
  // 已停用接力锚：出片参考只喂角色/场景/道具/分镜图，不再消费 continuity_url，
  // 本写入接口一并停用。镜头衔接由出片流程内部承担（尾帧软接续 / 视频续写）。
  return res.status(410).json({
    error: '该接口已停用：镜头衔接由出片流程自动处理，无需单独提交衔接帧。',
    deprecated: true,
  })
})

router.post('/blocking', async (req, res) => {
  const { shotId, sceneId } = req.body
  if (!shotId && !sceneId) return res.status(400).json({ error: 'shotId 或 sceneId 必填' })

  const scene = sceneId
    ? queryOne('SELECT * FROM storyboard_scenes WHERE id = ?', [Number(sceneId)])
    : queryOne(
        'SELECT ss.* FROM shots s JOIN storyboard_scenes ss ON s.storyboard_scene_id = ss.id WHERE s.id = ?',
        [Number(shotId)]
      )
  if (!scene) return res.status(404).json({ error: '场次不存在' })
  try {
    assertScriptConfirmed(scene.episode_id)
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message })
  }

  const shotRows = query('SELECT * FROM shots WHERE storyboard_scene_id = ? ORDER BY start_time, id', [scene.id])
  if (!shotRows.length) return res.status(400).json({ error: '该场次没有镜头' })

  const sceneAsset = queryOne(
    'SELECT title, summary, prop_names FROM scenes WHERE episode_id = ? AND title = ?',
    [scene.episode_id, scene.title]
  )
  let scenePropNames = []
  try { scenePropNames = JSON.parse(sceneAsset?.prop_names || '[]') } catch { scenePropNames = [] }

  const characters = mergeMasterIntoEpisodeCharacters(
    query('SELECT name, description, project_character_id FROM characters WHERE episode_id = ?', [scene.episode_id])
  )

  const dialogueTextOf = (d) => {
    try {
      const obj = typeof d === 'string' ? JSON.parse(d) : d
      if (!obj) return ''
      const list = Array.isArray(obj) ? obj : [obj]
      return list
        .map((x) => [x?.character, x?.text].filter(Boolean).join('：'))
        .filter(Boolean)
        .join('；')
    } catch {
      return typeof d === 'string' ? d : ''
    }
  }

  const shotsForAI = shotRows.map((s) => ({
    shotNumber: s.shot_number,
    description: s.description || '',
    actionNote: s.action_note || '',
    dialogueText: dialogueTextOf(s.dialogue),
    characters: JSON.parse(s.characters || '[]'),
    propAssets: JSON.parse(s.prop_assets || '[]'),
    finalFrame: s.final_frame || '',
  }))

  try {
    const result = await extractBlockingForScene(
      { title: scene.title, description: sceneAsset?.summary || '', propNames: scenePropNames },
      shotsForAI,
      { characters }
    )
    const sceneLayout = result.sceneLayout || { description: '', walls: [], furniture: [] }
    const updated = []
    shotRows.forEach((s, i) => {
      const shotPlan = (result.shots || [])[i]
      if (!shotPlan) return
      const plan = assembleBlockingPlan(shotPlan, sceneLayout)
      execute('UPDATE shots SET blocking_plan = ? WHERE id = ?', [JSON.stringify(plan), s.id])
      updated.push({ shotId: s.id, shotNumber: s.shot_number, plan })
    })
    if (!updated.length) throw new Error('AI 未返回任何镜头的站位调度')
    console.log(`[/generate/blocking] 场次「${scene.title}」整场重排完成：${updated.length}/${shotRows.length} 镜`)
    res.json({ success: true, sceneId: scene.id, sceneTitle: scene.title, updated })
  } catch (err) {
    console.error('[/generate/blocking] error:', err)
    res.status(500).json({ error: err.message })
  }
})

export default router
