// 画风锁机检 C23 系列（§L3 · 2026-10-23）
//
// 零依赖叶子模块。
//
// 平台适配说明：skill 的 C23 判「八段式投喂稿的段8/段9」，平台走 H3 英文六段，
// 对应物是「画风预设的 11 槽位（slots_json）」。因此判据重映射为：
//   C23a 缺段8/9        → 项目绑了画风预设但 slots_json 空（画风锁白设，只剩散文锚）
//   C23b 区间越界        → 平台镜行极少写具体焦段/光比数值，本判据无落点（不实现，注明）
//   C23c 单镜特效 >3     → 单镜画面文本的并列特效词计数 >3（渲染负载超支）
//   C23d1 交付层零人名   → 已由 styleSlots.validateStyleSlots 在保存时覆盖（不重复实现）
//   C23d2 转译丢失       → slots 填了但参数维度 <4/9 或全无区间 → 只写「电影感」不算转译
//   C23e 题材越界        → 打斗镜 + 风格 combat_fit 为 ★0（需 director_styles.combat_fit 数据）
//   C23f 单镜超载        → 一镜 ≥2 全身人物 或 动作意图 >2
//
// 全部为「画风锁稿专属」= 天然触发式：只在项目绑了带槽位的画风锁时才判，现代无锁项目零误报。

// C23c 视觉特效词表（skill: 体积光/雾/尘/炫光/暗角/色散/焦散/流体/电弧…）
// 只收「渲染负载型」特效；"光""影"这类基础词不收（否则每镜都命中）。
const VFX_WORDS = [
  '体积光', '体积雾', '丁达尔', 'god ray', 'godray',
  '尘埃', '浮尘', '飞尘', '烟尘', '烟雾', '雾气', '薄雾', '浓雾',
  '炫光', '光斑', '光晕', '耀斑', 'lens flare', 'lensflare',
  '暗角', 'vignette', '色散', '色差', 'chromatic',
  '焦散', 'caustics', '流体', '流体烟雾', '液态金属',
  '电弧', '电光', '闪电', '粒子', '粒子流', '火花', '火星飞溅',
  '能量波', '能量场', '能量弧', '灵气', '灵光', '法相', '符箓光',
  '星芒', '辉光', 'bloom', '泛光',
  '折射', '全息', '光柱', '光带', '光带拉丝',
]

// C23f 动作意图词表（位移/换位/环境崩裂，skill f-B2）
// 只收「改变空间位置或状态」的动词；"看/说/想"这类不收（那是表演不是动作）。
const ACTION_INTENT_WORDS = [
  '走向', '走进', '走出', '走到', '跑向', '跑进', '跑出', '跑到',
  '冲向', '扑向', '飞向', '跃向', '退到', '退向', '撤到', '退后',
  '翻身', '转身', '翻越', '跳下', '跳上', '跃下', '攀上', '爬向',
  '推倒', '撞开', '踢翻', '掀翻', '砸碎', '打碎', '劈开', '斩断',
  '拔出', '抽出', '举起', '扔出', '抛出', '射出', '挥出',
  '崩塌', '塌陷', '碎裂', '炸开', '爆开', '倒塌', '倾覆',
]

// 全身人物语义（skill f-B1：一镜建立 ≥2 全身人物）
// 只认「全身/全景/远景 + 人物」同现；"半身/近景/特写"不算全身。
const FULL_BODY_WORDS = ['全身', '全景', '远景', '大远景', '全貌', '整体身形', 'full body', 'full-body', 'wide shot']

// 框选人物：@名字 或 角色名（调用方传名册）
function countCharactersInShot(text, roster = []) {
  const hits = new Set()
  // @名字（终止符与 storyboardContractValidator.BLOCKING_NAME_RE 同口径，2026-11-18 补 ·：
  // 「@布布·站姿」此前会把「布布·站姿」当角色名参与人数判定）
  for (const m of String(text).matchAll(/@([^\s，。,、；;：:·（）()【】[\]"]{1,12})/g)) {
    hits.add(m[1])
  }
  // 名册里的名字（无 @ 也算入画）
  for (const name of roster) {
    const n = String(name || '').trim()
    if (!n) continue
    if (String(text).includes(n)) hits.add(n)
  }
  return hits
}

// ── C23a：项目绑了画风预设但槽位空（画风锁未生效）──────────────────
// 入参：styleLabel（画风名）、slotsJson（该预设的 slots_json 原串）
// 返回：{ hit, message } | null
export function checkC23aSlotMissing(styleLabel, slotsJson) {
  const label = String(styleLabel || '').trim()
  if (!label) return null
  const raw = String(slotsJson || '').trim()
  let slots = null
  try { slots = raw ? JSON.parse(raw) : null } catch { slots = null }
  const filled = slots && typeof slots === 'object'
    ? Object.entries(slots).filter(([k, v]) => !String(k).startsWith('__') && String(v || '').trim()).length
    : 0
  if (filled > 0) return null
  return {
    hit: true,
    message: `本项目画风「${label}」没有 11 槽位结构化参数（只有散文描述）——画风锁无法机检"画风有没有漂"，出片时模型只能按散文自由发挥。建议：在画风页用「按导演风格锁」选一张导演卡生成槽位草稿，或手动填槽位（光比/焦段/材质/禁项这几项最关键）`,
  }
}

// ── C23c：单镜并列特效 >3（渲染负载超支）──────────────────────────
export function checkC23cVfxOverload(text) {
  const hay = String(text || '').toLowerCase()
  if (!hay.trim()) return null
  const hits = new Set()
  for (const w of VFX_WORDS) {
    if (hay.includes(w.toLowerCase())) hits.add(w)
  }
  if (hits.size <= 3) return null
  const list = [...hits]
  return {
    hit: true,
    count: hits.size,
    words: list,
    message: `本镜并列 ${hits.size} 种视觉特效（${list.slice(0, 6).join('、')}${list.length > 6 ? '…' : ''}）——超过 3 种渲染负载超支，模型会舍掉一部分或糊成一团。请保留最服务情绪的 2~3 种，其余删掉；雾与尘、光晕与星芒这类近义项择一`,
  }
}

// ── C23d2：转译丢失（slots 填了但维度不足）────────────────────────
// 判据降级（2026-10-23）：原判据"数值区间 + ≥5 特征词"与平台散文词数据形态错位，
// 74 卡 61 张误报（连主力卡张艺谋都 HIT）。降到只拦"严重转译丢失"：<2 槽位。
// 待 P0-2 画风锁 B 跑通、slots 含默认区间后，再视情收紧回"区间 + 技术维"口径。
// 同步单测 test/c23-unit.test.mjs 钉死此降级口径，防回滚。
const RANGE_RE = /[[［]\s*[^\]］]{1,24}\s*[,，]\s*[^\]］]{1,24}\s*[\]］]/
export function checkC23d2TranslationLoss(slots) {
  if (!slots || typeof slots !== 'object') return null
  const SEG8_KEYS = ['imaging', 'physique', 'tone', 'color', 'atmosphere', 'optics', 'material', 'effects', 'ban']
  const filled = SEG8_KEYS.filter((k) => String(slots[k] || '').trim())
  if (!filled.length) return null
  // 降级：只拦严重空（<2 槽位）。散文词卡有 4~9 槽但无区间——属平台正常数据形态，不报。
  if (filled.length < 2) {
    return {
      hit: true,
      message: `段 8 只填了 ${filled.length}/9 个槽位——转译几乎全部丢失，模型拿不到任何可执行参数会退回默认审美。请补齐参数维度（至少 imaging/tone/optics 三项）`,
    }
  }
  return null
}

// ── C23e：题材越界（打斗镜 + 风格打斗承载 ★0）────────────────────
// 依赖 director_styles.combat_fit（★0~★3）；无数据时返回 null（不猜）
export function checkC23eGenreMismatch(isCombatShot, combatFit) {
  if (!isCombatShot) return null
  const fit = String(combatFit || '').trim()
  if (!fit) return null // 无数据不判
  // ★0 / 0 / 不可用 / 禁止
  if (/★?\s*0|不可用|禁止|不适用/.test(fit)) {
    return {
      hit: true,
      message: `本镜是打戏，但当前画风的打斗承载为「${fit}」——判为题越界：该风格的打斗动作会被模型降级（打不出力量/容易糊）。建议换打斗承载 ★2 以上的风格，或把这场打戏拆成快速切镜减少动作复杂度`,
    }
  }
  return null
}

// ── C23f：单镜超载（≥2 全身人物 或 动作意图 >2）──────────────────
// 入参：text（画面文本）、roster（角色名册）
// 返回：{ hit, kind: 'f-B1'|'f-B2', message }
export function checkC23fShotOverload(text, roster = []) {
  const hay = String(text || '')
  if (!hay.trim()) return null
  const hits = []

  // f-B1：一镜建立 ≥2 全身人物
  const isFullBody = FULL_BODY_WORDS.some((w) => hay.toLowerCase().includes(w.toLowerCase()))
  if (isFullBody) {
    const chars = countCharactersInShot(hay, roster)
    if (chars.size >= 2) {
      hits.push({
        kind: 'f-B1',
        message: `本镜是全身/全景镜，却同时建立 ${chars.size} 个人物（${[...chars].slice(0, 4).join('、')}）——一镜建立 ≥2 个全身人物，模型会舍人/糊脸/比例崩。请拆成两个镜，或改成"一人全身 + 一人部分入画"`,
      })
    }
  }

  // f-B2：单镜动作意图 >2
  const acts = new Set()
  for (const w of ACTION_INTENT_WORDS) {
    if (hay.includes(w)) acts.add(w)
  }
  if (acts.size > 2) {
    hits.push({
      kind: 'f-B2',
      message: `本镜有 ${acts.size} 个动作意图（${[...acts].slice(0, 5).join('、')}${acts.size > 5 ? '…' : ''}）——单镜动作意图 >2（位移/换位/环境崩裂一并计入），10 秒内做不完 → 模型会把动作拍平或舍弃。请拆镜`,
    })
  }

  return hits.length ? { hit: true, items: hits } : null
}

// ── 汇总：C23 系列一次跑完（quantGuardrails 调用入口）───────────────
// 入参：{ styleLabel, slotsJson, presetSource, shots, roster, combatFit }
// 返回：[{ code, message, shotNumber }]
//
// 关键降噪设计（C 端平台口径）：
//   - C23a 只对 USER 自建画风报（SYSTEM 预设 170 个全是散文画风，属平台正常路径，报=全量噪声）
//   - C23d2 只对已填槽位的画风报（转译质量）
//   - C23c/C23f 逐镜判（渲染/表演物理限制，与画风锁无关，任何项目都该判）
//   - C23e 需 combatFit 数据，无数据不判
export function styleLockChecks({ styleLabel, slotsJson, presetSource, shots = [], roster = [], combatFit = '' } = {}) {
  const out = []
  const hasLock = String(slotsJson || '').trim() && String(slotsJson || '').trim() !== '{}'
  // C23a 只在"用户自建画风 + 无槽位"时判
  if (styleLabel && String(presetSource || '').toUpperCase() === 'USER') {
    const a = checkC23aSlotMissing(styleLabel, slotsJson)
    if (a?.hit) out.push({ code: 'C23a_SLOT_MISSING', message: a.message, shotNumber: '' })
  }
  // C23d2 只在有槽位时判（转译质量）
  if (hasLock) {
    let slots = null
    try { slots = JSON.parse(slotsJson) } catch { slots = null }
    const d2 = checkC23d2TranslationLoss(slots)
    if (d2?.hit) out.push({ code: 'C23d2_TRANSLATION_LOSS', message: d2.message, shotNumber: '' })
  }
  // C23c / C23e / C23f 逐镜
  for (const shot of shots) {
    const num = shot.shot_number || shot.shotNumber || ''
    const text = `${shot.description || ''} ${shot.final_frame || ''} ${shot.blocking || ''} ${shot.blocking_plan || ''}`
    // C23c 特效超载（任何项目都判，不依赖画风锁——这是渲染负载问题）
    const c = checkC23cVfxOverload(text)
    if (c?.hit) out.push({ code: 'C23c_VFX_OVERLOAD', message: c.message, shotNumber: num })
    // C23f 单镜超载（同上，渲染/表演物理限制，与画风锁无关）
    const f = checkC23fShotOverload(text, roster)
    if (f?.hit) {
      for (const item of f.items) out.push({ code: `C23${item.kind === 'f-B1' ? 'f_B1' : 'f_B2'}_OVERLOAD`, message: item.message, shotNumber: num })
    }
    // C23e 题材越界（依赖 combat_fit 数据，无数据不判）
    if (Number(shot.is_combat) === 1) {
      const e = checkC23eGenreMismatch(true, combatFit)
      if (e?.hit) out.push({ code: 'C23e_GENRE_MISMATCH', message: e.message, shotNumber: num })
    }
  }
  return out
}
