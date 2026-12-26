

export const SPATIAL_ANCHOR_TYPE = 'spatial'

export const SCENE_ANCHOR_TYPE = 'scene'

export const PROP_ANCHOR_TYPE = 'prop'

export const LAYOUT_ANCHOR_TYPE = 'layout'

const SPATIAL_SERIES_ANCHOR_TYPES = ['scene', SPATIAL_ANCHOR_TYPE, LAYOUT_ANCHOR_TYPE]

export function isSpatialSeriesAnchor(anchor) {
  return SPATIAL_SERIES_ANCHOR_TYPES.includes(String(anchor?.type || ''))
}

export const REVIEW_STATUS = {
  PENDING: 'pending',
  CONFIRMED: 'confirmed',
  SKIPPED: 'skipped',
}


export const REVIEW_ACTION = {
  CONFIRM: 'confirm',
  SKIP: 'skip',
  CLEAR: 'clear',
}


function normalizeElementPhrase(x, maxLen = 24) {
  return String(x ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[。．.；;，,、;:！!？?~～\-—－]+$/, '')
    .trim()
    .slice(0, maxLen)
}

export function parseElementList(raw, maxLen = 24) {
  let arr = []
  try {
    const v = JSON.parse(raw || '[]')
    arr = Array.isArray(v) ? v : []
  } catch {
    return []
  }
  const seen = new Set()
  const out = []
  for (const item of arr) {
    const s = normalizeElementPhrase(item, maxLen)
    if (!s || seen.has(s)) continue
    seen.add(s)
    out.push(s)
  }
  return out
}

// 句末截断：超长时回退到窗口内最后一个句末标点，避免把
// 「…更深处为整片高草丛与围栏」这类纵深事实拦腰砍成「更深处为」残句
// （组图同源出图 ep41 实证：90 字硬截断把两场描述的远端/纵深句全部切掉）。
export function sliceSentence(text, maxLen = 200) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (s.length <= maxLen) return s
  const window = s.slice(0, maxLen)
  const complete = window.match(/^(?:[^。！？；…]*[。！？；…])+/)
  if (complete) return complete[0].trim()
  const softCut = Math.max(window.lastIndexOf('，'), window.lastIndexOf('、'))
  if (softCut >= Math.floor(maxLen * 0.6)) return window.slice(0, softCut + 1).trim()
  return window
}

// 前端（src/services/promptBuilder.js）直接 import 本文件的这些导出，无第二份副本；
// TAG 文案是跨端幂等去重协议的依据（generate-image.js 用 includes(TAG) 防重复追加）。
export const ELEMENT_WEIGHT = 1.35

export const ELEMENT_NOTE_TAG = '【本场必须可见的要素】'
export const SHARED_ENV_NOTE_TAG = '【同空间共有环境】'

export function buildElementNote(elements) {
  const list = Array.isArray(elements) ? elements.filter(Boolean) : []
  if (!list.length) return ''
  return `${ELEMENT_NOTE_TAG}(以下每一项都必须在画面中明确可见，不得省略或替换：${list.join('、')}：${ELEMENT_WEIGHT})。`
}

export function buildSharedEnvNote(sharedEnv) {
  const list = Array.isArray(sharedEnv) ? sharedEnv.filter(Boolean) : []
  if (!list.length) return ''
  return `${SHARED_ENV_NOTE_TAG}(本场景与同空间的其它场景共享以下环境特征，必须一致：${list.join('、')}：${ELEMENT_WEIGHT})。`
}



// —— 机位事实源（单点）——
// 历史坑：定场默认句「固定正面全景微俯视15-25°」、空镜硬约束「严禁俯瞰」与本场机位（spatial_role）
// 三套指令并存且互相矛盾（崖边俯瞰类场景实证），模型折中产出平庸构图。
// 规则：role 明确要求高机位时以 role 为准，15-25° 只是默认兜底。
const HIGH_CAMERA_RE = /俯瞰|俯拍|鸟瞰|高空|俯望|顶视/

export function sceneRoleNeedsHighCamera(spatialRole) {
  return HIGH_CAMERA_RE.test(String(spatialRole || ''))
}

export function buildSceneFramingNote(spatialRole) {
  return sceneRoleNeedsHighCamera(spatialRole)
    ? '场景定场空镜采用【本场机位】指定的高机位俯瞰视角（从高处向下观察，整个空间布局一次看全）'
    : '场景定场空镜固定采用正面全景微俯视视角（观察者位于场景正前方，视角微俯约15-25度，整个空间一次看全）'
}

// 空镜硬约束中的机位句（默认低机位 / 高机位让位两个版本），generate-image.js 按 role 选用
export const SCENE_CAMERA_LOW_CLAUSE =
  '机位高度一律取观察者站立高度（约1.5至2米）的低机位，微俯视的俯角不得超过30度，' +
  '严禁拔高为航拍、俯瞰或高空全景视角；'
export const SCENE_CAMERA_HIGH_CLAUSE =
  '本场机位明确要求高机位俯瞰，机位高度与俯角以【本场机位】描述为准，允许从高处向下取景；'

// 取景构图硬条款（2026-10-29）：把描述里的站位句式翻译成构图约束。
// 历史坑（ep41 实证）：描述写「站在铁门内往里看」，模型把身后的门画进前景两侧；
// 「草地中段立着一道半开的铁门」被画成贴脸近景。这里只做正向构图指令——
// 负向列举可视特征会被模型直接画出来（提取契约 antiDrift 同款教训），不用「禁止出现」句式。
export function sceneFramingClause(summary = '') {
  const s = String(summary || '')
  if (!s) return ''
  if (/站在[^，。；]*?(门内|门后|窗内|墙内|院内|殿内|屋内)[^，。；]*?(往|向|朝)[^，。；]*?看/.test(s)) {
    return '构图：观察者已站在入口内侧，入口的门体与门框位于观察者身后，画面主体是门内的空间纵深，入口结构至多在画面最边缘露出一线。'
  }
  if (/(门|入口|大门)[^。；]{0,12}(中景|中段)|(中景|中段)[^。；]{0,12}(立|设|是)[^。；]{0,8}(门|入口)/.test(s)) {
    return '构图：入口的门位于画面中景距离，近景保留完整的地面与植被细节，门不放大为前景主体。'
  }
  return ''
}

// —— 空间关系硬事实注记 ——
// 地标清单只有名词没有物体间关系（断桥挂错侧实证）：关系由场景分析产出为短句，
// 经本注记注入布局图与场景图提示词。TAG 同样是跨端幂等去重协议的依据。
export const RELATION_NOTE_TAG = '【空间关系硬事实】'

export function buildRelationNote(relations) {
  const list = (Array.isArray(relations) ? relations : []).map((x) => String(x || '').trim()).filter(Boolean)
  if (!list.length) return ''
  return `${RELATION_NOTE_TAG}(以下物体间的位置与朝向关系必须在画面中成立，不得画反、不得遗漏：${list.join('；')}：${ELEMENT_WEIGHT})。`
}


export const LAYOUT_ANCHOR_HINT =
  '本空间的「布局示意图」已作为参考图提供（该图是俯视/轴测的示意画法，只表达位置关系，不是画面效果图）：' +
  '本场景中各物体的**相对位置、朝向、彼此距离比例**必须与布局图一致；' +
  '但该图**不约束**本画面的视角、机位高度、景别、光影、时段、天气、色温、画风、材质与画面主体占比——' +
  '这些一律以本场景文字描述为准。' +
  '严禁把布局图的俯视/轴测画法当作本画面的视角，也严禁照搬它的示意画风。'

export const LAYOUT_IMAGE_SUBJECT = '空间布局示意图'

export const LAYOUT_IMAGE_NEGATIVE =
  '画面为纯图形化的等轴测或斜俯视空间关系示意图，是美术设计用的平面示意，不是摄影作品、不是场景效果图。' +
  '⚠️ 画面中**绝对不要出现任何文字、汉字、字母、数字、标签、注记、标题、题注**——' +
  '常见的"示意图带名称标注"范式在这里是错的，被标注的物体用图形本身表达即可，不要用文字指认。' +
  '不要出现图例框、比例尺、指北针、箭头、指引线、坐标格、边框、眼睛/机位图标或任何符号标记。' +
  '不要出现任何角色、人物、动物（包括本片主角），也不要画脚印、足迹或任何暗示角色在场的痕迹。' +
  '不要新增未被列出的物体（不要自行添加树木、花草动物、建筑、器物）。' +
  '不要画天空、不要画地平线、不要画光照氛围与光线方向、不要表现色温或色调氛围。' +
  '不要画雾、云、水汽、雨、雪等任何大气现象，也不要画湿地反光、水面高光或云絮质感——本图只表达地形与物体的平面位置和朝向。'
