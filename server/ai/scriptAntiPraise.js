// 剧本反捧杀条款（L7·v2 审计落地·2026-10-22 23:25）
//
// 零依赖叶子模块（同 eraAnchor.js / toneLexicon.js 的定位）。
//
// 反捧杀 = 防止 AI 编剧只会说好话、和稀泥、自我评价假阳性。
// 来源：skill sd-script-engine/six-stage-pipeline.md §10.1 + roundtable-review.md §1.11.2 禁用泛话清单。
// 精编适配：
// - 取单一禁用语清单；过站卡、五视角审稿、会诊警报属另一范畴（需建审稿环节才有落点，本次不做）
// - 单轮生成场景：禁用语原则改为「不当自我评价时不要用」
// - 平台当前剧本路径是"直接输出剧本"（无评估附言），禁用语主要约束改写要求/对话段解释等场景
//
// 消费点：doubao.js 三处生成路径（generateScript / rewriteScriptSegment / rewriteFullScript） + reviseScriptEdits。
// 1 行注入 = 「按且仅按用户要求改、自我感觉好不得漂浮」。

// 禁用语清单（来自 skill roundtable-review.md §1.11.2 与 six-stage-pipeline.md §10.1 双源交叉）
export const ANTI_PRAISE_BANNED = [
  '整体不错',
  '节奏可以',
  '人物还可以',
  '这个地方可以再加强一下',
  '建议再丰富一点',
  '很有潜力',
  '立意很好',
  '有潜力',
]

// 输出位置区分：生成 vs 改稿；后者更严（改稿不得和稀泥）
export function antiPraiseRule({ mode = 'generate' } = {}) {
  const bannedText = ANTI_PRAISE_BANNED.map((w) => `「${w}」`).join('、')
  const lines = ['\n\n【反捧杀纪律（硬约束）】']
  lines.push(`AI 编剧不得自我捧场。任何"自我评价/解释性补语"中禁止出现以下词语：${bannedText}。`)
  if (mode === 'rewrite' || mode === 'revise') {
    lines.push('改稿不是和稀泥：用户给的明确要求要彻底执行到位，未要求改的句子/段不得自作主张润色；任何降级或舍项须有据（用户要求/字数约束/可拍性约束），且在改稿中不主动声明"已优化"。')
    lines.push('禁止把"已经按你说的改了"做成水话——只按用户要求改地方，不"顺手美化"。')
  } else {
    lines.push('用户给了多少信息就写多少——把"未明确"的部分按短剧常见场景补具体细节，不要写"用 X 等元素展开"这种含糊话。')
  }
  return lines.join('\n')
}

// 不带入用户操作的简版（多数场景）
export function scriptAntiPraiseBlock() {
  return antiPraiseRule({ mode: 'generate' })
}