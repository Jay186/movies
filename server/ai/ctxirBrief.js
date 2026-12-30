// 中文简报构建器（设计定稿 v2 §4.2）——ctxir 管线的唯一输入正文。
// 职责：从段/镜/资产 DB 数据确定性派生中文简报。零 LLM、零硬编码剧本、只读不写库。
//
// 简报七节结构（两轮实验迭代定型，见 server/generated/contextir/ 留痕）：
//   1 场景与光线基调（image-wins 声明）  2 参考素材逐项标注（参考图N/参考音频N）
//   3 硬性约束段（全部从结构化字段派生：镜级 final_frame / world_state_in、
//     台词有无 → 禁额外人声、画风禁项、平台「无文字水印」不变式——禁止按剧本写死）
//   4 段落规格（时长/比例/镜数/机位）    5 逐镜描述（[镜头N｜秒区间｜景别·角度·运镜] +
//     画面/动作/表演行/情绪/光色/台词（含语气与画外）/时间计划）
//   6 段级声音                            7 风格
import { config } from '../config.js'
import { parseDialogue } from './dialogue.js'
import { renderTimingPlan, renderExplicitHoldZh } from './shotTimingPlan.js'
import { irRatioOf } from './ctxir.js'
import { ruleIdForCode } from './ruleRegistry.js'

const KIND_LABEL_ZH = { character: '角色', scene: '场景', prop: '道具' }

function cleanText(v) {
  return String(v ?? '').replace(/\s+/g, ' ').trim()
}

// 秒数按毫秒精度输出（3.25 / 6.5 / 4）。此前四舍五入到 0.1s：亚秒切点下最多 50ms 的取整误差
// 会让简报秒区间与出片切点（毫秒口径）对不上，写稿模型拿到两套略有出入的数字。
function fmtSec(n) {
  return String(Math.round((Number(n) || 0) * 1000) / 1000)
}

// 台词行的结构化时刻（秒）：优先认数据库实际形态 startTime/endTime（绝对时间轴，
// 见 audioSyncQc.js「dialogue.startTime/endTime 与 shots.start_time 同为绝对时间轴」），
// 换算为编译单元内相对时刻 = 绝对值 − 单元起点（首镜 start_time）；缺起点则不输出——
// 宁可无时刻，也不把绝对秒错当段内秒（2026-11-06 段442 同类教训）。
// 兼容相对键形态：{ start, end } / { startSec, endSec } / { start_sec, end_sec } / { at } / { time }。
function dialogueTimingOf(line, shotBaseSec, unitAbsStart = null) {
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null)
  const absStart = num(unitAbsStart)
  if (absStart != null) {
    const s = num(line?.startTime)
    const e = num(line?.endTime)
    if (s != null) {
      const rs = Math.max(0, s - absStart)
      return e != null && e >= s
        ? `（第 ${fmtSec(rs)}-${fmtSec(Math.max(rs, e - absStart))} 秒）`
        : `（第 ${fmtSec(rs)} 秒）`
    }
  }
  const keys = [
    ['start', 'end'],
    ['startSec', 'endSec'],
    ['start_sec', 'end_sec'],
  ]
  for (const [a, b] of keys) {
    const s = num(line?.[a])
    const e = num(line?.[b])
    if (s != null) {
      const rs = s + shotBaseSec
      return e != null && e >= s ? `（第 ${fmtSec(rs)}-${fmtSec(e + shotBaseSec)} 秒）` : `（第 ${fmtSec(rs)} 秒）`
    }
  }
  const at = num(line?.at) ?? num(line?.time)
  if (at != null) return `（第 ${fmtSec(at + shotBaseSec)} 秒）`
  return ''
}

// 资产中文外观要点：refs 条目自带 desc（收集期从资产 description 中文列取出）；
// 缺失时按 assetId / 名字回查 ctx 行（同一事实源，不新造记录）。
function refDescZh(ref, ctx) {
  const d = cleanText(ref?.desc)
  if (d) return d
  const id = ref?.assetId
  const byName = (rows) => rows.find((r) => String(r?.name || '') === String(ref?.sourceName || ref?.label || ''))
  try {
    if (ref?.kind === 'character') {
      const row = (id != null ? ctx.charRowsAll.find((r) => Number(r?.id) === Number(id)) : null) || byName(ctx.charRowsAll)
      return cleanText(row?.description)
    }
    if (ref?.kind === 'prop') {
      const row = (id != null ? ctx.propRows.find((r) => Number(r?.id) === Number(id)) : null) || byName(ctx.propRows)
      return cleanText(row?.description)
    }
    if (ref?.kind === 'scene') {
      const row = (id != null ? ctx.sceneRows.find((r) => Number(r?.id) === Number(id)) : null) || byName(ctx.sceneRows)
      return cleanText(row?.summary)
    }
  } catch { /* 回查失败即无外观要点，标注行照常产出 */ }
  return ''
}

// 第一节：场景与光线基调（image-wins 声明）。数据源：场景行（中文列）+ 场景 ref 描述。
function sceneAndLightSection({ refs, ctx }) {
  const sceneRefs = refs.filter((r) => r.kind === 'scene')
  const lines = []
  const seen = new Set()
  for (const r of sceneRefs) {
    const id = r.assetId
    let row = null
    try {
      row = id != null ? ctx.sceneRows.find((s) => Number(s?.id) === Number(id)) || null : null
    } catch { row = null }
    const title = cleanText(row?.title) || cleanText(r.sourceName || r.label)
    const summary = cleanText(row?.summary) || cleanText(r.desc)
    const timeOfDay = cleanText(row?.time_of_day)
    const airMedium = cleanText(row?.air_medium)
    const key = `${title}|${summary}|${timeOfDay}|${airMedium}`
    if (!title || seen.has(key)) continue
    seen.add(key)
    const parts = [`场景「${title}」`]
    if (summary) parts.push(summary)
    if (timeOfDay) parts.push(`时段：${timeOfDay}`)
    if (airMedium) parts.push(`空气介质：${airMedium}`)
    lines.push(parts.join('，'))
  }
  // image-wins 声明：画面以参考图为准（平台不变式，不依赖剧本）
  lines.push('画面以参考图为准：构图、光线方向、色调与陈设都跟随场景参考图，文字描述只做补充，不推翻参考图。')
  return lines.length ? `【场景与光线基调】\n${lines.join('\n')}` : ''
}

// 第二节：参考素材逐项标注。参考图 N 按图槽顺序（与工作流 refs 槽位一一对应，实验实证同序），
// 参考音频 N 按音色槽顺序（= 本单元开口顺序）。
function referenceSection({ refs, audioRefs, ctx }) {
  const lines = []
  let pic = 0
  for (const r of refs) {
    if (!cleanText(r?.image)) continue
    pic += 1
    const n = pic
    if (r.kind === 'character') {
      const desc = refDescZh(r, ctx)
      lines.push(`参考图${n}是角色「${cleanText(r.label)}」${desc ? `（${desc}）` : ''}`)
    } else if (r.kind === 'scene') {
      const desc = refDescZh(r, ctx)
      lines.push(`参考图${n}是场景「${cleanText(r.label)}」${desc ? `（${desc}）` : ''}`)
    } else if (r.kind === 'prop') {
      const desc = refDescZh(r, ctx)
      lines.push(`参考图${n}是道具「${cleanText(r.label)}」${desc ? `（${desc}）` : ''}`)
    } else if (r.kind === 'continuity') {
      lines.push(`参考图${n}是上一镜/上一段的末帧画面（只作画面衔接参照：本段开头直接从该画面延续，不代表新增内容）`)
    } else {
      lines.push(`参考图${n}是「${cleanText(r.label)}」的参考图`)
    }
  }
  let aud = 0
  for (const a of audioRefs) {
    if (!cleanText(a?.audio)) continue
    aud += 1
    lines.push(`参考音频${aud}是「${cleanText(a.label)}」的音色，只取音色，不复制原声内容与情绪`)
  }
  return lines.length ? `【参考素材】\n${lines.join('\n')}` : ''
}

// 第三节：硬性约束段。全部从结构化字段确定性派生（铁律 3），禁止按剧本写死：
//   状态锁 ← shots[].world_state_in / final_frame（创作层结构化状态列）
//   禁额外人声 ← dialogue 行数（结构化数据，非文本反推）
//   无文字水印 ← 平台不变式（config.video.h3GlobalNegative 开关控制，与 builtin 全局负面块同源）
//   画风禁项 ← ctx.styleBansFilmLook（画风预设结构化禁项判定）
function constraintSection({ shots, ctx, hasDialogue, segment = null }) {
  const lines = []
  // 状态锁：开场状态（段首镜/首镜 world_state_in）+ 每镜末帧（final_frame 中文一句话：
  // 位置+姿态+朝向+持物+光位——覆盖物/姿态约束随末帧文本自然进入，不另行发明）
  const first = shots[0]
  const isSubRun = segment?.clipIsSubRun === true
  // 实拍子串开场态优先取首镜 description（创作契约保证是「本镜第一帧正在进行的画面」）：
  // world_state_in 按契约由「上一镜末帧 + 本镜起始态」拼成，混有本地字卡/静帧片段的人物与道具，
  // 子串模型拿到会照着画（段 591 珠帘混进特写）。非子串路径逐字保持原口径。
  const openState = isSubRun
    ? (cleanText(first?.description) || cleanText(first?.world_state_in ?? first?.worldStateIn))
    : cleanText(first?.world_state_in ?? first?.worldStateIn)
  if (openState) {
    const subRunNote = isSubRun
      ? '本片段紧接平台本地合成的字卡/静帧之后独立起镜，开场即上述本片段首镜自身画面，不要复现本地片段或上一镜的构图与主体，空间坐标系与绝对方位仍服从【导演调度卡】'
      : ''
    lines.push(`本段开场画面状态：${openState}（开场即该状态，不做额外交代${subRunNote ? `；${subRunNote}` : ''}）`)
  }
  for (let i = 0; i < shots.length; i++) {
    const s = shots[i]
    const ff = cleanText(s.final_frame)
    if (ff) lines.push(`镜 ${i + 1} 结束时画面必须停留在：${ff}`)
  }
  // 禁额外人声：由台词行有无、以及本段是否声明了表演性人声（shots.human_voice）决定措辞。
  // 2026-12-26 修：此前只按台词有无一刀切写「不得出现任何其他人声」，把创作层写明的
  // 喘息/惊呼/低鸣/哽咽一并禁掉（与 humanVoice 契约正面冲突）。已声明的人声在【段级声音】逐项列出。
  const humanVoices = unitShotsHumanVoices(shots)
  if (hasDialogue && !humanVoices.length) {
    lines.push('除下方逐镜描述中写明的台词外，不得出现任何其他人声（无呻吟、无应答、无哼唱、无即兴拟声）。')
  } else if (hasDialogue && humanVoices.length) {
    lines.push('除下方逐镜描述中写明的台词，以及【段级声音】中列出的表演性人声外，不得出现任何其他人声。')
  } else if (!hasDialogue && humanVoices.length) {
    lines.push('本段没有台词：不得出现台词或画外音；只允许出现【段级声音】中列出的表演性人声。')
  } else {
    lines.push('本段没有台词：不得出现任何角色人声与画外音。')
  }
  // 平台不变式：无文字水印（为实物表面画内文字保留官方 §4.5 例外；纯黑底字卡已由本地渲染接管不进简报）
  if (config.video?.h3GlobalNegative !== false) {
    lines.push('画面中不得出现字幕、水印或标识；除逐镜描述明确写出的实物表面画内文字外，不得出现其他文字。')
  }
  lines.push('实物表面画内文字：简报明确写出的匾额、招牌、旗幡、碑刻、文书手令等实物表面上的可见文字（非整屏纯黑底转场字卡），必须保留原文字与标点、用英文半角双引号 "原文" 包住（如 a sign reading "原文"），绝不翻译成英文释义、绝不写进 <d> 台词标签；此为上方无文字条款的唯一例外。')
  lines.push('人物与局部归属：袍摆、衣角、袖口、手、背影、人影等局部出现时，必须先写人（人物或身份称谓）当主语、写清坐姿或站姿与位置，再写「他的/她的 + 部位或衣物」（例如「珠帘后龙椅上端坐着穿明黄龙袍的皇帝，他的袍摆垂在膝前」），禁止把衣物下摆或袖口单独写成挂在椅旁或墙边的主语。')
  lines.push('未露脸或未建卡人物：身份明确的写身份称谓（如「端坐的皇帝 / 珠帘后的掌权者」），龙套写泛称；只用于文字描述，不编姓名、不加 @、不绑参考图或角色标签图槽；简报中未绑参考图的人物可用身份称谓直接描写，不受「只能点角色资产名」的限制。')
  lines.push('文学微动作具象化：遇到「轻轻一动 / 微微一颤」类微动作，展开为小幅可见的身体带动（如身体微微前倾、扶在扶手上的手指轻扣，带动袍摆晃开一下又垂落），保持姿态与遮挡关系，不夸大动作力度。')
  lines.push('未具名群演群体：未进角色资产名单的群体（如宫人、差役、百官、围观人群）按「群体身份 + 空间位置 + 群体动作 + 浅景深/背景面孔柔化」写（如「殿门两侧垂手而立的侍卫群齐齐后退半步」），不给个体特写、不占角色参考图槽、不编专名；单段 15 秒内单独细描人物控制在 3 人以内（不与简报主演冲突）。')
  // 画风禁项：画风预设结构化判定（禁胶片质感时同步丢弃胶片三层，与 builtin 装配器同口径）
  if (ctx.styleBansFilmLook === true) {
    lines.push('不得呈现胶片颗粒、胶片质感与漏光光晕效果。')
  }
  return lines.length ? `【硬性约束】\n${lines.join('\n')}` : ''
}

// 第四节：段落规格。时长/比例/镜数/机位方向——全部来自任务参数与分镜结构化字段。
const RATIO_ORIENTATION = {
  '16:9': '横屏', '21:9': '横屏',
  '9:16': '竖屏', '3:4': '竖屏', '2:3': '竖屏',
  '1:1': '方形',
}

function specSection({ shots, duration, ratio, segment = null }) {
  const angles = [...new Set(shots.map((s) => cleanText(s.camera_angle)).filter(Boolean))]
  const orientation = RATIO_ORIENTATION[ratio] || ''
  const parts = [`一段 ${fmtSec(duration)} 秒`, orientation ? `${orientation} ${ratio}` : `画幅 ${ratio}`, `${shots.length} 个镜头`]
  if (angles.length === 1) parts.push(`机位统一为「${angles[0]}」`)
  // 混合段实拍子串：执行器已把子串时长整数秒对齐（计划时长 = 云端提交时长），拼接完整保留云端片段不再裁尾。
  // 仅在未来显式标记 clipWillBeTrimmed=true 且确实存在 cloud > planned 差额时提示裁剪点（现行执行器不触发）。
  let tail = ''
  if (segment?.clipWillBeTrimmed === true) {
    const planned = Math.round(shots.reduce((a, s) => a + (Number(s.duration) || 0), 0) * 1000) / 1000
    const cloud = Number(duration) || 0
    if (planned > 0 && cloud - planned > 1e-6) {
      const cut = Math.round((cloud - planned) * 1000) / 1000
      tail = `\n本片段计划时长 ${fmtSec(planned)} 秒：云端按 ${fmtSec(cloud)} 秒生成，尾部 ${fmtSec(cut)} 秒会被平台裁掉（画面与声音一起裁）。所有动作与台词必须在 ${fmtSec(planned)} 秒内演完，台词收尾后留出静默，不要把内容排到裁剪点之后。`
    }
  }
  return `【段落规格】\n${parts.join('、')}的连续片段：${tail}`
}

// 第五节：逐镜描述。[镜头N｜秒区间｜景别·角度·运镜] + 中文画面/动作 + 台词与台词时刻 + 时间计划。
// 秒区间 = 段内累计切点（与 checkSegmentCutPoints 的声明切点同一累计口径），不是全场绝对时间。
// 台词演绎的结构化事实（语气 tone / 画外 offscreen / 旁白心声 voiceover）与时间计划（镜内阶段
// 时间轴 + 显式保持窗口）此前只在 builtin 装配器里进投喂稿（compileShot.js「says, <tone>」、
// renderTimingPlan / renderExplicitHoldEn），简报一律不抄——写稿模型拿不到「柔声带刺」与
// 「先动作后台词、末尾保持多久」，只能按描述文字自行排轴（2026-12-26 ep51/ep52 实测：
// 17 条台词的语气全部缺席）。这里按同一数据源、同一确定性渲染补齐，不另造第二份时间安排。
function dialogueDelivery(d) {
  const offscreen = d?.offscreen === true || d?.offScreen === true || d?.offscreen === 1
  const voiceover = d?.voiceover === true || d?.voiceOver === true || d?.voiceover === 1
  const manner = voiceover ? '以画外旁白说' : offscreen ? '在画面外说' : '说'
  const tone = cleanText(d?.tone)
  return { manner, toneSuffix: tone ? `（语气：${tone}）` : '' }
}

function shotPlanNotes(shot, { clipOffsetSeconds, isLastInClip, index }) {
  const notes = []
  try {
    const schedule = renderTimingPlan(shot, { cjk: true, clipOffsetSeconds, isLastInClip })
    if (schedule) notes.push(schedule)
    const hold = renderExplicitHoldZh(shot)
    if (hold) notes.push(hold)
  } catch (e) {
    throw Object.assign(new Error(`第 ${index + 1} 镜时间计划无法渲染：${e.message}`), { status: 422, code: e.code || 'TIMING_PLAN_INVALID' })
  }
  return notes
}

function shotsSection({ shots, unitAbsStart = null }) {
  const lines = []
  let base = 0
  for (let i = 0; i < shots.length; i++) {
    const s = shots[i]
    // 亚秒切点：简报秒区间与 compileShot / 对账门同一毫秒累计口径
    const dur = Math.max(0.1, Math.round((Number(s.duration) || 0) * 1000) / 1000)
    const t0 = base
    const t1 = base + dur
    base = t1
    const shotType = cleanText(s.shot_type)
    const angle = cleanText(s.camera_angle)
    const elevation = cleanText(s.camera_elevation ?? s.cameraElevation)
    const lens = cleanText(s.lens)
    const movement = cleanText(s.camera_movement)
    const headerParts = [shotType, angle, elevation, lens, movement].filter(Boolean)
    const header = `[镜头${i + 1}｜${fmtSec(t0)}-${fmtSec(t1)} 秒${headerParts.length ? `｜${headerParts.join('·')}` : ''}]`
    const bodyParts = []
    const composition = cleanText(s.composition)
    if (composition) bodyParts.push(`构图优先：${composition}`)
    const desc = cleanText(s.description)
    if (desc) bodyParts.push(desc)
    const scriptSpan = cleanText(s.script_span ?? s.scriptSpan)
    if (scriptSpan) bodyParts.push(`剧本原文：${scriptSpan}`)
    const charNames = (() => {
      if (Array.isArray(s.characters)) return s.characters.map(String).filter(Boolean)
      try { const v = JSON.parse(String(s.characters || '[]')); return Array.isArray(v) ? v.map(String).filter(Boolean) : [] } catch { return [] }
    })()
    if (charNames.length) bodyParts.push(`角色资产：${charNames.join('、')}`)
    const action = cleanText(s.action_note)
    if (action && action !== desc) bodyParts.push(`动作：${action}`)
    // 本镜任务与镜头角色：写稿模型据此理解「为什么拍这一镜、它在段里承担什么」。
    // 空值静默（旧数据零噪声），shot_role 按原值透传、不归一成枚举。
    const purpose = cleanText(s.purpose)
    if (purpose) bodyParts.push(`叙事目的：${purpose}`)
    const shotRole = cleanText(s.shot_role ?? s.shotRole)
    if (shotRole) bodyParts.push(`镜头角色：${shotRole}`)
    // 表演层（2026-11-24 补）：goal 四段表演行（acting-rules §五）+ emotion_tone 情绪基调
    // + color_lighting 光色。builtin 管线经 goal_en 进投喂（compileShot.js「goal_en 是表演层
    // 进投喂的唯一通道」），ctxir 此前漏抄致表演层断链（ep48 实测成片表演退化为摆拍）。
    // 全部空缺时一行不加：旧数据零噪声，无字段也不反推。
    const goal = cleanText(s.goal)
    if (goal) bodyParts.push(`表演：${goal}`)
    const emotion = cleanText(s.emotion_tone)
    if (emotion) bodyParts.push(`情绪：${emotion}`)
    const lighting = cleanText(s.color_lighting)
    if (lighting) bodyParts.push(`光色：${lighting}`)
    // 台词与台词时刻：说话人 + 原文（保留原语言）+ 语气/画外，时刻只认结构化字段（无则不写时刻）
    const dlgLines = (parseDialogue(s.dialogue) || [])
      .filter((d) => cleanText(d?.text || d?.line || d?.content))
    for (const d of dlgLines) {
      const who = cleanText(d?.character || d?.speaker || d?.name)
      const text = cleanText(d?.text || d?.line || d?.content)
      const timing = dialogueTimingOf(d, t0, unitAbsStart)
      const { manner, toneSuffix } = dialogueDelivery(d)
      bodyParts.push(`${who ? `${who}${timing}` : `画外音${timing}`}${manner}：「${text}」${toneSuffix}`)
    }
    lines.push(`${header} ${bodyParts.join('；') || '（本镜无画面描述）'}`)
    // 时间计划：片内 MM:SS.mmm 时钟，与出片切点同一累计口径（无计划 / 无阶段结构的镜不产出）
    for (const note of shotPlanNotes(s, { clipOffsetSeconds: t0, isLastInClip: i === shots.length - 1, index: i })) {
      lines.push(`  时间计划：${note}`)
    }
  }
  return `【逐镜描述】\n${lines.join('\n')}`
}

// 段级调度卡是导演对空间坐标系、人物初始位、节拍闭环和镜头策略的完整决策。
// Context-IR 的中文简报必须原样带上它，不能只喂逐镜描述让模型自己猜调度。
function blockingSection({ segment }) {
  const plan = cleanText(segment?.blocking_plan ?? segment?.blockingPlan)
  return plan ? `【导演调度卡】\n${plan}` : ''
}

// 本单元声明的表演性人声（shots.human_voice）：台词之外的喘息/惊呼/低鸣/哽咽等。
// builtin 经编译期翻译并入声景；ctxir/sixseg 共用本简报，必须显式列出，否则模型拿不到。
function unitShotsHumanVoices(shots = []) {
  return (Array.isArray(shots) ? shots : []).map((s, i) => ({
    index: i + 1,
    shotNumber: s?.shotNumber || s?.shot_number || i + 1,
    text: cleanText(s?.human_voice ?? s?.humanVoice),
  })).filter((item) => item.text)
}

// 第六节：段级声音。段路径读 segments 中文列；镜路径读镜级 sound_effects / human_voice / 声景列。
function soundSection({ segment, shots }) {
  const lines = []
  const soundscape = cleanText(segment?.overall_soundscape) || cleanText(shots[0]?.overall_soundscape)
  if (soundscape) lines.push(`声景：${soundscape}`)
  const musicRaw = cleanText(segment?.non_diegetic_music) || cleanText(shots[0]?.non_diegetic_music)
  if (musicRaw && !/^n\/a$/i.test(musicRaw)) lines.push(`配乐：${musicRaw}`)
  const sfxOf = (s) => cleanText(s?.sound_effects || s?.soundEffects)
  // 多镜段要把每镜的音效都写进简报。此前只读首镜——那时镜级音效恒为空，读不出差别；
  // 创作层开始逐镜写音效后，只读首镜会丢掉第 2 镜以后的声音。
  const sfx = shots.length <= 1
    ? sfxOf(shots[0])
    : shots.map((s, i) => (sfxOf(s) ? `${s?.shotNumber || s?.shot_number || i + 1}：${sfxOf(s)}` : '')).filter(Boolean).join('；')
  if (sfx) lines.push(`音效：${sfx}`)
  for (const item of unitShotsHumanVoices(shots)) {
    lines.push(`表演性人声（镜 ${item.shotNumber}，需明确保留、不要省略）：${item.text}`)
  }
  return lines.length ? `【段级声音】\n${lines.join('\n')}` : ''
}

// 第七节：风格。ctx.stylePrompt 体系（中文源），与 builtin 装配器同一事实源。
function styleSection({ ctx }) {
  const style = cleanText(ctx.stylePrompt)
  return style ? `【风格】\n${style}` : ''
}

// 段级看片驳回意见：用户上一轮成片被打回时写下的修复要求，放在简报末尾供写稿模型逐条修正。
function repairSection({ repairFeedback = '' } = {}) {
  const feedback = cleanText(repairFeedback)
  return feedback ? `【修复要求】\n${feedback}` : ''
}

/**
 * 构建 Context-IR 中文简报（§4.2）。
 *
 * @param {object} input
 * @param {object|null} input.segment    段行（段路径；单镜路径为 null）
 * @param {object|null} input.shot       首镜行（单镜路径；段路径传段首镜）
 * @param {Array} input.shots            本编译单元的镜行（单镜路径 = [shot]）
 * @param {Array} input.refs             参考图收集结果（collector.refs，与工作流图槽同集合同序）
 * @param {Array} input.audioRefs        音色槽收集结果（与工作流音色槽同集合同序）
 * @param {object} input.ctx             loadStyleAndAssetRows 产物（画风 + 资产行）
 * @param {number} input.duration        归一化时长（整数秒）
 * @param {string} input.ratio           平台画幅串或 IR ratio（内部统一归一为 '16:9' 形态）
 * @param {string} [input.repairFeedback] 段级看片驳回意见（可选；非空时以【修复要求】节进简报）
 * @returns {{ brief: string, imageUrls: string[], audioUrls: string[], duration: number, ratio: string }}
 */
export function buildIrBrief({ segment = null, shot = null, shots = [], refs = [], audioRefs = [], ctx = {}, duration = 0, ratio = '', repairFeedback = '' } = {}) {
  const unitShots = Array.isArray(shots) && shots.length ? shots : (shot ? [shot] : [])
  if (!unitShots.length) {
    throw new Error('构建中文简报失败：编译单元没有任何镜头')
  }
  const imageUrls = (Array.isArray(refs) ? refs : [])
    .map((r) => String(r?.image || '').trim())
    .filter(Boolean)
  const audioUrls = (Array.isArray(audioRefs) ? audioRefs : [])
    .map((a) => String(a?.audio || '').trim())
    .filter(Boolean)
  const irRatio = irRatioOf(ratio)
  const dur = Math.max(1, Math.round(Number(duration) || 0))
  const hasDialogue = unitShots.some((s) => (parseDialogue(s.dialogue) || [])
    .some((d) => cleanText(d?.text || d?.line || d?.content)))

  const sections = [
    sceneAndLightSection({ refs, ctx }),
    referenceSection({ refs, audioRefs, ctx }),
    blockingSection({ segment }),
    constraintSection({ shots: unitShots, ctx, hasDialogue, segment }),
    specSection({ shots: unitShots, duration: dur, ratio: irRatio, segment }),
    shotsSection({ shots: unitShots, unitAbsStart: unitShots[0]?.start_time ?? null }),
    soundSection({ segment, shots: unitShots }),
    styleSection({ ctx }),
    repairSection({ repairFeedback }),
  ].filter(Boolean)

  const brief = sections.join('\n\n')
  const issues = directorBriefIssues(brief, { segment, shots: unitShots })
  if (issues.length) {
    throw Object.assign(new Error(issues.map((issue) => issue.message).join('；')), {
      status: 422,
      code: issues[0].code,
      ruleId: issues[0].ruleId,
      directorIssues: issues,
    })
  }
  return { brief, imageUrls, audioUrls, duration: dur, ratio: irRatio }
}

// Context-IR 输出格式与 builtin 不同，不能拿 builtin 的 [Shot N] 段落判据硬套；
// 但输入简报必须在调用模型前已经带上所有结构化导演约束，否则模型再强也拿不到。
export function directorBriefIssues(brief, { segment = null, shots = [] } = {}) {
  const text = String(brief || '')
  const issues = []
  const plan = cleanText(segment?.blocking_plan ?? segment?.blockingPlan)
  if (plan && !text.includes(plan)) {
    issues.push({
      code: 'DIRECTOR_BRIEF_CONTEXT_MISSING', ruleId: ruleIdForCode('DIRECTOR_BRIEF_CONTEXT_MISSING'),
      level: 'error', message: 'Context-IR 简报缺少段级导演调度卡',
    })
  }
  for (const [index, shot] of (Array.isArray(shots) ? shots : []).entries()) {
    const goal = cleanText(shot?.goal)
    if (goal && !text.includes(goal)) {
      issues.push({
        code: 'DIRECTOR_BRIEF_CONTEXT_MISSING', ruleId: ruleIdForCode('DIRECTOR_BRIEF_CONTEXT_MISSING'),
        level: 'error', message: `Context-IR 简报第 ${index + 1} 镜缺少表演行`, shot: index + 1,
      })
    }
    const composition = cleanText(shot?.composition)
    if (composition && !text.includes(composition)) {
      issues.push({
        code: 'DIRECTOR_BRIEF_CONTEXT_MISSING', ruleId: ruleIdForCode('DIRECTOR_BRIEF_CONTEXT_MISSING'),
        level: 'error', message: `Context-IR 简报第 ${index + 1} 镜缺少构图优先项`, shot: index + 1,
      })
    }
    const purpose = cleanText(shot?.purpose)
    if (purpose && !text.includes(`叙事目的：${purpose}`)) {
      issues.push({
        code: 'DIRECTOR_BRIEF_CONTEXT_MISSING', ruleId: ruleIdForCode('DIRECTOR_BRIEF_CONTEXT_MISSING'),
        level: 'error', message: `Context-IR 简报第 ${index + 1} 镜缺少叙事目的（purpose）`, shot: index + 1,
      })
    }
    const shotRole = cleanText(shot?.shot_role ?? shot?.shotRole)
    if (shotRole && !text.includes(`镜头角色：${shotRole}`)) {
      issues.push({
        code: 'DIRECTOR_BRIEF_CONTEXT_MISSING', ruleId: ruleIdForCode('DIRECTOR_BRIEF_CONTEXT_MISSING'),
        level: 'error', message: `Context-IR 简报第 ${index + 1} 镜缺少镜头角色（shot_role）`, shot: index + 1,
      })
    }
    const humanVoice = cleanText(shot?.human_voice ?? shot?.humanVoice)
    if (humanVoice && !text.includes(humanVoice)) {
      issues.push({
        code: 'DIRECTOR_BRIEF_CONTEXT_MISSING', ruleId: ruleIdForCode('DIRECTOR_BRIEF_CONTEXT_MISSING'),
        level: 'error', message: `Context-IR 简报第 ${index + 1} 镜缺少表演性人声（human_voice）`, shot: index + 1,
      })
    }
  }
  return issues
}
