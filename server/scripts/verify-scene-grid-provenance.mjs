// 场景母版换图回归：复制真实库（含 WAL/SHM），运行原路由、UI 映射与出片取材器。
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
import { ASSET_META, assetTable, assetDescField, normalizeSceneAssetName, sceneContextAfterMasterReplacement } from '../ai/assetTypes.js'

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
function routeOf(module, method, pattern) {
  const route = findNode(module.ast, (node) => node.type === 'CallExpression'
    && node.callee?.object?.name === 'router' && node.callee?.property?.name === method && node.arguments[0]?.value === pattern)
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
  const episodeId = scene.episode_id
  const realShot = queryOne(`SELECT s.*, ss.episode_id, ss.scene_number FROM shots s
    JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id WHERE ss.episode_id = ? ORDER BY s.start_time, s.id LIMIT 1`, [episodeId])
  const scope = { console: quiet, Buffer, Set, Map, Date, path, createHash, query, queryOne, execute, transaction, config,
    ASSET_META, assetTable, assetDescField, normalizeSceneAssetName, sceneContextAfterMasterReplacement,
    guardAssetBatch: () => ({ issues: [] }), shouldBlockAssetDesc: () => false,
    snapshotAssetStatesForNames: () => [], restoreAssetStates() {}, normalizeSceneGrouping() {},
    analysisFingerprint: () => 'isolated-provenance-verification', propagateAssetRename: forbidden,
    ensureScenesEnglish: async () => {}, syncProjectCharacterToEpisodes: forbidden,
    ensureCharactersEnglish: forbidden, correctCharacterDescriptionFromImage: forbidden,
    CJK_DIRTY_RE: /[\u3400-\u9fff]/,
  }
  const imageModule = readModule('routes/generate-image.js')
  const episodeModule = readModule('routes/episodes.js')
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
    grid: scene.grid_image_url || '/uploads/verification-grid.png' }
  const snapshot = { b: '/uploads/verification-baseline.png', l: '/uploads/verification-layout.png', d: helpers.assetDescHash(scene.summary), gm: original.master }
  const stored = () => queryOne('SELECT * FROM scenes WHERE id = ?', [scene.id])
  const reset = (context = snapshot) => execute('UPDATE scenes SET image_url = ?, grid_image_url = ?, gen_context = ?, summary = ? WHERE id = ?',
    [original.master, original.grid, typeof context === 'string' ? context : JSON.stringify(context), scene.summary, scene.id])
  const { loadStyleAndAssetRows, createRefCollector } = await import('../ai/compileShot.js')
  function refs() {
    const collector = createRefCollector({ episodeId, ctx: loadStyleAndAssetRows(episodeId), scopeLabel: '验证副本' })
    collector.collectShot({ ...realShot, scene_assets: JSON.stringify([scene.title]), scene_ids_json: JSON.stringify([scene.id]) }, realShot.id)
    collector.normalizeLayout()
    return collector.refs.filter((ref) => ref.kind === 'scene')
  }
  async function assertReplacement(name) {
    const row = stored()
    assert.deepEqual(JSON.parse(row.gen_context), { gm: original.master })
    assert.equal(row.grid_image_url, original.grid, '不能删除现存九宫格')
    assert.notEqual(row.image_url.split('?')[0], original.master)
    const judgement = helpers.judgeSceneOutdated(row, { curBaselineFp: snapshot.b, curLayoutFp: snapshot.l })
    assert.equal(judgement.stale, false, '仅 gm 不能当成母版快照误判')
    const ledgerBody = await call(ledger)
    assert(ledgerBody.statusTable.some((r) => r.assetType === 'scene' && r.assetId === scene.id && r.note.includes('九宫格⚠️过时')),
      'UI 台账必须显示九宫格来源失配')
    const finalRefs = refs()
    assert(finalRefs.some((ref) => ref.image === row.image_url), '末端必须使用当前母版')
    assert(!finalRefs.some((ref) => ref.image === original.grid), '末端不得使用已知过期九宫格')
    pass(name)
  }

  reset()
  const scenes = uiScenes()
  scenes.find((s) => s.id === scene.id).imageUrl = '/uploads/verification-manual-master.png'
  await call(save, { scenes, source: 'edit' })
  await assertReplacement('GET → 原 UI 映射 → 场景保存保留 gm，台账/出片排除旧九宫格')

  reset()
  await call(upload, { type: 'scene', id: scene.id, imageBase64: 'data:image/png;base64,AQ==' })
  await assertReplacement('手动母版上传保留 gm 与九宫格，仅采用新母版出片')

  reset()
  const history = execute(`INSERT INTO asset_image_history (asset_type, asset_id, image_url, description, source, instruction)
    VALUES (?, ?, ?, ?, ?, ?)`, ['scene', scene.id, '/uploads/verification-history-master.png', scene.summary, 'initial', 'verification']).lastInsertRowid
  await call(restore, { type: 'scene', id: scene.id, historyId: Number(history) })
  await assertReplacement('历史母版恢复保留 gm，未混用旧九宫格')

  reset()
  const unchanged = uiScenes()
  unchanged.find((s) => s.id === scene.id).imageUrl = `${original.master}?t=changed-cache-only`
  await call(save, { scenes: unchanged, source: 'edit' })
  assert.deepEqual(JSON.parse(stored().gen_context), snapshot, '只变缓存参数不能清母版快照')
  assert(refs().some((ref) => ref.image === original.grid), '同母版九宫格应继续可用')
  pass('只换缓存参数保留完整快照和新鲜九宫格')

  reset()
  const descriptionOnly = uiScenes()
  descriptionOnly.find((s) => s.id === scene.id).description += ' 验证描述编辑'
  await call(save, { scenes: descriptionOnly, source: 'edit' })
  assert.deepEqual(JSON.parse(stored().gen_context), snapshot)
  assert(helpers.judgeSceneOutdated(stored(), { curBaselineFp: snapshot.b, curLayoutFp: snapshot.l }).staleReasons.includes('desc'))
  pass('只改描述保留旧快照，原描述过时判定仍生效')

  for (const context of ['', '{}', '{invalid', JSON.stringify({ gm: original.master })]) {
    const row = { ...scene, image_url: original.master, gen_context: context }
    assert.equal(helpers.judgeSceneOutdated(row, { curBaselineFp: snapshot.b, curLayoutFp: snapshot.l }).stale, false)
  }
  for (const [key, reason] of [['b', 'baseline'], ['l', 'layout'], ['d', 'desc']]) {
    const row = { ...scene, image_url: original.master, gen_context: JSON.stringify({ [key]: 'outdated' }) }
    assert.deepEqual(plain(helpers.judgeSceneOutdated(row, { curBaselineFp: snapshot.b, curLayoutFp: snapshot.l }).staleReasons), [reason])
  }
  for (const context of ['', '{}', '{invalid', JSON.stringify({ b: 'old', l: 'old', d: 'old', gm: '' })]) {
    assert.equal(sceneContextAfterMasterReplacement(context), '', '未知来源不得臆造 gm')
  }
  pass('b/l/d 单独判定，无母版快照/仅 gm 兼容，未知来源不伪造')

  reset('')
  assert(refs().some((ref) => ref.image === original.grid), '来源未知的唯一九宫格保持兼容')
  execute('UPDATE scenes SET image_url = ? WHERE id = ?', ['', scene.id])
  assert(refs().some((ref) => ref.image === original.grid), '无母版时不能丢掉唯一参考图')
  pass('未知来源和仅有九宫格的参考图仍可用')
  console.log(JSON.stringify({ groups: passed.length, realUiShape: true, actualSql: true, finalRefCollector: true, paidCalls: 0, productionWrites: 0 }))
} finally {
  db?.close()
  assert(work.startsWith(generated + path.sep))
  fs.rmSync(work, { recursive: true, force: true })
}
