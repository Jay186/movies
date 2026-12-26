<script setup>
// 导演卡画风锁递进选单（L2·2026-10-23）
//
// 4 步流程：基底 → 技法族 → 导演卡 → 辅助
// 选卡后调 /translate 拿 11 槽位草稿，预览后直接调 /styles 创建 USER 画风
//
// 设计原则：
// - 每步只问一个问题，下一步只在上一步选定后可用
// - 「按推荐走」分支：直接用 AI 落地度 A 的第一张卡
// - 草稿可见可改（不强制覆盖槽位）—— 用户确认后才落库

import { ref, computed, watch } from 'vue'
import { api } from '../services/api'
import { toastInfo, toastError } from '../services/dialog'

const props = defineProps({
  modelValue: { type: Boolean, default: false },
})
const emit = defineEmits(['update:modelValue', 'picked'])

const STEP_KEYS = ['base', 'technique', 'card', 'aux']
const STEP_LABELS = ['1 基底', '2 技法族', '3 导演卡', '4 辅助']

const BASES = [
  { key: 'realist', label: '真人写实' },
  { key: 'animation', label: '动画/国漫' },
  { key: 'photography', label: '摄影视觉' },
]

const LANDING_LABEL = { A: '易出', B: '需写法', C: '难稳定' }
const LANDING_CLASS = { A: 'text-ok', B: 'text-warn', C: 'text-danger' }

const loading = ref(false)
const loadErr = ref('')
const allCards = ref([])
const step = ref(0)
const pickedBase = ref('')
const pickedTechniques = ref([])
const pickedCard = ref(null)
const pickedAux = ref([])
const recommendMode = ref(false)
const slotsDraft = ref(null)
const creating = ref(false)

async function loadAll() {
  if (allCards.value.length) return
  loading.value = true
  try {
    const r = await api.getDirectorStyles()
    allCards.value = Array.isArray(r?.cards) ? r.cards : []
  } catch (e) {
    loadErr.value = e.message || '导演卡加载失败'
  } finally {
    loading.value = false
  }
}

watch(
  () => props.modelValue,
  (v) => {
    if (v) {
      loadAll()
      step.value = 0
      pickedBase.value = ''
      pickedTechniques.value = []
      pickedCard.value = null
      pickedAux.value = []
      recommendMode.value = false
      slotsDraft.value = null
      loadErr.value = ''
    }
  },
)

const regions = computed(() => {
  const pool = pickedBase.value
    ? allCards.value.filter((c) => (c.archetype || 'realist') === pickedBase.value)
    : allCards.value
  const seen = new Map()
  for (const c of pool) {
    const r = c.region || '其他'
    if (!seen.has(r)) seen.set(r, 0)
    seen.set(r, seen.get(r) + 1)
  }
  return [...seen.entries()].map(([key, count]) => ({ key, count }))
})

const cardsByFilter = computed(() => {
  let pool = allCards.value
  if (pickedBase.value) pool = pool.filter((c) => (c.archetype || 'realist') === pickedBase.value)
  if (pickedTechniques.value.length) {
    pool = pool.filter((c) =>
      pickedTechniques.value.some((t) => (c.region || '').includes(t) || (c.oneLiner || '').includes(t)),
    )
  }
  // 落地度 A 优先
  const rank = { A: 0, B: 1, C: 2 }
  return [...pool].sort((a, b) => {
    const ra = rank[a.aiLanding || 'A'] ?? 0
    const rb = rank[b.aiLanding || 'A'] ?? 0
    if (ra !== rb) return ra - rb
    return (a.sortOrder || 0) - (b.sortOrder || 0)
  })
})

function toggleArr(arr, val) {
  const i = arr.indexOf(val)
  if (i === -1) arr.push(val)
  else arr.splice(i, 1)
}

function next() {
  if (step.value < STEP_KEYS.length - 1) step.value += 1
}

function prev() {
  if (step.value > 0) step.value -= 1
}

async function pickCard(card) {
  pickedCard.value = card
  recommendMode.value = false
  // 取转译草稿（主力卡返回现成 slots_json，普通卡返回转译草稿）
  try {
    const r = await api.translateDirectorStyle(card.styleKey)
    slotsDraft.value = r?.slotsDraft || null
    // 标识主力卡（用现成参数，草稿精度更高）
    if (r?.isPreset) pickedCard.value = { ...card, isPreset: true }
  } catch (e) {
    toastError('转译失败', { detail: e.message })
    slotsDraft.value = null
  }
  // 选了卡直接跳到辅助步
  step.value = 3
}

async function pickRecommend() {
  // 选落地度 A 的第一张候选
  const c = cardsByFilter.value.find((c) => c.aiLanding === 'A') || cardsByFilter.value[0]
  if (!c) {
    toastError('当前筛选没有候选卡')
    return
  }
  recommendMode.value = true
  await pickCard(c)
}

const draftEntries = computed(() => {
  if (!slotsDraft.value) return []
  const out = []
  for (const [k, v] of Object.entries(slotsDraft.value)) {
    // __ 前缀是元数据（__source 来源 / __defaults AI 补的默认值标记），不进槽位列表
    if (k.startsWith('__')) continue
    const val = Array.isArray(v) ? v.join('；') : String(v || '')
    if (val) out.push({ key: k, val })
  }
  return out
})

// AI 补的默认值槽位（光比/焦段/motion 兜底行）——高亮提示用户复核
const defaultMarkedKeys = computed(() => {
  const d = slotsDraft.value?.__defaults
  return Array.isArray(d) ? d.map(String) : []
})

async function confirmCreate() {
  if (!pickedCard.value || !slotsDraft.value) {
    toastError('请先选一张导演卡')
    return
  }
  creating.value = true
  try {
    // 构造画风预设：label 用「[导演]徐克」前缀避免与系统预设冲突
    // P0-2 补（2026-10-23 复查）：转译草稿只 3~5 槽+默认区间，不带 isDraft 会被
    // validateStyleSlots 严格校验整批拒绝（74/74 卡就是死在这）。落库为草稿，
    // 用户在编辑器补齐后 PATCH isDraft=false 转正。
    const payload = {
      label: `[导演锁] ${pickedCard.value.label}`,
      prompt: pickedCard.value.oneLiner || '',
      slots: slotsDraft.value,
      isDraft: true,
    }
    const r = await api.createStyle(payload)
    if (r?.style || r?.key) {
      toastInfo('已创建画风', { detail: `${pickedCard.value.label} 的 11 槽位草稿已落入自定义画风，可在编辑器继续微调` })
      emit('picked', { style: r.style || r, card: pickedCard.value, slotsDraft: slotsDraft.value })
      emit('update:modelValue', false)
    } else {
      toastError('创建失败', { detail: r?.error || '后端未返回风格' })
    }
  } catch (e) {
    toastError('创建画风失败', { detail: e.message })
  } finally {
    creating.value = false
  }
}

function close() {
  emit('update:modelValue', false)
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="modelValue"
      class="fixed inset-0 z-[70] flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
      @click.self="close"
    >
      <div class="flex max-h-[88vh] w-[820px] max-w-[95vw] flex-col overflow-hidden rounded-2xl border border-border bg-bg-card shadow-2xl">
        <div class="flex shrink-0 items-center justify-between border-b border-border px-5 py-3.5">
          <div>
            <h2 class="text-base font-semibold text-white">按导演风格锁画风</h2>
            <p class="mt-0.5 text-[11px] text-text-muted">选一张导演卡，系统自动转译为 11 槽位参数草稿，确认后落入自定义画风。</p>
          </div>
          <button class="text-text-muted hover:text-text-primary" @click="close">×</button>
        </div>

        <!-- 步骤指示 -->
        <div class="flex shrink-0 items-center gap-2 border-b border-border px-5 py-2.5">
          <div
            v-for="(label, i) in STEP_LABELS"
            :key="i"
            class="flex items-center gap-2 text-xs"
          >
            <span
              class="flex h-5 w-5 items-center justify-center rounded-full text-[10px]"
              :class="i < step ? 'bg-ok/20 text-ok' : i === step ? 'bg-accent text-black' : 'bg-bg-hover text-text-muted'"
            >{{ i + 1 }}</span>
            <span :class="i === step ? 'text-text-primary' : 'text-text-muted'">{{ label.split(' ')[1] }}</span>
            <svg v-if="i < STEP_LABELS.length - 1" class="h-3 w-3 text-text-muted" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7" /></svg>
          </div>
        </div>

        <div v-if="loading" class="flex flex-1 items-center justify-center py-20 text-sm text-text-muted">导演卡加载中…</div>
        <div v-else-if="loadErr" class="flex flex-1 items-center justify-center py-20 text-sm text-danger">{{ loadErr }}</div>

        <div v-else class="min-h-0 flex-1 overflow-y-auto p-5">
          <!-- Step 1: 基底 -->
          <div v-show="step === 0">
            <p class="mb-3 text-xs text-text-secondary">先选大类（影响后续筛选，不会进提示词）</p>
            <div class="grid grid-cols-3 gap-3">
              <button
                v-for="b in BASES"
                :key="b.key"
                class="rounded-lg border border-border p-4 text-left transition hover:border-accent/60"
                :class="pickedBase === b.key ? 'border-accent bg-accent/5' : ''"
                @click="pickedBase = b.key; next()"
              >
                <div class="text-sm font-medium text-text-primary">{{ b.label }}</div>
                <div class="mt-1 text-[11px] text-text-muted">{{ allCards.filter(c => (c.archetype || 'realist') === b.key).length }} 张候选卡</div>
              </button>
            </div>
          </div>

          <!-- Step 2: 技法族 -->
          <div v-show="step === 1">
            <p class="mb-3 text-xs text-text-secondary">按地区/类型筛选（可多选，可跳过）</p>
            <div class="flex flex-wrap gap-2">
              <button
                v-for="r in regions"
                :key="r.key"
                class="rounded-full border px-3 py-1 text-xs transition"
                :class="pickedTechniques.includes(r.key) ? 'border-accent bg-accent/10 text-accent' : 'border-border text-text-secondary hover:border-accent/50'"
                @click="toggleArr(pickedTechniques, r.key)"
              >{{ r.key }} · {{ r.count }}</button>
            </div>
            <div class="mt-5 flex gap-2">
              <button class="rounded-lg border border-border px-4 py-1.5 text-xs text-text-secondary hover:border-accent/50" @click="prev">上一步</button>
              <button class="rounded-lg bg-accent px-4 py-1.5 text-xs font-medium text-black hover:bg-accent/90" @click="next">下一步</button>
            </div>
          </div>

          <!-- Step 3: 导演卡 -->
          <div v-show="step === 2">
            <div class="mb-3 flex items-center justify-between">
              <p class="text-xs text-text-secondary">挑一张（候选已按落地度排序，A=模型直接能出）</p>
              <button
                class="rounded-lg border border-accent/60 bg-accent/5 px-3 py-1 text-xs text-accent hover:bg-accent/10"
                @click="pickRecommend"
              >按推荐走</button>
            </div>
            <div class="grid grid-cols-2 gap-3 xl:grid-cols-3">
              <button
                v-for="c in cardsByFilter.slice(0, 12)"
                :key="c.styleKey"
                class="rounded-lg border border-border p-3 text-left transition hover:border-accent/60"
                :class="pickedCard?.styleKey === c.styleKey ? 'border-accent bg-accent/5' : ''"
                @click="pickCard(c)"
              >
                <div class="flex items-center justify-between">
                  <div class="text-sm font-medium text-text-primary">{{ c.label }}</div>
                  <span class="rounded px-1.5 py-0.5 text-[10px]" :class="LANDING_CLASS[c.aiLanding]">{{ LANDING_LABEL[c.aiLanding] }}</span>
                </div>
                <div class="mt-1 text-[11px] leading-snug text-text-muted">{{ c.oneLiner }}</div>
                <div class="mt-1 text-[10px] text-text-muted">{{ c.region }}</div>
              </button>
            </div>
            <div class="mt-5 flex gap-2">
              <button class="rounded-lg border border-border px-4 py-1.5 text-xs text-text-secondary hover:border-accent/50" @click="prev">上一步</button>
            </div>
          </div>

          <!-- Step 4: 辅助 + 草稿预览 -->
          <div v-show="step === 3">
            <div v-if="!pickedCard" class="py-10 text-center text-sm text-text-muted">先回到第 3 步选一张卡</div>
            <div v-else>
              <div class="mb-3 rounded-lg border border-border bg-bg-secondary p-3">
                <div class="flex items-center justify-between">
                  <div class="text-sm font-medium text-text-primary">{{ pickedCard.label }}</div>
                  <div class="flex items-center gap-2">
                    <span v-if="pickedCard.isPreset" class="rounded bg-ok/20 px-1.5 py-0.5 text-[10px] text-ok">主力卡·现成参数</span>
                    <span class="rounded px-1.5 py-0.5 text-[10px]" :class="LANDING_CLASS[pickedCard.aiLanding]">{{ LANDING_LABEL[pickedCard.aiLanding] }}</span>
                  </div>
                </div>
                <div class="mt-1 text-[11px] text-text-muted">{{ pickedCard.oneLiner }}</div>
                <div class="mt-1 text-[10px] text-text-muted">{{ pickedCard.region }}</div>
              </div>

              <p class="mb-2 text-xs text-text-secondary">
                {{ pickedCard.isPreset ? '11 槽位完整参数（系统已落库的主力卡现成取值，可直接用）' : '11 槽位草稿（AI 转译·保存后可在编辑器微调）' }}
              </p>
              <div v-if="!draftEntries.length" class="py-6 text-center text-xs text-text-muted">转译草稿为空</div>
              <div v-else class="space-y-1.5">
                <div
                  v-for="e in draftEntries"
                  :key="e.key"
                  class="rounded border px-3 py-2"
                  :class="defaultMarkedKeys.includes(e.key) ? 'border-amber-500/40 bg-amber-500/5' : 'border-border bg-bg-secondary'"
                  :title="defaultMarkedKeys.includes(e.key) ? 'AI 补的默认值（转译源缺这项参数），建议在编辑器里复核' : ''"
                >
                  <div class="text-[10px] uppercase text-text-muted">
                    {{ e.key }}
                    <span v-if="defaultMarkedKeys.includes(e.key)" class="ml-1 text-amber-500">AI 默认值·建议复核</span>
                  </div>
                  <div class="mt-0.5 text-xs text-text-secondary">{{ e.val }}</div>
                </div>
              </div>

              <div class="mt-5 flex justify-between">
                <button class="rounded-lg border border-border px-4 py-1.5 text-xs text-text-secondary hover:border-accent/50" @click="prev">换一张卡</button>
                <button
                  class="rounded-lg bg-accent px-5 py-1.5 text-xs font-medium text-black hover:bg-accent/90 disabled:opacity-40"
                  :disabled="creating"
                  @click="confirmCreate"
                >{{ creating ? '创建中…' : '确认创建画风' }}</button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>