<script setup>
import { ref, onMounted } from 'vue'
import { api } from '../services/api'
const props = defineProps({ episodeId: { type: [String, Number], required: true }, segmentId: { type: [String, Number], required: true } })
const emit = defineEmits(['close', 'saved'])
const review = ref(null), notes = ref(''), error = ref(''), busy = ref(false)
const checks = ref([])
const aspects = ['角色身份、外貌及实例数量', '场景、位置、道具去向及镜间衔接', '动作过程、节奏和镜头切点', '台词完整、说话人、口型、音色及画外声音']
onMounted(async () => { try { review.value = (await api.getSegmentVideoReview(props.episodeId, props.segmentId)).review; notes.value = review.value.current?.notes || '' } catch (e) { error.value = e.message } })
async function save(status) {
  busy.value = true; error.value = ''
  try { await api.saveSegmentVideoReview(props.episodeId, props.segmentId, { fingerprint: review.value.fingerprint, status, notes: notes.value }); emit('saved') }
  catch (e) { error.value = e.message }
  finally { busy.value = false }
}
</script>
<template>
  <div class="fixed inset-0 z-[75] flex items-center justify-center bg-black/80 p-4" @click.self="!busy && emit('close')">
    <div class="max-h-[90vh] w-full max-w-4xl overflow-y-auto rounded-card border border-border bg-bg-card p-5 text-xs text-text-primary">
      <div class="mb-3 flex justify-between"><h3 class="text-base">看片并接受当前版本</h3><button :disabled="busy" @click="emit('close')">关闭</button></div>
      <p class="mb-3 text-text-muted">接受记录绑定当前视频、分镜及相关素材版本。自动技术检查不代替下面的实际观看核对。</p>
      <template v-if="review"><video v-if="review.videoUrl" :src="review.videoUrl" controls class="mb-4 max-h-[50vh] w-full rounded-btn bg-black" /><p v-else>此段还没有视频。</p><p v-if="review.reason" class="mb-3 text-warn">{{ review.reason }}</p>
        <div class="my-3 space-y-2"><label v-for="(aspect, i) in aspects" :key="aspect" class="flex items-center gap-2"><input v-model="checks" type="checkbox" :value="i" />{{ aspect }}</label></div>
        <textarea v-model="notes" rows="3" class="w-full rounded-btn border border-border bg-bg-primary p-2" placeholder="记录问题、核对依据或需要修改的镜头；不满意可标记需修复" />
        <div class="my-4 flex justify-end gap-2"><button :disabled="busy || !review.videoUrl" class="rounded-btn bg-bg-hover px-3 py-2 disabled:opacity-40" @click="save('rejected')">标记需修复</button><button :disabled="busy || !review.canAccept || checks.length !== aspects.length" class="rounded-btn bg-accent px-3 py-2 text-white disabled:opacity-40" @click="save('accepted')">接受当前版本</button></div>
        <details v-if="review.history?.length"><summary class="cursor-pointer text-text-muted">已有 {{ review.history.length }} 次看片记录</summary><p v-for="(entry, i) in review.history" :key="i" class="my-2">{{ new Date(entry.reviewedAt).toLocaleString() }} · {{ entry.status === 'accepted' ? '接受' : '需修复' }} · {{ entry.notes }}</p></details>
      </template><p v-if="error" class="mt-3 text-danger">{{ error }}</p>
    </div>
  </div>
</template>
