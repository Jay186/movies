// 剧情分镜格（推演宫格）提示词构造（§3.2 L5+ · 2026-10-23）
//
// 零依赖叶子模块（同 storyboardSheet.js / styleLock.js 定位）。
//
// 职责：给一场戏构造剧情分镜格的提示词草稿 + 元数据（格位规划 + 景别覆盖清单 +
// 必出/豁免判定）。本模块不调 LLM 不出图，只构造提示词文本供 routes 层调 ziklImage。
//
// 数据源：skill sd-storyboard-engine/references/plot-deduction-grid.md。
// 一场戏一张多格连续叙事图（3×3 默认/2×3 中/2×2 简），与故事板图（每段一张动作相位图）
// 完全不同——一场戏的连续叙事瞬间 vs 一段动作相位。
//
// 边界：
// - 必出三情形：重场戏 / ≥2 人对手戏 / 用户点名；豁免须列理由
// - 不占视频投喂素材槽；图编号 `图PDG-{场号}`
// - 不新造分镜：格位规划只搬运该场已有 shots 的内容（人物/场景/道具/动作）

// 默认格位规划（按 skill §二）
const LAYOUT_GRIDS = {
  '3x3': {
    cells: 9,
    rows: [
      { phase: '建立空间与触发事件', cells: ['大远景/广角建立空间+人物位置', '人物进入或全身定位', '动作触发（中景/侧面）'] },
      { phase: '展开关系与推进动作', cells: ['人物叙事中景/半身/过肩', '核心动作中间态', '反应或空间变化（近景/侧面/背面）'] },
      { phase: '细节、结果与悬念', cells: ['眼神/手部/道具细节特写', '动作后果或角色决定（近景/中近景）', '结尾悬念（留白近景/背影/远景/关键细节）'] },
    ],
  },
  '2x3': {
    cells: 6,
    rows: [
      { phase: '建立', cells: ['大远景/广角建立空间', '人物全身或中景定位'] },
      { phase: '推进', cells: ['核心动作中间态', '反应或空间变化'] },
      { phase: '细节与悬念', cells: ['眼神/手部/道具特写', '结尾悬念'] },
    ],
  },
  '2x2': {
    cells: 4,
    rows: [
      { phase: '建立', cells: ['大远景/广角建立空间+人物位置'] },
      { phase: '推进', cells: ['核心动作中间态'] },
      { phase: '转折', cells: ['反应或空间变化'] },
      { phase: '悬念/落点', cells: ['结尾留白近景/背影'] },
    ],
  },
}

// 必出三情形判定（命中任一即出）
//   heavyScene=true / interactiveChars >= 2 / userRequested=true
export function shouldPlotGridBeRequired(scene, shots, opts = {}) {
  const heavy = opts.heavyScene === true
  const interactive = (Array.isArray(shots) ? shots : []).some((s) => {
    const ch = s.characters || s.character_list || s.characterList
    try {
      const list = typeof ch === 'string' ? JSON.parse(ch) : ch
      return Array.isArray(list) && list.length >= 2
    } catch { return false }
  })
  const userReq = opts.userRequested === true
  return { required: heavy || interactive || userReq, reason: heavy ? '重场戏' : interactive ? '多人物对手戏' : userReq ? '用户点名' : '' }
}

// 构造提示词（V4.0 原文模板，对接 V7.x 图N资产体系）
// 入参：{ scene: 场次行, shots: 该场所有镜, stylePrompt: 画风锚, layout: '3x3'|'2x3'|'2x2', castLock: 角色锁定行 }
export function buildPlotDeductionGridPrompt({ scene, shots = [], stylePrompt = '', layout = '3x3', castLock = '' }) {
  const tmpl = LAYOUT_GRIDS[layout] || LAYOUT_GRIDS['3x3']
  const sceneTitle = String(scene?.title || scene?.summary || '').trim() || '未命名场次'
  const sceneLoc = String(scene?.location || '').trim()
  const sceneTime = String(scene?.time_of_day || '').trim()
  // 取首镜的人物/场景/道具（不新造，只搬运）
  const firstShot = shots[0] || {}
  const sceneDesc = String(scene?.summary || scene?.spatial_context || '').trim()
  const lines = []
  lines.push(`【剧情分镜格】${sceneTitle}${sceneLoc ? '｜场景：' + sceneLoc : ''}${sceneTime ? '｜' + sceneTime : ''}`)
  lines.push('● 素材形态声明：M1 编号占位（人物 图1/图2…、场景 图N、道具 图N——生成时挂对应资产图）')
  lines.push(`● 格位规划（${layout} = ${tmpl.cells} 格）：`)
  let n = 1
  for (const row of tmpl.rows) {
    for (const cell of row.cells) {
      // 搬运该场已有镜的内容（不新造）
      const shot = shots[n - 1] || {}
      const shotDesc = String(shot?.description || '').trim().slice(0, 80)
      lines.push(`  格${n}：[${cell}]${shotDesc ? ' ' + shotDesc : ''}`)
      n += 1
    }
  }
  lines.push('● 连续性锁定：同一人物身份/服装/场景结构/道具位置/光源方向/时间天气/风格')
  lines.push('● 镜头语言覆盖清单：大远景/全身/中景/侧面/过肩/近景特写/道具特写/平视低机位高机位（核对）')
  if (stylePrompt) lines.push(`● 风格渲染：${stylePrompt}`)
  lines.push('● 负向提示词：卡通、Q版、低幼、模糊、畸形、水印、文字、杂物、多余人物、画面割裂、镜头编号、红框箭头、参数说明、干净数码锐度、CG感、海报构图')
  if (castLock) lines.push(`● 角色身份锁：${castLock}`)
  return lines.join('\n')
}

// 元数据（落 plot_deduction_grids.meta_json）
export function describePlotGridMeta({ scene, shots = [], layout = '3x3', required, reason }) {
  const judgement = shouldPlotGridBeRequired(scene, shots, { heavyScene: required, userRequested: required })
  return {
    layout,
    cells: (LAYOUT_GRIDS[layout] || LAYOUT_GRIDS['3x3']).cells,
    sceneTitle: String(scene?.title || '').trim(),
    sceneId: scene?.id || null,
    shotCount: shots.length,
    required: judgement.required,
    requiredReason: reason || judgement.reason,
    exemption: !judgement.required,
    exemptionReason: !judgement.required ? '过场/纯空镜场（无叙事转折、无人物可锁）' : '',
    at: new Date().toISOString(),
  }
}

// 内容指纹（分镜改了"影响画面"的字段后判过时）
// 哈希该场所有镜的 description/characters/scene_assets/shot_type/transition_in
export function plotGridContentFp(shots = []) {
  const fields = shots.map((s) => [
    String(s.description || ''),
    String(s.characters || ''),
    String(s.scene_assets || ''),
    String(s.shot_type || s.shotType || ''),
    String(s.transition_in || s.transitionIn || ''),
  ].join('|')).join('||')
  let h = 0
  for (let i = 0; i < fields.length; i++) {
    h = (h * 31 + fields.charCodeAt(i)) | 0
  }
  return String(h)
}