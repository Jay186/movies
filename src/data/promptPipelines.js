// 出片提示词管线的单一事实源（前端）——完整复刻 videoEngines.js 的模式。
// 管线 = 出片说明（英文结构稿）的生产方式，与「出片引擎」正交：
//   sixseg  = 整稿生成（默认选中，服务端 sixseg 就绪才可选）：模型按官方六段一次整稿写出英文说明；
//   ctxir   = Context-IR（服务端 ctxir 就绪才可选）：MiniMax Context-IR 读中文简报 + 参考图 + 音色生成；
//   builtin = 逐镜编译（恒可用，安全回落基线）：逐镜翻译 + 出口闸 + 英文装配。
// 可用性由后端 GET /api/generate/video/pipelines 下发合并（enabled=false → UI 置灰）。
import { reactive } from 'vue'
import { api } from '../services/api'

// 内置管线（随平台发布，展示信息的事实源在此）。enabled/reason 由启动拉取合并覆写。
const BUILTIN_PIPELINES = [
  {
    value: 'sixseg',
    label: '整稿生成',
    short: '整稿生成',
    desc: '模型按官方六段格式一次写出整篇提示词；输入是中文简报与参考图（音色写在文字简报里，不发音频文件），平台只机检不改句，机检不过最多重写 1 次',
    isDefault: true,
    enabled: false,
    reason: '',
  },
  {
    value: 'ctxir',
    label: 'Context-IR',
    short: 'Context-IR',
    desc: '模型把中文简报与挂载的参考图、参考音色一起理解后生成提示词（H3 Context-IR 通道）；失败直接报错，不自动回退',
    isDefault: false,
    enabled: false,
    reason: '',
  },
  {
    value: 'builtin',
    label: '逐镜编译',
    short: '逐镜编译',
    desc: '平台把分镜内每个小镜头的字段逐个翻译、再按固定规则拼装成提示词',
    isDefault: false,
    enabled: true,
    reason: '',
  },
]

// 安全回落方向恒为平台现行逐镜编译（builtin 恒可用），绝不回落到可能未开启的管线。
export const SAFE_FALLBACK_PIPELINE = 'builtin'

// 管线表本体。响应式，模板直接遍历。
export const PROMPT_PIPELINES = reactive(BUILTIN_PIPELINES.map((p) => ({ ...p })))

export const DEFAULT_PROMPT_PIPELINE = 'sixseg'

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
    // 只有 builtin 平台编译管线恒可用；sixseg 虽是默认选中项，也必须看服务端就绪状态（未就绪置灰）。
    if (value === SAFE_FALLBACK_PIPELINE) {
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
 *   · ready 未落定 / 未知值 / 服务端未开启 → 一律回落 SAFE_FALLBACK_PIPELINE（builtin）+ console.warn。
 *   绝不能回落到 DEFAULT_PROMPT_PIPELINE：默认项是 sixseg 时，sixseg 未开启会导致回落到禁用管线。
 */
export function resolvePipelineForSubmit(value) {
  const v = String(value || '').trim() || DEFAULT_PROMPT_PIPELINE
  if (!availabilityResolved) {
    console.warn(`[promptPipeline] 可用性清单未落定，管线「${v}」回落逐镜编译（防冷启动误提交）`)
    return SAFE_FALLBACK_PIPELINE
  }
  if (!isKnownPipeline(v)) {
    console.warn(`[promptPipeline] 未知管线「${v}」，回落逐镜编译`)
    return SAFE_FALLBACK_PIPELINE
  }
  if (!isPipelineEnabled(v)) {
    console.warn(`[promptPipeline] 管线「${v}」服务端未开启，回落逐镜编译`)
    return SAFE_FALLBACK_PIPELINE
  }
  return v
}
