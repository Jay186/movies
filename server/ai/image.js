import { ziklGenerateImage, ziklEditImage } from './ziklImage.js'
import { getImageEntry, getDefaultImageEntry, getEffectiveImageAccount } from '../modelConfig.js'
import { NO_TEXT_RULE } from './storyboardSheet.js'

// 生图通道唯一走「AI 模型配置」的图片条目（OpenAI 兼容聚合网关）。
// 运行期不再回退 .env：无可用条目或通道未配真实 Key → 抛可读 400，由路由层映射给前端。
const QMX_PROVIDER = 'qimingxing'

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 })
}

function normalizeEntryId(v) {
  if (typeof v === 'number' && Number.isInteger(v) && v > 0) return v
  if (typeof v === 'string' && /^\d+$/.test(v.trim())) return Number(v.trim())
  return null
}

// 入参为 ai_model_entries.id（前端下发的生图条目 id）→ 按条目解析；
// 旧渠道字符串（非数字条目 id）或找不到条目 / 条目已停用 → 回落默认生图条目；
// 无可用条目或通道未配 Key → 明确报错，绝不静默套用 .env。
export function resolveProvider(options = {}) {
  const id = normalizeEntryId(options.provider) ?? normalizeEntryId(options.model)
  const picked = id != null ? getImageEntry(id) : null
  const entry = picked && picked.enabled ? picked : getDefaultImageEntry()
  if (!entry) {
    throw badRequest('生图模型未配置：请在「AI 模型配置」的「生图通道」里添加并启用至少一个生图模型')
  }
  const account = getEffectiveImageAccount()
  if (!account.configured) {
    throw badRequest('生图通道未配置：请在「AI 模型配置」里为「生图通道」填写 API Key')
  }
  return {
    provider: QMX_PROVIDER,
    model: entry.model_id,
    entry,
    baseURL: account.baseURL,
    apiKey: account.apiKey,
  }
}

// 尺寸能力降级（2026-12-24）：聚合网关按「档位」限制尺寸——资产图默认 1536x1024 会被归入
// 2K 档并被拒（实测 "Image size 2K is not supported in this group; the maximum is 1K"），
// 此前这类错误直接失败，用户只能改 .env 或换模型。这里做一次确定性降级重试：
// 仅当错误明确指向「尺寸不被支持」且本次确实显式指定了尺寸时，降到 1024x1024 再试一次；
// 仍失败则抛出最后一次的真实错误。不做多档试探，避免一次出图变成多次计费。
const SIZE_CAP_RE = /image size[^\n]*not supported|size[^\n]*is not supported|maximum is\s*\d+\s*k/i
const DOWNGRADE_SIZE = '1024x1024'

async function withSizeDowngrade(run, options = {}) {
  try {
    return await run(options)
  } catch (e) {
    const message = String(e?.message || e || '')
    const current = String(options?.size || '').trim()
    if (!current || current === DOWNGRADE_SIZE || !SIZE_CAP_RE.test(message)) throw e
    console.warn(`[image] 尺寸 ${current} 被通道拒绝（${message.slice(0, 140)}），降级为 ${DOWNGRADE_SIZE} 重试一次`)
    return run({ ...options, size: DOWNGRADE_SIZE })
  }
}

export async function generateImage(prompt, options = {}) {
  const resolved = resolveProvider(options)
  console.log('[generateImage] provider=', resolved.provider, '| model=', resolved.model, '| options.provider=', options.provider, '| prompt=', String(prompt).slice(0, 60))
  return withSizeDowngrade((opts) => ziklGenerateImage(prompt, {
    ...opts,
    baseURL: resolved.baseURL,
    apiKey: resolved.apiKey,
    model: resolved.model,
  }), options)
}

export async function generateStoryboardImage(prompt, imageList = [], options = {}) {
  // 通用禁字规则（问题3 治本）：分镜/场景/资产图都不该出现文字（招牌/水印/字幕/编号等）。
  // prompt 已含禁字规则的不重复注入（storyboardSheet 自带的 NO_TEXT_RULE 不会重复加）。
  let finalPrompt = prompt
  if (!/禁止.*文字|no[^a-z]*text|no[^a-z]*signage/i.test(finalPrompt)) {
    finalPrompt = finalPrompt + '\n' + NO_TEXT_RULE
  }
  const resolved = resolveProvider(options)
  console.log('[generateStoryboardImage] provider=', resolved.provider, '| model=', resolved.model, '| refs.len=', imageList.length, '| prompt=', String(prompt).slice(0, 60))
  return withSizeDowngrade((opts) => ziklEditImage(imageList, finalPrompt, {
    ...opts,
    baseURL: resolved.baseURL,
    apiKey: resolved.apiKey,
    model: resolved.model,
  }), options)
}
