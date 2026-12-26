// 一次性数据修复（2026-11-05）：恢复 ep47 场338 六镜被 repairContractFields 单边平移破坏的台词时间轴。
// 病理：LLM 声明镜内相对秒 → normDialogue 原样透传（delta=0）→ 单句镜无错峰保护 →
// repairContractFields 把 startTime 强推到「镜首+0.5s」但 endTime 留在镜内相对基准。
// 恢复原理：落库的 endTime 恰是「声明值 + 台词时长」（未被平移），故 声明值 = endTime - lineSec，
// 可确定性反推 LLM 原始设计节奏（已与各镜 IMD M4 开口拍点逐镜核对一致）。
// 口径与 doubao.js normDialogue 同源：lineSec = 净字数 / 4（config.storyboard.speechRateMaxCharsPerSec），<3 字按 1s。
// 用法：node scripts/repair-dialogue-timebase-1105.mjs [--apply]
import Database from 'better-sqlite3'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { config } from '../config.js'

const RATE = Number(config.storyboard?.speechRateMaxCharsPerSec) || 5
const MIN_CHARS = Number(config.storyboard?.speechRateMinChars) || 3
const MIN_LINE_SEC = 1
const APPLY = process.argv.includes('--apply')

const dbPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../data.db')
const db = new Database(dbPath)
const shots = db.prepare(
  `SELECT id, shot_number, start_time, end_time, duration, dialogue
   FROM shots WHERE storyboard_scene_id = 338 ORDER BY shot_number`
).all()

const round = (v) => Math.round(v * 1000) / 1000
const lineSecOf = (text) => {
  const spoken = String(text || '').replace(/[^一-龥A-Za-z0-9]/g, '').length
  return spoken >= MIN_CHARS ? spoken / RATE : MIN_LINE_SEC
}

const updates = []
const problems = []
for (const s of shots) {
  let lines
  try { lines = JSON.parse(s.dialogue || '[]') } catch { continue }
  if (!Array.isArray(lines) || !lines.length) continue
  let touched = false
  for (const l of lines) {
    const start = Number(l.startTime)
    const end = Number(l.endTime)
    // 病理签名：repair 写入的 start_time 键在场，或 endTime < startTime（双基准畸形）
    const repaired = 'start_time' in l
    if (!repaired && end >= start) continue
    const lineSec = lineSecOf(l.text)
    const declared = round(end - lineSec) // 反推 LLM 原始镜内相对声明值
    if (!(declared >= 0 && declared <= s.duration + 1e-6)) {
      problems.push(`${s.shot_number}：反推声明值 ${declared} 越出 [0, ${s.duration}]，跳过`)
      continue
    }
    const newStart = round(s.start_time + declared)
    const newEnd = round(newStart + lineSec)
    console.log(
      `${s.shot_number} [${s.start_time}-${s.end_time}] ${String(l.text).slice(0, 14)}：`,
      `${start}/${end} -> ${newStart}/${newEnd}（声明值 ${declared}s，句长 ${lineSec}s）`
    )
    delete l.start_time
    l.startTime = newStart
    l.endTime = newEnd
    touched = true
    if (newEnd > s.end_time + 0.001) {
      problems.push(`${s.shot_number}：恢复后收口 ${newEnd}s 越出镜尾 ${s.end_time}s（LLM 原始设计本镜超载 ${round(newEnd - s.end_time)}s，如实保留，交契约扫描裁决）`)
    }
  }
  if (touched) updates.push({ id: s.id, dialogue: JSON.stringify(lines) })
}

console.log(`\n共 ${updates.length} 镜待更新`)
for (const p of problems) console.log('⚠️', p)

if (APPLY && updates.length) {
  const stmt = db.prepare('UPDATE shots SET dialogue = ? WHERE id = ?')
  const tx = db.transaction(() => { for (const u of updates) stmt.run(u.dialogue, u.id) })
  tx()
  console.log(`已写入 ${updates.length} 镜`)
} else {
  console.log(APPLY ? '无更新' : '（干跑，加 --apply 生效）')
}
