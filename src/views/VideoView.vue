<script setup>
import { ref, reactive, computed, watch, onMounted, onBeforeUnmount, nextTick } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useProjectStore } from '../stores/project'
import { api } from '../services/api'
import { confirmDialog, toastSuccess, toastInfo, toastWarn, toastError } from '../services/dialog'
import { VIDEO_ENGINES, getVideoEngine } from '../data/videoEngines'
import { getPromptPipeline, resolvePipelineForSubmit } from '../data/promptPipelines'
import { useVideoThumbs } from '../composables/useVideoThumbs'
import '../components/video/video.css'

import VideoModal from '../components/video/VideoModal.vue'
import PipelineSelect from '../components/video/PipelineSelect.vue'
import VideoSegmentCard from '../components/video/VideoSegmentCard.vue'
import VideoWatchModal from '../components/video/VideoWatchModal.vue'
import VideoBgmModal from '../components/video/VideoBgmModal.vue'
import { fmtTime, toDisplayLabel, aspectRatioShort } from '../components/video/videoFormat'

const store = useProjectStore()
const route = useRoute()
const router = useRouter()
const pageRef = ref(null)

const { thumbs, requestThumb } = useVideoThumbs()

const FILTERS = [
  { key: 'all', label: '全部' },
  { key: 'needGen', label: '待出片' },
  { key: 'busy', label: '出片中' },
  { key: 'done', label: '已出片' },
]

// ── 视图状态 ──
const shotFilter = ref('all')
const pipePicks = reactive({}) // 单个分镜的提示词覆盖（key → pipeline），未覆盖跟随顶部 store.pipeline
const submittingKeys = reactive(new Set()) // 提交请求在途的乐观「出片中」占位，任务列表接管后移除
const pendingSubmitRemaining = ref(0) // 批量提交循环中尚未提交的分镜数（>0 时显示「停止提交」）
const batchCanceling = ref(false) // 批量取消请求在途，防连点

const videoJobs = ref([])
let jobsLoadedOnce = false
let prevActiveJobIds = new Set()
const stageContext = ref({ segments: {} })
const compositions = ref([])
const bgmFiles = ref([])
const bgmState = reactive({ mode: 'none', globalBgm: '', segBgm: {} })

const watchKey = ref('')
const bgmOpen = ref(false)
const bgmSaving = ref(false)
const exportConfirmOpen = ref(false)
const exporting = ref(false)
const composePreview = ref(null)
const recordsOpen = ref(false)
const queueOpen = ref(false)
const deletingVideo = ref(false)
const cancelingIds = reactive(new Set())
// 批量删除成片的选择态（后端按段删：成片挂段级，勾一个分镜 = 删它整段成片）
const selectMode = ref(false)
const selectedKeys = reactive(new Set())
const batchDeleting = ref(false)
const deletingRecordIds = reactive(new Set())

let jobsPollTimer = null
let queuePollTimer = null
let focusSegTimer = null
const activeSubmitTokens = new Set() // 进行中的批量提交 token（{ stopped, remaining, silent }）
const highlightSegId = ref(null)

// ── 基础分镜列表（分镜 = 段 segment；一个分镜出一条视频，内含若干镜头 shot）──
const baseSegments = computed(() => {
  void store.storyboardRev
  const out = []
  const scenes = (store.storyboardScenes || [])
    .slice()
    .sort((a, b) => (Number(a.sceneNumber) || 0) - (Number(b.sceneNumber) || 0))
  for (const scene of scenes) {
    const scNo = Number(scene.sceneNumber) || 1
    const sceneShots = (scene.shots || [])
      .slice()
      .sort((a, b) => (Number(a.startTime) || 0) - (Number(b.startTime) || 0) || (Number(a.id) - Number(b.id)))
    const segById = new Map((scene.segments || []).map((g) => [Number(g.id), g]))
    const groups = []
    for (const [segId, segRow] of segById.entries()) {
      const shots = sceneShots.filter((s) => Number(s.segmentId) === segId)
      if (!shots.length) continue
      groups.push({ segId: segRow.id, segmentNumber: segRow.segmentNumber ?? 1, segRow, shots })
    }
    // 未挂段的镜头单独成组，不静默丢镜
    for (const s of sceneShots) {
      if (s.segmentId != null && segById.has(Number(s.segmentId))) continue
      groups.push({ segId: null, segmentNumber: null, segRow: null, shots: [s] })
    }
    groups.sort((a, b) => {
      const sa = a.segmentNumber == null ? 9999 : a.segmentNumber
      const sb = b.segmentNumber == null ? 9999 : b.segmentNumber
      return sa - sb || (Number(a.shots[0]?.id) - Number(b.shots[0]?.id))
    })
    groups.forEach((g, idx) => {
      const code = g.segmentNumber != null ? `${scNo}-${g.segmentNumber}` : `${scNo}-${idx + 1}`
      out.push({
        key: g.segId != null ? `seg:${g.segId}` : `orphan:${g.shots[0].id}`,
        segId: g.segId,
        segRow: g.segRow,
        code,
        sceneNumber: scNo,
        sceneTitle: scene.title || `第${scNo}场`,
        shots: g.shots,
        cutCount: g.shots.length,
        duration: g.shots.reduce((n, s) => n + (Number(s.duration) || 0), 0),
        headShotId: g.shots[0].id,
      })
    })
  }
  return out
})

function refCoverOf(segId) {
  if (segId == null) return ''
  const ctx = stageContext.value?.segments?.[segId] || stageContext.value?.segments?.[Number(segId)] || null
  if (!ctx) return ''
  const refs = Array.isArray(ctx.refs) ? ctx.refs : []
  const sceneImg = refs.find((r) => r.kind === 'scene' && r.imageUrl)?.imageUrl
  const anyImg = refs.find((r) => r.imageUrl)?.imageUrl
  return sceneImg || anyImg || ctx.posterUrl || ''
}

function jobsMatching(item) {
  const shotIds = new Set(item.shots.map((s) => Number(s.id)))
  return videoJobs.value.filter((j) => {
    if (item.segId != null) return j.segmentId != null && Number(j.segmentId) === Number(item.segId)
    return j.shotId != null && shotIds.has(Number(j.shotId))
  })
}

const viewSegments = computed(() => {
  return baseSegments.value.map((item) => {
    const jList = jobsMatching(item)
    const activeJob = jList.find((j) => j.status === 'queued' || j.status === 'running') || null
    const submitting = submittingKeys.has(item.key)
    // videoJobs 拉取完成后以后端任务状态为准（取消/完成立即消退，不等 store 的 8s 轮询）；
    // 首屏尚未拉到任务列表时用 store.generatingVideoIds 兜底，避免闪一下「未出片」。
    const storeBusy = !jobsLoadedOnce && item.shots.some((s) => store.generatingVideoIds.includes(s.id))
    const isBusy = submitting || !!activeJob || storeBusy

    const videoUrl = item.segRow?.videoUrl || item.shots[0]?.videoUrl || ''
    const isOut = !!videoUrl
    let fileExists = false
    if (videoUrl) {
      if (item.segRow && typeof item.segRow.videoFileExists === 'boolean') fileExists = item.segRow.videoFileExists
      else {
        const matched = jList.find((j) => j.status === 'succeeded' && j.resultUrl && j.resultUrl === videoUrl)
        fileExists = matched ? matched.fileExists !== false : true
      }
    }
    const origMissing = isOut && fileExists === false
    const altPlayable = origMissing
      ? (jList.find((j) => j.status === 'succeeded' && j.resultUrl && j.fileExists !== false)?.resultUrl || '')
      : ''
    const playableUrl = !isOut ? '' : (fileExists !== false ? videoUrl : altPlayable)
    const hasReal = isOut && fileExists !== false

    const videoStale = !!item.shots[0]?.videoStale
    const reviewStatus = item.shots[0]?.videoReviewStatus || (videoUrl ? 'pending' : 'no_artifact')
    const isDone = !isBusy && isOut && fileExists !== false && !videoStale && reviewStatus !== 'rejected'
    const bucket = isBusy ? 'busy' : (isDone ? 'done' : 'needGen')

    let regenReason = '这个分镜需要重新生成'
    if (origMissing) regenReason = '采用版视频文件不在本地，需要重出'
    else if (videoStale) regenReason = '稿子或声音改过，旧片已过时，需要重出'
    else if (reviewStatus === 'rejected') regenReason = '之前标记需要重做，请重出'

    let statusLabel = '未出片'
    let statusDot = 'var(--color-text-3)'
    let statusCls = 't2'
    let statusTitle = '还没生成视频'
    if (bucket === 'done') {
      statusLabel = '已出片'; statusDot = 'var(--color-ok)'; statusCls = 'ok-c'; statusTitle = '已有成片，可以播放'
    } else if (bucket === 'busy') {
      statusLabel = '出片中'; statusDot = 'var(--color-info)'; statusCls = 'info-c'; statusTitle = '正在生成视频'
    } else if (isOut) {
      statusLabel = '需重出'; statusDot = 'var(--color-warn)'; statusCls = 'warn-c'; statusTitle = regenReason
    }

    const busyLabel = submitting && !activeJob
      ? '正在提交任务…'
      : (activeJob?.phase || activeJob?.message || '正在生成视频…')
    const coverUrl = (playableUrl && thumbs[playableUrl]) || refCoverOf(item.segId) || ''
    const durationText = Math.round(item.duration * 10) / 10
    const thumbBadgeText = !isOut ? '参考图' : (item.cutCount > 1 ? `${item.cutCount} 镜` : '')

    return {
      ...item,
      jobs: jList,
      isBusy,
      isOut,
      fileExists,
      origMissing,
      hasReal,
      playableUrl,
      videoUrl,
      videoStale,
      reviewStatus,
      bucket,
      regenReason,
      statusLabel,
      statusDot,
      statusCls,
      statusTitle,
      busyLabel,
      coverUrl,
      durationText,
      thumbBadgeText,
    }
  })
})

watch(() => viewSegments.value.map((s) => s.playableUrl).filter(Boolean), (urls) => {
  for (const u of urls) requestThumb(u)
}, { immediate: true })

const counts = computed(() => {
  const c = { all: viewSegments.value.length, needGen: 0, busy: 0, done: 0 }
  for (const s of viewSegments.value) c[s.bucket] = (c[s.bucket] || 0) + 1
  return c
})
const visibleSegments = computed(() =>
  shotFilter.value === 'all' ? viewSegments.value : viewSegments.value.filter((s) => s.bucket === shotFilter.value),
)
const isPortrait = computed(() => String(store.aspectRatio || '').includes('9:16'))
const progressPct = computed(() => (counts.value.all ? Math.round((counts.value.done * 100) / counts.value.all) : 0))
const totalDurationSec = computed(() => Math.round(viewSegments.value.reduce((n, s) => n + s.duration, 0)))
const exportRatioText = computed(() => aspectRatioShort(store.aspectRatio))

const mainCta = computed(() => {
  if (counts.value.needGen > 0) {
    return { text: `生成待出片分镜（${counts.value.needGen} 个）`, disabled: false, action: 'generate' }
  }
  if (counts.value.busy > 0) {
    return { text: `出片中（${counts.value.busy} 个）`, disabled: true, action: 'none' }
  }
  if (!counts.value.all) {
    return { text: '生成待出片分镜（0 个）', disabled: true, action: 'none' }
  }
  return { text: '导出整集', disabled: false, action: 'export' }
})

// ── 提示词选择（顶部全局默认 + 单个分镜本次覆盖）──
function pipelineOf(item) {
  return pipePicks[item.key] || store.pipeline
}
function isCustomPipeline(item) {
  return !!pipePicks[item.key] && pipePicks[item.key] !== store.pipeline
}
function setPipelinePick(item, val) {
  if (!val || val === store.pipeline) delete pipePicks[item.key]
  else pipePicks[item.key] = val
}

// ── 零弹窗出片提交 ──
function syncPendingSubmit() {
  let n = 0
  for (const t of activeSubmitTokens) n += t.stopped ? 0 : Math.max(0, t.remaining)
  pendingSubmitRemaining.value = n
}

// 停止所有进行中的批量提交循环（不弹框；切集/卸载走 silent 版本不弹停止 toast）
function stopBatchSubmit({ silent = false } = {}) {
  if (!activeSubmitTokens.size) return
  for (const t of activeSubmitTokens) {
    t.stopped = true
    if (silent) t.silent = true
  }
  syncPendingSubmit()
}

async function startGenerate(list, pipelineOverride = '') {
  const fresh = (list || [])
    .map((x) => viewSegments.value.find((v) => v.key === x.key) || x)
    .filter((x) => x && !x.isBusy && !submittingKeys.has(x.key))
  if (!fresh.length) {
    if (list?.length) toastInfo('所选分镜已在出片中')
    return
  }
  for (const it of fresh) submittingKeys.add(it.key)

  // 本批提交 token：点「停止提交 / 取消批量」或切集/离开页面时置 stopped，循环在下一项前退出；
  // 正在提交的那一项在建单前由 store 的 shouldAbort 守卫拦下（不再自动改稿/建单）。
  const token = { stopped: false, remaining: fresh.length, silent: false }
  activeSubmitTokens.add(token)
  syncPendingSubmit()

  const engineVal = store.videoModel
  const engLabel = getVideoEngine(engineVal)?.label || engineVal
  const pipeByKey = new Map(fresh.map((it) => [
    it.key,
    resolvePipelineForSubmit(pipelineOverride || pipelineOf(it)),
  ]))
  const pipeNames = [...new Set(fresh.map((it) => getPromptPipeline(pipeByKey.get(it.key))?.label || ''))].filter(Boolean).join('、')

  const results = []
  try {
    for (const it of fresh) {
      if (token.stopped) break
      try {
        const r = await store.generateShotVideoByModel(it.headShotId, {
          skipConfirm: true,
          engine: engineVal,
          pipeline: pipeByKey.get(it.key),
          shouldAbort: () => token.stopped,
        })
        results.push({ item: it, r })
      } catch (e) {
        results.push({ item: it, r: { success: false, error: String(e?.message || e || '提交失败') } })
      }
      token.remaining = Math.max(0, token.remaining - 1)
      syncPendingSubmit()
    }
  } finally {
    try {
      // 先把服务端任务列表拉回来再撤乐观占位，保证「出片中」无缝衔接不闪断
      await loadVideoJobs({ refreshStore: false })
    } finally {
      for (const it of fresh) submittingKeys.delete(it.key)
      activeSubmitTokens.delete(token)
      token.remaining = 0
      syncPendingSubmit()
    }
  }

  const okItems = results.filter((x) => x.r?.success)
  const failItems = results.filter((x) => !x.r?.success && !x.r?.cancelled)
  if (token.stopped) {
    if (!token.silent) {
      const restCount = fresh.length - okItems.length
      toastInfo('已停止提交剩余分镜', {
        detail: okItems.length
          ? `已加入队列 ${okItems.length} 个，剩余 ${restCount} 个回到「待出片」`
          : `剩余 ${restCount} 个分镜回到「待出片」，未产生新任务`,
        duration: 3600,
      })
    }
  } else if (okItems.length) {
    toastInfo('已加入出片队列', {
      detail: `${okItems.length} 个分镜 · 引擎 ${engLabel} · 提示词 ${pipeNames}`,
      duration: 3200,
    })
  }
  if (failItems.length) {
    const lines = failItems.slice(0, 6).map(({ item, r }) => {
      const reason = r.retryGate ? '已达返工重试上限，需人工确认强制重出' : String(r.error || '提交未通过校验')
      return `分镜 ${item.code}：${reason.replace(/\s+/g, ' ').slice(0, 90)}`
    })
    const suffix = failItems.length > 6 ? `\n…另有 ${failItems.length - 6} 个未提交` : ''
    toastWarn(`${failItems.length} 个分镜未能加入出片队列`, {
      detail: lines.join('\n') + suffix,
      duration: 7000,
    })
  }
}

async function onStopSubmitClick() {
  const n = pendingSubmitRemaining.value
  if (n <= 0) return
  const ok = await confirmDialog({
    title: `停止提交剩余 ${n} 个分镜？`,
    description: '已加入出片队列的任务不受影响；未提交的分镜会回到「待出片」，之后可随时重新点生成。',
    confirmText: '停止提交',
    cancelText: '继续提交',
    tone: 'warn',
  })
  if (!ok) return
  stopBatchSubmit()
}

async function onCancelBatchClick() {
  const epId = store.currentEpisodeId
  if (!epId || batchCanceling.value) return
  const queued = queuedJobCount.value
  const running = runningJobCount.value
  const submitting = pendingSubmitRemaining.value
  const ok = await confirmDialog({
    title: '取消本集批量出片？',
    description: `将停止继续提交剩余分镜${submitting ? `（${submitting} 个未提交）` : ''}，并取消排队中的 ${queued} 个任务（不产生费用）。执行中的 ${running} 个任务会继续出完并写回。`,
    confirmText: '取消批量',
    cancelText: '先不取消',
    tone: 'warn',
  })
  if (!ok) return
  stopBatchSubmit()
  batchCanceling.value = true
  try {
    const r = await api.cancelVideoJobsBatch(epId, false)
    await loadVideoJobs({ refreshStore: false })
    toastInfo('已取消批量', {
      detail: `已取消排队任务 ${Number(r?.cancelled) || 0} 个${running ? `，执行中的 ${running} 个继续出片` : ''}`,
      duration: 3200,
    })
  } catch (e) {
    toastError('取消批量失败', { detail: String(e?.message || e) })
  } finally {
    batchCanceling.value = false
  }
}

function onMainCta() {
  const act = mainCta.value.action
  if (act === 'generate') startGenerate(viewSegments.value.filter((s) => s.bucket === 'needGen'))
  else if (act === 'export') openExportConfirmModal()
}

function openWatch(seg) {
  watchKey.value = seg.key
}

const watchSeg = computed(() => viewSegments.value.find((s) => s.key === watchKey.value) || null)

// ── 数据拉取与轮询 ──
async function loadVideoJobs({ refreshStore = true } = {}) {
  const epId = store.currentEpisodeId
  if (!epId) return
  try {
    const r = await api.getStoryboardVideoJobs(epId)
    if (store.currentEpisodeId !== epId) return
    const nextJobs = Array.isArray(r?.jobs) ? r.jobs : []
    const nextActiveIds = new Set(nextJobs.filter((j) => j.status === 'queued' || j.status === 'running').map((j) => j.id))
    const finishedNow = [...prevActiveJobIds].some((id) => !nextActiveIds.has(id))
    prevActiveJobIds = nextActiveIds
    videoJobs.value = nextJobs
    jobsLoadedOnce = true
    if (refreshStore && finishedNow) {
      await store.refreshStoryboardShots()
      loadStageContext(epId)
      loadCompositions(epId)
    }
  } catch { /* 轮询失败静默，下一轮重试 */ }
}

async function loadStageContext(epId = store.currentEpisodeId) {
  if (!epId) return
  try {
    const r = await api.getStoryboardStageContext(epId, store.videoModel || '')
    if (store.currentEpisodeId !== epId) return
    stageContext.value = { segments: r?.segments || {} }
  } catch { /* 参考图封面回退失败不影响出片 */ }
}

async function loadCompositions(epId = store.currentEpisodeId) {
  if (!epId) return
  try {
    const r = await api.getCompositions(epId)
    if (store.currentEpisodeId !== epId) return
    compositions.value = Array.isArray(r?.compositions) ? r.compositions : []
  } catch { /* 记录读取失败不阻断页面 */ }
}

async function loadBgmFiles() {
  try {
    const r = await api.getBgmList()
    bgmFiles.value = Array.isArray(r?.files) ? r.files : []
  } catch { bgmFiles.value = [] }
}

// ── 配乐：三模式互斥（none / global / segment）──
function bgmPrefKey(epId) { return `videoBgmPref:${epId}` }

function segmentSpans() {
  let t = 0
  return baseSegments.value.map((s) => {
    const d = Math.max(0, Number(s.duration) || 0)
    const start = Math.round(t * 1000) / 1000
    const end = Math.round((t + d) * 1000) / 1000
    t += d
    return { key: s.key, start, end }
  })
}

function buildCuesFromSegMap(map = {}) {
  const cues = []
  for (const sp of segmentSpans()) {
    const file = String(map[sp.key] || '').trim()
    if (!file || sp.end <= sp.start) continue
    cues.push({ startSec: sp.start, endSec: sp.end, file, volume: 0.15, fadeInSec: 0.5, fadeOutSec: 1 })
  }
  return cues
}

const bgmBtnText = computed(() => (bgmState.mode === 'segment' ? '配乐：按分镜' : bgmState.mode === 'global' ? '配乐：整片' : '配乐：无'))
const bgmDescText = computed(() =>
  bgmState.mode === 'segment'
    ? '按分镜各配'
    : bgmState.mode === 'global'
      ? `整集统一「${bgmState.globalBgm || '未选曲'}」`
      : '不配音乐',
)

async function loadBgmState(epId) {
  let cues = []
  try {
    const r = await api.getBgmCues(epId)
    cues = Array.isArray(r?.cues) ? r.cues : []
  } catch { cues = [] }
  if (store.currentEpisodeId !== epId) return

  const segFromCues = {}
  const spans = segmentSpans()
  for (const c of cues) {
    const st = Number(c.start_sec)
    const hit = spans.find((sp) => Math.abs(sp.start - st) < 0.05 || (st >= sp.start - 0.05 && st < sp.end - 0.05))
    if (hit) segFromCues[hit.key] = c.file
  }

  let saved = null
  try { saved = JSON.parse(localStorage.getItem(bgmPrefKey(epId)) || 'null') } catch { saved = null }

  let mode = ''
  let globalBgm = ''
  if (saved && ['none', 'global', 'segment'].includes(saved.mode)) {
    mode = saved.mode
    globalBgm = String(saved.globalBgm || '')
  } else if (cues.length) {
    mode = 'segment'
  } else {
    let pj = {}
    try {
      const raw = compositions.value[0]?.params_json
      pj = typeof raw === 'string' ? JSON.parse(raw || '{}') : (raw || {})
    } catch { pj = {} }
    if (Number(pj.cues) > 0) mode = 'segment'
    else if (pj.bgm) { mode = 'global'; globalBgm = pj.bgm }
    else mode = 'none'
  }

  bgmState.mode = mode
  bgmState.globalBgm = globalBgm || bgmFiles.value[0] || ''
  bgmState.segBgm = { ...(saved?.segBgm && typeof saved.segBgm === 'object' ? saved.segBgm : {}), ...segFromCues }
}

async function saveBgm(draft) {
  const epId = store.currentEpisodeId
  if (!epId || bgmSaving.value) return
  bgmSaving.value = true
  try {
    if (draft.mode === 'segment') {
      await api.saveBgmCues({ episodeId: Number(epId), cues: buildCuesFromSegMap(draft.segBgm) })
    } else {
      // none / global 必须清掉段落 cue：后端 cue 优先于整集 bgm，不清会串配乐
      await api.saveBgmCues({ episodeId: Number(epId), cues: [] })
    }
    bgmState.mode = draft.mode
    bgmState.globalBgm = draft.globalBgm || bgmFiles.value[0] || ''
    bgmState.segBgm = { ...(draft.segBgm || {}) }
    try {
      localStorage.setItem(bgmPrefKey(epId), JSON.stringify({
        mode: bgmState.mode, globalBgm: bgmState.globalBgm, segBgm: bgmState.segBgm,
      }))
    } catch { /* localStorage 满时忽略，服务端已保存 */ }
    const desc = draft.mode === 'segment'
      ? '按分镜各配'
      : draft.mode === 'global'
        ? `整集统一「${bgmState.globalBgm || '未选曲'}」`
        : '不配音乐'
    bgmOpen.value = false
    toastSuccess('配乐设置已保存', { detail: `当前生效方式：${desc}` })
  } catch (e) {
    toastError('配乐设置保存失败', { detail: String(e?.message || e) })
  } finally {
    bgmSaving.value = false
  }
}

async function ensureBgmPersistedForExport() {
  const epId = Number(store.currentEpisodeId)
  if (bgmState.mode === 'segment') {
    await api.saveBgmCues({ episodeId: epId, cues: buildCuesFromSegMap(bgmState.segBgm) })
    return ''
  }
  // none / global 都确保服务端无残留 cue，导出严格按所选模式
  await api.saveBgmCues({ episodeId: epId, cues: [] })
  return bgmState.mode === 'global' ? (bgmState.globalBgm || '') : ''
}

// ── 看片弹窗：重出 / 跳转分镜页 / 删除视频 ──
function onWatchRegenerate({ segKey, pipeline } = {}) {
  const seg = viewSegments.value.find((s) => s.key === segKey)
  watchKey.value = ''
  if (!seg) return
  startGenerate([seg], pipeline || '')
}

function onGoStoryboard() {
  const seg = watchSeg.value
  if (!seg) return
  watchKey.value = ''
  router.push({
    path: '/storyboard',
    query: { ...(seg.segId != null ? { segmentId: seg.segId } : {}), shotId: seg.headShotId },
  })
}

async function onWatchDelete() {
  const seg = watchSeg.value
  if (!seg || deletingVideo.value) return
  const ok = await confirmDialog({
    title: `删除「分镜 ${seg.code}」的视频？`,
    description: '删除后这个分镜会回到「待出片」，可以重新生成。',
    confirmText: '删除视频',
    cancelText: '先不删',
    tone: 'danger',
  })
  if (!ok) return
  deletingVideo.value = true
  try {
    await api.deleteShotVideo(store.currentEpisodeId, seg.headShotId)
    await store.refreshStoryboardShots()
    await loadVideoJobs({ refreshStore: false })
    watchKey.value = ''
    toastSuccess('已删除该分镜的视频')
  } catch (e) {
    toastError('删除视频失败', { detail: String(e?.message || e) })
  } finally {
    deletingVideo.value = false
  }
}

// ── 批量删除成片 ──
const deletableSegments = computed(() => viewSegments.value.filter((s) => s.isOut))
const selectedSegments = computed(() => viewSegments.value.filter((s) => s.isOut && selectedKeys.has(s.key)))

function toggleSelectMode(on = !selectMode.value) {
  selectMode.value = !!on
  selectedKeys.clear()
}

function toggleSegSelect(seg) {
  if (!seg?.isOut) return
  if (selectedKeys.has(seg.key)) selectedKeys.delete(seg.key)
  else selectedKeys.add(seg.key)
}

function selectAllVisible() {
  for (const s of visibleSegments.value) if (s.isOut) selectedKeys.add(s.key)
}

async function onBatchDeleteVideos() {
  const epId = Number(store.currentEpisodeId)
  const list = selectedSegments.value
  if (!epId || !list.length || batchDeleting.value) return
  const ok = await confirmDialog({
    title: `删除 ${list.length} 个分镜的成片？`,
    description: '删除后这些分镜会回到「待出片」，可以重新生成。成片文件移入本机回收目录（_video_trash），平台内无法恢复。',
    confirmText: '删除成片',
    cancelText: '先不删',
    tone: 'danger',
  })
  if (!ok) return
  batchDeleting.value = true
  try {
    const r = await api.deleteShotsVideo(epId, list.map((s) => s.headShotId))
    await store.refreshStoryboardShots()
    await loadVideoJobs({ refreshStore: false })
    const skipped = Array.isArray(r?.skipped) ? r.skipped.length : 0
    const done = list.length - skipped
    toggleSelectMode(false)
    toastSuccess(`已删除 ${done} 个分镜的成片`, skipped ? { detail: `${skipped} 个没有成片，已跳过` } : undefined)
  } catch (e) {
    toastError('批量删除成片失败', { detail: String(e?.message || e) })
  } finally {
    batchDeleting.value = false
  }
}

// ── 删除一条已导出整集 ──
async function onDeleteRecord(row) {
  const id = row?.id
  if (!id || deletingRecordIds.has(id)) return
  const ok = await confirmDialog({
    title: '删除这份已导出的整集？',
    description: '记录会从「已导出」列表移除，文件移入本机回收目录（_video_trash），平台内无法恢复。',
    confirmText: '删除',
    cancelText: '先不删',
    tone: 'danger',
  })
  if (!ok) return
  deletingRecordIds.add(id)
  try {
    await api.deleteComposition(id)
    if (composePreview.value?.url && composePreview.value.url === row.url) composePreview.value = null
    await loadCompositions()
    toastSuccess('已删除该导出记录')
  } catch (e) {
    toastError('删除导出记录失败', { detail: String(e?.message || e) })
  } finally {
    deletingRecordIds.delete(id)
  }
}

// 看片弹窗里逐版删除历史版本后刷新任务列表（版本区直接吃这份数据）
async function onVersionsChanged() {
  await loadVideoJobs({ refreshStore: false })
}

// ── 导出整集 ──
function openExportConfirmModal() {
  if (!counts.value.all) return
  if (counts.value.needGen > 0 || counts.value.busy > 0) {
    toastWarn('还有分镜待出片或出片中，完成后才能导出整集')
    return
  }
  exportConfirmOpen.value = true
}

function toPreviewModel(c, fromHistory) {
  if (!c) return null
  const url = c.url || ''
  if (url) requestThumb(url)
  return {
    url,
    fromHistory: !!fromHistory,
    title: fromHistory ? '回看已导出整集' : '导出结果预览',
    totalSeconds: Math.round(Number(c.total_seconds ?? c.totalSeconds ?? 0) || 0),
    segmentCount: Number(c.segmentCount) || 0,
    shotCount: c.shotCount != null && Number(c.shotCount) > 0 ? Number(c.shotCount) : 0,
    bgmUsed: c.bgmUsed || '',
    isPartial: !!c.isPartial,
    outdatedCount: Number(c.outdatedCount) || 0,
    outdatedLabels: Array.isArray(c.outdatedLabels) ? c.outdatedLabels.map(toDisplayLabel) : [],
  }
}

const composePreviewSub = computed(() => {
  const p = composePreview.value
  if (!p) return ''
  const parts = [`${p.totalSeconds}s`]
  if (p.segmentCount) parts.push(`${p.segmentCount} 个分镜`)
  if (p.shotCount) parts.push(`${p.shotCount} 个镜头`)
  if (p.bgmUsed) parts.push(`配乐 ${p.bgmUsed}`)
  return parts.join(' · ')
})
const composePreviewPoster = computed(() => (composePreview.value?.url && thumbs[composePreview.value.url]) || '')
const composePreviewWarn = computed(() => {
  const p = composePreview.value
  if (!p || (!p.isPartial && !p.outdatedCount)) return ''
  let text = ''
  if (p.isPartial) text += '这是部分成片（导出时还有分镜未出片）。'
  if (p.outdatedCount > 0) {
    const list = p.outdatedLabels.length ? p.outdatedLabels.join('、') : `${p.outdatedCount} 个`
    text += ` 文件生成后以下分镜又重出过：${list}。`
  }
  return text.trim()
})

async function runExport() {
  if (exporting.value) return
  const epId = Number(store.currentEpisodeId)
  exporting.value = true
  try {
    const bgmName = await ensureBgmPersistedForExport()
    const tryCompose = (allowQualityIssues) => api.composeVideo({
      episodeId: epId,
      bgm: bgmName,
      allowPartial: false,
      allowQualityIssues,
    })

    let res = null
    try {
      res = await tryCompose(false)
    } catch (e) {
      if (e?.status !== 409 || !e?.data) throw e
      const missing = Array.isArray(e.data.missingShots) ? e.data.missingShots : []
      const stale = Array.isArray(e.data.staleShots) ? e.data.staleShots : []
      if (missing.length || stale.length) {
        await store.refreshStoryboardShots()
        await loadVideoJobs({ refreshStore: false })
        exportConfirmOpen.value = false
        const names = [...missing, ...stale].map(toDisplayLabel).join('、')
        toastWarn('有分镜原片缺失、文件已清理或内容已更新，请重出后再导出', {
          detail: names.slice(0, 220),
          duration: 7000,
        })
        return
      }
      const allAlerts = Array.isArray(e.data.qualityAlerts) ? e.data.qualityAlerts : []
      // 新短片页不做看片签收，忽略「未看片接受」类提醒；其余真实自动质检提醒交由用户确认一次。
      const nonReview = allAlerts.filter((a) => a.source !== 'video-review')
      if (!nonReview.length) {
        res = await tryCompose(true)
      } else {
        const ok = await confirmDialog({
          title: `导出前提醒：有 ${nonReview.length} 条自动质检提示`,
          description: '这些自动质检提醒需要你知悉。可以继续导出整集，也可以先取消去重出对应分镜。',
          details: nonReview.slice(0, 8).map((a) => ({
            label: toDisplayLabel(a.shotNumber || ''),
            value: String(a.message || '').slice(0, 120),
            tone: 'warn',
          })),
          confirmText: '仍然导出整集',
          cancelText: '先去处理',
          tone: 'warn',
        })
        if (!ok) return
        res = await tryCompose(true)
      }
    }

    await loadCompositions(epId)
    exportConfirmOpen.value = false
    const savedRow = compositions.value.find((x) => String(x.id) === String(res?.composeId)) || compositions.value[0]
    composePreview.value = savedRow
      ? toPreviewModel(savedRow, false)
      : toPreviewModel({
          url: res?.url,
          totalSeconds: res?.totalSeconds,
          segmentCount: res?.segmentCount ?? counts.value.all,
          shotCount: res?.shotCount,
          bgmUsed: res?.bgmUsed || bgmName,
          isPartial: !!res?.isPartial,
          outdatedCount: 0,
          outdatedLabels: [],
        }, false)
    toastSuccess('整集已导出')
  } catch (e) {
    toastError('导出整集失败', { detail: String(e?.message || e) })
  } finally {
    exporting.value = false
  }
}

// ── 已导出记录 ──
const recordViews = computed(() => compositions.value.map((c) => {
  const labels = Array.isArray(c.outdatedLabels) ? c.outdatedLabels.map(toDisplayLabel) : []
  const bgmText = c.bgmUsed || ''
  const metaParts = []
  if (c.segmentCount) metaParts.push(`包含 ${c.segmentCount} 个分镜`)
  if (c.shotCount) metaParts.push(`${c.shotCount} 个镜头`)
  if (bgmText) metaParts.push(`配乐 ${bgmText}`)
  return {
    id: c.id,
    timeText: `${fmtTime(c.created_at)}${c.total_seconds != null ? ` · ${Math.round(Number(c.total_seconds) || 0)}s` : ''}`,
    isPartial: !!c.isPartial,
    outdatedCount: Number(c.outdatedCount) || 0,
    outdatedText: labels.length ? `含旧版分镜（${labels.join('、')}）` : `含旧版分镜（${Number(c.outdatedCount) || 0} 个）`,
    metaText: metaParts.join(' · '),
    url: c.url || '',
    raw: c,
  }
}))

function previewRecord(item) {
  composePreview.value = toPreviewModel(item.raw || item, true)
}

// ── 出片任务弹窗 ──
const ST_MAP = { queued: '排队中', running: '执行中', succeeded: '已完成', failed: '失败', cancelled: '已取消', interrupted: '已中断' }

// 手动批量取消用计数：只统计出片任务（集级 kind='full' 任务 shot_id=0，不算在内）
const queuedJobCount = computed(() => videoJobs.value.filter((j) => Number(j.shotId) > 0 && j.status === 'queued').length)
const runningJobCount = computed(() => videoJobs.value.filter((j) => Number(j.shotId) > 0 && j.status === 'running').length)
const queueHasHistory = computed(() => videoJobs.value.length > 0)
const showCancelBatch = computed(() => pendingSubmitRemaining.value > 0 || queuedJobCount.value > 0)

const queueSub = computed(() => {
  const cc = Number(store.shotDurationLimits?.concurrency) || 1
  return cc <= 1
    ? '队列串行执行，关闭页面不影响服务端队列。'
    : '任务队列按服务端并发执行，关闭页面不影响服务端队列。'
})

const queueViews = computed(() => {
  const bySegId = new Map()
  const byShotId = new Map()
  for (const s of viewSegments.value) {
    if (s.segId != null) bySegId.set(Number(s.segId), s)
    for (const sh of s.shots) byShotId.set(Number(sh.id), s)
  }
  return videoJobs.value.slice(0, 40).map((j) => {
    const segItem = (j.segmentId != null && bySegId.get(Number(j.segmentId))) || byShotId.get(Number(j.shotId)) || null
    const targetCode = segItem ? `分镜 ${segItem.code}` : (j.shotNumber ? `分镜 ${j.shotNumber}` : '分镜')
    const stCls = j.status === 'failed' ? 't-danger' : j.status === 'running' ? 't-brand' : j.status === 'succeeded' ? 't-ok' : ''
    const isActive = j.status === 'queued' || j.status === 'running'
    let failShort = ''
    if (j.status === 'cancelled') failShort = '已取消'
    else if (j.status === 'interrupted') failShort = '已中断'
    else if (j.status === 'failed') failShort = j.failure?.causeLabel || '生成失败'
    const engLabel = getVideoEngine(j.engine)?.label || j.engine || ''
    const pipeLabel = getPromptPipeline(j.pipeline || 'builtin')?.label || '逐镜编译'
    const subParts = []
    if (j.status !== 'succeeded' && failShort) subParts.push(failShort)
    if (isActive && j.phase) subParts.push(j.phase)
    subParts.push(fmtTime(j.createdAt))
    if (j.duration) subParts.push(`${j.duration}s`)
    return {
      id: j.id,
      targetCode,
      statusLabel: ST_MAP[j.status] || j.status || '',
      stCls,
      engLabel,
      pipeLabel,
      pipeBrand: j.pipeline === 'ctxir' || j.pipeline === 'sixseg',
      subLine: subParts.filter(Boolean).join(' · '),
      error: j.error || '',
      isActive,
      runningText: j.status === 'running'
        ? '任务正在云端执行，取消后已产生的云端费用无法退还，成片也不会写回。'
        : '任务还没开始执行，取消后不再生成、不产生费用。',
      raw: j,
    }
  })
})

async function onCancelJob(row) {
  const j = row.raw || row
  if (!j?.id || cancelingIds.has(j.id)) return
  const ok = await confirmDialog({
    title: `取消 ${row.targetCode} 的出片任务？`,
    description: row.runningText || '任务还没开始执行，取消后不再生成、不产生费用。',
    confirmText: '确认取消',
    cancelText: '先不取消',
    tone: 'warn',
  })
  if (!ok) return
  cancelingIds.add(j.id)
  try {
    await api.cancelVideoJob(j.id)
    await loadVideoJobs({ refreshStore: false })
    toastInfo('已提交任务取消')
  } catch (e) {
    toastError('取消任务失败', { detail: String(e?.message || e) })
  } finally {
    cancelingIds.delete(j.id)
  }
}

async function onCancelBatchJobs(includeRunning) {
  const epId = store.currentEpisodeId
  if (!epId || batchCanceling.value) return
  const queued = queuedJobCount.value
  const running = runningJobCount.value
  const ok = await confirmDialog({
    title: includeRunning ? '取消本集全部出片任务？' : '取消本集全部排队的出片任务？',
    description: includeRunning
      ? `将取消排队中 ${queued} 个与执行中 ${running} 个任务。执行中取消只拦成片写回，云端已产生的费用不退。`
      : `将取消排队中的 ${queued} 个任务。排队中任务还没开始执行，取消后不再生成、不产生费用。`,
    confirmText: includeRunning ? '全部取消' : '取消排队任务',
    cancelText: '先不取消',
    tone: 'warn',
  })
  if (!ok) return
  batchCanceling.value = true
  try {
    const r = await api.cancelVideoJobsBatch(epId, includeRunning)
    await loadVideoJobs({ refreshStore: false })
    toastInfo('已提交任务取消', { detail: `已取消 ${Number(r?.cancelled) || 0} 个任务`, duration: 3200 })
  } catch (e) {
    toastError('批量取消失败', { detail: String(e?.message || e) })
  } finally {
    batchCanceling.value = false
  }
}

// ── 生命周期、轮询开关、切集与路由定位 ──
const hasActiveJobs = computed(() => videoJobs.value.some((j) => j.status === 'queued' || j.status === 'running'))
watch(hasActiveJobs, (active) => {
  if (jobsPollTimer) { clearInterval(jobsPollTimer); jobsPollTimer = null }
  if (active) jobsPollTimer = setInterval(() => loadVideoJobs(), 5000)
}, { immediate: true })

watch(queueOpen, (open) => {
  if (queuePollTimer) { clearInterval(queuePollTimer); queuePollTimer = null }
  if (open) {
    loadVideoJobs({ refreshStore: false })
    queuePollTimer = setInterval(() => loadVideoJobs({ refreshStore: false }), 3000)
  }
})

watch(() => store.videoModel, () => { loadStageContext() })

async function loadAll(epId) {
  if (!epId) return
  await loadBgmFiles()
  await Promise.all([
    loadVideoJobs({ refreshStore: false }),
    loadStageContext(epId),
    loadCompositions(epId),
  ])
  await loadBgmState(epId)
}

function resetForEpisode() {
  shotFilter.value = 'all'
  for (const k of Object.keys(pipePicks)) delete pipePicks[k]
  stopBatchSubmit({ silent: true })
  submittingKeys.clear()
  watchKey.value = ''
  bgmOpen.value = false
  exportConfirmOpen.value = false
  composePreview.value = null
  recordsOpen.value = false
  queueOpen.value = false
  toggleSelectMode(false)
  videoJobs.value = []
  prevActiveJobIds = new Set()
  jobsLoadedOnce = false
  stageContext.value = { segments: {} }
  compositions.value = []
  bgmState.mode = 'none'
  bgmState.globalBgm = ''
  bgmState.segBgm = {}
}

async function focusRouteSegment() {
  const segId = Number(route.query.segmentId)
  if (!Number.isInteger(segId) || segId <= 0) return
  shotFilter.value = 'all'
  await nextTick()
  const root = pageRef.value
  const el = root?.querySelector(`[data-segment-id="${CSS.escape(String(segId))}"]`)
  if (el) {
    el.scrollIntoView({ behavior: 'smooth', block: 'center' })
    highlightSegId.value = segId
    if (focusSegTimer) clearTimeout(focusSegTimer)
    focusSegTimer = setTimeout(() => { highlightSegId.value = null }, 2400)
  }
}

watch(() => store.currentEpisodeId, (id, prev) => {
  if (!id || id === prev) return
  resetForEpisode()
  loadAll(id)
  setTimeout(focusRouteSegment, 300)
})
watch(() => route.query.segmentId, () => { nextTick(focusRouteSegment) })

onMounted(() => {
  loadAll(store.currentEpisodeId)
  setTimeout(focusRouteSegment, 350)
})

onBeforeUnmount(() => {
  stopBatchSubmit({ silent: true })
  if (jobsPollTimer) clearInterval(jobsPollTimer)
  if (queuePollTimer) clearInterval(queuePollTimer)
  if (focusSegTimer) clearTimeout(focusSegTimer)
})
</script>

<template>
  <div ref="pageRef" class="video-workbench vd-page" :data-orient="isPortrait ? 'portrait' : 'landscape'">
    <!-- 主工具栏 -->
    <div class="toolbar">
      <div class="tbl">
        <span class="title-main">短片创作</span>
        <div
          class="metric"
          :title="`本集已有 ${counts.done} 个分镜出片，共 ${counts.all} 个分镜。一个分镜生成一条视频，里面包含若干镜头。`"
        >
          <div>
            <span class="metric-num">{{ counts.done }}/{{ counts.all }}</span>
            <span class="t2 text-xs ml-1">分镜已出片</span>
          </div>
          <div class="progress-track"><div class="progress-fill" :style="{ width: progressPct + '%' }"></div></div>
        </div>
      </div>

      <div class="tbr">
        <div class="select-wrap" title="出片引擎（所有分镜共用）">
          <span class="lb">引擎</span>
          <select v-model="store.videoModel" aria-label="出片引擎">
            <option v-for="e in VIDEO_ENGINES" :key="e.value" :value="e.value">{{ e.label }}</option>
          </select>
        </div>
        <PipelineSelect
          :model-value="store.pipeline"
          variant="bar"
          tip-extra="顶部「提示词」是全局默认；未单独选过的分镜都按它出。"
          @update:model-value="(v) => { store.pipeline = v }"
        />
        <button type="button" class="btn btn-line" title="设置整集配乐方式" @click="bgmOpen = true">{{ bgmBtnText }}</button>
        <button type="button" class="btn btn-line vd-records-btn" title="查看已导出的整集视频" @click="recordsOpen = true">已导出 ({{ compositions.length }})</button>
        <button v-if="counts.busy || queueHasHistory" type="button" class="btn btn-line" title="查看出片任务与历史记录" @click="queueOpen = true">{{ counts.busy ? `出片中 ${counts.busy}` : '出片任务' }}</button>
        <button v-if="pendingSubmitRemaining > 0" type="button" class="btn btn-danger-line" title="停止继续提交剩余分镜，已入队任务不受影响" @click="onStopSubmitClick">停止提交（剩余 {{ pendingSubmitRemaining }} 个）</button>
        <button v-if="showCancelBatch" type="button" class="btn btn-danger-line" :disabled="batchCanceling" title="停止提交剩余分镜并取消排队中的任务，执行中的继续出完" @click="onCancelBatchClick">取消批量</button>
        <span class="v-sep"></span>
        <button type="button" class="btn btn-primary" :disabled="mainCta.disabled" @click="onMainCta">{{ mainCta.text }}</button>
      </div>
    </div>

    <!-- 滚动工作区 -->
    <div class="board-scroll">
      <div class="filterbar">
        <div class="f-left">
          <button
            v-for="f in FILTERS"
            :key="f.key"
            type="button"
            class="f-pill"
            :class="{ on: shotFilter === f.key }"
            @click="shotFilter = f.key"
          >{{ f.label }}<span class="cnt">{{ counts[f.key] }}</span></button>
        </div>
        <div class="f-right">
          <template v-if="selectMode">
            <span class="t2 text-xs">已选 {{ selectedSegments.length }} / {{ deletableSegments.length }} 个有成片的分镜</span>
            <button type="button" class="btn btn-sm btn-line" @click="selectAllVisible">全选当前筛选</button>
            <button
              type="button"
              class="btn btn-sm btn-danger-line"
              :disabled="!selectedSegments.length || batchDeleting"
              @click="onBatchDeleteVideos"
            >{{ batchDeleting ? '删除中…' : `删除所选（${selectedSegments.length}）` }}</button>
            <button type="button" class="btn btn-sm btn-line" @click="toggleSelectMode(false)">退出</button>
          </template>
          <button
            v-else
            type="button"
            class="btn btn-sm btn-line"
            :disabled="!deletableSegments.length"
            title="批量删除已出片分镜的成片"
            @click="toggleSelectMode(true)"
          >批量删除成片</button>
        </div>
      </div>

      <main>
        <div v-if="!visibleSegments.length" class="empty-state">
          <template v-if="counts.all">
            <div class="empty-title">这个筛选下没有分镜</div>
            <div class="empty-desc">换一个筛选条件，看看其它分镜。</div>
            <button type="button" class="btn btn-line" @click="shotFilter = 'all'">查看全部 {{ counts.all }} 个分镜</button>
          </template>
          <template v-else>
            <div class="empty-title">这一集还没有可出片的分镜</div>
            <div class="empty-desc">先到分镜页完成分镜脚本并确认，再来这里出片。</div>
            <button type="button" class="btn btn-line" @click="router.push('/storyboard')">去分镜页</button>
          </template>
        </div>

        <div v-else class="seg-grid">
          <VideoSegmentCard
            v-for="seg in visibleSegments"
            :key="seg.key"
            :seg="seg"
            :pipeline-value="pipelineOf(seg)"
            :is-custom-pipeline="isCustomPipeline(seg)"
            :flash="highlightSegId != null && seg.segId != null && Number(highlightSegId) === Number(seg.segId)"
            :select-mode="selectMode"
            :selected="selectedKeys.has(seg.key)"
            :selectable="seg.isOut"
            @action="startGenerate([seg])"
            @watch="openWatch(seg)"
            @toggle-select="toggleSegSelect(seg)"
            @update:pipeline="(v) => setPipelinePick(seg, v)"
          />
        </div>
      </main>
    </div>

    <!-- 看片弹窗 -->
    <VideoWatchModal
      v-if="watchSeg"
      :seg="watchSeg"
      :jobs="watchSeg.jobs"
      :episode-id="store.currentEpisodeId"
      :engine="store.videoModel"
      :cover-url="watchSeg.coverUrl"
      :aspect-ratio="store.aspectRatio"
      :pipeline-value="pipelineOf(watchSeg)"
      :is-custom-pipeline="isCustomPipeline(watchSeg)"
      @close="watchKey = ''"
      @regenerate="onWatchRegenerate"
      @delete-video="onWatchDelete"
      @versions-changed="onVersionsChanged"
      @go-storyboard="onGoStoryboard"
      @update:pipeline="(v) => setPipelinePick(watchSeg, v)"
    />

    <!-- 配乐弹窗 -->
    <VideoBgmModal
      v-if="bgmOpen"
      :mode="bgmState.mode"
      :global-bgm="bgmState.globalBgm"
      :seg-bgm="bgmState.segBgm"
      :bgm-files="bgmFiles"
      :segments="viewSegments"
      :saving="bgmSaving"
      @close="bgmOpen = false"
      @save="saveBgm"
    />

    <!-- 导出确认弹窗 -->
    <VideoModal
      v-if="exportConfirmOpen"
      title="导出整集？"
      :sub="`把已出片的 ${counts.all} 个分镜按顺序拼成一整集，并按当前配乐方式加音乐。`"
      :close-disabled="exporting"
      @close="exportConfirmOpen = false"
    >
      <div class="kv-grid">
        <div class="kv-box"><div class="kv-k">分镜数</div><div class="kv-v">{{ counts.all }} 个</div></div>
        <div class="kv-box"><div class="kv-k">总时长</div><div class="kv-v">约 {{ totalDurationSec }} 秒</div></div>
        <div class="kv-box"><div class="kv-k">配乐方式</div><div class="kv-v">{{ bgmDescText }}</div></div>
        <div class="kv-box"><div class="kv-k">画面规格</div><div class="kv-v">{{ exportRatioText }}</div></div>
      </div>
      <p class="t2" style="font-size: var(--text-sm); line-height: 20px; margin: 0">
        确认后会按当前所有分镜视频现场拼接并生成一份新的整集文件。
      </p>
      <template #foot>
        <button type="button" class="btn btn-line" :disabled="exporting" @click="exportConfirmOpen = false">取消</button>
        <button type="button" class="btn btn-primary btn-lg" :disabled="exporting" @click="runExport">
          {{ exporting ? '正在导出…' : '确认导出' }}
        </button>
      </template>
    </VideoModal>

    <!-- 导出结果预览 / 历史回看 -->
    <VideoModal
      v-if="composePreview"
      :title="composePreview.title"
      :sub="composePreviewSub"
      size="lg"
      body-class="export-video-body"
      @close="composePreview = null"
    >
      <template #top>
        <div v-if="composePreviewWarn" class="export-warn-bar">{{ composePreviewWarn }}</div>
      </template>
      <video
        v-if="composePreview.url"
        controls
        preload="metadata"
        :poster="composePreviewPoster || undefined"
        :src="composePreview.url"
      ></video>
      <template #foot>
        <span class="muted" style="margin-right: auto; font-size: var(--text-xs)">文件保存在本机 uploads/compose 目录，可随时回看或下载。</span>
        <button type="button" class="btn btn-line" @click="composePreview = null">关闭</button>
        <a class="btn btn-primary btn-lg" :href="composePreview.url" download target="_blank" rel="noopener">下载整集</a>
      </template>
    </VideoModal>

    <!-- 已导出记录 -->
    <VideoModal
      v-if="recordsOpen"
      title="已导出的整集"
      sub="每次导出生成一份独立文件，可以回看和下载。"
      @close="recordsOpen = false"
    >
      <template v-if="recordViews.length">
        <div v-for="r in recordViews" :key="r.id" class="list-row">
          <div class="list-main">
            <div class="list-t">
              <span>{{ r.timeText }}</span>
              <span v-if="r.isPartial" class="tag t-warn">部分成片</span>
              <span v-if="r.outdatedCount > 0" class="tag t-danger">{{ r.outdatedText }}</span>
            </div>
            <div v-if="r.metaText" class="list-s">{{ r.metaText }}</div>
          </div>
          <div class="flex gap-2 shrink-0">
            <button type="button" class="btn btn-sm btn-line" @click="previewRecord(r)">预览</button>
            <a class="btn btn-sm btn-line" :href="r.url" download target="_blank" rel="noopener">下载</a>
            <button
              type="button"
              class="btn btn-sm btn-danger-line"
              :disabled="deletingRecordIds.has(r.id)"
              @click="onDeleteRecord(r)"
            >删除</button>
          </div>
        </div>
      </template>
      <div v-else class="empty-state">
        <div class="empty-title">还没有导出过整集</div>
        <div class="empty-desc">全部分镜出片后，点右上角「导出整集」生成一整集视频。</div>
      </div>
      <template #foot>
        <button type="button" class="btn btn-line" @click="recordsOpen = false">关闭</button>
      </template>
    </VideoModal>

    <!-- 出片任务弹窗 -->
    <VideoModal
      v-if="queueOpen"
      title="出片任务"
      :sub="queueSub"
      @close="queueOpen = false"
    >
      <template v-if="queueViews.length">
        <div v-for="q in queueViews" :key="q.id" class="list-row">
          <div class="list-main">
            <div class="list-t">
              <span class="mono">{{ q.targetCode }}</span>
              <span class="tag" :class="q.stCls">{{ q.statusLabel }}</span>
              <span class="tag">{{ q.engLabel }}</span>
              <span class="tag" :class="{ 't-brand': q.pipeBrand }">{{ q.pipeLabel }}</span>
            </div>
            <div class="list-s">{{ q.subLine }}</div>
            <details v-if="q.error" class="mt-1">
              <summary class="hint-sm cursor-pointer">看报错原文</summary>
              <pre class="err-pre">{{ q.error }}</pre>
            </details>
          </div>
          <button
            v-if="q.isActive"
            type="button"
            class="btn btn-sm btn-danger-line"
            :disabled="cancelingIds.has(q.id)"
            @click="onCancelJob(q)"
          >取消</button>
        </div>
      </template>
      <div v-else class="empty-state">
        <div class="empty-title">暂无出片任务</div>
        <div class="empty-desc">点「出片」提交后，这里会显示任务状态。</div>
      </div>
      <template #foot>
        <span class="muted" style="margin-right: auto; font-size: var(--text-xs)">执行中取消只拦成片写回，云端已产生的费用不退</span>
        <button
          v-if="queuedJobCount > 0"
          type="button"
          class="btn btn-danger-line"
          :disabled="batchCanceling"
          @click="onCancelBatchJobs(false)"
        >取消全部排队（{{ queuedJobCount }}）</button>
        <button
          v-if="queuedJobCount + runningJobCount > 0"
          type="button"
          class="btn btn-danger-line"
          :disabled="batchCanceling"
          @click="onCancelBatchJobs(true)"
        >全部取消（含执行中）</button>
        <button type="button" class="btn btn-line" @click="queueOpen = false">关闭</button>
      </template>
    </VideoModal>
  </div>
</template>
