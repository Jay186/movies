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
    '- **节奏由事件时间计划承载**：单镜时长由 timingPlan 的事件依赖与真实所需时长排定；动作、台词、保持分事件登记，正文禁写 At 时间戳或秒数，不采用「镜长÷拍数 ≥2s」或「有台词动作归零」的旧口径。',
  ],
  [
    '- **finalFrame 光位锚（契约硬条款）**：每镜 finalFrame 末尾必须收稳定光位锚，**方向+色温缺一不可**——英文句式 "... light from frame left/right/above"（例：warm afternoon light from frame left）。跨镜光位漂移与末帧光照一致性靠本句锁定，缺任一项即违规；色温写法服从 visual-quality 色温体系（暖=golden/warm，冷=cool/blue，夜景=night/moonlight，日光=daylight/natural light）。',
    '- **finalFrame 光位锚（契约硬条款）**：每镜 finalFrame 末尾必须收稳定光位锚，**方向+色温缺一不可**——用中文写（例：暖光自画面左打来），不写英文句式；跨镜光位一致性靠本句锁定，色温基调与场景资产光位一致。',
  ],
  [
    '按**对话段**（非空镜段、非打斗段）计量，**15 秒 ≥6 次开口**（每次开口 = 一次说话人张嘴，含 OS 内心独白）。',
    '开口次数与节奏以剧本现有台词句数为事实源：不得为凑「15 秒 ≥6 次开口」增删台词或拆句；可在不改变台词的前提下调整切点与反应镜。',
  ],
  [
    '- **OS（内心独白）是零口型成本的台词来源**——不占口型同步、不占"谁在说话"的调度、可在任何镜行叠加。**对话段每 15 秒至少考虑 1 处 OS 补位**（角色内心吐槽/判断/纠错）。',
    '- **OS 只承接剧本原文**：只有剧本原文明确写出的内心独白才可标注为 OS/voiceover 使用，平台禁止为「补位」自行编造剧本中不存在的 OS 或内心吐槽台词。',
  ],
])

export function storyboardRuleContext(rules) {
  let plan = omitRuleSections(rules.storyboard, [
    '5.6 单技法镜行参考写法（5 套 · 参数按当次填）',
    '10.2 台词重音落点（重音字显性化 · 内部设计纪律）',
    '12.2 神态-动作供给库（按情绪取用 · 直接抄进镜行）',
    '十七、画面内容约束',
  ])
  for (const [oldText, newText] of PLAN_LEGACY_REPLACEMENTS) {
    if (plan.includes(oldText)) plan = plan.split(oldText).join(newText)
    else console.warn(`[storyboardRuleContext] 旧条款替换未匹配原文（请核对规则快照措辞）：${oldText.slice(0, 36)}…`)
  }
  // 光比、布光三件、轮廓光有源枚举、色温对冲的权威定义都在 visual-quality.md；
  // storyboard-rules 让模型服从它而模型此前看不到——计划层按 colorLighting/机位选色光需要这几章。
  const visualQualityPlan = [
    '一、光源动机铁律（出戏禁令之一：无源光）',
    '二、布光三件 · 光位四件 · 光型',
    '三、光比量化与曝光红线',
    '四、双色温冷暖对冲',
  ].map((title) => extractRuleSection(rules.visualQuality, title)).filter(Boolean).join('\n\n')
  return { plan, visualQualityPlan }
}
