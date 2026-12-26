import { RULE_REGISTRY, ruleIdForCode } from './ruleRegistry.js'

const SECTION_LABELS = [
  'subject_definitions:',
  'summary:',
  'retention_analysis:',
  'detailed_description:',
  'overall_soundscape:',
  'non_diegetic_music:',
]

export function englishWordCount(text = '') {
  return (String(text).match(/[A-Za-z0-9]+(?:['’][A-Za-z0-9-]+)*/g) || []).length
}

function sectionTexts(prompt) {
  const text = String(prompt || '')
  const positions = SECTION_LABELS
    .map((label) => {
      const lineStart = text.indexOf(label)
      const atLineStart = lineStart === 0 || (lineStart > 0 && text[lineStart - 1] === '\n')
      return atLineStart ? { label, at: lineStart } : { label, at: -1 }
    })
    .filter((item) => item.at >= 0)
    .sort((a, b) => a.at - b.at)
  const sections = {}
  for (let i = 0; i < positions.length; i += 1) {
    const { label, at } = positions[i]
    const start = at + label.length
    const end = i + 1 < positions.length ? positions[i + 1].at : text.length
    sections[label.slice(0, -1)] = text.slice(start, end).trim()
  }
  return sections
}

function normalizeFactSentence(sentence) {
  return String(sentence || '')
    .replace(/\[Shot\s+\d+\]/gi, '')
    .replace(/[’]/g, "'")
    .replace(/\s+/g, ' ')
    .replace(/^[^A-Za-z0-9<]+|[^A-Za-z0-9>]+$/g, '')
    .toLowerCase()
}

function repeatedShotFacts(detailedText) {
  const paragraphs = [...String(detailedText || '').matchAll(/\[Shot\s+(\d+)\]\s+(?=(?:A|An|At)\b)([\s\S]*?)(?=\[Shot\s+\d+\]\s+(?=(?:A|An|At)\b)|$)/gi)]
  const seen = new Map()
  const duplicates = []
  for (const match of paragraphs) {
    const shot = Number(match[1])
    const sentences = match[2].split(/(?<=[.!?])\s+/).map((part) => part.trim()).filter(Boolean)
    const local = new Set()
    for (const sentence of sentences) {
      if (englishWordCount(sentence) < 10) continue
      // 台词、带时间的动作拍点不是“公共静态事实”；重复台词可能是剧情回响，不能由长度去重器硬判。
      // 时间窗前缀（如 "3.5-4s: hold the ending state with allowed micro-movement."）是平台逐镜注入的
      // 持有/拍点句（Skill H24 强制每镜末尾维持句），同段两镜同时长时逐字相同，不豁免会被误判重复。
      if (/^\s*\d+(?:\.\d+)?\s*-\s*\d+(?:\.\d+)?\s*s\s*:/i.test(sentence)) continue
      if (/<d>|\[English\]|\[\d|(?:\bAt|\bFrom|\bDuring|\bThrough)\s+\d/i.test(sentence)) continue
      const normalized = normalizeFactSentence(sentence)
      if (!normalized || local.has(normalized)) continue
      local.add(normalized)
      const firstShot = seen.get(normalized)
      if (firstShot && firstShot !== shot) {
        duplicates.push({ firstShot, repeatedShot: shot, sentence: sentence.slice(0, 220) })
      } else if (!firstShot) {
        seen.set(normalized, shot)
      }
    }
  }
  return duplicates
}

function shotWordCounts(detailedText) {
  return [...String(detailedText || '').matchAll(/\[Shot\s+(\d+)\]\s+(?=(?:A|An|At)\b)([\s\S]*?)(?=\[Shot\s+\d+\]\s+(?=(?:A|An|At)\b)|$)/gi)]
    .map((match) => ({ shot: Number(match[1]), words: englishWordCount(match[2]) }))
}

// 词数与重复度仅作内部观测指标（2026-12-24 用户拍板：C 端不对英文词预算硬拦、剪句或告警）。
// 所有 issue 固定 level='info'、ok 恒为 true，供 H3_BUDGET_DEBUG 控制台观测与规则注册表审计挂接。
function budgetIssue(code, message, extra = {}) {
  return { code, ruleId: ruleIdForCode(code), level: 'info', message, ...extra }
}

export function analyzePromptBudget(prompt) {
  const budgets = RULE_REGISTRY.promptBudgets || {}
  const sections = sectionTexts(prompt)
  const words = Object.fromEntries(Object.entries(sections).map(([name, text]) => [name, englishWordCount(text)]))
  const issues = []

  const detailed = budgets.detailedDescription || {}
  const detailedWords = words.detailed_description || 0
  const detailedTarget = Number(detailed.targetMax) || Number(detailed.max) || 0
  const detailedMax = Number(detailed.max) || 0
  if (detailedMax && detailedWords > detailedMax) {
    issues.push(budgetIssue(
      'PROMPT_DETAILED_WORD_BUDGET',
      `detailed_description 为 ${detailedWords} 词，超过平台内部参考上限 ${detailedMax} 词（自定阈值，仅内部观测）`,
      { actual: detailedWords, max: detailedMax },
    ))
  } else if (detailedTarget && detailedWords > detailedTarget) {
    issues.push(budgetIssue(
      'PROMPT_DETAILED_WORD_BUDGET',
      `detailed_description 为 ${detailedWords} 词，超过平台内部参考目标 ${detailedTarget} 词、内部参考上限 ${detailedMax} 词（自定阈值，仅内部观测）`,
      { actual: detailedWords, targetMax: detailedTarget, max: detailedMax },
    ))
  }

  const layerLimits = [
    ['summary', budgets.summary?.max],
    ['retention_analysis', budgets.retentionAnalysis?.max],
    ['overall_soundscape', budgets.overallSoundscape?.max],
    ['non_diegetic_music', budgets.nonDiegeticMusic?.max],
  ]
  for (const [name, max] of layerLimits) {
    if (!max || words[name] == null || words[name] <= max) continue
    issues.push(budgetIssue(
      'PROMPT_LAYER_WORD_BUDGET',
      `${name} 为 ${words[name]} 词，超过平台内部参考值 ${max} 词（自定阈值，仅内部观测）`,
      { layer: name, actual: words[name], max },
    ))
  }

  const duplicates = repeatedShotFacts(sections.detailed_description || '')
  const shotWords = shotWordCounts(sections.detailed_description || '')
  if (duplicates.length) {
    issues.push(budgetIssue(
      'PROMPT_FACT_DUPLICATION',
      `detailed_description 有 ${duplicates.length} 条相同事实跨镜重复；同一条事实应只写一次`,
      { duplicates: duplicates.slice(0, 10) },
    ))
  }

  return {
    ok: true,
    unit: budgets.unit || 'english-words',
    words,
    shotWords,
    limits: {
      detailedDescription: detailed,
      summary: budgets.summary,
      retentionAnalysis: budgets.retentionAnalysis,
      overallSoundscape: budgets.overallSoundscape,
      nonDiegeticMusic: budgets.nonDiegeticMusic,
    },
    duplicates,
    issues,
  }
}
