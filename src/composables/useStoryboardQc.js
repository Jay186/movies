import { ref, computed, watch, onBeforeUnmount } from 'vue'
import { useProjectStore } from '../stores/project'
import { api } from '../services/api'
import { confirmDialog, toastInfo, toastWarn, toastError } from '../services/dialog'
import { STORAGE_KEY_PREFIX } from '../constants/app'

const QUALITY_STAGE_LABELS = { script: '剧本', outline: '大纲', assets: '资产', storyboard: '分镜', video: '出片' }
export const SEMANTIC_STATUS_LABELS = { not_checked: '未核对', stale: '需重核', 'clear-conflict': '发现冲突', uncertain: '需复核' }

// 从旧 StoryboardView.vue 抽出的质检逻辑：保留 sessionStorage 跨刷新、1500ms 防抖重扫、
// 一键修复、内容核对、手动剩余项全部行为；定位统一改走 shot.id（不再用跨场可能重号的 shotNumber）。
export function useStoryboardQc({ getStore = useProjectStore, onLocateShot } = {}) {
  const store = getStore ? getStore() : useProjectStore()
  const contractScan = ref({ issues: [], scannedAt: '', quality: null, userErrors: [], userWarnings: [] })
  const contractScanning = ref(false)
  const contractScanError = ref('')
  const autoFixing = ref(false)
  const fixedCount = ref(0)
  const fixRemaining = ref([])
  const semanticReviewing = ref(false)
  const semanticReviewIssues = ref([])

  const shotIdByNumber = computed(() => {
    const m = new Map()
    for (const sc of store.storyboardScenes || []) {
      for (const sh of sc.shots || []) {
        if (sh.shotNumber) m.set(String(sh.shotNumber), sh.id)
      }
    }
    return m
  })
  const resolveShotId = (it) => {
    if (!it) return null
    if (it.shotId != null) return Number(it.shotId)
    const n = it.shotNumber ?? it.shot_number
    if (n == null || n === '') return null
    return shotIdByNumber.value.get(String(n)) || null
  }

  const qualityStages = computed(() => (contractScan.value.quality?.stages || []).map((stage) => ({
    ...stage,
    label: QUALITY_STAGE_LABELS[stage.stage] || stage.stage,
  })))

  const warningGroups = computed(() => {
    const map = new Map()
    for (const w of contractScan.value.userWarnings || []) {
      const key = w.code
      const g = map.get(key) || { code: w.code, count: 0, shotId: null, shotNumber: w.shotNumber, sample: w.message, items: [] }
      g.count += 1
      if (!g.sample) g.sample = w.message
      if (!g.shotId && resolveShotId(w)) g.shotId = resolveShotId(w)
      g.items.push(w)
      map.set(key, g)
    }
    return [...map.values()].sort((a, b) => b.count - a.count)
  })
  const warningTotal = computed(() => warningGroups.value.reduce((n, g) => n + g.count, 0))

  const issueCount = computed(() => {
    if (contractScan.value.userIssueCount != null) return Number(contractScan.value.userIssueCount) || 0
    return (contractScan.value.issues || []).reduce(
      (n, it) => n + (it.errors || []).filter((e) => !/^R\d/.test(String(e.code || ''))).length, 0,
    )
  })

  const fixRemainingKey = (id) => `${STORAGE_KEY_PREFIX.FIX_REMAINING}${id}`
  function saveFixRemaining(id) {
    try {
      if (fixRemaining.value.length) {
        sessionStorage.setItem(fixRemainingKey(id), JSON.stringify({ fixed: fixedCount.value, remaining: fixRemaining.value }))
      } else {
        sessionStorage.removeItem(fixRemainingKey(id))
      }
    } catch { /* sessionStorage 不可用时降级 */ }
  }
  function loadFixRemaining(id) {
    try {
      const raw = id && sessionStorage.getItem(fixRemainingKey(id))
      if (!raw) { fixedCount.value = 0; fixRemaining.value = []; return }
      const data = JSON.parse(raw)
      fixedCount.value = Number(data.fixed) || 0
      fixRemaining.value = Array.isArray(data.remaining) ? data.remaining : []
    } catch { fixedCount.value = 0; fixRemaining.value = [] }
  }

  const remainingGroups = computed(() => {
    const m = new Map()
    for (const it of fixRemaining.value) {
      if (!m.has(it.code)) m.set(it.code, { code: it.code, hint: it.hint, count: 0, firstShot: '', shotId: null })
      const g = m.get(it.code)
      g.count += 1
      if (!g.firstShot && it.shotNumber) g.firstShot = it.shotNumber
      if (!g.shotId) g.shotId = resolveShotId(it) || (it.shotNumber ? shotIdByNumber.value.get(String(it.shotNumber)) : null)
    }
    return [...m.values()].sort((a, b) => b.count - a.count)
  })

  let scanSeq = 0
  function applyScanResult(res) {
    const userErrors = Array.isArray(res?.userErrors) ? res.userErrors : []
    contractScan.value = {
      issues: res?.issues || [],
      scannedAt: res?.scannedAt || '',
      userIssueCount: res?.userIssueCount,
      userWarnings: res?.userWarnings || [],
      userErrors,
      quality: res?.quality || null,
    }
    // 收敛持久化的剩余修复清单：用户手动改镜/重扫后，已修好的项不再留在会话清单里显示
    // （原先只有再点一次自动修复或手动关闭才会清，红条归零后旧清单仍跨刷新残留）。
    if (fixRemaining.value.length) {
      const keys = new Set(userErrors.map((e) => `${String(e.shotNumber || '')}:${String(e.code || '')}`))
      const codes = new Set(userErrors.map((e) => String(e.code || '')))
      const beforeLen = fixRemaining.value.length
      fixRemaining.value = fixRemaining.value.filter((it) => {
        if (!it.code || it.code === 'LOCKED_TIMELINE') return true
        const num = String(it.shotNumber || '')
        return keys.has(`${num}:${it.code}`) || (!num && codes.has(it.code))
      })
      if (fixRemaining.value.length !== beforeLen && store.currentEpisodeId) {
        saveFixRemaining(store.currentEpisodeId)
      }
    }
  }
  async function runContractScan() {
    if (!store.currentEpisodeId || contractScanning.value || !store.totalShots) {
      if (!store.totalShots) contractScan.value = { issues: [], scannedAt: '', quality: null, userErrors: [], userWarnings: [], userIssueCount: 0 }
      return
    }
    contractScanning.value = true
    contractScanError.value = ''
    const seq = ++scanSeq
    try {
      const res = await api.scanStoryboardContract(store.currentEpisodeId)
      if (seq === scanSeq) applyScanResult(res)
    } catch (e) {
      if (seq === scanSeq) contractScanError.value = e?.message || '请稍后重试'
    } finally {
      contractScanning.value = false
    }
  }
  // 小助手保存/撤销后立即复检：不等 1500ms 防抖，不被在途 contractScanning 锁吞掉；
  // 用 scanSeq 保证晚到的旧响应不会覆盖新结果。
  async function runContractScanNow() {
    if (!store.currentEpisodeId || !store.totalShots) return
    const seq = ++scanSeq
    try {
      const res = await api.scanStoryboardContract(store.currentEpisodeId)
      if (seq === scanSeq) applyScanResult(res)
    } catch (e) {
      contractScanError.value = e?.message || '复检失败，请稍后重试'
    }
  }

  async function runAutoFix() {
    if (!store.currentEpisodeId || autoFixing.value) return
    autoFixing.value = true
    try {
      const res = await api.autoFixStoryboard(store.currentEpisodeId)
      fixedCount.value = res?.fixed?.length || 0
      fixRemaining.value = res?.remaining || []
      saveFixRemaining(store.currentEpisodeId)
      const reload = await store.loadEpisode(store.currentEpisodeId)
      if (!reload?.success) toastInfo('修复已保存，但页面刷新失败', { detail: reload?.error || '请稍后重新进入本页查看最新状态。' })
      await runContractScan()
      if (fixRemaining.value.length) {
        toastInfo(
          fixedCount.value ? `已自动修复 ${fixedCount.value} 处，剩余 ${fixRemaining.value.length} 处需手动处理` : `${fixRemaining.value.length} 处问题无法自动修复，请按清单逐项处理`,
          { detail: '刷新页面后清单仍会保留；处理完对应镜头后点「修复质检问题」复核。' },
        )
      } else if (fixedCount.value) {
        toastInfo(`已自动修复 ${fixedCount.value} 处问题`)
      }
    } catch (e) {
      toastInfo('自动修复失败', { detail: e?.message || '请稍后重试' })
    } finally {
      autoFixing.value = false
    }
  }

  function dismissFixRemaining() {
    fixRemaining.value = []
    try { sessionStorage.removeItem(fixRemainingKey(store.currentEpisodeId)) } catch { /* ignore */ }
  }

  function semanticStatus(shot) {
    const state = shot.semanticReviewState
    if (state?.status === 'pass') return state.sourceChecked === true ? 'pass' : 'stale'
    return state?.status || 'not_checked'
  }
  const semanticReviewSummary = computed(() => {
    const shots = store.storyboardScenes.flatMap((scene) => scene.shots || [])
    return {
      total: shots.length,
      passed: shots.filter((shot) => semanticStatus(shot) === 'pass').length,
      unchecked: shots.filter((shot) => semanticStatus(shot) === 'not_checked').length,
      pending: shots.filter((shot) => semanticStatus(shot) !== 'pass' && semanticStatus(shot) !== 'not_checked').length,
    }
  })
  const semanticPendingShots = computed(() =>
    store.storyboardScenes.flatMap((scene) => scene.shots || []).filter((shot) => semanticStatus(shot) !== 'pass'),
  )

  async function reviewStoryboardContent() {
    const episodeId = store.currentEpisodeId
    if (!episodeId || semanticReviewing.value || store.aiLoading || !store.totalShots) return
    const ok = await confirmDialog({
      title: '核对分镜内容（调用模型，产生费用）',
      description: '正在调用模型核对剧本、资产与镜头内容，已有分镜保持原稿不改写。',
      confirmText: '开始核对',
      cancelText: '取消',
      tone: 'warn',
    })
    if (!ok) return
    semanticReviewing.value = true
    semanticReviewIssues.value = []
    toastInfo('正在核对分镜内容', { detail: '正在调用模型核对剧本、资产与镜头内容，已有分镜保持原稿。' })
    try {
      const result = await api.reviewStoryboardContent(episodeId)
      if (store.currentEpisodeId !== episodeId) return
      if (result?.success !== true) throw new Error(result?.error || '内容核对未完成')
      semanticReviewIssues.value = Array.isArray(result.issues) ? result.issues : []
      const reload = await store.loadEpisode(episodeId)
      if (!reload?.success) toastWarn('核对结果已保存，页面刷新失败', { detail: reload?.error || '请稍后重新进入本页查看。' })
      if (store.currentEpisodeId !== episodeId) return
      await runContractScan()
      const pending = Number(result.pending) || 0
      const detail = `已核对 ${Number(result.reviewed) || 0}/${Number(result.total) || 0} 镜，已通过 ${Number(result.passed) || 0} 镜，待复核 ${pending} 镜。`
      if (pending || semanticReviewIssues.value.length) toastWarn('内容核对完成，仍有待复核项', { detail })
      else toastInfo('内容核对完成', { detail })
    } catch (error) {
      if (store.currentEpisodeId === episodeId) toastError('内容核对失败', { detail: error?.message || '请稍后重试；已有分镜保持原稿。' })
    } finally {
      semanticReviewing.value = false
    }
  }

  function locateIssue(it) {
    const shotId = resolveShotId(it)
    if (shotId != null && onLocateShot) onLocateShot(shotId)
  }

  function resetForEpisode(id) {
    semanticReviewIssues.value = []
    fixedCount.value = 0
    fixRemaining.value = []
    loadFixRemaining(id)
    runContractScan()
  }

  let contractScanTimer = null
  watch(() => store.storyboardRev, () => {
    if (contractScanTimer) clearTimeout(contractScanTimer)
    contractScanTimer = setTimeout(runContractScan, 1500)
  })
  onBeforeUnmount(() => { if (contractScanTimer) clearTimeout(contractScanTimer) })

  return {
    contractScan, contractScanning, contractScanError, qualityStages,
    issueCount, warningGroups, warningTotal, autoFixing, fixedCount, fixRemaining, remainingGroups,
    semanticReviewing, semanticReviewIssues, semanticReviewSummary, semanticPendingShots,
    shotIdByNumber, resolveShotId,
    runContractScan, runContractScanNow, runAutoFix, dismissFixRemaining, reviewStoryboardContent,
    semanticStatus, SEMANTIC_STATUS_LABELS, locateIssue, loadFixRemaining, resetForEpisode,
  }
}
