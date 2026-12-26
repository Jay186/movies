<script setup>
import { ref, computed, watch, onMounted, onBeforeUnmount, nextTick } from 'vue'
import { useProjectStore } from '../../stores/project'
import { formatUtc8, formatClock, cleanSceneTitle, aspectRatioValue, shortErrorText, cleanRefLabel } from '../../utils/storyboardWorkbench'
import { useVideoThumbs } from '../../composables/useVideoThumbs'
import { toastInfo } from '../../services/dialog'
import StoryboardModal from './StoryboardModal.vue'

const props = defineProps({
  item: { type: Object, default: null },
  allItems: { type: Array, default: () => [] },
  jobs: { type: Array, default: () => [] },
  segCtx: { type: Object, default: null },
  viewingJobId: { type: [String, Number], default: null },
  selectedShotId: { type: [Number, String], default: null },
  playingAll: { type: Boolean, default: false },
})
const emit = defineEmits([
  'update:viewingJobId', 'update:selectedShotId', 'select-segment',
  'toggle-play-all', 'go-video', 'open-sound', 'open-review',
])
const store = useProjectStore()
const { thumbs, requestThumb } = useVideoThumbs()

// ── 导航与标题 ──
const indexInAll = computed(() => props.allItems.findIndex((x) => x.key === props.item?.key))
const prevItem = computed(() => indexInAll.value > 0 ? props.allItems[indexInAll.value - 1] : null)
const nextItem = computed(() => indexInAll.value >= 0 && indexInAll.value < props.allItems.length - 1 ? props.allItems[indexInAll.value + 1] : null)

const limits = computed(() => ({ min: store.shotDurationLimits?.min ?? 4, max: store.shotDurationLimits?.max ?? 15 }))
const durationSumRounded = computed(() => Math.round((props.item?.durationSum || 0) * 10) / 10)
const outOfRange = computed(() => !!props.item?.shots?.length && (props.item.durationSum < limits.value.min || props.item.durationSum > limits.value.max))
const compText = computed(() => {
  if (!props.item) return ''
  const n = props.item.shots.length
  const base = n > 1 ? `${n} 镜合成 1 条 ${durationSumRounded.value}s` : `单镜分镜 · ${durationSumRounded.value}s`
  return outOfRange.value ? `${base} · 超出 ${limits.value.min}–${limits.value.max}s` : base
})

const REVIEW_META = {
  accepted: { label: '已接受', color: '#4ECB8E' },
  rejected: { label: '需修复', color: '#F0655F' },
  needs_review: { label: '需重核', color: '#E8A33D' },
  pending: { label: '未审核', color: '#8E95A3' },
}
const reviewMeta = computed(() => REVIEW_META[props.item?.videoReviewStatus] || REVIEW_META.pending)

// ── 预览收起与拖拽调高 ──
const stageCollapsed = ref(false)
const videoH = ref(null)
const resizerDragging = ref(false)
const maxStageH = () => Math.min(380, Math.round(window.innerHeight * 0.45))

function onResizerDown(e) {
  e.preventDefault()
  resizerDragging.value = true
  const startY = e.clientY
  const startH = stageBodyRef.value?.getBoundingClientRect().height || 220
  const move = (ev) => {
    videoH.value = Math.round(Math.max(130, Math.min(maxStageH(), startH + (ev.clientY - startY))))
  }
  const up = () => {
    resizerDragging.value = false
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', up)
  }
  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', up)
}
function resetStageHeight() { videoH.value = null }

// ── 播放器 ──
const videoRef = ref(null)
const stageBodyRef = ref(null)
const stageTopRef = ref(null)
const canvasBox = ref({ width: 320, height: 180 })
let ro = null

function updateCanvasBox() {
  const el = stageTopRef.value
  if (!el) return
  const r = el.getBoundingClientRect()
  const availW = Math.max(60, r.width - 4)
  const availH = Math.max(60, r.height - 4)
  const ratio = aspectRatioValue(store.aspectRatio)
  let w = availW
  let h = w / ratio
  if (h > availH) { h = availH; w = h * ratio }
  canvasBox.value = { width: Math.round(w), height: Math.round(h) }
}
const canvasStyle = computed(() => ({ width: `${canvasBox.value.width}px`, height: `${canvasBox.value.height}px` }))

const okJobs = computed(() => props.jobs.filter((j) => j.status === 'succeeded'))
const failJobs = computed(() => props.jobs.filter((j) => j.status !== 'succeeded'))
const currentJob = computed(() =>
  okJobs.value.find((j) => j.resultUrl && j.resultUrl === props.item?.videoUrl) || (props.item?.videoUrl ? okJobs.value[0] : null),
)
const viewingJob = computed(() => okJobs.value.find((j) => String(j.id) === String(props.viewingJobId)) || null)
const isAltView = computed(() => !!(viewingJob.value && viewingJob.value.id !== currentJob.value?.id))
const activeVideoUrl = computed(() => viewingJob.value ? (viewingJob.value.resultUrl || '') : (props.item?.videoUrl || ''))
const missingLocalFile = computed(() => {
  if (!activeVideoUrl.value) return false
  if (viewingJob.value) return viewingJob.value.fileExists === false
  if (currentJob.value) return currentJob.value.fileExists === false
  return false
})
// 没有可播放成片时舞台不画播放器外框（竖屏画幅下外框太窄，文案塞不下会被裁切）
const hasVideo = computed(() => !!activeVideoUrl.value && !videoError.value && !missingLocalFile.value)

const playing = ref(false)
const currentTime = ref(0)
const mediaDuration = ref(0)
const videoError = ref(false)
let pendingSeek = null
let playOnLoad = false

watch(activeVideoUrl, () => {
  playing.value = false
  currentTime.value = 0
  mediaDuration.value = 0
  videoError.value = false
  if (!activeVideoUrl.value) {
    pendingSeek = null
    playOnLoad = false
  } else if (props.playingAll) {
    playOnLoad = true
  }
})

function onLoadedMetadata() {
  const v = videoRef.value
  if (!v) return
  mediaDuration.value = Number(v.duration) || 0
  if (pendingSeek != null) {
    try { v.currentTime = Math.max(0, Math.min(pendingSeek, (mediaDuration.value || 1) - 0.05)) } catch { /* ignore */ }
    pendingSeek = null
  }
  if (playOnLoad) {
    playOnLoad = false
    v.play().catch(() => {})
  }
}
function onTimeUpdate() {
  const v = videoRef.value
  if (!v) return
  currentTime.value = Number(v.currentTime) || 0
  if (!mediaDuration.value && Number(v.duration)) mediaDuration.value = Number(v.duration)
}
function onPlay() { playing.value = true }
function onPause() { playing.value = false }
function onEnded() {
  playing.value = false
  if (props.playingAll) {
    const next = props.allItems.find((x, i) => i > indexInAll.value && x.videoUrl)
    if (next) emit('select-segment', next.segId, { autoPlay: true })
    else emit('toggle-play-all') // 全部播完自动停止连播
  }
}
function onVideoError() {
  if (activeVideoUrl.value) videoError.value = true
  playing.value = false
}
function togglePlay() {
  const v = videoRef.value
  if (!v || !activeVideoUrl.value || videoError.value) return
  if (v.paused) v.play().catch(() => {})
  else v.pause()
}

const relTotal = computed(() => {
  const shots = props.item?.shots || []
  return shots.length ? shots[shots.length - 1].relEnd : (props.item?.durationSum || 0)
})
const totalClock = computed(() => mediaDuration.value || relTotal.value || 0)
const progressPct = computed(() => totalClock.value > 0 ? Math.min(100, (currentTime.value / totalClock.value) * 100) : 0)
const playheadPct = computed(() => relTotal.value > 0 ? Math.min(100, Math.max(0, (currentTime.value / relTotal.value) * 100)) : 0)

const playbackShotIdx = computed(() => {
  const shots = props.item?.shots || []
  if (!shots.length || currentTime.value <= 0) return -1
  const t = currentTime.value
  for (let i = shots.length - 1; i >= 0; i--) {
    if (t >= shots[i].relStart - 0.001) return i
  }
  return 0
})
const selectedShotIndex = computed(() => {
  const shots = props.item?.shots || []
  const idx = shots.findIndex((s) => String(s.id) === String(props.selectedShotId))
  return idx >= 0 ? idx : 0
})

function seekToShot(index, play = false) {
  const shots = props.item?.shots || []
  if (!shots.length) return
  const idx = Math.max(0, Math.min(shots.length - 1, index))
  const sh = shots[idx]
  emit('update:selectedShotId', sh.id)
  const total = mediaDuration.value || relTotal.value
  const target = Math.min(sh.relStart, Math.max(0, total - 0.05))
  const v = videoRef.value
  if (v && activeVideoUrl.value && !videoError.value) {
    if (v.readyState >= 1) {
      try { v.currentTime = target } catch { /* ignore */ }
      currentTime.value = target
      if (play) v.play().catch(() => {})
    } else {
      pendingSeek = target
      if (play) playOnLoad = true
    }
  }
}

// 进度条拖拽 seek
function seekByPointer(e, el) {
  const v = videoRef.value
  if (!v || !totalClock.value) return
  const rect = el.getBoundingClientRect()
  const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)))
  const t = ratio * totalClock.value
  v.currentTime = t
  currentTime.value = t
}
function onProgressDown(e) {
  const el = e.currentTarget
  seekByPointer(e, el)
  const move = (ev) => seekByPointer(ev, el)
  const up = () => {
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', up)
  }
  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', up)
}

// ── 生成历史 ──
const histFilter = ref('ok')
watch(() => props.item?.segId, () => {
  histFilter.value = 'ok'
  pendingSeek = null
  playOnLoad = false
})

watch(() => props.jobs, (list) => {
  for (const j of list) if (j.status === 'succeeded' && j.resultUrl && j.fileExists !== false) requestThumb(j.resultUrl)
}, { immediate: true })

function verNoOf(h) {
  const idx = okJobs.value.findIndex((x) => x.id === h.id)
  return okJobs.value.length - idx
}
const activeHistRowId = computed(() => viewingJob.value ? viewingJob.value.id : (currentJob.value?.id || null))

function timeLabelOf(j) {
  return formatUtc8(j.createdAt)
}
function shortFailReason(j) {
  if (j.status === 'cancelled') return '已取消'
  if (j.failure?.causeLabel) return j.failure.causeLabel
  return shortErrorText(j.error, 16)
}
function failStatusLabel(j) {
  return j.status === 'cancelled' ? '已取消' : j.status === 'interrupted' ? '已中断' : '生成失败'
}

function clickHistJob(j) {
  if (j.status !== 'succeeded') {
    openFailDetail(j)
    return
  }
  const nextViewId = (currentJob.value && j.id === currentJob.value.id) ? null : j.id
  emit('update:viewingJobId', nextViewId)
  stageCollapsed.value = false
  if (nextViewId && h.fileExists === false) {
    toastInfo('正在回看历史备选版（原片已清理）', { detail: '该版原片已不在本地，右侧可查看当次提交的英文提示词。' })
    return
  }
  nextTick(() => {
    pendingSeek = 0
    playOnLoad = true
    const v = videoRef.value
    if (v) {
      try { v.currentTime = 0 } catch { /* ignore */ }
      if (v.readyState >= 1) { pendingSeek = null; v.play().catch(() => {}) }
    }
  })
}
function backToCurrent() {
  emit('update:viewingJobId', null)
  nextTick(() => { pendingSeek = 0; playOnLoad = true; const v = videoRef.value; if (v && v.readyState >= 1) { pendingSeek = null; try { v.currentTime = 0 } catch {} v.play().catch(() => {}) } })
}

// 失败详情弹窗
const failDetailJob = ref(null)
function openFailDetail(j) { failDetailJob.value = j }
async function copyFailError() {
  const j = failDetailJob.value
  if (!j) return
  const text = `${failStatusLabel(j)} · ${timeLabelOf(j)}\n${j.error || '（库内未记录详细错误文本）'}`
  try { await navigator.clipboard.writeText(text); toastInfo('报错原文已复制') } catch { toastInfo('复制失败，请手动选择复制') }
}

// 收起条缩略图
const pcbRefs = computed(() => (props.segCtx?.refs || []).filter((r) => r.imageUrl && r.picNum && !r.masterSubjectNum).slice(0, 5))

// 看片审核按钮放在 stage-head（StageHead 右侧）
watch(stageTopRef, (el, prev) => {
  if (prev && ro) ro.unobserve(prev)
  if (el && window.ResizeObserver) {
    if (!ro) ro = new ResizeObserver(() => updateCanvasBox())
    ro.observe(el)
  }
  nextTick(updateCanvasBox)
}, { immediate: true })
onMounted(() => {
  nextTick(() => requestAnimationFrame(updateCanvasBox))
  window.addEventListener('resize', updateCanvasBox)
})
watch(stageCollapsed, () => nextTick(updateCanvasBox))
watch(videoH, () => nextTick(updateCanvasBox))
watch(() => store.aspectRatio, () => nextTick(() => requestAnimationFrame(updateCanvasBox)))
watch(() => props.item?.key, () => nextTick(() => requestAnimationFrame(updateCanvasBox)))
onBeforeUnmount(() => {
  if (ro) { ro.disconnect(); ro = null }
  window.removeEventListener('resize', updateCanvasBox)
})

function playVideo() {
  stageCollapsed.value = false
  playOnLoad = true
  nextTick(() => {
    const v = videoRef.value
    if (v && activeVideoUrl.value && !videoError.value && !missingLocalFile.value) v.play().catch(() => {})
  })
}

defineExpose({
  seekToShot,
  play: playVideo,
  pause() { playOnLoad = false; videoRef.value?.pause() },
  stopForSwitch() { videoRef.value?.pause(); playing.value = false },
})
</script>

<template>
  <template v-if="item">
    <!-- 中栏头部 StageHead -->
    <div class="stage-head">
      <div class="sh-left">
        <button type="button" class="nav-arrow" :disabled="!prevItem" title="上一个分镜 (←)" @click="prevItem && emit('select-segment', prevItem.segId)">‹</button>
        <div class="sh-title-block">
          <span class="sh-code">分镜 {{ item.code }}</span>
          <span class="sh-scene" :title="item.scene.title">第{{ item.scene.sceneNumber }}场 · {{ cleanSceneTitle(item.scene.title) }}</span>
        </div>
        <button type="button" class="nav-arrow" :disabled="!nextItem" title="下一个分镜 (→)" @click="nextItem && emit('select-segment', nextItem.segId)">›</button>
        <span class="sh-comp" :class="{ err: outOfRange }" :title="outOfRange ? `出片单段时长需在 ${limits.min}–${limits.max}s 之间，请在「短片」页调整分段` : '本分镜合计时长（一次出片生成一条视频）'">{{ compText }}</span>
      </div>
      <div class="sh-actions">
        <button type="button" class="glass-pill" @click="stageCollapsed = !stageCollapsed">{{ stageCollapsed ? '展开预览' : '收起预览' }}</button>
        <span class="v-sep"></span>
        <button type="button" class="btn btn-line btn-sm" title="设置这一整段的环境声音、配乐要求和人物站位" @click="emit('open-sound')">声音与站位</button>
        <button
          v-if="item.videoUrl"
          type="button"
          class="vs-review"
          title="打开看片审核（接受当前版本或标记需修复）"
          @click="emit('open-review')"
        >
          <span class="rdot" :style="{ background: reviewMeta.color }"></span>{{ reviewMeta.label }}
        </button>
      </div>
    </div>

    <!-- 舞台预览区 -->
    <div class="preview-block" :class="{ collapsed: stageCollapsed }">
      <div ref="stageBodyRef" class="stage-body" :style="videoH && !stageCollapsed ? { height: videoH + 'px' } : {}">
        <div class="stage-main">
          <div ref="stageTopRef" class="stage-top">
            <div
              v-if="hasVideo"
              class="video-canvas"
              :class="{ 'is-playing': playing }"
              :style="canvasStyle"
            >
              <video
                v-if="activeVideoUrl && !videoError && !missingLocalFile"
                ref="videoRef"
                :key="activeVideoUrl"
                :src="activeVideoUrl"
                playsinline
                preload="auto"
                @loadedmetadata="onLoadedMetadata"
                @timeupdate="onTimeUpdate"
                @play="onPlay"
                @pause="onPause"
                @ended="onEnded"
                @error="onVideoError"
                @click="togglePlay"
              ></video>

              <div class="vs-top-left" style="flex-wrap:nowrap;gap:4px">
                <span class="vb" :class="isAltView ? 'vb-hist' : 'vb-cur'" :title="`${isAltView ? '历史备选版' : '当前采用版'} · 出片时间 ${timeLabelOf(isAltView ? viewingJob : (currentJob || {}))}`">
                  {{ isAltView ? '历史备选版' : (currentJob ? '当前采用版' : '成片预览') }}
                </span>
                <button v-if="isAltView" type="button" class="glass-pill" style="height:20px;padding:0 6px;font-size:10px" title="回到当前采用版" @click="backToCurrent">回到当前版</button>
                <span
                  v-if="item.videoStale"
                  class="vb vb-stale"
                  title="分镜或声音在出片后改过，当前播放的是旧稿成片；旧片不删，重出后更新"
                >成片过时</span>
                <button
                  v-if="item.videoStale && !isAltView"
                  type="button"
                  class="glass-pill"
                  style="height:20px;padding:0 6px;font-size:10px;white-space:nowrap"
                  title="前往「短片」页重新出片以应用最新修改"
                  @click.stop="emit('go-video')"
                >重出 →</button>
              </div>

              <button type="button" class="vc-bigplay" title="播放 / 暂停" aria-label="播放或暂停" @click.stop="togglePlay">
                <svg class="ic-play" width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13a1 1 0 001.52.85l11-6.5a1 1 0 000-1.7l-11-6.5A1 1 0 008 5.5z" /></svg>
                <svg class="ic-pause" width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="5" width="4" height="14" rx="1" /><rect x="14" y="5" width="4" height="14" rx="1" /></svg>
              </button>

              <div class="vc-controls">
                <button type="button" class="vc-iconbtn" title="播放 / 暂停" aria-label="播放或暂停" @click.stop="togglePlay">
                  <svg class="ic-play" width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13a1 1 0 001.52.85l11-6.5a1 1 0 000-1.7l-11-6.5A1 1 0 008 5.5z" /></svg>
                  <svg class="ic-pause" width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="5" width="4" height="14" rx="1" /><rect x="14" y="5" width="4" height="14" rx="1" /></svg>
                </button>
                <div class="vc-progress" title="点击或拖动定位播放进度" @pointerdown="onProgressDown">
                  <div class="vc-progress-track"><div class="vc-progress-fill" :style="{ width: progressPct + '%' }"></div></div>
                  <div class="vc-progress-knob" :style="{ left: progressPct + '%' }"></div>
                </div>
                <span class="vc-time mono"><b>{{ formatClock(currentTime) }}</b><i> / {{ formatClock(totalClock) }}</i></span>
              </div>

            </div>

            <div v-else class="vs-empty">
              <!-- 无成片：整块舞台居中提示，不再塞进画幅外框（竖屏外框过窄会被裁切） -->
              <div class="vs-empty-text">
                <div class="ve-main">
                  <template v-if="videoError || missingLocalFile">
                    <h4>该版本视频文件已不在本地</h4>
                    <p>本地视频文件已清理或读取失败；当次提交的英文提示词仍可在右侧查看。</p>
                  </template>
                  <template v-else-if="item.isGenerating">
                    <h4>正在生成这条分镜成片…</h4>
                    <p>云端生成中，完成后页面会自动刷新显示成片。</p>
                  </template>
                  <template v-else>
                    <h4>本分镜还没有成片视频</h4>
                    <p>当前共 {{ item.shots.length }} 个镜头、合计 {{ durationSumRounded }}s。可先在下方核对镜头稿与参考图，出片在「短片」页进行。</p>
                  </template>
                </div>
                <div v-if="!videoError && !missingLocalFile && !item.isGenerating" class="ve-actions">
                  <button type="button" class="btn btn-primary btn-sm" @click="emit('go-video')">去短片页出片 →</button>
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- 通栏切点时轴 -->
        <div class="timeline-zone">
          <div class="tl-row">
            <span class="tl-label">切点</span>
            <div class="tl-track" style="position:relative">
              <button
                v-for="(s, i) in item.shots"
                :key="s.id"
                type="button"
                class="tl-block"
                :class="{ cur: s.id === selectedShotId, playing: i === playbackShotIdx }"
                :style="{ flexGrow: Math.max(0.1, Number(s.duration) || 1) }"
                :title="`镜头 ${i + 1}（原镜号 ${s.shotNumber}）：段内 ${s.relStart}s – ${s.relEnd}s，点击定位播放`"
                @click="seekToShot(i, false)"
              >镜头 {{ i + 1 }} · {{ s.duration }}s</button>
              <span v-if="activeVideoUrl && !videoError && !missingLocalFile && playheadPct > 0" class="tl-playhead" :style="{ left: playheadPct + '%' }"></span>
            </div>
            <span class="tl-clock"><b>{{ formatClock(currentTime) }}</b><i> / {{ formatClock(totalClock) }}</i></span>
          </div>
          <div class="tl-ticks">
            <span class="tl-tick" style="left:0%;transform:none">0s</span>
            <span
              v-for="s in item.shots.slice(1)"
              :key="s.id"
              class="tl-tick"
              :style="{ left: ((s.relStart / Math.max(0.01, relTotal)) * 100) + '%' }"
            >{{ s.relStart }}s</span>
            <span class="tl-tick" style="left:100%;transform:translateX(-100%)">{{ durationSumRounded }}s</span>
          </div>
        </div>

        <!-- 右侧 228px 生成历史列 -->
        <aside class="stage-side">
          <section class="side-sec side-history">
            <div class="hb-head">
              <span class="hb-title" title="本分镜历次出片任务（真实 video_jobs 记录）">生成历史</span>
              <div class="hb-tabs">
                <button type="button" :class="{ on: histFilter === 'ok' }" title="成功出片的版本，点击回看该版视频与当次提交稿" @click="histFilter = 'ok'">可用 {{ okJobs.length }}</button>
                <button type="button" :class="{ on: histFilter === 'fail', 'fail-tab': histFilter === 'fail' }" title="失败/取消/中断记录，点击看真实报错原文" @click="histFilter = 'fail'">失败 {{ failJobs.length }}</button>
              </div>
            </div>
            <div class="hb-list">
              <template v-if="histFilter === 'ok'">
                <template v-if="okJobs.length">
                  <button
                    v-for="h in okJobs.slice(0, 80)"
                    :key="h.id"
                    type="button"
                    class="hj-row"
                    :class="{ sel: h.id === activeHistRowId }"
                    :title="`${timeLabelOf(h)} · 引擎 ${h.engine} · 点击回看该版视频与当次真实提交稿`"
                    @click="clickHistJob(h)"
                  >
                    <span class="hj-thumb" :class="{ nofile: !thumbs[h.resultUrl] }">
                      <img v-if="thumbs[h.resultUrl]" :src="thumbs[h.resultUrl]" alt="" />
                      <template v-else>{{ h.resultUrl ? '▣' : '—' }}</template>
                    </span>
                    <span class="hj-badge" :class="h.id === currentJob?.id ? 'cur' : 'hist'">{{ h.id === currentJob?.id ? '当前' : `第${verNoOf(h)}版` }}</span>
                    <span class="hj-time">{{ timeLabelOf(h) }}</span>
                    <span class="hj-dur">{{ h.duration || '' }}s</span>
                  </button>
                </template>
                <div v-else class="hb-empty">{{ jobs.length ? '没有可用版本（可点「失败」页签看失败记录）' : '本分镜还没有出片历史记录' }}</div>
              </template>
              <template v-else>
                <template v-if="failJobs.length">
                  <button
                    v-for="h in failJobs.slice(0, 80)"
                    :key="h.id"
                    type="button"
                    class="hj-row fail"
                    title="点击查看失败详情与真实报错原文"
                    @click="openFailDetail(h)"
                  >
                    <span class="hj-thumb fail">✕</span>
                    <span class="hj-main">
                      <span class="hj-l1">{{ shortFailReason(h) }}</span>
                      <span class="hj-l2">{{ failStatusLabel(h) }} · {{ timeLabelOf(h) }}<template v-if="h.duration"> · {{ h.duration }}s</template></span>
                    </span>
                  </button>
                </template>
                <div v-else class="hb-empty">没有失败记录</div>
              </template>
            </div>
          </section>
        </aside>
      </div>

      <div class="preview-collapsed-bar">
        <div class="pcb-left">
          <span>预览已收起</span>
          <div class="pcb-thumbs">
            <span v-for="r in pcbRefs" :key="r.key" class="pcb-thumb" :title="cleanRefLabel(r.label)">
              <img :src="r.imageUrl" alt="" loading="lazy" />
            </span>
          </div>
          <div class="pcb-hist">
            <span class="pcb-hlabel">历史</span>
            <span
              v-for="h in okJobs.slice(0, 4)"
              :key="h.id"
              class="pcb-hthumb"
              :class="{ cur: h.id === currentJob?.id }"
              :title="`${timeLabelOf(h)}（点击展开并回看）`"
              @click="clickHistJob(h)"
            >
              <img v-if="thumbs[h.resultUrl]" :src="thumbs[h.resultUrl]" alt="" />
              <i v-else>▣</i>
            </span>
            <span v-if="okJobs.length > 4" class="pcb-hmore">+{{ okJobs.length - 4 }}</span>
            <button v-if="failJobs.length" type="button" class="pcb-hfail" @click="stageCollapsed = false; histFilter = 'fail'">失败 {{ failJobs.length }}</button>
          </div>
        </div>
        <button type="button" class="mini-btn" @click="stageCollapsed = false">展开预览 ▾</button>
      </div>
    </div>

    <div
      v-if="!stageCollapsed"
      class="v-resizer"
      :class="{ dragging: resizerDragging }"
      title="拖动调整上方视频区高度 · 双击恢复默认"
      @pointerdown="onResizerDown"
      @dblclick="resetStageHeight"
    ></div>
  </template>

  <!-- 出片失败详情弹窗 -->
  <StoryboardModal
    v-if="failDetailJob"
    title="出片详情（未出成原因）"
    :sub="`分镜 ${item?.code || ''} · ${timeLabelOf(failDetailJob)}`"
    size="lg"
    @close="failDetailJob = null"
  >
    <div class="kv-grid">
      <div><div class="k">状态</div><div style="color:var(--danger)">{{ failStatusLabel(failDetailJob) }}<template v-if="failDetailJob.phase">（{{ failDetailJob.phase }}）</template></div></div>
      <div><div class="k">使用引擎</div><div>{{ failDetailJob.engine || '—' }}</div></div>
      <div><div class="k">提交参数</div><div class="mono">{{ failDetailJob.aspectRatio || store.aspectRatio }} · {{ failDetailJob.duration || '—' }}s · {{ failDetailJob.pipeline }}</div></div>
      <div><div class="k">平台任务 ID</div><div class="mono" style="font-size:11px">{{ failDetailJob.providerTaskId || '未提交到任务平台' }}</div></div>
    </div>
    <template v-if="failDetailJob.failure">
      <div class="issue-card error">
        <div><b>问题分类：</b>{{ failDetailJob.failure.stageLabel }} · {{ failDetailJob.failure.causeLabel }}<span style="color:var(--text-3);margin-left:8px">{{ failDetailJob.failure.retryable ? '（重试可能有效）' : '（盲目重试无效，需先处理原因）' }}</span></div>
        <div v-if="failDetailJob.failure.hint" style="margin-top:5px;color:var(--text-1)"><b>建议怎么做：</b>{{ failDetailJob.failure.hint }}</div>
      </div>
    </template>
    <div class="form-label" style="margin-bottom:6px">真实报错原文（来自 video_jobs.error）</div>
    <div class="mono-pre">{{ failDetailJob.error || '（库内未记录详细错误文本——可能在提交前被预检拦截或任务被取消）' }}</div>
    <template #foot>
      <button type="button" class="btn btn-line" @click="failDetailJob = null">关闭</button>
      <button type="button" class="btn btn-primary" @click="copyFailError">复制报错</button>
    </template>
  </StoryboardModal>
</template>
