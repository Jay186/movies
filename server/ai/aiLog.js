import { execute } from '../db.js'

export function logAiCall(r = {}) {
  try {
    execute(
      `INSERT INTO ai_calls
        (kind, model, episode_id, run_id, task, in_tokens, out_tokens, frames, latency_ms, success, error_family, error_msg, prompt, payload)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        r.kind || 'unknown',
        r.model || '',
        r.episodeId ?? null,
        r.runId || '',
        r.task || '',
        r.inTokens ?? null,
        r.outTokens ?? null,
        r.frames ?? null,
        r.latencyMs ?? null,
        r.success ? 1 : 0,
        r.errorFamily || '',
        (r.errorMsg || '').slice(0, 500),
        (r.prompt || '').slice(0, 4000),
        (r.payload || '').slice(0, 4000),
      ]
    )
  } catch (e) {
    console.warn('[aiLog] 记录失败（已忽略）:', e.message)
  }
}

// detail（可选）：网络层 / 超时失败的定位信息（见 networkErrorDetail），只进这两类文案；
// 不传时各分类文案与原来逐字一致。
export function classifyError(err, httpStatus, detail = '') {
  const msg = String(err?.message || err || '')
  if (httpStatus === 524) {
    return { family: 'timeout', message: '上游 AI 网关等待模型响应超时（524）；请求未进入本地分镜 JSON 解析阶段' }
  }
  if (/Free quota exhausted|额度|quota exhausted|AllocationQuota/i.test(msg)) {
    return { family: 'auth', message: '模型免费额度已耗尽，请充值或在 .env 切换到其它可用模型' }
  }
  // 部分网关对无效密钥返回 400 而不是 401/403（2026-12-17 实测：翻译调用收到
  // 「status 400: Access denied, please make sure your account is…」）。只按状态码会落到
  // unknown，上层便按「服务异常」提示稍后重试——而这类失败重试无效，要做的是改密钥或额度。
  if (/\baccess denied\b|invalid[ _-]?api[ _-]?key|api[ _-]?key[^\n]{0,20}(?:not exist|invalid|incorrect|expired)|API ?Key不存在/i.test(msg)) {
    return { family: 'auth', message: 'AI 服务授权失败（API Key 错误或无权限），请联系管理员' }
  }
  if (httpStatus === 401 || httpStatus === 403) {
    return { family: 'auth', message: 'AI 服务授权失败（API Key 错误或无权限），请联系管理员' }
  }
  if (httpStatus === 429 || /rate.*limit|429|too many|频率|限流/i.test(msg)) {
    return { family: 'rate_limit', message: 'AI 服务限流，请稍候重试' }
  }
  if (err?.name === 'AbortError' || /超时|timeout|abort|terminated/i.test(msg)) {
    return { family: 'timeout', message: `AI 请求超时${detail ? `（${detail}）` : ''}，请稍后重试` }
  }
  // 网络层断连单列一类（2026-10-29）：此前 `fetch failed` 落到 unknown，而调用方只重试
  // timeout/rate_limit/server —— 一次 TCP 抖动即判死，翻译整镜 9 字段一起归零。
  // 实测 ai_calls：ep41 6 镜缺英文里有 4 次就是这一类。网络错误天然可重试，必须与 5xx 同权。
  if (/fetch failed|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|socket hang up|other side closed|UND_ERR|network error/i.test(msg)) {
    return { family: 'network', message: `AI 服务连接中断${detail ? `（${detail}）` : ''}，请稍后重试` }
  }
  if (httpStatus >= 500 || /5\d\d|server|internal|bad gateway|service unavailable/i.test(msg)) {
    return { family: 'server', message: 'AI 服务暂时不可用，请稍后重试' }
  }
  if (/空内容|empty|解析失败|结构异常|截断/i.test(msg)) {
    return { family: 'content', message: msg }
  }
  if (/cancel|取消/i.test(msg)) {
    return { family: 'cancelled', message: '任务已取消' }
  }
  return { family: 'unknown', message: msg }
}

// 网络层 / 超时失败的定位信息：底层错误码（ECONNREFUSED / ECONNRESET / UND_ERR_SOCKET…）
// + 通道主机。只报「连接中断 / 超时」时分不清是本地中转没启动还是外网抖动；
// 主机只取 host，不带上密钥或路径。
export function networkErrorDetail(err, baseURL) {
  // 只认大写错误码：AbortError 等 DOMException 自带数字 code（20），不是底层原因。
  const raw = err?.cause?.code || err?.code
  const cause = typeof raw === 'string' && /^[A-Z][A-Z0-9_]+$/.test(raw) ? raw : ''
  let host = ''
  try { host = new URL(String(baseURL || '')).host } catch { host = '' }
  return [cause, host].filter(Boolean).join(' → ')
}
