// 项目级“舞台说明标签”读取与维护。标签存 DB、UI 可调，
// 解决舞台说明（画面定格/旁白/字幕等）被解析成角色或台词的问题。
import { query, execute, transaction } from '../db.js'
import { DEFAULT_SCRIPT_META_LABELS, normalizeMetaLabels } from './scriptMetaLabelDefaults.js'

export function loadScriptMetaLabels(projectId) {
  const id = Number(projectId)
  if (!Number.isInteger(id) || id <= 0) return []
  return query('SELECT label FROM project_script_meta_labels WHERE project_id = ? ORDER BY sort_order, id', [id])
    .map((row) => String(row.label || '').trim())
    .filter(Boolean)
}

export function ensureDefaultScriptMetaLabels(projectId) {
  const id = Number(projectId)
  if (!Number.isInteger(id) || id <= 0) return 0
  let inserted = 0
  DEFAULT_SCRIPT_META_LABELS.forEach((label, index) => {
    inserted += execute(
      'INSERT OR IGNORE INTO project_script_meta_labels (project_id, label, sort_order) VALUES (?, ?, ?)',
      [id, label, index + 1]
    ).changes
  })
  return inserted
}

export function replaceScriptMetaLabels(projectId, labels) {
  const id = Number(projectId)
  if (!Number.isInteger(id) || id <= 0) throw new Error('项目不存在')
  const normalized = normalizeMetaLabels(labels)
  transaction(() => {
    execute('DELETE FROM project_script_meta_labels WHERE project_id = ?', [id])
    normalized.forEach((label, index) => {
      execute('INSERT INTO project_script_meta_labels (project_id, label, sort_order) VALUES (?, ?, ?)', [id, label, index + 1])
    })
  })
  return normalized
}
