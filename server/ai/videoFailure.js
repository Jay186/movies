// 出片任务失败分类（2026-12-18）。
// 作用：把 video_jobs 里存下的 { status, phase, error } 归成「阶段 + 原因」，并给出
// 「重试有没有用、该做什么」。纯函数，读列表时现算——不改表结构，历史失败记录同样能归类。
//
// 起因（库内 23 条失败记录核对）：同一个「英文出片稿翻译未完成」提示下混着三种互不相干
// 的原因——文本模型连不上（ECONNREFUSED）、密钥被拒（status 400 Access denied）、译文被
// 验收规则拦下；「参考图上传失败…请重试」的原因是出片平台密钥不存在，重试根本无效。
// 用户看到的都是同一种失败，无从判断该等、该改配置还是该改内容。
//
// 判定依据分两层，全部是数据表，不在流程里写分支：
//   阶段——按本项目自己写进 error / phase 的固定文案识别（文案在本仓库内，改文案时同步改这里）；
//   原因——文本模型调用失败的类别词汇沿用 aiLog.classifyError（auth / network / timeout /
//          rate_limit / server / content）；出片平台是第三方，消息只能按特征词识别，
//          特征词全部取自库内真实失败记录，不是凭空设想的。

const STAGES = [
  { id: 'translation', label: '英文稿翻译', match: /翻译未完成/ },
  { id: 'assets', label: '素材准备', match: /参考图上传失败|音色槽占位上传失败|上一镜尾部片段上传失败|占位视频准备失败|超过出片工作流/ },
  { id: 'submit', label: '提交出片平台', match: /提交任务失败/ },
  { id: 'cloud', label: '云端生成', match: /云端出片失败|queue limit|failed validation|workflow|NODE_INFO_MISMATCH|工作流/ },
  { id: 'queue', label: '任务队列', match: /未注册执行器/ },
]

// 自上而下首个命中者生效，排列顺序即优先级。
// hint 可以是字符串，或 (stageId) => string（同一原因在不同阶段要做的事不同）。
const CAUSES = [
  {
    id: 'auth',
    label: '密钥或额度问题',
    retryable: false,
    match: /密钥被拒绝|额度已用完|额度已耗尽|授权失败|API ?Key不存在|access denied|invalid[ _-]?api[ _-]?key|余额不足|积分不足/i,
    hint: (stage) => (stage === 'translation'
      ? '重试无效。请打开「AI 模型配置」检查文本模型的密钥与额度，改好后再出片。'
      : '重试无效。请检查出片平台的积分余额与 API Key（API Key 在「AI 模型配置」里），处理后再出片。'),
  },
  {
    id: 'config',
    label: '出片工作流配置问题',
    retryable: false,
    match: /workflow not exists|未注册执行器|未配置|工作流未保存|workflow not saved|NODE_INFO_MISMATCH|node_not_found_in_workflow/i,
    hint: '重试无效。请确认出片平台上的工作流已保存并成功运行过一次，且配置里的工作流 ID 与之对应。',
  },
  {
    id: 'limit',
    label: '超出数量上限',
    retryable: false,
    match: /超过.{0,20}上限/,
    hint: '请按提示精简本镜引用的角色、道具或音色后再出片。',
  },
  {
    id: 'rate_limit',
    label: '出片平台繁忙',
    retryable: true,
    match: /queue limit|限流|rate limit/i,
    hint: '出片平台当前排队已满，稍等片刻再出片即可，不需要改任何设置。',
  },
  {
    id: 'network',
    label: '服务连接中断',
    retryable: true,
    match: /连接中断|ECONNREFUSED|fetch failed|ENOTFOUND|ETIMEDOUT/,
    hint: '文本模型服务没有连上。请确认该服务已启动，或在「AI 模型配置」里换成可用的模型后再出片。',
  },
  {
    id: 'timeout',
    label: '等待超时',
    retryable: true,
    match: /超时|timeout/i,
    hint: '等待响应超时，通常是暂时的，可直接重新出片。',
  },
  {
    id: 'server',
    label: '服务暂时不可用',
    retryable: true,
    match: /暂时不可用|status 5\d\d|internal|bad gateway|service unavailable/i,
    hint: '服务端暂时不可用，稍后重新出片即可。',
  },
  {
    id: 'cloud_rejected',
    label: '出片平台未接受本次内容',
    retryable: true,
    match: /failed validation|node_errors|custom_validation_failed/i,
    hint: '出片平台没有接受这次的提示词或素材。可以先重试一次；仍然失败请核对本镜的出片稿。',
  },
  {
    id: 'content',
    label: '译文未通过验收',
    retryable: false,
    match: /未通过验收规则/,
    hint: '两轮翻译结果相同，直接重翻无效。请对照提示里列出的字段和对应中文原句，修改后再出片。',
  },
  {
    id: 'interrupted',
    label: '服务重启导致中断',
    retryable: true,
    match: /服务重启/,
    hint: '后端在任务执行中重启，任务没有完成，直接重新出片即可。',
  },
]

const UNKNOWN_CAUSE = {
  id: 'unknown',
  label: '未归类的原因',
  retryable: true,
  hint: '可以先重试一次；仍然失败请把下面的原始信息反馈给开发者。',
}

// 阶段识别不到时的兜底：按任务收尾时记下的 phase 推断。
function stageFromPhase(status, phase) {
  if (status === 'interrupted' || /重启|中断/.test(phase || '')) return { id: 'interrupted', label: '执行中断' }
  return { id: 'unknown', label: '未知阶段' }
}

/**
 * @param {{ status?: string, phase?: string, error?: string }} job
 * @returns {{ stage: string, stageLabel: string, cause: string, causeLabel: string,
 *            retryable: boolean, hint: string } | null}  非失败任务返回 null
 */
export function classifyVideoFailure(job = {}) {
  const status = String(job.status || '')
  if (status !== 'failed' && status !== 'interrupted') return null
  const error = String(job.error || '')
  const phase = String(job.phase || '')

  const stageRow = STAGES.find((s) => s.match.test(error) || s.match.test(phase))
  const stage = stageRow ? { id: stageRow.id, label: stageRow.label } : stageFromPhase(status, phase)

  const causeRow = CAUSES.find((c) => c.match.test(error))
  // 翻译阶段没有命中任何服务类原因 = 译文被验收规则拒绝（不是服务问题）。
  // 老记录的提示里没有「未通过验收规则」字样，这一条兜底让它们也能归对类。
  const cause = causeRow
    || (stage.id === 'translation' ? CAUSES.find((c) => c.id === 'content') : null)
    || (stage.id === 'interrupted' ? CAUSES.find((c) => c.id === 'interrupted') : null)
    || UNKNOWN_CAUSE

  const hint = typeof cause.hint === 'function' ? cause.hint(stage.id) : cause.hint
  return {
    stage: stage.id,
    stageLabel: stage.label,
    cause: cause.id,
    causeLabel: cause.label,
    retryable: cause.retryable,
    hint,
  }
}

// 供写失败提示的源头使用：这类失败重试无效，提示里不该写「请重试」。
// 例：参考图上传因出片平台「API Key不存在」被拒，连续 4 次失败，提示却都是「请重试」。
export function isRetryUselessFailure(message) {
  const text = String(message || '')
  return CAUSES.some((c) => !c.retryable && c.match.test(text))
}
