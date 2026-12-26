// 分镜契约断言（2026-11-18 整改配套，长期保留在仓库内）：
// 对当前库做只读健康检查，验收「剧本合同化语义层 + 决策落地项」的数据流末端。
// 用法：cd server && npm run verify:storyboard
// 口径：全部只读（readonly 连接），不改库、不调 LLM。shots 为空集时结构性断言 PASS、
// 数据性断言 SKIP——生成一集后重跑即可得到完整判定。
import Database from 'better-sqlite3'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const dbPath = process.env.DB_PATH || path.join(here, '..', 'data.db')
if (!fs.existsSync(dbPath)) {
  console.error(`[verify:storyboard] 找不到数据库：${dbPath}`)
  process.exit(1)
}
const db = new Database(dbPath, { readonly: true })

const results = []
const pass = (name, detail = '') => results.push({ name, ok: true, detail })
const fail = (name, detail = '') => results.push({ name, ok: false, detail })
const skip = (name, detail = '') => results.push({ name, ok: null, detail })

// 1. 结构断言：语义三列 + human_voice 列必须存在（迁移已跑）
const cols = new Set(db.prepare("PRAGMA table_info('shots')").all().map((c) => c.name))
for (const col of ['shot_fact_bindings_json', 'shot_relations_json', 'character_presence_json', 'human_voice', 'compiled_prompt', 'final_state_json']) {
  cols.has(col) ? pass(`列存在 shots.${col}`) : fail(`列存在 shots.${col}`, '缺列——db.js 迁移未生效或 schema 不一致')
}

const shotCount = db.prepare('SELECT COUNT(*) AS n FROM shots').get().n
if (shotCount === 0) {
  skip('语义三列非空（数据性）', 'shots 表当前 0 行——生成一集分镜后重跑本脚本得到真实判定')
} else {
  // 2. 数据断言（现行契约，2026-11-22 起）：语义三列（fact_bindings / relations / character_presence）
  // 已退役，剧本事实由 description / actionNote 文字承载，开场与收尾由 world_state_in / world_state_out
  // 承载（收尾与 final_frame 同源）。有拍点绑定的镜必须带画面描述与收尾状态；旧结构镜的语义列
  // 残留属兼容读取范围，只计数不判失败。
  const legacySemRows = db.prepare("SELECT COUNT(*) AS n FROM shots WHERE COALESCE(shot_fact_bindings_json, '') NOT IN ('', '[]') OR COALESCE(shot_relations_json, '') NOT IN ('', '[]') OR COALESCE(character_presence_json, '') NOT IN ('', '[]')").get().n
  const beatRows = db.prepare('SELECT COUNT(DISTINCT shot_id) AS n FROM shot_script_beats').get().n
  if (beatRows > 0) {
    const missing = db.prepare("SELECT COUNT(*) AS n FROM shots s WHERE EXISTS (SELECT 1 FROM shot_script_beats b WHERE b.shot_id = s.id) AND (COALESCE(s.description, '') = '' OR COALESCE(s.world_state_out, '') = '')").get().n
    missing === 0
      ? pass('剧本事实承载贯通（现行契约）', `${beatRows} 镜有拍点绑定，画面描述与收尾状态均非空；${legacySemRows} 镜带旧语义结构`)
      : fail('剧本事实承载贯通（现行契约）', `${missing} 个有拍点绑定的镜缺画面描述或收尾状态（world_state_out）`)
  } else {
    skip('剧本事实承载贯通（数据性）', '无拍点绑定（该集未重存剧本生成拍点）')
  }
  // 3. 数据断言：>3 说话人镜数 = 0（计划层契约 + 机检兜底后不应再有）
  const over3 = []
  for (const r of db.prepare('SELECT id, shot_number, dialogue FROM shots WHERE dialogue IS NOT NULL').all()) {
    try {
      const list = JSON.parse(r.dialogue || '[]')
      const speakers = new Set((Array.isArray(list) ? list : []).map((d) => String(d?.character || '').trim()).filter(Boolean))
      if (speakers.size > 3) over3.push(`${r.shot_number || r.id}(${speakers.size}人)`)
    } catch { /* 坏 JSON 由 DIALOGUE_JSON_INVALID 负责 */ }
  }
  over3.length === 0
    ? pass('一镜 ≤3 说话人')
    : fail('一镜 ≤3 说话人', `超限镜：${over3.slice(0, 5).join('、')}${over3.length > 5 ? ` 等 ${over3.length} 镜` : ''}——请拆镜`)
  // 4. 数据断言：非剧情配乐恒空（契约要求；允许显式清空后不应再有存量脏值）
  const ndm = db.prepare("SELECT COUNT(*) AS n FROM shots WHERE non_diegetic_music IS NOT NULL AND TRIM(non_diegetic_music) != ''").get().n
  ndm === 0 ? pass('non_diegetic_music 恒空（契约）') : fail('non_diegetic_music 恒空（契约）', `${ndm} 镜有值——NON_DIEGETIC_MUSIC_FORBIDDEN 将拦出片`)
}

db.close()
let failed = 0
for (const r of results) {
  const mark = r.ok === true ? 'PASS' : r.ok === false ? 'FAIL' : 'SKIP'
  if (r.ok === false) failed += 1
  console.log(`[${mark}] ${r.name}${r.detail ? ` —— ${r.detail}` : ''}`)
}
console.log(failed ? `\n${failed} 项未通过` : '\n全部通过')
process.exit(failed ? 1 : 0)
