<script setup>
import { ref, computed, onMounted, nextTick } from 'vue'
import { useProjectStore } from '../../stores/project'
import { api } from '../../services/api'
import { confirmDialog } from '../../services/dialog'
import { STORYBOARD_EDIT_OPTIONS } from '../../constants/app'
import { characterPartOptions } from '../../constants/characterParts.js'
import { hasTimingPlan, hasStructuredState, parseDialogueRows } from '../../utils/storyboardWorkbench'
import StoryboardModal from './StoryboardModal.vue'

const props = defineProps({
  shot: { type: Object, required: true },
  episodeId: { type: [Number, String], required: true },
  indexInSeg: { type: Number, default: 0 },
  focusField: { type: String, default: '' },
})
const emit = defineEmits(['close', 'saved', 'open-timing', 'open-state'])
const store = useProjectStore()
const bodyAnchorRef = ref(null)
onMounted(async () => {
  if (!props.focusField) return
  await nextTick()
  const root = bodyAnchorRef.value?.closest?.('.m-body')
  const el = root?.querySelector?.(`[data-field="${CSS.escape(props.focusField)}"]`)
  if (el) {
    el.scrollIntoView({ behavior: 'smooth', block: 'center' })
    el.classList.add('focus-flash')
    setTimeout(() => el.classList.remove('focus-flash'), 2200)
  }
})

const hasPlan = computed(() => hasTimingPlan(props.shot))
const structuredFinal = computed(() => hasStructuredState(props.shot, 'final'))
const locked = computed(() => !!props.shot.locked)

const shotTypeOptions = computed(() => {
  const base = [...STORYBOARD_EDIT_OPTIONS.shotTypes]
  if (form.value.shotType && !base.includes(form.value.shotType)) base.push(form.value.shotType)
  return base
})
const transitionOptions = computed(() => {
  const base = [...STORYBOARD_EDIT_OPTIONS.transitionIns]
  if (form.value.transitionIn && !base.includes(form.value.transitionIn)) base.push(form.value.transitionIn)
  return base
})

const initPresence = () => [...new Set([
  ...(props.shot.characters || []),
  ...(Array.isArray(props.shot.characterPresence) ? props.shot.characterPresence.map((e) => e.name) : []),
])].map((name) => {
  const existing = (Array.isArray(props.shot.characterPresence) ? props.shot.characterPresence : []).find((e) => e.name === name)
  return { name, mode: existing?.mode || '', parts: [...(existing?.parts || [])], sameInstance: true }
})

const form = ref({
  description: props.shot.description || '',
  actionNote: props.shot.actionNote || '',
  shotType: props.shot.shotType || '中景',
  cameraMovement: props.shot.cameraMovement || '',
  cameraAngle: props.shot.cameraAngle || '侧45度',
  cameraElevation: props.shot.cameraElevation || '',
  composition: props.shot.composition || '',
  finalFrame: props.shot.finalFrame || props.shot.worldStateOut || '',
  humanVoice: props.shot.humanVoice || '',
  soundEffects: props.shot.soundEffects || '',
  transitionIn: props.shot.transitionIn || '',
  propStates: (() => {
    const raw = props.shot.propStates
    const out = {}
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [name, v] of Object.entries(raw)) {
        const key = (v && typeof v === 'object') ? v.state : v
        if (String(key || '').trim()) out[name] = String(key)
      }
    }
    return out
  })(),
  characterPresence: initPresence(),
  dialogue: parseDialogueRows(props.shot.dialogue).map((d) => ({
    ...d,
    startTime: Number.isFinite(d.startTime) ? d.startTime : (Number(props.shot.startTime) || 0),
  })),
  purpose: props.shot.purpose || '',
  goal: props.shot.goal || '',
  emotionTone: props.shot.emotionTone || '',
  shotRole: props.shot.shotRole || '',
  infoPointsText: (props.shot.infoPoints || []).join('；'),
})
const presenceEdited = ref(false)
const initialPropStates = JSON.stringify(form.value.propStates)
const initialSnapshot = JSON.stringify(form.value)
// 道具状态下拉：本镜在场道具 ∪ 已选状态里的道具；只列库内登记过的状态（store.props[].states，
// 与后端 resolveShotPropStates 校验同一份 asset_states）。
const propStateRows = computed(() => {
  const names = [...new Set([
    ...(Array.isArray(props.shot.propAssets) ? props.shot.propAssets : []),
    ...Object.keys(form.value.propStates || {}),
  ].map((n) => String(n || '').trim()).filter(Boolean))]
  return names.map((name) => {
    const prop = (store.props || []).find((p) => p.name === name || p.nameEn === name)
    const states = Array.isArray(prop?.states) ? prop.states : []
    return {
      name,
      states: states.map((st) => ({
        key: st.state_key,
        label: `${st.label_zh || st.state_key}${st.is_default ? '（默认态）' : ''}`,
      })),
    }
  }).filter((row) => row.states.length)
})
const hasUnsavedChanges = () => JSON.stringify(form.value) !== initialSnapshot
async function guardLeave(fn) {
  if (!hasUnsavedChanges()) { fn(); return }
  const ok = await confirmDialog({
    title: '有未保存的修改',
    description: '当前弹窗里改过内容还没点「保存修改」，离开后这些未保存的改动会丢失。要先放弃它们继续跳转吗？',
    confirmText: '放弃并继续',
    cancelText: '留在这里继续改',
    tone: 'warn',
  })
  if (ok) fn()
}
function goTimingJump() { guardLeave(() => emit('open-timing', props.shot)) }
function goStateJump() { guardLeave(() => emit('open-state', props.shot)) }
const saving = ref(false)
const error = ref('')

function addDialogue() {
  form.value.dialogue.push({
    character: '', tone: '', text: '',
    startTime: Number(props.shot.startTime) || 0,
    pauseSeconds: 0, offscreen: false, voiceover: false,
  })
}
function removeDialogue(row) {
  // 按对象引用删除：杜绝原型按重排下标回填导致 offscreen/voiceover 字段错位的 bug
  const idx = form.value.dialogue.indexOf(row)
  if (idx >= 0) form.value.dialogue.splice(idx, 1)
}
const presencePartOptions = (entry) => characterPartOptions(entry.parts || [])

async function save() {
  if (locked.value || saving.value) return
  let dialogue = []
  if (!hasPlan.value) {
    dialogue = form.value.dialogue.map((d) => ({
      ...d,
      character: String(d.character || '').trim(),
      tone: String(d.tone || '').trim(),
      text: String(d.text || '').trim(),
      startTime: Number(d.startTime),
      pauseSeconds: Number(d.pauseSeconds) || 0,
    }))
    if (dialogue.some((d) => !d.character || !d.text || !Number.isFinite(d.startTime))) {
      error.value = '每句台词都需要填写说话人、台词内容和有效的开始秒数'
      return
    }
  }
  if (presenceEdited.value && form.value.characterPresence.some((e) => !e.mode || (e.mode === 'partial' && !e.parts.length))) {
    error.value = '请核对本镜每个角色的可见性；「仅局部入画」至少要勾选一个部位'
    return
  }
  if (!store.assertEpisodeWritable('保存镜头内容')) return
  saving.value = true
  error.value = ''
  try {
    const infoPoints = form.value.infoPointsText.split(/[；;\n]/).map((s) => s.trim()).filter(Boolean)
    const propStates = {}
    for (const [name, key] of Object.entries(form.value.propStates || {})) {
      const k = String(key || '').trim()
      if (k) propStates[name] = k
    }
    const payload = {
      description: form.value.description,
      shot_type: form.value.shotType,
      camera_movement: form.value.cameraMovement,
      cameraAngle: form.value.cameraAngle,
      cameraElevation: form.value.cameraElevation,
      composition: form.value.composition,
      humanVoice: form.value.humanVoice,
      sound_effects: form.value.soundEffects,
      purpose: form.value.purpose.trim(),
      goal: form.value.goal.trim(),
      emotion_tone: form.value.emotionTone.trim(),
      transitionIn: form.value.transitionIn || '',
      ...(JSON.stringify(propStates) !== initialPropStates ? { propStates } : {}),
      ...(form.value.shotRole.trim() || !props.shot.shotRole ? { shot_role: form.value.shotRole.trim() } : {}),
      ...(infoPoints.length || !(props.shot.infoPoints || []).length ? { info_points: infoPoints } : {}),
      ...(presenceEdited.value ? {
        characterPresence: form.value.characterPresence.map((e) => ({ ...e, parts: e.mode === 'partial' ? e.parts : [] })),
      } : {}),
    }
    // 只有非时间计划镜提交动作与台词；计划镜这两字段由时间计划统一管理（剥 startTime/endTime 也在时间计划弹窗做）
    if (!hasPlan.value) {
      payload.actionNote = form.value.actionNote
      payload.dialogue = dialogue
    }
    // finalFrame 是唯一末态文本源：只传 finalFrame，由后端派生 world_state_out（不同时传 worldStateOut 避免被盖回）
    if (!structuredFinal.value) payload.finalFrame = form.value.finalFrame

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
    title="编辑镜头"
    :sub="`镜头 ${indexInSeg} · 原镜号 ${shot.shotNumber} · 当前 ${shot.duration}s · 保存前自动存历史版本`"
    size="lg"
    :close-disabled="saving"
    @close="emit('close')"
  >
    <div ref="bodyAnchorRef" class="form-grid">
      <div class="form-row" style="margin:0" data-field="shotType">
        <label class="form-label">景别</label>
        <select v-model="form.shotType" class="select">
          <option v-for="opt in shotTypeOptions" :key="opt" :value="opt">{{ opt }}</option>
        </select>
      </div>
      <div class="form-row" style="margin:0" data-field="cameraAngle">
        <label class="form-label">机位（9 档）</label>
        <select v-model="form.cameraAngle" class="select">
          <option v-for="opt in STORYBOARD_EDIT_OPTIONS.cameraAngles" :key="opt" :value="opt">{{ opt }}</option>
        </select>
      </div>
      <div class="form-row" style="margin:0">
        <label class="form-label">俯仰</label>
        <select v-model="form.cameraElevation" class="select">
          <option v-for="opt in STORYBOARD_EDIT_OPTIONS.cameraElevations" :key="opt || 'level'" :value="opt">{{ opt || '平视' }}</option>
        </select>
      </div>
    </div>

    <div class="form-row">
      <label class="form-label">运镜（带方向；固定镜头填「固定」）</label>
      <input v-model="form.cameraMovement" class="input" placeholder="如：缓慢右摇 / 跟拍人物走近 / 固定" />
    </div>

    <div class="form-row">
      <label class="form-label">衔接声明（transitionIn，指本镜如何接入上一镜）</label>
      <select v-model="form.transitionIn" class="select">
        <option value="">未声明（不推断承接）</option>
        <option v-for="opt in transitionOptions" :key="opt" :value="opt">{{ opt }}</option>
      </select>
      <div class="pos-hint">「承接」/对位类手法会挂上一镜尾帧锚并按规则走短叠化；「硬切」与吞接缝类手法直接切镜。</div>
    </div>

    <div class="form-row" data-field="description">
      <label class="form-label">画面描述（进镜时刻的持续状态）</label>
      <textarea v-model="form.description" class="textarea" style="min-height:110px" placeholder="画面里谁在哪里、什么姿态、视觉中心是什么"></textarea>
    </div>

    <div class="form-row" data-field="actionNote">
      <label class="form-label">动作过程{{ hasPlan ? '（由时间计划管理，已锁定）' : '' }}</label>
      <textarea v-model="form.actionNote" class="textarea" :disabled="hasPlan" style="min-height:88px" :placeholder="hasPlan ? '' : '写清动作的准备、执行、结果与反应过程'"></textarea>
      <div v-if="hasPlan" class="pos-hint">
        <span>本镜启用了时间计划，动作与台词请到「时间计划」里修改并核对。</span>
        <button type="button" class="mini-btn" @click="goTimingJump">去时间计划修改 →</button>
      </div>
    </div>

    <div class="form-row" data-field="dialogue">
      <label class="form-label">台词{{ hasPlan ? '（由时间计划管理，已锁定）' : '（可增删多句）' }}</label>
      <div v-if="!form.dialogue.length" style="padding:10px;border:1px dashed var(--line-strong);border-radius:8px;color:var(--text-3);font-size:12px;margin-bottom:8px">
        本镜暂无台词{{ hasPlan ? '' : '，可点击下方「+ 添加一句」' }}
      </div>
      <div v-for="(d, i) in form.dialogue" :key="d" class="dlg-row-card" :style="hasPlan ? 'opacity:0.65' : ''">
        <div class="dlg-row-grid">
          <input v-model="d.character" class="input" :disabled="hasPlan" placeholder="说话人" />
          <input v-model="d.tone" class="input" :disabled="hasPlan" placeholder="语气" />
          <input v-model="d.text" class="input" :disabled="hasPlan" placeholder="台词内容" />
          <input v-model.number="d.startTime" class="input" type="number" step="0.1" :disabled="hasPlan" :title="`全片绝对秒（本镜从 ${Number(shot.startTime ?? shot.start_time ?? 0).toFixed(3)}s 开始，改这里请填全片第几秒）`" placeholder="全片秒" />
          <button type="button" class="mini-btn" style="height:28px;padding:0" :disabled="hasPlan" title="删除这句台词" @click="removeDialogue(d)">×</button>
        </div>
        <div class="dlg-row-sub">
          <span style="color:var(--text-3);font-size:11px">第 {{ i + 1 }} 句</span>
          <label style="display:flex;align-items:center;gap:4px"><input v-model="d.offscreen" type="checkbox" :disabled="hasPlan" class="accent-accent" />画外发声</label>
          <label style="display:flex;align-items:center;gap:4px"><input v-model="d.voiceover" type="checkbox" :disabled="hasPlan" class="accent-accent" />旁白 / 内心独白</label>
          <label style="display:flex;align-items:center;gap:4px">句内停顿 <input v-model.number="d.pauseSeconds" type="number" min="0" step="0.1" :disabled="hasPlan" class="input" style="width:56px;height:24px;padding:2px 6px" /> 秒</label>
        </div>
      </div>
      <button v-if="!hasPlan" type="button" class="mini-btn" @click="addDialogue">+ 添加一句台词</button>
    </div>

    <div class="form-grid" style="grid-template-columns:1fr 1fr">
      <div class="form-row" style="margin:0">
        <label class="form-label">构图要点（composition）</label>
        <textarea v-model="form.composition" class="textarea" style="min-height:76px" placeholder="画面构图与主体位置关系"></textarea>
      </div>
      <div class="form-row" style="margin:0" data-field="finalFrame">
        <label class="form-label">{{ structuredFinal ? '末帧画面（由结构化结束状态生成，只读）' : '尾帧画面（final_frame，下一镜接着它拍）' }}</label>
        <textarea v-model="form.finalFrame" class="textarea" style="min-height:76px" :readonly="structuredFinal"></textarea>
        <div v-if="structuredFinal" class="pos-hint">
          <span>本镜已登记结构化结束状态，末帧文字由结构生成。</span>
          <button type="button" class="mini-btn" @click="goStateJump">打开完整状态核对 →</button>
        </div>
      </div>
    </div>

    <div class="form-grid" style="grid-template-columns:1fr 1fr;margin-top:12px">
      <div class="form-row" style="margin:0">
        <label class="form-label">音效（本镜新出现的声音）</label>
        <textarea v-model="form.soundEffects" class="textarea" style="min-height:64px" placeholder="如脚步声、门响；环境底噪请在「声音与站位」填写"></textarea>
      </div>
      <div class="form-row" style="margin:0">
        <label class="form-label">非台词人声（喘息、哭笑声等）</label>
        <textarea v-model="form.humanVoice" class="textarea" style="min-height:64px" placeholder="说明谁发声、何时发生；没有则留空"></textarea>
      </div>
    </div>

    <details v-if="propStateRows.length" class="sb-fold" style="margin-top:12px">
      <summary>道具状态（propStates，可选）</summary>
      <p class="muted" style="font-size:11.5px;margin:0 0 8px">只给本镜发生状态变化的道具选当前状态（合回默认态也要显式选）；不选=不写状态句，平台自动保持此前状态。</p>
      <div v-for="row in propStateRows" :key="row.name" class="presence-row">
        <span style="width:110px;font-weight:500">{{ row.name }}</span>
        <select v-model="form.propStates[row.name]" class="select" style="width:220px">
          <option value="">不指定（不写状态句）</option>
          <option v-for="st in row.states" :key="st.key" :value="st.key">{{ st.label }} · {{ st.key }}</option>
        </select>
      </div>
    </details>

    <details class="sb-fold" style="margin-top:12px">
      <summary>角色入画方式与「谁入画」核对（一般不用点开）</summary>
      <p class="muted" style="font-size:11.5px;margin:0 0 8px">「画外发声」只表示说话那刻不在画内；这里记录整镜可见性。不改就不会提交这部分。</p>
      <div v-for="entry in form.characterPresence" :key="entry.name" class="presence-row">
        <span style="width:80px;font-weight:500">{{ entry.name }}</span>
        <select v-model="entry.mode" class="select" style="width:130px" @change="presenceEdited = true">
          <option value="">待核对</option>
          <option value="full">有画内片段</option>
          <option value="partial">仅局部入画</option>
          <option value="offscreen">整镜画外</option>
        </select>
        <template v-if="entry.mode === 'partial'">
          <label v-for="(label, part) in presencePartOptions(entry)" :key="part" style="display:inline-flex;align-items:center;gap:3px;font-size:11.5px">
            <input v-model="entry.parts" type="checkbox" :value="part" class="accent-accent" @change="presenceEdited = true" />{{ label }}
          </label>
          <span class="muted" style="font-size:11px">局部属于同一角色实例</span>
        </template>
      </div>
    </details>

    <details class="sb-fold">
      <summary>叙事任务（任务 / 目标 / 情绪 / 角色定位 / 信息点，可选）</summary>
      <div class="form-grid">
        <div class="form-row" style="margin:0">
          <label class="form-label">本镜任务（purpose）</label>
          <input v-model="form.purpose" class="input" />
        </div>
        <div class="form-row" style="margin:0">
          <label class="form-label">叙事目标（goal）</label>
          <input v-model="form.goal" class="input" />
        </div>
        <div class="form-row" style="margin:0">
          <label class="form-label">情绪基调（emotion_tone）</label>
          <input v-model="form.emotionTone" class="input" />
        </div>
        <div class="form-row" style="margin:0">
          <label class="form-label">镜头角色定位（shot_role）</label>
          <input v-model="form.shotRole" class="input" placeholder="留空将保留原值" />
        </div>
      </div>
      <div class="form-row" style="margin-bottom:2px">
        <label class="form-label">信息点（用分号「；」分隔）</label>
        <input v-model="form.infoPointsText" class="input" placeholder="留空将保留原值" />
      </div>
      <p class="muted" style="font-size:11px;margin:4px 0 0">注：镜头角色定位与信息点在后端为「留空保留旧值」语义，想清空请先改非空内容或联系管理页处理。</p>
    </details>

    <div class="pos-hint" style="color:var(--text-3)">
      保存即写入数据库：修改画面、动作、末帧或台词会取消本段在途出片任务；若本段已有成片，会保留旧片并标记「成片过时」，同时可能撤销分镜确认态。
    </div>
    <div v-if="error" class="issue-card error" style="margin-top:8px">{{ error }}</div>

    <template #foot>
      <button type="button" class="btn btn-line" :disabled="saving" @click="emit('close')">取消</button>
      <button type="button" class="btn btn-primary" :disabled="saving || locked" @click="save">{{ saving ? '保存中…' : '保存修改' }}</button>
    </template>
  </StoryboardModal>
</template>
