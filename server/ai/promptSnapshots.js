import crypto from 'node:crypto'
import { normalizeReferenceSet as normalizeReferenceSetWithHashes } from './referenceSet.js'
import { query, queryOne, execute } from '../db.js'

export const PROMPT_SNAPSHOT_VERSION = 1

function stable(value) {
  if (Array.isArray(value)) return value.map(stable)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]))
  }
  return value
}

export function normalizeReferenceSet(refs = [], audioRefs = [], continuity = {}, extra = {}) {
  return {
    images: (Array.isArray(refs) ? refs : []).map((ref, index) => ({
      slot: index + 1,
      kind: String(ref?.kind || ''),
      label: String(ref?.label || ''),
      labelEn: String(ref?.labelEn || ''),
      // L3①：与 referenceSet.js normalizeMedia 同口径，描述文字进指纹（改文必重拼）
      descEn: String(ref?.descEn || ''),
      lightingEn: String(ref?.lightingEn || ''),
      stateEn: String(ref?.stateEn || ''),
      // 场景结构化字段（2026-10-24）：已进出片提示词，必须进指纹——否则设定页改介质/时段
      // 后快照仍命中旧值，「改了不生效」。与 lightingEn 同纪律（一次性失配，与本次
      // templateVersion 变更合并成同一次重拼，不额外增加成本）。
      airMediumEn: String(ref?.airMediumEn || ''),
      timeOfDayEn: String(ref?.timeOfDayEn || ''),
      image: String(ref?.image || ''),
      version: String(ref?.version || ref?.imageVersion || ''),
    })),
    audio: (Array.isArray(audioRefs) ? audioRefs : []).map((audio, index) => ({
      slot: index + 1,
      subjectNum: Number(audio?.subjectNum) || null,
      label: String(audio?.label || ''),
      audio: String(audio?.audio || ''),
      version: String(audio?.version || audio?.audioVersion || ''),
    })),
    continuity: {
      previousShotId: continuity?.previousShotId ?? null,
      tailFrame: String(continuity?.tailFrame || ''),
      tailFrameVersion: String(continuity?.tailFrameVersion || ''),
      continuationVideo: String(continuity?.continuationVideo || ''),
      continuationVideoVersion: String(continuity?.continuationVideoVersion || ''),
    },
    ...extra,
  }
}

export function fingerprintPromptSnapshotInput(input = {}) {
  const { inputFingerprint: _ignored, ...source } = input || {}
  const canonical = stable({ schemaVersion: PROMPT_SNAPSHOT_VERSION, ...source })
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
}

// styleFingerprint（2026-10-09 C 方案）：画风声明指纹，由调用方（compileShotCard）计算后传入。
// 为什么必须有：画风挂在 projects/episodes 上、不在 shots 行里，semanticFingerprint（只算
// shot 列）与 templateVersion（只算 buildShotVideoPromptV4 源码）都不覆盖它——改画风预设
// 或改画风解析代码后指纹不变，findPromptSnapshot 仍命中旧快照，「改了没生效」。
// 注意：字段一经加入，全部存量快照的 input_fingerprint 即刻失配（旧值算的是无此字段的
// 输入集）——这是**一次性有意失效**：下次出片时逐镜重拼一次，此后画风变更都会正确触发。
export function buildPromptSnapshotInput({ shot, semantic, referenceSet, prompt, providerId, workflowId, templateVersion, generationParams, retryFeedback, styleFingerprint }) {
  const semanticFingerprint = String(semantic?.sourceFingerprint || '')
  const input = {
    shotId: shot?.id ?? null,
    shotVersion: Number(shot?.version) || 1,
    semanticVersion: Number(semantic?.schemaVersion) || 0,
    semanticFingerprint,
    referenceSet: referenceSet?.images && referenceSet?.audios
      ? referenceSet
      : normalizeReferenceSetWithHashes({ images: referenceSet?.images || referenceSet, audios: referenceSet?.audio || [], videos: [], anchor: referenceSet?.continuity || {} }),
    providerId: String(providerId || ''),
    workflowId: String(workflowId || ''),
    templateVersion: String(templateVersion || ''),
    generationParams: generationParams || {},
    retryFeedback: String(retryFeedback || ''),
    styleFingerprint: String(styleFingerprint || ''),
  }
  return { ...input, inputFingerprint: fingerprintPromptSnapshotInput(input) }
}

export function findPromptSnapshot(shotId, inputFingerprint) {
  return queryOne(
    `SELECT * FROM shot_prompt_snapshots
     WHERE shot_id = ? AND input_fingerprint = ? AND compile_status = 'ready'
     ORDER BY id DESC LIMIT 1`,
    [shotId, inputFingerprint],
  )
}

export function savePromptSnapshot({ episodeId, shotId, shotVersion, input, prompt }) {
  const result = execute(
    `INSERT INTO shot_prompt_snapshots
      (episode_id, shot_id, shot_version, semantic_fingerprint, reference_set_json,
       provider_id, workflow_id, template_version, generation_params_json,
       retry_feedback_hash, retry_feedback_text, input_fingerprint, compiled_prompt,
       compile_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready')`,
    [
      episodeId ?? null,
      shotId,
      shotVersion || 1,
      input.semanticFingerprint || '',
      JSON.stringify(input.referenceSet || {}),
      input.providerId || '',
      input.workflowId || '',
      input.templateVersion || '',
      JSON.stringify(input.generationParams || {}),
      crypto.createHash('sha256').update(String(input.retryFeedback || '')).digest('hex'),
      String(input.retryFeedback || ''),
      input.inputFingerprint,
      String(prompt || ''),
    ],
  )
  return queryOne('SELECT * FROM shot_prompt_snapshots WHERE id = ?', [result.lastInsertRowid])
}
