// 历史孤儿行清理（默认只报告，不删任何行）
//
// 背景：删项目/删集时，无外键的表（告警、调用台账、合成片、配乐、场景视图、进度、断点、
// 打捞、命名规则、资产图历史、镜头版本/提示词快照）不会级联删除，库里会留下指向已不存在
// 集/镜/资产的孤儿行。删除路径已在 2026-12-24 补齐，本脚本只处理**存量**。
//
// 用法：
//   node scripts/cleanup-orphan-rows.mjs                          # 只报告（安全）
//   node scripts/cleanup-orphan-rows.mjs --apply                  # 删除，但不含 ai_calls
//   node scripts/cleanup-orphan-rows.mjs --apply --with-ai-calls  # 含 ai_calls（先整行备份）
//   DB_PATH=/path/to/copy.db node scripts/cleanup-orphan-rows.mjs --apply   # 对副本执行
//
// 不可逆：--apply 会真删。ai_calls 是历史模型调用台账（含 prompt/失败诊断），
// 默认不删；要删必须显式加 --with-ai-calls，且会先把待删行整行备份成 JSONL。
import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { config } from '../config.js'
import { serverDir } from '../paths.js'

const args = new Set(process.argv.slice(2))
const APPLY = args.has('--apply')
const WITH_AI_CALLS = args.has('--with-ai-calls')

const dbPath = config.db.path
const db = new Database(dbPath)

// 每项：表名、判定孤儿行的 SQL 条件、是否需要 ai_calls 授权
const TARGETS = [
  ['system_alerts', `episode_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM episodes e WHERE e.id = system_alerts.episode_id)`, false],
  ['system_alerts', `shot_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM shots s WHERE s.id = system_alerts.shot_id)`, false],
  ['compose_outputs', `NOT EXISTS(SELECT 1 FROM episodes e WHERE e.id = compose_outputs.episode_id)`, false],
  ['bgm_cues', `NOT EXISTS(SELECT 1 FROM episodes e WHERE e.id = bgm_cues.episode_id)`, false],
  ['scene_views', `NOT EXISTS(SELECT 1 FROM episodes e WHERE e.id = scene_views.episode_id)`, false],
  ['progress_snapshots', `NOT EXISTS(SELECT 1 FROM episodes e WHERE e.id = progress_snapshots.episode_id)`, false],
  ['storyboard_scene_checkpoints', `NOT EXISTS(SELECT 1 FROM episodes e WHERE e.id = storyboard_scene_checkpoints.episode_id)`, false],
  ['salvage_queue', `episode_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM episodes e WHERE e.id = salvage_queue.episode_id)`, false],
  ['video_jobs', `NOT EXISTS(SELECT 1 FROM episodes e WHERE e.id = video_jobs.episode_id)`, false],
  ['project_asset_aliases', `NOT EXISTS(SELECT 1 FROM projects p WHERE p.id = project_asset_aliases.project_id)`, false],
  ['shot_versions', `NOT EXISTS(SELECT 1 FROM shots s WHERE s.id = shot_versions.shot_id)`, false],
  ['shot_prompt_snapshots', `NOT EXISTS(SELECT 1 FROM shots s WHERE s.id = shot_prompt_snapshots.shot_id)`, false],
  // 角色图片历史的 asset_id 是项目主档 id（project_characters.id），不是集级 characters 行 id
  ['asset_image_history', `asset_type = 'character' AND NOT EXISTS(SELECT 1 FROM project_characters pc WHERE pc.id = asset_image_history.asset_id)`, false],
  ['asset_image_history', `asset_type = 'prop' AND NOT EXISTS(SELECT 1 FROM props p WHERE p.id = asset_image_history.asset_id)`, false],
  ['asset_image_history', `asset_type = 'scene' AND NOT EXISTS(SELECT 1 FROM scenes s WHERE s.id = asset_image_history.asset_id)`, false],
  ['ai_calls', `episode_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM episodes e WHERE e.id = ai_calls.episode_id)`, true],
]

const plan = []
for (const [table, where, needsAiCalls] of TARGETS) {
  let count = 0
  try {
    count = db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get().n
  } catch (e) {
    console.log(`跳过 ${table}（${e.message}）`)
    continue
  }
  if (count) plan.push({ table, where, count, needsAiCalls })
}

console.log(`库：${dbPath}`)
console.log(`模式：${APPLY ? '删除' : '只报告（加 --apply 才删）'}${WITH_AI_CALLS ? '，含 ai_calls' : '，不含 ai_calls'}`)
console.log('--- 孤儿行统计 ---')
let total = 0
for (const p of plan) {
  console.log(`${String(p.count).padStart(6)}  ${p.table}${p.needsAiCalls ? '（需 --with-ai-calls）' : ''}`)
  total += p.count
}
console.log(`${String(total).padStart(6)}  合计`)

if (!APPLY) { db.close(); process.exit(0) }

const toDelete = plan.filter((p) => !p.needsAiCalls || WITH_AI_CALLS)
if (!toDelete.length) { console.log('没有可删的行（ai_calls 需显式 --with-ai-calls）'); db.close(); process.exit(0) }

// 备份：把待删行整行写成 JSONL，删错了还能救回来。
const backupDir = path.join(serverDir, 'generated')
fs.mkdirSync(backupDir, { recursive: true })
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const backupFile = path.join(backupDir, `orphan-backup-${stamp}.jsonl`)
const out = fs.createWriteStream(backupFile, { encoding: 'utf8' })
for (const p of toDelete) {
  const rows = db.prepare(`SELECT * FROM ${p.table} WHERE ${p.where}`).all()
  for (const row of rows) out.write(JSON.stringify({ table: p.table, row }) + '\n')
}
out.end()
console.log(`备份已写入：${backupFile}`)

const tx = db.transaction(() => {
  let deleted = 0
  for (const p of toDelete) {
    const r = db.prepare(`DELETE FROM ${p.table} WHERE ${p.where}`).run()
    deleted += r.changes
  }
  return deleted
})
const deleted = tx()
console.log(`已删除 ${deleted} 行`)
db.close()
