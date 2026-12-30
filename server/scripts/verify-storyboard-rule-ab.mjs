// 创作层规则 A/B 实验开关验证（零付费）：不发起任何 LLM 调用。
// 1) 纯函数：A 默认逐字不变；B 仅改预期规则块/打戏触发；纯空镜判据保守。
// 2) 真实 buildShotCreativeMessages：A/B 锁定字段 user 消息完全一致；默认调用与显式 A 一致。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = path.resolve(serverRoot, '..')
const generated = path.join(serverRoot, 'generated')

const {
  selectCreativeRuleBlocks, creativePromptBlocks, resolveCreativeCombatDecision,
  isPureEmptyShot, creativeWritingRulesFromText, actingPlanningRulesFromText, actingExecutionRulesFromText,
} = await import('../ai/storyboardRuleContext.js')
const { loadSkillRules, checkSkillRules } = await import('../ai/skillRules.js')
const rules = loadSkillRules()
assert.deepEqual(checkSkillRules(), [])

// 既有规则块基线核对：纯函数迁移未改变字符量
const realWriting = creativeWritingRulesFromText(rules.storyboard)
const realActingFull = actingExecutionRulesFromText(rules.acting)
assert.equal(realWriting.length, 945, '迁移后 creativeWritingRules 长度应与基线 945 一致')
assert.equal(realActingFull.length, 793, '迁移后 actingExecutionRules 长度应与基线 793 一致')
assert.equal(actingPlanningRulesFromText(rules.acting).length, 1297, '计划层表演规则基线 1297 不变')

// ── 1) 纯函数测试 ──
const baseArgs = { writingRules: 'WRITING_BLOCK', actingRules: 'ACTING_FULL_BLOCK', antiMorphText: 'MORPH_BLOCK', skillRules: rules }
for (const v of [undefined, '', 'unknown', 'baseline']) {
  assert.deepEqual(selectCreativeRuleBlocks({ ...baseArgs, variant: v }), {
    writingRules: 'WRITING_BLOCK', actingRules: 'ACTING_FULL_BLOCK', antiMorphText: 'MORPH_BLOCK', variant: '',
  }, '非 creative-slim 一律走 A')
}

const normalShot = { characters: ['甲'], propAssets: ['剑'] }
const slimNormal = selectCreativeRuleBlocks({ ...baseArgs, variant: 'creative-slim', current: normalShot })
assert.equal(slimNormal.writingRules, 'WRITING_BLOCK')
assert.equal(slimNormal.antiMorphText, 'MORPH_BLOCK', '非纯空镜 B 组保留 antiMorph')
assert.equal(slimNormal.actingRules.length, 442, 'B 组表演块只剩第二章听与反应（442 字）')
assert(slimNormal.actingRules.includes('## 二、听与反应'))
assert(!slimNormal.actingRules.includes('## 五、镜级表演行'))

assert.equal(isPureEmptyShot({ characters: [], propAssets: [] }), true)
assert.equal(isPureEmptyShot({ characters: [], propAssets: undefined }), false)
assert.equal(isPureEmptyShot({ characters: [], props: [] }), false)
assert.equal(isPureEmptyShot({ characters: ['甲'], propAssets: [] }), false)
const pureEmptyB = selectCreativeRuleBlocks({ ...baseArgs, variant: 'creative-slim', current: { characters: [], propAssets: [] } })
assert.deepEqual({ ...pureEmptyB, variant: undefined }, {
  writingRules: 'WRITING_BLOCK', actingRules: '', antiMorphText: '', variant: undefined,
})
assert.equal(creativePromptBlocks(pureEmptyB).acting, '', '空镜 B 组不留空表演标题')

const aWrapped = creativePromptBlocks(selectCreativeRuleBlocks({ ...baseArgs, variant: '' }))
assert.deepEqual(aWrapped, {
  antiMorph: 'MORPH_BLOCK\n',
  writing: 'WRITING_BLOCK',
  acting: '【表演执行规则（表演规则原文·逐条执行）】\nACTING_FULL_BLOCK\n',
})

const fixtures = [
  {
    name: '文戏原文但计划摘要含对抗词（B 不应误吃打戏）',
    current: { scriptSpan: '两人坐下低声说话。', visualIntent: '激烈打斗拳拳到肉的对峙', purpose: '制造冲突', dialogue: [{ text: '你怎么才来' }] },
    sceneCombatStyleTag: '', expectAInject: true, expectBMode: '',
  },
  {
    name: '纯空镜看窗外（A/B 均不注入）',
    current: { scriptSpan: '窗外雨声淅沥，烛火轻轻晃动。', visualIntent: '安静氛围', purpose: '转场', characters: [], propAssets: [] },
    sceneCombatStyleTag: '', expectAInject: false, expectBMode: '',
  },
  {
    // A 原文判 general 档（reScore=1 未达 real 阈值 2），B 纯减法保留与 A 相同的 general 档
    name: '原文本身打戏、A 判通用档（B 保留同档注入）',
    current: { scriptSpan: '甲挥拳打向乙，乙侧身格挡后反击。', actionIntent: { action: '挥拳格挡' }, visualIntent: '近身交锋' },
    sceneCombatStyleTag: 'real', expectAInject: true, expectBMode: 'general',
  },
  {
    // B 是纯减法：A 未注入的镜 B 也绝不新增，防止小样本 B 反而注入新打戏规则。
    name: 'A 漏判的短打戏（B 保持减法不新增）',
    current: { scriptSpan: '两人拔剑交锋，剑气纵横。', visualIntent: '斗剑' },
    sceneCombatStyleTag: 'xuanhuan', expectAInject: false, expectBMode: '',
  },
  {
    name: '原文打戏但场级未分专档 → 通用档',
    current: { scriptSpan: '甲挥拳猛击，乙闪避格挡还击。', visualIntent: '对抗' },
    sceneCombatStyleTag: '', expectAInject: true, expectBMode: 'general',
  },
]
for (const f of fixtures) {
  const a = resolveCreativeCombatDecision({ variant: '', current: f.current, sceneCombatStyleTag: f.sceneCombatStyleTag })
  assert.deepEqual(a, resolveCreativeCombatDecision({ current: f.current, sceneCombatStyleTag: f.sceneCombatStyleTag }), `fixture[${f.name}] 缺省必须等于 A`)
  assert.equal(a.mode !== '', f.expectAInject, `fixture[${f.name}] A 组判定不符合预期`)
  const b = resolveCreativeCombatDecision({ variant: 'creative-slim', current: f.current, sceneCombatStyleTag: f.sceneCombatStyleTag })
  assert.equal(b.mode, f.expectBMode, `fixture[${f.name}] B 组判定不符合预期`)
  assert(!b.mode || b.mode === a.mode, 'B 组若注入打戏档，档位必须与 A 完全相同（严格减法）')
}

// ── 2) 实际 buildShotCreativeMessages 校验（DB 用副本，零 LLM 调用） ──
const sourceDbPath = process.env.DB_PATH || path.join(serverRoot, 'data.db')
assert(fs.existsSync(sourceDbPath), `找不到源数据库用于临时副本：${sourceDbPath}`)
fs.mkdirSync(generated, { recursive: true })
const workDir = fs.mkdtempSync(path.join(generated, 'verify-rule-ab-'))
const copyPath = path.join(workDir, 'data.db')
for (const suffix of ['', '-wal', '-shm']) {
  if (fs.existsSync(sourceDbPath + suffix)) fs.copyFileSync(sourceDbPath + suffix, copyPath + suffix)
}
process.env.DB_PATH = copyPath
let copiedDbOpened = null
try {
  const { config } = await import('../config.js')
  config.db.path = copyPath
  const doubao = await import('../ai/doubao.js')
  const { antiMorphDriftRule } = await import('../ai/storyboardRules.js')
  const { getDB } = await import('../db.js')
  copiedDbOpened = getDB()
  assert.equal(antiMorphDriftRule().length, 930, 'antiMorphDriftRule 文本长度基线 930')

  const baseRealBlocks = { writingRules: realWriting, actingRules: realActingFull, antiMorphText: antiMorphDriftRule(), skillRules: rules }
  const assertPromptIdentity = (label, current) => {
    const commonArgs = {
      current, shotNumber: current.shotNumber || '1-1', blockingPlan: '【人物初始位】甲坐桌旁', style: '写实',
      assetListPrompt: '【资产清单】甲', renderMediumRule: '', beatFacts: [], locationRefs: [],
    }
    const defaultCall = doubao.buildShotCreativeMessages(commonArgs)
    const explicitA = doubao.buildShotCreativeMessages({
      ...commonArgs,
      creativeTextBlocks: selectCreativeRuleBlocks({ ...baseRealBlocks, variant: '' }),
    })
    assert.deepEqual(defaultCall, explicitA, `${label}：A 默认调用与实际 A 块装配结果必须逐字一致`)

    const bCall = doubao.buildShotCreativeMessages({
      ...commonArgs,
      creativeTextBlocks: selectCreativeRuleBlocks({ ...baseRealBlocks, variant: 'creative-slim', current }),
    })
    assert.equal(bCall[1].content, defaultCall[1].content, `${label}：A/B 锁定字段 user 消息必须逐字一致`)
    return { aSystem: defaultCall[0].content.length, bSystem: bCall[0].content.length }
  }

  const normalMsg = assertPromptIdentity('常规有角色镜', {
    shotNumber: '1-1', duration: 4, scriptSpan: '甲坐在桌边低声说：你来了。', visualIntent: '刻画重逢的迟疑',
    purpose: '建立关系', characters: ['甲'], propAssets: ['茶杯'], goal: '让甲安心 | 防备 | 安抚 | 甲微微点头',
    shotType: '中景', cameraAngle: '侧45度', cameraElevation: '平视', lens: '标准 35mm', cameraMovement: '固定',
    dialogue: [{ character: '甲', text: '你来了。', offscreen: false }], actionIntent: { subject: '甲', action: '抬头', target: '乙' },
  })
  const expectedNormalDelta = creativePromptBlocks({ actingRules: realActingFull }).acting.length
    - creativePromptBlocks({ actingRules: slimNormal.actingRules }).acting.length
  assert.equal(normalMsg.aSystem - normalMsg.bSystem, expectedNormalDelta, '常规镜 B 只省掉第五章块差异')
  assert.equal(expectedNormalDelta, 351)

  const emptyMsg = assertPromptIdentity('纯空镜', {
    shotNumber: '1-2', duration: 3, scriptSpan: '风吹动窗外竹叶，烛光摇曳。', visualIntent: '氛围空镜',
    characters: [], propAssets: [], goal: '', shotType: '全景', cameraAngle: '正面', cameraElevation: '平视', lens: '标准 35mm',
  })
  const fullWrapped = creativePromptBlocks(selectCreativeRuleBlocks({ ...baseRealBlocks, variant: '' }))
  const emptyWrapped = creativePromptBlocks(selectCreativeRuleBlocks({ ...baseRealBlocks, variant: 'creative-slim', current: { characters: [], propAssets: [] } }))
  const expectedEmptyDelta = (fullWrapped.antiMorph.length - emptyWrapped.antiMorph.length)
    + (fullWrapped.acting.length - emptyWrapped.acting.length)
  assert.equal(emptyMsg.aSystem - emptyMsg.bSystem, expectedEmptyDelta, '纯空镜 B 省掉 antiMorph 与整块表演段')

  try { copiedDbOpened?.close?.() } catch { /* ignore */ }
  copiedDbOpened = null
  console.log('message assembly OK', { normalMsg, emptyMsg })
} finally {
  try { copiedDbOpened?.close?.() } catch { /* ignore */ }
  try { fs.rmSync(workDir, { recursive: true, force: true }) } catch { /* Windows 句柄占用时由 generated 覆盖 */ }
}

// 静态接线断言：variant 与场级打戏信号确实流进主生成创作链路与指纹
{
  const src = fs.readFileSync(path.join(repoRoot, 'server/ai/doubao.js'), 'utf8')
  assert(src.includes('resolveCreativeCombatDecision({'), 'buildAndRun 未接入统一打戏判定函数')
  assert(src.includes('creativeRuleVariant: normalizeCreativeRuleVariant(options.creativeRuleVariant)'), 'singleCtx / 指纹未传 creativeRuleVariant')
  assert(src.includes('sceneCombatStyleTag,'), 'singleCtx 未传场级打戏定档')
}

console.log('verify-storyboard-rule-ab OK')
