// 分镜工作台舞台数据（只读扩展）：段参考包槽位、音色槽、段级中文六段对照稿、当次英文提交留痕。
// 设计纪律：
//  1. 纯只读——所有编译计算包在 withReadOnlyCompile 中，recordAlert 直接短路不写 system_alerts；
//  2. 默认中文对照零 LLM——显式传 environmentBaselineTranslator / worldStateTranslator / translate 纯本地函数，
//     不触碰出片期 translateShotForCompile；
//  3. 槽位与编译器物理同源——复用 collectSegmentReferences / computeRefSlotNumbers / buildSegmentAudioRefs，
//     不另写第二份槽位收集逻辑。
import fs from 'node:fs'
import path from 'node:path'
import { query, queryOne } from '../db.js'
import { serverDir, uploadsDir, continuityTailImagePath, continuityTailImageUrl } from '../paths.js'
import {
  loadSegment, compileSegmentCard, collectSegmentReferences, buildSegmentAudioRefs,
} from './compileSegment.js'
import {
  loadStyleAndAssetRows, computeRefSlotNumbers, buildSegmentVideoPromptV4, segmentCharacterAppearancesOf,
} from './compileShot.js'
import { stripStateModifiers, dedupeStateModifierPhrases } from './stateModifiers.js'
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

// 段级中文六段查看稿：与出片同一装配器 buildSegmentVideoPromptV4，只把翻译源换成本地中文原文。
// 显式覆盖 baseline / worldState 两个默认走 LLM 的翻译入口，保证 100% 纯 CPU 零模型调用。
async function buildSegmentChinesePrompt({ segment, shots, prep, refs, audioRefs }) {
  const segZh = {
    ...segment,
    overall_soundscape_en: segment.overall_soundscape || '',
    non_diegetic_music_en: segment.non_diegetic_music || '',
    blocking_plan_en: '',
  }
  const raw = await buildSegmentVideoPromptV4(segZh, shots, {
    refs: refs.map((r) => ({ ...r, descEn: r.desc || r.descEn || '' })),
    audioRefs,
    propStatesByShot: prep.collector.propStatesByShot,
    stylePrompt: prep.ctx.stylePrompt,
    stylePromptEn: '',
    styleLabelEn: '',
    styleSlotEn: prep.ctx.styleSlotEn || '',
    charRowsAll: prep.ctx.charRowsAll,
    sceneRows: prep.ctx.sceneRows,
    propRows: prep.ctx.propRows,
    styleBansFilmLook: prep.ctx.styleBansFilmLook,
    allowCjk: true,
    environmentBaselineTranslator: async (zh) => zh,
    worldStateTranslator: async () => ({}),
    continuationVideo: false,
    segmentAppearances: prep.appearances,
    segmentCharacterAppearances: segmentCharacterAppearancesOf(shots, prep.ctx.charRowsAll),
    combat: prep.combatInfo.byShotId,
    retryNote: '',
    onDegrade: () => {},
    translate: async (s) => ({
      description_en: s.description || '',
      action_note_en: s.action_note || '',
      soundscape_en: s.overall_soundscape || '',
      music_en: s.non_diegetic_music || '',
      tone_en: '',
      final_frame_en: s.final_frame || '',
      world_state_en: s.world_state_in || '',
      world_state_end_en: s.world_state_out || '',
    }),
  })
  return dedupeStateModifierPhrases(stripStateModifiers(raw || ''))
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
        promptZh: '',
        promptZhError: '',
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

        try {
          entry.promptZh = await buildSegmentChinesePrompt({
            segment: seg, shots, prep, refs: prep.collector.refs || [], audioRefs,
          })
        } catch (e) {
          entry.promptZhError = e?.message || '中文对照稿组装失败'
        }
      } catch (e) {
        entry.promptZhError = e?.message || '参考包计算失败'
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

// 英文提交稿本地归档读取：只读，不联网、不调模型。
function extractPromptFromSubmitRecord(rec, engine) {
  const mapping = getEnginePack(engine)?.nodeMap?.prompt || null
  const list = Array.isArray(rec?.nodeInfoList) ? rec.nodeInfoList : null
  if (list) {
    if (mapping?.nodeId && mapping?.fieldName) {
      const exact = list.find((n) => String(n?.nodeId) === String(mapping.nodeId) && String(n?.fieldName) === String(mapping.fieldName))
      const val = String(exact?.fieldValue ?? exact?.field_value ?? '')
      if (val.trim()) return val
    }
    for (const n of list) {
      const val = String(n?.fieldValue ?? n?.field_value ?? '')
      if (val.includes('subject_definitions:') || (val.includes('[Shot 1]') && val.length > 1500)) return val
    }
  }
  // 兼容非标准留痕结构：递归找含六段标识的长字符串
  const seen = new Set()
  const visit = (node, depth) => {
    if (depth > 8 || node == null) return ''
    if (typeof node === 'string') {
      return node.includes('subject_definitions:') && node.length > 500 ? node : ''
    }
    if (typeof node !== 'object' || seen.has(node)) return ''
    seen.add(node)
    if (Array.isArray(node)) {
      for (const item of node) { const hit = visit(item, depth + 1); if (hit) return hit }
      return ''
    }
    for (const key of Object.keys(node)) {
      const hit = visit(node[key], depth + 1)
      if (hit) return hit
    }
    return ''
  }
  return visit(rec, 0)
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

export function readJobSubmitPrompt(episodeIdInput, jobIdInput) {
  const episodeId = Number(episodeIdInput)
  const job = queryOne('SELECT id, episode_id, engine, status, provider_task_id, created_at FROM video_jobs WHERE id = ? AND episode_id = ?', [String(jobIdInput || ''), episodeId])
  if (!job) return { status: 404, body: { error: '任务不存在或不属于本集' } }

  const base = { jobId: job.id, taskId: String(job.provider_task_id || ''), engine: job.engine || '', createdAt: job.created_at || '' }
  if (!base.taskId || !/^[\w-]+$/.test(base.taskId)) {
    return {
      status: 200,
      body: {
        ...base, found: false, reason: 'no_provider_task',
        message: '该任务在提交到出片平台之前已结束（未生成平台任务号），因此没有当次英文提交稿留痕。',
      },
    }
  }

  const candidates = [
    path.join(serverDir, 'generated', 'submits', `${base.taskId}.json`),
    path.resolve(process.cwd(), 'generated', 'submits', `${base.taskId}.json`),
  ]
  const file = candidates.find((p) => { try { return fs.existsSync(p) } catch { return false } })
  if (!file) {
    return {
      status: 200,
      body: {
        ...base, found: false, reason: 'archive_missing',
        message: '本地提交归档文件已不存在（可能被清理或未落盘）。',
      },
    }
  }

  try {
    const rec = JSON.parse(fs.readFileSync(file, 'utf8'))
    const prompt = extractPromptFromSubmitRecord(rec, job.engine)
    if (!prompt.trim()) {
      return {
        status: 200,
        body: { ...base, found: false, reason: 'prompt_field_missing', message: '归档文件中未找到提示词文本字段。' },
      }
    }
    return {
      status: 200,
      body: {
        ...base, found: true, prompt, promptChars: prompt.length,
        workflowKey: rec.workflowKey || '', at: rec.at || '',
      },
    }
  } catch (e) {
    return { status: 200, body: { ...base, found: false, reason: 'archive_read_error', message: `归档读取失败：${e.message}` } }
  }
}

export async function previewSegmentEnglishPrompt(episodeIdInput, segmentIdInput, { engine = '' } = {}) {
  const episodeId = Number(episodeIdInput)
  const segmentId = Number(segmentIdInput)
  const data = loadSegment(segmentId)
  if (!data || Number(data.segment?.episode_id) !== episodeId) {
    return { status: 404, body: { error: '分镜段不存在或不属于本集' } }
  }
  if (!data.shots.length) return { status: 422, body: { error: '该分镜段内没有镜头，无法编译提示词' } }

  const live = await withReadOnlyCompile(() => compileSegmentCard({
    segment: data.segment,
    shots: data.shots,
    params: { readOnly: true },
    engine,
  }))
  const english = String(live?.effectivePrompt || '')
  return {
    status: 200,
    body: {
      segmentId,
      english,
      promptChars: english.length,
      pipeline: live?.pipeline || 'builtin',
      compiledAt: new Date().toISOString(),
    },
  }
}
