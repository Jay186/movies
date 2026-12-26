<script setup>
import { computed, ref } from 'vue'

const props = defineProps({
  diff: { type: Object, default: null },
  lossReport: { type: Object, default: null },
  sceneMap: { type: Array, default: () => [] },
})

const showUnchanged = ref(false)
const showLossDetails = ref(false)
const rows = computed(() => {
  const lines = Array.isArray(props.diff?.lines) ? props.diff.lines : []
  return showUnchanged.value ? lines : lines.filter((line) => line.type !== 'same')
})
const changedCount = computed(() => (props.diff?.lines || []).filter((line) => line.type !== 'same').length)
</script>

<template>
  <section class="overflow-hidden rounded-control border border-accent/30 bg-bg-primary">
    <header class="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-accent/5 px-4 py-3">
      <div>
        <h3 class="text-sm font-semibold text-text-primary">AI 修复差异确认</h3>
        <p class="mt-1 text-micro leading-4 text-text-muted">左栏为原文，右栏为候选稿；只有点击下方「确认导入」才会写入。</p>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <span class="rounded-tag bg-accent/15 px-2 py-1 text-micro font-medium text-accent">{{ changedCount }} 行变化</span>
        <button
          class="min-h-8 rounded-control border border-border px-2.5 text-micro text-text-secondary transition hover:border-accent/50 hover:text-text-primary"
          @click="showUnchanged = !showUnchanged"
        >
          {{ showUnchanged ? '仅看变化' : '显示全文' }}
        </button>
      </div>
    </header>

    <div v-if="lossReport" class="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-border px-4 py-2.5 text-xs">
      <span class="text-text-secondary">{{ lossReport.summary }}</span>
      <span v-if="lossReport.lostCount" class="text-danger">丢失 {{ lossReport.lostCount }}</span>
      <span v-if="lossReport.addedCount" class="text-warn">新增 {{ lossReport.addedCount }}</span>
      <button
        v-if="lossReport.lostCount || lossReport.addedCount"
        class="min-h-7 text-micro text-accent transition hover:text-accent-hover"
        @click="showLossDetails = !showLossDetails"
      >
        {{ showLossDetails ? '收起对账' : '查看对账' }}
      </button>
    </div>

    <div v-if="showLossDetails" class="grid gap-3 border-b border-border bg-bg-card/60 p-4 text-xs md:grid-cols-2">
      <div>
        <div class="mb-2 font-medium text-danger">原文丢失 / 被替换</div>
        <p v-if="!lossReport.lost?.length" class="text-text-muted">无</p>
        <p v-for="(text, i) in lossReport.lost" :key="`lost-${i}`" class="mb-1 whitespace-pre-wrap leading-5 text-danger">− {{ text }}</p>
      </div>
      <div>
        <div class="mb-2 font-medium text-warn">候选稿新增 / 替换</div>
        <p v-if="!lossReport.added?.length" class="text-text-muted">无</p>
        <p v-for="(text, i) in lossReport.added" :key="`added-${i}`" class="mb-1 whitespace-pre-wrap leading-5 text-warn">+ {{ text }}</p>
      </div>
    </div>

    <div v-if="sceneMap.length" class="flex flex-wrap gap-2 border-b border-border px-4 py-2.5">
      <span
        v-for="(scene, i) in sceneMap"
        :key="i"
        class="rounded-tag bg-bg-card px-2 py-1 text-micro text-text-secondary"
        :title="`${scene.beforeTitle || '新增场'} → ${scene.afterTitle}`"
      >
        {{ scene.beforeSceneNumber || '＋' }} → {{ scene.afterSceneNumber }} · {{ scene.afterTitle }}
      </span>
    </div>

    <p v-if="diff?.truncated" class="border-b border-warn/30 bg-warn/10 px-4 py-2 text-xs text-warn">
      差异较长，已截断显示；完整原文与候选稿会随版本保存，可导入后继续核对。
    </p>

    <div class="max-h-[38vh] overflow-auto font-mono text-xs leading-6">
      <div v-if="!rows.length" class="flex min-h-24 items-center justify-center text-text-muted">
        未检测到文本变化
      </div>
      <div
        v-for="(line, i) in rows"
        :key="i"
        class="grid min-w-[40rem] grid-cols-2 border-b border-border/40 last:border-b-0"
      >
        <div
          class="flex min-w-0 border-r border-border/50 px-3 py-1"
          :class="line.type === 'removed' ? 'bg-danger/10 text-danger' : line.type === 'added' ? 'text-text-muted' : 'text-text-secondary'"
        >
          <span class="w-10 shrink-0 select-none text-right text-text-muted">{{ line.beforeLine || '' }}</span>
          <span class="ml-3 min-w-0 whitespace-pre-wrap break-words">{{ line.type === 'added' ? '—' : line.text || ' ' }}</span>
        </div>
        <div
          class="flex min-w-0 px-3 py-1"
          :class="line.type === 'added' ? 'bg-ok/10 text-ok' : line.type === 'removed' ? 'text-text-muted' : 'text-text-secondary'"
        >
          <span class="w-10 shrink-0 select-none text-right text-text-muted">{{ line.afterLine || '' }}</span>
          <span class="ml-3 min-w-0 whitespace-pre-wrap break-words">{{ line.type === 'removed' ? '—' : line.text || ' ' }}</span>
        </div>
      </div>
    </div>
  </section>
</template>
