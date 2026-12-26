<script setup>
import { ref, computed, onBeforeUnmount, watch } from 'vue'
import { buildStoryboardPreview, storyboardPreviewAt } from '../utils/storyboardPreview.js'
const props = defineProps({ scenes: { type: Array, required: true } })
const emit = defineEmits(['close', 'locate'])
const preview = computed(() => buildStoryboardPreview(props.scenes))
const time = ref(0), playing = ref(false), speed = ref(1)
const current = computed(() => storyboardPreviewAt(preview.value, time.value))
let frame = null, last = null
function stop() { playing.value = false; if (frame != null) cancelAnimationFrame(frame); frame = null; last = null }
function tick(now) {
  if (!playing.value) return
  if (last != null) time.value = Math.min(preview.value.duration, time.value + (now - last) / 1000 * speed.value)
  last = now
  if (time.value >= preview.value.duration) stop()
  else frame = requestAnimationFrame(tick)
}
function toggle() { if (playing.value) return stop(); if (time.value >= preview.value.duration) time.value = 0; playing.value = true; last = null; frame = requestAnimationFrame(tick) }
function seek(value) { stop(); time.value = Number(value) }
function locate() { stop(); emit('locate', current.value.shot.shotNumber); emit('close') }
watch(() => props.scenes, () => { stop(); time.value = 0 }, { deep: true })
onBeforeUnmount(stop)
</script>
<template>
  <div class="fixed inset-0 z-[75] flex items-center justify-center bg-black/80 p-4" @click.self="emit('close')">
    <div class="max-h-[90vh] w-full max-w-5xl overflow-y-auto rounded-card border border-border bg-bg-card p-5 text-text-primary">
      <div class="mb-3 flex justify-between"><h3 class="font-medium">分镜连播预演</h3><button @click="emit('close')">关闭</button></div>
      <p class="mb-4 text-xs text-text-muted">按保存的秒数播放静态镜图或文字。台词窗口为估算，无最终配音、口型或动作演出；图像不代表实际成片。时间轴间隙会明确显示。</p>
      <div class="grid gap-4 md:grid-cols-2">
        <div class="flex min-h-64 items-center justify-center overflow-hidden rounded-btn bg-black">
          <img v-if="current.shot?.previewImage" :src="current.shot.previewImage" class="max-h-[50vh] w-full object-contain" :alt="`镜 ${current.shot.shotNumber} 的现有镜图`" />
          <div v-else class="p-6 text-center text-sm text-white/70">{{ current.shot ? '本镜暂无镜图 · 文字预演' : time >= preview.duration ? '预演结束' : '此处存在时间轴间隙' }}</div>
        </div>
        <div v-if="current.shot" class="space-y-3 text-xs">
          <p class="text-sm font-medium">{{ current.shot.sceneTitle }} · 镜 {{ current.shot.shotNumber }} · {{ current.shot.duration }}s</p>
          <p class="text-text-muted">{{ current.shot.purpose || current.shot.goal }}</p>
          <p class="leading-relaxed">{{ current.shot.description }}</p><p class="leading-relaxed text-text-secondary">{{ current.shot.actionNote }}</p>
          <div class="flex flex-wrap gap-2"><span v-for="entry in current.shot.characterPresence || []" :key="entry.name" class="rounded-tag bg-bg-hover px-2 py-1">{{ entry.name }} · {{ entry.mode === 'offscreen' ? '整镜画外' : entry.mode === 'partial' ? '局部入画' : '有画内片段' }}</span></div>
          <p v-if="!(current.shot.characterPresence || []).length" class="text-warn">本镜可见性尚未登记</p>
          <div v-for="(line, i) in current.dialogue" :key="i" class="rounded-btn border border-accent/40 bg-accent/10 p-2"><strong>{{ line.character }}{{ line.voiceover ? '（旁白）' : line.offscreen ? '（此刻画外）' : '' }}</strong>：{{ line.text }}<span class="ml-2 text-text-muted">{{ line.tone }} · 估计占用 {{ line.startTime }}–{{ line.endTime }}s</span></div>
          <p v-if="current.overlap" class="text-warn">此时有多句台词重叠，请核对抢话安排</p>
          <p v-if="current.shot.humanVoice" class="text-text-muted">非台词人声：{{ current.shot.humanVoice }}（未合成）</p>
          <button class="rounded-btn bg-bg-hover px-3 py-2" @click="locate">定位并修改此镜</button>
        </div>
      </div>
      <div class="my-4 flex items-center gap-3 text-xs"><button class="rounded-btn bg-accent px-3 py-2 text-white" :disabled="!preview.shots.length" @click="toggle">{{ playing ? '暂停' : '播放' }}</button><span class="font-mono">{{ time.toFixed(1) }} / {{ preview.duration }}s</span><input :value="time" type="range" min="0" :max="preview.duration" step="0.1" class="flex-1" @input="seek($event.target.value)" /><select v-model.number="speed" class="rounded-btn bg-bg-hover p-2"><option :value="0.5">0.5 倍</option><option :value="1">1 倍</option><option :value="2">2 倍</option></select></div>
      <div class="flex flex-wrap gap-2"><button v-for="shot in preview.shots" :key="shot.id" class="rounded-btn border px-2 py-1 text-xs" :class="current.shot?.id === shot.id ? 'border-accent text-accent' : 'border-border text-text-muted'" @click="seek(shot.start)">{{ shot.shotNumber }} · {{ shot.duration }}s</button></div>
      <p v-for="issue in preview.issues" :key="issue" class="mt-2 text-xs text-danger">{{ issue }}</p>
    </div>
  </div>
</template>
