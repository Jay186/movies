// 场景九宫格退役与场景母版快照回归：复制真实库（含 WAL/SHM），运行原路由、UI 映射与出片取材器。
// 验证不变式：
//   1. /generate/scene-ninegrid 已下线；/generate/scene-grid（四宫格）与 /generate/scene-group-grid（组级同源）保留。
//   2. 出片任何情况下不消费九宫格（有母版挂母版；无母版走纯文字场景主体）。
//   3. scenes.grid_image_url 列、gen_context.gm 与九宫格旧告警已彻底删除（四宫格列 storyboard_scenes.grid_image_url 保留）；
//      母版换图清空 gen_context（含 b/l/d），b/l/d 快照判旧机制本身不坏。
// 不调用模型，不写生产库，不写/删除素材；副本与中间文件仅放 generated 并在结束时清理。
// 用法：cd server && node scripts/verify-scene-grid-provenance.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { parse } from '../../node_modules/@babel/parser/lib/index.js'
import { config } from '../config.js'
import { ASSET_META, assetTable, assetDescField, normalizeSceneAssetName } from '../ai/assetTypes.js'
import { resolveClearedAssetDescAlerts, descGuardRejection } from '../ai/assetDescGuard.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const generated = path.join(root, 'generated')
fs.mkdirSync(generated, { recursive: true })
const sourcePath = path.resolve(config.db.path)
assert(fs.existsSync(sourcePath), '必须有真实 UI 保存的数据库')
const work = fs.mkdtempSync(path.join(generated, 'scene-grid-provenance-'))
const copyPath = path.join(work, 'data.db')
assert(work.startsWith(generated + path.sep) && copyPath !== sourcePath)
for (const suffix of ['', '-wal', '-shm']) {
  if (fs.existsSync(sourcePath + suffix)) fs.copyFileSync(sourcePath + suffix, copyPath + suffix)
}
process.env.DB_PATH = copyPath
config.db.path = copyPath
const quiet = { log() {}, warn() {}, error() {} }
const plain = (value) => JSON.parse(JSON.stringify(value))
const forbidden = () => { throw new Error('验证禁止模型调用和素材文件操作') }
const readModule = (relative) => {
  const source = fs.readFileSync(path.join(root, relative), 'utf8')
  return { source, ast: parse(source, { sourceType: 'module' }) }
}
function findNode(node, predicate) {
  if (!node || typeof node !== 'object') return null
  if (predicate(node)) return node
  for (const value of Object.values(node)) for (const child of Array.isArray(value) ? value : [value]) {
    const found = findNode(child, predicate)
    if (found) return found
  }
  return null
}
function findRoute(module, method, pattern) {
  return findNode(module.ast, (node) => node.type === 'CallExpression'
    && node.callee?.object?.name === 'router' && node.callee?.property?.name === method && node.arguments[0]?.value === pattern)
}
function routeOf(module, method, pattern) {
  const route = findRoute(module, method, pattern)
  assert(route, `必须使用原路由 ${method} ${pattern}`)
  return route.arguments[1]
}
function declarationCode(module, names) {
  const nodes = module.ast.program.body.map((node) => node.declaration || node)
    .filter((node) => node.type === 'FunctionDeclaration' && names.includes(node.id?.name))
  assert.equal(nodes.length, names.length)
  return nodes.map((node) => module.source.slice(node.start, node.end)).join('\n')
}
let db
const passed = []
const pass = (name) => { passed.push(name); console.log(`[PASS] ${name}`) }
try {
  const database = await import('../db.js')
  db = database.getDB()
  assert.equal(path.resolve(db.name), copyPath)
  const { query, queryOne, execute, transaction } = database
  const scene = queryOne(`SELECT a.* FROM scenes a WHERE EXISTS (
    SELECT 1 FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
    WHERE ss.episode_id = a.episode_id) ORDER BY a.episode_id, a.scene_number LIMIT 1`)
  assert(scene, '需要真实分镜和场景资产作为 UI 形状来源')
  assert(!('grid_image_url' in scene), '迁移后 scenes 行不得再含 grid_image_url 列')
  assert(!query('PRAGMA table_info(scenes)').some((c) => c.name === 'grid_image_url'), 'scenes 表不得再含 grid_image_url 列')
  for (const row of query('SELECT id, gen_context FROM scenes')) {
    if (!String(row.gen_context || '').trim()) continue
    try { assert(!('gm' in JSON.parse(row.gen_context)), `场景 ${row.id} 的 gen_context 不得残留 gm`) } catch (e) { if (e.code === 'ERR_ASSERTION') throw e }
  }
  assert.equal(queryOne("SELECT COUNT(*) AS n FROM system_alerts WHERE source IN ('sceneGridStale','sceneNinegridRetry','refSupplementaryTrim')").n, 0, '旧九宫格类告警必须清扫干净')
  const schemaSql = fs.readFileSync(path.join(root, 'schema.sql'), 'utf8')
  const scenesDdlStart = schemaSql.indexOf('CREATE TABLE IF NOT EXISTS scenes')
  const scenesDdl = schemaSql.slice(scenesDdlStart, schemaSql.indexOf('CREATE TABLE IF NOT EXISTS', scenesDdlStart + 10))
  assert(!scenesDdl.includes('grid_image_url'), 'schema.sql 的 scenes 建表定义不得再含 grid_image_url')
  const sbStart = schemaSql.indexOf('CREATE TABLE IF NOT EXISTS storyboard_scenes')
  const sbDdl = schemaSql.slice(sbStart, schemaSql.indexOf('CREATE TABLE IF NOT EXISTS', sbStart + 10))
  assert(sbDdl.includes('grid_image_url'), 'schema.sql 的 storyboard_scenes 四宫格列必须保留')
  const assetTypesSrc = fs.readFileSync(path.join(root, 'ai/assetTypes.js'), 'utf8')
  assert(!assetTypesSrc.includes("cols: ['image_url', 'grid_image_url']"), 'assetTypes 的 scenes 引用列不得再含 grid_image_url')
  assert(assetTypesSrc.includes("{ table: 'storyboard_scenes', cols: ['grid_image_url']"), 'assetTypes 的 storyboard_scenes 四宫格列必须保留')
  const projectsSrc = fs.readFileSync(path.join(root, 'routes/projects.js'), 'utf8')
  assert(!projectsSrc.includes('sc2.grid_image_url'), 'projects.js 删项目回收清单不得再查询 scenes.grid_image_url')
  pass('scenes.grid_image_url 列、gen_context.gm 与旧九宫格告警已彻底删除（四宫格列保留）')
  const episodeId = scene.episode_id
  const realShot = queryOne(`SELECT s.*, ss.episode_id, ss.scene_number FROM shots s
    JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id WHERE ss.episode_id = ? ORDER BY s.start_time, s.id LIMIT 1`, [episodeId])
  const scope = { console: quiet, Buffer, Set, Map, Date, path, createHash, query, queryOne, execute, transaction, config,
    ASSET_META, assetTable, assetDescField, normalizeSceneAssetName,
    resolveClearedAssetDescAlerts, descGuardRejection,
    guardAssetBatch: () => ({ issues: [] }), shouldBlockAssetDesc: () => false,
    snapshotAssetStatesForNames: () => [], restoreAssetStates() {}, normalizeSceneGrouping() {},
    analysisFingerprint: () => 'isolated-provenance-verification', propagateAssetRename: forbidden,
    ensureScenesEnglish: async () => {}, syncProjectCharacterToEpisodes: forbidden,
    ensureCharactersEnglish: forbidden, correctCharacterDescriptionFromImage: forbidden,
    CJK_DIRTY_RE: /[㐀-鿿]/,
  }
  const imageModule = readModule('routes/generate-image.js')
  const episodeModule = readModule('routes/episodes.js')
  assert.equal(findRoute(imageModule, 'post', '/scene-ninegrid'), null, '/generate/scene-ninegrid 路由必须已摘除')
  assert(findRoute(imageModule, 'post', '/scene-grid'), '场次四宫格 /scene-grid 必须保留')
  assert(findRoute(imageModule, 'post', '/scene-group-grid'), '组级同源出图 /scene-group-grid 必须保留')
  pass('九宫格路由下线，四宫格与组级同源出图路由保留')

  const helpers = vm.runInNewContext(`${declarationCode(imageModule, ['assetDescHash', 'judgeSceneOutdated'])}\n({assetDescHash,judgeSceneOutdated})`, scope)
  const restore = vm.runInNewContext(`(${imageModule.source.slice(routeOf(imageModule, 'post', '/asset-image/restore').start,
    routeOf(imageModule, 'post', '/asset-image/restore').end)})`, scope)
  const uploadScope = { ...scope, uploadsDir: path.join(work, 'uploads'), uploadsUrl: (relative) => `/uploads/${relative}`,
    fs: { mkdirSync() {}, writeFileSync(file) { assert(path.resolve(file).startsWith(work + path.sep)); } },
  }
  const upload = vm.runInNewContext(`(${imageModule.source.slice(routeOf(imageModule, 'post', '/asset-image/upload').start,
    routeOf(imageModule, 'post', '/asset-image/upload').end)})`, uploadScope)
  const save = vm.runInNewContext(`(${episodeModule.source.slice(routeOf(episodeModule, 'post', '/:id/scenes').start,
    routeOf(episodeModule, 'post', '/:id/scenes').end)})`, scope)
  const ledger = vm.runInNewContext(`(${episodeModule.source.slice(routeOf(episodeModule, 'get', '/:id/asset-ledger').start,
    routeOf(episodeModule, 'get', '/:id/asset-ledger').end)})`, scope)
  const getRoute = routeOf(episodeModule, 'get', '/:id')
  const getScenes = findNode(getRoute, (node) => node.type === 'VariableDeclarator' && node.id?.name === 'scenes')
  assert(getScenes?.init, 'GET 必须下发真实场景形状')
  const getSceneShape = () => vm.runInNewContext(episodeModule.source.slice(getScenes.init.start, getScenes.init.end), {
    ...scope, req: { params: { id: String(episodeId) } }, roleBySceneId: new Map(), relationsByScene: new Map(),
  })
  const store = readModule('../src/stores/project.js')
  const mapScenes = findNode(store.ast, (node) => node.type === 'AssignmentExpression'
    && node.left?.object?.name === 'assetScenes' && node.left?.property?.name === 'value')
  assert(mapScenes?.right, '必须使用真实 store 场景映射')
  const uiScenes = () => plain(vm.runInNewContext(store.source.slice(mapScenes.right.start, mapScenes.right.end), { ep: { scenes: getSceneShape() } }))
  async function call(handler, body = {}) {
    let status = 200, result
    const res = { status(value) { status = value; return this }, json(value) { result = plain(value); return this } }
    await handler({ body, params: { id: String(episodeId) }, query: {} }, res)
    assert.equal(status, 200, result?.error || '原路由应成功')
    return result
  }
  const original = { master: String(scene.image_url || '/uploads/verification-master.png').split('?')[0],
    grid: '/uploads/legacy-ninegrid.png' }
  const snapshot = { b: '/uploads/verification-baseline.png', l: '/uploads/verification-layout.png', d: helpers.assetDescHash(scene.summary) }
  const stored = () => queryOne('SELECT * FROM scenes WHERE id = ?', [scene.id])
  const reset = (context = snapshot) => execute('UPDATE scenes SET image_url = ?, gen_context = ?, summary = ? WHERE id = ?',
    [original.master, typeof context === 'string' ? context : JSON.stringify(context), scene.summary, scene.id])
  const { loadStyleAndAssetRows, createRefCollector, computeRefSlotNumbers } = await import('../ai/compileShot.js')
  const { buildSixsegBindings } = await import('../ai/sixsegPrompt.js')
  function refs() {
    const collector = createRefCollector({ episodeId, ctx: loadStyleAndAssetRows(episodeId), scopeLabel: '验证副本', reportAlerts: false })
    collector.collectShot({ ...realShot, scene_assets: JSON.stringify([scene.title]), scene_ids_json: JSON.stringify([scene.id]) }, realShot.id)
    collector.normalizeLayout()
    return collector.refs.filter((ref) => ref.kind === 'scene')
  }
  function assertNoGridRef(list, label) {
    assert(!list.some((ref) => ref.image && ref.image.split('?')[0] === original.grid), `${label}：grid_image_url 不得进入出片参考`)
    assert(!list.some((ref) => ref.slotRole === 'scene-grid'), `${label}：不得存在 scene-grid 参考槽`)
  }

  const ledgerBody = await call(ledger)
  assert(!ledgerBody.statusTable.some((r) => String(r.note || '').includes('九宫格')), '台账 note 不得再出现九宫格状态')
  assert(!ledgerBody.wiringSheet.some((w) => String(w.controls || '').includes('九宫格')), '接线单 controls 不得再宣称九宫格锁机位')
  assert(!uiScenes().some((s) => Object.prototype.hasOwnProperty.call(s, 'gridImageUrl')), 'UI store 场景映射不得再含 gridImageUrl')
  pass('台账、接线单与 UI store 均不再暴露场景九宫格')

  for (const [label, run] of [
    ['UI 保存换母版图', async () => {
      const scenes = uiScenes()
      scenes.find((s) => s.id === scene.id).imageUrl = '/uploads/verification-manual-master.png'
      await call(save, { scenes, source: 'edit' })
    }],
    ['手动上传母版图', async () => {
      await call(upload, { type: 'scene', id: scene.id, imageBase64: 'data:image/png;base64,AQ==' })
    }],
    ['历史母版恢复', async () => {
      const history = execute(`INSERT INTO asset_image_history (asset_type, asset_id, image_url, description, source, instruction)
        VALUES (?, ?, ?, ?, ?, ?)`, ['scene', scene.id, '/uploads/verification-history-master.png', scene.summary, 'initial', 'verification']).lastInsertRowid
      await call(restore, { type: 'scene', id: scene.id, historyId: Number(history) })
    }],
  ]) {
    reset()
    await run()
    const row = stored()
    assert.equal(row.gen_context || '', '', `${label}：换图应清空 gen_context（含 b/l/d）`)
    assert(!('grid_image_url' in row), `${label}：scenes 行不得再有 grid_image_url 列`)
    assert.equal(helpers.judgeSceneOutdated(row, { curBaselineFp: snapshot.b, curLayoutFp: snapshot.l }).stale, false, `${label}：无 b/l/d 快照不误判母版过时`)
    const finalRefs = refs()
    assert(finalRefs.some((ref) => ref.image === row.image_url), `${label}：末端必须使用当前母版`)
    assertNoGridRef(finalRefs, label)
    pass(`${label}：换图清空 gen_context，出片只取新母版`)
  }

  reset()
  const unchanged = uiScenes()
  unchanged.find((s) => s.id === scene.id).imageUrl = `${original.master}?t=changed-cache-only`
  await call(save, { scenes: unchanged, source: 'edit' })
  assert.deepEqual(plain(JSON.parse(stored().gen_context)), snapshot, '只变缓存参数不能清母版 b/l/d 快照')
  const cacheRefs = refs()
  assert(cacheRefs.some((ref) => String(ref.image || '').split('?')[0] === original.master), '同母版继续使用当前母版图')
  assertNoGridRef(cacheRefs, '缓存参数变化')
  pass('只换缓存参数保留母版 b/l/d 快照，且不带九宫格')

  reset()
  const descriptionOnly = uiScenes()
  descriptionOnly.find((s) => s.id === scene.id).description += ' 验证描述编辑'
  await call(save, { scenes: descriptionOnly, source: 'edit' })
  assert.deepEqual(plain(JSON.parse(stored().gen_context)), snapshot)
  assert(helpers.judgeSceneOutdated(stored(), { curBaselineFp: snapshot.b, curLayoutFp: snapshot.l }).staleReasons.includes('desc'))
  pass('只改描述保留旧快照，母版描述过时判定仍生效')

  for (const context of ['', '{}', '{invalid', JSON.stringify({ gm: original.master })]) {
    const row = { ...scene, image_url: original.master, gen_context: context }
    assert.equal(helpers.judgeSceneOutdated(row, { curBaselineFp: snapshot.b, curLayoutFp: snapshot.l }).stale, false)
  }
  pass('无 b/l/d 母版快照不误判（含历史 gm 残形）')

  reset('')
  assertNoGridRef(refs(), '无母版快照')
  execute('UPDATE scenes SET image_url = ? WHERE id = ?', ['', scene.id])
  const masterless = refs()
  assertNoGridRef(masterless, '无母版仅有历史九宫格')
  assert(masterless.some((ref) => ref.kind === 'scene' && !ref.image), '无母版时应保留纯文字场景主体而不是塞入九宫格')
  const slotNumbers = computeRefSlotNumbers(masterless)
  assert(!('supplementaryRefs' in slotNumbers) && !('sceneAngles' in slotNumbers), 'computeRefSlotNumbers 不再返回补充图映射')
  const bindings = buildSixsegBindings({ refs: masterless, audioRefs: [], shots: [realShot], slotNumbers })
  assert(Array.isArray(bindings.subjects), 'sixseg 槽位绑定表在无母版纯文字场景下正常构建')
  pass('无母版时不拿九宫格兜底（纯文字场景主体），编译与 sixseg 绑定链正常')

  reset()
  const { buildShotVideoPromptV4, buildSegmentVideoPromptV4 } = await import('../ai/compileShot.js')
  const masterCollector = createRefCollector({ episodeId, ctx: loadStyleAndAssetRows(episodeId), scopeLabel: '终稿验证', reportAlerts: false })
  masterCollector.collectShot({ ...realShot, scene_assets: JSON.stringify([scene.title]), scene_ids_json: JSON.stringify([scene.id]) }, realShot.id)
  masterCollector.normalizeLayout()
  assertNoGridRef(masterCollector.refs.filter((ref) => ref.kind === 'scene'), '终稿场景 refs')
  const offlineTranslate = async () => ({
    description_en: 'A room with fixed windows.', action_note_en: 'At 0s, the camera holds steady.',
    final_frame_en: 'A room with fixed windows.', world_state_en: 'A room with fixed windows.', world_state_end_en: 'A room with fixed windows.',
  })
  const singleShot = { ...realShot, shot_number: realShot.shot_number || 1, characters: '[]', character_ids_json: '[]', dialogue: '[]', prop_assets: '[]', prop_ids_json: '[]', scene_assets: JSON.stringify([scene.title]), scene_ids_json: JSON.stringify([scene.id]) }
  const singlePrompt = await buildShotVideoPromptV4(singleShot, {
    refs: masterCollector.refs, styleLabelEn: 'neutral illustration style', __noBudgetEstimate: true, translate: offlineTranslate,
  })
  assert(singlePrompt.includes('fixed geometry, layout, and appearance'), '有母版时终稿 subject_definitions 必须含固定布局声明')
  assert(singlePrompt.includes('preserve the fixed layout and appearance from <Picture'), '单镜终稿 retention 必须指向母版图槽')
  assert(!singlePrompt.includes('other viewpoints') && !singlePrompt.includes('viewpoints of this one environment'), '单镜终稿不得残留旧九宫格多视角措辞')
  const segRefs = masterCollector.refs.filter((r) => r.kind === 'scene')
  const segPrompt = await buildSegmentVideoPromptV4({ id: realShot.storyboard_scene_id, duration: 5 }, [singleShot], {
    refs: segRefs, styleLabelEn: 'neutral illustration style', __noBudgetEstimate: true, translate: offlineTranslate,
    environmentBaselineTranslator: async () => 'A room with fixed windows and warm light.',
  })
  assert(segPrompt.includes('fixed geometry, layout, and appearance'), '段终稿 subject_definitions 必须含固定布局声明')
  assert(segPrompt.includes('preserve the fixed layout and appearance from <Picture'), '段终稿 retention 必须指向母版图槽')
  assert(!segPrompt.includes('other viewpoints') && !segPrompt.includes('viewpoints of this one environment'), '段终稿不得残留旧九宫格多视角措辞')
  pass('单镜与段终稿提示词装配无旧九宫格措辞，母版定义行正常输出')

  // 11. 多场景混合（母版 + 无母版仅有旧九宫格 + 有图道具）下，提示词 <Picture> 与实际上传图片序列严格对齐
  const realCtx = loadStyleAndAssetRows(episodeId)
  const secondScene = {
    ...scene, id: Number(scene.id) + 900000, title: `${scene.title}附室`,
    image_url: '', grid_image_url: '/uploads/retired-ninegrid-only-room.png', gen_context: '',
    summary: '附室空间，独立门窗。', summary_en: '',
  }
  const ctxWithSecond = { ...realCtx, sceneRows: [...realCtx.sceneRows.filter((r) => r.id !== secondScene.id), secondScene] }
  const mixedCollector = createRefCollector({ episodeId, ctx: ctxWithSecond, scopeLabel: '混合段验证', reportAlerts: false })
  const mixedShotRaw = {
    ...realShot,
    scene_assets: JSON.stringify([scene.title, secondScene.title]), scene_ids_json: JSON.stringify([scene.id, secondScene.id]),
  }
  mixedCollector.collectShot(mixedShotRaw, mixedShotRaw.id)
  mixedCollector.normalizeLayout()
  const mixedRefs = mixedCollector.refs
  assert(!mixedRefs.some((r) => String(r.image || '').includes('retired-ninegrid-only-room.png')), '无母版第二场景的旧九宫格不得混入参考')
  const masterRefMixed = mixedRefs.find((r) => r.kind === 'scene' && Number(r.assetId) === Number(scene.id) && r.image)
  const textSceneRef = mixedRefs.find((r) => r.kind === 'scene' && Number(r.assetId) === secondScene.id && !r.image)
  assert(masterRefMixed && textSceneRef, '混合段必须同时保留有图母版主体与无图纯文字场景主体')

  const { picNum } = computeRefSlotNumbers(mixedRefs)
  const uploaded = mixedRefs.filter((r) => String(r.image || '').trim()).map((r) => r.image)
  for (const r of mixedRefs) {
    assert.equal(picNum(r), r.image ? uploaded.indexOf(r.image) + 1 : null, 'picNum 必须与有图参考上传序号严格一致（纯文字主体为 null）')
  }
  const mixedPromptShot = { ...mixedShotRaw, shot_number: mixedShotRaw.shot_number || 1, characters: '[]', character_ids_json: '[]', dialogue: '[]', prop_assets: '[]', prop_ids_json: '[]' }
  const mixedPrompt = await buildShotVideoPromptV4(mixedPromptShot, {
    refs: mixedRefs, styleLabelEn: 'neutral illustration style', __noBudgetEstimate: true, translate: offlineTranslate,
  })
  const subjectDefsBlock = (mixedPrompt.split('subject_definitions:')[1] || '').split('summary:')[0]
  const pairRe = /<Subject (\d+)>[^\n]*?<Picture (\d+)>/g
  let pairMatch
  let checkedPairs = 0
  while ((pairMatch = pairRe.exec(subjectDefsBlock)) !== null) {
    const subjIdx = Number(pairMatch[1]) - 1
    const picIdx = Number(pairMatch[2]) - 1
    assert(mixedRefs[subjIdx] && mixedRefs[subjIdx].image, `<Subject ${subjIdx + 1}> 不得指向纯文字无图主体`)
    assert.equal(uploaded[picIdx], mixedRefs[subjIdx].image, `<Subject ${subjIdx + 1}> 引用的 <Picture ${picIdx + 1}> 必须恰为该主体自身的上传图`)
    checkedPairs++
  }
  assert(checkedPairs >= 1, '终稿 subject_definitions 至少含一对 Subject-Picture 绑定')
  const masterSubjIdx = mixedRefs.indexOf(masterRefMixed) + 1
  assert(mixedPrompt.includes(`<Subject ${masterSubjIdx}> is `) && mixedPrompt.includes(`preserve the fixed layout and appearance from <Picture ${picNum(masterRefMixed)}>`), '母版 retention 必须引用其真实 Picture 槽号')
  pass('混合段（有母版+无母版仅旧九宫格）Subject/Picture 编号与上传图序列零错位')

  // 12. ctxir 中文简报与 sixseg 槽位绑定（纯函数，零 LLM）
  const { buildIrBrief } = await import('../ai/ctxirBrief.js')
  const briefShot = {
    shot_number: 1, description: '室内空间环境。', action_note: '', dialogue: '[]', characters: '[]',
    scene_assets: JSON.stringify([scene.title, secondScene.title]), scene_ids_json: JSON.stringify([scene.id, secondScene.id]),
  }
  const irOut = buildIrBrief({ segment: { duration: 5 }, shots: [briefShot], refs: mixedRefs, audioRefs: [], ctx: {}, duration: 5, ratio: '16:9' })
  assert(!irOut.brief.includes('九宫格'), 'ctxir 中文简报不得出现九宫格字样')
  assert.deepEqual(irOut.imageUrls, uploaded, 'ctxir 简报 imageUrls 必须与有图参考上传序列一致')
  const sixBindings = buildSixsegBindings({ refs: mixedRefs, audioRefs: [], shots: [briefShot], slotNumbers: computeRefSlotNumbers(mixedRefs) })
  const masterBinding = sixBindings.subjects.find((s) => s.kind === 'scene' && s.pictures.includes(`<Picture ${picNum(masterRefMixed)}>`))
  assert(masterBinding, 'sixseg 绑定表中母版必须挂到正确的 Picture 槽')
  pass('ctxir 中文简报与 sixseg 绑定表无九宫格且 Picture 槽号准确')

  // 13. 历史快照新鲜度比对、四宫格函数文案与前端标签/提示词纯函数
  const { videoRefsVerdict } = await import('../ai/videoRefsFreshness.js')
  const masterSceneRow = ctxWithSecond.sceneRows.find((r) => Number(r.id) === Number(scene.id))
  const baseSnap = {
    kind: 'scene', name: `${scene.title}·场景母版`, url: String(masterSceneRow.image_url).split('?')[0],
    nameEn: masterSceneRow.title_en || '', descEn: masterSceneRow.summary_en || '', lightingEn: masterSceneRow.lighting_en || '',
    airMediumEn: masterSceneRow.air_medium_en || '', timeOfDayEn: masterSceneRow.time_of_day_en || '',
  }
  assert.equal(videoRefsVerdict([baseSnap], { scenes: ctxWithSecond.sceneRows }), false, '当前母版快照不得误判过时')
  assert.equal(videoRefsVerdict([{ ...baseSnap, name: `${scene.title}·九宫格多机位`, url: '/uploads/old-grid-only.png' }], { scenes: ctxWithSecond.sceneRows }), true, '历史九宫格槽快照与当前母版不同应判参考已变化')
  const { buildSceneGridPrompt: buildFourGridPrompt, splitSceneGrid } = await import('../ai/directorRequest.js')
  assert(buildFourGridPrompt([mixedPromptShot], '测试画风', [], masterSceneRow).includes('2x2 四宫格分镜图'), '场次四宫格提示词正常构建')
  assert(splitSceneGrid.toString().includes('无法读取四宫格尺寸') && !splitSceneGrid.toString().includes('无法读取九宫格尺寸'), '四宫格切分报错文案不再误称九宫格')

  const { cleanRefLabel: cleanLabelFrontend } = await import('../../src/utils/storyboardWorkbench.js')
  assert.equal(cleanLabelFrontend('书房·场景母版'), '书房', '前端参考标签清洗应还原场景本名而非只显示“场景母版”')
  assert.equal(cleanLabelFrontend('张三'), '张三', '角色标签不受影响')
  const { buildAssetImagePrompt: buildAssetPromptFrontend } = await import('../../src/services/promptBuilder.js')
  const sceneAssetPrompt = buildAssetPromptFrontend('scene', { description: '室内书桌与窗', name: '书房', styleLabel: '水墨风' })
  assert(sceneAssetPrompt.length > 20 && !sceneAssetPrompt.includes('九宫格'), '场景母版提示词正常生成且无九宫格字样')
  pass('历史快照新鲜度、四宫格函数文案与前端标签/提示词函数全部正常')
  console.log(JSON.stringify({ groups: passed.length, realUiShape: true, actualSql: true, finalRefCollector: true, paidCalls: 0, productionWrites: 0 }))
} finally {
  db?.close()
  assert(work.startsWith(generated + path.sep))
  fs.rmSync(work, { recursive: true, force: true })
}
