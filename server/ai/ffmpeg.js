import ffmpegStaticPath from 'ffmpeg-static'
import { execFileAsync } from './exec.js'

const ffmpegPath = ffmpegStaticPath

const FFMPEG_MAX_BUFFER = 10 * 1024 * 1024

export function runFfmpeg(args, options = {}) {
  return execFileAsync(ffmpegPath, args, { maxBuffer: FFMPEG_MAX_BUFFER, ...options })
}

// ── 段末定格起点探测（2026-10-19）──────────────────────────────────────
// 仅 actionNote 显式设计末秒定格的段会走本探测；这类 H3 源视频常比声明长，
// 合成期 -t 砍尾会把定格一并削掉。连续运动段不调用本探测，按声明时长裁剪。
// 做法：抽小尺寸灰度帧 → 算相邻帧平均绝对差(MAD) → 从后往前找最后一处 MAD 超过阈值的
// 帧，它的下一帧就是定格区起点。
// 为什么不用 scene 检测：H3 视频每帧都有微变化（胶片颗粒/压缩噪声），实测阈值 0.005 下
// 158 帧报 80+ 次"场景切换"，完全无法区分运动与定格。
// 为什么不直接取"最后 1 秒"：那样等于永不砍尾（砍后长度 = 源长），而模型常常给到
// 1.29s 定格（超出规则要求），砍掉多出的 0.29s 才是既保住定格、又最小化时间轴漂移的点。
const STILL_W = 64
const STILL_H = 36

/**
 * @param {string} file 视频绝对路径
 * @param {{ madThreshold?: number }} [opts]
 * @returns {Promise<{frameCount:number, startFrame:number, peakMad:number}|null>}
 *   startFrame：定格区起点帧序号；调用方按 帧数/时长 换算成秒。探测失败返回 null。
 */
export async function probeTailStillness(file, opts = {}) {
  const madThreshold = Number(opts.madThreshold) || 1.2
  let stdout
  try {
    ;({ stdout } = await runFfmpeg([
      '-hide_banner', '-loglevel', 'error', '-i', file,
      '-vf', `scale=${STILL_W}:${STILL_H},format=gray`, '-pix_fmt', 'gray', '-f', 'rawvideo', '-',
    ], { encoding: 'buffer', maxBuffer: FFMPEG_MAX_BUFFER }))
  } catch {
    return null
  }
  const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout || ''), 'binary')
  const frameSize = STILL_W * STILL_H
  const frameCount = Math.floor(buf.length / frameSize)
  if (frameCount < 3) return null
  // diffs[i] = 帧 i 与帧 i+1 之间的平均绝对差
  const diffs = new Array(frameCount - 1)
  for (let i = 0; i < frameCount - 1; i++) {
    const a = buf.subarray(i * frameSize, (i + 1) * frameSize)
    const b = buf.subarray((i + 1) * frameSize, (i + 2) * frameSize)
    let s = 0
    for (let k = 0; k < frameSize; k++) s += Math.abs(a[k] - b[k])
    diffs[i] = s / frameSize
  }
  let lastMoving = -1
  for (let i = 0; i < diffs.length; i++) if (diffs[i] > madThreshold) lastMoving = i
  // 全程无运动（整段静止）→ 定格从头开始
  if (lastMoving < 0) return { frameCount, startFrame: 0, peakMad: 0 }
  return { frameCount, startFrame: lastMoving + 1, peakMad: diffs[lastMoving] }
}

/**
 * 死寂段检测：ffmpeg silencedetect，返回超过 minDur 的静音区间。
 * 用途（2026-10-19 ep32 实测）：H3 源视频在段末定格时会连带停掉声音
 * （seg177/178/179 的静音全落在定格区，最长 1.46s），而本平台 BGM 需用户手工编排
 * （bgm_cues 全库 0 条），没配就是纯死寂。平台改不了 H3 音轨，至少要让它在合成结果里被看见。
 * @returns {Promise<Array<{start:number,end:number,dur:number}>>} 探测失败返回空数组（不阻断合成）
 */
export async function detectSilences(file, opts = {}) {
  const noise = opts.noise || '-40dB'
  const minDur = Number(opts.minDur) || 0.8
  try {
    const { stderr } = await runFfmpeg([
      '-hide_banner', '-i', file, '-af', `silencedetect=noise=${noise}:d=${minDur}`, '-f', 'null', '-',
    ])
    const out = []
    let start = null
    for (const line of String(stderr || '').split('\n')) {
      const mStart = line.match(/silence_start:\s*(-?[\d.]+)/)
      const mEnd = line.match(/silence_end:\s*([\d.]+)/)
      if (mStart) start = Math.max(0, Number(mStart[1]))
      if (mEnd && start != null) {
        const end = Number(mEnd[1])
        if (end > start) out.push({ start, end, dur: Number((end - start).toFixed(2)) })
        start = null
      }
      // 静音延续到文件末尾时 ffmpeg 只有 silence_start，没有 end——补到末尾由调用方按总长处理
      if (mStart && !mEnd && start != null) { /* 留给末尾兜底 */ }
    }
    return out
  } catch {
    return []
  }
}

/**
 * 死寂段检测（滑动 RMS 窗版，2026-12-27）：单段 silencedetect 会被 0.05s 的小声响（如 -38dB）切断，
 * 把 1s 死寂切短成两段漏报。这里解码 16k 单声道 PCM，按 50ms 块算均方能量，对滑窗（默认 0.4s）
 * 内的平均功率判静音，滑窗能平滑短促小声响；连续静音窗合并为区间，返回时长 ≥ minDur 的段。
 * @returns {Promise<Array<{start:number,end:number,dur:number}>|null>} 探测失败返回 null（调用方回退 silencedetect）
 */
export async function detectSilencesRms(file, opts = {}) {
  const minDur = Number(opts.minDur) || 0.8
  const winSec = Math.max(0.1, Number(opts.windowSec) || 0.4)
  const hopSec = 0.05
  const sr = 16000
  const thresholdDb = Number.isFinite(Number(opts.thresholdDb)) ? Math.max(-70, Math.min(-25, Number(opts.thresholdDb))) : -46
  try {
    const { stdout } = await runFfmpeg([
      '-hide_banner', '-loglevel', 'error', '-i', file,
      '-vn', '-ac', '1', '-ar', String(sr), '-f', 'f32le', '-',
    ], { encoding: 'buffer' })
    const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || [])
    const f32 = new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 4))
    const hopLen = Math.round(sr * hopSec)
    const blocks = Math.floor(f32.length / hopLen)
    if (blocks < 1) return null
    const winBlocks = Math.max(1, Math.round(winSec / hopSec))
    if (blocks < winBlocks) return []
    const prefix = new Float64Array(blocks + 1)
    for (let b = 0; b < blocks; b++) {
      let s = 0
      const off = b * hopLen
      for (let j = 0; j < hopLen; j++) s += f32[off + j] * f32[off + j]
      prefix[b + 1] = prefix[b] + s / hopLen
    }
    const out = []
    const flush = (runStart, endBlock) => {
      const start = runStart * hopSec
      const end = Math.min(blocks, endBlock) * hopSec
      if (end - start >= minDur - 1e-6) out.push({ start: +start.toFixed(2), end: +end.toFixed(2), dur: +(end - start).toFixed(2) })
    }
    let runStart = -1
    for (let i = 0; i + winBlocks <= blocks; i++) {
      const mean = (prefix[i + winBlocks] - prefix[i]) / winBlocks
      const quiet = 10 * Math.log10(mean + 1e-12) < thresholdDb
      if (quiet) {
        if (runStart < 0) runStart = i
      } else if (runStart >= 0) {
        flush(runStart, i - 1 + winBlocks)
        runStart = -1
      }
    }
    if (runStart >= 0) flush(runStart, blocks)
    return out
  } catch {
    return null
  }
}

// ── 合成尾音人声保护（2026-12-23）──────────────────────────────────────
// 非定格段源片常比声明时长多出 0.3~0.7s，而模型实际说话位置晚于分镜计划台词时间；按声明时长
// 硬砍 -t 会把尾字切掉（实测段在 13.0s 切点后仍有 -12.6dB 人声）。本函数从头解码 16k 单声道
// PCM（不用 -ss 快进，避免关键帧偏移），按精确样本序号定位 50ms 窗口能量：仅当切点前后确实是
// 人声活跃时才向后延长到第一处连续 200ms 静音并加少量衰减余量；切点本就安静则完全不延长。
// 任何探测异常均回退原声明裁切点，绝不阻断合成。
export async function probeSpeechTailCut(file, cutSec, opts = {}) {
  const cut = Number(cutSec)
  const srcDur = Number(opts.sourceDuration) || 0
  if (!(cut > 0)) return { holdCut: cut || 0, extended: false, reason: 'invalid-cut' }
  if (srcDur > 0 && !(srcDur > cut + 0.01)) return { holdCut: cut, extended: false, reason: 'not-overlong' }
  const maxExtra = Math.min(4, Math.max(0, Number(opts.maxExtra) || 1.5))
  const tailPad = Math.min(0.5, Math.max(0, Number(opts.tailPad) || 0.1))
  const sr = 16000
  try {
    const { stdout } = await runFfmpeg([
      '-hide_banner', '-loglevel', 'error', '-i', file,
      '-vn', '-ac', '1', '-ar', String(sr), '-f', 'f32le', '-',
    ], { encoding: 'buffer' })
    const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || [])
    const f32 = new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 4))
    const totalSec = f32.length / sr
    const hardCap = Math.min(srcDur > 0 ? srcDur : totalSec, cut + maxExtra, totalSec)
    const winLen = Math.round(sr * 0.05)
    const wins = []
    for (let i = Math.max(0, Math.floor((cut - 0.5) * sr)); i + winLen <= f32.length; i += winLen) {
      const t = i / sr
      if (t > hardCap) break
      let s = 0
      for (let j = i; j < i + winLen; j++) s += f32[j] * f32[j]
      wins.push({ t, db: 20 * Math.log10(Math.max(1e-7, Math.sqrt(s / winLen))) })
    }
    if (!wins.length) return { holdCut: cut, extended: false, reason: 'no-samples' }
    const peakDb = Math.max(...wins.map((w) => w.db))
    const activeDb = Math.min(-24, Math.max(-38, peakDb - 20))
    const near = wins.filter((w) => w.t >= cut - 0.10 && w.t < cut + 0.12)
    const nearMax = near.length ? Math.max(...near.map((w) => w.db)) : -100
    if (nearMax < activeDb) return { holdCut: cut, extended: false, reason: 'quiet-at-cut' }
    let speechEnd = cut
    let run = 0
    let runStart = -1
    for (const w of wins) {
      if (w.t < cut - 0.05) continue
      if (w.t >= hardCap) { speechEnd = hardCap; break }
      if (w.db < activeDb) {
        if (run === 0) runStart = w.t
        run++
        if (run >= 4) { speechEnd = Math.max(cut, runStart); break }
      } else {
        run = 0
        speechEnd = Math.min(hardCap, w.t + 0.05)
      }
    }
    const proposed = Math.min(hardCap, speechEnd + tailPad)
    const holdCut = proposed > cut + 0.02 ? Number(proposed.toFixed(3)) : cut
    return { holdCut, extended: holdCut > cut, reason: holdCut > cut ? 'speech-tail' : 'no-extra-needed' }
  } catch {
    return { holdCut: cut, extended: false, reason: 'probe-failed' }
  }
}
