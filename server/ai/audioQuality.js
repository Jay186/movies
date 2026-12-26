// 参考音色素材体检（2026-10-20 新增 · 管线准入层）
//
// ── 为什么需要它 ──────────────────────────────────────────────────────────
// 音色好不好，此前只能等成片出来靠耳朵听。而「参考音有问题」这件事在出片前
// 是**完全静默**的：上传接口原样写盘（零转码），提示词声明也照常生成，
// 没有任何一环会告诉你「这段参考音太短 / 底噪太大 / 两个角色的音色太像」。
//
// 本模块把「什么样的参考音才算合格」变成可计算的指标，在**上传时**就给出结论。
// 与具体剧本、角色、台词无关 —— 换任何内容都同样生效。
//
// ── 指标口径（可机检的部分）──────────────────────────────────────────────
//  · 时长      —— MiniMax H3 官方约束 单段 [2,15] 秒
//  · 有效发声占比 —— 低于 50% 说明大量静音/空白，模型能学到的音色样本太少
//  · 削波      —— 爆音会让音色样本失真，且无法事后修复
//  · 底噪      —— 非发声段电平过高说明录音环境嘈杂，会被一起学进去
//  · F0 中位与抖动 —— 抖动过大说明语调起伏剧烈，模型容易把语调当音色
//  · 区分度    —— 同集两个角色参考音之间的 F0 差与谱相似度（这是「音色像不像」
//                 里唯一能客观量化的一项）
//
// ⚠ 边界：本模块**测不出**「语气对不对」。参考音是祝福朗读腔、角色该是赖床撒娇腔
//   这类语义问题不在可机检范围内 —— H3 官方对参考音频的职能定义是
//   "Voice timbre and delivery"，语气会被一起迁移，只能靠素材本身或后期 TTS 解决。
//   所以体检只判「素材够不够格」，不判「素材合不合适」。

import fs from 'node:fs'
import { runFfmpeg } from './ffmpeg.js'

// ── 阈值（集中登记，改这里不要散落到调用方）──────────────────────────────
export const REF_AUDIO_LIMITS = {
  minDuration: 2,      // 官方硬下限（低于直接提交失败，不是我们加的）
  maxDuration: 15,     // 官方硬上限
  minVoicedRatio: 0.5, // 有效发声占比下限
  maxClipRatio: 0.001, // 削波采样占比上限
  maxNoiseFloorDb: -45,// 非发声段电平上限（高于此值 = 环境嘈杂）
  maxF0Jitter: 2.0,    // F0 抖动上限（半音）
  // 区分度：同集两个角色之间
  minF0GapHz: 25,      // F0 中位差下限
  maxLtasSimilarity: 0.9, // 长时平均谱余弦相似度上限（越接近 1 越像）
}

const ANALYSIS_SR = 16000

/** 用 ffmpeg 解出 16k 单声道 float 样本 */
async function decodeToMono(file) {
  const tmp = `${file}.pcm`
  try {
    await runFfmpeg([
      '-hide_banner', '-loglevel', 'error',
      '-i', file, '-ac', '1', '-ar', String(ANALYSIS_SR), '-f', 'f32le', tmp,
    ])
    const buf = fs.readFileSync(tmp)
    const x = new Float64Array(buf.length / 4)
    // Float32Array → Float64Array（后续都按 float64 算，避免累积误差）
    const view = new Float32Array(buf.buffer, buf.byteOffset, buf.length / 4)
    for (let i = 0; i < view.length; i++) x[i] = view[i]
    return x
  } finally {
    try { fs.unlinkSync(tmp) } catch { /* 忽略清理失败 */ }
  }
}

/** 分帧 RMS（默认 20ms 窗 / 10ms 跳） */
function frameRms(x, sr, winSec = 0.02, hopSec = 0.01) {
  const w = Math.max(1, Math.round(sr * winSec))
  const h = Math.max(1, Math.round(sr * hopSec))
  const out = []
  for (let i = 0; i + w <= x.length; i += h) {
    let s = 0
    for (let k = 0; k < w; k++) s += x[i + k] * x[i + k]
    out.push(Math.sqrt(s / w))
  }
  return out
}

const toDb = (v) => 20 * Math.log10(Math.max(v, 1e-10))

/**
 * 逐帧基频（自相关 + 抛物线插值）
 * 只采信相关性足够高的帧，避免把清音/噪声帧的伪周期当基频。
 */
function f0Track(x, sr, { fmin = 70, fmax = 450, winSec = 0.04, hopSec = 0.01 } = {}) {
  const w = Math.round(sr * winSec)
  const h = Math.round(sr * hopSec)
  const lo = Math.floor(sr / fmax)
  const hi = Math.min(Math.floor(sr / fmin), w - 2)
  const out = []
  for (let i = 0; i + w <= x.length; i += h) {
    const seg = x.slice(i, i + w)
    let mean = 0
    for (let k = 0; k < w; k++) mean += seg[k]
    mean /= w
    let energy = 0
    for (let k = 0; k < w; k++) { seg[k] -= mean; energy += seg[k] * seg[k] }
    if (Math.sqrt(energy / w) < 0.01) continue
    // 预加重，压低低频主导、突出基频峰
    const pre = new Float64Array(w)
    pre[0] = seg[0]
    for (let k = 1; k < w; k++) pre[k] = seg[k] - 0.97 * seg[k - 1]
    const corr = new Float64Array(w)
    for (let lag = 0; lag < w; lag++) {
      let s = 0
      for (let k = 0; k + lag < w; k++) s += pre[k] * pre[k + lag]
      corr[lag] = s
    }
    if (corr[0] <= 0) continue
    const norm = corr[0]
    let bestLag = -1
    let bestVal = 0
    for (let lag = lo; lag <= hi; lag++) {
      const v = corr[lag] / norm
      if (v > bestVal) { bestVal = v; bestLag = lag }
    }
    if (bestLag < 0 || bestVal < 0.35) continue
    // 抛物线插值求亚采样精度
    let f0 = sr / bestLag
    if (bestLag > 0 && bestLag < w - 1) {
      const a = corr[bestLag - 1] / norm
      const b = bestVal
      const c = corr[bestLag + 1] / norm
      const denom = a - 2 * b + c
      if (denom !== 0) {
        const d = (a - c) / (2 * denom)
        if (Math.abs(d) < 1) f0 = sr / (bestLag + d)
      }
    }
    if (f0 >= fmin && f0 <= fmax) out.push(f0)
  }
  return out
}

/** 迭代式 radix-2 FFT（原地，输入长度必须是 2 的幂） */
function fft(re, im) {
  const n = re.length
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]] }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len
    const wr = Math.cos(ang)
    const wi = Math.sin(ang)
    for (let i = 0; i < n; i += len) {
      let cr = 1
      let ci = 0
      for (let k = 0; k < len / 2; k++) {
        const ur = re[i + k]
        const ui = im[i + k]
        const vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci
        const vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr
        re[i + k] = ur + vr
        im[i + k] = ui + vi
        re[i + k + len / 2] = ur - vr
        im[i + k + len / 2] = ui - vi
        const ncr = cr * wr - ci * wi
        ci = cr * wi + ci * wr
        cr = ncr
      }
    }
  }
}

/** 长时平均频谱（对数域）—— 用于跨样本比较音色接近程度 */
function ltasLog(x, sr, nfft = 512, maxFrames = 48) {
  const hop = nfft
  const acc = new Float64Array(nfft / 2 + 1)
  let count = 0
  const win = new Float64Array(nfft)
  for (let k = 0; k < nfft; k++) win[k] = 0.5 - 0.5 * Math.cos(2 * Math.PI * k / (nfft - 1))
  for (let i = 0; i + nfft <= x.length && count < maxFrames; i += hop) {
    const re = new Float64Array(nfft)
    const im = new Float64Array(nfft)
    for (let k = 0; k < nfft; k++) re[k] = x[i + k] * win[k]
    fft(re, im)
    for (let k = 0; k <= nfft / 2; k++) {
      acc[k] += re[k] * re[k] + im[k] * im[k]
    }
    count++
  }
  if (!count) return null
  const out = new Float64Array(nfft / 2 + 1)
  for (let k = 0; k < out.length; k++) out[k] = Math.log10(acc[k] / count + 1e-10)
  return out
}

const cosine = (a, b) => {
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i] }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) + 1e-12)
}

/**
 * 体检单条参考音
 * @param {string} file 音频绝对路径
 * @returns {Promise<object|null>} 指标对象；解析失败返回 null（调用方按"无法判定"处理）
 */
export async function analyzeReferenceAudio(file) {
  let x
  try {
    x = await decodeToMono(file)
  } catch {
    return null
  }
  if (!x || x.length < ANALYSIS_SR * 0.3) return null

  const duration = x.length / ANALYSIS_SR

  let peak = 0
  let clipped = 0
  for (let i = 0; i < x.length; i++) {
    const a = Math.abs(x[i])
    if (a > peak) peak = a
    if (a > 0.99) clipped++
  }

  const frames = frameRms(x, ANALYSIS_SR)
  const peakFrame = frames.length ? Math.max(...frames) : 0
  const thr = peakFrame * Math.pow(10, -30 / 20)
  const voiced = frames.filter((r) => r >= thr)
  const unvoiced = frames.filter((r) => r < thr)
  const voicedRatio = frames.length ? voiced.length / frames.length : 0
  // 注意：RMS 要先对「平方的均值」开方再取 dB。漏掉开方会把功率当幅度，
  // 电平凭空低一半（实测 −63dB 被算成 −119dB），底噪告警将永不触发。
  const noiseFloorDb = unvoiced.length
    ? toDb(Math.sqrt(unvoiced.reduce((s, v) => s + v * v, 0) / unvoiced.length))
    : null

  const f0s = f0Track(x, ANALYSIS_SR)
  let f0Median = null
  let f0Jitter = null
  if (f0s.length >= 5) {
    const sorted = [...f0s].sort((a, b) => a - b)
    const q1 = sorted[Math.floor(sorted.length * 0.1)]
    const q3 = sorted[Math.floor(sorted.length * 0.9)]
    const core = f0s.filter((f) => f >= q1 && f <= q3)
    const use = core.length >= 3 ? core : sorted
    f0Median = use[Math.floor(use.length / 2)]
    let jsum = 0
    for (let i = 1; i < f0s.length; i++) {
      jsum += Math.abs(Math.log2(f0s[i] / f0s[i - 1]) * 12)
    }
    f0Jitter = f0s.length > 1 ? jsum / (f0s.length - 1) : 0
  }

  return {
    durationSec: Number(duration.toFixed(2)),
    peakDb: Number(toDb(peak).toFixed(1)),
    clipRatio: Number((clipped / x.length).toFixed(6)),
    voicedRatio: Number(voicedRatio.toFixed(3)),
    noiseFloorDb: noiseFloorDb == null ? null : Number(noiseFloorDb.toFixed(1)),
    f0MedianHz: f0Median == null ? null : Number(f0Median.toFixed(1)),
    f0JitterSemitone: f0Jitter == null ? null : Number(f0Jitter.toFixed(2)),
    _ltas: ltasLog(x, ANALYSIS_SR),
  }
}

/**
 * 两条参考音之间的区分度。
 * 只比能客观量化的两项：基频差 + 长时平均谱形状。
 */
export function compareReferenceVoices(a, b) {
  if (!a || !b || !a._ltas || !b._ltas || a.f0MedianHz == null || b.f0MedianHz == null) {
    return { comparable: false, reason: '指标不足，无法比较' }
  }
  const f0GapHz = Math.abs(a.f0MedianHz - b.f0MedianHz)
  const similarity = cosine(a._ltas, b._ltas)
  return {
    comparable: true,
    f0GapHz: Number(f0GapHz.toFixed(1)),
    ltasSimilarity: Number(similarity.toFixed(4)),
  }
}

/**
 * 准入判定：把指标翻译成「通过 / 提醒 / 不合格」三档结论。
 * @param {object} m analyzeReferenceAudio 的结果（去掉 _ltas 后对外安全）
 * @returns {Array<{level:'fail'|'warn', code:string, message:string}>}
 */
export function auditReferenceAudio(m) {
  const L = REF_AUDIO_LIMITS
  const out = []
  if (!m) return [{ level: 'warn', code: 'refAudioUnanalyzable', message: '无法解析这段音频，未做质量体检（不影响出片，但建议确认文件是否可正常播放）' }]

  if (m.durationSec < L.minDuration) {
    out.push({ level: 'fail', code: 'refAudioTooShort', message: `时长 ${m.durationSec}s 低于平台下限 ${L.minDuration}s，提交会被拒` })
  }
  if (m.durationSec > L.maxDuration) {
    out.push({ level: 'fail', code: 'refAudioTooLong', message: `时长 ${m.durationSec}s 超过平台上限 ${L.maxDuration}s，请裁短` })
  }
  if (m.clipRatio > L.maxClipRatio) {
    out.push({ level: 'warn', code: 'refAudioClipping', message: `有 ${(m.clipRatio * 100).toFixed(2)}% 采样削顶（爆音），音色样本已失真，建议降低录音音量重录` })
  }
  if (m.voicedRatio < L.minVoicedRatio) {
    out.push({ level: 'warn', code: 'refAudioMostlySilent', message: `只有 ${(m.voicedRatio * 100).toFixed(0)}% 的时长在发声，模型能学到的音色样本偏少，建议录满整段` })
  }
  if (m.noiseFloorDb != null && m.noiseFloorDb > L.maxNoiseFloorDb) {
    out.push({ level: 'warn', code: 'refAudioNoisy', message: `非发声段电平 ${m.noiseFloorDb}dB 偏高，环境噪声会被一起学进去，建议在安静环境重录` })
  }
  if (m.f0JitterSemitone != null && m.f0JitterSemitone > L.maxF0Jitter) {
    out.push({ level: 'warn', code: 'refAudioPitchUnstable', message: `音高抖动 ${m.f0JitterSemitone} 半音偏大，语调起伏剧烈时模型容易把语调当成音色，建议用平稳语气朗读` })
  }
  return out
}

/**
 * 区分度判定：同集两个角色的参考音是否足够不一样。
 * 这是「音色像不像」里唯一能客观量化的一项。
 */
export function auditReferenceDistinctness(cmp) {
  const L = REF_AUDIO_LIMITS
  if (!cmp?.comparable) return []
  const out = []
  const f0Close = cmp.f0GapHz < L.minF0GapHz
  const spectrumClose = cmp.ltasSimilarity > L.maxLtasSimilarity

  if (f0Close) {
    out.push({
      level: 'warn',
      code: 'refAudioF0TooClose',
      message: `两个角色的参考音基频只差 ${cmp.f0GapHz}Hz（建议 ≥${L.minF0GapHz}Hz），模型难以分辨，出片时容易把音色安错人`,
    })
  }
  // 谱相似度**只在基频也接近时**才单独提示，绝不单独成告警。
  // 实测区分度太差：本集两个不同人的参考音谱相似度 0.950，而「同一人不同句子」
  // 是 0.973~0.984 —— 中间只差 0.03，单拿它判「像不像」必然大量误报。
  // 只有当基频也接近（已经告警）时，谱相似才作为佐证加进去，说明"这两条确实难分"。
  if (f0Close && spectrumClose) {
    out.push({
      level: 'warn',
      code: 'refAudioSpectrumTooClose',
      message: `且两者频谱形状也高度接近（相似度 ${cmp.ltasSimilarity.toFixed(3)}），音色区分度不足，建议换差异更明显的素材（如音域、音色厚度明显不同的两段）`,
    })
  }
  return out
}

/** 对外输出前剥离内部字段（_ltas 是 Float64Array，不能进 JSON） */
export function publicAudioMetrics(m) {
  if (!m) return null
  const { _ltas, ...rest } = m
  return rest
}
