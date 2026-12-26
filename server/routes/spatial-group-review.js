
import { Router } from 'express'
import { query, queryOne, execute, transaction } from '../db.js'
import { ensureSceneAnalysis, normalizeSceneGrouping, getLayoutAnchor, collectGroupLayoutMaterials, layoutMaterialsFingerprint, reconcileGroupAnchors, cleanupOrphanSceneGroupLocks, clearLightingAlertsIfResolved } from '../ai/sceneAnchors.js'
import { createSpatialGroupReview } from '../ai/spatialGroupReview.js'

const router = Router()
const review = createSpatialGroupReview({
  query, queryOne, execute, transaction, ensureSceneAnalysis,
  normalizeSceneGrouping,
  getLayoutAnchor,
  layoutMaterialsForGroup: collectGroupLayoutMaterials,
  fingerprintOfMaterials: layoutMaterialsFingerprint,
  reconcileAnchors: reconcileGroupAnchors,
})

function assertEpisode(episodeId, res) {
  const ep = queryOne('SELECT id FROM episodes WHERE id = ?', [episodeId])
  if (!ep) {
    res.status(404).json({ error: 'episode 不存在' })
    return false
  }
  return true
}

router.get('/spatial-group-review/status', async (req, res) => {
  const episodeId = Number(req.query.episodeId)
  if (!episodeId) return res.status(400).json({ error: 'episodeId 必填' })
  try {
    if (!assertEpisode(episodeId, res)) return
    const data = await review.getSpatialGroupReviewStatus(episodeId)
    res.json(data)
  } catch (e) {
    console.error('[spatialGroupReview] GET /status 失败:', e.message)
    res.status(e.status || 500).json({ error: e.message })
  }
})

// 仅重析（2026-10-29）：不重建资产、只强制重跑场景空间分析——组级事实（光照常量/空间关系）
// 空产出与分组的自愈通道。此前唯一重析路径是重新提取资产（烧 LLM 且有改名丢图风险）；
// 手动保存场景又会把指纹对齐成不重析（episodes.js），空事实落库后无任何补齐入口。
router.post('/scene-analysis/reanalyze', async (req, res) => {
  const episodeId = Number(req.body?.episodeId)
  if (!episodeId) return res.status(400).json({ error: 'episodeId 必填' })
  if (!assertEpisode(episodeId, res)) return
  try {
    const result = await ensureSceneAnalysis(episodeId, { force: true })
    // 重析成功后核销光照缺失告警（2026-11-01 一键修）：重析正是该告警文案指定的修复动作，
    // 数据已补齐就清告警（删除口径，复发可重新可见），用户不用再回头手动点处置。
    const lightingResolved = clearLightingAlertsIfResolved(episodeId)
    res.json({ success: true, lightingResolved, ...result })
  } catch (e) {
    console.error('[spatialGroupReview] POST /scene-analysis/reanalyze 失败:', e.message)
    res.status(500).json({ error: `重新分析失败：${e.message}` })
  }
})

// 一键清理失效锁定（2026-11-01 一键修）：sceneIdRemap / group-lock-contradiction 告警的
// "解决"动作——删除指向已不存在场景的分组锁定，随后核销条件已消失的未处置告警。
router.post('/scene-group-lock/cleanup-orphan', (req, res) => {
  const episodeId = Number(req.body?.episodeId)
  if (!episodeId) return res.status(400).json({ error: 'episodeId 必填' })
  if (!assertEpisode(episodeId, res)) return
  try {
    res.json({ success: true, ...cleanupOrphanSceneGroupLocks(episodeId) })
  } catch (e) {
    console.error('[spatialGroupReview] POST /scene-group-lock/cleanup-orphan 失败:', e.message)
    res.status(500).json({ error: `清理失效锁定失败：${e.message}` })
  }
})

router.post('/spatial-group-review/init', async (req, res) => {
  const { episodeId, reset } = req.body || {}
  const ep = Number(episodeId)
  if (!ep) return res.status(400).json({ error: 'episodeId 必填' })
  if (reset !== undefined && reset !== null && reset !== 'pending') {
    return res.status(400).json({ error: 'reset 必须是 pending 或缺省' })
  }
  try {
    if (!assertEpisode(ep, res)) return
    const { total, pending, created } = await review.syncSpatialGroupReview(ep, { reset })
    res.json({ success: true, total, pending, created })
  } catch (e) {
    console.error('[spatialGroupReview] POST /init 失败:', e.message)
    res.status(e.status || 500).json({ error: e.message })
  }
})

router.post('/spatial-group-review/decide', async (req, res) => {
  const { episodeId, group, action, sceneId } = req.body || {}
  const ep = Number(episodeId)
  if (!ep || !group || !action) {
    return res.status(400).json({ error: 'episodeId/group/action 必填' })
  }
  try {
    if (!assertEpisode(ep, res)) return
    const result = await review.decideSpatialGroup({ episodeId: ep, group, action, sceneId })
    res.json({ success: true, ...result })
  } catch (e) {
    console.error('[spatialGroupReview] POST /decide 失败:', e.message)
    res.status(e.status || 500).json({ error: e.message })
  }
})

export default router
