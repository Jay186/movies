// 系统告警来源的展示映射：source（后端写入的稳定标识）→ 用户看得懂的中文标签。
// 后端只写标识不写展示文案（alerts.js 的设计：同一镜多条降级聚合成一条，message 里带处置建议），
// 所以中文解释统一收口在这里。加新来源时只补一条，不改主流程。
export const ALERT_SOURCE_LABELS = {
  // —— 出片（generate-video.js）——
  firstFrameAnchorMismatch: '首帧锚失配',
  promptBudgetThin: '提示词余量不足',
  promptRefOverflow: '提示词超限降级',
  'prompt-degrade': '提示词降级',
  imdEnrich: '提示词补齐未完成',
  isCombat: '打斗标记存疑',
  compileNegConstraint: '出片稿否定措辞',
  anchorHealConflict: '末帧姿态冲突',
  durationClamp: '时长超界归一',
  segmentSplit: '自动拆段',
  durationBudgetFit: '时长标注对齐',
  durationBudgetViolation: '时长结构不可行',
  regenDurationExtend: '重生成延长时长',
  generateStoryboardFromFile: '分镜导入失败',
  // 分镜生成期的运行级结果（doubao.js / generate-script.js）
  generateStoryboard: '分镜生成失败',
  sceneCoverageGap: '剧本内容未承接',
  scriptSemanticSkipped: '分镜语义结构未达标',
  finalStateSkipped: '末帧结构未达标',
  creativeLanguageHard: '中文栏写成英文',
  faceFeatureGuard: '面部措辞冲突',
  renderMediumGuard: '渲染媒介冲突',
  renderMediumCompileGuard: '出片稿媒介冲突',
  anchorSignatureUnavailable: '锚点签名不可用',
  characterName: '角色名未匹配',
  // 投喂前门禁（ai/feedGate.js）
  feedGate: '出片稿措辞风险',
  // 生成 / 出片编译期的数据缺口与降级（ai/compileShot.js · compileSegment.js · routes/styles.js）
  anchorRefNoImage: '锚点参考图缺失',
  refDedupeDrop: '参考图重复被去重',
  refSupplementaryTrim: '图槽不足省略机位图',
  sceneGridStale: '九宫格过时',
  sceneSpatialAnalysisMissing: '场景空间分析缺失',
  noVoiceReference: '角色缺参考音',
  audioOverLimitDropped: '音色超限丢弃',
  offscreenNameEnMissing: '画外角色缺英文名',
  missingPerformanceLine: '缺表演行',
  shotFlowMissing: '逐镜梗概缺失',
  ctxirPromptOverflow: '智能增强稿超限',
  shotTimingConflict: '镜时长已自动调整',
  guardrailScanFailed: '分镜检查出错',
  style: '画风翻译降级',
  // —— 段编译（ai/compileSegment.js）——
  dialogueSpeakerMissing: '台词缺说话人',
  performanceLineNoReaction: '表演行缺反应段',
  segmentPromptCharOverflow: '提示词超长',
  sceneMissingZeroAnchor: '段内无场景锚',
  audioRefUnbound: '音色无法绑定',
  cutPointGate: '切点偏差超限',
  // —— 编译期英文缺口（ai/compileShot.js / ai/compileSegment.js）——
  goalEnMissing: '表演行英文缺失',
  emotionToneEnMissing: '情绪基调英文缺失',
  blockingPlanEnMissing: '段调度卡英文缺失',
  soundscapeBudgetOmitted: '声景超预算未写入',
  // —— 段级站位（ai/compileSegment.js + ai/compileShot.js）——
  segmentBlockingWeaveMiss: '站位织入落空',
  sceneCrossScene: '跨场场景挂载',
  sceneImage: '场景图缺失',
  characterImage: '角色缺参考图',
  sceneName: '场景英文名缺失',
  propName: '道具英文名缺失',
  writeback: '成片回写失败',
  // —— 出图（generate-image.js）——
  'shot-completeness': '分镜要素缺失',
  'geometry-qc': '构图质检未过',
  sceneNinegridRetry: '九宫格重复出图',
  sceneGroupGridRetry: '空间组重复出图',
  propImage: '道具缺参考图',
  imagePartial: '出图部分失败',
  assetImageOrphan: '出图后资产已删除',
  characterEditZhEnStale: '角色英文待重译',
  // —— 资产 / 剧本 ——
  'extract-overwrite': '资产提取覆盖',
  sceneIdRemap: '场景 ID 重映射',
  storyboardSemanticReview: '分镜语义待核对',
  scriptBeatShadow: '剧本拍点未承接',
  'extract-snapshot': '提取快照',
  'extract-audit': '提取对账',
  'extract-orphan-image': '提取旧图未继承',
  'extract-fp-held': '提取保留旧资产',
  'group-lighting-missing': '空间组光照缺失',
  'group-lock-contradiction': '空间组锁定矛盾',
  characterDrift: '角色主档漂移',
  propStateUnresolved: '道具状态未匹配',
  ASSET_DESC_ATTRIBUTE_NEGATION: '资产描述否定措辞',
  ASSET_DESC_VISIBILITY_NEGATION: '资产描述否定措辞',
  ASSET_DESC_NO_MATERIAL: '角色遮挡材质缺失',
  ASSET_DESC_NO_RENDER_MEDIUM: '角色渲染媒介未锁定',
  assetDelete: '资产删除',
  assetRename: '资产改名',
  assetNameUnmatched: '资产名未匹配',
  translate: '翻译降级',
  frameSideMirror: '站位镜像矛盾',
  openingStateSource: '开场画面与进镜态待核对',
  creativeRepair: '机检纠偏未过',
  salvage: '废片回收',
  // —— 进程 / 运维 ——
  process: '进程异常',
  // —— 成片质检（ai/qcRender.js · 出片后自动跑 + /api/episodes/:id/qc-render）——
  'qc-render': '成片质检',
  // —— 合成 / 任务队列 ——
  silentGap: '静音间隙',
  compose: '成片合成',
  'compose-qc': '成片验收',
  videoJob: '出片任务',
  continuityBreak: '承接断链',
  refSlotOverflow: '图槽超限摘图',
  downstreamStale: '下游衔接变更',
}

// 依附于「某一版分镜」的提醒：换版/清空分镜时替换或清除，且只在分镜页显示。
// 后端 alerts.js 直接复用此清单做版本清理，避免两处来源表漂移。
export const STORYBOARD_ALERT_SOURCES = [
  'segmentSplit', 'durationClamp', 'durationBudgetFit', 'durationBudgetViolation', 'regenDurationExtend',
  'generateStoryboard', 'generateStoryboardFromFile', 'faceFeatureGuard', 'renderMediumGuard',
  'renderMediumCompileGuard', 'compileNegConstraint', 'anchorHealConflict', 'performanceLineNoReaction',
  'translate', 'cutPointGate', 'segmentBlockingWeaveMiss',
  'dialogueSpeakerMissing', 'anchorSignatureUnavailable', 'shot-completeness', 'geometry-qc', 'imdEnrich',
  'frameSideMirror', 'creativeRepair', 'openingStateSource',
  // 「本场分镜已保留草稿，内容仍需核对」与「拍点未被镜头承接」都是针对某一版分镜的
  // 观察：清空/换版后事实依据消失，必须随版本清理带走（ep48 实证：分镜已删、两条
  // 旧账仍挂在设定页——shot_id 为空的它们被「资产页展示无镜告警」的口径错分）。
  'storyboardSemanticReview', 'scriptBeatShadow',
]
export const STORYBOARD_ALERT_SOURCE_SET = new Set(STORYBOARD_ALERT_SOURCES)

export function alertSourceLabel(source) {
  const s = String(source || '').trim()
  if (!s) return '未知来源'
  return ALERT_SOURCE_LABELS[s] || s
}

// 同源多条合并；前端横幅与面板都用它，避免把 3 个英文标识平铺出来。
// 计数按「涉及镜头数」（2026-11-02 修正）：occurrences 是同一问题重复发生的计次（保存/同步一次
// +1），求和会把 5 个镜头的持久问题放大成 ×105，把「问题规模」和「发生次数」混为一谈。
// 面板内单条的 ×N 保留（悬停有「重复只计次」解释），横幅只报镜头数。
export function summarizeAlertSources(alerts = []) {
  const shotsByLabel = new Map()
  for (const a of alerts) {
    const label = alertSourceLabel(a?.source)
    if (!shotsByLabel.has(label)) shotsByLabel.set(label, new Set())
    shotsByLabel.get(label).add(a?.shot_id != null ? `s:${a.shot_id}` : `a:${a?.id ?? ''}`)
  }
  return [...shotsByLabel.entries()].map(([label, set]) => (set.size > 1 ? `${label} · ${set.size} 镜` : label))
}

// 告警"解决"动作映射（2026-11-01，从告知升级为可执行）：
//   route 型 → 跳到对应编辑环节，由用户创作/修改（如补剧本场次地点）；
//   api 型   → 平台直接执行确定性修复（一键清理失效锁定 / 一键重析补光照）。
// 新增告警源时按"三问"登记：能自动修的自动修，能一键修的加动作，无动作的内部化。
export const ALERT_SOURCE_ACTIONS = {
  'extract-audit': { label: '去剧本补场次地点', route: '/script' },
  performanceLineNoReaction: { label: '去分镜补表演行', route: '/storyboard' },
  anchorHealConflict: { label: '去分镜重新生成该镜', route: '/storyboard' },
  openingStateSource: { label: '去分镜核对开场状态', route: '/storyboard' },
  sceneIdRemap: { label: '一键清理失效锁定', api: 'cleanupOrphanLocks', successTip: '失效锁定已清理' },
  'group-lock-contradiction': { label: '一键清理失效锁定', api: 'cleanupOrphanLocks', successTip: '失效锁定已清理' },
  'group-lighting-missing': { label: '一键重析补光照', api: 'reanalyzeSceneAnalysis', successTip: '光照常量已补齐' },
}
