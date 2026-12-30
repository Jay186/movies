// 成片画面质检：按实测切点和原始帧时间，把可见证据归到对应镜头和拍点。
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { serverDir } from '../paths.js'
import { runFfmpeg, resolveLocalAbsPath } from './qcRender.js'
import { readFrameBuffer } from './geometryQc.js'
import { parseLlmJson } from './shared.js'
import { chatCompletion } from './doubao.js'
import { getEffectiveLlm } from '../modelConfig.js'
import { recordAlert } from './alerts.js'
import { query } from '../db.js'
import { resolveCharacterVisibility } from './shotSemantics.js'
import { buildRenderedTimeline, describeEvidenceFrame, selectEventSamples, videoDurationFromLog, frameToRenderedShot } from './semanticQcTimeline.js'

export const SEMANTIC_QC_SOURCE = 'semanticQc'
const TEMP_DIR = path.join(serverDir, 'generated', 'semantic-qc')

function localImage(abs) {
  return { buf: fs.readFileSync(abs), mime: abs.endsWith('.png') ? 'image/png' : 'image/jpeg' }
}

async function extractFrames(abs, shots, renderedCuts, tempFiles, cutAlignment = null) {
  const duration = videoDurationFromLog(await runFfmpeg(['-hide_banner', '-i', abs]))
  // 优先用严格全配对时间轴（renderedCuts 非 null 时与 buildBestEffort 全配对一致）；
  // 严格切点未全中时回退到部分对齐时间轴（实测切点锚 + 未检出切点插值），按帧实际 PTS 归属到镜。
  // renderedCuts === null 表示调用方显式提供 cutAlignment.timeline（如字卡段跳过画面切点检测、只用实拍区间），不再自行推断。
  const timeline = (renderedCuts === null ? null : buildRenderedTimeline(shots, renderedCuts, duration)) || cutAlignment?.timeline || null
  const framesByTime = new Map()
  let missingFrames = 0
  fs.mkdirSync(TEMP_DIR, { recursive: true })
  for (const sample of selectEventSamples(timeline, duration)) {
    const out = path.join(TEMP_DIR, `${randomUUID()}.png`)
    tempFiles.push(out)
    // showinfo 读取该原分辨率帧的实际 PTS，避免 seek 落在下一镜却沿用请求时间。
    const log = await runFfmpeg([
      '-hide_banner', '-nostats', '-copyts', '-start_at_zero', '-ss', sample.t.toFixed(6), '-i', abs,
      '-map', '0:v:0', '-an', '-vf', 'showinfo', '-frames:v', '1', '-y', out,
    ])
    const pts = log.match(/pts_time:([-\d.eE+]+)/)?.[1]
    const t = pts === undefined ? null : Number(pts)
    if (!fs.existsSync(out)) {
      missingFrames++
      continue
    }
    const { shot, event, offscreen } = describeEvidenceFrame(sample, t, timeline)
    const span = frameToRenderedShot(t, timeline)
    const confident = Boolean(shot && span && span.confident !== false)
    const key = Number.isFinite(t) ? t : out
    const frame = framesByTime.get(key)
    if (frame) {
      if (event && !frame.events.some(({ id }) => id === event.id)) frame.events.push(event)
    } else {
      framesByTime.set(key, { ...localImage(out), t, shot, confident, events: event && confident ? [event] : [], offscreen })
    }
  }
  const frames = [...framesByTime.values()]
  const confidentFrames = frames.filter((frame) => frame.shot && frame.confident)
  const aligned = Boolean(timeline && frames.length > 0 && confidentFrames.length === frames.length)
  return { frames, confidentFrames, aligned, partial: confidentFrames.length > 0 && !aligned, missingFrames }
}

function labelFrame(frame, i) {
  const t = Number.isFinite(frame.t) ? `t=${frame.t.toFixed(3)}s` : '画面时间未知'
  const shotNumber = frame.shot?.shot_number ?? frame.shot?.shotNumber
  return `Frame ${i + 1} (${t}${shotNumber ? `, 镜${shotNumber}` : ', 镜号未确认'})`
}

function labelSemanticFrame(frame, i) {
  const parts = [labelFrame(frame, i)]
  for (const event of frame.events) {
    parts.push(`[${event.id}${event.specific ? '' : ' · 仅提供上下文'}] ${event.evidence}`)
  }
  if (frame.offscreen.length) parts.push(`此镜预定画外角色：${frame.offscreen.join('、')}`)
  return parts.join('；')
}

export async function qcSemanticAfterRender({ resultUrl, absPath, episodeId, shotId, shotNumber, videoRefs = [], shots = [], renderedCuts, cutAlignment = null } = {}) {
  const tempFiles = []
  try {
    const llm = getEffectiveLlm()
    if (!llm.configured || !llm.vision) return { skipped: true, reason: '文本通道未配置视觉能力' }
    const abs = absPath || resolveLocalAbsPath(resultUrl)
    if (!abs || !fs.existsSync(abs)) return { skipped: true, reason: '成片非本地文件' }
    // 2026-11-04：参考图从只比角色/场景扩展到道具——道具状态对不对、在不在画面里
    const refs = videoRefs.filter((r) => r && (r.kind === 'character' || r.kind === 'scene' || r.kind === 'prop'))
    const characters = refs.filter((r) => r.kind === 'character').slice(0, 5)
    const props = refs.filter((r) => r.kind === 'prop').slice(0, 3)
    const scene = refs.find((r) => r.kind === 'scene')
    const selected = [...characters, ...props, ...(scene ? [scene] : [])]
    if (!selected.length) return { skipped: true, reason: '无角色/场景/道具参考图可比对' }

    const extracted = await extractFrames(abs, shots, renderedCuts, tempFiles, cutAlignment)
    // 只把「归属到高置信镜区间」的帧交给视觉模型判定动作/道具事件；插值边界未确认的帧不送审、不硬评事件，
    // 其归属缺失在下方 reason 里如实声明为覆盖不完整（degraded）。
    const frames = extracted.confidentFrames
    if (!frames.length) return { skipped: true, reason: '抽帧失败或没有高置信归属的实测帧', degraded: true }
    const aligned = extracted.aligned
    const missingFrames = extracted.missingFrames
    const refImages = []
    for (const r of selected) {
      const img = await readFrameBuffer(r.image || r.url)
      if (img) refImages.push({ ref: r, img })
    }
    if (!refImages.length) return { skipped: true, reason: '参考图读取失败' }

    const labels = [
      ...frames.map(labelSemanticFrame),
      ...refImages.map((x, i) => `Reference ${String.fromCharCode(65 + i)} = ${x.ref.kind}「${x.ref.label || x.ref.name}」的设定参考图`),
    ]
    const system = [
      'You are a strict video semantic QC reviewer. Compare sampled video frames against the provided character/scene/prop reference images.',
      'When available, a frame has the actual video timestamp, a verified shot number and labeled expected visible evidence at that moment. Context-only text is not evidence for a specific action phase.',
      'Report only clear pixel evidence. A still image cannot prove movement, timing or lip sync. Avoid judging cropped or occluded things. When the shot number is unknown, only compare visible appearance against references you can positively identify.',
      'Check items (report each as the corresponding code):',
      '1. SEMANTIC_IDENTITY_MISMATCH: wrong coat/skin color, facial features, species markers, or changed rendering medium (2D flat vs realistic).',
      '2. SEMANTIC_SCENE_MISMATCH: wrong scene layout or environment structure vs the scene reference.',
      '3. SEMANTIC_ACCESSORY_MISMATCH: a character lost an accessory shown in its reference, or an accessory/feature migrated from one character to another.',
      '4. SEMANTIC_REFLECTION_MISMATCH: reflection in glass/mirror/water shows a different face than the character.',
      '5. SEMANTIC_ACTION_NOT_PERFORMED: pixels clearly contradict the visible pose, contact, or outcome stated for a specific action or hold event. Cite its exact eventId; a still frame alone cannot prove that planned motion is missing.',
      '6. SEMANTIC_PROP_MISSING: a prop required by this labeled event is clearly absent in a visible area or in the wrong state. Cite its exact eventId.',
      '7. SEMANTIC_PRESENCE_MISMATCH: an identifiable character explicitly meant to be off screen in this shot is clearly visible. Cite the exact character name.',
      '8. SEMANTIC_UNEXPECTED_TEXT: clearly visible burned-in subtitles, captions, watermarks, logos, or other overlaid text that is not explicitly required as surface text of a physical object for this shot (pure black title cards are rendered locally and must never come from the model). Cite the frame number and describe the exact visible text when readable.',
      'Return STRICT JSON only: {"ok":true|false,"issues":[{"code":"<one of the codes above>","frame":1,"eventId":"<exact event id or empty string>","character":"<exact name for presence issues or empty string>","evidence":"<short description of contradictory pixels>"}]}. Frame is a 1-based number. Return empty issues if evidence is inconclusive or consistent.',
    ].join(' ')
    const content = [{ type: 'text', text: `${labels.join('\n')}\n请逐项比对并只返回 JSON。` }]
    for (const f of frames) content.push({ type: 'image_url', image_url: { url: `data:${f.mime};base64,${f.buf.toString('base64')}` } })
    for (const x of refImages) content.push({ type: 'image_url', image_url: { url: `data:${x.img.mime};base64,${x.img.buf.toString('base64')}` } })

    let verdict = null
    for (let attempt = 1; attempt <= 2 && !verdict; attempt++) {
      const raw = await chatCompletion([
        { role: 'system', content: attempt === 1 ? system : `${system} Output MUST be one JSON object only, no prose or markdown.` },
        { role: 'user', content },
      ], { temperature: 0, maxTokens: 1000, disableThinking: true })
      const parsed = parseLlmJson(raw)
      if (typeof parsed?.ok === 'boolean' && Array.isArray(parsed.issues)) verdict = parsed
    }
    if (!verdict) return { skipped: true, reason: '视觉回复无法解析', degraded: true }
    const issues = verdict.issues.flatMap((issue) => {
      const frame = frames[Number(issue?.frame) - 1]
      const evidence = String(issue?.evidence || '').trim()
      if (!frame || !evidence) return []
      const event = frame.events.find(({ id }) => id === issue.eventId)
      if (issue.code === 'SEMANTIC_ACTION_NOT_PERFORMED' && (!['action', 'hold'].includes(event?.kind) || !event.specific)) return []
      if (issue.code === 'SEMANTIC_PROP_MISSING' && !event?.specific) return []
      if (issue.code === 'SEMANTIC_PRESENCE_MISMATCH' && !frame.offscreen.includes(issue.character)) return []
      return [{ issue, frame, event, evidence }]
    })
    for (const { issue, frame, event, evidence } of issues) {
      const findingShotNumber = frame.shot?.shot_number ?? frame.shot?.shotNumber
      recordAlert({
        episodeId, shotId, shotNumber, source: SEMANTIC_QC_SOURCE, level: 'warn',
        message: `成片语义质检${findingShotNumber ? ` 镜 ${findingShotNumber}` : ''} ${issue.code || 'SEMANTIC_REVIEW'}：${evidence}（抽帧比对，${issue.code === 'SEMANTIC_UNEXPECTED_TEXT' ? '命中即判成片失败' : '只报不拦'}）`,
        detail: JSON.stringify({ resultUrl, code: issue.code, evidence, t: frame.t, shotNumber: findingShotNumber, eventId: event?.id }).slice(0, 2000),
      })
    }
    const unexpectedText = issues.some(({ issue }) => issue?.code === 'SEMANTIC_UNEXPECTED_TEXT')
    const skippedUnaligned = Math.max(0, (extracted.frames?.length || 0) - frames.length)
    const degradedReason = [skippedUnaligned > 0 ? `有 ${skippedUnaligned} 帧落在切点未确认区间未纳入语义判定（已审高置信帧 ${frames.length} 帧）` : (!aligned ? '实测帧与镜头未能全部可靠对齐' : ''), missingFrames > 0 ? `有 ${missingFrames} 个事件没有抽到对应帧` : '', (!verdict.ok && !issues.length) ? '视觉判定未通过但没有给出可定位的问题' : ''].filter(Boolean).join('；')
    return { ok: true, alerts: issues.length, hardFail: unexpectedText, frames: frames.length, refs: refImages.length, degraded: Boolean(degradedReason), ...(degradedReason ? { reason: degradedReason } : {}) }
  } catch (e) {
    return { skipped: true, reason: String(e?.message || e), degraded: true }
  } finally {
    for (const f of tempFiles) { try { fs.unlinkSync(f) } catch { } }
  }
}

// ── 角色身份门（2026-11-07）────────────────────────────────────────────────
// 与上面语义质检的区别：语义质检一次把多帧+多参考图塞进同一请求让模型自己对号入座，
// 只报不拦（seg441-443 三假 pass 实证漏检）。本函数逐帧、每帧只配「该时刻所在镜的
// 出场角色」设定图，闭集字段输出四项硬指标；高置信身份漂移判 identityFail，
// QC 管线据此回写 qc_status='fail'，合成门默认拒收。
//
// 判据全部来自角色档案（characters.description_en，单一事实源）：
//   · 极简脸（dot/bead eyes）：眉毛、眼内白色高光非法；档案未声明 tail 时尾巴非法
//   · 平涂媒介（flat 2D/furless/sticker...）：渲染被判 realistic_3d 非法
// 写实角色（档案无上述声明）本审计不启用对应判据，避免把合法五官/材质误判。
export const IDENTITY_QC_SOURCE = 'identityQc'
const MINIMAL_FACE_RE_IDQ = /\b(?:dot eyes|bead eyes)\b|圆点眼|点状眼/i
const FLAT_MEDIUM_RE_IDQ = /\b(?:flat[\s-]*\d?d\b|furless|without\s+fluff|sticker(?:[\s-]?texture)?|cel[\s-]*shad\w*|matte\s+(?:finish|surface|shading))|平涂|贴纸|无绒毛/i
const TAIL_DECLARED_RE = /\btail\b|尾巴/i

const IDENTITY_SYSTEM = [
  'You are auditing CHARACTER IDENTITY in an AI-generated video, comparing each clearly visible character against its official reference image.',
  'The references may be deliberately simple designs (e.g. solid black dot eyes, no eyebrows, flat 2D sticker rendering, no tail). Distinguish real structural drift from legitimate acting:',
  'closed/squinting eyes while speaking, mouth shapes, raised hands, leaning and body poses are NOT drift.',
  'Inspect actual pixels and return STRICT JSON only:',
  '{"characters":[{"name":"<exact reference name or unknown>","brows":"present|absent|unclear","eye_highlight":"yes|no|unclear","tail":"yes|no|unclear","render":"flat_2d|realistic_3d|mixed|unclear","verdict":"same|minor_drift|drift","confidence":"high|medium|low","evidence":"<what pixels you saw, 1 short sentence>"}]}',
  'Rules: brows=present means visible eyebrow strokes ABOVE the eyes (do not count eyelids or eye outlines); eye_highlight=yes means a white specular dot/gleam INSIDE an otherwise solid eye; tail means a distinct tail protruding from the lower back/hip; render is the CHARACTER body shading, not the background.',
  'Use the exact reference name only when positively identified. Report drift only if you see a concrete contradictory feature. Lighting, shadows, pose and foreshortening alone do not establish a changed identity or rendering medium.',
  'Only return characters actually visible in the frame. If no character is clearly visible return {"characters":[]}.',
].join(' ')

async function auditOneFrame(frameBuf, refImages, tLabel) {
  const content = [
    { type: 'text', text: `${tLabel}. Reference images (one per character that should be on screen in this shot): ${refImages.map((x, i) => `${String.fromCharCode(65 + i)}=${x.ref.name || x.ref.label}`).join(', ')}` },
    { type: 'text', text: IDENTITY_SYSTEM },
    { type: 'image_url', image_url: { url: `data:${frameBuf.mime};base64,${frameBuf.buf.toString('base64')}` } },
  ]
  for (const x of refImages) {
    content.push({ type: 'image_url', image_url: { url: `data:${x.img.mime};base64,${x.img.buf.toString('base64')}` } })
  }
  let raw = null
  for (let attempt = 1; attempt <= 2; attempt++) {
    raw = await chatCompletion([{ role: 'user', content }], {
      temperature: 0, maxTokens: 700, disableThinking: true,
    })
    try {
      const m = String(raw).match(/\{[\s\S]*\}/)
      const parsed = JSON.parse(m ? m[0] : raw)
      if (Array.isArray(parsed.characters)) return parsed.characters
    } catch { /* 第二次带强约束 */
      content[0] = { type: 'text', text: content[0].text + ' Output MUST be one JSON object only, no prose or markdown.' }
    }
  }
  return null
}

export async function qcIdentityAfterRender({ resultUrl, absPath, episodeId, shotId, shotNumber, shots = [], videoRefs = [], renderedCuts, cutAlignment = null } = {}) {
  const tempFiles = []
  try {
    const llm = getEffectiveLlm()
    if (!llm.configured || !llm.vision) return { skipped: true, reason: '文本通道未配置视觉能力' }
    const abs = absPath || resolveLocalAbsPath(resultUrl)
    if (!abs || !fs.existsSync(abs)) return { skipped: true, reason: '成片非本地文件' }
    if (!Array.isArray(shots) || !shots.length) return { skipped: true, reason: '缺少镜头数据，无法按镜匹配角色' }

    const charRefs = (videoRefs || []).filter((r) => r && r.kind === 'character')
    if (!charRefs.length) return { skipped: true, reason: '无角色参考图可比对' }

    const extracted = await extractFrames(abs, shots, renderedCuts, tempFiles, cutAlignment)
    // 逐镜身份比对只需知道「该帧属于哪一镜」：对高置信归属帧正常审，不再因个别切点未检出就整段连坐罢工。
    // 完全没有任何可归属帧时才跳过（不调视觉模型）。插值未确认区间在 reason 里如实说明未覆盖。
    const frames = extracted.confidentFrames
    const missingFrames = extracted.missingFrames
    if (!extracted.frames.length) return { skipped: true, reason: '抽帧失败', degraded: true }
    if (!frames.length) return { skipped: true, reason: '实测帧无法可靠匹配镜头，逐镜身份待复核', degraded: true }
    const unconfirmedCount = Math.max(0, extracted.frames.length - frames.length)

    // 集级角色档案（判据的事实源），按名索引
    let faceRows = []
    try {
      faceRows = query('SELECT name, description_en FROM characters WHERE episode_id = ?', [episodeId])
    } catch { faceRows = [] }
    const faceByName = new Map(faceRows.map((r) => [String(r.name), String(r.description_en || '')]))
    const refByName = new Map(charRefs.map((r) => [String(r.name || r.label || ''), r]))
    const loadedImages = new Map()

    const failures = []   // 高置信身份漂移（硬判 fail）
    const minorHits = []  // 中置信/轻微漂移（只告警）
    let auditedFrames = 0

    for (let i = 0; i < frames.length; i += 1) {
      const frame = frames[i]
      const { visibleNames: names } = resolveCharacterVisibility(frame.shot)
      if (!names.length) continue
      const refs = []
      for (const x of names) {
        const r = refByName.get(x)
        if (!r) continue
        if (!loadedImages.has(x)) loadedImages.set(x, await readFrameBuffer(r.image || r.url))
        const img = loadedImages.get(x)
        if (img) refs.push({ ref: r, img })
      }
      if (!refs.length) continue
      const namesWithRefs = new Set(refs.map(({ ref }) => String(ref.name || ref.label || '')))
      const label = labelFrame(frame, i)
      const found = await auditOneFrame(frame, refs, label)
      if (!found) continue
      auditedFrames += 1

      for (const c of found) {
        if (!c || typeof c !== 'object') continue
        const matched = c.name !== 'unknown' && namesWithRefs.has(c.name)
        const declared = matched ? (faceByName.get(c.name) || '') : ''
        const minimal = MINIMAL_FACE_RE_IDQ.test(declared)
        const flat = FLAT_MEDIUM_RE_IDQ.test(declared)
        const tailAllowed = TAIL_DECLARED_RE.test(declared)
        const reasons = []
        if (minimal && c.brows === 'present') reasons.push('新增眉毛')
        if (minimal && c.eye_highlight === 'yes') reasons.push('黑点眼出现白色高光')
        if (minimal && !tailAllowed && c.tail === 'yes') reasons.push('新增尾巴')
        if (flat && c.render === 'realistic_3d') reasons.push('平涂角色被渲染成写实 3D')
        const evidence = typeof c.evidence === 'string' ? c.evidence.trim().slice(0, 200) : ''
        const hit = { frame: label, t: frame.t, shotNumber: frame.shot?.shot_number ?? frame.shot?.shotNumber, eventIds: frame.events.map(({ id }) => id), name: c.name, confidence: c.confidence, verdict: c.verdict, reasons, evidence }
        if (matched && reasons.length && c.confidence === 'high' && c.verdict === 'drift' && evidence) failures.push(hit)
        else if (reasons.length || c.verdict === 'minor_drift' || c.verdict === 'drift') minorHits.push(hit)
      }
    }

    if (failures.length) {
      recordAlert({
        episodeId, shotId, shotNumber, source: IDENTITY_QC_SOURCE, level: 'error',
        message: `成片角色身份质检未通过：${failures.length} 处高置信漂移（${[...new Set(failures.flatMap((f) => f.reasons))].join('、')}）。该段已标记 fail，合成前请重出`,
        detail: JSON.stringify({ resultUrl, failures: failures.slice(0, 20), minor: minorHits.slice(0, 10) }).slice(0, 2000),
      })
    } else if (minorHits.length) {
      recordAlert({
        episodeId, shotId, shotNumber, source: IDENTITY_QC_SOURCE, level: 'warn',
        message: `成片角色身份质检发现 ${minorHits.length} 处待复核差异（未拦截）`,
        detail: JSON.stringify({ resultUrl, minor: minorHits.slice(0, 20) }).slice(0, 2000),
      })
    }
    return {
      ok: true,
      identityFail: failures.length > 0,
      alerts: failures.length + minorHits.length,
      minor: minorHits.length,
      frames: auditedFrames,
      degraded: auditedFrames === 0 || missingFrames > 0 || unconfirmedCount > 0,
      reason: [auditedFrames === 0 ? '没有可审核的实测帧' : '', unconfirmedCount > 0 ? `另有 ${unconfirmedCount} 帧处于切点未确认区间未完成逐镜身份复核（已完成高置信帧 ${auditedFrames} 帧）` : '', missingFrames > 0 ? `有 ${missingFrames} 帧未能抽取` : ''].filter(Boolean).join('；'),
    }
  } catch (e) {
    return { skipped: true, reason: String(e?.message || e), degraded: true }
  } finally {
    for (const f of tempFiles) { try { fs.unlinkSync(f) } catch { } }
  }
}
