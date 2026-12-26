// 只读GET真实样本，执行原组件setup；保存API全部拦截，不写库、不调用模型。
// 用法 node server/scripts/verify-storyboard-edit-dialogs.mjs server/generated/<audit>/source.json
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseScript } from '../../node_modules/@babel/parser/lib/index.js'
import { parse as parseSfc } from '@vue/compiler-sfc'
import { parse as parseTemplate } from '@vue/compiler-dom'
import { computed, reactive, ref, isReactive } from 'vue'
import { config } from '../config.js'
import { parseDialogue } from '../ai/dialogue.js'
import { measureDialogueLine } from '../ai/dialogueTiming.js'
import * as state from '../../shared/storyboardState.js'
import * as timing from '../../shared/storyboardTiming.js'
import { characterPartOptions } from '../../src/constants/characterParts.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const generated = path.join(root, 'server/generated')
const sourcePath = path.resolve(process.argv[2] || '')
assert(process.argv[2] && sourcePath.startsWith(generated + path.sep), '须指定generated内的真实审核快照')
const source = JSON.parse(fs.readFileSync(sourcePath, 'utf8'))
assert(source.episode?.id && source.shots?.length, '真实剧集和镜头样本不能为空')
const clone = (value) => JSON.parse(JSON.stringify(value))
const checks = []
const pass = (name) => { checks.push(name); console.log('[PASS] ' + name) }
const headers = process.env.API_TOKEN ? { 'x-api-token': process.env.API_TOKEN } : {}
const response = await fetch(`http://${config.host}:${config.port}/api/episodes/${encodeURIComponent(source.episode.id)}`, { headers })
assert.equal(response.status, 200, '真实GET失败；请确认后端已启动')
const episode = await response.json()
assert.equal(episode.script_content, source.episode.script_content, '快照剧本已变化，请更新真实样本')
const getShots = episode.storyboardScenes.flatMap((scene) => scene.shots)
assert.deepEqual(getShots.map((shot) => shot.id), source.shots.map((shot) => shot.id), 'GET目标镜头须与真实快照一致')
for (const shot of getShots) {
  const captured = source.shots.find((row) => row.id === shot.id)
  for (const key of ['action_note', 'initial_state_json', 'final_state_json']) assert.equal(shot[key], captured[key], `镜头源已变化：${key}`)
  assert.deepEqual(shot.dialogue || [], parseDialogue(captured.dialogue), 'GET台词必须精确匹配快照经原路由解析后的内容')
}

// 执行实际store映射，防止测试只使用理想化的camelCase对象。
const storeSource = fs.readFileSync(path.join(root, 'src/stores/project.js'), 'utf8')
const storeAst = parseScript(storeSource, { sourceType: 'module' })
const storeFunctions = storeAst.program.body.filter((node) => node.type === 'FunctionDeclaration' && ['storyboardSemanticArray', 'mapStoryboardScenes'].includes(node.id?.name))
assert.equal(storeFunctions.length, 2, 'store映射入口发生变化，请更新探针')
const mapScenes = new Function(storeFunctions.map((node) => storeSource.slice(node.start, node.end)).join('\n') + '\nreturn mapStoryboardScenes')()
const scenes = reactive(mapScenes(episode.storyboardScenes))
const scene = scenes.find((entry) => entry.shots.some((shot) => Array.isArray(shot.dialogue) && shot.dialogue.length && shot.actionNote))
const realShot = scene?.shots.find((shot) => Array.isArray(shot.dialogue) && shot.dialogue.length && shot.actionNote)
assert(realShot && isReactive(realShot) && isReactive(realShot.dialogue), '真实样本需包含Vue响应式台词镜头')
pass('真实GET与快照匹配，并经过原store映射成为Vue响应式镜头')

const requests = []
const store = { currentEpisodeId: episode.id, characters: episode.characters, props: episode.props, assetScenes: episode.scenes }
const api = { updateShot: async (episodeId, shotId, payload) => { requests.push({ episodeId, shotId, payload: clone(payload) }) } }
function setup(relative, props, expose) {
  const filename = path.join(root, relative)
  const descriptor = parseSfc(fs.readFileSync(filename, 'utf8')).descriptor
  const script = descriptor.scriptSetup.content
  const ast = parseScript(script, { sourceType: 'module' })
  const body = ast.program.body.filter((node) => {
    if (node.type === 'ImportDeclaration') return false
    return !(node.type === 'VariableDeclaration' && node.declarations.some((declaration) => ['defineProps', 'defineEmits'].includes(declaration.init?.callee?.name)))
  }).map((node) => script.slice(node.start, node.end)).join('\n')
  const emitted = []
  const scope = { ...state, ...timing, computed, ref, characterPartOptions, props,
    emit: (...args) => emitted.push(args), useProjectStore: () => store, api,
    // 本探针验证setup及提交载荷，预览挂载副作用不执行。
    onMounted() {},
  }
  const value = new Function(...Object.keys(scope), `${body}\nreturn {${expose.join(',')}}`)(...Object.values(scope))
  return { ...value, emitted, emit: scope.emit, template: parseTemplate(descriptor.template.content) }
}
const timingFile = 'src/components/ShotTimingDialog.vue'
const stateFile = 'src/components/ShotStateDialog.vue'
const timingExports = ['actionNote', 'lines', 'events', 'plan', 'addEvent', 'addDialogue']

// 用实际时间编辑器创建计划，再按GET持久化JSON形状放回响应式store后重新打开。
const firstOpen = setup(timingFile, { shot: reactive({ ...clone(realShot), timingPlan: null }), episodeId: episode.id }, timingExports)
firstOpen.addEvent('action', { phase: 'execution', reason: '按真实动作核对执行阶段' })
for (let i = 0; i < firstOpen.lines.value.length; i++) firstOpen.addDialogue()
const createdPlan = clone(firstOpen.plan.value)
const evaluated = timing.evaluateTimingPlan(createdPlan, { source: timing.timingSource(realShot, realShot.dialogue),
  lines: realShot.dialogue.map(measureDialogueLine), durationMin: config.storyboard.cutDurationMin,
  durationMax: config.storyboard.cutDurationMax ?? config.storyboard.durationMax })
assert.deepEqual(evaluated.errors, [], '原时间编辑器构造的计划应有效')
const plannedShot = reactive({ ...clone(realShot), timingPlan: createdPlan })
const beforePlanned = clone(plannedShot)
const reopened = setup(timingFile, { shot: plannedShot, episodeId: episode.id }, timingExports)
assert.deepEqual(clone(reopened.events.value), createdPlan.events)
assert.notEqual(reopened.events.value, plannedShot.timingPlan.events)
pass('原setup可再次打开带响应式事件数组的已有计划，无DataCloneError')

const seededEvidence = String(realShot.actionNote).split(/[。；！？\n]/u).find((part) => part.trim()).trim()
const director = { viewpoint: '按表演者观察', composition: '保留前臂在画面内', revealAfterBeatOrdinals: [] }
const generatedPlan = clone(createdPlan)
generatedPlan.director = director
generatedPlan.events[0].visibleEvidence = seededEvidence
const openedGenerated = setup(timingFile, { shot: reactive({ ...clone(realShot), timingPlan: generatedPlan }), episodeId: episode.id }, timingExports)
assert.deepEqual(clone(openedGenerated.plan.value.director), director)
assert.equal(openedGenerated.plan.value.events[0].visibleEvidence, seededEvidence)
openedGenerated.events.value[0].visibleEvidence = ''
assert(!Object.hasOwn(openedGenerated.plan.value.events[0], 'visibleEvidence'))
pass('生成的导演视点与可见结果经编辑器保留，并允许清除已经变更的证据')

reopened.lines.value[0].text += '（取消隔离验证）'
reopened.lines.value[0].tone += '（隔离）'
reopened.lines.value[0].pauseSeconds = 0.25
reopened.events.value[0].reason += '（取消隔离验证）'
reopened.emit('close')
assert.deepEqual(reopened.emitted, [['close']])
assert.deepEqual(clone(plannedShot), beforePlanned, '关闭未保存弹窗不得改写props/store的台词或事件')
assert.equal(requests.length, 0)
const afterCancel = setup(timingFile, { shot: plannedShot, episodeId: episode.id }, timingExports)
assert.deepEqual(clone(afterCancel.lines.value), beforePlanned.dialogue)
pass('修改台词、语气、停顿和计划后取消，store原值与再次打开的值保持一致')

const stateShot = reactive({ ...clone(realShot), timingPlan: null, actionNote: '',
  actionIntent: { stateChanges: [{ name: realShot.characters[0], fields: ['posture'] }] } })
const stateExports = ['actionNote', 'stateInput', 'issues', 'save', 'error', 'hasTimingPlan', 'toggleChange', 'changes']
const stateEditor = setup(stateFile, { shot: stateShot, scene }, stateExports)
assert(stateEditor.issues.value.errors.some((entry) => entry.code === 'STATE_CHANGE_WITHOUT_ACTION'))
stateEditor.actionNote.value = realShot.actionNote
assert.equal(stateEditor.stateInput.value.actionNote, realShot.actionNote)
assert.deepEqual(stateEditor.issues.value.errors, [], '补写当前动作后应解除旧空动作报错')
await stateEditor.save()
assert.equal(requests.at(-1)?.payload.actionNote, realShot.actionNote)
stateEditor.actionNote.value = ''
assert(stateEditor.issues.value.errors.some((entry) => entry.code === 'STATE_CHANGE_WITHOUT_ACTION'))
const savedCount = requests.length
await stateEditor.save()
assert.equal(requests.length, savedCount, '重新清空所需动作后不得提交无效载荷')
pass('状态校验跟随当前动作输入，补写后可提交，清空后重新阻止保存')

const protectedEditor = setup(stateFile, { shot: plannedShot, scene }, stateExports)
assert.equal(protectedEditor.hasTimingPlan.value, true)
function elements(node, result = []) {
  if (node.type === 1) result.push(node)
  for (const child of node.children || []) elements(child, result)
  return result
}
const nodes = elements(protectedEditor.template)
const actionTextarea = nodes.find((node) => node.tag === 'textarea' && node.props.some((prop) => prop.type === 7 && prop.name === 'model' && prop.exp?.content === 'actionNote'))
assert(actionTextarea?.props.some((prop) => prop.type === 7 && prop.name === 'bind' && prop.arg?.content === 'disabled' && prop.exp?.content === 'hasTimingPlan'), '已有计划时实际模板必须禁用动作输入')
assert(nodes.some((node) => node.tag === 'p' && node.props.some((prop) => prop.type === 7 && prop.name === 'if' && prop.exp?.content === 'hasTimingPlan') && node.children.some((child) => child.content?.includes('导演时间计划'))), '必须向用户说明正确的时间计划编辑入口')
protectedEditor.actionNote.value += '（不允许从独立状态入口改写）'
await protectedEditor.save()
assert.equal(requests.length, savedCount, '已有计划的独立动作改写必须在发送前拦截')
assert(protectedEditor.error.value.includes('导演时间计划'))
assert.deepEqual(clone(plannedShot), beforePlanned, '保护不得偷偷改写或重绑原时间计划')
pass('已有计划时模板禁用独立动作编辑，保存防线拦截改写并明确编辑入口')

protectedEditor.actionNote.value = plannedShot.actionNote
const actor = plannedShot.characters[0]
const field = state.STATE_CHANGE_FIELDS[0]
const alreadyChanged = protectedEditor.changes.value.find((entry) => entry.name === actor)?.fields.includes(field) || false
protectedEditor.toggleChange(actor, field, !alreadyChanged)
await protectedEditor.save()
assert.equal(requests.length, savedCount + 1, '已有计划仍应允许编辑状态变化说明')
assert(requests.at(-1).payload.actionIntent)
assert(!Object.hasOwn(requests.at(-1).payload, 'actionNote'))
assert(!Object.hasOwn(requests.at(-1).payload, 'timingPlan'))
assert.deepEqual(clone(plannedShot), beforePlanned)
pass('已有计划仍可提交状态变化说明，不附带动作改写或时间源重绑')

console.log(JSON.stringify({ checks: checks.length, actualUiShots: getShots.length, capturedSaves: requests.length,
  productionWrites: 0, modelCalls: 0, scope: 'original Vue setup and request payloads; no browser visual claim' }))
