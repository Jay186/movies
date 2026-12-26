// 行内语义事实抽取与拍点核对（批次2a · 剧本合同化第二层）
// ---------------------------------------------------------------------------
// 拍点（scriptBeats.js）只回答「剧本有哪些行」；本模块回答「每行要求了什么」：
// LLM 对 action/freeze 拍抽取原子事实，每条必须带 evidence（拍原文子串，确定性校验，
// 不合格整条拒收——防线不靠词表，靠证据）。台词拍不抽（原文/说话人已由确定性解析锁定）。
// 抽取结果一律是候选（review_status=needs_review），用户在分场面板核对后转 confirmed；
// 存在待核对拍点时 assertScriptConfirmed 出 SCRIPT_BEATS_UNCONFIRMED 引导补核对（D1 决策）。
import { query, execute, queryOne, transaction } from '../db.js'
import { chatCompletion } from './doubao.js'
import { extractFirstJson } from './shared.js'
import { config } from '../config.js'
import { FACT_KINDS, RELATION_TYPES, POSTURE_TYPES } from './shotSemantics.js'
import { mapShotToBeats } from './scriptBeatCoverage.js'
import { sanitizeFacts, buildBeatFactMessages } from './scriptBeatFactCore.js'
export { sanitizeFacts } from './scriptBeatFactCore.js'

// 枚举唯一事实源在 ai/shotSemantics.js（生成链校验与机检共用）；此处按原口径再导出。
export { FACT_KINDS, RELATION_TYPES, POSTURE_TYPES }

function httpError(status, message, extra = {}) {
  const err = new Error(message)
  err.status = status
  Object.assign(err, extra)
  return err
}

// LLM 抽取一场（或全集）action/freeze 拍的行内事实。返回摘要，不改台词拍、不碰原文。
export async function extractBeatFacts({ episodeId, stableKey = '' } = {}) {
  const episode = queryOne('SELECT id FROM episodes WHERE id = ?', [episodeId])
  if (!episode) throw httpError(404, '集不存在')
  const sceneFilter = stableKey ? 'AND stable_key = ?' : ''
  const params = stableKey ? [episodeId, stableKey] : [episodeId]
  const beats = query(
    `SELECT id, stable_key, beat_key, ordinal, kind, source_text, review_status
     FROM episode_script_beats WHERE episode_id = ? ${sceneFilter} ORDER BY stable_key, ordinal`,
    params
  ).filter((b) => b.kind !== 'dialogue')
  if (!beats.length) {
    return { scenes: [], beatsUpdated: 0, factsKept: 0, factsDropped: 0, message: '没有可抽取的动作/定格拍点（先在剧本页保存一次剧本以生成拍点）' }
  }

  const byScene = new Map()
  for (const b of beats) {
    if (!byScene.has(b.stable_key)) byScene.set(b.stable_key, [])
    byScene.get(b.stable_key).push(b)
  }

  const summary = { scenes: [], beatsUpdated: 0, factsKept: 0, factsDropped: 0 }
  for (const [sceneKey, sceneBeats] of byScene) {
    const raw = await chatCompletion(buildBeatFactMessages(sceneBeats, { stableKey: sceneKey }), {
      temperature: 0.2,
      maxTokens: null,
      responseFormat: { type: 'json_object' },
      timeoutMs: config.timeouts?.llm?.longScript || 120000,
      disableThinking: true,
      usageContext: { task: 'script-beat-facts', episodeId },
    })
    let parsed
    try {
      parsed = JSON.parse(extractFirstJson(raw))
    } catch {
      throw httpError(502, `拍点事实抽取返回非法 JSON（场 ${sceneKey}）`, { code: 'SCRIPT_BEAT_FACTS_BAD_JSON' })
    }
    const byOrdinal = new Map((sceneBeats || []).map((b) => [Number(b.ordinal), b]))
    let sceneKept = 0
    let sceneDropped = 0
    let sceneUpdated = 0
    for (const item of Array.isArray(parsed?.beats) ? parsed.beats : []) {
      const beat = byOrdinal.get(Number(item?.ordinal))
      if (!beat) continue
      const { facts, dropped } = sanitizeFacts(beat, item?.facts)
      sceneKept += facts.length
      sceneDropped += dropped
      if (!facts.length) continue
      // 已核对（confirmed）的拍点不被重抽覆盖——用户核对结论是更高优先级的事实源。
      if (beat.review_status === 'confirmed') continue
      // 与上次候选按 kind|type|subject|object 合并去重，factId 重排保持稳定。
      const prev = (() => { try { return JSON.parse(beat.requirements_json || '[]') } catch { return [] } })()
      const merged = [...prev]
      for (const f of facts) {
        if (!merged.some((m) => m.kind === f.kind && m.type === f.type && m.subject === f.subject && (m.object || '') === (f.object || ''))) {
          merged.push(f)
        }
      }
      const renumbered = merged.map((f, i) => ({ ...f, factId: `f${i + 1}` }))
      execute('UPDATE episode_script_beats SET requirements_json = ?, review_status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [
        JSON.stringify(renumbered),
        'needs_review',
        beat.id,
      ])
      sceneUpdated++
    }
    summary.scenes.push({ stableKey: sceneKey, beatsUpdated: sceneUpdated, factsKept: sceneKept, factsDropped: sceneDropped })
    summary.beatsUpdated += sceneUpdated
    summary.factsKept += sceneKept
    summary.factsDropped += sceneDropped
  }
  return summary
}

// 全集拍点视图（GET 侧）：带场标题与镜绑定数，供分场面板核对区与机检共同消费。
export function loadEpisodeBeats(episodeId) {
  const rows = query(
    `SELECT b.id, b.stable_key AS stableKey, b.beat_key AS beatKey, b.ordinal, b.kind,
            b.source_text AS sourceText, b.actors_json AS actorsJson,
            b.requirements_json AS requirementsJson, b.review_status AS reviewStatus,
            ss.title AS sceneTitle, ss.scene_number AS sceneNumber
     FROM episode_script_beats b
     LEFT JOIN episode_script_scenes ss ON ss.episode_id = b.episode_id AND ss.stable_key = b.stable_key
     WHERE b.episode_id = ?
     ORDER BY ss.scene_number, b.ordinal`,
    [episodeId]
  )
  const bindCounts = query(
    `SELECT sb.beat_id AS beatId, COUNT(*) AS n FROM shot_script_beats sb
     JOIN episode_script_beats b ON b.id = sb.beat_id
     WHERE b.episode_id = ? GROUP BY sb.beat_id`,
    [episodeId]
  )
  const bindMap = new Map(bindCounts.map((r) => [r.beatId, r.n]))
  const parse = (t, fb) => { try { return JSON.parse(t ?? '') ?? fb } catch { return fb } }
  const beats = rows.map((r) => {
    const requirements = parse(r.requirementsJson, [])
    return {
      id: r.id,
      stableKey: r.stableKey,
      beatKey: r.beatKey,
      ordinal: r.ordinal,
      kind: r.kind,
      sourceText: r.sourceText,
      sceneTitle: r.sceneTitle || '',
      sceneNumber: r.sceneNumber ?? 0,
      actors: parse(r.actorsJson, []),
      requirements,
      // 生成链契约别名：主生成提示词/计划层与 shotSemantics 校验器都按 facts 取行内事实
      //（单镜重生成路由 regenBeatFacts 同口径）。缺它主生成事实断供，校验器把
      // 「拍点无事实」误判成「模型编造绑定」，逢生成必报 scriptSemanticSkipped。
      facts: requirements,
      reviewStatus: r.reviewStatus || 'auto',
      shotBindings: bindMap.get(r.id) || 0,
    }
  })
  return { beats, pendingReview: beats.filter((b) => b.reviewStatus === 'needs_review').length }
}

// 用户核对写入：手工改事实/标状态；evidence 规则与抽取侧同一校验（改完仍必须逐字）。
export function updateBeatRequirements({ episodeId, beatId, requirements, reviewStatus }) {
  const beat = queryOne('SELECT id, source_text FROM episode_script_beats WHERE id = ? AND episode_id = ?', [beatId, episodeId])
  if (!beat) throw httpError(404, '拍点不存在')
  let next = null
  if (requirements !== undefined) {
    const { facts, dropped } = sanitizeFacts(beat, requirements)
    if (dropped > 0) {
      throw httpError(422, `${dropped} 条事实的 evidence 不是拍点原文子串（必须逐字复制原文），已拒绝保存`, { code: 'SCRIPT_FACT_EVIDENCE_INVALID' })
    }
    next = facts
  }
  const status = ['auto', 'needs_review', 'confirmed'].includes(reviewStatus) ? reviewStatus : undefined
  execute(`UPDATE episode_script_beats SET
    requirements_json = COALESCE(?, requirements_json),
    review_status = COALESCE(?, review_status),
    updated_at = CURRENT_TIMESTAMP
    WHERE id = ?`, [next ? JSON.stringify(next) : null, status || null, beatId])
  return loadEpisodeBeats(episodeId).beats.find((b) => b.id === Number(beatId))
}

// 核对确认：一场（stableKey）或全集；confirmed 表示用户核对过该场事实，语义机检按 error 计。
export function confirmBeatReview({ episodeId, stableKey = '' }) {
  const filter = stableKey ? 'AND stable_key = ?' : ''
  const params = stableKey ? [episodeId, stableKey] : [episodeId]
  const r = execute(
    `UPDATE episode_script_beats SET review_status = 'confirmed', updated_at = CURRENT_TIMESTAMP
     WHERE episode_id = ? ${filter} AND kind <> 'dialogue' AND review_status <> 'confirmed'`,
    params
  )
  return { updated: r.changes || 0 }
}

// 绑定解析（纯逻辑，syncShotBeatBindings 落库与确认门预演共用同一口径）：
// 显式 scriptBeatIds（限本集、本分场合法拍点）优先，[] 表示清空；仅未提交时按 span 回映射。
export function resolveShotBeatIds({ beatRows = [], stableKey = '', scriptSpan = '', beatIds } = {}) {
  const sceneBeats = beatRows.filter((b) => b.stableKey === stableKey)
  const beatIdSet = new Set(sceneBeats.map((b) => Number(b.id)))
  let ids
  if (beatIds !== undefined) {
    if (!Array.isArray(beatIds) || beatIds.some((id) =>
      (typeof id !== 'number' && typeof id !== 'string') || !String(id).trim() || !Number.isSafeInteger(Number(id)) || Number(id) <= 0
    )) {
      throw httpError(422, 'scriptBeatIds 必须是拍点 ID 数组，已拒绝保存', { code: 'SCRIPT_BEAT_IDS_INVALID' })
    }
    ids = beatIds.map(Number).filter((id) => beatIdSet.has(id))
  } else {
    ids = scriptSpan ? mapShotToBeats(scriptSpan, sceneBeats).map((b) => Number(b.id)) : []
  }
  return [...new Set(ids)]
}

// 镜↔拍点绑定同步（批次2b · saveStoryboardDocument 消费）：
//   · 显式 scriptBeatIds（生成链计划层产出，已解析为拍点 id）优先；
//   · 无显式绑定时按 scriptSpan↔拍点原文归一化包含回映射（文件导入/手工路径）——
//     唯一对位才落（mapShotToBeats 命中即落，命中多个=长 span 覆盖多拍，合法）；
//   · shots 行删除无级联（shot_script_beats 只对 beats 外键），孤儿与剪枝镜在此清扫。
// entries: [{ shotId, stableKey, scriptSpan, beatIds? }]；同步按镜 upsert，不动未提及镜。
export function syncShotBeatBindings(episodeId, entries = [], { prunedShotIds = [] } = {}) {
  for (const shotId of prunedShotIds) {
    execute('DELETE FROM shot_script_beats WHERE shot_id = ?', [shotId])
  }
  // 孤儿清扫：shots 表已不存在的绑定行（历史删除/回滚残留）
  execute('DELETE FROM shot_script_beats WHERE shot_id NOT IN (SELECT id FROM shots)')
  if (!Array.isArray(entries) || !entries.length) return { synced: 0 }
  const beatRows = query('SELECT id, stable_key, ordinal, kind, source_text FROM episode_script_beats WHERE episode_id = ?', [episodeId])
    .map((r) => ({ id: r.id, stableKey: r.stable_key, ordinal: r.ordinal, kind: r.kind, sourceText: r.source_text }))
  let synced = 0
  for (const item of entries) {
    if (!item?.shotId) continue
    // 调用方传错镜 ID 不能改到其他剧集；解析成功后再覆写，非法输入不先清已有绑定。
    const owned = queryOne(`SELECT s.id FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
      WHERE s.id = ? AND ss.episode_id = ?`, [item.shotId, episodeId])
    if (!owned) continue
    const ids = resolveShotBeatIds({ beatRows, stableKey: item.stableKey || '', scriptSpan: item.scriptSpan || '', beatIds: item.beatIds })
    execute('DELETE FROM shot_script_beats WHERE shot_id = ?', [item.shotId])
    const rows = ids.map((id, index) => {
      const beat = beatRows.find((b) => b.id === id)
      return [item.shotId, id, 'primary', beat?.ordinal || index + 1]
    })
    for (const row of rows) {
      execute('INSERT OR IGNORE INTO shot_script_beats (shot_id, beat_id, coverage_role, ordinal) VALUES (?, ?, ?, ?)', row)
    }
    if (rows.length) synced += 1
  }
  return { synced }
}
