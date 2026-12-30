<script setup>
import { ref, computed, onMounted, onBeforeUnmount } from 'vue'
import { useProjectStore } from '../../stores/project'
import { ASPECT_RATIO_OPTIONS } from '../../constants/app'
import StyleBadge from '../StyleBadge.vue'

const props = defineProps({
  issueCount: { type: Number, default: 0 },
  scanning: { type: Boolean, default: false },
  hasShots: { type: Boolean, default: false },
  sceneCount: { type: Number, default: 0 },
  segmentCount: { type: Number, default: 0 },
  shotCount: { type: Number, default: 0 },
  durationSum: { type: Number, default: 0 },
  producedCount: { type: Number, default: 0 },
  playingAll: { type: Boolean, default: false },
  confirming: { type: Boolean, default: false },
  clearing: { type: Boolean, default: false },
})
const emit = defineEmits(['open-qc', 'toggle-play-all', 'reextract', 'import', 'clear', 'confirm-only', 'confirm-enter', 'go-video'])
const store = useProjectStore()

const ratioLabel = computed(() => {
  const opt = ASPECT_RATIO_OPTIONS.find((o) => o.value === store.aspectRatio)
  if (opt) return `${opt.label} ${opt.desc || ''}`.trim()
  const m = String(store.aspectRatio || '').match(/(\d+:\d+)/)
  return m ? m[1] : '16:9'
})
const roundedDur = computed(() => Math.round((Number(props.durationSum) || 0) * 10) / 10)

const moreOpen = ref(false)
const moreRef = ref(null)
function onDocClick(e) {
  if (moreOpen.value && moreRef.value && !moreRef.value.contains(e.target)) moreOpen.value = false
}
onMounted(() => document.addEventListener('click', onDocClick))
onBeforeUnmount(() => document.removeEventListener('click', onDocClick))
function menuClick(fn) {
  moreOpen.value = false
  fn()
}
</script>

<template>
  <div class="toolbar">
    <div class="tbl">
      <span class="tbl-title">分镜脚本</span>
      <span class="tbl-stats">
        <b>{{ sceneCount }}</b> 场 · <b>{{ segmentCount }}</b> 个分镜 · <b>{{ shotCount }}</b> 镜头 · 共 <b>{{ roundedDur }}s</b>
      </span>
      <button
        v-if="hasShots"
        type="button"
        class="pill"
        :class="issueCount > 0 ? 'pill-calm' : 'pill-ok'"
        :title="issueCount > 0 ? '点击查看待调整清单、一键处理与机检建议' : '点击查看内容核对与优化建议（不阻断出片）'"
        @click="emit('open-qc')"
      >{{ scanning ? '扫描中…' : (issueCount > 0 ? `开拍前小调整（${issueCount}）` : '✓ 检查过了，可以顺利出片') }} ▾</button>
      <span v-else class="pill" style="color:var(--text-3);background:rgba(255,255,255,0.05)">尚未生成分镜</span>
      <span
        v-if="hasShots"
        class="pill"
        :class="producedCount === segmentCount ? 'pill-ok' : ''"
        :style="producedCount !== segmentCount ? 'color:var(--text-2);background:rgba(255,255,255,0.05)' : ''"
      >{{ producedCount }}/{{ segmentCount }} 分镜已出片</span>
    </div>

    <div class="tbr">
      <span class="meta-chip" title="当前项目统一画风（在画风页修改）"><StyleBadge /></span>
      <span class="meta-chip" title="画面宽高比（项目级设置）">{{ ratioLabel }}</span>
      <button
        type="button"
        class="btn btn-line btn-sm"
        :class="{ on: playingAll }"
        :disabled="!producedCount"
        :title="playingAll ? '停止按顺序连续播放成片' : '按顺序连续播放本集所有已出片分镜的成片视频'"
        @click="emit('toggle-play-all')"
      >{{ playingAll ? '■ 停止连播' : '成片连播' }}</button>

      <div ref="moreRef" class="more-wrap">
        <button type="button" class="btn btn-line btn-sm" :class="{ on: moreOpen }" @click.stop="moreOpen = !moreOpen">更多 ▾</button>
        <div v-if="moreOpen" class="dropdown top-dd" @click.stop>
          <button type="button" :disabled="store.aiLoading" @click="menuClick(() => emit('reextract'))">
            <span>{{ store.storyboardSource === 'imported' ? '重新提取（覆盖导入）' : '重新提取分镜' }}</span>
          </button>
          <button type="button" @click="menuClick(() => emit('import'))"><span>导入分镜脚本</span></button>
          <div class="dd-sep"></div>
          <button type="button" class="danger" :disabled="clearing" @click="menuClick(() => emit('clear'))">
            <span>{{ clearing ? '清空中…' : '清空分镜' }}</span>
          </button>
        </div>
      </div>

      <span class="v-sep"></span>
      <template v-if="store.storyboardConfirmed">
        <span class="pill pill-ok" title="当前分镜已人工确认">已确认</span>
        <button type="button" class="btn btn-primary btn-sm" @click="emit('go-video')">进入短片创作 →</button>
      </template>
      <template v-else>
        <button type="button" class="btn btn-line btn-sm" :disabled="confirming || !hasShots || store.aiLoading" @click="emit('confirm-only')">
          {{ confirming ? '确认中…' : '确认分镜' }}
        </button>
        <button type="button" class="btn btn-primary btn-sm" :disabled="confirming || !hasShots || store.aiLoading" @click="emit('confirm-enter')">
          {{ confirming ? '确认中…' : '进入短片创作 →' }}
        </button>
      </template>
    </div>
  </div>
</template>
