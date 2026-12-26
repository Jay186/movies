// 画风 11 槽位（Skill style-bible/director-param-library.md 的机器可校验形态）
//
// 为什么需要它：平台的画风是一条中文八段式散文（渲染方式/线条/上色/光影/材质质感/
// 色彩基调/氛围气质/禁项），描述的是"怎么画"；Skill 的 11 槽位描述的是"怎么成像"
// （光比区间/色温/焦段/升格帧率/材质响应/特效语言），带**可解析的区间**。
// 散文无法机检"光比漂了没有"，区间可以——这是本模块存在的唯一理由。
//
// 边界（重要）：本模块只做**结构化 + 校验 + 生成块**，不负责把中文槽位注入英文出片
// 提示词。平台出片走 H3 英文六段，中文槽位直接拼进去会破坏英文稿；中英双写是下一层的事。
// 因此：slots 为空时，全链路行为与改造前完全一致。
//
// 零依赖叶子模块（可被 routes / ai 任意引用，不引 db / config，避免循环依赖）。

// 11 槽位。seg：8=风格层（全片统一，固定 9 行）；9=表演与动作层（3~5 行）；
// 0=接线单（不投喂，只在资产分配时参考）。
export const STYLE_SLOT_DEFS = Object.freeze([
  { key: 'imaging', label: '成像底层', seg: 8, range: false, maxLen: 42 },
  { key: 'physique', label: '形体与骨相', seg: 8, range: false, maxLen: 42 },
  { key: 'tone', label: '影调与光比', seg: 8, range: 'ratio', maxLen: 42 },
  { key: 'color', label: '色彩命题', seg: 8, range: 'any', maxLen: 42 },
  { key: 'atmosphere', label: '空气与介质', seg: 8, range: false, maxLen: 42 },
  { key: 'optics', label: '光学与镜头', seg: 8, range: 'mm', maxLen: 42 },
  { key: 'material', label: '材质响应', seg: 8, range: false, maxLen: 42 },
  { key: 'effects', label: '特效语言', seg: 8, range: false, maxLen: 42 },
  { key: 'ban', label: '针对性禁项', seg: 8, range: false, maxLen: 48 },
  { key: 'motion', label: '运动与节奏', seg: 9, range: false, maxLen: 42, multi: true },
  { key: 'reference', label: '参考图声明', seg: 0, range: false, maxLen: 120 },
])

const SLOT_BY_KEY = new Map(STYLE_SLOT_DEFS.map((d) => [d.key, d]))
const SEG8_DEFS = STYLE_SLOT_DEFS.filter((d) => d.seg === 8)
const SEG9_DEF = STYLE_SLOT_DEFS.find((d) => d.key === 'motion')

// 区间语法（Skill director-param-library ★区间语法）：`[min, max]` / `[低, 高]` / `[60%, 80%]`。
// 统一按"方括号内一个逗号、两侧非空、≤24 字符"判定；具体形态由 range 再细分。
const RANGE_RE = /\[[^[\]]{1,24},\s*[^[\]]{1,24}\]/g
const RATIO_RANGE_RE = /\[\s*\d+(?:\.\d+)?\s*:\s*\d+(?:\.\d+)?\s*,\s*\d+(?:\.\d+)?\s*:\s*\d+(?:\.\d+)?\s*\]/
const MM_RANGE_RE = /\[\s*\d+\s*mm\s*,\s*\d+\s*mm\s*\]/i

// R1 零人名（Skill 三条植入硬规则之首）：段 8/9 只写参数，不得出现导演/工作室/摄影师/影片名。
// 名单取自 Skill 74 卡与 style-lock-protocol 的家族代表，只收会被误写的常见项。
const CREATOR_NAMES = [
  '徐克', '王家卫', '路阳', '袁和平', '乌尔善', '张艺谋', '朴赞郁', '大卫·芬奇', '大卫芬奇',
  '罗杰·狄金斯', '黑泽明', '诺兰', '卡梅隆', '雷德利', '塔伦蒂诺', '昆汀', '库布里克',
  '维伦纽瓦', '杜琪峰', '韦斯·安德森', '高畑勋', '吕贝·贝松', '李安', '是枝裕和', '铃木敏郎',
  '刘镇伟', '王童', '李少红', '金炯柱', '索德伯格', '霍伊特', '荒木经惟', '侯孝贤', '李沧东',
  '帕索里尼', '北野武', '塔可夫斯基', '毕赣', '斯文·尼奎斯特', '大友克洋', 'MAPPA', '吉卜力',
  '新海诚', '押井守', '大卫·林奇',
]

// 规范化：接受对象（{KEY: '文本'} 或 {key: [...]}）或 JSON 字符串。
// 返回 { slots, error }：结构不合法直接给 error，不做静默容错（静默容错会让空槽位混过去）。
export function normalizeStyleSlots(input) {
  if (input === undefined || input === null || input === '') return { slots: null, error: '' }
  let raw = input
  if (typeof input === 'string') {
    try { raw = JSON.parse(input) } catch { return { slots: null, error: '槽位数据不是合法 JSON' } }
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { slots: null, error: '槽位数据必须是对象' }
  const slots = {}
  for (const def of STYLE_SLOT_DEFS) {
    const v = raw[def.key] ?? raw[def.label]
    if (def.multi) {
      const arr = Array.isArray(v) ? v : (v == null || v === '' ? [] : String(v).split('\n'))
      slots[def.key] = arr.map((s) => String(s || '').trim()).filter(Boolean)
    } else {
      slots[def.key] = String(v == null ? '' : v).trim()
    }
  }
  // P0-2 补（2026-10-23 复查）：保留 __ 前缀元数据键（styleLock.__defaults 标记哪些槽位是
  // AI 补的默认值，供 UI 高亮"建议复核"）——此前被剥掉，草稿落库即丢标记。
  for (const k of Object.keys(raw)) {
    if (k.startsWith('__') && !(k in slots)) slots[k] = raw[k]
  }
  return { slots, error: '' }
}

function charLen(s) {
  // 按字符计（中文 1 字 = 1），与 Skill 的"行宽 ≤42 字"同口径；不做全角/半角折算。
  return [...String(s || '')].length
}

function findCreatorName(text) {
  const hit = CREATOR_NAMES.find((n) => text.toLowerCase().includes(n.toLowerCase()))
  return hit || ''
}

// 校验：返回 { ok, errors[] }。errors 是给人看、给 LLM 改的可操作文案——
// 每条都要说清"哪一项、违反了哪条、怎么改"，不写"格式错误"这种无从下手的话。
export function validateStyleSlots(slots, { isDraft = false } = {}) {
  const errors = []
  if (!slots || typeof slots !== 'object') return { ok: false, errors: ['槽位数据为空'] }

  for (const def of SEG8_DEFS) {
    const text = String(slots[def.key] || '').trim()
    if (!text) {
      // P0-2（2026-10-23）：草稿态（is_draft=1）允许空槽位半成品入库，编译期空串自动跳过不破坏出片。
      if (!isDraft) {
        errors.push(`【${def.label}】未填写——段 8 的 9 个槽位是硬要求（Skill：行数固定 9 行，少一行整块风格就不成立）`)
      }
      continue
    }
    if (charLen(text) > def.maxLen) {
      errors.push(`【${def.label}】${charLen(text)} 字，超过 ${def.maxLen} 字上限——行越宽模型注意力越散；这是"${def.key === 'ban' ? '禁项' : '参数'}"行，请压到 ${def.maxLen} 字内（不要靠删禁项凑长度）`)
    }
    const name = findCreatorName(text)
    if (name) {
      errors.push(`【${def.label}】出现创作者名「${name}」——段 8/9 必须零人名（Skill 硬规则 R1）：名字对模型是弱信号，要展开成可渲染参数（光比/色温/焦段/帧率/材质）`)
    }
    if (def.range && !isDraft) {
      const ranges = text.match(RANGE_RE) || []
      if (!ranges.length) {
        errors.push(`【${def.label}】缺少可解析区间——请写成 [min, max] 形式（如 ${rangeHint(def.range)}）。Skill C23a：写"适度的光比"这类模糊中文，机检无法判定漂移`)
      } else if (def.range === 'ratio' && !RATIO_RANGE_RE.test(text)) {
        errors.push(`【${def.label}】区间形态不对——光比必须写成比例区间，如 [1:6, 1:10]（当前是 ${ranges[0]}）`)
      } else if (def.range === 'mm' && !MM_RANGE_RE.test(text)) {
        errors.push(`【${def.label}】区间形态不对——焦段必须带 mm，如 [21mm, 28mm]（当前是 ${ranges[0]}）`)
      }
    }
  }

  const seg9 = Array.isArray(slots[SEG9_DEF.key]) ? slots[SEG9_DEF.key] : []
  if (!isDraft && (seg9.length < 3 || seg9.length > 5)) {
    errors.push(`【${SEG9_DEF.label}】当前 ${seg9.length} 行，段 9 要求 3~5 行（Skill：打戏手感 / 节奏 / 全身景别这类各占一行）`)
  }
  for (const line of seg9) {
    if (charLen(line) > SEG9_DEF.maxLen) {
      errors.push(`【${SEG9_DEF.label}】有一行 ${charLen(line)} 字，超过 ${SEG9_DEF.maxLen} 字上限：「${String(line).slice(0, 18)}…」`)
      break
    }
    const name = findCreatorName(line)
    if (name) {
      errors.push(`【${SEG9_DEF.label}】出现创作者名「${name}」——段 9 同样零人名（R1）`)
      break
    }
  }

  return { ok: errors.length === 0, errors }
}

function rangeHint(kind) {
  if (kind === 'ratio') return '光比 [1:6, 1:10]'
  if (kind === 'mm') return '焦段 [21mm, 28mm]'
  return '饱和度 [中, 高] 或色温 [3200K, 5600K]'
}

// 生成投喂块：段 8 = 固定 9 行，段 9 = 3~5 行。
// 前缀用平台原有标记（【画风锁定】/【表演与动作】），不引入 Skill 的"段8/段9"术语——
// 术语只在文档层，投喂稿里写的是画面与参数。
export function buildStyleSlotBlock(slots) {
  if (!slots) return null
  const seg8 = SEG8_DEFS.map((d) => String(slots[d.key] || '').trim()).filter(Boolean)
  const seg9 = (Array.isArray(slots.motion) ? slots.motion : []).map((s) => String(s || '').trim()).filter(Boolean)
  const ref = String(slots.reference || '').trim()
  if (!seg8.length) return null
  return {
    seg8,
    seg9,
    // 参考图声明不进投喂（Skill：属素材接线单），单独给调用方
    reference: ref,
    text: [
      `【画风锁定】${seg8.join('；')}。`,
      seg9.length ? `【表演与动作】${seg9.join('；')}。` : '',
    ].filter(Boolean).join('\n'),
    lineCounts: { seg8: seg8.length, seg9: seg9.length },
  }
}

// 英文槽位块（2026-10-19 注入链）：输入是 slots_en_json 解析结果（{ seg8: [...], seg9: [...] }，
// 由 styleSlotsEn.js 翻译缓存），输出英文投喂文本。空输入返回空串 = 编译期跳过注入。
export function buildStyleSlotEnText(en) {
  const seg8 = (Array.isArray(en?.seg8) ? en.seg8 : []).map((s) => String(s || '').trim()).filter(Boolean)
  const seg9 = (Array.isArray(en?.seg9) ? en.seg9 : []).map((s) => String(s || '').trim()).filter(Boolean)
  if (!seg8.length) return ''
  return [`Style lock: ${seg8.join('; ')}`, seg9.length ? `Performance and motion: ${seg9.join('; ')}` : '']
    .filter(Boolean).join('. ') + '.'
}

// 供 /styles 接口回给前端：只暴露定义与校验结论，不暴露内部词表。
export function describeStyleSlots() {
  return STYLE_SLOT_DEFS.map((d) => ({ key: d.key, label: d.label, seg: d.seg, range: d.range || '', maxLen: d.maxLen, multi: d.multi === true }))
}

export { SLOT_BY_KEY }
