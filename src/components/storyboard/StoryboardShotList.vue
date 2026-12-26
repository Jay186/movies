<script setup>
import { ref, computed, watch } from 'vue'
import { useProjectStore } from '../../stores/project'
import { useVoicePlayer } from '../../composables/useVoicePlayer'
import { cleanRefLabel } from '../../utils/storyboardWorkbench'
import StoryboardShotCard from './StoryboardShotCard.vue'

const props = defineProps({
  item: { type: Object, default: null },
  segCtx: { type: Object, default: null },
  selectedShotId: { type: [Number, String], default: null },
  tokenizer: { type: Function, required: true },
  errorsByShot: { type: Object, default: () => ({}) },
  warningsByShot: { type: Object, default: () => ({}) },
})
const emit = defineEmits([
  'select-shot', 'open-duration', 'open-timing', 'open-edit', 'open-position',
  'open-regen', 'open-versions', 'open-ref', 'locate-tag', 'open-sound', 'saved',
])
const store = useProjectStore()
const { playingUrl, toggleVoice, stopVoice } = useVoicePlayer()

const foldedIds = ref(new Set())
watch(() => props.item?.segId, () => { foldedIds.value = new Set(); stopVoice() })

function toggleFold(id) {
  const s = new Set(foldedIds.value)
  if (s.has(id)) s.delete(id)
  else s.add(id)
  foldedIds.value = s
}
function expandAll() { foldedIds.value = new Set() }
function collapseAll() { foldedIds.value = new Set((props.item?.shots || []).map((s) => s.id)) }

const soundSummary = computed(() => {
  const row = props.item?.segRow || {}
  const sh = props.item?.headShot || {}
  const sound = row.overallSoundscape || sh.overallSoundscape || '未填写'
  const music = row.nonDiegeticMusic || sh.nonDiegeticMusic || '无'
  return `声音提示：${sound} · 配乐：${music}`
})

const quota = computed(() => {
  const ctx = props.segCtx
  if (!ctx) return null
  const maxImg = ctx.maxImageRefs || 9
  const maxAud = ctx.maxAudioRefs || 0
  const usedImg = (ctx.refs || []).filter((r) => r.picNum != null).length
  const usedAud = (ctx.audioRefs || []).length
  const overTrim = (ctx.droppedByTrim || []).length
  return {
    maxImg, maxAud, usedImg, usedAud,
    remain: Math.max(0, maxImg - usedImg),
    over: overTrim > 0,
    overCount: overTrim,
    overNames: (ctx.droppedByTrim || []).map((r) => cleanRefLabel(r.label)).join('、'),
  }
})
const missingList = computed(() => props.segCtx?.missingAssets || [])

// 播放头切到某镜时高亮（不改卡片折叠态）
const selectedId = computed(() => props.selectedShotId)

function revealShot(id) {
  const s = new Set(foldedIds.value)
  s.delete(id)
  foldedIds.value = s
}
defineExpose({ revealShot })
</script>

<template>
  <div v-if="item" class="shots-section">
    <div class="ss-head">
      <span class="ss-title">分镜内镜头 <span class="count-badge">{{ item.shots.length }}</span></span>
      <span class="ss-sub" :title="soundSummary + '（本段共用，点击打开「声音与站位」修改）'" style="cursor:pointer" @click="emit('open-sound')">{{ soundSummary }}</span>
      <span v-if="quota" class="ss-quota" title="按当前出片引擎的图/音色槽位上限计算（与出片编译器同一份参考包数据）">
        <template v-if="quota.over"><b class="over">参考图超槽 {{ quota.usedImg }}/{{ quota.maxImg }}（另摘 {{ quota.overCount }} 项）</b></template>
        <template v-else>参考包 图 <b :class="{ over: quota.usedImg > quota.maxImg }">{{ quota.usedImg }}/{{ quota.maxImg }}</b> · 音 {{ quota.usedAud }}/{{ quota.maxAud }} · 余 {{ quota.remain }} 槽</template>
      </span>
      <div class="ml-auto" style="display:flex;gap:6px;flex-shrink:0">
        <button type="button" class="mini-btn" @click="expandAll">全部展开</button>
        <button type="button" class="mini-btn" @click="collapseAll">全部收起</button>
      </div>
    </div>

    <div class="shots-scroll">
      <div v-if="quota?.over" class="ref-warn-box danger" style="margin-bottom:4px">
        <b>参考图槽位超上限，正式出片会被拦截（未提交、未扣费）：</b>
        {{ quota.overNames }} 等 {{ quota.overCount }} 项超出当前引擎 {{ quota.maxImg }} 张图槽上限。请减少本段镜头里声明的资产，或在「短片」页更换多槽位工作流/调整分段。
      </div>
      <div v-if="missingList.length" class="ref-warn-box danger" style="margin-bottom:4px">
        <b>资产名不在资产表（出片会被拦截）：</b>
        {{ missingList.map((m) => cleanRefLabel(m.label)).join('、') }}。请到「设定」页核对资产名，或在本镜「编辑」中修正引用。
      </div>

      <StoryboardShotCard
        v-for="(s, i) in item.shots"
        :key="s.id"
        :shot="s"
        :index-in-seg="i + 1"
        :scene="item.scene"
        :seg-ctx="segCtx"
        :selected="s.id === selectedId"
        :folded="foldedIds.has(s.id)"
        :errors="errorsByShot[s.id] || []"
        :warnings="warningsByShot[s.id] || []"
        :tokenizer="tokenizer"
        @select="(sh, opts) => emit('select-shot', sh, opts)"
        @toggle-fold="toggleFold"
        @open-duration="(sh) => emit('open-duration', sh)"
        @open-timing="(sh) => emit('open-timing', sh)"
        @open-edit="(sh) => emit('open-edit', sh)"
        @open-position="(sh) => emit('open-position', sh)"
        @open-regen="(sh) => emit('open-regen', sh)"
        @open-versions="(sh) => emit('open-versions', sh)"
        @open-ref="(r, idx) => emit('open-ref', r, idx)"
        @locate-tag="(t) => emit('locate-tag', t)"
        @saved="emit('saved')"
      >
        <template #audio-play="{ audio }">
          <button
            type="button"
            class="a-play"
            :class="{ playing: playingUrl === audio.audioUrl }"
            :title="`试听 ${audio.label} 的参考音色`"
            @click.stop="toggleVoice(audio.audioUrl)"
          >{{ playingUrl === audio.audioUrl ? '■ 暂停' : '▶ 试听' }}</button>
        </template>
      </StoryboardShotCard>
    </div>
  </div>
</template>
