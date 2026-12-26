// 三条生产入口共用的复核调用参数、诊断和证明绑定；不自行调用模型或写库。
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

export async function prepareSceneReview(scope, assets, options) {
  const sourceBaseline = await prepareStoryboardSource(scope, { ...options, assets })
  if (sourceBaseline.status !== 'prepared') {
    throw Object.assign(new Error(`本场事实依据尚未准备完成：${sourceBaseline.error || '请重试本场核对'}`),
      { code: 'STORYBOARD_SOURCE_UNPREPARED' })
  }
  return { ...options, sourceBaseline }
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
