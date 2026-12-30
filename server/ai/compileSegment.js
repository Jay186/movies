// 段级出片编排（2026-10-13，任务#4）：compileShotCard 的段版。
// 只负责段级三件事——段资产并集收集（9 图槽段级预算）、跨段接力决策（上一段末帧）、
// 调段装配器 buildSegmentVideoPromptV4（措辞唯一事实源在 compileShot.js，本文件零模板）。
// 段内切点结构（[Shot k]/Picture 钉切点/段级切点约束）全由装配器产出。
import fs from 'node:fs'
import { query, queryOne } from '../db.js'
import { config } from '../config.js'
import { continuityTailImagePath, continuityTailImageUrl } from '../paths.js'
import { recordAlert } from './alerts.js'
import { isHardCutTransition, shouldCarryContinuityToNextShot } from './postHooks.js'
import { parseDialogue } from './dialogue.js'
import { clean as cleanShared } from './shared.js'
import { translateShotForCompile, loadEpisodeAssetNameMap, translateSegmentBlockingForCompile, translateSegmentSoundForCompile, parseBlockingPlanEn } from './shotEnglish.js'
import { getEnginePack, DEFAULT_VIDEO_ENGINE } from './videoEngines.js'
import {
  loadStyleAndAssetRows, createRefCollector, buildSegmentVideoPromptV4, resolveSegmentCombat, segmentCharacterAppearancesOf,
  computeRefSlotNumbers,
} from './compileShot.js'
import { dedupeStateModifierPhrases, stripStateModifiers } from './stateModifiers.js'
import { parseIdArr } from './assetIds.js'
import { declaredFacesOf } from './faceFeatureGuard.js'
import { scanMediumConflicts, FLAT_MEDIUM_RE } from './renderMediumGuard.js'
// ctxir 出片提示词管线（设计定稿 v2 §4.4）：整段旁路分流（IR 稿即 effectivePrompt），
// 跳过段级站位/声景转写与 buildSegmentVideoPromptV4；builtin 分支零改动。
import { isCtxirPipeline, runContextIr, assertIrPromptUsable } from './ctxir.js'
import { buildIrBrief } from './ctxirBrief.js'
import { isSixsegPipeline, buildSixsegPrompt } from './sixsegPrompt.js'

export function loadSegment(segmentId) {
  const segment = queryOne(
    `SELECT g.*, ss.episode_id, ss.location_refs_json FROM segments g
     JOIN storyboard_scenes ss ON g.storyboard_scene_id = ss.id WHERE g.id = ?`,
    [Number(segmentId)]
  )
  if (!segment) return null
  // 段内镜必须随行带 episode_id / scene_number——与 loadShot 同口径（2026-10-13 治本）。
  // shots 表物理上没有 episode_id 列，裸 `SELECT * FROM shots` 的行喂进 episode 级校验
  // （executeSegmentV4Job → validateVideoSubmission 的契约查询 `WHERE ss.episode_id = ?`）
  // 时会被绑定成 NULL → 恒查空 → 误报「分镜至少需要一个镜头」，任务在出片前被错误拦下
  // （镜 1425/段 124 实锤）。JOIN 与 loadShot 同款；storyboard_scene_id NOT NULL + 外键
  // 保证 JOIN 不丢行（全库段镜 0 悬挂，已验）。后人不要把这行 JOIN 删回裸查。
  const shots = query(
    `SELECT s.*, ss.episode_id, ss.scene_number, ss.location_refs_json FROM shots s
     JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
     WHERE s.segment_id = ? ORDER BY s.start_time, s.id`,
    [segment.id]
  )
  return { segment, shots }
}

// 段级看片驳回意见的唯一活输入：segments.retry_feedback（旧 params.retryNote 仅作兼容回退）。
// 不回落 video_review_json 历史——分镜改动后清空 retry_feedback 是有意的，回落会让旧意见复活。
export function segmentRepairFeedbackOf(segment, params = {}) {
  const live = String(segment?.retry_feedback || '').trim()
  return live || String(params?.retryNote || '').trim()
}

// 参考类型的中文标签：告警/阻断文案用（用户看的是「场景/道具/角色」，不是 kind 枚举）。
// 与 compileShot.js kindLabelZh 同文案口径——该函数未导出，此处同形复制，避免同一问题
// 在镜路径与段路径显示成两种说法。
const kindLabelZhOf = (kind) => {
  if (kind === 'scene') return '场景'
  if (kind === 'prop') return '道具'
  if (kind === 'character') return '角色'
  return String(kind || '参考')
}

// 段在全场时间轴上的起点（= 段首镜 start_time）
function segmentStartOf(shots) {
  return shots.length ? (Number(shots[0].start_time) || 0) : 0
}

// 段参考包与出现镜次的确定性准备（纯 CPU、无 LLM、不改写 refs 之外的业务状态）。
// 从 compileSegmentCard 原样抽取，供正式编译与分镜工作台参考包预览共用同一实现——
// 保证界面看到的槽位与出片编译器实际组装的槽位物理同源、绝不漂移。
// 注意：本函数不抛超槽/缺资产错误、不写告警台账；错误阻断与告警仍由 compileSegmentCard
// 在原顺序位置执行（预览侧则在 withReadOnlyCompile 内调用本函数，recordAlert 自动不落库）。
export function collectSegmentReferences({ segment, shots, engine = '', ctx: presetCtx = null, allowTailAnchor = true }) {
  const episodeId = segment.episode_id
  const firstShot = shots[0]
  // 音色槽数跟随本次出片工作流声明的能力（与镜路径 compileShotCard 同口径）：
  // 不支持音色的工作流（如双采 h3dual）槽数为 0，prompt 一个 <Audio N> 都不写。
  // 未传 / 未知引擎回落默认引擎的能力（与镜路径同口径）：缺省不能掉到 0 音色槽，
  // 否则等于把 V5 的音色通道悄悄关掉。
  const segPack = getEnginePack(engine) || getEnginePack(DEFAULT_VIDEO_ENGINE)
  const audioSlotCount = Math.max(0, Number(segPack?.capabilities?.audioRefs) || 0)
  // 图槽上限与镜路径同口径：引擎 imageRefs 优先，未声明回退全局配置；
  // 6 槽工作流的超槽段在编译期即由 droppedByTrim 阻断，不留到提交层。
  const maxVideoRefs = Math.max(1, Number(segPack?.capabilities?.imageRefs) || Number(config.video?.h3RefImageSlots) || 9)
  const ctx = presetCtx || loadStyleAndAssetRows(episodeId)
  // 打斗段路径（2026-10-14）：逐镜 resolveIsCombat（双视角一致 + 冲突告警），段级 anyCombat
  // 供工作流传 combatLoraStrength，逐镜 note 随段落注入（与镜路径同口径、同措辞）。
  const combatInfo = resolveSegmentCombat(shots, ctx)
  const collector = createRefCollector({ episodeId, ctx, scopeLabel: '段', maxVideoRefs, segmentProps: true })
  for (const s of shots) collector.collectShot(s, s.id)

  // 主体出现镜次映射（retention/storyboard 锚的 [Shot k] 归属；数据驱动，按声明资产名归并）。
  // key 只挂中文名（`${名}|`）——refs 条目匹配时按 label/labelEn 双键回退（segAppearOf）。
  const appearances = new Map()
  // 双键登记（2026-10-26 治本）：资产身份 `kind#assetId` + 声明名 `${中文名}|`。
  // 只按声明名登记的旧写法在两个场景下失配：① 参考显示名被加工（场景参考的
  // 「·场景母版」后缀）；② 资产改名而 *_ids_json 仍有效（ID 命中、名字对不上）。
  // 任一失配都会让段内第 2 镜起静默丢掉该参考的约束。ID 是本集资产行的稳定身份，优先。
  const noteAppear = (label, k, kind = '', assetId = null) => {
    const add = (key) => {
      if (!key.trim()) return
      if (!appearances.has(key)) appearances.set(key, [])
      const list = appearances.get(key)
      if (!list.includes(k)) list.push(k)
    }
    if (kind && assetId != null) add(`${kind}#${assetId}`)
    add(`${String(label || '').trim()}|`)
  }
  shots.forEach((s, i) => {
    const k = i + 1
    const names = (json) => { try { const v = JSON.parse(json || '[]'); return Array.isArray(v) ? v : [] } catch { return [] } }
    // 按位配对的前提：声明名数组与 *_ids_json 等长。两者由同一条提取链路写出，但存量数据
    // 出现不等长（改名/删资产/提取器补写半截）时，按位取 ID 会把 A 的镜次算到 B 头上——
    // 而 ID 键优先级**高于**名字键，错配会直接产出错误结果（不是回落，是错的）。故不等长
    // 时只登记名字键（= 旧行为），宁可少一条稳定键，也不要一条错键。
    const pairOf = (namesJson, ids) => {
      const ns = names(namesJson)
      return Array.isArray(ids) && ids.length === ns.length ? ids : null
    }
    const charIds = pairOf(s.characters, parseIdArr(s.character_ids_json))
    const sceneIds = pairOf(s.scene_assets, parseIdArr(s.scene_ids_json))
    const propIds = pairOf(s.prop_assets, parseIdArr(s.prop_ids_json))
    for (const [idx, n] of names(s.characters).entries()) noteAppear(n, k, 'character', charIds ? charIds[idx] : null)
    for (const [idx, n] of names(s.scene_assets).entries()) noteAppear(n, k, 'scene', sceneIds ? sceneIds[idx] : null)
    for (const [idx, n] of names(s.prop_assets).entries()) noteAppear(n, k, 'prop', propIds ? propIds[idx] : null)
  })

  // 跨段接力：段首镜声明承接 + 上一段已出片 + 尾帧锚文件在 → 注入 continuity 锚
  let tailAnchorUrl = ''
  const transitionIn = String(firstShot.transition_in || firstShot.transitionIn || '').trim().toLowerCase()
  const segStart = segmentStartOf(shots)
  if (allowTailAnchor && !isHardCutTransition(transitionIn) && shouldCarryContinuityToNextShot(firstShot)) {
    // 严格只取「时间轴上紧邻的上一段」（candidates 第一条即 seg_end 最大的前段），绝不跨过未出片的中段
    // 去拿更早段的尾帧错配（旧版 LIMIT 5 再 .find(video_generated) 会跨缺段抓更早尾帧，与镜级 M1 缺镜不跨接同理）。
    const prevCandidates = query(
      `SELECT g.id, g.segment_number, ss.scene_number AS scene_no, g.video_url, g.video_generated,
              (SELECT MAX(t.end_time) FROM shots t WHERE t.segment_id = g.id) AS seg_end
       FROM segments g JOIN storyboard_scenes ss ON g.storyboard_scene_id = ss.id
       WHERE ss.episode_id = ? AND g.id != ? AND seg_end IS NOT NULL AND seg_end <= ?
       ORDER BY seg_end DESC, g.id DESC LIMIT 1`,
      [episodeId, segment.id, segStart]
    )
    const prevOnly = prevCandidates[0] || null
    const ready = prevOnly && prevOnly.video_generated === 1
      && String(prevOnly.video_url || '').trim() !== ''
      && fs.existsSync(continuityTailImagePath(prevOnly.id))
      ? prevOnly : null
    if (ready) {
      const tailAbs = continuityTailImagePath(ready.id)
      const tailBase = continuityTailImageUrl(ready.id)
      const tailMtime = fs.statSync(tailAbs).mtimeMs
      tailAnchorUrl = tailBase
      collector.refs.push({
        label: 'Previous segment final frame', desc: '', kind: 'continuity',
        image: `${tailBase}?v=${tailMtime}`,
        labelEn: 'Previous segment final frame', descEn: '', lightingEn: '', assetId: null,
      })
      collector.trimToMax()
      console.log(`[/generate/video-v4] 跨段接力：segment ${segment.id} 带上 segment ${ready.id} 的尾帧锚`)
    } else {
      recordAlert({
        episodeId: Number(episodeId), shotId: firstShot.id, shotNumber: firstShot.shot_number,
        source: 'continuityBreak', level: 'warn',
        message: prevOnly
          ? `段 ${segment.segment_number} 首镜声明了「承接」，但紧邻上一段（场 ${prevOnly.scene_no}-段 ${prevOnly.segment_number}）还没有成片或尾帧锚：平台不跨缺段错配更早尾帧。请先出紧邻上一段，再重出本段恢复尾帧接力`
          : `段 ${segment.segment_number} 首镜声明了「承接」，但时间轴上未找到可作为上一段的前置段（可能上方存在缺失段）：请先补齐并生成上方紧邻段，再重出本段`,
      })
    }
  }

  collector.normalizeLayout()
  collector.trimToMax()

  return {
    segPack, audioSlotCount, maxVideoRefs, ctx, combatInfo, collector, appearances, tailAnchorUrl,
  }
}

// 段内说话人与音色槽准备（纯内存）：与 compileSegmentCard 同口径，供预览复用避免第二份公式。
export function buildSegmentAudioRefs(shots, collector, audioSlotCount) {
  // 说话人提取与镜路径（compileShotCard）同口径：parseDialogue + cleanShared（去 @、压缩空白）——
  // 名字必须与资产表逐字一致才能命中 buildAudioRefs 的 has() 匹配，口径漂移 = 音色静默不挂。
  // 说话顺序：先开口的角色 ← Audio 1。Set 按插入序保序（shots 已按 start_time 排序）。
  // 传 Set 给 buildAudioRefs（内部走 .has()），不要展开成数组（段 124 踩坑史）。
  const speakingNames = new Set()
  for (const s of shots) {
    for (const d of parseDialogue(s.dialogue)) {
      if (!cleanShared(d?.text || d?.line || d?.content)) continue
      const who = cleanShared(d?.character || d?.speaker || d?.name)
      if (who) speakingNames.add(who)
    }
  }
  const speakingOrder = [...speakingNames]
  const audioRefs = audioSlotCount > 0 ? collector.buildAudioRefs(speakingNames, audioSlotCount, speakingOrder) : []
  return { audioRefs, speakingOrder }
}

export async function compileSegmentCard({ segment, shots, params = {}, updateProgress = () => {}, engine = '', allowTailAnchor = true } = {}) {
  // （2026-11-22 中英双轨退役）原 readOnly 门（预编译稿写库 / 段级英文懒同步跳过）已随两个
  // 写库点删除——本函数现为纯内存组装 + 编译期现场翻译，预览与出片共用同一行为。
  const episodeId = segment.episode_id
  const firstShot = shots[0]
  const {
    audioSlotCount, maxVideoRefs, ctx, combatInfo, collector, appearances, tailAnchorUrl,
  } = collectSegmentReferences({ segment, shots, engine, allowTailAnchor })
  // 与镜路径同口径（compileShotCard :426）：段路径此前只把摘图台账返回、执行器不消费，
  // 超槽时静默摘掉末尾参考（常常是场景图）并照常提交、照常扣费。段是一段一次生成，
  // 摘图的代价是「本段环境/外观失去权威源」且用户无从得知，故同样在提交前阻断。
  if (collector.droppedByTrim?.length) {
    const declaredTotal = shots.reduce((n, s) => {
      const names = (json) => { try { const v = JSON.parse(json || '[]'); return Array.isArray(v) ? v.length : 0 } catch { return 0 } }
      return n + names(s.characters) + names(s.scene_assets) + names(s.prop_assets)
    }, 0)
    throw new Error(
      `段 ${segment.segment_number} 出片已中止（未提交、未扣费）：段内共声明 ${declaredTotal} 项资产，`
      + `加尾帧/分镜等平台槽位后超出工作流 ${maxVideoRefs} 图槽上限，必须摘除 ${collector.droppedByTrim.length} 张才能提交`
      + `（${collector.droppedByTrim.map((r) => `${kindLabelZhOf(r.kind)}「${r.label}」`).join('、')}）。`
      + `摘图出片会得到一条缺参考的废片（场景被摘则环境布局失去权威源，角色被摘则外观漂移）。`
      + `请拆段或减少段内资产声明，保证关键参考都能进槽后重出。`,
    )
  }
  // 同图去重丢弃：与镜路径 refDedupeDrop 同口径——两个资产共用一张参考图时，败者在本段
  // 没有自己的图槽，外观由胜者那张图间接决定，声明了却不对应，必须可见。
  for (const r of collector.droppedByDedupe || []) {
    recordAlert({
      episodeId: Number(episodeId), shotId: firstShot.id, shotNumber: firstShot.shot_number,
      source: 'refDedupeDrop', level: 'warn',
      message: `段 ${segment.segment_number} 的${kindLabelZhOf(r.kind)}「${r.label}」与${kindLabelZhOf(r.keptKind)}「${r.keptLabel}」共用同一张参考图，去重只保留后者：本段画面里前者没有独立参考，外观由后者那张图间接决定。请给它补一张独立参考图，或从本段资产里摘掉它（两者共用一张图时，模型无法区分两个资产）`,
      detail: JSON.stringify({
        segmentId: segment.id,
        dropped: { kind: r.kind, label: r.label, labelEn: r.labelEn },
        kept: { kind: r.keptKind, label: r.keptLabel, labelEn: r.keptLabelEn },
        image: String(r.image || '').split('?')[0],
      }).slice(0, 2000),
    })
  }
  const refs = collector.refs
  // 主体英文名缺失（2026-12-30，与镜路径 assetNameEnMissing 同口径）：缺 name_en 时
  // subject_definitions / retention 退化为通用占位 "reference N"，只告警不阻断。
  for (const r of refs) {
    if (!['character', 'scene', 'prop'].includes(r.kind)) continue
    if (String(r.labelEn || '').trim()) continue
    recordAlert({
      episodeId: Number(episodeId), shotId: firstShot.id, shotNumber: firstShot.shot_number,
      source: 'assetNameEnMissing', level: 'warn',
      message: `段 ${segment.segment_number} 的${kindLabelZhOf(r.kind)}「${r.label}」缺英文名（name_en）：出片提示词里该主体只能退化为通用占位 reference N（提示词主体无名，多主体时易被模型当成无关联对象）。请到设定页重新保存该资产以补齐英文名`,
      detail: JSON.stringify({ kind: r.kind, label: r.label, labelEn: '' }).slice(0, 1000),
    })
  }
  // 缺图允许文字出片；只有「资产名根本不存在」才阻断——两者在 collector.missing 里已分 reason。
  const missingAssets = (collector.missing || []).filter((item) => item.reason === 'asset')
  if (missingAssets.length) {
    const labels = missingAssets.map((item) => `${item.kind}:${item.label}`).join('、')
    throw new Error(`段 ${segment.segment_number} 引用的资产在资产表中不存在，无法判定文字外观：${labels}。请在设定页核对资产名，或改引现有资产`)
  }

  // ── 台词缺说话人门（任务#6，2026-10-14：镜路径 compileShotCard 同款口径移植）──
  // 单条 → error 告警（提示词里指不了名、不挂音色）；同镜 ≥2 条 → 直接阻断出片
  //（多条无指称台词会被模型安给同一个随机角色，风险叠加）。按镜检查：台词属于具体镜，
  // 告警与阻断都指到镜，用户才知道去哪补。
  for (const s of shots) {
    const gridDlg = parseDialogue(s.dialogue)
    const noSpeakerLines = gridDlg.filter(
      (d) => cleanShared(d?.text || d?.line || d?.content) && !cleanShared(d?.character || d?.speaker || d?.name)
    )
    if (noSpeakerLines.length >= 2) {
      throw new Error(`镜 ${s.shot_number}（段 ${segment.segment_number}）有 ${noSpeakerLines.length} 条台词没写说话人：出片无法判定谁在说话，多条无指称台词会被模型安给同一个随机角色（成片看着"有人说话了"，实际说错人）。请在分镜页给这些台词补上说话人后重出`)
    }
    if (noSpeakerLines.length) {
      recordAlert({
        episodeId: Number(episodeId), shotId: s.id, shotNumber: s.shot_number,
        source: 'dialogueSpeakerMissing', level: 'error',
        message: `镜 ${s.shot_number}（段 ${segment.segment_number}）有 ${noSpeakerLines.length} 条台词没写说话人：出片提示词里指不了名，无法归属到具体角色（该行不挂音色）。请在分镜页给这些台词补上说话人`,
        detail: JSON.stringify(noSpeakerLines.map((d) => String(d?.text || d?.line || d?.content || '').slice(0, 120))).slice(0, 2000),
      })
    }
  }

  // ── 段级零场景锚（任务#6：镜路径 collector.reportZeroSceneAnchor 的段版，结果态）──
  // refs 定型后（normalizeLayout + trimToMax 之后）一张有图的场景参考都没有。
  // 不复用 collector 方法而单写：方法文案是镜语义（"本镜"/"请在分镜页给本镜"），
  // 段级语义要说清"段内镜头都没有空间锚"。
  if (!collector.refs.some((r) => r.kind === 'scene' && String(r.image || '').trim())) {
    const declaredScenes = [...new Set(shots.flatMap((s) => {
      try { const v = JSON.parse(s.scene_assets || '[]'); return Array.isArray(v) ? v : [] } catch { return [] }
    }))]
    recordAlert({
      episodeId: Number(episodeId), shotId: firstShot.id, shotNumber: firstShot.shot_number,
      source: 'sceneMissingZeroAnchor', level: 'warn',
      message: `段 ${segment.segment_number} 没有任何场景参考图：本次按场景文字描述出片，不阻断；画面结构、地标与光照方向由文字定义，补图可提升空间一致性`,
      detail: JSON.stringify({ shotSceneNumber: firstShot.scene_number ?? null, declaredSceneAssets: declaredScenes, refKinds: collector.refs.map((r) => r.kind) }).slice(0, 2000),
    })
  }

  // 音色：段内全部说话人（跨镜统一 S# 由装配器编排）；槽数为 0 的工作流不写任何 <Audio N>。
  const { audioRefs } = buildSegmentAudioRefs(shots, collector, audioSlotCount)

  // ── 音色不可绑定告警（任务#6：镜路径 compileShotCard:427 同款移植）──
  // 说话人中英文名都空 → 提示词里指不了名，段级用默认嗓，也不写无指称占位符。
  for (const r of collector.droppedAudio || []) {
    recordAlert({
      episodeId: Number(episodeId), shotId: firstShot.id, shotNumber: firstShot.shot_number,
      source: 'audioRefUnbound', level: 'warn',
      message: `段 ${segment.segment_number} 有台词说话人既无中文名也无英文名，无法在提示词里指名：本段不挂该说话人的音色（用默认嗓）。请到设定页给该角色补全名字`,
      detail: JSON.stringify({ dropped: r }).slice(0, 2000),
    })
  }

  // ── prompt 降级观测（任务#6：镜路径 L451 同款移植）──
  // onDegrade 经 ...ctx 传导进段装配器与各镜段落（buildSegmentVideoPromptV4 内部
  // ...ctx 展开），降级事实不落段路径 = 段出片静默降级无人知。
  const promptDegrades = []
  // ── ctxir 整段旁路分流（设计定稿 v2 §4.4）──────────────────────────────────
  // pipeline=ctxir 时整段旁路：跳过段级站位/声景英文转写与 buildSegmentVideoPromptV4，
  // buildIrBrief 以段为单位构建（多镜简报，[镜头N｜秒区间] 逐镜节）→ runContextIr →
  // IR 稿即 effectivePrompt。refs/audioRefs 收集（上文已完成）与 feed gate 两管线共用。
  // 失败语义（§6）：任何 IR 失败 = 抛错 = 任务失败可重试，绝不回退 builtin 产物。
  const useCtxirPipeline = isCtxirPipeline(params)
  const useSixsegPipeline = isSixsegPipeline(params)
  const useBuiltinAssembly = !useCtxirPipeline && !useSixsegPipeline
  // 看片驳回意见（live 的 segments.retry_feedback，旧 params.retryNote 兼容回退）：
  // ctxir/sixseg 进中文简报消费；builtin 不消费（中文意见不进英文装配器），但同样保留不静默清空——
  // 否则默认管线重出会把用户刚写的驳回意见抹掉（2026-12-28 复核发现）。
  const repairFeedback = segmentRepairFeedbackOf(segment, params)
  let sixsegMeta = null
  const ctxirMeta = { pipeline: useCtxirPipeline ? 'ctxir' : 'builtin', irTaskId: null, usage: null }
  // 站位织入兜底标记：仅 builtin 装配路径消费（__onBlockingFallback 回调），ctxir 分支恒 false。
  let needsBlockingFallback = false
  // 段初站位英文条目必须在 if/else 之外声明：下方「站位织入零命中告警」在分支外引用它，
  // 原先声明在 else 块内，首镜缺可用入口态的段一走到那里就 ReferenceError（2026-12-22 ep52 段 560 实证）。
  let blockingWeaveEntries = []
  let prompt = ''
  let briefZh = ''
  if (useCtxirPipeline) {
    updateProgress({ phase: '构建中文简报...' })
    // 段归一化时长：与下方 builtin 路径的 normalizedDuration 同口径（计算式相同，
    // 前移一份供简报使用，不改 builtin 分支任何一行）。
    const ctxirDuration = Math.min(
      config.video?.shotDurationMax ?? 15,
      Math.max(config.video?.shotDurationMin ?? 4, Math.ceil(Math.round(Number(segment.duration) * 1000) / 1000 || Math.round(shots.reduce((a, s) => a + (Number(s.duration) || 0), 0) * 1000) / 1000))
    )
    const built = buildIrBrief({ segment, shot: firstShot, shots, refs, audioRefs, ctx, duration: ctxirDuration, ratio: params.aspectRatio, repairFeedback })
    briefZh = built.brief || ''
    const ir = await runContextIr({ ...built, updateProgress })
    if (!ir.ok) throw new Error(`段 ${segment.segment_number} 的智能增强文稿未完成：${ir.reason}`)
    // F5 字数关口：IR 稿为空 / 超限 = 硬失败 + 告警（不裁剪——结构稿标签不可机械裁）。
    const gate = assertIrPromptUsable(ir.prompt, `段 ${segment.segment_number}`)
    if (!gate.ok) {
      if (ir.prompt && ir.prompt.trim()) {
        recordAlert({
          episodeId: Number(episodeId), shotId: firstShot.id, shotNumber: firstShot.shot_number,
          source: 'ctxirPromptOverflow', level: 'error',
          message: `段 ${segment.segment_number} 的智能增强稿 ${String(ir.prompt).length} 字超出上限，已硬失败不裁剪（IR 稿是带官方标签的结构稿）。请拆段后重试，或切回标准编译`,
        })
      }
      throw new Error(`段 ${segment.segment_number} 的智能增强文稿未完成：${gate.reason}`)
    }
    prompt = ir.prompt
    ctxirMeta.irTaskId = ir.irTaskId
    ctxirMeta.usage = ir.usage
  } else if (useSixsegPipeline) {
  // ── 自写六段整稿旁路分流：refs/audioRefs 已在上文收集（与上传工作流同集合同序）──
  // 跳过全部逐字段翻译与 buildSegmentVideoPromptV4 拼装，模型一次写整稿、纯机检后直用。
  // 失败语义同 ctxir：抛错 = 任务失败可重试，绝不回退 builtin 产物。
    updateProgress({ phase: '自写六段提示词...' })
    const segDuration = Math.min(
      config.video?.shotDurationMax ?? 15,
      Math.max(config.video?.shotDurationMin ?? 4, Math.ceil(Math.round(Number(segment.duration) * 1000) / 1000 || Math.round(shots.reduce((a, s) => a + (Number(s.duration) || 0), 0) * 1000) / 1000)),
    )
    const r = await buildSixsegPrompt({
      segment, shots, refs, audioRefs,
      slotNumbers: computeRefSlotNumbers(refs),
      ctx, duration: segDuration, ratio: params.aspectRatio,
      episodeId, updateProgress, repairFeedback,
    })
    if (!r.ok) throw new Error(`段 ${segment.segment_number || segment.id} 的自写六段提示词未完成：${r.reason}`)
    prompt = r.prompt
    briefZh = r.brief || ''
    sixsegMeta = r.meta
  } else {
  // ── 段级站位/声景英文内存转写（2026-11-22 中英双轨退役）──────────────────
  // 不再写 segments 英文列：编译期按内容键缓存现转，结果只挂在本段内存对象上。
  // 转写失败不阻断出片：站位字段清空（装配器宁缺勿中，不回落中文尾段）、
  // 声音回落首镜译文；下次编译自动重试。
  const episodeNameMap = await loadEpisodeAssetNameMap(episodeId)
  const segmentCharNames = [...new Set(shots.flatMap((s) => {
    try { return (JSON.parse(String(s.characters || '[]')) || []).map(String) } catch { return [] }
  }).filter(Boolean))]
  const be = await translateSegmentBlockingForCompile(segment, { expectedNames: segmentCharNames, nameMap: episodeNameMap, episodeId })
  segment.blocking_plan_en = be?.en ?? ''
  segment.blockingEnFailed = be === null
  blockingWeaveEntries = be?.en ? parseBlockingPlanEn(be.en) : []
  const ss = await translateSegmentSoundForCompile(segment, { nameMap: episodeNameMap, episodeId })
  segment.overall_soundscape_en = ss?.soundscapeEn ?? ''
  segment.non_diegetic_music_en = ss?.musicEn ?? ''
  prompt = await buildSegmentVideoPromptV4(segment, shots, {
    refs,
    audioRefs,
    propStatesByShot: collector.propStatesByShot,
    propStateTransitionsByShot: collector.propStateTransitionsByShot,
    stylePrompt: ctx.stylePrompt,
    stylePromptEn: ctx.stylePromptEn,
    styleLabelEn: ctx.styleLabelEn,
    styleSlotEn: ctx.styleSlotEn,
    charRowsAll: ctx.charRowsAll,
    sceneRows: ctx.sceneRows,
    propRows: ctx.propRows,
    // 画风是否禁胶片质感（禁则丢弃 color_lighting 的 film_stock/grain/halation 三层）。
    // 段路径的 ctx 是手工白名单，漏传则装配器内 ctx.styleBansFilmLook 恒为 undefined，
    // 该抑制在段出片上静默失效——与 loadStyleAndAssetRows 的产出必须成对出现。
    styleBansFilmLook: ctx.styleBansFilmLook,
    continuationVideo: false,
    segmentAppearances: appearances,
    segmentCharacterAppearances: segmentCharacterAppearancesOf(shots, ctx.charRowsAll),
    combat: combatInfo.byShotId,
    retryNote: params.retryNote || '',
    onDegrade: (info) => promptDegrades.push(info),
    // 出片现编（2026-11-22 中英双轨退役，与镜路径 compileShotCard buildPromptOnce 同款注入）：
    // 英文稿在编译期现场翻译（translateShotForCompile 含三道出口闸与名映射清洗，产物不落库），
    // 翻译器内容键缓存保证同内容重编译零 LLM。
    translate: async (translationShot, trOpts = {}) => {
      const r = await translateShotForCompile(translationShot, { ...trOpts, nameMap: episodeNameMap, episodeId })
      if (!r.ok) throw new Error(`镜 ${translationShot.shot_number || ''} 的英文出片稿翻译未完成：${r.reason}`)
      return r.translated
    },
    __onBlockingFallback: (required) => { needsBlockingFallback = required },
  })
  }

  // 段路径状态修饰去重（2026-10-22 治理 seg212 耳朵被当形态重画）：
  // 与镜路径 compileShot.js dedupeStateModifierPhrases 同口径，段级总装后对最终 prompt 去重。
  // 镜路径单镜内去重已在 buildShotVideoPromptV4 末段调用，但跨镜复述（首帧锚/状态变更锚/
  // 尾帧锚/段末收尾复述同一状态）只在段级拼装后才显现——seg212 实证 6 处耳朵描述散布在
  // header/detailed_description/final-frame 三段，单镜去重管不到跨镜。段级兜底补这一刀。
  // 按部位词根归并（ear+ears→ear）≥3 次触发，保留首次、第 2+ 次只删状态子串保 blocking 主体。
  // （ctxir 分支不走：那是 builtin 英文装配器的收尾，IR 稿是带官方标签的结构稿，不做机械改写。）
  if (prompt && useBuiltinAssembly) {
    prompt = stripStateModifiers(prompt)
    prompt = dedupeStateModifierPhrases(prompt)
  }

  // ── 渲染媒介编译期扫描（2026-11-07，第一阶段只告警不阻断）─────────────────
  // 落库前两道出口闸（faceFeatureGuard/renderMediumGuard）理论上已清掉翻译字段里的
  // 写实材质/摄影词；这里是真正提交给视频模型前的最后一道确定性扫描，兜住：
  // ① 指纹短路、老英文没过过新闸的存量稿；② 装配期模板复述带入的词。
  // 触发同口径数据驱动：段内出场角色声明平涂媒介才扫；锁句/色彩句/<Subject> 定义行豁免。
  // 先只告警量误报面，观察后再把零误报子集升级为提交前硬阻断。
  try {
    const segNames = [...new Set(shots.flatMap((s) => {
      try { return (JSON.parse(String(s.characters || '[]')) || []).map(String) } catch { return [] }
    }).filter(Boolean))]
    const segFaces = declaredFacesOf({ episode_id: episodeId, characters: JSON.stringify(segNames) })
    // ctxir / 自写六段分支不扫：非 builtin 装配稿不做面向平台英文散文的材质冲突扫描。
    if (useBuiltinAssembly && segFaces.some((f) => FLAT_MEDIUM_RE.test(f.face)) && prompt) {
      const conflicts = scanMediumConflicts(prompt, { skipLocked: true, refs })
      for (const conflict of conflicts) conflict.source.shotNumber = shots[(conflict.source.localShotIndex || 1) - 1]?.shot_number || ''
      if (conflicts.length) {
        const words = [...new Set(conflicts.flatMap((c) => c.hits))].slice(0, 12)
        recordAlert({
          episodeId: Number(episodeId) || null,
          shotId: firstShot?.id ?? null,
          shotNumber: firstShot?.shot_number || '',
          source: 'renderMediumCompileGuard',
          level: 'warn',
          message: `段 ${segment.segment_number || segment.id} 最终出片稿有 ${conflicts.filter((c) => c.classification === 'positive_conflict').length} 处正向材质/摄影冲突、${conflicts.filter((c) => c.classification === 'negated_mention').length} 处否定提及待正向改写（${words.join('、')}）。请按具体镜头与字段核对后更新本段`,
          detail: JSON.stringify(conflicts.slice(0, 8).map((c) => ({ hits: c.hits, classification: c.classification, source: c.source, sentence: c.sentence.slice(0, 220) }))).slice(0, 2000),
        })
      }
    }
  } catch (e) {
    console.warn('[renderMediumCompileGuard] 段扫描异常（不影响出片）:', e.message)
  }

  // ── 站位织入零命中告警（2026-10-18 复核补做）──────────────────────────────
  // 仅首镜确实缺入口、需要段初站位兜底时检查；后镜不消费该块，不借它补人或改站位。
  // 不命中才报：站位声明无位置信息（EMPTY）时 entries 为空，属正常，不告警。
  if (needsBlockingFallback && blockingWeaveEntries.length && String(segment.blocking_plan || '').trim()) {
    const declared = [...new Set(blockingWeaveEntries.map((e) => e.name))]
    const segChars = new Set()
    for (const s of shots.slice(0, 1)) {
      try {
        const v = JSON.parse(String(s.characters || '[]'))
        if (Array.isArray(v)) for (const n of v) { const t = String(n || '').trim(); if (t) segChars.add(t) }
      } catch { /* 出场角色非法 JSON：镜路径另有告警，此处不重复报 */ }
    }
    if (!declared.some((n) => segChars.has(n))) {
      recordAlert({
        episodeId: Number(episodeId), shotId: firstShot?.id, shotNumber: firstShot?.shot_number,
        source: 'segmentBlockingWeaveMiss', level: 'warn',
        message: `段 ${segment.segment_number} 的首镜没有可用入口，且出场角色（${[...segChars].join('、') || '（未声明）'}）与段初站位声明（${declared.join('、')}）对不上，无法提供入口兜底。请核对首镜状态和段初站位`,
        detail: JSON.stringify({
          segmentId: segment.id,
          blockingPlan: String(segment.blocking_plan || '').slice(0, 300),
          blockingEn: String(segment.blocking_plan_en || '').slice(0, 300),
        }).slice(0, 2000),
      })
    }
  }

  // 段内各镜时长允许小数（亚秒切点不凑整）；H3 duration 只收整数秒，
  // 向上取整（ceil）保证所有切点与末镜完整内容窗口都落在成片时长内，不砍尾镜。
  const normalizedDuration = Math.min(
    config.video?.shotDurationMax ?? 15,
    Math.max(config.video?.shotDurationMin ?? 4, Math.ceil(Math.round(Number(segment.duration) * 1000) / 1000 || Math.round(shots.reduce((a, s) => a + (Number(s.duration) || 0), 0) * 1000) / 1000))
  )

  // ── 段级超长提醒（2026-10-14 建，2026-10-20 由硬阻断降级为只告警）────────────
  // 问题背景：H3_PROMPT_CHAR_LIMIT 放宽到 20000 后，镜路径的三道防线**全部不触发**——
  //   ① 词预算注入（compileShot.js:1652）临界骨架 15530 字 > 实测 max 9394，数学上确定不触发
  //   ② 提取期摘引用（doubao.js enforcePromptBudget）阈值 19600，而 est 只算资产引用+骨架，
  //      不含正文；3 切点外推 23679 中正文占大部分 → 摘不动
  //   ③ 摘图抛错（compileShot.js:377）仅在摘图发生后触发，而摘图本身未触发
  // 而段路径（compileSegmentCard）**本就不经过 ① ②**（它们分别在 compileShotCard 与
  // 提取路径里），③ 虽调用 createRefCollector 但从不为超限抛错。
  // 净效果：多切段超限时全链路无感，用户拿到缺参考/丢末拍动作的成片，系统显示「已出片」。
  //
  // 2026-10-14 的处置是**提交前硬阻断**（超限直接抛错，对齐镜路径「宁可不出片」的哲学）。
  //
  // 2026-10-20 用户拍板降级为**只告警、不阻断**。依据（本次查证，推翻阻断的前提）：
  //   · 20000 不是官方边界——h3.js:8 明写本地 ComfyUI 链路无官方字符上限，真实边界是
  //     文本编码器 token 窗口且官方未公布，20000 是我方自设的软阈值；
  //   · 工作流 server/workflows/*_api.json 的 CLIPLoader 装的是 `qwen3vl_32b`（Qwen3-VL-32B），
  //     22127 字符 ≈ 5~6K token，距其上下文窗口很远，「超限即丢参考图/末拍动作」在当前
  //     量级上不成立；
  //   · 阻断的代价是确定且立刻可见的（段 191 出不了片），它防的危险却从未被实证。
  // 保留告警：提醒线仍是 h3PromptCharLimit，超了如实告知 + 给出路，出片照常提交。
  // 此处用实际 prompt 而非 est——因为 est 不含正文，而超限恰恰由正文造成。
  // 2026-10-22 文案修正：根因常是 refs 挂载过多（compileShot.js:1913 注释自陈「裁空
  // 全部可变文本仍超限由 refs 挂载过多所致」），原文案"精简画面描述"把用户引到错路。
  // 改为按 refs/正文/状态分类给出，引导用户去拆段或减道具/场景槽位而非精简正文。
  // （ctxir 与自写六段分支不走：非 builtin 装配稿自带字数关口，本提醒只服务 builtin 装配稿。）
  if (useBuiltinAssembly) {
    const limit = Number(config.storyboard?.h3PromptCharLimit) || 20000
    const actual = String(prompt || '').length
    if (actual > limit) {
      const refsCount = Array.isArray(refs) ? refs.length : 0
      const refsByKind = Array.isArray(refs)
        ? refs.reduce((acc, r) => { const k = r?.kind || 'unknown'; acc[k] = (acc[k] || 0) + 1; return acc }, {})
        : {}
      recordAlert({
        episodeId: Number(episodeId) || null, shotId: firstShot?.id, shotNumber: firstShot?.shot_number,
        source: 'segmentPromptCharOverflow', level: 'warn',
        message: `段 ${segment?.segment_number ?? segment?.id ?? '?'} 出片提示词 ${actual} 字，超过 ${limit} 字提醒线（超出 ${actual - limit} 字，本段 ${shots.length} 个切点、参考图 ${refsCount} 个${Object.entries(refsByKind).map(([k, v]) => ` ${k}=${v}`).join('')}）。已照常提交；根因常为参考图/锚句拼装总量超——建议拆段、减少场景/道具槽位，或检查状态锚是否跨字段重复（参考 generated/dryrun-state-modifier.mjs）`,
        detail: JSON.stringify({
          segmentId: segment?.id ?? null,
          promptChars: actual,
          limitChars: limit,
          cutCount: shots.length,
          refsCount,
          refsByKind,
        }).slice(0, 2000),
      })
    }
  }

  // 中文简报对照（只读归档用，纯 CPU 的 buildIrBrief，零 LLM、不改 effectivePrompt 一个字节）：
  // ctxir / sixseg 已在各自分支取模型真实输入简报；builtin 出片走英文逐镜拼装，这里额外附中文简报供页面「中文对照」查看。
  if (!briefZh) {
    try {
      briefZh = buildIrBrief({
        segment, shot: firstShot, shots, refs, audioRefs, ctx,
        duration: normalizedDuration, ratio: params.aspectRatio, repairFeedback,
      }).brief || ''
    } catch { briefZh = '' }
  }

  return {
    effectivePrompt: prompt,
    briefZh,
    refs,
    audioRefs,
    audioList: audioRefs.map((a) => a.audio),
    isCombat: combatInfo.anyCombat,
    normalizedDuration,
    normalizedAspectRatio: params.aspectRatio,
    normalizedMegapixels: params.megapixels,
    tailAnchorUrl,
    continuationVideoSrc: '',
    promptDegrades,
    // 管线追溯（设计定稿 v2 §5.4）：执行器据此把 { pipeline, irTaskId, usage } 回写进
    // video_jobs.result_json（builtin 时 irTaskId/usage 恒 null）。
    pipeline: useSixsegPipeline ? 'sixseg' : (useCtxirPipeline ? 'ctxir' : 'builtin'),
    irTaskId: useSixsegPipeline ? null : ctxirMeta.irTaskId,
    usage: useSixsegPipeline ? null : ctxirMeta.usage,
    // 自写六段追溯（尝试次数/词数/字符数/软提示）；token 用量仍记在 ai_calls，不混入 usage 语义
    sixsegMeta: useSixsegPipeline ? sixsegMeta : null,
    // 段级返工计数回传：三条管线统一回传 live 的驳回意见——ctxir/sixseg 已消费进简报；
    // builtin 不消费但保留（finalizeV4Segment 据此 +1 并保留），避免默认管线重出时把驳回意见清空。
    rawFeedback: repairFeedback,
    sampling: null,
    droppedByTrim: collector?.droppedByTrim || [],
    droppedByDedupe: collector?.droppedByDedupe || [],
  }
}
