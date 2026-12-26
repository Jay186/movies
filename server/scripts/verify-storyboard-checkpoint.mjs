// 零收费回归：真实资产/分场行形状 + 隔离当前检查点模块，任何 DELETE 都写进内存台账。
// node scripts/verify-storyboard-checkpoint.mjs；只以 readonly 打开现有库，不 import db.js。
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { parse } from '../../node_modules/@babel/parser/lib/index.js'
import { config } from '../config.js'
import { loadSkillRules } from '../ai/skillRules.js'
import { storyboardRuleContext } from '../ai/storyboardRuleContext.js'
import { currentBeatsForSource } from '../ai/storyboardReviewFlow.js'
import { stripShotLanguage } from '../ai/styleLexicon.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const readModule = (relative) => {
  const source = fs.readFileSync(path.join(root, relative), 'utf8')
  return { source, ast: parse(source, { sourceType: 'module' }) }
}
const checkpointModule = readModule('ai/storyboardCheckpoint.js')
const declarations = checkpointModule.ast.program.body.filter((node) => node.type !== 'ImportDeclaration')
  .map((node) => node.declaration || node).map((node) => checkpointModule.source.slice(node.start, node.end))
const writes = []
let storedRows = []
const checkpoint = vm.runInNewContext(`${declarations.join('\n')}\n({computeRunFingerprint,loadSceneCheckpoints,saveSceneCheckpoint})`, {
  crypto,
  query: () => storedRows,
  execute: (sql, params) => { writes.push({ sql, params }); return { changes: 1 } },
  console: { log() {}, warn() {} },
})

const db = new Database(config.db.path, { readonly: true })
const episode = db.prepare('SELECT DISTINCT c.episode_id AS id FROM characters c JOIN episode_script_scenes s ON s.episode_id = c.episode_id LIMIT 1').get()
assert(episode, '需要真实 UI 已保存的资产与分场数据，不能用空样本宣称真实形状回归通过')
const query = (sql, params = []) => {
  assert(/^\s*SELECT\b/i.test(sql), '真实库只能 SELECT')
  return db.prepare(sql).all(...params)
}
const queryOne = (sql, params) => query(sql, params)[0]
const sandbox = { query, queryOne, config, crypto, recordAlert() {} }
function isolateFunctions(relative, names, dependencies = {}) {
  const { source, ast } = readModule(relative)
  const nodes = ast.program.body.map((node) => node.declaration || node)
    .filter((node) => node.type === 'FunctionDeclaration' && names.includes(node.id?.name))
  assert.equal(nodes.length, names.length, `${relative} 的真实函数不能缺失`)
  return vm.runInNewContext(`${nodes.map((node) => source.slice(node.start, node.end)).join('\n')}\n({${names.join(',')}})`, { ...sandbox, ...dependencies })
}
const library = isolateFunctions('characterLibrary.js', ['charDescSourceFp', 'resolveCharacterDescriptionEnglish', 'mergeMasterIntoEpisodeCharacters'])
const sceneLoader = isolateFunctions('ai/scriptBreakdown.js', ['loadScriptSceneRows', 'parseJsonArray'])
const beatLoader = isolateFunctions('ai/scriptBeatFacts.js', ['loadEpisodeBeats'])
const { resolveStyleLabelEn } = isolateFunctions('ai/compileShot.js', ['resolveStyleLabelEn'], { stripShotLanguage })
const routeHelpers = isolateFunctions('routes/generate-script.js', ['styleCategoryOf', 'styleLabelEnOf', 'attachPropStates'], { resolveStyleLabelEn })
const carryHelpers = isolateFunctions('routes/generate-script.js', ['buildOpeningCarryNote'], { queryOne, recordAlert() {} })
function findNode(node, predicate) {
  if (!node || typeof node !== 'object') return null
  if (predicate(node)) return node
  for (const value of Object.values(node)) {
    for (const child of Array.isArray(value) ? value : [value]) {
      const found = findNode(child, predicate)
      if (found) return found
    }
  }
  return null
}
const routeModule = readModule('routes/generate-script.js')
const route = findNode(routeModule.ast, (node) => node.type === 'CallExpression'
  && node.callee?.object?.name === 'router' && node.callee?.property?.name === 'post' && node.arguments?.[0]?.value === '/storyboard')
assert(route, '必须验证当前 UI 主生成路由')
const routeBody = route.arguments[1].body.body
const assetStatementNames = new Set(['episode', 'project', 'characters', 'props', 'scenes', 'assets'])
const assetStatements = routeBody.filter((node) => node.type === 'VariableDeclaration'
  && node.declarations.some((item) => assetStatementNames.has(item.id?.name)))
assert.equal(assetStatements.length, assetStatementNames.size)
const generateCall = findNode(route, (node) => node.type === 'CallExpression' && node.callee?.name === 'generateStoryboard')
const routeInput = vm.runInNewContext(`${assetStatements.map((node) => routeModule.source.slice(node.start, node.end)).join('\n')}\n${routeModule.source.slice(generateCall.start, generateCall.end)}`, {
  ...sandbox, ...routeHelpers, ...carryHelpers, ...library, ...sceneLoader, ...beatLoader, currentBeatsForSource, episodeId: episode.id,
  makeReporter: () => () => {}, SB_TASK: { GENERATE: 'verify-only' },
  generateStoryboard: (script, style, assets, options) => ({ script, style, assets, options }),
})
const { assets, options: { scriptScenes, scriptBeats } } = routeInput
assert(assets.characters.length && assets.scenes.length && scriptScenes.length, '真实形状样本缺少角色/场景/分场')

const modelRows = query('SELECT kind, name, model_id, vision FROM ai_model_entries ORDER BY sort_order ASC, id ASC')
const model = isolateFunctions('modelConfig.js', ['getEffectiveLlm'], {
  getCache: () => ({ accounts: {}, entries: modelRows }), hasRealKey: () => false,
})
const doubaoModule = readModule('ai/doubao.js')
const fingerprintCall = findNode(doubaoModule.ast, (node) => node.type === 'VariableDeclarator' && node.id?.name === 'runFingerprint')?.init
assert.equal(fingerprintCall?.callee?.name, 'computeRunFingerprint')
const skillRules = loadSkillRules()
const runtimeInput = { ...routeInput, skillRules, taskRules: storyboardRuleContext(skillRules), config }
const inputFromRuntime = (runtime) => vm.runInNewContext(doubaoModule.source.slice(fingerprintCall.start, fingerprintCall.end), {
  ...runtime, ...model, computeRunFingerprint: (input) => input,
})
const input = inputFromRuntime(runtimeInput)
db.close()
assert(input.scriptBeats && input.rules.storyboard && input.rules.taskRules.plan)
assert.equal(input.generationSettings.styleCategory, routeInput.options.styleCategory)
assert.equal(input.generationSettings.model, model.getEffectiveLlm().model)
assert(!('enrichConcurrency' in input.generationSettings.storyboard) && !('repairConcurrency' in input.generationSettings.storyboard))
assert(!('apiKey' in input.generationSettings) && typeof input.generationSettings.model === 'string')
const fingerprint = checkpoint.computeRunFingerprint(input)
const change = (edit) => { const next = structuredClone(input); edit(next); assert.notEqual(checkpoint.computeRunFingerprint(next), fingerprint) }
change((next) => { next.assets.characters[0].description += '\nsource edit' })
change((next) => { next.assets.characters[0].description_en += '\nEnglish source edit' })
change((next) => { next.assets.characters[0].appearance = `${next.assets.characters[0].appearance || ''}\nsource appearance edit` })
change((next) => { next.assets.characters[0].description_en_source_fp = 'different-source-fingerprint' })
change((next) => { next.assets.characters[0].performance_profile += '\nperformance edit' })
change((next) => { next.assets.scenes[0].name += '\nlocation edit' })
change((next) => { next.assets.scenes[0].id = String(next.assets.scenes[0].id || '') + '-replacement' })
change((next) => { next.assets.scenes[0].spatial_context = 'changed registered spatial source' })
change((next) => { next.assets.scenes[0].description += '\nlayout edit' })
change((next) => { next.scriptScenes[0].location += '\nlocation edit' })
change((next) => { next.scriptScenes[0].cast.push(next.assets.characters[0].name) })
change((next) => { next.scriptScenes[0].time += '\nchanged scene time' })
change((next) => { next.scriptScenes[0].locationRefs = [{ sourceSceneId: next.assets.scenes[0].id || 1, localKey: 'checkpoint-support', labelZh: '已确认位置', labelEn: 'registered support', evidence: 'source evidence', sourceFingerprint: 'source-version' }] })
change((next) => { next.rules.storyboard += '\nchanged rule with same version' })
change((next) => { next.rules.taskRules.plan += '\nchanged storyboard rule' })
change((next) => { next.generationSettings.storyboard.durationMax += 1 })
change((next) => { next.generationSettings.styleCategory += '\nchanged style category' })
change((next) => { next.generationSettings.model += '\nchanged model' })
change((next) => { next.contractVersion = 'checkpoint-regression-next-contract' })

const withFact = structuredClone(input)
const key = withFact.scriptScenes[0].stableKey
withFact.scriptBeats[key] = [{ id: 1, stableKey: key, ordinal: 1, kind: 'action', sourceText: withFact.scriptScenes[0].sourceText,
  facts: [{ factId: 'checkpoint-probe', kind: 'state', type: 'changed', subject: assets.characters[0].name }], reviewStatus: 'auto' }]
const factFingerprint = checkpoint.computeRunFingerprint(withFact)
withFact.scriptBeats[key][0].facts[0].type = 'another-state'
assert.notEqual(checkpoint.computeRunFingerprint(withFact), factFingerprint)
withFact.scriptBeats[key][0].facts[0].type = 'changed'
withFact.scriptBeats[key][0].reviewStatus = 'confirmed'
assert.notEqual(checkpoint.computeRunFingerprint(withFact), factFingerprint)

const metadata = structuredClone(input)
metadata.assets.characters[0].updated_at = 'changed timestamp'
metadata.scriptScenes[0].createdAt = 'changed timestamp'
metadata.rules.syncedAt = 'changed sync timestamp'
assert.equal(checkpoint.computeRunFingerprint(metadata), fingerprint)
const reverseKeys = (object) => Object.fromEntries(Object.entries(object).reverse())
const reordered = { ...input, rules: reverseKeys(input.rules), generationSettings: reverseKeys(input.generationSettings) }
assert.equal(checkpoint.computeRunFingerprint(reordered), fingerprint)
const aliases = structuredClone(input)
aliases.assets.scenes[0].title = aliases.assets.scenes[0].name
delete aliases.assets.scenes[0].name
assert.equal(checkpoint.computeRunFingerprint(aliases), fingerprint)

// 同样的改动必须从主生成的真实调用处生效，防「模块正确、调用漏传」。
const cloneRuntime = () => structuredClone({ ...runtimeInput, options: { ...runtimeInput.options, onProgress: undefined } })
const wiredChange = (edit) => {
  const next = cloneRuntime()
  edit(next)
  assert.notEqual(checkpoint.computeRunFingerprint(inputFromRuntime(next)), fingerprint)
}
wiredChange((next) => { next.options.scriptScenes[0].cast.push(next.assets.characters[0].name) })
wiredChange((next) => { next.options.styleCategory += '\nchanged category' })
wiredChange((next) => { next.skillRules.storyboard += '\nchanged creative rule' })
wiredChange((next) => { next.config.storyboard.durationMax += 1 })
const beatRuntime = cloneRuntime()
const beatKey = beatRuntime.options.scriptScenes[0].stableKey
const requirements = [{ factId: 'checkpoint-probe', kind: 'state', type: 'changed', subject: assets.characters[0].name }]
beatRuntime.options.scriptBeats[beatKey] = [{ id: 1, stableKey: beatKey, ordinal: 1, kind: 'action',
  sourceText: beatRuntime.options.scriptScenes[0].sourceText, requirements, facts: requirements, reviewStatus: 'auto' }]
const beatRuntimeFp = checkpoint.computeRunFingerprint(inputFromRuntime(beatRuntime))
beatRuntime.options.scriptBeats[beatKey][0].requirements[0].type = 'another-state'
assert.notEqual(checkpoint.computeRunFingerprint(inputFromRuntime(beatRuntime)), beatRuntimeFp)
beatRuntime.options.scriptBeats[beatKey][0].requirements[0].type = 'changed'
beatRuntime.options.scriptBeats[beatKey][0].reviewStatus = 'confirmed'
assert.notEqual(checkpoint.computeRunFingerprint(inputFromRuntime(beatRuntime)), beatRuntimeFp)
const concurrencyOnly = cloneRuntime()
concurrencyOnly.config.storyboard.enrichConcurrency += 1
concurrencyOnly.config.storyboard.repairConcurrency += 1
assert.equal(checkpoint.computeRunFingerprint(inputFromRuntime(concurrencyOnly)), fingerprint)

const row = (sceneIndex, fp = fingerprint, json = null) => ({ scene_index: sceneIndex, scene_title: '', script_fingerprint: fp,
  scene_json: json ?? JSON.stringify({ shots: [{ shotNumber: `${sceneIndex}-1`, characters: scriptScenes[0].cast }] }),
})
storedRows = [row(1), row(2)]
assert.equal(checkpoint.loadSceneCheckpoints(episode.id, fingerprint).length, 2)
storedRows = [row(1), row(2, 'different-run')]
writes.length = 0
assert.equal(checkpoint.loadSceneCheckpoints(episode.id, fingerprint).length, 0)
assert(writes.some(({ sql }) => sql === 'DELETE FROM storyboard_scene_checkpoints WHERE episode_id = ?'))
storedRows = [row(1), row(3)]
writes.length = 0
assert.equal(checkpoint.loadSceneCheckpoints(episode.id, fingerprint).length, 1)
assert(writes.some(({ sql, params }) => sql.endsWith('scene_index >= ?') && params[1] === 2))
storedRows = [row(1), row(2, fingerprint, '{broken'), row(3)]
assert.equal(checkpoint.loadSceneCheckpoints(episode.id, fingerprint).length, 1)
storedRows = [row(1)]
assert.equal(checkpoint.loadSceneCheckpoints(episode.id, '').length, 0)
console.log(JSON.stringify({ fingerprintInputs: 'PASS', realUiRouteShape: true, actualCallForwarding: 'PASS', mixedFingerprint: 'PASS', validPrefixOnly: 'PASS', paidCalls: 0, databaseWrites: 0 }))
