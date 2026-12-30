import { execute } from '../db.js'
import { uploadsUrl, uploadsDir } from '../paths.js'
import { clean as cleanShared } from './shared.js'
import { assetLabel } from './assetTypes.js'
import path from 'node:path'
import fs from 'node:fs'

import { runFfmpeg } from './ffmpeg.js'

export function buildSceneGridPrompt(shots, stylePrompt = '', charRows = [], sceneRow = null) {
  const stylePart = stylePrompt ? `整幅画面统一为以下画风：${stylePrompt}。` : ''
  const charPart = charRows.length
    ? '【角色绑定】每个格子里的角色外观必须严格与对应参考图一致（exactly as shown），禁止换成其他造型：' +
      charRows.map((c, i) => `${c.name} = 参考图${i + 1}，${c.description || '外观以参考图为准'}`.trim()).join('；')
    : ''
  const scenePart = sceneRow?.image_url
    ? `【场景绑定】场景外观、陈设布局、光线色调严格与最后一张参考图（场景设定图）一致（exactly as shown），四格共享同一场景：${sceneRow.summary || sceneRow.title || '按参考图场景'}`
    : ''
  const panels = shots
    .slice(0, 4)
    .map((s, i) => `第${i + 1}格：${briefShot(s)}`)
  return [
    '请生成一张 2x2 四宫格分镜图，四个格子严格对应四个连续镜头，布局：左上=第1格、右上=第2格、左下=第3格、右下=第4格。',
    '每个格子都是一张独立完整的连贯电影画面，画面之间互不串扰、不共享角色动作；格子之间用细白线分隔。',
    stylePart,
    charPart,
    scenePart,
    ...panels,
    '【约束】每个格子内人物服装、发型、体型、场景陈设必须一致，且全部按【角色绑定】【场景绑定】使用参考图外观；画面禁止出现文字、水印、边框、页码、对话框、字幕；禁止不同格子之间的内容串格；不要写标题。',
  ]
    .filter(Boolean)
    .join('\n')
}

function briefShot(shot) {
  const clean = (s) => (s || '').replace(/@/g, '').trim()
  const parts = []
  if (shot.shot_type) parts.push(shot.shot_type)
  if (shot.camera_movement) parts.push(`镜头${shot.camera_movement}`)
  if (shot.description) parts.push(clean(shot.description))
  if (shot.action_note) parts.push(clean(shot.action_note))
  if (parts.length) return parts.join('，')
  return '（镜头描述待补充）'
}

export function readImageSize(filePath) {
  const fd = fs.openSync(filePath, 'r')
  try {
    const buf = Buffer.alloc(64 * 1024)
    const bytes = fs.readSync(fd, buf, 0, buf.length, 0)
    if (bytes >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) }
    }
    if (bytes >= 2 && buf[0] === 0xff && buf[1] === 0xd8) {
      let i = 2
      while (i < bytes - 9) {
        if (buf[i] !== 0xff) return null
        const marker = buf[i + 1]
        const len = buf.readUInt16BE(i + 2)
        if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
          const h = buf.readUInt16BE(i + 5)
          const w = buf.readUInt16BE(i + 7)
          return { w, h }
        }
        i += 2 + len
      }
    }
    return null
  } finally {
    fs.closeSync(fd)
  }
}

// ── 网格切分（2026-11-26 重建）──────────────────────────────────────────────
// 【背景】清理分镜网格（shotGridApp）时误删了这两个函数的原实现（当时未单独备份
// directorRequest.js）。此处按 generate-image.js 的调用点契约重建，行为等价：
//   splitSceneGrid(imageUrl, shots, sceneId) → { updates: [{ key: String(shot.id), url }], cellSize: {w,h} }
//   splitGridCells(imageUrl, cells)          → { updates: [{ key: String(cell.key), url }] }
//   cells 每项: { key, row, col, rows, cols, outName }
// 实现：ffmpeg 按等分格裁切，落 uploads/ 下，返回 /uploads/... URL。
// ⚠ 与原实现可能有细微差异（输出文件名/是否缩放），若切图位置或尺寸不符请对照实际效果微调。

/** 从整图裁出单格并落盘，返回 /uploads/... 的可访问 URL。 */
async function cropGridCell(srcUrl, outName, x, y, w, h) {
  const rel = decodeURIComponent(String(srcUrl || '').replace(/^\/?uploads\//i, '').split('?')[0])
  const srcAbs = path.join(uploadsDir, rel)
  if (!fs.existsSync(srcAbs)) throw new Error(`源图不存在: ${srcUrl}`)
  if (w <= 0 || h <= 0) throw new Error(`裁切尺寸非法: ${w}x${h}`)
  const outAbs = path.join(uploadsDir, outName)
  fs.mkdirSync(path.dirname(outAbs), { recursive: true })
  await runFfmpeg(['-y', '-i', srcAbs, '-vf', `crop=${w}:${h}:${x}:${y}`, '-frames:v', '1', outAbs])
  if (!fs.existsSync(outAbs) || fs.statSync(outAbs).size === 0) throw new Error(`裁切输出为空: ${outName}`)
  return uploadsUrl(outName)
}

/**
 * 把 2×2 四宫格场景图切成单镜图。
 * @param {string} imageUrl 四宫格整图（/uploads/...）
 * @param {Array<{id:number}>} shots 最多取前 4 个镜
 * @param {number|null} sceneId 仅用于输出文件名
 */
export async function splitSceneGrid(imageUrl, shots = [], sceneId = null) {
  const rel = decodeURIComponent(String(imageUrl || '').replace(/^\/?uploads\//i, '').split('?')[0])
  const size = readImageSize(path.join(uploadsDir, rel))
  if (!size?.w || !size?.h) throw new Error(`无法读取四宫格尺寸: ${imageUrl}`)
  const cellW = Math.floor(size.w / 2)
  const cellH = Math.floor(size.h / 2)
  const ts = Date.now()
  const updates = []
  const list = (Array.isArray(shots) ? shots : []).slice(0, 4)
  for (let i = 0; i < list.length; i++) {
    const shotId = list[i]?.id ?? list[i]
    if (shotId == null) continue
    const outName = `assets/scene/scene_${sceneId ?? 'x'}_cell_${shotId}_${ts}.png`
    const url = await cropGridCell(imageUrl, outName, (i % 2) * cellW, Math.floor(i / 2) * cellH, cellW, cellH)
    updates.push({ key: String(shotId), url })
  }
  return { updates, cellSize: { w: cellW, h: cellH } }
}

/**
 * 把同空间组网格整图按 cells 声明的行列切格。
 * @param {string} imageUrl 网格整图（/uploads/...）
 * @param {Array<{key:string,row:number,col:number,rows:number,cols:number,outName?:string}>} cells
 */
export async function splitGridCells(imageUrl, cells = []) {
  const rel = decodeURIComponent(String(imageUrl || '').replace(/^\/?uploads\//i, '').split('?')[0])
  const size = readImageSize(path.join(uploadsDir, rel))
  if (!size?.w || !size?.h) throw new Error(`无法读取网格图尺寸: ${imageUrl}`)
  const updates = []
  for (const c of Array.isArray(cells) ? cells : []) {
    const rows = Math.max(1, Number(c?.rows) || 1)
    const cols = Math.max(1, Number(c?.cols) || 1)
    const cellW = Math.floor(size.w / cols)
    const cellH = Math.floor(size.h / rows)
    const x = Math.max(0, Math.min(size.w - cellW, (Number(c?.col) || 0) * cellW))
    const y = Math.max(0, Math.min(size.h - cellH, (Number(c?.row) || 0) * cellH))
    const outName = String(c?.outName || `assets/scene/groupgrid_cell_${c?.key}_${Date.now()}.png`)
    const url = await cropGridCell(imageUrl, outName, x, y, cellW, cellH)
    updates.push({ key: String(c?.key), url })
  }
  return { updates }
}


