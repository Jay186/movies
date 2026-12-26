// 回放真实提取失败响应及同次日志；副本验证保存末端，禁止模型调用。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { pathToFileURL } from 'node:url'
import { parse } from '../../node_modules/@babel/parser/lib/index.js'
import { config } from '../config.js'
import { backfillStoryboardAssets, backfillShotAssets } from '../ai/assetBackfill.js'
import { parseSemanticArray } from '../ai/shotSemantics.js'
import { stateSubjects, isOffscreenStateEntry } from '../ai/videoSemantics.js'

const root = path.resolve(import.meta.dirname, '..')
const generated = path.join(root, 'generated')
const responsePath = path.resolve(process.argv[2] || '')
assert(process.argv[2] && responsePath.startsWith(generated + path.sep), '请指定 generated 内真实提取的 response.json')
const response = JSON.parse(fs.readFileSync(responsePath, 'utf8'))
assert.equal(response.status, 422, '需要真实保存失败响应，不能用理想镜形状代替')
const storyboard = structuredClone(response.data.storyboard)
const stderr = fs.readFileSync(path.join(path.dirname(responsePath), 'runtime.stderr.log'), 'utf8')
const sourcePath = path.resolve(config.db.path)
const work = fs.mkdtempSync(path.join(generated, 'presence-save-'))
assert(work.startsWith(generated + path.sep))
const copyPath = path.join(work, path.basename(sourcePath))
for (const suffix of ['', '-wal', '-shm']) if (fs.existsSync(sourcePath + suffix)) fs.copyFileSync(sourcePath + suffix, copyPath + suffix)
config.db.path = copyPath
process.env.DB_PATH = copyPath
const quiet = { log() {}, warn() {}, error() {} }
const forbidden = () => { throw new Error('副本验证禁止模型调用及素材回收') }
let db
try {
  const database = await import('../db.js')
  db = database.getDB()
  assert.equal(path.resolve(db.name), copyPath)
  await import('../engines/index.js')
  const scriptSceneId = storyboard.scenes.find((scene) => scene.scriptSceneId)?.scriptSceneId
  const episode = database.queryOne('SELECT e.* FROM episodes e JOIN episode_script_scenes s ON s.episode_id=e.id WHERE s.id=?', [scriptSceneId])
  assert(episode, '响应分场必须匹配真实 UI 保存的剧集')
  const assets = Object.fromEntries(['characters', 'scenes', 'props'].map((table) => [table,
    database.query(`SELECT * FROM ${table} WHERE episode_id=?`, [episode.id])]))
  const rows = storyboard.scenes.flatMap((scene) => scene.shots)
  assert(rows.length && assets.characters.length)
  let reconstructed = 0
  // 响应已被旧 backfill 改写；只撤回同次日志明确记录的 characters+=，还原其输入。
  for (const line of stderr.split('\n')) {
    const match = line.match(/\[assetBackfill\] 镜头 (\S+) AI 漏登记资产，已程序化补齐：.*?characters\+=([^,。]+)/)
    if (!match) continue
    const shot = rows.find((row) => row.shotNumber === match[1])
    assert(shot, '回放日志镜号必须在响应中')
    const added = match[2].split('/')
    shot.characters = shot.characters.filter((name) => !added.includes(name))
    reconstructed += added.length
  }
  assert(reconstructed > 0, '需要同次日志证明补全引入的名单变化')
  const before = rows.map((row) => ({ number: row.shotNumber, characters: [...row.characters],
    presence: JSON.stringify(row.characterPresence), dialogue: JSON.stringify(row.dialogue), worldStateIn: row.worldStateIn }))
  backfillStoryboardAssets(storyboard, assets)
  for (const [index, shot] of rows.entries()) {
    assert.equal(JSON.stringify(shot.characterPresence), before[index].presence, '不代填在场形态')
    assert.equal(JSON.stringify(shot.dialogue), before[index].dialogue, '不改台词')
    assert.equal(shot.worldStateIn, before[index].worldStateIn, '不改实际进镜状态')
    const registered = new Set(parseSemanticArray(shot.characterPresence).entries.map((entry) => entry.name))
    assert(shot.characters.every((name) => registered.has(name)), '补全不能引入未声明形态的角色')
  }
  const { validateStoryboardImport } = await import('../ai/storyboardContractValidator.js')
  const context = { script: episode.script_content, ...assets, requireReferenceImages: true }
  const validation = validateStoryboardImport(storyboard, context)
  assert(validation.ok, validation.errors.map((issue) => `${issue.shotNumber}:${issue.code}`).join(';'))
  const sample = rows.find((shot) => shot.characterPresence?.some((entry) => entry.mode === 'offscreen'))
  assert(sample, '需要真实画外镜')
  const offscreenName = sample.characterPresence.find((entry) => entry.mode === 'offscreen').name
  assert(isOffscreenStateEntry(`@${offscreenName}：已起身（画外）`))
  assert(isOffscreenStateEntry(`@${offscreenName}:standing (画外)`))
  const visibleConflict = structuredClone(sample)
  visibleConflict.worldStateIn = `@${offscreenName}：画面左·站姿`
  const conflict = validateStoryboardImport({ scenes: [{ shots: [visibleConflict] }] }, context)
  assert(conflict.errors.some((issue) => issue.code === 'CHARACTER_PRESENCE_STATE_CONFLICT'), '真实画内/画外冲突仍须拒绝')
  const bareReference = structuredClone(sample)
  const visibleName = sample.characterPresence.find((entry) => entry.mode !== 'offscreen').name
  assert(!isOffscreenStateEntry(`@${visibleName}：面向@${offscreenName}（画外）`), '对象的画外括注不能把可见主体过滤掉')
  assert(!isOffscreenStateEntry(`@${visibleName}：看向画外`))
  assert.deepEqual(stateSubjects(`@${visibleName}：面向@${offscreenName}，@${offscreenName}：画面外`), [visibleName, offscreenName])
  bareReference.worldStateIn = `@${visibleName}：画面右·面向@${offscreenName}`
  const reference = validateStoryboardImport({ scenes: [{ shots: [bareReference] }] }, context)
  assert(!reference.errors.some((issue) => ['CONTINUITY_CHARACTER_DROPPED', 'CHARACTER_PRESENCE_STATE_CONFLICT'].includes(issue.code)),
    '朝向对象不是可见主体')
  const missed = structuredClone(sample)
  missed.characters.push(offscreenName)
  missed.characterPresence = missed.characterPresence.filter((entry) => entry.name !== offscreenName)
  assert(validateStoryboardImport({ scenes: [{ shots: [missed] }] }, context).warnings.some((issue) => issue.code === 'CHARACTER_PRESENCE_MISSING'),
    '原名单缺形态不能隐藏')
  const legacy = { description: `@${visibleName}`, characters: [] }
  backfillShotAssets(legacy, assets)
  assert(legacy.characters.includes(visibleName), '旧镜缺结构声明时保留原补全兼容')
  const partial = { characters: [], characterPresence: [{ name: visibleName, mode: 'partial', parts: ['shoulder'], sameInstance: true }] }
  backfillShotAssets(partial, assets)
  assert(partial.characters.includes(visibleName), '局部入画仍需挂载参考资产')
  const file = path.join(root, 'routes/episodes.js')
  const source = fs.readFileSync(file, 'utf8')
  const ast = parse(source, { sourceType: 'module' })
  const scope = { console: quiet, Buffer, URL, setTimeout, clearTimeout, process }
  await Promise.all(ast.program.body.filter((node) => node.type === 'ImportDeclaration').map(async (node) => {
    const specifier = node.source.value
    const llm = specifier.endsWith('/doubao.js')
    const namespace = llm ? null : await import(specifier.startsWith('.') ? new URL(specifier, pathToFileURL(file)).href : specifier)
    for (const item of node.specifiers) scope[item.local.name] = llm ? forbidden
      : item.type === 'ImportNamespaceSpecifier' ? namespace : namespace[item.type === 'ImportDefaultSpecifier' ? 'default' : item.imported.name]
  }))
  scope.scheduleEnglishSync = () => {}
  scope.autoGenerateBgmCues = () => []
  scope.filterUnreferencedUploadUrls = (urls) => { assert.equal(urls.length, 0); return [] }
  const body = ast.program.body.filter((node) => !['ImportDeclaration', 'ExportDefaultDeclaration'].includes(node.type))
    .map((node) => source.slice(node.declaration?.start ?? node.start, node.end)).join('\n')
  const { saveStoryboardDocument } = vm.runInNewContext(`${body}\n;({saveStoryboardDocument})`, scope, { filename: file })
  const result = saveStoryboardDocument(episode.id, { storyboardScenes: storyboard.scenes, storyboard_confirmed: false, storyboard_source: 'generated' })
  assert(!result.error, result.body?.error)
  const saved = database.query('SELECT s.* FROM shots s JOIN storyboard_scenes ss ON ss.id=s.storyboard_scene_id WHERE ss.episode_id=? ORDER BY s.start_time,s.id', [episode.id])
  assert.equal(saved.length, rows.length)
  for (const row of saved) {
    const original = rows.find((shot) => shot.shotNumber === row.shot_number)
    assert.equal(row.character_presence_json, JSON.stringify(original.characterPresence), '核对保存末端实际语义列')
    assert.equal(row.world_state_in, original.worldStateIn)
    assert.deepEqual(JSON.parse(row.characters), original.characters)
  }
  console.log(JSON.stringify({ realResponseShots: rows.length, loggedCharacterAdditionsReplayed: reconstructed,
    finalValidation: 'PASS', actualSaveSql: 'PASS', savedShots: saved.length, realConflictsStillRejected: 'PASS',
    legacyAndPartial: 'PASS', paidCalls: 0, productionWrites: 0 }))
} finally {
  db?.close()
  fs.rmSync(work, { recursive: true })
}
