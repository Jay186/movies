// 本地纯字卡渲染与多段无损帧裁剪拼接：只调用本机 ffmpeg（drawtext 已实测内置），零 LLM、零云端。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { config } from '../config.js'
import { runFfmpeg } from './ffmpeg.js'

export const TITLE_CARD_FPS = 24

export function resolveTitleCardFontFile() {
  const override = String(config.video?.titleCardFontFile || '').trim()
  if (override) {
    if (fs.existsSync(override)) return override
    throw new Error(`字卡字体文件不存在（TITLE_CARD_FONT_FILE）：${override}`)
  }
  for (const candidate of config.video?.titleCardFontCandidates || []) {
    if (candidate && fs.existsSync(candidate)) return candidate
  }
  throw new Error('未找到可用的中文字卡字体：请设置环境变量 TITLE_CARD_FONT_FILE 指向本机中文字体（如 msyh.ttc）')
}

// drawtext filter 内的路径转义：正斜杠 + 盘符冒号反斜杠转义；调用方须保证临时文件名不含特殊符号。
export function escapeFilterPath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/:/g, '\\:')
}

export async function probeVideoMedia(absPath) {
  const { stderr } = await runFfmpeg(['-hide_banner', '-i', absPath, '-frames:v', '1', '-f', 'null', '-'])
  const s = String(stderr || '')
  const dm = s.match(/Duration: ([\d:.]+),/)
  const vm = s.match(/Video:.*?, (\d+)x(\d+)/)
  return {
    duration: dm ? dm[1].split(':').reduce((a, p) => a * 60 + Number(p), 0) : 0,
    w: vm ? Number(vm[1]) : 0,
    h: vm ? Number(vm[2]) : 0,
    hasAudio: /Audio:/.test(s),
  }
}

export async function countVideoFrames(absPath) {
  const { stderr } = await runFfmpeg(['-hide_banner', '-nostats', '-i', absPath, '-map', '0:v:0', '-f', 'null', '-'])
  const matches = [...String(stderr || '').matchAll(/frame=\s*(\d+)/g)]
  return matches.length ? Number(matches[matches.length - 1][1]) : 0
}

const visualUnits = (s) => [...s].reduce((a, ch) => a + (ch.charCodeAt(0) > 255 ? 1 : 0.56), 0)

function layoutCardLines(text, width, height) {
  const clean = String(text || '').trim()
  if (!clean) throw new Error('字卡文字为空，拒绝生成空白字卡')
  const chars = [...clean]
  let lines = [clean]
  if (chars.length > 16) {
    const mid = Math.ceil(chars.length / 2)
    lines = [chars.slice(0, mid).join(''), chars.slice(mid).join('')]
  }
  const maxUnits = Math.max(...lines.map(visualUnits), 1)
  const baseSize = Math.round(height * 0.055)
  const fontsize = Math.max(24, Math.min(baseSize, Math.floor((width * 0.8) / maxUnits)))
  const lineHeight = Math.round(fontsize * 1.4)
  return { lines, fontsize, lineHeight }
}

export async function renderTitleCardMp4({ text, outPath, width = 720, height = 1280, frames = 48, fontFile = '' } = {}) {
  const W = Math.max(64, Math.round(width / 2) * 2)
  const H = Math.max(64, Math.round(height / 2) * 2)
  const totalFrames = Math.max(1, Math.round(frames))
  const exactDur = (totalFrames / TITLE_CARD_FPS).toFixed(6)
  const font = fontFile || resolveTitleCardFontFile()
  const { lines, fontsize, lineHeight } = layoutCardLines(text, W, H)
  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  // 文字文件放纯 ASCII 临时目录，避免中文字体库/文件接口处理中文路径与 filter 特殊字符歧义。
  const textDir = fs.mkdtempSync(path.join(os.tmpdir(), 'titlecard_txt_'))
  try {
    const drawFilters = lines.map((line, i) => {
      const tp = path.join(textDir, `line${i}.txt`)
      fs.writeFileSync(tp, line, { encoding: 'utf8' })
      const yOffset = (lines.length === 1 ? 0 : -Math.round(lineHeight / 2)) + i * lineHeight
      const yExpr = lines.length === 1 ? '(h-text_h)/2' : `(h/2-${Math.round(lineHeight / 2)})+${yOffset + Math.round(fontsize * 0.5)}`
      // fontfile/textfile 路径值必须用单引号包住（内部已转义盘符冒号），否则 drawtext 把冒号后片段误当 text 参数。
      return `drawtext=fontfile='${escapeFilterPath(font)}':textfile='${escapeFilterPath(tp)}':fontsize=${fontsize}:fontcolor=white:x=(w-text_w)/2:y=${yExpr}`
    })
    const filterComplex = [
      `[0:v]${drawFilters.join(',')},fps=${TITLE_CARD_FPS},tpad=stop_mode=clone:stop_duration=2,trim=start_frame=0:end_frame=${totalFrames},setpts=N/(24*TB)[vout]`,
      `[1:a]aresample=48000,apad,atrim=start=0:end=${exactDur},asetpts=PTS-STARTPTS[aout]`,
    ].join(';')
    await runFfmpeg([
      '-y',
      '-f', 'lavfi', '-i', `color=c=black:s=${W}x${H}:r=${TITLE_CARD_FPS}`,
      '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000',
      '-filter_complex', filterComplex,
      '-map', '[vout]', '-map', '[aout]',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-r', String(TITLE_CARD_FPS),
      '-video_track_timescale', '12288',
      '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2',
      '-movflags', '+faststart',
      outPath,
    ])
    const actualFrames = await countVideoFrames(outPath)
    if (actualFrames !== totalFrames) {
      throw new Error(`字卡视频帧数不符：目标 ${totalFrames}，实测 ${actualFrames}`)
    }
    return outPath
  } finally {
    try { fs.rmSync(textDir, { recursive: true, force: true }) } catch { }
  }
}

// 本地静帧片段：单张图片 + 静音轨，帧数严格对齐（供本地静帧镜头插入使用）。
export async function renderStillClip({ imageAbs, outPath, width = 720, height = 1280, frames = 48, fps = TITLE_CARD_FPS } = {}) {
  if (!imageAbs || !fs.existsSync(imageAbs)) throw new Error('静帧图片不存在：' + String(imageAbs || ''))
  const totalFrames = Math.max(1, Math.round(frames))
  const exactDur = (totalFrames / fps).toFixed(6)
  const W = Math.max(64, Math.round(width / 2) * 2)
  const H = Math.max(64, Math.round(height / 2) * 2)
  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  await runFfmpeg([
    '-y',
    '-loop', '1', '-framerate', String(fps), '-i', imageAbs,
    '-f', 'lavfi', '-t', exactDur, '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000',
    '-filter_complex', `[0:v]scale=${W}:${H}:force_original_aspect_ratio=increase:flags=lanczos,crop=${W}:${H},setsar=1,fps=${fps},trim=start_frame=0:end_frame=${totalFrames},setpts=N/(${fps}*TB)[vout];[1:a]aresample=48000,atrim=start=0:end=${exactDur},asetpts=PTS-STARTPTS[aout]`,
    '-map', '[vout]', '-map', '[aout]',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-r', String(fps), '-pix_fmt', 'yuv420p', '-video_track_timescale', '12288',
    '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2',
    '-t', exactDur, '-movflags', '+faststart', outPath,
  ])
  const actualFrames = await countVideoFrames(outPath)
  if (actualFrames !== totalFrames) throw new Error(`静帧视频帧数不符：目标 ${totalFrames}，实测 ${actualFrames}`)
  return outPath
}

// items: [{ absPath, hasAudio, frames }] —— 所有输入统一按帧裁剪/拼接，音画等长、严格 CFR 24。
export async function concatRunsToMp4({ items = [], outPath, width = 720, height = 1280, fps = TITLE_CARD_FPS } = {}) {
  if (!items.length) throw new Error('拼接列表为空')
  const W = Math.max(64, Math.round(width / 2) * 2)
  const H = Math.max(64, Math.round(height / 2) * 2)
  const totalFrames = items.reduce((a, it) => a + Math.max(1, Math.round(it.frames)), 0)
  const exactDur = (totalFrames / fps).toFixed(6)
  const args = ['-y']
  for (const it of items) args.push('-i', it.absPath)
  const silenceIdx = items.length
  args.push('-f', 'lavfi', '-t', (totalFrames / fps + 1).toFixed(3), '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000')
  const fc = []
  for (let i = 0; i < items.length; i++) {
    const frames = Math.max(1, Math.round(items[i].frames))
    fc.push(`[${i}:v]scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,fps=${fps},tpad=stop_mode=clone:stop_duration=2,trim=start_frame=0:end_frame=${frames},setpts=N/(24*TB)[vi${i}]`)
    const aIdx = items[i].hasAudio ? i : silenceIdx
    fc.push(`[${aIdx}:a]aresample=48000,apad,atrim=start=0:end=${(frames / fps).toFixed(6)},asetpts=PTS-STARTPTS[ai${i}]`)
  }
  fc.push(`${items.map((_, i) => `[vi${i}][ai${i}]`).join('')}concat=n=${items.length}:v=1:a=1[vout][aout]`)
  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  await runFfmpeg([
    ...args,
    '-filter_complex', fc.join(';'),
    '-map', '[vout]', '-map', '[aout]',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-r', String(fps), '-pix_fmt', 'yuv420p', '-video_track_timescale', '12288',
    '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2',
    '-movflags', '+faststart',
    outPath,
  ])
  const actualFrames = await countVideoFrames(outPath)
  if (actualFrames !== totalFrames) {
    throw new Error(`拼接成片帧数不符：目标 ${totalFrames}，实测 ${actualFrames}`)
  }
  return outPath
}
