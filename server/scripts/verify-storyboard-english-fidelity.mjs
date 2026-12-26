// 真实 UI 快照形状 + 实际模块的 CPU 隔离回放。LLM/DB 均为明确的测试替身，不发网络、不写正式库。
// node --experimental-vm-modules scripts/verify-storyboard-english-fidelity.mjs generated/<audit>/source.json
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { config } from '../config.js'

const root = path.resolve(import.meta.dirname, '..')
const fixturePath = path.resolve(process.argv[2] || '')
assert(fixturePath.startsWith(path.join(root, 'generated') + path.sep), '需要 generated 内真实 UI 快照 source.json')
const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'))
assert(fixture.shots?.length && fixture.assets?.characters?.length, '快照须包含真实镜头和资产')
const nameMap = new Map([
  ...fixture.assets.characters.map((row) => [row.name, row.name_en]),
  ...fixture.assets.scenes.map((row) => [row.title, row.title_en]),
  ...fixture.assets.props.map((row) => [row.name, row.name_en]),
].filter(([zh, en]) => zh && en))
const faces = fixture.assets.characters.map((row) => ({ name: row.name, face: row.description_en }))
const quiet = { log() {}, warn() {}, error() {} }
let dbWrites = 0
let queryShots = fixture.shots
const pending = []
const requests = []
const alerts = []
const chat = async (messages, options = {}) => {
  requests.push(messages)
  assert(pending.length, '测试未提供模型回复，禁止外部调用')
  const value = pending.shift()
  if (value instanceof Error) throw value
  return typeof value === 'string' ? (options.returnMeta ? { text: value, finishReason: 'stop' } : value) : value(messages)
}
async function loadModule(entry, overrides = {}) {
  const context = vm.createContext({ console: quiet, setTimeout: (fn) => { fn(); return 0 }, URL, Map, Set, Buffer, process: { env: {} } })
  const modules = new Map()
  const synthetic = (identifier, values) => {
    if (!modules.has(identifier)) modules.set(identifier, new vm.SyntheticModule(Object.keys(values), function () { for (const [key, value] of Object.entries(values)) this.setExport(key, value) }, { context, identifier }))
    return modules.get(identifier)
  }
  const special = {
    [path.join(root, 'db.js')]: { query: (sql) => {
      if (sql.includes('FROM shots')) return queryShots.map((s) => ({ ...s }))
      if (sql.includes('FROM characters')) return fixture.assets.characters
      if (sql.includes('FROM scenes')) return fixture.assets.scenes
      if (sql.includes('FROM props')) return fixture.assets.props
      return []
    }, queryOne: () => null, execute: () => { dbWrites++; throw new Error('验证禁止写库') } },
    [path.join(root, 'config.js')]: { config },
    [path.join(root, 'ai/doubao.js')]: { chatCompletion: chat },
    [path.join(root, 'ai/alerts.js')]: { recordAlert: (x) => alerts.push(x), clearAlertsByRef() {} },
    ...overrides,
  }
  async function resolve(specifier, parent) {
    if (specifier.startsWith('node:')) return synthetic(specifier, await import(specifier))
    const file = path.resolve(path.dirname(parent.identifier), specifier)
    if (special[file]) return synthetic(file, special[file])
    if (!modules.has(file)) modules.set(file, new vm.SourceTextModule(fs.readFileSync(file, 'utf8'), { context, identifier: file, initializeImportMeta: (meta) => { meta.dirname = path.dirname(file); meta.url = new URL('file:///' + file.replaceAll('\\', '/')).href } }))
    return modules.get(file)
  }
  const mod = await resolve('./' + path.basename(entry), { identifier: path.join(path.dirname(entry), '__entry__.js') })
  await mod.link(resolve)
  await mod.evaluate()
  return mod.namespace
}

const translator = await loadModule(path.join(root, 'ai/h3PromptTranslator.js'))
const sample = fixture.shots.find((s) => s.action_note && JSON.parse(s.characters || '[]').length > 1)
assert(sample, '真实快照需有多人动作镜头')
const noNames = { ...sample, description: '角色在床上。', action_note: '手臂展开，嘴角上扬，尾巴翘起。', goal: '', world_state_in: '', world_state_out: '', world_state_in_en: '', world_state_out_en: '', final_frame: '', characters: '[]', scene_assets: '[]', prop_assets: '[]', overall_soundscape: '', sound_effects: '', human_voice: '', non_diegetic_music: '', dialogue: [], emotion_tone: '' }
const output = { description_en: 'The character rests on the bed.', action_note_en: 'Its arms open.' }
pending.push(JSON.stringify(output), JSON.stringify({ description_en: 'UNREQUESTED CHANGE', action_note_en: 'Its arms open, the corners of its mouth rise and its tail lifts.' }))
const translated = await translator.translateShotFields(noNames)
assert.equal(translated.failed, false)
assert.equal(translated.description_en, output.description_en, '定向修复不能覆盖已验收画面')
assert.equal(requests.length, 2)
assert(requests[1][1].content.includes('action_note_en'))
assert(!requests[1][1].content.includes('画面描述：'), '修复不重发整批创作输入')
assert(!requests[0][0].content.includes('300-380'), '不得凑最低词数')
assert(requests[0][0].content.includes('不设最低词数'))

// 普通中文漏译不能“删掉后标成功”；两次仍失败时保留其他合格字段，明确报告字段原因。
const cjkSource = { ...noNames, description: '角色在另一处床上。' }
pending.push(JSON.stringify({ description_en: 'A character rests.', action_note_en: 'Its arms open, 嘴角上扬, and tail lifts.' }), JSON.stringify({ action_note_en: 'Its arms open, 嘴角上扬, and tail lifts.' }))
const rejected = await translator.translateShotFields(cjkSource)
assert.equal(rejected.failed, true)
assert.equal(rejected.description_en, 'A character rests.')
assert.equal(rejected.action_note_en, '')
assert(rejected.failures.some((f) => f.field === 'action_note_en' && f.reason.includes('中文正文')))
pending.push(JSON.stringify({ action_note_en: 'Its arms open, the corners of its mouth rise and its tail lifts.' }))
const retryAt = requests.length
const recovered = await translator.translateShotFields(cjkSource)
assert.equal(recovered.failed, false)
assert.equal(recovered.description_en, rejected.description_en, '外层重试也须复用同源合格字段')
assert.equal(requests.length - retryAt, 1)

// 正式 9 镜原形状用于同源FP升级识别，实体名归一必须先于每个出口闸。
const guardInputs = []
const guard = async (obj) => { guardInputs.push({ ...obj }); return [] }
let compiledReply = null
const english = await loadModule(path.join(root, 'ai/shotEnglish.js'), {
  [path.join(root, 'ai/h3PromptTranslator.js')]: { translateShotFields: async () => ({ ...compiledReply }), shotTranslatorPromptVersion: translator.shotTranslatorPromptVersion },
  [path.join(root, 'ai/positivePhrasing.js')]: { enforcePositivePhrasing: guard },
  [path.join(root, 'ai/faceFeatureGuard.js')]: { enforceFaceFeatureConsistency: guard, declaredFacesOf: () => faces },
  [path.join(root, 'ai/renderMediumGuard.js')]: { enforceRenderMediumConsistency: guard },
})
const named = fixture.assets.characters.find((c) => c.name && c.name_en)
assert(named)
const gloss = { description_en: `${named.name_en} (${named.name}) rests.`, action_note_en: 'It moves (普通漏译正文).' }
const glossFailures = english.normalizeTranslatedAssetNames(gloss, nameMap)
assert(!gloss.description_en.includes(named.name))
assert(glossFailures.some((f) => f.field === 'action_note_en'), '普通中文注脚不能冒充专名注脚被静默删除')
compiledReply = { description_en: `${named.name} rests.`, action_note_en: `${named.name} moves its hand.`, failed: false }
const shortShot = { ...sample, description: `${named.name}躺着。`, action_note: `${named.name}移手。`, goal: '', overall_soundscape: '', sound_effects: '', human_voice: '', non_diegetic_music: '', final_frame: '', world_state_in: '', world_state_out: '', world_state_in_en: '', world_state_out_en: '', dialogue: '[]' }
const prepared = await english.compileShotEnglish(shortShot, { persist: false, force: true })
assert.equal(prepared.ok, true)
assert(guardInputs.length >= 3)
assert(guardInputs.every((x) => !JSON.stringify(x).includes(named.name)), '出口闸输入不能再有合法中文名')
compiledReply = { description_en: `${named.name} rests，普通漏译正文。`, action_note_en: `${named.name} moves its hand.`, failed: false }
const unready = await english.compileShotEnglish(shortShot, { persist: false, force: true })
assert.equal(unready.ok, false)
assert.equal(unready.englishSourceFp, '')
assert(unready.failures.some((f) => f.code === 'UNTRANSLATED_CJK'))

const historical = fixture.shots.filter((s) => s.english_source_fp && english.shotEnglishComplete(s))
assert(historical.length)
for (const s of historical) {
  assert.equal(english.shotEnglishUpgradeOnly(s), true, '真实旧版同源行仅版本过期')
  assert.equal(english.shotEnglishUpgradeOnly({ ...s, action_note: s.action_note + '动作变化。' }), false, '实质源变不能冒充仅版本升级')
}
queryShots = historical
const syncStats = await english.syncEpisodeEnglish(sample.episode_id)
queryShots = fixture.shots
assert.equal(syncStats.pendingVersion, historical.length)

const medium = await loadModule(path.join(root, 'ai/renderMediumGuard.js'), {
  [path.join(root, 'ai/faceFeatureGuard.js')]: { declaredFacesOf: () => faces },
})
const dir = path.dirname(fixturePath)
const promptFiles = fs.readdirSync(dir).filter((name) => /^h3-segment-\d+\.txt$/.test(name))
assert(promptFiles.length, '需包含真实末端 H3 prompt，不能只验证理想输入')
let realConflicts = 0
for (const name of promptFiles) {
  const text = fs.readFileSync(path.join(dir, name), 'utf8')
  const hits = medium.scanMediumConflicts(text, { skipLocked: true })
  assert(!hits.some((hit) => hit.sentence === 'The texture appears fluffy and warm.'), '被子多句定义不得误归角色')
  realConflicts += hits.length
}
const classified = medium.scanMediumConflicts('detailed_description:\n[Shot 2] The white fur catches the light. Both figures are devoid of fur texture.')
assert.equal(classified[0].classification, 'positive_conflict')
assert.equal(classified[1].classification, 'negated_mention')
assert.equal(classified[0].source.localShotIndex, 2)
assert.equal(classified[0].source.field, 'detailed_description')
const mediumShot = fixture.shots.find((s) => /bokeh/i.test(s.description_en || ''))
assert(mediumShot)
const mediumFields = { description_en: mediumShot.description_en }
const flagged = medium.findMediumConflictSentences(mediumFields.description_en)
pending.push(JSON.stringify({ rewrites: flagged.map(({ sentence }) => ({ original: sentence, rewritten: 'The surface is rendered as clear outlines and smooth, flat color blocks.' })) }))
const corrected = await medium.enforceRenderMediumConsistency(mediumFields, { shot: mediumShot })
assert(corrected.length && corrected.every((r) => r.ok), '真实问题字段经合格改写应能通过实际材质guard')
assert.equal(medium.scanMediumConflicts(mediumFields.description_en).length, 0)
assert.equal(dbWrites, 0)
assert.equal(pending.length, 0)
console.log(JSON.stringify({ realShots: fixture.shots.length, historicalUpgradeOnly: historical.length, promptFiles: promptFiles.length, realConflicts, targetedRepairPreservesAccepted: true, ordinaryCjkRejected: true, namesBeforeGuards: true, externalCalls: 0, productionWrites: 0 }))
