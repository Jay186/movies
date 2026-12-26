// 情绪锚点 → 核心机位组合：签名表（2026-11-07）
// ---------------------------------------------------------------------------
// 设计原则：**表内容不进代码**。E01~E15 的核心组合是规则事实，唯一事实源是
// `server/ai/rules/manju-laoli/decision-rules.md`（第二节基础表 + 第三节进阶表）。
// 本模块只做两件事：
//   ① 从规则正文解析出「ID → 情境名 + 核心组合原文」；
//   ② 用**语言事实映射**把原文翻成可机器判定的字段签名：
//      全景 → 景别档；低角度/仰拍 → 仰拍族；俯拍 → 俯拍族；过肩 / 正面居中 / 对称居中 → 机位。
// 规则改了（比如 E12 换成仰拍），本模块跟着变，代码里不存在第二份表。
//
// 刻意不映射的要素（判不了就不判，宁可漏检也不制造无法收敛的误报）：
//   · 大光圈 / 逆光剪影 / 空旷留白 / 手持 / 快切 / 缓推 —— 镜头字段里没有对应枚举；
//   · 焦段（长焦）—— 平台六档焦段与景别无强制绑定（85mm 既配中景也配特写），
//     按 mm 反推「长焦」会误伤合法选型；
//   · 中景 —— 与近景只差一档，且 E01 的辨识点在仰拍而非景别。
//
// 解析失败即抛错：静默跳过 = 防线无声失效（同 skillRules 的「缺失即硬失败」口径）。
import { loadSkillRules } from './skillRules.js'

// 规则快照里 E01~E15 共 15 行（12 基础 + 3 进阶）；行数不符即说明表格结构变了，
// 解析结果不可信——宁可报错，也不要拿着半张表去判分镜。
const REQUIRED_ANCHOR_COUNT = 15

// 表格行：| **E02** | 反派登场 | 全景 + 低角度 + 逆光剪影 + 静态 | A1 正面居中 | …
const ANCHOR_ROW_RE = /^\|\s*\*\*(E\d{2})\*\*\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|/gm

const ELEVATION_REQUIRED = { up: '仰拍（微仰/仰拍/大仰角）', down: '俯拍（微俯/俯拍/大俯角）' }
const ELEVATION_SHORT = { up: '仰拍', down: '俯拍' }

// 景别族：wide=远景/全景档。用词形判而非枚举清单——平台景别词都带「全景/远景」词根
// （大远景/远景/大全景/全景/中全景），单独维护一份清单等于给景别枚举做第二份副本；
// 词形判还顺带兼容模型写的括号注解（「全景（带环境）」）。
const WIDE_SHOT_RE = /全景|远景/

let cache = null

function signatureFromCombo(combo) {
  const sig = {}
  if (/过肩/.test(combo)) sig.cameraAngle = ['过肩']
  else if (/正面居中|对称居中/.test(combo)) sig.cameraAngle = ['正面']
  if (/低角度|仰拍/.test(combo)) sig.elevation = 'up'
  else if (/俯拍/.test(combo)) sig.elevation = 'down'
  if (/全景/.test(combo)) sig.shotType = 'wide'
  return sig
}

export function anchorSignatures() {
  if (cache) return cache
  const decisionText = String(loadSkillRules().decision || '')
  const map = new Map()
  for (const m of decisionText.matchAll(ANCHOR_ROW_RE)) {
    const id = m[1]
    if (map.has(id)) continue
    const name = m[2].trim()
    const combo = m[3].trim()
    map.set(id, { id, name, combo, ...signatureFromCombo(combo) })
  }
  if (map.size !== REQUIRED_ANCHOR_COUNT) {
    throw new Error(
      `[anchorSignatures] 从 decision-rules.md 解析到 ${map.size} 个情境锚点，应为 ${REQUIRED_ANCHOR_COUNT} 个\n`
      + '  ——规则表格结构可能已变（列顺序/加粗写法不同），机检不能靠半张表判分镜。\n'
      + '  修复：核对 decision-rules.md 第二/三节表格是否仍是「| **E## | 情境名 | 核心组合 | …」；'
      + '或同步调整本模块的 ANCHOR_ROW_RE。'
    )
  }
  cache = map
  return cache
}

export function anchorSpecOf(id) {
  return anchorSignatures().get(String(id || '').trim()) || null
}

// 区间文案（「E01~E15」）由实际解析结果生成，不在报错文案里另抄一遍编号范围。
export function anchorRangeText() {
  const ids = [...anchorSignatures().keys()]
  return `${ids[0]}~${ids[ids.length - 1]}`
}

// 机位派生（2026-11-08 P0 治根）：锚点 → 机位字段值，供生成期直接落字段。
// 规则本意就是「核心组合锁死机位」（decision-rules.md 设计意图），此前本模块只用于
// 事后校验（anchorSignatureViolations），机位仍由模型自由写 → 锚点/机位双事实源必然脱钩。
// 派生只输出签名已映射的三项；焦段/运镜无对应枚举（见头部「刻意不映射」），不派生、不臆造。
export function deriveCameraFromAnchor(anchorId) {
  const spec = anchorSpecOf(anchorId)
  if (!spec) return null
  const out = {}
  if (spec.cameraAngle) out.cameraAngle = spec.cameraAngle[0]
  if (spec.elevation) out.cameraElevation = ELEVATION_SHORT[spec.elevation]
  if (spec.shotType === 'wide') out.shotType = '全景'
  return Object.keys(out).length ? out : null
}

// 主镜/辅助镜（规则：每个节拍至少 1 主镜落地核心组合，辅助镜允许偏离）。
// 复用既有 shots.shot_role 列；空值按主镜处理——旧数据没有角色标记时不能靠留空绕过主镜纪律。
export function isMainAnchorShot(row = {}) {
  const role = String(row.shotRole ?? row.shot_role ?? '').trim()
  return role !== '辅助镜'
}

// 提示词用：15 个 ID 的完整清单（情境名 + 核心组合原文），内容全部来自规则快照。
// 用「｜」分隔而非括号——情境名本身可能带括号（E13 异化失控（库布里克式）），
// 再套一层括号会读成两层嵌套。
export function anchorCatalogText() {
  return [...anchorSignatures().values()].map((a) => `${a.id} ${a.name}｜${a.combo}`).join(' / ')
}

// 提示词用：只有被机检核销的那几项（短写法，如「E02 全景+仰拍」）。
export function anchorFieldRuleText() {
  return [...anchorSignatures().values()]
    .filter((a) => a.cameraAngle || a.elevation || a.shotType)
    .map((a) => `${a.id} ${signatureShortText(a)}`)
    .join('；')
}

export function signatureShortText(spec) {
  const parts = []
  if (spec.elevation) parts.push(ELEVATION_SHORT[spec.elevation])
  if (spec.cameraAngle) parts.push(spec.cameraAngle.join('/'))
  if (spec.shotType === 'wide') parts.push('全景')
  return parts.join('+')
}

function elevationFamilyOf(value) {
  const text = String(value || '').trim()
  if (!text || text === '平视') return 'flat'
  if (/仰/.test(text)) return 'up'
  if (/俯/.test(text)) return 'down'
  return 'other'
}

const isWideShot = (value) => WIDE_SHOT_RE.test(String(value || ''))

// 返回签名不符项数组：[{ field, actual, required, requiredShort }]
// 口径：锚点由规则表定，机位字段由模型填；这里只回答「两者是否在说同一件事」。
export function anchorSignatureViolations(anchor, fields = {}) {
  const spec = anchorSpecOf(anchor)
  if (!spec) return []
  const out = []
  // 机位取值用「包含」而非「相等」：模型会写「正面（略偏右）」这类枚举加注解，
  // 严格相等会把合法写法判成脱钩（误报面）。
  if (spec.cameraAngle && !spec.cameraAngle.some((v) => String(fields.cameraAngle || '').includes(v))) {
    out.push({ field: 'cameraAngle', actual: fields.cameraAngle || '（空）', required: spec.cameraAngle.join(' / '), requiredShort: spec.cameraAngle.join('/') })
  }
  if (spec.elevation) {
    const family = elevationFamilyOf(fields.elevation)
    if (family !== spec.elevation) {
      out.push({ field: 'cameraElevation', actual: fields.elevation || '（空＝平视）', required: ELEVATION_REQUIRED[spec.elevation], requiredShort: ELEVATION_SHORT[spec.elevation] })
    }
  }
  if (spec.shotType === 'wide' && !isWideShot(fields.shotType)) {
    out.push({ field: 'shotType', actual: fields.shotType || '（空）', required: '全景（远景/全景档）', requiredShort: '全景' })
  }
  return out
}
