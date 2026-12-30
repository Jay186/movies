import crypto from 'node:crypto'
import { parseDialogue } from './dialogue.js'
import { parseSemanticArray } from './shotSemantics.js'
import { timingPlanContent } from '../../shared/storyboardTiming.js'
import { PROMPT_COMPILER_VERSION } from './promptCompilerVersion.js'
import { locationRefsForShot } from '../../shared/storyboardState.js'

export const VIDEO_SEMANTICS_VERSION = 6

const jsonArray = (value) => {
  if (Array.isArray(value)) return value.map((item) => String(item || '').trim()).filter(Boolean)
  try {
    const parsed = JSON.parse(String(value || '[]'))
    return Array.isArray(parsed) ? parsed.map((item) => String(item || '').trim()).filter(Boolean) : []
  } catch {
    return []
  }
}

const text = (...values) => values.map((value) => String(value || '').trim()).find(Boolean) || ''

function sourceFingerprint(shot = {}) {
  const presence = parseSemanticArray(shot.characterPresence !== undefined ? shot.characterPresence : shot.character_presence_json)
  const stateSource = (raw) => { const parsed = parseSemanticArray(raw); return { status: parsed.status, entries: parsed.entries } }
  const source = {
    semanticVersion: VIDEO_SEMANTICS_VERSION,
    compilerVersion: PROMPT_COMPILER_VERSION,
    description: text(shot.description),
    actionNote: text(shot.action_note, shot.actionNote),
    soundscape: text(shot.overall_soundscape, shot.overallSoundscape),
    soundEffects: text(shot.sound_effects, shot.soundEffects),
    finalFrame: text(shot.final_frame, shot.finalFrame),
    worldStateIn: text(shot.world_state_in, shot.worldStateIn),
    worldStateOut: text(shot.world_state_out, shot.worldStateOut),
    // （2026-11-22 中英双轨退役）原英文生产列 7 字段已从指纹摘除：英文稿改为编译期现场翻译，
    // 不再落库，中文源变化已完整覆盖指纹语义。口径变化 = 快照一次性全量重拼（既定模式）。
    characters: jsonArray(shot.characters),
    sceneAssets: jsonArray(shot.scene_assets || shot.sceneAssets),
    propAssets: jsonArray(shot.prop_assets || shot.propAssets),
    shotType: text(shot.shot_type, shot.shotType),
    cameraMovement: text(shot.camera_movement, shot.cameraMovement),
    cameraAngle: text(shot.camera_angle, shot.cameraAngle),
    cameraElevation: text(shot.camera_elevation, shot.cameraElevation),
    lens: text(shot.lens),
    // composition 已对所有镜进出片稿（2026-12-21 治本：构图优先项并入正文，不再是运动镜头专属的
    // 独立 Framing 行），因此所有镜都计入指纹——固定机位镜改了构图同样会改动出片稿，不计入就会命中
    // 旧快照，出现「改字段 → 提示词一字未变」的假失效。
    // depth_of_field 出片编译仍不消费，维持不计入。
    composition: text(shot.composition),
    transitionIn: text(shot.transition_in, shot.transitionIn),
    transitionOut: text(shot.transition_out, shot.transitionOut),
    colorLighting: text(shot.color_lighting, shot.colorLighting),
    dialogue: parseDialogue(shot.dialogue),
    music: text(shot.non_diegetic_music, shot.nonDiegeticMusic),
    purpose: text(shot.purpose),
    // 镜头角色（主镜/辅助镜）已进 ctxir/sixseg 中文简报（buildIrBrief「镜头角色：」行）→ 改动会
    // 影响整稿出片提示词；不计入指纹时单镜 PUT 改 shot_role 会命中旧快照、提示词一字未变。
    shotRole: text(shot.shot_role, shot.shotRole),
    goal: text(shot.goal),
    emotionTone: text(shot.emotion_tone, shot.emotionTone),
    infoPoints: text(shot.info_points, shot.infoPoints),
    // 语义结构入指纹（2026-11-18）：character_presence_json 参与 compileShot 的 <Subject> 行
    // 渲染（防双实例句），不在指纹时单镜 PUT 手改该列后快照命中旧指纹、修复原样复用旧稿。
    characterPresence: { status: presence.status, entries: presence.entries },
    // 表演性人声（2026-11-18 用户拍板启用）：中文变更 → 指纹变化 → 走声景英文同步链重翻。
    humanVoice: text(shot.human_voice, shot.humanVoice),
    timingPlan: timingPlanContent(shot.timingPlan ?? shot.timing_plan_json),
    initialState: stateSource(shot.initialState ?? shot.initialStateJson ?? shot.initial_state_json),
    finalState: stateSource(shot.finalState ?? shot.finalStateJson ?? shot.final_state_json),
    locationRefs: locationRefsForShot(shot),
  }
  return crypto.createHash('sha256').update(JSON.stringify(source)).digest('hex')
}

// 台词全部在画外发出的说话人。该集合描述出声位置，不证明整镜不可见；
// 画面可见集走 resolveCharacterVisibility，显式 full/partial 优先。
// world_state 只记首末两个时刻，不能用它反推整镜画外。
export function offscreenSpeakerNames(shot) {
  // 判定取「该角色**全部**台词都标了画外」才算画外——只要有一条未标，说明他在画面里说过话。
  // 与 compileShot.js 的 offscreenSpeakerNames 逐字同口径（全库消费点共用），不得各自发明一套。
  const onScreen = new Set()
  const offScreen = new Set()
  for (const line of parseDialogue(shot?.dialogue)) {
    const n = String(line?.character ?? '').trim()
    if (!n) continue
    if (line?.offscreen === true || line?.offScreen === true || line?.offscreen === 1) offScreen.add(n)
    else onScreen.add(n)
  }
  return new Set([...offScreen].filter((n) => !onScreen.has(n)))
}

export function stateSubjects(value) {
  const names = []
  const re = /(?:^|[;；，,\n])\s*@?([^=：:;；，,\n]+?)\s*(?:=|：|:)/g
  let match
  while ((match = re.exec(String(value || '')))) {
    const name = String(match[1] || '').trim()
    if (name && !names.includes(name)) names.push(name)
  }
  return names
}

// ── 画外登记条目（offscreen registration）──────────────────────────────────
// 分镜在场状态允许登记「本镜不入画但故事上仍在场」的主体（被景别裁出画面外、骑在/依附于
// 另一角色身上、被前景遮挡），中文侧登记为「画面外·依附于 X」这类条目。
// 中文侧必须完整保留：承接链派生（storyboardMaintenance.refreshWorldStateIn）与连续性
// 校验器都靠它判断角色没被静默洗掉。
// 英文侧则相反：它是出片提示词的唯一来源，0.00s 开场硬约束句（compileShot 的
// "The opening frame at 0.00s must show exactly: ..."）会逐条点名；而 H3 cfg=1 +
// ConditioningZeroOut 下负向 guidance 数学上无效，"X is off-frame" 这类否定句权重=1，
// 被否定的对象会被当成已提及实体渲染出来——本意「别画 X」，实际把 X 点进首帧构图
// （集8 实测：中文侧补得越全，下一镜开场点名越多）。故英文侧一律只保留 in_frame 条目。
// 标记词表是登记口径用词，不是业务常量，故集中在常量数组里供两侧复用。
// 中文侧取「显式声明不在画面内」的用词，与 doubao.js / storyboardContractValidator.js
// 的离场判据同口径（未入画|不在画面|不在镜头|离场|退出画面）；
// 不收「离开」——它是动作词（「离开营地」是移动不是出画），按整条目匹配会误伤可见条目。
// 「依附于」刻意不在表内（2026-10-11 主理人裁定）：骑在/依附于另一角色身上（mounted）
// 不等于不在画面——整只熊和背上的骑手可以同时整个入画。把它当画外会丢掉可见主体
// （骑手蒸发的老伤），而漏判画外只是多留一条点名（轻微）。代价对比后取轻的一侧。
export const OFFSCREEN_STATE_MARKERS_CN = ['画面外', '未入画', '不在画面', '不在镜头', '退出画面', '离场']
export const OFFSCREEN_STATE_MARKERS_EN = [
  'off-frame', 'off frame', 'offscreen', 'off-screen', 'off screen',
  'out of frame', 'outside the frame', 'not in frame',
  // 画外标记词判定的是**主体是否在画面内**。当它修饰的是方向/位置名词
  // （direction / 方向 / 视线 / toward / gaze）时，描述的是朝向而非在场，主体仍在画面内，
  // 整条不得丢弃（ep7 2-2 实测："布布 is at center frame …, gaze locked toward the broken
  // bridge direction beyond the frame edge" —— 视线指向画框外的断桥，布布本人完全可见）。
  // 这是判据不是黑名单：下次换成 "gaze toward the ridge outside the frame" 同样适用，
  // 故 h3PromptTranslator 的规则文本里也写了同一条判据，不能只靠词表挡。
]
export const OFFSCREEN_STATE_MARKERS = [...OFFSCREEN_STATE_MARKERS_CN, ...OFFSCREEN_STATE_MARKERS_EN]
const OFFSCREEN_STATE_MARKER_RE = new RegExp(OFFSCREEN_STATE_MARKERS.join('|'), 'i')

// 条目分隔符：多个主体的状态条目以「；/;/。/./换行」分隔。画外条目与可见条目常混在同一
// 段里，必须切分后逐条判断——只丢画外那一条，可见条目必须全留，否则退化成整段无开场约束。
const STATE_ENTRY_SPLIT_RE = /[；;。.！!？?\n]+/

export function splitStateEntries(value) {
  return String(value || '')
    .split(STATE_ENTRY_SPLIT_RE)
    .map((entry) => entry.trim())
    .filter(Boolean)
}

export function isOffscreenStateEntry(entry) {
  const text = String(entry || '')
  // 兼容状态条目的独立括注；「看向画外」仍是朝向，不是主体画外声明。
  const subjectState = text.replace(/^\s*@?[^：:=]+[：:=]/, '').split('@')[0]
  return OFFSCREEN_STATE_MARKER_RE.test(text) || /[（(]\s*画外\s*[）)]/.test(subjectState)
}

// 过滤掉画外条目、保留可见条目。连接符沿用源文本自身的约定（中文侧「；」/英文侧句点），
// 不用字符集探测判断语言——英文条目里可能合法保留中文角色名，探测会误判。
export function filterOffscreenStateEntries(value) {
  const raw = String(value || '')
  if (!raw.trim()) return raw
  const entries = splitStateEntries(raw)
  const kept = entries.filter((entry) => !isOffscreenStateEntry(entry))
  if (kept.length === entries.length) return raw.trim()
  if (!kept.length) return ''
  return /[；;]/.test(raw) ? kept.join('；') : `${kept.join('. ')}.`
}

// 画外登记条目里提到的主体：画外登记是合规登记，不是「引用了本镜未声明主体」。
// 空镜/局部镜 characters 为空时若不允许它们，QC 门禁一恢复就会把这些镜全数阻断。
export function offscreenStateSubjects(...values) {
  const names = []
  for (const value of values) {
    for (const entry of splitStateEntries(value)) {
      if (!isOffscreenStateEntry(entry)) continue
      for (const name of stateSubjects(entry)) {
        if (name && !names.includes(name)) names.push(name)
      }
    }
  }
  return names
}

// 把状态文本里本镜 characters 之外的主体条目登记为「画面外」。
// 用于段首镜开场态：调度卡【人物初始位】是全段角色清单，而契约要求 worldStateIn 的
// @主体 必须已挂载本镜 characters（validatePresenceAndState）。条目必须保留（承接链派生靠它
// 判断角色没被静默洗掉），只加标记——校验与出片侧的 filterOffscreenStateEntries 会按标记剔除，
// 与手工登记「画面外」同口径。主体解析与校验侧同为 stateSubjects，判定不会两边打架。
// inFrameNames 为空（本镜未声明角色）时不标记：无从判断谁入画，保持原行为。
export function markOffscreenStateEntries(value, inFrameNames = []) {
  const raw = String(value || '')
  const inFrame = new Set((Array.isArray(inFrameNames) ? inFrameNames : []).map((n) => String(n || '').trim()).filter(Boolean))
  if (!raw.trim() || !inFrame.size) return raw
  // 只在命中条目末尾定点插入标记，不拆开重拼：splitStateEntries 的切分符含「.」，
  // 重拼会改写原文里的小数与分隔符。
  let out = raw
  for (const entry of splitStateEntries(raw)) {
    const subjects = stateSubjects(entry)
    if (!subjects.length || isOffscreenStateEntry(entry) || subjects.some((name) => inFrame.has(name))) continue
    out = out.replace(entry, () => `${entry}（画面外）`)
  }
  return out
}

// 语义契约编译（2026-11-22 收缩）：历史版本会产出 subjects/framing/narrative/timeline 等
// 完整契约，但全库唯一消费者（compileShot.js buildPromptSnapshotInput）只取
// schemaVersion 与 sourceFingerprint 做快照指纹——QC 闭环保持下线，其余字段是死产物。
// 故收缩为指纹计算本体；状态条目工具（splitStateEntries/filterOffscreenStateEntries/
// offscreenStateSubjects/stateSubjects/OFFSCREEN_STATE_MARKERS*）与 offscreenSpeakerNames
// 是全库共享判据，保持导出不动。
export function compileVideoSemantics(shot = {}) {
  return {
    schemaVersion: VIDEO_SEMANTICS_VERSION,
    sourceFingerprint: sourceFingerprint(shot),
    status: 'ready',
    errors: [],
    warnings: [],
  }
}

export { sourceFingerprint }
