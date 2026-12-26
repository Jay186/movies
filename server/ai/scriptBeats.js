// 剧本拍点构建（批次1 · 剧本合同化第一层）：把 parseScriptDocument 的 blocks 确定性展开成
// 有稳定身份的行级拍点。定位与边界：
//   · 纯函数、无 DB / 无 LLM / 无 config。拍点 = 「行」级事实；行内语义事实（背对/接触/
//     终局状态）由批次2 的 LLM 抽取 + 用户核对落 requirements_json，不在这里做文本反推。
//   · kind 三值：action / dialogue / freeze。freeze 判定 = 解析期元标签降级标记（isMetaLabel
//     命中「定格」类标签）或「定格」格式词开头——红果定格标记与 TRANSITION_RE 的
//     切至/淡入/闪回同类，属剧本格式词汇，非业务词表。
//   · beat_key = stableKey + kind + 归一化正文哈希（同文重复行带序号）：行移动不变键、
//     正文一改换键（旧绑定自然失效、由覆盖机检报出），不靠数组下标当永久身份。
import { normalizeMetaLabels } from './scriptMetaLabelDefaults.js'
import { isScriptMetaActionLine } from './scriptDocument.js'

const FREEZE_PREFIX_RE = /^[△∆]*\s*定格/

// 归一化：剥全部空白与标点（含动作前缀符号），比对口径与 spanCoverage「宁可漏报不误报」一致。
export function normalizeBeatText(text) {
  return String(text || '')
    .replace(/[\t\s]+/g, '')
    .replace(/[「」『』“”‘’""''（）()：:，,。；;、！？!?…—·\-～~「」△∆]/g, '')
    .toLowerCase()
}

function shortHash(s) {
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0
  return (h >>> 0).toString(36)
}

// 行块 → 拍点类型；非内容块（transition/beat/unknown）返回 null 不成拍。
export function beatKindOf(block) {
  if (!block) return null
  if (block.type === 'dialogue') return 'dialogue'
  if (block.type !== 'action') return null
  const text = String(block.text || '')
  if (FREEZE_PREFIX_RE.test(text)) return 'freeze'
  if (block.metaLabel && normalizeMetaLabels([block.metaLabel]).join('').includes('定格')) return 'freeze'
  return 'action'
}

// document = parseScriptDocument 产物。输出按剧本次序展开的拍点行（含 stableKey）。
export function buildScriptBeats(document) {
  const scenes = Array.isArray(document?.scenes) ? document.scenes : []
  const out = []
  for (const scene of scenes) {
    const stableKey = String(scene?.stableKey || '')
    if (!stableKey) continue
    const seen = new Map()
    let ordinal = 0
    for (const block of scene.blocks || []) {
      const kind = beatKindOf(block)
      if (!kind) continue
      const text = String(block.text || '').trim()
      if (!text) continue
      // 人物/道具/天气/时长等结构化元信息行不是故事拍点（口径同红果序列化排除清单）
      if (kind !== 'dialogue' && isScriptMetaActionLine(text)) continue
      const norm = normalizeBeatText(text)
      if (!norm) continue
      const occ = seen.get(norm) || 0
      seen.set(norm, occ + 1)
      ordinal += 1
      out.push({
        stableKey,
        beatKey: `${stableKey}#${kind}#${shortHash(norm)}${occ ? `#${occ}` : ''}`,
        ordinal,
        kind,
        sourceText: text,
        sourceStart: Number(block.span?.lineStart ?? 0),
        sourceEnd: Number(block.span?.lineEnd ?? 0),
        actors: kind === 'dialogue' ? [String(block.speaker || '').trim()].filter(Boolean) : [],
      })
    }
  }
  return out
}
