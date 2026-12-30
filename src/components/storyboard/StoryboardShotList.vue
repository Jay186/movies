<script setup>
import { ref, computed, watch, nextTick } from 'vue'
// 剧本对照（scriptSpan + 本场 sceneScript）纯前端高亮，零额外请求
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
  sceneScript: { type: String, default: '' },
})
const emit = defineEmits([
  'select-shot', 'open-duration', 'open-timing', 'open-edit', 'open-position',
  'open-regen', 'open-versions', 'open-ref', 'open-sound', 'open-issue', 'collapse-rail', 'saved',
])
const store = useProjectStore()
const { playingUrl, toggleVoice, stopVoice } = useVoicePlayer()

// 默认保持收起（2026-12-28 用户拍板）：进入页面与切换分镜时全部收起；
// 手动展开的卡片在保存/刷新（segId 不变）时保持用户展开状态不强制收回。
const foldAll = () => new Set((props.item?.shots || []).map((s) => s.id))
const foldedIds = ref(foldAll())
watch(() => props.item?.segId, () => { foldedIds.value = foldAll(); stopVoice() })

function toggleFold(id) {
  const s = new Set(foldedIds.value)
  if (s.has(id)) s.delete(id)
  else s.add(id)
  foldedIds.value = s
  // 展开/收起某张卡时也同步选中这一镜（seek:false 不动播放头），剧本对照高亮随之跟随
  const target = (props.item?.shots || []).find((sh) => Number(sh.id) === Number(id))
  if (target && Number(props.selectedShotId) !== Number(id)) emit('select-shot', target, { seek: false })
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
const soundShort = computed(() => soundSummary.value.replace(/^声音提示：/, '声音：'))

const listRootRef = ref(null)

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

// 播放头/切点切到某镜时高亮并滚入视野（nearest 不扰动已在屏内的卡片）
const selectedId = computed(() => props.selectedShotId)
watch(selectedId, (id) => {
  if (id == null) return
  nextTick(() => {
    const root = listRootRef.value
    if (!root) return
    const el = root.querySelector(`.shot-card[data-shot-id="${CSS.escape(String(id))}"]`)
    el?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest', inline: 'nearest' })
  })
})

function revealShot(id) {
  const s = new Set(foldedIds.value)
  s.delete(id)
  foldedIds.value = s
}

// ── 本场剧本高亮对照：点选镜头（即使卡片收起）自动高亮该镜 scriptSpan 并滚到该段 ──
const scriptOpen = ref(false)
const scriptBodyRef = ref(null)
const hitMarkRef = ref(null)

// 先在原文精确匹配；找不到（空白/换行差异）时按去空白序列映射回原文字符区间
function locateSpanInText(fullText, span) {
  const raw = String(span || '').trim()
  const text = String(fullText || '')
  if (!raw || !text) return null
  const exact = text.indexOf(raw)
  if (exact >= 0) return { start: exact, end: exact + raw.length }
  const normChars = []
  const normToOrig = []
  for (let i = 0; i < text.length; i += 1) {
    if (!/\s/.test(text[i])) { normChars.push(text[i]); normToOrig.push(i) }
  }
  const spanNorm = raw.replace(/\s+/g, '')
  if (!spanNorm) return null
  const pos = normChars.join('').indexOf(spanNorm)
  if (pos < 0) return null
  const startOrig = normToOrig[pos]
  const endOrig = normToOrig[pos + spanNorm.length - 1] + 1
  return { start: startOrig, end: endOrig }
}

const activeScriptShot = computed(() => {
  const shots = props.item?.shots || []
  return shots.find((s) => Number(s.id) === Number(props.selectedShotId)) || null
})
const hitRange = computed(() => locateSpanInText(props.sceneScript, activeScriptShot.value?.scriptSpan))
const scriptBefore = computed(() => (hitRange.value ? props.sceneScript.slice(0, hitRange.value.start) : props.sceneScript))
const scriptHit = computed(() => (hitRange.value ? props.sceneScript.slice(hitRange.value.start, hitRange.value.end) : ''))
const scriptAfter = computed(() => (hitRange.value ? props.sceneScript.slice(hitRange.value.end) : ''))

async function scrollToHit() {
  if (!scriptOpen.value || !hitRange.value) return
  await nextTick()
  hitMarkRef.value?.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
}

function toggleScriptPanel() {
  scriptOpen.value = !scriptOpen.value
  if (scriptOpen.value) scrollToHit()
}
function handleOpenScript(shot) {
  scriptOpen.value = true
  if (Number(props.selectedShotId) !== Number(shot.id)) {
    emit('select-shot', shot, { seek: false })
  }
  scrollToHit()
}
watch(() => [props.selectedShotId, props.sceneScript, scriptOpen.value], () => {
  if (scriptOpen.value) scrollToHit()
})
defineExpose({ revealShot })
</script>

<template>
  <div v-if="item" class="shots-section">
    <div class="ss-head">
      <div class="ss-head-top">
        <span class="ss-title">分镜内镜头 <span class="count-badge">{{ item.shots.length }}</span></span>
        <div class="ml-auto" style="display:flex;align-items:center;gap:5px;flex-shrink:0">
          <button type="button" class="mini-btn" :class="{ 'script-toggle-on': scriptOpen }" :title="scriptOpen ? '收起本场剧本原文对照' : '显示本场完整剧本原文：点选镜头自动高亮对应片段（卡片收起也能用）'" @click="toggleScriptPanel">{{ scriptOpen ? '收起剧本' : '本场剧本' }}</button>
          <button type="button" class="mini-btn" title="全部展开" @click="expandAll">展开</button>
          <button type="button" class="mini-btn" title="全部收起" @click="collapseAll">收起</button>
          <button type="button" class="ss-rail-close" title="收起镜头栏，放大中央视频区（可在顶部「镜头 N」重新展开）" aria-label="收起镜头栏" @click="emit('collapse-rail')">»</button>
        </div>
      </div>
      <div class="ss-head-sub">
        <span v-if="quota" class="ss-quota" title="按当前出片引擎的图/音色槽位上限计算（与出片编译器同一份参考包数据）">
          <template v-if="quota.over"><b class="over">图超槽 {{ quota.usedImg }}/{{ quota.maxImg }}</b></template>
          <template v-else>图 <b :class="{ over: quota.usedImg > quota.maxImg }">{{ quota.usedImg }}/{{ quota.maxImg }}</b> · 音 {{ quota.usedAud }}/{{ quota.maxAud }} · 余{{ quota.remain }}</template>
        </span>
        <span class="ss-sub" :title="soundSummary + '（本分镜共用，点击打开「声音与站位」修改）'" @click="emit('open-sound')">{{ soundShort }}</span>
      </div>
    </div>

    <!-- 本场剧本高亮对照面板（内嵌右栏顶部，不遮视频、不占舞台高度） -->
    <div v-if="scriptOpen" class="script-panel">
      <div class="script-panel-head">
        <span class="script-panel-title">本场剧本原文</span>
        <span class="script-panel-hint">点镜头自动高亮对应片段</span>
        <button type="button" class="script-panel-close" title="收起本场剧本" @click="scriptOpen = false">✕</button>
      </div>
      <div ref="scriptBodyRef" class="script-fulltext">
        <template v-if="sceneScript">
          <span>{{ scriptBefore }}</span><mark v-if="hitRange" ref="hitMarkRef" class="script-hit">{{ scriptHit }}</mark><span>{{ scriptAfter }}</span>
        </template>
        <span v-else class="muted">暂未取到本场剧本原文</span>
      </div>
      <div v-if="sceneScript && activeScriptShot && !hitRange" class="script-panel-foot muted">
        当前镜头登记的剧本片段与这场原文没对上（剧本可能修改过）。
      </div>
    </div>

    <div ref="listRootRef" class="shots-scroll">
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
        @open-issue="(p) => emit('open-issue', p)"
        @open-script="handleOpenScript"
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
