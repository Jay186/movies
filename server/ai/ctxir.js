// Context-IR 通道适配器（设计定稿 v2 §4.3）。
// 职责：双通道提交/轮询/超时/进度上报/内容键缓存/失败语义。不选引擎、不排任务、不写库、不碰镜级英文死列。
//
// 失败语义（§6）：ctxir 任何失败（提交失败/轮询失败/超时/空稿/超长/媒体上传失败）
// = 返回 { ok:false, reason }（编译层抛错 → 任务失败可重试），绝不回退 builtin 产物。
//
// 官方事实（不得偏离）：
//   RunningHub 通道 = submitModelTask('minimax/hailuo-h3/context-ir-multimodal',
//     { duration, ratio, prompt: brief, imageUrls, audioUrls }) → queryTaskRaw 轮询至 SUCCESS
//     → (results||[]).map(r=>r.text).join('\n')。
//   官方直连通道 = POST {base}/v2/h3_context_ir（model:'MiniMax-H3'，content 数组
//     text/image_url(role:reference_image)/audio_url(role:reference_audio)，媒体 base64 dataUrl）
//     → GET /v2/query/video_generation/{taskId} 轮询 → task.content.prompt + task.usage。
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { config } from '../config.js'
import { uploadsDir } from '../paths.js'
import { uploadsUrlToAbs } from './shared.js'
import { getEffectiveRunningHub } from '../modelConfig.js'
import { submitModelTask, queryTaskRaw, uploadMediaAsUrl } from './runninghub.js'
import { getStoryboardProvider } from '../storyboard/providers/index.js'

// 管线枚举（§5.1）：与引擎白名单同款 fail-loud 口径——未知值 400，不静默回落。
export const PIPELINE_VALUES = ['builtin', 'ctxir', 'sixseg']
export const DEFAULT_PIPELINE = 'builtin'

export function isKnownPipelineValue(value) {
  return PIPELINE_VALUES.includes(String(value || ''))
}

// 编译分流判据（§4.4 骨架同名函数）：params.pipeline === 'ctxir' 才走智能增强，
// 'sixseg' 走自写六段整稿管线（sixsegPrompt.js），其余一切值（含缺省）走 builtin。
export function isCtxirPipeline(params = {}) {
  return String(params?.pipeline || '') === 'ctxir'
}

// 可用性判定（§5.2 · 2026-11-24 修订）：只看本通道 Key 就绪，无独立总开关——
// 页面下拉即开关；能出片的机器必然已有视频通道 Key，智能增强因此默认可选。
// runninghub 通道：CTXIR_KEY 空 → 回退视频通道 Key（实验实证可用，runninghub.js 同款解析）。
// minimax 通道：只认 CTXIR_KEY（MINIMAX_KEY，与视频通道 Key 不是一个账号体系）。
function resolveCtxirKey() {
  const cfg = config.ctxir
  if (cfg.channel === 'minimax') return String(cfg.key || '').trim()
  return String(cfg.key || '').trim() || String(getEffectiveRunningHub()?.apiKey || '').trim()
}

export function isCtxirReady() {
  return !!resolveCtxirKey()
}

export function ctxirUnavailableReason() {
  if (!resolveCtxirKey()) return '通道 Key 未配置：需在后端配置视频通道 Key 或 CTXIR_KEY'
  return ''
}

// ── IR 稿字数关口（§6 F5：硬失败不裁剪）────────────────────────────────────
// 事实源与 builtin 同款：getStoryboardProvider('h3').capabilities.promptCharLimit
//（H3_PROMPT_CHAR_LIMIT env 可调）。IR 稿是带官方标签的结构稿（<Subject>/<Audio>/[Shot N]），
// 机械裁剪会打断标签结构——超限一律硬失败 + 告警（告警由调用方 recordAlert）。
export function irPromptCharLimit() {
  const cap = Number(getStoryboardProvider('h3')?.capabilities?.promptCharLimit) || 7000
  return Math.max(1000, cap)
}

// IR 稿合格性关口：空稿 / 超限都硬失败，错误信息人话（F2/F5 家族）。
export function assertIrPromptUsable(prompt, unitLabel = '') {
  const text = String(prompt || '')
  if (!text.trim()) {
    return { ok: false, reason: `${unitLabel}的智能增强稿为空（AI 理解服务未产出内容），任务失败可重试；若反复出现请切回标准编译` }
  }
  const limit = irPromptCharLimit()
  if (text.length > limit) {
    return { ok: false, reason: `${unitLabel}的智能增强稿 ${text.length} 字超出 ${limit} 字上限（结构稿标签不可机械裁剪），请拆段后重试` }
  }
  return { ok: true }
}

// 画幅归一：平台画幅串（如 '9:16 (Portrait Widescreen)'）→ Context-IR ratio（'9:16'）。
export function irRatioOf(aspectRatio) {
  const m = String(aspectRatio || '').match(/(\d+\s*:\s*\d+)/)
  return m ? m[1].replace(/\s+/g, '') : '9:16'
}

// ── 内容键缓存（§4.3 第 5 条）──────────────────────────────────────────────
// sha256(brief + 媒体 URL 清单 + duration + ratio + channel + SCHEMA_VERSION) → { prompt, usage }。
// 进程内 Map，重启清零（shotEnglish 三缓存同模式，属预期）。同内容重出（换引擎 A/B 同管线）零 IR 成本。
const contentCache = new Map()

function contentCacheKey({ brief, imageUrls, audioUrls, duration, ratio }) {
  const material = JSON.stringify({
    v: config.ctxir.schemaVersion,
    ch: config.ctxir.channel,
    d: Number(duration) || 0,
    r: String(ratio || ''),
    b: String(brief || ''),
    img: (Array.isArray(imageUrls) ? imageUrls : []).map((u) => String(u || '')),
    aud: (Array.isArray(audioUrls) ? audioUrls : []).map((u) => String(u || '')),
  })
  return crypto.createHash('sha256').update(material).digest('hex')
}

// ── 官方直连通道（minimax）────────────────────────────────────────────────
// 备用 base（官方文档：https://api.minimaxi.com）；401/1004（Key 归属不符）时换备用端点重试一次。
const MINIMAX_BACKUP_BASE = 'https://api.minimaxi.com'
const DATA_URL_MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp',
  '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.flac': 'audio/flac',
}

// 官方直连媒体以 base64 dataUrl 内嵌：/uploads 本地路径直接读盘；http(s) 下载后编码。
async function toDataUrl(source) {
  const s = String(source || '').trim()
  let abs = ''
  let buf = null
  if (s.startsWith('/uploads/') || s.startsWith('uploads/')) {
    abs = uploadsUrlToAbs(s, uploadsDir)
    if (!abs) throw new Error(`本地素材路径非法或不存在: ${s}`)
    buf = fs.readFileSync(abs)
  } else if (/^https?:\/\//i.test(s)) {
    const res = await fetch(s, { signal: AbortSignal.timeout(config.timeouts?.http?.upload || 60000) })
    if (!res.ok) throw new Error(`素材下载失败 HTTP ${res.status}: ${s}`)
    buf = Buffer.from(await res.arrayBuffer())
    abs = ''
  } else {
    const decoded = decodeURIComponent(s.split(/[?#]/)[0])
    const root = path.resolve(uploadsDir)
    abs = path.resolve(decoded)
    if (abs !== root && !abs.startsWith(root + path.sep)) {
      throw new Error(`拒绝读取 uploads 目录之外的本地路径: ${decoded}`)
    }
    buf = fs.readFileSync(abs)
  }
  const ext = path.extname(abs || s.split(/[?#]/)[0] || '').toLowerCase()
  const mime = DATA_URL_MIME[ext]
  if (!mime) throw new Error(`未知媒体类型，无法编码为 dataUrl: ${abs || s}`)
  return `data:${mime};base64,${buf.toString('base64')}`
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, options)
  const jr = await res.json().catch(() => ({}))
  return { http: res.status, jr }
}

async function submitMinimax({ brief, imageUrls, audioUrls, duration, ratio, apiKey }) {
  const contentItems = []
  for (const u of imageUrls) contentItems.push({ type: 'image_url', image_url: { url: await toDataUrl(u) }, role: 'reference_image' })
  for (const u of audioUrls) contentItems.push({ type: 'audio_url', audio_url: { url: await toDataUrl(u) }, role: 'reference_audio' })
  const body = {
    model: 'MiniMax-H3',
    content: [{ type: 'text', text: brief }, ...contentItems],
    duration: Math.round(Number(duration) || 0),
    ratio: String(ratio || '16:9'),
  }
  // 官方限制（platform.minimax.io）：请求体总大小 ≤ 64MB，大文件建议用公开 URL。
  // base64 内嵌膨胀约 4/3，多图大图可能超限——提交前预检 fail loud，给可操作的人话，
  // 而不是把问题丢给服务端 400（2013 invalid params 那种看不懂的错误）。
  const bodyBytes = Buffer.byteLength(JSON.stringify(body), 'utf8')
  if (bodyBytes > 60 * 1024 * 1024) {
    throw new Error(`素材总量约 ${(bodyBytes / 1048576).toFixed(0)}MB，超出官方 Context-IR 请求上限（64MB）。请减少参考图/音色，或把 CTXIR_CHANNEL 切到 runninghub（用公网 URL 传素材）`)
  }
  const bases = [config.ctxir.baseUrl]
  if (!bases.includes(MINIMAX_BACKUP_BASE)) bases.push(MINIMAX_BACKUP_BASE)
  let created = null
  let usedBase = bases[0]
  for (let i = 0; i < bases.length; i++) {
    const { http, jr } = await fetchJson(`${bases[i]}/v2/h3_context_ir`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(config.timeouts?.http?.generate || 300000),
    })
    if (jr?.task_id) { created = jr; usedBase = bases[i]; break }
    const msg = jr?.error?.message || jr?.base?.error?.message || JSON.stringify(jr).slice(0, 300)
    // 401 / 1004（Key 归属不符）→ 换备用官方端点再试一次（实验留痕同款行为）
    if (String(http) !== '401' && !/1004/.test(msg)) {
      throw new Error(`AI 理解服务提交失败（HTTP ${http}）：${msg}`)
    }
    if (i === bases.length - 1) {
      throw new Error(`AI 理解服务提交失败（HTTP ${http}）：${msg}`)
    }
  }
  // 轮询必须跟着提交成功的端点走（Key 归属哪个平台，查询就在哪个平台）。
  return { taskId: String(created.task_id), base: usedBase }
}

async function pollMinimax({ taskId, apiKey, base, updateProgress, timeoutMs, pollIntervalMs }) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    const waitedSec = Math.round((Date.now() - startedAt) / 1000)
    updateProgress?.({ phase: `AI 理解上下文中…（已等 ${waitedSec}s）` })
    const { http, jr } = await fetchJson(`${base}/v2/query/video_generation/${encodeURIComponent(taskId)}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(30000),
    })
    // 鉴权类错误不可自愈：立即失败给可操作人话，不空转烧完超时预算。
    if (http === 401 || http === 403) {
      throw new Error(`AI 理解服务查询鉴权失败（HTTP ${http}）：${jr?.error?.message || '请检查 CTXIR_KEY 与 CTXIR_BASE_URL 是否属于同一平台'}`)
    }
    const task = jr?.task || {}
    const status = String(task.status || '').toLowerCase()
    if (status === 'succeeded') {
      const prompt = String(task?.content?.prompt || '')
      return { prompt, usage: task?.usage || null }
    }
    if (status === 'failed' || status === 'cancelled') {
      const msg = task?.fail_reason || task?.failure_reason || jr?.error?.message || JSON.stringify(jr).slice(0, 300)
      throw new Error(`AI 理解服务任务${status === 'cancelled' ? '被取消' : '失败'}：${msg}`)
    }
    await new Promise((r) => setTimeout(r, pollIntervalMs))
  }
  throw new Error(`AI 理解超时（${Math.round(timeoutMs / 1000)}s 预算用尽，任务 ${taskId} 可能在后台仍会完成，可凭该 ID 人工对账取稿）`)
}

// ── RunningHub 模型 API 通道（默认）───────────────────────────────────────
async function submitRunningHub({ brief, imageUrls, audioUrls, duration, ratio, apiKey, deps }) {
  // 素材必须公网 URL：逐个过 uploadMediaAsUrl（带缓存池，本地 /uploads 路径自动公网化）。
  // 任一上传失败 = F6（素材不进 IR = 理解残缺，不可放行）→ 抛错给 runContextIr 转 ok:false。
  const pubImages = []
  for (const u of imageUrls) pubImages.push(await deps.uploadMediaAsUrl(u))
  const pubAudios = []
  for (const u of audioUrls) pubAudios.push(await deps.uploadMediaAsUrl(u))
  const taskId = await deps.submitModelTask(config.ctxir.model, {
    duration: String(Math.round(Number(duration) || 0)),
    ratio: String(ratio || '16:9'),
    prompt: brief,
    imageUrls: pubImages,
    audioUrls: pubAudios,
  }, { apiKey })
  return String(taskId)
}

async function pollRunningHub({ taskId, apiKey, updateProgress, timeoutMs, pollIntervalMs, deps }) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    const waitedSec = Math.round((Date.now() - startedAt) / 1000)
    updateProgress?.({ phase: `AI 理解上下文中…（已等 ${waitedSec}s）` })
    const out = await deps.queryTaskRaw(taskId, { apiKey })
    const status = out?.status
    if (status === 'SUCCESS') {
      const prompt = (Array.isArray(out.results) ? out.results : []).map((r) => r?.text || '').filter(Boolean).join('\n')
      return { prompt, usage: out?.usage || null }
    }
    if (status === 'FAILED') {
      const msg = JSON.stringify(out.failedReason || out || {}).slice(0, 400)
      throw new Error(`AI 理解服务任务失败：${msg}`)
    }
    await new Promise((r) => setTimeout(r, pollIntervalMs))
  }
  throw new Error(`AI 理解超时（${Math.round(timeoutMs / 1000)}s 预算用尽，任务 ${taskId} 可能在后台仍会完成，可凭该 ID 人工对账取稿）`)
}

/**
 * 运行 Context-IR：中文简报 + 参考素材 → 官方英文结构稿（IR 稿）。
 *
 * @param {object} input
 * @param {string} input.brief          中文简报（ctxirBrief.js 产物）
 * @param {string[]} input.imageUrls    参考图清单（与工作流 refs 槽位同集合同序）
 * @param {string[]} input.audioUrls    参考音频清单（与工作流音色槽同集合同序）
 * @param {number} input.duration       时长（整数秒 4-15）
 * @param {string} input.ratio          画幅（'9:16' 形态）
 * @param {(u: object) => void} [input.updateProgress]  编译卡进度通道（每轮轮询上报 phase）
 * @param {object} [input._deps]        依赖注入（验证脚本 mock 用；缺省走真实通道）
 * @returns {Promise<{ok:true, prompt:string, irTaskId:string, usage:object|null, cached?:boolean}
 *                   |{ok:false, reason:string}>}
 */
export async function runContextIr({ brief, imageUrls = [], audioUrls = [], duration, ratio, updateProgress = () => {}, _deps = {} } = {}) {
  const deps = {
    submitModelTask: _deps.submitModelTask || submitModelTask,
    queryTaskRaw: _deps.queryTaskRaw || queryTaskRaw,
    uploadMediaAsUrl: _deps.uploadMediaAsUrl || uploadMediaAsUrl,
  }
  const cfg = config.ctxir
  // 缓存命中（F7）：零 IR 成本直接返回
  const cacheKey = contentCacheKey({ brief, imageUrls, audioUrls, duration, ratio })
  const cached = contentCache.get(cacheKey)
  if (cached) {
    return { ok: true, prompt: cached.prompt, irTaskId: cached.irTaskId, usage: cached.usage, cached: true }
  }
  const apiKey = resolveCtxirKey()
  try {
    const startedAt = Date.now()
    let taskId
    let minimaxBase = cfg.baseUrl
    if (cfg.channel === 'minimax') {
      const submitted = await submitMinimax({ brief, imageUrls, audioUrls, duration, ratio, apiKey })
      taskId = submitted.taskId
      minimaxBase = submitted.base
    } else {
      taskId = await submitRunningHub({ brief, imageUrls, audioUrls, duration, ratio, apiKey, deps })
    }
    const poll = cfg.channel === 'minimax'
      ? pollMinimax({ taskId, apiKey, base: minimaxBase, updateProgress, timeoutMs: cfg.timeoutMs, pollIntervalMs: cfg.pollIntervalMs })
      : pollRunningHub({ taskId, apiKey, updateProgress, timeoutMs: cfg.timeoutMs, pollIntervalMs: cfg.pollIntervalMs, deps })
    const { prompt, usage } = await poll
    const gate = assertIrPromptUsable(prompt)
    if (!gate.ok) return { ok: false, reason: gate.reason }
    const irTaskId = String(taskId || '')
    contentCache.set(cacheKey, { prompt, irTaskId, usage })
    console.log(`[ctxir] IR 稿完成：通道=${cfg.channel} 任务=${irTaskId} 用时 ${Math.round((Date.now() - startedAt) / 1000)}s 稿长 ${prompt.length} 字 usage=${JSON.stringify(usage || {}).slice(0, 200)}`)
    return { ok: true, prompt, irTaskId, usage }
  } catch (e) {
    // 失败语义（§4.3 第 6 条）：人话 reason，编译层抛错 → 任务失败可重试，绝不回退 builtin 产物
    const reason = String(e?.message || e) || 'AI 理解服务暂时不可用'
    console.warn(`[ctxir] 失败（通道=${cfg.channel}）: ${reason}`)
    return { ok: false, reason: `AI 理解服务暂时不可用，请稍后重试，或切回标准编译：${reason}` }
  }
}

// 测试辅助：清空内容键缓存（仅验证脚本使用）。
export function clearCtxirContentCacheForTest() {
  contentCache.clear()
}
