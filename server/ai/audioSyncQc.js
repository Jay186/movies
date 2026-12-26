// 台词时间窗语音检测（音量启发式，只报不拦）。
// 能发现「该说未说 / 台词窗内接近静音」，不能替代 ASR 的字级音画对齐；
// 不做「台词窗外有声音」判据——环境音/配乐无法与人声可靠区分，避免误报。
import fs from 'node:fs'
import { runFfmpeg, resolveLocalAbsPath } from './qcRender.js'
import { parseDialogue } from './dialogue.js'
import { recordAlert } from './alerts.js'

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
