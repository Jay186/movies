// 出片提示词管线的单一事实源（前端）——完整复刻 videoEngines.js 的模式。
// 管线 = 出片说明（英文结构稿）的生产方式，与「出片引擎」正交：
//   builtin = 平台现行编译（逐镜翻译 + 出口闸 + 英文装配），稳定基线；
//   ctxir   = MiniMax Context-IR：读中文简报 + 参考图 + 音色，重写出片说明（英文结构稿）。
// 可用性由后端 GET /api/generate/video/pipelines 下发合并（enabled=false → UI 置灰）。
import { reactive } from 'vue'
import { api } from '../services/api'

// 内置管线（随平台发布，展示信息的事实源在此）。enabled/reason 由启动拉取合并覆写。
const BUILTIN_PIPELINES = [
  {
    value: 'builtin',
    label: '标准编译',
    short: '标准',
    desc: '平台现行编译：逐镜翻译 + 出口闸 + 英文装配，稳定基线',
    isDefault: true,
    enabled: true,
    reason: '',
  },
  {
    value: 'ctxir',
    label: '智能增强（实验）',
    short: '增强',
    desc: 'AI 读懂整段剧本、参考图与音色后重写出片说明（英文结构稿），再出片；AI 理解按用量计费，约 1~5 分钟',
    isDefault: false,
    enabled: false,
    reason: '',
  },
  {
    value: 'sixseg',
    label: '自写六段（新）',
    short: '自写',
    desc: '按 H3 官方六段规范一次整稿写出英文说明（看参考图，代码只校验不拼装），再出片；按文本模型 token 计费，每段约 40 秒',
    isDefault: false,
    enabled: false,
    reason: '',
  },
]

// 管线表本体。响应式，模板直接遍历。
export const PROMPT_PIPELINES = reactive(BUILTIN_PIPELINES.map((p) => ({ ...p })))

export const DEFAULT_PROMPT_PIPELINE = 'builtin'

export function getPromptPipeline(value) {
  const v = String(value || '').trim()
  return PROMPT_PIPELINES.find((p) => p.value === v) || PROMPT_PIPELINES.find((p) => p.isDefault) || PROMPT_PIPELINES[0]
}

/** 该值是否已在管线表里。用于 ready 后校验本地存的选择。 */
export function isKnownPipeline(value) {
  const v = String(value || '').trim()
  return !!v && PROMPT_PIPELINES.some((p) => p.value === v)
}

/** 该管线当前是否可用（未开启的 ctxir 在下拉里置灰、提交前回落 builtin）。 */
export function isPipelineEnabled(value) {
  return getPromptPipeline(value)?.enabled === true
}

/**
 * 把后端下发的可用性合并进管线表（builtin 恒可用兜底；同 value 覆写 enabled/reason，幂等）。
 */
export function mergeAvailability(list = []) {
  for (const item of Array.isArray(list) ? list : []) {
    const value = String(item?.value || '').trim()
    if (!value) continue
    const entry = PROMPT_PIPELINES.find((p) => p.value === value)
    if (!entry) continue
    if (entry.isDefault) {
      entry.enabled = true
      entry.reason = ''
      continue
    }
    entry.enabled = item?.enabled === true
    entry.reason = String(item?.reason || '')
  }
}

/**
 * 管线可用性清单是否已落定（拉取成功或失败都算落定）。
 *
 * 为什么需要它（引擎包 ready 同款问题）：可用性是【异步】拉取的，冷启动时若立刻用
 * isPipelineEnabled() 校验本地存的管线选择，ctxir 的真实可用性还没合并进表，会被误判
 * 成「不可用」→ 回落 builtin → 用户选的管线被静默改写。凡是要做「这个管线可不可用」的
 * 判断，都必须等本 Promise 落定后再做。
 */
let availabilityResolved = false
let resolveReady = () => {}
export const promptPipelinesReady = new Promise((r) => { resolveReady = r })

export function promptPipelinesLoaded() {
  return availabilityResolved
}

// 启动即拉取可用性清单。失败静默：拉不到时只保留 builtin 可用（安全回落方向），
// 不因为一个可选清单把出片页卡住。无论成功/失败都让 promptPipelinesReady 落定——
// 绝不悬死（依赖它的初值校验不能永远等不到）。
api.getVideoPipelines()
  .then((r) => mergeAvailability(r?.pipelines || []))
  .catch(() => {})
  .finally(() => {
    availabilityResolved = true
    resolveReady()
  })

/**
 * 提交前解析实际使用的管线（fail-safe 回落方向恒为 builtin）：
 *   · ready 未落定 → 回落 builtin + console.warn（冷启动 ready 前不提交 ctxir 请求）；
 *   · 未知值 / 服务端已停用 → 回落 builtin + console.warn（F8：回落方向安全，但必须留日志）。
 */
export function resolvePipelineForSubmit(value) {
  const v = String(value || '').trim() || DEFAULT_PROMPT_PIPELINE
  if (!availabilityResolved) {
    console.warn(`[promptPipeline] 可用性清单未落定，管线「${v}」回落标准编译（防冷启动误提交）`)
    return DEFAULT_PROMPT_PIPELINE
  }
  if (!isKnownPipeline(v)) {
    console.warn(`[promptPipeline] 未知管线「${v}」，回落标准编译`)
    return DEFAULT_PROMPT_PIPELINE
  }
  if (!isPipelineEnabled(v)) {
    console.warn(`[promptPipeline] 管线「${v}」服务端已停用，回落标准编译`)
    return DEFAULT_PROMPT_PIPELINE
  }
  return v
}
