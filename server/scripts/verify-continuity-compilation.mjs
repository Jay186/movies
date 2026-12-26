// 零模型费用；编译器只允许在 generated/ 中的数据库副本运行。
// 资产/分场形状取自 UI 保存行，镜头用对抗输入验证；不代表真实生成或成片质量验收。
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { parse } from '../../node_modules/@babel/parser/lib/index.js'
import { parseSemanticArray, normalizeShotSemantics, resolveCharacterVisibility } from '../ai/shotSemantics.js'
import { compileVideoSemantics, sourceFingerprint, validateVideoSemantics } from '../ai/videoSemantics.js'
import { validateScriptBeatContract } from '../ai/scriptBeatCoverage.js'
import { applyShotTimingPlan, timingSource } from '../ai/shotTimingPlan.js'

const serverRoot = path.resolve(import.meta.dirname, '..')
const dbPath = path.resolve(process.env.DB_PATH || '')
const generatedRoot = path.join(serverRoot, 'generated') + path.sep
assert(process.env.DB_PATH && dbPath.startsWith(generatedRoot), '请通过 DB_PATH 指定 generated 内的数据库副本')
assert(fs.existsSync(dbPath), '验证副本不存在，不允许新建空库替代真实 UI 数据形状')
const db = new Database(dbPath, { readonly: true })
const characterRow = db.prepare('SELECT * FROM characters LIMIT 1').get()
const sceneRow = db.prepare('SELECT * FROM scenes LIMIT 1').get()
const scriptSceneRow = db.prepare('SELECT * FROM episode_script_scenes LIMIT 1').get()
assert(characterRow && sceneRow && scriptSceneRow, '缺少真实 UI 保存的角色、场景或分场行')
const counts = Object.fromEntries(['characters', 'scenes', 'shots'].map((table) => [table, db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n]))
db.close()
const { buildShotVideoPromptV4, buildSegmentVideoPromptV4, createRefCollector, segmentCharacterAppearancesOf } = await import('../ai/compileShot.js')
const { englishSourceFp } = await import('../ai/shotEnglish.js')
const { computeSegmentContentFp } = await import('../ai/shared.js')

const checks = []
const check = (name, callback) => { callback(); checks.push(name) }
const A = '验证角色甲', B = '验证角色乙', C = '验证角色丙'
const names = [A, B, C]
const rows = names.map((name, i) => ({ ...characterRow, name, name_en: `Verification Character ${i + 1}`, project_character_id: 10001 + i,
  description: '深色外套角色', description_en: `An adult wearing a dark jacket with identity ${i + 1}.`,
  image_url: `/uploads/verification-character-${i + 1}.png`, audio_url: `/uploads/verification-voice-${i + 1}.mp3` }))
const full = names.map((name) => ({ name, mode: 'full' }))
const shot = { id: 'preview:1', episode_id: 0, storyboard_scene_id: scriptSceneRow.id, shot_number: '1-1', duration: 4, start_time: 0, end_time: 4,
  characters: JSON.stringify(names), character_ids_json: JSON.stringify(rows.map((r) => r.project_character_id)), scene_assets: '[]', prop_assets: '[]', dialogue: '[]',
  character_presence_json: JSON.stringify(full), description: `@${A}转头。`, description_en: 'Verification Character 1 turns their head.',
  action_note: `0-1s @${A}转头；末1s静止`, action_note_en: 'At 0s, Verification Character 1 turns their head.',
  world_state_in: `@${A}：画面左·站姿`, world_state_out: `@${A}：画面左·站姿`,
  world_state_in_en: 'Verification Character 1 is at frame left.', world_state_out_en: 'Verification Character 1 is at frame left.',
  final_frame: 'Verification Character 1 stands at frame left.' }
const refs = rows.map((r) => ({ kind: 'character', label: r.name, labelEn: r.name_en, desc: r.description, descEn: r.description_en,
  image: r.image_url, assetId: r.project_character_id }))
let paidCalls = 0
const translate = async (s) => ({ description_en: s.description_en, action_note_en: s.action_note_en, final_frame_en: s.final_frame,
  world_state_en: s.world_state_in_en, world_state_end_en: s.world_state_out_en })
const compileCtx = { refs, styleLabelEn: 'neutral illustration style', __noBudgetEstimate: true, translate,
  worldStateTranslator: async () => { paidCalls++; throw new Error('禁止调用真实模型') } }

check('语义数组支持 UI 数组与 DB JSON，缺失/空/非法可区分', () => {
  assert.deepEqual(parseSemanticArray(full).entries, parseSemanticArray(JSON.stringify(full)).entries)
  assert.equal(parseSemanticArray(undefined).status, 'missing')
  assert.equal(parseSemanticArray(null).status, 'missing')
  assert.equal(parseSemanticArray([]).status, 'valid')
  assert.equal(parseSemanticArray('{}').status, 'invalid')
  assert.equal(parseSemanticArray('[').status, 'invalid')
  assert.equal(parseSemanticArray(undefined).provided, false)
  assert.equal(parseSemanticArray([]).provided, true)
})
check('新生成无拍点也必须覆盖 characters，partial 必须同实例', () => {
  assert(normalizeShotSemantics({}, { characters: names, knownCharacters: new Set(names), requireComplete: true }).errors.length)
  assert.equal(normalizeShotSemantics({ characterPresence: full }, { characters: names, knownCharacters: new Set(names), requireComplete: true }).errors.length, 0)
  assert(normalizeShotSemantics({ characterPresence: [{ name: A, mode: 'partial', parts: ['shoulder'], sameInstance: false }] },
    { characters: [A], knownCharacters: new Set(names), requireComplete: true }).errors.length)
})
check('显式 full 优先于画外台词与首末画外状态', () => {
  const s = { ...shot, characters: [A], characterPresence: [{ name: A, mode: 'full' }], dialogue: [{ character: A, text: '声音', offscreen: true }],
    world_state_in: `@${A}：画面外`, world_state_out: `@${A}：画面外` }
  assert.deepEqual(resolveCharacterVisibility(s).visibleNames, [A])
  assert.deepEqual(compileVideoSemantics(s).subjects.visible, [A])
  assert.deepEqual(compileVideoSemantics(s).subjects.offscreen, [])
})
check('非法 presence 与画内台词冲突可见，不静默吞掉', () => {
  assert(resolveCharacterVisibility({ ...shot, characterPresence: '{}' }).errors.length)
  assert(resolveCharacterVisibility({ ...shot, characterPresence: [{ name: A, mode: 'offscreen' }], dialogue: [{ character: A, text: '声音', offscreen: false }] }).errors.length)
})
check('结构改动使语义/快照失效但不触发英文重翻，数组与 JSON 指纹一致', () => {
  const changed = { ...shot, character_presence_json: JSON.stringify([{ name: A, mode: 'partial', parts: ['shoulder'], sameInstance: true }, full[1], full[2]]) }
  assert.notEqual(sourceFingerprint(shot), sourceFingerprint(changed))
  assert.equal(englishSourceFp(shot), englishSourceFp(changed))
  assert.equal(sourceFingerprint(shot), sourceFingerprint({ ...shot, character_presence_json: full }))
  assert(validateVideoSemantics(changed, compileVideoSemantics(shot)).errors.some((e) => e.code === 'VIDEO_SEMANTICS_STALE'))
})
check('成片内容指纹覆盖 presence 和人声，数组/JSON 同义、缺省/空登记不假过时', () => {
  const fp = computeSegmentContentFp({}, [shot])
  assert.equal(fp, computeSegmentContentFp({}, [{ ...shot, character_presence_json: full }]))
  assert.equal(fp, computeSegmentContentFp({}, [{ ...shot, character_presence_json: undefined, characterPresence: full }]))
  for (const entries of [[{ name: A, mode: 'partial', parts: ['shoulder'], sameInstance: true }, full[1], full[2]],
    [{ name: A, mode: 'offscreen' }, full[1], full[2]], []]) {
    assert.notEqual(fp, computeSegmentContentFp({}, [{ ...shot, character_presence_json: entries }]))
  }
  const missing = { ...shot, character_presence_json: undefined }
  const emptyFp = computeSegmentContentFp({}, [missing])
  for (const empty of [undefined, null, '', [], '[]']) {
    assert.equal(emptyFp, computeSegmentContentFp({}, [{ ...shot, character_presence_json: empty }]))
  }
  assert.notEqual(emptyFp, computeSegmentContentFp({}, [{ ...shot, character_presence_json: '{}' }]))
  assert.notEqual(fp, computeSegmentContentFp({}, [{ ...shot, human_voice: '喘息' }]))
  assert.equal(computeSegmentContentFp({}, [{ ...shot, human_voice: '喘息' }]), computeSegmentContentFp({}, [{ ...shot, humanVoice: '喘息' }]))
})

// 复用副本实际表列形状，在内存 SQLite 执行生产函数内的原 SELECT，避免手搓 query 返回值掩盖漏列。
const schemaDb = new Database(dbPath, { readonly: true })
const contentDb = new Database(':memory:')
const quoteColumn = (value) => `"${String(value).replaceAll('"', '""')}"`
const tableColumns = new Map()
for (const table of ['segments', 'shots', 'storyboard_scenes']) {
  const columns = schemaDb.prepare(`PRAGMA table_info(${table})`).all()
  assert(columns.length)
  tableColumns.set(table, new Set(columns.map((c) => c.name)))
  contentDb.exec(`CREATE TABLE ${table} (${columns.map((c) => `${quoteColumn(c.name)} ${c.type || 'TEXT'}`).join(', ')})`)
}
schemaDb.close()
const insertContentRow = (table, row) => {
  const entries = Object.entries(row).filter(([key, value]) => tableColumns.get(table).has(key) && value !== undefined)
  contentDb.prepare(`INSERT INTO ${table} (${entries.map(([key]) => quoteColumn(key)).join(', ')}) VALUES (${entries.map(() => '?').join(', ')})`).run(...entries.map(([, value]) => value))
}
insertContentRow('segments', { id: 1, overall_soundscape: '', non_diegetic_music: '', blocking_plan: '', blocking_plan_en: '' })
insertContentRow('storyboard_scenes', { id: shot.storyboard_scene_id, location_refs_json: '' })
insertContentRow('shots', { ...shot, id: 1, segment_id: 1, human_voice: '喘息' })
const sharedSource = fs.readFileSync(path.join(serverRoot, 'ai/shared.js'), 'utf8')
const sharedAst = parse(sharedSource, { sourceType: 'module' })
const fpFn = sharedAst.program.body.map((item) => item.declaration || item).find((n) => n.type === 'FunctionDeclaration' && n.id?.name === 'segmentContentFpById')
assert(fpFn)
let selectedShots
const fpById = vm.runInNewContext(`${sharedSource.slice(fpFn.start, fpFn.end)}; segmentContentFpById`, {
  computeSegmentContentFp,
  query: (sql, params) => {
    const result = contentDb.prepare(sql).all(...params)
    if (sql.includes('FROM shots')) selectedShots = result
    return result
  },
})
check('生产成片指纹 SELECT 与真实 s.* 同口径，不漏 presence/human_voice', () => {
  const seg = contentDb.prepare('SELECT * FROM segments WHERE id = ?').get(1)
  for (const entries of [full, [{ name: A, mode: 'partial', parts: ['shoulder'], sameInstance: true }, full[1], full[2]],
    [{ name: A, mode: 'offscreen' }, full[1], full[2]], []]) {
    contentDb.prepare('UPDATE shots SET character_presence_json = ? WHERE id = ?').run(JSON.stringify(entries), 1)
    const raw = contentDb.prepare('SELECT s.*, ss.location_refs_json FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id WHERE s.segment_id = ? ORDER BY s.start_time, s.id').all(1)
    assert.equal(fpById(1), computeSegmentContentFp(seg, raw))
    assert.equal(selectedShots[0].character_presence_json, raw[0].character_presence_json)
    assert.equal(selectedShots[0].human_voice, raw[0].human_voice)
    assert.equal(selectedShots[0].location_refs_json, raw[0].location_refs_json)
  }
})
contentDb.close()
check('拍点绑定数字/字符串兼容，两个 preview UID 不串事实与终局', () => {
  const beats = [1, 2].map((id) => ({ id, ordinal: id, kind: 'action', stableKey: `scene-${id}`, reviewStatus: 'confirmed', sourceText: `事实${id}`,
    requirements: [{ factId: `fact-${id}`, kind: 'action', subject: A, type: '转头', evidence: `事实${id}` }] }))
  const shots = ['preview:first', 'preview:second'].map((id, i) => ({ ...shot, id, shot_number: `1-${i + 1}`, description: `事实${i + 1}`,
    shot_fact_bindings_json: [{ factId: `fact-${i + 1}`, carrier: 'description', evidence: `事实${i + 1}` }], shot_relations_json: [], character_presence_json: full }))
  const bindings = shots.map((s, i) => ({ shotId: s.id, beatId: String(i + 1) }))
  const last = new Map(beats.map((b, i) => [b.stableKey, shots[i].id]))
  assert.equal(validateScriptBeatContract({ beats, shots, bindings, lastShotIdOfScene: last, knownCharacters: new Set(names) }).errors.length, 0)
  const numericShots = shots.map((s, i) => ({ ...s, id: i + 11 }))
  const numericBindings = numericShots.map((s, i) => ({ shotId: String(s.id), beatId: i + 1 }))
  const numericLast = new Map(beats.map((b, i) => [b.stableKey, String(numericShots[i].id)]))
  assert.equal(validateScriptBeatContract({ beats, shots: numericShots, bindings: numericBindings, lastShotIdOfScene: numericLast, knownCharacters: new Set(names) }).errors.length, 0)
  assert(validateScriptBeatContract({ beats: [], shots: [{ ...shot, character_presence_json: '{}' }], bindings: [] }).errors.some((e) => e.code === 'SCRIPT_SEMANTICS_JSON_INVALID'))
})

const twoShots = [shot, { ...shot, id: 'preview:2', shot_number: '1-2', start_time: 4, end_time: 8,
  character_presence_json: JSON.stringify([full[0], { name: B, mode: 'partial', parts: ['shoulder'], sameInstance: true }, full[2]]) }]
const appearances = new Map(names.map((name) => [`${name}|`, [1, 2]]))
const segmentPrompt = await buildSegmentVideoPromptV4({ duration: 8 }, twoShots, { ...compileCtx, segmentAppearances: appearances })
const descriptionOf = (prompt) => prompt.split('detailed_description:')[1].split('overall_soundscape:')[0]
const twoShotBodiesOf = (prompt) => {
  const dd = descriptionOf(prompt)
  const cut = dd.indexOf('[Shot 2] At ')
  assert(cut >= 0, '正文缺第二镜实际切点标签')
  return [dd.slice(0, cut), dd.slice(cut)]
}
// 首现打标可把资产英文名替换为同一Subject；两种写法指向同一角色。
const partialShoulderPattern = /only the following parts of (?:Verification Character 2|<Subject 2>) are visible: shoulder/
check('full → partial：局部约束只到第二镜正文，角色定义无局部状态', () => {
  assert(!partialShoulderPattern.test(segmentPrompt.split('retention_analysis:')[0]))
  const dd = descriptionOf(segmentPrompt)
  assert(!partialShoulderPattern.test(dd.split('[Shot 2]')[0]))
  assert(partialShoulderPattern.test(dd.split('[Shot 2]')[1]))
  assert(!dd.includes('foreground only as the partial'))
})
const reverse = await buildSegmentVideoPromptV4({ duration: 8 }, [{ ...twoShots[0], character_presence_json: twoShots[1].character_presence_json },
  { ...twoShots[1], character_presence_json: JSON.stringify(full) }], { ...compileCtx, segmentAppearances: appearances })
check('partial → full：第一镜局部约束不覆盖第二镜', () => {
  const dd = descriptionOf(reverse)
  assert(partialShoulderPattern.test(dd.split('[Shot 2]')[0]))
  assert(!partialShoulderPattern.test(dd.split('[Shot 2]')[1]))
})
const overShoulderPrompt = await buildShotVideoPromptV4({ ...twoShots[1], shot_type: '近景', camera_angle: '过肩' }, compileCtx)
const widePartialPrompt = await buildShotVideoPromptV4({ ...twoShots[1], shot_type: '全景' }, compileCtx)
check('过肩 partial 保持指定局部与景别，全景完整保护不扩到 partial', () => {
  assert(partialShoulderPattern.test(overShoulderPrompt))
  assert(overShoulderPrompt.includes("Keep this shot's specified size and composition"))
  assert(!overShoulderPrompt.includes('stays fully inside the frame') && !overShoulderPrompt.includes('widen the framing'))
  assert(!overShoulderPrompt.includes('remain complete within the frame'))
  assert(widePartialPrompt.includes('In this wide shot <Subject 1>, <Subject 3> remain complete within the frame'))
  assert(!widePartialPrompt.includes('In this wide shot <Subject 2>'))
})
const offscreenShots = [{ ...shot, character_presence_json: JSON.stringify([full[0], { name: B, mode: 'offscreen' }, full[2]]),
  dialogue: JSON.stringify([{ character: B, text: '第一句', offscreen: true }]) }, { ...twoShots[1], character_presence_json: JSON.stringify(full),
  dialogue: JSON.stringify([{ character: B, text: '第二句', offscreen: false }]) }]
const offscreenPrompt = await buildSegmentVideoPromptV4({ duration: 8 }, offscreenShots, { ...compileCtx, segmentAppearances: appearances })
check('可见与画外出声 retention 按镜分开，混合台词逐句保持', () => {
  assert(offscreenPrompt.includes('<Subject 2> (appears in [Shot 2]; speaks from off-screen in [Shot 1])'))
  const mixed = segmentCharacterAppearancesOf([{ ...shot, dialogue: [{ character: B, text: '画内', offscreen: false }, { character: B, text: '画外', offscreen: true }] }])
  assert.deepEqual(mixed.visible.get(`${B}|`), [1])
  assert.deepEqual(mixed.offscreenSpeech.get(`${B}|`), [1])
})
const fullVoiced = await buildShotVideoPromptV4({ ...shot, dialogue: [{ character: B, text: '画外台词', offscreen: true }] }, compileCtx)
check('显式 full + 全画外台词仍进入可见声明', () => {
  assert(fullVoiced.includes('<Subject 2> (appears in [Shot 1]; speaks from off-screen in [Shot 1])'))
})
const renamedRefs = refs.map((r) => r.label === B ? { ...r, label: '改名角色乙' } : r)
const renamedPrompt = await buildSegmentVideoPromptV4({ duration: 8 }, twoShots, { ...compileCtx, refs: renamedRefs, segmentAppearances: appearances })
check('资产改名时稳定 ID 保留可见镜次与 partial 指称', () => {
  assert(partialShoulderPattern.test(renamedPrompt))
  assert(renamedPrompt.includes('<Subject 2> (appears in [Shot 1], [Shot 2])'))
  const wrong = segmentCharacterAppearancesOf([{ ...shot, character_ids_json: '[777]' }])
  assert(!wrong.visible.has('character#777'))
})

const sceneRefs = [
  { kind: 'scene', label: '验证空间甲·场景母版', sourceName: '验证空间甲', labelEn: 'Verification Room A', assetId: 90001,
    descEn: 'A room with fixed windows.', image: '/uploads/room-a.png', lightingEn: 'warm light enters from frame left', airMediumEn: 'dry indoor air', timeOfDayEn: 'morning' },
  { kind: 'scene', label: '验证空间乙·场景母版', sourceName: '验证空间乙', labelEn: 'Verification Room B', assetId: 90002,
    descEn: 'A room with fixed doors.', image: '/uploads/room-b.png', lightingEn: 'cool light enters from frame right', airMediumEn: 'thin sea mist', timeOfDayEn: 'night' },
]
const sceneMaps = new Map([...appearances, ['scene#90001', [1]], ['scene#90002', [2]]])
const sceneShots = [{ ...twoShots[0], scene_assets: ['改名前的空间甲'], scene_ids_json: '[90001]' },
  { ...twoShots[1], scene_assets: ['改名前的空间乙'], scene_ids_json: '[90002]', transition_in: '切' }]
// 首角色无图时 Subject 编号与 Picture 编号不同，场景权威句仍必须指向场景的 Subject。
const scenePrompt = await buildSegmentVideoPromptV4({ duration: 8 }, sceneShots,
  { ...compileCtx, refs: [{ ...refs[0], image: '' }, ...refs.slice(1), ...sceneRefs], segmentAppearances: sceneMaps })
check('同段两场硬切：每镜场景权威、光照、空气和时段只指当前场景，稳定 ID 支持改名', () => {
  const [first, second] = twoShotBodiesOf(scenePrompt)
  assert(first.includes('Keep the fixed geometry and layout of <Subject 4>'))
  assert(!first.includes('Keep the fixed geometry and layout of <Subject 5>'))
  assert(second.includes('Keep the fixed geometry and layout of <Subject 5>'))
  assert(!second.includes('Keep the fixed geometry and layout of <Subject 4>'))
  assert(first.includes('warm light enters from frame left'))
  assert(first.includes('dry indoor air') && first.includes('Time of day: morning'))
  assert(!first.includes('cool light enters from frame right') && !first.includes('thin sea mist'))
  assert(second.includes('cool light enters from frame right'))
  assert(second.includes('thin sea mist') && second.includes('Time of day: night'))
  assert(!second.includes('warm light enters from frame left') && !second.includes('dry indoor air'))
})
const unknownScenePrompt = await buildSegmentVideoPromptV4({ duration: 8 }, [sceneShots[0], { ...sceneShots[1], scene_assets: ['未映射空间'], scene_ids_json: '[99999]' }],
  { ...compileCtx, refs: [...refs, ...sceneRefs], segmentAppearances: sceneMaps })
check('场景未知映射不套用首场或其他镜的结构字段', () => {
  const second = twoShotBodiesOf(unknownScenePrompt)[1]
  assert(!second.includes('Keep the fixed geometry and layout of'))
  assert(!second.includes('Time of day:') && !second.includes('light enters from frame') && !second.includes('dry indoor air') && !second.includes('thin sea mist'))
})
const staleScenePrompt = await buildSegmentVideoPromptV4({ duration: 8 }, [sceneShots[0], { ...sceneShots[1],
  world_state_in: `@${A}：画面左·站姿；@${sceneRefs[0].sourceName}：固定窗在左`,
  world_state_in_en: 'Verification Character 1 stands at frame left. Verification Room A has fixed windows at frame left.' }],
  { ...compileCtx, refs: [...refs, ...sceneRefs], segmentAppearances: sceneMaps })
check('同段换场拒绝旧场景状态和旧房间/光位继承，保留主角合法状态', () => {
  const second = twoShotBodiesOf(staleScenePrompt)[1]
  assert(second.includes('Keep the fixed geometry and layout of <Subject 5>'))
  assert(second.includes('The opening frame at 00:04.000 must show exactly:'))
  assert(!second.includes('has fixed windows at frame left'))
  assert(!second.includes('room keeps the identical') && !second.includes('light keeps entering from the same side'))
})
const continuousBase = { ...shot, shot_type: '中景', camera_angle: '正面', scene_assets: [sceneRefs[0].sourceName], scene_ids_json: '[90001]' }
const continuousMaps = new Map([...appearances, ['scene#90001', [1, 2]]])
const completePrompt = await buildSegmentVideoPromptV4({ duration: 8 }, [continuousBase, { ...continuousBase, id: 'preview:2', shot_number: '1-2', start_time: 4, end_time: 8, transition_in: '承接' }],
  { ...compileCtx, refs: [...refs, sceneRefs[0]], segmentAppearances: continuousMaps })
const matchPrompt = await buildSegmentVideoPromptV4({ duration: 8 }, [continuousBase, { ...continuousBase, id: 'preview:2', shot_number: '1-2', start_time: 4, end_time: 8, transition_in: '视线匹配' }],
  { ...compileCtx, refs: [...refs, sceneRefs[0]], segmentAppearances: continuousMaps })
check('房间/光位完整继承只用于明确同场同机位完整承接，匹配切不搬运整幅画面', () => {
  assert(twoShotBodiesOf(completePrompt)[1].includes('room keeps the identical'))
  assert(!twoShotBodiesOf(matchPrompt)[1].includes('room keeps the identical'))
})

const collectCtx = { charRowsAll: rows, sceneRows: [], propRows: [], propTableNames: [], sceneTitles: [] }
const collector = createRefCollector({ episodeId: 0, ctx: collectCtx, scopeLabel: '验证' })
collector.collectShot({ ...shot, character_presence_json: JSON.stringify([full[0], { name: B, mode: 'offscreen' }, { name: C, mode: 'offscreen' }]),
  dialogue: JSON.stringify([{ character: B, text: '画外台词', offscreen: true }]) }, null)
collector.normalizeLayout()
const audioRefs = collector.buildAudioRefs(new Set([B]), 3, [B])
check('silent offscreen 不占图槽，画外说话人音色保留', () => {
  assert(!collector.refs.some((r) => r.label === C))
  assert(collector.refs.some((r) => r.label === B))
  assert(audioRefs.some((r) => r.label === B && r.audio === rows[1].audio_url))
})
const statePrompt = await buildShotVideoPromptV4({ ...shot, characters: JSON.stringify([A]), character_ids_json: '[10001]', character_presence_json: JSON.stringify([full[0], { name: C, mode: 'offscreen' }]),
  world_state_in: `@${A}：画面左·站姿；@${C}：画面外`, world_state_out: `@${A}：画面左·站姿；@${C}：画面外` },
  { ...compileCtx, refs: [refs[0], { kind: 'continuity', label: '接续帧', labelEn: 'continuity frame', image: '/uploads/verification-tail.png' }] })
check('合法画外世界登记不使主角开场状态丢失，也不被连续性句补成可见', () => {
  assert(statePrompt.includes('The opening frame at 0.00s must show exactly: Verification Character 1 is at frame left'))
  assert(!statePrompt.includes('Verification Character 3 remain physically present'))
})
const partlyUnknownPrompt = await buildShotVideoPromptV4({ ...shot, characters: JSON.stringify([A]), character_ids_json: '[10001]', character_presence_json: JSON.stringify([full[0]]),
  world_state_in: `@${A}：画面左·站姿；@未登记角色：画面右·站姿`,
  world_state_in_en: 'Verification Character 1 stands at frame left. Unregistered Character stands at frame right.' }, { ...compileCtx, refs: [refs[0]] })
check('部分未知可见主体只丢失配条目，不整块抛弃主角合法世界状态', () => {
  assert(partlyUnknownPrompt.includes('The opening frame at 0.00s must show exactly:'))
  assert(!partlyUnknownPrompt.includes('Unregistered Character'))
})
const namedSceneShot = { ...shot, characters: JSON.stringify([A]), character_ids_json: '[10001]', character_presence_json: JSON.stringify([full[0]]),
  scene_assets: [sceneRefs[0].sourceName], scene_ids_json: '[90001]',
  world_state_in: `@${A}：画面左·站姿；@${sceneRefs[0].sourceName}：固定窗在左`,
  world_state_in_en: 'Verification Character 1 stands at frame left. Verification Room A has fixed windows at frame left.' }
const namedScenePrompt = await buildShotVideoPromptV4(namedSceneShot, { ...compileCtx, refs: [refs[0], sceneRefs[0]] })
check('场景母版显示后缀不使 sourceName 世界状态或主角合法开场状态丢失', () => {
  assert(namedScenePrompt.includes('The opening frame at 0.00s must show exactly:'))
  assert(namedScenePrompt.includes('has fixed windows at frame left'))
})
const cjkSceneShot = { ...namedSceneShot, world_state_in_en: `${sceneRefs[0].sourceName} has fixed windows at frame left.` }
const cjkScenePrompt = await buildShotVideoPromptV4(cjkSceneShot, { ...compileCtx, refs: [refs[0], sceneRefs[0]],
  worldStateTranslator: async () => ({ world_state_en: '', world_state_end_en: '', failed: true, reason: '零收费污染副本对抗输入' }) })
check('sourceName 放行合法主体不绕过英文 CJK 守门', () => {
  assert(!cjkScenePrompt.includes(sceneRefs[0].sourceName))
  assert(!cjkScenePrompt.includes(`must show exactly: ${sceneRefs[0].sourceName}`))
})
for (const [gm, expected] of [['/uploads/old-master.png', false], ['', true], ['/uploads/current-master.png', true]]) {
  const scene = { ...sceneRow, id: 90001, title: '验证场景', title_en: 'Verification Space', summary: '固定门窗', summary_en: 'A room with a door and a window.',
    image_url: '/uploads/current-master.png?v=2', grid_image_url: '/uploads/grid.png', gen_context: JSON.stringify({ gm }) }
  const sc = createRefCollector({ episodeId: 0, ctx: { ...collectCtx, charRowsAll: [], sceneRows: [scene], sceneTitles: [scene.title] }, scopeLabel: '验证' })
  sc.collectShot({ ...shot, characters: '[]', scene_assets: [scene.title] }, null)
  sc.normalizeLayout()
  check(`场景 grid ${gm ? (expected ? '来源匹配' : '来源失配') : '来源未知'} 参考槽正确`, () => {
    assert(sc.refs.some((r) => r.image === scene.image_url))
    assert.equal(sc.refs.some((r) => r.image === scene.grid_image_url), expected)
  })
}
const source = fs.readFileSync(path.join(serverRoot, 'routes/generate-image.js'), 'utf8')
const ast = parse(source, { sourceType: 'module' })
const fn = ast.program.body.find((n) => n.type === 'FunctionDeclaration' && n.id?.name === 'buildCameraGeometryForShot')
assert(fn)
let cameraInput
const camera = vm.runInNewContext(`${source.slice(fn.start, fn.end)}; buildCameraGeometryForShot`, {
  resolveCharacterVisibility, ensureEstablishingView() {}, nearestView: () => null,
  planCamera: (input) => { cameraInput = input; return {} }, renderFrustum: () => Buffer.alloc(0),
  queryOne: () => ({ blocking_plan: '真实段站位' }), fs: { writeFileSync() {} }, path, uploadsDir: serverRoot,
  uploadsUrl: (s) => s, console,
})
camera({ shot: { ...shot, segment_id: 1, character_presence_json: JSON.stringify([full[0], full[1], { name: C, mode: 'offscreen' }]),
  dialogue: [{ character: B, text: '画外台词', offscreen: true }] }, episodeId: 0, sceneRow: {} })
check('相机规划可见集与编译口径一致，过滤角色后段站位仍转发', () => {
  assert.deepEqual([...cameraInput.shot.characters], [A, B])
  assert.equal(cameraInput.shot.blocking_plan, '真实段站位')
})
const phaseAction = `@${A}转头，准备后转向，再观察结果。`
const phaseDialogue = [{ character: A, text: '好', tone: '' }]
const phasePlan = { version: 1, source: timingSource({ actionNote: phaseAction }, phaseDialogue), tailHoldSeconds: 1, tailReason: '观察动作结果', events: [
  { id: 'prepare', kind: 'action', phase: 'preparation', after: [], offsetSeconds: 0, durationSeconds: 1, reason: '动作准备' },
  { id: 'execute', kind: 'action', phase: 'execution', after: ['prepare'], offsetSeconds: 0, durationSeconds: 1, reason: '转头过程' },
  { id: 'result', kind: 'action', phase: 'result', after: ['execute'], offsetSeconds: 0, durationSeconds: 1, reason: '看清结果' },
  { id: 'say', kind: 'dialogue', dialogueIndex: 0, after: ['execute'], offsetSeconds: 0, reason: '动作后回答' },
] }
const phased = applyShotTimingPlan({ ...shot, duration: undefined, end_time: undefined, action_note: phaseAction,
  action_note_en: 'Verification Character 1 prepares, turns their head, and observes the result.', dialogue: phaseDialogue, timingPlan: phasePlan })
const phasePrompt = await buildShotVideoPromptV4(phased, compileCtx)
const phaseSegmentPrompt = await buildSegmentVideoPromptV4({ duration: phased.duration * 2 }, [phased, { ...phased, id: 'preview:phase2', shot_number: '1-2', start_time: phased.duration, startTime: phased.duration, endTime: phased.duration * 2,
  dialogue: phased.dialogue.map((d) => ({ ...d, startTime: d.startTime + phased.duration, endTime: d.endTime + phased.duration })) }], compileCtx)
check('导演完整动作阶段进入实际单镜与段稿，镜内时间不被去戳', () => {
  for (const output of [phasePrompt, phaseSegmentPrompt]) {
    assert.match(output, /0-1s: Preparation for the described action/)
    assert.match(output, /1-2s: Execution of the described primary action/)
    assert.match(output, /2-3s: Result of the described action/)
  }
})
assert.equal(paidCalls, 0, '出现世界状态补译调用，验证输入或编译链路有遗漏')
console.log(JSON.stringify({ ok: true, checks: checks.length, names: checks, paidCalls, sampleCounts: counts,
  scope: '真实 UI 资产/分场行形状 + 对抗镜头编译出口；未执行真实模型生成、未验证成片质量' }, null, 2))
