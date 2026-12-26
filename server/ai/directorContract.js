import { perfGoalSegs } from './shared.js'
import { RULE_REGISTRY, ruleIdForCode } from './ruleRegistry.js'

function contractIssue(code, message, extra = {}) {
  return { code, ruleId: ruleIdForCode(code), level: 'error', message, ...extra }
}

function hasSection(text, section) {
  const body = String(text || '')
  if (body.includes(`【${section}】`)) return true
  // 章节名轻微变体容忍（2026-12-22）：模型常把【对话/群戏调度链】写成【对话调度链】。
  // 章节名只做存在性检查（无按名切片的消费方），差「/群戏」两三个字整单打回属于过严，
  // 且修复轮会照抄错误底稿、重试也修不回来。判定：目标章节名（去「/」）逐字与正文某
  // 个【】标题对齐，允许目标侧跳过 ≤2 个插入字（如「群戏」）。
  const target = section.replace(/\//g, '')
  const titles = [...body.matchAll(/【([^】]+)】/g)].map((m) => m[1])
  return titles.some((title) => {
    const source = title.replace(/\//g, '')
    let j = 0
    let skipped = 0
    for (const ch of target) {
      if (j < source.length && ch === source[j]) { j += 1; continue }
      skipped += 1
      if (skipped > 2) return false
    }
    return j === source.length
  })
}

export function directorPlanIssues(segments = [], { requireDirectorIntent = true, requireBlockingPlan = true } = {}) {
  const contracts = RULE_REGISTRY.directorContracts || {}
  const goalParts = Array.isArray(contracts.goalParts) ? contracts.goalParts : []
  const alwaysSections = Array.isArray(contracts.blockingAlways) ? contracts.blockingAlways : []
  const cameraFields = (Array.isArray(contracts.cameraFields) ? contracts.cameraFields : [])
    .filter((field) => requireDirectorIntent || !String(field).startsWith('director.'))
  const issues = []

  for (const [segmentIndex, segment] of (Array.isArray(segments) ? segments : []).entries()) {
    const shots = Array.isArray(segment?.shots) ? segment.shots : []
    const names = new Set(shots.flatMap((shot) => Array.isArray(shot?.characters) ? shot.characters : []).filter(Boolean))
    const hasProps = shots.some((shot) => Array.isArray(shot?.propAssets) && shot.propAssets.length)
    const hasDialogue = shots.some((shot) => Array.isArray(shot?.dialogue) && shot.dialogue.length)
    const requiredSections = [...alwaysSections]
    if (names.size >= 2) requiredSections.push(...(contracts.blockingWhenMultipleCharacters || []))
    if (hasProps) requiredSections.push(...(contracts.blockingWhenProps || []))
    if (names.size >= 2 && hasDialogue) requiredSections.push(...(contracts.blockingWhenDialogue || []))
    const missingSections = requireBlockingPlan
      ? requiredSections.filter((section) => !hasSection(segment?.blockingPlan, section))
      : []
    if (missingSections.length) {
      issues.push(contractIssue(
        'DIRECTOR_PLAN_BLOCKING_INCOMPLETE',
        `第 ${segmentIndex + 1} 段调度卡缺少必需章节：${missingSections.map((section) => `【${section}】`).join('、')}`,
        { segmentIndex, missingSections },
      ))
    }

    for (const [shotIndex, shot] of shots.entries()) {
      const hasCharacters = Array.isArray(shot?.characters) && shot.characters.length > 0
      const parsedGoal = perfGoalSegs(shot?.goal || '')
      const missingGoal = goalParts.filter((_, partIndex) => !String(parsedGoal[partIndex] || '').trim())
      // 纯空镜/无人物镜豁免四段表演行（与落库 PERFORMANCE_LINE_MISSING 只在多人镜判缺的口径对齐）
      if (goalParts.length && hasCharacters && missingGoal.length) {
        issues.push(contractIssue(
          'DIRECTOR_PLAN_GOAL_INCOMPLETE',
          `第 ${segmentIndex + 1} 段第 ${shotIndex + 1} 镜的表演行缺少：${missingGoal.join('、')}`,
          { segmentIndex, shotIndex, missingGoal },
        ))
      }
      const missingCamera = cameraFields.filter((field) => {
        const value = String(field).split('.').reduce((current, key) => current?.[key], shot)
        return !String(value ?? '').trim()
      })
      if (missingCamera.length) {
        issues.push(contractIssue(
          'DIRECTOR_PLAN_CAMERA_INCOMPLETE',
          `第 ${segmentIndex + 1} 段第 ${shotIndex + 1} 镜缺少镜头语言字段：${missingCamera.join('、')}`,
          { segmentIndex, shotIndex, missingCamera },
        ))
      }
    }
  }
  return issues
}

// 单镜创作/重生成入口的校验：只查已经存在于镜头行上的导演字段，不要求数据库里没有的
// director.viewpoint/composition 嵌套对象。主生成计划入口仍用 directorPlanIssues 查全量。
export function directorShotIssues(shot = {}, { requireGoal = false, requireCamera = true } = {}) {
  const contracts = RULE_REGISTRY.directorContracts || {}
  const goalParts = Array.isArray(contracts.goalParts) ? contracts.goalParts : []
  const cameraFields = (Array.isArray(contracts.cameraFields) ? contracts.cameraFields : [])
    .filter((field) => !String(field).startsWith('director.'))
  const issues = []
  const goal = String(shot?.goal || '').trim()
  if ((requireGoal || goal) && goalParts.length) {
    const parsedGoal = perfGoalSegs(goal)
    const missingGoal = goalParts.filter((_, partIndex) => !String(parsedGoal[partIndex] || '').trim())
    if (missingGoal.length) {
      issues.push(contractIssue(
        'DIRECTOR_PLAN_GOAL_INCOMPLETE',
        `本镜的表演行缺少：${missingGoal.join('、')}`,
        { missingGoal },
      ))
    }
  }
  if (requireCamera) {
    const missingCamera = cameraFields.filter((field) => {
      const value = String(field).split('.').reduce((current, key) => current?.[key], shot)
      return !String(value ?? '').trim()
    })
    if (missingCamera.length) {
      issues.push(contractIssue(
        'DIRECTOR_PLAN_CAMERA_INCOMPLETE',
        `本镜缺少镜头语言字段：${missingCamera.join('、')}`,
        { missingCamera },
      ))
    }
  }
  return issues
}

function shotParagraphs(prompt) {
  const full = String(prompt || '')
  const startAt = full.indexOf('\ndetailed_description:')
  const detailedStart = startAt >= 0 ? startAt + '\ndetailed_description:'.length : 0
  const tail = full.slice(detailedStart)
  const nextSection = tail.search(/\n(?:overall_soundscape|non_diegetic_music):/)
  const detailed = nextSection >= 0 ? tail.slice(0, nextSection) : tail
  return [...detailed.matchAll(/\[Shot\s+(\d+)\]\s+(?=(?:A|An|At)\b)([\s\S]*?)(?=\[Shot\s+\d+\]\s+(?=(?:A|An|At)\b)|$)/gi)]
    .map((match) => ({ shot: Number(match[1]), text: match[0] }))
}

export function directorPromptIssues(prompt, { segment = {}, shots = [] } = {}) {
  const paragraphs = shotParagraphs(prompt)
  const byShot = new Map(paragraphs.map((item) => [item.shot, item.text]))
  const issues = []

  for (const [index, shot] of (Array.isArray(shots) ? shots : []).entries()) {
    const shotNo = index + 1
    const paragraph = byShot.get(shotNo) || ''
    for (const issue of directorShotIssues(shot, { requireGoal: false, requireCamera: false })) {
      issues.push({ ...issue, shot: shotNo })
    }
    const opening = paragraph.replace(new RegExp(`^\\[Shot\\s+${shotNo}\\]\\s*`, 'i'), '')
    const hasCameraPrefix = /^(?:A|An)\s+/i.test(opening)
      || /^At\s+[^,]+,?\s+the camera cuts to\s+(?:a|an)\s+/i.test(opening)
    if (!hasCameraPrefix) {
      issues.push(contractIssue(
        'DIRECTOR_PROMPT_CAMERA_MISSING',
        `[Shot ${shotNo}] 开头没有先声明景别、机位或运镜`,
        { shot: shotNo },
      ))
    }
    // 「有构图优先项就必须有执行层 Framing 指令」的校验已随构图并入正文一并移除（2026-12-21）：
    // composition 改由翻译器规则 14 融入 description_en / action_note_en，镜行不再有独立 Framing 行，
    // 保留本条会让每个有 composition 的镜恒报 DIRECTOR_PROMPT_FRAMING_MISSING 并把编译卡死。
    // 中文 composition 的分镜层数据与校验不变。
    // 「有表演行就必须有执行层 Acting 行」的校验已随表演行退出投喂一并移除（2026-12-21）：
    // goal 是分镜层导演数据，不再翻译、不再织入出片稿，保留本条会让每个有 goal 的镜恒报
    // DIRECTOR_PROMPT_ACTING_MISSING 并把编译卡死。中文 goal 的分镜层校验
    // （directorShotIssues / missingPerformanceLine / performanceLineNoReaction）不变。
  }

  const blockingPlan = String(segment?.blocking_plan || segment?.blockingPlan || '').trim()
  if (blockingPlan && (hasSection(blockingPlan, '人物初始位') || hasSection(blockingPlan, '场景坐标系'))) {
    const first = byShot.get(1) || ''
    const hasBlockingAnchor = [
      'The opening frame at',
      'At 0.00s:',
      'Physical state context at',
      'At the opening frame of this first shot:',
      'The shot begins from',
    ].some((marker) => first.includes(marker))
    if (!hasBlockingAnchor) {
      issues.push(contractIssue(
        'DIRECTOR_PROMPT_BLOCKING_MISSING',
        '本段有调度卡，但首镜没有把初始站位或物理状态落进出片稿',
        { shot: 1 },
      ))
    }
  }
  return issues
}

export function assertDirectorPrompt(prompt, context = {}) {
  const issues = directorPromptIssues(prompt, context)
  if (!issues.length) return
  const first = issues[0]
  throw Object.assign(new Error(first.message), {
    status: 422,
    code: first.code,
    ruleId: first.ruleId,
    directorIssues: issues,
  })
}
