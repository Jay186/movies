import { Router } from 'express'
import { queryOne } from '../db.js'

const router = Router()

// 任务状态查询（2026-10-07 批5 任务系统合一）：一键全流程任务已并入 video_jobs（kind='full'），
// tasks 表退役。本路由保持响应形状不变（前端 /tasks/:id 轮询零改动）。
router.get('/:taskId', (req, res) => {
  const job = queryOne(`SELECT * FROM video_jobs WHERE id = ? AND kind = 'full'`, [req.params.taskId])
  if (!job) return res.status(404).json({ error: '任务不存在' })

  let result = null
  if (job.result_json) {
    try {
      result = JSON.parse(job.result_json)
    } catch {
      result = job.result_json
    }
  }

  res.json({
    id: job.id,
    type: job.kind,
    status: job.status,
    progress: job.progress ?? 0,
    message: job.message || job.phase,
    result,
    error: job.error,
    createdAt: job.created_at,
    updatedAt: job.finished_at || job.created_at,
  })
})

export default router
