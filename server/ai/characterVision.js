// 角色参考图 → description 的视觉校正：只补/纠图中可见的身体与面部结构，不新增第二事实源。
// 视觉模型不可用或回复无效时原样放行，换图本身不因此失败。
import { config } from '../config.js'
import { getEffectiveLlm } from '../modelConfig.js'
import { chatCompletion } from './doubao.js'
import { readFrameBuffer } from './geometryQc.js'
import { parseJsonLoose } from './shared.js'

const SYSTEM_PROMPT = `You verify and repair a character's Chinese appearance description against the attached reference image.
The image is the sole authority for visible anatomy, both body and face. Only correct or add facts about torso/body shape, limb count and type, hand/paw morphology (including the number and separateness of fingers/digits), natural stance, and the set of facial features actually visible.
For the face, describe it as one continuous surface and state the complete, closed list of features it carries (for example "整张脸为连续的X色面，仅有…"), so a reader can tell exactly which features this character has. If the current description already makes that closed set clear, keep it as is; otherwise add only that clause. Never point-name a feature the image does not show, and never use visibility-negation wording such as "no X" — naming an absent feature makes generation models draw it.
Do not infer occluded anatomy and do not fill gaps from species or style stereotypes. Preserve every other existing trait and its wording unless it directly contradicts the visible anatomy.
If no correction is needed, return the original description unchanged.
Return ONLY JSON: {"description":"完整的中文外观描述"}`

export async function correctCharacterDescriptionFromImage({ name = '', description = '', imageUrl = '', episodeId = null } = {}) {
  const original = String(description || '').trim()
  try {
    const llm = getEffectiveLlm()
    if (!llm.configured || !llm.vision) return { changed: false, description: original, reason: '文本通道未配置视觉能力' }
    const image = await readFrameBuffer(imageUrl)
    if (!image) return { changed: false, description: original, reason: '参考图读取失败' }
    const raw = await chatCompletion([
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: [
        { type: 'text', text: `角色名：${String(name || '').trim()}\n现有中文外观描述：${original || '（空）'}` },
        { type: 'image_url', image_url: { url: `data:${image.mime};base64,${image.buf.toString('base64')}` } },
      ] },
    ], {
      temperature: 0,
      maxTokens: null,
      timeoutMs: config.timeouts?.llm?.short,
      // 瞬时错误重试（2026-11-10）：短调用一次 524/网络抖动不该浪费本已成功的视觉校正
      maxAttempts: 2,
      disableThinking: true,
      responseFormat: { type: 'json_object' },
      usageContext: { task: 'character-vision', episodeId },
    })
    const corrected = String(parseJsonLoose(raw, null)?.description || '').trim()
    if (!corrected) return { changed: false, description: original, reason: '视觉模型未返回有效描述' }
    return { changed: corrected !== original, description: corrected }
  } catch (e) {
    console.warn(`[characterVision] 角色「${name}」描述校正跳过:`, e?.message || e)
    return { changed: false, description: original, reason: String(e?.message || e) }
  }
}
