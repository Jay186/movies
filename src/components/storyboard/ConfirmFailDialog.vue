<script setup>
import StoryboardModal from './StoryboardModal.vue'
import { issueCode, issueText } from '../../utils/storyboardWorkbench'

defineProps({
  message: { type: String, default: '' },
  errors: { type: Array, default: () => [] },
  resolveShotId: { type: Function, required: true },
})
const emit = defineEmits(['close', 'locate-shot'])
</script>

<template>
  <StoryboardModal
    title="暂时还不能确认分镜"
    :sub="`有 ${errors.length || 1} 项质检问题没通过确认门禁，处理后再点确认即可`"
    size="lg"
    @close="emit('close')"
  >
    <p class="muted" style="font-size:12px;line-height:1.65;margin-bottom:10px">
      {{ message || '当前分镜未通过完整契约校验，未写入确认状态。点击下方「定位」直达对应镜头修改。' }}
    </p>
    <div style="max-height:46vh;overflow-y:auto">
      <div v-for="(it, i) in (errors.length ? errors : [{ message }])" :key="i" class="qc-item" style="border-left:2px solid var(--danger)">
        <button
          v-if="resolveShotId(it)"
          type="button"
          class="q-loc"
          @click="emit('locate-shot', resolveShotId(it))"
        >定位{{ it.shotNumber ? ` ${it.shotNumber}` : '' }}</button>
        <div style="min-width:0;flex:1">
          <div v-if="issueCode(it)" class="muted mono" style="font-size:10.5px">{{ issueCode(it) }}</div>
          <div style="color:var(--text-1)">{{ issueText(it) }}</div>
        </div>
      </div>
    </div>
    <template #foot>
      <button type="button" class="btn btn-line" @click="emit('close')">关闭</button>
    </template>
  </StoryboardModal>
</template>
