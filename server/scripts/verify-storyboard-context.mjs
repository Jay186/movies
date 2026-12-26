// 只读真实库取样；间接导入的真实模块只在完整 WAL/SHM 副本初始化。LLM 被替换，不付费。
// npm run verify:storyboard-context；可加 -- --baseline <改动前的 doubao.js> 比较字符量。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { pathToFileURL, fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { config } from '../config.js'
import { selectStoryboardContextAssets } from '../ai/storyboardAssetContext.js'
import { omitRuleSections, storyboardRuleContext } from '../ai/storyboardRuleContext.js'
import { loadSkillRules, checkSkillRules } from '../ai/skillRules.js'
import { storyboardCharacterScopeRule, storyboardCreativeScopeRule } from '../ai/storyboardStateContract.js'
import { extractScriptDialogue } from '../ai/scriptBlocks.js'
import { measureDialogueLine } from '../ai/dialogueTiming.js'
import { temporaryReviewBeats } from '../ai/storyboardReviewFlow.js'
import { fixturePlanSources, semanticMockReply, semanticReviewTasks } from './storyboard-review-mocks.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const sourceUrl = pathToFileURL(path.join(root, 'ai/doubao.js')).href
const quiet = { log() {}, warn() {}, error() {} }
const records = []
const parse = (raw) => { try { return JSON.parse(raw || '[]') } catch { return [] } }
const db = new Database(config.db.path, { readonly: true })
const episodes = db.prepare('SELECT DISTINCT episode_id FROM characters').all()
const fixtures = episodes.map(({ episode_id: id }) => ({
  assets: {
    characters: db.prepare('SELECT name, name_en, description, description_en, image_url, performance_profile FROM characters WHERE episode_id = ?').all(id),
    scenes: db.prepare('SELECT title AS name, title_en, summary AS description, summary_en, image_url, prop_names, lighting_en, space_type FROM scenes WHERE episode_id = ?').all(id).map((s) => ({ ...s, props: parse(s.prop_names) })),
    props: db.prepare('SELECT name, name_en, description, description_en, image_url, owner FROM props WHERE episode_id = ?').all(id),
  },
  scenes: db.prepare('SELECT * FROM episode_script_scenes WHERE episode_id = ? ORDER BY scene_number').all(id).map((s) => ({
    id: s.id, stableKey: s.stable_key, sceneNumber: s.scene_number, title: s.title,
    sourceText: s.source_text, location: s.location, cast: parse(s.cast_json), props: parse(s.props_json),
  })),
})).filter((f) => f.scenes.length && f.assets.characters.length && f.assets.scenes.length)
db.close()
const sourceDbPath = config.db.path
const generatedRoot = path.join(root, 'generated')
fs.mkdirSync(generatedRoot, { recursive: true })
const runDir = fs.mkdtempSync(path.join(generatedRoot, 'context-verify-'))
assert(path.resolve(runDir).startsWith(path.resolve(generatedRoot) + path.sep))
const copyDbPath = path.join(runDir, 'data.db')
for (const suffix of ['', '-wal', '-shm']) {
  if (fs.existsSync(sourceDbPath + suffix)) fs.copyFileSync(sourceDbPath + suffix, copyDbPath + suffix)
}
process.env.DB_PATH = copyDbPath
config.db.path = copyDbPath
const fallbackFixture = {
  assets: {
    characters: [{ name: '验证样例角色', name_en: 'Check Actor', description: '中文外观', description_en: 'A neutral figure.' }],
    scenes: [{ name: '验证样例空间', title_en: 'Check Space', description: '中文环境', summary_en: 'A plain room.', props: [] }],
    props: [],
  },
  scenes: [{ stableKey: 'context-check', title: '验证样例空间', sourceText: '场次1：验证样例空间\n△验证样例角色观察验证样例空间。', cast: ['验证样例角色'], props: [], location: '验证样例空间' }],
}

async function loadCaptured(file, fixture) {
  const captures = []
  const knownSpeakers = fixture.assets.characters.map(({ name }) => name)
  const dialogueOf = (span) => extractScriptDialogue(span, [], { knownSpeakers })
    .map(({ speaker, text, tone }) => ({ character: speaker, text, tone, offscreen: false }))
  const shot = {
    scriptSpan: fixture.scenes[0].sourceText,
    duration: Number(config.storyboard.durationMin) || 4,
    visualIntent: '观察环境', purpose: '建立空间', goal: '让对方承认他说的是真的',
    characters: fixture.scenes[0].cast.filter((name) => fixture.assets.characters.some((c) => c.name === name)),
    sceneAssets: [fixture.assets.scenes[0].name], propAssets: fixture.scenes[0].props,
    actionIntent: { subject: fixture.assets.characters[0].name, action: '观察', target: '' },
    director: { viewpoint: '跟随观察者', composition: '环境信息在人物视线方向', revealAfterBeatOrdinals: [] },
    timingPlan: { version: 1, tailHoldSeconds: 0, events: [{
      id: 'observe', kind: 'action', phase: 'execution', after: [], offsetSeconds: 0,
      durationSeconds: Number(config.storyboard.durationMin) || 4,
      reason: '留下辨认环境的时间', visibleEvidence: '观察者的视线落在环境上',
    }] },
    shotType: '中景', cameraAngle: '侧45度', cameraMovement: '固定', shotRole: '辅助镜', dialogue: [],
  }
  // 保留真实分场和所有对白，避免为了捕获请求而把整场多人台词塞进同一镜。
  const spans = []
  let buffer = []
  for (const line of shot.scriptSpan.split('\n')) {
    if (dialogueOf(line).length && buffer.length) {
      spans.push(buffer.join('\n'))
      buffer = []
    }
    buffer.push(line)
  }
  if (buffer.length) spans.push(buffer.join('\n'))
  const segments = spans.filter((span) => span.trim()).map((scriptSpan) => {
    const dialogue = dialogueOf(scriptSpan)
    if (!dialogue.length) return { blockingPlan: '', shots: [{ ...shot, scriptSpan }] }
    const events = [{ id: 'line', kind: 'dialogue', dialogueIndex: 0, after: [], offsetSeconds: 0, reason: '保留原文台词' }]
    const speech = measureDialogueLine(dialogue[0]).planSeconds
    if (Math.ceil(speech) < shot.duration) events.push({
      id: 'hold', kind: 'hold', after: ['line'], offsetSeconds: 0,
      durationSeconds: shot.duration - speech, reason: '保留说完后读到表情的时间',
    })
    return { blockingPlan: '', shots: [{ ...shot, scriptSpan, dialogue,
      timingPlan: { ...shot.timingPlan, events } }] }
  })
  const capture = async (messages, options = {}) => {
    const task = options.usageContext?.task
    captures.push({ task, messages: structuredClone(messages) })
    if (semanticReviewTasks.has(task)) return semanticMockReply(messages, options)
    if (task === 'storyboard-plan') return JSON.stringify(fixturePlanSources({ title: fixture.scenes[0].title, segments }, temporaryReviewBeats(fixture.scenes[0].sourceText)))
    // 单镜入口的首个请求即停止；不模拟创作质量、不进入翻译/写库阶段。
    throw new Error('CAPTURE_ONLY')
  }
  const sandbox = vm.createContext({ __captureChat: capture, console: quiet, setTimeout, clearTimeout, Buffer, URL })
  const src = fs.readFileSync(file, 'utf8').replace('export async function chatCompletion(', 'async function disabledChatCompletion(')
    + '\nexport const chatCompletion = __captureChat\n'
  const mod = new vm.SourceTextModule(src, { context: sandbox, identifier: sourceUrl })
  const cache = new Map()
  await mod.link(async (specifier, referencing) => {
    const url = specifier.startsWith('.') ? new URL(specifier, referencing.identifier).href : specifier
    if (!cache.has(url)) {
      const exports = await import(url)
      cache.set(url, new vm.SyntheticModule(Object.keys(exports), function () {
        for (const name of Object.keys(exports)) this.setExport(name, exports[name])
      }, { context: sandbox, identifier: url }))
    }
    return cache.get(url)
  })
  await mod.evaluate()
  const api = mod.namespace
  let mainError
  await api.generateStoryboard(fixture.scenes[0].sourceText, '', fixture.assets, { scriptScenes: [fixture.scenes[0]] }).catch((e) => { mainError = e })
  assert(captures.some((c) => c.task === 'storyboard'), '主入口必须走到逐镜请求: ' + (mainError?.message || ''))
  if (path.resolve(file) === path.resolve(root, 'ai/doubao.js')) {
    assert(captures.some((c) => c.task === 'storyboard-source-prepare'), '当前主入口必须准备真实原文拍点基线')
    assert(captures.some((c) => c.task === 'storyboard-plan-review'), '当前主入口必须让计划经过新语义复核管道')
  }
  await api.regenerateShot({ current: { ...shot, description: shot.visualIntent }, scriptSpan: shot.scriptSpan }, fixture.assets).catch(() => {})
  await api.generateStoryboardFromFile('镜头1\n画面：' + shot.scriptSpan, '', fixture.assets).catch(() => {})
  return { api, captures, shot }
}

const baselineIndex = process.argv.indexOf('--baseline')
const beforePath = baselineIndex >= 0 ? process.argv[baselineIndex + 1] : null
if (baselineIndex >= 0) assert(beforePath && fs.existsSync(beforePath), '找不到 --baseline 文件')
const afterPath = path.join(root, 'ai/doubao.js')
for (const fixture of fixtures) {
  const before = beforePath ? await loadCaptured(beforePath, fixture) : null
  const after = await loadCaptured(afterPath, fixture)
  for (const task of ['storyboard-plan', 'storyboard', 'shot-regenerate']) {
    const first = (calls) => calls.find((c) => c.task === task)
    assert(first(after.captures), '缺入口请求: ' + task)
    if (!before) continue
    assert(first(before.captures), '基线缺入口请求: ' + task)
    const size = (call) => call.messages.reduce((sum, m) => sum + m.content.length, 0)
    const oldChars = size(first(before.captures)), newChars = size(first(after.captures))
    records.push({ task, before: oldChars, after: newChars, reduction: ((oldChars - newChars) / oldChars * 100).toFixed(1) + '%' })
    assert(newChars < oldChars, task + ' 上下文应缩小')
  }
  const creative = after.captures.find((c) => c.task === 'storyboard').messages[0].content
  const planPrompt = after.captures.find((c) => c.task === 'storyboard-plan').messages[0].content
  assert(planPrompt.includes('cameraAngle 必须从') && planPrompt.includes('中选择一个单值，俯仰单独写 cameraElevation'),
    '规划必须明确机位单值契约，不能只列字段名称')
  assert(!creative.includes('中文对照：'))
  for (const c of fixture.assets.characters) {
    if (c.description && c.description_en) assert(!creative.includes(c.description_en), '中文请求不得重复英文外观')
  }
  const imported = after.captures.filter((c) => c.task === 'storyboard').find((c) => c.messages[0].content.includes('分镜结构规整器'))
  assert(imported, '文件导入入口未捕获')
  const regenerated = after.captures.find((c) => c.task === 'shot-regenerate')
  const creativeRequest = after.captures.find((c) => c.task === 'storyboard')
  for (const request of [creativeRequest, regenerated, imported]) {
    const prompt = request.messages[0].content
    assert(prompt.includes(storyboardCharacterScopeRule()), '三条真实生产请求必须注入共享可见角色范围，不能只列主要表演者')
    assert(prompt.includes(storyboardCreativeScopeRule()), '三条真实生产请求必须区分开场、动作与中文末帧，持续物理关系不能被裁切解除')
    assert(!/^\s*-\s*(?:initialState|finalState|finalLight|characterPresence)\s*:/m.test(prompt),
      '现行生产请求不能重新声明已退役结构表输出字段')
  }
  for (const request of [creativeRequest, regenerated]) {
    const prompt = request.messages[0].content
    // 创作字段清单以 doubao.js 的 CREATIVE_TEXT_FIELDS 为准（2026-12-08 补入 soundEffects：音效与人声分栏）。
    // 契约再变时同步更新这里的字面量。
    assert(prompt.includes('你只输出 description、actionNote、dialogue、humanVoice、soundEffects、finalFrame 共 6 个字段，禁止输出其他镜头字段'),
      '主生成与单镜重生成必须锁定现行六字段创作契约（含 soundEffects）')
    assert(prompt.includes('不再输出 initialState / finalState / finalLight / characterPresence / actionIntent.stateChanges 等结构表'),
      '创作契约必须明确覆盖快照中的旧结构表口径')
  }
  assert(imported.messages[0].content.includes('原稿已明确的末帧事实必须保留')
    && imported.messages[0].content.includes('不编造新状态'), '文件导入必须忠实保留原有末帧，不能为补字段编造状态')
  assert(!imported.messages[0].content.includes('中文对照：'))
  for (const group of ['characters', 'scenes', 'props']) for (const a of fixture.assets[group]) {
    assert(imported.messages[0].content.includes(a.name), '导入应保留全部名称')
  }
}

// 使用实际库的字段/JSON形状，再补充遗漏风险；标记详情只用于判断请求有没有泄漏无关资料。
const fixture = fixtures[0] || fallbackFixture
const baseChar = fixture.assets.characters[0], baseScene = fixture.assets.scenes[0], baseProp = fixture.assets.props[0] || { name: '测试道具' }
const character = (i) => ({ ...baseChar, name: `验证角色${i}`, name_en: `Check Actor ${i}`, description: `角色详情${i}`, description_en: `Actor details ${i}`, performance_profile: `表演档案${i}` })
const prop = (i) => ({ ...baseProp, name: `验证道具${i}`, name_en: `Check Prop ${i}`, description: `道具详情${i}`, description_en: `Prop details ${i}` })
const assets = {
  characters: Array.from({ length: 9 }, (_, i) => character(i)),
  scenes: [0, 1].map((i) => ({ ...baseScene, name: `验证空间${i}`, title_en: `Check Space ${i}`, description: `空间详情${i}`, summary_en: `Space details ${i}`, props: [prop(i).name] })),
  props: Array.from({ length: 4 }, (_, i) => prop(i)),
}
const snapshot = JSON.stringify(assets)
const current = {
  characters: JSON.stringify([assets.characters[0].name]), scene_assets: JSON.stringify([assets.scenes[0].name]), prop_assets: '[]',
  dialogue: JSON.stringify([{ character: assets.characters[1].name, text: '对白', offscreen: true }]),
  action_intent_json: JSON.stringify({ subject: assets.characters[0].name, action: '观察', target: assets.props[2].name }),
  character_presence_json: JSON.stringify([{ name: assets.characters[2].name, mode: 'partial', parts: ['shoulder'], sameInstance: true }]),
  shot_relations_json: JSON.stringify([{ a: assets.characters[0].name, b: assets.characters[3].name, type: 'facing' }]),
  final_state_json: JSON.stringify([{ name: assets.characters[0].name, holding: assets.props[3].name }]),
}
const context = { current, prev: { characters: JSON.stringify([assets.characters[4].name]) },
  next: { world_state_in: `@${assets.characters[5].name}：画面外` },
  beatFacts: [{ facts: [{ subject: assets.characters[6].name, object: assets.characters[0].name }] }],
  blockingPlan: `前景为${assets.characters[7].name}的肩背`,
}
const selected = selectStoryboardContextAssets(assets, context)
assert.deepEqual(selected.characters.map((c) => c.name), assets.characters.slice(0, 8).map((c) => c.name))
assert.deepEqual(selected.scenes.map((s) => s.name), [assets.scenes[0].name])
assert.deepEqual(selected.props.map((p) => p.name), [0, 2, 3].map((i) => assets.props[i].name))
assert.equal(JSON.stringify(assets), snapshot, '原始资产集不可被修改')
const { api } = await loadCaptured(afterPath, fixture)
const prompt = api.buildAssetListPrompt(assets, '', { context })
assert(prompt.includes(assets.characters[8].name), '无关角色仍应存在合法名称索引')
assert(!prompt.includes(assets.characters[8].description), '无关详情不得进入请求')
assert(!prompt.includes(assets.characters[8].performance_profile), '无关表演档案不得进入请求')
assert(!prompt.includes(assets.scenes[1].description))
assert(!prompt.includes(assets.props[1].description))
const faceAssets = { characters: [{ ...assets.characters[0], description: '豆豆眼外观', description_en: 'A figure with dot eyes.' }], scenes: [], props: [] }
assert(api.buildAssetListPrompt(faceAssets, '').includes('极简脸表演约束'), '去重不能丢失英文外观里的极简脸判据')
assert(!api.buildAssetListPrompt(faceAssets, '', { faceRule: false }).includes('极简脸表演约束'), '文件忠实规整不注入脸部创作约束')
for (const legacy of [{ current: {} }, { current: { characters: '坏JSON', scene_assets: '[]' } },
  { scene: { cast: [], props: [], location: '未登记空间' } }, { current: { characters: ['未登记角色'] } }]) {
  const fallback = selectStoryboardContextAssets(assets, legacy)
  assert.equal(fallback.characters.length, assets.characters.length)
  assert.equal(fallback.scenes.length, assets.scenes.length)
  assert.equal(fallback.props.length, assets.props.length)
}
const scopedScene = selectStoryboardContextAssets(assets, { scene: { cast: [assets.characters[0].name], props: [assets.props[2].name], location: assets.scenes[0].name } })
assert.equal(scopedScene.characters.length, 1)
assert.equal(scopedScene.scenes.length, 1)
// 专档注入检查用的最小分场与资产行形状（mock 只替代收费调用）。
const enrichFixture = {
  assets,
  scenes: [{ ...fixture.scenes[0], cast: [assets.characters[0].name], props: [assets.props[0].name], location: assets.scenes[0].name }],
}
const rules = loadSkillRules(), views = storyboardRuleContext(rules)
assert.deepEqual(checkSkillRules(), [], '工程规则快照的全部指纹必须通过启动检查')
for (const [key, source, tag] of [
  ['combatReal', `@${assets.characters[0].name}在拳击擂台上挥拳攻击，@${assets.characters[1].name}格挡后反击。`, 'skill_combat_real_rules'],
  ['combatXuanhuan', `修仙宗门弟子@${assets.characters[0].name}拔剑斗法，@${assets.characters[1].name}催动剑阵反击。`, 'skill_combat_xuanhuan_rules'],
]) {
  const combatFixture = structuredClone(enrichFixture)
  combatFixture.scenes[0].sourceText = `1-1 夜 内 ${combatFixture.scenes[0].title || combatFixture.scenes[0].location}\n人物：${combatFixture.scenes[0].cast.join(' ')}\n△${source}`
  const run = await loadCaptured(afterPath, combatFixture)
  for (const task of ['storyboard', 'shot-regenerate']) {
    const request = run.captures.find((entry) => entry.task === task)?.messages[0].content || ''
    assert(request.includes(`<${tag}>`) && request.includes(rules[key]), '实际主生成与单镜重生成必须注入对应专档原文')
    assert(request.includes('scope') && request.includes('持续动作冲突'), '专档请求必须按显式保持范围执行')
    assert(!request.includes('段末保持姿态与站位、末 1 秒画面定格') && !request.includes('末镜末 1 秒全体保持姿态与站位、动作完全静止'), '专档请求不能恢复强制尾秒全体静止')
  }
}
assert(views.plan.length < rules.storyboard.length)
for (const title of ['## 一、场景空间适配', '## 四、短剧视感机位体系', '### 12.1 铁律', '## 十三、对话戏节奏律', '## 十四、人物表演约束', '## 十六、衔接约束', '## 十八、音频约束', '## 十九、画面质感接口']) assert(views.plan.includes(title))
assert.equal(omitRuleSections(rules.storyboard, ['新版不存在的标题']), rules.storyboard)
assert.equal(omitRuleSections('## 保留\n规则\n```\n## 删除\n```\n', ['删除']), '## 保留\n规则\n```\n## 删除\n```\n')
assert.equal(omitRuleSections('## 保留\r\nA\r\n## 删除\r\nB\r\n### 子项\r\nC\r\n## 留下\r\nD', ['删除']), '## 保留\r\nA\r\n## 留下\r\nD')
console.log(JSON.stringify({ actualFixtures: fixtures.length, capturedRequests: records, checks: '三生产路径可见角色/持续物理关系契约、六字段创作/忠实导入与结构表退役约束、双语去重、资产关联与旧数据回退、规则任务裁剪、专档显式保持范围与规则指纹启动检查均通过', paidCalls: 0 }, null, 2))
const { getDB } = await import('../db.js')
assert.equal(path.resolve(getDB().name), path.resolve(copyDbPath), '任何间接数据库初始化都必须在副本')
getDB().close()
fs.rmSync(runDir, { recursive: true })
