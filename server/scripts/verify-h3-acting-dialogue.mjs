// 真实中文UI快照 + 人工忠实英文转写，验证编译机制；不验证LLM翻译质量或成片。
// 用法：DB_PATH=generated内完整干跑副本 node scripts/verify-h3-acting-dialogue.mjs <generated内fixture.json>
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const serverRoot = path.resolve(import.meta.dirname, '..')
const generatedRoot = path.join(serverRoot, 'generated') + path.sep
const arr = (v) => Array.isArray(v) ? v : JSON.parse(v || '[]')
const clone = (v) => structuredClone(v)
const sourceAction = (s) => s.action_note || s.actionNote || ''
const sourceFrame = (s) => s.final_frame || s.finalFrame || ''
const named = (p, refs) => refs.reduce((text, r, i) => text.split('<Subject ' + (i + 1) + '>').join(r.labelEn || r.label), p)
const bodiesOf = (p) => {
  const dd = p.split('detailed_description:')[1]?.split('overall_soundscape:')[0] || ''
  const starts = [...dd.matchAll(/\[Shot (\d+)\] (?:At \d{2}:\d{2}\.\d{3}, the camera cuts to |A )/g)]
  return starts.map((m, i) => dd.slice(m.index, starts[i + 1]?.index ?? dd.length))
}
const appearanceMap = (shots) => {
  const map = new Map()
  const add = (key, index) => { if (!map.has(key)) map.set(key, []); if (!map.get(key).includes(index)) map.get(key).push(index) }
  shots.forEach((s, i) => {
    for (const [field, idField, kind] of [['characters', 'character_ids_json', 'character'], ['scene_assets', 'scene_ids_json', 'scene'], ['prop_assets', 'prop_ids_json', 'prop']]) {
      const ns = arr(s[field]); const ids = arr(s[idField])
      ns.forEach((name, j) => { add(name + '|', i + 1); if (ids.length === ns.length && ids[j] != null) add(kind + '#' + ids[j], i + 1) })
    }
  })
  return map
}

export async function createHarness(fixturePath) {
  const dbPath = path.resolve(process.env.DB_PATH || '')
  assert(process.env.DB_PATH && dbPath.startsWith(generatedRoot) && fs.existsSync(dbPath), 'DB_PATH必须为generated内已有完整干跑副本')
  const absFixture = path.resolve(fixturePath || '')
  assert(absFixture.startsWith(generatedRoot) && fs.existsSync(absFixture), '必须传入generated内真实中文快照和人工转写fixture')
  const fixture = JSON.parse(fs.readFileSync(absFixture, 'utf8'))
  assert(fixture.episodeId && fixture.shots?.length && fixture.segments?.length && fixture.translations, 'fixture必须包含真实镜、段及非空人工转写')
  const { initDB } = await import('../db.js')
  initDB() // 只初始化干跑副本，绝不初始化生产库。
  await import('../engines/index.js')
  const M = await import('../ai/compileShot.js')
  const { getEnginePack, DEFAULT_VIDEO_ENGINE } = await import('../ai/videoEngines.js')
  const { withReadOnlyCompile } = await import('../ai/alerts.js')
  const { parseDialogue } = await import('../ai/dialogue.js')
  const { applyShotTimingPlan, timingSource } = await import('../ai/shotTimingPlan.js')
  const { config } = await import('../config.js')
  const { perfGoalSegs } = await import('../ai/shared.js')
  const engine = getEnginePack(DEFAULT_VIDEO_ENGINE)
  assert(engine && Number(engine.capabilities.audioRefs) >= 2, '本验证需要实际注册的双音色工作流')
  const assets = M.loadStyleAndAssetRows(fixture.episodeId)
  const captured = []
  let blockedModelCalls = 0
  const makeContext = (shots, overrides = new Map(), reverseRefs = false) => {
    const collector = M.createRefCollector({ episodeId: fixture.episodeId, ctx: assets, scopeLabel: '机制验证', maxVideoRefs: Number(engine.capabilities.imageRefs) || 9, segmentProps: true })
    shots.forEach((s) => collector.collectShot(s, s.id))
    collector.normalizeLayout()
    collector.trimToMax()
    if (reverseRefs) collector.refs.reverse()
    const speakingOrder = [...new Set(shots.flatMap((s) => parseDialogue(s.dialogue)).filter((d) => d.text || d.line || d.content).map((d) => String(d.character || d.speaker || d.name || '').replace(/^@/, '').trim()).filter(Boolean))]
    const audioRefs = collector.buildAudioRefs(new Set(speakingOrder), Number(engine.capabilities.audioRefs), speakingOrder)
    return {
      ...assets, refs: collector.refs, audioRefs, propStatesByShot: collector.propStatesByShot,
      segmentAppearances: appearanceMap(shots), segmentCharacterAppearances: M.segmentCharacterAppearancesOf(shots, assets.charRowsAll),
      continuationVideo: false, retryNote: '', onDegrade: () => {},
      worldStateTranslator: async () => { blockedModelCalls++; throw new Error('验证禁止真实LLM补译') },
      translate: async (input, opts = {}) => {
        const expected = shots.find((s) => s.id === input.id)
        assert(expected, '翻译回调必须来自当前真实UI行或明确相反例')
        assert.equal(input.description, expected.description, '中文描述必须真正抵达编译翻译回调')
        assert.equal(sourceAction(input), sourceAction(expected), '中文动作必须真正抵达翻译回调')
        assert.equal(sourceFrame(input), sourceFrame(expected), '中文末帧必须真正抵达翻译回调')
        const translated = { ...fixture.translations[input.id], ...overrides.get(input.id) }
        for (const [source, output] of [[input.description, translated.description_en], [sourceAction(input), translated.action_note_en], [sourceFrame(input), translated.final_frame_en], [input.goal, translated.goal_en]]) {
          if (source) assert(String(output || '').trim(), '人工转写不能用空字段掩盖管道断点')
        }
        captured.push({ input: clone(input), translated: clone(translated), opts: clone(opts) })
        return translated
      },
    }
  }
  const compileSegment = async (segment, shots, overrides = new Map()) => {
    const list = clone(shots); const ctx = makeContext(list, overrides)
    const prompt = await withReadOnlyCompile(() => M.buildSegmentVideoPromptV4({ ...clone(segment), episode_id: fixture.episodeId }, list, ctx))
    return { prompt, refs: ctx.refs, audioRefs: ctx.audioRefs, shots: list, bodies: bodiesOf(prompt) }
  }
  const compileSingle = async (shot, { translations = {}, reverseRefs = false } = {}) => {
    let s = clone(shot)
    const original = fixture.shots.find((row) => row.id === s.id)
    if (sourceAction(s) !== sourceAction(original) || JSON.stringify(parseDialogue(s.dialogue)) !== JSON.stringify(parseDialogue(original.dialogue))) {
      // 相反例改变内容后，按真实UI绑定流程建立新事件并派生时间；不清空计划绕过校验。
      const plan = clone(JSON.parse(original.timing_plan_json))
      const ref = plan.events.find((e) => e.sourceRefs?.length)?.sourceRefs || []
      const lines = parseDialogue(s.dialogue)
      // 事件必须带时间安排依据（shared/storyboardTiming.js 对所有事件强制要求 reason）。
      // 依据取自该镜真实动作/末帧原文，台词事件沿用真实数据里的「台词发声」写法；缺原文直接失败，不编造。
      const actionReason = String(sourceAction(s) || '').trim()
      const holdReason = String(sourceFrame(s) || '').trim()
      assert(actionReason && holdReason, '相反例必须取自带真实动作与末帧的镜，事件依据不得编造')
      const motion = { id: 'verify_action', kind: 'action', phase: 'execution', after: [], offsetSeconds: 0, durationSeconds: 1, reason: actionReason, subjects: arr(s.characters), sourceRefs: ref, visibleEvidence: sourceAction(s) }
      const words = lines.map((d, i) => ({ id: 'verify_words_' + i, kind: 'dialogue', dialogueIndex: i, after: i ? ['verify_words_' + (i - 1)] : [], offsetSeconds: 0, reason: '台词发声', sourceRefs: ref }))
      plan.events = [motion, ...words, { id: 'verify_hold', kind: 'hold', after: [motion.id, words[words.length - 1]?.id].filter(Boolean), offsetSeconds: 0, durationSeconds: 0.5, reason: holdReason, subjects: arr(s.characters), sourceRefs: ref, visibleEvidence: sourceFrame(s) }]
      plan.source = timingSource(s, lines)
      s.timing_plan_json = JSON.stringify(plan)
      s = applyShotTimingPlan(s, { checkDerived: false })
      s.start_time = s.startTime; s.end_time = s.endTime
      s.dialogue = JSON.stringify(s.dialogue); s.timing_plan_json = JSON.stringify(s.timingPlan)
      delete s.timingPlan
      applyShotTimingPlan(s) // 再以正式严格口径校验已派生的时间。
    }
    const ctx = makeContext([s], new Map([[s.id, translations]]), reverseRefs)
    const prompt = await withReadOnlyCompile(() => M.buildShotVideoPromptV4(s, ctx))
    return { prompt, refs: ctx.refs, audioRefs: ctx.audioRefs, shot: s }
  }
  return { fixture, assets, captured, compileSegment, compileSingle, perfGoalSegs, parseDialogue, promptLimit: config.storyboard.h3PromptCharLimit, getBlockedModelCalls: () => blockedModelCalls }
}

export async function runVerification(fixturePath) {
  const h = await createHarness(fixturePath)
  const checks = []
  const check = async (name, fn) => { await fn(); checks.push(name) }
  const before = JSON.stringify(h.fixture.shots)
  const promptSizes = []
  for (const segment of h.fixture.segments) {
    const shots = h.fixture.shots.filter((s) => s.segment_id === segment.id)
    await check('真实段' + segment.segment_number + '动作/末帧/意图出口', async () => {
      const r = await h.compileSegment(segment, shots)
      // 字数只如实记录，不作闸：生产侧对超限是告警且照常提交（compileSegment.js recordAlert warn），
      // 本脚本若按硬闸判失败，等于把验收标准抬到生产线之上，且会诱导裁动作/声音过关。
      // 真正的不变式由下方逐镜断言承担：动作译文与末帧译文必须在场，不能被 goal 代替或丢失。
      promptSizes.push({ segment: segment.segment_number, chars: r.prompt.length, referenceLimit: h.promptLimit, overLimit: r.prompt.length - h.promptLimit })
      assert.equal([...r.prompt.matchAll(/Acting intentions guide motivation/g)].length, 1, '表演意图权威声明必须整段恰好一次')
      assert(r.prompt.includes("Visible motion and its timing follow each shot's action description and explicit phase schedule"), '意图不能新增可见动作或时轴')
      assert.equal(r.bodies.length, shots.length)
      shots.forEach((shot, index) => {
        const tr = h.fixture.translations[shot.id]; const body = named(r.bodies[index], r.refs)
        assert(body.includes(tr.action_note_en.replace(/[.\s]+$/, '')), '实际动作译文不能被goal代替或丢失')
        assert(body.includes(tr.final_frame_en.replace(/[.\s]+$/, '')), '实际末帧译文必须流到本镜出口')
        if (shot.goal) {
          assert.equal([...body.matchAll(/Acting intention for this shot:/g)].length, 1, '意图必须恰在本镜出现一次')
          assert(!body.includes('Acting through this shot:'), '期待反应不能再包装成本镜执行事实')
          assert(body.includes('the response sought is '), '四段反应必须保留为所求反馈')
        }
      })
    })
  }
  const goalShot = h.fixture.shots.find((s) => h.perfGoalSegs(h.fixture.translations[s.id]?.goal_en)[2])
  assert(goalShot, '真实语料需要带战术的四段goal')
  const baseSegment = h.fixture.segments.find((s) => s.id === goalShot.segment_id)
  await check('空障碍段不挤占战术/反应位置', async () => {
    const s = clone(goalShot); const zh = s.goal.split('|'); zh[1] = '障碍{}'; s.goal = zh.join('|')
    const parts = h.perfGoalSegs(h.fixture.translations[s.id].goal_en)
    const labels = ['objective', 'obstacle', 'tactic', 'reaction']; parts[1] = ''
    const goalEn = parts.map((value, i) => labels[i] + '{' + value + '}').join(' | ')
    const r = await h.compileSegment({ ...baseSegment, duration: s.duration }, [s], new Map([[s.id, { goal_en: goalEn }]]))
    const body = named(r.bodies[0], r.refs)
    assert(body.includes('the intended tactic is ' + parts[2]))
    assert(!body.includes('the perceived obstacle is ' + parts[2]))
    assert(body.includes('the response sought is ' + parts[3]))
  })
  const pair = h.fixture.shots.find((s) => arr(s.characters).length === 2 && JSON.parse(s.timing_plan_json).events.some((e) => e.kind === 'action'))
  const realDialogue = h.fixture.shots.flatMap((s) => h.parseDialogue(s.dialogue)).find((d) => d.text)
  assert(pair && realDialogue, '需要真实双人行与画内台词行')
  const roleNames = arr(pair.characters)
  const [first, second] = roleNames
  const baseSpeech = clone(pair)
  baseSpeech.dialogue = JSON.stringify([{ ...realDialogue, character: first, startTime: baseSpeech.start_time, endTime: baseSpeech.start_time + 1, offscreen: false }])
  const assertLineOwner = (result, who, listener) => {
    const subject = result.refs.findIndex((r) => r.kind === 'character' && r.label === who) + 1
    const audio = result.audioRefs.findIndex((r) => r.label === who) + 1
    assert(subject > 0 && audio > 0, '真实说话人必须有图与音色槽')
    const body = result.prompt.split('detailed_description:')[1]?.split('overall_soundscape:')[0] || ''
    const talk = new RegExp('<Subject ' + subject + '> \\(S\\d+\\) says\\b').exec(body)
    assert(talk, '必须匹配该说话人的实际台词头，不能用音色定义冒充')
    const end = body.indexOf('</d>', talk.index) + 4
    const line = body.slice(talk.index, end)
    assert(line.includes('mouth movements naturally syncing to the dialogue'), '具名画内说话人每句无条件同步口型')
    assert(line.includes('in the voice timbre referenced from <Audio ' + audio + '>'), '台词必须绑定自己的音色')
    const listenerSubject = result.refs.findIndex((r) => r.kind === 'character' && r.label === listener) + 1
    const next = /<Subject \d+> \(S\d+\) (?:off-screen )?says\b/.exec(body.slice(end))
    const tail = body.slice(end, next ? end + next.index : body.length)
    assert(tail.includes('<Subject ' + subject + '> alone delivers this line.'), '每句必须声明自身说话角色')
    assert(tail.includes('<Subject ' + listenerSubject + '> retain their directed expressions and nonverbal actions without articulating this line.'), '必须精确约束本句对应听者，不能借用别人句子的尾注')
  }
  await check('真实双人行+其他人嘴在动仍需说话人口型归属', async () => {
    const s = clone(baseSpeech)
    s.action_note = '@' + second + '的嘴轻轻开合；@' + first + '保持原有姿态。'
    const tr = { action_note_en: h.assets.charRowsAll.find((c) => c.name === second).name_en + ' gently opens and closes their mouth; ' + h.assets.charRowsAll.find((c) => c.name === first).name_en + ' keeps the established pose.' }
    assertLineOwner(await h.compileSingle(s, { translations: tr }), first, second)
  })
  await check('交换说话人及参考图顺序仍绑定正确图音', async () => {
    const s = clone(baseSpeech); const d = h.parseDialogue(s.dialogue); d[0].character = second; s.dialogue = JSON.stringify(d)
    assertLineOwner(await h.compileSingle(s, { reverseRefs: true }), second, first)
  })
  await check('画外/旁白不生成画内同步口型', async () => {
    for (const variant of [{ offscreen: true }, { voiceover: true }]) {
      const s = clone(baseSpeech); const d = h.parseDialogue(s.dialogue); Object.assign(d[0], variant); s.dialogue = JSON.stringify(d)
      const r = await h.compileSingle(s)
      assert(!r.prompt.includes('mouth movements naturally syncing to the dialogue'))
    }
  })
  await check('同镜双说话人每句独立口型和音色', async () => {
    const s = clone(baseSpeech); const d = h.parseDialogue(s.dialogue)[0]
    s.dialogue = JSON.stringify([d, { ...d, character: second, startTime: s.start_time + 1, endTime: s.start_time + 2 }])
    const r = await h.compileSingle(s)
    assert.equal([...r.prompt.matchAll(/mouth movements naturally syncing to the dialogue/g)].length, 2)
    assertLineOwner(r, first, second)
    assertLineOwner(r, second, first)
  })
  const lateSegment = h.fixture.segments.find((g) => h.fixture.shots.filter((s) => s.segment_id === g.id).length > 1)
  await check('后镜非对白人声及动作声保留镜次归属', async () => {
    const shots = clone(h.fixture.shots.filter((s) => s.segment_id === lateSegment.id))
    const s = shots[shots.length - 1]; s.human_voice = '轻轻呼气。'; s.sound_effects = '被子轻轻摩擦。'
    const sound = 'A soft exhale and a light rustle of the blanket.'
    const r = await h.compileSegment(lateSegment, shots, new Map([[s.id, { soundscape_en: sound }]]))
    const soundTail = r.prompt.split('overall_soundscape:')[1]?.split('non_diegetic_music:')[0] || ''
    assert(soundTail.includes(sound), '后镜人声/动作声不能在段落return时丢失')
    assert(soundTail.includes('[Shot ' + shots.length + ']'), '后镜声音必须具有对应镜次范围')
    assert(soundTail.includes(h.fixture.translations[shots[0].id].soundscape_en), '全段环境声仍须保留')
  })
  assert.equal(JSON.stringify(h.fixture.shots), before, '验证不能改写真实源快照')
  assert(h.captured.length > 0 && h.captured.some((c) => /[\u4e00-\u9fff]/.test(c.input.description)), '必须确实捕获中文源')
  assert.equal(h.getBlockedModelCalls(), 0, '人工转写必须完整，禁止依赖真实LLM兜底')
  const summary = { passed: checks, promptSizes, translationCallsCaptured: h.captured.length, modelCalls: 0, source: '真实中文UI快照；人工忠实英文转写替代LLM；仅验证编译机制，不代表翻译或成片质量' }
  console.log(JSON.stringify(summary, null, 2))
  return { ...summary, harness: h }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await runVerification(process.argv[2])
