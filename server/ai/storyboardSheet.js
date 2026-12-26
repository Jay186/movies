// 故事板图（面板链）· Skill sd-storyboard-engine/references/storyboard-sheet-template.md 的平台移植
//
// 与既有产物的分工（Skill §〇 明确划清，不要混）：
//   · 场景九宫格（scenes.grid_image_url）= 纯场景 9 机位，画面禁人物，管「场景长相」
//   · 场景四宫格（storyboard_scenes.grid_image_url）= 场次的 4 镜拼图
//   · 本模块 = **一段**的 N 格面板链，有人物、有动作相位，管「这场戏怎么演」
//
// 三条硬纪律（照 Skill）：
//   1. 格数由动作复杂度决定，**不机械凑 9 格**；不足下限时如实标注，不造格。
//   2. CLEAN_GRID：画面禁止任何文字（序号/标签/对白框/水印），文字必然糊成伪文字并污染参考图。
//   3. 每格只搬运文字分镜已有的信息（景别/机位/站位/动作），故事板不自行新造镜头。
//
// 纯函数、零依赖（不读库、不调模型），便于单测与 dry-run。

import { createHash } from 'node:crypto'

// 故事板内容指纹：只覆盖**面板图真正依赖**的字段（景别/机位/运镜/画面/动作/出场人物）。
// 刻意不含声景与配乐——改音乐不需要重画面板图；也不复用 computeSegmentContentFp
// （那个含 soundscape/music/blocking，会让"改了声景"误标故事板过时）。
export function storyboardSheetFp(shots = []) {
  const norm = [...shots]
    .map((s) => ({
      t: Number(s.start_time ?? s.startTime) || 0,
      st: String(s.shot_type ?? s.shotType ?? ''),
      ca: String(s.camera_angle ?? s.cameraAngle ?? ''),
      ce: String(s.camera_elevation ?? s.cameraElevation ?? ''),
      cm: String(s.camera_movement ?? s.cameraMovement ?? ''),
      d: String(s.description ?? ''),
      a: String(s.action_note ?? s.actionNote ?? ''),
      c: castOf(s).join('|'),
    }))
    .sort((x, y) => x.t - y.t)
  return createHash('sha256').update(JSON.stringify(norm)).digest('hex').slice(0, 16)
}

// 动作相位（Skill action_phase 七态）。顺序即叙事顺序，用于排序与缺口判断。
export const ACTION_PHASES = Object.freeze([
  { key: 'START', zh: '起始', note: '动作开始前的稳定状态（入口帧）' },
  { key: 'PROCESS', zh: '过程', note: '动作进行中的可见过程' },
  { key: 'CONTACT', zh: '接触', note: '动作落到对象/物上' },
  { key: 'APEX', zh: '顶点', note: '最大幅度/最强张力的一瞬' },
  { key: 'RESULT', zh: '结果', note: '受力或位移后的状态' },
  { key: 'REACTION', zh: '反应', note: '受影响对象的可见反应' },
  { key: 'EXIT', zh: '出口', note: '段末稳定状态（出口帧，下段入口）' },
])

// 拍点标记：与 h3PromptTranslator / actionNote 契约同源的几种写法。
// 只用来**拆格**，不改写原文——拆出来的每格仍逐字引用该拍原文。
const BEAT_RE = /(?:\d+(?:\.\d+)?\s*[-–—]\s*\d+(?:\.\d+)?\s*s|At\s*\d+(?:\.\d+)?\s*s|(?:末|最后)\s*\d+(?:\.\d+)?\s*s|0s)/gi

function splitBeats(actionNote) {
  const text = String(actionNote || '').trim()
  if (!text) return []
  const matches = [...text.matchAll(BEAT_RE)]
  if (matches.length <= 1) return [text]
  const out = []
  for (let i = 0; i < matches.length; i++) {
    const start = matches[i].index
    const end = i + 1 < matches.length ? matches[i + 1].index : text.length
    const seg = text.slice(start, end).trim()
    if (seg) out.push(seg)
  }
  return out
}

// 接触/顶点/结果 的判定词（只用于给打戏镜赋相位，不参与内容改写）。
const CONTACT_RE = /撞|击|接触|砍中|刺中|抓住|抱住|推开|踢中|打中|刀锋入|拳到肉|相交/
const APEX_RE = /顶点|极|最大|爆发|高潮|顶点帧|极限/
const RESULT_RE = /摔|倒|碎|裂|飞出|滑退|跪|塌|散|残留|落地/
const REACTION_RE = /反应|瞳孔|倒吸|惊|颤|后退半步|僵住/

function cameraLine(shot) {
  const parts = [
    shot.shot_type || shot.shotType,
    shot.camera_angle || shot.cameraAngle,
    shot.camera_elevation || shot.cameraElevation,
    shot.camera_movement || shot.cameraMovement,
  ].map((s) => String(s || '').trim()).filter(Boolean)
  return parts.join(' · ')
}

function castOf(shot) {
  try {
    const arr = typeof shot.characters === 'string' ? JSON.parse(shot.characters || '[]') : shot.characters
    return Array.isArray(arr) ? arr.map((s) => String(s).trim()).filter(Boolean) : []
  } catch { return [] }
}

// 规划面板：每镜按 action_note 的拍点拆格（每镜至少 1 格），再按上限收敛。
// 返回 { panels, layout, gridCount, belowMin, notes }——belowMin 如实标注，不补假格。
export function planStoryboardSheet(shots = [], { isCombat = false, maxPanels = 9 } = {}) {
  const list = [...shots].filter(Boolean)
  if (!list.length) return { panels: [], layout: '', gridCount: 0, belowMin: false, notes: ['段内没有镜头'] }

  const panels = []
  list.forEach((shot, si) => {
    const act = String(shot.action_note || shot.actionNote || '').trim()
    const beats = splitBeats(act)
    const rows = beats.length ? beats : [String(shot.description || '').trim() || '（无动作描述）']
    rows.forEach((row, bi) => {
      panels.push({
        shotIndex: si,
        shotNumber: String(shot.shot_number || shot.shotNumber || `${si + 1}`),
        // 段内第 1 格=起始，最后一镜最后一格=出口；中间按动作词判接触/顶点/结果/反应。
        phase: phaseFor({ si, bi, beatCount: rows.length, total: list.length, row, isCombat }),
        camera: cameraLine(shot),
        cast: castOf(shot),
        action: row,
        sceneAssets: Array.isArray(shot.scene_assets) ? shot.scene_assets : (() => {
          try { return JSON.parse(shot.scene_assets || '[]') } catch { return [] }
        })(),
      })
    })
  })

  // 上限收敛：超出 maxPanels 时优先保留每镜首拍（起始/过程）与末镜末拍（出口）。
  let picked = panels
  if (panels.length > maxPanels) {
    const keep = new Set()
    panels.forEach((p, i) => {
      const firstOfShot = i === 0 || panels[i - 1].shotIndex !== p.shotIndex
      const lastOverall = i === panels.length - 1
      if (firstOfShot || lastOverall) keep.add(i)
    })
    picked = panels.filter((_, i) => keep.has(i))
    // 仍超上限（镜太多）→ 等距抽稀，但保留首末
    if (picked.length > maxPanels) {
      const step = (picked.length - 1) / (maxPanels - 1)
      picked = Array.from({ length: maxPanels }, (_, k) => picked[Math.round(k * step)])
    }
  }
  picked = picked.map((p, i) => ({ ...p, id: `P${i + 1}` }))

  const minPanels = isCombat ? 6 : 4
  const layout = layoutFor(picked.length)
  const notes = []
  if (picked.length < minPanels) {
    notes.push(`本段仅能拆出 ${picked.length} 格（Skill 下限：${isCombat ? '打戏 6' : '文戏 4'}）——格数由动作复杂度决定，不补假格；若确需更多相位，请在分镜的 actionNote 里补拍点`)
  }
  return { panels: picked, layout, gridCount: picked.length, belowMin: picked.length < minPanels, notes }
}

function phaseFor({ si, bi, beatCount, total, row, isCombat }) {
  if (si === 0 && bi === 0) return '起始'
  if (si === total - 1 && bi === beatCount - 1) return '出口'
  if (REACTION_RE.test(row)) return '反应'
  if (isCombat) {
    if (CONTACT_RE.test(row)) return '接触'
    if (APEX_RE.test(row)) return '顶点'
    if (RESULT_RE.test(row)) return '结果'
  }
  return '过程'
}

// 版式：用自然语言描述，不写「1×5」这种行列记号——模型会把它读成"1 列 5 行"（实测
// 出成竖排方形图，而故事板要的是横版一行）。
// 格数与版式对齐 Skill 的示例表，但允许末行不满（空格不算凑格）：
//   4→2×2  5→3+2  6→2×3  7→3+3+1  8→2×4  9→3×3
function layoutFor(n) {
  if (n <= 1) return '1 格满幅'
  if (n === 2) return '横向一行 2 格，左右并排'
  if (n === 3) return '横向一行 3 格，左右并排'
  if (n === 4) return '2 行 2 列共 4 格'
  if (n === 5) return '2 行共 5 格：第一行 3 格、第二行 2 格居中'
  if (n === 6) return '2 行 3 列共 6 格'
  if (n === 7) return '3 行共 7 格：前两行各 3 格、第三行 1 格居中'
  if (n === 8) return '2 行 4 列共 8 格'
  return '3 行 3 列共 9 格'
}

export const NO_TEXT_RULE = '画面中禁止出现任何文字、字母、数字、汉字、字幕、标签、对话框、箭头、编号、页码、水印、logo、签名'
const SEP_RULE = '面板之间用细白线分隔，无黑边、无外留白，画面填满整张图'

// CLEAN_GRID 出图提示词（Skill §6.1 模板的确定性实现）。
// 每格只写：相位 + 景别/机位/运镜 + 人物 + 该拍动作原文。
export function buildStoryboardSheetPrompt(plan, ctx = {}) {
  const { sceneName = '', stylePrompt = '', castLock = '', sceneLock = '' } = ctx
  const panels = plan?.panels || []
  if (!panels.length) return ''
  const lines = panels.map((p) => {
    const who = p.cast.length ? p.cast.join('、') : '无人物'
    const cam = p.camera || '中景'
    // 清理两个会污染提示词的字符：
    //   · `@` 是平台资产引用语法，对生图模型无意义（画面里也不许出现任何符号文字）；
    //   · 拍点原文常以「；」结尾，拼进「；」分隔的同一行会出现双分号，读起来像断句错误。
    const action = String(p.action || '').replace(/@/g, '').replace(/[；;]\s*$/, '').trim()
    return `${p.id}［${p.phase}］${cam}｜${who}｜${action}`
  })
  return [
    `生成一张横版故事板图（storyboard sheet），整张图横向宽于纵向，分为 ${panels.length} 个等大的面板，${plan.layout}，${SEP_RULE}。`,
    `【版式硬约束】每个面板都是横向矩形，从左到右、从上到下依次排列，禁止竖排成一列，禁止把整张图做成方形。最后一行的面板数量少于上一行时，**必须在整幅画面中水平居中，左右留白相等**（实测会左对齐，右侧空出一整格）。`,
    `【同一段连续动作】${panels.length} 个面板是同一场景「${sceneName}」内同一段连续戏的动作相位：人物外观、服装、场景陈设、光线方向、影调在全图完全一致，禁止换脸、换装、换场景、换时段。`,
    `【逐格内容】${lines.join('；')}。`,
    castLock ? `【人物外观锁定】${castLock}。` : '',
    sceneLock ? `【场景锁定】${sceneLock}。` : '',
    stylePrompt ? `【画风】${stylePrompt}。` : '',
    `${NO_TEXT_RULE}。每个面板只画一张画面，不画分格线以外的装饰、不画边框、不画胶片孔。`,
  ].filter(Boolean).join('\n')
}

// dry-run 用：给人复核的规划摘要（不调模型）。
export function describePlan(plan) {
  return {
    gridCount: plan.gridCount,
    layout: plan.layout,
    belowMin: plan.belowMin,
    notes: plan.notes,
    panels: plan.panels.map((p) => ({ id: p.id, phase: p.phase, camera: p.camera, cast: p.cast, action: String(p.action).slice(0, 60) })),
  }
}
