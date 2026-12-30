// 段 591 整改零付费常驻回归（库临时备份 + 本地 ffmpeg 实测 + 打桩云端生成，禁止任何外网调用）：
//   node scripts/verify-title-card-and-brief.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3')
const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-titlecard-'))
const tmpDb = path.join(tmpDir, 'data.db')

const srcDb = new Database(path.join(serverRoot, 'data.db'), { readonly: true, fileMustExist: true })
await srcDb.backup(tmpDb)
srcDb.close()
process.env.DB_PATH = tmpDb

// 严禁任何真实模型/外部 HTTP 请求（本地文件读取不走 fetch）。
globalThis.fetch = async () => { throw new Error('verify-title-card 禁止任何外网请求') }

const { query, queryOne, execute } = await import('../db.js')
const { uploadsDir, uploadsRelative, uploadsUrl, continuityTailImagePath } = await import('../paths.js')
const { runFfmpeg } = await import('../ai/ffmpeg.js')
const {
  isPureTitleCardShot, extractTitleCardText, segmentHasTitleCards, segmentEndsWithTitleCard,
  splitTitleCardRuns, flattenTitleCardItems, allocateRunFrames,
} = await import('../ai/titleCard.js')
const { renderTitleCardMp4, concatRunsToMp4, probeVideoMedia, countVideoFrames } = await import('../ai/titleCardRender.js')
const { stripResidualCjk, hasCjkOutsideDialogue, segmentContentFpById } = await import('../ai/shared.js')
const { cleanEnglishFieldValue } = await import('../ai/shotEnglish.js')
const { checkFeedPrompt } = await import('../ai/feedGate.js')
const { validateSixsegPrompt, SIXSEG_OPENING_PHRASE } = await import('../ai/sixsegPrompt.js')
const { buildIrBrief, directorBriefIssues } = await import('../ai/ctxirBrief.js')
const { buildShotCreativeMessages } = await import('../ai/doubao.js')
const { loadSegment } = await import('../ai/compileSegment.js')
const { segmentVideoReview } = await import('../ai/videoReview.js')
const { segmentHasTitleCardsById, salvageShotRow } = await import('../salvageWorker.js')
const { default: videoRouter, executeSegmentV4Job, validateVideoSubmission } = await import('../routes/generate-video.js')

const realRows = Object.fromEntries(query('SELECT * FROM shots WHERE id IN (2452, 2386, 2430, 2450)').map((r) => [r.id, r]))
// 本回归只验证字卡/段执行器链路；测试库副本里把 2450 的旧孤儿主体补成合法主体，
// 避免 2026-12-29 新增的出片主体硬门提前拦住字卡链路测试（真实库不在这里改）。
execute('UPDATE shots SET action_intent_json = ? WHERE id = 2450', [JSON.stringify({ subject: '珠帘后的皇帝', subjectKind: 'unbound_identity', action: '极轻前倾带动明黄袍摆晃动', target: '', causeSpan: '', dialogueOrder: 'parallel' })])
const tailJpg591 = continuityTailImagePath(591)
const tailJpgBackup = fs.existsSync(tailJpg591) ? fs.readFileSync(tailJpg591) : null
const createdTestVideos = new Set()
let passed = 0
let failed = 0

const run = async (name, fn) => {
  try {
    await fn()
    passed += 1
    console.log(`[ OK ] ${name}`)
  } catch (e) {
    failed += 1
    console.error(`[FAIL] ${name}: ${e.stack || e.message}`)
  }
}

async function makeDummyLiveMp4(absPath, seconds, freq = 440, color = 'darkblue') {
  fs.mkdirSync(path.dirname(absPath), { recursive: true })
  await runFfmpeg([
    '-y',
    '-f', 'lavfi', '-i', `color=c=${color}:s=360x640:r=24`,
    '-f', 'lavfi', '-i', `sine=frequency=${freq}:sample_rate=48000:duration=${seconds}`,
    '-t', String(seconds),
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-r', '24',
    '-c:a', 'aac', '-b:a', '96k', '-ar', '48000', '-ac', '2',
    absPath,
  ])
  return absPath
}

async function frameStats(absPath, timeSec) {
  const { stdout } = await runFfmpeg([
    '-hide_banner', '-loglevel', 'error', '-ss', String(timeSec), '-i', absPath,
    '-frames:v', '1', '-vf', 'format=gray', '-f', 'rawvideo', '-',
  ], { encoding: 'buffer' })
  const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout)
  let sum = 0
  let bright = 0
  for (const b of buf) { sum += b; if (b > 180) bright++ }
  return { mean: sum / Math.max(1, buf.length), bright }
}

try {
  await run('字卡识别与文字提取：真实字卡命中、书页特写与袍摆不误伤', () => {
    assert.equal(isPureTitleCardShot(realRows[2452]), true)
    assert.equal(extractTitleCardText(realRows[2452]), '三个月前')
    assert.equal(isPureTitleCardShot(realRows[2386]), true)
    assert.equal(extractTitleCardText(realRows[2386]), '三个月前')
    assert.equal(isPureTitleCardShot(realRows[2430]), false, '木案书页深墨字迹不得判成黑底字卡')
    assert.equal(isPureTitleCardShot(realRows[2450]), false, '袍摆镜不得判成字卡')
    assert.equal(isPureTitleCardShot({ ...realRows[2452], characters: '["某人"]' }), false)
    assert.equal(isPureTitleCardShot({ ...realRows[2452], dialogue: '[{"character":"甲","text":"旁白"}]' }), false)
    assert.equal(isPureTitleCardShot({ ...realRows[2452], script_span: '△黑底白字浮起。', description: '黑底画面。', action_note: '' }), false, '提取不到文字不判本地字卡')
    assert.equal(extractTitleCardText({ script_span: '△字卡：次年春。' }), '次年春')
    assert.equal(extractTitleCardText({ script_span: '“第五日”' }), '第五日')
    const src = fs.readFileSync(path.join(serverRoot, 'ai/titleCard.js'), 'utf8')
    assert(!src.includes('三个月前') && !src.includes('萧衍'), '判定模块不得写死业务文字')
  })

  await run('分组、逐镜字卡展开与整数帧分配总和精确', () => {
    const s = (id, dur, card) => ({ id, duration: dur, characters: card ? '[]' : '["甲"]', dialogue: card ? null : '[]', script_span: card ? `△黑底白字：${card}。` : '△甲站着。', description: card ? '黑底白字' : '室内', action_note: '' })
    const arr = [s(1, 1.2, false), s(2, 5.343, false), s(3, 2, '第一段'), s(4, 1.5, '第二段'), s(5, 4, false)]
    const runs = splitTitleCardRuns(arr)
    assert.deepEqual(runs.map((r) => r.type), ['live', 'card', 'live'])
    const items = flattenTitleCardItems(runs)
    assert.deepEqual(items.map((i) => i.type), ['live', 'card', 'card', 'live'])
    assert.deepEqual(items.filter((i) => i.type === 'card').map((i) => i.text), ['第一段', '第二段'])
    const frames = allocateRunFrames(items.map((i) => i.duration), 14.043, 24)
    assert.equal(frames.reduce((a, b) => a + b, 0), Math.round(14.043 * 24))
    assert(frames.every((f) => f >= 1))
    assert.equal(segmentHasTitleCards([arr[0]]), false)
    assert.equal(segmentEndsWithTitleCard(arr), false)
    assert.equal(segmentEndsWithTitleCard(arr.slice(0, 4)), true)
  })

  await run('官方 §4.5 画内文字保护：双引号原文不剥不翻，引号外中文仍清洗/判脏', () => {
    const cleanedMixed = stripResidualCjk('a plaque reading "营业中", beside 未知中文词')
    assert(cleanedMixed.includes('"营业中"') && !cleanedMixed.includes('未知中文词') && cleanedMixed.includes('beside'), cleanedMixed)
    assert.equal(hasCjkOutsideDialogue('a sign reading "营业中"'), false)
    assert.equal(hasCjkOutsideDialogue('a sign reading 营业中'), true)
    assert.equal(hasCjkOutsideDialogue('<d>[Chinese] 你好</d>'), false)
    const nameMap = new Map([['营业中', 'Open for Business']])
    const r = cleanEnglishFieldValue('a plaque reading "营业中"', nameMap)
    assert.equal(r.cleaned, 'a plaque reading "营业中"')
    assert.equal(r.strippedCjk, false)
    const normal = cleanEnglishFieldValue('A clean white wall.', nameMap)
    assert.equal(normal.cleaned, 'A clean white wall.')
  })

  await run('feedGate：eye-level/hand-drawn 不误报，hem/sleeve 无归属告警且只扫正文', () => {
    const wrap = (body, head = '') => `subject_definitions:\n${head || '<Subject 1> is the woman in <Picture 1>.'}\ndetailed_description:\n[Shot 1] ${body}\noverall_soundscape:\nquiet`
    assert(!checkFeedPrompt(wrap('A handheld eye-level over-the-shoulder close shot shows the hall.')).some((x) => x.code === 'FEED_DANGLING_PART'))
    assert(!checkFeedPrompt(wrap('A clean 2D hand-drawn frame shows the room.')).some((x) => x.code === 'FEED_DANGLING_PART'))
    assert(checkFeedPrompt(wrap('A yellow dragon-robe hem hangs beside the chair.')).some((x) => x.code === 'FEED_DANGLING_PART'))
    assert(checkFeedPrompt(wrap('A loose sleeve hangs near the pillar.')).some((x) => x.code === 'FEED_DANGLING_PART'))
    assert(!checkFeedPrompt(wrap('The seated emperor shifts his hem slightly.')).some((x) => x.code === 'FEED_DANGLING_PART'))
    assert(!checkFeedPrompt(wrap('The woman stands still.', '<Subject 1> wears a red sleeve with gold trim.')).some((x) => x.code === 'FEED_DANGLING_PART'))
  })

  await run('sixseg 机检：完整开场全称硬门 + 双引号原文放行 + 引号外中文硬拦', () => {
    const mk = (body1) => [
      'subject_definitions:', '<Subject 1> is a woman in <Picture 1>.', '', 'summary:', '[reference generation] A scene.', '',
      'retention_analysis:', '<Subject 1> (appears in [Shot 1]): fully_preserved - hair.', '',
      'detailed_description:', `${SIXSEG_OPENING_PHRASE} A quiet interior scene. [Shot 1] ${body1}`,
      '', 'overall_soundscape:', 'Quiet room.', '', 'non_diegetic_music:', 'N/A',
    ].join('\n')
    const meta = { dialogues: [''], subjectTags: ['<Subject 1>'], pictureCount: 1, audioCount: 0, cutTimes: [], charLimit: 20000, bindings: { subjects: [{ tag: '<Subject 1>', kind: 'character', pictures: ['<Picture 1>'], appearsIn: '[Shot 1]' }], frameAnchors: [] } }
    const baseCheck = validateSixsegPrompt(mk('A woman stands still.'), meta)
    assert.equal(baseCheck.ok, true, baseCheck.errors.join('；'))
    const missing = validateSixsegPrompt(mk('A woman stands still.').replace(SIXSEG_OPENING_PHRASE, ''), meta)
    assert.equal(missing.ok, false)
    assert(missing.errors.some((e) => e.includes('完整无字幕底片声明')))
    assert.equal(validateSixsegPrompt(mk('A plaque reads "太平" above a woman.'), meta).ok, true)
    assert.equal(validateSixsegPrompt(mk('这里混了中文散文 A woman.'), meta).ok, false)
  })

  await run('简报与创作规则：原文/资产/归属/群演/字卡例外入简报，directorBriefIssues 零误报', () => {
    const loaded = loadSegment(591)
    const liveShots = loaded.shots.filter((s) => !isPureTitleCardShot(s))
    const segCopy = { ...loaded.segment, blocking_plan: '', duration: 6.543 }
    const { brief } = buildIrBrief({ segment: segCopy, shot: liveShots[0], shots: liveShots, refs: [], audioRefs: [], ctx: { stylePrompt: '' }, duration: 6.543, ratio: '9:16' })
    assert(brief.includes('剧本原文：'))
    assert(brief.includes('人物与局部归属') && brief.includes('未具名群演群体') && brief.includes('文学微动作'))
    assert(brief.includes('实物表面画内文字') && brief.includes('除逐镜描述明确写出的实物表面画内文字外'))
    assert.deepEqual(directorBriefIssues(brief, { segment: segCopy, shots: liveShots }), [])
    const msgs = buildShotCreativeMessages({ current: { scriptSpan: '△珠帘后轻轻一动。', description: '原描述', characters: [], duration: 2, transitionIn: '硬切' }, shotNumber: 'T-1' })
    assert(msgs[0].content.includes('局部归属与群体背景层口径'))
    assert(msgs[1].content.includes('剧本片段：△珠帘后轻轻一动。'))
  })

  await run('真实 ffmpeg：本地黑底白字渲染 + 混合拼接帧数精确且字确实画在画面上', async () => {
    const dir = path.join(tmpDir, 'ffmpeg-unit')
    const cardPath = path.join(dir, 'card.mp4')
    const live1 = path.join(dir, 'live1.mp4')
    const live2 = path.join(dir, 'live2.mp4')
    await renderTitleCardMp4({ text: '次年春', outPath: cardPath, width: 360, height: 640, frames: 48 })
    assert.equal(await countVideoFrames(cardPath), 48)
    const m = await probeVideoMedia(cardPath)
    assert.equal(m.w, 360)
    assert.equal(m.h, 640)
    assert.equal(m.hasAudio, true)
    const midStats = await frameStats(cardPath, 1.0)
    assert(midStats.mean < 30 && midStats.bright > 20, `字卡应为黑底亮字，实测 mean=${midStats.mean} bright=${midStats.bright}`)

    // 模拟云端 7s（ceil 6.543）与 4s（<4s run 拉长）子串，拼接按分配帧数裁回。
    await makeDummyLiveMp4(live1, 7)
    await makeDummyLiveMp4(live2, 4, 660, 'darkgreen')
    const out = path.join(dir, 'stitched.mp4')
    await concatRunsToMp4({
      items: [
        { absPath: live2, hasAudio: true, frames: 29 },
        { absPath: cardPath, hasAudio: true, frames: 36 },
        { absPath: live1, hasAudio: true, frames: 50 },
      ],
      outPath: out, width: 360, height: 640,
    })
    assert.equal(await countVideoFrames(out), 115)
    const s0 = await frameStats(out, 0.5)
    const sCard = await frameStats(out, 2.0)
    assert(s0.mean > 20 && sCard.mean < 30, `拼接顺序不对：实拍均值 ${s0.mean}、字卡均值 ${sCard.mean}`)
  })

  await run('段执行器端到端（库临时备份 + 打桩云端）：段 591 只云端生成 1 次实拍串并拼回字卡，分镜结构不动', async () => {
    const beforeShotCount = queryOne('SELECT COUNT(*) AS n FROM shots WHERE segment_id = 591').n
    const beforeSegCount = queryOne('SELECT COUNT(*) AS n FROM segments WHERE id = 591').n
    const compileCalls = []
    const videoCalls = []
    let seq = 0
    const fakeCompile = async (arg) => {
      compileCalls.push(arg)
      assert(arg.shots.every((s) => !isPureTitleCardShot(s)), '编译器收到了字卡镜头')
      assert.equal(arg.segment.blocking_plan, '', '实拍子串编译副本必须清空含字卡策略的调度卡')
      return {
        effectivePrompt: 'subject_definitions:\n<Subject 1> is a woman.\nsummary:\n[reference generation] A scene.\ndetailed_description:\n[Shot 1] A figure behind a bead curtain moves slightly.\noverall_soundscape:\nquiet\nnon_diegetic_music:\nN/A', briefZh: 'mock 实拍简报', refs: [], audioList: [],
        normalizedAspectRatio: '9:16 (Portrait Widescreen)', normalizedMegapixels: '1.5', normalizedDuration: 7,
        isCombat: false, promptDegrades: [], tailAnchorUrl: '', rawFeedback: '', pipeline: 'sixseg',
      }
    }
    const fakeGen = async (args) => {
      videoCalls.push(args)
      const rel = `videos/shot_seg-591-r${videoCalls.length - 1}_v4_test${Date.now() + seq++}.mp4`
      await makeDummyLiveMp4(path.join(uploadsDir, rel), Math.max(4, Number(args.duration) || 7), 440)
      return { success: true, videoUrl: uploadsUrl(rel), taskId: 'mock-cloud-task-' + videoCalls.length }
    }
    const res = await executeSegmentV4Job(
      { id: '', segment_id: 591, shot_id: realRows[2452].id, engine: 'h3yz', params_json: JSON.stringify({ forceRetry: true, confirmUnverified: true, pipeline: 'sixseg', aspectRatio: '9:16 (Portrait Widescreen)' }) },
      { updateProgress: () => {}, compileSegment: fakeCompile, generateVideo: fakeGen },
    )
    assert.equal(res.success, true, JSON.stringify(res))
    assert.equal(compileCalls.length, 1)
    assert.deepEqual(compileCalls[0].shots.map((s) => s.id), [2451])
    assert.equal(videoCalls.length, 1)
    assert(!String(videoCalls[0].prompt).includes('三个月前'), '云端提示词不得包含字卡文字')
    const segRow = queryOne('SELECT * FROM segments WHERE id = 591')
    assert.equal(segRow.video_generated, 1)
    assert.equal(segRow.video_content_fp, segmentContentFpById(591))
    assert.equal(segRow.contract_issues_json || '', '')
    assert.equal(queryOne('SELECT COUNT(*) AS n FROM shots WHERE segment_id = 591').n, beforeShotCount)
    assert.equal(queryOne('SELECT COUNT(*) AS n FROM segments WHERE id = 591').n, beforeSegCount)
    const finalAbs = path.join(uploadsDir, uploadsRelative(segRow.video_url))
    createdTestVideos.add(finalAbs)
    assert.equal(await countVideoFrames(finalAbs), Math.round(8.543 * 24))
    const livePart = await frameStats(finalAbs, 2.0)
    const cardPart = await frameStats(finalAbs, 7.5)
    assert(cardPart.mean < 30 && cardPart.bright > 10 && livePart.mean > cardPart.mean + 5, `成片实拍/字卡顺序异常：live mean=${livePart.mean}, card mean=${cardPart.mean} bright=${cardPart.bright}`)
    const gateAlerts = queryOne(`SELECT COUNT(*) AS n FROM system_alerts WHERE shot_id IN (2450,2451,2452) AND source IN ('cutPointGate','qc-render') AND (resolved_at IS NULL OR resolved_at = '')`).n
    assert.equal(gateAlerts, 0, '字卡段不应留下卡导出的切点/黑帧静止告警')
  })

  await run('纯本地字卡段：0 次编译、0 次云端，qc_status=pass、指纹匹配、看片自动验收', async () => {
    try {
      execute(`INSERT INTO segments (id, storyboard_scene_id, segment_number, duration, created_at) VALUES (990591, (SELECT storyboard_scene_id FROM segments WHERE id = 591), 99, 2, datetime('now'))`)
      execute('UPDATE shots SET segment_id = 990591 WHERE id = 2452')
      let forbiddenCalls = 0
      const res = await executeSegmentV4Job(
        { id: '', segment_id: 990591, shot_id: 2452, engine: 'h3yz', params_json: JSON.stringify({ forceRetry: true, confirmUnverified: true, pipeline: 'ctxir' }) },
        {
          updateProgress: () => {},
          compileSegment: async () => { forbiddenCalls++; throw new Error('纯字卡不应编译') },
          generateVideo: async () => { forbiddenCalls++; throw new Error('纯字卡不应调云端') },
        },
      )
      assert.equal(res.success, true, JSON.stringify(res))
      assert.equal(forbiddenCalls, 0)
      const segRow = queryOne('SELECT * FROM segments WHERE id = 990591')
      assert.equal(segRow.video_generated, 1)
      assert.equal(segRow.qc_status, 'pass')
      assert.equal(segRow.video_content_fp, segmentContentFpById(990591))
      const abs = path.join(uploadsDir, uploadsRelative(segRow.video_url))
      createdTestVideos.add(abs)
      assert.equal(await countVideoFrames(abs), 48)
      const review = segmentVideoReview(117, 990591)
      assert.equal(review.status, 'accepted')
      assert.equal(fs.existsSync(tailJpg591), false, '纯字卡段末不得留黑字尾帧锚')
    } finally {
      execute('UPDATE shots SET segment_id = 591 WHERE id = 2452')
    }
  })

  await run('提交门：普通 2s 段仍拦、纯字卡 DURATION_INVALID 豁免而非字卡仍拦', () => {
    const liveShot = queryOne("SELECT s.*, ss.episode_id, ss.scene_number FROM shots s JOIN storyboard_scenes ss ON ss.id=s.storyboard_scene_id WHERE s.id = 2451")
    const shortNonCard = validateVideoSubmission(liveShot, { segmentData: { segment: { id: 9991, segment_number: 9, duration: 2 }, shots: [{ ...liveShot, duration: 2 }] }, forceRetry: true })
    assert.equal(shortNonCard.ok, false)
    assert.equal(shortNonCard.segmentDurationInvalid, true)

    execute("UPDATE shots SET contract_issues_json = '' WHERE segment_id = 591")
    execute(`UPDATE shots SET contract_issues_json = '{"errors":[{"code":"DURATION_INVALID","message":"单切段需4-15s"}]}' WHERE id = 2452`)
    const loaded = loadSegment(591)
    const okForCard = validateVideoSubmission(loaded.shots[0], { segmentData: loaded, forceRetry: true, confirmUnverified: true })
    assert.equal(okForCard.ok, true, okForCard.error)

    execute(`UPDATE shots SET contract_issues_json = '{"errors":[{"code":"DURATION_INVALID","message":"单切段需4-15s"}]}' WHERE id = 2451`)
    const blockedLive = validateVideoSubmission(loaded.shots[0], { segmentData: loaded, forceRetry: true, confirmUnverified: true })
    assert.equal(blockedLive.ok, false, '非字卡镜的 DURATION_INVALID 仍须拦截')
    execute("UPDATE shots SET contract_issues_json = '' WHERE segment_id = 591")
  })

  await run('预检路由：纯字卡段在 builtin 预检下严格零 LLM（外网 fetch 已禁）且无 error 拦截', async () => {
    try {
      execute(`INSERT INTO segments (id, storyboard_scene_id, segment_number, duration, created_at) VALUES (990592, (SELECT storyboard_scene_id FROM segments WHERE id = 591), 98, 2, datetime('now'))`)
      execute('UPDATE shots SET segment_id = 990592 WHERE id = 2452')
      const handler = videoRouter.stack.find((layer) => layer.route?.path === '/video-precheck')?.route.stack[0]?.handle
      assert(typeof handler === 'function', '未找到 /video-precheck handler')
      let statusCode = 200
      let payload = null
      await handler({ body: { shotIds: [2452], pipeline: 'builtin' } }, {
        status(c) { statusCode = c; return this },
        json(v) { payload = v; return this },
      })
      assert.equal(statusCode, 200, JSON.stringify(payload))
      assert(payload?.success === true, JSON.stringify(payload))
      assert.equal((payload.issues || []).filter((i) => i.level === 'error').length, 0, JSON.stringify(payload.issues))
    } finally {
      execute('UPDATE shots SET segment_id = 591 WHERE id = 2452')
    }
  })

  await run('打捞守卫：含字卡段的单个云端任务不得整段打捞覆盖，segmentHasTitleCardsById 准确', () => {
    assert.equal(segmentHasTitleCardsById(591), true)
    assert.equal(segmentHasTitleCardsById(589), false)
    const segBefore = queryOne('SELECT video_url FROM segments WHERE id = 591').video_url
    execute(`INSERT INTO salvage_queue (shot_id, shot_number, episode_id, segment_id, task_id, enqueued_at, status) VALUES (2450, '1-8', 117, 591, 'mock-salvage-guard', datetime('now'), 'pending')`)
    const row = queryOne(`SELECT * FROM salvage_queue WHERE task_id = 'mock-salvage-guard'`)
    salvageShotRow(row, Buffer.from('partial-run-bytes'))
    assert.equal(queryOne('SELECT video_url FROM segments WHERE id = 591').video_url, segBefore)
    assert.equal(queryOne('SELECT status FROM salvage_queue WHERE id = ?', [row.id]).status, 'dead')
  })
} finally {
  for (const abs of createdTestVideos) {
    try { if (abs && fs.existsSync(abs)) fs.unlinkSync(abs) } catch { }
  }
  if (tailJpgBackup) fs.writeFileSync(tailJpg591, tailJpgBackup)
  try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch { }
}

console.log(`\nverify-title-card-and-brief: passed=${passed} failed=${failed}`)
if (failed > 0) process.exit(1)
process.exit(0)
