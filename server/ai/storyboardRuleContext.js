import { sceneHasCombat, sceneCombatStyle, classifyShotCombat } from './shotClassifier.js'
// 原规则仍是唯一事实源；这里只按任务省去无关章节、剔除与现行平台契约冲突的旧条款，不改规则快照原文件。
function scanHeadings(text) {
  const headings = []
  let offset = 0, fence = ''
  for (const line of text.split(/(?<=\n)/)) {
    const marker = line.match(/^\s*(`{3,}|~{3,})/)
    if (marker) {
      if (!fence) fence = marker[1]
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length
        && /^\s*(`{3,}|~{3,})\s*$/.test(line)) fence = ''
    } else if (!fence) {
      const heading = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/)
      if (heading) headings.push({ start: offset, depth: heading[1].length, title: heading[2] })
    }
    offset += line.length
  }
  return headings
}

// 按标题取出单章全文（含其子标题，直到下一个同级或更高级标题）。
export function extractRuleSection(source, title) {
  const text = String(source || '')
  if (!text) return ''
  const headings = scanHeadings(text)
  const heading = headings.find((item) => item.title === title)
  if (!heading) return ''
  const next = headings.find((item) => item.start > heading.start && item.depth <= heading.depth)
  return text.slice(heading.start, next?.start ?? text.length).trim()
}

export function omitRuleSections(source, titles = []) {
  const text = String(source || '')
  if (!titles.length) return text
  const headings = scanHeadings(text)
  const ranges = []
  for (const title of titles) {
    const matches = headings.filter((heading) => heading.title === title)
    // 逐标题独立处理：某个标题因快照改版未唯一匹配时只跳过该标题并告警，
    // 不再牵连同其余标题也放弃省略（整本规则塞回计划层）。
    if (matches.length !== 1) {
      console.warn(`[storyboardRuleContext] 省略规则章节未唯一匹配（命中 ${matches.length} 次），仅跳过该章省略：${title}`)
      continue
    }
    const heading = matches[0]
    const next = headings.find((item) => item.start > heading.start && item.depth <= heading.depth)
    ranges.push({ start: heading.start, end: next?.start ?? text.length })
  }
  let cursor = 0, result = ''
  for (const range of ranges.sort((a, b) => a.start - b.start)) {
    if (range.start > cursor) result += text.slice(cursor, range.start)
    cursor = Math.max(cursor, range.end)
  }
  return result + text.slice(cursor)
}

// 计划层仍注入的分镜章节里，残留「拆台词成两次开口 / At 拍点 ≥2s 节拍预算 / 时间轴整数秒 /
// finalFrame 英文句式」等已退役或与现行契约互斥的旧条款。只改平台装配文本，不改 sha256 快照原文件。
const PLAN_LEGACY_REPLACEMENTS = Object.freeze([
  [
    '时间轴整数秒口径；',
    '镜内时间轴与单镜时长支持小数（亚秒切点）；',
  ],
  [
    '- 长台词必须切镜：一个人连续说话太久不切镜观众会疲劳。台词较长的拆分为多个镜头，中间插入反应镜头、空镜或动作过渡。原台词内容不删减，分配到多个镜头中。即使台词短，也须遵守"站桩说话禁令"——说话时要么有动作、要么切镜。',
    '- 长台词可切镜插过渡，但单句不拆条：一个人连续说话太久观众会疲劳，可用反应镜头或动作过渡拆开呈现，但同一句台词在 dialogue 数组中只能保留原文完整的一条（归属承接该句原文的主镜，不得拆成前后两句，也不得在多镜重复计数），跨镜延续走 offscreen 画外标注。即使台词短，也须遵守"站桩说话禁令"——说话时要么有动作、要么切镜。',
  ],
  [
    '- **短句化**：单次发言**目标 ≤15 字**，超过 20 字的长句优先拆成两次开口（中间插一个反应镜或换嘴）。"一句长台词"改"两次短开口" = 密度翻倍且更真实。',
    '- **回合节奏不靠拆句凑数**：平台契约锁定剧本台词条数与原文，不得把一句长台词拆成两次开口、不得新增回嘴或语气词；回合感通过镜头切换与无台词反应镜呈现，单句台词保持原文完整。',
  ],
  [
    '- **节拍预算（机检同口径，违反即拆镜/加长）**：镜长 ÷（动作拍数 + 台词句数）≥ 2s——3s 镜最多 1 个动作拍（有台词时动作拍归零、只留台词），4s 镜可「1 动作拍 + 1 句台词」，5s 镜最多「2 动作拍 / 1 动作拍 + 1 句台词」。一镜塞 3 个以上 At 拍点必然丢拍，出片只演首帧与末帧、中间拍点全糊。',
    '- **节奏由平台自动排轴承载**：时长与先后由平台按动作意图、台词和表演反应自动排定，正文不写事件表与秒数；不采用「镜长÷拍数 ≥2s」或「有台词动作归零」的旧口径。',
  ],
  [
    '- **finalFrame 光位锚（契约硬条款）**：每镜 finalFrame 末尾必须收稳定光位锚，**方向+色温缺一不可**——英文句式 "... light from frame left/right/above"（例：warm afternoon light from frame left）。跨镜光位漂移与末帧光照一致性靠本句锁定，缺任一项即违规；色温写法服从 visual-quality 色温体系（暖=golden/warm，冷=cool/blue，夜景=night/moonlight，日光=daylight/natural light）。',
    '- **finalFrame 光位锚（契约硬条款）**：每镜 finalFrame 末尾必须收稳定光位锚，**方向+色温缺一不可**——用中文写（例：暖光自画面左打来），不写英文句式；跨镜光位一致性靠本句锁定，色温基调与场景资产光位一致。',
  ],
  [
    '按**对话段**（非空镜段、非打斗段）计量，**15 秒 ≥6 次开口**（每次开口 = 一次说话人张嘴，含 OS 内心独白）。',
    '开口次数与节奏以剧本现有台词句数为事实源：不得为凑开口次数增删台词或拆句；可通过调整切点与反应镜节奏丰富对话戏。',
  ],
  [
    '- **OS（内心独白）是零口型成本的台词来源**——不占口型同步、不占"谁在说话"的调度、可在任何镜行叠加。**对话段每 15 秒至少考虑 1 处 OS 补位**（角色内心吐槽/判断/纠错）。',
    '- **OS 只承接剧本原文**：只有剧本原文明确写出的内心独白才可标注为 OS/voiceover 使用，平台禁止为「补位」自行编造剧本中不存在的 OS 或内心吐槽台词。',
  ],
  // 第十三章表格与说明行残留开口次数指标（正文换掉了但表格没换 → 自相矛盾）：补齐同款现行口径。
  [
    '| **争产/质问/斗嘴/抢话/逼供** | **高频正反打**——快速来回、每切换嘴、短句砸 | 按本节全量执行（开口 ≥6 次/15s） |',
    '| **争产/质问/斗嘴/抢话/逼供** | **高频正反打**——按剧本已有回合快速来回、切换说话人或切听者反应 | 开口次数以剧本现有台词句数为准，不凑次数、不拆句 |',
  ],
  [
    '> ⚠️ 这是"常见对话戏容易拍呆"的参考下限，不是"每段必须张嘴 6 次"的配额。剧情该慢的段落（静场/宣判/留白）不适用，标注段落意图即可。',
    '> ⚠️ 对话戏的节奏靠切镜点、视线与动作承接，不靠台词句数配额；台词句数与原文由剧本锁定。',
  ],
  [
    '| **对话段（文戏核心）** | **15s ≥6 次**（≈2.5s 一次） | 含正反打、含 OS |',
    '| **对话段（文戏核心）** | 以剧本该段台词句数为准，不设次数下限 | 用正反打与反应镜调节节奏，不拆句、不加词 |',
  ],
  [
    '| 混合段（对话+行动） | 15s ≥3 次 | 行动本身占时间 |',
    '| 混合段（对话+行动） | 以剧本现有台词句数为准 | 动作与台词自然并行，时长由平台自动排定 |',
  ],
])

// 已退役 emotionAnchor（E01~E15）配套的章节：与「机位由计划层直接选型、不按情绪锚点反推」契约互搏，计划层不再注入。
// 保留第七章构图雷区（防穿帮/服装突变/道具突变等）与第九章冲突仲裁衔接。
const DECISION_RETIRED_SECTIONS = Object.freeze([
  '一、80/15/5 权重机制（核心）',
  '二、基础情境速查表（12 个 ID）',
  '三、进阶情境速查表（3 个高级 ID · 仅特殊情境用）',
  '四、辅助锚点池（15% · 每节拍选 1-2 条，禁止跨 ID 混用）',
  '五、增强项池（5% · 每段最多 1 镜，必须命中该段最高情绪峰值）',
  '六、选 ID 的优先级流程',
  '八、情绪锚点表（内部设计纪律 · 生成前先走这一步）',
])

// 严格校验只作用于 storyboardRuleContext 装配内部（不改变导出工具 omitRuleSections 的容错语义）：
// 规则快照受 skillRules.js sha256 字节锁死，补丁未唯一匹配/未命中即代表平台装配代码与快照脱节，必须立即报错而非静默喂旧规则。
function strictOmit(source, titles) {
  const headings = scanHeadings(source)
  for (const title of titles) {
    const matches = headings.filter((heading) => heading.title === title)
    if (matches.length !== 1) throw new Error(`[storyboardRuleContext] 章节省略标题未唯一匹配（命中 ${matches.length} 次）：${title}`)
  }
  return omitRuleSections(source, titles)
}

function strictReplace(text, pairs) {
  let result = text
  for (const [oldText, newText] of pairs) {
    if (!result.includes(oldText)) throw new Error(`[storyboardRuleContext] 旧条款替换未匹配原文（请核对规则快照措辞）：${oldText.slice(0, 36)}…`)
    result = result.split(oldText).join(newText)
    if (result.includes(oldText)) throw new Error(`[storyboardRuleContext] 旧条款替换后仍存在原文：${oldText.slice(0, 36)}…`)
  }
  return result
}

// 按场省略章节时：被省略章节里的旧条款自然不在文本里——只要它确实存在于原始快照，
// 就视为「随章节省略」合法跳过；原始快照本身缺失才仍是装配代码与快照脱节的硬错误。
function strictReplaceAfterOmit(text, pairs, originalSource, allowMissing = false) {
  if (!allowMissing) return strictReplace(text, pairs)
  let result = text
  for (const [oldText, newText] of pairs) {
    if (!result.includes(oldText)) {
      if (!String(originalSource || '').includes(oldText)) {
        throw new Error(`[storyboardRuleContext] 旧条款替换未匹配原文（请核对规则快照措辞）：${oldText.slice(0, 36)}…`)
      }
      continue
    }
    result = result.split(oldText).join(newText)
    if (result.includes(oldText)) throw new Error(`[storyboardRuleContext] 旧条款替换后仍存在原文：${oldText.slice(0, 36)}…`)
  }
  return result
}

// 计划层固定省略的章节：与现行契约互斥（拆台词/旧节奏/英文 finalFrame 等）或由创作层承载。
const PLAN_STATIC_OMISSIONS = Object.freeze([
  '5.6 单技法镜行参考写法（5 套 · 参数按当次填）',
  '10.2 台词重音落点（重音字显性化 · 内部设计纪律）',
  '12.2 神态-动作供给库（按情绪取用 · 直接抄进镜行）',
  '十七、画面内容约束',
])
// 按场型可省略的纯台词章节（本场无任何台词拍点时，台词写法章节对该场无用；
// 标题缺失仍走 strictOmit 抛错，不静默）。
const PLAN_NO_DIALOGUE_OMISSIONS = Object.freeze([
  '十、台词约束',
  '十一、站桩说话禁令与长镜头拆分',
  '十二、台词镜神态铁律与神态-动作供给库',
  '十三、对话戏节奏律（回合制切镜 · 开口密度）',
])
// 单演员场才省略群像章节（多演员/演员未知时保留原样）。
const PLAN_SINGLE_ACTOR_OMISSIONS = Object.freeze(['七、人物群像管理'])

let ruleContextCache = new WeakMap()
function contextCacheOf(rules) {
  if (!rules || typeof rules !== 'object') return null
  let cache = ruleContextCache.get(rules)
  if (!cache) {
    cache = new Map()
    ruleContextCache.set(rules, cache)
  }
  return cache
}

// ctx（可选，仅计划层按场路由用）：
//   hasDialogue === false → 省略纯台词章节；singleActor === true → 省略群像章节；
//   缺省/未知字段一律按全量（与改造前逐字一致）。
export function storyboardRuleContext(rules, ctx = {}) {
  const context = ctx && typeof ctx === 'object' ? ctx : {}
  const omitDialogue = context.hasDialogue === false
  const omitGroup = context.singleActor === true
  const cache = contextCacheOf(rules)
  const cacheKey = `${omitDialogue ? 'nodlg' : 'dlg'}|${omitGroup ? 'solo' : 'multi'}`
  if (cache?.has(cacheKey)) return cache.get(cacheKey)
  const plan = strictReplaceAfterOmit(strictOmit(rules.storyboard, [
    ...PLAN_STATIC_OMISSIONS,
    ...(omitDialogue ? PLAN_NO_DIALOGUE_OMISSIONS : []),
    ...(omitGroup ? PLAN_SINGLE_ACTOR_OMISSIONS : []),
  ]), PLAN_LEGACY_REPLACEMENTS, rules.storyboard, omitDialogue || omitGroup)
  const decisionPlan = '【机位选型口径】本规则已剔除 E-ID 情绪锚点与核心组合锁死章节：机位与景别由计划层按剧情与景别阶梯直接选型，不按情绪编号反推或锁死组合。下文构图雷区白名单括号中的 E 编号仅作情境名称参考（如 E10=仪式威严），不作机位反推依据。\n\n'
    + strictOmit(rules.decision, DECISION_RETIRED_SECTIONS)
  // 光比、布光三件、轮廓光有源枚举、色温对冲的权威定义都在 visual-quality.md；
  // storyboard-rules 让模型服从它而模型此前看不到——计划层按 colorLighting/机位选色光需要这几章。
  const visualQualityPlan = [
    '一、光源动机铁律（出戏禁令之一：无源光）',
    '二、布光三件 · 光位四件 · 光型',
    '三、光比量化与曝光红线',
    '四、双色温冷暖对冲',
  ].map((title) => {
    const section = extractRuleSection(rules.visualQuality, title)
    if (!section) throw new Error(`[storyboardRuleContext] 缺少计划层色光规则章节：${title}`)
    return section
  }).join('\n\n')
  const result = { plan, visualQualityPlan, decisionPlan }
  cache?.set(cacheKey, result)
  return result
}

// ── 创作层规则块实验装配（2026-12-27）：A=baseline 默认逐字不变；B=creative-slim 可选实验臂 ──
// 只影响创作层规则块选择与创作打戏触发；不碰计划层规则、不改规则快照原文与 antiMorph 文本。
export const CREATIVE_RULE_VARIANT_BASELINE = ''
export const CREATIVE_RULE_VARIANT_SLIM = 'creative-slim'

export function normalizeCreativeRuleVariant(value) {
  return value === CREATIVE_RULE_VARIANT_SLIM ? CREATIVE_RULE_VARIANT_SLIM : CREATIVE_RULE_VARIANT_BASELINE
}

const ACTING_LISTEN_SECTION = '二、听与反应（★ 品质主判据，也是最容易丢的一段）'
const ACTING_PERFORM_SECTION = '五、镜级表演行（落 `shots.goal`，一行式四段）'
const ACTING_FIVE_PILLARS_SECTION = '一、五支柱（每个入画角色、每一场，五项齐全才立得住）'

export function creativeWritingRulesFromText(storyboardText) {
  const rawSection = extractRuleSection(storyboardText, '十七、画面内容约束')
  const legacyClause = '状态连续性按契约三分：**前态→worldStateIn、后态→worldStateOut（+finalFrame 英文复述）、变化过程→actionNote**；平台口径下三栏都必填（前态缺＝出片首帧无构图约束），且三者互斥——把后态写进画面描述（description）＝动作节拍在第一帧就已演完，整条变化消失。'
  if (rawSection && !rawSection.includes(legacyClause)) {
    throw new Error('[doubao] 规则快照第十七章状态栏旧口径未匹配，拒绝带病拼装创作规则')
  }
  const section = (rawSection ? rawSection.split(legacyClause).join(
    '**状态落法**：状态变化过程写进 actionNote（起身/坐下/拿放/递交等过程要写清，避免前后镜穿帮），最后一刻的画面写进 finalFrame；description 只写本镜第一帧正在进行的画面，不把动作演完后的状态提前写进 description。',
  ) : '').replace(/（\+finalFrame 英文复述）/g, '')
  if (!section) throw new Error('[doubao] 规则快照缺少「十七、画面内容约束」章节，无法保证创作规则注入')
  return section
}

export function actingPlanningRulesFromText(actingText) {
  const sections = [
    extractRuleSection(actingText, ACTING_FIVE_PILLARS_SECTION),
    extractRuleSection(actingText, ACTING_LISTEN_SECTION),
  ]
  if (sections.some((s) => !s)) throw new Error('[doubao] 规则快照缺少计划层表演章节（五支柱/听与反应），拒绝静默漏规则')
  return sections.join('\n\n')
}

export function actingExecutionRulesFromText(actingText) {
  const sections = [
    extractRuleSection(actingText, ACTING_LISTEN_SECTION),
    extractRuleSection(actingText, ACTING_PERFORM_SECTION),
  ]
  if (sections.some((s) => !s)) throw new Error('[doubao] 规则快照缺少创作层表演章节（听与反应/镜级表演行），拒绝静默漏规则')
  return sections.join('\n\n')
}

// 仅保留第二章「听与反应」；第五章「镜级表演行」是 shots.goal 写作格式，创作层不输出 goal。
function slimActingRules(actingText) {
  const section = extractRuleSection(actingText, ACTING_LISTEN_SECTION)
  if (!section) throw new Error(`[storyboardRuleContext] 缺少创作层表演章节：${ACTING_LISTEN_SECTION}`)
  return section
}

export function isPureEmptyShot(current = {}) {
  const characters = current?.characters
  const props = current?.propAssets
  return Array.isArray(characters) && characters.length === 0 && Array.isArray(props) && props.length === 0
}

export function selectCreativeRuleBlocks({
  writingRules = '', actingRules = '', antiMorphText = '', skillRules = null,
  variant = CREATIVE_RULE_VARIANT_BASELINE, current = {},
} = {}) {
  const normalized = normalizeCreativeRuleVariant(variant)
  if (normalized === CREATIVE_RULE_VARIANT_BASELINE) {
    return { writingRules, actingRules, antiMorphText, variant: CREATIVE_RULE_VARIANT_BASELINE }
  }
  if (isPureEmptyShot(current)) {
    return { writingRules, actingRules: '', antiMorphText: '', variant: CREATIVE_RULE_VARIANT_SLIM }
  }
  if (!skillRules?.acting) throw new Error('[storyboardRuleContext] creative-slim 缺少 acting 规则文本')
  return { writingRules, actingRules: slimActingRules(skillRules.acting), antiMorphText, variant: CREATIVE_RULE_VARIANT_SLIM }
}

// 与 doubao.js 既有模板拼接逐字一致的块包装：A 非空时拼接结果与原模板完全相同；B 省略时不留空标题。
export function creativePromptBlocks(blocks = {}) {
  const antiMorph = String(blocks?.antiMorphText || '')
  const writing = String(blocks?.writingRules || '')
  const acting = String(blocks?.actingRules || '')
  return {
    antiMorph: antiMorph ? `${antiMorph}\n` : '',
    writing,
    acting: acting ? `【表演执行规则（表演规则原文·逐条执行）】\n${acting}\n` : '',
  }
}

// 创作层打戏档决策：返回 mode（xuanhuan / real / general / ''），调用方只负责映射规则文本。
// A（baseline）完全沿用 doubao.js 原逻辑：combatSource = scriptSpan + visualIntent + purpose。
// B（creative-slim）纯减法隔离变量：沿用 A 的档位与是否注入为上限，只在本镜 scriptSpan/action 不具打斗信号时【移除】，
// 绝不新增 A 未注入的打戏块，也不改变命中镜的档位（避免档位字数差污染实验）。
export function resolveCreativeCombatDecision({
  variant = CREATIVE_RULE_VARIANT_BASELINE, current = {}, style = '',
} = {}) {
  const normalized = normalizeCreativeRuleVariant(variant)
  const combatSource = [current.scriptSpan, current.visualIntent, current.purpose].filter(Boolean).join('\n')
  const combatStyle = sceneCombatStyle(combatSource, style)
  const baseMode = combatStyle === 'xuanhuan' ? 'xuanhuan'
    : combatStyle === 'real' ? 'real'
      : sceneHasCombat(combatSource) ? 'general' : ''
  if (normalized === CREATIVE_RULE_VARIANT_BASELINE) {
    return { mode: baseMode, combatSource, shotCombat: Boolean(baseMode), variant: normalized }
  }
  const shotSource = [current?.scriptSpan, current?.actionIntent?.action].filter(Boolean).map(String).join('\n')
  const shotCombat = sceneHasCombat(shotSource) || classifyShotCombat({ description: shotSource, dialogue: current?.dialogue })
  const mode = shotCombat ? baseMode : ''
  return { mode, combatSource: shotSource, shotCombat, variant: normalized, baselineMode: baseMode }
}
