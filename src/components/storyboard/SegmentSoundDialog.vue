<script setup>
import { ref } from 'vue'
import { useProjectStore } from '../../stores/project'
import { api } from '../../services/api'
import StoryboardModal from './StoryboardModal.vue'

const props = defineProps({
  item: { type: Object, required: true },
  episodeId: { type: [Number, String], required: true },
  reviewRequired: { type: Boolean, default: false },
})
const emit = defineEmits(['close', 'saved'])
const store = useProjectStore()

const segRow = props.item.segRow || {}
const head = props.item.headShot || props.item.shots?.[0] || {}
const overallSoundscape = ref(segRow.overallSoundscape || head.overallSoundscape || '')
const nonDiegeticMusic = ref(segRow.nonDiegeticMusic || head.nonDiegeticMusic || '')
const blockingPlan = ref(segRow.blockingPlan || '')
const saving = ref(false)
const error = ref('')

async function save() {
  if (saving.value || !props.item.segId) return
  if (!store.assertEpisodeWritable('保存声音与站位')) return
  saving.value = true
  error.value = ''
  try {
    await api.updateSegment(props.episodeId, props.item.segId, {
      overallSoundscape: overallSoundscape.value,
      nonDiegeticMusic: nonDiegeticMusic.value,
      blockingPlan: blockingPlan.value,
    })
    await store.refreshStoryboardShots()
    emit('saved', { hadVideo: !!props.item.videoUrl, reviewRequired: props.reviewRequired })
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
    :title="reviewRequired ? '站位复核（必须确认）' : '声音与人物站位（本段整体设置）'"
    :sub="`分镜 ${item.code} · 第${item.scene.sceneNumber}场 · 这一段出片时整体生效`"
    :close-disabled="saving"
    size="lg"
    @close="!reviewRequired && emit('close')"
  >
    <div v-if="!item.segId" class="issue-card error">
      该镜头暂未绑定出片分段（segmentId 为空），段级声音与站位设置无法保存。请先在导入或分镜结构中确认其分段归属。
    </div>
    <div v-if="reviewRequired" class="issue-card error" style="border-color:rgba(232,163,61,0.35);background:rgba(232,163,61,0.08);color:var(--warn)">
      段结构已变化，请核对角色位置、朝向与轴线。无需修改也请点「确认站位并保存」完成复核。
    </div>
    <p class="muted" style="font-size:11.5px;line-height:1.65;margin-bottom:12px">
      这三个是写给 AI 的文字要求，整段视频共用一份（包括只有 1 个镜头的分镜，单镜头段也能改）。保存后上方「声音提示」会立即刷新；已有成片保留不删，改动会让旧片标为「成片过时」，需重出才更新。
    </p>

    <div class="form-row">
      <label class="form-label">1. 环境声音（排风声、雨声、室内底噪等；要安静就写「安静」）</label>
      <textarea v-model="overallSoundscape" class="textarea" style="min-height:70px" placeholder="例如：厕所排风扇轻微嗡嗡声，远处隐约车声"></textarea>
    </div>
    <div class="form-row">
      <label class="form-label">2. 配乐要求（写给 AI 的背景音乐描述，不是上传音乐文件；留空 = 不要配乐）</label>
      <input v-model="nonDiegeticMusic" class="input" placeholder="例如：轻快木吉他，渐弱收尾（留空表示无配乐）" />
      <p class="muted" style="font-size:11px;margin-top:4px">提示：这是出片时生成进视频里的配乐描述，与「短片」页的后期 BGM 铺曲是两回事。</p>
    </div>
    <div class="form-row" style="margin-bottom:4px">
      <label class="form-label">3. 人物站位要求（多角色同框尤其重要；单角色段可留空）</label>
      <textarea v-model="blockingPlan" class="textarea" style="min-height:120px" placeholder="【人物初始位】…"></textarea>
      <p class="muted" style="font-size:11px;margin-top:4px;line-height:1.55">
        人物站错位置时才改这里。<b>注意保留 @角色名 和【人物初始位】等标题</b>，删掉模型就认不出是谁了；用真实空间方位（如「靠窗一侧」「面朝门口」），少写镜头画面左右。
      </p>
    </div>

    <div v-if="error" class="issue-card error" style="margin-top:10px">{{ error }}</div>
    <template #foot>
      <button v-if="!reviewRequired" type="button" class="btn btn-line" :disabled="saving" @click="emit('close')">取消</button>
      <button type="button" class="btn btn-primary" :disabled="saving || !item.segId" @click="save">
        {{ saving ? '保存中…' : (reviewRequired ? '确认站位并保存' : '保存这些设置') }}
      </button>
    </template>
  </StoryboardModal>
</template>
