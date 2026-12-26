<script setup>
// 故事板图（面板链）· 段级产物入口
// 定位：一段 = 一张 N 格 CLEAN_GRID 面板图（Skill storyboard-sheet-template）。
// 与「场景九宫格」不是一件事：九宫格是无人场景的多机位，本图是有人的动作相位。
// 先用「规划」看清格数与相位（dryRun，不计费），确认后再出图（会计费，二次确认）。
import { ref, computed, watch } from 'vue'
import { api } from '../services/api'
import { confirmDialog, toastInfo } from '../services/dialog'

const props = defineProps({
  modelValue: { type: Boolean, default: false },
  scenes: { type: Array, default: () => [] },
})
const emit = defineEmits(['update:modelValue', 'generated'])

const busyKey = ref('')
const plans = ref({}) // segmentId → plan（dry-run 结果）
const local = ref({}) // segmentId → { url, plan }（本次会话内新出的图）
const previewUrl = ref('')

const rows = computed(() => {
  const out = []
  for (const scene of props.scenes || []) {
    for (const seg of scene.segments || []) {
      const patch = local.value[seg.id] || {}
      out.push({
        key: `${scene.id}-${seg.id}`,
        sceneTitle: scene.title || '未命名场次',
        segmentId: seg.id,
        segmentNumber: seg.segmentNumber,
        duration: seg.duration,
        shotCount: (seg.shotIds || []).length,
        url: patch.url || seg.storyboardSheetUrl || '',
        meta: patch.plan || seg.storyboardSheet || null,
        // 分镜改过（景别/机位/画面/动作/人物）→ 图与当前分镜对不上，提示重出
        stale: patch.url ? false : (seg.storyboardSheetStale === true),
      })
    }
  }
  return out
})

const totalShots = computed(() => rows.value.reduce((n, r) => n + r.shotCount, 0))

watch(
  () => props.modelValue,
  (v) => {
    if (v) {
      plans.value = {}
      local.value = {}
      previewUrl.value = ''
      busyKey.value = ''
    }
  },
)

function close() {
  if (busyKey.value) return
  emit('update:modelValue', false)
}

async function plan(row) {
  busyKey.value = row.key
  try {
    const r = await api.generateStoryboardSheet({ segmentId: row.segmentId, dryRun: true })
    if (!r?.success) throw new Error(r?.error || '规划失败')
    plans.value = { ...plans.value, [row.segmentId]: r.plan }
  } catch (e) {
    toastInfo('规划失败', { detail: e?.message || '请稍后重试' })
  } finally {
    busyKey.value = ''
  }
}

async function generate(row) {
  const p = plans.value[row.segmentId] || row.meta || null
  const ok = await confirmDialog({
    title: '生成故事板图',
    description: '一段生成一张 N 格面板图。这是生图请求，会消耗生图额度。',
    details: [
      { label: '段', value: `${row.sceneTitle} · 段${row.segmentNumber}（${row.shotCount} 镜 / ${row.duration}s）` },
      { label: '面板', value: p ? `${p.gridCount} 格 · ${p.layout}` : '未规划（将按动作拍点自动拆格）' },
      ...(p?.belowMin ? [{ label: '提示', value: '本段可拆格数低于建议下限，不会补假格', tone: 'warn' }] : []),
    ],
    confirmText: '生成',
  })
  if (!ok) return
  busyKey.value = row.key
  try {
    const r = await api.generateStoryboardSheet({ segmentId: row.segmentId })
    if (!r?.success || !(r.storyboardSheetUrl || r.url)) throw new Error(r?.error || '生成失败')
    local.value = {
      ...local.value,
      [row.segmentId]: { url: r.storyboardSheetUrl || r.url, plan: r.plan || p },
    }
    emit('generated', { segmentId: row.segmentId, url: r.storyboardSheetUrl || r.url })
    toastInfo('故事板图已生成', { detail: `${r.plan?.gridCount || '?'} 格 · ${r.plan?.layout || ''}` })
  } catch (e) {
    toastInfo('生成失败', { detail: e?.message || '请稍后重试', duration: 0 })
  } finally {
    busyKey.value = ''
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
      <div class="flex max-h-[86vh] w-[720px] max-w-[95vw] flex-col overflow-hidden rounded-2xl border border-border bg-bg-card shadow-2xl">
        <div class="flex shrink-0 items-center justify-between border-b border-border px-5 py-3.5">
          <div>
            <h2 class="text-base font-semibold text-white">故事板图</h2>
            <p class="mt-0.5 text-[11px] text-text-muted">
              一段一张面板图，按动作拍点拆格。先「规划」看格数与相位（不计费），再决定是否出图。
            </p>
          </div>
          <button
            class="flex h-7 w-7 items-center justify-center rounded-md text-text-muted transition hover:bg-bg-hover hover:text-white"
            :disabled="!!busyKey"
            @click="close"
          >
            <svg class="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div class="flex-1 overflow-y-auto px-5 py-4">
          <p v-if="!rows.length" class="py-10 text-center text-sm text-text-muted">
            本集还没有段数据，请先生成或导入分镜。
          </p>
          <p v-else class="mb-3 text-[11px] text-text-muted">
            共 {{ rows.length }} 段 / {{ totalShots }} 镜。格数由每段动作拍点决定，不足下限不补假格。
          </p>

          <div class="space-y-2">
            <div
              v-for="row in rows"
              :key="row.key"
              class="rounded-lg border border-border bg-bg-secondary/40 px-3 py-2.5"
            >
              <div class="flex items-center gap-3">
                <div class="min-w-0 flex-1">
                  <div class="truncate text-xs text-white">
                    {{ row.sceneTitle }} · 段{{ row.segmentNumber }}
                    <span class="text-text-muted">（{{ row.shotCount }} 镜 / {{ row.duration }}s）</span>
                  </div>
                  <div class="mt-0.5 text-[11px] text-text-muted">
                    <template v-if="row.meta">{{ row.meta.gridCount }} 格 · {{ row.meta.layout }}</template>
                    <template v-else>尚未生成</template>
                    <span v-if="row.stale" class="ml-1 text-amber-400">· 分镜已改，建议重出</span>
                  </div>
                </div>

                <button
                  class="h-7 rounded-control border border-border px-2 text-[11px] text-text-secondary transition hover:border-border-light hover:text-white disabled:opacity-40"
                  :disabled="!!busyKey"
                  @click="plan(row)"
                >
                  规划
                </button>
                <button
                  class="h-7 rounded-control border border-border px-2 text-[11px] text-text-secondary transition hover:border-border-light hover:text-white disabled:opacity-40"
                  :disabled="!!busyKey"
                  @click="generate(row)"
                >
                  {{ busyKey === row.key ? '生成中…' : (row.url ? '重出' : '出图') }}
                </button>
                <button
                  v-if="row.url"
                  class="h-7 rounded-control border border-border px-2 text-[11px] text-text-secondary transition hover:border-border-light hover:text-white"
                  @click="previewUrl = row.url"
                >
                  查看
                </button>
                <img
                  v-if="row.url"
                  :src="row.url"
                  alt="故事板缩略图"
                  class="h-10 w-16 cursor-pointer rounded border border-border object-cover"
                  @click="previewUrl = row.url"
                />
              </div>

              <div v-if="plans[row.segmentId]" class="mt-2 border-t border-border/60 pt-2">
                <div class="mb-1 flex items-center gap-2 text-[11px] text-text-muted">
                  <span>规划：{{ plans[row.segmentId].gridCount }} 格 · {{ plans[row.segmentId].layout }}</span>
                  <span v-if="plans[row.segmentId].belowMin" class="text-amber-400">低于建议下限（不补假格）</span>
                </div>
                <div class="flex flex-wrap gap-1">
                  <span
                    v-for="p in plans[row.segmentId].panels"
                    :key="p.id"
                    class="rounded bg-bg-card px-1.5 py-0.5 text-[10px] text-text-secondary"
                    :title="`${p.camera}｜${(p.cast || []).join('、')}｜${p.action}`"
                  >{{ p.id }} {{ p.phase }}</span>
                </div>
                <p v-for="(n, i) in plans[row.segmentId].notes" :key="i" class="mt-1 text-[11px] text-amber-400">
                  {{ n }}
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div
        v-if="previewUrl"
        class="absolute inset-0 z-10 flex items-center justify-center bg-black/80 p-6"
        @click.self="previewUrl = ''"
      >
        <img :src="previewUrl" alt="故事板大图" class="max-h-full max-w-full rounded-lg object-contain" />
      </div>
    </div>
  </Teleport>
</template>
