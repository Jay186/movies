// 剧本舞台说明标签的默认种子与纯函数（叶子模块，不依赖 DB）。
// 这些标签是“不应被当作角色/说话人”的结构化判据；项目可在 UI 中增删，
// 因此运行时必须从 project_script_meta_labels 读取，不得只在代码里写死。
export const DEFAULT_SCRIPT_META_LABELS = Object.freeze([
  '画面定格',
  '定格',
  '画面',
  '镜头',
  '字幕',
  '旁白',
  '画外音',
  '音效',
  '声音',
  '转场',
  '舞台说明',
  '舞台指示',
])

export function normalizeMetaLabels(input) {
  const seen = new Set()
  const out = []
  for (const raw of Array.isArray(input) ? input : []) {
    const label = String(raw || '').trim().replace(/[：:（）()\[\]【】]/g, '')
    if (!label || label.length > 12 || seen.has(label)) continue
    seen.add(label)
    out.push(label)
  }
  return out
}

export function isMetaLabel(value, metaLabels = []) {
  const label = String(value || '').trim()
  if (!label) return false
  return normalizeMetaLabels(metaLabels).includes(label)
}
