import { defineStore } from 'pinia'
import { ref, computed, watch } from 'vue'
import { api } from '../services/api'
import { useModelConfigStore } from './modelConfig'
import {
  confirmDialog, toastSuccess, toastWarn, toastError, toastInfo,
} from '../services/dialog'
import { buildAssetImagePrompt } from '../services/promptBuilder'
import { reconcilePendingAssetGens } from '../services/pendingAssetGens'
import { buildSceneGroupChains } from '../utils/sceneGroupSchedule'
import { hasId, sameId } from '../utils/assetId.js'
import { sceneHeadingTitle } from '../utils/scriptSceneHeadings.js'
import { getVideoEngine, VIDEO_ENGINE_KIND, enginePacksReady, isKnownVideoEngine, getBackendDefaultEngine } from '../data/videoEngines'
import { promptPipelinesReady, isKnownPipeline, isPipelineEnabled, resolvePipelineForSubmit, DEFAULT_PROMPT_PIPELINE, getPromptPipeline } from '../data/promptPipelines'
import { STORAGE_KEYS, STORAGE_KEY_PREFIX, POLL, TIMEOUTS, DELAYS, DEFAULTS, FALLBACK_STYLE, BATCH_GEN } from '../constants/app'
import { tableLabel } from '../constants/assetTypes'
import { STORYBOARD_ALERT_SOURCE_SET } from '../data/alertSources'

const CURRENT_PROJECT_STORAGE_KEY = STORAGE_KEYS.CURRENT_PROJECT

function storyboardSemanticArray(value) {
  if (value === undefined || Array.isArray(value)) return value
  if (typeof value === 'string') {
    try { const parsed = JSON.parse(value); if (Array.isArray(parsed)) return parsed } catch { /* 留给服务端报告非法字段 */ }
  }
  return value
}

// 分镜行（后端蛇形）→ 组件驼峰结构的单一映射源，loadEpisode 与 refreshStoryboardShots 共用
function mapStoryboardScenes(rawScenes) {
  return (rawScenes || []).map((s, sceneIndex) => ({
      id: s.id,
      sceneNumber: s.scene_number || sceneIndex + 1,
      title: s.title,
      scriptSceneId: s.script_scene_id ?? s.scriptSceneId ?? null,
      locationRefs: storyboardSemanticArray(s.locationRefs ?? s.location_refs_json),
      locationRefIssues: s.locationRefIssues || [],
      // 段内切（任务#5）：scene 级段表（后端 GET 下发；保存时据此回传 segments 分组）
      segments: Array.isArray(s.segments) ? s.segments : [],
      // 剧情分镜格挂载产物（2026-11-18 补映射，审计 P1-22）：此前被映射丢弃 →
      // PlotDeductionGridDialog 恒显示「未生成」、stale 警示永不出现 → 重复生成重复计费。
      plotGridUrl: s.plotGridUrl || s.plot_grid_url || '',
      plotGridMeta: s.plotGridMeta ?? s.plot_grid_meta ?? null,
      plotGridStale: !!(s.plotGridStale ?? s.plot_grid_stale),
      shots: (s.shots || []).map((shot, shotIndex) => ({
        id: shot.id,
        storyboardSceneId: shot.storyboard_scene_id ?? shot.storyboardSceneId ?? null,
        shotNumber: shot.shot_number || `${s.scene_number || sceneIndex + 1}-${shotIndex + 1}`,
        duration: shot.duration,
        timingPlan: shot.timingPlan ?? shot.timing_plan_json ?? '',
        displayId: shot.shot_number || `${s.scene_number || sceneIndex + 1}-${shotIndex + 1}`,
        characters: shot.characters || [],
        characterPresence: storyboardSemanticArray(shot.characterPresence ?? shot.character_presence_json),
        relations: storyboardSemanticArray(shot.relations ?? shot.shot_relations_json),
        factBindings: storyboardSemanticArray(shot.factBindings ?? shot.shot_fact_bindings_json),
        // 核对证据与服务端派生状态分开保留；整本回存不能用状态标签替代原始证据。
        semanticReview: shot.semanticReview,
        semanticReviewState: shot.semanticReviewState ?? { status: 'not_checked', sourceChecked: false },
        scriptBeatIds: storyboardSemanticArray(shot.scriptBeatIds),
        sceneAssets: shot.sceneAssets || [],
        propAssets: shot.propAssets || [],
        // 镜级道具状态（后端 propStates）：整本保存原样回传，缺省 null=后端保留库内值
        propStates: shot.propStates ?? null,
        description: shot.description || '',
        shotType: shot.shotType || shot.shot_type || '',
        startTime: shot.startTime ?? shot.start_time ?? 0,
        endTime: shot.endTime ?? shot.end_time ?? 0,
        actionNote: shot.actionNote || shot.action_note || '',
        soundEffects: shot.soundEffects || shot.sound_effects || '',
        cameraMovement: shot.cameraMovement || shot.camera_movement || '',
        cameraAngle: shot.cameraAngle || shot.camera_angle || '',
        cameraElevation: shot.cameraElevation || shot.camera_elevation || '',
        overallSoundscape: shot.overallSoundscape || shot.overall_soundscape || '',
        nonDiegeticMusic: shot.nonDiegeticMusic || shot.non_diegetic_music || '',
        finalFrame: shot.finalFrame || shot.final_frame || '',
        // 结构化末帧必须随整本回存；缺失时后端按“未提交”保留旧值，不再一次保存抹空。
        finalStateJson: shot.finalStateJson ?? shot.final_state_json ?? '',
        initialStateJson: shot.initialStateJson ?? shot.initial_state_json ?? '',
        stateIssues: shot.stateIssues ?? null,
        purpose: shot.purpose || '',
        goal: shot.goal || '',
        emotionTone: shot.emotionTone || shot.emotion_tone || '',
        emotionAnchor: shot.emotionAnchor || shot.emotion_anchor || '',
        actionIntent: shot.actionIntent ?? shot.action_intent_json ?? null,
        shotRole: shot.shotRole || shot.shot_role || '',
        infoPoints: Array.isArray(shot.infoPoints)
          ? shot.infoPoints
          : (() => { try { const v = JSON.parse(shot.info_points || '[]'); return Array.isArray(v) ? v : [] } catch { return [] } })(),
        worldStateIn: shot.worldStateIn || shot.world_state_in || '',
        worldStateOut: shot.worldStateOut || shot.world_state_out || '',
        dialogue: shot.dialogue || null,
        frameUrl: shot.frame_url || '',
        frameUrl2: shot.frame_url2 || '',
        continuityUrl: shot.continuityUrl || shot.continuity_url || '',
        blockingPlan: (() => {
          try {
            if (shot.blockingPlan) return typeof shot.blockingPlan === 'object' ? shot.blockingPlan : JSON.parse(shot.blockingPlan)
            if (shot.blocking_plan) return JSON.parse(shot.blocking_plan)
            return null
          } catch { return null }
        })(),
        // 段内切（2026-10-13）：成片已挂段级——后端 GET 把段成片派生成驼峰 videoUrl（路由 409-434 行），
        // 蛇形 video_url 是 shots 表的废弃死列（恒空）。此处必须双读且驼峰优先：只读蛇形会让
        // 短片页 9 个已出片段全部显示「未出片」占位（占位读 videoUrl=空，角标读 videoGenerated=true，
        // 同卡矛盾同屏）；全库唯一漏网的单读点，ShotRow/删除接口等处均已双读。
        videoUrl: shot.videoUrl || shot.video_url || '',
        videoGenerated: shot.videoGenerated ?? (shot.video_generated === 1 || shot.video_generated === true || shot.video_generated === '1'),
        // L5（2026-10-09）：以下 6 字段此前被本映射函数丢弃——loadEpisode 一刷新，
        // 尾帧锚图列、锚五态徽标、英文待更新黄点、双帧标记全部消失；更糟的是
        // 整本保存会把丢字段后的空值裸写回库，storyboard_url/keyframe_url 被清空
        // （已付费生成的锚图关联丢失）。此处补齐映射，与后端 GET 口径一一对应。
        keyframeUrl: shot.keyframeUrl || shot.keyframe_url || '',
        anchorSnapshot: shot.anchorSnapshot ?? null,
        anchorStale: !!shot.anchorStale,
        // L3②（2026-10-10）：成片资产过时标记——出片后资产（图/描述/名字）变过，
        // 三态：null=存量成片无记录（不显示）；true=过时（角标提示）；false=一致
        videoStale: shot.videoStale ?? null,
        videoReviewStatus: shot.videoReviewStatus || (shot.videoUrl ? 'pending' : 'no_artifact'),
        frameDualKeyframe: !!shot.frameDualKeyframe,
        seamCheck: shot.seamCheck ?? null,
        isCombat: shot.is_combat === 1 ? 1 : (shot.is_combat === 0 ? 0 : null),
        locked: shot.locked === 1 || shot.locked === true,
        version: shot.version || 1,
        fieldSources: (() => {
          const raw = shot.fieldSources || shot.field_sources_json
          if (raw && typeof raw === 'object') return raw
          try { return raw ? JSON.parse(raw) : {} } catch { return {} }
        })(),
        shotUid: shot.shotUid || shot.shot_uid || '',
        beatId: shot.beatId || shot.beat_id || '',
        coverageId: shot.coverageId || shot.coverage_id || '',
        relationType: shot.relationType || shot.relation_type || '',
        relatedShots: Array.isArray(shot.relatedShots)
          ? shot.relatedShots
          : (() => { try { const v = JSON.parse(shot.related_shots_json || '[]'); return Array.isArray(v) ? v : [] } catch { return [] } })(),
        composition: shot.composition || '',
        lens: shot.lens || '',
        depthOfField: shot.depthOfField || shot.depth_of_field || '',
        transitionIn: shot.transitionIn || shot.transition_in || '',
        transitionOut: shot.transitionOut || shot.transition_out || '',
        colorLighting: shot.colorLighting || shot.color_lighting || '',
        // 段内切（任务#5）：镜所属段（后端 GET 派生字段）——段卡片编组与保存时分组还原的依据
        segmentId: shot.segmentId ?? shot.segment_id ?? null,
        scriptSpan: shot.scriptSpan || shot.script_span || '',
        // 分镜线稿卡挂载产物（2026-11-18 补映射，审计 P1-22）：同 plotGrid——此前被丢弃，
        // ShotTextCardDialog 恒显示「未生成」→ 重复生成重复计费。
        shotTextTopviewUrl: shot.shotTextTopviewUrl || shot.shot_text_topview_url || '',
        shotTextCardUrl: shot.shotTextCardUrl || shot.shot_text_card_url || '',
        shotTextMeta: shot.shotTextMeta ?? shot.shot_text_meta ?? null,
        shotTextStale: !!(shot.shotTextStale ?? shot.shot_text_stale),
        // 表演性人声（2026-11-18 启用）：随 GET 下发（humanVoice），后续编辑入口可直连。
        humanVoice: shot.humanVoice || shot.human_voice || '',
        hasFrame: !!shot.frame_url,
        hasBlocking: !!shot.blocking_plan,
        // 回存标识：整场保存靠 (sceneNumber, shotNumber) 定位既有镜头，必须用服务端原值，
        // 否则后端重排后的镜号与前端本地值不一致时会被误判为「新增+删除」，导致镜头被重建（版本链断裂）
        __sceneNumber: s.scene_number ?? sceneIndex + 1,
        __shotNumber: shot.shot_number ?? null,
      })),
    }))
}

// 前端分镜结构 → 回存载荷：本地视图字段不下发（后端不消费），镜号回填服务端原值
// 保留对象引用未变字段的语义：只做浅拷贝 + 剔除，不深改业务字段
function toStoryboardPayload(scenes) {
  // 段内切（任务#5）：保存时回传 segments 分组（后端权威路径）。
  // 分组按「连续同 segmentId」归组：有段信息的镜保住 LLM 设计的多切结构；
  // segmentId 为 null 的新镜每镜自成一段（与服务端旧回退口径一致）。
  const buildSegments = (s) => {
    const groups = []
    // 段行原始记录（服务端 GET 已按 segments 表返回，含 id / blockingPlan）：
    // 段级字段只有这里能拿到（段=shots 派生分组，损失 id 会让段头读不到站位声明）。
    const segRows = new Map((s.segments || []).map((g) => [g.id, g]))
    let cur = null
    for (const shot of (s.shots || [])) {
      const segId = shot.segmentId ?? null
      if (!cur || cur.segmentId !== segId) {
        cur = { segmentId: segId, duration: 0, overallSoundscape: '', nonDiegeticMusic: '', shots: [] }
        groups.push(cur)
      }
      cur.duration += Number(shot.duration) || 0
      // 段级字段以段表为权威；镜级值只作无段行/空段行的兼容兜底。
      // 否则段头刚改完声景/配乐，一次整本保存会用首镜旧值把它抹掉。
      const segRow = segId != null ? segRows.get(segId) : null
      cur.overallSoundscape = segRow?.overallSoundscape || cur.overallSoundscape || shot.overallSoundscape || ''
      cur.nonDiegeticMusic = segRow?.nonDiegeticMusic || cur.nonDiegeticMusic || shot.nonDiegeticMusic || ''
      cur.blockingPlan = segRow?.blockingPlan || cur.blockingPlan || ''
      cur.shots.push(shot)
    }
    return groups
  }
  return (scenes || []).map((s, sceneIndex) => ({
    ...s,
    sceneNumber: s.__sceneNumber ?? s.sceneNumber ?? sceneIndex + 1,
    segments: buildSegments(s).map((g) => ({
      id: g.segmentId,
      duration: g.duration,
      overallSoundscape: g.overallSoundscape,
      nonDiegeticMusic: g.nonDiegeticMusic,
      blockingPlan: g.blockingPlan || '',
      shots: g.shots.map((shot) => {
        const { displayId, hasFrame, hasBlocking, seamCheck, __sceneNumber, __shotNumber, ...rest } = shot
        return { ...rest, shotNumber: __shotNumber || shot.shotNumber }
      }),
    })),
    // 镜平铺表保留（后端按它 upsert 镜行；段分组由上方 segments 承载）
    shots: (s.shots || []).map((shot) => {
      const { displayId, hasFrame, hasBlocking, seamCheck, __sceneNumber, __shotNumber, ...rest } = shot
      return { ...rest, shotNumber: __shotNumber || shot.shotNumber }
    }),
  }))
}

function storyboardGenerationReadiness(readiness, scenes = []) {
  const shots = scenes.flatMap((scene) => scene.shots || [])
  const semanticPending = Array.isArray(readiness?.semanticPending) ? readiness.semanticPending.length : shots.filter((shot) => shot.semanticReviewState?.status !== 'pass' || shot.semanticReviewState?.sourceChecked !== true).length
  const ready = readiness?.ready === false ? false : semanticPending === 0
  return { ready, semanticPending,
    detail: `共 ${shots.length} 个镜头；内容待核对 ${semanticPending} 镜。${ready ? '可人工核对当前稿后确认分镜。' : '请先查看待处理项，再人工核对当前稿。'}` }
}

function stripInstructionEcho(originalText, newText) {
  const patterns = [
    /按[上照]述|根据上述/,
    /把.{1,16}改成.{0,40}(生成|一个?\d+\s*秒)/,
    /生成.{0,10}一个?.{0,6}\d+\s*秒.{0,8}的?剧本/,
    /\d+\s*秒(左右)?的(剧本|故事)/,
  ]
  const looksLikeEcho = (line) => {
    const t = line.trim()
    if (!t || t.length > 120) return false
    return patterns.some((re) => re.test(t))
  }
  const originalLines = new Set(String(originalText || '').split('\n').map((l) => l.trim()))
  const lines = String(newText || '').split('\n')
  const kept = []
  let removed = 0
  for (const line of lines) {
    if (looksLikeEcho(line) && !originalLines.has(line.trim())) {
      removed++
      continue
    }
    kept.push(line)
  }
  return { text: kept.join('\n'), removed }
}

// 资产中文标签走 constants/assetTypes 单一事实源，不在 store 里另写一份
const ASSET_TABLE_LABEL = (table) => tableLabel(table) || table

// 合并三表的风险报告为决策弹窗明细（后端 persistAssets 的 guard 预检返回结构）
// 风险报告字段 → 展示名：拍板弹窗要让人知道「变的是描述还是服装」，不只是「谁变了」
// anti_drift/design_system 已下线（2026-11-05），展示名保留仅为兼容旧报告明细
const RISK_FIELD_ZH = {
  role: '定位', description: '描述', appearance: '服装锁', image_url: '图片', audio_url: '音色',
  color: '颜色', name_en: '英文名', description_en: '英文描述',
  summary: '摘要', prop_names: '道具清单', title_en: '英文标题',
  summary_en: '英文摘要', location: '大范围地点', space_type: '空间类型', space_evidence: '空间依据', owner: '归属',
}

function buildCombinedRiskDetails(reports = {}) {
  const details = []
  for (const [table, report] of Object.entries(reports)) {
    const changed = (report.overwrites || []).map((o) => {
      const fields = (o.fields || []).map((f) => RISK_FIELD_ZH[f.field] || f.field).join('、')
      return fields ? `${o.name}（${fields}）` : o.name
    })
    const removed = (report.deletions || []).map((d) => `删除 ${d.name}`)
    // 只列条目不报计数——名单本身就是信息，再写「覆盖 X 处」是同一件事说两遍
    const items = [...changed, ...removed]
    if (!items.length) continue
    const preview = items.slice(0, 6).join('、') + (items.length > 6 ? ` 等 ${items.length} 项` : '')
    details.push({ label: ASSET_TABLE_LABEL(table), value: preview, tone: 'warn' })
  }
  return details
}


function getStoredProjectId() {
  try {
    const value = window.localStorage.getItem(CURRENT_PROJECT_STORAGE_KEY)
    return value ? Number(value) : null
  } catch {
    return null
  }
}

function storeCurrentProjectId(projectId) {
  try {
    if (projectId) window.localStorage.setItem(CURRENT_PROJECT_STORAGE_KEY, String(projectId))
    else window.localStorage.removeItem(CURRENT_PROJECT_STORAGE_KEY)
  } catch {
  }
}

function parseScenesFromScript(content) {
  const lines = content.split('\n')
  const scenes = []
  let current = null

  for (const line of lines) {
    const heading = sceneHeadingTitle(line)
    if (heading !== null) {
      if (current) scenes.push(current)
      current = {
        id: scenes.length + 1,
        title: heading || line.trim(),
        summary: '',
      }
    } else if (current && line.trim() && !line.match(/^(场景|人物)[：:]/)) {
      const text = line.replace(/^[：:].+[：:]$/, '').trim()
      if (text && !current.summary) {
        current.summary = text.length > 40 ? text.slice(0, 40) + '...' : text
      }
    }
  }
  if (current) scenes.push(current)

  return scenes.map((s, i) => ({
    ...s,
    id: i + 1,
    summary: s.summary || DEFAULTS.EMPTY_SUMMARY,
  }))
}

export const useProjectStore = defineStore('project', () => {
  const projectTitle = ref(DEFAULTS.PROJECT_TITLE)
  const currentProjectId = ref(null) 
  const currentEpisode = ref(1)
  const initialized = ref(false) 
  const currentEpisodeId = ref(null)
// 分镜数据版本号（2026-11-18）：refreshStoryboardShots 就地 Object.assign 不改数组引用，
// StoryboardView 的 watch(() => store.storyboardScenes) 感知不到 → 质检红绿条停留在旧快照
//（审计 P1-25）。每次整集装载/刷新自增，视图 watch 本计数器触发重扫。
const storyboardRev = ref(0) 
  const episodes = ref([]) 
  const aspectRatio = ref(DEFAULTS.ASPECT_RATIO)
  const generatingAssetIds = ref([])
  const assetGenControllers = new Map()

  // imageModel 语义 = ai_model_entries.id（生图条目 id），不再是 provider 字符串。
  // 本地存量值若不是有效条目 id，等 modelConfig 加载完成后回落到默认条目。
  const imageModel = ref(localStorage.getItem(STORAGE_KEYS.IMAGE_MODEL) || '')
  watch(imageModel, (v) => {
    try {
      if (v) localStorage.setItem(STORAGE_KEYS.IMAGE_MODEL, String(v))
      else localStorage.removeItem(STORAGE_KEYS.IMAGE_MODEL)
    } catch {  }
  })
  // 出片引擎（2026-10-16 修）：本地存的选择【原样沿用】，等引擎包清单落定后再校验一次。
  // ⚠ 这里绝不能立刻 getVideoEngine() 回落：引擎包是异步拉取的，冷启动时可插拔引擎
  // （如双采 h3dual）还没合并进表，会被 getVideoEngine() 当成未知值回落到默认引擎，
  // 再被 watch 写回本地 —— 结果是用户上次选的引擎在每次刷新后被静默抹掉，下拉显示
  // 「全能V5」而用户以为还是双采，于是按 A 的价格出了 B 的片（事后无法从成片分辨）。
  const storedVideoModel = String(localStorage.getItem(STORAGE_KEYS.VIDEO_MODEL) || '').trim()
  const videoModel = ref(storedVideoModel || getBackendDefaultEngine())
  watch(videoModel, (v) => {
    try {
      if (v) localStorage.setItem(STORAGE_KEYS.VIDEO_MODEL, String(v))
      else localStorage.removeItem(STORAGE_KEYS.VIDEO_MODEL)
    } catch {  }
  })
  // 引擎包落定后补校验：只有确认本地值确实不在引擎表里（引擎包被删 / 值被写坏），
  // 才回落默认引擎并改写本地。此时表已完整，不会再误伤可插拔引擎。
  enginePacksReady.then(() => {
    const cur = String(videoModel.value || '')
    if (cur && !isKnownVideoEngine(cur)) {
      const fallback = getBackendDefaultEngine()
      console.warn(`[videoModel] 本地引擎「${cur}」不在引擎表中，回落到默认「${fallback}」`)
      videoModel.value = fallback
    }
  })

  // 出片提示词管线（设计定稿 v2 §5.5）：模式与 videoModel 完全一致——本地存值【原样沿用】，
  // 等可用性清单落定（promptPipelinesReady）后再校验：未知值 / 服务端已停用 → 回落 builtin
  // + console.warn（回落方向安全，但必须留日志）。冷启动 ready 前不校验，防把 ctxir 误判回落。
  const storedPipeline = String(localStorage.getItem(STORAGE_KEYS.PIPELINE) || '').trim()
  const pipeline = ref(storedPipeline || DEFAULT_PROMPT_PIPELINE)
  watch(pipeline, (v) => {
    try {
      if (v) localStorage.setItem(STORAGE_KEYS.PIPELINE, String(v))
      else localStorage.removeItem(STORAGE_KEYS.PIPELINE)
    } catch {  }
  })
  promptPipelinesReady.then(() => {
    const cur = String(pipeline.value || '')
    if (!cur || !isKnownPipeline(cur) || !isPipelineEnabled(cur)) {
      const safeFallback = isPipelineEnabled(DEFAULT_PROMPT_PIPELINE) ? DEFAULT_PROMPT_PIPELINE : 'builtin'
      console.warn(`[promptPipeline] 当前管线「${cur}」未知或已停用，回落到「${safeFallback}」`)
      pipeline.value = safeFallback
    }
  })

  // 单镜时长上下限由后端配置下发（SHOT_DURATION_MIN / MAX / DEFAULT）。
  // 前端不再写死 3 / 5 / 15：否则与后端下限不一致时提交会被直接拒绝。
  const shotDurationLimits = ref({ min: 4, max: 15, default: 8, concurrency: 1 })
  let durationLimitsPromise = null
  function loadShotDurationLimits({ force = false } = {}) {
    if (durationLimitsPromise && !force) return durationLimitsPromise
    durationLimitsPromise = api
      .getShotDurationLimits()
      .then((d) => {
        const min = Number(d?.min)
        const max = Number(d?.max)
        if (!Number.isFinite(min) || !Number.isFinite(max) || min <= 0 || max < min) return
        const def = Number(d?.default)
        const cc = Number(d?.concurrency)
        shotDurationLimits.value = {
          min,
          max,
          default: Number.isFinite(def) && def >= min && def <= max ? def : min,
          concurrency: Number.isFinite(cc) && cc >= 1 ? Math.floor(cc) : 1,
        }
      })
      .catch(() => {  })
    return durationLimitsPromise
  }
  function clampShotDuration(value, fallback) {
    const { min, max, default: def } = shotDurationLimits.value
    const n = Number(value)
    const base = Number.isFinite(n) && n > 0 ? n : Number(fallback) || def
    return Math.max(min, Math.min(max, base))
  }

  // 生图条目加载完成后校验本地存量值：不是有效条目 id（含空值/历史 provider 值）
  // 或所选条目已停用（会从下拉里消失）时，回落到默认条目
  const modelConfig = useModelConfigStore()
  modelConfig.load().catch(() => {})
  watch(
    () => modelConfig.enabledImageEntries,
    (entries) => {
      if (!Array.isArray(entries) || !entries.length) return
      const ids = entries.map((e) => String(e.id))
      if (ids.includes(String(imageModel.value))) return
      const fallback = entries.find((e) => e.is_default) || entries[0]
      if (fallback) imageModel.value = String(fallback.id)
    },
    { immediate: true, deep: true }
  )
  const generatingStoryboardIds = ref([]) 
  const generatingBlockingIds = ref([]) 
  const generatingKeyframeIds = ref([])
  const generatingSceneGridIds = ref([]) 
  const systemAlerts = ref([])
  const systemAlertCount = ref(0)
  const generatingVideoIds = ref([]) 
  const batchStoryboardGenerating = ref(false) 
  const batchBlockingGenerating = ref(false) 
  const artStyle = ref(DEFAULTS.ART_STYLE)

  const currentStyle = ref({ ...FALLBACK_STYLE })
  const stylePresets = ref([])

  async function ensureStylePresets() {
    if (stylePresets.value.length) return stylePresets.value
    try {
      const data = await api.getStyles()
      stylePresets.value = (data.categories || []).flatMap((c) => c.presets || [])
    } catch {
    }
    return stylePresets.value
  }

  function getStylePrompt() {
    const cur = currentStyle.value
    if (cur?.prompt) return cur.prompt
    const name = cur?.label || artStyle.value
    const hit = stylePresets.value.find((p) => p.label === name)
    return hit?.prompt || name || ''
  }

  function setStyle(style) {
    currentStyle.value = style
    artStyle.value = style.label
    if (currentProjectId.value) {
      api.updateProject(currentProjectId.value, { art_style: style.label }).catch(() => {})
    }
  }

  async function restoreStyleFromProject(styleName) {
    if (!styleName) return
    artStyle.value = styleName
    if (currentStyle.value?.label === styleName && currentStyle.value?.coverUrl) return
    const list = await ensureStylePresets()
    const hit = list.find((p) => p.label === styleName)
    if (hit) currentStyle.value = hit
  }

  const scriptConfirmed = ref(false)
  const storyboardConfirmed = ref(false)
  const scenes = ref([])
  const activeSceneId = ref(null)
  const scriptContent = ref('') 
  const scriptVersions = ref([]) 
  const pendingRewrite = ref(null) 
  const scriptOutline = ref(null)
  const outlineLoading = ref(false)
  const outlineVersion = computed(() => scriptOutline.value?.outlineVersion || 0)
  const outlineConfirmed = computed(() => !!scriptOutline.value?.outlineConfirmed)
  const outlineDirty = computed(() => !scriptOutline.value || scriptOutline.value.scriptContent !== scriptContent.value)

  const aiMessages = ref([
    {
      role: 'assistant',
      content:
        DEFAULTS.AI_GREETING,
    },
  ])

  const aiInput = ref('')

  const aiLoading = ref(false)
  const aiStatus = ref('')
  const aiProgressMessage = ref('')
  const currentTaskId = ref('')

  const sbProgress = ref(null)
  let sbProgressTimer = null
  let sbRequestRun = null


  const characters = ref([])
  const props = ref([])
  const assetScenes = ref([])
  const storyboardScenes = ref([])
  const storyboardSource = ref('generated')
  const projectCharacters = ref([])

  // 数据实际所属集（2026-12-24 切集写保护）：只有 loadEpisode 把整集数据落地后才置值，
  // 切换/加载期间为 null。切集时 currentEpisodeId 会先落成目标集（代际守卫需要它），
  // 而界面数据仍是上一集——这段在途窗口里，任何「读当前集 + 读当前数据」的保存都会
  // 把上一集内容写进新集。所有写操作统一走 assertEpisodeWritable 拦这一段。
  const loadedEpisodeId = ref(null)
  const episodeLoading = ref(false)

  const wordCount = computed(() => scriptContent.value.replace(/\s/g, '').length)
  const totalShots = computed(() => storyboardScenes.value.reduce((sum, s) => sum + s.shots.length, 0))
  const totalDuration = computed(() => storyboardScenes.value.reduce((sum, s) => sum + s.shots.reduce((ss, shot) => ss + shot.duration, 0), 0))

  watch(scriptContent, (content) => {
    // 服务端大纲是已保存结构的事实源；本地编辑中的即时预览只作临时导航，保存后由服务端重建。
    const parsed = scriptOutline.value?.scriptContent === content
      ? (scriptOutline.value.scenes || []).map((s) => ({ ...s, id: s.sceneNumber }))
      : parseScenesFromScript(content || '')
    scenes.value = parsed
    const validIds = parsed.map((s) => s.id)
    if (!activeSceneId.value || !validIds.includes(activeSceneId.value)) {
      activeSceneId.value = parsed[0]?.id ?? null
    }
  })


  function handleAiProgress(status, detail) {
    aiStatus.value = status
    aiProgressMessage.value = detail?.message || ''
    if (detail?.taskId) currentTaskId.value = detail.taskId
  }

  function saveAiChatHistory() {
    if (!currentEpisodeId.value) return
    api.saveAiChatHistory(currentEpisodeId.value, aiMessages.value).catch((e) => {
      console.warn('保存问答记录失败:', e.message)
    })
  }

  function applyOutlineSnapshot(outline, { syncText = false } = {}) {
    if (!outline) return
    scriptOutline.value = outline
    if (syncText) scriptContent.value = outline.scriptContent || ''
    scenes.value = (outline.scenes || []).map((scene) => ({ ...scene, id: scene.sceneNumber }))
    scriptConfirmed.value = !!outline.scriptConfirmed
    const validIds = scenes.value.map((s) => s.id)
    if (!validIds.includes(activeSceneId.value)) activeSceneId.value = scenes.value[0]?.id ?? null
  }

  async function loadScriptOutline({ syncText = false, silent = true } = {}) {
    if (!currentEpisodeId.value) return { success: false, error: '当前没有选中的集' }
    outlineLoading.value = true
    try {
      const result = await api.getScriptOutline(currentEpisodeId.value)
      applyOutlineSnapshot(result.outline, { syncText })
      return { success: true, outline: result.outline }
    } catch (e) {
      // 失败即作废：留着上一集的大纲会被当成当前集（分场操作按它算 baseVersion、界面显示它的场次）。
      scriptOutline.value = null
      if (!silent) toastError('加载分场大纲失败', { detail: String(e.message) })
      return { success: false, error: e.message, status: e.status }
    } finally {
      outlineLoading.value = false
    }
  }

  async function applyScriptOutlineOperations(operations) {
    if (!currentEpisodeId.value || !scriptOutline.value) return { success: false, error: '分场大纲尚未加载' }
    if (!assertEpisodeWritable('分场操作')) return { success: false, error: '剧集正在切换或加载中' }
    outlineLoading.value = true
    try {
      const result = await api.applyScriptOutlineOperations(currentEpisodeId.value, {
        baseVersion: outlineVersion.value,
        operations,
      })
      applyOutlineSnapshot(result.outline, { syncText: true })
      return { success: true, outline: result.outline }
    } catch (e) {
      toastError('分场操作失败', { detail: String(e.message) })
      return { success: false, error: e.message, status: e.status, data: e.data }
    } finally {
      outlineLoading.value = false
    }
  }

  async function updateScriptOutlineScene(sceneId, patch) {
    return applyScriptOutlineOperations([{ type: 'update', sceneId, patch }])
  }

  async function confirmScriptOutline() {
    if (!currentEpisodeId.value || !scriptOutline.value) return { success: false, error: '分场大纲尚未加载' }
    if (!assertEpisodeWritable('确认分场')) return { success: false, error: '剧集正在切换或加载中' }
    outlineLoading.value = true
    try {
      const result = await api.confirmScriptOutline(currentEpisodeId.value, { baseVersion: outlineVersion.value })
      applyOutlineSnapshot(result.outline, { syncText: true })
      toastSuccess('剧本与分场大纲已确认')
      return { success: true, outline: result.outline }
    } catch (e) {
      toastError('确认分场大纲失败', { detail: String(e.message) })
      return { success: false, error: e.message, status: e.status, data: e.data }
    } finally {
      outlineLoading.value = false
    }
  }

  // 写操作前置守卫：数据尚未落地、或落地的是另一集时一律拒绝（切集在途窗口的跨集写入防线）。
  function assertEpisodeWritable(action = '操作') {
    if (!currentEpisodeId.value) {
      toastWarn('当前没有选中的集')
      return false
    }
    if (loadedEpisodeId.value !== currentEpisodeId.value) {
      toastWarn(
        episodeLoading.value
          ? `${action}已取消：剧集正在切换或加载中，请稍候再试`
          : `${action}已取消：当前集数据未就绪（上次加载未完成），请重新选择该集或刷新页面`,
      )
      return false
    }
    return true
  }

  async function loadEpisode(episodeId, { retries = 2 } = {}) {
    // 请求代际守卫（2026-11-18，审计 P0-2）：快速切集时旧集的在途响应晚到，会把 A 集的
    // 分镜/剧本/资产整本写进 B 集的界面与 store——此时「确认分镜」会把 A 集内容回传保存
    // 并触发 B 集原镜剪枝删除（唯一跨集数据污染路径）。响应落地前先校验目标集未变。
    const requestEpisodeId = episodeId
    // 进入加载即作废「数据所属集」与上一集的大纲：本次数据完整落地前，任何写操作都被守卫拦下；
    // 大纲先清空，避免加载窗口里拿上一集的大纲当当前集用（分场操作按它算 baseVersion）。
    loadedEpisodeId.value = null
    scriptOutline.value = null
    episodeLoading.value = true
    try {
      const ep = await api.getEpisode(episodeId)
      if (currentEpisodeId.value && currentEpisodeId.value !== requestEpisodeId) {
        console.warn(`[loadEpisode] 丢弃晚到响应（请求集 ${requestEpisodeId}，当前集 ${currentEpisodeId.value}）`)
        return { success: false, stale: true, error: '已切换到其他剧集，本次加载结果已丢弃' }
      }
      currentEpisodeId.value = ep.id
      if (currentProjectId.value) rememberEpisodeSelection(currentProjectId.value, ep.id) 
      loadExtractInfo() 
      loadStoryboardInfo() 
      episodeScriptHash.value = ep.scriptHash || ''
      episodeAssetsFp.value = ep.assetsScriptFp || ''
      episodeStoryboardFp.value = ep.storyboardScriptFp || ''
      storyboardSource.value = ep.storyboardSource || 'generated'
      scriptContent.value = ep.script_content || ''
      scriptConfirmed.value = !!ep.scriptConfirmed
      storyboardConfirmed.value = !!ep.storyboardConfirmed
      characters.value = (ep.characters || []).map(({ image_url, audio_url, ...c }) => ({
        ...c,
        imageUrl: image_url || c.imageUrl || '',
        audioUrl: audio_url || c.audioUrl || '',
        projectCharacterId: c.project_character_id || c.projectCharacterId || null,
        linkedToProject: c.linkedToProject || !!c.project_character_id || !!c.projectCharacterId,
        nameEn: c.nameEn || c.name_en || '',
        descriptionEn: c.descriptionEn || c.description_en || '',
      }))
      props.value = (ep.props || []).map(({ image_url, ...p }) => ({
        ...p,
        imageUrl: image_url || p.imageUrl || '',
        nameEn: p.nameEn || p.name_en || '',
        descriptionEn: p.descriptionEn || p.description_en || '',
      }))
      assetScenes.value = (ep.scenes || []).map((s) => ({
        id: s.id,
        sceneNumber: s.scene_number || 0,
        name: s.name || s.scene_name || s.title || `场景${s.scene_number || ''}`,
        description: s.description || s.summary || '',
        propNames: Array.isArray(s.propNames) ? s.propNames : [],
        imageUrl: s.image_url || '',
        spaceType: s.space_type || '',
        location: s.location || '',
        // 空气介质/时段必须随加载进 store 并在保存时原样回传：服务端编辑保存按
        // 「没传=清空」处理，这里漏映射会导致设定页任何一次场景保存把这两个
        // 字段（连同出片消费的 _en 版）静默抹掉。键名保持 snake_case，
        // 与详情弹窗的读写、scenes 保存路由的取值口径一致。
        air_medium: s.air_medium || s.airMedium || '',
        time_of_day: s.time_of_day || s.timeOfDay || '',
        lightingEn: s.lighting_en || '',
        titleEn: s.title_en || '',
        summaryEn: s.summary_en || '',
        spatialGroup: s.spatialGroup || '',
        spatialRole: s.spatialRole || '',
        elements: Array.isArray(s.elements) ? s.elements : [],
        sharedEnv: Array.isArray(s.sharedEnv) ? s.sharedEnv : [],
        relations: Array.isArray(s.relations) ? s.relations : [],
      }))
      resumePendingAssetGens().catch(() => {})

      storyboardScenes.value = mapStoryboardScenes(ep.storyboardScenes)
      storyboardRev.value += 1

      if (scriptContent.value.trim()) {
        scenes.value = parseScenesFromScript(scriptContent.value)
      }
      if (Array.isArray(ep.aiChatHistory) && ep.aiChatHistory.length) {
        aiMessages.value = ep.aiChatHistory
      } else {
        aiMessages.value = [{
          role: 'assistant',
          content: DEFAULTS.AI_GREETING,
        }]
      }
      restoreGeneratingImages()
      restoreGeneratingVideos()
      // 整集数据已落地：此刻起写操作放行（大纲仍在加载，大纲类操作因 scriptOutline 为空继续被拒）。
      loadedEpisodeId.value = requestEpisodeId
      await loadScriptOutline()
      return { success: true }
    } catch (e) {
      if (retries > 0) {
        await new Promise((r) => setTimeout(r, DELAYS.LOAD_RETRY_MS))
        return loadEpisode(episodeId, { retries: retries - 1 })
      }
      console.warn('加载后端数据失败:', e.message)
      return { success: false, error: e.message }
    } finally {
      episodeLoading.value = false
    }
  }

  let imageJobPollTimer = null
  let videoJobPollTimer = null
  async function refreshShotImageFields() {
    if (!currentEpisodeId.value) return
    try {
      const ep = await api.getEpisode(currentEpisodeId.value)
      const freshMap = new Map()
      for (const s of ep.storyboardScenes || []) {
        for (const sh of s.shots || []) freshMap.set(sh.id, sh)
      }
      for (const scene of storyboardScenes.value) {
        for (const f of scene.shots) {
          const fresh = freshMap.get(f.id)
          if (!fresh) continue
          const newFrame = fresh.frame_url || ''
          const newFrame2 = fresh.frame_url2 || ''
          if (newFrame && newFrame !== f.frameUrl) { f.frameUrl = newFrame; f.hasFrame = true }
          if (newFrame2 && newFrame2 !== f.frameUrl2) f.frameUrl2 = newFrame2
        }
      }
    } catch {  }
  }

  // —— 单镜 AI 重写 / 版本链刷新（重生成、回退、时长顺延后统一走这里）——
  const regeneratingShotIds = ref([])

  // 拉取服务端最新分镜行，按 id 就地覆盖本地镜像（内容/时轴/锁定全量刷新）；
  // 场次或镜头数量与本地不一致（锁定镜跳过删除、清空重来等结构变化）时整体重建
  async function refreshStoryboardShots() {
    if (!currentEpisodeId.value) return
    // 请求代际守卫（2026-11-18，审计 P0-2）：同 loadEpisode——响应落地前校验仍在同一集。
    const requestEpisodeId = currentEpisodeId.value
    try {
      const ep = await api.getEpisode(currentEpisodeId.value)
      if (currentEpisodeId.value !== requestEpisodeId) {
        console.warn('[refreshStoryboardShots] 丢弃晚到响应（已切换剧集）')
        return
      }
      // 单镜保存可能触发服务端撤销分镜确认态（PUT shot 返回并落库 storyboard_confirmed=0），
      // 此处必须同步确认态；结构变化分支也必须递增 storyboardRev 驱动质检重扫。
      storyboardConfirmed.value = !!ep.storyboardConfirmed
      const mapped = mapStoryboardScenes(ep.storyboardScenes)
      const local = storyboardScenes.value
      const sameShape = mapped.length === local.length && mapped.every((s, i) =>
        s.id === local[i].id
        && s.shots.length === local[i].shots.length
        && s.shots.every((sh, j) => sh.id === local[i].shots[j].id)
      )
      if (!sameShape) {
        storyboardScenes.value = mapped
        storyboardRev.value += 1
        return
      }
      for (let i = 0; i < mapped.length; i++) {
        for (let j = 0; j < mapped[i].shots.length; j++) {
          Object.assign(local[i].shots[j], mapped[i].shots[j])
        }
        // 段级表单源刷新（2026-10-14 修复）：先前只并镜行，scene.segments（声景/配乐/
        // 段号/成片状态）不更新——段级编辑保存或出片后，段头字段拿不到最新值。
        local[i].segments = mapped[i].segments
      }
      // 就地 Object.assign 不改数组引用，watch(() => store.storyboardScenes) 感知不到
      // ——版本号计数器让 StoryboardView 的质检重扫在每次刷新后可靠触发（审计 P1-25）。
      storyboardRev.value += 1
    } catch (e) {
      console.warn('[refreshStoryboardShots] 刷新分镜失败:', e.message)
    }
  }

  // 单镜 AI 重写：上下文由后端组装（前镜落帧承接/后镜出画约束/剧本片段/资产清单），完成后全量刷新
  async function regenerateShot(shotId, instruction = '') {
    if (!currentEpisodeId.value) return { success: false, error: '未加载剧集' }
    if (!assertEpisodeWritable('单镜重写')) return { success: false, error: '剧集正在切换或加载中' }
    if (regeneratingShotIds.value.includes(shotId)) return { success: false, error: '该镜头正在重写中' }
    regeneratingShotIds.value.push(shotId)
    try {
      const r = await api.regenerateShot(currentEpisodeId.value, shotId, { instruction: String(instruction || '').trim() })
      await refreshStoryboardShots()
      return { success: true, shot: r.shot }
    } catch (e) {
      return { success: false, error: e.message }
    } finally {
      regeneratingShotIds.value = regeneratingShotIds.value.filter((id) => id !== shotId)
    }
  }

  async function restoreGeneratingImages() {
    if (batchStoryboardGenerating.value || batchBlockingGenerating.value) return
    try {
      const data = await api.getImageJobsInflight()
      const jobs = Array.isArray(data.jobs) ? data.jobs : []
      generatingStoryboardIds.value = jobs.map((j) => j.shotId)
      if (imageJobPollTimer) { clearInterval(imageJobPollTimer); imageJobPollTimer = null }
      if (!jobs.length) return
      let polls = 0
      imageJobPollTimer = setInterval(async () => {
        polls++
        if (polls > POLL.MAX_POLLS.IMAGE_JOB) {
          clearInterval(imageJobPollTimer)
          imageJobPollTimer = null
          generatingStoryboardIds.value = []
          return
        }
        try {
          const d = await api.getImageJobsInflight()
          const remaining = Array.isArray(d.jobs) ? d.jobs : []
          if (remaining.length < jobs.length) {
            generatingStoryboardIds.value = remaining.map((j) => j.shotId)
            refreshShotImageFields()
          }
          if (!remaining.length) {
            clearInterval(imageJobPollTimer)
            imageJobPollTimer = null
          }
        } catch {  }
      }, POLL.INTERVAL_MS)
    } catch (e) {
      console.warn('[restoreGeneratingImages] 恢复生成中任务失败:', e.message)
    }
  }

  async function fetchVideoJobs() {
    if (!currentEpisodeId.value) return []
    try {
      const r = await api.getVideoJobs(currentEpisodeId.value)
      return Array.isArray(r.jobs) ? r.jobs : []
    } catch { return [] }
  }

  const videoJobFailedNotified = new Set()

  // 失败提示的新鲜度窗口：只提示「刚发生」的失败。error toast 没有自动消失时间
  // （TOAST_DURATION.error = 0，会一直挂在右下角），而接口返回的是本集全部历史任务——
  // 若每次开页面都把历史失败重弹一遍，用户会被早就过去的旧失败反复打扰
  // （典型：某镜后来重出成功了，那条失败提示还杵在右下角）。
  const FAILED_TOAST_FRESH_MS = 5 * 60 * 1000

  // SQLite CURRENT_TIMESTAMP 是 UTC 的 'YYYY-MM-DD HH:MM:SS'，补 Z 才能被正确解析；
  // 解析不出来时返回 NaN，由调用方按「刚发生」处理，避免漏报真正的失败。
  function jobFinishedAtMs(value) {
    const s = String(value || '').trim()
    if (!s) return NaN
    const ms = Date.parse(s.includes('T') ? s : `${s.replace(' ', 'T')}Z`)
    return Number.isFinite(ms) ? ms : NaN
  }

  // 出片任务轮询：状态来自服务端 video_jobs 表，刷新/重开页面都能接上。
  // 有活动任务就持续轮询，全部结束后自动停止。
  function startVideoJobPolling() {
    if (videoJobPollTimer) return
    videoJobPollTimer = setInterval(async () => {
      try {
        const jobs = await fetchVideoJobs()
        const active = jobs.filter((j) => j.status === 'queued' || j.status === 'running')
        generatingVideoIds.value = active.map((j) => Number(j.shot_id))
        for (const j of jobs) {
          if (j.status !== 'failed' || videoJobFailedNotified.has(j.id)) continue
          const finishedAt = jobFinishedAtMs(j.finished_at)
          // 陈旧失败（上一轮会话、或已重出成功的旧任务）静默标记为已通知，不再打扰
          if (Number.isFinite(finishedAt) && Date.now() - finishedAt >= FAILED_TOAST_FRESH_MS) {
            videoJobFailedNotified.add(j.id)
            continue
          }
          videoJobFailedNotified.add(j.id)
          // 标题用镜头号（如「镜 3-1」）并点明原因类别；详情先说该做什么，再附原始信息。
          // 分类由服务端给出（server/jobs/videoFailure.js），这里只负责展示。
          const f = j.failure
          const detail = f
            ? `${f.hint}\n失败环节：${f.stageLabel}\n原始信息：${String(j.error || '未知错误')}`
            : String(j.error || '未知错误')
          toastError(`${j.target_label || `镜 ${j.shot_id}`} 出片失败${f ? `：${f.causeLabel}` : ''}`, { detail })
        }
        // 无论是否还有活动任务都要刷新镜头数据：任务在两轮轮询之间完成时，状态已变为
        // succeeded/failed，若只在「仍有活动任务」时刷新，最后一个完成的任务会永远错过
        // 它落库的成片 URL——表现为不手动刷新页面就看不到刚出的视频。
        await refreshShotVideoFields().catch(() => {})
        if (!active.length) {
          clearInterval(videoJobPollTimer)
          videoJobPollTimer = null
        }
      } catch {  }
    }, POLL.INTERVAL_MS)
  }

  async function restoreGeneratingVideos() {
    try {
      const jobs = await fetchVideoJobs()
      const active = jobs.filter((j) => j.status === 'queued' || j.status === 'running')
      generatingVideoIds.value = active.map((j) => Number(j.shot_id))
      if (active.length) startVideoJobPolling()
    } catch (e) {
      console.warn('[restoreGeneratingVideos] 恢复出片任务失败:', e.message)
    }
  }

  async function refreshShotVideoFields() {
    if (!currentEpisodeId.value) return
    try {
      const ep = await api.getEpisode(currentEpisodeId.value)
      const freshMap = new Map()
      for (const s of ep.storyboardScenes || []) {
        for (const sh of s.shots || []) freshMap.set(sh.id, sh)
      }
      for (const scene of storyboardScenes.value) {
        for (const f of scene.shots) {
          const fresh = freshMap.get(f.id)
          if (!fresh) continue
          const newVideo = fresh.video_url || fresh.videoUrl || ''
          if (newVideo && newVideo !== f.videoUrl) f.videoUrl = newVideo
        }
      }
    } catch {  }
  }

  async function loadProjectCharacters() {
    if (!currentProjectId.value) {
      projectCharacters.value = []
      return
    }
    try {
      projectCharacters.value = await api.getProjectCharacters(currentProjectId.value)
    } catch (e) {
      console.warn('加载项目角色库失败:', e.message)
      projectCharacters.value = []
    }
  }

  function clearGenerationState() {
    scriptVersions.value = []
    pendingRewrite.value = null
    lastExtractInfo.value = null
    lastStoryboardInfo.value = null
    episodeScriptHash.value = ''
    episodeAssetsFp.value = ''
    episodeStoryboardFp.value = ''
  }

  function clearCurrentEpisode() {
    clearGenerationState()
    currentEpisodeId.value = null
    currentEpisode.value = 1
    episodes.value = []
    scriptContent.value = ''
    scriptOutline.value = null
    scriptConfirmed.value = false
    storyboardConfirmed.value = false
    scenes.value = []
    activeSceneId.value = null
    characters.value = []
    props.value = []
    assetScenes.value = []
    storyboardScenes.value = []
    aiMessages.value = [{
      role: 'assistant',
      content: DEFAULTS.AI_GREETING,
    }]
  }

  async function selectProject(projectId) {
    try {
      clearGenerationState()
      const project = await api.getProject(projectId)
      projectTitle.value = project.title || '未命名项目'
      aspectRatio.value = project.aspect_ratio || DEFAULTS.ASPECT_RATIO
      await ensureStylePresets()
      await restoreStyleFromProject(project.art_style)
      currentProjectId.value = project.id
      storeCurrentProjectId(project.id)
      storyboardConfirmed.value = false
      const epList = await api.getEpisodes(project.id)
      episodes.value = epList
      await loadProjectCharacters()
      if (epList.length > 0) {
        const rememberedId = recallEpisodeSelection(project.id)
        const remembered = epList.find((e) => e.id === rememberedId)
        const first = remembered || epList[0]
        currentEpisode.value = first.episode_number || 1
        // 跨项目切换时 currentEpisodeId 仍指旧项目的集，loadEpisode 的代际守卫会把
        // 新项目首集的响应当「晚到响应」丢弃——项目切换后界面残留上个项目内容。
        // 先清位：守卫对 null 放行，各视图按集联动的 watch 也同步归零。
        currentEpisodeId.value = null
        await loadEpisode(first.id)
      } else {
        clearCurrentEpisode()
      }
      initialized.value = true
      return { success: true, project }
    } catch (e) {
      console.warn('加载项目失败:', e.message)
      clearCurrentEpisode()
      initialized.value = true
      return { success: false, error: e.message }
    }
  }

  const EP_SEL_KEY = STORAGE_KEYS.EPISODE_SELECTION
  function rememberEpisodeSelection(projectId, episodeId) {
    try {
      const map = JSON.parse(localStorage.getItem(EP_SEL_KEY) || '{}')
      map[projectId] = episodeId
      localStorage.setItem(EP_SEL_KEY, JSON.stringify(map))
    } catch {  }
  }
  function recallEpisodeSelection(projectId) {
    try {
      const map = JSON.parse(localStorage.getItem(EP_SEL_KEY) || '{}')
      return map[projectId] || null
    } catch { return null }
  }

  async function loadEpisodes(projectId) {
    if (!projectId) { episodes.value = []; return [] }
    try {
      episodes.value = await api.getEpisodes(projectId)
    } catch (e) {
      console.warn('加载剧集列表失败:', e.message)
      episodes.value = []
    }
    return episodes.value
  }

  async function loadAlerts({ includeResolved = false, silent = true } = {}) {
    const epId = currentEpisodeId.value
    if (!epId) { systemAlerts.value = []; systemAlertCount.value = 0; return [] }
    // 请求代际守卫（2026-11-18，审计 P0-2 同源）：晚到的旧集告警响应会挂到当前集的
    // 横幅与镜角标上（危害限于告警展示，同批修复）。
    try {
      const r = await api.getAlerts({ episodeId: epId, includeResolved })
      if (currentEpisodeId.value !== epId) return systemAlerts.value
      systemAlerts.value = Array.isArray(r?.alerts) ? r.alerts : []
      systemAlertCount.value = Number(r?.unresolved) || 0
      return systemAlerts.value
    } catch (e) {
      if (!silent) console.warn('加载系统告警失败:', e.message)
      return []
    }
  }
  function alertsForShot(shotId) {
    if (shotId == null || shotId === '') return []
    return systemAlerts.value.filter((a) => Number(a.shot_id) === Number(shotId))
  }
  // 分流口径（2026-11-01 C 端降噪）：告警在它发生的环节出现——
  //   挂在镜上的（出片质量问题）→ 短片页横幅与镜卡角标（alertsAttached）；
  //   无镜归属的（资产提取/场景/空间组等集级事项）→ 设定页提醒条（alertsUnattached）。
  // 出片页不再被数据卫生类信息打扰，设定页保有完整的处置入口（不丢功能）。
  // 按业务阶段分流：分镜衍生提醒即使没有 shot_id，也不再错分到资产页；
  // 已绑定镜头的分镜提醒也不再占出片页横幅。
  function alertsAttached() {
    return systemAlerts.value.filter((a) => a.shot_id != null && !STORYBOARD_ALERT_SOURCE_SET.has(a.source))
  }
  function alertsUnattached() {
    return systemAlerts.value.filter((a) => a.shot_id == null && !STORYBOARD_ALERT_SOURCE_SET.has(a.source))
  }
  function alertsStoryboard() {
    return systemAlerts.value.filter((a) => STORYBOARD_ALERT_SOURCE_SET.has(a.source))
  }
  async function resolveAlerts(payload) {
    try {
      const r = await api.resolveAlert(payload)
      if (payload?.id != null) {
        systemAlerts.value = systemAlerts.value.filter((a) => Number(a.id) !== Number(payload.id))
      } else if (payload?.shotId != null) {
        systemAlerts.value = systemAlerts.value.filter((a) => Number(a.shot_id) !== Number(payload.shotId))
      } else if (payload?.sceneId != null) {
        systemAlerts.value = systemAlerts.value.filter((a) => Number(a.scene_id) !== Number(payload.sceneId))
      }
      systemAlertCount.value = systemAlerts.value.length
      return { success: !!r?.success, resolved: Number(r?.resolved) || 0 }
    } catch (e) {
      return { success: false, error: e.message }
    }
  }

  async function switchEpisode(episodeId) {
    if (!episodeId) return { success: false, error: 'episodeId 必填' }
    if (episodeId === currentEpisodeId.value) {
      return loadEpisode(episodeId)
    }
    const prevId = currentEpisodeId.value
    clearGenerationState()
    const target = episodes.value.find((e) => e.id === episodeId)
    if (target) currentEpisode.value = target.episode_number || currentEpisode.value
    // loadEpisode 的代际守卫以 currentEpisodeId 为「当前集」基准，而它此前只在响应落地后
    // 才更新——任何跨集切换的响应都会被守卫当成「晚到响应」丢弃，切换 100% 静默失败，
    // 集号（上面已改）与数据错位。先落位目标集：守卫放行本次响应，也才真正拦得住
    // 更早一次切换的晚到响应（代际守卫的设计本意）。
    currentEpisodeId.value = episodeId
    const r = await loadEpisode(episodeId)
    if (!r?.success && currentEpisodeId.value === episodeId) {
      if (loadedEpisodeId.value === episodeId) {
        // 数据其实已整集落地（只差后续步骤失败）：保持目标集指针，避免「集号=旧集、数据=新集」错位。
      } else {
        // 数据未落地且期间用户未再切集：集指针与数据归属一起回滚，界面与数据都回到上一集。
        currentEpisodeId.value = prevId
        loadedEpisodeId.value = prevId
        const prev = prevId ? episodes.value.find((e) => e.id === prevId) : null
        if (prev) currentEpisode.value = prev.episode_number || currentEpisode.value
      }
    }
    return r
  }

  async function updateProjectAspectRatio(ratio) {
    if (!currentProjectId.value) return { success: false, error: '当前没有选中的项目' }
    if (!ratio) return { success: false, error: '比例不能为空' }
    const previous = aspectRatio.value
    aspectRatio.value = ratio
    try {
      await api.updateProject(currentProjectId.value, { aspect_ratio: ratio })
      return { success: true }
    } catch (e) {
      aspectRatio.value = previous
      return { success: false, error: e.message }
    }
  }

  async function addEpisode({ title } = {}) {
    if (!currentProjectId.value) {
      toastWarn('请先选择项目')
      return { success: false, error: '当前没有选中的项目' }
    }
    try {
      const ep = await api.createEpisode(currentProjectId.value, { title: title || '' })
      episodes.value = [...episodes.value, ep]
      await switchEpisode(ep.id)
      return { success: true, episode: ep }
    } catch (e) {
      toastError('新增剧集失败', { detail: String(e.message) })
      return { success: false, error: e.message }
    }
  }

  async function removeEpisode(episodeId) {
    if (episodes.value.length <= 1) {
      toastWarn('项目至少保留 1 集，无法删除')
      return { success: false, error: '至少保留 1 集' }
    }
    try {
      await api.deleteEpisode(episodeId)
      const wasCurrent = episodeId === currentEpisodeId.value
      episodes.value = episodes.value.filter((e) => e.id !== episodeId)
      if (wasCurrent) {
        const first = episodes.value[0]
        if (first) await switchEpisode(first.id)
        else clearCurrentEpisode()
      }
      return { success: true }
    } catch (e) {
      toastError('删除剧集失败', { detail: String(e.message) })
      return { success: false, error: e.message }
    }
  }

  async function initProject() {
    if (currentProjectId.value) {
      initialized.value = true
      return { success: true }
    }

    let projectId = getStoredProjectId()
    if (!projectId && window.location.pathname !== '/projects') {
      try {
        const projects = await api.getProjects()
        projectId = projects[0]?.id || null
      } catch (e) {
        console.warn('恢复项目列表失败:', e.message)
      }
    }

    if (projectId) return selectProject(projectId)
    initialized.value = true
    return { success: true }
  }

  let initPromise = null
  function ensureReady() {
    if (!initPromise) {
      initPromise = initProject().catch((e) => {
        console.warn('初始化项目失败:', e)
        initialized.value = true
      })
    }
    return initPromise
  }

  async function sendAiMessage() {
    if (!aiInput.value.trim() || aiLoading.value) return

    const userMsg = aiInput.value.trim()
    aiMessages.value.push({ role: 'user', content: userMsg })
    saveAiChatHistory()
    aiInput.value = ''

    const hasScript = !!scriptContent.value.trim()
    const mode = hasScript ? 'auto' : 'generate'

    aiLoading.value = true
    handleAiProgress('submitting', { message: hasScript ? '正在分析要求并处理剧本...' : '正在生成剧本...' })

    let routeInfo = null
    if (mode === 'generate') {
      try {
        routeInfo = await api.ipRoute({ prompt: userMsg, projectId: currentProjectId.value })
      } catch {  }
    }
    const routeCharIds =
      routeInfo?.confidence === 'high' && routeInfo.characters?.length
        ? routeInfo.characters.map((c) => c.id)
        : null

    try {
      if (currentEpisodeId.value) {
        const result = await api.generateScript({
          episodeId: currentEpisodeId.value,
          prompt: userMsg,
          context: scriptContent.value,
          mode,
          characterIds: routeCharIds,
        })
        if (result.script) {
          const changed = result.changed === true
          const actualMode = ['revise', 'rewrite', 'generate'].includes(result.mode) ? result.mode : 'generate'
          if (actualMode === 'revise') {
            if (changed) {
              const stripped = stripInstructionEcho(scriptContent.value, result.script)
              pendingRewrite.value = {
                selectedText: scriptContent.value,
                rewrittenText: stripped.text,
                instruction: userMsg,
                source: 'chat',
              }
              const echoNote = stripped.removed
                ? `（已自动过滤 ${stripped.removed} 行疑似指令回声文本，未计入改动）`
                : ''
              aiMessages.value.push({
                role: 'assistant',
                content: `已按你的要求完成修改${echoNote}，请在弹出的预览里核对改动（绿色为新增、红色为删除），未涉及的内容一字未动；点「接受」后生效，接受前的版本会自动存入历史。`,
              })
            } else {
              aiMessages.value.push({
                role: 'assistant',
                content: '这次没有产生修改。可以试试更具体的说法（如"把第2场的开头改成雨夜"），或选中正文段落后直接改写。',
              })
            }
          } else {
            if (hasScript && changed) {
              pushScriptVersion(`AI ${actualMode === 'rewrite' ? '整理' : '重写'}前：${userMsg.slice(0, 16)}${userMsg.length > 16 ? '…' : ''}`)
            }
            scriptContent.value = result.script
            if (result.outline) applyOutlineSnapshot(result.outline, { syncText: true })
            if (changed) {
              scriptConfirmed.value = false
              storyboardConfirmed.value = false
            }
            let assetNote = ''
            if (actualMode === 'generate' && routeInfo) {
              const names = (routeInfo.characters || []).map((c) => c.name)
              if (routeInfo.confidence === 'high' && names.length) {
                assetNote = ` 已定位资产角色：${names.join('、')}，形象与音色直接沿用资产库设定。`
              } else if (routeInfo.confidence === 'low' && names.length) {
                assetNote = ` 提示：主题疑似涉及「${names.join('、')}」，置信度不足未自动应用；如需沿用其设定，请在主题里写明角色名。`
              }
            }
            aiMessages.value.push({
              role: 'assistant',
              content:
                actualMode === 'rewrite'
                  ? '已按要求整本整理完成，未要求改动的内容保持原意。整理前的版本已存入版本历史，可随时回滚。'
                  : `剧本已生成，右侧已自动解析分场大纲。满意后点击右下角「确认剧本」选择画风。${assetNote}`,
            })
          }
          saveAiChatHistory()
          aiLoading.value = false
          aiStatus.value = 'done'
          return
        }
      }
      throw new Error('后端未返回剧本')
    } catch (e) {
      console.warn('AI 剧本处理失败:', e.message)
      aiMessages.value.push({
        role: 'assistant',
        content: `处理失败：${e.message}`,
      })
      saveAiChatHistory()
    }

    aiLoading.value = false
    aiStatus.value = ''
  }

  async function saveDraft() {
    if (!currentEpisodeId.value) {
      toastWarn('当前没有选中的集，无法保存')
      return { success: false, error: '当前没有选中的集' }
    }
    if (!assertEpisodeWritable('保存草稿')) return { success: false, error: '剧集正在切换或加载中' }
    try {
      const result = await api.updateScript(currentEpisodeId.value, {
        script_content: scriptContent.value,
        script_confirmed: scriptConfirmed.value ? 1 : 0,
      })
      if (result.outline) applyOutlineSnapshot(result.outline, { syncText: true })
      toastSuccess('草稿已保存')
      return { success: true }
    } catch (e) {
      toastError('保存草稿失败', { detail: String(e.message) })
      return { success: false, error: e.message }
    }
  }

  async function confirmScript() {
    if (!scriptContent.value.trim()) {
      toastWarn('请先编写或生成剧本内容')
      return { success: false, error: '剧本为空' }
    }
    if (!currentEpisodeId.value) return { success: false, error: '当前没有选中的集' }
    if (!assertEpisodeWritable('确认剧本')) return { success: false, error: '剧集正在切换或加载中' }
    try {
      const ep = await api.updateScript(currentEpisodeId.value, {
        script_content: scriptContent.value,
        script_confirmed: 1,
      })
      if (ep.outline) applyOutlineSnapshot(ep.outline, { syncText: true })
      else {
        scriptConfirmed.value = !!ep?.script_confirmed
        await loadScriptOutline({ syncText: true })
      }
      storyboardConfirmed.value = !!ep?.storyboard_confirmed
      return { success: true }
    } catch (e) {
      scriptConfirmed.value = false
      toastError('剧本确认失败', { detail: String(e?.message || e) })
      return { success: false, error: e.message, status: e.status, data: e.data }
    }
  }

  function pushScriptVersion(note, content = scriptContent.value) {
    const nextV = `V${scriptVersions.value.length + 1}`
    scriptVersions.value.unshift({
      v: nextV,
      time: new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }),
      note,
      content,
    })
    return nextV
  }

  async function rewriteScript({ instruction, selectedText }) {
    if (!instruction || !String(instruction).trim()) return { success: false, error: '请填写改写要求' }
    if (!selectedText || !String(selectedText).trim()) return { success: false, error: '请先选中要改写的段落' }
    if (aiLoading.value) return { success: false, error: 'AI 正在处理，请稍候' }

    aiLoading.value = true
    try {
      const result = await api.rewriteScript({
        instruction: String(instruction).trim(),
        selectedText: String(selectedText),
        context: scriptContent.value,
        episodeId: currentEpisodeId.value,
      })
      if (!result.rewrittenText) throw new Error('后端未返回改写结果')
      pendingRewrite.value = {
        selectedText: String(selectedText),
        rewrittenText: result.rewrittenText,
        instruction: String(instruction).trim(),
      }
      return { success: true, pendingRewrite: pendingRewrite.value }
    } catch (e) {
      return { success: false, error: e.message }
    } finally {
      aiLoading.value = false
    }
  }

  function acceptRewrite() {
    if (!pendingRewrite.value) return { success: false, error: '没有待接受的改写' }
    const { selectedText, rewrittenText, instruction, source } = pendingRewrite.value
    const next = scriptContent.value.replace(selectedText, rewrittenText)
    if (next === scriptContent.value) return { success: false, error: '正文中未找到选中段落，无法应用' }
    pushScriptVersion(`${source === 'chat' ? 'AI 修改' : 'AI 改写'}：${instruction.slice(0, 24)}${instruction.length > 24 ? '…' : ''}`)
    scriptContent.value = next
    scriptConfirmed.value = false
    storyboardConfirmed.value = false
    pendingRewrite.value = null
    return { success: true }
  }

  function rejectRewrite() {
    pendingRewrite.value = null
    return { success: true }
  }

  function saveAsVersion() {
    if (!pendingRewrite.value) return { success: false, error: '没有待保存的改写' }
    const { instruction, rewrittenText } = pendingRewrite.value
    pushScriptVersion(
      `AI 改写（另存）：${instruction.slice(0, 24)}${instruction.length > 24 ? '…' : ''}`,
      rewrittenText
    )
    pendingRewrite.value = null
    return { success: true }
  }

  function revertToVersion(v) {
    const ver = scriptVersions.value.find((x) => x.v === v)
    if (!ver) return { success: false, error: '版本不存在' }
    if (ver.content !== scriptContent.value) {
      scriptConfirmed.value = false
      storyboardConfirmed.value = false
    }
    scriptContent.value = ver.content
    return { success: true }
  }

  function lockScript() {
    if (!scriptContent.value.trim()) return { success: false, error: '请先编写或导入剧本内容' }
    pushScriptVersion('锁定快照')
    return { success: true }
  }

  const lastExtractInfo = ref(null)
  const lastProductionBreakdown = ref([])
  function extractFpKey() {
    return `${STORAGE_KEY_PREFIX.EXTRACT_FP}${currentEpisodeId.value || 'none'}`
  }
  function loadExtractInfo() {
    try {
      const raw = localStorage.getItem(extractFpKey())
      lastExtractInfo.value = raw ? JSON.parse(raw) : null
    } catch {
      lastExtractInfo.value = null
    }
  }
  function saveExtractInfo(script, styleLabel, productionBreakdown = []) {
    lastExtractInfo.value = { script, styleLabel }
    lastProductionBreakdown.value = Array.isArray(productionBreakdown) ? productionBreakdown : []
    try {
      localStorage.setItem(extractFpKey(), JSON.stringify(lastExtractInfo.value))
    } catch {  }
  }

  const lastStoryboardInfo = ref(null)
  function storyboardFpKey() {
    return `${STORAGE_KEY_PREFIX.STORYBOARD_FP}${currentEpisodeId.value || 'none'}`
  }
  function loadStoryboardInfo() {
    try {
      const raw = localStorage.getItem(storyboardFpKey())
      lastStoryboardInfo.value = raw ? JSON.parse(raw) : null
    } catch {
      lastStoryboardInfo.value = null
    }
  }
  function saveStoryboardInfo(script) {
    lastStoryboardInfo.value = { script }
    try {
      localStorage.setItem(storyboardFpKey(), JSON.stringify(lastStoryboardInfo.value))
    } catch {  }
  }
  const episodeScriptHash = ref('')
  const episodeAssetsFp = ref('')
  const episodeStoryboardFp = ref('')
  const assetsStale = computed(() => {
    if (episodeAssetsFp.value) return episodeAssetsFp.value !== episodeScriptHash.value
    return !!lastExtractInfo.value && lastExtractInfo.value.script !== (scriptContent.value || '')
  })
  const storyboardStale = computed(() => {
    if (storyboardSource.value === 'imported') return false
    if (episodeStoryboardFp.value) return episodeStoryboardFp.value !== episodeScriptHash.value
    return !!lastStoryboardInfo.value && lastStoryboardInfo.value.script !== (scriptContent.value || '')
  })

  // 提取资产：服务端一步「提取+落库」。decision 为风险拍板后的重试决策
  //（'accept'/'keep'），重试时服务端直接复用暂存的上次提取结果，不再调用模型。
  async function extractAssets(decision = '', opts = {}) {
    if (!scriptContent.value.trim()) {
      toastWarn('请先编写或确认剧本')
      return { success: false }
    }
    if (aiLoading.value) return { success: false }

    const fingerprint = scriptContent.value
    const styleLabel = currentStyle.value?.label || artStyle.value || ''
    // 决策重试（risk 拍板后重入）必须回到发起集：服务端暂存按集隔离，读当前集会把
    // 上一次提取结果用到另一集；目标集没有暂存时还会对另一集重新调模型计费。
    const episodeId = opts.episodeId ?? currentEpisodeId.value
    if (!episodeId) {
      toastWarn('当前没有选中的集')
      return { success: false }
    }
    if (!opts.episodeId && !assertEpisodeWritable('资产提取')) return { success: false, error: '剧集正在切换或加载中' }

    if (!decision) {
      const hasExisting = characters.value.length || assetScenes.value.length || props.value.length
      if (hasExisting) {
        const sameAsLast = lastExtractInfo.value &&
          lastExtractInfo.value.script === fingerprint &&
          lastExtractInfo.value.styleLabel === styleLabel
        const ok = await confirmDialog({
          title: sameAsLast ? '重复提取资产' : '重新提取资产',
          description: sameAsLast
            ? '剧本与画风均与上次提取时一致，本次会再次调用模型并消耗余额。'
            : '剧本或画风已变化，新提取会覆盖现有资产（含手动添加的内容）。',
          details: [
            { label: '角色', value: `${characters.value.length} 个` },
            { label: '场景', value: `${assetScenes.value.length} 个` },
            { label: '道具', value: `${props.value.length} 个` },
            { label: '计费', value: '重新调用模型，会消耗余额', tone: 'warn' },
          ],
          confirmText: '覆盖并重新提取',
          cancelText: '保留现有资产',
          tone: 'warn',
        })
        if (!ok) return { success: false, skipped: true }
      }
    }

    aiLoading.value = true
    handleAiProgress('submitting', { message: decision ? '正在按你的决策保存资产...' : '正在提取角色/场景/道具...' })

    try {
      const result = await api.generateAssets({ episodeId, style: styleLabel, decision })
      if (result?.risk) {
        // 三表合并风险报告：弹一次决策框，拍板后带 decision 重入（复用服务端暂存，不重复计费）。
        // 左按钮也是写库动作（'keep' 会补回新条目），必须区分「点左按钮」与「ESC/遮罩关闭」：
        // 后者绝不能当成 keep 落库，只放弃本次拍板、保留现状。
        const choice = await confirmDialog({
          title: '提取结果将覆盖现有资产',
          // 描述只说一个按钮文字看不出来的信息：接受新值保图保音色；标题已表意，不再复述"会覆盖"
          description: '「接受新值」＝更新下面的文字内容（图片、音色保留）；「全部保留我的」＝现有内容不动，只新增条目。按 Esc 或点空白处放弃本次拍板、不修改资产。',
          details: buildCombinedRiskDetails(result.risk),
          confirmText: '接受新值',
          cancelText: '全部保留我的',
          cancelValue: 'keep',
          dismissResult: 'cancel',
          tone: 'warn',
        })
        aiLoading.value = false
        aiStatus.value = ''
        if (choice !== true && choice !== 'keep') return { success: false, skipped: true }
        return extractAssets(choice === true ? 'accept' : 'keep', { episodeId })
      }
      if (!result?.assets) throw new Error('后端未返回资产')

      await loadEpisode(episodeId)
      await loadScriptOutline()
      saveExtractInfo(fingerprint, styleLabel, result.productionBreakdown)
      const staleAssets = Array.isArray(result.staleAssets) ? result.staleAssets : []
      if (staleAssets.length) {
        const preview = staleAssets.slice(0, 5).map((a) => a.name).join('、')
          + (staleAssets.length > 5 ? ` 等 ${staleAssets.length} 项` : '')
        toastWarn(`${staleAssets.length} 个资产的描述已更新，但图片还是旧的`, {
          detail: `${preview}\n旧图按之前的描述生成，可能和新描述对不上（出片会图文打架）。点「一键重新生成」按新描述重出这些图（会覆盖现有图）。`,
          action: { label: '一键重新生成', onClick: () => regenerateStaleAssets(staleAssets) },
          duration: 0,
        })
      }
      aiLoading.value = false
      aiStatus.value = 'done'
      return { success: true }
    } catch (e) {
      toastError('提取失败', { detail: String(e.message) })
      aiLoading.value = false
      aiStatus.value = ''
      return { success: false }
    }
  }

  async function extractStoryboard() {
    if (!scriptContent.value.trim()) {
      toastWarn('请先编写或确认剧本')
      return { success: false }
    }
    // 前置校验：角色/场景为空即拦住（故事必有人有场，无合法缺失态；后端 assertAssetsExist 为权威防线）。
    // 道具缺失是合法态（纯对话戏可以真的没有道具），降级为确认框：用户拍板「确实没有」后带
    // allowMissingProps 放行，镜头不带道具锚；「有道具但没提取」则引导先去设定页补齐，避免关键道具被 AI 自由发挥。
    // 注意用 assetScenes（已建场景资产），不是 scenes（从剧本解析的场次结构）
    const missingAssets = []
    if (!characters.value.length) missingAssets.push('角色')
    if (!assetScenes.value.length) missingAssets.push('场景')
    if (missingAssets.length) {
      toastWarn(`本集缺少${missingAssets.join('、')}资产`, {
        detail: '请先在「设定」页提取/补齐资产，再生成分镜。分镜的资产锚（角色/场景）依赖已建资产，缺了会导致镜头没有参考图、出片环境与画风漂移。',
      })
      return { success: false }
    }
    if (!props.value.length) {
      const ok = await confirmDialog({
        title: '本集没有道具资产',
        description: '若剧本确实没有关键道具，可直接生成分镜（镜头将不带道具锚）。若剧本里有道具但还没提取，建议先去「设定」页补齐，否则出片时关键道具会被 AI 自由发挥。',
        confirmText: '确实没有，继续生成',
        cancelText: '先去补道具',
        tone: 'warn',
      })
      if (!ok) return { success: false }
    }
    if (aiLoading.value) return { success: false }
    if (!assertEpisodeWritable('分镜提取')) return { success: false, error: '剧集正在切换或加载中' }

    aiLoading.value = true
    handleAiProgress('submitting', { message: '正在生成分镜脚本...' })
    let sbOk = false
    let draftRecovered = false
    let draftLocalShown = false
    let sbCompletionMessage = '分镜已保存'
    const requestRun = { episodeId: currentEpisodeId.value, runId: crypto.randomUUID(),
      controller: new AbortController(), interrupted: false }
    sbRequestRun = requestRun
    startSbProgressPolling(requestRun.episodeId)

    try {
      if (currentEpisodeId.value) {
        const result = await api.generateStoryboard({
          episodeId: requestRun.episodeId,
          runId: requestRun.runId,
          // 道具为空且用户已在上面确认过「确实没有」→ 放行后端道具守卫（角色/场景守卫不受此参数影响）
          allowMissingProps: !props.value.length,
        }, { signal: requestRun.controller.signal })
        if (result.storyboard?.scenes) {
          // 服务端生成后已直接落库（saved=true）；未落库时前端兜底保存。
          // 无论落库是否成功，手里已有完整 scenes 都必须当场展示——绝不让页面停在空白让用户手动刷新。
          let savedToServer = result.saved === true
          let saveWarning = ''
          if (!result.saved) {
            try {
              await api.saveStoryboard(requestRun.episodeId, {
                storyboardScenes: result.storyboard.scenes,
                storyboard_confirmed: false,
                storyboard_source: 'generated',
              })
              savedToServer = true
            } catch (saveErr) {
              saveWarning = `自动保存未成功（${saveErr?.message || '未知原因'}）`
            }
          }
          if (currentEpisodeId.value !== requestRun.episodeId) {
            // 用户已切走：不回填、不刷新当前页（否则会把别的集拉回来），只告知结果归属。
            aiLoading.value = false
            aiStatus.value = 'done'
            if (savedToServer) toastSuccess('分镜已保存到发起提取的那一集', { detail: '你已切换到其他剧集，当前页面未刷新' })
            else toastWarn('分镜已生成，但未自动保存', { detail: '你已切换到其他剧集；后端已留存完整备份文件（tasksDir/storyboard-unsaved-*），当前页面未刷新' })
            return { success: savedToServer, savedToOriginEpisode: savedToServer, displayed: false }
          }
          storyboardConfirmed.value = false
          if (savedToServer) {
            const reloadResult = await loadEpisode(requestRun.episodeId)
            if (reloadResult?.success) {
              saveStoryboardInfo(scriptContent.value)
            } else {
              storyboardScenes.value = mapStoryboardScenes(result.storyboard.scenes)
              storyboardRev.value += 1
              loadedEpisodeId.value = requestRun.episodeId
              saveWarning = saveWarning || `页面重新拉取失败（${reloadResult?.error || '网络异常'}），已直接展示本次生成结果`
            }
          } else {
            // 两侧都未存进库时不能调 loadEpisode（会把空库/旧分镜盖回刚生成的结果），直接本地渲染完整结果。
            storyboardScenes.value = mapStoryboardScenes(result.storyboard.scenes)
            storyboardRev.value += 1
            loadedEpisodeId.value = requestRun.episodeId
            draftLocalShown = true
          }
          const readiness = storyboardGenerationReadiness(result.readiness, storyboardScenes.value)
          if (draftLocalShown || saveWarning) {
            sbCompletionMessage = draftLocalShown ? '分镜已生成并展示（未自动保存）' : '分镜已生成并展示'
            toastWarn(draftLocalShown ? '分镜已生成并展示在页面（未自动保存）' : '分镜已生成并展示在页面', {
              detail: `${saveWarning ? saveWarning + '\n' : ''}请直接在页面核对修改，满意后点「确认分镜」即可保存并确认，无需刷新页面。`,
            })
          } else {
            sbCompletionMessage = readiness.ready ? '分镜已保存，当前检查已通过' : '分镜已保存，内容待核对'
            if (readiness.ready) toastSuccess('分镜提取完成，已加载最新分镜方案', { detail: readiness.detail })
            else toastWarn('分镜已保存，仍有待处理项', { detail: readiness.detail })
          }
          const unmatched = result.unmatched || []
          if (unmatched.length) {
            const lines = unmatched.slice(0, 5).map((u) => {
              const parts = []
              if (u.characters?.length) parts.push(`角色 ${u.characters.join('、')}`)
              if (u.scenes?.length) parts.push(`场景 ${u.scenes.join('、')}`)
              if (u.props?.length) parts.push(`道具 ${u.props.join('、')}`)
              return `第${u.shotNumber}镜：${parts.join('，')}`
            })
            const more = unmatched.length > 5 ? `\n…等共 ${unmatched.length} 个镜头` : ''
            console.warn('[extractStoryboard] 未识别资产引用：', unmatched)
            toastWarn(`有 ${unmatched.length} 个镜头引用了不存在的资产（已自动忽略）`, {
              detail: `${lines.join('\n')}${more}\n建议在设定页补齐对应资产后重新生成分镜。`,
            })
          }
          aiLoading.value = false
          aiStatus.value = 'done'
          sbOk = true
          return { success: true, unsaved: draftLocalShown, readiness: result.readiness ?? readiness }
        }
      }
      throw new Error('后端未返回分镜')
    } catch (e) {
      if (requestRun.interrupted) {
        aiLoading.value = false
        aiStatus.value = ''
        toastError('分镜生成已中断', { detail: '后端服务已重启，原提取请求已结束。请重新提取分镜。' })
        return { success: false, interrupted: true }
      }
      const draftScenes = e?.data?.storyboard?.scenes
      if (e?.status === 422 && Array.isArray(draftScenes) && draftScenes.length && requestRun.episodeId) {
        let draftSaved = false
        try {
          // 生成终验失败时服务端会带回完整 storyboard；未确认草稿允许落库，
          // 但确认分镜仍走原门禁，不能把「可编辑」变成「可带病出片」。
          // 草稿同样落发起集，不落当前集（生成期间用户可能已切走）。
          // 2026-12-27：服务端 422 分支已自动落草稿（saved=true），此时不再重复保存；
          // 旧服务端/自动落库失败时才走本兜底保存。
          if (e.data.saved !== true) {
            await api.saveStoryboard(requestRun.episodeId, {
              storyboardScenes: draftScenes,
              storyboard_confirmed: false,
              storyboard_source: 'generated',
            })
          }
          draftSaved = true
          const errorBrief = (Array.isArray(e.data?.errors) ? e.data.errors : [])
            .slice(0, 3)
            .map((item) => `· ${String(item?.message || item?.code || item).slice(0, 120)}`)
            .join('\n')
          if (currentEpisodeId.value !== requestRun.episodeId) {
            toastWarn('分镜草稿已保存到发起提取的那一集', {
              detail: `${e.message}${errorBrief ? `\n${errorBrief}` : ''}\n你已切换到其他剧集，当前页面未刷新`,
            })
            aiLoading.value = false
            aiStatus.value = ''
            return { success: false, draftSaved: true, error: e.message }
          }
          storyboardConfirmed.value = false
          const reloadResult = await loadEpisode(requestRun.episodeId)
          if (reloadResult?.success) {
            saveStoryboardInfo(scriptContent.value)
          } else {
            storyboardScenes.value = mapStoryboardScenes(draftScenes)
            storyboardRev.value += 1
            loadedEpisodeId.value = requestRun.episodeId
          }
          draftRecovered = true
          toastWarn('分镜未通过质检，草稿已保存', {
            detail: `${e.message}${errorBrief ? `\n${errorBrief}` : ''}\n可直接在分镜页修改，修复后再确认。`,
          })
        } catch (recoveryError) {
          // 草稿保存/刷新失败也不丢手里已有的草稿：先在当前页展示出来供核对/编辑，无需手动刷新。
          if (currentEpisodeId.value === requestRun.episodeId && draftScenes.length) {
            storyboardConfirmed.value = false
            storyboardScenes.value = mapStoryboardScenes(draftScenes)
            storyboardRev.value += 1
            loadedEpisodeId.value = requestRun.episodeId
            draftLocalShown = true
            sbCompletionMessage = '分镜草稿已展示（未自动保存）'
            toastWarn('已展示生成的分镜草稿（自动保存未成功）', {
              detail: `${e.message}\n${recoveryError.message}\n已直接在页面展示，无需刷新；修改后点「确认分镜」可保存。`,
            })
          } else {
            toastError(draftSaved ? '分镜草稿已保存，但页面加载失败' : '分镜草稿保存失败', {
              detail: `${e.message}\n${recoveryError.message}`,
            })
          }
        }
        aiLoading.value = false
        aiStatus.value = ''
        return { success: false, draftSaved, error: e.message }
      }
      // 500 中途失败（2026-12-27）：后端保留检查点，且本集原无分镜时会把已完成场落草稿。
      // 已有分镜时不会覆盖已有成果、也不会写草稿（partialScenes=0），但已完成场的断点仍可续跑（resumable）。
      // 按服务端真实落库/可续跑标记告知用户，避免"提取失败=什么都没有"或误称已存草稿。
      if (e?.status === 500 && e?.data && (e.data.partial || e.data.partialScenes || e.data.resumable)) {
        const partialCount = Number(e.data.partialScenes) || 0
        const completedCount = Math.max(Number(e.data.completedScenes) || 0, partialCount)
        const resumable = e.data.resumable === true || completedCount > 0 || partialCount > 0
        if (partialCount > 0 && currentEpisodeId.value === requestRun.episodeId) {
          try { await loadEpisode(requestRun.episodeId) } catch { /* 刷新失败不掩盖原错误 */ }
        }
        aiLoading.value = false
        aiStatus.value = ''
        toastWarn('分镜生成中途结束，部分成果已保留', {
          detail: `${partialCount
            ? `已完成的 ${partialCount} 场已保存为未确认草稿；`
            : (completedCount ? `已完成的 ${completedCount} 场进度已保留（未写入草稿）；` : '')}${resumable ? '已完成场次的断点已保留，点击「重新提取分镜」会从断点继续剩余场次。' : ''}${e.message ? `\n${e.message}` : ''}`,
        })
        return { success: false, partial: partialCount > 0, resumable, partialScenes: partialCount, completedScenes: completedCount, error: e.message }
      }
      toastError('提取失败', { detail: String(e.message) })
    } finally {
      if (sbRequestRun === requestRun) sbRequestRun = null
      stopSbProgressPolling()
      settleSbProgress(draftLocalShown || sbOk ? sbCompletionMessage : draftRecovered ? '分镜草稿已保存，待修复' : '生成流程已结束')
      clearSbProgressAfter()
      // 生成后刷新本集分镜提醒：新版替换旧版的结果需要在分镜页即时可见。
      loadAlerts()
    }

    aiLoading.value = false
    aiStatus.value = ''
    return { success: false }
  }

  let sbPollGeneration = 0
  let sbTickInFlight = false
  let sbClearToken = 0

  function stopSbProgressPolling() {
    if (sbProgressTimer) { clearInterval(sbProgressTimer); sbProgressTimer = null }
    sbPollGeneration++
  }

  function startSbProgressPolling(episodeId = currentEpisodeId.value) {
    if (!episodeId) return
    stopSbProgressPolling()
    sbClearToken++
    sbProgress.value = null
    const myGeneration = sbPollGeneration
    const tick = async () => {
      if (sbTickInFlight) return
      sbTickInFlight = true
      try {
        const p = await api.getStoryboardProgress(episodeId)
        if (myGeneration !== sbPollGeneration) return
        const ownedRequest = sbRequestRun?.episodeId === episodeId ? sbRequestRun : null
        // 首次轮询可能早于 POST 登记新运行；旧快照不能结束或取消新请求。
        if (ownedRequest && p?.runId !== ownedRequest.runId) return
        if (p?.active) {
          sbProgress.value = p
          if (p.message) aiProgressMessage.value = p.message
        } else if (p && !p.active) {
          sbProgress.value = p
          if (p.interrupted && ownedRequest) {
            ownedRequest.interrupted = true
            ownedRequest.controller.abort()
          }
          stopSbProgressPolling()
        }
      } catch {  }
      finally { sbTickInFlight = false }
    }
    tick()
    sbProgressTimer = setInterval(tick, BATCH_GEN.STORYBOARD_PROGRESS_POLL_MS)
  }

  function settleSbProgress(message) {
    if (!sbProgress.value?.active) return
    sbProgress.value = {
      ...sbProgress.value,
      active: false,
      phase: 'done',
      phaseLabel: '已结束',
      message: message || '生成流程已结束',
      percent: 100,
    }
  }

  function clearSbProgressAfter(ms = BATCH_GEN.PROGRESS_CLEAR_AFTER_MS) {
    const myToken = ++sbClearToken
    setTimeout(() => {
      if (myToken !== sbClearToken) return
      sbProgress.value = null
      aiProgressMessage.value = ''
    }, ms)
  }

  async function confirmStoryboard() {
    if (!storyboardScenes.value.length || !totalShots.value) {
      toastWarn('请先生成分镜脚本')
      return { success: false }
    }
    if (!currentEpisodeId.value) return { success: false, error: '当前没有选中的集' }
    if (!assertEpisodeWritable('确认分镜')) return { success: false, error: '剧集正在切换或加载中' }
    try {
      const res = await api.saveStoryboard(currentEpisodeId.value, {
        storyboardScenes: toStoryboardPayload(storyboardScenes.value),
        storyboard_confirmed: true,
      })
      // 双保险：后端正常情况下校验不过会抛 422，但若返回 200 且 storyboard_confirmed=false 也不能误标已确认
      if (res && res.storyboard_confirmed === false) {
        storyboardConfirmed.value = false
        const errs = res.validation?.errors || []
        return { success: false, error: errs.map((x) => x.message || x).join('；') || '分镜校验未通过', data: { errors: errs, warnings: res.validation?.warnings || [] } }
      }
      storyboardConfirmed.value = true
      saveStoryboardInfo(scriptContent.value)
      return { success: true }
    } catch (e) {
      toastError('确认分镜失败', { detail: String(e.message) })
      return { success: false, error: e.message, data: e.data || null }
    }
  }

  async function clearStoryboard() {
    if (!currentEpisodeId.value) return { success: false, error: '当前没有选中的集' }
    if (!assertEpisodeWritable('清空分镜')) return { success: false, error: '剧集正在切换或加载中' }
    try {
      await api.clearStoryboard(currentEpisodeId.value)
      storyboardScenes.value = []
      storyboardConfirmed.value = false
      episodeStoryboardFp.value = ''
      storyboardSource.value = 'generated'
      lastStoryboardInfo.value = null
      try {
        localStorage.removeItem(storyboardFpKey())
      } catch {  }
      try {
        sessionStorage.removeItem(STORAGE_KEY_PREFIX.FIX_REMAINING + currentEpisodeId.value)
      } catch {  }
      await loadEpisode(currentEpisodeId.value)
      await loadAlerts()
      return { success: true }
    } catch (e) {
      console.error('清空分镜失败', e)
      return { success: false, error: e.message }
    }
  }

  function findShot(shotId) {
    for (const scene of storyboardScenes.value) {
      const shot = scene.shots.find((s) => s.id === shotId || String(s.id) === String(shotId))
      if (shot) return { shot, scene }
    }
    return null
  }

  function buildAssetBrief(shot) {
    const parts = []
    const lockParts = []
    const push = (names, list, label) => {
      for (const name of (Array.isArray(names) ? names : [])) {
        const item = list.value.find(x => x.name === name)
        if (item?.description) parts.push(`${label}【${name}】：${item.description}`)
      }
    }
    push(shot.characters, characters, '角色')
    push(shot.sceneAssets, assetScenes, '场景')
    push(shot.propAssets, props, '道具')

    for (const name of (shot.characters || [])) {
      const c = characters.value.find(x => x.name === name)
      if (c?.description) {
        lockParts.push(`@${name} exactly as shown, ${c.description}`)
      }
    }
    if (shot.sceneAssets?.length) {
      lockParts.push(`The scene environment remains completely unchanged in structure, color, and arrangement — no element shifts or disappears`)
    }
    for (const name of (shot.propAssets || [])) {
      lockParts.push(`The prop【${name}】保持其外观和材质不变`)
    }

    if (!parts.length && !lockParts.length) return ''
    let result = ''
    if (parts.length) result += `。画面要素必须严格遵循以下设定：【${parts.join('、')}】`
    if (lockParts.length) result += `。【视觉锁定】${lockParts.join('、')}`
    return result
  }


  function buildStyleGuard() {
    const name = currentStyle.value?.label || artStyle.value || ''
    return name
      ? `。【画风统一约束】整幅画面风格统一为「${name}」画风，线条、上色、光影、质感与上述画面描述完全一致，禁止偏离画风。`
      : ''
  }

  function stylePromptText() {
    return getStylePrompt()
  }

  async function generateShotImage(shotId, imageType = 'frame', provider) {
    const idList = imageType === 'blocking'
      ? generatingBlockingIds
      : imageType === 'keyframe'
        ? generatingKeyframeIds
        : generatingStoryboardIds
    if (idList.value.includes(shotId)) return 

    const found = findShot(shotId)
    if (!found) {
      toastError('未找到镜头', { detail: String(shotId) })
      return
    }
    const targetShot = found.shot

    idList.value.push(shotId)

    try {
      if (imageType === 'blocking') {
        idList.value = idList.value.filter(x => x !== shotId)
        return await generateBlocking(targetShot.id)
      }

      if (imageType === 'keyframe' && !(targetShot.finalFrame || '').trim()) {
        idList.value = idList.value.filter(x => x !== shotId)
        toastWarn('无法生成尾帧锚：缺少「本镜最终画面」描述', {
          detail: '请先补全提示词，或手动填写本镜最终画面。',
        })
        return { success: false }
      }

      const basePrompt = `${targetShot.description}${buildAssetBrief(targetShot)}`
      const imagePrompt = `${stylePromptText()}，${basePrompt}${buildStyleGuard()}`
      console.log('[generateShotImage] prompt length:', imagePrompt.length, 'shotId:', shotId, 'imageType:', imageType)
      const params = { shotId: targetShot.id, prompt: imagePrompt, imageType, provider }
      if (imageType === 'frame' || imageType === 'keyframe') {
        const promptText = targetShot.description || ''
        const mentionedNames = new Set([
          ...(targetShot.characters || []),
          ...(promptText.match(/@([^，。、；：！？\s]+)/g) || []).map(s => s.slice(1)),
        ])
        const shotChars = Array.from(mentionedNames)
          .map(n => characters.value.find(c => c.name === n))
          .filter(c => c && c.imageUrl)
        const shotScenes = (targetShot.sceneAssets || []).map(n => assetScenes.value.find(s => s.name === n)).filter(s => s && s.imageUrl)
        const shotProps = (targetShot.propAssets || []).map(n => props.value.find(p => p.name === n)).filter(p => p && p.imageUrl)
        params.charImages = shotChars.map(c => c.imageUrl)
        params.sceneImage = shotScenes[0]?.imageUrl || ''
        params.propImages = shotProps.map(p => p.imageUrl)
        if (!params.charImages.length && !params.sceneImage && !params.propImages.length) {
          toastWarn('关联资产都没有图片，分镜图将用默认参考图', {
            detail: '可能与内容不相干。建议先在资产库给关联的角色 / 场景 / 道具生成图片。',
          })
        }
      }
      const result = await api.generateImage(params)
      console.log('[generateShotImage] result:', result)
      if (result.warnings?.length) {
        const w = result.warnings
        toastWarn(w.length > 1 ? `生成完成，有 ${w.length} 项提示` : '生成完成，有 1 项提示', {
          detail: w.join('\n'),
        })
      }
      if (result.success && result.url) {
        if (imageType === 'keyframe') {
          targetShot.keyframeUrl = result.url
        } else {
          const urlField = `${imageType}Url`
          targetShot[urlField] = result.url
          targetShot.frameUrl2 = result.urls?.[1] || ''
          targetShot.frameDualKeyframe = !!result.dualKeyframe
          targetShot.hasFrame = true
        }
        // 服务端注入管线的出图依据快照：单帧出图不重拉列表，本地同步给锚徽标/依据面板
        if (result.anchorSnapshot !== undefined) {
          targetShot.anchorSnapshot = result.anchorSnapshot || null
          targetShot.anchorStale = false
        }
        console.log('[generateShotImage] persisted url:', result.url)
        idList.value = idList.value.filter(x => x !== shotId)
        return { success: true, url: result.url }
      }
      throw new Error(result.error || '生成失败')
    } catch (e) {
      console.error('[generateShotImage] error:', e)
      toastError('生成失败', { detail: String(e.message) })
    }

    idList.value = idList.value.filter(x => x !== shotId)
    return { success: false }
  }

  // 打斗工作流（V3 通道）已整体下线：打斗镜头由 V4 全能链路自动加载打斗 LoRA，
  // 原 generateShotVideoCombat 及其处理器随 combatVideo.js 一并移除。

  // 出片契约问题的统一修复入口：复用带版本快照、英文同步和复检的单镜重生成，
  // 不按剧本/错误文本写特例；修复失败则不重试出片，保留后端返回的真实原因。
  async function repairVideoContractIssues(issues) {
    if (!assertEpisodeWritable('自动修复')) return { success: false, error: '剧集正在切换或加载中' }
    const epId = currentEpisodeId.value
    const byShot = new Map()
    for (const issue of Array.isArray(issues) ? issues : []) {
      const id = Number(issue?.shotId)
      if (!Number.isInteger(id) || id <= 0) continue
      if (!byShot.has(id)) byShot.set(id, [])
      byShot.get(id).push(issue)
    }
    if (!epId || !byShot.size) return { success: false, error: '没有可自动修复的镜头问题' }
    toastInfo(`发现 ${byShot.size} 个镜头需要自动修复，正在处理…`)
    try {
      for (const [id, items] of byShot) {
        const detail = items.map((item) => item.message || item.code).filter(Boolean).join('；')
        const instruction = `请仅修复以下分镜契约问题，保持剧情、台词、时长、机位、段归属和调度关系不变：${detail}`
        const result = await api.regenerateShot(epId, id, { instruction })
        if (!result?.shot) throw new Error(result?.error || '自动修复未返回有效镜头')
      }
      await refreshStoryboardShots()
      return { success: true }
    } catch (e) {
      return { success: false, error: String(e?.message || e) }
    }
  }

  async function generateShotVideoV4(shotId, overrides = {}) {
    if (!shotId) return { success: false, error: 'shotId 必填' }
    if (!assertEpisodeWritable('出片')) return { success: false, error: '剧集正在切换或加载中' }
    if (generatingVideoIds.value.includes(shotId)) return { success: false, error: '该镜正在出片' }

    const found = findShot(shotId)
    if (!found) { toastError('未找到镜头', { detail: String(shotId) }); return { success: false } }
    const targetShot = found.shot

    // 段是真实生成单元：多镜段的确认时长/台词必须按段聚合，不能用所点首镜误导用户。
    const segmentShots = targetShot.segmentId != null
      ? (found.scene.shots || []).filter((s) => s.segmentId === targetShot.segmentId)
      : [targetShot]
    const segmentRow = targetShot.segmentId != null
      ? (found.scene.segments || []).find((g) => g.id === targetShot.segmentId)
      : null
    const unitShots = segmentShots.length ? segmentShots : [targetShot]
    const isSegmentUnit = unitShots.length > 1

    const hasDialogueText = (shot) => {
      const dlg = shot?.dialogue
      if (Array.isArray(dlg)) return dlg.some((d) => String(d?.text || '').trim())
      const text = String(dlg || '').trim()
      return !!text && text !== 'null' && text !== '[]'
    }
    const hasDlg = unitShots.some(hasDialogueText)

    const duration = clampShotDuration(
      overrides.duration ?? unitShots.reduce((sum, s) => sum + (Number(s.duration) || 0), 0),
      5
    )
    const eng = getVideoEngine(overrides.engine ?? videoModel.value)

    if (!overrides.skipConfirm) {
      const details = [
        { label: '本镜', value: String(targetShot.shotNumber || targetShot.displayId || targetShot.id) },
      ]
      if (isSegmentUnit) {
        details.push({
          label: '生成单元',
          value: `段 ${segmentRow?.segmentNumber ?? '—'} · ${unitShots.length} 镜 · ${duration}s`,
        })
      } else {
        details.push({ label: '时长', value: `${duration}s` })
      }
      details.push({ label: '引擎', value: eng.label })
      // 文稿行（设计定稿 v2 §2.2）：展示当次出片说明的生产管线；选智能增强时追加中性计费/耗时提示
      const pipe = getPromptPipeline(overrides.pipeline ?? pipeline.value)
      details.push({ label: '文稿', value: pipe.label })
      if (pipe.value === 'ctxir') {
        details.push({
          label: '管线',
          value: '实验管线：AI 读懂整段剧本、参考图与音色后重写出片说明（英文结构稿）；AI 理解按 token 用量计费，耗时约 1~5 分钟',
          tone: 'warn',
        })
      }
      if (pipe.value === 'sixseg') {
        details.push({
          label: '管线',
          value: '自写六段：按 H3 官方规范一次整稿生成英文说明（带参考图），按文本模型 token 计费，每段约 40 秒',
        })
      }
      const risks = []
      if (!hasDlg) {
        details.push({ label: '台词', value: '空 —— 成片不会有角色语音', tone: 'warn' })
        risks.push('本镜没有台词，成片不会有角色语音')
      }
      details.push({
        label: '计费',
        value: eng.coinLow != null ? `约 ${eng.coinLow}~${eng.coinHigh} 币/条` : '按 RunningHub 计费',
        tone: 'warn',
      })

      const ok = await confirmDialog({
        title: risks.length ? `出片确认 · 有 ${risks.length} 项需要注意` : '出片确认',
        description: risks.length
          ? `${risks.join('；')}。确认无误就继续，否则先回去补齐再出。`
          : '按当前镜头参数生成一段成片。',
        details,
        confirmText: '开始生成',
        cancelText: '先去补齐',
        tone: risks.length ? 'warn' : 'normal',
      })
      if (!ok) return { success: false, cancelled: true }
    }

    const submitV4 = async () => {
      // 批量提交被用户中止（2026-12-28）：建单前退出，不创建队列任务；generatingVideoIds 同步清理。
      if (overrides.shouldAbort?.()) {
        generatingVideoIds.value = generatingVideoIds.value.filter((x) => x !== shotId)
        return { success: false, cancelled: true }
      }
      const result = await api.generateVideoV4({
        shotId: targetShot.id,
        engine: eng.value,
        // 提交前 fail-safe 解析（设计定稿 v2 F8）：ready 未落定 / 未知 / 已停用 → builtin + warn，
        // 决不在管线不可用时把 ctxir 请求发出去（后端白名单是第二道保险）。
        pipeline: resolvePipelineForSubmit(overrides.pipeline ?? pipeline.value),
        aspectRatio: overrides.aspectRatio ?? aspectRatio.value,
        megapixels: overrides.megapixels,
        duration,
        seed: overrides.seed,
        forceRetry: overrides.forceRetry,
        confirmUnverified: overrides.confirmUnverified === true,
      })
      console.log('[generateShotVideoV4] submitted:', result)
      if (result?.success && result?.jobId) {
        startVideoJobPolling()
        return { success: true, jobId: result.jobId }
      }
      throw new Error(result?.error || '提交出片任务失败')
    }

    generatingVideoIds.value.push(shotId)
    let unverifiedAutoRetried = false
    const runSubmit = async () => {
    try {
      return await submitV4()
    } catch (e) {
      if (e?.data?.contractIssues?.length) {
        const label = `镜 ${targetShot.shotNumber || targetShot.displayId || shotId}`
        // 批量提交已中止：不再发起 LLM 自动改稿（已发出的改稿请求无法中断，返回后由 submitV4 守卫拦住建单）。
        if (overrides.shouldAbort?.()) {
          generatingVideoIds.value = generatingVideoIds.value.filter((x) => x !== shotId)
          return { success: false, cancelled: true }
        }
        const repaired = await repairVideoContractIssues(e.data.contractIssues)
        if (repaired.success) {
          try {
            return await submitV4()
          } catch (e2) {
            generatingVideoIds.value = generatingVideoIds.value.filter((x) => x !== shotId)
            console.error('[generateShotVideoV4] retry after contract repair failed:', e2)
            if (!overrides.skipConfirm) toastError(`${label} 自动修复后仍无法出片`, { detail: String(e2?.message || e2) })
            return { success: false, error: String(e2?.message || e2) }
          }
        }
        generatingVideoIds.value = generatingVideoIds.value.filter((x) => x !== shotId)
        if (overrides.shouldAbort?.()) return { success: false, cancelled: true }
        if (!overrides.skipConfirm) toastError(`${label} 自动修复失败`, { detail: repaired.error })
        return { success: false, error: repaired.error }
      }
      // 复核与出片门解耦（2026-12-27）：仅 clear-conflict 硬拦（上一段 contractIssues 分支照旧）；
      // uncertain/stale/未核对 走到这里为「需二次确认」，确认后带 confirmUnverified 重提。
      if (e?.data?.needSemanticConfirm) {
        // 短片页「出片零弹窗」模式（skipConfirm）：不弹确认框，自动带 confirmUnverified 重提一次。
        if (overrides.skipConfirm) {
          if (!unverifiedAutoRetried) {
            unverifiedAutoRetried = true
            overrides.confirmUnverified = true
            return runSubmit()
          }
          generatingVideoIds.value = generatingVideoIds.value.filter((x) => x !== shotId)
          return { success: false, error: String(e.message || e) }
        }
        const label = `镜 ${targetShot.shotNumber || targetShot.displayId || shotId}`
        const warnings = Array.isArray(e.data.semanticWarnings) ? e.data.semanticWarnings : []
        const ok = await confirmDialog({
          title: `${label}：有 ${warnings.length || 1} 处内容未核对/复核不确定`,
          description: `${String(e.message || '')}\n未发现明确冲突；确认后继续出片，已定位的明确冲突仍会被拦截。`,
          details: warnings.slice(0, 8).map((w) => ({
            label: `镜 ${w.shotNumber || ''}`,
            value: String(w.message || w.status || '').slice(0, 120),
            tone: 'warn',
          })),
          confirmText: '仍然继续出片',
          cancelText: '先回去核对',
          tone: 'warn',
        })
        if (ok) {
          try {
            overrides.confirmUnverified = true
            return await submitV4()
          } catch (e2) {
            generatingVideoIds.value = generatingVideoIds.value.filter((x) => x !== shotId)
            console.error('[generateShotVideoV4] confirm unverified retry failed:', e2)
            toastError(`${label} 确认后仍无法出片`, { detail: String(e2?.message || e2) })
            return { success: false, error: String(e2?.message || e2) }
          }
        }
        generatingVideoIds.value = generatingVideoIds.value.filter((x) => x !== shotId)
        return { success: false, cancelled: true }
      }
      // N3（2026-10-10）强制重出入口：返工超限的 409 此前文案指引用户"传 forceRetry: true"——
      // C 端 UI 无处可传。现在接住 retryGate 标记弹「强制重出」确认，确认后带 forceRetry 重提。
      if (e?.retryGate) {
        // 零弹窗模式不自动 forceRetry（防烧钱门）：返回 retryGate 标记交由页面轻提示说明。
        if (overrides.skipConfirm) {
          generatingVideoIds.value = generatingVideoIds.value.filter((x) => x !== shotId)
          return { success: false, retryGate: true, error: String(e.message || e) }
        }
        const label = `镜 ${targetShot.shotNumber || targetShot.displayId || shotId}`
        const ok = await confirmDialog({
          title: `${label}：强制重出？`,
          description: String(e.message),
          confirmText: '强制重出',
          cancelText: '先不出了',
          tone: 'warn',
        })
        if (ok) {
          try {
            overrides.forceRetry = true
            return await submitV4()
          } catch (e2) {
            generatingVideoIds.value = generatingVideoIds.value.filter((x) => x !== shotId)
            console.error('[generateShotVideoV4] force retry failed:', e2)
            toastError(`${label} 强制重出提交失败`, { detail: String(e2?.message || e2) })
            return { success: false }
          }
        }
        generatingVideoIds.value = generatingVideoIds.value.filter((x) => x !== shotId)
        return { success: false, cancelled: true }
      }
      generatingVideoIds.value = generatingVideoIds.value.filter((x) => x !== shotId)
      console.error('[generateShotVideoV4] error:', e)
      if (!overrides.skipConfirm) toastError(`${eng.label} 出片提交失败`, { detail: String(e.message) })
      return { success: false, error: String(e?.message || e || '提交失败') }
    }
    }
    return runSubmit()
  }

  // 引擎 → 生成链路：按 kind 分派，新增引擎只需要在 VIDEO_ENGINES 里加一条数据
  // （打斗 kind 已随 V3 通道下线移除，现仅剩 V4 全能链路）
  const VIDEO_ENGINE_HANDLERS = {
    [VIDEO_ENGINE_KIND.GENERAL]: (id, o) => generateShotVideoV4(id, o),
  }
  async function generateShotVideoByModel(shotId, overrides = {}) {
    if (!assertEpisodeWritable('出片')) return { success: false, error: '剧集正在切换或加载中' }
    const eng = getVideoEngine(overrides.engine ?? videoModel.value)
    const handler = VIDEO_ENGINE_HANDLERS[eng.kind]
    if (!handler) {
      toastError(`出片引擎「${eng.label}」尚未在后端接线`, { detail: `引擎类型 ${eng.kind} 没有对应的生成链路` })
      return { success: false, error: `引擎 ${eng.value} 未接线` }
    }
    return handler(shotId, overrides)
  }

  async function generateSceneGrid(sceneId, provider) {
    if (!sceneId) return { success: false, error: 'sceneId 必填' }
    if (generatingSceneGridIds.value.includes(sceneId)) return { success: false, error: '该场正在出四宫格' }
    generatingSceneGridIds.value.push(sceneId)
    try {
      const result = await api.generateSceneGrid({ sceneId, provider: provider || imageModel.value })
      console.log('[generateSceneGrid] result:', result)
      if (result?.success) {
        if (currentEpisodeId.value) await loadEpisode(currentEpisodeId.value)
        return { success: true, gridImageUrl: result.gridImageUrl, shotUpdates: result.shotUpdates }
      }
      throw new Error(result?.error || '生成失败')
    } catch (e) {
      console.error('[generateSceneGrid] error:', e)
      toastError('出四宫格失败', { detail: String(e.message) })
      return { success: false, error: e.message }
    } finally {
      generatingSceneGridIds.value = generatingSceneGridIds.value.filter(x => x !== sceneId)
    }
  }

  async function generateBlocking(shotId) {
    if (generatingBlockingIds.value.includes(shotId)) return
    const found = findShot(shotId)
    if (!found) {
      toastError('未找到镜头', { detail: String(shotId) })
      return { success: false }
    }
    generatingBlockingIds.value.push(shotId)

    try {
      const result = await api.generateBlocking({ shotId: found.shot.id })
      if (result.success && Array.isArray(result.updated)) {
        for (const item of result.updated) {
          const f = findShot(item.shotId)
          if (f) {
            f.shot.blockingPlan = item.plan
            f.shot.hasBlocking = true
          }
        }
        return { success: true, updated: result.updated }
      }
      throw new Error(result.error || '站位图生成失败')
    } catch (e) {
      console.error('[generateBlocking] error:', e)
      toastError('站位图生成失败', { detail: String(e.message) })
    } finally {
      generatingBlockingIds.value = generatingBlockingIds.value.filter((x) => x !== shotId)
    }
    return { success: false }
  }

  const ASSET_GEN_KEY = STORAGE_KEYS.PENDING_ASSET_GENS
  const ASSET_GEN_TIMEOUT = TIMEOUTS.ASSET_GEN_MS
  function readPendingGens() {
    try { return JSON.parse(localStorage.getItem(ASSET_GEN_KEY) || '[]') } catch { return [] }
  }
  function writePendingGens(list) {
    try { localStorage.setItem(ASSET_GEN_KEY, JSON.stringify(list)) } catch {  }
  }
  function removePendingGen(id) {
    writePendingGens(readPendingGens().filter(t => String(t.id) !== String(id)))
  }
  let assetGenPollTimer = null
  function startAssetGenPoller() {
    if (assetGenPollTimer) return
    assetGenPollTimer = setInterval(async () => {
      const pending = readPendingGens()
      const mine = pending.filter(t => String(t.episodeId) === String(currentEpisodeId.value || ''))
      if (!mine.length) {
        const now = Date.now()
        const rest = pending.filter(t => now - t.startedAt <= ASSET_GEN_TIMEOUT)
        if (rest.length !== pending.length) writePendingGens(rest)
        clearInterval(assetGenPollTimer)
        assetGenPollTimer = null
        return
      }
      try { await loadEpisode(currentEpisodeId.value) } catch {  }
      const now = Date.now()
      const doneIds = []
      const rest = []
      for (const t of pending) {
        if (String(t.episodeId) !== String(currentEpisodeId.value || '')) { rest.push(t); continue }
        if (now - t.startedAt > ASSET_GEN_TIMEOUT) { doneIds.push(t.id); continue } 
        const list = t.type === 'character' ? characters.value : t.type === 'scene' ? assetScenes.value : props.value
        const cur = list.find(x => String(x.id) === String(t.id))
        if (!cur) { doneIds.push(t.id); continue } 
        if ((cur.imageUrl || '') !== (t.prevUrl || '')) doneIds.push(t.id) 
        else rest.push(t)
      }
      writePendingGens(rest)
      if (doneIds.length) {
        generatingAssetIds.value = generatingAssetIds.value.filter(x => !hasId(doneIds, x))
      }
      if (!rest.length) { clearInterval(assetGenPollTimer); assetGenPollTimer = null }
    }, 5000)
  }
  async function resumePendingAssetGens() {
    if (!currentEpisodeId.value) return
    const pending = readPendingGens()
    if (!pending.length) return

    let runningAssetIds = null
    try {
      const data = await api.getImageJobsInflight()
      runningAssetIds = new Set(
        (Array.isArray(data?.assets) ? data.assets : []).map(a => String(a.assetId))
      )
    } catch (e) {
      console.warn('[resumePendingAssetGens] 查询后端 in-flight 资产任务失败，保守保留 pending：', e.message)
    }

    const { zombies, toRestore, kept } = reconcilePendingAssetGens({
      pending,
      episodeId: currentEpisodeId.value,
      runningAssetIds,
    })
    if (zombies.length) {
      writePendingGens(kept)
      console.log(`[resumePendingAssetGens] 清理僵尸 pending：${zombies.join(',')}`)
    }

    let changed = false
    for (const id of toRestore) {
      if (!hasId(generatingAssetIds.value, id)) {
        generatingAssetIds.value.push(id)
        changed = true
      }
    }
    if (changed || generatingAssetIds.value.length) startAssetGenPoller()
  }


  async function regenerateStaleAssets(staleAssets) {
    const targets = []
    for (const s of (staleAssets || [])) {
      const list = s.type === 'character' ? characters.value : s.type === 'scene' ? assetScenes.value : props.value
      const cur = list.find(x => x.name === s.name)
      if (cur) targets.push({ type: s.type, item: cur })
    }
    if (!targets.length) {
      toastWarn('这些资产已不存在，无法重新生成')
      return
    }
    const ok = await confirmDialog({
      title: `按新描述重出 ${targets.length} 张资产图？`,
      description: '会用最新描述重新生成并覆盖现有图片（计费）。若现有图是手动精修过的，建议先去设定页逐张「改造」而不是整体重出。',
      confirmText: `重出 ${targets.length} 张图`,
      tone: 'warn',
    })
    if (!ok) return
    toastInfo(`已开始重出 ${targets.length} 张图`, { detail: '生成完成后资产卡片自动更新；期间可继续做别的操作。' })
    // 并发池（与设定页批量出图同款并发度 3）：一次全量重出不再同时打出 N 个请求，
    // 避免触发供应商限流；generateAssetImage 内部自捕获异常，worker 不会抛出
    let idx = 0
    const worker = async () => {
      while (idx < targets.length) {
        const t = targets[idx++]
        await generateAssetImage(t.type, t.item.id, `${t.item.name}：${t.item.description || ''}`, imageModel.value)
      }
    }
    await Promise.all(Array.from({ length: Math.min(3, targets.length) }, () => worker()))
  }

  async function generateAssetImage(type, id, description, provider, editInstruction = '') {
    if (hasId(generatingAssetIds.value, id)) return 
    if (!currentStyle.value?.prompt) {
      toastWarn('请先选择画风')
      return
    }

    generatingAssetIds.value.push(id)
    const abortCtrl = new AbortController()
    assetGenControllers.set(String(id), abortCtrl)
    const __list0 = type === 'character' ? characters.value : type === 'scene' ? assetScenes.value : props.value
    const __cur0 = __list0.find(x => String(x.id) === String(id))
    writePendingGens([
      ...readPendingGens().filter(t => String(t.id) !== String(id)),
      { type, id, episodeId: currentEpisodeId.value || '', prevUrl: __cur0?.imageUrl || '', startedAt: Date.now() },
    ])
    startAssetGenPoller()

    try {
      let refImageUrl = ''
      if (editInstruction) {
        const list = type === 'character' ? characters.value : type === 'scene' ? assetScenes.value : props.value
        const cur = list.find(x => String(x.id) === String(id))
        refImageUrl = cur?.imageUrl || ''
        if (!refImageUrl) {
          toastWarn('该资产还没有图片，无法改造', { detail: '请先用「AI生成」出一张基础形象图' })
          assetGenControllers.delete(String(id)) 
          removePendingGen(id)
          generatingAssetIds.value = generatingAssetIds.value.filter(x => !sameId(x, id))
          return { success: false }
        }
      }

      let imagePrompt
      if (type === 'scene') {
        const scene = assetScenes.value.find(s => s.id === id)
        const sceneName = scene?.name || ''
        const excludeProps = (scene?.propNames || []).filter(Boolean)
        imagePrompt = buildAssetImagePrompt('scene', {
          description, name: sceneName, stylePrompt: stylePromptText(),
          styleLabel: currentStyle.value?.label || artStyle.value || '',
          excludeProps,
          lightingEn: scene?.lightingEn || '',
          spatialRole: scene?.spatialRole || '',
          elements: scene?.elements || [],
          sharedEnv: scene?.sharedEnv || [],
          relations: scene?.relations || [],
        })
      } else {
        let itemName = ''
        if (type === 'character') {
          const c = characters.value.find(c => c.id === id)
          itemName = c?.name || ''
        } else if (type === 'prop') {
          const p = props.value.find(p => p.id === id)
          itemName = p?.name || ''
        }
        // 反漂移/造型体系已下线（2026-11-05）：外观唯一事实源是 description，画风由项目画风统一
        imagePrompt = buildAssetImagePrompt(type, {
          description, name: itemName, stylePrompt: stylePromptText(),
          styleLabel: currentStyle.value?.label || artStyle.value || '',
        })
      }
      const result = await api.generateAssetImage({
        type, id, prompt: imagePrompt, provider,
        // 角色普通重画纯按当前文字出图，不挂旧图；局部改图仍带 refImageUrl + editInstruction
        ...(editInstruction ? { refImageUrl, editInstruction } : (type === 'character' ? { freshFromText: true } : {})),
      }, { signal: abortCtrl.signal })
      if (result.success && result.url) {
        let updated = false
        if (type === 'character') {
          const c = characters.value.find(c => String(c.id) === String(id))
          if (c) { c.imageUrl = result.url; if (result.description) c.description = result.description; updated = true; characters.value = [...characters.value] }
        } else if (type === 'scene') {
          const s = assetScenes.value.find(s => String(s.id) === String(id))
          if (s) { s.imageUrl = result.url; if (result.description) s.description = result.description; updated = true; assetScenes.value = [...assetScenes.value] }
        } else if (type === 'prop') {
          const p = props.value.find(p => String(p.id) === String(id))
          if (p) { p.imageUrl = result.url; if (result.description) p.description = result.description; updated = true; props.value = [...props.value] }
        }
        try { await loadEpisode(currentEpisodeId.value) }
        catch (e) { console.warn('[generateAssetImage] reload 失败，沿用内存值', e.message) }
        assetGenControllers.delete(String(id))
        removePendingGen(id)
        generatingAssetIds.value = generatingAssetIds.value.filter(x => !sameId(x, id))
        return { success: true, url: result.url, description: result.description || '' }
      }
      throw new Error(result.error || '生成失败')
    } catch (e) {
      const cancelled = e?.isUserCancel || assetGenControllers.get(String(id))?.signal.aborted
      // 服务端防重 409（「正在出图」）：该资产确有一个在途任务。不能当失败清状态——
      // 服务端任务完成时 imageUrl 会变，轮询器靠「imageUrl 变化」自然收尾；清掉状态会让
      // 用户落入「前端已放弃、服务端锁未放」的死区（实测：挂死任务占锁 30 分钟，刷新丢
      // 状态、重出 409，两头堵）。改为恢复生成态并重启轮询器，prevUrl 取当前图（等它变化）。
      const serverBusy = !cancelled && /正在出图/.test(String(e?.message || ''))
      if (!cancelled && !serverBusy) toastError('生成失败', { detail: String(e.message) })
      assetGenControllers.delete(String(id))
      if (serverBusy) {
        if (!hasId(generatingAssetIds.value, id)) generatingAssetIds.value.push(id)
        const __listBusy = type === 'character' ? characters.value : type === 'scene' ? assetScenes.value : props.value
        const prevUrlBusy = __listBusy.find(x => String(x.id) === String(id))?.imageUrl || ''
        writePendingGens([
          ...readPendingGens().filter(t => String(t.id) !== String(id)),
          { type, id, episodeId: currentEpisodeId.value || '', prevUrl: prevUrlBusy, startedAt: Date.now() },
        ])
        startAssetGenPoller()
        return { success: false, busy: true }
      }
      removePendingGen(id)
      if (cancelled) {
        generatingAssetIds.value = generatingAssetIds.value.filter(x => !sameId(x, id))
        return { success: false, cancelled: true }
      }
    }

    generatingAssetIds.value = generatingAssetIds.value.filter(x => !sameId(x, id))
    return { success: false }
  }

  function cancelAssetImageGen(id) {
    const key = String(id)
    const ctrl = assetGenControllers.get(key)
    if (ctrl) {
      ctrl.abort()
      // 服务端没有中止通道：abort 只断开前端等待，已提交的生成仍会跑完、计费并落库。
      // 如实告知，避免用户以为取消成功、几分钟后图片"自己冒出来"时误以为是 BUG。
      toastInfo('已停止等待这次生成', { detail: '已提交到服务的生成可能仍会完成并生效，届时图片会自动出现在卡片上' })
      return
    }
    removePendingGen(key)
    generatingAssetIds.value = generatingAssetIds.value.filter(x => String(x) !== key)
  }

  async function batchGenerateImages(imageType = 'frame', provider) {
    const allShots = storyboardScenes.value.flatMap((s) => s.shots)
    if (allShots.length === 0) {
      toastWarn('暂无镜头，请先提取分镜脚本')
      return
    }

    const isBlocking = imageType === 'blocking'
    const batchFlag = isBlocking ? batchBlockingGenerating : batchStoryboardGenerating
    const idList = isBlocking ? generatingBlockingIds : generatingStoryboardIds
    if (batchFlag.value) return

    const CONCURRENCY = BATCH_GEN.IMAGE_CONCURRENCY
    const FRAME_MAX_ATTEMPTS = 1 + BATCH_GEN.FRAME_RETRY
    let successCount = 0
    let failCount = 0
    let currentIndex = 0
    const sceneTasks = isBlocking
      ? storyboardScenes.value.map((s) => ({ sceneId: s.id, title: s.title, shots: s.shots }))
      : null
    const total = isBlocking ? sceneTasks.length : allShots.length
    const typeLabel = imageType === 'frame' ? '分镜图' : '站位图'

    batchFlag.value = true
    idList.value = allShots.map((s) => s.id)

    async function worker() {
      while (currentIndex < total) {
        const i = currentIndex++

        if (isBlocking) {
          const scene = sceneTasks[i]
          try {
            const result = await api.generateBlocking({ sceneId: scene.sceneId })
            if (result.success && Array.isArray(result.updated)) {
              for (const item of result.updated) {
                const f = findShot(item.shotId)
                if (f) {
                  f.shot.blockingPlan = item.plan
                  f.shot.hasBlocking = true
                }
              }
              successCount += result.updated.length
            } else {
              failCount += scene.shots.length
              console.warn('[batchGenerateImages] blocking failed for scene', scene.title, result)
            }
          } catch (e) {
            failCount += scene.shots.length
            console.warn('[batchGenerateImages] blocking exception for scene', scene.title, e)
          }
          continue
        }

        const shot = allShots[i]
        try {
          const batchImagePrompt = (() => {
            const basePrompt = `${shot.description}${buildAssetBrief(shot)}`
            return `${stylePromptText()}，${basePrompt}${buildStyleGuard()}`
          })()
          const params = { shotId: shot.id, prompt: batchImagePrompt, imageType, provider }
          if (imageType === 'frame') {
            const promptText = shot.description || ''
            const mentionedNames = new Set([
              ...(shot.characters || []),
              ...(promptText.match(/@([^，。、；：！？\s]+)/g) || []).map(s => s.slice(1)),
            ])
            const shotChars = Array.from(mentionedNames)
              .map(n => characters.value.find(c => c.name === n))
              .filter(c => c && c.imageUrl)
            const shotScenes = (shot.sceneAssets || []).map(n => assetScenes.value.find(s => s.name === n)).filter(s => s && s.imageUrl)
            const shotProps = (shot.propAssets || []).map(n => props.value.find(p => p.name === n)).filter(p => p && p.imageUrl)
            params.charImages = shotChars.map(c => c.imageUrl)
            params.sceneImage = shotScenes[0]?.imageUrl || ''
            params.propImages = shotProps.map(p => p.imageUrl)
          }
          const maxAttempts = imageType === 'frame' ? FRAME_MAX_ATTEMPTS : 1
          let result = null
          for (let attempt = 0; attempt < maxAttempts; attempt++) {
            if (attempt > 0) {
              console.warn('[batchGenerateImages] shot', shot.id, '失败，3s 后自动重试一次')
              await new Promise((r) => setTimeout(r, 3000))
            }
            result = await api.generateImage(params)
            if (result?.success && result?.url) break
          }
          if (result?.success && result?.url) {
            shot[`${imageType}Url`] = result.url
            if (imageType === 'frame') {
              shot.frameUrl2 = result.urls?.[1] || ''
              shot.frameDualKeyframe = !!result.dualKeyframe
            }
            if (imageType === 'frame') shot.hasFrame = true
            successCount++
          } else {
            failCount++
            console.warn('[batchGenerateImages] image failed for shot', shot.id, result)
          }
        } catch (e) {
          console.warn('[batchGenerateImages] exception for shot', shot.id, e)
          failCount++
        }
      }
    }

    const workers = Array.from({ length: Math.min(CONCURRENCY, total) }, () => worker())
    await Promise.all(workers)

    idList.value = []
    batchFlag.value = false
    const batchMsg = `批量生成${typeLabel}完成：成功 ${successCount} 个，失败 ${failCount} 个`
    if (failCount > 0) toastWarn(batchMsg, { detail: '可对失败的项单独重试' })
    else toastSuccess(batchMsg)
    return { success: true, successCount, failCount }
  }

  async function batchGenerateAssetImages(type, options = {}) {
    const {
      onlyMissing = true,
      concurrency = 3,
      provider,
      onProgress,
      ids = null,
      // 组内出图模式：true=并行（同组同时出，快，默认）；false=串联（同组一张画完再画下一张，保锚点时序）
      groupParallel = true,
    } = options

    const list = type === 'character' ? characters.value : type === 'scene' ? assetScenes.value : props.value
    const all = Array.isArray(list) ? list.slice() : []
    const idSet = Array.isArray(ids) && ids.length ? new Set(ids.map(String)) : null

    const emptyResult = { success: false, successCount: 0, failCount: 0, failedIds: [], total: 0, skipped: 0 }
    if (!all.length) {
      toastWarn('暂无可生成的资产')
      return emptyResult
    }
    if (!currentStyle.value?.prompt) {
      toastWarn('请先选择画风')
      return emptyResult
    }

    const inScope = all.filter((it) => (onlyMissing ? !it.imageUrl : true) && (!idSet || idSet.has(String(it.id))))
    const targets = inScope.filter((it) => !hasId(generatingAssetIds.value, it.id))
    let skipped = inScope.length - targets.length

    if (!targets.length) {
      if (skipped > 0) toastInfo('待生成的资产都已在生成中')
      else toastInfo(onlyMissing ? '所有资产都已有图片，无需补生成' : '暂无可生成的资产')
      return { success: true, successCount: 0, failCount: 0, failedIds: [], total: 0, skipped }
    }

    const model = provider || imageModel.value
    let successCount = 0
    let failCount = 0
    const failedIds = []
    let done = 0

    let chains = targets.map((t) => [t])
    if (type === 'scene') {
      let groupInfo = null
      try {
        const g = await api.getSceneSpatialGroups(currentEpisodeId.value)
        if (g && g.groups && Object.keys(g.groups).length) groupInfo = g.groups
      } catch (e) {
        console.warn('[batchGenerateAssetImages] 空间分组获取失败，场景图退化为全串行:', e.message)
      }

      // 组还没定基准图（pending）的场景不允许出图：先定基准，其余成员才能照基准画。
      // 与成员卡的「先定参考图」锁、服务端 409 拦截三层对齐。
      if (groupInfo) {
        const pendingTargets = targets.filter((t) => groupInfo[String(t.id)]?.status === 'pending')
        if (pendingTargets.length) {
          const names = pendingTargets.slice(0, 3).map((t) => t.name).join('、')
          toastWarn(`有 ${pendingTargets.length} 个场景所在组还没定参考图，已跳过（${names}${pendingTargets.length > 3 ? '等' : ''}）。先去场景页确认基准图`)
          for (const t of pendingTargets) {
            const idx = targets.indexOf(t)
            if (idx >= 0) targets.splice(idx, 1)
          }
          skipped += pendingTargets.length
        }
      }

      if (!targets.length) {
        toastWarn('所选场景所在的组都还没定参考图，先去场景页定基准')
        return { success: true, successCount: 0, failCount: 0, failedIds: [], total: 0, skipped }
      }

      chains = buildSceneGroupChains(targets, groupInfo, { parallel: groupParallel })
      if (!groupInfo && !groupParallel) {
        console.log('[batchGenerateAssetImages] 场景图无空间分组信息 → 全串行（保证锚点生效）')
      }
    }

    const total = targets.length

    async function runChain(chain) {
      for (const task of chain) {
        try {
          const res = await generateAssetImage(type, task.id, `${task.name}：${task.description || ''}`, model)
          if (res && res.success) successCount++
          else { failCount++; failedIds.push(task.id) }
        } catch (e) {
          console.warn('[batchGenerateAssetImages] failed for', task.id, e)
          failCount++
          failedIds.push(task.id)
        } finally {
          done++
          if (typeof onProgress === 'function') {
            try { onProgress(done, total) } catch {  }
          }
        }
      }
    }

    let currentIndex = 0
    async function worker() {
      while (currentIndex < chains.length) {
        const chain = chains[currentIndex++]
        await runChain(chain)
      }
    }

    const workers = Array.from({ length: Math.min(concurrency, chains.length) }, () => worker())
    await Promise.all(workers)

    return { success: failCount === 0, successCount, failCount, failedIds, total, skipped }
  }

  async function setPrimaryFrame(shotId, idx = 1) {
    if (!assertEpisodeWritable('设置主帧')) return { success: false, error: '剧集正在切换或加载中' }
    const found = findShot(shotId)
    if (!found) return { success: false }
    const shot = found.shot
    const a = shot.frameUrl || ''
    const b = shot.frameUrl2 || ''
    if (idx === 2 && !b) return { success: false }
    const [main, second] = idx === 2 ? [b, a] : [a, b]
    if (!main) return { success: false }
    shot.frameUrl = main
    shot.frameUrl2 = second
    try {
      await api.updateShot(currentEpisodeId.value, shotId, { frame_url: main, frame_url2: second })
      return { success: true }
    } catch (e) {
      console.error('[setPrimaryFrame] save failed:', e)
      return { success: false, error: e.message }
    }
  }


  return {
    projectTitle, currentProjectId, currentEpisode, currentEpisodeId, episodes, artStyle, currentStyle, initialized,
    scriptConfirmed, storyboardConfirmed, scenes, activeSceneId, scriptContent,
    scriptOutline, outlineLoading, outlineVersion, outlineConfirmed, outlineDirty,
    loadedEpisodeId, episodeLoading, assertEpisodeWritable,
    scriptVersions, pendingRewrite,
    aiMessages, aiInput, characters, props, assetScenes, storyboardScenes, storyboardRev, storyboardSource, projectCharacters,
    wordCount, totalShots, totalDuration,
    aiLoading, aiStatus, aiProgressMessage, currentTaskId,
    sbProgress, startSbProgressPolling, stopSbProgressPolling, clearSbProgressAfter, settleSbProgress,
    generatingAssetIds,
    generatingStoryboardIds, generatingBlockingIds, generatingKeyframeIds, generatingSceneGridIds, generatingVideoIds,
    systemAlerts, systemAlertCount,
    batchStoryboardGenerating, batchBlockingGenerating,
    imageModel, videoModel, pipeline, aspectRatio,
    initProject, ensureReady, selectProject, loadEpisode, loadProjectCharacters, setStyle,
    shotDurationLimits, loadShotDurationLimits,
    loadEpisodes, switchEpisode, addEpisode, removeEpisode, updateProjectAspectRatio,
    lastExtractInfo, lastProductionBreakdown, assetsStale, storyboardStale,
    sendAiMessage, saveDraft, confirmScript,
    loadScriptOutline, applyScriptOutlineOperations, updateScriptOutlineScene, confirmScriptOutline,
    rewriteScript, acceptRewrite, rejectRewrite, saveAsVersion, revertToVersion, lockScript,
    extractAssets, extractStoryboard, confirmStoryboard, clearStoryboard, saveStoryboardInfo,
    generateShotImage, generateSceneGrid, batchGenerateImages, setPrimaryFrame, generateAssetImage, cancelAssetImageGen, batchGenerateAssetImages, regenerateStaleAssets, generateBlocking, generateShotVideoByModel,
    regeneratingShotIds, regenerateShot, refreshStoryboardShots,
    loadAlerts, alertsForShot, alertsAttached, alertsUnattached, alertsStoryboard, resolveAlerts,
  }
})
