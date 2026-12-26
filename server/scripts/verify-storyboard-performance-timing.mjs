// 用完整干跑副本中的真实新分镜回放 R3；只读数据库，执行生产校验器原分支，无网络。
// node server/scripts/verify-storyboard-performance-timing.mjs server/generated/<run>/data.db
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import Database from 'better-sqlite3'
import { parse } from '../../node_modules/@babel/parser/lib/index.js'
import { shotTimingEvaluation, timingSource } from '../ai/shotTimingPlan.js'

const generated = path.resolve(import.meta.dirname, '../generated') + path.sep
const databasePath = path.resolve(process.argv[2] || '')
assert(process.argv[2] && databasePath.startsWith(generated), '必须指定 generated 内真实完整干跑数据库副本')
const database = new Database(databasePath, { readonly: true, fileMustExist: true })
const rows = database.prepare(`SELECT s.*, ss.episode_id FROM shots s
  JOIN storyboard_scenes ss ON ss.id=s.storyboard_scene_id
  ORDER BY ss.episode_id, s.start_time, s.id`).all()
database.close()
assert(rows.length, '空库不能代替真实 UI 产物验证')

const source = fs.readFileSync(new URL('../ai/storyboardContractValidator.js', import.meta.url), 'utf8')
const declarations = parse(source, { sourceType: 'module' }).program.body
const regexSource = ['PERF_STATIC_RE', 'PERF_BEAT_RE'].map((name) => {
  const found = declarations.find((node) => node.type === 'VariableDeclaration'
    && node.declarations.some((entry) => entry.id?.name === name))
  assert(found, '生产校验器缺少 ' + name)
  return source.slice(found.start, found.end)
}).join('\n')
const start = source.indexOf('      if (chars.length) {', source.indexOf('// R3 表演下限'))
const end = source.indexOf('        if (PERF_A_TIER.includes(shotType))', start)
assert(start >= 0 && end > start, 'R3 分支结构已改变，须更新探针而不是静默跳过')
const scope = vm.createContext({ shotTimingEvaluation })
const verify = vm.runInContext(regexSource + '\n;' + `((s) => {
  const errors = [], warnings = [];
  const chars = typeof s.characters === 'string' ? JSON.parse(s.characters) : s.characters;
  const action = s.actionNote ?? s.action_note ?? '';
  const duration = Number(s.duration);
  const pushIssue = (bucket, code, message) => bucket.push({ code, message });
  ${source.slice(start, end)}
  }
  return { errors, warnings };
})`, scope)
const hasError = (shot) => verify(shot).errors.some(({ code }) => code === 'R3_ZERO_PERFORMANCE')
const copy = (value) => structuredClone(value)
const actual = rows.filter((shot) => shotTimingEvaluation(shot)?.errors.length === 0
  && /保持静止|保持不动|纹丝不动|静止无动作|完全静止|无任何变化|画面凝固|贴伏不动/.test(shot.action_note))
assert(actual.length >= 3, '需要包含本次新生成的动作、台词与保持三种真实镜头')
assert(actual.some((shot) => shotTimingEvaluation(shot).windows.some(({ kind }) => kind === 'action')))
assert(actual.some((shot) => shotTimingEvaluation(shot).windows.some(({ kind }) => kind === 'dialogue')))
assert(actual.some((shot) => shotTimingEvaluation(shot).windows.some(({ kind }) => kind === 'hold')))
for (const shot of actual) assert(!hasError(shot), '合法结构化镜头不能按正文无时间戳判零表演：' + shot.shot_number)

const basis = actual[0]
const still = { ...basis, timing_plan_json: null, dialogue: '[]', action_note: '角色保持静止，画面无任何变化。' }
assert(hasError(still), '没有计划或拍点的全静止镜仍须被识别')
assert(!hasError({ ...still, action_note: 'At 1s 角色转头，随后保持静止。' }), '旧式拍点不受影响')
const designed = verify({ ...still, action_note: '设计静止：角色保持静止，等待揭示结果。' })
assert(!designed.errors.some(({ code }) => code === 'R3_ZERO_PERFORMANCE'))
assert(designed.warnings.some(({ code }) => code === 'R3_ZERO_PERFORMANCE'), '旧式明确设计静止仍保留复核警告')
const stale = copy(basis)
stale.action_note = still.action_note
assert(shotTimingEvaluation(stale).errors.length, '对抗样本应明确为过期绑定')
assert(hasError(stale), '过期或无效时间计划不得替零表演镜豁免')

function planFor(kind) {
  const shot = { ...still }
  const source = timingSource(shot, [])
  const event = { id: 'window', kind, after: [], offsetSeconds: 0, durationSeconds: shot.duration,
    reason: '按明确的导演时间窗口检查' }
  shot.timing_plan_json = JSON.stringify({ version: 1, source, tailHoldSeconds: 0, events: [event] })
  return shot
}
const pauseOnly = planFor('pause')
assert.equal(shotTimingEvaluation(pauseOnly).errors.length, 0)
assert(hasError(pauseOnly), '纯等待窗口不能凭空变成表演')
const plannedHold = planFor('hold')
assert.equal(shotTimingEvaluation(plannedHold).errors.length, 0)
assert(!hasError(plannedHold), '明确而有效的保持窗口属于导演安排')
console.log(JSON.stringify({ actualRows: rows.length, structuredRows: actual.map(({ shot_number }) => shot_number),
  trueZeroStillRejected: true, stalePlanRejected: true, pauseOnlyRejected: true, readOnly: true, externalCalls: 0 }))
