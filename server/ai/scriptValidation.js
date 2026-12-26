// 剧本结构校验与修复对账（结构错误 = 阻断；写作建议 = 警告）
// 校验器只消费 scriptDocument.js 的模型，不再直接扫自由文本，避免多处口径漂移。
import { contentSequenceOf, SCRIPT_SOURCE_GENERATED } from './scriptDocument.js'
import { DIALOGUE_LINE_RE } from './scriptFormat.js'

const ABSTRACT_ACTION_RE = /(心理|内心|心想|心里|觉得|感到|意识到|决定|认为|想起|回忆|犹豫|紧张|害怕|开心|难过|愤怒)/

function issue({ severity, code, message, sceneNumber = null, lineIndex = null, charStart = null, charEnd = null, suggestion = '' }) {
  return { severity, code, message, sceneNumber, lineIndex, charStart, charEnd, suggestion }
}

export function validateScriptDocument(document, options = {}) {
  const errors = []
  const warnings = []
  const scenes = document?.scenes || []
  const raw = String(document?.rawText || '')

  if (!raw.trim()) {
    errors.push(issue({
      severity: 'error', code: 'SCRIPT_EMPTY', lineIndex: 0, charStart: 0, charEnd: 0,
      message: '剧本内容为空', suggestion: '请先编写或导入剧本',
    }))
    return { errors, warnings }
  }

  if (!scenes.length) {
    errors.push(issue({
      severity: 'error', code: 'SCRIPT_NO_SCENE_HEADING', lineIndex: 0, charStart: 0, charEnd: raw.length,
      message: '未识别到有效场标题，无法拆分分场大纲',
      suggestion: '按「场次1：标题」或「1. 外景 地点 日 / EXT. LOCATION - DAY」标记每场开头',
    }))
    const suspicious = (document?.preamble || []).filter((p) => p.type === 'preamble')
    suspicious.forEach((p) => errors.push(issue({
      severity: 'error', code: 'SCRIPT_UNKNOWN_PREAMBLE', lineIndex: p.lineIndex,
      charStart: p.span?.start ?? null, charEnd: p.span?.end ?? null,
      message: `第 ${p.lineIndex + 1} 行位于场标题之前，且不是作品信息：${p.text.slice(0, 40)}`,
      suggestion: '把该行移入有效场次，或在场标题前明确标注作品信息',
    })))
    return { errors, warnings }
  }

  const numbers = new Set()
  for (const scene of scenes) {
    if (numbers.has(scene.number)) {
      errors.push(issue({
        severity: 'error', code: 'SCRIPT_SCENE_NUMBER_DUPLICATED', sceneNumber: scene.number,
        lineIndex: scene.lineStart, charStart: scene.sourceStart, charEnd: scene.sourceEnd,
        message: `场次号 ${scene.number} 重复`, suggestion: '重新排序或合并场次，保证场号连续唯一',
      }))
    }
    numbers.add(scene.number)

    if (scene.number !== scenes.indexOf(scene) + 1) {
      errors.push(issue({
        severity: 'error', code: 'SCRIPT_SCENE_NUMBER_NOT_CONTINUOUS', sceneNumber: scene.number,
        lineIndex: scene.lineStart, charStart: scene.sourceStart, charEnd: scene.sourceEnd,
        message: `场次号 ${scene.number} 不连续`, suggestion: '按出现顺序重新编号',
      }))
    }

    const contentBlocks = (scene.blocks || []).filter((b) => !['production-info', 'preamble', 'beat'].includes(b.type))
    const hasNarrative = contentBlocks.some((b) => (b.type === 'action' && !/^\s*(?:场景|人物|角色|道具|天气|时长|预估时长|时刻)\s*[：:]/.test(b.text)) || b.type === 'dialogue')
    if (!hasNarrative) {
      errors.push(issue({
        severity: 'error', code: 'SCRIPT_SCENE_BODY_EMPTY', sceneNumber: scene.number,
        lineIndex: scene.lineStart, charStart: scene.sourceStart, charEnd: scene.sourceEnd,
        message: `场次 ${scene.number}（${scene.title || '无标题'}）没有动作或台词`,
        suggestion: '补充可见、可拍的动作或明确台词，删除空场',
      }))
    }

    const missingMeta = []
    if (!scene.setType) missingMeta.push('内景/外景')
    if (!scene.location) missingMeta.push('地点')
    if (!scene.time) missingMeta.push('时间')
    if (missingMeta.length) {
      // 红果场标允许「（待补充）」占位（用户尚未填的场景信息）：降为 WARN 不阻断保存/确认，
      // 由分场面板引导补全。平台/行业场标缺 metadata 仍是 error（保持现行为）。
      const isRedfruit = scene.headingKind === 'redfruit'
      const target = isRedfruit ? warnings : errors
      target.push(issue({
        severity: isRedfruit ? 'warning' : 'error', code: 'SCRIPT_SCENE_METADATA_INCOMPLETE', sceneNumber: scene.number,
        lineIndex: scene.lineStart, charStart: scene.sourceStart, charEnd: scene.sourceEnd,
        message: `场次 ${scene.number} 缺少${missingMeta.join('、')}${isRedfruit ? '（红果占位待补）' : ''}`,
        suggestion: '补写「场景：内景/外景·地点·时间」，或把场标四要素写完整',
      }))
    }

    for (const block of contentBlocks) {
      if (block.type === 'unknown') {
        errors.push(issue({
          severity: 'error', code: 'SCRIPT_UNKNOWN_STRUCTURE_MARKER', sceneNumber: scene.number,
          lineIndex: block.lineIndex, charStart: block.span?.start ?? null, charEnd: block.span?.end ?? null,
          message: `第 ${block.lineIndex + 1} 行是未识别的结构标记：${block.text.slice(0, 40)}`,
          suggestion: '删除该标记，或改写为有效场标题/动作/台词',
        }))
      }
      if (block.type === 'dialogue' && (!block.speaker || /待补/i.test(block.speaker))) {
        errors.push(issue({
          severity: 'error', code: 'SCRIPT_DIALOGUE_SPEAKER_MISSING', sceneNumber: scene.number,
          lineIndex: block.lineIndex, charStart: block.span?.start ?? null, charEnd: block.span?.end ?? null,
          message: `第 ${block.lineIndex + 1} 行台词缺少明确说话人`,
          suggestion: '写成「角色（语气）：台词」，或修正 [说话人待补]',
        }))
      }
      if (block.type === 'action' && ABSTRACT_ACTION_RE.test(block.text) && !DIALOGUE_LINE_RE.test(block.text)) {
        warnings.push(issue({
          severity: 'warning', code: 'SCRIPT_ABSTRACT_ACTION', sceneNumber: scene.number,
          lineIndex: block.lineIndex, charStart: block.span?.start ?? null, charEnd: block.span?.end ?? null,
          message: `第 ${block.lineIndex + 1} 行偏心理/结论描述，画面指令不足`,
          suggestion: '改为角色可表演的动作、表情或可见事件',
        }))
      }
    }

    const dialogueCount = contentBlocks.filter((b) => b.type === 'dialogue').length
    const parentheticalCount = contentBlocks.filter((b) => b.type === 'dialogue' && b.tone).length
    if (dialogueCount && parentheticalCount / dialogueCount > 0.4) {
      warnings.push(issue({
        severity: 'warning', code: 'SCRIPT_PARENTHESES_OVERUSE', sceneNumber: scene.number,
        lineIndex: scene.lineStart, charStart: scene.sourceStart, charEnd: scene.sourceEnd,
        message: '括号表演提示使用过多，可能降低剧本可读性',
        suggestion: '仅保留台词本身无法表达的语气或对象',
      }))
    }

    const transitions = contentBlocks.filter((b) => b.type === 'transition').length
    if (transitions > 1) {
      warnings.push(issue({
        severity: 'warning', code: 'SCRIPT_TRANSITION_EXCESS', sceneNumber: scene.number,
        lineIndex: scene.lineStart, charStart: scene.sourceStart, charEnd: scene.sourceEnd,
        message: '同一场内转场标记过多',
        suggestion: '只有确有风格目的时保留转场，场景自然衔接即可',
      }))
    }
  }

  if (document?.source === SCRIPT_SOURCE_GENERATED && options.expectedSceneMin && options.expectedSceneMax) {
    const n = scenes.length
    if (n < options.expectedSceneMin || n > options.expectedSceneMax) {
      warnings.push(issue({
        severity: 'warning', code: 'SCRIPT_SCENE_COUNT_OUT_OF_RANGE',
        message: `生成了 ${n} 场，超出本集 ${options.expectedSceneMin}-${options.expectedSceneMax} 场预算`,
        suggestion: '按节拍到场次映射调整结构；不阻断后续人工确认',
      }))
    }
  }

  return { errors, warnings }
}

export function hasBlockingErrors(document, options = {}) {
  return validateScriptDocument(document, options).errors.length > 0
}

// 差异/丢失对账：动作与台词序列均参与，不再只校验台词与总长度。
export function compareScriptContent(beforeText, afterText, options = {}) {
  const metaLabels = options.metaLabels || []
  const before = contentSequenceOf(beforeText, metaLabels)
  const after = contentSequenceOf(afterText, metaLabels)
  const n = before.length
  const m = after.length
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = before[i] === after[j]
        ? dp[i + 1][j + 1] + 1
        : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const lost = []
  const added = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (before[i] === after[j]) {
      i++; j++; continue
    }
    if (dp[i + 1][j] >= dp[i][j + 1]) lost.push(before[i++])
    else added.push(after[j++])
  }
  while (i < n) lost.push(before[i++])
  while (j < m) added.push(after[j++])
  return {
    beforeCount: n,
    afterCount: m,
    lost,
    added,
    changed: lost.length > 0 || added.length > 0,
    equal: !lost.length && !added.length,
  }
}

// 行级 LCS 差异：给修复确认 UI 用。beforeLine/afterLine 为 1 起始行号。
export function buildLineDiff(beforeText, afterText, limit = 500) {
  const a = String(beforeText || '').replace(/\r\n/g, '\n').split('\n')
  const b = String(afterText || '').replace(/\r\n/g, '\n').split('\n')
  const n = a.length
  const m = b.length
  if (n * m > 4_000_000) {
    return { truncated: true, lines: [{ type: 'message', text: '文本过大，已改为保存前后版本供人工对照' }] }
  }
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j]
        ? dp[i + 1][j + 1] + 1
        : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const lines = []
  let i = 0
  let j = 0
  while (i < n && j < m && lines.length < limit) {
    if (a[i] === b[j]) {
      lines.push({ type: 'same', beforeLine: i + 1, afterLine: j + 1, text: a[i] })
      i++; j++; continue
    }
    if (dp[i + 1][j] >= dp[i][j + 1]) {
      lines.push({ type: 'removed', beforeLine: i + 1, afterLine: null, text: a[i] })
      i++
    } else {
      lines.push({ type: 'added', afterLine: j + 1, beforeLine: null, text: b[j] })
      j++
    }
  }
  while (i < n && lines.length < limit) lines.push({ type: 'removed', beforeLine: ++i, afterLine: null, text: a[i - 1] })
  while (j < m && lines.length < limit) lines.push({ type: 'added', afterLine: ++j, beforeLine: null, text: b[j - 1] })
  return { truncated: lines.length >= limit, lines }
}

export function lossReportFromComparison(comparison) {
  const report = {
    beforeCount: comparison?.beforeCount || 0,
    afterCount: comparison?.afterCount || 0,
    lostCount: comparison?.lost?.length || 0,
    addedCount: comparison?.added?.length || 0,
    lost: (comparison?.lost || []).slice(0, 20),
    added: (comparison?.added || []).slice(0, 20),
  }
  report.summary = report.lostCount || report.addedCount
    ? `内容序列变化：丢失 ${report.lostCount} 条，新增 ${report.addedCount} 条`
    : '动作与台词序列逐字保留'
  return report
}
