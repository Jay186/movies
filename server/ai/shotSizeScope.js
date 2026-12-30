// 景别 × 主体可见范围（方案 A · 通用版）
//
// 事实源：分镜规则快照 storyboard-rules.md §2.4「景别与表演幅度绑定」——
// 「每个景别只能写它装得下的东西。写入超出景别容纳范围的身体动作，模型会直接生成错误画面」。
//
// 为什么是「主体可见范围」而不是「身体部位」：
//   C 端用户可以写任何剧本——人形、动物、拟人、抽象角色（团子/精灵/机关人）、甚至纯物件。
//   人体部位表对非人形主体直接失效（项目内已有实证：2026-10-23 用人类词表卡动物，
//   69 条命中里 33 条是动物镜，属系统性误报）。真正通用的规律是「这一镜把主体拍到多大范围」，
//   它与主体是人、是动物、是抽象角色都无关。
//
// 判据是**序数比较**（声明档位 vs 景别上限），封闭枚举、零文本反推、不含任何剧本/角色/道具名。
//
// 已知边界（如实记录）：
//   1) 只对**有角色的镜**校验（characters 非空，结构化字段）。纯道具/环境镜不判——
//      物件尺度与身体尺度不可比（特写里拍全一枚硬币是正常的），扫描期可见「未核对」。
//   2) 模型若**漏报**（文字写了「空手垂立于身侧」却声明「局部」），序数比较抓不到——
//      这是「不反推文字」纪律的固有代价，靠提示词「必须覆盖文字里写到的范围」约束模型。
//   3) 景别先经平台 normalizeShotType 归一，不在本文件维护第二份景别清单。

import { normalizeShotType } from './shotTypes.js'

// 封闭枚举：从近到远 6 档（序数即大小）
export const VISIBLE_SCOPE_ENUM = Object.freeze(['细节', '局部', '上半', '大部', '全貌', '全貌+环境'])

// 各档位的英文释义（与创作契约 doubao.js visibleScope 定义同源口径）：
// 供英文写稿层（sixseg）输入约束使用，避免写稿模型对中文档位名自行猜义。
export const VISIBLE_SCOPE_EN_HINT = Object.freeze({
  细节: 'tiny detail only, e.g. eyes, lips, fingertips or surface texture',
  局部: 'one part of the subject, e.g. head and shoulders (or an object corner)',
  上半: 'upper half of the subject, head and chest',
  大部: 'most of the subject down to the waist',
  全貌: 'the complete subject / full body',
  '全貌+环境': 'full body together with the surrounding environment',
})
const RANK = Object.freeze(Object.fromEntries(VISIBLE_SCOPE_ENUM.map((name, i) => [name, i])))

// 归一后的景别（平台 4 档）→ 允许的最大可见范围。
// 特写/大特写 = 头肩（局部）；近景/中近景 = 头胸（上半）；中景 = 腰上（大部）；全景及以上 = 全貌+环境。
export const SHOT_SIZE_MAX_SCOPE = Object.freeze({
  特写: '局部',
  近景: '上半',
  中景: '大部',
  全景: '全貌+环境',
})

export function normalizeVisibleScope(raw) {
  const v = String(raw ?? '').trim()
  if (!v) return { ok: false, scope: '', invalid: false, empty: true }
  if (RANK[v] === undefined) return { ok: false, scope: '', invalid: true, empty: false }
  return { ok: true, scope: v, invalid: false, empty: false }
}

// 返回 { scope, errors, warnings, skipped }。
//   errors   → 打回重写（模型能改文字修好）：非法值、声明范围超出该景别上限。
//   warnings → 只告警不拦（模型修不了，不该让 C 端用户整场生成失败）：缺声明。
//   skipped  → 本镜无角色，不判。
export function checkVisibleScope({ shotType = '', raw = undefined, hasCharacter = true } = {}) {
  if (!hasCharacter) return { scope: '', errors: [], warnings: [], skipped: true, reason: 'no-character' }
  const norm = normalizeVisibleScope(raw)
  const errors = []
  const warnings = []
  if (norm.empty) {
    warnings.push('本镜未声明 visibleScope（主体可见范围）：景别容纳范围未核对；请在下次生成时输出 细节/局部/上半/大部/全貌/全貌+环境 之一')
    return { scope: '', errors, warnings, skipped: false, reason: 'missing' }
  }
  if (norm.invalid) {
    errors.push(`visibleScope「${String(raw).trim()}」非法：只能填「${VISIBLE_SCOPE_ENUM.join('、')}」之一`)
    return { scope: '', errors, warnings, skipped: false, reason: 'invalid' }
  }
  const size = normalizeShotType(shotType)
  const max = SHOT_SIZE_MAX_SCOPE[size]
  if (RANK[norm.scope] > RANK[max]) {
    errors.push(`景别「${size}」装不下「${norm.scope}」：${size}最多拍到「${max}」；` +
      `请改写 description/actionNote/finalFrame，把要求入画的范围收到「${max}」以内（景别由计划层锁定，不可改）`)
  }
  return { scope: norm.scope, errors, warnings, skipped: false, reason: '' }
}
