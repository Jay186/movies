import { config } from '../config.js'
import { UPLOADS_URL_SLASH, UPLOADS_PREFIX_RE, uploadsUrl, uploadsDir, uploadRelName } from '../paths.js'
import { logAiCall } from './aiLog.js'
import { insecureDownload } from './runninghub.js'
import { openaiRoot, openaiImagesGenerationsUrl, openaiImagesEditsUrl } from './openaiUrl.js'
import { mimeFromExt, netErrMsg } from './shared.js'
import undiciPkg from 'undici'
const { fetch: undiciFetch, EnvHttpProxyAgent, FormData: UndiciFormData } = undiciPkg
import fs from 'node:fs'
import path from 'node:path'

import { shrinkRefImage } from './refImage.js'

let ziklDispatcher = null
function getZiklDispatcher() {
  if (!ziklDispatcher) {
    const explicit = config.image.zikl.proxy
    const connectTimeoutMs = config.image.zikl.connectTimeoutMs
    ziklDispatcher = explicit === 'direct'
      ? new EnvHttpProxyAgent({ connect: { timeout: connectTimeoutMs } })
      : new EnvHttpProxyAgent({ httpProxy: explicit, httpsProxy: explicit, connect: { timeout: connectTimeoutMs } })
    console.log(`[ziklImage] dispatcher = ${explicit === 'direct' ? '环境变量自适应' : explicit}, connectTimeout = ${connectTimeoutMs}ms`)
  }
  return ziklDispatcher
}

// 直连兜底通道：仅当代理通道因连接类错误耗尽重试时启用（见 fetchWithRetry）。
// 历史 ai_calls 里 CONNECT_TIMEOUT / ECONNRESET 长期高位（本地代理间歇性抽风），
// 而上游 img.zikl.dev 直连可达——多试一次直连的收益远大于整条生成流中断返错。
let directDispatcher = null
function getDirectDispatcher() {
  if (!directDispatcher) {
    directDispatcher = new undiciPkg.Agent({ connect: { timeout: config.image.zikl.connectTimeoutMs } })
  }
  return directDispatcher
}

// 连接类错误判定：只看 cause 里的 code（fetch 系错误 message 统一是 "fetch failed"）
function isConnectError(e) {
  return /UND_ERR_CONNECT_TIMEOUT|ECONNRESET|ECONNREFUSED|UND_ERR_SOCKET|UND_ERR_CONNECT_FAILED/.test(
    String(e?.cause?.code || e?.cause?.message || '')
  )
}

async function fetchWithRetry(url, init, { timeoutMs = config.timeouts.http.generate, attempts = 3, backoff = [1500, 4000] } = {}) {
  let res = null
  let lastErr = null
  for (let attempt = 0; attempt < attempts; attempt++) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const r = await undiciFetch(url, { ...init, signal: controller.signal, dispatcher: getZiklDispatcher() })
      // 499（网关判定客户端在请求完成前断开）是本地代理链路的瞬时故障，非语义错误
      // （2026-10-19 场景图生成 6.3s 即返回 client_canceled 实锤，同任务此前 48s 成功）：
      // 非末次尝试走重试；末次才原样返回，保住网关错误体给前端展示
      if (r.ok || (r.status < 500 && (r.status !== 499 || attempt === attempts - 1))) {
        res = r
        clearTimeout(timer)
        break
      }
      lastErr = new Error(`HTTP ${r.status}`)
    } catch (e) {
      lastErr = e
      if (e.name === 'AbortError') {
        clearTimeout(timer)
        break
      }
    } finally {
      clearTimeout(timer)
    }
    if (attempt < attempts - 1) {
      console.warn(`[ziklImage] 请求第 ${attempt + 1} 次失败，${backoff[attempt]}ms 后重试:`, lastErr?.message)
      await new Promise((r) => setTimeout(r, backoff[attempt]))
    }
  }
  if (!res && lastErr && isConnectError(lastErr)) {
    console.warn('[ziklImage] 代理通道连接失败，降级直连再试 1 次')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const r = await undiciFetch(url, { ...init, signal: controller.signal, dispatcher: getDirectDispatcher() })
      if (r.ok || r.status < 500) {
        return r
      }
    } catch (e) {
      console.warn('[ziklImage] 直连兜底也失败:', e?.cause?.code || e?.message)
    } finally {
      clearTimeout(timer)
    }
  }
  if (!res) {
    throw lastErr?.name === 'AbortError'
      ? new Error(`请求超时(${Math.round(timeoutMs / 1000)}s)`)
      : (lastErr || new Error('请求失败'))
  }
  return res
}

// 429 限流退避通道：包在 fetchWithRetry 之外（连接类重试归 fetchWithRetry，语义类 429 归这里）。
// 网关限流是「稍等再来」的瞬时态，立即把失败抛给前端等于让用户手点重试；
// 退避等待的额度成本为零（同一张图没生成成功不重复扣费）。Retry-After 头优先，封顶防久挂。
async function fetchWithRateLimit(url, init, { timeoutMs } = {}) {
  const maxRetries = Math.max(0, Number(config.image.rateLimitRetries) || 0)
  const baseMs = Math.max(500, Number(config.image.rateLimitBackoffMs) || 3000)
  const maxWaitMs = Math.max(baseMs, Number(config.image.rateLimitMaxWaitMs) || 30000)
  let res = null
  for (let attempt = 0; ; attempt++) {
    res = await fetchWithRetry(url, init, { timeoutMs })
    if (res.ok || res.status !== 429 || attempt >= maxRetries) return res
    const retryAfterSec = Number(res.headers?.get?.('retry-after')) || 0
    const waitMs = retryAfterSec > 0
      ? Math.min(retryAfterSec * 1000, maxWaitMs)
      : Math.min(baseMs * 2 ** attempt, maxWaitMs)
    console.warn(`[ziklImage] 生图被限流（HTTP 429），${Math.round(waitMs / 1000)}s 后退避重试 ${attempt + 1}/${maxRetries}`)
    await new Promise((r) => setTimeout(r, waitMs))
  }
}

async function shrinkRef(ref) {
  if (!ref?.buffer) return ref
  const out = await shrinkRefImage(ref.buffer, 'zikl', ref.filename, ref.mimeType)
  return { ...ref, ...out }
}

// 运行时凭据解析：apiKey / baseURL / model 一律由调用方（AI 模型配置生效值）传入；
// 不再回退 .env——缺省即视为未配置，由下方 !apiKey 分支给出可读错误。
// size / proxy 属请求与网络参数（非凭据），仍走 config。
function runtimeCredentials(options = {}) {
  const cfg = config.image.zikl
  return {
    apiKey: options.apiKey || '',
    baseURL: options.baseURL || '',
    model: options.model || '',
    size: options.size || cfg.size,
  }
}

// ── 图生图双协议 ──────────────────────────────────────────────────────────
// OpenAI 兼容聚合站普遍实现 multipart /v1/images/edits；百炼兼容层只有
// /v1/images/generations（JSON + image 扩展字段，官方明确不支持 edits 与 multipart）。
// auto = 先走 edits，404（无此路由）时改走 inline 并按 baseURL 记忆，后续直接走对的路。
const inlineProtocolByBaseUrl = new Map()

function isInlineProtocol(baseURL) {
  const p = config.image.zikl.protocol
  if (p === 'inline') return true
  if (p === 'edits') return false
  return inlineProtocolByBaseUrl.get(baseURL) === true
}

// 百炼只认 512x512~2048x2048 的 WxH 或 auto；本仓库实际出现的尺寸方言只有 '1K' 与 '1:1'
//（.env 的 ZIKL_IMAGE_SIZE、generate-image.js 的调用点），WxH 原样透传。
function normalizeInlineSize(raw) {
  const s = String(raw || '').trim()
  if (s === '1K' || s === '1:1') return '1024x1024'
  if (/^\d+x\d+$/.test(s) || s === 'auto') return s
  return 'auto'
}

// 百炼 image 字段：string 或 string[]，公网 URL 或 data:{MIME};base64,...（本地图走后者）
function toInlineImage(ref) {
  return `data:${ref.mimeType || 'image/png'};base64,${ref.buffer.toString('base64')}`
}

// ── Gemini 原生协议（:generateContent）────────────────────────────────────
// 部分生图模型只认 Gemini 原生接口，不认 OpenAI /v1/images/*（网关回 404 Images API is not supported）。
// 不做跨请求协议记忆（换 Key 后旧记忆会把别的模型错送进 Gemini）；每次收到明确信号才试一次 Gemini，
// 若 Gemini 回「分组不是 gemini」（误判）则回退原 OpenAI 请求——无状态残留，换 Key 天然安全。
const isGeminiImagesUnsupported = (text) => /Images API is not supported/i.test(String(text || ''))
const isNotGeminiGroup = (errMsg) => /platform is not gemini/i.test(String(errMsg || ''))

// 平台尺寸方言（'1536x1024' / '1:1' / '1K'）→ Gemini imageConfig（固定 1K 档，比例按宽高约分）
function toGeminiImageConfig(raw) {
  const s = String(raw || '').trim()
  const m = s.match(/^(\d+)x(\d+)$/i)
  const cfg = { imageSize: '1K' }
  if (m) {
    const gcd = (x, y) => (y ? gcd(y, x % y) : x)
    const a = Number(m[1])
    const b = Number(m[2])
    const d = gcd(a, b)
    cfg.aspectRatio = `${a / d}:${b / d}`
  } else if (/^\d+:\d+$/.test(s)) {
    cfg.aspectRatio = s
  }
  return cfg
}

async function geminiGenerateImage({ apiKey, baseURL, model, prompt, refs = [], size, filename, timeoutMs = 300000, ctx = {}, label = '生图', startedAt = Date.now() }) {
  const parts = refs.map((ref) => ({
    inlineData: { mimeType: ref.mimeType || 'image/png', data: ref.buffer.toString('base64') },
  }))
  parts.push({ text: String(prompt) })
  const body = {
    contents: [{ role: 'user', parts }],
    generationConfig: { imageConfig: toGeminiImageConfig(size) },
  }
  const url = `${openaiRoot(baseURL)}/v1beta/models/${encodeURIComponent(model)}:generateContent`

  let res
  try {
    res = await fetchWithRateLimit(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
    }, { timeoutMs })
  } catch (e) {
    const msg = netErrMsg(e)
    logAiCall({ kind: 'image', model, episodeId: ctx.episodeId, task: ctx.task || 'image-gemini', prompt: String(prompt), latencyMs: Date.now() - startedAt, success: false, errorFamily: /超时/.test(msg) ? 'timeout' : 'unknown', errorMsg: msg })
    return { success: false, error: msg }
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => '')
    const family = res.status === 401 || res.status === 403 ? 'auth'
      : res.status === 429 ? 'rate_limit'
      : res.status >= 500 ? 'server'
      : 'content'
    const msg = `${label}失败 (HTTP ${res.status})${errText ? ': ' + errText.slice(0, 300) : ''}`
    logAiCall({ kind: 'image', model, episodeId: ctx.episodeId, task: ctx.task || 'image-gemini', prompt: String(prompt), latencyMs: Date.now() - startedAt, success: false, errorFamily: family, errorMsg: msg })
    return { success: false, error: msg }
  }

  let data
  try {
    data = await res.json()
  } catch (e) {
    const msg = `${label}返回解析失败: ${e.message}`
    logAiCall({ kind: 'image', model, episodeId: ctx.episodeId, task: ctx.task || 'image-gemini', prompt: String(prompt), latencyMs: Date.now() - startedAt, success: false, errorFamily: 'content', errorMsg: msg })
    return { success: false, error: msg }
  }

  const cand = Array.isArray(data?.candidates) ? data.candidates[0] : null
  const candParts = cand?.content?.parts || []
  const imgPart = candParts.find((p) => p?.inlineData?.data)
  if (!imgPart) {
    const textNote = candParts.filter((p) => p?.text).map((p) => p.text).join(' ').slice(0, 200)
    const msg = `${label}返回缺少图片数据${cand?.finishReason ? `（finishReason=${cand.finishReason}）` : ''}${textNote ? `：${textNote}` : ''}`
    logAiCall({ kind: 'image', model, episodeId: ctx.episodeId, task: ctx.task || 'image-gemini', prompt: String(prompt), latencyMs: Date.now() - startedAt, success: false, errorFamily: 'content', errorMsg: msg })
    return { success: false, error: msg }
  }

  // 扩展名跟随实际返回 mimeType（Gemini 常回 image/jpeg），避免 .png 文件装 JPEG
  const mime = imgPart.inlineData.mimeType || 'image/png'
  const ext = mime.includes('jpeg') ? '.jpg' : mime.includes('webp') ? '.webp' : '.png'
  const baseName = (uploadRelName(filename) || `zikl_${Date.now()}.png`).replace(/\.[a-z0-9]+$/i, '')
  const outName = baseName + ext
  try {
    const abs = path.join(uploadsDir, outName)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, Buffer.from(imgPart.inlineData.data, 'base64'))
  } catch (e) {
    const msg = `图片落盘失败: ${e.message}`
    logAiCall({ kind: 'image', model, episodeId: ctx.episodeId, task: ctx.task || 'image-gemini', prompt: String(prompt), latencyMs: Date.now() - startedAt, success: false, errorFamily: 'unknown', errorMsg: msg })
    return { success: false, error: msg }
  }

  logAiCall({ kind: 'image', model, episodeId: ctx.episodeId, task: ctx.task || 'image-gemini', prompt: String(prompt), latencyMs: Date.now() - startedAt, success: true })
  return { success: true, url: `${uploadsUrl(outName)}` }
}

// 任务级总时长护栏（2026-10-30 治挂死占锁）：单次 HTTP 请求有超时（timeoutMs），
// 但「响应体读取 + 整体流程」没有——实测响应体卡死会让一次出图无限挂起，
// 占住服务端防重锁（IMAGE_JOB_STALE_MS 30 分钟），用户落入「前端已放弃、
// 服务端锁未放」的死区（刷新丢状态、重出 409，两头堵）。这里给整个任务
// 加总时长上限（默认 7 分钟），到点强制失败 → 调用方 finally 释放防重锁，可立即重试。
function withJobDeadline(run, options, label) {
  const deadlineMs = Number(options?.jobTimeoutMs) || 420000
  let timer
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}超时（${Math.round(deadlineMs / 1000)}s），任务已终止，请重试`)), deadlineMs)
  })
  return Promise.race([
    Promise.resolve().then(run).finally(() => clearTimeout(timer)),
    deadline,
  ])
}

export async function ziklGenerateImage(prompt, options = {}) {
  return withJobDeadline(() => ziklGenerateImageImpl(prompt, options), options, '生图')
}

async function ziklGenerateImageImpl(prompt, options = {}) {
  const { apiKey, baseURL, model: defaultModel, size: defaultSize } = runtimeCredentials(options)
  const startedAt = Date.now()
  const ctx = options.usageContext || {}

  if (!apiKey) {
    return { success: false, error: '生图账号 API Key 未配置，请在「AI 模型配置」中设置' }
  }
  if (!prompt || !String(prompt).trim()) {
    return { success: false, error: 'prompt 必填' }
  }

  const rawSize = options.size || defaultSize || '1K'
  const body = {
    model: options.model || defaultModel,
    prompt: String(prompt),
    n: options.n || 1,
    response_format: 'b64_json',
    // 已确认走 inline 协议的地址（百炼）只认 WxH/auto；其余地址保持原方言不动
    size: isInlineProtocol(baseURL) ? normalizeInlineSize(rawSize) : rawSize,
  }
  if (options.quality) body.quality = options.quality

  const timeoutMs = options.timeoutMs || 300000
  const sendT2I = () => fetchWithRateLimit(openaiImagesGenerationsUrl(baseURL), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(body),
  }, { timeoutMs })

  // 空响应有界重试：HTTP 200 但 data 无图片是网关瞬时态，仅此一种情况自动重试；
  // 网络错误 / HTTP 错误 / 解析失败语义不同，维持原有即时返回。
  const maxAttempts = 1 + Math.max(0, Number(config.image.emptyDataRetries) || 0)
  let item = null
  let emptyExcerpt = ''
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1) {
      console.warn(`[ziklImage] 生图返回缺少图片数据，自动重试 ${attempt - 1}/${maxAttempts - 1}`)
      await new Promise((r) => setTimeout(r, 2000))
    }
    let res
    try {
      res = await sendT2I()
    } catch (e) {
      const msg = netErrMsg(e)
      logAiCall({
        kind: 'image', model: body.model, episodeId: ctx.episodeId, task: ctx.task || 'image', prompt: body.prompt,
        latencyMs: Date.now() - startedAt, success: false, errorFamily: /超时/.test(msg) ? 'timeout' : 'unknown', errorMsg: msg,
      })
      return { success: false, error: msg }
    }

    if (!res.ok) {
      // 协议未知且尺寸是 relay 方言（'1K'/'1:1'）时，400 可能是对方只认 WxH：
      // 换归一后的尺寸重发一次，成功则记住该地址走 inline。仅在失败时发生，relay 正常路径不受影响。
      const normalized = normalizeInlineSize(rawSize)
      if (res.status === 400 && config.image.zikl.protocol === 'auto'
        && !inlineProtocolByBaseUrl.has(baseURL) && normalized !== rawSize) {
        await res.text().catch(() => '')
        body.size = normalized
        const retry = await sendT2I().catch(() => null)
        if (retry?.ok) inlineProtocolByBaseUrl.set(baseURL, true)
        if (retry) res = retry
      }
    }
    if (!res.ok) {
      if (res.status === 404) {
        const head = await res.clone().text().catch(() => '')
        if (isGeminiImagesUnsupported(head)) {
          console.warn('[ziklImage] Images API 不支持该模型，尝试 Gemini 原生接口（文生图）')
          const g = await geminiGenerateImage({ apiKey, baseURL, model: body.model, prompt: body.prompt, size: rawSize, filename: options.filename, timeoutMs, ctx, label: '生图', startedAt })
          if (g.success || !isNotGeminiGroup(g.error)) return g
          const retry = await sendT2I().catch(() => null)
          if (retry) res = retry
        }
      }
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      const family = res.status === 401 || res.status === 403 ? 'auth'
        : res.status === 429 ? 'rate_limit'
        : res.status >= 500 ? 'server'
        : 'content'
      const msg = `生图失败 (HTTP ${res.status})${errText ? ': ' + errText.slice(0, 300) : ''}`
      logAiCall({
        kind: 'image', model: body.model, episodeId: ctx.episodeId, task: ctx.task || 'image', prompt: body.prompt,
        latencyMs: Date.now() - startedAt, success: false, errorFamily: family, errorMsg: msg,
      })
      return { success: false, error: msg }
    }

    let data
    try {
      data = await res.json()
    } catch (e) {
      const msg = `生图返回解析失败: ${e.message}`
      logAiCall({ kind: 'image', model: body.model, episodeId: ctx.episodeId, task: ctx.task || 'image', prompt: body.prompt, latencyMs: Date.now() - startedAt, success: false, errorFamily: 'content', errorMsg: msg })
      return { success: false, error: msg }
    }

    const items = Array.isArray(data?.data) ? data.data : []
    const candidate = items[0]
    if (candidate && (candidate.b64_json || candidate.url)) { item = candidate; break }
    // 摘要落日志：空响应排障全靠它（此前只记一句「缺少图片数据」，无法分辨是空 data 还是缺字段）
    emptyExcerpt = JSON.stringify(data ?? null)?.slice(0, 300) || ''
  }
  if (!item) {
    const retried = maxAttempts > 1 ? `（已自动重试 ${maxAttempts - 1} 次）` : ''
    const msg = `生图返回缺少图片数据${retried}${emptyExcerpt ? `，返回体摘要: ${emptyExcerpt}` : ''}`
    logAiCall({ kind: 'image', model: body.model, episodeId: ctx.episodeId, task: ctx.task || 'image', prompt: body.prompt, latencyMs: Date.now() - startedAt, success: false, errorFamily: 'content', errorMsg: msg })
    return { success: false, error: msg }
  }

  // 相对名可含子目录（资产图分目录落盘）；清洗失败回落默认名
  const filename = uploadRelName(options.filename) || `zikl_${Date.now()}.png`

  try {
    const buf = item.b64_json ? Buffer.from(item.b64_json, 'base64') : await insecureDownload(item.url)
    const abs = path.join(uploadsDir, filename)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, buf)
  } catch (e) {
    const msg = `图片落盘失败: ${e.message}`
    logAiCall({ kind: 'image', model: body.model, episodeId: ctx.episodeId, task: ctx.task || 'image', prompt: body.prompt, latencyMs: Date.now() - startedAt, success: false, errorFamily: 'unknown', errorMsg: msg })
    return { success: false, error: msg }
  }

  logAiCall({ kind: 'image', model: body.model, episodeId: ctx.episodeId, task: ctx.task || 'image', prompt: body.prompt, latencyMs: Date.now() - startedAt, success: true })
  return { success: true, url: `${uploadsUrl(filename)}`, width: item.width, height: item.height }
}

async function resolveImageBuffer(source) {
  const s = String(source)
  const base64Match = s.match(/^data:(image)\/([\w+.-]+);base64,(.+)$/i)
  if (base64Match) {
    const kind = base64Match[1].toLowerCase()
    const ext0 = base64Match[2].toLowerCase()
    const ext = ext0 === 'jpeg' ? 'jpg' : ext0
    return {
      buffer: Buffer.from(base64Match[3], 'base64'),
      filename: `ref.${ext}`,
      mimeType: `${kind}/${ext0}`,
    }
  }

  if (/^https?:\/\//i.test(s)) {
    const buffer = await insecureDownload(s)
    const filename = s.split('/').pop()?.split('?')[0] || 'ref.png'
    return { buffer, filename, mimeType: mimeFromExt(filename) }
  }

  if (s.startsWith(UPLOADS_URL_SLASH)) {
    const relPath = decodeURIComponent(s.split(/[?#]/)[0]).replace(UPLOADS_PREFIX_RE, '')
    const filename = path.basename(relPath)
    const buffer = fs.readFileSync(path.join(uploadsDir, relPath))
    return { buffer, filename, mimeType: mimeFromExt(filename) }
  }

  const decoded = decodeURIComponent(s.split(/[?#]/)[0])
  const buffer = fs.readFileSync(decoded)
  const basename = path.basename(decoded)
  return { buffer, filename: basename, mimeType: mimeFromExt(basename) }
}

export async function ziklEditImage(images, prompt, options = {}) {
  return withJobDeadline(() => ziklEditImageImpl(images, prompt, options), options, '图生图')
}

async function ziklEditImageImpl(images, prompt, options = {}) {
  const { apiKey, baseURL, model: defaultModel } = runtimeCredentials(options)
  const startedAt = Date.now()
  const ctx = options.usageContext || {}

  if (!apiKey) return { success: false, error: '生图账号 API Key 未配置，请在「AI 模型配置」中设置' }
  if (!Array.isArray(images) || !images.length) return { success: false, error: '图生图缺少参考图' }
  if (!prompt || !String(prompt).trim()) return { success: false, error: 'prompt 必填' }

  let refs
  try {
    refs = await Promise.all((await Promise.all(images.map(resolveImageBuffer))).map(shrinkRef))
  } catch (e) {
    const msg = `参考图读取失败: ${e.message}`
    logAiCall({ kind: 'image', model: options.model || defaultModel, episodeId: ctx.episodeId, task: ctx.task || 'image-edit', prompt: String(prompt), latencyMs: Date.now() - startedAt, success: false, errorFamily: 'content', errorMsg: msg })
    return { success: false, error: msg }
  }

  const model = options.model || defaultModel
  // FormData 每次请求重建：空响应重试时 body 不复用，避免流式 body 被消费的隐患
  const buildFormData = () => {
    const fd = new UndiciFormData()
    fd.append('model', model)
    fd.append('prompt', String(prompt))
    fd.append('n', String(options.n || 1))
    fd.append('response_format', 'b64_json')
    if (options.size) fd.append('size', options.size)
    if (options.quality) fd.append('quality', options.quality)
    const imageField = refs.length === 1 ? 'image' : 'image[]'
    for (const ref of refs) {
      fd.append(imageField, new Blob([ref.buffer], { type: ref.mimeType }), ref.filename)
    }
    return fd
  }

  const timeoutMs = options.timeoutMs || 300000
  const sendMultipartEdit = () => fetchWithRateLimit(openaiImagesEditsUrl(baseURL), {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: buildFormData(),
  }, { timeoutMs })

  // inline 协议（百炼）：JSON 走 /v1/images/generations，参考图放 image 字段；
  // 不带 response_format——对方忽略 b64_json、固定回 url，由下方 item.url 分支下载落盘。
  const buildInlineBody = () => ({
    model,
    prompt: String(prompt),
    n: Number(options.n || 1),
    size: normalizeInlineSize(options.size),
    image: refs.length === 1 ? toInlineImage(refs[0]) : refs.map(toInlineImage),
  })
  const sendEdit = () => isInlineProtocol(baseURL)
    ? fetchWithRateLimit(openaiImagesGenerationsUrl(baseURL), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(buildInlineBody()),
    }, { timeoutMs })
    : sendMultipartEdit()

  // 空响应有界重试：HTTP 200 但 data 无图片是网关瞬时态（2026-10-08 三连发实锤），
  // 仅此一种情况自动重试；网络错误 / HTTP 错误 / 解析失败语义不同，维持原有即时返回。
  const maxAttempts = 1 + Math.max(0, Number(config.image.emptyDataRetries) || 0)
  let item = null
  let emptyExcerpt = ''
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1) {
      console.warn(`[ziklImage] 图生图返回缺少图片数据，自动重试 ${attempt - 1}/${maxAttempts - 1}`)
      await new Promise((r) => setTimeout(r, 2000))
    }
    let res
    try {
      res = await sendEdit()
      if (res.status === 404) {
        const errText = await res.clone().text().catch(() => '')
        if (isGeminiImagesUnsupported(errText)) {
          console.warn('[ziklImage] Images API 不支持该模型，尝试 Gemini 原生接口（图生图）')
          const g = await geminiGenerateImage({ apiKey, baseURL, model, prompt: String(prompt), refs, size: options.size, filename: options.filename, timeoutMs, ctx, label: '图生图', startedAt })
          if (g.success || !isNotGeminiGroup(g.error)) return g
          console.warn('[ziklImage] 当前密钥分组不是 Gemini，回退 multipart edits')
          res = await sendMultipartEdit()
        }
      }
      // 404 = 该地址没有 edits 路由（百炼兼容层实测），改走 inline 并记忆；inline 仍失败走原错误分支
      if (res.status === 404 && config.image.zikl.protocol === 'auto' && !isInlineProtocol(baseURL)) {
        await res.text().catch(() => '')
        inlineProtocolByBaseUrl.set(baseURL, true)
        console.warn('[ziklImage] 该地址未实现 /v1/images/edits，改用 /v1/images/generations + image 字段')
        res = await sendEdit()
      }
    } catch (e) {
      const msg = netErrMsg(e)
      logAiCall({ kind: 'image', model, episodeId: ctx.episodeId, task: ctx.task || 'image-edit', prompt: String(prompt), latencyMs: Date.now() - startedAt, success: false, errorFamily: /超时/.test(msg) ? 'timeout' : 'unknown', errorMsg: msg })
      return { success: false, error: msg }
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      const family = res.status === 401 || res.status === 403 ? 'auth'
        : res.status === 429 ? 'rate_limit'
        : res.status >= 500 ? 'server'
        : 'content'
      const msg = `图生图失败 (HTTP ${res.status})${errText ? ': ' + errText.slice(0, 300) : ''}`
      logAiCall({ kind: 'image', model, episodeId: ctx.episodeId, task: ctx.task || 'image-edit', prompt: String(prompt), latencyMs: Date.now() - startedAt, success: false, errorFamily: family, errorMsg: msg })
      return { success: false, error: msg }
    }

    let data
    try {
      data = await res.json()
    } catch (e) {
      const msg = `图生图返回解析失败: ${e.message}`
      logAiCall({ kind: 'image', model, episodeId: ctx.episodeId, task: ctx.task || 'image-edit', prompt: String(prompt), latencyMs: Date.now() - startedAt, success: false, errorFamily: 'content', errorMsg: msg })
      return { success: false, error: msg }
    }

    const items = Array.isArray(data?.data) ? data.data : []
    const candidate = items[0]
    if (candidate && (candidate.b64_json || candidate.url)) { item = candidate; break }
    // 摘要落日志：空响应排障全靠它（此前只记一句「缺少图片数据」，无法分辨是空 data 还是缺字段）
    emptyExcerpt = JSON.stringify(data ?? null)?.slice(0, 300) || ''
  }
  if (!item) {
    const retried = maxAttempts > 1 ? `（已自动重试 ${maxAttempts - 1} 次）` : ''
    const msg = `图生图返回缺少图片数据${retried}${emptyExcerpt ? `，返回体摘要: ${emptyExcerpt}` : ''}`
    logAiCall({ kind: 'image', model, episodeId: ctx.episodeId, task: ctx.task || 'image-edit', prompt: String(prompt), latencyMs: Date.now() - startedAt, success: false, errorFamily: 'content', errorMsg: msg })
    return { success: false, error: msg }
  }

  // 相对名可含子目录（资产图分目录落盘）；清洗失败回落默认名
  const filename = uploadRelName(options.filename) || `zikl_edit_${Date.now()}.png`

  try {
    const buf = item.b64_json ? Buffer.from(item.b64_json, 'base64') : await insecureDownload(item.url)
    const abs = path.join(uploadsDir, filename)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, buf)
  } catch (e) {
    const msg = `图片落盘失败: ${e.message}`
    logAiCall({ kind: 'image', model, episodeId: ctx.episodeId, task: ctx.task || 'image-edit', prompt: String(prompt), latencyMs: Date.now() - startedAt, success: false, errorFamily: 'unknown', errorMsg: msg })
    return { success: false, error: msg }
  }

  logAiCall({ kind: 'image', model, episodeId: ctx.episodeId, task: ctx.task || 'image-edit', prompt: String(prompt), latencyMs: Date.now() - startedAt, success: true })
  return { success: true, url: `${uploadsUrl(filename)}`, width: item.width, height: item.height }
}
