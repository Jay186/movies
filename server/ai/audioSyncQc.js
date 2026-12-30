// 台词时间窗语音检测（音量启发式，只报不拦）。
// 能发现「该说未说 / 台词窗内接近静音」，不能替代 ASR 的字级音画对齐；
// 不做「台词窗外有声音」判据——环境音/配乐无法与人声可靠区分，避免误报。
import fs from 'node:fs'
import { runFfmpeg, resolveLocalAbsPath } from './qcRender.js'
import { parseDialogue } from './dialogue.js'
import { recordAlert } from './alerts.js'
import { videoDurationFromLog } from './semanticQcTimeline.js'

export const AUDIO_SYNC_QC_SOURCE = 'audioSyncQc'
const SPEECH_WINDOW_FLOOR_DB = -50

// ── ASR 接入点（暂未配置，不实现、不虚构默认服务）────────────────────────────
// 字级音画对齐依赖 ASR，启用前必须先具备真实配置：
//   ① ASR 服务地址与鉴权（供应商或自建，OpenAI 兼容或独立 ASR API）；
//   ② 模型与语言（中文/英文/中英混），且返回**词级时间戳**；
//   ③ 超时/重试与降级策略：ASR 不可用时只能回退到本文件的音量检测，不得标为「已对齐」。
// 接入方式：每个台词窗调一次 ASR（或全片一次后按窗切分），将识别文本与 line.text 对齐，
// 比较声明 [start,end] 与实际语音起止并给出偏移量（ms）。
// 验证条件：先备齐「正常对齐 / 未发声 / 明显错位」三类标注样本，测过误报率再定阈值；
// 未通过该验证前，ASR 结果只许 warn、不得阻断出片。

export async function qcDialogueAudioAfterRender({ resultUrl, absPath, episodeId, shotId, shotNumber, shots = [] } = {}) {
  try {
    const abs = absPath || resolveLocalAbsPath(resultUrl)
    if (!abs || !fs.existsSync(abs)) return { skipped: true, reason: '成片非本地文件' }
    const segmentStart = shots.length ? Math.min(...shots.map((s) => Number(s.start_time) || 0)) : 0
    const lines = []
    for (const shot of shots) {
      const dialogue = parseDialogue(shot.dialogue)
      if (!Array.isArray(dialogue)) continue
      for (const line of dialogue) {
        // dialogue.startTime/endTime 与 shots.start_time 同为**绝对时间轴**（实测：1-3=8.3s、
        // 1-4=11.6s），段内只需减去段首 start_time。若再叠加 shot.start_time 会把窗口
        // 推出片外（多镜段 checked=0 的假阴性）。
        const start = (Number(line.startTime) || 0) - segmentStart
        const end = (Number(line.endTime) || 0) - segmentStart
        if (String(line.text || '').trim() && end - start >= 0.2) lines.push({ shot, line, start, end })
      }
    }
    if (!lines.length) return { skipped: true, reason: '无台词时间窗可检' }
    let checked = 0
    let alerts = 0
    for (const { shot, line, start, end } of lines) {
      const log = await runFfmpeg(['-hide_banner', '-nostats', '-ss', Math.max(0, start).toFixed(2), '-to', end.toFixed(2), '-i', abs, '-af', 'volumedetect', '-vn', '-f', 'null', '-'])
      const mean = Number(log.match(/mean_volume:\s*(-?[\d.]+)\s*dB/)?.[1])
      if (!Number.isFinite(mean)) continue
      checked += 1
      if (mean >= SPEECH_WINDOW_FLOOR_DB) continue
      // ASR 接入点：配置就绪后在此追加「识别文本 vs line.text、实际语音起止 vs [start,end]」比对。
      alerts += 1
      recordAlert({
        episodeId, shotId: shot.id ?? shotId, shotNumber: shot.shot_number || shotNumber,
        source: AUDIO_SYNC_QC_SOURCE, level: 'warn',
        message: `镜 ${shot.shot_number || shotNumber} 台词「${String(line.text).slice(0, 24)}」声明 ${start.toFixed(1)}-${end.toFixed(1)}s 窗口平均音量 ${mean}dB，疑似该说未说或音画错位（音量启发式，非 ASR；阈值 ${SPEECH_WINDOW_FLOOR_DB}dB）`,
        detail: JSON.stringify({ resultUrl, start, end, mean, character: line.character || '' }).slice(0, 2000),
      })
    }
    return { ok: true, alerts, checked }
  } catch (e) {
    return { skipped: true, reason: String(e?.message || e) }
  }
}

// ── 尾部硬切检测（拼接裁剪把声音切断）──────────────────────────────────────
// 混合段（本地静帧/字卡 + 云端实拍）按计划帧数同时裁视频与音频（titleCardRender.concatRunsToMp4），
// 云端片段尾部仍在发声的台词/动作会被一刀切掉，而上面那套「声明窗口内有没有声音」的音量启发式
// 查不出来（段 591 实测：切点前一刻仍是 -15dB 人声，下一帧直接静音，质检判通过）。
// 判据：切点前 0.2s 平均电平 ≥ TAIL_LOUD_DB，且切点之后是数字静音（本地静帧/字卡用 anullsrc）。
// 分级：切点处有「声明到镜末的台词」且本段未声明配乐 → error（成片判 fail，合成门拒收）；
//       其余（配乐/环境声尾部）→ warn 待复核。音量分不开人声与环境声，所以只在结构化事实成立时升级。
export const AUDIO_TAIL_CUT_QC_SOURCE = 'audioTailCutQc'
const TAIL_WINDOW_SEC = 0.2
const TAIL_LOUD_DB = -35
const SILENCE_NOISE_DB = -60
const SILENCE_MIN_SEC = 0.12
const DECLARED_LINE_NEAR_SEC = 0.35

function parseSilencedetect(log) {
  const segs = []
  let cur = null
  for (const line of String(log || '').split(/\r?\n/)) {
    const s = line.match(/silence_start:\s*(-?[\d.]+)/)
    if (s) {
      if (cur) segs.push(cur)
      cur = { start: Number(s[1]), end: null }
      continue
    }
    const e = line.match(/silence_end:\s*(-?[\d.]+)/)
    if (e && cur) {
      cur.end = Number(e[1])
      segs.push(cur)
      cur = null
    }
  }
  if (cur) segs.push(cur)
  return segs
}

export async function qcAudioTailCutAfterRender({ resultUrl, absPath, episodeId, shotId, shotNumber, shots = [] } = {}) {
  try {
    const abs = absPath || resolveLocalAbsPath(resultUrl)
    if (!abs || !fs.existsSync(abs)) return { skipped: true, reason: '成片非本地文件' }
    const probe = await runFfmpeg(['-hide_banner', '-nostats', '-i', abs, '-af', `silencedetect=noise=${SILENCE_NOISE_DB}dB:d=${SILENCE_MIN_SEC}`, '-vn', '-f', 'null', '-'])
    const duration = videoDurationFromLog(probe)
    if (!duration) return { skipped: true, reason: '无法读取成片时长' }

    const silences = parseSilencedetect(probe)
    // 候选切点 = 静音段起点（拼接边界）+ 片尾（末段不是静音时）
    const candidates = silences.map((s) => s.start).filter((t) => Number.isFinite(t) && t >= TAIL_WINDOW_SEC)
      .map((t) => ({ t, atEof: false }))
    const lastSilence = silences.length ? silences[silences.length - 1] : null
    const endsSilent = Boolean(lastSilence) && (lastSilence.end === null || lastSilence.end >= duration - 0.05)
    if (!endsSilent) candidates.push({ t: duration, atEof: true })
    if (!candidates.length) return { ok: true, alerts: 0, checked: 0 }

    const segmentStart = shots.length ? Math.min(...shots.map((s) => Number(s.start_time) || 0)) : 0
    const declaredLineEnds = []
    let hasMusic = false
    for (const shot of shots) {
      if (String(shot.non_diegetic_music || shot.nonDiegeticMusic || '').trim()) hasMusic = true
      const dialogue = parseDialogue(shot.dialogue)
      if (!Array.isArray(dialogue)) continue
      for (const line of dialogue) {
        if (!String(line.text || '').trim()) continue
        const end = (Number(line.endTime) || 0) - segmentStart
        if (Number.isFinite(end)) declaredLineEnds.push({ end, shot, line })
      }
    }

    let checked = 0
    let alerts = 0
    let hardFail = false
    for (const { t, atEof } of candidates) {
      const from = Math.max(0, t - TAIL_WINDOW_SEC)
      const log = await runFfmpeg(['-hide_banner', '-nostats', '-ss', from.toFixed(3), '-to', t.toFixed(3), '-i', abs, '-af', 'volumedetect', '-vn', '-f', 'null', '-'])
      const mean = Number(log.match(/mean_volume:\s*(-?[\d.]+)\s*dB/)?.[1])
      if (!Number.isFinite(mean)) continue
      checked += 1
      if (mean < TAIL_LOUD_DB) continue
      const near = declaredLineEnds.find((d) => d.end >= t - DECLARED_LINE_NEAR_SEC && d.end <= t + 0.05)
      // 片尾不是拼接边界（模型自己的收尾）：只有「声明到片尾的台词」才值得报，
      // 否则普通段每条都会命中（实测 589/590 片尾环境声 -19/-17dB），纯噪音。
      if (atEof && !near) continue
      const level = near && !hasMusic ? 'error' : 'warn'
      if (level === 'error') hardFail = true
      alerts += 1
      recordAlert({
        episodeId, shotId: near?.shot?.id ?? shotId, shotNumber: near?.shot?.shot_number || shotNumber,
        source: AUDIO_TAIL_CUT_QC_SOURCE, level,
        message: `声音在 ${t.toFixed(2)}s 被硬切：切点前 ${TAIL_WINDOW_SEC}s 平均 ${mean}dB（≥${TAIL_LOUD_DB}dB），随后直接静音`
          + (near ? `；镜 ${near.shot.shot_number} 台词「${String(near.line.text).slice(0, 24)}」声明到 ${near.end.toFixed(2)}s 结束，疑似台词没说完就被剪` : '')
          + (hasMusic ? '（本段声明了配乐，尾部可能是配乐，判为待复核）' : ''),
        detail: JSON.stringify({ resultUrl, cutAt: t, meanDb: mean, declaredLineEnd: near?.end ?? null, hasMusic }).slice(0, 2000),
      })
    }
    return { ok: true, alerts, checked, hardFail }
  } catch (e) {
    return { skipped: true, reason: String(e?.message || e) }
  }
}
