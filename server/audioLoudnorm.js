
import fs from 'node:fs'
import path from 'node:path'
import { runFfmpeg } from './ai/ffmpeg.js'

export const PER_SHOT_TARGET = -20
export const FINAL_TARGET = -16
export const DEFAULT_LRA = 11
const TRUE_PEAK = -1.5

// 测量目标与应用目标一致：loudnorm 两遍法的 offset 是相对测量目标计算的。
export async function measureLoudness(file, target = FINAL_TARGET, lra = DEFAULT_LRA) {
  let stderr = ''
  try {
    ;({ stderr } = await runFfmpeg([
      '-hide_banner', '-nostats',
      '-i', file,
      '-af', `loudnorm=I=${target}:TP=${TRUE_PEAK}:LRA=${lra}:print_format=json`,
      '-f', 'null', '-',
    ]))
  } catch (e) {
    stderr = String(e.stderr || '')
  }
  const m = String(stderr).match(/\{\s*"input_i"\s*:[\s\S]*?\}/)
  if (!m) return null
  try {
    const j = JSON.parse(m[0])
    const I = Number(j.input_i)
    if (!Number.isFinite(I) || I < -70) return null
    return {
      I,
      tp: Number(j.input_tp),
      lra: Number(j.input_lra),
      thresh: Number(j.input_thresh),
      targetOffset: Number(j.target_offset),
    }
  } catch {
    return null
  }
}

export function loudnormFilter(measured, target = FINAL_TARGET, lra = DEFAULT_LRA) {
  return `loudnorm=I=${target}:TP=${TRUE_PEAK}:LRA=${lra}`
    + `:measured_I=${measured.I.toFixed(2)}:measured_TP=${measured.tp.toFixed(2)}`
    + `:measured_LRA=${measured.lra.toFixed(2)}:measured_thresh=${measured.thresh.toFixed(2)}`
    + `:offset=${measured.targetOffset.toFixed(2)}:linear=true`
}

// 终片响度归一化（整片只跑一次）：以纯线性为目标（保留戏剧动态范围、不做逐段拉平），
// 若 loudnorm 内部仍回退 dynamic，如实回传实际 normalization_type 与实测输出响度，不虚报 to。
export async function normalizeFinalLoudness(file, tmpDir, { target = FINAL_TARGET, lra = DEFAULT_LRA } = {}) {
  const measured = await measureLoudness(file, target, lra)
  if (!measured) return { applied: false, reason: 'silent-or-unreadable' }
  const out = path.join(tmpDir, `ln_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.mp4`)
  const { stderr } = await runFfmpeg([
    '-y', '-i', file,
    '-af', `${loudnormFilter(measured, target, lra)}:print_format=json`,
    // 输出采样率必须显式指定（loudnorm 内部按高采样率处理），统一交付标准 48000。
    '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k', '-ar', '48000',
    '-movflags', '+faststart',
    out,
  ])
  const matches = String(stderr || '').match(/\{\s*"input_i"[\s\S]*?\}/g) || []
  let pass2 = null
  if (matches.length) {
    try { pass2 = JSON.parse(matches[matches.length - 1]) } catch { pass2 = null }
  }
  fs.copyFileSync(out, file)
  try { fs.rmSync(out) } catch { }
  const actualOutI = Number(pass2?.output_i)
  const mode = pass2?.normalization_type || 'unknown'
  return {
    applied: true,
    from: Math.round(measured.I * 10) / 10,
    to: Number.isFinite(actualOutI) ? Math.round(actualOutI * 10) / 10 : target,
    requestedTo: target,
    mode,
    linearFallback: mode === 'dynamic',
  }
}
