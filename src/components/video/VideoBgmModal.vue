<script setup>
import { computed, onBeforeUnmount, reactive, ref } from 'vue'
import { toastWarn } from '../../services/dialog'
import VideoModal from './VideoModal.vue'

const props = defineProps({
  mode: { type: String, default: 'none' },
  globalBgm: { type: String, default: '' },
  segBgm: { type: Object, default: () => ({}) },
  bgmFiles: { type: Array, default: () => [] },
  segments: { type: Array, default: () => [] },
  saving: { type: Boolean, default: false },
})
const emit = defineEmits(['close', 'save'])

const draft = reactive({
  mode: ['none', 'global', 'segment'].includes(props.mode) ? props.mode : 'none',
  globalBgm: props.globalBgm || props.bgmFiles?.[0] || '',
  segBgm: { ...(props.segBgm || {}) },
})

const MODES = [
  { key: 'none', title: '不配音乐', desc: '只保留每个分镜视频自己的对白、音效与底噪。' },
  { key: 'global', title: '整集统一一首', desc: '整集所有分镜铺同一首曲子。' },
  { key: 'segment', title: '按分镜各配', desc: '每个分镜单独选曲或留空，切换点按分镜边界自动对齐。' },
]

const EFFECT_TEXT = {
  none: '不配音乐。导出整集只带视频原声。',
  global: '整集统一一首。所有分镜铺所选曲子，按分镜各配不使用。',
  segment: '按分镜各配。每个分镜选曲或留空，整集统一配乐不使用。',
}
const effectText = computed(() => EFFECT_TEXT[draft.mode] || EFFECT_TEXT.none)

const audioRef = ref(null)
const playingName = ref('')

function stopAudio() {
  const a = audioRef.value
  if (a) {
    try { a.pause() } catch { /* ignore */ }
  }
  playingName.value = ''
}

function togglePreview() {
  const name = draft.globalBgm || props.bgmFiles[0] || ''
  if (!name) {
    toastWarn('曲库暂无音乐文件可试听')
    return
  }
  const a = audioRef.value
  if (!a) return
  if (!a.paused && a.dataset.cur === name) {
    a.pause()
    playingName.value = ''
    return
  }
  stopAudio()
  a.src = '/uploads/bgm/' + encodeURIComponent(name)
  a.dataset.cur = name
  a.play()
    .then(() => { playingName.value = name })
    .catch(() => { playingName.value = ''; toastWarn('试听加载失败（本机后端需正在运行）') })
}

function onGlobalChange() {
  stopAudio()
}

function handleClose() {
  if (props.saving) return
  stopAudio()
  emit('close')
}

function onSave() {
  if (props.saving) return
  if (draft.mode === 'global' && !draft.globalBgm) {
    toastWarn('请选择整集背景音乐')
    return
  }
  stopAudio()
  emit('save', {
    mode: draft.mode,
    globalBgm: draft.globalBgm,
    segBgm: { ...draft.segBgm },
  })
}

onBeforeUnmount(stopAudio)
</script>

<template>
  <VideoModal
    title="配乐设置"
    sub="三种方式只能选一种。导出整集时按这里选的方式配乐。"
    :close-disabled="saving"
    @close="handleClose"
  >
    <div class="effect-banner"><b>当前生效方式：</b>{{ effectText }}</div>

    <div class="mode-cards">
      <label
        v-for="m in MODES"
        :key="m.key"
        class="mode-card"
        :class="{ on: draft.mode === m.key }"
      >
        <input v-model="draft.mode" type="radio" name="bgmMode" :value="m.key" />
        <div>
          <div class="mode-t">{{ m.title }}</div>
          <div class="mode-d">{{ m.desc }}</div>
        </div>
      </label>
    </div>

    <div v-if="draft.mode === 'global'" class="form-row">
      <label class="form-label" for="globalBgmSelect">整集背景音乐</label>
      <div class="flex gap-2">
        <select id="globalBgmSelect" v-model="draft.globalBgm" class="select" aria-label="整集背景音乐" @change="onGlobalChange">
          <option v-if="!bgmFiles.length" value="">暂无曲库文件</option>
          <option v-for="f in bgmFiles" :key="f" :value="f">{{ f }}</option>
        </select>
        <button type="button" class="btn btn-line" @click="togglePreview">
          {{ playingName ? '暂停' : '试听' }}
        </button>
      </div>
    </div>

    <div v-if="draft.mode === 'segment'" class="form-row">
      <label class="form-label">各分镜配乐（没选曲的保持安静）</label>
      <div v-for="s in segments" :key="s.key" class="seg-bgm-row">
        <span>分镜 {{ s.code }} <span class="muted">· {{ Math.round(s.duration) }}s</span></span>
        <select
          v-model="draft.segBgm[s.key]"
          class="select"
          :aria-label="'分镜 ' + s.code + ' 配乐'"
        >
          <option value="">无配乐（安静）</option>
          <option v-for="f in bgmFiles" :key="f" :value="f">{{ f }}</option>
        </select>
      </div>
    </div>

    <audio ref="audioRef" preload="none" @pause="playingName = ''" @ended="playingName = ''"></audio>

    <template #foot>
      <button type="button" class="btn btn-line" :disabled="saving" @click="handleClose">取消</button>
      <button type="button" class="btn btn-primary btn-lg" :disabled="saving" @click="onSave">
        {{ saving ? '保存中…' : '保存' }}
      </button>
    </template>
  </VideoModal>
</template>
