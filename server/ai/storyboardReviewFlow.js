// 三条生产入口共用的复核调用参数、诊断和证明绑定；不自行调用模型或改写分镜内容（降级黄条动态调 recordAlert，避免静态引入 db 改变初始化时机）。
import { config } from '../config.js'
import { prepareStoryboardSource, reviewProofForShot } from './storyboardSemanticReview.js'
import { parseScriptDocument } from './scriptDocument.js'
import { buildScriptBeats } from './scriptBeats.js'
import { normalizeBeatText } from './scriptBeats.js'

export function temporaryReviewBeats(text) {
  const document = parseScriptDocument(text)
  for (const scene of document.scenes || []) scene.stableKey ||= scene.id
  return buildScriptBeats(document)
}

export function currentBeatsForSource(text, persisted = [], stableKey = '') {
  const temporary = temporaryReviewBeats(text).map((beat) => ({ ...beat, stableKey: beat.stableKey || stableKey }))
  const rows = Array.isArray(persisted) ? persisted : []
  const matches = rows.length === temporary.length && rows.every((row, index) =>
    Number(row.ordinal) === temporary[index].ordinal
    && String(row.kind || '') === temporary[index].kind
    && normalizeBeatText(row.sourceText ?? row.source_text) === normalizeBeatText(temporary[index].sourceText))
  return matches ? rows.map((row, index) => ({ ...temporary[index], ...row,
    id: Number.isSafeInteger(Number(row.id)) ? Number(row.id) : undefined })) : temporary
}

export function storyboardReviewOptions(episodeId, complete) {
  return {
    complete,
    requestOptions: {
      temperature: config.storyboard.semanticReview.temperature,
      maxTokens: config.storyboard.semanticReview.maxOutputTokens,
      timeoutMs: config.timeouts.llm.longScript,
      usageContext: { episodeId },
    },
  }
}

export function semanticReviewNotes(result) {
  const issues = [...(result?.bindingIssues || []), ...(result?.issues || [])]
  // diagnostics（复核输出证据定位不合法/结论与清单不一致等）是复核模型的格式问题，
  // 不是分镜内容问题——用户无可行动作，不拼进用户可见文案（2026-11-22 ep48 实证：
  // 告警通篇 field=shots[0]... 技术文本）。完整 diagnostics 由调用方写进告警 detail。
  return issues.map((issue) => [
    issue.shotNumber ? `镜 ${issue.shotNumber}` : '', issue.field, issue.message,
    issue.sourceEvidence?.quote ? `依据「${issue.sourceEvidence.quote}」` : '',
    issue.candidateEvidence?.quote ? `当前「${issue.candidateEvidence.quote}」` : '',
  ].filter(Boolean).join('：')).join('；') || '复核未确认全部镜头内容，请逐项对照本场原文与资产'
}

export async function prepareSceneReview(scope, assets, options = {}) {
  const sourceBaseline = await prepareStoryboardSource(scope, { ...options, assets })
  if (sourceBaseline.status === 'prepared') return { ...options, sourceBaseline }
  // 剧本拍点本身数据坏了（beats-invalid）必须照旧硬拦；只有 AI 要点提炼失败（facts-failed）才降级：
  // 直接按拍点原文继续审（审稿提示词本就规定原文与已确认事实高于候选事实），并在 4 个生产入口共同免疫。
  if (sourceBaseline.errorKind !== 'facts-failed') {
    throw Object.assign(new Error(`本场事实依据尚未准备完成：${sourceBaseline.error || '请重试本场核对'}`),
      { code: 'STORYBOARD_SOURCE_UNPREPARED' })
  }
  // 构造必须通过 sourceFp 匹配（否则 review() 234 行会重调模型）且 facts 恒为数组的 baseline。
  const beats = (Array.isArray(sourceBaseline.beats) ? sourceBaseline.beats : []).map((beat) => {
    const base = { ...beat, ordinal: Number(beat.ordinal), sourceText: String(beat.sourceText ?? '').trim() }
    if ((beat.reviewStatus ?? beat.review_status) === 'confirmed') {
      const facts = Array.isArray(beat.facts) ? beat.facts : []
      return { ...base, facts, baselineStatus: 'confirmed' }
    }
    if (beat.kind === 'dialogue') return { ...base, facts: [], baselineStatus: 'prepared-empty', emptyReason: '台词原文及说话人由台词解析契约保留' }
    return { ...base, facts: [], baselineStatus: 'prepared-empty', emptyReason: 'AI 要点提炼失败，本轮按拍点原文核对' }
  })
  const fallbackBaseline = { status: 'prepared', sourceFp: sourceBaseline.sourceFp, beats }
  try {
    const { recordAlert } = await import('./alerts.js')
    recordAlert({
      level: 'warn',
      source: 'storyboardSemanticReview',
      episodeId: options?.requestOptions?.usageContext?.episodeId ?? null,
      message: 'AI 要点提炼失败，已按剧本拍点原文继续核对',
      detail: String(sourceBaseline.error || '').slice(0, 500),
    })
  } catch { /* 降级提醒失败不阻断审稿降级 */ }
  return { ...options, sourceBaseline: fallbackBaseline, sourceDegraded: true }
}

export function stampSceneReview(scene, result) {
  const shots = scene?.shots || scene?.segments?.flatMap((segment) => segment.shots || []) || []
  for (const shot of shots) {
    const proof = reviewProofForShot(shot, result)
    if (proof) shot.semanticReview = proof
  }
  scene.semanticReview = { verdict: result.verdict, issues: result.issues || [], diagnostics: result.diagnostics || [] }
  return scene
}

export function semanticReviewIssue(result, stage) {
  return Object.assign(new Error(`${stage === 'plan' ? '拍摄计划' : '分镜内容'}仍需核对：${semanticReviewNotes(result)}`), {
    code: result?.verdict === 'clear-conflict' ? 'STORYBOARD_SEMANTIC_CONFLICT' : 'STORYBOARD_SEMANTIC_UNCERTAIN',
    semanticReview: { stage, verdict: result?.verdict || 'uncertain', issues: result?.issues || [], diagnostics: result?.diagnostics || [] },
  })
}
