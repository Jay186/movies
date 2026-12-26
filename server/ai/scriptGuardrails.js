// 剧本侧量化护栏（2026-10-18）
//
// 病根：分镜侧有 70 个 QG 码逐条回执，剧本侧**零校验**——剧本写完/确认时只跑
// ensureStandardScript（格式与分场归一），内容问题一路裸奔到分镜，有些分镜阶段
// 根本判不了（分镜扫结构化 shots，剧本扫自由文本 script_content）。
//
// 只做「分镜侧判不了」的三条，台词判据（单句>24字/书面虚词/密度/开口次数/语速…
// 见 quantGuardrails）一律不在此重复实现（同一判据不写第二种）。
//
// 全部 WARN 级：只报不阻断（与分镜侧同款），不进修复重试循环。
// 锚点是场次号（剧本没有镜的概念），界面按场次归组展示。
import { splitScriptScenes, DIALOGUE_LINE_RE } from './scriptFormat.js'
import { sceneLocationOf as locationOf } from './scriptBlocks.js'
import { isMetaLabel } from './scriptMetaLabelDefaults.js'

// 对白行统一走 scriptFormat.DIALOGUE_LINE_RE（2026-10-27 单源化）：
// 认「」『』/弯引号/直引号与行业标准的无引号形，元信息行（场景：/人物：…）已排除。
// 地点判据走 scriptBlocks.sceneLocationOf（场景行优先，行业场标回退，2026-10-27 单源化）。

const dialoguesOf = (sceneText, metaLabels = []) => {
  const out = []
  for (const line of String(sceneText || '').split('\n')) {
    const m = line.match(DIALOGUE_LINE_RE)
    if (!m) continue
    const who = String(m[1] || '').trim()
    if (isMetaLabel(who, metaLabels)) continue
    const text = String(m[4] ?? m[5] ?? '').trim()
    if (!who || !text) continue
    out.push({ who, text, chars: text.replace(/[^\u4e00-\u9fa5]/g, '').length })
  }
  return out
}

const stdDev = (nums) => {
  if (nums.length < 2) return 0
  const mean = nums.reduce((a, b) => a + b, 0) / nums.length
  const varr = nums.reduce((a, b) => a + (b - mean) ** 2, 0) / nums.length
  return Math.sqrt(varr)
}

/**
 * 对剧本正文跑全部剧本侧护栏，返回 warnings 数组。
 * 每条：{ code, message, sceneNumber }（sceneNumber 为锚点，界面按场次归组）
 */
export function scriptGuardrailWarnings(script = '', options = {}) {
  const warnings = []
  const metaLabels = options.metaLabels || []
  const scenes = splitScriptScenes(script, metaLabels)
  if (!scenes.length) return warnings
  // 两个锚点：sceneNumber = 剧本里写着的场次号（展示用，如「场次 1」）；
  // sceneIndex = 第几个场次标记行（1-based，与前端 computeSceneRanges 的 num 同口径，
  // 定位用）。重号场景下两者会分叉（ep33 实测 7 行标记只写了 3 个号），
  // 只给 sceneNumber 会让界面把三条都挂在同一个「场次 1」上、定位不到具体行。
  const push = (code, message, sceneNumber = '', sceneIndex = 0) => {
    warnings.push({ code, message, sceneNumber: String(sceneNumber || ''), sceneIndex: Number(sceneIndex) || 0 })
  }

  // ── A 场次标记（episode:72 硬约束「场次X：标题」，号从 1 连续递增）──────────
  // ensureStandardScript 只在 status==='variant' 时重排场次号；全部 canonical 时
  // 走 'standard' 分支原样返回——「场次1、场次3、场次5」这种会被放过。
  //
  // 两条病必须分开判（2026-10-18 实测 ep33）：ep33 的剧本里同一场叠了三行标记
  //（「场次1：赖床」+「场次1：（标题待补）」+「场次 1 · 卧室 · 晨 · 13 秒」），
  // 解析出来是 1,1,1,2,2,3,3。若只报"号不连续"，提示会变成"把场次1改成2"——
  // **建议是错的**，真正该做的是删掉重复/残留的标记行。两种病两种修法。
  const seq = scenes.map((s) => Number(s.sceneNumber))
  // A1 重号：同一编号出现多次 = 标记行重复（多半是多次格式化叠加的残留）
  const dupCount = new Map()
  for (const n of seq) dupCount.set(n, (dupCount.get(n) || 0) + 1)
  const dups = [...dupCount.entries()].filter(([, c]) => c > 1).map(([n, c]) => `场次${n} 出现 ${c} 次`)
  if (dups.length) {
    push('SCRIPT_SCENE_MARKER_DUPLICATE',
      `场次标记行重复：${dups.join('、')}（共 ${seq.length} 行标记）——同一场只应有一行「场次N：标题」；多出来的多半是多次编辑/格式化叠加的残留行（如旧的「场次 N · 地点 · 时间」写法）。请删掉多余标记行，保留每场第一行`,
      String(seq[0] || 1), 1)
  }
  // A2 跳号：去重后按出现顺序排，仍不连续才是真的跳号
  const uniq = []
  seq.forEach((n, idx) => {
    if (!uniq.some((u) => u.n === n)) uniq.push({ n, idx: idx + 1 })
  })
  const gaps = []
  let gapIdx = 0
  uniq.forEach((u, i) => {
    if (u.n !== i + 1) {
      gaps.push(`场次${u.n}（应为 ${i + 1}）`)
      if (!gapIdx) gapIdx = u.idx
    }
  })
  if (gaps.length && !dups.length) {
    push('SCRIPT_SCENE_NUMBER_GAP',
      `场次号不连续：${gaps.join('、')}——场次号必须从 1 开始连续递增；下游按场次号建场景资产与分镜场次，跳号会让场次对不上（修改时保持已有编号，新场次接着往后编）`,
      String(uniq[0]?.n || 1), gapIdx || 1)
  }

  // ── B 场景地点词全剧逐字一致（episode:71 硬约束）────────────────────────────
  // 「旧仓库」永远写「旧仓库」，改名即资产断链（提取出的场景资产对不上）。
  // 判据用**单向包含**：A ⊂ B 且 A ≠ B 视为同一地点的两种写法。
  // 双向包含=完全相同（不报）；长度 <2 字不参与（「门」⊂「门口」这类太短，无意义）。
  const locs = []
  scenes.forEach((s, idx) => {
    const loc = locationOf(s.text)
    if (loc && loc.length >= 2) locs.push({ loc, sceneNumber: s.sceneNumber, sceneIndex: idx + 1 })
  })
  const seen = new Set()
  for (let i = 0; i < locs.length; i++) {
    for (let j = 0; j < locs.length; j++) {
      if (i === j) continue
      const a = locs[i].loc
      const b = locs[j].loc
      if (a === b) continue
      if (b.length < a.length || !b.includes(a)) continue
      const key = `${a}|${b}`
      if (seen.has(key)) continue
      seen.add(key)
      push('SCRIPT_LOCATION_WORD_DRIFT',
        `地点词写法不一致：「${a}」（场次${locs[i].sceneNumber}）与「${b}」（场次${locs[j].sceneNumber}）指同一处却写法不同——同一地点全剧必须逐字一致，否则场景资产会断链（一场一条资产、改名即新建）。请统一为其中一个写法`,
        String(locs[i].sceneNumber), locs[i].sceneIndex)
    }
  }

  // ── C 句长方差 / 等长句（dialogue:133 认症#1 + L149）────────────────────────
  // 同一角色台词句长标准差 <2 字 = 语境单一（机械化台词指纹）。
  // 门槛：≥5 句才判（Skill 原文「连续 5 句」；对话里同角色台词是分散的，
  // 按本集该角色全部台词统计更可行）；排除 ≤3 字短应答（「嗯」「好」天然等长，
  // 计入会把标准差压到阈值下，属误报源）。
  const byWho = new Map()
  scenes.forEach((s, idx) => {
    for (const d of dialoguesOf(s.text, metaLabels)) {
      if (d.chars <= 3) continue
      if (!byWho.has(d.who)) byWho.set(d.who, { lines: [], sceneNumber: s.sceneNumber, sceneIndex: idx + 1 })
      byWho.get(d.who).lines.push(d.chars)
    }
  })
  for (const [who, info] of byWho) {
    if (info.lines.length < 5) continue
    const sd = stdDev(info.lines)
    if (sd < 2) {
      push('SCRIPT_LINE_LENGTH_FLAT',
        `「${who}」的 ${info.lines.length} 句台词字数过于均匀（标准差 ${sd.toFixed(1)} 字 < 2，字数：${info.lines.join('/')}）——这是机械化台词的典型指纹（认症#1 等长句）：真人说话长短交错，长句后必接短句。请把其中几句拆短或并长，制造句长起伏`,
        String(info.sceneNumber), info.sceneIndex)
    }
  }

  return warnings
}
