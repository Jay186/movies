// 成片质检（黑帧 / 静止 / 静音）——检测与落库的单一事实源。
// 2026-10-23 从 routes/qc-render.js 抽出：出片成功后要自动跑同一套检测，
// 不能让「HTTP 端点」与「出片后自动跑」各写一份判据（口径漂移 = 同一条成片两处结论不同）。
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import ffmpegStatic from 'ffmpeg-static'
import { queryOne, execute } from '../db.js'
import { serverDir, uploadsDir } from '../paths.js'

export const QC_ALERT_SOURCE = 'qc-render'

// 判定阈值（改这里即改两处，不要在调用方另写一份）
const ERROR_SECONDS = 3      // 黑帧/静止 ≥3s 判 error，不足判 warn
const VOLUME_FLOOR_DB = -57  // mean < -57dB 疑环境音未生成

export function runFfmpeg(args) {
  return new Promise((resolve) => {
    const child = spawn(ffmpegStatic, args, { windowsHide: true })
    let out = ''
    child.stderr.on('data', (d) => (out += d.toString()))
    child.stdout.on('data', (d) => (out += d.toString()))
    child.on('close', () => resolve(out))
    child.on('error', () => resolve(''))
  })
}

// 解析口径（2026-10-23 实测修正）：旧正则按「start → duration → end」写，而 ffmpeg 6.x
// 实输出是「black_start:0 black_end:4.95833 black_duration:4.95833」——顺序对不上，
// 结果是从该功能落地起黑帧检测**一条都没命中过**（造 5 秒纯黑视频实测：0 命中）。
// 判据失效比没有判据更危险：界面不报错，用户以为查过了。
function parseBlackdetect(log) {
  const segs = []
  for (const line of log.split(/\r?\n/)) {
    const m = line.match(/black_start:([\d.]+)\s+black_end:([\d.]+)\s+black_duration:([\d.]+)/)
    if (m) segs.push({ start: +m[1], end: +m[2], duration: +m[3] })
  }
  return segs
}

// freezedetect 同样对不上：ffmpeg 6.x 输出带 `lavfi.freezedetect.` 前缀，且三个字段
// **分批逐行**输出（实测 5 秒静止画面只得到 `freeze_start: 0`，duration/end 不出现——
// 静止段延续到片尾时 ffmpeg 不在 EOF 补打结束行）。旧正则要求三字段同行 → 恒不匹配。
// 改法：逐 key 累积，遇到新 start 开段；未闭合的段 duration 记 null（告警按 warn 出，
// 不冒充已知时长去判 error）。
function parseFreezedetect(log) {
  const segs = []
  let cur = null
  for (const line of log.split(/\r?\n/)) {
    const kv = line.match(/(?:lavfi\.freezedetect\.)?freeze_(start|duration|end):\s*([\d.]+)/)
    if (!kv) continue
    const [, key, val] = kv
    const v = +val
    if (key === 'start') {
      if (cur) segs.push(cur)
      cur = { start: v, end: null, duration: null }
    } else if (!cur) {
      continue
    } else if (key === 'duration') {
      cur.duration = v
    } else {
      cur.end = v
    }
  }
  if (cur) segs.push(cur)
  return segs
}

function parseVolumedetect(log) {
  const mean = log.match(/mean_volume:\s*(-?[\d.]+)\s*dB/)
  const max = log.match(/max_volume:\s*(-?[\d.]+)\s*dB/)
  return { mean: mean ? +mean[1] : null, max: max ? +max[1] : null }
}

function fmt(s) {
  const m = Math.floor(s / 60)
  const sec = (s % 60).toFixed(1)
  return `${m}:${sec.padStart(4, '0')}`
}

/**
 * 本地成片 → 绝对磁盘路径。云端 URL（未本地化）返回 null，跳过检测。
 */
export function resolveLocalAbsPath(resultUrl) {
  if (!resultUrl) return null
  if (/^https?:/i.test(resultUrl)) return null
  const m = String(resultUrl).match(/^\/uploads\/(.+)$/)
  if (m) return path.join(serverDir, 'uploads', m[1])
  return null
}

/**
 * 对一条本地成片跑三段检测。纯检测，不落库、不查幂等。
 * @returns {{black:Array, freeze:Array, volume:object, alerts:Array<{level:string,message:string}>, detail:string}}
 */
export async function qcVideoFile(absPath) {
  // 参数口径（2026-10-23 实测修正）：旧写法 blackdetect=d=1:pic_th=0.02 把 pic_th
  // （画面判黑所需的黑像素比例，0-1）写成了 0.02——意思是「只要 2% 的像素偏暗就算整帧
  // 黑」→ 任何有暗部的画面（卧室阴影、夜景、暗光走廊）全命中。实测一条明亮暖调卧室
  // 段（YAVG≈120）被判成 0~5s 全黑。正确写法是 pix_th（像素亮度阈值，0-1）=0.02，
  // pic_th 保持默认 0.98（98% 像素都是黑像素才判黑帧）。
  const blackLog = await runFfmpeg(['-hide_banner', '-nostats', '-i', absPath, '-vf', 'blackdetect=d=1:pix_th=0.02', '-an', '-f', 'null', '-'])
  const freezeLog = await runFfmpeg(['-hide_banner', '-nostats', '-i', absPath, '-vf', 'freezedetect=d=1:n=0.001', '-an', '-f', 'null', '-'])
  const volumeLog = await runFfmpeg(['-hide_banner', '-nostats', '-i', absPath, '-af', 'volumedetect', '-vn', '-f', 'null', '-'])

  const black = parseBlackdetect(blackLog)
  const freeze = parseFreezedetect(freezeLog)
  const volume = parseVolumedetect(volumeLog)
  const alerts = []

  for (const b of black) {
    alerts.push({ level: b.duration >= ERROR_SECONDS ? 'error' : 'warn', message: `黑帧 ${b.duration.toFixed(1)}s @ ${fmt(b.start)}-${fmt(b.end)}（pix_th=0.02 持续≥1s）` })
  }
  for (const f of freeze) {
    if (f.duration == null) {
      // 时长未闭合（静止延续到片尾）：不冒充已知时长去判 error，按 warn 出。
      alerts.push({ level: 'warn', message: `静止段延至片尾未闭合，起始 ${fmt(f.start)}（freezedetect n=0.001）` })
    } else {
      alerts.push({ level: f.duration >= ERROR_SECONDS ? 'error' : 'warn', message: `静止段 ${f.duration.toFixed(1)}s @ ${fmt(f.start)}-${fmt(f.end ?? f.start + f.duration)}（freezedetect n=0.001）` })
    }
  }
  if (volume.mean !== null && volume.mean < VOLUME_FLOOR_DB) {
    alerts.push({ level: 'warn', message: `音量过低 mean=${volume.mean}dB max=${volume.max}dB（疑环境音未生成，阈值 ${VOLUME_FLOOR_DB}dB）` })
  }

  return { black, freeze, volume, alerts, detail: JSON.stringify({ black, freeze, volume }) }
}

/**
 * 同镜已有未解决的 qc-render 告警则跳过（重检前需先解决旧告警）。
 */
export function hasUnresolvedQcAlert(shotId) {
  if (!shotId) return false
  return !!queryOne(
    `SELECT id FROM system_alerts WHERE shot_id = ? AND source = ? AND resolved_at = '' ORDER BY id LIMIT 1`,
    [shotId, QC_ALERT_SOURCE]
  )
}

/**
 * 把检测结果落 system_alerts。
 * @returns {number} 落库条数
 */
export function recordQcAlerts({ episodeId, shotId, shotNumber = '', resultUrl = '', alerts = [], detail = '' }) {
  let n = 0
  for (const a of alerts) {
    execute(
      `INSERT INTO system_alerts (level, source, episode_id, shot_id, shot_number, message, detail) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [a.level, QC_ALERT_SOURCE, episodeId, shotId ?? null, String(shotNumber || ''), a.message, detail || JSON.stringify({ result_url: resultUrl })]
    )
    n += 1
  }
  return n
}

/**
 * 出片后自动质检：给一条刚落地的成片跑检测并落库。全程 try/catch，失败不影响成片。
 * 只接受本地文件（云端 URL 未本地化时跳过——本地化由 finalize 负责）。
 */
export async function qcRenderAfterRender({ resultUrl, absPath, episodeId, shotId, shotNumber }) {
  try {
    const abs = absPath || resolveLocalAbsPath(resultUrl) || (resultUrl && !/^https?:/i.test(resultUrl)
      ? path.join(uploadsDir, String(resultUrl).replace(/^\/?uploads\//i, ''))
      : null)
    if (!abs || !existsSync(abs)) return { skipped: true, reason: '成片非本地文件' }
    if (hasUnresolvedQcAlert(shotId)) return { skipped: true, reason: '已有未解决告警，先解决再重检' }

    const r = await qcVideoFile(abs)
    if (!r.alerts.length) return { ok: true, alerts: 0 }
    const n = recordQcAlerts({ episodeId, shotId, shotNumber, resultUrl, alerts: r.alerts, detail: r.detail })
    return { ok: true, alerts: n }
  } catch (e) {
    return { skipped: true, reason: String(e?.message || e) }
  }
}
