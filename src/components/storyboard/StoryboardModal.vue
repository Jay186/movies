<script>
import { reactive } from 'vue'
const modalStack = reactive([])
</script>

<script setup>
import { computed, onMounted, onBeforeUnmount } from 'vue'

const props = defineProps({
  title: { type: String, default: '' },
  sub: { type: String, default: '' },
  size: { type: String, default: '' },
  customLayout: { type: Boolean, default: false },
  customClass: { type: String, default: '' },
  closeDisabled: { type: Boolean, default: false },
  closeOnMask: { type: Boolean, default: true },
})
const emit = defineEmits(['close'])

const token = {}
const zIndex = computed(() => 200 + modalStack.indexOf(token) * 10)

function onKeydown(e) {
  if (e.key !== 'Escape') return
  if (modalStack[modalStack.length - 1] !== token) return
  if (props.closeDisabled) return
  e.stopPropagation()
  emit('close')
}
onMounted(() => {
  modalStack.push(token)
  window.addEventListener('keydown', onKeydown)
})
onBeforeUnmount(() => {
  const i = modalStack.indexOf(token)
  if (i >= 0) modalStack.splice(i, 1)
  window.removeEventListener('keydown', onKeydown)
})
</script>

<template>
  <Teleport to="body">
    <div
      class="sb-workbench modal-backdrop"
      :style="{ zIndex }"
      @mousedown.self="closeOnMask && !closeDisabled && emit('close')"
    >
      <div
        class="modal"
        :class="[size, customClass, { 'custom-body': customLayout }]"
        role="dialog"
        aria-modal="true"
      >
        <div class="m-head">
          <div class="m-title">
            {{ title }}
            <span v-if="sub" class="m-sub">{{ sub }}</span>
          </div>
          <button type="button" class="m-close" title="关闭 (Esc)" :disabled="closeDisabled" @click="emit('close')">✕</button>
        </div>
        <div v-if="!customLayout" class="m-body"><slot /></div>
        <template v-else><slot /></template>
        <div v-if="$slots.foot" class="m-foot"><slot name="foot" /></div>
      </div>
    </div>
  </Teleport>
</template>
