<script setup>
import { ref, computed, watch, onBeforeUnmount } from 'vue'
import { api } from '../services/api'
import { extractDocxScriptText } from '../utils/docxScript'
import { toastSuccess } from '../services/dialog'

const props = defineProps({
  modelValue: { type: Boolean, default: false },
  projectId: { type: Number, default: null },
})
const emit = defineEmits(['update:modelValue', 'imported'])

const inputMode = ref('paste') // paste | file
const pasteText = ref('')
const fileItems = ref([]) // [{ name, text }]
const fileInput = ref(null)
const fileLoading = ref(false)
const keepMusic = ref(false)
const durationMode = ref('natural') // natural | target | maximum
const durationSeconds = ref(90)

const previewData = ref(null)
const loadingPreview = ref(false)
const importing = ref(false)
const errorMsg = ref('')
const localCuts = ref([])
const customTitles = ref({}) // { [sceneStart]: string }
const openingMap = ref({}) // { [sceneStart]: 'continuous'|'gap'|'scene' }
const aliasState = ref([]) // [{ enabled, names, selected, shortCount, longCount }]
const expandedRows = ref({})
const existingEpisodes = ref([])
const userTouchedCuts = ref(false) // 用户手动改过刀口后，maximum 刷新不再强改刀口
const ignoredKeys = ref([]) // 用户标记为「资料，忽略」的行标识（fileIndex:lineNo）
const skipOverMax = ref(false) // 硬上限模式下：只导入合规集，跳过超上限的集

let refreshTimer = null
let reqSeq = 0

const texts = computed(() => {
  if (inputMode.value === 'file') return fileItems.value
  return pasteText.value.trim() ? [{ name: '粘贴文本', text: pasteText.value }] : []
})

const modeLabel = computed(() => ({
  'episode-title': '按「第 N 集」标题切分',
  'redfruit-episode': '按红果场标「集号-场号」的集号切分',
  'multi-file': '按多文件一集一文件切分',
  single: '单份剧本（未识别到集标题，可先作为 1 集，再用「微调刀口」手动拆成多集）',
}[previewData.value?.mode] || ''))

const sortedCuts = computed(() => {
  const total = previewData.value?.scenes?.length || 0
  return [...new Set(localCuts.value.map(Number).filter((n) => Number.isInteger(n) && n > 0 && n < total))].sort((a, b) => a - b)
})

const TIME_JUMP_DETAIL_RE = /(片刻后|片刻以后|稍后|时辰后|小时后|刻钟后|分钟后|天后|次日|翌日|第二天)/

function defaultOpeningFor(start) {
  const scenes = previewData.value?.scenes || []
  if (start <= 0 || !scenes[start]) return 'scene'
  const hit = (previewData.value?.episodes || []).find((ep) => ep.sceneStart === start)
  if (hit?.suggestedOpeningMode) return hit.suggestedOpeningMode
  const prev = scenes[start - 1]
  const cur = scenes[start]
  if (TIME_JUMP_DETAIL_RE.test(prev.timeDetail || '') || TIME_JUMP_DETAIL_RE.test(cur.timeDetail || '')) return 'gap'
  if (prev.location && prev.location === cur.location && prev.time && prev.time === cur.time && prev.time !== '（待补充）' && (prev.timeDetail || '') === (cur.timeDetail || '')) return 'continuous'
  return 'scene'
}

const displayEpisodes = computed(() => {
  if (!previewData.value?.scenes?.length) return []
  const scenes = previewData.value.scenes
  const bounds = [0, ...sortedCuts.value, scenes.length]
  const sec = Number(durationSeconds.value) || 0
  const isMax = durationMode.value === 'maximum' && sec > 0
  const out = []
  for (let k = 0; k < bounds.length - 1; k++) {
    const s = bounds[k]
    const e = bounds[k + 1]
    const list = scenes.slice(s, e)
    const origin = (previewData.value.episodes || []).find((ep) => ep.sceneStart === s)
    const defaultTitle = origin?.title || `第 ${k + 1} 集`
    const title = customTitles.value[s] !== undefined ? customTitles.value[s] : defaultTitle
    const estMin = list.reduce((n, x) => n + (x.estMin || 0), 0)
    const estMax = list.reduce((n, x) => n + (x.estMax || 0), 0)
    const overMax = isMax && estMax > sec
    const importBlockReason = overMax
      ? (list.length === 1
        ? `单场「${list[0]?.location || `第 ${s + 1} 场`}」估算时长已达 ${list[0]?.estMin || 0}~${estMax} 秒，超过上限 ${sec} 秒且场界内不可再切分。请调大上限、改用目标时长或精简该场`
        : `本集估算时长 ${estMin}~${estMax} 秒超过上限 ${sec} 秒，请拆出部分场次或调大上限`)
      : ''
    out.push({
      key: s,
      sceneStart: s,
      sceneEnd: e,
      title,
      defaultTitle,
      sceneCount: list.length,
      estMin,
      estMax,
      overMax,
      importBlockReason,
      firstLocation: list[0]?.location || '',
      lastLine: list[list.length - 1]?.lastLine || '',
      hook: origin?.hook || '',
      openingMode: k === 0 ? 'scene' : (openingMap.value[s] || defaultOpeningFor(s)),
      scenes: list,
      previewText: (durationMode.value === 'target' && sec > 0 ? `目标时长：${sec}秒\n\n` : isMax ? `时长上限：${sec}秒\n\n` : '') + list.map((x) => x.blockText).join('\n\n'),
    })
  }
  return out
})

const unaccountedLines = computed(() => previewData.value?.unaccountedLines || [])
const overMaxEpisodes = computed(() => displayEpisodes.value.filter((e) => e.overMax))
const ignoreKeyOf = (u) => `${u?.fileIndex ?? 0}:${u?.lineNo ?? 0}`
const ignoreLinesPayload = computed(() => ignoredKeys.value.map((k) => {
  const [f, l] = String(k).split(':')
  return { fileIndex: Number(f) || 0, lineNo: Number(l) || 0 }
}))
// 已被用户标记忽略的行：预览重算后它们从「未记账」移入「已剔除」，这里据此展示与恢复。
const ignoredRemovedLines = computed(() => (previewData.value?.removedLines || []).filter((r) => String(r.reason || '').includes('忽略')))
const keptEpisodeCount = computed(() => displayEpisodes.value.filter((e) => !e.overMax || !skipOverMax.value).length)
const hasBlockingImportIssue = computed(() => unaccountedLines.value.length > 0 || previewData.value?.conservationOk === false || (overMaxEpisodes.value.length > 0 && !skipOverMax.value))
const blockingImportMessage = computed(() => {
  if (unaccountedLines.value.length || previewData.value?.conservationOk === false) {
    return (previewData.value?.errors || [])[0] || '有原文行未被切分使用，已阻止导入'
  }
  if (overMaxEpisodes.value.length && !skipOverMax.value) return `${overMaxEpisodes.value.length} 集超过时长硬上限，请先处理标红的集（调大上限、拆出场次、精简剧本，或勾选「跳过超上限的集」）`
  return ''
})

function toggleIgnoreLine(u) {
  const key = ignoreKeyOf(u)
  ignoredKeys.value = ignoredKeys.value.includes(key)
    ? ignoredKeys.value.filter((k) => k !== key)
    : [...ignoredKeys.value, key]
  runPreview({ keepCuts: true })
}
function restoreIgnoredLines() {
  ignoredKeys.value = []
  runPreview({ keepCuts: true })
}

function onDurationModeChange() {
  userTouchedCuts.value = false
  openingMap.value = {}
  runPreview({ keepCuts: false })
}

// 新建剧集时的预计起始集号：优先用后端预览返回的落位信息（单一事实源——「能否复用空白首集」
// 要看剧本正文、分场、分镜三者都为空，前端自己只看正文会与实际不一致）；预览未带时退回本地估算。
const placementInfo = computed(() => {
  const server = previewData.value?.placement
  const list = existingEpisodes.value || []
  const reuse = server
    ? !!server.reuseFirst
    : (list.length === 1 && Number(list[0].episode_number) === 1 && !String(list[0]?.script_content || '').trim())
  const maxNum = server ? (Number(server.maxNumber) || 0) : list.reduce((m, e) => Math.max(m, Number(e.episode_number) || 0), 0)
  const existingCount = server ? (Number(server.existingCount) || 0) : list.length
  const start = server ? (Number(server.startNumber) || 1) : (reuse ? 1 : maxNum + 1)
  const count = keptEpisodeCount.value
  return {
    reuse,
    start,
    existingCount,
    text: !existingCount
      ? `将新建第 1–${count} 集`
      : reuse
        ? `第 1 集为空白集，将直接填入；其余新建第 2–${count} 集`
        : `注意：项目已有剧集，本次将追加为第 ${start}–${start + count - 1} 集（不会覆盖已有第 1–${maxNum} 集）`,
  }
})

// 重复导入提示（不阻断）：本次集名与项目已有集名撞名时提醒，仍按追加处理，不提供覆盖以免误删已出片分镜。
const duplicateTitles = computed(() => {
  const existingTitles = new Set(
    previewData.value?.placement?.existingTitles
    || (existingEpisodes.value || []).map((e) => String(e.title || '').trim()).filter(Boolean)
  )
  if (!existingTitles.size) return []
  return [...new Set(displayEpisodes.value.map((e) => String(e.title || '').trim()).filter((t) => t && existingTitles.has(t)))]
})

function close() {
  if (importing.value) return
  emit('update:modelValue', false)
}

watch(() => props.modelValue, async (v) => {
  if (!v) return
  inputMode.value = 'paste'
  pasteText.value = ''
  fileItems.value = []
  errorMsg.value = ''
  previewData.value = null
  localCuts.value = []
  customTitles.value = {}
  openingMap.value = {}
  aliasState.value = []
  expandedRows.value = {}
  durationMode.value = 'natural'
  durationSeconds.value = 90
  keepMusic.value = false
  userTouchedCuts.value = false
  ignoredKeys.value = []
  skipOverMax.value = false
  if (fileInput.value) fileInput.value.value = ''
  if (props.projectId) {
    try { existingEpisodes.value = await api.getEpisodes(props.projectId) } catch { existingEpisodes.value = [] }
  }
})

onBeforeUnmount(() => { if (refreshTimer) clearTimeout(refreshTimer) })

async function handleFiles(e) {
  const files = Array.from(e.target.files || [])
  if (!files.length) return
  fileLoading.value = true
  errorMsg.value = ''
  try {
    const loaded = []
    for (const f of files) {
      if (/\.docx$/i.test(f.name)) {
        const r = await extractDocxScriptText(f)
        loaded.push({ name: f.name, text: r.text })
      } else {
        loaded.push({ name: f.name, text: await f.text() })
      }
    }
    loaded.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }))
    fileItems.value = loaded
  } catch (err) {
    errorMsg.value = err.message || '文件读取失败'
  } finally {
    fileLoading.value = false
    if (fileInput.value) fileInput.value.value = ''
  }
}

async function runPreview({ keepCuts = true } = {}) {
  if (!texts.value.length) { errorMsg.value = '请先粘贴剧本或选择文件'; return }
  const seq = ++reqSeq
  loadingPreview.value = true
  errorMsg.value = ''
  try {
    const maxAutoPack = durationMode.value === 'maximum' && !userTouchedCuts.value
    const enabledAliasChoices = aliasState.value.filter((a) => a.enabled).map((a) => ({ enabled: true, names: a.names, selected: a.selected }))
    const r = await api.previewScriptSplit({
      texts: texts.value,
      cuts: (keepCuts && !maxAutoPack) ? sortedCuts.value : undefined,
      keepMusic: keepMusic.value,
      durationMode: durationMode.value,
      durationSeconds: Number(durationSeconds.value) || 0,
      aliasChoices: keepCuts ? enabledAliasChoices : undefined,
      ignoreLines: ignoreLinesPayload.value,
      skipOverMax: skipOverMax.value,
    })
    if (seq !== reqSeq) return
    if (!r.scenes?.length) { errorMsg.value = '未识别到有效场次，请检查剧本场标格式（如「1-1 日 内 地点」或「场次1：标题」）'; return }
    previewData.value = r
    const freshStart = !keepCuts || !localCuts.value.length
    if (freshStart || maxAutoPack) {
      localCuts.value = r.cuts
      if (freshStart) {
        customTitles.value = {}
        openingMap.value = {}
        expandedRows.value = {}
        userTouchedCuts.value = false
      }
    }
    aliasState.value = r.aliasSuggestions || []
    if (!r.conservationOk) errorMsg.value = (r.errors || ['剧情守恒校验未通过'])[0]
  } catch (e) {
    if (seq === reqSeq) errorMsg.value = e.message || '解析失败'
  } finally {
    if (seq === reqSeq) loadingPreview.value = false
  }
}

function scheduleRefresh() {
  if (!previewData.value) return
  if (refreshTimer) clearTimeout(refreshTimer)
  refreshTimer = setTimeout(() => runPreview({ keepCuts: true }), 450)
}

function mergeNext(ep) {
  const cutAt = ep.sceneEnd
  userTouchedCuts.value = true
  localCuts.value = localCuts.value.filter((c) => c !== cutAt)
  // 改刀口后重跑预览，刷新新布局下的集名/钩子/校验；刀口被清空时不重跑（否则会被服务端默认刀口覆盖）。
  if (localCuts.value.length) scheduleRefresh()
}

function splitAt(sceneIndex, epStart) {
  if (sceneIndex <= epStart) return
  userTouchedCuts.value = true
  localCuts.value = [...new Set([...localCuts.value, sceneIndex])].sort((a, b) => a - b)
  scheduleRefresh()
}

function resetDefaultCuts() {
  if (!previewData.value) return
  userTouchedCuts.value = false
  if (durationMode.value === 'maximum') { runPreview({ keepCuts: false }); return }
  localCuts.value = [...previewData.value.defaultCuts]
  customTitles.value = {}
  openingMap.value = {}
}

const OPENING_MODE_TEXT = { continuous: '紧接上场（连戏）', gap: '隔了一段时间', scene: '换场/普通开场' }

// 导出切分清单（含每集钩子和切集参考信息；本集钩子只进清单，不写入剧本正文）
function exportSplitSummary() {
  const lines = [`整本导入分集切分清单（共 ${displayEpisodes.value.length} 集，导出时间 ${new Date().toLocaleString()}）`, '']
  displayEpisodes.value.forEach((ep, idx) => {
    lines.push(`预计第 ${placementInfo.value.start + idx} 集｜${ep.title}｜${ep.sceneCount} 场（第 ${ep.sceneStart + 1}–${ep.sceneEnd} 场）｜估时 ${fmtSec(ep.estMin)}~${fmtSec(ep.estMax)}`)
    lines.push(`  首地点：${ep.firstLocation || '—'}｜开场衔接：${OPENING_MODE_TEXT[ep.openingMode] || ep.openingMode}`)
    lines.push(`  本集钩子（切集参考，未写入剧本正文）：${ep.hook || '（无）'}`)
    lines.push('')
  })
  const blob = new Blob(['\ufeff' + lines.join('\n')], { type: 'text/plain;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = '分集切分清单.txt'
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  URL.revokeObjectURL(url)
}

function fmtSec(s) {
  const v = Math.round(Number(s) || 0)
  return v >= 60 ? `${Math.floor(v / 60)}分${v % 60 ? `${v % 60}秒` : ''}` : `${v}秒`
}

async function confirmImport() {
  if (!previewData.value || !displayEpisodes.value.length || importing.value) return
  if (hasBlockingImportIssue.value) { errorMsg.value = blockingImportMessage.value; return }
  importing.value = true
  errorMsg.value = ''
  try {
    const eps = displayEpisodes.value
    const r = await api.importScriptSplit({
      projectId: props.projectId,
      texts: texts.value,
      cuts: sortedCuts.value,
      titles: eps.map((e) => String(e.title || '').trim() || e.defaultTitle),
      openingModes: eps.map((e) => e.openingMode),
      keepMusic: keepMusic.value,
      durationMode: durationMode.value,
      durationSeconds: Number(durationSeconds.value) || 0,
      aliasChoices: aliasState.value.filter((a) => a.enabled).map((a) => ({ enabled: true, names: a.names, selected: a.selected })),
      ignoreLines: ignoreLinesPayload.value,
      skipOverMax: skipOverMax.value,
    })
    const importedCount = Array.isArray(r?.episodes) ? r.episodes.length : 0
    const skippedCount = Number(r?.skippedCount) || 0
    if (importedCount === 0) {
      errorMsg.value = '服务端未导入任何剧集（可能被超限规则全部跳过），请检查后重试'
      return
    }
    toastSuccess(`已生成 ${importedCount} 集剧集，剧本均已确认${skippedCount ? `（另跳过 ${skippedCount} 集超限集）` : ''}`)
    emit('imported', r)
    emit('update:modelValue', false)
  } catch (e) {
    errorMsg.value = e.message || '导入失败，未写入任何剧集'
  } finally {
    importing.value = false
  }
}
</script>

<template>
  <Teleport to="body">
    <div v-if="modelValue" class="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm" @click.self="close">
      <div class="flex max-h-[92vh] w-full max-w-6xl flex-col overflow-hidden rounded-card border border-border bg-bg-secondary shadow-pop" role="dialog" aria-modal="true" aria-label="整本导入分集">
        <header class="flex shrink-0 items-start justify-between gap-4 border-b border-border px-6 py-4">
          <div>
            <h2 class="text-base font-semibold text-text-primary">整本导入分集</h2>
            <p class="mt-1 text-xs text-text-muted">把一整本或多文件剧本切成一集一集正式剧集；台词与动作逐字保留，不改写正文。自动统一人名需你勾选确认。</p>
          </div>
          <button class="h-8 w-8 rounded-control text-text-secondary hover:bg-bg-card hover:text-text-primary" :disabled="importing" aria-label="关闭" @click="close">✕</button>
        </header>

        <div class="min-h-0 flex-1 overflow-y-auto">
          <!-- 参数条（前后两步均可调） -->
          <div class="flex flex-wrap items-center gap-3 border-b border-border bg-bg-primary/40 px-6 py-3 text-xs text-text-secondary">
            <span class="font-medium text-text-primary">每集时长：</span>
            <label class="flex cursor-pointer items-center gap-1.5">
              <input v-model="durationMode" type="radio" value="natural" @change="onDurationModeChange"> 跟着剧情走
            </label>
            <label class="flex cursor-pointer items-center gap-1.5">
              <input v-model="durationMode" type="radio" value="target" @change="onDurationModeChange"> 目标
            </label>
            <label class="flex cursor-pointer items-center gap-1.5">
              <input v-model="durationMode" type="radio" value="maximum" @change="onDurationModeChange"> 最多不超过
            </label>
            <div v-if="durationMode !== 'natural'" class="flex items-center gap-1">
              <input v-model.number="durationSeconds" type="number" min="4" max="600" class="w-20 rounded-control border border-border bg-bg-card px-2 py-1 text-text-primary outline-none focus:border-accent" @input="scheduleRefresh">
              <span>秒（{{ durationMode === 'target' ? '软目标，超了只提醒' : '硬上限：按场自动重切，单场或手动合并超上限会拦截导入' }}）</span>
            </div>
            <label class="ml-2 flex cursor-pointer items-center gap-1.5">
              <input v-model="keepMusic" type="checkbox" @change="scheduleRefresh"> 保留「音乐提示」行作为动作描述
            </label>
          </div>

          <div v-if="errorMsg" class="mx-6 mt-3 rounded-control border border-danger/40 bg-danger/10 px-4 py-2.5 text-xs text-danger">{{ errorMsg }}</div>

          <!-- 第一步：输入原文 -->
          <div v-if="!previewData" class="px-6 py-4">
            <div class="mb-3 flex items-center gap-2">
              <button class="rounded-control px-3 py-1.5 text-xs" :class="inputMode === 'paste' ? 'bg-accent text-black font-medium' : 'border border-border text-text-secondary'" @click="inputMode = 'paste'">粘贴整本</button>
              <button class="rounded-control px-3 py-1.5 text-xs" :class="inputMode === 'file' ? 'bg-accent text-black font-medium' : 'border border-border text-text-secondary'" @click="inputMode = 'file'">上传文件（可多选）</button>
            </div>
            <textarea
              v-if="inputMode === 'paste'"
              v-model="pasteText"
              rows="15"
              class="w-full rounded-control border border-border bg-bg-primary p-3 font-mono text-xs leading-5 text-text-primary outline-none focus:border-accent"
              placeholder="把整本剧本粘贴到这里。支持：
1）带「第1集」「第2集」标题的整本（如 ### 第1集：雪夜验棺）；
2）红果场标带集号（1-1、1-2 … 2-1）；
3）「场次一 / 场次1：标题」或标准「1-1 日 内 地点」格式。"
            ></textarea>
            <div v-else class="rounded-card border border-dashed border-border bg-bg-primary/40 p-6 text-center">
              <input ref="fileInput" type="file" multiple accept=".txt,.md,.markdown,.docx" class="hidden" @change="handleFiles">
              <p class="text-xs text-text-muted">支持 .txt / .md / .docx，一集一个文件或一个文件里含多集均可</p>
              <button class="mt-3 rounded-control border border-accent/50 px-4 py-2 text-xs text-accent hover:bg-accent/10" :disabled="fileLoading" @click="fileInput?.click()">
                {{ fileLoading ? '正在读取…' : '选择剧本文件' }}
              </button>
              <div v-if="fileItems.length" class="mt-4 max-h-52 overflow-y-auto text-left">
                <div v-for="(f, i) in fileItems" :key="f.name + i" class="flex justify-between border-b border-border/50 py-1.5 text-xs text-text-secondary">
                  <span>{{ i + 1 }}. {{ f.name }}</span>
                  <span class="text-text-muted">{{ f.text.length }} 字符</span>
                </div>
              </div>
            </div>
          </div>

          <!-- 第二步：预览与微调 -->
          <div v-else class="px-6 py-4">
            <div class="mb-3 flex flex-wrap items-center justify-between gap-3 rounded-control border border-border bg-bg-card/50 px-4 py-2.5 text-xs">
              <div class="space-y-1">
                <div><span class="text-accent font-medium">识别方式：</span>{{ modeLabel }}</div>
                <div class="text-text-muted">
                  切出 <b class="text-text-primary">{{ displayEpisodes.length }}</b> 集 · 共 {{ previewData.scenes.length }} 场。
                  已剔除 {{ previewData.removedCounts?.music || 0 }} 条音乐提示、{{ previewData.removedCounts?.meta || 0 }} 行集资料/引用（其中本集钩子已作切集参考保留在下方，可导出清单）。
                </div>
                <div :class="placementInfo.reuse || !existingEpisodes.length ? 'text-text-muted' : 'font-medium text-warn'">{{ placementInfo.text }}</div>
              </div>
              <div class="flex flex-wrap gap-2">
                <button class="rounded-control border border-border px-3 py-1.5 text-text-secondary hover:bg-bg-card" :disabled="loadingPreview" @click="previewData = null">返回修改原文</button>
                <button class="rounded-control border border-border px-3 py-1.5 text-text-secondary hover:bg-bg-card" @click="exportSplitSummary">导出切分清单（含钩子）</button>
                <button class="rounded-control border border-border px-3 py-1.5 text-text-secondary hover:bg-bg-card" @click="resetDefaultCuts">恢复自动切分</button>
              </div>
            </div>

            <!-- 拦截与复核提示 -->
            <div v-if="hasBlockingImportIssue" class="mb-3 rounded-control border border-danger/50 bg-danger/10 px-4 py-3 text-xs text-danger">
              <div class="font-semibold">{{ blockingImportMessage }}</div>
              <ul v-if="unaccountedLines.length" class="mt-2 max-h-36 space-y-1 overflow-y-auto pl-1">
                <li v-for="(u, ui) in unaccountedLines.slice(0, 50)" :key="ui" class="flex items-start gap-2">
                  <input type="checkbox" class="mt-0.5 shrink-0" :checked="ignoredKeys.includes(ignoreKeyOf(u))" @change="toggleIgnoreLine(u)">
                  <span>{{ u.fileName || '输入' }} 第 {{ u.lineNo }} 行：{{ u.text }}<span class="text-[11px] opacity-80">（勾选＝这行是资料，忽略它）</span></span>
                </li>
              </ul>
              <div v-if="unaccountedLines.length > 50" class="mt-1 text-[11px]">其余 {{ unaccountedLines.length - 50 }} 行已省略，请先清理原文中的游离段落后再解析</div>
              <ul v-if="overMaxEpisodes.length" class="mt-2 max-h-32 list-disc space-y-1 overflow-y-auto pl-4">
                <li v-for="e in overMaxEpisodes.slice(0, 20)" :key="e.key">预计第 {{ placementInfo.start + displayEpisodes.indexOf(e) }} 集：{{ e.importBlockReason }}</li>
              </ul>
              <label v-if="overMaxEpisodes.length" class="mt-2 flex items-center gap-2">
                <input v-model="skipOverMax" type="checkbox" @change="runPreview({ keepCuts: true })">
                <span>跳过超上限的 {{ overMaxEpisodes.length }} 集，只导入其余 {{ keptEpisodeCount }} 集</span>
              </label>
            </div>
            <div v-if="duplicateTitles.length" class="mb-3 rounded-control border border-warn/40 bg-warn/10 px-4 py-2.5 text-xs text-warn">
              项目里已有同名集：{{ duplicateTitles.slice(0, 8).join('、') }}{{ duplicateTitles.length > 8 ? ' 等' : '' }}。本次仍按追加处理（不会覆盖已有集），若不是有意重复导入，请返回检查。
            </div>
            <div v-if="previewData.multiEpisodeSuspect" class="mb-3 rounded-control border border-warn/40 bg-warn/10 px-4 py-2.5 text-xs text-warn">
              疑似多集未识别：{{ previewData.multiEpisodeSuspect.reason }}。当前按 1 集处理，可展开「刀口/原文」手动拆成多集。
            </div>
            <div v-if="ignoredRemovedLines.length" class="mb-3 rounded-control border border-border bg-bg-primary/40 px-4 py-2 text-xs text-text-secondary">
              已按你的标记忽略 {{ ignoredRemovedLines.length }} 行资料（不进剧本正文）。
              <button class="ml-2 underline hover:text-text-primary" @click="restoreIgnoredLines">恢复为未记账行</button>
            </div>
            <div v-if="previewData.unresolvedMetaScenes?.length" class="mb-3 rounded-control border border-warn/40 bg-warn/10 px-4 py-2.5 text-xs text-warn">
              有 {{ previewData.unresolvedMetaScenes.length }} 场的时段或内外景/地点未能在原文中确认（已标（待补充），不阻断导入，建议导入后到分场面板补全）：
              <span class="text-text-secondary">{{ previewData.unresolvedMetaScenes.slice(0, 5).map(x => x.header).join('；') }}</span>
            </div>
            <details v-if="previewData.compoundScenes?.length" class="mb-3 rounded-control border border-warn/40 bg-warn/5 px-4 py-2.5 text-xs">
              <summary class="cursor-pointer text-warn">有 {{ previewData.compoundScenes.length }} 处跨内外景或多段复合地点已做保字合并（请点开复核内外景）</summary>
              <div class="mt-2 space-y-1.5 text-text-secondary">
                <div v-for="(c, ci) in previewData.compoundScenes" :key="ci" class="leading-5">
                  <div>原稿：{{ c.rawMeta || c.header }}</div>
                  <div class="text-text-muted">处理为：{{ c.header }}（内外景取首段标注，地点文字全部保留；如需调整可在导入后分场面板修改）</div>
                </div>
              </div>
            </details>
            <details v-if="previewData.removedLines?.length" class="mb-3 rounded-control border border-border bg-bg-primary/40 px-4 py-2.5 text-xs">
              <summary class="cursor-pointer text-text-secondary">查看本次明确剔除的行（共 {{ previewData.removedLines.length }} 行，逐行可查去向）</summary>
              <div class="mt-2 max-h-48 space-y-1 overflow-y-auto text-[11px] text-text-muted">
                <div v-for="(r, ri) in previewData.removedLines.slice(0, 300)" :key="ri">[{{ r.reason }}] {{ r.fileName }} 第 {{ r.lineNo }} 行：{{ r.text }}</div>
                <div v-if="previewData.removedLines.length > 300">其余 {{ previewData.removedLines.length - 300 }} 行已省略（计数见上方汇总）</div>
              </div>
            </details>

            <!-- 人名统一核对（可选，默认不合并） -->
            <details v-if="aliasState.length" class="mb-4 rounded-control border border-border bg-bg-primary/40 px-4 py-3">
              <summary class="cursor-pointer text-xs text-text-primary">
                人名统一核对（发现 {{ aliasState.length }} 组「人物行写法 vs 台词叫法」可能指同一人；勾选确认后才合并，默认全部未勾）
              </summary>
              <p class="mt-2 text-[11px] leading-5 text-text-muted">提示：像「番役 / 番役头目」「皇后 / 皇后的人」可能不是同一人，请看清再勾。合并只改「人物」行和说话人标签，台词里说出口的称呼不会改。</p>
              <div class="mt-2 grid max-h-52 grid-cols-1 gap-2 overflow-y-auto md:grid-cols-2">
                <div v-for="(a, i) in aliasState" :key="i" class="flex flex-wrap items-center gap-2 rounded-control border border-border/60 bg-bg-card/40 px-3 py-2 text-xs">
                  <input v-model="a.enabled" type="checkbox" @change="runPreview({ keepCuts: true })">
                  <span class="text-text-secondary">{{ a.names[0] }}（台词 {{ a.shortCount }}）</span>
                  <span class="text-text-muted">↔</span>
                  <span class="text-text-secondary">{{ a.names[1] }}（台词 {{ a.longCount }}）</span>
                  <span class="ml-auto flex items-center gap-1 text-text-muted">
                    统一为
                    <select v-model="a.selected" class="rounded border border-border bg-bg-primary px-1.5 py-0.5 text-text-primary" :disabled="!a.enabled" @change="runPreview({ keepCuts: true })">
                      <option v-for="n in a.names" :key="n" :value="n">{{ n }}</option>
                    </select>
                  </span>
                </div>
              </div>
            </details>

            <div v-if="loadingPreview" class="mb-2 text-xs text-accent">正在更新预览…</div>

            <!-- 分集表 -->
            <div class="overflow-x-auto rounded-card border border-border">
              <table class="w-full text-left text-xs">
                <thead class="bg-bg-card/70 text-text-muted">
                  <tr>
                    <th class="px-3 py-2">预计集号 / 剧名</th>
                    <th class="px-2 py-2">场数</th>
                    <th class="px-2 py-2">估时</th>
                    <th class="px-2 py-2 min-w-[200px]">本集首地点 / 尾句</th>
                    <th class="px-2 py-2">开场衔接</th>
                    <th class="px-2 py-2 text-right">微调</th>
                  </tr>
                </thead>
                <tbody>
                  <template v-for="(ep, idx) in displayEpisodes" :key="ep.key">
                    <tr class="border-t border-border/60 align-top hover:bg-bg-card/20">
                      <td class="px-3 py-2.5">
                        <div class="mb-1 text-[11px] text-text-muted">第 {{ placementInfo.start + idx }} 集</div>
                        <input v-model="customTitles[ep.sceneStart]" :placeholder="ep.defaultTitle" class="w-36 rounded border border-border bg-bg-primary px-2 py-1 text-text-primary outline-none focus:border-accent">
                      </td>
                      <td class="px-2 py-2.5">{{ ep.sceneCount }} 场</td>
                      <td class="px-2 py-2.5 text-text-secondary">
                        <div :class="ep.overMax ? 'font-semibold text-danger' : ''">{{ fmtSec(ep.estMin) }}~{{ fmtSec(ep.estMax) }}</div>
                        <div v-if="ep.overMax" class="mt-0.5 text-[11px] text-danger" :title="ep.importBlockReason">超上限，不可导入</div>
                      </td>
                      <td class="max-w-xs px-2 py-2.5 text-text-secondary">
                        <div class="truncate" :title="ep.firstLocation">首：{{ ep.firstLocation || '—' }}</div>
                        <div class="mt-1 truncate text-text-muted" :title="ep.lastLine">尾：{{ ep.lastLine || '—' }}</div>
                      </td>
                      <td class="px-2 py-2.5">
                        <select v-if="idx > 0" :value="ep.openingMode" class="rounded border border-border bg-bg-primary px-1.5 py-1 text-text-primary" @change="openingMap[ep.sceneStart] = $event.target.value">
                          <option value="scene">换场/普通开场</option>
                          <option value="continuous">紧接上场（连戏）</option>
                          <option value="gap">隔了一段时间</option>
                        </select>
                        <span v-else class="text-text-muted">首集默认</span>
                      </td>
                      <td class="px-2 py-2.5 text-right">
                        <div class="flex justify-end gap-1.5">
                          <button v-if="idx < displayEpisodes.length - 1" class="rounded border border-border px-2 py-1 text-text-secondary hover:border-accent/50 hover:text-accent" @click="mergeNext(ep)">并入下集</button>
                          <button class="rounded border border-border px-2 py-1 text-text-secondary hover:border-accent/50 hover:text-accent" @click="expandedRows[ep.key] = !expandedRows[ep.key]">
                            {{ expandedRows[ep.key] ? '收起' : '刀口/原文' }}
                          </button>
                        </div>
                      </td>
                    </tr>
                    <tr v-if="expandedRows[ep.key]" class="border-t border-border/40 bg-bg-primary/50">
                      <td colspan="6" class="px-4 py-3">
                        <div v-if="ep.hook" class="mb-2 text-xs text-text-secondary"><span class="text-accent">本集钩子（切集参考，不写入剧本正文，可用上方「导出切分清单」留存）：</span>{{ ep.hook }}</div>
                        <div class="mb-2 text-[11px] text-text-muted">场次括号里的时段为归一后的日/夜/清晨/黄昏；原文的「次日/片刻后/三更」等细节已保留在正文「时刻：」行、天气保留在「天气：」行中，分镜会直接读取。</div>
                        <div class="grid grid-cols-1 gap-3 lg:grid-cols-2">
                          <div class="max-h-56 overflow-y-auto rounded border border-border/50 p-2">
                            <div class="mb-1.5 text-[11px] text-text-muted">本集场次（点「从这拆出」把这一场及之后分出一集）：</div>
                            <div v-for="(sc, off) in ep.scenes" :key="sc.index" class="flex items-center justify-between gap-2 border-b border-border/30 py-1 text-[11px]">
                              <span class="truncate text-text-secondary">{{ off + 1 }}. {{ sc.location }}（{{ sc.time }}）</span>
                              <button v-if="off > 0" class="shrink-0 text-accent hover:underline" @click="splitAt(sc.index, ep.sceneStart)">从这拆出</button>
                            </div>
                          </div>
                          <pre class="max-h-56 overflow-auto whitespace-pre-wrap rounded border border-border/50 p-2 font-mono text-[11px] leading-4 text-text-muted">{{ ep.previewText }}</pre>
                        </div>
                      </td>
                    </tr>
                  </template>
                </tbody>
              </table>
            </div>
          </div>
        </div>

        <footer class="flex shrink-0 items-center justify-between gap-4 border-t border-border bg-bg-secondary px-6 py-3.5">
          <span class="text-xs" :class="previewData && hasBlockingImportIssue ? 'text-danger' : 'text-text-muted'">{{ loadingPreview ? '正在计算…' : (previewData ? (hasBlockingImportIssue ? blockingImportMessage : `即将生成 ${keptEpisodeCount} 集（剧本与分场一并确认）${skipOverMax && overMaxEpisodes.length ? `，跳过 ${overMaxEpisodes.length} 集超上限` : ''}`) : '纯本地规则切分，解析预览不调用 AI、不产生费用') }}</span>
          <div class="flex gap-2.5">
            <button class="rounded-control border border-border px-4 py-2 text-xs text-text-secondary hover:bg-bg-card" :disabled="importing" @click="close">取消</button>
            <button v-if="!previewData" class="rounded-control bg-accent px-5 py-2 text-xs font-semibold text-black hover:bg-accent-hover disabled:opacity-50" :disabled="loadingPreview || fileLoading || !texts.length" @click="runPreview({ keepCuts: false })">
              {{ loadingPreview ? '解析中…' : '解析预览' }}
            </button>
            <button v-else class="rounded-control bg-accent px-5 py-2 text-xs font-semibold text-black hover:bg-accent-hover disabled:opacity-50" :disabled="importing || loadingPreview || !displayEpisodes.length || hasBlockingImportIssue" @click="confirmImport">
              {{ importing ? '正在批量生成并确认…' : `确认生成 ${keptEpisodeCount} 集` }}
            </button>
          </div>
        </footer>
      </div>
    </div>
  </Teleport>
</template>
