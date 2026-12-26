// 单镜动作意图：因果、空间与镜头成立条件的唯一结构化事实源。
// 本模块零依赖、纯函数；计划层、生成期机检与落库共用，不从具体剧本反推特例。

const APPROACH_RE = /蹭近|靠近|接近|贴近|走向|跑向|滚向|移向|凑近/
// 同一组已有的位移词也能跟在方向后，必须接上直接动作对象，不能借后面的提及反推。
const DIRECTION_RE = /向(?:画面)?(左|右)(?:侧|后方|前方|方)?/g
const DIRECT_TRAVEL = /^\s*(?:走|跑|滚|移)(?:入|向|到|至)?\s*/
const ACTION_SENTENCE_BREAK = /[。；;！？!?\r\n]+|(?<!\d)\.|\.(?!\d)/
const ACTION_TIME_PREFIX = /^(?:At\s+\d+(?:\.\d+)?\s*s\b|\d+(?:\.\d+)?\s*(?:s|秒)?\s*[-~–—]\s*\d+(?:\.\d+)?\s*(?:s|秒)\s*[:：]|\d+(?:\.\d+)?\s*(?:s|秒)\s*[:：])\s*[:：]?\s*/i

const clean = (value) => String(value ?? '').trim()
const compact = (value) => clean(value).replace(/[\s，。；;、,.!?！？]/g, '')

const actionSentences = (text) => clean(text).split(ACTION_SENTENCE_BREAK)

export function splitActionClauses(text) {
  return actionSentences(text).flatMap((sentence) => sentence.split(/[，,]/))
    .map((clause) => clause.trim().replace(ACTION_TIME_PREFIX, '').trim()).filter(Boolean)
}

export function normalizeActionIntent(raw) {
  let value = raw
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw || 'null') } catch { return null }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const out = {
    subject: clean(value.subject),
    action: clean(value.action),
    target: clean(value.target),
    causeSpan: clean(value.causeSpan ?? value.cause_span),
  }
  // 这里只透传声明，合法字段与动作依据由共享状态校验器核对；非法形状不能静默丢掉。
  if (Object.hasOwn(value, 'stateChanges')) out.stateChanges = Array.isArray(value.stateChanges)
    ? value.stateChanges.map((entry) => entry && typeof entry === 'object' && !Array.isArray(entry)
      ? { name: clean(entry.name), fields: Array.isArray(entry.fields) ? entry.fields.map(clean) : entry.fields }
      : entry)
    : value.stateChanges
  return Object.values(out).some((v) => typeof v === 'string' ? v : Array.isArray(v) || v != null && typeof v === 'object') ? out : null
}

function stateSideOf(worldState, name) {
  const wanted = clean(name).replace(/^@/, '')
  if (!wanted) return ''
  const entries = String(worldState || '').split(/(?=@)/)
  for (const entry of entries) {
    const match = entry.match(/^@?([^：:\n·，,；;]+)/)
    if (!match || match[1].trim() !== wanted) continue
    if (/frame-left|画面左/.test(entry)) return '左'
    if (/frame-right|画面右/.test(entry)) return '右'
  }
  return ''
}

function directedApproaches(text, names, intent) {
  const results = []
  const intentSubject = clean(intent?.subject).replace(/^@/, ''), intentTarget = clean(intent?.target).replace(/^@/, '')
  for (const sentence of actionSentences(text)) {
    let subject = ''
    for (const raw of sentence.split(/[，,]/)) {
      const clause = raw.trim().replace(ACTION_TIME_PREFIX, '').trim()
      if (ACTION_TIME_PREFIX.test(raw.trim())) subject = ''
      const explicit = names.find((name) => clause.startsWith(`@${name}`) || clause.startsWith(name))
      if (explicit || clause.startsWith('@')) subject = explicit || ''
      if (!subject) continue
      const directions = [...clause.matchAll(DIRECTION_RE)]
      for (const [index, match] of directions.entries()) {
        const movement = clause.slice(match.index + match[0].length, directions[index + 1]?.index)
        const travel = movement.match(DIRECT_TRAVEL)
        const directTarget = travel && names.find((name) => movement.slice(travel[0].length).startsWith(`@${name}`))
        const mentionedTargets = [...new Set(movement.split('@').slice(1)
          .map((mention) => names.find((name) => mention.startsWith(name))).filter((name) => name && name !== subject))]
        let target = directTarget
        if (!target && (APPROACH_RE.test(movement) || (travel && subject === intentSubject && APPROACH_RE.test(intent?.action || '')))) {
          if (mentionedTargets.length === 1) target = mentionedTargets[0]
          else if (!mentionedTargets.length && subject === intentSubject) target = intentTarget
        }
        if (target && target !== subject) results.push({ subject, target, direction: match[1] })
      }
    }
  }
  return results
}

export function validateActionIntent(shot = {}, previousShots = [], { checkCamera = true, checkSpatial = true } = {}) {
  const errors = []
  const intent = normalizeActionIntent(shot.actionIntent ?? shot.action_intent_json)
  const description = clean(shot.description)
  const actionNote = clean(shot.actionNote ?? shot.action_note)
  const cameraAngle = clean(shot.cameraAngle ?? shot.camera_angle)

  // 与 reactionReceiverOf 同口径取 goal 第 4 段（不 filter 空段），兼容「反应{…}」「反应：…」「反应(…)」写法，
  // 不再只认花括号导致冒号式 goal 静默绕过诱因逐字检查。
  const goalSegs = String(shot.goal || '').split('|').map((x) => x.trim())
  const goalReaction = String(goalSegs[3] || '').replace(/^反应\s*[{(]?/, '').replace(/[})]\s*$/, '').trim()
  if (intent?.causeSpan && goalReaction) {
    const available = [...previousShots, shot]
      .map((s) => compact(s.scriptSpan ?? s.script_span)).filter(Boolean).join('|')
    if (!available.includes(compact(intent.causeSpan))) {
      // 判据是「逐字包含」，不通过有两种真因：转述/改写了原文，或诱因确实在后镜。本函数看不到后镜，
      // 无法区分——文案只陈述规则（2026-11-26 ep48：转述被报成「诱因尚未发生」，修复稿无从改起）。
      errors.push({
        code: 'CAUSAL_REACTION_BEFORE_CAUSE',
        message: `表演反应「${goalReaction}」的诱因「${intent.causeSpan}」不是本镜或前镜已承接原文的逐字片段——causeSpan 须逐字复制前镜/本镜 scriptSpan 中的剧本原文；若该诱因属于后镜，本镜反应改写为接收者的即时反应（未回应/停顿/保持），不得把后镜反应写进本镜`,
      })
    }
  }

  if (checkCamera && cameraAngle === '过肩' && !/肩|后脑|前景/.test(description.replace(/过肩(?:视角|镜头|构图)?/g, ''))) {
    errors.push({
      code: 'CAMERA_OVER_SHOULDER_NO_FOREGROUND',
      message: '机位声明为「过肩」，但画面描述没有前景肩背/后脑与焦点对象；在锁定机位下必须明确以谁的肩背为前景、焦点落在谁身上',
    })
  }

  if (checkSpatial) {
    const wsi = shot.worldStateIn ?? shot.world_state_in
    const intentSubject = clean(intent?.subject).replace(/^@/, ''), intentTarget = clean(intent?.target).replace(/^@/, '')
    const names = [...new Set([
      ...[...String(wsi || '').matchAll(/(?:^|[；;])\s*@([^：:\n]+)[：:]/g)].map((match) => match[1].trim()),
      intentSubject, intentTarget,
    ].filter(Boolean))].sort((a, b) => b.length - a.length)
    // 主动作的发起人可能只是接住同伴。方向从实际位移分句取，不能拿任意角色或描述末尾的朝向回填。
    const approaches = directedApproaches(actionNote, names, intent)
    const conflict = (approaches.length ? approaches : directedApproaches(description, names, intent))
      .find(({ subject, target, direction }) => {
        const subjectSide = stateSideOf(wsi, subject), targetSide = stateSideOf(wsi, target)
        return subjectSide && targetSide && subjectSide !== targetSide && direction !== targetSide
      })
    if (conflict) {
      const { subject, target, direction } = conflict
      const targetSide = stateSideOf(wsi, target)
      errors.push({
        code: 'SPATIAL_APPROACH_DIRECTION_CONFLICT',
        message: `「${subject}」要接近「${target}」，但目标在画面${targetSide}侧，动作却写向画面${direction}侧——运动会远离目标；在锁定站位的创作层必须把方向改为画面${targetSide}侧`,
      })
    }
  }

  return errors
}
