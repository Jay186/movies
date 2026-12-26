<script setup>
import { ref, computed, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useProjectStore } from '../stores/project'
import { toastError, toastSuccess } from '../services/dialog'
import { api } from '../services/api'
import ImportScriptDialog from '../components/ImportScriptDialog.vue'
import ScriptOutlinePanel from '../components/ScriptOutlinePanel.vue'
import ScriptMetaLabelsDialog from '../components/ScriptMetaLabelsDialog.vue'
import { sceneHeadingTitle } from '../utils/scriptSceneHeadings.js'

const store = useProjectStore()
const router = useRouter()
const showReconfirmDialog = ref(false)
const showImportDialog = ref(false)
const showMetaLabelsDialog = ref(false)

// —— 场次解析（纯只读：统计、建议、大纲跳转都基于它，编辑始终直接作用于 store.scriptContent）——
// 场标识别统一走 utils/scriptSceneHeadings.js（与 server matchSceneHeading 同口径，含红果）。
function computeSceneRanges(content) {
  const text = String(content || '')
  const lines = text.split('\n')
  const marks = []
  let offset = 0
  for (const line of lines) {
    const title = sceneHeadingTitle(line)
    if (title !== null) marks.push({ start: offset, title })
    offset += line.length + 1
  }
  return marks.map((m, i) => {
    const nl = text.indexOf('\n', m.start)
    const headerEnd = nl === -1 ? text.length : nl
    const end = i + 1 < marks.length ? marks[i + 1].start : text.length
    const body = text.slice(Math.min(headerEnd + 1, end), end)
    return { num: i + 1, title: m.title, body, start: m.start, end }
  })
}

const parsedScenes = computed(() => computeSceneRanges(store.scriptContent))

// 轨道判定（与后端 scriptOutlineService.isRedfruitTrack 同口径）：script_format 空/redfruit →
// 红果轨道（新集），其余 → 平台轨道（存量）。placeholder 与自由文本转场标按轨道切换。
const isRedfruitTrack = computed(() => {
  const fmt = String(store.scriptOutline?.scriptFormat || '').trim()
  return fmt === '' || fmt === 'redfruit'
})
const scriptPlaceholder = computed(() => {
  if (store.scriptConfirmed) return ''
  return isRedfruitTrack.value
    ? '1-1 日 内 地点\n人物：名1 名2\n节拍：钩子\n△动作描述（可见可拍的内容）\n角色（提示）：台词不加引号\n\n1-2 夜 外 地点\n……\n\n支持直接粘贴整篇剧本，红果场标（1-1 日 内 地点）会自动分场；粘贴平台格式会自动转换为红果格式'
    : '场次1：标题\n场景：…\n人物：…\n\n（舞台指示）\n角色：「台词」\n\n场次2：标题\n……\n\n支持直接粘贴整篇剧本，场次标记（场次1：）会自动分场'
})

// ── 剧本提示（护栏 WARN 级）──────────────────────────────────────────────────
// 分镜侧有 70 个 QG 码上屏，剧本侧此前零校验、也零展示位。这里补展示位——
// 只显示三条（分镜阶段判不了的那三条，台词判据已由分镜侧覆盖，不重复）。
// 只报不阻断：不影响剧本确认，点场次号定位到对应场次标记行。
const scriptWarnings = ref([])
const scriptWarnOpen = ref(false)
const scriptWarnDismissed = ref(false)
const scriptWarnGroups = computed(() => {
  const map = new Map()
  for (const w of scriptWarnings.value || []) {
    const g = map.get(w.code) || { code: w.code, count: 0, sceneIndex: w.sceneIndex, sample: w.message }
    g.count += 1
    if (!g.sample) g.sample = w.message
    if (!g.sceneIndex) g.sceneIndex = w.sceneIndex
    map.set(w.code, g)
  }
  return [...map.values()].sort((a, b) => b.count - a.count)
})
const scriptWarnTotal = computed(() => scriptWarnGroups.value.reduce((n, g) => n + g.count, 0))
async function runScriptScan() {
  if (!store.currentEpisodeId) return
  try {
    const res = await api.scanScript(store.currentEpisodeId)
    scriptWarnings.value = res?.warnings || []
  } catch { /* 端点不可用时静默，不打扰创作 */ }
}
// 剧本内容变了就重扫（防抖 600ms）：护栏是实时推导的，不必等用户点按钮。
// immediate 让进页面就有一次结果（currentEpisodeId 未就绪时守卫跳过）。
let scriptScanTimer = null
watch(() => store.scriptContent, () => {
  if (!store.currentEpisodeId) return
  clearTimeout(scriptScanTimer)
  scriptScanTimer = setTimeout(runScriptScan, 600)
}, { immediate: true })
// 「知道了」不再被同集重扫复位（否则改一个字就弹回来）；仅换剧集时重置。
watch(() => store.currentEpisodeId, () => { scriptWarnDismissed.value = false })

const scriptEditor = ref(null)
const hasUnrecognized = computed(
  () => !!store.scriptContent.trim() && !store.scenes.length
)

function sceneFromCaret(pos) {
  const scenes = parsedScenes.value
  for (const s of scenes) {
    if (pos >= s.start && pos <= s.end) return s.num
  }
  return null
}

// 编辑器选区变化：更新 AI 改写条的选中文本 + 按光标位置同步「当前场次」
function handleEditorSelection(e) {
  const el = e?.target
  if (!el || showDiffDialog.value) return
  const start = el.selectionStart
  const end = el.selectionEnd
  if (start !== end) {
    selectedText.value = el.value.slice(start, end)
    showRewriteBar.value = true
  } else {
    showRewriteBar.value = false
  }
  const num = sceneFromCaret(start)
  if (num) store.activeSceneId = num
}

// 大纲点击 → 编辑器定位到该场次（选中该场文本并滚到光标处）
function focusScene(sceneId) {
  const scene = parsedScenes.value.find((s) => s.num === sceneId)
  if (!scene) return
  store.activeSceneId = sceneId
  const el = scriptEditor.value
  if (!el) return
  el.focus()
  el.setSelectionRange(scene.start, scene.end)
}

async function copyFullScript() {
  const text = store.scriptContent || ''
  if (!text.trim()) return
  try {
    await navigator.clipboard.writeText(text)
    toastSuccess('剧本全文已复制')
  } catch {
    const el = scriptEditor.value
    if (!el) return
    el.focus()
    el.select()
    try {
      document.execCommand('copy')
      toastSuccess('剧本全文已复制')
    } catch {
      toastError('复制失败', { detail: '请手动全选复制（Ctrl+A → Ctrl+C）' })
    }
  }
}

function convertFreeTextToScene() {
  const text = String(store.scriptContent || '').trim()
  if (isRedfruitTrack.value) {
    // 红果轨道：场标 1-1 日 内 地点（地点取首行截断，缺槽位留待补充）
    store.scriptContent = `1-1 日 内 ${text.split('\n')[0].slice(0, 12) || '（待补充）'}\n` + text
  } else {
    store.scriptContent = '场次1：' + (text.split('\n')[0].slice(0, 16) || '新场次') + '\n' + text
  }
}
function ignoreFreeText() {
  if (!store.scriptContent.trim()) return
  store.scriptContent = ''
}

function parseSceneMeta(body) {
  let summary = ''
  let mood = ''
  let roles = []
  for (const line of String(body || '').split('\n')) {
    const t = line.trim()
    if (!t) continue
    if (/^场景[：:]/.test(t)) {
      mood = t.replace(/^场景[：:]\s*/, '').trim()
    } else if (/^人物[：:]/.test(t)) {
      roles = t.replace(/^人物[：:]\s*/, '').split(/[、,，\s]+/).filter(Boolean)
    } else if (!summary) {
      summary = t.replace(/^[（(]|[）)]$/g, '').slice(0, 32)
    }
  }
  return { summary, mood, roles }
}

function durationOf(chars) {
  return Math.max(1, Math.round((chars / 1000) * 60))
}

const sceneStats = computed(() => {
  const totalChars = store.wordCount
  const nScenes = parsedScenes.value.length
  const roleSet = new Set()
  for (const s of parsedScenes.value) {
    for (const r of parseSceneMeta(s.body).roles) roleSet.add(r)
  }
  const nRoles = roleSet.size
  const nUnknown = nScenes === 0 && store.scriptContent.trim() ? 1 : 0
  const version = store.scriptVersions[0]?.v || 'V1'
  return {
    version,
    totalChars,
    nScenes,
    totalDur: durationOf(totalChars),
    nRoles,
    nUnknown,
  }
})

const SOURCE_LABELS = { generated: 'AI 生成', imported: '外部导入', edited: '手动编辑' }
const FORMAT_LABELS = { platform: '平台格式', industry: '行业标准场标', mixed: '混合格式', none: '未识别', 'production-info': '作品信息' }
const sourceLabel = computed(() => SOURCE_LABELS[store.scriptOutline?.scriptSource] || SOURCE_LABELS.edited)
const formatLabel = computed(() => FORMAT_LABELS[store.scriptOutline?.scriptFormat] || '待解析')

const downstreamStats = computed(() => {
  const assets = store.characters.length + store.assetScenes.length + store.props.length
  const storyboards = store.storyboardScenes.length
  let videos = 0
  for (const s of store.storyboardScenes) {
    for (const shot of s.shots || []) {
      if (shot.videoUrl || shot.videoGenerated) videos++
    }
  }
  return { assets, storyboards, videos }
})

const showRewriteBar = ref(false)
const rewriteInstruction = ref('')
const rewriteLoading = ref(false)
const rewriteError = ref('')
const selectedText = ref('')
const showDiffDialog = ref(false)
const lockedJustNow = ref(false)
const aiRewrittenIds = ref(new Set())

watch(
  () => store.pendingRewrite,
  (pr) => {
    if (pr && pr.source === 'chat') showDiffDialog.value = true
  }
)

async function submitRewrite() {
  if (!rewriteInstruction.value.trim()) return
  rewriteLoading.value = true
  rewriteError.value = ''
  const r = await store.rewriteScript({
    instruction: rewriteInstruction.value,
    selectedText: selectedText.value,
  })
  rewriteLoading.value = false
  if (r.success) {
    showRewriteBar.value = false
    rewriteInstruction.value = ''
    showDiffDialog.value = true
  } else {
    rewriteError.value = r.error || '改写失败，请稍后重试'
  }
}

function markAiRewritten() {
  const active = parsedScenes.value.find((s) => s.num === store.activeSceneId)
  if (active) {
    aiRewrittenIds.value.add(active.num)
    return
  }
  const s = parsedScenes.value.find((s) => s.body.includes(selectedText.value))
  if (s) aiRewrittenIds.value.add(s.num)
}

function acceptDiff() {
  const r = store.acceptRewrite()
  if (r.success) {
    markAiRewritten()
    showDiffDialog.value = false
  } else {
    toastError('应用改写失败', { detail: String(r.error || '未知错误') })
  }
}
function rejectDiff() {
  store.rejectRewrite()
  showDiffDialog.value = false
}
function saveAsVersionDiff() {
  const r = store.saveAsVersion()
  if (r.success) {
    markAiRewritten()
    showDiffDialog.value = false
  } else {
    toastError('保存版本失败', { detail: String(r.error || '未知错误') })
  }
}

function diffLines(oldText, newText) {
  const a = String(oldText || '').split('\n')
  const b = String(newText || '').split('\n')
  const n = a.length
  const m = b.length
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const result = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      result.push({ type: 'same', text: a[i] })
      i++
      j++
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      result.push({ type: 'del', text: a[i] })
      i++
    } else {
      result.push({ type: 'add', text: b[j] })
      j++
    }
  }
  while (i < n) {
    result.push({ type: 'del', text: a[i] })
    i++
  }
  while (j < m) {
    result.push({ type: 'add', text: b[j] })
    j++
  }
  return result
}

function handleKeydown(e) {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    store.sendAiMessage()
  }
}

function handleLock() {
  const r = store.lockScript()
  if (r.success) {
    lockedJustNow.value = true
  } else {
    toastError('锁定剧本失败', { detail: String(r.error || '未知错误') })
  }
}

async function handleConfirm() {
  if (!store.scriptConfirmed && !lockedJustNow.value) {
    handleLock()
    return
  }
  if (!store.scriptConfirmed) {
    const result = await store.confirmScript()
    if (result.success) router.push('/art?from=script')
    return
  }
  showReconfirmDialog.value = true
}

async function confirmReconfirm() {
  const result = await store.confirmScript()
  if (!result.success) return
  showReconfirmDialog.value = false
  router.push('/art?from=script&reconfirm=1')
}

function cancelReconfirm() {
  showReconfirmDialog.value = false
}

const drawerCollapsed = ref(false)
const mobilePanel = ref(null)
function togglePanel(panel) {
  mobilePanel.value = mobilePanel.value === panel ? null : panel
  if (panel === 'ai' && mobilePanel.value) drawerCollapsed.value = false
}
const drawerSession = computed(() => {
  const v = store.scriptVersions[0]?.v || 'V1'
  const locked = store.scriptConfirmed || lockedJustNow.value
  return `${v} · ${locked ? '已锁定' : '草稿'}`
})

const suggestions = [
  { label: '加强冲突', prompt: '在当前场次中加入更强的冲突或阻碍，让人物动机更鲜明' },
  { label: '减少对白', prompt: '减少当前场次中的对白，多用动作和场景描写推动节奏' },
  { label: '铺垫悬念', prompt: '在开头增加一句细节或物件，为后续剧情埋伏笔' },
  { label: '转场顺畅', prompt: '让当前场次与下一场的衔接更自然，减少跳跃感' },
]
function applySuggestion(prompt) {
  if (!parsedScenes.value.length) {
    store.aiInput = prompt
    store.sendAiMessage()
    return
  }
  const active = parsedScenes.value.find((s) => s.num === store.activeSceneId) || parsedScenes.value[0]
  store.activeSceneId = active.num
  selectedText.value = active.body.trim()
  if (!selectedText.value) return
  rewriteInstruction.value = prompt
  submitRewrite()
}

const REWRITE_HINT_RE = /建议|改成|改为|修改|润色|调整|节奏|冲突|悬念|铺垫|伏笔|台词|对白|开场|结尾/
const lastAssistantIndex = computed(() => {
  for (let i = store.aiMessages.length - 1; i >= 0; i--) {
    if (store.aiMessages[i].role === 'assistant') return i
  }
  return -1
})
function canApplyToScene(index) {
  const msg = store.aiMessages[index]
  return index === lastAssistantIndex.value && !!msg && REWRITE_HINT_RE.test(String(msg.content || ''))
}
</script>

<template>
  <div class="relative flex h-full w-full overflow-hidden bg-bg-primary">
    <button
      v-if="mobilePanel === 'ai'"
      class="fixed inset-0 z-40 bg-black/60 xl:hidden"
      aria-label="关闭 AI 编剧"
      @click="mobilePanel = null"
    />
    <aside
      class="shrink-0 flex-col border-r border-border bg-bg-primary transition-[width] duration-200"
      :class="[
        mobilePanel === 'ai'
          ? 'fixed inset-y-0 left-0 z-50 flex w-[min(21rem,92vw)] shadow-pop xl:static xl:z-auto xl:shadow-none'
          : 'hidden xl:flex',
        drawerCollapsed ? 'xl:w-12' : 'xl:w-80',
      ]"
      aria-label="AI 编剧面板"
    >
      <div class="flex min-h-16 shrink-0 items-center justify-between border-b border-border px-4 py-3">
        <template v-if="!drawerCollapsed">
          <div class="flex items-center gap-2.5">
            <span class="h-2 w-2 rounded-full bg-accent"></span>
            <h2 class="text-base font-semibold tracking-tight text-text-primary">AI 编剧</h2>
          </div>
          <div class="flex items-center gap-2">
            <span class="rounded-tag bg-bg-card px-2 py-1 text-micro text-text-secondary">{{ drawerSession }}</span>
            <button
              class="hidden h-11 w-11 items-center justify-center rounded-control text-text-secondary transition hover:bg-bg-hover hover:text-text-primary xl:flex xl:h-8 xl:w-8"
              title="收起 AI 编剧"
              aria-label="收起 AI 编剧"
              @click="drawerCollapsed = true"
            >
              <svg class="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 18l-6-6 6-6" /></svg>
            </button>
            <button
              class="flex h-11 w-11 items-center justify-center rounded-control text-text-secondary transition hover:bg-bg-hover hover:text-text-primary xl:hidden"
              title="关闭 AI 编剧"
              aria-label="关闭 AI 编剧"
              @click="mobilePanel = null"
            >
              <svg class="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" /></svg>
            </button>
          </div>
        </template>
        <template v-else>
          <button
            class="flex min-h-11 w-full flex-col items-center gap-3 py-2 text-text-secondary transition hover:text-text-primary"
            title="展开 AI 编剧"
            @click="drawerCollapsed = false"
          >
            <span class="h-2 w-2 rounded-full bg-accent"></span>
            <span class="text-xs [writing-mode:vertical-lr]">AI 编剧</span>
          </button>
        </template>
      </div>

      <template v-if="!drawerCollapsed">
        <section class="shrink-0 border-b border-border px-4 py-4" aria-labelledby="rewrite-suggestions">
          <div class="mb-3 flex items-center justify-between gap-3">
            <h3 id="rewrite-suggestions" class="text-xs font-medium text-text-secondary">改稿建议</h3>
            <span class="text-micro text-text-muted">{{ parsedScenes.length ? `当前 S${String(store.activeSceneId || 1).padStart(2, '0')}` : '暂无场次' }}</span>
          </div>
          <div class="grid grid-cols-2 gap-2">
            <button
              v-for="s in suggestions"
              :key="s.label"
              class="min-h-[4.5rem] rounded-control border border-border bg-bg-secondary p-3 text-left transition hover:border-accent/50 hover:bg-accent/5"
              @click="applySuggestion(s.prompt)"
            >
              <span class="block text-sm font-medium text-text-primary">{{ s.label }}</span>
              <span class="truncate-2 mt-1 block text-micro leading-4 text-text-muted">{{ s.prompt }}</span>
            </button>
          </div>
        </section>

        <div class="min-h-0 flex-1 overflow-y-auto px-4 py-5">
          <div v-if="!store.aiMessages.length" class="flex h-full items-center justify-center px-6 text-center text-sm leading-6 text-text-muted">
            输入创作想法，或选中正文段落让我改稿
          </div>

          <div
            v-for="(msg, i) in store.aiMessages"
            :key="i"
            class="mb-4 flex items-start gap-2"
            :class="msg.role === 'user' ? 'justify-end' : 'justify-start'"
          >
            <div
              v-if="msg.role === 'assistant'"
              class="mt-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-accent/15 text-micro font-medium text-accent"
              aria-label="AI"
            >AI</div>

            <div class="flex min-w-0 flex-col" :class="msg.role === 'user' ? 'items-end' : 'items-start'">
              <div
                class="max-w-[calc(100vw-7rem)] rounded-control border px-3 py-2.5 text-sm leading-6 xl:max-w-[15rem]"
                :class="
                  msg.role === 'assistant'
                    ? 'rounded-bl-sm border-border bg-bg-secondary text-text-primary'
                    : 'rounded-br-sm border-accent/20 bg-accent/10 text-text-primary'
                "
              >
                {{ msg.content }}
              </div>
              <button
                v-if="msg.role === 'assistant' && canApplyToScene(i)"
                class="mt-2 min-h-9 rounded-control border border-border px-3 text-xs text-text-secondary transition hover:border-accent/50 hover:text-text-primary"
                @click="applySuggestion('按上面的建议改当前场次')"
              >应用到当前场次</button>
            </div>

            <div
              v-if="msg.role === 'user'"
              class="mt-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-bg-hover text-micro text-text-secondary"
              aria-label="用户"
            >我</div>
          </div>

          <div v-if="store.aiLoading" class="mb-4 flex items-start gap-2">
            <div class="mt-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-accent/15 text-micro text-accent">AI</div>
            <div class="rounded-control rounded-bl-sm border border-border bg-bg-secondary px-3 py-2.5 text-sm text-text-secondary">
              <span>{{ store.aiProgressMessage || '思考中' }}</span><span class="thinking-dots ml-0.5" aria-hidden="true">...</span>
            </div>
          </div>
        </div>

        <div class="shrink-0 border-t border-border p-4">
          <textarea
            v-model="store.aiInput"
            class="h-24 w-full resize-none rounded-control border border-border bg-bg-secondary p-3 text-base leading-6 text-text-primary placeholder-text-muted outline-none transition focus:border-accent/60 sm:text-sm"
            :placeholder="store.scriptConfirmed ? '例：把开头改成雨夜场景，增加悬疑氛围……' : '输入想法，或选中正文段落让我改稿……'"
            aria-label="发给 AI 编剧的消息"
            @keydown="handleKeydown"
          />
          <div class="mt-3 flex items-center justify-between gap-3">
            <span class="text-micro text-text-muted">
              {{ store.aiLoading ? 'AI 正在整理你的想法…' : 'Ctrl/Cmd + Enter 发送' }}
            </span>
            <button
              class="min-h-11 rounded-control bg-accent px-5 text-sm font-semibold text-black transition hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-10"
              :disabled="store.aiLoading"
              @click="store.sendAiMessage"
            >
              {{ store.aiLoading ? '思考中…' : '发送' }}
            </button>
          </div>
        </div>

        <section v-if="store.scriptVersions.length" class="max-h-44 shrink-0 overflow-y-auto border-t border-border p-4" aria-labelledby="version-history">
          <h3 id="version-history" class="mb-3 text-xs font-medium text-text-secondary">版本历史 <span class="font-normal text-text-muted">· 点击回到该版本</span></h3>
          <button
            v-for="ver in store.scriptVersions"
            :key="ver.v"
            class="mb-2 flex min-h-11 w-full items-center gap-2 rounded-control border border-transparent px-2 py-2 text-left transition hover:border-border hover:bg-bg-secondary"
            @click="store.revertToVersion(ver.v)"
          >
            <span class="shrink-0 rounded-tag bg-accent/15 px-1.5 py-0.5 text-micro font-medium text-accent">{{ ver.v }}</span>
            <span class="shrink-0 text-micro text-text-muted">{{ ver.time }}</span>
            <span class="min-w-0 flex-1 truncate text-xs text-text-secondary">{{ ver.note }}</span>
          </button>
        </section>
      </template>
    </aside>

    <section class="flex min-w-0 flex-1 flex-col" aria-label="剧本编辑工作区">
      <header class="shrink-0 border-b border-border px-4 py-4 sm:px-6">
        <div class="flex items-center justify-between gap-3">
          <div class="flex min-w-0 items-center gap-3">
            <h1 class="shrink-0 text-lg font-semibold tracking-tight text-text-primary">剧本正文</h1>
            <span
              class="rounded-tag px-2 py-1 text-micro font-medium"
              :class="store.scriptConfirmed || lockedJustNow ? 'bg-ok/15 text-ok' : 'bg-bg-card text-text-secondary'"
            >{{ store.scriptConfirmed || lockedJustNow ? '已锁定' : '草稿' }}</span>
          </div>
          <div class="flex shrink-0 items-center gap-2">
            <button
              class="min-h-11 rounded-control border px-3 text-xs font-medium transition xl:hidden"
              :class="mobilePanel === 'ai' ? 'border-accent/50 bg-accent/10 text-accent' : 'border-border text-text-secondary hover:border-border-light hover:text-text-primary'"
              @click="togglePanel('ai')"
            >AI 编剧</button>
            <button
              class="min-h-11 rounded-control border px-3 text-xs font-medium transition lg:hidden"
              :class="mobilePanel === 'outline' ? 'border-accent/50 bg-accent/10 text-accent' : 'border-border text-text-secondary hover:border-border-light hover:text-text-primary'"
              @click="togglePanel('outline')"
            >大纲 <span class="text-text-muted">{{ sceneStats.nScenes }}</span></button>
            <button
              class="hidden min-h-11 items-center rounded-control border border-border px-3 text-xs text-text-secondary transition hover:border-accent/50 hover:text-text-primary md:flex"
              title="配置哪些词是舞台说明，不应被当成角色或台词"
              @click="showMetaLabelsDialog = true"
            >舞台说明标签</button>
            <button
              class="flex min-h-11 items-center gap-1.5 rounded-control border border-border px-3 text-xs text-text-secondary transition hover:border-border-light hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40"
              :disabled="!store.scriptContent.trim()"
              title="复制整篇剧本"
              @click="copyFullScript"
            >
              <svg class="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" /></svg>
              <span class="hidden sm:inline">复制全文</span>
            </button>
          </div>
        </div>
        <div class="mt-4 flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-text-muted">
          <span>来源 <b class="ml-1 font-medium text-text-secondary">{{ sourceLabel }}</b></span>
          <span>格式 <b class="ml-1 font-medium text-text-secondary">{{ formatLabel }}</b></span>
          <span>正文版本 <b class="ml-1 font-medium text-text-secondary">{{ sceneStats.version }}</b></span>
          <span>大纲 <b class="ml-1 font-medium text-text-secondary">V{{ store.outlineVersion || '—' }} · {{ store.outlineConfirmed ? '已确认' : '待确认' }}</b></span>
          <span>字数 <b class="ml-1 font-medium text-text-secondary">{{ sceneStats.totalChars }}</b></span>
          <span>场次 <b class="ml-1 font-medium text-text-secondary">{{ sceneStats.nScenes }}</b></span>
          <span title="按 1000 字约 60 秒估算">预估 <b class="ml-1 font-medium text-text-secondary">{{ sceneStats.totalDur }}s</b></span>
          <span>角色 <b class="ml-1 font-medium text-text-secondary">{{ sceneStats.nRoles }}</b></span>
          <span>未识别 <b class="ml-1 font-medium text-text-secondary">{{ sceneStats.nUnknown }}</b></span>
        </div>
      </header>

      <div v-if="hasUnrecognized" class="flex shrink-0 flex-wrap items-center gap-2 border-b border-warn/20 bg-warn/5 px-4 py-3 sm:px-6">
        <span class="shrink-0 rounded-tag bg-warn/15 px-2 py-1 text-micro font-medium text-warn">格式未识别</span>
        <span class="min-w-[12rem] flex-1 text-xs leading-5 text-text-secondary">未识别到有效场标题，无法拆分分场；请补充场标，或使用导入流程的 AI 修复</span>
        <button
          class="min-h-9 shrink-0 rounded-control border border-border px-3 text-xs text-text-secondary transition hover:border-accent/50 hover:text-text-primary"
          title="把当前文本转为第一场"
          @click="convertFreeTextToScene"
        >转为新场次</button>
        <button
          class="min-h-9 shrink-0 rounded-control border border-border px-3 text-xs text-text-secondary transition hover:border-danger/50 hover:text-danger"
          title="清空当前未分场文本"
          @click="ignoreFreeText"
        >忽略</button>
      </div>

      <section v-if="scriptWarnTotal && !scriptWarnDismissed" class="shrink-0 border-b border-border bg-bg-secondary px-4 py-3 sm:px-6" aria-label="剧本提示">
        <div class="flex flex-wrap items-center gap-2">
          <span class="shrink-0 text-xs font-medium text-text-primary">剧本提示 <span class="ml-1 text-warn">{{ scriptWarnTotal }}</span></span>
          <span class="text-micro text-text-muted">参考级 · 不影响确认</span>
          <button class="min-h-9 shrink-0 px-2 text-xs text-accent transition hover:text-accent-hover" @click="scriptWarnOpen = !scriptWarnOpen">
            {{ scriptWarnOpen ? '收起' : '展开' }}
          </button>
          <button class="flex h-9 w-9 shrink-0 items-center justify-center rounded-control text-text-muted transition hover:bg-bg-hover hover:text-text-primary" title="重新扫描" aria-label="重新扫描" @click="runScriptScan">
            <svg class="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h5M20 20v-5h-5M5.6 15a7 7 0 0011.8 2.4M18.4 9A7 7 0 006.6 6.6" /></svg>
          </button>
          <button class="ml-auto flex h-9 w-9 shrink-0 items-center justify-center rounded-control text-text-muted transition hover:bg-bg-hover hover:text-text-primary" title="知道了" aria-label="关闭剧本提示" @click="scriptWarnDismissed = true">
            <svg class="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" /></svg>
          </button>
        </div>
        <div v-if="scriptWarnOpen" class="mt-2 max-h-44 space-y-2 overflow-y-auto border-t border-border/60 pt-3">
          <div v-for="g in scriptWarnGroups" :key="g.code" class="flex items-baseline gap-2 text-xs">
            <span class="shrink-0 font-mono text-micro text-text-muted">{{ g.code }}</span>
            <span class="shrink-0 text-text-secondary">×{{ g.count }}</span>
            <button
              v-if="g.sceneIndex"
              class="shrink-0 text-accent transition hover:text-accent-hover"
              @click="focusScene(g.sceneIndex)"
            >第 {{ g.sceneIndex }} 场</button>
            <span class="min-w-0 truncate text-text-muted" :title="g.sample">{{ g.sample }}</span>
          </div>
        </div>
      </section>

      <div class="min-h-0 flex-1 overflow-hidden">
        <textarea
          ref="scriptEditor"
          v-model="store.scriptContent"
          class="script-editor mx-auto block h-full w-full max-w-[84ch] resize-none bg-transparent px-5 py-6 text-text-primary outline-none sm:px-8 sm:py-8"
          :placeholder="scriptPlaceholder"
          aria-label="剧本正文编辑器"
          spellcheck="false"
          @mouseup="handleEditorSelection"
          @keyup="handleEditorSelection"
        />
      </div>

      <div
        v-if="showRewriteBar"
        class="flex shrink-0 flex-wrap items-center gap-2 border-t border-border bg-bg-secondary px-4 py-3 sm:px-6"
      >
        <span class="shrink-0 text-xs text-text-muted">已选中 {{ selectedText.length }} 字</span>
        <input
          v-model="rewriteInstruction"
          class="h-11 min-w-[12rem] flex-1 rounded-control border border-border bg-bg-primary px-3 text-base text-text-primary placeholder-text-muted outline-none transition focus:border-accent/60 sm:h-10 sm:text-sm"
          placeholder="输入改写要求，如：把这段改成雨夜氛围，加强悬疑"
          @keyup.enter="submitRewrite"
        />
        <span v-if="rewriteError" class="w-full text-xs text-danger sm:w-auto">{{ rewriteError }}</span>
        <button
          class="min-h-11 shrink-0 rounded-control border border-border px-4 text-sm text-text-secondary transition hover:border-border-light hover:text-text-primary sm:min-h-10"
          @click="showRewriteBar = false"
        >
          取消
        </button>
        <button
          class="min-h-11 shrink-0 rounded-control bg-accent px-4 text-sm font-semibold text-black transition hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-10"
          :disabled="rewriteLoading || !rewriteInstruction.trim()"
          @click="submitRewrite"
        >
          {{ rewriteLoading ? '改写中…' : 'AI 改写' }}
        </button>
      </div>

      <footer class="flex shrink-0 flex-col gap-3 border-t border-border px-4 py-3 sm:px-6 md:flex-row md:items-center md:justify-between">
        <p class="text-xs leading-5 text-text-muted">
          <template v-if="store.scriptConfirmed || lockedJustNow">
            剧本已锁定（{{ sceneStats.version }}），内容冻结。下一步：选择画风 → 设定页提取资产
          </template>
          <template v-else>
            锁定快照会保存当前版本，<b class="font-medium text-text-secondary">零费用</b>，可随时回到本版本
          </template>
        </p>
        <div class="flex flex-wrap items-center gap-2 md:justify-end">
          <button
            class="min-h-11 rounded-control border border-border px-4 text-sm text-text-secondary transition hover:border-border-light hover:text-text-primary max-md:flex-1 sm:min-h-10"
            title="把外部剧本（粘贴文本或 .txt 文件）导入当前剧集，自动识别场次、备份旧稿；只有小说/大纲时可先走文本转换器"
            @click="showImportDialog = true"
          >
            导入剧本
          </button>
          <button
            class="min-h-11 rounded-control border border-border px-4 text-sm text-text-secondary transition hover:border-border-light hover:text-text-primary max-md:flex-1 sm:min-h-10"
            @click="store.saveDraft"
          >
            保存草稿
          </button>
          <button
            class="min-h-11 rounded-control bg-accent px-5 text-sm font-semibold text-black transition hover:bg-accent-hover max-md:w-full sm:min-h-10"
            @click="handleConfirm"
          >
            {{
              store.scriptConfirmed
                ? '重新确认剧本'
                : lockedJustNow
                  ? '进入画风步骤 →'
                  : '锁定剧本快照'
            }}
          </button>
        </div>
      </footer>
    </section>

    <button
      v-if="mobilePanel === 'outline'"
      class="fixed inset-0 z-40 bg-black/60 lg:hidden"
      aria-label="关闭分场大纲"
      @click="mobilePanel = null"
    />
    <aside
      class="shrink-0 flex-col border-l border-border bg-bg-primary lg:flex lg:w-64 xl:w-72"
      :class="mobilePanel === 'outline'
        ? 'fixed inset-y-0 right-0 z-50 flex w-[min(20rem,92vw)] shadow-pop lg:static lg:z-auto lg:shadow-none'
        : 'hidden'"
      aria-label="分场大纲面板"
    >
      <div class="flex min-h-16 shrink-0 items-center justify-between border-b border-border px-4 py-3 lg:hidden">
        <div class="flex items-center gap-2">
          <h2 class="text-base font-semibold tracking-tight text-text-primary">分场生产台</h2>
          <span class="rounded-tag bg-bg-card px-2 py-1 text-micro text-text-secondary">{{ sceneStats.nScenes }} 场</span>
        </div>
        <button
          class="flex h-11 w-11 items-center justify-center rounded-control text-text-secondary transition hover:bg-bg-hover hover:text-text-primary"
          title="关闭分场生产台"
          aria-label="关闭分场生产台"
          @click="mobilePanel = null"
        >
          <svg class="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" /></svg>
        </button>
      </div>

      <div class="min-h-0 flex-1">
        <ScriptOutlinePanel @focus-scene="focusScene" />
      </div>
    </aside>

    <Teleport to="body">
      <div
        v-if="showDiffDialog && store.pendingRewrite"
        class="fixed inset-0 z-[70] flex items-center justify-center bg-black/60 p-4"
        @click.self="rejectDiff"
      >
        <div class="flex max-h-[85vh] w-full max-w-[640px] flex-col overflow-hidden rounded-panel border border-border bg-bg-secondary shadow-pop">
          <div class="border-b border-border px-4 py-4 sm:px-6">
            <h3 class="text-base font-semibold text-text-primary">AI 改写预览</h3>
            <p class="mt-1 text-xs text-text-muted">
              {{ store.pendingRewrite.source === 'chat'
                ? '定点修改，未涉及内容保持原样；接受后当前版本会先存入历史，可随时回滚'
                : '局部改写，不涉及其他场次；接受后当前版本会先存入历史，可随时回滚' }}
            </p>
          </div>
          <div class="flex-1 overflow-y-auto p-4">
            <div class="mb-2 flex items-center gap-3 text-[10px]">
              <span class="rounded bg-green-500/15 px-1.5 py-0.5 text-green-400">+ 新增</span>
              <span class="rounded bg-red-500/15 px-1.5 py-0.5 text-red-400">− 删除</span>
            </div>
            <div class="space-y-0.5 font-mono text-xs leading-6">
              <div
                v-for="(line, i) in diffLines(store.pendingRewrite.selectedText, store.pendingRewrite.rewrittenText)"
                :key="i"
                class="flex items-start gap-2 rounded px-2"
                :class="
                  line.type === 'add'
                    ? 'bg-green-500/15 text-green-300'
                    : line.type === 'del'
                      ? 'bg-red-500/15 text-red-300 line-through'
                      : 'text-text-secondary'
                "
              >
                <span class="w-4 shrink-0 text-center">{{ line.type === 'add' ? '+' : line.type === 'del' ? '−' : '' }}</span>
                <span class="w-8 shrink-0 text-[10px] text-text-muted">{{ line.type === 'add' ? '新增' : line.type === 'del' ? '删除' : '' }}</span>
                <span class="min-w-0 flex-1 whitespace-pre-wrap break-all">{{ line.text || ' ' }}</span>
              </div>
            </div>
          </div>
          <div class="flex flex-col gap-3 border-t border-border px-4 py-4 sm:px-6 md:flex-row md:items-center md:justify-between">
            <span class="text-xs leading-5 text-text-muted">改写说明：{{ store.pendingRewrite.instruction }}</span>
            <div class="flex gap-3">
              <button
                class="rounded-lg border border-border px-4 py-1.5 text-xs text-text-secondary transition hover:border-border-light hover:text-white"
                @click="rejectDiff"
              >
                回退
              </button>
              <button
                class="rounded-lg border border-border px-4 py-1.5 text-xs text-text-secondary transition hover:border-border-light hover:text-white"
                @click="saveAsVersionDiff"
              >
                另存为版本
              </button>
              <button
                class="rounded-lg bg-accent px-4 py-1.5 text-xs font-medium text-black transition hover:bg-accent-hover"
                @click="acceptDiff"
              >
                接受
              </button>
            </div>
          </div>
        </div>
      </div>
    </Teleport>

    <ImportScriptDialog
      v-model="showImportDialog"
      :episode-id="store.currentEpisodeId"
    />

    <Teleport to="body">
      <div v-if="showReconfirmDialog" class="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" @click.self="cancelReconfirm">
        <div class="w-full max-w-[440px] rounded-panel border border-border bg-bg-secondary p-5 shadow-pop sm:p-6">
          <div class="flex items-center gap-2">
            <span class="text-lg text-yellow-500">⚠️</span>
            <h3 class="text-base font-semibold text-white">重新确认剧本</h3>
          </div>
          <p class="mt-4 text-sm leading-relaxed text-text-secondary">
            重新确认将重新拆分场次并覆盖已有的美术素材，是否继续？
          </p>
          <div class="mt-6 flex justify-end gap-3">
            <button
              class="rounded-lg border border-border bg-bg-primary px-5 py-2 text-sm text-text-secondary transition hover:bg-bg-hover"
              @click="cancelReconfirm"
            >
              取消
            </button>
            <button
              class="rounded-lg bg-accent px-5 py-2 text-sm font-medium text-black transition hover:bg-accent-hover"
              @click="confirmReconfirm"
            >
              重新确认剧本
            </button>
          </div>
        </div>
      </div>
    </Teleport>

    <ScriptMetaLabelsDialog
      v-model="showMetaLabelsDialog"
      :project-id="store.currentProjectId"
      @saved="store.loadScriptOutline({ syncText: false, silent: true })"
    />
  </div>
</template>

<style scoped>
.script-editor {
  font-family: 'Noto Serif SC', 'Songti SC', 'STSong', serif;
  font-size: 1rem;
  line-height: 1.9;
  letter-spacing: 0.01em;
  caret-color: var(--brand);
}

.script-editor::placeholder {
  color: var(--fg-faint);
  opacity: 0.72;
}

@media (min-width: 640px) {
  .script-editor {
    font-size: 1.0625rem;
  }
}

@media (prefers-reduced-motion: reduce) {
  aside {
    transition: none !important;
    animation: none !important;
  }
}
</style>
