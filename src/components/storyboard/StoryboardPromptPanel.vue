<script setup>
import { ref, computed, watch, nextTick, onMounted, onBeforeUnmount } from 'vue'
import { useProjectStore } from '../../stores/project'
import { api } from '../../services/api'
import {
  H3_SEC_META, splitSixSections, parseShotBlocks, tokenizePromptLine, formatUtc8, cleanRefLabel,
} from '../../utils/storyboardWorkbench'
import { toastInfo } from '../../services/dialog'
import StoryboardModal from './StoryboardModal.vue'

const props = defineProps({
  item: { type: Object, default: null },
  segCtx: { type: Object, default: null },
  viewingJob: { type: Object, default: null },
  currentJob: { type: Object, default: null },
  viewingJobId: { type: [String, Number], default: null },
  selectedShotId: { type: [Number, String], default: null },
})
const emit = defineEmits(['select-shot-index', 'open-compare', 'update:viewingJobId'])
const store = useProjectStore()

const promptLang = ref('zh') // 'zh' | 'en'
const enSource = ref('submit') // 'submit' | 'live'
const onlyDetail = ref(false)
const foldedSecs = ref(new Set(['summary:', 'retention_analysis:']))
const activeJump = ref(3)
const scrollRef = ref(null)
const mapOpen = ref(false)

const isAltView = computed(() => !!(props.viewingJob && props.viewingJob.id !== props.currentJob?.id))

// 切到历史备选版时，提示词自动切到该版当次英文提交稿（历史版本只有英文提交稿）
watch(() => props.viewingJobId, (id) => {
  if (id != null && props.viewingJob) {
    promptLang.value = 'en'
    enSource.value = 'submit'
  }
})

// ── 当次提交稿按需读取与缓存 ──
const submitCache = ref({}) // jobId -> { loading, found, prompt, message, chars, error }
const targetJob = computed(() => props.viewingJob || props.currentJob)
const targetJobId = computed(() => targetJob.value?.id || null)

const submitPromises = new Map()
async function ensureSubmitPrompt(jobId) {
  if (!jobId) return null
  if (submitCache.value[jobId] && !submitCache.value[jobId].loading) return submitCache.value[jobId]
  if (submitPromises.has(jobId)) return submitPromises.get(jobId)
  submitCache.value = { ...submitCache.value, [jobId]: { loading: true } }
  const p = (async () => {
    try {
      const r = await api.getVideoJobPrompt(store.currentEpisodeId, jobId)
      const entry = {
        loading: false,
        found: !!r.found,
        prompt: r.prompt || '',
        message: r.message || '',
        createdAt: r.createdAt || '',
        engine: r.engine || '',
      }
      submitCache.value = { ...submitCache.value, [jobId]: entry }
      return entry
    } catch (e) {
      const entry = { loading: false, found: false, error: true, message: e.message || '提交稿读取失败' }
      submitCache.value = { ...submitCache.value, [jobId]: entry }
      return entry
    } finally {
      submitPromises.delete(jobId)
    }
  })()
  submitPromises.set(jobId, p)
  return p
}
watch([promptLang, enSource, targetJobId], ([lang, src, jid]) => {
  if (lang === 'en' && src === 'submit' && jid) ensureSubmitPrompt(jid)
}, { immediate: true })

// ── 实时英文编译（用户显式点击才调 LLM 翻译） ──
const liveBySeg = ref({}) // segId -> { text, loading, error, compiledAt, rev }
const curSegId = computed(() => props.item?.segId || null)
const liveState = computed(() => liveBySeg.value[curSegId.value] || null)
const liveStale = computed(() => !!liveState.value?.text && liveState.value.rev !== store.storyboardRev)

async function runLiveCompile() {
  const segId = curSegId.value
  const epId = store.currentEpisodeId
  if (!segId || !epId || liveState.value?.loading) return
  liveBySeg.value = {
    ...liveBySeg.value,
    [segId]: { ...(liveState.value || {}), loading: true, error: '' },
  }
  try {
    const r = await api.previewSegmentVideoPrompt(epId, segId, { engine: store.videoModel })
    liveBySeg.value = {
      ...liveBySeg.value,
      [segId]: { text: r.english || '', loading: false, error: '', compiledAt: r.compiledAt || new Date().toISOString(), rev: store.storyboardRev },
    }
    enSource.value = 'live'
    promptLang.value = 'en'
  } catch (e) {
    liveBySeg.value = {
      ...liveBySeg.value,
      [segId]: { ...(liveState.value || {}), text: '', loading: false, error: e.message || '实时编译失败' },
    }
  }
}

// ── 当前展示文本与来源说明 ──
const submitEntry = computed(() => (targetJobId.value ? submitCache.value[targetJobId.value] : null))

const currentText = computed(() => {
  if (promptLang.value === 'zh') return props.segCtx?.promptZh || ''
  if (enSource.value === 'live') return liveState.value?.text || ''
  return submitEntry.value?.found ? submitEntry.value.prompt : ''
})

const sourceTagText = computed(() => {
  if (promptLang.value === 'zh') {
    if (props.segCtx?.promptZhError) return '中文对照生成失败'
    return '当前稿中文对照 · 实时同步'
  }
  if (enSource.value === 'live') {
    if (liveState.value?.loading) return '正在现场编译英文…'
    if (liveState.value?.text) return `${liveStale.value ? '现场编译预览（稿已改）' : '现场编译预览'} · ${formatUtc8(liveState.value.compiledAt, { withYear: true }).slice(5)}`
    return '当前稿实时编译（待生成）'
  }
  if (!targetJob.value) return '暂无成功出片的提交稿'
  if (!submitEntry.value || submitEntry.value.loading) return '正在读取提交归档…'
  if (submitEntry.value.found) return `${isAltView.value ? '历史备选版提交稿' : '当前采用版提交稿'} · ${formatUtc8(submitEntry.value.createdAt)}`
  return '无当次提交留痕'
})

const parsed = computed(() => parseShotBlocks(currentText.value, props.item?.shots?.length || 0))
const selectedIndexInSeg = computed(() => {
  const shots = props.item?.shots || []
  const i = shots.findIndex((s) => String(s.id) === String(props.selectedShotId))
  return i >= 0 ? i : 0
})
const orderIdxs = computed(() => (onlyDetail.value ? [3] : [0, 1, 2, 3, 4, 5]))

function tokClass(kind) {
  if (kind === 'subject') return 'tok tok-subj'
  if (kind === 'pic') return 'tok tok-pic'
  if (kind === 'aud') return 'tok tok-aud'
  if (kind === 'dlg') return 'tok tok-dlg'
  if (kind === 'shot') return 'tok'
  return ''
}
function lineTokens(line) { return tokenizePromptLine(line) }
function bodyLines(body) { return String(body || '').split('\n') }

function toggleSec(h) {
  const s = new Set(foldedSecs.value)
  if (s.has(h)) s.delete(h)
  else s.add(h)
  foldedSecs.value = s
}
function setJump(i) {
  activeJump.value = i
  foldedSecs.value = (() => { const s = new Set(foldedSecs.value); s.delete(H3_SEC_META[i].h); return s })()
  nextTick(() => scrollToSectionEl(i))
}
function scrollToSectionEl(i) {
  const root = scrollRef.value
  if (!root) return
  const el = root.querySelector(`[data-sec-idx="${i}"]`)
  if (!el) { root.scrollTop = 0; return }
  const rRoot = root.getBoundingClientRect()
  const rEl = el.getBoundingClientRect()
  root.scrollTo({ top: Math.max(0, rEl.top - rRoot.top + root.scrollTop - 6), behavior: 'smooth' })
}
function scrollToShotBlock(index) {
  const idx = Math.max(0, Math.min((props.item?.shots?.length || 1) - 1, index))
  if (promptLang.value !== 'zh' && !currentText.value) return
  nextTick(() => {
    const root = scrollRef.value
    if (!root) return
    let el = root.querySelector(`[data-hsi="${idx}"]`)
    if (!el) {
      // 目标块不在当前文本里（例如英文为空或切分回退）→ 确保 detailed_description 展开
      foldedSecs.value = (() => { const s = new Set(foldedSecs.value); s.delete('detailed_description:'); return s })()
      nextTick(() => { root.querySelector(`[data-hsi="${idx}"]`)?.scrollIntoView({ block: 'center' }) })
      return
    }
    const rRoot = root.getBoundingClientRect()
    const rEl = el.getBoundingClientRect()
    if (rEl.top < rRoot.top + 12 || rEl.bottom > rRoot.bottom - 12) {
      root.scrollTo({ top: Math.max(0, rEl.top - rRoot.top + root.scrollTop - 12), behavior: 'smooth' })
    }
  })
}
watch(selectedIndexInSeg, (idx) => {
  if (currentText.value) scrollToShotBlock(idx)
})
watch(() => props.item?.segId, () => {
  locateSeq += 1
  foldedSecs.value = new Set(['summary:', 'retention_analysis:'])
  activeJump.value = 3
  nextTick(() => { if (!onlyDetail.value) scrollToSectionEl(3); else if (scrollRef.value) scrollRef.value.scrollTop = 0 })
})

// 标签定位（找不到 <Audio N> 于中文稿时自动切英文重找一次；英文当次稿没有该标签再试实时稿）
function findTokenEl(type, num) {
  const root = scrollRef.value
  if (!root) return null
  const sel = type === 'subject' ? '.tok-subj' : type === 'pic' ? '.tok-pic' : '.tok-aud'
  return [...root.querySelectorAll(sel)].find((el) => Number(el.dataset.num) === Number(num)) || null
}
function normalizeTagType(t) {
  if (t === 'subject' || t === 'subj') return 'subject'
  if (t === 'pic' || t === 'picture') return 'pic'
  return 'aud'
}
function flashEl(el) {
  if (!el || !el.animate) return
  const target = el.closest('.h3-line') || el.closest('.h3-shot') || el
  target.animate(
    [{ backgroundColor: 'rgba(200,245,66,0.26)', boxShadow: 'inset 0 0 0 1px rgba(200,245,66,0.45)' }, { backgroundColor: 'rgba(200,245,66,0)', boxShadow: 'none' }],
    { duration: 1800, easing: 'ease-out' },
  )
}
// 定位纪律：只查已有文本（当前稿或已归档提交稿），归档在加载就真实等待它返回；
// 绝不因找不到标签自动触发实时编译 LLM（实时编译只能由用户显式点「生成实时编译预览」启动）。
let locateSeq = 0
async function locateTag({ type, num } = {}) {
  if (!type || num == null || !Number(num)) return
  const normType = normalizeTagType(type)
  const tagText = normType === 'subject' ? `<Subject ${num}>` : normType === 'pic' ? `<Picture ${num}>` : `<Audio ${num}>`
  const mySeq = ++locateSeq
  const locSegId = curSegId.value
  const isStale = () => mySeq !== locateSeq || locSegId !== curSegId.value
  onlyDetail.value = false
  const s = new Set(foldedSecs.value)
  s.delete('subject_definitions:')
  s.delete('detailed_description:')
  foldedSecs.value = s
  await nextTick()
  if (isStale()) return

  const tryScrollToHit = () => {
    const hit = findTokenEl(normType, num)
    if (!hit || !scrollRef.value) return false
    const root = scrollRef.value
    const rRoot = root.getBoundingClientRect()
    const rEl = hit.getBoundingClientRect()
    root.scrollTo({ top: Math.max(0, rEl.top - rRoot.top + root.scrollTop - 90), behavior: 'smooth' })
    flashEl(hit)
    return true
  }
  if (tryScrollToHit()) return

  promptLang.value = 'en'
  enSource.value = 'submit'
  if (targetJobId.value) await ensureSubmitPrompt(targetJobId.value)
  await nextTick()
  if (isStale()) return
  if (tryScrollToHit()) return

  toastInfo(`当次提交稿里没找到 ${tagText}`, {
    detail: '历史版本的标签编号可能与当前参考包不同。要看当前稿标签位置，可在上方切到「实时编译稿」并手动点「生成实时编译预览」。',
  })
  scrollToSectionEl(normType === 'pic' ? 3 : 0)
}
function onTagClick(t) {
  if (t.kind === 'subject' && t.num) locateTag({ type: 'subject', num: t.num })
  else if (t.kind === 'pic' && t.num) locateTag({ type: 'pic', num: t.num })
  else if (t.kind === 'aud' && t.num) locateTag({ type: 'aud', num: t.num })
}

async function copyCurrent() {
  if (!currentText.value) { toastInfo('当前没有可复制的提示词文本'); return }
  try { await navigator.clipboard.writeText(currentText.value); toastInfo('提示词已复制到剪贴板') }
  catch { toastInfo('复制失败，请手动全选复制') }
}

// 切换集清空英文归档缓存与实时编译缓存
watch(() => store.currentEpisodeId, () => {
  submitCache.value = {}
  submitPromises.clear()
  liveBySeg.value = {}
  promptLang.value = 'zh'
  enSource.value = 'submit'
  onlyDetail.value = false
})

onMounted(() => nextTick(() => { if (!onlyDetail.value) scrollToSectionEl(3) }))

defineExpose({ locateTag, scrollToShotBlock })
</script>

<template>
  <aside class="right-panel">
    <div class="prompt-head">
      <div class="ph-tabs-row">
        <span class="ph-title">出片提示词</span>
        <div class="mini-seg">
          <button type="button" :class="{ on: promptLang === 'zh' }" @click="promptLang = 'zh'">中文对照</button>
          <button type="button" :class="{ on: promptLang === 'en' }" @click="promptLang = 'en'">English</button>
        </div>
        <div class="ph-tools">
          <button type="button" class="mini-btn" title="左右并排对照本场剧本原文与镜头稿" :disabled="!item" @click="emit('open-compare')">对照剧本</button>
          <button type="button" class="mini-btn" title="复制当前显示的提示词全文" @click="copyCurrent">复制</button>
        </div>
      </div>

      <div class="ph-subbar" style="flex-wrap:wrap;gap:6px">
        <span class="source-tag" :class="{ hist: isAltView || (promptLang === 'en' && enSource === 'live') }">
          {{ sourceTagText }}{{ currentText ? ` · ${currentText.length} 字符` : '' }}
        </span>

        <template v-if="promptLang === 'en'">
          <div class="mini-seg" style="margin-left:auto">
            <button type="button" :class="{ on: enSource === 'submit' }" title="该次出片提交时归档的真实英文稿（零模型调用）" @click="enSource = 'submit'">当次提交稿</button>
            <button type="button" :class="{ on: enSource === 'live' }" title="按当前最新中文稿现场编译英文（首次需文本模型翻译）" @click="enSource = 'live'">实时编译稿</button>
          </div>
        </template>
        <label v-else class="mini-check ml-auto"><input type="checkbox" v-model="onlyDetail" />只看详细描述</label>
      </div>
      <div v-if="promptLang === 'en'" class="ph-subbar" style="min-height:26px;padding-top:0">
        <label class="mini-check" style="margin-left:auto"><input type="checkbox" v-model="onlyDetail" />只看详细描述</label>
      </div>

      <div class="h3-jumpbar">
        <button
          v-for="(m, i) in H3_SEC_META"
          :key="m.h"
          type="button"
          class="jchip"
          :class="{ cur: activeJump === i }"
          @click="setJump(i)"
        ><span class="jn">0{{ i + 1 }}</span>{{ m.short }}</button>
        <button type="button" class="jchip h3-map-btn ml-auto" title="查看 Subject / Picture / Audio 槽位与资产对照表" @click="mapOpen = true">对照表</button>
      </div>
    </div>

    <div ref="scrollRef" class="prompt-scroll">
      <!-- 提示条：全部按真实数据口径告知，不做「保存后自动重编英文」的假承诺 -->
      <div v-if="item?.videoStale" class="prompt-banner">
        这段稿子或声音在出片后改过：视频与「当次提交稿」都是出片当时的版本。「中文对照」反映当前最新稿子；英文最新效果需点「生成实时编译预览」。
      </div>
      <div v-if="isAltView && promptLang === 'zh'" class="prompt-banner" style="display:flex;align-items:center;gap:8px">
        <span style="flex:1">正在回看历史备选版：历史版本只保存当次英文提交稿，下方中文为当前稿对照。</span>
        <button type="button" class="btn btn-xs btn-line btn-warn-line" @click="promptLang = 'en'; enSource = 'submit'">看该版英文稿</button>
      </div>
      <div v-if="isAltView && promptLang === 'en' && enSource === 'live'" class="prompt-banner">
        当前显示的是<b>最新稿</b>的现场编译英文，不是所回看历史版本的出片原稿。要对照该版视频，请切回「当次提交稿」。
      </div>

      <!-- 空态 / 加载态 -->
      <div v-if="!item" class="prompt-empty-box">左侧还没有选中的分镜。</div>
      <template v-else-if="!currentText">
        <!-- 中文失败或空 -->
        <div v-if="promptLang === 'zh'" class="prompt-empty-box">
          {{ segCtx?.promptZhError ? `中文对照生成失败：${segCtx.promptZhError}` : '本段暂无中文对照稿。' }}
          <div><button type="button" class="btn btn-line btn-sm" @click="promptLang = 'en'">切到 English 查看</button></div>
        </div>
        <!-- 英文：当次提交稿加载中 -->
        <div v-else-if="enSource === 'submit' && submitEntry?.loading" class="prompt-empty-box">正在读取该任务的提交归档…</div>
        <!-- 英文：当次提交稿缺失（诚实空态，绝不拿别的任务的稿子顶替） -->
        <div v-else-if="enSource === 'submit'" class="prompt-empty-box">
          <template v-if="!targetJob">
            本分镜还没有成功出片的任务，因此没有「当次提交英文稿」。
          </template>
          <template v-else>
            {{ submitEntry?.message || '该任务没有可读取的提交留痕。' }}
          </template>
          <p style="margin-top:8px;font-size:11.5px;color:var(--text-3)">
            英文不会自动重编：每次出片才会产生一份归档。如需看当前稿子的英文提示词，可手动点下方按钮现场编译（首次或改稿后需调文本模型翻译，约 10–90 秒，不扣视频积分）。
          </p>
          <div>
            <button type="button" class="btn btn-primary btn-sm" :disabled="liveState?.loading" @click="runLiveCompile">
              {{ liveState?.loading ? '现场编译中…' : '生成实时编译预览' }}
            </button>
            <button type="button" class="btn btn-line btn-sm" @click="promptLang = 'zh'">看中文对照</button>
          </div>
          <div v-if="liveState?.error" style="margin-top:10px;color:var(--danger)">上次实时编译失败：{{ liveState.error }}</div>
        </div>
        <!-- 英文：实时编译稿未生成 / 编译中 / 失败 -->
        <div v-else class="prompt-empty-box">
          <p v-if="liveState?.loading">正在按当前最新稿子编译英文提示词，首次翻译约需 10–90 秒，请稍候…（不会扣视频积分）</p>
          <template v-else>
            <p>尚未生成「实时编译稿」。它将调用文本模型把当前最新中文稿翻译成英文（首次或改稿后约 10–90 秒，不扣视频积分，结果仅在本页面临时查看）。</p>
            <div v-if="liveState?.error" style="margin:10px 0;color:var(--danger)">编译失败：{{ liveState.error }}</div>
            <div>
              <button type="button" class="btn btn-primary btn-sm" @click="runLiveCompile">{{ liveState?.error ? '重试实时编译' : '生成实时编译预览' }}</button>
              <button type="button" class="btn btn-line btn-sm" @click="enSource = 'submit'">看当次提交稿</button>
            </div>
          </template>
        </div>
      </template>

      <!-- 六段正文 -->
      <template v-else>
        <div v-if="promptLang === 'en' && enSource === 'live' && liveStale" class="prompt-banner" style="display:flex;align-items:center;gap:8px">
          <span style="flex:1">这份实时编译稿生成后又改过稿子，可能已不对应最新内容。</span>
          <button type="button" class="btn btn-xs btn-line" :disabled="liveState?.loading" @click="runLiveCompile">重新编译</button>
        </div>

        <section
          v-for="si in orderIdxs"
          :key="H3_SEC_META[si].h"
          class="h3-sec"
          :data-sec-idx="si"
        >
          <div class="h3-sec-head" @click="toggleSec(H3_SEC_META[si].h)">
            <span class="h3-num">{{ si + 1 }}</span>
            <span class="h3-ename">{{ H3_SEC_META[si].h }}</span>
            <span class="h3-cname">{{ H3_SEC_META[si].zh }}</span>
            <span class="h3-meta">
              <span>{{ (parsed.six[H3_SEC_META[si].h]?.body || '').length }} 字符</span>
              <span class="h3-caret">{{ foldedSecs.has(H3_SEC_META[si].h) ? '▸' : '▾' }}</span>
            </span>
          </div>
          <div class="h3-sec-body" :class="{ folded: foldedSecs.has(H3_SEC_META[si].h), 'zh-font': promptLang === 'zh' }">
            <template v-if="si === 3">
              <div v-if="parsed.preamble" class="h3-pre">
                <div v-for="(ln, li) in bodyLines(parsed.preamble)" :key="li">
                  <span v-for="(t, ti) in lineTokens(ln)" :key="ti" :class="tokClass(t.kind)" :data-num="t.num || undefined" @click="onTagClick(t)">{{ t.text }}</span>
                </div>
              </div>
              <div
                v-for="(blk, bi) in parsed.blocks"
                :key="bi"
                class="h3-shot"
                :class="{ cur: bi === selectedIndexInSeg }"
                :data-hsi="bi"
              >
                <div class="h3-shot-tag" title="选中本镜头并同步左侧画面定位" @click="emit('select-shot-index', bi)">[Shot {{ bi + 1 }}] · 镜头 {{ bi + 1 }}</div>
                <div class="h3-shot-txt">
                  <div v-for="(ln, li) in bodyLines(blk)" :key="li" style="min-height:1.5em">
                    <span v-for="(t, ti) in lineTokens(ln)" :key="ti" :class="tokClass(t.kind)" :data-num="t.num || undefined" @click="onTagClick(t)">{{ t.text }}</span>
                  </div>
                </div>
              </div>
            </template>
            <template v-else>
              <div
                v-for="(ln, li) in (parsed.six[H3_SEC_META[si].h]?.body ? bodyLines(parsed.six[H3_SEC_META[si].h].body) : ['（本段无内容 / N/A）'])"
                :key="li"
                class="h3-line"
                :class="{ 'subj-line': /^<Subject \d+>/.test(ln.trim()) }"
              >
                <span v-for="(t, ti) in lineTokens(ln || ' ')" :key="ti" :class="tokClass(t.kind)" :data-num="t.num || undefined" @click="onTagClick(t)">{{ t.text }}</span>
              </div>
            </template>
          </div>
        </section>
      </template>
    </div>

    <!-- Subject / Picture / Audio 对照表弹窗 -->
    <StoryboardModal
      v-if="mapOpen && segCtx"
      title="主体、参考图与音色槽位对照"
      :sub="`分镜 ${item.code} · 数据来自出片编译器同源参考包（与真实提交编号一致）`"
      size="lg"
      @close="mapOpen = false"
    >
      <table style="width:100%;border-collapse:collapse;font-size:12px;margin-bottom:16px">
        <thead>
          <tr style="color:var(--text-3);text-align:left">
            <th style="padding:8px;border-bottom:1px solid var(--line)">主体标签</th>
            <th style="padding:8px;border-bottom:1px solid var(--line)">参考图槽</th>
            <th style="padding:8px;border-bottom:1px solid var(--line)">资产</th>
            <th style="padding:8px;border-bottom:1px solid var(--line)">出现镜次</th>
            <th style="padding:8px;border-bottom:1px solid var(--line)">定位</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="r in segCtx.refs" :key="r.key">
            <td class="mono" style="padding:7px 8px;border-bottom:1px solid var(--line)">
              <span v-if="r.subjectNum" style="color:var(--accent)">&lt;Subject {{ r.subjectNum }}&gt;</span>
              <span v-else class="muted">{{ r.kind === 'continuity' ? '尾帧承接锚' : `补充图(归 Subject ${r.masterSubjectNum})` }}</span>
            </td>
            <td class="mono" style="padding:7px 8px;border-bottom:1px solid var(--line)">{{ r.picNum ? `<Picture ${r.picNum}>` : '文字参考' }}</td>
            <td style="padding:7px 8px;border-bottom:1px solid var(--line)">
              <div style="display:flex;align-items:center;gap:7px">
                <img v-if="r.imageUrl" :src="r.imageUrl" alt="" style="width:32px;height:20px;object-fit:cover;border-radius:3px" />
                <span>{{ cleanRefLabel(r.label) }}</span>
              </div>
            </td>
            <td class="mono" style="padding:7px 8px;border-bottom:1px solid var(--line);font-size:11px">
              {{ r.appear?.length ? r.appear.map((k) => `镜头${k}`).join('、') : (r.kind === 'continuity' ? '段首承接' : '—') }}
            </td>
            <td style="padding:7px 8px;border-bottom:1px solid var(--line)">
              <button
                type="button"
                class="mini-btn"
                @click="mapOpen = false; locateTag(r.subjectNum ? { type: 'subject', num: r.subjectNum } : { type: 'pic', num: r.picNum })"
              >定位</button>
            </td>
          </tr>
          <tr v-if="!segCtx.refs?.length">
            <td colspan="5" style="padding:14px;color:var(--text-3)">本段未收集到参考主体。</td>
          </tr>
        </tbody>
      </table>

      <template v-if="segCtx.audioRefs?.length">
        <div style="font-weight:600;font-size:12.5px;margin-bottom:8px">音色参考槽（&lt;Audio K&gt; 按本段说话先后编号）</div>
        <table style="width:100%;border-collapse:collapse;font-size:12px">
          <thead>
            <tr style="color:var(--text-3);text-align:left">
              <th style="padding:8px;border-bottom:1px solid var(--line)">音色标签</th>
              <th style="padding:8px;border-bottom:1px solid var(--line)">角色</th>
              <th style="padding:8px;border-bottom:1px solid var(--line)">绑定主体</th>
              <th style="padding:8px;border-bottom:1px solid var(--line)">定位</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="a in segCtx.audioRefs" :key="a.slot">
              <td class="mono" style="padding:7px 8px;border-bottom:1px solid var(--line);color:var(--accent)">&lt;Audio {{ a.slot }}&gt;</td>
              <td style="padding:7px 8px;border-bottom:1px solid var(--line)">{{ a.label }}</td>
              <td class="mono" style="padding:7px 8px;border-bottom:1px solid var(--line)">{{ a.subjectNum ? `<Subject ${a.subjectNum}>` : '画外音色（无图槽）' }}</td>
              <td style="padding:7px 8px;border-bottom:1px solid var(--line)">
                <button type="button" class="mini-btn" @click="mapOpen = false; locateTag({ type: 'aud', num: a.slot })">定位</button>
              </td>
            </tr>
          </tbody>
        </table>
      </template>
      <template #foot>
        <button type="button" class="btn btn-line" @click="mapOpen = false">关闭</button>
      </template>
    </StoryboardModal>
  </aside>
</template>
