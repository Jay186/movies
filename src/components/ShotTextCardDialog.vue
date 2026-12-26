<script setup>
// SHOT_TEXT 卡（分镜线稿卡）弹窗 · §3.3 L5+ · 每镜一张
// 与 StoryboardSheetDialog / PlotDeductionGridDialog 同型。
// 两个部件：①俯视走位平面图（每段一张，置顶） + ②逐镜画面格（每镜一张，纵列）
// 给人看的预演件：不进投喂、不入资产图册、不占素材槽。

import { ref, computed, watch } from 'vue'
import { api } from '../services/api'
import { confirmDialog, toastInfo, toastError } from '../services/dialog'

const props = defineProps({
  modelValue: { type: Boolean, default: false },
  scenes: { type: Array, default: () => [] },
})
const emit = defineEmits(['update:modelValue', 'generated'])

const busyKey = ref('')
const plans = ref({})  // shotId → { topviewPrompt, shotcardPrompt, meta, judgement }
const local = ref({})  // shotId → { topviewUrl, shotcardUrl }
const previewTab = ref('topview')

// 展开行：每镜一行，含场号/段号/镜号/部件①url/部件②url/必出判定
const rows = computed(() => {
  const out = []
  for (const scene of props.scenes || []) {
    for (const shot of scene.shots || []) {
      const patch = local.value[shot.id] || {}
      out.push({
        key: `shot-${shot.id}`,
        shotId: shot.id,
        shotNumber: shot.shot_number || shot.shotNumber || '',
        sceneTitle: scene.title || '未命名场次',
        sceneNumber: scene.scene_number || scene.sceneNumber || '',
        duration: shot.duration || 0,
        topviewUrl: patch.topviewUrl || shot.shotTextTopviewUrl || '',
        shotcardUrl: patch.shotcardUrl || shot.shotTextCardUrl || '',
        meta: patch.meta || shot.shotTextMeta || null,
        stale: patch.topviewUrl ? false : (shot.shotTextStale === true),
      })
    }
  }
  return out
})

watch(
  () => props.modelValue,
  (v) => {
    if (v) {
      plans.value = {}
      local.value = {}
      previewTab.value = 'topview'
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
    const r = await api.generateShotTextCard({ shotId: row.shotId, dryRun: true })
    if (!r?.success) throw new Error(r?.error || '规划失败')
    plans.value = { ...plans.value, [row.shotId]: { meta: r.meta, topviewPrompt: r.topviewPrompt, shotcardPrompt: r.shotcardPrompt, judgement: r.judgement } }
  } catch (e) {
    toastError('规划失败', { detail: e?.message || '请稍后重试' })
  } finally {
    busyKey.value = ''
  }
}

async function generate(row) {
  const p = plans.value[row.shotId] || row.meta || null
  const ok = await confirmDialog({
    title: '生成 SHOT_TEXT 卡',
    // 告警可达性（2026-10-23）：俯视图的核心输入是段级调度卡，缺了它出的是半残图
    // （只有机位与场景结构，没有走位）。生成前明说，避免把"没有走位"的图当调度依据。
    description: p?.meta?.blockingPlanMissing
      ? '本段没有段级站位声明——俯视图只会画出场景结构与机位，不含走位（也不会让模型编造）。要走位图请先补段级调度卡（分镜页 → 段头调度）。'
      : '每镜一张分镜线稿卡（俯视走位图 + 逐镜画面格）+每段一张俯视图。不进投喂、不占素材槽，仅作预演。',
    details: [
      { label: '镜', value: `${row.sceneTitle} · 段内 ${row.shotNumber}（${row.duration}s）` },
      { label: '必出', value: p?.judgement?.required ? `是（${p.judgement.reason}）` : '否（豁免）' },
      ...(p?.meta?.blockingPlanMissing ? [{ label: '段级调度卡', value: '缺失（俯视图无走位）' }] : []),
    ],
    confirmText: '生成',
  })
  if (!ok) return
  busyKey.value = row.key
  try {
    const r = await api.generateShotTextCard({ shotId: row.shotId, dryRun: false })
    if (!r?.success || !(r.topviewUrl || r.shotcardUrl)) throw new Error(r?.error || '生成失败')
    local.value = {
      ...local.value,
      [row.shotId]: { topviewUrl: r.topviewUrl || '', shotcardUrl: r.shotcardUrl || '', meta: r.meta || p?.meta },
    }
    emit('generated', { shotId: row.shotId, topviewUrl: r.topviewUrl, shotcardUrl: r.shotcardUrl })
    toastInfo('SHOT_TEXT 卡已生成', { detail: `俯视图 ${r.topviewUrl ? '✓' : '✗'} · 镜画面 ${r.shotcardUrl ? '✓' : '✗'}` })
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
      <div class="flex max-h-[86vh] w-[820px] max-w-[95vw] flex-col overflow-hidden rounded-2xl border border-border bg-bg-card shadow-2xl">
        <div class="flex shrink-0 items-center justify-between border-b border-border px-5 py-3.5">
          <div>
            <h2 class="text-base font-semibold text-white">SHOT_TEXT 卡</h2>
            <p class="mt-0.5 text-[11px] text-text-muted">
              每镜一张分镜线稿卡（俯视走位 + 逐镜画面 + 台词搬运），不进投喂、不占素材槽，仅作预演与团队交接。
            </p>
          </div>
          <button class="text-text-muted hover:text-text-primary" @click="close">×</button>
        </div>

        <div class="min-h-0 flex-1 overflow-y-auto p-5">
          <div v-if="!rows.length" class="py-12 text-center text-sm text-text-muted">还没有分镜</div>
          <div v-else class="space-y-3">
            <div
              v-for="row in rows"
              :key="row.key"
              class="rounded-lg border border-border bg-bg-secondary p-3"
            >
              <div class="flex items-center justify-between">
                <div>
                  <div class="flex items-center gap-1.5">
                    <span class="text-sm font-medium text-text-primary">镜 {{ row.shotNumber }}</span>
                    <!-- 段级调度卡缺失：俯视图无走位（告警可达性） -->
                    <span
                      v-if="row.meta?.blockingPlanMissing"
                      class="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-500"
                      title="本段无段级站位声明：俯视图只有机位与场景结构，不含走位"
                    >无调度卡</span>
                  </div>
                  <div class="mt-0.5 text-[11px] text-text-muted">{{ row.sceneTitle }} · {{ row.duration }}s</div>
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
                  >{{ busyKey === row.key ? '出图中…' : (row.shotcardUrl ? '重新生成' : '生成') }}</button>
                </div>
              </div>
              <div v-if="plans[row.shotId]?.meta" class="mt-2 text-[11px] text-text-secondary">
                <span v-if="plans[row.shotId].judgement?.required" class="rounded bg-accent/10 px-1.5 py-0.5 text-accent">必出·{{ plans[row.shotId].judgement.reason }}</span>
                <span v-else class="rounded bg-amber-500/10 px-1.5 py-0.5 text-amber-500">豁免·{{ plans[row.shotId].judgement.reason }}</span>
              </div>
              <div v-if="row.topviewUrl || row.shotcardUrl" class="mt-2 space-y-2">
                <div v-if="row.topviewUrl" class="overflow-hidden rounded-lg border border-border bg-black">
                  <img :src="row.topviewUrl" :alt="`${row.shotNumber} 俯视走位图`" class="w-full object-contain" />
                </div>
                <div v-if="row.shotcardUrl" class="overflow-hidden rounded-lg border border-border bg-black">
                  <img :src="row.shotcardUrl" :alt="`${row.shotNumber} 逐镜画面格`" class="w-full object-contain" />
                </div>
              </div>
              <div v-if="row.stale" class="mt-1 text-[11px] text-amber-500">分镜已变更，SHOT_TEXT 卡过时</div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>