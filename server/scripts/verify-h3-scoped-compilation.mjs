// 真实UI审核快照 + 相反例；仅在generated内完整数据库副本运行，零模型调用。
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'

const serverRoot = path.resolve(import.meta.dirname, '..')
const generated = path.join(serverRoot, 'generated') + path.sep
const dbPath = path.resolve(process.env.DB_PATH || '')
const snapshotPath = path.resolve(process.argv[2] || '')
assert(process.env.DB_PATH && dbPath.startsWith(generated) && fs.existsSync(dbPath), 'DB_PATH必须指向generated内已有完整数据库副本')
assert(process.argv[2] && snapshotPath.startsWith(generated) && fs.existsSync(snapshotPath), '请传入generated内真实UI审核source.json')
const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'))
assert(snapshot.shots?.length && snapshot.segments?.length && snapshot.episode?.id, '审核快照没有真实分镜或段')
const matchStoredPrompts = process.argv.includes('--match-stored-prompts')

// 与 server/index.js 相同的工作流初始化；漏掉会让空注册表把音色能力静默降成0。
await import('../engines/index.js')
const { getEnginePack, DEFAULT_VIDEO_ENGINE } = await import('../ai/videoEngines.js')
const enginePack = getEnginePack(DEFAULT_VIDEO_ENGINE)
assert(enginePack, '实际默认出片引擎必须已注册，不能用空注册表验证')
assert(Number.isFinite(Number(enginePack.capabilities?.audioRefs)), '实际引擎必须声明音色参考能力')
const audioSlotCount = Math.max(0, Number(enginePack.capabilities.audioRefs))
const { withReadOnlyCompile } = await import('../ai/alerts.js')
const { compileSegmentCard, loadSegment } = await import('../ai/compileSegment.js')
const { buildShotVideoPromptV4, buildSegmentVideoPromptV4, loadStyleAndAssetRows, v4VideoPromptTemplateVersion } = await import('../ai/compileShot.js')
const { translateFromColumns, blockingSourceFp } = await import('../ai/shotEnglish.js')
const { timingSource, applyShotTimingPlan } = await import('../ai/shotTimingPlan.js')
const { locationSourceFingerprint } = await import('../ai/shotState.js')
const { PROMPT_COMPILER_VERSION } = await import('../ai/promptCompilerVersion.js')
const { parseDialogue } = await import('../ai/dialogue.js')
const assetCtx = loadStyleAndAssetRows(snapshot.episode.id)
const checks = []
const check = async (name, fn) => { await fn(); checks.push(name) }
const readOnly = (fn) => withReadOnlyCompile(fn)
const bodiesOf = (prompt) => {
  const dd = prompt.split('detailed_description:')[1]?.split('overall_soundscape:')[0]
  assert(dd, '实际稿缺画面正文')
  const matches = [...dd.matchAll(/\[Shot (\d+)\] (?:At \d{2}:\d{2}\.\d{3}, the camera cuts to |A )/g)]
  assert(matches.length, '实际稿缺镜头标签')
  return { prefix: dd.slice(0, matches[0].index), bodies: matches.map((m, i) => dd.slice(m.index, matches[i + 1]?.index ?? dd.length)) }
}
const escapeRegExp = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const goalObjectiveOf = (shot) => {
  const first = String(shot.goal_en || shot.goalEn || '').split('|')[0].trim()
  const match = first.match(/^[A-Za-z_ ]*\{([\s\S]*)\}/) || first.match(/^[A-Za-z_ ]*[：:]\s*([\s\S]*)$/)
  return (match ? match[1] : first).trim().replace(/[.\s]+$/, '')
}
const assertGoalObjectives = (shots, bodies, refs) => shots.flatMap((shot, index) => {
  const source = goalObjectiveOf(shot)
  if (!source) return []
  // 段稿把资产英文名规范为本段真实 Subject 编号，不能拿未映射的人名作逐字断言。
  let expected = source
  for (const [refIndex, ref] of refs.entries()) {
    const name = String(ref?.labelEn || '').trim()
    if (name) expected = expected.replace(new RegExp(escapeRegExp(name), 'gi'), `<Subject ${refIndex + 1}>`)
  }
  const body = String(bodies[index] || '')
  assert.equal([...body.matchAll(/\bobjective:\s*/g)].length, 1, `镜 ${shot.shot_number} 必须恰有一个本镜目标`)
  assert(new RegExp(`\\bobjective:\\s*${escapeRegExp(expected)}(?=;\\s*(?:obstacle|tactic|reaction|note):|[.!?](?:\\s|$))`).test(body),
    `镜 ${shot.shot_number} 实际镜自己的目标丢失或被代表镜覆盖`)
  return [{ shot: shot.shot_number, source, expected, matched: true }]
})
const real = []
for (const segment of snapshot.segments) {
  const loaded = loadSegment(segment.id)
  assert(loaded && loaded.segment.episode_id === snapshot.episode.id, '快照段必须属于副本中的同一剧集')
  const joinedById = new Map(loaded.shots.map((shot) => [shot.id, shot]))
  const shots = snapshot.shots.filter((shot) => shot.segment_id === segment.id).map((shot) => {
    const joined = joinedById.get(shot.id)
    assert(joined && joined.storyboard_scene_id === shot.storyboard_scene_id, '快照镜必须有同源联表元数据')
    // 只补生产SELECT的元数据；不拿当前DB的分镜内容替换待验快照。
    return { ...shot, episode_id: shot.episode_id ?? joined.episode_id, scene_number: shot.scene_number ?? joined.scene_number }
  })
  assert(shots.length, '真实段缺镜头')
  const result = await readOnly(() => compileSegmentCard({ segment: { ...segment, episode_id: snapshot.episode.id }, shots: structuredClone(shots), params: { readOnly: true, precompile: true }, engine: DEFAULT_VIDEO_ENGINE }))
  const speakingNames = [...new Set(shots.flatMap((shot) => parseDialogue(shot.dialogue)).filter((line) => String(line.text || line.line || line.content || '').trim())
    .map((line) => String(line.character || line.speaker || line.name || '').replace(/^@/, '').trim()).filter(Boolean))]
  const expectedAudio = speakingNames.filter((name) => assetCtx.charRowsAll.some((character) => character.name === name && character.audio_url)).slice(0, audioSlotCount)
  assert.deepEqual(result.audioRefs.map((ref) => ref.label), expectedAudio, '有音色能力的引擎必须保留真实说话人的音色及顺序')
  for (const [index, audio] of result.audioRefs.entries()) {
    const tag = `<Audio ${index + 1}>`
    assert(String(audio.audio || '').trim(), '实际音色样本必须非空')
    assert(result.effectivePrompt.includes(`${tag} is the voice-timbre reference for`), '实际音色必须有非空定义')
    assert(result.effectivePrompt.includes(`in the voice timbre referenced from ${tag}`), '实际对白必须绑定已定义音色')
  }
  if (!audioSlotCount) assert(!/<Audio \d+>/.test(result.effectivePrompt), '无音色能力的工作流不能虚构音色标签')
  const storedPromptMatches = result.effectivePrompt === segment.compiled_prompt
  if (matchStoredPrompts) assert(storedPromptMatches, `段 ${segment.segment_number} 必须与已保存实际稿逐字一致`)
  const parsed = bodiesOf(result.effectivePrompt)
  assert.equal(parsed.bodies.length, shots.length)
  assert(!/foreground only as the partial|backs fill the frame|every subject freezes|mouth fully closed|lips remain completely closed|mandatory state change/.test(result.effectivePrompt))
  assert(!/objective:|tactic:|Starting arrangement|At the opening frame of this first shot:/.test(parsed.prefix), '局部目标或站位泄漏到镜标签前')
  const goalMappings = assertGoalObjectives(shots, parsed.bodies, result.refs)
  for (let i = 0; i < shots.length; i++) {
    if (i > 0) assert(!parsed.bodies[i].includes('At the opening frame of this first shot:'), '后镜重放段初站位')
  }
  real.push({ segment, shots, result, parsed, goalMappings, storedPromptMatches })
}
checks.push(`真实UI原样${snapshot.shots.length}镜/${real.length}段实际编译，局部约束归属正确`)

const chars = assetCtx.charRowsAll.slice(0, 2)
assert(chars.length === 2 && chars.every((c) => c.name_en), '需要真实UI的至少两个有英文名角色')
const [a, b] = chars
const refs = real.flatMap((r) => r.result.refs).filter((r, i, all) => all.findIndex((other) => other.kind === r.kind && other.assetId === r.assetId) === i)
let forbiddenCalls = 0
const ctx = { ...assetCtx, refs, audioRefs: [], __noBudgetEstimate: true, translate: (shot) => translateFromColumns(shot),
  worldStateTranslator: async () => { forbiddenCalls++; throw new Error('验证禁止调用模型') } }
const characterNames = [a.name, b.name]
const full = characterNames.map((name) => ({ name, mode: 'full' }))
const base = { ...snapshot.shots[0], id: 'scoped-compile:first', characters: JSON.stringify(characterNames),
  character_ids_json: JSON.stringify(chars.map((c) => c.project_character_id ?? c.id)), character_presence_json: JSON.stringify(full),
  initial_state_json: '', final_state_json: '', initialState: undefined, finalState: undefined, initialStateJson: undefined, finalStateJson: undefined,
  action_intent_json: '', timing_plan_json: '', location_refs_json: '', dialogue: '[]', human_voice: '',
  shot_number: 'check-1', start_time: 0, end_time: 4, duration: 4, shot_type: '近景', camera_angle: '侧面', camera_movement: '固定',
  description: `@${a.name}在左，@${b.name}在右。`, description_en: `${a.name_en} is at frame left; ${b.name_en} is at frame right.`,
  action_note: `@${a.name}转头，@${b.name}回应。`, action_note_en: `${a.name_en} turns their head and ${b.name_en} responds.`,
  world_state_in: `@${a.name}：画面左·站姿；@${b.name}：画面右·站姿`,
  world_state_in_en: `${a.name_en} stands at frame left; ${b.name_en} stands at frame right.`,
  world_state_out: `@${a.name}：画面左·站姿；@${b.name}：画面右·站姿`,
  world_state_out_en: `${a.name_en} stands at frame left; ${b.name_en} stands at frame right.`,
  final_frame: `${a.name_en} stands at frame left; ${b.name_en} stands at frame right.`,
  goal: '', goal_en: 'objective{approach} | obstacle{distance} | tactic{take one step} | reaction{attention}' }
const second = { ...base, id: 'scoped-compile:second', shot_number: 'check-2', start_time: 4, end_time: 8,
  goal_en: 'objective{observe the result} | obstacle{none} | tactic{hold static} | reaction{calm}' }
const blocking = `${a.name}: ${a.name_en} starts beside a unique opening marker.;${b.name}: ${b.name_en} faces the unique opening marker.`
const segment = { duration: 8, blocking_plan: '验证初始站位', blocking_plan_en: blocking, blocking_en_source_fp: blockingSourceFp('验证初始站位') }

await check('当前镜有效入口优先，段初站位只给无入口的首镜兜底', async () => {
  const own = await readOnly(() => buildSegmentVideoPromptV4(segment, [base, second], ctx))
  assert(!own.includes('unique opening marker'))
  const noOpening = { ...base, world_state_in: '', world_state_in_en: '' }
  const fallback = bodiesOf(await readOnly(() => buildSegmentVideoPromptV4(segment, [noOpening, { ...second, world_state_in: '', world_state_in_en: '' }], ctx)))
  assert(fallback.bodies[0].includes('unique opening marker'))
  assert(!fallback.bodies[1].includes('unique opening marker'))
  assert(!fallback.prefix.includes('unique opening marker'))
})

await check('首镜目标不被末镜静止目标覆盖，所有目标都在对应镜标签内', async () => {
  const parsed = bodiesOf(await readOnly(() => buildSegmentVideoPromptV4(segment, [base, second], ctx)))
  assertGoalObjectives([base, second], parsed.bodies, refs)
  assert(parsed.bodies[0].includes('objective: approach'))
  assert(!parsed.bodies[0].includes('objective: observe the result'))
  assert(parsed.bodies[1].includes('objective: observe the result'))
  assert(!parsed.prefix.includes('objective:'))
  assert.throws(() => assertGoalObjectives([base, second], [parsed.bodies[1], parsed.bodies[1]], refs), /目标丢失或被代表镜覆盖/)
  assert.throws(() => assertGoalObjectives([base, second], [...parsed.bodies].reverse(), refs), /目标丢失或被代表镜覆盖/)
  assert.throws(() => assertGoalObjectives([base, second], [parsed.bodies[0].replace('objective: approach;', 'objective: approach the wrong target;'), parsed.bodies[1]], refs), /目标丢失或被代表镜覆盖/)
})

await check('背景partial与完整背向分别保持部位/朝向，不扩大画面', async () => {
  const partial = { ...base, description_en: `${a.name_en} is at frame left; the back of ${b.name_en}'s head is visible in the background.`,
    character_presence_json: JSON.stringify([full[0], { name: b.name, mode: 'partial', parts: ['back_of_head'], sameInstance: true }]),
    world_state_in: `@${a.name}：画面左·站姿；@${b.name}：画面右·站姿·背对镜头`,
    world_state_in_en: `${a.name_en} stands at frame left; ${b.name_en} stands in the background with their back to the camera.` }
  const prompt = await readOnly(() => buildShotVideoPromptV4(partial, ctx))
  assert(prompt.includes('in the background'))
  assert(prompt.includes(`parts of ${b.name_en} are visible: back of head`))
  assert(!prompt.includes('foreground only') && !prompt.includes('backs fill the frame') && !prompt.includes('shown fully from behind'))
  const complete = await readOnly(() => buildShotVideoPromptV4({ ...partial, character_presence_json: JSON.stringify(full), shot_type: '全景' }, ctx))
  assert(complete.includes('with their back to the camera'))
  assert(complete.includes('remain complete within the frame'))
})

await check('无对白、非台词人声、画外音都不重画嘴形，画内对白仍同步', async () => {
  const mouth = { ...base, description_en: `${a.name_en} retains the reference's small open mouth and visible tongue; ${b.name_en} yawns.`, human_voice: '哈欠声', soundscape_en: 'A brief nonverbal yawn is audible.' }
  const silent = await readOnly(() => buildShotVideoPromptV4(mouth, ctx))
  assert(silent.includes('small open mouth and visible tongue'))
  assert(silent.includes('without dialogue articulation'))
  assert(!/mouth fully closed|lips remain completely closed/.test(silent))
  const voiceover = await readOnly(() => buildShotVideoPromptV4({ ...mouth, dialogue: JSON.stringify([{ character: a.name, text: '核对', voiceover: true }]) }, ctx))
  assert(voiceover.includes('says in an off-screen voiceover'))
  assert(voiceover.includes('without articulating the voiceover words'))
  assert(!voiceover.includes('lips remain completely closed'))
  const spoken = await readOnly(() => buildShotVideoPromptV4({ ...mouth, dialogue: JSON.stringify([{ character: a.name, text: '核对' }]) }, ctx))
  assert(spoken.includes('mouth movements naturally syncing to the dialogue'))
})

await check('局部静止不冻结全部；显式局部/全体scope按时间渲染', async () => {
  const legacy = await readOnly(() => buildShotVideoPromptV4({ ...base, action_note: '尾巴持续摆动，其余身体保持静止。', action_note_en: 'The tail keeps swaying while the rest of the body stays still.' }, ctx))
  assert(legacy.includes('tail keeps swaying'))
  assert(!legacy.includes('every subject freezes') && !legacy.includes('all characters completely still'))
  for (const [scope, phrase] of [[{ mode: 'freeze', targets: [a.name], parts: ['shoulder'] }, `keep the shoulder of ${a.name_en} completely still`],
    [{ mode: 'freeze', targets: 'all', trimSafe: true }, 'keep all characters completely still']]) {
    const planned = { ...base, duration: undefined, end_time: undefined }
    const plan = { version: 1, source: timingSource(planned, []), tailHoldSeconds: 0, tailReason: '', events: [
      { id: 'hold', kind: 'hold', after: [], offsetSeconds: 0, durationSeconds: 4, reason: '明确核对保持范围', scope },
    ] }
    const shot = applyShotTimingPlan({ ...planned, timingPlan: plan })
    const prompt = await readOnly(() => buildShotVideoPromptV4(shot, ctx))
    assert(prompt.includes(phrase))
    assert(prompt.includes('Within this shot (local time), from 0.000s to 4.000s'))
    if (scope.targets !== 'all') assert(!prompt.includes('all characters completely still'))
  }
})

await check('结构状态单源覆盖旧文本；来源过期和缺失支持引用均拒绝', async () => {
  const scene = assetCtx.sceneRows[0]
  assert(scene?.summary, '需要实际UI场景资产')
  const ref = { sourceSceneId: scene.id, localKey: 'verification-support', labelZh: '核对支撑位置', labelEn: 'the verified support surface',
    evidence: scene.summary, sourceFingerprint: locationSourceFingerprint(scene) }
  const states = characterNames.map((name, i) => ({ name, side: i ? 'frame-right' : 'frame-left', posture: 'standing', facing: i ? 'left' : 'right', supportRef: { sourceSceneId: scene.id, localKey: ref.localKey } }))
  const structured = { ...base, initial_state_json: JSON.stringify(states), final_state_json: JSON.stringify(states), location_refs_json: JSON.stringify([ref]),
    world_state_in: '错误旧入口', world_state_in_en: 'Obsolete opening text.', final_frame: 'Obsolete ending text.' }
  const prompt = await readOnly(() => buildShotVideoPromptV4(structured, ctx))
  assert(prompt.includes('supported on the verified support surface'))
  assert(!prompt.includes('Obsolete opening text') && !prompt.includes('Obsolete ending text'))
  assert(!prompt.includes('mandatory state change'))
  await assert.rejects(readOnly(() => buildShotVideoPromptV4({ ...structured, location_refs_json: JSON.stringify([{ ...ref, sourceFingerprint: 'stale' }]) }, ctx)), { code: 'SHOT_LOCATION_SOURCE_INVALID' })
  await assert.rejects(readOnly(() => buildShotVideoPromptV4({ ...structured, location_refs_json: '[]' }, ctx)), { code: 'SHOT_STATE_INVALID' })
  const unused = { ...ref, localKey: 'unused-support', sourceFingerprint: 'stale' }
  await readOnly(() => buildShotVideoPromptV4({ ...structured, location_refs_json: JSON.stringify([ref, unused]) }, ctx))
  const coveredStates = states.map((state) => ({ ...state, visibleParts: ['head_top'], occludedBy: { kind: 'location', sourceSceneId: scene.id, localKey: unused.localKey } }))
  await assert.rejects(readOnly(() => buildShotVideoPromptV4({ ...structured, initial_state_json: JSON.stringify(coveredStates), final_state_json: JSON.stringify(coveredStates), location_refs_json: JSON.stringify([ref, unused]) }, ctx)), { code: 'SHOT_LOCATION_SOURCE_INVALID' })
  await assert.rejects(readOnly(() => buildShotVideoPromptV4({ ...structured, scene_assets: '[]', scene_ids_json: '[]' }, ctx)), { code: 'SHOT_LOCATION_SOURCE_INVALID' })
  const renamed = { ...ctx, charRowsAll: ctx.charRowsAll.map((row) => row.name === a.name ? { ...row, name: '验证改名资产' } : row),
    refs: refs.map((row) => row.kind === 'character' && Number(row.assetId) === Number(a.project_character_id ?? a.id) ? { ...row, label: '验证改名资产' } : row) }
  const renamedPrompt = await readOnly(() => buildShotVideoPromptV4(structured, renamed))
  assert(renamedPrompt.includes('supported on the verified support surface'))
})

await check('实际加载JOIN携带目录，统一编译版本进入模板指纹', () => {
  const loaded = loadSegment(snapshot.segments[0].id)
  assert(loaded?.shots.length)
  assert(loaded.shots.every((shot) => Object.hasOwn(shot, 'location_refs_json')))
  assert.equal(typeof PROMPT_COMPILER_VERSION, 'string')
  assert(PROMPT_COMPILER_VERSION.length)
  assert.match(v4VideoPromptTemplateVersion(), /^h3-v4-video-prompt-[a-f0-9]{12}$/)
})
assert.equal(forbiddenCalls, 0)
console.log(JSON.stringify({ ok: true, checks, forbiddenCalls, engine: DEFAULT_VIDEO_ENGINE, audioSlotCount, matchStoredPrompts,
  real: real.map(({ segment, shots, result, goalMappings, storedPromptMatches }) => ({ segmentId: segment.id, shots: shots.map((shot) => shot.shot_number), chars: result.effectivePrompt.length,
    refs: result.refs.length, audioRefs: result.audioRefs.length, storedPromptMatches, goalMappings })),
  scope: '真实UI原样分镜实际段编译出口+通用相反例；未调用模型、未验证成片质量' }, null, 2))
