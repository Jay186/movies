// 段级调度「绝对方位 ↔ 画面方位」映射唯一性判据（2026-10-23）
//
// 依据（SKILL 权威原文 references/blocking-direction.md）：
//   §1.2 硬规则 1 ——「绝对方位优先：能用"北/南/东/西 + 固定物"就不用"画面左/右"
//                    ——画面方位随镜头翻转，真实方位不会」
//   §1.2【人物初始位】——「逐人一行，禁"画面左右"代替真实方位」，写法是
//                    「@角色A：{北窗下·靠东墙} · 朝向{南·面朝室内} · 姿态{…}」
//
// 判据本体（一条纪律，不是两条）：
//   调度卡用**真实方位**写站位与朝向，镜行描述用**画面方位**写落点。这两套坐标之间存在
//   唯一映射：一个真实方位只能落在唯一画面侧。同一场次内相邻两段若画面侧布局没换
//   （机位没换、也没声明越轴），这套映射就必须沿用；同一方位在两段落到不同画面侧
//   = 有人把两套坐标改了一次却没换机位，出片时该方位上的人物/动作会镜像到另一侧。
//   实测病根 ep34（场 ss266，seg207→seg208）：
//     前段 seg207 落点「布布在一二正南方两步远处」+ 镜行「面朝画面右（南）」 ⇒ 南=画面右
//     后段 seg208 初始位「@一二 偏南 / @布布 偏北」+「向画面左（一二方向）推回」⇒ 南=画面左
//   同一个「南」在同一场的两段里两侧都占，根因是布布相对一二的南北关系在两段之间翻了个个。
//
// 「朝向 vs 站位」怎么分开（本条判据的关键，分开错了一位就误报）：
//   - **站位轨**：绝对方位词前面没有朝向/运动标记（偏南 / 南侧 / 东侧 / 位于布布西侧）；
//     画面侧前面也没有朝向标记（@一二：…画面左 / 布布在画面右侧 / 画面左（一二方向））。
//   - **朝向轨**：带朝向标记的（面朝南 / 朝向北 / 转向东侧 / 看向画面右）——它表达的是
//     "朝哪看"，不是"站在哪"。
//   两轨都进同一张「绝对方位→画面侧」映射表：因为**映射本身必须唯一**，不管这句话是
//   靠站位说出来的还是靠朝向说出来的（前段那条"南=画面右"正是朝向轨写出来的）。
//
// 作用域为什么是"同场相邻段"不是"段内"（实测结论，勿回滚）：
//   段内口径 15 段命中 2 条、误报 2 条（100%），两条都栽在**区域标签 vs 方向**上：
//   @一二「中央活动区偏南」是区域名（她在雨棚南半区），不是"从参照点往南"的方向——
//   她完全可以站在画面左而"南"这个方向指向画面右。区域标签与方向在段内无法机械区分，
//   段内判必误报；跨段比对的是同一套画面布局下的同一方位，可比且零误报。
//   证据留档：generated/_abs_side_probe.txt。
//
// 纪律：
//   - 零依赖叶子模块（与 eraAnchor.js / anchorTypes.js 同层）：不查库、不引 db、不引
//     validator，避免循环依赖；校验器与单测、探针共用同一份口径。
//   - 通用中文规则：只认「绝对方位词 / 画面侧词 / 朝向标记」三类语言事实，
//     不含任何具体角色名、剧名、场次硬编码——换一部剧照样成立。
//   - 不猜：没有调度卡（blockingPlan 空）不判；方位没落到画面侧上不判。
//   - 与 validator 既有 frameSideOf 的关系（刻意不合并，勿当重复实现随手合）：
//     frameSideOf 是「角色名后 40 字窗口内取该角色自己的侧位」，服务 FRAME_SIDE_FLIP 的
//     逐镜对位；本文件的 scanFrameSides 是「全文本扫描 + 朝向/站位分轨」，服务跨段
//     映射比对。两者粒度与用途不同，强行合并会改动已治理过的 FRAME_SIDE_FLIP 口径。
//     新增判据若只需要"某角色在某镜哪一侧"，应当复用 frameSideOf，不要在本文件另写一份。

// ── 绝对方位词 ───────────────────────────────────────────────────────────────
// 单字方位 + 复合方位（东南/东北/西南/西北）。"东西"是物件不是方位，跳过；
// 复合方位按整体记（"东南"≠"南"），避免把斜向方位拆成两个正交方位。
const ABS_DIR_CHARS = '东南西北'
const COMPOUND_DIRS = ['东南', '东北', '西南', '西北']
// 朝向/运动标记：出现在绝对方位或画面侧**之前**时，说明这是"朝哪看/往哪动"，
// 不是"站在哪"。站位轨必须排除它们，否则「站在画面左、面朝画面右」会被读成自相矛盾。
const FACING_MARKER_RE = /(?:朝向|面朝|面向|朝着|背朝|背对|转向|看向|望向|视线|侧身朝|朝|向)$/
// 小句分隔符：只按句读断。刻意**不**断在 · 与（）上——"面朝画面右（南）"、
// "雨棚下偏南·…·面朝画面右"都靠这两个符号把两套坐标写在同一个小句里。
const CLAUSE_SPLIT_RE = /[。；;\n，,]/

// 扫描文本里的绝对方位词 → [{ dir, index, facing }]
// facing=true 表示前面紧跟朝向/运动标记（朝向轨），false 表示站位轨。
export function scanAbsDirections(text) {
  const t = String(text || '')
  const out = []
  let i = 0
  while (i < t.length) {
    const ch = t[i]
    if (!ABS_DIR_CHARS.includes(ch)) { i += 1; continue }
    const two = t.slice(i, i + 2)
    if (COMPOUND_DIRS.includes(two)) {
      out.push({ dir: two, index: i, facing: isFacingMarked(t, i) })
      i += 2
      continue
    }
    // "东西"（物件）连写不算方位；"西"紧接在"东"后同理。
    if ((ch === '东' && t[i + 1] === '西') || (ch === '西' && t[i - 1] === '东')) { i += 1; continue }
    out.push({ dir: ch, index: i, facing: isFacingMarked(t, i) })
    i += 1
  }
  return out
}

function isFacingMarked(text, index) {
  const before = text.slice(Math.max(0, index - 4), index)
  return FACING_MARKER_RE.test(before)
}

// ── 画面侧词 ─────────────────────────────────────────────────────────────────
// 归一侧位：L / R / C。先判左右再判中央——"画面中央偏左"必须落 L，
// 不能被"画面中央"抢先判成 C（与 validator frameSideOf 同口径）。
const SIDE_LABEL = { L: '画面左', R: '画面右', C: '画面中央' }
const SIDE_RE = /画面(?:中央|中心)?\s*偏?\s*([左右])|画面中央|frame\s*(left|right)/gi

// 扫描文本里的画面侧 → [{ side:'L'|'R'|'C', index, raw, facing }]
export function scanFrameSides(text) {
  const t = String(text || '')
  const out = []
  const re = new RegExp(SIDE_RE.source, 'gi')
  let m
  while ((m = re.exec(t))) {
    let side = 'C'
    if (m[1] === '左' || (m[2] || '').toLowerCase() === 'left') side = 'L'
    else if (m[1] === '右' || (m[2] || '').toLowerCase() === 'right') side = 'R'
    out.push({ side, index: m.index, raw: m[0], facing: isFacingMarked(t, m.index) })
  }
  return out
}

// 画面侧 + 括号等价标注：「画面右（南）」「画面左侧（门方向）」。
// 括号里出现绝对方位 = 作者**显式**把两套坐标画了等号，置信度最高的一条绑定。
const SIDE_ANNOTATION_RE = /画面(?:中央|中心)?\s*偏?\s*([左右])(?:侧|边)?\s*[（(]([^）)]{1,12})[）)]/g

// 站位声明里的人名锚点：@人名（止于空格/标点/括号）。与 validator BLOCKING_NAME_RE 同形。
// 2026-11-06 同步补 · 与 。（validator 侧实证：· 不当终止符会把「布布·站姿」整串当角色名）。
const PLAN_NAME_RE = /@([^\s@（）()【】，、；;：:·。]+)/g

// 取【人物初始位】节（无该小节则退回全篇：老调度卡可能没写小节标题）。
// 导出（2026-11-01）：站位英文转写（shotEnglish.translateBlockingPlanEn）只转写本节——
// 节拍闭环/权力几何里的后续位移不是 0 秒站位，整卡喂进去会被折进位置句
//（seg337 实证：「布布挤进门内」被折成 "then moving past the threshold into the lion
// enclosure" 织进每个镜，固定机位自拍镜被喂进走位假动作）。
export function planSectionOf(plan, name) {
  const t = String(plan || '')
  const i = t.indexOf(name)
  if (i < 0) return ''
  const j = t.indexOf('【', i + name.length)
  return j > i ? t.slice(i, j) : t.slice(i)
}

// 解析「人物 → 该人物的站位绝对方位」：只收**站位轨**（无朝向/运动标记的方位词）。
// 窗口取该 @人名 到下一个 @人名 / 换行 / 分号，与 C17c(SEGMENT_BLOCKING_NO_ANCHOR) 同窗口口径。
export function parsePersonAbsPositions(planText) {
  const plan = String(planText || '')
  const section = planSectionOf(plan, '【人物初始位】') || plan
  const hits = [...section.matchAll(new RegExp(PLAN_NAME_RE.source, 'g'))]
  const map = new Map()
  hits.forEach((m, idx) => {
    const end = idx + 1 < hits.length ? hits[idx + 1].index : section.length
    let win = section.slice(m.index, end)
    const nl = win.indexOf('\n')
    if (nl >= 0) win = win.slice(0, nl)
    const semi = win.indexOf('；')
    if (semi >= 0) win = win.slice(0, semi)
    // 结构化朝向/姿态/身后括号整段剥除（2026-10-28 ep41 实证）：「朝向{北偏西·侧身朝镜头}」
    // 里的方位是朝向不是站位；「身后{南侧铁门}」是背景锚点不是站位——不剥会把同一人记成
    // 「东北西」多个互斥站位，跨段比对全成假冲突。
    win = win.replace(/朝向\{[^}]*\}/g, '').replace(/姿态\{[^}]*\}/g, '').replace(/身后\{[^}]*\}/g, '')
    const name = String(m[1] || '').trim()
    if (!name) return
    const dirs = new Set(scanAbsDirections(win).filter((d) => !d.facing).map((d) => d.dir))
    if (dirs.size) map.set(name, dirs)
  })
  return map
}

// 人名命中扫描（长名优先，避免短名把长名吃掉一半）
function scanNameHits(text, names) {
  const list = [...names].filter(Boolean).sort((a, b) => b.length - a.length)
  if (!list.length) return []
  const re = new RegExp(list.map(escapeRegExp).join('|'), 'g')
  const out = []
  let m
  while ((m = re.exec(text))) out.push({ name: m[0], index: m.index })
  return out
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// 人物 → 画面侧：把「该人物在画面哪一侧」钉下来，两条形态互补。
//   形态 A（人在前）：「@一二：雨棚下·画面左」「@布布在画面右侧」「布布=画面右侧前景」
//   形态 B（侧在前）：「画面左（一二方向）」「画面左侧的 @一二」「将画面左的 @一二 拢进怀里」
// 两条防误报硬门槛（实测调出来的）：
//   ① 形态 A 只认**无朝向标记**的画面侧，且要求侧位不紧贴人名之后（间距 0）——
//      「一二画面右侧两步远处」说的是"在一二的画面右侧"，是**别人**的位置；只取窗口内
//      第一个无朝向标记的侧位，窗口截到下一个 @ / 句号 / 分号，防止把下一句别人的侧位
//      记到前一个人头上。严守站位轨是防误报的关键：「@一二：雨棚下·画面左·面朝右」
//      若把"面朝右"也算她的侧位，就会凭空造出自相矛盾。
//   ② 形态 B（侧在前）反过来**不挑侧位自身的**朝向标记：「向画面左（一二方向）推回」
//      「画面左侧的 @一二」里，"画面X（Y方向）/画面X的Y"本身就是 Y 的**位置**声明
//      （往 Y 那边推 = Y 在那侧），前面的动词是推/拢/走，不是 Y 的朝向。
//      实测若在这里也挑朝向标记，ep34 的真实冲突会整条漏掉——该段正是靠
//      「向画面左（一二方向）」把"南"钉在画面左的。
//   ③ 但形态 B **要挑人名前面的**朝向标记：「面朝画面左（面向一二）」说的是布布朝画面左
//      看向一二，由它只能推出"一二在画面左"这个**弱**结论（隔着一次视线推断）。
//      这种弱结论可以拿来判"机位换没换"（布局比对），但不能拿来钉绝对方位——
//      实测把它并进方位绑定，ep35/seg210 会凭空多出一条「南=画面右」的假命中。
//      故本函数返回两份：strict（可钉方位）/ loose（只能比对布局）。
// @returns {{strict: Map, loose: Map}} 各为 人名 → {画面侧 → 命中原文片段}
export function collectPersonSides(text, names) {
  const t = String(text || '')
  const strict = new Map()
  const loose = new Map()
  const put = (target, name, side, evidence) => {
    if (!name || !side || side === 'C') return
    if (!target.has(name)) target.set(name, new Map())
    const m = target.get(name)
    if (!m.has(side)) m.set(side, evidence)
  }
  const push = (name, side, evidence, isStrict) => {
    put(loose, name, side, evidence)
    if (isStrict) put(strict, name, side, evidence)
  }
  const allSides = scanFrameSides(t)
  const positionSides = allSides.filter((s) => !s.facing)
  if (!allSides.length) return { strict, loose }
  // 形态 A（人在前 · 站位轨）→ strict
  for (const hit of scanNameHits(t, names)) {
    const from = hit.index + hit.name.length
    const raw = t.slice(from, from + 48)
    // 窗口右界：截到下一个 @ / 句号 / 分号 / 逗号——越过它就不是这个人的分句了
    const cut = raw.search(/[@；;。\n，,]/)
    const winEnd = from + (cut >= 0 ? cut : raw.length)
    // 侧位必须**整个落在**该人的分句窗口内，且不能紧贴人名（间距 0 = "在别人的画面X侧"）
    const first = positionSides.find((s) => s.index > from && s.index + s.raw.length <= winEnd)
    if (!first) continue
    push(hit.name, first.side, evidenceOf(t.slice(Math.max(0, hit.index), first.index + first.raw.length + 8)), true)
  }
  // 形态 B（侧在前）
  for (const s of allSides) {
    let win = t.slice(s.index, s.index + 16)
    // 窗口右界同样截到句读：「@布布在画面右侧，@一二在画面左侧」里"画面右"属于布布，
    // 越过逗号再抓到的一二是下一分句的人——不截就整条认错人（实测 seg208 命中就是这么来的）。
    const cut = win.search(/[；;。\n，,]/)
    if (cut >= 0) win = win.slice(0, cut)
    const hits = scanNameHits(win, names)
    if (!hits.length) continue
    // 取窗口里最靠前的人名；若人名就贴在侧位词前面（「一二画面右侧」）由形态 A 的①挡掉
    const hit = hits.sort((a, b) => a.index - b.index)[0]
    if (hit.index <= 1) continue
    const evidence = evidenceOf(t.slice(s.index, s.index + Math.max(win.length, hit.index + hit.name.length)))
    // 人名前带朝向标记 = 该人是"被看向/被朝向"的目标（门槛③）→ 只进 loose
    const isGazeTarget = isFacingMarked(win, hit.index)
    push(hit.name, s.side, evidence, !isGazeTarget)
  }
  return { strict, loose }
}

function splitClauses(text) {
  return String(text || '').split(CLAUSE_SPLIT_RE).map((s) => s.trim()).filter(Boolean)
}

const evidenceOf = (s) => String(s || '').trim().slice(0, 60)

// ── 单段绑定采集 ─────────────────────────────────────────────────────────────
// 把一段里「绝对方位 → 画面侧」的绑定全捞出来，供跨段比对消费。
// 段内**不做**冲突判定——实测（见 generated/_abs_side_probe.txt）：段内口径 15 段命中 2 条
// 全是误报，两条都栽在「区域标签 vs 方向」上：@一二「中央活动区偏南」是**区域名**
// （她在雨棚的南半区），不是"从参照点往南"的方向——她完全可以站在画面左而"南"这个
// 方向指向画面右。区域标签与方向在段内无法机械区分，段内判必误报，故只在跨段比对上用。
//
// @param {object}   input
// @param {string}   input.blockingPlan  段级调度卡原文；空 → 空绑定（该段不参与比对）
// @param {string[]} input.shotTexts     段内各镜文本（description/action_note/world_state_in/out）
// @returns {{ absBindings: Map<string, Map<'L'|'R', string>>,
//             personSides: Map<string, Map<'L'|'R', string>>, empty: boolean }}
export function collectSegmentBindings({ blockingPlan = '', shotTexts = [] } = {}) {
  const plan = String(blockingPlan || '')
  const empty = { absBindings: new Map(), personSides: new Map(), empty: true }
  // 没调度卡不判：绝对方位的源头（【人物初始位】）不在场，无从比对，猜了就是误报。
  if (!plan.trim()) return empty
  const personAbs = parsePersonAbsPositions(plan)
  const units = [plan, ...shotTexts.map((t) => String(t || ''))].filter(Boolean)

  // abs -> Map(side -> 证据原文)
  const bindings = new Map()
  const bind = (abs, side, evidence) => {
    if (!abs || !side || side === 'C') return
    if (!bindings.has(abs)) bindings.set(abs, new Map())
    const m = bindings.get(abs)
    if (!m.has(side)) m.set(side, evidence)
  }
  // 人物 → 画面侧（跨段"机位换没换"的比对依据）
  const personSides = new Map()
  const mergePerson = (name, side, evidence) => {
    if (!name || !side || side === 'C') return
    if (!personSides.has(name)) personSides.set(name, new Map())
    const m = personSides.get(name)
    if (!m.has(side)) m.set(side, evidence)
  }

  for (const text of units) {
    if (!text) continue
    // ① 括号等价标注：画面X（…绝对方位…）——两套坐标显式画等号
    const annRe = new RegExp(SIDE_ANNOTATION_RE.source, 'g')
    for (const m of text.matchAll(annRe)) {
      const side = m[1] === '左' ? 'L' : 'R'
      for (const d of scanAbsDirections(m[2] || '')) bind(d.dir, side, evidenceOf(m[0]))
    }
    // ② 小句共现：同一小句里既有绝对方位又有（站位轨的）画面侧
    // 绝对方位同样只收站位轨（2026-10-28）：「画面右·面朝北」说的是朝北看，不绑定 北=画面右。
    for (const clause of splitClauses(text)) {
      const dirs = scanAbsDirections(clause).filter((d) => !d.facing)
      if (!dirs.length) continue
      const sides = scanFrameSides(clause).filter((s) => !s.facing && s.side !== 'C')
      if (!sides.length) continue
      for (const d of dirs) for (const s of sides) bind(d.dir, s.side, evidenceOf(clause))
    }
    // ③ 人物中介（站位轨）：人物站位绝对方位 × 该人物的站位画面侧
    if (personAbs.size) {
      // 必须传数组：Map.keys() 是迭代器，被消费一次后 collectPersonSides 里第二处
      // [...names] 会拿到空表——形态 B 整条静默失效（不报错，最难查的一类 bug）。
      const names = [...personAbs.keys()]
      const localSides = collectPersonSides(text, names)
      // 布局比对用 loose（含"被看向"推断：布布面朝画面左看向一二 ⇒ 一二在画面左）
      for (const [name, sideMap] of localSides.loose) for (const [side, evidence] of sideMap) {
        mergePerson(name, side, evidence)
      }
      // 钉绝对方位只用 strict（位置直陈，不含隔一次视线的推断）
      for (const [name, dirs] of personAbs) {
        const sides = localSides.strict.get(name)
        if (!sides) continue
        for (const d of dirs) for (const [s, evidence] of sides) {
          // 证据带上真实原文片段：告警要能让用户一眼看出是哪一句把方位钉在这一侧的
          // （侧位标签由告警文案统一加，这里不重复，避免出现"画面左：…画面左…"的绕口写法）
          bind(d, s, evidenceOf(`@${name}（站位${[...dirs].join('')}）：${evidence}`))
        }
      }
    }
  }
  return { absBindings: bindings, personSides, empty: false }
}

// ── 跨段比对（同场相邻段）───────────────────────────────────────────────────
// 判据：同一场次内，相邻两段若**画面侧布局没换**（同一角色在两段落在同一画面侧），
// 那么「绝对方位 → 画面侧」这套映射在两段之间必须一致；同一方位在两段落到不同画面侧
// = 两套坐标被改了一次而没有换机位，出片时该方位上的人物/动作会镜像。
//
// 为什么是跨段不是段内：段内无法区分"区域标签"与"方向"（见 collectSegmentBindings 头注），
// 而跨段比对的是**同一套画面布局下的同一方位**，可比且不会误伤。
// 为什么加"布局没换"门禁：换了机位（或显式越轴）本来就该重画映射，那种情况报了就是误报
// ——这正是"跨段（换了机位）不误报"的落点。
const AXIS_CROSS_RE = /越轴|轴线翻转|换机位|反打换边/

// 两段画面侧布局是否一致：至少 1 名共有角色，且共有角色在两段落到同一侧。
// 任一共有角色换了边 → 判为"换了机位"，本条不报（越轴由 FRAME_SIDE_FLIP 负责）。
export function sameFrameLayout(a = new Map(), b = new Map()) {
  let shared = 0
  for (const [name, sidesA] of a) {
    const sidesB = b.get(name)
    if (!sidesB) continue
    const inter = [...sidesA.keys()].filter((s) => sidesB.has(s))
    if (!inter.length) return false
    shared += 1
  }
  return shared > 0
}

// @param {{absBindings:Map, personSides:Map, empty:boolean}} prev
// @param {{absBindings:Map, personSides:Map, empty:boolean}} cur
// @param {string} prevPlan  前段调度卡（越轴声明豁免用）
// @param {string} curPlan   后段调度卡
// @returns {Array<{abs:string, prevSide:string, curSide:string, prevEvidence:string, curEvidence:string}>}
export function findBlockingAbsSideConflicts({ prev, cur, prevPlan = '', curPlan = '' } = {}) {
  const a = prev?.absBindings
  const b = cur?.absBindings
  if (!a || !b) return []
  // 没调度卡的段不参与（没绝对方位源头，无映射可比）
  if (prev?.empty || cur?.empty) return []
  // 显式越轴/换机位：映射本来就该重画，不报
  if (AXIS_CROSS_RE.test(String(prevPlan || '')) || AXIS_CROSS_RE.test(String(curPlan || ''))) return []
  // 画面侧布局换了（机位换了）→ 不报
  if (!sameFrameLayout(prev?.personSides, cur?.personSides)) return []

  const out = []
  for (const [abs, sideMapA] of a) {
    const sideMapB = b.get(abs)
    if (!sideMapB) continue
    for (const [sideA, evA] of sideMapA) {
      for (const [sideB, evB] of sideMapB) {
        if (sideA === sideB) continue
        if (sideA === 'C' || sideB === 'C') continue
        out.push({ abs, prevSide: sideA, curSide: sideB, prevEvidence: evA, curEvidence: evB })
      }
    }
  }
  return out.sort((x, y) => x.abs.localeCompare(y.abs))
}

// 校验器用的文案拼装（单一事实源：判据与文案不许各写一份）
export function blockingAbsSideConflictMessage(conflict) {
  const { abs, prevSide, curSide, prevEvidence, curEvidence } = conflict
  return `绝对方位「${abs}」在本场相邻两段被写到了不同画面侧——前段把它写成${SIDE_LABEL[prevSide]}（原文：${prevEvidence || '—'}），后段写成${SIDE_LABEL[curSide]}（原文：${curEvidence || '—'}）。两段的人物画面侧布局一致（机位没换、也没声明越轴），而真实方位（北/南/东/西 + 固定物）不随镜头翻转、画面方位会（blocking-direction §1.2 硬规则 1），所以同一个方位只能落在唯一画面侧；两段的写法必有一处错，出片时该方位上的人物/动作会镜像到另一侧。修法：二者择一——把其中一段的绝对方位改成与另一段一致，或在本段显式声明「越轴/换机位」并给出理由`
}

// ── 段级绝对方位朝向 ↔ 镜级视角面一致性（2026-10-26）────────────────────────
// 段级调度卡按 Skill 用「北/南/东/西」写朝向，镜级 worldStateIn 用「面朝/背对镜头」。
// 两套写法都合法，但必须描述同一物理朝向。坐标系明确写了「X=…机位…」时可确定换算；
// 未写机位、侧对、面朝某人等情况一律跳过，不猜（与上方跨段判据同纪律）。
const OPPOSITE_ABS_DIR = {
  北: '南', 南: '北', 东: '西', 西: '东',
  东南: '西北', 西北: '东南', 东北: '西南', 西南: '东北',
}
const FRONT_VIEW_RE = /面朝镜头|面对镜头|正对镜头|朝向镜头|面向镜头|朝镜头方向/
const BACK_VIEW_RE = /背对镜头|背朝镜头|背向镜头|背对机位|面朝画面深处|朝画面深处|面朝纵深|朝纵深/

// 导出（2026-11-01 seg337 实证）：坐标系没声明机位时，本文件两条换算判据
// （段级朝向↔镜级进镜态、画内台词说话人背对）整体静默跳过——缺失本身必须可见，
// 校验器据它发 BLOCKING_CAMERA_ANCHOR_MISSING，而不是让用户以为机检在跑。
export function cameraDirectionOf(planText) {
  const section = planSectionOf(planText, '【场景坐标系】') || String(planText || '')
  // 机位锚判据（2026-11-01 修邻句误绑，seg337 干跑实证）：机位方向与其「X=」绑定
  // 可以被逗号隔开——契约示例本身就是「南=来路，也是本段机位所在」。旧正则
  // /X=([^；;。\n]*机位…)/ 的值段不排除逗号，会跨逗号命中**最靠前**的方位：
  // 「北=铁栏门…，南=游客来路，也是本段机位所在」被判成机位在北，换算方向整错
  // （比静默跳过更糟：判据自信地算反）。改为按子句解析：含机位的子句里直接给出
  // 方位（如「机位在南侧」）就用它；否则向前找**最近**的一个「X=」绑定——
  // 「也是」承接的是前一句的主语，中间不许越过另一个 X=。
  // 2026-11-12 镜 2183 再实证两处残余缝（同一段两行都写机位声明时方向整反）：
  //   ① findIndex 找「第一个含机位的子句」，会被方位基从句抢跑——
  //     「方位基：北 = 床头主墙 / 南 = 床尾方向，也是本段机位所在 / 西 = …」按逗号
  //     拆句后「也是本段机位所在 / 西 = …」先于「机位锚：」标签行命中，标签行轮不到被查；
  //   ② 回溯取绑定用 match 从左扫取第一个——承接子句「北 = 床头主墙 / 南 = 床尾方向」
  //     里有两个绑定，「也是」承接的是紧邻其前的「南」，取「北」换算方向整反：
  //     首镜正确的画面侧被判成整段镜像（BLOCKING_FRAME_SIDE_MIRROR 误报），
  //     修复指引还会教用户把对的改错。
  // 修法：显式「机位锚：X=」标签全局优先（先于一切推断）；回溯取同子句**最后一个**
  // 绑定（最贴近机位从句的主语）。
  const clauses = section.split(/[，。；;、\n]/).map((s) => s.trim()).filter(Boolean)
  const DIR_RE = /东南|东北|西南|西北|东|南|西|北/g
  const dirAt = (text) => {
    const dirs = [...text.matchAll(DIR_RE)].map((m) => m[0])
    // 「东西」连写是物件不是方位（与 scanAbsDirections 同口径），成对剔除
    const filtered = dirs.filter((d, i) => !(d === '东' && dirs[i + 1] === '西') && !(d === '西' && dirs[i - 1] === '东'))
    return new Set(filtered).size === 1 ? filtered[0] : ''
  }
  // 显式标签是机位方向的唯一事实源声明：全局扫描、先于 dirAt/回溯，不被含机位字样的
  // 从句抢跑。命中标签的子句必然含「机位」，故不影响无机位声明段的静默跳过语义。
  for (const c of clauses) {
    const labeled = c.match(/机位(?:锚)?\s*[:：]?\s*(东南|东北|西南|西北|东|南|西|北)\s*[=＝]/)
    if (labeled) return labeled[1]
  }
  const idx = clauses.findIndex((c) => c.includes('机位'))
  if (idx < 0) return ''
  const sameClause = dirAt(clauses[idx])
  if (sameClause) return sameClause
  for (let k = idx - 1; k >= 0; k -= 1) {
    const ms = [...clauses[k].matchAll(/(东南|东北|西南|西北|东|南|西|北)\s*[=＝]/g)]
    if (ms.length) return ms[ms.length - 1][1]
  }
  return ''
}

function relationFromAbs(dir, cameraDir) {
  if (!dir || !cameraDir) return ''
  if (dir === cameraDir) return 'front'
  if (OPPOSITE_ABS_DIR[dir] === cameraDir) return 'back'
  return ''
}

function relationFromViewText(text) {
  const t = String(text || '')
  if (BACK_VIEW_RE.test(t)) return 'back'
  if (FRONT_VIEW_RE.test(t)) return 'front'
  return ''
}

// @param {{blockingPlan:string, shots:Array<object>}} input
// shots 支持 shotNumber / worldStateIn / world_state_in。
// @returns 同一角色段级与镜级朝向相反的冲突；只返回可确定的前/背关系，侧对不判。
export function findBlockingWsiFacingConflicts({ blockingPlan = '', shots = [] } = {}) {
  const plan = String(blockingPlan || '')
  if (!plan.trim()) return []
  const cameraDir = cameraDirectionOf(plan)
  const section = planSectionOf(plan, '【人物初始位】') || plan
  const hits = [...section.matchAll(new RegExp(PLAN_NAME_RE.source, 'g'))]
  const declared = []
  hits.forEach((m, idx) => {
    const end = idx + 1 < hits.length ? hits[idx + 1].index : section.length
    const win = section.slice(m.index, end)
    const facing = win.match(/朝向\s*[{(【]([^})】]+)[})】]/)
    if (!facing) return
    const text = facing[1]
    const direct = relationFromViewText(text)
    const dir = scanAbsDirections(text)[0]?.dir || ''
    const relation = direct || relationFromAbs(dir, cameraDir)
    if (relation) declared.push({ name: String(m[1] || '').trim(), relation, evidence: text.trim().slice(0, 60) })
  })
  if (!declared.length) return []

  const out = []
  for (const shot of shots) {
    const wsi = String(shot.worldStateIn ?? shot.world_state_in ?? '')
    if (!wsi.trim()) continue
    for (const d of declared) {
      if (!d.name) continue
      const nameRe = new RegExp(`@${escapeRegExp(d.name)}(?=[\\s@（）()【】，、；;：:]|$)`)
      const match = nameRe.exec(wsi)
      if (!match) continue
      const rest = wsi.slice(match.index)
      const nextAt = rest.indexOf('@', 1)
      const entry = rest.slice(0, nextAt >= 0 ? nextAt : rest.length)
      const actual = relationFromViewText(entry)
      if (!actual || actual === d.relation) continue
      out.push({
        name: d.name, expected: d.relation, actual, shot,
        cameraDir, blockingEvidence: d.evidence, wsiEvidence: entry.trim().slice(0, 80),
      })
    }
  }
  return out
}

export function blockingWsiFacingConflictMessage(c) {
  const viewLabel = (v) => (v === 'front' ? '面朝镜头' : '背对镜头')
  return `段级站位与镜 ${c.shot?.shotNumber || c.shot?.shot_number || '?'} 进镜态对「${c.name}」的朝向相互矛盾：段级「${c.blockingEvidence}」按坐标系机位在「${c.cameraDir}」换算为${viewLabel(c.expected)}，镜级却写成${viewLabel(c.actual)}（${c.wsiEvidence}）。两处必须描述同一物理朝向，否则模型只能自行选边，可能选成背对导致脸和口型不可见；请统一段级朝向或镜级进镜态，机位变化时同步更新坐标系`
}

// ── 段级机位锚 × 镜级画内台词说话人背对（2026-11-01，seg337 实证补口）────────
// 镜级 DIALOGUE_FACE_UNREADABLE 只认镜头相对措辞（背对镜头/朝画面深处/朝纵深）；
// 调度纪律偏好的绝对方位写法（朝向{北·面向门内}、进镜态「面朝北」）对它不可见。
// 绝对方位要换算成"是否背对机位"必须依赖【场景坐标系】声明的机位方向：机位在 X 侧、
// 说话人面朝相反方位 = 背对机位，脸与口型不可读。
// 与 findBlockingWsiFacingConflicts 的分工：那边管「段级 vs 镜级朝向互相矛盾」；
// 这边管「镜级朝向本身让画内台词不可演」——seg337 段级镜级都写「面朝北」，零矛盾，
// 但一二的惊呼台词只剩后脑勺，正是那边判不到的盲区。
// 输入 shots 由校验器预处理为 { shot, wsi, speakers }（speakers = 画内台词说话人名，
// 已滤 offscreen/voiceover 并豁免过肩机位）——本模块保持零依赖，不碰 dialogue 解析。
// 只补绝对方位轨：说话人条目本身命中镜头相对措辞（relationFromViewText 非空）时交回
// 镜级判据，这里跳过——同一镜头同一人最多一条报警，两条判据互斥不重复。
// 侧对不判（与段级判据同纪律）：绝对方位与机位方向垂直时换算不出前/背，猜了必误报。
export function findBlockingSpeakerBackConflicts({ blockingPlan = '', shots = [] } = {}) {
  const cameraDir = cameraDirectionOf(blockingPlan)
  if (!cameraDir) return []
  const out = []
  for (const item of shots) {
    const wsi = String(item?.wsi ?? '').trim()
    const speakers = Array.isArray(item?.speakers) ? item.speakers : []
    if (!wsi || !speakers.length) continue
    const entries = wsi.split(/[；;]/).map((s) => s.trim()).filter(Boolean)
    for (const name of speakers) {
      const entry = entries.find(
        (e) => new RegExp(`^${escapeRegExp(name)}(?:[：:·\\s]|$)`).test(e.replace(/^@/, '')),
      )
      if (!entry) continue
      if (relationFromViewText(entry)) continue
      const absFacing = scanAbsDirections(entry).filter((d) => d.facing)
      const relation = absFacing.map((d) => relationFromAbs(d.dir, cameraDir)).find(Boolean)
      if (relation !== 'back') continue
      out.push({
        name: String(name),
        shot: item.shot,
        cameraDir,
        wsiEvidence: entry.trim().slice(0, 80),
      })
    }
  }
  return out
}

export function blockingSpeakerBackConflictMessage(c) {
  return `镜 ${c.shot?.shotNumber || c.shot?.shot_number || '?'}：${c.name} 在本镜有画内台词，而段级坐标系声明机位在「${c.cameraDir}」侧，其进镜态却面朝相反方位（${c.wsiEvidence}）——按坐标系换算即背对机位，脸与嘴读不到，口型与表情无法呈现；出片模型只能自行把人转向镜头或干脆渲染背影（seg337 实测：惊呼台词整段背影收场）。修法三选一：把该角色进镜态/动作改为面向镜头系（转身拍点写进 actionNote）；把这句台词标 offscreen/画外音；把台词挪到面向镜头的镜`
}

// ── 人物相互朝向一致性（2026-11-02，出片前连续性治理）────────────────────────
// 已有 blockingWsiFacingConflicts 只判「段级坐标系 vs 镜级朝向」是否一致，并刻意跳过
// 「面朝某人」；因此无法发现「A/B 都面朝南，却写成相互对视」这类人物间矛盾。
// 本判据只取高置信：同一镜的进/出镜态里，两人的绝对方位朝向相同，且全镜文本明确
// 写了对视/相视/互看/朝向对方，才报 error。缺方位、侧对方位、共同看向第三方不判。
const OPPOSITE_DIRS = { 北: '南', 南: '北', 东: '西', 西: '东', 东北: '西南', 西北: '东南', 东南: '东北', 西南: '西北' }
const MUTUAL_GAZE_RE = /(?:相互|互相)?(?:对视|相视|互看|四目相对)|(?:看向|望向|面朝|面向)(?:对方|彼此|[^。；;\n]{0,8})/
const GAZE_TURN_RE = /转头|回身|转身|旋身|侧身|转身后|回身后/

function nameListOf(item) {
  const raw = item?.characters
  if (Array.isArray(raw)) return raw.map((x) => String(x || '').trim()).filter(Boolean)
  try {
    const parsed = JSON.parse(String(raw || '[]'))
    return Array.isArray(parsed) ? parsed.map((x) => String(x || '').trim()).filter(Boolean) : []
  } catch {
    return []
  }
}

function parseGazeEntry(entry, names) {
  const text = String(entry || '').replace(/^@/, '')
  const facingHits = scanAbsDirections(text).filter((d) => {
    if (!d.facing) return false
    // 躺卧姿态里的「头朝北」通常指头部所在方位，不等于面朝北。
    const before = text.slice(Math.max(0, d.index - 6), d.index)
    return !/(?:头部|头|脑袋)\s*朝(?:向)?$/.test(before)
  })
  const absoluteDir = facingHits.length ? facingHits[facingHits.length - 1].dir : ''
  const targets = new Set()
  if (MUTUAL_GAZE_RE.test(text)) {
    for (const name of names) {
      const escaped = escapeRegExp(name)
      if (new RegExp(`(?:看向|望向|面朝|面向|盯住)${escaped}|${escaped}(?:方向|一侧)|对视|相视|互看|四目相对`).test(text)) {
        targets.add(name)
      }
    }
    if (/两人|二人|彼此|对方|相互|互相/.test(text)) targets.add('*')
  }
  // 显式视向优先（2026-11-23 方案 b）：调度卡【人物初始位】把「姿态轴」和「视线」并列写——
  // 「@一二：大床中央偏左 · 朝向北·面朝布布 · 姿态卧·侧躺」。真实 1-1 因此被误报
  // BLOCKING_GAZE_DIRECTION_CONFLICT（判据把「朝向北」当视向：两人同向、又互相 面朝X）。
  // 侧躺并排的相对朝向本来就是左右轴，与「朝向北」（头朝床头）不矛盾。
  // 口径：条目内出现「面朝/面向/看向/望向 + 角色名」这种**指名显式视向**时，绝对方位只当
  // 姿态轴，不参与视向比对（dir 置空）；没有显式视向时绝对方位照旧兜底。
  // 核心判据不变：仍要求「两条目 dir 相同 + 双向注视」才报——「两人都朝北·彼此对视」照报。
  const explicitNamedGaze = names.some((name) => new RegExp(`(?:看向|望向|面朝|面向|盯住)${escapeRegExp(name)}`).test(text))
  return { dir: explicitNamedGaze ? '' : absoluteDir, targets }
}

export function findBlockingGazeDirectionConflicts(shots = []) {
  const out = []
  for (const item of Array.isArray(shots) ? shots : []) {
    const names = nameListOf(item)
    if (names.length < 2) continue
    const wsi = String(item?.worldStateIn || item?.world_state_in || item?.worldStateOut || item?.world_state_out || '').trim()
    const fullText = [
      wsi,
      item?.description || '',
      item?.finalFrame || item?.final_frame || '',
      item?.actionNote || item?.action_note || '',
    ].join('；')
    if (!wsi || !MUTUAL_GAZE_RE.test(fullText) || GAZE_TURN_RE.test(fullText)) continue
    const entries = {}
    for (const raw of wsi.split(/[；;\n]/)) {
      const entry = raw.trim()
      if (!entry) continue
      const name = names.find((n) => entry.replace(/^@/, '').startsWith(n))
      if (name) entries[name] = parseGazeEntry(entry, names)
    }
    for (let i = 0; i < names.length; i += 1) {
      for (let j = i + 1; j < names.length; j += 1) {
        const a = entries[names[i]]
        const b = entries[names[j]]
        if (!a?.dir || !b?.dir || a.dir !== b.dir) continue
        // 同向的「A 看向 B」可以是看背影；双向注视或明确的彼此/对方才是对视冲突。
        const mutual = (a.targets.has(names[j]) && b.targets.has(names[i])) || a.targets.has('*') || b.targets.has('*')
        if (!mutual) continue
        out.push({
          shot: item?.shot || item,
          names: [names[i], names[j]],
          dir: a.dir,
          evidence: `${names[i]} 与 ${names[j]} 的进/出镜态均写「${a.dir}」，且全镜文本声明对视/看向对方`,
        })
        break
      }
    }
  }
  return out
}

// ── 绝对方位 → 画面侧机械换算（2026-11-10 ep48 seg478/479 站位镜像事故治本）─────
// 约定：机位锚 cameraDir 是「机位站在坐标系哪一侧」（如「南=床尾，也是本段机位所在」），
// 镜头朝其对面看。面朝方向 F=opposite(cameraDir) 时，画面左=F 的左手侧：
// 机位在南朝北拍 → 西=画面左、东=画面右（assetBackfill 归一注释的既有约定）；机位换侧映射随之反转。
// 病根实证：seg478/479 调度卡方位基没写机位锚（契约要求了但模型漏写、判据门槛又认括号格式
// 「朝向{…}」而模型写了「朝向西侧」裸文本 → BLOCKING_CAMERA_ANCHOR_MISSING 也静默），
// 描述层五个镜整齐写成「一二画面右/布布画面左」= 与约定镜像；三道旧守卫（归一机制等映射
// 声明 / 跨段映射唯一性 / 相邻镜换边）查的都是「不一致」，错得全场一致反而全绿放行。
const LEFT_OF_FACING = { 北: '西', 东: '北', 南: '东', 西: '南' }
const RIGHT_OF_FACING = { 北: '东', 东: '南', 南: '西', 西: '北' }

// 单字绝对方位 + 机位锚 → 画面侧（'L'/'R'/'C'）。复合方位（东南等）与纵深方向
// （正前=远、正后=近）画面侧不定，一律返回 ''，不猜。
export function frameSideForAbsDir(absDir, cameraDir) {
  if (!absDir || !cameraDir || absDir.length !== 1 || cameraDir.length !== 1) return ''
  const facing = OPPOSITE_ABS_DIR[cameraDir]
  if (!facing) return ''
  if (absDir === LEFT_OF_FACING[facing]) return 'L'
  if (absDir === RIGHT_OF_FACING[facing]) return 'R'
  return ''
}

// 从调度卡【人物初始位】逐角色推导应然画面侧：只取站位轨（绝对方位词前无朝向/运动标记）
// 的第一个单字方位；朝向轨（面朝北/背对东）与纯依托物站位（无方位词）跳过，不猜。
// 返回 Map(name → { side:'L'|'R', absDir })；无机位锚或无可换算站位时为空 Map。
export function expectedInitialFrameSides(planText) {
  const out = new Map()
  const cameraDir = cameraDirectionOf(planText)
  if (!cameraDir) return out
  const section = planSectionOf(planText, '【人物初始位】')
  if (!section) return out
  const hits = [...section.matchAll(new RegExp(PLAN_NAME_RE.source, 'g'))]
  hits.forEach((m, idx) => {
    const end = idx + 1 < hits.length ? hits[idx + 1].index : section.length
    const win = section.slice(m.index, end)
    const pos = scanAbsDirections(win).find((d) => !d.facing && d.dir.length === 1)
    if (!pos) return
    const side = frameSideForAbsDir(pos.dir, cameraDir)
    if (side) out.set(m[1], { side, absDir: pos.dir })
  })
  return out
}

// 镜级文本「角色 ↔ 画面侧」提取（镜像校验专用，比 validator frameSideOf 宽）：
// 兼收 worldState 写法（@名=画面右·…）与描述写法（视觉中心是床面偏右侧的 @一二 /
// 后景偏左侧躺着 @布布）；名字前 24 字（断到最近句读）+ 名字后 40 字（断到最近分隔符）
// 双窗口取票。朝向轨侧位（面朝画面右/朝向左侧）按 FACING_MARKER_RE 剔除——那是
// 「朝哪看」不是「站在哪」（frameSideOf 注释同纪律）。同一名字多票冲突 → 返回 ''，不猜。
const NEAR_SIDE_PATTERNS = [
  { re: /画面(?:中央|中心)?\s*偏\s*([左右])/g, side: (m) => m[1] },
  { re: /画面([左右])(?!侧缘)/g, side: (m) => m[1] },
  { re: /偏\s*([左右])\s*侧?/g, side: (m) => m[1] },
  { re: /frame\s*(left|right)/gi, side: (m) => (m[1].toLowerCase() === 'left' ? '左' : '右') },
]
export function frameSideNear(text, name, others = null) {
  const t = String(text || '')
  const n = String(name || '').replace(/^@/, '').trim()
  if (!t || !n) return ''
  const votes = []
  let idx = t.indexOf(n)
  while (idx >= 0) {
    // 目标位提及剔除（2026-11-10 seg478 实证）：「面朝一二背影／注视着@一二」里的名字是
    // 朝向/视线的**目标**，不是该角色自己的站位声明；不剔除会把相邻角色的侧位词
    // （「@布布：床面偏左…面朝一二背影」里布布的「偏左」）错记到目标角色头上，多票冲突。
    const occBefore = t.slice(Math.max(0, idx - 3), idx)
    if (/(?:面朝|面向|面对|对着|背对|背向|朝向|朝着|看向|望向|注视|凝望|望着|望|看|朝|挨着|贴着|靠着|搂着|抱着|牵着|拉着)着?$/.test(occBefore)) {
      idx = t.indexOf(n, idx + n.length)
      continue
    }
    const windows = []
    // 名字之后：40 字内、断到最近分隔符（同 frameSideOf 口径）。
    // 先剥名字后的引导分隔符（2026-11-10 seg478 实证：worldStateIn 常态写法是
    // 「@一二：床面中央偏右·…」，冒号若不断掉，split[0] 为空、整票丢失）。
    // 只剥条目内连接符（：:=·，,）——句号「。」/分号「；」是本角色条目的终结，
    // 剥掉会把下一句/下一角色的侧位词拉进本角色窗口（实测「@一二。后景偏左侧躺着
    // @布布」会误给一二记 L 票造成假冲突）。
    const afterRaw = t.slice(idx + n.length, idx + n.length + 40).replace(/^[·，,：:=\s]+/, '')
    const afterCut = afterRaw.split(/[·；;@，,。\n：:]/)[0] || ''
    if (afterCut && !windowCrossesOtherName(afterCut, n, others)) windows.push(afterCut)
    // 名字之前：24 字内、断到最近句读（取分隔符之后的残段）
    const beforeRaw = t.slice(Math.max(0, idx - 24), idx)
    const beforeParts = beforeRaw.split(/[。；;\n，,]/)
    const beforeCut = beforeParts[beforeParts.length - 1] || ''
    if (beforeCut && !windowCrossesOtherName(beforeCut, n, others)) windows.push(beforeCut)
    for (const win of windows) {
      for (const { re, side } of NEAR_SIDE_PATTERNS) {
        const pat = new RegExp(re.source, re.flags)
        let m
        while ((m = pat.exec(win))) {
          // 朝向轨剔除：「面朝画面右/朝向左侧」里的侧位不是站位
          if (isFacingMarked(win, m.index)) continue
          votes.push(side(m) === '左' ? 'L' : 'R')
        }
      }
    }
    idx = t.indexOf(n, idx + n.length)
  }
  const uniq = [...new Set(votes)]
  return uniq.length === 1 ? uniq[0] : ''
}

// 窗口所有权守卫（2026-11-11 镜 1-4 实证）：「滚进@布布怀里」的前向窗口跨进一二的侧位词
// → 布布 desc 假冲突票 → 纠偏保守跳过 → 文本残留与 wsi 矛盾的侧位词（同一条出片提示词
// 两条矛盾指令）。窗口内出现其他角色名 = 侧位词所有权不明：不计票、不翻转（保守方向：
// 宁可少翻交 LLM 兜底，不可误翻）。
function windowCrossesOtherName(win, name, others) {
  if (!others || !others.length) return false
  for (const other of others) {
    const o = String(other || '').replace(/^@/, '').trim()
    if (!o || o === name || o.length < 2) continue
    if (String(win).includes(o)) return true
  }
  return false
}

// 段首镜 t=0 画面侧镜像检查：调度卡【人物初始位】绝对方位 × 机位锚 → 应然画面侧，
// 与首镜 worldStateIn/description（进镜态，与初始位同义）逐角色比对。
// 只报 L/R 硬矛盾（C/无票跳过，不猜）。返回 [{ name, absDir, expected, got, evidenceField }]。
export function findFrameSideMirrors({ blockingPlan = '', shot = {} } = {}) {
  const expected = expectedInitialFrameSides(blockingPlan)
  if (!expected.size) return []
  const names = [...expected.keys()]
  const wsi = String(shot.worldStateIn || shot.world_state_in || '')
  const desc = String(shot.description || '')
  const out = []
  for (const [name, exp] of expected) {
    const others = names.filter((x) => x !== name)
    const got = frameSideNear(wsi, name, others) || frameSideNear(desc, name, others)
    if (!got || got === exp.side) continue
    out.push({ name, absDir: exp.absDir, expected: exp.side, got })
  }
  return out
}

export { SIDE_LABEL }

// 侧位词翻转（左↔右 / left↔right），仅用于镜像纠偏的确定性代算
function swapSideWord(s) {
  return String(s)
    .replace(/左/g, '\u0000').replace(/右/g, '左').replace(/\u0000/g, '右')
    .replace(/left/gi, '\u0000').replace(/right/gi, 'left').replace(/\u0000/g, () => 'right')
}

// 与 frameSideNear 同窗口口径的侧位词机械翻转（2026-11-11 平台代算）：
// 只翻转该名字「取票窗口」内 NEAR_SIDE_PATTERNS 命中的侧位词（窗口判定、朝向轨剔除与
// frameSideNear 完全同源），窗口外的其他角色/其他句一律不动。无命中返回原文。
function swapFrameSidesNear(text, name, others = null) {
  const t = String(text || '')
  const n = String(name || '').replace(/^@/, '').trim()
  if (!t || !n) return t
  const edits = []
  let idx = t.indexOf(n)
  while (idx >= 0) {
    // 目标位提及剔除（与 frameSideNear 同口径）：朝向/注视目标不是站位声明
    const occBefore = t.slice(Math.max(0, idx - 3), idx)
    if (/(?:面朝|面向|面对|对着|背对|背向|朝向|朝着|看向|望向|注视|凝望|望着|望|看|朝|挨着|贴着|靠着|搂着|抱着|牵着|拉着)着?$/.test(occBefore)) {
      idx = t.indexOf(n, idx + n.length)
      continue
    }
    // 窗口 A：名字后 40 字、断到最近分隔符（剥引导连接符，同 frameSideNear）
    const afterStart0 = idx + n.length
    const afterRaw = t.slice(afterStart0, afterStart0 + 40)
    const strip = afterRaw.match(/^[·，,：:=\s]+/)
    const stripLen = strip ? strip[0].length : 0
    const afterCut = afterRaw.slice(stripLen).split(/[·；;@，,。\n：:]/)[0] || ''
    if (afterCut && !windowCrossesOtherName(afterCut, n, others)) edits.push(...collectWindowSwaps(afterStart0 + stripLen, afterCut))
    // 窗口 B：名字前 24 字、断到最近句读（取分隔符之后的残段）
    const beforeRaw = t.slice(Math.max(0, idx - 24), idx)
    const beforeParts = beforeRaw.split(/[。；;\n，,]/)
    const beforeCut = beforeParts[beforeParts.length - 1] || ''
    if (beforeCut && !windowCrossesOtherName(beforeCut, n, others)) edits.push(...collectWindowSwaps(idx - beforeCut.length, beforeCut))
    idx = t.indexOf(n, idx + n.length)
  }
  if (!edits.length) return t
  // 按起点倒序拼接（重叠窗口只保留先收集的一条）
  const seen = []
  const ordered = edits.sort((a, b) => b.start - a.start)
  let out = t
  for (const e of ordered) {
    if (seen.some((s) => e.start < s.end && s.start < e.end)) continue
    seen.push(e)
    out = out.slice(0, e.start) + e.text + out.slice(e.end)
  }
  return out
}

// 在 [winStart, winStart+win.length] 窗口内收集 NEAR_SIDE_PATTERNS 命中的侧位词翻转编辑
function collectWindowSwaps(winStart, win) {
  const out = []
  for (const { re } of NEAR_SIDE_PATTERNS) {
    const pat = new RegExp(re.source, re.flags)
    let m
    while ((m = pat.exec(win))) {
      // 朝向轨剔除（与 frameSideNear 同口径）：「面朝画面右」不是站位
      if (isFacingMarked(win, m.index)) continue
      out.push({ start: winStart + m.index, end: winStart + m.index + m[0].length, text: swapSideWord(m[0]) })
      if (!pat.global) break
    }
  }
  return out
}

// 镜像确定性纠偏（2026-11-11 平台代算 · 治 frameSideMirror 反复复发）：把 findFrameSideMirrors
// 判出的镜像角色做机械翻转——文本侧（worldStateIn 优先、description 兜底，取票窗口内侧位词
// 左↔右）+ 结构侧（finalState[].side 与应然矛盾时换边）。与机检同判据同窗口，只处理
// 无歧义镜像（多票冲突/朝向轨目标不在此列——那些本来就不会被判镜像）。
// 返回 { flipped: [名字], fields: [字段] }；无可翻转项返回 null（交 LLM 纠偏重试兜底）。
// 注意：翻转 finalState 后调用方需同步 finalStateJson 并重渲染末帧三列（renderStoryboardFinalStates）。
export function fixFrameSideMirrors({ blockingPlan = '', shot = {} } = {}) {
  const expected = expectedInitialFrameSides(blockingPlan)
  if (!expected.size) return null
  const names = [...expected.keys()]
  const changedFields = new Set()
  const flippedNames = []
  for (const [name, exp] of expected) {
    const others = names.filter((x) => x !== name)
    const wsiText = String(shot.worldStateIn ?? shot.world_state_in ?? '')
    const descText = String(shot.description || '')
    const gotWsi = wsiText ? frameSideNear(wsiText, name, others) : ''
    const gotDesc = descText ? frameSideNear(descText, name, others) : ''
    const got = gotWsi || gotDesc
    if (!got || got === exp.side) continue
    let touched = false
    if (gotWsi && gotWsi !== exp.side) {
      const next = swapFrameSidesNear(wsiText, name, others)
      if (next !== wsiText) {
        if ('worldStateIn' in shot) shot.worldStateIn = next
        else shot.world_state_in = next
        changedFields.add('worldStateIn')
        touched = true
      }
    }
    if (gotDesc && gotDesc !== exp.side) {
      const next = swapFrameSidesNear(descText, name, others)
      if (next !== descText) {
        shot.description = next
        changedFields.add('description')
        touched = true
      }
    }
    // 结构位同向：finalState.side 与应然矛盾时一并换边（文本已翻、结构没翻 = 下游渲染仍镜像）。
    // 两种形态都支持：渲染前是 finalState 数组；渲染后（sequential 循环/落库形态）数组已被
    // renderStoryboardFinalStates 收进 finalStateJson/final_state_json 字符串。
    const hasArray = Array.isArray(shot.finalState)
    const jsonKey = 'finalStateJson' in shot ? 'finalStateJson' : 'final_state_json'
    let fs = hasArray ? shot.finalState : null
    if (!fs) {
      try {
        const parsed = JSON.parse(String(shot.finalStateJson ?? shot.final_state_json ?? '') || 'null')
        if (Array.isArray(parsed)) fs = parsed
      } catch { /* 解析失败 = 结构位不可翻转，只翻文本 */ }
    }
    if (Array.isArray(fs)) {
      let fsChanged = false
      for (const entry of fs) {
        if (String(entry?.name || '').trim() !== String(name).trim()) continue
        const side = String(entry?.side || '')
        const mapped = side === 'frame-left' ? 'L' : side === 'frame-right' ? 'R' : ''
        if (mapped && mapped !== exp.side) {
          entry.side = exp.side === 'L' ? 'frame-left' : 'frame-right'
          fsChanged = true
        }
      }
      if (fsChanged) {
        if (hasArray) shot.finalState = fs
        else shot[jsonKey] = JSON.stringify(fs)
        changedFields.add('finalState')
        touched = true
      }
    }
    if (touched) flippedNames.push(name)
  }
  if (!flippedNames.length) return null
  return { flipped: flippedNames, fields: [...changedFields] }
}
