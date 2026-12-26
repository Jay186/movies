// 零收费状态承接回归：结构契约、真实库行形状与生产渲染；不导入DB或调用网络。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { parse } from '../../node_modules/@babel/parser/lib/index.js'
import { validateShotStates, physicalStateOf, stateLocationRefs, occlusionState, locationRefKey } from '../../shared/storyboardState.js'
import { physicalStatePrevious } from '../ai/storyboardStateContinuity.js'
import { applyShotStates, stateViewsForShot } from '../ai/shotState.js'
import { renderFinalStateViews } from '../ai/renderFinalState.js'

const clone = (value) => JSON.parse(JSON.stringify(value))
const cover = { kind: 'prop', name: 'Cover' }, foreground = { kind: 'prop', name: 'Foreground' }
const names = { knownCharacters: new Set(['Actor']), knownProps: new Set(['Cover', 'Foreground', 'Object']) }
const base = { name: 'Actor', side: 'frame-left', posture: 'lying', lyingPose: 'supine', holding: 'Object',
  visibleParts: ['ears'], occludedBy: { physicalCover: cover, viewOccluder: foreground } }
const previous = { storyboard_scene_id: 1, scene_assets: '["Room"]', characters: '["Actor"]', initial_state_json: JSON.stringify([base]), final_state_json: JSON.stringify([base]) }
const current = { storyboard_scene_id: 1, scene_assets: '["Room"]', characters: '["Actor"]', action_note: 'The actor maintains the pose.',
  initial_state_json: JSON.stringify([{ name: 'Actor', side: 'frame-right', posture: 'lying', facing: 'camera', visibleParts: ['head'] }]),
  final_state_json: JSON.stringify([{ name: 'Actor', side: 'frame-center', posture: 'lying', facing: 'left' }]) }
const options = { ...names, previousShot: previous, continuousWorld: true }
const valid = (shot, opts = options) => { const result = validateShotStates(shot, opts); assert.deepEqual(result.errors, []); return result }
const resolved = valid(current)
assert.equal(resolved.initial.entries[0].lyingPose, 'supine')
assert.equal(resolved.initial.entries[0].holding, 'Object')
assert.deepEqual(resolved.initial.entries[0].occludedBy, { physicalCover: cover })
assert.deepEqual(resolved.initial.entries[0].visibleParts, ['head'])
assert.equal(resolved.initial.entries[0].side, 'frame-right')
assert.equal(resolved.initial.entries[0].facing, 'camera')
assert.equal(Object.hasOwn(resolved.final.entries[0], 'visibleParts'), false)
assert.equal(Object.hasOwn(resolved.final.entries[0].occludedBy, 'viewOccluder'), false)

const release = { ...current, initialState: [{ ...base }], finalState: [{ ...base, occludedBy: { physicalCover: null, viewOccluder: foreground } }],
  actionNote: 'The actor removes the covering.', actionIntent: { subject: 'Actor', action: 'removes covering', stateChanges: [{ name: 'Actor', fields: ['occludedBy'] }] } }
valid(release)
const unsupportedRelease = { ...release, actionIntent: {} }
assert.ok(validateShotStates(unsupportedRelease, options).errors.some((error) => error.code === 'STATE_CHANGE_UNEXPLAINED'))
const earlyRelease = { ...release, initialState: [{ ...base, occludedBy: { physicalCover: null } }] }
assert.ok(validateShotStates(earlyRelease, options).errors.some((error) => error.code === 'STATE_CONTINUITY_CONFLICT'))
const missingNewValue = { ...release, finalState: [{ ...base, occludedBy: { viewOccluder: foreground } }] }
assert.ok(validateShotStates(missingNewValue, options).errors.some((error) => error.code === 'STATE_CHANGE_VALUE_MISSING'))
const legacyAfterKnown = { ...current,
  initialState: [{ name: 'Actor', side: 'frame-left', posture: 'lying', occludedBy: foreground }],
  finalState: [{ name: 'Actor', side: 'frame-left', posture: 'lying', occludedBy: foreground }] }
assert.deepEqual(valid(legacyAfterKnown).final.entries[0].occludedBy.physicalCover, cover, '未分类旧遮挡不能清掉已有实体覆盖')
const legacyRelease = { ...release, finalState: [{ ...base, occludedBy: foreground }] }
assert.ok(validateShotStates(legacyRelease, options).errors.some((error) => error.code === 'STATE_CHANGE_VALUE_MISSING'), '已知覆盖的解除仍须明确新值')
const missingHeldValue = { ...current, actionIntent: { stateChanges: [{ name: 'Actor', fields: ['holding'] }] } }
assert.ok(validateShotStates(missingHeldValue, options).errors.some((error) => error.code === 'STATE_CHANGE_VALUE_MISSING'))

const newView = { ...current, initialState: [{ ...base, side: 'frame-right', visibleParts: ['head'], occludedBy: { physicalCover: cover, viewOccluder: null } }],
  finalState: [{ ...base, side: 'frame-right', visibleParts: ['head'], occludedBy: { physicalCover: cover } }] }
valid(newView)
const offscreen = { ...current, initialState: [{ name: 'Actor', side: 'offscreen' }], finalState: [{ name: 'Actor', side: 'offscreen' }] }
const offscreenResolved = valid(offscreen)
assert.deepEqual(offscreenResolved.final.entries[0].occludedBy, { physicalCover: cover })
const later = physicalStatePrevious([previous, offscreen], current)
assert.equal(later.finalState[0].holding, 'Object')
assert.deepEqual(later.finalState[0].occludedBy, { physicalCover: cover })
assert.equal(Object.hasOwn(later.finalState[0], 'side'), false)
assert.equal(Object.hasOwn(later.finalState[0], 'visibleParts'), false)
assert.deepEqual(physicalStatePrevious([previous], { ...current, storyboard_scene_id: 2 }).finalState, [])
assert.deepEqual(physicalStatePrevious([previous], { ...current, transition_in: '时间省略' }).finalState, [])
assert.deepEqual(physicalStatePrevious([previous], { ...current, scene_assets: '["Elsewhere"]' }).finalState, [])

const unknown = valid({ ...current, initialState: [{ name: 'Actor', side: 'frame-left', posture: 'lying' }], finalState: [{ name: 'Actor', side: 'frame-left', posture: 'lying' }] }, names)
assert.equal(Object.hasOwn(unknown.initial.entries[0], 'lyingPose'), false)
assert.equal(Object.hasOwn(unknown.initial.entries[0], 'occludedBy'), false)
const legacy = { ...previous, finalState: [{ ...base, occludedBy: cover }] }
const legacyResult = validateShotStates(current, { ...options, previousShot: legacy })
assert.ok(legacyResult.warnings.some((warning) => warning.code === 'STATE_OCCLUSION_SCOPE_UNKNOWN'))
assert.equal(Object.hasOwn(legacyResult.initial.entries[0], 'occludedBy'), false)
assert.deepEqual(physicalStateOf({ ...base, occludedBy: cover }), { name: 'Actor', posture: 'lying', lyingPose: 'supine', holding: 'Object' })

const rendered = renderFinalStateViews([base])
assert.match(rendered.en, /physical covering by Cover/)
assert.match(rendered.en, /occluded in this view by Foreground/)
assert.match(rendered.zh, /实体覆盖/)
const applied = applyShotStates(current, options)
const readbackShape = { ...current, initial_state_json: applied.initial_state_json, final_state_json: applied.final_state_json,
  world_state_in: applied.world_state_in, world_state_out: applied.world_state_out, final_frame: applied.final_frame }
const compiled = stateViewsForShot(readbackShape, names)
assert.match(compiled.world_state_out_en, /physical covering by Cover/)
assert.doesNotMatch(compiled.world_state_out_en, /Foreground/)
assert.equal(JSON.parse(compiled.final_state_json)[0].lyingPose, 'supine')
assert.equal(stateLocationRefs({ initialState: [{ ...base, occludedBy: { physicalCover: { kind: 'location', sourceSceneId: 1, localKey: 'location' } } }] }).length, 1)

const ranged = { ...base, visibleParts: ['ears'], occludedBy: { physicalCover: { ...cover, coveredParts: ['head', 'torso'] }, viewOccluder: foreground } }
const rangedPrevious = { ...previous, finalState: [ranged] }
const rangedCurrent = { ...current, initialState: [{ ...base, side: 'frame-right', visibleParts: ['ears'], occludedBy: { physicalCover: cover } }],
  finalState: [{ ...base, visibleParts: ['ears'], occludedBy: { physicalCover: cover } }] }
const rangedResult = valid(rangedCurrent, { ...options, previousShot: rangedPrevious })
assert.deepEqual(rangedResult.final.entries[0].occludedBy.physicalCover.coveredParts, ['head', 'torso'])
const exposed = { ...rangedCurrent, initialState: [{ ...rangedCurrent.initialState[0], visibleParts: ['head'] }] }
assert.ok(validateShotStates(exposed, { ...options, previousShot: rangedPrevious }).errors.some((error) => error.code === 'STATE_COVERED_PART_VISIBLE'))
const partialUncover = { ...rangedCurrent, initialState: [ranged], finalState: [{ ...ranged, visibleParts: ['head', 'ears'], occludedBy: { physicalCover: { ...cover, coveredParts: ['torso'] } } }],
  actionNote: 'The covering is moved away from the head.', actionIntent: { action: 'uncovers head', stateChanges: [{ name: 'Actor', fields: ['occludedBy', 'visibleParts'] }] } }
valid(partialUncover, { ...options, previousShot: rangedPrevious })
const unsupportedRangeChange = { ...partialUncover, actionIntent: { stateChanges: [{ name: 'Actor', fields: ['visibleParts'] }] } }
assert.ok(validateShotStates(unsupportedRangeChange, { ...options, previousShot: rangedPrevious }).errors.some((error) => error.code === 'STATE_CHANGE_UNEXPLAINED'))
assert.match(renderFinalStateViews([ranged]).en, /Cover physically covering its head and torso/)
assert.ok(valid({ ...current, initialState: [base], finalState: [base] }).warnings.some((warning) => warning.code === 'STATE_COVERAGE_RANGE_UNKNOWN'))

// 直接回放实际Vue编辑函数，防止UI把“解除”写成删除、或切画外时抹掉物理事实。
const vue = fs.readFileSync(new URL('../../src/components/ShotStateDialog.vue', import.meta.url), 'utf8').match(/<script setup>([\s\S]*?)<\/script>/)[1]
const uiNames = ['sideChanged', 'setCover', 'coverValue', 'classifyLegacy', 'setCoveredParts', 'supportChanged']
const uiCode = parse(vue, { sourceType: 'module' }).program.body.filter((node) => node.type === 'FunctionDeclaration' && uiNames.includes(node.id.name))
  .map((node) => vue.slice(node.start, node.end)).join('\n')
const ui = vm.runInNewContext(`${uiCode}\n({${uiNames.join(',')}})`, { occlusionState, locationRefKey, refs: { value: [] } })
const uiEntry = clone(ranged)
uiEntry.side = 'offscreen'; ui.sideChanged(uiEntry)
assert.deepEqual(clone(uiEntry.occludedBy), { physicalCover: ranged.occludedBy.physicalCover })
assert.equal(uiEntry.lyingPose, 'supine'); assert.equal(uiEntry.holding, 'Object')
assert.equal(Object.hasOwn(uiEntry, 'visibleParts'), false)
ui.setCover(uiEntry, 'physicalCover', 'prop:Cover')
assert.deepEqual(clone(uiEntry.occludedBy.physicalCover.coveredParts), ['head', 'torso'])
ui.setCoveredParts(uiEntry, 'head, torso, head')
assert.deepEqual(clone(uiEntry.occludedBy.physicalCover.coveredParts), ['head', 'torso'])
ui.setCover(uiEntry, 'viewOccluder', 'prop:Foreground')
ui.setCover(uiEntry, 'physicalCover', 'clear')
assert.equal(uiEntry.occludedBy.physicalCover, null)
assert.equal(ui.coverValue(uiEntry, 'physicalCover'), 'clear')
assert.equal(uiEntry.occludedBy.viewOccluder.name, 'Foreground')
ui.supportChanged(uiEntry, 'clear'); assert.equal(uiEntry.supportRef, null)
ui.supportChanged(uiEntry, ''); assert.equal(Object.hasOwn(uiEntry, 'supportRef'), false)
const oldUiEntry = { ...base, occludedBy: clone(cover) }
ui.classifyLegacy(oldUiEntry, 'physicalCover')
assert.deepEqual(clone(oldUiEntry.occludedBy), { physicalCover: cover })
assert.equal(Object.hasOwn(oldUiEntry.occludedBy.physicalCover, 'coveredParts'), false)

const generated = fileURLToPath(new URL('../generated/', import.meta.url))
const candidates = fs.existsSync(generated) ? fs.readdirSync(generated).filter((name) => name.startsWith('current-storyboard-audit-'))
  .map((name) => path.join(generated, name, 'source.json')).filter(fs.existsSync).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs) : []
let actualRows = 'SKIP: no captured UI rows available'
if (candidates.length) {
  const source = JSON.parse(fs.readFileSync(candidates[0], 'utf8'))
  const realOptions = { continuousWorld: true,
    knownCharacters: new Set(source.assets.characters.map((asset) => asset.name)), knownProps: new Set(source.assets.props.map((asset) => asset.name)),
    locationRefs: source.scenes.flatMap((scene) => JSON.parse(scene.location_refs_json || '[]')) }
  const legacyChangeIndex = source.shots.findIndex((shot) => JSON.parse(shot.final_state_json || '[]').some((entry) => entry.occludedBy?.kind)
    && (JSON.parse(shot.action_intent_json || 'null')?.stateChanges || []).some((change) => change.fields.includes('occludedBy')))
  assert(legacyChangeIndex > 0, '真实快照应包含从无覆盖到旧遮挡的镜头')
  const legacyChange = source.shots[legacyChangeIndex]
  const resultLegacy = valid(legacyChange, { ...realOptions, previousShot: physicalStatePrevious(source.shots.slice(0, legacyChangeIndex), legacyChange) })
  assert(resultLegacy.warnings.some((warning) => warning.code === 'STATE_OCCLUSION_SCOPE_UNKNOWN'))
  assert(resultLegacy.final.entries.every((entry) => !entry.occludedBy?.kind || !Object.hasOwn(entry.occludedBy, 'physicalCover')))
  const [before, after] = source.shots.slice(-2).map(clone)
  const known = JSON.parse(before.final_state_json)
  assert.ok(known.some((entry) => entry.occludedBy?.kind), 'real captured pair must contain the unclassified occlusion')
  before.final_state_json = JSON.stringify(known.map((entry) => ({ ...entry, occludedBy: { physicalCover: entry.occludedBy } })))
  const result = validateShotStates(after, { ...realOptions, previousShot: before })
  assert.deepEqual(result.errors, [])
  for (const entry of result.initial.entries) {
    const old = known.find((value) => value.name === entry.name)
    assert.equal(entry.lyingPose, old.lyingPose)
    assert.deepEqual(entry.occludedBy.physicalCover, old.occludedBy)
    assert.equal(Object.hasOwn(entry, 'visibleParts'), false, 'new camera cannot copy old crop')
  }
  actualRows = `${before.shot_number} -> ${after.shot_number}: PASS (explicitly classified replay, original snapshot untouched)`
}
console.log(JSON.stringify({ inheritance: 'PASS', cameraProjection: 'PASS', explicitRelease: 'PASS', missingChangeValue: 'PASS', coverageRange: 'PASS',
  legacyUnknown: 'PASS', offscreenReturn: 'PASS', sceneAndTimeReset: 'PASS', coexistence: 'PASS', renderReadback: 'PASS', actualUiFunctions: 'PASS', actualRows }))
