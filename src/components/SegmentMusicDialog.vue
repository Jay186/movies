<script setup>
// 按段落铺音乐（BGM Cue 的 C 端形态）
// 设计取舍：不暴露「cue / 时间码 / dB」这些执行层概念，用户只回答一件事——
// 「这一段配什么曲子、多大声」。进出点由段边界自动换算，空着 = 该段静默。
//
// 时间轴口径（重要）：compose 只拼接**已出片**的段，所以 cue 的起止秒只能按有片的段累计；
// 未出片的段不占成片时间轴，界面上明确标注，避免用户以为配了却听不到。
import { ref, computed, watch } from 'vue'
import { api } from '../services/api'
import { toastInfo, toastSuccess } from '../services/dialog'

const props = defineProps({
  modelValue: { type: Boolean, default: false },
  episodeId: { type: [Number, String], default: null },
  segments: { type: Array, default: () => [] },
  bgmFiles: { type: Array, default: () => [] },
})
const emit = defineEmits(['update:modelValue', 'saved'])

// 三档音量对应 Skill 的 BGM −14~−18 dB（相对对白）：0.22≈−13、0.15≈−16.5、0.10≈−20
const LEVELS = [
  { key: 'low', label: '轻', volume: 0.10 },
  { key: 'mid', label: '中', volume: 0.15 },
  { key: 'high', label: '响', volume: 0.22 },
]

const pick = ref({})
const level = ref({})
const loading = ref(false)
const saving = ref(false)
const loaded = ref(false)

const rows = computed(() => props.segments || [])
const withVideoRows = computed(() => rows.value.filter((r) => r.hasVideo))
const configuredCount = computed(() => withVideoRows.value.filter((r) => pick.value[r.id]).length)
const musicModeHint = computed(() => configuredCount.value > 0
  ? `已配置 ${configuredCount.value} 段段落配乐：保存后合成以这里的段落配置为准（「设置」里的整片 BGM 下拉不生效）；留空的段没有背景音乐。`
  : '当前未选任何段落音乐：保存后合成按「设置」里的整片背景音乐处理（若下拉选「无 BGM」，成片不加背景音乐）。')

// 只累计已出片的段：与 generate-post 的 compose 拼接顺序同口径
//（场景号 → 段号，且只取 video_url 非空的段）。
const timeline = computed(() => {
  const map = new Map()
  let t = 0
  for (const r of rows.value) {
    if (!r.hasVideo) continue
    const d = Math.max(0, Number(r.duration) || 0)
    map.set(r.id, { start: t, end: t + d })
    t += d
  }
  return map
})
const totalSeconds = computed(() => {
  let max = 0
  for (const s of timeline.value.values()) max = Math.max(max, s.end)
  return Math.round(max * 10) / 10
})

async function load() {
  if (!props.episodeId) return
  loading.value = true
  try {
    const r = await api.getBgmCues(props.episodeId)
    const cues = Array.isArray(r?.cues) ? r.cues : []
    const p = {}
    const l = {}
    for (const c of cues) {
      // 用起点秒反查所属段（段边界不重叠，容差 0.05s）
      for (const [segId, span] of timeline.value) {
        if (Math.abs(span.start - Number(c.start_sec)) < 0.05) {
          p[segId] = c.file
          const v = Number(c.volume) || 0.15
          l[segId] = v <= 0.11 ? 'low' : v >= 0.19 ? 'high' : 'mid'
          break
        }
      }
    }
    pick.value = p
    level.value = l
    loaded.value = true
  } catch (e) {
    toastInfo('读取段落音乐失败', { detail: e?.message || '请稍后重试' })
  } finally {
    loading.value = false
  }
}

watch(
  () => props.modelValue,
  (v) => {
    if (v) {
      pick.value = {}
      level.value = {}
      loaded.value = false
      load()
    }
  },
)

function close() {
  if (saving.value) return
  emit('update:modelValue', false)
}

function clearAll() {
  pick.value = {}
}

async function save() {
  if (!props.episodeId) return
  saving.value = true
  try {
    const cues = []
    for (const r of withVideoRows.value) {
      const file = pick.value[r.id]
      if (!file) continue
      const span = timeline.value.get(r.id)
      if (!span || span.end <= span.start) continue
      const lv = LEVELS.find((x) => x.key === (level.value[r.id] || 'mid')) || LEVELS[1]
      cues.push({
        startSec: span.start,
        endSec: span.end,
        file,
        volume: lv.volume,
        fadeInSec: 0.5,
        fadeOutSec: 1,
      })
    }
    await api.saveBgmCues({ episodeId: Number(props.episodeId), cues })
    emit('saved', cues.length)
    toastSuccess(cues.length ? `已按段落配置 ${cues.length} 段音乐` : '已清空段落音乐', {
      detail: cues.length ? '合成时整片背景音乐会以段落配置为准（整片 BGM 下拉不生效）' : '合成将按「设置」里的整片 BGM（或「无 BGM」）处理',
    })
    emit('update:modelValue', false)
  } catch (e) {
    // 后端会逐条报「第 N 条结束时间必须晚于开始」这类可操作错误，原样带出
    toastInfo('保存失败', { detail: e?.message || '请稍后重试', duration: 0 })
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="modelValue"
      class="fixed inset-0 z-[70] flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
      @click.self="close"
    >
      <div class="flex max-h-[86vh] w-[640px] max-w-[95vw] flex-col overflow-hidden rounded-2xl border border-border bg-bg-card shadow-2xl">
        <div class="flex shrink-0 items-start justify-between border-b border-border px-5 py-3.5">
          <div>
            <h2 class="text-base font-semibold text-white">按段落铺音乐</h2>
            <p class="mt-0.5 text-[11px] leading-relaxed text-text-muted">
              每一段配一首曲子，留空就是静默。音乐在成片里的进出点由段边界自动对齐。
            </p>
          </div>
          <button
            class="mt-0.5 flex h-7 w-7 items-center justify-center rounded-md text-text-muted transition hover:bg-bg-hover hover:text-white"
            :disabled="saving"
            @click="close"
          >
            <svg class="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div class="flex-1 overflow-y-auto px-5 py-4">
          <p v-if="loading" class="py-8 text-center text-sm text-text-muted">读取中…</p>
          <p v-else-if="!rows.length" class="py-10 text-center text-sm text-text-muted">
            本集还没有段数据，请先在分镜页生成分镜。
          </p>

          <template v-else>
            <div class="mb-3 rounded-lg border border-border bg-bg-secondary/50 px-3 py-2 text-[11px] leading-relaxed text-text-secondary">
              {{ musicModeHint }}
            </div>
            <div class="mb-2 flex items-center justify-between text-[11px] text-text-muted">
              <span>成片时间轴 {{ totalSeconds }}s · 已出片 {{ withVideoRows.length }}/{{ rows.length }} 段</span>
              <span v-if="configuredCount">已配置 {{ configuredCount }} 段</span>
            </div>

            <div class="overflow-hidden rounded-lg border border-border">
              <div class="grid grid-cols-[1fr_150px_120px] gap-2 border-b border-border bg-bg-secondary/60 px-3 py-1.5 text-[11px] text-text-muted">
                <span>段</span>
                <span>音乐</span>
                <span>音量</span>
              </div>

              <div
                v-for="(row, i) in rows"
                :key="row.id"
                class="grid grid-cols-[1fr_150px_120px] items-center gap-2 px-3 py-1.5 text-xs"
                :class="i ? 'border-t border-border/60' : ''"
              >
                <div class="min-w-0">
                  <div class="truncate text-text-primary">{{ row.label }}</div>
                  <div class="text-[10px] text-text-muted">
                    {{ Math.round((Number(row.duration) || 0) * 10) / 10 }}s
                    <span v-if="!row.hasVideo" class="text-amber-400">· 未出片，不占时间轴</span>
                  </div>
                </div>

                <select
                  v-model="pick[row.id]"
                  :disabled="!row.hasVideo || saving"
                  class="h-7 w-full rounded-control border border-border bg-bg-secondary px-1.5 text-[11px] text-text-secondary outline-none transition hover:border-border-light disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <option value="">静默</option>
                  <option v-for="f in bgmFiles" :key="f" :value="f">{{ f }}</option>
                </select>

                <div class="flex items-center gap-1">
                  <button
                    v-for="lv in LEVELS"
                    :key="lv.key"
                    class="h-6 flex-1 rounded-control border text-[10px] transition disabled:opacity-40"
                    :class="(level[row.id] || 'mid') === lv.key
                      ? 'border-accent/60 bg-accent/10 text-accent'
                      : 'border-border text-text-muted hover:border-border-light'"
                    :disabled="!row.hasVideo || !pick[row.id] || saving"
                    @click="level[row.id] = lv.key"
                  >{{ lv.label }}</button>
                </div>
              </div>
            </div>

            <p class="mt-2 text-[11px] leading-relaxed text-text-muted">
              未出片的段不会进入成片，因此不参与时间轴；补出后再回来配即可。
            </p>
          </template>
        </div>

        <div class="flex shrink-0 items-center justify-between gap-3 border-t border-border px-5 py-3.5">
          <button
            class="rounded-lg border border-border px-3 py-1.5 text-xs text-text-secondary transition hover:border-border-light hover:text-white disabled:opacity-40"
            :disabled="!loaded || saving || !configuredCount"
            @click="clearAll"
          >
            全部清空
          </button>
          <div class="flex gap-2">
            <button
              class="rounded-lg border border-border px-4 py-2 text-sm text-text-secondary transition hover:border-border-light hover:text-white"
              :disabled="saving"
              @click="close"
            >
              取消
            </button>
            <button
              class="rounded-lg bg-accent px-4 py-2 text-sm font-medium text-black transition hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
              :disabled="saving || !loaded"
              @click="save"
            >
              {{ saving ? '保存中…' : '保存段落音乐' }}
            </button>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>
