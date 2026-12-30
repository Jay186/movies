// 代理感知的 fetch（undici）：Node 全局 fetch 默认忽略 HTTP_PROXY / HTTPS_PROXY，
// 导致 RunningHub 国际站（.ai）在国内直连超时时，即使本机代理可用也报裸「fetch failed」。
// 本模块独立于 modelConfig.js / runninghub.js（只依赖 config 与 undici），供两侧共用而不产生环依赖。
import undiciPkg from 'undici'
const { fetch: undiciFetch, EnvHttpProxyAgent, Agent } = undiciPkg

const dispatchers = new Map()

function getDispatcher(proxy, connectTimeoutMs) {
  const key = proxy ? `proxy:${proxy}:${connectTimeoutMs}` : `direct:${connectTimeoutMs}`
  if (!dispatchers.has(key)) {
    const connect = { timeout: connectTimeoutMs }
    dispatchers.set(key, proxy
      ? new EnvHttpProxyAgent({ httpProxy: proxy, httpsProxy: proxy, connect })
      : new Agent({ connect }))
  }
  return dispatchers.get(key)
}

function causeCode(e) {
  const seen = new Set()
  let cur = e
  while (cur && !seen.has(cur)) {
    seen.add(cur)
    if (cur.code) return String(cur.code)
    if (Array.isArray(cur.errors)) {
      for (const sub of cur.errors) {
        const c = causeCode(sub)
        if (c) return c
      }
    }
    cur = cur.cause
  }
  return ''
}

function proxyItselfUnreachable(e, proxyUrl) {
  const code = causeCode(e)
  if (!/^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN)$/.test(code)) return false
  let proxyHost = ''
  let proxyPort = ''
  try {
    const u = new URL(proxyUrl)
    proxyHost = u.hostname
    proxyPort = u.port || (u.protocol === 'https:' ? '443' : '80')
  } catch { return false }
  const hay = JSON.stringify([e?.message, e?.cause?.address, e?.cause?.port, e?.cause?.hostname, e?.cause?.message, ...(Array.isArray(e?.cause?.errors) ? e.cause.errors.map((x) => x?.message || x?.address) : [])])
  return hay.includes(proxyHost) || (proxyPort && hay.includes(`${proxyHost}:${proxyPort}`))
}

function isNetworkError(e) {
  if (e?.name === 'AbortError') return true
  return /ECONN|ENOTFOUND|EAI_AGAIN|UND_ERR|ETIMEDOUT|EPIPE/.test(causeCode(e))
}

async function fetchOnce(url, options, timeoutMs, dispatcher) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal
  try {
    return await undiciFetch(url, { ...options, signal, dispatcher })
  } catch (e) {
    if (controller.signal.aborted) {
      throw new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒）`, { cause: e })
    }
    throw e
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 经代理发起请求；仅在「代理本身不可达」（对非幂等提交也安全）或调用方显式允许重试时回退直连。
 * 注意：请求体需与 undici fetch 同品牌（undici 的 FormData + node:buffer 的 File/Blob），
 * 不要把 Node 全局 FormData 传给 undici fetch（会被当成字符串序列化）。
 */
export async function fetchWithProxyFallback(url, options = {}, {
  timeoutMs,
  proxy = '',
  connectTimeoutMs,
  retryDirectOnNetworkError = false,
}) {
  const proxyUrl = proxy && proxy !== 'direct' ? proxy : ''
  const host = new URL(url).host
  try {
    return await fetchOnce(url, options, timeoutMs, getDispatcher(proxyUrl, connectTimeoutMs))
  } catch (e) {
    const canFallback = proxyUrl
      && (proxyItselfUnreachable(e, proxyUrl) || (retryDirectOnNetworkError && isNetworkError(e)))
    if (!canFallback) {
      if (e?.message && !/^fetch failed$/i.test(e.message)) throw e
      const code = causeCode(e)
      throw new Error(`网络连接失败（${host}${code ? `，${code}` : ''}${proxyUrl ? '，经代理' : '，直连'}）`, { cause: e })
    }
    try {
      return await fetchOnce(url, options, timeoutMs, getDispatcher('', connectTimeoutMs))
    } catch (e2) {
      if (e2?.message && !/^fetch failed$/i.test(e2.message)) throw e2
      const code = causeCode(e2)
      throw new Error(`网络连接失败（${host}${code ? `，${code}` : ''}，直连）`, { cause: e2 })
    }
  }
}
