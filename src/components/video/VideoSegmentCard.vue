<script setup>
import PipelineSelect from './PipelineSelect.vue'

const props = defineProps({
  seg: { type: Object, required: true },
  pipelineValue: { type: String, required: true },
  isCustomPipeline: { type: Boolean, default: false },
  flash: { type: Boolean, default: false },
  // 批量删除成片的选择态：selectMode 下整卡点击改为勾选，不再触发出片/看片
  selectMode: { type: Boolean, default: false },
  selected: { type: Boolean, default: false },
  selectable: { type: Boolean, default: false },
})
const emit = defineEmits(['action', 'watch', 'update:pipeline', 'toggle-select'])

function toggleSelect() {
  if (!props.selectable) return
  emit('toggle-select')
}

function onThumbClick() {
  if (props.selectMode) { toggleSelect(); return }
  if (props.seg.isBusy) return
  if (props.seg.playableUrl) emit('watch')
  else emit('action')
}

function onCardClick(e) {
  if (props.selectMode) { toggleSelect(); return }
  if (e.target.closest('button, select, a')) return
  if (e.target.closest('.thumb-box')) return // thumb 自己有 click 处理
  primary()
}

function primary() {
  if (props.seg.bucket === 'busy') return
  if (props.seg.bucket === 'needGen') emit('action')
  else emit('watch')
}

function onCardKeydown(e) {
  if (e.target !== e.currentTarget) return
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault()
    if (props.selectMode) toggleSelect()
    else primary()
  }
}
</script>

<template>
  <article
    class="seg-card"
    :class="{ busy: seg.isBusy, 'loc-flash': flash, 'sel-on': selected, 'sel-off': selectMode && !selectable }"
    :data-segment-id="seg.segId"
    :data-seg-key="seg.key"
    tabindex="0"
    :aria-label="'分镜 ' + seg.code"
    @click="onCardClick"
    @keydown="onCardKeydown"
  >
    <div class="thumb-box" @click.stop="onThumbClick">
      <img v-if="seg.coverUrl" class="thumb-img" :src="seg.coverUrl" :alt="'分镜 ' + seg.code + ' 封面'" loading="lazy" />
      <div class="thumb-shade"></div>
      <div v-if="selectMode" class="sel-box" :class="{ on: selected }">
        <svg v-if="selected" class="ic ic-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
      </div>
      <div v-if="!seg.isBusy && (seg.thumbBadgeText || seg.origMissing)" class="thumb-tl">
        <span v-if="seg.origMissing" class="b-tag b-stale">原片已清理</span>
        <span v-else class="b-tag">{{ seg.thumbBadgeText }}</span>
      </div>
      <div v-if="seg.isBusy" class="busy-cover">
        <div class="spin-ring"></div>
        <div>{{ seg.busyLabel || '正在生成视频…' }}</div>
        <div class="busy-bar indet"><i></i></div>
      </div>
      <div v-else-if="seg.playableUrl" class="play-fab">
        <svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 5v14l11-7z" /></svg>
      </div>
    </div>

    <div class="seg-info">
      <div class="si-row1">
        <span class="si-title" :title="'分镜 ' + seg.code">分镜 {{ seg.code }}</span>
        <span class="si-dur">{{ seg.durationText }}s</span>
      </div>
      <div class="si-row2">{{ seg.cutCount }} 个镜头</div>
    </div>

    <div class="seg-foot" :class="{ 'has-pipe': seg.bucket === 'needGen' }">
      <span class="st-label" :class="seg.statusCls" :title="seg.statusTitle">
        <i class="dot" :style="{ background: seg.statusDot }"></i>{{ seg.statusLabel }}
      </span>

      <div v-if="seg.bucket === 'busy' && !selectMode" class="card-actions">
        <button type="button" class="btn btn-sm btn-line" disabled>出片中</button>
      </div>
      <div v-else-if="seg.bucket === 'done' && !selectMode" class="card-actions">
        <button type="button" class="btn btn-sm btn-line" title="播放这个分镜的视频" @click.stop="emit('watch')">
          <svg class="ic ic-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 5v14l11-7z" /></svg>
          播放
        </button>
      </div>
      <div v-else-if="!selectMode" class="card-actions">
        <PipelineSelect
          :model-value="pipelineValue"
          :picked="isCustomPipeline"
          variant="mini"
          :aria-label="'分镜 ' + seg.code + ' 提示词'"
          tip-extra="顶部「提示词」是全局默认；这个小下拉只改当前分镜这一次，不弹确认框。"
          @update:model-value="(v) => emit('update:pipeline', v)"
        />
        <button
          v-if="!seg.isOut"
          type="button"
          class="btn btn-sm btn-brand-line"
          title="按左侧所选提示词通道生成这个分镜"
          @click.stop="emit('action')"
        >出片</button>
        <button
          v-else
          type="button"
          class="btn btn-sm btn-warn-line"
          :title="seg.regenReason || '重新生成这个分镜'"
          @click.stop="emit('action')"
        >重出</button>
      </div>
    </div>
  </article>
</template>
