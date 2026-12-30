// 反应时间预算 + 导演意图进简报 回归（零 LLM；DB 指向临时空库，不碰生产 data.db）：
//   node server/scripts/verify-reaction-pacing-and-repair.mjs
// 覆盖 2026-12-28 复核修正：
//   ① 台词贴切点告警：画外/无人反应豁免、留足尾拍豁免、有反应事件豁免；
//   ② 群像时长告警：只判主变化为群像反应的镜（定场/准备镜豁免）；
//   ③ 简报：purpose / shot_role / 【修复要求】进简报，directorBriefIssues 能反查缺失。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-verify-reaction-'))
process.env.DB_PATH = path.join(tmpDir, 'verify.db')

const { reactionPacingIssues, timingSource } = await import('../ai/shotTimingPlan.js')
const { buildIrBrief, directorBriefIssues } = await import('../ai/ctxirBrief.js')

const makeShot = ({ chars = ['沈青梧', '宗正寺卿'], dialogue = [], goal, events, tailHold = 0, actionNote = '她直起身后开口' }) => {
  const shot = { shotNumber: 'T', characters: chars, dialogue, goal, action_note: actionNote }
  shot.timingPlan = { version: 1, tailHoldSeconds: tailHold, events, source: timingSource(shot, dialogue) }
  return shot
}
const codesOf = (shot) => reactionPacingIssues(shot).map((i) => i.code)

const dlg = [{ character: '沈青梧', text: '这不是皇子。', tone: '低沉' }]
const baseEvents = [
  { id: 'act_main', kind: 'action', phase: 'execution', after: [], offsetSeconds: 0, durationSeconds: 1.0, reason: '直起身', visibleEvidence: '沈青梧从案前直起身' },
  { id: 'dlg_1', kind: 'dialogue', dialogueIndex: 0, after: ['act_main'], offsetSeconds: 0, reason: '按原文顺序发声' },
]

try {
  const tailShot = makeShot({ dialogue: dlg, goal: '目标|障碍|战术|宗正寺卿身形一僵', events: baseEvents })
  assert.deepEqual(codesOf(tailShot), ['DIALOGUE_TAIL_NO_REACTION'], '台词贴切点 + 画内反应无时间 → 应报')

  const offscreen = makeShot({ dialogue: dlg, goal: '目标|障碍|战术|宗正寺卿在画外屏息凝听', events: baseEvents })
  assert.deepEqual(codesOf(offscreen), [], '反应段写明画外 → 不应报')

  const nobody = makeShot({ dialogue: dlg, goal: '目标|障碍|战术|周围空气凝住，无人敢接腔', events: baseEvents })
  assert.deepEqual(codesOf(nobody), [], '反应段写明无人/无反应 → 不应报')

  const withTail = makeShot({ dialogue: dlg, goal: '目标|障碍|战术|宗正寺卿身形一僵', events: baseEvents, tailHold: 0.5 })
  assert.deepEqual(codesOf(withTail), [], '留足尾拍（≥0.4s）→ 不应报')

  const withReaction = makeShot({
    dialogue: dlg,
    goal: '目标|障碍|战术|宗正寺卿身形一僵',
    events: [...baseEvents, { id: 'react_receiver', kind: 'action', phase: 'reaction', after: ['dlg_1'], offsetSeconds: 0, durationSeconds: 0.5, reason: '接收者反应', visibleEvidence: '宗正寺卿身形一僵' }],
  })
  assert.deepEqual(codesOf(withReaction), [], '已有反应事件 → 不应报')

  const groupShot = makeShot({
    chars: ['沈青梧', '宗正寺卿', '百官'],
    goal: '目标|障碍|战术|宗正寺卿与百官齐齐抬头僵住',
    events: [{ id: 'act_main', kind: 'action', phase: 'execution', after: [], offsetSeconds: 0, durationSeconds: 1.2, reason: '群像反应', visibleEvidence: '百官齐齐抬头→沈青梧' }],
  })
  assert.deepEqual(codesOf(groupShot), ['GROUP_REACTION_TOO_SHORT'], '主变化是群像反应且过短 → 应报')

  const establishShot = makeShot({
    chars: ['沈青梧', '宗正寺卿', '百官'],
    goal: '目标|障碍|战术|百官跪伏地面低首屏息无声，宗正寺卿侍立一侧紧绷不敢动',
    events: [{ id: 'act_main', kind: 'action', phase: 'execution', after: [], offsetSeconds: 0, durationSeconds: 1.2, reason: '定场', visibleEvidence: '沈青梧立于案前准备验棺→小棺' }],
  })
  assert.deepEqual(codesOf(establishShot), [], '定场镜的静态反应 → 不应报群像过短')

  const watchedShot = makeShot({
    chars: ['沈青梧', '小福子'],
    goal: '目标|障碍|战术|小福子蹲在炭盆边添炭留意沈青梧动静',
    events: [{ id: 'act_main', kind: 'action', phase: 'execution', after: [], offsetSeconds: 0, durationSeconds: 1.2, reason: '准备落笔', visibleEvidence: '沈青梧站在案前准备落笔→验状' }],
  })
  assert.deepEqual(codesOf(watchedShot), [], '反应段里的「留意 X」是宾语不是反应主体 → 不应报')

  const brief = buildIrBrief({
    segment: null, shot: null,
    shots: [{ shot_number: 'T-1', duration: 2, description: '她站在案前', action_note: '她直起身', purpose: '揭开悬念', shot_role: '主镜', goal: '目标|障碍|战术|对方僵住', dialogue: '[]' }],
    refs: [], audioRefs: [], ctx: { stylePrompt: '' }, duration: 2, ratio: '9:16', repairFeedback: '补 0.4 秒反应',
  }).brief
  assert(brief.includes('叙事目的：揭开悬念'), 'purpose 必须进简报')
  assert(brief.includes('镜头角色：主镜'), 'shot_role 必须进简报')
  assert(brief.includes('【修复要求】') && brief.includes('补 0.4 秒反应'), '修复要求必须进简报')

  const missing = directorBriefIssues('无任何字段', { shots: [{ purpose: '揭开悬念', shot_role: '主镜' }] })
  assert(missing.some((i) => /叙事目的/.test(i.message)), '简报缺 purpose 必须报 DIRECTOR_BRIEF_CONTEXT_MISSING')
  assert(missing.some((i) => /镜头角色/.test(i.message)), '简报缺 shot_role 必须报 DIRECTOR_BRIEF_CONTEXT_MISSING')

  const { segmentRepairFeedbackOf } = await import('../ai/compileSegment.js')
  assert.equal(segmentRepairFeedbackOf({ retry_feedback: 'live 反馈' }, { retryNote: 'old' }), 'live 反馈', 'retry_feedback 优先')
  assert.equal(segmentRepairFeedbackOf({ retry_feedback: '' }, { retryNote: 'old' }), 'old', '空 live 回退 params.retryNote')
  assert.equal(segmentRepairFeedbackOf({}, {}), '', '两者皆空返回空串')

  // ── ④ 多接收者识别与自动排期 / dialogueOrder 显式开口时机（2026-12-28）──
  const { reactionReceiversOf } = await import('../ai/shared.js')
  const { normalizeActionIntent, dialogueOrderIssues } = await import('../ai/actionIntent.js')
  const { buildDirectorTimingPlan } = await import('../ai/storyboardDirectorPlan.js')
  const { shotTimingEvaluation } = await import('../ai/shotTimingPlan.js')
  const { buildFallbackRegenerationPlan } = await import('../ai/storyboardPlanRepair.js')
  const { evaluateTimingPlan } = await import('../../shared/storyboardTiming.js')
  const { measureDialogueLine } = await import('../ai/dialogueTiming.js')
  const { config } = await import('../config.js')

  assert.deepEqual(reactionReceiversOf('目标|障碍|战术|宗正寺卿身形一僵', ['沈青梧', '宗正寺卿']), ['宗正寺卿'], '单接收者识别')
  assert.deepEqual(reactionReceiversOf('目标|障碍|战术|宗正寺卿与魏德全齐齐僵住', ['沈青梧', '宗正寺卿', '魏德全']), ['宗正寺卿', '魏德全'], '双接收者都要识别')
  assert.deepEqual(reactionReceiversOf('目标|障碍|战术|宗正寺卿望向魏德全，宗正寺卿身形一僵', ['宗正寺卿', '魏德全']), ['宗正寺卿'], '仅作宾语的名字（望向 X 的 X）不计，主语位名字保留')
  assert.deepEqual(reactionReceiversOf('目标|障碍|战术|魏德全收起动作，目光沉沉盯住沈青梧未立即开口', ['魏德全', '沈青梧']), ['魏德全'], '「盯住 X」的 X 是视线目标而非反应主体，不混入多接收者')
  assert.deepEqual(reactionReceiversOf('目标|障碍|战术|布布把纸卷递到一二面前', ['布布', '一二']), ['布布'], '「递到 X 面前」的 X 是交付目标，不算反应主体')
  assert.deepEqual(reactionReceiversOf('目标|障碍|战术|大白熊僵住', ['大白熊', '白熊']), ['大白熊'], '长名命中后短名不再重复命中')
  assert.deepEqual(reactionReceiversOf('目标 |  | 战术 | 宗正寺卿一僵', ['宗正寺卿']), ['宗正寺卿'], 'goal 空段不留错位')

  // dialogueOrder normalize 与契约校验
  const normalizedAfter = normalizeActionIntent({ subject: '沈青梧', action: '站定', dialogueOrder: 'after_action' })
  assert.equal(normalizedAfter.dialogueOrder, 'after_action', 'dialogueOrder 必须经 normalize 透传')
  assert.equal(normalizeActionIntent({ subject: '沈青梧', action: '站定' }).dialogueOrder, undefined, '默认不落 dialogueOrder 冗余键')
  assert.equal(dialogueOrderIssues({ dialogueOrder: 'after_action' }, []).length, 0)
  assert.equal(dialogueOrderIssues({ dialogueOrder: 'parallel' }, []).length, 0)
  assert(dialogueOrderIssues({ dialogueOrder: 'after_cue' }, []).length > 0, '非法枚举必须报错')
  const causeLines = [{ character: '沈青梧', text: '你自己看吧。', tone: '' }]
  assert(dialogueOrderIssues({ dialogueOrder: 'after_action', causeSpan: '你自己看吧' }, causeLines).length > 0, 'after_action 与命中台词的 causeSpan 冲突必须报错')
  assert.equal(dialogueOrderIssues({ dialogueOrder: 'after_action', causeSpan: '前镜的某句话' }, causeLines).length, 0, 'causeSpan 不在本镜台词时不与首句 after 形成直接冲突')
  assert.equal(dialogueOrderIssues({ dialogueOrder: 'parallel', causeSpan: '你自己看吧' }, causeLines).length, 0, 'causeSpan 与 parallel 不冲突')

  // 自动时间计划：默认并行不变 / after_action 串行 / causeSpan 优先不成环 / 多接收者单事件
  const planBase = {
    shotNumber: 'T-2', goal: '目标|障碍|战术|周衡一愣', characters: ['沈青梧', '周衡'],
    action_note: '她收剑入鞘并站定',
    actionIntent: { subject: '沈青梧', action: '收剑入鞘站定', target: '', causeSpan: '' },
    dialogue: [{ character: '沈青梧', text: '你自己看吧。', tone: '低沉' }],
  }
  const defaultBuilt = buildDirectorTimingPlan(planBase)
  assert(defaultBuilt.plan, `默认排期失败：${defaultBuilt.error}`)
  const defDlg1 = defaultBuilt.plan.events.find((e) => e.id === 'dlg_1')
  assert.deepEqual(defDlg1.after, [], '未标 after_action 时首句台词仍并行（after=[]）')
  assert.equal(defDlg1.offsetSeconds, config.storyboard.dialogueLeadInSeconds)

  const afterBuilt = buildDirectorTimingPlan({
    ...planBase,
    dialogue: [...planBase.dialogue, { character: '沈青梧', text: '你还想瞒多久。', tone: '冷' }],
    actionIntent: { ...planBase.actionIntent, dialogueOrder: 'after_action' },
  })
  assert(afterBuilt.plan, `after_action 排期失败：${afterBuilt.error}`)
  const aDlg1 = afterBuilt.plan.events.find((e) => e.id === 'dlg_1')
  const aDlg2 = afterBuilt.plan.events.find((e) => e.id === 'dlg_2')
  assert.deepEqual(aDlg1.after, ['act_main'], 'after_action 首句必须 after 主动作')
  assert.deepEqual(aDlg2.after, ['dlg_1'], 'after_action 第二句接续第一句')
  const planLines = [...planBase.dialogue, { character: '沈青梧', text: '你还想瞒多久。', tone: '冷' }]
  const evalAfter = evaluateTimingPlan(afterBuilt.plan, { source: afterBuilt.plan.source, lines: planLines.map(measureDialogueLine), durationMin: 0.33, durationMax: 15 })
  assert.equal(evalAfter.errors.length, 0, `after_action 计划自检报错：${evalAfter.errors.join('；')}`)
  const wAct = evalAfter.windows.find((w) => w.id === 'act_main')
  const wDlg1 = evalAfter.windows.find((w) => w.id === 'dlg_1')
  assert(wDlg1.start >= wAct.end - 1e-6, '首句开口必须不早于主动作完成')
  assert(afterBuilt.duration > defaultBuilt.duration, 'after_action 串行后镜长应大于并行版本')

  const conflictBuilt = buildDirectorTimingPlan({
    ...planBase, actionIntent: { ...planBase.actionIntent, causeSpan: '你自己看吧', dialogueOrder: 'after_action' },
  })
  assert(conflictBuilt.plan, '绕过计划校验直接调时 causeSpan 优先，不得形成环依赖导致排期失败')

  const multiNoAction = buildDirectorTimingPlan({
    shotNumber: 'T-3', goal: '目标|障碍|战术|宗正寺卿与魏德全齐齐僵住', characters: ['宗正寺卿', '魏德全'],
    actionIntent: { subject: '', action: '', target: '', causeSpan: '' }, dialogue: [], visualIntent: '两人齐齐僵住',
  })
  assert(multiNoAction.plan, `多接收者无主动作排期失败：${multiNoAction.error}`)
  const multiReactOnly = multiNoAction.plan.events.filter((e) => e.id === 'react_receiver')
  assert.equal(multiReactOnly.length, 1, '多接收者只生成一个反应事件')
  assert.equal(multiReactOnly[0].phase, 'execution', '无主动作时唯一反应事件为 execution 而非重复 execution')
  assert.deepEqual(multiReactOnly[0].subjects, ['宗正寺卿', '魏德全'])

  const multiWithAction = buildDirectorTimingPlan({
    ...planBase, characters: ['沈青梧', '宗正寺卿', '魏德全'], goal: '目标|障碍|战术|宗正寺卿与魏德全齐齐僵住',
  })
  assert(multiWithAction.plan, `多接收者有主动作排期失败：${multiWithAction.error}`)
  const mReact = multiWithAction.plan.events.find((e) => e.id === 'react_receiver')
  assert.equal(mReact.phase, 'reaction')
  assert.deepEqual(mReact.subjects, ['宗正寺卿', '魏德全'])
  assert(mReact.after.includes('act_main') && mReact.after.includes('dlg_1'))

  // reactionPacingIssues 收紧：未在本镜 characters 点名的反应主体不报；「保持不动」不豁免
  const offRosterTail = makeShot({
    dialogue: dlg, chars: ['沈青梧'],
    goal: '目标|障碍|战术|魏德全身形一僵',
    events: baseEvents,
  })
  assert.deepEqual(codesOf(offRosterTail), [], '反应主体不在本镜 characters 不报台词贴切点')
  const holdStillTail = makeShot({
    dialogue: dlg, chars: ['沈青梧', '宗正寺卿'],
    goal: '目标|障碍|战术|宗正寺卿保持不动',
    events: baseEvents,
  })
  assert.deepEqual(codesOf(holdStillTail), ['DIALOGUE_TAIL_NO_REACTION'], '「保持不动」是合法可见反应，有接收者且不贴切豁免时不豁免')
  assert(shotTimingEvaluation(tailShot), 'shotTimingEvaluation 可用')

  // storyboardPlanRepair 保底重排透传 dialogueOrder
  const spanText = '她收剑入鞘站定后说了一句话。'
  const fallback = buildFallbackRegenerationPlan({
    shotNumber: 'T-4', scriptSpan: spanText, scriptBeatIds: [1], visualIntent: '她收剑入鞘站定', purpose: '推进',
    goal: '目标|障碍|战术|周衡一愣', characters: ['沈青梧', '周衡'], sceneAssets: [], propAssets: [],
    dialogue: planBase.dialogue,
    actionIntent: { ...planBase.actionIntent, dialogueOrder: 'after_action' },
    duration: 12, startTime: 0, actionNote: '她收剑入鞘站定',
    timingPlan: { version: 1, tailHoldSeconds: 0, events: [{ id: 'act_main', kind: 'action', phase: 'execution', after: [], offsetSeconds: 0, durationSeconds: 1.2, reason: '主动作', sourceRefs: [{ beatOrdinal: 1 }], subjects: ['沈青梧'], visibleEvidence: '她收剑入鞘站定' }] },
  }, { text: spanText, beats: [{ ordinal: 1, sourceText: spanText }] })
  assert.equal(fallback.kind, 'rebuilt-timing', `保底重排未生效：${JSON.stringify(fallback.current?.timingPlan || fallback)}`)
  const fbDlg1 = fallback.current.timingPlan.events.find((e) => e.id === 'dlg_1')
  assert.deepEqual(fbDlg1.after, ['act_main'], '保底重排必须保留 after_action（INTENT_KEYS 不能漏）')

  console.log('reaction pacing & repair brief verification passed')
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true })
}
