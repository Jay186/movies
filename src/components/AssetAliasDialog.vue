<script setup>
import { ref, watch } from 'vue'
import { api } from '../services/api'
import { confirmDialog, toastSuccess, toastError } from '../services/dialog'

const props = defineProps({
  modelValue: { type: Boolean, default: false },
  projectId: { type: Number, default: null },
})
const emit = defineEmits(['update:modelValue', 'applied'])

const rows = ref([]) // [{ asset_type, alias, canonical, enabled }]
const masters = ref([])
const propNames = ref([])
const sceneNames = ref([])
const storyboardedEpisodes = ref(0)
const loading = ref(false)
const saving = ref(false)

function canonicalOptions(type) {
  if (type === 'prop') return propNames.value
  if (type === 'scene') return sceneNames.value
  return masters.value.map((m) => m.name)
}

watch(() => props.modelValue, async (v) => {
  if (!v) return
  await load()
})

async function load() {
  if (!props.projectId) return
  loading.value = true
  try {
    const r = await api.getAssetAliases(props.projectId)
    rows.value = (r.aliases || []).map((x) => ({
      asset_type: x.asset_type || 'character',
      alias: x.alias || '',
      canonical: x.canonical || '',
      enabled: Boolean(x.enabled),
    }))
    masters.value = r.masters || []
    propNames.value = r.props || []
    sceneNames.value = r.scenes || []
    storyboardedEpisodes.value = r.storyboardedEpisodes || 0
  } catch (e) {
    toastError('加载命名规则失败', { detail: String(e.message || e) })
  } finally {
    loading.value = false
  }
}

function addRow(assetType) {
  rows.value.push({ asset_type: assetType, alias: '', canonical: '', enabled: true })
}

function removeRow(i) {
  rows.value.splice(i, 1)
}

function close() {
  if (saving.value) return
  emit('update:modelValue', false)
}

function cleanPayload() {
  return rows.value
    .map((r) => ({ asset_type: r.asset_type, alias: String(r.alias || '').trim(), canonical: String(r.canonical || '').trim(), enabled: !!r.enabled }))
    .filter((r) => r.alias && r.canonical && r.alias !== r.canonical)
}

async function saveOnly() {
  saving.value = true
  try {
    const r = await api.saveAssetAliases(props.projectId, cleanPayload())
    rows.value = (r.aliases || []).map((x) => ({ asset_type: x.asset_type, alias: x.alias, canonical: x.canonical, enabled: Boolean(x.enabled) }))
    toastSuccess('命名规则已保存，之后提取与落库自动按规则归一')
    return true
  } catch (e) {
    toastError('保存失败', { detail: String(e.message || e) })
    return false
  } finally {
    saving.value = false
  }
}

async function saveAndApply() {
  const hasChar = cleanPayload().some((r) => r.asset_type === 'character' && r.enabled)
  if (!hasChar) { await saveOnly(); return }
  const ok = await confirmDialog({
    title: '把角色别名应用到剧本？',
    description: '先保存上方规则，再把启用的角色规则写进各集剧本的「人物」行和说话人署名（引号里的台词一字不改）。这样分镜的说话人才能精准挂上角色参考图和音色。',
    details: [
      { label: '已做分镜的集', value: storyboardedEpisodes.value ? `${storyboardedEpisodes.value} 集已做分镜，将自动跳过不改` : '暂无分镜，所有有剧本的集都可安全应用' },
      { label: '已有角色资产', value: '会自动同步本集角色名与主档绑定，不误判资产过期' },
    ],
    confirmText: '保存并应用',
  })
  if (!ok) return
  const saved = await saveOnly()
  if (!saved) return
  saving.value = true
  try {
    const r = await api.applyCharacterAliases(props.projectId)
    toastSuccess(`已应用到 ${r.appliedEpisodes} 集（共统一 ${r.totalChanges} 处标签）` + (r.skippedWithStoryboard?.length ? `；跳过 ${r.skippedWithStoryboard.length} 集` : ''))
    emit('applied', r)
    emit('update:modelValue', false)
  } catch (e) {
    toastError('应用别名失败（已回滚）', { detail: String(e.message || e) })
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <Teleport to="body">
    <div v-if="modelValue" class="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm" @click.self="close">
      <div class="flex max-h-[90vh] w-full max-w-4xl flex-col overflow-hidden rounded-card border border-border bg-bg-secondary shadow-pop" role="dialog" aria-modal="true" aria-label="全剧命名规则">
        <header class="flex items-start justify-between gap-4 border-b border-border px-6 py-4">
          <div>
            <h2 class="text-base font-semibold text-text-primary">全剧命名规则（同一角色 / 道具跨集统一叫法）</h2>
            <p class="mt-1 text-xs leading-5 text-text-muted">解决「第 1 集叫宁王萧珩、第 5 集叫宁王」「旧册子 / 手记变两件道具」的裂变。规则保存后，提资产时 AI 会按规则起名，落库前代码还会强制再归一一次。</p>
          </div>
          <button class="h-8 w-8 rounded-control text-text-secondary hover:bg-bg-card hover:text-text-primary" :disabled="saving" @click="close">✕</button>
        </header>

        <div class="min-h-0 flex-1 overflow-y-auto px-6 py-4">
          <div class="mb-3 flex flex-wrap items-center gap-2 text-xs">
            <button type="button" class="rounded-control border border-border px-3 py-1.5 text-text-secondary hover:border-accent/50 hover:text-accent" @click="addRow('character')">+ 角色规则</button>
            <button type="button" class="rounded-control border border-border px-3 py-1.5 text-text-secondary hover:border-accent/50 hover:text-accent" @click="addRow('prop')">+ 道具规则</button>
            <button type="button" class="rounded-control border border-border px-3 py-1.5 text-text-secondary hover:border-accent/50 hover:text-accent" @click="addRow('scene')">+ 场景规则</button>
            <span class="ml-auto text-text-muted">提示：左边填剧本/AI 里可能出现的叫法，右边填统一的正式名。</span>
          </div>

          <div v-if="loading" class="py-8 text-center text-xs text-text-muted">加载中…</div>
          <div v-else class="overflow-hidden rounded-card border border-border">
            <table class="w-full text-left text-xs">
              <thead class="bg-bg-card/70 text-text-muted">
                <tr>
                  <th class="px-3 py-2">类型</th>
                  <th class="px-3 py-2">原叫法（别名）</th>
                  <th class="px-3 py-2">统一成</th>
                  <th class="px-3 py-2">启用</th>
                  <th class="px-3 py-2"></th>
                </tr>
              </thead>
              <tbody>
                <tr v-if="!rows.length">
                  <td colspan="5" class="px-3 py-8 text-center text-text-muted">还没有命名规则，点上方按钮添加（例如：道具「旧册子」→「手记」）</td>
                </tr>
                <tr v-for="(r, i) in rows" :key="i" class="border-t border-border/60">
                  <td class="px-3 py-2">
                    <select v-model="r.asset_type" class="rounded border border-border bg-bg-primary px-2 py-1 text-text-primary">
                      <option value="character">角色</option>
                      <option value="prop">道具</option>
                      <option value="scene">场景</option>
                    </select>
                  </td>
                  <td class="px-3 py-2">
                    <input v-model="r.alias" :list="`alias-opts-${i}`" placeholder="如：陆大人" class="w-full rounded border border-border bg-bg-primary px-2 py-1 text-text-primary outline-none focus:border-accent">
                    <datalist :id="`alias-opts-${i}`">
                      <option v-for="n in canonicalOptions(r.asset_type)" :key="n" :value="n" />
                    </datalist>
                  </td>
                  <td class="px-3 py-2">
                    <input v-model="r.canonical" :list="`canon-opts-${i}`" placeholder="如：宗正寺卿" class="w-full rounded border border-border bg-bg-primary px-2 py-1 text-text-primary outline-none focus:border-accent">
                    <datalist :id="`canon-opts-${i}`">
                      <option v-for="n in canonicalOptions(r.asset_type)" :key="n" :value="n" />
                    </datalist>
                  </td>
                  <td class="px-3 py-2"><input v-model="r.enabled" type="checkbox"></td>
                  <td class="px-3 py-2 text-right"><button type="button" class="text-text-muted hover:text-danger" @click="removeRow(i)">删除</button></td>
                </tr>
              </tbody>
            </table>
          </div>

          <div class="mt-4 rounded-control border border-border/60 bg-bg-primary/40 px-3.5 py-3 text-xs leading-5 text-text-secondary">
            <p><b class="text-text-primary">角色和道具有什么区别？</b></p>
            <p>· <b>道具规则</b>：保存后自动对所有后续资产提取和落库生效（跨集同名道具还会自动继承已有的描述和参考图，不重复出图）。</p>
            <p>· <b>角色规则</b>：光保存还不够——因为分镜要求「说话人署名 = 角色名」，所以建议点右下角「保存并把角色规则写进剧本」，把剧本里的旧署名统一成主名。已做分镜的集会保护性跳过。</p>
          </div>
        </div>

        <footer class="flex items-center justify-between border-t border-border px-6 py-3.5">
          <button type="button" class="text-xs text-text-muted hover:text-text-secondary" :disabled="saving" @click="close">关闭</button>
          <div class="flex gap-2">
            <button type="button" class="rounded-control border border-border px-4 py-2 text-xs text-text-secondary hover:bg-bg-card disabled:opacity-50" :disabled="saving" @click="saveOnly">仅保存规则</button>
            <button type="button" class="rounded-control bg-accent px-4 py-2 text-xs font-semibold text-black hover:bg-accent-hover disabled:opacity-50" :disabled="saving" @click="saveAndApply">
              {{ saving ? '处理中…' : '保存并把角色规则写进剧本' }}
            </button>
          </div>
        </footer>
      </div>
    </div>
  </Teleport>
</template>
