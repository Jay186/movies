// 从真实数据形状重放主生成。仅替换模型响应，所有数据库访问发生在完整副本。
// node --experimental-vm-modules server/scripts/verify-storyboard-director.mjs [--db PATH] [--episode ID] [--captured-plan PATH] [--captured-invalid-plan PATH] [--captured-creative PATH] ...
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { config } from '../config.js'
import { buildScriptBeats } from '../ai/scriptBeats.js'
import { parseScriptDocument } from '../ai/scriptDocument.js'
import { extractScriptDialogue } from '../ai/scriptBlocks.js'
import { measureDialogueLine } from '../ai/dialogueTiming.js'
import { prepareDirectorShot, splitOverlongDirectorSegment } from '../ai/storyboardDirectorPlan.js'
import { shotTimingEvaluation } from '../ai/shotTimingPlan.js'
import { extractFirstJson } from '../ai/shared.js'
import { STATE_CHANGE_FIELDS } from '../../shared/storyboardState.js'
import { isMainAnchorShot } from '../ai/anchorSignatures.js'
import { computeSpanCoverageGaps } from '../ai/spanCoverage.js'
import { fixturePlanSources, semanticMockReply, semanticReviewTasks } from './storyboard-review-mocks.mjs'

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const generatedDir = path.join(serverDir, 'generated')
const sourceFile = path.join(serverDir, 'ai', 'doubao.js')
const sourceUrl = pathToFileURL(sourceFile).href
const routeSource = fs.readFileSync(path.join(serverDir, 'routes', 'generate-script.js'), 'utf8')
function sceneAssetQueryFor(endpoint) {
  const route = routeSource.split("router.post('" + endpoint + "',")[1]?.split('router.post(')[0] || ''
  const sql = route.match(/query\('(SELECT [^'\n]* FROM scenes WHERE episode_id = \?)'/)?.[1]
  assert(sql, '未找到分镜入口的场景资产查询 ' + endpoint)
  return sql
}
const sceneAssetQuery = sceneAssetQueryFor('/storyboard')
const fileSceneAssetQuery = sceneAssetQueryFor('/storyboard-from-file')
const captureOnly = new Error('CAPTURE_ONLY')
const stopBeforeEnglish = new Error('CAPTURED_ENGLISH_INPUT')
const option = (name) => {
  const index = process.argv.indexOf(name)
  if (index < 0) return null
  assert(process.argv[index + 1], '缺少 ' + name + ' 参数值')
  return process.argv[index + 1]
}
const sourceDb = path.resolve(option('--db') || config.db.path)
const explicitEpisode = option('--episode')
const capturedPlans = process.argv.flatMap((arg, index) => arg === '--captured-plan'
  ? [fixturePlanSources(JSON.parse(fs.readFileSync(process.argv[index + 1], 'utf8')))] : [])
const capturedInvalidPlans = process.argv.flatMap((arg, index) => arg === '--captured-invalid-plan'
  ? [fixturePlanSources(JSON.parse(fs.readFileSync(process.argv[index + 1], 'utf8')))] : [])
const capturedCreative = process.argv.flatMap((arg, index) => {
  if (arg !== '--captured-creative') return []
  const response = JSON.parse(extractFirstJson(fs.readFileSync(process.argv[index + 1], 'utf8')))
  return [response.shot || response]
})
assert(!capturedCreative.length || capturedPlans.length === 1,
  '重放单镜响应时，请选同集同镜的一份规划，确保镜头状态引用的目录一致')
const minimum = Math.max(config.storyboard.durationMin, config.storyboard.cutDurationMin)
const maximum = Math.min(config.storyboard.durationMax, config.storyboard.cutDurationMax)
const quiet = { log() {}, warn() {}, error() {} }
const readList = (raw) => { try { return JSON.parse(raw || '[]') } catch { return [] } }

fs.mkdirSync(generatedDir, { recursive: true })
const runDir = fs.mkdtempSync(path.join(generatedDir, 'director-verify-'))
assert.equal(path.dirname(path.resolve(runDir)), path.resolve(generatedDir))
const copyDb = path.join(runDir, 'data.db')

async function loadGeneration(replies, creativeReply, englishReply, reviewMocks = {}) {
  const captures = []
  const outputs = [...replies]
  const captureChat = async (messages, options = {}) => {
    const task = options.usageContext?.task
    captures.push({ task, messages: structuredClone(messages) })
    if (semanticReviewTasks.has(task)) return reviewMocks[task]
      ? reviewMocks[task](messages, options) : semanticMockReply(messages, options)
    if (task === 'storyboard-plan') {
      assert(outputs.length, '出现计划外的模型请求')
      return JSON.stringify(fixturePlanSources(outputs.shift()))
    }
    if (task === 'storyboard' && creativeReply) {
      const reply = typeof creativeReply === 'function' ? creativeReply(messages) : creativeReply
      return { text: JSON.stringify({ shot: reply }), finishReason: 'stop' }
    }
    if (task === 'storyboard-enrich' && englishReply) {
      return 'Module 1 [Shot Declaration] Visual style lock: natural cinematic realism. The actors stand in the specified location.\n'
        + 'Module 2 [Style & Character Lock] Registered character assets.\n'
        + 'Module 3 [Environment Freeze] Registered scene assets.\n'
        + 'Module 4 [Timeline Action] At 00:00.000, the actors follow the planned action.\n'
        + 'Module 5 [Prop Declaration] No props are held.\n'
        + 'Module 6 [Final Frame] The final frame: the actors retain their standing poses.'
    }
    // 补全器可走自己的确定性回退。仍保留真实的补全请求以便断言。
    throw captureOnly
  }
  // 与宿主校验器共享 Set 构造器，保留正式 ESM 运行时 instanceof Set 判断。
  const sandbox = vm.createContext({ __captureChat: captureChat, console: quiet, setTimeout, clearTimeout, Buffer, URL, Set })
  const source = fs.readFileSync(sourceFile, 'utf8').replace('export async function chatCompletion(', 'async function disabledChatCompletion(')
    + '\nexport const chatCompletion = __captureChat\n'
  const cache = new Map()
  const englishInputs = []
  const makeModule = (url, exports) => new vm.SyntheticModule(Object.keys(exports), function () {
    for (const key of Object.keys(exports)) this.setExport(key, exports[key])
  }, { context: sandbox, identifier: url })
  const mod = new vm.SourceTextModule(source, {
    context: sandbox, identifier: sourceUrl,
    async importModuleDynamically(specifier) {
      assert.equal(specifier, './shotEnglish.js', '验证期间不能加载未知动态模块')
      const target = makeModule(specifier, { compileShotEnglish(input) {
        englishInputs.push(structuredClone(input))
        if (englishReply) return englishReply(input)
        throw stopBeforeEnglish
      } })
      await target.link(() => { throw new Error('验证替代模块没有依赖') })
      await target.evaluate()
      return target
    },
  })
  await mod.link(async (specifier, referencing) => {
    const url = specifier.startsWith('.') ? new URL(specifier, referencing.identifier).href : specifier
    if (!cache.has(url)) {
      const exports = await import(url)
      if (url === 'node:fs') {
        const privateFs = Object.create(exports.default)
        // 规划失败的原文诊断集中留在本次回放目录。
        privateFs.mkdirSync = (_dir, options) => fs.mkdirSync(runDir, options)
        privateFs.writeFileSync = (filename, ...args) => fs.writeFileSync(path.join(runDir, path.basename(filename)), ...args)
        cache.set(url, makeModule(url, { ...exports, default: privateFs }))
      } else cache.set(url, makeModule(url, exports))
    }
    return cache.get(url)
  })
  await mod.evaluate()
  return {
    captures,
    englishInputs,
    generate: (fixture) => mod.namespace.generateStoryboard(fixture.script, fixture.style, fixture.assets, fixture.options),
  }
}

function assertPipelineTasks(run, expected, planReviews = 1) {
  const all = run.captures.map(({ task }) => task)
  assert.deepEqual(all.filter((task) => !semanticReviewTasks.has(task)), expected)
  assert.equal(all.filter((task) => task === 'storyboard-source-prepare').length, 1, '本场原文基线应准备一次')
  assert.equal(all.filter((task) => task === 'storyboard-plan-review').length, planReviews, '合法计划必须经过语义复核，非法结构不能绕过计划门')
  assert.equal(all.filter((task) => task === 'storyboard-creative-review').length, 0, '本用例在创作/英文捕获点停止，不应声称已完成场级创作复核')
}

const execution = (id, evidence, durationSeconds, after = []) => ({
  id, kind: 'action', phase: 'execution', visibleEvidence: evidence, reason: '动作须在观众能辨认后完成',
  after, offsetSeconds: 0, durationSeconds,
})
const dialogueEvent = (id, dialogueIndex, after = []) => ({
  id, kind: 'dialogue', dialogueIndex, after, offsetSeconds: 0,
  reason: '保留完整原文台词',
})
const outline = (scene, shots, alternativeSegments) => ({
  title: scene.title, locationRefs: [], segments: shots.map((shot) => ({ shots: [shot] })),
  ...(alternativeSegments ? { alternativeSegments } : {}),
})
function shotFor({ subject, scene, span, beats, action, events, causeSpan = '', viewpoint, composition, revealAfterBeatOrdinals = [], knownSpeakers = [subject] }) {
  return {
    scriptSpan: span, scriptBeatIds: beats, characters: [subject], sceneAssets: [scene], propAssets: [],
    dialogue: extractScriptDialogue(span, [], { knownSpeakers }).map((line) => ({ character: line.speaker, text: line.text, tone: line.tone, offscreen: false })),
    visualIntent: action, purpose: '让观众看清本拍的变化', goal: '让对方承认他说的是真的', duration: maximum,
    shotRole: '辅助镜', shotType: '中景', cameraAngle: '侧45度', cameraElevation: '平视', cameraMovement: '固定',
    actionIntent: { subject, action, target: '', causeSpan },
    director: { viewpoint, composition, revealAfterBeatOrdinals },
    timingPlan: { version: 1, tailHoldSeconds: 0, events: events.map((event) => ({ ...event,
      sourceRefs: beats.map((beatOrdinal) => ({ beatOrdinal })),
      ...(['action', 'hold'].includes(event.kind) ? { subjects: [subject] } : {}),
    })) },
  }
}

function syntheticFixture(subject = '祁越') {
  const sceneName = '废弃气象站', propName = '铜钥匙'
  const dialogue = subject + '（低声）：“我明白了。”'
  const action = '△' + subject + '听到自己的声音落下，握紧外套。'
  const reveal = '△' + subject + '翻开布包，看见那枚铜钥匙。'
  const script = ['1-1 夜 内 ' + sceneName, '人物：' + subject, dialogue, action, reveal].join('\n')
  const document = parseScriptDocument(script, { stableKeys: ['weather-station-replay'] })
  const storedScene = document.scenes[0]
  assert(storedScene?.stableKey, '未通过真实剧本解析得到分场')
  const scene = { id: 801, stableKey: storedScene.stableKey, title: sceneName, sceneNumber: 1,
    sourceText: script, cast: [subject], props: [propName], location: sceneName, beat: '转折' }
  const beats = buildScriptBeats(document).map((beat, index) => ({
    ...beat, id: 908 + index * 3, facts: [], requirements: [], reviewStatus: 'auto',
  }))
  assert.deepEqual(beats.map(({ kind }) => kind), ['dialogue', 'action', 'action'])
  const options = { scriptScenes: [scene], scriptBeats: { [scene.stableKey]: beats } }
  const assets = {
    characters: [
      { name: subject, name_en: 'Qi Yue', description: '棕色短发，穿紫色外套', performance_profile: '' },
      { name: '闻北', name_en: 'Wen Bei', description: '不相干的玫瑰色围巾和成对银戒指', performance_profile: '' },
    ],
    scenes: [
      { id: 288, name: sceneName, title_en: 'Weather Station', description: '墙上有停摆的指针盘', props: [propName] },
      { id: 289, name: '市政礼堂', title_en: 'Civic Hall', description: '不相干的金箔圆顶与长廊', props: [] },
    ],
    props: [{ name: propName, name_en: 'Brass Key', description: '一枚带圆孔的旧钥匙' }],
  }
  const headSpan = script.slice(0, script.indexOf(reveal)).trim()
  const main = shotFor({ subject, scene: sceneName, span: headSpan, beats: [1, 2], action: '握紧外套',
    causeSpan: dialogue, viewpoint: '跟随' + subject + '听见话音', composition: '优先看清外套上的那只手',
    events: [dialogueEvent('words', 0), { ...execution('grip', '手指收拢，攥紧外套', minimum + 2, ['words']) }] })
  const next = shotFor({ subject, scene: sceneName, span: reveal, beats: [3], action: '翻开布包',
    viewpoint: '沿着' + subject + '的视线', composition: '从包口边缘揭示钥匙', revealAfterBeatOrdinals: [2],
    events: [execution('open', '包口翻开，铜钥匙显露', minimum)] })
  next.propAssets = [propName]
  const sourceScene = assets.scenes[0]
  const locationRef = {
    sourceSceneId: sourceScene.id, localKey: 'dial-wall', labelZh: '停摆的指针盘旁', labelEn: 'beside the stopped dial',
    sourceFingerprint: '', evidence: sourceScene.description,
  }
  const appearance = { name: subject, side: 'frame-center', posture: 'standing', facing: 'right' }
  const creative = {
    description: '@' + subject + '站在@废弃气象站的指针盘旁。右手贴着外套。左手垂在身侧。',
    actionNote: '@' + subject + '开口说话。话音落下，右手的手指收拢，攥紧外套。',
    dialogue: [{ character: subject, tone: '语气不应覆盖计划' }], humanVoice: '',
    initialState: [appearance], finalState: [appearance],
    finalLight: 'cool light from frame right', characterPresence: [{ name: subject, mode: 'full' }],
  }
  return { script, assets, options, scene, main, next, creative, locationRef }
}

function sceneFixture(sources, assets) {
  const script = sources.map(({ title, cast, lines }, index) => [
    '1-' + (index + 1) + ' 夜 内 ' + title, '人物：' + cast.join(' '), ...lines,
  ].join('\n')).join('\n\n')
  const document = parseScriptDocument(script, { stableKeys: sources.map((_, index) => 'replay-scene-' + index) })
  assert.equal(document.scenes.length, sources.length)
  const sceneTexts = script.split('\n\n')
  const scriptScenes = sources.map(({ title, cast }, index) => ({
    id: 1500 + index, stableKey: document.scenes[index].stableKey, sceneNumber: index + 1,
    title, sourceText: sceneTexts[index], cast, props: [], location: title,
  }))
  const scriptBeats = Object.fromEntries(scriptScenes.map(({ stableKey }) => [stableKey, []]))
  buildScriptBeats(document).forEach((beat, index) => {
    scriptBeats[beat.stableKey].push({ ...beat, id: 2200 + 7 * index, facts: [] })
  })
  return { script, assets, options: { scriptScenes, scriptBeats } }
}

function mockShot(shot, evidence) {
  const states = shot.characters.map((name, i) => ({
    name, side: ['frame-left', 'frame-center', 'frame-right'][i], facing: 'camera', posture: 'standing',
  }))
  return {
    description: '@' + shot.sceneAssets[0] + '里，' + shot.characters.map((name) => '@' + name + '站着。').join(''),
    actionNote: (shot.dialogue.length ? '三人依次说话时，嘴随台词开合。' : '') + evidence + '。',
    dialogue: [], initialState: states, finalState: states,
    finalLight: 'cool light from frame right',
    characterPresence: shot.characters.map((name) => ({ name, mode: 'full' })),
  }
}

const mockEnglish = (shot) => ({
  ok: true,
  englishSourceFp: 'mock-translation-only',
  fields: {
    description_en: 'The actors stand in the specified location.',
    action_note_en: 'The planned action is performed.',
    final_frame: shot.final_frame,
    world_state_in_en: shot.worldStateInEn,
    world_state_out_en: shot.worldStateOutEn,
    soundscape_en: '', music_en: '', tone_en: '', emotion_tone_en: '', goal_en: '',
  },
})

async function checkThreeSpeakers() {
  const cast = ['郭衡', '薛青', '潘琳']
  const title = '地下值班室'
  const fixture = sceneFixture([{ title, cast, lines: [
    cast[0] + '（低声）：“我查过了。”',
    cast[1] + '（轻声）：“表格少一行。”',
    cast[2] + '（急促）：“再看这里。”',
    '△潘琳用手点住空白一行。',
  ] }], {
    characters: cast.map((name, i) => ({ name, name_en: ['Heng', 'Qing', 'Lin'][i], description: '穿工作服的成年人', description_en: 'An adult in work clothes.' })),
    scenes: [{ id: 600, name: title, title_en: 'Guard Room', description: '狭窄灯光下的桌面', summary_en: 'A desk beneath a narrow light.', props: [] }], props: [],
  })
  const [scene] = fixture.options.scriptScenes
  const evidence = '@潘琳用手点住空白一行'
  const shot = shotFor({ subject: cast.at(-1), scene: title, span: scene.sourceText, beats: [1, 2, 3, 4], action: '点住表格',
    viewpoint: '从三人看向桌面', composition: '末位说话人落点可见',
    events: [dialogueEvent('first', 0), dialogueEvent('second', 1, ['first']), dialogueEvent('third', 2, ['second']),
      execution('point', evidence, minimum, ['third'])] })
  shot.characters = cast
  const plan = outline(scene, [shot])
  const run = await loadGeneration([plan], mockShot(shot, evidence), mockEnglish)
  const result = await run.generate(fixture)
  const output = result.scenes[0].shots[0]
  assert.deepEqual(Array.from(output.dialogue, ({ character }) => character), cast)
  const expected = shot.dialogue.reduce((sum, line) => sum + measureDialogueLine(line).planSeconds, 0)
  assert.equal(output.dialogue.at(-1).endTime, Math.round(expected * 1000) / 1000)
  assert.equal(output.duration, Math.ceil(expected + minimum))
  assert.deepEqual([...output.scriptBeatIds], fixture.options.scriptBeats[scene.stableKey].map(({ id }) => id))
  assert.equal(output.timingPlan.source.actionNote, output.actionNote)
  assert.equal(run.englishInputs.length, 1)
  return { fixture, result }
}

async function loadSaveStoryboardDocument() {
  const file = path.join(serverDir, 'routes', 'episodes.js')
  const context = vm.createContext({ console: quiet, Buffer, URL, process, Set })
  const mod = new vm.SourceTextModule(fs.readFileSync(file, 'utf8'), { context, identifier: pathToFileURL(file).href })
  await mod.link(async (specifier, referencing) => {
    const url = specifier.startsWith('.') ? new URL(specifier, referencing.identifier).href : specifier
    const actual = await import(url)
    const bindings = { ...actual }
    // 保存按正式实现执行，禁用保存完成后的计费翻译任务。
    if (specifier.endsWith('/storyboardMaintenance.js')) bindings.scheduleEnglishSync = () => {}
    return new vm.SyntheticModule(Object.keys(bindings), function () {
      for (const key of Object.keys(bindings)) this.setExport(key, bindings[key])
    }, { context, identifier: url })
  })
  await mod.evaluate()
  return mod.namespace.saveStoryboardDocument
}

async function checkSaveAndCompile({ fixture, result }, { query, queryOne, execute }) {
  const images = query("SELECT DISTINCT image_url FROM characters WHERE COALESCE(image_url, '') != '' LIMIT 3")
  const placeImage = queryOne("SELECT image_url FROM scenes WHERE COALESCE(image_url, '') != '' LIMIT 1")
  if (!images.length || !placeImage) return false
  const projectId = execute('INSERT INTO projects(title, art_style) VALUES (?,?)', ['导演回归', 'Cinematic realism']).lastInsertRowid
  const episodeId = execute('INSERT INTO episodes(project_id, script_content) VALUES (?,?)', [projectId, fixture.script]).lastInsertRowid
  const { syncScriptDocument } = await import('../ai/scriptOutlineService.js')
  syncScriptDocument({ episodeId, text: fixture.script })
  const actors = fixture.assets.characters
  actors.forEach((actor, i) => execute('INSERT INTO characters(episode_id, name, name_en, description, description_en, image_url) VALUES (?,?,?,?,?,?)',
    [episodeId, actor.name, actor.name_en, '穿工作服的成年人', actor.description_en, images[i % images.length].image_url]))
  const place = fixture.assets.scenes[0]
  execute('INSERT INTO scenes(episode_id, title, title_en, summary, summary_en, image_url, space_type, space_evidence) VALUES (?,?,?,?,?,?,?,?)',
    [episodeId, place.name, place.title_en, '狭窄灯光下的桌面', place.summary_en, placeImage.image_url, 'S2', '室内配有值班桌'])
  const { loadEpisodeBeats } = await import('../ai/scriptBeatFacts.js')
  const beats = loadEpisodeBeats(episodeId).beats
  assert(beats.length)
  const actualScene = queryOne('SELECT id,stable_key FROM episode_script_scenes WHERE episode_id=? ORDER BY scene_number LIMIT 1', [episodeId])
  result.scenes[0].scriptSceneId = actualScene.id
  result.scenes[0].stableKey = actualScene.stable_key
  for (const shot of result.scenes[0].shots) shot.scriptBeatIds = beats.map(({ id }) => id)
  await import('../engines/index.js')
  const saveStoryboardDocument = await loadSaveStoryboardDocument()
  const save = saveStoryboardDocument(episodeId, { storyboardScenes: result.scenes, storyboard_confirmed: false, storyboard_source: 'generated' })
  assert(!save.error, save.body?.error)
  const { compileSegmentCard, loadSegment } = await import('../ai/compileSegment.js')
  const segmentId = queryOne('SELECT g.id FROM segments g JOIN storyboard_scenes ss ON g.storyboard_scene_id=ss.id WHERE ss.episode_id=?', [episodeId]).id
  const pack = loadSegment(segmentId)
  const planned = result.scenes[0].shots[0]
  assert.equal(pack.shots[0].duration, planned.duration)
  assert.equal(JSON.parse(pack.shots[0].timing_plan_json).source.actionNote, planned.actionNote)
  assert.deepEqual(query('SELECT beat_id FROM shot_script_beats WHERE shot_id=? ORDER BY ordinal', [pack.shots[0].id]).map(({ beat_id }) => beat_id),
    beats.map(({ id }) => id))
  const compiled = await compileSegmentCard({ ...pack, params: { readOnly: true, precompile: true } })
  assert(compiled.effectivePrompt?.trim(), '真实 H3 装配必须产出提示词')
  assert(compiled.refs.some((ref) => ref.kind === 'scene' && String(ref.label).startsWith(place.name)),
    '真实 H3 装配必须消费本镜绑定的场景: ' + compiled.refs.map(({ kind, label }) => [kind, label].join('/')).join(', '))
  assert(compiled.effectivePrompt?.includes('Within-shot phase schedule'), '真实 H3 装配必须消费已落库的结构化时序')
  return true
}

async function checkAlternatingLocations() {
  const cast = ['孔璐', '付宽']
  const places = ['停运站台', '机房']
  const knownScenes = places.map((name, i) => ({ id: 600 + i, name, title_en: ['Shut Platform', 'Control Room'][i],
    description: ['蓝白线格铺在空站台边沿', '绿色指示灯映在玻璃柜上'][i],
    summary_en: ['Blue and white tiles line the edge.', 'Green lights reflect on glass.'][i], props: [] }))
  const fixtures = [
    { title: places[0], cast: [cast[0]], lines: ['△孔璐听不见列车，稍稍侧头。'] },
    { title: places[1], cast: [cast[1]], lines: ['△付宽掀起盖板，露出熄灭的指示灯。'] },
    { title: places[0], cast: [cast[0]], lines: ['△孔璐看到站牌上的微光熄灭。'] },
  ]
  const evidence = ['@孔璐侧过头', '@付宽掀起盖板，露出熄灭的指示灯', '@孔璐望向褪去微光的站牌']
  const fixture = sceneFixture(fixtures, { scenes: knownScenes, props: [],
    characters: cast.map((name, i) => ({ name, name_en: ['Lu', 'Kuan'][i], description: ['灰色针织帽', '藏青工作服'][i], description_en: 'A distinct adult.' })) })
  const shots = fixture.options.scriptScenes.map((scene, i) => shotFor({ subject: scene.cast[0], scene: scene.title,
    span: scene.sourceText, beats: [1], action: evidence[i], events: [execution('event', evidence[i], minimum)],
    viewpoint: '观察' + scene.cast[0], composition: '露出局部变化' }))
  const plans = fixture.options.scriptScenes.map((scene, i) => outline(scene, [shots[i]]))
  const run = await loadGeneration(plans, (messages) => {
    const sceneIndex = Number(messages[1].content.match(/镜号：(\d+)-1/)?.[1]) - 1
    assert(Number.isInteger(sceneIndex) && sceneIndex >= 0 && sceneIndex < shots.length)
    return mockShot(shots[sceneIndex], evidence[sceneIndex])
  }, mockEnglish)
  const result = await run.generate(fixture)
  assert.deepEqual(Array.from(result.scenes, (scene) => scene.title), [places[0], places[1], places[0]])
  assert.deepEqual(run.englishInputs.map((shot) => JSON.parse(shot.scene_assets)[0]), [places[0], places[1], places[0]])
  for (const [index, call] of run.captures.filter(({ task }) => task === 'storyboard-plan').entries()) {
    const whichPlace = index === 1 ? 1 : 0
    const all = call.messages.map(({ content }) => content).join('\n')
    assert(all.includes(knownScenes[whichPlace].description))
    assert(!all.includes(knownScenes[1 - whichPlace].description), '另一空间的具体布景不得混进本场规划')
    assert(!all.includes(fixtures[(index + 1) % fixtures.length].lines[0]), '切场时不应提前泄漏相邻的剧本拍点')
  }
}

function fromRealScene(fixture) {
  const scene = fixture.options.scriptScenes[0]
  const beats = fixture.options.scriptBeats[scene.stableKey]
  let offset = 0
  const starts = beats.map((beat) => {
    const index = scene.sourceText.indexOf(beat.sourceText, offset)
    assert(index >= offset, '拍点未逐字对应持久化分场')
    offset = index + beat.sourceText.length
    return index
  })
  const shots = beats.map((beat, index) => {
    const span = scene.sourceText.slice(index === 0 ? 0 : starts[index], starts[index + 1]).trim()
    const knownSpeakers = fixture.assets.characters.map(({ name }) => name)
    const lines = extractScriptDialogue(span, [], { knownSpeakers })
    const subject = beat.actors[0] || scene.cast[0] || fixture.assets.characters[0].name
    const duration = lines.reduce((sum, line) => sum + measureDialogueLine({ character: line.speaker, text: line.text, tone: line.tone }).planSeconds, 0)
    const events = lines.map((_, lineIndex) => dialogueEvent('line-' + lineIndex, lineIndex, lineIndex ? ['line-' + (lineIndex - 1)] : []))
    if (!lines.length) events.push(execution('action', beat.sourceText, minimum))
    else if (duration < minimum) {
      events.push({ id: 'settle', kind: 'hold', after: ['line-' + (lines.length - 1)], offsetSeconds: 0,
        durationSeconds: minimum - duration, reason: '保持表情供观众读懂台词' })
    }
    return shotFor({ subject, scene: fixture.assets.scenes[0].name, span, beats: [beat.ordinal],
      action: lines.length ? '说出台词' : beat.sourceText, knownSpeakers,
      viewpoint: '聚焦本拍的表演者', composition: '保留本拍所述动作所需的空间', events })
  })
  return outline(scene, shots)
}

function captureCreative(run) {
  return run.captures.find(({ task }) => task === 'storyboard')?.messages.map(({ content }) => content).join('\n') || ''
}

function assertFinalLightRetained(shot, input) {
  const source = String(input.finalLight || '').trim()
  assert(source, '有效创作样本必须声明真实末帧光位')
  const sentence = (/[.。]\s*$/.test(source) ? source : source + '.').replace(/^./u, (letter) => letter.toUpperCase())
  const actual = String(shot.finalFrame || shot.final_frame || '').trim()
  assert(actual.includes(sentence), '末帧光位句在解析/规整/再次渲染后必须保留：' + sentence + '；实际：' + actual)
  assert.equal(actual.split(sentence).length - 1, 1, '同一光位后缀不得因重复渲染叠加')
}

async function checkCreativeParaphrase(plan, fixture, input, baseline, { allowCreativeCorrection = false } = {}) {
  const run = await loadGeneration([plan], input)
  await assert.rejects(run.generate(fixture), (error) => error === stopBeforeEnglish,
    '改写动作措辞的创作响应应通过校验并交给英文准备')
  assert.equal(run.englishInputs.length, 1)
  const creativeCalls = run.captures.filter(({ task }) => task === 'storyboard')
  assert(creativeCalls.every(({ messages }) => !messages[0].content.includes('【纠错重试 · 末帧结构】')),
    '已渲染首稿不得误报 legacy 末帧触发额外模型重试')
  if (!allowCreativeCorrection) assert.equal(creativeCalls.length, 1, '有效保守镜头首稿必须直接前进')
  const [shot] = run.englishInputs
  assertFinalLightRetained(shot, input)
  const schedule = shotTimingEvaluation(shot)
  assert.deepEqual(schedule.errors, [])
  assert.equal(shot.actionNote, input.actionNote.trim(), '保留模型实际表述，不把导演观察目标抄回动作正文')
  assert.equal(shot.timingPlan.source.actionNote, shot.actionNote)
  assert.equal(shot.duration, baseline.duration)
  assert.equal(JSON.stringify(shot.timingPlan.events), JSON.stringify(baseline.timingPlan.events),
    '导演原定动作观察目标、事件依赖与时间均应完整保留')
  const knownChanges = (input.actionIntent?.stateChanges || []).flatMap(({ name, fields }) => {
    assert(fields.every((field) => field === 'facing' || STATE_CHANGE_FIELDS.includes(field)))
    const retained = fields.filter((field) => field !== 'facing')
    return retained.length ? [{ name, fields: retained }] : []
  })
  assert.deepEqual(shot.actionIntent.stateChanges, knownChanges)
  return shot
}

async function checkCreativeLocalRepair() {
  const fixture = syntheticFixture()
  const plan = outline(fixture.scene, [fixture.main, fixture.next])
  plan.locationRefs = [fixture.locationRef]
  const callsByShot = new Map()
  let reviews = 0
  const run = await loadGeneration([plan], (messages) => {
    const number = messages[1].content.match(/镜号：([^\n]+)/)?.[1]
    callsByShot.set(number, (callsByShot.get(number) || 0) + 1)
    if (number === '1-1') return fixture.creative
    assert.equal(number, '1-2')
    return mockShot(fixture.next, callsByShot.get(number) === 1
      ? '@祁越翻开布包，铜钥匙依然完全隐藏' : '@祁越翻开布包，铜钥匙随即露出')
  }, mockEnglish, { 'storyboard-creative-review': (messages) => {
    reviews++
    const payload = JSON.parse(messages.at(-1).content)
    if (reviews > 1) return semanticMockReply(messages, { usageContext: { task: 'storyboard-creative-review' } })
    const at = payload.candidate.shots.findIndex((shot) => shot.shotNumber === '1-2')
    const origin = payload.sources.find((source) => source.kind === 'beat' && source.quote.includes('看见那枚铜钥匙'))
    assert(at >= 0 && origin)
    assert(payload.candidate.shots[at].actionNote.includes('铜钥匙依然完全隐藏'))
    return { verdict: 'clear-conflict', reviewedShots: payload.candidate.shots.map((shot) => shot.shotNumber), issues: [{
      shotNumber: '1-2', field: `shots[${at}].actionNote`, code: 'MOCK_RESULT_REVERSED', message: '原文要求显露，候选却保持完全隐藏',
      sourceEvidence: { ref: origin.ref, quote: '看见那枚铜钥匙' },
      candidateEvidence: { field: `shots[${at}].actionNote`, quote: '铜钥匙依然完全隐藏' },
    }] }
  } })
  const result = await run.generate(fixture)
  assert.equal(reviews, 2, '返修前后都必须经过场级真实复核管道')
  assert.equal(callsByShot.get('1-1'), 1, '无冲突镜不得重做创作')
  assert.equal(callsByShot.get('1-2'), 2, '仅责任镜应定向创作一次')
  assert.equal(run.englishInputs.length, 3, '原逐镜中英推进应保留，仅返修镜补一次英文')
  assert(result.scenes[0].shots[1].actionNote.includes('铜钥匙随即露出'))
  assert(result.scenes[0].shots.every((shot) => shot.semanticReview?.status === 'pass'), '局部纠偏后每镜须有当前通过证明')
  assert.equal(run.captures.filter(({ task }) => task === 'storyboard-plan').length, 1)
}

async function checkRealBadPlanBeforeLock(real, source) {
  const fromRow = (row) => {
    const timingPlan = JSON.parse(row.timing_plan_json)
    return { shotNumber: row.shot_number, scriptSpan: row.script_span,
      scriptBeatIds: Object.values(real.options.scriptBeats).flat().filter((beat) => row.script_span.includes(beat.sourceText)).map((beat) => beat.ordinal),
      visualIntent: row.purpose || row.goal, purpose: row.purpose, goal: row.goal,
      shotRole: row.shot_role, emotionAnchor: row.emotion_anchor, emotionTone: row.emotion_tone,
      shotType: row.shot_type, cameraAngle: row.camera_angle, cameraElevation: row.camera_elevation,
      cameraMovement: row.camera_movement, lens: row.lens, colorLighting: row.color_lighting,
      actionIntent: JSON.parse(row.action_intent_json), dialogue: JSON.parse(row.dialogue || '[]'),
      characters: JSON.parse(row.characters), sceneAssets: JSON.parse(row.scene_assets), propAssets: JSON.parse(row.prop_assets),
      timingPlan, director: timingPlan.director }
  }
  const plan = fixturePlanSources({ title: source.scenes[0].title,
    locationRefs: JSON.parse(source.scenes[0].location_refs_json || '[]'),
    segments: source.segments.map((segment) => ({ blockingPlan: segment.blocking_plan,
      overallSoundscape: segment.overall_soundscape, shots: source.shots.filter((shot) => shot.segment_id === segment.id).map(fromRow) })) })
  const before = structuredClone(plan)
  let badReviews = 0
  const bad = await loadGeneration([plan, plan], null, null, { 'storyboard-plan-review': (messages) => {
    badReviews++
    const payload = JSON.parse(messages.at(-1).content)
    const issues = []
    payload.candidate.shots.forEach((shot, i) => (shot.timingPlan?.events || []).forEach((event, j) => {
      const phrase = ['黑色小圆尾巴', '布布嘴角上扬，一二尾巴尖端上翘'].find((value) => String(event.visibleEvidence).includes(value))
      if (!phrase) return
      const origin = phrase === '黑色小圆尾巴' ? payload.sources.find((item) => item.kind === 'asset' && item.quote.includes('白色的小圆尾巴'))
        : payload.sources.find((item) => item.kind === 'beat' && item.quote.includes('布布嘴角翘起，尾巴跟着一翘'))
      assert(origin)
      issues.push({ shotNumber: shot.shotNumber, field: `shots[${i}].timingPlan.events[${j}].visibleEvidence`, code: 'MOCK_AUDITED_SOURCE_CONFLICT',
        message: '人工已确认错误的模型复核回放', sourceEvidence: { ref: origin.ref, quote: origin.quote },
        candidateEvidence: { field: `shots[${i}].timingPlan.events[${j}].visibleEvidence`, quote: phrase } })
    }))
    assert.equal(issues.length, 2)
    return { verdict: 'clear-conflict', reviewedShots: payload.candidate.shots.map((shot) => shot.shotNumber), issues }
  } })
  await assert.rejects(bad.generate(real), /拍摄计划.*核对|人工已确认错误/)
  assert.equal(badReviews, 2, '有限次重规划均必须经过复核')
  assert.equal(bad.captures.filter(({ task }) => task === 'storyboard').length, 0, '真实错计划必须在锁定/逐镜创作前阻止')
  const corrected = structuredClone(plan)
  for (const shot of corrected.segments.flatMap((segment) => segment.shots)) for (const event of shot.timingPlan.events) {
    if (event.visibleEvidence) event.visibleEvidence = event.visibleEvidence.replace('黑色小圆尾巴', '白色小圆尾巴')
      .replace('布布嘴角上扬，一二尾巴尖端上翘', '布布嘴角上扬，布布尾巴尖端上翘')
  }
  assert.deepEqual(plan, before, '真实错样本不得被用纠正稿覆盖')
  const good = await loadGeneration([corrected])
  await assert.rejects(good.generate(real), (error) => error === captureOnly, '同形合格候选应通过新门进入逐镜入口')
  assert.equal(good.captures.filter(({ task }) => task === 'storyboard-plan-review').length, 1)
  assert.equal(good.captures.filter(({ task }) => task === 'storyboard').length, 1)
}

async function main() {
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(sourceDb + suffix)) fs.copyFileSync(sourceDb + suffix, copyDb + suffix)
  }
  assert(fs.existsSync(copyDb), '没有可重放的数据库副本')
  config.db.path = copyDb
  process.env.DB_PATH = copyDb
  const { getDB, query, queryOne, execute } = await import('../db.js')
  try {
    assert.equal(path.resolve(getDB().name), path.resolve(copyDb))
    const fixture = syntheticFixture()
    const plan = outline(fixture.scene, [fixture.main, fixture.next])
    plan.locationRefs = [fixture.locationRef]
    const invalid = structuredClone(plan)
    invalid.segments[0].shots[0].timingPlan.events.push(execution('second-main-action', '另一项主动作', 1, ['grip']))
    const futureReveal = structuredClone(plan)
    futureReveal.segments[0].shots[0].director.revealAfterBeatOrdinals = [3]
    const stateGoal = structuredClone(plan)
    stateGoal.segments[0].shots[0].goal = '目标{表达身体不适} | 障碍{对方没有回应} | 战术{开口解释} | 反应{对方听见}'
    const goalRetry = await loadGeneration([stateGoal, plan])
    await assert.rejects(goalRetry.generate(fixture), (error) => error === captureOnly)
    assertPipelineTasks(goalRetry, ['storyboard-plan', 'storyboard-plan', 'storyboard'])
    assert.match(goalRetry.captures.filter(({ task }) => task === 'storyboard-plan')[1].messages.at(-1).content, /计划表演目标不可执行/)

    const failed = await loadGeneration([invalid, invalid])
    await assert.rejects(failed.generate(fixture), /主要动作/)
    assertPipelineTasks(failed, ['storyboard-plan', 'storyboard-plan'], 0)
    assert(failed.captures.filter(({ task }) => task === 'storyboard-plan')[1].messages.at(-1).content.includes('主要动作'), '重试必须带上具体原因')
    const retried = await loadGeneration([futureReveal, plan])
    await assert.rejects(retried.generate(fixture), (error) => error === captureOnly)
    assertPipelineTasks(retried, ['storyboard-plan', 'storyboard-plan', 'storyboard'])
    assert.match(retried.captures.filter(({ task }) => task === 'storyboard-plan')[1].messages.at(-1).content, /揭示|依赖|拍点/)
    const creative = captureCreative(retried)
    const estimated = measureDialogueLine(fixture.main.dialogue[0]).planSeconds
    const mainActionDuration = fixture.main.timingPlan.events.find(({ phase }) => phase === 'execution').durationSeconds
    assert(creative.includes('时长：' + Math.ceil(estimated + mainActionDuration) + 's（固定）'), '创作镜长须含排在台词之后的动作时间')
    assert(creative.includes(fixture.main.director.viewpoint) && creative.includes(fixture.main.director.composition))
    assert(creative.includes(fixture.locationRef.localKey) && /"sourceFingerprint":"[a-f0-9]{64}"/.test(creative),
      '计划中的来源场景 ID 必须解析成绑定后的局部位置')
    assert(!creative.includes(fixture.assets.characters[1].description) && !creative.includes(fixture.assets.scenes[1].description))
    assert(!creative.includes(fixture.next.scriptSpan), '未来拍点原文不能进入当前镜头请求')
    assert.match(creative, /承接拍点：#1 .*?#2 /s)

    const alternative = outline(fixture.scene, invalid.segments.map(({ shots }) => shots[0]), plan.segments)
    const switched = await loadGeneration([alternative])
    await assert.rejects(switched.generate(fixture), (error) => error === captureOnly)
    assertPipelineTasks(switched, ['storyboard-plan', 'storyboard'])

    const handedOff = await loadGeneration([plan], fixture.creative)
    await assert.rejects(handedOff.generate(fixture), (error) => error === stopBeforeEnglish)
    assert.equal(handedOff.captures.filter(({ task }) => task === 'storyboard').length, 1,
      '有效首稿只应请求一次创作，已渲染的 finalStateJson 不得被误报为缺结构后重试：'
      + handedOff.captures.filter(({ task }) => task === 'storyboard').slice(1).map(({ messages }) => messages[0].content.slice(-600)).join('\n'))
    const prepared = handedOff.englishInputs[0]
    assertFinalLightRetained(prepared, fixture.creative)
    assert.equal(prepared.timingPlan.source.actionNote, fixture.creative.actionNote)
    assert.deepEqual(prepared.scriptBeatIds, fixture.options.scriptBeats[fixture.scene.stableKey].slice(0, 2).map(({ id }) => id))
    assert.equal(prepared.dialogue[0].text, fixture.main.dialogue[0].text)
    assert.equal(prepared.dialogue[0].tone, fixture.main.dialogue[0].tone)
    assert.equal(prepared.dialogue[0].endTime, estimated)
    assert.equal(prepared.duration, Math.ceil(estimated + mainActionDuration))
    assert(handedOff.captures.some(({ task }) => task === 'storyboard-enrich'), '实际补全入口应当收到计划产物')
    const reworded = structuredClone(fixture.creative)
    reworded.actionNote = '@祁越开口说完话后，右手攥住外套的衣角。'
    reworded.initialState = [{ ...reworded.initialState[0], visibleParts: ['right_hand'] }]
    reworded.finalState = [{ ...reworded.finalState[0], facing: 'left', visibleParts: ['right_hand', 'left_hand'] }]
    reworded.actionIntent = { stateChanges: [{ name: fixture.main.actionIntent.subject, fields: ['facing', 'visibleParts'] }] }
    assert(!reworded.actionNote.includes(fixture.main.timingPlan.events[1].visibleEvidence))
    await checkCreativeParaphrase(plan, fixture, reworded, prepared)
    const invalidChanges = structuredClone(reworded)
    invalidChanges.actionIntent.stateChanges[0].fields.push('unsupported_state')
    const rejectedChanges = await loadGeneration([plan], invalidChanges)
    await assert.rejects(rejectedChanges.generate(fixture), /状态变化需要角色 name 及有效 fields 数组/,
      '兼容镜头朝向字段不得让未知字段通过结构校验')
    assert.equal(rejectedChanges.englishInputs.length, 0)
    const renamed = syntheticFixture('段珂')
    const renamedPlan = outline(renamed.scene, [renamed.main, renamed.next])
    const renamedRun = await loadGeneration([renamedPlan], renamed.creative)
    await assert.rejects(renamedRun.generate(renamed), (error) => error === stopBeforeEnglish)
    assert.equal(renamedRun.englishInputs[0].duration, prepared.duration, '改名不应触发不同的镜长计算')
    assert.equal(renamedRun.englishInputs[0].dialogue[0].endTime, prepared.dialogue[0].endTime)
    assert(!captureCreative(renamedRun).includes(fixture.main.actionIntent.subject), '改名后不应串入上一项目演员')
    assert.equal(renamedRun.englishInputs[0].dialogue[0].character, '段珂')
    const omittedLine = structuredClone(renamedPlan)
    const omittedShot = omittedLine.segments[0].shots[0]
    omittedShot.dialogue = []
    omittedShot.timingPlan.events = omittedShot.timingPlan.events.filter(({ kind }) => kind !== 'dialogue')
    omittedShot.timingPlan.events[0].after = []
    const rejectedOmission = await loadGeneration([omittedLine, omittedLine])
    await assert.rejects(rejectedOmission.generate(renamed), /台词.*段珂/)
    assertPipelineTasks(rejectedOmission, ['storyboard-plan', 'storyboard-plan'], 0)
    const completed = await checkThreeSpeakers()
    await checkAlternatingLocations()
    await checkCreativeLocalRepair()

    const { loadScriptSceneRows } = await import('../ai/scriptBreakdown.js')
    const { loadEpisodeBeats } = await import('../ai/scriptBeatFacts.js')
    const { mergeMasterIntoEpisodeCharacters } = await import('../characterLibrary.js')
    const { locationSourceFingerprint } = await import('../ai/shotState.js')
    const candidates = explicitEpisode ? [{ id: Number(explicitEpisode) }] : query(`
      SELECT e.id FROM episodes e
      WHERE (SELECT COUNT(*) FROM episode_script_scenes WHERE episode_id=e.id)=1
        AND EXISTS(SELECT 1 FROM episode_script_beats WHERE episode_id=e.id)
        AND EXISTS(SELECT 1 FROM characters WHERE episode_id=e.id)
        AND EXISTS(SELECT 1 FROM scenes WHERE episode_id=e.id)
      ORDER BY e.id DESC`)
    let actualReplay = false
    let realSemanticPlanReplay = false
    for (const { id } of candidates) {
      const episode = queryOne('SELECT e.script_content, p.art_style FROM episodes e JOIN projects p ON p.id=e.project_id WHERE e.id=?', [id])
      const scriptScenes = loadScriptSceneRows(id)
      const beatRows = loadEpisodeBeats(id).beats
      if (!episode || scriptScenes.length !== 1 || !beatRows.length
        || !beatRows.every((beat) => scriptScenes[0].sourceText.includes(beat.sourceText))) continue
      const characters = mergeMasterIntoEpisodeCharacters(query('SELECT name, name_en, description, appearance, description_en, description_en_source_fp, image_url, project_character_id, performance_profile FROM characters WHERE episode_id=?', [id]))
      const scenes = query(sceneAssetQuery, [id]).map((row) => ({ ...row, props: readList(row.prop_names) }))
      const props = query('SELECT name, name_en, description, description_en, image_url, owner FROM props WHERE episode_id=?', [id])
      if (!characters.length || !scenes.length) continue
      assert.deepEqual(query(fileSceneAssetQuery, [id]).map(locationSourceFingerprint), scenes.map(locationSourceFingerprint),
        '原稿导入与主生成的局部位置引用应读取相同的场景来源')
      for (const scene of scenes) {
        assert(Number.isInteger(scene.id), '主生成 UI 路径必须选出场景资产 ID')
        const current = queryOne('SELECT * FROM scenes WHERE id=?', [scene.id])
        assert.equal(locationSourceFingerprint(scene), locationSourceFingerprint(current), '主生成和存量场景必须以相同字段求位置来源指纹')
      }
      const real = { script: episode.script_content, style: episode.art_style, assets: { characters, scenes, props },
        options: { episodeId: id, scriptScenes, scriptBeats: { [scriptScenes[0].stableKey]: beatRows } } }
      const reply = fromRealScene(real)
      const run = await loadGeneration([reply])
      await assert.rejects(run.generate(real), (error) => error === captureOnly)
      const planning = run.captures.find(({ task }) => task === 'storyboard-plan').messages.map(({ content }) => content).join('\n')
      assert(planning.includes(beatRows[0].sourceText) && planning.includes(beatRows.at(-1).sourceText))
      assert(captureCreative(run).includes(beatRows[0].sourceText))
      const reviewSource = option('--review-source')
      if (reviewSource) {
        const source = JSON.parse(fs.readFileSync(path.resolve(reviewSource), 'utf8'))
        assert.equal(source.episode.id, id)
        await checkRealBadPlanBeforeLock(real, source)
        realSemanticPlanReplay = true
      }
      for (const captured of capturedInvalidPlans) {
        const capturedRun = await loadGeneration([captured, captured])
        await assert.rejects(capturedRun.generate(real), (error) => error !== captureOnly && /动作阶段必须包含一个主要动作|缺少 actionIntent\.subject\/action/.test(error.message),
          '真实不完整规划必须在创作前拒绝，不能把准备阶段或缺失主体伪造成有效计划')
        const attempts = capturedRun.captures.filter(({ task }) => task === 'storyboard-plan')
        assert.equal(attempts.length, 2, '重试有明确上限')
        const retryMessages = attempts[1].messages
        assert.equal(retryMessages.at(-2).role, 'assistant', '重试历史必须包含上一次计划正文')
        assert.equal(JSON.parse(retryMessages.at(-2).content).segments.length, captured.segments.length)
        assert.match(retryMessages.at(-1).content, /failed_plan_diagnostics_json[\s\S]*拍点/)
        assert.match(retryMessages.at(-1).content, /动作阶段必须包含一个主要动作|actionIntent\.subject\/action/)
        assert(!capturedRun.captures.some(({ task }) => task === 'storyboard'), '不完整计划不能进入逐镜创作')
      }
      for (const captured of capturedPlans) {
        const capturedRun = await loadGeneration([captured, captured])
        await assert.rejects(capturedRun.generate(real), (error) => error === captureOnly,
          '真实模型的已捕获规划应通过当前验证并达到单镜生成')
        assertPipelineTasks(capturedRun, ['storyboard-plan', 'storyboard'])
        const beatOrdinals = new Set(beatRows.map(({ ordinal }) => ordinal))
        const previousOrdinals = new Set()
        const sceneText = scriptScenes[0].sourceText
        const { durationMin: minSeconds, durationMax: maxSeconds } = config.storyboard
        const prepared = captured.segments.flatMap((segment) => {
          const shots = segment.shots.map((shot) => {
            const timing = prepareDirectorShot(shot, { sceneText, beatOrdinals, previousOrdinals })
            for (const ordinal of shot.scriptBeatIds) previousOrdinals.add(ordinal)
            assert.deepEqual(timing.dialogue.map(({ character, text }) => [character, text]),
              shot.dialogue.map(({ character, text }) => [character, text]))
            assert.equal(timing.timingPlan.tailHoldSeconds, shot.timingPlan.tailHoldSeconds)
            return { ...shot, ...timing }
          })
          return splitOverlongDirectorSegment({ ...segment, shots }, { minSeconds, maxSeconds })
        })
        for (const segment of prepared) {
          const seconds = segment.shots.reduce((sum, shot) => sum + shot.duration, 0)
          assert(seconds >= minSeconds && seconds <= maxSeconds)
          assert(segment.shots.some(isMainAnchorShot))
        }
        const shots = prepared.flatMap((segment) => segment.shots)
        assert.equal(shots.length, captured.segments.flatMap((segment) => segment.shots).length)
        const coverageOf = (selected) => computeSpanCoverageGaps({ blockText: sceneText,
          spans: selected.map(({ scriptSpan }) => scriptSpan), requiredSpans: beatRows.map(({ sourceText }) => sourceText) })
        // 生产覆盖闸门口径是 gaps.length（GAP_MIN_CHARS=6 容差，见 generateSequentialStoryboard
        // 的 sceneCoverageGap 核对）；coverage===1 会把「△剧本正文」这类低于容差的剧本格式
        // 标记行也判失败——比生产更严且对真实计划不可满足，故对齐生产口径。
        assert.equal(coverageOf(shots).gaps.length, 0)
        assert(coverageOf(shots.slice(1)).gaps.length, '屏蔽场标题不应掩盖实际的漏拍')
        for (const input of capturedCreative) {
          const [first] = shots
          assert(first.timingPlan.events.some((event) => event.visibleEvidence && !input.actionNote.includes(event.visibleEvidence)),
            '此创作快照应保留与规划短语不同的真实表述')
          await checkCreativeParaphrase(captured, real, input, first, { allowCreativeCorrection: true })
        }
        console.log('[captured] segment seconds', prepared.map((segment) => segment.shots.reduce((sum, shot) => sum + shot.duration, 0)))
      }
      actualReplay = true
      break
    }
    if (explicitEpisode || capturedCreative.length) assert(actualReplay, '指定剧集缺少可重放的一场剧本、已保存拍点或视觉资产')
    const savedAndCompiled = await checkSaveAndCompile(completed, { query, queryOne, execute })
    console.log(JSON.stringify({ actualReplay, realSemanticPlanReplay, semanticCreativeLocalRepair: true, semanticModelReplies: 'mock only', realCapturedPlans: capturedPlans.length, realCapturedInvalidPlans: capturedInvalidPlans.length, realCapturedCreative: capturedCreative.length, rewordedEvidence: true, newScripts: 3, renamedActor: true, invalidPlansBlockedBeforeCreative: 3,
      validAlternativeUsedBeforeRetry: true, creativeTimingAndBeatIdHandoff: true, completedMockResults: 2, savedAndCompiled, paidCalls: 0 }))
  } finally {
    getDB().close()
  }
}

try {
  await main()
} finally {
  fs.rmSync(runDir, { recursive: true })
}
