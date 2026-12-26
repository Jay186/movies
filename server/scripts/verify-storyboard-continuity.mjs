// 连续性读写回归：复制真实库（含 WAL/SHM），隔离运行原路由回调与实际 SQL。
// GET → 项目 store 的原映射/载荷函数 → 整本保存 → GET；收费与文件回收入口注入禁止调用。
// 库内没有镜头时，用真实剧本拍点/资产在副本准备镜头后再走原 GET，验证读写形状而非创作质量。
// 用法：cd server && node scripts/verify-storyboard-continuity.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { parse } from '../../node_modules/@babel/parser/lib/index.js'
import { config } from '../config.js'
import { parseDialogue } from '../ai/dialogue.js'
import { applyShotTimingPlan, timingSource, shotTimingEvaluation } from '../ai/shotTimingPlan.js'
import { buildStoryboardPreview, storyboardPreviewAt } from '../../src/utils/storyboardPreview.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const generated = path.join(root, 'generated')
fs.mkdirSync(generated, { recursive: true })
const sourcePath = path.resolve(config.db.path)
assert(fs.existsSync(sourcePath), '需要真实库作为 UI 数据形状来源')
const work = fs.mkdtempSync(path.join(generated, 'storyboard-continuity-'))
const copyPath = path.join(work, 'data.db')
assert(work.startsWith(generated + path.sep) && copyPath !== sourcePath)
for (const suffix of ['', '-wal', '-shm']) {
  if (fs.existsSync(sourcePath + suffix)) fs.copyFileSync(sourcePath + suffix, copyPath + suffix)
}
process.env.DB_PATH = copyPath
config.db.path = copyPath
const quiet = { log() {}, warn() {}, error() {} }
const forbidden = () => { throw new Error('验证中禁止模型调用或文件回收') }
let syncScheduled = 0
let db
const passed = []
const pass = (name) => { passed.push(name); console.log(`[PASS] ${name}`) }
try {
  const database = await import('../db.js')
  db = database.getDB()
  assert.equal(path.resolve(db.name), copyPath, '生产连接必须指向干跑副本')
  const { query, queryOne, execute, transaction } = database
  await import('../engines/index.js')
  const episode = queryOne(`SELECT e.* FROM episodes e WHERE EXISTS (
    SELECT 1 FROM episode_script_beats b WHERE b.episode_id = e.id) AND EXISTS (
    SELECT 1 FROM characters c WHERE c.episode_id = e.id) ORDER BY e.id LIMIT 1`)
  assert(episode, '需要真实 UI 保存过剧本拍点与角色的剧集')
  const scriptScenes = query('SELECT * FROM episode_script_scenes WHERE episode_id = ? ORDER BY scene_number, id', [episode.id])
  const chars = query('SELECT * FROM characters WHERE episode_id = ? ORDER BY id', [episode.id])
  const assets = query('SELECT * FROM scenes WHERE episode_id = ? ORDER BY scene_number', [episode.id])
  const beats = query('SELECT * FROM episode_script_beats WHERE episode_id = ? ORDER BY stable_key, ordinal', [episode.id])
  const scene = scriptScenes.find((s) => beats.filter((b) => b.stable_key === s.stable_key).length >= 2)
  assert(scene && chars.length && assets.length, '需要同场至少两个真实拍点与场景资产')
  const sceneBeats = beats.filter((b) => b.stable_key === scene.stable_key)
  const beatShape = beats.map((b) => ({ id: b.id, stableKey: b.stable_key, ordinal: b.ordinal, sourceText: b.source_text, kind: b.kind }))

  // 原路由完整模块在隔离 VM 中执行。仅替换副作用入口，不替换保存/PUT/恢复及其 SQL。
  async function loadRoutes(relative = 'routes/episodes.js') {
    const file = path.join(root, relative)
    const source = fs.readFileSync(file, 'utf8')
    const ast = parse(source, { sourceType: 'module' })
    const scope = { console: quiet, Buffer, URL, setTimeout, clearTimeout, process }
    const imports = ast.program.body.filter((n) => n.type === 'ImportDeclaration')
    await Promise.all(imports.map(async (node) => {
      const specifier = node.source.value
      const isLlm = specifier.endsWith('/doubao.js')
      const namespace = isLlm ? null : await import(specifier.startsWith('.') ? new URL(specifier, pathToFileURL(file)).href : specifier)
      for (const item of node.specifiers) {
        const name = item.type === 'ImportDefaultSpecifier' ? 'default' : item.imported?.name
        scope[item.local.name] = isLlm ? forbidden : item.type === 'ImportNamespaceSpecifier' ? namespace : namespace[name]
      }
    }))
    scope.scheduleEnglishSync = () => { syncScheduled++ }
    for (const name of ['compileShotEnglish', 'ensureCharactersEnglish', 'ensurePropsEnglish', 'ensureScenesEnglish', 'translateCharacterAppearance', 'correctCharacterDescriptionFromImage']) scope[name] = forbidden
    scope.deleteOrphanJobs = () => []
    scope.autoGenerateBgmCues = () => []
    scope.runFfmpeg = forbidden
    scope.filterUnreferencedUploadUrls = (urls) => { assert.equal(urls.length, 0, '干跑不能操作已有素材文件'); return [] }
    const body = ast.program.body.filter((node) => !['ImportDeclaration', 'ExportDefaultDeclaration'].includes(node.type))
      .map((node) => source.slice(node.declaration?.start ?? node.start, node.end)).join('\n')
    return vm.runInNewContext(`${body}\n;(${relative === 'routes/episodes.js' ? '{router, saveStoryboardDocument}' : '{router}'})`, scope, { filename: file })
  }
  const routes = await loadRoutes()
  const storeFile = path.join(root, '..', 'src/stores/project.js')
  const storeSource = fs.readFileSync(storeFile, 'utf8')
  const storeAst = parse(storeSource, { sourceType: 'module' })
  const storeNames = ['storyboardSemanticArray', 'mapStoryboardScenes', 'toStoryboardPayload']
  const storeBody = storeAst.program.body.filter((node) => node.type === 'FunctionDeclaration' && storeNames.includes(node.id?.name))
    .map((node) => storeSource.slice(node.start, node.end)).join('\n')
  const store = vm.runInNewContext(`${storeBody}\n({mapStoryboardScenes, toStoryboardPayload})`)
  const plain = (value) => JSON.parse(JSON.stringify(value))
  const handler = (method, pattern) => {
    const entry = routes.router.stack.find((layer) => layer.route?.path === pattern && layer.route.methods[method])
    assert(entry, `找不到原路由 ${method} ${pattern}`)
    return entry.route.stack[0].handle
  }
  async function call(method, pattern, params, body = {}) {
    let status = 200, result
    const res = { status(value) { status = value; return this }, json(value) { result = plain(value); return this } }
    await handler(method, pattern)({ params: { id: String(episode.id), ...params }, body, query: {} }, res)
    return { status, body: result }
  }
  const get = () => call('get', '/:id', {})
  const payload = async () => {
    const response = await get()
    assert.equal(response.status, 200)
    return plain(store.toStoryboardPayload(store.mapStoryboardScenes(response.body.storyboardScenes)))
  }
  const save = (value) => routes.saveStoryboardDocument(episode.id, { storyboardScenes: value, storyboard_confirmed: false, storyboard_source: 'manual' })
  const stored = (id) => queryOne('SELECT * FROM shots WHERE id = ?', [id])
  const bound = (id) => query('SELECT beat_id FROM shot_script_beats WHERE shot_id = ? ORDER BY beat_id', [id]).map((row) => row.beat_id)

  // 真实行的列集合决定测试载荷；由原 GET、store 转为用户可保存形状。
  const existing = queryOne('SELECT s.* FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id WHERE ss.episode_id = ? LIMIT 1', [episode.id])
  if (!existing) {
    const sceneId = execute('INSERT INTO storyboard_scenes (episode_id, scene_number, title, script_scene_id) VALUES (?, ?, ?, ?)', [episode.id, 1, scene.title, scene.id]).lastInsertRowid
    const segmentId = execute('INSERT INTO segments (storyboard_scene_id, segment_number, duration) VALUES (?, ?, ?)', [sceneId, 1, 8]).lastInsertRowid
    for (let i = 0; i < 2; i++) {
      execute(`INSERT INTO shots (storyboard_scene_id, segment_id, shot_number, shot_uid, duration, start_time, end_time,
        description, characters, scene_assets, prop_assets, script_span, dialogue, camera_angle, shot_type, character_presence_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [sceneId, segmentId, `1-${i + 1}`, randomUUID(), 4, i * 4, (i + 1) * 4,
        sceneBeats[i].source_text, JSON.stringify(chars.slice(0, 2).map((c) => c.name)), JSON.stringify([assets[0].title]), '[]', sceneBeats[i].source_text,
        '[]', '侧45度', '中景', JSON.stringify(chars.slice(0, 2).map((c) => ({ name: c.name, mode: 'full' })))])
    }
  }
  const initial = await payload()
  const initialCameraMovements = new Map(initial.flatMap((s) => s.shots).map((shot) => [shot.id, shot.cameraMovement || '']))
  const first = initial.flatMap((s) => s.shots)[0]
  assert(first?.id, '原 GET 必须下发持久镜 ID')
  const firstId = first.id
  const presence = chars.slice(0, 2).map((c, index) => index ? { name: c.name, mode: 'partial', parts: ['shoulder'], sameInstance: true } : { name: c.name, mode: 'full' })
  const relations = chars.length > 1 ? [{ a: chars[0].name, b: chars[1].name, type: 'facing', phase: 'start' }] : []
  const facts = [{ beatId: sceneBeats[0].id, factId: 'verification', carrier: 'description' }]
  Object.assign(first, { characterPresence: presence, relations, factBindings: facts, scriptBeatIds: [sceneBeats[0].id], scriptSpan: sceneBeats[0].source_text })
  assert(!save(initial).error, '准备语义数据必须走真实整本保存')
  for (const [id, movement] of initialCameraMovements) assert.equal(stored(id).camera_movement || '', movement, '语义保存不能改写无关运镜字段')
  const roundTrip = await payload()
  const current = roundTrip.flatMap((s) => s.shots).find((s) => s.id === firstId)
  assert.deepEqual(current.characterPresence, presence)
  assert.deepEqual(current.relations, relations)
  assert.deepEqual(current.factBindings, facts)
  assert.deepEqual(current.scriptBeatIds, [sceneBeats[0].id])
  assert(!save(roundTrip).error)
  assert.deepEqual(JSON.parse(stored(firstId).character_presence_json), presence)
  assert.deepEqual(bound(firstId), [sceneBeats[0].id])
  pass('GET → 原 store 映射/载荷 → 保存 → GET 保留语义与拍点')

  const omitted = await payload()
  for (const s of omitted) for (const shot of s.shots) {
    for (const field of ['characterPresence', 'relations', 'factBindings', 'scriptBeatIds']) delete shot[field]
  }
  assert(!save(omitted).error)
  assert.deepEqual(JSON.parse(stored(firstId).character_presence_json), presence)
  assert.deepEqual(JSON.parse(stored(firstId).shot_relations_json), relations)
  assert.deepEqual(JSON.parse(stored(firstId).shot_fact_bindings_json), facts)
  assert.deepEqual(bound(firstId), [sceneBeats[0].id])
  pass('旧客户端未提交语义/绑定保旧，预演与落库同值')

  const invalidBefore = plain(stored(firstId))
  for (const [field, value] of [['characterPresence', '{'], ['relations', {}], ['factBindings', '['], ['scriptBeatIds', {}], ['scriptBeatIds', [true]]]) {
    const invalid = await payload()
    invalid.flatMap((s) => s.shots).find((s) => s.id === firstId)[field] = value
    const result = save(invalid)
    assert(result.error && result.status === 422, `${field} 非法输入应可见拒绝`)
    assert.deepEqual(plain(stored(firstId)), invalidBefore, '非法输入不得先修改数据库')
  }
  pass('整本非法 JSON/类型/拍点 ID 可见 422 且不写库')

  const cleared = await payload()
  Object.assign(cleared.flatMap((s) => s.shots).find((s) => s.id === firstId), { characterPresence: [], relations: [], factBindings: [], scriptBeatIds: [] })
  assert(!save(cleared).error)
  assert.deepEqual(JSON.parse(stored(firstId).character_presence_json), [])
  assert.deepEqual(JSON.parse(stored(firstId).shot_relations_json), [])
  assert.deepEqual(JSON.parse(stored(firstId).shot_fact_bindings_json), [])
  assert.deepEqual(bound(firstId), [], '显式 [] 不能被旧 scriptSpan 重新绑定')
  pass('整本显式 [] 清空三列与绑定，不回退旧 span')

  const factsApi = await import('../ai/scriptBeatFacts.js')
  const maintenance = await import('../ai/storyboardMaintenance.js')
  const { canInheritWorldState } = await import('../ai/postHooks.js')
  const { englishSourceFp, shotEnglishStale } = await import('../ai/shotEnglish.js')
  const adjacent = query('SELECT s.* FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id WHERE ss.episode_id = ? ORDER BY s.start_time, s.id LIMIT 2', [episode.id])
  assert.equal(adjacent.length, 2, '刷新验证需要原 GET 下发的相邻两镜')
  const refreshColumns = ['characters', 'character_presence_json', 'scene_assets', 'camera_angle', 'camera_elevation', 'shot_type', 'transition_in', 'world_state_in', 'world_state_in_en', 'world_state_out', 'world_state_out_en', 'description_en', 'action_note_en', 'final_frame', 'english_source_fp']
  const patchRow = (id, fields) => execute(`UPDATE shots SET ${Object.keys(fields).map((key) => `${key} = ?`).join(', ')} WHERE id = ?`, [...Object.values(fields), id])
  const prepareFreshEnglish = (id) => {
    patchRow(id, { description_en: 'Prepared shot description.', action_note_en: 'Prepared shot action.', final_frame: 'The final frame.' })
    patchRow(id, { english_source_fp: englishSourceFp(stored(id)) })
    assert.equal(shotEnglishStale(stored(id)), false)
  }
  const priorOut = chars.slice(0, 2).map((c) => `@${c.name}：前镜已完成的状态`).join('；')
  const ownIn = chars.slice(0, 2).map((c) => `@${c.name}：当前机位开场状态`).join('；')
  const fullPresence = chars.slice(0, 2).map((c) => ({ name: c.name, mode: 'full' }))
  const common = { characters: JSON.stringify(chars.slice(0, 2).map((c) => c.name)), character_presence_json: JSON.stringify(fullPresence), scene_assets: JSON.stringify([assets[0].title]), camera_angle: '侧45度', camera_elevation: '', shot_type: '中景' }
  for (const [label, override, expected] of [
    ['明确完整承接', {}, true],
    ['硬切', { transition_in: 'cut' }, false],
    ['缺省转场', { transition_in: '' }, false],
    ['匹配切', { transition_in: '匹配切' }, false],
    ['视线匹配', { transition_in: '视线匹配' }, false],
    ['反打换机位', { camera_angle: '背面' }, false],
    ['俯仰变化', { camera_elevation: 'high' }, false],
    ['景别变化', { shot_type: '特写' }, false],
    ['全身改局部', { character_presence_json: JSON.stringify(fullPresence.map((entry, i) => i ? entry : { ...entry, mode: 'partial', parts: ['shoulder'], sameInstance: true })) }, false],
    ['全身改画外', { character_presence_json: JSON.stringify(fullPresence.map((entry, i) => i ? entry : { ...entry, mode: 'offscreen' })) }, false],
    ['空间未明确', { scene_assets: '[]' }, false],
    ['空间变化', { scene_assets: JSON.stringify(assets.map((asset) => asset.title).concat(assets.length > 1 ? [] : ['验证第二空间'])) }, false],
  ]) {
    const previous = { ...common, world_state_out: priorOut, world_state_out_en: 'The previous completed state.' }
    const current = { ...common, transition_in: '承接', world_state_in: ownIn, world_state_in_en: 'The current camera opening state.', ...override }
    assert.equal(canInheritWorldState(current, previous), expected, label)
    patchRow(adjacent[0].id, previous)
    patchRow(adjacent[1].id, current)
    prepareFreshEnglish(adjacent[0].id)
    prepareFreshEnglish(adjacent[1].id)
    maintenance.refreshWorldStateIn(episode.id)
    const actual = stored(adjacent[1].id)
    assert.equal(actual.world_state_in, expected ? priorOut : ownIn, `${label} 中文开场`)
    assert.equal(actual.world_state_in_en, expected ? previous.world_state_out_en : current.world_state_in_en, `${label} 英文开场`)
    assert.equal(shotEnglishStale(actual), false, `${label} 确定性维护不制造假 stale`)
  }
  if (chars.length > 1) {
    const immediateOut = `@${chars[0].name}：前镜最新末态`
    patchRow(adjacent[0].id, { ...common, world_state_in: `@${chars[1].name}：更早的旧姿态`, world_state_out: immediateOut, world_state_out_en: 'The latest single character state.' })
    patchRow(adjacent[1].id, { ...common, transition_in: '承接', world_state_in: ownIn, world_state_in_en: 'The current camera opening state.' })
    prepareFreshEnglish(adjacent[0].id)
    prepareFreshEnglish(adjacent[1].id)
    maintenance.refreshWorldStateIn(episode.id)
    assert.equal(stored(adjacent[1].id).world_state_in, immediateOut, '缺人登记不得从更早状态重建旧姿态')
    assert.equal(stored(adjacent[1].id).world_state_in_en, 'The latest single character state.')
  }
  patchRow(adjacent[0].id, { ...common, world_state_out: priorOut, world_state_out_en: 'The old translated result.' })
  patchRow(adjacent[1].id, { ...common, transition_in: '承接', world_state_in: ownIn, world_state_in_en: 'The current camera opening state.' })
  prepareFreshEnglish(adjacent[0].id)
  prepareFreshEnglish(adjacent[1].id)
  patchRow(adjacent[0].id, { world_state_out: `${priorOut}（改后的新中文源）` })
  assert.equal(shotEnglishStale(stored(adjacent[0].id)), true)
  maintenance.refreshWorldStateIn(episode.id)
  assert.equal(stored(adjacent[1].id).world_state_in_en, '', '不能继承旧中文源的非空英文')
  assert.equal(stored(adjacent[1].id).english_source_fp, '', '前镜 stale 的派生不伪造新鲜指纹')
  assert.equal(shotEnglishStale(stored(adjacent[1].id)), true)
  for (const row of adjacent) patchRow(row.id, Object.fromEntries(refreshColumns.map((key) => [key, row[key]])))
  pass('完整承接才派生；切换/可见性变化保当前开场，缺人不补历史姿态')
  pass('同源英文派生续写指纹；前镜 stale 清英文并保持待同步')

  const standaloneVersionCount = queryOne('SELECT COUNT(*) AS n FROM shot_versions WHERE shot_id = ?', [firstId]).n
  maintenance.withShotVersionSnapshot(firstId, episode.id, 'verification_binding', 'manual', () => {
    factsApi.syncShotBeatBindings(episode.id, [{ shotId: firstId, stableKey: scene.stable_key, beatIds: [sceneBeats[0].id] }])
  })
  assert(queryOne('SELECT COUNT(*) AS n FROM shot_versions WHERE shot_id = ?', [firstId]).n > standaloneVersionCount)
  const standaloneVersion = queryOne('SELECT snapshot FROM shot_versions WHERE shot_id = ? ORDER BY id DESC LIMIT 1', [firstId])
  assert.deepEqual(JSON.parse(standaloneVersion.snapshot).scriptBeatIds, [])
  factsApi.syncShotBeatBindings(episode.id, [{ shotId: firstId, stableKey: scene.stable_key, beatIds: [] }])
  pass('快照包装器识别仅绑定变更并保存原拍点')

  const update = (body) => call('put', '/:id/shots/:shotId', { shotId: String(firstId) }, body)
  const put = await update({ characterPresence: presence, relations, factBindings: facts, scriptBeatIds: [sceneBeats[0].id] })
  assert.equal(put.status, 200)
  for (const [camel, column] of [['characterPresence', 'character_presence_json'], ['relations', 'shot_relations_json'], ['factBindings', 'shot_fact_bindings_json']]) {
    const primaryClear = await update({ [column]: null, [camel]: '{}' })
    assert.equal(primaryClear.status, 200, `${column}=null 的选择与落库必须一致，不能让未选中的非法同名值进入 SQL`)
    assert.equal(stored(firstId)[column], '[]', '显式提交 null 沿整本保存口径清空，只有 undefined 保旧')
    const primaryInvalid = await update({ [column]: '{', [camel]: [] })
    assert.equal(primaryInvalid.status, 422, `${column} 非法时不能由另一同名字段绕过校验`)
    assert.equal(stored(firstId)[column], '[]')
  }
  pass('单镜语义同名字段校验和 SQL 选择一致')
  assert.equal((await update({ characterPresence: presence, relations, factBindings: facts })).status, 200)
  const stateBefore = stored(firstId)
  const stateVersionBefore = queryOne('SELECT COUNT(*) AS n FROM shot_versions WHERE shot_id = ?', [firstId]).n
  const editedOpening = `${stateBefore.world_state_in || ''}（用户编辑的当前镜开场）`
  assert.equal((await update({ worldStateIn: editedOpening })).status, 200)
  assert.equal(stored(firstId).world_state_in, editedOpening)
  assert(queryOne('SELECT COUNT(*) AS n FROM shot_versions WHERE shot_id = ?', [firstId]).n > stateVersionBefore,
    '仅编辑进镜中文态也必须形成可恢复版本')
  const openingSnapshot = queryOne('SELECT snapshot FROM shot_versions WHERE shot_id = ? ORDER BY id DESC LIMIT 1', [firstId])
  assert.equal(JSON.parse(openingSnapshot.snapshot).world_state_in, stateBefore.world_state_in)
  pass('仅改进镜中文态也记录原状态版本')
  const versionBefore = queryOne('SELECT MAX(id) AS id FROM shot_versions WHERE shot_id = ?', [firstId]).id
  const putKeep = await update({ cameraAngle: stored(firstId).camera_angle })
  assert.equal(putKeep.status, 200)
  assert.deepEqual(bound(firstId), [sceneBeats[0].id])
  assert.deepEqual(JSON.parse(stored(firstId).character_presence_json), presence)
  for (const [field, value] of [['characterPresence', '{'], ['relations', {}], ['factBindings', '['], ['scriptBeatIds', [true]]]) {
    const before = plain(stored(firstId))
    const result = await update({ [field]: value })
    assert.equal(result.status, 422, `单镜 ${field} 非法输入应拒绝`)
    assert.deepEqual(plain(stored(firstId)), before)
  }
  pass('单镜 PUT 的缺省保留与非法输入拒绝')

  const rebind = await update({ scriptSpan: sceneBeats[1].source_text })
  assert.equal(rebind.status, 200)
  assert.deepEqual(bound(firstId), [sceneBeats[1].id], '改 span 未带 ID 时重绑当前真实拍点')
  const version = queryOne('SELECT * FROM shot_versions WHERE shot_id = ? AND id > ? ORDER BY id DESC LIMIT 1', [firstId, versionBefore])
  assert(version, 'span/绑定变更应创建旧版本快照')
  const snapshot = JSON.parse(version.snapshot)
  assert.deepEqual(snapshot.scriptBeatIds, [sceneBeats[0].id])
  const restored = await call('post', '/:id/shots/:shotId/versions/:versionId/restore', { shotId: String(firstId), versionId: String(version.id) })
  assert.equal(restored.status, 200)
  assert.deepEqual(bound(firstId), [sceneBeats[0].id])
  assert.deepEqual(JSON.parse(stored(firstId).character_presence_json), presence)
  assert.deepEqual(JSON.parse(stored(firstId).shot_relations_json), relations)
  assert.deepEqual(JSON.parse(stored(firstId).shot_fact_bindings_json), facts)
  pass('改 span 重绑，版本快照与恢复同步语义和拍点')

  const bindingOnlyVersion = queryOne('SELECT COUNT(*) AS n FROM shot_versions WHERE shot_id = ?', [firstId]).n
  assert.equal((await update({ scriptBeatIds: [] })).status, 200)
  assert.deepEqual(bound(firstId), [])
  assert(queryOne('SELECT COUNT(*) AS n FROM shot_versions WHERE shot_id = ?', [firstId]).n > bindingOnlyVersion, '仅改拍点绑定也要可撤销')
  pass('仅改拍点绑定也形成版本；显式 [] 单镜清空')

  assert.deepEqual(factsApi.resolveShotBeatIds({ beatRows: beatShape, stableKey: scene.stable_key, scriptSpan: sceneBeats[0].source_text, beatIds: [] }), [])
  const otherBeat = beats.find((b) => b.stable_key !== scene.stable_key)
  if (otherBeat) assert.deepEqual(factsApi.resolveShotBeatIds({ beatRows: beatShape, stableKey: scene.stable_key, scriptSpan: sceneBeats[0].source_text, beatIds: [otherBeat.id] }), [])
  transaction(() => factsApi.syncShotBeatBindings(episode.id, [{ shotId: firstId, stableKey: scene.stable_key, beatIds: [sceneBeats[0].id] }]))
  assert.throws(() => factsApi.syncShotBeatBindings(episode.id, [{ shotId: firstId, stableKey: scene.stable_key, beatIds: [true] }]), /scriptBeatIds/)
  assert.deepEqual(bound(firstId), [sceneBeats[0].id], '非法 ID 不能先删绑定')
  const foreignEpisode = queryOne('SELECT id FROM episodes WHERE id <> ? LIMIT 1', [episode.id])
  if (foreignEpisode) {
    factsApi.syncShotBeatBindings(foreignEpisode.id, [{ shotId: firstId, stableKey: scene.stable_key, beatIds: [] }])
    assert.deepEqual(bound(firstId), [sceneBeats[0].id], '错集调用不能清掉陌生镜绑定')
  }
  pass('绑定解析区分缺省/清空，隔离跨场/跨集与非法输入')
  // 时长回归必须走原 GET/store 载荷与真实 SQL，不能只测纯函数。
  const timingPayload = await payload()
  const targetScene = timingPayload[timingPayload.length - 1]
  const shape = targetScene.shots[0]
  const pairShots = [0, 1].map((index) => ({ ...shape, id: null, shotUid: randomUUID(), shot_uid: '',
    shotNumber: String(targetScene.sceneNumber || timingPayload.length) + '-' + (targetScene.shots.length + index + 1),
    duration: 2, dialogue: [], actionNote: 'At 0s 观察环境。', locked: false,
    storyboardUrl: '', frameUrl: '', blockingUrl: '', videoUrl: '', videoGenerated: false }))
  targetScene.shots.push(...pairShots)
  targetScene.segments = [] // 由真实保存入口按已有 uid 还原原段，两条新 uid 自成一个新段。
  const timingShots = timingPayload.flatMap((s) => s.shots)
  let clock = 0
  for (const shot of timingShots) {
    const delta = clock - shot.startTime
    shot.dialogue = parseDialogue(shot.dialogue).map((line) => ({ ...line, startTime: line.startTime + delta, endTime: line.endTime + delta }))
    shot.startTime = clock
    shot.endTime = clock + shot.duration
    clock = shot.endTime
  }
  const timedSave = await call('post', '/:id/storyboard', { id: episode.id }, { storyboardScenes: timingPayload })
  assert.equal(timedSave.status, 200, timedSave.body.error)
  const persistedPair = pairShots.map((shot) => queryOne('SELECT * FROM shots WHERE shot_uid = ?', [shot.shotUid]))
  assert(persistedPair.every(Boolean), '测试镜必须真正写入副本')
  assert.equal(persistedPair[0].duration, 2)
  assert.equal(persistedPair[1].duration, 2)
  assert.equal(persistedPair[0].segment_id, persistedPair[1].segment_id)
  assert.equal(queryOne('SELECT duration FROM segments WHERE id = ?', [persistedPair[0].segment_id]).duration, 4)
  pass('真实 UI 字段形状的新增2+2秒测试镜：保存末端保持4秒段，原台词未删除')

  const timingId = persistedPair[0].id
  const timingRow = queryOne('SELECT * FROM shots WHERE id = ?', [timingId])
  const text = '好'.repeat(Math.floor(config.storyboard.speechRateMaxCharsPerSec * 2) + 1)
  const timedEdit = await call('put', '/:id/shots/:shotId', { id: episode.id, shotId: timingId },
    { dialogue: [{ character: chars[0].name, text, tone: '', startTime: timingRow.start_time, endTime: timingRow.start_time + 1, offscreen: true }] })
  assert.equal(timedEdit.status, 200)
  const writtenLine = parseDialogue(queryOne('SELECT dialogue FROM shots WHERE id = ?', [timingId]).dialogue)[0]
  assert(writtenLine.endTime > timingRow.end_time, 'PUT 应同源重算完整台词占用，不截成传入的1秒假窗口')
  await call('put', '/:id/shots/:shotId', { id: episode.id, shotId: timingId }, { locked: 1 })
  const blockedDuration = await call('put', '/:id/shots/:shotId', { id: episode.id, shotId: timingId }, { duration: 4 })
  assert.equal(blockedDuration.status, 409)
  const { applyContractScan } = await import('../routes/storyboardScan.js')
  const scan = applyContractScan(episode.id)
  const lockedIssue = scan.issues.find((issue) => issue.shotNumber === timingRow.shot_number)
  assert(lockedIssue?.errors.some((issue) => issue.code === 'DIALOGUE_END_OUTSIDE_SHOT'))
  assert(lockedIssue?.warnings.some((issue) => issue.code === 'DIALOGUE_FAST_SPEECH'), '锁定镜的警告必须继续显示')
  assert.equal(queryOne('SELECT duration FROM shots WHERE id = ?', [timingId]).duration, 2)
  pass('PUT 台词完整估时、锁定时长保护与扫描错误/警告可见')
  await call('put', '/:id/shots/:shotId', { id: episode.id, shotId: timingId }, { locked: 0 })
  const timingVersion = queryOne('SELECT id FROM shot_versions WHERE shot_id = ? ORDER BY id DESC LIMIT 1', [timingId])
  assert(timingVersion, '台词更新前的2秒镜必须保留历史版本')
  const restoredTiming = await call('post', '/:id/shots/:shotId/versions/:versionId/restore', { id: episode.id, shotId: timingId, versionId: timingVersion.id })
  assert.equal(restoredTiming.status, 200, restoredTiming.body.error)
  const restoredTimingRow = queryOne('SELECT * FROM shots WHERE id = ?', [timingId])
  assert.equal(restoredTimingRow.duration, 2)
  assert.equal(queryOne('SELECT duration FROM segments WHERE id = ?', [restoredTimingRow.segment_id]).duration, 4)
  pass('真实短镜版本恢复后保留2秒，段表仍为4秒')
  const timingPut = (body) => call('put', '/:id/shots/:shotId', { shotId: timingId }, body)
  const actionNote = `@${chars[0].name}观察环境，完成后视线停留。`
  const dialogue = [{ character: chars[0].name, text: '好', tone: '', pauseSeconds: 0 }]
  const plan = { version: 1, source: timingSource({ actionNote }, dialogue), tailHoldSeconds: 1, tailReason: '看清反应', events: [
    { id: 'action', kind: 'action', phase: 'execution', after: [], offsetSeconds: 0, durationSeconds: 2, minimumSeconds: 1, maximumSeconds: 3, reason: '看清观察过程' },
    { id: 'speech', kind: 'dialogue', dialogueIndex: 0, after: [], offsetSeconds: 0, reason: '边观察边回答' },
  ] }
  const preview = await call('post', '/:id/shots/:shotId/timing-preview', { shotId: timingId }, { actionNote, dialogue, timingPlan: plan })
  assert.equal(preview.status, 200)
  assert.equal(preview.body.advice.duration, 3)
  assert.equal((await timingPut({ timingPlan: plan, actionNote, dialogue })).status, 200)
  const plannedRow = stored(timingId)
  assert.equal(plannedRow.duration, 3)
  assert.equal(parseDialogue(plannedRow.dialogue)[0].startTime, plannedRow.start_time)
  assert.equal(shotTimingEvaluation(plannedRow).errors.length, 0)
  const timingRoundTrip = await payload()
  const payloadShot = timingRoundTrip.flatMap((s) => s.shots).find((s) => s.id === timingId)
  assert.deepEqual(payloadShot.timingPlan, plan)
  const plannedSave = save(timingRoundTrip)
  assert(!plannedSave.error, plannedSave.body?.error)
  assert.deepEqual(JSON.parse(stored(timingId).timing_plan_json), plan)
  pass('时间计划经实际预览/PUT/GET/store/整本保存到末端，旧镜不补轨')
  assert.equal((await timingPut({ duration: 8 })).status, 422)
  assert.equal((await timingPut({ dialogue: [{ ...dialogue[0], text: '改了原句' }] })).status, 422)
  const sequential = structuredClone(plan)
  sequential.events[1].after = ['action']
  sequential.events[1].reason = '观察完成后回答'
  const derived = applyShotTimingPlan({ ...plannedRow, timingPlan: sequential, duration: undefined, end_time: undefined,
    dialogue: parseDialogue(plannedRow.dialogue).map(({ startTime, endTime, ...d }) => d) })
  assert(derived.duration > plannedRow.duration)
  assert.equal((await timingPut({ timingPlan: sequential })).status, 200)
  assert.equal(stored(timingId).duration, derived.duration)
  const planVersion = queryOne('SELECT id FROM shot_versions WHERE shot_id = ? ORDER BY id DESC LIMIT 1', [timingId])
  const planRestore = await call('post', '/:id/shots/:shotId/versions/:versionId/restore', { shotId: timingId, versionId: planVersion.id })
  assert.equal(planRestore.status, 200, planRestore.body.error)
  assert.equal(stored(timingId).duration, 3)
  assert.deepEqual(JSON.parse(stored(timingId).timing_plan_json), plan)
  assert.equal(parseDialogue(stored(timingId).dialogue)[0].startTime, stored(timingId).start_time)
  pass('串行/并行占用不同，拒绝冲突与旧源，版本恢复同版时间与台词')
  const invalidPlan = structuredClone(plan)
  invalidPlan.events[0].after = ['speech']; invalidPlan.events[1].after = ['action']
  assert.equal((await timingPut({ timingPlan: invalidPlan })).status, 422)
  const outOfCapacity = structuredClone(plan); outOfCapacity.events[0].durationSeconds = config.storyboard.durationMax + 1; outOfCapacity.events[0].maximumSeconds = null
  assert.equal((await timingPut({ timingPlan: outOfCapacity })).status, 422)
  assert.equal((await timingPut({ humanVoice: '观察时短促呼吸' })).status, 200)
  assert.equal(stored(timingId).human_voice, '观察时短促呼吸')
  assert.equal((await timingPut({ humanVoice: '' })).status, 200)
  assert.equal(stored(timingId).human_voice, '')
  assert.equal((await timingPut({ timingPlan: null })).status, 200)
  assert.equal(stored(timingId).timing_plan_json, '')
  pass('循环/超能力计划拒写；人声明确清空及退出计划均可保存')
  {
    const source = await payload()
    const preview = buildStoryboardPreview(source)
    const live = source.flatMap((s) => s.shots).find((s) => s.id === timingId)
    assert.equal(storyboardPreviewAt(preview, live.startTime).shot.id, timingId)
    assert.notEqual(storyboardPreviewAt(preview, live.endTime).shot?.id, timingId)
    assert.equal(storyboardPreviewAt(preview, live.startTime).dialogue.length, parseDialogue(live.dialogue).length)
    const gap = buildStoryboardPreview([{ shots: [{ ...live, startTime: 2, endTime: 2 + live.duration }] }])
    assert.equal(storyboardPreviewAt(gap, 1).shot, null)
    pass('原 GET/store 数据按真实切点预演，台词窗口与时间轴间隙不隐藏')
    assert.equal((await timingPut({ duration: 4 })).status, 200)
    assert.equal((await call('put', '/:id/shots/:shotId', { shotId: persistedPair[1].id }, { duration: 4 })).status, 200)
    const split = await call('post', '/:id/segments/:segmentId/split', { segmentId: stored(timingId).segment_id }, { shotId: persistedPair[1].id })
    assert.equal(split.status, 200, split.body.error)
    const alertsBefore = queryOne('SELECT COUNT(*) AS n FROM system_alerts').n
    const suggestions = await call('post', '/:id/segment-assembly-preview', {}, {})
    assert.equal(suggestions.status, 200)
    assert.equal(queryOne('SELECT COUNT(*) AS n FROM system_alerts').n, alertsBefore, '组合预览不得写告警或数据')
    const candidate = suggestions.body.candidates.find((c) => c.segmentId === stored(timingId).segment_id)
    assert(candidate?.ok, candidate?.errors.join('；'))
    assert.equal(candidate.duration, 8)
    const merged = await call('post', '/:id/segments/:segmentId/merge-next', { segmentId: candidate.segmentId })
    assert.equal(merged.status, 200, merged.body.error)
    assert.equal(stored(timingId).segment_id, stored(persistedPair[1].id).segment_id)
    assert.equal(queryOne('SELECT duration FROM segments WHERE id = ?', [stored(timingId).segment_id]).duration, 8)
    pass('实际拆段/组合预览/合段 SQL：切点不变、段总长同源且预览无写入')
    const segId = stored(timingId).segment_id
    const { segmentContentFpById } = await import('../ai/shared.js')
    // 仅副本中的机制夹具；不是生成视频或视觉验收。
    execute("UPDATE segments SET video_url = ?, video_generated = 1, video_content_fp = ?, video_refs_json = '[]', qc_status = 'pass' WHERE id = ?", ['verification-only:artifact-a', segmentContentFpById(segId), segId])
    const getReview = () => call('get', '/:id/segments/:segmentId/video-review', { segmentId: segId })
    const pending = (await getReview()).body.review
    assert.equal(pending.status, 'pending')
    const accept = await call('post', '/:id/segments/:segmentId/video-review', { segmentId: segId }, { fingerprint: pending.fingerprint, status: 'accepted', notes: '仅验机制' })
    assert.equal(accept.status, 200, accept.body.error)
    assert.equal((await getReview()).body.review.status, 'accepted')
    const afterAccept = await get()
    const acceptedUi = store.mapStoryboardScenes(afterAccept.body.storyboardScenes).flatMap((s) => s.shots).find((s) => s.id === timingId)
    assert.equal(acceptedUi.videoReviewStatus, 'accepted')
    const acceptedDialogue = stored(timingId).dialogue
    const pendingJob = () => {
      const id = randomUUID()
      execute('INSERT INTO video_jobs (id, episode_id, shot_id, segment_id, status) VALUES (?, ?, ?, ?, ?)', [id, episode.id, timingId, segId, 'running'])
      return id
    }
    const jobStatus = (id) => queryOne('SELECT status FROM video_jobs WHERE id = ?', [id]).status
    const angleJob = pendingJob()
    const reorderedDialogue = parseDialogue(acceptedDialogue).map((line) => Object.fromEntries(Object.entries(line).reverse()))
    assert.equal((await timingPut({ dialogue: reorderedDialogue })).status, 200)
    assert.equal(stored(timingId).dialogue, acceptedDialogue, '台词与窗口相同应保留原 JSON')
    assert.equal((await getReview()).body.review.status, 'accepted', '键顺序变化不能作废接受记录')
    assert.equal(jobStatus(angleJob), 'running', '同义台词保存不能取消当前输入的任务')
    const oldAngle = stored(timingId).camera_angle
    const oldVersionCount = queryOne('SELECT COUNT(*) AS n FROM shot_versions WHERE shot_id = ?', [timingId]).n
    assert.equal((await timingPut({ cameraAngle: oldAngle === '侧面' ? '正面' : '侧面' })).status, 200)
    assert.equal(jobStatus(angleJob), 'cancelled', '机位变更必须通过实际 SQL 取消旧输入任务')
    const changed = (await getReview()).body.review
    assert.equal(changed.status, 'needs_review')
    assert.equal(changed.videoUrl, pending.videoUrl, '输入变化后保留旧片供实际复核')
    assert.equal(changed.canAccept, false, '旧片不匹配当前分镜时不能重新接受为正式版本')
    assert.notEqual(changed.fingerprint, pending.fingerprint)
    assert.equal((await call('post', '/:id/segments/:segmentId/video-review', { segmentId: segId }, { fingerprint: pending.fingerprint, status: 'accepted' })).status, 409)
    assert(queryOne('SELECT COUNT(*) AS n FROM shot_versions WHERE shot_id = ?', [timingId]).n > oldVersionCount)
    const version = queryOne('SELECT id FROM shot_versions WHERE shot_id = ? ORDER BY id DESC LIMIT 1', [timingId])
    assert.equal((await call('post', '/:id/shots/:shotId/versions/:versionId/restore', { shotId: timingId, versionId: version.id })).status, 200)
    const restored = (await getReview()).body.review
    assert.equal(restored.status, 'accepted', '恢复同一输入和产物应重新匹配原接受记录')
    const previousDescription = stored(timingId).description
    assert.equal((await timingPut({ description: previousDescription + '（副本内容变更验证）' })).status, 200)
    const changedContent = (await getReview()).body.review
    assert.equal(changedContent.status, 'needs_review')
    assert.equal(changedContent.videoUrl, pending.videoUrl)
    assert.equal((await call('post', '/:id/segments/:segmentId/video-review', { segmentId: segId }, { fingerprint: changedContent.fingerprint, status: 'accepted' })).status, 409)
    assert.equal((await timingPut({ description: previousDescription })).status, 200)
    assert.equal((await getReview()).body.review.status, 'accepted')
    execute('UPDATE segments SET video_url = ? WHERE id = ?', ['verification-only:artifact-b', segId])
    const replaced = (await getReview()).body.review
    assert.equal(replaced.status, 'pending', '新产物不能沿用旧视频的接受记录')
    assert.equal((await call('post', '/:id/segments/:segmentId/video-review', { segmentId: segId }, { fingerprint: restored.fingerprint, status: 'accepted' })).status, 409)
    execute('UPDATE segments SET video_url = ? WHERE id = ?', [pending.videoUrl, segId])
    assert.equal((await call('post', '/:id/segments/:segmentId/video-review', { segmentId: segId }, { fingerprint: restored.fingerprint, status: 'rejected', notes: '待修复夹具' })).status, 200)
    pass('实际接受记录落库/GET/UI映射，输入变化待复核，旧指纹拒写及同版恢复')
    const postRoutes = await loadRoutes('routes/generate-post.js')
    const compose = postRoutes.router.stack.find((l) => l.route?.path === '/video/compose').route.stack[0].handle
    let composeStatus = 200, composeResult
    await compose({ body: { episodeId: episode.id, allowPartial: true } }, { status(n) { composeStatus = n; return this }, json(v) { composeResult = plain(v); return this } })
    assert.equal(composeStatus, 409)
    assert(composeResult.qualityAlerts.some((a) => a.source === 'video-review'))
    pass('实际合成门阻止未接受或需修复版本，未调用 FFmpeg 或模型')
    const humanVoiceJob = pendingJob()
    const changedPayload = await payload()
    changedPayload.flatMap((s) => s.shots).find((s) => s.id === timingId).humanVoice = '副本核对用短促呼吸'
    assert(!save(changedPayload).error)
    assert.equal(jobStatus(humanVoiceJob), 'cancelled', '整本保存的人声变更必须取消旧输入任务')
    const soundJob = pendingJob()
    assert.equal((await call('put', '/:id/segments/:segmentId', { segmentId: segId }, { overallSoundscape: '副本核对用环境声' })).status, 200)
    assert.equal(jobStatus(soundJob), 'cancelled', '段级声音编辑必须取消旧输入任务')
    const saveSoundJob = pendingJob()
    const changedSoundPayload = await payload()
    for (const scenePayload of changedSoundPayload) {
      const segmentPayload = scenePayload.segments?.find((s) => s.id === segId)
      if (segmentPayload) segmentPayload.overallSoundscape = '副本整本保存后的环境声'
    }
    assert(!save(changedSoundPayload).error)
    assert.equal(jobStatus(saveSoundJob), 'cancelled', '整本保存的段级声音变更必须取消旧输入任务')
    pass('实际任务取消 SQL 覆盖同义保存、机位、整本人声及两条段声景编辑路径')
  }
  assert(syncScheduled > 0, '原 GET/保存应经过被禁止收费的同步入口')
  console.log(`\n${passed.length} 组通过；实际 SQL 全在 DB_PATH 副本，英文同步已替换，零模型调用。`)
} finally {
  db?.close()
  // 仅清理本次创建且已经校验在 generated 内的副本，不操作历史被保留目录。
  assert(work.startsWith(generated + path.sep))
  fs.rmSync(work, { recursive: true, force: true })
}
