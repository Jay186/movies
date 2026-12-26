// 出片后质检门禁（2026-10-23 P1）：POST /api/episodes/:id/qc-render
// 对该集已成功成片跑 ffmpeg 三段：blackdetect(黑帧) / freezedetect(静止段) / volumedetect(静音)
// 结果落 system_alerts（source='qc-render'），不新表。异步跑不阻塞 HTTP。
//
// 2026-10-23 复查改：检测与落库已抽到 ai/qcRender.js —— 出片成功后自动跑同一套判据，
// 避免「HTTP 端点」与「出片后自动跑」两套口径对本条成片给出不同结论。
import { Router } from 'express'
import { query } from '../db.js'
import { qcVideoFile, recordQcAlerts, resolveLocalAbsPath, hasUnresolvedQcAlert, QC_ALERT_SOURCE } from '../ai/qcRender.js'
import { existsSync } from 'node:fs'

const router = Router()

async function qcOneShot(job, episodeId) {
  const absPath = resolveLocalAbsPath(job.result_url)
  if (!absPath || !existsSync(absPath)) {
    return { skipped: true, reason: 'result_url 非本地成片或文件不存在' }
  }
  // 幂等：同 shot 已有未解决 qc-render alert 跳过（重检前先解决旧 alert）
  if (hasUnresolvedQcAlert(job.shot_id)) return { skipped: true, reason: '已有未解决 alert，先解决再重检' }

  const r = await qcVideoFile(absPath)
  if (!r.alerts.length) return { ok: true, alerts: 0 }
  const n = recordQcAlerts({
    episodeId, shotId: job.shot_id, shotNumber: job.shot_number || '',
    resultUrl: job.result_url, alerts: r.alerts, detail: r.detail,
  })
  return { ok: true, alerts: n }
}

router.post('/:id/qc-render', async (req, res) => {
  const episodeId = Number(req.params.id)
  if (!episodeId) return res.status(400).json({ error: '缺少 episode id' })
  const shotIds = Array.isArray(req.body?.shotIds) ? req.body.shotIds.map(Number).filter(Boolean) : null
  // 复查改（2026-10-23）：LEFT JOIN → INNER JOIN。实测集 4 的 60 个 succeeded 任务里
  // 57 个是孤儿记录（shot_id 指向已被重跑删掉的旧镜 1090~1092）——左连接让它们
  // 照常入队、逐个 skip 白跑 3 次 ffmpeg，且落库 alert 的镜号为空、用户无法定位。
  // 孤儿任务排除后：只质检还活着的镜，alert 必带真实镜号。
  const jobs = query(
    `SELECT vj.shot_id, s.shot_number, vj.result_url FROM video_jobs vj JOIN shots s ON s.id = vj.shot_id WHERE vj.episode_id = ? AND vj.status = 'succeeded' AND vj.result_url IS NOT NULL AND vj.result_url != ''`,
    [episodeId]
  ).filter((j) => (shotIds ? shotIds.includes(j.shot_id) : true))

  if (!jobs.length) return res.json({ ok: true, queued: 0, message: '该集无已成功成片可质检' })

  res.json({ ok: true, queued: jobs.length, taskId: `qc-ep${episodeId}-${Date.now()}` })
  setImmediate(async () => {
    let reported = 0
    for (const j of jobs) {
      try {
        const r = await qcOneShot(j, episodeId)
        if (r.alerts) reported += r.alerts
        console.log(`[qc-render] 镜 ${j.shot_number}:`, JSON.stringify(r))
      } catch (e) {
        console.warn(`[qc-render] 镜 ${j.shot_number} 质检失败:`, e?.message)
      }
    }
    console.log(`[qc-render] 集 ${episodeId} 质检完成（${jobs.length} 镜，报 ${reported} 条 alert）`)
  })
})

export { QC_ALERT_SOURCE }
export default router
