// 剧本拍点覆盖核对（批次1 shadow · 剧本合同化第一层机检）
// ---------------------------------------------------------------------------
// 纯函数（无 DB / 无 LLM / 无 config）：把各镜 script_span 与拍点原文做归一化包含比对，
// 输出未被任何镜承接的 action/freeze 拍点与镜→拍回映射。
// 台词拍不在此查——既有台词零擅删硬门（validateStoryboardCoverage.SCRIPT_DIALOGUE_DROPPED）
// 已是 error 级，重复判据只会放大误报面。
// 容差口径与 spanCoverage.js 一致（归一化剥标点空白；宁可漏报不误报）：
//   · 归一化后互相包含（span ⊇ 拍 或 拍 ⊇ span——拆镜把一拍拆两镜时 span 可能短于拍原文），
//     较短一方实义长度 ≥ BEAT_MAP_MIN_CHARS 才计命中；
//   · 已知局限：跨场同文短语可能互相命中（藏住真漏报）——shadow 报告带 stableKey 供人工
//     核对，批次2 转正时按显式绑定（scriptBeatIds）替代纯文本回映射。
import { normalizeBeatText } from './scriptBeats.js'
import { parseSemanticArray, resolveCharacterVisibility } from './shotSemantics.js'

const BEAT_MAP_MIN_CHARS = 4

// 单镜 span 命中的拍点列表（span 可承接多拍：长 span 覆盖多行原文）。
export function mapShotToBeats(shotSpan, beats) {
  const span = normalizeBeatText(shotSpan)
  if (!span) return []
  const hits = []
  for (const beat of Array.isArray(beats) ? beats : []) {
    const norm = normalizeBeatText(beat.sourceText)
    if (!norm) continue
    const [shorter, longer] = span.length <= norm.length ? [span, norm] : [norm, span]
    if (shorter.length >= BEAT_MAP_MIN_CHARS && longer.includes(shorter)) hits.push(beat)
  }
  return hits
}

// beats: [{ beatKey, ordinal, kind, sourceText, stableKey }]
// shots: [{ shotNumber|shot_number, scriptSpan|script_span, sceneLabel|scene_label? }]
//        （已按时间轴排序；字段双命名兼容 DB 行直传）
// 返回 { total, mappedCount, unmapped, shotBeats }；unmapped 仅含 action/freeze。
export function computeBeatCoverage({ beats, shots }) {
  const actionBeats = (Array.isArray(beats) ? beats : [])
    .filter((b) => b && (b.kind === 'action' || b.kind === 'freeze'))
  const mapped = new Map()
  const shotBeats = new Map()
  for (const shot of Array.isArray(shots) ? shots : []) {
    const num = String(shot?.shotNumber ?? shot?.shot_number ?? '')
    const hits = mapShotToBeats(shot?.scriptSpan ?? shot?.script_span ?? '', actionBeats)
    shotBeats.set(num, hits.map((b) => b.beatKey))
    for (const b of hits) {
      if (!mapped.has(b.beatKey)) mapped.set(b.beatKey, [])
      mapped.get(b.beatKey).push({ shotNumber: num, sceneLabel: String(shot?.sceneLabel ?? shot?.scene_label ?? '') })
    }
  }
  const unmapped = actionBeats
    .filter((b) => !mapped.has(b.beatKey))
    .map((b) => ({
      beatKey: b.beatKey,
      kind: b.kind,
      stableKey: b.stableKey,
      ordinal: b.ordinal,
      sourceText: String(b.sourceText || '').slice(0, 60),
    }))
  return {
    total: actionBeats.length,
    mappedCount: actionBeats.length - unmapped.length,
    unmapped,
    shotBeats: Object.fromEntries(shotBeats),
  }
}

// ── 剧本合同机检（批次2c · 第二层语义校验）────────────────────────────────
// 输入全部来自库内结构化行，零文本反推：
//   beats:    loadEpisodeBeats 行（id/ordinal/kind/sourceText/requirements/reviewStatus）
//   bindings: shot_script_beats 行（shotId/beatId）
//   shots:    shots 表行（蛇形列：action_note/description/character_presence_json/characters）
// 台词拍不在此查（台词零擅删是 validateStoryboardCoverage 的既有 error 硬门）。
// 2026-11-22 减法第一刀：逐镜事实承载检查（relations/factBindings 必出）整体下线——
// 剧本事实改由 description/actionNote 文字承载，AI 不再填机器表格。保留 ① 失效绑定、
// ② 拍点覆盖、④ 场终局闭环（防漏剧情的硬门）。

export function validateScriptBeatContract({ beats = [], bindings = [], shots = [], lastShotIdOfScene = null, knownCharacters = null }) {
  const errors = []
  const warnings = []
  const push = (list, code, message, shotNumber) => list.push({ code, message, shotNumber: shotNumber || '' })

  const beatById = new Map((Array.isArray(beats) ? beats : []).map((b) => [String(b.id), b]))
  const shotById = new Map()
  for (const s of Array.isArray(shots) ? shots : []) {
    const num = String(s?.shotNumber ?? s?.shot_number ?? '')
    const semanticArrays = {
      relations: parseSemanticArray(s?.relations ?? s?.shot_relations_json),
      bindings: parseSemanticArray(s?.factBindings ?? s?.shot_fact_bindings_json),
      presence: parseSemanticArray(s?.characterPresence ?? s?.character_presence_json),
      characters: parseSemanticArray(s?.characters),
    }
    for (const [field, parsed] of Object.entries(semanticArrays)) {
      if (parsed.status === 'invalid') push(errors, 'SCRIPT_SEMANTICS_JSON_INVALID', `镜 ${num} 的 ${field} 不是有效数组`, num)
    }
    const visibility = resolveCharacterVisibility(s, { knownCharacters })
    for (const message of visibility.errors) {
      push(errors, 'SCRIPT_PRESENCE_INVENTED', `镜 ${num} 在场形态不合规：${message}`, num)
    }
    shotById.set(String(s?.id ?? s?.shotId ?? ''), {
      shotNumber: num,
      description: String(s?.description ?? ''),
      actionNote: String(s?.actionNote ?? s?.action_note ?? ''),
      finalStateJson: String(s?.finalStateJson ?? s?.final_state_json ?? ''),
      relations: semanticArrays.relations.entries,
      bindings: semanticArrays.bindings.entries,
      presence: semanticArrays.presence.entries,
      characters: semanticArrays.characters.entries,
    })
  }

  const bindingsByShot = new Map()
  const bindingsByBeat = new Map()
  for (const b of Array.isArray(bindings) ? bindings : []) {
    const shotId = String(b?.shotId ?? b?.shot_id ?? '')
    const beatId = String(b?.beatId ?? b?.beat_id ?? '')
    if (!shotById.has(shotId)) continue
    if (!bindingsByShot.has(shotId)) bindingsByShot.set(shotId, [])
    bindingsByShot.get(shotId).push(beatId)
    if (!bindingsByBeat.has(beatId)) bindingsByBeat.set(beatId, [])
    bindingsByBeat.get(beatId).push(shotId)
  }

  // ① 失效绑定：绑定指向已不存在的拍点（剧本改动换键后旧映射残留）
  for (const [shotId, beatIds] of bindingsByShot) {
    const shot = shotById.get(shotId)
    const stale = beatIds.filter((id) => !beatById.has(id))
    if (stale.length) {
      push(errors, 'SCRIPT_BEAT_MAPPING_STALE',
        `镜 ${shot.shotNumber} 的 ${stale.length} 个剧本拍点绑定已失效（拍点在剧本保存后换键）——请重新核对该镜承接的拍点（分镜页编辑保存或重新生成可重建绑定）`, shot.shotNumber)
    }
  }

  // ② 拍点未被任何镜承接（action/freeze；台词拍走既有台词硬门）
  for (const beat of beatById.values()) {
    if (beat.kind === 'dialogue') continue
    if ((bindingsByBeat.get(String(beat.id)) || []).length) continue
    const confirmed = beat.reviewStatus === 'confirmed'
    const message = `剧本拍点「${String(beat.sourceText || '').slice(0, 30)}」没有被任何镜头承接——${confirmed ? '已核对的事实漏演，确认分镜会被拦截' : '请核对该场分镜是否漏拍此内容'}`
    push(confirmed ? errors : warnings, 'SCRIPT_BEAT_UNMAPPED', message, '')
  }

  // ③ 逐镜事实承载检查已于 2026-11-22 减法第一刀下线：relations/factBindings
  // 不再要求 AI 输出，剧本事实由 description/actionNote 文字承载。保留 ④ 场终局闭环。

  // ④ 场终局闭环（批次3）：剧本终局拍（该场最大 ordinal 的 action/freeze 拍）如果绑定到了
  // 某镜，必须绑在本场最后一镜上——终局落场中 = 后续镜在剧本之外加戏，或终局被切走
  //（ep48：终局被切到从未出片的段 494，12 秒叙事断头）。未绑定由 ② 报，此处不重复。
  if (lastShotIdOfScene instanceof Map) {
    const finalBeatByScene = new Map()
    for (const beat of beatById.values()) {
      if (beat.kind === 'dialogue' || !beat.stableKey) continue
      const prev = finalBeatByScene.get(beat.stableKey)
      if (!prev || Number(beat.ordinal) > Number(prev.ordinal)) finalBeatByScene.set(beat.stableKey, beat)
    }
    for (const [stableKey, beat] of finalBeatByScene) {
      if (beat.reviewStatus !== 'confirmed') continue
      const boundShotIds = bindingsByBeat.get(String(beat.id)) || []
      if (!boundShotIds.length) continue
      const lastShotId = lastShotIdOfScene.get(stableKey)
      if (lastShotId == null) continue
      if (!boundShotIds.includes(String(lastShotId))) {
        const lastShot = shotById.get(String(lastShotId))
        push(errors, 'SCRIPT_SCENE_FINAL_STATE_UNCLOSED',
          `剧本终局拍「${String(beat.sourceText || '').slice(0, 24)}」没有落在本场最后一镜${lastShot ? `（镜 ${lastShot.shotNumber}）` : ''}——终局落场中等于后面全是剧本外加戏，或终局被切到别的段（ep48 断头实证）。请调整镜序或重新规划本场`, lastShot ? lastShot.shotNumber : '')
      }
    }
  }

  return { errors, warnings }
}
