// 资产图提示词组装（前端预览与提交用）。
// 画风维度过滤与要素/环境注记直接 import server 正本（单点事实源，勿在此重建副本）：
//   - server/ai/assetStyleFilter.js：画风文本维度过滤（场景图剔人物词、角色图剔环境/镜头词）
//   - server/ai/anchorTypes.js：【本场必须可见的要素】/【同空间共有环境】注记（TAG 文案是
//     跨端幂等去重协议的依据，generate-image.js 用 includes(TAG) 防重复追加）
import { buildElementNote, buildSharedEnvNote, buildRelationNote, buildSceneFramingNote } from '../../server/ai/anchorTypes.js'
import { CHARACTER_TERMS, extractAssetStyle, extractCharacterStyle } from '../../server/ai/assetStyleFilter.js'
import { parseStyleSections } from '../../server/ai/styleLexicon.js'

// W2：结构化预设（八段式）按资产类型选段的统一画风策略——与服务端 generate-image.js 的
// buildAssetStyleNote 完全同口径（单点事实源在 styleLexicon）。旧散文预设仍走原过滤器。
const ASSET_TYPE_SECTIONS = {
  // 与服务端 generate-image.js 同步：角色只取渲染技法段，材质质感/色彩基调不注入角色服装
  character: ['渲染方式', '线条', '上色', '光影', '禁项'],
  scene: ['渲染方式', '线条', '上色', '光影', '材质质感', '色彩基调', '氛围气质', '禁项'],
  scene_grid: ['渲染方式', '线条', '上色', '光影', '材质质感', '色彩基调', '氛围气质', '禁项'],
  prop: ['渲染方式', '线条', '上色', '材质质感', '禁项'],
}
function unifiedStyleText(stylePrompt, type) {
  const sections = parseStyleSections(stylePrompt)
  if (!sections) return null
  const want = ASSET_TYPE_SECTIONS[type] || Object.keys(sections)
  const joined = want.map((l) => (sections[l] ? `${l}：${sections[l]}` : '')).filter(Boolean).join('；')
  return joined || (type === 'character' ? extractCharacterStyle(stylePrompt) : stylePrompt)
}

const ASSET_NEGATIVE_PHRASE =
  'no people, no characters, no animals, no hands, no creatures, empty scene, 无人物, 无角色, 无动物'

function resolveAssetStyleText(stylePrompt, styleLabel) {
  const full = String(stylePrompt || '').trim()
  const label = String(styleLabel || '').trim()
  if (full && full !== label) return full
  return full || label
}

const LIGHT_COLD_ENV = /冰|雪|霜|寒|凛|冻|雾|frozen|ice|snow|cold|chill|mist|fog|frost|haze/i
const LIGHT_WARM_ENV = /黄昏|日落|夕阳|傍晚|暖光|温暖|暖|金黄|蜜色|金光|sunset|dusk|golden|warm|amber|honey/i
const LIGHT_COLD_TONE = /cold|cool|blue|icy|grey|gray|desaturat|wintry|polar|steel|frost|frozen|冷|蓝灰|青灰|冷冽|冷调/i
const LIGHT_WARM_TONE = /warm|golden|sunlit|amber|sunny|gilded|honey|温暖|暖|金黄|金/i

function lightingConflictsWithScene(summary, lightingEn) {
  const s = String(summary || '').trim()
  const l = String(lightingEn || '').trim()
  if (!s || !l) return false
  const coldEnv = LIGHT_COLD_ENV.test(s)
  const warmEnv = LIGHT_WARM_ENV.test(s)
  const coldTone = LIGHT_COLD_TONE.test(l)
  const warmTone = LIGHT_WARM_TONE.test(l)
  if (coldEnv && warmTone && !coldTone) return true
  if (warmEnv && coldTone && !warmTone) return true
  return false
}

// 场景光照注记（定场图与九宫格共用，单点事实源）：
// 组级光照常量（sharedEnv 中"光照｜"条目）在时，场级 lightingEn 不得再自称常量——
// 历史上两个"常量"并存导致同组场景光照各画各的（雪山窄道/崖边实证）。
function resolveSceneLightingNote(desc, lightingEn, sharedEnv) {
  const groupLighting = (Array.isArray(sharedEnv) ? sharedEnv : [])
    .map((x) => String(x || '').trim())
    .find((x) => x.startsWith('光照｜'))
  const effectiveLightingEn = lightingEn && !groupLighting && !lightingConflictsWithScene(desc, lightingEn) ? lightingEn : ''
  if (groupLighting) {
    return `（本场景光照服从组级光照常量）本画面的光源方向、色温、受光面与背光面关系一律以【同空间共有环境】中的组级光照常量为准；` +
      `常量中写明的受光对象必须真实受光、背光对象必须处于阴影，不得把整个空间均匀照亮；` +
      `场景描述仅在不与其冲突的范围内补充本场时段与大气细节；画风只统一笔触、上色与线条质感，不改变本场景既定光照。`
  }
  return effectiveLightingEn
    ? `（本场景光照常量：${effectiveLightingEn}）本画面的时间、光线方向与色调以该光照常量与场景描述为准，画风只统一笔触、上色与线条质感，不改变本场景既定光照。`
    : `本画面的时间、光线方向与色调以场景描述为准，画风只统一笔触、上色与线条质感，不改变本场景既定光照。`
}

// 必见要素优先于排除清单（定场图与九宫格共用）：同一物件同时在 elements 与 excludeProps
// 时以必见为准。单向包含判定：只认「要素短语包含道具名」（"矮床贴墙"⊃"床"），不认反向
// （"床头柜"⊃"床"会把该排除的道具错误留在场景里）。
function resolveEffectiveExcludeProps(elements, excludeProps) {
  const elementPhrases = (Array.isArray(elements) ? elements : [])
    .map((x) => String(x || '').trim()).filter(Boolean)
  return (excludeProps || []).filter((x) => {
    const s = String(x || '').trim()
    if (!s) return false
    return !elementPhrases.some((el) => el.includes(s))
  })
}

export function buildAssetImagePrompt(type, p = {}) {
    const {
    description = '', name = '', stylePrompt = '', styleLabel = '', excludeProps = [],
    lightingEn = '', spatialRole = '', elements = [], sharedEnv = [], relations = [],
  } = p
  const desc = String(description || '').trim()
  // 角色级画风覆盖（anti_drift/design_system）已于 2026-11-05 全链路下线：
  // 画风由项目画风统一，外观唯一事实源是 description。
  const guardLabel = (type === 'character' || !CHARACTER_TERMS.test(styleLabel)) ? styleLabel : ''
  const guard = guardLabel
    ? `。【画风统一约束】整幅画面风格统一为「${guardLabel}」画风，线条、上色、光影、质感与上述画面描述完全一致，禁止偏离画风。`
    : '。整幅画面风格、线条、上色、光影、质感与上述画面描述完全一致，禁止偏离。'

  if (type === 'character') {
    // W2：结构化预设走统一声明选段；旧散文预设走原过滤器+回退
    const styleText = unifiedStyleText(stylePrompt || '', 'character')
      || extractCharacterStyle(stylePrompt || '') || stylePrompt || ''
    const bodyStructureNote = '【身体结构】躯干形态、附肢数量与类型、自然站姿一律严格按上述角色描述执行；卡通/Q版只压缩比例，不改变描述中的身体结构。'
    // 版式对齐漫剧老李 sd-asset-engine §七 角色四格纯图板：
    //   ① 面部特写（全图唯一清晰脸）②③④ 无脸全身（正面/90°侧面/背面）
    //   头部完整入画保头身比、显式总数声明「全图共4格」、
    //   图上不渲染角色名/视角名/编号（§7.10 负向清单）。平台暂无 Voice 数据，图底音色条暂不注入。
    // 身体结构与角色外观共用 description 单一事实源，模板只要求严格执行，不另猜物种体态。
    // 版式词保持物种中立，不再使用人形立绘、肩线、鞋袜等人类导向措辞。
    return `(角色四格设定稿（character four-grid sheet）：1.2)，(${desc}:1.2)，纯白背景，${styleText}。` +
      `全图共 4 格，横向并排：①面部特写（全图唯一清晰可辨识的五官，头部近景）②正面全身 ③90°侧面全身 ④背面全身——仅此 4 格，不设独立大主图、不重复任何视角、不出现第 5 格；` +
      `四格为同一个角色，体型比例、五官、服装、配色、画风完全一致；${bodyStructureNote}四格均无动作、无夸张表情；` +
      `②③④三格均为无脸全身视图：头部完整入画（头型、颈部与躯干连接结构完整，不裁头、不砍头），但面部不刻画任何五官（featureless face, no facial features）；` +
      `三格全身均为完整全身：头顶至身体最低点全部入画（含四肢/附肢与尾端等身体末端），不裁切、不截断、不露白边，各格角色占该格高度 85%-95%；` +
      `画面只呈现角色本体与身上穿戴（如有），不手持任何道具、身前身侧地面不放置任何独立道具；` +
      `纯白背景，无场景、无道具、无文字、无水印、无logo、无其他人物，图上不标注角色名、不标注视角名、不标编号` +
      `（negative: a second recognizable face, sharp facial features on body views, headless figure, cropped head, ` +
      `extra fifth panel, duplicate front view, text, letters, caption, label, watermark, logo, chinese characters）${guard}`
  }

  const style = unifiedStyleText(resolveAssetStyleText(stylePrompt, styleLabel), 'scene')
    || extractAssetStyle(resolveAssetStyleText(stylePrompt, styleLabel))
  if (type === 'scene') {
    // 必见要素优先于排除清单（玄关「圆形挂钟」双重认领实证），判定规则见共用函数注释
    const effExcludeProps = resolveEffectiveExcludeProps(elements, excludeProps)
    const excludeNote = effExcludeProps.length
      ? `。画面中不出现${effExcludeProps.join('、')}等可移动道具，这些道具由独立设定图统一提供`
      : ''
    const lightingNote = resolveSceneLightingNote(desc, lightingEn, sharedEnv)
    const roleNote = String(spatialRole || '').trim()
      ? `【本场机位】${String(spatialRole).trim()}——画面必须体现这个视角与机位高度，` +
        `与同空间的其它视角区分开，不得照搬任何参考图或基准图的构图。`
      : ''
    const elementNote = buildElementNote(elements)
    const sharedEnvNote = buildSharedEnvNote(sharedEnv)
    const relationNote = buildRelationNote(relations)
    // 定场图视角句（与角色分支硬编码「三视图设定稿」对称）：
    // 场景 summary 只写空间本身（机位与光照由专门字段承载），
    // 观察方式由系统统一注入，不依赖描述里写不写站位句。
    // 机位事实源：role 明确高机位（俯瞰/俯拍等）时以 role 为准，15-25° 仅作默认兜底
    // （与空镜硬约束的机位句同源，见 anchorTypes.js，历史上三套机位指令互相矛盾）。
    const framingNote = buildSceneFramingNote(spatialRole)
    return `(空无一人的${name || '场景'}环境空镜头：1.3)，${framingNote}，${roleNote}(${desc}:1.2)，${name ? `【${name}】` : ''}，${style}。` +
      `${elementNote}${sharedEnvNote}${relationNote}` +
      `画面只呈现场景环境与陈设，无角色、无人物、无动物${excludeNote}。` +
      `${lightingNote}` +
      `${ASSET_NEGATIVE_PHRASE}${guard}`
  }

  // 道具四格板（对齐漫剧老李 sd-asset-engine prop-template.md §二）：
  //   全图共4格（①正面 ②45°侧视 ③顶部俯视 ④关键细节特写），四格等大、同一道具；
  //   左上角标注道具名为全图唯一允许文字；保留平台既有硬要求（边缘完整无裁切、
  //   扁平件俯视图格按平铺呈现、禁包装底座展示架）。
  return `(道具四格设定图（prop four-panel sheet）：1.2)，(${desc}:1.2)，纯白背景，${name ? `【${name}】` : ''}，${style}。` +
    `全图共 4 格（2×2 四宫格或四栏横排，四格等大）：①正面视图（完整展示整体形态与轮廓）②45°侧视图（侧向体量与结构层级）③顶部俯视图（顶部结构、开口与纹样分布；扁平状道具此格按正俯视平铺呈现）④关键细节特写（纹样/结构部件/磨损痕迹/特殊工艺）——仅此 4 格，不设独立大主图、同一视角不得重复出现、不出现第 5 格；` +
    `四格为同一个道具，造型比例、结构、材质、色彩、尺寸完全一致，比例准确、边缘完整无裁切、任何部分不得出画；` +
    `图中只呈现道具本身，禁止出现任何人物、人手、肢体、人物剪影或倒影中的手，禁止手持展示；无包装、无底座、无展示架、无环境反光、无叙事背景；` +
    `左上角标注道具名「${name || '道具'}」（全图唯一允许出现的文字），除此之外无文字、无水印、无logo。` +
    `${ASSET_NEGATIVE_PHRASE}` +
    `（negative: duplicate view angle panel, extra fifth panel, five-panel layout, standalone oversized prop render beside the four-panel sheet, repeated front view, human hand, person, silhouette）${guard}`
}

// ── 场景九宫格（对齐漫剧老李 sd-asset-engine scene-grid-template.md §二）──────────
// 定位：母版（定场图，buildAssetImagePrompt 'scene' 分支）之外的**第二张产物**——
// 母版管长相与空间锚点，九宫格管机位与子区域；1 张图 = 9 个视角 = 只占 1 个 H3 素材槽。
// 平台每个场景是单一空间 → 恒用 Skill「模式A 单场景多机位」档（仅允许摄影机移动）。
// 机位矩阵按 space_type 选表：S*（室内封闭/中型/大型）→ 表②室内；O*（室外）→ 表③自然场地街巷；
// 缺类型默认表②（短剧场景以室内为主）。表①室外独立建筑平台暂无对应分类，不硬凑。

// 摄影机矩阵唯一事实源 = server/ai/sceneCameraMatrix.js（与 Skill scene-grid-template 逐字对齐）；
// 此前此处本地另存 2 表副本，措辞已与 server 漂移——按单一事实源纪律合并（2026-10-30）
import { SCENE_CAMERA_MATRICES } from '../../server/ai/sceneCameraMatrix.js'
const CIRCLED_DIGITS = '①②③④⑤⑥⑦⑧⑨'
function gridCameraSlots(spaceType) {
  const key = /^O/i.test(String(spaceType || '').trim()) ? '自然场地' : '室内'
  const table = SCENE_CAMERA_MATRICES.find((m) => m.spaceType.startsWith(key))
  return table ? table.slots.map((s, i) => [`${CIRCLED_DIGITS[i] || ''}${s.name}`, s.note]) : []
}

export function buildSceneGridPrompt(p = {}) {
  const {
    description = '', name = '', stylePrompt = '', styleLabel = '',
    excludeProps = [], lightingEn = '', elements = [], sharedEnv = [], relations = [], spaceType = '',
  } = p
  const desc = String(description || '').trim()
  const sceneName = String(name || '场景').trim()
  const style = unifiedStyleText(resolveAssetStyleText(stylePrompt, styleLabel), 'scene_grid')
    || extractAssetStyle(resolveAssetStyleText(stylePrompt, styleLabel))
  const guardLabel = !CHARACTER_TERMS.test(styleLabel) ? styleLabel : ''
  const guard = guardLabel
    ? `。【画风统一约束】整幅画面风格统一为「${guardLabel}」画风，9 格之间线条、上色、光影、质感完全一致，禁止偏离画风。`
    : '。9 格之间风格、线条、上色、光影、质感完全一致，禁止偏离。'
  const matrix = gridCameraSlots(spaceType)
  const matrixNote = matrix.map(([cam, note]) => `${cam}（${note}）→ 格内标注「${sceneName}·${cam.slice(1)}」`).join('；')
  // 模式B（多子区域分配）：subAreas 有多个子区域时走模式B，否则走模式A（单场景9机位）
  const subAreas = Array.isArray(p.subAreas) ? p.subAreas.map(x => String(x).trim()).filter(Boolean) : []
  const isModeB = subAreas.length > 1
  const gridAssign = isModeB ? Array.from({ length: 9 }, (_, i) => subAreas[i % subAreas.length]) : []
  const matrixNoteB = isModeB ? gridAssign.map((a, i) => `格${i + 1}（${a}）→ 格内标注「${sceneName}·${a}」`).join('；') : ''
  const contentAlloc = isModeB
    ? `9 格为多子区域分配：${subAreas.join('、')}分配到 9 格（${gridAssign.map((a, i) => `格${i + 1}=${a}`).join('；')}），各子区域建筑/陈设必须与自身一致，禁止把 A 子区域搬到 B 子区域。`
    : `9 格为同一场景「${sceneName}」的 9 个不同机位，同一空间连续摄影。`
  const lockMode = isModeB
    ? `【参考场景锁定】9 格共享完全相同的建筑设计与结构、材质表现、色彩体系、光照方向、阴影方向与时间段；禁止新增删除移动任何建筑/景观/背景元素。允许按子区域切换机位与视角（同一子区域内部仍只允许摄影机移动）。`
    : `【参考场景锁定】9 格共享完全相同的建筑结构、空间布局、陈设位置、材质表现、色彩体系、光照方向、阴影方向与时间段；禁止重新设计、禁止增删移动任何场景元素，仅允许摄影机移动。`
  const matrixLine = isModeB
    ? `【九宫格摄影机矩阵】${matrixNoteB}。各子区域按自身空间类型选机位，逐格标注子区域名。`
    : `【九宫格摄影机矩阵】第一行：${matrixNote.split('；').slice(0, 3).join('；')}；第二行：${matrixNote.split('；').slice(3, 6).join('；')}；第三行：${matrixNote.split('；').slice(6).join('；')}。`
  const effExcludeProps = resolveEffectiveExcludeProps(elements, excludeProps)
  const excludeNote = effExcludeProps.length
    ? `各格画面中不出现${effExcludeProps.join('、')}等可移动道具，这些道具由独立设定图统一提供。`
    : ''
  const lightingNote = resolveSceneLightingNote(desc, lightingEn, sharedEnv)
  const elementNote = buildElementNote(elements)
  const elementGridNote = elementNote
    ? `${elementNote}（九宫格口径：上述要素不要求每格都出现，但在与其相关的格子中必须明确可见，整图合起来不得遗漏任何一项。）`
    : ''
  const sharedEnvNote = buildSharedEnvNote(sharedEnv)
  // 空间关系硬事实与单场出图同源（anchorTypes.buildRelationNote）：
  // 九宫格 9 机位共用一个空间，物体间关系在每一格都必须成立（ep41 围栏消失实证的姊妹缺口）
  const relationRaw = buildRelationNote(relations)
  const relationGridNote = relationRaw
    ? `${relationRaw}（九宫格口径：上述关系在每一格中都必须成立，不随机位取舍。）`
    : ''
  return `(场景九宫格设定图（scene nine-grid sheet）：1.3)，只生成一张图，画面为 3×3 九宫格——全图共 9 格，不多不少，不得出现第 10 格、不得拆成多张散图；` +
    `${contentAlloc}(${desc}:1.2)，【${sceneName}】，${style}。` +
    `${lockMode}` +
    `${matrixLine}` +
    `【摄影机参数】统一 50mm 镜头，统一曝光（曝光充足明亮、高调曝光、不欠曝），统一白平衡，统一景深，统一色彩风格与构图逻辑。` +
    `【光照与曝光】整体曝光充足明亮、画面通透清晰，阴影为柔和投影、明暗过渡自然；禁止暗调、禁止大面积死黑死白（场景描述明确暗调时除外）。${lightingNote}` +
    `${elementGridNote}${sharedEnvNote}${relationGridNote} ` +
    `【画面标注】每格内标注对应机位名（文字清晰醒目）；若中文标注渲染失败（乱码/缺字/截断），降级为格内只标阿拉伯数字编号 1~9，但仍须保留 9 格结构，禁止无标注裸格。` +
    `【画面纯净】本图是纯场景资产图：9 格中禁止出现任何人物、人影、肢体或动物，保持无人空镜。${excludeNote}` +
    `${ASSET_NEGATIVE_PHRASE}` +
    `（negative: tenth panel, extra panels, scattered separate images, people, person, human silhouette, animal, inconsistent layout between panels, inconsistent lighting between panels）${guard}`
}
