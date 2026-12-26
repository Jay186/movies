// 导演卡 API 路由（L1+L2·画风锁）
//
// 提供画风锁递进选单数据：
//   GET  /                  → 全量 74 卡（含 region/archetype/ai_landing 筛选）
//   GET  /:styleKey         → 单卡详情（含 translatable_params）
//   POST /recommend         → 递进选单：base+technique+genre → 候选 4 张 + 推荐
//   POST /translate         → 给定 styleKey，返回 11 槽位草稿
//
// 数据源：director_styles 表（74 行，由 generated/_build-director-cards.mjs 落库）
// 转译引擎：ai/styleLock.js（纯规则，不调 LLM）

import { Router } from 'express'
import { query, queryOne } from '../db.js'
import {
  translateDirectorCardToSlots,
  recommendDirectorCards,
} from '../ai/styleLock.js'

const router = Router()

// 行映射（snake_case → camelCase，含 slots_json 解析 + slotsDraft 草稿）
// 主力卡（14 张）：slots_json 有现成 11 槽位取值 → slotsDraft 直接用现成参数
// 普通卡（60 张）：slots_json 空 → slotsDraft 走 styleLock 转译引擎出草稿
function mapCard(row) {
  if (!row) return null
  let slotsJson = null
  try {
    const raw = String(row.slots_json || '').trim()
    if (raw) slotsJson = JSON.parse(raw)
  } catch { /* slots_json 损坏 → 走转译 */ }
  return {
    id: row.id,
    styleKey: row.style_key,
    label: row.label,
    labelEn: row.label_en,
    archetype: row.archetype,
    region: row.region,
    oneLiner: row.one_liner,
    aiLanding: row.ai_landing,
    translatableParams: row.translatable_params,
    // 主力卡 11 槽位现成参数（JSON 对象）
    slotsPreset: slotsJson,
    combatFit: row.combat_fit,
    bannedKeys: row.banned_keys,
    source: row.source,
    sortOrder: row.sort_order,
  }
}

function buildCardWithDraft(card) {
  const draft = card.slotsPreset || translateDirectorCardToSlots(card.translatableParams)
  return { ...card, slotsDraft: draft, isPreset: !!card.slotsPreset }
}

// GET /api/director-styles
//   ?region=中国香港&archetype=realist&landing=A&q=武侠
router.get('/', (req, res) => {
  const { region, archetype, landing, q } = req.query
  const where = []
  const params = []
  if (region) {
    where.push('region = ?')
    params.push(String(region))
  }
  if (archetype) {
    where.push('archetype = ?')
    params.push(String(archetype))
  }
  if (landing) {
    where.push('ai_landing = ?')
    params.push(String(landing))
  }
  if (q) {
    where.push('(label LIKE ? OR one_liner LIKE ? OR translatable_params LIKE ?)')
    const like = `%${String(q)}%`
    params.push(like, like, like)
  }
  const sql = `SELECT * FROM director_styles ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY sort_order, id`
  const rows = query(sql, params)
  res.json({ cards: rows.map(mapCard), total: rows.length })
})

// GET /api/director-styles/:styleKey
router.get('/:styleKey', (req, res) => {
  const row = queryOne('SELECT * FROM director_styles WHERE style_key = ?', [String(req.params.styleKey)])
  if (!row) return res.status(404).json({ error: '导演卡不存在' })
  res.json({ card: mapCard(row) })
})

// POST /api/director-styles/recommend
//   body: { base?: 'realist'|'animation'|'photography', techniques?: [region,...], genre?: 'combat'|'drama'|'fantasy', limit?: 4 }
router.post('/recommend', (req, res) => {
  const { base, techniques, limit } = req.body || {}
  // 全量加载（74 卡量小，无分页需求）
  const rows = query('SELECT * FROM director_styles ORDER BY sort_order, id')
  const allCards = rows.map(mapCard)
  const { candidates, recommendCard } = recommendDirectorCards(allCards, {
    base,
    techniques: Array.isArray(techniques) ? techniques : [],
    limit: Math.min(Number(limit) || 4, 8),
  })
  // 候选卡附加槽位草稿（主力卡用现成 slots_json，普通卡走转译引擎）
  const withDrafts = candidates.map(buildCardWithDraft)
  res.json({
    candidates: withDrafts,
    recommendCard: recommendCard ? buildCardWithDraft(recommendCard) : null,
  })
})

// POST /api/director-styles/translate
//   body: { styleKey: 'director-09' }
//   返回：{ styleKey, label, slotsDraft, isPreset }
//   主力卡返回现成 11 槽位（isPreset=true），普通卡返回转译草稿
router.post('/translate', (req, res) => {
  const { styleKey } = req.body || {}
  if (!styleKey) return res.status(400).json({ error: '缺少 styleKey' })
  const row = queryOne('SELECT * FROM director_styles WHERE style_key = ?', [String(styleKey)])
  if (!row) return res.status(404).json({ error: '导演卡不存在' })
  const card = mapCard(row)
  const draft = card.slotsPreset || translateDirectorCardToSlots(card.translatableParams)
  res.json({
    styleKey: card.styleKey,
    label: card.label,
    slotsDraft: draft,
    isPreset: !!card.slotsPreset,
  })
})

export default router