// 主动作主体契约的零依赖回归：node scripts/verify-subject-contract.mjs
import assert from 'node:assert/strict'
import { normalizeActionIntent, subjectContractIssues, validateActionIntent, SUBJECT_KINDS } from '../ai/actionIntent.js'

const base = { checkCamera: false, checkSpatial: false, requireSubjectKind: true }
const codes = (issues) => issues.map((item) => item.code)
const check = (name, fn) => {
  fn()
  console.log('[ OK ] ' + name)
}

check('subjectKind/subjectOwner survive normalize', () => {
  const out = normalizeActionIntent({ subject: '珠帘后的皇帝', subjectKind: 'object', subjectOwner: '珠帘后的皇帝', action: '抬指使袍摆动' })
  assert.equal(out.subjectKind, 'object')
  assert.equal(out.subjectOwner, '珠帘后的皇帝')
  assert.deepEqual(SUBJECT_KINDS, ['character', 'group', 'unbound_identity', 'object', 'environment'])
})

check('legacy action intent is not broken when the new contract is not required', () => {
  const issues = validateActionIntent({ actionIntent: { subject: '沈青梧', action: '转身' }, characters: ['沈青梧'] }, [], { checkCamera: false, checkSpatial: false })
  assert.deepEqual(issues, [])
})

check('new plan requires subjectKind', () => {
  const issues = validateActionIntent({ actionIntent: { subject: '沈青梧', action: '转身' }, characters: ['沈青梧'] }, [], base)
  assert.ok(codes(issues).includes('ACTION_SUBJECT_KIND_REQUIRED'))
})

check('character/group must be in characters', () => {
  const bad = validateActionIntent({ actionIntent: { subject: '沈青梧', subjectKind: 'character', action: '转身' }, characters: [] }, [], base)
  assert.ok(codes(bad).includes('ACTION_SUBJECT_NOT_IN_CAST'))
  const groupBad = validateActionIntent({ actionIntent: { subject: '满殿跪着的人', subjectKind: 'group', action: '抬头' }, characters: ['沈青梧', '陆秉'] }, [], base)
  assert.ok(codes(groupBad).includes('ACTION_SUBJECT_NOT_IN_CAST'))
  const groupGood = validateActionIntent({ actionIntent: { subject: '百官', subjectKind: 'group', action: '抬头' }, characters: ['沈青梧', '百官'] }, [], base)
  assert.deepEqual(codes(groupGood), [])
})

check('object requires owner and cannot point to itself', () => {
  const bad = validateActionIntent({ actionIntent: { subject: '明黄龙袍的下摆', subjectKind: 'object', action: '轻轻一动' }, characters: [] }, [], base)
  assert.ok(codes(bad).includes('ACTION_SUBJECT_OWNER_REQUIRED'))
  const self = validateActionIntent({ actionIntent: { subject: '木门', subjectKind: 'object', subjectOwner: '木门', action: '被风带动' }, characters: [] }, [], base)
  assert.ok(codes(self).includes('ACTION_SUBJECT_OWNER_SELF'))
  const good = validateActionIntent({ actionIntent: { subject: '木门', subjectKind: 'object', subjectOwner: '穿堂风', action: '被风带动' }, characters: [] }, [], base)
  assert.deepEqual(codes(good), [])
})

check('unbound identity is allowed, but must not replace a bound character', () => {
  const ok = validateActionIntent({ actionIntent: { subject: '珠帘后的皇帝', subjectKind: 'unbound_identity', action: '微微前倾' }, characters: [] }, [], base)
  assert.deepEqual(codes(ok), [])
  const mismatch = validateActionIntent({ actionIntent: { subject: '沈青梧', subjectKind: 'unbound_identity', action: '转身' }, characters: ['沈青梧'] }, [], base)
  assert.ok(codes(mismatch).includes('ACTION_SUBJECT_SHOULD_BE_BOUND'))
})

check('invalid kind is explicit', () => {
  const bad = validateActionIntent({ actionIntent: { subject: '沈青梧', subjectKind: 'actor', action: '转身' }, characters: ['沈青梧'] }, [], base)
  assert.ok(codes(bad).includes('ACTION_SUBJECT_KIND_INVALID'))
})

check('subjectContractIssues returns no issue for empty actionIntent', () => {
  assert.deepEqual(subjectContractIssues({}, [], { requireKind: true }), [])
  assert.deepEqual(subjectContractIssues(null, [], { requireKind: true }), [])
})
console.log('verify-subject-contract OK')
