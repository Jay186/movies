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

export const FIX_HINTS = {
  DURATION_INVALID: '单切段（一段一镜）时长需要在 4-15 秒之间',
  SEGMENT_DURATION_INVALID: '生成段总长不合适，请合并兼容邻镜或重新分组，不能为了凑段长拖长短镜',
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
  DURATION_BUDGET_CONFLICT: '实际时长与本场或全集预算冲突，请调整时间安排或重规划',
  DURATION_BUDGET_AMBIGUOUS: '剧本中有多个不同的时长标注，请明确本次采用的标注',
  ZH_FIELD_LANGUAGE_DRIFT: '这一镜的画面描述或动作注记整栏变成了英文——这两栏是中文创作栏（界面展示和机检都以中文为准），改写成中文后点「重新翻译」即可',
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
