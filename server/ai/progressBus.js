import { config } from '../config.js'
import { labelOfPhase } from './progressPhases.js'
import { query, execute } from '../db.js'

// ── DB 唯一真相层（2026-10-07 批5 任务系统合一）──────────────────────────────
// 内存 store 是缓存与推送层；progress_snapshots 表是唯一真相：
// 每次 report 同步落库，sweep 淘汰同步删行，重启后从表恢复——短时重启进度不再丢失，
// 未结束的活动进度一律按「服务重启，任务已中断」归档（快照没有执行能力）。
function persistSnapshot(episodeId, task, value) {
  try {
    execute(
      `INSERT INTO progress_snapshots (episode_id, task, payload, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(episode_id, task) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`,
      [Number(episodeId) || 0, String(task || 'default'), JSON.stringify(value), Number(value?.updatedAt) || Date.now()]
    )
  } catch { /* 进度持久化失败不阻断生成 */ }
}

function removeSnapshot(episodeId, task) {
  try {
    execute('DELETE FROM progress_snapshots WHERE episode_id = ? AND task = ?', [Number(episodeId) || 0, String(task || 'default')])
  } catch { }
}

function splitKey(k) {
  const idx = String(k || '').indexOf('::')
  if (idx < 0) return [0, 'default']
  return [Number(String(k).slice(0, idx)) || 0, String(k).slice(idx + 2)]
}

function loadSnapshotsFromDb() {
  try {
    const now = Date.now()
    const rows = query('SELECT * FROM progress_snapshots')
    let archived = 0
    for (const r of rows) {
      let v = null
      try { v = JSON.parse(r.payload) } catch { continue }
      // 本模块仅用于请求内的分镜生成/导入/补全；进程重启后这些请求均已终止。
      // 最近的快照同样不能续执行，不能用快照年龄决定任务是否仍在运行。
      if (v && !v.done) {
        v = { ...v, done: true, interrupted: true, phase: 'done', finishedAt: now,
          message: '服务重启，任务已中断，请重新发起生成' }
        persistSnapshot(r.episode_id, r.task, v)
        archived++
      }
      if (v) store.set(keyOf(r.episode_id, r.task), v)
    }
    if (archived) console.log(`[progressBus] 重启恢复：${archived} 条在途进度按「服务重启中断」归档`)
  } catch (e) {
    console.warn('[progressBus] 进度快照恢复失败（不影响启动）:', e.message)
  }
}

const TTL_AFTER_DONE_MS = config.progress?.ttlAfterDoneMs ?? 30_000
const STALE_ACTIVE_MS = config.progress?.staleActiveMs ?? 30 * 60 * 1000
const MAX_ENTRIES = config.progress?.maxEntries ?? 200

const store = new Map()

let globalSeq = 0

function keyOf(episodeId, task) {
  return `${String(episodeId || '')}::${String(task || 'default')}`
}

function sweep(now = Date.now()) {
  for (const [k, v] of store) {
    if (!v) { store.delete(k); removeSnapshot(...splitKey(k)); continue }
    if (v.done) {
      if (now - (v.finishedAt || v.updatedAt || 0) > TTL_AFTER_DONE_MS) { store.delete(k); removeSnapshot(...splitKey(k)) }
    } else if (now - (v.updatedAt || 0) > STALE_ACTIVE_MS) {
      store.delete(k); removeSnapshot(...splitKey(k))
    }
  }
  if (store.size > MAX_ENTRIES) {
    const candidates = [...store.entries()]
      .filter(([, v]) => v && v.done)
      .sort((a, b) => (a[1].updatedAt || 0) - (b[1].updatedAt || 0))
    while (store.size > MAX_ENTRIES && candidates.length) {
      const [k] = candidates.shift()
      store.delete(k)
      removeSnapshot(...splitKey(k))
    }
  }
}

export function reportProgress(episodeId, task, payload = {}) {
  try {
    const key = keyOf(episodeId, task)
    const now = Date.now()
    const prev = store.get(key)

    const isDone = payload.finished === true || payload.done === true

    const numericDone = typeof payload.done === 'number' ? payload.done : null
    const hasNumericDone = numericDone !== null && Number.isFinite(numericDone)

    const { done: _rawDone, finished: _rawFinished, restart: _rawRestart, ...rest } = payload

    // 计时起点只在「新一轮开始」时重置：显式 restart（各生成路由的起跑 report）／上一条已结束／无历史。
    // 同一次运行内的后续 report 沿用原 startedAt，保证「已用时间」= 本次运行时长。
    // 若不重置，上一次未结束的旧进度（最长存活 STALE_ACTIVE_MS，或重启后从 DB 恢复的快照）
    // 会让刚开始的新一轮继承旧起点，把旧运行时长一并算进来（如刚生成第 1 场却显示「已用 20 分」）。
    const isFreshRun = payload.restart === true || !prev || prev.done === true
    const startedAt = isFreshRun ? now : (prev?.startedAt || now)

    const next = {
      ...(prev || {}),
      ...rest,
      doneCount: hasNumericDone ? numericDone : (prev?.doneCount ?? null),
      done: isDone,
      seq: ++globalSeq,
      startedAt,
      updatedAt: now,
    }
    if (isDone) next.finishedAt = now
    else if (isFreshRun) {
      delete next.finishedAt
      delete next.interrupted
      delete next.failed
    }

    store.set(key, next)
    persistSnapshot(episodeId, task, next)
    sweep(now)
  } catch {
  }
}

export function finishProgress(episodeId, task, payload = {}) {
  reportProgress(episodeId, task, { ...payload, finished: true })
}

export function makeReporter(episodeId, task) {
  return (payload) => reportProgress(episodeId, task, payload)
}

export function getProgress(episodeId, task) {
  try {
    const v = store.get(keyOf(episodeId, task))
    if (!v) return null
    return decorate(v)
  } catch {
    return null
  }
}

export function getActiveProgress(episodeId) {
  try {
    const prefix = `${String(episodeId || '')}::`
    let best = null
    for (const [k, v] of store) {
      if (!k.startsWith(prefix) || !v) continue
      if (!best) { best = v; continue }
      if (best.done && !v.done) { best = v; continue }
      if (best.done === v.done && isNewer(v, best)) best = v
    }
    return best ? decorate(best) : null
  } catch {
    return null
  }
}

function isNewer(a, b) {
  const sa = Number(a?.seq)
  const sb = Number(b?.seq)
  if (Number.isFinite(sa) && Number.isFinite(sb)) return sa > sb
  return (a?.updatedAt || 0) > (b?.updatedAt || 0)
}

export function listProgress(episodeId) {
  try {
    const prefix = `${String(episodeId || '')}::`
    const out = []
    for (const [k, v] of store) {
      if (!k.startsWith(prefix) || !v) continue
      out.push({ task: k.slice(prefix.length), ...decorate(v) })
    }
    return out
  } catch {
    return []
  }
}

function decorate(v) {
  const now = Date.now()
  const total = Number(v.total) || 0
  const raw = v.doneCount
  const hasCount = typeof raw === 'number' && Number.isFinite(raw) && raw >= 0
  const percent = total > 0 && hasCount
    ? Math.min(100, Math.round((raw / total) * 100))
    : (v.done ? 100 : null)
  const startAt = v.startedAt || v.updatedAt || now
  const endAt = v.done ? (v.finishedAt || v.updatedAt || now) : now
  const elapsedMs = Math.max(0, endAt - startAt)
  return {
    ...v,
    active: !v.done,
    phaseLabel: v.interrupted ? '已中断' : v.failed ? '失败' : labelOfPhase(v.phase),
    doneCount: hasCount ? raw : null,
    total: total || null,
    percent,
    elapsedMs,
  }
}

// 模块加载即从 DB 恢复（db.js 初始化完成后才能查表，故放在文件尾部执行）。
loadSnapshotsFromDb()

