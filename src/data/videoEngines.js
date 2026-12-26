// 出片引擎的单一事实源（前端）。
// 新增引擎分两种：
//   1) 内置引擎 —— 直接加在下面的 BUILTIN_ENGINES 里，随平台发布；
//   2) 可插拔引擎包 —— 后端 `server/engines/<name>/` 丢一个目录即可，
//      前端启动时从 GET /api/generate/video/engines 拉到并合并进本表；
//      删除那个目录后下拉自动少一项，前端零改动。
//
// 打斗引擎（combat）已于 2026-10-10 用户拍板整体移除：打斗镜头统一走默认引擎
// （V4 工作流内置 combat LoRA，武戏镜自动挂触发词与强度，后端承担，前端无感知）。
import { reactive } from 'vue'
import { api } from '../services/api'

export const VIDEO_ENGINE_KIND = {
  GENERAL: 'general',
}

// 内置引擎（随平台发布，展示信息的事实源在此）
const BUILTIN_ENGINES = [
  {
    value: 'h3v4',
    kind: VIDEO_ENGINE_KIND.GENERAL,
    label: '全能V5工作流',
    short: '全能V5',
    desc: '通用出片工作流 · 多参考图 + 音色 + 视频续写 + 二次采样放大（打斗镜头自动加载打斗增强）',
    coinLow: 50,
    coinHigh: 110,
    workflowKey: 'h3V4vc',
    isDefault: true,
    imageRefs: 9,
    audioRefs: 3,
  },
]

// 引擎表本体 = 内置 + 运行时合并进来的引擎包。响应式，模板直接遍历。
export const VIDEO_ENGINES = reactive([...BUILTIN_ENGINES])

// 默认引擎由数据标记决定，内置表里恒有一条 isDefault
export const DEFAULT_VIDEO_ENGINE = BUILTIN_ENGINES.find((e) => e.isDefault) || BUILTIN_ENGINES[0]

// 后端下发的默认引擎（=「AI 模型配置」里标默认的那个视频工作流）。页面配哪个就用哪个；
// 拉取失败 / 未下发时退回内置默认。
let backendDefaultEngine = ''
export function setBackendDefaultEngine(value) {
  const v = String(value || '').trim()
  if (v) backendDefaultEngine = v
}
export function getBackendDefaultEngine() {
  return backendDefaultEngine || DEFAULT_VIDEO_ENGINE.value
}

/**
 * 把后端下发的引擎包合并进引擎表。
 * 同 value 只取第一份（内置优先），保证重复调用幂等。
 */
export function mergeEnginePacks(packs = []) {
  for (const p of Array.isArray(packs) ? packs : []) {
    const value = String(p?.value || '').trim()
    if (!value) continue
    if (VIDEO_ENGINES.some((e) => e.value === value)) continue
    VIDEO_ENGINES.push({
      value,
      kind: p.kind || VIDEO_ENGINE_KIND.GENERAL,
      label: p.label || value,
      short: p.short || p.label || value,
      desc: p.desc || '',
      coinLow: p.coinLow ?? null,
      coinHigh: p.coinHigh ?? null,
      workflowKey: String(p.workflowKey || '').trim(),
      isDefault: false,
      imageRefs: Math.max(1, Number(p.capabilities?.imageRefs ?? p.imageRefs) || 9),
      audioRefs: Math.max(0, Number(p.capabilities?.audioRefs ?? p.audioRefs) || 0),
    })
  }
}

export function getVideoEngine(value) {
  return VIDEO_ENGINES.find((e) => e.value === value) || DEFAULT_VIDEO_ENGINE
}

/** 该值是否已在引擎表里（内置 + 已合并的引擎包）。用于校验本地存的引擎选择。 */
export function isKnownVideoEngine(value) {
  const v = String(value || '').trim()
  return !!v && VIDEO_ENGINES.some((e) => e.value === v)
}

/**
 * 引擎包清单是否已落定（拉取成功或失败都算落定）。
 *
 * 为什么需要它：引擎包是【异步】拉取的，而引擎表初值只有内置引擎。冷启动时若立刻用
 * getVideoEngine() 校验本地存的选择，可插拔引擎（如双采 h3dual）还没合并进表，会被误判
 * 成「未知引擎」→ 回落默认 → 用户选的引擎被静默改写。凡是要做「这个引擎存不存在」的
 * 判断，都必须等本 Promise 落定后再做。
 */
let resolveReady = () => {}
export const enginePacksReady = new Promise((r) => { resolveReady = r })

// 计费文案：有区间写区间，没有就退化成中性表述（不暴露供应商名）
export function engineCostText(eng) {
  if (!eng) return ''
  if (eng.coinLow != null && eng.coinHigh != null) return `约 ${eng.coinLow}~${eng.coinHigh} 币/条`
  return '按所选引擎计费'
}

// 启动即拉取引擎包清单。失败静默：拉不到时内置引擎照常可用，
// 不因为一个可选引擎清单把出片页卡住。
// 无论成功/失败都会让 enginePacksReady 落定——依赖它的初值校验不能永远悬着。
api.getVideoEngines()
  .then((r) => {
    mergeEnginePacks(r?.engines || [])
    setBackendDefaultEngine(r?.defaultEngine)
  })
  .catch(() => {})
  .finally(() => {
    resolveReady()
  })
