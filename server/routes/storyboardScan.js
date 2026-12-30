// 分镜契约扫描端点（W2 治理#6）：跑 validateStoryboardPerformance + validateStoryboardDocument 全套
// 并按镜回写 shots.contract_issues_json。前端质检条的数据源；响应契约已冻结（src/services/api.js 按此消费）。
// document 全套（时长/时间轴/资产/字段）与单镜编辑端点同资产上下文口径——2026-10-08 起并入，
// 此前仅扫 performance，时间轴类问题不可见。
import { Router } from 'express'
import { query, queryOne, execute } from '../db.js'
import { getQualitySummary, recordQualitySnapshot, loadLockedShotNumbers } from '../ai/qualitySnapshots.js'
import { validateStoryboardPerformance, validateStoryboardDocument } from '../ai/storyboardContractValidator.js'
import { loadSceneSpatialGroups } from '../ai/sceneAnchors.js'
import { loadPerfContext } from '../ai/perfContext.js'
import { isUserActionable, buildIssueUserGuide } from '../ai/contractUserView.js'
import { parseScriptDocument } from '../ai/scriptDocument.js'
import { buildScriptBeats } from '../ai/scriptBeats.js'
import { computeBeatCoverage, validateScriptBeatContract } from '../ai/scriptBeatCoverage.js'
import { loadEpisodeBeats } from '../ai/scriptBeatFacts.js'
import { detectOriginStateConflicts, detectEyeStateAmbiguity } from '../ai/originStateConflict.js'
import { recordAlert } from '../ai/alerts.js'
import { loadStoryboardReviewContext, semanticStateForStoredShot } from '../ai/storyboardReviewPersistence.js'
import { attachRuleMetadataToIssues } from '../ai/ruleRegistry.js'

const router = Router()

// 剧本拍点 shadow 扫描（批次1 · 2026-11-12 剧本合同化第一层）：量「动作/定格拍没有被任何
// 镜头的原文片段承接」的存量面。shadow 语义：只落 system_alerts（source=scriptBeatShadow）+
// 控制台摘要，不写 contract_issues_json、不上红条、不拦任何流程——先量误报面（AGENTS.md §10：
// 加机检前先量样本量），批次2 转正时按显式绑定（scriptBeatIds）替代纯文本回映射再定级别。
// 纯 CPU（解析 + 归一化包含比对），失败只 warn 不影响主扫描。
function runBeatShadowScan(episodeId) {
  try {
    const ep = queryOne('SELECT id, project_id, script_content FROM episodes WHERE id = ?', [episodeId])
    if (!ep || !String(ep.script_content || '').trim()) return null
    const metaLabels = query('SELECT label FROM project_script_meta_labels WHERE project_id = ? ORDER BY sort_order, id', [ep.project_id])
      .map((r) => r.label || '')
    // stable_key 用已持久化的分场键（拍点身份与分场对齐）；正文比分场新时多出的场拿不到
    // 键 → 该场拍点跳过（宁可漏报，键在下次保存剧本时补齐）。
    const stableKeys = query('SELECT stable_key FROM episode_script_scenes WHERE episode_id = ? ORDER BY scene_number, id', [episodeId])
      .map((r) => r.stable_key || '')
    const doc = parseScriptDocument(ep.script_content, { source: 'edited', episodeId, metaLabels, stableKeys })
    const beats = buildScriptBeats(doc)
    if (!beats.some((b) => b.kind !== 'dialogue')) return null
    const shots = query(
      `SELECT s.shot_number, s.script_span, ss.title AS scene_label
       FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
       WHERE ss.episode_id = ? ORDER BY ss.scene_number, s.start_time, s.id`,
      [episodeId]
    )
    if (!shots.length) return null
    const coverage = computeBeatCoverage({ beats, shots })
    if (coverage.unmapped.length) {
      recordAlert({
        episodeId,
        source: 'scriptBeatShadow',
        level: 'warn',
        message: `剧本拍点 shadow：${coverage.unmapped.length}/${coverage.total} 个动作/定格拍没有被任何镜头的原文片段承接（shadow 观测，不拦截）——如：${coverage.unmapped.slice(0, 3).map((b) => `「${b.sourceText.slice(0, 24)}」`).join('、')}；请核对分镜是否漏演了这些剧本内容`,
        detail: JSON.stringify(coverage.unmapped).slice(0, 2000),
      })
    }
    console.log(`[scriptBeatShadow] ep${episodeId}: ${coverage.mappedCount}/${coverage.total} 个动作/定格拍已承接，unmapped=${coverage.unmapped.length}`)
    return coverage
  } catch (e) {
    console.warn('[scriptBeatShadow] 扫描失败:', e.message)
    return null
  }
}

function scanContractIssues(episodeId) {
  const shots = query(
    `SELECT s.*, (SELECT g.segment_number FROM segments g WHERE g.id = s.segment_id) AS segment_number
     FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
     WHERE ss.episode_id = ? ORDER BY ss.scene_number, s.start_time, s.id`,
    [episodeId]
  )
  const scenes = query('SELECT id, scene_number, title, location_refs_json FROM storyboard_scenes WHERE episode_id = ? ORDER BY scene_number', [episodeId])
  const sceneMap = new Map(scenes.map((s) => [s.id, s]))
  const doc = { scenes: [] }
  const byScene = new Map()
  for (const s of shots) {
    const key = s.storyboard_scene_id
    if (!byScene.has(key)) {
      byScene.set(key, { sceneNumber: sceneMap.get(key)?.scene_number, title: sceneMap.get(key)?.title, location_refs_json: sceneMap.get(key)?.location_refs_json || '', shots: [] })
      doc.scenes.push(byScene.get(key))
    }
    byScene.get(key).shots.push(s)
  }
  // R5 中英方位镜像需要 name↔name_en 映射（final_frame 角色名中英混用）；
  // R8 资产↔画面对应需要完整资产清单（角色+场景+道具）与 ID→名字映射。
  // 段级校验（P2 段末定格 / P3 段级站位）需要 segments 表的站位声明（segment_id → blocking_plan）。
  const segmentBlocking = Object.fromEntries(
    query('SELECT s.id, s.blocking_plan FROM segments s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id WHERE ss.episode_id = ?', [episodeId])
      .map((r) => [String(r.id), r.blocking_plan || ''])
  )
  // 本集角色（资产口径）：document 校验的 name↔name_en 映射与原文状态对撞机检共用同一份，
  // 不重复查库。
  const episodeCharacters = query('SELECT name, name_en, image_url FROM characters WHERE episode_id = ?', [episodeId])
  const result = validateStoryboardPerformance(doc, loadPerfContext(episodeId, {
    // 告警集归属（2026-11-18，审计 P2-6）：护栏扫描自身异常（guardrailScanFailed 等）此前
    // 落 episodeId=null，集级告警面板看不到——scan-contract 是质检红条与 QG 的主消费路径。
    episodeId,
    scenes: query('SELECT title, image_url FROM scenes WHERE episode_id = ?', [episodeId]),
    props: query('SELECT name, image_url FROM props WHERE episode_id = ?', [episodeId]),
    segmentBlocking,
    assetNamesById: {
      // character_ids_json 存的是 project_characters.id（项目级），不是 characters.id
      // （集级副本）——与 compileShot.collectShot 的匹配字段保持一致。
      character: Object.fromEntries(query('SELECT id, name FROM project_characters').map((r) => [String(r.id), r.name])),
      scene: Object.fromEntries(query('SELECT id, title AS name FROM scenes WHERE episode_id = ?', [episodeId]).map((r) => [String(r.id), r.name])),
      prop: Object.fromEntries(query('SELECT id, name FROM props WHERE episode_id = ?', [episodeId]).map((r) => [String(r.id), r.name])),
    },
  }))
  const docResult = validateStoryboardDocument(doc, {
      characters: episodeCharacters,
    scenes: query('SELECT title, image_url FROM scenes WHERE episode_id = ?', [episodeId]),
    props: query('SELECT name, image_url FROM props WHERE episode_id = ?', [episodeId]),
    // 剧本原文（2026-11-18，审计 P2-10）：SCRIPT_SPAN_NOT_IN_SCRIPT 判据要求 context.script，
    // 此前 scan 路径不带 → 该判据恒不跑，扫描页看不到 span 漂移（只有保存/PUT 内联在判）。
    script: queryOne('SELECT script_content FROM episodes WHERE id = ?', [episodeId])?.script_content || '',
    // 场景空间分组（场景名 → scene_analysis.spatial_group）：跨空间挂载判据的事实源，
    // 与出片侧同源（详见 loadSceneSpatialGroups）；纯 SELECT，不调 ensureSceneAnalysis。
    sceneGroups: loadSceneSpatialGroups(episodeId),
    requireReferenceImages: true,
  })
  // 剧本合同机检（批次2c · 第二层）：结构化拍点事实 vs 镜语义结构，全部库内行、零文本反推。
  // 已核对（confirmed）拍点违约 = error → 进红条 + 按镜落 contract_issues_json（出片闸自动硬拦）；
  // 未核对拍点 = warning（D1 分级）。拍点未生成（存量集未重新保存剧本）时本检查空转。
  let beatResult = { errors: [], warnings: [] }
  let episodeBeats = []
  try {
    const { beats } = loadEpisodeBeats(episodeId)
    episodeBeats = beats
    if (beats.length) {
      const beatBindings = query(
        `SELECT sb.shot_id AS shotId, sb.beat_id AS beatId
         FROM shot_script_beats sb JOIN episode_script_beats b ON b.id = sb.beat_id
         WHERE b.episode_id = ?`,
        [episodeId]
      )
      // 场终局闭环数据：每场最后一镜（时间轴序，顺序遍历末次赋值即末镜）；
      // 无 stable_key 关联的场跳过（终局检查按剧本场对齐，猜不出对应关系就不猜）。
      const lastShotIdOfScene = new Map()
      for (const r of query(
        `SELECT s.id AS shot_id, ess.stable_key AS stable_key
         FROM shots s
         JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
         JOIN episode_script_scenes ess ON ess.id = ss.script_scene_id
         WHERE ss.episode_id = ? ORDER BY ss.scene_number, s.start_time, s.id`,
        [episodeId]
      )) {
        if (r.stable_key) lastShotIdOfScene.set(r.stable_key, Number(r.shot_id))
      }
      beatResult = validateScriptBeatContract({ beats, bindings: beatBindings, shots, lastShotIdOfScene })
    }
  } catch (e) {
    console.warn('[scan-contract] 剧本合同机检失败（本层跳过，不阻断主扫描）:', e.message)
    beatResult = { errors: [], warnings: [] }
  }
  // 原文状态 vs 镜头描述对撞（2026-11-23）：剧本已写明的人物状态（睁眼/闭眼）被分镜创作"合理化"
  // 改写（ep48 实证：原文「布布睁着眼睛」→ 分镜写成闭眼睡姿；原文「一二闭着眼睛」→ 为让口型
  // 可见写成半睁/睁开）。零 LLM、纯字符串判定，同一份数据两次结果完全一致——LLM 复核员对同一稿
  // 两次结论不同，不能当防线。warn 级：只提示、不进红条、不拦生成/出片（判据边界见模块头注释）。
  let originStateWarnings = []
  try {
    originStateWarnings = detectOriginStateConflicts({
      beats: episodeBeats,
      shots,
      knownCharacters: episodeCharacters.map((c) => c.name),
    })
    // 状态歧义（2026-11-23 二改）：状态词没绑到具体角色、且本镜在场角色事实状态相反时提示。
    // 与上面的「写反了」互补——它判不出对错，但「写不清」本身就是缺陷（模型只能自己猜）。
    originStateWarnings = originStateWarnings.concat(detectEyeStateAmbiguity({
      beats: episodeBeats,
      shots,
      knownCharacters: episodeCharacters.map((c) => c.name),
    }))
  } catch (e) {
    console.warn('[scan-contract] 原文状态对撞机检失败（本层跳过，不阻断主扫描）:', e.message)
    originStateWarnings = []
  }
  // 锁定只冻结自动改写；错误与建议仍需显示，锁定不能作为质量通过证据。
  const lockedShots = loadLockedShotNumbers(episodeId)
  const reviewContext = loadStoryboardReviewContext(episodeId)
  const semanticSummary = { total: shots.length, pass: 0, clearConflict: 0, uncertain: 0, stale: 0, notChecked: 0, pending: 0, shots: [] }
  const semanticErrors = []
  const semanticWarnings = []
  const messages = {
    'clear-conflict': ['SEMANTIC_REVIEW_CONFLICT', '当前稿的语义复核已发现明确冲突，请修正责任镜后重新核对'],
    uncertain: ['SEMANTIC_REVIEW_UNCERTAIN', '当前稿语义尚待核对；可保存草稿，出片前需复核或明确人工确认'],
    stale: ['SEMANTIC_REVIEW_STALE', '原文、资产或镜头内容在语义核对后发生变化，旧的通过结论已过期'],
    not_checked: ['SEMANTIC_REVIEW_NOT_CHECKED', '本镜尚无对应当前稿的语义核对记录；结构扫描未发现问题不代表语义已核对'],
  }
  const countKey = { pass: 'pass', 'clear-conflict': 'clearConflict', uncertain: 'uncertain', stale: 'stale', not_checked: 'notChecked' }
  for (const shot of shots) {
    const state = semanticStateForStoredShot(shot, reviewContext, sceneMap.get(shot.storyboard_scene_id))
    const status = state.status === 'pass' && !state.sourceChecked ? 'not_checked' : state.status
    shot.semanticReviewState = { ...state, status }
    semanticSummary[countKey[status] || 'notChecked']++
    if (status !== 'pass') semanticSummary.pending++
    semanticSummary.shots.push({ shotId: shot.id, shotNumber: shot.shot_number, ...shot.semanticReviewState })
    if (status === 'pass') continue
    // 2026-11-23 裁定：确认不整集拦截，冲突镜以黄条定位（semanticSummary 同步记账）；
    // 但出片闸 evaluateVideoSemanticGate 对 clear-conflict 硬拦且 confirmUnverified 不放行。
    // 黄条文案必须如实写明「该镜出片前需修正」，不能写「不阻断出片/可忽略」误导用户点出片撞 422。
    if (status === 'clear-conflict') {
      semanticWarnings.push({ code: 'SEMANTIC_REVIEW_SUGGESTION', shotId: shot.id,
        message: `镜 ${shot.shot_number}：语义复核发现与原文冲突的待修正项（该镜出片前需先修正；不影响本集确认与其它镜头出片）`,
        shotNumber: shot.shot_number })
      continue
    }
    const [code, message] = messages[status] || messages.not_checked
    const issue = { code, message: `镜 ${shot.shot_number}：${message}`, shotNumber: shot.shot_number, shotId: shot.id }
    semanticWarnings.push(issue)
  }
  return {
    shots,
    lockedShots,
    semanticSummary,
    result: {
      errors: attachRuleMetadataToIssues([...result.errors, ...docResult.errors, ...beatResult.errors, ...semanticErrors]),
      warnings: attachRuleMetadataToIssues([...result.warnings, ...docResult.warnings, ...beatResult.warnings, ...originStateWarnings, ...semanticWarnings]),
    },
  }
}

// 扫描 + 按镜回写 contract_issues_json（无命中的镜也写空结果，清掉历史命中）。
// 供 scan-contract 端点与 episodes.js 编辑类端点（PUT/重生成/版本回退/拆段/合并）共用：
// 编辑改了内容后自动复检，质检红绿灯不再停留在上次扫描的旧快照（编辑期间快照失真：
// 改好了红条不消、改坏了绿灯不亮，出片提交门只跑 Import 层查不到台词时长类问题）。
// 纯 CPU 校验、零 LLM、同步执行，失败只 warn 不阻断调用方（编辑本身已成功）。
export function applyContractScan(episodeId) {
  const { shots, result, lockedShots, semanticSummary } = scanContractIssues(episodeId)
  const scannedAt = new Date().toISOString()
  if (!shots.length) return { shots, result, issues: [], scannedAt, semanticSummary }

  // 按镜归组 + 回写（无命中的镜也写空结果，清掉历史命中）
  const shotNumById = new Map(shots.map((s) => [Number(s.id), String(s.shot_number || '')]))
  const issueMap = new Map()
  const absorb = (list, key) => {
    for (const it of list) {
      const num = String(it.shotNumber || (it.shotId != null ? shotNumById.get(Number(it.shotId)) || '' : ''))
      if (!issueMap.has(num)) issueMap.set(num, { errors: [], warnings: [] })
      issueMap.get(num)[key].push({
        code: it.code,
        message: it.message,
        ...(it.expected !== undefined ? { expected: it.expected } : {}),
        ...(it.actual !== undefined ? { actual: it.actual } : {}),
        ...(it.evidence ? { evidence: it.evidence } : {}),
      })
    }
  }
  absorb(result.errors, 'errors')
  absorb(result.warnings, 'warnings')

  const issues = []
  for (const s of shots) {
    const num = String(s.shot_number)
    const hit = issueMap.get(num) || { errors: [], warnings: [] }
    let previous = {}
    try { previous = JSON.parse(s.contract_issues_json || '{}') } catch { }
    if (!previous || typeof previous !== 'object' || Array.isArray(previous)) previous = {}
    execute('UPDATE shots SET contract_issues_json = ? WHERE id = ?', [
      JSON.stringify({ ...previous, scannedAt, errors: hit.errors, warnings: hit.warnings }),
      s.id,
    ])
    if (hit.errors.length || hit.warnings.length) {
      issues.push({ shotId: s.id, shotNumber: s.shot_number, errors: hit.errors, warnings: hit.warnings, semanticReviewState: s.semanticReviewState })
    }
  }
  runBeatShadowScan(episodeId)
  return { shots, result, issues, scannedAt, semanticSummary }
}

// POST /:episodeId/storyboard/scan-contract
// → { ok, scannedAt, issues: [{ shotId, shotNumber, errors: [{code,message}], warnings: [{code,message}] }], userIssueCount }
// userIssueCount：与 auto-fix remaining 同口径的"用户可自助"错误数（过滤 R 系启发式与
// 内部规则码，分类单一事实源 ai/contractUserView.js）——红条计数用它，保证一键修复
// 后红条能真正归零，不出现"发现 N 处问题却永远修不掉"。
router.post('/:episodeId/storyboard/scan-contract', (req, res) => {
  const episodeId = Number(req.params.episodeId)
  if (!episodeId) return res.status(400).json({ error: '缺少 episodeId' })

  const { shots, result, issues, scannedAt, semanticSummary } = applyContractScan(episodeId)
  const episodeMeta = queryOne('SELECT outline_version, storyboard_source FROM episodes WHERE id = ?', [episodeId])
  // 空分镜 = 尚未开始，不是故障：SCENES_EMPTY/SHOTS_EMPTY 是校验器对零数据的兜底报错，
  // 若照实落快照，顶部质量状态会把"还没有分镜"渲染成红色故障（ep41 实证：进页面即自动
  // 扫描，空集永远 2 错且一键修复也无分镜可修）。与下方响应（issues: []）及 auto-fix
  // 空分镜口径（episodes.js 空 scenes 记 pass）保持一致：空集记 pass，不上错误。
  const emptyStoryboard = !shots.length
  try {
    recordQualitySnapshot({
      episodeId,
      stage: 'storyboard',
      triggerType: 'scan-contract',
      status: !emptyStoryboard && result.errors.length ? 'issues' : 'pass',
      errors: emptyStoryboard ? [] : result.errors,
      warnings: emptyStoryboard ? [] : result.warnings,
      outlineVersion: episodeMeta?.outline_version || 0,
      storyboardSource: episodeMeta?.storyboard_source || '',
    })
  } catch (e) {
    console.warn('[quality-snapshot] storyboard scan 记录失败:', e.message)
  }
  if (!shots.length) return res.json({ ok: true, scannedAt, issues: [], userIssueCount: 0, semanticSummary, quality: getQualitySummary(episodeId) })

  // 机检提示（WARN 级）的用户视角列表：与错误同一过滤口径（isUserActionable）——
  // R 系启发式可能是导演意图（contractUserView.js 明令"不作为问题给用户看"），
  // 不进用户面板；QG/契约类 WARN 保留，供用户参考（只报不改，不计入红条）。
  const shotIdByNumber = new Map(shots.map((s) => [String(s.shot_number || ''), s.id]))
  const resolveIssueShotId = (it) => it.shotId ?? shotIdByNumber.get(String(it.shotNumber || '')) ?? null
  // 小白卡视图 guide（2026-12-28）：文案与选项单一事实源 contractUserView.buildIssueUserGuide。
  // 原 code/message 原样保留（前端 isPositionIssueItem 等判据继续读原 message），guide 只供展示与跳转。
  const shotById = new Map(shots.map((s) => [Number(s.id), s]))
  const prevShotById = new Map()
  const idxByShotId = new Map()
  for (let i = 0; i < shots.length; i += 1) {
    prevShotById.set(Number(shots[i].id), i > 0 ? shots[i - 1] : null)
    idxByShotId.set(Number(shots[i].id), i)
  }
  const hasLockedShots = shots.some((s) => Number(s.locked) === 1)
  const withGuide = (it) => {
    const shotId = resolveIssueShotId(it)
    const shotRow = shotId != null ? (shotById.get(Number(shotId)) || null) : null
    const key = `${shotRow?.id || it.shotNumber || ''}:${it.code}:${idxByShotId.get(Number(shotRow?.id)) ?? 0}`
    return {
      code: it.code, message: it.message, shotNumber: String(it.shotNumber || shotRow?.shot_number || ''), shotId,
      guide: buildIssueUserGuide(it, {
        key, shotRow, prevShotRow: shotRow ? prevShotById.get(Number(shotRow.id)) : null, hasLockedShots,
      }),
    }
  }
  const userWarnings = (result.warnings || [])
    .filter(isUserActionable)
    .map(withGuide)

  // 用户可见的 ERROR 明细（2026-11-23）：此前只返回 userIssueCount 这个数字，前端红条仅显示
  // 「发现 N 处质检问题」，不列具体是哪一镜、错在哪——用户点「修复」才知道，而无法自动修复的
  // 项（如 CHARACTER_APPEARANCE_CONFLICT）连修都修不了，等于看不到诊断。明细与计数同用
  // isUserActionable 单一口径，避免前端自建第二份过滤规则。
  // 同镜同 code 去重（本路由注释声明 userIssueCount 与 auto-fix remaining 同口径）：多层校验偶发
  // 对同一镜同一码各报一条时，不去重会让红条计数 > remaining 清单去重后的合计数。
  const shotNumByIdForErr = new Map(shots.map((s) => [Number(s.id), String(s.shot_number || '')]))
  const seenErrKey = new Set()
  const userErrors = []
  for (const it of (result.errors || [])) {
    if (!isUserActionable(it)) continue
    const num = String(it.shotNumber || (it.shotId != null ? shotNumByIdForErr.get(Number(it.shotId)) || '' : ''))
    const k = `${num}:${it.code}`
    if (seenErrKey.has(k)) continue
    seenErrKey.add(k)
    userErrors.push(withGuide(it))
  }

  res.json({
    ok: true,
    scannedAt,
    issues,
    userIssueCount: userErrors.length,
    userWarnings,
    userErrors,
    semanticSummary,
    quality: getQualitySummary(episodeId),
  })
})

router.get('/:episodeId/quality-summary', (req, res) => {
  const episodeId = Number(req.params.episodeId)
  if (!episodeId) return res.status(400).json({ error: '缺少 episodeId' })
  res.json({ success: true, quality: getQualitySummary(episodeId) })
})

export { scanContractIssues }
export default router
