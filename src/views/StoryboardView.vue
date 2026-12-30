<script setup>
import { ref, computed, watch, onMounted, onBeforeUnmount, nextTick } from 'vue'
import { useRouter, useRoute } from 'vue-router'
import { useProjectStore } from '../stores/project'
import { api } from '../services/api'
import { confirmDialog, toastInfo, toastWarn, toastError } from '../services/dialog'
import { alertSourceLabel } from '../data/alertSources'
import '../components/storyboard/workbench.css'

import ImportStoryboardDialog from '../components/ImportStoryboardDialog.vue'
import SbProgressBar from '../components/SbProgressBar.vue'
import ShotTimingDialog from '../components/ShotTimingDialog.vue'
import ShotStateDialog from '../components/ShotStateDialog.vue'
import SegmentVideoReviewDialog from '../components/SegmentVideoReviewDialog.vue'

import StoryboardToolbar from '../components/storyboard/StoryboardToolbar.vue'
import StoryboardLeftRail from '../components/storyboard/StoryboardLeftRail.vue'
import StoryboardStage from '../components/storyboard/StoryboardStage.vue'
import StoryboardShotList from '../components/storyboard/StoryboardShotList.vue'
import RefLightboxModal from '../components/storyboard/RefLightboxModal.vue'
import StoryboardQcDialog from '../components/storyboard/StoryboardQcDialog.vue'
import ConfirmFailDialog from '../components/storyboard/ConfirmFailDialog.vue'
import ShotEditDialog from '../components/storyboard/ShotEditDialog.vue'
import ShotDurationDialog from '../components/storyboard/ShotDurationDialog.vue'
import ShotPositionDialog from '../components/storyboard/ShotPositionDialog.vue'
import ShotRegenDialog from '../components/storyboard/ShotRegenDialog.vue'
import ShotVersionsDialog from '../components/storyboard/ShotVersionsDialog.vue'
import SegmentSoundDialog from '../components/storyboard/SegmentSoundDialog.vue'
import ShotIssueAssistDialog from '../components/storyboard/ShotIssueAssistDialog.vue'

import { useStoryboardQc } from '../composables/useStoryboardQc'
import { createAssetMentionTokenizer, hasTimingPlan as shotHasTimingPlan } from '../utils/storyboardWorkbench'

const store = useProjectStore()
const router = useRouter()
const route = useRoute()

// 工作台出片任务列表（声明须早于 flatSegments，避免 immediate watch 触发 TDZ）
const videoJobs = ref([])

// ── 段（分镜）展平视图：完全派生自 Pinia store.storyboardScenes，不建第二份 shots 副本 ──
function round3(n) { return Math.round((Number(n) || 0) * 1000) / 1000 }

const flatSegments = computed(() => {
  void store.storyboardRev // 就地 Object.assign 合并时靠 storyboardRev 触发重算
  const out = []
  for (const scene of store.storyboardScenes || []) {
    const segById = new Map((scene.segments || []).map((g) => [g.id, g]))
    const groups = []
    let cur = null
    for (const shot of (scene.shots || [])) {
      const segId = shot.segmentId ?? null
      // 孤儿镜（segmentId 为空）每镜单独虚拟分组，不合并、不静默丢镜
      if (segId == null || !cur || cur.segId !== segId) {
        cur = { segId, shots: [] }
        groups.push(cur)
      }
      cur.shots.push(shot)
    }
    groups.forEach((g, gi) => {
      const segRow = g.segId != null ? segById.get(g.segId) : null
      const segmentNumber = segRow?.segmentNumber ?? (g.segId != null ? gi + 1 : null)
      const key = g.segId != null ? `seg:${g.segId}` : `orphan:${g.shots[0]?.id}`
      let acc = 0
      const shots = g.shots.map((s, i) => {
        const dur = Number(s.duration) || 0
        const relStart = round3(acc)
        acc = round3(acc + dur)
        return { ...s, indexInSeg: i + 1, relStart, relEnd: acc }
      })
      const head = shots[0] || null
      const activeJobs = videoJobs.value.filter((j) =>
        (j.status === 'queued' || j.status === 'running') && (g.segId != null && j.segmentId === g.segId || (j.segmentId == null && shots.some((s) => s.id === j.shotId))),
      )
      out.push({
        key,
        segId: g.segId,
        segmentNumber,
        code: segmentNumber != null ? `${scene.sceneNumber}-${segmentNumber}` : `${scene.sceneNumber}-—`,
        scene,
        segRow,
        headShot: g.shots[0] || null,
        shots,
        durationSum: round3(acc),
        videoUrl: segRow?.videoUrl || head?.videoUrl || '',
        videoStale: head?.videoStale ?? false,
        videoReviewStatus: head?.videoReviewStatus || 'no_artifact',
        isGenerating: shots.some((s) => store.generatingVideoIds.includes(s.id)) || activeJobs.length > 0,
      })
    })
  }
  return out
})

const sceneCount = computed(() => store.storyboardScenes.length)
const segmentCount = computed(() => flatSegments.value.length)
const totalShotCount = computed(() => store.storyboardScenes.reduce((n, s) => n + (s.shots?.length || 0), 0))
const totalDurationSum = computed(() => flatSegments.value.reduce((n, s) => n + s.durationSum, 0))

const selectedKey = ref('')
const selectedItem = computed(() =>
  flatSegments.value.find((x) => x.key === selectedKey.value) || flatSegments.value[0] || null,
)

function selectSegment(segId, opts = {}) {
  const target = flatSegments.value.find((x) => x.segId === segId || x.key === segId)
  if (!target) return
  if (opts.manual !== false && playingAll.value) playingAll.value = false
  stageRef.value?.stopForSwitch?.()
  selectedKey.value = target.key
  viewingJobId.value = null
  selectedShotId.value = target.shots[0]?.id ?? null
}
const selectedShotId = ref(null)
const viewingJobId = ref(null)

watch(selectedItem, (item) => {
  if (!item) { selectedShotId.value = null; return }
  if (!item.shots.some((s) => s.id === selectedShotId.value)) selectedShotId.value = item.shots[0]?.id ?? null
})

watch(flatSegments, (list) => {
  if (!list.length) { selectedKey.value = ''; return }
  if (!list.some((x) => x.key === selectedKey.value)) {
    selectedKey.value = list[0].key
    selectedShotId.value = list[0].shots[0]?.id ?? null
    viewingJobId.value = null
  }
}, { immediate: true })

// ── 工作台只读扩展数据（参考包/中文六段/本场剧本原文）与生成历史任务 ──
const stageContext = ref({ segments: {}, sceneScripts: {}, engine: null })
// 当前选中分镜所属场的完整剧本原文（供右栏「本场剧本」高亮对照）
const curSceneScriptText = computed(() => {
  const sid = selectedItem.value?.scene?.id
  return sid != null ? String(stageContext.value.sceneScripts?.[sid] || '') : ''
})
const stageLoading = ref(false)
const stageError = ref('')
const curSegCtx = computed(() => {
  const id = selectedItem.value?.segId
  return id != null ? stageContext.value.segments?.[id] || null : null
})

async function loadStageContext() {
  const epId = store.currentEpisodeId
  if (!epId || !(store.storyboardScenes || []).length) { stageContext.value = { segments: {}, sceneScripts: {}, engine: null }; return }
  stageLoading.value = true
  stageError.value = ''
  try {
    const r = await api.getStoryboardStageContext(epId, store.videoModel || '')
    if (store.currentEpisodeId !== epId) return
    stageContext.value = { segments: r.segments || {}, sceneScripts: r.sceneScripts || {}, engine: r.engine || null }
  } catch (e) {
    if (store.currentEpisodeId === epId) stageError.value = e.message || '工作台数据读取失败'
  } finally {
    if (store.currentEpisodeId === epId) stageLoading.value = false
  }
}

let lastActiveJobIds = new Set()

async function loadVideoJobs() {
  const epId = store.currentEpisodeId
  if (!epId) { videoJobs.value = []; return }
  try {
    const r = await api.getStoryboardVideoJobs(epId)
    if (store.currentEpisodeId !== epId) return
    const prevActive = lastActiveJobIds
    const nextJobs = r.jobs || []
    videoJobs.value = nextJobs
    const nextActive = new Set(nextJobs.filter((j) => j.status === 'queued' || j.status === 'running').map((j) => j.id))
    // 有任务从在途转为结束 → 同步镜头行里的成片 URL / 过时标记
    const anyFinished = [...prevActive].some((id) => !nextActive.has(id))
    lastActiveJobIds = nextActive
    if (anyFinished) {
      await store.refreshStoryboardShots()
      loadStageContext()
    }
  } catch (e) {
    console.warn('[StoryboardView] 生成历史读取失败:', e.message)
  }
}

const curSegJobs = computed(() => {
  const item = selectedItem.value
  if (!item) return []
  const ids = new Set(item.shots.map((s) => s.id))
  return videoJobs.value.filter((j) => (item.segId != null && j.segmentId === item.segId) || (j.segmentId == null && ids.has(j.shotId)))
})
const jobsBySegSummary = computed(() => {
  const map = {}
  for (const item of flatSegments.value) {
    const ids = new Set(item.shots.map((s) => s.id))
    const list = videoJobs.value.filter((j) => (item.segId != null && j.segmentId === item.segId) || (j.segmentId == null && ids.has(j.shotId)))
    map[item.segId] = {
      okCount: list.filter((j) => j.status === 'succeeded').length,
      failCount: list.filter((j) => j.status !== 'succeeded').length,
    }
  }
  return map
})

const producedSegmentCount = computed(() => flatSegments.value.filter((x) => !!x.videoUrl).length)
const playingAll = ref(false)
function togglePlayAll() {
  if (playingAll.value) {
    playingAll.value = false
    stageRef.value?.pause?.()
    return
  }
  const firstWithVideo = flatSegments.value.find((x) => x.videoUrl)
  if (!firstWithVideo) { toastWarn('本集还没有已出片的视频可连播'); return }
  playingAll.value = true
  if (selectedItem.value?.videoUrl) {
    // 当前段已有片：从当前段开始播（若正在回看历史版，先切回当前版）
    viewingJobId.value = null
    nextTick(() => stageRef.value?.play?.())
  } else {
    selectSegment(firstWithVideo.segId, { manual: false })
  }
}

// 有活动出片任务时每 8s 轮询一次任务列表，无任务不空转
let jobPollTimer = null
const hasActiveVideoJobs = computed(() => videoJobs.value.some((j) => j.status === 'queued' || j.status === 'running'))
watch(hasActiveVideoJobs, (active) => {
  if (jobPollTimer) { clearInterval(jobPollTimer); jobPollTimer = null }
  if (active) jobPollTimer = setInterval(loadVideoJobs, 8000)
}, { immediate: true })

const tokenizer = computed(() => createAssetMentionTokenizer({
  characters: (store.characters || []).map((c) => c.name).filter(Boolean),
  scenes: (store.assetScenes || []).map((s) => s.name).filter(Boolean),
  props: (store.props || []).map((p) => p.name).filter(Boolean),
}))

// ── 质检逻辑（composable 保留跨刷新与防抖） ──
const qc = useStoryboardQc({ onLocateShot: (shotId) => locateShotById(shotId) })
const errorsByShot = computed(() => {
  const map = {}
  for (const e of qc.contractScan.value.userErrors || []) {
    const id = qc.resolveShotId(e)
    if (id != null) (map[id] || (map[id] = [])).push(e)
  }
  return map
})
const warningsByShot = computed(() => {
  const map = {}
  for (const w of qc.contractScan.value.userWarnings || []) {
    const id = qc.resolveShotId(w)
    if (id != null) (map[id] || (map[id] = [])).push(w)
  }
  return map
})

// ── 三栏工作台布局状态：左分镜目录 · 中央影院舞台 · 右镜头稿 ──
const leftRailOpen = ref(true)
const shotRailOpen = ref(true)
const shotRailWidth = ref(null) // null = 跟随 CSS clamp 默认宽；拖拽后存 px，双击恢复
const shotRailDragging = ref(false)
const workspaceColsClass = computed(() => ({
  'left-closed': !leftRailOpen.value,
  'right-closed': !shotRailOpen.value,
}))
const workspaceStyle = computed(() => (shotRailWidth.value ? { '--rr-w': `${shotRailWidth.value}px` } : {}))

function onRailResizeDown(e) {
  e.preventDefault()
  shotRailDragging.value = true
  const startX = e.clientX
  const railEl = e.currentTarget?.closest?.('.shot-rail')
  const startW = railEl?.getBoundingClientRect().width || shotRailWidth.value || 480
  const move = (ev) => {
    const maxW = Math.max(360, Math.min(680, Math.round(window.innerWidth * 0.48)))
    const next = Math.round(startW + (startX - ev.clientX))
    shotRailWidth.value = Math.max(360, Math.min(maxW, next))
  }
  document.body.style.userSelect = 'none'
  const up = () => {
    shotRailDragging.value = false
    document.body.style.userSelect = ''
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', up)
  }
  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', up)
}
function resetRailWidth() { shotRailWidth.value = null }

// ── 引用组件与定位 ──
const pageRef = ref(null)
const stageRef = ref(null)
const shotListRef = ref(null)

async function locateShotById(shotId) {
  if (shotId == null) return
  const target = flatSegments.value.find((it) => it.shots.some((s) => s.id === Number(shotId) || s.id === shotId))
  if (!target) return
  activeModal.value = null
  if (target.key !== selectedKey.value) selectSegment(target.segId, { manual: true })
  shotRailOpen.value = true
  selectedShotId.value = Number(shotId) || shotId
  const idx = target.shots.findIndex((s) => String(s.id) === String(shotId))
  await nextTick()
  shotListRef.value?.revealShot?.(target.shots[idx]?.id ?? shotId)
  await nextTick()
  const root = pageRef.value
  const el = root?.querySelector?.(`.shot-card[data-shot-id="${CSS.escape(String(shotId))}"]`)
  if (el) {
    el.scrollIntoView({ behavior: 'smooth', block: 'center' })
    if (el.animate) el.animate([{ boxShadow: '0 0 0 2px rgba(200,245,66,0.75)' }, { boxShadow: 'none' }], { duration: 1800 })
  }
}

// 键盘 ← / → 切分镜（弹窗打开或输入框聚焦时不响应）
function onWindowKeydown(e) {
  if (activeModal.value) return
  const tag = e.target?.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable) return
  if (!selectedItem.value) return
  const idx = flatSegments.value.findIndex((x) => x.key === selectedItem.value.key)
  if (e.key === 'ArrowLeft' && idx > 0) { e.preventDefault(); selectSegment(flatSegments.value[idx - 1].segId) }
  else if (e.key === 'ArrowRight' && idx >= 0 && idx < flatSegments.value.length - 1) { e.preventDefault(); selectSegment(flatSegments.value[idx + 1].segId) }
}

// ── 弹窗分发（统一 activeModal 字符串，同一时间只开一个业务弹窗） ──
const activeModal = ref(null) // edit|duration|timing|position|regen|versions|sound|state|review|compare|qc|confirmFail|lightbox|import
const timingStartMode = ref('') // '' = 按是否有计划分流；'plan' = 从数字时长弹窗「改用时间计划」直达计划草稿
const soundItemKey = ref('')
const soundModalItem = computed(() => flatSegments.value.find((x) => x.key === soundItemKey.value) || selectedItem.value || null)
const targetShotId = ref(null)
const activeRefItem = ref(null)

const allStoreShots = computed(() => store.storyboardScenes.flatMap((s) => s.shots || []))
const targetShot = computed(() => allStoreShots.value.find((s) => String(s.id) === String(targetShotId.value)) || null)
const targetScene = computed(() => targetShot.value
  ? store.storyboardScenes.find((sc) => sc.id === targetShot.value.storyboardSceneId || (sc.shots || []).some((s) => s.id === targetShot.value.id)) || {}
  : {})
const targetItemMeta = computed(() => {
  const item = flatSegments.value.find((it) => targetShot.value && it.shots.some((s) => s.id === targetShot.value.id))
  return {
    item,
    isSegHead: item ? item.shots[0]?.id === targetShot.value?.id : false,
    indexInSeg: item ? Math.max(1, item.shots.findIndex((s) => s.id === targetShot.value?.id) + 1) : 1,
    prevShot: (() => {
      const sc = targetScene.value
      const list = sc?.shots || []
      const i = list.findIndex((s) => s.id === targetShot.value?.id)
      return i > 0 ? list[i - 1] : null
    })(),
  }
})

async function handleDurationAsk(shot) {
  if (!shot) return
  if (shot.locked) { toastWarn('本镜已锁定，请先解锁再改时长'); return }
  await store.refreshStoryboardShots()
  const fresh = allStoreShots.value.find((s) => s.id === shot.id) || shot
  const hasConflict = (errorsByShot.value[fresh.id] || []).some((e) => e.code === 'TIMING_PLAN_CONFLICT')
  targetShotId.value = fresh.id
  timingStartMode.value = ''
  activeModal.value = (shotHasTimingPlan(fresh) || hasConflict) ? 'timing' : 'duration'
}

async function openShotModal(type, shot) {
  if (!shot) return
  if (['edit', 'duration', 'timing', 'regen'].includes(type) && shot.locked) {
    toastWarn('本镜已锁定', { detail: '请先在「更多 → 解锁本镜」解锁后再修改。' })
    return
  }
  // 打开前同步一次服务端最新镜数据（duration / timingPlan / dialogue 可能被顺延或结构补齐改过）
  await store.refreshStoryboardShots()
  targetShotId.value = shot.id
  activeModal.value = type
}
const curQcErrorsForTarget = computed(() => targetShot.value ? (errorsByShot.value[targetShot.value.id] || []) : [])
const curQcWarningsForTarget = computed(() => targetShot.value ? (warningsByShot.value[targetShot.value.id] || []) : [])

const lightboxRef = computed(() => activeRefItem.value)
const showImportModel = computed({
  get: () => activeModal.value === 'import',
  set: (v) => { if (!v && activeModal.value === 'import') activeModal.value = null },
})

async function refreshAfterWrite() {
  await store.refreshStoryboardShots()
  await Promise.all([loadStageContext(), loadVideoJobs(), qc.runContractScanNow()])
}

// ── 开拍前小调整（V2 小白引导）分发：单弹窗替换不叠加，复用现有编辑/时长/位置/声音弹窗 ──
const assistLaunch = ref({ scope: 'guided', initialShotId: null, initialIssueCode: '', seq: 0 })
let assistSeq = 0
const editFocusField = ref('')

function openAssistGuided() {
  assistLaunch.value = { scope: 'guided', initialShotId: null, initialIssueCode: '', seq: ++assistSeq }
  activeModal.value = 'assist'
}
function openAssistForShot({ shot, issueCode } = {}) {
  assistLaunch.value = { scope: 'shot', initialShotId: shot?.id || null, initialIssueCode: issueCode || '', seq: ++assistSeq }
  activeModal.value = 'assist'
}
function openAssistByIds(shotId, issueCode = '') {
  const sh = allStoreShots.value.find((s) => Number(s.id) === Number(shotId))
  assistLaunch.value = { scope: 'shot', initialShotId: sh?.id || shotId || null, initialIssueCode: issueCode || '', seq: ++assistSeq }
  activeModal.value = 'assist'
}

const assistBarSummary = computed(() => {
  const errs = qc.contractScan.value.userErrors || []
  let autoN = 0
  for (const it of errs) if (it.guide?.options?.[0]?.kind === 'quickAuto') autoN += 1
  const manualN = errs.length - autoN
  if (autoN > 0 && manualN > 0) return `${autoN} 处系统能直接帮你修，${manualN} 处给你推荐改法选一个就行 · 改前自动留底可撤销`
  if (autoN > 0 && manualN === 0) return `${autoN} 处都是系统能直接修的，点一下帮你调好 · 改前自动留底可撤销`
  return '给你现成改法选一个就行，或直接在卡上填好那一小格 · 改前自动留底可撤销'
})

function assetTabForGuide(guide) {
  const m = String(guide?.title || '').match(/「([^」]+)」/)
  const name = m?.[1] || ''
  if (name) {
    if ((store.characters || []).some((c) => c.name === name)) return 'characters'
    if ((store.props || []).some((p) => p.name === name)) return 'props'
  }
  return 'scenes'
}

function handleAssistNav({ navTarget, shotId, guide } = {}) {
  if (navTarget === 'locate') {
    activeModal.value = null
    if (shotId != null) locateShotById(shotId)
    return
  }
  if (navTarget === 'qc') { activeModal.value = 'qc'; return }
  if (navTarget === 'asset') {
    const tab = assetTabForGuide(guide)
    activeModal.value = null
    router.push({ path: '/settings', query: { tab } })
    return
  }
  const sh = allStoreShots.value.find((s) => Number(s.id) === Number(shotId))
  if (navTarget === 'sound') {
    const item = sh ? flatSegments.value.find((it) => it.shots.some((s) => Number(s.id) === Number(sh.id))) : null
    openSoundModal(item || null)
    return
  }
  if (!sh) { activeModal.value = null; return }
  if (navTarget === 'duration') { activeModal.value = null; handleDurationAsk(sh); return }
  if (navTarget === 'timing') { activeModal.value = null; openShotModal('timing', sh); return }
  if (navTarget === 'position') { openPositionFor(sh); return }
  if (navTarget === 'state') { openShotModal('state', sh); return }
  editFocusField.value = guide?.focusField || ''
  openShotModal('edit', sh)
}
function onDialogSaved() { editFocusField.value = ''; refreshAfterWrite() }
async function onTimingSaved() {
  await refreshAfterWrite()
  if (activeModal.value === 'timing') activeModal.value = null
}
async function onTimingSwitchDuration() {
  await store.refreshStoryboardShots()
  activeModal.value = 'duration'
}
function onSoundSaved({ hadVideo } = {}) {
  refreshAfterWrite()
  toastInfo(hadVideo ? '段级声音与站位已保存（旧片已标过时）' : '段级声音与站位已保存')
}
async function onStateSaved() {
  await refreshAfterWrite()
  if (activeModal.value === 'state') activeModal.value = null
}

function openPositionFor(shot) {
  targetShotId.value = shot.id
  activeModal.value = 'position'
}
function switchPositionShot(shot) {
  const item = flatSegments.value.find((it) => it.shots.some((s) => s.id === shot.id))
  if (item && item.key !== selectedKey.value) {
    selectSegment(item.segId, { manual: true })
    selectedKey.value = item.key
  }
  selectedShotId.value = shot.id
  targetShotId.value = shot.id
  activeModal.value = 'position'
}
function openSoundModal(item = null) {
  const target = item || selectedItem.value
  soundItemKey.value = target?.key || ''
  activeModal.value = 'sound'
}
function openSoundForTargetShot() {
  const item = flatSegments.value.find((it) => targetShot.value && it.shots.some((s) => s.id === targetShot.value.id))
  openSoundModal(item || selectedItem.value)
}

// 参考图灯箱
function openRefLightbox(refItem) {
  activeRefItem.value = refItem
  activeModal.value = 'lightbox'
}
function selectShotFromCard(shot, opts = {}) {
  selectedShotId.value = shot.id
  const idx = (selectedItem.value?.shots || []).findIndex((s) => s.id === shot.id)
  if (idx >= 0 && opts.seek !== false) stageRef.value?.seekToShot?.(idx, false)
}

// ── 确认分镜 / 去短片页 ──
const confirming = ref(false)
const confirmError = ref('')
const confirmErrors = ref([])

async function doConfirm() {
  confirming.value = true
  try {
    const r = await store.confirmStoryboard()
    if (r?.success) { toastInfo('分镜已确认'); return true }
    confirmError.value = r?.error || '分镜确认未通过'
    confirmErrors.value = r?.data?.errors || []
    activeModal.value = 'confirmFail'
    return false
  } finally {
    confirming.value = false
  }
}
async function confirmOnly() {
  if (confirming.value || !store.totalShots) return
  await doConfirm()
}
async function goVideo(segmentId = null) {
  const segId = segmentId ?? selectedItem.value?.segId ?? null
  if (store.storyboardConfirmed) {
    await router.push({ path: '/video', query: segId != null ? { segmentId: segId } : {} })
    return
  }
  if (confirming.value || !store.totalShots) return
  const ok = await doConfirm()
  if (ok) await router.push({ path: '/video', query: segId != null ? { segmentId: segId } : {} })
}

// ── 顶部「更多」三项与导入 ──
const clearing = ref(false)
function reextract() {
  if (store.storyboardSource === 'imported') {
    confirmDialog({
      title: '重新提取分镜',
      description: '当前分镜来自文件导入。重新提取会用剧本重新生成，并覆盖掉导入的内容。',
      details: [{ label: '现有分镜', value: `${store.storyboardScenes.length} 场 · ${store.totalShots} 镜` }],
      confirmText: '覆盖并重新提取',
      cancelText: '保留导入的分镜',
      tone: 'warn',
    }).then((ok) => { if (ok) store.extractStoryboard() })
    return
  }
  store.extractStoryboard()
}
async function clearStoryboardAction() {
  if (!store.storyboardScenes.length) {
    toastInfo('分镜已为空，无需清空', { detail: '如需生成分镜，可点击「重新提取分镜」或「导入分镜脚本」。' })
    return
  }
  const withMedia = store.storyboardScenes.reduce(
    (n, s) => n + s.shots.filter((sh) => sh.frameUrl || sh.videoUrl || sh.blockingUrl || sh.keyframeUrl).length, 0,
  )
  const ok = await confirmDialog({
    title: '清空当前分镜',
    description: '清空后从头再来，且无法撤销。',
    details: [
      { label: '现有分镜', value: `${store.storyboardScenes.length} 场 · ${store.totalShots} 镜` },
      { label: '将丢失的产出', value: withMedia ? `${withMedia} 个镜头的图片 / 视频关联会被一并删除` : '暂无已生成的图片或视频', ...(withMedia ? { tone: 'danger' } : {}) },
    ],
    confirmText: '清空分镜', cancelText: '保留', tone: 'danger',
  })
  if (!ok) return
  clearing.value = true
  try {
    const r = await store.clearStoryboard()
    if (r && r.success === false) { toastError('清空分镜失败', { detail: String(r.error || '未知原因') }); return }
    selectedKey.value = ''
    viewingJobId.value = null
    toastInfo('分镜已清空', { detail: '可重新提取分镜脚本，或导入已有的分镜文件。' })
  } catch (e) {
    toastError('清空分镜失败', { detail: String(e?.message || '未知原因') })
  } finally {
    clearing.value = false
  }
}
async function handleStoryboardImported() {
  const result = await store.loadEpisode(store.currentEpisodeId)
  if (!result?.success) {
    toastInfo('分镜已保存，但页面刷新失败', { detail: result?.error || '请稍后重新进入本页查看最新方案。', duration: 0 })
    return
  }
  activeModal.value = null
  await refreshAfterWrite()
  selectedKey.value = flatSegments.value[0]?.key || ''
  selectedShotId.value = flatSegments.value[0]?.shots[0]?.id || null
  qc.resetForEpisode(store.currentEpisodeId)
  toastInfo('分镜导入完成，已加载最新分镜方案')
}

// ── 分镜衍生提醒与进度恢复 ──
const storyboardAlerts = computed(() => store.alertsStoryboard())
const storyboardAlertLabels = computed(() => [...new Set(storyboardAlerts.value.map((a) => alertSourceLabel(a.source)))].join(' / '))
const alertsOpen = ref(false)
async function dismissStoryboardAlert(a) { await store.resolveAlerts({ id: a.id }) }

async function resumeSbProgressIfActive() {
  const id = store.currentEpisodeId
  if (!id) return
  try {
    const p = await api.getStoryboardProgress(id)
    if (p?.active) store.startSbProgressPolling(id)
    else if (p?.interrupted && id === store.currentEpisodeId) store.sbProgress = p
  } catch { /* 进度恢复失败不影响页面 */ }
}

function resetWorkbenchForEpisode() {
  playingAll.value = false
  viewingJobId.value = null
  selectedKey.value = ''
  selectedShotId.value = null
  stageContext.value = { segments: {}, sceneScripts: {}, engine: null }
  videoJobs.value = []
  lastActiveJobIds = new Set()
  activeModal.value = null
  alertsOpen.value = false
  loadStageContext()
  loadVideoJobs()
}

watch(() => store.currentEpisodeId, (id) => {
  resetWorkbenchForEpisode()
  store.loadAlerts()
  qc.resetForEpisode(id)
  resumeSbProgressIfActive()
})

// 支持外部跳转（如短片页「去分镜页修改」）带 ?segmentId=&shotId= 定位到指定分镜/镜头；
// 消费后清掉 query，避免后续用户手动切换分镜被旧参数拉回。
async function applyRouteQuery() {
  const segIdRaw = route.query.segmentId
  const shotIdRaw = route.query.shotId
  if (segIdRaw == null && shotIdRaw == null) return
  const segId = Number(segIdRaw)
  const shotId = Number(shotIdRaw)
  await nextTick()
  if (Number.isInteger(segId) && segId > 0 && flatSegments.value.some((x) => x.segId === segId)) {
    selectSegment(segId, { manual: true })
  }
  if (Number.isInteger(shotId) && shotId > 0) {
    await locateShotById(shotId)
  } else if (Number.isInteger(segId) && segId > 0) {
    const target = flatSegments.value.find((x) => x.segId === segId)
    if (target?.shots[0]?.id != null) await locateShotById(target.shots[0].id)
  }
  router.replace({ path: route.path })
}
watch(() => [route.query.segmentId, route.query.shotId], () => { applyRouteQuery() })

onMounted(() => {
  document.addEventListener('keydown', onWindowKeydown)
  store.loadAlerts()
  qc.loadFixRemaining(store.currentEpisodeId)
  qc.runContractScan()
  resumeSbProgressIfActive()
  loadStageContext()
  loadVideoJobs()
  applyRouteQuery()
})
onBeforeUnmount(() => {
  document.removeEventListener('keydown', onWindowKeydown)
  if (jobPollTimer) clearInterval(jobPollTimer)
})

</script>

<template>
  <div ref="pageRef" class="sb-workbench sb-page">
    <StoryboardToolbar
      :issue-count="qc.issueCount.value"
      :scanning="qc.contractScanning.value"
      :has-shots="store.totalShots > 0"
      :scene-count="sceneCount"
      :segment-count="segmentCount"
      :shot-count="totalShotCount"
      :duration-sum="totalDurationSum"
      :produced-count="producedSegmentCount"
      :playing-all="playingAll"
      :confirming="confirming"
      :clearing="clearing"
      @open-qc="activeModal = 'qc'"
      @toggle-play-all="togglePlayAll"
      @reextract="reextract"
      @import="activeModal = 'import'"
      @clear="clearStoryboardAction"
      @confirm-only="confirmOnly"
      @confirm-enter="goVideo()"
      @go-video="goVideo()"
    />

    <!-- V2 开拍前小调整引导条：仅在有待处理项时出现，一行高度不挤视频区 -->
    <div v-if="store.totalShots > 0 && qc.issueCount.value > 0" class="assist-guide-bar">
      <div class="agb-left">
        <span class="agb-icon">!</span>
        <div class="agb-text">
          <span class="agb-title">开拍前帮你看了下，有 {{ qc.issueCount.value }} 处小地方调一下更稳妥</span>
          <span class="agb-sub">{{ assistBarSummary }}</span>
        </div>
      </div>
      <div class="agb-right">
        <button type="button" class="btn btn-line btn-xs" @click="activeModal = 'qc'">查看清单</button>
        <button type="button" class="btn btn-primary btn-sm" @click="openAssistGuided">帮我一起调好 →</button>
      </div>
    </div>

    <!-- 条件细横幅（默认单行 28px；提醒列表点击展开为浮层，不吃工作区高度） -->
    <div v-if="store.storyboardStale || storyboardAlerts.length" class="alert-strip">
      <template v-if="store.storyboardStale">
        <span>⚠ 剧本已修改，当前分镜基于旧剧本生成，镜头内容可能与新剧本不符。</span>
        <button type="button" class="btn btn-primary btn-xs" style="height:20px;padding:0 8px;font-size:10.5px" :disabled="store.aiLoading" @click="reextract">{{ store.aiLoading ? '生成中…' : '重新生成分镜' }}</button>
      </template>
      <template v-if="storyboardAlerts.length">
        <button type="button" class="link" @click="alertsOpen = !alertsOpen">
          分镜有 {{ storyboardAlerts.length }} 条提醒{{ storyboardAlertLabels ? `（${storyboardAlertLabels}）` : '' }} {{ alertsOpen ? '▴ 收起' : '▾ 查看与处置' }}
        </button>
        <span style="color:var(--text-3);font-size:10.5px">「处置」只表示已知悉，不会改动分镜</span>
      </template>

      <div v-if="alertsOpen && storyboardAlerts.length" class="alert-pop">
        <ul>
          <li v-for="a in storyboardAlerts" :key="a.id">
            <span class="stag" style="flex-shrink:0">{{ alertSourceLabel(a.source) }}<template v-if="Number(a.occurrences) > 1"> ×{{ a.occurrences }}</template></span>
            <span style="flex:1;min-width:0">{{ a.message }}</span>
            <button type="button" class="mini-btn" style="height:22px;flex-shrink:0" @click="dismissStoryboardAlert(a)">处置</button>
          </li>
        </ul>
      </div>
    </div>
    <div v-if="store.sbProgress || (store.aiLoading && store.aiProgressMessage)" class="shrink-0 px-3 pt-1.5">
      <SbProgressBar v-if="store.sbProgress" :progress="store.sbProgress" />
      <div v-else class="text-xs text-info">{{ store.aiProgressMessage }}</div>
    </div>
    <div v-if="stageError" class="alert-strip" style="background:rgba(240,101,95,0.08);border-color:rgba(240,101,95,0.25);color:#FF9B95">
      <span>参考包/中文稿数据加载失败：{{ stageError }}</span>
      <button type="button" class="link" @click="loadStageContext">重试</button>
    </div>

    <!-- 三栏工作区：左分镜目录 · 中央影院舞台 · 右镜头稿 -->
    <div class="workspace" :class="workspaceColsClass" :style="workspaceStyle">
      <StoryboardLeftRail
        v-show="leftRailOpen"
        :items="flatSegments"
        :selected-segment-id="selectedItem?.segId ?? null"
        :jobs-by-seg="jobsBySegSummary"
        :stage-segments="stageContext.segments"
        :errors-by-shot="errorsByShot"
        @select="(segId) => selectSegment(segId, { manual: true })"
        @collapse="leftRailOpen = false"
      />

      <!-- 中栏：视频主视觉舞台 -->
      <main class="center-stage">
        <template v-if="selectedItem">
          <StoryboardStage
            ref="stageRef"
            :item="selectedItem"
            :all-items="flatSegments"
            :jobs="curSegJobs"
            :seg-ctx="curSegCtx"
            :viewing-job-id="viewingJobId"
            :selected-shot-id="selectedShotId"
            :playing-all="playingAll"
            :left-rail-open="leftRailOpen"
            :shot-rail-open="shotRailOpen"
            @update:viewing-job-id="(id) => { viewingJobId = id }"
            @update:selected-shot-id="(id) => { selectedShotId = id }"
            @select-segment="(segId, opts) => selectSegment(segId, { manual: !opts?.autoPlay })"
            @toggle-play-all="togglePlayAll"
            @go-video="goVideo()"
            @open-sound="openSoundModal()"
            @open-review="activeModal = 'review'"
            @open-left-rail="leftRailOpen = true"
            @open-shot-rail="shotRailOpen = true"
          />
        </template>

        <!-- 空分镜态 -->
        <div v-else class="flex flex-1 flex-col items-center justify-center gap-4" style="background:var(--bg-center)">
          <div style="font-size:15px;color:var(--text-2);font-weight:500">还没有分镜脚本</div>
          <div style="font-size:12px;color:var(--text-3)">从剧本自动提取，或导入已有的分镜文件</div>
          <div style="display:flex;gap:8px">
            <button v-if="!leftRailOpen" type="button" class="btn btn-line" @click="leftRailOpen = true">展开分镜目录</button>
            <button type="button" class="btn btn-primary" :disabled="store.aiLoading" @click="reextract">{{ store.aiLoading ? '提取中…' : '从剧本提取分镜' }}</button>
            <button type="button" class="btn btn-line" @click="activeModal = 'import'">导入分镜脚本</button>
          </div>
        </div>
      </main>

      <!-- 右栏：分镜内镜头列表与镜头信息 -->
      <aside v-show="shotRailOpen && selectedItem" class="shot-rail" :class="{ dragging: shotRailDragging }">
        <div
          class="rail-resizer"
          title="左右拖动调整镜头栏宽度 · 双击恢复默认宽度"
          @pointerdown="onRailResizeDown"
          @dblclick="resetRailWidth"
        ></div>
        <StoryboardShotList
          v-if="selectedItem"
          ref="shotListRef"
          :item="selectedItem"
          :seg-ctx="curSegCtx"
          :selected-shot-id="selectedShotId"
          :tokenizer="tokenizer"
          :errors-by-shot="errorsByShot"
          :warnings-by-shot="warningsByShot"
          :scene-script="curSceneScriptText"
          @select-shot="selectShotFromCard"
          @open-duration="handleDurationAsk"
          @open-timing="(sh) => openShotModal('timing', sh)"
          @open-edit="(sh) => openShotModal('edit', sh)"
          @open-position="openPositionFor"
          @open-regen="(sh) => openShotModal('regen', sh)"
          @open-versions="(sh) => openShotModal('versions', sh)"
          @open-ref="openRefLightbox"
          @open-sound="openSoundModal()"
          @open-issue="openAssistForShot"
          @collapse-rail="shotRailOpen = false"
          @saved="refreshAfterWrite"
        />
      </aside>
    </div>

    <!-- 导入弹窗（v-model 兼容） -->
    <ImportStoryboardDialog v-model="showImportModel" :episode-id="store.currentEpisodeId" @imported="handleStoryboardImported" />

    <!-- 单镜业务弹窗 -->
    <ShotIssueAssistDialog
      v-if="activeModal === 'assist'"
      :key="assistLaunch.seq"
      :episode-id="store.currentEpisodeId"
      :qc="qc"
      :scope="assistLaunch.scope"
      :initial-shot-id="assistLaunch.initialShotId"
      :initial-issue-code="assistLaunch.initialIssueCode"
      @close="activeModal = null"
      @open-nav="handleAssistNav"
      @go-video="goVideo()"
    />
    <ShotEditDialog
      v-if="activeModal === 'edit' && targetShot"
      :shot="targetShot"
      :episode-id="store.currentEpisodeId"
      :index-in-seg="targetItemMeta.indexInSeg"
      :focus-field="editFocusField"
      @close="activeModal = null; editFocusField = ''"
      @saved="onDialogSaved"
      @open-timing="(sh) => { timingStartMode = ''; openShotModal('timing', sh) }"
      @open-state="(sh) => openShotModal('state', sh)"
    />
    <ShotDurationDialog
      v-if="activeModal === 'duration' && targetShot"
      :shot="targetShot"
      :episode-id="store.currentEpisodeId"
      :index-in-seg="targetItemMeta.indexInSeg"
      @close="activeModal = null"
      @saved="onDialogSaved"
      @open-timing="(sh) => { timingStartMode = 'plan'; openShotModal('timing', sh) }"
    />
    <ShotTimingDialog
      v-if="activeModal === 'timing' && targetShot"
      :key="targetShot.id + '-' + targetShot.version + '-' + timingStartMode"
      :shot="targetShot"
      :episode-id="store.currentEpisodeId"
      :start-mode="timingStartMode"
      @close="activeModal = null"
      @saved="onTimingSaved"
      @switch-to-duration="onTimingSwitchDuration"
    />
    <ShotPositionDialog
      v-if="activeModal === 'position' && targetShot"
      :key="targetShot.id"
      :shot="targetShot"
      :episode-id="store.currentEpisodeId"
      :index-in-seg="targetItemMeta.indexInSeg"
      :is-seg-head="targetItemMeta.isSegHead"
      :prev-shot="targetItemMeta.prevShot"
      :scene="targetScene"
      :qc-errors="curQcErrorsForTarget"
      :qc-warnings="curQcWarningsForTarget"
      @close="activeModal = null"
      @saved="onDialogSaved"
      @open-state="(sh) => openShotModal('state', sh)"
      @open-sound="openSoundForTargetShot"
      @switch-shot="switchPositionShot"
      @open-timing="(sh) => { timingStartMode = ''; openShotModal('timing', sh) }"
      @open-issue="(p) => openAssistByIds(p?.shotId, p?.code)"
    />
    <ShotRegenDialog
      v-if="activeModal === 'regen' && targetShot"
      :shot="targetShot"
      :index-in-seg="targetItemMeta.indexInSeg"
      @close="activeModal = null"
      @saved="refreshAfterWrite"
    />
    <ShotVersionsDialog
      v-if="activeModal === 'versions' && targetShot"
      :shot="targetShot"
      :episode-id="store.currentEpisodeId"
      :index-in-seg="targetItemMeta.indexInSeg"
      @close="activeModal = null"
      @saved="refreshAfterWrite"
    />
    <SegmentSoundDialog
      v-if="activeModal === 'sound' && soundModalItem"
      :key="soundModalItem.key"
      :item="soundModalItem"
      :episode-id="store.currentEpisodeId"
      @close="activeModal = null"
      @saved="onSoundSaved"
    />
    <RefLightboxModal
      v-if="activeModal === 'lightbox' && activeRefItem"
      :ref-item="activeRefItem"
      :seg-shots="selectedItem?.shots || []"
      @close="activeModal = null"
      @select-shot-index="(idx) => { activeModal = null; const sh = selectedItem?.shots?.[idx]; if (sh) selectShotFromCard(sh) }"
    />
    <StoryboardQcDialog
      v-if="activeModal === 'qc'"
      :qc="qc"
      @close="activeModal = null"
      @locate-shot="locateShotById"
      @open-issue="(p) => openAssistByIds(p?.shotId, p?.code)"
      @open-guided="openAssistGuided"
    />
    <ConfirmFailDialog
      v-if="activeModal === 'confirmFail'"
      :message="confirmError"
      :errors="confirmErrors"
      :resolve-shot-id="qc.resolveShotId"
      @close="activeModal = null"
      @locate-shot="locateShotById"
    />

    <!-- 原样复用的现有弹窗（非 Teleport 组件，用高层级容器包住避免层级被工作台弹窗盖住） -->
    <Teleport v-if="activeModal === 'state' && targetShot" to="body">
      <div class="fixed inset-0 z-[260]">
        <ShotStateDialog :shot="targetShot" :scene="targetScene" @close="activeModal = null" @saved="onStateSaved" />
      </div>
    </Teleport>
    <Teleport v-if="activeModal === 'review' && selectedItem?.segId" to="body">
      <div class="fixed inset-0 z-[260]">
        <SegmentVideoReviewDialog :episode-id="store.currentEpisodeId" :segment-id="selectedItem.segId" @close="activeModal = null" @saved="async () => { await refreshAfterWrite(); activeModal = null }" />
      </div>
    </Teleport>
  </div>
</template>
