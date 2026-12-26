// BGM + 环境音 自动 cue 工具（保留供手动脚本/兼容引用；合成接口已于 2026-12-23 停止自动调用，
// 不再替用户隐式写库）。历史自动行带下方专用 note 标记，isAutoBgmCueRow 可将它们与用户显式配置区分。
import { query, execute, transaction } from '../db.js'
import { uploadsDir } from '../paths.js'
import path from 'node:path'
import fs from 'node:fs'

const VOL_BGM = 0.22       // ≈-13dB，接近 SKILL -14dB
const VOL_AMBIENCE = 0.10  // ≈-20dB，安静底噪不抢 BGM/台词

// 历史自动 cue 专用 note 标识：早期 compose 曾在用户未配置时自动写库，UI（段落音乐对话框）从不写 note。
// 现在合成不再自动调用本函数；识别该标识是为了让存量机器自动行不再劫持用户的下拉 BGM / 无 BGM 选择。
export const AUTO_BGM_CUE_NOTE = 'BGM 铺底·对白优先靠 loudnorm 电平'
export const AUTO_AMBIENCE_CUE_NOTE = '环境底噪·全程'
export function isAutoBgmCueRow(c) {
  const n = String(c?.note || '')
  return n === AUTO_BGM_CUE_NOTE || n === AUTO_AMBIENCE_CUE_NOTE
}

function listAudio(dir) {
  return fs.existsSync(dir)
    ? fs.readdirSync(dir).filter((f) => /\.(mp3|wav|m4a|aac|ogg|flac)$/i.test(f) && fs.statSync(path.join(dir, f)).isFile())
    : []
}

export function autoGenerateBgmCues(episodeId) {
  // BGM 文件
  const bgmFiles = listAudio(path.join(uploadsDir, 'bgm'))
  if (!bgmFiles.length) return { ok: false, reason: 'uploads/bgm 无 BGM 文件' }
  const bgmFile = bgmFiles[0]

  // 读分镜时间轴算总时长
  const shots = query(
    `SELECT s.start_time, s.end_time, s.duration
     FROM shots s JOIN storyboard_scenes ss ON s.storyboard_scene_id = ss.id
     WHERE ss.episode_id = ? ORDER BY s.start_time`,
    [episodeId]
  )
  if (!shots.length) return { ok: false, reason: '无分镜' }
  const total = shots.reduce((a, s) => Math.max(a, Number(s.end_time) || (Number(s.start_time) || 0) + (Number(s.duration) || 0)), 0)
  if (total < 1) return { ok: false, reason: '总时长为 0' }

  const cues = [{
    no: 1,
    startSec: 0,
    endSec: total,
    file: bgmFile,
    volume: VOL_BGM,
    fadeInSec: 0.5,
    fadeOutSec: 1,
    note: AUTO_BGM_CUE_NOTE,
  }]

  // 环境音（uploads/ambience/ 有文件时加 1 条全程底噪 cue）
  const ambFiles = listAudio(path.join(uploadsDir, 'ambience'))
  let ambienceFile = ''
  if (ambFiles.length) {
    ambienceFile = ambFiles[0]
    cues.push({
      no: 2,
      startSec: 0,
      endSec: total,
      file: ambienceFile,
      volume: VOL_AMBIENCE,
      fadeInSec: 0.5,
      fadeOutSec: 1,
      note: AUTO_AMBIENCE_CUE_NOTE,
    })
  }

  // 写 bgm_cues 表（覆盖式）
  transaction(() => {
    execute('DELETE FROM bgm_cues WHERE episode_id = ?', [episodeId])
    for (const c of cues) {
      execute(
        'INSERT INTO bgm_cues (episode_id, cue_no, start_sec, end_sec, file, volume, fade_in_sec, fade_out_sec, note) VALUES (?,?,?,?,?,?,?,?,?)',
        [episodeId, c.no, c.startSec, c.endSec, c.file, c.volume, c.fadeInSec, c.fadeOutSec, c.note]
      )
    }
  })

  return { ok: true, cues, bgmFile, ambienceFile, total }
}
