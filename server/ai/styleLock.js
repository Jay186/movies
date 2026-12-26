// 画风锁转译引擎（L2·2026-10-23 重写版）
//
// 职责：把"选了哪张导演卡"转成"11 槽位参数草稿"。
// 数据源：director_styles.translatable_params（来自 skill director-style-catalog-74.md 的"可转译参数"列）。
//
// 边界：
// - 只生成槽位草稿（用户可在 CreateStyleDialog 微调），不强制覆盖已有槽位。
// - 转译只拆解参数化正文到 11 槽位，不调 LLM（纯规则拆分）。
// - 14 张主力卡的完整成品块属后续增量（数据已落表，等需要时再提取）。
//
// 零依赖叶子模块（同 eraAnchor.js / toneLexicon.js 定位）。

import { STYLE_SLOT_DEFS } from './styleSlots.js'

// 关键词 → 槽位映射表（精简版：每槽位只列最具区分度的核心词，避免冗长）
// 短语命中即归槽，已分配不重进别的槽（防止一句话同时进 tone 和 atmosphere）
const SLOT_KEYWORD_MAP = {
  imaging: [
    '手绘水彩', '水彩手绘', '水彩背景', '胶片颗粒', '粗颗粒', '厚涂', '三渲二',
    '赛璐璐', '平涂色块', '虚幻5', 'PBR', 'SSS', '次表面散射', '粗黑描边',
    '粗描边', '网点', '柔焦', '柔焦光晕', '淡曝光', '柔焦', '胶片青绿',
  ],
  physique: [
    '大画幅', '巨物', '巨景', '巨物压迫', '大体量', '巨物法相', '圆润造型',
    '7.5~8头身', '头身建模', '平面化', '图画性构图', '装饰性构成', '编辑设计感',
    '大画幅', 'IMAX', '半写实',
  ],
  tone: [
    '高反差', '低反差', '冷调', '暖调', '冷青', '冷蓝', '冷绿', '灰蓝调',
    '冷青调', '冷蓝主调', '冷暖分离', '冷暖极端', '低照度', '极低照度',
    '高对比', '低对比', '高光比', '低角度光', '逆光', '侧逆光', '逆光柔焦',
    '逆光沙尘', '逆光光晕', '硬光', '硬边光', '柔光', '柔光人像', '自然光',
    '自然侧光', '柔和日光', '光晕渗化', '体积雾', '丁达尔云雾', '丁达尔体积雾',
    '油灯', '烛光暖影', '篝火暖光', '暖金烛光', '暖金点光', '强轮廓硬光',
    '强轮廓', '光源动机', '象征用光', '色彩叙事', '明暗块面', '硬朗布光',
    '装饰布光', '弱光', '局部强光', '局部高光', '强色光源', '魔幻时刻',
    '黄昏', '暖色静谧', '低频构图', '尘雾弥漫', '火星余烬', '潮湿雾气',
    '潮湿', '湿冷雾气', '隧道霓虹', '霓虹光晕', '高饱和霓虹', '蓝紫幻光',
    '星芒', '光晕', '慢门拖影', '抽帧残影', '运动模糊', '自然运动模糊',
  ],
  color: [
    '高饱和', '低饱和', '极高饱和', '浓饱和', '高饱和天空', '高饱和霓虹',
    '暖黄交错', '暖黄室内', '冷蓝夜街', '粉彩', '粉彩低饱和', '粉彩色板',
    '土红', '骨白', '土色系', '金红', '褐', '靛青', '大红', '深红',
    '暖调柔光', '暖调', '暖光厚实', '暖金', '暖色', '暖黄', '冷青调',
    '蓝紫', '青绿赤金', '朱砂', '宣纸肌理', '枯笔飞白', '狂草墨韵',
    '织金玉石', '东方瑰丽', '淡雅彩', '淡雅', '中性色', '土色', '撞色',
    '复古类型色', '古典油画感', '油画笔触', '民艺纹样', '民间装饰纹样',
    '岩画兽纹', '兽纹', '民艺浓艳', '浓艳', '绸缎光泽', '绸缎浓艳',
    '平面插画', '美式漫画', '装饰性构成',
  ],
  atmosphere: [
    '体积雾', '丁达尔云雾', '丁达尔体积雾', '尘雾弥漫', '沙尘', '潮湿雾气',
    '雾气', '湿冷雾气', '潮湿', '隧道霓虹', '隧道', '浓云硬光', '云与风',
    '云与风的写实', '火星余烬', '雾', '体积光', '空气介质', '黄昏低角度光',
  ],
  optics: [
    '广角', '广角畸变', '广角低机位', '广角变形', '极低机位', '低机位',
    '低机位仰拍', '低角度', '极低机位仰拍', '极远景', '极远景平视',
    '远景长镜', '固定远景长镜', '长焦', '长焦压缩', '长焦静观', '长焦跟随',
    '中焦', '中焦对白', '中景为主', '中近景', '近景', '浅景深', '深景隔断',
    '前后景深隔断', '微距', '大画幅', 'IMAX', '平面化', '正面中轴', '正面对称',
    '中轴对称', '绝对对称', '精密对称', '对称构图', '对称帘幕', '静止构图',
    '固定机位', '固定长镜', '固定远景', '极简固定镜', '极简', '静止长拍',
    '舞台式布景', '横移', '极慢横移', '群像横移', '快速跳切', '快剪',
    '章节感', '章节字幕', '类型符号强化', '快节奏', '快速对话切换', '高速',
    '慢节奏', '极慢横移', '慢镜', '超长镜', '极长镜', '长镜', '长镜头连贯动势',
    '一镜调度', '一镜到底', '静止长拍', '长镜动势', '长镜', '手持', '手持贴身',
    '手持轻晃', '手持微晃', '激烈手持', '主观视角', '主观', '粗粝手持',
    '抓拍构图', '纪录感', '轻手持', '街拍感', '运动模糊', '自然运动模糊',
    '晃动', '颤动', '120fps', '升格', '升格慢镜', '慢门拖影', '抽帧残影',
    '骤停画格', '时间失速', '时间质感', '平视视角', '平视', '低机位跟拍',
    '前景遮挡', '窗框遮挡', '前景遮挡笑点', '广角低机位仰拍', '儿童视角低机位',
    '童年视角', '少女视角', '侵入式近距', '贴身手持', '贴脸手持', '狭窄空间',
    '逼仄空间', '幽闭空间', '大留白', '留白', '低机位仰拍', '低机位手持',
    '极低机位',
  ],
  material: [
    'PBR', 'SSS', '次表面散射', '丝绸金玉', 'PBR丝绸金玉', '战损甲胄',
    '高精PBR', '布料与皮甲质感', '皮甲质感', '布料质感', '兵器形制特写',
    '兵器形制', '硬表面反射', '金属机械', '冷金属机械', '精密结构', '材质微距',
    '材质质感', '织物与器物细节', '绸缎光泽', '绸缎浓艳', '装饰纹样', '民艺纹样',
    '民间装饰纹样', '岩画兽纹', '兽纹', '篝火暖光', '烛光暖影', '油灯',
    '暖金烛光', '暖金点光', '汗与尘', '汗', '尘', '火星余烬', '粒子流光剑气',
    '流光剑气', '流光', '剑气', '粒子', '宣纸肌理', '朱砂留白', '枯笔飞白',
    '狂草墨韵', '织金玉石', '巨物法相', '巨物法相奇观', '青绿赤金',
    '东方瑰丽神话', '瑰丽神话', '岩画兽纹',
  ],
  effects: [
    '120fps', '升格', '升格慢镜', '慢门拖影', '抽帧残影', '运动模糊',
    '自然运动模糊', '骤停画格', '时间失速', '时间质感', '光晕渗化', '光晕',
    '星芒', '幻光', '蓝紫幻光', '霓虹光晕', '霓虹', '强色光源', '强色光',
    '体积雾', '丁达尔云雾', '丁达尔体积雾', '火星余烬', '粒子',
    '粒子流光剑气', '流光剑气', '剑气', '流光', '装饰布光', '装饰性布光',
  ],
  motion: [
    '横移', '极慢横移', '群像横移', '快速跳切', '快剪', '快节奏',
    '快速对话切换', '章节感', '章节字幕', '慢节奏', '极慢横移', '慢镜',
    '长镜', '长镜头连贯动势', '一镜调度', '一镜到底', '静止长拍', '长镜动势',
    '手持', '手持贴身', '手持轻晃', '手持微晃', '激烈手持', '主观视角',
    '粗粝手持', '晃动', '颤动', '120fps', '升格', '升格慢镜', '抽帧',
    '骤停', '骤停画格', '慢门拖影', '跟拍', '跟随', '低机位跟拍', '抓拍',
    '纪录感', '街拍感', '运动模糊', '自然运动模糊',
  ],
}

// 把一张导演卡的"可转译参数"列拆成 11 槽位草稿
// 输入：translatableParams 字符串（以「 · 」「·」「；」「;」「，」「,」分隔）
// 输出：{ imaging, physique, tone, color, atmosphere, optics, material, effects, ban, motion: [...], reference }
export function translateDirectorCardToSlots(translatableParams) {
  const params = String(translatableParams || '').trim()
  if (!params) return null
  const phrases = params
    .split(/[·；;，,\n]/)
    .map((s) => s.trim())
    .filter(Boolean)

  // 初始化空草稿（motion 是数组槽位）
  const draft = {}
  for (const def of STYLE_SLOT_DEFS) {
    draft[def.key] = def.multi ? [] : ''
  }

  // 已分配的短语不再重复进别的槽位（避免一句话既属 tone 又属 atmosphere）
  const used = new Set()
  for (const phrase of phrases) {
    let assigned = false
    for (const slotKey of Object.keys(SLOT_KEYWORD_MAP)) {
      if (assigned) break
      const keywords = SLOT_KEYWORD_MAP[slotKey]
      const hitKey = keywords.find((k) => phrase.includes(k))
      if (!hitKey) continue
      const def = STYLE_SLOT_DEFS.find((d) => d.key === slotKey)
      if (def?.multi) {
        if (!draft[slotKey].includes(phrase)) draft[slotKey].push(phrase)
      } else {
        draft[slotKey] = draft[slotKey] ? `${draft[slotKey]}；${phrase}` : phrase
      }
      used.add(phrase)
      assigned = true
    }
  }

  // 未分配的短语进 imaging（兜底槽位，最长 42 字符）
  const unused = phrases.filter((p) => !used.has(p))
  if (unused.length) {
    draft.imaging = draft.imaging ? `${draft.imaging}；${unused.join('；')}` : unused.join('；')
  }

  // 草稿标注（UI 显示「AI 转译草稿·可改」）
  draft.__source = 'director-card-draft'

  // P0-2 B（2026-10-23）：补默认区间 + motion 3 行，让草稿能过 validateStyleSlots（或 is_draft 草稿态）。
  // 默认值只补缺失项（已填不动），__defaults 标记供 UI 高亮「AI 补的默认值·建议复核」，用户改后清标记。
  const ratioRe = /[[［]\s*[^\]］]{1,24}\s*[,，]\s*[^\]］]{1,24}\s*[\]］]/
  const mmRe = /\[\s*\d{1,3}\s*mm\s*,\s*\d{1,3}\s*mm\s*\]/
  const defaults = []
  if (!ratioRe.test(String(draft.tone || ''))) {
    draft.tone = `${draft.tone ? draft.tone + '；' : ''}光比 [1:3, 1:8]`
    defaults.push('tone')
  }
  if (!mmRe.test(String(draft.optics || ''))) {
    draft.optics = `${draft.optics ? draft.optics + '；' : ''}焦段 [24mm, 50mm]`
    defaults.push('optics')
  }
  const motionFallbacks = ['中速跟拍', '段落化剪辑', '动作节拍同步']
  while (Array.isArray(draft.motion) && draft.motion.length < 3) {
    draft.motion.push(motionFallbacks[draft.motion.length] || '节奏化切换')
  }
  // 复查补（2026-10-23）：motion 补行同样是 AI 默认值，一并标记（此前漏记——
  // 只补 motion 的卡 __defaults 整个缺失，UI 高亮不出来）。卡原生行恰含兜底词
  // 会误标一行"建议复核"——方向安全（宁可多提示复核，不可漏标让人直接信默认值）。
  if (draft.motion.some((l) => motionFallbacks.includes(l) || l === '节奏化切换')) {
    if (!defaults.includes('motion')) defaults.push('motion')
  }
  if (defaults.length) draft.__defaults = defaults
  return draft
}

// 给定一组候选卡 ID，返回带槽位草稿的完整卡信息
// 调用方传入 cards 数组（DB 行），本函数附加 slotsDraft
export function buildDirectorCardDrafts(cards) {
  return cards.map((c) => ({
    ...c,
    slotsDraft: translateDirectorCardToSlots(c.translatableParams || c.translatable_params || ''),
  }))
}

// 递进选单推荐（Step1~4）
// 输入：{ base?: archetype, technique?: [region,...], genre?: 'combat'|'drama'|'fantasy', limit?: 4 }
// 输出：{ candidates: [cards], recommendCard: card|null }
// 规则：按 archetype/region 过滤；打戏题材按 combat_fit 优先；limit 默认 4
export function recommendDirectorCards(allCards, opts = {}) {
  const { base, techniques = [], limit = 4 } = opts
  let pool = Array.isArray(allCards) ? [...allCards] : []
  if (base) pool = pool.filter((c) => (c.archetype || 'realist') === base)
  if (techniques.length) {
    pool = pool.filter((c) =>
      techniques.some((t) => (c.region || '').includes(t) || (c.oneLiner || '').includes(t)),
    )
  }
  // 落地度 A 优先（C 落到末位），同落地度按 sort_order
  const landingRank = { A: 0, B: 1, C: 2 }
  pool.sort((a, b) => {
    const ra = landingRank[a.aiLanding || a.ai_landing || 'A'] ?? 0
    const rb = landingRank[b.aiLanding || b.ai_landing || 'A'] ?? 0
    if (ra !== rb) return ra - rb
    return (a.sortOrder || a.sort_order || 0) - (b.sortOrder || b.sort_order || 0)
  })
  const candidates = pool.slice(0, limit)
  return {
    candidates,
    // 「按推荐走」= 选落地度 A 的第一张（B/C 给降级提示由 UI 处理）
    recommendCard: candidates.find((c) => (c.aiLanding || c.ai_landing) === 'A') || candidates[0] || null,
  }
}