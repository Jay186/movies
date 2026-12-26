<script setup>
import { ref, computed, onMounted } from 'vue'
import { useProjectStore } from '../../stores/project'
import { api } from '../../services/api'
import { confirmDialog } from '../../services/dialog'
import { formatUtc8 } from '../../utils/storyboardWorkbench'
import StoryboardModal from './StoryboardModal.vue'

const props = defineProps({
  shot: { type: Object, required: true },
  episodeId: { type: [Number, String], required: true },
  indexInSeg: { type: Number, default: 1 },
})
const emit = defineEmits(['close', 'saved'])
const store = useProjectStore()

const loading = ref(true)
const error = ref('')
const data = ref(null)
const selectedVersionId = ref(null)
const restoringId = ref(null)

const VERSION_REASON_LABELS = {
  storyboard_reset: '整场重置前', save_overwrite: '整场重存前', save_prune: '整场重存裁剪前',
  scene_prune: '场次删除前', manual_edit: '人工编辑前', regenerate: 'AI 重写前', version_restore: '版本回退前',
}
const reasonLabel = (r) => VERSION_REASON_LABELS[r] || r || '快照'

const versions = computed(() => data.value?.versions || [])
const selected = computed(() => versions.value.find((v) => v.id === selectedVersionId.value) || null)
const isLocked = computed(() => !!props.shot.locked)

const snapDiff = computed(() => {
  const snap = selected.value?.snapshot
  if (!snap) return []
  const rows = []
  if (Number.isFinite(Number(snap.duration)) && Number(snap.duration) !== Number(props.shot.duration)) {
    rows.push({ label: '时长', text: `当前 ${props.shot.duration}s → 回退后 ${snap.duration}s` })
  }
  if ((snap.description || '') !== (props.shot.description || '')) rows.push({ label: '画面描述', text: '有差异，见下方快照全文' })
  if ((snap.action_note || '') !== (props.shot.actionNote || '')) rows.push({ label: '动作过程', text: '有差异，见下方快照全文' })
  if ((snap.final_frame || '') !== (props.shot.finalFrame || '')) rows.push({ label: '尾帧画面', text: '有差异，见下方快照全文' })
  const dlgTxt = (raw) => {
    try {
      const arr = typeof raw === 'string' ? JSON.parse(raw || '[]') : raw
      return Array.isArray(arr) ? arr.map((d) => `${d?.character || ''}：${d?.text || ''}`).join('\n') : ''
    } catch { return '' }
  }
  if (dlgTxt(snap.dialogue) !== (Array.isArray(props.shot.dialogue)
    ? props.shot.dialogue.map((d) => `${d?.character || ''}：${d?.text || ''}`).join('\n')
    : dlgTxt(props.shot.dialogue))) rows.push({ label: '台词', text: '有差异，见下方快照全文' })
  return rows
})

const snapDialogueText = computed(() => {
  const raw = selected.value?.snapshot?.dialogue
  if (!raw) return ''
  try {
    const arr = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (Array.isArray(arr)) return arr.map((d) => `${d?.character || ''}（${d?.tone || ''}）：${d?.text || ''}`).join('\n')
  } catch { /* fallback */ }
  return String(raw)
})

async function load() {
  loading.value = true
  error.value = ''
  try {
    data.value = await api.getShotVersions(props.episodeId, props.shot.id)
    const first = data.value?.versions?.[0]
    selectedVersionId.value = first ? first.id : null
  } catch (e) {
    error.value = e.message || '加载版本失败'
  } finally {
    loading.value = false
  }
}
onMounted(load)

async function restore() {
  const v = selected.value
  if (!v || restoringId.value || isLocked.value) return
  const ok = await confirmDialog({
    title: `回退到历史版本 v${v.version}？`,
    description: '当前内容会先自动存入历史版本，之后仍可再回退回来。回退会修改本镜稿子和时长，并可能使本段旧成片标为「成片过时」。',
    confirmText: '确认回退',
    cancelText: '取消',
    tone: 'warn',
  })
  if (!ok) return
  restoringId.value = v.id
  error.value = ''
  try {
    await api.restoreShotVersion(props.episodeId, props.shot.id, v.id)
    await store.refreshStoryboardShots()
    emit('saved')
    emit('close')
  } catch (e) {
    error.value = e.message || '回退失败'
  } finally {
    restoringId.value = null
  }
}
</script>

<template>
  <StoryboardModal
    title="历史版本"
    :sub="`镜头 ${indexInSeg} · 原镜号 ${shot.shotNumber} · 当前 v${data?.current?.version || shot.version || 1} · 共 ${versions.length} 份存档`"
    size="lg"
    :close-disabled="!!restoringId"
    @close="emit('close')"
  >
    <p class="muted" style="font-size:11.5px;line-height:1.65;margin-bottom:10px">
      每次编辑、AI 重写、改时间计划或回退前，系统都会自动把「改动前的旧稿」存到这里（真实数据库 shot_versions）。回退前也会先存一份当前稿。
    </p>
    <div style="display:flex;min-height:300px;gap:14px">
      <div style="width:235px;flex-shrink:0;border-right:1px solid var(--line);padding-right:10px;max-height:52vh;overflow-y:auto">
        <div class="ver-row" style="border-color:var(--accent-line);background:var(--accent-soft)">
          <div class="ver-main">
            <div class="ver-top"><b>当前版本 v{{ data?.current?.version || shot.version || 1 }}</b><span class="pill pill-ok" style="height:18px;font-size:10px">当前</span></div>
            <div class="ver-diff">{{ shot.duration }}s</div>
          </div>
        </div>
        <div v-if="loading" style="padding:16px 4px;color:var(--text-3);font-size:12px">加载版本中…</div>
        <div v-else-if="!versions.length" style="padding:16px 4px;color:var(--text-3);font-size:12px">暂无历史版本</div>
        <button
          v-for="v in versions"
          :key="v.id"
          type="button"
          class="ver-row"
          style="width:100%;text-align:left;cursor:pointer"
          :style="selectedVersionId === v.id ? 'border-color:var(--accent-line);background:var(--accent-soft)' : ''"
          :disabled="!!restoringId"
          @click="selectedVersionId = v.id"
        >
          <div class="ver-main">
            <div class="ver-top"><b>v{{ v.version }}</b><span class="ver-reason">{{ v.editedBy === 'ai' ? 'AI' : v.editedBy === 'manual' ? '人工' : (v.editedBy || '') }}</span></div>
            <div class="ver-diff">{{ reasonLabel(v.reason) }}<br />{{ formatUtc8(v.createdAt, { withYear: true }) }}</div>
          </div>
        </button>
      </div>

      <div style="flex:1;min-width:0;max-height:52vh;overflow-y:auto">
        <div v-if="error" class="issue-card error">{{ error }}</div>
        <template v-if="selected">
          <div v-if="snapDiff.length" class="issue-card" style="border-color:rgba(232,163,61,0.3);background:rgba(232,163,61,0.06)">
            <div style="font-weight:600;color:var(--warn);margin-bottom:5px">选中版本与当前稿的差异</div>
            <div v-for="r in snapDiff" :key="r.label" style="display:flex;gap:10px;padding:2px 0">
              <span style="width:64px;color:var(--text-3);flex-shrink:0">{{ r.label }}</span>
              <span>{{ r.text }}</span>
            </div>
          </div>
          <div v-else class="pos-ok">与当前稿子一致（无差异）</div>
          <div class="form-row">
            <label class="form-label">画面描述（该版本全文）</label>
            <div class="pos-readonly-box">{{ selected.snapshot?.description || '（空）' }}</div>
          </div>
          <div v-if="selected.snapshot?.action_note" class="form-row">
            <label class="form-label">动作过程（该版本）</label>
            <div class="pos-readonly-box">{{ selected.snapshot.action_note }}</div>
          </div>
          <div v-if="selected.snapshot?.final_frame" class="form-row">
            <label class="form-label">结尾画面（该版本）</label>
            <div class="pos-readonly-box">{{ selected.snapshot.final_frame }}</div>
          </div>
          <div v-if="snapDialogueText" class="form-row">
            <label class="form-label">台词（该版本）</label>
            <div class="pos-readonly-box">{{ snapDialogueText }}</div>
          </div>
        </template>
        <div v-else-if="!loading && !error" style="color:var(--text-3);font-size:12px;padding:20px">选择左侧某个历史版本查看详情与差异</div>
      </div>
    </div>

    <template #foot>
      <span class="muted" style="margin-right:auto;font-size:11.5px">回退前会自动把当前稿另存一份，可反悔</span>
      <button type="button" class="btn btn-line" :disabled="!!restoringId" @click="emit('close')">关闭</button>
      <button type="button" class="btn btn-primary" :disabled="!selected || !!restoringId || isLocked" :title="isLocked ? '锁定镜不可回退版本，请先解锁' : ''" @click="restore">
        {{ restoringId ? '回退中…' : `回退到 v${selected?.version ?? ''}` }}
      </button>
    </template>
  </StoryboardModal>
</template>
