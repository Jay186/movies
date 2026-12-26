<template>
  <div v-if="visible" class="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm transition-opacity" @click.self="close">
    <div class="absolute right-0 top-0 flex h-full w-[720px] max-w-[95vw] flex-col bg-bg-card shadow-2xl animate-slide-in">
      <div class="flex items-center justify-between border-b border-border px-6 py-4">
        <div class="flex items-center gap-2">
          <span class="rounded bg-bg-hover px-2 py-0.5 text-xs text-text-secondary">{{ typeLabel[type] }}</span>
          <span class="text-sm font-medium text-white">{{ asset?.name || '未命名' }}</span>
        </div>
        <button class="flex h-8 w-8 items-center justify-center rounded-full text-text-secondary transition hover:bg-bg-hover hover:text-white" @click="close">
          <svg class="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" /></svg>
        </button>
      </div>

      <div class="flex-1 overflow-y-auto p-6">
        <div class="mb-6">
          <label class="mb-2 block text-xs font-medium text-text-secondary">图片</label>
          <div class="aspect-video w-full overflow-hidden rounded-xl border border-border bg-black">
            <img v-if="asset?.imageUrl" :src="asset.imageUrl" :alt="asset.name" class="h-full w-full object-contain" />
            <div v-else class="flex h-full items-center justify-center">
              <svg class="h-16 w-16 text-gray-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" /></svg>
            </div>
          </div>
        </div>

        <div v-if="history.length" class="mb-6">
          <label class="mb-2 block text-xs font-medium text-text-secondary">形象版本 <span class="font-normal text-text-muted">— 当前使用中，点击旧版可恢复（描述同步回滚）</span></label>
          <div class="flex gap-3 overflow-x-auto pb-1">
            <div v-for="h in history" :key="h.id" class="group relative w-28 shrink-0 cursor-pointer" :title="h.instruction || ''" @click="restoreVersion(h)">
              <div class="overflow-hidden rounded-lg border-2 transition" :class="h.is_current ? 'border-accent' : 'border-transparent opacity-75 group-hover:opacity-100'">
                <img :src="h.image_url" :alt="versionLabel(h)" class="h-16 w-full bg-black object-cover" />
              </div>
              <div class="mt-1 truncate text-[10px]" :class="h.is_current ? 'text-accent' : 'text-text-muted'">{{ versionLabel(h) }}</div>
              <div v-if="!h.is_current" class="pointer-events-none absolute inset-x-0 top-5 flex justify-center opacity-0 transition group-hover:opacity-100">
                <span class="rounded bg-accent px-2 py-0.5 text-[10px] font-medium text-black">{{ restoringId === h.id ? '恢复中...' : '恢复此版本' }}</span>
              </div>
            </div>
          </div>
        </div>

        <!-- AI 指令改造与上传换肤图都会同步校正描述；旧版本进历史可回滚。上传仅角色展示。 -->
        <div v-if="asset?.imageUrl" class="mb-6 rounded-xl border border-border bg-bg-secondary p-3">
          <div class="mb-2 text-sm font-medium text-accent">改造此形象</div>
          <div class="flex gap-2">
            <input v-model="editInstruction" type="text" class="flex-1 rounded-lg border border-border bg-bg-card px-3 py-2 text-sm text-white outline-none transition focus:border-accent/50 disabled:opacity-60" placeholder="例：把外套换成黑色皮夹克，其余不变" :disabled="!!skinBusy" @keyup.enter="submitEdit" />
            <button v-if="type === 'character'"
                    class="whitespace-nowrap rounded-lg border border-border px-4 py-2 text-sm text-text-secondary transition hover:border-accent/50 hover:text-white disabled:cursor-not-allowed disabled:opacity-60"
                    :disabled="!!generating" @click="pickSkinImage">
              {{ skinBusy === 'upload' ? '上传中…' : '上传皮肤图' }}
            </button>
            <button class="whitespace-nowrap rounded-lg bg-accent px-4 py-2 text-sm font-medium text-black transition hover:bg-accent/90 disabled:cursor-not-allowed disabled:opacity-60" :disabled="generating || !!skinBusy || !editInstruction.trim()" @click="submitEdit">{{ generating ? '改造中...' : '以此图改造' }}</button>
          </div>
          <div class="mt-1.5 text-[11px] text-text-muted">以当前形象为底图，形象不变只改指令部分；新版本自动入历史，描述自动同步</div>
        </div>

        <div v-if="genRecords.length" class="mb-6 rounded-xl border border-border bg-bg-secondary p-3">
          <button type="button" class="flex w-full items-center justify-between" @click="showGenHistory = !showGenHistory">
            <span class="text-xs font-medium text-text-secondary">最近生成记录 <span class="font-normal text-text-muted">— 点开看系统每次让 AI 画了什么</span></span>
            <svg class="h-4 w-4 text-text-muted transition-transform" :class="showGenHistory ? 'rotate-180' : ''" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7" /></svg>
          </button>
          <div v-if="showGenHistory" class="mt-3 space-y-2">
            <div v-for="(r, i) in genRecords.slice(0, 5)" :key="i" class="rounded-lg border border-border bg-bg-card p-2.5">
              <div class="flex items-center justify-between gap-2 text-[11px]">
                <span class="truncate text-text-muted">{{ r.model || '未知模型' }}</span>
                <span class="shrink-0" :class="r.success ? 'text-ok' : 'text-danger'">{{ r.success ? '成功' : (r.error_msg || r.error_family || '失败') }}</span>
              </div>
              <div class="mt-1.5 max-h-40 overflow-y-auto whitespace-pre-wrap break-all text-[11px] leading-relaxed text-text-secondary">{{ r.prompt }}</div>
              <div class="mt-1 text-[10px] text-text-muted">{{ r.created_at }}</div>
            </div>
          </div>
        </div>

        <div class="mb-4">
          <div v-if="!editingName" class="flex items-center gap-2 group cursor-pointer" @click="editingName=true">
            <span class="text-2xl font-bold text-white">{{ editName || '未命名' }}</span>
            <svg class="h-4 w-4 text-text-muted opacity-0 transition group-hover:opacity-100" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" /></svg>
          </div>
          <input v-else v-model="editName" type="text" ref="nameInput" class="w-full rounded-lg border border-accent/50 bg-bg-secondary px-3 py-2 text-2xl font-bold text-white outline-none transition" placeholder="请输入名称" @blur="editingName=false" @keyup.enter="editingName=false" />
        </div>

        <div class="mb-4">
          <label class="mb-1.5 block text-xs font-medium text-text-secondary">{{ descLabel }}</label>
          <textarea v-model="editDescription" rows="8" class="w-full resize-none rounded-lg border border-border bg-bg-secondary px-3 py-2 text-sm leading-relaxed text-white outline-none transition focus:border-accent/50" :placeholder="descPlaceholder"></textarea>
          <div class="mt-1.5 text-[11px] leading-relaxed text-text-muted">这份中文同时用于生图和出片：生图的版式（角色/道具为四格设定稿、场景为空镜定场图，均纯白背景）由系统自动添加，画风由项目画风统一，此处只需描述资产本身。<template v-if="type === 'character'">角色须写清躯干形态、附肢数量/类型和自然站姿；卡通/Q版只压缩比例，不改变身体结构。</template></div>
        </div>

        <!-- 道具状态版图（镜级触发链路，2026-10-25）：状态由资产提取自动产出；
             出专属状态图后，分镜里标注该状态的镜头出片时自动用状态图替换母版参考图 -->
        <div v-if="type === 'prop' && (asset.states || []).filter(s => !s.is_default && s.state_key !== 'intact').length" class="mb-4">
          <div class="mb-1.5 text-xs font-medium text-text-secondary">状态版图 <span class="font-normal text-text-muted">— 分镜标注这些状态的镜头，出片时自动换用对应状态描述与状态图</span></div>
          <div class="space-y-2">
            <div v-for="st in (asset.states || []).filter(s => !s.is_default && s.state_key !== 'intact')" :key="st.state_key"
                 class="flex items-center gap-3 rounded-xl border border-border bg-bg-secondary p-2.5">
              <img v-if="st.image_url" :src="st.image_url" class="h-11 w-11 shrink-0 rounded-lg border border-border object-cover" alt="" />
              <div v-else class="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border border-dashed border-border text-[10px] text-text-muted">无图</div>
              <div class="min-w-0 flex-1">
                <div class="text-xs font-medium text-white">{{ st.label_zh || st.state_key }} <span class="font-normal text-text-muted">（{{ st.state_key }}）</span></div>
                <div class="truncate text-[11px] text-text-muted">{{ st.description || '（无描述）' }}</div>
              </div>
              <button type="button" class="shrink-0 rounded bg-accent/90 px-2.5 py-1.5 text-[11px] font-medium text-black transition hover:bg-accent disabled:opacity-60"
                      :disabled="!!stateGenerating" @click="generateStateImage(st)">
                {{ stateGenerating === st.state_key ? '生成中…' : (st.image_url ? '重出状态图' : '生成状态图') }}
              </button>
            </div>
          </div>
        </div>

        <!-- 表演档案（2026-11-05）：高级设置区已下线——反漂移清单（anti_drift）与造型体系
             （design_system）经用户拍板全链路摘除（与外观描述双事实源冲突，出片稿实测互斥），
             读写路径与存量数据一并清除。表演档案是唯一手填字段，保留为普通表单项。 -->
        <div v-if="type === 'character'" class="mb-4">
          <label class="mb-1.5 block text-xs font-medium text-text-secondary">角色表演档案（performance_profile）</label>
          <textarea v-model="editPerformanceProfile" rows="5" class="w-full resize-none rounded-lg border border-border bg-bg-secondary px-3 py-2 text-sm leading-relaxed text-white outline-none transition focus:border-accent/50" placeholder="例：动作永远慢半拍，被叫醒先蜷更紧再应答；情绪不外放，高兴只体现在耳朵和尾巴的小幅抖动；受惊时僵住不动而不是跳开。"></textarea>
          <div class="mt-1.5 text-[11px] leading-relaxed text-text-muted">写这个角色「怎么演」：动作惯性、反应快慢、情绪外化方式、克制点。与服装外貌无关——换装后依然成立。填了会在分镜生成时作为导演层依据注入；留空则完全不注入，行为与没有该字段一致。</div>
        </div>

        <div v-if="type === 'scene'" class="mb-4 rounded-xl border border-border bg-bg-secondary p-3">
          <div class="text-xs font-medium text-text-secondary">光照</div>
          <div class="mt-1 text-[11px] leading-relaxed text-text-muted">同一地点的所有场景由系统按空间组自动统一光照，保持画面一致，无需单独设置。</div>
        </div>

        <div v-if="type === 'scene'" class="mb-4">
          <label class="mb-1.5 block text-xs font-medium text-text-secondary">空气介质层（air_medium）</label>
          <textarea v-model="editAirMedium" rows="2" class="w-full resize-none rounded-lg border border-border bg-bg-secondary px-3 py-2 text-sm leading-relaxed text-white outline-none transition focus:border-accent/50" placeholder="简单场景写「清洁空气，无介质」；有介质时写「主介质+来源+分布+密度+运动」如「湿雾·来自地面积水蒸发·集中于地面0~0.5m·中等密度·缓慢上升」"></textarea>
          <div class="mt-1.5 text-[11px] leading-relaxed text-text-muted">留空=模型自由发挥可能乱加雾/光柱；不确定时写「清洁空气，无介质」。</div>
        </div>

        <div v-if="type === 'scene'" class="mb-4 rounded-xl border border-border bg-bg-secondary p-3">
          <div class="flex items-center justify-between">
            <div class="text-xs font-medium text-text-secondary">场景九宫格</div>
            <button class="rounded bg-accent/90 px-3 py-1 text-[11px] font-medium text-black transition hover:bg-accent disabled:opacity-60"
                    :disabled="gridGenerating" @click="generateNinegrid">
              {{ gridGenerating ? '生成中...' : (asset?.gridImageUrl ? '重新生成九宫格' : '生成九宫格') }}
            </button>
          </div>
          <div class="mt-1 text-[11px] leading-relaxed text-text-muted">一张图打包本场景 9 个机位视角，出片时只占 1 个参考图槽位（母版定场图保留，两者互不替代）。</div>
          <div v-if="asset?.gridImageUrl" class="mt-2 overflow-hidden rounded-lg border border-border bg-black">
            <img :src="asset.gridImageUrl" :alt="`${asset.name}九宫格`" class="w-full object-contain" />
          </div>
        </div>

        <div class="mb-4 rounded-xl border border-border bg-bg-secondary p-3">
          <div class="mb-2 text-xs font-medium text-text-secondary">英文常量（系统自动生成，无需填写）</div>

          <template v-if="type === 'character' || type === 'prop'">
            <div class="mb-2 rounded-lg border border-border bg-bg-card px-3 py-2 text-sm text-text-secondary" :title="editNameEn">{{ editNameEn || '（保存后按中文自动生成）' }}</div>
            <div class="rounded-lg border border-border bg-bg-card px-3 py-2 text-sm leading-relaxed text-text-secondary" :title="editDescriptionEn">{{ editDescriptionEn || '（保存后按中文自动生成）' }}</div>
          </template>

          <template v-else-if="type === 'scene'">
            <input v-model="editLocation" type="text" class="mb-2 w-full rounded-lg border border-border bg-bg-card px-3 py-2 text-sm text-white outline-none transition focus:border-accent/50" placeholder="场景地点，例：场景发生的地点" />
            <div class="mb-2 rounded-lg border border-border bg-bg-card px-3 py-2 text-sm text-text-secondary" :title="editTitleEn">{{ editTitleEn || '（保存后按中文自动生成）' }}</div>
            <div class="rounded-lg border border-border bg-bg-card px-3 py-2 text-sm leading-relaxed text-text-secondary" :title="editSummaryEn">{{ editSummaryEn || '（保存后按中文自动生成）' }}</div>
          </template>

          <div class="mt-1.5 text-[11px] leading-relaxed text-text-muted">只需维护中文描述：保存时系统按中文自动生成英文，中文改动后保存会自动重译，出片提示词逐字使用生成的英文。</div>
        </div>
      </div>

      <div class="flex gap-3 border-t border-border p-4">
        <button class="flex-1 rounded-lg border border-border py-2.5 text-sm text-text-secondary transition hover:border-accent/50 hover:text-white" @click="close">取消</button>
        <button class="flex-1 rounded-lg bg-accent py-2.5 text-sm font-medium text-black transition hover:bg-accent/90" @click="save">保存修改</button>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, watch, nextTick, computed } from 'vue'
import { useProjectStore } from '../stores/project'
import { api } from '../services/api'
import { confirmDialog, toastWarn, toastError } from '../services/dialog'
import { ASSET_TYPE_LABEL } from '../constants/assetTypes'

const props = defineProps({
  visible: Boolean,
  asset: Object,
  type: String, 
})

const emit = defineEmits(['close', 'save'])

const store = useProjectStore()
const editName = ref('')
const editRole = ref('配角')
const editDescription = ref('')
const editPerformanceProfile = ref('')
// 场景空气介质层（air_medium）
const editAirMedium = ref('')
const editNameEn = ref('')
const editDescriptionEn = ref('')   
const editTitleEn = ref('')         
const editSummaryEn = ref('')       
const editLocation = ref('')        
const editingName = ref(false)
const nameInput = ref(null)

const history = ref([])
const restoringId = ref(null)
const editInstruction = ref('')
const genRecords = ref([])
const showGenHistory = ref(false)
const generating = computed(() => store.generatingAssetIds.includes(props.asset?.id))
const gridGenerating = computed(() => store.gridGeneratingIds.includes(String(props.asset?.id)))

async function generateNinegrid() {
  if (!props.asset?.id || gridGenerating.value) return
  const res = await store.generateSceneNinegrid(props.asset.id)
  if (res?.success && props.asset) props.asset.gridImageUrl = res.url
}

const sourceLabel = { generate: '生成', edit: '改造', upload: '上传', initial: '初始' }
function versionLabel(h) {
  return `${sourceLabel[h.source] || h.source}${h.is_current ? ' · 当前' : ''}${h.instruction && h.source === 'edit' ? ' · ' + h.instruction : ''}`
}

async function loadHistory() {
  if (!props.asset?.id) { history.value = []; return }
  try {
    const r = await api.getAssetImageHistory({ type: props.type, id: props.asset.id })
    history.value = r.history || []
  } catch { history.value = [] }
}

async function loadGenRecords() {
  if (!props.asset?.id) { genRecords.value = []; return }
  try {
    const r = await api.assetHistory(props.type, props.asset.id)
    genRecords.value = (r.records || []).filter((x) => x.prompt)
  } catch { genRecords.value = [] }
}

watch(() => [props.visible, props.asset?.id], ([v]) => {
  if (v) { loadHistory(); loadGenRecords() }
}, { immediate: true })

// ── 上传皮肤图：/asset-image/upload 按图校正描述、不进 IP 库
// （与 episodes.js 三层级联重传语义不同）。在途态 skinBusy='upload' 时禁用指令行防并发。
const skinBusy = ref('')

function pickSkinImage() {
  if (generating.value || skinBusy.value || !props.asset?.id) return
  const input = document.createElement('input')
  input.type = 'file'
  input.accept = 'image/*'
  input.onchange = async () => {
    const file = input.files?.[0]
    if (!file) return
    if (file.size > 10 * 1024 * 1024) { toastWarn('图片大小不能超过 10MB', { detail: '请先压缩后再上传' }); return }
    skinBusy.value = 'upload'
    try {
      const base64 = await new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(reader.result)
        reader.onerror = reject
        reader.readAsDataURL(file)
      })
      const r = await api.uploadAssetImage({ type: props.type, id: props.asset.id, imageBase64: base64 })
      if (r?.success && r.url) {
        props.asset.imageUrl = r.url
        if (r.descriptionCorrected) {
          props.asset.description = r.description || props.asset.description
          editDescription.value = props.asset.description || ''
        }
        await loadHistory()
      }
    } catch (e) {
      toastError('上传皮肤图失败', { detail: String(e.message) })
    } finally {
      skinBusy.value = ''
    }
  }
  input.click()
}

async function restoreVersion(h) {
  if (h.is_current || restoringId.value) return
  const ok = await confirmDialog({
    title: `恢复到「${versionLabel(h)}」`,
    description: '图和描述会一起回滚（当前版本仍保留在历史中，随时可切回）。',
    details: h.created_at ? [{ label: '该版本', value: String(h.created_at) }] : [],
    confirmText: '恢复到此版本',
    cancelText: '保留当前',
    tone: 'danger',
  })
  if (!ok) return
  restoringId.value = h.id
  try {
    const r = await api.restoreAssetImage({ type: props.type, id: props.asset.id, historyId: h.id })
    if (r.success) {
      if (props.asset) {
        props.asset.imageUrl = r.url
        if (r.description) {
          props.asset.description = r.description
          editDescription.value = r.description
        }
      }
      await loadHistory()
    }
  } catch (e) {
    toastError('恢复失败', { detail: String(e.message) })
  } finally {
    restoringId.value = null
  }
}

async function submitEdit() {
  const instruction = editInstruction.value.trim()
  if (!instruction || generating.value || !props.asset?.id) return
  const res = await store.generateAssetImage(
    props.type,
    props.asset.id,
    (props.asset.name || '') + '：' + (props.asset.description || ''),
    store.imageModel,
    instruction
  )
  if (res?.success) {
    if (res.description) {
      props.asset.description = res.description
      editDescription.value = res.description
    }
    if (props.asset) props.asset.imageUrl = res.url || props.asset.imageUrl
    editInstruction.value = ''
    await loadHistory()
  }
}

// ── 道具状态版图（镜级触发链路，2026-10-25 激活）──
// 状态列表随道具行从 GET /episodes/:id 下发（asset.states）；每个非默认状态可出专属图，
// 出片时 propStates 标注命中即用状态图替换母版参考图（compileShot propStateDescEn）。
const stateGenerating = ref('')
async function generateStateImage(st) {
  if (!props.asset?.id || stateGenerating.value) return
  if (!store.currentStyle?.prompt) {
    toastWarn('请先选择画风')
    return
  }
  stateGenerating.value = st.state_key
  try {
    const stateLabel = st.label_zh || st.state_key
    const prompt = `${props.asset.name || ''}：${props.asset.description || ''}。${stateLabel}状态：${st.description || ''}（同一道具的${stateLabel}形态，除该状态变化外其余特征与基础形态一致）`
    const r = await api.generateAssetImage({ type: 'prop', id: props.asset.id, prompt, stateKey: st.state_key })
    if (r?.success && r.url) st.image_url = r.url
  } catch (e) {
    toastError('状态图生成失败', { detail: String(e.message) })
  } finally {
    stateGenerating.value = ''
  }
}

// 中文描述字段的引导：三类资产都只需描述资产本身（外观/环境），
// 生图版式由 buildAssetImagePrompt 自动拼接、画风由项目画风预设统一注入，
// 用户写进版式或画风会与系统注入的重复甚至冲突。
const descLabel = computed(() => ({
  character: '外观描述',
  prop: '道具描述',
  scene: '环境描述',
}[props.type] || '描述'))

const descPlaceholder = computed(() => ({
  character: '只写角色外观：躯干形态、附肢数量/类型、自然站姿、体型、颜色、五官、服装与配饰。例：人形角色，直立躯干、双臂双腿、双足站立，高挑身材、小麦肤色、剑眉星目，左眉一道旧疤，身穿靛蓝交领劲装、腰束皮质护腰。',
  prop: '只写道具外观：材质、形状、颜色、明显特征。例：黄铜铸成的旧铃铛，铃身布满绿锈，铃口缺了一角，摇晃时声音沙哑。',
  scene: '只写环境本身：地形、周边物件、空间关系、光线氛围。例：脚下是被踩得发亮的青石板路，左边是连绵的木质骑楼，右边一条窄河穿镇而过，晨雾还没散。',
}[props.type] || '详细描述，用于 AI 生图'))

// 中文标签走 constants/assetTypes 单一事实源，组件内不再各写一份映射
const typeLabel = ASSET_TYPE_LABEL

watch(() => props.asset, (val) => {
  if (val) {
    editName.value = val.name || ''
    editRole.value = val.role || '配角'
    editDescription.value = val.description || ''
    editPerformanceProfile.value = val.performance_profile || val.performanceProfile || ''
    editNameEn.value = val.nameEn || val.name_en || ''
    editDescriptionEn.value = val.descriptionEn || val.description_en || ''
    editTitleEn.value = val.titleEn || val.title_en || ''
    editSummaryEn.value = val.summaryEn || val.summary_en || ''
    editAirMedium.value = val.air_medium || val.airMedium || ''
    editLocation.value = val.location || ''
  }
}, { immediate: true })

watch(editingName, (val) => {
  if (val) {
    nextTick(() => { nameInput.value?.focus() })
  }
})

function close() {
  emit('close')
}

function save() {
  // 英文常量（nameEn/descriptionEn/titleEn/summaryEn）不再由用户提交：
  // 只维护中文，英文由后端保存路由按中文自动生成（见 episodes.js 保存路由）。
  const payload = {
    name: editName.value,
    role: editRole.value,
    description: editDescription.value,
  }
  if (props.type === 'character') {
    payload.performance_profile = editPerformanceProfile.value
  }
  if (props.type === 'scene') {
    payload.location = editLocation.value.trim()
    payload.air_medium = editAirMedium.value
  }
  emit('save', payload)
}
</script>

<style scoped>
@keyframes slideIn {
  from { transform: translateX(100%); }
  to { transform: translateX(0); }
}
.animate-slide-in {
  animation: slideIn 0.25s ease-out;
}
</style>
