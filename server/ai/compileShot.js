// 唯一编译器（2026-10-07 批3）：分镜数据 → 镜稿（shotCard）。
//
// 职责边界（与 routes/generate-video.js 的分工）：
//   · 本文件：收集参考（角色/场景/道具/尾帧锚/音色）→ 组装提示词（三道预算防线）
//     → 平台侧增强（可选）→ 定稿镜稿（落库 shot_prompt_snapshots）。
//   · 路由执行器：提交前校验 → 调本编译器 → 提交工作流 → 成片回写。不碰编译细节。
//
// 搬迁说明：本文件由两处合并而成——
//   · v4Video.js 的组装器层（buildShotVideoPromptV4 及专用 helper）：v4Video 瘦身为
//     「H3 槽位协议 + 提交组装」层（runWorkflow/upload/下载/尾帧抽取留在那里）。
//   · generate-video.js 执行器的编译段（参考收集器/锚决策/预算摘除/快照/增强）：
//     执行器瘦身为「校验 → 编译 → 提交 → 回写」。
// 行为与原实现逐行一致（sed 原样搬迁 + 编排函数按原顺序调用）。

import crypto from 'node:crypto'
import fs from 'node:fs'
import { query, queryOne, execute } from '../db.js'
import { continuityTailImagePath, continuityTailImageUrl, uploadsDir } from '../paths.js'
import { resolveLocalMedia } from './runninghub.js'
import { extractTailClipForContinuity, normalizeVideoParams } from './v4Video.js'
import { recordAlert } from './alerts.js'
import { classifyShotCombat } from './shotClassifier.js'
import { renderTimingPlan, renderExplicitHoldEn } from './shotTimingPlan.js'
import { PROMPT_COMPILER_VERSION } from './promptCompilerVersion.js'
import { stateViewsForShot } from './shotState.js'
import { loadEpisodeBeats } from './scriptBeatFacts.js'
import { effectiveEyeStatesPerShot } from './originStateConflict.js'
import { bindLocationRefs } from './storyboardStateContract.js'
import { locationRefsForShot, stateLocationRefs, parseStateArray, stateValue } from '../../shared/storyboardState.js'
import { config } from '../config.js'
import { RULE_REGISTRY, ruleIdForCode } from './ruleRegistry.js'
import { analyzePromptBudget } from './promptBudget.js'
import { assertDirectorPrompt } from './directorContract.js'
import { resolveWorkflowId } from '../modelConfig.js'
import { mergeMasterIntoEpisodeCharacters } from '../characterLibrary.js'
import { TYPE_PROP } from './assetTypes.js'
import { resolveState } from './assetState.js'
import { resolvePropName } from './propNameMatch.js'
import { parseIdArr } from './assetIds.js'
import { parseSemanticArray, resolveCharacterVisibility, renderPresenceEntryEn } from './shotSemantics.js'
import {
  clean as cleanShared, pickEnglish, stripResidualCjk, resolveAssetName, truncateStyle,
  pickInjectableEnglish, cleanDesc, lowerFirst, resolveDesc, normalizeTone, stripLeadingShotSize,
  reconcileShotSizeScale, resolvePlaceholderSubjectNames, tagSubjectFirstMentions, identityFeatures,
  CJK_DIRTY_RE, normalizeCjkPunct,
} from './shared.js'
import { parseDialogue } from './dialogue.js'
import { emotionVisualOf } from './toneLexicon.js'
import {
  translateShotFields, translateShotSize, translateCameraMovement,
  translateCameraAngleElevation, translateLens, translateColorLighting, translateTone,
  translateWorldStateOnly, translateEnvironmentBaseline, detectDialogueLang, buildGlobalSpeakerMap, detectStyleBansFilmLook,
} from './h3PromptTranslator.js'
import { getStoryboardProvider } from '../storyboard/providers/index.js'
import { isHardCutTransition, shouldCarryContinuityToNextShot, detectObjectiveContinuity, parseTransition, canInheritWorldState } from './postHooks.js'
import { translateShotForCompile, loadEpisodeAssetNameMap, parseBlockingPlanEn } from './shotEnglish.js'
import { dedupeStateModifierPhrases, stripStateModifiers } from './stateModifiers.js'
import { declaredFacesOf } from './faceFeatureGuard.js'
import { scanMediumConflicts, FLAT_MEDIUM_RE } from './renderMediumGuard.js'
import { compileVideoSemantics, filterOffscreenStateEntries, splitStateEntries } from './videoSemantics.js'
import { normalizeReferenceSet } from './referenceSet.js'
import { compactVideoStyle, stripShotLanguage, stripShotLanguageZh } from './styleLexicon.js'
import { buildStyleSlotEnText } from './styleSlots.js'
import { findShotCard, saveShotCard, buildPromptSnapshotInput } from './shotCard.js'
import { getEnginePack, workflowKeyForEngine, DEFAULT_VIDEO_ENGINE } from './videoEngines.js'
// ctxir 出片提示词管线（设计定稿 v2 §4.4）：整稿分流（IR 稿即 effectivePrompt），旁路 translate 注入与英文装配
import { isCtxirPipeline, runContextIr, assertIrPromptUsable, irPromptCharLimit } from './ctxir.js'
import { buildIrBrief } from './ctxirBrief.js'
import { isSixsegPipeline, buildSixsegPrompt } from './sixsegPrompt.js'

// 表演行「反应」段判定（2026-11-01 提升为导出）：表演行四段式有两种在产写法——中文标签
// 「目标|障碍|战术|反应」与英文标签 objective{...}|...|reaction{...}（同一 acting-rules 契约
// 的两种落法）。此前只认中文「反应」
// 二字，英文标签的镜全部误报（ep41 4-1~4-4 ×4 实证：detail 里 reaction{...} 明明在，告警
// 仍发）。启动对账（alertReconcile）复核存量告警复用同一判据，避免两份词表漂移。
// 2026-12-21 起 goal 不再进投喂，本判据只剩分镜层与存量告警对账两个消费点，保留不动。
const PERFORMANCE_REACTION_RE = /反应|reaction\s*[{？？]/i
export function hasPerformanceReactionSegment(goalZh) {
  return String(goalZh || '')
    .split('|')
    .some((x) => PERFORMANCE_REACTION_RE.test(x))
}

// 弱否定观测词表：唯一事实源在 negationRules.js（2026-11-01 翻译出口闸/编译期观测/启动对账
// 三方共用）。此处导入供本模块编译期扫描使用，并转出保持既有导入点（alertReconcile 等）兼容。
import { WEAK_NEGATION_RE } from './negationRules.js'
import { stripCarriedFraming } from './worldStateCarry.js'
export { WEAK_NEGATION_RE }

// 从 world_state 文本中抽取角色名：支持「@角色名」与「角色名：状态」两种排版。
// 与 storyboardContractValidator 的同类提取同口径（软接续在场角色的事实源）。
// 修复（2026-10-11）：第二条正则的字符类未排除 @，文本「@大白熊：…」会把前导 @ 一并
// 吞进捕获组，产出带 @ 前缀的脏名。统一在捕获后 strip 前导 @，保证名字干净。
function worldStateCharacterNames(text) {
  const names = []
  const stripAt = (s) => String(s || '').replace(/^@+/, '').trim()
  // 分隔符三种排版「：」「:」「=」统一兼容（存量数据三种都在用），与 videoSemantics 同口径。
  for (const m of String(text || '').matchAll(/@([^\s·：:=，,。；;]+)/g)) names.push(stripAt(m[1]))
  for (const m of String(text || '').matchAll(/(?:^|[；;·\s])([^\s·：:=，,。；;]{1,12})[：:=]/g)) names.push(stripAt(m[1]))
  return names.filter(Boolean)
}

// 查时间轴上一镜的在场角色（characters ∪ world_state_out 提及的角色）。
// 供承接镜的「角色不许消失」声明使用；查不到上一镜返回空数组。
function previousShotPresenceNames(shot) {
  try {
    const prev = queryOne(
      `SELECT s.characters, s.world_state_out
         FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
        WHERE ss.episode_id = ? AND s.id != ? AND s.start_time < ?
        ORDER BY s.start_time DESC, s.id DESC LIMIT 1`,
      [shot.episode_id, shot.id, Number(shot.start_time) || 0],
    )
    if (!prev) return []
    const names = new Set()
    try { for (const n of JSON.parse(prev.characters || '[]')) { const v = String(n || '').trim(); if (v) names.add(v) } } catch { }
    try { for (const n of JSON.parse(String(shot.characters || '[]'))) { const v = String(n || '').trim(); if (v) names.add(v) } } catch { }
    // 部位/状态引用归约（与 h3PromptTranslator 的 reduceAtToken 同口径，2026-10-11 实锤）：
    // world_state 里「大白熊右前爪」这类「角色名+部位/状态」词必须归约到主体角色，
    // 否则 zhNamesToEn 只翻前缀，产出 "Great White Bear右前爪" 混血伪角色写进承接声明。
    const knownSorted = [...names].sort((a, b) => b.length - a.length)
    for (const raw of worldStateCharacterNames(prev.world_state_out)) {
      const reduced = knownSorted.find((d) => raw === d || raw.startsWith(d)) || raw
      names.add(reduced)
    }
    return [...names]
  } catch {
    return []
  }
}

const shotCharacterNames = (raw) => {
  try { const v = typeof raw === 'string' ? JSON.parse(raw) : raw; return Array.isArray(v) ? v : [] } catch { return [] }
}

// 机位视角面（front / rear / ''）：由 world_state_in 声明的朝向推导，供「侧45度」这类
// 无前后符号的机位补回 front/rear three-quarter。2026-10-26 治 seg240——中文「侧45度」
// 在 Skill 机位体系里是正面系（对话默认机位），英译却中性，模型只能靠人物朝向+运镜自行
// 补，实测把机位放到人物背后。只认分镜声明的朝向，混合声明（既有朝镜头又有背对）返回空，
// 由分镜自己说清楚，装配器不猜。
export function cameraViewSideOf(worldStateIn, { names = [], description = '' } = {}) {
  // 只认文本里写明的朝向词。profile（侧对镜头）与 mixed（既有朝镜头又有背对）都不构成前后依据。
  const facingOf = (text) => {
    const s = String(text || '')
    if (!s) return ''
    const rear = /背对镜头|背朝镜头|背向镜头|面朝画面深处|朝画面深处|面朝纵深|朝纵深/.test(s)
    const front = /面朝镜头|朝镜头|正对镜头|面向镜头|面朝画面外|朝画面外|向镜头方向/.test(s)
    const profile = /侧对镜头|侧面向镜头|侧身对镜头/.test(s)
    if (rear && front) return 'mixed'
    if (rear) return 'rear'
    if (front) return 'front'
    return profile ? 'profile' : ''
  }
  const verdict = (v) => (v === 'front' || v === 'rear' ? v : '')
  // 1) 本镜画面描述写明了朝向 → 以它为准：它是本镜取景的事实源。
  const fromDesc = facingOf(description)
  if (fromDesc) return verdict(fromDesc)
  // 2) 否则只看开场状态里「本镜在场角色」的朝向小句。开场状态是上一镜的收尾/段首站位，
  //    场外角色的朝向不属于本镜画面——此前整段扫描，镜 3-2（画面只有小狗）因场外的「一二背对镜头」
  //    被写成 rear three-quarter。未传在场角色名单时退回整段扫描（旧调用形状）。
  const clauses = String(worldStateIn || '').split(/[；;\u000a]/).map((c) => c.trim()).filter(Boolean)
  const inShot = (Array.isArray(names) ? names : []).map((n) => String(n || '').trim()).filter(Boolean)
  const scoped = inShot.length ? clauses.filter((c) => inShot.some((n) => c.includes(n))) : clauses
  const verdicts = scoped.map(facingOf).filter(Boolean)
  if (!verdicts.length) return ''
  if (verdicts.some((v) => v === 'mixed' || v === 'profile')) return ''
  return verdicts.every((v) => v === verdicts[0]) ? verdict(verdicts[0]) : ''
}

// ── 编译编排：分镜 + 任务参数 → 镜稿 ─────────────────────────────────────────
// 返回提交段所需的全部产物；任何失败抛异常（执行器统一 catch 回报任务失败）。
export async function compileShotCard({ shot, shotId, params = {}, updateProgress = () => {}, engine = '' }) {
  const { aspectRatio, megapixels, duration, secondPass, seed, readOnly = false, refImageSize: refImageSizeOverride, h3VideoContinuation: videoContOverride } = params
  const { aspectRatio: normalizedAspectRatio, megapixels: normalizedMegapixels, duration: normalizedDuration } = normalizeVideoParams({ aspectRatio, megapixels, duration: duration ?? shot.duration })

  // ── 出片引擎能力（2026-10-16）─────────────────────────────────────────────
  // 编译期必须知道本次走哪套工作流：不同工作流的下发通道不同（音色槽数 / 是否支持
  // 视频续写），而 prompt 里的 <Audio N> / <Video 1> 是「声明注入素材」的契约——
  // 声明了却没注入就是死标签（官方 ref-en L35/L147），比不声明更糟。
  // 此前本函数不接收 engine，一律按「3 音色槽 + 支持续写」的 V5 口径编译；换到
  // 不支持音色的工作流（如双采 h3dual，图内无 LoadAudio、无 ref_audios 槽）时，
  // prompt 照常写 <Audio N> 而平台一个音色都不上传，成片音色随机且无从排查。
  // 缺省（未声明 capabilities 的引擎）按「都不支持」处理，与 v4Video 提交层同口径。
  // 未传 / 未知引擎回落默认引擎的能力：不这么兜，历史调用方（不传 engine）会掉到
  // 0 音色槽，等于把 V5 的音色通道悄悄关掉——能力缺失必须显式声明，不能靠缺省漂出来。
  const pack = getEnginePack(engine) || getEnginePack(DEFAULT_VIDEO_ENGINE)
  const audioSlotCount = Math.max(0, Number(pack?.capabilities?.audioRefs) || 0)
  const canContinueVideo = pack?.capabilities?.continuationVideo === true
  // 图槽上限同样按引擎能力收口：6 槽工作流（如文武双全 h3yz）必须在编译期就按 6
  // 截断并走下方 droppedByTrim 阻断，不能先按全局 9 编出 <Picture 7~9> 再到提交层失败。
  // 与提交层 v4Video 同口径：引擎 imageRefs 优先，未声明时回退全局配置。
  const maxVideoRefs = Math.max(1, Number(pack?.capabilities?.imageRefs) || Number(config.video?.h3RefImageSlots) || 9)
  const workflowKey = workflowKeyForEngine(engine)

  const ctx = loadStyleAndAssetRows(shot.episode_id)
  const isCombat = resolveIsCombat(shot)
  // 打斗提示词块措辞抽为 buildCombatNote（2026-10-14，段路径共用单一事实源；措辞与旧内联版逐字一致）。
  const combatNote = isCombat ? buildCombatNote(ctx.stylePrompt, ctx.stylePromptEn, ctx.styleLabelEn, shot) : ''
  const finalStyleEn = ctx.stylePromptEn
  const finalStyle = ctx.stylePrompt

  const collector = createRefCollector({ episodeId: shot.episode_id, ctx, scopeLabel: '镜', maxVideoRefs })

  // 参考图只取定稿分镜声明的本镜资产。平台不再把上一镜角色补进本镜，
  // 否则会把“重新构图”的近景/插入镜改写成上一镜的构图。
  collector.collectShot(shot, shotId)

  // 参考锚方案演进：
  // 2026-09-21 拍板（静态四锚）：只喂角色/场景/道具，停用链式锚。
  // 尾帧软接续：只有分镜明确声明连续承接时才接力；空值不由平台解释。
  // （见下方注入块），解决跨镜拼接感；错误放大风险由 seam_alert 409 锁链 + 人工重生上一镜兜底。
  // 尾帧目标 frame_url2 仍维持停用。
  //
  // 首帧锚已下线（2026-10-04 用户拍板）：出片不再把 frame_url 当「开场必须一致」的
  // 强约束锚挂进参考图与 prompt 声明。机位/构图/地标交由镜头语言列（shot_type /
  // camera_* / composition）与场景图承担；分镜页生成首帧图的能力保留（frame_url
  // 字段不动），仅不再进入出片链路。
  collector.trimToMax()

  const gridDlg = parseDialogue(shot.dialogue)
  const speakingNames = new Set(
    gridDlg
      .filter((d) => cleanShared(d?.text || d?.line || d?.content))
      .map((d) => cleanShared(d?.character || d?.speaker || d?.name))
      .filter(Boolean)
  )
  // ★ 说话顺序（2026-10-20 假设 M 实锤后引入）：本镜台词里每个说话人**首次开口**的先后。
  // H3 实测（seg177 四版成片、两种提示词结构对照）**不按声明分配音色**，而是
  // 「先说话的角色 ← Audio 1，后说话的 ← Audio 2」——行内显式的
  // "in the voice timbre referenced from <Audio N>" 也被无视。
  // 故音色槽必须按说话顺序排（见 buildAudioRefs），让模型的启发式天然拿到正确文件。
  const speakingOrder = [...speakingNames] // Set 已按插入序 = 首次开口序

  // 台词缺说话人 = 不可渲染：不知道谁说的话，出片必然把这句话（连同音色）错配给某个可见
  // 角色，且成片上看不出来（"有人说话了"，看不出说错人）。故：
  //   · 单条 → 按 (a) 形态出片：该行不写主语、不挂音色（裸 <d>，不归属任何人）+ error 告警
  //   · ≥2 条 → 直接阻断出片：多条无指称台词会被模型安给同一个随机角色，风险叠加，
  //     且没有"损伤最小"的渲染形态可用（prompt-consistency-engineer 裁定）
  // 不静默丢弃台词：台词是用户的创作内容，编译器无权撤；音色是绑定产物，无锚定就该撤。
  const noSpeakerLines = gridDlg.filter(
    (d) => cleanShared(d?.text || d?.line || d?.content) && !cleanShared(d?.character || d?.speaker || d?.name)
  )
  if (noSpeakerLines.length >= 2) {
    throw new Error(`镜 ${shot.shot_number} 有 ${noSpeakerLines.length} 条台词没写说话人：出片无法判定谁在说话，多条无指称台词会被模型安给同一个随机角色（成片看着"有人说话了"，实际说错人）。请在分镜页给这些台词补上说话人后重出`)
  }
  if (noSpeakerLines.length) {
    recordAlert({
      episodeId: shot.episode_id, shotId, shotNumber: shot.shot_number,
      source: 'dialogueSpeakerMissing', level: 'error',
      message: `镜 ${shot.shot_number} 有 ${noSpeakerLines.length} 条台词没写说话人：出片提示词里指不了名，无法归属到具体角色（该行按"不归属任何人"渲染，不挂音色）。请在分镜页给这些台词补上说话人`,
      detail: JSON.stringify(noSpeakerLines.map((d) => String(d?.text || d?.line || d?.content || '').slice(0, 120))).slice(0, 2000),
    })
  }
  // —— 画外字段「有没有跑到」可见化（info 级、只统计有台词的镜）——
  // 本轮所有画外音分支（§4.4 四象限分流、唇部闭合三道门、retention 谓语分流、具名补位）
  // 都以 dialogue[].offscreen / voiceover 为前提。实测全库 101 镜 / 7 条台词里这两个键
  // 出现 0 次（存量分镜生成于新契约之前）→ 分支目前全部空转。而"空转"与"验证通过"在回归
  // 输出里长得一模一样（都是 ok / exception=0 / 各计数器 0），不去扫 dialogue 的键就会把
  // "还没跑到"读成"已验证"。故把"有没有跑到"做成可见信号，让 0 从隐性变显性。
  //   · 分母 = 本镜台词条数，分子 = 带该键的台词条数。无台词镜不产生计数：101 镜里 94 个
  //     无台词镜若计入分母，比例会被稀释到看不出变化（team-lead 约束 1）。
  //   · 只走日志通道、不新增告警 source、不做 error/warning（约束 2、3）：QC 门禁离线，
  //     告警级既不会阻断也不会被处理，纯占列表；目标是"可见"不是"可操作"。
  //   · 分子分母必须同时出现（约束 4）：孤立的 0 无法区分"没有台词"与"有台词但没带字段"。
  const dlgStatLines = gridDlg.filter((d) => d && cleanShared(d?.text || d?.line || d?.content))
  const hasKey = (d, a, b) => !!d && (Object.prototype.hasOwnProperty.call(d, a) || Object.prototype.hasOwnProperty.call(d, b))
  const isTrue = (d, a, b) => d?.[a] === true || d?.[b] === true || d?.[a] === 1
  const dialogueFieldStats = dlgStatLines.length
    ? {
      lines: dlgStatLines.length,
      offscreenKey: dlgStatLines.filter((d) => hasKey(d, 'offscreen', 'offScreen')).length,
      offscreenTrue: dlgStatLines.filter((d) => isTrue(d, 'offscreen', 'offScreen')).length,
      voiceoverKey: dlgStatLines.filter((d) => hasKey(d, 'voiceover', 'voiceOver')).length,
      voiceoverTrue: dlgStatLines.filter((d) => isTrue(d, 'voiceover', 'voiceOver')).length,
    }
    : null
  if (dialogueFieldStats) {
    const s = dialogueFieldStats
    const idle = s.offscreenKey === 0 && s.voiceoverKey === 0 ? '；画外音分支本镜未激活（字段未产出）' : ''
    console.log(`[dialogue-fields] 镜 ${shot.shot_number}: 台词 ${s.lines} 条，其中带 offscreen 键 ${s.offscreenKey} 条（true ${s.offscreenTrue}）、带 voiceover 键 ${s.voiceoverKey} 条（true ${s.voiceoverTrue}）${idle}`)
  }
  let tailAnchorUrl = ''
  let prevAnchorRow = null
  const refs = collector.refs
  // 分镜师声明的硬切（transition_in）："切"本身就是过渡，不挂尾帧起始锚。
  // 留空不代表连续承接。
  const transitionIn = String(shot.transition_in || '').trim().toLowerCase()
  const isHardCutIn = isHardCutTransition(transitionIn)
  // 尾帧软接续（Ref2VA 框架内）：同场景上一镜已出片时，把其尾帧作为 continuity 参考图带给本镜，
  // 激活 buildShotVideoPromptV4 里现成的 continuity 承接句与 keyframe completion 标记。
  // 必须在 buildAudioRefs 之前注入，否则 <Subject N>/<Audio N> 编号会错位。
  // prevAnchorRow 同时取上一镜成片地址：video continuation 要在其成片上抽尾部片段。
  try {
    if (isHardCutIn) {
      // 硬切镜：清掉历史遗留的尾帧锚记录，避免下游误用旧锚。
      if (String(shot.continuity_url || '').trim()) {
        if (!readOnly) execute('UPDATE shots SET continuity_url = ? WHERE id = ?', ['', shotId])
        shot.continuity_url = ''
      }
      console.log(`[/generate/video-v4] 分镜声明硬切（transition_in=${transitionIn}）：shot ${shotId} 跳过尾帧锚，本镜自主构图`)
    } else {
      const prevForAnchor = queryOne(
        `SELECT s.id AS prev_id, s.shot_number AS prev_number, s.video_url AS prev_video, s.duration AS prev_duration, s.video_generated AS prev_generated, ss.scene_number AS prev_scene,
                s.end_time AS prev_end, s.start_time AS prev_start, s.world_state_out AS prev_state_out,
                s.scene_assets AS prev_scene_assets, s.storyboard_scene_id AS prev_ssid
         FROM shots s
         JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
         WHERE ss.episode_id = ? AND s.id != ? AND s.start_time < ?
         ORDER BY s.start_time DESC, s.id DESC LIMIT 1`,
        [shot.episode_id, shotId, Number(shot.start_time) || 0]
      )
      const carryDeclared = shouldCarryContinuityToNextShot(shot)
      // 是否承接一律以分镜显式填写的 transition_in 为准（契约已将其设为必填）。
      let carryFromPrev = carryDeclared
      let carryReason = carryDeclared ? 'declared' : ''
      // 客观信号自动接力已停用（2026-10-06）：漏填镜自主构图，违背平台契约
      // 「空值不得自动推断连续承接」，并会把状态突变的惊险镜锁回上镜稳定末态（实测镜 1-2）。
      // S5（2026-10-10）空值语义统一后：refreshWorldStateIn 也只在显式承接时派生
      // world_state_in（此前无条件派生=文字锁开场，与本层"空值不挂锚"互相矛盾）。
      // 此处仅保留诊断日志，不改变 carryFromPrev。
      if (!carryFromPrev && prevForAnchor?.prev_id != null) {
        const det = detectObjectiveContinuity(shot, {
          storyboard_scene_id: prevForAnchor.prev_ssid,
          scene_assets: prevForAnchor.prev_scene_assets,
          end_time: prevForAnchor.prev_end,
          world_state_out: prevForAnchor.prev_state_out,
        })
        if (det.carry) {
          console.log(`[/generate/video-v4] transition_in 留空（客观信号 ${det.reason}）：按契约不自动接力，shot ${shotId} 自主构图；如需承接请在分镜把 transition_in 写为「承接」`)
        }
      }
      // 上一镜是否具备可接力的成片 + 尾帧锚（时间轴上一镜不分是否已出片都要查出来，
      // 否则乱序/并行出片时 prevForAnchor 为空，会静默退化成无锚自主构图，链从这里断）。
      const prevAnchorReady = prevForAnchor?.prev_id != null
        && prevForAnchor.prev_generated === 1
        && String(prevForAnchor.prev_video || '').trim() !== ''
        && fs.existsSync(continuityTailImagePath(prevForAnchor.prev_id))
      // 软接续降级说明：本镜声明了连续承接但上一镜还没有成片/尾帧锚（乱序/并行出片、
      // 旧版出片未抽尾帧）时，不再锁链，按无锚自主构图出片；接力锚文件是上一镜出片时
      // 顺手抽取的，出完即接力，乱序产生的窗口期很短。
      if (!carryFromPrev) {
        if (String(shot.continuity_url || '').trim()) {
          if (!readOnly) execute('UPDATE shots SET continuity_url = ?, seam_check = NULL WHERE id = ?', ['', shotId])
          shot.continuity_url = ''
        }
        // 技巧型转场（甩镜/遮挡/闪白…）：靠本镜画面内的过渡吞掉接缝，按 D 锁④ 不挂尾帧锚。
        // 与「留空/切」区分开，避免排查时把"手法生效"误读成"漏填转场字段"。
        const tech = parseTransition(transitionIn)
        if (tech.className === 'technique' && tech.technique?.kind === 'swallow') {
          console.log(`[/generate/video-v4] 技巧型转场「${tech.technique.label}」（transition_in=${transitionIn}）：按画面内过渡出片，不挂尾帧锚`)
        } else {
          console.log(`[/generate/video-v4] 分镜未声明连续承接（transition_in=${transitionIn || 'empty'}）：shot ${shotId} 按本镜构图出片`)
        }
      } else if (prevForAnchor?.prev_id != null && prevAnchorReady) {
        prevAnchorRow = prevForAnchor
        const lastFrameAbs = continuityTailImagePath(prevForAnchor.prev_id)
        // 注入 refs 的 image 带 mtime 作 cache-buster：上一镜重跑会覆盖同名尾帧文件，
        // 不带版本号会命中 RunningHub 上传缓存（TTL 20h）拿到旧图。
        // uploadsUrlToAbs 会剥 query，本地读文件不受影响。
        // tailAnchorUrl 保持干净 URL（无 query）：continuity_url 字段与 resolveLocalMedia
        // 均不剥 query，带版本号会让衔接检测报文件不存在。
        const tailAnchorBase = continuityTailImageUrl(prevForAnchor.prev_id)
        const tailMtime = fs.statSync(lastFrameAbs).mtimeMs
        tailAnchorUrl = tailAnchorBase
        refs.push({
          label: 'Previous shot final frame', desc: '', kind: 'continuity',
          image: `${tailAnchorBase}?v=${tailMtime}`,
          labelEn: 'Previous shot final frame', descEn: '', lightingEn: '', assetId: null,
        })
        // 尾帧放到角色之后：不再因 unshift 顶走角色编号。仍按 trimToMax 语义收敛回图槽上限
        // （提交侧对超限是硬失败而非截断，编译期必须先收敛，否则整镜出不了片）
        collector.trimToMax()
        console.log(`[/generate/video-v4] 尾帧续接（${carryReason}）：shot ${shotId} 带上 shot ${prevForAnchor.prev_id} 的尾帧锚`)
      } else if (prevForAnchor?.prev_id != null) {
        // L13（2026-10-10）断链告警化：声明承接但上一镜缺成片/尾帧锚（乱序出片、上一镜失败、
        // 上一镜是打斗镜不抽帧）时，此前只写后台日志——用户永远不知道该续没续上。
        recordAlert({
          episodeId: Number(shot.episode_id), shotId, shotNumber: shot.shot_number, source: 'continuityBreak', level: 'warn',
          message: `镜 ${shot.shot_number} 声明了「承接」，但上一镜（${prevForAnchor.prev_number}）还没有成片或尾帧锚：本镜按无锚自主构图出片，接缝可能跳变。建议先出上一镜，再重出本镜恢复软接续`,
        })
        // L22 连带修复（2026-10-10）：本镜即将按无锚出片，必须清掉历史锚记录——否则
        // continuity_url 仍挂着上一次带锚成片的旧值（假记录），合成层（generate-post
        // dissolvePlan）按它判定"实际有锚"会被骗，给两段无连续性的成片做叠化出鬼影。
        if (String(shot.continuity_url || '').trim()) {
          if (!readOnly) execute('UPDATE shots SET continuity_url = ?, seam_check = NULL WHERE id = ?', ['', shotId])
          shot.continuity_url = ''
        }
        console.log(`[/generate/video-v4] 上一镜 ${prevForAnchor.prev_number} 缺成片/尾帧锚：shot ${shotId} 按无锚出片`)
      }
    }
  } catch (e) {
    tailAnchorUrl = ''
    console.warn(`[/generate/video-v4] 尾帧锚查询失败（降级为无锚出片）: shot ${shotId}: ${e.message}`)
  }

  // 所有参考素材（角色/尾帧/场景/道具/分镜图）收集完毕：在音频槽编号之前，
  // 做一次确定性槽位归一化——角色按稳定身份固定在前、尾帧在角色之后。
  // 保证同一批出场角色在任意镜头、有无尾帧情况下 Picture/Subject 编号完全一致。
  collector.normalizeLayout()
  collector.trimToMax()
  // F3（2026-10-10）诚实对账：trim 后锚若不在最终参考列表里（按上面的保护逻辑不会发生，
  // 此处是不变量兜底），tailAnchorUrl 必须同步清空——否则 continuity_url 写成"锚已使用"
  // 的假记录、video continuation 门也会拿空锚抽尾片段。
  if (tailAnchorUrl && !collector.refs.some((r) => r.kind === 'continuity')) {
    console.warn(`[/generate/video-v4] shot ${shotId} 尾帧锚未进入最终参考列表（被槽位收敛裁掉），清空 tailAnchorUrl 以避免假记录`)
    tailAnchorUrl = ''
    prevAnchorRow = null
  }
  // ── 零场景锚（**结果态**告警，2026-10-xx）──────────────────────────
  // 本镜跑完「收集 → 去重 → 归一化 → 数量关口」全部逻辑之后，一张**有图**的场景参考图都没有。
  // 与 sceneSpatialAnalysisMissing 不是一回事，两条并存、不合并：
  //   · sceneSpatialAnalysisMissing = 这张场景图没跑过空间分析，跨空间判定没做（过程态）
  // 零场景锚：必须在 normalizeLayout + trimToMax 之后（refs 定型后）才报，
  // 早于此时会漏掉「数量关口把场景图摘掉」这一类成因。
  collector.reportZeroSceneAnchor({
    shotId, shotNumber: shot.shot_number,
    shotSceneNumber: shot.scene_number ?? null,
    declared: parseNames(shot.scene_assets),
  })
  // limit 跟随本次出片工作流声明的音色槽数（不再是写死的 3）：
  // 超出的部分 generateShotVideoV4 会 slice 掉，但 prompt 若已声明 <Audio N+1>
  // 就成了"声明了却不注入"的死标签（官方 ref-en L35/L147：标签全篇指同一资产、
  // 必须有对应注入素材）。槽数为 0 的工作流（如双采）一个音色标签都不写。
  const audioRefs = audioSlotCount > 0 ? collector.buildAudioRefs(speakingNames, audioSlotCount, speakingOrder) : []

  // video continuation（Ref2VA 官方续写通道，2026-09-22）：同场景上一镜的尾部片段作参考视频，
  // 走 V5 视频参考版工作流。触发条件：同场景尾帧锚在场且上一镜有成片可抽尾片段。
  // 【2026-09-23 暂停】布哥拍板：暂去掉尾部视频，只留尾帧图接力下段首帧（软接续）。
  // 通道保留，config.video.h3VideoContinuation=true 显式开启才恢复（默认关）。
  // 2026-11-04 A/B 支持：params.h3VideoContinuation 可按任务覆盖全局开关——
  // 同一镜出两次（默认 vs true），对比效果后决定是否常开。
  const useVideoContinuation = videoContOverride != null ? videoContOverride === true : config.video?.h3VideoContinuation === true
  let continuationVideoSrc = ''
  if (!readOnly && useVideoContinuation && canContinueVideo && tailAnchorUrl && prevAnchorRow?.prev_video && resolveWorkflowId(workflowKey)) {
    try {
      const prevAbs = await resolveLocalMedia(prevAnchorRow.prev_video, prevAnchorRow.prev_id, 'vcprev')
      const tailClipAbs = await extractTailClipForContinuity(prevAnchorRow.prev_id, prevAbs)
      // 与尾帧图同款防缓存策略：上传缓存 key 含完整 source，mtime 变了就是新上传；
      // uploadBinary 读本地绝对路径时会剥掉 ?v=，不影响读文件
      continuationVideoSrc = `${tailClipAbs}?v=${fs.statSync(tailClipAbs).mtimeMs}`
      console.log(`[/generate/video-v4] video continuation：shot ${shotId} 带上 shot ${prevAnchorRow.prev_id} 的尾部片段（≤15s）`)
    } catch (e) {
      continuationVideoSrc = ''
      console.warn(`[/generate/video-v4] 尾部片段准备失败（降级为尾帧软接续）: shot ${shotId}: ${e.message}`)
    }
  }

  // 验收反馈回灌已下线（2026-10-04，用户决定）：原先在此把 retry_feedback 的中文
  // 意见现场翻成英文注入提示词，是出片链路里最后一处 LLM 调用。出片口径统一为
  // 「只消费最终数据、不做任何翻译与派生」——重出就是按当前定稿数据重出，
  // 返工方向由人在分镜页改数据表达，不再由出片时自动翻译回灌。
  const rawFeedback = String(shot.retry_feedback || '').trim()
  const retryNote = ''

  // continuationVideo：VC 续接时 prompt 同步声明 <Video 1>（官方 ref-en §2.3/L147：
  // 注入的参考视频必须在 subject_definitions 声明标签，不得"挂了素材 prompt 不提"）；
  // 与 generateShotVideoV4 的素材挂载两侧一致（续接镜必挂尾片段，普通镜必不声明）。
  // promptDegrades：组装器的降级上报（LLM 无产出时开场/收尾/声景缺失）。
  // 组装器是纯函数不写库，降级事实在此收集、在「重生成功清告警」之后落 system_alert——
  // 否则会被 resolveAlertsByShot 清掉，降级就变成用户看不见的静默行为。
  const WIDE_SHOT_RE = /^(大全景|全景|大远景|远景|全身|广角)$/
  const needSecondPass =
    secondPass === 'on' ? true
    : secondPass === 'off' ? false
    : (isCombat || WIDE_SHOT_RE.test(String(shot.shot_type || '')) || audioRefs.length > 0)

  const promptDegrades = []
  // 被摘参考图的中→英名称映射：摘图后文本里以中文引用该资产的位置仍需替换（传给组装器）。
  const droppedNameMap = new Map()
  // L18（2026-10-10）摘图双轨统一：数量关口（collector.trimToMax 的 9 图槽上限）此前
  // 完全静默——不告警、不补中英名映射，摘掉的资产中文名残留在文本里可能成破句；
  // 字符关口（下方 promptRefOverflow 分支）则"必告警+补映射"。统一两轨同标准。
  // ★ 提交前阻断（2026-10-xx，取代"摘图 + 告警继续出"）：
  // 旧行为是超槽时静默摘掉末尾的图、照常提交、**照常扣费**——用户拿到一张付过钱的废片，
  // 而告警救不回已付的钱（钱已经扣了，画面已经缺了）。故改为：会摘掉任何一条有出处的
  // ref 就直接失败，不走到调 API 那一步。
  // droppedByTrim 账**保留**：将来真要放开（例如改成拆镜建议而不阻断）时，它是唯一审计依据。
  if (collector.droppedByTrim?.length) {
    for (const r of collector.droppedByTrim) {
      if (r.label && r.labelEn) droppedNameMap.set(String(r.label).trim(), String(r.labelEn).trim())
    }
    const declaredTotal = parseNames(shot.characters).length + parseNames(shot.scene_assets).length + parseNames(shot.prop_assets).length
    throw new Error(
      `镜 ${shot.shot_number} 出片已中止（未提交、未扣费）：本镜声明 ${declaredTotal} 项资产，`
      + `加尾帧/分镜等平台槽位后超出工作流 ${maxVideoRefs} 图槽上限，`
      + `必须摘除 ${collector.droppedByTrim.length} 张才能提交（${collector.droppedByTrim.map((r) => `${kindLabelZh(r.kind)}「${r.label}」`).join('、')}）。`
      + `摘图出片会得到一张缺参考的废片（场景被摘则环境布局失去权威源，角色被摘则外观漂移），`
      + `故此处直接阻断。请拆镜或减少本镜资产声明，保证关键参考都能进槽后重出。`,
    )
  }
  // 同图去重丢弃对账（2026-10-xx，审计 B5）：两个资产共用同一张参考图时，去重只保留
  // SLOT_KIND_ORDER 序更小者，被丢弃者在本镜**没有自己的图槽**——它的外观由另一资产的
  // 那张图间接决定，声明了却不对应，正是「资产↔画面一一对应」最隐蔽的断裂点。
  // 旧实现静默丢弃：不进 refs、不进 missing、不告警。现与 droppedByTrim 同轨
  // （必告警 + 补中英名映射，避免中文名残留成破句）。
  // 等级：被丢弃资产仍在本镜画面文本里被 @ 引用（画面确实要它出场）→ error；否则 warn。
  for (const r of collector.droppedByDedupe || []) {
    if (r.label && r.labelEn) droppedNameMap.set(String(r.label).trim(), String(r.labelEn).trim())
    const atRef = hasAtReferenceInShot(shot, r)
    recordAlert({
      episodeId: shot.episode_id, shotId, shotNumber: shot.shot_number,
      source: 'refDedupeDrop', level: atRef ? 'error' : 'warn',
      message: `镜 ${shot.shot_number} 的${kindLabelZh(r.kind)}「${r.label}」与${kindLabelZh(r.keptKind)}「${r.keptLabel}」共用同一张参考图，去重只保留后者：本镜画面里前者没有独立参考，外观由后者那张图间接决定${atRef ? '，而画面文本仍以 @ 引用了它（画面确实要它出场）' : ''}。请给它补一张独立参考图，或从本镜资产里摘掉它（两者共用一张图时，模型无法区分两个资产）`,
      detail: JSON.stringify({
        dropped: { kind: r.kind, label: r.label, labelEn: r.labelEn },
        kept: { kind: r.keptKind, label: r.keptLabel, labelEn: r.keptLabelEn },
        image: String(r.image || '').split('?')[0],
        atReferenced: atRef,
      }).slice(0, 2000),
    })
  }
  // 音色不可绑定：角色中文名与英文名都为空 → 无法在提示词里指名，宁可这一镜用默认嗓，
  // 也不写 `the off-screen speaker` 这类无指称占位符（模型会自由指派一个角色出来）。
  for (const r of collector.droppedAudio || []) {
    recordAlert({
      episodeId: shot.episode_id, shotId, shotNumber: shot.shot_number,
      source: 'audioRefUnbound', level: 'warn',
      message: `镜 ${shot.shot_number} 有一条台词说话人既无中文名也无英文名，无法在提示词里指名：本镜不挂该说话人的音色（用默认嗓）。请到设定页给该角色补全名字`,
      detail: JSON.stringify({ dropped: r }).slice(0, 2000),
    })
  }
  // ★ 音色槽顺序偏离开口序（不变量被破坏，防回归）。
  // 不变量（2026-10-20 假设 M 实锤后确立）：音色槽必须按**说话顺序**排——
  // H3 实测不按声明分配音色，而是「先开口的角色 ← Audio 1」。槽序一旦偏离开口序，
  // 模型就静默拿到错误文件，画面完全正常，只能听出来（或跑 npm run verify:voice）。
  // 这是代码层不变量，不是内容问题，正常情况永不触发；一旦触发即为回归，必须查
  // buildAudioRefs 的槽位排序。
  for (const m of collector.audioSlotMisaligned || []) {
    recordAlert({
      episodeId: shot.episode_id, shotId, shotNumber: shot.shot_number,
      source: 'audioSlotMisaligned', level: 'warn',
      message: `镜 ${shot.shot_number} 的音色槽顺序偏离了开口顺序：实际 ${(m.actual || []).join('、') || '(空)'}，应为 ${(m.expect || []).join('、') || '(空)'}。H3 按「谁先说话谁拿 Audio 1」分配音色，槽序一偏就会把音色安错人，且画面上看不出来。这是代码层回归，请联系开发检查 buildAudioRefs 的槽位排序`,
      detail: JSON.stringify({ misaligned: m, refs: refs.map((r, i) => ({ slot: i + 1, kind: r.kind, label: r.label })), audioRefs: audioRefs.map((a, i) => ({ audio: i + 1, subjectNum: a.subjectNum, label: a.label })) }).slice(0, 2000),
    })
  }
  // 说话人无参考音（2026-11-18 静默面治理）：角色没有 audio_url 时音色槽直接跳过、零痕迹，
  // 成片里该角色被模型随机配嗓。此前完全无告警。
  for (const r of collector.noVoiceSpeakers || []) {
    recordAlert({
      episodeId: shot.episode_id, shotId, shotNumber: shot.shot_number,
      source: 'noVoiceReference', level: 'warn',
      message: `镜 ${shot.shot_number} 的说话人「${r.label}」没有参考音色（audio_url 为空）：本镜不挂音色，模型会自由配嗓。请到设定页给该角色上传参考音后重新出片`,
      detail: JSON.stringify({ speaker: r }).slice(0, 1000),
    })
  }
  // 超音色槽上限（2026-11-18 静默面治理）：引擎只有 3 个音色槽，第 4+ 说话人此前被
  // break 静默丢弃（随机配嗓）。计划层契约已禁一镜 >3 说话人（拆镜治本），此告警兜存量。
  for (const label of collector.droppedOverLimitSpeakers || []) {
    recordAlert({
      episodeId: shot.episode_id, shotId, shotNumber: shot.shot_number,
      source: 'audioOverLimitDropped', level: 'warn',
      message: `镜 ${shot.shot_number} 的说话人「${label}」超出音色槽上限（引擎 3 槽），音色被丢弃、将由模型自由配嗓。建议把该镜拆成多镜分摊说话人，或减少同镜说话人数`,
      detail: JSON.stringify({ dropped: label, audioSlots: audioRefs.length }).slice(0, 1000),
    })
  }
  // 画外说话人（本镜无图槽）在提示词里只能按名字指代：缺英文名时提示词里会残留中文名。
  // 中文名是与资产表逐字一致的确定性指称，胜过 `the character` 这类开放指代，
  // 但英文提示词里的 CJK 残留仍需推动补齐——故告警。
  for (const a of audioRefs) {
    if (a.subjectNum != null || String(a.labelEn || '').trim()) continue
    recordAlert({
      episodeId: shot.episode_id, shotId, shotNumber: shot.shot_number,
      source: 'offscreenNameEnMissing', level: 'warn',
      message: `镜 ${shot.shot_number} 的画外说话人「${a.label}」缺英文名（name_en）：出片提示词里只能用中文名指代他（英文提示词中的中文残留，且音色无法靠英文名锚定）。请到设定页给该角色补英文名`,
      detail: JSON.stringify({ label: a.label, labelEn: String(a.labelEn || ''), subjectNum: a.subjectNum }).slice(0, 2000),
    })
  }
  updateProgress({ phase: '编译出片提示词...' })
  // ── ctxir 整稿分流（设计定稿 v2 §4.4，局部改动不重构）────────────────────────
  // pipeline=ctxir 时旁路 translate 注入与 buildShotVideoPromptV4 英文装配：
  // buildIrBrief（从本镜 DB 数据确定性派生中文简报）→ runContextIr（异步任务轮询）→
  // IR 稿直接作为 effectivePrompt。refs/audioRefs 收集与 feed gate（只报不拦）两管线共用
  // （上文已完成收集，与实验实证「参考图同一集合既上传 IR 又走工作流 refs 槽位」一致）。
  // 失败语义（§6）：任何 IR 失败 = 抛错 = 任务失败可重试，绝不回退 builtin 产物。
  const useCtxirPipeline = isCtxirPipeline(params)
  const useSixsegPipeline = isSixsegPipeline(params)
  const useBuiltinAssembly = !useCtxirPipeline && !useSixsegPipeline
  let sixsegMeta = null
  let ctxirMeta = null
  let prompt = ''
  // builtin 超限裁剪的重组装入口（下方预算收缩段仍会调用）：外层声明，else 分支内赋值。
  let buildPromptOnce = null
  // 自写六段的写稿入口：外层声明，分支内只挂函数，真正调用推迟到快照查找之后（见下）。
  let writeSixseg = null
  if (useCtxirPipeline) {
    updateProgress({ phase: '构建中文简报...' })
    const built = buildIrBrief({ segment: null, shot, shots: [shot], refs, audioRefs, ctx, duration: normalizedDuration, ratio: normalizedAspectRatio })
    const ir = await runContextIr({ ...built, updateProgress })
    if (!ir.ok) throw new Error(`镜 ${shot.shot_number || shot.id} 的智能增强文稿未完成：${ir.reason}`)
    // F5 字数关口：IR 稿为空 / 超限 = 硬失败 + 告警（不裁剪——结构稿标签不可机械裁）。
    // 超限告警在此落（recordAlert），空稿不落（多为服务侧瞬时故障，重试即可）。
    const gate = assertIrPromptUsable(ir.prompt, `镜 ${shot.shot_number || shot.id}`)
    if (!gate.ok) {
      if (ir.prompt && ir.prompt.trim()) {
        recordAlert({
          episodeId: shot.episode_id, shotId: shot.id, shotNumber: shot.shot_number,
          source: 'ctxirPromptOverflow', level: 'error',
          message: `镜 ${shot.shot_number} 的智能增强稿 ${String(ir.prompt).length} 字超出上限，已硬失败不裁剪（IR 稿是带官方标签的结构稿）。请拆镜/减参考槽位后重试，或切回标准编译`,
          detail: JSON.stringify({ chars: String(ir.prompt).length, limit: irPromptCharLimit() }).slice(0, 500),
        })
      }
      throw new Error(`镜 ${shot.shot_number || shot.id} 的智能增强文稿未完成：${gate.reason}`)
    }
    prompt = ir.prompt
    ctxirMeta = { pipeline: 'ctxir', irTaskId: ir.irTaskId, usage: ir.usage }
  } else if (useSixsegPipeline) {
    // 自写六段整稿旁路：refs/audioRefs 已在上文收集，跳过逐字段翻译与英文装配，纯机检后直用。
    // 写稿推迟到下方快照查找之后：同输入已有过机检的整稿（快照命中）就不再调模型——
    // 此前先写后查，命中也白花一次整稿调用，写稿失败时连现成快照都用不上。
    writeSixseg = () => buildSixsegPrompt({
      segment: null, shot, shots: [shot], refs, audioRefs,
      slotNumbers: computeRefSlotNumbers(refs),
      ctx, duration: normalizedDuration, ratio: normalizedAspectRatio,
      episodeId: shot.episode_id, updateProgress,
    })
  } else {
    // builtin 路径（默认，零改动）：translate 注入现编（2026-11-22 中英双轨退役）——
    // 英文稿在编译期现场翻译（translateShotForCompile 含三道出口闸与名映射清洗，产物不落库）——
    // 中文源变化天然反映在下一次编译的翻译输入里，翻译器内容键缓存保证同内容重编译零 LLM。
    const episodeNameMap = await loadEpisodeAssetNameMap(shot.episode_id)
    const speakerIds = episodeSpeakerIds(shot)
    buildPromptOnce = () => buildShotVideoPromptV4(shot, {
      stylePrompt: finalStyle, stylePromptEn: finalStyleEn, styleLabelEn: ctx.styleLabelEn, styleSlotEn: ctx.styleSlotEn,
      charRowsAll: ctx.charRowsAll, sceneRows: ctx.sceneRows, propRows: ctx.propRows,
      refs, audioRefs, isCombat, speakerIds, retryNote, combatNote,
      continuationVideo: Boolean(continuationVideoSrc), extraNameMap: droppedNameMap,
      translate: async (translationShot, trOpts = {}) => {
        const r = await translateShotForCompile(translationShot, { ...trOpts, nameMap: episodeNameMap, episodeId: shot.episode_id })
        if (!r.ok) throw new Error(`镜 ${shot.shot_number || shot.id} 的英文出片稿翻译未完成：${r.reason}`)
        return r.translated
      },
      onDegrade: (info) => promptDegrades.push(info),
    })
    prompt = await buildPromptOnce()
  }

  // 字符提醒线仅作内部观测（2026-12-24 方案一）：本地 ComfyUI 链路无官方字符硬校验，
  // 不因文本超自设提醒线机械摘参考图或告警用户；参考图数量由 collector.trimToMax（图槽上限）把关。
  // ctxir 分支保持原有 assertIrPromptUsable 行为不变。
  const H3_LIMIT_SN = getStoryboardProvider('h3').capabilities.promptCharLimit
  if (useBuiltinAssembly && prompt.length > H3_LIMIT_SN) {
    console.log(`[compileShotCard:internal] 镜 ${shot.shot_number || shot.id} prompt ${prompt.length} 字符，超过内部参考线 ${H3_LIMIT_SN} 字符（参考图保留 ${refs.length} 张，已放行且不提示用户）`)
  }

  // 字符余量观测（promptBudgetThin 已在 INTERNAL_ALERT_SOURCES 内，仅控制台日志，不进界面）。
  if (useBuiltinAssembly) {
    const margin = H3_LIMIT_SN - prompt.length
    const THIN = 400
    if (margin < THIN) {
      recordAlert({
        episodeId: shot.episode_id, shotId: shot.id, shotNumber: shot.shot_number,
        source: 'promptBudgetThin', level: 'warn',
        message: `镜 ${shot.shot_number} 出片 prompt 余量仅 ${margin} 字符（${prompt.length}/${H3_LIMIT_SN}）：任何一次增量（补首帧锚 ≈900、打斗模板 ≈470、多挂一个场景/道具 ≈1000）都会击穿上限并触发降级摘参考图。建议现在精简本镜 description / action_note / final_frame，或重译时收窄英文扩写，留出 ≥500 余量`,
        detail: JSON.stringify({ promptChars: prompt.length, limit: H3_LIMIT_SN, margin }).slice(0, 500),
      })
    }
  }

  const referenceSet = normalizeReferenceSet({
    shotId,
    episodeId: shot.episode_id,
    images: refs,
    audios: audioRefs,
    videos: continuationVideoSrc ? [{ kind: 'continuity', url: continuationVideoSrc, previousShotId: prevAnchorRow?.prev_id ?? null }] : [],
    anchor: {
      baselineUrl: '',
      layoutUrl: '',
      degraded: false,
    },
    uploadsDir,
  })
  const normalizedParams = {
    aspectRatio: normalizedAspectRatio,
    megapixels: normalizedMegapixels,
    duration: normalizedDuration,
    secondPass: needSecondPass,
    seed: seed != null ? seed : null,
    refImageSize: config.video?.refImageSize || 'match',
  }
  //（2026-11-22）原「编译期提示词增强」（T8 promptEnhancer，T8_ENHANCE 默认关、从未启用）
  // 已整体删除——提示词增强改由 H3-Context-IR（模型端意图翻译层）承担，见 AGENTS.md 规划节。
  // 快照的 semantic 入参：compileVideoSemantics 纯函数现算（零 LLM/零库写），
  // buildPromptSnapshotInput 只取其 sourceFingerprint（覆盖中文源+镜头语言等
  // 全部 prompt 输入指纹）与 schemaVersion 做指纹——不做 ok/errors 门禁，QC 闭环保持下线。
  const snapshotInput = buildPromptSnapshotInput({
    shot,
    semantic: compileVideoSemantics(shot),
    referenceSet,
    providerId: getStoryboardProvider('h3').id,
    // 按任务真实引擎解析工作流（2026-11-18）：此前写死 'h3V4vc'，h3dual/h3yz 任务（183-186
    // 行已按 engine 解析出 workflowKey）的快照元数据记录的是别人的工作流 ID，审计口径失真。
    workflowId: resolveWorkflowId(workflowKey) || '',
    templateVersion: v4VideoPromptTemplateVersion(),
    generationParams: useCtxirPipeline
      // ctxir 任务的快照指纹必须与 builtin 区分：同一镜双管线编译不得互相命中对方快照
      //（换管线=不同 params，A/B 对比对象是「平台散文 vs 官方 IR 稿」本身，产物混淆=事故）。
      // builtin 不带该键 = 存量快照指纹逐字节不变（回归红线）。sixseg 同理必须带独立标识，
      // 否则编译出的新稿会被下方 existingSnapshot 直接替换成旧 builtin 快照稿。
      ? { ...normalizedParams, promptPipeline: 'ctxir' }
      : useSixsegPipeline
        ? { ...normalizedParams, promptPipeline: 'sixseg' }
        : normalizedParams,
    retryFeedback: rawFeedback,
    // 画风入指纹（C 方案）：见 styleFingerprintOf 注释——画风变更自此可触发重拼
    styleFingerprint: styleFingerprintOf(finalStyle, finalStyleEn, ctx.styleLabelEn, ctx.styleSlotEn),
  })
  const existingSnapshot = findShotCard(shotId, snapshotInput.inputFingerprint)
  // 自写六段：快照未命中才写稿（命中 = 同输入已有过机检的整稿，直接复用，零 LLM）
  if (writeSixseg && !existingSnapshot) {
    updateProgress({ phase: '自写六段提示词...' })
    const r = await writeSixseg()
    if (!r.ok) throw new Error(`镜 ${shot.shot_number || shot.id} 的自写六段提示词未完成：${r.reason}`)
    prompt = r.prompt
    sixsegMeta = r.meta
    writeSixseg = null
  }
  let promptForSnapshot = prompt
  const promptSnapshot = existingSnapshot || (readOnly ? { compiled_prompt: promptForSnapshot } : saveShotCard({
    episodeId: shot.episode_id,
    shotId,
    shotVersion: shot.version,
    input: snapshotInput,
    prompt: promptForSnapshot,
  }))
  const effectivePrompt = String(promptSnapshot.compiled_prompt || prompt)

  // 2026-10-10 用户拍板（二段）：快照路径的超限 console.warn 同步移除（同上方主路径处置），
  // 不再因字符数产生任何告警；H3_PROMPT_CHAR_LIMIT=20000 下该分支本就不再触发。

  // ── 渲染媒介编译期扫描（2026-11-07，第一阶段只告警不阻断；与 compileSegment 同口径）──
  // 旧快照复用路径同样扫：存量 compiled_prompt 没过过新出口闸，这里是提交前最后一处
  // 能看见全文的确定性关口。锁句/色彩句/<Subject> 定义行在扫描器内豁免。
  try {
    const faces = declaredFacesOf(shot)
    if (useBuiltinAssembly && faces.some((f) => FLAT_MEDIUM_RE.test(f.face))) {
      const conflicts = scanMediumConflicts(effectivePrompt, { skipLocked: true })
      if (conflicts.length) {
        const words = [...new Set(conflicts.flatMap((c) => c.hits))].slice(0, 12)
        recordAlert({
          episodeId: shot.episode_id ?? null, shotId: shot.id, shotNumber: shot.shot_number,
          source: 'renderMediumCompileGuard', level: 'warn',
          message: `镜 ${shot.shot_number} 最终出片稿含 ${conflicts.length} 处与平涂角色冲突的写实材质/摄影词（${words.join('、')}），出片可能被渲染成毛绒写实 3D。请改分镜措辞后重出`,
          detail: JSON.stringify(conflicts.slice(0, 8).map((c) => ({ hits: c.hits, sentence: c.sentence.slice(0, 220) }))).slice(0, 2000),
        })
      }
    }
  } catch (e) {
    console.warn('[renderMediumCompileGuard] 单镜扫描异常（不影响出片）:', e.message)
  }

  // 采样参数属工作流契约，由 config.video.sampling 提供（env 可覆盖），不在路由里写死。
  const sp = config.video?.sampling || {}
  const firstMegapixels = megapixels || config.video?.defaultMegapixels || '0.5'
  const sampling = needSecondPass
    ? {
      firstPassSteps: sp.firstPassSteps ?? 6,
      firstPassDenoise: sp.firstPassDenoise ?? 1,
      secondPassSteps: sp.secondPassSteps ?? 4,
      secondPassDenoise: sp.secondPassDenoise ?? 0.4,
      upscaleMegapixels: sp.upscaleMegapixels ?? 1,
    }
    : {
      firstPassSteps: sp.firstPassSteps ?? 6,
      firstPassDenoise: sp.firstPassDenoise ?? 1,
      secondPassSteps: sp.tailSecondPassSteps ?? 1,
      secondPassDenoise: sp.tailSecondPassDenoise ?? 0.01,
      upscaleMegapixels: firstMegapixels,
    }

  return {
    isCombat,
    normalizedAspectRatio,
    normalizedMegapixels,
    normalizedDuration,
    seed,
    rawFeedback,
    effectivePrompt,
    refs,
    audioRefs,
    audioList: audioRefs.map((a) => a.audio),
    referenceSet,
    continuationVideoSrc,
    tailAnchorUrl,
    promptDegrades,
    sampling,
    dialogueFieldStats,
    // 管线追溯（设计定稿 v2 §5.4）：执行器据此把 { pipeline, irTaskId, usage } 回写进
    // video_jobs.result_json（builtin 时 irTaskId/usage 恒 null）。
    pipeline: useSixsegPipeline ? 'sixseg' : (useCtxirPipeline ? 'ctxir' : 'builtin'),
    irTaskId: useSixsegPipeline ? null : (ctxirMeta?.irTaskId ?? null),
    usage: useSixsegPipeline ? null : (ctxirMeta?.usage ?? null),
    sixsegMeta: useSixsegPipeline ? sixsegMeta : null,
    // 两张丢弃台账外露（2026-10-12）：scripts/full-compile-regression.mjs 要报真实命中数。
    // 注意语义差：B 项把超槽改成「提交前抛错」后，droppedByTrim 一命中就抛错、走不到本
    // return，所以该字段在现行语义下恒为空数组（命中体现在抛错里）；droppedByDedupe
    // 不抛错只告警，是唯一能靠本字段离线观测的口径。
    // 仍然外露两者的原因：台账只挂在 collector 上时，曾因漏挂导致告警恒为死代码（F3 实锤），
    // 外露后「有没有值」与「有没有被读」分离，回归脚本能自证不是死测量。
    droppedByTrim: collector?.droppedByTrim || [],
    droppedByDedupe: collector?.droppedByDedupe || [],
  }
}

// ═══ 以下为搬迁块（原 generate-video.js 的编译工具 + v4Video.js 的组装器层）════════════════


// 道具「本镜状态」拆分（官方 ref-en.txt 口径）：基础外观进 descEn（subject_definitions
// 压缩用），状态变化进 stateEn（retention_analysis 用，标 partially_preserved——官方 L166
// "some defined characteristics are changed"）。旧实现把状态拼在 descEn 尾部
//（`${base}; ${state}`），subject_definitions 改走「main features」压缩后状态句会被
// 裁掉，且镜头级状态变化本就不属于资产定义。

// ★ 2026-10-19 存量隐性 bug 修复：pickEnglishGuard / stripCjkGuard 在本文件被调用却从未
// 定义或导入——propStateDescEn 每次走到状态解析都抛 ReferenceError，被下方 try/catch 吞成
// 「降级为无状态」的 console.warn。也就是说：镜级道具状态功能自上线起全库静默失效，
// retention_analysis 里的 partially_preserved 分支是死代码。此处补齐实现：
//   · pickEnglishGuard：仅 ASCII/拉丁标点集内容才放行（中文描述不冒充英文投喂）；
//   · stripCjkGuard：残留 CJK 字符剥离后的英文残段兜底。
function pickEnglishGuard(text) {
  const t = String(text || '').trim()
  if (!t) return ''
  // eslint-disable-next-line no-control-regex
  return /^[\x00-\u024F‘’“”«»–—…·°%]+$/.test(t) ? cleanDesc(t) : ''
}
function stripCjkGuard(text) {
  return cleanDesc(stripResidualCjk(String(text || '').trim()))
}

function propStateDescEn(shot, propName, baseDescEn) {
  const base = String(baseDescEn || '').trim()
  if (!config.assetState?.enabled) return { descEn: base, stateEn: '', stateImageUrl: '' }
  let map = null
  try {
    map = shot && shot.asset_states_json ? JSON.parse(shot.asset_states_json) : null
  } catch { map = null }
  const entry = (map && typeof map === 'object' && map.prop) ? map.prop[propName] : null
  if (!entry) return { descEn: base, stateEn: '', stateImageUrl: '' }
  try {
    const rows = query(
      `SELECT state_key, label_zh, description, description_en, image_url, is_default
       FROM asset_states WHERE asset_type = ? AND asset_key = ?`,
      [TYPE_PROP, propName]
    )
    if (!rows.length) return { descEn: base, stateEn: '', stateImageUrl: '' }
    const st = resolveState(entry, rows)
    if (!st.resolved) return { descEn: base, stateEn: '', stateImageUrl: '' }
    const stateEn = pickEnglishGuard(st.descriptionEn) || stripCjkGuard(st.descriptionEn)
    if (!stateEn) return { descEn: base, stateEn: '', stateImageUrl: '' }
    // 状态版图（SKILL asset-spatial-ledger §四B 铁律3「变体必须出图」对齐，2026-10-19）：
    // 资产状态若出过专属状态图，出片参考图用状态版替代母版——母版图锁「平时长什么样」，
    // 状态版锁「本镜长什么样」，两者同时投喂只会互相打架（段164 白床单×绗缝被事故同型）。
    const stateImageUrl = String(st.imageUrl || '').trim()
    return { descEn: base, stateEn, stateImageUrl }
  } catch (e) {
    console.warn(`[generate-video] 道具状态解析失败（降级为无状态）: ${e.message}`)
    return { descEn: base, stateEn: '', stateImageUrl: '' }
  }
}

// 出片参考图图槽上限的【全局默认值】。事实源 = config.video.h3RefImageSlots；
// 具体任务若引擎声明 capabilities.imageRefs（如文武双全 h3yz = 6），由 compileShotCard /
// compileSegmentCard 计算后经 createRefCollector({ maxVideoRefs }) 传入，与提交期同口径。
// 保留本常量只作未显式传参时的兜底，不要把各引擎槽数写回字面量。
const MAX_VIDEO_REFS = Number(config.video?.h3RefImageSlots) || 9

// 参考类型的中文标签：告警文案用（用户看的是「场景/道具/角色」，不是 kind 枚举）。
function kindLabelZh(kind) {
  if (kind === 'scene') return '场景'
  if (kind === 'prop') return '道具'
  if (kind === 'character') return '角色'
  return String(kind || '参考')
}

export function parseNames(v) {
  return parseSemanticArray(v).entries
}

// 段级可见镜次与画外出声镜次分别登记；稳定 ID 只在名字/ID 等长时按位采用。
export function segmentCharacterAppearancesOf(shots, characterRows = []) {
  const visible = new Map()
  const offscreenSpeech = new Map()
  const add = (map, name, id, index) => {
    for (const key of [`${String(name || '').trim()}|`, ...(id != null ? [`character#${id}`] : [])]) {
      if (key === '|') continue
      if (!map.has(key)) map.set(key, [])
      if (!map.get(key).includes(index)) map.get(key).push(index)
    }
  }
  for (const [i, shot] of (Array.isArray(shots) ? shots : []).entries()) {
    const names = parseNames(shot.characters).map(String)
    const ids = parseIdArr(shot.character_ids_json)
    const pairedIds = ids.length === names.length ? ids : null
    const idOf = (name) => {
      const at = names.indexOf(name)
      if (at >= 0 && pairedIds) return pairedIds[at]
      const row = characterRows.find((r) => r.name === name || (r.name_en && r.name_en === name))
      return row?.projectCharacterId ?? row?.project_character_id ?? null
    }
    const visibility = resolveCharacterVisibility(shot)
    for (const name of visibility.visibleNames) add(visible, name, idOf(name), i + 1)
    for (const name of visibility.offscreenSpeechNames) add(offscreenSpeech, name, idOf(name), i + 1)
  }
  return { visible, offscreenSpeech }
}

// 画风英文名兜底：label_en 缺失时取 prompt_en 的首个短语。
// 只用库内已有英文，不新造翻译（避免编造画风名）；首短语超长或非纯英文则放弃，退回中性锚。
// 首短语也必须剥镜头语言（2026-11-06）：169 条里有 133 条 label_en 为空，全靠这条兜底，
// 而 #6「失焦美学」的首短语正是 `shallow depth of field` —— 不剥就会写出
// `in the reference style (shallow depth of field)`，等于用「画风名」的位置指挥景深。
// 剥完为空则放弃（minLen: 0），由调用点退回 "the project art style" 中性锚。
export function resolveStyleLabelEn(labelEn, promptEn, maxLen = 52) {
  const direct = String(labelEn || '').trim()
  if (direct) return direct
  const head = stripShotLanguage(String(promptEn || '').trim().split(/[,;.。，；]/)[0].trim(), { minLen: 0 })
  if (!head || head.length > maxLen) return ''
  // 允许数字开头：「3D origami style」「90s Hong Kong cinema aesthetic」都是规范画风名
  return /^[A-Za-z0-9][A-Za-z0-9\s\-'()/&]*$/.test(head) ? head : ''
}

export function loadStyleAndAssetRows(episodeId) {
  const project = queryOne('SELECT art_style FROM projects WHERE id = (SELECT project_id FROM episodes WHERE id = ?)', [episodeId])
  const styleLabel = project?.art_style || ''
  let stylePrompt = styleLabel
  let stylePromptEn = ''
  let styleLabelEn = ''
  let styleSlotEn = ''
  // 画风是否禁胶片质感（禁则丢弃 color_lighting 的 film_stock/grain/halation 三层）。
  // 判据取自预设自身禁项文本，不按 category_key——详见 detectStyleBansFilmLook 注释。
  let styleBansFilmLook = false
  try {
    if (styleLabel) {
      const sp = queryOne('SELECT prompt, prompt_en, label_en, slots_en_json FROM style_presets WHERE label = ? LIMIT 1', [styleLabel])
      if (sp?.prompt) stylePrompt = sp.prompt
      styleLabelEn = resolveStyleLabelEn(sp?.label_en, sp?.prompt_en)
      stylePromptEn = String(sp?.prompt_en || '').trim() || styleLabelEn
      styleBansFilmLook = detectStyleBansFilmLook(sp?.prompt, sp?.prompt_en)
      // 槽位英文块（2026-10-19）：保存槽位时翻译缓存进 slots_en_json；空串 = 不注入，
      // 全链路行为与无槽位时完全一致。中文槽位不直接投喂（H3 六段是英文稿）。
      try { styleSlotEn = buildStyleSlotEnText(JSON.parse(String(sp?.slots_en_json || '') || 'null')) } catch { styleSlotEn = '' }
    }
  } catch {  }
  const charRowsAll = mergeMasterIntoEpisodeCharacters(
    query('SELECT id, project_character_id, name, name_en, role, description, description_en, description_en_source_fp, appearance, appearance_version, image_url, audio_url, color FROM characters WHERE episode_id = ?', [episodeId])
  )
  const sceneRows = query('SELECT id, scene_number, title, title_en, summary, summary_en, image_url, grid_image_url, lighting_en, air_medium, time_of_day, location, air_medium_en, time_of_day_en, gen_context, spatial_context, space_type, space_evidence FROM scenes WHERE episode_id = ?', [episodeId])
  const propRows = query('SELECT id, name, name_en, description, description_en, image_url, owner FROM props WHERE episode_id = ?', [episodeId])
  return {
    stylePrompt,
    stylePromptEn,
    styleLabelEn,
    styleSlotEn,
    styleBansFilmLook,
    charRowsAll,
    sceneRows,
    propRows,
    propTableNames: propRows.map((r) => r.name),
    sceneTitles: sceneRows.map((r) => r.title),
  }
}

// 首帧锚已下线（2026-10-04）：checkFirstFrameAnchor 及其挂载逻辑随锚一并移除。

// 被去重丢弃的资产，是否仍被本镜画面文本以「@名字」引用。
// 有引用 = 画面确实要它出场，丢掉它的独立参考图会直接改变画面 → 告警等级升 error；
// 无引用 = 它可能只是顺带声明，丢图只影响外观一致性 → warn。
// 读取字段为画面文本四列（description / final_frame / world_state_in / world_state_out），
// 驼峰别名一并兼容（与 worldStateCharacterNames 同口径）。
// （integrated_multimodal_description 已于 2026-12-25 退役，不再参与判据。）
const DEDUPE_TEXT_FIELD_KEYS = [
  ['description'],
  ['final_frame'],
  ['world_state_in', 'worldStateIn'],
  ['world_state_out', 'worldStateOut'],
]
function hasAtReferenceInShot(shot, ref) {
  const names = [ref?.label, ref?.labelEn].map((s) => String(s || '').trim()).filter(Boolean)
  if (!names.length) return false
  const text = DEDUPE_TEXT_FIELD_KEYS
    .map((keys) => keys.map((k) => String(shot?.[k] || '')).join('\n'))
    .join('\n')
  if (!text.includes('@')) return false
  return names.some((n) => text.includes(`@${n}`))
}

export function createRefCollector({ episodeId, ctx, scopeLabel, maxVideoRefs = MAX_VIDEO_REFS, reportAlerts = true, segmentProps = false }) {
  const emitAlert = reportAlerts ? recordAlert : () => {}
  const { charRowsAll, sceneRows, propRows, propTableNames, sceneTitles } = ctx
  const refs = []
  const propStatesByShot = new Map()
  const missing = []
  // 场景空间组（只读一次，纯 SELECT）。源必须是 scene_analysis.spatial_group——它是出图侧
  // 串行锁实际使用的源（generate-image.js:1149 → resolveSceneSpatialGroup → 读本表本列），
  // 判据与图的生成方式同源；scenes.spatial_context.group 是另一套（ep7 实测「悬崖峡谷」
  // vs「cliff_canyon」）。不调 ensureSceneAnalysis（async + 可能触发 LLM + 写库）。
  const sceneGroupById = new Map(
    query('SELECT scene_id, spatial_group FROM scene_analysis WHERE episode_id = ?', [episodeId])
      .map((r) => [Number(r.scene_id), String(r.spatial_group || '').trim()])
  )
  // 同图去重的丢弃账（2026-10-xx 治本，审计 B5）。与 droppedByTrim 同轨：两者都是
  // 「本镜声明了资产、但它最终没进图槽」，都必须可见。此前 pushRef 直接 return——
  // 不进 refs、不进 missing、不告警，「声明了资产却没图」在这里断裂且完全不可见。
  // 注意：两者都必须挂进下方返回对象（droppedByTrim 曾因漏挂导致告警变死代码）。
  const droppedByDedupe = []
  // 槽位身份化（跨镜头稳定的关键）：
  // 角色永远排在最前、并按 project_character_id（角色稳定身份）升序——
  // 不再随分镜 characters 数组的出场顺序变化；尾帧锚 continuity 放在角色之后，
  // 不再 unshift 顶走角色编号（有无尾帧，角色的 Picture/Subject 编号都不变）；
  // 其余类型按固定顺序排布。V8 sort 稳定，同类型保持收集顺序。
  // 该序同时是同图去重的取舍规则（kind 序小者胜：角色 > 尾帧 > 场景 > 道具 …），
  // 故提在 pushRef 之前定义。
  // endframe（末帧槽，截至 2026-10-12）：本序里的 endframe: 2 是**预留槽位**，保留不删。
  //   ① 全仓无任何 pushRef('endframe') 挂载点，四处消费点（:1626 / :1755 / :1819 /
  //      :2386-2387）都以 findIndex(kind === 'endframe') >= 0 把门，恒不触发。
  //   ② 保留理由：未来做末帧条件化时要直接用；且删掉会改变 scene / prop / storyboard
  //      的后续序位语义（序是相对量，不是绝对量）。
  //   ③ 两个常见误判：其一，以为「弃用它就能腾出一个图槽」——它从未占用过图槽（无挂载点）；
  //      其二，以为「末帧生成依赖该槽」——:2375-2376 的收尾状态句（By the final frame, …）
  //      不依赖槽，末帧语义由 cutMode / secondPass 决定，与槽无关。
  // storyboard 槽位已摘除（2026-11-18 用户拍板）：分镜图仅作预览，collectShot 从不 push
  // storyboard kind（无挂载点），相关消费分支一并删除。endframe 保留（有明确预留说明）。
  const SLOT_KIND_ORDER = {
    character: 0, continuity: 1, endframe: 2, scene: 3, prop: 4,
  }
  const kindOrderOf = (kind) => SLOT_KIND_ORDER[kind] ?? 9
  // 同图去重的确定性取舍：kind 序小者胜；kind 序相同再按 label 升序。
  // 判据只依赖数据本身（kind/label），不依赖收集顺序——旧实现「保留先到者」会随
  // characters 数组顺序漂移，同一批资产换个顺序就换一张图，槽位跟着漂移。
  const dedupeWins = (inc, cur) => {
    const oi = kindOrderOf(inc.kind)
    const oc = kindOrderOf(cur.kind)
    if (oi !== oc) return oi < oc
    if (inc.kind === 'scene' && inc.assetId != null && inc.assetId === cur.assetId && inc.slotRole !== cur.slotRole) {
      return inc.slotRole === 'scene-master'
    }
    return String(inc.label || '') < String(cur.label || '')
  }
  const dedupeRecord = (loser, winner) => {
    // 同一资产的重复推送不算"两资产共用一图"：段路径每镜都会把同一场景/道具再推一次，
    // 去重后该资产仍占着自己的图槽，语义上什么都没丢。记进丢弃账会让告警文案变成
    // 「竹子与竹子共用同一张参考图」这种自相矛盾的误报（2026-10-26 生产实锤，段3每次编译
    // 刷 3 条）。判据：同 kind 且（同资产 ID，或同显示名——ID 缺失的存量数据兜底）。
    const sameAsset = loser.kind === winner.kind && (
      (loser.assetId != null && winner.assetId != null && loser.assetId === winner.assetId)
      || (loser.label && loser.label === winner.label)
    )
    if (sameAsset) return
    droppedByDedupe.push({
      label: loser.label, labelEn: loser.labelEn, kind: loser.kind, image: loser.image,
      keptLabel: winner.label, keptLabelEn: winner.labelEn, keptKind: winner.kind,
    })
  }
  const makeRef = (label, desc, kind, image, {
    labelEn, descEn, lightingEn, stateEn, assetId, version, airMediumEn, timeOfDayEn, slotRole, sourceName, propOwner,
  }) => ({
    label: String(label || ''), desc: String(desc || ''), kind, image,
    // 资产本名（2026-10-26）：refs 的 label 可能是**显示名**（场景双投后带「·场景母版 /
    // ·九宫格多机位」后缀），不能直接当身份键用。段内「参考→出现镜次」映射必须按资产本名
    // / 资产 ID 建键，否则第 2 镜起会静默失去该参考的约束（seg248 实证）。
    sourceName: String(sourceName || ''),
    labelEn: String(labelEn || ''), descEn: String(descEn || ''),
    lightingEn: String(lightingEn || ''),
    stateEn: String(stateEn || ''),
    // 同一场景可包含母版与机位图。母版是环境事实源，机位图只补视角，在槽位不足时先降级。
    slotRole: String(slotRole || ''),
    // 场景结构化字段的英文版（2026-10-24 接通出片消费）：air_medium/time_of_day 的中文值
    // 提取期已落库，但出片提示词走英文通道——中文值注不进去，故消费 _en 列。
    // 非场景 kind 恒空串，不参与注入。
    airMediumEn: String(airMediumEn || ''),
    timeOfDayEn: String(timeOfDayEn || ''),
    assetId: assetId != null ? Number(assetId) : null,
    // 角色服饰版本快照：随 video_refs_json 落库，供 videoStale 比对「服饰版本变更」
    version: version != null ? Number(version) : null,
    // 道具归属角色（props.owner，2026-10-29）：无图道具的归属锚定句消费——
    // seg-285 实证：无图 wearable 的文字外观与 owner 角色图并行时模型串特征
    // （一二的帽花跑到布布帽上、一二的帽子被摘）。把道具钉回 owner 角色，
    // 角色参考图做唯一外观事实源。非道具 kind 恒空串。
    propOwner: String(propOwner || ''),
  })
  const sceneGridSource = (s) => {
    const master = String(s?.image_url || '').trim()
    const gm = (() => { try { return String(JSON.parse(s?.gen_context || '{}').gm || '') } catch { return '' } })()
    return { gm, masterBare: master.split('?')[0], stale: Boolean(gm && master && gm !== master.split('?')[0]) }
  }
  // 所有参考回落路径都排除已确认失配的旧九宫格。
  const sceneRefImage = (s) => String(s?.image_url || '').trim() || (!sceneGridSource(s).stale && String(s?.grid_image_url || '').trim()) || ''
  // airMediumEn / timeOfDayEn 仅场景 kind 有值（2026-10-24 启用此前预留的死参）：
  // 角色/道具调用点不传，makeRef 落空串，注入层按空跳过——与 lightingEn 同纪律。
  // antiDriftEn / designSystem 已于 2026-11-05 随反漂移/造型体系下线移除。
  const pushRef = (label, desc, kind, image, fields = {}) => {
    const hasImage = Boolean(String(image || '').trim())
    if (!hasImage) {
      const textOnlyAsset = ['character', 'scene', 'prop'].includes(kind)
      // 缺图不等于缺资产：资产行与文字描述都在时，保留为「纯文字主体」继续编译，
      // 由 subject_definitions 复述外观（下方 subjectLines 的无图分支）。
      // 只有资产名根本解析不到时才由各调用点记 asset 级 missing（硬错误）。
      missing.push({ label: String(label || ''), kind, reason: textOnlyAsset ? 'image' : 'anchor' })
      if (!ALERTED_NO_IMAGE_KINDS.has(kind)) {
        emitAlert({
          episodeId, shotId: alertShotId, shotNumber: shot.shot_number, source: 'anchorRefNoImage', level: 'warn',
          message: `镜 ${shot.shot_number} 的${ANCHOR_KIND_LABEL[kind] || kind}参考图为空（未生成或上一镜成片缺失）：该槽位不进本${scopeLabel}出片参考，${kind === 'continuity' ? '镜间衔接的空间/姿态一致性会丢失' : '对应的画面约束会缺失'}。请在分镜页重新生成该帧，或重出上一镜`,
          detail: JSON.stringify({ kind, label: String(label || ''), imageUrl: '' }).slice(0, 2000),
        })
        return
      }
    }
    const incoming = makeRef(label, desc, kind, image, fields)
    // 空图不参与同图去重，但同一个纯文字资产必须去重：段路径每镜都会重新收集同一资产，
    // 不去重会生成十几个同名 <Subject N>，互相争夺外观定义。
    if (!hasImage) {
      const dupText = refs.find((r) => !String(r.image || '').trim()
        && r.kind === kind
        && ((incoming.assetId != null && r.assetId === incoming.assetId) || r.label === incoming.label))
      if (dupText) return
    }
    // 空图不参与同图去重：否则所有纯文字主体会互相「共用一张空图」。
    const dupIdx = hasImage ? refs.findIndex((r) => r.image === image) : -1
    // 同图：按 SLOT_KIND_ORDER 确定性取舍，败者进 droppedByDedupe（不再静默丢弃）。
    // 胜者占用败者的槽位（数组长度守恒），不会把排在后面的参考挤出数量关口。
    if (dupIdx >= 0) {
      const cur = refs[dupIdx]
      if (dedupeWins(incoming, cur)) { dedupeRecord(cur, incoming); refs[dupIdx] = incoming }
      else dedupeRecord(incoming, cur)
      return
    }
    refs.push(incoming)
  }
  const pushSceneRef = (scene, image, slotRole = '', label = scene.title) => {
    pushRef(label, scene.summary, 'scene', image, {
      labelEn: scene.title_en, descEn: scene.summary_en, lightingEn: scene.lighting_en, assetId: scene.id,
      airMediumEn: scene.air_medium_en, timeOfDayEn: scene.time_of_day_en, slotRole, sourceName: scene.title,
    })
  }
  // 空图出口的告警分工：这三类在各自调用点已按"资产存在但没出图"出具更具体的文案，
  // pushRef 不再重复报；其余 kind（平台注入的锚类槽位）由 pushRef 兜住。
  const ALERTED_NO_IMAGE_KINDS = new Set(['scene', 'character', 'prop'])
  const ANCHOR_KIND_LABEL = { continuity: '尾帧锚', endframe: '末帧' }
  // 去重：同一张图占两个槽是纯浪费，而且会让「prompt 里的 <Picture N> 编号」与
  // 「实际上传的图序列」错位——提交侧的去重发生在编号之后，被去掉的那张图会让后面
  // 的编号整体前移/留空（旧实现：refs=[A,B,A] → prompt 声明 <Picture 3>，实际上传
  // 的第 3 位是空白图）。故去重必须在任何编号与数量关口之前，且可重复调用（幂等）。
  // 兜底意义：尾帧锚是直插 refs.push 的（绕过 pushRef），只有这里能拦住同图重复。
  const dedupeRefs = () => {
    const kept = []
    for (const r of refs) {
      if (!String(r.image || '').trim()) { kept.push(r); continue }
      const dupIdx = kept.findIndex((k) => k.image === r.image)
      if (dupIdx < 0) { kept.push(r); continue }
      const cur = kept[dupIdx]
      if (dedupeWins(r, cur)) { dedupeRecord(cur, r); kept[dupIdx] = r }
      else dedupeRecord(r, cur)
    }
    if (kept.length !== refs.length) { refs.length = 0; refs.push(...kept) }
  }
  const collectShot = (shot, alertShotId) => {
    // L3③（2026-10-10）ID 优先匹配：shots.*_ids_json 与名字数组位置对齐，
    // 按 ID 命中即不受改名影响；ID 缺失/未命中退回名字匹配（旧数据与未回填场景行为同旧版）。
    // ★ ID 命名空间不同（历史约定，2026-10-11 主理人裁定：不要顺手统一）：
    //   character_ids_json 存 project_characters.id（项目级主档身份）
    //   scene_ids_json / prop_ids_json 存本集 scenes/props 表的行 id
    //   下面三处的匹配必须各按各的命名空间查（角色比 project_character_id，场景/道具比 id），
    //   「顺手统一命名空间」会同时改坏这三处匹配逻辑——要改就整条链路一起改，不要局部统一。
    const charNames = parseNames(shot.characters)
    const rawCharIds = parseIdArr(shot.character_ids_json)
    const charIds = rawCharIds.length === charNames.length ? rawCharIds : []
    const sceneIds = parseIdArr(shot.scene_ids_json)
    const propIds = parseIdArr(shot.prop_ids_json)
    const visibility = resolveCharacterVisibility(shot)
    const referencedCharacters = new Set([...visibility.visibleNames, ...visibility.offscreenSpeakerNames])
    for (const [i, n] of charNames.entries()) {
      // 整镜画外且没有台词的角色保留故事在场登记，不占视觉参考槽。
      if (!referencedCharacters.has(String(n))) continue
      const cid = charIds[i]
      const c = (cid != null && charRowsAll.find((x) => Number(x.projectCharacterId ?? x.project_character_id ?? NaN) === cid))
        || charRowsAll.find((x) => x.name === n)
      if (c) {
        // 「查到了资产行、但它没有参考图」与「资产表里查不到这个名字」是两种完全不同的
        // 修法：前者是资产建了没出图（去出图），后者是改名断链/资产被删（去核对名字）。
        // 旧实现角色/道具这侧无任何提示——命中资产行就直接 pushRef，空图白占一个槽，
        // 用户拿到"出片少个角色"却查不到原因。文案必须与 characterName 明确区分。
        if (!String(c.image_url || '').trim()) {
          emitAlert({
            episodeId, shotId: alertShotId, shotNumber: shot.shot_number, source: 'characterImage', level: 'warn',
            message: `镜 ${shot.shot_number} 的角色「${c.name}」尚无参考图：本次按文字外观描述出片，不阻断；补图可提升跨镜长相一致性`,
            detail: JSON.stringify({ characterId: c.projectCharacterId ?? c.project_character_id ?? null, name: c.name, imageUrl: '' }).slice(0, 2000),
          })
        }
        pushRef(c.name, c.description, 'character', c.image_url, {
          labelEn: c.name_en, descEn: c.description_en, assetId: c.projectCharacterId ?? c.project_character_id,
          version: c.appearance_version,
        })
      }
      else {
        missing.push({ label: n, kind: 'character', reason: 'asset' })
        // L3③-c：角色 missing 与场景/道具同标准——不再只在出片 422 才暴露，
        // 编译期即告警（改名断链/资产被删的第一现场）。
        emitAlert({
          episodeId, shotId: alertShotId, shotNumber: shot.shot_number, source: 'characterName', level: 'warn',
          fingerprintHint: `char:${n}`,
          message: `镜 ${shot.shot_number} 的角色「${n}」在角色表中无对应项（资产被改名或删除），本${scopeLabel}无该角色参考图；请在设定页核对角色名，或在分镜中改引现有角色`,
          detail: JSON.stringify({ raw: n, candidates: charRowsAll.map((x) => x.name) }).slice(0, 2000),
        })
      }
    }
    // 本镜声明场景解析出的非空空间组**去重集合**（不是"一镜一个空间归属"的单值写法）。
    // 为什么用集合：一镜可声明多条场景资产（实测镜 1-20 声明 2 条），「一镜只有一个空间
    // 归属」这个预设已被数据证伪——集合写法在多条声明上自洽，单值写法要靠
    // "第一条恰好是那条"才自洽。
    // 为什么不用「本场场景」参与判定：ep8 分镜有 3 个场、场景资产只有 2 个场（194/195），
    // 所有"分镜场 3"的镜根本没有本场场景（实测 22 条声明），而它们声明的正是同一片空间
    // 的不同视点——本场概念在这里没有可判的东西。同理不做「本场优先排序」（ep7 场 3
    // 「对岸森林」在任何镜上都不是本场，一上线就是永久且用户无解的噪音）。
    // 也不加任何张数上限：实测单镜声明资产数最大 5，放行后 refs 上限 ≈6 < 9 槽，
    // trimToMax 命中 0；为了假设性的膨胀新造一台摘资产的通路不划算，且会摘到角色图。
    const sceneMatched = parseNames(shot.scene_assets).map((sn, k) => {
      const sid2 = sceneIds[k]
      return (sid2 != null && sceneRows.find((x) => Number(x.id) === sid2))
        || sceneRows.find((x) => x.title === sn)
        || null
    })
    const sceneGroupSet = new Set()
    // 组集合 ≥2 时被拦下的场景（供下方「零锚保险」回落使用）
    const crossBlocked = []
    // 组集合 ≥2 时保留哪一批：取声明顺序里第一条组名非空的那批（顺序确定）。
    let firstSceneGroup = ''
    for (const sm of sceneMatched) {
      if (!sm) continue
      const bg = sceneGroupById.get(Number(sm.id)) || ''
      if (!bg) continue
      if (!firstSceneGroup) firstSceneGroup = bg
      sceneGroupSet.add(bg)
    }
    for (const [i, sn] of parseNames(shot.scene_assets).entries()) {
      const sid = sceneIds[i]
      const s = sceneMatched[i]
      // 跨空间场景挂载拦截（2026-09-23 立、2026-10-xx 改判）：场景资产按场次拆分（同一片
      // 空间在不同场次各有一张图），原判据是「场景场号 === 本镜场号」，实测拦掉 102 条
      // 声明里的 39 条（38%）——但同一片空间的不同视点被一并拦掉（ep7 三个场景资产同属
      // cliff_canyon，仍互相拦），判据与图的实际空间关系脱钩。
      // 改判为「空间组相同即放行」。★ 组名必须取自 scene_analysis.spatial_group：它是
      // 出图侧串行锁实际使用的源（generate-image.js:1149 → resolveSceneSpatialGroup →
      // 读本表本列），判据与图的生成方式同源；scenes.spatial_context.group 是另一套
      // （ep7 实测「悬崖峡谷」vs「cliff_canyon」），用它会把同空间串行出图的图判成跨组。
      // ★ 不调 ensureSceneAnalysis：它是 async、会跑分析（可能触发 LLM）、且写库——
      // 出片路径三者皆不可。缺行只可能是时序问题（ensure 只在场景新增/出图时跑），
      // 缺失时走下方兜底，不补跑。
      // ★ 跨组挂载永不升 error：回忆/闪回/梦境/平行空间是合法跨空间挂载。
      const g = s ? (sceneGroupById.get(Number(s.id)) || '') : ''
      // 该场景没跑过空间分析（scene_analysis 无行或组名为空）→ **放行**。
      // ★ 兜底一律放行，不沿用场号判据拦截。原则（2026-10-xx 定死，不要再改）：
      //   拦截的代价是**零场景锚**（静默失败、不可归因、cfg=1 下模型自由造空间）；
      //   放行的代价是**多挂一张可能不同空间的图**（有锚、可归因、同组概率高）。
      //   静默失败永远比可观测的偏差贵。
      //   走到这里说明「场景有图 ⟹ 走过出图 ⟹ 已跑过 ensureSceneAnalysis」这条链断了
      //   （generate-image.js 已在出图前 await ensure），那是异常态——异常态应当**保留锚
      //   并大声报告**，而不是静默换判据把链条断裂掩盖成"看起来一切正常"。
      //   告警文案必须写明"已放行"：否则用户看到告警去查、发现图照样挂上了，会判定告警
      //   失效——那比不告警更糟。
      if (s && !g) {
        emitAlert({
          episodeId, shotId: alertShotId, shotNumber: shot.shot_number, source: 'sceneSpatialAnalysisMissing', level: 'warn',
          fingerprintHint: `scene:${s.id}`,
          message: `镜 ${shot.shot_number} 的场景「${s.title}」：该场景未跑空间分析（scene_analysis 无行或组名为空），本镜未做跨空间判定（已按放行处理，该图已挂进本镜参考）；请到设定页重跑本集场景空间分析，否则同一片空间的不同视点无法被识别`,
          detail: JSON.stringify({ sceneId: s.id, sceneTitle: s.title, groupsInShot: [...sceneGroupSet], episodeId }).slice(0, 2000),
        })
      }
      // 组集合 ≥2 = 本镜混挂了两个空间 → 保留声明顺序里第一条所属组的那批，其余拦。
      // 为什么不「全放行 + warn」：cfg=1 下每张参考图都是**满权重执行**，两张不同空间的
      // 场景图同时挂进一镜 = 同时给模型两套互相冲突的空间锚，它会把两套都画出来，
      // 比只剩一张更坏。宽容只需要一条 warn 让它可见，取舍仍要落在"只留一个空间"上。
      const crossSpace = Boolean(s && g && sceneGroupSet.size >= 2 && g !== firstSceneGroup)
      if (crossSpace) {
        crossBlocked.push(s)
        emitAlert({
          episodeId, shotId: alertShotId, shotNumber: shot.shot_number, source: 'sceneCrossScene', level: 'warn',
          fingerprintHint: `scene:${s.id}`,
          message: `镜 ${shot.shot_number} 的场景「${s.title}」与本镜其他场景不在同一物理空间（${g} ≠ ${firstSceneGroup}）：跨空间场景图不进本镜出片参考（cfg=1 下两张不同空间的场景图会同时满权重执行，模型会把两套空间都画出来）。请改挂同一空间的场景，或把该空间补进场景表`,
          detail: JSON.stringify({ sceneId: s.id, sceneTitle: s.title, group: g, keptGroup: firstSceneGroup, groupsInShot: [...sceneGroupSet], sceneSceneNumber: s.scene_number, shotSceneNumber: shot.scene_number }).slice(0, 2000),
        })
        continue
      }
      if (s && !sceneRefImage(s)) {
        emitAlert({
          episodeId, shotId: alertShotId, shotNumber: shot.shot_number, source: 'sceneImage', level: 'warn',
          fingerprintHint: `scene:${s.id}`,
          message: `镜 ${shot.shot_number} 的场景「${s.title}」（场景 id ${s.id}）尚无参考图：本次按场景文字描述出片，不阻断；补图可提升空间与光影一致性`,
          detail: JSON.stringify({ sceneId: s.id, sceneTitle: s.title, imageUrl: String(s.image_url || '') }).slice(0, 2000),
        })
        pushSceneRef(s, '')
        continue
      }
      if (s) {
        // 母版和九宫格各占一张图片槽，提示词按场景 ID 把两张图归入同一个主体。
        const sceneMaster = String(s.image_url || '').trim()
        const sceneGrid = String(s.grid_image_url || '').trim()
        const { gm, masterBare, stale: gridStale } = sceneGridSource(s)
        if (sceneMaster) {
          // 场景槽现在带本集 scenes.id 与资产本名：段内镜次映射按 ID/本名建键，
          // 不再依赖带后缀的显示名（显示名加工 = 映射失配 = 后镜丢场景权威源）。
          pushSceneRef(s, sceneMaster, 'scene-master', `${s.title}·场景母版`)
        }
        if (sceneGrid && !gridStale) {
          pushSceneRef(s, sceneGrid, 'scene-grid', `${s.title}·九宫格多机位`)
        }
        // 已知派生母版失配时只投当前母版；来源未知的旧九宫格继续兼容。
        if (sceneGrid && gridStale) {
          emitAlert({
            episodeId, shotId: alertShotId, shotNumber: shot.shot_number, source: 'sceneGridStale', level: 'warn',
            fingerprintHint: `scene:${s.id}`,
            message: `镜 ${shot.shot_number} 的场景「${s.title}」九宫格已过时：它基于旧版母版生成，本次仅使用当前母版，旧九宫格不进入出片参考。请到设定页重新生成九宫格`,
            detail: JSON.stringify({ sceneId: s.id, sceneTitle: s.title, gridMasterFp: gm, currentMaster: masterBare }).slice(0, 2000),
          })
        }
      }
      else {
        missing.push({ label: sn, kind: 'scene', reason: 'asset' })
        emitAlert({
          episodeId, shotId: alertShotId, shotNumber: shot.shot_number, source: 'sceneName', level: 'warn',
          fingerprintHint: `scene-name:${sn}`,
          message: `镜 ${shot.shot_number} 的场景「${sn}」在场景表中无对应项（多趟 LLM 命名不一致），本${scopeLabel}无该场景参考图；请在设定页核对场景名`,
          detail: JSON.stringify({ raw: sn, candidates: sceneTitles }).slice(0, 2000),
        })
      }
    }
    // ── 零锚保险（2026-10-12 改形态：全保留 → 单选保留）──────────────────
    // 拦非首组之后，本镜的场景参考图**不得为零**。通常首组那批还在，但存在首组那批
    // image_url 为空、或首组那条根本没匹配到资产行的情况——那时"拦掉其余"会让本镜变成
    // 零场景锚。零锚是静默失败（cfg=1 下模型自由造空间），比可观测的偏差贵。
    //
    // 形态取舍（三选一，不要改回去）：
    //   全保留  → 判据失效（等于取消拦截，两张冲突空间锚同时满权重，模型把两套都画出来）；
    //   不保留  → 画面丢场景锚（零锚，静默失败）；
    //   单选保留→ 只保留**第一条实际有图**的场景资产。既保住画面有锚、又只给一套空间，
    //             是唯一两头都不放水的形态。
    // 告警沿用 sceneCrossScene（warn）：它本来就是这条判据在"拦掉了什么"上的报信口径，
    // 单选保留仍然处在同一条判据里，不该另立一条 source（另立会让"跨空间"这件事在告警
    // 表里裂成两个来源，用户排查时要看两处）。级别不升 error：见上方 :1065 的定死原则
    // ——跨组挂载永不升 error（回忆/闪回/梦境/平行空间是合法跨空间挂载）。
    // 注：原先的 sceneCrossSpaceKeptAll（全保留 + error）已删除，勿恢复。
    //
    // 【source 边界，勿合并】sceneCrossScene  = 判据拦了什么（过程态，warn，跨组永不升 error）
    //                        sceneMissingZeroAnchor = 最终一张场景锚都没有（结果态）
    // 两者同时可能出现在同一镜：本分支就是——先被 sceneCrossScene 记账（拦了谁），
    // 再用 sceneMissingZeroAnchor 兜底（结果缺什么）。合并会让「判据拦了什么」与
    // 「最终缺什么」两个数互相污染（:1274-1275 已就此立规）。
    if (crossBlocked.length && !refs.some((r) => r.kind === 'scene')) {
      const fallback = crossBlocked.find((s) => sceneRefImage(s))
      if (fallback) {
        const master = String(fallback.image_url || '').trim()
        pushSceneRef(fallback, sceneRefImage(fallback), master ? 'scene-master' : 'scene-grid')
        emitAlert({
          episodeId, shotId: alertShotId, shotNumber: shot.shot_number, source: 'sceneCrossScene', level: 'warn',
          fingerprintHint: 'zero-anchor-fallback',
          message: `镜 ${shot.shot_number} 声明了多个不同空间的场景（${[...sceneGroupSet].join(' / ')}）：按判据只保留${firstSceneGroup}那批，但保留后本镜一张场景参考图都没有（零场景锚，模型会自由生成空间）。已改为**只保留第一条有图的场景**「${fallback.title}」（组 ${sceneGroupById.get(Number(fallback.id)) || '未知'}），画面可能出现空间不一致——请把本镜的场景改挂同一空间，或给${firstSceneGroup}那批场景补出参考图`,
          detail: JSON.stringify({ kept: fallback.title, keptGroup: sceneGroupById.get(Number(fallback.id)) || '', blocked: crossBlocked.map((s) => s.title), groupsInShot: [...sceneGroupSet], shotSceneNumber: shot.scene_number }).slice(0, 2000),
        })
      } else {
        // 连一条有图的都没有：这不是"取舍"能解决的问题，是场景资产没出图。
        // 不静默（否则用户看到本镜无场景参考却不知为何），复用 sceneImage 口径点名到具体场景。
        emitAlert({
          episodeId, shotId: alertShotId, shotNumber: shot.shot_number, source: 'sceneMissingZeroAnchor', level: 'error',
          fingerprintHint: 'zero-anchor',
          message: `镜 ${shot.shot_number} 声明的场景资产（${crossBlocked.map((s) => `「${s.title}」`).join('、')}）**全部没有参考图**，且它们与本镜其他场景不同空间：本镜已无任何场景参考图（零场景锚，模型会自由生成空间）。请到设定页给这些场景出图，或把本镜场景改挂同一空间的已有场景`,
          detail: JSON.stringify({ blocked: crossBlocked.map((s) => s.title), groupsInShot: [...sceneGroupSet], shotSceneNumber: shot.scene_number }).slice(0, 2000),
        })
      }
    }
    for (const [i, pn] of parseNames(shot.prop_assets).entries()) {
      const pid = propIds[i]
      const byId = pid != null ? propRows.find((x) => Number(x.id) === pid) : null
      const matched = byId ? byId.name : resolvePropName(pn, propTableNames)
      if (!matched) {
        missing.push({ label: pn, kind: 'prop', reason: 'asset' })
        emitAlert({
          episodeId, shotId: alertShotId, shotNumber: shot.shot_number, source: 'propName', level: 'warn',
          fingerprintHint: `prop:${pn}`,
          message: `镜 ${shot.shot_number} 的道具「${pn}」在道具表中无对应项（多趟 LLM 命名不一致），本${scopeLabel}无该道具参考图；请在设定页核对道具名`,
          detail: JSON.stringify({ raw: pn, candidates: propTableNames }).slice(0, 2000),
        })
        continue
      }
      const p = propRows.find((x) => x.name === matched)
      if (p) {
        if (!String(p.image_url || '').trim()) {
          // 同 characterImage：命中资产行但没出图 → 去出图，不是去改分镜里的道具名。
          emitAlert({
            episodeId, shotId: alertShotId, shotNumber: shot.shot_number, source: 'propImage', level: 'warn',
            message: `镜 ${shot.shot_number} 的道具「${p.name}」尚无参考图：本次按道具文字描述出片，不阻断；补图可提升形态一致性`,
            detail: JSON.stringify({ propId: p.id, name: p.name, imageUrl: '' }).slice(0, 2000),
          })
        }
        const st = propStateDescEn(shot, p.name, p.description_en)
        // 单镜可使用该镜状态图。多镜共享一个道具参考，状态只绑定其声明镜头。
        if (segmentProps && st.stateEn) {
          if (!propStatesByShot.has(shot.id)) propStatesByShot.set(shot.id, new Map())
          propStatesByShot.get(shot.id).set(p.name, st.stateEn)
        }
        const baseImage = String(p.image_url || '').trim()
        const image = segmentProps ? baseImage || st.stateImageUrl : st.stateImageUrl || baseImage
        if (segmentProps) {
          const existing = refs.findIndex((r) => r.kind === 'prop' && r.assetId === Number(p.id))
          if (existing >= 0) {
            if (refs[existing].image || !image || refs.some((r) => r.image === image)) continue
            refs.splice(existing, 1)
          }
        }
        pushRef(p.name, p.description, 'prop', image, {
          labelEn: p.name_en, descEn: st.descEn, stateEn: segmentProps ? '' : st.stateEn,
          assetId: p.id, sourceName: p.name, propOwner: p.owner,
        })
      }
    }
  }
  // L18（2026-10-10）：数量关口（9 图槽）的摘图此前完全静默。记录被摘的参考，
  // 由 compileShotCard 统一"必告警 + 补中英名映射"——与字符关口同轨。
  const droppedByTrim = []
  const trimToMax = () => {
    // 先去重再数槽：同图重复项不该吃掉图槽、也不该触发"数量关口摘图"的误报告警。
    // 纯文字主体不占图槽，不能计入 MAX_VIDEO_REFS。
    dedupeRefs()
    const imageRefCount = () => refs.filter((r) => String(r.image || '').trim()).length
    while (imageRefCount() > maxVideoRefs) {
      // 先降级补充机位图，优先保住环境母版或该场景唯一可用的图。
      const angleIdx = refs.findLastIndex((r) => r.image && r.kind === 'scene' && r.slotRole === 'scene-grid'
        && r.assetId != null && refs.some((master) => master.kind === 'scene' && master.slotRole === 'scene-master' && master.assetId === r.assetId && master.image))
      if (angleIdx >= 0) {
        const [angle] = refs.splice(angleIdx, 1)
        emitAlert({
          episodeId, source: 'refSupplementaryTrim', level: 'warn', fingerprintHint: `scene:${angle.assetId}`,
          message: `参考图槽不足，本${scopeLabel}使用「${angle.sourceName}」场景母版，省略补充机位图。镜头机位仍按分镜执行。`,
        })
        continue
      }
      let dropIdx = refs.findLastIndex((r) => r.image && r.kind === 'prop')
      if (dropIdx < 0) dropIdx = refs.findLastIndex((r) => r.image && r.kind === 'scene')
      if (dropIdx >= 0) { droppedByTrim.push(refs[dropIdx]); refs.splice(dropIdx, 1); continue }
      // F3（2026-10-10）：尾帧锚（continuity）不得被数量关口砍掉——群像镜（9+ 角色）场景下
      // 旧实现从尾部一刀切会把刚注入的锚裁掉，而 tailAnchorUrl 仍为真：finalize 把"锚已使用"
      // 的假记录写进 continuity_url（合成层据此叠化出鬼影），prompt 里声明的尾帧参考也成了
      // 无注入的死标签。保底阶段从尾部摘非锚参考（角色超槽本就装不下，摘末尾角色并走
      // L18 告警），锚位保留。
      const dropTailIdx = refs.findLastIndex((r) => r.image && r.kind !== 'continuity')
      if (dropTailIdx < 0) break // 极端情况全是锚（不可能发生），停止摘取
      droppedByTrim.push(refs[dropTailIdx])
      refs.splice(dropTailIdx, 1)
    }
  }
  // 去重在前、按 SLOT_KIND_ORDER 排序在后：槽位序列一旦排定就是 <Picture N>/<Subject N>
  // 的编号依据，编号之后再去掉重复项会让编号整体错位；先去重则提交侧（v4Video 的 Set
  // 去重）变成幂等防御，正常情况下它不再是一次有效的去重动作，槽位因此稳定不漂移。
  const normalizeLayout = () => {
    dedupeRefs()
    refs.sort((a, b) => {
      const ka = SLOT_KIND_ORDER[a.kind] ?? 9
      const kb = SLOT_KIND_ORDER[b.kind] ?? 9
      if (ka !== kb) return ka - kb
      if (a.kind === 'character') {
        return (Number(a.assetId) || Number.MAX_SAFE_INTEGER) - (Number(b.assetId) || Number.MAX_SAFE_INTEGER)
      }
      return 0
    })
  }
  // 音色参考与图槽解耦（2026-10-xx）：旧实现 subjectNum = 图片 refs 数组下标 + 1，
  // 且「角色不在 refs 里就整条跳过」——于是音色只能给前 9 个图槽内的角色，而台词里有、
  // 图槽里没有的画外说话人（被数量关口摘掉 / 被去重丢弃 / 本镜压根没声明）直接丢音色，
  // 出片用默认嗓，是他又不是他（同一角色在本镜与邻镜嗓音不一致）。
  // 改法：音色只认「本镜谁在说话 + 该角色有没有音色样本」，图槽在不在只决定能不能写
  // <Subject N>（在 → <Subject N>；不在 → 画外音具名声明，音色照挂、不占图槽）。
  // ★ 不要写死「角色一定在 refs 里」的假设：9 槽路径的兜底分支（上方 trimToMax 的
  //   findLastIndex(r => r.kind !== 'continuity')）在「≥10 个角色且场景/道具已摘完」时
  //   会摘到角色（角色排在最前，摘的是最后一个）。罕见但真实（群像镜），故下面两趟分配
  //   一律以「refs 里查不查得到」为准，不假设查得到。
  // 槽位分配顺序：先给有图槽的说话人（画面主体的音色优先保住），剩余槽位再给画外说话人
  // ——画外音不得挤掉画面主体的音色样本。
  // 无法绑定的音色（角色中文名与英文名都为空）：不挂、入账、告警。
  // 判据（prompt-consistency 红线）：引用必须与资产表逐字一致，`the off-screen speaker`
  // 这类无指称占位符会让模型自由指派一个角色出来——比丢音色更糟。
  const droppedAudio = []
  // 音色槽顺序不变量被破坏时入账（见 buildAudioRefs 末尾断言）。
  // 必须暴露给 compileShotCard 落告警：静默破坏 = 音色交叉只能靠成片听出来。
  const audioSlotMisaligned = []
  // 音色静默丢失入账（2026-11-18）：①说话人角色没有 audio_url → push 直接 return 零痕迹；
  // ②超过引擎音色槽上限（3）的说话人被 break 丢弃。两者此前都无告警，用户只能靠成片
  // 听出「换嗓」。必须暴露给 compileShotCard 落告警。
  const noVoiceSpeakers = []
  const droppedOverLimitSpeakers = []
  const buildAudioRefs = (speakingNames, limit = 0, speakingOrder = null) => {
    const audioRefs = []
    const taken = new Set()
    const push = (c, subjectNum) => {
      if (!c?.audio_url) {
        const label = String(c?.name || '')
        if (label && !noVoiceSpeakers.some((x) => x.label === label)) {
          noVoiceSpeakers.push({ label, labelEn: String(c?.name_en || '') })
        }
        return
      }
      const key = String(c.name || '')
      if (taken.has(key)) return
      taken.add(key)
      if (!String(c.name || '').trim() && !String(c.name_en || '').trim()) {
        droppedAudio.push({ label: String(c.name || ''), labelEn: String(c.name_en || ''), reason: 'unbound' })
        return
      }
      audioRefs.push({
        // 无图槽 → null（画外）。下游（组装器 / 快照 / 提交）一律按 null 走具名分支。
        subjectNum: subjectNum != null ? Number(subjectNum) : null,
        label: String(c.name || ''),
        labelEn: String(c.name_en || ''),
        audio: c.audio_url,
        offscreen: subjectNum == null,
      })
    }
    // ── 音色槽顺序 = 说话顺序（2026-10-20 假设 M 实锤，第三版方案）──────────
    // 实验史（seg177 四版成片、两种提示词结构）：
    //   v2/v3 旧交叉声明 → 交叉；v4 同号声明（Audio N ≡ Subject N）+ 行内显式
    //   "referenced from <Audio N>" → **仍然交叉，且方向完全相同**。
    // 由此证伪「模型被编号绕晕」假设，坐实模型侧规律：
    //   **先开口的角色 ← Audio 1 的音色，后开口的 ← Audio 2**（声明被无视）。
    // 用户听音确认：布布（先说话）的声音确实跑了 yier.mp3（Audio 1 槽的文件）。
    //
    // 故音色槽改按**说话顺序**排：第 k 个开口的角色 → 第 k 槽。
    // 这样模型无论用哪种启发式都收敛正确：
    //   · 按说话顺序绑（实测行为）→ 第 k 个开口者拿到自己第 k 槽的文件 ✓
    //   · 按 (Sk) 标签绑（Sk 按台词先后编排，k = 开口序）→ 同上 ✓
    //   · 老老实实按声明绑 → 声明句写的 "<Audio k> … for <Subject M>" 逐条属实 ✓
    //
    // 通用性：只依赖「台词里谁先开口」这一与内容无关的事实——换剧本 / 换角色 /
    // 换参考音后依然生效。槽内文件仍取自角色表，画外说话人（无图槽）按开口序
    // 补在后面，不参与 <Subject N>。
    const order = Array.isArray(speakingOrder) && speakingOrder.length
      ? speakingOrder.filter((n) => speakingNames.has(n))
      : null
    const orderedChars = order
      ? order
          .map((name) => charRowsAll.find((x) => String(x.name || '') === String(name)))
          .filter(Boolean)
      : null
    if (orderedChars) {
      for (const c of orderedChars) {
        if (limit && audioRefs.length >= limit) break
        const idx = refs.findIndex((r) => r.kind === 'character' && r.label === c.name)
        if (idx < 0) continue // 本镜没进图槽 → 交给下面的画外分支
        push(c, idx + 1)
      }
      for (const c of orderedChars) {
        if (limit && audioRefs.length >= limit) break
        const idx = refs.findIndex((r) => r.kind === 'character' && r.label === c.name)
        if (idx >= 0) continue
        push(c, null)
      }
    } else {
      // 无 speakingOrder 的调用方（历史/测试）：退回 refs 顺序，行为与旧版一致。
      refs.forEach((r, i) => {
        if (r.kind !== 'character') return
        if (limit && audioRefs.length >= limit) return
        const c = charRowsAll.find((x) => String(x.name || '') === String(r.label || ''))
        if (!c || !speakingNames.has(c.name)) return
        push(c, i + 1)
      })
      for (const c of charRowsAll) {
        if (!speakingNames.has(c.name)) continue
        if (limit && audioRefs.length >= limit) break
        const idx = refs.findIndex((r) => r.kind === 'character' && r.label === c.name)
        if (idx >= 0) continue
        push(c, null)
      }
    }
    // 不变量断言（防回归）：传了 speakingOrder 时，音色槽顺序必须与开口序一致。
    // 这是「模型按说话顺序取槽」拿到正确文件的唯一保证 —— 一旦被后续改动破坏，
    // 音色交叉在画面上看不出来，只能靠成片听出来（或跑 npm run verify:voice）。
    if (order) {
      const actual = audioRefs.map((a) => a.label)
      const expect = order.filter((n) => taken.has(String(n)))
      if (JSON.stringify(actual) !== JSON.stringify(expect)) {
        audioSlotMisaligned.push({ actual, expect, limit })
      }
    }
    // 超上限丢音色入账：已开口、有 audio_url、却因槽位上限没进 refs 的说话人。
    if (limit) {
      const placed = new Set(audioRefs.map((a) => a.label))
      const speakerChars = orderedChars || charRowsAll.filter((x) => speakingNames.has(x.name))
      for (const c of speakerChars) {
        const label = String(c.name || '')
        if (label && c.audio_url && !placed.has(label) && !droppedOverLimitSpeakers.includes(label)) {
          droppedOverLimitSpeakers.push(label)
        }
      }
    }
    return audioRefs
  }
  // droppedByTrim / droppedByDedupe / droppedAudio 都必须暴露：L18 的「数量关口摘图必告警」、
  // B5 的「同图去重丢弃必告警」与「音色无法绑定必告警」都在 compileShotCard 里读 collector.*
  // ——droppedByTrim 此前没挂进返回对象，?.length 恒 undefined，告警是死代码（F3 实锤）。
  // ── 零场景锚（**结果态**告警，2026-10-xx）──────────────────────────
  // 本镜跑完「收集 → 去重 → 归一化 → 数量关口」全部逻辑之后，一张**有图**的场景参考图都没有。
  // 与 sceneSpatialAnalysisMissing 不是一回事，两条并存、不合并：
  //   · sceneSpatialAnalysisMissing = 这张场景图没跑过空间分析，跨空间判定没做（过程态）
  //   · sceneMissingZeroAnchor      = 最终一张场景锚都没有（结果态，用户真正要看的是它）
  // 为什么单独 source：混进 sceneCrossScene 会让"判据拦了什么"与"最终缺什么"两个数互相污染。
  // 为什么按 image 非空判定：image_url 为空的场景也会 pushRef（sceneImage 分支已单独告警），
  // 但它挂不进图槽，等同没有锚。
  // 文案不写「请在第 N 场的场景里选」：ep8 分镜场 3 在本集根本没有对应场景资产，
  // 那样写在本集是无解的指令。
  // 为什么做成方法而不是内联在调用点：必须在 trimToMax **之后**才准（此前 refs 未定型、
  // 数量关口还没摘图），而调用点在 compileShotCard——做成方法既保证时序正确，也让这条
  // 判据能被单镜 dump / 验收脚本直接调用验证，不必跑整条出片链路（那会写库）。
  // refs 与 episodeId 都在本闭包内，天然是单镜粒度。
  const reportZeroSceneAnchor = ({ shotId: zeroAnchorShotId, shotNumber, shotSceneNumber = null, declared = [] } = {}) => {
    if (refs.some((r) => r.kind === 'scene' && String(r.image || '').trim())) return null
    return emitAlert({
      episodeId, shotId: zeroAnchorShotId, shotNumber, source: 'sceneMissingZeroAnchor', level: 'warn',
      message: `镜 ${shotNumber} 没有任何场景参考图：本次按场景文字描述出片，不阻断；画面结构、地标与光照方向由文字定义，补图可提升空间一致性`,
      detail: JSON.stringify({ shotSceneNumber, declaredSceneAssets: declared, refKinds: refs.map((r) => r.kind) }).slice(0, 2000),
    })
  }
  return { refs, missing, pushRef, collectShot, trimToMax, normalizeLayout, buildAudioRefs, reportZeroSceneAnchor, droppedByTrim, droppedByDedupe, droppedAudio, audioSlotMisaligned, noVoiceSpeakers, droppedOverLimitSpeakers, propStatesByShot }
}

function episodeSpeakerIds(shot) {
  const sceneRowId = shot?.storyboard_scene_id
  if (!sceneRowId) return new Map()
  const ep = queryOne('SELECT episode_id FROM storyboard_scenes WHERE id = ?', [sceneRowId])
  if (!ep?.episode_id) return new Map()
  const rows = query(
    `SELECT s.dialogue FROM shots s
     JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
     WHERE ss.episode_id = ? ORDER BY s.start_time, s.id`,
    [ep.episode_id]
  )
  return buildGlobalSpeakerMap(rows)
}
function resolveIsCombat(shot) {
  // 打斗判定：两个独立视角必须一致才算打斗（2026-10-05 改，原为「分镜标注优先，冲突只记告警」）。
  //
  // 改的原因：冲突时原实现盲信 LLM，等于「发现了问题但不改」——告警进了面板就没人看。
  // 实锤后果（镜 1-1「大白熊踩塌雪壳滑落」）：is_combat 被判 true → 注入约 200 字符对抗模板
  // + 提示词末尾挂 prfight1 触发词 + combatLoraStrength 传 0.5（而非 0），打斗 LoRA 真的
  // 被加载。LoRA 的影响是全局性的，会把整镜往打斗风格带，而这种污染事后看片也难归因。
  //
  // 为什么「两个都说打斗才算」而不是反过来取词表：LoRA 误加载与漏加载的代价不对称。
  // 误加载 → 画面被污染且不易察觉；漏加载 → 只是少个打斗风格，用户能看出来。
  // 保守优先，故要求双视角一致。
  //
  // 漏判的兜底：真正在打斗但词表认不出的（词表是固定词表，穷举不了所有说法），
  // 冲突告警仍会弹（下方），人在面板上确认后手动把 is_combat 改回 1 即可。
  if (shot?.is_combat === 1 || shot?.is_combat === 0) {
    const llm = shot.is_combat === 1
    const classifier = classifyShotCombat(shot)
    if (llm !== classifier) {
      try {
        recordAlert({
          episodeId: shot.episode_id, shotId: shot.id, shotNumber: shot.shot_number,
          source: 'isCombat', level: 'warn',
          message: `镜 ${shot.shot_number} 打斗标记存疑：分镜标 is_combat=${llm ? 1 : 0}，平台分类器判 ${classifier ? 'true（对抗）' : 'false（非对抗）'}。已按「两者一致才算打斗」处理${llm ? '，本镜按非打斗出片（不加载打斗 LoRA）' : ''}。若本镜确有角色间肢体冲突，请把is_combat 改为 1 后重出——词表认不出的说法（如「扭打在一起」）需人工指定`,
        })
      } catch { /* 告警失败不阻断出片 */ }
      return llm && classifier
    }
    return llm
  }
  return classifyShotCombat(shot)
}

// 打斗提示词块【单一事实源】（2026-10-14，段路径接线）：镜/段两路径共用此措辞。
// 打斗 LoRA 触发词与"击倒"判定词表属【工作流契约】，由 config 提供、env 可覆盖，不在路由里写死。
function buildCombatNote(stylePrompt, stylePromptEn, styleLabelEn, shot) {
  const knockdownText = String(shot?.description || '') + String(shot?.action_note || shot?.actionNote || '')
  const isKnockdown = (config.video?.combatKnockdownWords || []).some((w) => knockdownText.includes(w))
  const combatTriggers = isKnockdown
    ? (config.video?.combatLoraTriggerKnockdown || '')
    : (config.video?.combatLoraTrigger || '')
  // W2 #10：打斗镜风格锁从「英文短标签」升级为统一声明紧凑行（旧实现只有 styleLabelEn
  // 一个名字，对模型的实质约束约等于零）；无结构化预设时回退短标签。
  const combatCompactStyle = compactVideoStyle(stylePrompt, stylePromptEn)
  const combatStyleAnchorEn = (combatCompactStyle || styleLabelEn)
    ? `SAME art style as the reference images and the rest of the episode (${combatCompactStyle || styleLabelEn}) — that art register and render style hold in every shot`
    : 'SAME art style as the reference images and the rest of the episode — that art register and render style hold in every shot'
  // 通用打斗块只写对所有强度档都成立的物理要求（真实重量、惯性、受力反馈、动作后续）。
  // 打斗规则把动作强度分三档，最低档（写实克制，含喜剧打斗、儿童向）以真实受力反馈为主、不强制
  // 气爆特效。此前这里固定写「冲击波、碎片飞溅、危险感」，等于给每个打斗镜都套上高燃档，并在
  // 画面描述之外添加了场景里没有的东西。高燃打斗的爆裂效果由各镜画面描述按档位自行写明。
  return combatStyleAnchorEn
    + '; grounded fight and action choreography with real weight and inertia, every impact lands with full body weight and believable physical feedback, decisive motion with follow-through, '
    + combatTriggers
}

// 段级打斗解析（2026-10-14，段路径补全）：逐镜 resolveIsCombat（双视角一致 + 冲突告警，
// 与镜路径同口径），段级 anyCombat 供工作流传 combatLoraStrength；逐镜 note 供段落注入。
export function resolveSegmentCombat(shots = [], ctx = {}) {
  const byShotId = new Map()
  let anyCombat = false
  for (const s of (Array.isArray(shots) ? shots : [])) {
    const isCombat = resolveIsCombat(s)
    if (isCombat) anyCombat = true
    byShotId.set(s.id, {
      isCombat,
      note: isCombat ? buildCombatNote(ctx.stylePrompt, ctx.stylePromptEn, ctx.styleLabelEn, s) : '',
    })
  }
  return { anyCombat, byShotId }
}

const clean = cleanShared

const DE_SHOUT_PAIRS = [
  [/\bwhile shouting\b/gi, 'in a firm steady voice'],
  [/\bshouting\b/gi, 'calling out'],
  [/\bshouts\b/gi, 'calls out'],
  [/\bshouted\b/gi, 'called out'],
  [/\bshout\b/gi, 'call out'],
  [/\bscreaming\b/gi, 'crying out'],
  [/\bscreams\b/gi, 'cries out'],
  [/\bscreamed\b/gi, 'cried out'],
  [/\bscream\b/gi, 'cry out'],
  [/\byelling\b/gi, 'calling out'],
  [/\byells\b/gi, 'calls out'],
  [/\byelled\b/gi, 'called out'],
  [/\byell\b/gi, 'call out'],
  [/\bat the top of (its|his|her|their) lungs\b/gi, 'in a firm steady voice'],
  [/\bforceful shout\b/gi, 'firm call'],
  [/\bfurious roar\b/gi, 'firm strong voice'],
  [/\blow growl\b/gi, 'low steady voice'],
  [/\broaring\b/gi, 'rumbling'],
  [/\broars\b/gi, 'rumbles'],
  [/\broared\b/gi, 'rumbled'],
  [/\broar\b/gi, 'rumble'],
  [/\bgrowling\b/gi, 'grumbling'],
  [/\bgrowls\b/gi, 'grumbles'],
  [/\bgrowled\b/gi, 'grumbled'],
  [/\bgrowl\b/gi, 'grumble'],
  [/\bto project a call out\b/gi, 'to speak steadily'],
  [/\bproject(?:s|ing)? (?:a|the) call(?:\s+out)?\b/gi, 'speaks steadily'],
]
const deShout = (s) => {
  let out = String(s || '')
  for (const [re, rep] of DE_SHOUT_PAIRS) out = out.replace(re, rep)
  // "while shouting loudly" → "in a firm steady voice loudly"：替换词与残留的 loudly 自相矛盾，
  // 去掉残留（段544 实证）。
  out = out.replace(/\b(firm steady voice)\s+loudly\b/gi, '$1')
  return out
}
export { deShout }

// 2026-11-05 停用 cleanVoiceDescription（原 stripEffortSentences）。它用裸 cheeks?/mouth
// 判定「发力句」并把整句替换成固定串 'Its jaw sets with quiet resolve.'，实测成批删掉分镜
// 画面内容：段424/425 六镜里五镜中招——镜 1-3 的首句是本镜唯一的动作与景别
// （Close-up + 抬手挥动），被整句替换后该镜只剩打光与背景；镜 1-4 丢掉腮红与张嘴两句，
// 画面语义与台词「欣然接受」相反；镜 1-5/1-6 丢掉打光句，直接导致
// FINAL_FRAME_LIGHTING_ANCHOR_MISSING 告警。触发词是腮红与嘴型，Q 版角色必写，属必然误伤。
// 历史记录：2026-10-14 段144 / 2026-10-22 段212 / 2026-10-26 seg-240 三次实锤，三次都只是
// 往词表加豁免词，固定替换串本身一次没改——故本次直接停用，不再继续收窄词表。
// 「发力/音量不许进画面」改由生成期提示词约束，出片侧不再做整句文本改写。
// 禁止恢复：任何形式的「命中即整句替换」都会再次吃掉画面内容。

// world_state 是从上一镜派生的状态快照，可能在本镜主体已经变化后仍保留旧角色。
// 只解析显式的 @主体=状态条目，并与本镜实际挂载的参考资产比对；调用方据此决定
// 是否把该快照送入 H3。这里不修改分镜数据，也不增加分镜导入阻断规则。
export function findUndeclaredWorldStateSubjects(worldState, declaredNames = []) {
  const allowed = new Set(
    (Array.isArray(declaredNames) ? declaredNames : [declaredNames])
      .map((name) => String(name || '').trim().toLocaleLowerCase())
      .filter(Boolean),
  )
  const found = []
  // 状态串通常只在第一项写 @，后续项以「；主体=状态」继续列出；两种都识别。
  const re = /(?:^|[;；])\s*@?([^=：:;；\n]+?)\s*(?:=|：|:)/g
  const source = String(worldState || '')
  let match
  while ((match = re.exec(source))) {
    const name = String(match[1] || '').trim()
    if (!name) continue
    const key = name.toLocaleLowerCase()
    if (!allowed.has(key) && !found.some((item) => item.toLocaleLowerCase() === key)) found.push(name)
  }
  return found
}

// 按条目保留当前镜主体的状态。自然英文条目靠已声明资产名对应，不从动作词猜角色。
function filterWorldStateEntries(value, allowedNames, knownNames = [], { requireEnglish = false } = {}) {
  const raw = filterOffscreenStateEntries(value)
  const entries = splitStateEntries(raw)
  const allowed = new Set(allowedNames.map((name) => String(name || '').trim().toLowerCase()).filter(Boolean))
  const known = [...new Set([...allowedNames, ...knownNames].map((name) => String(name || '').trim()).filter(Boolean))]
    .sort((a, b) => b.length - a.length)
  const kept = []
  const removed = []
  for (const entry of entries) {
    const undeclared = findUndeclaredWorldStateSubjects(entry, allowedNames)
    const lower = entry.replace(/^@+/, '').toLowerCase()
    const leadingName = known.find((name) => lower.startsWith(name.toLowerCase()))
    if (leadingName && !allowed.has(leadingName.toLowerCase()) && !undeclared.includes(leadingName)) undeclared.push(leadingName)
    const cjk = requireEnglish && CJK_DIRTY_RE.test(entry)
    const unbound = requireEnglish && ![...allowed].some((name) => lower.includes(name))
    if (undeclared.length || cjk || unbound) removed.push({ entry, subjects: undeclared, reason: cjk ? 'english-cjk' : unbound ? 'unbound-subject' : 'unmounted-subject' })
    else kept.push(entry)
  }
  return {
    value: removed.length ? (/[；;]/.test(raw) ? kept.join('；') : kept.length ? `${kept.join('. ')}.` : '') : raw,
    removed,
  }
}

// 单镜连续负向块（代码层固定注入）：实测证明写进中文描述的规避清单会被翻译层整段丢弃，必须在组装层原文注入。
// 只放对任意单镜都成立的通用约束（连续单镜/无场景切换/身份连续），不含项目特定内容；config.video.h3SingleTakeBlock 可关。
// 「位置不变」会把奔跑/行走锚成原地运动（2026-10-26 seg-240）：单镜连续要求的是时间与身份连续，
// 角色位置必须允许按 actionNote 改变，不能把 continuity 错译成 position lock。
const H3_SINGLE_TAKE_BLOCK = 'One continuous single take: the camera stays on one continuous shot in one location with continuous time; characters keep their identity and appearance, their positions change only as described by the action timeline, and the environment stays in one location throughout.'

// 固定机位构图锁定句（仅 camera_movement=固定 时注入）：借鉴 Runway Gen-4 四维锚定法。
// 情绪基调（中文 2-6 字）→ 光色/节奏词素：子串命中即用，无匹配不注入（对自由文本零风险）。
// 词表已迁至 toneLexicon.js（2026-10-18，与 quantGuardrails 共用同一事实源）；
// 词表未命中的长尾由 emotion_tone_en 英文列兜底（治本通道，消费点在本文件 detailed_description 组装处）。

// 模板函数自动取哈希；外部确定性规则还受统一机制版本覆盖，避免只改helper却复用旧稿。
export function v4VideoPromptTemplateVersion() {
  const templates = `${PROMPT_COMPILER_VERSION}\n${String(buildShotVideoPromptV4)}\n${String(buildSegmentVideoPromptV4)}`
  return `h3-v4-video-prompt-${crypto.createHash('sha256').update(templates).digest('hex').slice(0, 12)}`
}

// 画风指纹（2026-10-09 C 方案）：画风声明三输入 + compactVideoStyle 摘抄规则的源码哈希，
// 一起进快照 inputFingerprint（经 buildPromptSnapshotInput 的 styleFingerprint 字段）。
// 与 v4VideoPromptTemplateVersion 同一手法（对函数源码取哈希）：画风解析/摘抄规则一改，
// 此值必变 → 快照指纹必变 → 强制重拼，杜绝「改了画风却复用旧提示词」。
// 四输入 = loadStyleAndAssetRows 解析出的最终画风文本（预设正文/英文声明/英文短名/槽位英文块），
// 用户在预设里改任何一个字都会触发重拼。槽位块 2026-10-19 加入：改槽位与改画风同纪律。
function styleFingerprintOf(stylePrompt, stylePromptEn, styleLabelEn, styleSlotEn = '') {
  const styleLineTpl = crypto.createHash('sha256').update(String(compactVideoStyle)).digest('hex').slice(0, 12)
  return crypto.createHash('sha256').update(JSON.stringify([
    String(stylePrompt || ''),
    String(stylePromptEn || ''),
    String(styleLabelEn || ''),
    String(styleSlotEn || ''),
    styleLineTpl,
  ])).digest('hex').slice(0, 16)
}

// 声景/配乐尾段（2026-10-13，任务#4 抽取）：单镜路径与段装配器共用同一措辞、
// 同一降级口径（LLM 掉线时空值如实上报，不静默）。声景/配乐不做词数机械剪句（2026-12-24 用户拍板）。
async function buildSoundscapeMusicTail(shot, translated, { cjk = false, canonicalPass = false, onDegrade } = {}) {
  const soundscapeEn = cjk
    ? cleanDesc(translated.soundscape_en || shot.overall_soundscape)
    : pickEnglish(translated.soundscape_en) || stripResidualCjk(translated.soundscape_en) || pickEnglish(shot.overall_soundscape)
  // 与 world_state 同类：overall_soundscape 的英文源同样只有 LLM 翻译一条路（库内 36/36 镜是中文源）。
  // LLM 掉线时整段为空——官方 base-en.txt §4.6 禁止在非静音镜写 N/A，故只能空着；
  // 但「空着」必须让用户知道，否则声景信息无声消失（本镜声音只剩台词行）。
  // 降级判据覆盖音效/人声（2026-11-18）：sound_effects / human_voice 只在翻译落库时并入声景
  // 源，英文链路断时它们随之消失——判据只看 overall_soundscape 会漏报这两类音频信息丢失。
  const audioZhSource = [shot.overall_soundscape, shot.sound_effects, shot.human_voice]
    .map((v) => String(v || '').trim()).find(Boolean) || ''
  if (canonicalPass && !soundscapeEn && audioZhSource) {
    onDegrade?.({ kind: 'soundscape-lost', source: 'needs-llm-translate', text: '', shotId: shot.id ?? null })
  }
  // 官方 base-en.txt §4.6：overall_soundscape 的 N/A 仅在"用户明确要求全片静音"时使用。
  // 项目无「全片静音」字段，故空值时不写 N/A（写 N/A 会被误判为静音镜）。
  const musicEn = cjk
    ? cleanDesc(translated.music_en || shot.non_diegetic_music)
    : pickEnglish(translated.music_en) || stripResidualCjk(translated.music_en) || pickEnglish(shot.non_diegetic_music)
  // 官方 base-en.txt §4.7：non_diegetic_music 的 N/A 用于"没有配乐"的常规情况。
  return { soundscapeEn, musicEn }
}

// 中文资产名 → 英文名的确定性替换器（措辞唯一事实源，2026-10-13 提取）。
// 镜路径（buildShotVideoPromptV4 的 translated.* 后处理）与段路径（段级声景/配乐尾部）
// 必须同一口径——各写一份会漂移：段路径漏做时，库内英文列残留的中文名会被
// buildSoundscapeMusicTail 的 stripResidualCjk 剥成残句（段 124 实锤：
// "as 布布 shifts and rises" → "as shifts and rises"，角色名整个丢失）。
// extraNameMap（被降级摘除的场景/道具，generate-video 摘图重组装并入）：其图虽不挂，
// 英文列文本里仍可能以中文引用其名（如 "verge of 雪山窄道"）。并入映射后引用位置仍能
// 替换成英文，而不是被剥成 "verge of, " 残句（2026-10-06 镜 1-2 实锤）。
function makeAssetNameTranslator(refs = [], extraNameMap = null) {
  const zhNameToEn = new Map()
  for (const r of refs) {
    const en = String(r.labelEn || '').trim()
    for (const name of [r.label, r.sourceName]) {
      const zh = String(name || '').trim()
      if (zh && en && zh !== en) zhNameToEn.set(zh, en)
    }
  }
  if (extraNameMap instanceof Map) {
    for (const [zh, en] of extraNameMap) {
      const k = String(zh || '').trim()
      const v = String(en || '').trim()
      if (k && v && !zhNameToEn.has(k)) zhNameToEn.set(k, v)
    }
  }
  const entries = [...zhNameToEn.entries()].sort((a, b) => b[0].length - a[0].length)
  return (s) => {
    let out = String(s || '')
    for (const [zh, en] of entries) out = out.split(zh).join(en)
    return out
  }
}

// ── 段内切段装配器（2026-10-13，任务#4）────────────────────────────────────
// 段级六段骨架（Director guidance / subject_definitions / summary / retention_analysis）
// 借 buildShotVideoPromptV4 的 __segmentHeader 模式生成一次——措辞唯一事实源仍在同一函数；
// detailed_description = 各镜段落（__paragraph 模式）：首镜 [Shot 1] 不带时间戳，后镜以官方句式
// 「[Shot N] At MM:SS.mmm, the camera cuts to …」开场（官方对齐 2026-10-14，替代自研切点约束句）；
// 声景/配乐走段级字段（调用方需保证 shots 的 overall_soundscape 已按段回填，normalizeStoryboard
// 已做）。单镜段（k=1）产出与旧单镜编译同构（summary 为 single-shot 句式 + 单镜禁令）。
// 段级站位英文版的「中文名 → 英文名」反查表（由本段 refs 现造，不查库）：
// refs 的 label 是中文资产名、labelEn 是其英文译名，正好是解析所需的双向键。
// 交给 parseBlockingPlanEn 后，存量「英文名前缀」的旧落库值也能反查回中文名
// （解析按中文名与 shot.characters 对号织入 [Shot N]，英文名前缀会整条失配）。
const nameMapOfRefs = (refs) => new Map(
  (refs || [])
    .filter((r) => String(r?.label || '').trim() && String(r?.labelEn || '').trim())
    .map((r) => [String(r.label).trim(), String(r.labelEn).trim()])
)

// 段初站位只在首镜没有可用入口状态时使用，不能重置后镜或代替本镜动作。
const BLOCKING_OPENING_SCOPE_PREFIX = 'At the opening frame of this first shot:'

// ── 多切段「同一件事只写一次」的取材口径（2026-12-18，只删重复、不删信息）──────────
// ① 逐镜声景去底噪：段值回填镜（doubao.js normalize）让段内每镜的 overall_soundscape 与段级
//    逐字相同；分镜规则第 7 条本就规定「声景是段级决策，不再逐镜重复；音效仍是镜级」。
//    逐字相同才认定为回填底噪——自带独立声景文本的镜（导入/旧数据）不摘除，行为不变。
function shotSoundscapeIsSegmentBed(shot, segmentSoundscapeZh) {
  const bed = String(shot?.overall_soundscape || shot?.overallSoundscape || '').trim()
  return Boolean(bed) && bed === String(segmentSoundscapeZh || '').trim()
}

// ② 镜头流程行的中文源（动作优先，缺动作退回画面描述）：译前预判与译后取材同一口径。
function shotSynopsisSourceZh(shot) {
  return String(shot?.action_note || shot?.actionNote || shot?.description || '').trim()
}

// ③ summary 可打标签的主体表：summary 流句与段装配器的 Shot flow 行共用同一张表
//    （两处各写一份必然漂移）。isSupplementary 由调用方给出补充图判定。
function taggableSubjectsOf(refs, { cjk = false, isSupplementary = () => false } = {}) {
  return refs
    .map((r, i) => ({
      index: i + 1, kind: r.kind, supplementary: isSupplementary(r),
      name: cjk ? (clean(r.sourceName || r.label) || clean(r.labelEn)) : resolveAssetName(r.labelEn, r.sourceName || r.label),
    }))
    .filter((r) => !r.supplementary && ['character', 'scene', 'prop'].includes(r.kind) && r.name)
}

const SOURCE_LIGHTING_RE = /(光|阴影|照明|逆光|侧光|顶光|底光|自然光|灯光)/
const sourceClausesOf = (text) => String(text || '')
  .split(/[，；。！？·]/)
  .map((part) => part.trim())
  .filter(Boolean)
const normalizeSourceClause = (value) => String(value || '')
  .replace(/@/g, '')
  .replace(/[\s，。；、,.!?！？·]/g, '')

function clauseBigrams(text) {
  const value = String(text || '')
  const grams = new Set()
  for (let i = 0; i < value.length - 1; i += 1) grams.add(value.slice(i, i + 2))
  return grams
}

function sourceClauseSimilarity(a, b) {
  const left = clauseBigrams(normalizeSourceClause(a))
  const right = clauseBigrams(normalizeSourceClause(b))
  if (!left.size || !right.size) return 0
  let shared = 0
  for (const gram of left) if (right.has(gram)) shared += 1
  return (2 * shared) / (left.size + right.size)
}

const ENGLISH_FACT_STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'at', 'in', 'on', 'with', 'its', 'his', 'her', 'their',
  'both', 'from', 'by', 'as', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'stand', 'stands', 'standing', 'hold', 'holds', 'holding', 'held', 'remain', 'remains',
  'stay', 'stays', 'still', 'frame', 'subject',
])

function englishFactTokens(text) {
  return new Set(String(text || '')
    .toLowerCase()
    .replace(/<subject\s+\d+>/g, 'subject')
    .replace(/[^a-z0-9]+/g, ' ')
    .split(/\s+/)
    .filter((word) => word.length > 2 && !ENGLISH_FACT_STOPWORDS.has(word)))
}

// 同一镜内，Starts/End 只保留画面描述与动作尚未说出的事实；已被同镜动作说出的
// 姿态/持物/结果不再换一种句法复述。按内容词覆盖率判定，不依赖具体剧本词表。
function filterNovelEnglishFacts(text, context) {
  const source = String(text || '').trim()
  if (!source) return ''
  const contextTokens = englishFactTokens(context)
  if (!contextTokens.size) return source
  const parts = source
    .split(/(?<=[.!?])\s+|;\s*|,\s*/)
    .map((part) => part.trim().replace(/^[,;]+|[,;]+$/g, ''))
    .filter(Boolean)
  const kept = parts.filter((part) => {
    const tokens = [...englishFactTokens(part)]
    if (tokens.length < 2) return true
    const covered = tokens.filter((token) => contextTokens.has(token)).length
    return covered / tokens.length < 0.6
  })
  const joined = kept.join(', ').replace(/\s+/g, ' ').trim()
  return joined ? joined.charAt(0).toUpperCase() + joined.slice(1) : ''
}

function pickSegmentLightingBaseline(shots = []) {
  for (const shot of shots) {
    for (const clause of sourceClausesOf(shot?.description)) {
      if (SOURCE_LIGHTING_RE.test(clause)) return clause
    }
  }
  return ''
}

// 段内逐镜翻译源只保留「本镜变化 + 表演 + 新空间事实」。公共环境、光照、静态外观和
// 上一镜末态已经在段首护栏/上一镜 End 里承载；继续送给翻译器只会让模型复述，再靠超短
// 词预算硬压必然丢动作。这里做的是源文层确定性裁剪，不依赖翻译器“自觉少写”。
export function prepareSegmentShotSource(shot, index, allShots, {
  assetCorpus = '',
  structuredLighting = false,
  baselineLighting = '',
} = {}) {
  const actionCue = /(拿|伸|探|扶|走|跑|跳|叼|咬|扑|抬|放|抱|推|挤|转|回头|看|盯|停|动|张嘴|闭嘴|张口|张开|露出|进入|离开|消失|出现|垂|握|抓|递|接|躲|退|冲|撞|踢|打|拉|拖|压|摇|点|笑|哭|皱|眨|呼吸|说|喊|叫|问|答|穿过|挤进|定住|合不拢|蹲|站|趴|坐|躺|跪)/
  const motionCue = /(拿|伸|探|扶|走|跑|跳|叼|咬|扑|放|推|挤|转|回头|看|盯|动|张嘴|闭嘴|张口|张开|露出|进入|离开|消失|握|抓|递|接|躲|退|冲|撞|踢|打|拉|拖|压|摇|点|笑|哭|皱|眨|呼吸|说|喊|叫|问|答|穿过|挤进|定住|合不拢)/
  const stateCue = /(@|空|满|握|抱|叼|停|闭|睁|合|垂|抬|压|蹲|站|趴|坐|躺|跪|朝向|面向|背对|正对|身体)/
  const staticCue = /(墙面|地板|踢脚线|乳胶漆|木纹|柜面|门框|门扇|门板|背景|瓷砖|窗户|门口|尾巴|耳朵|内耳|脸|腮红|舌头|毛|轮廓|四足着地|水平躯干|头前伸)/
  const stateColorCue = /(?:浅木色|白色|浅米色|奶白色|暖白色|暖灰色|浅棕色|深棕色|奶黄色|粉色|黑色|灰色|棕色|米色|木色)/g
  const staticSurfaceColorCue = /(?:浅木色|白色|浅米色|奶白色|暖白色|暖灰色|灰色|米色|木色)(?=的?(?:平板)?(?:储物柜|柜子|柜面|柜门|地板|地面|墙面|墙体|乳胶漆|踢脚线|门框|门扇|门板|木门|厕所门|门|瓷砖|窗户))/g
  const normalize = normalizeSourceClause
  const compactSourceZh = (value) => String(value || '').replace(/\s+/g, ' ').trim()
  const compactStateSourceZh = (value) => compactSourceZh(value)
    .replace(stateColorCue, '')
    .replace(/[，,]{2,}/g, '，')
    .trim()
  const compactDescriptionSourceZh = (value) => sourceClausesOf(compactSourceZh(value))
    .map((clause) => (
      SOURCE_LIGHTING_RE.test(clause)
        ? clause
        : clause.replace(staticSurfaceColorCue, '').replace(/\s+/g, ' ').trim()
    ))
    .filter(Boolean)
    .join('，')
  const previousRaw = index > 0
    ? [
        allShots[index - 1]?.final_frame,
        allShots[index - 1]?.finalFrame,
        allShots[index - 1]?.world_state_out,
        allShots[index - 1]?.worldStateOut,
      ].filter(Boolean).join('；')
    : ''
  const previousClauses = sourceClausesOf(previousRaw).map(normalize).filter((item) => item.length >= 4)
  const novelSourceClauses = (text, contexts, threshold = 0.28) => {
    const contextClauses = contexts
      .flatMap((value) => sourceClausesOf(value))
      .map(normalize)
      .filter((item) => item.length >= 4)
    return sourceClausesOf(text).filter((clause) => {
      const key = normalize(clause)
      if (key.length < 4) return true
      return !contextClauses.some((ctxClause) => (
        ctxClause.includes(key)
        || key.includes(ctxClause)
        || sourceClauseSimilarity(key, ctxClause) >= threshold
        || (key.length <= 8 && [...key].filter((ch) => ctxClause.includes(ch)).length / key.length >= 0.75)
      ))
    })
  }
  const matchesPrevious = (key) => previousClauses.some((prev) => (
    prev.includes(key) || key.includes(prev) || sourceClauseSimilarity(key, prev) >= 0.62
  ))
  const occurrence = new Map()
  for (const other of allShots) {
    for (const clause of sourceClausesOf(other?.description)) {
      const key = normalize(clause)
      if (key.length >= 8) occurrence.set(key, (occurrence.get(key) || 0) + 1)
    }
  }
  const assetCorpusNorm = normalize(assetCorpus)
  const baselineNorm = normalize(baselineLighting)
  const hasSegmentBaseline = Boolean(baselineNorm) || structuredLighting
  const prune = (text, {
    allowFirstLighting = false,
    dedupe = false,
    previous = '',
    dropOffscreen = false,
    dropLighting = false,
    stripMotionAgainstAction = false,
    compactState = false,
    compactDescription = false,
  } = {}) => {
    let keptLighting = false
    const kept = []
    const compacted = compactState
      ? compactStateSourceZh(text)
      : compactDescription
        ? compactDescriptionSourceZh(text)
        : compactSourceZh(text)
    for (const clause of sourceClausesOf(compacted)) {
      const key = normalize(clause)
      if (!key) continue
      if (dropOffscreen && /画面外|offscreen/i.test(clause)) continue
      if (previous && matchesPrevious(key)) continue
      if (dedupe && (occurrence.get(key) || 0) > 1 && index > 0) continue
      const actionProbe = clause.replace(/(踢脚线|门框|门扇|门板|背景|墙面|地板|乳胶漆|木纹|柜面|瓷砖|窗户|门口|尾巴|耳朵|内耳|脸|腮红|舌头|轮廓|四足着地|水平躯干|头前伸)/g, '')
      const hasAction = actionCue.test(actionProbe)
      const hasMotion = motionCue.test(actionProbe)
      const hasAnchor = /(@|站|坐|躺|蹲|趴|跪|朝向|面向|背对|正对|位于|画面|身旁|胸前|头顶|手里)/.test(clause)
      const hasState = stateCue.test(clause)
      const isStatic = staticCue.test(clause)
      const isLighting = SOURCE_LIGHTING_RE.test(clause)
      if (isLighting) {
        if (structuredLighting || dropLighting) continue
        const sameAsBaseline = baselineNorm && (
          key === baselineNorm || (index > 0 && sourceClauseSimilarity(key, baselineNorm) >= 0.55)
        )
        if (sameAsBaseline) continue
        // 首镜的公共光照已上移到段首；后镜若出现与基线不同的光位/光色，那是本镜变化，保留。
        if (allowFirstLighting && !keptLighting && !baselineNorm) {
          keptLighting = true
          kept.push(clause)
        } else if (index > 0 || hasAction || hasState) {
          kept.push(clause)
        }
        continue
      }
      const coveredByAssets = assetCorpusNorm && key.length >= 6 && assetCorpusNorm.includes(key)
      // description 只承担开场静态状态；action_note 已承接的动作过程不在这里预演。
      // 带站位/朝向锚的句子保留，避免把“站在门口/背对镜头”一并删掉。
      if (stripMotionAgainstAction && hasMotion && !hasAnchor) continue
      if ((isStatic || coveredByAssets) && !hasAction && !hasState) continue
      if (/^(落在|照在|投在|映在)/.test(clause) && /(门板|地板|墙面|柜面|地面)/.test(clause) && !hasAction) continue
      if (!hasAction && !hasState) continue
      kept.push(clause)
    }
    return kept.length ? `${kept.join('，')}。` : ''
  }
  // 本镜画面描述只保留进镜态/动作尚未说出的新事实；开场站位、朝向、持物
  // 若已由 world_state_in 或 action_note 承载，不在 description 里再说一遍。
  const descriptionNovel = novelSourceClauses(shot?.description, [
    shot?.world_state_in || shot?.worldStateIn || '',
    shot?.action_note || shot?.actionNote || '',
    previousRaw,
  ]).join('，')
  const description = prune(descriptionNovel, {
    allowFirstLighting: index === 0 && !hasSegmentBaseline,
    dedupe: true,
    previous: index > 0,
    stripMotionAgainstAction: Boolean(String(shot?.action_note || shot?.actionNote || '').trim()),
    compactDescription: hasSegmentBaseline,
  })
  const worldInRaw = String(shot?.world_state_in || shot?.worldStateIn || '')
    .split(/[；;]/)
    .filter((entry) => !/画面外|offscreen/i.test(entry))
    .join('；')
  const worldIn = prune(worldInRaw, {
    previous: index > 0,
    dropOffscreen: true,
    dropLighting: hasSegmentBaseline,
    compactState: true,
  })
  let worldOut = prune(shot?.world_state_out || shot?.worldStateOut, {
    dropLighting: hasSegmentBaseline,
    compactState: true,
  })
  const finalRaw = shot?.final_frame || shot?.finalFrame || ''
  const finalPruned = prune(finalRaw, {
    dropLighting: hasSegmentBaseline,
    compactState: true,
  }) || String(finalRaw || '').trim()
  // 末帧若每个分句都已被本镜描述/动作说出，就不再单独翻译和重复注入；
  // 只有「动作结果里没有的新事实」才保留为独立末帧锚。相似度按分句字符 bigram，
  // 不依赖角色、道具或剧本词表。
  const novelFinalClauses = novelSourceClauses(finalPruned, [
    shot?.description || '',
    shot?.action_note || shot?.actionNote || '',
  ])
  const finalFrame = novelFinalClauses.length
    ? `${novelFinalClauses.join('，')}${/[。.!?！？]$/.test(finalPruned) ? finalPruned.slice(-1) : '。'}`
    : ''
  if (!finalFrame) worldOut = ''
  // 角色名零丢失兜底（2026-12-22 seg-556 实证）：当 world_state_in 是 description 去 @ 的散文副本时，
  // description 被去重清空、worldIn 又被动词白名单删掉「挽住/粉裙」分句，会把某可见角色从全部送翻中文源里
  // 删到连名字都不剩，而 retention 仍声明其在场 → 模型在背景补出参考立绘风的错位人形。
  // 仅对「原本有名字、预剪枝后三源全丢名字」的角色，从其原 description 抽出含该角色的完整原句补回 description
  // 通道（走 descActionMax 预算，保留服装颜色与完整位置；不挤占 world_state 小预算，不影响其余正常镜）。
  const visibleNamesForRestore = (resolveCharacterVisibility(shot).visibleNames || []).filter(Boolean)
  const stripAt = (v) => String(v || '').replace(/@/g, '').replace(/\s+/g, '')
  const beforeSource = stripAt(`${shot.description || ''} ${worldInRaw} ${shot.action_note || shot.actionNote || ''}`)
  const afterSource = stripAt(`${description} ${worldIn} ${shot.action_note || shot.actionNote || ''}`)
  const restoreSentences = []
  for (const name of visibleNamesForRestore) {
    if (!beforeSource.includes(name) || afterSource.includes(name)) continue
    const origDescSents = String(shot.description || '').split(/(?<=[。！？])/).map((s) => s.trim()).filter(Boolean)
    const origWsiSents = String(shot.world_state_in || shot.worldStateIn || '').split(/(?<=[。！？])|(?<=[；;])/).map((s) => s.trim()).filter(Boolean)
    const hit = [...origDescSents, ...origWsiSents].filter((s) => stripAt(s).includes(name) && !SOURCE_LIGHTING_RE.test(s))
    for (const s of hit) {
      if (!restoreSentences.some((r) => stripAt(r) === stripAt(s))) restoreSentences.push(s)
    }
  }
  const restoredDesc = restoreSentences.length
    ? `${description ? `${description} ` : ''}${restoreSentences.join(' ')}`.trim()
    : description
  return {
    ...shot,
    description: restoredDesc,
    world_state_in: worldIn,
    worldStateIn: worldIn,
    world_state_out: worldOut,
    worldStateOut: worldOut,
    final_frame: finalFrame,
    finalFrame,
  }
}

export function prepareSegmentShotSources(shots = [], options = {}) {
  const list = Array.isArray(shots) ? shots.filter(Boolean) : []
  const baselineLighting = list.length > 1 && !options.structuredLighting
    ? pickSegmentLightingBaseline(list)
    : ''
  return {
    baselineZh: baselineLighting,
    shots: list.map((shot, index) => prepareSegmentShotSource(shot, index, list, {
      ...options,
      baselineLighting,
    })),
  }
}

export async function buildSegmentVideoPromptV4(segment = {}, shots = [], ctx = {}) {
  ctx = { ...ctx, segmentCharacterAppearances: ctx.segmentCharacterAppearances || segmentCharacterAppearancesOf(shots, ctx.charRowsAll) }
  const list = (Array.isArray(shots) ? shots : []).filter(Boolean)
  if (!list.length) throw new Error('段编译：段内没有镜头')
  const k = list.length
  const assetCorpus = [
    ...(ctx.sceneRows || []).map((row) => [row?.summary, row?.summary_en, row?.lighting_en, row?.air_medium].filter(Boolean).join(' ')),
    ...(ctx.charRowsAll || []).map((row) => row?.description || ''),
    ...(ctx.propRows || []).map((row) => row?.description || ''),
  ].join(' ')
  const structuredLighting = (ctx.refs || []).some((ref) => ref?.kind === 'scene' && clean(ref.lightingEn || ref.lighting_en || ''))
  const preparedSources = prepareSegmentShotSources(list, { assetCorpus, structuredLighting })
  const translationList = preparedSources.shots
  const baselineZh = preparedSources.baselineZh
  if (process.env.H3_BUDGET_DEBUG === '1' && !ctx.__skeletonPass) {
    console.log('[h3-source-debug]', JSON.stringify({
      baselineZh,
      descriptions: translationList.map((shot) => shot.description),
    }))
  }
  // 段首公共环境/光照只保护「翻译缺失」这一真实内容风险，不按词数拒收或分配逐镜额度。
  let baselineEn = ''
  if (!ctx.__skeletonPass && baselineZh) {
    const baselineTranslator = typeof ctx.environmentBaselineTranslator === 'function'
      ? ctx.environmentBaselineTranslator
      : translateEnvironmentBaseline
    baselineEn = clean(await baselineTranslator(baselineZh, { shot: list[0] }))
    if (!baselineEn) {
      throw Object.assign(new Error('段首公共环境/光照翻译为空，已阻断出片以避免公共事实丢失'), {
        status: 422,
        code: 'TRANSLATION_ENVIRONMENT_BASELINE_MISSING',
        ruleId: ruleIdForCode('TRANSLATION_ENVIRONMENT_BASELINE_MISSING'),
      })
    }
  }
  // 段级底噪中文与镜头流程行预判（取材口径见上方三个函数）；两个内部标记随 ctx 传进逐镜函数。
  const segmentBedZh = String(segment.overall_soundscape || segment.overallSoundscape || '').trim()
  ctx = {
    ...ctx,
    __segmentSoundscapeZh: segmentBedZh,
    // 段级底噪英文就绪才摘逐镜底噪（2026-12-18）：摘除后段级声景行是底噪进稿的唯一通道，
    // 段级翻译失败时再摘会让整段底噪从稿子里消失。失败时逐镜恢复携带底噪（旧行为：重复但不丢）。
    __segmentBedEnReady: Boolean(String(segment.overall_soundscape_en || segment.overallSoundscapeEn || '').trim()),
    __shotFlowPlanned: k > 1 && list.filter((s) => shotSynopsisSourceZh(s)).length >= 2,
  }
  // 护栏段级化收集器（2026-11-23）：仅多切段（k>1）创建；逐镜函数见 L「护栏段级化」注释。
  // 预算/裁剪遍会重复组装同一镜，静态镜按镜序登记，不能把渲染次数当成镜数。
  const segGuards = k > 1
    ? { tod: new Map(), air: new Map(), lighting: new Map(), sceneAuthority: new Set(), anatomy: new Set(), envScope: new Set(), noSpeech: 0, carriedState: false }
    : null
  if (segGuards) ctx = { ...ctx, __segGuards: segGuards }
  const segStart = Number(list[0].start_time) || 0
  // 段时长（声明口径 = 实际生成口径，2026-10-13 治本）：与 compileSegmentCard.normalizedDuration
  // 同款 clamp 到 H3 生成边界（config.video.shotDuration*）。段原始时长可能低于下限 4s
  // （MOVE 迁移按镜建段的 2-3s 单镜段实锤），实际提交会 clamp 到 4——prompt 若仍声明原始
  // 3s，就出现「声明时长 ≠ 生成时长」错位（summary "3-second" vs 请求 4s，段 124 实锤）。
  const segDur = Math.min(
    config.video?.shotDurationMax ?? 15,
    Math.max(config.video?.shotDurationMin ?? 4, Math.ceil(Math.round(Number(segment.duration) * 1000) / 1000 || Math.round(list.reduce((a, s) => a + (Number(s.duration) || 0), 0) * 1000) / 1000))
  )
  // 亚秒切点：切点时长保留毫秒（不再 Math.round 归整）；切点表按官方 MM:SS.mmm 输出真实毫秒位。
  const round3 = (n) => Math.round(Number(n) * 1000) / 1000
  const shotDur = (s) => Math.max(0.1, round3(Number(s.duration) || 0))
  const mmssMmm = (sec) => {
    const totalMs = Math.round(sec * 1000)
    const m = Math.floor(totalMs / 60000)
    const s = Math.floor((totalMs % 60000) / 1000)
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(totalMs % 1000).padStart(3, '0')}`
  }
  // 切点表：镜 2..k 的起点（段内相对秒，官方 MM:SS.mmm 格式）
  let acc = 0
  const cutTimes = []
  for (let i = 0; i < k; i++) {
    if (i > 0) cutTimes.push(mmssMmm(acc))
    acc = round3(acc + shotDur(list[i]))
  }
  // 全段台词并集（Director guidance 变体 + 画外说话人判定用）
  const allLines = list.flatMap((s) => {
    const d = parseDialogue(s.dialogue)
    return d ? (Array.isArray(d) ? d : [d]) : []
  }).filter((d) => clean(d?.text || d?.line || d?.content))
  // 说话人 ID 跨镜统一编排（S1..Sn 按全段发声顺序），经 ctx.speakerIds 注入单镜逻辑
  const speakerIds = ctx.speakerIds instanceof Map ? ctx.speakerIds : (() => {
    const m = new Map()
    for (const d of allLines) {
      const who = clean(d?.character || d?.speaker || d?.name)
      if (who && !m.has(who)) m.set(who, 'S' + (m.size + 1))
    }
    return m
  })()
  const headerCtx = {
    ...ctx,
    speakerIds,
    __paragraph: null,
    __segmentHeader: { shotCount: k, segmentDuration: segDur, cutTimes, hasDialogue: allLines.length > 0, allLines },
    // 首镜译文出口：段尾声音回落首镜译文时使用（见下方 tailTranslated）。
    __onTranslated: (t) => { shot0Translated = t },
  }
  let shot0Translated = null
  const translationFieldsOf = (item) => ({
    description: item.description,
    world_state_in: item.world_state_in,
    worldStateIn: item.world_state_in,
    world_state_out: item.world_state_out,
    worldStateOut: item.world_state_out,
    final_frame: item.final_frame,
    finalFrame: item.final_frame,
  })
  const header = await buildShotVideoPromptV4(list[0], {
    ...headerCtx,
    __translationFields: translationFieldsOf(translationList[0]),
  })
  // 各镜段落（段内相对时间；[Shot 1]→[Shot k] 在段落模式内替换）。
  // 官方对齐（2026-10-14）：首镜 [Shot 1] 不带时间戳；后镜段首一律以官方句式
  // 「[Shot N] At MM:SS.mmm, the camera cuts to …」开场——切点时间严格递增、落在总时长内
  //（官方 ref-en §5.1 / base-en §4.2）。原自研段级守卫句（"Hard cuts occur only at the
  // stated cut times…"）删除：官方格式本身即切点声明，成片切点精度由切点校验门继续兜底。
  // 段落可能以段级块开场（打斗块；style/保真块对 index≥2 已去重）——按标签「首次出现」注入，
  // 不依赖行首：找 `[Shot N] ` 的首个匹配（`[Shot N]'s` 之类无空格引用不会误命中）。
  const openWithOfficialCut = (text, shotNo, cutTime) => {
    const label = `[Shot ${shotNo}]`
    const at = text.indexOf(`${label} `)
    if (at < 0) {
      console.warn(`[compileSegment] 官方切点句式未注入：段落未含 ${label} 标签`)
      return text
    }
    const head = text.slice(0, at + label.length)
    const rest = text.slice(at + label.length + 1)
    const m = rest.match(/^(A|An) /)
    const body = m ? `${m[1].toLowerCase()} ${rest.slice(m[0].length)}` : `a new shot. ${rest}`
    return `${head} At ${cutTime}, the camera cuts to ${body}`
  }
  // ── 段级站位镜句化（2026-10-18 方案 B）────────────────────────────────
  // compileSegmentCard 编译期内存转写后写入 segment.blocking_plan_en（内存值恒新鲜）：
  // 逐角色英文站位句按 shot.characters 织入对应 [Shot N] 段落——正文全英文（H3 官方
  // "Write all six rewrite sections in English"）+ Skill h3-adapter「站位转写成
  // 画面语言句并入对应 [Shot N]」的官方映射，`blocking_plan:` 非官方段头一并消失。
  // 转写失败时该字段为空（blockingEnFailed=true）——不织入，也不回落中文尾段
  //（2026-11-18 拍板：中文正文不进 H3 英文提交稿，宁缺勿中），下次编译自动重试。
  const blockingPlan = clean(segment.blocking_plan || segment.blockingPlan || '')
  // 传译名表：给「英文名前缀」的转写值一次反查中文名的机会（解析按中文名与
  // shot.characters 对号织入 [Shot N]，英文名前缀会整条失配）。
  const blockingWeave = parseBlockingPlanEn(segment.blocking_plan_en, nameMapOfRefs(ctx.refs))
  const blockingEnFailed = segment.blockingEnFailed === true
  let needsBlockingFallback = false
  // 织入句渲染：句内首个英文名出现替换为 <Subject N>（与 subject_lines 同一 refs 序，
  // 替换失败/无英文名时保留原句——英文名指称官方同样可读，不硬造标签）
  const renderBlockingLine = (entry) => {
    const ri = (ctx.refs || []).findIndex((r) => r && String(r.label || '').trim() === entry.name)
    if (ri < 0) return entry.body
    const enName = String(ctx.refs[ri].labelEn || '').trim()
    if (!enName) return entry.body
    const at = entry.body.toLowerCase().indexOf(enName.toLowerCase())
    if (at < 0) return entry.body
    return entry.body.slice(0, at) + `<Subject ${ri + 1}>` + entry.body.slice(at + enName.length)
  }
  const shotCharNames = (s) => resolveCharacterVisibility(s).visibleNames
  // ── 镜级表演行：已退出投喂（2026-12-21）──────────────────────────────
  // 中文 goal（目标/障碍/战术/反应）保留为分镜层的导演动机数据：UI 可见、契约校验照常
  // （missingPerformanceLine / performanceLineNoReaction 两个分镜层告警不变），但**不再翻译、
  // 不再织入出片稿**。依据：意图句进正文是词根污染（"意图不是画面"——模型按词找视觉元素，
  // 丢掉"意图"去渲染词根），且 goal_en 的词数预算（16 词）装不下四段，编译期长期判失败重试。
  // 画面层表演由 description / actionNote 承担；需要时从 git 历史取回本函数。
  // 段落第一句的结束位置（小数点保护：00:04.000 / 3.5 里的 "." 不是句末，见下方 isDecimalPoint
  // 同源经验——旧实现见点就断，实测把 "At 3.5s" 腰斩成 "At 3."，整拍静默消失）。
  // 只从明确镜标签之后查找，不能把导言的第一个句号当成本镜句末。
  const firstSentenceEnd = (text, start) => {
    for (let k = start; k < text.length; k++) {
      if (text[k] !== '.') continue
      if (/\d/.test(text[k - 1] || '') && /\d/.test(text[k + 1] || '')) continue
      const next = text[k + 1]
      if (next === undefined || next === ' ' || next === '\n') return k + 1
    }
    return -1
  }
  // 打斗段路径（2026-10-14）：逐镜 combatNote/isCombat 由调用方（compileSegmentCard 经
  // resolveSegmentCombat）注入 ctx.combat——打斗块只进所属镜的段落；无 map 时全 false。
  const combatByShotId = ctx.combat instanceof Map ? ctx.combat : null
  // 第二件（状态移段首）：多镜段把首镜完整开场状态上提到段首护栏块，镜内只留指向锚点的声明。
  const hoistOpeningState = Boolean(config.video?.h3HoistOpeningState) && k > 1
  let hoistedOpeningState = ''
  const paragraphs = []
  const synopses = []
  const shotSoundscapes = new Map()
  let previousEndEn = ''
  const flowTaggableSubjects = taggableSubjectsOf(ctx.refs || [], {
    cjk: !!ctx.allowCjk,
    isSupplementary: (r) => r.kind === 'scene' && r.slotRole === 'scene-grid',
  })
  let clipOffset = 0
  for (let i = 0; i < k; i++) {
    const s = list[i]
    const cb = combatByShotId ? combatByShotId.get(s.id) : null
    const openingState = { available: false }
    let shotTranslated = null
    const para = await buildShotVideoPromptV4(s, {
      ...ctx,
      __translationFields: translationFieldsOf(translationList[i]),
      speakerIds,
      __segmentHeader: null,
      __onOpeningState: (value) => { openingState.available = Boolean(value) },
      __hoistOpeningState: hoistOpeningState && i === 0,
      __onHoistedState: (t) => { hoistedOpeningState = String(t || '').trim() },
      __onTranslated: (t) => { shotTranslated = t },
      isCombat: cb ? cb.isCombat : false,
      combatNote: cb ? cb.note : '',
      // cutTime：本镜在段内的切点（官方 MM:SS.mmm）。后镜段落里的「开场帧」硬约束必须按
      // 这个时刻声明——写死 0.00s 会让同一提示词里 [Shot 1] 与 [Shot k] 都被要求
      // 「0.00s 必须是这样」，而两者的状态互不相同（前者是承接前段的开场态、后者是切点态），
      // 模型只能二选一或把两套拍点揉平（2026-10-14 实测：段143 的「拽手」拍点被拉平到镜末）。
      // shotCount：段末定格句的判定依据（末镜 = index === shotCount）。此前只有
      // __segmentHeader 带 shotCount，逐镜段落拿不到，段末镜无从判定。
      __paragraph: { index: i + 1, shotCount: k, segmentStart: segStart, segmentDuration: segDur, clipOffsetSec: round3(clipOffset), shotEnd: Number(s.end_time) || (segStart + acc), cutTime: i > 0 ? cutTimes[i - 1] : '' },
      __previousShot: i > 0 ? list[i - 1] : null,
      __previousEndEn: previousEndEn,
    })
    previousEndEn = String(shotTranslated?.final_frame_en || shotTranslated?.world_state_end_en || '').trim()
    let paraOut = i > 0 ? openWithOfficialCut(para, i + 1, cutTimes[i - 1]) : para
    // 段落模式只返回画面正文；每镜译出的音效/非台词人声须另收集，不能只取首镜声景。
    // 回填底噪不进逐镜行（2026-12-18）：翻译源已摘掉底噪（见 buildShotVideoPromptV4 内
    // dropShotBed），这里的降级判据同样只看本镜音效/人声——否则「只有底噪、没有音效」的镜
    // 会被误报 soundscape-lost。
    if (k > 1) {
      const soundShot = ctx.__segmentBedEnReady === true && shotSoundscapeIsSegmentBed(s, segmentBedZh)
        ? { ...s, overall_soundscape: '', overallSoundscape: '' }
        : s
      const sound = await buildSoundscapeMusicTail(soundShot, shotTranslated || {}, {
        cjk: !!ctx.allowCjk, canonicalPass: true, onDegrade: ctx.onDegrade,
      })
      if (sound.soundscapeEn) {
        if (!shotSoundscapes.has(sound.soundscapeEn)) shotSoundscapes.set(sound.soundscapeEn, [])
        shotSoundscapes.get(sound.soundscapeEn).push(`[Shot ${i + 1}]`)
      }
    }
    if (i === 0) {
      needsBlockingFallback = !openingState.available
      ctx.__onBlockingFallback?.(needsBlockingFallback)
    }
    // 只读实际渲染出的入口状态是否可用，不从原文关键词或角色动作猜测。
    const blockingBlock = (() => {
      if (ctx.__skeletonPass) return ''
      if (i !== 0 || openingState.available || !blockingWeave.length) return ''
      const lines = blockingWeave
        .filter((e) => shotCharNames(s).includes(e.name))
        .map((e) => {
          // 转写句的句末标点不保证（LLM 常漏末点）：补上，避免两句粘连成一句
          const line = renderBlockingLine(e)
          return /[.!?]$/.test(line) ? line : `${line}.`
        })
      if (!lines.length) return ''
      return `${BLOCKING_OPENING_SCOPE_PREFIX} ${lines.join(' ')}`
    })()
    // ── 表演层门禁（2026-10-19）────────────────────────────────────────
    // 告警可达性三要件：① shotNumber 非空（push 层兜底，空号告警查不到镜）② 前端有展示位
    // ③ source 不在 alerts.js 的 INTERNAL_ALERT_SOURCES 黑名单内（新码默认落库可见）。
    const shotNo = String(s.shot_number ?? s.shotNumber ?? '').trim()
    if (shotNo) {
      const goalZh = String(s.goal || '').trim()
      const charN = shotCharNames(s).length
      if (charN >= 2 && !goalZh) {
        recordAlert({
          shotId: s.id ?? null,
          shotNumber: shotNo,
          source: 'missingPerformanceLine',
          level: 'warn',
          message: `镜 ${shotNo} 有 ${charN} 个角色在场，但没写表演行（目标/障碍/战术/反应）。缺表演行时人物交互会退化成物体交互——实测「推人」被演成「拉被角」，画面是摆拍不是演。`,
          detail: JSON.stringify({ charCount: charN }).slice(0, 500),
        })
      // 「反应」段判定：判据见模块 hasPerformanceReactionSegment（2026-11-01 修订：
      // 中文/英文两种标签写法同判，英文标签此前全量误报）。
      } else if (goalZh && !hasPerformanceReactionSegment(goalZh)) {
        recordAlert({
          shotId: s.id ?? null,
          shotNumber: shotNo,
          source: 'performanceLineNoReaction',
          level: 'warn',
          message: `镜 ${shotNo} 的表演行缺「反应」段。无台词的段落，动作的全部价值就在对方的反应里（推了没醒，所以只蜷得更圆）——缺反应段等于动作没有戏剧价值。`,
          detail: JSON.stringify({ goal: goalZh }).slice(0, 500),
        })
      }
      // 英文表演行缺失告警已随意图行退出投喂一并移除（2026-12-21）：goal 不再翻译、不再织入，
      // 「goal_en 为空」不再是缺陷，保留只会恒真刷 warn。分镜层的中文表演行告警
      // （missingPerformanceLine / performanceLineNoReaction）不变。
      // 情绪基调英文缺失告警（2026-11-18 建，2026-11-22 改判据）：词表 miss 且译文无
      // emotion_tone_en 时情绪句静默丢失（不在出片完成硬口径内）。发 warn，不进硬闸。
      if (String(s.emotion_tone || '').trim() && !String(shotTranslated?.emotion_tone_en || '').trim()) {
        recordAlert({
          shotId: s.id ?? null,
          shotNumber: shotNo,
          source: 'emotionToneEnMissing', level: 'warn',
          message: `镜 ${shotNo} 的情绪基调没有英文版（翻译未产出 emotion_tone_en），若词表也无该基调则情绪句不注入，模型只能靠参考图猜情绪表达。请重出本镜重试`,
        })
      }
    }
    // 局部表演目标已退出投喂（见上方「镜级表演行」说明）：此处不再生成 goalEnLine。
    // 构图优先项：无论固定还是移动，分镜的 composition 都是导演明确写下的
    // 「优先看清什么、谁不能遮谁」。它和机位/景别一样属于镜头语言，必须落稿；
    // 译成一句放在机位句之后、表演行之前。翻译失败由翻译器硬失败，不再静默省掉。
    // 构图优先项已并入正文（2026-12-21 治本）：不再单独生成 Framing 行。两个理由——
    // ① 结构：老李六段式的镜行只有两块（头=景别机位运镜 / 正文=人和物可见状态），没有独立构图行，
    //    而 Framing 行是元描述词（framing 属 H13 硬词根，会被画成框或线）。
    // ② 重复：实测与正文说同一件事（镜 2-3 的「Puppy mouth 与纸卷同框」vs 正文「mouth closing
    //    on 纸卷 at Bu Bu's chest」；镜 2-5 的「arms paused mid-air」vs 正文「hands stop mid-air」）。
    // composition 改为编译期注入翻译器，由规则 14 融入 description_en / action_note_en，同一事实只写一次。
    const inserts = [blockingBlock].filter(Boolean).join(' ')
    if (inserts) {
      const label = `[Shot ${i + 1}] `
      const at = paraOut.indexOf(label)
      if (at < 0) throw new Error(`段编译：镜 ${s.shot_number || i + 1} 正文缺少 ${label.trim()} 标签，不能织入局部指令`)
      const bodyStart = at + label.length
      // 织入点（2026-11-23 三改）：跳过段落开头的机位句，把表演行/站位句插在机位句之后、
      // 画面描述之前。机位是构图权威，必须在意图行之前被读到（IR 版顺序：机位→…→动作→
      // 台词；改前 Acting 行约 120-200 字符垫在机位前，机位被压到段落 8-12% 处）。
      let cut = firstSentenceEnd(paraOut, bodyStart)
      if (cut <= bodyStart) throw new Error(`段编译：镜 ${s.shot_number || i + 1} 缺少完整开场句，不能织入局部指令`)
      while (cut > 0) {
        const rest = paraOut.slice(cut).replace(/^\s+/, '')
        if (!/^[Tt]he camera\b/.test(rest)) break
        const next = firstSentenceEnd(paraOut, cut + 1)
        if (next <= cut) break
        cut = next
      }
      paraOut = `${paraOut.slice(0, cut)} ${inserts}${paraOut.slice(cut)}`
    }
    // summary 逐镜梗概素材（2026-11-23）：段级拼成 Shot flow 行。旧 summary 只有一句资产索引，
    // 模型拿不到「这一段在演什么」。
    // 取材改动作（2026-12-18）：原取每镜 description_en 首句，而画面描述是开场静态构图——
    // 实测段539 五条全是站姿、前两条开头逐字相同、无一写到动作，等于把 [Shot N] 正文首句
    // 再抄一遍。改取 action_note_en 首个分句（第一个句号/分号前，即主动作）；无动作译文时
    // 退回画面描述首句（旧取材）。首分句完整保留、不按词数或字符数截断（2026-12-24 方案一）；
    // 标签归一与 summary 流句同口径：summary 只使用 subject_definitions 已定义的 <Subject N>。
    // 与正文同口径先过 clean（去 @ 提及符、压空白）：动作原文的「@主体」标记会被译文带成
    // 「@Bu Bu」，打标签后残留「@<Subject N>」（实测段539 五条全带，正文路径为 0 处）。
    const actionEnForSynopsis = clean(shotTranslated?.action_note_en || '')
    const descEnForSynopsis = clean(shotTranslated?.description_en || '')
    const synopsisLead = actionEnForSynopsis
      ? String(actionEnForSynopsis.match(/^.*?[.!?;](?=\s|$)/)?.[0] || '').replace(/;$/, '.')
      : (descEnForSynopsis.split(/(?<=[.!?])\s+/)[0] || '')
    if (synopsisLead) {
      const tagged = /<Subject \d+>/.test(synopsisLead) ? synopsisLead : tagSubjectFirstMentions(synopsisLead, flowTaggableSubjects)
      if (tagged) synopses.push(`[Shot ${i + 1}] ${tagged}`)
    }
    // 末镜定格句（Skill H27 / gates P0-18）：段缝靠末 1 秒定格截尾帧，缺了跨段会跳；只用正向措辞。
    if (i === k - 1) {
      const tail = paraOut.replace(/\s+$/, '')
      paraOut = `${tail}${/[.!?]$/.test(tail) ? '' : '.'} The movement stops and the picture holds still for the last second.`
    }
    // 镜行词数仅作内部观测（source 在 alerts.js INTERNAL_ALERT_SOURCES 内，只打控制台日志，不告警用户、不裁剪）。
    {
      const countWords = (s) => (String(s || '').match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9-]+)*/g) || []).length
      const totalWords = countWords(paraOut)
      if (totalWords > 100) {
        recordAlert({
          episodeId: s.episode_id ?? null, shotId: s.id ?? null, shotNumber: s.shot_number || '',
          source: 'shotLineOverBudget', level: 'warn',
          message: `镜 ${s.shot_number || i + 1} 的镜行 ${totalWords} 词，超过 100 词（Skill H23：超 100 词指令会被丢弃，先丢机位）。建议拆镜或把次要动作让给相邻切点；开场状态句占比较高的段可等「状态移段首」改造后自然下降`,
        })
      }
    }
    paragraphs.push(paraOut)
    clipOffset = round3(clipOffset + shotDur(s))
  }
  // 单切段保留单镜禁令（与旧单镜行为一致）；多切段切点声明已由后镜段首官方句式承担。
  const singleTakeBlock = k > 1 ? null : H3_SINGLE_TAKE_BLOCK
  // 声景/配乐：段级字段优先（normalize 已回填各镜，此处再按段对象显式覆盖一次）
  const tailShot = {
    ...list[0],
    overall_soundscape: segment.overall_soundscape || segment.overallSoundscape || (k === 1 ? list[0].overall_soundscape : ''),
    ...(k > 1 ? { sound_effects: '', human_voice: '' } : {}),
    non_diegetic_music: segment.non_diegetic_music != null ? segment.non_diegetic_music : (segment.nonDiegeticMusic != null ? segment.nonDiegeticMusic : list[0].non_diegetic_music),
  }
  // 段级声音英文：compileSegmentCard 编译期内存翻译后写入 segment.overall_soundscape_en /
  // non_diegetic_music_en（权威源，段头改声音后英文随下次编译重翻）；段级翻译失败/缺源时
  // 单镜回落首镜译文；多镜的各镜声音按镜号声明，首镜动作声不能升级为全段声音。
  const segSoundscapeEn = segment.overall_soundscape_en || segment.overallSoundscapeEn || ''
  const segMusicEn = segment.non_diegetic_music_en != null
    ? segment.non_diegetic_music_en
    : segment.nonDiegeticMusicEn
  const tailTranslated = {
    soundscape_en: segSoundscapeEn || (k === 1 ? shot0Translated?.soundscape_en : '') || '',
    music_en: segMusicEn != null ? segMusicEn : (shot0Translated?.music_en ?? ''),
  }
  // 段级声景/配乐的中文名替换与镜路径（buildShotVideoPromptV4 的 translated.* 后处理）同口径：
  // 译文残留的中文资产名会被 buildSoundscapeMusicTail 的 stripResidualCjk
  // 剥成残句（2026-10-13 段 124 实锤："as 布布 shifts and rises" → "as shifts and rises"）。
  const tailNamesToEn = makeAssetNameTranslator(ctx.refs || [], ctx.extraNameMap)
  tailTranslated.soundscape_en = tailNamesToEn(tailTranslated.soundscape_en)
  tailTranslated.music_en = tailNamesToEn(tailTranslated.music_en)
  // 声景不做词数剪句与按词丢弃：段级底噪与各镜独立音效全部写入（用户拍板 2026-12-24）。
  const tail = await buildSoundscapeMusicTail(tailShot, tailTranslated, { cjk: !!ctx.allowCjk, canonicalPass: true, onDegrade: ctx.onDegrade })
  const soundscapeLines = []
  if (tail.soundscapeEn) soundscapeLines.push(tail.soundscapeEn)
  for (const [sound, scope] of shotSoundscapes) {
    if (sound === tail.soundscapeEn) continue
    soundscapeLines.push(`For ${scope.join(', ')}: ${sound}`)
  }
  const segmentSoundscape = soundscapeLines.join('\n')
  // 站位英文织入在镜循环内完成（2026-10-18 方案 B）：转写失败（blockingEnFailed）时
  // **不回落中文尾段**（2026-11-18 用户拍板）：中文正文进 H3 英文提交稿违反出片英文
  // 纪律且执行率打折——宁缺勿中，改发显式告警，下次编译自动重试转写。
  if (blockingEnFailed && needsBlockingFallback) {
    const tailShot0 = list[0] || {}
    recordAlert({
      episodeId: tailShot0?.episode_id ?? null,
      shotId: tailShot0?.id ?? null,
      shotNumber: String(tailShot0?.shot_number ?? ''),
      source: 'blockingPlanEnMissing', level: 'warn',
      message: `本段首镜没有可用开场状态，段初站位的英文转写也失败了，首镜缺少入口调度约束。中文调度卡不会直接注入英文稿；下次出片会自动重试转写`,
    })
  }
  // 空 = 未声明（老数据）或站位声明无位置信息（「单角色，无轴线」类），不出段落。

  // ── 段级护栏块（2026-11-23 句法收敛）：多切段一次声明，替代逐镜复述 ──
  // 场景护栏渲染（2026-11-23 通用修正）：单场景 = 与旧版逐字相同；多场景 = 每条声明带
  // 场景主体号与该场景的镜次范围，不再出现两套「全段恒定」互相矛盾的表述。
  const renderSceneGuards = (slot, single, scoped) => {
    const entries = [...slot.entries()]
    if (!entries.length) return []
    if (entries.length === 1) return [single(entries[0][1].value)]
    return entries.map(([key, entry]) => scoped(key, entry.scope, entry.value))
  }
  const segGuardBlock = segGuards ? [
    baselineEn
      ? `Environment: ${/[.!?]$/.test(baselineEn) ? baselineEn : `${baselineEn}.`}`
      : '',
    ...renderSceneGuards(segGuards.tod,
      (v) => `Time: ${v}.`,
      (key, scope, v) => `For ${key} (${scope}), time: ${v}.`),
    ...renderSceneGuards(segGuards.air,
      (v) => `Air: ${String(v).replace(/\s*,?\s*no medium\b/gi, '').trim()}.`,
      (key, scope, v) => `For ${key} (${scope}), air: ${String(v).replace(/\s*,?\s*no medium\b/gi, '').trim()}.`),
    ...renderSceneGuards(segGuards.lighting,
      (v) => `Light: ${v}.`,
      (key, scope, v) => `Light for ${key} (${scope}): ${v}.`),
    ...[...segGuards.sceneAuthority],
    // 环境可见范围（第 7 条护栏，2026-11-23 二改段级化）：只对登记的镜次声明，
    // 全景/大全景档本就不注入，段级声明不能覆盖到它们。
    (() => {
      const scope = [...segGuards.envScope]
      if (!scope.length) return ''
      if (scope.length === k) return 'Environment: only what the action and the camera require.'
      const shotList = scope.map((label) => String(label).match(/\d+/)?.[0]).filter(Boolean).join(', ')
      return `Shots ${shotList}: minimal environment.`
    })(),
    (() => {
      if (!segGuards.anatomy.size) return ''
      // 各镜在场主体并集（<Subject N> 标签去重排序），段级一次声明
      const tags = new Set()
      for (const labels of segGuards.anatomy) for (const m of labels.matchAll(/<Subject \d+>/g)) tags.add(m[0])
      const union = [...tags].sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]))
      return `Lock ${union.join(', ')} anatomy.`
    })(),
    // 开关一致性（2026-11-23 复核修正）：单镜路径受 config.video.h3NoSpeechClause 控制，
    // 段级块此前无条件注入，等于把开关在多切段旁路掉。两处必须同一判据。
    segGuards.noSpeech > 0 && config.video?.h3NoSpeechClause !== false
      ? 'Silent mouths closed.'
      : '',
    // 切点承接口径（2026-12-19 段级化）：旧写法在每个「Physical state context at 切点」句后复述同一条
    // 解释（5 镜段逐字重复 4 次）。规则对整段成立，段首声明一次；逐镜只留承接事实本身。
    // 无 __segGuards 的单镜路径保留原句（见 buildShotVideoPromptV4）。
    // 2026-12-21 措辞：原句写作 "framing resets."——framing 是元描述词根（h3_lint H13 硬词根，
    // 与 composition/axis/frame 同类），视频模型会把它当画面元素画出一个框或一条线。语义
    // （切镜继承上一镜末态、机位重新起算）不变，改用 camera setup 表述。
    segGuards.carriedState
      ? 'Cuts inherit prior end state; each cut starts a fresh camera setup.'
      : '',
    // 第二件：段首镜的完整开场状态上提到此处（段首锚点，Skill 铁律15）；镜内只留指向锚点的声明。
    hoistedOpeningState
      ? `Opening state at 0.00s: ${/[.!?]$/.test(hoistedOpeningState) ? hoistedOpeningState : `${hoistedOpeningState}.`}`
      : '',
    // 段首「Acting order: goal / obstacle / tactic / reaction.」已随镜级意图行退出投喂一并移除
    // （2026-12-21）：镜内已无 Acting 行，保留这句等于向模型声明一个不存在的结构。
  ].filter(Boolean).join(' ') : ''

  // ── retention 状态声明（2026-11-23 状态双层指派）：confirmed 眼睛事实的段级声明 ──
  // ep48 实证：状态只在 detailed_description 单层出现时，一句歧义（"both eyes closed"）就能
  // 抵消同段的正确声明 → 成片布布闭眼；IR 版在 retention 层再声明一次 → 全程睁眼。
  // 数据驱动：读 confirmed 拍点事实（与 originStateConflict 同源、同时间窗口径），不写死剧本。
  // k>1 门控（2026-11-23 复核修正）：单镜段没有「段级」语义，旧版亦无此行。判据与 segGuards
  // 同一处（k>1），避免两处口径漂移导致单镜段又被悄悄改动。
  const stateRetentionLines = !segGuards ? '' : (() => {
    try {
      const episodeId = Number(segment.episode_id ?? list[0].episode_id ?? 0)
      if (!episodeId) return ''
      const charNames = (ctx.refs || []).filter((r) => r && r.kind === 'character').map((r) => String(r.label || '').trim()).filter(Boolean)
      if (!charNames.length) return ''
      const { beats } = loadEpisodeBeats(episodeId)
      if (!beats.length) return ''
      const perShot = effectiveEyeStatesPerShot({ beats, shots: list, knownCharacters: charNames })
      if (!perShot.size) return ''
      const byChar = new Map()
      list.forEach((s, index) => {
        for (const entry of (perShot.get(String(s.shot_number ?? '')) || [])) {
          if (!byChar.has(entry.character)) byChar.set(entry.character, { states: new Set(), indices: [] })
          const rec = byChar.get(entry.character)
          rec.states.add(entry.state)
          if (!rec.indices.includes(index)) rec.indices.push(index)
        }
      })
      const lines = []
      for (const [character, rec] of byChar) {
        if (rec.states.size !== 1) continue // 段内状态会变化的角色不做总声明（宁缺勿错）
        const idx = [...rec.indices].sort((a, b) => a - b)
        // 覆盖必须是「从第 m 镜起的连续后缀」，否则一句话无法准确表述 → 宁缺勿错（直接不声明）。
        if (!idx.every((v, i) => (i === 0 ? true : v === idx[i - 1] + 1))) continue
        const state = [...rec.states][0]
        const ri = (ctx.refs || []).findIndex((r) => r && String(r.label || '').trim() === character)
        const ref = ri >= 0 ? `<Subject ${ri + 1}>` : character
        // 覆盖区间（2026-11-23 复核修正）：effectiveEyeStatesPerShot 的口径是「本镜或更早最近
        // 一条」，角色在段首几镜可能根本没有 confirmed 事实（ep48 布布自 1-4 起才有）。此时写成
        // 「every shot / across the sequence」等于把局部事实升格为全段断言，会与段首末帧
        // （1-1「双眼闭合或视线向下」）直接对撞——旧版没有这句，本句是新增的对撞源。
        const from = idx[0]
        const full = from === 0 && idx.length === list.length
        const scope = full
          ? (state === 'closed' ? 'in every shot of this clip' : 'across the sequence')
          : `from [Shot ${from + 1}] onward`
        lines.push(state === 'closed'
          ? `${ref} keeps eyes closed ${scope}, as the script states.`
          : `${ref} stays awake with eyes open ${scope}, as the script states.`)
      }
      return lines.join(' ')
    } catch (err) {
      console.warn('[compileSegment] retention 状态声明构建失败（不阻断编译）:', err?.message || err)
      return ''
    }
  })()

  // ── summary 逐镜梗概行（2026-11-23）：旧 summary 只有一句资产索引，模型拿不到叙事纲 ──
  const synopsisLine = synopses.length >= 2 ? `Shot flow: ${synopses.join(' ')}` : ''
  // 梗概缺席告警（2026-11-23 二改）：素材来自每镜 description_en，翻译降级/失败时整行
  // 会静默消失（无梗概的 summary 退回「资产索引」，模型拿不到这一段在演什么）。
  // 旧实现在此条件下什么都不说——出片照常扣费，人看不到缺口。warn 级，不阻断。
  if (!synopsisLine && k > 1) {
    recordAlert({
      episodeId: Number(segment.episode_id ?? list[0]?.episode_id ?? 0) || null,
      shotId: list[0]?.id ?? null,
      shotNumber: String(list[0]?.shot_number ?? ''),
      source: 'shotFlowMissing', level: 'warn',
      message: `本段 ${k} 镜但只拿到 ${synopses.length} 镜可用译文，summary 的逐镜梗概（Shot flow）未生成——模型读不到「这一段在演什么」，段落连贯性只能靠逐镜描述自拼。请核查本段英文翻译后重新编译`,
      detail: JSON.stringify({ shotCount: k, synopsisCount: synopses.length }).slice(0, 500),
    })
  }

  // header 注入：梗概行进 summary 段尾（retention_analysis: 标签前），状态声明进 retention 段尾
  //（header 以 retention 内容结尾，detailed_description: 标签由本装配器拼接，段边界不受影响）
  // 按行定位插入（2026-11-23 二改）：旧实现用 replace('\nretention_analysis:')，一旦换行符
  // 变 CRLF 或正文提前出现同名串，就静默插不进去（梗概消失且无告警）——改为按行匹配后 splice。
  let headerOut = header
  if (synopsisLine) {
    const headerLines = headerOut.split('\n')
    const at = headerLines.findIndex((l) => l.trim() === 'retention_analysis:')
    if (at >= 0) {
      headerLines.splice(at, 0, synopsisLine)
      headerOut = headerLines.join('\n')
    } else {
      console.warn('[compileSegment] summary 段未找到 retention_analysis 标签，逐镜梗概改挂段末')
      headerOut += `\n${synopsisLine}`
    }
  }
  if (stateRetentionLines) headerOut += `\n${stateRetentionLines}`

  const segmentMusic = tail.musicEn || 'N/A'
  const finalSegmentPrompt = [
    headerOut,
    'detailed_description:',
    ...(singleTakeBlock ? [singleTakeBlock] : []),
    ...(segGuardBlock ? [segGuardBlock] : []),
    paragraphs.join('\n'),
    'overall_soundscape:',
    segmentSoundscape,
    'non_diegetic_music:',
    segmentMusic,
  ].join('\n')
  if (!ctx.__skeletonPass && !ctx.allowCjk) {
    if (process.env.H3_BUDGET_DEBUG === '1') {
      const report = analyzePromptBudget(finalSegmentPrompt)
      console.log('[h3-final-budget]', JSON.stringify({
        words: report.words,
        shotWords: report.shotWords,
        duplicates: report.duplicates.length,
      }))
    }
    if (process.env.H3_BUDGET_DUMP_PATH) {
      fs.writeFileSync(process.env.H3_BUDGET_DUMP_PATH, finalSegmentPrompt, 'utf8')
    }
    assertDirectorPrompt(finalSegmentPrompt, { segment, shots: list })
  }
  return finalSegmentPrompt
}


// action_note 里引号括起的台词若与本镜 dialogue 字段重复，翻译前从源文摘掉（2026-12-22）：
// 台词已由 dialogue 字段单独成 <d> 行进稿，action_note 再抄一遍会让译文保留中文引文，
// 撞「正文必须英文」硬门（ep52 20 镜中 7 镜如此，引文与本镜台词 100% 重复）。
// 只摘与本镜台词匹配的引文；不匹配的（画面可见文字等）一律保留，不做猜测。
function stripRedundantDialogueQuotes(text, dialogueRaw) {
  const src = String(text || '')
  if (!src || !/[「“]/.test(src)) return src
  let lines = []
  try {
    const parsed = typeof dialogueRaw === 'string' ? JSON.parse(dialogueRaw || '[]') : dialogueRaw
    const arr = Array.isArray(parsed) ? parsed : (parsed ? [parsed] : [])
    lines = arr.map((d) => String(d?.text || d?.line || d?.content || '')).filter(Boolean)
  } catch { return src }
  if (!lines.length) return src
  const norm = (s) => String(s || '').replace(/[\s。！？.,!?、]/g, '')
  const keys = lines.map(norm).filter(Boolean)
  if (!keys.length) return src
  return src.replace(/[「“]([^」”]{1,60})[」”]/g, (whole, inner) => {
    const key = norm(inner)
    if (!key) return whole
    return keys.some((line) => line.includes(key) || key.includes(line)) ? '' : whole
  })
}

// 参考图槽位编号（<Picture N> / <Subject N> 归属）单一事实源。
// 供 buildShotVideoPromptV4（装配措辞）与分镜工作台参考包预览（界面角标）共用，
// 保证界面标出的 P 号 / Subject 号与真实编译稿逐字一致。
// 规则：picNum 只统计 image 非空的参考；Subject 号 = refs 数组下标 + 1（由调用处 i + 1 给出），
// continuity/endframe 与有主场景母版的 scene-grid 补充图不单列 <Subject> 定义行。
export function computeRefSlotNumbers(refs = []) {
  const list = Array.isArray(refs) ? refs : []
  const pictureNums = new Map()
  let pictureCount = 0
  for (const r of list) {
    if (String(r?.image || '').trim()) pictureNums.set(r, ++pictureCount)
  }
  const picNum = (r) => pictureNums.get(r) ?? null
  const sceneMasters = new Map(list
    .filter((r) => r.kind === 'scene' && r.slotRole === 'scene-master' && r.assetId != null && picNum(r))
    .map((r) => [r.assetId, r]))
  const sceneAngles = new Map()
  const supplementaryRefs = new Set()
  for (const ref of list) {
    if (ref.kind !== 'scene' || ref.slotRole !== 'scene-grid' || !picNum(ref)) continue
    const master = sceneMasters.get(ref.assetId)
    if (!master) continue
    if (!sceneAngles.has(master)) sceneAngles.set(master, [])
    sceneAngles.get(master).push(ref)
    supplementaryRefs.add(ref)
  }
  return { pictureNums, picNum, sceneMasters, sceneAngles, supplementaryRefs }
}

export async function buildShotVideoPromptV4(shot = {}, ctx = {}) {
  const { stylePrompt = '', stylePromptEn = '', styleLabelEn = '', styleSlotEn = '', refs = [], audioRefs = [], isCombat = false, translate, speakerIds, retryNote = '', combatNote = '', continuationVideo = false } = ctx
  const declaredCharNames = parseNames(shot.characters).map(String)
  const declaredCharIds = parseIdArr(shot.character_ids_json)
  const declaredPropNames = parseNames(shot.prop_assets || shot.propAssets).map(String)
  const declaredPropIds = parseIdArr(shot.prop_ids_json)
  const declaredSceneNames = parseNames(shot.scene_assets || shot.sceneAssets).map(String)
  const declaredSceneIds = parseIdArr(shot.scene_ids_json)
  const pairedSceneIds = declaredSceneIds.length === declaredSceneNames.length ? declaredSceneIds : []
  const shotNamesForRef = (r) => {
    const names = [r.label, r.labelEn, r.sourceName].map((n) => String(n || '').trim()).filter(Boolean)
    const pair = r.kind === 'character' ? [declaredCharNames, declaredCharIds] : r.kind === 'prop' ? [declaredPropNames, declaredPropIds] : null
    if (pair && r.assetId != null && pair[1].length === pair[0].length) {
      pair[1].forEach((id, i) => { if (id != null && Number(id) === Number(r.assetId)) names.push(pair[0][i]) })
    }
    return names
  }
  if (stateLocationRefs(shot).length) {
    const usedLocations = locationRefsForShot(shot).entries
    const currentSceneNames = (ctx.sceneRows || []).filter((row) => declaredSceneNames.includes(row.title) || pairedSceneIds.some((id) => Number(id) === Number(row.id))).map((row) => row.title)
    const bound = bindLocationRefs(usedLocations, { scenes: ctx.sceneRows || [] }, { sceneAssetNames: currentSceneNames })
    const stale = (bound.issues || []).filter((issue) => issue.code === 'LOCATION_SOURCE_STALE')
    const unbound = usedLocations.filter((entry) => !entry.sourceFingerprint)
    if (bound.errors.length || stale.length || unbound.length) {
      const code = 'SHOT_LOCATION_SOURCE_INVALID'
      throw Object.assign(new Error([...bound.errors, ...stale.map((issue) => issue.message), ...(unbound.length ? ['本镜空间位置尚未绑定来源版本，请核对后保存'] : [])].join('；')), { status: 422, code, ruleId: ruleIdForCode(code) })
    }
  }
  const stateNameEnOf = (name) => {
    const ref = refs.find((item) => shotNamesForRef(item).includes(name))
    const asset = [...(ctx.charRowsAll || []), ...(ctx.propRows || [])].find((item) => item.name === name)
    const english = String(ref?.labelEn || asset?.name_en || ctx.extraNameMap?.get(name) || pickEnglish(name) || '').trim()
    if (!english || CJK_DIRTY_RE.test(english)) {
      if (ctx.allowCjk) return name
      const code = 'SHOT_STATE_ENGLISH_MISSING'
      throw Object.assign(new Error(`状态引用「${name}」缺少可靠英文名，请刷新对应资产出片数据`), { status: 422, code, ruleId: ruleIdForCode(code) })
    }
    return english
  }
  shot = stateViewsForShot(shot, {
    locationRefs: shot.locationRefs ?? shot.location_refs_json ?? [],
    nameEnOf: stateNameEnOf,
    knownCharacters: new Set([...(ctx.charRowsAll || []).map((item) => item.name), ...refs.filter((item) => item.kind === 'character').flatMap(shotNamesForRef)].filter(Boolean)),
    knownProps: [...(ctx.propRows || []).map((item) => item.name), ...refs.filter((item) => item.kind === 'prop').flatMap(shotNamesForRef)].filter(Boolean),
  })
  // 结构化首末态的英文预置视图（2026-11-22 中英双轨退役）：initial/final_state_json 是单一
  // 事实源，英文视图刚由 stateViewsForShot 与 final_frame 同源确定性渲染——优先于 LLM 现译
  // 注入翻译器（省一次翻译且与末帧逐字一致）。仅当结构化状态合法时才预置（缺结构的旧镜
  // 保持 LLM 翻译兼容路径），不读库内 *_en 列（那可能是陈旧残留）。
  const hasStructuredInitialState = parseStateArray(stateValue(shot, 'initial')).status === 'valid'
  const presetWorldState = {
    world_state_en: hasStructuredInitialState ? String(shot.worldStateInEn || '').trim() : '',
    world_state_end_en: parseStateArray(stateValue(shot, 'final')).status === 'valid' ? String(shot.worldStateOutEn || '').trim() : '',
  }
  const tr = typeof translate === 'function' ? translate : translateShotFields
  // 中文版查看态（仅 video-prompt 查看路由传入）：refs/翻译槽里的中文内容不再被
  // pickEnglish/resolveAssetName 过滤丢弃，原样呈现给人读。出片生产链路不传此开关，
  // 以下所有 cjk 分支对英文生产路径零影响。
  const cjk = !!ctx.allowCjk
  // <Picture N> 只给真实图片编号；纯文字主体仍占 <Subject N>，但不引用不存在的图。
  // 两套编号因此天然错位：Subject = refs 顺序，Picture = 有图子序列顺序（与上传一致）。
  const { picNum, sceneAngles, supplementaryRefs } = computeRefSlotNumbers(refs)
  // ── 段内切两种从属模式（2026-10-13，任务#4；仅由 buildSegmentVideoPromptV4 注入）──
  // __paragraph：本函数只产出本镜的 detailed_description 段落（[Shot k] 标签 + 段内
  //   相对时间），段级六段骨架由段装配器生成。措辞唯一事实源仍在同一函数内。
  // __segmentHeader：段级骨架参数（段总时长/切点表/主体出现镜次/全段台词并集），
  //   只影响 summary 句式、retention 的 appears-in 与 Director guidance 变体。
  // 单镜调用不传两者 → 全部默认分支 → 行为与旧版逐字一致。
  const para = ctx.__paragraph || null
  const segHdr = ctx.__segmentHeader || null
  const segAppearOf = (r, app = ctx.segmentAppearances, allowEmpty = false) => {
    if (!(app instanceof Map)) return allowEmpty ? '' : '[Shot 1]'
    // 键序（2026-10-26 治本）：① 资产身份 `kind#assetId` ② 资产本名 ③ 旧显示名/labelEn。
    // ① ② 是数据身份，不随显示文案加工变化；③ 仅为存量无 ID 数据兜底，不是主力路径。
    const keys = []
    if (r.assetId != null) keys.push(`${r.kind}#${r.assetId}`)
    if (String(r.sourceName || '').trim()) keys.push(`${String(r.sourceName).trim()}|`)
    keys.push(
      `${String(r.label || '')}|`,
      `|${String(r.labelEn || '')}`,
      `${String(r.label || '')}|${String(r.labelEn || '')}`,
    )
    for (const key of keys) {
      const list = app.get(key)
      if (list && list.length) {
        // 官方 ref-en §4 条目格式：镜次用**逗号列举**——`<Subject 1> (appears in [Shot 1], [Shot 3]): ...`。
        // 原实现用 `[Shot 1] through [Shot 3]`（范围记法），官方规范与示例里都没有这种写法；
        // 逗号列举是官方唯一样式，且对「出现镜次不连续」的情形（如 [Shot 1], [Shot 3]）语义才正确。
        return list.map((k) => `[Shot ${k}]`).join(', ')
      }
    }
    // 段内资产参考（角色/场景/道具）必须有镜次归属：映射不到时旧实现静默回落 [Shot 1]，
    // 段内第 2 镜起会静默失去该参考的约束（场景权威源/角色外观），成片看着"没用参考图"却
    // 无告警可查——静默失败比可观测的偏差贵，故在此 fail loud（未提交、不扣费）。
    if (allowEmpty) return ''
    if (segHdr && Number(segHdr.shotCount) > 1 && ['character', 'scene', 'prop'].includes(r.kind)) {
      throw new Error(
        `内部错误：段内参考「${r.label || r.labelEn || r.kind}」无法映射出现镜次`
        + `（kind=${r.kind}，assetId=${r.assetId ?? 'null'}）——段内第 2 镜起会失去该参考的约束，`
        + `已阻断出片（未提交、不扣费）。请重编本段；反复出现请联系开发核对参考身份建键`,
      )
    }
    return '[Shot 1]'
  }

  // 英文词预算分配与确定性剪句已退役（2026-12-24 用户拍板）：正文/声景/配乐不按词数截断、
  // 不因超词重试。骨架遍（__skeletonPass）仅保留兼容护栏，不在此处主动递归探针。
  const canonicalPass = !ctx.__skeletonPass

  const parts = []

  // 下限 4：MiniMax-H3 官方 duration 取值 4-15 整数秒（platform.minimax.io，2026-09-30 复核）
  // 段骨架模式：duration=段总时长（一次生成的物理边界）；段落模式：本镜时长仅用于台词/拍点窗口。
  const duration = segHdr
    ? Math.round(Number(segHdr.segmentDuration) || Number(shot.duration) || 5)
    : Math.min(
      config.video?.shotDurationMax ?? 15,
      Math.max(config.video?.shotDurationMin ?? 4, Math.round(Number(shot.duration) || config.video?.shotDefaultDuration || 5))
    )
  // shotStart：段落模式改用段起点（时间轴全部换算成段内相对秒）；骨架/单镜保持原口径。
  const shotStart = para ? Number(para.segmentStart) || 0 : (Number(shot.start_time) || 0)
  const shotEndBound = para ? (Number(para.shotEnd) || (shotStart + duration)) : (shotStart + duration)
  // VC（video continuation）在 prompt 层是"参考视频续写"语义：
  // 官方 ref-en §2.3 / L137 / L143——注入上一镜视频作参考就必须声明 <Video 1> 并标 video continuation，
  // 不得"挂了素材 prompt 不提"。

  const dlg = parseDialogue(shot.dialogue)
  const lines = dlg ? (Array.isArray(dlg) ? dlg : [dlg]) : []
  // Director guidance（官方 base-en 模板的「不念白/不出字」约束）：无台词镜只写前半句——
  // "speak only the dialogue inside <d> tags" 在没有任何 <d> 标签时是空约束，
  // 白占约 110 字符（实测 1-5 这类纯场景镜全省）。
  parts.push((segHdr ? !!segHdr.hasDialogue : lines.length)
    ? 'Director guidance below is for visual generation only; the spoken audio consists solely of the dialogue inside <d> tags.'
    : 'Director guidance below is for visual generation only; the audio consists solely of the declared soundscape.')
  const vocalEvents = []
  for (const d of lines) {
    const who = clean(d?.character || d?.speaker || d?.name)
    const text = clean(d?.text || d?.line || d?.content)
    if (!text) continue
    vocalEvents.push({ d, who, text, subjIdx: refs.findIndex((r) => r.label === who || r.labelEn === who) })
  }
  const visibility = resolveCharacterVisibility(shot)
  const visibleShotsOf = (r) => segHdr
    ? segAppearOf(r, ctx.segmentCharacterAppearances?.visible, true)
    : shotNamesForRef(r).some((n) => visibility.visibleNames.includes(n)) ? '[Shot 1]' : ''
  const offscreenSpeechShotsOf = (r) => segHdr
    ? segAppearOf(r, ctx.segmentCharacterAppearances?.offscreenSpeech, true)
    : shotNamesForRef(r).some((n) => visibility.offscreenSpeechNames.includes(n)) ? '[Shot 1]' : ''
  // 台词标记描述发声位置；显式 full/partial 描述整镜可见性，优先于台词推断。
  const isOffscreenRef = (r) => r?.kind === 'character' && !visibleShotsOf(r)

  const speakerIdMap = new Map()
  if (speakerIds instanceof Map) {
    refs.forEach((r, i) => {
      const sid = speakerIds.get(r.label) || speakerIds.get(r.labelEn)
      if (sid) speakerIdMap.set(i + 1, sid)
    })
  } else {
    for (const ev of vocalEvents) {
      if (ev.subjIdx >= 0 && !speakerIdMap.has(ev.subjIdx + 1)) speakerIdMap.set(ev.subjIdx + 1, 'S' + (speakerIdMap.size + 1))
    }
  }

  const subjectLines = refs.map((r, i) => {
    if (supplementaryRefs.has(r)) return ''
    // 首帧锚已下线（2026-10-04 用户拍板）：kind='firstframe' 的声明分支随锚移除。
    if (r.kind === 'continuity') {
      if (continuationVideo) {
        // 官方模板：<Picture N> is the final frame of <Video 1> —— 图锚显式绑定视频末帧，防"图视频打架"。
        // 瘦身（2026-10-03）：400 → 约 230 字符。承接五要素（位置/姿态/朝向/环境状态/色温）
        // 与「锚色调与运动、不锚机位」的关键区分保留。continuity 锚是全库最贵的锚（连同
        // 下方 retention、shot1 承接句合计约 800），它超限会把同镜的场景图挤掉——
        // 同场环境基准随之不一致（实测镜 1-2 因此丢了断桥）。
        return `<Picture ${picNum(r)}> is the final frame of <Video 1>, the previous shot's tail: [Shot 1] continues it seamlessly — character positions, postures, orientations, the environment state and the color temperature carry over unchanged, and <Video 1>'s motion carries straight in. <Video 1> anchors motion, environment and color grade; the camera viewpoint comes from this shot's own description.`
      }
      // 瘦身（2026-10-03）：约 450 → 约 250 字符，要素同上。
      // 「渲染风格」并入承接要素（2026-10-03 实锤修复）：continuity 锚就是上一镜的末帧，
      // 天然携带画风——但原句只写状态/环境/色调，模型不把它当画风参考。镜 1-2 就是因为
      // 它的 continuity 与画风锚指向同一张图被去重、只剩 continuity 约束，结果画风跑偏成
      // 扁平 Q 版（1-1 写实厚涂 / 1-2 扁平 / 1-3 有画风锚则正常）。补这半句让"上一镜的画面"
      // 同时约束状态与画风，不必为画风再占一个图槽。
      // 帧锚句式对齐官方（2026-10-14）：官方 ref-en §2.2 规定「图片作为某镜首帧/关键帧/尾帧/
      // 构图锚点时才单列 <Picture N> 条目」，句式为 `<Picture N> is the first frame of [Shot 1], showing …`
      // （尾帧镜像写法 `<Picture N> is the target last frame of [Shot 1]`，见下方 endframe 分支）。
      // 原句写 "is the previous shot's final frame"——**本片提示词里没有 "the previous shot" 这个
      // 指称对象**（它是上一次生成、不在本 clip 的镜流里），属官方明令禁止的「悬空标签/未解析引用」：
      // 模型读到的是一张"来路不明"的图，而不是"本片 [Shot 1] 的首帧"。段143 的 12s 越轴正是在
      // 「承接锚语义悬空 + 机位完全重构」两句话的夹缝里发生的。
      return `<Picture ${picNum(r)}> is the first frame of [Shot 1]: character positions, postures, orientations, the environment state, the color temperature and the rendering style all continue from it unchanged. It anchors character, environment, color grade and art style; the camera viewpoint comes from this shot's own description.`
    }
    if (r.kind === 'endframe') {
      return `<Picture ${picNum(r)}> is the target last frame of [Shot 1], the final layout and character positions this shot must end on.`
    }
    const typeLabel = r.kind === 'character' ? 'character' : (r.kind === 'prop' ? 'prop' : 'scene/environment')
    const sourceName = r.sourceName || r.label
    const name = cjk
      ? (clean(sourceName) || clean(r.labelEn) || `reference ${i + 1}`)
      : (resolveAssetName(r.labelEn, sourceName) || `reference ${i + 1}`)
    // 官方 ref-en.txt L68：只用于定义角色/场景/服装/画风的图，不单列 <Picture N> 条目，
    // 而是在 <Subject N> 定义行内引用 <Picture N> —— 外观由参考图本身承载（图走 RunningHub
    // 独立 image0~image8 节点，不占官方 ≤7000 字符预算）。故文本只承担 L37 要求的
    // 「the main features to follow」，不复述生图用的完整外观（实测 478-660 字符/条）。
    // 完整复述会让 4-5 refs 吃掉 3000-4600 字符，把官方 §5.2 要求的 detailed_description
    //（350-500 英文词 ≈2200-3100 字符）挤到 1476，是撑爆 7000 的真正成因。
    // config.video.h3SubjectFullDesc=1 可回退「原样复述」，用于出片质量对比。
    const rawDesc = cjk ? cleanDesc(r.desc || r.descEn) : resolveDesc(r.descEn, r.desc)
    // 场景条目不复述陈设（2026-10-25）：场景图是环境唯一事实源，文字复述只会跟图争
    // （Skill「严禁二次介绍场景陈设」/ Seedance「at worst it fights your own picture」/
    // H3 故障排查「减少冲突的外观描述」）。summary 是生图提示词（generate-image.js sceneLock），
    // 塞进 Subject 行只保留第一句，既碎又白占预算。有图 → 只留名字 + <Picture N>；
    // 无图（纯文字兜底）→ 全文复述，此时它是唯一环境信息。
    // 这是平台技术决策，不开给用户的开关（C 端进不了 .env，开关等于没有）。
    const d = r.kind === 'scene'
      ? (String(r.image || '').trim() ? '' : rawDesc)
      : cjk || config.video?.h3SubjectFullDesc
        ? rawDesc
        : identityFeatures(rawDesc, r.kind === 'character' ? (config.video?.h3CharacterFeaturesCap ?? 500) : undefined)
    // 场景光照不在此复述：detailed_description 已写「The scene lighting remains constant
    // throughout」（见下方 shot1 组装），且 summary_en 原文结尾本就自带一遍光照描写——
    // 此前这里是同一信息的第三遍，纯冗余（每个场景条目约 140 字符）。
    // 反锁句（antiDriftEn）与体系声明（designSystemLine）已于 2026-11-05 随字段下线移除：
    // 外观唯一事实源是 description，渲染媒介由参考图与「全段单一渲染媒介」不变式锁定。
    // 资产描述自带句点，拼接前剥掉再统一由模板补一个，避免 "...body.." 双句点
    const pic = picNum(r)
    const pictureRef = pic ? ` from <Picture ${pic}>` : ''
    // 可开合物状态覆盖声明（2026-12-21，ep51 场 1-2 实证）：场景图把厕所门画成半开，出片照图画出
    // 马桶全露；镜头文字里的"door gap"输给了图。场景参考图只定义固定结构，门窗等可开合/可移动物
    // 的状态与门后空间的可见性无条件只来自镜头文字——无条件不变式，不依赖是否检测到门。
    const SCENE_MOVABLE_STATE_OVERRIDE = 'Its pictures define the fixed structure only: whether doors, windows, drawers, or lids are open or closed, and whether a space behind a door is visible, come solely from each shot\'s description.'
    if (r.kind === 'scene' && pic) {
      const angles = sceneAngles.get(r) || []
      const role = r.slotRole === 'scene-grid'
        ? `<Picture ${pic}> shows different viewpoints of this one environment. Render one continuous environment from the shot's camera, as a single full frame.`
        : `<Picture ${pic}> establishes its fixed geometry, layout, and appearance.`
      const angleRole = angles.length
        ? ` ${angles.map((item) => `<Picture ${picNum(item)}>`).join(', ')} only show the same environment from other viewpoints; they define its layout and appearance only, and each shot's camera angle and view come from that shot's own description. Render one continuous scene in a single full frame.`
        : ''
      return `<Subject ${i + 1}> is ${name} (${typeLabel}). ${role}${angleRole} ${SCENE_MOVABLE_STATE_OVERRIDE}`
    }
    if (r.kind === 'prop' && pic) {
      return `<Subject ${i + 1}> is ${name} (prop). <Picture ${pic}> defines its shape, color, and material only${d ? `, ${d.replace(/[.\s]+$/, '')}` : ''}. Each shot directs its location, state, and use.`
    }
    // 归属锚定句（2026-10-29，seg-285 治本）：无图道具的文字外观与 owner 角色参考图
    // 并行存在时，模型会把 A 的配饰特征安到 B 身上（帽花串角色/背景角色被摘帽）。
    // 把道具显式钉回 owner 角色：角色参考图是外观唯一事实源，文字描述降级为注脚。
    // 判据全部结构化：prop 无图（picNum 空）+ props.owner 非空 + owner 角色在本批 refs 里。
    // 手持物（手机等）同样受益：归属钉死后不会再被画到别的角色手里。
    let ownerAnchorLine = ''
    if (r.kind === 'prop' && !picNum(r) && String(r.propOwner || '').trim()) {
      const ownerIdx = refs.findIndex((x) => x.kind === 'character' && String(x.label || '').trim() === String(r.propOwner).trim())
      if (ownerIdx >= 0) ownerAnchorLine = ` It belongs to <Subject ${ownerIdx + 1}>. If already worn in that character's reference, use that reference to preserve its design. Each shot directs its location and use.`
    }
    return `<Subject ${i + 1}> is ${name} (${typeLabel})${pictureRef}${d ? `, ${d.replace(/[.\s]+$/, '')}` : ''}.${ownerAnchorLine}`
  })
  // 音色禁令共享（2026-10-09 治本）：每条音色行只保留定义句；三条禁令（只取音色 /
  // 样本语音禁回放引用哼唱 / 口头输出只来自 <d> 台词行）提升为一条全局句——多说话人镜
  //（上限 3 条）原先每条重复 ~230 字符禁令，属纯冗余。语义逐条保留。
  // 音色主体的文本引用：有图槽 → <Subject N>（官方 ref-en L35：标签全篇指同一资产，
  // 不得凭空造一个指向别的资产的 <Subject N>）；画外说话人没有图槽、也就没有 <Subject N>，
  // 故改用具名声明「画外音」——音色照样挂上，但不占图槽、不伪造主体标签。
  // 具名取英文名为先，无英文名则用中文名：中文名是与资产表逐字一致的**确定性指称**，
  // 而 `the off-screen speaker` 这类无指称占位符会让模型自由指派一个角色（比丢音色更糟），
  // 故两者都取不到时返回 null → 该条音色不声明（buildAudioRefs 已提前不挂，此处是幂等防御）。
  const audioSubjectRef = (a) => {
    if (a?.subjectNum) return `<Subject ${a.subjectNum}>`
    const n = cjk
      ? (clean(a?.label || a?.labelEn) || String(a?.labelEn || a?.label || '').trim())
      : (resolveAssetName(a?.labelEn, a?.label) || String(a?.label || a?.labelEn || '').trim())
    if (!n) return null
    return `the off-screen voice of ${n}`
  }
  // 无图槽说话人的具名（台词行 <d> 外的主语，与 audioSubjectRef 同判据、另一处语法位置）：
  // 英文名优先、无英文名取中文名（确定性指称 > 开放指代）。来源先查音色条目（buildAudioRefs
  // 已把中英文名带全），查不到再退回台词里的 who 原文。
  const offscreenName = (who) => {
    const w = String(who || '').trim()
    // who 为空必须直接放弃查找：否则 `x.labelEn === ''` 会命中任何缺英文名的条目，
    // 把无名台词错指到别人身上（实测：无名台词行被渲染成「旁白狼 says」）。
    if (!w) return ''
    const a = audioRefs.find((x) => !x.subjectNum && (x.label === w || (x.labelEn && x.labelEn === w)))
    if (a) {
      return cjk
        ? (clean(a.label || a.labelEn) || String(a.labelEn || a.label || '').trim())
        : (resolveAssetName(a.labelEn, a.label) || String(a.label || a.labelEn || '').trim())
    }
    return cjk ? (clean(who) || '') : (pickEnglish(who) || clean(who) || '')
  }
  const audioLines = audioRefs.map((a, i) => {
    const subj = audioSubjectRef(a)
    if (!subj) return ''
    // ★ 音色说明句必须带说话人全局 ID（Sx）——官方 ref-en §2.4 硬性要求：
    //   "When an <Audio N> explicitly corresponds to a target speaker, reuse that speaker's
    //    global ID in the definition: write <Subject N> (Sx)… The ID comes from the target
    //    video's global speaker order and is not independently assigned or renumbered in
    //    the audio definition." 官方示例：`<Audio 1> is the voice-timbre reference for
    //    <Subject 1> (S1).`
    //
    // 2026-10-20 曾以「S 编号与图槽编号方向可能相反、造成交叉映射」为由把 (Sx) 删掉。
    // 该判断把两套编号混为一谈：Sx 不按 <Audio N> 的序号取，而按**这条音色属于谁**去查
    // speakerIdMap（key = Subject 编号，value = 按实际发声顺序分配的全局 ID，见 :2249）。
    // 于是 <Audio N> ≡ <Subject N> 同号不变（buildAudioRefs 保证），Sx 与台词行
    // `<Subject N> (SK) says…` 同源同值——三者自洽，不存在交叉。
    // 删掉 Sx 反而抹掉了官方指定的「音色 ↔ 说话人」绑定，模型只剩音频文件可猜。
    // 画外说话人无图槽、无 Subject 编号，查不到 Sx，保持不写。
    const sid = a?.subjectNum ? speakerIdMap.get(a.subjectNum) : ''
    return `<Audio ${i + 1}> is the voice-timbre reference for ${subj}${sid ? ` (${sid})` : ''}.`
  }).filter(Boolean)
  if (audioLines.length) {
    // ★ delivery 抑制（2026-10-20）：官方对参考音频的职能定义是
    // "Voice timbre **and delivery**" —— 模型会把参考音的**演绎方式一起搬过来**。
    // 实测：本集两段参考音都是温柔抒情的祝福朗读（「最爱的你，希望你平平安安…」），
    // 成片里叫起床的台词也带上了祝福腔。故在此显式划界：只取音色（音质/共鸣/音域），
    // 语气、语速、节奏、音量一律以台词行前的 tone 与场景为准，与参考音无关。
    audioLines.push('Extract ONLY the vocal timbre from every <Audio N> reference: take its tone color, resonance and vocal register, and NOTHING else. Do not carry over the reference audio\'s delivery — ignore its emotion, speaking rate, rhythm, intonation contour, volume and wording. The emotional delivery of every line comes solely from the tone note written immediately before that <d> line and from the scene context, never from the reference. The reference audio contains sample speech that must NEVER be played back, quoted, hummed, or echoed in the generated soundtrack. All spoken output comes exclusively from the <d> dialogue lines below.')
  }
  // <Video N> 与 <Picture N> 各自独立编号：视频走 ref_videos 槽，不挤占 9 张图的编号空间
  if (continuationVideo) {
    // 官方 §2.3：<Video N> 声明续写来源视频（本项目固定为上一镜尾部片段）。
    subjectLines.unshift(`<Video 1> is the final tail segment of the previous shot's video. [Shot 1] is its direct continuation: the motion flow, character blocking, environment state, and color grade flow straight through from <Video 1> into [Shot 1] with no cut, no re-establishment shot, and no style change.`)
  }
  parts.push('subject_definitions:')
  parts.push([...subjectLines, ...audioLines].filter(Boolean).join('\n'))
  // 角色外观归属规则（项目自加，对应「跨镜头角色一致性根治方案」：防串饰、防体型/画风漂移）。
  // 两处瘦身，都是纯冗余：
  //   ① 条件化——零角色镜（本镜只挂场景/道具/锚）写这条毫无意义，实测 1-5 省 424 字符；
  //   ② 措辞——原句列举 (scarf, hat, bag, glasses) 是本片具体配饰（围巾来自角色一二），
  //      换成 accessories/garments 语义不变；"regardless of how its size, power or action is
  //      described" 并入前半句，省 100 字符。四个约束（只穿自己那张图的配饰 / 不跨角色转移 /
  //      不给没戴的角色加配饰 / 描述不改体型与画风）逐条保留。
  //
  // ★ 2026-10-25 拆「造型」与「渲染」两件事（换剧本仍会出 BUG 的那颗雷就在这句里）：
  //   旧句要求角色保留「自己那张图的 rendering style」——只要本段角色参考图的渲染不一致
  //   （任何剧本都可能：素材分批出图、角色中途换风格、IP 图与自出图混用），这句就**主动
  //   命令模型各按各的渲染来**，切镜处必然断（seg218）。它无条件生效，故任何剧本都躲不开。
  //   改为：参考图只定**造型**（比例/五官/配饰），渲染媒介/材质/光照全段归一。
  //   该不变式对所有剧本恒成立，不检测、不分词、不依赖任何字段——字段缺失也不会失效。
  if (refs.some((r) => r.kind === 'character')) {
    // 渲染锁定（2026-10-25 复盘 seg-220）：上一版「参考图只定造型、不定渲染，全段统一媒介」
    // 把渲染媒介的选择权交还给模型——模型一律选自家软 3D 毛绒风，平涂卡通参考图被整段
    // 改写（一二/布布平涂 Q 版 → 毛绒写实幼崽）。改回「参考图同时锁造型与渲染」，但保留
    // 上一版要解决的跨镜一致性：以「每角色对自己参考图的媒介恒定」表达。卡司体系不一致
    // （designSystem 混合，如 Q 版+写实同框）时显式声明混合是本片意图，防止模型为了
    // 「统一」把某一类角色拉去重渲染；体系一致时声明全体同媒介。
    const charRefs = refs.filter((r) => r.kind === 'character')
    const picturedCharRefs = charRefs.filter((r) => picNum(r))
    const unpicturedCharRefs = charRefs.filter((r) => !picNum(r))
    // 混合媒介分支已随 designSystem 下线（2026-11-05）移除：不再有体系混排判定，
    // 恒声明「每角色对自己参考图的媒介恒定」——渲染媒介由参考图锁定，不依赖任何字段。
    const renderingLock = 'Every character in this clip is rendered in the exact visual medium of its own <Picture N> reference — identical line quality, shading and material for all characters, held constant in every shot.'
    if (picturedCharRefs.length) {
      const subjectPrefix = unpicturedCharRefs.length ? 'Every character with a <Picture N> reference' : 'Each character'
      parts.push(subjectPrefix + ' keeps the exact body proportions, face structure, and the accessories and garments of its own <Picture N>: each character keeps its own accessories and garments, a character that wears none stays bare of them, and sizes and power levels stay as defined. The relative height ratio between characters must match their <Picture N> references exactly and stay constant in every shot, at every shot size and camera distance. A reference picture fixes both the character\'s design and its rendering: ' + renderingLock)
      // 面部部件闭合不变式（2026-11-06，段443 实证）：上面的锁只管「已有特征不串到别人」，
      // 没管「凭空多出参考图里没有的部件」。分镜写了角色外观里不存在的部位（无眉角色的
      // 眉梢/皱眉）时，H3 会照字面把该部位画出来：实测眼上方长出黑色眉块、单侧细眉，
      // 与闭眼弧线叠成两排。措辞按「参考图 = 完整闭合清单」正向声明，不点名任何具体部件——
      // cfg=1 下点名即渲染，写 "no eyebrows" 反而会把眉毛写进画面（同 seg248 眼圈事故口径）。
      // 对有眉毛的真人角色同样成立：参考图里有，就在闭合清单内，不受限制。无条件注入，
      // 不依赖任何角色名/剧本/词表判断。
      parts.push('The permanent facial features of each character are exactly those visible in its own <Picture N> reference — that set is closed and stays identical in every shot; express emotion by changing the shape, position or state of those existing features, not by giving the character a new permanent facial feature.')
      // 颜色/五官归属锁（2026-10-26，seg248 实证）：上面的锁管配饰/服装/渲染媒介，没管颜色与
      // 五官——写实角色与 Q 版角色同框时，Q 版角色保住了平涂却被画上对方的眼圈（一二熊猫眼）。
      // 跨角色串色只在 ≥2 角色时有意义，故条件化注入。措辞不点名任何具体颜色/斑纹：
      // cfg=1 下"点名即渲染"，写 "no eye patches" 反而会把眼圈写进画面。
      if (picturedCharRefs.length >= 2) {
        parts.push('Each character keeps exactly the colors and facial markings of its own <Picture N>: colors and facial traits stay with their own character in every shot, including in reflections.')
      }
    }
    if (unpicturedCharRefs.length) {
      parts.push('Every character without a <Picture N> reference keeps exactly the body proportions, face structure, colors, facial markings, accessories and garments written in its <Subject N> definition: each character keeps its own, a character that wears none stays bare of them, and size and power stay constant across shots.')
      parts.push('The permanent facial features of every character without a <Picture N> reference are exactly those declared in its <Subject N> definition — that set is closed and stays identical in every shot; express emotion by changing the shape, position or state of those existing features, not by giving the character a new permanent facial feature.')
    }
  }

  // W2：结构化画风预设（八段式）→ 取紧凑行（渲染登记+禁项），全稿单一画风登记；
  // 旧散文预设走原 300 字符截断路径。compact 行更长但换掉的是 "cinematic," 这种与
  // 动画寄存器自相矛盾的硬前缀（1168 事故：增强 LLM 读到 cinematic 后写出混合描述）。
  // 镜头语言剥离（2026-11-06 段442 根治）：散文兜底这条路是**整条 prompt_en 直通**
  //（预设 286 字符 < 300 上限，一字不删），结尾的「full body shot, solid color background」
  // 因此真的进了提交稿，与镜级 shot_type、场景图三方打架。剥离放在这两处出口上，
  // 存量 170 条预设全部自动受保护，用户以后新建预设也不复发；不改库数据。
  const compactStyle = cjk ? null : compactVideoStyle(stylePrompt, stylePromptEn)
  const style = cjk
    ? truncateStyle(stripShotLanguageZh(stylePrompt || stylePromptEn), 300)
    : compactStyle
      ? truncateStyle(compactStyle, 700)
      : truncateStyle(stripShotLanguage(pickEnglish(stylePromptEn) || pickEnglish(stylePrompt)), 300)
  const currentSceneRefs = refs.filter((r) => r.kind === 'scene' && !supplementaryRefs.has(r) && (
    (r.assetId != null && pairedSceneIds.some((id) => id != null && Number(id) === Number(r.assetId)))
    || [r.sourceName, r.label, r.labelEn].some((name) => name && declaredSceneNames.includes(String(name)))
  ))
  const sceneRef = currentSceneRefs[0]
  if (!sceneRef && refs.some((r) => r.kind === 'scene') && canonicalPass) {
    recordAlert({
      episodeId: shot.episode_id ?? null, shotId: shot.id ?? null, shotNumber: shot.shot_number,
      source: 'sceneName', level: 'warn', fingerprintHint: 'current-shot-scene-unmapped',
      message: `镜 ${shot.shot_number} 的场景声明无法映射到本段场景参考：本镜未套用其他镜的场景布局、光照、时段或空气介质。请核对本镜场景资产声明`,
      detail: JSON.stringify({ declaredScenes: declaredSceneNames, declaredSceneIds, referenceScenes: refs.filter((r) => r.kind === 'scene').map((r) => ({ assetId: r.assetId, sourceName: r.sourceName, label: r.label })) }).slice(0, 2000),
    })
  }
  const sceneLabel = sceneRef ? resolveAssetName(sceneRef.labelEn, sceneRef.label) : ''
  const lightingRef = currentSceneRefs.find((r) => pickEnglish(r.lightingEn))
  const sceneLighting = cleanDesc(pickEnglish(lightingRef?.lightingEn))
  // 场景结构化字段（2026-10-24 接通出片消费）：只取英文版——出片提示词走英文通道，
  // 中文源（air_medium / time_of_day）在提示词里会被模型当台词误读（同 nameEn 纪律）。
  // 取第一个有值的场景 ref：一镜多场景时以声明顺序首条为准（与 sceneRef / sceneLabel 同口径）。
  const airRef = currentSceneRefs.find((r) => pickEnglish(r.airMediumEn))
  const sceneAirMedium = cleanDesc(pickEnglish(airRef?.airMediumEn))
  const todRef = currentSceneRefs.find((r) => pickEnglish(r.timeOfDayEn))
  const sceneTimeOfDay = cleanDesc(pickEnglish(todRef?.timeOfDayEn))
  let sceneAuthority = ''
  // 场景图权威化（根治场景“图文打架”）：场景 summary / 分镜文字可能遗漏图中已画出的
  // 结构（如断裂木栈桥）。若放任模型在不同镜头对“图 vs 文”自由取舍，会出现这镜有栈桥、
  // 那镜没有的跨镜穿帮。故声明场景图为环境布局的唯一事实源，与角色“外观只走参考图”同构。
  if (sceneRef && picNum(sceneRef)) {
    const sceneSubjectNum = refs.indexOf(sceneRef) + 1
    // 瘦身（2026-10-03）：原句列举 (cliff edges, ledges, broken bridges, platforms, paths)
    // 是本片雪山窄道的具体地物，属于把单个剧集的样例写死进通用模板（换剧集即为噪音）。
    // 抽象成 terrain / landform / structure / landmark 后语义完全不变——四条约束逐条保留：
    // 图上有不因文字没提就漏掉 / 图上没有不凭空加 / 图文冲突以图为准 /
    // 文字只管动作·机位·情绪。606 → 约 330 字符。
    // 射程（2026-10-14 治本）：原实现把射程写死为 [Shot 1]——单镜段无碍，段内切段却是致命的：
    // [Shot 2] 起既没有环境权威源，又被明令「camera position and composition fully reframe」，
    // 模型于是自由重画房间。实测 ep29 段143（2 切点）：12s 切点后窗帘与进光由画面左翻到画面右
    // （越轴镜像），且提示词正文自造的「床头柜 + 台灯」因失去「图文冲突以图为准」的裁判而落地。
    // 射程取 segAppearOf（与 retention 的 appears-in 同一数据源）：场景出现在哪些镜次，
    // 权威源就覆盖到哪些镜次，不写死任何镜数。单镜 / 单镜次时逐字不变（envScope 回落原句）。
    // 段级模式（k>1，由 ctx.__segGuards 标识）下列表要的本就是全段射程：直接取 appears-in
    // 范围生成段级说法，不再「先生成镜级说法、再由调用点做字符串替换」。
    // 旧实现把 `[Shot 1]'s environment layout` 在 L2800 与收集点两处各硬编码一份，
    // 改一处即静默降级为镜级断言（AGENTS §防线设计：不能是「条件不满足就失效」的规则）；
    // 且替换后丢失了 segAppearOf 的镜次范围。此处按上下文一次生成，收集点只做 add。
    const envRange = (!para || ctx.__segGuards) ? segAppearOf(sceneRef) : '[Shot 1]'
    // 单镜次射程用单数所有格（2026-11-23 通用修正）：场景只出现在某一镜时，
    // "every shot in this clip ([Shot 2])" 既啰嗦又自相矛盾——射程只有一个镜次就该写单数。
    const envScope = /^\[Shot \d+\]$/.test(envRange)
      ? `${envRange}'s environment layout`
      : `the environment layout of every shot in this clip (${envRange})`
    // 标签名（2026-10-14）：`<Picture N>` → `<Subject N>`，句子其余部分逐字不动。
    // 依据官方 ref-en §2.2："If an image is used only to define a character, scene, costume,
    // or style, do not create a standalone picture entry." 场景图正是"只用于定义场景"，
    // 官方要求它走 <Subject N>，不得单列 picture entry——旧写法 `<Picture 4> is the single
    // source of truth …` 等于给场景图建了一个独立 picture entry，与 §2.2 直接冲突。
    // 换名不换义，因此**护栏强度零损失**：
    //   ① 指向不变——<Subject 4> 在本段的定义句里已写明 `from <Picture 4>`，
    //      "on text-vs-image disagreement the image wins" 的"图"仍精确指向那张场景图；
    //   ② 位置不变——本行仍在 subject_definitions 段内输出，是对 <Subject 4> 的补充说明，
    //      不是新增条目，故 retention_analysis 也不需要为它再加一行（官方 §4 "one line for
    //      each reference label" 仍由 <Subject 4> 那行满足）；
    //   ③ 图槽绑定不受影响——提交时按 refs 顺序填 image0..8，与标签名无关。
    // 实测 ep29 段143：换名后 12s 切点的越轴镜像约束照旧生效。
    // 段级化后指代修正（2026-11-23 复查）：本句逐镜时 "the shot" 指本镜无误；被提升为段级
    // 声明后，单数指代变成悬空（哪一镜的相机/调度？）。段级模式用 each shot's，单镜/单镜段
    // 保持原措辞不变。
    const segScope = Boolean(para && ctx.__segGuards)
    sceneAuthority = segScope
      ? `Keep <Subject ${sceneSubjectNum}> geometry.`
      : `Keep the fixed geometry and layout of <Subject ${sceneSubjectNum}> for ${envScope}. Show the portion framed by the shot's camera. The shot's staging directs the visible characters, movable props, actions, and any changes they make.`
    if (!para && !segHdr) parts.push(sceneAuthority)
  }
  const hasFrameAnchor = refs.some((r) => r.kind === 'continuity' || r.kind === 'endframe')
  // 官方任务模板：有参考视频时 [video continuation + keyframe completion]，纯图锚时仍走 [reference generation + keyframe completion]
  const taskTypes = continuationVideo ? ['video continuation'] : ['reference generation']
  if (hasFrameAnchor) taskTypes.push('keyframe completion')
  if (audioRefs.length) taskTypes.push('audio reference')
  const taskPrefix = `[${taskTypes.join(' + ')}]`
  // 官方 ref-en.txt §3：summary 必须用 subject_definitions 中已定义的 <Subject N>/<Picture N>/<Video N>/<Audio N>
  // 标签描述主体、镜头流与参考素材角色，且不得在此引入新标签。故此处逐条点名已定义标签。
  const labelOf = (r, i) => {
    if (r.kind === 'continuity' || r.kind === 'endframe') return `<Picture ${picNum(r)}>`
    return `<Subject ${i + 1}>`
  }
  const charRefs = refs.map((r, i) => ({ r, i })).filter(({ r }) => r.kind === 'character')
  const envRefs = refs.map((r, i) => ({ r, i })).filter(({ r }) => r.kind === 'scene' && !supplementaryRefs.has(r))
  const propRefs = refs.map((r, i) => ({ r, i })).filter(({ r }) => r.kind === 'prop')
  const anchorRefs = refs.map((r, i) => ({ r, i })).filter(({ r }) => ['continuity', 'endframe'].includes(r.kind))
  // 画风短名：summary 段与 detailed_description 段都写画风。detailed_description 写完整原文
  // （truncateStyle 300 字符），summary 就只写短名（styleLabelEn，如 "Studio Ghibli Style"）
  // ——否则同一段画风原文在一条 prompt 里出现两遍（实测吉卜力风 199×2，白占约 180 字符）。
  // labelEn 缺失时回退完整原文（此时 summary 里的画风括号可省略，短名无值不硬凑）。
  const styleShort = String(styleLabelEn || '').trim()
  // summary 的镜流句依赖 translated.description_en（官方 ref-en §3 要求 summary 描述
  // "the main subjects, shot flow, and roles"），而翻译在下方才发生——故此段只把
  // 「主体/锚点/音色」罗列与 task-type 前缀先算好，push 留到translated 之后再做。
  // 顺序不变：仍是 subject_definitions → summary → retention_analysis → ...（官方 §1）。
  const summaryBits = []
  if (continuationVideo) summaryBits.push('continues directly from <Video 1>')
  // 画外说话人**必须**从 shows 里剔除：他占了图槽（出片要靠它拿 <Subject N> 与音色），
  // 但画面里没有他。留在这里就是一边给 <Subject N> off-screen 标记、一边写"本镜展示了他"
  // ——同一条 prompt 里两条互斥指令，正是「多出角色」的注入路径。
  // 不整条摘 ref：subject_definitions 里的 <Subject N> 必须留着（官方 ref-en §5.4 的
  // off-screen 分支要求 keep the same form，摘了就没有可加 off-screen 标记的 <Subject N>），
  // 槽位的正当性由下方「<Audio M> as the voice-timbre reference for <Subject N>」承担。
  const shownCharRefs = charRefs.filter(({ r }) => !isOffscreenRef(r))
  if (shownCharRefs.length) summaryBits.push(`shows ${shownCharRefs.map(({ r, i }) => {
    const n = cjk ? (clean(r.label) || clean(r.labelEn)) : resolveAssetName(r.labelEn, r.label)
    return `<Subject ${i + 1}>${n ? ` (${n})` : ''}`
  }).join(', ')}`)
  if (envRefs.length) summaryBits.push(`is set in ${envRefs.map(({ i }) => `<Subject ${i + 1}>`).join(', ')}`)
  if (propRefs.length) summaryBits.push(`uses ${propRefs.map(({ i }) => `<Subject ${i + 1}>`).join(', ')} as prop references where called for by the shots`)
  // 段内切（2026-10-14）：多切点段里本锚点约束的是「本片开场」，不是「某个镜」——
  // 原句写死 [Shot 1] 会让后镜读成「这个锚只跟第一镜有关」。单镜段逐字不变。
  if (anchorRefs.length) summaryBits.push(`uses ${anchorRefs.map(({ r, i }) => `${labelOf(r, i)} as the frame anchor for ${segHdr && Number(segHdr.shotCount) > 1 ? "this clip's opening frame" : '[Shot 1]'}`).join(', ')}`)
  if (audioRefs.length) summaryBits.push(`uses ${audioRefs.map((a, i) => (audioSubjectRef(a) ? `<Audio ${i + 1}> as the voice-timbre reference for ${audioSubjectRef(a)}` : '')).filter(Boolean).join(', ')}`)

  // summary 段的 push 在下方 rawVisual 就绪后进行（官方 ref-en §3 要求 summary 写出
  // "the main subjects, shot flow, and roles"——镜流必须来自已翻译的英文描述，中文原文
  // 不能进 prompt：ref-en 开篇要求 "Write all six rewrite sections in English"）。
  // 这里先占位，末尾按官方 §1 的六段顺序插回 subject_definitions 与 retention_analysis 之间。
  parts.push('summary:')
  const summarySlot = parts.length - 1

  parts.push('retention_analysis:')
  const visualRetention = refs.map((r, i) => {
    if (supplementaryRefs.has(r)) return ''
    // 首帧锚已下线（2026-10-04）：fully_preserved 声明分支随锚移除。
    if (r.kind === 'continuity') {
      // 瘦身（2026-10-03）：≈420 → 约 210 字符。
      // 官方对齐（2026-10-14）：条目括注改官方样式 `([Shot 1] first frame)`（与下方 endframe 的
      // `([Shot 1] last frame)` 同形）；并**删除原来那句 "camera position and composition fully
      // reframe to …"**——官方 ref-en §4 明令「不得把目标视频新增的动作、背景或剧情事件视为保真度
      // 损失」，用"机位重构"当 partially_preserved 的理由正踩这条禁令；它还会把"可以重构"读成
      // "可以重建房间"。机位要求本身不丢：detailed_description 的承接句里照旧写着 full reframe。
      // 段内切补丁（2026-10-14）：多切点段额外声明环境状态 / 色温 / 渲染风格贯穿全段且不得镜像
      // 重建（单切点段逐字不变）。
      const multiShot = !!(segHdr && Number(segHdr.shotCount) > 1)
      const envHold = multiShot
        ? ' and the environment state, the color temperature and the rendering style hold through every shot of this clip in one consistent form'
        : ''
      if (continuationVideo) {
        return `<Picture ${picNum(r)}> ([Shot 1] first frame, from <Video 1>): partially_preserved - positions, postures, orientations, the environment state and the color temperature carry into [Shot 1] unchanged${envHold}; the shot then develops beyond this frame.`
      }
      return `<Picture ${picNum(r)}> ([Shot 1] first frame): partially_preserved - positions, postures, orientations, the environment state, the color temperature and the rendering style from <Picture ${picNum(r)}> are retained at [Shot 1]'s opening unchanged${envHold}; the shot then develops beyond this frame.`
    }
    if (r.kind === 'endframe') {
      return `<Picture ${picNum(r)}> ([Shot 1] last frame): fully_preserved - the video ends on the exact final layout, character positions, and environment state shown in <Picture ${picNum(r)}>.`
    }
    // 默认不重复 desc：外观定义已在 subject_definitions 建立，官方 ref-en §4 只要求 retention_analysis
    // "preserve the meaning established in subject_definitions"，句式与官方 <Audio 1>: fully_copy -
    // "...is reused 1:1..." 示例同构（描述保留方式，而非复述外观定义）。重复整段 descEn 是纯冗余——
    // 每个 ref 白白多花约 descEn×1 的预算（实测 5 refs 省 ~1200 字符），挤占 detailed_description
    // 的有效空间。config.video.h3RetentionFullDesc=true 可回退旧行为（出片质量对比用）。
    const d = cjk ? cleanDesc(r.desc || r.descEn) : resolveDesc(r.descEn, r.desc)
    const name = cjk
      ? (clean(r.label) || clean(r.labelEn) || `reference ${i + 1}`)
      : (resolveAssetName(r.labelEn, r.label) || `reference ${i + 1}`)
    // 道具「本镜状态」：镜头级外观变化走 retention 的 partially_preserved（官方 ref-en L166
    // "some defined characteristics are changed"），不进 subject_definitions（那是资产定义，
    // 只写 main features）。状态串由 createRefCollector 拆分传入（r.stateEn）。
    const stateEn = cleanDesc(pickEnglish(r.stateEn))
    const pic = picNum(r)
    const anchorLabel = pic ? `<Picture ${pic}>` : 'its subject definition'
    const sceneScope = r.kind === 'scene' ? segAppearOf(r) : ''
    if (r.kind === 'scene' && pic) {
      if (!sceneScope) return ''
      const angles = sceneAngles.get(r) || []
      const source = r.slotRole === 'scene-grid' ? 'one consistent layout across the viewpoints' : 'the fixed layout and appearance'
      const angleUse = angles.length
        ? ` ${angles.map((item) => `<Picture ${picNum(item)}>`).join(', ')} are other viewpoints of the same environment and define its layout and appearance only; the camera angle and view come from this shot's own description.`
        : ''
      return `<Subject ${i + 1}> (appears in ${sceneScope}): partially_preserved - preserve ${source} from ${anchorLabel} as this shot's own camera sees it.${angleUse}`
    }
    if (r.kind === 'prop' && pic) {
      const scope = segAppearOf(r)
      const stagedState = stateEn ? ` The shot's stated condition is ${lowerFirst(stateEn).replace(/[.\s]+$/, '')}.` : ''
      return scope ? `<Subject ${i + 1}> (appears in ${scope}): partially_preserved - take shape, color, and material from ${anchorLabel}. Use the shot's staging for location and state.${stagedState}` : ''
    }
    // 偏离声明替换语（SKILL model-adapters §5.0.6 三件套对齐，2026-10-19）：
    // 病根 = 参考图锁「静态基准」、提示词要「动态状态」，无优先级声明时模型【叠加】不【替换】
    // （实测：头盔「头上一个+怀里一个」双现；段164 白床单×被子同型）。治法 = retention 句内
    // 显式声明「本段文字覆盖参考图」+ 单实例兜底（图只定义长什么样，不定义在哪/什么状态）。
    const stateClause = stateEn
      ? `, with ${lowerFirst(stateEn)}; for this clip the state written in the prompt overrides ${anchorLabel}, which defines its form only — placement and state come solely from the prompt, and only one such object exists, in one single state at a time`
      : ''
    const marker = stateEn ? 'partially_preserved' : 'fully_preserved'
    const body = config.video?.h3RetentionFullDesc
      ? `${d || 'appearance'} is retained from ${anchorLabel}${stateClause}`
      : stateEn
        ? `${name} is retained from ${anchorLabel}${stateClause}`
        : pic
          ? `${name} is retained exactly as defined in ${anchorLabel}`
          : `${name} is retained exactly as defined in its subject definition`
    // 可见片段与画外台词分别注明镜次，同一镜可以先入画、再从画外出声。
    const scopes = r.kind === 'character'
      ? [visibleShotsOf(r) ? `appears in ${visibleShotsOf(r)}` : '', offscreenSpeechShotsOf(r) ? `speaks from off-screen in ${offscreenSpeechShotsOf(r)}` : ''].filter(Boolean).join('; ')
      : `appears in ${segAppearOf(r)}`
    return scopes ? `<Subject ${i + 1}> (${scopes}): ${marker} - ${body}.` : ''
  }).filter(Boolean).join('\n')
  // 官方 ref-en.txt §5.4：Do not write (Sx) in retention_analysis —— 说话人 ID 只出现在
  // subject_definitions 与 detailed_description，此处只保留 <Subject N> 引用（同官方范例）。
  const audioRetention = audioRefs.map((a, i) => {
    const subj = audioSubjectRef(a)
    if (!subj) return ''
    return `<Audio ${i + 1}>: reference - its vocal timbre guides the dialogue delivery of ${subj}.`
  })
  // 多视角提示提升全局（2026-10-09 治本）：原 per-ref 尾注对每个角色重复 ~85 字符，而它是
  // 通用规则——有角色 ref 时输出一条全局句即可（3 角色镜省 ~170）。语义不变。
  // ★ 判据 E（2026-10-xx）：这条是**注入型**声明——写进 subject_definitions 等于给模型一条
  // "这些主体都在画面里"的指令，所以必须取**可见集**，不能取全集。
  // 旧实现 `refs.some((r) => r.kind === 'character')` 取的是全集：本镜只要有角色参考图
  // （含只闻其声的画外说话人）就输出，等于告诉模型"他也在画面里"，与同一条 prompt 里
  // 的 `<Subject N> off-screen` 直接互斥——同一句 prompt 两条相反指令，是"多出角色"的
  // 注入路径。可见集复用 shownCharRefs（与 summary `shows` 同一套），不另算一份。
  const multiViewGlobal = shownCharRefs.some(({ r }) => picNum(r))
    ? 'Non-front-facing characters use the matching view from their own <Picture N>, not its front view.'
    : ''
  parts.push([visualRetention, multiViewGlobal, ...audioRetention].filter(Boolean).join('\n'))

  const characterNames = refs.filter((r) => r.kind === 'character').map((r) => r.label)
  const sceneNames = refs.filter((r) => r.kind !== 'character').map((r) => r.label)
  // 画外说话人没有图槽（subjectNum 为 null），取不到 refs 里的标签，直接用音色条目自带名。
  const voicedNames = audioRefs.map((a) => String(a?.label || '').trim() || (a?.subjectNum ? refs[a.subjectNum - 1]?.label : '')).filter(Boolean)
  // A derived world-state snapshot is usable only when every explicit @subject is
  // represented by an asset mounted on this shot. A stale snapshot must not force
  // H3 to render an unreferenced character (or reconcile contradictory framing).
  const assetAliases = (r, names, ids) => [r.label, r.labelEn, r.sourceName,
    ...(ids.length === names.length && r.assetId != null ? names.filter((_, i) => ids[i] != null && Number(ids[i]) === Number(r.assetId)) : [])].filter(Boolean)
  const currentCharacterRefs = refs.filter((r) => r.kind === 'character' && shotNamesForRef(r).some((name) => visibility.visibleNames.includes(name)))
  const propNames = parseNames(shot.prop_assets || shot.propAssets).map(String)
  const propIds = parseIdArr(shot.prop_ids_json)
  const currentPropRefs = refs.filter((r) => r.kind === 'prop' && (
    (propIds.length === propNames.length && r.assetId != null && propIds.some((id) => id != null && Number(id) === Number(r.assetId)))
    || [r.label, r.labelEn, r.sourceName].some((name) => name && propNames.includes(String(name)))
  ))
  const declaredWorldStateNames = [
    ...currentCharacterRefs.flatMap(shotNamesForRef),
    ...currentSceneRefs.flatMap((r) => assetAliases(r, declaredSceneNames, pairedSceneIds)),
    ...currentPropRefs.flatMap((r) => assetAliases(r, propNames, propIds)),
  ].filter(Boolean)
  const knownWorldStateNames = refs.flatMap((r) => [r.label, r.labelEn, r.sourceName]).filter(Boolean)
  const worldStateInRaw = filterOffscreenStateEntries(shot.world_state_in || shot.worldStateIn || '')
  const worldStateOutRaw = filterOffscreenStateEntries(shot.world_state_out || shot.worldStateOut || '')
  const stateIn = filterWorldStateEntries(worldStateInRaw, declaredWorldStateNames, knownWorldStateNames)
  const stateOut = filterWorldStateEntries(worldStateOutRaw, declaredWorldStateNames, knownWorldStateNames)
  // 段内非首镜（无存量结构）的进镜态承接上镜末帧原文，先去掉只对上一镜机位成立的取景说法
  // （位置 / 相对镜头朝向 / 光位），只留姿态、接触与持物；见 stripCarriedFraming。
  const textStateAfterCut = para && Number(para.index || 1) > 1 && !hasStructuredInitialState
  const worldStateInSource = textStateAfterCut ? stripCarriedFraming(stateIn.value) : stateIn.value
  const worldStateOutSource = stateOut.value
  const worldStateInUsable = !worldStateInRaw || Boolean(worldStateInSource)
  const worldStateOutUsable = !worldStateOutRaw || Boolean(worldStateOutSource)
  // 逐镜声景去底噪（2026-12-18，仅多切段）：段内各镜的 overall_soundscape 是 normalize 从段级
  // 回填的同一段底噪，此前它与本镜音效/人声并成一句逐镜重译——同一段底噪在出片稿里被换着
  // 说法写 N 遍（实测段539：段级 1 遍 + 逐镜 5 遍）。这里把回填底噪从本镜翻译源里摘掉，
  // 逐镜英文只剩本镜音效/人声；段级底噪由 compileSegmentCard 的段级声景翻译单独写一次。
  // 骨架头模式与逐镜段落模式同一判据 → 同一镜两次调用命中同一份译文缓存，不多发翻译请求。
  // 单镜段、以及自带独立声景文本的镜不摘除，译文逐字不变。
  const multiShotSegment = Boolean((para && Number(para.shotCount) > 1) || (segHdr && Number(segHdr.shotCount) > 1))
  const dropShotBed = multiShotSegment && ctx.__segmentBedEnReady === true && shotSoundscapeIsSegmentBed(shot, ctx.__segmentSoundscapeZh)
  // final_frame 已是末态的唯一成片载体时，world_state_out 只用于数据兼容，不再送给翻译器；
  // 否则同一份末态要翻两次、还可能在预算验收里互相拖累。末帧参考图存在时仍需末态文本兜底。
  const dropRedundantWorldOut = Boolean(clean(shot.final_frame || shot.finalFrame || ''))
    && !refs.some((ref) => ref?.kind === 'endframe')
  const translationShot = {
    ...shot,
    ...(dropShotBed ? { overall_soundscape: '', overallSoundscape: '' } : {}),
    world_state_in: worldStateInSource, worldStateIn: worldStateInSource,
    ...(dropRedundantWorldOut
      ? { world_state_out: '', worldStateOut: '' }
      : { world_state_out: worldStateOutSource, worldStateOut: worldStateOutSource }),
    ...(ctx.__translationFields || {}),
  }
  // 动作栏里与本镜台词重复的引文在翻译前摘掉（判据见 stripRedundantDialogueQuotes 注释）。
  {
    const actionSource = String(translationShot.action_note || translationShot.actionNote || '')
    if (actionSource) {
      const stripped = stripRedundantDialogueQuotes(actionSource, shot.dialogue ?? shot.dialogue_json ?? null)
      if (stripped !== actionSource) {
        translationShot.action_note = stripped
        translationShot.actionNote = stripped
      }
    }
  }
  if (process.env.H3_BUDGET_DEBUG === '1' && !ctx.__skeletonPass) {
    console.log('[h3-translation-source]', JSON.stringify({
      shot: shot.shot_number,
      description: translationShot.description,
      world_state_in: translationShot.world_state_in,
      world_state_out: translationShot.world_state_out,
      final_frame: translationShot.final_frame,
    }))
  }
  const translated = { ...(await tr(translationShot, { characterNames, sceneNames, voiceClone: audioRefs.length > 0, voicedNames, presetWorldState })) }
  const translatedIn = filterWorldStateEntries(translated.world_state_en, declaredWorldStateNames, knownWorldStateNames, { requireEnglish: true })
  const translatedOut = filterWorldStateEntries(translated.world_state_end_en, declaredWorldStateNames, knownWorldStateNames, { requireEnglish: true })
  translated.world_state_en = translatedIn.value
  translated.world_state_end_en = translatedOut.value
  if (!worldStateInUsable) translated.world_state_en = ''
  if (!worldStateOutUsable) translated.world_state_end_en = ''

  // 首尾状态独立翻译通道（2026-09-27 治本）：主翻译批次是大 batch（description/action/声景/配乐/语气
  // 一起送），一旦整体失败或含中文降级，首尾约束就跟着一起丢——上一镜末态在本镜被重置，
  // 镜间主体/朝向漂移（实测 1-2→1-3 跳帧）。
  // 关键点：world_state_in/out 是**本镜构图的第一硬约束**，不该被大 batch 的成败绑架。
  // 此处用 translateWorldStateOnly（最小请求、独立超时、独立重试）单独补齐——
  // 中文源在、英文仍空时才触发；已有英文（主批次）时零开销、零行为变化。
  // 预算遍（__skeletonPass）不触发，避免为量长度白跑一次 LLM 调用（那是纯浪费，且骨架遍本就不产出 prompt）。
  if (!ctx.__skeletonPass) {
    const fallbackStateIn = String(translationShot.world_state_in || translationShot.worldStateIn || '').trim()
    const fallbackStateOut = String(translationShot.world_state_out || translationShot.worldStateOut || '').trim()
    const needIn = worldStateInUsable && !String(translated.world_state_en || '').trim() && fallbackStateIn
    const needOut = worldStateOutUsable && !String(translated.world_state_end_en || '').trim() && fallbackStateOut
    if (needIn || needOut) {
      // 依赖注入点：测试可传 ctx.worldStateTranslator 替换真实 LLM 通道，
      // 否则单测会发出真实 LLM 请求，结果受网络/并发环境影响（全量跑 flaky 的实锤根因）。
      const wsTranslate = typeof ctx.worldStateTranslator === 'function' ? ctx.worldStateTranslator : translateWorldStateOnly
      try {
        const ws = await wsTranslate(
          needIn ? fallbackStateIn : '',
          needOut ? fallbackStateOut : '',
          { characterNames, sceneNames, shot },
        )
        if (needIn && String(ws.world_state_en || '').trim() && !CJK_DIRTY_RE.test(ws.world_state_en)) {
          translated.world_state_en = ws.world_state_en
        }
        if (needOut && String(ws.world_state_end_en || '').trim() && !CJK_DIRTY_RE.test(ws.world_state_end_en)) {
          translated.world_state_end_en = ws.world_state_end_en
        }
        if (ws.failed && canonicalPass) {
          console.warn(`[v4Video] shot ${shot.id || '?'} 首尾状态独立翻译失败（${ws.reason || '原因未知'}）：本镜首帧/末帧构图约束仍缺失（库内无英文副本），镜间衔接有漂移风险`)
        }
      } catch (e) {
        if (canonicalPass) {
          console.warn(`[v4Video] shot ${shot.id || '?'} 首尾状态独立翻译异常：${e.message}`)
        }
      }
    }
  }

  // 中→英资产名替换（口径唯一事实源见 makeAssetNameTranslator 注释）
  const zhNamesToEn = makeAssetNameTranslator(refs, ctx.extraNameMap)
  translated.description_en = zhNamesToEn(translated.description_en)
  translated.action_note_en = zhNamesToEn(translated.action_note_en)
  translated.soundscape_en = zhNamesToEn(translated.soundscape_en)
  translated.music_en = zhNamesToEn(translated.music_en)
  translated.tone_en = zhNamesToEn(translated.tone_en)
  // 译名替换后的译文快照出口（2026-11-22）：段装配器的表演行/情绪告警需要逐镜译文
  //（goal_en 等），经此回调捕获，避免为拿一个字段重复调翻译器。
  ctx.__onTranslated?.(translated)
  // 画外条目在英文侧一律剔除（与 shotEnglish.js 落库过滤同口径，此处是编译期二次闸）：
  // H3 cfg=1 下负向 guidance 数学上无效，"X is off-screen, at …" 会被当成「点名 X + 给位置」
  // 渲染出来。三条英文来源（库内 _en 副本 / 主翻译批次 / 首尾状态独立通道）都在这一行之前
  // 汇入 translated，故在此单点过滤即全覆盖——存量脏副本与翻译回潮都挡在消费侧之前。
  const finalStateIn = filterWorldStateEntries(translated.world_state_en, declaredWorldStateNames, knownWorldStateNames, { requireEnglish: true })
  const finalStateOut = filterWorldStateEntries(translated.world_state_end_en, declaredWorldStateNames, knownWorldStateNames, { requireEnglish: true })
  translated.world_state_en = finalStateIn.value
  translated.world_state_end_en = finalStateOut.value
  const removedStateEntries = [...stateIn.removed, ...stateOut.removed, ...translatedIn.removed, ...translatedOut.removed, ...finalStateIn.removed, ...finalStateOut.removed]
  if (canonicalPass && removedStateEntries.length) {
    const removedNames = [...new Set(removedStateEntries.flatMap((entry) => entry.subjects.length ? entry.subjects : [entry.entry]))]
    recordAlert({
      episodeId: shot.episode_id ?? null, shotId: shot.id ?? null, shotNumber: shot.shot_number,
      source: 'continuityBreak', level: 'warn', fingerprintHint: 'world-state-current-shot-filter',
      message: `镜 ${shot.shot_number} 的世界状态已逐条排除当前不可见、未挂载或英文不合规的登记：${removedNames.join('、')}；其余合法条目继续用于本镜开场与收尾`,
      detail: JSON.stringify({ removed: removedStateEntries }).slice(0, 2000),
    })
  }

  const shotSize = translateShotSize(shot.shot_type)
  // 以远景为构图内容的景别档（出片英文口径，见 shotTypes.SHOT_SIZE_MAP）。
  // 画面范围约束只收中近景档，这几个档不收——否则会把该看到的远景也赶出画面。
  const WIDE_SHOT_SIZE_EN = [
    'extreme long establishing shot', 'long establishing shot', 'extreme wide shot', 'wide shot', 'medium-wide shot',
  ]
  const cameraMove = translateCameraMovement(shot.camera_movement)
  // 机位的前/后符号（2026-10-26）：「侧45度」在中文语境默认是正面系 3/4（对话默认机位），
  // 但英译 "45-degree three-quarter side view" 丢掉了前/后信息——模型只能靠人物朝向与运镜
  // 自行补，实测把机位放到人物背后（seg240：一二背对、布布正脸朝镜头跑）。此处按 wsi 声明
  // 的朝向补回 front/rear，未声明或混合时保持中性，不替分镜猜。
  const cameraAngle = translateCameraAngleElevation(
    shot.camera_angle,
    shot.camera_elevation ?? shot.cameraElevation,
    cameraViewSideOf(shot.world_state_in || shot.worldStateIn, { names: shotCharacterNames(shot.characters), description: shot.description }),
  )
  const lensClause = translateLens(shot.lens)
  // 镜头级色调（Skill 五层色彩）：与 sceneLighting 不是一回事——后者是场景图/场景英文摘要
  // 带来的整场环境光（且 lighting_en 已退出提取契约，实测常为空），前者是分镜逐镜定下的
  // palette/饱和度/胶片/颗粒/光晕。此前本字段有值却从不读取，等于分镜定的影调在出片时
  // 整段丢失（库内 17/17 镜全有值）。接在 shot1 末尾，与 lensClause 同口径：有值才拼。
  const colorGradeClause = config.video?.h3ColorGrade !== false
    ? translateColorLighting(shot.color_lighting || shot.colorLighting, { bansFilmLook: ctx?.styleBansFilmLook })
    : ''
  const voiceClone = audioRefs.length > 0
  const rawAction = cjk
    ? cleanDesc(translated.action_note_en || shot.action_note)
    : cleanDesc(pickEnglish(translated.action_note_en) || stripResidualCjk(translated.action_note_en) || pickEnglish(shot.action_note))
  const rawVisual = cjk
    ? cleanDesc(translated.description_en || shot.description)
    : cleanDesc(pickEnglish(translated.description_en) || stripResidualCjk(translated.description_en) || pickEnglish(shot.description))

  let actionDesc = rawAction
  let visualDesc = rawVisual

  // 回填 summary 段（官方 ref-en §3：summary 需描述 "the main subjects, shot flow, and roles
  // of the reference assets"）。原实现只罗列主体/锚点/音色，缺 shot flow；官方完整示例的写法是
  // "The target video shows <Subject 3> eating a cookie in <Subject 1>. <Subject 4> enters..."，
  // 即用一句叙事串起主体。
  // 取材修正（2026-10-14，官方对齐）：原实现取已翻译英文描述的**首句**，但首句在多数镜里是
  // **构图陈述**——实测段143 取到的是 "The frame is a slightly high-angle, side 45-degree medium
  // close-up set in Sunny Bedroom."，三个问题一次踩全：
  //   ① 构图陈述进了 summary，与官方「summary 概括任务/目标视频/参考关系」的职责不符；
  //   ② 与 detailed_description 的 [Shot 1] 开头逐字重复；
  //   ③ 首句常写裸资产名（Sunny Bedroom）而非已定义标签，撞官方「summary 只使用
  //      subject_definitions 已定义的标签」；而同一段下一句又写 "is set in <Subject 4>"，
  //      同一主体在一段里被两种指称各说一遍。
  // 改法：**取首个点名「角色/道具」主体的句子**（角色/道具有叙事动作；只点名场景的是构图句，
  // 不算）。候选句过长（>240 字符）顺延，全无候选则退回任一已挂资产名命中的句子，仍无则空串
  // （summary 只剩任务/时长/参考关系句，同样合规）。选中句再按官方 §3「summary 只使用已定义
  // 标签」做一次标签归一（裸名 → <Subject N>）。
  // taggableSubjects 的定义提前到此处：summary 流句的标签归一与 detailed_description 的
  // 首现打标共用同一张表（两处各写一份必然漂移——画风毒词/动词表都吃过这个教训）。
  const taggableSubjects = taggableSubjectsOf(refs, { cjk, isSupplementary: (r) => supplementaryRefs.has(r) })
  const flowSubjectNames = taggableSubjects
    .filter((r) => r.kind === 'character' || r.kind === 'prop')
    .map((r) => r.name)
  const flowAnyNames = taggableSubjects.map((r) => r.name)
  // 多切段且镜头流程行成立时（2026-12-18）：流句不再取 [Shot 1] 画面描述——段装配器会在 summary
  // 末尾给出逐镜动作的 Shot flow 行，流句只是把 [Shot 1] 正文的一句再抄一遍（实测段539 该句
  // 330 字符，与正文逐字重复）。此时主体改回「shows <Subject N>」罗列——原罗列正是因流句
  // 点名了主体才被略去。单镜段 / 流程行不成立的段逐字不变。
  const summaryUsesShotFlow = Boolean(segHdr && Number(segHdr.shotCount) > 1 && ctx.__shotFlowPlanned)
  const flowSentence = summaryUsesShotFlow ? '' : (() => {
    const sents = String(visualDesc || '').match(cjk ? /[^.!?。！？]{10,}[.!?。！？]/g : /[^.!?]{10,}[.!?]/g) || []
    const lines = sents.map((s) => s.trim())
    const hasName = (s, names) => names.some((n) => n && s.includes(n))
    const subjectTier = lines.filter((s) => hasName(s, flowSubjectNames))
    const anyTier = lines.filter((s) => /<Subject \d+>/.test(s) || hasName(s, flowAnyNames))
    const pick = subjectTier.find((s) => s.length <= 240) || subjectTier[0]
      || anyTier.find((s) => s.length <= 240) || anyTier[0] || ''
    if (!pick) return ''
    return /<Subject \d+>/.test(pick) ? pick : tagSubjectFirstMentions(pick, taggableSubjects)
  })()
  // 流句里已点名的主体不再重复罗列（"In a wide shot, A walks..." + "shows <Subject 1> (A)"
  // 是同一主体说两遍）；只补流句未覆盖的锚点/场景/道具/音色层面。
  const summaryRoleBits = summaryBits.filter((b) => summaryUsesShotFlow || !b.startsWith('shows '))
  const summaryRoles = summaryRoleBits.length
    ? (summaryRoleBits.length === 1 ? summaryRoleBits[0] : `${summaryRoleBits.slice(0, -1).join(', ')}, and ${summaryRoleBits[summaryRoleBits.length - 1]}`)
    : ''
  // 占位符是段名本身（parts 里存的就是 'summary:'），回填时必须保留段名——
  // 直接覆盖整个槽位会把段名抹掉，H3 侧就找不到这一段的边界了。
  // 官方对齐（2026-10-14）：切点时间由各后镜段首的官方句式声明（[Shot N] At MM:SS.mmm, the camera
  // cuts to …），summary 不再重复切点与守卫信息——官方 summary 只描述任务、目标视频与参考关系。
  // 单切镜/单镜调用保持 "single-shot clip" 原句式逐字不变。
  // 冠词修正（2026-10-14）：原实现硬写 "a"，实测产出 "The target video is a 8-second clip …"
  // ——喂给模型的英文本身带语法错误。8/11/18/80… 这些以元音音素开头的数词要写 "an"。
  const durArticle = /^(?:8|11|18|80|800)\b/.test(String(duration)) ? 'an' : 'a'
  const durationPhrase = segHdr && segHdr.shotCount > 1
    ? `${durArticle} ${duration}-second clip containing ${segHdr.shotCount} shots`
    : `${durArticle} ${duration}-second single-shot clip`
  parts[summarySlot] = ['summary:',
    `${taskPrefix} The target video is ${durationPhrase}${style ? ` in the reference style (${styleShort || style})` : ''}.`
    + (flowSentence ? ` ${flowSentence}` : '')
    + (summaryRoles ? ` The target video ${summaryRoles}.` : '')
    + (!flowSentence && !summaryRoles ? ' It is a single generation shot built only from its described content.' : ''),
  ].join('\n')

  // 段骨架模式（任务#4）：subject_definitions / summary / retention_analysis 已齐，
  // 交回段装配器续写 detailed_description 与声景/配乐（官方六段顺序由装配器保证）。
  if (segHdr) return parts.join('\n')

  // 视频链路不读取 IMD。若作者字段没有可靠英文编译结果，保留为空并由语义门禁阻断；
  // 不从图像提示词的 M2/M4 旁路猜测视频叙事或动作。
  const dlgLines = []
  const distinctTones = new Set(vocalEvents.map((ev) => clean(ev.d?.tone)).filter(Boolean))
  const toneFallbackEn = distinctTones.size <= 1 ? (cjk ? clean(translated.tone_en) : pickEnglish(translated.tone_en)) : ''
  const shotEnd = shotEndBound
  // 每句画内台词都把口型绑定到自己的具名说话人。整镜出现“开合”不能证明
  // 本句说话人在动嘴（它可能描写听者或非台词动作），因此不按动作词有条件补写。
  // 画外/旁白只绑定声音归属，保留既有表情和非台词嘴部动作。
  for (const ev of vocalEvents) {
    const { d, who, text, subjIdx } = ev
    const rawTone = normalizeTone(translateTone(d?.tone) || toneFallbackEn)
    const toneEn = voiceClone ? deShout(rawTone) : rawTone
    const sId = (subjIdx >= 0 ? speakerIdMap.get(subjIdx + 1) : null)
      || (speakerIds instanceof Map ? speakerIds.get(who) : null)
    // 台词行主体必须**具名**：`the character` 是开放指代（带 (Sx) ID 却没有指称更糟，
    // 模型会自由指派 → 串角色）。判据：引用与资产表逐字一致，多语言下不翻译。
    //   · 有图槽 → <Subject N>（主路径，官方 ref-en §5.4）
    //   · 无图槽（画外/未声明）→ 取音色条目里的英文名；无英文名则取中文名——
    //     中文名是与资产表逐字一致的确定性指称，胜过开放指代（CJK 残留是次生代价）
    //   · 都没有（台词本身没写说话人）→ **不写主语**：宁可裸 <d>，也不写 `the character`
    //     这类开放指代——它会把音色/话语安到画内某个可见角色身上（静默错配）。
    const namedSpeaker = subjIdx >= 0 ? `<Subject ${subjIdx + 1}>` : (offscreenName(who) || '')
    const speakerRef = namedSpeaker ? `${namedSpeaker}${sId ? ` (${sId})` : ''}` : ''
    // 台词不输出时间前缀（2026-11-05 根因修复）：官方 base-en §4.4 的台词行一律裸写
    // `says: <d>…</d>`，全文唯一合法时间戳是切点 [Shot N] At MM:SS.mmm。旧实现自造
    // `At X.XXs` 台词前缀（startTime−段起点=段内绝对钟），与同块动作拍点（镜内相对钟）
    // 格式同为 S.SS、时钟相反，模型无法消歧（段436 成片逐拍错落实证）；且该前缀引用的
    // "官方对齐行约定"在官方原文中不存在。startTime 仅用于路由：归镜、下方 carriesOver /
    // truncated 判定，不进提示词文本。
    // 官方 base-en.txt §4.4：同一句台词跨切点时，在两侧连接点标 <scenetrans> 并写明音频跨切连续。
    // 判据基准（2026-11-06 段442 实证修正）：台词时间前缀删除后，startTime/endTime 只剩这两个
    // 路由用途，且两者需要**不同基准**——carriesOver 比「本镜起点」（这句是否从上一切点延续），
    // truncated 比「整段视频结尾」（段=一次生成，段内非末镜的镜尾不是视频结尾）。
    // 旧实现两处都错：shotStart 为已删除的台词前缀被换成段起点，导致段内跨镜延续漏标
    // scenetrans；truncated 用本镜 end_time，导致段442 镜1 台词 endTime=11.5 仅超本镜尾 0.5s
    // 就被误标 <cutoff>「被视频结尾截断」，而它后面还有整段 4s（成片这句完整说完）。
    const lineShotStart = para ? (Number(shot.start_time) || shotStart) : shotStart
    const clipEnd = para ? (shotStart + (Number(para.segmentDuration) || 0)) : shotEnd
    const carriesOver = d?.startTime != null && Number(d.startTime) < lineShotStart - 0.001
    // 官方 §4.4：语音被视频结尾截断时标 <cutoff>。用真实 endTime 判定，不做估算。
    const truncated = d?.endTime != null && d.endTime !== '' && Number(d.endTime) > clipEnd + 0.001
    // 画外说话人（subjIdx<0，本镜没进图槽）也要接上音色：按名字在音色条目里找画外条目
    // （subjectNum 为 null 的那一条），否则音色挂了但台词行不引用 → 挂了素材 prompt 不提。
    const aIdx = subjIdx >= 0
      ? audioRefs.findIndex((a) => a.subjectNum === subjIdx + 1)
      : (who ? audioRefs.findIndex((a) => !a.subjectNum && (a.label === who || (a.labelEn && a.labelEn === who))) : -1)
    // 官方 ref-en.txt §5.4：说话人标签 + 说话动作 + 语气/音色，全部写在 <d> 之外，用逗号接 <d>：
    //   <Subject 2> (S1) turns toward the woman and says, <d>...
    //   <Subject 3> (S1) replies in the same clear youthful voice referenced from <Audio 1> with an amused cadence, <d>...
    // 项目的 toneEn 已是从镜头数据翻译出的完整状语短语（in a hushed tone / gently / through gritted teeth ...），
    // 直接作插入语接在 says 之后即可，不再自造与数据无关的固定副词（如 "softly and steadily"）。
    // 无指称的台词行（本句没写说话人）必须**同时剥掉音色**：音色一旦挂上又无人认领，
    // 模型会把它安到画内某个可见角色身上——那不是"没音色"，是"音色挂错人"。
    const timbreClause = (aIdx >= 0 && namedSpeaker) ? ` in the voice timbre referenced from <Audio ${aIdx + 1}>` : ''
    // 旁白保留 says in an off-screen voiceover 句式；画外声音需明确不驱动画内说话口型。
    // 口型同步与嘴部几何分开：不为防对口型而覆盖资产嘴形或已声明的表情/非台词动作。
    // 官方 ref-en §5.4 同时要求（Ref2VA 模式）："If the same subject speaks off-screen, keep
    // the same form and mark it as `off-screen`"——<Subject N> (Sx) 后跟 off-screen 标记。
    // dialogue[].offscreen 缺省/为假 → 画内说话，走原有句式，行为不变。
    // 【契约现状（2026-10-xx 更新）】dialogue 元素契约原先**没有 offscreen 这个位置**
    // （旧字段集：character / endTime / startTime / text / tone），本分支曾是死代码；
    // 现由分镜侧（skillContract.js 的 dialogue 形状 + storyboardRules.dialogueOffscreenRule）
    // 产出该布尔，本分支对新生成分镜生效。存量分镜未回填（回填只能靠反推，而反推被否决），
    // 故存量镜仍走"画内说话"句式——这是预期行为，不是漏改。
    const offscreen = d?.offscreen === true || d?.offScreen === true || d?.offscreen === 1
    // voiceover 布尔（旁白/内心独白），与 offscreen 正交，同一套三写法兼容。
    const voiceoverLine = d?.voiceover === true || d?.voiceOver === true || d?.voiceover === 1
    // §4.4 逐字短语的分流（官方 base-en §4.4：voiceover 必须用 `says in an off-screen voiceover`）：
    //   键是「是不是旁白/心声」，不是「人在不在画面」——这两件事正交。旧实现只按 offscreen
    //   判定，把 (F,T)「可见角色说心声」漏掉、把 (T,F)「叙事内画外喊话」误套旁白句式。
    //   契约口径（skillContract.js dialogue 形状 / storyboardRules.dialogueOffscreenRule）：
    //   voiceover 稀疏可选，「仅内心独白/旁白写 true，其余省略；画外喊话不填」——
    //   即**省略 ≡ false**，不存在「字段还没产出」的第三态，故直接以 voiceoverLine 为键。
    //   （曾考虑「键不存在时回退 offscreen」以照顾只产 offscreen 的存量镜：实测全库 101 镜 /
    //   7 条台词里 offscreen 键出现 0 次，该态并不存在；而回退会把契约明确要求省略 voiceover
    //   的画外喊话整类误判成旁白，代价远大于收益，已否决。）
    //   (T,F) 不套旁白逐字短语；下方仍明确画内角色不对这句画外词语做口型。
    const useVoiceoverPhrase = voiceoverLine
    // 只约束可见角色，且本镜有画内真说话时不追加全体约束，避免压制合法台词。
    const hasVisibleCharacter = shownCharRefs.length > 0
    const hasOnScreenSpeech = vocalEvents.some((ev) => {
      const d = ev.d || {}
      if (d.offscreen === true || d.offScreen === true || d.offscreen === 1) return false
      if (d.voiceover === true || d.voiceOver === true || d.voiceover === 1) return false
      return ev.subjIdx >= 0 && !isOffscreenRef(refs[ev.subjIdx])
    })
    const needArticulationGuard = hasVisibleCharacter && !hasOnScreenSpeech && (offscreen || voiceoverLine)
    const offscreenTail = needArticulationGuard
      ? (offscreen
        ? ' while the on-screen characters retain their prescribed facial expressions, their mouths closed.'
        : ' while the corresponding on-screen character\'s lips remain completely closed.')
      : ''
    // voiceover 用冒号接 <d>（官方示例：`says in an off-screen voiceover: <d>`）；
    // 语气作插入语放逐字短语之后，不破坏 "says in an off-screen voiceover" 本身。
    const onScreenLine = !offscreen && !useVoiceoverPhrase && subjIdx >= 0 && !isOffscreenRef(refs[subjIdx])
    const lipMoveClause = onScreenLine
      ? ' mouth movements naturally syncing to the dialogue,'
      : ''
    const toneClause = useVoiceoverPhrase
      ? (toneEn
          ? ` says in an off-screen voiceover${timbreClause}, ${toneEn}:`
          : ` says in an off-screen voiceover${timbreClause}:`)
      : (toneEn
          ? ` says, ${toneEn}${timbreClause},${lipMoveClause}`
          : ` says${timbreClause},${lipMoveClause}`)
    const scenetransLead = carriesOver ? '<scenetrans> ' : ''
    const carryNote = carriesOver ? ' This line carries over from the previous shot and remains audible across the cut.' : ''
    const cutoffMark = truncated ? '<cutoff>' : ''
    const cutoffNote = truncated ? ' This line is truncated by the end of the video.' : ''
    // 语言标签（官方 §4.4）：按台词实际语言标注，不再写死 [Chinese]——标错语言会让
    // H3 按错误语言处理音色与口型。detectDialogueLang 为确定性字符统计，无法判定回退 Chinese。
    const langTag = config.video?.h3LangTag !== false ? detectDialogueLang(text) : 'Chinese'
    // ref-en §5.4：画外说话的主体标签后追加 off-screen 标记（keep the same form and mark
    // it as `off-screen`）。
    // 前置条件已从 `subjIdx >= 0`（有没有图槽）改为 `namedSpeaker`（能不能具名）：
    // 旧前置是历史遗留——那时 offscreen 只能从槽位反推；现在它来自 dialogue[].offscreen，
    // 与槽位无关。画外说话人即便没进图槽（不占槽的中间态）也要拿标记，否则模型收到的
    // 是"旁白狼说了句话"而没有任何"他不在画面里"的位置声明。
    // 形态保持同一：具名台词行是 `旁白狼 (S2) says`，加标记后是 `旁白狼 (S2) off-screen says`
    // ——(Sx) 说话人 ID 不能丢（§5.4 要求 keep the same form）。
    const speakerRefTagged = offscreen && namedSpeaker ? `${speakerRef} off-screen` : speakerRef
    // 无说话人台词（(a) 形态）：不写主语、不写语气/音色引导，只留裸 <d>（保留
    // cutoff/scenetrans 标记）。判据：不归属任何人 > 错配给某个可见角色。
    const head = namedSpeaker ? `${scenetransLead}${speakerRefTagged}${toneClause}` : `${scenetransLead}`.trimEnd()
    // 呼语消歧（2026-10-26 seg-240 事故）：台词以「本镜另一角色名」开头（如「一二，等等我嘛」）
    // 时，<d> 内是 CJK 原文、英文 prompt 里角色却是罗马化名（Yi Er）——模型无从知道开头的
    // 「一二」是在喊人，纯数字式名字会被读成数数，说话人随之停下数着说。在 </d> 后用正面
    // 陈述标注该词是被呼叫角色的名字。措辞纪律：只写它「是什么」，绝不写 not a number——
    // H3 cfg=1 下正向 prompt 里的否定词会被全额执行成反面语义。判据全部来自数据
    // （refs 角色名 × 台词开头），不写死任何角色名；名字后面必须跟停顿/标点才算呼语，
    // 避免把「以该角色名开头的长句」误伤成呼语以外的语义。
    const addressedTail = (() => {
      const lead = String(text || '').trim().replace(/^[@\s"'“”「『（(【[]+/, '')
      if (!lead) return ''
      const hit = refs.findIndex((r, i) => {
        const n = String(r?.label || '').trim()
        if (!n || r.kind !== 'character' || i === subjIdx) return false
        if (n === who || (r.labelEn && r.labelEn === who)) return false
        return lead === n || (lead.startsWith(n) && /^[\s，、,．。:：!！?？…—~～]/.test(lead.slice(n.length)))
      })
      if (hit < 0) return ''
      const calledName = String(refs[hit].label || '').trim()
      const calledEn = String(refs[hit].labelEn || '').trim()
      // 数字式名字（全字为汉字数字/阿拉伯数字，如「一二」）对音轨侧是强歧义：文字侧知道是人名，
      // 语音侧仍可能按数数节读（逐字停顿 "yī… èr…"），说话人随之站定数读（seg-240 成片实锤）。
      // 对这类名字追加投递指引：一口气连着喊、直接接后面的词。措辞全正面（cfg=1 否定即正向）。
      const NUMERAL_NAME_RE = /^[零一二两三四五六七八九十百千万〇0-9]+$/
      const delivery = NUMERAL_NAME_RE.test(calledName)
        ? ' — one name called out in a single breath, flowing straight into the words that follow'
        : ''
      return ` The leading "${calledName}" is the name of <Subject ${hit + 1}>${calledEn ? ` (${calledEn})` : ''}, spoken here as a call to that character${delivery}.`
    })()
    const listenerSubjects = onScreenLine ? shownCharRefs.filter(({ i }) => i !== subjIdx)
      .map(({ i }) => `<Subject ${i + 1}>`) : []
    const ownershipTail = namedSpeaker
      ? ` ${namedSpeaker} alone delivers this line.` + (listenerSubjects.length
        ? ` ${listenerSubjects.join(' and ')} retain their directed expressions and nonverbal actions, their mouths closed.` : '')
      : ''
    dlgLines.push(`${head}${head ? ' ' : ''}<d>[${langTag}] ${text}</d>${offscreenTail}${addressedTail}${cutoffMark}${carryNote}${cutoffNote}${ownershipTail}`)
  }

  const ddParts = []
  // 官方对齐（2026-10-14）：画风声明与全局保真块属"整条生成"级约束——官方 ref-en §5.2 要求画风
  // 在 [Shot 1] 前声明一次；段内切段的后镜段落（__paragraph.index ≥ 2）不再逐镜复制
  //（原实现 2 镜段重复 2 份、4-5 镜段重复 4-5 份，白耗 7000 字符预算约三成）。
  const repeatSegmentBlocks = !!ctx.__paragraph && Number(ctx.__paragraph.index || 1) > 1
  if (style && !repeatSegmentBlocks) {
    // W2：结构化预设下 compactStyle 已含渲染登记与禁项，不再套 "cinematic," 硬前缀
    //（cinematic=电影写实寄存器，与吉卜力类动画风自相矛盾，1168 事故放大器）。
    ddParts.push(compactStyle
      ? `Art: ${style}.`
      : `The target video is in a cinematic, ${style} style.`)
  }
  // 画风槽位英文块（2026-10-19）：紧跟画风登记句，同属"整条生成"级约束，
  // 段内后镜与画风句同步去重（repeatSegmentBlocks）。空串 = 无槽位，逐字不变。
  if (styleSlotEn && !repeatSegmentBlocks) ddParts.push(styleSlotEn)
  if (combatNote) ddParts.push(pickEnglish(combatNote) ? cleanDesc(combatNote) + '.' : '')
  // 全局负面约束（2026-10-11 治本）：H3 无 negative 槽，负面约束作为独立文本块注入
  // detailed_description，覆盖普通镜与打斗镜；h3GlobalNegative=false 时整体关闭。
  // 与打斗块去重：no magic aura/no energy effects 已移出 COMBAT_STYLE_EN，统一由此块承载。
  // 画风预设若已经把「无文字/水印/额外光晕 + 自然曝光」完整写进同段，就不再追加
  // 同义全局块；同一事实只说一次，也避免词预算被重复扣减。
  const styleTextForGlobalNegative = [style, styleSlotEn, combatNote].filter(Boolean).join(' ')
  const styleAlreadyCarriesGlobalNegative = /\btext\b/i.test(styleTextForGlobalNegative)
    && /\bwatermarks?\b/i.test(styleTextForGlobalNegative)
    && /\blogos?\b/i.test(styleTextForGlobalNegative)
    && /\bglow\b/i.test(styleTextForGlobalNegative)
    && /\bnatural exposure\b/i.test(styleTextForGlobalNegative)
  if (!repeatSegmentBlocks && !styleAlreadyCarriesGlobalNegative
    && config.video?.h3GlobalNegative !== false
    && String(config.video?.h3GlobalNegativeBlock || '').trim()) {
    const compactGlobalNegative = cleanDesc(config.video.h3GlobalNegativeBlock)
      .replace(/^No on-screen text, watermarks, logos or added glow;\s*natural exposure and consistent light$/i,
        'Clean uncaptioned raw cinema footage, text-free visual frame, no subtitles, no on-screen text, no watermarks; the frame stays free of logos and added glow, with natural exposure')
      .replace(/[.\s]+$/, '')
    ddParts.push(compactGlobalNegative + '.')
  }
  // 道具单实例锁（SKILL segment-splicing.md §D3 对齐，2026-10-19）：场景图与道具图同时投喂
  // 时，模型分不清「场景背景里的同款物件」和「道具参考图」是不是同一件——不声明就长出第二份
  // 实例（段164 白床单×绗缝被事故同型）。声明写死：道具图只定义外观材质、每件道具全片唯一、
  // 不新增第二件、不同时出现在两处/两种状态。
  if (!repeatSegmentBlocks) {
    const propLockNames = [...new Set(refs
      .filter((r) => r.kind === 'prop')
      .map((r) => (cjk ? (cleanShared(r.label) || '') : (resolveAssetName(r.labelEn, r.label) || '')))
      .filter(Boolean))]
    if (propLockNames.length) {
      ddParts.push(`One physical ${propLockNames.join(', ')}.`)
    }
  }
  // 首尾状态分别声明为 0.00s 与结束时必须成立的画面状态，避免把 world_state_out
  // 误当开场状态后，上一镜末态在本镜被重置。
  // 首尾状态是「谁在画面哪、什么姿态、面向哪」的直陈事实，先做中文标点归一
  // （「：」「·」直接进英文 prompt 是非法标点，见 shared.normalizeCjkPunct 注释），
  // 再 cleanDesc 收尾。放在此处而非翻译器：无论英文来自库内副本还是 LLM 盲翻都要过这一道。
  // 占位角色名归一（2026-09-27）：英文副本里的 Character A/B 换成中文 @主体名对应的真实英文标签
  // （zhNamesToEn 已含本镜参考图的中→英映射）。中文源是本镜主体的权威，占位名只是 LLM 自造占位。
  const resolvedWorldStateEn = cleanDesc(normalizeCjkPunct(resolvePlaceholderSubjectNames(
    String(translated.world_state_en || '').trim(),
    worldStateInUsable ? worldStateInSource : '',
    zhNamesToEn,
  )))
  const resolvedWorldStateEndEn = cleanDesc(normalizeCjkPunct(resolvePlaceholderSubjectNames(
    String(translated.world_state_end_en || '').trim(),
    worldStateOutUsable ? worldStateOutSource : '',
    zhNamesToEn,
  )))
  const worldStateEn = CJK_DIRTY_RE.test(resolvedWorldStateEn) ? '' : resolvedWorldStateEn
  const worldStateEndEn = CJK_DIRTY_RE.test(resolvedWorldStateEndEn) ? '' : resolvedWorldStateEndEn
  ctx.__onOpeningState?.(worldStateEn)
  // 首帧/末帧构图硬约束的英文源现为两级兜底（2026-11-22 中英双轨退役后）：① 主翻译批次；
  // ② translateWorldStateOnly 独立小通道（最小请求、独立超时重试，不被大 batch 成败绑架）。
  // 仍做「中文→英文位置/朝向词表」的确定性兜底是刻意不为：实测中文排版有歧义（「面向画面深处」
  // 同时含位置词与朝向词，规则解析会误判，错误约束比没有约束更糟）。两级都断时只保证「不静默」：
  // 如实上报降级。
  if (canonicalPass) {
    if (worldStateInUsable && !worldStateEn && worldStateInSource) {
      ctx.onDegrade?.({ kind: 'worldstate-in-lost', source: 'needs-llm-translate', text: '', shotId: shot.id ?? null })
    }
    if (worldStateOutUsable && !worldStateEndEn && worldStateOutSource) {
      ctx.onDegrade?.({ kind: 'worldstate-out-lost', source: 'needs-llm-translate', text: '', shotId: shot.id ?? null })
    }
  }
  // 首帧锚已下线（2026-10-04 用户拍板）：ffIdx 查找与三处 firstframe 声明一并移除，
  // 开场构图由 world_state 硬约束句 + 镜头语言列 + 场景图承担。
  const ctIdx = refs.findIndex((r) => r.kind === 'continuity')
  const efIdx = refs.findIndex((r) => r.kind === 'endframe')
  // ── 机位/视点前置（2026-11-23 二改，对齐 Context-IR 的信息顺序）──────────────
  // 实证：旧实现把机位句排在本镜段落的 50-55% 处（description 600-900 字符在前），
  // 模型读到机位时构图已被描述细节定型；IR 版把「机位+视点」放在第一句，1-1 实测
  // 机位出现在 27 字符处、成片执行更好。机位是画面的权威约束，应当先读。
  // 重排后：`[Shot N] <景别>. <机位 + 焦段 + 运镜>. <画面描述> …`（三句各自独立，
  // 不再用逗号把景别与 600 字描述粘成一句——旧写法让模型无法把「景别」单独读出来）。
  // 官方切点句式依赖镜标签后紧跟 `A|An `，此处景别仍是紧跟标签的第一个词，
  // openWithOfficialCut 的 `cuts to a <景别>` 不受影响。
  const upperFirstOf = (t) => {
    const s = String(t || '')
    return s ? s.charAt(0).toUpperCase() + s.slice(1) : s
  }
  const cameraAngleShortMap = {
    正面: 'front', 侧45度: '45-degree side', 侧面: 'side', 正侧: 'profile',
    背面: 'rear', 过肩: 'over-shoulder', 主观: 'POV', 主观视角: 'POV',
    俯拍: 'high angle', 仰拍: 'low angle',
  }
  const elevationShortMap = {
    平视: 'eye level', 微俯: 'slightly high', 俯拍: 'high angle', 大俯角: 'overhead',
    微仰: 'slightly low', 仰拍: 'low angle', 大仰角: 'steep low angle',
  }
  const cameraAngleShort = cameraAngleShortMap[shot.camera_angle] || String(cameraAngle || '')
    .replace(/^the camera is positioned\s+/i, '')
    .replace(/^at\s+/i, '')
    .replace(/\s+of the subject\b/i, '')
    .replace(/,\s*framing the back of the character\b/i, '')
    .replace(/,\s*facing the subject directly\b/i, '')
    .replace(/,\s*from a slightly elevated angle looking down\b/i, '')
  const elevationShort = elevationShortMap[shot.camera_elevation ?? shot.cameraElevation] || ''
  const lensShort = String(shot.lens || '').match(/(\d+)\s*mm/i)?.[0]
    || String(lensClause || '').replace(/^shot on\s+(?:a\s+|an\s+)?/i, '').replace(/\s+lens$/i, '')
  const movementShort = String(cameraMove || '')
    .replace(/^holds a static shot.*$/i, 'locked-off static camera')
    .replace(/^pans right with small amplitude at slow speed$/i, 'slow small right pan')
    .replace(/^pans left with small amplitude at slow speed$/i, 'slow small left pan')
    .replace(/^pushes in with small amplitude at slow speed$/i, 'slow small push-in')
    .replace(/^pulls out with small amplitude at slow speed$/i, 'slow small pull-out')
  const optics = [cameraAngleShort, elevationShort, lensShort, movementShort].filter(Boolean).join(', ')
  // 景别与机位同句声明，减少「A medium shot. Camera: ...」的重复句法；
  // 仍以 A/An 紧跟 [Shot N]，官方 cut 句式可原样改写为 "cuts to a ..."。
  let shot1 = optics ? `[Shot 1] A ${shotSize}, ${optics}.` : `[Shot 1] A ${shotSize}.`
  // 构图优先项不再单独落稿（2026-12-21 治本，理由见段路径同处注释）：单镜与段路径口径必须一致，
  // composition 统一由翻译器规则 14 融入 description_en / action_note_en。
  // 景别尺度收敛（2026-09-27 治本）：shot_type 是分镜阶段的权威景别决策，
  // LLM 扩写的 description 若自带更极端的景别词（如 shot_type=特写、描述写 extreme close-up），
  // 拼出的 "A close-up, extreme close-up ..." 会让同一条 prompt 出现两个互相打架的尺度，
  // 与末帧要求（拍脸+表情）叠加后模型只能挤变形。此处按 shot_type 档位把更极端的词降回同档，
  // 让尺度只有一个权威来源——是产线数据的确定性归一，不是事后校验。
  // visualDesc 自带尾句点（cleanDesc 保留），拼接前剥掉再由下一行统一补一个，
  // 否则 "...visual space." + "." 拼出双句号（2026-10-06 镜 1-2 实锤）。
  // 描述独立成句（前置机位后不能再以逗号并入首句），首字母大写与 subjectLines 同口径。
  if (visualDesc) shot1 += ` ${upperFirstOf(stripLeadingShotSize(reconcileShotSizeScale(visualDesc, shotSize))).replace(/[.\s]+$/, '')}.`
  // 护栏段级化（2026-11-23，对比实证驱动的句法收敛）：多切段落（k>1）下，环境级护栏
  // （场景几何/时段/空气/光照/解剖锁/运镜锁/无台词禁令）不再逐镜复述——逐镜函数只登记
  // 到 ctx.__segGuards（由段装配器创建），段装配器在 detailed_description 头部声明一次。
  // 单镜段（k=1）与单镜路径不传 __segGuards，行为与旧版逐字一致。
  // ep48 实证：旧句法这批护栏全文复述 21.7%（几何锁 6×/运镜锁 5×/时轴 6×），每镜 ~3000 字
  // 里表演指令被稀释；段级一次声明 + 逐镜正文瘦身是 detailed 4.3 倍体量差的主因。
  if (para && sceneAuthority) {
    // 射程已在生成处按段级模式取好（见 segAppearOf 调用点），此处不再做字面量替换。
    if (ctx.__segGuards) ctx.__segGuards.sceneAuthority.add(sceneAuthority)
    else shot1 += ` ${sceneAuthority}`
  }
  for (const r of currentPropRefs) {
    const state = cleanDesc(ctx.propStatesByShot?.get(shot.id)?.get(r.sourceName || r.label))
    if (state) shot1 += ` The state of <Subject ${refs.indexOf(r) + 1}> in this shot is ${lowerFirst(state).replace(/[.\s]+$/, '')}.`
  }
  // 局部形态属于本镜正文，不能写在全段共用的角色定义里。
  for (const r of refs.filter((ref) => ref.kind === 'character')) {
    const entry = shotNamesForRef(r).map((name) => visibility.partialByName.get(name)).find(Boolean)
    if (entry) shot1 += ` ${renderPresenceEntryEn(entry, { nameEn: String(r.labelEn || '') })}`
  }
  // 开场帧时刻（2026-10-14）：[Shot 1] 用 0.00s；后镜必须用本镜在段内的切点时刻。
  // 写死 0.00s 会让同一条提示词出现两个互斥的「0.00s 必须如此」——[Shot 1] 的开场态与
  // [Shot k] 的切点态先后被钉在同一时刻，模型只能揉平（实测 ep29 段143：镜 1-3 的「拽手」
  // 拍点被拉平到镜末、溢出到下一镜）。
  const openingStamp = para && Number(para.index || 1) > 1 && para.cutTime ? String(para.cutTime) : '0.00s'
  // 段内后镜会明确切镜。自由文本进镜态可能包含前镜景别/画面坐标，或是本镜自主首态，
  // 只供物理状态上下文，不能再把其取景文字硬化成新镜首帧构图；机位/景别仍以本镜为准。
  // 段首、单镜及合法存量 initial 结构继续使用原首帧约束，不恢复创作层结构表。
  const shotFactsContext = [visualDesc, actionDesc].join(' ')
  // 多切段里，若本镜描述/动作或上一镜末态已经覆盖全部入口状态，就不要再把整段
  // 入口态硬塞回来；段首的 cut 承接句已经声明「从上一镜末态开始」。
  // 段首镜不做新颖事实过滤（2026-12-22）：段首锚点是 H3 零记忆下的唯一入口约束（Skill 铁律15），
  // 且导演契约硬要求首镜带锚点标记——描述/动作恰好覆盖状态时，过滤会把锚点整段滤空，
  // 造成「有调度卡但首镜没落站位」硬错（ep52 段 553 实证：两次编译一次炸一次过，取决于译文措辞）。
  const isSegmentHeadShot = !(para && Number(para.index || 1) > 1)
  const stateForPrompt = worldStateEn && ctx.__segGuards && !isSegmentHeadShot
    ? filterNovelEnglishFacts(worldStateEn, `${shotFactsContext} ${ctx.__previousEndEn || ''}`)
    : worldStateEn
  if (ctx.__hoistOpeningState && !textStateAfterCut) {
    // 第二件：完整开场状态上提到段首锚点（段装配器在循环后注入护栏块），镜内只留指向锚点的正向声明——
    // 导演契约要求的「At 0.00s:」锚点标记仍在；状态事实一字不丢，只是换了位置。
    // 无开场状态可上提时不写指针句：否则指向不存在的锚点，还让镜行凭空多 8 词（ep52 段 560 实证）。
    if (stateForPrompt) {
      ctx.__onHoistedState?.(stateForPrompt)
      shot1 += ` At ${openingStamp}: the opening state anchored above holds.`
    }
  } else if (stateForPrompt) {
    if (!textStateAfterCut) {
      shot1 += ctx.__segGuards
        ? ` At ${openingStamp}: ${stateForPrompt}.`
        : ` The opening frame at ${openingStamp} must show exactly: ${stateForPrompt}.`
    } else if (ctx.__segGuards) {
      // 多切段：上一镜 End 已经承载的状态不在下一镜开头整段复述。只保留相对上一镜末态
      // 新增的分句；若全部被上一镜覆盖，则由段首承接句统一声明“从上一镜末态开始”。
      const normalizeStateFact = (value) => String(value || '')
        .toLowerCase()
        .replace(/^standing still\.?$/i, '')
        .replace(/[^a-z0-9<>]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
      const previousEnd = normalizeStateFact(ctx.__previousEndEn)
      const stateClauses = String(stateForPrompt)
        .split(/(?<=[.!?])\s+|;\s*/)
        .map((part) => part.trim().replace(/[;\s]+$/, ''))
        .filter(Boolean)
      const novelClauses = previousEnd
        ? stateClauses.filter((clause) => {
            const normalized = normalizeStateFact(clause)
            return normalized && !previousEnd.includes(normalized)
          })
        : stateClauses
      ctx.__segGuards.carriedState = true
      if (novelClauses.length) shot1 += ` Starts: ${novelClauses.join('; ')}.`
    } else {
      shot1 += ` Physical state context at ${openingStamp}: ${worldStateEn}. Only the postures, contact and held objects carry over; this shot's own camera, shot size and view decide how they appear.`
    }
  }
  // 开场即运动（2026-10-26 治 seg240 正面站姿首帧）：wsi 英文含运动态时，锚句补一句
  // 纯正向的「开场已 mid-stride」。实测无首帧图 + 站姿参考图时，模型把 t=0 还原成
  // 参考图站姿（5 次渲染 3 次失守）；锚句里已有 mid-run 仍不够，需要把「首帧即运动中段」
  // 再钉一次。只用正向措辞（H3 cfg=1 下否定会被正向执行，禁 no/never/not 形态）。
  if (stateForPrompt && /mid-run|running|walking|chasing|in motion|on the move/i.test(stateForPrompt)) {
    shot1 += ` At ${openingStamp} every moving subject is already mid-stride and fully in motion: the opening frame is a mid-motion frame.`
  }
  // 方向由本镜入口表达；不追加完整后背/占满画幅等取景命令，以免扩大partial或改机位。
  // 段级场景护栏按场景分键（2026-11-23 通用修正）：段内跨场景时，若按字符串集合去重，段级块
  // 会写出两套互相矛盾的「全段恒定」声明（实测双场景段：Time of day: late night. Time of day:
  // early evening. + lighting ... throughout the clip 两条）。逐镜注入时各镜只指当前场景本不冲突，
  // 段级化必须按场景 + 该场景的镜次范围分别声明；单场景段输出与旧版逐字一致。
  const collectSceneGuard = (slot, ref, value) => {
    const key = `<Subject ${refs.indexOf(ref) + 1}>`
    slot.set(key, { scope: segAppearOf(ref), value })
  }
  if (sceneLighting) {
    if (para && ctx.__segGuards) collectSceneGuard(ctx.__segGuards.lighting, lightingRef, sceneLighting)
    else shot1 += ` The scene lighting remains constant throughout: ${sceneLighting}.`
  }
  // 时段 / 空气介质注入（2026-10-24 接通）：此前 air_medium / time_of_day 只落库、不出片，
  // 两条契约职责（timeOfDay「跨镜时段一致防光线漂移」/ airMedium「留空=模型自由发挥乱加雾/光柱」）
  // 在出片侧完全失效。空值不注入——存量场景无英文版时，提示词与改动前逐字一致。
  if (sceneTimeOfDay) {
    if (para && ctx.__segGuards) collectSceneGuard(ctx.__segGuards.tod, todRef, sceneTimeOfDay)
    else shot1 += ` Time of day: ${sceneTimeOfDay}.`
  }
  if (sceneAirMedium) {
    if (para && ctx.__segGuards) collectSceneGuard(ctx.__segGuards.air, airRef, sceneAirMedium)
    else shot1 += ` Air medium: ${sceneAirMedium}.`
  }
  // 画面范围约束（2026-10-02）：场景资产的 lighting_en / summary_en 是「整场环境」的完整描述，
  // 常含本阶段尚未揭示的远景（实测雪山窄道：光照句写了「暖阳照亮对岸森林、谷底冰河、断桥」，
  // 而这些是剧本 25-50s 目标揭示段才该露出的元素）。旧逻辑把整场描述原样注入每一镜，
  // 模型就按「本镜必须包含」理解，导致第一镜背景就出现后续才该揭示的目标，悬念提前泄底。
  // 此处按景别收画面范围：只呈现本镜景别与动作实际涉及的环境部分，范围外的远景不进画面。
  // 通用且不依赖具体剧集——景别本身就是摄影上「画面能看到多远」的权威口径。
  // 远景/大全景档不注入：那些景别的构图本就以远景为内容，注入会误伤。
  // （首帧锚下线后本句不再有锚图分支，2026-10-04）
  // 2026-10-25 续：场景 summary 已不进 Subject 行（见上方场景条目注释），本句现在只约束
  // 分镜文字 visualDesc 里的动作涉及范围；场景构图完全交给参考图。
  if ((sceneLighting || visualDesc) && !WIDE_SHOT_SIZE_EN.includes(shotSize)) {
    // 2026-11-10 收窄（ep48 seg478 实证）：旧句 "anything beyond this range stays out of frame"
    // 没区分环境与角色——近景拍平躺团子时模型照字面把角色也裁了（布布头顶/耳朵出画、
    // 一二被裁成半张脸）。范围约束明确只裁环境；角色完整性由下方护栏句负责。
    // 段级化（2026-11-23 二改）：这是恒定文本、语义上对每镜都成立，属于上一轮段级化漏掉的
    // 第 7 条护栏（实测新稿里仍复述 5 次、149 字符/次，是全稿唯一剩下的重复句）。
    // 多切段改为登记镜次、由段装配器一次声明；单镜段/单镜路径仍逐镜注入（行为不变）。
    if (para && ctx.__segGuards) ctx.__segGuards.envScope.add(`[Shot ${Number(para.index) || 1}]`)
    else shot1 += ` Within this shot size, show only the environment the described action and camera actually involve; environment beyond this range stays out of view.`
  }
  // 本镜景别与在场形态决定可见范围；解剖保护不扩写局部入镜为全身构图。
  if (config.video?.h3CharacterFramingGuard !== false && currentCharacterRefs.length) {
    const subjectLabels = currentCharacterRefs.map((r) => `<Subject ${refs.indexOf(r) + 1}>`).join(', ')
    if (para && ctx.__segGuards) ctx.__segGuards.anatomy.add(subjectLabels)
    else shot1 += ` For ${subjectLabels}, preserve the anatomy and connections of the visible body parts as this shot's own camera sees them, in the declared presence mode. Keep this shot's specified size and view.`
    // 全景明确要求完整人物构图时保护全身；partial 始终保持其声明的局部。
    if (shotSize === 'wide shot' && !(para && ctx.__segGuards)) {
      const fullSubjects = currentCharacterRefs.filter((r) => !shotNamesForRef(r).some((name) => visibility.partialByName.has(name)))
        .map((r) => `<Subject ${refs.indexOf(r) + 1}>`)
      if (fullSubjects.length) shot1 += ` In this wide shot ${fullSubjects.join(', ')} remain complete within the frame, with their visible anatomy intact.`
    }
  }
  // 承接锚句只属于「本段第一镜」（或单镜）：<Picture N> 是上一段（或 <Video 1>）的末帧，
  // 只有 [Shot 1] 从它起步；段内后镜 [Shot 2..k] 的起点是本段内的切点，与本锚无关。
  // 旧实现按 ctIdx 无条件注入 → 又被本函数末段 `[Shot 1]`→`[Shot k]` 的整体替换改写，
  // 逐镜产出「[Shot 2] begins from <Picture 3>, the previous shot's final frame」这类事实错误句
  //（2026-10-14 段143 实锤）。此处按镜次收窄，并同步做两处官方对齐：
  //  ① 帧锚用官方 ref-en §5.3 自然句式「the shot begins from <Picture N>」；
  //  ② 删「the previous shot's final frame」——本 clip 内不存在该指称对象（上镜属另一次生成），
  //     属官方明令禁止的悬空引用（与 subject_definitions 承接锚句同因同改）；
  //  ③ 删「camera position and composition fully reframe」——该措辞正是段143 12s「整间房镜像」
  //     的诱因；改为陈述「锚不锁机位、本镜按自身景别机位取景」，不再出现「重构」字样。
  const isOpeningShot = !para || Number(para.index || 1) === 1
  if (ctIdx >= 0 && isOpeningShot) {
    shot1 += continuationVideo
      ? ` The shot begins from <Picture ${picNum(refs[ctIdx])}>, the final frame of <Video 1>: character positions, postures, orientations, the environment state and the color temperature continue unchanged, and <Video 1>'s motion carries straight in. <Video 1> anchors motion, environment and color grade; the camera viewpoint comes from this shot's own description — this shot frames them at its own shot size and angle.`
      : ` The shot begins from <Picture ${picNum(refs[ctIdx])}>, the frame this clip continues from: character positions, postures, orientations, the environment state and the color temperature continue unchanged. <Picture ${picNum(refs[ctIdx])}> anchors character, environment and color grade; the camera viewpoint comes from this shot's own description — this shot frames them at its own shot size and angle.`
  }
  // 段内切后镜防越轴（2026-10-14 治本；从承接锚分支独立出来）：旧实现把本句挂在 ctIdx 分支内，
  // 与本锚的注入条件耦合；本锚现已收窄到首镜，本句改按「段内后镜」自身条件判断。
  // 边界：只许换角度，不许换房间。措辞改**全正面**（项目自身政策：H3 cfg=1 下正向 prompt 里的
  // 否定句权重为 1，写 "not mirrored" 反而引出镜像，见 compileNegConstraint 注释）。
  // 原句 "...is not rebuilt or mirrored — ... no furniture or prop appears that was not already
  // present in the previous shot" 全是否定式，是「写 no X 引出 X」的典型，改为直陈房间保持原样。
  // 用 "the previous shot"（而非字面 `[Shot 1]`）：段内后镜的上一镜就是本 clip 的 [Shot k-1]，
  // 指称可解析；且可避开本函数末段对 `[Shot 1]` 的整体替换（字面写 `[Shot 1]` 会被改写成自指）。
  if (!continuationVideo && para && canInheritWorldState(shot, ctx.__previousShot)) {
    shot1 += ' The camera only changes its angle: the room keeps the identical walls, flooring and window it has in the previous shot — the window stays on the same wall, and light keeps entering from the same side of the room.'
  }
  // 镜头语言复合句（2026-10-18）：机位/焦段/运镜此前各自成句，产出「Framed at X. Shot on Y.
  // The camera Z.」的电报式短句串——三段共用同一主语却各起一句，既碎片又不利于三个约束被
  // 一起读到（H3 的 CLIP 是 int8 量化版，见 h3v4.js 注释，长句内的约束遵循度本就打折）。
  // 合并为一句并列谓语句：「The camera is positioned X, from Y, shot on Z and tracks forward.」
  // 三者仍分别由各自词表映射产出（尺度/机位权威不变），只改拼接形式，不改数据来源。
  // 机位句已在段落开头注入（见「机位/视点前置」），此处只接动作描述。
  if (actionDesc) shot1 += ` ${actionDesc}.`
  // 台词行前移（2026-11-23）：段落模式下台词紧贴本镜动作描述注入，不再垫在段落最末
  // （旧位置在运镜锁之后，与本镜画面主述隔约 2900 字，ep48 实证）。
  // k>1 门控（2026-11-23 复核修正）：单镜段（k=1）也带 para，原判据只写 para 把单镜段一并
  // 前移了，与「单镜/单镜段逐字不变」的承诺冲突。段级判据统一用 ctx.__segGuards。
  if (para && ctx.__segGuards && dlgLines.length) shot1 += ` ${dlgLines.join(' ')}`
  const phaseSchedule = renderTimingPlan(shot, { cjk, compact: true, clipOffsetSeconds: Number(para?.clipOffsetSec) || 0, isLastInClip: !para || Number(para.index) === Number(para.shotCount) })
  if (phaseSchedule) shot1 += ` ${phaseSchedule}`
  // H3 常把宽景中的多个时间点压缩成单一行走动作。把动作拍点提升为硬约束，
  // 明确每个时间点都必须在同一条连续镜头内完成，并保留角色之间的依附关系。
  if (actionDesc && /(?:at\s+\d|\d+(?:\.\d+)?s|拍点|时间轴)/i.test(String(shot.action_note || shot.actionNote || visualDesc || ''))) {
    // 「保持骑乘/抓握/依附关系」只在本镜真出现这类关系时才要求。原句无条件写死 riding/holding，
    // 是把本片具体关系类型（幼熊骑熊背）当成通用约束——套到无此内容的镜上是纯噪音。
    // 判据读本镜动作描述原文（中英双语），不写死具体角色或桥段。
    const actionSource = String(shot.action_note || shot.actionNote || '')
    const hasAttach = /骑|坐|抓|抱|扛|扶|背|趴|攀|挂|\b(?:ride|riding|clutch|grip|hold onto|clinging|carried)\b/i.test(actionSource)
    // 拍点时钟声明（2026-11-05 根因修复）：actionNote 拍点是镜内相对秒（doubao 归一保证），
    // 台词时间前缀下线后拍点是正文里唯一的 S.SS 时间，但其时钟无声明则模型可能误读成
    // 视频绝对秒（段436 实证：后镜拍点全落到片头）。措辞全正面（cfg=1 否定即正向），
    // 且只随"本镜确有计时拍点"触发，不给无拍点镜添噪音。
    shot1 += ` Action beat times count from the moment this shot begins. Every timed action beat listed above is mandatory and must be visibly performed at its stated time; do not skip, merge, or replace any beat with generic walking or idle motion.${hasAttach ? ' Preserve all described riding, holding, and attachment relationships while performing the beats.' : ''}`
  }
  // 软接续镜会继承上一镜仍在场的角色参考图。明确要求这些角色继续存在，
  // 同时允许近景只露出局部，避免模型把未列入本镜动作描述的角色误判为离场。
  const continuityCharacterRefs = shownCharRefs.map(({ r }) => r)
  if (ctIdx >= 0) {
    // 在场角色事实源：本镜参考图角色 + 上一镜在场角色（characters ∪ world_state_out）。
    // 上一镜数据不塞参考图（既定设计：补图会把「重新构图」的近景/插入镜改写成上镜构图），
    // 只用文字声明「这些角色仍在场、不许消失」——兜住分镜 characters 被误收缩为「视觉主体」
    // 时模型把陪衬角色判为离场的缺陷（实测镜 1-2：两只小熊凭空消失）。
    const refNames = new Set(
      continuityCharacterRefs.map((r) => (cjk ? (clean(r.label) || clean(r.labelEn)) : resolveAssetName(r.labelEn, r.label))).filter(Boolean),
    )
    // 上一镜在场角色是中文名：英文生产路径经 zhNamesToEn 统一为英文（与 refNames 同域），
    // 中文查看态保留原文。已是本镜参考图角色的不重复添加。
    const names = new Set(refNames)
    for (const zh of previousShotPresenceNames(shot)) {
      if (!visibility.visibleNames.includes(zh)) continue
      const name = cjk ? zh : zhNamesToEn(zh)
      if (name && !refNames.has(name)) names.add(name)
    }
    const nameList = [...names]
    if (nameList.length > 1) {
      // 指称对齐（2026-10-14，与承接锚句同因）：[Shot 1] 的「上一镜」在本 clip 之外
      //（属上一段生成，不在本条提示词的镜流里），写 "the previous shot" 即官方禁止的悬空引用；
      // 开场镜改用官方标签 <Picture N> 直指承接锚帧。段内后镜的上一镜正是本 clip 的 [Shot k-1]，
      // 指称可解析，保留原文。（用标签而非字面 `[Shot 1]`，同时避开本函数末段的整体替换。）
      const fromRef = isOpeningShot
        ? `, carried over from <Picture ${picNum(refs[ctIdx])}>`
        : ' from the previous shot'
      shot1 += ` The characters ${nameList.join(' and ')} remain physically present${fromRef} and retain their established positions and attachment relationship; in this reframed close view they may be partially occluded by the foreground subject, but they must not disappear, be replaced, or detach from it.`
    }
  }
  // 末帧状态句只保留一个发令点（2026-11-05）：此处原有一条 worldStateEnd 末帧指令，与下方
  // finalFrame 句各发一条，两者来自不同派生链，实测互相矛盾——段424 镜 1-2 的 finalFrame 写
  // "at right frame"（布布在画面右、朝左看一二，符合分镜），world_state_out 派生的那条却要求
  // "at frame center"，模型只能二选一或都不听。契约已要求 finalFrame 必须覆盖 world_state_out
  // 的全部状态锚点（FINAL_FRAME_STATE_MISMATCH），故末帧以 finalFrame 为唯一载体；
  // 仅当末帧由参考图承载（无英文末帧文本）时才回退用 worldStateEndEn，见下方分支。
  // 情绪基调 → 光色/节奏词素（导演字段接入出片的第一落点）。
  // 两级来源（2026-10-18 治本）：① toneLexicon 策展词素（高精度，命中优先）；
  // ② emotion_tone_en（LLM 编译期现场翻译，覆盖自由文本长尾——此前词表 12 键对
  // 全库 107 个去重值只覆盖 19%，81% 的镜情绪基调静默丢失）。
  if (config.video?.h3EmotionToneVisual !== false) {
    const emotionVisual = emotionVisualOf(shot.emotion_tone || shot.emotionTone)
    if (emotionVisual) {
      shot1 += ` Tone: ${emotionVisual}.`
    } else {
      const etEn = cjk
        ? clean(shot.emotion_tone || shot.emotionTone)
        : pickEnglish(translated.emotion_tone_en || '')
      if (etEn) shot1 += ` Tone: ${etEn}.`
    }
  }
  // 镜头级色调：放在情绪句之后、末帧句之前——影调是贯穿全镜的渲染约束，
  // 夹在动作与末帧之间会让模型误读成"末段才切色调"。与情绪句同属调性声明，二者相邻。
  if (colorGradeClause) shot1 += ` ${colorGradeClause}`
  // finalFrameEn 需声明在 if/else 之外：弱否定扫描（下方 !__skeletonPass && !cjk 块）
  // 也要扫末帧英文。有末帧参考图（efIdx>=0）时末帧由 <Picture> 承载、无英文文本，保持空串。
  let finalFrameEn = ''
  if (efIdx >= 0) {
    shot1 += ` End frame: <Picture ${picNum(refs[efIdx])}>.`
    // 末帧由参考图承载时没有英文末帧文本，worldStateEndEn 是唯一的状态落点，保留回退。
    const endState = ctx.__segGuards ? filterNovelEnglishFacts(worldStateEndEn, shotFactsContext) : worldStateEndEn
    if (endState) shot1 += ` End state: ${endState}.`
  } else {
    // finalFrame 兜底（数据模型重构 C）：纯英文原文直用；含中文时用翻译器的 final_frame_en，
    // 不再因 pickEnglish 整段静默丢弃（旧逻辑下含一个中文字即整句报废）。
    // 同时剥掉原文自带的 "The final frame:" 前缀，避免与拼接句 "The shot ends on this final frame:" 重复。
    const ffRawText = zhNamesToEn(String(shot.final_frame || shot.finalFrame || '').replace(/@/g, ''))
      .replace(/^the final frame:\s*/i, '')
    const ffTranslated = String(translated.final_frame_en || '').trim().replace(/^the final frame:\s*/i, '')
    finalFrameEn = cjk
      ? cleanDesc(ffTranslated || ffRawText)
      : cleanDesc(pickEnglish(ffRawText) || ffTranslated)
    const finalFrameForPrompt = ctx.__segGuards ? filterNovelEnglishFacts(finalFrameEn, shotFactsContext) : finalFrameEn
    if (finalFrameForPrompt) {
      shot1 += ` End: ${finalFrameForPrompt}.`
    } else if (worldStateEndEn) {
      const endState = ctx.__segGuards ? filterNovelEnglishFacts(worldStateEndEn, shotFactsContext) : worldStateEndEn
      if (endState) shot1 += ` End state: ${endState}.`
    }
  }
  // 保持只消费时间计划的显式主体/部位/窗口；局部保持不能升级为末秒全体冻结。
  const holdEn = renderExplicitHoldEn(shot, {
    nameEnOf: stateNameEnOf,
  })
  if (holdEn) shot1 += ` ${holdEn}`
  ddParts.push(shot1)
  // 单镜禁令只在单镜产出时注入；段落模式由段装配器在段级声明切点约束（多切点段禁单镜，
  // 单切段装配器仍补此句），逐镜段落里不再重复。
  if (!para && config.video?.h3SingleTakeBlock !== false) ddParts.push(H3_SINGLE_TAKE_BLOCK)
  // 台词行落点（2026-11-23 复核修正）：只有「多切段 + 段落模式」才把台词前移到动作描述旁
  //（见上方 dlgLines 注入点）；单镜路径与 k=1 单镜段仍落段尾，与旧版逐字一致。
  if (dlgLines.length && !(para && ctx.__segGuards)) ddParts.push(dlgLines.join(' '))
  // 无台词只约束语言及说话口型，不改资产嘴形、表情或已声明的非台词人声。
  // 段落模式下改段级声明一次（段内既有台词镜又有无台词镜时，声明只约束无台词镜）。
  else if (!dlgLines.length) {
    if (para && ctx.__segGuards) ctx.__segGuards.noSpeech += 1
    else if (config.video?.h3NoSpeechClause !== false) ddParts.push('This shot contains only its declared soundscape, sound effects and nonverbal vocalizations. Visible characters retain their prescribed facial expressions and mouth shapes, their mouths closed.')
  }

  const retryNoteEn = pickInjectableEnglish(retryNote)
  if (retryNoteEn) {
    ddParts.push(`MANDATORY CORRECTION FROM PREVIOUS FAILED TAKE — the previous take of this exact shot failed review for these specific reasons, and this take MUST fix them: ${retryNoteEn}`)
  }

  // 弱否定观测（2026-10-11 二改：原「兜底句」已删除，原因见下）
  // 此块曾追加一条通用兜底句「Any element described as not visible or hidden must stay
  // fully concealed and absent from frame…」。实测有害，已删：H3 cfg=1 下 negative 恒为 0，
  // 但**正向 prompt 里的否定句权重是 1** —— 否定措辞在正向通道不是无效，而是被全额执行的
  // 错误语义：写 "no blue light pillar"，attention 里就真的出现 blue light pillar。
  // 因此这里不再追加任何否定句，只做观测告警；真正的解是「正向枚举可见集 + 状态变体图 +
  // 遮挡式正面改写」，属翻译层与资产侧职责（h3PromptTranslator 规则 11/12 已覆盖）。
  // 骨架遍/中文查看态不扫（骨架遍译文为空、无从命中；中文查看态不进 H3）。
  if (!ctx.__skeletonPass && !cjk) {
    // 弱否定观测：词表见模块级 WEAK_NEGATION_RE（2026-10-31 修订剔除裸 hidden，2026-11-01
    // 提升为导出供启动对账复用）。只做观测告警不改写，真正的解在翻译层正面改写。
    const WEAK_NEG_RE = WEAK_NEGATION_RE
    // 告警必须点名被约束的具体对象：只说「含否定措辞」人工无法定位该改哪一句
    // （该改的是爪尖还是脸，告警里看不出来就永远改不动）。
    // 2026-11-01 补盲区：末帧英文（finalFrameEn）直通「The shot ends on this final frame」
    // 硬约束句，此前不在扫描输入里——末帧的否定措辞完全不可见。现纳入扫描。
    const negSamples = [visualDesc, actionDesc, worldStateEndEn, finalFrameEn]
      .map((s) => {
        const rawNeg = String(s || '')
        const m = rawNeg.match(new RegExp(`[^.;\\n]{0,40}(?:${WEAK_NEG_RE.source})[^.;\\n]{0,40}`, 'i'))
        if (!m) return ''
        // 截取范围按字符数计，两端常把单词截成半截（实测引用以「mediately」「ple kraft-paper」
        // 开头），用户看不出说的是哪一句。两端补全到词边界，引用读起来是完整的话。
        let from = m.index
        let to = m.index + m[0].length
        while (from > 0 && !/\s/.test(rawNeg[from - 1])) from--
        while (to < rawNeg.length && !/\s/.test(rawNeg[to])) to++
        return rawNeg.slice(from, to).trim()
      })
      .filter(Boolean)
    if (negSamples.length && canonicalPass) {
      recordAlert({
        episodeId: shot.episode_id ?? null, shotId: shot.id ?? null, shotNumber: shot.shot_number || '',
        // source 由 'compile' 改为独立码：alerts.js:69-77 的查重键含 message，
        // 改文案会让新旧两条告警并存（旧文案称「已追加兜底句」，句已删即为假）。
        source: 'compileNegConstraint', level: 'warn',
        message: `镜 ${shot.shot_number} 出片稿写有「${negSamples[0]}」——H3 cfg=1 下这类否定措辞在正向通道会被全额执行（写 no X 反而引出 X）。请把该对象改写为「正面可验证物理状态 + 遮挡」（如「双前爪没入深雪」而非「爪尖不可见」）后重新出片`,
      })
    }
  }

  parts.push('detailed_description:')
  // 官方 ref-en.txt §5.2 L231 / §5.3 L246：重要主体首现处打 <Subject N> 标签。
  // 只标 character/scene/prop（anchor/storyboard 走 <Picture N>，已由上方显式引用句承载）；
  // 名字归一化与 subject_definitions L169 同口径，保证标签与定义能对上。
  // taggableSubjects 已在 summary 回填处定义（2026-10-14 上提，两处共用一张表）。
  // 段落模式（任务#4）：只交本镜 detailed_description 段落（[Shot 1]→[Shot k]、段内相对时间），
  // 段级六段骨架与预算防线由段装配器统一处理。
  if (para) {
    return tagSubjectFirstMentions(ddParts.join(' '), taggableSubjects).replaceAll('[Shot 1]', `[Shot ${para.index}]`)
  }
  parts.push(tagSubjectFirstMentions(ddParts.join(' '), taggableSubjects))

  // 声景/配乐尾段（任务#4 抽公共函数）：单镜路径与段装配器共用同一措辞与降级口径，不按词数截断。
  const soundTail = await buildSoundscapeMusicTail(shot, translated, { cjk, canonicalPass, onDegrade: ctx.onDegrade })
  parts.push('overall_soundscape:')
  if (soundTail.soundscapeEn) parts.push(soundTail.soundscapeEn)
  parts.push('non_diegetic_music:')
  parts.push(soundTail.musicEn || 'N/A')

  let finalPrompt = parts.join('\n')

  // 状态修饰词跨字段复述去重（2026-10-22 治理，A+B 双管之 A 编译期兜底）
  //
  // 根因：同一状态句（"ears slightly messy"）从 world_state_in/out、final_frame、
  // description 等多字段流入提示词，编译期注入到 5+ 个注入位（开场帧锚 / 结尾帧锚 /
  // 状态变更锚 / 段末收尾 / blocking 复述），H3 把状态修饰当形态指令重画，导致
  // 角色形态崩坏（seg194 实证 7 处致耳朵变毛糙锯齿尖耳，重出无效）。
  //
  // 治理（A 编译期去重）：同一含状态关键词的英文短语在 compiled_prompt 出现 ≥3 次
  // 时，保留首次出现，第 2+ 次出现的整段（句边界内的状态短语）去掉。
  // 复用 G1 dry-run（generated/dryrun-state-modifier.mjs）的识别口径：
  //   状态关键词 = messy/disheveled/tousled/ruffled/wrinkled/crumpled/dirty/smudged/
  //                stained/slightly/somewhat/faintly/flattened/bent/curled/askew/lopsided
  //   状态短语 = 连续 ≥3 词英文片段含状态关键词
  //
  // 与 skill 不冲突：skill C11b 段末定格是结构指令不是状态修饰；C20c 抽象形态形容
  // 与 C26e 全能参考冗余二次介绍哲学一致（已绑又被复述=冗余）。
  //
  // B 生成期约束（doubao.js system prompt）治本——生成时分镜字段就没复述；
  // A 编译期去重治标兜底——已存量分镜或 B 失效时仍能保证 compiled_prompt 不复述。
  // strip 先于 dedupe：部位染情命中即清（连首次也删，治"ear tips red 1 次即红毛球"）；
  // dedupe 再处理 messy/flattened 等形态偏移词的重复放大（≥3）。两者互补不重叠。
  if (!ctx.__skeletonPass && !cjk) {
    finalPrompt = stripStateModifiers(finalPrompt)
    finalPrompt = dedupeStateModifierPhrases(finalPrompt)
  }

  // P2/P3 后处理（2026-10-06）：CJK 专名未归一化时被 stripResidualCjk 直接删除，
  // 残留 "of," 破句（实测 1-2 "verge of," × 2）；句拼接处偶发双句号 ".."；
  // LLM 截断残留 ";."。这些都是喂给 H3 的文本本身有损，必须修。
  // 仅对英文生产路径（非 cjk）做清洗；小数点 "3.5" 不受影响（两侧数字不匹配 \.\.）。
  if (!cjk) {
    finalPrompt = finalPrompt
      .replace(/\.\./g, '.')          // P3: 双句号 → 单句号（"space.. The" → "space. The"）
      .replace(/;\s*\./g, ';')        // P1 残留: ";." → ";"（兜底，P1 修复后不应再出现）
      .replace(/\bof\s*,\s*/gi, 'of ') // P2: "of," → "of "（CJK 专名被清洗后的悬挂逗号）
      .replace(/[ \t]{2,}/g, ' ')     // 清洗后可能多空格（不动换行，保段落结构）
  }

  if (!ctx.__skeletonPass && !cjk) {
    if (!ctx.__paragraph && !ctx.__segmentHeader) {
      assertDirectorPrompt(finalPrompt, { shots: [shot] })
    }
  }
  return finalPrompt
}

