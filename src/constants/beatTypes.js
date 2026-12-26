// 分场「节拍」取值域（前端）。取值与 server/ai/beatTypes.js **严格一致**——
// 改任何一边都必须同时改另一边（后端是判据侧事实源，这里是展示侧）。
//
// 节拍决定分镜生成的镜头密度与时长分配软引导（钩子场节奏快、高潮场镜头数与时长上限放宽）。
// 它是枚举，脏值一律回落「未标注」，不能让用户随手填。

export const BEAT_UNSPECIFIED = ''

export const BEATS = [
  { value: '钩子', label: '钩子', hint: '开场钩子：3 秒内抓人，建立悬念或冲突' },
  { value: '建立', label: '建立', hint: '建立人物关系与处境' },
  { value: '升级', label: '升级', hint: '冲突升级，压力递增' },
  { value: '转折', label: '转折', hint: '反转或关键抉择，改变走向' },
  { value: '高潮', label: '高潮', hint: '本场/本集情绪顶点，集尾留钩子' },
]

export const BEAT_OPTIONS = [
  { value: BEAT_UNSPECIFIED, label: '未标注' },
  ...BEATS.map((b) => ({ value: b.value, label: b.label })),
]

export const beatLabel = (v) => BEATS.find((b) => b.value === v)?.label || '未标注'
export const beatHint = (v) => BEATS.find((b) => b.value === v)?.hint || ''
