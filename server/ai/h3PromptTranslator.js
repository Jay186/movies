
import { chatCompletion } from './doubao.js'
import crypto from 'node:crypto'
import { CJK_DIRTY_RE, hasCjkOutsideDialogue, stripDialogueBlocks, applyAssetNameMap, parseLlmJson, GOAL_ZH_NONE_SEG_RE } from './shared.js'

// 译文里的否定词（Skill H13 硬词根）：H3 会丢掉否定词、把被否定的对象画出来
//（平台自身实证见 translateFieldFallback 提示词注释：段 539 镜 2-2 的 never releases）。
// 2026-12-22 先落软告警（可见、不拦出片）；升级为硬门（触发定向修复 + 正向兜底）需先实测修复收敛率。
const OUTPUT_NEGATION_RE = /\b(?:not|never|without|avoid|nothing|nobody|no one|don't|doesn't|isn't|aren't|won't|cannot|can't|lack|no)\b/i
import fs from 'node:fs'
import path from 'node:path'
import { tasksDir } from '../paths.js'
import { config } from '../config.js'
import { OFFSCREEN_STATE_MARKERS_CN, filterOffscreenStateEntries } from './videoSemantics.js'
import { recordAlert } from './alerts.js'
import { englishWordCount } from './promptBudget.js'
import { RULE_REGISTRY } from './ruleRegistry.js'

// 景别英文映射已抽到 ai/shotTypes.js，与归一档位表 / 提示词枚举共用同一份数据。
// 映射口径说明（原注释保留）：
// 出片模型官方未给景别枚举表，官方范例只出现过 4 个景别词：
//   medium-wide shot · medium shot · close-up · extreme close-up
// 故映射以"官方范例原词 + 导演语义"双重对齐，避免整体上移一级：
//   近景 = 半身/胸上景 → medium close-up（MCU）
//   特写 = 看脸/细节   → close-up（CU，官方原词）
//   大特写 = 更极端    → extreme close-up（ECU，唯一入口）
export { translateShotSize } from './shotTypes.js'
// 语气/情绪词表单点事实源在 toneLexicon.js（叶子模块，供 quantGuardrails 无循环依赖复用）
export { translateTone } from './toneLexicon.js'

// ── 台词语言标签（<d>[Language] ...）────────────────────────────────────
// 官方 base-en.txt §4.4："Inside <d>, include only the language tag and the actual
// user-provided spoken content"；ref-en §5.1："Write dialogue and lyrics as
// <d>[Language] ...</d>"。官方示例出现过 [English]；语言名须反映台词实际语言，
// 标错会导致 H3 按错误语言处理音色与口型。
// 判定用确定性字符统计，不做语义猜测；无法判定时回退 [Chinese]
// （与旧硬编码行为一致——本项目台词以中文为绝对主体）。
// 语言名取 ISO 639 英文名首字母大写形式（Chinese/English/Japanese/Korean/Spanish）。
export function detectDialogueLang(text) {
  const s = String(text ?? '')
  if (!s.trim()) return 'Chinese'

  const kana = (s.match(/[\u3040-\u30ff]/g) || []).length
  const hangul = (s.match(/[\uac00-\ud7af]/g) || []).length
  const cjk = (s.match(/[\u4e00-\u9fff]/g) || []).length
  // 拉丁按「词」计（连续字母串=1 词），汉字按「字」计——单字与单词的信息量相当，
  // 按字符比会天然偏向冗长的拉丁拼写（「这个 plan 很 good 吧」4 汉字 vs 8 拉丁字母
  // 会误判英文；按词则 4 vs 2 正确判中文）。
  const latinWords = (s.match(/[A-Za-zÀ-ÿ]+/g) || []).length
  // 西语特征（官方提示词指南提及中文/英文双语之外的标记需求场景）
  const spanish = /[ñÑ¿¡]|\b(qué|cómo|dónde|está|muy|pero|porque|gracias|señor|señora)\b/i.test(s)

  if (kana > 0 && kana >= cjk / 2) return 'Japanese'   // 假名为主或假名汉字混排 → 日语
  if (hangul > 0 && hangul >= cjk) return 'Korean'      // 谚文不少于汉字 → 韩语（谚文为主）
  if (cjk > 0 && cjk >= latinWords) return 'Chinese'    // 汉字词数不少于拉丁词 → 中文
  if (latinWords > 0) return spanish ? 'Spanish' : 'English'
  // 纯数字/符号/空白：无法判定，回退
  return 'Chinese'
}


// MiniMax H3 官方 camera-motion 三维语法（base-en.txt §4.3）：
//   Motion type: Zoom In/Out · Push In/Pull Out · Pan Left/Right · Truck Left/Right ·
//                Tilt Up/Down · Pedestal Up/Down · Arc Shot · Tracking Shot · Static Shot ·
//                Shake Slightly/Strongly · POV · Roll Clockwise/Counterclockwise
//   Amplitude:   仅 with small amplitude / with large amplitude（中等幅度=省略不写）
//   Speed:       仅 at slow speed / at fast speed（常速=省略不写）
// 本表只输出官方枚举值；方向是 Pan/Truck/Pedestal 的必选组成部分（Left/Right、Up/Down）。
// 中文词未指明方向时，取一个官方方向的默认值，绝不臆造 medium amplitude / 自由速度描述。
const CAMERA_MAP = {
  // 官方枚举为 Static Shot；不再追加官方没有的 "with no camera movement throughout" 尾句。
  '固定': 'holds a static shot',
  '静止': 'holds a static shot',
  '静态': 'holds a static shot',
  '不动': 'holds a static shot',
  '推近': 'pushes in with small amplitude at slow speed',
  '推': 'pushes in with small amplitude at slow speed',
  '推镜头': 'pushes in with small amplitude at slow speed',
  '拉近': 'pushes in with small amplitude at slow speed',
  '拉远': 'pulls out with small amplitude at slow speed',
  '拉': 'pulls out with small amplitude at slow speed',
  '拉镜头': 'pulls out with small amplitude at slow speed',
  '变焦': 'zooms in with small amplitude at slow speed',
  '变焦推近': 'zooms in with small amplitude at slow speed',
  '推焦': 'zooms in with small amplitude at slow speed',
  '变焦拉远': 'zooms out with small amplitude at slow speed',
  '拉焦': 'zooms out with small amplitude at slow speed',
  '横摇': 'pans left with small amplitude at slow speed',
  '摇镜头': 'pans left with small amplitude at slow speed',
  '左摇': 'pans left with small amplitude at slow speed',
  '右摇': 'pans right with small amplitude at slow speed',
  // ── 补漏（2026-10-14）───────────────────────────────────────────────────────
  // 全库扫描 shots.camera_movement：唯一取值 16 个，本表只能覆盖 10 个，漏网 6 个。
  // 影响 8 个镜头。漏网原因不是"分镜没写"，而是**值写了对不上**。
  // 精确键缺失，且子串兜底要求 `key.includes(映射值)`——"摇镜".includes("摇镜头") 是 false。
  // 于是 translateCameraMovement 静默返回 ''，compileShot 里 `if (cameraMove)` 直接跳过，
  // 该镜整段运镜句消失，违反 base-en §4.3「每镜须明确 运动类型 + 幅度 + 速度」。
  // 补齐取值全部落在官方 §4.3 的 12 类运动类型枚举内，不新造词；原词未指明方向时
  // 沿用本表既有惯例（「摇镜头」取 Pan Left）取一个官方默认方向，与既有注释一致。
  '摇镜': 'pans left with small amplitude at slow speed',
  '微摇': 'pans left with small amplitude at slow speed',
  '缓慢摇镜': 'pans left with small amplitude at slow speed',
  // 「俯仰」= 上下摇，属官方 Tilt；原词未指明方向，依惯例取 Tilt Up。
  '俯仰': 'tilts up with small amplitude at slow speed',
  // 官方枚举无 Drift。「微漂移」是手持式极小幅游移，最接近的官方类型是水平小幅平移。
  '微漂移': 'trucks left with small amplitude at slow speed',
  // 「焦点转换」不是焦点/景深变化，**不属于** base-en §4.3 的镜头运动维度（官方枚举为 Rack
  // Focus）。焦点转换时机位与镜头位置并不移动，故按官方 Static Shot 定义
  // "The camera position and lens remain still"）登记；焦点变化本身应由 shots.depth_of_field
  // 表达，不是运镜字段的职责——此处只保证运镜维度不缺失，不冒充焦点指令。
  '焦点转换': 'holds a static shot',
  '摇上': 'tilts up with small amplitude at slow speed',
  '摇下': 'tilts down with small amplitude at slow speed',
  '上摇': 'tilts up with small amplitude at slow speed',
  '下摇': 'tilts down with small amplitude at slow speed',
  '横移': 'trucks left with small amplitude at slow speed',
  '平移': 'trucks left with small amplitude at slow speed',
  '移镜': 'trucks left with small amplitude at slow speed',
  '左移': 'trucks left with small amplitude at slow speed',
  '右移': 'trucks right with small amplitude at slow speed',
  '升降': 'pedestals up with small amplitude at slow speed',
  '升降镜头': 'pedestals up with small amplitude at slow speed',
  '升高': 'pedestals up with small amplitude at slow speed',
  '降低': 'pedestals down with small amplitude at slow speed',
  '升镜': 'pedestals up with small amplitude at slow speed',
  '降镜': 'pedestals down with small amplitude at slow speed',
  '环绕': 'arcs around the subject with small amplitude at slow speed',
  '环摇': 'arcs around the subject with small amplitude at slow speed',
  '绕拍': 'arcs around the subject with small amplitude at slow speed',
  '弧形环绕': 'arcs around the subject with small amplitude at slow speed',
  // 裸「弧形」（QG_TECHNIQUE_QUOTA 环绕项词表含它）：单写时也落到 Arc，不留翻译空窗。
  '弧形': 'arcs around the subject with small amplitude at slow speed',
  '跟拍': 'tracks the subject with small amplitude',
  '跟随': 'tracks the subject with small amplitude',
  '跟镜': 'tracks the subject with small amplitude',
  '跟移': 'tracks the subject with small amplitude',
  // 官方 §4.3 运动类型枚举无 Dolly 型；中文「推轨/滑轨/轨道」在实拍里就是推/移，
  // 按官方枚举落到 Push In / Truck，不再自造 "on a dolly" / "along a dolly track"。
  '推轨': 'pushes in with small amplitude at slow speed',
  '滑轨': 'trucks right with small amplitude at slow speed',
  '轨道': 'trucks right with small amplitude at slow speed',
  // 官方运动类型枚举无 handheld / shoulder-mounted 修饰语；手持感由 Shake Slightly/Strongly 承担。
  '手持': 'shakes slightly',
  '手持跟拍': 'shakes slightly while tracking the subject with small amplitude',
  '肩扛': 'shakes slightly',
  '轻微晃动': 'shakes slightly',
  '剧烈晃动': 'shakes strongly',
  '强烈晃动': 'shakes strongly',
  // 「Snorricam/背负式」: 身体绑定机位（主体稳定、背景晃动），官方枚举无绑具类机位；
  // 其标志性视觉是"随主体移动 + 晃动"，按「手持跟拍」先例落到 Shake + Tracking 组合。
  // （QG_TECHNIQUE_QUOTA 词表含 snorricam/背负式，2026-10-17 复核时发现配额计数有、翻译无。）
  '背负式': 'shakes slightly while tracking the subject with small amplitude',
  '背负式跟拍': 'shakes slightly while tracking the subject with small amplitude',
  'Snorricam': 'shakes slightly while tracking the subject with small amplitude',
  'snorricam': 'shakes slightly while tracking the subject with small amplitude',
  // 官方枚举有 POV（语义即"主体视点"）；不再追加官方没有的 "from the subject eyeline"。
  'POV': 'holds a POV shot',
  '主观': 'holds a POV shot',
  '主观镜头': 'holds a POV shot',
  '第一人称': 'holds a POV shot',
  '旋转': 'rolls clockwise around the lens axis with small amplitude at slow speed',
  '旋转镜头': 'rolls clockwise around the lens axis with small amplitude at slow speed',
  '滚转': 'rolls clockwise around the lens axis with small amplitude at slow speed',

  // ── 补漏（2026-10-17，对齐 QG_TECHNIQUE_QUOTA 技法名额词表）───────────────────
  // quantGuardrails 的名额检查已覆盖下列 4 词（荷兰角/滑动变焦/鱼眼/摇臂），但本表此前
  // 无映射：分镜写了会被集级校验计数，出片侧却因 translateCameraMovement 返回 '' 静默丢
  // 整段运镜句（同 2026-10-14 补漏的漏网机理）。补齐原则不变：全部落官方 §4.3 枚举，不自造词。
  // 「荷兰角」: 沿镜头轴滚转的倾斜构图，官方 Roll 枚举即此技法；原词未指明方向，依惯例取顺时针。
  '荷兰角': 'rolls clockwise around the lens axis with small amplitude at slow speed',
  // 「滑动变焦」(dolly zoom)：官方枚举无对应。其本质是变焦维度的操作（变焦与机位推拉反向
  // 补偿），落到官方 Zoom；原词未指明 in/out，依「变焦」惯例取 zooms in。背景拉伸的标志性
  // 效果 H3 无表达维度，属已知语义折损——该技法被名额限制 1 次/集，折损面可控。
  '滑动变焦': 'zooms in with small amplitude at slow speed',
  '希区柯克变焦': 'zooms in with small amplitude at slow speed',
  // 「鱼眼」: 镜头焦距/畸变属性，不属于运镜维度（同上方「焦点转换」先例）：机位与镜头位置
  // 不移动，按官方 Static Shot 定义登记，保证运镜维度不缺失；畸变风格无对应字段，不冒充
  // 运镜指令。
  '鱼眼': 'holds a static shot',
  '鱼眼镜头': 'holds a static shot',
  // 「摇臂」(crane/jib)：官方枚举无 Crane。摇臂本质是大幅垂直升降（可叠加弧线），最接近的
  // 官方类型是 Pedestal；与「升降」（small/slow）区分，取其大幅特征；方向未指明取 Up。
  '摇臂': 'pedestals up with large amplitude at slow speed',
  '摇臂镜头': 'pedestals up with large amplitude at slow speed',

  // —— 幅度/速度变体：对齐官方三维语法（只有 small/large × slow/fast 四种组合，无 medium）。
  '急推': 'pushes in with large amplitude at fast speed',
  '猛推': 'pushes in with large amplitude at fast speed',
  '快推': 'pushes in with large amplitude at fast speed',
  '缓推': 'pushes in with small amplitude at slow speed',
  '大范围推近': 'pushes in with large amplitude at slow speed',
  '急拉': 'pulls out with large amplitude at fast speed',
  '快拉': 'pulls out with large amplitude at fast speed',
  '缓拉': 'pulls out with small amplitude at slow speed',
  '大范围拉远': 'pulls out with large amplitude at slow speed',
  // 变焦无方向语义：中文「急/缓变焦」只表达速度快慢，不指定推拉方向，故此处不做 in/out 单向。
  '急变焦': 'zooms in with large amplitude at fast speed',
  '缓变焦': 'zooms in with small amplitude at slow speed',
  '急摇': 'pans left with large amplitude at fast speed',
  '快甩': 'pans left with large amplitude at fast speed',
  '缓摇': 'pans left with small amplitude at slow speed',
  '快摇左': 'pans left with large amplitude at fast speed',
  '快摇右': 'pans right with large amplitude at fast speed',
  '缓摇左': 'pans left with small amplitude at slow speed',
  '缓摇右': 'pans right with small amplitude at slow speed',
  '大范围摇': 'pans left with large amplitude at slow speed',
  '急移左': 'trucks left with large amplitude at fast speed',
  '急移右': 'trucks right with large amplitude at fast speed',
  '快移左': 'trucks left with large amplitude at fast speed',
  '快移右': 'trucks right with large amplitude at fast speed',
  '缓移左': 'trucks left with small amplitude at slow speed',
  '缓移右': 'trucks right with small amplitude at slow speed',
  '急摇上': 'tilts up with large amplitude at fast speed',
  '急摇下': 'tilts down with large amplitude at fast speed',
  '缓摇上': 'tilts up with small amplitude at slow speed',
  '缓摇下': 'tilts down with small amplitude at slow speed',
  '急升': 'pedestals up with large amplitude at fast speed',
  '急降': 'pedestals down with large amplitude at fast speed',
  '缓升': 'pedestals up with small amplitude at slow speed',
  '缓降': 'pedestals down with small amplitude at slow speed',
  '急环绕': 'arcs around the subject with large amplitude at fast speed',
  '快环绕': 'arcs around the subject with large amplitude at fast speed',
  '缓环绕': 'arcs around the subject with small amplitude at slow speed',
  '急跟': 'tracks the subject with large amplitude at fast speed',
  '快跟': 'tracks the subject with large amplitude at fast speed',
  '缓跟': 'tracks the subject with small amplitude at slow speed',
  '急旋转': 'rolls clockwise around the lens axis with large amplitude at fast speed',
  '缓旋转': 'rolls clockwise around the lens axis with small amplitude at slow speed',
  '剧烈手持跟拍': 'shakes strongly while tracking the subject with small amplitude',

  // ── 规则枚举标准词的精确键（storyboard-rules §五 运镜枚举）──────────────────
  // 枚举里的标准词此前只有一部分在本表有精确键，其余靠下方单字子串兜底：
  // 「缓慢推拉」按字序碰巧命中「推」、「手持晃动」命中「手持」——结果对，但取决于键的书写顺序；
  // 「竖移」更是连单字都命不中，整句运镜静默丢失（同 2026-10-14 补漏的漏网机理）。
  // 这里逐个登记为精确键，英文取值与此前兜底结果一致（竖移由「丢失」改为有值）。
  // 「缓慢推拉」本身不带方向：默认落到 Push In，与此前行为一致，不新增任何猜测；方向应由计划层
  // 写明（缓慢推镜 / 缓慢拉镜，见 cameraMovement.js），没写方向时由量化提醒指出。
  '缓慢推拉': 'pushes in with small amplitude at slow speed',
  '缓慢推镜': 'pushes in with small amplitude at slow speed',
  '缓慢拉镜': 'pulls out with small amplitude at slow speed',
  // 官方运动类型无竖向平移（Truck 只有 Left/Right）；竖移按官方 Pedestal 登记，方向未指明取 Up。
  '竖移': 'pedestals up with small amplitude at slow speed',
  // 官方只有 Shake Slightly / Strongly 两档；微晃与中档均落到 Slightly，剧烈档落到 Strongly。
  '手持微晃': 'shakes slightly',
  '手持晃动': 'shakes slightly',
  '手持剧烈晃动': 'shakes strongly',

  // 俯拍/仰拍 = 机位角度，不是运镜：此处只作为「静置俯拍/仰角」的运镜兜底，
  // 真实机位朝向走 CAMERA_ANGLE_MAP 输出（见 camera_angle 字段），避免一词双籍。
  // 官方枚举只到 Static Shot，"high-angle/low-angle looking down/up" 属机位措辞，保留描述但去掉冗余尾句。
  '俯拍': 'holds a static shot from a high angle looking down',
  '俯视': 'holds a static shot from a high angle looking down',
  '仰拍': 'holds a static shot from a low angle looking up',
  '仰视': 'holds a static shot from a low angle looking up',
}

const CAMERA_ANGLE_MAP = {
  '正面': 'the camera is positioned front-on at eye level, facing the subject directly',
  // 「侧面」按分镜规则是 90° 侧视（storyboard-rules §4.1「侧面（90°）」），此前与「侧45度」译成同一句，
  // 等于把分镜选定的机位角度改掉。这里不写度数：老数据里「侧面」曾泛指侧向机位，写死 90° 同样是替分镜猜。
  '侧面': 'the camera is positioned at a side view of the subject',
  '侧45度': 'the camera is positioned at a 45-degree three-quarter side view of the subject',
  '正侧': 'the camera is positioned in a full side profile view of the subject',
  '背面': 'the camera is positioned behind the subject, framing the back of the character',
  '过肩': 'the camera is positioned in an over-the-shoulder framing behind the subject',
  // 「主观」在生成契约（skillContract cameraAngle 枚举）与 QG_TECHNIQUE_QUOTA（match:angle）
  // 中都是合法取值，本表此前缺失会导致该机位句整句丢失（2026-10-17 复核发现）。
  '主观': "the camera takes the subject's point of view, showing exactly what the character sees",
  '主观视角': "the camera takes the subject's point of view, showing exactly what the character sees",
  'POV': "the camera takes the subject's point of view, showing exactly what the character sees",
  '俯拍': 'the camera is positioned high above, looking down at the subject',
  '仰拍': 'the camera is positioned low, looking up at the subject',
}

export function translateCameraAngle(cn) {
  const key = String(cn || '').trim()
  return CAMERA_ANGLE_MAP[key] || ''
}

// 俯仰维度（中性中文 → H3 英文从句）：与 CAMERA_ANGLE_MAP 的水平机位正交组合，
// 表达 Skill 的复合机位（如「侧45度+微俯」）。来源：分镜规则 · 机位体系（方向轴 × 高度轴）。
const ELEVATION_MAP = {
  // 平视显式写出：除「正面」外各机位句都不带高度，平视留空会让本镜的高度信息整段丢失。
  '平视': 'at eye level',
  '微俯': 'from a slightly elevated angle looking down',
  '俯拍': 'from a high angle looking down',
  '大俯角': 'from a steep overhead angle looking down',
  '微仰': 'from a slightly low angle looking up',
  '仰拍': 'from a low angle looking up',
  '大仰角': 'from a steep low angle looking up',
}

// 机位 = 水平角度 × 俯仰 两字段组合翻译；俯仰为空/平视时退回纯角度句。
// viewSide（'front' / 'rear' / ''）来自分镜 world_state_in 声明的朝向（compileShot.cameraViewSideOf）：
// 「侧45度/侧面」的英译 "45-degree three-quarter side view" 本身没有前后信息，实测模型会按
// 人物朝向+运镜自行补机位（seg240 因此把机位放到人物背后）。有声明时把视角面写回机位句，
// 未声明时保持中性——补的是分镜已声明的事实，不是装配器的猜测。
export function translateCameraAngleElevation(angle, elevation, viewSide = '') {
  const baseRaw = translateCameraAngle(angle)
  if (!baseRaw) return ''
  let base = baseRaw
  const side = String(viewSide || '').trim().toLowerCase()
  if ((side === 'front' || side === 'rear') && /three-quarter side view/i.test(base)) {
    base = base.replace(/three-quarter side view/i, `${side} three-quarter view`)
  }
  const el = ELEVATION_MAP[String(elevation || '').trim()]
  if (!el) return base
  // 机位句已自带高度（正面的 at eye level / 俯拍仰拍的 looking down / up）时，平视不再叠加，
  // 否则会出现「looking down, at eye level」这种自相矛盾的机位句。
  if (el === 'at eye level' && /eye level|looking (?:down|up)|high above|low,/i.test(base)) return base
  return `${base.replace(/,? at eye level,?/i, '')}, ${el}`
}

// 焦段（中性中文 → H3 英文句）：Skill 表头写「标准 35mm / 中长焦 85mm / 微距 100mm」，
// 提取 mm 数与镜头类型，拼成实拍语言。mm 与类型都缺时返回空（不瞎编）。
const LENS_TYPE_MAP = {
  '超广角': 'an ultra-wide-angle',
  '广角': 'a wide-angle',
  '标准': 'a standard',
  '中长焦': 'a medium-telephoto',
  '长焦': 'a telephoto',
  '微距': 'a macro',
}

export function translateLens(cn) {
  const s = String(cn || '').trim()
  if (!s) return ''
  const mm = s.match(/(\d+)\s*mm/i)
  const typeKey = Object.keys(LENS_TYPE_MAP).find((k) => s.includes(k))
  if (mm && typeKey) return `shot on ${LENS_TYPE_MAP[typeKey]} ${mm[1]}mm lens`
  if (mm) return `shot on a ${mm[1]}mm lens`
  if (typeKey) return `shot on ${LENS_TYPE_MAP[typeKey]} lens`
  return ''
}

// ── 色调（color_lighting）→ H3 英文句 ───────────────────────────────────
// 镜头级色彩是出片链路上此前唯一完全缺失的 Skill 字段：DB 有列、生成侧 17/17 有值，
// 但 v4Video 从不读取，导致分镜定好的 palette/色温/胶片感在出片时整段消失。
// （scenes.lighting_en 退出提取契约后，场景级光照也不是可靠来源。）
//
// 这里只做「已有中文 → 已有英文」的确定性映射，不做创意判断。
//   · 高光/阴影色值、palette 主色调 → 原文直用（十六进制色值是语言无关的）
//   · saturation / film_stock / grain / halation 按枚举映射，未命中即整项省略。
//   · 自由散文（如「雪线冷调」）不翻译、不硬译——它在中文里成立，直译成英文
//     反而会给模型一个语义模糊的修饰语，不如让 palette/film_stock 说话。
// 整字段无任何可识别参数时返回空串，调用方不拼装该句（与 translateLens 口径一致）。

// 五层色彩枚举（visual-quality 规则「五层色彩思维」表）。
// 取值域来自该表，但实拍术语远不止表里那几档（实测库内出现「自然」「暖黄反光」）。
// 故按「同义词并入」扩充——扩充的是词条，不是语义：每个词条都必须有确定英文落点，
// 不做近义推断（未命中即整项省略，见 parseColorLighting）。
const SATURATION_EN = {
  '极低': 'very low saturation',
  '低': 'low saturation',
  '克制': 'restrained saturation',
  '适度': 'moderate saturation',
  '自然': 'natural saturation',
  '中高': 'moderately high saturation',
  '鲜艳不刺眼': 'vivid but not harsh saturation',
}
const FILM_STOCK_EN = {
  'kodak 500t': 'Kodak 500T tungsten film response',
  'kodak 250d': 'Kodak 250D daylight film response',
  'fuji eterna': 'Fuji Eterna soft low-contrast film response',
  'kodachrome': 'Kodachrome rich saturated film response',
  'kodak 800t': 'Kodak 800T high-sensitivity coarse-grain film response',
  '数字干净': 'clean digital response, no film emulation',
  '无': 'clean digital response, no film emulation',
}
const GRAIN_EN = {
  '无': 'no grain',
  '细腻': 'fine grain',
  '中等': 'medium grain',
  '粗重': 'heavy grain, 16mm documentary texture',
}
const HALATION_EN = {
  '无': 'no halation',
  '微弱光晕': 'subtle halation',
  '暖调光晕': 'warm halation',
}

// 主色调短语 → 英文（Skill palette 常见档位 + 实拍复合档；只收确定性强的，不做自由翻译）。
const PALETTE_EN = {
  '冷中性': 'cool neutral palette',
  '青橙': 'teal-and-orange palette',
  '蓝紫': 'blue-violet palette',
  '暖棕': 'warm brown palette',
  '墨绿金': 'deep green and gold palette',
  '黑白': 'black and white palette',
  '病态青绿': 'sickly cyan-green palette',
  '霓虹对比': 'neon contrast palette',
  '霓虹': 'neon palette',
  '血红': 'blood-red palette',
  '创伤蓝': 'trauma-blue palette',
  '闪回暖金': 'flashback warm-gold palette',
  '雪白': 'snow-white palette',
  '冷灰蓝': 'cool grey-blue palette',
  '暖黄反光': 'warm yellow reflected-light palette',
  '暖黄': 'warm yellow palette',
  '暖金': 'warm gold palette',
  '冷蓝': 'cool blue palette',
  '暖橙': 'warm orange palette',
  '钠橙': 'sodium-orange palette',
}

// 画风预设是否禁用「胶片质感」（胶片响应 / 胶片颗粒 / 镜头光晕）。
// 判据取自**预设自己的文本**，不做 style_presets.category_key 推断——同一 2d 类下，
// dream-gradient-grain「使用……细密颗粒」、watercolor「水彩纸张颗粒感」、soft-focus-halftone
// 「颗粒化处理」都主动要颗粒，那是纸纹/点彩一类的艺术媒介肌理，按类别一刀切会把它们毁掉。
// 例：ghibli 的 prompt_en 同时存在 "Texture: ... paper grain"（要）与
// "Forbidden: ... film grain"（禁）——要区分的是「艺术媒介颗粒」与「胶片颗粒」，
// 不是「有颗粒 / 无颗粒」。
export function detectStyleBansFilmLook(stylePromptCn = '', stylePromptEn = '') {
  if (/禁止[^。；;\n]{0,12}(噪点)?胶片颗粒/.test(String(stylePromptCn || ''))) return true
  if (/forbidden[^.;\n]{0,120}\bfilm grain\b/i.test(String(stylePromptEn || ''))) return true
  return false
}

// 解析「色调方案，高光#XXXXXX，阴影#XXXXXX，色温NNNNK。palette=X/saturation=X/...」这种
// 分镜原文行：拆出语言无关的硬参数（色值、色温）与五层枚举，其余散文丢弃。
function parseColorLighting(cn, opts = {}) {
  const src = String(cn || '').trim()
  if (!src) return null
  const out = {}

  const hi = src.match(/高光\s*(#[0-9a-fA-F]{3,8})/)
  if (hi) out.highlight = hi[1]
  const sh = src.match(/阴影\s*(#[0-9a-fA-F]{3,8})/)
  if (sh) out.shadow = sh[1]
  const k = src.match(/(\d{3,5})\s*K\b/)
  if (k) out.kelvin = Number(k[1])

  // 五层参数：形如 palette=雪白×冷灰蓝；saturation=适度/film_stock=Kodak 250D/...
  // 取值边界是「下一个 key=」或行尾，不能用 [^/\s]+：胶片型号自带空格（Kodak 250D /
  // Kodak 500T / Fuji Eterna），按空白截断会把它们砍成 "Kodak"，整项失配。
  const layer = (key) => {
    const m = src.match(new RegExp(`${key}\\s*=\\s*(.+?)(?=\\s*/\\s*[a-z_]+\\s*=|$)`, 'i'))
    return m ? m[1].trim() : ''
  }
  const paletteRaw = layer('palette')
  if (paletteRaw) {
    // palette 可能是「雪白×冷灰蓝」复合档：逐段查表，全命中才拼，否则整项省略。
    const parts = paletteRaw.split(/[×x*]/).map((s) => s.trim()).filter(Boolean)
    const en = parts.map((p) => PALETTE_EN[p]).filter(Boolean)
    if (en.length === parts.length && en.length) out.palette = en.join(' and ')
  }
  const sat = layer('saturation')
  if (sat && SATURATION_EN[sat]) out.saturation = SATURATION_EN[sat]
  const stock = layer('film_stock')
  if (stock && FILM_STOCK_EN[stock.toLowerCase()]) out.filmStock = FILM_STOCK_EN[stock.toLowerCase()]
  const grain = layer('grain')
  if (grain && GRAIN_EN[grain]) out.grain = GRAIN_EN[grain]
  const halation = layer('halation')
  if (halation && HALATION_EN[halation]) out.halation = HALATION_EN[halation]

  // 画风禁胶片质感时丢弃胶片三层：film_stock（Kodak 250D daylight film response 等）
  // 与 grain（fine grain）直接撞「禁止噪点胶片颗粒」，halation 是胶片镜头时代的光晕
  // 残留，同样与「禁止照片级写实」冲突。palette / saturation / 高光 / 阴影 / 色温
  // 属色彩层而非胶片层，一律保留。
  if (opts.bansFilmLook) {
    delete out.filmStock
    delete out.grain
    delete out.halation
  }

  return Object.keys(out).length ? out : null
}

export function translateColorLighting(cn, opts = {}) {
  const c = parseColorLighting(cn, opts)
  if (!c) return ''
  const bits = []
  if (c.palette) bits.push(c.palette)
  if (c.saturation) bits.push(c.saturation)
  if (c.filmStock) bits.push(c.filmStock)
  if (c.grain) bits.push(c.grain)
  if (c.halation) bits.push(c.halation)
  if (c.highlight) bits.push(`highlights around ${c.highlight}`)
  if (c.shadow) bits.push(`shadows around ${c.shadow}`)
  if (c.kelvin) bits.push(`color temperature near ${c.kelvin}K`)
  if (!bits.length) return ''
  return `Color grade: ${bits.join(', ')}.`
}

// 运镜无安全默认值（瞎给"固定"会把动态运镜降级成胡编），故 translateCameraMovement
// 只按整词精确匹配、不参与子串兜底的运镜键。它们是规则枚举的标准词，登记为精确键是为了让翻译结果
// 不再取决于键的书写顺序；若让它们参与子串兜底，会抢先命中更长的复合写法（如「手持晃动跟拍」原本
// 命中「跟拍」），改变原有结果。这些键在 translateCameraMovement 的第一步精确查找里命中。
const CAMERA_EXACT_ONLY_KEYS = new Set([
  '缓慢推拉', '缓慢推镜', '缓慢拉镜', '手持微晃', '手持晃动', '手持剧烈晃动',
])

// 精确匹配失败时用中文子串兜底：按键长度降序取首个被输入包含的中文键（抓基础动词，
// 如"缓慢推近"→命中"推近"）。幅度/速度可能降级（取基础键的档），但运镜类型不丢、不静默。
// 英文复合运镜值（如 "arc right + dolly out"）子串兜底覆盖不了，仍返空串——不瞎翻。
// 这类值应在生成时归一为单一中文枚举，不是 translator 的职责。
//（中文"+"复合运镜的处理见下方 translateCameraMovement 函数内注释。）
const CAMERA_SUBSTR_KEYS = Object.keys(CAMERA_MAP)
  .filter((k) => k && /[\u4e00-\u9fa5]/.test(k) && !CAMERA_EXACT_ONLY_KEYS.has(k))
  .sort((a, b) => b.length - a.length)

export function translateCameraMovement(cn) {
  let key = String(cn || '').trim()
  if (!key) return ''
  if (CAMERA_MAP[key]) return CAMERA_MAP[key]
  // 中文复合运镜（契约 skillContract 允许 "推镜+微摇" 写法，且规定"一镜一个主运镜"）：
  // 按 "+"（含全角＋）取主运镜段，只对主段匹配——此前对整串子串兜底会命中次要成分，
  // "推镜+微摇"翻成微摇，主运镜推镜丢失（2026-10-17 复核发现）。
  // 次要成分不拼接：官方三维语法每镜一个运动类型，组合式仅限本表人工登记条目（如 "手持跟拍"）。
  // 判定含中文才拆——英文复合值（"arc right + dolly out"）保持返空的设计不变。
  if ((key.includes('+') || key.includes('＋')) && /[一-龥]/.test(key)) {
    const parts = key.split(/[+＋]/).map((s) => s.trim()).filter(Boolean)
    if (parts.length > 1) key = parts[0]
  }
  if (CAMERA_MAP[key]) return CAMERA_MAP[key]
  for (const k of CAMERA_SUBSTR_KEYS) {
    if (key.includes(k)) return CAMERA_MAP[k]
  }
  return ''
}

// TONE_MAP / translateTone 已迁到 toneLexicon.js（2026-10-18，见该文件头部注释）

const translationCache = new Map()
// 只缓存同源已验收字段，不把失败当成功缓存。外层重试仍只修失败字段。
const acceptedTranslationFields = new Map()

// 首尾状态翻译规则：world_state_in/out 分别是本镜 0.00s 与结束时的结构化状态快照。
// 两者都必须独立保留，不能把出场状态误当成开场状态，否则上一镜末态会在本镜被重置。
//
// 画外条目不译（2026-10-11 止血）：在场状态允许登记「本镜不入画但故事上仍在场」的主体
// （被景别裁出画面外、骑在/依附于另一角色身上），中文侧写「画面外·依附于 X」。中文侧必须
// 保留这类登记，但英文侧是出片提示词的唯一来源——0.00s 开场硬约束句逐条点名，而 H3 cfg=1
// 下负向 guidance 数学上无效，"X is off-frame" 权重=1、被否定的对象会被当已提及实体渲染。
// 故英文侧只译 in_frame 条目；过滤必须按条目逐条进行，只丢画外那一条。
const OFFSCREEN_ENTRY_RULE = (fieldLabel) => `**画外条目不译**：先按「；」「，」「。」「、」与换行把 ${fieldLabel} 切成条目，**逐条判断**——凡条目含画外标记词（${OFFSCREEN_STATE_MARKERS_CN.join('、')}）的整条不译、直接丢弃；其余可见条目必须逐条译出，一条都不许丢。画外条目与可见条目常混在同一段里，只丢画外那一条，**禁止因段里存在画外条目就整段返回空字符串**（整段为空等于下一镜 0.00s 失去开场构图约束）。
**判据（不是黑名单）**：画外标记词判定的是**主体是否在画面内**。当这类词修饰的是方向/位置名词（direction / 方向 / 视线 / toward / gaze）时，它描述的是朝向而不是在场——例如「视线锁定画框外的远处目标」（gaze locked toward a distant object beyond the frame edge），主体本身在画面中央、完全可见，此时该条**必须照常译出，不得丢弃**。遇到画外语先问一句：它说的是「主体不在画面里」，还是「主体朝画面外看」？后者是可见条目。`

const POSTURE_STATE_RULE = `**姿态类目词 ≠ 静止**：「站立/站姿/坐姿/卧姿」是身体形态类目词，不表示静止。当它与运动状态（奔跑中/行走中/跳跃中/游动中等）同时出现时，以运动状态为准——禁止译成 standing / sitting / seated 这类静止义姿态词（"standing, mid-run" 这类自相矛盾的译文会让视频模型把运动中的人钉成站定）。运动中的人物直接用运动语表达：mid-run / running upright / on the move。standing 仅在角色确实静止站立时使用。`

// 视角面规则（2026-10-26 定稿）：视角面（镜头看到的正/背）是机位决策，只能由分镜声明，
// 翻译器不得从"A 面朝 B、B 朝纵深"反推 A 的视角面——那样等于翻译器替分镜定机位，
// 会把「说话人背对机位」这类设计冲突压成既成事实（seg240 实测：反推出的 "back to the camera"
// 与画内台词/吐舌身份打架，模型在首帧保脸弃背对）。只做一件事：声明里写了视角面词时，
// **逐字译出、不许省略**；没写就不许补写。
const FACING_VIEW_RULE = `**视角面只许照译、不许推断**：条目里显式出现「背对镜头/背朝镜头/侧背对镜头/面对镜头/正对镜头」等视角面词时，英文必须逐字译出（"with its back to the camera" / "facing the camera"），不得省略或改成相对朝向（如只写 "facing B"）。条目没写视角面词时**禁止**自行推断正背：只保留原文的相对朝向（"facing B"），由机位与站位承担视角面。`

const WORLD_STATE_RULES = `8. **开场状态（world_state_in）翻译**：输入的「开场状态」是 0.00s 首帧构图硬约束——谁在画面哪个位置、什么姿态、面向哪边、谁驮着谁、谁抱着谁。必须逐项忠实翻译位置关系、姿态、朝向与持物；输出不超过 ${Number(RULE_REGISTRY.promptBudgets?.worldStateOpeningMaxWords) || 0} 英文词，用 "X is at ... facing ..." 的压缩句式。${OFFSCREEN_ENTRY_RULE('开场状态')}${POSTURE_STATE_RULE}${FACING_VIEW_RULE}
9. **收尾状态（world_state_out）翻译**：输入的「收尾状态」是本镜结束时必须成立的状态快照。必须逐项保留位置关系、姿态、朝向与道具状态；输出不超过 ${Number(RULE_REGISTRY.promptBudgets?.worldStateOpeningMaxWords) || 0} 英文词，禁止退回开场状态。${OFFSCREEN_ENTRY_RULE('收尾状态')}
10. **末帧（final_frame）翻译**：仅当末帧含中文时才翻译，输出不超过 ${Number(RULE_REGISTRY.promptBudgets?.finalFrameMaxWords) || 0} 英文词的末帧快照，保留每个角色的位置、姿态、朝向、持物与环境状态；末帧纯英文时返回空字符串。
11. **否定约束强化措辞**：否定性可见约束（如「爪尖收拢不可见」「看不到脸」「无手持道具」「无背景音乐」）禁止直译成孤立的 not visible / invisible / no X。必须改写成「正面可验证物理状态 + 否定兜底」双句：先正面描述对象实际物理状态（收进／背对／空手／闭合／干净／静置），再补否定兜底（zero visible X / no X protruding / no X present）。例如「爪尖收拢不可见」→「claws fully sheathed and retracted deep within the fur, zero visible claws, no claw tips protruding anywhere」。**升级：当该特征已显著画在角色参考图上（如爪尖画在三视图里）时，纯否定措辞压不过参考图的视觉锚点——此时引入与当前场景设定自洽的遮挡物作为正面物理状态（如「双前爪没入茂密草丛、掌面与爪尖被草叶完全覆盖」，仅当场景本身有草丛/泥土/植被等可用遮挡物时），把「不可见」落实为可见的遮挡事实。** 更一般地，**针对肢体末端特征（爪尖、趾甲、獠牙等）的可见性约束，只要场景地面或前景存在雪、泥土、植被、水面等可覆盖介质，正面句必须优先写「末端没入介质或被介质覆盖」，收拢式写法降级为兜底补充**——收拢式纯否定在参考图面前实测压不过，遮挡式才是可渲染的视觉落点。除本条的参考图冲突场景外，正面只描述对象实际物理状态，不得因改写新增原文没有的对象或情节。
12. **光照与遮蔽措辞纪律**：光照只描述方向、色温、明暗对比与物体表面受光。**禁止使用会被渲染成具象光效的名词**——beam / rays of light / light shaft / light column / glowing / luminous / radiant 等；「物体在光中划出亮线/反光」一律写成物体表面短暂高光（如 debris briefly catching the light as faint glints on their surfaces），不得写成「光束照亮空间」。同理，写被雾/黑暗遮蔽的区域（如「露出下方虚空」「没入白雾」）时必须保持遮蔽物在场（the void below is immediately swallowed by fog/mist, its depth never visible），**禁止 bottomless shaft / void of absolute darkness / bare open chasm 这类裸露空洞写法**——遮蔽之下不可见是画面事实，把不可见写成清晰可见的空洞就是扩写走样。
13. **角色外观档案纪律（仅当用户消息含【本镜出场角色外观档案】时生效；无档案块本条整体休眠）**：档案是角色长相与渲染媒介的唯一事实源。
   (a) 档案声明平涂媒介（flat 2D / furless / without fluff / sticker / cel-shaded / matte 等）时：
   - 情绪与心理只能用**动作、姿态、朝向、视线方向**表达（抬头、下巴微收、正视对方、身体前倾、挺胸、双手合十、定格保持）。**禁止把情绪写成眼睛的新结构或眼部光效**：不得出现 eyebrows/brows/pupils/irises/eyelids/eyelashes，不得出现 eyes widen / eyes snap open / wide-open eyes / eyes become rounder / fixed stare，不得出现 gleam/glisten/glossy/glint/pinpoint glint/shine/shiny/sparkle/luminous/luminescence/intensity 修饰眼睛或目光；圆点眼的"睁开/睁大"只能用 the dot eyes open / hold / stay fixed in place 这类不增加结构的说法。
   - 材质只能**复述档案已有措辞**（flat color blocks / clean thin outlines / smooth surface / even matte shading），**禁止** fur / fur fibers / fluff / velvety/silky/plush coat 或 volume / soft texture of the coat、photorealistic / 3D-rendered texture 等写实材质词。
   - **禁止真人电影摄影与氛围词**：shallow depth of field / bokeh / blurred 或 out-of-focus background / dust motes / film grain / halation / lens flare / volumetric light / light shafts；前后景纵深一律用清晰轮廓与平涂色块分层表达（the background stays sharply readable, separated by clean shapes）。
   - 上述禁项的否定形态同样禁止（"no fur"、"without depth of field"、"without any volumetric
     lighting"、"free of dust"、"rather than shallow depth of field"）——视频模型 cfg=1 会把
     否定词当正向渲染，"without any X" 与 "rather than X" 都是对 X 点名进提示词。
   (b) 档案未声明平涂媒介（写实真人/写实 3D 角色）时，(a) 不适用，按正常影视化语言翻译。
   (c) 任何情况下都不得新增档案没有的毛色、五官、配饰、尾巴或其他身份特征（与规则 1 身份硬约束一致）。
14. **构图优先项融入正文**：输入的「构图优先项」是导演写下的可见性约束——谁与谁必须同时在画面里、什么不能被挡住。它**不是独立输出字段**，也不写成独立成句的镜头术语：必须写进 description_en / action_note_en 的可见事实里，与已有描述合并。**两类约束分开判**：
   (a) **同框关系**（谁与谁必须同时在画面里）：正文动作已隐含时不再复述——「小短手与柜门同框」在「伸手进柜门」里已经成立，不必再写一遍。
   (b) **遮挡与清晰度约束**（不得被身体挡住、必须看得清、只留窄边做前景）：**必须显式写出，但写成动作句的修饰语，不单独成句**——写成「bites the roll from her chest, contact point unblocked by her body」，不要写成「mouth and roll at chest both clearly visible. … bites roll from chest」（后者把同一件事写了两遍）。漏写会让身体挡住关键动作；单独成句会与后面的动作描述重复，把镜行撑过 100 词，H3 会直接丢弃指令。
   禁止把它写成 composition / framing / share frame / in the same frame / within frame 这类元描述词：视频模型会把它们画成框和线（2026-12-21 段 539 实证：独立 Framing 行既与正文重复，又是这类污染的来源；同一次干跑里镜 2-2/2-4 完整保留了遮挡约束，镜 2-1/2-3 因「正文已写明」被省掉，属本条 (b) 判据缺失）。`

const TRANSLATE_SYSTEM_PROMPT = `你是分镜英文转写编辑。忠实翻译已确定的中文镜头，不承担第二次创作或补充事实。

【翻译规则】
1. 只忠实转写给定字段，不扩写、不补拍、不重新设计。**不得添加原文没有的角色、道具、情节、镜头切换或对白**。
   **空间关系是硬约束，必须逐字忠实保留、禁止改写或省略**——谁在哪儿、面向哪个方向、
   （背对镜头/侧对镜头/面对镜头）、被什么遮挡（躲在某物后/只露出头部）、露出了多少、
   谁在看谁、相对远近与高低。这些是镜头的戏剧核心，即使与扩写词数冲突，也要**宁少勿改**。
   **动作力度/幅度同样硬约束（2026-10-12 实测教训）**：原文没有力度/程度/速度词时，
   译文必须同样中性——禁止自行升级为 with force / forcefully / violently / heavily /
   slam / stomp / pound 等力度表述。中文「压向雪地」只能译 presses down onto，不能
   presses down onto ... with force。力度词直接改变 H3 的表演强度（实测把一步走路
   演成了蓄力重击），属语义增写，与添加情节同级违例。
   **角色身份属性同样硬约束（2026-10-26 实测）**：毛色/肤色/斑纹/五官特征/体型比例是
   身份属性，原文写了就逐字照译，**原文没写就不许补**——禁止按物种刻板印象自行配色
   （大熊猫≠必然 black and white、老虎≠必然橘黄）。实测扩写把毛色补成 black and white，
   与角色设定的棕白配色直接冲突。任何人物、环境、材质、光照、表情和空间细节都只能来自当前中文源。
   角色档案仅用于核对现有部位与媒介，不得把整份档案复写成当前镜头可见内容。
   **运动连续性否定同样禁直译**：「不停步/不减速/不站定/不回头」这类"保持运动"的否定，
   一律译成正面持续语——keeps running / maintains its pace / stays in motion /
   keeps facing forward。禁止 no stopping / never stops / without slowing /
   does not turn back 等否定形态：否定措辞在视频模型侧会被当正向指令执行（
   "never stopping" 的注意力落在 stopping 上），保持运动的意图反而引出停下。
   **状态类否定同样禁直译**：描述对象本身处于否定状态的中文（「没关严的门」「未合上的盖子」
   「不带配件」「没有打开」），一律译成正面可见状态——left slightly open / ajar、stays open、
   bare-handed、stays closed。禁止 not fully closed / not shut / without any accessory 等否定
   形态：与上条同理，否定词的注意力落在被否定的状态上，反而把它引出来（段 539 镜 2-4 实证：
   「没关严的平板木门」直译成 not-fully-closed flat wooden door，not 被 H3 当正向渲染）。
2. 角色名/场景名/道具名等所有资产名直接保留中文原文，逐字照抄、不译成英文泛称（如「纸卷」不能写成 paper roll）。用户消息列出了本镜涉及的全部资产名；中文资产名会由程序统一替换为登记的英文名，不必在这里翻译。
3. 运镜不要翻译（已在别处处理），只翻译画面与动作。**用户消息里的「镜头语言」行同样是上下文参考**：
   只用来选词适配视角（微俯视角下写坡面向下倾斜、跟拍镜头下写人物沿路移动、长焦下写空间被压缩、
   远近关系）；**禁止把景别/机位/俯仰/焦段/运镜词本身写进译文**——这些由别处按官方枚举拼装，
   译文里再写一遍会与枚举句重复，且自造的景别词（如把「中景」写成 extreme close-up）会与
   分镜的景别权威冲突。
4. 语气词翻译成英文副词短语（如"压低声音"→ "in a hushed tone"）。
5. 不要翻译台词内容（台词单独处理）
6. **输出必须是纯英文**，除资产名（角色/场景/道具，按规则 2 保留中文原文）外不得出现任何中文字符
7. **音色克隆约束**（本次任务若标注「音色克隆角色」，下列角色台词由克隆音色朗读）：
   凡描写这些角色**发声方式**的内容，必须写成平稳克制的说法，**禁止**出现：
   鼓腮/鼓气（puffed cheeks、inflating cheeks、cheeks into spheres）、张大嘴（opening its mouth wide）、
   大口吸气（drawing in a large/deep breath、a large volume of air）、用力投射（projecting a call）、
   喊叫（shouting / screaming / yelling）、提高音量（raising its voice）、怒吼低吼（roar / growl）、
   用力到极限（to its maximum extent）。
   替代写法：站直、挺胸、攥紧拳头、眼神坚定、下巴抬起等**不改变发声方式的肢体语言**。
   递送措辞用 "in a steady low voice" / "firmly but quietly" 这类稳态短语。
   （硬原因：H3 一旦把该镜判定为喊叫场景，会抛弃 <Audio N> 克隆音色改用通用嗓音——实测 F0 543Hz vs 样本 286Hz。）

【忠实转写要求】
- 不设最低词数，不为凑长度新增角色外观、背景、景深、材质、光效或表演。输入短就输出短。
- description_en：只写本镜开场的必要可见状态：主体 + 画面位置 + 朝向 + 持物/接触；逐项保留源文的空间关系、遮挡、可见范围及本镜真正发生的光照或颜色变化。固定场景材质、背景陈设、角色静态外貌和段首已声明的公共光照不复述；用短语，不写完整铺陈句。
- description_en 不写机位定位句：机位、景别、角度、运镜由结构化字段另行成句，译文里不得新增「The camera is positioned… / Eye-level camera positioned…」这类说明机位在哪的句子，也不得为「背对镜头」补写视平线、角度等源文没有的机位信息；「背对镜头 / 面向镜头」只照译为 with its back to the camera / facing the camera（2026-12-19 实测镜 2-2：右摇镜头的描述开头被补写「机位在主体后方」，与本镜机位句的摇镜直接矛盾）。
- action_note_en：只写本镜发生的动作变化：主体 + 动作 + 受体 + 方向 + 接触 + 结果/可见反应；按先后用分号连接，省略重复主语、冠词和静态铺陈。每个动作和身体部件均须保留，不自行分解成新动作；不把 description_en 已写清的静态位置、外形或环境再复述一遍。
- soundscape_en / music_en：只译源文已有声音和乐器，不添加氛围填充或解释情绪功能；源文为空则返回空字符串。
- tone_en：英文语气短语；原文为空则返回空字符串。
- emotion_tone_en：把「情绪基调」翻成可直接接在 "Tone" 后面的英文短名词短语（≤${Number(RULE_REGISTRY.promptBudgets?.emotionToneMaxWords) || 0} 词，如 "muted tension" / "bright warmth"）。只写调性名词短语，不写句子、不解释剧情；原文为空则返回空字符串。
- goal_en：把「表演行」四段按原顺序翻成 "目标译文 | 障碍译文 | 战术译文 | 反应译文" 的纯值竖线分隔格式（不写 objective/obstacle/tactic/reaction 标签，组装器会统一加），四段合计 ≤ ${Number(RULE_REGISTRY.promptBudgets?.goalMaxWords) || 0} 英文词。★意图与动作分开：四段是动机、考虑的障碍、意图采用的战术与希望获得的反馈；reaction 是所求反应，不代表本镜已经发生的动作。仅忠实转写四段内容，不把期望反应编排进本镜，不新增动作、可见角色或时刻；实际动作和先后只依据 action_note 与 timingPlan，反馈只在这些记录明确安排时发生。★身体部件守恒：中文 goal 里出现的身体部位（嘴/耳朵/眼/尾巴等）在对应英文段里必须保留名词中心语（如「小嘴微张」→ its small mouth stays slightly open），不得为压词数把名词丢成悬空形容词。★全程正向陈述：禁止 no/not/never 否定句式（视频模型会把否定句当正向指令执行），否定语义改写成正面可验证状态（「没醒」→ stays asleep、「不回头」→ keeps facing forward）；reaction 段不可省略；原文为空则返回空字符串。★空段照写：中文段写「无/没有/空」（意为没有该要素）时该段只写 none，禁止把「无」扩写成环境描写或状态描述——翻译只转写，不补内容（多出的段会被模型当真演出来）。

【输出格式】严格 JSON：
{
  "description_en": "...",
  "action_note_en": "...",
  "soundscape_en": "...",
  "music_en": "...",
  "tone_en": "...",
  "emotion_tone_en": "...",
  "goal_en": "...",
  "world_state_en": "...",
  "world_state_end_en": "...",
  "final_frame_en": "..."
}

【键名铁律（2026-10-31 实证后新增）】十个字段名必须**逐字**使用上面的拼写，禁止发明其它键名
（如 visual_description / scene / description 等变体一律违规）、禁止嵌套对象或数组、禁止在
JSON 外输出任何字符。键名写错 = 整份译文作废，这是最高优先级约束。

${WORLD_STATE_RULES}

字段为空就返回空字符串。只输出 JSON，不要任何其他文字。`

// 镜级翻译提示词版本（2026-10-26）：与站位 blockingEnPromptVersion 同构——只锁中文源的
// 指纹会让「机制修复前落库的坏英文」永远判新鲜、永不自愈（本次扩写补色实证）。
// 提示词本身哈希进翻译缓存键：改规则即全量缓存失效，下次编译时才花这笔 LLM。
// 惰性计算避免模块初始化期 TDZ。
let _translatorPromptVersion = ''
export function shotTranslatorPromptVersion() {
  if (!_translatorPromptVersion) {
    _translatorPromptVersion = crypto.createHash('sha256').update(TRANSLATE_SYSTEM_PROMPT).digest('hex').slice(0, 12)
  }
  return _translatorPromptVersion
}

// ── 首尾状态单字段翻译（回填/质检用）────────────────────────────────────
// 与 translateShotFields 的第 8/9 条规则同源，但只发一条最小请求：
// 存量回填时若走完整套 translateShotFields，会被迫连带翻译画面/动作/声景/配乐四个大字段
// （每段 2600 tokens、单镜最多 2 次重试），36 镜的代价是几十倍。首尾状态之间是强上下文关系，
// 所以这里一次性翻译「首→末」成对送入，保证两句的用词和空间关系互不漂移。
const WORLD_STATE_ONLY_PROMPT = `你是 AI 视频 prompt 翻译专家，把中文分镜的「开场状态/收尾状态」翻译成英文。

这两句分别是本镜 0.00s 首帧与结束帧的构图硬约束：谁在画面哪个位置、什么姿态、面向哪边、
谁驮着谁、谁抱着谁、手持什么道具。

【规则】
1. **逐字忠实**：一个位置关系、姿态、朝向、道具状态都不许省略、合并或改写。
   原文说「停步」就是 stopped walking，不许简化成 paused；原文说「面向画面深处」就必须
   落在 facing 短语里，不许漏译成中英混排。**例外**：画外条目按规则 7 整条不译，不计入省略。
2. 输出 30-80 英文词/句，用 "X is at ... facing ..." 的直陈句式。${POSTURE_STATE_RULE}${FACING_VIEW_RULE}
3. 角色名/场景名/道具名等资产名保留中文原样（如 "角色中文名 is at frame center"），不得译成英文泛称；其余必须是纯英文。
4. 原文为空的字段返回空字符串。
5. **否定约束强化措辞**：否定性可见约束改写成「正面可验证物理状态 + 否定兜底」双句（如「爪尖收拢不可见」→「claws fully sheathed and retracted deep within the fur, zero visible claws, no claw tips protruding anywhere」），禁止孤立直译 not visible / invisible。当该特征已画在角色参考图上、纯否定压不过参考图时，引入与场景自洽的遮挡物作正面物理状态（如爪子没入茂密草丛、被草叶完全覆盖）。
6. **光照与遮蔽措辞纪律**：光照只写方向、色温与明暗对比，禁止 beam / rays of light / light shaft / glowing 等具象光效名词；被雾/黑暗遮蔽的区域必须保持遮蔽物在场，禁止 bottomless shaft / void of absolute darkness 等裸露空洞写法。
7. ${OFFSCREEN_ENTRY_RULE('状态文本')}
8. 只输出 JSON，不要任何其他文字。`

export async function translateWorldStateOnly(zhIn = '', zhOut = '', ctx = {}) {
  // 2026-10-14 修复：下方 usageContext 引用 shot.episode_id，但 shot 从未从 ctx 绑定——
  // 每调用即抛 ReferenceError（全库编译回归实测 13 镜命中「首尾状态独立翻译失败（shot is not
  // defined）」），独立补齐通道 100% 死亡。从 ctx 绑定 shot，恢复 2026-09-27 的设计行为。
  const { characterNames = [], sceneNames = [], shot = null } = ctx
  const srcIn = String(zhIn || '').replace(/@/g, '').trim()
  const srcOut = String(zhOut || '').replace(/@/g, '').trim()
  if (!srcIn && !srcOut) return { world_state_en: '', world_state_end_en: '', failed: false }

  const nameList = [...characterNames, ...sceneNames].filter(Boolean).map((n) => `- ${n}`).join('\n')
  const messages = [
    { role: 'system', content: WORLD_STATE_ONLY_PROMPT },
    {
      role: 'user',
      content: `资产名（角色/场景/道具，保留中文原文不翻译）：
${nameList || '（无）'}

开场状态（0.00s 首帧硬约束，按规则 1 逐字忠实翻译）：${srcIn || '（空）'}
收尾状态（本镜结束时必须成立，按规则 1 逐字忠实翻译）：${srcOut || '（空）'}

输出 JSON：{"world_state_en": "...", "world_state_end_en": "..."}`,
    },
  ]

  const NAME_SAFE = new Set([...characterNames, ...sceneNames].filter(Boolean))
  const hasLeakedChinese = (s) => {
    if (!s) return false
    let probe = s
    for (const n of NAME_SAFE) probe = probe.split(n).join('')
    return CJK_DIRTY_RE.test(probe)
  }

  // 输出上限策略与 translateShotFields 一致（2026-10-01 实测 + Google 官方文档）：首次尝试不设上限。
  // 旧硬编码 700 必炸——Google 官方明确 max_output_tokens 含思考 token
  //（ai.google.dev/gemini-api/docs/thinking），且 Gemini 3 Flash 不支持关闭思考：
  // 实测 700 上限时思考吃掉 ~590 token，可见译文仅 106 字符即被截断（finish_reason=length）；
  // 不设上限时完整输出仅需 ~390 token，finish_reason=stop。
  // 仅当服务商对缺省请求强加小上限（finish_reason=length）时，用显式兜底预算重试一次。
  //（预算来源见下方 fallbackBudget 注释）。
  // 兜底预算与主翻译共用 config.translation.maxTokens（默认 6000）——模型可切换，
  // 预算不单独硬编码（旧值 2000 是按单次实测拍的；实测完整首尾翻译 ~390 token），
  // 6000 对任何当前可配模型都有充足余量。
  const fallbackBudget = Math.max(500, Number(config.translation?.maxTokens) || 6000)
  let truncated = false
  for (let attempt = 0; attempt < 2; attempt++) {
    // 两次尝试之间退避（2026-10-29）：与主翻译同口径，避免瞬态抖动连续命中两次。
    if (attempt > 0) await new Promise((r) => setTimeout(r, 1200 + Math.floor(Math.random() * 600)))
    try {
      const maxTokens = attempt === 0 ? null : fallbackBudget
      const msgs = attempt === 0
        ? messages
        : truncated
          ? [
              messages[0],
              { role: 'assistant', content: '（上一次输出被长度上限截断，请直接输出完整 JSON 本体，不要解释文字或 markdown 围栏）' },
              { ...messages[1], content: messages[1].content + '\n\n【重要】直接输出 JSON 本体，不要任何解释、前言或 markdown 围栏。' },
            ]
          : [
              messages[0],
              { role: 'assistant', content: '（上一次输出含中文，请重新输出纯英文 JSON）' },
              { ...messages[1], content: messages[1].content + '\n\n【重要】除资产名（角色/场景/道具，保留中文原文）外不得出现任何中文字符。' },
            ]
      const { text, finishReason } = await chatCompletion(msgs, {
        temperature: 0.3,
        maxTokens,
        responseFormat: { type: 'json_object' },
        timeoutMs: config.timeouts.llm.repair,
        usageContext: { task: 'h3-worldstate-translate', episodeId: shot?.episode_id ?? null },
        returnMeta: true,
      })
      if (finishReason === 'length' || finishReason === 'max_tokens') {
        truncated = true
        console.warn(`[h3PromptTranslator] 首尾状态翻译输出被截断（${attempt === 0 ? '未设上限，疑为服务商默认上限所致' : `兜底预算 ${fallbackBudget} 仍不足`}），${attempt === 0 ? `改用显式预算 ${fallbackBudget} 重试` : '已达重试上限'}`)
        continue
      }
      truncated = false
      // 与 translateShotFields 同款兜底：部分模型无视 json_object，返回 Markdown+JSON 混合体。
      const parsed = extractJsonFromText(text)
      if (!parsed) throw new Error('无法从模型输出中提取有效 JSON')
      const result = {
        world_state_en: String(parsed.world_state_en || '').trim(),
        world_state_end_en: String(parsed.world_state_end_en || '').trim(),
        failed: false,
      }
      if (!hasLeakedChinese(result.world_state_en) && !hasLeakedChinese(result.world_state_end_en)) return result
      if (attempt === 1) return { ...result, failed: true, reason: '首尾状态翻译两次仍含中文' }
    } catch (e) {
      if (attempt === 1) return { world_state_en: '', world_state_end_en: '', failed: true, reason: e?.message || String(e) }
    }
  }
  return {
    world_state_en: '',
    world_state_end_en: '',
    failed: true,
    reason: truncated ? `首尾状态翻译输出两次被长度上限截断（兜底预算 ${fallbackBudget} token 不足）` : '首尾状态翻译两次尝试均失败',
  }
}

// 段首公共环境/光照只翻一次。这里不用整镜翻译器（它还会带资产、表演与十字段约束），
// 而用独立小任务；输出只验收非空、纯英文、无元文本或扩句失控（不按词数拒收，2026-12-24 方案一），
// 真实翻译缺失由调用方阻断，不允许把公共光照悄悄丢掉或退回逐镜复述。
const environmentBaselineCache = new Map()
export async function translateEnvironmentBaseline(zh = '', { shot = null } = {}) {
  const source = String(zh || '').replace(/@/g, '').trim()
  if (!source) return ''
  const key = `no-word-cap-v1\n${source}`
  if (environmentBaselineCache.has(key)) return environmentBaselineCache.get(key)
  const messages = [
    {
      role: 'system',
      content: '把给定的中文环境或光照事实译成一句简洁英文，完整保留方向、色温、明暗、材质与空间关系，不为省词删减事实；不补充原文没有的事实，不写镜头机位。只输出 JSON：{"text":"..."}',
    },
    { role: 'user', content: source },
  ]
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 900))
    try {
      const { text } = await chatCompletion(messages, {
        temperature: 0.2,
        maxTokens: 400,
        responseFormat: { type: 'json_object' },
        timeoutMs: config.timeouts.llm.repair,
        disableThinking: true,
        usageContext: { task: 'h3-environment-baseline', episodeId: shot?.episode_id ?? null },
        returnMeta: true,
      })
      const parsed = extractJsonFromText(text)
      const output = String(parsed?.text || parsed?.description_en || '').trim().replace(/\s+/g, ' ')
      const quality = translationOutputQualityReasons(source, output, 'description_en', null)
      if (output && !hasCjkOutsideDialogue(output) && !quality.length) {
        environmentBaselineCache.set(key, output)
        return output
      }
    } catch { /* 两次都失败由调用方阻断 */ }
  }
  return ''
}

// 整镜翻译在模型答非所问或扩写失控时，按单字段做一次最小任务兜底。
// 输入只含该字段源文与相关专名，避免整镜大提示把模型带偏；输出只验收纯英文与内容质量，不按词数拒收。
const singleFieldFallbackCache = new Map()
export async function translateFieldFallback(field, source, {
  targetWords = 0, toleranceWords = 3, nameMap = null, shot = null,
} = {}) {
  const src = String(source || '').replace(/@/g, '').trim()
  if (!src) return ''
  const map = nameMap instanceof Map ? nameMap : new Map()
  const relevantNames = [...map.entries()].filter(([zh]) => zh && src.includes(zh))
  const cacheKey = JSON.stringify([field, targetWords, src, relevantNames])
  if (singleFieldFallbackCache.has(cacheKey)) return singleFieldFallbackCache.get(cacheKey)
  const hardMax = targetWords ? targetWords + Math.max(1, Number(toleranceWords) || 0) : 0
  const fieldRule = field === 'goal_en'
    ? '源文是四段表演行，逐行输出四行：goal: ... / obstacle: ... / tactic: ... / reaction: ...；每行只写该段英文纯值，四行合计不超过目标词数。'
    : field === 'description_en'
      ? '只译本镜开场的必要可见状态：主体、画面位置、朝向、持物/接触；用短语，不预演动作，不复述固定场景材质、背景陈设、角色静态外貌或段首公共光照；只有本镜新发生的光色变化才写。'
      : field === 'action_note_en'
        ? '只译动作与表演变化：主体、动作、对象、方向、接触、时间拍点与结果/反应；按发生顺序用分号连接，省略重复主语、冠词和静态铺陈。'
        : field === 'world_state_en' || field === 'world_state_end_en' || field === 'final_frame_en'
          ? '逐项保留每个主体的位置、姿态、朝向、持物与接触，不增不减。'
          : field === 'emotion_tone_en'
            ? '只输出 1-3 个英文调性名词短语，不写句子。'
            : '只译该字段的简短英文内容。'
  const namesBlock = relevantNames.map(([zh, en]) => `${zh} = ${en}`).join('\n') || '(none)'
  const messages = [
    {
      role: 'system',
      content: `你是视频提示词的单字段翻译器。${fieldRule}
禁止新增源文没有的人物、动作、机位、光线、材质或空间事实。否定语义一律改写成正面可验证状态（「没有松手」→ keeps gripping、「没关严」→ left slightly open、「不停步」→ keeps running），禁止 not / no / never / without 等否定形态：视频模型 cfg=1 会把否定词当正向指令执行，被否定的对象反而被画出来（2026-12-21 段 539 镜 2-2 实证：主翻译器两次重试均未产出，兜底译文写出 never releases <Subject 4>）。使用电影提示词的电报式短语：省略冠词、系动词和重复主语；动作链用分号连接；每个主体、动作、方向、对象、身体部位与结果只写一次，不复述颜色/静态外貌。相关专名优先用给定英文名。${targetWords ? `目标不超过 ${targetWords} 英文词，绝对上限 ${hardMax} 词；超限时删冠词、重复主语和铺陈，不删动作、对象、方向、身体部位或结果。` : ''}
只输出英文画面译文本身，必须是描述性陈述；不要输出命令、任务清单、工具调用、文件/目录操作、系统提示、解释或 Markdown。不要 JSON 外壳，不要引号。`,
    },
    { role: 'user', content: `专名表：\n${namesBlock}\n\n源文：\n${src}` },
  ]
  let lastFailure = ''
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 900))
    try {
      const { text } = await chatCompletion(messages, {
        temperature: 0.2,
        maxTokens: 800,
        timeoutMs: config.timeouts.llm.repair,
        disableThinking: true,
        usageContext: { task: 'h3-field-fallback', episodeId: shot?.episode_id ?? null },
        returnMeta: true,
      })
      const parsed = extractJsonFromText(text)
      const raw = String(parsed?.text || parsed?.framing_en || parsed?.[field] || text || '').trim()
      let output = applyAssetNameMap(raw, map).text
        .replace(/@(?=<Subject \d+>|[A-Za-z])/g, '')
        .replace(/^[\s"'`]+|[\s"'`]+$/g, '')
        .trim()
      if (field === 'goal_en') {
        const labeled = [...output.matchAll(/\b(?:goal|obstacle|tactic|reaction)\s*[:：]\s*([^\n|]+)/gi)]
          .map((match) => match[1].trim())
        if (labeled.length >= 4) {
          output = labeled.slice(0, 4).join(' | ')
        } else if (output.split('|').length < 4) {
          const lines = output.split(/\n+/).map((line) => line.replace(/^\s*[-*]\s*/, '').trim()).filter(Boolean)
          if (lines.length === 4) output = lines.join(' | ')
        }
      }
      output = output.replace(/\s+/g, ' ').trim()
      const fourPartsOk = field !== 'goal_en' || src.split('|').length < 4 || output.split('|').length >= 4
      const qualityReasons = translationOutputQualityReasons(src, output, field, map)
      // 词预算已退役（2026-12-24 用户拍板）：兜底只负责内容缺陷（中文残留/元文本/结构不完整），
      // 不做任何按词数的压缩或删词。
      if (output && !hasCjkOutsideDialogue(output) && fourPartsOk && !qualityReasons.length) {
        singleFieldFallbackCache.set(cacheKey, output)
        return output
      }
      lastFailure = !output
        ? '输出为空'
        : CJK_DIRTY_RE.test(output)
          ? '仍含中文'
          : !fourPartsOk
            ? '四段结构不完整'
            : qualityReasons.join('；')
    } catch (e) {
      lastFailure = e?.message || String(e)
    }
  }
  console.warn(`[h3PromptTranslator] 单字段兜底未通过（${field}，目标 ${targetWords || '-'} 词）：${lastFailure || '未知原因'}`)
  return ''
}

// 首尾状态（world_state_en / world_state_end_en）不参与删残救援（构图硬约束）。
//（2026-11-22 中英双轨退役）原 rescueLeakedFields「删残救援」随英文列体系删除：
// 它服务的是「英文落库前把漏译中文删残」的旧清洗链——现行链路的清洗在 translateShotFields
// 内部（applyAssetNameMap + 专名校验）与组装层（zhNamesToEn + stripResidualCjk）已有明确归属，
// 无独立删残出口。宁可保留含残留 CJK 的原文交给下游处理，也不整句报废的事实不变。
const WORLD_STATE_KEYS = ['world_state_en', 'world_state_end_en']

// 从模型输出中提取 JSON 对象。
// 部分模型（实测 gemini-3.8-flash 与 DashScope 兼容端点）无视 response_format=json_object，
// 返回一大段 Markdown 解释文字 + JSON 混合体。直接用 JSON.parse 会整次失败、全部字段降级为空。
// 此函数按以下优先级尝试：
//   1) 先剥 ```json 围栏再整体 parse。
//   2) 找第一个 '{' 到与之配平的最后一个 '}' 之间的子串 parse。
//   3) 都失败返回 null。
// JSON 提取（2026-11-10 收敛）：原先本文件自带一份「剥围栏 + 括号配平」实现，
// 不带字符串内裸控制字符转义——模型在 JSON 值里直接换行时 JSON.parse 必抛
// Bad control character，两次重试炸同一位置（确定性输入），整镜翻译降级。
// 统一走 shared.parseLlmJson（extractFirstJson 在扫描时转义控制字符），
// 与分镜解析同一实现，修一处即全路径生效。
function extractJsonFromText(raw) {
  return parseLlmJson(raw)
}

// 模型原始输出落盘（可观测性）：解析失败或答非所问时留证到 tasks/，限 16KB；转储失败不影响主流程。
// tag 为空时文件名与旧版一致（translate-raw-*.txt）。
function dumpTranslateRaw(text, tag) {
  try {
    fs.mkdirSync(tasksDir, { recursive: true })
    const dumpPath = path.join(tasksDir, `translate-${tag}raw-${Date.now()}.txt`)
    fs.writeFileSync(dumpPath, String(text || '').slice(0, 16000))
    console.warn(`[h3PromptTranslator] 翻译原始输出已存 ${dumpPath}（${tag || 'json'}，长度 ${String(text || '').length}）`)
  } catch { }
}

// 专名保留校验（改进，2026-10-11）：对每对「中文源 → 英文输出」，凡专名在中文源出现，
// 英文输出必须同样出现（翻译契约要求专名保留中文原文）。长名优先匹配、命中后先从两文本
// 摘除再查短名，防「一二」命中「一二三」内部假阳性。返回丢失的专名清单。
// 英文名等价（nameMap：中文名 → 资产 name_en/title_en）也算保留（2026-10-24 ep39 实证）：
// 末帧按规则 10 必须译成英文，而分镜产出时刻意把中文名并列在英文名旁（doubao.js
// normalizeStoryboard 的 R1），此时译回纯英文是正确结果。旧口径把「Yi Er 替代 一二」
// 判成丢失专名，整镜英文被丢弃（6/9 镜 description_en 恒空、指纹不落、出片被门禁拦死）。
// 大小写不敏感口径（2026-10-31 镜1 实证）：模型输出 "lion" 与注册名 "Lion" 语义等价，
// 严格 includes 把它判成丢专名 → 整镜英文作废（镜1-4/2-5 连续两次降级、英文列恒空）。
// 与翻译行业术语 QA 的默认宽松口径（memoQ Permissive）对齐：专名契约要求「名字出现」，
// 不要求「逐字大小写」。真丢名时中文原文与任何大小写英文都不会出现，不会漏判。
// 导出供干跑验证复用（与 parseBlockingEnJson 同例：纯函数、无 DB/LLM）。
export function findDroppedProperNames(pairs = [], names = [], nameMap = null) {
  const sorted = [...new Set(names)].filter(Boolean).sort((a, b) => b.length - a.length)
  const englishOf = (name) => (nameMap instanceof Map ? String(nameMap.get(name) || '').trim() : '')
  const ciIncludes = (haystack, needle) => haystack.toLowerCase().includes(needle.toLowerCase())
  const ciRemove = (haystack, needle) => {
    const re = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')
    return haystack.replace(re, '\u0000')
  }
  const dropped = new Set()
  for (const pair of pairs) {
    let src = String(pair.source || '')
    let out = String(pair.output || '')
    // 译文为空 = 本字段按规则无需翻译（规则 10「末帧纯英文则返回空」），不是"把专名翻丢了"。
    // 旧口径把空输出逐名判丢 → 整镜英文被丢弃（2026-10-24 ep39 六镜 description_en 恒空实证）。
    if (!out.trim()) continue
    for (const name of sorted) {
      if (!src.includes(name)) continue
      src = src.split(name).join('\u0000')
      if (ciIncludes(out, name)) {
        out = ciRemove(out, name)
        continue
      }
      const en = englishOf(name)
      if (en && ciIncludes(out, en)) {
        out = ciRemove(out, en)
        continue
      }
      dropped.add(name)
    }
  }
  return [...dropped]
}

// 镜头语言上下文行（2026-10-18）：把本镜镜头参数的中文字面值送给翻译器作视角适配参考，
// （规则 3：只作选词参考，禁止把镜头词写进译文）。出片侧的英文枚举句仍由模板按官方口径拼装，
// ——翻译器不替枚举句负责，只让画面/动作描写的用词与镜头自洽（如微俯下写坡面向下倾斜）。
// 五个字段全缺时返回空串：不含镜头数据的历史镜仍按旧缓存键命中，不触发无谓重译。
export function cameraContextLine(shot = {}) {
  const pairs = [
    ['景别', shot.shot_type ?? shot.shotType],
    ['水平机位', shot.camera_angle ?? shot.cameraAngle],
    ['俯仰', shot.camera_elevation ?? shot.cameraElevation],
    ['焦段', shot.lens],
    ['运镜', shot.camera_movement ?? shot.cameraMovement],
  ]
  return pairs
    .filter(([, v]) => String(v || '').trim())
    .map(([k, v]) => `${k}=${String(v).trim()}`)
    .join('；')
}

// 整镜翻译连续截断时的分字段兜底（2026-10-30）。
// 根因：部分模型把思考与正文共享 8k 上限，继续加预算也写不完一整镜九字段。
// 正常镜仍走单次调用；只有已确认 finish_reason=length 才拆成三组小任务。
// __noShard 防止小组本身仍截断时递归重分，保证最多两层调用链。
const TRANSLATION_RESULT_KEYS = [
  'description_en', 'action_note_en', 'soundscape_en', 'music_en', 'tone_en',
  'emotion_tone_en', 'goal_en', 'world_state_en', 'world_state_end_en', 'final_frame_en',
]

// 十个字段里「译文为空只降级、不阻断出片」的五个：缺了只少声音/情绪等信息，不破坏构图硬约束；
// 其余五个（画面描述、动作、表演行、首尾状态）译文为空即判失败。此前「源文有内容、译文却为空」只查
// 必填字段，非必填字段为空时既不修复也不告警（2026-12-18 实测 qwen4-max：段 539 镜 2-2 的逐镜音效与
// 情绪基调译文为空，英文稿缺这两项且无任何提示）。
const OPTIONAL_TRANSLATION_KEYS = new Set(['soundscape_en', 'music_en', 'tone_en', 'emotion_tone_en', 'final_frame_en'])
// 源文是否「有内容」：空串、或整句就是「无/没有/空」（判据与表演行空段共用 GOAL_ZH_NONE_SEG_RE）都算没有。
const sourceHasContent = (source) => {
  const value = String(source ?? '').trim()
  return Boolean(value) && !GOAL_ZH_NONE_SEG_RE.test(value)
}

async function translateShotFieldsInShards(shot, ctx) {
  const base = {
    ...shot,
    description: '', action_note: '', overall_soundscape: '', sound_effects: '',
    non_diegetic_music: '', emotion_tone: '', goal: '', world_state_in: '', world_state_out: '',
    final_frame: '', dialogue: null,
  }
  const groups = [
    { description: shot.description, action_note: shot.action_note || shot.actionNote, goal: shot.goal },
    {
      world_state_in: shot.world_state_in || shot.worldStateIn,
      world_state_out: shot.world_state_out || shot.worldStateOut,
      final_frame: shot.final_frame || shot.finalFrame,
    },
    {
      overall_soundscape: shot.overall_soundscape || shot.overallSoundscape,
      sound_effects: shot.sound_effects || shot.soundEffects,
      non_diegetic_music: shot.non_diegetic_music || shot.nonDiegeticMusic,
      emotion_tone: shot.emotion_tone || shot.emotionTone,
      dialogue: shot.dialogue,
    },
  ]
  const merged = { ...Object.fromEntries(TRANSLATION_RESULT_KEYS.map((k) => [k, ''])), failed: false }
  const reasons = []
  for (const group of groups) {
    if (!Object.values(group).some((v) => String(v || '').trim())) continue
    const result = await translateShotFields({ ...base, ...group }, { ...ctx, __noShard: true })
    for (const key of TRANSLATION_RESULT_KEYS) if (result[key]) merged[key] = result[key]
    if (result.failed) {
      merged.failed = true
      if (result.reason) reasons.push(result.reason)
    }
  }
  // 三组各自失败时常报出同一句原因（如服务整体连不上），逐字去重，避免同一句话重复三遍。
  if (reasons.length) merged.reason = [...new Set(reasons)].join('；')
  return merged
}

// ── 模型输出键名归一（2026-10-31 治"空主字段"根）────────────────────────────
// 实证（镜 1-2 原始输出）：deepseek-v4.1-flash 会无视【输出格式】契约自造键名——
// {"scene":"布布","visual_description":"布布 stands..."}，内容完全正确但顶层取不到
// description_en 等契约键，几千 token 的合格译文被当空壳扔掉，时好时坏纯看模型心情。
// 归一规则：遍历输出里所有字符串叶值（含嵌套对象/数组），按键名语义映射回契约键；
// 精确命名优先，映射不到方向线索的（如无 in/out 与 state）宁可不猜，绝不硬塞。
// 纯函数；导出供干跑验证。
const _normKey = (s) => String(s).toLowerCase().replace(/_en$/i, '').replace(/[^a-z_]/g, '')

export function resolveAliasKeyName(key) {
  const n = _normKey(key)
  for (const t of TRANSLATION_RESULT_KEYS) if (_normKey(t) === n) return t
  if (n.includes('emotion') && n.includes('tone')) return 'emotion_tone_en'
  // state 类键先于 final/last 判（"world_state_final" 应归收尾状态而非末帧）。
  if (n.includes('world_state') || n.includes('state')) {
    if (/in|start|begin/.test(n)) return 'world_state_en'
    if (/out|end|final|last/.test(n)) return 'world_state_end_en'
    return null
  }
  if (n.includes('action')) return 'action_note_en'
  if (n.includes('description') || n.includes('visual')) return 'description_en'
  if (n.includes('soundscape')) return 'soundscape_en'
  if (n.includes('music')) return 'music_en'
  if (n.includes('final') || n.includes('last')) return 'final_frame_en'
  if (n === 'tone') return 'tone_en'
  return null
}

export function normalizeTranslatedKeys(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return parsed
  const out = {}
  for (const k of TRANSLATION_RESULT_KEYS) out[k] = typeof parsed[k] === 'string' ? parsed[k] : ''
  // 快路径：契约九键齐全非空，零行为变化
  if (TRANSLATION_RESULT_KEYS.every((k) => out[k].trim())) return out
  const candidates = []
  const walk = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { for (const v of node) walk(v); return }
    for (const [k, v] of Object.entries(node)) {
      if (typeof v === 'string') candidates.push([k, v])
      else walk(v)
    }
  }
  walk(parsed)
  for (const [k, v] of candidates) {
    if (!String(v || '').trim()) continue
    const target = resolveAliasKeyName(k)
    if (target && !out[target].trim()) out[target] = v
  }
  return out
}

// 动作翻译的守恒核对（2026-11-08 建，2026-12-18 按判断依据分级）：JSON 合法、无 CJK
// 不代表动作完整——实测英文会把「耳朵」译丢成 "two small round black upward once"。
// 结果分两级，调用方不得混用：
//   hard —— 客观事实：源文里的显式时间点在译文里消失（数字机械对齐，可复核）→ 仍判字段无效。
//   soft —— 语义推断：中文出现部件字、英文没有对应部件词。这只能说明「疑似漏译」，
//           不能证明漏译：①「洗手台」「松手」「手机」「脚步声」这类复合词里的部件字
//           并不指身体部位；②英文存在合法异译。实测镜 3-1 的「洗手台」、镜 2-2 的
//           「松手」均被旧口径判成漏译 → 清空字段 → 整镜重试 → 出片失败（该镜 4 次
//           模型调用全部成功，仍被这条推断否决）。
//           soft 只告警并附原文片段供人工核对：不清空字段、不触发重试、不阻断出片。
const ACTION_PART_CONSERVATION = [
  { zh: /耳/, en: /\bears?\b/i, label: '耳朵→ear' },
  { zh: /嘴|嘴唇|口型/, en: /\b(?:mouth|lips?)\b/i, label: '嘴→mouth' },
  { zh: /眼|目光|眼神/, en: /\b(?:eyes?|gaze|look(?:s|ing)?)\b/i, label: '眼→eye/gaze' },
  { zh: /尾巴/, en: /\btail\b/i, label: '尾巴→tail' },
  { zh: /手|掌|爪|上肢|手臂/, en: /\b(?:hands?|arms?|paws?|limbs?)\b/i, label: '手/爪/上肢→hand/arm/paw' },
  { zh: /脚|腿|下肢/, en: /\b(?:feet|foot|legs?|limbs?)\b/i, label: '脚/腿→foot/leg' },
]

// 原文证据片段：取命中部件字前后各若干字，让人一眼看出它是身体部位还是复合词。
const PART_EVIDENCE_RADIUS = 8

export function actionTranslationConservation(source, output) {
  const src = String(source || '')
  const out = String(output || '')
  const hard = []
  const soft = []
  if (!src.trim()) return { hard, soft }
  const timeRe = /\d+(?:\.\d+)?(?=[\s-]*(?:s|sec(?:ond)?s?)\b)/gi
  const srcTimes = [...new Set((src.match(timeRe) || []).map(Number))]
  const outTimes = new Set((out.match(timeRe) || []).map(Number))
  const missingTimes = srcTimes.filter((t) => !outTimes.has(t))
  if (missingTimes.length) hard.push(`时间点 ${missingTimes.join('/')}s`)
  for (const p of ACTION_PART_CONSERVATION) {
    if (!p.zh.test(src) || p.en.test(out)) continue
    const m = src.match(p.zh)
    const start = Math.max(0, m.index - PART_EVIDENCE_RADIUS)
    soft.push({ code: 'PART_WORD_UNMATCHED', label: p.label, evidence: src.slice(start, m.index + m[0].length + PART_EVIDENCE_RADIUS) })
  }
  return { hard, soft }
}

// 译文出口的通用内容闸：只做语言层、结构层核对，不绑定任何剧本词表。
// 1) 拒绝把模型的系统指令、工具请求、文件/记忆目录操作等元文本混进画面描述；
// 2) 对空间方向、朝向、动作、身体部位与常见场景名词做概念覆盖检查，防止
//    「英文语法正确但根本不是这段中文」的答非所问被当成合格译文。
const TRANSLATION_META_LEAK_PATTERNS = [
  /(?:^|\n)\s*(?:system|developer|assistant|tool)\s*:/i,
  /```|<\/?(?:system|assistant|tool)>/i,
  /^(?:please\s+)?(?:list|show|print|read|open|delete|remove|run|execute|write|search|inspect|summari[sz]e|ignore|disregard)\b[^.!?\n]{0,120}\b(?:workspace|memory|director(?:y|ies)|files?|prompt|instructions?|system|tool|shell|command|codebase|repository)\b/i,
  /\b(?:as an ai|language model|memory directory|system prompt|developer message|tool call|workspace contents)\b/i,
  /^(?:here(?:'s| is)|sure[,!]|certainly[,!])\b/i,
]

const TRANSLATION_GROUNDING_CONCEPTS = [
  { label: '画面左侧', zh: /画面左|左侧|左边|左方/, en: /\b(?:left|leftward|screen-left)\b/i },
  { label: '画面右侧', zh: /画面右|右侧|右边|右方/, en: /\b(?:right|rightward|screen-right)\b/i },
  { label: '画面中央', zh: /画面中央|中央|中间/, en: /\b(?:center|centre|middle|mid-frame)\b/i },
  { label: '背对镜头', zh: /背对|背向|背面/, en: /\b(?:back to|back toward|rear view|from behind|rear)\b/i },
  { label: '面向/朝向', zh: /正对|面向|朝向|对着/, en: /\b(?:face|faces|facing|toward|towards|aimed|directed)\b/i },
  { label: '站立', zh: /站(?:在|立|着)/, en: /\b(?:stand|stands|standing)\b/i },
  { label: '蹲伏', zh: /蹲/, en: /\b(?:crouch|crouches|crouching|squat|squats)\b/i },
  { label: '跳跃', zh: /跳/, en: /\b(?:jump|jumps|jumping|leap|leaps|leaping|spring|springs)\b/i },
  { label: '跑动', zh: /跑|奔跑|小跑/, en: /\b(?:run|runs|running|trot|trots|trotting|jog|jogs|jogging|dash|dashes)\b/i },
  { label: '行走', zh: /走|行走/, en: /\b(?:walk|walks|walking|step|steps|stepping)\b/i },
  { label: '推/挤', zh: /推|挤/, en: /\b(?:push|pushes|pushing|squeeze|squeezes|squeezing|press|presses|pressing)\b/i },
  { label: '拿/取/拉', zh: /拿|取出|拉|掏出|抽出|探进/, en: /\b(?:take|takes|taking|pull|pulls|pulling|draw|draws|remove|removes|extract|extends?)\b/i },
  { label: '抓/叼/咬/夺', zh: /抓|叼|咬|夺|抢/, en: /\b(?:grab|grabs|grabbing|grip|grips|gripping|bite|bites|biting|snatch|snatches|catch|catches|hold|holds|holding|clamp|clamps)\b/i },
  { label: '扑/冲', zh: /扑|冲/, en: /\b(?:lunge|lunges|lunging|pounce|pounces|pouncing|dart|darts|rush|rushes)\b/i },
  { label: '停止/定住', zh: /停|不动|定住/, en: /\b(?:stop|stops|stopped|halt|halts|still|freeze|freezes|frozen|motionless)\b/i },
  { label: '消失', zh: /消失|不见/, en: /\b(?:disappear|disappears|disappeared|vanish|vanishes|gone|out of view)\b/i },
  { label: '进入/穿过', zh: /进入|挤进|穿过|穿进|探进|伸进/, en: /\b(?:enter|enters|entering|pass|passes|passing|through|inside|squeeze|squeezes)\b/i },
  { label: '打开', zh: /张开|敞开|打开/, en: /\b(?:open|opens|opening|ajar|wide)\b/i },
  { label: '尾巴', zh: /尾巴|尾/, en: /\btail\b/i },
  { label: '手/爪', zh: /手|掌|爪/, en: /\b(?:hands?|paws?|arms?)\b/i },
  { label: '脚/腿', zh: /脚|腿/, en: /\b(?:feet|foot|legs?)\b/i },
  { label: '嘴', zh: /嘴|嘴唇|张口|开口|闭口/, en: /\b(?:mouth|muzzle|jaws?)\b/i },
  { label: '眼睛/目光', zh: /眼|目光|视线/, en: /\b(?:eyes?|gaze|stare|look|looks|looking)\b/i },
  { label: '头', zh: /头部|头顶|头正|头先|低头|抬头|头向|头前/, en: /\bhead\b/i },
  { label: '身体/躯干', zh: /身体|躯干/, en: /\b(?:body|torso|trunk)\b/i },
  { label: '门/门缝', zh: /门/, en: /\b(?:door|doorway|doorframe|gap|crack)\b/i },
  { label: '地板/地面', zh: /地板|地面/, en: /\b(?:floor|ground)\b/i },
  { label: '墙', zh: /墙/, en: /\b(?:wall|walls)\b/i },
  { label: '柜子', zh: /柜/, en: /\b(?:cabinet|cupboard|locker|wardrobe)\b/i },
  { label: '光线/光照', zh: /光(?:从|照|打|落)|灯光|光照|暖白光|阴影/, en: /\b(?:light|lights|lighting|illuminat\w*|glow|shadow|highlight)\b/i },
]

function countSourceClauses(source) {
  return String(source || '').split(/[，；。！？,;!?]/).map((part) => part.trim()).filter(Boolean).length
}

function normalizePairForQuality(source, output, nameMap) {
  const src = String(source || '').trim()
  const out = applyAssetNameMap(String(output || '').trim(), nameMap).text
    .replace(/@(?=<Subject \d+>|[A-Za-z])/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return { src, out }
}

// 硬门：只留会让出片稿偏离源画面的两类——元文本泄漏、句子扩写。
export function translationOutputQualityReasons(source, output, field = '', nameMap = null) {
  const { src, out } = normalizePairForQuality(source, output, nameMap)
  if (!out || !src) return []
  const reasons = []
  if (TRANSLATION_META_LEAK_PATTERNS.some((re) => re.test(out))) {
    reasons.push('译文混入了指令、系统或工具元文本，不是源画面的翻译')
  }
  const sourceClauses = countSourceClauses(src)
  const outputSentences = String(out).split(/(?<=[.!?])\s+/).map((part) => part.trim()).filter(Boolean).length
  if (sourceClauses > 0 && outputSentences > Math.max(2, sourceClauses + 1)) {
    reasons.push(`译文扩成了 ${outputSentences} 句，超过源文 ${sourceClauses} 个分句可承载的范围`)
  }
  return reasons
}

// 软告警：核心事实覆盖不足（字面关键词核对），返回缺失概念标签，不作硬拒依据。
// 2026-12-22 降级原因：判据按字面命中，复合词会误触发——「手机/手提包」命中「手/爪」，
// 英文 phone/handbag 不满足 \bhands?\b，完美译文也被硬拒（实测 ep52 镜 4-1 段首基线两轮皆死、
// 镜 2-1 world_state_en 同因）。覆盖不足不产生废片机理，改为可见软告警。
export function translationCoverageGaps(source, output, field = '', nameMap = null) {
  const { src, out } = normalizePairForQuality(source, output, nameMap)
  if (!out || !src) return []
  const narrativeField = ['description_en', 'action_note_en', 'world_state_en', 'world_state_end_en', 'final_frame_en'].includes(field)
  if (!narrativeField) return []
  const triggered = TRANSLATION_GROUNDING_CONCEPTS.filter((item) => item.zh.test(src))
  if (!triggered.length) return []
  const matched = triggered.filter((item) => item.en.test(out))
  const minimum = Math.max(1, Math.ceil(triggered.length * 0.4))
  if (matched.length >= minimum) return []
  return triggered.filter((item) => !item.en.test(out)).map((item) => item.label).slice(0, 6)
}

// 翻译调用失败的原因文案。类别取自 classifyError（doubao.js 抛错时写在 error.code）：
// 授权/额度类失败重试无效，要先改配置；连接、超时、服务端错误是暂时性的，稍后重试即可。
// 两类此前共用一句「翻译服务两次调用失败」，用户分不清该等还是该改配置。
function translationFailureLead(e) {
  return e?.code === 'auth' ? '文本模型密钥被拒绝或额度已用完，重试无效' : '翻译服务两次调用失败'
}
function translationFailureAction(e) {
  return e?.code === 'auth' ? '请到「AI 模型配置」检查文本模型的密钥与额度' : '请检查文本模型配置'
}

// soft 项统一出口：词预算类（用户无法理解也无法行动的内部指标）只打内部控制台日志；
// 真实内容类（漏词、否定词根等）才告警给用户。译文均按现状交给编译器，不因词数触发重试或裁剪。
const WORD_BUDGET_WARNING_CODES = new Set(['FIELD_WORD_BUDGET_OVER', 'DESC_ACTION_WORD_BUDGET_OVER'])
function recordConservationWarnings(shot, warnings) {
  if (!warnings.length) return
  const budgetWarnings = warnings.filter((w) => WORD_BUDGET_WARNING_CODES.has(w.code))
  const contentWarnings = warnings.filter((w) => !WORD_BUDGET_WARNING_CODES.has(w.code))
  if (budgetWarnings.length) {
    console.log(`[h3PromptTranslator:word-budget] 镜 ${shot.shot_number || '?'} ${budgetWarnings.map((w) => `${w.field} ${w.label}`).join('；')}（仅内部观测，已放行）`)
  }
  if (!contentWarnings.length) return
  recordAlert({
    episodeId: shot.episode_id ?? null, shotId: shot.id ?? null, shotNumber: shot.shot_number || '',
    source: 'translate', level: 'warn',
    message: `镜 ${shot.shot_number || '?'} 的英文译文有可继续出片的软提示（${contentWarnings.map((w) => `${w.field} ${w.label}${w.evidence ? `，原文「${w.evidence}」` : ''}`).join('；')}）。覆盖/漏译类按字面关键词核对，可能误报（如「手机/手提包」会误触发「手/爪」、「洗手台」并不指身体部位）；否定词类会被 H3 当正向指令执行（被否定的对象反而被画出来），建议改写成正面陈述后重新出片——如英文确实漏了动作，可改写该句后重新出片`,
    detail: JSON.stringify({ stage: 'field-translation', warnings: contentWarnings }).slice(0, 2000),
  })
}

export async function translateShotFields(shot = {}, ctx = {}) {
  const { characterNames = [], sceneNames = [], extraNames = [], voiceClone = false, voicedNames = [], wordBudget = null, nameMap = null, characterFaces = [], presetWorldState = null } = ctx

  const dlgRaw = shot.dialogue
  const dlgArr = Array.isArray(dlgRaw) ? dlgRaw : (dlgRaw && typeof dlgRaw === 'object' ? [dlgRaw] : [])
  const toneList = dlgArr.map((x) => String(x?.tone || '').trim()).filter(Boolean)

  // 专名保留白名单（改动1/2/4，2026-10-11）：角色 + 场景 + 道具 + world_state @提及名。
  // 「@大白熊右前爪」这类部位/状态引用归约到其主体角色「大白熊」，避免把部位词当专名喂给 LLM。
  // 判定「库内英文副本是否含中文」前必须先剥离这些中文名——否则「含合法中文角色名的合规英文副本」
  // 会被误判含中文而丢弃（1-2 骑手污染根因：一二/布布随 world_state_in 被喂给 LLM）。
  const propNames = (() => {
    const raw = shot.prop_assets || shot.propAssets || []
    const arr = Array.isArray(raw)
      ? raw
      : (() => { try { return JSON.parse(String(raw || '[]')) } catch { return [] } })()
    return (Array.isArray(arr) ? arr : []).map((x) => String(x || '').trim()).filter(Boolean)
  })()
  // 本集已登记、且在本镜源文里逐字出现的资产名，同样按专名保护（2026-12-19 实测：段 541 的镜 3-4/3-6/3-7 正文
  // 多次出现「纸卷」，但分镜的道具栏为空——只按镜头各栏生成的名单保护不到它，模型译成 paper roll 也不触发
  // 专名校验，而同段参考图已附上道具）。名单以本集资产登记表（nameMap）为准，不依赖分镜把每镜各栏填全。
  const sourceTextForNames = [
    shot.description, shot.action_note || shot.actionNote, shot.overall_soundscape || shot.overallSoundscape,
    shot.sound_effects || shot.soundEffects, shot.human_voice || shot.humanVoice, shot.non_diegetic_music || shot.nonDiegeticMusic,
    shot.emotion_tone || shot.emotionTone, shot.goal, shot.world_state_in || shot.worldStateIn, shot.world_state_out || shot.worldStateOut,
    shot.final_frame || shot.finalFrame,
  ].join('\n')
  const registeredInSource = [...(nameMap instanceof Map ? nameMap.keys() : [])]
    .filter((name) => name && sourceTextForNames.includes(name))
  const declaredNames = [...new Set([...characterNames, ...sceneNames, ...propNames, ...extraNames, ...registeredInSource])].filter(Boolean)
  const declaredNamesSorted = [...declaredNames].sort((a, b) => b.length - a.length)
  const reduceAtToken = (token) => {
    for (const d of declaredNamesSorted) {
      if (token === d || token.startsWith(d)) return d
    }
    // 归约不到已声明资产名 = 这不是一个专名，而是「@名字+后续正文」被整段刮下来
    // （2026-11-23 实测：1-6 是只拍一二的特写镜，characters 只声明一二，进镜态却承接了
    //  1-5 的「@布布位于中央偏右……」；旧逻辑把这整段当成专名，译文必然「丢名」→
    //  world_state_en 字段判定失败 → 出片在编译期被拦死，且是否踩雷取决于上一镜末帧的写法）。
    return ''
  }
  const atMentionNames = []
  for (const m of `${String(shot.world_state_in || shot.worldStateIn || '')} ${String(shot.world_state_out || shot.worldStateOut || '')}`.matchAll(/@([^\s·：:，,。；;]+)/g)) {
    atMentionNames.push(reduceAtToken(m[1].trim()))
  }
  const safeNames = [...new Set([...declaredNames, ...atMentionNames])].filter(Boolean)
  const safeNamesSorted = [...safeNames].sort((a, b) => b.length - a.length)

  // 首尾状态与含中文的末帧分别接入出片链路，禁止把末态复用成首态。
  // 英文预置视图（2026-11-22 中英双轨退役）：结构化 initial/final_state_json 的英文视图由
  // 编译期 stateViewsForShot 确定性渲染（与 final_frame 同源），经 ctx.presetWorldState 传入，
  // 命中即直用、不再送 LLM 盲翻——同源渲染保证与末帧逐字一致。缺结构的旧镜走 LLM 兼容路径。
  const worldStateRaw = String(shot.world_state_in || shot.worldStateIn || '').replace(/@/g, '').trim()
  const worldStateEndRaw = String(shot.world_state_out || shot.worldStateOut || '').replace(/@/g, '').trim()
  const finalFrameRaw = String(shot.final_frame || shot.finalFrame || '').replace(/@/g, '').trim()
  const finalFrameNeedsTranslate = finalFrameRaw && CJK_DIRTY_RE.test(finalFrameRaw)
  const presetIn = String(presetWorldState?.world_state_en || '').trim()
  const presetOut = String(presetWorldState?.world_state_end_en || '').trim()
  const worldStateProvided = Boolean(presetIn)
  const worldStateEndProvided = Boolean(presetOut)
  // 已有预置英文时，从中文源里摘掉对应字段：既省一次无谓翻译，也避免 LLM 产出被丢弃后
  // 仍被判「含中文」而触发重试/降级（原逻辑会因中文源必然产出中文而误判整批失败）。
  const cnWorldState = worldStateProvided ? '' : worldStateRaw
  const cnWorldStateEnd = worldStateEndProvided ? '' : worldStateEndRaw

  const cacheKey = JSON.stringify({
    promptVersion: shotTranslatorPromptVersion(),
    d: shot.description || '',
    a: shot.action_note || shot.actionNote || '',
    s: [shot.overall_soundscape || shot.overallSoundscape, shot.sound_effects || shot.soundEffects, shot.human_voice || shot.humanVoice].filter(Boolean).join('；'),
    m: shot.non_diegetic_music || shot.nonDiegeticMusic || '',
    t: toneList,
    et: String(shot.emotion_tone || shot.emotionTone || '').trim(),
    g: String(shot.goal || '').trim(),
    n: safeNames,
    nameMap: [...(nameMap instanceof Map ? nameMap : new Map()).entries()],
    vc: voiceClone ? voicedNames : false,
    // 预算指令会改变译文长度与取舍，所有影响提示词的预算字段都必须进缓存键。
    wb: wordBudget
      ? {
          descActionMax: Number(wordBudget.descActionMax) || 0,
          detailedWordMax: Number(wordBudget.detailedWordMax) || 0,
          totalShotMax: Number(wordBudget.totalShotMax) || 0,
          goalMaxWords: Number(wordBudget.goalMaxWords) || 0,
          emotionToneMaxWords: Number(wordBudget.emotionToneMaxWords) || 0,
          finalFrameMaxWords: Number(wordBudget.finalFrameMaxWords) || 0,
          worldStateOpeningMaxWords: Number(wordBudget.worldStateOpeningMaxWords) || 0,
          worldStateEndMaxWords: Number(wordBudget.worldStateEndMaxWords) || 0,
          fieldToleranceWords: Number(wordBudget.fieldToleranceWords) || 0,
          sharedBaseline: wordBudget.sharedBaseline === true,
        }
      : 0,
    w: cnWorldState,
    we: cnWorldStateEnd,
    // 预置英文进缓存键：结构化状态被编辑后预置值变化必须重译（同中文不同预置 = 不同输入）。
    pw: presetIn,
    pe: presetOut,
    f: finalFrameNeedsTranslate ? finalFrameRaw : '',
    // 镜头语言进缓存键（2026-10-18）：译文用词须适配本镜视角/运镜（规则 3），
    // 镜头字段改了必须重译，否则会命中按旧镜头上下文翻译的缓存结果。
    cn: cameraContextLine(shot),
    // 角色外观档案进缓存键（2026-11-07）：档案是媒介纪律（规则 13）的触发数据，
    // 角色外观被重新提取/编辑后，旧译文必须过期重译，否则平涂纪律永远到不了旧稿。
    cf: Array.isArray(characterFaces) && characterFaces.length
      ? crypto.createHash('sha256')
        .update(JSON.stringify(characterFaces.map((f) => [String(f.name || ''), String(f.face || '')])))
        .digest('hex').slice(0, 12)
      : '',
  })

  if (translationCache.has(cacheKey)) {
    const cached = translationCache.get(cacheKey)
    // 缓存命中也要过守恒（2026-11-08 实证）：守恒规则上线前入缓存的译文可能带残句
    //（goal_en "holds its open"），命中即返回等于守恒校验被缓存绕过——坏英文永远洗不掉。
    // 只有客观事实项（时间点丢失）才弃用缓存；疑似漏译项按现状放行并告警，与首次翻译同口径。
    const cacheConservation = [
      ['action_note_en', String(shot.action_note || shot.actionNote || ''), cached.action_note_en],
      ['goal_en', String(shot.goal || '').replace(/@/g, ''), cached.goal_en],
    ].map(([field, source, output]) => ({ field, ...actionTranslationConservation(source, output) }))
    if (!cacheConservation.some((c) => c.hard.length)) {
      recordConservationWarnings(shot, cacheConservation.flatMap((c) => c.soft.map((item) => ({ field: c.field, ...item }))))
      return cached
    }
    console.warn(`[h3PromptTranslator] 缓存命中但时间点守恒不过（${cacheConservation.flatMap((c) => c.hard).join('、')}），弃用缓存重译`)
    translationCache.delete(cacheKey)
  }

  const cn = {
    description: String(shot.description || '').replace(/@/g, '').trim(),
    actionNote: String(shot.action_note || shot.actionNote || '').trim(),
    soundscape: [shot.overall_soundscape || shot.overallSoundscape, shot.sound_effects || shot.soundEffects, shot.human_voice || shot.humanVoice].filter(Boolean).join('；').trim(),
    music: String(shot.non_diegetic_music || shot.nonDiegeticMusic || '').trim(),
    tone: toneList.join('，'),
    emotionTone: String(shot.emotion_tone || shot.emotionTone || '').trim(),
    goal: String(shot.goal || '').replace(/@/g, '').trim(),
    // 构图优先项（2026-12-21 治本）：不再独立翻译成 Framing 行，改为注入本镜翻译任务，
    // 由规则 14 融入 description_en / action_note_en。它不是输出字段，故不进 fieldSources。
    composition: String(shot.composition || '').replace(/@/g, '').trim(),
    worldState: cnWorldState,
    worldStateEnd: cnWorldStateEnd,
    finalFrame: finalFrameNeedsTranslate ? finalFrameRaw : '',
  }

  const empty = { description_en: '', action_note_en: '', soundscape_en: '', music_en: '', tone_en: '', emotion_tone_en: '', goal_en: '', world_state_en: '', world_state_end_en: '', final_frame_en: '', failed: false }
  // 降级壳仍要带上预置英文视图：LLM 全挂时这两句是首帧/末帧构图约束的唯一英文源，
  // 不能跟着一起丢（否则回到「LLM 掉线 = 首尾约束整段消失」的老问题）。
  const emptyShell = {
    ...empty,
    world_state_en: presetIn,
    world_state_end_en: presetOut,
  }

  if (!cn.description && !cn.actionNote && !cn.soundscape && !cn.music && !cn.tone && !cn.worldState && !cn.worldStateEnd && !cn.finalFrame) {
    translationCache.set(cacheKey, emptyShell)
    return emptyShell
  }

  const nameList = safeNamesSorted.map((n) => `- ${n}`).join('\n')

  // 预算制（buildShotVideoPromptV4 两遍组装传入）：本镜参考素材多、detailed_description
  // 可用空间有限时，按预算收缩扩写——API 7000 字符硬上限优先于 350-500 词质量区间。
  const goalWordMax = Number(wordBudget?.goalMaxWords) || Number(RULE_REGISTRY.promptBudgets?.goalMaxWords) || 0
  const emotionWordMax = Number(wordBudget?.emotionToneMaxWords) || Number(RULE_REGISTRY.promptBudgets?.emotionToneMaxWords) || 0
  const finalFrameWordMax = Number(wordBudget?.finalFrameMaxWords) || Number(RULE_REGISTRY.promptBudgets?.finalFrameMaxWords) || 0
  const worldStateWordMax = Number(wordBudget?.worldStateOpeningMaxWords) || Number(RULE_REGISTRY.promptBudgets?.worldStateOpeningMaxWords) || 0
  const worldStateEndWordMax = Number(wordBudget?.worldStateEndMaxWords) || Number(RULE_REGISTRY.promptBudgets?.worldStateEndMaxWords) || worldStateWordMax
  const fieldToleranceWords = Math.max(0, Number(wordBudget?.fieldToleranceWords) || 0)
  const fieldBudgetOf = (key) => {
    if (key === 'goal_en') return goalWordMax
    if (key === 'emotion_tone_en') return emotionWordMax
    if (key === 'final_frame_en') return finalFrameWordMax
    if (key === 'world_state_end_en') return worldStateEndWordMax
    if (key === 'world_state_en') return worldStateWordMax
    return 0
  }
  const fallbackTargetOf = (key) => {
    if (key === 'tone_en') return 8
    return fieldBudgetOf(key)
  }
  const budgetNote = `\n【行文精炼与事实守恒】（针对 description_en、action_note_en、soundscape_en、music_en，不设词数上限，不为压词数删减事实）：\n- 事实优先：空间关系、朝向、遮挡、动作时间轴、持物与表演反应必须完整保留\n- 同一条事实只写一次：description_en 写本镜可见状态与变化，action_note_en 写动作和反应，不互相复述\n- 用电影提示词的电报式短语：省略冠词、系动词和重复主语，动作链用分号连接；颜色、材质、静态外貌已由参考图和资产定义承载，本镜没有变化时不复述；同一主体名首次后可用代词或“the hand / the roll”承接\n- soundscape_en / music_en 忠实精炼转写源文已有的声音与乐器，不添加氛围填充或解释情绪功能（原文为空仍返回空字符串）${wordBudget?.sharedBaseline ? '\n- 本镜属于多镜段；段首已统一声明的时段、空气、场景光照、固定几何和角色解剖锁，本镜没有变化时不重复' : ''}`

  // 角色外观档案块（2026-11-07）：规则 13 的触发数据。无档案（出片期回落等调用）
  // 时整块不出现，规则 13 的平涂纪律自然休眠——写实剧与旧调用行为不变。
  const faceBlock = Array.isArray(characterFaces) && characterFaces.length
    ? `\n【本镜出场角色外观档案】（长相与渲染媒介的唯一事实源，规则 13 据此生效；仅用于一致性核对，禁止在镜头正文重复整份身份；不得新增档案没有的五官/材质/尾巴）：\n${characterFaces.map((f) => `- ${f.name}：${f.face}`).join('\n')}\n`
    : ''

  const messages = [
    { role: 'system', content: TRANSLATE_SYSTEM_PROMPT },
    {
      role: 'user',
      content: `资产名（角色/场景/道具，逐字保留中文原文、不翻译）：
${nameList || '（无）'}${faceBlock}
${voiceClone && voicedNames.length ? `\n音色克隆角色（这些角色的台词由克隆音色朗读，必须遵守规则 7）：${voicedNames.join('、')}\n` : ''}
需要忠实转写的已锁定内容（禁止新增事实）：
画面描述：${cn.description || '（空）'}
动作说明：${cn.actionNote || '（空）'}
构图优先项（本镜必须满足的可见性约束，按规则 14 融入上面两项的译文，不单独成句、不新增字段）：${cn.composition || '（空）'}
开场状态（0.00s 首帧硬约束，按规则 8 逐字忠实翻译）：${cn.worldState || '（空）'}
收尾状态（本镜结束时必须成立，按规则 9 逐字忠实翻译）：${cn.worldStateEnd || '（空）'}
末帧（含中文时按规则 10 翻译，纯英文则返回空）：${cn.finalFrame || '（空）'}
环境音与画内音效：${cn.soundscape || '（空）'}
配乐：${cn.music || '（空）'}
语气：${cn.tone || '（空）'}
情绪基调：${cn.emotionTone || '（空）'}
表演行（四段结构：目标{...} | 障碍{...} | 战术{...} | 反应{...}，按 goal_en 规格逐段翻译，正向陈述禁否定句）：${cn.goal || '（空）'}
镜头语言（规则 3：仅供用词适配参考，**禁止写进译文**）：${cameraContextLine(shot) || '（空）'}${budgetNote}

【最后提醒·最高优先级】只输出一个 JSON 对象本体，十个字段名逐字使用：description_en / action_note_en / soundscape_en / music_en / tone_en / emotion_tone_en / goal_en / world_state_en / world_state_end_en / final_frame_en。禁止发明其它键名、禁止嵌套、JSON 外零输出。`,
    },
  ]

  // 输出上限策略（2026-10-01 实测 + OpenAI 官方 API 参考）：
  // 1) max_tokens 是可选参数，缺省即模型自身上限，官方定位是"成本控制"而非必填。
  //    实测当前通道不带该字段时模型写完自然停（finish_reason=stop）。
  // 2) 故首次尝试不设上限，保证译文完整产出——翻译是"必须完整输出"的任务，
  //    被上限掐断 = 整次报废（2026-10-01 事故根因：旧硬编码 2600 截断 JSON）。
  // 3) 仅当个别服务商对缺省请求强加小上限（finish_reason=length）时，
  //    才用显式兜底预算（config.translation.maxTokens，默认 6000）重试一次。
  const fallbackBudget = Math.max(500, Number(config.translation?.maxTokens) || 6000)
  let truncated = false
  const partial = acceptedTranslationFields.get(cacheKey)
  let repairFields = partial?.failures || []
  const acceptedFields = { ...(partial?.fields || {}) }
  const fieldSources = { description_en: cn.description, action_note_en: cn.actionNote, soundscape_en: cn.soundscape, music_en: cn.music, tone_en: cn.tone, emotion_tone_en: cn.emotionTone, goal_en: cn.goal, world_state_en: cn.worldState, world_state_end_en: cn.worldStateEnd, final_frame_en: cn.finalFrame }
  // JSON 不可解析的纠偏记忆（2026-11-10）：此前解析失败没有专属重试注记，落到默认的
  // 「上一次输出含中文」分支——诊断与病因不符，模型无从纠正，第二次原样再失败。
  let jsonBrokenMemo = false
  // 2026-10-31：分片兜底的触发面从「仅截断」扩到「思考烧穿/空正文/超时」。
  // 现役通道实证（镜 1-2/1-5 探针）：整镜大任务下模型思考阶段吃光输出预算，两次尝试
  // 死在异常/空主字段路径，根本走不到 truncated 分支——分片兜底形同虚设。
  let shardWorthy = false
  let shardReason = ''
  // 定向修复轮「答非所问」（待修字段一个都没给出译文）不是确定性的内容问题：多给一次修复机会。
  let repairNonAnswer = false
  let repairExtraAttempt = false

  // 修复轮之后仍未通过的字段只剩「非必填字段」、且必填字段都已验收：这类修复无论怎么失败都不该让整镜出片失败——
  // 未通过的字段置空放行 + 告警（2026-12-18：此前这类字段为空时既不修复也不告警，英文稿静默缺项）。
  // 判据看「仍未通过的字段」，而不是本轮请求的修复清单：第一轮画面描述与音效同时出错、修复轮画面描述
  // 已修好只剩音效未过时，同样属于「只剩非必填字段」，不能再判整镜失败。
  const stillMissingFields = () => repairFields.map((f) => f.field).filter((field) => !String(acceptedFields[field] || '').trim())
  const optionalOnlyRepair = () => {
    const missing = stillMissingFields()
    return missing.length > 0
      && missing.every((field) => OPTIONAL_TRANSLATION_KEYS.has(field))
      && TRANSLATION_RESULT_KEYS.every((k) => OPTIONAL_TRANSLATION_KEYS.has(k) || !fieldSources[k] || Boolean(acceptedFields[k]))
  }
  // 降级结果不入 translationCache：下次编译自动重译，有机会补齐。
  const optionalOnlyDegraded = (missingFields, cause = '') => {
    recordAlert({
      episodeId: shot.episode_id ?? null, shotId: shot.id ?? null, shotNumber: shot.shot_number || '',
      source: 'translate', level: 'warn',
      message: `镜 ${shot.shot_number || '?'} 的英文译文有 ${missingFields.length} 项没有译出来（${missingFields.join('、')}），本次英文稿不含这几项内容；可改写该镜内容后重新出片`,
      detail: JSON.stringify({ stage: 'field-translation', missingFields, cause: String(cause || '').slice(0, 200) }).slice(0, 2000),
    })
    acceptedTranslationFields.delete(cacheKey)
    return { ...emptyShell, ...acceptedFields, failed: false }
  }
  for (let attempt = 0; attempt < (repairNonAnswer || repairExtraAttempt ? 3 : 2); attempt++) {
    // 两次尝试之间退避（2026-10-29）：原先 continue 立即重试，同一通道的瞬态抖动
    //（思考未落正文/ fetch failed / 截断）会连续命中两次，等于只试了一次。
    if (attempt > 0) await new Promise((r) => setTimeout(r, 1200 + Math.floor(Math.random() * 600)))
    try {
      const maxTokens = attempt === 0 ? null : fallbackBudget
      const msgs = attempt === 0 && !repairFields.length
        ? messages
        : repairFields.length
          ? [
              { role: 'system', content: TRANSLATE_SYSTEM_PROMPT + '\n【定向修复优先】本次仅返回用户列出的待修字段，其他已验收字段由程序保留；本指令优先于十字段全量输出要求。只翻译对应源文，不能复写其他字段。' },
              // 修复请求保持「翻译任务」的形态：只给待修字段的源文和一句可读的问题说明。
              // 不再附内部错误码、源文摘录和被否决的上一版译文（2026-12-18，实测 qwen4-max）：
              // 带「失败原因 + 候选译文」的修复请求，3 次都没有返回待修字段的译文，其中 2 次
              // 的原始返回是与翻译无关的长文（记忆笔记、镜头设计）；而整镜翻译请求几十次都正常。
              { role: 'user', content: `专名可用已登记英文名：${JSON.stringify(Object.fromEntries(nameMap instanceof Map ? nameMap : []))}${faceBlock}\n需要重新翻译的字段及唯一源文：${JSON.stringify(Object.fromEntries(repairFields.map(({ field }) => [field, fieldSources[field]])))}\n上一版译文的问题（重翻时必须避免）：\n${repairFields.map(({ field, reason }) => `- ${field}：${reason}`).join('\n')}\n只返回这些字段的 JSON 对象。动作主体、身体部件、遮挡和先后不可省略。` },
            ]
        : truncated
          ? [
              messages[0],
              { role: 'assistant', content: '（上一次输出被长度上限截断，请直接输出完整 JSON 本体，不要解释文字或 markdown 围栏）' },
              { ...messages[1], content: messages[1].content + '\n\n【重要】直接输出 JSON 本体，不要任何解释、前言或 markdown 围栏。' },
            ]
          : jsonBrokenMemo
            ? [
                messages[0],
                { role: 'assistant', content: '（上一次输出无法解析为 JSON，请重新输出严格合法的 JSON 对象）' },
                { ...messages[1], content: messages[1].content + '\n\n【JSON 修复】上一次输出无法被解析为 JSON（常见原因：JSON 外面带了说明文字或 markdown 围栏；字符串值里直接写了换行/制表符等裸控制字符；引号未转义；对象未闭合）。请只输出一个 JSON 对象本体：以 { 开头、以 } 结尾，字符串值内部不得出现真实换行（需要换行请写成 \\n），双引号必须转义，十个字段名逐字使用本提示约定的键名。' },
              ]
            : [
                  messages[0],
                  { role: 'assistant', content: '（上一次输出含中文，请重新输出纯英文 JSON）' },
                  { ...messages[1], content: messages[1].content + '\n\n【重要】输出必须是纯英文（资产名除外：角色/场景/道具名按规则 2 保留中文原文），不得出现任何中文描述词。' },
                ]
      const { text, finishReason } = await chatCompletion(msgs, {
        temperature: 0.4,
        maxTokens,
        // enable_thinking 是 DashScope/Qwen 系参数，对当前通道（api.aisj.ai 中转 Gemini）
        // 实测无效（带不带输出一致）；保留是为了文本通道热切换 Qwen/DashScope 模型时依然生效。
        disableThinking: true,
        responseFormat: { type: 'json_object' },
        timeoutMs: config.timeouts.llm.repair,
        usageContext: { task: 'h3-prompt-translate', episodeId: shot.episode_id ?? null },
        returnMeta: true,
      })
      // 截断说明输出被长度上限掐断：首次（未设上限）= 服务商强加了小默认上限；
      // 重试（显式预算）= 预算仍不足。追加"纯英文"指令救不了截断，直接换预算策略重试。
      if (finishReason === 'length' || finishReason === 'max_tokens') {
        truncated = true
        console.warn(`[h3PromptTranslator] 翻译输出被截断（${attempt === 0 ? '未设上限，疑为服务商默认上限所致' : `显式兜底预算 ${fallbackBudget} token 仍不足`}，完成原因 ${finishReason}），${attempt === 0 ? `改用显式预算 ${fallbackBudget} 重试` : '已达重试上限'}`)
        continue
      }
      truncated = false
      // 实测当前通道（api.aisj.ai 中转 gemini-3.8-flash）3/3 无视 response_format=json_object，
      // 输出 ```json 围栏包裹（旧正则可剥）甚至散文+JSON 混合体（旧正则剥不了）；
      // 截断时还会出现 Unterminated string。extractJsonFromText 先剥围栏、
      // 再按配平花括号提取子串兜底，避免整次失败、全部字段跟着降级为空。
      const parsed = normalizeTranslatedKeys(extractJsonFromText(text))
      if (!parsed) {
        // 可观测性（2026-11-10）：解析失败此前不留原始输出，故障只能靠猜（当日两次降级
        // 无法归因）。落一份到 tasks/ 供事后定位（dumpTranslateRaw，限 16KB）。
        dumpTranslateRaw(text, '')
        console.warn('[h3PromptTranslator] 翻译输出无法解析为 JSON')
        jsonBrokenMemo = true
        throw new Error('无法从模型输出中提取有效 JSON')
      }
      const result = {
        description_en: String(parsed.description_en || '').trim(),
        action_note_en: String(parsed.action_note_en || '').trim(),
        soundscape_en: String(parsed.soundscape_en || '').trim(),
        music_en: String(parsed.music_en || '').trim(),
        tone_en: String(parsed.tone_en || '').trim(),
        emotion_tone_en: String(parsed.emotion_tone_en || '').trim(),
        goal_en: String(parsed.goal_en || '').trim(),
        // 首尾状态：编译期确定性渲染的预置英文优先于 LLM 盲翻结果（见上方预置注释）。
        world_state_en: worldStateProvided ? presetIn : String(parsed.world_state_en || '').trim(),
        world_state_end_en: worldStateEndProvided ? presetOut : String(parsed.world_state_end_en || '').trim(),
        final_frame_en: String(parsed.final_frame_en || '').trim(),
        failed: false,
      }
      // 每字段独立验收和修复；合格字段字节级保留，不因一个动作漏项整批重抽。
      if (repairFields.length) {
        const allowed = new Set(repairFields.map(({ field }) => field))
        for (const key of TRANSLATION_RESULT_KEYS) if (!allowed.has(key)) result[key] = acceptedFields[key] || ''
      }
      const failures = []
      // 疑似漏译（语义推断）只收集不判失败，整轮验收通过后统一告警。
      const softWarnings = []
      let producedFields = 0
      for (const key of TRANSLATION_RESULT_KEYS) {
        const source = fieldSources[key]
        if (!source) {
          if (!(key === 'world_state_en' && worldStateProvided) && !(key === 'world_state_end_en' && worldStateEndProvided)) result[key] = ''
          acceptedFields[key] = result[key]
          continue
        }
        let output = applyAssetNameMap(result[key], nameMap).text
          .replace(/@(?=<Subject \d+>|[A-Za-z])/g, '')
        const visibleSource = WORLD_STATE_KEYS.includes(key) ? filterOffscreenStateEntries(source) : source
        result[key] = output
        if (output.trim()) producedFields++
        const negationWord = output.trim() ? (stripDialogueBlocks(output).match(OUTPUT_NEGATION_RE) || [''])[0] : ''
        if (negationWord) {
          softWarnings.push({ field: key, code: 'OUTPUT_NEGATION', label: `含否定词 ${negationWord}`, evidence: '' })
        }
        const required = !OPTIONAL_TRANSLATION_KEYS.has(key)
        const reasons = []
        // 源文有内容而译文为空：十个字段一律先记为未完成——非必填字段同样进定向修复，不再静默丢失；
        // 重试之后仍为空的非必填字段只降级放行 + 告警（见下方 failures 处理），不把出片卡死。
        // 必填字段的判据与改前一致（源文非空即算）；非必填字段另把整句「无/没有/空」视为没有源文。
        const sourced = required ? Boolean(visibleSource) : sourceHasContent(visibleSource)
        if (!output.trim() && sourced) reasons.push('非空源文未产出译文')
        // <d>…</d> 内的中文是官方允许的原文对白（ref-en），不算残留；块外中文才算（2026-12-22）。
        if (hasCjkOutsideDialogue(output)) reasons.push('专名映射后仍有中文正文')
        reasons.push(...translationOutputQualityReasons(visibleSource, output, key, nameMap))
        const coverageGaps = translationCoverageGaps(visibleSource, output, key, nameMap)
        if (coverageGaps.length) {
          softWarnings.push({
            field: key,
            code: 'GROUNDING_COVERAGE_LOW',
            label: `缺 ${coverageGaps.join('、')}`,
            evidence: String(visibleSource).slice(0, 120),
          })
        }
        const dropped = findDroppedProperNames([{ source: visibleSource, output }], safeNames, nameMap)
        const descriptionNamesDropped = dropped.length > 0 && dropped.every((name) => {
          const en = nameMap instanceof Map ? String(nameMap.get(name) || '').trim() : ''
          const description = String(result.description_en || '')
          return Boolean(description.trim()) && (description.includes(name) || (en && description.includes(en)))
        })
        // 动作行紧跟本镜画面描述：描述已点名同一主体时，英文用 "the hand / the roll" 承接
        // 不会失去指称；环境声/配乐里的道具名降为普通名词也不影响画面绑定。末帧与首尾状态
        // 仍是构图硬约束，专名丢失继续打回。
        const allowContextualNameLoss = (key === 'action_note_en' && Boolean(String(result.description_en || '').trim())
          && (descriptionNamesDropped || characterNames.length <= 1))
          // 表演行四段是动机/障碍/战术/反应短语，允许用代词或「the roll」承接；
          // 主体绑定由同镜 description/action 与编译期 <Subject N> 标签完成，不能因为
          // 某一段省了角色名就把整条表演行判丢专名。
          || key === 'goal_en'
          || (OPTIONAL_TRANSLATION_KEYS.has(key) && key !== 'final_frame_en')
        // 失败原因会原样进入「定向修复」请求：写明该怎么改（保留中文原名或用登记英文名），
        // 模型才知道是名字被译成了泛称（2026-12-18 实测 qwen4-max：镜 2-4 两轮都把「纸卷」写成 paper roll）。
        if (dropped.length && !allowContextualNameLoss) reasons.push(`丢失专名：${dropped.join('、')}（译文须逐字保留这些中文资产名，或使用其登记英文名：${dropped.map((n) => `${n}=${nameMap instanceof Map ? (nameMap.get(n) || '（未登记）') : '（未登记）'}`).join('、')}）`)
        const fieldWordMax = fieldBudgetOf(key)
        // 表演行四段在最终稿里还会套 objective/obstacle/tactic/reaction 标签。模型常把冠词、
        // 系动词和 still/one 这类虚词照搬进来，导致四段合计超预算；只在超预算时做确定性
        // 去虚词压缩，不改写动词、对象、方向或反应事实。
        if (key === 'goal_en' && fieldWordMax && englishWordCount(output) > fieldWordMax) {
          const compacted = output
            .replace(/\b(?:the|a|an|is|are|was|were|still|one)\b/gi, ' ')
            .replace(/\s*\|\s*/g, ' | ')
            .replace(/\s+/g, ' ')
            .replace(/\s+([,.;!?])/g, '$1')
            .trim()
          if (englishWordCount(compacted) < englishWordCount(output)) {
            output = compacted
            result[key] = output
          }
        }
        const fieldHardMax = fieldWordMax
          ? fieldWordMax + (key === 'emotion_tone_en' ? 1 : fieldToleranceWords)
          : 0
        // 词数超目标不重试、不裁剪、不向用户告警（2026-12-24 用户拍板全链路静默）：
        // softWarnings 中的词预算项由 recordConservationWarnings 统一转入内部控制台日志。
        if (fieldHardMax && output.trim() && englishWordCount(output) > fieldHardMax) {
          softWarnings.push({
            field: key,
            code: 'FIELD_WORD_BUDGET_OVER',
            label: `${englishWordCount(output)} 词，超过目标 ${fieldWordMax} 词（上限 ${fieldHardMax}）`,
            evidence: String(visibleSource).slice(0, 120),
          })
        }
        if (key === 'action_note_en' || key === 'goal_en') {
          const conservation = actionTranslationConservation(source, output)
          reasons.push(...conservation.hard)
          softWarnings.push(...conservation.soft.map((item) => ({ field: key, ...item })))
        }
        if (reasons.length) {
          failures.push({ field: key, code: 'TRANSLATION_FIELD_INVALID', empty: !output.trim(), reason: reasons.join('；'), sourceExcerpt: String(source).slice(0, 120), candidatePreview: output.length > 480 ? `${output.slice(0, 240)}…${output.slice(-240)}` : output })
          result[key] = ''
        } else acceptedFields[key] = output
      }
      // 外部显式传入 wordBudget 时仅记录合计超额的内部观测项（不置空、不触发修复）。
      if (wordBudget?.descActionMax) {
        const budgetFields = ['description_en', 'action_note_en']
          .filter((key) => Boolean(fieldSources[key]) && Boolean(String(result[key] || '').trim()))
        const combinedWords = budgetFields.reduce((sum, key) => sum + englishWordCount(result[key]), 0)
        const combinedHardMax = wordBudget.descActionMax + Math.max(fieldToleranceWords, 2)
        if (combinedWords > combinedHardMax) {
          // 合计超限同降为软告警（2026-12-22）：装配层按句界裁剪并保护动作拍点，
          // 不再把两字段置空触发定向修复/兜底（实测 ep52 镜 2-1 忠实 83-94 词 vs 上限 67，必死）。
          softWarnings.push({
            field: 'description_en+action_note_en',
            code: 'DESC_ACTION_WORD_BUDGET_OVER',
            label: `合计 ${combinedWords} 词，超过本镜目标 ${wordBudget.descActionMax} 词（上限 ${combinedHardMax}）`,
            evidence: '',
          })
        }
      }
      if (failures.length) {
        acceptedTranslationFields.set(cacheKey, { fields: { ...acceptedFields }, failures })
        console.warn('[h3PromptTranslator:field-failure]', JSON.stringify({ shotNumber: shot.shot_number || '', episodeId: shot.episode_id ?? null, attempt: attempt + 1, failures }))
        // 有源文的字段一个译文都没有 = 模型回答的形状没被认出来（未知外壳等）：留一份原始返回供定位。
        if (attempt === 0 && failures.length && producedFields === 0) dumpTranslateRaw(text, 'all-empty-')
        if (attempt === 0) { repairFields = failures; continue }
        // 修复轮之后仍未通过的字段只剩非必填字段（必填字段已验收；没译出或译文没过关都算）：不再重试、也不判失败——
        // 置空放行并告警（英文稿缺这几项内容，但画面/动作/构图硬约束齐全，不值得为它把出片卡死）。
        if (optionalOnlyRepair()) {
          recordConservationWarnings(shot, softWarnings)
          return optionalOnlyDegraded(stillMissingFields())
        }
        // 修复轮答非所问（待修字段一个都没有译文）：留证后再给一次修复机会；两次都答非所问才判失败。
        // 看模型的原始返回（parsed），不看 result：验收不通过的字段在上面已被置空，
        // 拿 result 判断会把「返回了译文但没过关」误判成「没返回译文」。
        const nonAnswer = repairFields.every(({ field }) => !String(parsed[field] ?? '').trim())
        if (nonAnswer && attempt === 1 && !wordBudget) {
          dumpTranslateRaw(text, 'repair-non-answer-')
          console.warn(`[h3PromptTranslator] 镜 ${shot.shot_number || '?'} 定向修复没有返回任何待修字段的译文（模型答非所问），再修复一次`)
          repairNonAnswer = true
          continue
        }
        const retryableFieldFailure = failures.some(({ reason }) => /丢失专名|超过目标|超过本镜目标|未产出译文/.test(String(reason || '')))
        if (retryableFieldFailure && attempt === 1 && !wordBudget) {
          repairFields = failures
          repairExtraAttempt = true
          console.warn(`[h3PromptTranslator] 镜 ${shot.shot_number || '?'} 定向修复仍缺专名或超预算，再给一次定向修复机会`)
          continue
        }
        const remainingFailures = []
        for (const failure of failures) {
          const fallbackTolerance = ['description_en', 'action_note_en', 'goal_en'].includes(failure.field)
            ? fieldToleranceWords
            : Math.min(3, fieldToleranceWords)
          const fallback = await translateFieldFallback(failure.field, fieldSources[failure.field], {
            targetWords: fallbackTargetOf(failure.field),
            toleranceWords: fallbackTolerance,
            nameMap,
            shot,
          })
          if (fallback) {
            result[failure.field] = fallback
            acceptedFields[failure.field] = fallback
          } else {
            remainingFailures.push(failure)
          }
        }
        if (!remainingFailures.length && wordBudget?.descActionMax) {
          const combinedWords = ['description_en', 'action_note_en']
            .reduce((sum, key) => sum + englishWordCount(result[key] || ''), 0)
          const combinedHardMax = wordBudget.descActionMax + Math.max(fieldToleranceWords, 2)
          if (combinedWords > combinedHardMax) {
            softWarnings.push({
              field: 'description_en+action_note_en',
              code: 'DESC_ACTION_WORD_BUDGET_OVER',
              label: `兜底后合计 ${combinedWords} 词，超过本镜上限 ${combinedHardMax}`,
              evidence: '',
            })
          }
        }
        if (!remainingFailures.length) {
          recordConservationWarnings(shot, softWarnings)
          translationCache.set(cacheKey, result)
          acceptedTranslationFields.delete(cacheKey)
          return result
        }
        const reason = nonAnswer
          ? `译文未通过验收规则（定向修复${attempt >= 2 ? '两次' : ''}都没有返回译文，模型答非所问）：${remainingFailures.map(({ field, reason }) => `${field}: ${reason}`).join('；')}`
          : `译文未通过验收规则（整镜与定向修复两轮结果相同，重翻无效）：${remainingFailures.map(({ field, reason }) => `${field}: ${reason}`).join('；')}`
        recordAlert({ episodeId: shot.episode_id ?? null, shotId: shot.id ?? null, shotNumber: shot.shot_number || '', source: 'translate', level: 'warn', message: `镜 ${shot.shot_number || '?'} 的英文定向修复仍未完成：${reason}`, detail: JSON.stringify({ stage: 'field-translation', failures: remainingFailures }).slice(0, 2000) })
        // 修复轮之后仍未通过：留一份本次原始返回供事后定位（2026-12-19：段 543 镜 3-12 的修复轮没有任何留证，
        // 无法判断是模型没给译文还是回答的外形没被认出）。
        dumpTranslateRaw(text, 'repair-failed-')
        // 整镜 + 定向修复两轮都被验收规则拒绝 = 确定性内容问题，重跑只会得到同一结果：
        // 标记不可重试，让上层直接带原因返回，不再整镜重翻（旧路径一镜白耗 4 次调用）。
        // 模型偶发答非所问/漏字段属于服务波动，交上层整镜重试；纯预算或语义冲突仍按
        // 确定性失败处理，避免同一内容无意义地重复扣费。
        const transientFieldFailure = remainingFailures.some(({ reason: failureReason }) => /未产出译文|答非所问/.test(String(failureReason || '')))
        return { ...result, ...acceptedFields, failed: true, reason, failures: remainingFailures, retryable: transientFieldFailure }
      }
      recordConservationWarnings(shot, softWarnings)
      translationCache.set(cacheKey, result)
      acceptedTranslationFields.delete(cacheKey)
      return result
    } catch (e) {
      console.warn(`[h3PromptTranslator] 第 ${attempt + 1} 次翻译失败`, e.message)
      if (attempt === 0) continue
      // 修复对象只剩非必填字段时，修复请求出错也不让整镜失败：置空放行 + 告警。
      if (optionalOnlyRepair()) return optionalOnlyDegraded(stillMissingFields(), e?.message || e)
      // 2026-10-31：瞬态/内容类失败（思考烧穿、超时、网络抖动）两次未成 → 交分字段兜底
      // 再试一次；配置/鉴权类错误（分片也没用）保持原样即时告警降级。
      const shardable = e?.code === 'content' || e?.code === 'timeout' || e?.status === 0
        || (e?.status == null && e?.code == null)
      if (!shardable) {
        recordAlert({
          episodeId: shot.episode_id ?? null, shotId: shot.id ?? null, shotNumber: shot.shot_number || '',
          source: 'translate', level: 'warn',
          message: `镜 ${shot.shot_number || '?'} 的英文翻译两次调用均失败（${String(e.message || e).slice(0, 120)}）——${translationFailureAction(e)}后重新出片`,
        })
        // 服务调用失败与确定性内容失败性质不同，显式标记可重试，交上层按原口径处理。
        const degraded = { ...empty, ...acceptedFields, failed: true, retryable: true, reason: `${translationFailureLead(e)}（${String(e.message || e).slice(0, 80)}）`, failures: repairFields }
        return degraded
      }
      shardWorthy = true
      shardReason = `${translationFailureLead(e)}（${String(e.message || e).slice(0, 80)}）`
      break
    }
  }

  if (repairFields.length) {
    const failures = repairFields.map((failure) => ({ ...failure, code: 'TRANSLATION_REPAIR_INCOMPLETE' }))
    if (optionalOnlyRepair()) return optionalOnlyDegraded(stillMissingFields())
    return { ...empty, ...acceptedFields, failed: true, reason: shardReason || '字段定向修复未完成', failures }
  }

  // 整镜失败（截断/ 思考烧穿/ 瞬态异常）：先按字段组拆小任务重试（2026-10-30 建，
  // 10-31 触发面扩到全部瞬态失败路径），不能一上来就要求用户换模型。
  // 小组仍失败（__noShard 即本调用已是分片）才落告警给用户可做的动作。
  if (truncated || shardWorthy) {
    if (!ctx.__noShard) {
      console.warn(`[h3PromptTranslator] 镜 ${shot.shot_number || '?'} 整镜翻译失败（${truncated ? '连续截断' : shardReason}），切换分字段翻译兜底`)
      return translateShotFieldsInShards(shot, ctx)
    }
    const reason = truncated
      ? `镜 ${shot.shot_number || '?'}：当前文本模型单次输出不足以完成整镜翻译（输出被长度上限截断）。请在「AI 模型配置」更换输出能力更强的文本模型后重试`
      : `镜 ${shot.shot_number || '?'}：整镜翻译与分字段重试均失败（${shardReason}）。请检查文本模型服务状态后重新出片`
    console.warn(`[h3PromptTranslator] ${reason}`)
    recordAlert({
      episodeId: shot.episode_id ?? null, shotId: shot.id ?? null, shotNumber: shot.shot_number || '',
      source: 'translate', level: 'warn',
      message: reason,
    })
    const degraded = { ...empty, failed: true, reason }
    return degraded
  }
  // 降级结果一律不入 translationCache：入缓存会让用户重试时直接命中旧降级，
  // 不再让 LLM「请稍后重试」形同虚设（2026-10-01 整改）。成功结果仍正常缓存（上方 result/rescued）。
  const degraded = { ...empty, failed: true }
  return degraded
}

const parseDialogueLines = (raw) => {
  if (!raw) return []
  let o = raw
  if (typeof raw === 'string') {
    try { o = JSON.parse(raw) } catch { return [] }
  }
  if (!o) return []
  if (Array.isArray(o)) return o.filter((x) => x && typeof x === 'object')
  return typeof o === 'object' ? [o] : []
}

const cleanSpeakerName = (s) => String(s || '').replace(/@/g, '').replace(/\s+/g, ' ').trim()

export function buildGlobalSpeakerMap(shotsInOrder = []) {
  const map = new Map()
  for (const shot of Array.isArray(shotsInOrder) ? shotsInOrder : []) {
    for (const d of parseDialogueLines(shot?.dialogue)) {
      const who = cleanSpeakerName(d?.character || d?.speaker || d?.name)
      const text = cleanSpeakerName(d?.text || d?.line || d?.content)
      if (!who || !text) continue
      if (!map.has(who)) map.set(who, 'S' + (map.size + 1))
    }
  }
  return map
}
