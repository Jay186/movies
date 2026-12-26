<script setup>
// 剧情分镜格（推演宫格）弹窗 · §3.2 L5+ · 每场一张
// 与 StoryboardSheetDialog 同型：dryRun 规划→二次确认出图。
// 入口：StoryboardView.vue 给「按场次生成剧情分镜格」按钮（每场一个入口）。

import { ref, computed, watch } from 'vue'
import { api } from '../services/api'
import { confirmDialog, toastInfo, toastError } from '../services/dialog'

const props = defineProps({
  modelValue: { type: Boolean, default: false },
  scenes: { type: Array, default: () => [] },  // store.storyboardScenes，含每场 shots
})
const emit = defineEmits(['update:modelValue', 'generated'])

const LAYOUTS = [
  { key: '3x3', label: '3×3（默认）', cells: 9 },
  { key: '2x3', label: '2×3（中）', cells: 6 },
  { key: '2x2', label: '2×2（简）', cells: 4 },
]

const busyKey = ref('')
const plans = ref({})  // sceneId → meta + prompt
const local = ref({})  // sceneId → url
const previewUrl = ref('')

const rows = computed(() => {
  const out = []
  for (const scene of props.scenes || []) {
    const shots = scene.shotIds?.length ? scene.shotIds : (scene.shots || [])
    const patch = local.value[scene.id] || {}
    out.push({
      key: `scene-${scene.id}`,
      sceneId: scene.id,
      sceneTitle: scene.title || '未命名场次',
      shotCount: shots.length,
      url: patch.url || scene.plotGridUrl || '',
      meta: patch.meta || scene.plotGridMeta || null,
      stale: patch.url ? false : (scene.plotGridStale === true),
    })
  }
  return out
})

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
    const r = await api.generatePlotDeductionGrid({ sceneId: row.sceneId, dryRun: true })
    if (!r?.success) throw new Error(r?.error || '规划失败')
    plans.value = { ...plans.value, [row.sceneId]: { meta: r.meta, prompt: r.prompt, judgement: r.judgement } }
  } catch (e) {
    toastError('规划失败', { detail: e?.message || '请稍后重试' })
  } finally {
    busyKey.value = ''
  }
}

async function generate(row) {
  const p = plans.value[row.sceneId] || row.meta || null
  // 取 layout：用户没选时按格数自动判定（4 格→2x2，6 格→2x3，9 格→3x3）
  let layout = '3x3'
  if (p?.meta?.layout) layout = p.meta.layout
  else if (row.shotCount <= 4) layout = '2x2'
  else if (row.shotCount <= 6) layout = '2x3'
  const ok = await confirmDialog({
    title: '生成剧情分镜格',
    description: '一场戏一张多格连续叙事图（不进投喂、不占素材槽，仅作预演与构图参考）。',
    details: [
      { label: '场次', value: `${row.sceneTitle}（${row.shotCount} 镜）` },
      { label: '布局', value: `${layout} = ${(layout === '3x3' ? 9 : layout === '2x3' ? 6 : 4)} 格` },
      { label: '必出', value: p?.judgement?.required ? `是（${p.judgement.reason}）` : '否（豁免）' },
    ],
    confirmText: '生成',
  })
  if (!ok) return
  busyKey.value = row.key
  try {
    const r = await api.generatePlotDeductionGrid({ sceneId: row.sceneId, dryRun: false, layout })
    if (!r?.success || !(r.plotGridUrl || r.url)) throw new Error(r?.error || '生成失败')
    local.value = {
      ...local.value,
      [row.sceneId]: { url: r.plotGridUrl || r.url, meta: r.meta || p?.meta },
    }
    emit('generated', { sceneId: row.sceneId, url: r.plotGridUrl || r.url })
    toastInfo('剧情分镜格已生成', { detail: `${r.meta?.cells || '?'} 格 · ${r.meta?.layout || layout}` })
  } catch (e) {
    toastError('生成失败', { detail: e?.message || '请稍后重试', duration: 0 })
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
            <h2 class="text-base font-semibold text-white">剧情分镜格</h2>
            <p class="mt-0.5 text-[11px] text-text-muted">
              一场戏一张多格连续叙事图（与故事板图不同——一个是叙事瞬间，一个是动作相位）；不占视频素材槽，仅作预演与构图参考。
            </p>
          </div>
          <button class="text-text-muted hover:text-text-primary" @click="close">×</button>
        </div>

        <div class="min-h-0 flex-1 overflow-y-auto p-5">
          <div v-if="!rows.length" class="py-12 text-center text-sm text-text-muted">还没有场次</div>
          <div v-else class="space-y-3">
            <div
              v-for="row in rows"
              :key="row.key"
              class="rounded-lg border border-border bg-bg-secondary p-3"
            >
              <div class="flex items-center justify-between">
                <div>
                  <div class="text-sm font-medium text-text-primary">{{ row.sceneTitle }}</div>
                  <div class="mt-0.5 text-[11px] text-text-muted">{{ row.shotCount }} 镜</div>
                </div>
                <div class="flex gap-2">
                  <button
                    class="rounded border border-border px-3 py-1 text-[11px] text-text-secondary transition hover:border-accent/50 hover:text-white disabled:opacity-40"
                    :disabled="busyKey === row.key"
                    @click="plan(row)"
                  >{{ busyKey === row.key ? '规划中…' : '规划' }}</button>
                  <button
                    class="rounded bg-accent px-3 py-1 text-[11px] font-medium text-black transition hover:bg-accent/90 disabled:opacity-40"
                    :disabled="busyKey === row.key"
                    @click="generate(row)"
                  >{{ busyKey === row.key ? '出图中…' : (row.url ? '重新生成' : '生成') }}</button>
                </div>
              </div>
              <div v-if="plans[row.sceneId]?.meta" class="mt-2 text-[11px] text-text-secondary">
                <span class="rounded bg-bg-hover px-1.5 py-0.5">{{ plans[row.sceneId].meta.layout }} · {{ plans[row.sceneId].meta.cells }} 格</span>
                <span v-if="plans[row.sceneId].judgement?.required" class="ml-2 rounded bg-accent/10 px-1.5 py-0.5 text-accent">必出·{{ plans[row.sceneId].judgement.reason }}</span>
                <span v-else class="ml-2 rounded bg-amber-500/10 px-1.5 py-0.5 text-amber-500">豁免·过场/空镜</span>
              </div>
              <div v-if="row.url" class="mt-2 overflow-hidden rounded-lg border border-border bg-black">
                <img :src="row.url" :alt="`${row.sceneTitle}剧情分镜格`" class="w-full object-contain" />
              </div>
              <div v-if="row.stale" class="mt-1 text-[11px] text-amber-500">分镜已变更，剧情分镜格过时</div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>