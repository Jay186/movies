// 本地 OpenAI 兼容 mock 服务（仅供零付费回归模拟）：走真实 HTTP + SSE 通道，不访问外网。
import http from 'node:http'
import { SHOT_SIZE_MAX_SCOPE } from '../ai/shotSizeScope.js'
import { normalizeShotType } from '../ai/shotTypes.js'

function parseBeatBlock(userText) {
  const out = []
  for (const line of String(userText || '').split(/\r?\n/)) {
    const m = line.match(/^#(\d+)\s+\[(台词|动作|定格)\]\s+(.+)$/)
    if (m) out.push({ ordinal: Number(m[1]), kindLabel: m[2], sourceText: m[3].replace(/\s*｜\s*事实:.*$/, '').trim() })
  }
  return out
}

function buildPlanFromBeats(sourceText, beats, knownSpeakers, assetCharNames, assetPropNames, primarySceneName, extractDialogue) {
  // 每行拍点一镜（最稳定：单镜至多一句台词，平台自动排轴时长不易超 15s 或低于 4s 成段下限）
  const groups = []
  for (const beat of beats) {
    const start = sourceText.indexOf(beat.sourceText)
    let span = ''
    if (start >= 0) span = sourceText.slice(start, start + beat.sourceText.length).trim()
    else {
      // 归一空白兜底匹配（不跨行）
      const compactTarget = beat.sourceText.replace(/\s+/g, '')
      const lines = sourceText.split(/\r?\n/)
      const hit = lines.find((line) => line.trim() && line.replace(/\s+/g, '').includes(compactTarget))
      span = (hit || beat.sourceText).trim()
    }
    groups.push({ beats: [beat], span })
  }

  const toShot = (g, idx, isFirst) => {
    const span = g.span
    const dialogue = extractDialogue(span, [], { knownSpeakers }).map((d) => ({
      character: d.speaker, text: d.text, tone: d.tone || '平稳', offscreen: false,
    }))
    const mentionedChars = assetCharNames.filter((name) => span.includes(name))
    const forDialogue = dialogue.map((d) => d.character).filter((n) => assetCharNames.includes(n))
    const characters = [...new Set([...mentionedChars, ...forDialogue])].slice(0, 3)
    const propAssets = assetPropNames.filter((name) => name && span.includes(name)).slice(0, 3)
    const angles = ['正面', '侧45度', '侧面']
    const sizes = ['中景', '近景', '全景']
    const shotType = sizes[idx % sizes.length]
    const cameraAngle = angles[idx % angles.length]
    const subject = characters[0] || ''
    const targetName = characters[1] || subject || '对方'
    const shot = {
      scriptSpan: span,
      visualIntent: `围绕「${span.replace(/\s+/g, '').slice(0, 12)}」呈现关键动作与人物反应`,
      director: { viewpoint: '观众跟随画内主要角色观察现场变化', composition: '主体置于画面三分线位置，保证动作与面部清晰可见' },
      dialogue,
      purpose: '推进本场动作或对话的信息变化',
      goal: characters.length ? `目标{让${targetName}给出回应} | 障碍{对方保持防备不愿开口} | 战术{追问试探并观察神态} | 反应{${targetName}停顿片刻后抬眼}` : '',
      emotionTone: '紧绷试探',
      shotRole: '主镜',
      transitionIn: isFirst ? '硬切' : '承接',
      shotType, cameraAngle, cameraElevation: '平视', cameraMovement: '固定',
      lens: '标准 35mm', colorLighting: '冷白光自上方均匀照下',
      spaceType: 'S2', spaceEvidence: '室内房间面积约三十平方米，空间闭合',
      characters,
      sceneAssets: primarySceneName ? [primarySceneName] : [],
      propAssets,
    }
    if (subject) {
      shot.actionIntent = { subject, subjectKind: 'character', action: '抬手并转身回应', target: targetName === subject ? '' : targetName, causeSpan: '' }
    }
    const ordinals = g.beats.map((b) => b.ordinal)
    if (ordinals.length) shot.scriptBeatIds = ordinals
    return shot
  }

  const shots = groups.map((g, idx) => toShot(g, idx, idx === 0))
  // 按 2-3 镜聚段（平台也会按真实时长自动拆段/重组）
  const segments = []
  for (let s = 0; s < shots.length; s += 3) {
    segments.push({
      overallSoundscape: '室内安静环境底噪',
      nonDiegeticMusic: '',
      blockingPlan: [
        '【场景坐标系】南=门，北=窗，东=桌，西=椅，也是本段机位所在南侧',
        '【人物初始位】甲位于桌南侧站立，面朝北，双手自然垂落',
        '【节拍闭环】起势看向前方 → 转向对手 → 回应 → 停顿收势',
        '【镜头策略】中景与近景交替，保持轴线不越轴',
        '【权力几何】双方平视对峙，无明显高低差',
        '【对话/群戏调度链】说话者发言后切听者反应',
        '【道具账】无关键道具交接',
      ].join('\n'),
      shots: shots.slice(s, s + 3),
    })
  }
  return { title: 'Mock 场景', locationRefs: [], segments }
}

function buildCreativeFromPlanShot(planShot) {
  const chars = Array.isArray(planShot.characters) ? planShot.characters : []
  const who = chars[0] || ''
  return {
    description: who
      ? `@${who}身体朝向画面深处，手停在身侧，目光投向画外对手，冷白灯光从上方落在肩侧。`
      : '室内桌面上的陈设保持原位，窗外微风吹动帘角，冷白灯光从上方均匀铺洒在桌面。',
    actionNote: who
      ? `${who}先停顿半秒，随后抬起手并轻轻转身，目光看向对手方向；说完台词后保持注视姿态，嘴唇随台词自然开合。`
      : '帘角轻轻摆动后停住，尘埃在光线下缓缓浮动，最后画面归于平稳。',
    dialogue: [],
    humanVoice: '',
    soundEffects: '',
    finalFrame: who
      ? `${who}站在桌旁，面朝对手方向，双手自然垂落，冷白光自上方照在肩头。`
      : '桌面陈设停在原位，帘角垂落静止，冷白光自上方照在桌面上。',
    // 方案 A 通用版：模拟「合规模型」按本镜景别声明主体可见范围（取该景别上限，合规）。
    // mock 不故意违规——越界由生成期硬门拦，另由 verify 脚本按需构造违规样本。
    visibleScope: SHOT_SIZE_MAX_SCOPE[normalizeShotType(planShot.shotType || planShot.shot_type || '')] || '局部',
  }
}

// 兜底生成 actionNote：若提示词带自动排轴事件，把 visibleEvidence / subjects 嵌进动作正文帮助时序绑定
function composeActionNoteFromPrompt(userContent, planShot) {
  const marker = '沿用这些相对阶段，不增添独立主动作：'
  const start = String(userContent).indexOf(marker)
  let actionLines = []
  if (start >= 0) {
    const from = start + marker.length
    const end = String(userContent).indexOf('。', from)
    const raw = String(userContent).slice(from, end > 0 ? end : undefined)
    try {
      const events = JSON.parse(raw)
      for (const ev of Array.isArray(events) ? events : []) {
        const subs = Array.isArray(ev?.subjects) && ev.subjects.length ? ev.subjects.join('') : (planShot.characters?.[0] || '')
        const evText = String(ev?.visibleEvidence || '停顿片刻').trim()
        if (subs && evText) actionLines.push(`${subs}${evText.startsWith(subs) ? '' : '：'}${evText}`)
        else if (evText) actionLines.push(evText)
      }
    } catch { /* ignore */ }
  }
  if (actionLines.length) {
    return `${actionLines.join('；')}。说完台词后保持姿态，嘴唇随台词自然开合。`
  }
  return buildCreativeFromPlanShot(planShot).actionNote
}

export async function startMockLlmServer({ samples, assetsByEpisode, extractDialogue, extraLegacyFields = false }) {
  const http = await import('node:http')
  let received = 0
  const byKind = {}
  const planCache = new Map()

  const getAssetInfo = (episodeId) => {
    const a = assetsByEpisode.get(episodeId) || { characters: [], props: [], scenes: [] }
    return {
      chars: a.characters.map((x) => x.name).filter(Boolean),
      props: a.props.map((x) => x.name).filter(Boolean),
      scene: (a.scenes[0] && (a.scenes[0].title || a.scenes[0].name)) || '',
    }
  }

  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || !String(req.url || '').endsWith('/chat/completions')) {
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'not found' }))
      return
    }
    let bodyText = ''
    for await (const chunk of req) bodyText += chunk.toString('utf8')
    let body
    try { body = JSON.parse(bodyText) } catch {
      res.writeHead(400); res.end('{}'); return
    }
    received++
    const messages = Array.isArray(body.messages) ? body.messages : []
    const system = String(messages[0]?.content || '')
    const userMsg = [...messages].reverse().find((m) => m.role === 'user')
    const userContent = String(userMsg?.content || '')
    const allUser = messages.filter((m) => m.role === 'user').map((m) => m.content).join('\n')

    let payload = {}
    let kind = 'other'
    if (system.includes('你是电影分镜导演。本次只输出【拍摄计划】')) {
      kind = 'plan'
      const sample = samples.find((s) => allUser.includes(s.sourceText)) || samples[0]
      // 重试时最后一条 user 是诊断文本，拍点清单在最初含【本场剧本】的用户消息里
      const planUser = messages.filter((m) => m.role === 'user').find((m) => String(m.content).includes('【本场剧本'))?.content || userContent
      const beats = parseBeatBlock(planUser)
      const knownSpeakers = [...new Set([...getAssetInfo(sample.episodeId).chars, ...beats.map((b) => b.sourceText.split('：')[0])])]
      // 用项目资产说话人名单 + 常见解析说话人：直接用 extractDialogue 对整场的提取结果更准
      const assetInfo = getAssetInfo(sample.episodeId)
      const dialogueAll = extractDialogue(sample.sourceText, [], { knownSpeakers: [...assetInfo.chars, ...knownSpeakers] })
      const realSpeakers = [...new Set([...assetInfo.chars, ...dialogueAll.map((d) => d.speaker)])]
      const plan = buildPlanFromBeats(sample.sourceText, beats, realSpeakers, assetInfo.chars, assetInfo.props, assetInfo.scene, extractDialogue)
      planCache.set(sample.key, plan)
      payload = plan
    } else if (system.includes('你是电影分镜导演，只负责单镜创作表达')) {
      kind = 'creative'
      const spanLine = userContent.split(/\r?\n/).find((l) => l.startsWith('剧本片段：')) || ''
      const span = spanLine.replace(/^剧本片段：/, '').trim()
      let planShot = null
      for (const p of planCache.values()) {
        planShot = (p.segments || []).flatMap((s) => s.shots || []).find((sh) => sh.scriptSpan.trim() === span)
        if (planShot) break
      }
      if (!planShot) {
        const anyPlan = [...planCache.values()][0]
        planShot = (anyPlan?.segments || [])[0]?.shots?.[0] || { characters: [], scriptSpan: span }
      }
      const creative = buildCreativeFromPlanShot(planShot)
      creative.actionNote = composeActionNoteFromPrompt(userContent, planShot)
      if (extraLegacyFields) {
        // 模拟真实模型不听话：给了合法 finalFrame 文本的同时，自吐一批枚举值全错的退役结构表
        const name = planShot.characters?.[0] || '一二'
        creative.initialState = [{ name, side: 'bogus_side', posture: 'bogus_posture', facing: 'bogus_facing', holding: 'not_a_prop' }]
        creative.finalState = [{ name, side: 'also_bogus', posture: 'wrong', facing: 'wrong' }]
        creative.finalLight = 'warm bogus light'
      }
      payload = creative
    } else if (system.includes('你是剧本制片助理。')) {
      kind = 'source-prepare'
      let input = null
      try { input = JSON.parse(userContent) } catch { input = null }
      payload = { beats: (input?.beats || []).map((b) => ({ ordinal: b.ordinal, facts: [], emptyReason: '本地 mock 空候选' })) }
    } else if (system.includes('你是独立的分镜语义复核员。')) {
      kind = 'semantic-review'
      let input = null
      try { input = JSON.parse(userContent) } catch { input = null }
      payload = { verdict: 'pass', reviewedShots: (input?.candidate?.shots || []).map((s) => s.shotNumber), issues: [] }
    } else {
      kind = 'other:' + system.slice(0, 20)
      payload = { fixes: [] }
    }
    byKind[kind] = (byKind[kind] || 0) + 1

    const content = JSON.stringify(payload)
    const inTokens = Math.round(messages.reduce((n, m) => n + String(m.content || '').length, 0) / 2.2)
    const outTokens = Math.max(10, Math.round(content.length / 2.2))
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' })
      const chunk = { id: 'mock', choices: [{ index: 0, delta: { role: 'assistant', content } }] }
      const tail = { id: 'mock', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: inTokens, completion_tokens: outTokens } }
      res.write(`data: ${JSON.stringify(chunk)}\n\n`)
      res.write(`data: ${JSON.stringify(tail)}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({
        id: 'mock', choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: inTokens, completion_tokens: outTokens },
      }))
    }
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    port, baseUrl: `http://127.0.0.1:${port}`,
    stats: () => ({ received, byKind: { ...byKind } }),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}
