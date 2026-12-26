<script setup>
import { computed, ref } from 'vue'
import { useRouter } from 'vue-router'
import { toastSuccess, toastError } from '../services/dialog'
import { convertScriptFormat } from '../utils/scriptFormatConverter'

const router = useRouter()
const inputText = ref('')
const outputText = ref('')
const converted = ref(false)

// 转换结果全量保留：stats 供概览，suspects 供「名：文本」歧义行就地确认。
// decisions 是人工裁决表（键 = suspects[].id），改判后重新跑纯函数转换（幂等）。
const stats = ref(null)
const suspects = ref([])
const decisions = ref({})
const showSuspects = ref(false)
let lastRaw = ''

const pendingSuspects = computed(() => suspects.value.length)

function run(raw, dc) {
  try {
    const res = convertScriptFormat(raw, { style: 'redfruit', decisions: dc })
    outputText.value = res.text
    stats.value = res.stats
    suspects.value = res.suspects || []
    converted.value = true
  } catch (e) {
    toastError('转换失败：' + (e?.message || '未知错误'))
  }
}

function runConvert() {
  const raw = inputText.value
  if (!raw.trim()) {
    toastError('请先粘贴文本内容')
    return
  }
  // 文本变了 = 裁决基线变了（suspect 序号按行序重新编），旧 decisions 必须作废；
  // 文本没变（只是重跑）则保留已做的改判
  if (raw !== lastRaw) {
    decisions.value = {}
    showSuspects.value = false
    lastRaw = raw
  }
  run(raw, decisions.value)
}

// 改判：按原文重算，保证 parse(serialize(x)) 一致；会覆盖右侧手动微调（已在 UI 明示）
function setDecision(id, value) {
  decisions.value = { ...decisions.value, [id]: value }
  run(inputText.value, decisions.value)
}

function decisionOf(id) {
  return decisions.value[id] || 'action'
}

function resetAll() {
  inputText.value = ''
  outputText.value = ''
  converted.value = false
  stats.value = null
  suspects.value = []
  decisions.value = {}
  showSuspects.value = false
  lastRaw = ''
}

async function copyOutput() {
  if (!outputText.value.trim()) return
  try {
    await navigator.clipboard.writeText(outputText.value)
    toastSuccess('已复制到剪贴板')
  } catch {
    toastError('复制失败，请手动选择文本复制')
  }
}

function downloadOutput() {
  const text = outputText.value
  if (!text.trim()) return
  const pad = (n) => String(n).padStart(2, '0')
  const d = new Date()
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`
  try {
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `剧本格式化_${stamp}.txt`
    a.click()
    URL.revokeObjectURL(url)
    toastSuccess('已导出为纯文本')
  } catch {
    toastError('导出失败')
  }
}
</script>

<template>
  <div class="min-h-screen bg-bg-primary text-text-primary">
    <div class="mx-auto max-w-7xl px-4 py-5 sm:px-6 sm:py-6">
      <header class="mb-5 flex items-start justify-between gap-4">
        <div>
          <h1 class="text-lg font-semibold tracking-tight text-text-primary">文本转剧本</h1>
          <p class="mt-1 max-w-2xl text-xs leading-5 text-text-secondary">
            粘贴原始文本（小说片段、大纲），一键转换为红果格式剧本。转换后点「复制全文」，回剧本页用「导入剧本」入库（自动备份旧稿，可体检场数与对白）。
          </p>
        </div>
        <button
          class="min-h-11 shrink-0 rounded-control border border-border px-4 text-xs text-text-secondary transition hover:border-border-light hover:text-text-primary sm:min-h-10"
          @click="router.push('/script')"
        >
          返回剧本页
        </button>
      </header>

      <main class="grid gap-5 lg:grid-cols-2">
        <section class="flex min-w-0 flex-col" aria-labelledby="script-input-label">
          <div class="mb-2 flex items-center justify-between gap-3">
            <label id="script-input-label" for="script-input" class="text-sm font-medium text-text-primary">原始文本</label>
            <span class="text-xs text-text-muted">{{ inputText.length }} 字</span>
          </div>
          <textarea
            id="script-input"
            v-model="inputText"
            class="h-[46vh] min-h-[18rem] w-full resize-none rounded-control border border-border bg-bg-secondary p-4 font-mono text-base leading-7 text-text-primary placeholder-text-muted outline-none transition focus:border-accent/60 sm:text-sm lg:h-[62vh]"
            placeholder="在此粘贴小说片段、大纲或半格式剧本……"
            spellcheck="false"
          />
          <div class="mt-3 flex flex-wrap items-center gap-2">
            <button
              class="min-h-11 rounded-control bg-accent px-5 text-sm font-semibold text-black transition hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
              :disabled="!inputText.trim()"
              @click="runConvert"
            >
              转换为剧本
            </button>
            <button
              class="min-h-11 rounded-control border border-border px-4 text-sm text-text-secondary transition hover:border-border-light hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50"
              :disabled="!inputText && !outputText"
              @click="resetAll"
            >
              清空
            </button>
          </div>
        </section>

        <section class="flex min-w-0 flex-col" aria-labelledby="script-output-label" aria-live="polite">
          <div class="mb-2 flex min-h-6 flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <label id="script-output-label" for="script-output" class="text-sm font-medium text-text-primary">完整剧本</label>
            <div v-if="converted && stats" class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-text-muted">
              <span>场数 <b class="font-medium text-text-secondary">{{ stats.scenes }}</b></span>
              <span>对白 <b class="font-medium text-text-secondary">{{ stats.dialogues }}</b></span>
              <span>角色 <b class="font-medium text-text-secondary">{{ stats.characters.length }}</b></span>
              <span v-if="stats.unknownSpeakers" class="text-warn">待补说话人 <b class="font-medium">{{ stats.unknownSpeakers }}</b></span>
              <span v-if="stats.inferredHeadings" class="text-warn">推断场标 <b class="font-medium">{{ stats.inferredHeadings }}</b></span>
            </div>
          </div>
          <textarea
            id="script-output"
            v-model="outputText"
            class="h-[46vh] min-h-[18rem] w-full resize-none rounded-control border border-border bg-bg-secondary p-4 font-mono text-base leading-7 text-text-primary placeholder-text-muted outline-none transition focus:border-accent/60 sm:text-sm lg:h-[62vh]"
            placeholder="转换后的完整剧本会显示在这里"
            spellcheck="false"
          />
          <div v-if="pendingSuspects" class="mt-3 overflow-hidden rounded-control border border-warn/40">
            <button
              type="button"
              class="flex w-full items-center justify-between gap-3 bg-warn/10 px-3.5 py-2.5 text-left transition hover:bg-warn/15"
              :aria-expanded="showSuspects"
              @click="showSuspects = !showSuspects"
            >
              <span class="text-xs leading-5 text-warn">
                <b class="font-medium">{{ pendingSuspects }}</b> 行「名：文本」判不出是角色对白还是小标题，已按动作行原样保留（内容未丢）
              </span>
              <span class="shrink-0 text-xs font-medium text-warn">{{ showSuspects ? '收起' : '展开确认' }}</span>
            </button>
            <div v-if="showSuspects" class="border-t border-warn/30 px-3.5 py-3">
              <p class="mb-2.5 text-xs leading-5 text-text-muted">
                逐行点「台词」可改判为对白。改判会按左侧原文重新生成，右侧的手动微调会被覆盖。
              </p>
              <ul class="max-h-64 space-y-2 overflow-y-auto pr-1">
                <li
                  v-for="s in suspects"
                  :key="s.id"
                  class="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded border border-border bg-bg-secondary px-3 py-2"
                >
                  <code class="min-w-0 flex-1 break-all font-mono text-xs leading-5 text-text-primary">{{ s.raw }}</code>
                  <div class="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      class="rounded border px-2 py-0.5 text-micro transition disabled:cursor-not-allowed"
                      :class="decisionOf(s.id) === 'action' ? 'border-warn/45 bg-warn/15 text-warn' : 'border-border text-text-muted hover:border-border-light hover:text-text-primary'"
                      @click="setDecision(s.id, 'action')"
                    >
                      动作
                    </button>
                    <button
                      type="button"
                      class="rounded border px-2 py-0.5 text-micro transition disabled:cursor-not-allowed"
                      :class="decisionOf(s.id) === 'dialogue' ? 'border-warn/45 bg-warn/15 text-warn' : 'border-border text-text-muted hover:border-border-light hover:text-text-primary'"
                      @click="setDecision(s.id, 'dialogue')"
                    >
                      台词
                    </button>
                  </div>
                </li>
              </ul>
            </div>
          </div>

          <div v-if="converted" class="mt-3 flex flex-wrap items-center gap-2">
            <button
              class="min-h-11 rounded-control border border-border px-4 text-sm text-text-secondary transition hover:border-border-light hover:text-text-primary sm:min-h-10"
              @click="copyOutput"
            >
              复制全文
            </button>
            <button
              class="min-h-11 rounded-control border border-border px-4 text-sm text-text-secondary transition hover:border-border-light hover:text-text-primary sm:min-h-10"
              @click="downloadOutput"
            >
              下载 .txt
            </button>
          </div>
        </section>
      </main>
    </div>
  </div>
</template>
