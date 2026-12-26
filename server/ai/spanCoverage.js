// 剧本信息点覆盖核对（Fix3 · 2026-11-10 门禁前移 · 治「漏了没人知道」）
// ---------------------------------------------------------------------------
// 结构性缺口：计划阶段只校验「每镜 scriptSpan 非空且逐字承接」，从不核对「本场原文
// 的每一段是否都被某镜的 scriptSpan 承接」——LLM 漏规划一段剧情，后续逐镜生成只生产
// 计划内镜头、不会把它补回来；保存时的 validateStoryboardCoverage 只硬保护台词
// （零擅删），动作/事件信息点没有任何判据，漏了要么很晚才发现要么根本发现不了。
//
// 本模块纯函数（无 DB / 无 LLM / 无 config）：把本场所有镜的 scriptSpan 在归一化原文
// 上做区间覆盖标记，找出没被任何 span 覆盖的原文片段。两层容差（宁可漏报不误报——
// 误报会触发昂贵的整场重规划，还会制造告警噪音）：
//   1. 归一化剥除标点/空白——「他说：走。」vs「他说走」不算缺失；
//   2. 未覆盖片段归一化长度 < GAP_MIN_CHARS 不报——连接词/语气词级别的碎片漏掉不伤剧情。
//
// 判据口径：与 storyboardContractValidator 的 SCRIPT_SPAN_NOT_IN_SCRIPT 同源——span
// 归一化后必须在归一化原文中存在（indexOf 定位）；找不到的 span 交给既有门禁拦，
// 这里跳过不重复报、不误报。

// 归一化剥除集：中英文标点 + 空白（含全角空格）。与 validator 的
// normalizedScript 口径同型（那边是 replace(/\s+/g,'')，这里多剥标点做容差）。
const STRIP_RE = /[\s，。！？…、；：""''「」『』（）《》〈〉【】〔〕·—～\-+,!?;:'"()[\]{}.]/g

function normalizeText(t) {
  return String(t || '').replace(STRIP_RE, '')
}

// 碎片容差阈值：未覆盖片段归一化后短于该字符数不报。一句台词/一个动作拍点通常
// ≥6 个实义字符；取 6 让「他说」「然后」这类连接词不触发。
const GAP_MIN_CHARS = 6

/**
 * 计算一场戏的原文覆盖缺口。
 * @param {{blockText: string, spans: string[]}} input 本场原文 + 各镜 scriptSpan（乱序/重复均可）
 * @param {string[]} [input.requiredSpans] 有结构化拍点时只核对其覆盖范围；定位失败回到全场核对。
 * @returns {{gaps: Array<{snippet: string, start: number, length: number}>, coverage: number, matchedSpans: number}}
 *          gaps 按原文出现顺序，snippet 为缺口文本（截 40 字）；coverage = 已覆盖/归一化总长
 */
export function computeSpanCoverageGaps({ blockText, spans = [], requiredSpans = [] } = {}) {
  const normBlock = normalizeText(blockText)
  if (!normBlock) return { gaps: [], coverage: 1, matchedSpans: 0 }
  const covered = new Array(normBlock.length).fill(false)
  let required = null
  if (requiredSpans.length) {
    required = new Array(normBlock.length).fill(false)
    let cursor = 0
    for (const span of requiredSpans) {
      const normSpan = normalizeText(span)
      if (!normSpan) continue
      const idx = normBlock.indexOf(normSpan, cursor)
      if (idx < 0) { required = null; break }
      cursor = idx + normSpan.length
      required.fill(true, idx, cursor)
    }
  }
  let matchedSpans = 0
  for (const span of spans) {
    const normSpan = normalizeText(span)
    if (!normSpan) continue
    const idx = normBlock.indexOf(normSpan)
    if (idx < 0) continue // 不在原文中：SCRIPT_SPAN_NOT_IN_SCRIPT 既有门禁的职责
    matchedSpans++
    for (let i = idx; i < idx + normSpan.length && i < normBlock.length; i++) covered[i] = true
  }
  const gaps = []
  const uncovered = (idx) => !covered[idx] && (!required || required[idx])
  let i = 0
  while (i < normBlock.length) {
    if (uncovered(i)) {
      let j = i
      while (j < normBlock.length && uncovered(j)) j++
      if (j - i >= GAP_MIN_CHARS) {
        gaps.push({ snippet: normBlock.slice(i, Math.min(j, i + 40)), start: i, length: j - i })
      }
      i = j
    } else {
      i++
    }
  }
  let coveredCount = 0, coverageBase = 0
  for (let i = 0; i < covered.length; i++) {
    if (required && !required[i]) continue
    coverageBase++
    if (covered[i]) coveredCount++
  }
  return { gaps, coverage: coverageBase ? coveredCount / coverageBase : 1, matchedSpans }
}
