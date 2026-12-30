<script>
import { reactive } from 'vue'
const videoModalStack = reactive([])
</script>

<script setup>
import { computed, nextTick, onMounted, onBeforeUnmount, ref } from 'vue'
import { dialogState } from '../../services/dialog'

const props = defineProps({
  title: { type: String, default: '' },
  sub: { type: String, default: '' },
  size: { type: String, default: '' },
  bodyClass: { type: String, default: '' },
  closeOnMask: { type: Boolean, default: true },
  closeDisabled: { type: Boolean, default: false },
})
const emit = defineEmits(['close'])

const token = {}
const dlgRef = ref(null)
let prevFocus = null

const zIndex = computed(() => 200 + Math.max(0, videoModalStack.indexOf(token)) * 10)

function onKeydown(e) {
  if (e.key !== 'Escape') return
  if (videoModalStack[videoModalStack.length - 1] !== token) return
  // 全局 confirmDialog / promptDialog 打开时，Esc 交由 DialogHost 处理，避免一按 Esc 关掉两层。
  if ((dialogState.confirmQueue?.value?.length || 0) > 0) return
  if (props.closeDisabled) return
  e.preventDefault()
  e.stopPropagation()
  emit('close')
}

onMounted(() => {
  prevFocus = document.activeElement && typeof document.activeElement.focus === 'function' ? document.activeElement : null
  videoModalStack.push(token)
  window.addEventListener('keydown', onKeydown, true)
  nextTick(() => { try { dlgRef.value?.focus({ preventScroll: true }) } catch { /* ignore */ } })
})

onBeforeUnmount(() => {
  const i = videoModalStack.indexOf(token)
  if (i >= 0) videoModalStack.splice(i, 1)
  window.removeEventListener('keydown', onKeydown, true)
  const restoreTarget = prevFocus
  requestAnimationFrame(() => {
    if (restoreTarget && document.contains(restoreTarget)) {
      try { restoreTarget.focus({ preventScroll: true }) } catch { /* ignore */ }
    }
  })
})
</script>

<template>
  <Teleport to="body">
    <div
      class="video-workbench vd-backdrop"
      :style="{ zIndex }"
      @mousedown.self="closeOnMask && !closeDisabled && emit('close')"
    >
      <div
        ref="dlgRef"
        class="modal"
        :class="{ 'modal-lg': size === 'lg', 'modal-watch': size === 'watch' }"
        tabindex="-1"
        role="dialog"
        aria-modal="true"
      >
        <div class="m-head">
          <div class="m-head-text">
            <div class="m-title">{{ title }}</div>
            <div v-if="sub || $slots.sub" class="m-sub"><slot name="sub">{{ sub }}</slot></div>
          </div>
          <div class="m-head-right">
            <slot name="headActions" />
            <button
              type="button"
              class="icon-btn"
              title="关闭 (Esc)"
              aria-label="关闭"
              :disabled="closeDisabled"
              @click="emit('close')"
            >
              <svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 18L18 6M6 6l12 12" /></svg>
            </button>
          </div>
        </div>
        <slot name="top" />
        <div class="m-body" :class="bodyClass"><slot /></div>
        <div v-if="$slots.foot" class="m-foot"><slot name="foot" /></div>
      </div>
    </div>
  </Teleport>
</template>
