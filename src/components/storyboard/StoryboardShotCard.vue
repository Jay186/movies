<script setup>
import { ref, computed, onMounted, onBeforeUnmount } from 'vue'
import { useProjectStore } from '../../stores/project'
import { api } from '../../services/api'
import {
  parseDialogueRows, hasTimingPlan, isPositionIssueItem, cleanRefLabel, issueText,
} from '../../utils/storyboardWorkbench'
import { toastError } from '../../services/dialog'

const props = defineProps({
  shot: { type: Object, required: true },
  indexInSeg: { type: Number, required: true },
  scene: { type: Object, required: true },
  segCtx: { type: Object, default: null },
  selected: { type: Boolean, default: false },
  folded: { type: Boolean, default: false },
  errors: { type: Array, default: () => [] },
  warnings: { type: Array, default: () => [] },
  tokenizer: { type: Function, required: true },
})
const emit = defineEmits([
  'select', 'toggle-fold', 'open-duration', 'open-timing', 'open-edit', 'open-position',
  'open-regen', 'open-versions', 'open-ref', 'open-issue', 'open-script', 'saved',
])
const store = useProjectStore()

const locked = computed(() => !!props.shot.locked)
const hasPlan = computed(() => hasTimingPlan(props.shot))
const isCombat = computed(() => props.shot.isCombat === 1)
const regenerating = computed(() => store.regeneratingShotIds.includes(props.shot.id))

const timingErrors = computed(() => props.errors.filter((e) => e.code === 'TIMING_PLAN_CONFLICT'))
const otherErrors = computed(() => props.errors.filter((e) => e.code !== 'TIMING_PLAN_CONFLICT'))
const posIssues = computed(() => {
  const list = []
  const st = props.shot.stateIssues || {}
  for (const e of st.errors || []) if (isPositionIssueItem(e)) list.push(e)
  for (const w of st.warnings || []) if (isPositionIssueItem(w)) list.push(w)
  for (const it of props.scene.locationRefIssues || []) list.push(it)
  for (const w of props.warnings) if (isPositionIssueItem(w)) list.push(w)
  return list
})

const dlgRows = computed(() => parseDialogueRows(props.shot.dialogue).filter((d) => d.text.trim() || d.character.trim()))
const finalText = computed(() => (props.shot.finalFrame || props.shot.worldStateOut || '').trim())

// 参考图/文字主体匹配：按 appear（段内 1-based 镜号）归属
const myRefs = computed(() => {
  const refs = props.segCtx?.refs || []
  const k = props.indexInSeg
  const main = []
  const cont = []
  for (const r of refs) {
    if (r.kind === 'continuity' || r.kind === 'endframe') {
      if (k === 1) cont.push(r)
      continue
    }
    if ((r.appear || []).includes(k)) main.push(r)
  }
  return { main, cont }
})

const speakers = computed(() => {
  const names = []
  for (const d of dlgRows.value) if (d.character && !names.includes(d.character)) names.push(d.character)
  return names
})
function audioForSpeaker(who) {
  const list = props.segCtx?.audioRefs || []
  return list.find((a) => a.label === who) || list.find((a) => cleanRefLabel(a.label) === who) || null
}
function droppedAudioLabel(who) {
  const dropped = props.segCtx?.droppedOverLimitSpeakers || []
  return dropped.includes(who)
}

// 更多菜单
const moreOpen = ref(false)
const moreRef = ref(null)
function onDocClick(e) {
  if (moreOpen.value && moreRef.value && !moreRef.value.contains(e.target)) moreOpen.value = false
}
onMounted(() => document.addEventListener('click', onDocClick))
onBeforeUnmount(() => document.removeEventListener('click', onDocClick))

async function toggleLock() {
  if (!store.assertEpisodeWritable('切换锁定')) return
  moreOpen.value = false
  try {
    await api.updateShot(store.currentEpisodeId, props.shot.id, { locked: locked.value ? 0 : 1 })
    await store.refreshStoryboardShots()
    emit('saved')
  } catch (e) {
    toastError(locked.value ? '解锁失败' : '锁定失败', { detail: e.message })
  }
}
async function toggleCombat() {
  if (locked.value || !store.assertEpisodeWritable('切换戏型')) return
  moreOpen.value = false
  try {
    await api.updateShot(store.currentEpisodeId, props.shot.id, { is_combat: isCombat.value ? 0 : 1 })
    await store.refreshStoryboardShots()
    emit('saved')
  } catch (e) {
    toastError('切换文/武戏失败', { detail: e.message })
  }
}

function mentionCls(kind) {
  return kind === 'character' ? 'mention-c' : kind === 'scene' ? 'mention-s' : kind === 'prop' ? 'mention-p' : ''
}

const tagTitle = computed(() =>
  [props.shot.shotType, props.shot.cameraAngle, props.shot.cameraMovement, props.shot.lens].filter(Boolean).join(' · '),
)
function audTitle(who) {
  const a = audioForSpeaker(who)
  if (a) return `${who}：${a.subjectNum ? '绑定 Subject ' + a.subjectNum : '画外音色'}（音色槽 <Audio ${a.slot}>）`
  return `${who}：${droppedAudioLabel(who) ? '超音色槽上限未挂' : '未设音色文件 · 默认嗓音'}`
}
</script>

<template>
  <div
    class="shot-card"
    :class="[{ cur: selected, 'has-err': timingErrors.length > 0, 'has-qc-tip': otherErrors.length > 0, folded, 'is-locked': locked }]"
    :data-shot-id="shot.id"
    :title="`原镜号 ${shot.shotNumber}`"
  >
    <div class="sc-head" @click="emit('select', shot, { seek: true })">
      <div class="sc-head-row">
        <span class="sc-caret" title="折叠/展开本卡" @click.stop="emit('toggle-fold', shot.id)">▾</span>
        <span class="sc-name" title="点击折叠/展开" @click.stop="emit('toggle-fold', shot.id)">镜头 {{ indexInSeg }}</span>
        <span v-if="locked" class="sc-lock-tag" title="已锁定：锁定后不可编辑、改时长、AI 改稿或回退版本">
          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><rect x="4" y="11" width="16" height="10" rx="2" /><path d="M8 11V7a4 4 0 018 0v4" /></svg>已锁
        </span>
        <button
          type="button"
          class="sc-dur"
          :class="{ conflict: timingErrors.length }"
          :disabled="locked"
          :title="hasPlan ? '本镜按时间计划推导时长，点击打开「这镜时间怎么定」' : '点击修改这镜时长（后续镜头自动顺延）'"
          @click.stop="emit('open-duration', shot)"
        >
          {{ shot.duration }}s
          <svg class="dur-pen" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9" /><path d="M16.5 3.5a2.12 2.12 0 013 3L7 19l-4 1 1-4z" /></svg>
        </button>

        <div class="sc-tags" :title="tagTitle">
          <span v-if="shot.shotType" class="stag blue">{{ shot.shotType }}</span>
          <span v-if="shot.cameraAngle" class="stag">{{ shot.cameraAngle }}</span>
          <span v-if="shot.cameraMovement" class="stag">{{ shot.cameraMovement }}</span>
          <span v-if="isCombat" class="stag danger-tag" title="武戏：出片自动加载打斗增强">武戏</span>
        </div>

        <button
          v-if="timingErrors.length"
          type="button"
          class="sc-err-badge"
          title="时间计划推导时长与当前时长不一致，点击一键处理"
          @click.stop="emit('open-timing', shot)"
        >时长冲突</button>
        <button
          v-if="otherErrors.length"
          type="button"
          class="sc-err-badge"
          :title="`本镜有 ${otherErrors.length} 处出片前需处理的异常（点击打开小调整卡，逐项教你改）`"
          @click.stop="emit('open-issue', { shot, issueCode: otherErrors.length === 1 ? (otherErrors[0]?.code || '') : '' })"
        >{{ otherErrors.length }} 处问题</button>

        <div class="sc-actions" @click.stop>
          <button type="button" class="sc-act" :disabled="locked || regenerating" @click="emit('open-edit', shot)">编辑</button>
          <button
            type="button"
            class="sc-act"
            :class="{ 'warn-dot': posIssues.length > 0 }"
            :data-iss="posIssues.length"
            title="位置检查：检查这镜开头和结尾跟前后镜头接不接得上（锁定也可查看）"
            @click="emit('open-position', shot)"
          >位置检查</button>
          <div ref="moreRef" class="more-wrap">
            <button type="button" class="sc-act" :class="{ on: moreOpen }" title="更多操作（AI 改稿、历史版本、文武戏、锁定）" @click="moreOpen = !moreOpen">更多 ▾</button>
            <div v-if="moreOpen" class="dropdown" style="right:0;top:calc(100% + 4px)">
              <button type="button" :disabled="locked || regenerating" :title="locked ? '锁定镜不可 AI 改稿，请先解锁' : ''" @click="moreOpen = false; emit('open-regen', shot)">
                <span>{{ regenerating ? 'AI 重写中…' : 'AI 帮我改这镜' }}</span>
              </button>
              <button type="button" @click="moreOpen = false; emit('open-versions', shot)"><span>历史版本</span></button>
              <button type="button" :disabled="locked" :title="locked ? '锁定镜不可切换文/武戏' : '武戏出片自动加载打斗增强（LoRA）'" @click="toggleCombat">
                <span>{{ isCombat ? '切换为文戏' : '切换为武戏' }}</span>
              </button>
              <div class="dd-sep"></div>
              <button type="button" @click="toggleLock">
                <span>{{ locked ? '解锁本镜' : '锁定本镜' }}</span><span class="muted">{{ locked ? '已锁·点我解锁' : '防重拆' }}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
      <div v-if="!folded" class="sc-submeta">
        <span class="mono">段内 {{ shot.relStart }}–{{ shot.relEnd }}s</span>
        <span class="sc-subsep">·</span>
        <span>原镜号 {{ shot.shotNumber }}</span>
        <template v-if="shot.lens"><span class="sc-subsep">·</span><span>{{ shot.lens }}</span></template>
      </div>
    </div>

    <!-- V2：单行温和小提示（折叠态也显示），点击只打开这一镜的小调整卡，不再跳去位置检查 -->
    <div
      v-if="otherErrors.length"
      class="sc-soft-tip"
      :title="(otherErrors[0]?.guide?.title || issueText(otherErrors[0])) + '（点这里直接调整）'"
      @click.stop="emit('open-issue', { shot, issueCode: otherErrors.length === 1 ? (otherErrors[0]?.code || '') : '' })"
    >
      <span class="t-left">
        <span class="t-dot"></span>
        <span>{{ otherErrors.length === 1 ? (otherErrors[0]?.guide?.shortTag || '这处小地方要调') : `这镜有 ${otherErrors.length} 处小地方要调` }}</span>
      </span>
      <span class="t-go">去调 ›</span>
    </div>

    <div class="sc-main">
      <div class="sc-text-col">
        <div v-if="String(shot.scriptSpan || '').trim()" class="sc-line">
          <span class="sc-k">剧本</span>
          <div
            class="sc-v sc-script-quote"
            title="本镜对应的剧本原文片段（点击在右侧打开本场完整剧本并高亮定位）"
            @click.stop="emit('open-script', shot)"
          >
            <span class="sc-script-text">{{ shot.scriptSpan }}</span>
            <span class="sc-script-more">对照全文 ›</span>
          </div>
        </div>
        <div class="sc-line">
          <span class="sc-k">画面</span>
          <div class="sc-v">
            <template v-for="(seg, si) in tokenizer(shot.description)" :key="si">
              <span v-if="seg.kind !== 'text'" class="mention" :class="mentionCls(seg.kind)">{{ seg.text }}</span><template v-else>{{ seg.text }}</template>
            </template>
          </div>
        </div>
        <div v-if="shot.actionNote" class="sc-line act">
          <span class="sc-k">动作</span>
          <div class="sc-v">{{ shot.actionNote }}</div>
        </div>
        <div v-if="dlgRows.length" class="sc-line">
          <span class="sc-k">台词</span>
          <div class="sc-v">
            <div class="sc-dlg-box">
              <div v-for="(d, di) in dlgRows" :key="di" class="sc-dlg-row">
                <span class="sc-dlg-who">{{ d.character || '未指定说话人' }}<template v-if="d.offscreen">（画外）</template><template v-else-if="d.voiceover">（旁白）</template></span>
                <span v-if="d.tone" class="sc-dlg-tone">{{ d.tone }}</span>
                <span class="sc-dlg-text">「{{ d.text }}」</span>
              </div>
            </div>
          </div>
        </div>
        <div v-if="shot.soundEffects || shot.humanVoice" class="sc-line act">
          <span class="sc-k">{{ dlgRows.length ? '音效' : '声音' }}</span>
          <div class="sc-v">
            <div v-if="shot.soundEffects">{{ shot.soundEffects }}</div>
            <div v-if="shot.humanVoice" style="color:var(--text-2)"><span class="muted" style="font-size:10.5px;margin-right:4px">人声</span>{{ shot.humanVoice }}</div>
          </div>
        </div>
        <div v-if="shot.purpose" class="sc-purpose"><b>任务</b>{{ shot.purpose }}</div>
        <div
          v-if="finalText"
          class="sc-end-state"
          title="本镜结束时的定格画面（点击进「位置检查」查看全文或修改）"
          @click.stop="emit('open-position', shot)"
        ><b>结尾画面</b>{{ finalText }}</div>
      </div>

      <div class="sc-side-assets">
        <div class="sc-side-title"><span>本镜资产</span></div>
        <div v-if="myRefs.main.length" class="sc-refs">
          <button
            v-for="r in myRefs.main"
            :key="r.key"
            type="button"
            class="sc-ref"
            :title="r.hasImage ? `${r.label}（点击查看大图与槽位说明）` : `${r.label}：未上传参考图，出片按文字外观参考（点击查看）`"
            @click.stop="emit('open-ref', r, indexInSeg - 1)"
          >
            <span class="sc-ref-thumb" :class="{ 'no-img': !r.imageUrl }">
              <img v-if="r.imageUrl" :src="r.imageUrl" alt="" loading="lazy" />
              <template v-else>文</template>
              <span v-if="r.picNum" class="p-tag">P{{ r.picNum }}</span>
            </span>
            <span class="sc-ref-name">{{ cleanRefLabel(r.label) }}</span>
          </button>
        </div>
        <div v-for="r in myRefs.cont" :key="r.key">
          <button type="button" class="text-ref-chip" :title="`上一段尾帧接力锚（作为第 ${r.picNum} 张参考图上传）`" @click.stop="emit('open-ref', r, 0)">
            ↳ 段首承接上一段尾帧 <span class="p-tag">P{{ r.picNum }}</span>
          </button>
        </div>
        <span v-if="!myRefs.main.length && !myRefs.cont.length" class="sc-empty-note">本镜未声明参考资产</span>

        <template v-if="speakers.length">
          <div class="sc-side-title" style="margin-top:2px"><span>音色</span></div>
          <div class="sc-aud-list">
            <div
              v-for="who in speakers"
              :key="who"
              class="sc-aud"
              :class="{ none: !audioForSpeaker(who) }"
              :data-aud-name="who"
              :title="audTitle(who)"
            >
              <template v-if="audioForSpeaker(who)">
                <span class="a-tag">&lt;Audio {{ audioForSpeaker(who).slot }}&gt;</span>
                <span class="a-name">{{ who }}</span>
                <span class="a-bind">{{ audioForSpeaker(who).subjectNum ? '→ Subject ' + audioForSpeaker(who).subjectNum : '画外音色' }}</span>
                <slot name="audio-play" :audio="audioForSpeaker(who)">
                  <span class="a-play" style="pointer-events:none">音色槽</span>
                </slot>
              </template>
              <template v-else>
                <span class="a-tag">音色</span>
                <span class="a-name">{{ who }}</span>
                <span class="a-bind">{{ droppedAudioLabel(who) ? '超槽未挂' : '默认嗓音' }}</span>
              </template>
            </div>
          </div>
        </template>
      </div>
    </div>
  </div>
</template>
