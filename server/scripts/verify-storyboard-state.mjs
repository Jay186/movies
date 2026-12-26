// 用已捕获的真实UI分镜行回放状态纯函数；对抗变体明确是测试输入，不代表模型创作结果。
// 不连接数据库、不调用网络或模型。用法：node scripts/verify-storyboard-state.mjs generated/<audit>/source.json
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { computed, ref } from 'vue'
import { validateShotStates, parseStateArray, normalizeLocationRefs, STATE_POSTURES, stateLocationRefs, locationRefsForShot } from '../../shared/storyboardState.js'
import { evaluateTimingPlan, timingPlanContent, timingSource } from '../../shared/storyboardTiming.js'
import { validateFinalState, renderFinalStateViews, renderInitialStateViews, renderStoryboardFinalStates, renderStoryboardInitialStates } from '../ai/renderFinalState.js'
import { applyShotStates, locationSourceFingerprint } from '../ai/shotState.js'
import { hasExplicitTailHold, explicitHoldWindows, tailHoldTrimSafe } from '../ai/postHooks.js'
import { dialogueTailHoldSeconds } from '../ai/dialogueTiming.js'
import { renderExplicitHoldEn, renderTimingPlan, shotTimingEvaluation } from '../ai/shotTimingPlan.js'
import { STATE_CHANGE_FIELDS, STATE_CHANGE_FIELD_LABELS } from '../../shared/storyboardState.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
assert(process.argv[2], '请指定真实UI审核快照source.json，不创建理想样本替代')
const source = JSON.parse(fs.readFileSync(path.resolve(root, process.argv[2]), 'utf8'))
assert(source.shots?.length && source.assets?.characters?.length && source.assets?.scenes?.length, '快照缺少真实镜头/角色/场景')
const knownCharacters = new Set(source.assets.characters.map((c) => c.name))
const knownProps = new Set(source.assets.props.map((p) => p.name))
const passed = []
const check = (name, run) => { run(); passed.push(name); console.log(`[PASS] ${name}`) }
const copy = (v) => structuredClone(v)
const sceneById = new Map(source.scenes.map((scene) => [Number(scene.id), scene]))
const locationRefsOf = (shot) => JSON.parse(sceneById.get(Number(shot.storyboard_scene_id))?.location_refs_json || '[]')
const row = source.shots.find((s) => parseStateArray(s.final_state_json).entries.length && parseStateArray(s.character_presence_json).entries.every((e) => e.mode === 'full'))
assert(row, '需要真实完整入画行作为对抗变体的形状来源')
const options = { knownCharacters, knownProps, locationRefs: locationRefsOf(row) }
const states = parseStateArray(row.final_state_json).entries
const name = states.find((entry) => entry.side !== 'offscreen').name
const base = { ...row, initialState: copy(states), finalState: copy(states) }
const location = source.assets.scenes[0]
const refs = [{ sourceSceneId: location.id, localKey: 'verification_surface', labelZh: '验证支撑位置', labelEn: 'verification support surface', evidence: location.summary || location.title, sourceFingerprint: locationSourceFingerprint(location) }]
const locatedOptions = { ...options, locationRefs: refs }
const located = copy(base)
for (const phase of ['initialState', 'finalState']) for (const entry of located[phase]) if (entry.side !== 'offscreen') entry.supportRef = { sourceSceneId: location.id, localKey: refs[0].localKey }
const has = (result, code) => result.errors.some((e) => e.code === code)

check(`真实${source.shots.length}镜状态读取与原始快照一致`, () => {
  for (const shot of source.shots) {
    const result = validateShotStates(shot, { ...options, locationRefs: locationRefsOf(shot) })
    assert.deepEqual(result.errors, [], `${shot.shot_number} ${JSON.stringify(result.errors)}`)
    assert.equal(result.initial.status, parseStateArray(shot.initial_state_json).status, `${shot.shot_number} 初态不得被推断或丢弃`)
    assert.equal(result.final.status, parseStateArray(shot.final_state_json).status, `${shot.shot_number} 末态不得被推断或丢弃`)
  }
  const legacy = { ...row }
  delete legacy.initial_state_json
  delete legacy.initialState
  const result = validateShotStates(legacy, options)
  assert.deepEqual(result.errors, [])
  assert.equal(result.initial.status, 'missing', '旧稿没有初态时仍按缺失状态兼容读取')
})
check('有效保持镜允许初末态完全相同', () => assert.deepEqual(validateShotStates(base, options).errors, []))
check('持物有资产全集时必须注册，合法道具可进入同构中英出口', () => {
  const prop = source.assets.props.find((entry) => entry.name && entry.name_en)
  assert(prop, '需要真实已登记双语道具资产')
  const shot = copy(base)
  for (const phase of ['initialState', 'finalState']) shot[phase].find((entry) => entry.name === name).holding = prop.name
  assert.deepEqual(validateShotStates(shot, options).errors, [])
  assert.deepEqual(validateFinalState(shot.finalState, { characters: JSON.parse(row.characters), ...options }), [])
  const output = applyShotStates(shot, { ...options, nameEnOf: (value) => value === prop.name ? prop.name_en : 'Reference Character' })
  assert(output.worldStateIn.includes(prop.name) && output.worldStateOut.includes(prop.name))
  assert(output.worldStateInEn.includes(prop.name_en) && output.worldStateOutEn.includes(prop.name_en) && output.finalFrame.includes(prop.name_en))
})
check('未注册持物在首末校验/渲染出口均拒绝，不靠文本推断补道具', () => {
  const shot = copy(base), unregistered = 'unregistered_verification_prop'
  assert(!knownProps.has(unregistered))
  for (const phase of ['initialState', 'finalState']) shot[phase].find((entry) => entry.name === name).holding = unregistered
  assert.equal(validateShotStates(shot, options).errors.filter((error) => error.code === 'STATE_HOLDING_INVALID').length, 2)
  assert(validateFinalState(shot.finalState, { characters: JSON.parse(row.characters), ...options }).some((message) => message.includes('持物道具')))
  assert.throws(() => applyShotStates(shot, options), (error) => error.code === 'SHOT_STATE_INVALID' && error.issues.some((issue) => issue.code === 'STATE_HOLDING_INVALID'))
  for (const segmented of [false, true]) {
    const makeDoc = () => ({ scenes: [segmented ? { segments: [{ shots: [copy(shot)] }] } : { shots: [copy(shot)] }] })
    assert.equal(renderStoryboardInitialStates(makeDoc(), { knownProps }).skipped, 1)
    assert.equal(renderStoryboardFinalStates(makeDoc(), { knownProps }).skipped, 1)
  }
})
check('未知资产名单维持兼容，已知空名单拒绝非空持物，null与空值仍合法', () => {
  const shot = copy(base)
  const locationOnly = { knownCharacters, locationRefs: options.locationRefs }
  for (const phase of ['initialState', 'finalState']) shot[phase].find((entry) => entry.name === name).holding = 'unregistered_verification_prop'
  assert.deepEqual(validateShotStates(shot, locationOnly).errors, [])
  assert.deepEqual(validateShotStates(shot, { ...locationOnly, knownProps: null }).errors, [])
  assert(has(validateShotStates(shot, { ...locationOnly, knownProps: new Set() }), 'STATE_HOLDING_INVALID'))
  for (const empty of [undefined, null, '', ' ']) {
    for (const phase of ['initialState', 'finalState']) shot[phase].find((entry) => entry.name === name).holding = empty
    assert.deepEqual(validateShotStates(shot, { ...locationOnly, knownProps: new Set() }).errors, [])
  }
  const validPropName = source.assets.props.find((prop) => prop.name)?.name
  assert(validPropName, '真实快照需要一个可用道具名称')
  for (const phase of ['initialState', 'finalState']) shot[phase].find((entry) => entry.name === name).holding = validPropName
  assert.deepEqual(validateShotStates(shot, { ...locationOnly, knownProps: source.assets.props }).errors, [])
})
check('镜内姿态改变没有stateChanges时拒绝，明确登记后通过', () => {
  const changed = copy(base), entry = changed.finalState.find((e) => e.name === name)
  entry.posture = entry.posture === 'lying' ? 'prone' : 'lying'
  assert(has(validateShotStates(changed, options), 'STATE_CHANGE_UNEXPLAINED'))
  changed.actionIntent = { stateChanges: [{ name, fields: ['posture'] }] }
  assert.deepEqual(validateShotStates(changed, options).errors, [])
})
check('支撑引用来自场级目录，未知引用不静默通过', () => {
  assert.deepEqual(validateShotStates(located, locatedOptions).errors, [])
  assert(has(validateShotStates(located, options), 'STATE_SUPPORT_UNRESOLVED'))
  assert.equal(normalizeLocationRefs(refs).refs[0].sourceFingerprint, refs[0].sourceFingerprint)
})
check('未引用位置目录不影响本镜语义输入，目录排序稳定', () => {
  const unused = { ...refs[0], localKey: 'verification_unused', labelEn: 'unused surface' }
  const first = locationRefsForShot(located, refs)
  assert.deepEqual(locationRefsForShot(located, [unused, ...refs]), first)
  assert.deepEqual(locationRefsForShot(located, [{ ...unused, labelZh: '修改未引用位置' }, ...refs]), first)
  const unreferenced = locationRefsForShot(base, [unused])
  assert.equal(unreferenced.status, 'valid')
  assert.deepEqual(unreferenced.entries, [])
  assert(!Object.hasOwn(first, 'provided'))
})
check('状态变化只能引用本镜登记主体，裸变化不能代替动作过程', () => {
  const unknown = { ...base, actionIntent: { action: '验证动作', stateChanges: [{ name: 'unmounted_verification_subject', fields: ['posture'] }] } }
  assert(has(validateShotStates(unknown, { ...options, knownCharacters: new Set([...knownCharacters, 'unmounted_verification_subject']) }), 'STATE_CHANGE_CHARACTER_UNKNOWN'))
  const bare = { ...base, actionNote: '', action_note: '', actionIntent: { stateChanges: [{ name, fields: ['posture'] }] } }
  assert(has(validateShotStates(bare, options), 'STATE_CHANGE_WITHOUT_ACTION'))
})
check('跨镜换机位可以换画面左右，不能换身体姿态或支撑面', () => {
  const previousShot = { ...located, finalState: copy(located.finalState) }, current = copy(located)
  const entry = current.initialState.find((e) => e.name === name)
  entry.side = entry.side === 'frame-left' ? 'frame-right' : 'frame-left'
  const opts = { ...locatedOptions, previousShot, continuousWorld: true }
  assert.deepEqual(validateShotStates(current, opts).errors, [])
  entry.posture = STATE_POSTURES.find((p) => p !== entry.posture)
  assert(has(validateShotStates(current, opts), 'STATE_CONTINUITY_CONFLICT'))
  assert(!has(validateShotStates(current, { ...opts, continuousWorld: false }), 'STATE_CONTINUITY_CONFLICT'))
})
check('首末画外不推断整镜画外，明确的画外支撑事实仍参加连续性核对', () => {
  const shot = copy(located)
  for (const phase of ['initialState', 'finalState']) for (const entry of shot[phase]) entry.side = 'offscreen'
  assert.deepEqual(validateShotStates(shot, locatedOptions).errors, [])
  const current = copy(located)
  current.initialState.find((e) => e.name === name).supportRef = null
  const result = validateShotStates(current, { ...locatedOptions, previousShot: shot, continuousWorld: true })
  assert(has(result, 'STATE_CONTINUITY_CONFLICT'))
})
check('面向已登记画外对象不要求把对方挂成画内角色', () => {
  const other = [...knownCharacters].find((n) => n !== name)
  assert(other, '需要真实多角色资产')
  const entry = { ...copy(states.find((e) => e.name === name)), facing: other }
  const entries = [entry, { name: other, side: 'offscreen' }]
  const shot = { ...row, characters: [name], initialState: copy(entries), finalState: copy(entries), characterPresence: [{ name, mode: 'full' }, { name: other, mode: 'offscreen' }] }
  assert.deepEqual(validateShotStates(shot, options).errors, [])
  assert.deepEqual(validateFinalState(entries, { ...options, characters: [name], knownCharacters }), [])
})
check('局部声明约束首末可见部位；full不等于全身', () => {
  const partial = source.shots.find((s) => parseStateArray(s.character_presence_json).entries.some((e) => e.mode === 'partial'))
  assert(partial, '需真实局部入画行')
  const declaration = parseStateArray(partial.character_presence_json).entries.find((e) => e.mode === 'partial')
  const shot = { ...partial, initialState: copy(parseStateArray(partial.final_state_json).entries), finalState: copy(parseStateArray(partial.final_state_json).entries) }
  for (const phase of ['initialState', 'finalState']) shot[phase].find((e) => e.name === declaration.name).visibleParts = [...declaration.parts]
  assert.deepEqual(validateShotStates(shot, options).errors, [])
  shot.initialState.find((e) => e.name === declaration.name).visibleParts.push('verification_additional_part')
  assert(has(validateShotStates(shot, options), 'STATE_PRESENCE_CONFLICT'))
  shot.characterPresence = parseStateArray(partial.character_presence_json).entries.map((e) => e.name === declaration.name ? { name: e.name, mode: 'full' } : e)
  shot.actionIntent = { stateChanges: [{ name: declaration.name, fields: ['visibleParts'] }] }
  assert.deepEqual(validateShotStates(shot, options).errors, [])
})
check('完全遮挡必须有对象，初末双语同源渲染支撑/卧姿/可见部位', () => {
  const shot = copy(located), cover = [...knownProps][0]
  for (const phase of ['initialState', 'finalState']) {
    const e = shot[phase].find((entry) => entry.name === name)
    e.posture = 'lying'; e.lyingPose = 'left_side'; e.visibleParts = []; e.occludedBy = { kind: 'prop', name: cover }
  }
  assert.deepEqual(validateShotStates(shot, { ...options, locationRefs: refs }).errors, [])
  const views = renderFinalStateViews(shot.finalState, { locationRefs: refs, nameEnOf: () => 'Reference Character' })
  assert(views.en.includes('verification support surface') && views.en.includes('left side') && views.en.includes('fully occluded'))
  assert.equal(renderInitialStateViews(shot.initialState, { locationRefs: refs, nameEnOf: () => 'Reference Character' }).en, views.en)
  delete shot.initialState.find((entry) => entry.name === name).occludedBy
  assert(has(validateShotStates(shot, { ...options, locationRefs: refs }), 'STATE_OCCLUDER_MISSING'))
})
check('场景内部遮挡复用局部位置双语目录，无需独立道具或中文直通英文', () => {
  const shot = copy(located)
  for (const phase of ['initialState', 'finalState']) {
    const entry = shot[phase].find((e) => e.name === name)
    entry.visibleParts = []
    entry.occludedBy = { kind: 'location', sourceSceneId: location.id, localKey: refs[0].localKey }
  }
  assert.deepEqual(validateShotStates(shot, { ...locatedOptions, knownProps: new Set() }).errors, [])
  assert.equal(stateLocationRefs(shot).length, 1)
  const views = renderFinalStateViews(shot.finalState, { nameEnOf: () => 'Reference Character', locationRefs: refs })
  assert(views.en.includes('fully occluded by verification support surface'))
  assert(!/[\u3400-\u9fff]/.test(views.en))
  assert(has(validateShotStates(shot, { ...options, locationRefs: [] }), 'STATE_OCCLUDER_INVALID'))
})
check('同区域同朝向不是几何重叠的硬判据', () => {
  if (states.length < 2) return
  const entries = copy(states)
  entries.forEach((e) => { e.side = 'frame-left'; e.facing = 'left' })
  assert.deepEqual(validateFinalState(entries, { ...options, characters: entries.map((e) => e.name) }), [])
})
check('文件scene.shots与segments树均可渲染初末结构', () => {
  for (const segmented of [false, true]) {
    const shot = { ...copy(base), characters: JSON.parse(row.characters) }
    const scene = segmented ? { segments: [{ shots: [shot] }] } : { segments: [], shots: [shot] }
    scene.locationRefs = options.locationRefs
    const doc = { scenes: [scene] }
    assert.equal(renderStoryboardInitialStates(doc, { isKnownCharacter: (n) => knownCharacters.has(n) }).rendered, 1)
    assert.equal(renderStoryboardFinalStates(doc, { isKnownCharacter: (n) => knownCharacters.has(n) }).rendered, 1)
    assert(shot.initialStateJson && shot.finalStateJson)
  }
})
check('原结构未改时保存不丢原末帧/光位；变更时保留可确定差分后缀', () => {
  const initial = applyShotStates(base, { ...options, nameEnOf: () => 'Reference Character' })
  initial.finalFrame += ' Original lighting anchor.'; initial.final_frame = initial.finalFrame
  const unchanged = applyShotStates(initial, { ...options, existingShot: initial, nameEnOf: () => 'Reference Character' })
  assert.equal(unchanged.finalFrame, initial.finalFrame)
  const edited = { ...initial, finalState: copy(states) }
  edited.finalState.find((e) => e.name === name).side = 'frame-center'
  const rendered = applyShotStates(edited, { ...options, existingShot: initial, nameEnOf: () => 'Reference Character' })
  assert(rendered.finalFrame.endsWith(' Original lighting anchor.'))
})
check('已按新结构渲染的光位优先保留，保存再次派生及编译forceRender保持同版', () => {
  const opts = { ...locatedOptions, nameEnOf: () => 'Reference Character' }
  const old = applyShotStates(base, { ...options, nameEnOf: opts.nameEnOf })
  const prepared = applyShotStates(located, { ...opts, finalLight: 'Warm light from the fixed bedside lamp.' })
  const saved = applyShotStates(prepared, { ...opts, existingShot: old })
  const compiled = applyShotStates(prepared, { ...opts, existingShot: old, forceRender: true })
  assert.equal(saved.finalFrame, prepared.finalFrame)
  assert.equal(saved.final_frame, prepared.final_frame)
  assert.equal(compiled.finalFrame, prepared.finalFrame)
  assert.equal(compiled.worldStateOutEn, prepared.worldStateOutEn)
  const snakePrepared = { ...prepared, finalFrame: old.finalFrame }
  assert.equal(applyShotStates(snakePrepared, { ...opts, existingShot: old, forceRender: true }).finalFrame, prepared.finalFrame, '旧camel不能遮住与新结构匹配的snake产物')
})

const holdShot = (scope) => ({ ...row, actionNote: '', action_note: '', duration: 2, dialogue: [], timingPlan: { version: 1, source: timingSource({ actionNote: '' }, []), tailHoldSeconds: 0, tailReason: '', events: [
  { id: 'before', kind: 'pause', after: [], offsetSeconds: 0, durationSeconds: 1, reason: '验证保留开场' },
  { id: 'hold', kind: 'hold', after: ['before'], offsetSeconds: 0, durationSeconds: 1, reason: '验证显式保持', ...(scope === undefined ? {} : { scope }) },
] } })
check('真实尾巴微动/其余静止旧文本不再升级成全局冻结或对白减秒', () => {
  for (const shot of source.shots) {
    assert.equal(hasExplicitTailHold(shot.action_note), false)
    assert.equal(hasExplicitTailHold(shot), false)
    assert.equal(dialogueTailHoldSeconds(shot), 0)
  }
})
check('局部冻结只渲染声明角色部位，不触发全体尾冻或安全裁尾', () => {
  const shot = holdShot({ mode: 'freeze', targets: [name], parts: ['torso'] })
  assert.equal(explicitHoldWindows(shot).length, 1)
  assert.equal(hasExplicitTailHold(shot), false)
  assert.equal(tailHoldTrimSafe(shot), false)
  const text = renderExplicitHoldEn(shot, { nameEnOf: () => 'Reference Character' })
  assert(text.includes('1.000s to 2.000s') && text.includes('torso of Reference Character'))
  assert(!renderTimingPlan(shot).includes('1-2s:'), '有scope的保持只在精确指令渲染一次')
})
check('全体尾冻需显式全体全身；裁尾再需trimSafe', () => {
  const shot = holdShot({ mode: 'freeze', targets: 'all' })
  assert.equal(hasExplicitTailHold(shot), true)
  assert.equal(dialogueTailHoldSeconds(shot), 1)
  assert.equal(tailHoldTrimSafe(shot), false)
  shot.timingPlan.events[1].scope.trimSafe = true
  assert.equal(tailHoldTrimSafe(shot), true)
  shot.timingPlan.events[1].scope.parts = []
  assert.equal(tailHoldTrimSafe(shot), true, '空部位数组同样表示全身')
  assert(timingPlanContent(shot.timingPlan).events[1].scope.trimSafe)
  shot.actionNote = '动作内容已修改'
  assert.equal(tailHoldTrimSafe(shot), false, '源变化后的过期计划不能驱动自动裁尾')
})
check('旧无scope保持及tailHoldSeconds只维持姿态，非法局部裁尾声明拒绝', () => {
  const shot = holdShot()
  shot.timingPlan.tailHoldSeconds = 1; shot.timingPlan.tailReason = '验证余韵'; shot.duration = 3
  assert.equal(explicitHoldWindows(shot).length, 0)
  assert.equal(hasExplicitTailHold(shot), false)
  const invalid = holdShot({ mode: 'freeze', targets: [name], trimSafe: true })
  assert(evaluateTimingPlan(invalid.timingPlan).errors.some((e) => e.includes('安全裁尾')))
})
check('全体冻结与动作重叠、未挂载的保持目标均给出明确错误', () => {
  const overlap = holdShot({ mode: 'freeze', targets: 'all' })
  overlap.timingPlan.source.actionNote = '验证动作'
  overlap.timingPlan.events[0] = { ...overlap.timingPlan.events[0], kind: 'action', phase: 'execution', durationSeconds: 2 }
  overlap.timingPlan.events[1].after = []
  assert(evaluateTimingPlan(overlap.timingPlan).errors.some((e) => e.includes('全体冻结') && e.includes('时间重叠')))
  const unknown = holdShot({ mode: 'pose', targets: ['unmounted_verification_subject'] })
  assert(shotTimingEvaluation(unknown).errors.some((e) => e.includes('保持目标不在本镜角色名单')))
})
check('实际时间计划UI保存保留scope/未知部位/stateChanges，新增冻结不默认全体', () => {
  const uiSource = fs.readFileSync(path.join(root, '..', 'src/components/ShotTimingDialog.vue'), 'utf8')
    .match(/<script setup>([\s\S]*?)<\/script>/)[1].replace(/^import[^\n]*\n/gm, '')
  const context = { computed, ref, onMounted() {}, structuredClone, STATE_CHANGE_FIELDS, STATE_CHANGE_FIELD_LABELS,
    timingPlanValue: (v) => v, timingSource, defineProps: () => ({ episodeId: source.episode.id, shot: {
      ...row, actionNote: row.action_note, characters: JSON.parse(row.characters), timingPlan: null,
    } }), defineEmits: () => () => {}, api: {} }
  vm.runInNewContext(`${uiSource}\nglobalThis.verifyUI = {events, plan, addEvent, setHoldMode, setAllTargets, setParts, partInputs, addStateChange};`, context)
  const ui = context.verifyUI
  ui.addEvent('hold')
  const event = ui.events.value[0]
  ui.setHoldMode(event, 'freeze')
  assert(Array.isArray(event.scope.targets) && !event.scope.targets.length)
  assert.equal(event.scope.trimSafe, undefined)
  ui.setAllTargets(event, true)
  ui.setParts(event, 'legacy_unknown_part,')
  assert.equal(ui.partInputs.value[event.id], 'legacy_unknown_part,')
  assert.equal(ui.plan.value.events[0].scope.parts[0], 'legacy_unknown_part')
  ui.addEvent('action', { phase: 'execution' })
  ui.addStateChange(ui.events.value[1])
  ui.events.value[1].stateChanges[0] = { name, fields: ['posture'] }
  assert.equal(ui.plan.value.events[1].stateChanges[0].fields[0], 'posture')
})
console.log(`状态/保持纯函数验证通过：${passed.length}组；来源${source.shots.length}条真实镜行，零写库、零模型调用。`)
