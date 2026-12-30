// 契约错误的 C 端用户视角分类（单一事实源，2026-10-08）
// ---------------------------------------------------------------------------
// 消费方：episodes.js auto-fix（remaining 列表）+ storyboardScan.js（userIssueCount）。
// 两处必须同一口径——若各自维护，红条计数与一键修复结果不一致，用户会看到
// "发现 N 处问题"却永远修不掉（点击无反应的退化形态）。
//
// 分类原则（C 端可自助性）：进用户列表的每个错误必须满足
//   ① 提示说人话 ② 用户不需要懂平台内部规则 ③ 用户知道下一步点什么。
// 不满足的进 INTERNAL_ONLY：留在 contract_issues_json 供内部质量回流（4.4 出片校准），
// 不进用户列表、不进红条计数。

// ── 人话提示表 ──────────────────────────────────────────────────────────
import { config } from '../config.js'
import { timingPlanValue } from './shotTimingPlan.js'

export const FIX_HINTS = {
  DURATION_INVALID: '单切段（一段一镜）时长需要在 4-15 秒之间',
  SEGMENT_DURATION_INVALID: '分镜总时长不合适，请合并兼容邻镜或重新分组，不能为了凑总时长拖长短镜',
  // 切点下限读 config（单一事实源），文案随配置自动跟随，不再手工同步
  SEGMENT_CUT_DURATION_OUT_OF_BAND: `段内切点建议不短于 ${config.storyboard?.cutDurationMin ?? 2} 秒（允许亚秒短切）`,
  TIMELINE_INVALID: '镜头时间安排有矛盾',
  TIMELINE_NOT_ZERO: '首个镜头应从 0 秒开始',
  TIMELINE_GAP_OR_OVERLAP: '镜头之间出现时间断档或重叠',
  WORLD_STATE_IN_MISSING: '上一镜的结束状态没写，本镜无法接续',
  STATUS_LINE_FROZEN: '进镜态与出镜态写成一样，这一镜等于没动作',
  CHARACTER_DOUBLE_INSTANCE: '前景与中景各写了一次同一个人，出片会变成两个',
  FRAME_SIDE_FLIP: '同一角色在相邻镜左右换边了（越轴），需要统一站位',
  FINAL_FRAME_NOT_ENGLISH: '画面收尾描述还没更新好，点这里一键处理',
  FINAL_FRAME_UNOWNED_ANCHOR: '画面收尾有一句姿态/朝向没有写明属于谁，可能让错误的角色背对镜头——把姿态分别写进各角色的描述里，删掉孤立的锚点句',
  REQUIRED_FIELD_MISSING: '有必填内容缺失，需要补写',
  CHARACTER_ASSET_MISSING: '引用的角色不存在，需要重新选择',
  SCENE_ASSET_MISSING: '引用的场景不存在，需要重新选择',
  PROP_ASSET_MISSING: '引用的道具不存在，需要重新选择',
  ASSET_REFERENCE_IMAGE_MISSING: '引用的素材还没有参考图',
  SCENE_ASSET_CROSS_SCENE: '场景引用了别场的内容',
  CHARACTER_IMD_COVERAGE_MISSING: '角色没有在画面描述中出现',
  CONTINUITY_CHARACTER_DROPPED: '角色连续性有问题，需要确认是否离场',
  CHARACTER_FIELD_INCONSISTENT: '有角色没列进这个镜头，画面里可能会缺失',
  NON_DIEGETIC_MUSIC_FORBIDDEN: '配乐字段需要留空',
  DIALOGUE_OUTSIDE_SHOT: '台词时间超出了镜头范围',
  ACTION_BEAT_OUT_OF_RANGE: '动作拍点超出镜头范围，请核对镜内时间或重规划；只有旧时间基准能明确换算时才自动修复',
  DIALOGUE_TOO_LONG_FOR_SHOT: '台词在当前时间安排中说不完，请调整开口时间、镜长或拆镜，保留原台词',
  DIALOGUE_END_OUTSIDE_SHOT: '台词收口越过镜尾，请调整时间安排',
  DIALOGUE_PAUSE_INVALID: '台词停顿需要填写非负秒数',
  SHOT_TIMING_CONFLICT: '镜长与内容所需时间冲突，请核对语速、开口时间与动作，或重新规划',
  DIALOGUE_TAIL_NO_REACTION: '最后一句台词贴着镜尾切点说完，反应该没有时间落地——把台词提前收口、加一拍反应或留足尾拍，或把反应归到下一镜',
  GROUP_REACTION_TOO_SHORT: '多人反应镜太短，群像反应演不完——延长镜长，或把这拍拆到下一镜',
  DURATION_BUDGET_CONFLICT: '实际时长与本场或全集预算冲突，请调整时间安排或重规划',
  DURATION_BUDGET_AMBIGUOUS: '剧本中有多个不同的时长标注，请明确本次采用的标注',
  ZH_FIELD_LANGUAGE_DRIFT: '这一镜的画面描述或动作注记整栏变成了英文——这两栏请用中文写，改回中文保存即可（出片时会自动按中文编译）',
  DIALOGUE_FACE_UNREADABLE: '说话人背对镜头，脸和嘴看不到，口型与表情演不出来',
  BLOCKING_WSI_FACING_CONFLICT: '段级站位与镜头进镜态的角色朝向相反，需要统一两处描述',
  BLOCKING_CAMERA_ANCHOR_MISSING: '段级导演卡的【场景坐标系】没写机位在哪一侧，朝向类机检全部无法生效；在导演卡方位基里补一句（如「南=来路，也是本段机位所在」）即可恢复',
  BLOCKING_FRAME_SIDE_MIRROR: '首镜的人物左右与导演卡绝对方位写反了（镜像），成片里人物会站错边——按导演卡方位基的机位锚换算后改正首镜描述/进镜态的左右',
  CHARACTER_APPEARANCE_CONFLICT: '镜头里的角色外观与设定资产冲突，先按资产设定改镜头描述；若确为换装/滤镜/变身，请在镜头里写明触发原因',
  BLOCKING_GAZE_DIRECTION_CONFLICT: '角色写法在空间上无法对视，改成面对面朝向，或明确写转头/回身后对视',
  SCENE_LAYOUT_ELEMENT_UNREGISTERED: '镜头使用了场景布局里没登记的空间元素，先把它补进场景/空间布局，或改成已登记元素的名称',
  CONTINUITY_PROP_DROPPED: '上一个镜头仍在持有的道具在软承接镜头里消失了，补写离手/放下/交接，或改镜头为硬切',
  PROP_CHAIN_JUMP: '道具在两个镜头间换了主人，但中间没有画面交代它如何离开原持有者（如帽子从头顶到狮子嘴里却没有被咬走的镜头）——补写转移动作，或修正道具状态登记',
  LIGHTING_CONTINUITY_UNJUSTIFIED: '同空间承接中光源方向或色温变了，补写开灯/入夜/天气等剧情依据，或统一光源',
  FINAL_FRAME_LIGHTING_ANCHOR_MISSING: '结尾帧缺光源方向或色温锚点，补一句稳定的光位描述，避免跨镜光线漂移',
  CONTINUITY_LAYOUT_CONTEXT_MISSING: '场景布局账本为空，当前无法判断画面地物是否登记；请先生成/补齐场景空间分析后再复核',
  SPACE_EVIDENCE_WEAK: '场景登记为半封闭空间，但空间证据里没有写夹持/遮挡/通行受限的事实——到资产页给该场景补一句证据描述（如「两侧高草收拢，只容侧身通过」）即可',
  BLOCKING_FRAME_SIDE: '这一段的站位卡写了「画面左/右」——镜头一换边，人就会左右镜像。打开该段的「调度」，把左右改成真实方位（如「靠窗一侧」「靠门一侧」「房间北端」），两人朝向写成互相面对即可',
  // 情绪锚点系列（2026-11-07）：锚点本身就是「本镜该用什么机位」的选型依据，
  // 脱离机位的锚点等于没有——两条都可自助（改机位/换锚点/重生成），不进内部清单。
  EMOTION_ANCHOR_INVALID: '主镜没挂情绪锚点（E01~E15 里的一个），重生成会自动补上；辅助镜可留空',
  ANCHOR_MAIN_SHOT_MISSING: '这一段全标成了辅助镜，缺少承担情绪峰值的主镜——把最重要的一镜改为「主镜」并挂贴合情绪的锚点',
  EMOTION_ANCHOR_COMPOSITION_MISMATCH: '这个镜头挂的情绪锚点和实际机位对不上（比如挂了「对峙/仪式」类锚点，机位却是侧45度平视）——要么按锚点把机位改成它要求的组合，要么换一个贴合当前机位的锚点，点「重生成」即可',
  ENTRY_STATE_CONTRADICTION: '画面写了他从画外跑进来，进镜态却写他已经在场站着，出片时这段入场会消失——要么给进镜态补「画面外」，要么把动作改成画内移动',
  OFFSCREEN_NONSPEAKER_LISTED: '这个角色整镜都在画外、也没有台词，却被列进了出场名单，出片可能把他画出来——从出场名单移除，状态栏保留「画面外」即可',
  GOAL_REACTION_OFFSCREEN: '反应写在了画外角色身上，观众看不到他的神情或姿态——把反应改到画面里的角色，并补进动作时间轴',
  GOAL_REACTION_NOT_ACTED: '表演备注写了对方反应，但动作时间轴里没有安排他做——给这个角色补一个可见的反应拍点',
  CAUSAL_REACTION_BEFORE_CAUSE: '这一镜的动作诱因与前文对不上——诱因没有逐字对应本镜或前镜的剧本原文，或者诱因其实发生在后面的镜头；重新生成这一镜，或核对镜头顺序',
  SPATIAL_APPROACH_DIRECTION_CONFLICT: '角色要靠近另一个角色，但动作写反了方向；重生成或先把人物左右站位改对',
  CAMERA_OVER_SHOULDER_NO_FOREGROUND: '这里用了过肩镜头，但没有说明是谁的肩背作前景、焦点落在谁身上；补写前景主体或改成侧 45 度',
  // 剧本合同机检（批次2c）：以剧本为基准的第二层机检——拍点承接/事实承载/关系/在场形态
  SCRIPT_BEAT_UNMAPPED: '剧本的这一拍没有任何镜头承接（漏演）——在分镜页补镜并把这段原文填进对应镜头的剧本片段',
  SCRIPT_BEAT_MAPPING_STALE: '剧本保存后拍点换了身份，这个镜头还绑着旧拍点——编辑保存该镜或重新生成即可重建绑定',
  SCRIPT_FACT_UNBOUND: '这个镜头承接的剧本事实（如背对/拍床单）没有写进画面或动作——补写描述/动作或重新生成该镜',
  SCRIPT_FACT_EVIDENCE_INVALID: '这个镜头声明的剧本事实承载与当前内容对不上（内容被改写后绑定失效）——修正内容或重新生成该镜',
  SCRIPT_RELATION_DROPPED: '剧本要求的人物关系（如背对）在这个镜头里丢了——出片人物关系会乱，重生成或补写关系',
  SCRIPT_PRESENCE_INVENTED: '这个镜头把同一个角色声明成了两个实例（过肩局部+主体）——出片会出两个，改为局部入画并声明同一实例',
  SCRIPT_SCENE_FINAL_STATE_UNCLOSED: '剧本的终局拍（如定格/拥抱收尾）没有落在这一场的最后一镜——终局落场中等于后面在剧本外加戏，或终局被切去了别的段（那一段不出片本场就是断头的）；调整镜序或重新规划本场',
  POSE_REFERENCE_REQUIRED: '剧本要求躺/坐/拥抱等姿态，但角色参考图只有自然站姿——没有图像依据时出片模型会自己发明姿态（头身分离高发）；建议到资产页补一张姿态参考板，或确认按纯文字出片',
}

// ── 启发式 / 内部规则 ──────────────────────────────────────────────────
// R 系启发式（R1 主体在场/R2 机位/R3 表演/R4 动作容量）可能是导演意图，
// 不作为"问题"给用户看。
export const isHeuristicErr = (code) => /^R\d/.test(String(code || ''))

// C 端无法自助：修复需要懂平台内部规则（O1/O2 判定、画风锚注入、锚点词表）。
// 错误仍写 contract_issues_json 供内部质量回流与出片校准。
export const INTERNAL_ONLY = new Set([
  'FINAL_FRAME_STATE_MISMATCH', // 锚点词表：由 storyboardMaintenance 锚点自愈兜底
  'SPACE_EVIDENCE_CONTRADICTION', // O1/O2 判定规则属生成器内部口径
  // SPACE_EVIDENCE_WEAK（2026-11-02 整改）：移出内部清单——修复动作是到资产页给场景补
  // 证据句，C 端可自助（FIX_HINTS 有人话提示），不再做死计数。
  'SPACE_INDOOR_OUTDOOR_CONTRADICTION',
  // 段级导演稿缺失（2026-10-20）：判据级别升为 error 是为了**生成期打回重写**，
  // 但 C 端无入口自助补写——段级 blocking_plan 只在分镜生成时落库（episodes.js:1272），
  // 前端镜头上的「生成」按钮生成的是**镜级站位图**，两码事。用户唯一能做的是重生成分镜。
  // 若进红条，只会造出"发现 N 处问题却永远修不掉"的死计数（本文件开头明令避免）。
  // 注意：INTERNAL_ONLY 只过滤 C 端列表，**不影响 repairOnContract**（那条只看
  // REPAIR_IMMUNE_CODES），生成期强制补写照常生效。
  'SEGMENT_BLOCKING_MISSING',
])

// 用户可行动 = 非启发式 且 非内部规则
export function isUserActionable(issue) {
  return !isHeuristicErr(issue?.code) && !INTERNAL_ONLY.has(issue?.code)
}

// ── 可一键自动修复标记（B2，2026-11-03）────────────────────────────────
// auto-fix 端点有对应确定性修复器的规则码；不在集合内的为 manual_only（需人工编辑）。
// remaining 列表随条目下发 fixable 标记，前端据此渲染「一键修复」/「去编辑」动作分流，
// 避免"发现 N 处问题却永远修不掉"的点击无反应退化（本文件开头明令）。
export const AUTO_FIXABLE = new Set([
  'ACTION_BEAT_OUT_OF_RANGE',       // autoFixActionBeatTimes 拍点重定基
  'DIALOGUE_OUTSIDE_SHOT',          // 仅兼容可明确换算的旧镜内相对秒
  'DIALOGUE_OVERLAP',               // autoFixDialogueOverlap 错峰（B2 新增）
  'FINAL_FRAME_STATE_MISMATCH',     // healFinalFrameAnchors 末帧锚点自愈
  'WORLD_STATE_IN_MISSING',         // refreshWorldStateIn 接力刷新
  'SPACE_EVIDENCE_WEAK',            // autoFixSpaceFields 场景强证据继承（B2 增强）
  'TIMELINE_INVALID',               // repackTimeline 时间轴重排
  'TIMELINE_NOT_ZERO',
  'TIMELINE_GAP_OR_OVERLAP',
])
export const isAutoFixable = (code) => AUTO_FIXABLE.has(String(code || ''))

// ── 动态提示（带具体对象名，数据来自校验器 pushIssue 的 extra）──────────
const REQUIRED_FIELD_LABELS = {
  finalFrame: '画面收尾描述',
  worldStateOut: '镜头结束状态',
}

export function hintForError(issue = {}) {
  if (issue.code === 'ASSET_REFERENCE_IMAGE_MISSING') {
    return `「${issue.assetName || '引用的素材'}」还没有参考图，请到设定页生成或上传`
  }
  if (issue.code === 'REQUIRED_FIELD_MISSING') {
    const label = REQUIRED_FIELD_LABELS[issue.field]
    return label ? `「${label}」还没有填写，点开镜头补写` : (FIX_HINTS[issue.code] || '有必填内容缺失，需要补写')
  }
  return issue.code === 'DURATION_BUDGET_CONFLICT' || issue.code === 'DURATION_BUDGET_AMBIGUOUS' || issue.code === 'SHOT_TIMING_CONFLICT'
    ? (issue.message || FIX_HINTS[issue.code]) : (FIX_HINTS[issue.code] || '这一项需要人工确认')
}

// ── 小白「开拍前小调整」视图模型（2026-12-28，单一事实源）────────────────────────
// 消费方：storyboardScan.js（userErrors/userWarnings 每条附 guide）+ 前端小助手卡。
// 原则：
//   1) 不改原 code/message（isPositionIssueItem 等判据仍读原 message）；guide 里只给展示用人话。
//   2) 不承诺做不到的修复：锁定镜、时间计划锁台词/动作、结构化状态锁末帧、自动承接覆盖开场
//      等场景一律换到真实生效的入口，绝不给一个「保存后会被盖回」的输入框。
//   3) 选项 kind 白名单（前端只按 kind 渲染控件，不维护第二份 code 判据）：
//      quickAuto | extendDuration | inlineField | regen | navigate
import { parseDialogue } from './dialogue.js'
import { canInheritWorldState } from './postHooks.js'

// 展示层英文字段名 → 中文短语（仅用于 guide 文案展示，绝不改原 message 以免动判据）
const DISPLAY_TERM_REPLACEMENTS = [
  [/worldStateIn\s*\/\s*Out|world_state_in\s*\/\s*world_state_out/gi, '开头和结尾的画面描述'],
  [/world_state_in|worldStateIn/g, '开头画面'], [/world_state_out|worldStateOut/g, '结尾画面'],
  [/final_frame|finalFrame/g, '结尾画面'], [/script_span|scriptSpan/g, '剧本片段'],
  [/action_note|actionNote/g, '动作过程'], [/description/g, '画面描述'],
  [/transition_in|transitionIn/g, '衔接方式'], [/startTime/g, '开始秒数'], [/endTime/g, '结束秒数'],
  [/offscreen\s*=\s*true/gi, '画外发声'], [/offscreen\s*=\s*false/gi, '画内发声'], [/(?<![A-Za-z])offscreen(?![A-Za-z])/gi, '画外'],
  [/spaceType/g, '空间类型'], [/spaceEvidence/g, '空间说明'], [/characters/g, '出场名单'],
  [/(?<![A-Za-z])goal(?![A-Za-z])/g, '表演目标'],
]
function humanizeTerms(s) {
  let out = String(s || '')
  for (const [re, zh] of DISPLAY_TERM_REPLACEMENTS) out = out.replace(re, zh)
  return out.replace(/[ \t]{2,}/g, ' ')
}

// 仅供展示：剥掉「（seg337 实测：…）」类研发排障注记与 seg 编号；原 message 不改动。
export function cleanIssueMessageForUser(message = '') {
  let s = String(message || '')
  s = s.replace(/[（(][^（）()]*(?:seg\s*\d+|实测|实证)[^（）()]*[)）]/gi, '')
  s = s.replace(/\bseg\s*\d+\b/gi, '')
  s = humanizeTerms(s)
  s = s.replace(/\n{3,}/g, '\n\n')
  return s.trim()
}
function hasTechEnglish(s) {
  return /[A-Za-z]+_[A-Za-z]+|(?<![A-Za-z])(offscreen|startTime|endTime|description|characters|worldState\w*|finalFrame)(?![A-Za-z])/i.test(String(s || ''))
}

const SHORT_TAGS = {
  TIMELINE_INVALID: '时间起止跟时长对不上', TIMELINE_NOT_ZERO: '首镜没从 0 秒开始',
  TIMELINE_GAP_OR_OVERLAP: '镜头时间没接顺', WORLD_STATE_IN_MISSING: '缺开头画面（首帧构图）',
  DIALOGUE_TAIL_NO_REACTION: '台词说完没留表情时间', DIALOGUE_TOO_LONG_FOR_SHOT: '台词在当前秒数里说不完',
  DIALOGUE_END_OUTSIDE_SHOT: '台词超过了镜头结尾', DIALOGUE_OUTSIDE_SHOT: '台词开口时间超出这镜范围',
  DIALOGUE_PAUSE_INVALID: '台词停顿秒数填得不合法', DIALOGUE_OVERLAP: '两句台词时间叠在一起了',
  DIALOGUE_OFFSCREEN_CONFLICT: '画外标注和画面打架', CAMERA_ANGLE_MISSING: '还没选机位', SCRIPT_DIALOGUE_DROPPED: '剧本台词漏了一句',
  SPACE_PAIR_REQUIRED: '空间类型没填全', SPACE_TYPE_INVALID: '空间类型填得不合规', SEGMENT_DURATION_MISMATCH: '分镜总长对不上',
  ACTION_BEAT_OUT_OF_RANGE: '动作时间点超出这镜时长', SHOT_TIMING_CONFLICT: '镜长和动作台词时长有冲突',
  TIMING_PLAN_CONFLICT: '时间计划和时长不一致',
  REQUIRED_FIELD_MISSING: '有必填画面没写', CHARACTER_APPEARANCE_CONFLICT: '外观服装和设定不一致',
  CHARACTER_ASSET_MISSING: '引用的角色不存在', SCENE_ASSET_MISSING: '引用的场景不存在', PROP_ASSET_MISSING: '引用的道具不存在',
  ASSET_REFERENCE_IMAGE_MISSING: '有资产还没参考图', SCENE_ASSET_CROSS_SCENE: '场景挂到了别场',
  ZH_FIELD_LANGUAGE_DRIFT: '画面/动作栏写成了英文',
  OFFSCREEN_NONSPEAKER_LISTED: '画外角色被列进了出场名单', CHARACTER_FIELD_INCONSISTENT: '出场角色名单和画面对不上',
  CHARACTER_IMD_COVERAGE_MISSING: '角色没写进画面描述',
  NON_DIEGETIC_MUSIC_FORBIDDEN: '配乐栏需要留空', SCRIPT_SPAN_NOT_IN_SCRIPT: '剧本片段和原文对不上',
  DIALOGUE_JSON_INVALID: '台词数据格式坏了',
  ENTRY_STATE_CONTRADICTION: '画外入场写法和开头对不上', GOAL_REACTION_OFFSCREEN: '反应写在了画外角色身上',
  GOAL_REACTION_NOT_ACTED: '反应只写在了备注里', CAUSAL_REACTION_BEFORE_CAUSE: '动作诱因和前文对不上',
  SPATIAL_APPROACH_DIRECTION_CONFLICT: '靠近动作方向写反了', CAMERA_OVER_SHOULDER_NO_FOREGROUND: '过肩镜没写是谁的肩',
  FRAME_SIDE_FLIP: '相邻镜人物左右换边了', BLOCKING_WSI_FACING_CONFLICT: '站位卡与开头朝向相反',
  BLOCKING_CAMERA_ANCHOR_MISSING: '站位卡没写机位在哪侧', BLOCKING_FRAME_SIDE_MIRROR: '首镜左右和站位卡写反了',
  BLOCKING_FRAME_SIDE: '站位卡写了「画面左/右」', BLOCKING_GAZE_DIRECTION_CONFLICT: '两人的对视朝向接不上',
  CONTINUITY_CHARACTER_DROPPED: '前后角色是否离场需确认', CONTINUITY_PROP_DROPPED: '手里的道具悄悄不见了',
  PROP_CHAIN_JUMP: '道具换主人没交代过程', LIGHTING_CONTINUITY_UNJUSTIFIED: '前后光线变化没交代原因',
  FINAL_FRAME_LIGHTING_ANCHOR_MISSING: '结尾画面缺光位描述',
  EMOTION_ANCHOR_INVALID: '主镜缺情绪锚点', ANCHOR_MAIN_SHOT_MISSING: '这一段缺主镜',
  EMOTION_ANCHOR_COMPOSITION_MISMATCH: '情绪锚点和机位对不上',
  SCRIPT_BEAT_UNMAPPED: '有一段剧本没有镜头拍', SCRIPT_BEAT_MAPPING_STALE: '剧本拍点绑定过期',
  SCRIPT_FACT_UNBOUND: '剧本里的关键事实没写进镜头', SCRIPT_FACT_EVIDENCE_INVALID: '镜头内容和绑定的事实对不上',
  SCRIPT_RELATION_DROPPED: '剧本要求的人物关系丢了', SCRIPT_PRESENCE_INVENTED: '同一角色被声明成了两个',
  SCRIPT_SCENE_FINAL_STATE_UNCLOSED: '剧本结尾拍没落在最后一场末尾', POSE_REFERENCE_REQUIRED: '角色缺对应姿态参考图',
  DURATION_INVALID: '镜头时长超出范围', SEGMENT_DURATION_INVALID: '本分镜总时长不合适',
  SEGMENT_CUT_DURATION_OUT_OF_BAND: '有镜头切点偏短', STATUS_LINE_FROZEN: '进镜和出镜状态写成一样了',
  CHARACTER_DOUBLE_INSTANCE: '同一角色在画面里写了两次',
}

const TITLES = {
  TIMELINE_GAP_OR_OVERLAP: '镜头之间的时间没有接顺', TIMELINE_INVALID: '这镜的起止时间和时长对不上',
  TIMELINE_NOT_ZERO: '第一镜没有从 0 秒开始', WORLD_STATE_IN_MISSING: '这镜的开头画面还没写',
  DIALOGUE_TAIL_NO_REACTION: '这句台词刚说完，镜头就切走了', DIALOGUE_TOO_LONG_FOR_SHOT: '这句台词在当前秒数里说不完',
  DIALOGUE_END_OUTSIDE_SHOT: '这句台词说到镜头结束之后了', DIALOGUE_OUTSIDE_SHOT: '这句台词的开口时间不在本镜里',
  DIALOGUE_PAUSE_INVALID: '台词的停顿秒数要填 0 或正数', DIALOGUE_OVERLAP: '两句台词的时间叠在一起了',
  DIALOGUE_OFFSCREEN_CONFLICT: '这人标了「画外说话」，但又写在画面里', CAMERA_ANGLE_MISSING: '这一镜还没选机位（从哪边拍）',
  SCRIPT_DIALOGUE_DROPPED: '剧本里的一句台词在这一镜漏掉了', SPACE_PAIR_REQUIRED: '空间类型和空间说明要一起填',
  CHARACTER_APPEARANCE_CONFLICT: '画面里角色的样子和设定对不上',
  REQUIRED_FIELD_MISSING: '有一项必填的画面内容还没写', ASSET_REFERENCE_IMAGE_MISSING: '引用的素材还没有参考图',
  OFFSCREEN_NONSPEAKER_LISTED: '全程没入画也没说话的人被列进了出场名单',
}

function hasStruct(row, col) { return String(row?.[col] || '').trim().length > 0 }
// 与 refreshWorldStateIn 完全同口径（storyboardMaintenance.js:112-118）：满足下面条件时，
// 保存后 refreshWorldStateIn 会把本镜 world_state_in 覆盖成上一镜 world_state_out（哪怕为空字符串）。
function willAutoOverwriteIn(row, prevRow) {
  if (!row || !prevRow || hasStruct(row, 'initial_state_json')) return false
  const t = `${row.description || ''}\n${row.final_frame || ''}`
  if (/无人物(?!面部|出镜|出现|活动|影像)[。；;，,：:\n]/.test(t) || /^\s*无人物\s*$/.test(String(row.description || ''))) return false
  return canInheritWorldState(row, prevRow)
}

function shortTagFor(code, issue) {
  if (SHORT_TAGS[code]) return SHORT_TAGS[code]
  const hint = FIX_HINTS[code]
  if (hint) return hint.split(/[，。；———（(]/)[0].slice(0, 14)
  const clean = cleanIssueMessageForUser(issue.message).replace(/^镜\s*[\d\-]+\s*[：:]?\s*/, '')
  return (clean.split(/[，。；]/)[0] || '这一处需要调整').slice(0, 14)
}

const PLAIN_EXPLAINS = {
  WORLD_STATE_IN_MISSING: '出片模型需要靠这一句话知道「第一帧画面里谁站在哪、朝哪边、手里拿着什么」。现在这一栏空着，模型只能自由发挥，开场画面容易画错。',
  TIMELINE_GAP_OR_OVERLAP: '这一镜的开始时间和上一镜的结束时间没对上（中间空了一小截，或者叠在了一起）。不改的话，出片提交时会被系统拦住（不会扣钱）。',
  TIMELINE_INVALID: '这一镜标明的开始、结束秒数跟它的时长相减对不上，系统没法按这条时间轴排片。不改会在出片提交时被拦。',
  DIALOGUE_OFFSCREEN_CONFLICT: '这句台词勾了「画外发声」（说话时嘴不在画面里、不对口型），但状态栏或局部入画登记又把说话部位写进了画面——需要确认这句到底是画内说还是画外说。',
  CHARACTER_IMD_COVERAGE_MISSING: '出场名单和画面文字没对齐，补好其中一处即可。',
  CAMERA_ANGLE_MISSING: '还没选这一镜的机位（从哪个方向拍），选一个机位保存就能继续。',
  SCRIPT_SPAN_NOT_IN_SCRIPT: '这一镜绑定的剧本原文片段跟当前剧本对不上了（可能剧本后来改过）。重新提取分镜，或在编辑里更新片段。',
}

function titleFor(code, issue) {
  if (TITLES[code]) return TITLES[code]
  const clean = cleanIssueMessageForUser(issue.message)
  if (FIX_HINTS[code] && !hasTechEnglish(FIX_HINTS[code]) && code !== 'DURATION_BUDGET_CONFLICT' && code !== 'DURATION_BUDGET_AMBIGUOUS') return FIX_HINTS[code].split('——')[0].split('；')[0]
  if (hasTechEnglish(clean) && FIX_HINTS[code]) return FIX_HINTS[code].split('——')[0].slice(0, 40)
  return clean.length > 42 ? `${clean.slice(0, 42)}…` : clean || shortTagFor(code, issue)
}

export function buildIssueUserGuide(issue = {}, ctx = {}) {
  const code = String(issue.code || '')
  const shotRow = ctx.shotRow || null
  const prevRow = ctx.prevShotRow || null
  const targetId = shotRow?.id ?? issue.shotId ?? null
  const hasPlan = !!(shotRow && timingPlanValue(shotRow.timing_plan_json))
  const locked = Number(shotRow?.locked) === 1
  const hasLockedShots = !!ctx.hasLockedShots
  const autoOverwriteIn = willAutoOverwriteIn(shotRow, prevRow)
  const autoCarryWorks = autoOverwriteIn && String(prevRow?.world_state_out || '').trim().length > 0
  const canEditWorldIn = !hasStruct(shotRow, 'initial_state_json') && !autoOverwriteIn
  const canEditFinal = !hasStruct(shotRow, 'final_state_json')
  const lastLine = shotRow ? (parseDialogue(shotRow.dialogue).slice(-1)[0] || null) : null
  let quote = lastLine?.text ? `${lastLine.character || '角色'}：「${lastLine.text}」` : ''

  const mkQuick = (autoKey, label, desc, note, rec = true) => ({
    kind: 'quickAuto', key: `auto_${autoKey}`, label, desc, note: note || '', badge: '系统直接修 · 不用 AI', rec, autoKey,
  })
  const mkField = (field, fieldLabel, label, desc, rec = false, extra = {}) => ({
    kind: 'inlineField', key: extra.key || `fld_${field}_${extra.targetShotId || targetId || ''}`, field, fieldLabel, label, desc,
    badge: extra.badge || '手动改这里', rec, targetShotId: extra.targetShotId ?? targetId,
    fallbackText: extra.fallbackText ?? '', prefillText: extra.prefillText !== undefined ? extra.prefillText : null,
    fixedValue: extra.fixedValue || '', placeholder: extra.placeholder || '', advice: extra.advice || '',
    insertToken: extra.insertToken || '',
  })
  const mkRegen = (label, desc, instruction, rec = false) => ({
    kind: 'regen', key: `regen_${code}`, label, desc, instruction, badge: 'AI 改稿 · 约30–90秒', rec,
    note: '调用文本模型重写本镜，会产生模型费用；改前自动存入历史版本，可撤销。',
  })
  const mkNav = (navTarget, label, desc, navLabel, rec = false) => ({
    kind: 'navigate', key: `nav_${navTarget}`, label, desc, navTarget, navLabel, badge: '去对应位置改', rec,
  })
  const regenFallback = () => mkRegen('让 AI 按这条问题帮我改这一镜', '按下面的修改要求重写本镜；点改好后可以先看结果，不满意一键撤销。',
    `请修复本镜存在的这个问题（保持原有剧情与台词原意，不要改无关内容）：${cleanIssueMessageForUser(FIX_HINTS[code] || issue.message || code)}`)
  const fieldOption = (field, label, desc, rec = true, extra = {}) => {
    if (field === 'dialogue' || field === 'actionNote') {
      if (hasPlan) return mkNav('timing', '去「时间计划」里改动作与台词', '本镜启用了时间计划，动作和台词由计划表统一计算，到时间计划里改才不会被覆盖。', '去改时间计划 →', rec)
    }
    if (field === 'finalFrame' && !canEditFinal) {
      return mkNav('position', '去结尾与状态核对里修改', '本镜结尾由结构化结束状态生成，直接改文字会被覆盖；到位置检查里打开完整状态核对修改。', '去处理结尾画面 →', rec)
    }
    if (field === 'worldStateIn' && !canEditWorldIn) {
      if (hasStruct(shotRow, 'initial_state_json')) {
        return mkNav('position', '去位置与状态核对里改开场', '本镜开场由结构化状态生成，请到位置检查里打开完整状态核对修改，避免文字被盖回。', '去处理开头画面 →', rec)
      }
      if (prevRow && autoCarryWorks) {
        return mkField('finalFrame', `上一镜（${prevRow.shot_number || ''}）的结尾画面`, '去改上一镜的结尾画面', '本镜开头会自动跟着上一镜结尾走；改上一镜结尾后这里会自动更新。', rec, {
          targetShotId: prevRow.id, fallbackText: String(prevRow.final_frame || prevRow.world_state_out || ''),
          badge: '改上一镜结尾', advice: '保存后本镜开场会自动刷新接上这句话。',
        })
      }
      return mkNav('position', '去开头画面里核对修改', '请到位置检查里核对本镜开场画面。', '去改开头画面 →', rec)
    }
    return mkField(field, ({ description: '画面描述', actionNote: '动作过程', finalFrame: '这镜结尾画面', worldStateIn: '这镜开头画面', dialogue: '台词内容', characters: '出场角色（用逗号隔开）' })[field] || field, label, desc, rec, {
      ...extra, advice: extra.advice || cleanIssueMessageForUser(FIX_HINTS[code] || ''),
    })
  }

  let shortTag = shortTagFor(code, issue)
  let title = titleFor(code, issue)
  let rawClean = cleanIssueMessageForUser(issue.message || '')
  let explain = PLAIN_EXPLAINS[code] || (!hasTechEnglish(rawClean) && rawClean ? rawClean : humanizeTerms(FIX_HINTS[code] || rawClean || ''))
  let options = []

  if (['TIMELINE_GAP_OR_OVERLAP', 'TIMELINE_INVALID', 'TIMELINE_NOT_ZERO'].includes(code)) {
    shortTag = SHORT_TAGS[code]
    options = hasLockedShots
      ? [
        fieldOption('duration', '改这一镜的时长', '当前有已锁定的镜头，系统不会自动重排时间。你可以直接调整这镜秒数，后续镜头会自动顺延（锁定镜保持不动）。', true),
        mkNav('edit', '解锁后再自动排时间', '如果你确认这些锁定镜头不再需要锁定，解锁后系统就能一键排顺全部时间。', '去解锁/完整编辑 →'),
      ]
      : [
        mkQuick('timeline', '帮我自动把时间接顺', '系统自动把本集镜头时间重新排整齐、消除断档和重叠，不改画面文案、不改每镜时长。', '只调整镜头的开始/结束时间与台词跟随平移；若本段过短，系统按现有段下限规则处理。'),
        fieldOption('duration', '我想自己改这镜时长', '手动改这一镜的秒数，后面的镜头时间会按差值自动顺延。'),
      ]
  } else if (code === 'WORLD_STATE_IN_MISSING') {
    // 真实判据（storyboardContractValidator.js:2001）：有出场角色且缺 world_state_in（首帧构图约束），
    // 硬切镜同样要求补写，因此不提供「改硬切」假出口。
    if (autoCarryWorks) {
      options = [
        mkQuick('carry', '自动用上一镜结尾补上开头', '自动拿上一镜的结尾画面填到这一镜的「开头画面」里，让两镜接得上。', '只更新需要承接的开场状态文本，不改画面描述、台词或时长。'),
        mkField('finalFrame', `上一镜（${prevRow.shot_number || ''}）的结尾画面`, '去改上一镜的结尾画面', '本镜开头会自动跟着上一镜结尾走；改上一镜结尾后这里会自动更新。', false, {
          targetShotId: prevRow.id, fallbackText: String(prevRow.final_frame || prevRow.world_state_out || ''), badge: '改上一镜结尾',
        }),
      ]
    } else if (autoOverwriteIn && prevRow) {
      // 会被自动刷成上镜结尾、但上镜结尾本身为空：只能去补上一镜结尾
      options = [
        mkField('finalFrame', `上一镜（${prevRow.shot_number || ''}）的结尾画面`, '先补上一镜的结尾画面', '本镜声明承接上一镜，但上一镜的结尾画面是空的；补好上一镜结尾，本镜开头会自动补上。', true, {
          targetShotId: prevRow.id, fallbackText: '', badge: '补上一镜结尾',
        }),
      ]
    } else {
      const refDraft = String(prevRow?.world_state_out || prevRow?.final_frame || '').trim()
      options = [
        fieldOption('worldStateIn', '写这镜的开头画面', '出片模型需要靠它决定第一帧画面。已在框里放入参考内容，你可以直接改成本镜真正的开场。', true, {
          fallbackText: refDraft, badge: '补上即好', advice: '写清「角色：在哪（方位）· 什么姿态 · 手里拿着什么 · 朝向哪边」。',
        }),
      ]
    }
  } else if (code === 'DIALOGUE_TAIL_NO_REACTION') {
    title = TITLES[code]
    shortTag = SHORT_TAGS[code]
    const curDur = Number(shotRow?.duration) || 5
    const newDur = Math.round((curDur + 0.6) * 10) / 10
    options = [
      {
        kind: 'extendDuration', key: 'extend_tail', label: '这镜多留一点时间，让她把表情演完', badge: '推荐 · 不用 AI', rec: true,
        defaultExtra: 0.6, step: 0.1, minExtra: 0.3, maxExtra: 2,
        desc: `台词原文不动、语速不变。本镜从 ${curDur}s 变到约 ${newDur}s，多出的时间停在结尾表情上，后面镜头时间自动顺延（本段总时长同步变长）。`,
      },
      mkRegen('这镜秒数不变，让 AI 把话和动作排紧凑', '保留原台词，让 AI 提前开口或收紧动作，腾出结尾反应留白；后面镜头时间不动。',
        '保留本镜全部台词原文一字不改，通过提前台词开口时间或收紧动作节奏，在本镜结束前留出至少 0.6 秒的反应留白（用可见的眼神/姿态保持体现），不要延长本镜时长，其余机位与剧情不变。'),
    ]
  } else if (code === 'ASSET_REFERENCE_IMAGE_MISSING') {
    title = issue.assetName ? `「${issue.assetName}」还没有参考图` : title
    shortTag = issue.assetName ? `「${issue.assetName}」缺参考图` : SHORT_TAGS[code]
    options = [mkNav('asset', '去设定页给素材补参考图', '出片模型需要参考图当长相依据。我带你去设定页对应资产位置补图，不用在本镜文字里改。', '去设定页补参考图 →')]
  } else if (code === 'SPACE_EVIDENCE_WEAK') {
    options = [
      mkQuick('space', '自动用场景资产的空间描述补上', '把设定页里这个场景的空间类型和证据补到这一镜，不用你自己写空间术语。', '只补齐空间类型/证据字段，不改画面描述和台词。'),
      mkNav('asset', '去设定页完善场景空间描述', '如果场景资产本身写得不够具体，到设定页把空间限制事实补清楚更彻底。', '去设定页改场景 →'),
    ]
  } else if (code === 'DIALOGUE_OVERLAP' || code === 'DIALOGUE_OUTSIDE_SHOT') {
    options = [
      mkQuick(code === 'DIALOGUE_OVERLAP' ? 'dialogueOverlap' : 'dialogueTimes', '自动把台词时间排顺', code === 'DIALOGUE_OVERLAP' ? '系统把叠在一起的几句台词错开排，保留原台词文字。' : '把能明确换算的开口时间拉回本镜范围内，保留原台词文字。', '只调整台词的开始/结束秒数，不改台词文字；锁定镜和时间计划镜不动。'),
      fieldOption('dialogue', '我自己改这句台词', '直接修改台词文字、开口时间和停顿。'),
    ]
  } else if (code === 'ACTION_BEAT_OUT_OF_RANGE') {
    options = [
      mkQuick('beatTimes', '自动把动作时间点换算到本镜内', '动作时间写成了按整段起算的秒数，系统自动换算成本镜内的时间。', '只改动作过程里的时间数字，不改动作文字本身。'),
      fieldOption('actionNote', '我自己改动作描述', '直接修改动作过程里的时间表述。'),
    ]
  } else if (code === 'REQUIRED_FIELD_MISSING') {
    const f = issue.field === 'worldStateOut' ? 'finalFrame' : (issue.field || 'finalFrame')
    const safeField = f === 'worldStateOut' ? 'finalFrame' : f
    options = [
      fieldOption(safeField, '把这一项补上', hintForError(issue), true, { advice: '写清结束时谁在哪、什么姿态朝向；保存后系统会自动复查。' }),
      regenFallback(),
    ]
  } else if (code === 'NON_DIEGETIC_MUSIC_FORBIDDEN') {
    options = [mkNav('sound', '去「声音与站位」清空配乐栏', '配乐字段在「声音与站位」里改，清空保存即可。', '去改声音与配乐 →')]
  } else if (code === 'DURATION_INVALID' || code === 'SEGMENT_CUT_DURATION_OUT_OF_BAND') {
    options = [
      fieldOption('duration', '改这一镜的秒数', cleanIssueMessageForUser(FIX_HINTS[code] || issue.message), true),
      mkNav('duration', '打开时长弹窗改', '用现成的时长弹窗修改并查看顺延说明。', '打开时长修改 →'),
    ]
  } else if (code === 'CHARACTER_IMD_COVERAGE_MISSING') {
    // 判据（storyboardContractValidator.js:653）：只认 @角色名 点名（或英文整词/位置态条目），裸名不算。
    // 两条对称正解：在画面里 → 补 @点名；不在画内 → 从 characters 出场名单去掉。
    const who = String(issue.assetName || String(issue.message || '').match(/角色「([^」]+)」/)?.[1] || '').trim()
    shortTag = who ? `「${who}」名单与画面对不上` : '角色名单和画面对不上'
    title = who ? `名单里写了「${who}」，画面里却没点到它` : title
    explain = who
      ? `出片时两边要对得上：出场名单里有「${who}」，画面描述里就要用「@${who}」写明它在哪、在做什么。如果它这一镜其实根本没露面（比如空镜或纯字幕），把它从出场名单里去掉就行。`
      : explain
    options = [
      fieldOption('description', who ? `它确实在画面里：补上 @${who} 点名` : '在画面里补上角色点名', '在下方框里点下面的快捷按钮加入点名，再补一句它在哪、做什么。', true, {
        insertToken: who ? `@${who}` : '', advice: `光写名字不带 @ 不算点名；点「＋ 一键加入点名」自动帮你填进框里。`,
      }),
      mkField('characters', '本镜出场角色名单', who ? `它其实没露面：从出场名单去掉「${who}」` : '它没露面：从出场名单去掉', '如果这一镜画面里确实没有这个角色，直接把它从下面名单里删掉保存即可（不用改画面文字）。', false, {
        badge: '不在画面里选这个', advice: '把不该出现的角色名从框里删掉，清空也可以（表示本镜无出场角色）。',
      }),
    ]
  } else if (code === 'DIALOGUE_OFFSCREEN_CONFLICT') {
    // 说明与选项全部按本镜真实字段动态生成（2026-12-28 治根）：
    // 旧版只显示固定套话 + 最后一句台词（不一定是出问题那句）+ 把时间计划镜拐去没有时间计划「画外」勾的时间计划弹窗，
    // 用户看不到冲突原句、也不知道这镜画面实际拍的是什么。
    const dlgLines = shotRow ? parseDialogue(shotRow.dialogue) : []
    const msgWho = String(issue.message || '').match(/说话人「([^」]+)」/)?.[1] || ''
    const who = String(issue.assetName || msgWho || '').trim()
    const conflictLine = dlgLines.find((l) => String(l.character || '').trim() === who && (l.offscreen === true || l.offScreen === true || l.offscreen === 1))
      || (issue.lineText ? dlgLines.find((l) => String(l.text || '').trim() === String(issue.lineText).trim()) : null)
      || lastLine
    const lineText = String(conflictLine?.text || issue.lineText || '').trim()
    const speaker = String(conflictLine?.character || who || '说话人').trim()
    if (lineText) quote = `${speaker}（已勾「画外」）：「${lineText}」`

    const presenceRaw = shotRow?.character_presence_json ?? shotRow?.characterPresence
    let presenceList = []
    try { const p = Array.isArray(presenceRaw) ? presenceRaw : JSON.parse(presenceRaw || '[]'); if (Array.isArray(p)) presenceList = p } catch { /* 非 JSON 忽略 */ }
    const presEntry = presenceList.find((p) => String(p?.name || '').trim() === speaker) || null
    const PART_ZH = {
      hand: '手部', hands: '双手', sleeve_cuff: '袖口', sleeve: '衣袖', shoulder_edge: '肩缘',
      right_shoulder: '右肩', left_shoulder: '左肩', shoulder: '肩部', back_of_head: '后脑勺', side_profile: '侧脸轮廓', face: '面部',
    }
    const partZh = (p) => PART_ZH[p] || p
    let presenceText = ''
    if (presEntry?.mode === 'partial') {
      const parts = (Array.isArray(presEntry.parts) ? presEntry.parts : []).map(partZh).filter(Boolean)
      presenceText = parts.length ? `在场登记写明这一镜只露「${parts.join('、')}」（局部入画）` : '在场登记写明这一镜是局部入画'
    } else if (presEntry?.mode === 'offscreen') {
      presenceText = '在场登记写明这一镜整镜在画外'
    } else if (presEntry?.mode === 'full') {
      presenceText = '在场登记为画内可见'
    }

    const sources = Array.isArray(issue.conflictSources) ? issue.conflictSources : []
    const fieldLabelOf = (f) => (f === 'worldStateIn' ? '开头状态' : '结尾状态')
    const sourceDetails = sources.map((s) => `${fieldLabelOf(s.field)}里的「${speaker}：${(s.entries || []).join('；')}」`).join('；以及 ')
    const conflictReason = issue.conflictKind === 'partial_face'
      ? `「在场形态登记」里写了「${(issue.conflictParts || []).map(partZh).join('、')}」（${(issue.conflictParts || []).join('、')}）入画——也就是登记了脸/侧脸在画面里`
      : (sourceDetails ? `${sourceDetails}，这句状态里没写「在画面外」` : '开头/结尾状态里写了这个人的站位状态，且没注明在画面外')

    const shotTypeText = String(shotRow?.shot_type || shotRow?.shotType || '').trim()
    const descRaw = String(shotRow?.description || '').trim()
    const descPreview = descRaw.length > 110 ? `${descRaw.slice(0, 110)}…` : descRaw
    shortTag = who ? `「${who}」画外标注对不上` : '画外标注和画面对不上'
    title = issue.conflictKind === 'partial_face'
      ? `「${speaker}」标了画外说话，但又登记了面部/侧脸入画`
      : `「${speaker}」标了画外说话，但状态栏又写了这人入画`
    explain = [
      `① 先弄懂「画外」：它只表示「说这句话时嘴不在镜头里、不用对口型」，不代表这个人不能出现在画面里（比如镜头只拍他的手，声音照样可以算画外说话）。`,
      `② 现在具体哪里打架：「${speaker}」这句台词勾了「画外」，但${conflictReason}。`,
      `③ 这镜画面实际写了什么：${shotTypeText ? `镜头是「${shotTypeText}」，` : ''}${presenceText ? `${presenceText}；` : ''}${descPreview ? `画面描述写的是「${descPreview}」` : '（画面描述为空）'}。`,
      issue.conflictKind === 'partial_face'
        ? '你看完上面的画面内容对号入座：如果嘴在画面里张嘴说话，选「去掉画外勾」；如果画面里其实只露手/背影等、嘴不在画面里，是「局部入画登记」写岔了，选「让 AI 修正局部入画登记」。'
        : '你看完上面的画面内容对号入座：如果嘴在画面里张嘴说话，选「去掉画外勾」；如果嘴不在画面里（比如只拍到手或背影），是状态那句话写岔了，选「把状态改成画外」。',
    ].join(' ')

    // 选项 1：直接内嵌改台词「画外」勾选（小卡自带该控件，不再被 hasPlan 拐去没有时间计划「画外」勾的时间计划弹窗）
    const dialogueOpt = mkField('dialogue', '台词（只改「画外」勾选）', '这句其实在画面里张嘴说：去掉「画外」勾',
      `下方会列出本镜台词，找到「${lineText || speaker}」那一句，把「画外」前面的勾去掉，再点底部「保存修改」。`, issue.conflictKind === 'partial_face', {
        key: 'offscreen_dialogue_toggle',
        badge: issue.conflictKind === 'partial_face' ? '露脸/侧脸时选这个' : '张嘴可见选这个',
        advice: `只动「画外」勾选${hasPlan ? '，不要改开口秒数和台词字数（本镜启用了时间计划，秒数与镜长由计划表计算，乱改会被系统拒绝保存）' : ''}。`,
      })

    // 选项 2：把冲突的状态条目改成「面部在画面外」口径（预填好文本，零模型费用、秒级落库复查）
    const stateOptions = []
    const OFF_FRAME_RE_LOCAL = /(画面外|未入画|不在画面|不在镜头|退出画面|离场|画面之外|画外)/
    const parseNamedEntries = (rawText) => {
      const out = []
      for (const seg of String(rawText || '').split(/[；;\n]/)) {
        const m = String(seg || '').trim().match(/^@?([^：:=]{1,24})\s*[：:=]\s*(.+)$/)
        if (m) out.push({ name: m[1].trim(), state: m[2].trim() })
      }
      return out
    }
    // 对 rawText 里所有属于该说话人且未注明画外的条目做预填替换（与校验器判据同口径）
    const buildPrefill = (rawText) => {
      let next = String(rawText || '')
      for (const e of parseNamedEntries(rawText)) {
        if (e.name === speaker && !OFF_FRAME_RE_LOCAL.test(e.state)) {
          next = next.replace(e.state, () => `面部在画面外、画外说话（原记录：${e.state}）`)
        }
      }
      return next
    }
    const textHasOffscreenConflict = (rawText) => parseNamedEntries(rawText).some((e) => e.name === speaker && !OFF_FRAME_RE_LOCAL.test(e.state))
    for (const src of sources) {
      const recState = issue.conflictKind !== 'partial_face'
      if (src.field === 'worldStateIn') {
        if (canEditWorldIn) {
            stateOptions.push(mkField('worldStateIn', '开头状态', '他确实在画外说话：把开头状态改成「画外」',
            '保留画外发声不变，直接在下方框里改开头状态那句冲突记录（已帮你预填好改法，可再编辑）。', recState, {
              key: 'offscreen_world_state_in',
              prefillText: buildPrefill(shotRow?.world_state_in),
              badge: '零 AI 费 · 可撤销',
              advice: '已在框里把冲突那条改成「面部在画面外、画外说话」并保留了原记录供参考。保存后系统会自动复查，台词上的「画外」勾不动。',
            }))
        } else if (autoCarryWorks && prevRow) {
          // 本镜保存时 world_state_in 会被 refreshWorldStateIn 整句刷成上一镜 world_state_out：
          // 因此不看旧 in 的子串是否包含，而直接判刷新后的目标文本（prev.world_state_out）本身是否仍冲突。
          const prevOut = String(prevRow.world_state_out || '')
          if (!textHasOffscreenConflict(prevOut)) {
            stateOptions.push(mkQuick('carry', '自动用上一镜结尾刷新本镜开头状态',
              '本镜设了承接上一镜，保存时开头状态会自动刷成上一镜结尾。点这里直接刷好，冲突那句会被替换掉。',
              '只刷新需要承接的开头状态文本，不改台词、画面描述或时长。', recState))
          } else {
            stateOptions.push(mkField('worldStateOut', '结尾状态', `他确实在画外说话：去改上一镜（${prevRow.shot_number || ''}）的结尾状态`,
              '本镜开头会自动继承上一镜结尾状态，冲突那句来自上一镜结尾。已在下方预填好修改，保存后本镜开头会自动跟着更新。', recState, {
                key: 'offscreen_prev_world_state_out',
                targetShotId: prevRow.id,
                prefillText: buildPrefill(prevOut),
                badge: '改上一镜结尾 · 自动同步',
                advice: '已在框里把冲突那条改成「面部在画面外、画外说话」，保存后本镜开头会自动接上这句。',
              }))
          }
        } else {
          stateOptions.push(mkNav('position', '去「位置与状态核对」改开头状态',
            '本镜开头由结构化状态接管，直接改文字会被覆盖；到位置核对里修改才不会被盖回。', '去处理开头状态 →', recState))
        }
      } else if (src.field === 'worldStateOut') {
        stateOptions.push(mkField('worldStateOut', '结尾状态', '他确实在画外说话：把结尾状态改成「画外」',
          '保留画外发声不变，直接在下方框里改结尾状态那句冲突记录（已预填好，可再编辑）。', recState, {
            key: 'offscreen_world_state_out',
            prefillText: buildPrefill(shotRow?.world_state_out),
            badge: '零 AI 费 · 可撤销',
            advice: '已在框里把冲突那条改成「面部在画面外、画外说话」，保存后系统会自动复查。',
          }))
      }
    }
    // 兼容调用方只传 { code, message } 没带 conflictSources 的 world_state 类冲突：回退引导改开头状态
    if (!stateOptions.length && shotRow && issue.conflictKind !== 'partial_face') {
      stateOptions.push(fieldOption('worldStateIn', '他确实在画外说话：去改开头状态那句',
        '保留画外发声不变，在下方开头状态框里找到上面提到的那句，补上「在画面外」或改成实际入画情况。', false, {
          badge: '去改开头状态',
          advice: `改动提示：如果是 ${speaker} 的条目没带「画外」，把它改成「${speaker}：面部在画面外、画外说话」并保留其余内容。`,
        }))
    }

    const aiOpt = issue.conflictKind === 'partial_face'
      ? mkRegen('让 AI 修正局部入画登记', '画面里没露嘴、是局部入画登记写错了时选这个（会产生模型费用）。',
        `本镜说话人「${speaker}」的台词「${lineText}」标了画外发声（offscreen=true，说话时嘴不在画面里），但局部入画登记（characterPresence）写了「${(issue.conflictParts || []).join('、')}」入画。`
        + `若核对画面描述后确认这句确实是画外说话（画面里只露手/袖口/肩/后脑勺等不含嘴的部位）：保留台词 offscreen=true 与台词原文不变，把该角色 characterPresence 里错误的面部/侧脸部位改成画面里真实可见的部位（英文小写下划线格式，如 parts:["hand","sleeve_cuff"]、sameInstance:true、mode:"partial"；若整镜完全未入画则改 mode:"offscreen" 并不带 parts）。`
        + `若核对后确认嘴确实在画面里说话，则改为把该条台词的 offscreen 设为 false。严禁改动画面描述里真实可见的局部动作，只改冲突处。`)
      : mkRegen('都不对：让 AI 帮我统一这一镜口径', '拿不准怎么改字时再用（会产生模型费用）。',
        `本镜说话人「${speaker}」的台词「${lineText}」标了画外发声（offscreen=true），与${conflictReason}冲突。`
        + `请先核对本镜画面实际拍的是谁（包括局部入画的手/袖口等）：若这句确实是画外说话（说话人嘴/面部不在画面里），保留台词 offscreen=true 与台词原文不变，只把冲突的状态栏条目改为明确注明「画面外」的写法，严禁删改画面描述里该角色真实存在的局部入画部位与动作；若这句其实是画面内张嘴说话，则把该条台词的 offscreen 改为 false。只改这一处冲突，不改动其它无关内容。`)

    options = [dialogueOpt, ...stateOptions, aiOpt]
  } else if (code === 'SPACE_PAIR_REQUIRED' || code === 'SPACE_TYPE_INVALID') {
    options = [
      mkQuick('space', '自动用场景资产的空间设定补齐', '系统自动把设定页里这个场景的空间类型和说明补到这一镜。', '只补齐空间字段，不改画面描述和台词。'),
      regenFallback(),
    ]
  } else if (code === 'OFFSCREEN_NONSPEAKER_LISTED') {
    options = [
      fieldOption('characters', '改出场角色名单', '把整镜都在画外、也没台词的角色从下面名单里去掉（保留画面里真实出现的角色）。', true),
      regenFallback(),
    ]
  } else if (code === 'ZH_FIELD_LANGUAGE_DRIFT') {
    options = [
      fieldOption('description', '改画面描述（改回中文）', '把下面框里的英文改写成中文。', true),
      fieldOption('actionNote', '改动作过程（改回中文）', '如果英文写在动作过程栏，改这一栏。', false),
      mkRegen('让 AI 帮我把这一镜翻成中文创作稿', '把英文栏改写为符合原意的中文，保留台词原语言。',
        '本镜的画面描述或动作过程栏误写成了英文。请将中文创作栏（画面描述与动作过程）改写为通顺、准确的中文，严格保留原有剧情、人物与动作细节；中文台词保持原样。'),
    ]
  } else if (code === 'BLOCKING_FRAME_SIDE' || code === 'BLOCKING_CAMERA_ANCHOR_MISSING') {
    options = [
      mkNav('sound', '打开本段「声音与站位」改站位卡', cleanIssueMessageForUser(FIX_HINTS[code] || issue.message), '去改人物站位 →'),
    ]
  } else if (code === 'TIMING_PLAN_CONFLICT' || code === 'SHOT_TIMING_CONFLICT') {
    options = [
      mkNav('timing', '打开「时间计划」一键处理', '按时间计划自动推导时长、对齐各段秒数。', '去改时间计划 →'),
      ...(hasPlan ? [] : [fieldOption('duration', '直接改这镜时长', '按这镜实际需要调整秒数，后续镜头自动顺延。')]),
    ]
  } else {
    // 通用兜底：能精确对应单一字段的给内嵌编辑，再附 AI 修改选项（或纯导航兜底）
    const FIELD_BY_CODE = {
      CHARACTER_APPEARANCE_CONFLICT: 'description', SCRIPT_FACT_UNBOUND: 'description', SCRIPT_RELATION_DROPPED: 'description',
      SCRIPT_PRESENCE_INVENTED: 'description', CHARACTER_DOUBLE_INSTANCE: 'description', ENTRY_STATE_CONTRADICTION: 'worldStateIn',
      GOAL_REACTION_OFFSCREEN: 'actionNote', GOAL_REACTION_NOT_ACTED: 'actionNote', CAMERA_OVER_SHOULDER_NO_FOREGROUND: 'description',
      CONTINUITY_PROP_DROPPED: 'description', PROP_CHAIN_JUMP: 'description', LIGHTING_CONTINUITY_UNJUSTIFIED: 'finalFrame',
      FINAL_FRAME_LIGHTING_ANCHOR_MISSING: 'finalFrame', STATUS_LINE_FROZEN: 'finalFrame', FRAME_SIDE_FLIP: 'description',
      BLOCKING_WSI_FACING_CONFLICT: 'worldStateIn', BLOCKING_FRAME_SIDE_MIRROR: 'description', BLOCKING_GAZE_DIRECTION_CONFLICT: 'description',
      SCRIPT_FACT_EVIDENCE_INVALID: 'description', CHARACTER_FIELD_INCONSISTENT: 'characters', CHARACTER_IMD_COVERAGE_MISSING: 'description',
      CONTINUITY_CHARACTER_DROPPED: 'characters', CHARACTER_ASSET_MISSING: 'characters',
      DIALOGUE_TOO_LONG_FOR_SHOT: 'dialogue', DIALOGUE_END_OUTSIDE_SHOT: 'dialogue', DIALOGUE_PAUSE_INVALID: 'dialogue', DIALOGUE_JSON_INVALID: 'dialogue',
      CAMERA_ANGLE_MISSING: 'cameraAngle', SCRIPT_DIALOGUE_DROPPED: 'dialogue',
      EMOTION_ANCHOR_INVALID: 'description', EMOTION_ANCHOR_COMPOSITION_MISMATCH: 'description',
      SCENE_ASSET_MISSING: 'description', SCENE_ASSET_CROSS_SCENE: 'description', PROP_ASSET_MISSING: 'description',
      SPATIAL_APPROACH_DIRECTION_CONFLICT: 'actionNote', SCRIPT_SCENE_FINAL_STATE_UNCLOSED: 'description', SCRIPT_BEAT_UNMAPPED: 'description',
    }
    const f = FIELD_BY_CODE[code]
    if (f) options = [fieldOption(f, '我自己改这里', cleanIssueMessageForUser(FIX_HINTS[code] || ''), true), regenFallback()]
    else options = [regenFallback(), mkNav('edit', '打开完整镜头编辑', '到完整编辑弹窗里查看并修改所有字段。', '打开完整编辑 →')]
  }

  return {
    key: ctx.key || `${targetId || issue.shotNumber || ''}:${code}`,
    code, shortTag, title, explain, quote,
    locked, hasPlan,
    options,
  }
}
