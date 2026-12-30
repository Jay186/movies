<script setup>
import { computed, reactive, onBeforeUnmount } from 'vue'
import { useProjectStore } from '../../stores/project'
import { api } from '../../services/api'
import { toastInfo, toastWarn } from '../../services/dialog'
import { STORYBOARD_EDIT_OPTIONS } from '../../constants/app'
import { parseDialogueRows } from '../../utils/storyboardWorkbench'
import StoryboardModal from './StoryboardModal.vue'

const props = defineProps({
  episodeId: { type: [Number, String], required: true },
  qc: { type: Object, required: true },
  scope: { type: String, default: 'guided' }, // guided = 全片向导；shot = 单镜小卡
  initialShotId: { type: [Number, String], default: null },
  initialIssueCode: { type: String, default: '' },
})
const emit = defineEmits(['close', 'open-nav', 'go-video'])
const store = useProjectStore()
const qc = reactive(props.qc)

function round3(v) { return Math.round((Number(v) || 0) * 1000) / 1000 }

// ── 镜头顺序与索引（向导按镜头先后走，不按校验器输出顺序） ──
const shotOrderMap = computed(() => {
  const m = new Map()
  let i = 0
  for (const sc of store.storyboardScenes || []) {
    for (const sh of sc.shots || []) m.set(Number(sh.id), i++)
  }
  return m
})
function findShot(id) {
  if (id == null) return null
  for (const sc of store.storyboardScenes || []) {
    for (const sh of sc.shots || []) if (Number(sh.id) === Number(id)) return sh
  }
  return null
}

const allEntries = computed(() => {
  const list = (qc.contractScan.userErrors || [])
    .map((it) => ({
      shotId: it.shotId != null ? Number(it.shotId) : null,
      code: it.code,
      guide: it.guide || {
        key: `${it.shotId}:${it.code}`, code: it.code, shortTag: '这一处需要调整', title: it.message, explain: it.message,
        options: [{ kind: 'navigate', key: `nav_${it.code}`, label: '去编辑里处理', navTarget: 'edit', navLabel: '打开编辑', desc: it.message }],
      },
    }))
  return list.sort((a, b) => (shotOrderMap.value.get(a.shotId) ?? 99999) - (shotOrderMap.value.get(b.shotId) ?? 99999))
})
const scopedAll = computed(() => (
  props.scope === 'shot' && props.initialShotId != null
    ? allEntries.value.filter((e) => Number(e.shotId) === Number(props.initialShotId))
    : allEntries.value
))

// 以 shotId + code 稳定标识当前题（不受重扫后数组下标变化影响）
const w = reactive({
  phase: 'choose', // choose | done | notyet | allDone
  totalInitial: Math.max(1, scopedAll.value.length),
  doneCount: 0,
  currentShotId: null,
  currentCode: '',
  activeGuide: null,
  selectedOptIdx: 0,
  manualExtra: 0.6,
  fieldDraft: { text: '', dur: '', selectVal: '', dlgRows: [] },
  regenDraft: '',
  busy: false,
  error: '',
  skipped: [], // 存 `${shotId}:${code}`，重扫后仍有效
  doneSummaries: [],
  doneRows: [],
  undoStack: [], // [{ token, shotId, code, guide }]
})
let autoTimer = null
function clearAutoTimer() { if (autoTimer) { clearTimeout(autoTimer); autoTimer = null } }
onBeforeUnmount(clearAutoTimer)

function skipKeyOf(e) { return `${e.shotId}:${e.code}` }
function isSkipped(e) { return w.skipped.includes(skipKeyOf(e)) }
const remainingInScope = computed(() => scopedAll.value.filter((e) => !isSkipped(e)))
const currentEntry = computed(() => scopedAll.value.find((e) => e.shotId === w.currentShotId && e.code === w.currentCode) || null)
const displayGuide = computed(() => (w.phase === 'choose' ? (currentEntry.value?.guide || w.activeGuide) : w.activeGuide) || { options: [] })
const baseShot = computed(() => findShot(currentEntry.value?.shotId ?? w.currentShotId ?? props.initialShotId))
const currentOpt = computed(() => (displayGuide.value.options || [])[w.selectedOptIdx] || (displayGuide.value.options || [])[0] || null)
const targetShot = computed(() => {
  const opt = currentOpt.value
  if (opt?.kind === 'inlineField' && opt.targetShotId != null) return findShot(opt.targetShotId) || baseShot.value
  return baseShot.value
})
const isCrossShotTarget = computed(() => {
  const opt = currentOpt.value
  const baseId = currentEntry.value?.shotId ?? w.currentShotId
  return opt?.kind === 'inlineField' && opt.targetShotId != null && Number(opt.targetShotId) !== Number(baseId)
})
const targetIsLocked = computed(() => Number(targetShot.value?.locked ?? baseShot.value?.locked ?? 0) === 1)
const isMutatingOpt = computed(() => ['quickAuto', 'extendDuration', 'inlineField', 'regen'].includes(currentOpt.value?.kind))
const progressDots = computed(() => {
  const n = w.totalInitial
  const cur = Math.min(w.doneCount + 1, n)
  return Array.from({ length: n }, (_, i) => (i < w.doneCount ? 'done' : (i === cur - 1 ? 'cur' : '')))
})
const remainingCountLabel = computed(() => Math.max(0, remainingInScope.value.length))
const skippedCount = computed(() => scopedAll.value.filter(isSkipped).length)

function defaultOptIndex(guide) {
  const opts = guide?.options || []
  const i = opts.findIndex((o) => o.rec)
  return i >= 0 ? i : 0
}
function toDialogueDraft(shot) {
  const baseStart = Number(shot?.startTime ?? shot?.start_time ?? 0) || 0
  return parseDialogueRows(shot?.dialogue).map((d) => ({
    character: d.character, tone: d.tone, text: d.text,
    relStart: Number.isFinite(d.startTime) ? Math.max(0, round3(d.startTime - baseStart)) : 0,
    pauseSeconds: d.pauseSeconds || 0, offscreen: d.offscreen, voiceover: d.voiceover,
  }))
}
function initDraftFor(opt) {
  w.error = ''
  if (!opt) return
  if (opt.kind === 'extendDuration') {
    w.manualExtra = Number(opt.defaultExtra) || 0.6
  } else if (opt.kind === 'inlineField') {
    const ts = targetShot.value || baseShot.value
    const f = opt.field
    if (f === 'description') w.fieldDraft.text = opt.prefillText != null ? String(opt.prefillText) : (String(ts?.description || '') || String(opt.fallbackText || ''))
    else if (f === 'actionNote') w.fieldDraft.text = opt.prefillText != null ? String(opt.prefillText) : (String(ts?.actionNote || '') || String(opt.fallbackText || ''))
    else if (f === 'finalFrame') w.fieldDraft.text = opt.prefillText != null ? String(opt.prefillText) : (String(ts?.finalFrame || '') || String(opt.fallbackText || ''))
    else if (f === 'worldStateIn') w.fieldDraft.text = opt.prefillText != null ? String(opt.prefillText) : (String(ts?.worldStateIn || '') || String(opt.fallbackText || ''))
    else if (f === 'worldStateOut') w.fieldDraft.text = opt.prefillText != null ? String(opt.prefillText) : (String(ts?.worldStateOut || '') || String(opt.fallbackText || ''))
    else if (f === 'characters') {
      const arr = Array.isArray(ts?.characters) ? ts.characters : (() => { try { return JSON.parse(ts?.characters || '[]') } catch { return [] } })()
      w.fieldDraft.text = arr.join('、')
    } else if (f === 'duration') w.fieldDraft.dur = String(ts?.duration ?? '')
    else if (f === 'cameraAngle') w.fieldDraft.selectVal = ts?.cameraAngle || '正面'
    else if (f === 'shotType') w.fieldDraft.selectVal = ts?.shotType || '中景'
    else if (f === 'transitionIn') w.fieldDraft.selectVal = String(opt.fixedValue || ts?.transitionIn || '')
    else if (f === 'dialogue') w.fieldDraft.dlgRows = toDialogueDraft(ts)
  } else if (opt.kind === 'regen') {
    w.regenDraft = String(opt.instruction || '')
  }
}

function enterEntry(entry) {
  clearAutoTimer()
  if (!entry) { w.phase = 'allDone'; return }
  w.currentShotId = entry.shotId
  w.currentCode = entry.code
  w.activeGuide = entry.guide
  w.selectedOptIdx = defaultOptIndex(entry.guide)
  w.phase = 'choose'
  initDraftFor(currentOpt.value)
}

// 初始化第一题（若指定了 initialIssueCode 优先打开对应那条）
const firstEntry = (props.initialIssueCode ? scopedAll.value.find((e) => e.code === props.initialIssueCode) : null) || scopedAll.value[0] || null
enterEntry(firstEntry)

function selectOpt(idx) {
  if (w.busy) return
  w.selectedOptIdx = idx
  initDraftFor(currentOpt.value)
}
function backToChoose() {
  if (w.busy) return
  // 重新读最新字段值初始化草稿
  w.phase = 'choose'
  initDraftFor(currentOpt.value)
}
function issueStillExists(shotId, code) {
  return allEntries.value.some((e) => Number(e.shotId) === Number(shotId) && e.code === code)
}
async function afterWriteRefresh() {
  await store.refreshStoryboardShots()
  await qc.runContractScanNow()
}

const primaryButtonLabel = computed(() => {
  const opt = currentOpt.value
  if (!opt) return '确定'
  if (opt.kind === 'quickAuto') return '帮我接好（马上好）'
  if (opt.kind === 'extendDuration') return `就用「多留 ${Number(w.manualExtra || 0).toFixed(1)} 秒」改好`
  if (opt.kind === 'inlineField') return '保存修改（自动复查）'
  if (opt.kind === 'regen') return '让 AI 按这个改这处'
  if (opt.kind === 'navigate') return opt.navLabel || '去对应位置改 →'
  return '帮我改好'
})

async function applyCurrent() {
  if (w.busy || !currentOpt.value) return
  const opt = currentOpt.value
  w.error = ''

  if (opt.kind === 'navigate') {
    emit('open-nav', { navTarget: opt.navTarget, shotId: baseShot.value?.id || null, guide: displayGuide.value })
    return
  }
  if (isMutatingOpt.value && targetIsLocked.value) {
    w.error = '这一镜已锁定，不能直接修改。请先关闭本窗口，在该镜头「更多 → 解锁本镜」解锁后再调整。'
    return
  }
  const originShotId = Number(currentEntry.value?.shotId ?? w.currentShotId)
  const code = currentEntry.value?.code ?? w.currentCode
  const guide = displayGuide.value
  w.busy = true

  try {
    if (opt.kind === 'quickAuto') {
      const res = await api.runAssistAutoFix(props.episodeId, opt.autoKey)
      if (!res?.ok) {
        w.error = res?.error || '这次自动处理没有生效，可以换个方式手动改。'
        await qc.runContractScanNow()
        return
      }
      await afterWriteRefresh()
      if (!res.changed) {
        if (!issueStillExists(originShotId, code)) {
          finishOutcome(true, guide, [{ k: '最新复查结果', v: '该提醒已不存在，复查通过 ✓' }], true)
        } else {
          w.error = '系统检查后没有可直接替换的机械项（例如涉及锁定镜头或需人工判断的措辞），请改用其他选项调整。'
        }
        return
      }
      if (res.token) w.undoStack.push({ token: res.token, shotId: originShotId, code, guide })
      finishOutcome(true, guide, [
        { k: '系统已直接处理好', v: `${guide.shortTag}（已自动复查）` },
        { k: '是否动用 AI', v: '没有，纯本地规则整理，零模型费用' },
      ], true)
      return
    }

    if (opt.kind === 'extendDuration') {
      const ts = targetShot.value
      if (!ts) throw new Error('找不到要修改的镜头')
      const extra = Number(w.manualExtra)
      if (!Number.isFinite(extra) || extra <= 0) { w.error = '延长时间需要大于 0 秒'; return }
      const oldDur = Number(ts.duration)
      const newDur = round3(oldDur + extra)
      const snap = await api.createAssistSnapshot(props.episodeId)
      await api.updateShot(props.episodeId, ts.id, { duration: newDur })
      await afterWriteRefresh()
      const okNow = !issueStillExists(originShotId, code)
      if (snap?.token) w.undoStack.push({ token: snap.token, shotId: originShotId, code, guide })
      finishOutcome(okNow, guide, [
        { k: '这一镜时长', v: `${oldDur}s → ${newDur}s` },
        { k: '台词与顺延', v: '台词文字未改，后面镜头时间已自动顺延' },
        { k: '最新复查结果', v: okNow ? '这条提醒已通过 ✓' : '这条提醒仍在（多留的时间可能还不够）' },
      ])
      return
    }

    if (opt.kind === 'inlineField') {
      const ts = targetShot.value
      if (!ts) throw new Error('找不到要修改的镜头')
      const payload = {}
      const f = opt.field
      if (f === 'description') {
        if (!w.fieldDraft.text.trim()) { w.error = '画面描述不能为空'; return }
        payload.description = w.fieldDraft.text.trim()
      } else if (f === 'actionNote') {
        payload.actionNote = w.fieldDraft.text.trim()
      } else if (f === 'finalFrame') {
        if (!w.fieldDraft.text.trim()) { w.error = '结尾画面不能为空，请写一句结束时谁在哪、什么姿态'; return }
        payload.finalFrame = w.fieldDraft.text.trim()
      } else if (f === 'worldStateIn') {
        if (!w.fieldDraft.text.trim()) { w.error = '开头画面不能为空'; return }
        payload.worldStateIn = w.fieldDraft.text.trim()
      } else if (f === 'worldStateOut') {
        if (!w.fieldDraft.text.trim()) { w.error = '结尾状态不能为空'; return }
        payload.worldStateOut = w.fieldDraft.text.trim()
      } else if (f === 'characters') {
        payload.characters = w.fieldDraft.text.split(/[,，、]/).map((s) => s.trim()).filter(Boolean)
      } else if (f === 'duration') {
        const v = Number(w.fieldDraft.dur)
        if (!Number.isFinite(v) || v <= 0) { w.error = '时长需要是大于 0 的数字'; return }
        payload.duration = v
      } else if (f === 'cameraAngle') {
        payload.cameraAngle = w.fieldDraft.selectVal
      } else if (f === 'shotType') {
        payload.shot_type = w.fieldDraft.selectVal
      } else if (f === 'transitionIn') {
        payload.transitionIn = w.fieldDraft.selectVal
      } else if (f === 'dialogue') {
        const rows = (w.fieldDraft.dlgRows || []).filter((r) => String(r.text || '').trim() || String(r.character || '').trim())
        const dur = Number(ts.duration) || 0
        for (const r of rows) {
          const rs = Number(r.relStart)
          if (!Number.isFinite(rs) || rs < 0 || (dur > 0 && rs >= dur + 0.5)) { w.error = '台词开口秒数要在这一镜时长范围内（0 到本镜秒数之间）'; return }
        }
        const baseStart = Number(ts.startTime ?? ts.start_time ?? 0) || 0
        payload.dialogue = rows.map((r) => ({
          character: String(r.character || '').trim(), tone: String(r.tone || '').trim(), text: String(r.text || '').trim(),
          startTime: round3(baseStart + Number(r.relStart || 0)),
          pauseSeconds: Math.max(0, Number(r.pauseSeconds) || 0),
          offscreen: !!r.offscreen, voiceover: !!r.voiceover,
        }))
      }
      const snap = await api.createAssistSnapshot(props.episodeId)
      await api.updateShot(props.episodeId, ts.id, payload)
      await afterWriteRefresh()
      const okNow = !issueStillExists(originShotId, code)
      if (snap?.token) w.undoStack.push({ token: snap.token, shotId: originShotId, code, guide })
      finishOutcome(okNow, guide, [
        { k: opt.fieldLabel || '修改内容', v: f === 'duration' ? `改为 ${findShot(ts.id)?.duration ?? payload.duration}s` : (f === 'dialogue' ? `已保存 ${payload.dialogue.length} 句台词` : '已按你的修改更新') },
        { k: '最新复查结果', v: okNow ? '这条提醒已通过，自动消失了 ✓' : '已保存，但系统复查后这条提醒还在' },
      ])
      return
    }

    if (opt.kind === 'regen') {
      const ts = targetShot.value
      if (!ts) throw new Error('找不到要重写的镜头')
      const instruction = String(w.regenDraft || '').trim()
      const snap = await api.createAssistSnapshot(props.episodeId)
      const r = await store.regenerateShot(ts.id, instruction)
      if (!r?.success) { w.error = r?.error || 'AI 重写失败，原稿未改动'; return }
      await afterWriteRefresh()
      const okNow = !issueStillExists(originShotId, code)
      if (snap?.token) w.undoStack.push({ token: snap.token, shotId: originShotId, code, guide })
      finishOutcome(okNow, guide, [
        { k: '改动方式', v: 'AI 按你的要求重写了本镜（旧稿已存历史版本）' },
        { k: '最新复查结果', v: okNow ? '这条提醒已通过 ✓' : '重写已保存，这条提醒经复查仍在' },
      ])
    }
  } catch (e) {
    w.error = e?.message || '保存失败，请稍后重试（未成功的修改不会生效）'
  } finally {
    w.busy = false
  }
}

function finishOutcome(ok, guide, rows, autoAdvance = false) {
  clearAutoTimer()
  w.activeGuide = guide
  w.doneRows = rows
  if (ok) {
    w.doneCount = Math.min(w.totalInitial, w.doneCount + 1)
    if (!w.doneSummaries.some((s) => s === guide.shortTag)) w.doneSummaries.push(`${guide.shortTag} · 已调好`)
    w.phase = 'done'
    if (autoAdvance && props.scope === 'guided') {
      autoTimer = setTimeout(() => {
        autoTimer = null
        if (w.phase === 'done' && !w.busy) goNext()
      }, 1400)
    }
  } else {
    w.phase = 'notyet'
  }
}

function goNext() {
  clearAutoTimer()
  enterEntry(remainingInScope.value[0] || null)
}
function skipCurrent() {
  if (w.busy || !currentEntry.value) return
  clearAutoTimer()
  w.skipped = [...w.skipped, skipKeyOf(currentEntry.value)]
  goNext()
}

async function undoLast() {
  if (w.busy || !w.undoStack.length) return
  const item = w.undoStack[w.undoStack.length - 1]
  w.busy = true
  w.error = ''
  clearAutoTimer()
  try {
    const r = await api.undoAssistSnapshot(props.episodeId, item.token)
    if (r.skippedLockedCount) toastWarn(`已还原 ${r.restoredCount} 镜，另有 ${r.skippedLockedCount} 个锁定镜按规则未改动`)
    w.undoStack.pop()
    await afterWriteRefresh()
    const sIdx = w.doneSummaries.findIndex((s) => s.startsWith(item.guide.shortTag))
    if (sIdx >= 0) w.doneSummaries.splice(sIdx, 1)
    w.doneCount = Math.max(0, w.doneCount - 1)
    const back = allEntries.value.find((e) => Number(e.shotId) === Number(item.shotId) && e.code === item.code)
      || remainingInScope.value[0] || scopedAll.value[0]
    if (back) enterEntry(back)
    else w.phase = 'allDone'
    toastInfo('已还原到这次修改前的样子')
  } catch (e) {
    w.error = e?.message || '撤销失败'
  } finally {
    w.busy = false
  }
}

function stepExtra(d) {
  const opt = currentOpt.value
  const min = Number(opt?.minExtra ?? 0.3)
  const max = Number(opt?.maxExtra ?? 2)
  w.manualExtra = Math.min(max, Math.max(min, Math.round((Number(w.manualExtra || 0) + d) * 10) / 10))
}
function addDialogueRow() {
  w.fieldDraft.dlgRows.push({ character: '', tone: '', text: '', relStart: 0, pauseSeconds: 0, offscreen: false, voiceover: false })
}
function removeDialogueRow(i) { w.fieldDraft.dlgRows.splice(i, 1) }
function insertTokenToDraft(tok) {
  if (!tok || w.busy) return
  const cur = String(w.fieldDraft.text || '').trim()
  if (cur.includes(tok)) return
  w.fieldDraft.text = cur ? `${cur} ${tok}` : `${tok}在画面中`
}
</script>

<template>
  <StoryboardModal
    :title="scope === 'guided' ? '开拍前小调整' : '调整这一处'"
    custom-class="issue-assist-modal"
    :close-disabled="w.busy"
    :close-on-mask="!w.busy"
    @close="emit('close')"
  >
    <template #default>
      <div v-if="scope === 'guided' && w.phase !== 'allDone'" class="ia-progress-bar">
        <div class="ia-dots"><span v-for="(cls, i) in progressDots" :key="i" class="ia-dot" :class="cls"></span></div>
        <span class="muted" style="font-size:12px">第 {{ Math.min(w.doneCount + 1, w.totalInitial) }} 处 / 共 {{ w.totalInitial }} 处</span>
        <button type="button" class="ia-link-btn" style="margin-left:auto" title="查看全部检查建议与内容核对" :disabled="w.busy" @click="emit('open-nav', { navTarget: 'qc', shotId: null })">查看全部检查建议 ›</button>
      </div>

      <!-- 1. 选择 / 填写 -->
      <template v-if="w.phase === 'choose' && currentOpt">
        <div class="ia-loc-row">
          <button
            v-if="baseShot"
            type="button"
            class="ia-loc-chip"
            title="关闭窗口并在右侧镜头列表里高亮这一镜"
            :disabled="w.busy"
            @click="emit('open-nav', { navTarget: 'locate', shotId: currentEntry?.shotId || Number(initialShotId) })"
          >定位：镜头 {{ baseShot.shotNumber || '' }} · 时长 {{ baseShot.duration ?? '-' }}s</button>
          <span v-else class="pill">全集整体问题</span>
          <span v-if="isCrossShotTarget" class="pill" style="color:var(--accent);background:var(--accent-soft)">改的是镜头 {{ targetShot?.shotNumber }}（上一镜）</span>
        </div>

        <h2 class="ia-h1">{{ displayGuide.title }}</h2>
        <div v-if="displayGuide.quote" class="ia-quote">{{ displayGuide.quote }}</div>
        <p class="ia-explain">{{ displayGuide.explain }}</p>

        <div class="ia-choose-label">{{ displayGuide.options.length > 1 ? '你想怎么处理？选一个就行：' : '这样调整：' }}</div>

        <div class="ia-opt-list">
          <div
            v-for="(opt, i) in displayGuide.options"
            :key="opt.key || i"
            class="ia-opt-card"
            :class="{ sel: w.selectedOptIdx === i }"
            @click="selectOpt(i)"
          >
            <div class="ia-opt-head">
              <div class="ia-opt-title"><span class="ia-radio"></span><span>{{ opt.label }}</span></div>
              <span v-if="opt.badge" class="ia-badge" :class="{ rec: opt.rec }">{{ opt.badge }}</span>
            </div>
            <div v-if="opt.desc" class="ia-opt-desc">{{ opt.desc }}</div>

            <!-- extendDuration 步进 -->
            <div v-if="w.selectedOptIdx === i && opt.kind === 'extendDuration'" class="ia-sub-panel" @click.stop>
              <div class="ia-step-row">
                <span style="font-size:13px;color:var(--text-1)">结尾多留几秒给表情反应：</span>
                <div class="ia-step-ctrl">
                  <button type="button" class="ia-step-btn" :disabled="w.busy || w.manualExtra <= (opt.minExtra ?? 0.3)" @click="stepExtra(-(opt.step || 0.1))">−</button>
                  <span class="ia-step-val">{{ Number(w.manualExtra).toFixed(1) }} 秒</span>
                  <button type="button" class="ia-step-btn" :disabled="w.busy || w.manualExtra >= (opt.maxExtra ?? 2)" @click="stepExtra(opt.step || 0.1)">+</button>
                </div>
              </div>
              <div class="ia-sub-ok">✓ 保存后本镜变为约 {{ Math.round(((Number(targetShot?.duration) || 0) + Number(w.manualExtra || 0)) * 10) / 10 }}s，后面镜头时间自动顺延</div>
            </div>

            <!-- inlineField 内嵌那一格输入框 -->
            <div v-if="w.selectedOptIdx === i && opt.kind === 'inlineField'" class="ia-sub-panel" @click.stop>
              <div v-if="opt.fieldLabel" class="form-label" style="color:var(--text-1);font-weight:600">{{ opt.fieldLabel }}<span v-if="isCrossShotTarget" class="muted" style="font-weight:400">（镜头 {{ targetShot?.shotNumber }}）</span></div>

              <textarea
                v-if="['description', 'actionNote', 'finalFrame', 'worldStateIn', 'worldStateOut'].includes(opt.field)"
                v-model="w.fieldDraft.text"
                class="textarea"
                style="min-height:108px;font-size:13.5px;line-height:1.7"
                :disabled="w.busy"
                :placeholder="opt.placeholder || '用中文写清画面内容'"
              ></textarea>

              <div v-else-if="opt.field === 'characters'" style="display:flex;flex-direction:column;gap:6px">
                <input v-model="w.fieldDraft.text" class="input" style="width:100%" :disabled="w.busy" placeholder="多个角色用逗号或顿号隔开，如：沈青梧、陆秉" />
                <span class="muted" style="font-size:11px">只写画面里真正入画的角色；整镜在画外、也没台词的人请删掉。</span>
              </div>

              <div v-else-if="opt.field === 'duration'" style="display:flex;align-items:center;gap:10px">
                <input v-model="w.fieldDraft.dur" type="number" min="0.5" step="0.1" class="input" style="width:140px;font-size:16px;font-weight:600" :disabled="w.busy" />
                <span class="muted" style="font-size:12px">秒（保存后后续镜头自动顺延）</span>
              </div>

              <select v-else-if="opt.field === 'cameraAngle'" v-model="w.fieldDraft.selectVal" class="input" :disabled="w.busy">
                <option v-for="v in STORYBOARD_EDIT_OPTIONS.cameraAngles" :key="v" :value="v">{{ v }}</option>
              </select>
              <select v-else-if="opt.field === 'shotType'" v-model="w.fieldDraft.selectVal" class="input" :disabled="w.busy">
                <option v-for="v in STORYBOARD_EDIT_OPTIONS.shotTypes" :key="v" :value="v">{{ v }}</option>
              </select>
              <select v-else-if="opt.field === 'transitionIn'" v-model="w.fieldDraft.selectVal" class="input" :disabled="w.busy">
                <option value="">未声明（不推断承接）</option>
                <option v-for="v in STORYBOARD_EDIT_OPTIONS.transitionIns" :key="v" :value="v">{{ v }}</option>
              </select>

              <div v-else-if="opt.field === 'dialogue'" style="display:flex;flex-direction:column;gap:10px">
                <div class="muted" style="font-size:11.5px">下面的秒数指「<b>这一镜开始后第几秒</b>」（本镜共 {{ targetShot?.duration }}s），不用管全片时间。</div>
                <div v-for="(row, ri) in w.fieldDraft.dlgRows" :key="ri" style="border:1px solid var(--line-box);border-radius:8px;padding:10px;background:var(--bg-input)">
                  <div style="display:grid;grid-template-columns:86px 96px 1fr;gap:6px">
                    <input v-model="row.character" class="input" placeholder="说话人" :disabled="w.busy" />
                    <input v-model="row.tone" class="input" placeholder="语气" :disabled="w.busy" />
                    <input v-model="row.text" class="input" placeholder="台词原文" :disabled="w.busy" />
                  </div>
                  <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:8px;font-size:11.5px;color:var(--text-3)">
                    <span>第 <input v-model.number="row.relStart" type="number" step="0.1" min="0" class="input" style="width:66px;height:24px;padding:0 6px;display:inline-block" :disabled="w.busy" /> 秒开口</span>
                    <span>停顿 <input v-model.number="row.pauseSeconds" type="number" step="0.1" min="0" class="input" style="width:56px;height:24px;padding:0 6px;display:inline-block" :disabled="w.busy" /> 秒</span>
                    <label style="display:flex;align-items:center;gap:3px"><input v-model="row.offscreen" type="checkbox" :disabled="w.busy" />画外</label>
                    <button type="button" class="ia-link-btn" style="margin-left:auto;color:var(--danger)" :disabled="w.busy" @click="removeDialogueRow(ri)">删除这句</button>
                  </div>
                </div>
                <button type="button" class="btn btn-line btn-sm" style="align-self:flex-start" :disabled="w.busy" @click="addDialogueRow">+ 加一句台词</button>
              </div>

              <button
                v-if="opt.insertToken && ['description', 'actionNote', 'finalFrame'].includes(opt.field)"
                type="button"
                class="btn btn-line btn-xs"
                style="margin-top:7px;color:var(--accent);border-color:var(--accent-line)"
                :disabled="w.busy"
                @click.stop="insertTokenToDraft(opt.insertToken)"
              >＋ 一键加入点名「{{ opt.insertToken }}」</button>
              <div v-if="opt.advice" class="ia-advice-line"><b>小提示：</b>{{ opt.advice }}</div>
            </div>

            <!-- regen 预填指令 -->
            <div v-if="w.selectedOptIdx === i && opt.kind === 'regen'" class="ia-sub-panel" @click.stop>
              <div class="form-label" style="color:var(--text-1);font-weight:600">AI 会按这个要求改（可以直接改字）</div>
              <textarea v-model="w.regenDraft" class="textarea" style="min-height:86px;font-size:13px;line-height:1.65" :disabled="w.busy"></textarea>
              <div class="muted" style="font-size:11px;margin-top:6px">调用模型会产生费用（约 30–90 秒）；点保存前会自动存底稿，改完能撤销。</div>
            </div>

            <div v-if="opt.note && opt.kind !== 'regen'" class="ia-note-line">{{ opt.note }}</div>
          </div>
        </div>

        <div v-if="isMutatingOpt && targetIsLocked" class="issue-card error" style="margin-top:10px">
          本镜已锁定（修改类按钮已禁用）。请关闭本窗口，在镜头卡「更多 → 解锁本镜」后再来改；或先选一个查看类入口。
        </div>
        <div v-if="w.error" class="issue-card error" style="margin-top:10px">{{ w.error }}</div>
        <div v-if="w.busy" class="ia-busy-note">
          {{ currentOpt.kind === 'regen' ? 'AI 正在按这个问题重写本镜（约 30–90 秒），请稍候…' : '正在保存并自动复查…' }}
        </div>
        <div class="ia-safety-note">✓ 改之前会自动把改动前的稿子和相关镜头存好底，不满意随时能点「撤销」。</div>
      </template>

      <!-- 2. 已调好 -->
      <template v-else-if="w.phase === 'done'">
        <div class="ia-res-card">
          <div class="ia-res-head"><span class="ia-res-check">✓</span>这一处调好了，复查已通过！</div>
          <div v-for="(r, i) in w.doneRows" :key="i" class="ia-res-row"><span class="ia-res-k">{{ r.k }}</span><span class="ia-res-v">{{ r.v }}</span></div>
        </div>
        <p class="muted" style="font-size:12.5px;line-height:1.7">觉得改得不合适？点下方的「撤销这次调整」就能一键退回修改前的样子。</p>
        <div v-if="w.error" class="issue-card error" style="margin-top:10px">{{ w.error }}</div>
      </template>

      <!-- 3. 已保存但提醒还在 -->
      <template v-else-if="w.phase === 'notyet'">
        <div class="ia-warn-card">
          <div class="ia-warn-title">修改已保存，但这条提醒还在</div>
          <div v-for="(r, i) in w.doneRows" :key="i" class="ia-res-row" style="border-color:var(--line)"><span class="ia-res-k">{{ r.k }}</span><span class="ia-res-v">{{ r.v }}</span></div>
          <p style="font-size:12.5px;color:var(--text-2);line-height:1.65;margin:10px 0 0">「{{ displayGuide.title }}」：你可以返回再调一下，或者直接撤销这次修改回到原样。</p>
        </div>
        <div v-if="w.error" class="issue-card error" style="margin-top:10px">{{ w.error }}</div>
      </template>

      <!-- 4. 收尾页 -->
      <template v-else>
        <div class="ia-done-wrap">
          <div v-if="skippedCount === 0">
            <div class="ia-done-big">✓</div>
            <div class="ia-done-title">{{ scope === 'shot' ? '本镜都调好了！' : '太好了，都调好了！' }}</div>
            <div class="ia-done-sub">已经帮你重新检查过一遍</div>
            <div class="ia-done-list">
              <div v-for="(s, i) in w.doneSummaries" :key="i" class="ia-done-item"><span>✓</span><span>{{ s }}</span></div>
            </div>
            <div class="ia-safety-note" style="justify-content:center">改之前的旧稿已存在「历史版本」里，以后想找回也随时可以。</div>
          </div>
          <div v-else>
            <div class="ia-done-big" style="color:var(--warn);border-color:var(--warn);background:var(--warn-soft)">!</div>
            <div class="ia-done-title">还有 {{ skippedCount }} 处你刚才先跳过了</div>
            <div class="ia-done-sub">跳过的这几处不处理，出片时可能会被拦住（不会扣钱）。你可以现在回头处理，也可以先去短片页看看。</div>
          </div>
        </div>
        <div v-if="w.error" class="issue-card error" style="margin-top:10px">{{ w.error }}</div>
      </template>
    </template>

    <template #foot>
      <template v-if="w.phase === 'choose'">
        <button v-if="w.undoStack.length" type="button" class="ia-link-btn" style="margin-right:8px" :disabled="w.busy" @click="undoLast">↩ 撤销上一步</button>
        <button v-if="scope === 'guided'" type="button" class="btn btn-line" :disabled="w.busy" @click="skipCurrent">先跳过这一处</button>
        <button v-else type="button" class="btn btn-line" :disabled="w.busy" @click="emit('close')">先不改了</button>
        <div style="flex:1"></div>
        <button
          type="button"
          class="btn btn-primary ia-primary-btn"
          :disabled="w.busy || (isMutatingOpt && targetIsLocked) || (currentOpt?.kind === 'regen' && !w.regenDraft.trim())"
          @click="applyCurrent"
        >{{ w.busy ? '处理中…' : primaryButtonLabel }}</button>
      </template>

      <template v-else-if="w.phase === 'done'">
        <button v-if="w.undoStack.length" type="button" class="ia-link-btn" style="margin-right:auto" :disabled="w.busy" @click="undoLast">{{ w.busy ? '撤销中…' : '撤销这次调整' }}</button>
        <template v-if="scope === 'guided'">
          <button type="button" class="btn btn-primary ia-primary-btn" :disabled="w.busy" @click="goNext">{{ remainingCountLabel > 0 ? `看下一处（还剩 ${remainingCountLabel} 处）→` : '全部处理完了，看结果 →' }}</button>
        </template>
        <template v-else>
          <button v-if="remainingCountLabel > 0" type="button" class="btn btn-primary ia-primary-btn" :disabled="w.busy" @click="goNext">本镜还剩 {{ remainingCountLabel }} 处，接着调 →</button>
          <button v-else type="button" class="btn btn-primary ia-primary-btn" :disabled="w.busy" @click="emit('close')">完成，回分镜页</button>
        </template>
      </template>

      <template v-else-if="w.phase === 'notyet'">
        <button type="button" class="ia-link-btn" style="margin-right:auto;color:var(--danger)" :disabled="w.busy" @click="undoLast">撤销这次修改</button>
        <button v-if="remainingCountLabel > 1 || scope === 'guided'" type="button" class="btn btn-line" :disabled="w.busy" @click="skipCurrent">先跳过看别的</button>
        <button type="button" class="btn btn-primary ia-primary-btn" :disabled="w.busy" @click="backToChoose">返回再调一下</button>
      </template>

      <template v-else>
        <button v-if="w.undoStack.length" type="button" class="ia-link-btn" style="margin-right:auto" :disabled="w.busy" @click="undoLast">↩ 撤销上一步调整</button>
        <button v-if="skippedCount > 0" type="button" class="btn btn-line" :disabled="w.busy" @click="w.skipped = []; goNext()">回头处理跳过的 {{ skippedCount }} 处 →</button>
        <button type="button" class="btn btn-line" :disabled="w.busy" @click="emit('close')">回分镜页</button>
        <div style="flex:1"></div>
        <button type="button" class="btn btn-primary ia-primary-btn" :disabled="w.busy" @click="emit('go-video')">去短片页出片 →</button>
      </template>
    </template>
  </StoryboardModal>
</template>
