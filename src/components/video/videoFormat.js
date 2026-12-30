// 短片页时间与标签格式化工具（库内时间 UTC，展示统一 Asia/Shanghai +8）

export function fmtTime(raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  const norm = /Z$|[+-]\d{2}:?\d{2}$/.test(s) ? s : s.replace(' ', 'T') + 'Z'
  const d = new Date(norm)
  if (Number.isNaN(d.getTime())) return s.slice(5, 16)
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(d)
  const get = (t) => (parts.find((x) => x.type === t) || {}).value || ''
  return `${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`
}

/** 后端标签如「段1-1」「段 1-1」「1-1」统一转为「分镜 1-1」展示 */
export function toDisplayLabel(raw) {
  const body = String(raw || '').trim().replace(/^分镜\s*/, '').replace(/^段\s*/, '')
  return body ? `分镜 ${body}` : '分镜'
}

/** 画面规格短标签：从 '9:16 (Portrait Widescreen)' 提取 '9:16' */
export function aspectRatioShort(value) {
  const m = String(value || '').match(/\d+\s*:\s*\d+/)
  return m ? m[0].replace(/\s+/g, '') : String(value || '—')
}
