// 弱否定观测词表——唯一事实源（2026-11-01 从 compileShot.js 搬出）。
// 三方共用同一份，防词表漂移：
//   · positivePhrasing.js  翻译出口闸（命中即定向重写）
//   · compileShot.js        编译期观测告警（compileNegConstraint，兜底）
//   · alertReconcile.js     启动对账（数据已证明修复的告警自动归档）
// 零依赖模块：shotEnglish → positivePhrasing → 本模块，物理上断开 shotEnglish ⇄ compileShot
// 的循环引用（compileShot 自身 import shotEnglish 的三个函数）。
//
// 2026-10-31 修订口径（从 compileShot.js 随迁）：剔除裸 hidden——"hidden in/behind X"
// （藏在 X 里/后）是中文源「藏在阴影里」的正常直译，也正是告警推荐的「遮挡式正面改写」
// 产物，命中它 = 惩罚正确写法（镜 1-5 "the lion's body remains hidden in shadow" 实证误报）。
// 真正危险的是否定式措辞（no X / not visible / invisible）：平台走 cfg=1，负向通道无效、
// 正向 prompt 里的否定句权重为 1，会被全额执行（写 no X 反而引出 X；2026-10-11 实测注释、
// Runway Gen-4 官方指南 "Negative phrasing is not supported" 同口径）。
export const WEAK_NEGATION_RE = /not visible|invisible|no visible/i
