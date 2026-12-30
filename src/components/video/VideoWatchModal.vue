<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { api } from '../../services/api'
import { useVideoThumbs } from '../../composables/useVideoThumbs'
import { dialogState, confirmDialog, toastSuccess, toastWarn, toastError } from '../../services/dialog'
import VideoModal from './VideoModal.vue'
import PipelineSelect from './PipelineSelect.vue'
import { aspectRatioShort, fmtTime } from './videoFormat'

const props = defineProps({
  seg: { type: Object, required: true },
  jobs: { type: Array, default: () => [] },
  episodeId: { type: [Number, String], default: null },
  engine: { type: String, default: '' },
  coverUrl: { type: String, default: '' },
  aspectRatio: { type: String, default: '' },
  pipelineValue: { type: String, required: true },
  isCustomPipeline: { type: Boolean, default: false },
})
const emit = defineEmits(['close', 'regenerate', 'delete-video', 'go-storyboard', 'update:pipeline', 'versions-changed'])

const viewingJobId = ref(null)
const promptTab = ref('zh')
const sideTab = ref('versions') // 'versions'（版本与镜头） | 'prompt'（出片提示词）
const promptOpen = computed(() => sideTab.value === 'prompt')

const stageRef = ref(null)
const isFullscreen = ref(false)
const videoMeta = ref(null)

const { thumbs, requestThumb } = useVideoThumbs()
const jobPromptMap = reactive({})
const briefCache = reactive({})
const deletingIds = reactive(new Set())

const okJobs = computed(() => (props.jobs || []).filter((j) => j.status === 'succeeded'))
const currentJob = computed(() =>
  okJobs.value.find((j) => j.resultUrl && j.resultUrl === props.seg.videoUrl) || okJobs.value[0] || null,
)
const viewingJob = computed(() =>
  viewingJobId.value ? okJobs.value.find((j) => j.id === viewingJobId.value) || null : null,
)
const pUrl = computed(() => {
  const vj = viewingJob.value
  if (vj) return vj.fileExists !== false && vj.resultUrl ? vj.resultUrl : ''
  return props.seg.playableUrl || ''
})
const promptJob = computed(() => viewingJob.value || currentJob.value || (props.jobs || [])[0] || null)

const modalTitle = computed(() => `看片 · 分镜 ${props.seg.code}`)
const sceneLabel = computed(() => {
  const base = `第${props.seg.sceneNumber}场`
  const t = String(props.seg.sceneTitle || '').trim()
  if (!t) return base
  return t.includes('场') ? t : `${base} · ${t}`
})
const ratioLabel = computed(() => {
  const r = aspectRatioShort(props.aspectRatio)
  return r && r !== '—' ? r : ''
})
const isPortraitOrient = computed(() => {
  if (videoMeta.value) return videoMeta.value.w < videoMeta.value.h
  return String(props.aspectRatio || '').includes('9:16')
})
const thumbRatioStyle = computed(() => ({ aspectRatio: isPortraitOrient.value ? '9 / 16' : '16 / 9' }))
const resLabel = computed(() => (videoMeta.value ? `${videoMeta.value.w} × ${videoMeta.value.h}` : ''))
const videoPoster = computed(() => {
  const vj = viewingJob.value
  if (vj) return histThumb(vj) || undefined
  return props.coverUrl || undefined
})
const shotDurationTotal = computed(() =>
  (props.seg.shots || []).reduce((sum, sh) => sum + (Number(sh.duration) || 0), 0) || 1,
)
function shotFlex(sh) {
  return `${Math.max(0.2, Number(sh.duration) || 0) / shotDurationTotal.value} 1 0%`
}

const emptyMedia = computed(() => {
  if (pUrl.value) return null
  if (props.seg.isBusy) {
    return { title: '正在出片中', desc: '完成后可以回到这里看片；右侧可以先看当次提示词。' }
  }
  if (viewingJob.value && viewingJob.value.fileExists === false) {
    return { title: '这个历史版本原文件已清理', desc: '右侧可以查看它的提示词，或回到当前采用版。' }
  }
  if (props.seg.origMissing) {
    return { title: '原片文件已不在本地', desc: '本地视频文件已清理，无法播放；重新出片即可恢复。' }
  }
  if (!props.seg.isOut) {
    return { title: '这个分镜还没出片', desc: '点击「立即出片」按所选提示词生成分镜视频。' }
  }
  return { title: '暂时无法播放这个视频', desc: '本地文件不可用，可以重新出片。' }
})

const banner = computed(() => {
  const vj = viewingJob.value
  if (vj) {
    const suffix = vj.fileExists === false ? '原文件已清理' : '不是当前采用版'
    return { kind: 'hist', tag: '历史回看', text: `${fmtTime(vj.createdAt)} 生成 · ${suffix}`, showBack: true }
  }
  if (props.seg.videoStale && pUrl.value) {
    return { kind: 'stale', tag: '旧版画面', text: '稿子或声音改过，当前片是旧版画面；需要更新可点右上角「重出」', showBack: false }
  }
  return null
})

function isCurJob(j) {
  return !!currentJob.value && currentJob.value.id === j.id
}
function isItemOn(j) {
  return viewingJob.value ? viewingJob.value.id === j.id : isCurJob(j)
}
function histTag(j, idx) {
  const verNo = okJobs.value.length - idx
  const exists = j.fileExists !== false
  return exists ? (isCurJob(j) ? '当前采用' : `第${verNo}版`) : (isCurJob(j) ? '采用·已清理' : '已清理')
}
function histThumb(j) {
  return (j.resultUrl && j.fileExists !== false && thumbs[j.resultUrl]) || props.coverUrl || ''
}

watch(okJobs, (list) => {
  for (const j of list) {
    if (j.resultUrl && j.fileExists !== false) requestThumb(j.resultUrl)
  }
}, { immediate: true })

watch(pUrl, () => { videoMeta.value = null })

function onVideoMeta(e) {
  const v = e.target
  if (v && v.videoWidth && v.videoHeight) videoMeta.value = { w: v.videoWidth, h: v.videoHeight }
}

function pickHist(j) {
  viewingJobId.value = isCurJob(j) ? null : j.id
  if (viewingJobId.value) promptTab.value = 'en'
}

// 采用版以库里真实指向为准：成片被清空（seg.videoUrl 为空）时没有任何版本是采用版，都可删。
function isAdopted(j) {
  return !!props.seg.videoUrl && j.resultUrl === props.seg.videoUrl
}

async function onDeleteVersion(j) {
  if (!j?.id || deletingIds.has(j.id)) return
  const ok = await confirmDialog({
    title: '删除这一版历史视频？',
    description: `只删除 ${fmtTime(j.createdAt)} 生成的这一版：任务记录移除，文件移入本机回收目录（_video_trash）。当前采用版不受影响。`,
    confirmText: '删除这一版',
    cancelText: '先不删',
    tone: 'danger',
  })
  if (!ok) return
  deletingIds.add(j.id)
  try {
    await api.deleteVideoJobVersion(props.episodeId, j.id)
    if (viewingJobId.value === j.id) viewingJobId.value = null
    emit('versions-changed')
    toastSuccess('已删除该历史版本')
  } catch (e) {
    toastError('删除历史版本失败', { detail: String(e?.message || e) })
  } finally {
    deletingIds.delete(j.id)
  }
}

function backToCurrent() {
  viewingJobId.value = null
}

function syncFullscreen() {
  isFullscreen.value = !!document.fullscreenElement
}

async function toggleFullscreen() {
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen()
    } else if (stageRef.value?.requestFullscreen) {
      await stageRef.value.requestFullscreen()
    }
  } catch {
    toastWarn('当前环境不支持全屏播放')
  }
}

function onKeydown(e) {
  if (e.key !== 'f' && e.key !== 'F') return
  if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return
  const t = e.target
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return
  if (dialogState.confirmQueue?.value?.length) return
  e.preventDefault()
  toggleFullscreen()
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown)
  document.addEventListener('fullscreenchange', syncFullscreen)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
  document.removeEventListener('fullscreenchange', syncFullscreen)
})

function ensureJobArchive(job) {
  if (!job || !job.id || jobPromptMap[job.id]?.loading || jobPromptMap[job.id]?.data) return
  jobPromptMap[job.id] = { loading: true, data: null, error: '' }
  api.getVideoJobPrompt(props.episodeId, job.id)
    .then((r) => { jobPromptMap[job.id] = { loading: false, data: r || {}, error: '' } })
    .catch((e) => { jobPromptMap[job.id] = { loading: false, data: null, error: String(e?.message || e) } })
}

function ensureBrief() {
  const sid = props.seg.segId
  if (sid == null) return
  if (briefCache[sid]?.loading || briefCache[sid]?.promptZh) return
  briefCache[sid] = { loading: true, promptZh: '', error: '' }
  api.getSegmentPromptBrief(props.episodeId, sid, props.engine)
    .then((r) => { briefCache[sid] = { loading: false, promptZh: r?.promptZh || '', error: '' } })
    .catch((e) => { briefCache[sid] = { loading: false, promptZh: '', error: String(e?.message || e || '中文简报读取失败') } })
}

watch([promptOpen, promptTab, () => promptJob.value?.id, () => props.seg.segId], () => {
  if (!promptOpen.value) return
  if (promptJob.value) ensureJobArchive(promptJob.value)
  if (promptTab.value === 'zh') ensureBrief()
}, { immediate: true })

const archivedZh = computed(() => {
  const pj = promptJob.value
  if (!pj) return ''
  return String(jobPromptMap[pj.id]?.data?.promptZh || '').trim()
})

const promptHint = computed(() => {
  if (promptTab.value === 'zh') {
    return archivedZh.value ? '该次出片提交时的中文简报（归档）。' : '中文是当前库内稿子对照。'
  }
  if (!promptJob.value) return '这个分镜还没有出片任务。'
  return viewingJob.value ? '正在看所选历史版本自己的提交稿。' : '当前采用版出片时提交的英文稿（归档快照）。'
})

const shotsFallbackZh = computed(() => {
  const list = (props.seg.shots || []).filter((s) => String(s.description || '').trim())
  return list.map((s, i) => `镜头${i + 1}：${s.description}`).join('\n\n')
})

const promptText = computed(() => {
  if (promptTab.value === 'zh') {
    if (archivedZh.value) return archivedZh.value
    const b = props.seg.segId != null ? briefCache[props.seg.segId] : null
    if (b?.promptZh) return b.promptZh
    if (b?.loading && !shotsFallbackZh.value) return '读取中…'
    if (b?.error && !shotsFallbackZh.value) return `读取失败：${b.error}`
    return shotsFallbackZh.value || '（暂无中文对照稿）'
  }
  const pj = promptJob.value
  if (!pj) return '这个分镜还没出片，出片后可在这里查看提交稿。'
  const entry = jobPromptMap[pj.id]
  if (!entry || entry.loading) return '读取中…'
  if (entry.error) return `读取失败：${entry.error}`
  const d = entry.data || {}
  if (d.found && d.prompt) return d.prompt
  return d.message || '该任务没有本地英文提交归档。'
})

async function copyPrompt() {
  const txt = promptText.value || ''
  try {
    if (!navigator.clipboard) throw new Error('clipboard unavailable')
    await navigator.clipboard.writeText(txt)
    toastSuccess('提示词已复制')
  } catch {
    toastWarn('复制受限，请手动选择复制')
  }
}

function onRegenerate() {
  if (props.seg.isBusy) return
  emit('regenerate', { segKey: props.seg.key, pipeline: props.pipelineValue })
}
</script>

<template>
  <VideoModal
    :title="modalTitle"
    size="watch"
    body-class="watch-body"
    @close="emit('close')"
  >
    <template #sub>
      <div class="watch-meta">
        <span class="wm-scene">{{ sceneLabel }}</span>
        <span class="wm-sep">·</span>
        <span class="mono">{{ seg.durationText }}s</span>
        <span class="wm-sep">·</span>
        <span>{{ seg.cutCount }} 个镜头</span>
        <span v-if="ratioLabel" class="wm-chip mono">{{ ratioLabel }}</span>
        <span class="wm-status" :class="seg.statusCls" :title="seg.statusTitle">
          <i class="dot" :style="{ background: seg.statusDot }"></i>{{ seg.statusLabel }}
        </span>
      </div>
    </template>

    <template #headActions>
      <button
        type="button"
        class="btn btn-sm btn-line"
        title="到分镜页修改这个分镜的稿子"
        @click="emit('go-storyboard')"
      >去分镜页修改 →</button>
      <div v-if="!seg.isBusy" class="watch-pipe-group">
        <span class="wpg-label" title="只改当前分镜这一次出片的提示词生成方式；顶部「提示词」是全局默认">提示词</span>
        <PipelineSelect
          :model-value="pipelineValue"
          :picked="isCustomPipeline"
          variant="mini"
          :aria-label="'分镜 ' + seg.code + ' 提示词'"
          tip-extra="顶部「提示词」是全局默认；这个小下拉只改当前分镜这一次，重出立即按它生成。"
          @update:model-value="(v) => emit('update:pipeline', v)"
        />
        <button
          type="button"
          class="btn btn-sm btn-brand-line wpg-btn"
          title="按左侧所选提示词直接重出这个分镜（不弹确认框）"
          @click="onRegenerate"
        >重出</button>
      </div>
    </template>

    <div class="watch-main">
      <div ref="stageRef" class="watch-stage-shell">
        <div v-if="banner" class="watch-banner" :class="'is-' + banner.kind">
          <div class="wb-left">
            <span class="wb-tag">{{ banner.tag }}</span>
            <span>{{ banner.text }}</span>
          </div>
          <button v-if="banner.showBack" type="button" class="btn btn-sm btn-line" @click="backToCurrent">回到当前版</button>
        </div>

        <div class="watch-screen">
          <video
            v-if="pUrl"
            :key="pUrl"
            controls
            playsinline
            preload="metadata"
            :poster="videoPoster"
            :src="pUrl"
            @loadedmetadata="onVideoMeta"
            @dblclick="toggleFullscreen"
          ></video>

          <div v-else class="watch-empty">
            <img v-if="coverUrl" class="we-bg" :src="coverUrl" alt="" />
            <div class="we-card">
              <div class="we-icon">
                <svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2" /><path d="M10 9.5v5l4.5-2.5z" /></svg>
              </div>
              <div class="we-title">{{ emptyMedia?.title }}</div>
              <div class="we-desc">{{ emptyMedia?.desc }}</div>
              <div class="we-actions">
                <button
                  v-if="viewingJob && viewingJob.fileExists === false"
                  type="button"
                  class="btn btn-brand-line"
                  @click="backToCurrent"
                >回到当前版</button>
                <button
                  v-else-if="!seg.isBusy"
                  type="button"
                  class="btn btn-brand-line"
                  @click="onRegenerate"
                >{{ seg.isOut ? '重新出片' : '立即出片' }}</button>
              </div>
            </div>
          </div>

          <div class="stage-top-left">
            <span v-if="viewingJob" class="stage-pill is-hist">历史版本回看</span>
            <span v-else-if="pUrl" class="stage-pill is-cur"><i class="dot"></i>当前采用版</span>
            <span v-if="resLabel && pUrl" class="stage-pill is-res mono">{{ resLabel }}</span>
          </div>

          <button
            v-if="pUrl"
            type="button"
            class="stage-fs-btn"
            :title="isFullscreen ? '退出全屏 (F)' : '全屏看片 (F)，也可双击画面'"
            @click.stop="toggleFullscreen"
          >
            <svg v-if="!isFullscreen" class="ic ic-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3" /></svg>
            <svg v-else class="ic ic-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3v3a2 2 0 0 1-2 2H3m18 0h-3a2 2 0 0 1-2-2V3m0 18v-3a2 2 0 0 1 2-2h3M3 16h3a2 2 0 0 1 2 2v3" /></svg>
            <span>{{ isFullscreen ? '退出全屏' : '全屏看片' }}</span>
          </button>
        </div>
      </div>
    </div>

    <aside class="watch-side">
      <div class="side-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          :aria-selected="sideTab === 'versions'"
          class="side-tab"
          :class="{ on: sideTab === 'versions' }"
          @click="sideTab = 'versions'"
        >
          版本与镜头<span class="tab-cnt mono">{{ okJobs.length }}</span>
        </button>
        <button
          type="button"
          role="tab"
          :aria-selected="sideTab === 'prompt'"
          class="side-tab"
          :class="{ on: sideTab === 'prompt' }"
          @click="sideTab = 'prompt'"
        >
          出片提示词<span v-if="viewingJob" class="tab-dot" title="当前正在回看历史版本"></span>
        </button>
      </div>

      <div v-show="sideTab === 'versions'" class="side-scroll">
        <section class="side-sec">
          <div class="sec-head">
            <span class="sec-title">历史版本</span>
            <span class="sec-sub">{{ okJobs.length ? `成功 ${okJobs.length} 版 · 点击切换` : '暂无成功版本' }}</span>
          </div>

          <div v-if="okJobs.length" class="hist-grid">
            <div
              v-for="(j, idx) in okJobs"
              :key="j.id"
              class="h-card"
              :class="{ on: isItemOn(j) }"
              role="button"
              tabindex="0"
              :title="'回看 ' + fmtTime(j.createdAt) + ' 生成的这一版' + (j.fileExists !== false ? '' : '（原片已清理）')"
              @click="pickHist(j)"
              @keydown.enter.prevent="pickHist(j)"
              @keydown.space.prevent="pickHist(j)"
            >
              <div class="h-thumb" :style="thumbRatioStyle">
                <img v-if="histThumb(j)" :src="histThumb(j)" alt="" loading="lazy" />
                <span class="h-tag" :class="{ 'is-cur': isCurJob(j) && j.fileExists !== false }">{{ histTag(j, idx) }}</span>
                <span v-if="j.duration" class="h-dur mono">{{ j.duration }}s</span>
                <div v-if="j.fileExists === false" class="h-missing">原片已清理</div>
              </div>
              <div class="h-info">
                <span class="mono">{{ fmtTime(j.createdAt) }}</span>
                <span v-if="isItemOn(j)" class="h-on">播放中</span>
              </div>
              <button
                v-if="!isAdopted(j)"
                type="button"
                class="h-del"
                :disabled="deletingIds.has(j.id)"
                title="删除这一版（当前采用版不可删）"
                @click.stop="onDeleteVersion(j)"
              >删除</button>
            </div>
          </div>
          <div v-else class="hist-none">出片成功后，每一版都会留在这里供对比回看。</div>
        </section>

        <section v-if="seg.shots && seg.shots.length" class="side-sec">
          <div class="sec-head">
            <span class="sec-title">镜头构成</span>
            <span class="sec-sub mono">{{ seg.cutCount }} 镜 · {{ seg.durationText }}s</span>
          </div>
          <div class="shot-bar" aria-hidden="true">
            <i
              v-for="(sh, i) in seg.shots"
              :key="i"
              :style="{ flex: shotFlex(sh) }"
              :class="{ alt: i % 2 === 1 }"
            ></i>
          </div>
          <ul class="shot-list">
            <li v-for="(sh, i) in seg.shots" :key="i" class="shot-row">
              <span class="shot-idx mono">{{ i + 1 }}</span>
              <span class="shot-desc" :title="sh.description || ''">{{ sh.description || `镜头 ${i + 1}` }}</span>
              <span class="shot-dur mono">{{ sh.duration }}s</span>
            </li>
          </ul>
        </section>
      </div>

      <div v-show="sideTab === 'prompt'" class="prompt-panel">
        <div class="prompt-toolbar">
          <div class="mini-seg">
            <button type="button" :class="{ on: promptTab === 'zh' }" @click="promptTab = 'zh'">中文对照</button>
            <button type="button" :class="{ on: promptTab === 'en' }" @click="promptTab = 'en'">English 当次稿</button>
          </div>
          <button type="button" class="btn btn-sm btn-line" @click="copyPrompt">复制</button>
        </div>
        <div class="hint-sm prompt-hint">{{ promptHint }}</div>
        <pre class="prompt-pre watch-prompt-pre">{{ promptText }}</pre>
      </div>
    </aside>

    <template #foot>
      <div class="m-foot-left">
        <a v-if="pUrl" class="btn btn-sm btn-line" :href="pUrl" download target="_blank" rel="noopener">
          <svg class="ic ic-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12m0 0 4-4m-4 4-4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" /></svg>
          下载视频
        </a>
        <button
          v-if="seg.hasReal"
          type="button"
          class="btn btn-sm btn-line btn-danger-text"
          @click="emit('delete-video')"
        >删除视频</button>
      </div>
      <span class="watch-kbd-hint">双击画面或按 F 全屏 · Esc 关闭</span>
      <button type="button" class="btn btn-sm btn-line" @click="emit('close')">关闭</button>
    </template>
  </VideoModal>
</template>
