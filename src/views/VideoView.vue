<script setup>
import { ref, reactive, computed, watch, onMounted, onBeforeUnmount, nextTick } from 'vue'
import { useRoute } from 'vue-router'
import { useProjectStore } from '../stores/project'
import { api } from '../services/api'
import {
  confirmDialog, toast, toastInfo, toastSuccess, toastWarn, toastError,
} from '../services/dialog'
import { VIDEO_ENGINES, getVideoEngine, engineCostText, enginePacksReady } from '../data/videoEngines'
import { PROMPT_PIPELINES, getPromptPipeline, promptPipelinesReady } from '../data/promptPipelines'
import { alertSourceLabel, summarizeAlertSources, ALERT_SOURCE_ACTIONS } from '../data/alertSources'
import { ASPECT_RATIO_OPTIONS } from '../constants/app'
import SegmentMusicDialog from '../components/SegmentMusicDialog.vue'
import SegmentVideoReviewDialog from '../components/SegmentVideoReviewDialog.vue'

const store = useProjectStore()

const route = useRoute()
const highlightSegId = ref(null)
let segHighlightTimer = null
async function focusRouteSegment() {
  const segId = Number(route.query.segmentId)
  if (!Number.isInteger(segId) || segId <= 0) return
  shotFilter.value = 'all'
  await nextTick()
  const el = document.querySelector(`[data-segment-id="${CSS.escape(String(segId))}"]`)
  if (el) {
    el.scrollIntoView({ behavior: 'smooth', block: 'center' })
    highlightSegId.value = segId
    if (segHighlightTimer) clearTimeout(segHighlightTimer)
    segHighlightTimer = setTimeout(() => { highlightSegId.value = null }, 2400)
  }
}
onMounted(() => { setTimeout(focusRouteSegment, 350) })
watch(() => route.query.segmentId, () => { nextTick(focusRouteSegment) })
onBeforeUnmount(() => { if (segHighlightTimer) clearTimeout(segHighlightTimer) })

const settingsOpen = ref(false)
const showSegmentMusic = ref(false)
const reviewingSegment = ref(null)
async function finishVideoReview() { await store.refreshStoryboardShots(); reviewingSegment.value = null }
const settingsRef = ref(null)
function onDocClick(e) {
  if (settingsOpen.value && settingsRef.value && !settingsRef.value.contains(e.target)) {
    settingsOpen.value = false
  }
}
function onDocEsc(e) {
  if (e.key === 'Escape') settingsOpen.value = false
}
onMounted(() => {
  document.addEventListener('click', onDocClick)
  document.addEventListener('keydown', onDocEsc)
})
onBeforeUnmount(() => {
  document.removeEventListener('click', onDocClick)
  document.removeEventListener('keydown', onDocEsc)
})

const allShots = computed(() => store.storyboardScenes.flatMap((s) => s.shots))
const displayVideoUrl = (shot) => shot.videoUrl || ''
const hasDisplayVideo = (shot) => !!(shot.videoUrl || shot.videoGenerated)
const playableCount = computed(() => allShots.value.filter((s) => hasDisplayVideo(s)).length)
const shotVideoCount = computed(
  () => allShots.value.filter((s) => !!(s.videoUrl || s.videoGenerated)).length
)
const generatedCount = playableCount
// U3（2026-10-10）：原 batchGenerating 锁已移除——队列化后批量按钮不再被单镜任务锁死，
// 进行中数量改由按钮角标与队列面板展示。
// 批量预检进行中标记：预检含逐段编译期 LLM 翻译，实测可达数十秒到数分钟。
// 此前按钮无任何反馈，用户以为"点了没反应"反复点击，又叠加多个并行预检互相拖慢。
const batchPrechecking = ref(false)
const generatedPercent = computed(() => {
  if (!allShots.value.length) return 0
  return Math.round((playableCount.value / allShots.value.length) * 100)
})
const shotAlerts = (shot) => store.alertsForShot(shot.id)
// warn 也要计入角标：这批告警绝大多数是 warn（出片降级、余量不足、首帧锚失配），
// 只筛 error 会让横幅写着「8 条未处置」而卡片上一个角标都不出现，用户无处可点。
const shotErrAlerts = (shot) => shotAlerts(shot).filter((a) => a.level === 'error')
const shotWarnAlerts = (shot) => shotAlerts(shot).filter((a) => a.level !== 'error')
const shotBadges = (shot) => {
  const errs = shotErrAlerts(shot).length
  const warns = shotWarnAlerts(shot).length
  return { errs, warns, total: errs + warns }
}
const alertsTip = (shot) => shotAlerts(shot).map((a) => `[${alertSourceLabel(a.source)}] ${a.message}`).join('\n')
// 分流口径（2026-11-01 C 端降噪）：短片页只显示挂在镜上的出片质量告警；无镜归属的
// 资产/场景类提醒归「设定」页（store.alertsUnattached），出片页不再被数据卫生类信息打扰。
const attachedAlerts = computed(() => store.alertsAttached())
const alertSources = computed(() => summarizeAlertSources(attachedAlerts.value))
const alertSourceSuffix = computed(() =>
  alertSources.value.length ? `（${alertSources.value.join(' / ')}）` : '')
// 全部告警一键处置：横幅报的是「N 个镜头」，若只能一镜一镜点，用户就得先自己
// 把 N 条对应到镜号——而这批告警的 message 本身已含建议动作，直接批量「已知悉」即可。
// 仍然只改 resolved_at，不重跑任何生成。只作用于镜头级告警，资产类归设定页管。
async function dismissAllAlerts() {
  const list = attachedAlerts.value
  if (!list.length) return
  const shotCount = new Set(list.map((a) => a.shot_id).filter((v) => v != null)).size
  const ok = await confirmDialog({
    title: `标记 ${list.length} 条告警为已处置`,
    description: `涉及 ${shotCount || '未关联'} 个镜头。仅记录「已知悉」，不会重跑任何生成，也不会改动已出的成片。`,
    details: [
      { label: '告警类型', value: alertSources.value.join(' / ') },
      { label: '说明', value: '其中跨镜一致性类（提示词超限 / 首帧锚失配）建议同场统一重出，标记处置不代表问题已修好' },
    ],
    confirmText: `全部标记已处置`,
    cancelText: '先不标',
    tone: 'warn',
  })
  if (!ok) return
  let done = 0
  for (const a of list) {
    const r = await store.resolveAlerts({ id: a.id })
    if (r?.success) done++
  }
  if (done) toastSuccess(`已标记 ${done} 条告警为已处置`)
  else toastWarn('没有标记成功', { detail: '可点「刷新」重试' })
}
async function dismissShotAlerts(shot) {
  const n = shotAlerts(shot).length
  if (!n) return
  const ok = await confirmDialog({
    title: `标记镜 ${shot.shotNumber || shot.id} 的 ${n} 条告警为已处置`,
    description: '仅记录「已知悉」，不会重跑任何生成。如需真正修好，重生该镜即可。',
    confirmText: `标记 ${n} 条已处置`,
    cancelText: '先不标',
    tone: 'warn',
  })
  if (!ok) return
  await store.resolveAlerts({ shotId: shot.id })
  if (alertPanel.value && Number(alertPanel.value.shotId) === Number(shot.id)) closeAlertPanel()
}
async function dismissOneAlert(a) {
  const r = await store.resolveAlerts({ id: a.id })
  if (!r?.success) toastWarn('处置失败', { detail: '可点横幅「刷新」重试' })
  // 该镜告警可能已清空，面板随之关闭，避免留一个空壳在屏幕上
  if (alertPanel.value?.shotId === a.shot_id) {
    const remain = store.alertsForShot(a.shot_id)
    if (!remain.length) closeAlertPanel()
  }
  return r
}
const alertPanel = ref(null) // { shotId, shotNumber }
function openShotAlertList(shot) {
  alertPanel.value = { shotId: shot.id, shotNumber: shot.shotNumber || shot.displayId || shot.id }
}
function closeAlertPanel() {
  alertPanel.value = null
}
const alertPanelItems = computed(() =>
  alertPanel.value ? store.alertsForShot(alertPanel.value.shotId) : []
)
const ALERT_LEVEL_STYLE = {
  error: { chip: 'bg-danger/15 text-danger', label: '错误' },
  warn: { chip: 'bg-warn/15 text-warn', label: '警告' },
  info: { chip: 'bg-info/15 text-info', label: '提示' },
}
function alertLevelStyle(level) {
  return ALERT_LEVEL_STYLE[level] || ALERT_LEVEL_STYLE.warn
}
// 告警动作（2026-11-01 一键修）：镜头级告警若有对应的修改环节（route 型），
// 明细里直接给"去修改"按钮——从"告诉你有问题"升级为"带你去解决"。
const alertRouteAction = (a) => {
  const act = ALERT_SOURCE_ACTIONS[a.source]
  return act?.route ? act : null
}
let alertPoll = null

const videoEngine = computed(() => getVideoEngine(store.videoModel))
// 引擎包清单（可插拔出片工作流，如双采）是异步拉取的。落定前引擎下拉只有内置项，
// 此时若已存的选择指向还没合并进来的引擎，下拉会「显示 A、实际是 B」——
// 出片是按引擎计费的，宁可先显示「引擎加载中…」也不给一个可能选错的控件。
const enginesReady = ref(false)
enginePacksReady.then(() => { enginesReady.value = true })
// 提示词管线下拉（设计定稿 v2 §2.2）：与引擎下拉同款三态——ready 前显示「管线加载中…」占位，
// 此期间不渲染下拉、不校验本地存值，防冷启动误判回落（回落方向安全但会抹掉用户选择）。
const currentPipeline = computed(() => getPromptPipeline(store.pipeline))
const pipelinesReady = ref(false)
promptPipelinesReady.then(() => { pipelinesReady.value = true })
// 打斗引擎切换警示（U5）已随打斗工作流下线移除：现仅剩 V4 全能引擎，恢复简单 v-model 绑定。
const ratioShort = computed(() => {
  const opt = ASPECT_RATIO_OPTIONS.find((o) => o.value === store.aspectRatio)
  return opt ? opt.label : '16:9'
})

const previewAspect = computed(() => ratioShort.value.replace(':', ' / '))

const PREVIEW_SIZE_KEY = 'storyboard.previewSize'
const previewSize = ref(localStorage.getItem(PREVIEW_SIZE_KEY) || 'medium')
watch(previewSize, (v) => localStorage.setItem(PREVIEW_SIZE_KEY, v))

const ratioHW = computed(() => {
  const [w, h] = String(ratioShort.value).split(':').map(Number)
  return w > 0 && h > 0 ? h / w : 16 / 9
})

const orientation = computed(() =>
  ratioHW.value >= 1.15 ? 'portrait' : ratioHW.value >= 0.9 ? 'square' : 'landscape'
)

const PREVIEW_LAYOUT_KEY = 'storyboard.previewLayout'
const previewLayout = ref(
  localStorage.getItem(PREVIEW_LAYOUT_KEY) || (orientation.value === 'portrait' ? 'list' : 'grid')
)
watch(previewLayout, (v) => localStorage.setItem(PREVIEW_LAYOUT_KEY, v))
const isList = computed(() => previewLayout.value === 'list')
const PREVIEW_LAYOUTS = [
  { key: 'grid', label: '网格', tip: '卡片按画面比例铺开并排，一屏看到最多镜头；适合横屏项目' },
  { key: 'list', label: '列表', tip: '缩略图在左、信息与操作在右，一行一张；适合竖屏项目' },
]

const ROW_H_PX = { large: 152, medium: 124, small: 100 }
const rowH = computed(() => ROW_H_PX[previewSize.value] ?? ROW_H_PX.medium)
const thumbH = computed(() => rowH.value - 18)

const LIST_INFO_MIN_W = 190 
const listMinW = computed(
  () => Math.round(thumbH.value / ratioHW.value) + LIST_INFO_MIN_W + 30
)
const LIST_COLS = 'grid-cols-1 sm:grid-cols-[repeat(auto-fill,minmax(var(--list-min),1fr))]'

const previewBoxStyle = computed(() => {
  const s = { aspectRatio: previewAspect.value }
  if (isList.value) s.height = `${thumbH.value}px`
  return s
})

const CARD_MIN_PX = {
  portrait: { large: 200, medium: 180, small: 160 },
  square: { large: 300, medium: 250, small: 205 },
  landscape: { large: 420, medium: 340, small: 272 },
}
const cardMin = computed(() => {
  const m = CARD_MIN_PX[orientation.value]
  return m[previewSize.value] ?? m.medium
})

const AUTO_COLS = 'sm:grid-cols-[repeat(auto-fill,minmax(var(--card-min),1fr))]'
const PREVIEW_SIZES = [
  { key: 'large', label: '大', base: 'grid-cols-1', desc: '逐镜审表演' },
  { key: 'medium', label: '中', base: 'grid-cols-2', desc: '画面与密度兼顾' },
  { key: 'small', label: '小', base: 'grid-cols-3', desc: '一屏扫最多镜' },
]
const previewCols = computed(() => {
  if (isList.value) return LIST_COLS
  const sz = PREVIEW_SIZES.find((x) => x.key === previewSize.value) || PREVIEW_SIZES[1]
  return `${sz.base} ${AUTO_COLS}`
})
const gridStyle = computed(() => ({
  '--card-min': `${cardMin.value}px`,
  '--list-min': `${listMinW.value}px`,
}))

function sizeTip(key) {
  const desc = (PREVIEW_SIZES.find((x) => x.key === key) || {}).desc || ''
  if (isList.value) {
    const rh = ROW_H_PX[key] ?? ROW_H_PX.medium
    const th = rh - 18
    const tw = Math.round(th / ratioHW.value)
    return `行高 ${rh}px，缩略图 ${tw} × ${th}px，${desc}（当前 ${ratioShort.value}）`
  }
  const m = CARD_MIN_PX[orientation.value]
  return `单卡约 ${m[key] ?? m.medium}px 宽，${desc}（当前项目比例 ${ratioShort.value}）`
}

const sizeGroupLabel = computed(() => (isList.value ? '行高' : '预览尺寸'))

const shotFilter = ref('all')
const shotStates = computed(() =>
  allShots.value.map((shot) => {
    const shotVideo = !!(shot.videoUrl || shot.videoGenerated)
    return { shot, shotVideo, hasVideo: shotVideo }
  })
)
const filterCounts = computed(() => ({
  all: shotStates.value.length,
  pending: shotStates.value.filter((x) => !x.hasVideo).length,
  done: shotStates.value.filter((x) => x.shotVideo).length,
}))
const visibleShots = computed(() => {
  const list = shotStates.value
  const shots = shotFilter.value === 'pending'
    ? list.filter((x) => !x.hasVideo).map((x) => x.shot)
    : shotFilter.value === 'done'
      ? list.filter((x) => x.shotVideo).map((x) => x.shot)
      : list.map((x) => x.shot)
  // 段内切（任务#5）：连续同段的镜只出段首镜一张卡片——段是生成/成片单元，
  // 出片/重出/删除经 shot→segment 映射作用整段；单切段行为与旧版完全一致。
  const out = []
  let prevSeg = Symbol('init')
  for (const shot of shots) {
    const segId = shot.segmentId ?? null
    if (segId !== null && segId === prevSeg) continue
    prevSeg = segId
    out.push(shot)
  }
  return out
})

// 段信息（切点数/段总时长/段编号）：多切段卡片角标与时长显示用（单切段不显示角标、时长=镜时长）
// segmentNumber 取自后端下发的 scene.segments（段号是场内序号，卡上以「段 N」为主视觉）
const segmentInfo = computed(() => {
  const segNumberById = new Map()
  for (const sc of (store.storyboardScenes || [])) {
    for (const seg of (sc.segments || [])) {
      if (seg?.id != null) segNumberById.set(seg.id, seg.segmentNumber)
    }
  }
  const m = new Map()
  for (const s of allShots.value) {
    const segId = s.segmentId ?? null
    if (segId == null) continue
    if (!m.has(segId)) m.set(segId, { cuts: 0, durationSum: 0, segmentNumber: segNumberById.get(segId) ?? null })
    const info = m.get(segId)
    info.cuts += 1
    info.durationSum += Number(s.duration) || 0
  }
  return m
})
const segInfoOf = (shot) => (shot.segmentId != null ? segmentInfo.value.get(shot.segmentId) : null)

// 「按段落铺音乐」的段列表：出片顺序（场景 → 段号）+ 场景名 + 是否已出片。
// hasVideo 决定该段是否占成片时间轴——compose 只拼接有片的段，未出片的段不占秒数。
const segmentRows = computed(() => {
  const out = []
  for (const sc of (store.storyboardScenes || [])) {
    const segs = [...(sc.segments || [])].sort(
      (a, b) => (Number(a.segmentNumber) || 0) - (Number(b.segmentNumber) || 0),
    )
    for (const seg of segs) {
      const info = segmentInfo.value.get(seg.id)
      out.push({
        id: seg.id,
        label: `${sc.title || '未命名场次'} · 段${seg.segmentNumber}`,
        duration: Number(seg.duration) || info?.durationSum || 0,
        hasVideo: !!seg.videoUrl,
      })
    }
  }
  return out
})

const shotFilterChips = computed(() => [
  { key: 'all', label: '全部', n: filterCounts.value.all, activeClass: 'bg-bg-elevated text-text-primary', tip: '全部镜头' },
  { key: 'pending', label: '未出片', n: filterCounts.value.pending, activeClass: 'bg-bg-elevated text-text-primary', tip: '本镜还没有成片' },
  { key: 'done', label: '单独出片', n: filterCounts.value.done, activeClass: 'bg-ok/15 text-ok ring-1 ring-inset ring-ok/25', tip: '本镜已独立生成视频' },
])

const multiSelect = ref(false)
const selectedShotIds = ref([])
const deleting = ref(false)
const selectedSet = computed(() => new Set(selectedShotIds.value))
const selectedCount = computed(() => selectedShotIds.value.length)

function isSelectable(shot) {
  return hasDisplayVideo(shot) && !store.generatingVideoIds.includes(shot.id)
}
function enterMultiSelect() {
  settingsOpen.value = false 
  multiSelect.value = true
}
function exitMultiSelect() {
  multiSelect.value = false
  selectedShotIds.value = []
}
function toggleMultiSelect() {
  multiSelect.value ? exitMultiSelect() : enterMultiSelect()
}
function toggleShotSelect(shotId) {
  const i = selectedShotIds.value.indexOf(shotId)
  if (i >= 0) selectedShotIds.value.splice(i, 1)
  else selectedShotIds.value.push(shotId)
}
function onCardClick(shot) {
  if (multiSelect.value) {
    if (isSelectable(shot)) toggleShotSelect(shot.id)
    return
  }
  if (hasDisplayVideo(shot) && !store.generatingVideoIds.includes(shot.id)) openPlayerAtShot(shot.id)
}
function selectAllVisible() {
  const set = new Set(selectedShotIds.value)
  for (const s of visibleShots.value) if (isSelectable(s)) set.add(s.id)
  selectedShotIds.value = [...set]
}
function invertVisible() {
  const cur = new Set(selectedShotIds.value)
  for (const s of visibleShots.value) {
    if (!isSelectable(s)) continue
    cur.has(s.id) ? cur.delete(s.id) : cur.add(s.id)
  }
  selectedShotIds.value = [...cur]
}

const shotLabel = (id) => {
  const s = allShots.value.find((x) => Number(x.id) === Number(id))
  return s ? (s.shotNumber || s.displayId || s.id) : `#${id}`
}
function buildDeleteConfirm(shotIds) {
  const nums = shotIds.map((id) => shotLabel(id))
  const shown = nums.slice(0, 10).join('、')
  const more = nums.length > 10 ? ` …等共 ${nums.length} 镜` : ''
  const details = [{ label: '镜号', value: `${shown}${more}` }]
  // 段内切（任务#5）：成片挂段级——删一张多切段卡片即整段删除，段内其余镜一并退回
  const multiCutSegs = new Set()
  for (const id of shotIds) {
    const s = allShots.value.find((x) => Number(x.id) === Number(id))
    const info = s ? segInfoOf(s) : null
    if (info && info.cuts > 1 && s.segmentId != null) multiCutSegs.add(s.segmentId)
  }
  if (multiCutSegs.size) {
    details.push({ label: '段说明', value: `${multiCutSegs.size} 个多切段将整段删除（段是生成单元，段内镜头一并退回未出片）` })
  }
  details.push({ label: '文件去向', value: '移入服务端回收站，可手工找回' })

  return {
    title: `删除 ${shotIds.length} 个镜头的成片`,
    description: '删除后这些镜头退回未出片状态，可重新出片。',
    details,
    confirmText: `删除 ${shotIds.length} 个成片`,
    cancelText: '保留',
    tone: 'danger',
  }
}
function summarizeDelete(r) {
  const n = r?.shots?.length ?? 0
  const files = r?.movedFiles ?? 0
  const message = `已删除 ${n} 个镜头的成片`
  const lines = [`${files} 个文件移入回收站`]
  const alerts = r?.alertsCleared ?? 0
  if (alerts) lines.push(`顺手销掉 ${alerts} 条已失效告警`)
  // 跨镜一致性类告警不随删除清除（问题仍在：同场基准不一致 / 首帧锚失配）。
  // 不提示的话，用户会以为「删了成片告警就归零」，重出后又被同一批告警找上门。
  const kept = store.systemAlerts.filter((a) => (r?.shots || []).some((s) => Number(s.id) === Number(a.shot_id)))
  if (kept.length) {
    lines.push(`${kept.length} 条跨镜一致性告警仍保留：${[...new Set(kept.map((a) => alertSourceLabel(a.source)))].join('、')}`)
    lines.push('这类问题不因删成片而消失，建议同场镜头统一重出后再处置')
  }
  const skipped = r?.skipped || []
  if (skipped.length) {
    lines.push(`有 ${skipped.length} 项未处理：`)
    lines.push(...skipped.slice(0, 10).map((s) => `· 镜 ${s.shotId}：${s.reason}`))
  }
  return { message, detail: lines.join('\n'), type: skipped.length ? 'warn' : 'success' }
}

function pruneSelection() {
  selectedShotIds.value = selectedShotIds.value.filter((id) => {
    const s = allShots.value.find((x) => Number(x.id) === Number(id))
    return !!s && hasDisplayVideo(s)
  })
}

async function deleteSingleShotVideo(shot) {
  if (store.generatingVideoIds.includes(shot.id)) return
  const epId = store.currentEpisodeId
  if (!epId) { toastError('当前没有选中的集'); return }
  if (!(await confirmDialog(buildDeleteConfirm([shot.id])))) return
  deleting.value = true
  try {
    const r = await api.deleteShotVideo(epId, shot.id)
    await refreshEpisodeData()
    pruneSelection()
    const s = summarizeDelete(r)
    toast(s.message, s.type, { detail: s.detail })
    if (!allShots.value.some((s) => hasDisplayVideo(s))) exitMultiSelect()
  } catch (e) {
    toastError('删除失败', { detail: String(e?.message || e) })
  } finally {
    deleting.value = false
  }
}

async function deleteSelectedShotVideos() {
  const ids = [...selectedShotIds.value]
  if (!ids.length) return
  const epId = store.currentEpisodeId
  if (!epId) { toastError('当前没有选中的集'); return }
  if (!(await confirmDialog(buildDeleteConfirm(ids)))) return
  deleting.value = true
  try {
    const r = await api.deleteShotsVideo(epId, ids)
    await refreshEpisodeData()
    selectedShotIds.value = []
    const s = summarizeDelete(r)
    toast(s.message, s.type, { detail: s.detail })
    if (!allShots.value.some((s) => hasDisplayVideo(s))) exitMultiSelect()
  } catch (e) {
    toastError('删除失败', { detail: String(e?.message || e) })
  } finally {
    deleting.value = false
  }
}

async function generateShot(shotId, overrides = {}) {
  const r = await store.generateShotVideoByModel(shotId, overrides)
  if (r?.success) {
    store.loadAlerts()
    setTimeout(() => store.loadAlerts(), 6000)
    setTimeout(() => store.loadAlerts(), 20000)
  }
  return r
}

async function generateAllVideos() {
  // U3（2026-10-10）批量不被单镜锁死：任务已队列化（提交毫秒级返回、同镜去重），
  // 有镜在跑不再禁用批量——循环里对在跑镜头自动跳过，重复点击无害。
  // 2026-10-29：成片过时的段也纳入批量——只看“有没有片”会跳过内容已改但旧片仍在的段。
  // 预检进行中挡住重复点击：预检本身要跑编译期翻译，重复提交只会叠加 LLM 排队。
  if (batchPrechecking.value) return
  const pending = allShots.value.filter((s) => !hasDisplayVideo(s) || s.videoStale === true)
  if (pending.length === 0) {
    toastInfo('所有镜头已生成且无过时成片')
    return
  }
  // 段是一次生成单元。只跳过预检返回的代表镜，会从同段的另一镜再次提交整段。
  const eng = videoEngine.value
  const unitKeyOf = (shot) => shot.segmentId != null ? `segment-${shot.segmentId}` : `shot-${shot.id}`
  const pendingUnits = new Map()
  for (const shot of pending) {
    const key = unitKeyOf(shot)
    if (!pendingUnits.has(key)) pendingUnits.set(key, shot)
  }
  const shotsById = new Map(allShots.value.map((shot) => [String(shot.id), shot]))
  const blockedUnits = new Set()
  const issueNotes = []
  const warningNotes = []
  batchPrechecking.value = true
  try {
    const r = await api.precheckVideo(pending.map((s) => s.id), eng.value, store.pipeline)
    for (const it of r?.issues || []) {
      if (it.level === 'error') {
        const segmentId = it.segmentId ?? shotsById.get(String(it.shotId))?.segmentId
        blockedUnits.add(unitKeyOf({ id: it.shotId, segmentId }))
        const sourceIssues = it.contractIssues?.length ? it.contractIssues : [it]
        for (const issue of sourceIssues) {
          issueNotes.push(`镜 ${issue.shotNumber || it.shotNumber} · ${String(issue.message || '').slice(0, 90)}`)
        }
      } else if (it.level === 'warn') {
        warningNotes.push(`镜 ${it.shotNumber}：${String(it.message || '').slice(0, 110)}`)
      }
    }
  } catch (e) {
    // 预检接口失败不阻塞批量：提交阶段的校验仍然兜底。但要告知用户预检没跑成，
    // 否则"跳过预检直接弹确认"会被误以为所有段都已就绪。
    toastWarn('出片预检未完成，已跳过预检', { detail: `${String(e?.message || e)}\n提交时仍会逐段校验，未就绪的段会在提交阶段报错` })
  } finally {
    batchPrechecking.value = false
  }
  const submittableSegs = [...pendingUnits].filter(([key]) => !blockedUnits.has(key)).map(([, shot]) => shot)
  const blockedCount = pendingUnits.size - submittableSegs.length
  if (submittableSegs.length === 0) {
    toastWarn(`这 ${blockedCount} 个待出片单元暂时都无法提交`, { detail: issueNotes.slice(0, 8).join('\n') || '请查看镜头上的提示后重试' })
    return
  }
  if (blockedCount) {
    toastWarn(`已跳过 ${blockedCount} 个未就绪的出片单元`, { detail: issueNotes.slice(0, 8).join('\n') })
  }
  if (warningNotes.length) {
    toastInfo(`预检发现 ${warningNotes.length} 条建议（不阻断出片）`, {
      detail: warningNotes.slice(0, 10).join('\n'),
    })
  }
  const staleSegCount = new Set(pending.filter((s) => s.videoStale === true && !blockedUnits.has(unitKeyOf(s))).map(unitKeyOf)).size
  const segDur = (s) => segInfoOf(s)?.durationSum || (Number(s.duration) || 5)
  const totalSec = submittableSegs.reduce((sum, s) => sum + segDur(s), 0)
  const cc = Number(store.shotDurationLimits?.concurrency) || 1
  const queueDesc = cc <= 1
    ? '任务队列逐个串行执行（一次只出一个，按提交顺序），保证承接镜能拿到上一镜尾帧与全片画风参照；可刷新页面，进度实时可查。'
    : `任务队列执行（最多 ${cc} 个并行，其余排队），可刷新页面，进度实时可查。`
  const ok = await confirmDialog({
    title: `批量出片 ${submittableSegs.length} 个段`,
    description: (blockedCount
      ? `${queueDesc}（另有 ${blockedCount} 个出片单元未就绪，原因见刚才的提示）`
      : queueDesc)
      + (staleSegCount ? `其中 ${staleSegCount} 个段是“成片过时”重出。` : '')
      + '多切段按段出片，段内切点已包含在成片内。',
    details: [
      { label: '段数', value: `${submittableSegs.length} 个（共约 ${totalSec}s）` },
      ...(staleSegCount ? [{ label: '重出过时', value: `${staleSegCount} 个段`, tone: 'warn' }] : []),
      { label: '引擎', value: eng.label },
      { label: '文稿', value: currentPipeline.value.label },
      ...(currentPipeline.value.value === 'ctxir' ? [{ label: '管线', value: '实验管线：AI 理解按 token 用量计费，每段耗时约 1~5 分钟', tone: 'warn' }] : []),
      ...(currentPipeline.value.value === 'sixseg' ? [{ label: '管线', value: '自写六段：按官方规范整稿生成英文说明，按文本模型 token 计费，每段约 40 秒' }] : []),
      { label: '计费', value: engineCostText(eng), tone: 'warn' },
    ],
    confirmText: '开始批量出片',
    cancelText: '先不生成',
    tone: 'warn',
  })
  if (!ok) return
  // U1（2026-10-09）：提交与执行已分离（任务队列），这里的 await 只是毫秒级"排队回执"。
  // 此前拿"还没有成片"当"失败"统计——每次批量出片点完必弹"仍有 N 个未成功"，
  // 把排队中报成失败并引导重复提交。改为只报提交结果，成败结算交给镜头卡片的状态轮询。
  let submitted = 0
  let failed = 0
  for (const shot of submittableSegs) {
    if (store.generatingVideoIds.includes(shot.id)) continue
    const r = await generateShot(shot.id, { skipConfirm: true, engine: eng.value })
    if (r?.success) submitted++
    else if (!r?.cancelled) failed++
  }
  if (failed > 0) {
    toastWarn(`已提交 ${submitted} 个出片任务，${failed} 个提交失败`, { detail: '提交失败的镜头可在卡片上单独重试；已提交的由队列按顺序执行' })
  } else if (submitted > 0) {
    toastSuccess(`已提交 ${submitted} 个出片任务`, { detail: '队列按提交顺序执行（承接镜自动使用上一镜尾帧），进度以镜头卡片实时状态为准，可随时刷新页面' })
  }
}

// 卡片级文稿写法（2026-11-24 用户拍板：出片动作旁直接可选，不必回顶部切换）：
// 键按生成单元（段）取——同段多镜共用一次选择，只影响该段出片；顶部下拉仍是全局默认。
const pipelinePick = reactive({})
function pipelineKeyOf(shot) {
  return shot?.segmentId != null ? `seg-${shot.segmentId}` : `shot-${shot?.id}`
}
function pipelinePickOf(shot) {
  return pipelinePick[pipelineKeyOf(shot)] || store.pipeline
}
function generateSingle(shotId) {
  const shot = allShots.value.find((s) => s.id === shotId)
  const pick = shot ? pipelinePick[pipelineKeyOf(shot)] : ''
  generateShot(shotId, pick ? { pipeline: pick } : {})
}

async function refreshEpisodeData() {
  const epId = store.currentEpisodeId
  if (!epId) return
  try { await store.loadEpisode(epId) } catch (e) { console.warn('[刷新集数据] 失败：', e?.message || e) }
  try { await store.loadAlerts?.() } catch {  }
}

const playModal = ref(false)
const playingIndex = ref(0)
const playVideoRef = ref(null)
// 段内切（任务#5）：连播列表按段去重——一段只播一次（段内切点已在成片内部）
const playList = computed(() => {
  const seen = new Set()
  const list = []
  for (const s of allShots.value) {
    if (!displayVideoUrl(s)) continue
    const key = s.segmentId ?? `shot-${s.id}`
    if (seen.has(key)) continue
    seen.add(key)
    list.push(s)
  }
  return list
})
const playingShot = computed(() => playList.value[playingIndex.value] || null)
// 段内切点刻度（段化 UI 设计稿）：播放中的段若是多切段，给播放器下方一条切点刻度条，
// 标出段内各镜的时长占比，点某镜跳到该镜在段成片里的起点秒——看片定位用（哪一镜演砸
// 了点它直接跳过去看现场）。单切段不渲染刻度条，与旧播放器一致。
const playingSegMarks = computed(() => {
  const cur = playingShot.value
  if (!cur || cur.segmentId == null) return []
  const segShots = []
  for (const s of allShots.value) {
    if (s.segmentId === cur.segmentId) segShots.push(s)
  }
  // 段内顺序按全场镜序（allShots 已按场/镜序）；起点秒 = 段内累计时长
  let acc = 0
  const marks = []
  for (const s of segShots) {
    marks.push({ shot: s, startSec: acc, durSec: Number(s.duration) || 0 })
    acc += Number(s.duration) || 0
  }
  return marks.length > 1 ? marks : []
})
function seekToSegMark(mark) {
  const v = playVideoRef.value
  if (!v || !mark) return
  try { v.currentTime = Math.max(0, mark.startSec) } catch {  }
  v.play?.().catch(() => {})
}
// 段语义标题（设计稿：段为主轴）：多切段显示「段 N · 首镜X~末镜Y · 段时长」，单切段保持镜语义
const playingTitle = computed(() => {
  const s = playingShot.value
  if (!s) return ''
  const info = segInfoOf(s)
  if (info && info.cuts > 1) {
    const segShots = playingSegMarks.value.map((m) => m.shot)
    const first = segShots[0]?.shotNumber || s.shotNumber || ''
    const last = segShots[segShots.length - 1]?.shotNumber || ''
    const segNo = info.segmentNumber != null ? `段 ${info.segmentNumber}` : '多切段'
    return `${segNo} · 镜 ${first}~${last} · ${info.durationSum}s`
  }
  return `镜头 ${s.shotNumber || s.displayId || s.id} · ${s.duration}s`
})
function syncPlayerToShot() {
  const shot = playingShot.value
  const v = playVideoRef.value
  if (!v || !shot) return
  const url = displayVideoUrl(shot)
  if (!url) return
  let abs = ''
  try { abs = new URL(url, window.location.href).href } catch { return }
  if (v.src !== abs) return 
  v.play?.().catch(() => {})
}
function jumpTo(idx) {
  playingIndex.value = idx
  syncPlayerToShot()
}
function openPlayer() {
  if (!playList.value.length) {
    toastInfo('还没有已生成的镜头视频，请先出片')
    return
  }
  playingIndex.value = 0
  playModal.value = true
  setTimeout(() => playVideoRef.value?.play?.().catch(() => {}), 100)
}
function openPlayerAtShot(shotId) {
  const idx = playList.value.findIndex((s) => s.id === shotId)
  if (idx < 0) {
    toastInfo('该镜头还没有生成视频，请先出片')
    return
  }
  playingIndex.value = idx
  playModal.value = true
  setTimeout(() => playVideoRef.value?.play?.().catch(() => {}), 100)
}
function previewSeekPlay(evt) {
  evt.target.play()
}
function closePlayer() {
  playModal.value = false
  playVideoRef.value?.pause?.()
}
function prevShot() {
  if (playingIndex.value > 0) {
    playingIndex.value--
    syncPlayerToShot()
  }
}
function nextShot() {
  if (playingIndex.value < playList.value.length - 1) {
    playingIndex.value++
    syncPlayerToShot()
  }
}
function onPlayEnded() {
  if (playingIndex.value < playList.value.length - 1) {
    playingIndex.value++
    syncPlayerToShot()
  } else {
    closePlayer()
  }
}

const composing = ref(false)
const composeResult = ref(null)

// ── U3（2026-10-10）出片任务队列面板：可查看、可取消 ──
// 此前一镜在跑（打斗最坏 1h+）批量按钮就被锁死，且看不到队列里有什么、无法取消——
// 现在队列状态全量落库（video_jobs），面板直读，排队/执行中的任务可取消
// （running 的取消靠 L10 回写守卫拦住成片落库；云端已提交的费用退不了，取消前如实提示）。
const queueOpen = ref(false)
const queueJobs = ref([])
let queueTimer = null
const JOB_STATUS_LABELS = {
  queued: '排队中', running: '执行中', succeeded: '已完成',
  failed: '失败', cancelled: '已取消', interrupted: '已中断',
}
const JOB_STATUS_TONE = {
  queued: 'text-text-secondary', running: 'text-info',
  succeeded: 'text-text-primary', failed: 'text-danger',
  cancelled: 'text-text-muted', interrupted: 'text-warn',
}
function jobStatusLabel(s) { return JOB_STATUS_LABELS[s] || String(s || '') }
function jobStatusTone(s) { return JOB_STATUS_TONE[s] || 'text-text-secondary' }
// 任务面板的失败摘要：先说原因类别与失败环节，再接原始信息（分类由服务端给出，
// 见 server/jobs/videoFailure.js）。悬停标题给出完整的处理建议与原始信息。
function jobFailureSummary(job) {
  const raw = String(job.error || '')
  const f = job.failure
  return f ? `${f.causeLabel}（${f.stageLabel}）— ${raw.slice(0, 100)}` : raw.slice(0, 100)
}
function jobFailureTitle(job) {
  const f = job.failure
  return f ? `${f.hint}\n${job.error || ''}` : String(job.error || job.phase || '')
}
function jobShotNumber(job) {
  const s = allShots.value.find((x) => x.id === Number(job.shot_id))
  return s?.shotNumber || s?.displayId || `#${job.shot_id}`
}
function jobEngineLabel(job) { return getVideoEngine(job.engine).label }
// 管线角标（设计定稿 v2 §2.2）：「标准/增强」micro 标签，与引擎名并列。读 listJobsForEpisode
// 展开的 params.pipeline；旧任务无该键 = builtin（缺省口径与后端一致）。
function jobPipelineLabel(job) {
  const p = String(job?.params?.pipeline || 'builtin')
  return p === 'ctxir' ? '增强' : p === 'sixseg' ? '自写' : '标准'
}
const activeJobCount = computed(() => queueJobs.value.filter((j) => j.status === 'queued' || j.status === 'running').length)
async function loadQueue() {
  const epId = store.currentEpisodeId
  if (!epId) return
  try {
    const r = await api.getVideoJobs(epId)
    queueJobs.value = r?.jobs || []
  } catch { /* 面板打开期间轮询失败静默，下轮再试 */ }
}
function openQueue() {
  queueOpen.value = true
  loadQueue()
  if (queueTimer) clearInterval(queueTimer)
  queueTimer = setInterval(loadQueue, 3000)
}
function closeQueue() {
  queueOpen.value = false
  if (queueTimer) { clearInterval(queueTimer); queueTimer = null }
}
async function cancelJob(job) {
  const ok = await confirmDialog({
    title: `取消镜 ${jobShotNumber(job)} 的出片任务？`,
    description: job.status === 'running'
      ? '任务正在云端执行，取消后云端已产生的费用无法退还，但生成的成片不会写入本镜（避免旧内容覆盖）。'
      : '任务还在排队，取消后不再执行、不产生费用。',
    confirmText: '确认取消',
    cancelText: '先不取消',
    tone: 'warn',
  })
  if (!ok) return
  try {
    await api.cancelVideoJob(job.id)
    toastInfo(`镜 ${jobShotNumber(job)} 的任务已取消`)
    loadQueue()
    refreshEpisodeData()
  } catch (e) {
    toastError('取消失败', { detail: String(e?.message || e) })
  }
}
// 交叉淡化/同场软接续开关已删除（2026-10-08 C 端化）：镜头衔接由后端按分镜逐镜
// 声明的 transition_in 智能派生（承接→短叠化平滑，硬切→保爆发力，跨场→淡化+武戏
// 保护），默认行为即正确行为，用户零决策。
const selectedBgm = ref('')
const bgmFiles = ref([])
async function loadBgmList() {
  try {
    const r = await api.getBgmList()
    bgmFiles.value = r?.files || []
    if (selectedBgm.value && !bgmFiles.value.includes(selectedBgm.value)) selectedBgm.value = ''
  } catch {  }
}
onMounted(loadBgmList)
async function handleCompose() {
  if (composing.value) return
  if (!playList.value.length) {
    toastInfo('还没有已生成的镜头视频，请先出片')
    return
  }
  composing.value = true
  composeResult.value = null
  try {
    let r
    try {
      r = await api.composeVideo({
        episodeId: store.currentEpisodeId,
        bgm: selectedBgm.value,
      })
    } catch (gateErr) {
      const gate = gateErr?.data
      if (gateErr?.status !== 409 || gate?.canCompose !== false) throw gateErr
      const missing = gate.missingShots || []
      const stale = gate.staleShots || []
      const quality = gate.qualityAlerts || []
      const shownMissing = missing.slice(0, 8).join('、')
      const shownStale = stale.slice(0, 8).join('、')
      const shownQuality = quality.slice(0, 3).map((a) => `${a.shotNumber ? `${a.shotNumber}：` : ''}${a.message}`).join('\n')
      const ok = await confirmDialog({
        title: '继续合成当前成片？',
        description: '当前有缺失/过时段或未处置质检告警。默认导出可能造成剧情断层、旧画面混入或成片质量异常。确认后才会继续。',
        details: [
          ...(missing.length ? [{ label: '缺失段', value: `${missing.length} 个：${shownMissing}${missing.length > 8 ? ' …' : ''}`, tone: 'warn' }] : []),
          ...(stale.length ? [{ label: '过时段', value: `${stale.length} 个：${shownStale}${stale.length > 8 ? ' …' : ''}`, tone: 'warn' }] : []),
          ...(quality.length ? [{ label: '质检告警', value: `${quality.length} 条\n${shownQuality}${quality.length > 3 ? '\n…' : ''}`, tone: 'warn' }] : []),
        ],
        confirmText: '仍要合成',
        cancelText: '先去处理',
        tone: 'warn',
      })
      if (!ok) return
      r = await api.composeVideo({
        episodeId: store.currentEpisodeId,
        bgm: selectedBgm.value,
        allowPartial: true,
        allowQualityIssues: true,
      })
    }
    if (r?.success && r.url) {
      composeResult.value = r
      loadCompositions()
      const missing = r.missingShots || []
      const stale = r.staleShots || []
      const quality = r.qualityAlerts || []
      if (missing.length || stale.length || quality.length) {
        const parts = []
        if (missing.length) {
          const shown = missing.slice(0, 10).join('、')
          const more = missing.length > 10 ? ' …' : ''
          parts.push(`缺失 ${missing.length} 段：${shown}${more}`)
        }
        if (stale.length) {
          const shown = stale.slice(0, 10).join('、')
          const more = stale.length > 10 ? ' …' : ''
          parts.push(`过时 ${stale.length} 段：${shown}${more}`)
        }
        if (quality.length) {
          parts.push(`质检告警 ${quality.length} 条：${quality[0]?.message || ''}${quality.length > 1 ? ' 等' : ''}`)
        }
        toastWarn('成片已生成，但包含缺失、过时段或质检告警', {
          detail: `${parts.join('\n')}\n缺失会导致剧情断层，过时会混入旧画面，质检告警建议逐条确认。`,
        })
      } else {
        // cues>0 表示本次按段落音乐合成；此时整片 BGM 下拉不生效（后端 cue 优先），
        // 必须在这里说清楚，否则用户会以为"我选了整片 BGM 却没听到"。
        const cueNote = Number(r.cues) > 0
          ? `已按 ${r.cues} 段配置铺音乐${selectedBgm.value ? '（整片 BGM 下拉未使用）' : ''}`
          : ''
        toastSuccess('成片合成完成', cueNote ? { detail: cueNote } : undefined)
      }
    } else {
      toastError('成片合成失败', { detail: String(r?.error || '未知错误') })
    }
  } catch (e) {
    toastError('成片合成失败', { detail: String(e.message || e) })
  } finally {
    composing.value = false
  }
}
// ── 成片记录（持久可见、可回看下载、自动核对段版本）──────────────────────
// 旧逻辑只把合成结果放在一次性内存弹窗里，关掉弹窗/刷新/切集后就再也找不到已合成的片；
// 且段重出后旧成片仍静默挂着。这里把 compose_outputs 常驻展示，并用后端比对出的
// outdatedLabels 明确提示「这条成片里哪些段后来已重出、仍是旧画面」。
const compositions = ref([])
const compositionsLoading = ref(false)
const compositionsExpanded = ref(false)

function formatComposeTime(value) {
  if (!value) return ''
  const s = String(value)
  const date = new Date(s.includes('T') ? s : `${s.replace(' ', 'T')}Z`)
  if (Number.isNaN(date.getTime())) return s
  return date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

async function loadCompositions() {
  const epId = store.currentEpisodeId
  if (!epId) { compositions.value = []; return }
  compositionsLoading.value = true
  try {
    const r = await api.getCompositions(epId)
    if (store.currentEpisodeId === epId) compositions.value = r?.compositions || []
  } catch {
    // 列表读取失败不阻断当前页出片
  } finally {
    if (store.currentEpisodeId === epId) compositionsLoading.value = false
  }
}

watch(() => store.currentEpisodeId, (next, prev) => {
  if (next !== prev) composeResult.value = null
  loadCompositions()
})

const latestComposition = computed(() => compositions.value[0] || null)

function composeBadges(c) {
  const list = []
  if (c?.isPartial) list.push({ text: '部分成片', cls: 'bg-warn/15 text-warn', tip: '合成时有段未出片，这条文件不是完整一集' })
  if (c?.outdatedCount > 0) {
    const labels = c.outdatedLabels || []
    list.push({
      text: labels.length && labels.length <= 2 ? `含旧版段（${labels.join('、')}）` : `含 ${c.outdatedCount} 个旧版段`,
      cls: 'bg-danger/15 text-danger',
      tip: `这些段在本成片生成后已重出/变更：${labels.join('、')}。该文件里仍是旧版画面，需重新合成才会更新。`,
    })
  }
  return list
}

function previewComposition(c) {
  if (!c?.url) return
  let params = {}
  try { params = JSON.parse(c.params_json || '{}') || {} } catch { params = {} }
  composeResult.value = {
    composeId: c.id,
    url: c.url,
    fromHistory: true,
    createdAtText: formatComposeTime(c.created_at),
    segmentCount: c.hasVersionSnapshot ? c.segmentCount : null,
    shotCount: c.shotCount ?? null,
    totalSeconds: c.total_seconds,
    bgmUsed: c.bgmUsed || params.bgm || '',
    isPartial: c.isPartial,
    missingShots: c.missingShotsAtCompose || [],
    staleShots: [],
    qualityAlerts: [],
    outdatedLabels: c.outdatedLabels || [],
    finalQc: null,
  }
}

const composeMetaText = computed(() => {
  const r = composeResult.value
  if (!r) return ''
  const segPart = r.segmentCount != null ? `${r.segmentCount} 段` : ''
  const cutPart = r.shotCount != null ? `共 ${r.shotCount} 镜` : ''
  const countPart = [segPart, cutPart].filter(Boolean).join(' / ')
  const modePart = r.fromHistory ? (r.createdAtText || '') : (r.fade ? '含软接续' : '硬切拼接')
  return [countPart, `${r.totalSeconds}s`, modePart, r.bgmUsed ? `BGM ${r.bgmUsed}` : '未加背景音乐'].filter(Boolean).join(' · ')
})

const composeWarnState = computed(() => {
  const r = composeResult.value
  if (!r) return { warn: false, lines: [] }
  const missing = r.missingShots || []
  const stale = r.staleShots || []
  const outdated = r.outdatedLabels || []
  const qcAlerts = Number(r.finalQc?.alerts || 0)
  const lines = []
  if (missing.length) {
    lines.push(`缺段未拼入（非完整一集）：${missing.join('、')}${r.totalSegmentCount ? `；本次拼入 ${r.segmentCount}/${r.totalSegmentCount} 段` : ''}`)
  }
  if (outdated.length) {
    lines.push(`本成片生成后以下段已重出/变更（当前文件里仍是旧版画面，重新合成后才会更新）：${outdated.join('、')}`)
  }
  if (stale.length) lines.push(`与当前分镜内容不一致的段：${stale.slice(0, 10).join('、')}${stale.length > 10 ? ' …' : ''}`)
  if (qcAlerts) lines.push(`合成后技术验收 ${qcAlerts} 条提醒${r.finalQc?.messages?.length ? `：${r.finalQc.messages.join('；')}` : ''}`)
  if (!r.fromHistory && r.qualityAlerts?.length) lines.push(`另有 ${r.qualityAlerts.length} 条质检/看片状态提醒（已在确认合成时放行）`)
  return { warn: lines.length > 0 || r.isPartial === true, lines }
})

function closeComposeResult() {
  composeResult.value = null
}

// composeFilename 给「下载成片」按钮起可读文件名。
const composeFilename = computed(() => {
  const stamp = new Date()
  const s = `${stamp.getFullYear()}${String(stamp.getMonth() + 1).padStart(2, '0')}${String(stamp.getDate()).padStart(2, '0')}_${String(stamp.getHours()).padStart(2, '0')}${String(stamp.getMinutes()).padStart(2, '0')}`
  return `成片_${store.projectTitle || '项目'}_${s}.mp4`
})

function onGlobalKeydown(e) {
  if (e.key === 'Escape') {
    if (composeResult.value) closeComposeResult()
    else if (queueOpen.value) closeQueue()
    else if (playModal.value) closePlayer()
    else if (alertPanel.value) closeAlertPanel()
    else if (multiSelect.value) exitMultiSelect()
  }
}
onMounted(() => {
  window.addEventListener('keydown', onGlobalKeydown)
  store.loadAlerts()
  store.loadShotDurationLimits?.()
  loadCompositions()
  alertPoll = setInterval(() => {
    if (store.generatingVideoIds.length || store.systemAlertCount) store.loadAlerts()
  }, 8000)
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onGlobalKeydown)
  playVideoRef.value?.pause?.()
  if (alertPoll) { clearInterval(alertPoll); alertPoll = null }
  closeQueue()
})
</script>

<template>
  <div class="flex h-full w-full flex-col bg-bg-primary">
    <div
      v-if="attachedAlerts.length"
      class="flex shrink-0 items-start gap-3 border-b border-warn/25 bg-warn/[0.07] px-6 py-2.5"
    >
      <svg class="mt-px h-4 w-4 shrink-0 text-warn" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z" />
      </svg>
      <span class="min-w-0 flex-1 text-[12px] leading-relaxed text-warn">
        有 <b class="font-mono">{{ attachedAlerts.length }}</b> 个镜头存在待确认的制作问题{{ alertSourceSuffix }}。
        <span class="text-warn/75">点镜卡上的「告警」角标查看详情和处置。「处置」只表示已知悉，不会重跑生成；数据修复后的历史告警会自动归档。</span>
      </span>
      <button
        class="shrink-0 rounded-full border border-warn/40 px-2.5 py-0.5 text-micro text-warn transition hover:bg-warn/15"
        title="把当前这批告警全部标记为已处置（仅记录，不会重跑任何生成）"
        @click="dismissAllAlerts()"
      >全部处置</button>
      <button
        class="shrink-0 rounded-full border border-warn/40 px-2.5 py-0.5 text-micro text-warn transition hover:bg-warn/15"
        @click="store.loadAlerts()"
      >刷新</button>
    </div>

    <!-- 告警明细：点卡片上的「告警 N」角标展开，逐条读原因 + 逐条处置 -->
    <div
      v-if="alertPanel"
      class="flex shrink-0 items-start gap-3 border-b border-warn/20 bg-bg-secondary px-6 py-3"
    >
      <div class="min-w-0 flex-1">
        <div class="mb-2 flex items-center gap-2">
          <span class="text-[12px] font-medium text-text-primary">
            镜 {{ alertPanel.shotNumber }} 的告警明细
          </span>
          <span class="text-micro text-text-muted">
            {{ alertPanelItems.length }} 条未处置 · 处置只标记「已知悉」，不会重跑生成
          </span>
        </div>
        <div v-if="!alertPanelItems.length" class="text-micro text-text-muted">
          本镜告警已全部处置。
        </div>
        <ul v-else class="flex flex-col gap-1.5">
          <li
            v-for="a in alertPanelItems"
            :key="a.id"
            class="flex items-start gap-2.5 rounded-control border border-border/60 bg-bg-card px-3 py-2"
          >
            <span
              class="mt-px shrink-0 rounded-full px-1.5 py-px text-micro font-medium"
              :class="alertLevelStyle(a.level).chip"
            >{{ alertLevelStyle(a.level).label }}</span>
            <div class="min-w-0 flex-1">
              <div class="text-[12px] font-medium text-text-primary">
                {{ alertSourceLabel(a.source) }}
                <span v-if="Number(a.occurrences) > 1" class="font-mono text-text-muted" :title="`同一问题已发生 ${a.occurrences} 次（重复只计次，不重复提醒）`">×{{ a.occurrences }}</span>
              </div>
              <p class="mt-0.5 text-micro leading-relaxed text-text-secondary">{{ a.message }}</p>
              <p
                v-if="a.detail"
                class="mt-1 break-all rounded bg-bg-primary/60 px-1.5 py-1 font-mono text-[10px] leading-relaxed text-text-muted"
              >{{ a.detail }}</p>
            </div>
            <button
              v-if="alertRouteAction(a)"
              class="shrink-0 rounded-full border border-accent/50 px-2.5 py-0.5 text-micro font-medium text-accent transition hover:bg-accent hover:text-black"
              @click="$router.push(alertRouteAction(a).route)"
            >{{ alertRouteAction(a).label }}</button>
            <button
              class="shrink-0 rounded-full border border-border px-2 py-0.5 text-micro text-text-secondary transition hover:border-warn/40 hover:bg-warn/10 hover:text-warn"
              title="标记这一条为已处置"
              @click="dismissOneAlert(a)"
            >处置</button>
          </li>
        </ul>
      </div>
      <div class="flex shrink-0 flex-col items-end gap-1.5">
        <button
          class="rounded-full border border-border px-2.5 py-0.5 text-micro text-text-secondary transition hover:border-warn/40 hover:text-warn"
          @click="closeAlertPanel()"
        >关闭</button>
        <button
          v-if="alertPanelItems.length"
          class="rounded-full border border-warn/40 px-2.5 py-0.5 text-micro text-warn transition hover:bg-warn/15"
          @click="dismissShotAlerts({ id: alertPanel.shotId, shotNumber: alertPanel.shotNumber })"
        >本镜全部处置</button>
      </div>
    </div>

    <div class="shrink-0 border-b border-border/70 px-6 py-3.5">
      <div class="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <div class="flex min-w-0 flex-1 items-center gap-5">
          <h2 class="flex shrink-0 items-center gap-2.5 text-[15px] font-medium text-text-primary">
            短片创作
            <span
              v-if="allShots.length > 0 && shotVideoCount === allShots.length"
              class="inline-flex items-center gap-1 rounded-full bg-ok/15 px-2 py-0.5 text-micro font-medium text-ok"
            >
              <svg class="h-2.5 w-2.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="3" d="M5 13l4 4L19 7" /></svg>
              全部出片
            </span>
          </h2>

          <div class="flex min-w-0 items-center gap-3">
            <span
              class="shrink-0 font-mono text-[13px]"
              :title="`可播放 ${playableCount} 镜；本镜独立出片 ${shotVideoCount} 镜`"
            >
              <span class="font-medium text-text-primary">{{ playableCount }}</span><span class="text-text-muted">/{{ allShots.length }}</span>
            </span>
            <div class="h-1.5 w-[140px] shrink-0 overflow-hidden rounded-full bg-bg-hover">
              <div
                class="h-full rounded-full bg-accent transition-all duration-500"
                :style="{ width: generatedPercent + '%' }"
              ></div>
            </div>
            <span
              class="hidden shrink-0 font-mono text-micro text-text-muted sm:inline"
              title="全片预计时长"
            >{{ store.totalDuration }}s</span>
          </div>
        </div>

        <div class="flex shrink-0 flex-wrap items-center gap-2">
          <div
            class="flex h-8 items-center rounded-control border px-2.5"
            :class="!videoEngine.isDefault ? 'border-accent/40 bg-accent/10' : 'border-border bg-bg-card'"
            :title="`出片引擎：${videoEngine.label} · ${videoEngine.desc}`"
          >
            <select
              v-if="enginesReady"
              v-model="store.videoModel"
              class="cursor-pointer bg-transparent text-[12px] outline-none"
              :class="!videoEngine.isDefault ? 'text-accent' : 'text-text-primary'"
              title="切换出片引擎（所有出片入口共用；打斗镜头自动加载打斗增强）"
            >
              <option v-for="eng in VIDEO_ENGINES" :key="eng.value" :value="eng.value">
                {{ eng.label }}
              </option>
            </select>
            <span
              v-else
              class="cursor-default select-none text-[12px] text-text-muted"
              title="正在加载可用出片引擎"
            >引擎加载中…</span>
          </div>

          <div
            class="flex h-8 items-center rounded-control border px-2.5"
            :class="store.pipeline !== 'builtin' ? 'border-accent/40 bg-accent/10' : 'border-border bg-bg-card'"
            :title="`出片文稿管线（与出片引擎独立）：${currentPipeline.label} · ${currentPipeline.desc}`"
          >
            <select
              v-if="pipelinesReady"
              v-model="store.pipeline"
              class="cursor-pointer bg-transparent text-[12px] outline-none"
              :class="store.pipeline !== 'builtin' ? 'text-accent' : 'text-text-primary'"
              title="切换出片文稿管线（与出片引擎独立）：出片说明的写法。标准编译是现行的稳定写法；智能增强让官方 AI 先读懂你的整段剧本、参考图和角色音色，重写出片说明（英文结构稿）再出片——更懂你的意图，但还在实验。AI 理解按用量另计费，出片费用不变，随时可切回标准。"
            >
              <option
                v-for="p in PROMPT_PIPELINES"
                :key="p.value"
                :value="p.value"
                :disabled="!p.enabled"
                :title="p.enabled ? p.desc : `未开启：${p.reason || '需在后端配置 Context-IR（联系管理员）'}`"
              >
                {{ p.label }}{{ p.enabled ? '' : '（未开启）' }}
              </option>
            </select>
            <span
              v-else
              class="cursor-default select-none text-[12px] text-text-muted"
              title="正在加载可用出片文稿管线"
            >管线加载中…</span>
          </div>

          <div class="relative">
            <button
              class="relative flex h-8 w-8 items-center justify-center rounded-control border transition"
              :class="queueOpen
                ? 'border-border-light bg-bg-hover text-text-primary'
                : 'border-border bg-bg-card text-text-secondary hover:border-border-light hover:bg-bg-hover hover:text-text-primary'"
              title="查看出片任务队列（排队/执行/取消）"
              @click="queueOpen ? closeQueue() : openQueue()"
            >
              <svg class="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 6h16M4 10h16M4 14h10M4 18h10" /></svg>
              <span
                v-if="store.generatingVideoIds.length"
                class="absolute right-[5px] top-[5px] h-1.5 w-1.5 rounded-full bg-info"
                title="有出片任务进行中"
              ></span>
            </button>
          </div>

          <div ref="settingsRef" class="relative">
            <button
              class="relative flex h-8 w-8 items-center justify-center rounded-control border transition"
              :class="settingsOpen
                ? 'border-border-light bg-bg-hover text-text-primary'
                : 'border-border bg-bg-card text-text-secondary hover:border-border-light hover:bg-bg-hover hover:text-text-primary'"
              title="出片设置：画面比例 / 背景音乐"
              @click="settingsOpen = !settingsOpen"
            >
              <svg class="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" /><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" /></svg>
              <span
                v-if="selectedBgm"
                class="absolute right-[5px] top-[5px] h-1.5 w-1.5 rounded-full bg-accent"
                title="已配置：背景音乐"
              ></span>
            </button>

            <div
              v-if="settingsOpen"
              class="absolute right-0 top-[calc(100%+6px)] z-40 w-[320px] overflow-hidden rounded-panel border border-border bg-bg-card shadow-pop animate-fade-up"
            >
              <div class="divide-y divide-border/60">
                <div class="flex min-h-[44px] items-center justify-between gap-3 px-3.5">
                  <span class="text-[12px] text-text-secondary">画面比例</span>
                  <span
                    class="rounded-full bg-bg-secondary px-2.5 py-0.5 font-mono text-micro text-text-secondary"
                    :title="`项目级设置（在剧集页顶部修改）：出片统一 ${ratioShort}，与分镜图参考一致`"
                  >{{ ratioShort }}</span>
                </div>
                <div class="flex min-h-[44px] items-center justify-between gap-3 px-3.5">
                  <span class="text-[12px] text-text-secondary">背景音乐</span>
                  <div class="flex items-center gap-1.5">
                    <select
                      v-model="selectedBgm"
                      class="h-7 max-w-[160px] rounded-control border border-border bg-bg-secondary px-2 text-micro text-text-secondary outline-none transition hover:border-border-light"
                      title="选择已上传的背景音乐（支持 mp3 / wav / m4a 等音频格式）"
                    >
                      <option value="">无 BGM</option>
                      <option v-for="f in bgmFiles" :key="f" :value="f">{{ f }}</option>
                    </select>
                    <button
                      class="flex h-7 w-7 shrink-0 items-center justify-center rounded-control border border-border text-text-muted transition hover:border-border-light hover:text-text-primary"
                      title="刷新 BGM 列表"
                      @click="loadBgmList"
                    >
                      <svg class="h-3 w-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" /></svg>
                    </button>
                  </div>
                </div>
                <button
                  class="flex min-h-[44px] w-full items-center justify-between gap-3 px-3.5 text-left transition hover:bg-bg-hover"
                  title="逐段配曲：每一段选一首曲子或留空静默，进出点按段边界自动对齐"
                  @click="showSegmentMusic = true; settingsOpen = false"
                >
                  <span class="text-[12px] text-text-secondary">按段落铺音乐</span>
                  <span class="text-[10px] text-text-muted">逐段配曲 / 可静默 →</span>
                </button>
              </div>

              <div class="border-t border-border/60 bg-bg-secondary/50 px-3.5 py-2 text-micro leading-relaxed text-text-muted">
                <div>当前引擎 {{ videoEngine.label }}（{{ videoEngine.desc }}），{{ engineCostText(videoEngine) }}</div>
                <div>文稿管线 {{ currentPipeline.label }}（{{ currentPipeline.desc }}）{{ currentPipeline.value === 'ctxir' ? '——AI 理解按 token 用量另计费，约 1~5 分钟，随时可切回标准编译' : currentPipeline.value === 'sixseg' ? '——按文本模型 token 计费，预检不重复调用，随时可切回标准编译' : '' }}</div>
              </div>
            </div>
          </div>

          <span class="mx-0.5 h-4 w-px bg-border"></span>

          <button
            class="flex h-8 items-center gap-1.5 rounded-control border px-3 text-[12px] transition disabled:cursor-not-allowed disabled:opacity-40"
            :class="composing
              ? 'border-accent/40 bg-accent/10 text-accent'
              : 'border-border bg-bg-card text-text-secondary hover:border-border-light hover:bg-bg-hover hover:text-text-primary'"
            :disabled="composing"
            title="把已生成的镜头合成为一部完整短片"
            @click="handleCompose"
          >
            <svg v-if="!composing" class="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7" /></svg>
            <svg v-else class="h-3.5 w-3.5 animate-spin" fill="none" viewBox="0 0 24 24"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"></path></svg>
            {{ composing ? '合成中...' : '保存至成片' }}
          </button>

          <button
            class="flex h-8 items-center gap-2 rounded-control bg-accent px-4 text-[12px] font-medium text-black transition hover:bg-accent-hover disabled:cursor-wait disabled:opacity-70"
            :disabled="batchPrechecking"
            :title="batchPrechecking
              ? '正在预检各段的出片条件（含编译期翻译，可能需要几十秒到几分钟），完成后弹出确认'
              : store.generatingVideoIds.length
                ? `有 ${store.generatingVideoIds.length} 个任务进行中——再点批量会跳过它们，只补未出片的段`
                : '为所有未出片的段批量生成视频（多切段按段出片，段内切点包含在成片内）'"
            @click="generateAllVideos"
          >
            <svg v-if="batchPrechecking" class="h-3.5 w-3.5 animate-spin" fill="none" viewBox="0 0 24 24"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"></path></svg>
            <svg v-else class="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M14.752 11.168l-3.197-2.132A1 1 0 0010 9.87v4.263a1 1 0 001.555.832l3.197-2.132a1 1 0 000-1.664z" /><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
            {{ batchPrechecking ? '预检中…' : '批量生成短片' }}
            <span
              v-if="store.generatingVideoIds.length"
              class="rounded-full bg-black/20 px-1.5 font-mono text-micro"
              :title="`${store.generatingVideoIds.length} 个任务排队/执行中`"
            >{{ store.generatingVideoIds.length }}</span>
          </button>
        </div>
      </div>


    </div>

    <div v-if="composeResult" class="shrink-0 px-6 pt-3">
      <div class="overflow-hidden rounded-card border bg-bg-card shadow-card" :class="composeWarnState.warn ? 'border-warn/40' : 'border-accent/30'">
        <div class="flex items-center justify-between gap-3 border-b px-4 py-2.5" :class="composeWarnState.warn ? 'border-warn/20 bg-warn/[0.06]' : 'border-border bg-accent/[0.06]'">
          <div class="flex min-w-0 items-center gap-2.5">
            <span
              class="flex h-5 w-5 shrink-0 items-center justify-center rounded-full"
              :class="composeWarnState.warn ? 'bg-warn/20 text-warn' : 'bg-accent/20 text-accent'"
            >
              <svg v-if="!composeWarnState.warn" class="h-3 w-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="3" d="M5 13l4 4L19 7" /></svg>
              <span v-else class="text-[12px] font-bold leading-none">!</span>
            </span>
            <span class="shrink-0 text-[13px] font-medium text-text-primary">
              {{ composeResult.fromHistory ? '成片记录回看' : (composeResult.missingShots?.length ? '部分成片已合成（非完整一集）' : (composeWarnState.warn ? '成片已生成（有提醒）' : '成片已合成')) }}
            </span>
            <span class="truncate rounded-full bg-bg-secondary px-2.5 py-0.5 font-mono text-micro text-text-secondary">
              {{ composeMetaText }}
            </span>
          </div>
          <button
            class="flex h-7 w-7 shrink-0 items-center justify-center rounded-control border border-border text-text-muted transition hover:border-danger/40 hover:bg-danger/10 hover:text-danger"
            title="关闭预览（文件仍保留在下方「成片记录」中）"
            @click="closeComposeResult"
          >
            <svg class="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" /></svg>
          </button>
        </div>
        <div
          v-if="composeWarnState.lines.length"
          class="space-y-1 border-b border-warn/20 bg-warn/[0.04] px-4 py-2 text-[11px] leading-relaxed text-warn"
        >
          <p v-for="(line, i) in composeWarnState.lines" :key="i">{{ line }}</p>
        </div>
        <div class="flex justify-center bg-black">
          <video :src="composeResult.url" controls class="max-h-[62vh] w-full object-contain" />
        </div>
        <div class="flex items-center justify-between gap-3 border-t border-border px-4 py-2.5">
          <span class="text-micro text-text-muted">{{ composeMetaText }}</span>
          <a
            :href="composeResult.url"
            :download="composeFilename"
            class="flex h-8 shrink-0 items-center gap-1.5 rounded-control bg-accent px-3.5 text-[12px] font-medium text-black transition hover:bg-accent-hover"
          >
            <svg class="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" /></svg>
            下载成片
          </a>
        </div>
      </div>
    </div>

    <div v-if="compositions.length" class="shrink-0 px-6 pt-3">
      <div class="overflow-hidden rounded-card border border-border bg-bg-card">
        <div class="flex flex-wrap items-center justify-between gap-2 px-4 py-2">
          <div class="flex min-w-0 flex-wrap items-center gap-2 text-[12px]">
            <span class="shrink-0 font-medium text-text-primary">成片记录</span>
            <span class="rounded-full bg-bg-secondary px-2 py-0.5 font-mono text-micro text-text-muted">{{ compositions.length }}</span>
            <template v-if="latestComposition">
              <span class="text-micro text-text-muted">最新 {{ formatComposeTime(latestComposition.created_at) }} · {{ latestComposition.total_seconds }}s</span>
              <span
                v-for="b in composeBadges(latestComposition)"
                :key="b.text"
                :class="b.cls"
                :title="b.tip"
                class="rounded-full px-2 py-0.5 text-micro"
              >{{ b.text }}</span>
            </template>
            <span v-if="compositionsLoading" class="text-micro text-text-muted">刷新中…</span>
          </div>
          <div class="flex shrink-0 items-center gap-2 text-[12px]">
            <button
              v-if="latestComposition"
              class="rounded-control border border-border px-2.5 py-1 text-micro text-text-secondary transition hover:border-border-light hover:text-text-primary"
              @click="previewComposition(latestComposition)"
            >预览最新</button>
            <a
              v-if="latestComposition"
              :href="latestComposition.url"
              :download="composeFilename"
              class="rounded-control border border-accent/40 bg-accent/10 px-2.5 py-1 text-micro text-accent transition hover:bg-accent/20"
            >下载最新</a>
            <button
              class="rounded-control border border-border px-2.5 py-1 text-micro text-text-secondary transition hover:border-border-light hover:text-text-primary"
              @click="compositionsExpanded = !compositionsExpanded"
            >{{ compositionsExpanded ? '收起' : '全部记录' }}</button>
            <button
              class="rounded-control px-1.5 py-1 text-micro text-text-muted transition hover:text-text-primary"
              title="刷新成片记录及段版本核对"
              @click="loadCompositions"
            >刷新</button>
          </div>
        </div>
        <div v-if="compositionsExpanded" class="max-h-64 overflow-y-auto border-t border-border divide-y divide-border/60">
          <div v-for="c in compositions" :key="c.id" class="flex flex-wrap items-center justify-between gap-2 px-4 py-2 text-[12px]">
            <div class="flex min-w-0 flex-wrap items-center gap-2">
              <span class="font-mono text-micro text-text-secondary">{{ formatComposeTime(c.created_at) }}</span>
              <span class="text-micro text-text-muted">{{ c.total_seconds }}s</span>
              <span
                v-if="c.segmentCount && c.shotCount"
                class="text-micro text-text-muted"
              >{{ c.segmentCount }} 段 / {{ c.shotCount }} 镜</span>
              <span
                v-for="b in composeBadges(c)"
                :key="b.text"
                :class="b.cls"
                :title="b.tip"
                class="rounded-full px-2 py-0.5 text-micro"
              >{{ b.text }}</span>
              <span v-if="!c.hasVersionSnapshot" class="text-micro text-text-muted" title="早期记录未存逐段版本快照，过时核对按文件生成时间判定">历史记录</span>
            </div>
            <div class="flex shrink-0 items-center gap-2">
              <button
                class="rounded-control border border-border px-2.5 py-1 text-micro text-text-secondary transition hover:border-border-light hover:text-text-primary"
                @click="previewComposition(c)"
              >预览</button>
              <a
                :href="c.url"
                :download="composeFilename"
                class="rounded-control border border-border px-2.5 py-1 text-micro text-text-secondary transition hover:border-border-light hover:text-text-primary"
              >下载</a>
            </div>
          </div>
        </div>
      </div>
    </div>


    <div class="flex-1 overflow-y-auto px-6 py-4">
      <div v-if="allShots.length === 0" class="flex h-full flex-col items-center justify-center gap-4">
        <div class="flex h-16 w-16 items-center justify-center rounded-panel border border-dashed border-border-strong/60 bg-bg-secondary/60">
          <svg class="h-7 w-7 text-text-muted" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M15 10l4.553-2.276A1 1 0 0121 8.618v6.764a1 1 0 01-1.447.894L15 14M5 18h8a2 2 0 002-2V8a2 2 0 00-2-2H5a2 2 0 00-2 2v8a2 2 0 002 2z" />
          </svg>
        </div>
        <div class="text-center">
          <p class="text-[13px] text-text-secondary">暂无镜头</p>
          <p class="mt-1 text-[12px] text-text-muted">请先在分镜页完成分镜脚本</p>
        </div>
      </div>

      <template v-else>
      <div class="mb-4 flex flex-wrap items-center gap-2">
        <div class="flex items-center gap-0.5 rounded-full bg-bg-card p-1">
          <button
            v-for="f in shotFilterChips"
            :key="f.key"
            class="flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[12px] transition"
            :class="[
              shotFilter === f.key ? f.activeClass : 'text-text-secondary hover:bg-bg-hover/60 hover:text-text-primary',
              f.n === 0 && shotFilter !== f.key ? 'opacity-45' : '',
            ]"
            :title="f.tip"
            @click="shotFilter = f.key"
          >
            {{ f.label }}
            <span class="font-mono text-micro opacity-70">{{ f.n }}</span>
          </button>
        </div>

        <div class="ml-auto flex flex-wrap items-center gap-3">
          <div class="flex items-center gap-1">
            <button
              class="flex h-7 items-center gap-1.5 rounded-control px-2.5 text-micro transition disabled:cursor-not-allowed disabled:opacity-40"
              :class="multiSelect
                ? 'bg-accent/15 text-accent hover:bg-accent/25'
                : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary'"
              :disabled="!playableCount"
              :title="multiSelect ? '退出多选（也可按 Esc）' : '进入多选，勾选多个镜头批量删除成片'"
              @click="toggleMultiSelect"
            >
              <svg class="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 3v2m6-2v2M9 19v2m6-2v2M5 9H3m2 6H3m18-6h-2m2 6h-2M7 19h10a2 2 0 002-2V7a2 2 0 00-2-2H7a2 2 0 00-2 2v10a2 2 0 002 2zM9 9h6v6H9V9z" /></svg>
              {{ multiSelect ? '多选中' : '多选' }}
            </button>
            <button
              class="flex h-7 items-center gap-1.5 rounded-control px-2.5 text-micro text-text-secondary transition hover:bg-bg-hover hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40"
              :disabled="!playList.length"
              title="按顺序连续播放所有已生成镜头"
              @click="openPlayer"
            >
              <svg class="h-3.5 w-3.5" fill="currentColor" viewBox="0 0 24 24"><path d="M8 5v14l11-7z" /></svg>
              连续播放
            </button>
          </div>

          <span class="h-4 w-px bg-border"></span>

          <div class="flex items-center gap-2">
            <span class="text-micro text-text-muted">视图</span>
            <div class="flex items-center gap-0.5 rounded-full bg-bg-card p-1">
              <button
                v-for="ly in PREVIEW_LAYOUTS"
                :key="ly.key"
                class="flex items-center gap-1.5 rounded-full px-3 py-1.5 text-micro transition"
                :class="previewLayout === ly.key
                  ? 'bg-accent/15 font-medium text-accent'
                  : 'text-text-secondary hover:bg-bg-hover/60 hover:text-text-primary'"
                :title="ly.tip"
                @click="previewLayout = ly.key"
              >
                <svg v-if="ly.key === 'grid'" class="h-3 w-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 5h6v6H4zM14 5h6v6h-6zM4 15h6v6H4zM14 15h6v6h-6z" />
                </svg>
                <svg v-else class="h-3 w-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 6h4v12H4zM12 7h8M12 12h8M12 17h8" />
                </svg>
                {{ ly.label }}
              </button>
            </div>
          </div>

          <div class="flex items-center gap-2">
            <span class="text-micro text-text-muted">{{ sizeGroupLabel }}</span>
            <div class="flex items-center gap-0.5 rounded-full bg-bg-card p-1">
              <button
                v-for="sz in PREVIEW_SIZES"
                :key="sz.key"
                class="rounded-full px-3 py-1.5 text-micro transition"
                :class="previewSize === sz.key
                  ? 'bg-accent/15 font-medium text-accent'
                  : 'text-text-secondary hover:bg-bg-hover/60 hover:text-text-primary'"
                :title="sizeTip(sz.key)"
                @click="previewSize = sz.key"
              >{{ sz.label }}</button>
            </div>
          </div>
        </div>
      </div>

      <div
        v-if="visibleShots.length === 0"
        class="flex flex-col items-center justify-center gap-3 py-24"
      >
        <div class="flex h-12 w-12 items-center justify-center rounded-full bg-bg-card">
          <svg class="h-5 w-5 text-text-muted" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M3 4a1 1 0 011-1h16a1 1 0 011 1v2.586a1 1 0 01-.293.707l-6.414 6.414a1 1 0 00-.293.707V17l-4 4v-6.586a1 1 0 00-.293-.707L3.293 7.293A1 1 0 013 6.586V4z" />
          </svg>
        </div>
        <p class="text-[13px] text-text-secondary">当前筛选下没有镜头</p>
        <button
          class="h-8 rounded-control border border-border px-4 text-[12px] text-text-secondary transition hover:border-border-light hover:text-text-primary"
          @click="shotFilter = 'all'"
        >查看全部 {{ filterCounts.all }} 镜</button>
      </div>

      <div v-else class="grid gap-3" :class="previewCols" :style="gridStyle">
        <div
          v-for="shot in visibleShots"
          :key="shot.id"
          :data-segment-id="shot.segmentId || ''"
          class="group relative flex overflow-hidden rounded-panel border bg-bg-card transition-all duration-200"
          :class="[
            isList ? 'flex-row items-stretch gap-3 p-2' : 'flex-col',
            'border-border/50 shadow-card hover:border-border/90 hover:shadow-card-hover',
            selectedSet.has(shot.id) ? 'border-accent/60 ring-2 ring-inset ring-accent/45' : '',
            highlightSegId != null && highlightSegId === (shot.segmentId ?? null) ? 'ring-2 ring-accent ring-offset-2 ring-offset-bg-primary' : '',
          ]"
          @click="onCardClick(shot)"
        >
          <div
            class="relative shrink-0 overflow-hidden bg-black"
            :style="previewBoxStyle"
            :class="[
              isList ? 'rounded-control ring-1 ring-inset ring-white/[0.07]' : '',
              isSelectable(shot) ? 'cursor-pointer' : '',
            ]"
          >
            <video
              v-if="displayVideoUrl(shot)"
              :src="displayVideoUrl(shot)"
              class="h-full w-full object-cover"
              muted
              loop
              preload="auto"
              @mouseenter="previewSeekPlay($event)"
              @mouseleave="$event.target.pause()"
            />
            <div v-else class="flex h-full w-full flex-col items-center justify-center gap-2 bg-bg-secondary">
              <span class="flex h-10 w-10 items-center justify-center rounded-full border border-dashed border-border-strong/70">
                <svg class="h-4 w-4 text-text-muted" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M15 10l4.553-2.276A1 1 0 0121 8.618v6.764a1 1 0 01-1.447.894L15 14M5 18h8a2 2 0 002-2V8a2 2 0 00-2-2H5a2 2 0 00-2 2v8a2 2 0 002 2z" />
                </svg>
              </span>
              <span class="text-micro text-text-muted">未出片</span>
            </div>

            <div v-if="!isList" class="pointer-events-none absolute inset-x-0 top-0 z-[4] h-16 bg-gradient-to-b from-black/55 to-transparent"></div>

            <div
              v-if="hasDisplayVideo(shot) && !store.generatingVideoIds.includes(shot.id)"
              class="pointer-events-none absolute inset-0 z-[5] flex items-center justify-center bg-black/25 opacity-0 transition group-hover:opacity-100"
            >
              <span class="flex h-11 w-11 items-center justify-center rounded-full bg-white/15 text-white ring-1 ring-inset ring-white/25 backdrop-blur-md">
                <svg class="ml-0.5 h-4 w-4" fill="currentColor" viewBox="0 0 24 24"><path d="M8 5v14l11-7z" /></svg>
              </span>
            </div>

            <div
              v-if="store.generatingVideoIds.includes(shot.id)"
              class="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2.5 bg-black/80 backdrop-blur-sm"
            >
              <div class="h-8 w-8 animate-spin rounded-full border-2 border-border border-t-accent"></div>
              <span class="text-[12px] font-medium text-white">出片中...</span>
              <span v-if="!isList" class="text-micro text-text-muted">约 3~15 分钟</span>
            </div>

            <button
              v-if="multiSelect && isSelectable(shot)"
              class="absolute bottom-2 left-2 z-[7] flex h-6 w-6 items-center justify-center rounded-full border transition"
              :class="selectedSet.has(shot.id)
                ? 'border-accent bg-accent text-black'
                : 'border-white/50 bg-black/55 text-transparent hover:border-white/90'"
              :title="selectedSet.has(shot.id) ? '取消选择' : '选择此镜'"
              @click.stop="toggleShotSelect(shot.id)"
            >
              <svg class="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="3" d="M5 13l4 4L19 7" /></svg>
            </button>

            <div
              v-if="!isList"
              class="absolute bottom-2 right-2 rounded-full bg-black/60 px-2 py-0.5 font-mono text-micro text-white backdrop-blur-sm"
            >
              {{ segInfoOf(shot)?.durationSum ?? shot.duration }}s
            </div>
          </div>

          <div
            :class="isList
              ? 'flex min-w-0 flex-1 flex-col justify-between gap-2'
              : 'flex items-center justify-between gap-1.5 px-2 py-1.5'"
          >
            <div class="flex min-w-0 items-center gap-1.5">
              <span
                v-if="segInfoOf(shot)?.cuts > 1"
                class="shrink-0 rounded-full bg-accent/15 px-1.5 py-px font-mono text-[11px] font-semibold text-accent"
                :title="`一次生成的一条成片：包含 ${segInfoOf(shot).cuts} 个镜头，镜头之间的切换已剪在视频里（段号 ${segInfoOf(shot).segmentNumber ?? '—'}）`"
              >{{ segInfoOf(shot).segmentNumber != null ? `段 ${segInfoOf(shot).segmentNumber}` : '多镜一段' }}</span>
              <span class="truncate font-mono text-[12px] font-medium text-text-primary">{{ shot.shotNumber || shot.displayId || shot.id }}</span>
              <span v-if="shot.isCombat" class="shrink-0 rounded-full bg-info/15 px-1.5 py-px text-micro text-info">武戏</span>
              <span
                v-if="segInfoOf(shot)?.cuts > 1"
                class="shrink-0 rounded-full bg-accent/15 px-1.5 py-px text-micro text-accent"
                :title="`这条成片里包含 ${segInfoOf(shot).cuts} 个镜头，切换已剪好（一次生成 · 一次计费）`"
              >内含 {{ segInfoOf(shot).cuts }} 镜</span>
              <span v-if="isList" class="shrink-0 font-mono text-micro text-text-muted">{{ segInfoOf(shot)?.durationSum ?? shot.duration }}s</span>
            </div>
            <div :class="isList ? 'flex min-w-0 flex-wrap items-center gap-1.5' : ''">
              <div
                :class="isList
                  ? 'flex flex-wrap items-center gap-1'
                  : 'absolute right-2 top-2 z-[6] flex max-w-[calc(100%-16px)] flex-col items-end gap-1'"
              >
                <span
                  v-if="shot.videoStale"
                  class="flex h-5 items-center rounded-full bg-warn-dim/20 px-2 text-micro font-medium text-warn"
                  title="镜头内容或段级声景/配乐改过之后，当前成片已过时——建议重出（重出按 RunningHub 计费）"
                >
                  <span class="h-1.5 w-1.5 shrink-0 rounded-full bg-warn"></span>
                  成片过时
                </span>
                <span
                  v-if="hasDisplayVideo(shot)"
                  class="flex h-5 items-center gap-1 rounded-full bg-black/65 px-2 text-micro font-medium text-white ring-1 ring-inset ring-white/15 backdrop-blur-sm"
                >
                  <span class="h-1.5 w-1.5 shrink-0 rounded-full bg-ok"></span>
                  {{ shot.videoReviewStatus === 'accepted' ? '已接受' : shot.videoReviewStatus === 'needs_review' ? '输入变化待复核' : shot.videoReviewStatus === 'rejected' ? '需修复' : '已生成待看片' }}
                </span>
                <button v-if="hasDisplayVideo(shot) && shot.segmentId" class="pointer-events-auto rounded-btn bg-accent/90 px-2 py-1 text-micro text-white" @click.stop="reviewingSegment = shot.segmentId">看片接受</button>
                <button
                  v-if="shotBadges(shot).total"
                  :title="`${alertsTip(shot)}\n\n点击可逐条处置`"
                  class="flex h-5 items-center gap-1 rounded-full px-2 text-micro font-medium text-white transition"
                  :class="shotBadges(shot).errs ? 'bg-danger' : 'bg-warn-dim'"
                  @click.stop="openShotAlertList(shot)"
                >
                  <svg class="h-3 w-3 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" /></svg>
                  告警 {{ shotBadges(shot).total }}
                </button>
              </div>
            </div>
            <div
              :class="isList
                ? 'flex w-full items-center justify-end gap-1'
                : 'flex shrink-0 items-center gap-1'"
            >
              <select
                :value="pipelinePickOf(shot)"
                class="h-6 shrink-0 cursor-pointer rounded-control border bg-transparent px-1 text-micro outline-none"
                :class="pipelinePickOf(shot) !== 'builtin' ? 'border-accent/40 text-accent' : 'border-border text-text-muted'"
                title="这一段出片的文稿写法（仅影响本段这一次；顶部下拉是全局默认）。智能增强=官方 AI 读懂整段剧本、参考图与音色后重写出片说明，按 token 用量另计费，约 1~5 分钟。"
                @change="pipelinePick[pipelineKeyOf(shot)] = $event.target.value"
                @click.stop
              >
                <option
                  v-for="p in PROMPT_PIPELINES"
                  :key="p.value"
                  :value="p.value"
                  :disabled="!p.enabled"
                >
                  {{ p.short || p.label }}{{ p.enabled ? '' : '（未开启）' }}
                </option>
              </select>
              <button
                v-if="!hasDisplayVideo(shot)"
                class="h-6 shrink-0 rounded-control border border-accent/40 bg-accent/10 px-2 text-micro text-accent transition hover:bg-accent/20 disabled:cursor-not-allowed disabled:opacity-40"
                :disabled="store.generatingVideoIds.includes(shot.id)"
                @click.stop="generateSingle(shot.id)"
              >
                {{ store.generatingVideoIds.includes(shot.id) ? '出片中' : '出片' }}
              </button>
              <button
                v-else
                class="h-6 shrink-0 rounded-control border border-border px-2 text-micro text-text-secondary transition hover:border-border-light hover:bg-bg-hover hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40"
                :disabled="store.generatingVideoIds.includes(shot.id)"
                @click.stop="generateSingle(shot.id)"
              >重出</button>

              <button
                v-if="hasDisplayVideo(shot)"
                class="h-6 shrink-0 rounded-control px-2 text-micro text-text-muted transition hover:bg-danger/10 hover:text-danger disabled:cursor-not-allowed disabled:opacity-40"
                :disabled="store.generatingVideoIds.includes(shot.id) || deleting"
                title="删除成片（段是生成单元，多切段会整段删除，段内镜头一并退回未出片）"
                @click.stop="deleteSingleShotVideo(shot)"
              >删除</button>
            </div>
          </div>
        </div>
      </div>
      </template>
    </div>


    <Teleport to="body">
      <div
        v-if="multiSelect"
        class="fixed bottom-6 left-1/2 z-[70] flex max-w-[calc(100vw-48px)] -translate-x-1/2 flex-wrap items-center gap-2 rounded-panel border border-border bg-bg-card px-4 py-2.5 shadow-pop animate-fade-up"
      >
        <span class="pl-1 text-[12px] text-text-secondary">
          已选 <b class="font-mono text-text-primary">{{ selectedCount }}</b> 个
        </span>
        <span class="h-4 w-px bg-border"></span>
        <button
          class="h-8 rounded-control px-3 text-[12px] text-text-secondary transition hover:bg-bg-hover hover:text-text-primary"
          title="选中当前筛选下所有已出片、且未在出片的镜头"
          @click="selectAllVisible"
        >全选当前筛选</button>
        <button
          class="h-8 rounded-control px-3 text-[12px] text-text-secondary transition hover:bg-bg-hover hover:text-text-primary"
          title="在当前筛选范围内反选"
          @click="invertVisible"
        >反选</button>
        <button
          class="flex h-8 items-center gap-1.5 rounded-control border border-danger/40 bg-danger/10 px-3 text-[12px] font-medium text-danger transition hover:bg-danger/20 disabled:cursor-not-allowed disabled:opacity-40"
          :disabled="!selectedCount || deleting"
          title="删除选中镜头的成片（文件移入服务端回收站，可手工找回）"
          @click="deleteSelectedShotVideos"
        >
          <svg v-if="!deleting" class="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" /></svg>
          <svg v-else class="h-3.5 w-3.5 animate-spin" fill="none" viewBox="0 0 24 24"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"></path></svg>
          {{ deleting ? '删除中...' : '删除选中视频' }}
        </button>
        <button
          class="h-8 rounded-control px-3 text-[12px] text-text-muted transition hover:bg-bg-hover hover:text-text-primary"
          title="退出多选（也可按 Esc）"
          @click="exitMultiSelect"
        >退出多选</button>
      </div>
    </Teleport>

    <Teleport to="body">
      <!-- U3：出片任务队列面板（3 秒自动刷新，排队/执行中可取消） -->
      <div
        v-if="queueOpen"
        class="fixed inset-0 z-[80] flex items-center justify-center bg-black/60 p-6 backdrop-blur-sm"
        @click.self="closeQueue"
      >
        <div class="flex max-h-[80vh] w-full max-w-[560px] flex-col overflow-hidden rounded-shell border border-border bg-bg-card shadow-pop">
          <div class="flex shrink-0 items-center justify-between gap-3 border-b border-border px-4 py-2.5">
            <div class="flex min-w-0 items-center gap-2.5">
              <span class="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-info/20 text-info">
                <svg class="h-3 w-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 6h16M4 10h16M4 14h10M4 18h10" /></svg>
              </span>
              <div class="min-w-0">
                <div class="flex items-center gap-2">
                  <span class="text-[13px] font-medium text-text-primary">出片任务队列</span>
                  <span class="rounded-full bg-bg-secondary px-2 py-0.5 font-mono text-micro text-text-secondary">{{ activeJobCount }} 个进行中</span>
                </div>
                <div class="mt-0.5 text-micro text-text-muted">每 3 秒自动刷新 · 串行执行（一次一个，按提交顺序）</div>
              </div>
            </div>
            <div class="flex shrink-0 items-center gap-1.5">
              <button
                class="rounded-control border border-border px-2 py-1 text-micro text-text-secondary transition hover:border-border-light hover:text-text-primary"
                title="立即刷新队列"
                @click="loadQueue"
              >刷新</button>
              <button
                class="rounded-control border border-border px-2 py-1 text-micro text-text-secondary transition hover:border-border-light hover:text-text-primary"
                @click="closeQueue"
              >关闭</button>
            </div>
          </div>

          <div class="min-h-0 flex-1 overflow-y-auto">
            <div v-if="!queueJobs.length" class="flex h-24 items-center justify-center text-micro text-text-muted">
              暂无出片任务记录
            </div>
            <div v-else class="divide-y divide-border/60">
              <div
                v-for="job in queueJobs"
                :key="job.id"
                class="flex items-center gap-3 px-4 py-2.5"
              >
                <div class="min-w-0 flex-1">
                  <div class="flex items-center gap-2">
                    <span class="font-mono text-[12px] font-medium text-text-primary">镜 {{ jobShotNumber(job) }}</span>
                    <span class="rounded-tag bg-bg-secondary px-1.5 py-0.5 text-micro text-text-secondary">{{ jobEngineLabel(job) }}</span>
                    <span
                      class="rounded-tag px-1.5 py-0.5 text-micro"
                      :class="jobPipelineLabel(job) === '增强' ? 'bg-accent/15 text-accent' : 'bg-bg-secondary text-text-secondary'"
                      :title="jobPipelineLabel(job) === '增强' ? '智能增强（实验）：AI 读懂整段剧本后重写的英文结构稿' : '标准编译：平台现行编译链路'"
                    >{{ jobPipelineLabel(job) }}</span>
                    <span class="text-micro font-medium" :class="jobStatusTone(job.status)">{{ jobStatusLabel(job.status) }}</span>
                  </div>
                  <div class="mt-0.5 truncate text-micro text-text-muted" :title="jobFailureTitle(job)">
                    {{ job.error ? `失败原因：${jobFailureSummary(job)}` : (job.phase || '') }}
                  </div>
                </div>
                <button
                  v-if="job.status === 'queued' || job.status === 'running'"
                  class="shrink-0 rounded-control border border-danger/40 px-2 py-1 text-micro text-danger transition hover:bg-danger/10"
                  :title="job.status === 'running'
                    ? '取消后云端已产生的费用不退，但成片不会写入本镜'
                    : '取消后不再执行，不产生费用'"
                  @click="cancelJob(job)"
                >取消</button>
              </div>
            </div>
          </div>

          <div class="shrink-0 border-t border-border/60 bg-bg-secondary/50 px-4 py-2 text-micro leading-relaxed text-text-muted">
            任务状态在服务端落库：关闭页面、刷新都不影响执行；「执行中」的取消只拦成片写入，云端费用照常产生。
          </div>
        </div>
      </div>
    </Teleport>

    <Teleport to="body">
      <div
        v-if="playModal"
        class="fixed inset-0 z-[80] flex items-center justify-center bg-black/85 p-6 backdrop-blur-sm"
        @click.self="closePlayer"
      >
        <div class="flex w-fit min-w-[340px] max-w-[92vw] flex-col overflow-hidden rounded-shell border border-border bg-bg-card shadow-pop">
          <div class="flex shrink-0 items-center justify-between gap-3 px-4 py-2.5">
            <div class="flex min-w-0 items-center gap-3">
              <span class="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-accent/20 text-accent">
                <svg class="h-3 w-3" fill="currentColor" viewBox="0 0 24 24"><path d="M8 5v14l11-7z" /></svg>
              </span>
              <div class="min-w-0">
                <div class="flex items-center gap-2">
                  <span class="text-[13px] font-medium text-text-primary">连续播放</span>
                  <span class="rounded-full bg-bg-secondary px-2 py-0.5 font-mono text-micro text-text-secondary">
                    {{ playingIndex + 1 }} / {{ playList.length }}
                  </span>
                </div>
                <div class="mt-0.5 truncate text-micro text-text-muted">
                  {{ playingTitle }}
                </div>
              </div>
            </div>
            <button
              @click="closePlayer"
              class="flex h-7 w-7 shrink-0 items-center justify-center rounded-control text-text-muted transition hover:bg-bg-hover hover:text-text-primary"
              title="关闭"
            >
              <svg class="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" /></svg>
            </button>
          </div>
          <div class="relative flex items-center justify-center bg-black">
            <video
              ref="playVideoRef"
              :src="playingShot ? displayVideoUrl(playingShot) : ''"
              controls
              autoplay
              class="h-[68vh] w-auto max-w-[92vw] object-contain"
              @ended="onPlayEnded"
            ></video>
            <button
              class="absolute left-3 top-1/2 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full bg-black/50 text-white ring-1 ring-inset ring-white/20 backdrop-blur transition hover:bg-black/80 disabled:cursor-not-allowed disabled:opacity-30"
              :disabled="playingIndex === 0"
              title="上一个镜头"
              @click="prevShot"
            >
              <svg class="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 19l-7-7 7-7" /></svg>
            </button>
            <button
              class="absolute right-3 top-1/2 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full bg-black/50 text-white ring-1 ring-inset ring-white/20 backdrop-blur transition hover:bg-black/80 disabled:cursor-not-allowed disabled:opacity-30"
              :disabled="playingIndex >= playList.length - 1"
              title="下一个镜头"
              @click="nextShot"
            >
              <svg class="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7" /></svg>
            </button>
          </div>
          <!-- 段内切点刻度条（段化 UI 设计稿）：多切段的成片内按镜分格，宽度=镜时长占比，
               点某镜跳到它在段成片里的起点秒——哪一镜演砸了直接跳过去看现场 -->
          <div
            v-if="playingSegMarks.length"
            class="flex shrink-0 items-center gap-1 border-t border-white/10 bg-black px-4 py-2"
          >
            <div class="flex min-w-0 flex-1 items-center gap-0.5">
              <button
                v-for="mark in playingSegMarks"
                :key="mark.shot.id"
                class="group relative flex min-w-0 items-center justify-center overflow-hidden rounded-[3px] bg-white/10 px-1 py-1 transition hover:bg-accent/40"
                :style="{ flexGrow: mark.durSec || 1, flexBasis: 0 }"
                :title="`镜 ${mark.shot.shotNumber || mark.shot.id} · ${mark.durSec}s（段内第 ${mark.startSec}s 起）——点击跳到本镜起点`"
                @click="seekToSegMark(mark)"
              >
                <span class="truncate text-[10px] font-mono text-white/70 group-hover:text-white">
                  {{ mark.shot.shotNumber || mark.shot.id }}
                </span>
              </button>
            </div>
          </div>
          <div class="flex shrink-0 items-center gap-3 border-t border-border px-4 py-2.5">
            <div class="flex flex-1 gap-1">
              <button
                v-for="(shot, idx) in playList"
                :key="shot.id"
                @click="jumpTo(idx)"
                class="group relative h-1.5 flex-1 overflow-hidden rounded-full bg-bg-hover transition hover:h-2.5"
                :class="{ 'bg-accent/60': idx === playingIndex, 'bg-accent/25': idx < playingIndex }"
                :title="`镜头 ${shot.shotNumber || shot.displayId || shot.id}`"
              >
                <span v-if="idx === playingIndex" class="absolute inset-0 bg-accent/40"></span>
              </button>
            </div>
            <span class="shrink-0 text-micro text-text-muted">播完自动下一段 · Esc 关闭</span>
          </div>
        </div>
      </div>
    </Teleport>

    <SegmentMusicDialog
      v-model="showSegmentMusic"
      :episode-id="store.currentEpisodeId"
      :segments="segmentRows"
      :bgm-files="bgmFiles"
    />
    <SegmentVideoReviewDialog v-if="reviewingSegment" :episode-id="store.currentEpisodeId" :segment-id="reviewingSegment" @close="reviewingSegment = null" @saved="finishVideoReview" />
  </div>
</template>
