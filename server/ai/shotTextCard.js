// SHOT_TEXT 卡（分镜线稿卡）提示词构造（§3.3 L5+ · 2026-10-23）
//
// 零依赖叶子模块。
//
// 职责：给一段或一镜构造 SHOT_TEXT 卡的两个部件的提示词草稿 + 元数据。
//   部件①：俯视走位平面图（每段一张，置顶）
//   部件②：逐镜画面格（每镜一张，纵列）
//
// 数据源：skill sd-storyboard-engine/references/storyboard-sheet-template.md §十一。
// 给人看的预演件：不进投喂、不入资产图册、不占素材槽。
//
// 边界：搬运不新造——机位/走位/台词/时码任何一处与导演稿/分镜表/投喂稿矛盾 = 废卡重出。

// 构造部件①俯视走位平面图提示词
// 入参：{ scene: 场次, shots: 该段所有镜, blockingPlan: 段级站位声明（来自 segments.blocking_plan） }
export function buildShotTextTopviewPrompt({ scene, shots = [], blockingPlan = '' }) {
  const sceneTitle = String(scene?.title || scene?.summary || '').trim() || '未命名场景'
  const sceneLoc = String(scene?.location || '').trim()
  const lines = []
  lines.push(`生成一张 16:9 横版铅稿线稿俯视图，画的是 ${sceneLoc || sceneTitle}（与场景资产空间结构完全一致），铅笔线稿质感、无上色、无渲染、无任何文字。`)
  lines.push(`图中以小矩形图标标出 ${shots.length} 个摄影机位，旁标镜号①~${shots.length}；移动镜的机位画黄色虚线箭头表示移动轨迹。`)
  if (blockingPlan) {
    lines.push(`角色走位（搬运自段级站位声明，不新造）：${String(blockingPlan).trim().slice(0, 200)}`)
  } else {
    // 静默降级 = 半残图（2026-10-23 实测：无调度卡时提示词只剩 154 字符，出图只有机位与
    // 场景轮廓，却仍叫"俯视走位平面图"——拿图的人会以为上面有走位；更危险的是模型
    // 会自行补编走位，编出来的调度被当真 = 比不画更糟。缺数据就明确约束。
    lines.push('本段没有段级站位声明：只画场景结构与机位，不得画任何人物、不得自行编造走位线或角色位置（无声明即无走位）。')
  }
  lines.push('禁止：上色、渲染、文字、水印、多余人物。')
  return lines.join('\n')
}

// 构造部件②逐镜画面格提示词（单镜）
// 入参：{ shot, scene, prevShot, nextShot }
export function buildShotTextShotcardPrompt({ shot, scene = null, prevShot = null, nextShot = null }) {
  const sceneTitle = String(scene?.title || '').trim() || '未命名场景'
  const shotType = String(shot?.shot_type || shot?.shotType || '').trim()
  const cameraMovement = String(shot?.camera_movement || shot?.cameraMovement || '').trim()
  const duration = Number(shot?.duration) || 0
  const desc = String(shot?.description || '').trim()
  const characters = (() => {
    const c = shot?.characters || shot?.character_list
    try {
      const list = typeof c === 'string' ? JSON.parse(c) : c
      return Array.isArray(list) ? list.map((x) => (typeof x === 'string' ? x : x?.name)).filter(Boolean) : []
    } catch { return [] }
  })()
  const dialogue = (() => {
    const d = shot?.dialogue
    if (!d) return ''
    try {
      const list = typeof d === 'string' ? JSON.parse(d) : d
      if (!Array.isArray(list)) return ''
      return list.map((x) => `${x?.name || '?'}：${x?.text || x?.line || ''}`).join('；')
    } catch { return '' }
  })()
  const lines = []
  lines.push(`生成一张 16:9 横版铅稿线稿分镜画面，铅笔线稿质感、无上色、无任何文字。`)
  lines.push(`${shotType}${cameraMovement ? ' · ' + cameraMovement : ''}。${sceneTitle}。`)
  if (characters.length) lines.push(`@${characters.join('、')}（位置/朝向/姿态按分镜表搬运）`)
  if (desc) lines.push(`本镜起始动作：${desc.slice(0, 100)}`)
  if (duration) lines.push(`机长：${duration}s（逐字同源投喂稿镜行时码）`)
  if (dialogue) lines.push(`台词（零改动搬运）：${dialogue.slice(0, 200)}`)
  lines.push('禁止：上色、文字、字幕、水印、未点名人物。')
  return lines.join('\n')
}

// 必出条件判定（与 §3.2 不同：跨 2 镜以上叙事段/打戏段/重场戏建议出，单镜过场段可跳过）
export function shouldShotTextCardBeRequired(shots = [], opts = {}) {
  if (opts.userRequested === true) return { required: true, reason: '用户点名' }
  if (opts.isCombat === true) return { required: true, reason: '打戏段' }
  if (opts.heavyScene === true) return { required: true, reason: '重场戏' }
  if (shots.length >= 2) return { required: true, reason: `跨 ${shots.length} 镜叙事段` }
  return { required: false, reason: '单镜过场段（可豁免）' }
}

// 元数据
export function describeShotTextMeta({ segment, shot, blockingPlan, required, reason }) {
  return {
    shotId: shot?.id || null,
    shotNumber: String(shot?.shot_number || shot?.shotNumber || ''),
    segmentId: segment?.id || null,
    segmentNumber: segment?.segment_number || segment?.segmentNumber || null,
    blockingPlan: String(blockingPlan || '').slice(0, 100),
    // 告警可达性（2026-10-23）：俯视图的核心输入就是段级调度卡，缺了它就是半残图。
    // 给显式布尔量，前端据此提示"本段无调度卡"——否则用户看不出图里没有走位。
    blockingPlanMissing: !String(blockingPlan || '').trim(),
    duration: Number(shot?.duration) || 0,
    required,
    requiredReason: reason,
    at: new Date().toISOString(),
  }
}

// 内容指纹：本镜画面影响字段
export function shotTextContentFp(shot = {}) {
  const fields = [
    String(shot.description || ''),
    String(shot.characters || ''),
    String(shot.dialogue || ''),
    String(shot.shot_type || shot.shotType || ''),
    String(shot.camera_movement || shot.cameraMovement || ''),
    String(shot.transition_in || shot.transitionIn || ''),
    String(shot.duration || ''),
  ].join('|')
  let h = 0
  for (let i = 0; i < fields.length; i++) {
    h = (h * 31 + fields.charCodeAt(i)) | 0
  }
  return String(h)
}