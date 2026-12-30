// 计划层规则按场路由验证（零付费、零 DB）：默认路径与 1.7.12 基线逐字量一致；
// 无台词场省略纯台词章节、单演员场省略群像章节；标题缺失仍硬抛错。
import assert from 'node:assert/strict'
import { loadSkillRules, checkSkillRules } from '../ai/skillRules.js'
import { storyboardRuleContext } from '../ai/storyboardRuleContext.js'

const rules = loadSkillRules()
assert.deepEqual(checkSkillRules(), [], '规则快照 sha256/完整性必须通过')

const base = storyboardRuleContext(rules)
// 基线字符量（manifest 1.7.12 实测）：默认路径必须与改造前一致；规则快照升级后同步更新。
assert.equal(base.plan.length, 20542, '默认 plan 长度与基线不一致（默认路径必须逐字不变）')
assert.equal(base.decisionPlan.length, 3326)
assert.equal(base.visualQualityPlan.length, 3208)
assert(base.plan.includes('## 十、台词约束'))
assert(base.plan.includes('## 十二、台词镜神态铁律与神态-动作供给库'))
assert(base.plan.includes('## 七、人物群像管理'))

const noDlg = storyboardRuleContext(rules, { hasDialogue: false })
assert.equal(noDlg.plan.length, 14806, '无台词场应省略台词章节（基线 20542 → 14806）')
assert(!noDlg.plan.includes('## 十、台词约束'))
assert(!noDlg.plan.includes('## 十一、站桩说话禁令与长镜头拆分'))
assert(!noDlg.plan.includes('## 十二、台词镜神态铁律与神态-动作供给库'))
assert(!noDlg.plan.includes('## 十三、对话戏节奏律'))
assert(noDlg.plan.includes('## 十四、人物表演约束'), '非台词章节不应被误删')
assert.equal(noDlg.decisionPlan, base.decisionPlan)
assert.equal(noDlg.visualQualityPlan, base.visualQualityPlan)

const solo = storyboardRuleContext(rules, { singleActor: true })
assert.equal(solo.plan.length, 20068, '单演员场应只省略群像章节（基线 20542 → 20068）')
assert(!solo.plan.includes('## 七、人物群像管理'))
assert(solo.plan.includes('## 十、台词约束'))

const both = storyboardRuleContext(rules, { hasDialogue: false, singleActor: true })
assert.equal(both.plan.length, 14332)
assert(!both.plan.includes('## 七、人物群像管理'))
assert(!both.plan.includes('## 十、台词约束'))

// 未知/缺省上下文一律按全量（保证旧调用方与检查点指纹输入默认不变）
assert.deepEqual(storyboardRuleContext(rules, {}), base)
assert.deepEqual(storyboardRuleContext(rules, { hasDialogue: undefined, singleActor: undefined }), base)
assert.deepEqual(storyboardRuleContext(rules, { hasDialogue: true, singleActor: false }), base)
assert.equal(storyboardRuleContext(rules).plan, base.plan, '缓存不得污染默认输出')

// 标题缺失（装配与快照脱节）仍必须硬抛错，不能静默漏规则
const broken = { ...rules, storyboard: rules.storyboard.replace('## 七、人物群像管理', '## 七、人物群像') }
assert.throws(() => storyboardRuleContext(broken, { singleActor: true }), /未唯一匹配/)

console.log(`verify-storyboard-rules-routing OK · rules ${rules.version} · plan ${base.plan.length} → noDialogue ${noDlg.plan.length} → singleActor ${solo.plan.length} → both ${both.plan.length}`)
