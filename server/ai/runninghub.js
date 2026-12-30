import { config } from '../config.js'
import { UPLOADS_URL_SLASH, uploadsDir, shotMediaRelName } from '../paths.js'
import { getEffectiveRunningHub, resolveWorkflowId } from '../modelConfig.js'
import { nodeMapForWorkflowKey } from './videoEngines.js'
import { logAiCall } from './aiLog.js'
import { mimeFromExt, assertSafeDownloadTarget, uploadsUrlToAbs, allowHosts } from './shared.js'
import { fetchWithProxyFallback } from '../httpFetch.js'
import undiciPkg from 'undici'
import { File as BufferFile } from 'node:buffer'
import fs from 'node:fs'
import path from 'node:path'
import https from 'node:https'

const { FormData: UndiciFormData } = undiciPkg

// nodeMap 是代码资产，保持静态。baseURL / apiKey / workflowId 均走运行时配置（AI 模型配置
// 热生效），不再做加载期快照；baseURL 为空时回落 config.runninghub.baseURL（首启 seed 来源）。
const { nodeMap } = config.runninghub

function currentBaseURL() {
  const url =
    String(getEffectiveRunningHub().baseURL || '').trim() ||
    String(config.runninghub.baseURL || '').trim()
  return url.replace(/\/+$/, '')
}

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 })
}

// 视频通道未配置 → 抛可读 400（不再回退 .env）
function currentApiKey() {
  const { apiKey, configured } = getEffectiveRunningHub()
  if (!configured) throw badRequest('视频通道未配置：请在「AI 模型配置」里为「视频通道」填写 API Key')
  return apiKey
}

// 默认只在代理本身不可达时回退直连（非幂等提交不会因上游断连而重复下单）；
// 上传与查询等安全请求传 retryDirectOnNetworkError: true 允许网络失败回退直连。
async function fetchWithTimeout(url, options = {}, timeoutMs = config.timeouts.http.default, { retryDirectOnNetworkError = false } = {}) {
  return fetchWithProxyFallback(url, options, {
    timeoutMs,
    proxy: config.runninghub.proxy,
    connectTimeoutMs: config.runninghub.connectTimeoutMs,
    retryDirectOnNetworkError,
  })
}

const uploadCache = new Map()
const UPLOAD_CACHE_TTL = 20 * 60 * 60 * 1000

function cacheGet(key) {
  const hit = uploadCache.get(key)
  if (!hit) return null
  if (Date.now() - hit.at > UPLOAD_CACHE_TTL) {
    uploadCache.delete(key)
    return null
  }
  return hit.value
}

function cacheSet(key, value) {
  uploadCache.set(key, { value, at: Date.now() })
}

export async function insecureDownload(url, maxRedirects = 3, timeoutMs = config.timeouts.http.download) {
  await assertSafeDownloadTarget(url, allowHosts())
  return new Promise((resolve, reject) => {
    const req = https.get(url, { rejectUnauthorized: false }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && maxRedirects > 0) {
        res.resume()
        const nextUrl = new URL(res.headers.location, url).toString()
        insecureDownload(nextUrl, maxRedirects - 1, timeoutMs).then(resolve, reject)
        return
      }
      if (res.statusCode >= 400) {
        res.resume()
        reject(new Error(`下载失败 HTTP ${res.statusCode}`))
        return
      }
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve(Buffer.concat(chunks)))
    })
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`下载超时（${Math.round(timeoutMs / 1000)} 秒）`)))
    req.on('error', reject)
  })
}

export async function resolveLocalMedia(url, id, tag) {
  const u = String(url || '').trim()
  if (u.startsWith(UPLOADS_URL_SLASH)) {
    const rel = decodeURIComponent(u.slice(UPLOADS_URL_SLASH.length))
    if (rel.split('/').some((seg) => seg === '..')) throw new Error(`非法的媒体地址: ${u}`)
    const p = path.join(uploadsDir, rel)
    if (!fs.existsSync(p)) throw new Error(`本地文件已不存在: ${u}`)
    return p
  }
  if (/^https?:/i.test(u)) {
    const buf = await insecureDownload(u)
    const p = path.join(uploadsDir, shotMediaRelName(id, tag))
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, buf)
    return p
  }
  throw new Error(`无法识别的媒体地址: ${u}`)
}

export function isPlausibleMp4(buf) {
  return Buffer.isBuffer(buf) && buf.length > 10240 && buf.subarray(4, 8).toString('latin1') === 'ftyp'
}

export async function downloadWithRetry(url, opts = {}) {
  const { retries = 3, onRetry, validate } = opts
  const delays = [2000, 5000, 10000]
  let lastErr
  for (let i = 0; i <= retries; i++) {
    try {
      const buf = await insecureDownload(url)
      if (validate === 'mp4' && !isPlausibleMp4(buf)) {
        throw new Error(`下载内容不是有效 mp4（${buf ? buf.length : 0} 字节，疑为错误页/残片）`)
      }
      return buf
    } catch (e) {
      lastErr = e
      if (i < retries) {
        const wait = delays[Math.min(i, delays.length - 1)]
        if (onRetry) onRetry(i + 1, wait, e)
        await new Promise((r) => setTimeout(r, wait))
      }
    }
  }
  throw lastErr
}

const BASE64_RE = /^data:(image|audio)\/([\w+.-]+);base64,(.+)$/i
const HTTP_URL_RE = /^https?:\/\//i
const UPLOAD_TIMEOUT_MS = config.timeouts.http.upload

async function uploadBinary(source, { cacheKey, pickValue, fallbackName }) {
  // W2 #16 单一缓存池：原 'dl:'/'fn:' 分池导致同一素材在「增强」与「提交」两条链路各传一遍
  // （每镜多 5 次冗余上传）。改为 'up:' 单池缓存完整上传响应，download_url / fileName
  // 等取值在读取时按调用方需求 pick（同源同响应，互不污染）。cacheKey 参数保留以兼容调用方。
  const key = `up:${source}`
  const cached = cacheGet(key)
  if (cached) {
    const v = cached && pickValue(cached)
    if (v) return v
  }

  let buffer
  let filename = fallbackName
  let mimeType = 'application/octet-stream'
  const base64Match = source.match(BASE64_RE)
  if (base64Match) {
    buffer = Buffer.from(base64Match[3], 'base64')
    const kind = base64Match[1].toLowerCase()
    const rawExt = base64Match[2].toLowerCase()
    let ext = rawExt
    if (ext === 'jpeg') ext = 'jpg'
    if (kind === 'audio' && ext === 'mpeg') ext = 'mp3'
    filename = `upload.${ext}`
    mimeType = `${kind}/${rawExt}`
  } else if (HTTP_URL_RE.test(source)) {
    buffer = await insecureDownload(source)
    filename = source.split('/').pop()?.split('?')[0] || fallbackName
    mimeType = mimeFromExt(filename)
  } else if (source.startsWith(UPLOADS_URL_SLASH)) {
    const abs = uploadsUrlToAbs(source, uploadsDir)
    if (!abs) throw new Error(`本地素材路径非法或不存在（已拒绝穿越/不存在）: ${source}`)
    buffer = fs.readFileSync(abs)
    filename = path.basename(abs)
    mimeType = mimeFromExt(filename)
  } else {
    const decodedPath = decodeURIComponent(source.split(/[?#]/)[0])
    const abs = path.resolve(decodedPath)
    const root = path.resolve(uploadsDir)
    if (abs !== root && !abs.startsWith(root + path.sep)) {
      throw new Error(`拒绝读取 uploads 目录之外的本地路径: ${decodedPath}`)
    }
    buffer = fs.readFileSync(abs)
    filename = path.basename(abs)
    mimeType = mimeFromExt(filename)
  }

  const formData = new UndiciFormData()
  formData.append('file', new BufferFile([buffer], filename, { type: mimeType }))
  const res = await fetchWithTimeout(`${currentBaseURL()}/openapi/v2/media/upload/binary`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${currentApiKey()}` },
    body: formData,
  }, UPLOAD_TIMEOUT_MS, { retryDirectOnNetworkError: true })
  const jr = await res.json()
  const data = jr.data || {}
  const value = pickValue(data)
  // 带 HTTP 状态与业务码：只留一句「API Key不存在」时，分不清是鉴权、参数还是服务端偶发。
  if (jr.code !== 0 || !value) {
    const message = jr.message || jr.msg || '上传失败'
    // 不降级为 Base64 Data URI（2026-12-17 实测）：RunningHub 不会解码 nodeInfoList 里的
    // Data URI，LoadImage / LoadAudio / VHS_LoadVideo 原样拿到字符串后 ComfyUI 校验直接报
    // Invalid image/audio/media file。工作流素材只能用上传接口返回的 fileName，上传被拒即中止。
    throw new Error(`${message}（HTTP ${res.status}，code ${jr.code ?? '-'}）`)
  }
  cacheSet(key, data)
  return value
}

export async function uploadImageV2(source) {
  return uploadBinary(source, {
    cacheKey: 'dl',
    pickValue: (data) => data.download_url,
    fallbackName: 'image.png',
  })
}

// 素材上传并取公网 download_url（中性命名，音频/视频同样可用）：H3-Context-IR 等
// 「以 URL 传素材」的模型 API 复用此入口。与 uploadImageV2 同一上传端点与缓存池（key='dl'），
// 缓存值只由 source 决定（download_url 对任意消费方一致），不会相互污染。
export async function uploadMediaAsUrl(source) {
  return uploadImageV2(source)
}

export async function uploadMediaFileName(source, fallbackName = 'upload.bin') {
  return uploadBinary(source, {
    cacheKey: 'fn',
    pickValue: (data) => data.fileName,
    fallbackName,
  })
}

export async function uploadAudioV2(source) {
  return uploadMediaFileName(source, 'audio.mp3')
}

async function createTaskV1(workflowId, nodeInfoList) {
  const res = await fetchWithTimeout(`${currentBaseURL()}/task/openapi/create`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apiKey: currentApiKey(), workflowId, nodeInfoList }),
  })
  return res.json()
}

async function queryOutputsV1(taskId) {
  const res = await fetchWithTimeout(`${currentBaseURL()}/task/openapi/outputs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apiKey: currentApiKey(), taskId }),
  }, config.timeouts.http.default, { retryDirectOnNetworkError: true })
  return res.json()
}

async function createTaskV2(workflowId, nodeInfoList, kind = 'workflow', instanceType = 'default') {
  const path = kind === 'ai-app' ? 'ai-app' : 'workflow'
  const body =
    kind === 'ai-app'
      ? { nodeInfoList, instanceType, usePersonalQueue: 'false' }
      : { addMetadata: true, nodeInfoList, instanceType, usePersonalQueue: 'false' }
  const res = await fetchWithTimeout(`${currentBaseURL()}/openapi/v2/run/${path}/${workflowId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${currentApiKey()}` },
    body: JSON.stringify(body),
  })
  return res.json()
}

async function queryOutputsV2(taskId, apiKey = '') {
  const res = await fetchWithTimeout(`${currentBaseURL()}/openapi/v2/query`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey || currentApiKey()}` },
    body: JSON.stringify({ taskId }),
  }, config.timeouts.http.default, { retryDirectOnNetworkError: true })
  return res.json()
}

/**
 * 把云端 failedReason 拼成一条可读、可定位的错误文案。
 * 取值优先级：失败节点名 > 异常类型 > 异常消息。
 * 为什么必须带节点名：显存不足（torch.OutOfMemoryError）这类失败的
 * exception_message 往往只是一段通用建议，不含任何定位信息；节点名才是
 * 「哪一步炸的」那一条线索（例如 SamplerCustomAdvanced = 采样器爆的，
 * 而非视觉编码器/解码器）。
 */
function formatFailedReason(reason, output = {}) {
  const r = reason || {}
  const msg = r.exception_message || output.errorMessage || '任务执行失败'
  const tags = []
  if (r.node_name) tags.push(`节点 ${r.node_name}`)
  if (r.exception_type) tags.push(r.exception_type)
  return tags.length ? `[${tags.join(' · ')}] ${msg}` : msg
}

// ── 输出节点挑选（含多个 save_output=true 节点的工作流共用）──────────────────
// 一张图里可能有多个输出节点（例如二采图：1712 第一采低采 1152×640 + 1732 二采高清
// 1728×960），云端 results 会有多条。引擎在 nodeMap 里用 outputNodeId 声明要哪个
// （官方文档明示 results[].nodeId = 生成该结果的工作流节点 ID）。
//
// 挑选方式是「把命中项排到首位」而不是「过滤成只剩一条」：打捞（salvageWorker）、
// 服务重启自愈（videoJobRunner.recoverByTaskId）、备用节点下载兜底
// （generate-video 的 altUrls）三处都是按 allResults 顺序取第一个可用文件。重排能
// 让这三条异常路径同样优先拿到目标节点，且不需要改任何调用方的签名。
// 未声明 outputNodeId 的引擎原样返回（数组引用都不变），行为与历史逐字节一致。
function orderByPreferredNode(allResults, outputNodeId) {
  const all = Array.isArray(allResults) ? allResults : []
  const want = String(outputNodeId || '')
  if (!want) return { items: all, declared: false, matched: false }
  const idx = all.findIndex((r) => String(r?.nodeId ?? '') === want && String(r?.url || ''))
  if (idx < 0) return { items: all, declared: true, matched: false }
  if (idx === 0) return { items: all, declared: true, matched: true }
  return { items: [all[idx], ...all.slice(0, idx), ...all.slice(idx + 1)], declared: true, matched: true }
}

// 提交留痕反查：taskId → 本次提交的工作流键 → 该引擎 nodeMap 的 outputNodeId。
// 打捞/自愈只拿得到 taskId（那些调用方签名一律不动），留痕是唯一能还原「这套图要哪个
// 输出节点」的地方（runWorkflowImpl 每次提交都会写 generated/submits/<taskId>.json）。
// 读不到（generated 被清空 / 任务由别处发起）→ 返回空串，退化成历史行为，不会更差。
// 进程内缓存：打捞 5 分钟轮询会反复查同一个 taskId；取不到也缓存空值，避免反复读盘。
const outputNodeIdByTask = new Map()
function outputNodeIdForTask(taskId) {
  const id = String(taskId || '')
  if (!id) return ''
  if (outputNodeIdByTask.has(id)) return outputNodeIdByTask.get(id)
  let nodeId = ''
  try {
    const f = path.resolve(process.cwd(), 'generated', 'submits', `${id}.json`)
    if (fs.existsSync(f)) {
      const rec = JSON.parse(fs.readFileSync(f, 'utf8'))
      const key = String(rec?.workflowKey || '')
      const mapping = key ? (nodeMap[key] || nodeMapForWorkflowKey(key)) : null
      nodeId = String(mapping?.outputNodeId || '')
    }
  } catch { nodeId = '' }
  outputNodeIdByTask.set(id, nodeId)
  return nodeId
}

export async function queryTaskOutput(taskId) {
  try {
    const output = await queryOutputsV2(taskId)
    if (output && !output.errorCode) {
      const { status, results } = output
      if (status === 'SUCCESS') {
        const all = Array.isArray(results) ? results : []
        // 与主轮询共用同一套挑选：反查该 task 的工作流键 → outputNodeId，命中项排首位。
        // 打捞/自愈/备用兜底都按 allResults 顺序取首个，重排即等于它们也认输出节点。
        const { items } = orderByPreferredNode(all, outputNodeIdForTask(taskId))
        return { status: 'success', url: items[0]?.url || '', allResults: items }
      }
      if (status === 'FAILED') {
        const reason = output.failedReason || {}
        // 带上失败节点名与异常类型（V1 分支一直是这么做的，V2 此前只取 exception_message，
        // 把「哪个节点炸的」丢掉了 —— 排查显存不足这类问题时那是最关键的一条线索）。
        return { status: 'failed', error: formatFailedReason(reason, output) }
      }
      if (status) return { status: status === 'QUEUED' ? 'queued' : 'running' }
    }
  } catch {  }
  const output = await queryOutputsV1(taskId)
  const { code, data } = output
  if (code === 0 && data) {
    const urls = Array.isArray(data) ? data : [data]
    return { status: 'success', url: urls[0]?.fileUrl || '', allResults: urls }
  }
  if (code === 805) {
    return { status: 'failed', error: formatFailedReason(data?.failedReason, output) }
  }
  return { status: code === 813 ? 'queued' : 'running' }
}

// ── 模型 API（RunningHub「标准模型 API」）────────────────────────────────────
// 端点形如 minimax/hailuo-h3/context-ir-multimodal；提交 POST /openapi/v2/{endpoint}，
// 查询复用 /openapi/v2/query（与工作流同一个查询接口）。注意：模型 API 仅限「企业级-共享」
// Key（消费级-会员 Key 会返回 1014），故支持调用方传独立 Key，
// 不传时回退视频通道 Key（若该 Key 本身即企业级-共享则无需单独配置）。
export async function submitModelTask(endpoint, params = {}, { apiKey = '' } = {}) {
  const path = String(endpoint || '').replace(/^\/+/, '')
  if (!path) throw new Error('模型 API 端点不能为空')
  const res = await fetchWithTimeout(`${currentBaseURL()}/openapi/v2/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey || currentApiKey()}` },
    body: JSON.stringify(params || {}),
  })
  const jr = await res.json()
  if (jr.errorCode) {
    const e = new Error(`模型 API 提交失败：${jr.errorCode} ${jr.errorMessage || ''}`)
    e.errorCode = String(jr.errorCode)
    throw e
  }
  // 创建响应双形态：{ taskId } 或 { code: 0, data: { taskId } }（与工作流创建解析口径一致）
  const taskId = jr.taskId || jr.data?.taskId || ''
  if (!taskId) throw new Error(`模型 API 提交响应缺少 taskId：${JSON.stringify(jr).slice(0, 500)}`)
  return taskId
}

// 查询任务原始响应（不做字段映射；模型 API 的成功结果文本在 results[i] 各字段里）。
export async function queryTaskRaw(taskId, { apiKey = '' } = {}) {
  return queryOutputsV2(taskId, apiKey)
}

export async function cancelTask(taskId) {
  if (!taskId) return false
  try {
    const res = await fetchWithTimeout(`${currentBaseURL()}/task/openapi/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${currentApiKey()}` },
      body: JSON.stringify({ apiKey: currentApiKey(), taskId: String(taskId) }),
    })
    const jr = await res.json()
    return jr.code === 0
  } catch (e) {
    console.error('[cancelTask] error:', e.message)
    return false
  }
}

async function runWorkflowImpl(workflowKey, values = {}, options = {}) {
  const workflowId = resolveWorkflowId(workflowKey)
  // 节点映射两级查找：内置工作流在 config.runninghub.nodeMap；
  // 可插拔引擎包（server/engines/*）自带的映射由引擎注册表提供。
  const mapping = nodeMap[workflowKey] || nodeMapForWorkflowKey(workflowKey)
  if (!workflowId || !mapping) {
    return { success: false, error: `工作流「${workflowKey}」未配置` }
  }

  const isV2 = mapping.apiVersion === 'v2'
  const kind = mapping.kind || 'workflow'
  const instanceType = mapping.instanceType || 'default'
  const { onProgress, timeout = config.timeouts.workflow.poll } = options
  const pollInterval = isV2 ? 5000 : 3000

  const nodeInfoList = []
  for (const [fieldKey, fieldValue] of Object.entries(values)) {
    const nodeMapping = mapping[fieldKey]
    if (!nodeMapping) continue
    if (!nodeMapping.nodeId) continue
    if (fieldValue === undefined || fieldValue === null || fieldValue === '') continue
    nodeInfoList.push({
      nodeId: String(nodeMapping.nodeId),
      fieldName: nodeMapping.fieldName,
      fieldValue: String(fieldValue),
    })
  }

  const isQueueMaxed = (r) =>
    `${r?.code ?? ''} ${r?.msg ?? ''} ${r?.errorMessage ?? ''} ${r?.message ?? ''}`
      .toUpperCase()
      .includes('TASK_QUEUE_MAXED')
  const maxSubmitAttempts = 45
  const submitBackoff = 8000
  onProgress?.('submitting', { message: '提交任务中...' })
  let createResult
  try {
    for (let attempt = 1; attempt <= maxSubmitAttempts; attempt++) {
      if (options.cancelToken?.cancelled) {
        return { success: false, cancelled: true }
      }
      createResult = isV2
        ? await createTaskV2(workflowId, nodeInfoList, kind, instanceType)
        : await createTaskV1(workflowId, nodeInfoList)
      if (!isQueueMaxed(createResult)) break
      onProgress?.('queued', { message: `云端队列已满，等待空闲(${attempt}/${maxSubmitAttempts})...` })
      await new Promise((r) => setTimeout(r, submitBackoff))
    }
  } catch (e) {
    return { success: false, error: `提交任务失败: ${e.message}` }
  }
  if (isQueueMaxed(createResult)) {
    return {
      success: false,
      error: '云端任务队列持续已满：已多次等待仍无空闲，请稍后在 RunningHub 平台确认是否有卡住/未释放的任务后再试',
    }
  }

  let taskId
  if (isV2) {
    if (!createResult.taskId) {
      console.error('[runWorkflow] create failed (v2):', createResult)
      return { success: false, error: createResult.errorMessage || createResult.msg || '任务提交失败', detail: createResult }
    }
    taskId = createResult.taskId
  } else {
    if (createResult.code !== 0) {
      console.error('[runWorkflow] create failed (v1):', createResult)
      return { success: false, error: createResult.msg || '任务提交失败', detail: createResult }
    }
    taskId = createResult.data?.taskId
  }
  options.onTaskId?.(taskId)
  onProgress?.('queued', { taskId, message: '排队中...' })
  // 提交留痕：把本次发给 RunningHub 的完整参数落盘（纯出片参数，不含任何密钥），便于核对传参。
  // 写两份：
  //   ① last-submit-params.json —— 最新一次，方便随手看；
  //   ② generated/submits/<taskId>.json —— 按任务号归档，永不覆盖，
  //      事后可凭 taskId 反查「这条视频当时到底用了哪套配置」（此前只有①，历史被覆盖无法追溯）。
  try {
    const record = { at: new Date().toISOString(), workflowKey, workflowId, taskId, nodeInfoList }
    const dumpDir = path.resolve(process.cwd(), 'generated')
    const archiveDir = path.join(dumpDir, 'submits')
    fs.mkdirSync(archiveDir, { recursive: true })
    fs.writeFileSync(path.join(dumpDir, 'last-submit-params.json'), JSON.stringify(record, null, 2))
    fs.writeFileSync(path.join(archiveDir, `${taskId}.json`), JSON.stringify(record, null, 2))
  } catch {  }

  const startTime = Date.now()
  let consecutiveErrors = 0
  while (Date.now() - startTime < timeout) {
    if (options.cancelToken?.cancelled) {
      await cancelTask(taskId)
      return { success: false, cancelled: true, taskId }
    }
    await new Promise((r) => setTimeout(r, pollInterval))

    let output
    try {
      output = isV2 ? await queryOutputsV2(taskId) : await queryOutputsV1(taskId)
    } catch (e) {
      consecutiveErrors++
      console.warn(`[runWorkflow] 查询任务状态失败（连续 ${consecutiveErrors} 次）:`, e.message)
      if (consecutiveErrors >= 100) {
        // 本地查询断链不等于云端失败。任务已提交、可能已成功，必须交打捞队列回查，
        // 否则会出现“费用已扣、taskId 有值、本地永远没有成片”的断链。
        return { success: false, error: '连续查询失败，已中止', taskId, queryFailure: true }
      }
      continue
    }
    consecutiveErrors = 0

    if (isV2) {
      const { status, results } = output
      if (status === 'SUCCESS') {
        const all = Array.isArray(results) ? results : []
        // 与 queryTaskOutput 共用同一套挑选（把命中项排到首位，而不是只留一条）：
        // 这样 allResults 交给下层后，备用节点兜底/打捞/自愈也会优先拿到目标节点，
        // 不必在三处各自实现一遍节点判断（两套判断迟早漂移）。
        const { items: ordered, declared, matched } = orderByPreferredNode(all, mapping.outputNodeId)
        const url = ordered.length ? String(ordered[0]?.url || '') : ''
        if (declared && !matched) {
          // 线上字段缺失不能阻断出片（宁可回落也不产「有成片却报错」的断链），
          // 但必须留痕：回落首个可能拿到的不是目标节点的产物。
          console.warn(`[runWorkflow] 工作流「${workflowKey}」results 里没有节点 ${mapping.outputNodeId} 的有效输出（已回落首个）；` +
            `实际 nodeId 列表：[${all.map((r) => String(r?.nodeId ?? '(缺失)')).join(', ')}]`)
        }
        onProgress?.('done', { taskId, message: '生成完成' })
        return { success: !!url, url, taskId, allResults: ordered, raw: output }
      }
      if (status === 'FAILED') {
        const reason = output.failedReason || {}
        const errMsg = reason.exception_message || (Array.isArray(reason.traceback) ? reason.traceback[0] : '') || '任务执行失败'
        return { success: false, error: errMsg, taskId, raw: output }
      }
      onProgress?.('running', { taskId, message: '生成中...' })
      continue
    }

    const { code, data } = output

    if (code === 0 && data) {
      const urls = Array.isArray(data) ? data : [data]
      const fileUrl = urls[0]?.fileUrl || ''
      onProgress?.('done', { taskId, message: '生成完成' })
      return { success: true, url: fileUrl, taskId, allResults: urls, raw: output }
    }

    if (code === 805) {
      const reason = data?.failedReason
      return {
        success: false,
        error: reason ? `节点 ${reason.node_name} 失败: ${reason.exception_message}` : '任务执行失败',
        taskId,
      }
    }

    const status = code === 813 ? 'queued' : 'running'
    onProgress?.(status, { taskId, message: status === 'queued' ? '排队中...' : '生成中...' })
  }

  return { success: false, error: '任务超时', taskId, timeout: true }
}

export async function runWorkflow(workflowKey, values = {}, options = {}) {
  // 前置校验：视频通道未配置 / 该工作流条目缺失或全部停用 → 抛可读 400。
  // 不再回退 .env，也绝不把空 workflowId 发出去（空 ID 会被 RunningHub 拒绝且难定位）。
  const { configured } = getEffectiveRunningHub()
  if (!configured) throw badRequest('视频通道未配置：请在「AI 模型配置」里为「视频通道」填写 API Key')
  if (!resolveWorkflowId(workflowKey)) {
    throw badRequest(`工作流「${workflowKey}」未配置：请在「AI 模型配置」的「视频通道」里添加并启用该工作流`)
  }
  const startedAt = Date.now()
  const ctx = options.usageContext || {}
  try {
    const result = await runWorkflowImpl(workflowKey, values, options)
    logAiCall({
      kind: 'runninghub',
      model: workflowKey,
      episodeId: ctx.episodeId,
      task: ctx.task || workflowKey,
      frames: ctx.frames,
      latencyMs: Date.now() - startedAt,
      success: !!(result.success),
      errorFamily: result.success ? '' : (result.cancelled ? 'cancelled' : (result.timeout ? 'timeout' : 'content')),
      errorMsg: result.success ? '' : (result.error || ''),
    })
    return result
  } catch (e) {
    const { family } = (function () {
      if (/超时|timeout|abort/i.test(e?.message || '')) return { family: 'timeout' }
      if (/cancel|取消/i.test(e?.message || '')) return { family: 'cancelled' }
      return { family: 'unknown' }
    })()
    logAiCall({
      kind: 'runninghub',
      model: workflowKey,
      episodeId: ctx.episodeId,
      task: ctx.task || workflowKey,
      frames: ctx.frames,
      latencyMs: Date.now() - startedAt,
      success: false,
      errorFamily: family,
      errorMsg: e?.message || String(e),
    })
    throw e
  }
}
