<script setup>
import { computed, ref, watch, onMounted, onBeforeUnmount, nextTick } from 'vue'
import { api } from '../services/api'
import { ACTION_PHASES, timingPlanValue, timingSource } from '../../shared/storyboardTiming.js'
import { STATE_CHANGE_FIELDS, STATE_CHANGE_FIELD_LABELS } from '../../shared/storyboardState.js'
import StoryboardModal from './storyboard/StoryboardModal.vue'

// props/emits 契约与旧 ShotTimingDialog 完全一致（shot, episodeId → @close / @saved），
// 额外增加可选事件 switch-to-duration（转成自己定秒数后联动打开数字时长弹窗）。
// 权威秒数一律来自服务端只读接口 timing-preview（纯 CPU、零 LLM）；高级区完整保留原组件能力。
const props = defineProps({ shot: { type: Object, required: true }, episodeId: { type: [Number, String], required: true }, startMode: { type: String, default: '' } })
const emit = defineEmits(['close', 'saved', 'switch-to-duration'])

const clone = (v) => JSON.parse(JSON.stringify(v))
const DEFAULT_TAIL_REASON = '延续末尾姿态和已声明的微动作'

const actionNote = ref(props.shot.actionNote || '')
const lines = ref((() => {
  let raw = []
  try { raw = typeof props.shot.dialogue === 'string' ? JSON.parse(props.shot.dialogue || '[]') : props.shot.dialogue } catch { raw = [] }
  return clone(Array.isArray(raw) ? raw : raw ? [raw] : [])
})())
const original = timingPlanValue(props.shot.timingPlan)
const events = ref(original ? clone(original.events || []) : [])
const tailHoldSeconds = ref(original?.tailHoldSeconds ?? 0)
const tailReason = ref(original?.tailReason || '')

const usePlanMode = ref(props.startMode === 'plan' ? true : props.startMode === 'manual' ? false : !!original)
const advice = ref(null)
const error = ref('')
const busy = ref(false)
const computing = ref(false)
const fitHint = ref('')
const closestDuration = ref(null)
const outerDur = ref(Number(props.shot.duration) || 0)
const advOpen = ref(false)
const manualInput = ref(Number(props.shot.duration) || 4)

let nextId = Date.now() % 100000
let previewRevision = 0
let debounceTimer = null

const plan = computed(() => ({
  version: 1,
  source: timingSource({ actionNote: actionNote.value }, lines.value),
  events: events.value.map((e) => {
    const out = { ...e }
    for (const key of ['minimumSeconds', 'maximumSeconds']) if (out[key] == null || out[key] === '') delete out[key]
    if (!['action', 'hold'].includes(out.kind) || typeof out.visibleEvidence !== 'string' || !out.visibleEvidence.trim()) delete out.visibleEvidence
    return out
  }),
  tailHoldSeconds: Number(tailHoldSeconds.value) || 0,
  tailReason: tailReason.value || '',
  ...(original?.director ? { director: clone(original.director) } : {}),
}))

const characterNames = computed(() => {
  let raw = props.shot.characters
  if (typeof raw === 'string') { try { raw = JSON.parse(raw) } catch { raw = [] } }
  return Array.isArray(raw) ? raw.map((entry) => String(entry?.name || entry)).filter(Boolean) : []
})

const kindLabel = (e) => e.kind === 'dialogue'
  ? `第 ${(e.dialogueIndex ?? 0) + 1} 句台词`
  : e.kind === 'action' ? `动作 · ${ACTION_PHASES[e.phase] || '阶段'}`
    : e.kind === 'pause' ? '停顿' : '保持不动'

async function fetchPreview() {
  if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null }
  const rev = ++previewRevision
  computing.value = true
  error.value = ''
  try {
    const result = await api.previewShotTiming(props.episodeId, props.shot.id, {
      actionNote: actionNote.value,
      dialogue: lines.value,
      timingPlan: usePlanMode.value ? plan.value : null,
    })
    if (rev === previewRevision) advice.value = result.advice
  } catch (e) {
    if (rev === previewRevision) error.value = e.message || '计算失败'
  } finally {
    if (rev === previewRevision) computing.value = false
  }
}
function schedulePreview() {
  fitHint.value = ''
  closestDuration.value = null
  if (debounceTimer) clearTimeout(debounceTimer)
  debounceTimer = setTimeout(fetchPreview, 150)
}
watch([actionNote, lines, events, tailHoldSeconds, tailReason, usePlanMode], schedulePreview, { deep: true })

const currentOuter = computed(() => outerDur.value)
const adviceDur = computed(() => Number(advice.value?.duration) || 0)
const hasErrors = computed(() => (advice.value?.errors || []).length > 0)
const isMismatch = computed(() => usePlanMode.value && !!advice.value && !hasErrors.value && Math.abs(adviceDur.value - currentOuter.value) > 0.001)

function round3(n) { return Math.round(Number(n) * 1000) / 1000 }

async function fitToTarget(target) {
  if (!(target > 0)) return null
  fitHint.value = ''
  closestDuration.value = null
  await fetchPreview()
  if (!advice.value || advice.value.mode === 'legacy') return null

  const content = Number(advice.value.contentSeconds) || 0
  if (target >= content) {
    tailHoldSeconds.value = round3(Math.max(0, target - content))
    if (tailHoldSeconds.value > 0 && !tailReason.value.trim()) tailReason.value = DEFAULT_TAIL_REASON
  } else {
    const flexEvents = events.value.filter((e) => e.kind !== 'dialogue')
    const mins = new Map(flexEvents.map((e) => [e.id, Math.max(0.1, Number(e.minimumSeconds) || 0.1)]))
    const ratio = target / Math.max(content, 0.01)
    for (const e of flexEvents) {
      const cur = Number(e.durationSeconds) || 0
      e.durationSeconds = round3(Math.max(mins.get(e.id) || 0.1, Math.min(cur, cur * ratio)))
    }
    tailHoldSeconds.value = 0
  }
  await fetchPreview()
  return advice.value
}

async function savePlan(alreadyComputed = false) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    if (!alreadyComputed) await fetchPreview()
    if (!usePlanMode.value) return
    if (error.value || !advice.value || advice.value.errors?.length) return
    const dialogue = lines.value.map(({ startTime, endTime, start_time, end_time, ...d }) => d)
    await api.updateShot(props.episodeId, props.shot.id, { timingPlan: plan.value, actionNote: actionNote.value, dialogue })
    emit('saved')
  } catch (e) {
    error.value = e.message || '保存失败'
  } finally {
    busy.value = false
  }
}
async function acceptDerivedNow() { await savePlan(false) }

async function applyFitAndSave(target) {
  if (busy.value || computing.value) return
  busy.value = true
  try {
    const fitted = await fitToTarget(Number(target))
    if (fitted && !fitted.errors?.length && Math.abs(Number(fitted.duration) - Number(target)) <= 0.02) {
      busy.value = false
      await savePlan(true)
      return
    }
    advOpen.value = true
    closestDuration.value = fitted && Number.isFinite(Number(fitted.duration)) ? Number(fitted.duration) : null
    if (fitted?.errors?.length) fitHint.value = '计划规则提示：' + fitted.errors[0] + '（已展开高级项可改）'
    else if (closestDuration.value != null) fitHint.value = `受动作和台词用时限制，最接近能凑到 ${closestDuration.value} 秒（目标 ${target} 秒）。`
    else fitHint.value = '这次没算成，请点「高级」检查事件后重试。'
  } finally {
    busy.value = false
  }
}

async function useLegacy() {
  busy.value = true
  error.value = ''
  try {
    await api.updateShot(props.episodeId, props.shot.id, { timingPlan: null })
    emit('saved')
    emit('switch-to-duration')
  } catch (e) {
    error.value = e.message || '切换失败'
  } finally {
    busy.value = false
  }
}

async function saveManualDuration(v) {
  const val = Number(v)
  if (!(val > 0)) { error.value = '请输入大于 0 的秒数'; return }
  busy.value = true
  error.value = ''
  try {
    await api.updateShot(props.episodeId, props.shot.id, { duration: val })
    outerDur.value = val
    manualInput.value = val
    emit('saved')
  } catch (e) {
    error.value = e.message || '保存失败'
  } finally {
    busy.value = false
  }
}

function switchToPlanDraft() {
  if (!events.value.length) {
    const baseDur = Math.max(1, outerDur.value || 3)
    events.value = [{ id: `act-${++nextId}`, kind: 'action', phase: 'execution', after: [], offsetSeconds: 0, durationSeconds: baseDur, reason: '恢复按戏自动算：先按当前时长排入，保存前请核对各阶段' }]
  }
  usePlanMode.value = true
}

const scopeTargets = (e) => Array.isArray(e.scope?.targets) ? e.scope.targets : []
const targetChoices = (e) => [...new Set([...characterNames.value, ...scopeTargets(e)])]
const wholeFreeze = (e) => e.scope?.mode === 'freeze' && e.scope?.targets === 'all' && !e.scope?.parts?.length
const partInputs = ref({})
function setHoldMode(e, mode) {
  if (!mode) { delete e.scope; delete partInputs.value[e.id] }
  else {
    e.scope = { ...(e.scope || { targets: [] }), mode }
    if (!wholeFreeze(e)) delete e.scope.trimSafe
  }
}
function setAllTargets(e, checked) {
  e.scope.targets = checked ? 'all' : []
  if (!wholeFreeze(e)) delete e.scope.trimSafe
}
function setTargets(e, ev) {
  e.scope.targets = [...ev.target.selectedOptions].map((o) => o.value)
  delete e.scope.trimSafe
}
function setParts(e, text) {
  partInputs.value[e.id] = text
  const parts = [...new Set(String(text).split(/[,，、\s]+/).map((s) => s.trim()).filter(Boolean))]
  if (parts.length) e.scope.parts = parts
  else delete e.scope.parts
  if (!wholeFreeze(e)) delete e.scope.trimSafe
}
function addStateChange(e) {
  if (!Array.isArray(e.stateChanges)) e.stateChanges = []
  e.stateChanges.push({ name: '', fields: [] })
}
function addEvent(kind, extra = {}) {
  let id
  do { id = `event-${++nextId}` } while (events.value.some((e) => e.id === id))
  events.value.push({ id, kind, after: [], offsetSeconds: 0, ...(kind === 'dialogue' ? {} : { durationSeconds: 1 }), reason: '', ...extra })
}
function addDialogueEvent() {
  const used = new Set(events.value.filter((e) => e.kind === 'dialogue').map((e) => e.dialogueIndex))
  const index = lines.value.findIndex((_, i) => !used.has(i))
  addEvent('dialogue', { dialogueIndex: index >= 0 ? index : 0, reason: '完整呈现此句台词' })
}
function syncDialoguesIntoPlan() {
  const scheduled = new Set(events.value.filter((e) => e.kind === 'dialogue').map((e) => e.dialogueIndex))
  lines.value.forEach((_, i) => {
    if (!scheduled.has(i)) events.value.push({ id: `dlg-${++nextId}`, kind: 'dialogue', dialogueIndex: i, after: [], offsetSeconds: 0, reason: '完整呈现此句台词' })
  })
}

const ledgerRows = computed(() => {
  if (!advice.value?.windows) return []
  const rows = advice.value.windows.map((w) => {
    const ev = events.value.find((e) => e.id === w.id) || w
    const dur = round3(w.end - w.start)
    let title = kindLabel(ev)
    let sub = `${w.start}s – ${w.end}s`
    if (w.kind === 'dialogue') {
      const d = lines.value[w.dialogueIndex != null ? w.dialogueIndex : 0]
      title = `说话：「${d ? d.text : ''}」`
      sub = `按语气语速估算约 ${dur} 秒${d?.tone ? `（${d.tone}）` : ''}`
    } else {
      const desc = String(ev.visibleEvidence || ev.reason || '').trim()
      if (desc) sub = `${desc.length > 36 ? desc.slice(0, 36) + '…' : desc}（${w.start}–${w.end}s）`
    }
    return { key: w.id || `${w.start}-${w.end}`, title, sub, dur }
  })
  const tail = Number(tailHoldSeconds.value) || 0
  if (tail > 0.001) rows.push({ key: '__tail', title: '结尾多停一会儿', sub: tailReason.value || '动作演完后多留的余量', dur: tail })
  return rows
})

onMounted(async () => {
  if (usePlanMode.value && !original && !events.value.length) switchToPlanDraft()
  await nextTick()
  await fetchPreview()
})
onBeforeUnmount(() => {
  if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null }
  previewRevision += 1
})
</script>

<template>
  <StoryboardModal
    title="这镜时间怎么定？"
    :sub="`原镜号 ${shot.shotNumber} · 外层设几秒要和里面演完的秒数对得上（秒数由系统权威计算）`"
    size="lg"
    :close-disabled="busy"
    @close="emit('close')"
  >
    <div v-if="!usePlanMode" class="tp-hero neutral">
      <div class="tp-hero-title">当前是「自己定秒数」模式</div>
      <div class="tp-hero-sub">这镜现在写死为 <b>{{ outerDur }} 秒</b>（不按时间计划自动计算，改秒数后后续镜头时间轴自动顺延）。</div>
      <div class="tp-quick-row">
        <span>改成</span>
        <input v-model.number="manualInput" type="number" step="0.1" min="0.5" class="input" style="width:90px" />
        <span>秒</span>
        <button type="button" class="btn btn-primary" :disabled="busy" @click="saveManualDuration(manualInput)">{{ busy ? '保存中…' : '改成这个秒数' }}</button>
        <button type="button" class="btn btn-line btn-sm" :disabled="busy" title="重新启用时间计划，用里面的戏计算这镜秒数" @click="switchToPlanDraft">恢复按戏自动算</button>
      </div>
    </div>

    <template v-else>
      <div class="tp-hero" :class="!advice ? 'neutral' : hasErrors ? 'err' : isMismatch ? 'warn' : 'ok'">
        <template v-if="!advice">
          <div class="tp-hero-title">正在计算里面的戏要几秒…</div>
        </template>
        <template v-else-if="hasErrors">
          <div class="tp-hero-title">这份时间账还差一点没排对</div>
          <div class="tp-hero-sub">{{ (advice?.errors || []).join('；') }}</div>
          <div class="tp-hero-tip">可以点开下面「高级」把缺的段落补齐，或点底部「转成自己定秒数」直接指定这镜几秒。</div>
        </template>
        <template v-else-if="isMismatch">
          <div class="tp-hero-title">现在时长 {{ outerDur }} 秒 ≠ 按戏算出的 {{ adviceDur }} 秒</div>
          <div class="tp-hero-sub">这就是报「时长冲突」的原因：两边差了 {{ round3(Math.abs(adviceDur - outerDur)) }} 秒。点下面任意一个办法让两边一致（立即保存生效）：</div>
          <div class="tp-hero-btns">
            <button type="button" class="btn btn-primary" :disabled="busy || computing" @click="acceptDerivedNow">按系统算的改成 {{ adviceDur }} 秒</button>
            <button type="button" class="btn btn-line" :disabled="busy || computing" @click="applyFitAndSave(outerDur)">保留 {{ outerDur }} 秒，把里面的戏补齐到 {{ outerDur }} 秒</button>
          </div>
        </template>
        <template v-else>
          <div class="tp-hero-title">✓ 时间账对得上：现在这镜是 {{ outerDur }} 秒</div>
          <div class="tp-hero-sub">想改成别的秒数，填下面的数点「调成这个秒数」，里面的戏会自动帮你凑齐并立即保存。</div>
          <div class="tp-quick-row">
            <span>我想改成</span>
            <input v-model.number="manualInput" type="number" step="0.5" min="0.3" class="input" style="width:84px" />
            <span>秒</span>
            <button type="button" class="btn btn-primary" :disabled="busy || computing" @click="applyFitAndSave(manualInput)">{{ busy ? '处理中…' : '调成这个秒数' }}</button>
          </div>
        </template>
        <div v-if="fitHint" style="margin-top:8px;font-size:12px;color:var(--warn)">
          {{ fitHint }}
          <button v-if="closestDuration != null && !hasErrors" type="button" class="mini-btn" style="margin-left:8px" :disabled="busy" @click="savePlan(true)">就用 {{ closestDuration }} 秒保存</button>
        </div>
      </div>

      <div class="tp-ledger">
        <div class="tp-ledger-head">
          <span>里面各段戏的时间账</span>
          <span>{{ computing ? '计算中…' : '系统算出 ' }}<b v-if="!computing" style="margin-left:4px">{{ hasErrors ? '有误' : adviceDur + 's' }}</b></span>
        </div>
        <div v-for="r in ledgerRows" :key="r.key" class="tp-ledger-row">
          <span class="tp-ledger-txt" :title="r.title + ' ' + r.sub">{{ r.title }}<small>{{ r.sub }}</small></span>
          <b class="mono">{{ r.dur }} 秒</b>
        </div>
        <div v-if="!ledgerRows.length && !computing" class="muted" style="font-size:12px;padding:8px 0">还没排具体动作段，可在下方高级区添加。</div>
      </div>
      <p v-if="advice?.warnings?.length" style="font-size:11.5px;color:var(--warn);margin:6px 0;line-height:1.5">{{ advice.warnings.join('；') }}</p>

      <details class="tp-adv" :open="advOpen" @toggle="advOpen = $event.target.open">
        <summary>高级：手动细调每一段戏分了几秒、动作文本与台词（平时不用点开）</summary>
        <div style="display:flex;align-items:center;gap:6px;margin:8px 0;flex-wrap:wrap">
          <button type="button" class="mini-btn" @click="addEvent('action', { phase: 'execution', reason: '' })">+ 加一段动作</button>
          <button type="button" class="mini-btn" @click="addDialogueEvent">+ 排一句台词</button>
          <button type="button" class="mini-btn" @click="addEvent('pause', { reason: '' })">+ 加停顿</button>
          <button type="button" class="mini-btn" @click="addEvent('hold', { reason: '' })">+ 加保持</button>
          <button type="button" class="mini-btn" @click="syncDialoguesIntoPlan">把最新台词同步进来</button>
        </div>

        <label class="form-label" style="display:block;margin-top:6px">完整动作过程（保留准备、执行、结果和反应）</label>
        <textarea v-model="actionNote" class="textarea" rows="3" style="margin-bottom:10px"></textarea>

        <div v-if="lines.length" style="margin-bottom:10px">
          <div class="form-label" style="margin-bottom:5px">台词原文与句内停顿（时间计划估时的输入）</div>
          <div v-for="(line, i) in lines" :key="i" class="dlg-row-card">
            <div style="display:grid;grid-template-columns:1.4fr 2fr 110px;gap:6px;align-items:center">
              <div style="font-size:12px;padding:4px 2px">第 {{ i + 1 }} 句 · {{ line.character || '未指定' }}</div>
              <input v-model="line.text" class="input" placeholder="台词原文" />
              <label style="display:flex;align-items:center;gap:4px;font-size:11px">停顿 <input v-model.number="line.pauseSeconds" type="number" min="0" step="0.1" class="input" style="width:48px;height:26px;padding:2px 4px" /></label>
            </div>
            <input v-model="line.tone" class="input" style="margin-top:5px" placeholder="语气（影响语速估时）" />
          </div>
        </div>

        <div v-if="!events.length" class="muted" style="font-size:12px;margin:6px 0">尚未安排事件；请添加动作阶段并把每句台词安排进去。</div>

        <div v-for="(e, i) in events" :key="e.id" class="dlg-row-card">
          <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px">
            <b style="font-size:12px">{{ i + 1 }} · {{ kindLabel(e) }}</b>
            <button type="button" class="mini-btn" style="color:var(--danger)" @click="events.splice(i, 1)">删除</button>
          </div>
          <div class="tp-adv-grid">
            <label>完成后开始（可多选，空选=从镜首开始）
              <select v-model="e.after" multiple class="select" style="height:62px">
                <option v-for="other in events.filter((x) => x.id !== e.id)" :key="other.id" :value="other.id">{{ kindLabel(other) }}（{{ events.indexOf(other) + 1 }}）</option>
              </select>
            </label>
            <label>再等待（秒）
              <input v-model.number="e.offsetSeconds" type="number" min="0" step="0.1" class="input" />
            </label>
            <label v-if="e.kind === 'dialogue'">对应台词（第几句）
              <select v-model.number="e.dialogueIndex" class="select">
                <option v-for="(ln, li) in lines" :key="li" :value="li">第 {{ li + 1 }} 句 · {{ ln.character }}：{{ String(ln.text || '').slice(0, 12) }}</option>
              </select>
            </label>
            <label v-else-if="e.kind === 'action'">动作阶段
              <select v-model="e.phase" class="select">
                <option v-for="(label, phase) in ACTION_PHASES" :key="phase" :value="phase">{{ label }}</option>
              </select>
            </label>
            <label v-if="e.kind !== 'dialogue'">安排时长（秒）
              <input v-model.number="e.durationSeconds" type="number" min="0" step="0.1" class="input" />
            </label>
            <label v-if="e.kind !== 'dialogue'">最低建议（可空）
              <input v-model.number="e.minimumSeconds" type="number" min="0" step="0.1" class="input" />
            </label>
            <label v-if="e.kind !== 'dialogue'">最长建议（可空）
              <input v-model.number="e.maximumSeconds" type="number" min="0" step="0.1" class="input" />
            </label>
          </div>

          <div v-if="e.kind === 'hold'" style="margin-top:8px;border-top:1px solid var(--line);padding-top:8px;font-size:11.5px">
            <label style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">保持方式
              <select :value="e.scope?.mode || ''" class="select" style="width:auto" @change="setHoldMode(e, $event.target.value)">
                <option value="">维持姿态（沿用微动作）</option>
                <option value="pose">指定对象维持姿态</option>
                <option value="freeze">指定对象完全静止</option>
              </select>
              <span v-if="e.scope" style="display:inline-flex;align-items:center;gap:4px"><input type="checkbox" :checked="e.scope.targets === 'all'" class="accent-accent" @change="setAllTargets(e, $event.target.checked)" />作用于全体角色</span>
            </label>
            <div v-if="e.scope" style="display:flex;gap:10px;margin-top:6px;flex-wrap:wrap">
              <select v-if="e.scope.targets !== 'all'" multiple class="select" style="height:56px;min-width:180px" :value="e.scope.targets" @change="setTargets(e, $event)">
                <option v-for="name in targetChoices(e)" :key="name" :value="name">{{ name }}</option>
              </select>
              <input :value="partInputs[e.id] ?? (e.scope.parts || []).join(', ')" class="input" style="flex:1;min-width:160px" placeholder="仅限部位（英文逗号分隔，可空）" @input="setParts(e, $event.target.value)" />
              <label v-if="wholeFreeze(e)" style="display:inline-flex;align-items:center;gap:4px"><input v-model="e.scope.trimSafe" type="checkbox" class="accent-accent" />允许参与安全裁尾</label>
            </div>
          </div>

          <input v-if="e.kind === 'action' || e.kind === 'hold'" v-model="e.visibleEvidence" class="input" style="margin-top:8px" placeholder="观众应看到的结果（可选，供看片核对）" />

          <div v-if="e.kind === 'action'" style="margin-top:8px;border-top:1px solid var(--line);padding-top:8px">
            <div style="display:flex;align-items:center;justify-content:space-between;font-size:11.5px;color:var(--text-2);margin-bottom:4px">
              <span>此动作负责的状态变化（可选）</span>
              <button type="button" class="mini-btn" @click="addStateChange(e)">添加变化</button>
            </div>
            <div v-for="(change, ci) in e.stateChanges || []" :key="ci" style="display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-top:5px">
              <select v-model="change.name" class="select" style="width:110px">
                <option value="">选择角色</option>
                <option v-for="name in [...new Set([...characterNames, ...(change.name ? [change.name] : [])])]" :key="name" :value="name">{{ name }}</option>
              </select>
              <select v-model="change.fields" multiple class="select" style="height:50px;flex:1;min-width:160px">
                <option v-for="field in STATE_CHANGE_FIELDS" :key="field" :value="field">{{ STATE_CHANGE_FIELD_LABELS[field] }}</option>
              </select>
              <button type="button" class="mini-btn" @click="e.stateChanges.splice(ci, 1)">移除</button>
            </div>
          </div>

          <input v-model="e.reason" class="input" style="margin-top:8px" placeholder="时间安排依据，例如：看清递出结果后再发问" />
        </div>

        <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:10px;font-size:12px">
          <label style="display:flex;align-items:center;gap:6px">结尾多停一会儿 <input v-model.number="tailHoldSeconds" type="number" class="input" min="0" step="0.1" style="width:84px;height:28px" /> 秒</label>
          <label style="display:flex;align-items:center;gap:6px;flex:1;min-width:220px">多停理由 <input v-model="tailReason" type="text" class="input" placeholder="多停时间大于 0 时必填，如：延续末尾姿态" style="flex:1;height:28px" /></label>
        </div>
      </details>
    </template>

    <div v-if="error" class="issue-card error" style="margin-top:10px">{{ error }}</div>

    <template #foot>
      <button v-if="usePlanMode" type="button" class="btn btn-line" :disabled="busy" title="清掉时间计划，改成直接填这镜几秒" @click="useLegacy">转成自己定秒数（不用它算）</button>
      <button type="button" class="btn btn-line" :disabled="busy" style="margin-left:auto" @click="emit('close')">关闭</button>
      <button
        v-if="usePlanMode"
        type="button"
        class="btn btn-primary"
        :disabled="busy || computing || hasErrors || !advice"
        :title="hasErrors ? '还有时间项没排对，请先处理红字提示' : '保存时间计划，由系统推导这镜时长'"
        @click="savePlan(false)"
      >{{ busy ? '保存中…' : '保存当前计划' }}</button>
    </template>
  </StoryboardModal>
</template>
