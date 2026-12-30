import { Router } from 'express'
import { uploadsUrl, uploadsDir } from '../paths.js'
import path from 'path'
import fs from 'fs'
import { query, execute } from '../db.js'
import { translateStylePrompt } from '../ai/stylePromptEn.js'
import { recordAlert } from '../ai/alerts.js'
import { validateStyleDeclarationQuality } from '../ai/styleLexicon.js'
import { normalizeStyleSlots, validateStyleSlots, describeStyleSlots } from '../ai/styleSlots.js'
import { translateStyleSlots } from '../ai/styleSlotsEn.js'

const router = Router()

if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true })

const LABEL_MAX = 32
const PROMPT_MAX = 2000


function refreshStylePromptEn(key, { label, labelEn = '', prompt, expectPrompt }) {
  ;(async () => {
    try {
      const r = await translateStylePrompt({ label, labelEn, prompt })
      if (!r.ok) {
        recordAlert({
          source: 'style',
          level: 'warn',
          message: `画风「${label}」英文串生成失败：${r.reason}——该画风出片时将退化为英文短标签，画风锚减弱`,
        })
        return
      }
      const res = execute(
        `UPDATE style_presets SET prompt_en = ?
         WHERE preset_key = ? AND prompt IS NOT NULL AND prompt = ?
           AND (prompt_en IS NULL OR TRIM(prompt_en) = '')`,
        [r.en, key, expectPrompt]
      )
      if (res.changes > 0) {
        console.log(`[styles] 画风「${label}」英文串已生成（${r.en.split(/\s+/).length} 词）`)
      } else {
        console.log(`[styles] 画风「${label}」英文串结果作废（中文已再次变更或英文已存在）`)
      }
    } catch (e) {
      recordAlert({
        source: 'style',
        level: 'warn',
        message: `画风「${label}」英文串生成异常：${e.message}——该画风出片时将退化为英文短标签`,
        detail: e,
      })
    }
  })()
}

// 槽位英文缓存（2026-10-19）：与 refreshStylePromptEn 同型——火忘式翻译，守卫 UPDATE
// （保存后槽位又被改了则作废本次结果），失败只告警不阻塞保存。
// 出片编译只读 slots_en_json，编译期不调 LLM。
function refreshStyleSlotsEn(key, { label, slots, expectSlotsJson }) {
  ;(async () => {
    try {
      const r = await translateStyleSlots(slots)
      if (!r.ok) {
        recordAlert({
          source: 'style',
          level: 'warn',
          message: `画风「${label}」槽位英文翻译失败：${r.reason}——出片时将不注入槽位块（八段式画风不受影响）`,
        })
        return
      }
      const res = execute(
        `UPDATE style_presets SET slots_en_json = ?
         WHERE preset_key = ? AND slots_json = ?`,
        [JSON.stringify(r.en), key, expectSlotsJson]
      )
      if (res.changes > 0) {
        console.log(`[styles] 画风「${label}」槽位英文已生成（seg8 ${r.en.seg8.length} 行 / seg9 ${r.en.seg9.length} 行）`)
      } else {
        console.log(`[styles] 画风「${label}」槽位英文结果作废（槽位已再次变更）`)
      }
    } catch (e) {
      recordAlert({
        source: 'style',
        level: 'warn',
        message: `画风「${label}」槽位英文翻译异常：${e.message}——出片时将不注入槽位块`,
        detail: e,
      })
    }
  })()
}

const SENSITIVE_WORDS = [
  '习近平', '毛泽东', '江泽民', '胡锦涛', '温家宝', '李克强',
  '反动', '法轮功', '藏独', '台独', '疆独', '港独',
  '色情', '裸体', '性交', '做爱', '约炮',
  '毒品', '冰毒', '海洛因', '大麻',
]

function hasSensitive(text) {
  if (!text) return false
  for (const w of SENSITIVE_WORDS) {
    if (text.includes(w)) return w
  }
  return null
}

function toPresetKey(label, existingKeys) {
  let base = String(label || 'style')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  if (!base) base = 'style'
  let key = base
  let i = 1
  while (existingKeys.has(key)) {
    key = `${base}-${i++}`
  }
  return key
}

// 槽位 schema：前端按此渲染表单，不在前端复制一份定义（定义只有 ai/styleSlots.js 一处）。
router.get('/slot-schema', (req, res) => {
  res.json({ slots: describeStyleSlots() })
})

router.get('/', (req, res) => {
  const categories = query('SELECT * FROM style_categories ORDER BY sort_order, id')
  const presets = query('SELECT * FROM style_presets ORDER BY sort_order, id')
  res.json({
    categories: categories
      .map((c) => ({
        key: c.category_key,
        label: c.label,
        labelEn: c.label_en,
        sortOrder: c.sort_order,
        presets: presets
          .filter((p) => p.category_key === c.category_key)
          .map((p) => ({
            key: p.preset_key,
            // 所属类别键（realistic/2d/…）：消费方判断「写实角色遇到动画类画笔」等类别级
            // 关系用（见 ai/designSystemTypes.js 写实画风覆盖），不用于展示
            categoryKey: p.category_key,
            label: p.label,
            labelEn: p.label_en,
            emoji: p.emoji,
            prompt: p.prompt,
            // 空对象 = 该画风没有结构化槽位，仍按纯八段式走（行为与改造前一致）
            slots: (() => {
              try { return JSON.parse(p.slots_json || '{}') } catch { return {} }
            })(),
            coverUrl: p.cover_path,
            sortOrder: p.sort_order,
            source: p.source,
            // P0-2（2026-10-23）：草稿态下发给前端（UI 显示「草稿」徽标，编辑器可区分转正与否）
            isDraft: Number(p.is_draft) === 1,
          })),
      }))
  })
})

router.post('/', (req, res) => {
  const { label, prompt, categoryKey, coverBase64, emoji } = req.body || {}

  const trimmedLabel = String(label || '').trim()
  if (!trimmedLabel) {
    return res.status(400).json({ error: '请填写风格名称' })
  }
  if (trimmedLabel.length > LABEL_MAX) {
    return res.status(400).json({ error: `风格名称不能超过 ${LABEL_MAX} 个字符` })
  }
  const trimmedPrompt = String(prompt || '').trim()
  if (!trimmedPrompt) {
    return res.status(400).json({ error: '请填写风格提示词' })
  }
  if (trimmedPrompt.length > PROMPT_MAX) {
    return res.status(400).json({ error: `提示词不能超过 ${PROMPT_MAX} 个字符` })
  }
  const hitInLabel = hasSensitive(trimmedLabel)
  if (hitInLabel) return res.status(400).json({ error: `风格名称包含敏感词「${hitInLabel}」，请修改后重试` })
  const hitInPrompt = hasSensitive(trimmedPrompt)
  if (hitInPrompt) return res.status(400).json({ error: `提示词包含敏感词「${hitInPrompt}」，请修改后重试` })
  const styleErr = validateStyleDeclarationQuality(trimmedPrompt)
  if (styleErr) return res.status(400).json({ error: styleErr })
  // 结构化槽位（可选）：给了就必须过校验，不做静默部分保存——半套槽位比没有更危险
  // （看起来"有画风参数"，实际缺行，机检与投喂都无法使用）。
  const slotsParsed = normalizeStyleSlots(req.body?.slots)
  if (slotsParsed.error) return res.status(400).json({ error: slotsParsed.error })
  // P0-2（2026-10-23）：isDraft=1 时 validateStyleSlots 跳过全填硬要求，允许半成品 slots 入库。
  const isDraft = !!req.body?.isDraft
  if (slotsParsed.slots) {
    const v = validateStyleSlots(slotsParsed.slots, { isDraft })
    if (!v.ok) return res.status(400).json({ error: `画风槽位校验未通过：\n· ${v.errors.join('\n· ')}` })
  }
  const slotsJson = slotsParsed.slots ? JSON.stringify(slotsParsed.slots) : ''
  const targetCategoryKey = (categoryKey || 'custom').trim() || 'custom'
  const cat = query('SELECT * FROM style_categories WHERE category_key = ?', [targetCategoryKey])[0]
  if (!cat) return res.status(400).json({ error: `画风分类不存在：${targetCategoryKey}` })
  let coverPath = ''
  let writtenCoverUrl = ''
  if (coverBase64) {
    const m = String(coverBase64).match(/^data:image\/(\w+);base64,(.+)$/)
    if (!m) return res.status(400).json({ error: '封面图格式不正确（需为 data:image/xxx;base64,...）' })
    const ext = (m[1] || 'png').toLowerCase()
    if (!['png', 'jpg', 'jpeg', 'webp'].includes(ext)) {
      return res.status(400).json({ error: `封面图格式不支持：${ext}` })
    }
    const filename = `style_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`
    const filepath = path.join(uploadsDir, filename)
    try {
      fs.writeFileSync(filepath, Buffer.from(m[2], 'base64'))
      coverPath = `${uploadsUrl(filename)}`
      writtenCoverUrl = coverPath
    } catch (e) {
      return res.status(500).json({ error: '封面图保存失败：' + e.message })
    }
  }
  const existingKeys = new Set(query('SELECT preset_key FROM style_presets').map((r) => r.preset_key))
  const presetKey = toPresetKey(trimmedLabel, existingKeys)
  let result
  try {
    result = execute(
      `INSERT INTO style_presets
       (category_key, preset_key, label, label_en, label_ja, label_ko, emoji, prompt, slots_json, cover_path, sort_order, source, is_draft)
       VALUES (?, ?, ?, '', '', '', ?, ?, ?, ?, ?, 'USER', ?)`,
      [targetCategoryKey, presetKey, trimmedLabel, emoji || '', trimmedPrompt, slotsJson, coverPath, 0, isDraft ? 1 : 0]
    )
  } catch (e) {
    // 落库失败：本次新写封面无人引用，立即回收，避免落盘孤儿
    if (writtenCoverUrl) {
      try { removeCoverFile(writtenCoverUrl) } catch { /* 清理失败不掩盖原始错误 */ }
    }
    return res.status(500).json({ error: '保存失败：' + e.message })
  }
  const created = {
    key: presetKey,
    label: trimmedLabel,
    labelEn: '',
    emoji: emoji || '',
    prompt: trimmedPrompt,
    slots: slotsParsed.slots || {},
    coverUrl: coverPath,
    sortOrder: 0,
    source: 'USER',
    category: targetCategoryKey,
    isDraft,
  }
  res.json({ ok: true, id: result.lastInsertRowid, style: created })
  refreshStylePromptEn(presetKey, { label: trimmedLabel, labelEn: '', prompt: trimmedPrompt, expectPrompt: trimmedPrompt })
  if (slotsParsed.slots) refreshStyleSlotsEn(presetKey, { label: trimmedLabel, slots: slotsParsed.slots, expectSlotsJson: slotsJson })
})

router.patch('/:key', (req, res) => {
  const key = String(req.params.key || '').trim()
  if (!key) return res.status(400).json({ error: '缺少画风标识' })

  const existing = query('SELECT * FROM style_presets WHERE preset_key = ?', [key])[0]
  if (!existing) return res.status(404).json({ error: '画风不存在' })
  // 系统内置画风（2026-10-19 用户拍板）：正文/名称/封面仍锁死，但放行「只改槽位」——
  // 槽位是附加参数（不改八段式正文），否则 SYSTEM 画风的在跑项目永远吃不到槽位注入。
  const isSystem = existing.source !== 'USER'
  if (isSystem) {
    const bodyKeys = Object.keys(req.body || {})
    // P0-2：isDraft 与 slots 同属槽位域参数（草稿态），一并放行；名称/提示词/封面仍锁死。
    const onlySlots = bodyKeys.length > 0 && bodyKeys.every((k) => k === 'slots' || k === 'isDraft')
    if (!onlySlots) return res.status(403).json({ error: '系统内置画风只能修改结构化槽位，名称/提示词/封面不可编辑' })
  }

  const body = req.body || {}
  const trimmedLabel = body.label !== undefined ? String(body.label || '').trim() : existing.label
  const trimmedPrompt = body.prompt !== undefined ? String(body.prompt || '').trim() : existing.prompt
  const emoji = body.emoji !== undefined ? String(body.emoji || '') : existing.emoji

  if (body.label !== undefined) {
    if (!trimmedLabel) return res.status(400).json({ error: '请填写风格名称' })
    if (trimmedLabel.length > LABEL_MAX) return res.status(400).json({ error: `风格名称不能超过 ${LABEL_MAX} 个字符` })
    const hit = hasSensitive(trimmedLabel)
    if (hit) return res.status(400).json({ error: `风格名称包含敏感词「${hit}」，请修改后重试` })
  }
  if (body.prompt !== undefined) {
    if (!trimmedPrompt) return res.status(400).json({ error: '请填写风格提示词' })
    if (trimmedPrompt.length > PROMPT_MAX) return res.status(400).json({ error: `提示词不能超过 ${PROMPT_MAX} 个字符` })
    const hit = hasSensitive(trimmedPrompt)
    if (hit) return res.status(400).json({ error: `提示词包含敏感词「${hit}」，请修改后重试` })
    const styleErr = validateStyleDeclarationQuality(trimmedPrompt)
    if (styleErr) return res.status(400).json({ error: styleErr })
  }

  // 槽位：body.slots === undefined 表示不改；给了空对象/空串表示清空（回到纯八段式）。
  let slotsJsonNext = existing.slots_json || ''
  if (body.slots !== undefined) {
    const parsed = normalizeStyleSlots(body.slots)
    if (parsed.error) return res.status(400).json({ error: parsed.error })
    if (parsed.slots) {
      const v = validateStyleSlots(parsed.slots, { isDraft: !!body.isDraft })
      if (!v.ok) return res.status(400).json({ error: `画风槽位校验未通过：\n· ${v.errors.join('\n· ')}` })
    }
    slotsJsonNext = parsed.slots ? JSON.stringify(parsed.slots) : ''
  }

  let coverPath = existing.cover_path
  let writtenCoverUrl = ''
  const coverBase64 = body.coverBase64
  if (coverBase64 !== undefined) {
    if (coverBase64 === '') {
      coverPath = ''
    } else {
      const m = String(coverBase64).match(/^data:image\/(\w+);base64,(.+)$/)
      if (!m) return res.status(400).json({ error: '封面图格式不正确（需为 data:image/xxx;base64,...）' })
      const ext = (m[1] || 'png').toLowerCase()
      if (!['png', 'jpg', 'jpeg', 'webp'].includes(ext)) {
        return res.status(400).json({ error: `封面图格式不支持：${ext}` })
      }
      const filename = `style_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`
      const filepath = path.join(uploadsDir, filename)
      try {
        fs.writeFileSync(filepath, Buffer.from(m[2], 'base64'))
        coverPath = `${uploadsUrl(filename)}`
        writtenCoverUrl = coverPath
      } catch (e) {
        return res.status(500).json({ error: '封面图保存失败：' + e.message })
      }
    }
  }

  const promptChanged = body.prompt !== undefined && trimmedPrompt !== String(existing.prompt || '')

  // P0-2 补（2026-10-23 复查）：is_draft 此前只在 INSERT 写、PATCH 不写——草稿补齐槽位后永远转不了正。
  // body.isDraft 显式传入时用之；未传保持原值（仅改正文/封面不碰草稿态）。
  const isDraftNext = body.isDraft !== undefined ? (body.isDraft ? 1 : 0) : (existing.is_draft || 0)

  // 槽位一旦改动，旧英文缓存即刻作废（编译读旧译本会与新中文槽位不一致）；
  // 新译本由下方 refreshStyleSlotsEn 异步回填。
  const slotsChanged = body.slots !== undefined && slotsJsonNext !== String(existing.slots_json || '')
  try {
    if (promptChanged) {
      execute(
        `UPDATE style_presets SET label = ?, prompt = ?, emoji = ?, cover_path = ?, slots_json = ?, slots_en_json = CASE WHEN ? THEN '' ELSE slots_en_json END, prompt_en = '', is_draft = ? WHERE preset_key = ?`,
        [trimmedLabel, trimmedPrompt, emoji, coverPath, slotsJsonNext, slotsChanged ? 1 : 0, isDraftNext, key]
      )
    } else {
      execute(
        `UPDATE style_presets SET label = ?, prompt = ?, emoji = ?, cover_path = ?, slots_json = ?, slots_en_json = CASE WHEN ? THEN '' ELSE slots_en_json END, is_draft = ? WHERE preset_key = ?`,
        [trimmedLabel, trimmedPrompt, emoji, coverPath, slotsJsonNext, slotsChanged ? 1 : 0, isDraftNext, key]
      )
    }
  } catch (e) {
    // 落库失败：本次新写封面（若有）无人引用立即回收；旧封面此时尚未删除，库内引用不断链
    if (writtenCoverUrl) {
      try { removeCoverFile(writtenCoverUrl) } catch { /* 清理失败不掩盖原始错误 */ }
    }
    return res.status(500).json({ error: '更新失败：' + e.message })
  }
  // 库行已切到新封面/已清空后再回收旧封面文件（落库失败不会出现库内仍指向已删文件）
  if (existing.cover_path && existing.cover_path !== coverPath) {
    try { removeCoverFile(existing.cover_path) } catch (e) { console.warn('[styles] 回收旧封面文件失败:', e.message) }
  }
  const updated = {
    key,
    label: trimmedLabel,
    labelEn: existing.label_en,
    emoji,
    prompt: trimmedPrompt,
    slots: (() => { try { return JSON.parse(slotsJsonNext || '{}') } catch { return {} } })(),
    coverUrl: coverPath,
    sortOrder: existing.sort_order,
    source: 'USER',
    category: existing.category_key,
    isDraft: !!isDraftNext,
  }
  res.json({ ok: true, style: updated })
  if (promptChanged) {
    refreshStylePromptEn(key, {
      label: trimmedLabel,
      labelEn: existing.label_en || '',
      prompt: trimmedPrompt,
      expectPrompt: trimmedPrompt,
    })
  }
  if (slotsChanged && slotsJsonNext) {
    refreshStyleSlotsEn(key, { label: trimmedLabel, slots: JSON.parse(slotsJsonNext), expectSlotsJson: slotsJsonNext })
  }
})

router.delete('/:key', (req, res) => {
  const key = String(req.params.key || '').trim()
  if (!key) return res.status(400).json({ error: '缺少画风标识' })

  const existing = query('SELECT * FROM style_presets WHERE preset_key = ?', [key])[0]
  if (!existing) return res.status(404).json({ error: '画风不存在' })
  if (existing.source !== 'USER') {
    return res.status(403).json({ error: '系统内置画风不可删除' })
  }

  try {
    execute('DELETE FROM style_presets WHERE preset_key = ?', [key])
  } catch (e) {
    return res.status(500).json({ error: '删除失败：' + e.message })
  }
  // 行已删除后再回收封面文件：删除失败时库内引用不断链
  if (existing.cover_path) {
    try {
      removeCoverFile(existing.cover_path)
    } catch (e) {
      console.warn('[styles] 删除封面文件失败:', e.message)
    }
  }
  res.json({ ok: true, key })
})

function removeCoverFile(coverPath) {
  if (!coverPath || !/^\/uploads\/style_/.test(coverPath)) return
  const filename = path.basename(coverPath)
  const filepath = path.join(uploadsDir, filename)
  if (fs.existsSync(filepath)) fs.unlinkSync(filepath)
}

export default router