import { reactive } from 'vue'

// 懒生成历史视频缩略图：隐藏 <video preload="metadata"> seek 到约 35% 处用 <canvas> 截帧。
// 全模块共享缓存（Map<videoUrl, dataUrl|''>，'' 表示截帧失败），并发上限 2，零后端 ffmpeg 开销。
const thumbs = reactive({})
const pending = new Map()
const queue = []
let running = 0

function pump() {
  while (running < 2 && queue.length) {
    const task = queue.shift()
    running++
    capture(task.url)
      .then((dataUrl) => { thumbs[task.url] = dataUrl || ''; task.resolve(thumbs[task.url]) })
      .catch(() => { thumbs[task.url] = ''; task.resolve('') })
      .finally(() => {
        running--
        pending.delete(task.url)
        pump()
      })
  }
}

function capture(url) {
  return new Promise((resolve) => {
    let done = false
    const finish = (val) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try { v.removeAttribute('src'); v.load() } catch { /* ignore */ }
      v.remove()
      resolve(val)
    }
    const timer = setTimeout(() => finish(''), 12000)
    const v = document.createElement('video')
    v.muted = true
    v.playsInline = true
    v.preload = 'metadata'
    v.style.display = 'none'
    document.body.appendChild(v)
    v.addEventListener('loadedmetadata', () => {
      const dur = Number(v.duration) || 0
      const t = dur > 1 ? Math.min(dur * 0.35, dur - 0.2) : 0
      try { v.currentTime = t } catch { finish('') }
    })
    v.addEventListener('seeked', () => {
      try {
        if (!v.videoWidth || !v.videoHeight) { finish(''); return }
        const maxW = 320
        const scale = Math.min(1, maxW / v.videoWidth)
        const canvas = document.createElement('canvas')
        canvas.width = Math.max(1, Math.round(v.videoWidth * scale))
        canvas.height = Math.max(1, Math.round(v.videoHeight * scale))
        const ctx = canvas.getContext('2d')
        ctx.drawImage(v, 0, 0, canvas.width, canvas.height)
        finish(canvas.toDataURL('image/jpeg', 0.72))
      } catch { finish('') }
    })
    v.addEventListener('error', () => finish(''))
    v.src = url
  })
}

export function useVideoThumbs() {
  function requestThumb(url) {
    const u = String(url || '').trim()
    if (!u) return
    if (u in thumbs) return
    if (pending.has(u)) return
    pending.set(u, true)
    queue.push({ url: u, resolve: () => {} })
    pump()
  }
  return { thumbs, requestThumb }
}
