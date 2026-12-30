
import { SPATIAL_ANCHOR_TYPE, REVIEW_STATUS, REVIEW_ACTION } from './anchorTypes.js'
import { bareUrl } from './shared.js'

export { SPATIAL_ANCHOR_TYPE }


function HttpError(status, message) {
  const e = new Error(message)
  e.status = status
  return e
}


const GROUPS_SQL = `
  SELECT spatial_group, COUNT(*) AS member_count
  FROM scene_analysis
  WHERE episode_id = ? AND TRIM(COALESCE(spatial_group, '')) != ''
  GROUP BY spatial_group`

const REP_SQL = `
  SELECT s.id AS scene_id, s.scene_number, s.title, s.image_url
  FROM scene_analysis sa
  JOIN scenes s ON s.id = sa.scene_id
  WHERE sa.episode_id = ? AND sa.spatial_group = ?
  ORDER BY s.scene_number ASC, s.id ASC
  LIMIT 1`

const MEMBERS_SQL = `
  SELECT s.id, s.scene_number, s.title, s.image_url, sa.spatial_role, sa.props_json
  FROM scene_analysis sa
  JOIN scenes s ON s.id = sa.scene_id
  WHERE sa.episode_id = ? AND sa.spatial_group = ?
  ORDER BY s.scene_number ASC, s.id ASC`

// 代表场景变化（换场景/场景重建后 id 变化）不等于基准失效：基准是这个「空间组」的图，
// 与哪一场当代表无关。此前这里会把 review 重置成 pending + 清空 baseline，却不删锚——
// 于是界面说「没定参考图」、出图却仍在注入旧锚（ep41 实证）。
// 多场景组的 sync 不再改写 status/baseline（既不能因代表变化重置，也不能把用户显式
// 跳过「跳过」掉——旧 SYNC_SOLO_GROWN 只看 status='skipped' 且成员数>1，把用户显式跳过
// 误当 solo 自动跳过，每次 sync 都翻回 pending，skip 永远不生效）；solo→多成员恢复待确认
// 改由日志状态区分：单场景组存储恒为 pending（仅展示层显示 skipped，见 getSpatialGroupReviewStatus），
// 组变大后自然以 pending 待确认，而用户显式 skip 落库的 skipped 原样保留。
const SYNC_DEFAULT_SQL = `
  INSERT INTO spatial_group_review (episode_id, spatial_group, rep_scene_id, rep_scene_number, status)
  VALUES (?, ?, ?, ?, '${REVIEW_STATUS.PENDING}')
  ON CONFLICT(episode_id, spatial_group) DO UPDATE SET
    rep_scene_id = excluded.rep_scene_id,
    rep_scene_number = excluded.rep_scene_number,
    updated_at = CURRENT_TIMESTAMP`

const SYNC_RESET_SQL = `
  INSERT INTO spatial_group_review (episode_id, spatial_group, rep_scene_id, rep_scene_number, status)
  VALUES (?, ?, ?, ?, '${REVIEW_STATUS.PENDING}')
  ON CONFLICT(episode_id, spatial_group) DO UPDATE SET
    rep_scene_id = excluded.rep_scene_id,
    rep_scene_number = excluded.rep_scene_number,
    status = '${REVIEW_STATUS.PENDING}',
    baseline_image_url = '',
    updated_at = CURRENT_TIMESTAMP`

const SYNC_SOLO_SQL = `
  INSERT INTO spatial_group_review (episode_id, spatial_group, rep_scene_id, rep_scene_number, status)
  VALUES (?, ?, ?, ?, '${REVIEW_STATUS.PENDING}')
  ON CONFLICT(episode_id, spatial_group) DO UPDATE SET
    rep_scene_id = excluded.rep_scene_id,
    rep_scene_number = excluded.rep_scene_number,
    status = '${REVIEW_STATUS.PENDING}',
    baseline_image_url = '',
    updated_at = CURRENT_TIMESTAMP`

const ANCHOR_UPSERT_SQL = `
  INSERT INTO scene_anchors (episode_id, anchor_type, anchor_key, scene_id, scene_number, image_url, description, source, confirmed)
  VALUES (?, '${SPATIAL_ANCHOR_TYPE}', ?, ?, ?, ?, ?, 'manual', 1)
  ON CONFLICT(episode_id, anchor_type, anchor_key) DO UPDATE SET
    image_url = excluded.image_url,
    scene_id = excluded.scene_id,
    scene_number = excluded.scene_number,
    confirmed = 1,
    source = 'manual',
    description = excluded.description`

const ANCHOR_DELETE_SQL = `
  DELETE FROM scene_anchors WHERE episode_id = ? AND anchor_type = '${SPATIAL_ANCHOR_TYPE}' AND anchor_key = ?`

const REVIEW_CONFIRM_SQL = `
  UPDATE spatial_group_review SET status = '${REVIEW_STATUS.CONFIRMED}', baseline_image_url = ?, updated_at = CURRENT_TIMESTAMP
  WHERE episode_id = ? AND spatial_group = ?`

const REVIEW_SKIP_SQL = `
  UPDATE spatial_group_review SET status = '${REVIEW_STATUS.SKIPPED}', updated_at = CURRENT_TIMESTAMP
  WHERE episode_id = ? AND spatial_group = ?`

const REVIEW_CLEAR_SQL = `
  UPDATE spatial_group_review SET status = '${REVIEW_STATUS.PENDING}', baseline_image_url = '', updated_at = CURRENT_TIMESTAMP
  WHERE episode_id = ? AND spatial_group = ?`

export function createSpatialGroupReview(deps) {
  const {
    query,
    queryOne,
    execute,
    transaction = null,
    ensureSceneAnalysis,
    normalizeSceneGrouping = null,
    getLayoutAnchor = null,
    layoutMaterialsForGroup = null,
    fingerprintOfMaterials = null,
    reconcileAnchors = null,
  } = deps || {}

  // 锚点表（出图读）与 review 状态（界面读）是同一份基准的两处落点，必须同生共死。
  // 只写成功一半会造成「界面说没定基准、出图却已经在用」这类不报错的不一致。
  // 未注入 transaction 时退化为顺序执行，保持向后兼容。
  const atomically = typeof transaction === 'function' ? (fn) => transaction(fn) : (fn) => fn()

  async function syncSpatialGroupReview(episodeId, { reset } = {}) {
    const groups = query(GROUPS_SQL, [episodeId])
    const existing = query(
      'SELECT spatial_group, status FROM spatial_group_review WHERE episode_id = ?',
      [episodeId]
    )
    const existMap = new Map(existing.map((r) => [r.spatial_group, r]))
    let created = 0
    for (const g of groups) {
      const rep = queryOne(REP_SQL, [episodeId, g.spatial_group])
      const repId = rep?.scene_id || 0
      const repNo = rep?.scene_number || 0
      if (!existMap.has(g.spatial_group)) created++
      const soloGroup = Number(g.member_count) <= 1
      if (soloGroup) {
        execute(SYNC_SOLO_SQL, [episodeId, g.spatial_group, repId, repNo])
        execute(ANCHOR_DELETE_SQL, [episodeId, g.spatial_group])
        continue
      }
      execute(reset === REVIEW_STATUS.PENDING ? SYNC_RESET_SQL : SYNC_DEFAULT_SQL, [
        episodeId, g.spatial_group, repId, repNo,
      ])
    }

    // 锚与分组对账：组名被重析/对账改过之后，把旧组名的基准锚迁到场景当前所属组
    // （同类历史基准合并成一条），并保证「review 非 confirmed 的组不留锚」。
    // 必须在统计 pending 之前跑，否则界面与出图会各说各话。
    let anchors = { migrated: 0, dropped: 0, unconfirmed: 0 }
    if (typeof reconcileAnchors === 'function' && groups.length > 0) {
      try {
        anchors = reconcileAnchors(episodeId) || anchors
      } catch (e) {
        console.warn('[spatialGroupReview] 锚对账失败（降级为原样）:', e.message)
      }
    }

    let cleaned = 0
    if (groups.length > 0) {
      const liveGroupNames = new Set(groups.map((g) => g.spatial_group))
      const orphanPending = query(
        `SELECT id, spatial_group FROM spatial_group_review
         WHERE episode_id = ? AND status = ? AND TRIM(COALESCE(baseline_image_url, '')) = ''`,
        [episodeId, REVIEW_STATUS.PENDING]
      ).filter((r) => !liveGroupNames.has(r.spatial_group))
      for (const r of orphanPending) {
        execute('DELETE FROM spatial_group_review WHERE episode_id = ? AND id = ?', [episodeId, r.id])
      }
      cleaned = orphanPending.length
      if (cleaned) {
        console.log(`[spatialGroupReview] 清理 ${cleaned} 条孤儿 pending review 行（episode=${episodeId}）：${orphanPending.map((r) => r.spatial_group).join('、')}`)
      }
    }

    const liveRows = query(
      'SELECT spatial_group, status FROM spatial_group_review WHERE episode_id = ?',
      [episodeId]
    )
    const liveMap = new Map(liveRows.map((r) => [r.spatial_group, r]))
    const pending = groups.filter((g) => {
      if (Number(g.member_count) <= 1) return false
      const r = liveMap.get(g.spatial_group)
      return !r || r.status === REVIEW_STATUS.PENDING
    }).length
    return { total: groups.length, pending, created, cleaned, anchors }
  }

  async function getSpatialGroupReviewStatus(episodeId) {
    if (ensureSceneAnalysis) await ensureSceneAnalysis(episodeId)
    // 手动新增 / 历史遗留的未归组场景兜底补成「一场一组」，
    // 否则它们会掉进场景页的平铺小卡区，和组卡形态对不上
    if (normalizeSceneGrouping) {
      try {
        const { grouped } = normalizeSceneGrouping(episodeId)
        if (grouped) {
          console.log(`[spatialGroupReview] 兜底归组 ${grouped} 个未归组场景（episode=${episodeId}）`)
        }
      } catch (e) {
        console.warn('[spatialGroupReview] 兜底归组失败（降级为原样渲染）:', e.message)
      }
    }
    const { total, pending } = await syncSpatialGroupReview(episodeId)
    const groups = query(GROUPS_SQL, [episodeId])
    const reviewRows = query(
      'SELECT * FROM spatial_group_review WHERE episode_id = ?',
      [episodeId]
    )
    const reviewMap = new Map(reviewRows.map((r) => [r.spatial_group, r]))

    const outGroups = []
    let done = 0
    for (const g of groups) {
      const rep = queryOne(REP_SQL, [episodeId, g.spatial_group])
      const repId = rep?.scene_id || 0
      const repNo = rep?.scene_number || 0
      const repTitle = rep?.title || ''
      const repImg = bareUrl(rep?.image_url)
      const review = reviewMap.get(g.spatial_group)

      let status = REVIEW_STATUS.PENDING
      let baselineImageUrl = ''
      let baselineReused = false
      if (review) {
        status = review.status
        const reviewBaseline = bareUrl(review.baseline_image_url)
        if (reviewBaseline) {
          baselineImageUrl = reviewBaseline
          baselineReused = false
        } else if (repImg) {
          baselineImageUrl = repImg
          baselineReused = true
        }
      } else if (repImg) {
        baselineImageUrl = repImg
        baselineReused = true
      }
      // 单场景组恒显示「跳过」（自动跳过，不落库为 skipped——见 SYNC_SOLO_SQL 注释）：
      // 组变大后存储状态 pending 会自然回到待确认，而用户显式跳过的多场景组不会被重置。
      if (Number(g.member_count) <= 1) status = REVIEW_STATUS.SKIPPED
      if (status === REVIEW_STATUS.CONFIRMED || status === REVIEW_STATUS.SKIPPED) done++

      const landmarkSet = new Set()
      const members = query(MEMBERS_SQL, [episodeId, g.spatial_group]).map((m) => {
        let landmarks = []
        try { landmarks = JSON.parse(m.props_json || '[]') } catch { landmarks = [] }
        for (const p of landmarks) {
          const name = String(p || '').trim()
          if (name) landmarkSet.add(name)
        }
        return {
          id: m.id,
          sceneNumber: m.scene_number,
          title: m.title,
          spatialRole: m.spatial_role || '',
          hasImage: String(m.image_url || '').trim() !== '',
          imageUrl: bareUrl(m.image_url),
        }
      })

      let layoutAnchor = null
      let layoutStale = null   
      if (getLayoutAnchor) {
        try {
          layoutAnchor = getLayoutAnchor(episodeId, g.spatial_group) || null
        } catch (e) {
          console.warn('[spatialGroupReview] 读取布局图锚失败（降级为无）:', e.message)
          layoutAnchor = null
        }
      }

      if (layoutAnchor) {
        const storedFp = String(layoutAnchor.sourceFingerprint || '')
        if (storedFp) {
          try {
            const curMaterials = layoutMaterialsForGroup ? layoutMaterialsForGroup(episodeId, g.spatial_group) : null
            const curFp = fingerprintOfMaterials ? fingerprintOfMaterials(curMaterials) : ''
            layoutStale = curFp ? curFp !== storedFp : null
          } catch (e) {
            console.warn('[spatialGroupReview] 布局图时效比对失败（降级为不判断）:', e.message)
            layoutStale = null
          }
        }
      }

      outGroups.push({
        group: g.spatial_group,
        status,
        confirmedAt: review?.updated_at ? String(review.updated_at) : '',
        repSceneId: repId,
        repSceneNumber: repNo,
        repSceneTitle: repTitle,
        baselineImageUrl,
        baselineReused,
        sharedLandmarks: [...landmarkSet],
        memberScenes: members,
        layoutAnchor,
        layoutStale,
      })
    }

    return { success: true, episodeId, total, pending, done, groups: outGroups }
  }

  async function decideSpatialGroup({ episodeId, group, action, sceneId } = {}) {
    if (!episodeId || !group || !action) {
      throw HttpError(400, 'episodeId/group/action 必填')
    }
    if (action !== REVIEW_ACTION.CONFIRM && action !== REVIEW_ACTION.SKIP && action !== REVIEW_ACTION.CLEAR) {
      throw HttpError(400, 'action 必须是 confirm、skip 或 clear')
    }
    const grpRow = queryOne(
      'SELECT 1 FROM scene_analysis WHERE episode_id = ? AND spatial_group = ? LIMIT 1',
      [episodeId, group]
    )
    // 组已不存在（通常是重析改了组名）时只允许 clear：它是清理残留参考图的唯一入口。
    // confirm/skip 没有作用对象，照旧 404。
    if (!grpRow && action !== REVIEW_ACTION.CLEAR) throw HttpError(404, 'group_not_found')
    await syncSpatialGroupReview(episodeId)

    if (action === REVIEW_ACTION.CONFIRM) {
      // 支持从任意成员场景的图设为基准（传 sceneId）；不传则用代表场景。
      // 传了 sceneId 必须校验它此刻仍属于本组（scene_analysis.spatial_group = group）：
      // 页面加载后若发生过重析/重新分组，旧 sceneId 可能已归别组——不校验会把别的空间图
      // 设成本组基准并注入整组场景出图。
      const sceneIdNum = Number(sceneId) || 0
      let src = null
      if (sceneIdNum) {
        src = queryOne(
          `SELECT s.id, s.scene_number, s.title, s.image_url
             FROM scenes s JOIN scene_analysis sa ON sa.scene_id = s.id AND sa.episode_id = s.episode_id
            WHERE s.id = ? AND s.episode_id = ? AND sa.spatial_group = ?`,
          [sceneIdNum, episodeId, group]
        )
        if (!src) throw HttpError(409, 'scene_not_in_group')
      } else {
        src = queryOne(REP_SQL, [episodeId, group])
      }
      const img = bareUrl(src?.image_url)
      if (!img) throw HttpError(409, 'no_baseline_image')
      const anchorSceneId = src?.scene_id || src?.id || 0
      const anchorSceneNo = src?.scene_number || 0
      const anchorTitle = src?.title || ''
      atomically(() => {
        execute(ANCHOR_UPSERT_SQL, [
          episodeId, group, anchorSceneId, anchorSceneNo, img,
          `空间组「${group}」人审基准图（出自场景「${anchorTitle}」）`,
        ])
        execute(REVIEW_CONFIRM_SQL, [img, episodeId, group])
      })
      return { group, status: REVIEW_STATUS.CONFIRMED, anchorImageUrl: img }
    }

    if (action === REVIEW_ACTION.CLEAR) {
      atomically(() => {
        execute(ANCHOR_DELETE_SQL, [episodeId, group])
        // 组已不存在时 review 行同样是残留：直接删，否则下次 sync 又留一条孤儿 pending。
        if (grpRow) execute(REVIEW_CLEAR_SQL, [episodeId, group])
        else execute('DELETE FROM spatial_group_review WHERE episode_id = ? AND spatial_group = ?', [episodeId, group])
      })
      return { group, status: REVIEW_STATUS.PENDING, removed: !grpRow, anchorImageUrl: null }
    }

    atomically(() => {
      execute(ANCHOR_DELETE_SQL, [episodeId, group])
      execute(REVIEW_SKIP_SQL, [episodeId, group])
    })
    return { group, status: REVIEW_STATUS.SKIPPED, anchorImageUrl: null }
  }

  return { syncSpatialGroupReview, getSpatialGroupReviewStatus, decideSpatialGroup }
}
