<script setup>
import { ref } from 'vue'
import { useProjectStore } from '../../stores/project'
import { api } from '../../services/api'
import StoryboardModal from './StoryboardModal.vue'

const props = defineProps({
  shot: { type: Object, required: true },
  episodeId: { type: [Number, String], required: true },
  indexInSeg: { type: Number, default: 0 },
})
const emit = defineEmits(['close', 'saved', 'open-timing'])
const store = useProjectStore()

const durationForm = ref(String(props.shot.duration ?? ''))
const saving = ref(false)
const error = ref('')

async function save() {
  const v = Number(durationForm.value)
  if (!Number.isFinite(v) || v <= 0) { error.value = '请输入大于 0 的秒数'; return }
  if (!store.assertEpisodeWritable('保存时长')) return
  saving.value = true
  error.value = ''
  try {
    await api.updateShot(props.episodeId, props.shot.id, { duration: v })
    await store.refreshStoryboardShots()
    emit('saved')
    emit('close')
  } catch (e) {
    error.value = e.message || '保存失败'
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <StoryboardModal
    title="修改这镜时长（自己定秒数）"
    :sub="`镜头 ${indexInSeg} · 原镜号 ${shot.shotNumber} · 当前 ${shot.duration}s（${shot.startTime}s – ${shot.endTime}s）`"
    size="sm"
    :close-disabled="saving"
    @close="emit('close')"
  >
    <div class="form-row">
      <label class="form-label">新时长（秒）</label>
      <input v-model="durationForm" type="number" min="0.5" step="0.1" class="input" style="font-size:16px;font-weight:600" :disabled="saving" @keyup.enter="save" />
    </div>
    <div class="issue-card" style="background:rgba(127,179,255,0.06);border-color:rgba(127,179,255,0.25);color:var(--text-2);margin-top:12px">
      <b style="color:var(--info)">保存后会发生什么：</b>
      <ul style="margin:6px 0 0;padding-left:18px;line-height:1.7">
        <li>本镜之后所有镜头（含跨场）的开始/结束时间按差值自动顺延，台词时间同步调整。</li>
        <li>若改后导致整段时长低于段下限，系统会自动补齐段下限，因此实际时长以保存后刷新为准。</li>
        <li>时间位置变化本身不会改动画面内容；如因此触发质检提示可在质检面板查看。</li>
      </ul>
    </div>
    <div v-if="error" class="issue-card error" style="margin-top:10px">{{ error }}</div>
    <template #foot>
      <button
        type="button"
        class="btn btn-line"
        style="margin-right:auto"
        title="改用时间计划：安排里面每段戏的顺序与秒数，由系统推导镜长"
        :disabled="saving || !!shot.locked"
        @click="emit('open-timing', shot)"
      >改用时间计划（按戏自动算）→</button>
      <button type="button" class="btn btn-line" :disabled="saving" @click="emit('close')">取消</button>
      <button type="button" class="btn btn-primary" :disabled="saving || !!shot.locked" @click="save">{{ saving ? '保存中…' : '保存并顺延' }}</button>
    </template>
  </StoryboardModal>
</template>
