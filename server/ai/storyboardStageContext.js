// 分镜工作台舞台数据（只读扩展）：段参考包槽位、音色槽、当次英文提交留痕。
// 设计纪律：
//  1. 纯只读——所有编译计算包在 withReadOnlyCompile 中，recordAlert 直接短路不写 system_alerts；
//  2. 槽位与编译器物理同源——复用 collectSegmentReferences / computeRefSlotNumbers / buildSegmentAudioRefs，
//     不另写第二份槽位收集逻辑。
import fs from 'node:fs'
import path from 'node:path'
import { query, queryOne } from '../db.js'
import { uploadsDir, continuityTailImagePath, continuityTailImageUrl } from '../paths.js'
import { collectSegmentReferences, buildSegmentAudioRefs } from './compileSegment.js'
import { loadStyleAndAssetRows, computeRefSlotNumbers } from './compileShot.js'
import { withReadOnlyCompile } from './alerts.js'
import { classifyVideoFailure } from './videoFailure.js'
import { DEFAULT_VIDEO_ENGINE, getEnginePack, engineForWorkflowKey } from './videoEngines.js'
import { getDefaultVideoWorkflowKey } from '../modelConfig.js'

function resolveDefaultEngineKey() {
  try { return engineForWorkflowKey(getDefaultVideoWorkflowKey()) || DEFAULT_VIDEO_ENGINE }
  catch { return DEFAULT_VIDEO_ENGINE }
}

// 与 buildShotVideoPromptV4 内 segAppearOf 完全同序的键优先级（只读查询 appear 列表）。
function appearListOf(r, appearances) {
  if (r.kind === 'continuity' || r.kind === 'endframe') return []
  const keys = []
  if (r.assetId != null) keys.push(`${r.kind}#${r.assetId}`)
  if (String(r.sourceName || '').trim()) keys.push(`${String(r.sourceName).trim()}|`)
  keys.push(
    `${String(r.label || '')}|`,
    `|${String(r.labelEn || '')}`,
    `${String(r.label || '')}|${String(r.labelEn || '')}`,
  )
  for (const key of keys) {
    const list = appearances.get(key)
    if (list && list.length) return [...new Set(list)].sort((a, b) => a - b)
  }
  return []
}

function posterUrlOfSegment(segmentId, continuityUrl = '') {
  try {
    const abs = continuityTailImagePath(segmentId)
    if (fs.existsSync(abs)) {
      return `${continuityTailImageUrl(segmentId)}?v=${fs.statSync(abs).mtimeMs}`
    }
  } catch { /* 文件不存在时回退 continuityUrl */ }
  return String(continuityUrl || '').trim()
}

export async function buildStoryboardStageContext(episodeIdInput, { engine: engineInput = '' } = {}) {
  const episodeId = Number(episodeIdInput)
  if (!Number.isInteger(episodeId) || episodeId <= 0) {
    return { status: 400, body: { error: '缺少有效的 episodeId' } }
  }
  const episode = queryOne('SELECT id FROM episodes WHERE id = ?', [episodeId])
  if (!episode) return { status: 404, body: { error: '集不存在' } }

  const requestedEngine = String(engineInput || '').trim()
  const engine = requestedEngine && getEnginePack(requestedEngine) ? requestedEngine : resolveDefaultEngineKey()

  const result = await withReadOnlyCompile(async () => {
    const sharedCtx = loadStyleAndAssetRows(episodeId)
    const segRows = query(
      `SELECT g.*, ss.episode_id, ss.location_refs_json
         FROM segments g JOIN storyboard_scenes ss ON g.storyboard_scene_id = ss.id
        WHERE ss.episode_id = ? ORDER BY ss.scene_number, g.segment_number, g.id`,
      [episodeId],
    )
    const shotRows = query(
      `SELECT s.*, ss.episode_id, ss.scene_number, ss.location_refs_json
         FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
        WHERE ss.episode_id = ? ORDER BY s.start_time, s.id`,
      [episodeId],
    )
    const shotsBySeg = new Map()
    for (const s of shotRows) {
      if (s.segment_id == null) continue
      if (!shotsBySeg.has(s.segment_id)) shotsBySeg.set(s.segment_id, [])
      shotsBySeg.get(s.segment_id).push(s)
    }

    // 本场剧本原文：优先按 script_scene_id 精确关联，缺失时按标题/场号匹配（不依赖标题前缀正则）。
    const scriptSceneRows = query(
      'SELECT id, scene_number, title, source_text FROM episode_script_scenes WHERE episode_id = ? ORDER BY scene_number, id',
      [episodeId],
    )
    const scriptById = new Map(scriptSceneRows.map((r) => [Number(r.id), r]))
    const sbScenes = query(
      'SELECT id, scene_number, title, script_scene_id FROM storyboard_scenes WHERE episode_id = ? ORDER BY scene_number, id',
      [episodeId],
    )
    const sceneScripts = {}
    for (const sb of sbScenes) {
      let hit = sb.script_scene_id ? scriptById.get(Number(sb.script_scene_id)) : null
      if (!hit) {
        const title = String(sb.title || '').trim()
        const byTitle = title ? scriptSceneRows.filter((r) => {
          const cand = String(r.title || '').trim()
          return cand && (cand === title || title.includes(cand) || cand.includes(title))
        }) : []
        if (byTitle.length === 1) hit = byTitle[0]
      }
      if (!hit) hit = scriptSceneRows.find((r) => Number(r.scene_number) === Number(sb.scene_number)) || null
      sceneScripts[sb.id] = hit ? String(hit.source_text || '') : ''
    }

    const segments = {}
    for (const seg of segRows) {
      const shots = shotsBySeg.get(seg.id) || []
      const entry = {
        id: seg.id,
        posterUrl: posterUrlOfSegment(seg.id, seg.continuity_url || ''),
        refs: [],
        audioRefs: [],
        noVoiceSpeakers: [],
        droppedOverLimitSpeakers: [],
        droppedByTrim: [],
        missingAssets: [],
        maxImageRefs: 0,
        maxAudioRefs: 0,
      }
      if (!shots.length) {
        segments[seg.id] = entry
        continue
      }
      try {
        const prep = collectSegmentReferences({ segment: seg, shots, engine, ctx: sharedCtx })
        entry.maxImageRefs = prep.maxVideoRefs
        entry.maxAudioRefs = prep.audioSlotCount
        const refs = prep.collector.refs || []
        const { picNum, sceneMasters, supplementaryRefs } = computeRefSlotNumbers(refs)
        const { audioRefs } = buildSegmentAudioRefs(shots, prep.collector, prep.audioSlotCount)

        entry.refs = refs.map((r, idx) => {
          const pic = picNum(r)
          const supplementary = supplementaryRefs.has(r)
          const subjectNum = (r.kind === 'continuity' || r.kind === 'endframe' || supplementary) ? null : idx + 1
          const master = supplementary ? sceneMasters.get(r.assetId) : null
          const masterIdx = master ? refs.indexOf(master) : -1
          return {
            key: `ref-${idx + 1}`,
            kind: r.kind || '',
            label: String(r.label || ''),
            sourceName: String(r.sourceName || r.label || ''),
            labelEn: String(r.labelEn || ''),
            slotRole: String(r.slotRole || ''),
            assetId: r.assetId ?? null,
            imageUrl: String(r.image || ''),
            hasImage: !!pic,
            picNum: pic,
            subjectNum,
            masterSubjectNum: masterIdx >= 0 ? masterIdx + 1 : null,
            masterPicNum: master ? picNum(master) : null,
            masterLabel: master ? String(master.label || '') : '',
            appear: appearListOf(r, prep.appearances),
            desc: String(r.desc || ''),
          }
        })

        entry.audioRefs = audioRefs.map((a, idx) => ({
          slot: idx + 1,
          label: String(a.label || ''),
          labelEn: String(a.labelEn || ''),
          subjectNum: a.subjectNum ?? null,
          offscreen: !!a.offscreen,
          audioUrl: String(a.audio || ''),
        }))
        entry.noVoiceSpeakers = (prep.collector.noVoiceSpeakers || []).map((x) => String((x && x.label != null ? x.label : x) || '')).filter(Boolean)
        entry.droppedOverLimitSpeakers = (prep.collector.droppedOverLimitSpeakers || []).map((x) => String((x && x.label != null ? x.label : x) || '')).filter(Boolean)
        entry.droppedByTrim = (prep.collector.droppedByTrim || []).map((r) => ({ kind: r.kind || '', label: String(r.label || '') }))
        entry.missingAssets = (prep.collector.missing || [])
          .filter((m) => m?.reason === 'asset')
          .map((m) => ({ kind: m.kind || '', label: String(m.label || '') }))

      } catch (e) {
        console.warn('[storyboard-stage-context] 段参考包计算失败:', e?.message || e)
      }
      segments[seg.id] = entry
    }

    const engPack = getEnginePack(engine) || getEnginePack(DEFAULT_VIDEO_ENGINE)
    return {
      engine: {
        value: engine,
        label: engPack?.meta?.label || engPack?.meta?.short || engine,
        short: engPack?.meta?.short || engPack?.meta?.label || engine,
      },
      sceneScripts,
      segments,
    }
  })

  return { status: 200, body: { episodeId, ...result } }
}

function localVideoFileExists(url) {
  const raw = String(url || '').split('?')[0].trim()
  if (!raw.startsWith('/uploads/')) return !!raw
  const rel = raw.slice('/uploads/'.length).replace(/^\/+/, '')
  const abs = path.join(uploadsDir, rel)
  try { return fs.existsSync(abs) } catch { return false }
}

// 分镜工作台生成历史：按段全量下发（不受短片页旧接口 LIMIT 100 截断与同秒排序不稳影响）。
// 只读；每条附带服务端权威失败分类 failure 与 params（时长/画幅从 params_json 读取，表本身无这两列）。
export function listWorkbenchVideoJobs(episodeIdInput) {
  const episodeId = Number(episodeIdInput)
  if (!Number.isInteger(episodeId) || episodeId <= 0) return { status: 400, body: { error: '缺少有效的 episodeId' } }
  const rows = query(
    `SELECT v.*, s.shot_number AS shot_number, g.segment_number AS segment_number
       FROM video_jobs v
       LEFT JOIN shots s ON s.id = v.shot_id
       LEFT JOIN segments g ON g.id = v.segment_id
      WHERE v.episode_id = ?
      ORDER BY v.created_at DESC, v.rowid DESC`,
    [episodeId],
  )
  const jobs = rows.map((row) => {
    let params = {}
    try { params = JSON.parse(row.params_json || '{}') || {} } catch { params = {} }
    return {
      id: row.id,
      episodeId: row.episode_id,
      segmentId: row.segment_id ?? null,
      shotId: row.shot_id ?? null,
      shotNumber: row.shot_number || '',
      segmentNumber: row.segment_number ?? null,
      engine: row.engine || '',
      status: row.status || '',
      phase: row.phase || '',
      message: row.message || '',
      error: row.error || '',
      resultUrl: row.result_url || '',
      fileExists: localVideoFileExists(row.result_url),
      providerTaskId: row.provider_task_id || '',
      createdAt: row.created_at || '',
      finishedAt: row.finished_at || '',
      duration: Number(params.duration) || 0,
      aspectRatio: String(params.aspectRatio || ''),
      pipeline: String(params.pipeline || 'builtin'),
      failure: row.status !== 'succeeded' ? classifyVideoFailure(row) : null,
    }
  })
  return { status: 200, body: { episodeId, jobs } }
}

