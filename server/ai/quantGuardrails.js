// 量化护栏检查（漫剧老李口径移植 · 2026-10-16 · 机检口径批）
//
// 定位：把「只写在提示词里的量化纪律」补成 WARN 级机检兜底——此前这些口径全靠模型
//       生成时自觉，稿子写完没有任何机器回执（复盘「规则在 A、执行在 B」的结构性缺口）。
//
// 原则：
//   - 全部 **只报不改、永不进修复重试循环**（只有 errors 级才触发 generateWithVerify 修复）；
//   - 每条消息内注明豁免口径（大场面/机枪对招/宣判静场等），避免"把该慢的戏逼快"；
//   - 近似判据标明为参考线（如打戏四拍按词表匹配、人物特写按角色锚点近似）。
//
// 覆盖（84 项 = 本文件实际会发出的全部 QG_* 机检码）：
//   【编号口径】括注里的 C18f / A10 / 铁律19 等是上游「漫剧老李」原套装的机检码；本工程规则快照
//   精编时已剔除这些码，快照里查不到。机检的唯一 ID 就是行首的 QG_*；要回指规则书时只写快照里
//   真实存在的章节号（如「分镜规则·2.4」），不要写原套装码——查无此号 = 规则与机检对不上。
//   QG_COMBAT_BEAT          打戏镜内「起-爆-顿-收」四拍缺失
//   QG_COMBAT_FULLBODY      打戏全身景别下限（每 2 镜 ≥1 镜全身）
//   QG_COMBAT_CLOSEUP_STREAK 打戏贴脸档连续超限（通用 ≤2；R1 机枪段豁免 ≤4）
//   QG_CLOSEUP_RATIO        人物特写占比 25%~40% 区间
//   QG_SOFTEN_BUDGET        软化手段同镜 >2 种（grain/halation/物理雾/diffusion/bloom/手绘柔化）
//   QG_DIALOGUE_LONG_LINE   台词单句 >24 字（应拆镜，台词逐字保留）
//   QG_DIALOGUE_NO_PAUSE    台词 ≥20 字且无任何停顿标点
//   QG_DIALOGUE_BOOKISH     台词残留现代书面虚词
//   QG_DIALOGUE_DENSITY     对话段台词密度/体量不足（补回合建议）
//   QG_DIALOGUE_STANDOFF    同一人连续独占多个完整镜行（站桩式对话）
//   QG_DIALOGUE_FORMAT_LEGACY 台词正文混入「角色：」前缀（说话人必须写进 speaker 字段）
//   QG_DIALOGUE_CHANNEL_MARKER 台词正文混入画外通道标记（通道走 offscreen/voiceover 字段）
//   QG_DIALOGUE_LINE_LOSS   剧本台词在分镜里整句丢失（4-gram 覆盖率 <50%）
//   QG_DIALOGUE_LINE_DRIFT  剧本台词被改写漂移（覆盖率 50%~85%）
//   QG_FIXED_STREAK         非对话段固定运镜连排 ≥3 镜
//   QG_VOICE_MULTI_SPEAKER  段内多说话人（H3 issue #17 声音互串缓解四条）
//   QG_VOICE_RETURN         段内说话人 A→B→A 声音回头（只前进不回头）
//   QG_SHARED_FRAME         并列主体同框句式（H3 H12b：渲染成两张脸）
//   QG_DANGLING_PRONOUN     悬空指示代词（H3 H12c：凭空造主体）
//   QG_DIALOGUE_ACTING_PAIR 台词镜缺「可见动作 + 可见神态」双挂（ACT:156）
//   QG_META_NARRATION       元描述入画面文本（叙事摄影机行为；快照 storyboard-rules.md:686）
//   QG_FAKE_PERFORMANCE     AIGC 假表演词（机检 C25c）
//   QG_TECHNIQUE_QUOTA      重技法名额（C18l：荷兰角≤1/集、大仰俯各≤3、滑动变焦≤1…）
//   QG_TRIPLE_SAME_SIZE     段内连续 3 镜同景别（storyboard-rules 段内衔接⑤）
//   QG_TRIPLE_FLAT_FRONTAL  段内连续 3 镜全「正面+平视」（storyboard-rules:180）
//   QG_DURATION_MONOTONY    段内同值镜长占比 ≥70%（机检 C13；对话段豁免）
//   QG_LONG_SHOT            多镜段内单镜 >6s（机检 C10 talking head；单镜段走 15s 段上限豁免）
//   QG_CLOSEUP_OVERLOAD     特写装不下（机检 C18f+C25d：特写承载胸以下/全身/大动作，发力链豁免）
//   QG_LOCAL_SHOT_DIALOGUE  局部镜排画内台词（机检 C20k：嘴不在画内却排开口台词→模型扭曲塞脸）
//   QG_SINGLE_SHOT_NAMED_OTHER 单人/局部镜点名画外他角（机检 C20f：看向X→模型塞人/克隆分身）
//   QG_FIXED_RATIO          固定镜占比 >10%（机检 C18j 比例线；台词镜不计——正反打豁免）
//   QG_ABSTRACT_FORM        抽象形态词（机检 C20c：成线/成串/如注/轻蜷）
//   QG_UNMOTIVATED_CAMERA   无动机运镜词（机检 C18i：无理由晃动/乱晃/乱切）
//   QG_DIALOGUE_NO_PARTICLE 对话段 ≥40 字零语气词（机检 C28b：机械化台词指纹）
//   QG_FAST_SLOW_PARADOX    单镜快慢时间悖论（机检 C20l：短镜内撞击爆开+缓缓落定并存）
//   QG_GAZE_SWITCH_OVERLOAD 短镜多重视线切换（机检 C20g：依次扫过/随即转回）
//   QG_DIALOGUE_OPEN_COUNT  对话段开口次数下限（A2：15s ≥6 次；混合段 ≥3 次）
//   QG_NO_DIALOGUE_TOO_LONG 无台词镜 >3s（A4：无台词/无内心独白镜头 ≤3s）
//   QG_DAYLIGHT_COLD_LIGHT  日景冷光禁词（A10：冷白光/冰冷蓝光/刺眼冷光）
//   QG_LIGHT_RATIO_INVALID  光比非四档/形容词（A10：只许 1:2/1:4/1:8/1:16）
//   QG_MICRO_PARAM          微观工程参数入稿（A11：cm/mm、m/s、Bloom、f 值、距主体X米）
//   QG_EMPTY_EMOTION        空泛情绪结果词（A12a：开心地/邪魅一笑类）
//   QG_ASSET_STATE_DEVIATION 角色锁定服饰/持物被改写却无偏离声明（未声明即与参考图叠加）
//   QG_FACS_AU_LEAK         FACS 内部行话泄漏（C3：AU12/〔显〕）
//   QG_ASPECT_COMPOSITION   画幅构图词黑白名单（F4：横竖屏混用）
//   QG_LIGHT_THREE_MISSING  布光三件缺项（E8：主光/辅光/轮廓光）
//   QG_MEDIA_LAYERS         空气介质 >2 层（E9：潮湿类 >1 层）
//   QG_OPEN_ESTABLISH_CLOSEUP 开场定场镜用特写（A5a）
//   QG_EMPTY_CLOSEUP        无任务凑数特写（A5b）
//   QG_ANGLE_TOO_SMALL      同主体相邻镜角度 <30°（A6）
//   QG_SIZE_JUMP_ADJACENT   相邻镜景别差 >3 级无过渡（A6b）
//   QG_PROP_PHYSICS         跨窗递物/可开合道具未锁态（E10）
//   QG_DOORWAY_CROSS        人物穿门洞/窗洞（E10c：越过门框线半透明融化）
//   QG_OFFSCREEN_KNOCK      画外敲门等声源动作写进画面正文（E10d：屋内人代演敲门）
//   QG_SQUAT_LOW_ANGLE      全蹲/跪姿叠低机位（E10e：生成卡死/成片冻帧）
//   QG_VO_OS_QUOTA          VO/OS 字数或占比超限（E12）
//   QG_VO_OS_STREAK         VO/OS 相邻镜连排（E12）
//   QG_TECH_TRANSITION_QUOTA 闪黑转场配额（单集 ≤1 次；技巧型转场的全集 ≤3 处、段内连用由校验器 G2 报出）
//   QG_EMPTY_TRANSITION_OVER_QUOTA 空镜过渡超每集名额（空镜是稀缺资源）
//   QG_COMBAT_IAU           3s 打戏镜动作单元 >2（B1）
//   QG_COMBAT_MOVE_TOO_LONG 打戏同一运镜停太久（参考上限 2s）
//   QG_COMBAT_SIZE_TOO_LONG 打戏同一景别停太久（参考上限 3s，近景/特写除外）
//   QG_COMBAT_HOLD_STATE    打戏长时相持状态动词（B2a C30e）
//   QG_COMBAT_90_SIDE       打戏中景/全景 90° 正侧拍（B2b C30i）
//   QG_COMBAT_DECEL_QUOTA   黑白闪/定格帧/慢镜超额（B3）
//   QG_COMBAT_STAND_WAIT    多人打戏站等（B4）
//   QG_COMBAT_ONE_SIDED     打戏只有一方有受力回执（单向殴打沙包）
//   QG_COMBAT_VFX_BAN       打戏光效/能量形态（B5）
//   QG_COMBAT_SCALE_QUAD    大招尺度四件套缺项（B5b C30a）
//   QG_COMBAT_FAKE_ATTACK   假攻击/空气攻击（B2d C30f）
//   QG_COMBAT_FINISH_PROTOCOL 打戏段收尾镜未落收束四协议之一（A 遗物定场/B 抛飞隔离/C 光粒湮灭/D 错车硬切）
//   QG_COMBAT_NO_CONTACT    打戏整场零实体接触（C21b：全程隔空挥空；枪战/远程档豁免）
//   QG_COMBAT_STILL_STREAK  打戏连续 ≥3 镜无位移/受力（C21a：站桩对轰"站着发光"）
//   QG_COMBAT_FRAMES_FROZEN 打戏连续 3 镜构图签名全同（C21d：剪一起画面卡住）
//   QG_SEGMENT_END_SIZE     段末镜景别过近/过远（装不下在场人物或脸不可辨，截帧不可用）
//   QG_CLOSEUP_SPACE_EVENT  特写承载空间级事件（A5d C18d）
//   QG_SAME_EMOTION_CLOSEUP 同一情绪连续第 3 个特写（A5c）
//   QG_TONE_NO_OUTLET       台词语气翻译器无出口（多语气镜实丢递送方式；2026-10-18 深审）
//   QG_EMOTION_NO_FACIAL_EVIDENCE 挂了情绪词但画面零面部/身体细节词（情绪没演出来；2026-10-21 情绪对齐）
//   QG_CAMERA_MOVEMENT_STREAK     同场同一运镜连排 ≥3 镜（跨段统计；storyboard-rules §5.4）
//   QG_CAMERA_MOVEMENT_VARIETY    同场运镜种类 <4（storyboard-rules §5.4；规则允许空间受限时不硬凑）
//   QG_CAMERA_MOVEMENT_DIRECTIONLESS 运镜没写明方向（摇镜/缓慢推拉等；出片只能按默认方向拍）
//   QG_PHYSICAL_NEGATION_WORDING   物理状态写了否定措辞（「双手未持物」→ 改正面可验证状态）
//   QG_CAMERA_MOVEMENT_STATIC_CONFLICT 运镜声明移动但文字写强静止词（推拉摇移会被模型执行成静止）
//
//   另：G10 长对白段关系镜（C17b）/ G11 站位背景锚点（C17c）/ 跨段站位漂移（C17d）/
//   段首镜人物锚（C18a）/ 段间人数变化（C17e）依赖段级站位声明与跨段比对，
//   在 storyboardContractValidator 的段级校验块实现（SEGMENT_RELATION_SHOT_MISSING /
//   SEGMENT_BLOCKING_NO_ANCHOR / SEGMENT_BLOCKING_DRIFT / SEGMENT_OPEN_NO_SUBJECT /
//   SEGMENT_CAST_CHANGE_UNMARKED），不走本文件。

import { parseDialogue } from './dialogue.js'
import { checkVisibleScope } from './shotSizeScope.js'
import { ruleIdForCode } from './ruleRegistry.js'
import { DIALOGUE_LINE_RE } from './scriptSyntax.js'
import { translateTone, emotionVisualOf } from './toneLexicon.js'
import { classifyShotCombat } from './shotClassifier.js'
// 词表单点事实源在 storyboardRules（与 R4d 机检、生成期提示词共用一张表）。
// 注意别引 storyboardContractValidator 的 countLimbVerbs——那边反过来 import 了本文件，
// 会形成循环依赖；本文件只词表匹配，不需要它的完整计数逻辑。
import { ACTION_LIMB_VERBS } from './storyboardRules.js'
import { styleLockChecks } from './styleLockChecks.js'
import { countEmptyTransitionsOverQuota, EMPTY_SHOT_MAX_PER_EPISODE, parseTransition } from './postHooks.js'
// 运镜方向口径（无依赖的叶子模块，不引入循环）：与计划层提示词共用同一张表。
import { CAMERA_MOVEMENT_DIRECTION_FORMS, directionlessCameraMovements } from './cameraMovement.js'

const valueOf = (obj, ...keys) => {
  for (const key of keys) {
    if (obj?.[key] !== undefined && obj?.[key] !== null) return obj[key]
  }
  return undefined
}
const strOf = (obj, ...keys) => String(valueOf(obj, ...keys) ?? '').trim()
const numOf = (obj, ...keys) => Number(valueOf(obj, ...keys)) || 0

const FULL_BODY_TYPES = new Set(['全景', '中全景', '中景', '大远景', '远景', '大全景'])
const CLOSE_FACE_TYPES = new Set(['特写', '大特写', '近景', '中近景'])
const CLOSEUP_TYPES = new Set(['特写', '大特写'])
// 段末镜禁用档（segment-splicing §二：末镜最远不得超出全景——远景档脸不可辨，截帧作下段
// 参考图伤"主角脸一致"）。与 FULL_BODY_TYPES 的差集：全景是合法末镜档。
const END_FAR_TYPES = new Set(['远景', '大远景', '大全景'])

// 打戏镜内速度四拍词表（近似判据：命中任一即算该拍在场；按 `sd-combat 节奏护栏` 口径精编）
const COMBAT_BEAT_WORDS = {
  起: ['沉肩', '压低重心', '蓄', '绷紧', '屏息', '屈膝', '预备', '重心下压', '后仰', '沉腰', '下沉', '起手', '踏步'],
  爆: ['暴起', '骤然', '猛地', '瞬间', '陡然', '疾掠', '扑上', '冲出', '甩出', '弹射', '暴冲', '暴退', '猛冲'],
  顿: ['顿住', '顿帧', '定格', '凝固', '凝滞', '时停', '静止', '硬直', '骤停'],
  收: ['卸力', '稳住', '侧滑', '滑退', '收势', '滑步', '落地缓冲', '后撤', '站定', '单膝', '踉跄', '急停', '回正', '滑开', '拉开', '重整', '调整', '喘息', '吸气'],
}
// 命中/接触词（判"本镜是否有命中"用）
const CONTACT_WORDS = ['命中', '劈中', '劈在', '劈下', '劈落', '砸中', '撞', '击中', '碰撞', '相击', '砍中', '斩中', '刺中', '着肉', '接触', '格挡', '架住', '弹开', '震退', '中拳', '挨了', '打中']

// 现代书面虚词（台词拟人化引擎 §2.2 A 类表；古装/文言体/官腔段落径直忽略）
const BOOKISH_WORDS = ['是否', '因此', '从而', '鉴于', '予以', '加以', '可否', '何以', '颇为', '甚为', '以及', '然而', '由于', '进行', '兹']
const PAUSE_RE = /[，。！？、；：…—]/

// 并列主体同框句式（H3 H12b）：并列主语会让模型把同一主体的手与脸渲染成两张脸
const SHARED_FRAME_WORDS = ['同框', '同在画面', '一同入画', '一起入画', '并肩入画']
// 元描述（Skill ACT:398 / 平台快照 storyboard-rules.md:686）：写"镜头给到""我们看到"
// 是把镜头运动当成叙述动作在讲，模型照字面理解会把摄影机当主体。规则文本早已进快照、
// 此前零机检——本条就是给"写了没人查"的规则补机器回执。
const META_NARRATION_WORDS = ['镜头给到', '镜头转向', '摄像机给到', '摄像机转向', '我们看到', '画面给到', '镜头对准']
// AIGC 假表演词（机检 C25c）：这些是模型默认的"演情绪"动作，出现即读作假戏
const FAKE_PERFORMANCE_WORDS = [
  '突然瞪眼', '机械微笑', '大幅点头', '频繁摇头', '五官同时用力', '假哭', '眼神乱飘',
  '傻笑', '无意义甩头', '舞台剧式', '张嘴瞪眼', '默认爆哭', '默认吼',
]
// 可见神态/身体细节锚点（台词镜"动作+神态"双挂用的可见侧词表，ACT:156）
// 取"身体部位/生理反应"名词——它们能把情绪落在可见的身体上，而不是形容词直给。
// 可见神态/身体细节词表（机检 QG_DIALOGUE_ACTING_PAIR 判据）。
// 2026-10-21 起由 skillContract.js 引用进生成期契约——"教的和查的"共读同一份，
// 避免规则文本教的词与机检查的词漂移（此前契约不教神态词、机检却按词表查，属单向要求）。
export const VISIBLE_DETAIL_WORDS = [
  '眼眶', '眼角', '眼尾', '睫毛', '眼神', '眉头', '眉梢', '嘴角', '嘴唇', '唇角',
  '鼻尖', '喉结', '太阳穴', '额头', '下巴', '肩膀', '肩线', '后背', '手指', '指节',
  '手背', '手心', '脚尖', '呼吸', '鼻息', '胸口', '指甲', '掌纹', '颧骨',
  // 补常用人类部位词（2026-10-23 误报面实证）：原表只收 29 个偏"特写级"的词，
  // 实际分镜大量写"眼睛/眼睑/眉毛/嘴/脸颊/泪水/汗/颤抖"这些同样可见的
  // 部位与生理反应——它们一律不认 → 该码 69 命中里 35 条是这类假阴性。
  '眼睛', '眼球', '眼珠', '眼睑', '眼皮', '眉毛', '嘴', '脸颊', '面颊', '脸',
  '泪水', '眼泪', '汗', '颤抖', '肌肉', '喉咙', '鼻翼',
  // 视线类：静默/疏离型情绪的外化就是"视线固定/目光不移"，与"眼神"同义
  '视线', '目光',
  // 拳头：愤怒/紧张/压抑最通用的外化部位（"握紧拳头"）
  '拳头',
]
// 动物/拟人角色的可见情绪外化部位（2026-10-23 误报面实证：69 命中里 33 条是动物角色镜——
// 拟人剧的主角没有眼眶/指节/喉结，情绪靠耳朵/尾巴/毛发/口鼻/爪掌外化。
// 用人类词表卡动物 = 全镜必报的系统性误报。判据改为"人形词 ∪ 动物词"。
// 部位词不收单字（耳/毛/掌）：会误伤人物剧的"耳语/毛衣/手掌"。
export const ANIMAL_DETAIL_WORDS = [
  '耳朵', '尾巴', '毛发', '口鼻', '鼻子', '爪', '爪子', '前爪', '后爪',
  '肉垫', '牙齿', '獠牙', '鬃毛', '羽毛', '翅膀', '蹄', '犄角', '鳞片',
]
// 动物种类线索（只收不易出现在环境/常用词里的强动物词：
// "马/鱼/鸟/牛" 会命中"马路/鱼缸/鸟鸣/牛仔"→ 人物剧误开动物词表）
const ANIMAL_SPECIES_WORDS = [
  '熊', '狼', '狐狸', '狐', '鹿', '鹰', '蛇', '虎', '豹', '兔',
  '猫', '狗', '鼠', '龙', '兽', '象', '猴', '狮', '熊猫',
]
// 资产特征候选词（2026-12-18）：只在「本镜角色的资产描述里也出现了这个词」时才生效，
// 所以可以收单字部位和通用短肢词，不会误伤人物剧的「耳语/毛衣」。
export const EMOTION_FEATURE_LEXICON = [
  ...new Set([...VISIBLE_DETAIL_WORDS, ...ANIMAL_DETAIL_WORDS, '眼', '腮红', '上肢', '小短手', '舌头']),
]

// 动物主体判定：本镜涉及动物/拟人角色时才启用动物词表。
// 否则人物剧里"毛巾/毛笔/羽毛笔"这类词会被当成神态 → 假阴性（该报不报）。
// 判据是通用事实（本镜的动物种类名或动物部位词），不含任何具体角色名——
// 换剧本后按本镜内容自动判定，不需要改代码。
const ANIMAL_SUBJECT_RE = new RegExp(
  `(${[...ANIMAL_SPECIES_WORDS, ...ANIMAL_DETAIL_WORDS].join('|')})`
)

// 身体状态/形变外化词（2026-10-23 误报面实证补）
// 为什么需要第二组词：只认"部位名词"卡不住两类正常写法——
//   ① 拟物/抽象角色（团子、精灵、机关人）没有标准身体部位，情绪靠整体形变外化；
//   ② 静默型情绪（冷漠/凝固/决绝/克制）的表演就是"不动"——要它写眼眶/指节是自相矛盾，
//      "纹丝不动""没有眨眼""呼吸放轻"才是它正确的外化方式。
// 这些是通用中文状态词，不绑定任何具体角色/剧本。
export const BODY_STATE_WORDS = [
  '颤抖', '发抖', '打颤', '哆嗦', '绷紧', '僵硬', '发软', '一软', '瘫', '蜷缩',
  '弓背', '弓着', '挺直', '塌陷', '塌下', '竖起', '竖立', '压平', '倒竖',
  '埋进', '埋入', '紧扣', '抠着', '抓着', '握住', '攥', '贴伏', '俯低',
  '一动不动', '纹丝不动', '没有眨眼', '不眨眼', '眨眼', '屏息', '屏住呼吸',
  '呼吸急促', '呼吸放轻', '呼吸一滞', '倒吸', '抽气', '喉头', '干咽',
]

// 可见神态/身体细节统一判据（三处消费点共用，口径不得各写一份）
export function hasVisibleDetail(text) {
  const t = String(text || '')
  if (!t) return false
  if (VISIBLE_DETAIL_WORDS.some((w) => t.includes(w))) return true
  if (ANIMAL_SUBJECT_RE.test(t) && ANIMAL_DETAIL_WORDS.some((w) => t.includes(w))) return true
  return false
}

// 情绪外化判据（比 hasVisibleDetail 宽一层：部位词 ∪ 身体状态词）
// 只用于 QG_EMOTION_NO_FACIAL_EVIDENCE —— 它问的是"情绪有没有被演出来"，
// 而台词镜双挂（QG_DIALOGUE_ACTING_PAIR）问的是"有没有神态细节"，仍用窄口径。
// assetFeatureWords：本镜角色资产描述里声明过的部位词（取自 EMOTION_FEATURE_LEXICON）。
// 通用人形/动物词表都没认、但该词确是角色外形的一部分（如腮红、上肢）时，同样算已外化。
export function hasEmotionOutlet(text, assetFeatureWords = []) {
  const t = String(text || '')
  if (!t) return false
  if (hasVisibleDetail(t)) return true
  if (BODY_STATE_WORDS.some((w) => t.includes(w))) return true
  return assetFeatureWords.some((w) => t.includes(w))
}
// 悬空指示代词（H3 H12c）：指示词+身体部位 且前面没有归属字（她/他/其/它/@角色名）
const DANGLING_RE = /(这只|那只|这张|那张)(手|脸|脚|臂|腿|眼|耳|爪|尾)/g
// 软化预算词表（scene-space-adaptation.md:78「grain、halation、物理雾、diffusion、
// bloom、painterly softness 不能同时在同一镜头里全开，最多保留两种」）。
// grain/halation 有 colorLighting 结构化字段，不在此表；其余四项只能从文本认词，
// 因此取词偏保守——只认明确指向该手段的名词，避免"光晕"这类跨概念词误伤。
const SOFTEN_WORDS = [
  ['物理雾', /(?:薄雾|雾气|水汽|烟雾|蒸汽|烟尘|氤氲)/],
  ['diffusion', /(?:柔光镜|柔焦|漫射|柔化镜|diffusion|soft[-\s]?focus)/i],
  // 不加裸「泛光」：中文里"灰白泛光的冰河"是"泛着光"的动词短语，不是 bloom 后期效果
  //（全库回归实测 ep8 1-10 因此误报一次）。只认明确指向后期泛光的写法。
  ['bloom', /(?:泛光溢出|光晕溢出|辉光|bloom)/i],
  ['painterly', /(?:油画柔化|笔触柔化|手绘柔化|painterly\s+soft)/i],
]

// ── 第三轮对齐 Skill（2026-10-18）词表 ─────────────────────────────────
// C18f 特写装不下：特写承载胸部以下身体词；发力链豁免（命中词紧前 4 字为发力动词时
// 是动作链不是构图越界——「拧腰/蹬地/送肩」，Skill 2026-10-12 修复口径同表）
const CLOSEUP_BODY_OVERFLOW_WORDS = ['下半身', '全身', '胸', '腰', '腹', '臀', '腿', '膝', '脚', '鞋']
// C25d 特写大动作禁词（镜头越紧动得越少）
const CLOSEUP_BIG_ACTION_WORDS = ['挥臂', '跨步', '五官扭曲', '咆哮大吼', '咆哮', '大吼']
const EXERTION_VERBS = ['拧', '蹬', '转', '挺', '沉', '送', '折', '弓', '弹']
// C18f 近景/中近景承载全身类
const MID_SHOT_FULLBODY_WORDS = ['全身', '完整站位', '整个人']
const MID_SHOT_TYPES = new Set(['近景', '中近景'])
// C20k 局部镜排画内台词：特写景别 + 聚焦动词 + 局部词（嘴不在画内）
const LOCAL_FOCUS_RE = /收在|聚焦|落在|锁定|对准/
const LOCAL_PART_RE = /手|指|掌|拳|剑|伞|杯|碗|信|手机|道具/
// C20f 单人镜点名画外他角：视线动词后 8 字窗口内出现本镜之外的角色名
const GAZE_AT_RE = /看向|扫过|对视|望向|盯着|凝视/
// C20c 抽象形态词（未改可命名具象形态）
const ABSTRACT_FORM_WORDS = ['成线', '成串', '如注', '轻蜷']
// C18i 无动机运镜词（Skill 为 FAIL 级；平台统一 WARN 只报不改）
const UNMOTIVATED_CAMERA_WORDS = ['无动机', '毫无动机', '没有动机', '无理由晃动', '乱晃', '胡乱晃动', '随机甩', '胡乱甩', '疯狂甩动', '乱切']
// C20l 快慢时间悖论：短镜内「爆发撞击」与「缓缓收束」并存（3s 镜塞 6 阶段必糊）
const FAST_IMPACT_RE = /轰然|撞上|爆开|爆裂|炸开/
const SLOW_SETTLE_RE = /缓缓落定|收剑归鞘|缓缓熄灭|缓缓消散|徐徐落定|慢慢落定|缓缓落下/
// C20g 短镜多重视线切换（2~4s 内多次转头/扫视 → 眼神看镜头或人物分裂）
const GAZE_SWITCH_RE = /依次扫过|随即转回|转而看向|又看向|再看向|最后落回/
// C28b 语气词表（啊/吧/呢/嘛…句尾助词；对话段 ≥40 字零语气词 = 机械化指纹）
const PARTICLE_RE = /[啊吧呢嘛呗啦呀哦咯嗯唉哎嘿哟]/

// ── 第 1/2 批（2026-10-18）：节奏统计 + 词表机检 ────────────────────────
// A10 日景冷光禁词（lighting-and-antifake.md:16）：日景/白天严禁「冷白光/冰冷蓝光/刺眼冷光」，
// 需肃杀氛围时转译为「低饱和影调+青灰漫射阴影+自然明暗阶梯+逆光轮廓」。
const DAYLIGHT_COLD_WORDS = ['冷白光', '冰冷蓝光', '刺眼冷光']
const DAY_MARKERS = ['白天', '日景', '日光', '正午', '清晨', '晨光', '午后', '阳光', '晴']
// A10 光比四档（lighting-and-antifake.md:59-62）：只许 1:2 / 1:4 / 1:8 / 1:16；
// 禁「强反差/弱反差」这类不可执行形容词。
const LIGHT_RATIO_RE = /光比[^。；，\n]{0,8}?1\s*[:：]\s*(\d+)/
const LIGHT_RATIO_ALLOWED = new Set([2, 4, 8, 16])
const LIGHT_RATIO_BAD_WORDS = ['强反差', '弱反差', '大反差', '小反差', '高反差', '低反差']
// A11 微观工程参数禁输出（combat-iron-laws.md:190 铁律19）：厘米/mm、m/s、Bloom 值、
// 径向形变%/鱼眼%/震屏%、f 值光圈、「距主体 X 米」。宏观叙事尺度（宽达上百米/占画幅七成）
// 不在禁列——故「米」只在「距…N米」句式里判，避免误伤宏大量级。
const MICRO_PARAM_RES = [
  /\d+(?:\.\d+)?\s*(?:cm|CM|厘米|mm|MM|毫米)/,
  /\d+(?:\.\d+)?\s*(?:m\/s|米\/秒|米每秒)/i,
  /Bloom\s*(?:值|强度|比例)?\s*\d+/i,
  /(?:径向形变|鱼眼|震屏)\s*(?:强度|幅度|值)?\s*\d+\s*%/,
  /\bf\s*\/\s*\d+(?:\.\d+)?/i,
  /f\s*值\s*(?:为|是|=)?\s*\d+(?:\.\d+)?/i,
  /距(?:离)?[^，。；\n]{0,6}?\d+(?:\.\d+)?\s*(?:米|m\b)/,
]
// A12a 空泛情绪结果词（facs-micro-expression.md:13）：禁「开心/难过/邪魅」这类结果词，
// 写哪块肌肉做什么可见动作。判据取「情绪词 + 表演副词/结果搭配」（开心地/邪魅一笑/难过的表情），
// 纯情绪语境词（「愤怒地说」也算结果词直给）一并命中；不判单独出现的情绪名词（可能只是剧情说明）。
const EMOTION_RESULT_RE = /(开心|难过|伤心|悲伤|愤怒|生气|害怕|恐惧|惊讶|厌恶|轻蔑|邪魅|凶狠|温柔|冷漠|兴奋|紧张|尴尬|委屈)(地|着|得|的表情|的神情|的神色|一笑|的笑|起来|地看着|地说|地笑)/
// C3 FACS 内部行话禁泄漏（facs-emotion-recipes.md:4）：AU 编号与〔痕/显/强〕强度档
// 只许进内部 cue 表，禁止原样抄进投喂提示词（模型不认识 AU12，只会当噪声）。
const FACS_AU_RE = /\bAU\s?\d{1,2}\b/i
const FACS_INTENSITY_RE = /〔[痕显强]〕/
// F4 画幅构图词黑白名单（aspect-ratio-adaptation.md:54-55 强约束 1/2）：
// 16:9 项目禁竖屏构图词（垂直安全区/冲镜特写/上下叠压）；9:16 项目禁横屏构图词。
const PORTRAIT_COMP_WORDS = ['垂直安全区', '冲镜特写', '上下叠压']
const LANDSCAPE_COMP_WORDS = ['宽幅', '横贯', '横向铺展', '横幅构图', '左右对称对峙', '超宽全景', '横向安全区']

// ── 第 3 批（2026-10-18）：光色域 ────────────────────────────────────
// E8 布光三件（lighting-and-antifake.md §三）：任何一场戏先落「主光+辅光+轮廓光」，
// 三者齐备才算写明照明。判据：本场只要写了照明词（主光/光比/侧光/逆光…），
// 就必须三件齐备，缺项报出——没有照明词的空场不判（还没写到照明，不是漏三件）。
const LIGHTING_KEY_RE = /主光|辅光|轮廓光|光比|侧光|逆光|底光|顶光|伦勃朗|布光|打光/
const LIGHT_THREE = [
  ['主光', /主光/],
  ['辅光', /辅光|补光/],
  ['轮廓光', /轮廓光|边缘光/],
]
// E9 空气介质 ≤2 层（director-param-library.md 段 8「空气与介质」；潮湿类 ≤1 层）。
// 按"介质族"去重计数（雨丝/暴雨同属雨族，不重复计层）。
const MEDIA_FAMILIES = [
  { name: '雨', re: /雨/ },
  { name: '雪', re: /雪/ },
  { name: '雾', re: /雾(?!霾)/ },
  { name: '烟', re: /烟/ },
  { name: '尘', re: /尘/ },
  { name: '水汽', re: /水汽|水雾|蒸汽|湿气/ },
  { name: '落叶', re: /落叶|飞叶/ },
  { name: '飞絮', re: /飞絮|柳絮|飘絮/ },
  { name: '火星', re: /火星|火屑/ },
  { name: '风沙', re: /风沙|沙尘/ },
]
const MEDIA_WET_FAMILIES = new Set(['雨', '水汽'])

// ── 第 4 批（2026-10-18）：镜头语言 ──────────────────────────────────
// A5 特写「禁给 4 类」（short-drama-camera-system.md:57-62）中可机检的两类：
// ①开场定场镜禁特写；②无明确情绪/信息任务的特写（凑数镜）。另两类（同情绪第 3 个特写、
// 空间级事件特写）缺可靠事实源，不硬做（见清单文档"部分实现"注记）。
// A6 30° 规则（shot-economy-and-acting.md §八）：同主体相邻镜机位角度差 ≥30°，
// 景别变化 ≥2 级可弥补。角度按枚举映射成度数，未知角度（过肩等）不判防误报。
const ANGLE_DEG = new Map([['正面', 0], ['侧45度', 45], ['侧面', 90], ['背面', 180]])
// A6b 景别跳跃（同文件 §八）：相邻镜景别差 >3 级必须有过波手段。
// 阶梯与 validator SHOT_SIZE_LADDER 同口径（5 档）。
const SIZE_LADDER = new Map([
  ['大远景', 0], ['远景', 0], ['大全景', 0],
  ['全景', 1], ['中全景', 1],
  ['中景', 2], ['中近景', 2],
  ['近景', 3],
  ['特写', 4], ['大特写', 4],
])
// 段缝/相邻镜「过渡手段豁免」词表（A5 单点收口 2026-11-18）：validator QG_SEAM_SIZE_JUMP
// 与本文件 QG_SIZE_JUMP_ADJACENT 此前各维护一份（6 词 vs 10 词），同一过渡手段两侧结论
// 不同。自此单点定义、validator 引用本表；补词只改这里。
export const SEAM_TRANSITION_WORDS = ['遮挡', '甩镜', '运动模糊', '叠化', '黑场', '闪白', '音桥', '视桥', '动作匹配', '视线匹配']
// E10 道具物理（model-adapters.md:195 死律5 / C20i）：禁跨车窗·狭缝递长物；
// 可开合道具必须锁固定开合态。
const CROSS_WINDOW_RE = /车窗|窗缝|门缝|栅栏|铁窗|狭缝|窗框/
const PASS_THROUGH_RE = /递|塞过去|塞进|穿过|探进|伸进/
const OPEN_CLOSE_PROP_RE = /伞|折扇|扇子|团扇/
const OPEN_CLOSE_STATE_RE = /撑开|收起|收拢|合拢|张开|打开|合上|半开|甩开|折起|合起/

// ── 门窗与低重心姿态（2026-12-16）：三条均来自 H3 真机复盘的穿帮/卡死动作。此前中文态
// 只覆盖「狭缝递物」，人物穿门洞、画外敲门进正文、全蹲叠低机位在分镜页完全看不到。
// 全部 WARN、只报不拦；词表只收语言层通用词，不收任何剧集专属词。
// 分句扫描：同一个逗号/句号分句内同时出现动作词与处所词才算，跨分句不串判；
// 唯一例外是「推开门，走了出去」——开门与进出天然被逗号隔开，这一句型按整镜跨逗号匹配。
const CLAUSE_SPLIT_RE = /[，。；,;！？!?\n]/
// E10-c 人物穿门洞/窗洞：人越过门框线，H3 会把人物渲染成半透明融化。
// 「里屋/里间/门内」尾词本身即指穿门，免前置；「里侧/屋内」有歧义（进到某物里侧），
// 只在整镜出现门窗词（OPENING_RE）时才判。「门厅/门廊」是空间不是开口，
// 「镜头/画面/人群」类宾语不是开口，均排除。
const OPENING_RE = /门(?!诊|牙|票|类|店|厅|廊)|窗|帘/
const DOORWAY_CROSS_RE = [
  /[穿钻挤跨迈翻越]过[^，。；,;]{0,3}(?:门(?!诊|牙|票|类|店|厅|廊)|窗|帘|门槛)/,
  /(?:夺门|破门|推门|穿门)(?:而|后)?(?:出|入|进|逃)|闪身而(?:出|入)/,
  /[走跑冲跨迈夺挤钻]出[^，。；,;]{0,3}(?:门(?!诊|牙|票|类|店|厅|廊)|窗)/,
  /(?:进|入)(?:到|了)?[^，。；,;]{0,6}(?:里屋|里间|门内|门里|门中)/,
  /(?:转身|起身|侧身|迈步|抬脚|快步|径直|大步|匆匆|慌忙|跟着)[^，。；,;]{0,3}出门/,
]
// 开门后进出（跨逗号）：「推开门，走了出去」。开门与进出之间不许出现句号级断句。
const DOOR_OPEN_THEN_PASS_RE = /(?:推开|拉开|打开|掀开|推|拉|掀|开)[^，。；,;]{0,2}门(?!诊|牙|票|类|店|厅|廊)[^。；;]{0,8}?(?:走|迈|跨|挤|闪|跟|侧身)[^，。；,;]{0,3}(?:出去|进去)/
const DOORWAY_CROSS_GATED_RE = [
  /(?:跟|随|走|跑|冲|挤|钻|闪)[^，。；,;]{0,3}(?:进|入)(?:到|了)?[^，。；,;]{0,6}(?:里侧|内侧|之内|屋内|房内)/,
]
const CROSS_NOISE_RE = /镜头|画面|人群/
// E10-d 画外敲门进画面正文：H3 把「敲」绑给画面里唯一的角色——屋内人自己敲自己家的门。
const KNOCK_RE = /敲(?:门|着门|了敲门)|叩门|拍门|砸门|擂门/
const OFFSCREEN_SOURCE_RE = /传来|响起|传出|有人|门外|房外|屋外|走廊|隔壁|窗外|画外/
// E10-e 全蹲/跪姿叠低机位：低重心姿态从低角度拍，H3 实测卡在生成阶段或成片冻帧。
// 半蹲、单膝跪不在高风险姿态内；仰角取值同计划层 cameraElevation 枚举（微仰/仰拍/大仰角）。
// 「四足着地蹲」是四足动物的日常坐姿，不是双腿折叠的全蹲，同一分句出现「四足」即跳过。
const SQUAT_KNEEL_RE = /(?<!半)蹲|(?<!单膝)跪/
const QUADRUPED_RE = /四足/
const LOW_ANGLE_ELEVATIONS = new Set(['微仰', '仰拍', '大仰角'])

function crossClauseHit(clauses, res) {
  for (const clause of clauses) {
    for (const re of res) {
      const m = clause.match(re)
      if (m && !CROSS_NOISE_RE.test(m[0])) return m[0]
    }
  }
  return null
}
/** 人物穿门洞/窗洞的命中片段；无命中返回 null。 */
function doorwayCrossOf(text) {
  const raw = String(text)
  const clauses = raw.split(CLAUSE_SPLIT_RE)
  return crossClauseHit(clauses, DOORWAY_CROSS_RE)
    || raw.match(DOOR_OPEN_THEN_PASS_RE)?.[0]
    || (OPENING_RE.test(raw) ? crossClauseHit(clauses, DOORWAY_CROSS_GATED_RE) : null)
}
/** 画外敲门等声源动作写进画面正文的命中片段；无命中返回 null。 */
function offscreenKnockOf(text) {
  for (const clause of String(text).split(CLAUSE_SPLIT_RE)) {
    if (KNOCK_RE.test(clause) && OFFSCREEN_SOURCE_RE.test(clause)) return clause.match(KNOCK_RE)[0]
  }
  return null
}
/** 全蹲/跪姿叠低机位的命中姿态词；无命中返回 null。 */
function squatLowAngleOf(text, shot) {
  if (!LOW_ANGLE_ELEVATIONS.has(strOf(shot, 'cameraElevation', 'camera_elevation'))) return null
  for (const clause of String(text).split(CLAUSE_SPLIT_RE)) {
    if (QUADRUPED_RE.test(clause)) continue
    const m = clause.match(SQUAT_KNEEL_RE)
    if (m) return m[0]
  }
  return null
}

// ── B 类打戏（2026-10-18）────────────────────────────────────────────
// B1 IAU 上限（combat-iron-laws.md:276-277 / combat-rhythm §1.2）：3s 镜 ≤2 个独立动作单元；
// 肉搏对拆戏型取严，机枪对招/连招/大场面/远程可放宽（消息内注明）。
// B2a C30e 长时相持状态动词（combat-iron-laws.md:419 铁律47③）：模型会把状态词解析成
// 数秒静止姿态——「双手架刀发呆互推」的直接成因。
const COMBAT_HOLD_STATE_WORDS = ['双手横架死封', '对撞定格', '持续相持', '推刀', '脸贴脸对视', '架刀对推', '僵持']
// B2b C30i 中全景禁 90° 正侧拍（machine-check-manual.md C30i）：中景/全景正侧拍丢空间关系。
const SIDE_ANGLE_SHOT_TYPES = new Set(['中景', '中全景', '全景'])
// B3 减速器配额（combat-intensity-guardrails.md:54）：黑白闪/定格帧/慢镜，15s 片各 ≤1。
const COMBAT_DECEL = [
  { name: '黑白闪', words: ['黑白闪', '闪黑', '闪白'] },
  { name: '定格帧', words: ['定格帧', '顿帧', '定格'] },
  { name: '慢镜', words: ['慢镜', '升格', '慢动作'] },
]
// B4 站等判据（multi-opponent-rules.md:67,158）：任一角色连续 ≥1s 既无位移也无受力 → P0。
// 机检近似：出现「原地/站立/旁观/等待/不动」且全镜无任何位移/受力动词。
const COMBAT_STAND_WAIT_WORDS = ['原地', '站立', '站着', '旁观', '等待', '不动', '僵立', '纹丝不动']
const COMBAT_FORCE_WORDS = ['冲', '掠', '滑步', '后撤', '暴退', '退', '闪避', '躲', '跃', '扑', '劈', '斩', '刺', '踢', '拳', '撞', '翻滚', '转身', '腾空', '俯冲', '格挡', '架住', '弹开', '震退', '击']
// B5 特效禁词（combat-iron-laws.md:362 铁律38）：打斗分镜默认禁一切光效/能量形态。
// 「光刃」不在禁词表（2026-11-10 对齐快照）：combat-rules.md §5.1 态二·脱体态必写
// 「半透明[材质]斩击光刃」（实体刃，明写"不是火焰不是光柱"）——md 是打斗域唯一权威。
// 仅当用户点名法术/发光的任务才解禁——平台无该开关，故一律 WARN 提示人工判断。
const COMBAT_VFX_BAN_WORDS = ['光柱', '能量柱', '发光武器', '通体发光', '气场光环', '七彩流光', '能量光环', '光效']
// B5b 尺度四件套（machine-check-manual.md C30a / 铁律19）：大招/法术类镜一句话内四样齐全，
// 缺一即废句。四维：画框分数占比 / 宏观量级 / 参照物 / 人物位置占比。
// C30f 假攻击（core-combat-laws.md §二·2 / short-drama-director SKILL.md:437）：
// 对手出招严禁写「被主角轻松闪过/仅划开衣服白痕」，必须有明确受力回执
//（手臂骨骼震颤/双膝跪地/滑退十米/撞裂山体）。判据：假闪避词 + 无受力回执词。
const COMBAT_FAKE_DODGE_RE = /轻松闪过|轻易闪过|轻松避开|轻易避开|仅划开|只划破|划开衣服|擦身而过|堪堪避过/
const COMBAT_RECEIPT_WORDS = ['震颤', '跪地', '滑退', '滑行', '撞裂', '撞塌', '撞碎', '凹陷', '弓身', '闷哼', '踉跄', '吐血', '溢血', '崩碎', '骨折', '脱臼', '震退', '砸嵌', '气血翻涌', '单膝']
// A5c 同一情绪连续第 3 个特写（short-drama-camera-system.md:61）：情绪重复＝废镜。
const EMOTION_WORDS = ['开心', '笑', '难过', '悲', '哭', '愤怒', '怒', '恨', '害怕', '恐惧', '惊恐', '惊讶', '震惊', '厌恶', '轻蔑', '冷笑', '邪魅', '狠', '温柔', '冷漠', '兴奋', '紧张', '尴尬', '委屈', '决绝']
// A5d 特写承载空间级事件（C18d / short-drama-camera-system.md:60）：
// 特写装不下房顶/屋子/门口/全景级事件。
const SPACE_EVENT_RE = /房顶|屋顶|屋子|房间|门口|院子|街道|广场|走廊|整条|整间|全景|屋内|室内全貌/
// ── 押后项补做（2026-10-18）─────────────────────────────────────────
// A7 台词格式白名单（six-stage-pipeline.md:320-337）：平台台词是结构化 JSON，用户
// 手写「角色名：台词」把说话人塞进正文 = 旧自由文本格式泄漏 → 应改为 speaker 字段。
const LEGACY_SPEAKER_RE = /^\s*[\u4e00-\u9fa5A-Za-z0-9@]{1,10}\s*[：:]/
// C2 画外通道标记（vo-os-weaving.md:53-73）：正文里写（O.S.）/（V.O.）/（画外音）/
// （内心独白）= 通道塞在文本里，应改用 dialogue JSON 的 offscreen/voiceover 布尔。
const CHANNEL_MARKER_RE = /[（(]\s*(?:O\.?\s?S\.?|V\.?\s?O\.?|画外音?|内心独白|旁白)\s*[）)]|^\s*(?:旁白|画外音|内心独白)\s*[：:]/
// C5 资产状态偏离（machine-check-manual.md C29）：镜行出现「脱离动词 + 角色锁定项名词」
// 且本段无偏离声明 → 参考图与剧情状态叠加渲染（头盔双现病的根因）。
// 锁定项 = 角色描述/服装列里出现的服饰配饰名词。
const CLOTHING_ITEM_WORDS = ['围巾', '领巾', '帽子', '头盔', '外套', '大衣', '斗篷', '披风', '护腕', '腰带', '背包', '书包', '眼镜', '耳环', '项链', '手套', '发带', '鞋', '靴', '面具', '披挂', '铠甲', '护甲']
const DEVIATION_VERBS = ['摘下', '脱下', '脱掉', '扯下', '解下', '取下', '扔出', '丢掉', '甩开', '掉落', '掉落在地', '除去']
const DEVIATION_DECLARATION = ['偏离', '以本段为准', '覆盖角色参考图', '更换', '改装', '破损后', '此后不再']
// C1 台词完整性：剧本「」台词逐句对分镜台词做 4-gram 覆盖率
//（sd-feed-engine/scripts/script_feed_diff.py:54-124 同口径：<0.5 缺失，0.5~0.85 部分改动）。
const CJK_KEEP_RE = /[^\u4e00-\u9fa5A-Za-z0-9]/g
function ngramCoverage(line, pool, n = 4) {
  const a = String(line || '').replace(CJK_KEEP_RE, '')
  const b = String(pool || '').replace(CJK_KEEP_RE, '')
  if (!a) return 1
  if (a.length < n) return b.includes(a) ? 1 : 0
  let hit = 0
  let total = 0
  for (let i = 0; i + n <= a.length; i++) {
    total += 1
    if (b.includes(a.slice(i, i + n))) hit += 1
  }
  return total ? hit / total : 1
}
const COMBAT_ULT_RE = /大招|法术|冲击波|法相|巨刃|天坑|能量体|剑阵|法阵/
const SCALE_QUAD = [
  ['画框分数占比', /占画面|画幅|半幅|铺满|七成|八成|九成|分之一/],
  ['宏观量级', /百米|公里|数里|数丈|丈|层楼|米高|上天|齐天/],
  ['参照物', /比人|比建筑|比山|比天地|参照|如山|山岳|城楼|云海|残柱|巨浪/],
  ['人物位置', /微尘|光点|千分之一|人物仅|仅占|只剩/],
]

const spokenLen = (t) => String(t || '').replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '').length

// 重技法名额（Skill 机检 C18l / CAM:301-311；平台快照 decision-rules.md:71 已有同名规则文本）
// 语义：这些手法每一个都在对观众喊"这里很厉害"，全片滥用会廉价化——用票数限住，
// 逼它们只落在真正的情绪顶点。计数单位 = 镜（一个镜头用一次），不是秒。
// match 说明从哪个字段取：movement = cameraMovement 自由文本，angle/elevation = 枚举字段。
const TECHNIQUE_QUOTAS = [
  { label: '荷兰角', match: 'movement', words: ['荷兰角'], perEpisode: 1 },
  { label: '大仰角', match: 'elevation', words: ['大仰角'], perEpisode: 3, perScene: 2 },
  { label: '大俯角', match: 'elevation', words: ['大俯角'], perEpisode: 3, perScene: 2 },
  { label: '滑动变焦', match: 'movement', words: ['滑动变焦'], perEpisode: 1 },
  { label: '环绕', match: 'movement', words: ['环绕', '弧形'], perEpisode: 3, perScene: 1 },
  { label: '鱼眼', match: 'movement', words: ['鱼眼'], perEpisode: 2 },
  { label: '升降', match: 'movement', words: ['升降'], perEpisode: 2, perScene: 1 },
  { label: '摇臂', match: 'movement', words: ['摇臂'], perEpisode: 2 },
  { label: 'POV 主观视角', match: 'angle', words: ['主观'], perEpisode: 3, perScene: 1 },
  { label: '剧烈晃动', match: 'movement', words: ['剧烈晃动', '强烈晃动'], perEpisode: 3 },
  { label: 'Snorricam', match: 'movement', words: ['snorricam', '背负式'], perEpisode: 1 },
]

// 取该技法在本镜是否出现（枚举字段直接比对；自由文本按词表包含，英文词忽略大小写）
function techniqueHit(shot, entry) {
  if (entry.match === 'angle') return entry.words.some((w) => strOf(shot, 'cameraAngle', 'camera_angle') === w)
  if (entry.match === 'elevation') return entry.words.some((w) => strOf(shot, 'cameraElevation', 'camera_elevation') === w)
  const mv = strOf(shot, 'cameraMovement', 'camera_movement').toLowerCase()
  if (!mv) return false
  return entry.words.some((w) => mv.includes(w.toLowerCase()))
}

function techniqueQuotaWarnings(scenes) {
  const out = []
  for (const entry of TECHNIQUE_QUOTAS) {
    let total = 0
    const perScene = []
    for (const scene of scenes) {
      const list = Array.isArray(scene?.shots) ? scene.shots : []
      const n = list.reduce((acc, s) => acc + (techniqueHit(s, entry) ? 1 : 0), 0)
      perScene.push({ scene, n })
      total += n
    }
    if (entry.perEpisode && total > entry.perEpisode) {
      out.push({
        code: 'QG_TECHNIQUE_QUOTA',
        message: `全集共用 ${total} 次「${entry.label}」（名额 ${entry.perEpisode} 次/集）——重技法是稀缺资源，每次使用都要有对应情绪节点买单；请删减或改回普通机位，把名额留给真正的情绪顶点。打戏段技法密度可适度放宽`,
        shotNumber: '',
      })
    }
    if (entry.perScene) {
      for (const { scene, n } of perScene) {
        if (n <= entry.perScene) continue
        const label = String(valueOf(scene, 'sceneNumber', 'scene_number', 'title') || '').trim()
        out.push({
          code: 'QG_TECHNIQUE_QUOTA',
          message: `第 ${label || '?'} 场用了 ${n} 次「${entry.label}」（单场名额 ${entry.perScene} 次）——同一手法单场密集连用会显刻意，请分散到别场或改用普通机位`,
          shotNumber: '',
        })
      }
    }
  }
  return out
}

// D 锁③ 空镜过渡配额（单集 ≤3 处，Skill segment-splicing §三）：
// 空镜是稀缺资源，过多会让节奏散。前 max 个合规，超出才告警。
// 注意：跨场统计，不按场独立算（与重技法名额同哲学）。
function emptyTransitionQuotaWarnings(scenes) {
  const allShots = []
  for (const scene of scenes || []) {
    const list = Array.isArray(scene?.shots) ? scene.shots : []
    for (const s of list) allShots.push(s)
  }
  if (!allShots.length) return []
  const over = countEmptyTransitionsOverQuota(allShots, EMPTY_SHOT_MAX_PER_EPISODE)
  return over.map((h) => ({
    code: 'QG_EMPTY_TRANSITION_OVER_QUOTA',
    message: `第 ${h.shotNumber || '?'} 镜「${h.technique}」是本集第 ${h.count} 处空镜过渡（名额 ${h.max} 次/集）——空镜是稀缺资源，过多会让节奏散；把第 ${h.count - h.max} 处之后的空镜改为 align/swallow/hardCut 或合并到剧情段内`,
    shotNumber: h.shotNumber || '',
  }))
}

function isCombatShot(shot) {
  const flag = valueOf(shot, 'isCombat', 'is_combat')
  if (flag === true || flag === 1) return true
  if (flag === false || flag === 0) return false
  try { return classifyShotCombat(shot) } catch { return false }
}

function dialogueLines(shot) {
  let d = null
  try { d = parseDialogue(valueOf(shot, 'dialogue')) } catch { d = null }
  if (!Array.isArray(d)) return []
  return d
    .map((l) => ({
      text: String(valueOf(l, 'text', 'line', 'content') || ''),
      speaker: String(valueOf(l, 'character', 'speaker', 'name') || '').trim(),
      offscreen: l.offscreen === true || l.offscreen === 1,
      voiceover: l.voiceover === true || l.voiceover === 1,
    }))
    .filter((l) => l.text.trim())
}

function hasCharacterAnchor(shot) {
  const chars = valueOf(shot, 'characters')
  if (Array.isArray(chars) && chars.filter(Boolean).length) return true
  return /@[\u4e00-\u9fa5A-Za-z0-9]/.test(strOf(shot, 'description'))
}

// 本镜角色名（去 @ 前缀；characters 列可能是数组或 JSON 串）
function shotCharNames(shot) {
  const raw = valueOf(shot, 'characters')
  let arr = []
  if (Array.isArray(raw)) arr = raw
  else if (typeof raw === 'string' && raw.trim()) {
    try { const v = JSON.parse(raw); if (Array.isArray(v)) arr = v } catch { arr = [] }
  }
  return arr.map((x) => String(x || '').trim().replace(/^@/, '')).filter(Boolean)
}

function shotSegments(scene) {
  const segs = Array.isArray(scene?.segments) ? scene.segments.filter((s) => Array.isArray(s?.shots)) : []
  if (segs.length) return segs
  const shots = Array.isArray(scene?.shots) ? scene.shots : []
  // 扫描/存量路径补充（2026-10-17，G7/G8 需要）：镜行带 segment_id 时按段分组，
  // 与 validator buildSegmentGroups 同口径，使段级护栏在生成/扫描两路径一致；
  // 无段信息退回整场一组（旧拍平数据）。
  const bySeg = new Map()
  for (const s of shots) {
    const sid = valueOf(s, 'segmentId', 'segment_id')
    if (sid === undefined || sid === null || sid === '') continue
    const k = String(sid)
    if (!bySeg.has(k)) bySeg.set(k, [])
    bySeg.get(k).push(s)
  }
  if (bySeg.size) return [...bySeg.values()].map((rows) => ({ shots: rows }))
  return shots.length ? [{ shots }] : []
}

const shotLabel = (shot, i) => String(valueOf(shot, 'shotNumber', 'shot_number') || `${i + 1}`)

// 主入口：对分镜文档（scenes 数组）跑全部量化护栏，返回 warnings 数组（与 pushIssue 同形）。
// options.aspectRatio：项目画幅（如 '16:9 (Widescreen)'），F4 画幅构图词机检用；
// 缺省时 F4 整条跳过（不猜画幅，避免误报）。
// （年代锚/世界锚卡机检 C4/QG_ERA_ANACHRONISM/QG_WORLD_ANCHOR_MISSING 已于 2026-10-23 随
//   四件套整体下线，options.eraAnchor / options.worldAnchor 不再消费。）
export function quantGuardrailWarnings(scenes = [], options = {}) {
  const warnings = []
  // 兜底锚定（2026-10-18）：场景级/段级/集级告警原本 shotNumber 为空，而界面的按镜归组
  // 只读每个镜的 shot_number 键——空串键永远不渲染，等于「机检跑了但没人看得见」
  //（ep32 实测 6/64 条被丢）。现在按层级挂到代表性镜头：场级=本场首镜、段级=本段首镜、
  // 集级=全集首镜；消息正文本来就写明"本场/本段"，锚点只解决可达性，不改语义。
  let sceneAnchor = ''
  let segmentAnchor = ''
  const firstShotOfEpisode = () => {
    for (const sc of scenes) {
      const s = Array.isArray(sc?.shots) ? sc.shots[0] : null
      if (s) return shotLabel(s, 0)
    }
    return ''
  }
  const push = (code, message, shotNumber = '') => {
    const ruleId = ruleIdForCode(code)
    warnings.push({
      code,
      ...(ruleId ? { ruleId } : {}),
      message,
      shotNumber: shotNumber || segmentAnchor || sceneAnchor || firstShotOfEpisode(),
    })
  }
  // F4 画幅判定：优先按 数字:数字 比值，其次按 Portrait/Widescreen 字样。
  const arRaw = String(options.aspectRatio || '')
  const arMatch = arRaw.match(/(\d+)\s*[:：]\s*(\d+)/)
  const isPortraitProject = arMatch ? Number(arMatch[1]) < Number(arMatch[2]) : /portrait/i.test(arRaw)
  const isLandscapeProject = arMatch ? Number(arMatch[1]) > Number(arMatch[2]) : /widescreen|landscape/i.test(arRaw)
  // C5 锁定项表（C29）：角色描述/服装列里出现的服饰配饰名词 = 该角色的锁定项。
  // 角色无描述或描述里没有服饰配饰词 → 不参与判定（不凭空认定"应该有围巾"）。
  const lockItems = new Map()
  // 角色名 → 资产描述里声明过的表演部位词（QG_EMOTION_NO_FACIAL_EVIDENCE 的判据与提示共用）
  const charFeatures = new Map()
  for (const c of (Array.isArray(options.characters) ? options.characters : [])) {
    const cname = String(c?.name || '').trim()
    if (!cname) continue
    const blob = `${c?.description || ''} ${c?.appearance || ''}`
    const items = CLOTHING_ITEM_WORDS.filter((w) => blob.includes(w))
    if (items.length) lockItems.set(cname, items)
    const feats = EMOTION_FEATURE_LEXICON.filter((w) => blob.includes(w))
    if (feats.length) charFeatures.set(cname, feats)
  }

  // 全集角色名册（C20f 用：判断"看向 X"里的 X 是不是本镜之外的人）
  const roster = new Set()
  for (const scene of scenes) {
    for (const s of (Array.isArray(scene?.shots) ? scene.shots : [])) {
      for (const n of shotCharNames(s)) roster.add(n)
    }
  }

  for (const scene of scenes) {
    sceneAnchor = ''
    segmentAnchor = ''
    const segs = shotSegments(scene)
    // 逐镜/全场检查用全量镜列表（优先 scene.shots 拍平镜像）——段分组在扫描路径下
    // 可能丢无 segment_id 的镜，不能让它波及既有逐镜检查的覆盖面。
    const flatShots = Array.isArray(scene?.shots) ? scene.shots : []
    const sceneShots = flatShots.length ? flatShots : segs.flatMap((sg) => sg.shots)
    if (!sceneShots.length) continue
    sceneAnchor = shotLabel(sceneShots[0], 0)

    // ── 物理状态否定措辞 / 运镜-静止冲突（2026-12-27 P2）──────────────────────
    // ① H3 cfg=1 下正向 prompt 里的否定词会被当成目标渲染（写「未持物」反而容易画出手持物；
    //   ep55 镜1-2 分镜写「双手未持物」、成片右手已捏着护片）。
    // ② cameraMovement 声明推/拉/摇/移，正文却写强静止词——模型倾向执行静止、运镜落空
    //   （ep55 镜1-9 声明缓慢推镜、正文「稳立不动/毫无动摇」→ 成片高潮近景 3.58s 几乎定格）。
    sceneShots.forEach((shot, i) => {
      const cam = String(strOf(shot, 'cameraMovement', 'camera_movement') || '')
      const text = [
        String(strOf(shot, 'description') || ''),
        String(strOf(shot, 'actionNote', 'action_note') || ''),
        String(strOf(shot, 'finalFrame', 'final_frame') || ''),
      ].filter(Boolean).join('。')
      const negPhysical = /(?:双手|两手|手中|手)?(?:未|没有|没|无)(?:持物|持|拿|握|携带)(?:物)?|未持物|手中无物|空无一物/.exec(text)
      if (negPhysical) {
        push('QG_PHYSICAL_NEGATION_WORDING',
          `本镜文字写了否定式物理状态「${negPhysical[0]}」——出片模型会把否定词当成要画的东西（写「未持物」反而容易画出手持物）。请改写成正面可验证的物理状态，如「双手空着垂在身侧」「掌心空着张开」「两手拢在袖中」（保持原意，不新增道具）`,
          shotLabel(shot, i))
      }
      const movingCam = /\S/.test(cam) && !/固定|静止/.test(cam) && /(推|拉|摇|移|跟|升降|环绕)/.test(cam)
      const staticHit = /稳立不动|纹丝不动|一动不动|毫无动摇|保持静止|完全静止|站定不动|静止不动|原地不动/.exec(text)
      // 只认「说人/说整幅画面」的静止分句——「水龙头静止不动」这类景物静物描述不算运镜冲突。
      const staticClause = staticHit ? text.slice(Math.max(0, text.lastIndexOf('。', staticHit.index) + 1)).split(/[。；;！？!?]/)[0] : ''
      const names = shotCharNames(shot)
      const isHumanStaticClause = staticHit && (
        names.some((n) => staticClause.includes(n))
        || /她|他|肩|腰|腿|臂|脸|眼|目光|神情|身形|身影|人物|全身|画面|镜头|全程|始终|一直|原地|站立|坐|跪|稳立/.test(staticClause)
      )
      if (movingCam && staticHit && isHumanStaticClause) {
        push('QG_CAMERA_MOVEMENT_STATIC_CONFLICT',
          `运镜声明「${cam}」但文字写了强静止措辞「${staticHit[0]}」——出片模型容易把整镜按静止执行、推拉摇移落空（静态主体＋运动镜头是合法拍法，但需写清镜头运动带来的画面变化）。若确实要运动镜头，把静止词改成带镜头运动感的写法（如「身形稳住，画面随推镜逐渐收紧」）；若整镜静止，把运镜改为「固定」`,
          shotLabel(shot, i))
      }
    })

    // ── 情绪对齐（2026-10-21；2026-11-22 情绪锚点退役后只剩面部证据一条）──────
    // 配套契约 skillContract【情绪基调·硬纪律】②：挂了情绪词就必须用可见部位词演出来。
    // 段内锚点全同检查（QG_EMOTION_FLAT_SEGMENT）随锚点退役整条删除。
    sceneShots.forEach((shot, i) => {
      const et = String(strOf(shot, 'emotionTone', 'emotion_tone') || '').trim()
      if (!et) return
      if (!shotCharNames(shot).length) return // 纯空镜（无人物在场）豁免
      const desc = String(strOf(shot, 'description') || '')
      const assetWords = [...new Set(shotCharNames(shot).flatMap((n) => charFeatures.get(n) || []))]
      if (hasEmotionOutlet(desc, assetWords)) return
      // 动物/拟人角色给对应的外化部位提示（情绪靠耳/尾/毛/口鼻，不是眼眶/指节）
      // 提示按角色「可用的表演手段」给：优先列本镜角色外形里声明过的部位；
      // 资产里认不出部位词时，退回通用人类词 / 动物词提示。
      const outletHint = assetWords.length
        ? `；本镜角色的外形里可用的部位有：${assetWords.join('、')}——从中挑 1-3 个写进 description`
        : '（眼眶/眼角/嘴角/指节/呼吸…）'
      const animalHint = !assetWords.length && ANIMAL_SUBJECT_RE.test(desc)
        ? '；本镜是动物/拟人角色——用耳朵/尾巴/毛发/口鼻/爪掌外化（如「耳朵向后压平」「毛发竖起」）'
        : ''
      push('QG_EMOTION_NO_FACIAL_EVIDENCE',
        `本镜挂了情绪基调「${et}」但画面描述里没有任何可见的面部/身体细节——情绪没有演出来，出片只剩色调没有表演；按契约【情绪基调·硬纪律】②挑 1-3 个部位词写进 description${outletHint}${animalHint}`,
        shotLabel(shot, i))
    })

    // ── ① 打戏镜四拍（逐镜 · 两个核心条件，防连续动作链中段误报）──────
    // 判据（经用例校准 2026-10-16）：
    //   a) 本镜有命中/接触 但没有「顿」拍 → 报（顿拍是"打到了"的唯一视觉证据，绝不放过）；
    //   b) 本镜四拍全缺（零速度层次 = 匀速位移镜）→ 报。
    // 连续动作链的中段（承接上镜、动作未收）允许"收"拍由下镜承担，不单独报。
    sceneShots.forEach((shot, i) => {
      if (!isCombatShot(shot)) return
      const text = `${strOf(shot, 'description')} ${strOf(shot, 'actionNote', 'action_note')}`
      if (!text.trim()) return
      const duration = numOf(shot, 'duration')
      if (duration && duration < 2) return
      const missing = Object.entries(COMBAT_BEAT_WORDS)
        .filter(([, words]) => !words.some((w) => text.includes(w)))
        .map(([beat]) => beat)
      const hasContact = CONTACT_WORDS.some((w) => text.includes(w))
      const hitNoStop = hasContact && missing.includes('顿')
      const zeroLayering = missing.length === 4
      if (hitNoStop) {
        push('QG_COMBAT_BEAT',
          `本镜有命中/接触但缺「顿」拍——命中瞬间必须画面顿住（顿住/凝固/定格 2~3 帧）才是"打到了"的唯一视觉证据；缺顿拍再多动作也读作"在乱动"。大场面（剑阵/法相/对军清场）与术法对轰/远程档可忽略本提示`,
          shotLabel(shot, i))
      } else if (zeroLayering) {
        push('QG_COMBAT_BEAT',
          `本镜无速度层次（起/爆/顿/收四拍全缺，读作匀速位移）——打戏镜应写明 起(蓄力/重心)-爆(骤起)-顿(命中顿住)-收(卸力/稳住) 中的至少一项；若本镜是刻意留白/战局重整，可忽略本提示`,
          shotLabel(shot, i))
      }
    })

    // ── ②③ 打戏景别（场景级：全身下限 + 贴脸连排）──────────
    const combatSeq = sceneShots.map((s, i) => ({ s, i })).filter(({ s }) => isCombatShot(s))
    if (combatSeq.length >= 4) {
      const fullCount = combatSeq.filter(({ s }) => FULL_BODY_TYPES.has(strOf(s, 'shotType', 'shot_type'))).length
      if (fullCount * 2 < combatSeq.length) {
        push('QG_COMBAT_FULLBODY',
          `本场打戏 ${combatSeq.length} 镜中全身档（中景/中全景/全景等）仅 ${fullCount} 镜（参考线：每 2 镜 ≥1 镜全身入画）——贴脸时看不见重心与位移幅度，动作会读作"原地乱动"；机枪对招/贴身缠斗段可放宽`, '')
      }
      let streak = 0
      let worst = 0
      for (const { s } of combatSeq) {
        if (CLOSE_FACE_TYPES.has(strOf(s, 'shotType', 'shot_type'))) { streak += 1; worst = Math.max(worst, streak) } else streak = 0
      }
      if (worst > 2) {
        push('QG_COMBAT_CLOSEUP_STREAK',
          `打戏贴脸档（特写/近景/中近景）连续 ${worst} 镜（通用参考线 ≤2）——R1 写实机枪对招段豁免至 ≤4 镜；请按戏型判断，勿把连排的近景对招硬拉开`, '')
      }
    }

    // ── C21 组 打戏底线三查（场景级；机检 C21a/b/d · Skill 打戏激烈度硬护栏）────
    // 治"花架子打戏"：零接触（隔空挥空）/ 连排站桩（站着发光）/ 构图冻结（三连同签名
    // 剪一起画面卡住）。全 WARN 参考；机检层拿不到题材档位，R1 枪战/狙击/暗杀/追车与
    // R3 远程对轰的放行口径写在消息里由用户判断（与上方打戏判据同款做法）。
    if (combatSeq.length >= 2) {
      const combatBlob = combatSeq
        .map(({ s }) => `${strOf(s, 'description')} ${strOf(s, 'actionNote', 'action_note')}`)
        .join(' ')
      // C21b 零实体接触：全场景打戏镜无任何命中/交击/格挡词。
      if (!CONTACT_WORDS.some((w) => combatBlob.includes(w))) {
        push('QG_COMBAT_NO_CONTACT',
          `本场 ${combatSeq.length} 个打戏镜通篇无任何命中/交击/格挡/受击词——整场读作"隔空挥空"（打戏规则：不得整场零位移零接触）；若本场是枪战/狙击/暗杀/追车或远程术法对轰档（零实体接触是设计），可忽略本提示`, '')
      }
      // C21a 位移缺失：连续 ≥3 镜无任何位移/受力动词。
      let still = 0
      let worstStill = 0
      for (const { s } of combatSeq) {
        const t = `${strOf(s, 'description')} ${strOf(s, 'actionNote', 'action_note')}`
        if (!COMBAT_FORCE_WORDS.some((w) => t.includes(w))) { still += 1; worstStill = Math.max(worstStill, still) }
        else still = 0
      }
      if (worstStill >= 3) {
        push('QG_COMBAT_STILL_STREAK',
          `本场连续 ${worstStill} 个打戏镜无任何位移/受力动作——双方站桩，读作"站着发光"；若是宣判/静场对峙/仪式化对峙，可忽略本提示`, '')
      }
      // C21d 构图未变：连续 3 镜「景别+角度+俯仰」签名全同（景别为空不判，防空值误判；
      // 角度/俯仰留空即平台契约的"平视"，空串全同仍算同签名）。
      for (let k = 2; k < combatSeq.length; k += 1) {
        const win = [combatSeq[k - 2].s, combatSeq[k - 1].s, combatSeq[k].s]
        const type0 = strOf(win[0], 'shotType', 'shot_type')
        if (!type0) continue
        const ang0 = strOf(win[0], 'cameraAngle', 'camera_angle')
        const el0 = strOf(win[0], 'cameraElevation', 'camera_elevation')
        const sameSig = win.every((s) =>
          strOf(s, 'shotType', 'shot_type') === type0
          && strOf(s, 'cameraAngle', 'camera_angle') === ang0
          && strOf(s, 'cameraElevation', 'camera_elevation') === el0)
        if (sameSig) {
          push('QG_COMBAT_FRAMES_FROZEN',
            `打戏连续 3 镜构图签名完全相同（${type0}·${ang0 || '正面'}·${el0 || '平视'}）——剪在一起画面卡住、看不出谁进谁退；若是刻意的爆点快切连排，可忽略本提示`, '')
          break
        }
      }
    }

    // ── ④ 人物特写占比 25%~40%（场景级；按角色锚点近似，物件特写不计入）──
    if (sceneShots.length >= 6) {
      const closeCount = sceneShots.filter((s) => CLOSEUP_TYPES.has(strOf(s, 'shotType', 'shot_type')) && hasCharacterAnchor(s)).length
      const ratio = closeCount / sceneShots.length
      if (ratio < 0.25) {
        push('QG_CLOSEUP_RATIO',
          `本场人物特写占比约 ${(ratio * 100).toFixed(0)}%（${closeCount}/${sceneShots.length}，参考区间 25%~40%）——低于下限说明该给的特写没给（情绪拐点/眼神记忆点/台词重音/反应镜头四类场景应给特写）；物件特写不计入本口径`, '')
      } else if (ratio > 0.4) {
        push('QG_CLOSEUP_RATIO',
          `本场人物特写占比约 ${(ratio * 100).toFixed(0)}%（${closeCount}/${sceneShots.length}，参考区间 25%~40%）——高于上限人脸会廉价化、节奏碎；建议把部分特写换成中近景/过肩`, '')
      }
    }

    // ── ㉕ 固定镜比例线（机检 C18j 比例半；连排半由 QG_FIXED_STREAK 负责）────
    // 口径（故意收紧，勿改回全镜统计）：只统计非台词镜——对话段正反打固定机位+
    // 切镜换嘴是合法形态（与 QG_FIXED_STREAK 的对话豁免同一裁定哲学）。
    const nonDlgShots = sceneShots.filter((s) => dialogueLines(s).length === 0)
    if (nonDlgShots.length >= 6) {
      const fixedN = nonDlgShots.filter((s) => strOf(s, 'cameraMovement', 'camera_movement').includes('固定')).length
      const fixedRatio = fixedN / nonDlgShots.length
      if (fixedRatio > 0.1) {
        push('QG_FIXED_RATIO',
          `本场非台词镜固定运镜占比约 ${Math.round(fixedRatio * 100)}%（${fixedN}/${nonDlgShots.length}，参考上限 10%）——绝对静止是稀缺手法，占比高了画面会闷；用微运镜（轻推/缓移/微摇）替代绝对静止，台词正反打镜不计入本口径`, '')
      }
    }

    // ── 运镜口径三条（分镜规则 §5.4 运镜变化铁律 / §五 运镜枚举；2026-12-08 ep51 实证）────
    // 此前运镜只有「固定镜占比」与「段内固定连排」两条回执；跨段的同运镜连排、运镜种类数、
    // 不带方向的运镜词都没有回执。三条全部只提醒：规则自身写明「场景物理允许范围内不硬凑」。
    const movementOf = (s) => strOf(s, 'cameraMovement', 'camera_movement')
    const movements = sceneShots.map(movementOf)

    // ① 同场同一运镜连排 ≥3 镜（跨段统计）。台词镜的固定机位是正反打合法形态：不计入并打断连排；
    //    手持剧烈晃动的爆发短链是规则明示的例外；整段落在本段内的固定连排已由 QG_FIXED_STREAK 负责。
    {
      const segIndexOf = new Map()
      segs.forEach((sg, idx) => { for (const s of sg.shots) if (!segIndexOf.has(s)) segIndexOf.set(s, idx) })
      let runMove = '', runStart = 0, runLen = 0, runCrossSeg = false, prevSeg = null
      const reportRun = () => {
        const coveredElsewhere = /剧烈晃动/.test(runMove) || (runMove.includes('固定') && !runCrossSeg)
        if (runLen >= 3 && !coveredElsewhere) {
          push('QG_CAMERA_MOVEMENT_STREAK',
            `本场「${runMove}」运镜连排 ${runLen} 镜（${shotLabel(sceneShots[runStart], runStart)}→${shotLabel(sceneShots[runStart + runLen - 1], runStart + runLen - 1)}）——分镜规则 §5.4：禁止连续 3 镜使用同一种运镜，剪在一起节奏会平；至少把其中一镜换成有叙事理由的另一种运镜。空间受限、确需连续固定时可忽略本提示`, '')
        }
      }
      sceneShots.forEach((s, i) => {
        const mv = movements[i]
        if (!mv || (mv.includes('固定') && dialogueLines(s).length > 0)) {
          reportRun()
          runMove = ''; runLen = 0; runCrossSeg = false; prevSeg = null
          return
        }
        if (mv !== runMove) {
          reportRun()
          runMove = mv; runStart = i; runLen = 0; runCrossSeg = false; prevSeg = null
        }
        const seg = segIndexOf.has(s) ? segIndexOf.get(s) : valueOf(s, 'segmentId', 'segment_id')
        if (prevSeg !== null && seg !== prevSeg) runCrossSeg = true
        prevSeg = seg
        runLen += 1
      })
      reportRun()
    }

    // ② 同场运镜种类（§5.4：单场至少 4 种）；小场不判，与特写占比同一道门槛。
    const movementKinds = new Set(movements.filter(Boolean))
    if (sceneShots.length >= 6 && movementKinds.size < 4) {
      push('QG_CAMERA_MOVEMENT_VARIETY',
        `本场 ${sceneShots.length} 镜只用了 ${movementKinds.size} 种运镜（${[...movementKinds].join('、')}）——分镜规则 §5.4 参考线：同一场至少覆盖 4 种运镜；空间受限时规则允许不硬凑，确属叙事需要可忽略本提示`, '')
    }

    // ③ 运镜没写明方向：枚举里的「摇镜 / 缓慢推拉 / 横移…」本身不带方向，出片引擎却必须带方向，
    //    翻译时只能取默认方向。计划层已要求写明方向，这里兜住存量与漏网。
    sceneShots.forEach((shot, i) => {
      const missing = directionlessCameraMovements(movements[i])
      if (!missing.length) return
      push('QG_CAMERA_MOVEMENT_DIRECTIONLESS',
        `本镜运镜「${movements[i]}」没写明方向（${missing.join('、')}）——出片时只能按默认方向拍摄，可能与设计相反；请改成带方向的写法：${missing.map((w) => `「${w}」写 ${CAMERA_MOVEMENT_DIRECTION_FORMS[w]}`).join('；')}`,
        shotLabel(shot, i))
    })

    // ── ⑤⑥⑦ 台词文本机械化（逐句）────────────────────────
    sceneShots.forEach((shot, i) => {
      for (const line of dialogueLines(shot)) {
        const raw = line.text
        const n = spokenLen(raw)
        const brief = raw.slice(0, 14)
        if (n > 24) {
          push('QG_DIALOGUE_LONG_LINE',
            `台词单句 ${n} 字（>24）：「${brief}…」——应拆 2~3 镜（正反打/过肩/切反应镜头，每镜 ≤18 字），台词逐字保留、不得删改`,
            shotLabel(shot, i))
        }
        if (n >= 20 && !PAUSE_RE.test(raw)) {
          push('QG_DIALOGUE_NO_PAUSE',
            `台词 ${n} 字且全句无任何停顿标点：「${brief}…」——口语应有气口（逗号/破折号/省略号至少一处），请补停顿或拆句`,
            shotLabel(shot, i))
        }
        const hits = BOOKISH_WORDS.filter((w) => raw.includes(w))
        if (hits.length) {
          push('QG_DIALOGUE_BOOKISH',
            `台词残留书面虚词【${hits.join('、')}】：「${brief}…」——改口语（是否→是不是 / 因此→所以 / 以及→还有）；古装文言体、官腔人设、宣判静场段径直忽略本提示`,
            shotLabel(shot, i))
        }
        // A7 旧格式泄漏：说话人前缀写进正文（平台用 speaker 字段，不由正文解析）。
        if (LEGACY_SPEAKER_RE.test(raw)) {
          push('QG_DIALOGUE_FORMAT_LEGACY',
            `台词正文以「${raw.match(LEGACY_SPEAKER_RE)[0].trim()}」开头——说话人必须写进 speaker 字段，不要塞在正文里（正文只放台词本身）；否则出片会把「名字：」当台词念出来`,
            shotLabel(shot, i))
        }
        // C2 画外通道标记：通道塞在正文里，应改用 offscreen/voiceover 布尔。
        if (CHANNEL_MARKER_RE.test(raw)) {
          push('QG_DIALOGUE_CHANNEL_MARKER',
            `台词正文含画外通道标记「${raw.match(CHANNEL_MARKER_RE)[0].trim()}」——通道必须用 dialogue JSON 的 offscreen/voiceover 字段表达（画外音/旁白走独立通道字段）；写在正文里会被当成台词内容念出来，且机检无法区分画内/画外`,
            shotLabel(shot, i))
        }
      }
    })

    // ── ⑫⑬ 单主体锚定（H3 官方口径 H12b/c · 逐镜近似判据）─────────────
    // 并列主体同框句式会把同一主体的手与脸渲染成两张脸；悬空指示代词会让模型凭空造主体。
    sceneShots.forEach((shot, i) => {
      const text = `${strOf(shot, 'description')} ${strOf(shot, 'finalFrame', 'final_frame')}`
      if (!text.trim()) return
      const sharedHit = SHARED_FRAME_WORDS.find((w) => text.includes(w))
      if (sharedHit) {
        push('QG_SHARED_FRAME',
          `画面文本出现并列主体句式「${sharedHit}」——H3 实测：「X与Y同框」类写法会把同一主体的手与脸渲染成两张脸。多人各自独立成句、各写各的位置朝向即可，不需要同框词收束`,
          shotLabel(shot, i))
      }
      for (const m of text.matchAll(DANGLING_RE)) {
        // 回看 8 字窗口找归属字（她的那只手 / @一二的这只手 均放行；句首或窗口内无归属则报）
        const before = text.slice(Math.max(0, m.index - 8), m.index)
        if (/[她他其它@]/.test(before)) continue
        push('QG_DANGLING_PRONOUN',
          `悬空指示代词「${m[0]}」——部位必须带归属（写成「她的${m[0].slice(1)}」），否则模型会凭空造出一只不属于任何角色的手/脸`,
          shotLabel(shot, i))
        break // 每镜报一次即可
      }
    })

    // ── 软化预算（scene-space-adaptation.md:78，2026-10-19 补）──────────────
    // 原文：「grain、halation、物理雾、diffusion、bloom、painterly softness 不能同时在
    // 同一镜头里全开，最多保留两种。强浅景深时降低物理雾或 diffusion，避免背景被抹糊。」
    // 六种都在削画面的空间信息，叠三种以上背景会糊成一团、主体与背景拉不开。
    // 结构化来源优先：colorLighting 的 grain/halation 是逐镜写定的档位文本；
    // 物理雾/diffusion/bloom/painterly 没有结构化字段，只能从画面文本与色调行里认词。
    sceneShots.forEach((shot, i) => {
      const cl = String(strOf(shot, 'colorLighting', 'color_lighting') || '')
      const text = `${strOf(shot, 'description')} ${strOf(shot, 'actionNote', 'action_note')}`
      // grain / halation：取 `grain=xxx` 的值，none/无/0/极弱 不算"开"
      const layerOn = (key) => {
        const m = cl.match(new RegExp(`${key}\\s*=\\s*([^/／\\n。]+)`))
        if (!m) return false
        const v = m[1].trim().toLowerCase()
        if (!v) return false
        return !/^(none|无|0|zero|barely|极弱|不可见)/.test(v)
      }
      const soften = []
      if (layerOn('grain')) soften.push('grain')
      if (layerOn('halation')) soften.push('halation')
      const extra = SOFTEN_WORDS.filter(([name, re]) => re.test(text) || re.test(cl)).map(([name]) => name)
      for (const e of extra) if (!soften.includes(e)) soften.push(e)
      if (soften.length > 2) {
        push('QG_SOFTEN_BUDGET',
          `本镜同时叠了 ${soften.length} 种软化手段（${soften.join('、')}，参考上限 2 种）——grain/halation/物理雾/diffusion/bloom/手绘柔化都在削空间信息，三种以上背景会糊成一团、主体与背景拉不开；保留最能说明气氛的两种，其余删掉（scene-space-adaptation 段「软化预算」）`,
          shotLabel(shot, i))
      }
    })

    // ── ⑭⑮⑯ 文本层三条（2026-10-17 对齐 Skill 第二批 P0）────────────────
    // 三条共同点：**规则文本早已在平台**（生成期规则 + 快照 storyboard-rules.md），
    // 但此前零机检回执——本组就是给"写了没人查"的规则补机检。全部 WARN 只报不改。
    sceneShots.forEach((shot, i) => {
      const desc = strOf(shot, 'description')
      const text = `${desc} ${strOf(shot, 'actionNote', 'action_note')}`
      if (!text.trim()) return
      // ⑮ 元描述（ACT:398 / 快照 storyboard-rules.md:686）
      const metaHit = META_NARRATION_WORDS.find((w) => text.includes(w))
      if (metaHit) {
        push('QG_META_NARRATION',
          `画面文本出现元描述「${metaHit}」——直接写画面里"有什么、在做什么"，不要叙述摄影机行为；模型会照字面把摄影机当主体`,
          shotLabel(shot, i))
      }
      // ⑯ AIGC 假表演词（机检 C25c）
      const fakeHit = FAKE_PERFORMANCE_WORDS.find((w) => text.includes(w))
      if (fakeHit) {
        push('QG_FAKE_PERFORMANCE',
          `镜内有 AIGC 假表演词「${fakeHit}」——这是模型的默认情绪动作（不是表演），成片读作假戏；换成可见的身体动作（呼吸顿住/指节攥紧/别过脸）`,
          shotLabel(shot, i))
      }
      // ⑭ 台词镜「可见动作 + 可见神态」双挂（ACT:156 D30）
      // 画外音/旁白镜不判（说话人不在画面里，本条不适用）。
      const spoken = dialogueLines(shot).filter((l) => !l.offscreen && !l.voiceover)
      if (spoken.length) {
        const hasAct = ACTION_LIMB_VERBS.some((v) => text.includes(v))
        const hasDetail = hasVisibleDetail(desc)
        if (!hasAct || !hasDetail) {
          const miss = !hasAct && !hasDetail ? '动作与神态都缺' : (!hasAct ? '缺可见动作' : '缺可见神态/身体细节')
          push('QG_DIALOGUE_ACTING_PAIR',
            `本镜有台词但${miss}——台词镜必须同时挂载「可见动作」与「可见神态」，缺一即废镜（不允许"站着说"）；神态写成身体细节（眼眶/指节/呼吸…），不写"神色复杂"这类形容词`,
            shotLabel(shot, i))
        }
      }
    })

    // ── 第三轮对齐 Skill（2026-10-18）：A 档防崩坏 + C 档词表（逐镜）─────────
    sceneShots.forEach((shot, i) => {
      const desc = strOf(shot, 'description')
      const text = `${desc} ${strOf(shot, 'actionNote', 'action_note')}`
      if (!text.trim()) return
      const label = shotLabel(shot, i)
      const shotType = strOf(shot, 'shotType', 'shot_type')
      const isCloseup = CLOSEUP_TYPES.has(shotType)
      const dur = numOf(shot, 'duration')

      // ⑱ 特写装不下（机检 C18f + C25d 合并）
      // 特写承载胸以下身体/全身，或近景承载全身 → 景别只能写它装得下的东西；
      // 特写叠加挥臂/跨步/咆哮等大动作（C25d：镜头越紧动得越少）。
      // 发力链豁免：命中词紧前 4 字为发力动词（拧/蹬/转/挺/沉/送/折/弓/弹）时是
      // 动作链不是构图越界（拧腰/蹬地/送肩），Skill 2026-10-12 修复口径。
      // 越界判据的扫描范围：除 description/actionNote 外，再覆盖本镜自身的末帧与出镜态——
      // 这两个字段是编译期硬约束的来源（简报【硬性约束】逐字派生），此前完全不在机检范围内
      // （段 591 镜 1-9 的「空手未持物」就写在 final_frame / world_state_out 里）。
      // 不扫 world_state_in：它按契约混着上一镜末帧，会把上一镜的景别内容算到本镜头上。
      // 有合法枚举 visibleScope 声明的镜：景别容纳只按「声明档位 vs 景别上限」序数比对（下方 QG_VISIBLE_SCOPE），
      // 不再跑开放身体部位词表反推（避免合法局部镜被词表误杀、或越界时一病两报）；
      // 未声明 / 非枚举值的存量或手工镜才保留原词表兜底。
      const declaredScope = checkVisibleScope({
        shotType,
        raw: shot.visibleScope ?? shot.visible_scope,
        hasCharacter: shotCharNames(shot).length > 0,
      })
      const hasValidScope = Boolean(declaredScope.scope)
      const overflowText = `${text} ${strOf(shot, 'finalFrame', 'final_frame')} ${strOf(shot, 'worldStateOut', 'world_state_out')}`
      const overflow = []
      if (!hasValidScope && isCloseup) {
        for (const w of [...CLOSEUP_BODY_OVERFLOW_WORDS, ...CLOSEUP_BIG_ACTION_WORDS]) {
          const idx = overflowText.indexOf(w)
          if (idx < 0) continue
          const before = overflowText.slice(Math.max(0, idx - 4), idx)
          if (EXERTION_VERBS.some((v) => before.includes(v))) continue
          overflow.push(w)
        }
      } else if (!hasValidScope && MID_SHOT_TYPES.has(shotType)) {
        for (const w of MID_SHOT_FULLBODY_WORDS) {
          const idx = overflowText.indexOf(w)
          if (idx < 0) continue
          const before = overflowText.slice(Math.max(0, idx - 4), idx)
          if (EXERTION_VERBS.some((v) => before.includes(v))) continue
          overflow.push(w)
        }
      }
      if (overflow.length) {
        push('QG_CLOSEUP_OVERLOAD',
          `「${shotType}」装不下【${[...new Set(overflow)].join('、')}】——景别只能写它装得下的东西：特写拍到胸以下/全身或大动作（挥臂/跨步/咆哮），模型必糊；要么松景别（中近景起），要么把动作收到面部与指尖（分镜规则·2.4 景别与表演幅度绑定）`,
          label)
      }

      // ㉑ 主体可见范围声明（方案 A 第二刀 · 扫描期）：生成期已硬门，这里只对存量/被编辑的镜补报。
      // 判据 = 结构化声明 vs 景别上限的序数比较，零文本反推；无角色镜不判（物件尺度与身体不可比）。
      // 只报「声明了但越界/非法」；缺声明不在扫描期报——存量镜普遍没有这个字段，报了是纯噪音，
      // 缺声明由生成期告警兜（新生成必然带声明）。
      if (declaredScope.errors.length) push('QG_VISIBLE_SCOPE', declaredScope.errors.join('；'), label)

      // ⑲ 局部镜排画内台词（机检 C20k）：画面收在手部/道具局部（嘴不在画内）
      // 却排了画内开口台词——模型找不到嘴会强行扭曲塞脸。画外音/旁白豁免。
      if (isCloseup) {
        const spokenHere = dialogueLines(shot).filter((l) => !l.offscreen && !l.voiceover)
        if (spokenHere.length && LOCAL_FOCUS_RE.test(text) && LOCAL_PART_RE.test(text)) {
          push('QG_LOCAL_SHOT_DIALOGUE',
            `特写镜画面收在局部（手/道具），却排了 ${spokenHere.length} 句画内开口台词——嘴不在画内，模型会强行扭曲塞脸；台词改画外音（OS），或把景别松到能装进嘴的档位（分镜规则·4.6 第 3 步：本镜含台词须确认说话人的脸可见）`,
            label)
        }
      }

      // ⑳ 单人/局部镜点名画外他角（机检 C20f）：单人镜写「看向 X」，模型会把
      // 被看者强行塞入画框甚至克隆出两个分身。本镜角色 ≤1 或特写景别时判定。
      const myNames = shotCharNames(shot)
      if ((myNames.length <= 1 || isCloseup) && roster.size >= 2) {
        const gazeIdx = text.search(GAZE_AT_RE)
        if (gazeIdx >= 0) {
          const window = text.slice(gazeIdx, gazeIdx + 10)
          const named = [...roster].filter((n) => !myNames.includes(n) && window.includes(n))
          if (named.length) {
            push('QG_SINGLE_SHOT_NAMED_OTHER',
              `单人/局部镜内写「看向 ${named[0]}」——被点名者不在本镜，模型会把他强行塞进画框甚至克隆分身；改为「视线投向画外/画面左外」并注明对方在画外，或把对方加进本镜人物列`,
              label)
          }
        }
      }

      // ㉑ 抽象形态词（机检 C20c）：改成可命名的具象形态
      const absHit = ABSTRACT_FORM_WORDS.find((w) => text.includes(w))
      if (absHit) {
        push('QG_ABSTRACT_FORM',
          `画面文本出现抽象形态词「${absHit}」——模型无可命名具象形态可画，会自由发挥；改成可命名的具体形态（「汗成线」→「汗珠沿下颌线滑落」）`,
          label)
      }

      // ㉒ 无动机运镜词（机检 C18i，Skill 为 FAIL 级）：无理由晃动读作手持事故
      const camText = `${strOf(shot, 'cameraMovement', 'camera_movement')} ${text}`
      const unmHit = UNMOTIVATED_CAMERA_WORDS.find((w) => camText.includes(w))
      if (unmHit) {
        push('QG_UNMOTIVATED_CAMERA',
          `出现无动机运镜词「${unmHit}」——禁无理由晃动/乱切：运镜必须有动机（跟谁/看什么/情绪外化），无理由晃动在成片里读作手持事故`,
          label)
      }

      // ㉓ 单镜快慢时间悖论（机检 C20l）：≤4s 短镜内「爆发撞击」与「缓缓收束」
      // 并存——2~3 秒塞不下撞开+落定两个阶段，必糊成一团。
      if (dur > 0 && dur <= 4 && FAST_IMPACT_RE.test(text) && SLOW_SETTLE_RE.test(text)) {
        push('QG_FAST_SLOW_PARADOX',
          `单镜 ${dur}s 内既要「撞击爆开」又要「缓缓落定/熄灭」——短镜塞不下快慢两个阶段，必糊成一团；拆两镜（快镜撞、慢镜收），或把收束挪给下镜`,
          label)
      }

      // ㉔ 短镜多重视线切换（机检 C20g）：2~4s 内多次转头/扫视 → 眼神看镜头或人物分裂
      if (dur > 0 && dur <= 4 && GAZE_SWITCH_RE.test(text)) {
        push('QG_GAZE_SWITCH_OVERLOAD',
          `单镜 ${dur}s 内多次视线切换（依次扫过/随即转回）——短镜只够一次视线落点，多次切换会读成眼神乱瞟甚至看镜头；一镜一个视线目标，要切换就拆镜`,
          label)
      }

      // ── 第 1/2 批（2026-10-18）逐镜四条（A4 在多镜段循环里，不依赖画面文本）──
      // A11 微观工程参数（combat-iron-laws.md:190 铁律19）：模型不理解物理精确参数，
      // 写了白写还污染提示词；换成宏观叙事尺度（画框分数占比/量级/参照物/人物位置）。
      const microHit = MICRO_PARAM_RES.map((re) => text.match(re)?.[0]).find(Boolean)
      if (microHit) {
        push('QG_MICRO_PARAM',
          `画面文本出现微观工程参数「${microHit}」——cm/mm、m/s、Bloom 值、径向形变%/鱼眼%/震屏%、f 值、「距主体X米」都是模型无法执行的精确参数；改写成宏观叙事尺度：画框分数占比（占画面七成）+ 宏观量级（宽达上百米）+ 参照物（比建筑/比山）+ 人物在画框中的位置`,
          label)
      }

      // A12a 空泛情绪结果词（facs-micro-expression.md:13）：不写"开心/难过/邪魅"，
      // 写肌肉动作。判据取「情绪词+表演搭配」，避免误伤剧情语境里的情绪名词。
      const emoHit = text.match(EMOTION_RESULT_RE)?.[0]
      if (emoHit) {
        push('QG_EMPTY_EMOTION',
          `画面文本用空泛情绪结果词「${emoHit}」——模型对"邪魅一笑/开心地"的执行极不稳定（这是结果不是动作）；改成哪块肌肉做什么可见动作+幅度（颧大肌把一侧嘴角斜上拉起、眼尾先收再定住），FACS 口径见 facs-micro-expression:13`,
          label)
      }

      // C3 FACS 内部行话泄漏（facs-emotion-recipes.md:4）：AU 编号/强度档只进内部 cue 表，
      // 禁止原样抄进投喂提示词——模型不认识 AU12，只会当噪声。
      const facsHit = text.match(FACS_AU_RE)?.[0] || text.match(FACS_INTENSITY_RE)?.[0]
      if (facsHit) {
        push('QG_FACS_AU_LEAK',
          `画面文本出现 FACS 内部行话「${facsHit}」——AU 编号与〔痕/显/强〕强度档仅供创作者内部选型，禁止原样进投喂提示词（模型不认识 AU 编号）；翻译成"哪块肌肉做什么可见动作+幅度+持续秒数"再写进画面`,
          label)
      }

      // F4 画幅构图词黑白名单（aspect-ratio-adaptation.md:54-55）：横竖屏构图词混用
      // 会让主体被裁出画幅。只在项目画幅已知时判。
      if (isPortraitProject || isLandscapeProject) {
        const compText = `${text} ${camText}`
        const badWords = isLandscapeProject ? PORTRAIT_COMP_WORDS : LANDSCAPE_COMP_WORDS
        const compHit = badWords.find((w) => compText.includes(w))
        if (compHit) {
          push('QG_ASPECT_COMPOSITION',
            `本项目锁 ${isLandscapeProject ? '横屏' : '竖屏'}，本镜却写了${isLandscapeProject ? '竖屏' : '横屏'}构图词「${compHit}」——横竖屏构图词混用会把主体裁出画幅（Skill 画幅强约束 1/2）；按${isLandscapeProject ? '横屏（左右站位/横向动势/横向安全区）' : '竖屏（上下纵深/前后景叠压/垂直安全区）'}重写构图`,
            label)
        }
        const crossRatio = isLandscapeProject ? /\b9\s*[:：]\s*16\b/ : /\b16\s*[:：]\s*9\b/
        if (crossRatio.test(compText)) {
          push('QG_ASPECT_COMPOSITION',
            `本项目锁 ${isLandscapeProject ? '横屏' : '竖屏'}，本镜文本却出现相反画幅值「${isLandscapeProject ? '9:16' : '16:9'}」——全流程画幅必须与项目锁一致，禁止混用/回退（Skill 画幅强约束 1）`,
            label)
        }
      }
    })

    // ── 语气/情绪基调「无出口」机检（2026-10-18 H3 链路深审）────────────
    // 自由文本字段 vs 封闭词表：词表不认识时出片静默丢（多语气镜丢该句递送方式）。
    // 同场合并一条控噪；出现即提示，不再等审计才发现。
    //（2026-11-22 中英双轨退役：情绪基调长尾原靠 emotion_tone_en 列兜底，现由编译期
    //  translateShotFields 现场翻译接住，QG_EMOTION_TONE_NO_OUTLET 失去判据已删除。）
    const toneMisses = []
    sceneShots.forEach((shot, i) => {
      let dl = null
      try { dl = parseDialogue(valueOf(shot, 'dialogue')) } catch { dl = null }
      for (const l of (Array.isArray(dl) ? dl : [])) {
        const t = String(valueOf(l, 'tone') || '').trim()
        if (t && !translateTone(t)) toneMisses.push(`${shotLabel(shot, i)}「${t}」`)
      }
    })
    if (toneMisses.length) {
      push('QG_TONE_NO_OUTLET',
        `本场 ${toneMisses.length} 条台词的语气词翻译器无出口（${toneMisses.slice(0, 3).join('、')}${toneMisses.length > 3 ? ' 等' : ''}）——多语气镜里该句的递送方式（怎么念的）会在出片提示词中丢失；把语气改写成词表已覆盖的说法（压低声音/急促/冷笑等），或在 toneLexicon.js 补映射`)
    }

    // ── 第 2 批（2026-10-18）场景级：A10 日景冷光 + 光比四档 ────────────
    // 日景判定事实源：scenes.time_of_day 优先；为空时用本场画面文本的日景线索兜底
    //（现有库 time_of_day 全空，不兜底则本条永不触发）。夜景冷蓝光是合法手法，不判。
    const tod = strOf(scene, 'timeOfDay', 'time_of_day')
    const lightTextOf = (s) => `${strOf(s, 'description')} ${strOf(s, 'actionNote', 'action_note')} ${strOf(s, 'colorLighting', 'color_lighting')}`
    const sceneLightBlob = sceneShots.map(lightTextOf).join(' ')
    const isDayScene = /日|白天|晨|午|day/i.test(tod)
      || (!String(tod).trim() && DAY_MARKERS.some((w) => sceneLightBlob.includes(w)))
    sceneShots.forEach((shot, i) => {
      const lt = lightTextOf(shot)
      if (!lt.trim()) return
      if (isDayScene) {
        const coldHit = DAYLIGHT_COLD_WORDS.find((w) => lt.includes(w))
        if (coldHit) {
          push('QG_DAYLIGHT_COLD_LIGHT',
          `日景出现冷光禁词「${coldHit}」——白天场景严禁冷白光/冰冷蓝光/刺眼冷光（视觉质感规则·1.1 日景防冷光防御机制）；要写肃杀凄清必须转译为「低饱和度影调+青灰色自然漫射阴影+背光面与高光形成自然明暗阶梯+逆光边缘光勾勒轮廓」`,
            shotLabel(shot, i))
        }
      }
      const ratio = lt.match(LIGHT_RATIO_RE)
      if (ratio && !LIGHT_RATIO_ALLOWED.has(Number(ratio[1]))) {
        push('QG_LIGHT_RATIO_INVALID',
          `光比写成「1:${ratio[1]}」（只许 1:2 / 1:4 / 1:8 / 1:16 四档）——非标准档位模型无法稳定执行；1:2 日常 / 1:4 常规叙事推荐 / 1:8 对峙压迫 / 1:16 悬疑揭露（仅少数镜）（视觉质感规则·三 光比量化与曝光红线）`,
          shotLabel(shot, i))
      }
      const badRatioWord = LIGHT_RATIO_BAD_WORDS.find((w) => lt.includes(w))
      if (badRatioWord) {
        push('QG_LIGHT_RATIO_INVALID',
          `用「${badRatioWord}」形容光比——这是不可执行的形容词；改写成 1:N 数值（1:4 常规叙事推荐值），模型才能稳定落光（视觉质感规则·三 光比量化与曝光红线）`,
          shotLabel(shot, i))
      }
    })

    // ── 第 3 批（2026-10-18）场景级：E8 布光三件 + E9 空气介质层数 ──────────
    {
      const lightBlob = `${sceneLightBlob} ${strOf(scene, 'lighting', 'lighting_note')}`
      // E8：写了照明就必须三件齐备（主光/辅光/轮廓光）。没写照明词的空场不判。
      if (LIGHTING_KEY_RE.test(lightBlob)) {
        const missing = LIGHT_THREE.filter(([, re]) => !re.test(lightBlob)).map(([name]) => name)
        if (missing.length) {
          push('QG_LIGHT_THREE_MISSING',
          `本场写了照明但缺【${missing.join('、')}】——布光三件（主光+辅光+轮廓光）齐备才算写明照明（视觉质感规则·二 布光三件）；缺辅光脸会黑、缺轮廓光人物贴在背景上。按"三件套"补齐即可`,
            '')
        }
      }
      // E9：空气介质 ≤2 层（潮湿类 ≤1 层）——按介质族去重计数。
      const fams = MEDIA_FAMILIES.filter((f) => f.re.test(lightBlob)).map((f) => f.name)
      if (fams.length > 2) {
        push('QG_MEDIA_LAYERS',
          `本场空气介质叠了 ${fams.length} 层（${fams.join('、')}，参考上限 2 层）——雨雪雾烟尘叠太多画面会糊成一团；保留两层最能说明气氛的，其余删掉（director-param-library 段8）`,
          '')
      }
      const wet = fams.filter((f) => MEDIA_WET_FAMILIES.has(f))
      if (wet.length > 1) {
        push('QG_MEDIA_LAYERS',
          `本场潮湿类介质叠了 ${wet.length} 层（${wet.join('、')}，潮湿类上限 1 层）——雨+水汽+蒸汽同场读作"浴室雾"，画面通透度全失；潮湿类只留一层（director-param-library 段8）`,
          '')
      }
    }

    // ── 第 4 批（2026-10-18）场景级：A5 开场定场镜禁特写 ──────────────
    {
      const first = sceneShots[0]
      const firstType = strOf(first, 'shotType', 'shot_type')
      if (CLOSEUP_TYPES.has(firstType)) {
        push('QG_OPEN_ESTABLISH_CLOSEUP',
          `本场第一镜就是「${firstType}」——开场定场镜必须先给中景/全景交代空间，直接上特写观众不知道"这是哪儿"（short-drama-camera-system:58 禁给 4 类之一）；把第一镜换成中景/全景，特写挪到第二镜起`,
          shotLabel(first, 0))
      }
    }

    // ── 第 4 批（2026-10-18）逐镜：A5b 凑数特写 + E10 道具物理 ───────────
    sceneShots.forEach((shot, i) => {
      const desc = strOf(shot, 'description')
      const act = strOf(shot, 'actionNote', 'action_note')
      const text = `${desc} ${act}`
      const label = shotLabel(shot, i)
      const shotType = strOf(shot, 'shotType', 'shot_type')
      // A5b 无任务特写：既无台词、又无动作、又无可见神态/身体细节 → 凑数镜。
      if (CLOSEUP_TYPES.has(shotType) && dialogueLines(shot).length === 0) {
        const hasDetail = hasVisibleDetail(desc)
        const hasAct = ACTION_LIMB_VERBS.some((v) => text.includes(v))
        if (!hasDetail && !hasAct && !act.trim()) {
          push('QG_EMPTY_CLOSEUP',
            `「${shotType}」既无台词、无动作、也无可见神态/身体细节——无明确情绪/信息任务的特写是凑数镜（short-drama-camera-system:61 禁给 4 类之一）；给它一个任务（眼神落点/指尖动作/关键信息），或换成中景`,
            label)
        }
      }
      // E10-a 跨窗递物：窗/缝/栅栏 + 递/塞/穿过 → 模型必穿模。
      if (CROSS_WINDOW_RE.test(text) && PASS_THROUGH_RE.test(text)) {
        push('QG_PROP_PHYSICS',
            `画面同时出现「跨窗/狭缝类结构」与「递/塞/穿过」——跨车窗/狭缝递长物是模型穿模高发区；改成"先递出窗外再切到接收方"两镜，或让道具从门/开口通过`,
          label)
      }
      // E10-b 可开合道具未锁开合态：伞/扇出现但无开/合状态词。
      if (OPEN_CLOSE_PROP_RE.test(text) && !OPEN_CLOSE_STATE_RE.test(text)) {
        push('QG_PROP_PHYSICS',
            `出现可开合道具（伞/扇）却没写开合态——可开合道具必须锁固定开合态（撑开/收起/半开），否则同一把伞相邻镜一合一开直接穿帮`,
          label)
      }
      // E10-c 人物穿门洞/窗洞（2026-12-16）。E10-a 已报的「狭缝穿物」同一处文本不重复报。
      if (!(CROSS_WINDOW_RE.test(text) && PASS_THROUGH_RE.test(text))) {
        const cross = doorwayCrossOf(text)
        if (cross) {
          push('QG_DOORWAY_CROSS',
            `人物正在穿过门洞/窗洞（「${cross}」）——人越过门框线时 H3 会把人物渲染成半透明融化；改成停在门内扶门、只拍门合上，或用两镜切在「开门前 / 进门后」，不让穿越门框的过程入画`,
            label)
        }
      }
      // E10-d 画外敲门等声源动作写进画面正文。
      const knock = offscreenKnockOf(text)
      if (knock) {
        push('QG_OFFSCREEN_KNOCK',
          `画外声源动作「${knock}」写进了画面正文——H3 会把「敲」绑给画面里唯一的角色，变成屋内人自己敲自己家的门；画面正文只写门板震动/屋内人回头，敲门声写进音效或环境音栏`,
          label)
      }
      // E10-e 全蹲/跪姿叠低机位。
      const pose = squatLowAngleOf(text, shot)
      if (pose) {
        push('QG_SQUAT_LOW_ANGLE',
          `低重心姿态「${pose}」叠了低机位（俯仰=${strOf(shot, 'cameraElevation', 'camera_elevation')}）——全蹲/双膝跪从低角度拍，H3 实测会卡在生成阶段或成片冻帧；改成弯腰/半屈膝，或把机位抬到平视`,
          label)
      }
      // C5 资产状态偏离（C29）：脱离动词 + 本人锁定项，且全镜无偏离声明。
      if (lockItems.size) {
        const declared = DEVIATION_DECLARATION.some((w) => text.includes(w))
        if (!declared) {
          for (const n of shotCharNames(shot)) {
            const items = lockItems.get(n) || []
            const item = items.find((w) => text.includes(w))
            const verb = DEVIATION_VERBS.find((v) => text.includes(v))
            if (item && verb) {
              push('QG_ASSET_STATE_DEVIATION',
                `本镜写「${verb}${item}」但${n}的锁定项里有「${item}」，且全镜无偏离声明——参考图锁定是静态基准，剧情动态状态不声明优先级时模型会叠加渲染（「头盔双现」病）；本段补偏离声明（偏离/以本段为准/覆盖角色参考图），或改写成"始终佩戴"的连续写法`,
                label)
              break
            }
          }
        }
      }
      // A5d 特写承载空间级事件（C18d / short-drama-camera-system:60）：
      // 特写装不下房顶/屋子/门口/全景级事件——观众只看到一格墙，空间信息为零。
      if (CLOSEUP_TYPES.has(shotType) && SPACE_EVENT_RE.test(desc)) {
        push('QG_CLOSEUP_SPACE_EVENT',
          `「${shotType}」却承载空间级事件（${desc.match(SPACE_EVENT_RE)?.[0]}）——特写装不下房顶/屋子/门口/全景级信息，观众只看到一格墙；把空间交代交给中景/全景，特写只留情绪与细节`,
          label)
      }
    })

    // ── A5c 同一情绪连续第 3 个特写（short-drama-camera-system.md:61）────────
    // 情绪重复＝废镜。判据：连续 3 个特写镜的画面文本命中同一个情绪词。
    for (let i = 2; i < sceneShots.length; i++) {
      const win = [sceneShots[i - 2], sceneShots[i - 1], sceneShots[i]]
      if (!win.every((s) => CLOSEUP_TYPES.has(strOf(s, 'shotType', 'shot_type')))) continue
      const texts = win.map((s) => `${strOf(s, 'description')} ${strOf(s, 'actionNote', 'action_note')}`)
      const shared = EMOTION_WORDS.find((w) => texts.every((t) => t.includes(w)))
      if (shared) {
        push('QG_SAME_EMOTION_CLOSEUP',
          `连续 3 个特写都在演「${shared}」——同一情绪的第 3 个特写＝废镜（short-drama-camera-system:61 禁给 4 类之一）；换一个信息点（手势/道具/环境反应）或把第三个改成中景过场`,
          shotLabel(sceneShots[i], i))
      }
    }

    // ── 第 4 批：A6 30° 规则 + A6b 景别跳跃（相邻镜对）──────────────
    for (let i = 1; i < sceneShots.length; i++) {
      const prev = sceneShots[i - 1]
      const cur = sceneShots[i]
      const prevType = strOf(prev, 'shotType', 'shot_type')
      const curType = strOf(cur, 'shotType', 'shot_type')
      const pa = ANGLE_DEG.get(strOf(prev, 'cameraAngle', 'camera_angle'))
      const ca = ANGLE_DEG.get(strOf(cur, 'cameraAngle', 'camera_angle'))
      const ps = SIZE_LADDER.get(prevType)
      const cs = SIZE_LADDER.get(curType)
      const sizeGap = Number.isInteger(ps) && Number.isInteger(cs) ? Math.abs(ps - cs) : null
      // A6：同主体（角色集合有交集）相邻镜角度差 <30° 且景别变化 <2 级 → 跳切。
      const prevChars = new Set(shotCharNames(prev))
      const sameSubject = shotCharNames(cur).some((n) => prevChars.has(n))
      if (sameSubject && Number.isInteger(pa) && Number.isInteger(ca) && (sizeGap == null || sizeGap < 2)) {
        const diff = Math.abs(pa - ca)
        if (diff < 30) {
          push('QG_ANGLE_TOO_SMALL',
          `同主体相邻镜机位只差 ${diff}°（${strOf(prev, 'cameraAngle', 'camera_angle')}→${strOf(cur, 'cameraAngle', 'camera_angle')}，参考下限 30°）且景别只动 ${sizeGap == null ? '未知' : sizeGap} 级——切过去会读作"画面跳了一下"而非切换；换到侧 45°/反打，或把景别拉开 ≥2 级（分镜规则·十六 衔接约束 30°规则）`,
            shotLabel(cur, i))
        }
      }
      // A6b：相邻镜景别差 >3 级且无过渡手段 → 眩晕。
      if (Number.isInteger(sizeGap) && sizeGap > 3) {
        const bothText = `${strOf(prev, 'description')} ${strOf(prev, 'actionNote', 'action_note')} ${strOf(cur, 'description')} ${strOf(cur, 'actionNote', 'action_note')}`
        if (!SEAM_TRANSITION_WORDS.some((w) => bothText.includes(w))) {
          push('QG_SIZE_JUMP_ADJACENT',
          `相邻镜景别跨度 ${sizeGap} 级（${prevType}→${curType}，参考上限 3 级）且无过渡——大景别直接切大特写是极端手法，观众会丢空间感；插入中间景别，或写过渡手段（动作匹配/视线匹配/遮挡/甩镜/音桥/视桥）（分镜规则·十六 衔接约束 景别跳跃规则）`,
            shotLabel(cur, i))
        }
      }
    }

    // ── B 类打戏（2026-10-18）：只对打戏镜生效（isCombatShot 同源分类器）──────
    sceneShots.forEach((shot, i) => {
      if (!isCombatShot(shot)) return
      const text = `${strOf(shot, 'description')} ${strOf(shot, 'actionNote', 'action_note')}`
      if (!text.trim()) return
      const label = shotLabel(shot, i)
      const dur = numOf(shot, 'duration')
      const shotType = strOf(shot, 'shotType', 'shot_type')
      // B1 IAU 上限：3s 镜 ≤2 个独立动作单元（按肢体动词计数近似）。
      if (dur > 0 && dur <= 3) {
        const iau = ACTION_LIMB_VERBS.reduce((a, v) => a + (text.split(v).length - 1), 0)
        if (iau > 2) {
          push('QG_COMBAT_IAU',
            `3s 打戏镜内有 ${iau} 个肢体动作单元（IAU 参考上限 2）——模型时空注意力会崩，把动作简化成"架刀发呆互推"（combat-iron-laws:276）；拆成 2~3s 细切，一镜一动一反馈。机枪对招/连招/大场面/远程档可放宽`,
            label)
        }
      }
      // B2a C30e 长时相持状态动词。
      const holdHit = COMBAT_HOLD_STATE_WORDS.find((w) => text.includes(w))
      if (holdHit) {
        push('QG_COMBAT_HOLD_STATE',
          `打戏出现长时相持状态动词「${holdHit}」——模型会解析成长达数秒的静止姿态（"双手架刀发呆互推"的直接成因；打戏规则·动词属性铁律）；换成瞬态爆发动词：劈中即分/震退即变招/侧身滑步避开/借反弹力暴退/反手挑刺`,
          label)
      }
      // B2d C30f 假攻击：对手出招被"轻松闪过/只划开衣服"且无任何受力回执。
      if (COMBAT_FAKE_DODGE_RE.test(text) && !COMBAT_RECEIPT_WORDS.some((w) => text.includes(w))) {
        push('QG_COMBAT_FAKE_ATTACK',
          `打戏出现「${text.match(COMBAT_FAKE_DODGE_RE)?.[0]}」却没有任何受力回执——对手的出招严禁被主角轻松闪过/仅划开衣角，必须打得有反馈：手臂骨骼震颤/双膝跪地/滑退数米/撞裂山体（假攻击与空气攻击禁令）；否则整场读作"打空气"`,
          label)
      }
      // B2b C30i 中景/全景 90° 正侧拍。
      if (SIDE_ANGLE_SHOT_TYPES.has(shotType) && strOf(shot, 'cameraAngle', 'camera_angle') === '侧面') {
        push('QG_COMBAT_90_SIDE',
          `打戏「${shotType}」用了 90° 正侧拍——中景/全景正侧拍会丢掉前后纵深与攻防方向，观众看不出谁在进谁在退；打成侧 45° 或带俯仰，正侧留给特写/近景快切`,
          label)
      }
      // B4 站等：有「原地/站立/旁观/不动」且全镜无位移与受力动词。
      const standHit = COMBAT_STAND_WAIT_WORDS.find((w) => text.includes(w))
      if (standHit && !COMBAT_FORCE_WORDS.some((w) => text.includes(w))) {
        push('QG_COMBAT_STAND_WAIT',
            `打戏镜内出现「${standHit}」且全镜无任何位移/受力动作——多人打戏里任一角色连续 ≥1s 无位移无受力即判"站等"（P0 级）；给该角色安排位移、格挡受力或反应动作，别让他在旁边举械旁观。若本场是枪战/狙击/暗杀档（据枪/瞄准/潜行的一方静止是设计，打戏规则豁免表明文放行），可忽略本提示`,
          label)
      }
      // B5 特效禁词：打斗默认禁光效/能量形态（用户点名法术的例外在平台无开关，提示人工判断）。
      const vfxHit = COMBAT_VFX_BAN_WORDS.find((w) => text.includes(w))
      if (vfxHit) {
        push('QG_COMBAT_VFX_BAN',
          `打戏出现光效/能量形态「${vfxHit}」——打斗分镜默认禁一切光效（力量不发光，发光必廉价）；用物理实感介质承载：尘土/碎石/木屑/水花/雪雾/火星/布料发丝/气浪涟漪。若本次任务用户明确点名法术/发光，可忽略本提示`,
          label)
      }
      // E4-b 打戏同运镜 ≤2s（r1-combat-core.md:32）：带运镜的打戏镜超过 2s。
      // 判据近似：有运镜字段且不是「固定」——固定镜归"同景别 ≤3s"半管。
      {
        const mv = strOf(shot, 'cameraMovement', 'camera_movement')
        if (dur > 2 && mv && !mv.includes('固定')) {
          push('QG_COMBAT_MOVE_TOO_LONG',
            `打戏「${mv}」持续 ${dur}s（同运镜参考上限 2s）——同一运镜停太久会让打戏变"云台展示"；在 2s 内切镜或换运镜，机位切换本身就是打击感`,
            label)
        }
      }
      // E4 打戏同景别 ≤3s（r1-combat-core.md:32；近景/特写除外）——本条实现"景别"半。
      if (dur > 3 && !CLOSE_FACE_TYPES.has(shotType)) {
        push('QG_COMBAT_SIZE_TOO_LONG',
          `打戏「${shotType}」持续 ${dur}s（同景别参考上限 3s，近景/特写除外）——同一景别停太久打戏会"软"；在 3s 内切一次景别（全景↔近景↔特写），或用运镜带出节奏`,
          label)
      }
      // B5b 尺度四件套：大招/法术类镜一句内四维齐全。
      if (COMBAT_ULT_RE.test(text)) {
        const missing = SCALE_QUAD.filter(([, re]) => !re.test(text)).map(([n]) => n)
        if (missing.length) {
          push('QG_COMBAT_SCALE_QUAD',
            `大招/法术镜缺尺度四件套中的【${missing.join('、')}】——四维（画框分数占比/宏观量级/参照物/人物位置占比）缺一即废句，模型会自由发挥大小（打戏规则·4.5 特效尺度四件套）；补齐示例："占画面七成、宽达上百米、比城楼还高、人物仅千分之一画幅"`,
            label)
        }
      }
    })

    // ── ⑧⑨ 段级：台词密度下限 + 固定连排 ─────────────────
    for (const seg of segs) {
      const shots = Array.isArray(seg.shots) ? seg.shots : []
      if (!shots.length) continue
      segmentAnchor = shotLabel(shots[0], 0)
      const dlgShots = shots.filter((s) => dialogueLines(s).length > 0)
      const isDlgSeg = dlgShots.length >= 2

      const dur = numOf(seg, 'duration') || shots.reduce((a, s) => a + numOf(s, 'duration'), 0)
      if (isDlgSeg && dur >= 6) {
        const chars = shots.reduce((a, s) => a + dialogueLines(s).reduce((b, l) => b + spokenLen(l.text), 0), 0)
        const allDlg = shots.every((s) => dialogueLines(s).length > 0)
        const rate = chars / dur
        const minRate = allDlg && dlgShots.length >= 3 ? 2.0 : 1.2
        if (rate < minRate) {
          push('QG_DIALOGUE_DENSITY',
            `本段对话密度约 ${rate.toFixed(1)} 字/秒（参考下限 ${minRate}，共 ${chars} 字 / ${dur}s）——平台锁定剧本台词原文与句数，不可加台词或拆句；可在不改台词的前提下调整切点位置、收短无台词空转段，若剧本本段台词量本身偏少可忽略本提示`, '')
        }
        // ㉖ 零语气词（机检 C28b）：对话段台词 ≥40 字且「啊/吧/呢/嘛」类句尾助词
        // 数为 0——人说话不可能整段无语气词，这是机械化台词最典型的指纹。
        const allText = shots.flatMap((s) => dialogueLines(s).map((l) => l.text)).join('')
        if (chars >= 40 && !PARTICLE_RE.test(allText)) {
          push('QG_DIALOGUE_NO_PARTICLE',
            `本段对话 ${chars} 字且零语气词（啊/吧/呢/嘛/呀/哦…一个都没有）——台词按契约锁定不得擅改原文，本条仅作语言风格提示；若剧本原文即为简洁短句风格可忽略，勿在分镜中自行加词`, '')
        }

        // A2 开口次数下限（dialogue-speed-check.md:75-78）：对话段 15s ≥6 次开口，
        // 混合段 15s ≥3 次。密度只看字数——一个人长篇独白也能过密度关，但观众看到的是
        // 单人干说；开口次数保证正反打的"回合感"。按段时长等比折算。
        const opens = shots.reduce((a, s) => a + dialogueLines(s).length, 0)
        const fullDlgSeg = allDlg && dlgShots.length >= 3
        const minOpens = Math.max(1, Math.round((dur / 15) * (fullDlgSeg ? 6 : 3)))
        if (opens < minOpens) {
          push('QG_DIALOGUE_OPEN_COUNT',
            `本段 ${dur}s 只有 ${opens} 次开口（参考下限 ${minOpens} 次；${fullDlgSeg ? '对话段 15s ≥6 次' : '混合段 15s ≥3 次'}）——开口次数受剧本台词句数约束，不可新增台词或拆句；可用无台词反应镜切换视觉焦点（无台词镜参考 ≤3s），剧本台词回合本身少时可忽略本提示`, '')
        }
      }

      // ── C27d 站桩式对话（Skill 机检 C27d · 对话戏节奏律 §13.2①）────────
      // 原文判据：「同一说话人连续占据 ≥2 个完整镜行 = 默认判"站桩式对话"、该段重切」。
      // 存在理由：上面的密度/开口次数只看总量，看不出"谁在说"——一个人长篇独白也能双双过线，
      // 但观众看到的是单人干说（Skill 反面稿实证：4 镜/15s、每镜恒 1 人、正反打低频）。
      // 豁免（Skill 明文）：刻意的长独白 / 宣判 / 静场 / 留白段——两类信号任一即跳过：
      //   ① 本段只有 1 名说话人（天然独白，不是"抢不到切点"）；
      //   ② 段文本显式标注静场/宣判/留白/独白/沉默对峙。
      // 打斗段不判对话节奏（含打戏镜即跳过，与 C13 对话段豁免同一裁定哲学）。
      if (isDlgSeg && !shots.some(isCombatShot)) {
        const segText = shots
          .map((s) => `${strOf(s, 'description')} ${strOf(s, 'actionNote', 'action_note')}`)
          .join(' ')
        const isDeclaredStill = /独白|宣判|静场|留白|沉默对峙/.test(segText)
        const segSpeakers = new Set(
          shots.flatMap((s) => dialogueLines(s).map((l) => l.speaker)).filter(Boolean)
        )
        if (!isDeclaredStill && segSpeakers.size >= 2) {
          // 该镜的"独占说话人"：有台词且本镜只有一个说话人才算独占；无台词/多人混说 = '' 打断连排
          const soleSpeaker = (s) => {
            const set = new Set(dialogueLines(s).map((l) => l.speaker).filter(Boolean))
            return set.size === 1 ? [...set][0] : ''
          }
          let streak = 0
          let who = ''
          let start = 0
          const reportStreak = (endExclusive) => {
            if (streak < 2 || !who) return
            const win = shots.slice(start, endExclusive)
            const sizes = new Set(win.map((s) => strOf(s, 'shotType', 'shot_type')).filter(Boolean))
            const angles = new Set(win.map((s) => strOf(s, 'cameraAngle', 'camera_angle')).filter(Boolean))
            // §13.2① 废切：一次切镜至少换一个变量（说话人/景别档/机位角度/主体），
            // 四者全不变却切了 = "只为这句说完了而切"的废切。说话人已由本判据锁定为同一个人，
            // 故此处再看景别档与机位角度是否也纹丝不动——全不动即废切，写进同一条提示里，
            // 不另开码（避免同一次连排被拆成两条互相重复的告警）。
            const staleCut = sizes.size <= 1 && angles.size <= 1
            push('QG_DIALOGUE_STANDOFF',
              `本段「${who}」连续独占 ${streak} 个完整镜行（${win.map((s, k) => shotLabel(s, start + k)).join('→')}）——站桩式对话：对话段的切镜点应是【说话人切换点】，不是"这句说完了"；同一人连着占满两镜读作一个人干说${staleCut ? `；且这 ${streak} 镜的景别档与机位角度也没有变化，属于「废切」（切镜至少换一个变量：说话人 / 景别档 / 机位角度 / 主体）` : ''}。按正反打基础型重切：A 说 → 切 B 反应/回嘴 → 切 A → 切 B（一个来回至少 2 个切点）。刻意的长独白/宣判/静场段可忽略本提示`,
              shotLabel(shots[start], start))
          }
          shots.forEach((s, i) => {
            const sp = soleSpeaker(s)
            if (sp && sp === who) { streak += 1; return }
            reportStreak(i)
            who = sp
            start = i
            streak = sp ? 1 : 0
          })
          reportStreak(shots.length)
        }
      }

      if (!isDlgSeg && shots.length >= 4) {
        let streak = 0
        let worst = 0
        for (const s of shots) {
          if (strOf(s, 'cameraMovement', 'camera_movement').includes('固定')) { streak += 1; worst = Math.max(worst, streak) } else streak = 0
        }
        if (worst >= 3) {
          push('QG_FIXED_STREAK',
            `本段固定运镜连排 ${worst} 镜（非对话段参考线：固定 ≤10% 且禁连排 3 镜）——对话段正反打（固定机位+切镜换嘴）豁免本提示；其余段落可用微运镜替代绝对静止`, '')
        }
      }

      // ── B3 打戏减速器配额（combat-intensity-guardrails.md:54）──────────
      // 黑白闪/定格帧/慢镜都是"减速器"，用一处就从【快】拍时间里扣一处：
      // 15s 片各 ≤1（按段长等比折算）。只对含打戏镜的段生效。
      {
        const combatShotsInSeg = shots.filter(isCombatShot)
        if (combatShotsInSeg.length) {
          const blob = combatShotsInSeg
            .map((s) => `${strOf(s, 'description')} ${strOf(s, 'actionNote', 'action_note')}`)
            .join(' ')
          const cap = Math.max(1, Math.round(dur / 15))
          for (const d of COMBAT_DECEL) {
            const n = d.words.reduce((a, w) => a + (blob.split(w).length - 1), 0)
            if (n > cap) {
              push('QG_COMBAT_DECEL_QUOTA',
                `本段「${d.name}」用了 ${n} 次（${dur}s 段参考上限 ${cap} 次）——黑白闪/定格帧/慢镜是减速器，用多了打戏会"软"（combat-intensity-guardrails:54）；把减速留给真正的命中/爆发点`,
                '')
            }
          }
          // C30f 单向沙包半（core-combat-laws.md §二·1 模式K）：段内 ≥2 名角色时，
          // 受力回执词必须覆盖双方；只有一方挨打 = 单向殴打沙包，打戏毫无爽感。
          // 近似判据：角色名 ±14 字窗口内出现受力回执词 = 该角色有受击反馈。
          // 归属口径：每个受击词向前 12 字找「最近的角色名」= 该词描述的是谁。
          // 不能用「名字 ±N 字窗口」——「甲打中乙，乙闷哼滑退」里甲和乙的窗口会重叠，
          // 把乙的受击算到甲头上（双向被误判为都有回执）。
          const segNames = new Set()
          for (const s of combatShotsInSeg) for (const n of shotCharNames(s)) segNames.add(n)
          const receiptByChar = new Map([...segNames].map((n) => [n, 0]))
          for (const s of combatShotsInSeg) {
            const t = `${strOf(s, 'description')} ${strOf(s, 'actionNote', 'action_note')}`
            for (const w of COMBAT_RECEIPT_WORDS) {
              let from = 0
              for (;;) {
                const idx = t.indexOf(w, from)
                if (idx < 0) break
                from = idx + w.length
                const before = t.slice(Math.max(0, idx - 12), idx)
                let owner = ''
                let ownerPos = -1
                for (const n of segNames) {
                  const pos = before.lastIndexOf(n)
                  if (pos > ownerPos) { ownerPos = pos; owner = n }
                }
                if (owner) receiptByChar.set(owner, (receiptByChar.get(owner) || 0) + 1)
              }
            }
          }
          if (receiptByChar.size >= 2) {
            const zero = [...receiptByChar].filter(([, v]) => v === 0).map(([k]) => k)
            const some = [...receiptByChar].some(([, v]) => v > 0)
            if (some && zero.length) {
              push('QG_COMBAT_ONE_SIDED',
                `本段只有一方有受力回执（${zero.join('、')} 全程无受击反馈）——单向殴打沙包读作"打空气"（双向受力：一方砸碎护甲的同时另一方也要有膝顶/震退/挂彩）；给被动方补至少一次正向威胁或受击回执`,
                '')
            }
          }
        }
      }

      // ── B2c 终结收束四协议（combat-iron-laws 铁律48 / C30g）──────────────
      // 收尾 2~3s 必须从 A 遗物定场 / B 物理抛飞隔离 / C 光粒湮灭 / D 错车硬切 中明确选一——
      // 否则 AI 会在前景平地凭空"闪现"一个跪地的对手（时空穿帮），或两人贴脸架刀对推。
      {
        const combatSeq = shots.filter(isCombatShot)
        if (combatSeq.length >= 2) {
          const last = combatSeq[combatSeq.length - 1]
          const tail = `${strOf(last, 'description')} ${strOf(last, 'actionNote', 'action_note')} ${strOf(last, 'finalFrame', 'final_frame')}`
          const protocols = [
            ['A 遗物定场', /残兵|断剑|断刀|断裂.{0,4}兵器|坑沿|背影.{0,8}残兵/],
            ['B 物理抛飞', /抛飞|轰飞|抛物线|砸嵌|嵌在|横飞.{0,4}米|数十倍纵深/],
            ['C 光粒湮灭', /光粒子|瓦解|湮灭|光雨|化作.{0,6}光粒/],
            ['D 错车硬切', /背向.{0,6}飞出画框|错车|刀光冲镜|剑芒.{0,6}填满|冲镜硬切|背道而驰/],
          ]
          if (!protocols.some(([, re]) => re.test(tail))) {
            push('QG_COMBAT_FINISH_PROTOCOL',
              `打戏段收尾镜没有落四协议之一——收尾 2~3s 必须明确选一：A 遗物定场（只留残兵+胜者背影）/ B 物理抛飞隔离（败者抛物线轰飞到远景）/ C 光粒湮灭（当场化光消散）/ D 错车硬切（背向飞出画框或刀光冲镜硬切）（打戏规则·收束四协议）；否则 AI 会在前景凭空"闪现"一个跪地的对手`,
              shotLabel(last, shots.length - 1))
          }
        }
      }

      // ── G7 段内三连雷同（2026-10-17 对齐 Skill）──────────────────────
      // 来源：快照 storyboard-rules.md:681 段内衔接⑤「不连续 3 镜同景别」+ :180「连续 3 个
      // 镜头不得全部平视正面」。窗口=3 段内扫，与 R2 分工：R2 查相邻两镜「景别+机位」全同
      //（error 级），本条查三连窗口的单调累积（warn 级）——正反打交替（景别在换）不会命中。
      for (let i = 2; i < shots.length; i += 1) {
        const win = [shots[i - 2], shots[i - 1], shots[i]]
        const sizes = win.map((s) => strOf(s, 'shotType', 'shot_type'))
        if (sizes.every(Boolean) && sizes[0] === sizes[1] && sizes[1] === sizes[2]) {
          push('QG_TRIPLE_SAME_SIZE',
            `段内连续 3 镜同景别「${sizes[0]}」（${win.map((s, k) => shotLabel(s, i - 2 + k)).join('→')}）——景别不换气，剪在一起读作画面卡住；至少把其中一镜换到相邻档位`, shotLabel(shots[i], i))
        }
        const allFlat = win.every((s) => {
          // 「平视」的契约写法是留空（生成契约"纯平视只写方向"，doubao normalize 也只透传
          // 枚举值、空不补默认）——故 平视 = 显式'平视' 或 空串，二者都算平视。
          const el = strOf(s, 'cameraElevation', 'camera_elevation')
          return strOf(s, 'cameraAngle', 'camera_angle') === '正面' && (el === '平视' || el === '')
        })
        if (allFlat) {
          push('QG_TRIPLE_FLAT_FRONTAL',
            `段内连续 3 镜全是「正面+平视」——常规机位是呼吸与基准线，连排 3 镜会把baseline拍成流水线；至少给其中一镜换侧45度或带俯仰`, shotLabel(shots[i], i))
        }
      }

      // ── G8 镜长雷同（Skill 机检 C13）───────────────────────────────
      // 同段 ≥4 镜时同值镜长占比 ≥70% → WARN。对话段整体豁免（Skill 2026-10-13 用户裁定：
      // 回合制正反打 2s 一切是标准形态，整齐≠机械等分）——直接复用本循环的 isDlgSeg。
      if (!isDlgSeg && shots.length >= 4) {
        const durs = shots.map((s) => Math.round(numOf(s, 'duration') * 100) / 100).filter((d) => d > 0)
        if (durs.length >= 4) {
          const cnt = new Map()
          for (const d of durs) cnt.set(d, (cnt.get(d) || 0) + 1)
          const [topDur, topN] = [...cnt.entries()].sort((a, b) => b[1] - a[1])[0]
          const ratio = topN / durs.length
          if (ratio >= 0.7) {
            push('QG_DURATION_MONOTONY',
              `本段镜长雷同：${topN}/${durs.length} 镜均为 ${topDur}s（占比 ${Math.round(ratio * 100)}%，参考线 <70%）——节奏缺乏快慢呼吸；镜长应按台词字数÷语速+情绪节拍倒推，禁机械等分`, '')
          }
        }
      }

      // ── A4 无台词镜 >3s（dialogue-speed-check.md:62）──────────────────
      // 口径（故意，勿改回无差别版）：**只查多镜段内**。单镜段一镜即整段，平台生成
      // 通道硬下限 4s（config.video.shotDurationMin，<4s 官方 400 打回）——对单镜段
      // 要求 ≤3s 是物理不可能的死要求，与 G9 单镜段豁免同一裁定哲学。
      // 多镜段里无台词镜 >3s 才是真节奏问题（有切点可调，改了有落点）。
      // 噪声控制：同段多镜命中合并为一条，列镜号。
      if (shots.length >= 2) {
        const longSilent = shots
          .map((s, i) => ({ s, i }))
          .filter(({ s }) => numOf(s, 'duration') > 3 && dialogueLines(s).length === 0)
        if (longSilent.length) {
          push('QG_NO_DIALOGUE_TOO_LONG',
            `段内 ${longSilent.length} 个无台词镜超过 3s（${longSilent.map(({ s, i }) => `${shotLabel(s, i)}镜 ${numOf(s, 'duration')}s`).join('、')}）——无台词/无内心独白的镜头 ≤3s，超过会把节拍拖成"停住了"（dialogue-speed-check:62）；缩短到 3s、拆两镜，或补一句台词/画外音。单镜段不适用本条（生成下限 4s），刻意的氛围长镜可忽略本提示`,
            longSilent[0] ? shotLabel(longSilent[0].s, longSilent[0].i) : '')
        }
      }

      // ── G9 单镜过长（Skill 机检 C10 talking head）───────────────────
      // 多镜段内单镜 >6s → WARN（单镜预算 3~5s，长台词应拆 2~3 镜正反打/反应镜头）。
      // 口径差异（故意，勿改回无差别版）：单镜段（一段一镜）走平台自己的 4-15s 段上限，
      // 不归本条——否则与 segmentCutRule 的 15s 上限直接打架（差距清单 G9 注记「只报不改」）。
      if (shots.length >= 2) {
        shots.forEach((s, i) => {
          const d = numOf(s, 'duration')
          if (d > 6) {
            push('QG_LONG_SHOT',
              `单镜 ${d}s 超过 6s（talking head 风险）——多镜段内单镜预算 3~5s，长台词/长动作按拆镜处理（正反打/反应镜头/切插入镜），不要一镜硬扛`, shotLabel(s, i))
          }
        })
      }

      // ── 段末镜景别（Skill segment-splicing.md §二：末镜须装下全员，以中全景/中景
      // 为主，最远不得超出全景——过近装不下在场人物，过远脸不可辨、作为下段参考图伤
      // "主角脸一致"。段缝衔接靠截段末帧给下段当开场画面，两头都废截帧）。
      // 只查多镜段（单镜段一镜即整段，末镜=首镜，景别由段内叙事决定，无"收尾景别"可调）。
      // 情绪特写收尾是有意设计 → WARN 提示 + 豁免口径，不阻断。
      if (shots.length >= 2) {
        const lastIdx = shots.length - 1
        const lastType = strOf(shots[lastIdx], 'shotType', 'shot_type')
        const tooClose = CLOSE_FACE_TYPES.has(lastType) // 特写/大特写/近景/中近景
        const tooFar = END_FAR_TYPES.has(lastType) // 远景/大远景/大全景
        if (tooClose || tooFar) {
          push('QG_SEGMENT_END_SIZE',
            `段末镜是「${lastType}」——${tooClose ? '景别过近，装不下本段在场人物，截帧不可用' : '景别过远，人物脸不可辨，作为下段参考图会伤主角脸一致'}；末镜景别以中全景/中景为主、最远不超全景。若本段以情绪特写收尾是有意设计，可忽略本提示`,
            shotLabel(shots[lastIdx], lastIdx))
        }
      }

      // ── ⑩⑪ 多说话人声音路由（H3 官方已知缺陷 issue #17 · open 未修复）──────
      // 模型按粗声学特征（音高/共振峰）分人而非按提示词绑定：同性别多说话人声音身份
      // 互串为官方确认缺陷（付费闭源版同样复现）。此处只做 WARN 级提示（只报不改）。
      const voiceSeq = []
      for (const s of shots) {
        for (const l of dialogueLines(s)) if (l.speaker) voiceSeq.push(l.speaker)
      }
      const speakers = [...new Set(voiceSeq)]
      if (speakers.length >= 2) {
        push('QG_VOICE_MULTI_SPEAKER',
          `本段有 ${speakers.length} 位说话人（${speakers.join('、')}）——H3 官方已知缺陷：多说话人声音身份会互串，同性别必崩。缓解：① 同段说话人的音色/音高/语速反着写（声学画像拉满对比）；② 能拆段就「一段一开口者」；③ 非对白人声词（轻笑/抽气/窃语）清理进环境音，别留在台词里；音色克隆用户不受本提示影响`, '')
        // 声音只前进不回头：A→B→A 恢复旧声音必翻车（官方社区 workaround = 换新音频槽位）
        let hasReturn = false
        for (let i = 1; i < voiceSeq.length && !hasReturn; i++) {
          const j = voiceSeq.indexOf(voiceSeq[i])
          if (j >= 0 && j < i && voiceSeq.slice(j + 1, i).some((x) => x !== voiceSeq[i])) hasReturn = true
        }
        if (hasReturn) {
          push('QG_VOICE_RETURN',
            `本段说话人顺序出现「A→B→A」声音回头（${voiceSeq.join('→')}）——实测恢复旧声音必翻车；建议调整台词顺序让声音只前进不回头，或在回头处拆段`, '')
        }
      }

      // ── E12 画外声（VO/OS）配额（vo-os-weaving.md:22,25,100）────────────
      // ①字数：15s 段 VO+OS ≤20 字（按段长等比折算）；②占比：占声音容量 ≤30%；
      // ③禁连排：相邻两镜都排画外声 = "听书感"。flag 取 dialogue JSON 的
      // offscreen/voiceover 布尔（dialogueLines 已解析）。
      const osvoByShot = shots.map((s) => dialogueLines(s).filter((l) => l.offscreen || l.voiceover))
      const osvoChars = osvoByShot.flat().reduce((a, l) => a + spokenLen(l.text), 0)
      if (osvoChars > 0) {
        const capChars = Math.max(1, Math.round((dur / 15) * 20))
        if (osvoChars > capChars) {
          push('QG_VO_OS_QUOTA',
            `本段画外声（VO/OS）${osvoChars} 字（15s 段上限 20 字，本段 ${dur}s 折算上限 ${capChars} 字）——画外声一多完播率死在"听书感"（vo-os-weaving:22）；把信息改由画面动作/台词承载，画外声只留最关键的一句`, '')
        }
        // 占比口径：Skill 的 30% 是「占声音容量（时长侧）」——用台词总字数做近似时，
        // 极小样本会把「2 字 OS / 4 字总台词」算成 50% 假阳性，故设 20 字最小样本门槛。
        const allSpoken = shots.reduce((a, s) => a + dialogueLines(s).reduce((b, l) => b + spokenLen(l.text), 0), 0)
        if (allSpoken >= 20 && osvoChars / allSpoken > 0.3) {
          push('QG_VO_OS_QUOTA',
            `本段画外声占声音容量 ${Math.round((osvoChars / allSpoken) * 100)}%（参考上限 30%）——旁白/独白超过三成，戏就变成"配音朗诵"（vo-os-weaving:22）；转一部分成画内台词或纯画面表达`, '')
        }
        for (let i = 1; i < shots.length; i++) {
          if (osvoByShot[i].length && osvoByShot[i - 1].length) {
            push('QG_VO_OS_STREAK',
              `相邻两镜都排了画外声（镜${shotLabel(shots[i - 1], i - 1)}→镜${shotLabel(shots[i], i)}）——画外声禁连排（vo-os-weaving:100）；把其中一镜改成画内开口，或让中间隔一个纯画面镜`, shotLabel(shots[i], i))
            break
          }
        }
      }
    }
  }

  // ── 闪黑转场配额（平台规则，快照未收录此条，无文档章节可指）
  // 解析统一走 postHooks.parseTransition（2026-11-18 收口，审计 A4）：此前自维护
  // TECH_TRANSITION_WORDS 子串表，与 validator G2（parseTransition 全字匹配）两套口径——
  // 叠化只有这里看得见、音桥只有 G2 看得见，同一镜两侧结论不同。
  // 只认 transition_in 字段；空镜过渡（kind='empty'）不占技巧型名额（其单集 ≤3 配额由
  // QG_EMPTY_TRANSITION_OVER_QUOTA 单列，避免同一镜被两套配额双报）。闪黑 ≤1 次按
  // flash 手法的原文判定保留。
  // 2026-12-20 收口：技巧型转场的全集 ≤3 处与段内连用 ≥2 处统一由校验器 G2 判定。
  // 本段原先也按「场」检查相邻镜并在单集超限时再报一次，与 G2 的「段」粒度不同、
  // 同一违规会出现两条告警；现只保留 G2 没有的闪黑次数配额，代码名保持不变。
  {
    let flashBlack = 0
    for (const scene of scenes) {
      const shots = Array.isArray(scene?.shots) ? scene.shots : []
      for (const s of shots) {
        const raw = valueOf(s, 'transitionIn', 'transition_in')
        const p = parseTransition(raw)
        const isTech = p.className === 'technique' && p.technique?.kind !== 'empty'
        if (!isTech) continue
        if (p.technique?.id === 'flash' && /闪黑/.test(String(raw || ''))) flashBlack += 1
      }
    }
    if (flashBlack > 1) {
      push('QG_TECH_TRANSITION_QUOTA',
        `全集用了 ${flashBlack} 次闪黑（上限 1 次/集）——闪黑是分幕级手法，一集用两次以上观众会读作"卡带"`, '')
    }
  }
  // ── C1 台词完整性（4-gram 覆盖率，sd-feed-engine/scripts/script_feed_diff.py 同口径）──
  // 剧本「」台词逐句对分镜台词池做 4-gram 覆盖率：<0.5 = 缺失/改写，0.5~0.85 = 部分改动。
  // 对拆镜友好（台词拆到两镜仍能覆盖）；平台台词是结构化 JSON，此处只比文本、不看说话人。
  if (options.script) {
    // 标注行排除（2026-10-28）：△/∆ 开头的行是动作/舞台指示/全局注行，其「」里是
    // 术语或拟声（「惊险预演」「咔嚓」「实拍版」），不是角色台词——台词行从不以
    // △/∆ 开头（2026-11-12 补 ∆：定格行「∆定格：…」曾被兜底提取当台词，误报 LINE_LOSS）。
    const isAnnotationLine = (l) => /^\s*[△∆]/.test(l)
      || /^\s*(?:\*\*)?(?:结构|声音|字幕|片名|一句话钩子)\s*[：:]/.test(l)
    const scriptLines = [...String(options.script).split('\n').filter((l) => !isAnnotationLine(l)).join('\n')
      .matchAll(/[「“]([^」”]{2,80})[」”]/g)]
      .map((m) => m[1].trim())
      .filter(Boolean)
    // 红果格式对白无引号（角色（提示）：台词），「」提取会漏——无「」引号时补充
    // DIALOGUE_LINE_RE 提取说话人台词（覆盖无引号/直引号对白行），否则红果轨道
    // C1 台词完整性对账空转。有「」引号的平台剧本维持现有提取，行为不变。
    if (!scriptLines.length) {
      for (const l of String(options.script).split('\n').filter((x) => !isAnnotationLine(x))) {
        const m = l.match(DIALOGUE_LINE_RE)
        if (m) {
          const s = String(m[4] ?? m[5] ?? '').trim()
          if (s) scriptLines.push(s)
        }
      }
    }
    const pool = scenes
      .flatMap((sc) => (Array.isArray(sc?.shots) ? sc.shots : []))
      .flatMap((s) => dialogueLines(s).map((l) => l.text))
      .join('')
    if (scriptLines.length && pool) {
      const lost = []
      const drifted = []
      for (const line of scriptLines) {
        const cov = ngramCoverage(line, pool)
        if (cov < 0.5) lost.push(line)
        else if (cov < 0.85) drifted.push(line)
      }
      if (lost.length) {
        push('QG_DIALOGUE_LINE_LOSS',
          `剧本有 ${lost.length} 句台词在分镜里找不到（4-gram 覆盖率 <50%）：${lost.slice(0, 3).map((l) => `「${l.slice(0, 16)}」`).join('')}${lost.length > 3 ? '…' : ''}——台词必须逐字保留，缺一句就是丢戏（台词完整性）；确认是拆镜拆丢了还是改写时删掉了`,
          '')
      }
      if (drifted.length) {
        push('QG_DIALOGUE_LINE_DRIFT',
          `剧本有 ${drifted.length} 句台词在分镜里只保留了部分字样（覆盖率 50%~85%）：${drifted.slice(0, 3).map((l) => `「${l.slice(0, 16)}」`).join('')}${drifted.length > 3 ? '…' : ''}——台词逐字保留是硬口径；拆镜允许但用词不得改，请核对是否被"精简"过`,
          '')
      }
    }
  }

  // ⑰ 重技法名额（集级 + 单场级）：技法是"全片共享的票"，必须跨场统计，不能按场算完就丢。
  warnings.push(...techniqueQuotaWarnings(scenes))

  // ⑱ D 锁③ 空镜过渡配额（单集 ≤3 处，Skill segment-splicing §三）：
  // 空镜是稀缺资源，过多会让节奏散；前 3 个合规，第 4 个起逐个告警。
  warnings.push(...emptyTransitionQuotaWarnings(scenes))

  // ⑲（年代锚/世界锚卡机检已于 2026-10-23 随三件套整体下线：零使用 + 零命中）

  // ⑳ L3 C23 画风锁七条（C23a/C23c/C23d2/C23e/C23f；C23b 平台无落点、C23d1 保存时已拦）
  // 全部"画风锁稿专属"= 天然触发式：只在项目绑了画风预设时判 C23a/C23d2，其余逐镜判渲染负载。
  const allShotsFlat = []
  for (const scene of scenes || []) {
    for (const s of (Array.isArray(scene?.shots) ? scene.shots : [])) allShotsFlat.push(s)
  }
  const rosterNames = (Array.isArray(options.characters) ? options.characters : [])
    .map((c) => String(c?.name || '').trim())
    .filter(Boolean)
  const c23 = styleLockChecks({
    styleLabel: options.styleLabel || '',
    slotsJson: options.styleSlotsJson || '',
    presetSource: options.stylePresetSource || '',
    shots: allShotsFlat,
    roster: rosterNames,
    combatFit: options.combatFit || '',
  })
  for (const item of c23) {
    warnings.push({ code: `QG_${item.code}`, message: item.message, shotNumber: item.shotNumber || '' })
  }

  // 兜底锚定（见函数头注）：直推数组的集级条目（如重技法名额）仍可能为空——
  // 统一挂全集首镜，确保没有一条告警因为 shotNumber='' 被界面丢弃。
  const epAnchor = firstShotOfEpisode()
  if (epAnchor) for (const w of warnings) if (!w.shotNumber) w.shotNumber = epAnchor

  return warnings
}
