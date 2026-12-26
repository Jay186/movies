<script setup>
import { ref, computed, watch } from 'vue'
import { useRouter } from 'vue-router'
import { api } from '../services/api'
import { useProjectStore } from '../stores/project'
import { extractDocxScriptText } from '../utils/docxScript'
import ScriptRepairDiff from './ScriptRepairDiff.vue'

const props = defineProps({
  modelValue: { type: Boolean, default: false },
  episodeId: { type: Number, default: null },
})

const emit = defineEmits(['update:modelValue', 'imported'])
const store = useProjectStore()
const router = useRouter()

// 轨道判定（与后端 scriptOutlineService.isRedfruitTrack 同口径）：script_format 空/redfruit →
// 红果轨道（新集），placeholder 给红果样例；存量平台轨道给平台样例。
const isRedfruitTrack = computed(() => {
  const fmt = String(store.scriptOutline?.scriptFormat || '').trim()
  return fmt === '' || fmt === 'redfruit'
})
const pastePlaceholder = computed(() => (isRedfruitTrack.value
  ? '将剧本内容粘贴到这里，例如：\n\n1-1 日 内 地点\n人物：角色甲 角色乙\n节拍：钩子\n△角色甲推门而入。\n角色甲（焦急）：角色乙，快跟上来！'
  : '将剧本内容粘贴到这里，例如：\n\n场次1：开场\n场景：外景·地点·时间·天气\n角色甲（焦急）："角色乙，快跟上来！"'))

// 原始文本（小说片段/大纲）不是「已有剧本」，先走转换器整理成剧本再回来导入。
// 外部文本入口统一收在这里，剧本页不再单开一个同名按钮（2026-10-28 合并重复入口）。
function goConverter() {
  emit('update:modelValue', false)
  router.push('/script-format')
}

const activeTab = ref('paste') 
const pasteText = ref('')
const fileInput = ref(null)
const selectedFile = ref(null)
const fileText = ref('')
const docxWarnings = ref([])
const previewing = ref(false)
const previewResult = ref(null) 
const errorMsg = ref('')
const importLoading = ref(false)
const aiLoading = ref(false)
const confirmReady = ref(false)
const importedVersion = ref('') 
const backupInfo = ref(null) 

const backupKey = () => `script-backup-${props.episodeId}`

function loadBackupInfo() {
  backupInfo.value = null
  if (!props.episodeId) return
  try {
    const raw = localStorage.getItem(backupKey())
    if (!raw) return
    const parsed = JSON.parse(raw)
    if (parsed?.content?.trim()) backupInfo.value = parsed
  } catch {
  }
}

async function restoreBackup() {
  if (!backupInfo.value || !props.episodeId) return
  importLoading.value = true
  errorMsg.value = ''
  try {
    await api.updateScript(props.episodeId, {
      script_content: backupInfo.value.content,
      script_confirmed: 0,
    })
    store.scriptContent = backupInfo.value.content
    localStorage.removeItem(backupKey())
    backupInfo.value = null
    emit('imported')
    close()
  } catch (e) {
    errorMsg.value = '恢复备份失败：' + (e.message || '未知错误')
  } finally {
    importLoading.value = false
  }
}

function discardBackup() {
  localStorage.removeItem(backupKey())
  backupInfo.value = null
}

watch(
  () => props.modelValue,
  (val) => {
    if (!val) return
    reset()
  }
)

function reset() {
  activeTab.value = 'paste'
  pasteText.value = ''
  fileText.value = ''
  selectedFile.value = null
  docxWarnings.value = []
  previewing.value = false
  previewResult.value = null
  errorMsg.value = ''
  importLoading.value = false
  aiLoading.value = false
  confirmReady.value = false
  if (fileInput.value) fileInput.value.value = ''
  loadBackupInfo()
}

function close() {
  emit('update:modelValue', false)
}

function getSourceText() {
  return activeTab.value === 'paste' ? pasteText.value : fileText.value
}

function switchTab(tab) {
  activeTab.value = tab
  errorMsg.value = ''
  previewResult.value = null
  confirmReady.value = false
  docxWarnings.value = []
}

async function readFileAsText(file) {
  const buf = await file.arrayBuffer()
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf)
  } catch {
    try {
      return new TextDecoder('gb18030').decode(buf)
    } catch {
      return new TextDecoder('utf-8').decode(buf)
    }
  }
}

async function runPreview() {
  const text = getSourceText().trim()
  if (!text) {
    errorMsg.value = '请先粘贴剧本内容或选择剧本文件'
    return
  }
  if (!props.episodeId) {
    errorMsg.value = '当前没有选中的集，无法导入'
    return
  }
  errorMsg.value = ''
  previewing.value = true
  previewResult.value = null
  confirmReady.value = false
  try {
    const r = await api.previewScriptImport(props.episodeId, text)
    previewResult.value = r
    confirmReady.value = r.canImport === true && r.sceneCount > 0
  } catch (e) {
    errorMsg.value = e.message || '剧本解析失败'
  } finally {
    previewing.value = false
  }
}

async function handleFileChange(e) {
  const file = e.target.files?.[0]
  if (!file) return
  selectedFile.value = file
  errorMsg.value = ''
  previewResult.value = null
  confirmReady.value = false
  docxWarnings.value = []
  try {
    if (/\.docx$/i.test(file.name || '') || file.type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
      const extracted = await extractDocxScriptText(file)
      fileText.value = extracted.text
      docxWarnings.value = extracted.warnings
    } else {
      fileText.value = await readFileAsText(file)
    }
  } catch (err) {
    errorMsg.value = err.message || '读取文件失败'
    fileText.value = ''
    selectedFile.value = null
  }
  e.target.value = ''
}

const methodText = {
  standard: '已是标准格式，无需转换',
  regex: '已自动识别变体标记并转换为标准格式',
  llm: '已由 AI 自动切分场次（仅插入标记，正文未改动）',
  'llm-format': '已由 AI 整理为标准格式（台词原文逐字保留校验通过）',
}

// AI 语义整理（2026-10-27）：规则解析只规整形状；删伪场头/补场景人物行属语义判断，
// 由后端 LLM 完成并过原文保留硬校验。结果复用同一 previewResult/确认导入流程（含自动备份）。
async function runAiFormat() {
  const text = getSourceText().trim()
  if (!text) {
    errorMsg.value = '请先粘贴剧本内容或选择剧本文件'
    return
  }
  if (!props.episodeId) {
    errorMsg.value = '当前没有选中的集，无法整理'
    return
  }
  errorMsg.value = ''
  aiLoading.value = true
  previewResult.value = null
  confirmReady.value = false
  try {
    const r = await api.suggestScriptFormat(props.episodeId, text)
    previewResult.value = r
    confirmReady.value = r.canImport === true && r.sceneCount > 0
  } catch (e) {
    errorMsg.value = e.message || 'AI 整理失败'
  } finally {
    aiLoading.value = false
  }
}

// 格式体检摘要（2026-10-27）：平台会按什么格式解析这份文本、看懂了多少条台词。
// 对白识别数为 0 通常意味着引号体系/行式不对，下游台词承接与说话人对账会静默失效。
const formatTypeText = {
  platform: '平台格式',
  redfruit: '红果格式',
  industry: '行业标准场标',
  mixed: '混合格式',
  none: '未识别场标',
}

async function confirmImport() {
  if (!confirmReady.value || !previewResult.value || !props.episodeId) return
  importLoading.value = true
  try {
    const current = store.scriptContent || ''
    if (current.trim()) {
      try {
        localStorage.setItem(
          `script-backup-${props.episodeId}`,
          JSON.stringify({ time: Date.now(), content: current })
        )
      } catch {
      }
    }
    await api.updateScript(props.episodeId, {
      script_content: previewResult.value.normalizedText,
      script_confirmed: 0,
      script_source: 'imported',
    })
    store.scriptContent = previewResult.value.normalizedText
    await store.loadScriptOutline({ syncText: true })
    importedVersion.value = store.scriptVersions[0]?.v || '新版本'
    emit('imported')
    close()
  } catch (e) {
    errorMsg.value = '导入失败：' + (e.message || '未知错误')
  } finally {
    importLoading.value = false
  }
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="modelValue"
      class="fixed inset-0 z-[60] flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
      @click.self="close"
    >
      <div
        class="flex max-h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-card border border-border bg-bg-secondary shadow-pop"
        role="dialog"
        aria-modal="true"
        aria-label="导入剧本"
      >
        <!-- 头部：标题 + 一句话价值说明 -->
        <header class="flex shrink-0 items-start justify-between gap-4 border-b border-border px-6 py-5">
          <div>
            <h2 class="text-base font-semibold text-text-primary">导入剧本</h2>
            <p class="mt-1 text-xs leading-5 text-text-muted">粘贴文本或上传 .txt，自动识别场次并转为标准格式，正文内容不会改动。</p>
          </div>
          <button
            class="h-9 w-9 shrink-0 rounded-control text-text-secondary transition hover:bg-bg-card hover:text-text-primary"
            aria-label="关闭"
            @click="close"
          >
            ✕
          </button>
        </header>

        <div class="min-h-0 flex-1 overflow-y-auto">
          <!-- 三步流程：让「先解析再导入」的顺序一眼可见 -->
          <ol class="flex shrink-0 items-center gap-2 border-b border-border bg-bg-primary/60 px-6 py-3 text-2xs">
            <li class="flex items-center gap-1.5">
              <span class="flex h-5 w-5 items-center justify-center rounded-pill bg-bg-card text-micro text-text-secondary">1</span>
              <span class="text-text-secondary">粘贴 / 上传</span>
            </li>
            <li class="text-text-muted">→</li>
            <li class="flex items-center gap-1.5">
              <span class="flex h-5 w-5 items-center justify-center rounded-pill bg-bg-card text-micro text-text-secondary">2</span>
              <span class="text-text-secondary">解析预览</span>
            </li>
            <li class="text-text-muted">→</li>
            <li class="flex items-center gap-1.5">
              <span class="flex h-5 w-5 items-center justify-center rounded-pill bg-bg-card text-micro text-text-secondary">3</span>
              <span class="text-text-secondary">确认导入</span>
            </li>
            <li class="ml-auto hidden text-micro text-text-muted sm:block">旧稿自动备份</li>
          </ol>

          <!-- 备份提示 -->
          <div
            v-if="backupInfo"
            class="flex items-center justify-between gap-3 border-b border-warn/30 bg-warn/10 px-6 py-2.5 text-xs"
          >
            <span class="text-warn">检测到上次导入前的自动备份（{{ new Date(backupInfo.time).toLocaleString('zh-CN') }}）</span>
            <span class="flex shrink-0 gap-2">
              <button
                class="rounded-control border border-warn/40 px-2.5 py-1 text-warn transition hover:bg-warn/15 disabled:opacity-50"
                :disabled="importLoading"
                @click="restoreBackup"
              >
                {{ importLoading ? '恢复中...' : '恢复该备份' }}
              </button>
              <button
                class="rounded-control border border-border px-2.5 py-1 text-text-muted transition hover:text-text-primary disabled:opacity-50"
                :disabled="importLoading"
                @click="discardBackup"
              >
                丢弃
              </button>
            </span>
          </div>

          <div class="space-y-4 px-6 py-5">
            <!-- 输入方式：分段控件 -->
            <div class="flex items-center justify-between gap-3">
              <div class="flex rounded-control border border-border bg-bg-primary p-1">
                <button
                  class="rounded-[8px] px-4 py-1.5 text-xs transition"
                  :class="activeTab === 'paste' ? 'bg-bg-card font-medium text-text-primary' : 'text-text-secondary hover:text-text-primary'"
                  @click="switchTab('paste')"
                >
                  粘贴文本
                </button>
                <button
                  class="rounded-[8px] px-4 py-1.5 text-xs transition"
                  :class="activeTab === 'file' ? 'bg-bg-card font-medium text-text-primary' : 'text-text-secondary hover:text-text-primary'"
                  @click="switchTab('file')"
                >
                  导入文件
                </button>
              </div>
              <span v-if="activeTab === 'paste' && pasteText" class="text-micro text-text-muted">{{ pasteText.length }} 字</span>
            </div>

            <div v-if="activeTab === 'paste'">
              <textarea
                v-model="pasteText"
                class="w-full resize-none rounded-control border border-border bg-bg-primary p-3.5 font-mono text-sm leading-7 text-text-primary placeholder-text-muted outline-none transition focus:border-accent/60"
                :class="previewResult ? 'h-40' : 'h-[42vh] min-h-[16rem]'"
                :placeholder="pastePlaceholder"
                spellcheck="false"
              />
              <p class="mt-2 text-micro leading-4 text-text-muted">
                已识别：<span class="text-text-secondary">1-1 日 内 地点（红果）</span> / <span class="text-text-secondary">场次1：标题</span> / <span class="text-text-secondary">第1场</span> / <span class="text-text-secondary">Scene 1</span> / <span class="text-text-secondary">【场次一】</span> 等
              </p>
            </div>

            <div v-else>
              <input ref="fileInput" type="file" accept=".txt,.docx,text/plain,application/vnd.openxmlformats-officedocument.wordprocessingml.document" class="hidden" @change="handleFileChange" />
              <div
                class="flex h-52 cursor-pointer flex-col items-center justify-center rounded-control border-2 border-dashed border-border bg-bg-primary transition hover:border-accent/50 hover:bg-bg-card/40"
                @click="fileInput?.click()"
              >
                <template v-if="!selectedFile">
                  <svg class="mb-3 h-10 w-10 text-text-muted" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12" />
                  </svg>
                  <p class="text-sm text-text-secondary">点击选择剧本文件</p>
                  <p class="mt-1 text-xs text-text-muted">支持 .txt / .docx（TXT 自动识别 UTF-8 / GBK 编码）</p>
                </template>
                <template v-else>
                  <div class="flex items-center gap-3 rounded-control border border-border bg-bg-card px-5 py-4">
                    <svg class="h-8 w-8 text-accent" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                    </svg>
                    <div class="text-left">
                      <p class="text-sm text-text-primary">{{ selectedFile.name }}</p>
                      <p class="text-xs text-text-muted">{{ (selectedFile.size / 1024).toFixed(1) }} KB</p>
                    </div>
                    <button
                      class="ml-4 rounded-control border border-border px-2.5 py-1 text-xs text-text-secondary transition hover:text-text-primary"
                      @click.stop="selectedFile = null; fileText = ''; docxWarnings = []; previewResult = null; confirmReady = false"
                    >
                      重新选择
                    </button>
                  </div>
                </template>
              </div>
              <div v-if="docxWarnings.length" class="mt-3 rounded-control border border-warn/30 bg-warn/10 px-3.5 py-2.5 text-xs leading-5 text-warn">
                <p v-for="(warning, idx) in docxWarnings" :key="idx">{{ warning }}</p>
              </div>
            </div>

            <!-- 只有原始文本时的分流入口 -->
            <p class="rounded-control border border-border/70 bg-bg-primary px-3.5 py-2.5 text-xs leading-5 text-text-muted">
              手上只有小说片段、大纲，还不是剧本？
              <button type="button" class="text-accent underline decoration-accent/40 underline-offset-2 transition hover:decoration-accent" @click="goConverter">
                先用文本转换器整理 →
              </button>
            </p>

            <!-- 解析动作（提示挂外层 span：按钮禁用时不触发自身 hover，提示仍需可见） -->
            <div class="flex gap-2">
              <span
                class="flex-1"
                title="按规则识别场次与对白，出一份识别报告：场数、对白数、未识别行。不改剧本、基本零费用，只有完全识别不出场标时才退回 AI 插场标。建议先点这个"
              >
                <button
                  class="min-h-11 w-full rounded-control border border-border px-4 text-sm text-text-secondary transition hover:border-border-light hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-10"
                  :disabled="previewing || aiLoading || (!getSourceText().trim())"
                  @click="runPreview"
                >
                  {{ previewing ? '解析中…' : '解析预览' }}
                </button>
              </span>
              <span
                class="flex-1"
                title="调用大模型修复格式与可拍性：删伪场头、补场景/人物/说话人，并把抽象心理改成可拍动作。有一次模型调用费用；会展示原文与候选稿差异，确认前不会写入，超过 12000 字不受理"
              >
                <button
                  class="min-h-11 w-full rounded-control border border-accent/40 bg-accent/10 px-4 text-sm text-accent transition hover:bg-accent/20 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-10"
                  :disabled="previewing || aiLoading || (!getSourceText().trim())"
                  @click="runAiFormat"
                >
                  {{ aiLoading ? 'AI 整理中…' : 'AI 整理格式' }}
                </button>
              </span>
            </div>

            <p v-if="errorMsg" class="rounded-control border border-danger/40 bg-danger/10 px-3.5 py-2.5 text-xs leading-5 text-danger">
              {{ errorMsg }}
            </p>

            <!-- 解析结果 -->
            <section v-else-if="previewResult" class="space-y-3 rounded-control border border-border bg-bg-primary p-4">
              <div class="flex items-center justify-between gap-3">
                <h3 class="text-xs font-medium text-text-primary">解析结果</h3>
                <span class="text-micro text-text-muted">{{ methodText[previewResult.method] || '已转换' }}</span>
              </div>

              <div class="flex flex-wrap items-center gap-1.5">
                <span class="rounded-tag bg-accent/15 px-2 py-0.5 text-micro font-medium text-accent">{{ previewResult.sceneCount }} 场次</span>
                <span v-if="previewResult.formatSummary" class="rounded-tag bg-info/15 px-2 py-0.5 text-micro font-medium text-info">
                  {{ formatTypeText[previewResult.formatSummary.formatType] || previewResult.formatSummary.formatType }}
                </span>
                <span
                  v-if="previewResult.formatSummary"
                  class="rounded-tag px-2 py-0.5 text-micro font-medium"
                  :class="previewResult.formatSummary.dialogueCount ? 'bg-ok/15 text-ok' : 'bg-warn/15 text-warn'"
                >
                  {{ previewResult.formatSummary.dialogueCount }} 条对白识别
                </span>
                <span v-if="previewResult.unparsedCount" class="rounded-tag bg-warn/15 px-2 py-0.5 text-micro font-medium text-warn">
                  {{ previewResult.unparsedCount }} 未识别
                </span>
                <span v-else-if="previewResult.unparsedCount !== undefined" class="rounded-tag bg-ok/15 px-2 py-0.5 text-micro font-medium text-ok">无未识别</span>
              </div>

              <div v-if="previewResult.issues?.errors?.length" class="rounded-control border border-danger/40 bg-danger/10 px-3 py-2.5">
                <div class="mb-1 text-micro font-medium text-danger">结构错误（需修复后才能导入）</div>
                <ul class="space-y-1 text-micro leading-5 text-danger">
                  <li v-for="(item, idx) in previewResult.issues.errors.slice(0, 8)" :key="idx">
                    <template v-if="item.lineIndex != null">第 {{ item.lineIndex + 1 }} 行：</template>{{ item.message }}
                    <span v-if="item.suggestion" class="text-danger/75">（{{ item.suggestion }}）</span>
                  </li>
                </ul>
              </div>
              <div v-if="previewResult.issues?.warnings?.length" class="rounded-control border border-warn/30 bg-warn/10 px-3 py-2.5">
                <div class="mb-1 text-micro font-medium text-warn">写作建议（不阻断导入）</div>
                <ul class="space-y-1 text-micro leading-5 text-warn">
                  <li v-for="(item, idx) in previewResult.issues.warnings.slice(0, 8)" :key="idx">
                    <template v-if="item.lineIndex != null">第 {{ item.lineIndex + 1 }} 行：</template>{{ item.message }}
                  </li>
                </ul>
              </div>

              <p v-if="previewResult.requiresConfirmation && previewResult.lossReport" class="text-micro leading-relaxed text-text-secondary">
                AI 修复候选稿：{{ previewResult.lossReport.summary }}。请对照差异后确认，确认前不会写入。
              </p>
              <p v-else-if="previewResult.suggestions" class="text-micro leading-relaxed text-text-secondary">
                已补场景行 {{ previewResult.suggestions.sceneLinesAdded }} 条、人物行 {{ previewResult.suggestions.castLinesAdded }} 条；
                内容条目 {{ previewResult.suggestions.contentBeforeCount }} → {{ previewResult.suggestions.contentAfterCount }}；
                场数 {{ previewResult.suggestions.scenesBefore }} → {{ previewResult.suggestions.scenesAfter }}
              </p>

              <p v-if="previewResult.formatSummary" class="text-micro leading-relaxed text-text-muted">
                <template v-if="previewResult.formatSummary.speakers.length">
                  说话人：{{ previewResult.formatSummary.speakers.join('、') }}<template v-if="previewResult.formatSummary.speakerOverflow"> 等 {{ previewResult.formatSummary.speakers.length + previewResult.formatSummary.speakerOverflow }} 人</template>
                </template>
                <template v-else>未识别到说话人——对白需写成「角色（提示）：台词」一行一条（引号可省），否则台词校验不会生效</template>
              </p>

              <div v-if="previewResult.unparsedLines?.length" class="rounded-control border border-border/60 bg-bg-card p-2.5">
                <div class="mb-1.5 text-micro text-text-muted">以下标记未被识别，正文仍保留</div>
                <ul class="max-h-24 space-y-1 overflow-y-auto text-micro text-text-secondary">
                  <li v-for="(line, idx) in previewResult.unparsedLines" :key="idx" class="truncate font-mono">· {{ line }}</li>
                </ul>
              </div>

              <p class="border-t border-border/60 pt-2.5 text-micro text-text-muted">
                导入后保存为 <span class="text-accent">{{ importedVersion || '新版本' }}</span>（当前内容已自动备份），不会覆盖下游数据。
              </p>
            </section>

            <ScriptRepairDiff
              v-if="previewResult?.requiresConfirmation && previewResult?.diff"
              :diff="previewResult.diff"
              :loss-report="previewResult.lossReport"
              :scene-map="previewResult.sceneMap || []"
            />
          </div>
        </div>

        <footer class="flex shrink-0 items-center justify-between gap-3 border-t border-border px-6 py-4">
          <span class="text-micro leading-4 text-text-muted">导入后不自动确认，确认剧本才会进入画风与资产提取</span>
          <div class="flex shrink-0 gap-2">
            <button
              class="min-h-11 rounded-control border border-border px-4 text-sm text-text-secondary transition hover:border-border-light hover:text-text-primary sm:min-h-10"
              @click="close"
            >
              取消
            </button>
            <button
              class="min-h-11 rounded-control bg-accent px-5 text-sm font-semibold text-black transition hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-10"
              :disabled="!confirmReady || importLoading"
              @click="confirmImport"
            >
              {{ importLoading ? '导入中…' : '确认导入' }}
            </button>
          </div>
        </footer>
      </div>
    </div>
  </Teleport>
</template>
