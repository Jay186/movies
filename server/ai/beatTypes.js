// 分场「节拍」取值域（2026-11-03）——红果格式全链路重构的结构化节拍字段唯一事实源。
//
// 由来：五节拍（钩子/建立/升级/转折/高潮）此前只是 manju-laoli episode-structure-rules.md
// 里的方法论，靠提示词注入让 AI 「内部遵守」，剧本正文里没有机器可读落点，分镜生成无法
// 主动利用——镜头密度与时长分配只能靠剧本行被动推断。改为结构化字段：每场一列 beat，
// AI 生成剧本时同步标注（场标下「节拍：」元信息行），分场面板可改，分镜生成直接读列。
//
// 领域枚举定义（与 designSystemTypes.js / assetTypes.js 同类），不是业务词表：
// 取值域本身有限且集中定义，新增节拍只改这里一处。取值对齐 episode-structure-rules.md
// 五节拍；「尾钩」不单列枚举——尾钩是「高潮场且为该集最后一场」的语义，由分镜提示词的
// 既有「集尾必留钩子」规则覆盖（数据驱动，代码不做 if-else 映射，遵守反硬编码纪律）。

export const BEAT_HOOK = '钩子'
export const BEAT_SETUP = '建立'
export const BEAT_ESCALATE = '升级'
export const BEAT_TURN = '转折'
export const BEAT_CLIMAX = '高潮'

export const BEAT_UNSPECIFIED = ''

// 取值顺序即节拍推进序——供分镜生成做镜头密度/时长软引导（如钩子场节奏偏快、
// 高潮场镜头数与时长上限放宽）。序号由 normalizeBeatRank 暴露，不在调用方写死。
export const BEATS = [
  { value: BEAT_HOOK, label: '钩子', labelEn: 'hook', rank: 0, hint: '开场钩子：3 秒内抓人，建立悬念或冲突' },
  { value: BEAT_SETUP, label: '建立', labelEn: 'setup', rank: 1, hint: '建立人物关系与处境' },
  { value: BEAT_ESCALATE, label: '升级', labelEn: 'escalate', rank: 2, hint: '冲突升级，压力递增' },
  { value: BEAT_TURN, label: '转折', labelEn: 'turn', rank: 3, hint: '反转或关键抉择，改变走向' },
  { value: BEAT_CLIMAX, label: '高潮', labelEn: 'climax', rank: 4, hint: '本场/本集情绪顶点，集尾留钩子' },
]

const BY_VALUE = new Map(BEATS.map((b) => [b.value, b]))

export const beatMeta = (v) => BY_VALUE.get(String(v || '').trim()) || null
export const beatLabel = (v) => beatMeta(v)?.label || '未标注'
export const beatLabelEn = (v) => beatMeta(v)?.labelEn || ''
export const beatRank = (v) => beatMeta(v)?.rank ?? null

// 归一化：只接受本文件定义的取值，其余一律回落「未标注」。
// 模型可能输出带空格/全半角差异，按 value 与 label 都匹配一次。
export function normalizeBeat(v) {
  const raw = String(v == null ? '' : v).trim()
  if (!raw) return BEAT_UNSPECIFIED
  if (BY_VALUE.has(raw)) return raw
  const hit = BEATS.find((b) => b.value === raw || b.label === raw || b.labelEn.toLowerCase() === raw.toLowerCase())
  return hit ? hit.value : BEAT_UNSPECIFIED
}

export const isBeatSpecified = (v) => Boolean(beatMeta(v))
export const isValidBeat = (v) => {
  const n = normalizeBeat(v)
  return n !== BEAT_UNSPECIFIED
}

// 场序列的节拍推进是否单调不降（钩子→建立→…→高潮，允许同节拍连场）。
// 用于分场校验的 WARN 级提示（不阻断保存）：节拍倒退往往意味着场次顺序需要调整。
export function isBeatProgressionMonotonic(beats = []) {
  let last = -1
  for (const v of beats) {
    const r = beatRank(v)
    if (r == null) continue
    if (r < last) return false
    last = r
  }
  return true
}
