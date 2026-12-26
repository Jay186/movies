// 零收费回归：真实 UI 库行经过 GET/前端映射后，执行实际生成解析器与纯函数。
// 只 readonly 打开数据库；禁止 import db.js，禁止网络与生成物写入。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { parse } from '../../node_modules/@babel/parser/lib/index.js'
import { config } from '../config.js'
import * as postHooks from '../ai/postHooks.js'
import * as semantics from '../ai/shotSemantics.js'
import { buildStoryboardContract } from '../ai/skillContract.js'
import * as finalState from '../ai/renderFinalState.js'
import * as structuredState from '../../shared/storyboardState.js'
import * as stateContract from '../ai/storyboardStateContract.js'
import * as physicalContinuity from '../ai/storyboardStateContinuity.js'
import { parseDialogue, parseDialogueDetailed } from '../ai/dialogue.js'
import * as dialogueTiming from '../ai/dialogueTiming.js'
import * as timingPlan from '../ai/shotTimingPlan.js'
import { bindDirectorTiming, prepareDirectorShot } from '../ai/storyboardDirectorPlan.js'
import { timingPlanContent } from '../../shared/storyboardTiming.js'
import { parseScriptDurationHint, parseScriptDurationBudget, storyboardDurationBudgetIssues } from '../ai/scriptBlocks.js'
import { toneSpeedTier } from '../ai/toneLexicon.js'
import { hasMotionState } from '../ai/stateModifiers.js'
import { anchorSpecOf, deriveCameraFromAnchor, isMainAnchorShot } from '../ai/anchorSignatures.js'
import { normalizeActionIntent } from '../ai/actionIntent.js'
import { normalizeShotType, shotTypeTermsText } from '../ai/shotTypes.js'
import { normalizeSceneAssetName, sceneAssetNameHasStructuredMeta } from '../ai/assetTypes.js'
import { applyShotStates } from '../ai/shotState.js'
import { semanticReviewStatus } from '../ai/storyboardSemanticReview.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const modules = new Map()
const quiet = { log() {}, warn() {}, error() {} }
const noSideEffect = () => { throw new Error('验证禁止网络、写库与文件写入') }
function moduleOf(relative) {
  if (!modules.has(relative)) {
    const source = fs.readFileSync(path.join(root, relative), 'utf8')
    modules.set(relative, { source, ast: parse(source, { sourceType: 'module' }) })
  }
  return modules.get(relative)
}
function walk(node, visit) {
  if (!node || typeof node !== 'object') return
  visit(node)
  for (const value of Object.values(node)) for (const child of Array.isArray(value) ? value : [value]) walk(child, visit)
}
function find(node, test) {
  let result
  walk(node, (item) => { if (!result && test(item)) result = item })
  assert(result, '当前真实代码中缺少待验证节点')
  return result
}
const baseScope = { config, ...postHooks, ...semantics, ...finalState, ...structuredState, ...stateContract, ...physicalContinuity, parseDialogue, parseDialogueDetailed,
  ...dialogueTiming, ...timingPlan, timingPlanContent, parseScriptDurationHint, storyboardDurationBudgetIssues,
  Set, Map,
  toneSpeedTier, hasMotionState, anchorSpecOf, deriveCameraFromAnchor, isMainAnchorShot, applyShotStates,
  normalizeActionIntent, normalizeShotType, shotTypeTermsText, normalizeSceneAssetName, sceneAssetNameHasStructuredMeta,
  console: quiet, fetch: noSideEffect, execute: noSideEffect,
  fs: { mkdirSync: noSideEffect, writeFileSync: noSideEffect }, path, tasksDir: root,
}
function isolate(relative, names, dependencies = {}) {
  const { source, ast } = moduleOf(relative)
  const declarations = new Map()
  for (const item of ast.program.body) {
    const node = item.declaration || item
    if (node.type === 'FunctionDeclaration') declarations.set(node.id.name, { node, source: source.slice(node.start, node.end) })
    if (node.type === 'VariableDeclaration') for (const declarator of node.declarations) {
      if (declarator.id.type === 'Identifier') declarations.set(declarator.id.name,
        { node: declarator, source: `${node.kind} ${source.slice(declarator.start, declarator.end)};` })
    }
  }
  const selected = new Set()
  const select = (name) => {
    if (selected.has(name) || !declarations.has(name)) return
    selected.add(name)
    walk(declarations.get(name).node, (node) => { if (node.type === 'Identifier' && node.name !== name) select(node.name) })
  }
  names.forEach((name) => { assert(declarations.has(name), `${relative} 缺少 ${name}`); select(name) })
  const code = [...declarations].filter(([name]) => selected.has(name)).map(([, entry]) => entry.source).join('\n')
  return vm.runInNewContext(`${code}\n({${names.join(',')}})`, { ...baseScope, ...dependencies })
}
const db = new Database(config.db.path, { readonly: true })
const rawShots = db.prepare(`SELECT s.*, ss.episode_id, ss.scene_number, ss.title AS scene_title
  FROM shots s JOIN storyboard_scenes ss ON ss.id=s.storyboard_scene_id ORDER BY ss.episode_id, ss.scene_number, s.start_time, s.id`).all()
assert(rawShots.length, '需真实 UI 镜行才能验证，不能以空样本宣称通过')
const episodeId = rawShots[0].episode_id
const assets = {
  characters: db.prepare('SELECT * FROM characters WHERE episode_id = ? ORDER BY id').all(episodeId),
  scenes: db.prepare('SELECT *, title AS name, summary AS description FROM scenes WHERE episode_id = ? ORDER BY scene_number').all(episodeId),
  props: db.prepare('SELECT * FROM props WHERE episode_id = ? ORDER BY id').all(episodeId),
}
const actualStateScenes = db.prepare('SELECT id, scene_number, script_scene_id, title, location_refs_json FROM storyboard_scenes WHERE episode_id = ? ORDER BY scene_number').all(episodeId)
const reviewSources = db.prepare('SELECT id,source_text AS text,stable_key FROM episode_script_scenes WHERE episode_id=?').all(episodeId)
const reviewBeats = db.prepare('SELECT stable_key,ordinal,source_text AS sourceText,requirements_json,review_status AS reviewStatus FROM episode_script_beats WHERE episode_id=? ORDER BY ordinal').all(episodeId)
db.close()
assert(assets.characters.length >= 2 && assets.scenes.length, '需真实 UI 两个角色与场景资产')
const { source: routeSource, ast: routeAst } = moduleOf('routes/episodes.js')
const routeMap = find(routeAst, (node) => node.type === 'AssignmentExpression'
  && node.left?.object?.name === 's' && node.left?.property?.name === 'shots'
  && node.right?.type === 'CallExpression' && node.right.callee?.property?.name === 'map').right.arguments[0]
const routeHelpers = { ...isolate('routes/episodes.js', ['semanticResponseValue']),
  ...isolate('storyboard/model.js', ['parseRelatedShots']),
  ...isolate('storyboard/statePersistence.js', ['shotStateIssues']) }
const mapGetShot = (scene) => vm.runInNewContext(routeSource.slice(routeMap.start, routeMap.end), {
  ...baseScope, ...routeHelpers, s: { locationRefs: semantics.parseSemanticArray(scene.location_refs_json).entries },
  characters: assets.characters, props: assets.props, beatIdsByShot: new Map(), shotEnglishStale: () => false,
  semanticContext: { assets }, semanticStateForStoredShot: (shot) => {
    const source = reviewSources.find((row) => row.id === scene.script_scene_id)
    return semanticReviewStatus(shot, { scope: source ? { ...source, beats: reviewBeats.filter((beat) => beat.stable_key === source.stable_key)
      .map((beat) => ({ ...beat, facts: semantics.parseSemanticArray(beat.requirements_json).entries })) } : null, assets })
  },
})
const ui = isolate('../src/stores/project.js', ['mapStoryboardScenes'])
const sceneShots = rawShots.filter((shot) => shot.episode_id === episodeId)
const uiShots = ui.mapStoryboardScenes(actualStateScenes.map((scene) => ({ ...scene,
  shots: sceneShots.filter((shot) => shot.storyboard_scene_id === scene.id).map(mapGetShot(scene)),
}))).flatMap((scene) => scene.shots)
const [A, B] = assets.characters.map((row) => row.name)
const sceneName = assets.scenes[0].name
const nameEnOf = (name) => [...assets.characters, ...assets.props].find((row) => row.name === name)?.name_en || name
const known = new Set(assets.characters.map((row) => row.name))
assert.equal(uiShots.length, sceneShots.length, '真实原始镜行不得因测试分场而丢失')
for (const shot of uiShots) assert.equal(shot.stateIssues.errors.length, 0, `真实原样GET/store状态不能因持物校验误拒绝：${shot.shotNumber}`)
const fixture = { ...uiShots[0], characters: [A], sceneAssets: [sceneName], propAssets: [], dialogue: [],
  // 此夹具明确模拟旧缺结构输入；反打/导入另行设置结构，不能继承真实行补齐后的别套角色初末态。
  initialStateJson: '', finalStateJson: '', timingPlan: null, actionIntent: null,
  characterPresence: [{ name: A, mode: 'full' }],
  shotType: uiShots[0].shotType || '中景', cameraAngle: uiShots[0].cameraAngle || '侧45度',
  cameraElevation: uiShots[0].cameraElevation || '平视', shotRole: '辅助镜',
  duration: Number(config.storyboard.durationMin), startTime: 0, scriptSpan: `@${A}观察环境。`,
  worldStateIn: `@${A}：画面右·站姿`, worldStateOut: '',
}
const previous = { ...fixture, characters: [A], transitionIn: '承接',
  worldStateOut: `@${A}：画面左·坐姿；@${B}：画面外`, finalFrame: `${nameEnOf(A)} is seated at frame left.` }
const continued = { ...fixture, transitionIn: '承接' }
assert(postHooks.canInheritWorldState(continued, previous))
assert(postHooks.canInheritWorldState({ ...continued, sceneAssets: undefined, scene_assets: JSON.stringify([sceneName]),
  cameraAngle: undefined, camera_angle: previous.cameraAngle, shotType: undefined, shot_type: previous.shotType }, previous))
for (const edit of [{ transitionIn: '切' }, { transitionIn: '' }, { transitionIn: '视线匹配' },
  { sceneAssets: [`${sceneName}（另一个空间）`] }, { cameraAngle: previous.cameraAngle === '背面' ? '正面' : '背面' },
  { cameraElevation: previous.cameraElevation === '俯拍' ? '仰拍' : '俯拍' }, { shotType: `${previous.shotType}（不同景别）` }]) {
  assert.equal(postHooks.canInheritWorldState({ ...continued, ...edit }, previous), false)
}
assert.equal(postHooks.canInheritWorldState(continued, null), false)
assert.equal(postHooks.canInheritWorldState({ ...continued, sceneAssets: [] }, { ...previous, sceneAssets: [] }), false)
assert.equal(postHooks.canInheritWorldState({ ...continued, characters: [A, B] }, previous), false)
assert.equal(postHooks.canInheritWorldState({ ...continued, characterPresence: [{ name: A, mode: 'partial', parts: ['shoulder'], sameInstance: true }] }, previous), false)
const promptRules = isolate('ai/storyboardRules.js', ['antiMorphDriftRule', 'frameSideConversionRule'])
const generation = isolate('ai/doubao.js', ['lockedWorldStateIn', 'buildShotCreativeMessages', 'buildSemanticRetryNote', 'buildFinalStateRetryNote'], promptRules)
const card = `【场景坐标系】南=机位\n【人物初始位】@${A}：东侧，站立，背靠门\n【节拍闭环】结束`
assert.equal(generation.lockedWorldStateIn(continued, previous, card, [A], { worldStateIn: '本镜新画面' }), previous.worldStateOut)
for (const edit of [{ transitionIn: '切' }, { sceneAssets: [`${sceneName}（不同空间）`] },
  { cameraAngle: previous.cameraAngle === '过肩' ? '背面' : '过肩' }, { transitionIn: '视线匹配' }]) {
  assert.equal(generation.lockedWorldStateIn({ ...continued, ...edit }, previous, card, [A], { worldStateIn: '本镜新画面' }), '本镜新画面')
}
assert.equal(generation.lockedWorldStateIn({ ...fixture, worldStateIn: '' }, null, card, [A]), `@${A}：东侧，站立，背靠门`)
assert.equal(generation.lockedWorldStateIn({ ...fixture, worldStateIn: '', transitionIn: '切' }, previous, card, [A]), '')
const messages = generation.buildShotCreativeMessages({ current: fixture, prev: previous, blockingPlan: card })
assert(messages[0].content.includes('initialState') && messages[0].content.includes('characterPresence 必填数组'))
assert(messages[0].content.includes('仅明确局部入画') && messages[0].content.includes('sameInstance:true'))
assert(messages[0].content.includes('本镜机位建立开场画面'))
assert(!messages[0].content.includes('以及 relations、factBindings'), '无事实镜不能强迫声明不存在的事实')
assert.equal(generation.buildSemanticRetryNote([]), '')
const retryNote = generation.buildSemanticRetryNote([{ shotNumber: fixture.shotNumber, errors: ['在场声明缺失'] }])
assert(retryNote.includes('initialState') && retryNote.includes('本镜机位建立开场画面'))
assert(retryNote.includes('characterPresence 必填数组') && retryNote.includes('逐一覆盖本镜 characters'))
assert(retryNote.includes('partial=仅明确局部入画') && retryNote.includes('必须 parts 和 sameInstance:true'))
assert(retryNote.includes('description/actionNote/dialogue/humanVoice/initialState/characterPresence/finalState/finalLight'))
function assertPresenceExamples(text) {
  const examples = [...text.matchAll(/\{"name":"角色名","mode":"([^"]+)"[^\n]*\}/g)].map(([raw]) => JSON.parse(raw))
  assert.equal(examples.length, semantics.PRESENCE_MODES.length, '每种形态必须提供独立合法示例')
  assert.equal(examples.map((entry) => entry.mode).sort().join(','), [...semantics.PRESENCE_MODES].sort().join(','))
  for (const entry of examples) assert.equal(semantics.normalizePresence([entry], {
    characters: [entry.name], requireComplete: true,
  }).errors.length, 0, '实际校验器必须接受每个格式示例')
  assert(!/"mode"\s*:\s*"full\|partial\|offscreen"/.test(text), 'JSON 示例不能输出选项串')
  assert(text.includes('每条必须包含 name 和 mode 两个键'))
}
assertPresenceExamples(buildStoryboardContract())
assertPresenceExamples(messages[0].content)
assertPresenceExamples(retryNote)
assert(retryNote.includes('本镜没有已绑定事实，不得编造 factId 或 factBindings'))
const boundFacts = [{ facts: [{ factId: 'presence-regression-fact', kind: 'posture', subject: A, type: 'standing' }] }]
assertPresenceExamples(generation.buildShotCreativeMessages({ current: fixture, beatFacts: boundFacts })[0].content)
const boundRetryNote = generation.buildSemanticRetryNote([{ errors: ['在场声明缺失'] }], { beatFacts: boundFacts })
assertPresenceExamples(boundRetryNote)
assert(boundRetryNote.includes('按本镜已绑定事实保留 relations 和 factBindings'))
assert(!boundRetryNote.includes('本镜没有已绑定事实'))
const finalRule = finalState.finalStateOutputRule()
for (const [raw] of finalRule.matchAll(/\{"name":"角色名"[^}]*\}/g)) {
  assert.equal(finalState.validateFinalState([JSON.parse(raw)], { characters: ['角色名'] }).length, 0,
    '末帧格式示例必须能被真实校验器接受')
}
const finalRetry = generation.buildFinalStateRetryNote([{ errors: ['结构缺失'] }])
assert(finalRetry.includes(finalRule))
assert(messages[0].content.includes(finalRule))
const factsMessage = generation.buildShotCreativeMessages({ current: fixture, beatFacts: boundFacts })[0].content
for (const text of [messages[0].content, factsMessage, finalRetry]) {
  assert(!/"(?:mode|side|posture|facing|type|phase|carrier)"\s*:\s*"[^"]*\|/.test(text),
    '生成及纠偏 JSON 示例不能再将枚举选项串写入字段值')
}
const missingPresence = semantics.normalizeShotSemantics({}, { characters: [A], knownCharacters: known, requireComplete: true })
assert(missingPresence.errors.some((error) => error.includes('缺少 characterPresence')))
assert.equal(semantics.normalizeShotSemantics({ characterPresence: [] }, { characters: [], knownCharacters: known, requireComplete: true }).errors.length, 0)
assert(semantics.normalizeShotSemantics({ characterPresence: [{ name: A, mode: 'partial', parts: ['shoulder'] }] },
  { characters: [A], knownCharacters: known, requireComplete: true }).errors.some((error) => error.includes('sameInstance:true')))

// 末帧的合法画外登记不能补入画内 characters；合法可见登记仍能补全计划漏人。
const offscreenShot = { ...fixture, finalState: [{ name: A, side: 'frame-left', posture: 'standing', facing: 'camera' }, { name: B, side: 'offscreen' }],
  finalLight: 'warm light from frame left' }
const rendered = finalState.renderStoryboardFinalStates({ scenes: [{ segments: [{ shots: [offscreenShot] }] }] }, { nameEnOf, isKnownCharacter: (name) => known.has(name) })
assert.equal(rendered.skipped, 0)
assert(!offscreenShot.characters.includes(B) && offscreenShot.worldStateOut.includes(`@${B}：画面外`))
assert(offscreenShot.finalFrame.includes(`${nameEnOf(B)} is offscreen.`))
const visibleShot = { ...fixture, finalState: [{ name: A, side: 'frame-left', posture: 'standing', facing: 'camera' },
  { name: B, side: 'frame-right', posture: 'standing', facing: 'camera' }] }
assert.equal(finalState.renderStoryboardFinalStates({ scenes: [{ segments: [{ shots: [visibleShot] }] }] },
  { nameEnOf, isKnownCharacter: (name) => known.has(name) }).skipped, 0)
assert(visibleShot.characters.includes(B))

// 三条生产路径实际参数/返回结构接线，不能只验证叶子函数。
const doubao = moduleOf('ai/doubao.js')
const main = find(doubao.ast, (node) => node.type === 'FunctionDeclaration' && node.id?.name === 'generateStoryboard')
const regen = find(doubao.ast, (node) => node.type === 'FunctionDeclaration' && node.id?.name === 'regenerateShot')
const file = find(doubao.ast, (node) => node.type === 'FunctionDeclaration' && node.id?.name === 'generateStoryboardFromFile')
const planHelpers = isolate('ai/doubao.js', ['CAMERA_ANGLE_VALUES', 'computeShotContentFloor'])
const prepareNode = find(main, (node) => node.type === 'VariableDeclarator' && node.id?.name === 'preparePlanSegments').init
const prepare = vm.runInNewContext(doubao.source.slice(prepareNode.start, prepareNode.end), {
  ...baseScope, ...planHelpers, prepareDirectorShot,
})
const planShot = { ...fixture, scriptBeatIds: [], dialogue: [], visualIntent: fixture.description,
  director: { viewpoint: '观察动作主体', composition: '保留主体空间', revealAfterBeatOrdinals: [] },
  timingPlan: { version: 1, tailHoldSeconds: 0, events: [{ id: 'action', kind: 'action', phase: 'execution',
    after: [], offsetSeconds: 0, durationSeconds: config.storyboard.cutDurationMin, reason: '看清动作', visibleEvidence: fixture.description }] },
}
const planScope = { text: fixture.scriptSpan, beats: [] }
for (const cameraAngle of planHelpers.CAMERA_ANGLE_VALUES) {
  assert.equal(prepare([{ shots: [{ ...planShot, cameraAngle }] }], planScope)[0].shots[0].cameraAngle, cameraAngle)
}
assert.throws(() => prepare([{ shots: [{ ...planShot, cameraAngle: '侧45度+微俯' }] }], planScope),
  /机位="侧45度\+微俯".*合法机位=.*cameraAngle 不得填组合值/,
  '错误必须显示实际机位与合法枚举，不能默默改成正面')
for (const [label, production] of [['main', main], ['regenerate', regen]]) {
  const normalizeCall = find(production, (node) => node.type === 'CallExpression' && node.callee?.name === 'normalizeShotSemantics')
  const options = vm.runInNewContext(`(${doubao.source.slice(normalizeCall.arguments[1].start, normalizeCall.arguments[1].end)})`, {
    ...baseScope, assets, knownCharNames: known, p: fixture, current: fixture, presenceScope: fixture, shotRaw: fixture,
    singleShotPlan: { beatFacts: [] }, beatFacts: [],
    creative: { description: fixture.description, actionNote: fixture.actionNote, finalState: [] }, toNameArr: (value) => Array.isArray(value) ? value : JSON.parse(value || '[]'),
  })
  assert.equal(options.requireComplete, true, `${label} 必须严格校验新镜在场形态`)
  assert(options.knownCharacters?.has(B), `${label} 必须允许合法画外资产登记`)
  const inCall = find(production, (node) => node.type === 'CallExpression' && node.callee?.name === 'lockedWorldStateIn')
  assert.equal(inCall.arguments[4]?.name, 'creative', `${label} 必须接入模型按新机位产出的进镜态`)
}
const fileSource = doubao.source.slice(file.start, file.end)
assert(/characterPresence/.test(fileSource) && /worldStateIn/.test(fileSource), '文件导入必须保留原稿在场形态和进镜态')
const normalize = isolate('ai/doubao.js', ['normalizeStoryboard'], {
  ...isolate('ai/storyboardContractValidator.js', ['parseActionTimeUpperBounds', 'parseActionTimeLowerBounds',
    'rebaseActionTimeText', 'parseActionPoints', 'demoteExtraActionBeats', 'stateAnchorRequirements']),
  ...isolate('ai/shared.js', ['stripCjkParentheticals', 'escapeRegExp']),
  ...isolate('ai/videoSemantics.js', ['filterOffscreenStateEntries']),
})
const stateAnchors = isolate('ai/storyboardContractValidator.js', ['stateAnchorRequirements'])
const proneAnchor = stateAnchors.stateAnchorRequirements('@角色：画面中央·躺卧·俯卧').find(({ name }) => name === 'prone')
assert(proneAnchor, '明确的俯卧末态仍需核对末帧')
const renderedProne = finalState.renderFinalStateViews([
  { name: A, side: 'frame-center', posture: 'lying', lyingPose: 'prone' },
], { nameEnOf }).finalFrame
assert(proneAnchor.pattern.test(renderedProne), '同源末帧渲染器的 lying on its front 必须满足俯卧锚')
for (const pronoun of ['its', 'his', 'her', 'their', 'the']) {
  assert(proneAnchor.pattern.test('The actor is lying on ' + pronoun + ' front.'), '明确俯卧措辞应与状态锚同构')
}
assert(!proneAnchor.pattern.test('The actor is lying on its back.'), '仰卧不能满足俯卧锚')
assert(!proneAnchor.pattern.test('The actor is lying on its left side.'), '侧卧不能满足俯卧锚')
const postureMatch = isolate('ai/storyboardContractValidator.js', ['findUprightCharacterPosture']).findUprightCharacterPosture
for (const names of [[], ['Yi Er', 'Bu Bu']]) {
  assert.equal(postureMatch('A black bow tie sits at her neck.', names), null, '衣饰的摆放不能当作角色坐姿')
  assert.equal(postureMatch('Its black bow tie sitting neatly against its neck.', names), null, '所属物的姿态不属于代词主体')
  assert(postureMatch('Yi Er sits quietly beside the pillow.', names), '角色明确坐姿仍应命中')
  assert(postureMatch('Bu Bu stands upright beside the bed.', names), '角色明确站姿仍应命中')
  assert(postureMatch('They sit quietly beside the pillow.', names), '人称代词坐姿仍应命中')
}
assert(postureMatch('yi er sits quietly beside the pillow.', ['Yi Er']), '已登记英文名仍允许大小写差异')
const carriedPresence = [{ name: A, mode: 'full' }, { name: B, mode: 'offscreen' }]
const normalized = normalize.normalizeStoryboard({ scenes: [{ shots: [{ ...fixture, characterPresence: carriedPresence }] }] })
assert.equal(JSON.stringify(normalized.scenes[0].shots[0].characterPresence), JSON.stringify(carriedPresence))
assert.equal(normalized.scenes[0].shots[0].worldStateIn, fixture.worldStateIn)

const parsingHelpers = isolate('ai/doubao.js', ['mergeCreativeFields', 'buildAssetMaps', 'normalizeShotAssets', 'toNameArr', 'mergeContinuityPresenceCharacters'], {
  ...isolate('ai/shared.js', ['assetNameKey']), pickContainmentCandidate: noSideEffect,
})
const parserScope = { ...baseScope, ...generation, ...normalize, ...parsingHelpers, ...isolate('ai/shared.js', ['extractFirstJson']),
  bindDirectorTiming,
  ctx: {},
  assets, knownCharNames: known, knownPropNames: new Set(assets.props.map((prop) => prop.name)), isKnownCharacter: (name) => known.has(name), finalStateNameEnOf: nameEnOf,
  assetMaps: parsingHelpers.buildAssetMaps(assets),
}
function parserOf(production, parserName, scope = {}) {
  const node = find(production, (node) => node.type === 'VariableDeclarator' && node.id?.name === parserName).init
  const diagnostics = []
  return vm.runInNewContext(`(() => { let semanticSkips = [], finalStateSkips = [], lastSemIssues = [], lastDurationClamps = [], lastTimingIssues = [];
    const ${parserName} = ${doubao.source.slice(node.start, node.end)};
    return { parse: ${parserName}, errors: () => semanticSkips, semanticIssues: () => lastSemIssues, diagnostics: () => diagnostics }; })()`, {
    ...parserScope, ...scope, diagnostics, console: { ...quiet, warn: (...values) => diagnostics.push(values.join(' ')) },
  })
}
const reverseShot = { ...fixture, cameraAngle: fixture.cameraAngle === '过肩' ? '背面' : '过肩', transitionIn: '切', worldStateIn: '' }
const creative = { description: `@${A}坐在画面右侧，保持已经坐下的姿态。`, actionNote: `At 0s @${A}保持坐姿，呼吸平缓。`,
  dialogue: [], humanVoice: '', worldStateIn: `@${A}：画面右·坐姿`, characterPresence: [{ name: A, mode: 'full' }],
  initialState: [{ name: A, side: 'frame-right', posture: 'seated', facing: 'camera' }, { name: B, side: 'offscreen' }],
  finalState: [{ name: A, side: 'frame-right', posture: 'seated', facing: 'camera' }, { name: B, side: 'offscreen' }],
  finalLight: 'warm light from frame left' }
const mainParser = parserOf(main, 'parseStoryboardJson', { singleShotPlan: { current: reverseShot, prev: previous,
  blockingPlan: card, beatFacts: [], shotNumber: reverseShot.shotNumber } })
const mainResult = await mainParser.parse(JSON.stringify(creative))
const mainShot = mainResult.scenes[0].shots[0]
parsingHelpers.mergeContinuityPresenceCharacters(mainResult, { knownCharacters: parserScope.assetMaps.characters })
assert.equal(mainParser.errors().length, 0, mainParser.errors().flatMap((entry) => entry.errors || [])
  .map((message) => assets.characters.reduce((text, row) => text.split(row.name).join('[registered character]'), message)).join('; '))
assert.equal(mainShot.worldStateIn, finalState.renderInitialStateViews(creative.initialState, { nameEnOf }).zh, '反打应保持坐姿并采用新画面侧位')
assert(!mainShot.characters.includes(B), '主生成不能把 silent offscreen 登记补成画内人物')
assert.equal(mainShot.characterPresence[0].mode, 'full')
assert.equal(JSON.stringify(semantics.parseSemanticArray(mainShot.finalStateJson).entries), JSON.stringify(creative.finalState),
  '主生成规范化后的末态必须来自本次渲染，不能保留 UI 旧camel副本')
const regenParser = parserOf(regen, 'parseRegenShot', { current: reverseShot, prev: previous, blockingPlan: card,
  scriptSpan: fixture.scriptSpan, sceneTitle: sceneShots[0].scene_title, beatFacts: [] })
const regenResult = regenParser.parse(JSON.stringify(creative))
assert(regenResult && !regenResult.characters.includes(B), regenParser.semanticIssues().map((issue) => issue.code).join(',')
  || regenParser.diagnostics().map((message) => assets.characters.reduce((text, row) => text.split(row.name).join('[registered character]'), message)).join(';'))
assert.equal(regenResult.worldStateIn, finalState.renderInitialStateViews(creative.initialState, { nameEnOf }).zh)
assert.equal(regenResult.characterPresence[0].mode, 'full')
const missingState = { ...creative }; delete missingState.worldStateIn; delete missingState.initialState
const missingStateMain = parserOf(main, 'parseStoryboardJson', { singleShotPlan: { current: reverseShot, prev: previous,
  blockingPlan: card, beatFacts: [], shotNumber: reverseShot.shotNumber } })
await missingStateMain.parse(JSON.stringify(missingState))
assert(missingStateMain.errors().some((entry) => entry.errors.some((error) => error.includes('缺少 worldStateIn'))))
assert.equal(regenParser.parse(JSON.stringify(missingState)), null)
assert(regenParser.semanticIssues().some((issue) => issue.code === 'WORLD_STATE_IN_MISSING'))
const noPresence = { ...creative }; delete noPresence.characterPresence
assert.equal(regenParser.parse(JSON.stringify(noPresence)), null)
assert(regenParser.semanticIssues().some((issue) => issue.message?.includes('缺少 characterPresence')))
const addedVisible = { ...creative, finalState: [creative.finalState[0],
  { name: B, side: 'frame-right', posture: 'standing', facing: 'camera' }] }
assert.equal(regenParser.parse(JSON.stringify(addedVisible)), null)
assert(regenParser.semanticIssues().some((issue) => issue.code === 'SHOT_SEMANTICS_INVALID'
  && issue.message.includes(B) && issue.message.includes('缺少 characterPresence')),
  '从末态补入可见角色后，缺失在场声明必须进入既有纠错路径')
const declaredBoth = parserOf(regen, 'parseRegenShot', { current: { ...reverseShot, characters: [A, B] },
  prev: previous, blockingPlan: card, scriptSpan: fixture.scriptSpan, sceneTitle: sceneShots[0].scene_title, beatFacts: [] })
const completePresence = declaredBoth.parse(JSON.stringify({ ...addedVisible,
  characterPresence: [{ name: A, mode: 'full' }, { name: B, mode: 'full' }] }))
assert(completePresence && completePresence.characters.includes(B), '计划已声明的角色及完整在场声明必须通过')
assert.equal(completePresence.characterPresence.length, 2)

// 本次故障：两个有 name、缺 mode 的条目经过真实生成解析器，不得被默认补为 full。
const twoCharacterCurrent = { ...reverseShot, characters: [A, B] }
const corrected = { ...addedVisible, characterPresence: [
  { name: A, mode: 'partial', parts: ['back_of_head'], sameInstance: true }, { name: B, mode: 'full' },
] }
const presenceParser = () => parserOf(main, 'parseStoryboardJson', { singleShotPlan: {
  current: twoCharacterCurrent, prev: previous, blockingPlan: card, beatFacts: [], shotNumber: fixture.shotNumber,
} })
async function parsedPresenceResult(data) {
  const parser = presenceParser()
  const storyboard = await parser.parse(JSON.stringify(data))
  return { storyboard, semanticSkips: parser.errors(), parseError: null }
}
const missingModeResult = await parsedPresenceResult({ ...corrected, characterPresence: [{ name: A }, { name: B }] })
for (const name of [A, B]) assert(missingModeResult.semanticSkips.some((entry) => entry.errors
  .some((message) => message.includes(name) && message.includes('characterPresence.mode 缺失'))))
assert.equal(missingModeResult.storyboard.scenes[0].shots[0].characterPresence.length, 0)
assert.equal(declaredBoth.parse(JSON.stringify({ ...corrected, characterPresence: [{ name: A }, { name: B }] })), null)
assert(declaredBoth.semanticIssues().some((issue) => issue.message?.includes('characterPresence.mode 缺失')))
const correctedResult = await parsedPresenceResult(corrected)
assert.equal(correctedResult.semanticSkips.length, 0)
assert.equal(correctedResult.storyboard.scenes[0].shots[0].characterPresence[0].mode, 'partial')
assert.equal(declaredBoth.parse(JSON.stringify(corrected)).characterPresence[0].sameInstance, true)
const omittedPlanMain = parserOf(main, 'parseStoryboardJson', { singleShotPlan: {
  current: { ...reverseShot, characters: [A] }, prev: previous, blockingPlan: card, beatFacts: [], shotNumber: fixture.shotNumber,
} })
const correctedOmission = await omittedPlanMain.parse(JSON.stringify(corrected))
assert.equal(omittedPlanMain.errors().length, 0, '明确可见的已登记角色须先补挂载，再校验在场形态')
assert(correctedOmission.scenes[0].shots[0].characters.includes(B))
const correctedRegenOmission = regenParser.parse(JSON.stringify(corrected))
assert(correctedRegenOmission?.characters.includes(B))
assert.equal(correctedRegenOmission.characterPresence[0].mode, 'partial')
const unregistered = { ...corrected, characterPresence: [{ name: A, mode: 'full' }, { name: `${B}-unregistered`, mode: 'full' }] }
assert.equal(regenParser.parse(JSON.stringify(unregistered)), null, '名单核对不能放行未登记角色')
assert(regenParser.semanticIssues().some((issue) => issue.message?.includes('不在合法角色名单内')))

// 执行主生成的真实语义重试分支；模型输出替换，观察采用结果、抛错和告警末端。
const retryBranch = find(main, (node) => node.type === 'IfStatement'
  && doubao.source.slice(node.test.start, node.test.end) === '(r.semanticSkips || []).length')
async function runSemanticRetry(second, beatFacts = []) {
  const alerts = [], calls = []
  const singleCtx = { current: twoCharacterCurrent, beatFacts }
  const run = vm.runInNewContext(`async (first, singleCtx) => {
    let r = first, shot = r.storyboard.scenes[0].shots[0];
    ${doubao.source.slice(retryBranch.start, retryBranch.end)}
    return { r, shot };
  }`, { ...baseScope, ...generation, PHASE: { ENRICH: 'enrich' }, report() {}, done: 0,
    plannedShots: [twoCharacterCurrent], shotNumber: fixture.shotNumber, options: { episodeId },
    buildAndRun: async (note, ctx) => { calls.push({ note, ctx }); return second },
    recordAlert: (alert) => alerts.push(alert),
  })
  let result, error
  try { result = await run(missingModeResult, singleCtx) } catch (err) { error = err }
  assert.equal(calls.length, 1, '语义纠偏只调用一次')
  assert.strictEqual(calls[0].ctx, singleCtx)
  assertPresenceExamples(calls[0].note)
  assert.equal(calls[0].note.includes('按本镜已绑定事实保留 relations 和 factBindings'), beatFacts.length > 0,
    '主生成必须按实际绑定事实转发纠偏口径')
  return { result, error, alerts }
}
const adopted = await runSemanticRetry(correctedResult)
assert(!adopted.error)
assert.strictEqual(adopted.result.r, correctedResult)
assert.equal(adopted.result.shot.characterPresence[0].mode, 'partial')
assert.equal(adopted.alerts.length, 0)
assert(!(await runSemanticRetry(correctedResult, boundFacts)).error)
const invalidRetry = await parsedPresenceResult({ ...corrected, characterPresence: [{ name: A, mode: 'unknown' }, { name: B, mode: 'full' }] })
for (const [second, expected] of [
  [invalidRetry, '"unknown" 非法'],
  [{ parseError: new Error('RETRY_PARSE_PROBE') }, '纠偏稿解析失败：RETRY_PARSE_PROBE'],
  [{ storyboard: { scenes: [] } }, '纠偏稿未返回有效镜头'],
  [{ ...correctedResult, storyboard: { scenes: [{ shots: [{ ...correctedResult.storyboard.scenes[0].shots[0], finalStateJson: '' }] }] } },
    '纠偏稿丢失了已合格的 finalState'],
]) {
  const failed = await runSemanticRetry(second)
  assert(failed.error?.message.includes(expected), '必须报告第二轮实际拒绝原因')
  assert.equal(failed.alerts.length, 1)
  const detail = JSON.parse(failed.alerts[0].detail)
  assert(detail.initial.length && detail.retryFailure.includes(expected))
  assert.equal(JSON.stringify(detail.retry), JSON.stringify(second.semanticSkips || []))
  assert(failed.alerts[0].message.includes('本次提取已中止'))
}
const fileParser = parserOf(file, 'parseStoryboardJson', { fileContent: fixture.scriptSpan, text: '' })
const fileResult = await fileParser.parse(JSON.stringify({ scenes: [{ shots: [{ ...fixture,
  characterPresence: carriedPresence, finalStateJson: '', worldStateIn: creative.worldStateIn }] }] }))
assert.equal(fileResult.storyboard.scenes[0].shots[0].worldStateIn, creative.worldStateIn)
assert.equal(fileResult.storyboard.scenes[0].shots[0].characterPresence[1].mode, 'offscreen')
await assert.rejects(() => fileParser.parse(JSON.stringify({ scenes: [{ shots: [{ ...fixture, characters: [A, B], characterPresence: carriedPresence, finalState: [creative.finalState[0], { name: B, side: 'frame-right', posture: 'standing' }] }] }] })), /整镜画外却有画内/, '文件明确声明的画内末态与整镜画外冲突仍须拒绝，不能静默吞掉')
const fileWithoutPresence = { ...fixture, finalStateJson: '' }; delete fileWithoutPresence.characterPresence
const legacyFile = await fileParser.parse(JSON.stringify({ scenes: [{ shots: [fileWithoutPresence] }] }))
assert.equal(semantics.parseSemanticArray(legacyFile.storyboard.scenes[0].shots[0].characterPresence).entries.length, 0,
  '文件原稿缺在场资料时仍可导入待核对，不得自动造出 full')
const blankShot = { ...fixture, characters: [], characterPresence: [], finalState: [], worldStateIn: '', finalFrame: '' }
assert.equal(finalState.renderStoryboardFinalStates({ scenes: [{ segments: [{ shots: [blankShot] }] }] },
  { nameEnOf, isKnownCharacter: (name) => known.has(name) }).skipped, 0)

// 时长第一批：沿真实 GET/store 镜行形状，在原解析器和规整器验证切点与生成段分离。
// 新契约真实解析末端：目录只绑定实际UI来源；同结构派生中英，不额外调用模型。
const location = stateContract.bindLocationRefs([{ sourceSceneId: assets.scenes[0].id, localKey: 'verification-support',
  labelZh: '验证支撑位置', labelEn: 'the registered supporting surface', evidence: String(assets.scenes[0].summary || assets.scenes[0].description).slice(0, 16) }], assets)
assert.equal(location.errors.length, 0)
assert(location.refs[0].sourceFingerprint)
const staleLocation = stateContract.bindLocationRefs([{ ...location.refs[0], sourceFingerprint: 'old-source' }], assets)
assert(staleLocation.issues.some((issue) => issue.code === 'LOCATION_SOURCE_STALE'))
assert.equal(staleLocation.refs[0].sourceFingerprint, 'old-source', '旧来源指纹不得偷偷盖成新鲜')
const structured = { ...creative,
  initialState: [{ name: A, side: 'frame-right', posture: 'lying', lyingPose: 'supine',
    supportRef: { sourceSceneId: location.refs[0].sourceSceneId, localKey: location.refs[0].localKey }, visibleParts: ['head', 'hands'] }],
  finalState: [{ name: A, side: 'frame-right', posture: 'lying', lyingPose: 'supine',
    supportRef: { sourceSceneId: location.refs[0].sourceSceneId, localKey: location.refs[0].localKey }, visibleParts: ['head', 'hands'] }],
}
const structuredMain = parserOf(main, 'parseStoryboardJson', { singleShotPlan: { current: reverseShot, prev: null,
  locationRefs: location.refs, beatFacts: [], shotNumber: fixture.shotNumber } })
const structuredMainResult = await structuredMain.parse(JSON.stringify(structured))
assert.equal(structuredMain.errors().length, 0, structuredMain.errors().flatMap((issue) => issue.errors || []).join(';'))
const structuredMainShot = structuredMainResult.scenes[0].shots[0]
assert.equal(JSON.parse(structuredMainShot.initialStateJson)[0].supportRef.localKey, location.refs[0].localKey)
assert(structuredMainShot.worldStateInEn.includes('the registered supporting surface'))
assert.deepEqual(JSON.parse(JSON.stringify(structuredMainResult.scenes[0].locationRefs)), location.refs)
const structuredRegen = parserOf(regen, 'parseRegenShot', { current: reverseShot, prev: null, blockingPlan: '',
  scriptSpan: fixture.scriptSpan, sceneTitle: sceneShots[0].scene_title, beatFacts: [], ctx: { locationRefs: location.refs } })
const structuredRegenShot = structuredRegen.parse(JSON.stringify(structured))
assert(structuredRegenShot, structuredRegen.semanticIssues().map((issue) => issue.message).join(';'))
assert.equal(JSON.parse(structuredRegenShot.initialStateJson)[0].lyingPose, 'supine')
assert(structuredRegenShot.worldStateOutEn.includes('the registered supporting surface'))
const structuredFile = await fileParser.parse(JSON.stringify({ scenes: [{ locationRefs: location.refs, shots: [{ ...fixture, ...structured }] }] }))
assert.equal(JSON.parse(structuredFile.storyboard.scenes[0].shots[0].initialStateJson)[0].lyingPose, 'supine')
assert(structuredFile.storyboard.scenes[0].shots[0].worldStateInEn.includes('the registered supporting surface'))
const unregisteredHolding = 'unregistered_verification_prop'
assert(!assets.props.some((prop) => prop.name === unregisteredHolding))
const heldStructure = (prop) => ({ ...structured,
  initialState: structured.initialState.map((entry) => ({ ...entry, holding: prop })),
  finalState: structured.finalState.map((entry) => ({ ...entry, holding: prop })),
})
const heldMain = parserOf(main, 'parseStoryboardJson', { singleShotPlan: { current: reverseShot, prev: null,
  locationRefs: location.refs, beatFacts: [], shotNumber: fixture.shotNumber } })
await heldMain.parse(JSON.stringify(heldStructure(unregisteredHolding)))
assert(heldMain.errors().some((issue) => issue.errors.some((message) => message.includes('持物道具'))), '主生成必须把未注册持物送入纠偏，不能只声明knownProps参数')
const heldRegen = parserOf(regen, 'parseRegenShot', { current: reverseShot, prev: null, blockingPlan: '',
  scriptSpan: fixture.scriptSpan, sceneTitle: sceneShots[0].scene_title, beatFacts: [], ctx: { locationRefs: location.refs } })
assert.equal(heldRegen.parse(JSON.stringify(heldStructure(unregisteredHolding))), null)
assert(heldRegen.semanticIssues().some((issue) => issue.code === 'STATE_HOLDING_INVALID'), '单镜重生成必须实际拒绝未注册持物')
await assert.rejects(() => fileParser.parse(JSON.stringify({ scenes: [{ locationRefs: location.refs,
  shots: [{ ...fixture, ...heldStructure(unregisteredHolding) }] }] })), /持物道具/, '文件导入必须实际拒绝未注册持物')
const heldAsset = assets.props.find((prop) => prop.name && prop.name_en)
const registeredHolding = heldAsset?.name
assert(registeredHolding, '三生产路径持物回归需要真实双语道具资产')
const validHeldMain = parserOf(main, 'parseStoryboardJson', { singleShotPlan: { current: reverseShot, prev: null,
  locationRefs: location.refs, beatFacts: [], shotNumber: fixture.shotNumber } })
const validHeldMainResult = await validHeldMain.parse(JSON.stringify(heldStructure(registeredHolding)))
assert.equal(validHeldMain.errors().length, 0)
const validHeldRegenShot = heldRegen.parse(JSON.stringify(heldStructure(registeredHolding)))
assert(validHeldRegenShot, '已登记持物不能被单镜重生成误拒绝')
const validHeldFileResult = await fileParser.parse(JSON.stringify({ scenes: [{ locationRefs: location.refs,
  shots: [{ ...fixture, ...heldStructure(registeredHolding) }] }] }))
assert(validHeldFileResult, '已登记持物不能被文件导入误拒绝')
for (const shot of [validHeldMainResult.scenes[0].shots[0], validHeldRegenShot, validHeldFileResult.storyboard.scenes[0].shots[0]]) {
  for (const field of ['worldStateInEn', 'worldStateOutEn', 'finalFrame']) assert(shot[field].includes(heldAsset.name_en), `${field}必须输出真实道具英文名`)
}
const stateScan = isolate('ai/storyboardContractValidator.js', ['appendStructuredStateIssues'])
const heldDocument = { scenes: [{ locationRefs: location.refs, shots: [{ ...fixture, ...heldStructure(unregisteredHolding) }] }] }
for (const registered of [assets.props, []]) {
  const errors = []
  stateScan.appendStructuredStateIssues(heldDocument, { characters: assets.characters, props: registered }, errors, [])
  assert(errors.some((issue) => issue.code === 'STATE_HOLDING_INVALID'), '主扫描拿到资产全集或已知空名单后必须拒绝未注册持物')
}
const unknownPropsErrors = []
stateScan.appendStructuredStateIssues(heldDocument, { characters: assets.characters }, unknownPropsErrors, [])
assert(!unknownPropsErrors.some((issue) => issue.code === 'STATE_HOLDING_INVALID'), '未知资产名单不能冒充已知空名单')
assert(routeHelpers.shotStateIssues(heldDocument.scenes[0].shots[0], location.refs, assets).errors.some((issue) => issue.code === 'STATE_HOLDING_INVALID'),
  'GET状态问题提示与写入使用同一持物校验')
const badChange = { ...structured, finalState: [{ ...structured.finalState[0], posture: 'seated', lyingPose: undefined }] }
assert.equal(structuredRegen.parse(JSON.stringify(badChange)), null)
assert(structuredRegen.semanticIssues().some((issue) => issue.code === 'STATE_CHANGE_UNEXPLAINED'))
const accounted = { ...badChange, actionIntent: { stateChanges: [{ name: A, fields: ['posture'] }] } }
assert(structuredRegen.parse(JSON.stringify(accounted)), '明确主要动作负责姿态变化时，初末结构可不同')
const missingInitial = { ...structured }; delete missingInitial.initialState
const missingOpeningMain = parserOf(main, 'parseStoryboardJson', { singleShotPlan: { current: reverseShot,
  locationRefs: location.refs, beatFacts: [], shotNumber: fixture.shotNumber } })
await missingOpeningMain.parse(JSON.stringify(missingInitial))
assert(missingOpeningMain.errors().some((entry) => entry.errors.some((error) => error.includes('initialState'))), '新生成缺初态必须进入纠偏')
assert.equal(structuredRegen.parse(JSON.stringify(missingInitial)), null)
const oldOpeningRegen = parserOf(regen, 'parseRegenShot', { current: { ...reverseShot, initialStateJson: JSON.stringify(structured.initialState) }, prev: null, blockingPlan: '',
  scriptSpan: fixture.scriptSpan, sceneTitle: sceneShots[0].scene_title, beatFacts: [], ctx: { locationRefs: location.refs } })
assert.equal(oldOpeningRegen.parse(JSON.stringify(missingInitial)), null, '已有初态不能冒充本次重生成产出的初态')
assert(oldOpeningRegen.semanticIssues().some((issue) => issue.code === 'INITIAL_STATE_REQUIRED'))
assert.equal(structuredState.parseStateArray(legacyFile.storyboard.scenes[0].shots[0].initialStateJson).status, 'missing', '旧文件缺初态不补造')

const shortInput = { ...fixture, duration: 2, startTime: 0, endTime: 2, actionNote: `At 0s @${A}观察。`, dialogue: [] }
const shortMain = parserOf(main, 'parseStoryboardJson', { singleShotPlan: { current: shortInput, prev: null,
  blockingPlan: card, beatFacts: [], shotNumber: shortInput.shotNumber, isSegmentLast: false } })
assert.equal((await shortMain.parse(JSON.stringify(creative))).scenes[0].shots[0].duration, 2, '主生成临时单镜不能按段下限补成4秒')
const shortRegen = parserOf(regen, 'parseRegenShot', { current: shortInput, prev: null, blockingPlan: card,
  scriptSpan: fixture.scriptSpan, sceneTitle: sceneShots[0].scene_title, beatFacts: [], ctx: { isSegmentLast: false } })
assert.equal(shortRegen.parse(JSON.stringify(creative)).duration, 2, '单镜重生成采用镜级边界')
const pair = [shortInput, { ...shortInput, shotNumber: `${shortInput.shotNumber}-next`, startTime: 2, endTime: 4 }]
const pairDocument = { scenes: [{ title: sceneShots[0].scene_title, segments: [{ shots: pair }], shots: pair }] }
assert.equal(normalize.normalizeStoryboard(pairDocument).scenes[0].segments[0].duration, 4)
assert.equal(normalize.normalizeStoryboard(pairDocument).scenes[0].shots.map((s) => s.duration).join(','), '2,2')
const shortFile = await fileParser.parse(JSON.stringify(pairDocument))
assert.equal(shortFile.storyboard.scenes[0].shots.map((s) => s.duration).join(','), '2,2', '文件多镜段保留合法短镜')
const alone = normalize.normalizeStoryboard({ scenes: [{ segments: [{ shots: [shortInput] }] }] })
assert.equal(alone.scenes[0].shots[0].duration, 2)
assert(alone.durationIssues.some((issue) => issue.code === 'SEGMENT_DURATION_INVALID'), '真实短段报冲突，不默改末镜')

const speech = (dialogue, duration = 8) => normalize.normalizeStoryboard({ scenes: [{ shots: [{ ...shortInput, duration, dialogue }] }] }, { normalizationScope: 'shot' })
const slowText = '一二三四五六七八九十一二三四'
const slowShot = speech([{ character: A, text: slowText, tone: '一字一顿', startTime: 0 }]).scenes[0].shots[0]
assert.equal(slowShot.dialogue[0].endTime, 4)
const englishText = 'one two three four five six seven eight nine ten eleven twelve thirteen'
assert.equal(dialogueTiming.measureDialogueLine({ text: englishText }).words, 13)
assert.equal(speech([{ character: A, text: englishText, startTime: 0 }]).scenes[0].shots[0].dialogue[0].endTime, 5.909)
const shortLines = [{ text: '好' }, { text: '嗯' }, { text: '走' }].map((line) => ({ character: A, ...line }))
assert.equal(dialogueTiming.dialogueContentSeconds({ dialogue: JSON.stringify(shortLines) }), 3.4)
assert.equal(speech(JSON.stringify(shortLines)).scenes[0].shots[0].dialogue[2].endTime, 3.4)
const delayed = speech([{ character: A, text: slowText, tone: '一字一顿', startTime: 2 }], 4)
assert.equal(delayed.scenes[0].shots[0].dialogue[0].startTime, 2, '保留明确开口偏移')
assert(delayed.durationIssues.some((issue) => issue.minRequired === 6), '延迟开口计入最低内容时间')
const late = speech([{ character: A, text: '好', startTime: 5 }], 4)
assert.equal(late.scenes[0].shots[0].dialogue[0].startTime, 5, '不能强推到镜首掩盖明确越窗')
const outAction = normalize.normalizeStoryboard({ scenes: [{ shots: [{ ...shortInput, actionNote: `At 0s @${A}抬手。At 3s @${A}落手。` }] }] }, { normalizationScope: 'shot' })
assert(outAction.scenes[0].shots[0].actionNote.includes('At 3s'), '越窗拍点不能被去戳隐藏')
assert(outAction.durationIssues.some((issue) => issue.code === 'ACTION_BEAT_OUT_OF_RANGE'))
assert.equal(parseScriptDurationHint('总时长：2分钟').seconds, 120)
assert.equal(parseScriptDurationHint('总时长：1分30秒').seconds, 90)
assert.equal(parseScriptDurationHint('场次1：门口\n时长：10秒\n场次2：楼道\n时长：20秒'), null)
assert.equal(parseScriptDurationHint('预估时长：30秒').kind, 'estimate')
assert.equal(parseScriptDurationBudget('预估时长：30秒'), null)
assert.equal(parseScriptDurationHint('时长：2段'), null)
const target = normalize.normalizeStoryboard(pairDocument, { durationBudget: { kind: 'target', minSeconds: 30, maxSeconds: 30 } })
assert.equal(target.scenes[0].shots.map((s) => s.duration).join(','), '2,2', '不能等比例凑满预估或目标')
assert.equal(target.durationBudgetViolations[0].level, 'warn')
const cap = normalize.normalizeStoryboard(pairDocument, { durationBudget: { kind: 'maximum', minSeconds: 3, maxSeconds: 3 } })
assert.equal(cap.durationBudgetViolations[0].level, 'error')
assert.equal(parseScriptDurationHint('时长：2 segments'), null, '不能把英文单词的首字母误读成秒')
assert.equal(parseScriptDurationHint('总时长：2分钟\n总时长：60秒').kind, 'ambiguous')
const sceneBudget = storyboardDurationBudgetIssues(pairDocument, { script: '场次1：门口\n本场时长上限：3秒' })
assert.equal(sceneBudget[0].scope, 'scene')
assert.equal(sceneBudget[0].total, 4)
assert.equal(sceneBudget[0].level, 'error')
const timingValidation = isolate('ai/storyboardContractValidator.js', ['validateStoryboardImport'],
  isolate('ai/videoSemantics.js', ['filterOffscreenStateEntries', 'stateSubjects']))
const timingErrors = (shot) => timingValidation.validateStoryboardImport({ scenes: [{ shots: [shot] }] }).errors.map((issue) => issue.code)
const rowDirectory = { ...fixture, ...structuredMainShot, location_refs_json: JSON.stringify(location.refs), storyboard_scene_id: 'state-scene-a' }
const fallbackDirectoryResult = timingValidation.validateStoryboardImport({ scenes: [{ shots: [rowDirectory] }] })
assert(!fallbackDirectoryResult.errors.some((issue) => issue.code === 'STATE_SUPPORT_UNRESOLVED'), '多场拍平wrapper必须读取每镜自带位置目录')
const nextSceneState = { ...rowDirectory, storyboard_scene_id: 'state-scene-b', initialStateJson: JSON.stringify([{ ...structured.initialState[0], posture: 'seated', lyingPose: undefined }]),
  finalStateJson: JSON.stringify([{ ...structured.finalState[0], posture: 'seated', lyingPose: undefined }]) }
const separateScenes = timingValidation.validateStoryboardImport({ scenes: [{ shots: [rowDirectory, nextSceneState] }] })
assert(!separateScenes.errors.some((issue) => issue.code === 'STATE_CONTINUITY_CONFLICT'), '同一wrapper内不同storyboard_scene_id不能跨场硬继承')
const visibleLying = { ...rowDirectory, characters: [A], characterPresence: [{ name: A, mode: 'full' }],
  initialState: [{ ...structured.initialState[0], holding: null }], finalState: [{ ...structured.finalState[0], holding: null }],
  actionIntent: { subject: A, action: '保持卧姿', target: '', causeSpan: '', stateChanges: [] }, timingPlan: null,
  duration: 2, startTime: 0, endTime: 2, shotNumber: 'ledger-a', transitionIn: '切' }
const explicitOffscreen = { ...visibleLying, characters: [], characterPresence: [{ name: A, mode: 'offscreen' }],
  initialState: [{ name: A, side: 'offscreen' }], finalState: [{ name: A, side: 'offscreen' }],
  actionIntent: null, actionNote: '本镜只拍已登记场景。', duration: 2, startTime: 2, endTime: 4, shotNumber: 'ledger-b' }
const visibleSeated = { ...visibleLying, initialState: [{ name: A, side: 'frame-left', posture: 'seated', holding: null }],
  finalState: [{ name: A, side: 'frame-left', posture: 'seated', holding: null }],
  actionIntent: { subject: A, action: '保持坐姿', target: '', causeSpan: '', stateChanges: [] },
  duration: 2, startTime: 4, endTime: 6, shotNumber: 'ledger-c' }
const ledgerDocument = { scenes: [{ locationRefs: location.refs, shots: [visibleLying, explicitOffscreen, visibleSeated] }] }
const ledgerBefore = JSON.stringify(ledgerDocument)
const ledgerContext = { characters: assets.characters, scenes: assets.scenes, props: assets.props }
const ledgerFailure = timingValidation.validateStoryboardImport(ledgerDocument, ledgerContext)
assert(ledgerFailure.errors.some((issue) => issue.code === 'STATE_CONTINUITY_CONFLICT' && issue.shotNumber === 'ledger-c'), '中间画外镜不能抹去之前已知卧姿而放过后镜凭空坐起')
assert.equal(JSON.stringify(ledgerDocument), ledgerBefore, '派生台账不回写任何角色姿态或挂载名单')
const ledgerCurrent = { ...reverseShot, storyboard_scene_id: 'state-scene-a' }
const ledgerMain = parserOf(main, 'parseStoryboardJson', { singleShotPlan: { current: ledgerCurrent, prev: explicitOffscreen,
  previousShots: [visibleLying, explicitOffscreen], continuousWorld: true, locationRefs: location.refs, beatFacts: [], shotNumber: fixture.shotNumber } })
await ledgerMain.parse(JSON.stringify(creative))
assert(ledgerMain.errors().some((entry) => entry.errors.some((message) => message.includes('不连续'))), '主生成必须在既有纠偏前发现跨画外镜的姿态跳变')
const ledgerRegen = parserOf(regen, 'parseRegenShot', { current: ledgerCurrent, prev: explicitOffscreen, blockingPlan: '',
  scriptSpan: fixture.scriptSpan, sceneTitle: sceneShots[0].scene_title, beatFacts: [], ctx: { previousShots: [visibleLying, explicitOffscreen], continuousWorld: true, locationRefs: location.refs } })
assert.equal(ledgerRegen.parse(JSON.stringify(creative)), null, '单镜重生成必须消费前史派生台账')
assert(ledgerRegen.semanticIssues().some((issue) => issue.code === 'STATE_CONTINUITY_CONFLICT'))

const ellipsisDocument = { scenes: [{ locationRefs: location.refs, shots: [visibleLying, explicitOffscreen,
  { ...visibleSeated, transitionIn: '时间省略转场' }] }] }
assert(!timingValidation.validateStoryboardImport(ellipsisDocument, ledgerContext).errors.some((issue) => issue.code === 'STATE_CONTINUITY_CONFLICT'), '明确时间省略重置物理台账')
const offscreenAction = { ...explicitOffscreen, actionNote: '角色在画外完成已声明动作，新姿态未被拍到。',
  actionIntent: { subject: A, action: '画外坐起', target: '', causeSpan: '', stateChanges: [{ name: A, fields: ['posture'] }] } }
const changedOffscreenDocument = { scenes: [{ locationRefs: location.refs, shots: [visibleLying, offscreenAction, visibleSeated] }] }
assert(!timingValidation.validateStoryboardImport(changedOffscreenDocument, ledgerContext).errors.some((issue) => issue.code === 'STATE_CONTINUITY_CONFLICT'), '已声明画外动作改变但末态未知时，不能拿旧卧姿硬拦后镜')
const whollyUnknown = { ...explicitOffscreen, finalState: undefined, finalStateJson: '' }
assert(!timingValidation.validateStoryboardImport({ scenes: [{ locationRefs: location.refs, shots: [visibleLying, whollyUnknown, visibleSeated] }] }, ledgerContext).errors.some((issue) => issue.code === 'STATE_CONTINUITY_CONFLICT'), '完全缺末态的旧镜保持未知，不把缺失当保持原姿态')


assert(timingErrors(delayed.scenes[0].shots[0]).includes('DIALOGUE_TOO_LONG_FOR_SHOT'), '实际轻量出片门也必须拒绝延迟开口后说不完')
assert(timingErrors(outAction.scenes[0].shots[0]).includes('ACTION_BEAT_OUT_OF_RANGE'))
const persistedBudget = timingValidation.validateStoryboardImport(pairDocument, { script: '场次1：门口\n本场时长上限：3秒' })
assert(persistedBudget.errors.some((issue) => issue.code === 'DURATION_BUDGET_CONFLICT'), '保存后从剧本重算场预算，不依赖生成临时元数据')
assert(dialogueTiming.dialogueTimingIssues({ ...shortInput, dialogue: shortLines }).some((issue) => issue.code === 'DIALOGUE_TOO_LONG_FOR_SHOT'), '无时间的旧短句载荷也参与占用检查')
assert.equal(dialogueTiming.measureDialogueLine({ text: '好', pauseSeconds: 0.5 }).planSeconds, 1.5)
assert.equal(dialogueTiming.measureDialogueLine({ text: slowText, tone: '连珠' }).planSeconds, Math.round(slowText.length / config.storyboard.speechRateFailCharsPerSec * 1000) / 1000)
const longSlow = speech([{ character: A, text: slowText.repeat(5), tone: '一字一顿', startTime: 0 }], 15)
assert(longSlow.durationIssues.some((issue) => issue.minRequired > 15), '超过能力要报告实际需求，不能钳到15秒冒充通过')
const lockedNormalize = normalize.normalizeStoryboard({ scenes: [{ segments: [{ shots: [{ ...shortInput, locked: true }] }] }] }, { deriveDuration: true })
assert.equal(lockedNormalize.scenes[0].shots[0].duration, 2)
assert.equal(lockedNormalize.scenes[0].shots[0].locked, true)
assert(speech('{bad json}').durationIssues.some((issue) => issue.code === 'DIALOGUE_JSON_INVALID'), '坏台词JSON不能在规整时静默变为无台词')
assert(timingValidation.validateStoryboardImport({ scenes: [{ shots: [null] }] }).errors.some((issue) => issue.code === 'SHOT_INVALID'), '坏镜对象应报结构问题，不能让新的时间预检崩溃')
assert(timingValidation.validateStoryboardImport({ scenes: [null] }, { script: '总时长：2分钟' }).errors.some((issue) => issue.code === 'SCENE_SHOTS_INVALID'))
const absoluteBad = dialogueTiming.scheduleDialogue([{ text: '好', startTime: 1 }], { shotStart: 5, duration: 2, timeBase: 'absolute' })
assert.equal(absoluteBad[0].startTime, 1, '明确绝对秒错误不可夹到镜首隐藏')

// 执行实际段不变量 SQL，写入仅在内存 SQLite；时长/锁定列来自真实镜行形状。
const memory = new Database(':memory:')
memory.exec('CREATE TABLE storyboard_scenes(id INTEGER,episode_id INTEGER,scene_number INTEGER); CREATE TABLE segments(id INTEGER,duration REAL); CREATE TABLE shots(id INTEGER,shot_number TEXT,duration REAL,start_time REAL,end_time REAL,dialogue TEXT,segment_id INTEGER,storyboard_scene_id INTEGER,locked INTEGER)')
memory.prepare('INSERT INTO storyboard_scenes VALUES(?,?,?)').run(sceneShots[0].storyboard_scene_id, episodeId, 1)
const testSegment = Number(sceneShots[0].segment_id) || Number(sceneShots[0].id)
memory.prepare('INSERT INTO segments VALUES(?,?)').run(testSegment, 2)
memory.prepare('INSERT INTO shots VALUES(?,?,?,?,?,?,?,?,?)').run(Number(sceneShots[0].id), shortInput.shotNumber, 2, 0, 2, '[]', testSegment, sceneShots[0].storyboard_scene_id, 1)
const invariants = isolate('storyboard/segmentInvariant.js', ['enforceEpisodeSegmentInvariants'], {
  query: (sql, args) => memory.prepare(sql).all(...(args || [])),
  execute: (sql, args) => memory.prepare(sql).run(...(args || [])), serializeDialogue: JSON.stringify,
})
const invalidSegment = invariants.enforceEpisodeSegmentInvariants(episodeId)
assert.equal(memory.prepare('SELECT duration FROM shots').get().duration, 2, '保存补段不能延长锁定镜')
assert.equal(invalidSegment.violations[0].sum, 2)
assert.equal(memory.prepare('SELECT duration FROM segments').get().duration, 2)
memory.close()
console.log(JSON.stringify({ realUiShotRows: uiShots.length, inheritanceBoundary: 'PASS', creativeContract: 'PASS',
  threeProductionPaths: 'PASS', actualParsing: 'PASS', currentOriginalStateRows: 'PASS', holdingAssetThreePathsAndScan: 'PASS', reverseShotKeepsCompletedPosture: 'PASS',
  finalStateOffscreen: 'PASS', regenerateAddedPresence: 'PASS', semanticRetryContract: 'PASS', presenceModeRegression: 'PASS',
  actualSemanticRetry: 'PASS', retryFailureDiagnostics: 'PASS', offscreenPhysicalLedger: 'PASS', ellipsisAndUnknownLedger: 'PASS', openingStateAndLocationThreePaths: 'PASS',
  staleLocationPreserved: 'PASS', explicitStateChanges: 'PASS', legacyOpeningNotInvented: 'PASS', shotVsSegmentTiming: 'PASS',
  speechTiming: 'PASS', budgets: 'PASS', lockedTimingSql: 'PASS', paidCalls: 0, productionDatabaseWrites: 0 }))
