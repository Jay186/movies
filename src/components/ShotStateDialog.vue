<script setup>
import { computed, ref } from 'vue'
import { useProjectStore } from '../stores/project'
import { api } from '../services/api'
import { characterPartOptions } from '../constants/characterParts.js'
import { parseStateArray, normalizeLocationRefs, validateShotStates, STATE_SIDES, STATE_POSTURES, LYING_POSES, STATE_CHANGE_FIELDS, locationRefKey, occlusionState } from '../../shared/storyboardState.js'
import { timingPlanValue } from '../../shared/storyboardTiming.js'

const props = defineProps({ shot: { type: Object, required: true }, scene: { type: Object, default: () => ({}) } })
const emit = defineEmits(['close', 'saved'])
const store = useProjectStore()
const clone = (value) => JSON.parse(JSON.stringify(value))
const initialRaw = props.shot.initialStateJson ?? props.shot.initial_state_json
const finalRaw = props.shot.finalStateJson ?? props.shot.final_state_json
const initial = parseStateArray(initialRaw), final = parseStateArray(finalRaw)
const rows = ref({ initial: clone(initial.entries), final: clone(final.entries) })
const original = clone(rows.value)
const clears = ref({ initial: false, final: false })
const refs = ref(clone(parseStateArray(props.scene?.locationRefs ?? props.scene?.location_refs_json).entries))
const originalRefs = JSON.stringify(refs.value)
const actionNote = ref(props.shot.actionNote || '')
const hasTimingPlan = computed(() => !!timingPlanValue(props.shot.timingPlan))
const intent = (() => { const value = props.shot.actionIntent; if (value && typeof value === 'object') return clone(value); try { return JSON.parse(value || '{}') || {} } catch { return {} } })()
const changes = ref(clone(intent.stateChanges || []))
const originalChanges = JSON.stringify(changes.value)
const saving = ref(false), error = ref('')
const labels = { 'frame-left': '画面左', 'frame-right': '画面右', 'frame-center': '画面中央', offscreen: '画外', standing: '站姿', seated: '坐姿', kneeling: '跪姿', prone: '趴卧', lying: '躺卧', supine: '仰卧', left_side: '左侧卧', right_side: '右侧卧' }
const fieldLabels = { posture: '姿态', supportRef: '支撑位置', lyingPose: '卧姿', visibleParts: '可见部位', occludedBy: '遮挡对象', holding: '持物' }
const actorNames = computed(() => [...new Set([...(props.shot.characters || []), ...rows.value.initial.map((e) => e.name), ...rows.value.final.map((e) => e.name)])])
const stateInput = computed(() => ({ ...props.shot,
  actionNote: actionNote.value,
  initialState: clears.value.initial ? '' : rows.value.initial.length ? rows.value.initial : initialRaw,
  finalState: clears.value.final ? '' : rows.value.final.length ? rows.value.final : finalRaw,
  actionIntent: { ...intent, stateChanges: changes.value },
}))
const issues = computed(() => validateShotStates(stateInput.value, { locationRefs: refs.value,
  knownCharacters: new Set(store.characters.map((e) => e.name)), knownProps: new Set(store.props.map((e) => e.name)) }))
const locationErrors = computed(() => normalizeLocationRefs(refs.value).errors)
function register(phase) {
  clears.value[phase] = false
  for (const name of props.shot.characters || []) if (!rows.value[phase].some((e) => e.name === name)) rows.value[phase].push({ name, side: '', posture: '' })
}
function clear(phase) { rows.value[phase] = []; clears.value[phase] = true }
function sideChanged(entry) {
  if (entry.side !== 'offscreen') return
  for (const key of ['facing', 'visibleParts']) delete entry[key]
  if (entry.posture === '') delete entry.posture
  // 画外只改变投影，不能借此抹去物理姿态、持物或实体覆盖。
  if (entry.occludedBy && typeof entry.occludedBy === 'object') {
    const cover = { ...entry.occludedBy }; delete cover.viewOccluder
    if (Object.keys(cover).length) entry.occludedBy = cover
    else delete entry.occludedBy
  }
}
function postureChanged(entry) { if (!['lying', 'prone'].includes(entry.posture)) delete entry.lyingPose; else if (entry.posture === 'prone' && entry.lyingPose) entry.lyingPose = 'prone' }
function supportChanged(entry, value) { const match = refs.value.find((r) => locationRefKey(r) === value); if (match) entry.supportRef = { sourceSceneId: Number(match.sourceSceneId), localKey: match.localKey }; else if (value === 'clear') entry.supportRef = null; else delete entry.supportRef }
function setParts(entry, value) { if (!value.trim()) delete entry.visibleParts; else entry.visibleParts = [...new Set(value.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean))] }
function coverLabel(ref) { return ref?.kind === 'location' ? refs.value.find((loc) => locationRefKey(loc) === locationRefKey(ref))?.labelZh || ref.localKey : ref?.name || '' }
function coverValue(entry, key) { const value = occlusionState(entry.occludedBy); if (key === 'physicalCover' ? value.physicalKnown : value.viewKnown) { const ref = value[key]; return ref === null ? 'clear' : ref?.kind === 'location' ? `location:${locationRefKey(ref)}` : `${ref?.kind}:${ref?.name}` }; return '' }
function setCover(entry, key, value) {
  const cover = entry.occludedBy && typeof entry.occludedBy === 'object' ? { ...entry.occludedBy } : {}
  if (!value) delete cover[key]
  else if (value === 'clear') cover[key] = null
  else {
    const [kind, ...name] = value.split(':')
    const ref = kind === 'location' ? { kind, sourceSceneId: Number(name[0]), localKey: name.slice(1).join(':') } : { kind, name: name.join(':') }
    const before = cover[key]
    const same = before?.kind === ref.kind && (ref.kind === 'location' ? locationRefKey(before) === locationRefKey(ref) : before?.name === ref.name)
    cover[key] = key === 'physicalCover' && same && before.coveredParts ? { ...ref, coveredParts: before.coveredParts } : ref
  }
  if (Object.keys(cover).length) entry.occludedBy = cover
  else delete entry.occludedBy
}
function classifyLegacy(entry, key) {
  const legacy = occlusionState(entry.occludedBy).legacy
  if (!legacy) return
  const cover = { ...entry.occludedBy }, ref = legacy.kind === 'location' ? { kind: legacy.kind, sourceSceneId: legacy.sourceSceneId, localKey: legacy.localKey } : { kind: legacy.kind, name: legacy.name }
  for (const field of ['kind', 'name', 'sourceSceneId', 'localKey']) delete cover[field]
  entry.occludedBy = { ...cover, [key]: ref }
}
function setCoveredParts(entry, value) {
  const cover = occlusionState(entry.occludedBy).physicalCover
  if (!cover) return
  const next = { ...cover }
  if (value.trim()) next.coveredParts = [...new Set(value.split(/[,，\s]+/).map((part) => part.trim()).filter(Boolean))]
  else delete next.coveredParts
  entry.occludedBy = { ...entry.occludedBy, physicalCover: next }
}
function togglePart(entry, part, checked) { entry.visibleParts = checked ? [...new Set([...(entry.visibleParts || []), part])] : (entry.visibleParts || []).filter((item) => item !== part); if (!entry.visibleParts.length && !entry.occludedBy) delete entry.visibleParts }
function changeFields(name) { return changes.value.find((e) => e.name === name)?.fields || [] }
function toggleChange(name, field, checked) {
  let row = changes.value.find((e) => e.name === name)
  if (!row && checked) { row = { name, fields: [] }; changes.value.push(row) }
  if (!row) return
  row.fields = checked ? [...new Set([...row.fields, field])] : row.fields.filter((f) => f !== field)
  changes.value = changes.value.filter((e) => e.fields.length)
}
function addLocation() { refs.value.push({ sourceSceneId: '', localKey: globalThis.crypto.randomUUID(), labelZh: '', labelEn: '', sourceFingerprint: '', evidence: '' }) }
async function save() {
  if (hasTimingPlan.value && actionNote.value !== (props.shot.actionNote || '')) { error.value = '本镜已启用时间计划，请在导演时间计划入口修改动作并重新核对后保存'; return }
  if (issues.value.errors.length || locationErrors.value.length) { error.value = '请先处理下方列出的状态或位置引用问题'; return }
  const payload = {}
  for (const phase of ['initial', 'final']) {
    if (clears.value[phase]) payload[phase + 'StateJson'] = ''
    else if (JSON.stringify(rows.value[phase]) !== JSON.stringify(original[phase])) payload[phase + 'State'] = rows.value[phase]
  }
  if (JSON.stringify(refs.value) !== originalRefs) payload.locationRefs = refs.value
  if (JSON.stringify(changes.value) !== originalChanges) payload.actionIntent = { ...intent, stateChanges: changes.value }
  if (actionNote.value !== (props.shot.actionNote || '')) payload.actionNote = actionNote.value
  if (!Object.keys(payload).length) { emit('close'); return }
  if (!store.assertEpisodeWritable('保存状态')) return
  saving.value = true; error.value = ''
  try { await api.updateShot(store.currentEpisodeId, props.shot.id, payload); emit('saved') }
  catch (e) { error.value = e.message || '状态保存失败' }
  finally { saving.value = false }
}
</script>

<template>
  <div class="fixed inset-0 z-[80] flex items-center justify-center bg-black/70 p-4" @click.self="!saving && emit('close')">
    <div class="flex max-h-[92vh] w-full max-w-5xl flex-col overflow-hidden rounded-shell border border-border bg-bg-card text-xs text-text-primary">
      <div class="flex items-center justify-between border-b border-border px-5 py-3"><h3 class="text-sm font-medium">{{ shot.shotNumber }} · 开场 / 动作变化 / 结束</h3><button :disabled="saving" @click="emit('close')">关闭</button></div>
      <div class="space-y-5 overflow-y-auto p-5">
        <p class="leading-relaxed text-text-secondary">状态决定本镜首末画面，中英文同源生成。物理字段未另登记时保持已知事实，无历史时才是未知；明确解除请选解除并登记负责动作。取景部位和视线遮挡按本镜重建。无法确认旧稿时可移除该端结构并标待核对。</p>
        <section v-for="(phaseLabel, phase) in { initial: '开场状态', final: '结束状态' }" :key="phase" class="space-y-3">
          <div class="flex items-center gap-3"><h4 class="font-medium">{{ phaseLabel }}</h4><button type="button" class="text-accent" @click="register(phase)">登记本镜角色</button><button type="button" class="ml-auto text-text-muted" @click="clear(phase)">保留文本并标待核对</button></div>
          <p v-if="!rows[phase].length" class="text-text-muted">{{ clears[phase] ? '保存后移除该端结构，保留已有文本并等待核对。' : '尚未登记；可逐项填写，不会从另一端自动猜测。' }}</p>
          <div v-for="entry in rows[phase]" :key="entry.name" class="space-y-2 rounded-btn border border-border p-3">
            <div class="flex flex-wrap items-center gap-3"><strong>{{ entry.name }}</strong><label>位置 <select v-model="entry.side" class="rounded-btn border border-border bg-bg-primary p-1.5" @change="sideChanged(entry)"><option value="">待核对</option><option v-for="side in STATE_SIDES" :key="side" :value="side">{{ labels[side] }}</option></select></label>
              <template><label>物理姿态 <select v-model="entry.posture" class="rounded-btn border border-border bg-bg-primary p-1.5" @change="postureChanged(entry)"><option :value="undefined">沿用已知 / 无历史则未知</option><option value="">待核对</option><option v-for="posture in STATE_POSTURES" :key="posture" :value="posture">{{ labels[posture] }}</option></select></label>
                <label v-if="['lying', 'prone'].includes(entry.posture)">卧姿 <select v-model="entry.lyingPose" class="rounded-btn border border-border bg-bg-primary p-1.5"><option :value="undefined">未明确</option><option v-for="pose in LYING_POSES" :key="pose" :value="pose">{{ labels[pose] || pose }}</option></select></label>
                <label v-if="entry.side !== 'offscreen'">朝向 <select v-model="entry.facing" class="rounded-btn border border-border bg-bg-primary p-1.5"><option :value="undefined">本镜未明确</option><option value="camera">镜头</option><option value="away">背对镜头</option><option value="left">画面左</option><option value="right">画面右</option><option v-for="name in actorNames.filter((n) => n !== entry.name)" :key="name" :value="name">{{ name }}</option></select></label>
              </template>
            </div>
            <div class="grid gap-3 sm:grid-cols-2">
              <label>支撑位置 <select :value="entry.supportRef === null ? 'clear' : locationRefKey(entry.supportRef)" class="mt-1 w-full rounded-btn border border-border bg-bg-primary p-1.5" @change="supportChanged(entry, $event.target.value)"><option value="">沿用已知 / 无历史则未知</option><option value="clear">明确解除支撑引用</option><option v-for="loc in refs" :key="locationRefKey(loc)" :value="locationRefKey(loc)">{{ loc.labelZh || '待填写位置' }}</option></select></label>
              <label>手持道具 <select v-model="entry.holding" class="mt-1 w-full rounded-btn border border-border bg-bg-primary p-1.5"><option :value="undefined">沿用已知 / 无历史则未知</option><option :value="null">明确未持物 / 已放下</option><option v-for="prop in store.props" :key="prop.id" :value="prop.name">{{ prop.name }}</option></select></label>
              <div v-if="entry.side !== 'offscreen'">此时可见部位 <div class="mt-1 flex flex-wrap gap-2"><label v-for="(label, part) in characterPartOptions(entry.visibleParts || [])" :key="part" class="flex gap-1"><input type="checkbox" :checked="entry.visibleParts?.includes(part) || false" @change="togglePart(entry, part, $event.target.checked)" />{{ label }}</label></div><label class="mt-2 flex gap-1 text-text-muted"><input type="checkbox" :checked="Array.isArray(entry.visibleParts) && !entry.visibleParts.length" @change="$event.target.checked ? entry.visibleParts = [] : delete entry.visibleParts" />此时完全被遮挡</label><details class="mt-2 text-text-muted"><summary>自定义部位标识</summary><input :value="entry.visibleParts?.join(', ') || ''" class="mt-1 w-full rounded-btn border border-border bg-bg-primary p-1.5" placeholder="本镜未知时留空，不沿用上镜取景" @change="setParts(entry, $event.target.value)" /></details></div>
              <label v-for="key in ['physicalCover', 'viewOccluder'].filter((key) => key === 'physicalCover' || entry.side !== 'offscreen')" :key="key">{{ key === 'physicalCover' ? '实体持续覆盖' : '本镜视线遮挡' }} <select :value="coverValue(entry, key)" class="mt-1 w-full rounded-btn border border-border bg-bg-primary p-1.5" @change="setCover(entry, key, $event.target.value)"><option value="">{{ key === 'physicalCover' ? '沿用已知 / 无历史则未知' : '本镜未知（不跨镜沿用）' }}</option><option value="clear">{{ key === 'physicalCover' ? '明确解除实体覆盖' : '明确本镜无遮挡' }}</option><option v-for="prop in store.props" :key="`p${prop.id}`" :value="`prop:${prop.name}`">{{ prop.name }}（道具）</option><option v-for="actor in store.characters.filter((c) => c.name !== entry.name)" :key="`c${actor.id}`" :value="`character:${actor.name}`">{{ actor.name }}（角色）</option><option v-for="loc in refs" :key="`l${locationRefKey(loc)}`" :value="`location:${locationRefKey(loc)}`">{{ loc.labelZh }}（场内对象）</option></select></label>
              <label v-if="occlusionState(entry.occludedBy).physicalCover" class="sm:col-span-2">实体覆盖部位 <input :value="occlusionState(entry.occludedBy).physicalCover.coveredParts?.join(', ') || ''" class="mt-1 w-full rounded-btn border border-border bg-bg-primary p-1.5" placeholder="填写已确认被覆盖的部位ID，多个以逗号分隔；未知留空待核对" @change="setCoveredParts(entry, $event.target.value)" /><span class="mt-1 block text-text-muted">这是随动作变化的覆盖范围；不会从上一镜可见部位推断，也不增建角色身体档案。范围变化需登记遮挡动作。</span></label>
              <div v-if="occlusionState(entry.occludedBy).legacy" class="space-y-2 text-warn sm:col-span-2"><p>旧遮挡“{{ coverLabel(occlusionState(entry.occludedBy).legacy) }}”类别未知，暂不自动继承。请按事实分类：</p><div class="flex flex-wrap gap-3"><button type="button" class="text-accent" @click="classifyLegacy(entry, 'physicalCover')">实体持续覆盖</button><button type="button" class="text-accent" @click="classifyLegacy(entry, 'viewOccluder')">仅本镜视线遮挡</button></div></div>
            </div>
          </div>
        </section>
        <section class="space-y-2 border-t border-border pt-4"><h4 class="font-medium">动作变化</h4><p class="text-text-muted">勾选本镜动作实际完成的状态变化，并在动作说明中写清过程；不能用勾选替代动作依据。</p>
          <div v-for="name in actorNames" :key="name" class="flex flex-wrap gap-3"><span class="min-w-16">{{ name }}</span><label v-for="field in STATE_CHANGE_FIELDS" :key="field" class="flex gap-1"><input type="checkbox" :checked="changeFields(name).includes(field)" @change="toggleChange(name, field, $event.target.checked)" />{{ fieldLabels[field] }}</label></div>
          <textarea v-model="actionNote" :disabled="hasTimingPlan" rows="3" class="w-full rounded-btn border border-border bg-bg-primary p-2 disabled:opacity-60" aria-label="动作过程" />
          <p v-if="hasTimingPlan" class="text-text-muted">本镜已启用时间计划，请在镜头的“导演时间计划”入口修改动作并重新核对；此处仍可编辑首末状态与动作变化。</p>
        </section>
        <details class="border-t border-border pt-4"><summary class="cursor-pointer font-medium">场内位置引用（本场镜头共用）</summary><p class="my-2 text-text-muted">引用已有场景中的位置；不另建房间或强迫新增道具图。英文标签与中文同义，位置名称由数据决定。</p>
          <div v-for="(loc, i) in refs" :key="loc.localKey || i" class="mb-3 grid gap-2 rounded-btn border border-border p-3 sm:grid-cols-2">
            <label>来源场景 <select v-model.number="loc.sourceSceneId" class="mt-1 w-full rounded-btn border border-border bg-bg-primary p-1.5" @change="loc.sourceFingerprint = ''"><option value="">选择来源</option><option v-for="sceneAsset in store.assetScenes" :key="sceneAsset.id" :value="sceneAsset.id">{{ sceneAsset.title }}</option></select></label>
            <label>中文位置名 <input v-model="loc.labelZh" class="mt-1 w-full rounded-btn border border-border bg-bg-primary p-1.5" /></label><label>英文位置名 <input v-model="loc.labelEn" class="mt-1 w-full rounded-btn border border-border bg-bg-primary p-1.5" /></label><label>来源证据 <input v-model="loc.evidence" class="mt-1 w-full rounded-btn border border-border bg-bg-primary p-1.5" placeholder="场景描述或本场原文中的片段" /></label>
            <div class="flex flex-wrap items-center gap-3 sm:col-span-2"><span class="break-all font-mono text-text-muted">{{ loc.localKey }}</span><button type="button" class="text-accent" @click="loc.sourceFingerprint = ''">核对后采用当前场景版本</button><button type="button" class="ml-auto text-danger" @click="refs.splice(i, 1)">移除引用</button></div>
          </div><button type="button" class="text-accent" @click="addLocation">添加位置引用</button>
        </details>
        <div v-if="issues.errors.length || issues.warnings.length || locationErrors.length || error" class="space-y-1 rounded-btn border border-warn/40 p-3"><p v-for="message in locationErrors" :key="message" class="text-danger">{{ message }}</p><p v-for="issue in issues.errors" :key="issue.code + issue.message" class="text-danger">{{ issue.message }}</p><p v-for="issue in issues.warnings" :key="issue.code + issue.message" class="text-warn">{{ issue.message }}</p><p v-if="error" class="text-danger">{{ error }}</p></div>
      </div>
      <div class="flex justify-end gap-3 border-t border-border px-5 py-3"><button :disabled="saving" class="rounded-btn bg-bg-hover px-3 py-1.5" @click="emit('close')">取消</button><button :disabled="saving" class="rounded-btn bg-accent px-4 py-1.5 text-black disabled:opacity-40" @click="save">{{ saving ? '保存中…' : '保存状态' }}</button></div>
    </div>
  </div>
</template>
