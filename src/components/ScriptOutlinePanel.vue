<script setup>
import { computed, reactive, ref, watch } from 'vue'
import { useProjectStore } from '../stores/project'
import { BEAT_OPTIONS, beatLabel } from '../constants/beatTypes'
import { api } from '../services/api'

const emit = defineEmits(['focus-scene'])
const store = useProjectStore()
const selectedId = ref(null)
const mode = ref('')
const splitLine = ref(null)
const mergeTarget = ref('')
const mergeTitle = ref('')
const form = reactive({ title: '', summary: '', purpose: '', setType: '', location: '', time: '', weather: '', beat: '' })

const scenes = computed(() => store.scriptOutline?.scenes?.length
  ? store.scriptOutline.scenes
  : (store.scriptOutline?.derivedScenes || []))
const selected = computed(() => scenes.value.find((s) => String(s.stableKey || s.id) === String(selectedId.value)) || scenes.value[0] || null)
const issues = computed(() => store.scriptOutline?.issues || { errors: [], warnings: [] })
const hardErrorCount = computed(() => issues.value.errors?.length || 0)
const canOperate = computed(() => !!selected.value?.stableKey && !store.outlineDirty && !store.outlineLoading)
const splitOptions = computed(() => {
  if (!selected.value) return []
  return String(selected.value.sourceText || '').split('\n').map((text, index) => ({ text, index }))
    .filter((line) => line.index > 0 && line.text.trim() && !/^\s*(场景|人物|角色|道具|天气|时长|预估时长|节拍)[：:]/.test(line.text))
    .filter((line) => line.index < String(selected.value.sourceText || '').split('\n').length - 1)
})

watch(selected, (scene) => {
  if (!scene) return
  selectedId.value = scene.stableKey || scene.id
  Object.assign(form, {
    title: scene.title || '', summary: scene.summary || '', purpose: scene.purpose || '',
    setType: scene.setType || '', location: scene.location || '', time: scene.time || '', weather: scene.weather || '',
    beat: scene.beat || '',
  })
  splitLine.value = splitOptions.value[0]?.index ?? null
  mergeTarget.value = ''
  mergeTitle.value = ''
}, { immediate: true })

function choose(scene) {
  selectedId.value = scene.stableKey || scene.id
  store.activeSceneId = scene.sceneNumber
  emit('focus-scene', scene.sceneNumber)
}
function sceneIssueCount(scene, severity) {
  const list = severity === 'error' ? issues.value.errors : issues.value.warnings
  return (list || []).filter((item) => item.sceneNumber === scene.sceneNumber).length
}
async function saveScene() {
  if (!canOperate.value) return
  const result = await store.updateScriptOutlineScene(selected.value.stableKey, { ...form })
  if (result.success) mode.value = ''
}
async function move(offset) {
  if (!canOperate.value) return
  const index = scenes.value.indexOf(selected.value)
  const toIndex = index + offset
  if (toIndex < 0 || toIndex >= scenes.value.length) return
  await store.applyScriptOutlineOperations([{ type: 'move', sceneId: selected.value.stableKey, toIndex }])
}
async function split() {
  if (!canOperate.value || splitLine.value == null) return
  const result = await store.applyScriptOutlineOperations([{
    type: 'split', sceneId: selected.value.stableKey, afterLineIndex: Number(splitLine.value),
  }])
  if (result.success) mode.value = ''
}
async function merge() {
  const target = scenes.value.find((s) => String(s.stableKey) === String(mergeTarget.value))
  if (!canOperate.value || !target || !mergeTitle.value.trim()) return
  const result = await store.applyScriptOutlineOperations([{
    type: 'merge', sceneId: selected.value.stableKey, targetSceneId: target.stableKey,
    patch: {
      title: mergeTitle.value.trim(), setType: selected.value.setType,
      location: selected.value.location, time: selected.value.time,
      beat: selected.value.beat || '',
    },
  }])
  if (result.success) mode.value = ''
}
function openMerge() {
  if (!selected.value) return
  mode.value = 'merge'
  mergeTitle.value = `${selected.value.title} / 合并场`
}

// ── 剧本拍点核对区（剧本合同化批次2）────────────────────────────────
// 行级拍点由保存剧本时确定性生成；「事实」由 AI 抽取（evidence 必须是拍原文子串），
// 用户核对后确认。存在待核对拍点时，分镜/出片会被 SCRIPT_BEATS_UNCONFIRMED 引导先来这里。
const FACT_KIND_LABEL = { relation: '关系', posture: '姿态', action: '动作', state: '状态' }
const RELATION_LABEL = { back_to: '背对', approaching: '趋近', contact: '接触', embracing: '拥抱', stacked: '叠合', facing: '面对' }
const POSTURE_LABEL = { standing: '站', seated: '坐', kneeling: '跪', prone: '趴', lying: '躺' }
const STATUS_LABEL = { auto: '自动', needs_review: '待核对', confirmed: '已核对' }
const beats = ref([])
const pendingReview = ref(0)
const beatsLoading = ref(false)
const beatsMessage = ref('')
const beatEditId = ref(null)
const sceneBeats = computed(() => beats.value.filter((b) => String(b.stableKey) === String(selected.value?.stableKey)))
function factTypeLabel(fact) {
  if (fact.kind === 'relation') return RELATION_LABEL[fact.type] || fact.type
  if (fact.kind === 'posture') return POSTURE_LABEL[fact.type] || fact.type
  return fact.type
}
function factBrief(fact) {
  const parts = [fact.subject]
  if (fact.object) parts.push(`→ ${fact.object}`)
  return parts.join(' ')
}
async function loadBeats() {
  if (!store.currentEpisodeId) return
  beatsLoading.value = true
  try {
    const result = await api.getScriptBeats(store.currentEpisodeId)
    beats.value = result.beats || []
    pendingReview.value = result.pendingReview || 0
  } catch (e) {
    beatsMessage.value = e.message || '拍点加载失败'
  } finally {
    beatsLoading.value = false
  }
}
async function extractFacts(scope) {
  if (beatsLoading.value) return
  beatsLoading.value = true
  beatsMessage.value = ''
  try {
    const stableKey = scope === 'scene' ? String(selected.value?.stableKey || '') : ''
    const result = await api.extractScriptBeats(store.currentEpisodeId, stableKey)
    beats.value = result.beats || []
    pendingReview.value = result.pendingReview || 0
    const s = result.summary
    beatsMessage.value = s
      ? `抽取完成：${s.beatsUpdated} 个拍点、${s.factsKept} 条事实${s.factsDropped ? `（拒收 ${s.factsDropped} 条 evidence 不合格的候选）` : ''}`
      : (result.message || '没有可抽取的动作/定格拍点')
  } catch (e) {
    beatsMessage.value = e.message || '事实抽取失败'
  } finally {
    beatsLoading.value = false
  }
}
async function confirmBeats(scope) {
  if (beatsLoading.value) return
  beatsLoading.value = true
  beatsMessage.value = ''
  try {
    const stableKey = scope === 'scene' ? String(selected.value?.stableKey || '') : ''
    const result = await api.confirmScriptBeats(store.currentEpisodeId, stableKey)
    beats.value = result.beats || []
    pendingReview.value = result.pendingReview || 0
    beatsMessage.value = `已确认 ${result.updated} 个拍点`
  } catch (e) {
    beatsMessage.value = e.message || '拍点确认失败'
  } finally {
    beatsLoading.value = false
  }
}
async function saveBeatFacts(beat, requirements, reviewStatus) {
  beatsLoading.value = true
  beatsMessage.value = ''
  try {
    const result = await api.updateScriptBeat(store.currentEpisodeId, beat.id, { requirements, reviewStatus })
    const index = beats.value.findIndex((b) => b.id === beat.id)
    if (index >= 0 && result.beat) beats.value.splice(index, 1, result.beat)
    pendingReview.value = beats.value.filter((b) => b.reviewStatus === 'needs_review').length
    beatEditId.value = null
  } catch (e) {
    beatsMessage.value = e.message || '拍点保存失败'
  } finally {
    beatsLoading.value = false
  }
}
function removeFact(beat, index) {
  const next = beat.requirements.filter((_, i) => i !== index)
  saveBeatFacts(beat, next, 'needs_review')
}
function toggleFactRequired(beat, fact) {
  const next = beat.requirements.map((f) => (f.factId === fact.factId ? { ...f, required: f.required === false } : f))
  saveBeatFacts(beat, next, 'needs_review')
}
watch(() => [store.outlineVersion, selected.value?.stableKey], () => { loadBeats() }, { immediate: true })
</script>

<template>
  <div class="flex h-full min-h-0 flex-col bg-bg-primary">
    <header class="shrink-0 border-b border-border px-4 py-3">
      <div class="flex items-center justify-between gap-2">
        <div>
          <h2 class="text-sm font-semibold text-text-primary">分场生产台</h2>
          <p class="mt-1 text-micro text-text-muted">结构版本 V{{ store.outlineVersion }} · {{ store.outlineConfirmed ? '已确认' : '待确认' }}</p>
        </div>
        <button
          class="min-h-8 rounded-control border border-border px-2 text-micro text-text-secondary transition hover:border-accent/50 hover:text-text-primary"
          :disabled="store.outlineLoading"
          @click="store.loadScriptOutline({ syncText: false, silent: false })"
        >刷新</button>
      </div>
      <div class="mt-3 flex flex-wrap gap-1.5 text-micro">
        <span v-if="hardErrorCount" class="rounded-tag bg-danger/15 px-2 py-1 text-danger">{{ hardErrorCount }} 个结构错误</span>
        <span v-else-if="scenes.length" class="rounded-tag bg-ok/15 px-2 py-1 text-ok">结构可确认</span>
        <span v-if="issues.warnings?.length" class="rounded-tag bg-warn/15 px-2 py-1 text-warn">{{ issues.warnings.length }} 条建议</span>
        <span v-if="store.outlineDirty" class="rounded-tag bg-warn/15 px-2 py-1 text-warn">正文未保存</span>
        <span v-if="pendingReview" class="rounded-tag bg-warn/15 px-2 py-1 text-warn">{{ pendingReview }} 个拍点待核对</span>
      </div>
    </header>

    <div class="min-h-0 flex-1 overflow-y-auto p-3">
      <p v-if="!scenes.length" class="rounded-control border border-dashed border-border p-4 text-center text-xs leading-6 text-text-muted">
        保存剧本后，服务端将在这里生成可追溯分场。
      </p>
      <button
        v-for="scene in scenes"
        :key="scene.stableKey || scene.id"
        class="mb-2 flex w-full items-start gap-2 rounded-control border p-3 text-left transition"
        :class="selected?.sceneNumber === scene.sceneNumber ? 'border-accent/45 bg-accent/10' : 'border-border bg-bg-secondary hover:border-accent/30'"
        @click="choose(scene)"
      >
        <span class="mt-0.5 w-7 shrink-0 font-mono text-xs text-accent">S{{ String(scene.sceneNumber).padStart(2, '0') }}</span>
        <span class="min-w-0 flex-1">
          <span class="block truncate text-sm font-medium text-text-primary">{{ scene.title }}</span>
          <span class="mt-1 block truncate text-micro text-text-muted">{{ [scene.beat ? beatLabel(scene.beat) : null, scene.setType, scene.location, scene.time].filter(Boolean).join(' · ') || '场景信息待补' }}</span>
          <span class="truncate-2 mt-1.5 block text-micro leading-4 text-text-secondary">{{ scene.purpose || scene.summary || '尚未填写拍摄用途' }}</span>
        </span>
        <span class="flex shrink-0 flex-col gap-1">
          <span v-if="sceneIssueCount(scene, 'error')" class="h-2 w-2 rounded-full bg-danger" title="结构错误"></span>
          <span v-if="sceneIssueCount(scene, 'warning')" class="h-2 w-2 rounded-full bg-warn" title="写作建议"></span>
        </span>
      </button>

      <section v-if="selected" class="mt-4 rounded-control border border-border bg-bg-secondary p-3">
        <div class="mb-3 flex items-center justify-between gap-2">
          <h3 class="text-xs font-semibold text-text-primary">第 {{ selected.sceneNumber }} 场</h3>
          <div class="flex gap-1">
            <button class="min-h-7 rounded border border-border px-2 text-micro text-text-secondary disabled:opacity-40" :disabled="!canOperate || scenes.indexOf(selected) === 0" @click="move(-1)">上移</button>
            <button class="min-h-7 rounded border border-border px-2 text-micro text-text-secondary disabled:opacity-40" :disabled="!canOperate || scenes.indexOf(selected) === scenes.length - 1" @click="move(1)">下移</button>
          </div>
        </div>
        <div class="grid grid-cols-3 gap-2">
          <button class="min-h-8 rounded border border-border text-micro text-text-secondary disabled:opacity-40" :disabled="!canOperate" @click="mode = mode === 'edit' ? '' : 'edit'">编辑</button>
          <button class="min-h-8 rounded border border-border text-micro text-text-secondary disabled:opacity-40" :disabled="!canOperate || splitOptions.length === 0" @click="mode = mode === 'split' ? '' : 'split'">拆分</button>
          <button class="min-h-8 rounded border border-border text-micro text-text-secondary disabled:opacity-40" :disabled="!canOperate || scenes.length < 2" @click="openMerge">合并</button>
        </div>

        <div v-if="mode === 'edit'" class="mt-3 space-y-2 border-t border-border pt-3">
          <input v-model="form.title" class="h-9 w-full rounded border border-border bg-bg-primary px-2 text-xs text-text-primary outline-none focus:border-accent" aria-label="场标题" />
          <div class="grid grid-cols-3 gap-1.5">
            <select v-model="form.setType" class="h-9 rounded border border-border bg-bg-primary px-1 text-xs text-text-primary"><option value="">内外景</option><option>内景</option><option>外景</option></select>
            <input v-model="form.location" class="h-9 min-w-0 rounded border border-border bg-bg-primary px-2 text-xs text-text-primary" placeholder="地点" />
            <input v-model="form.time" class="h-9 min-w-0 rounded border border-border bg-bg-primary px-2 text-xs text-text-primary" placeholder="日/夜" />
          </div>
          <input v-model="form.weather" class="h-9 w-full rounded border border-border bg-bg-primary px-2 text-xs text-text-primary" placeholder="天气（可选）" />
          <select v-model="form.beat" class="h-9 w-full rounded border border-border bg-bg-primary px-1 text-xs text-text-primary" aria-label="节拍">
            <option v-for="opt in BEAT_OPTIONS" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
          </select>
          <textarea v-model="form.summary" class="h-16 w-full resize-none rounded border border-border bg-bg-primary p-2 text-xs leading-5 text-text-primary" placeholder="分场摘要"></textarea>
          <textarea v-model="form.purpose" class="h-16 w-full resize-none rounded border border-border bg-bg-primary p-2 text-xs leading-5 text-text-primary" placeholder="拍摄用途：本场推进什么、导演需要拍到什么"></textarea>
          <button class="min-h-9 w-full rounded bg-accent text-xs font-semibold text-black disabled:opacity-40" :disabled="store.outlineLoading" @click="saveScene">保存本场</button>
        </div>

        <div v-else-if="mode === 'split'" class="mt-3 space-y-2 border-t border-border pt-3">
          <p class="text-micro leading-5 text-text-muted">在所选正文行之后拆分；新场沿用本场时空信息，可随后编辑。</p>
          <select v-model="splitLine" class="h-10 w-full rounded border border-border bg-bg-primary px-2 text-xs text-text-primary">
            <option v-for="line in splitOptions" :key="line.index" :value="line.index">第 {{ line.index + 1 }} 行后 · {{ line.text.slice(0, 28) }}</option>
          </select>
          <button class="min-h-9 w-full rounded bg-accent text-xs font-semibold text-black disabled:opacity-40" :disabled="splitLine == null" @click="split">确认拆分</button>
        </div>

        <div v-else-if="mode === 'merge'" class="mt-3 space-y-2 border-t border-border pt-3">
          <p class="text-micro leading-5 text-text-muted">保留当前场为主场，目标场正文追加到其后。请确认合并标题与当前场时空。</p>
          <select v-model="mergeTarget" class="h-10 w-full rounded border border-border bg-bg-primary px-2 text-xs text-text-primary">
            <option value="">选择目标场</option>
            <option v-for="scene in scenes.filter((s) => s.stableKey !== selected.stableKey)" :key="scene.stableKey" :value="scene.stableKey">S{{ scene.sceneNumber }} · {{ scene.title }}</option>
          </select>
          <input v-model="mergeTitle" class="h-9 w-full rounded border border-border bg-bg-primary px-2 text-xs text-text-primary" placeholder="合并后的场标题" />
          <button class="min-h-9 w-full rounded bg-accent text-xs font-semibold text-black disabled:opacity-40" :disabled="!mergeTarget || !mergeTitle.trim()" @click="merge">确认合并</button>
        </div>

        <div v-if="selected.breakdown?.length" class="mt-3 border-t border-border pt-3">
          <div class="mb-2 text-micro font-medium text-text-secondary">制片拆解</div>
          <div class="flex flex-wrap gap-1.5">
            <span v-for="(item, i) in selected.breakdown" :key="i" class="rounded-tag bg-bg-card px-2 py-1 text-micro text-text-secondary">{{ item.category }} · {{ item.name }}</span>
          </div>
        </div>

        <div class="mt-3 border-t border-border pt-3">
          <div class="mb-2 flex items-center justify-between gap-2">
            <div class="text-micro font-medium text-text-secondary">拍点 · {{ sceneBeats.length }}</div>
            <div class="flex gap-1">
              <button class="min-h-7 rounded border border-border px-2 text-micro text-text-secondary disabled:opacity-40" :disabled="beatsLoading" @click="extractFacts('scene')">AI 抽取本场事实</button>
              <button
                v-if="sceneBeats.some((b) => b.reviewStatus !== 'confirmed')"
                class="min-h-7 rounded border border-border px-2 text-micro text-text-secondary disabled:opacity-40" :disabled="beatsLoading" @click="confirmBeats('scene')"
              >本场确认</button>
            </div>
          </div>
          <p v-if="beatsMessage" class="mb-2 text-micro leading-4 text-text-muted">{{ beatsMessage }}</p>
          <p v-if="!beats.length && !beatsLoading" class="text-micro leading-5 text-text-muted">
            本集还没有拍点数据：保存一次剧本后自动生成；「AI 抽取」为每个动作/定格拍提取必须执行的剧本事实（背对/接触/姿态/终局），核对后成为分镜与机检的合同条款。
          </p>
          <div class="space-y-1.5">
            <div v-for="beat in sceneBeats" :key="beat.id" class="rounded border p-2 text-xs" :class="beat.reviewStatus === 'confirmed' ? 'border-ok/25 bg-ok/5' : beat.reviewStatus === 'needs_review' ? 'border-warn/30 bg-warn/5' : 'border-border'">
              <div class="flex items-start justify-between gap-2">
                <span class="min-w-0 flex-1 leading-5 text-text-primary">
                  <span class="mr-1 rounded-tag bg-bg-card px-1.5 py-0.5 font-mono text-micro text-text-muted">{{ beat.kind === 'dialogue' ? '台词' : beat.kind === 'freeze' ? '定格' : '动作' }}</span>
                  {{ beat.sourceText }}
                </span>
                <span class="shrink-0 text-micro" :class="beat.reviewStatus === 'confirmed' ? 'text-ok' : beat.reviewStatus === 'needs_review' ? 'text-warn' : 'text-text-muted'">{{ STATUS_LABEL[beat.reviewStatus] || beat.reviewStatus }}</span>
              </div>
              <div v-if="beat.requirements.length" class="mt-1.5 space-y-1">
                <div v-for="(fact, fi) in beat.requirements" :key="fact.factId" class="flex items-center gap-1.5 rounded bg-bg-card px-1.5 py-1 text-micro leading-4 text-text-secondary">
                  <span class="shrink-0 font-medium text-accent">{{ FACT_KIND_LABEL[fact.kind] || fact.kind }}·{{ factTypeLabel(fact) }}</span>
                  <span class="min-w-0 flex-1 truncate">{{ factBrief(fact) }}<template v-if="fact.required === false">（可选）</template></span>
                  <button class="shrink-0 text-micro text-text-muted hover:text-accent" :disabled="beatsLoading" :title="fact.required === false ? '标为必须执行' : '标为可选'" @click="toggleFactRequired(beat, fact)">{{ fact.required === false ? '可选' : '必须' }}</button>
                  <button class="shrink-0 text-micro text-text-muted hover:text-danger" :disabled="beatsLoading" title="删除该事实" @click="removeFact(beat, fi)">删</button>
                </div>
                <div class="px-1.5 text-micro leading-4 text-text-muted">证据：{{ beat.requirements.map((f) => f.evidence).join(' / ') }}</div>
              </div>
              <div class="mt-1 flex items-center gap-2 text-micro text-text-muted">
                <span>承接镜：{{ beat.shotBindings || 0 }}</span>
                <button class="hover:text-accent" :disabled="beatsLoading" @click="beatEditId = beatEditId === beat.id ? null : beat.id">{{ beatEditId === beat.id ? '收起' : '管理事实' }}</button>
              </div>
              <div v-if="beatEditId === beat.id" class="mt-1.5 rounded border border-border bg-bg-primary p-2">
                <div v-if="!beat.requirements.length" class="mb-1 text-micro text-text-muted">该拍点暂无事实候选，可重新「AI 抽取本场事实」。</div>
                <div v-for="fact in beat.requirements" :key="'e' + fact.factId" class="mb-1.5 space-y-1">
                  <div class="flex gap-1">
                    <select :value="fact.kind" class="h-7 w-20 rounded border border-border bg-bg-card px-1 text-micro text-text-primary" @change="(() => { fact.kind = $event.target.value })">
                      <option value="relation">关系</option><option value="posture">姿态</option><option value="action">动作</option><option value="state">状态</option>
                    </select>
                    <input :value="fact.type" class="h-7 min-w-0 flex-1 rounded border border-border bg-bg-card px-1.5 text-micro text-text-primary" placeholder="类型" />
                    <input :value="fact.subject" class="h-7 w-20 rounded border border-border bg-bg-card px-1.5 text-micro text-text-primary" placeholder="主体" />
                    <input :value="fact.object || ''" class="h-7 w-20 rounded border border-border bg-bg-card px-1.5 text-micro text-text-primary" placeholder="对象" />
                  </div>
                  <div class="text-micro leading-4 text-text-muted">证据：{{ fact.evidence }}</div>
                </div>
                <button
                  v-if="beat.requirements.length"
                  class="min-h-7 w-full rounded bg-accent text-micro font-semibold text-black disabled:opacity-40" :disabled="beatsLoading"
                  @click="saveBeatFacts(beat, beat.requirements.map((f, i) => ({ ...f, factId: `f${i + 1}` })), 'needs_review')"
                >保存修改</button>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section v-if="issues.errors?.length || issues.warnings?.length" class="mt-4 space-y-2">
        <div v-for="(item, i) in [...issues.errors, ...issues.warnings]" :key="i" class="rounded-control border p-2.5 text-xs leading-5" :class="item.severity === 'error' ? 'border-danger/30 bg-danger/10 text-danger' : 'border-warn/30 bg-warn/10 text-warn'">
          <button v-if="item.sceneNumber" class="mr-1 font-medium underline underline-offset-2" @click="emit('focus-scene', item.sceneNumber)">S{{ item.sceneNumber }}</button>
          {{ item.message }}
          <div v-if="item.suggestion" class="mt-1 opacity-75">{{ item.suggestion }}</div>
        </div>
      </section>
    </div>

    <footer class="shrink-0 border-t border-border p-3">
      <button
        class="min-h-10 w-full rounded-control bg-accent text-xs font-semibold text-black transition hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-40"
        :disabled="store.outlineLoading || store.outlineDirty || hardErrorCount > 0 || !scenes.length"
        @click="store.confirmScriptOutline"
      >{{ store.outlineConfirmed ? '重新确认当前大纲' : '确认剧本与分场大纲' }}</button>
    </footer>
  </div>
</template>
