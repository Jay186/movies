<script setup>
import { ref, computed } from 'vue'
import { useProjectStore } from '../../stores/project'
import { api } from '../../services/api'
import { confirmDialog } from '../../services/dialog'
import { hasStructuredState, isPositionIssueItem, isBoilerplateStateIssue, issueCode, issueText } from '../../utils/storyboardWorkbench'
import StoryboardModal from './StoryboardModal.vue'

const props = defineProps({
  shot: { type: Object, required: true },
  episodeId: { type: [Number, String], required: true },
  indexInSeg: { type: Number, default: 1 },
  isSegHead: { type: Boolean, default: false },
  prevShot: { type: Object, default: null },
  scene: { type: Object, default: () => ({}) },
  qcErrors: { type: Array, default: () => [] },
  qcWarnings: { type: Array, default: () => [] },
  otherShotSegLabel: { type: String, default: '' },
})
const emit = defineEmits(['close', 'saved', 'open-state', 'open-sound', 'switch-shot', 'open-timing', 'open-issue'])
const store = useProjectStore()

const locked = computed(() => !!props.shot.locked)
const hasStructInitial = computed(() => hasStructuredState(props.shot, 'initial'))
const hasStructFinal = computed(() => hasStructuredState(props.shot, 'final'))
const hasAnyStruct = computed(() => hasStructInitial.value || hasStructFinal.value)

// 承接判定与后端 canInheritWorldState 的 transitionIn 条件对齐（同场且有上一镜才成立）
const isCarryIn = computed(() => {
  if (!props.prevShot || hasStructInitial.value) return false
  const t = String(props.shot.transitionIn || '').trim()
  if (!/^(continue|continuity|carry|soft.?continuity|承接|连续承接|软接续)$/i.test(t)) return false
  if (props.prevShot.storyboardSceneId != null && props.shot.storyboardSceneId != null
    && props.prevShot.storyboardSceneId !== props.shot.storyboardSceneId) return false
  return true
})
const manualInOpen = ref(!isCarryIn.value && !props.isSegHead)

const worldStateIn = ref(props.shot.worldStateIn || '')
const finalFrame = ref(props.shot.finalFrame || props.shot.worldStateOut || '')
const saving = ref(false)
const error = ref('')
const posInitialSnapshot = JSON.stringify({ in: worldStateIn.value, end: finalFrame.value })
const posHasUnsaved = () => JSON.stringify({ in: worldStateIn.value, end: finalFrame.value }) !== posInitialSnapshot
async function posGuardJump(fn) {
  if (!posHasUnsaved()) { fn(); return }
  const ok = await confirmDialog({
    title: '有未保存的位置修改',
    description: '你改过开头或结尾画面还没点「保存位置修改」，离开会丢失这些改动。要先放弃它们继续吗？',
    confirmText: '放弃并继续',
    cancelText: '留在这里继续改',
    tone: 'warn',
  })
  if (ok) fn()
}

// 问题分层：位置/衔接类进主区；非位置 ERROR 单独红框显示（绝不吞掉）；其余进折叠小建议
const posIssues = computed(() => {
  const list = []
  const st = props.shot.stateIssues || {}
  for (const e of st.errors || []) if (isPositionIssueItem(e)) list.push(e)
  for (const w of st.warnings || []) if (isPositionIssueItem(w)) list.push(w)
  for (const it of props.scene.locationRefIssues || []) list.push(it)
  for (const w of props.qcWarnings) if (isPositionIssueItem(w)) list.push(w)
  for (const e of props.qcErrors) if (isPositionIssueItem(e) && e.code !== 'TIMING_PLAN_CONFLICT') list.push(e)
  return list
})
const nonPosErrors = computed(() => props.qcErrors.filter((e) => e.code !== 'TIMING_PLAN_CONFLICT' && !isPositionIssueItem(e)))
const hasTimingConflict = computed(() => props.qcErrors.some((e) => e.code === 'TIMING_PLAN_CONFLICT'))
const showLocationRefEntry = computed(() => {
  if ((props.scene?.locationRefIssues || []).length > 0) return true
  return posIssues.value.some((it) => /位置引用|locationRef|位置引用/i.test(`${issueCode(it)} ${issueText(it)}`))
})
const minorSuggestions = computed(() => {
  const list = []
  for (const w of props.qcWarnings) if (!isPositionIssueItem(w) && !isBoilerplateStateIssue(w)) list.push(w)
  for (const w of props.shot.stateIssues?.warnings || []) {
    if (!isPositionIssueItem(w) && !isBoilerplateStateIssue(w)) list.push(w)
  }
  return list
})

async function save() {
  if (locked.value || saving.value) return
  const payload = {}
  if (!hasStructFinal.value && finalFrame.value.trim() !== (props.shot.finalFrame || '').trim()) {
    payload.finalFrame = finalFrame.value.trim()
  }
  const canEditIn = manualInOpen.value && !isCarryIn.value && !hasStructInitial.value
  if (canEditIn && worldStateIn.value.trim() !== (props.shot.worldStateIn || '').trim()) {
    payload.worldStateIn = worldStateIn.value.trim()
  }
  if (!Object.keys(payload).length) { emit('close'); return }
  if (!store.assertEpisodeWritable('保存位置与末帧')) return
  saving.value = true
  error.value = ''
  try {
    await api.updateShot(props.episodeId, props.shot.id, payload)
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
    title="位置检查（开头与结尾衔接）"
    :sub="`镜头 ${indexInSeg} · 原镜号 ${shot.shotNumber} · 只核对人物位置、朝向和前后接不接得上`"
    size="lg"
    :close-disabled="saving"
    @close="emit('close')"
  >
    <p class="muted" style="font-size:12px;line-height:1.7;margin-bottom:12px">
      「这镜结尾」是结束时定格的画面，<b style="color:var(--text-1)">下一镜会接着它往下拍</b>。改了这里保存后，镜头卡底部的「结尾画面」会立即更新，旧成片会标「成片过时」（旧片保留不删）。
    </p>

    <div class="form-row">
      <label class="form-label">这镜开头画面（谁在哪、朝哪、谁画外）</label>
      <template v-if="hasStructInitial">
        <div class="pos-readonly-box">{{ worldStateIn || '（由结构化开场状态生成）' }}</div>
        <div class="pos-hint">
          <span>本镜登记了结构化开场状态，自由文本会与状态表混写，请到完整状态核对里改。</span>
          <button type="button" class="mini-btn" @click="posGuardJump(() => emit('open-state', shot))">打开完整状态核对 →</button>
        </div>
      </template>
      <template v-else-if="isCarryIn">
        <div class="pos-readonly-box">{{ worldStateIn || '（上一镜结尾为空）' }}</div>
        <div class="pos-hint">
          <span>本镜自动承接上一镜结尾（保存时会按上一镜结尾刷新，所以这里不直接改字，否则会被盖回）。</span>
          <button type="button" class="mini-btn" @click="posGuardJump(() => emit('switch-shot', prevShot))">去改上一镜结尾 →</button>
        </div>
      </template>
      <template v-else-if="isSegHead && !manualInOpen">
        <div class="pos-readonly-box">{{ worldStateIn || '（本段第一镜开场画面）' }}</div>
        <div class="pos-hint">
          <span>本段第一镜：开场通常取自「声音与站位」里调度卡的【人物初始位】。</span>
          <span style="display:flex;gap:6px;flex-shrink:0">
            <button type="button" class="mini-btn" @click="posGuardJump(() => emit('open-sound'))">去改人物站位 →</button>
            <button type="button" class="mini-btn" @click="manualInOpen = true">手动改本镜开场</button>
          </span>
        </div>
      </template>
      <template v-else>
        <textarea v-model="worldStateIn" class="textarea" style="min-height:76px" placeholder="写清开始拍时各角色的位置、姿态、朝向"></textarea>
      </template>
    </div>

    <div class="form-row">
      <label class="form-label">这镜结尾画面（下一镜接着它拍）</label>
      <textarea
        v-if="!hasStructFinal"
        v-model="finalFrame"
        class="textarea"
        style="min-height:80px"
        placeholder="写清结束时谁在哪、什么姿态与朝向、手里拿着什么"
      ></textarea>
      <template v-else>
        <div class="pos-readonly-box">{{ shot.finalFrame || finalFrame }}</div>
        <div class="pos-hint">
          <span>末帧由结构化结束状态生成。</span>
          <button type="button" class="mini-btn" @click="posGuardJump(() => emit('open-state', shot))">打开完整状态核对 →</button>
        </div>
      </template>
    </div>

    <div v-if="hasTimingConflict" class="issue-card error" style="display:flex;align-items:center;justify-content:space-between;gap:10px">
      <div><b>时间计划与时长不一致：</b>这镜的时长冲突请先处理（可在弹窗里一键对齐）。</div>
      <button type="button" class="btn btn-primary btn-sm" style="flex-shrink:0" @click="posGuardJump(() => emit('open-timing', shot))">处理时长冲突</button>
    </div>

    <div v-if="nonPosErrors.length">
      <div class="pos-sec-title" style="color:var(--warn)">另外这几条不归位置管，但出片前要调好（{{ nonPosErrors.length }} 条）</div>
      <div v-for="(it, i) in nonPosErrors" :key="i" class="issue-card" style="border-color:rgba(232,163,61,0.28);background:rgba(232,163,61,0.06)">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px">
          <div style="min-width:0" :title="issueCode(it)">
            <div style="color:var(--text-1);font-weight:600">{{ it.guide?.title || issueText(it) }}</div>
            <div style="color:var(--text-2);font-size:11.5px;margin-top:3px">{{ it.guide?.shortTag ? (it.guide?.explain || issueText(it)) : issueText(it) }}</div>
          </div>
          <button type="button" class="btn btn-line btn-xs" style="color:var(--accent);border-color:var(--accent-line);flex-shrink:0" @click="posGuardJump(() => emit('open-issue', { shotId: props.shot.id, code: it.code }))">去处理这条 →</button>
        </div>
      </div>
    </div>

    <div class="pos-sec-title">位置和前后衔接（{{ posIssues.length }} 条要注意）</div>
    <div v-if="posIssues.length">
      <div v-for="(it, i) in posIssues" :key="i" class="issue-card">
        <span :title="issueCode(it)">{{ issueText(it) }}</span>
      </div>
    </div>
    <div v-else class="pos-ok">✓ 位置和前后衔接没发现问题</div>

    <details v-if="minorSuggestions.length" class="pos-other">
      <summary>还有 {{ minorSuggestions.length }} 条画面小建议（布光、景别比例等，跟位置无关，可忽略）</summary>
      <div style="margin-top:8px">
        <div v-for="(it, i) in minorSuggestions" :key="i" class="muted" style="font-size:11.5px;line-height:1.6;padding:5px 0;border-bottom:1px solid var(--line)">
          <span v-if="issueCode(it)" class="ic-code">{{ issueCode(it) }}</span>{{ issueText(it) }}
        </div>
      </div>
    </details>

    <div v-if="locked" class="pos-hint" style="margin-top:10px;color:var(--warn)">
      本镜已锁定：位置内容可查看，保存修改需先到「更多 → 解锁本镜」。
    </div>
    <div v-if="hasAnyStruct || showLocationRefEntry" class="pos-hint" style="margin-top:8px">
      <button type="button" class="mini-btn" @click="posGuardJump(() => emit('open-state', shot))">
        {{ hasAnyStruct ? '打开完整状态核对（含位置引用 / 遮挡 / 动作变化）→' : '打开完整状态核对（修改上方位置引用问题）→' }}
      </button>
    </div>
    <div v-if="error" class="issue-card error" style="margin-top:10px">{{ error }}</div>

    <template #foot>
      <button type="button" class="btn btn-line" :disabled="saving" @click="emit('close')">取消</button>
      <button type="button" class="btn btn-primary" :disabled="saving || locked" @click="save">{{ saving ? '保存中…' : '保存位置修改' }}</button>
    </template>
  </StoryboardModal>
</template>
