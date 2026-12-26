import { ref, onBeforeUnmount } from 'vue'
import { toastWarn } from '../services/dialog'

// 音色试听单例播放器：同一时刻只播一条，切分镜/切集/卸载自动停止。
const playingUrl = ref('')
let audioEl = null

function ensureAudio() {
  if (audioEl) return audioEl
  audioEl = new Audio()
  audioEl.addEventListener('ended', () => { playingUrl.value = '' })
  audioEl.addEventListener('error', () => { playingUrl.value = ''; toastWarn('音色试听文件无法播放', { detail: '可能文件已被清理或格式不支持' }) })
  return audioEl
}

export function useVoicePlayer() {
  function stopVoice() {
    playingUrl.value = ''
    if (audioEl) {
      try { audioEl.pause() } catch { /* ignore */ }
    }
  }
  function toggleVoice(url) {
    const u = String(url || '').trim()
    if (!u) return
    const el = ensureAudio()
    if (playingUrl.value === u && !el.paused) {
      el.pause()
      playingUrl.value = ''
      return
    }
    if (el.getAttribute('src') !== u) el.src = u
    playingUrl.value = u
    const p = el.play()
    if (p && p.catch) p.catch(() => { playingUrl.value = '' })
  }
  onBeforeUnmount(stopVoice)
  return { playingUrl, toggleVoice, stopVoice }
}
