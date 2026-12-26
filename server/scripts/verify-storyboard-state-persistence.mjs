// 本次真实9镜的状态读写回归；只在含WAL/SHM的副本执行原GET/store/保存/PUT/恢复。
// 用法 node server/scripts/verify-storyboard-state-persistence.mjs generated/<audit>/source.json [--source-db generated/<backup>/data.db] [--prompt-route-only]
// 手工设置的结构只用于检验读写机制，不冒充原始模型输出或成片质量。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parse } from '../../node_modules/@babel/parser/lib/index.js'
import { config } from '../config.js'
import { parseDialogue } from '../ai/dialogue.js'
import { timingSource } from '../../shared/storyboardTiming.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const generated = path.join(root, 'generated')
const sourceSnapshot = path.resolve(process.argv[2] || '')
assert(process.argv[2] && sourceSnapshot.startsWith(generated + path.sep), '须指定generated内真实审核快照')
const snapshot = JSON.parse(fs.readFileSync(sourceSnapshot, 'utf8'))
assert(snapshot.episode?.id && snapshot.shots?.length && snapshot.segments?.length, '真实镜、段样本不能为空')
fs.mkdirSync(generated, { recursive: true })
const databaseArg = process.argv.indexOf('--source-db')
if (databaseArg >= 0) assert(process.argv[databaseArg + 1], '--source-db需要显式数据库文件路径')
const sourcePath = path.resolve(databaseArg >= 0 ? process.argv[databaseArg + 1] : config.db.path)
assert(fs.existsSync(sourcePath), '输入数据库必须是现有真实数据，不能新建空库')
const promptRouteOnly = process.argv.includes('--prompt-route-only')
const work = fs.mkdtempSync(path.join(generated, 'storyboard-state-persistence-'))
const copyPath = path.join(work, 'data.db')
for (const suffix of ['', '-wal', '-shm']) if (fs.existsSync(sourcePath + suffix)) fs.copyFileSync(sourcePath + suffix, copyPath + suffix)
process.env.DB_PATH = copyPath; config.db.path = copyPath
const quiet = { log() {}, warn() {}, error() {} }
const forbidden = () => { throw new Error('干跑禁止模型、网络、素材文件回收') }
let syncScheduled = 0, db
const passed = []
const pass = (name) => { passed.push(name); console.log('[PASS] ' + name) }
try {
  const database = await import('../db.js')
  db = database.getDB()
  assert.equal(path.resolve(db.name), copyPath)
  const { query, queryOne, execute } = database
  await import('../engines/index.js')
  const { englishSourceFp, shotEnglishStale } = await import('../ai/shotEnglish.js')
  const { sourceFingerprint } = await import('../ai/videoSemantics.js')
  const episode = queryOne('SELECT * FROM episodes WHERE id = ?', [snapshot.episode.id])
  assert(episode && episode.script_content === snapshot.episode.script_content, '快照剧本必须匹配副本中的真实目标集')
  const originalRows = query('SELECT s.* FROM shots s JOIN storyboard_scenes ss ON ss.id=s.storyboard_scene_id WHERE ss.episode_id=? ORDER BY s.start_time,s.id', [episode.id])
  assert.deepEqual(originalRows.map((row) => row.id), snapshot.shots.map((row) => row.id), '不能拿另一集或空镜替代真实9镜')
  for (const row of originalRows) {
    const captured = snapshot.shots.find((shot) => shot.id === row.id)
    for (const key of ['description', 'action_note', 'characters', 'scene_assets', 'final_state_json']) {
      assert.equal(row[key], captured[key], '目标内容已变化，请使用新的真实审核快照，不复用旧结论')
    }
  }
  const chars = query('SELECT * FROM characters WHERE episode_id=? ORDER BY id', [episode.id])
  const props = query('SELECT * FROM props WHERE episode_id=? ORDER BY id', [episode.id])
  const assets = query('SELECT * FROM scenes WHERE episode_id=? ORDER BY scene_number', [episode.id])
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
    await handler(method, pattern)({ params: { id: String(episode.id), ...params }, body: plain(body), query: {} }, res)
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

  if (promptRouteOnly) {
    const actual = originalRows.find((row) => JSON.parse(row.initial_state_json || '[]').some((entry) => entry.supportRef))
    assert(actual?.segment_id, '新实际样本必须包含已确认supportRef的段内镜，不能用无结构镜代替')
    const directory = JSON.parse(queryOne('SELECT location_refs_json FROM storyboard_scenes WHERE id=?', [actual.storyboard_scene_id]).location_refs_json || '[]')
    const support = JSON.parse(actual.initial_state_json).find((entry) => entry.supportRef).supportRef
    assert(directory.some((ref) => ref.sourceSceneId === support.sourceSceneId && ref.localKey === support.localKey), '新样本真实支撑引用必须有完整目录')
    const { loadSegment, compileSegmentCard } = await import('../ai/compileSegment.js')
    const pack = loadSegment(actual.segment_id)
    assert(pack?.shots.length)
    assert(pack.shots.every((shot) => shot.location_refs_json), '实际编译SELECT不能漏目录')
    const compiled = await compileSegmentCard({ ...pack, params: { readOnly: true, precompile: true } })
    assert(compiled.effectivePrompt?.trim(), '必须使用真实段编译器得到非空英文，不能stub builder')
    execute('UPDATE segments SET compiled_prompt=?,prompt_compiled_at=CURRENT_TIMESTAMP WHERE id=?', [compiled.effectivePrompt, actual.segment_id])
    const promptView = await call('get', '/:id/shots/:shotId/video-prompt', { shotId: actual.id })
    assert.equal(promptView.status, 200, promptView.body?.error)
    assert.equal(promptView.body.error, '', '中文查看实际组装不得因漏目录或sceneRows而失败')
    assert(promptView.body.chinese?.trim(), '真实中文查看稿不能为空')
    assert.equal(promptView.body.english, compiled.effectivePrompt, '英文查看必须返回实际段编译稿')
    assert(promptView.body.english?.trim())
    assert.equal(promptView.body.hasEnglishSnapshot, true)
    pass('改后真实supportRef镜实际段编译与video-prompt路由返回非空中英、无错误')
    console.log(JSON.stringify({ checks: passed.length, actualUiShots: originalRows.length, actualPromptRoute: true,
      chineseChars: promptView.body.chinese.length, englishChars: promptView.body.english.length, paidCalls: 0, productionWrites: 0 }))
  } else {
  const initialPayload = await payload()
  assert.equal(initialPayload.flatMap((scene) => scene.shots).length, snapshot.shots.length)
  assert(!save(initialPayload).error, '未经改写的真实UI载荷应可无损回存')
  for (const before of originalRows) {
    const after = stored(before.id)
    assert.equal(after.description, before.description)
    assert.equal(after.action_note, before.action_note)
    assert.equal(after.initial_state_json, before.initial_state_json)
  }
  pass('按快照定位实际目标集，真实原始9镜GET/store/整本保存不虚构初态')
  const source = initialPayload[0]
  const first = source.shots[0], targetId = first.id
  const raw = stored(targetId)
  const originStates = JSON.parse(raw.final_state_json)
  assert(originStates.length && first.characters.length)
  const sceneAsset = assets.find((asset) => first.sceneAssets.includes(asset.title))
  assert(sceneAsset, '首镜需实际引用有效场景')
  const refs = [{ sourceSceneId: sceneAsset.id, localKey: 'persistence-support', labelZh: '副本验证支撑位置',
    labelEn: 'the registered supporting surface', evidence: String(sceneAsset.summary).slice(0, 16) }]
  const states = originStates.map((entry) => entry.side === 'offscreen' ? entry : { ...entry,
    supportRef: { sourceSceneId: sceneAsset.id, localKey: refs[0].localKey },
    ...(entry.posture === 'lying' ? { lyingPose: 'supine' } : {}), visibleParts: ['head', 'hands'] })
  source.locationRefs = refs
  Object.assign(first, { initialState: states, finalState: states, actionIntent: { subject: first.characters[0],
    action: '保持当前姿态并呼吸', target: '', causeSpan: '', stateChanges: [] } })
  const saved = save(initialPayload)
  assert(!saved.error, saved.body?.error)
  let current = stored(targetId)
  assert.deepEqual(JSON.parse(current.initial_state_json), states)
  assert.deepEqual(JSON.parse(current.final_state_json), states)
  assert(current.world_state_in_en.includes(refs[0].labelEn) && current.world_state_out_en.includes(refs[0].labelEn))
  const storedDirectory = JSON.parse(queryOne('SELECT location_refs_json FROM storyboard_scenes WHERE id=?', [current.storyboard_scene_id]).location_refs_json)
  assert(storedDirectory[0].sourceFingerprint)
  const roundTrip = await payload()
  assert.deepEqual(roundTrip[0].locationRefs, storedDirectory)
  const mapped = roundTrip.flatMap((scene) => scene.shots).find((shot) => shot.id === targetId)
  assert.deepEqual(mapped.initialState ?? JSON.parse(mapped.initialStateJson), states)
  assert(!save(roundTrip).error)
  assert.deepEqual(JSON.parse(stored(targetId).initial_state_json), states)
  pass('真实整本保存SQL与GET/store往返保留目录、初末结构和同构中英')
  const put = (body) => call('put', '/:id/shots/:shotId', { shotId: targetId }, body)
  const same = JSON.stringify(states)
  assert.equal((await put({ soundEffects: raw.sound_effects || '' })).status, 200)
  assert.equal(stored(targetId).initial_state_json, same)
  assert.equal((await put({ initialStateJson: '{broken' })).status, 422)
  assert.equal(stored(targetId).initial_state_json, same)
  pass('单镜PUT缺省保留与畸形初态拒写，不因保存丢字段')
  const originalPresence = JSON.parse(stored(targetId).character_presence_json)
  const contradictoryPresence = originalPresence.map((entry) => ({ ...entry, mode: 'offscreen' }))
  assert(originalPresence.some((entry) => entry.mode !== 'offscreen'), '使用真实画内在场声明核对双别名')
  const beforeDualAlias = queryOne('SELECT total_changes() AS n').n
  const dualAliasConflict = await put({ characterPresence: originalPresence, character_presence_json: JSON.stringify(contradictoryPresence) })
  assert.equal(dualAliasConflict.status, 422, dualAliasConflict.body?.error)
  assert(dualAliasConflict.body?.issues?.some((entry) => entry.code === 'STATE_PRESENCE_CONFLICT'))
  assert.equal(queryOne('SELECT total_changes() AS n').n, beforeDualAlias, 'SQL将采用的画外声明必须先过初末态校验，首笔写入前拒绝')
  assert.deepEqual(JSON.parse(stored(targetId).character_presence_json), originalPresence)
  const selectedValidAlias = await put({ characterPresence: contradictoryPresence, character_presence_json: JSON.stringify(originalPresence) })
  assert.equal(selectedValidAlias.status, 200, selectedValidAlias.body?.error)
  assert.deepEqual(JSON.parse(stored(targetId).character_presence_json), originalPresence, '反向双别名同样按既有蛇形优先，验证内容必须就是入库内容')
  const identicalAliases = await put({ characterPresence: originalPresence, character_presence_json: JSON.stringify(originalPresence) })
  assert.equal(identicalAliases.status, 200, identicalAliases.body?.error)
  const beforeSingleAlias = queryOne('SELECT total_changes() AS n').n
  const singleAliasConflict = await put({ character_presence_json: JSON.stringify(contradictoryPresence) })
  assert.equal(singleAliasConflict.status, 422, singleAliasConflict.body?.error)
  assert(singleAliasConflict.body?.issues?.some((entry) => entry.code === 'STATE_PRESENCE_CONFLICT'))
  assert.equal(queryOne('SELECT total_changes() AS n').n, beforeSingleAlias)
  const beforeMalformedAlias = queryOne('SELECT total_changes() AS n').n
  const malformedAlias = await put({ characterPresence: originalPresence, character_presence_json: '{broken' })
  assert.equal(malformedAlias.status, 422)
  assert.equal(malformedAlias.body?.code, 'SCRIPT_SEMANTICS_JSON_INVALID')
  assert.equal(queryOne('SELECT total_changes() AS n').n, beforeMalformedAlias)
  pass('真实PUT双别名预检与落库同选蛇形、矛盾状态或畸形拒写，同值及单别名兼容')

  const registeredProp = props.find((prop) => prop.name && prop.name_en)
  assert(registeredProp, '使用该集真实已注册道具核对holding')
  let unknownPropName = 'UnregisteredObjectForValidation'
  while (props.some((prop) => prop.name === unknownPropName)) unknownPropName += '_'
  const heldStates = (name) => states.map((entry) => entry.side === 'offscreen' ? entry : { ...entry, holding: name })
  const beforeInvalidHolding = queryOne('SELECT total_changes() AS n').n
  const invalidHolding = await put({ initialState: heldStates(unknownPropName), finalState: heldStates(unknownPropName) })
  assert.equal(invalidHolding.status, 422, invalidHolding.body?.error)
  assert(invalidHolding.body?.issues?.some((entry) => entry.code === 'STATE_HOLDING_INVALID'))
  assert.equal(queryOne('SELECT total_changes() AS n').n, beforeInvalidHolding, '未注册手持道具须在渲染/首笔SQL前拒绝')
  assert(!stored(targetId).world_state_in_en.includes(unknownPropName))
  const validHolding = await put({ initialState: heldStates(registeredProp.name), finalState: heldStates(registeredProp.name) })
  assert.equal(validHolding.status, 200, validHolding.body?.error)
  assert.equal(JSON.parse(stored(targetId).initial_state_json).find((entry) => entry.side !== 'offscreen').holding, registeredProp.name)
  assert(stored(targetId).world_state_in_en.includes(registeredProp.name_en))
  assert.equal((await put({ initialState: states, finalState: states })).status, 200)
  pass('真实PUT未注册holding无写入，合法道具保存且进入中英派生出口')
  const chineseOnlyDirectory = storedDirectory.map((ref) => ({ ...ref, labelZh: ref.labelZh + '（只改中文验证）' }))
  const beforeChineseOnlyChanges = queryOne('SELECT total_changes() AS n').n
  const beforeChineseOnlyDirectory = queryOne('SELECT location_refs_json FROM storyboard_scenes WHERE id=?', [stored(targetId).storyboard_scene_id]).location_refs_json
  const staleLabel = await put({ locationRefs: chineseOnlyDirectory })
  assert.equal(staleLabel.status, 422, staleLabel.body?.error)
  assert.equal(staleLabel.body?.code, 'LOCATION_LABEL_EN_STALE')
  assert.equal(queryOne('SELECT total_changes() AS n').n, beforeChineseOnlyChanges, '只改中文沿用旧英文必须在首笔SQL前拒绝')
  assert.equal(queryOne('SELECT location_refs_json FROM storyboard_scenes WHERE id=?', [stored(targetId).storyboard_scene_id]).location_refs_json, beforeChineseOnlyDirectory)
  pass('同key只改中文位置名沿用旧英文以422拒绝，数据库完全无写入')
  const renamedDirectory = storedDirectory.map((ref) => ({ ...ref, labelZh: '副本重命名的支撑位置', labelEn: 'the renamed registered supporting surface' }))
  const renameLocation = await put({ locationRefs: renamedDirectory })
  assert.equal(renameLocation.status, 200, renameLocation.body?.error)
  assert(stored(targetId).world_state_in_en.includes(renamedDirectory[0].labelEn), '同key目录标签编辑必须实际更新派生英文开场')
  assert(stored(targetId).world_state_out_en.includes(renamedDirectory[0].labelEn), '同key目录标签编辑必须实际更新派生英文末态')
  assert.equal((await put({ locationRefs: storedDirectory })).status, 200)
  pass('位置key不变而双语标签更新时，实际派生出口同步更新')

  const unknownParts = states.map((entry) => entry.side === 'offscreen' ? entry : { ...entry, visibleParts: ['head', 'unlisted_valid_part'] })
  assert.equal((await put({ initialState: unknownParts, finalState: unknownParts })).status, 200)
  assert.equal(JSON.parse(stored(targetId).initial_state_json)[0].visibleParts[1], 'unlisted_valid_part')
  const version = queryOne('SELECT id FROM shot_versions WHERE shot_id=? ORDER BY id DESC LIMIT 1', [targetId])
  assert(version)
  const restore = await call('post', '/:id/shots/:shotId/versions/:versionId/restore', { shotId: targetId, versionId: version.id })
  assert.equal(restore.status, 200, restore.body?.error)
  assert.deepEqual(JSON.parse(stored(targetId).initial_state_json), states)
  assert.deepEqual(JSON.parse(stored(targetId).final_state_json), states)
  pass('合法未列举部位不被UI读写抹掉，版本恢复初末结构同版')
  const replacementRef = { ...refs[0], localKey: 'persistence-replacement', labelZh: '副本另一支撑位置', labelEn: 'the other registered supporting surface' }
  const unrelatedRef = { ...refs[0], localKey: 'persistence-unrelated', labelZh: '相邻镜保留位置', labelEn: 'a separate registered location' }
  const replacementStates = states.map((entry) => entry.supportRef ? { ...entry, supportRef: { ...entry.supportRef, localKey: replacementRef.localKey } } : entry)
  const replaceDirectory = await put({ locationRefs: [replacementRef, unrelatedRef], initialState: replacementStates, finalState: replacementStates })
  assert.equal(replaceDirectory.status, 200, replaceDirectory.body?.error)
  const beforeDirectoryChange = queryOne('SELECT id FROM shot_versions WHERE shot_id=? ORDER BY id DESC LIMIT 1', [targetId])
  assert(beforeDirectoryChange)
  const restoreDirectory = await call('post', '/:id/shots/:shotId/versions/:versionId/restore', { shotId: targetId, versionId: beforeDirectoryChange.id })
  assert.equal(restoreDirectory.status, 200, restoreDirectory.body?.error)
  const directoryAfterRestore = JSON.parse(queryOne('SELECT location_refs_json FROM storyboard_scenes WHERE id=?', [stored(targetId).storyboard_scene_id]).location_refs_json)
  assert(directoryAfterRestore.some((ref) => ref.localKey === refs[0].localKey), '恢复旧镜所需引用必须找回，不能恢复出悬空supportRef')
  assert(directoryAfterRestore.some((ref) => ref.localKey === unrelatedRef.localKey && ref.labelEn === unrelatedRef.labelEn), '恢复单镜不得抹掉当前相邻镜使用的场级目录')
  pass('旧版本恢复补回所需目录且保留当前相邻引用，不产生悬空支撑')

  assert.equal((await put({ initialStateJson: '' })).status, 200)
  assert.equal(stored(targetId).initial_state_json, '')
  assert.equal((await put({ initialState: states })).status, 200)
  assert.deepEqual(JSON.parse(stored(targetId).initial_state_json), states)
  pass('显式清空可保存，恢复结构后重新同源渲染')
  current = stored(targetId)
  const beforeFp = sourceFingerprint(current)
  const changedStates = states.map((entry) => entry.side === 'offscreen' ? entry : { ...entry, lyingPose: entry.posture === 'lying' ? 'left_side' : undefined })
  const changed = await put({ initialState: changedStates, finalState: changedStates })
  assert.equal(changed.status, 200, changed.body?.error)
  assert.notEqual(sourceFingerprint(stored(targetId)), beforeFp)
  assert.equal((await put({ initialState: states, finalState: states })).status, 200)
  current = stored(targetId)
  execute('UPDATE shots SET english_source_fp=? WHERE id=?', [englishSourceFp(current), targetId])
  assert(!shotEnglishStale(stored(targetId)), '副本中显式设置fresh前置条件')
  const deterministic = states.map((entry) => entry.side === 'offscreen' ? entry : { ...entry, visibleParts: ['head', 'ears'] })
  const deterministicResult = await put({ initialState: deterministic, finalState: deterministic })
  assert.equal(deterministicResult.status, 200, deterministicResult.body?.error)
  assert(!shotEnglishStale(stored(targetId)), '仅确定性状态渲染需同笔续写英文源指纹')
  const beforeAdvancedText = stored(targetId)
  const advancedOpeningText = beforeAdvancedText.world_state_in + '；高级文本编辑后的开场补充。'
  const advancedOpening = await put({ worldStateIn: advancedOpeningText })
  assert.equal(advancedOpening.status, 200, advancedOpening.body?.error)
  assert.equal(stored(targetId).initial_state_json, '', '未带初态结构的高级开场文本改写必须退出初态结构通道')
  assert.equal(stored(targetId).world_state_in, advancedOpeningText)
  assert.equal(stored(targetId).final_state_json, beforeAdvancedText.final_state_json, '未改末态结构仍应保留')
  assert(shotEnglishStale(stored(targetId)), '保留的旧末态结构不得顺手把高级开场改写盖为英文fresh')
  const pendingResponse = await get()
  const pendingMapped = store.mapStoryboardScenes(pendingResponse.body.storyboardScenes).flatMap((scene) => scene.shots).find((shot) => shot.id === targetId)
  assert.equal(pendingMapped.englishPending, true, '实际GET/store应显示高级开场文本改写仍待英文同步')
  const structuredTextConflict = await put({ initialState: deterministic, worldStateIn: advancedOpeningText + '另一份不一致文本。' })
  assert.equal(structuredTextConflict.status, 200, structuredTextConflict.body?.error)
  assert.deepEqual(JSON.parse(stored(targetId).initial_state_json), deterministic)
  assert.equal(stored(targetId).world_state_in, beforeAdvancedText.world_state_in, '同时提交结构与矛盾自由文本时，只保存结构派生值')
  assert.equal(stored(targetId).world_state_in_en, beforeAdvancedText.world_state_in_en)
  pass('高级开场文本改写清初态并真实显示英文待同步，同次结构与文本冲突由结构派生')

  assert.equal((await put({ description: stored(targetId).description + ' 副本修改源文本。' })).status, 200)
  assert(shotEnglishStale(stored(targetId)), '自由中文内容变化不能把旧英文盖成新鲜')
  pass('实际语义指纹随结构变化，确定性渲染维护fresh而自由中文仍stale')

  // 仅改关联字段也必须重校结构，失败在首笔写入前结束。
  const changes = () => queryOne('SELECT total_changes() AS n').n
  let changesBefore = changes()
  const invalidCharacters = await put({ characters: [] })
  assert.equal(invalidCharacters.status, 422, invalidCharacters.body?.error)
  assert.equal(changes(), changesBefore, '仅改角色名单的冲突必须在SQL写入前拒绝')
  assert(JSON.parse(stored(targetId).characters).length)
  pass('单独改characters不能留下与初末结构矛盾的旧名单，拒绝无写入')

  const timingCurrent = stored(targetId)
  const timingLines = parseDialogue(timingCurrent.dialogue)
  const actor = first.characters[0]
  const actionNote = `@${actor}从已登记卧姿坐起，保持在同一支撑位置。`
  const timingEnd = states.map((entry) => entry.name === actor ? { ...entry, posture: 'seated', lyingPose: undefined } : entry)
  const timingPlan = { version: 1, source: timingSource({ actionNote }, timingLines), tailHoldSeconds: 0, events: [
    { id: 'state-execution', kind: 'action', phase: 'execution', durationSeconds: 2, after: [], offsetSeconds: 0,
      reason: '副本校验唯一状态变化依据', stateChanges: [{ name: actor, fields: ['posture'] }] },
    ...timingLines.map((line, dialogueIndex) => ({ id: 'state-dialogue-' + dialogueIndex, kind: 'dialogue', dialogueIndex,
      after: [], offsetSeconds: 0, reason: '保持原始台词' })),
  ] }
  const timingPut = await put({ actionNote, actionIntent: { subject: actor, action: '坐起', target: '', causeSpan: '', stateChanges: [] },
    initialState: states, finalState: timingEnd, timingPlan })
  assert.equal(timingPut.status, 200, timingPut.body?.error)
  const beforeClearTiming = stored(targetId).timing_plan_json
  assert(beforeClearTiming)
  changesBefore = changes()
  const clearOnlyTiming = await put({ timingPlan: null })
  assert.equal(clearOnlyTiming.status, 422, clearOnlyTiming.body?.error)
  assert.equal(changes(), changesBefore, '撤销唯一变化依据必须在SQL写入前拒绝')
  assert.equal(stored(targetId).timing_plan_json, beforeClearTiming)
  const exitTiming = await put({ timingPlan: null, initialState: states, finalState: states, actionNote: raw.action_note,
    duration: raw.duration, actionIntent: { subject: actor, action: '保持姿态', target: '', causeSpan: '', stateChanges: [] } })
  assert.equal(exitTiming.status, 200, exitTiming.body?.error)
  pass('时间事件是唯一stateChanges依据时，单独清空timingPlan不能逃过校验')

  // 从实际镜行找到已挂载的遮挡道具，验证Set形态已注册道具可真实PUT。
  const coverOriginal = [...snapshot.shots].reverse().find((shot) => JSON.parse(shot.prop_assets || '[]').some((name) => props.some((prop) => prop.name === name)))
  assert(coverOriginal, '需要实际已引用道具的镜头')
  const coverCurrent = stored(coverOriginal.id)
  const coverProp = props.find((prop) => JSON.parse(coverCurrent.prop_assets || '[]').includes(prop.name))
  assert(coverProp?.name_en)
  const coverPresence = JSON.parse(coverCurrent.character_presence_json || '[]')
  const coverStates = JSON.parse(coverCurrent.final_state_json).map((entry) => ({ ...entry,
    ...(entry.side !== 'offscreen' ? { visibleParts: coverPresence.find((p) => p.name === entry.name)?.parts || ['ears'],
      occludedBy: { kind: 'prop', name: coverProp.name } } : {}),
  }))
  const coverPut = await call('put', '/:id/shots/:shotId', { shotId: coverOriginal.id }, { initialState: coverStates, finalState: coverStates })
  assert.equal(coverPut.status, 200, coverPut.body?.error)
  assert(JSON.parse(stored(coverOriginal.id).initial_state_json).some((entry) => entry.occludedBy?.name === coverProp.name))
  assert(stored(coverOriginal.id).world_state_in_en.includes(coverProp.name_en))
  pass('实际镜行已挂道具可作为occludedBy prop保存并进入英文派生出口')

  const neighbor = source.shots.find((shot) => shot.id !== targetId)
  assert(neighbor)
  const neighborRaw = stored(neighbor.id)
  const neighborStates = JSON.parse(neighborRaw.final_state_json).map((entry) => entry.side === 'offscreen' ? entry : { ...entry,
    supportRef: { sourceSceneId: sceneAsset.id, localKey: refs[0].localKey }, ...(entry.posture === 'lying' ? { lyingPose: 'supine' } : {}) })
  const neighborPut = (body) => call('put', '/:id/shots/:shotId', { shotId: neighbor.id }, body)
  assert.equal((await neighborPut({ initialState: neighborStates, finalState: neighborStates })).status, 200)
  assert.equal((await neighborPut({ locked: true })).status, 200)
  const activeDirectory = () => JSON.parse(queryOne('SELECT location_refs_json FROM storyboard_scenes WHERE id=?', [stored(targetId).storyboard_scene_id]).location_refs_json)
  const beforeLockedDirectory = activeDirectory()
  const changedDirectory = beforeLockedDirectory.map((ref) => ref.localKey === refs[0].localKey ? { ...ref, labelEn: 'a changed shared support' } : ref)
  changesBefore = changes()
  const lockedPut = await put({ locationRefs: changedDirectory })
  assert.equal(lockedPut.status, 409, lockedPut.body?.error)
  assert.equal(changes(), changesBefore, '目录影响锁定邻镜时整个PUT不得写任何SQL')
  assert.deepEqual(activeDirectory(), beforeLockedDirectory)
  const lockedDocument = await payload()
  lockedDocument.find((scene) => scene.shots.some((shot) => shot.id === targetId)).locationRefs = changedDirectory
  changesBefore = changes()
  const lockedSave = save(lockedDocument)
  assert.equal(lockedSave.status, 409, lockedSave.body?.error)
  assert.equal(changes(), changesBefore, '整本目录变更影响锁定邻镜时也必须无写入')
  assert.equal((await neighborPut({ locked: false })).status, 200)
  pass('共享目录改动影响锁定邻镜时PUT/整本保存均409且首笔SQL前拒绝')

  const beforeDeleteDirectory = activeDirectory()
  const directoryWithoutNeighborRef = beforeDeleteDirectory.filter((ref) => ref.localKey !== refs[0].localKey)
  assert(directoryWithoutNeighborRef.some((ref) => ref.localKey === replacementRef.localKey))
  const targetReplacement = JSON.parse(stored(targetId).initial_state_json).map((entry) => entry.supportRef ? { ...entry,
    supportRef: { ...entry.supportRef, localKey: replacementRef.localKey } } : entry)
  changesBefore = changes()
  const missingNeighborReference = await put({ locationRefs: directoryWithoutNeighborRef, initialState: targetReplacement, finalState: targetReplacement })
  assert.equal(missingNeighborReference.status, 422, missingNeighborReference.body?.error)
  assert.equal(changes(), changesBefore, '删除邻镜仍使用的位置必须预检422且无中途SQL')
  assert.deepEqual(activeDirectory(), beforeDeleteDirectory)
  assert.equal(JSON.parse(stored(neighbor.id).initial_state_json)[0].supportRef.localKey, refs[0].localKey)
  pass('删除相邻镜仍引用的位置以422预检拒绝，目录与相邻镜完整保留')
  const hiddenActor = first.characters.find((name) => !JSON.parse(stored(neighbor.id).characters).includes(name))
  assert(hiddenActor, '实际前三镜应有可测试的暂时画外角色')
  const neighborWithOffscreen = neighborStates.filter((entry) => entry.name !== hiddenActor).concat({ name: hiddenActor, side: 'offscreen' })
  const offscreenNeighbor = await neighborPut({ initialState: neighborWithOffscreen, finalState: neighborWithOffscreen,
    actionIntent: { subject: JSON.parse(stored(neighbor.id).characters)[0], action: '保持姿态并说原台词', target: '', causeSpan: '', stateChanges: [] } })
  assert.equal(offscreenNeighbor.status, 200, offscreenNeighbor.body?.error)
  const reappearing = source.shots.find((shot) => shot.id !== targetId && shot.id !== neighbor.id && shot.characters.includes(hiddenActor))
  assert(reappearing)
  const reappearingRaw = stored(reappearing.id)
  const reappearingStates = JSON.parse(reappearingRaw.final_state_json).map((entry) => entry.name === hiddenActor
    ? { ...entry, posture: 'seated', lyingPose: undefined } : entry)
  const returnPut = (body) => call('put', '/:id/shots/:shotId', { shotId: reappearing.id }, body)
  changesBefore = changes()
  const lostStateAcrossOffscreen = await returnPut({ initialState: reappearingStates, finalState: reappearingStates })
  assert.equal(lostStateAcrossOffscreen.status, 422, lostStateAcrossOffscreen.body?.error)
  assert(lostStateAcrossOffscreen.body?.issues?.some((issue) => issue.code === 'STATE_CONTINUITY_CONFLICT'))
  assert.equal(changes(), changesBefore, '跨画外镜的物理跳变也要在真实PUT首笔SQL前拒绝')
  const validTimeJump = await returnPut({ initialState: reappearingStates, finalState: reappearingStates, transitionIn: '时间省略转场' })
  assert.equal(validTimeJump.status, 200, validTimeJump.body?.error)
  pass('真实前三镜卧姿→画外→坐姿跳变被PUT拒绝，明确时间省略可通过')


  assert(syncScheduled > 0)
  console.log(JSON.stringify({ checks: passed.length, actualUiShots: originalRows.length, targetFromSnapshot: true, paidCalls: 0, productionWrites: 0 }))
  }
} finally {
  if (db) db.close()
  assert(work.startsWith(generated + path.sep))
  fs.rmSync(work, { recursive: true, force: true })
}
