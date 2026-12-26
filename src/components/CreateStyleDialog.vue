<script setup>
import { ref, computed, watch, onMounted } from 'vue'
import { api } from '../services/api'

const props = defineProps({
  modelValue: { type: Boolean, default: false },
  editStyle: { type: Object, default: null },
})
const emit = defineEmits(['update:modelValue', 'created', 'updated'])

const LABEL_MAX = 32
const PROMPT_MAX = 2000

const label = ref('')
const prompt = ref('')
const coverFile = ref(null) 
const coverPreview = ref('') 
const pendingClear = ref(false) 
const submitting = ref(false)
const errorMsg = ref('')
const fileInput = ref(null)

const isEdit = computed(() => !!props.editStyle)
// 系统内置画风：只允许改结构化槽位（后端同样只放行 slots-only PATCH）。
// 名称/提示词/封面锁死展示，提交体只带 slots。
const slotsOnly = computed(() => isEdit.value && props.editStyle?.source !== 'USER')
// P0-2：当前编辑对象是草稿（isDraft=1）时，主按钮文案提示「转正」
const isDraftStyle = computed(() => !!props.editStyle?.isDraft)

// ── 结构化画风槽位（可选 · Skill 11 槽位）────────────────────────────────
// 定义由后端 /styles/slot-schema 下发，前端不复制一份（否则两边会漂）。
// 折叠默认收起：不用槽位的用户看到的界面与改造前完全一致。
const slotSchema = ref([])
const slotOpen = ref(false)
const slots = ref({})
const slotTouched = ref(false)

function emptySlots() {
  const out = {}
  for (const d of slotSchema.value) out[d.key] = d.multi ? '' : ''
  return out
}

async function loadSlotSchema() {
  if (slotSchema.value.length) return
  try {
    const r = await api.getStyleSlotSchema()
    slotSchema.value = Array.isArray(r?.slots) ? r.slots : []
    slots.value = { ...emptySlots(), ...slots.value }
  } catch {
    // schema 拉不到时不渲染槽位区（不影响原有八段式创建）
    slotSchema.value = []
  }
}

const seg8Defs = computed(() => slotSchema.value.filter((d) => d.seg === 8))
const seg9Def = computed(() => slotSchema.value.find((d) => d.seg === 9))
const refDef = computed(() => slotSchema.value.find((d) => d.seg === 0))

function slotLen(key) {
  const v = slots.value[key]
  return Array.isArray(v) ? v.filter(Boolean).length : String(v || '').length
}

onMounted(loadSlotSchema)

const labelCount = computed(() => label.value.length)
const promptCount = computed(() => prompt.value.length)

const canSubmit = computed(
  () => label.value.trim().length > 0 && prompt.value.trim().length > 0 && !submitting.value
)

function applySlotDefaults() {
  const init = emptySlots()
  const saved = props.editStyle?.slots || {}
  for (const d of slotSchema.value) {
    const v = saved[d.key]
    init[d.key] = d.multi ? (Array.isArray(v) ? v.join('\n') : String(v || '')) : String(v || '')
  }
  slots.value = init
  const hasSaved = Object.values(init).some((v) => String(v || '').trim())
  if (hasSaved) slotOpen.value = true
}

watch(
  () => props.modelValue,
  (v) => {
    if (v) {
      errorMsg.value = ''
      submitting.value = false
      pendingClear.value = false
      coverFile.value = null
      slotTouched.value = false
      if (props.editStyle) {
        label.value = props.editStyle.label || ''
        prompt.value = props.editStyle.prompt || ''
        coverPreview.value = props.editStyle.coverUrl || ''
        // 系统画风进来就是为了填槽位：直接展开槽位区，省一次点击
        if (props.editStyle.source !== 'USER') slotOpen.value = true
      } else {
        label.value = ''
        prompt.value = ''
        coverPreview.value = ''
        slotOpen.value = false
      }
      if (slotSchema.value.length) applySlotDefaults()
      else loadSlotSchema().then(applySlotDefaults)
    }
  }
)

function close() {
  if (submitting.value) return
  emit('update:modelValue', false)
}

function triggerFileSelect() {
  fileInput.value?.click()
}

function handleFileChange(e) {
  const file = e.target.files?.[0]
  if (!file) return
  if (!file.type.startsWith('image/')) {
    errorMsg.value = '请选择图片文件'
    e.target.value = ''
    return
  }
  if (file.size > 10 * 1024 * 1024) {
    errorMsg.value = '封面图不能超过 10MB'
    e.target.value = ''
    return
  }
  errorMsg.value = ''
  coverFile.value = file
  pendingClear.value = false
  const reader = new FileReader()
  reader.onload = () => {
    coverPreview.value = reader.result
  }
  reader.readAsDataURL(file)
  e.target.value = ''
}

function clearCover() {
  if (isEdit.value && props.editStyle?.coverUrl && !coverFile.value) {
    pendingClear.value = true
  }
  coverFile.value = null
  coverPreview.value = ''
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = reject
    reader.readAsDataURL(file)
  })
}

async function submit(isDraft = false) {
  if (!canSubmit.value) return
  errorMsg.value = ''
  submitting.value = true
  try {
    // 系统画风：提交体只带 slots（后端 PATCH 对 SYSTEM 只放行 slots-only）
    const body = slotsOnly.value ? {} : {
      label: label.value.trim(),
      prompt: prompt.value.trim(),
    }
    // P0-2 补（2026-10-23 复查）：草稿态显式传 isDraft（false 也传）——
    // 后端"键未传=保持原值"，只传 true 会让草稿永远转不了正。
    // 草稿=放宽"段 8 全填 + 区间 + motion 3~5 行"硬要求（人名/字数上限仍拦）；
    // 主按钮不传 isDraft 走严格校验，槽位补齐后点主按钮即转正。
    body.isDraft = isDraft
    // 槽位只在"用户动过 / 有值 / 原本就有槽位"时才提交：
    // 纯八段式画风不塞空槽位，编辑时也能通过整块清空回到纯八段式。
    const hasSlotValue = slotSchema.value.some((d) => String(slots.value[d.key] || '').trim())
    const hadSavedSlots = isEdit.value && Object.keys(props.editStyle?.slots || {}).length > 0
    // slotsOnly 无条件提交 slots：系统画风这个弹层的唯一用途就是改槽位
    if (slotsOnly.value || slotTouched.value || hasSlotValue || hadSavedSlots) {
      const out = {}
      for (const d of slotSchema.value) {
        const v = slots.value[d.key]
        out[d.key] = d.multi
          ? String(v || '').split('\n').map((s) => s.trim()).filter(Boolean)
          : String(v || '').trim()
      }
      body.slots = out
    }
    if (coverFile.value) {
      body.coverBase64 = await readFileAsBase64(coverFile.value)
    } else if (isEdit.value && pendingClear.value) {
      body.coverBase64 = ''
    }

    if (isEdit.value) {
      const res = await api.updateStyle(props.editStyle.key, body)
      if (res?.style) emit('updated', res.style)
    } else {
      const res = await api.createStyle(body)
      if (res?.style) emit('created', res.style)
    }
    emit('update:modelValue', false)
  } catch (e) {
    errorMsg.value = e.message || (isEdit.value ? '保存失败' : '创建失败')
  } finally {
    submitting.value = false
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
      <div class="flex max-h-[85vh] w-[480px] max-w-[95vw] flex-col overflow-hidden rounded-2xl border border-border bg-bg-card shadow-2xl">
        <div class="flex shrink-0 items-center justify-between border-b border-border px-5 py-3.5">
          <h2 class="text-base font-semibold text-white">{{ slotsOnly ? '画风参数' : (isEdit ? '编辑风格' : '新建风格') }}</h2>
          <button
            class="flex h-7 w-7 items-center justify-center rounded-md text-text-muted transition hover:bg-bg-hover hover:text-white"
            :disabled="submitting"
            @click="close"
          >
            <svg class="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div class="flex-1 overflow-y-auto px-5 py-4">
          <div v-if="slotsOnly" class="mb-4 rounded-lg border border-border bg-bg-secondary/40 px-3 py-2 text-[11px] leading-relaxed text-text-muted">
            系统内置画风：名称、提示词与封面不可修改，这里只填结构化画风参数（槽位），保存后出片即按参数锁画风。
          </div>
          <div v-if="isDraftStyle" class="mb-4 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[11px] leading-relaxed text-amber-400">
            当前是草稿画风：已填的槽位出片时照常生效；补齐段 8 九槽 + 表演 3~5 行后点「保存（转正）」，草稿标记即清除。
          </div>
          <div class="mb-4">
            <div class="mb-1.5 flex items-center justify-between">
              <label class="text-xs text-text-secondary">风格名称</label>
              <span class="text-[10px] text-text-muted">{{ labelCount }}/{{ LABEL_MAX }}</span>
            </div>
            <input
              v-model="label"
              type="text"
              :maxlength="LABEL_MAX"
              placeholder="例如：水墨写意"
              class="w-full rounded-lg border border-border bg-bg-secondary px-3 py-2 text-sm text-white placeholder:text-text-muted focus:border-accent focus:outline-none disabled:opacity-50"
              :disabled="submitting || slotsOnly"
              @input="errorMsg = ''"
            />
          </div>

          <div class="mb-4">
            <div class="mb-1.5 flex items-center justify-between">
              <label class="text-xs text-text-secondary">提示词</label>
              <span class="text-[10px] text-text-muted">{{ promptCount }}/{{ PROMPT_MAX }}</span>
            </div>
            <textarea
              v-model="prompt"
              :maxlength="PROMPT_MAX"
              rows="5"
              placeholder="描述这种风格的画面特征，例如：水墨晕染、写意线条、留白构图..."
              class="w-full resize-none rounded-lg border border-border bg-bg-secondary px-3 py-2 text-sm leading-relaxed text-white placeholder:text-text-muted focus:border-accent focus:outline-none disabled:opacity-50"
              :disabled="submitting || slotsOnly"
              @input="errorMsg = ''"
            />
            <p class="mt-1.5 text-[11px] leading-relaxed text-text-muted">
              保存时会过一次内容审核，命中敏感词将被拒绝。
            </p>
          </div>

          <div v-if="slotSchema.length" class="mb-4 rounded-lg border border-border bg-bg-secondary/40">
            <button
              type="button"
              class="flex w-full items-center justify-between px-3 py-2.5 text-left"
              :disabled="submitting"
              @click="slotOpen = !slotOpen"
            >
              <span class="text-xs text-text-secondary">结构化画风参数（可选 · 11 槽位）</span>
              <span class="text-[10px] text-text-muted">{{ slotOpen ? '收起' : '展开' }}</span>
            </button>
            <div v-if="slotOpen" class="border-t border-border/60 px-3 py-3">
              <p class="mb-2 text-[11px] leading-relaxed text-text-muted">
                填了就做严格校验：段 8 九个槽位必填、行宽 ≤42 字、光比与焦段必须写成可解析区间。留空则沿用上面的提示词。
              </p>
              <div class="space-y-2">
                <div v-for="d in seg8Defs" :key="d.key">
                  <div class="mb-0.5 flex items-center justify-between">
                    <label class="text-[11px] text-text-secondary">{{ d.label }}</label>
                    <span class="text-[10px]" :class="slotLen(d.key) > d.maxLen ? 'text-red-400' : 'text-text-muted'">{{ slotLen(d.key) }}/{{ d.maxLen }}</span>
                  </div>
                  <input
                    v-model="slots[d.key]"
                    type="text"
                    :maxlength="d.maxLen + 20"
                    :disabled="submitting"
                    :placeholder="d.range === 'ratio' ? '如：光比区间：[1:6, 1:10]，暗部保留细节' : d.range === 'mm' ? '如：广角区间：[21mm, 28mm]，轻微桶形畸变' : d.range ? '如：饱和度区间：[中, 高]' : ''"
                    class="w-full rounded-md border border-border bg-bg-card px-2 py-1.5 text-xs text-white placeholder:text-text-muted focus:border-accent focus:outline-none"
                    @input="slotTouched = true; errorMsg = ''"
                  />
                </div>

                <div v-if="seg9Def">
                  <div class="mb-0.5 flex items-center justify-between">
                    <label class="text-[11px] text-text-secondary">{{ seg9Def.label }}</label>
                    <span class="text-[10px] text-text-muted">3~5 行，一行一条</span>
                  </div>
                  <textarea
                    v-model="slots[seg9Def.key]"
                    rows="4"
                    :disabled="submitting"
                    placeholder="动势连贯不切碎，力量有传导过程&#10;快慢对比强烈，高速后必有顿帧&#10;每镜至少一个全身或中全景"
                    class="w-full resize-none rounded-md border border-border bg-bg-card px-2 py-1.5 text-xs leading-relaxed text-white placeholder:text-text-muted focus:border-accent focus:outline-none"
                    @input="slotTouched = true; errorMsg = ''"
                  />
                </div>

                <div v-if="refDef">
                  <label class="mb-0.5 block text-[11px] text-text-secondary">{{ refDef.label }}（不投喂，仅供资产接线参考）</label>
                  <input
                    v-model="slots[refDef.key]"
                    type="text"
                    :maxlength="refDef.maxLen"
                    :disabled="submitting"
                    placeholder="如：只参考脸型与服制，不参考原镜头构图"
                    class="w-full rounded-md border border-border bg-bg-card px-2 py-1.5 text-xs text-white placeholder:text-text-muted focus:border-accent focus:outline-none"
                    @input="slotTouched = true; errorMsg = ''"
                  />
                </div>
              </div>
            </div>
          </div>

          <div v-if="!slotsOnly" class="mb-1">
            <label class="mb-1.5 block text-xs text-text-secondary">封面图</label>
            <input
              ref="fileInput"
              type="file"
              accept="image/*"
              class="hidden"
              @change="handleFileChange"
            />

            <div
              v-if="!coverPreview"
              class="flex cursor-pointer items-center justify-center rounded-lg border border-dashed border-border py-6 transition hover:border-accent/50"
              @click="triggerFileSelect"
            >
              <div class="flex flex-col items-center gap-1.5 text-text-muted">
                <svg class="h-6 w-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12" />
                </svg>
                <span class="text-xs">点击上传封面图（可选）</span>
              </div>
            </div>

            <div v-else class="relative overflow-hidden rounded-lg border border-border bg-white">
              <img :src="coverPreview" alt="封面预览" class="max-h-48 w-full object-contain" />
              <button
                class="absolute right-2 top-2 flex h-7 w-7 items-center justify-center rounded-md bg-black/60 text-white backdrop-blur transition hover:bg-red-500"
                :disabled="submitting"
                :title="isEdit && !coverFile && pendingClear ? '已标记移除封面' : '移除封面'"
                @click="clearCover"
              >
                <svg class="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
              <div class="absolute bottom-0 left-0 right-0 bg-black/60 px-3 py-1.5 text-[11px] text-white backdrop-blur">
                {{ coverFile ? coverFile.name + ' (' + (coverFile.size / 1024).toFixed(1) + ' KB)' : (pendingClear ? '将移除封面' : '当前封面（点击上方可替换）') }}
              </div>
            </div>
          </div>

          <div v-if="errorMsg" class="mt-3 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-400">
            {{ errorMsg }}
          </div>
        </div>

        <div class="flex shrink-0 justify-end gap-3 border-t border-border px-5 py-3.5">
          <button
            class="rounded-lg border border-border px-4 py-2 text-sm text-text-secondary transition hover:border-border-light hover:text-white"
            :disabled="submitting"
            @click="close"
          >
            取消
          </button>
          <!-- P0-2：草稿出口——槽位没填齐时也能先存（人名/字数上限仍拦），补齐后点主按钮转正 -->
          <button
            v-if="slotSchema.length"
            class="rounded-lg border border-dashed border-border px-4 py-2 text-sm text-text-muted transition hover:border-accent/60 hover:text-accent disabled:cursor-not-allowed disabled:opacity-50"
            :disabled="!canSubmit || submitting"
            :title="'槽位没填齐也能先存，出片时已填槽位照常生效；补齐 9 槽后用「' + (isEdit ? '保存' : '创建') + '」转正'"
            @click="submit(true)"
          >
            存为草稿
          </button>
          <button
            class="rounded-lg bg-accent px-4 py-2 text-sm font-medium text-black transition hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
            :disabled="!canSubmit"
            @click="submit(false)"
          >
            {{ submitting ? (isEdit ? '保存中...' : '创建中...') : (isEdit ? '保存' : '创建') }}{{ isDraftStyle ? '（转正）' : '' }}
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>
