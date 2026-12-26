import path from 'node:path'
import { UPLOADS_URL_SLASH, uploadsUrl, uploadsDir, shotVideoRelName, segmentVideoRelName } from './paths.js'
import fs from 'node:fs'
import { query, queryOne, execute } from './db.js'
import { insecureDownload, isPlausibleMp4, queryTaskOutput } from './ai/runninghub.js'
import { extractLastFrameForContinuity } from './ai/v4Video.js'
import { recordAlert } from './ai/alerts.js'
import { segmentContentFpById } from './ai/shared.js'
import { qcRenderAfterRender } from './ai/qcRender.js'
import { qcDialogueAudioAfterRender } from './ai/audioSyncQc.js'

// N6（2026-10-09）：RunningHub 云端成片链接 TTL 为 24 小时（combatVideo 下载失败兜底
// 同源）。此前窗口只给 50 分钟就宣告"云端链接已过期"，提前 23 小时放弃——慢任务/晚出片
// 的链接实际还活着。窗口对齐 24h，每 5 分钟扫一轮，窗口内最多约 288 次尝试。
const WINDOW_MS = 24 * 60 * 60 * 1000
const INTERVAL_MS = 5 * 60 * 1000

execute(`CREATE TABLE IF NOT EXISTS salvage_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shot_id INTEGER NOT NULL DEFAULT 0,
  shot_number TEXT,
  episode_id INTEGER,
  segment_id INTEGER,
  task_id TEXT,
  url TEXT,
  enqueued_at TEXT NOT NULL,
  attempts INTEGER DEFAULT 0,
  last_attempt_at TEXT,
  last_error TEXT,
  status TEXT DEFAULT 'pending'
)`)

// 段内切（2026-10-14，任务#6）：段任务打捞登记。segmentId 非空 = 段级打捞
//（成片挂段级，回写 segments）；空 = 旧镜级打捞（过渡期遗留 pending 行兜底）。
export function enqueueSalvage({ shotId, shotNumber, episodeId, segmentId, taskId, url }) {
  try {
    const existing = query("SELECT id FROM salvage_queue WHERE shot_id = ? AND status = 'pending'", [Number(shotId)])[0]
    const label = shotNumber || shotId
    if (existing) {
      execute(`UPDATE salvage_queue SET task_id = COALESCE(?, task_id), url = COALESCE(?, url), episode_id = COALESCE(?, episode_id), shot_number = COALESCE(?, shot_number), segment_id = COALESCE(?, segment_id), enqueued_at = ?, attempts = 0, last_error = NULL WHERE id = ?`,
        [taskId || null, url || null, episodeId || null, label || null, segmentId || null, new Date().toISOString(), existing.id])
    } else {
      execute(
        `INSERT INTO salvage_queue (shot_id, shot_number, episode_id, segment_id, task_id, url, enqueued_at)
         VALUES (?,?,?,?,?,?,?)`,
        [Number(shotId) || 0, label || null, episodeId || null, segmentId || null, taskId || null, url || null,
          new Date().toISOString()]
      )
    }
    console.log(`[salvage] ${segmentId ? `段 ${segmentId}` : `镜 ${label}`} 已登记打捞队列（taskId=${taskId || '无'}）`)
  } catch (e) {
    console.warn('[salvage] 登记打捞失败（不影响主流程）:', e.message)
  }
}

function describeTarget(row) {
  return row.segment_id ? `段 ${row.segment_id}` : `镜 ${row.shot_number || row.shot_id}`
}

async function collectCandidates(row) {
  const candidates = new Set()
  if (row.url) candidates.add(row.url)
  if (row.task_id) {
    try {
      const q = await queryTaskOutput(row.task_id)
      for (const r of (Array.isArray(q?.allResults) ? q.allResults : [])) {
        if (r?.url) candidates.add(String(r.url))
      }
    } catch (e) {
      console.warn(`[salvage] ${describeTarget(row)} 重查任务输出失败（下轮再试）:`, e.message)
    }
  }
  return candidates
}

async function tryDownloadAny(candidateUrls) {
  for (const u of candidateUrls) {
    try {
      const buf = await insecureDownload(u)
      if (isPlausibleMp4(buf)) return buf
    } catch {  }
  }
  return null
}

async function salvageOnce() {
  const rows = query(`SELECT * FROM salvage_queue WHERE status = 'pending' ORDER BY enqueued_at`)
  if (!rows.length) return
  for (const row of rows) {
    const ageMs = Date.now() - new Date(row.enqueued_at).getTime()
    if (ageMs > WINDOW_MS) {
      execute(`UPDATE salvage_queue SET status = 'dead', last_attempt_at = ?, last_error = '打捞窗口耗尽' WHERE id = ?`, [new Date().toISOString(), row.id])
      recordAlert({ episodeId: row.episode_id, shotId: Number(row.shot_id) || null, shotNumber: row.shot_number, source: 'salvage', level: 'error',
        message: `${describeTarget(row)} 成片打捞失败：24 小时窗口内 ${row.attempts} 次尝试全灭，云端链接已过期——需重新出片` })
      console.warn(`[salvage] ${describeTarget(row)} 打捞窗口耗尽（${row.attempts} 次），标 dead`)
      continue
    }
    try {
      const candidates = await collectCandidates(row)
      const buf = await tryDownloadAny([...candidates])
      if (!buf) {
        execute(`UPDATE salvage_queue SET attempts = attempts + 1, last_attempt_at = ?, last_error = ? WHERE id = ?`,
          [new Date().toISOString(), `${candidates.size} 个候选链接全部下载失败或校验不过`, row.id])
        console.warn(`[salvage] ${describeTarget(row)} 第 ${row.attempts + 1} 次打捞失败（${candidates.size} 个候选），5 分钟后再试`)
        continue
      }
      salvageShotRow(row, buf)
    } catch (e) {
      execute(`UPDATE salvage_queue SET attempts = attempts + 1, last_attempt_at = ?, last_error = ? WHERE id = ?`,
        [new Date().toISOString(), String(e.message || e).slice(0, 200), row.id])
      console.warn(`[salvage] ${describeTarget(row)} 打捞异常（下轮再试）:`, e.message)
    }
  }
}

// 打捞片与正常出片共用同一套本地质检：黑帧/静止/静音 + 台词窗语音。
// 语义 QC 依赖参考图快照；打捞链路没有原始 refs，不在有图时误跑空比对。
function runSalvageQc({ absPath, resultUrl, episodeId, shotId, shotNumber, shots = [] }) {
  qcRenderAfterRender({ resultUrl, absPath, episodeId, shotId, shotNumber })
    .then((r) => { if (r?.alerts) console.warn(`[salvage] 成片质检报 ${r.alerts} 条告警`) })
    .catch((e) => console.warn(`[salvage] 成片质检失败（不影响成片）: ${e.message}`))
  qcDialogueAudioAfterRender({ resultUrl, absPath, episodeId, shotId, shotNumber, shots })
    .then((r) => { if (r?.alerts) console.warn(`[salvage] 台词窗语音检测报 ${r.alerts} 条告警`) })
    .catch((e) => console.warn(`[salvage] 台词窗语音检测失败（不影响成片）: ${e.message}`))
}

function salvageShotRow(row, buf) {
  // 段内切（2026-10-14，任务#6）：打捞回写段级化。登记行带 segment_id → 回写 segments
  //（成片挂段级，shots.video_url 已死列）；老登记行无 segment_id 但镜已挂段（段化前登记、
  // 段化后打捞成功的过渡场景）→ 也按段回写；两者皆无才走旧镜级回写（纯镜兜底，防孤儿）。
  const segId = row.segment_id || queryOne('SELECT segment_id FROM shots WHERE id = ?', [row.shot_id])?.segment_id || null
  if (segId) {
    const filename = segmentVideoRelName(segId, 'salvage')
    const absPath = path.join(uploadsDir, filename)
    fs.mkdirSync(path.dirname(absPath), { recursive: true })
    fs.writeFileSync(absPath, buf)
    // 守卫与段 finalize 同款：库里已是本地新片（重出已落库）则弃用打捞旧片
    // 打捞片没有原始 refs 快照可恢复，但内容指纹必须按当前段内容补写，
    // 否则合成门禁与“成片过时”判定对打捞片失效。
    const segmentContentFp = segmentContentFpById(segId)
    const res = execute(`UPDATE segments SET video_url = ?, video_generated = 1, video_refs_json = '', video_content_fp = ? WHERE id = ? AND (video_url IS NULL OR video_url NOT LIKE '${UPLOADS_URL_SLASH}%')`,
      [`${uploadsUrl(filename)}`, segmentContentFp, segId])
    if (res.changes > 0) {
      extractLastFrameForContinuity(segId, absPath).catch((e) => {
        console.warn(`[salvage] 段 ${segId} 打捞成功但尾帧抽取失败（不影响成片，仅影响下一段续接锚）: ${e.message}`)
      })
      const segmentShots = query('SELECT * FROM shots WHERE segment_id = ? ORDER BY start_time, id', [segId])
      runSalvageQc({
        absPath,
        resultUrl: `${uploadsUrl(filename)}`,
        episodeId: row.episode_id,
        shotId: Number(row.shot_id) || null,
        shotNumber: row.shot_number,
        shots: segmentShots,
      })
      execute(`UPDATE salvage_queue SET status = 'done', last_attempt_at = ? WHERE id = ?`, [new Date().toISOString(), row.id])
      recordAlert({ episodeId: row.episode_id, shotId: Number(row.shot_id) || null, shotNumber: row.shot_number, source: 'salvage', level: 'info',
        message: `段（${row.shot_number}）成片打捞成功（第 ${row.attempts + 1} 次尝试）：已回写 /uploads/${filename}（${(buf.length / 1048576).toFixed(1)}MB）` })
      console.log(`[salvage] ✓ 段 ${segId} 打捞成功 → /uploads/${filename}（${(buf.length / 1048576).toFixed(1)}MB）`)
    } else {
      try { fs.unlinkSync(absPath) } catch {  }
      execute(`UPDATE salvage_queue SET status = 'done', last_attempt_at = ?, last_error = '库里已是本地新片，打捞旧片弃用' WHERE id = ?`, [new Date().toISOString(), row.id])
      console.log(`[salvage] 段 ${segId} 库里已是本地新片，打捞到的旧片弃用`)
    }
    return
  }
  const filename = shotVideoRelName(row.shot_id, 'salvage')
  const absPath = path.join(uploadsDir, filename)
  fs.mkdirSync(path.dirname(absPath), { recursive: true })
  fs.writeFileSync(absPath, buf)
  // 与正常出片路径对齐：落库成功后补抽尾帧（fire-and-forget，不阻塞打捞主流程），
  // 否则本镜不产生续接锚——下一镜的软接续会断链
  // 要求「重出该镜」形成告警循环。失败只告警，不影响成片落库。
  const res = execute(`UPDATE shots SET video_url = ?, video_generated = 1, retry_feedback = '', shot_review = NULL WHERE id = ? AND (video_url IS NULL OR video_url NOT LIKE '${UPLOADS_URL_SLASH}%')`,
    [`${uploadsUrl(filename)}`, row.shot_id])
  if (res.changes > 0) {
    extractLastFrameForContinuity(row.shot_id, absPath).catch((e) => {
      console.warn(`[salvage] 镜 ${row.shot_id} 打捞成功但尾帧抽取失败（不影响成片，仅影响下一镜续接锚）: ${e.message}`)
    })
    const shotRow = queryOne('SELECT * FROM shots WHERE id = ?', [row.shot_id])
    runSalvageQc({
      absPath,
      resultUrl: `${uploadsUrl(filename)}`,
      episodeId: row.episode_id,
      shotId: row.shot_id,
      shotNumber: row.shot_number,
      shots: shotRow ? [shotRow] : [],
    })
    execute(`UPDATE salvage_queue SET status = 'done', last_attempt_at = ? WHERE id = ?`, [new Date().toISOString(), row.id])
    recordAlert({ episodeId: row.episode_id, shotId: row.shot_id, shotNumber: row.shot_number, source: 'salvage', level: 'info',
      message: `镜 ${row.shot_number} 成片打捞成功（第 ${row.attempts + 1} 次尝试）：已回写 /uploads/${filename}（${(buf.length / 1048576).toFixed(1)}MB），钩子链恢复可用` })
    console.log(`[salvage] ✓ 镜 ${row.shot_number} 打捞成功 → /uploads/${filename}（${(buf.length / 1048576).toFixed(1)}MB）`)
  } else {
    try { fs.unlinkSync(path.join(uploadsDir, filename)) } catch {  }
    execute(`UPDATE salvage_queue SET status = 'done', last_attempt_at = ?, last_error = '库里已是本地新片，打捞旧片弃用' WHERE id = ?`, [new Date().toISOString(), row.id])
    console.log(`[salvage] 镜 ${row.shot_number} 库里已是本地新片，打捞到的旧片弃用`)
  }
}

let timer = null
export function startSalvageWorker() {
  if (timer) return 
  setTimeout(() => { salvageOnce().catch((e) => console.warn('[salvage] 扫描异常:', e.message)) }, 60000)
  timer = setInterval(() => { salvageOnce().catch((e) => console.warn('[salvage] 扫描异常:', e.message)) }, INTERVAL_MS)
  timer.unref?.() 
  console.log('[salvage] 成片打捞守护已启动（每 5 分钟扫描，24 小时窗口）')
}

