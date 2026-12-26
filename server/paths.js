import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const serverDir = path.dirname(fileURLToPath(import.meta.url))

export const uploadsDir = path.join(serverDir, 'uploads')

// 跨镜续接锚目录：v4Video 出片后抽取上一镜尾帧（last 帧）供软接续参考
export const continuityDir = path.join(uploadsDir, 'continuity')

export const tasksDir = path.join(serverDir, 'tasks')

// ── 上传资源的 URL 前缀（单一事实源）────────────────────────────────────
// 换存储目录/挂载路径只改这里，不在各路由与 AI 模块里散落 '/uploads/' 字面量。
export const UPLOADS_URL_PREFIX = '/uploads'
export const UPLOADS_URL_SLASH = `${UPLOADS_URL_PREFIX}/`
export const UPLOADS_PREFIX_RE = /^\/uploads\//

export const uploadsUrl = (filename) => `${UPLOADS_URL_PREFIX}/${String(filename || '').replace(/^\/+/, '')}`
export const isUploadUrl = (u) => typeof u === 'string' && u.startsWith(UPLOADS_URL_SLASH)
// URL → 上传目录内的相对路径（去前缀、去查询串、解码）
export const uploadsRelative = (u) =>
  decodeURIComponent(String(u || '').split(/[?#]/)[0]).replace(UPLOADS_PREFIX_RE, '')

// 参考图 URL 是否真的可用：本地 /uploads/ 资源要求磁盘上确实存在；
// 外链无法在服务端判定，按可用处理（不去探测网络）；空串一律不可用。
// 数据库里 image_url 是 NOT NULL，但历史行可能落到空串或文件已被删。
export const isLiveRefUrl = (u) => {
  const s = String(u || '').trim().split(/[?#]/)[0]
  if (!s) return false
  if (!UPLOADS_PREFIX_RE.test(s)) return true
  try {
    const abs = path.resolve(uploadsDir, uploadsRelative(s))
    if (!abs.startsWith(path.resolve(uploadsDir) + path.sep)) return false
    return fs.existsSync(abs)
  } catch {
    return false
  }
}

// ── AI 生成资产图（角色/场景/道具）分目录落盘 ──────────────────────────
// 2026-10-28：asset-{type}-* 与场景九宫格此前平铺在 uploads 根目录，现按类型进
// assets/{type}/ 子目录。文件名模式不变，只加目录前缀；存量文件与 DB 内 URL
// 前缀由一次性迁移脚本同步（generated/migrate-asset-images.mjs）。
export const assetImageRelName = (type, safeId) => `assets/${type}/asset-${type}-${safeId}-${Date.now()}.png`
export const sceneNinegridRelName = (sceneId) => `assets/scene/scene-${sceneId}-ninegrid-${Date.now()}.png`

// 落盘相对名清洗：允许「子目录/文件名」形式，逐段清洗非法字符，拒绝目录穿越。
// ziklImage 等底层存图共用；传纯文件名时与旧 path.basename 行为等价（仅清洗段名）。
export const uploadRelName = (v) => {
  const segs = String(v || '').replace(/\\/g, '/').split('/')
    .map((s) => s.trim().replace(/[^\w.-]+/g, '_'))
    .filter(Boolean)
  if (!segs.length || segs.some((s) => s === '..' || s === '.')) return ''
  return segs.join('/')
}

// ── 文件名模板（单一事实源）─────────────────────────────────────────────
export const continuityTailImageName = (shotId) => `shot_${shotId}_last.jpg`
export const continuityTailVideoName = (shotId) => `shot_${shotId}_tail.mp4`
export const continuityTailImageUrl = (shotId) => `${UPLOADS_URL_PREFIX}/continuity/${continuityTailImageName(shotId)}`
export const continuityTailImagePath = (shotId) => path.join(continuityDir, continuityTailImageName(shotId))
export const continuityTailVideoPath = (shotId) => path.join(continuityDir, continuityTailVideoName(shotId))
export const shotVideoFilename = (shotId, tag = 'shot') => `shot_${shotId}_${tag}_${Date.now()}.mp4`

// ── 视频分目录落盘（2026-10-28）───────────────────────────────────────
// 出片/打捞/自愈找回的成片统一进 uploads/videos/，整集合成片进 uploads/compose/。
// 文件名模式不变，只加目录前缀；存量 URL 由 generated/migrate-videos.mjs 同步。
export const shotVideoRelName = (shotId, tag) => `videos/${shotVideoFilename(shotId, tag)}`
export const segmentVideoRelName = (segmentId, tag) => `videos/segment_${segmentId}_${tag}_${Date.now()}.mp4`
export const shotMediaRelName = (id, tag) => `videos/shot_${id}_${tag}.mp4` // runninghub 远程下载（无时间戳，沿用原名）
export const composeRelName = (episodeId) => `compose/compose_${episodeId}_${Date.now()}.mp4`
