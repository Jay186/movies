<script setup>
import { ref, watch } from 'vue'
import { api } from '../services/api'
import { toastError, toastSuccess } from '../services/dialog'

const props = defineProps({
  modelValue: { type: Boolean, default: false },
  projectId: { type: Number, default: null },
})
const emit = defineEmits(['update:modelValue', 'saved'])

const labels = ref([])
const newLabel = ref('')
const loading = ref(false)
const saving = ref(false)
const errorMsg = ref('')

watch(
  () => props.modelValue,
  async (open) => {
    if (!open) return
    errorMsg.value = ''
    newLabel.value = ''
    if (!props.projectId) {
      errorMsg.value = '当前没有选中的项目'
      return
    }
    loading.value = true
    try {
      const result = await api.getScriptMetaLabels(props.projectId)
      labels.value = Array.isArray(result.labels) ? [...result.labels] : []
    } catch (e) {
      errorMsg.value = e.message || '读取舞台说明标签失败'
      labels.value = []
    } finally {
      loading.value = false
    }
  }
)

function close() {
  emit('update:modelValue', false)
}

function addLabel() {
  const value = newLabel.value.trim().replace(/[：:（）()\[\]【】]/g, '')
  if (!value) return
  if (value.length > 12) {
    errorMsg.value = '标签最多 12 个字符'
    return
  }
  if (!labels.value.includes(value)) labels.value.push(value)
  newLabel.value = ''
  errorMsg.value = ''
}

function removeLabel(index) {
  labels.value.splice(index, 1)
}

async function save() {
  if (!props.projectId || saving.value) return
  saving.value = true
  errorMsg.value = ''
  try {
    const result = await api.saveScriptMetaLabels(props.projectId, labels.value)
    labels.value = Array.isArray(result.labels) ? [...result.labels] : []
    toastSuccess('舞台说明标签已保存')
    emit('saved', [...labels.value])
    close()
  } catch (e) {
    errorMsg.value = e.message || '保存失败'
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="modelValue"
      class="fixed inset-0 z-[80] flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
      @click.self="close"
    >
      <section class="flex max-h-[86vh] w-full max-w-lg flex-col overflow-hidden rounded-panel border border-border bg-bg-secondary shadow-pop" role="dialog" aria-modal="true" aria-label="舞台说明标签设置">
        <header class="flex items-start justify-between gap-4 border-b border-border px-5 py-4">
          <div>
            <h2 class="text-base font-semibold text-text-primary">舞台说明标签</h2>
            <p class="mt-1 text-xs leading-5 text-text-muted">
              这里的词不会被当成角色或说话人。例如「画面定格」「旁白」「字幕」等，可按项目增删。
            </p>
          </div>
          <button class="flex h-9 w-9 shrink-0 items-center justify-center rounded-control text-text-secondary transition hover:bg-bg-hover hover:text-text-primary" aria-label="关闭" @click="close">✕</button>
        </header>

        <div class="min-h-0 flex-1 overflow-y-auto p-5">
          <div v-if="loading" class="py-8 text-center text-sm text-text-muted">读取中…</div>
          <template v-else>
            <div class="mb-3 flex gap-2">
              <input
                v-model="newLabel"
                class="h-10 min-w-0 flex-1 rounded-control border border-border bg-bg-primary px-3 text-sm text-text-primary outline-none transition focus:border-accent/60"
                placeholder="输入标签，如：画外音"
                maxlength="12"
                @keyup.enter="addLabel"
              />
              <button class="min-h-10 shrink-0 rounded-control border border-border px-4 text-sm text-text-secondary transition hover:border-accent/50 hover:text-text-primary" @click="addLabel">添加</button>
            </div>

            <div v-if="labels.length" class="flex flex-wrap gap-2">
              <span
                v-for="(label, index) in labels"
                :key="label"
                class="flex items-center gap-2 rounded-tag border border-accent/25 bg-accent/10 px-2.5 py-1.5 text-xs text-text-primary"
              >
                {{ label }}
                <button class="text-text-muted transition hover:text-danger" :aria-label="`删除 ${label}`" @click="removeLabel(index)">✕</button>
              </span>
            </div>
            <p v-else class="rounded-control border border-dashed border-border p-4 text-center text-xs leading-5 text-text-muted">
              尚未配置标签。保存前请至少保留常见舞台说明，避免被解析成角色。
            </p>

            <p v-if="errorMsg" class="mt-4 rounded-control border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">{{ errorMsg }}</p>
          </template>
        </div>

        <footer class="flex shrink-0 items-center justify-between gap-3 border-t border-border px-5 py-4">
          <span class="text-micro text-text-muted">保存后重新解析剧本即生效</span>
          <div class="flex gap-2">
            <button class="min-h-10 rounded-control border border-border px-4 text-sm text-text-secondary transition hover:border-border-light hover:text-text-primary" @click="close">取消</button>
            <button class="min-h-10 rounded-control bg-accent px-5 text-sm font-semibold text-black transition hover:bg-accent-hover disabled:opacity-50" :disabled="saving || loading" @click="save">
              {{ saving ? '保存中…' : '保存' }}
            </button>
          </div>
        </footer>
      </section>
    </div>
  </Teleport>
</template>
