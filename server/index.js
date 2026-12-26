import 'dotenv/config'
// 可插拔出片引擎包（server/engines/*）：必须早于 config/modelConfig/routes 加载，
// 以便引擎注册表在播种与路由注册时已是完整状态。删掉 engines/<name>/ 目录即停用该引擎。
import './engines/index.js'
import express from 'express'
import path from 'path'
import fs from 'fs'
import { config } from './config.js'
import { initDB, execute as dbExecute } from './db.js'
import { initModelConfig } from './modelConfig.js'
import { runBootChecks, printBootReport } from './bootCheck.js'
import { clearStaleProcessAlerts } from './ai/alerts.js'
import { reconcileStaleAlerts } from './ai/alertReconcile.js'
import { enforceAllEpisodesSegmentInvariants } from './storyboard/segmentInvariant.js'


const crashLogPath = path.join(serverDir, 'crash.log')
const CRASH_LOG_MAX_BYTES = 10 * 1024 * 1024
function logCrash(kind, err) {
  const line = `\n[${new Date().toISOString()}] ${kind}: ${err?.stack || err?.message || JSON.stringify(err)}\n`
  try {
    // 单文件超过 10MB 先归档（保留最近 3 份），避免无限膨胀
    const st = fs.existsSync(crashLogPath) ? fs.statSync(crashLogPath) : null
    if (st && st.size > CRASH_LOG_MAX_BYTES) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      fs.renameSync(crashLogPath, path.join(serverDir, `crash-${stamp}.log`))
      const archives = fs.readdirSync(serverDir)
        .filter((f) => /^crash-.*\.log$/.test(f))
        .sort()
      for (const old of archives.slice(0, Math.max(0, archives.length - 3))) {
        try { fs.unlinkSync(path.join(serverDir, old)) } catch {  }
      }
    }
    fs.appendFileSync(crashLogPath, line)
  } catch {  }
  // 崩溃同步落 system_alerts（2026-10-29）：crash.log 用户看不到，告警面板才可见。
  // best-effort：崩溃路径上任何二次异常都不再抛出，避免遮蔽原始错误。
  try {
    dbExecute(
      "INSERT INTO system_alerts (created_at, level, source, message, detail) VALUES (datetime('now'), 'error', 'process', ?, ?)",
      [`进程异常（${kind}）：${String(err?.message || err).slice(0, 200)}`, String(err?.stack || '').slice(0, 2000)]
    )
  } catch {  }
  console.error(`[CRASH-GUARD] ${kind}:`, err?.stack || err)
}
process.on('uncaughtException', (err) => logCrash('uncaughtException', err))
process.on('unhandledRejection', (reason) => logCrash('unhandledRejection', reason))

import projectsRouter from './routes/projects.js'
import episodesRouter from './routes/episodes.js'
import scriptSplitRouter from './routes/scriptSplit.js'
import assetConsistencyRouter from './routes/assetConsistency.js'
import storyboardScanRouter from './routes/storyboardScan.js'
import generateScriptRouter from './routes/generate-script.js'
import generateImageRouter from './routes/generate-image.js'
import generateVideoRouter from './routes/generate-video.js'
import generatePostRouter from './routes/generate-post.js'
import tasksRouter from './routes/tasks.js'
import libraryRouter from './routes/library.js'
import stylesRouter from './routes/styles.js'
import directorStylesRouter from './routes/director-styles.js'
import projectCharactersRouter from './routes/projectCharacters.js'
import ipCharactersRouter from './routes/ipCharacters.js'
import spatialGroupReviewRouter from './routes/spatial-group-review.js'
import modelConfigRouter from './routes/model-config.js'
import qcRenderRouter from './routes/qc-render.js'

const app = express()

app.use(express.json({ limit: '20mb' }))

const apiToken = process.env.API_TOKEN
if (apiToken) {
  console.log('[Server] API_TOKEN 已设置：/api 接口已启用 Token 鉴权')
  app.use('/api', (req, res, next) => {
    if (req.path === '/health') return next() 
    if (req.get('x-api-token') === apiToken) return next()
    res.status(401).json({ error: '未授权：缺少或错误的 x-api-token 请求头' })
  })
}

initDB()
initModelConfig()
// 段级不变量补课（2026-10-14 生产管线治理）：MOVE「每镜一段」迁移与历史写入不携带段级归一
// （Σ<4 末镜补齐此前只在提取路径），存量库可能有低于 H3 下限（4s）的段。启动时全库跑一遍
// 单一不变量（幂等，合规库零写入，日志可审计）；此后所有写入口出口由同一函数守护。
enforceAllEpisodesSegmentInvariants()
// 时间计划↔镜长不变量补课（2026-12-26）：推导规则改为毫秒精度后，此前按「逐镜向上取整」落库的镜
// 推导值变小、与整数 duration 冲突，整集被出片契约门拦住。启动时按平台末尾保持机制对齐
//（幂等，合规库零写入）；对齐过的集按编辑端点同款惯例复检（纯 CPU）刷新落库判定——
// 否则 shots.contract_issues_json 里旧的冲突仍会在出片前契约门拦住。
import { enforceAllEpisodesTimingPlanInvariants } from './storyboard/timingPlanInvariant.js'
import { applyContractScan } from './routes/storyboardScan.js'
const timingAligned = enforceAllEpisodesTimingPlanInvariants()
for (const episodeId of timingAligned.episodeIds) {
  try { applyContractScan(episodeId) } catch (e) { console.warn(`[timingPlanInvariant] 集 ${episodeId} 对齐后复检失败（不阻断启动）: ${e.message}`) }
}

import { startSalvageWorker } from './salvageWorker.js'
import { resumeInterruptedJobs } from './jobs/videoJobRunner.js'
import { serverDir } from './paths.js'
startSalvageWorker()
resumeInterruptedJobs()

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', time: new Date().toISOString() })
})

app.use('/uploads', express.static(path.join(serverDir, 'uploads')))

app.use('/api/projects', projectsRouter)
app.use('/api/script-split', scriptSplitRouter)
app.use('/api/asset-consistency', assetConsistencyRouter)
app.use('/api/episodes', episodesRouter)
app.use('/api/episodes', qcRenderRouter)
app.use('/api/episodes', storyboardScanRouter)
app.use('/api/generate', generateScriptRouter)
app.use('/api/generate', generateImageRouter)
app.use('/api/generate', generateVideoRouter)
app.use('/api/generate', generatePostRouter)
app.use('/api/generate', spatialGroupReviewRouter)
app.use('/api/tasks', tasksRouter)
app.use('/api/library-assets', libraryRouter)
app.use('/api/styles', stylesRouter)
app.use('/api/director-styles', directorStylesRouter)
app.use('/api/project-characters', projectCharactersRouter)
app.use('/api/ip-characters', ipCharactersRouter)
app.use('/api/model-config', modelConfigRouter)

app.use((err, req, res, next) => {
  console.error('[ERROR]', req.method, req.originalUrl, '\n', err.stack || err)
  res.status(err.status || 500).json({ error: err.message })
})

app.listen(config.port, config.host, () => {
  console.log(`[Server] 后端运行在 http://${config.host}:${config.port}`)
  try {
    printBootReport(runBootChecks())
  } catch (e) {
    console.warn('[Server] 启动自检失败（不影响服务）：', e?.message || e)
  }
  // 启动对账（2026-10-31）：清掉与现实矛盾的告警（说失败但数据已就绪的"未读回执"）
  // 与历史进程告警（本次成功绑定端口 = 之前运行的崩溃已成历史）。只删能被数据状态
  // 客观证明已过期的；主观判定类告警仍由用户处置。
  // 2026-11-01 增：镜头级过期告警对账（reconcileStaleAlerts）——数据已证明修复的
  // （末帧锚已齐 / 表演行已有反应段）标记处置，出片页不再残留历史告警。
  try {
    const n = clearStaleProcessAlerts() + reconcileStaleAlerts()
    if (n) console.log(`[Server] 启动对账：${n} 条过期告警已清理`)
  } catch (e) {
    console.warn('[Server] 启动对账失败（不影响服务）:', e?.message || e)
  }
})
