// 整本剧本导入分集路由（第一期）：预览切分（纯函数不落库）与批量建集确认（走现有剧本保存/确认服务）。
import { Router } from 'express'
import { query, queryOne, execute, transaction } from '../db.js'
import { config } from '../config.js'
import { syncScriptDocument, confirmOutline } from '../ai/scriptOutlineService.js'
import { assertScriptConfirmed } from '../ai/guards.js'
import { analyzeFullScript, buildEpisodesFromAnalysis } from '../ai/scriptEpisodeSplit.js'

const router = Router()
const MAX_TEXTS = 200
const MAX_TOTAL_CHARS = 5 * 1024 * 1024 // 单项目整本 5M 字符上限，防误传超大无关文件撑爆内存
const OPENING_MODES = new Set(['continuous', 'gap', 'scene'])

function normalizeBodyOptions(body = {}) {
  const durationMode = ['natural', 'target', 'maximum'].includes(body.durationMode) ? body.durationMode : 'natural'
  const budgetMax = Number(config.storyboard?.durationBudgetMax) || 600
  const durationSeconds = Math.max(0, Number(body.durationSeconds) || 0)
  const durationMaxSeconds = Math.max(durationSeconds, Number(body.durationMaxSeconds) || 0)
  if (durationMode !== 'natural' && (!(durationSeconds > 0) || durationSeconds > budgetMax || durationMaxSeconds > budgetMax)) {
    const err = new Error(`请填写有效的单集秒数（需在 1–${budgetMax} 秒之间）`)
    err.status = 400
    throw err
  }
  const texts = Array.isArray(body.texts) ? body.texts.slice(0, MAX_TEXTS).map((t) => ({ name: t?.name, text: t?.text })) : []
  const totalChars = texts.reduce((n, t) => n + String(t.text || '').length, 0)
  if (!texts.length || totalChars <= 0) {
    const err = new Error('请先粘贴或上传剧本内容')
    err.status = 400
    throw err
  }
  if (totalChars > MAX_TOTAL_CHARS) {
    const err = new Error('剧本总文本过大（超过 5M 字符），请分批导入')
    err.status = 400
    throw err
  }
  return {
    texts,
    durationMode,
    durationSeconds,
    durationMaxSeconds,
    keepMusic: Boolean(body.keepMusic),
    cuts: Array.isArray(body.cuts) ? body.cuts : undefined,
    titles: Array.isArray(body.titles) ? body.titles : undefined,
    aliasChoices: Array.isArray(body.aliasChoices) ? body.aliasChoices : undefined,
    // 用户勾选「标记为资料并忽略」的行（结构化行标识，不是文本反推）
    ignoreLines: Array.isArray(body.ignoreLines)
      ? body.ignoreLines.slice(0, 5000).map((k) => ({ fileIndex: Number(k?.fileIndex ?? 0), lineNo: Number(k?.lineNo ?? 0) }))
      : undefined,
    // 硬上限模式下「只导入合规集，跳过超上限的集」
    skipOverMax: body.skipOverMax === true,
  }
}

// 刀口必须是场序号整数且落在有效范围内：越界/小数/负数此前被静默丢弃（fail-open），
// 会让「预览看到 N 集、导入得到 1 集」且无任何提示。改为显式 400。
function assertCutsValid(cuts, totalScenes) {
  if (!Array.isArray(cuts)) return
  const bad = cuts.filter((n) => {
    const v = Number(n)
    return !Number.isInteger(v) || v <= 0 || v >= totalScenes
  })
  if (!bad.length) return
  const err = new Error(`刀口参数非法：${bad.join('、')}（必须是 1 到 ${Math.max(1, totalScenes - 1)} 的整数）`)
  err.status = 400
  throw err
}

// 预览：服务端统一跑清洗 + 切分 + 校验 + 守恒对账，返回场列表供前端本地拖动刀口，无需反复请求。
router.post('/preview', (req, res) => {
  try {
    const opts = normalizeBodyOptions(req.body || {})
    const analysis = analyzeFullScript(opts.texts, {
      keepMusic: opts.keepMusic,
      aliasChoices: opts.aliasChoices,
      cuts: opts.cuts,
      ignoreLines: opts.ignoreLines,
    })
    assertCutsValid(opts.cuts, analysis.scenes.length)
    const built = buildEpisodesFromAnalysis(analysis, {
      cuts: opts.cuts,
      titles: opts.titles,
      durationMode: opts.durationMode,
      durationSeconds: opts.durationSeconds,
      durationMaxSeconds: opts.durationMaxSeconds,
      skipOverMax: opts.skipOverMax,
    })
    res.json({
      success: true,
      mode: analysis.mode,
      multiEpisodeSuspect: analysis.multiEpisodeSuspect || null,
      titleSuggestion: analysis.titleSuggestion,
      removedCounts: analysis.removedCounts,
      removedLines: analysis.removedLines || [],
      unaccountedLines: built.unaccountedLines || [],
      compoundScenes: analysis.compoundScenes || [],
      unresolvedMetaScenes: analysis.unresolvedMetaScenes || [],
      aliasSuggestions: analysis.aliasSuggestions,
      badScenes: analysis.badScenes,
      frontMatterPreview: analysis.frontMatterPreview,
      defaultCuts: analysis.defaultCuts,
      cuts: built.cuts,
      conservationOk: built.conservationOk,
      errors: built.errors,
      suggestedOpeningModes: built.suggestedOpeningModes,
      scenes: analysis.scenes.map((s, i) => ({
        index: i,
        location: s.location,
        time: s.time,
        timeDetail: s.timeDetail || '',
        weather: s.weather || '',
        cast: s.cast,
        lastLine: s.lastLine,
        estMin: s.estMin,
        estMax: s.estMax,
        blockText: s.blockText,
      })),
      episodes: built.episodes.map((e) => ({ ...e, issues: { errors: e.issues.errors, warningCount: e.issues.warnings.length } })),
      skippedCount: built.skippedCount || 0,
      placement: (() => {
        const projectId = Number(req.body?.projectId)
        if (!projectId) return null
        const { rows, ...summary } = computePlacement(projectId)
        return summary
      })(),
    })
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message || '分集预览失败' })
  }
})

function isBlankEpisode(ep) {
  if (String(ep?.script_content || '').trim()) return false
  const scenes = queryOne('SELECT COUNT(*) AS n FROM episode_script_scenes WHERE episode_id = ?', [ep.id])?.n || 0
  const sb = queryOne('SELECT COUNT(*) AS n FROM storyboard_scenes WHERE episode_id = ?', [ep.id])?.n || 0
  return scenes === 0 && sb === 0
}

// 落位信息的单一事实源（2026-12-24）：预览与导入共用同一口径——「能不能复用空白首集」
// 取决于剧本正文、分场、分镜三者都为空，前端此前只看剧本正文，提示与实际会不一致。
function computePlacement(projectId) {
  const rows = query('SELECT id, episode_number, title, script_content FROM episodes WHERE project_id = ? ORDER BY episode_number', [projectId])
  const maxNumber = rows.reduce((m, e) => Math.max(m, Number(e.episode_number) || 0), 0)
  const reuseFirst = rows.length === 1 && Number(rows[0].episode_number) === 1 && isBlankEpisode(rows[0])
  return {
    rows,
    existingCount: rows.length,
    maxNumber,
    reuseFirst,
    startNumber: reuseFirst ? 1 : maxNumber + 1,
    existingTitles: rows.map((e) => String(e.title || '').trim()).filter(Boolean),
  }
}

// 导入：后端从原始文本与切分参数重新构建最终每集正文（不信任前端拼接字符串），
// 在同一事务内调用现有 syncScriptDocument + confirmOutline 批量落库并确认，任一集失败整体回滚。
router.post('/import', (req, res) => {
  try {
    const body = req.body || {}
    const projectId = Number(body.projectId)
    if (!projectId) return res.status(400).json({ error: 'projectId 必填' })
    const project = queryOne('SELECT id, title FROM projects WHERE id = ?', [projectId])
    if (!project) return res.status(404).json({ error: '项目不存在' })

    const opts = normalizeBodyOptions(body)
    const analysis = analyzeFullScript(opts.texts, {
      keepMusic: opts.keepMusic,
      aliasChoices: opts.aliasChoices,
      ignoreLines: opts.ignoreLines,
    })
    assertCutsValid(opts.cuts, analysis.scenes.length)
    const built = buildEpisodesFromAnalysis(analysis, {
      cuts: opts.cuts,
      titles: opts.titles,
      durationMode: opts.durationMode,
      durationSeconds: opts.durationSeconds,
      durationMaxSeconds: opts.durationMaxSeconds,
      skipOverMax: opts.skipOverMax,
    })
    if (!built.conservationOk) {
      return res.status(422).json({ error: built.errors[0] || '剧情守恒校验未通过', unaccountedLines: built.unaccountedLines || [], code: 'SPLIT_CONSERVATION_FAILED' })
    }
    const invalid = built.episodes.find((e) => !e.canImport)
    if (invalid) {
      const msg = invalid.importBlockReason || invalid.issues.errors[0]?.message || `第 ${invalid.index + 1} 集剧本结构校验未通过`
      return res.status(422).json({ error: `「${invalid.title}」：${msg}`, episodeTitle: invalid.title, importBlockReason: invalid.importBlockReason || '', issues: invalid.issues.errors })
    }
    if (analysis.badScenes.length) {
      return res.status(422).json({ error: `有 ${analysis.badScenes.length} 个场次块未能识别为标准场，请先在文本中修正场标后重试（如：${analysis.badScenes[0].slice(0, 40)}）` })
    }
    // 「只导入合规集」下若全部集都被跳过，不能返回 success:true + episodes:[] 假装成功
    // （前端会据此提示「已生成 N 集」并关闭弹窗，实际库里一集没建）。明确 422 说明原因。
    if (!built.episodes.some((e) => !e.skipped)) {
      return res.status(422).json({
        error: '当前所有分集都超过时长上限，按「只导入合规集」全部跳过后没有任何可导入剧集。请调大时长上限、取消「只导入合规集」或调整切分刀口。',
        code: 'ALL_EPISODES_SKIPPED',
      })
    }

    const rawOpeningModes = Array.isArray(body.openingModes) ? body.openingModes : []
    const placement = computePlacement(projectId)
    const existing = placement.rows
    const maxNum = placement.maxNumber
    const reuseFirst = placement.reuseFirst

    const result = transaction(() => {
      const out = []
      let nextNumber = reuseFirst ? 1 : maxNum + 1
      let inserted = 0
      built.episodes.forEach((ep, k) => {
        // 被跳过的集（硬上限模式下用户选择「只导入合规集」）不落库；
        // openingModes / titles 仍按全量下标对齐，首个实际导入的集恒为普通开场。
        if (ep.skipped) return
        const openingMode = inserted === 0 ? 'scene' : (OPENING_MODES.has(rawOpeningModes[k]) ? rawOpeningModes[k] : 'scene')
        let episodeId
        const assignedNumber = nextNumber
        if (reuseFirst && inserted === 0) {
          episodeId = existing[0].id
          execute('UPDATE episodes SET title = ?, opening_mode = ? WHERE id = ?', [ep.title, openingMode, episodeId])
        } else {
          const r = execute('INSERT INTO episodes (project_id, episode_number, title, opening_mode) VALUES (?, ?, ?, ?)', [projectId, assignedNumber, ep.title, openingMode])
          episodeId = Number(r.lastInsertRowid)
        }
        nextNumber = assignedNumber + 1
        inserted++
        const outline = syncScriptDocument({ episodeId, text: ep.text, source: 'imported', rawText: ep.text })
        confirmOutline({ episodeId, baseVersion: outline.outlineVersion })
        assertScriptConfirmed(episodeId)
        out.push({ id: episodeId, episode_number: assignedNumber, title: ep.title, sceneCount: ep.sceneCount, opening_mode: openingMode })
      })
      return out
    })

    res.json({
      success: true,
      projectId,
      reusedEmptyFirst: reuseFirst,
      appendedAfterNumber: reuseFirst ? 0 : maxNum,
      skippedCount: built.skippedCount || 0,
      episodes: result,
    })
  } catch (e) {
    const status = e.status || 500
    if (status >= 500) console.error('[script-split] 导入失败:', e.message)
    res.status(status).json({ error: e.message || '批量导入失败，已回滚', code: e.code || '', issues: e.issues || undefined })
  }
})

export default router
