<script setup>
import { ref, computed, watch } from 'vue'
import { useProjectStore } from '../../stores/project'
import { cleanSceneTitle } from '../../utils/storyboardWorkbench'
import { useVideoThumbs } from '../../composables/useVideoThumbs'

const props = defineProps({
  items: { type: Array, default: () => [] },
  selectedSegmentId: { type: [Number, String], default: null },
  jobsBySeg: { type: Object, default: () => ({}) },
  stageSegments: { type: Object, default: () => ({}) },
  errorsByShot: { type: Object, default: () => ({}) },
})
const emit = defineEmits(['select', 'collapse'])
const store = useProjectStore()
const { thumbs, requestThumb } = useVideoThumbs()

const groupMode = ref('scene')
const filter = ref('all')
const closedScenes = ref(new Set())

const limitsText = computed(() => `${store.shotDurationLimits?.min ?? 4}–${store.shotDurationLimits?.max ?? 15}`)

// 分镜级异常计数（与右栏镜头卡同源：userErrors 合计，浮点假错源头已消不会误亮红点）
function issueCountOf(item) {
  let n = 0
  for (const sh of item?.shots || []) n += (props.errorsByShot?.[sh.id]?.length || 0)
  return n
}

function statOf(item) {
  const j = props.jobsBySeg[item.segId] || { okCount: 0, failCount: 0 }
  const isGenerating = item.isGenerating || false
  let stClass = 'st-warn', stText = '未出片', title = '本分镜还没有成片视频'
  if (isGenerating) { stClass = 'st-info'; stText = '出片中…'; title = '本段正在云端出片' }
  else if (item.videoUrl && item.videoStale) { stClass = 'st-warn'; stText = '成片过时'; title = '分镜或声音在出片后改过；旧片仍可播放，重出才会更新' }
  else if (item.videoUrl) { stClass = 'st-ok'; stText = '已出片'; title = '已有成片' }
  return { ...j, isGenerating, stClass, stText, title }
}

const passFilter = (item) => {
  const s = statOf(item)
  switch (filter.value) {
    case 'unproduced': return !item.videoUrl && !s.isGenerating
    case 'produced': return !!item.videoUrl
    case 'stale': return !!item.videoUrl && !!item.videoStale
    case 'multi': return item.shots.length > 1
    case 'failed': return s.failCount > 0
    default: return true
  }
}

const groups = computed(() => {
  if (groupMode.value === 'flat') return [{ key: 'flat', scene: null, items: props.items.filter(passFilter) }]
  const map = new Map()
  for (const item of props.items) {
    if (!map.has(item.scene.id)) map.set(item.scene.id, { key: item.scene.id, scene: item.scene, items: [] })
    map.get(item.scene.id).items.push(item)
  }
  return [...map.values()]
    .map((g) => ({ ...g, allItems: g.items, items: g.items.filter(passFilter) }))
    .filter((g) => g.items.length > 0)
})
const totalShown = computed(() => groups.value.reduce((n, g) => n + g.items.length, 0))

function toggleScene(id) {
  const s = new Set(closedScenes.value)
  if (s.has(id)) s.delete(id)
  else s.add(id)
  closedScenes.value = s
}

function coverOf(item) {
  if (item.videoUrl && thumbs[item.videoUrl]) return thumbs[item.videoUrl]
  const segCtx = props.stageSegments[item.segId]
  if (segCtx?.posterUrl) return segCtx.posterUrl
  if (item.segRow?.continuityUrl) return item.segRow.continuityUrl
  const refs = segCtx?.refs || []
  const firstImg = (refs.find((r) => r.kind === 'scene' && r.imageUrl) || refs.find((r) => r.imageUrl))?.imageUrl
  return firstImg || ''
}
watch(groups, (gs) => {
  for (const g of gs) {
    for (const item of g.items.slice(0, 40)) {
      if (item.videoUrl) requestThumb(item.videoUrl)
    }
  }
}, { immediate: true, deep: false })
</script>

<template>
  <aside class="left-rail">
    <div class="lr-head">
      <div class="lr-title-row">
        <span class="lr-title">分镜目录</span>
        <span class="count-badge">{{ items.length }}</span>
        <button type="button" class="lr-collapse-btn" title="收起分镜目录，让出宽度给中央视频区" aria-label="收起分镜目录" @click="emit('collapse')">«</button>
      </div>
      <div class="seg-ctrl">
        <div class="seg-switch">
          <button type="button" :class="{ on: groupMode === 'scene' }" @click="groupMode = 'scene'">按场分组</button>
          <button type="button" :class="{ on: groupMode === 'flat' }" @click="groupMode = 'flat'">全部平铺</button>
        </div>
        <select v-model="filter" class="lr-filter" title="筛选分镜">
          <option value="all">全部</option>
          <option value="unproduced">未出片</option>
          <option value="produced">已出片</option>
          <option value="stale">成片过时</option>
          <option value="multi">多镜头</option>
          <option value="failed">含失败</option>
        </select>
      </div>
    </div>

    <div class="lr-list">
      <template v-if="groups.length && items.length">
        <div v-for="g in groups" :key="g.key" class="scene-group">
          <template v-if="g.scene">
            <div
              class="sg-head"
              :title="`${g.scene.title}（本筛选显示 ${g.items.length} / 共 ${g.allItems.length} 个分镜）`"
              @click="toggleScene(g.scene.id)"
            >
              <span class="sg-caret">{{ closedScenes.has(g.scene.id) ? '▸' : '▾' }}</span>
              <span class="sg-name">第{{ g.scene.sceneNumber }}场 · {{ cleanSceneTitle(g.scene.title) }}</span>
            </div>
            <div v-if="!closedScenes.has(g.scene.id)" class="sg-items">
              <button
                v-for="item in g.items"
                :key="item.key"
                type="button"
                class="seg-item"
                :class="{ cur: item.segId === selectedSegmentId }"
                :title="`${cleanSceneTitle(g.scene.title)} · ${item.shots.length} 个镜头 · ${statOf(item).title} · 成功 ${statOf(item).okCount} 次 / 失败 ${statOf(item).failCount} 次`"
                @click="emit('select', item.segId)"
              >
                <div class="seg-thumb">
                  <img v-if="coverOf(item)" :src="coverOf(item)" alt="" loading="lazy" />
                  <span v-else class="seg-ph-icon">▶</span>
                  <span v-if="item.shots.length > 1" class="sth-n">{{ item.shots.length }}镜</span>
                  <span v-if="issueCountOf(item)" class="seg-err-dot" :title="`本段有 ${issueCountOf(item)} 处异常需要调整，点进分镜可逐处处理`">{{ issueCountOf(item) }}</span>
                </div>
                <div class="seg-info">
                  <div class="seg-row1">
                    <span class="seg-name">分镜 {{ item.code }}</span>
                    <span class="seg-dur">{{ Math.round(item.durationSum * 10) / 10 }}s</span>
                  </div>
                  <div class="seg-row2">
                    <span :class="statOf(item).stClass" :title="statOf(item).title">{{ statOf(item).stText }}</span>
                    <span class="seg-ver">{{ statOf(item).okCount }} 版</span>
                  </div>
                </div>
              </button>
            </div>
          </template>
          <template v-else>
            <div class="sg-items">
              <button
                v-for="item in g.items"
                :key="item.key"
                type="button"
                class="seg-item"
                :class="{ cur: item.segId === selectedSegmentId }"
                :title="`第${item.scene.sceneNumber}场 · ${item.shots.length} 个镜头 · ${statOf(item).title}`"
                @click="emit('select', item.segId)"
              >
                <div class="seg-thumb">
                  <img v-if="coverOf(item)" :src="coverOf(item)" alt="" loading="lazy" />
                  <span v-else class="seg-ph-icon">▶</span>
                  <span v-if="item.shots.length > 1" class="sth-n">{{ item.shots.length }}镜</span>
                  <span v-if="issueCountOf(item)" class="seg-err-dot" :title="`本段有 ${issueCountOf(item)} 处异常需要调整，点进分镜可逐处处理`">{{ issueCountOf(item) }}</span>
                </div>
                <div class="seg-info">
                  <div class="seg-row1">
                    <span class="seg-name">分镜 {{ item.code }}</span>
                    <span class="seg-dur">{{ Math.round(item.durationSum * 10) / 10 }}s</span>
                  </div>
                  <div class="seg-row2">
                    <span :class="statOf(item).stClass">{{ statOf(item).stText }}</span>
                    <span class="seg-ver">{{ statOf(item).okCount }} 版</span>
                  </div>
                </div>
              </button>
            </div>
          </template>
        </div>
      </template>
      <div v-else style="padding:20px;color:var(--text-3);font-size:12px;line-height:1.7">
        {{ items.length ? '当前筛选条件下没有分镜' : '还没有分镜脚本' }}
      </div>
    </div>

    <div class="lr-foot">
      <div><b>分镜</b>：一次出片（{{ limitsText }} 秒）</div>
      <div style="margin-top:2px">内含多个小镜头，出片自动切换</div>
    </div>
  </aside>
</template>
