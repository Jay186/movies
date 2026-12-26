// 真实9镜中的旧坏计划修复回放。仅mock模型响应，原始快照只读，不写正式库。
// node server/scripts/verify-storyboard-plan-repair.mjs --source <generated/.../source.json>
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { ensureRegenerationPlan } from '../ai/storyboardPlanRepair.js'
import { prepareStoryboardSource } from '../ai/storyboardSemanticReview.js'
import { semanticMockReply } from './storyboard-review-mocks.mjs'

const index = process.argv.indexOf('--source')
assert(index >= 0 && process.argv[index + 1], '必须提供真实9镜 --source 快照')
const filename = path.resolve(process.argv[index + 1])
const input = JSON.parse(fs.readFileSync(filename, 'utf8'))
assert.equal(input.shots.length, 9)
globalThis.fetch = () => { throw new Error('本验证禁止网络') }
const db = new Database(path.join(path.dirname(filename), 'data.db'), { readonly: true, fileMustExist: true })
let beats
try { beats = db.prepare('SELECT id,ordinal,kind,source_text AS sourceText,requirements_json AS facts,review_status AS reviewStatus FROM episode_script_beats WHERE episode_id=? ORDER BY ordinal').all(input.episode.id) }
finally { db.close() }
const scope = { text: input.episode.script_content, beats }
const sourceBaseline = await prepareStoryboardSource(scope, { assets: input.assets, complete: (messages, options) => semanticMockReply(messages, options) })
assert.equal(sourceBaseline.status, 'prepared')
const checks = []

function mockFor(phrase, replacement, { patchOverride, uncertain = false, broadField = false } = {}) {
  const calls = []
  const complete = (messages, options) => {
    calls.push(options.usageContext.task)
    if (options.usageContext.task === 'storyboard-plan-review') {
      const payload = JSON.parse(messages.at(-1).content)
      const shot = payload.candidate.shots[0]
      assert.equal(shot.description, '', '旧画面不应进入计划复核')
      const expectedPlanText = [shot.visualIntent || shot.purpose, ...shot.timingPlan.events.map((event) => event.visibleEvidence)].filter(Boolean).join('\n')
      assert.equal(shot.actionNote, expectedPlanText, '复核只应收到由原计划字段派生的临时动作线')
      assert.deepEqual(shot.initialState, [])
      assert.deepEqual(shot.finalState, [])
      if (uncertain) return { verdict: 'uncertain', reviewedShots: [shot.shotNumber], issues: [] }
      const eventIndex = shot.timingPlan.events.findIndex((event) => String(event.visibleEvidence).includes(phrase))
      if (eventIndex < 0) return semanticMockReply(messages, options)
      const origin = phrase.includes('黑色') ? payload.sources.find((row) => row.kind === 'asset' && row.quote.includes('白色的小圆尾巴'))
        : payload.sources.find((row) => row.kind === 'beat' && row.quote.includes('布布嘴角翘起，尾巴跟着一翘'))
      assert(origin)
      const field = broadField ? 'shots[0].timingPlan' : `shots[0].timingPlan.events[${eventIndex}].visibleEvidence`
      return { verdict: 'clear-conflict', reviewedShots: [shot.shotNumber], issues: [{ shotNumber: shot.shotNumber, field,
        code: 'MOCK_AUDITED_PLAN_CONFLICT', message: '人工已确认错误的复核回复回放',
        sourceEvidence: { ref: origin.ref, quote: origin.quote },
        candidateEvidence: { field: `shots[0].timingPlan.events[${eventIndex}].visibleEvidence`, quote: phrase } }] }
    }
    assert.equal(options.usageContext.task, 'storyboard-plan-repair')
    const payload = JSON.parse(messages.at(-1).content)
    assert(!Object.hasOwn(payload.currentPlan, 'description'))
    assert(!Object.hasOwn(payload.currentPlan, 'actionNote'))
    const timingPlan = structuredClone(payload.currentPlan.timingPlan)
    for (const event of timingPlan.events) {
      if (event.visibleEvidence) event.visibleEvidence = event.visibleEvidence.replace(phrase, replacement)
      event.sourceRefs ??= payload.currentPlan.scriptBeatIds.map((beatOrdinal) => ({ beatOrdinal }))
      if (['action', 'hold'].includes(event.kind)) event.subjects ??= payload.currentPlan.actionIntent?.subject
        ? [payload.currentPlan.actionIntent.subject] : payload.currentPlan.characters
    }
    return patchOverride ? patchOverride(payload, timingPlan) : { patch: { timingPlan } }
  }
  return { complete, calls }
}

for (const [number, phrase, replacement] of [['1-5', '黑色小圆尾巴', '白色小圆尾巴'],
  ['1-7', '布布嘴角上扬，一二尾巴尖端上翘', '布布嘴角上扬，布布尾巴尖端上翘']]) {
  const current = input.shots.find((shot) => shot.shot_number === number)
  const before = structuredClone(current)
  const mock = mockFor(phrase, replacement)
  const result = await ensureRegenerationPlan(current, scope, input.assets, { ...mock, sourceBaseline, repairAttempts: 1 })
  assert.equal(result.changed, true)
  assert.equal(result.review.verdict, 'pass')
  assert.deepEqual(mock.calls, ['storyboard-plan-review', 'storyboard-plan-repair', 'storyboard-plan-review'])
  assert.deepEqual(current, before, '不得覆盖真实旧镜对象')
  assert.equal(result.current.duration, current.duration)
  for (const key of ['shot_number', 'camera_angle', 'camera_elevation', 'camera_movement', 'shot_type', 'lens', 'dialogue', 'start_time', 'end_time']) {
    assert.equal(result.current[key], current[key], `${key}必须锁定`)
  }
  assert.deepEqual(typeof result.current.dialogue === 'string' ? JSON.parse(result.current.dialogue || '[]') : result.current.dialogue,
    JSON.parse(current.dialogue || '[]'), '时间计划修复保留已锁台词排轴')
  assert(!result.current.timingPlan.events.some((event) => String(event.visibleEvidence).includes(phrase)))
  assert.equal(result.current.description, current.description, '本模块只修计划，旧创作内容由后续重生成负责')
}
checks.push('真实1-5黑尾/1-7错主体定位修复；2次复核+1次补丁；保留镜长/机位/台词/排轴')

const current = input.shots.find((shot) => shot.shot_number === '1-5')
for (const [name, override, expected, broadField] of [
  ['改机位', () => ({ patch: { cameraAngle: '背面' } }), /锁定字段/, false],
  ['改镜长', (_input, timing) => { timing.events[0].durationSeconds += 2; return { patch: { timingPlan: timing } } }, /锁定总镜长/, true],
  ['超出责任字段', (_input, timing) => { timing.events[0].reason += '补写'; return { patch: { timingPlan: timing } } }, /未被本次复核指认/, false],
  ['无补丁', () => ({ patch: null }), /缺少 patch/, false],
]) {
  const mock = mockFor('黑色小圆尾巴', '白色小圆尾巴', { patchOverride: override, broadField })
  await assert.rejects(ensureRegenerationPlan(current, scope, input.assets, { ...mock, sourceBaseline, repairAttempts: 1 }), expected, name)
  assert.equal(mock.calls.filter((task) => task === 'storyboard-plan-repair').length, 1)
}
checks.push('机位/改时/越责任字段/无效patch均拒绝，正式旧镜保持原样')

const uncertain = mockFor('黑色小圆尾巴', '白色小圆尾巴', { uncertain: true })
const uncertainBefore = structuredClone(current)
const uncertainResult = await ensureRegenerationPlan(current, scope, input.assets, { ...uncertain, sourceBaseline, repairAttempts: 2 })
assert.equal(uncertainResult.uncertain, true)
assert.equal(uncertainResult.changed, false)
assert.equal(uncertainResult.review.verdict, 'uncertain')
assert.strictEqual(uncertainResult.current, current)
assert.deepEqual(current, uncertainBefore)
assert.equal(uncertain.calls.filter((task) => task === 'storyboard-plan-repair').length, 0)
const conflictWithoutRepair = mockFor('黑色小圆尾巴', '白色小圆尾巴')
await assert.rejects(ensureRegenerationPlan(current, scope, input.assets, { ...conflictWithoutRepair, sourceBaseline, repairAttempts: 0 }),
  (error) => error.code === 'STORYBOARD_REGEN_PLAN_CONFLICT')
assert.deepEqual(conflictWithoutRepair.calls, ['storyboard-plan-review'])
const legacy = { ...current, timing_plan_json: '', timingPlan: null }
const old = await ensureRegenerationPlan(legacy, scope, input.assets, { complete: () => { throw new Error('无计划不应伪造计划或调用模型') } })
assert.equal(old.changed, false)
assert.strictEqual(old.current, legacy)
const valid = input.shots.find((shot) => shot.shot_number === '1-6')
const pass = await ensureRegenerationPlan(valid, scope, input.assets, { sourceBaseline, complete: semanticMockReply, repairAttempts: 1 })
assert.equal(pass.changed, false)
checks.push('uncertain标记放行原计划且不调用补丁；明确冲突无补丁仍拒绝；无timing旧稿兼容；合格计划直接使用')
console.log(JSON.stringify({ ok: true, checks, modelReplies: 'mock only', productionWrites: 0, semanticQualityVerified: false }, null, 2))
