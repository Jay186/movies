// 场级断点续传检查点（Fix2 · 2026-11-10 治「一炸全损」）
// ---------------------------------------------------------------------------
// 背景：整集提取 = 几十次 LLM 串联调用全程攒内存、最后一次性落库——任何一环炸掉
// （进程死/请求 500）整集作废重跑。生产实证：ep47 六次提取一次硬失败（JSON 控制字符），
// 一次失败=丢掉前面所有场的成果。
//
// 机制：generateSequentialStoryboard 每场完成即把整场 JSON 存检查点（带运行指纹）；
// 下次提取若指纹一致（剧本/分场/资产/画风都没变）且上次未完整落库 → 跳过已完成场，
// 从断点续跑。段衔接依赖 prevFinalFrame，续传场景从检查点里的末镜重建（finalFrame
// 已随场落检查点），链路自洽。
//
// 生命周期（语义边界，防"复读旧内容"）：
//   · 成功落库 / 整集校验被拒（422）→ 路由侧调 clearSceneCheckpoints——用户重新提取
//     = 想要新内容，完成过的版本不会被复用；只有「未完成的上次运行」会被续传；
//   · 指纹变化（剧本/分场/资产/画风任一变动）→ loadSceneCheckpoints 自动作废并清除；
//   · 检查点超 48h（放弃的运行）→ 读取时顺手清除。
//
// 所有操作失败只 warn 不抛——检查点是提速保险，任何故障都不允许阻断主生成流程。
import crypto from 'node:crypto'
import { query, execute } from '../db.js'

// 导演计划或场级核对规则变更时，不复用早于该契约的检查点。
// v12（2026-12-26）：计划层时间计划治本——模型不再必填 timingPlan，缺失时由平台按动作/台词/反应
// 确定性生成；模型给了则做确定性归一（负数等待秒数等无意义数值就地修正）。旧检查点里的镜是
// 「模型手写事件表」的产物，与新逻辑不同源，必须作废一次。
export const STORYBOARD_CHECKPOINT_CONTRACT_VERSION = 'creative-contract-v12-auto-timing-plan'

const CHECKPOINT_METADATA_KEYS = new Set(['created_at', 'updated_at', 'createdAt', 'updatedAt', 'syncedAt', 'shotBindings'])

function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort()
      .filter((key) => !CHECKPOINT_METADATA_KEYS.has(key) && value[key] !== undefined && typeof value[key] !== 'function')
      .map((key) => [key, canonicalValue(value[key])]))
  }
  return value
}

function valueOf(row, ...keys) {
  for (const key of keys) if (row?.[key] !== undefined && row[key] !== null && row[key] !== '') return row[key]
  return ''
}

function listOf(value) {
  if (Array.isArray(value)) return value
  if (typeof value === 'string' && value.trim()) {
    try { const parsed = JSON.parse(value); if (Array.isArray(parsed)) return parsed } catch { }
    // 非法输入也进指纹：不能把它与确实为空的有效输入混为一谈。
    return value
  }
  return []
}

function assetInput(row, kind) {
  if (typeof row === 'string') return { name: row }
  const common = {
    id: valueOf(row, 'id'),
    name: valueOf(row, kind === 'scenes' ? 'title' : 'name', 'name'),
    nameEn: valueOf(row, kind === 'scenes' ? 'title_en' : 'name_en', 'nameEn', 'titleEn'),
    description: valueOf(row, 'description', 'summary'),
    descriptionEn: valueOf(row, kind === 'scenes' ? 'summary_en' : 'description_en', 'descriptionEn', 'summaryEn'),
    image: valueOf(row, 'image_url', 'imageUrl'),
  }
  if (kind === 'characters') return {
    ...common,
    appearance: valueOf(row, 'appearance'),
    descriptionEnSourceFp: valueOf(row, 'description_en_source_fp', 'descriptionEnSourceFp'),
    performanceProfile: valueOf(row, 'performance_profile', 'performanceProfile'),
  }
  if (kind === 'scenes') return {
    ...common,
    props: listOf(valueOf(row, 'props', 'propNames', 'prop_names')),
    spatialContext: valueOf(row, 'spatial_context', 'spatialContext'),
    lighting: valueOf(row, 'lightingEn', 'lighting_en'),
    spaceType: valueOf(row, 'space_type', 'spaceType'),
    spaceEvidence: valueOf(row, 'space_evidence', 'spaceEvidence'),
    airMedium: valueOf(row, 'air_medium', 'airMedium'),
    airMediumEn: valueOf(row, 'air_medium_en', 'airMediumEn'),
    timeOfDay: valueOf(row, 'time_of_day', 'timeOfDay'),
    timeOfDayEn: valueOf(row, 'time_of_day_en', 'timeOfDayEn'),
  }
  return {
    ...common,
    owner: valueOf(row, 'owner'),
    states: (Array.isArray(row?.states) ? row.states : []).map((state) => ({
      key: valueOf(state, 'state_key', 'stateKey'),
      label: valueOf(state, 'label_zh', 'labelZh'),
      isDefault: Number(valueOf(state, 'is_default', 'isDefault')) === 1,
      description: valueOf(state, 'description'),
      descriptionEn: valueOf(state, 'description_en', 'descriptionEn'),
      image: valueOf(state, 'image_url', 'imageUrl'),
    })),
  }
}

function sceneInput(scene) {
  return {
    id: scene?.id ?? null,
    stableKey: valueOf(scene, 'stableKey', 'stable_key'),
    sceneNumber: valueOf(scene, 'sceneNumber', 'scene_number'),
    title: valueOf(scene, 'title'),
    summary: valueOf(scene, 'summary'),
    purpose: valueOf(scene, 'purpose'),
    setType: valueOf(scene, 'setType', 'set_type'),
    location: valueOf(scene, 'location'),
    time: valueOf(scene, 'time'),
    weather: valueOf(scene, 'weather'),
    cast: listOf(valueOf(scene, 'cast', 'cast_json')),
    props: listOf(valueOf(scene, 'props', 'props_json')),
    locationRefs: listOf(valueOf(scene, 'locationRefs', 'location_refs_json')),
    sourceText: valueOf(scene, 'sourceText', 'source_text', 'text'),
    sourceStart: valueOf(scene, 'sourceStart', 'source_start'),
    sourceEnd: valueOf(scene, 'sourceEnd', 'source_end'),
    beat: valueOf(scene, 'beat'),
  }
}

function beatInput(beat) {
  return {
    id: beat?.id ?? null,
    stableKey: valueOf(beat, 'stableKey', 'stable_key'),
    ordinal: valueOf(beat, 'ordinal'),
    kind: valueOf(beat, 'kind'),
    sourceText: valueOf(beat, 'sourceText', 'source_text'),
    actors: listOf(valueOf(beat, 'actors', 'actors_json')),
    facts: listOf(valueOf(beat, 'facts', 'requirements', 'requirements_json')),
    reviewStatus: valueOf(beat, 'reviewStatus', 'review_status'),
  }
}

/**
 * 按实际生成输入求指纹，保留场/拍点/资产的有效顺序；只在本地求摘要，不增加 LLM 上下文。
 * rules 传本次已加载的规则原文（包括无 manifest 的覆盖目录）；generationSettings 只传创作
 * 使用的模型标识、时长/校验配置等，不传凭据、超时、并发和进度回调。
 */
export function computeRunFingerprint({ script, style, assets, scriptScenes, scriptBeats, rules, generationSettings, contractVersion = STORYBOARD_CHECKPOINT_CONTRACT_VERSION } = {}) {
  const beats = Array.isArray(scriptBeats)
    ? scriptBeats.map(beatInput)
    : Object.fromEntries(Object.entries(scriptBeats || {}).map(([key, rows]) => [key, (Array.isArray(rows) ? rows : []).map(beatInput)]))
  const source = {
    contractVersion,
    script: String(script || ''),
    style: String(style || ''),
    assets: {
      ...Object.fromEntries(['characters', 'props', 'scenes'].map((kind) => [kind, (Array.isArray(assets?.[kind]) ? assets[kind] : []).map((row) => assetInput(row, kind))])),
      styleLabelEn: String(assets?.styleLabelEn || ''),
    },
    scriptScenes: (Array.isArray(scriptScenes) ? scriptScenes : []).map(sceneInput),
    scriptBeats: beats,
    rules: rules || {},
    generationSettings: generationSettings || {},
  }
  return crypto.createHash('sha256').update(JSON.stringify(canonicalValue(source))).digest('hex')
}

export function saveSceneCheckpoint(episodeId, sceneIndex, sceneTitle, scene, fingerprint) {
  if (!episodeId) return
  try {
    execute('DELETE FROM storyboard_scene_checkpoints WHERE episode_id = ? AND scene_index = ?', [episodeId, sceneIndex])
    execute(
      'INSERT INTO storyboard_scene_checkpoints (episode_id, scene_index, scene_title, scene_json, script_fingerprint) VALUES (?, ?, ?, ?, ?)',
      [episodeId, sceneIndex, String(sceneTitle || '').slice(0, 200), JSON.stringify(scene), String(fingerprint || '')]
    )
  } catch (e) {
    console.warn(`[checkpoint] 保存第 ${sceneIndex} 场检查点失败（不影响主流程）:`, e.message)
  }
}

/**
 * 读取检查点。指纹失配 → 清除全部并返回空（旧成果与新输入不同源，不可续传）。
 * @returns {Array<{sceneIndex: number, sceneTitle: string, scene: object}>}
 */
export function loadSceneCheckpoints(episodeId, fingerprint) {
  if (!episodeId) return []
  try {
    execute(
      "DELETE FROM storyboard_scene_checkpoints WHERE episode_id = ? AND created_at < datetime('now', '-2 days')",
      [episodeId]
    )
    const rows = query(
      'SELECT scene_index, scene_title, scene_json, script_fingerprint FROM storyboard_scene_checkpoints WHERE episode_id = ? ORDER BY scene_index',
      [episodeId]
    )
    if (!rows.length) return []
    if (!String(fingerprint || '') || rows.some((row) => String(row.script_fingerprint || '') !== String(fingerprint))) {
      execute('DELETE FROM storyboard_scene_checkpoints WHERE episode_id = ?', [episodeId])
      console.log('[checkpoint] 运行指纹已变化，旧检查点全部作废（全新生成）')
      return []
    }
    const out = []
    for (const r of rows) {
      // 后场的开场依赖前场末镜：只续传完整有效前缀，不能重做缺口后继续复用旧后场。
      const expectedIndex = out.length + 1
      const sceneIndex = Number(r.scene_index)
      try {
        const scene = JSON.parse(r.scene_json)
        if (sceneIndex === expectedIndex && scene && Array.isArray(scene.shots) && scene.shots.length) {
          out.push({ sceneIndex, sceneTitle: String(r.scene_title || ''), scene })
          continue
        }
      } catch { /* 无效场和其后场不能复用旧衔接 */ }
      execute('DELETE FROM storyboard_scene_checkpoints WHERE episode_id = ? AND scene_index >= ?', [episodeId, expectedIndex])
      console.warn(`[checkpoint] 第 ${expectedIndex} 场检查点缺失或损坏，保留此前有效断点、重新生成后续场`)
      break
    }
    return out
  } catch (e) {
    console.warn('[checkpoint] 读取检查点失败（按全新运行处理）:', e.message)
    return []
  }
}

export function clearSceneCheckpoints(episodeId) {
  if (!episodeId) return
  try {
    execute('DELETE FROM storyboard_scene_checkpoints WHERE episode_id = ?', [episodeId])
  } catch (e) {
    console.warn('[checkpoint] 清除检查点失败:', e.message)
  }
}
