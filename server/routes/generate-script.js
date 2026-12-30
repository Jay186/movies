import { Router } from 'express'
import path from 'node:path'
import fs from 'node:fs'
import { query, queryOne } from '../db.js'

import { generateScript, classifyScriptIntent, reviseScriptEdits, applyScriptEdits, rewriteFullScript, rewriteScriptSegment, extractAssets, generateStoryboard, generateStoryboardFromFile } from '../ai/doubao.js'
import { assertScriptConfirmed, assertNotStale, assertAssetsExist } from '../ai/guards.js'
import { buildMasterContextForExtraction, buildCrossEpisodeCharacterEvidence, loadAssetAliasRules } from '../ai/assetMasterAlign.js'
import { buildAliasMapFromRules } from '../ai/assetAliasRules.js'
import { syncScriptDocument } from '../ai/scriptOutlineService.js'
import { loadEpisodeBeats } from '../ai/scriptBeatFacts.js'
import {
  attachAssetSourceScenes,
  extractBreakdownList,
  loadScriptSceneRows,
  normalizeProductionBreakdown,
  persistSceneBreakdown,
} from '../ai/scriptBreakdown.js'
import { recordAlert, withBufferedAlerts, writeBufferedAlerts, clearStoryboardVersionAlerts, archivePreviousRunAlerts } from '../ai/alerts.js'
import { backfillStoryboardAssets, backfillStoryboardSpace } from '../ai/assetBackfill.js'
import { normalizeExtractedAssets, persistAssets, stageAssets, getStagedAssets, clearStagedAssets, assetNameKey, mergeAssetSets } from '../ai/assetPipeline.js'
import { scriptHash } from '../scriptHash.js'
import { auditExtractVsScript } from '../ai/extractAudit.js'
import { config } from '../config.js'
import { validateStoryboardImport, formatStoryboardValidationError } from '../ai/storyboardContractValidator.js'
import { loadSceneSpatialGroups } from '../ai/sceneAnchors.js'
import { reportProgress, finishProgress, makeReporter, getProgress, getActiveProgress, listProgress } from '../ai/progressBus.js'
import { createStoryboardRun, runInStoryboardContext, failureSummary } from '../ai/storyboardRuns.js'
import { PHASE } from '../ai/progressPhases.js'
import { mergeMasterIntoEpisodeCharacters } from '../characterLibrary.js'
import { routeIp, buildCharacterContext, resolveExplicitCharacters } from '../ai/ipRouter.js'
import { uploadsDir, tasksDir } from '../paths.js'
import { saveStoryboardDocument } from './episodes.js'
import { loadStoryboardReviewContext, scopeForStoryboardScene, storyboardReadiness } from '../ai/storyboardReviewPersistence.js'
import { currentBeatsForSource } from '../ai/storyboardReviewFlow.js'
import { clearSceneCheckpoints } from '../ai/storyboardCheckpoint.js'
import { resolveStyleLabelEn } from '../ai/compileShot.js'
import { directorShotIssues } from '../ai/directorContract.js'
import { locationRefKey } from '../../shared/storyboardState.js'

// 重新提取的位置标签对齐（2026-12-26 治本）：同 sourceSceneId+localKey 的位置，中文标签以已落库的为准。
// 实测 ep55：计划层模型把已落库的「供案」改写成「中轴供案」而英文没变，保存闸按「中文已改变须同步英文」
// 判 422 —— 整集 69 镜生成完却落不了库。模型改写不是用户编辑，不该拦自动落库：只把会触发该闸的
// 中文标签对齐回已落库命名（英文本来就相同），新位置与英文有变化的引用一律不动。
function reconcileLocationLabels(episodeId, storyboard) {
  const previousRows = query('SELECT scene_number, location_refs_json FROM storyboard_scenes WHERE episode_id = ?', [episodeId])
  if (!previousRows.length) return
  const previousByScene = new Map(previousRows.map((row) => [Number(row.scene_number), row.location_refs_json]))
  for (const [index, scene] of (storyboard?.scenes || []).entries()) {
    const previousRaw = previousByScene.get(index + 1)
    if (!previousRaw || !Array.isArray(scene?.locationRefs)) continue
    let previousRefs = []
    try { previousRefs = JSON.parse(previousRaw) || [] } catch { previousRefs = [] }
    const previousByKey = new Map(previousRefs.filter((ref) => locationRefKey(ref)).map((ref) => [locationRefKey(ref), ref]))
    scene.locationRefs = scene.locationRefs.map((ref) => {
      const before = previousByKey.get(locationRefKey(ref))
      if (!before) return ref
      const zhChanged = String(ref.labelZh || '') !== String(before.labelZh || '')
      const enSame = String(ref.labelEn || '') === String(before.labelEn || '')
      return zhChanged && enSame ? { ...ref, labelZh: before.labelZh } : ref
    })
  }
}

// 项目画风的类别（realistic / 3d-special / 2d …），供毒词豁免分桶使用；查不到返回空（退回仅按画风名豁免）。
function styleCategoryOf(label) {
  const s = String(label || '').trim()
  if (!s) return ''
  try {
    return String(queryOne('SELECT category_key FROM style_presets WHERE label = ? LIMIT 1', [s])?.category_key || '')
  } catch { return '' }
}

// 项目画风的英文短名（2026-11-05）：label_en 直取，缺失回退 prompt_en 首短语——
// 与 compileShot.loadStyleAndAssetRows 的 resolveStyleLabelEn 同口径。查不到返回空。
function styleLabelEnOf(label) {
  const s = String(label || '').trim()
  if (!s) return ''
  try {
    const sp = queryOne('SELECT label_en, prompt_en FROM style_presets WHERE label = ? LIMIT 1', [s])
    return resolveStyleLabelEn(sp?.label_en, sp?.prompt_en)
  } catch { return '' }
}

// 道具状态进资产上下文（镜级触发链路，2026-10-25 激活）：把状态库的非默认态挂到道具
// 对象上，buildAssetListPrompt 据此输出【可用状态】，分镜契约的 propStates 才有合法 key
// 可标（shots.asset_states_json 的生产端）。assetState 关闭或无状态时零注入，行为不变。
function attachPropStates(propRows) {
  if (!config.assetState?.enabled || !Array.isArray(propRows) || !propRows.length) return propRows
  try {
    const rows = query(
      "SELECT asset_key, state_key, label_zh, is_default FROM asset_states WHERE asset_type = 'prop'"
    )
    const byKey = new Map()
    for (const r of rows) {
      if (!byKey.has(r.asset_key)) byKey.set(r.asset_key, [])
      byKey.get(r.asset_key).push(r)
    }
    for (const p of propRows) p.states = byKey.get(p.name) || []
  } catch { }
  return propRows
}

// L1（2026-10-10）：时长 clamp 用户可见化。normalizeStoryboard 对越界时长（用户原稿的
// 3s/20s、或 AI 输出的越界值）确定性归一到 [min,max]——此前只进 server 日志，用户不知道
// 自己定的时长被改了（actionNote 拍点节奏随之失真）。归一事实在此落告警横幅，查重由
// recordAlert 按 source+message+episode 去重（同一内容重复生成不重复打扰）。
function alertDurationClamps(episodeId, storyboard) {
  for (const issue of storyboard?.durationIssues || []) recordAlert({
    level: 'warn', source: 'shotTimingConflict', episodeId, shotNumber: issue.shotNumber || '', message: issue.message,
  })
  const clamps = Array.isArray(storyboard?.durationClamps) ? storyboard.durationClamps : []
  if (clamps.length) {
    const min = config.storyboard?.durationMin ?? 4
    const max = config.storyboard?.durationMax ?? 15
    const head = clamps.slice(0, 8).map((c) => `${c.shotNumber} ${c.raw}s→${c.clamped}s`).join('、')
    const tail = clamps.length > 8 ? ` 等 ${clamps.length} 个` : ''
    recordAlert({
      level: 'warn',
      source: 'durationClamp',
      episodeId,
      message: `${clamps.length} 个镜头的时长越界或低于台词/拍点所需（${min}-${max} 秒内、台词按最快语速也念不完的镜已抬到内容下限），已自动归一：${head}${tail}。按原时长设计了台词/动作节奏的镜头请人工复核`,
    })
  }
  // 段超上限自动拆段（2026-10-19，normalizeStoryboard 兜底）：拆点按镜边界贪心、未经叙事节拍
  // 裁决，用户可行动项是复核跨段衔接，故走用户可见告警链。
  const splits = Array.isArray(storyboard?.segmentSplits) ? storyboard.segmentSplits : []
  if (splits.length) {
    const max = config.storyboard?.durationMax ?? 15
    recordAlert({
      level: 'warn',
      source: 'segmentSplit',
      episodeId,
      // 同集只保留一个未处置的拆段议题：新时长刷新原行，不按文案哈希堆积。
      dedupeKey: 'storyboard-segment-split',
      message: `${splits.length} 个段的镜头时长总和超过 ${max}s 上限（单次生成的物理边界），已按镜头边界自动拆段：${splits.map((s) => `第 ${s.sceneIndex} 场 ${s.rawSum}s → ${s.parts.join('+')}s`).join('；')}。拆点未按叙事节拍裁决，请复核拆出的段缝衔接`,
    })
  }
  // 剧本时长标注锚定（2026-11-03，ep45 标注 15s 产出 27s 治本）：normalizeStoryboard 按比例
  // 对齐标注总时长。压缩/拉伸改变了镜头节奏基础，按原时长设计的台词/动作拍点可能越界，
  // 必须让用户知道；结构不可行（镜数 × 最短时长 > 标注）时确定性层不改创作，只呈现可行动项。
  const budgetFit = storyboard?.durationBudgetFit
  if (budgetFit) {
    // 两种形态：单场 { budget, from, to, shots }；多场合口 { multiScene: true, fits: [{ scene, ... }] }
    const fits = budgetFit.multiScene ? budgetFit.fits : [budgetFit]
    for (const f of fits) {
      recordAlert({
        level: 'warn',
        source: 'durationBudgetFit',
        episodeId,
        message: `${f.scene ? `场「${f.scene}」` : ''}剧本标注总时长 ${f.budget} 秒，模型输出 ${f.from} 秒，已按比例${f.dir === 'down' ? '压缩' : '拉伸'}对齐到 ${f.to} 秒：${f.shots.map((c) => `${c.shotNumber} ${c.from}s→${c.to}s`).join('、')}。按原时长设计的台词/动作拍点可能越出镜头，请复核`,
      })
    }
  }
  const budgetViolations = storyboard?.durationBudgetViolations
  if (budgetViolations?.length) {
    for (const v of budgetViolations) {
      recordAlert({
        level: 'warn',
        source: 'durationBudgetViolation',
        episodeId,
        message: v.message || `${v.scene ? `场「${v.scene}」` : ''}时长目标 ${v.budget}s 与当前 ${v.total}s 冲突，内容最低需要 ${v.minRequired}s；请调整时间安排或重规划`,
      })
    }
  }
}

// 整本导入分集开场衔接（continuous 紧接上场 / gap 隔了一段时间）：
// continuous 读取上一集最后一个分镜的收尾画面/收尾状态组装交接单；缺上集末镜时记录可见告警不静默。
// gap 明确告知跨集时间间隔：不照搬上集末镜即时动作与站位，重新交代开场时空，但保持身份/基础服装/持续伤势一致。
export function buildOpeningCarryNote(episode) {
  const mode = episode?.opening_mode
  if (!episode || !episode.project_id || (mode !== 'continuous' && mode !== 'gap')) return ''
  const prevEp = queryOne(
    'SELECT id, episode_number FROM episodes WHERE project_id = ? AND episode_number < ? ORDER BY episode_number DESC LIMIT 1',
    [episode.project_id, episode.episode_number]
  )
  if (!prevEp) {
    if (mode === 'continuous') {
      recordAlert({
        episodeId: episode.id, source: 'openingCarry', level: 'warn',
        message: `本集开场设为「紧接上场（连戏）」，但项目中找不到上一集，连戏承接未生效，已按普通开场处理`,
      })
    }
    return ''
  }
  const lastShot = queryOne(
    `SELECT s.shot_number, s.final_frame, s.world_state_out
     FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
     WHERE ss.episode_id = ? ORDER BY ss.scene_number DESC, s.id DESC LIMIT 1`,
    [prevEp.id]
  )
  const hasTailState = Boolean(lastShot && (String(lastShot.final_frame || '').trim() || String(lastShot.world_state_out || '').trim()))
  if (mode === 'gap') {
    const lines = [
      `\n\n【跨集时间间隔提示】本集与上一集（第 ${prevEp.episode_number} 集）之间隔了一段时间（非紧接）。`,
    ]
    if (hasTailState) {
      lines.push(`上一集末镜收尾前情参考（仅供了解前情，不得当作本集开场画面照搬）：${String(lastShot.final_frame || '').trim() || String(lastShot.world_state_out || '').trim()}`)
    }
    lines.push('请在本场开场重新交代人物当前位置、姿态与现场时空状态（不得无说明沿用上一集末镜的即时动作或站位）；同时保持角色身份、基础服装特征与持续伤势等长期状态一致（本场剧本明确写出变化时以本场剧本为准）。')
    return lines.join('\n')
  }
  if (!hasTailState) {
    recordAlert({
      episodeId: episode.id, source: 'openingCarry', level: 'warn',
      message: `本集开场设为「紧接上场（连戏）」，但上一集（第 ${prevEp.episode_number} 集）尚未生成分镜或末镜状态为空，本场连戏承接未生效，请核对`,
    })
    return ''
  }
  return [
    `\n\n【跨集连戏交接参考】本集与上一集（第 ${prevEp.episode_number} 集）紧接同一时间连续表演。`,
    `上一集末镜（${lastShot.shot_number}）收尾画面：${String(lastShot.final_frame || '').trim() || '（未标注）'}`,
    `上一集末镜收尾人物状态：${String(lastShot.world_state_out || '').trim() || '（未标注）'}`,
    '请在本场第 1 段调度卡【人物初始位】与首镜调度中承接上述人物的位置/姿态/持物/衣着状态（本场剧本明确写了新动作或变化时以本场剧本为准），不得让人物无交代跳位或无故换装。',
  ].join('\n')
}

// 项目题材（projects.theme）：作为"题材定位"注入剧本生成与改稿，让同一套主流程服务任何剧本。
// 平台本身不预设题材——theme 为空时不注入任何题材约束，完全由用户创作意图决定。
function projectGenreOf(episodeId) {
  try {
    const ep = queryOne('SELECT project_id FROM episodes WHERE id = ?', [episodeId])
    if (!ep) return ''
    return String(queryOne('SELECT theme FROM projects WHERE id = ?', [ep.project_id])?.theme || '').trim()
  } catch { return '' }
}

// §3.6 世界锚卡 / 因果与关系表 / L6 分集规划三件套已于 2026-10-23 整体下线
//（零使用 + 机检零命中）。取数与注入函数全部移除，generate/rewrite 不再接收这些 options。

const SB_TASK = {
  GENERATE: 'storyboard',
  FROM_FILE: 'file',
  ENRICH: 'enrich',
}

const router = Router()

async function buildAssetContextForPrompt(prompt, episodeId, characterIds = null) {
  try {
    if (Array.isArray(characterIds) && characterIds.length) {
      const resolved = resolveExplicitCharacters(characterIds)
      if (resolved.characters.length) {
        return buildCharacterContext(resolved.characters, resolved.ip)
      }
    }
    const ep = queryOne('SELECT project_id FROM episodes WHERE id = ?', [episodeId])
    const route = await routeIp(String(prompt || ''), { projectId: ep?.project_id })
    if (route.confidence === 'high' && route.characters.length) {
      return buildCharacterContext(route.characters, route.ip)
    }
    return ''
  } catch (e) {
    console.warn('[ip-route] 资产定位失败，按裸主题生成:', e.message)
    return ''
  }
}

fs.mkdirSync(uploadsDir, { recursive: true })

router.post('/ip-route', async (req, res) => {
  const { prompt, projectId, characterIds } = req.body
  if (!prompt || !String(prompt).trim()) {
    return res.status(400).json({ error: 'prompt 必填' })
  }
  try {
    if (Array.isArray(characterIds) && characterIds.length) {
      const resolved = resolveExplicitCharacters(characterIds)
      return res.json({
        confidence: 'high',
        characters: resolved.characters,
        ip: resolved.ip,
        matched: [],
        reason: '用户已确认出场角色',
        via: 'explicit',
      })
    }
    const route = await routeIp(String(prompt), { projectId: projectId || null })
    res.json(route)
  } catch (err) {
    console.error('[ip-route] 失败:', err.message)
    res.status(500).json({ error: err.message })
  }
})

router.post('/script-rewrite', async (req, res) => {
  const { instruction, selectedText, context = '', episodeId } = req.body
  if (!instruction || !String(instruction).trim()) return res.status(400).json({ error: '改写要求必填' })
  if (!selectedText || !String(selectedText).trim()) return res.status(400).json({ error: '请先选中要改写的段落' })

  try {
    // 段落改写=编辑语义（2026-11-03 覆盖语义修正）：按该集当前格式轨道传 track，
    // 让改写后的段落保持原格式（红果集改出红果段、平台集改出平台段），保存时不跨轨道。
    const current = queryOne('SELECT script_format FROM episodes WHERE id = ?', [episodeId])
    const segmentTrack = (!current?.script_format || current.script_format === 'redfruit') ? 'redfruit' : 'platform'
    const rewrittenText = await rewriteScriptSegment(String(selectedText), String(instruction), String(context), {
      genre: projectGenreOf(episodeId),
      track: segmentTrack,
    })
    if (!rewrittenText) throw new Error('大模型返回空内容')
    res.json({ success: true, rewrittenText })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

router.post('/script', async (req, res) => {  const { episodeId, prompt, context = '', mode = '' } = req.body
  if (!episodeId || !prompt) return res.status(400).json({ error: 'episodeId 和 prompt 必填' })

  try {
    const current = queryOne('SELECT script_content, script_format FROM episodes WHERE id = ?', [episodeId])
    // 覆盖语义（2026-11-03 修正）：AI 生成/整本重写（含 revise 降级转整本重写）产出的是
    // 全新剧本，落库走 syncScriptDocument(source='generated') 一律转红果——提示词直接
    // 要求红果格式，避免「提示平台格式→落库再转红果」的绕路丢信息（概括场标题会被丢弃）。
    // 段落级定点修改（revise 的 edits 路径）不动正文格式，无轨道诉求。
    const track = 'redfruit'

    let script
    let outMode = mode === 'revise' || mode === 'rewrite' || mode === 'generate' ? mode : 'auto'
    if (outMode === 'auto') {
      try {
        outMode = await classifyScriptIntent(String(prompt))
      } catch (e) {
        console.warn('[script] 意图分类失败，按定点修改处理:', e.message)
        outMode = 'revise'
      }
    }
    if (outMode === 'revise') {
      const baseText = String(context || '')
      if (!baseText.trim()) {
        return res.status(400).json({ error: '当前正文为空，无法定点修改' })
      }
      let lastEdits = []
      const runRevise = async (instruction) => {
        const r = await reviseScriptEdits(baseText, instruction)
        lastEdits = r.edits
        if (r.needFullRewrite) return { fullRewrite: true, reason: r.reason }
        return { fullRewrite: false, script: applyScriptEdits(baseText, r.edits) }
      }
      try {
        const r = await runRevise(prompt)
        if (r.fullRewrite) {
          console.warn('[script] 定点修改无法表达该要求，转整本整理:', r.reason)
          script = await rewriteFullScript(baseText, prompt, { track })
          outMode = 'rewrite'
        } else {
          script = r.script
        }
      } catch (e) {
        console.warn('[reviseScript] 编辑指令应用失败，带错误重试一次:', e.message)
        try {
          const r = await runRevise(
            `${prompt}\n\n【上一次失败原因】${e.message}。请重新输出编辑指令 JSON：find 必须从当前剧本逐字复制粘贴，禁止改写其中任何字符；全文改名/统一换词用 {"replaceAll": "...", "with": "..."} 形式；新增内容用 {"append": "..."} 或 {"insertAfter": "...", "text": "..."} 形式且只写新增内容，严禁复制原剧本已有内容；确属全文性改动时输出 {"edits": [], "needFullRewrite": true, "reason": "..."}。`
          )
          if (r.fullRewrite) {
            console.warn('[script] 定点修改无法表达该要求，转整本整理:', r.reason)
            script = await rewriteFullScript(baseText, prompt, { track })
            outMode = 'rewrite'
          } else {
            script = r.script
          }
        } catch (e2) {
          try {
            fs.mkdirSync(tasksDir, { recursive: true })
            fs.writeFileSync(
              path.join(tasksDir, `revise-fail-${episodeId}-${Date.now()}.json`),
              JSON.stringify({ instruction: prompt, error: e2.message, edits: lastEdits }, null, 2),
              'utf8'
            )
          } catch {  }
          throw e2
        }
      }
    } else if (outMode === 'rewrite') {
      const baseText = String(context || '').trim() ? String(context) : current?.script_content || ''
      if (!baseText.trim()) {
        return res.status(400).json({ error: '当前正文为空，无法整本整理' })
      }
      // §3.6+L6 三件表已下线，rewrite 不再注入约束块。
      script = await rewriteFullScript(baseText, prompt, { track })
    } else {
      const assetContext = await buildAssetContextForPrompt(prompt, episodeId, req.body.characterIds)
      script = await generateScript(prompt, context, assetContext, {
        genre: projectGenreOf(episodeId),
        track,
      })
    }

    if (outMode === 'revise') {
      return res.json({ success: true, script, mode: outMode, changed: script !== String(context || '') })
    }

    const outline = syncScriptDocument({
      episodeId,
      text: script,
      source: 'generated',
      rawText: script,
    })
    res.json({
      success: true,
      script: outline.scriptContent,
      mode: outMode,
      changed: outline.scriptContent !== String(context || ''),
      outline,
    })
  } catch (err) {
    const status = err.status || 500
    if (status >= 500) console.error('[script] 处理失败:', err.message)
    res.status(status).json({ error: err.message, code: err.code || '', issues: err.issues || undefined })
  }
})

router.post('/assets', async (req, res) => {
  const { episodeId, style, decision = '', mergeStrategy: rawMerge = 'preserve' } = req.body
  // accept = 用户拍板「接受新值」，语义就是覆盖；preserve 只补空会导致 accept 白拍板（主档旧值不更新）
  const mergeStrategy = decision === 'accept' ? 'overwrite' : rawMerge
  if (!episodeId) return res.status(400).json({ error: 'episodeId 必填' })

  try {
    assertScriptConfirmed(episodeId)
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message })
  }

  const episode = queryOne('SELECT * FROM episodes WHERE id = ?', [episodeId])
  if (!episode?.script_content) return res.status(400).json({ error: '请先生成剧本' })
  const scriptScenes = loadScriptSceneRows(episodeId)
  if (!scriptScenes.length) return res.status(409).json({ error: '当前剧本缺少结构化分场，请先保存并确认分场大纲' })

  let artStyle = style
  if (!artStyle) {
    const project = queryOne('SELECT art_style FROM projects WHERE id = ?', [episode.project_id])
    artStyle = project?.art_style || ''
  }

  try {
    // 决策重试（risk 拍板后的二次调用）：优先复用服务端暂存的上次提取结果，不重复调用模型。
    // 必须核对暂存时的剧本指纹与当前剧本一致：若拍板前剧本已被改动，旧提取结果不能拿去落库，
    // 否则 persistAssets 会把旧剧本的资产盖上新剧本的 assets_script_fp，骗过资产新鲜度守卫。
    const staged = decision ? getStagedAssets(episodeId) : null
    const scriptFpNow = scriptHash(episode.script_content || '')
    let assets = staged && staged.scriptFp === scriptFpNow ? staged.assets : null
    if (!assets) {
      const masterContext = buildMasterContextForExtraction(episode.project_id)
      const crossEpisodeEvidence = buildCrossEpisodeCharacterEvidence(episode.project_id, episodeId, {
        scriptScenes,
        scriptContent: episode.script_content,
      })
      assets = await extractAssets(episode.script_content, artStyle, { scenes: scriptScenes, masterContext, crossEpisodeEvidence, episodeId })
      normalizeExtractedAssets(assets)
      // 提取后立即对账（2026-11-04）：把"漏提"从落库后告警提前到落库前补提。
      // auditExtractVsScript 用剧本对白说话人和场次标题核销三清单——漏了角色/场景，
      // 在 persist 之前就发现并补提一次，不等到出片期"角色无参考图"才倒查。
      try {
        const preAudit = auditExtractVsScript({
          scriptContent: episode.script_content,
          characters: assets.characters || [],
          scenes: assets.scenes || [],
        })
        if (!preAudit.ok) {
          const missChars = preAudit.missingCharacters.map((c) => `${c.name}(${c.count}句台词)`).join('、')
          const missScenes = preAudit.unmatchedSceneTitles.join('、')
          const parts = []
          if (missChars) parts.push(`遗漏角色：${missChars}`)
          if (missScenes) parts.push(`遗漏场景：${missScenes}`)
          const retryNote = `\n\n【补提重试】上一次提取遗漏了以下实体，请确保它们出现在对应数组中（同时补提它们的关联场景/道具）：\n${parts.join('\n')}\n已提取的角色（不要重复）：${(assets.characters || []).map((c) => c.name).join('、')}\n已提取的场景（不要重复）：${(assets.scenes || []).map((s) => s.name).join('、')}`
          console.log(`[/generate/assets] 对账发现漏提（${parts.join('；')}），发起补提重试`)
          const supplement = await extractAssets(episode.script_content, artStyle, { scenes: scriptScenes, retryNote, masterContext, crossEpisodeEvidence })
          try {
            normalizeExtractedAssets(supplement)
            // 补提结果与已有合并：保留已有条目，追加补提中新出现的
            assets = mergeAssetSets(assets, supplement)
            normalizeExtractedAssets(assets)
            console.log(`[/generate/assets] 补提后资产数：角色 ${(assets.characters || []).length}、场景 ${(assets.scenes || []).length}、道具 ${(assets.props || []).length}`)
          } catch {
            console.warn('[/generate/assets] 补提结果为空或无效，保留首次提取结果')
          }
        }
      } catch (e) {
        console.warn('[/generate/assets] 提取对账失败（不影响本次提取结果）:', e.message)
      }
      if (!decision) stageAssets(episodeId, assets)
    }
    const productionBreakdown = normalizeProductionBreakdown(extractBreakdownList(assets), scriptScenes)
    // 群演/群体条目剔除记录（normalizeExtractedAssets 按 crowd:true 结构化标记过滤）：
    // persistAssets 内部会再次 normalize 重置该字段，故在落库前先取出。
    const droppedCrowd = Array.isArray(assets.droppedCrowd) ? [...assets.droppedCrowd] : []
    // 统一落库：有风险未拍板 → 整体不写并返回三表合并报告；拍板/无风险 → 写入并回写指纹
    const persisted = await persistAssets(episodeId, assets, {
      guard: true,
      decision,
      mergeStrategy,
      trigger: 'extract-assets',
    })
    if (persisted.risk) {
      return res.json({ success: true, risk: persisted.reports, assets })
    }
    clearStagedAssets(episodeId)
    persistSceneBreakdown(episodeId, productionBreakdown)
    attachAssetSourceScenes(persisted.saved, scriptScenes)
    if (droppedCrowd.length) {
      recordAlert({
        level: 'info',
        source: 'extract-crowd-dropped',
        episodeId,
        message: `已剔除群演/群体条目（不建角色卡）：${droppedCrowd.slice(0, 6).join('、')}${droppedCrowd.length > 6 ? ` 等共 ${droppedCrowd.length} 项` : ''}。群演由分镜与出片层用泛称描写，无需资产卡。`,
      })
    }
    // 指纹门控回报（2026-10-25）：某类本版产出为空而库内仍有旧行时，persistAssets
    // 已跳过该类重建并保留旧指纹（过期守卫继续生效）。此处把「为什么守卫没解除」
    // 说给人听——历史上这是零告警的静默态，用户下次操作撞 409 时无从对因。
    const fpHeldCategories = persisted.fpHeldCategories || []
    if (fpHeldCategories.length) {
      const TYPE_ZH_FP = { character: '角色', prop: '道具', scene: '场景' }
      const heldLabel = fpHeldCategories.map((k) => TYPE_ZH_FP[k] || k).join('、')
      recordAlert({
        level: 'warn', source: 'extract-fp-held', episodeId,
        message: `本次提取未返回${heldLabel}，库内仍有旧${heldLabel}记录：已跳过该类重建，资产过期守卫保持生效（剧本再改动仍会要求重新提取）。请重新提取一次；若确认剧本确实没有该类资产，请先在「设定」页清空对应类别后再提取。`,
      })
    }
    // 剧本↔清单对账（2026-10-25）：用剧本的结构性信号（高频对白说话人/场次标题）
    // 核销三清单，把「LLM 漏提」从出片期倒查提前到提取当场。道具无结构性标记，不参与。
    let audit = null
    try {
      audit = auditExtractVsScript({
        scriptContent: episode.script_content,
        characters: persisted.saved?.characters || [],
        scenes: persisted.saved?.scenes || [],
      })
      if (!audit.ok) {
        const missChar = audit.missingCharacters.slice(0, 5)
          .map((c) => `「${c.name}」(${c.count} 句台词)`).join('、')
        const missScene = audit.unmatchedSceneTitles.slice(0, 5)
          .map((t) => `「${t}」`).join('、')
        const parts = []
        if (missChar) parts.push(`说话人 ${missChar}${audit.missingCharacters.length > 5 ? ' 等' : ''}不在角色清单`)
        if (missScene) parts.push(`场次标题 ${missScene}${audit.unmatchedSceneTitles.length > 5 ? ' 等' : ''}无对应场景资产`)
        recordAlert({
          level: 'warn', source: 'extract-audit', episodeId,
          message: `资产提取对账发现疑似漏提：${parts.join('；')}。请到「设定」页核对——确属剧中实体就补建资产，是误报（别名/群像）可忽略。`,
        })
      }
      const suspects = Array.isArray(audit.suspectCharacters) ? audit.suspectCharacters : []
      if (suspects.length) {
        const names = suspects.slice(0, 6).map((c) => `「${c.name}」`).join('、')
        recordAlert({
          level: 'warn', source: 'extract-suspect-character', episodeId,
          message: `角色资产 ${names}${suspects.length > 6 ? ` 等共 ${suspects.length} 项` : ''} 在剧本原文里查无此词、也无台词，疑似 AI 补写的群演/称谓。请到「设定」页核对，群演不需要建角色卡，可删除。`,
        })
      }
    } catch (e) {
      console.warn('[/generate/assets] 提取对账失败（不影响本次提取结果）:', e.message)
    }
    // 旧行有图但未被本次提取继承（典型=改名）：管线只负责检测，告警在此落地——
    // 历史上这步静默发生（改名丢图事故的根源），2026-10-25 把断在最后一米的可见化接通
    const orphanImages = persisted.orphanImages || []
    if (orphanImages.length) {
      const TYPE_ZH = { character: '角色', prop: '道具', scene: '场景' }
      const MAX_DETAIL = 5
      const shown = orphanImages.slice(0, MAX_DETAIL)
        .map((o) => `${o.oldName}（${TYPE_ZH[o.type] || o.type}）`).join('、')
      const more = orphanImages.length > MAX_DETAIL ? ` 等共 ${orphanImages.length} 项` : ''
      recordAlert({
        level: 'warn',
        source: 'extract-orphan-image',
        episodeId,
        message: `资产提取后 ${orphanImages.length} 项旧资产的图片未被本次提取继承（多为改名/删除）：${shown}${more}。请到设定页核对：改名的资产需在新资产上重新出图或上传参考图；确属不再需要的可删除对应资产卡。`,
      })
    }
    res.json({
      success: true,
      persisted: true,
      assets: persisted.saved,
      staleAssets: persisted.staleAssets,
      scriptFp: persisted.scriptFp,
      orphanImages,
      fpHeldCategories,
      droppedCrowd,
      audit,
      productionBreakdown,
    })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

router.get('/storyboard-progress', (req, res) => {
  const { episodeId, task } = req.query
  if (!episodeId) return res.json({ active: false })
  const payload = task
    ? getProgress(episodeId, task)
    : getActiveProgress(episodeId)
  if (!payload) return res.json({ active: false })
  res.json({ ...payload, active: payload.active !== false })
})

router.get('/storyboard-progress-all', (req, res) => {
  const { episodeId } = req.query
  if (!episodeId) return res.status(400).json({ error: 'episodeId 必填' })
  res.json({ list: listProgress(episodeId) })
})

router.post('/storyboard', async (req, res) => {
  // L2（2026-10-10）：targetDuration 死参删除——前端从未传过该值（全仓零命中），
  // 时长目标 prompt 分支/按场分配/漂移警告全是走不到的死代码，已整体移除。
  const { episodeId, allowMissingProps = false, runId } = req.body
  if (!episodeId) return res.status(400).json({ error: 'episodeId 必填' })

  try {
    assertScriptConfirmed(episodeId)
    assertNotStale(episodeId, 'assets')
    assertAssetsExist(episodeId, { allowMissingProps })
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message })
  }

  const episode = queryOne('SELECT * FROM episodes WHERE id = ?', [episodeId])
  if (!episode?.script_content) return res.status(400).json({ error: '请先生成剧本' })

  const project = queryOne('SELECT * FROM projects WHERE id = ?', [episode.project_id])

  const characters = mergeMasterIntoEpisodeCharacters(
    // performance_profile（角色表演档案）必须进 SELECT：mergeMasterIntoEpisodeCharacters
    // 只在列存在时才有值可合并，漏了就是"字段在库里、提示词里永远为空"。
    query('SELECT name, name_en, description, appearance, description_en, description_en_source_fp, image_url, project_character_id, performance_profile FROM characters WHERE episode_id = ?', [episodeId])
  )
  const props = attachPropStates(query('SELECT name, name_en, description, description_en, image_url, owner FROM props WHERE episode_id = ?', [episodeId]))
  // 分镜计划的位置引用使用资产 ID，指纹还要与保存/出片侧读取的场景空间信息一致。
  const scenes = query('SELECT id, title AS name, title_en, summary AS description, summary_en, image_url, prop_names, lighting_en, spatial_context, space_type, space_evidence FROM scenes WHERE episode_id = ?', [episodeId]).map((s) => {
    let propNames = []
    try { propNames = JSON.parse(s.prop_names || '[]') } catch { propNames = [] }
    return { ...s, props: propNames }
  })
  const assets = { characters, props, scenes, styleLabelEn: styleLabelEnOf(project?.art_style || config.defaultArtStyle) }

  // 新一轮提取开始即归档上一轮的运行级失败告警（2026-11-09 C 端体验）：用户开始重试
  // = 旧失败已过时，不再挂在当前分镜版本上（历史失败被当「现在还在失败」的体验问题）。
  archivePreviousRunAlerts(episodeId)
  reportProgress(episodeId, SB_TASK.GENERATE, { phase: PHASE.START, done: 0, total: 0,
    message: '正在准备分镜生成…', restart: true, runId: typeof runId === 'string' ? runId : undefined })
  let ok = false
  let failureMessage = ''
  let pendingAlerts = []
  let alertCutoff = 0
  const sbRun = createStoryboardRun({ episodeId, runId, trigger: 'extract' })
  try { alertCutoff = Number(queryOne('SELECT MAX(id) AS n FROM system_alerts')?.n) || 0 } catch { }
  try {
    const generated = await withBufferedAlerts(() => runInStoryboardContext(sbRun, () => generateStoryboard(episode.script_content, project?.art_style || config.defaultArtStyle, assets, {
      onProgress: makeReporter(episodeId, SB_TASK.GENERATE),
      styleCategory: styleCategoryOf(project?.art_style || config.defaultArtStyle),
      // 生成路径的校验上下文（画幅/剧本/角色描述）——缺它 F4/C1/C5 在生成路径静默跳过。
      episodeId,
      openingCarryNote: buildOpeningCarryNote(episode),
      // 项目命名别名（计划层资产归一用；缺省不查库）：把剧本称谓/别名对回清单主名，
      // 避免计划层把可归一的名字当成清单外名字裁掉。
      assetAliases: (() => {
        const rules = loadAssetAliasRules(episode.project_id)
        return {
          character: buildAliasMapFromRules(rules.filter((r) => r.asset_type === 'character')),
          prop: buildAliasMapFromRules(rules.filter((r) => r.asset_type === 'prop')),
          scene: buildAliasMapFromRules(rules.filter((r) => r.asset_type === 'scene')),
        }
      })(),
      scriptScenes: loadScriptSceneRows(episodeId),
      // 剧本合同化（批次2b）：本场结构化拍点按 stableKey 分组传入——计划层从「自由引用
      // 原文」升级为「选择拍点」，单镜层注入锁定事实。无拍点（存量未重新保存剧本）时
      // 各场为空数组，全链路回退现行为。
      scriptBeats: (() => {
        const map = {}
        const persisted = loadEpisodeBeats(episodeId).beats
        for (const scene of loadScriptSceneRows(episodeId)) {
          map[scene.stableKey] = currentBeatsForSource(scene.sourceText,
            persisted.filter((beat) => beat.stableKey === scene.stableKey), scene.stableKey)
        }
        return map
      })(),
    })))
    const storyboard = generated.value
    pendingAlerts = generated.alerts
    backfillStoryboardAssets(storyboard, assets)
    backfillStoryboardSpace(storyboard, scenes)
    reconcileLocationLabels(episodeId, storyboard)
    const validation = validateStoryboardImport(storyboard, {
      script: episode.script_content,
      characters,
      scenes,
      props,
      // 场景空间分组：跨空间挂载判据的事实源，与出片侧同源（详见 loadSceneSpatialGroups）。
      sceneGroups: loadSceneSpatialGroups(episodeId),
      requireReferenceImages: true,
    })
    // 文件导入是忠实提取，不要求模型补造不存在的调度卡/导演字段；但原文已经
    // 给出的四段表演行等结构化导演信息必须完整，否则以警告交给用户修，不静默放行。
    for (const scene of storyboard.scenes || []) {
      for (const shot of scene.shots || []) {
        for (const issue of directorShotIssues(shot, { requireGoal: false, requireCamera: false })) {
          validation.warnings.push({
            ...issue,
            shotNumber: shot.shotNumber || shot.shot_number || '',
            level: 'warn',
          })
        }
      }
    }
    if (!validation.ok) {
      const runAlerts = pendingAlerts.slice()
      writeBufferedAlerts(pendingAlerts, episodeId)
      pendingAlerts = []
      // Fix2：整集已生成完但被校验拒绝——续传检查点使命结束（下次全新生成，避免
      // 复读被拒内容造成"重跑还是失败"的死循环）。
      clearSceneCheckpoints(episodeId)
      // 422 也落未确认草稿（2026-12-27）：草稿可编辑/可确认，不能只在客户端兜底保存；
      // 保存失败不影响 422 返回体，前端再走原兜底保存路径。
      let draftSaved = false
      try {
        const r = saveStoryboardDocument(episodeId, {
          storyboardScenes: storyboard.scenes,
          storyboard_confirmed: false,
          storyboard_source: 'generated',
        })
        draftSaved = !r.error
        if (r.error) console.warn('[storyboard] 422 草稿自动落库失败，交由前端兜底保存:', r.body)
      } catch (saveErr) {
        console.warn('[storyboard] 422 草稿自动落库异常，交由前端兜底保存:', saveErr.message)
      }
      const validationShots = (storyboard.scenes || []).flatMap((scene) => scene.shots || [])
      sbRun.finish({
        status: 'draft_invalid',
        saved: draftSaved,
        validationErrorCount: (validation.errors || []).length,
        semanticPending: validationShots.filter((shot) => shot?.semanticReview?.status !== 'pass').length,
        sceneCount: (storyboard.scenes || []).length,
        shotCount: validationShots.length,
        failure: failureSummary({ validationErrors: validation.errors, alerts: runAlerts }),
      })
      return res.status(422).json({
        error: formatStoryboardValidationError(validation),
        code: 'STORYBOARD_CONTRACT_INVALID',
        errors: validation.errors,
        warnings: validation.warnings,
        storyboard,
        saved: draftSaved,
      })
    }
    const durationBatch = await withBufferedAlerts(async () => { alertDurationClamps(episodeId, storyboard) })
    pendingAlerts.push(...durationBatch.alerts)
    // 服务端直接落库（2026-10-11 治本）：生成与保存收口在同一请求内——此前由前端拿结果
    // 再调保存，生成中途刷新/断网会让结果无人落库（实测用户刷新丢整集分镜）。
    // 落库失败不丢结果：saved=false 交回前端走原保存路径兜底。
    let saved = false
    let saveFailureReason = ''
    try {
      const r = saveStoryboardDocument(episodeId, {
        storyboardScenes: storyboard.scenes,
        storyboard_confirmed: false,
        storyboard_source: 'generated',
      })
      saved = !r.error
      if (r.error) {
        saveFailureReason = String(r.body?.error || '保存校验未通过')
        console.warn('[storyboard] 生成后落库失败，交由前端保存兜底:', r.body)
      }
    } catch (saveErr) {
      saveFailureReason = String(saveErr?.message || saveErr)
      console.warn('[storyboard] 生成后落库异常，交由前端保存兜底:', saveErr.message)
    }
    // 防全损兜底（2026-12-28）：前端 25 分钟超时或断连放弃后，前端兜底保存根本不会触发；
    // 若服务端落库再失败，整集已生成的分镜会随响应丢失。保存未成功时强制落一份完整备份到 tasksDir。
    if (!saved) {
      try {
        fs.mkdirSync(tasksDir, { recursive: true })
        const backupPath = path.join(tasksDir, `storyboard-unsaved-ep${episodeId}-${Date.now()}.json`)
        fs.writeFileSync(backupPath, JSON.stringify({ episodeId, savedAt: new Date().toISOString(), reason: saveFailureReason, storyboard }, null, 2), 'utf8')
        recordAlert({
          episodeId, source: 'generateStoryboard', level: 'warn',
          message: `分镜已生成但服务端自动落库未成功（${saveFailureReason || '未知原因'}），已备份完整结果，若前端兜底保存也未成功可据此恢复`,
          detail: backupPath,
        })
      } catch { /* 备份失败不阻断原响应 */ }
    }
    // 只有新版分镜落库成功才替换旧版提醒；随后按新镜号绑定本轮生成期告警。
    // Fix2：完整落库 → 检查点使命结束并清除——下次「重新提取」全新生成（用户重新
    // 提取=想要新内容），只有中途炸掉未落库的运行才会被续传。
    if (saved) {
      clearStoryboardVersionAlerts(episodeId, alertCutoff)
      clearSceneCheckpoints(episodeId)
    }
    writeBufferedAlerts(pendingAlerts, episodeId)
    pendingAlerts = []
    const readiness = saved ? storyboardReadiness(episodeId) : {
      ready: false,
      semanticPending: storyboard.scenes.flatMap((scene) => scene.shots || []).filter((shot) => shot.semanticReview?.status !== 'pass').map((shot) => shot.shotNumber),
    }
    const successShots = (storyboard.scenes || []).flatMap((scene) => scene.shots || [])
    sbRun.finish({
      status: 'success',
      saved,
      validationErrorCount: 0,
      semanticPending: Number(readiness?.semanticPending) || 0,
      sceneCount: (storyboard.scenes || []).length,
      shotCount: successShots.length,
      failure: {},
    })
    res.json({ success: true, storyboard, unmatched: storyboard.unmatched || [], validation, saved, readiness })
    ok = saved
    if (!saved) failureMessage = saveFailureReason || '自动落库未成功（结果已备份并交由前端保存兜底）'
  } catch (err) {
    failureMessage = String(err?.message || err).slice(0, 500)
    const catchAlerts = pendingAlerts.slice()
    writeBufferedAlerts(pendingAlerts, episodeId)
    pendingAlerts = []
    // 部分成果兜底（2026-12-26）：生成中途失败但已有完成场时，把已完成场按未确认草稿落库，
    // 500 不再等于零产出。仅在本集还没有分镜时落库——绝不覆盖用户已有成果；
    // 检查点保留，重新提取仍可续传剩余场次。
    let partialScenes = 0
    let completedCount = 0
    try {
      const completed = Array.isArray(err?.partialScenes) ? err.partialScenes : []
      completedCount = completed.length
      const existing = Number(queryOne('SELECT COUNT(*) AS n FROM storyboard_scenes WHERE episode_id = ?', [episodeId])?.n) || 0
      if (completed.length && !existing) {
        const partial = { scenes: completed }
        backfillStoryboardAssets(partial, assets)
        backfillStoryboardSpace(partial, scenes)
        reconcileLocationLabels(episodeId, partial)
        const r = saveStoryboardDocument(episodeId, {
          storyboardScenes: partial.scenes,
          storyboard_confirmed: false,
          storyboard_source: 'generated',
        })
        if (!r.error) partialScenes = partial.scenes.length
        else console.warn('[storyboard] 部分成果落库失败（不影响错误响应）:', r.body)
      }
    } catch (partialErr) {
      console.warn('[storyboard] 部分成果落库异常（不影响错误响应）:', partialErr.message)
    }
    if (partialScenes) {
      try {
        recordAlert({
          episodeId, source: 'generateStoryboard', level: 'warn',
          message: `分镜生成中途失败，但已完成的 ${partialScenes} 场已保存为未确认草稿（可先核对/使用）；重新提取会从断点续跑剩余场次`,
        })
      } catch { /* 告警落库失败不阻断错误响应 */ }
    }
    // 生成管线异常此前只进 console（2026-10-28 两次生产事故：校验通过后静默断流，
    // 排查无任何日志面）。落 system_alerts 让失败在 UI 可见、可回溯。
    try {
      recordAlert({
        episodeId, source: 'generateStoryboard', level: 'error',
        message: `分镜生成失败：${String(err?.message || err).slice(0, 300)}`,
        detail: String(err?.stack || '').slice(0, 2000),
      })
    } catch { /* 告警落库失败不阻断错误响应 */ }
    sbRun.finish({
      status: completedCount > 0 ? 'partial' : 'failed',
      saved: partialScenes > 0,
      errorMessage: failureMessage,
      sceneCount: completedCount,
      failure: failureSummary({ alerts: catchAlerts, error: failureMessage }),
    })
    res.status(500).json({
      error: err.message,
      partial: partialScenes > 0,
      partialScenes,
      resumable: completedCount > 0,
      completedScenes: completedCount,
    })
  } finally {
    finishProgress(episodeId, SB_TASK.GENERATE, {
      phase: PHASE.DONE,
      done: 1,
      total: 1,
      failed: !ok,
      message: ok ? '分镜生成完成' : `分镜生成失败：${failureMessage || '请查看失败提醒'}`,
    })
  }
})

router.post('/storyboard-from-file', async (req, res) => {
  const { episodeId, fileContent, allowMissingProps = false } = req.body
  if (!episodeId) return res.status(400).json({ error: 'episodeId 必填' })
  if (!fileContent || !String(fileContent).trim()) return res.status(400).json({ error: 'fileContent 不能为空' })

  try {
    assertNotStale(episodeId, 'assets')
    assertAssetsExist(episodeId, { allowMissingProps })
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message })
  }

  const episode = queryOne('SELECT * FROM episodes WHERE id = ?', [episodeId])
  if (!episode) return res.status(400).json({ error: 'episode 不存在' })

  const project = queryOne('SELECT * FROM projects WHERE id = ?', [episode.project_id])

  const characters = mergeMasterIntoEpisodeCharacters(
    // performance_profile（角色表演档案）必须进 SELECT：mergeMasterIntoEpisodeCharacters
    // 只在列存在时才有值可合并，漏了就是"字段在库里、提示词里永远为空"。
    query('SELECT name, name_en, description, appearance, description_en, description_en_source_fp, image_url, project_character_id, performance_profile FROM characters WHERE episode_id = ?', [episodeId])
  )
  const props = attachPropStates(query('SELECT name, name_en, description, description_en, image_url, owner FROM props WHERE episode_id = ?', [episodeId]))
  const scenes = query('SELECT id, title AS name, title_en, summary AS description, summary_en, image_url, prop_names, lighting_en, spatial_context, space_type, space_evidence FROM scenes WHERE episode_id = ?', [episodeId]).map((s) => {
    let propNames = []
    try { propNames = JSON.parse(s.prop_names || '[]') } catch { propNames = [] }
    return { ...s, props: propNames }
  })
  const assets = { characters, props, scenes, styleLabelEn: styleLabelEnOf(project?.art_style || config.defaultArtStyle) }

  const charCount = String(fileContent).replace(/\s+/g, '').length
  archivePreviousRunAlerts(episodeId)
  reportProgress(episodeId, SB_TASK.FROM_FILE, {
    phase: PHASE.PREPARE,
    done: 0,
    total: 1,
    message: `正在准备规整（原文约 ${charCount} 字）…`,
    restart: true,
  })

  let ok = false
  const fileRun = createStoryboardRun({ episodeId, trigger: 'from_file' })
  try {
    const reviewContext = loadStoryboardReviewContext(episodeId)
    const storyboard = await runInStoryboardContext(fileRun, () => generateStoryboardFromFile(fileContent, project?.art_style || config.defaultArtStyle, assets, {
      onProgress: makeReporter(episodeId, SB_TASK.FROM_FILE),
      styleCategory: styleCategoryOf(project?.art_style || config.defaultArtStyle),
      episodeId,
      script: episode.script_content,
      reviewAssets: reviewContext.assets,
      reviewScopes: reviewContext.scriptScenes.map((scene) => scopeForStoryboardScene(reviewContext, { scriptSceneId: scene.id, scene_number: scene.scene_number })),
    }))
    backfillStoryboardAssets(storyboard, assets)
    backfillStoryboardSpace(storyboard, scenes)
    const validation = validateStoryboardImport(storyboard, {
      script: episode.script_content,
      characters, scenes, props,
      // 场景空间分组：跨空间挂载判据的事实源，与出片侧同源（详见 loadSceneSpatialGroups）。
      sceneGroups: loadSceneSpatialGroups(episodeId),
      requireReferenceImages: true,
    })
    const scriptSceneCount = loadScriptSceneRows(episodeId).length
    if (scriptSceneCount > 0 && storyboard.scenes.length !== scriptSceneCount) {
      validation.errors.push({
        code: 'SCENE_COUNT_MISMATCH',
        message: `文件中的分镜场次数 ${storyboard.scenes.length} 与当前剧本场次数 ${scriptSceneCount} 不一致；请确认导入的是本集分镜，或先调整分场大纲`,
      })
      validation.ok = false
    }
    if (!validation.ok) {
      fileRun.finish({
        status: 'draft_invalid',
        saved: false,
        validationErrorCount: (validation.errors || []).length,
        sceneCount: (storyboard.scenes || []).length,
        shotCount: (storyboard.scenes || []).flatMap((scene) => scene.shots || []).length,
        failure: failureSummary({ validationErrors: validation.errors }),
      })
      return res.status(422).json({
        error: formatStoryboardValidationError(validation),
        code: 'STORYBOARD_CONTRACT_INVALID',
        errors: validation.errors,
        warnings: validation.warnings,
        storyboard,
      })
    }
    alertDurationClamps(episodeId, storyboard)
    // 注意：本路由不落库——文件导入是「解析→预览→用户确认导入」三段式，确认前保存会让
    // 取消键失效。落库仍由前端确认后走 POST /:id/storyboard。
    fileRun.finish({
      status: 'success',
      saved: false,
      validationErrorCount: 0,
      semanticPending: (storyboard.scenes || []).flatMap((scene) => scene.shots || []).filter((shot) => shot.semanticReview?.status !== 'pass').length,
      sceneCount: (storyboard.scenes || []).length,
      shotCount: (storyboard.scenes || []).flatMap((scene) => scene.shots || []).length,
      failure: {},
    })
    res.json({ success: true, storyboard, unmatched: storyboard.unmatched || [], validation })
    ok = true
  } catch (err) {
    try {
      recordAlert({
        episodeId, source: 'generateStoryboardFromFile', level: 'error',
        message: `分镜规整失败：${String(err?.message || err).slice(0, 300)}`,
        detail: String(err?.stack || '').slice(0, 2000),
      })
    } catch { /* 告警落库失败不阻断错误响应 */ }
    fileRun.finish({
      status: 'failed',
      saved: false,
      errorMessage: String(err?.message || err).slice(0, 500),
      failure: failureSummary({ error: err?.message || err }),
    })
    res.status(500).json({ error: err.message })
  } finally {
    finishProgress(episodeId, SB_TASK.FROM_FILE, {
      phase: PHASE.DONE,
      done: 1,
      total: 1,
      message: ok ? '分镜规整完成' : '分镜规整已结束',
    })
  }
})

export default router
