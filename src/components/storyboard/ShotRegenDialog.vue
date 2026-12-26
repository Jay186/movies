<script setup>
import { ref, computed } from 'vue'
import { useProjectStore } from '../../stores/project'
import StoryboardModal from './StoryboardModal.vue'

const props = defineProps({
  shot: { type: Object, required: true },
  indexInSeg: { type: Number, default: 1 },
})
const emit = defineEmits(['close', 'saved'])
const store = useProjectStore()

const instruction = ref('')
const error = ref('')
const busy = computed(() => store.regeneratingShotIds.includes(props.shot.id))

const EXAMPLES = [
  '动作节奏再紧凑一点',
  '让情绪更克制，不要外放',
  '突出手里的道具细节',
]

async function submit() {
  if (busy.value || props.shot.locked) return
  error.value = ''
  const r = await store.regenerateShot(props.shot.id, instruction.value)
  if (r.success) {
    emit('saved')
    emit('close')
  } else {
    error.value = r.error || '重写失败'
  }
}
</script>

<template>
  <StoryboardModal
    title="AI 帮我改这镜"
    :sub="`镜头 ${indexInSeg} · 原镜号 ${shot.shotNumber} · 当前 ${shot.duration}s · 调用真实单镜重写（约 30–90 秒）`"
    :close-disabled="busy"
    :close-on-mask="!busy"
    size="lg"
    @close="emit('close')"
  >
    <div class="form-row">
      <label class="form-label">你想让它怎么改？（不填就按原意润色重写）</label>
      <textarea
        v-model="instruction"
        class="textarea"
        style="min-height:84px"
        placeholder="例如：动作再简单点 / 台词再急一点 / 多给一个手部特写动作（留空按原意润色）"
        :disabled="busy"
      ></textarea>
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px">
        <span class="muted" style="font-size:11px;line-height:24px">试试：</span>
        <button v-for="ex in EXAMPLES" :key="ex" type="button" class="mini-btn" :disabled="busy" @click="instruction = ex">{{ ex }}</button>
      </div>
    </div>

    <div class="rw-notes">
      <div><b>1. 能反悔：</b>点开始前会自动把现在的旧稿存进「历史版本」，改坏了去那里一键恢复。</div>
      <div><b>2. 时长只延不缩：</b>若重写后台词按语速在原秒数里说不完了，会自动加长这镜（只延长、不缩短，不超上限），后面的镜头切点跟着顺延。</div>
      <div><b>3. 旧成片不删但会标过时：</b>本段已有成片会保留可回看，但会标黄色「成片过时」，且本段在途出片任务会被取消；需到「短片」页重新出片才更新（重出按 RunningHub 计费）。</div>
    </div>

    <div v-if="busy" class="issue-card" style="margin-top:12px;color:var(--accent)">AI 正在按前后镜衔接与资产约束重写本镜，约 30–90 秒，请稍候…</div>
    <div v-if="error" class="issue-card error" style="margin-top:12px">{{ error }}</div>

    <template #foot>
      <button type="button" class="btn btn-line" :disabled="busy" @click="emit('close')">取消</button>
      <button type="button" class="btn btn-primary" :disabled="busy || !!shot.locked" @click="submit">{{ busy ? '重写中…' : '开始 AI 重写' }}</button>
    </template>
  </StoryboardModal>
</template>
