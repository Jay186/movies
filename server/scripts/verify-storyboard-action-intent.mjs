// 回放真实分镜方向误报及反例。用法：node server/scripts/verify-storyboard-action-intent.mjs server/generated/<audit>/source.json
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { normalizeActionIntent, splitActionClauses, validateActionIntent } from '../ai/actionIntent.js'

const generated = path.join(import.meta.dirname, '../generated') + path.sep
const snapshotPath = path.resolve(process.argv[2] || '')
assert(process.argv[2] && snapshotPath.startsWith(generated), '须指定 generated 内的真实分镜审核快照')
const { shots } = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'))
assert(Array.isArray(shots) && shots.length > 0, '需要真实分镜行')

assert.deepEqual(splitActionClauses('0-1.25秒：@角色甲开口。1.25s–3s：@角色甲等待；At 3.5s @角色乙回头.'),
  ['@角色甲开口', '@角色甲等待', '@角色乙回头'])

// 从真实快照取接住同伴的动作意图和方向分句，保留角色、站位及原动作。
const findReceivingAction = (shot) => {
  const intent = normalizeActionIntent(shot.action_intent_json)
  if (!intent?.subject || !intent.target) return null
  const movement = splitActionClauses(shot.action_note).find((clause) =>
    clause.includes(`滚入@${intent.subject}`) && /向(?:画面)?[左右]/.test(clause))
  return movement ? { shot, intent, movement } : null
}
const receiving = shots.map(findReceivingAction).find(Boolean)
assert(receiving, '须使用包含真实承接动作、同伴入怀方向的整改后快照')
const { shot, intent, movement } = receiving
const directionConflict = (row) => validateActionIntent(row).find((issue) => issue.code === 'SPATIAL_APPROACH_DIRECTION_CONFLICT')
const invert = (move) => move.replace(/向(画面)?([左右])/, (_full, frame = '', side) => `向${frame}${side === '左' ? '右' : '左'}`)
const receivingSide = movement.match(/向(?:画面)?([左右])/)[1]
assert(!directionConflict(shot), '实际向接住者侧滚入通过')

const wrong = { ...shot, action_note: shot.action_note.replace(movement, invert(movement)) }
const conflict = directionConflict(wrong)
assert(conflict?.message.startsWith(`「${intent.target}」要接近「${intent.subject}」`), '反向移动仍报错，且引用实际移动者')

const facingOnly = { ...shot, action_note: shot.action_note.replace(movement, movement.replace('滚入', '看着')) }
assert(!directionConflict(facingOnly), '注视对象不能代替实际位移对象')

const simple = {
  ...shot,
  action_intent_json: JSON.stringify({ ...intent, action: '沿床面靠近对方' }),
  action_note: `At 1.25s @${intent.subject}向${receivingSide}侧靠近`,
  description: `@${intent.target}把头向${receivingSide}转`,
}
assert(directionConflict(simple)?.message.startsWith(`「${intent.subject}」要接近「${intent.target}」`), '结构声明与位移主体一致时，真实反向错误仍应报错')
assert(!directionConflict({ ...simple, action_note: invert(simple.action_note) }),
  '取景描述中的朝向不污染动作时间轴方向')

const actualConflicts = shots.flatMap((row) => directionConflict(row) ? [row.shot_number] : [])
assert.deepEqual(actualConflicts, [], '当前真实场次没有其他方向冲突')
console.log(JSON.stringify({ checks: 6, actualRows: shots.length, receivingShot: shot.shot_number, actualConflicts, wrongWayRejected: true }))
