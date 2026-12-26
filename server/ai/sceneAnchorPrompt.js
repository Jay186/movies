
import { LAYOUT_IMAGE_SUBJECT, LAYOUT_IMAGE_NEGATIVE, sliceSentence, sceneFramingClause } from './anchorTypes.js'
import { CAMERA_SLOT_NAMES, cameraNote } from './sceneCameraMatrix.js'

const PLAIN = '本画面的时间、光线方向与色调以场景描述为准，画风只统一笔触、上色与线条质感，不改变本场景既定光照。'
const LC_RE = /（本场景光照常量：([^）]*)）本画面的时间、光线方向与色调以该光照常量与场景描述为准，画风只统一笔触、上色与线条质感，不改变本场景既定光照。/
// 锚图锁定范围只说"物体身份/形态/朝向/相对位置"这类内容特征；
// 透视、前后景、画面占比、机位高度显式排除——历史上"空间结构连续"被模型
// 误读成构图基准，组内场景全被画成基准图的航拍俯瞰（同组构图拖拽实证）。
// 光照一致性不走措辞仲裁：由 sceneAnchors 归并的组级光照常量（shared_env 固定条目）
// 同一字符串注入同组所有场，从数据层保证（教训：靠措辞仲裁光照一致性仍是补丁）。
const PLAIN_ANCHORED = '本画面的时段、天气与色温以场景描述为准，画风只统一笔触、上色与线条质感；' +
  '各物体的形态、朝向与彼此的相对位置关系以参考锚图为准、与其保持连续；' +
  '但透视关系、前后景层次、画面占比、取景范围、视角、机位高度、景别与画面主体占比不受锚图约束，一律以本场景文字描述为准。'
const lcAnchored = (lc) =>
  `（本场景光照常量：${lc}）本画面的时段、天气与色温以场景描述为准，画风只统一笔触、上色与线条质感；` +
  '各物体的形态、朝向与彼此的相对位置关系以参考锚图为准、与其保持连续；' +
  '但透视关系、前后景层次、画面占比、取景范围、视角、机位高度、景别与画面主体占比不受锚图约束，一律以本场景文字描述为准。'

export const ANCHOR_PRIORITY_NOTE =
  '【锚图优先级】本句中「锚图」专指用于锁定物体形态、朝向与相对位置关系的那几张参考图；' +
  '仅作画法示意（如俯视/轴测的布局图）或仅作画风参考的图不算锚图，' +
  '不得把它们的视角、构图、光影、色温或示意画法带入本画面。' +
  '当本句与画面描述中关于物体形态、朝向与相对位置关系的表述冲突时，以参考图（锚图）为准；' +
  '锚图只锁三维空间里"哪个物体在哪一侧、什么形态"，绝不锁二维画面上的透视、前后景、占比与取景，也不承担光照一致性——光照以随本图注入的组级光照常量为准；' +
  '视角、机位高度、景别与画面主体占比一律以本场景文字描述为准，不受锚图约束；' +
  '光源方向、色温与受光关系以随本图注入的组级光照常量为准；' +
  '时段与天气细节仅在不与组级光照常量冲突的范围内以本场景文字描述为准。'

export function swapSceneLightingNote(prompt) {
  let s = String(prompt || '')
  s = s.split(PLAIN).join(PLAIN_ANCHORED) 
  s = s.replace(LC_RE, (_, lc) => lcAnchored(lc)) 
  return s
}

// ───────────────── 组级多机位合集图（同源出图，2026-10-30） ─────────────────
// 病根：同组场景逐张独立文生图 = 每次生成各做一次「空间幻觉」，植被分布/小径/天空云量
// 等跨图漂移（ep41 狮区 场1/场2 过渡带跳变实证）。解法：N 个视点合在一张图里一次生成，
// 格间一致性由同源构造保证，不靠事后质检。

// 栅格布局按成员数选：单列保证每格横版（合集画布 1:1）。v1 支持 2~4 个视点。
export function groupGridLayout(n) {
  if (n === 2) return { rows: 2, cols: 1 }
  if (n === 3) return { rows: 3, cols: 1 }
  if (n === 4) return { rows: 2, cols: 2 }
  return null
}

export function buildGroupGridPrompt(p = {}) {
  const group = String(p.group || '').trim()
  const members = Array.isArray(p.members) ? p.members : []
  const layout = p.layout || groupGridLayout(members.length)
  const sharedEnv = (Array.isArray(p.sharedEnv) ? p.sharedEnv : []).map((s) => String(s || '').trim()).filter(Boolean)
  const relations = (Array.isArray(p.relations) ? p.relations : []).map((s) => String(s || '').trim()).filter(Boolean)

  const cells = members.map((m, i) => {
    const row = Math.floor(i / layout.cols) + 1
    const col = (i % layout.cols) + 1
    // 逐格摘要走句末截断：90 字硬截断曾把远端/纵深描述拦腰砍断（ep41 实证）
    const summary = sliceSentence(String(m.summary || ''), 200)
    const role = String(m.spatialRole || '').trim()
    // 构图硬条款与单场出图路径（sceneNoPersonNote）同源：治「站在门内朝里看」被画成
    // 贴脸门前景——组图路径此前漏接，场2 的门被画成前景大件（2026-10-30 实证）
    const framing = sceneFramingClause(summary)
    const tail = framing ? `${summary.endsWith('。') ? '' : '。'}${framing}` : ''
    // 标准机位锚（camera_slot，scene-grid-template 摄影机矩阵选型）：有机位时置顶渲染，
    // 说明文字随行注入——格子拿标准机位语言锚定取景跨度；旧数据无机位或表外名按原样兜底
    const cameraRaw = String(m.cameraSlot || '').trim()
    const camera = CAMERA_SLOT_NAMES.has(cameraRaw) ? cameraRaw : ''
    const cameraNoteText = camera ? `机位「${camera}」${cameraNote(camera) ? `（${cameraNote(camera)}）` : ''}。` : ''
    // 逐格固定物在场注记（对齐单场路径的【本场必须可见的要素】）：
    // 换机位时围栏/边界等固定物曾被整段丢画（ep41 场2 围栏消失实证）——
    // 固定物属空间本身，不随机位取舍；只有整体位于机位正后方才允许不入画
    const landmarks = (Array.isArray(m.landmarks) ? m.landmarks : [])
      .map((s) => String(s || '').trim()).filter(Boolean)
    const landmarkNote = landmarks.length
      ? `【本格固定物在场】${landmarks.join('、')}是本空间的固定物，凡处于本格机位视野方向上必须明确入画，不得省略或替换；` +
        `围栏、墙体等边界物只有整体位于机位正后方时才允许不在画面中，严禁因换机位而消失。`
      : ''
    const landmarkTail = landmarkNote ? `${summary.endsWith('。') || tail.endsWith('。') ? '' : '。'}${landmarkNote}` : ''
    return `格${i + 1}（第${row}行第${col}列）《${String(m.title || '').trim()}》：${cameraNoteText}${role || '本场视角'}。${summary}${tail}${landmarkTail}`
  }).join('\n')

  const envNote = sharedEnv.length
    ? `【组级共享环境（全格统一执行）】${sharedEnv.join('；')}。`
    : ''
  const relNote = relations.length
    ? `【组级空间关系硬事实（全格统一执行）】${relations.join('；')}。`
    : ''

  return (
    `这是一张同一物理空间（${group || '该空间'}）的多机位场景合集图：共 ${members.length} 格，按 ${layout.rows} 行 ${layout.cols} 列排布，格间用细白线分隔。\n` +
    `【一致性铁律】全部格子画的是同一地点、同一时刻：空间结构、固定物（门/围栏/地标）的形态与材质、` +
    `植被的分布与密度、地面的形态、光照方向与色温，在所有格中必须完全一致，` +
    `格与格之间严禁出现互相矛盾的地理、陈设或光照；只允许机位、视角与取景范围不同。\n` +
    `【逐格机位】（阅读顺序：从上到下、从左到右）\n${cells}\n` +
    `${envNote}${relNote}` +
    // 以下两段为 scene-grid-template.md（九宫格模板）标准段落的原文落地：
    // 统一摄影参数 + 模式A 参考场景锁定档——组图此前只有简化版铁律，缺标准机位语言与锁定段
    `【摄影机参数】统一焦段，50mm镜头；统一曝光参数（曝光充足明亮、高调曝光、不欠曝）；统一白平衡；` +
    `统一动态范围（保留高光与阴影细节）；统一景深；统一色彩风格；统一构图逻辑；统一视觉语言。\n` +
    `【参考场景锁定 · 仅允许摄影机移动】完全相同的建筑设计，完全相同的建筑结构，完全相同的建筑比例，` +
    `完全相同的场地规划，完全相同的空间布局，完全相同的景观系统，完全相同的道路系统，完全相同的背景环境，` +
    `完全相同的山体结构，完全相同的天空结构，完全相同的云层结构，完全相同的装饰细节，完全相同的材质表现，` +
    `完全相同的色彩体系，完全相同的光照方向，完全相同的阴影方向，完全相同的体积光效果，完全相同的天气状态，` +
    `完全相同的时间段，完全相同的光线亮度与曝光水平。` +
    `建筑锁定，环境锁定，材质锁定，灯光锁定，场景锁定。` +
    `禁止重新设计建筑，禁止改变建筑结构，禁止改变建筑比例，禁止增加建筑，禁止删除建筑，` +
    `禁止改变环境布局，禁止改变背景元素，禁止改变景观系统。仅允许摄影机移动。\n` +
    `画面为无人空镜：所有格禁止出现任何人物、人影、剪影或人物局部。`
  )
}


export function buildLayoutImagePrompt(p = {}) {
  const group = String(p.group || '').trim()
  const roles = (Array.isArray(p.roles) ? p.roles : []).map((s) => String(s || '').trim()).filter(Boolean)
  const landmarks = (Array.isArray(p.landmarks) ? p.landmarks : []).map((s) => String(s || '').trim()).filter(Boolean)
  const env = (Array.isArray(p.env) ? p.env : []).map((s) => String(s || '').trim()).filter(Boolean)
  const relations = (Array.isArray(p.relations) ? p.relations : []).map((s) => String(s || '').trim()).filter(Boolean)
  const styleText = String(p.styleText || '').trim()
  const retryNote = String(p.retryNote || '')
  const summaries = (Array.isArray(p.summaries) ? p.summaries : []).map((s) => String(s || '').trim()).filter(Boolean)


  const landmarksNote = landmarks.length
    ? `空间里要摆出的东西：${landmarks.join('、')}。` +
      `把其中属于地形、水体、植被、建筑、道具的，用形状与色块**直接画出来**，画出它们各自的形态、位置与朝向。` +
      `雾、云、雨、雪、水汽、天光、色调属于大气与光照，不在本图表达范围内。`
    : ''
  const rolesNote = roles.length
    ? `本空间有这几个观察位置：${roles.join('；')}。` +
      `它们的作用只是帮你确认物体之间的方位关系（谁在谁对面、谁在谁上方），` +
      `用来安排物体的相互位置即可，它们本身不出现在画面上。`
    : ''
  const envNote = env.length
    ? `这个地点的背景交代：${env.join('、')}。` +
      `它们只是地点层面的背景，不保证每个观察位置都看得见，` +
      `画成远处背景的一层色带示意就够，具体形态留到各个场景里去表现。`
    : ''
  // 空间关系硬事实：布局图历史上把「只剩半截连在对岸的断桥」画到窄道同侧，
  // 原因就是提示词只给了地标名词、没给物体间关系——有关系句时必须逐条落实。
  const relationsNote = relations.length
    ? `这些物体之间的位置与朝向关系是必须逐条落实的硬事实：${relations.join('；')}。` +
      `先按这些关系确定每个物体摆在哪一侧、朝向哪边、与谁相连，再安排其余物体的位置；不得画反、不得遗漏。`
    : ''
  // 实景摘录注记（ep41 实证：布局把「树干」画成无冠枯干、「围栏石墙」放大成高墙、
  // 凭动物园先验造出水沟与台地）——形态与地形以摘录为准，无中生有的地理不得出现。
  const summariesNote = summaries.length
    ? `各观察位置的实景摘录：${summaries.join('；')}。` +
      `物体的形态、高矮与地形以本摘录为准，与前面元素短语冲突时以摘录为准；` +
      `摘录里没有的水体、台阶、台地、高差一律不画。`
    : ''
  // 入口唯一 + 边界闭合（ep41 二次实证：布局把一扇门画成前缘两处门状结构，
  // 与场景图单门不符——双门会作为参考条件把「第二个入口」带进后续组内出图）。
  // 通用规则：门/入口的数量以材料为准（材料未声明多入口即只画一处），
  // 围栏/墙体等边界除声明的入口外必须连续闭合。
  const boundaryNote =
    `【入口与边界纪律】门/入口在整张图中只出现一处，位置以材料与空间关系为准；` +
    `围栏、墙体等边界必须连续闭合，除声明的入口外不得出现缺口、断开或第二处门。`

  const styleNote = styleText ? `绘制风格：${styleText}，但仅为示意，不追求写实渲染。` : ''

  return (
    `${LAYOUT_IMAGE_SUBJECT}（${group || '该空间'}）。` +
    `画法：斜俯视的等轴测，像一块可以拿在手里的**分层积木**，层与层之间的高低落差一眼就读得出来。` +
    `分层纪律：只有下面材料里明确写了的水面、台阶、台地、坡地才画成对应的水层或高低层；` +
    `材料没提到的水体与高差一律不出现，没有明确高差时整块地面按单一平地处理。` +
    `${landmarksNote}${rolesNote}${envNote}${relationsNote}${summariesNote}${boundaryNote}` +
    `物体之间的相对位置、朝向与距离比例要清楚可读，不同物体靠**形状、色块和线条**区分开。` +
    `${styleNote}` +
    `${LAYOUT_IMAGE_NEGATIVE}` +
    `${retryNote}`
  )
}

