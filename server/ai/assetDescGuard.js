// 资产描述可见性否定闸门（2026-10-11）
//
// 起因（实锤）：大白熊 description_en 写着 "hidden retracted claws"，被逐字注入出片提示词
// （compileShot `<Subject N> is ...`）。H3 cfg=1 下
// **正向 prompt 里的否定词权重是 1，不是 0**——写 "no X" / "hidden X" 等于把 X 点名进
// attention，模型照画。用户投诉的「爪尖可见」，一半根因就是这句资产描述。
//
// 因此：资产描述里出现「点名对象 + 否定其可见」是结构性错误，必须在入库前拦住；
// 正确写法是「正面可验证的物理状态」（claws fully sheathed and buried deep within
// the thick fluffy fur），而不是「不可见」。
//
// 四个校验：
//   ①  ASSET_DESC_VISIBILITY_NEGATION  可见性否定（三类资产都查）
//   ①b ASSET_DESC_ATTRIBUTE_NEGATION   属性/状态否定（覆盖性扩展，2026-10-12；只告警）
//   ②  ASSET_DESC_NO_MATERIAL          角色肢体末端特征无自身遮挡介质（角色专属）
//   ③  变体图即时驳回                  已有介质时不需要变体图，改措辞即可（并入 ①② 的 message，
//                                     不新建申请流程——现有代码无变体申请入口）
//
// 阻断vs告警（2026-10-12 裁定）：路由侧 400 **只对 config.blockCodes 里列出的判据生效**，
// 默认仅 ①；①b 与 ② 都只告警。详见 shouldBlockAssetDesc 的注释——②会误伤「爪尖为黑色」这类正常描述。
//
// 词表全部来自 config.asset.descGuard（env 可覆盖），本文件不写死任何业务词。
import { config } from '../config.js'
import { query } from '../db.js'
import { recordAlert, resolveAssetGuardAlerts } from './alerts.js'

// 分句：中英文标点都切。资产描述里基本不含小数，按 '.' 切是安全的。
function splitClauses(text) {
  return String(text || '')
    .split(/[。；;！？!?\n.]/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function matchAny(text, patterns) {
  if (!text) return null
  for (const src of patterns || []) {
    try {
      const m = String(text).match(new RegExp(src, 'i'))
      if (m) return m[0]
    } catch {
      // 词表来自 env，坏正则不该拖垮保存：跳过该条，其余照常生效
    }
  }
  return null
}

function hasAny(text, patterns) {
  return matchAny(text, patterns) !== null
}

// 返回第一个不落在豁免短语区间内的匹配词；无命中或全部命中被豁免时返回 null。
// 只豁免当前命中词所在的搭配区间（如 half-hidden、hidden layer），同句其它位置的真否定词照常命中。
function matchNonExempt(text, patterns, exemptPatterns = []) {
  if (!text) return null
  const ranges = []
  for (const src of exemptPatterns || []) {
    try {
      for (const m of String(text).matchAll(new RegExp(src, 'gi'))) {
        ranges.push([m.index, m.index + m[0].length])
      }
    } catch { /* 词表来自 env，坏正则跳过 */ }
  }
  for (const src of patterns || []) {
    try {
      for (const m of String(text).matchAll(new RegExp(src, 'gi'))) {
        const s = m.index
        const e = m.index + m[0].length
        if (ranges.some(([a, b]) => s >= a && e <= b)) continue
        return m[0]
      }
    } catch { /* 词表来自 env，坏正则跳过 */ }
  }
  return null
}

const CLAUSE_SAMPLE_MAX = 80

// 收窄（2026-10-xx）：位置/容纳型的「隐藏 / 隐匿 / hidden / concealed」若同句已给出
// **可渲染的正面物理状态**（自身介质，或「深处/之中/within/buried」这类容纳位置），
// 它不是在否定可见性，而是在正面陈述位置——按判据 C 闸门①必须放行。
// 例：「爪尖隐藏在厚毛深处」等价于规范推荐的正面写法「爪尖完全收进厚密长毛深处」，
// 判它违规会逼用户把正确的正面描述改写成看不出遮挡的空文本，误杀代价高于漏报。
// 只有**纯可见性否定词**（不可见 / 看不见 / not visible / no … visible 等）不受此豁免。
const POSITIONAL_HIDDEN_RE = /^(隐藏|隐匿|hidden|concealed)$/i
// 容纳位置提示：中英文都要，缺了英文侧会把规范推荐的 "buried deep within the fur" 误杀。
const CONTAINER_HINT_RE = /深处|之中|之内|里面|之下|下方|下面|底下|之间|\bwithin\b|\binside\b|\bbeneath\b|\bunder\b|\bdeep\b|\bburied\b|\bamid\b|\bamong\b/i

/**
 * 纯函数：收集一条资产描述的问题（不落库、不告警，便于单测与复用）。
 * @param {object} p
 * @param {'character'|'scene'|'prop'} p.kind
 * @param {string} p.name       资产名（进告警文案，便于定位）
 * @param {Array<{label:string, value:string, lang:'zh'|'en'|''}>} p.fields 待查字段
 * @returns {Array<{code, level, field, sample, message, assetName}>}
 */
export function collectAssetDescIssues({ kind = 'prop', name = '', fields = [] } = {}) {
  const cfg = config.asset?.descGuard
  const issues = []
  if (!cfg?.enabled) return issues
  const list = (Array.isArray(fields) ? fields : []).filter((f) => String(f?.value || '').trim())
  if (!list.length) return issues

  const push = (code, level, field, sample, message) => {
    issues.push({ code, level, field, sample, message, assetName: String(name || '') })
  }

  // ── ① 可见性否定 ────────────────────────────────────────────────
  // 逐句判：命中否定词后，先看该句是不是「存在性否定」（无人物/空镜），
  // 是则放行——那类表述否定的是"有没有"，不是"看不看得见"，且不进可见集。
  const negHits = []
  for (const f of list) {
    for (const clause of splitClauses(f.value)) {
      const zhHit = matchAny(clause, cfg.visibilityNegationZh)
      const enHit = matchNonExempt(clause, cfg.visibilityNegationEn, cfg.visibilityNegationExemptEn)
      if (!zhHit && !enHit) continue
      if (hasAny(clause, cfg.existentialNegationZh) || hasAny(clause, cfg.existentialNegationEn)) continue
      // 位置/容纳型的「隐藏」+ 同句已有可渲染的正面物理状态 → 放行（见 POSITIONAL_HIDDEN_RE 注释）
      const hitWord = String(zhHit || enHit || '')
      if (POSITIONAL_HIDDEN_RE.test(hitWord)
        && (hasAny(clause, cfg.materialZh) || hasAny(clause, cfg.materialEn) || CONTAINER_HINT_RE.test(clause))) continue
      negHits.push({ field: f.label, sample: String(zhHit || enHit || clause).slice(0, CLAUSE_SAMPLE_MAX) })
    }
  }

  // ② 用的两个前置事实：全文范围内找介质词、找末端特征词
  const allText = list.map((f) => String(f.value || '')).join(' ')
  const hasMaterial = hasAny(allText, cfg.materialZh) || hasAny(allText, cfg.materialEn)

  if (negHits.length) {
    const first = negHits[0]
    const fieldLabel = negHits.map((h) => h.field).join('/')
    // 角色且已有自身介质 → 「某特征不可见」这类诉求不需要变体图，改措辞即可（③）
    const variantNote = kind === 'character' && hasMaterial
      ? '该角色已具备自身遮挡介质，改为正向措辞即可，无需申请变体图。'
      : ''
    push(
      'ASSET_DESC_VISIBILITY_NEGATION',
      'warn',
      fieldLabel,
      first.sample,
      `资产「${name}」的 ${fieldLabel} 含可见性否定措辞「${first.sample}」：H3 出图/出片会把正向提示词里的否定词按正常权重执行（写 no X 反而引出 X）。请改为正面可验证的物理状态（如「爪尖完全收进厚密长毛深处」而非「爪子收拢时不可见」）。${variantNote}`
    )
  }

  // ── ①b 属性/状态否定（覆盖性扩展，2026-10-12）──────────────────
  // 与 ① 同源机制（cfg=1 下正向 prompt 的否定词权重为 1），但被否定的对象是
  // 「属性/状态」而非「可见性」，例：「爪尖从不长/弯曲/收窄」「冰晶不发光、不呈饱和蓝」。
  // 实测（server/test/descGuard.test.mjs）：本类句式在旧词表下漏检（合成句 PASS）。
  // 级别=告警：不进 blockCodes，与 ② 同理（词表判据可能误伤，硬门只留给机制上唯一的真根因 ①）。
  const attrHits = []
  for (const f of list) {
    for (const clause of splitClauses(f.value)) {
      const zhHit = matchAny(clause, cfg.attributeNegationZh)
      const enHit = matchAny(clause, cfg.attributeNegationEn)
      if (!zhHit && !enHit) continue
      // 存在性否定（无人物/空镜）与属性无关，同样豁免
      if (hasAny(clause, cfg.existentialNegationZh) || hasAny(clause, cfg.existentialNegationEn)) continue
      attrHits.push({ field: f.label, sample: String(zhHit || enHit || clause).slice(0, CLAUSE_SAMPLE_MAX) })
    }
  }
  if (attrHits.length) {
    const first = attrHits[0]
    const fieldLabel = [...new Set(attrHits.map((h) => h.field))].join('/')
    push(
      'ASSET_DESC_ATTRIBUTE_NEGATION',
      'warn',
      fieldLabel,
      first.sample,
      `资产「${name}」的 ${fieldLabel} 含属性/状态否定措辞「${first.sample}」：与可见性否定同理，cfg=1 下否定词会被按正常权重执行（写「不发光」反而引出「发光」语义）。请改为正面可验证的物理状态（如「表面为哑光、低饱和的灰白色」而非「不发光、不呈饱和蓝」）。`
    )
  }

  // ── ② 角色：肢体末端特征但无自身遮挡介质 ───────────────────────
  if (kind === 'character') {
    const extHits = []
    for (const f of list) {
      for (const clause of splitClauses(f.value)) {
        const zhHit = matchAny(clause, cfg.extremityZh)
        const enHit = matchAny(clause, cfg.extremityEn)
        if (zhHit || enHit) extHits.push(String(zhHit || enHit).slice(0, CLAUSE_SAMPLE_MAX))
      }
    }
    if (extHits.length && !hasMaterial) {
      push(
        'ASSET_DESC_NO_MATERIAL',
        'warn',
        list.map((f) => f.label).join('/'),
        extHits[0],
        `角色「${name}」描述提到肢体末端特征（${extHits.join('、')}）但没有自身材质/遮挡介质：该特征一旦被画进参考图将无介质可遮挡，请补材质词（毛/厚毛/鳞片等）或改为正向措辞。`
      )
    }

    // ── ③ 卡通自称但无渲染媒介声明（2026-11-08 一二实证）─────────────────
    // 描述写「卡通」却不锁定渲染媒介（平涂/描边/表面材质）时，翻译档案注入（规则13）、
    // 媒介出口闸（renderMediumGuard）、编译压缩保护（MEDIUM_CAP）三层机制因「无声明可守」
    // 整体空转，出片按默认写实逻辑渲染 → 毛绒/景深漂移。写实角色无卡通自称，不命中。
    const cartoonish = hasAny(allText, cfg.cartoonHintZh) || hasAny(allText, cfg.cartoonHintEn)
    const hasMediumDecl = hasAny(allText, cfg.renderMediumDeclZh) || hasAny(allText, cfg.renderMediumDeclEn)
    if (cartoonish && !hasMediumDecl) {
      push(
        'ASSET_DESC_NO_RENDER_MEDIUM',
        'warn',
        list.map((f) => f.label).join('/'),
        String(allText).slice(0, CLAUSE_SAMPLE_MAX),
        `角色「${name}」描述自称卡通风格但未锁定渲染媒介：下游的平涂纪律、媒介出口闸与身份锚压缩保护都依赖描述里的媒介声明句，缺失时该角色会被按写实逻辑渲染。请在描述末尾补一句媒介声明（如「干净细描边，平涂2D卡通风，表面光滑无绒毛」，写实角色请去掉「卡通」自称）。`
      )
    }
  }

  return issues
}

/**
 * 道具状态变体（asset_states）的 description / description_en 也要查——
 * 出片注入的是 propStateDescEn() 拆分后的 descEn + stateEn，只查原始描述会漏。
 * 只读，不写库；无状态行时返回空数组。
 */
export function collectPropStateFields(propName) {
  const name = String(propName || '').trim()
  if (!name || !config.assetState?.enabled) return []
  try {
    const rows = query('SELECT state_key, description, description_en FROM asset_states WHERE asset_type = ? AND asset_key = ?', ['prop', name])
    const out = []
    for (const r of rows) {
      const key = String(r.state_key || '').trim() || 'default'
      if (String(r.description || '').trim()) out.push({ label: `asset_states#${key}.description`, value: String(r.description), lang: 'zh' })
      if (String(r.description_en || '').trim()) out.push({ label: `asset_states#${key}.description_en`, value: String(r.description_en), lang: 'en' })
    }
    return out
  } catch {
    return []
  }
}

/**
 * 落库/更新出口调用：收集问题 → 记告警 → 返回。
 * @param {object} p
 * @param {'character'|'scene'|'prop'} p.kind
 * @param {string} p.name
 * @param {Array} p.fields
 * @param {number|null} [p.episodeId]  主档角色（项目级）无集归属，传 null
 * @param {'route'|'pipeline'} [p.mode] route=可阻断（config 决定）；pipeline=只告警
 * @returns {{issues:Array, blocked:boolean}}
 */
export function guardAssetDescription({ kind = 'prop', name = '', fields = [], episodeId = null, mode = 'pipeline' } = {}) {
  let issues = []
  try {
    issues = collectAssetDescIssues({ kind, name, fields })
  } catch (e) {
    console.warn(`[assetDescGuard] ${kind}「${name}」描述校验失败（不阻断保存）: ${e.message}`)
    return { issues: [], blocked: false }
  }
  for (const it of issues) {
    recordAlert({
      episodeId: episodeId ?? null,
      shotId: null,
      shotNumber: '',
      source: it.code,
      level: it.level,
      message: it.message,
    })
  }
  const blocked = mode === 'route' && !!config.asset?.descGuard?.blockOnRoute && issues.length > 0
  return { issues, blocked }
}

/**
 * 批量出口：一次校验一整批同类资产，返回聚合结果。
 * @param {object} p
 * @param {'character'|'scene'|'prop'} p.kind
 * @param {Array<{name:string, fields:Array}>} p.items
 * @param {number|null} [p.episodeId]
 * @param {'route'|'pipeline'} [p.mode]
 * @returns {{issues:Array, blocked:boolean, dirtyNames:string[]}}
 */
export function guardAssetBatch({ kind = 'prop', items = [], episodeId = null, mode = 'pipeline' } = {}) {
  const issues = []
  const dirtyNames = []
  for (const item of Array.isArray(items) ? items : []) {
    const r = guardAssetDescription({
      kind,
      name: item?.name || '',
      fields: Array.isArray(item?.fields) ? item.fields : [],
      episodeId,
      mode,
    })
    if (r.issues.length) {
      issues.push(...r.issues)
      dirtyNames.push(String(item?.name || ''))
    }
  }
  const blocked = mode === 'route' && shouldBlockAssetDesc(issues)
  return { issues, blocked, dirtyNames }
}

// 可随资产改写自动撤销的描述告警来源（message 均以「资产「<name>」的」开头）。
const AUTO_RESOLVABLE_DESC_CODES = Object.freeze([
  'ASSET_DESC_VISIBILITY_NEGATION',
  'ASSET_DESC_ATTRIBUTE_NEGATION',
])

// 本批资产写库成功后调用：某资产已不再命中的描述告警 code，撤掉它对应的未处置旧告警。
// 纪律：必须在写库成功后调用——route 被 400 拦截（整批未落库）时不得调用，
// 否则会把「本次改干净但未保存成功、库里仍是旧脏值」的资产旧告警误撤。
export function resolveClearedAssetDescAlerts({ items = [], issues = [], episodeId = null } = {}) {
  let resolved = 0
  const list = Array.isArray(items) ? items : []
  const found = Array.isArray(issues) ? issues : []
  for (const item of list) {
    const rawName = String(item?.name || '')
    if (!rawName.trim()) continue
    for (const code of AUTO_RESOLVABLE_DESC_CODES) {
      const stillDirty = found.some((i) => String(i?.assetName || '') === rawName && String(i?.code || '') === code)
      if (stillDirty) continue
      resolved += resolveAssetGuardAlerts({ episodeId, assetName: rawName, sources: [code] })
    }
  }
  return resolved
}

// 路由层判「要不要拦」：两道门都要过——
//   ① 开关 ASSET_DESC_GUARD_BLOCK=1（默认只告警）；
//   ② **只有 config.blockCodes 里列出的判据才升级为 400**，其余只告警。
//
// 为什么要有第 ② 道（2026-10-12 实测裁定）：原实现是「有任何 issue 就 400」，等于把
// NO_MATERIAL 也升成硬门。它拦的是「爪尖为黑色」这种**完全正常**的描述——该判据只认
// "有没有遮挡介质（毛/鳞片…）"、不认颜色词。用户没写错却无从改起，误伤代价高于漏报。
// 而 cfg=1 下正向 prompt 的否定句权重是 1，两条判据里**只有 ① 可见性否定**会把被否定
// 的对象点名进 attention（写"不可见"反而引出爪尖），那才是必须拦的唯一真根因。
// 判据集合走 env（AGENTS.md §4）：换集合只改配置，不动主流程。
export function shouldBlockAssetDesc(issues = []) {
  if (!config.asset?.descGuard?.blockOnRoute) return false
  const codes = new Set(config.asset?.descGuard?.blockCodes || [])
  if (!codes.size) return false
  return (Array.isArray(issues) ? issues : []).some((i) => codes.has(String(i?.code || '')))
}

// ── 英文派生回填侧的最后一道筛（2026-10-11 补「敞口 2」）────────────────────────
// 背景（实锤）：事故原文 "hidden retracted claws" 就住在 description_en。中文侧各入口
// 都有闸门，而四条英文回填 UPDATE 全链路无闸——**闸门只焊了一半**，脏描述仍可从英文列回灌。
//
// 处置语义由团队裁定，与 route 侧明确不同：
//   · **不 400 阻断**——产物是 LLM 翻译的，用户无从改起，阻断是不讲理的错；
//   · **不自动重译**——若脏的是中文源，重译只会产出同样的脏英文，等于建一条
//     自动循环生产垃圾的回路（正是本项目要消灭的那类静默失败）；
//   · **丢弃该段英文 + 记告警**（注明脏句 + 中文源句），留空后出片侧 noEnAppearance
//     会 422 阻断。这是可见且可修的失败，优于一个悄悄混进 attention 的 hidden claws。
export function screenDerivedEnglish({ kind = 'character', name = '', field = 'description_en', value = '', sourceZh = '', episodeId = null } = {}) {
  const v = String(value || '')
  if (!v.trim()) return { ok: true, value: v, issues: [] }
  let issues = []
  try {
    issues = collectAssetDescIssues({ kind, name, fields: [{ label: field, value: v, lang: 'en' }] })
  } catch {
    // 词表来自 env，坏正则不该拖垮回填：放行原值，由 route 侧闸门兜
    return { ok: true, value: v, issues: [] }
  }
  if (!issues.length) return { ok: true, value: v, issues: [] }
  const src = String(sourceZh || '').trim().slice(0, 120)
  for (const it of issues) {
    recordAlert({
      episodeId: episodeId ?? null,
      shotId: null,
      shotNumber: '',
      source: `${it.code}_EN_DROPPED`,
      level: it.level,
      message: `${kind}「${name}」的 ${field} 命中否定类判据（${it.code}），已丢弃该段英文且不自动重译：脏句=「${String(it.sample || '')}」；中文源=「${src}」。请把中文源改成正面可验证的物理状态后重新保存。`,
    })
  }
  return { ok: false, value: '', issues }
}

// 一次筛一对（英文名 + 英文描述）：调用方拿返回值落库，脏的那段会是空串。
export function screenDerivedEnPair({ kind = 'character', name = '', nameEn = '', descriptionEn = '', sourceZh = '', episodeId = null } = {}) {
  const n = screenDerivedEnglish({ kind, name, field: 'name_en', value: nameEn, sourceZh, episodeId })
  const d = screenDerivedEnglish({ kind, name, field: 'description_en', value: descriptionEn, sourceZh, episodeId })
  return {
    nameEn: n.ok ? String(nameEn || '') : '',
    descriptionEn: d.ok ? String(descriptionEn || '') : '',
    dropped: [...(n.ok ? [] : ['name_en']), ...(d.ok ? [] : ['description_en'])],
    issues: [...n.issues, ...d.issues],
  }
}

// 供路由在阻断模式下组装 400 响应体（文案与告警同源，避免两处口径漂移）
export function descGuardRejection(issues = []) {
  return {
    error: '资产描述含可见性否定措辞，已拒绝保存',
    code: 'ASSET_DESC_VISIBILITY_NEGATION',
    issues: issues.map((i) => ({ code: i.code, asset: i.assetName, field: i.field, sample: i.sample, message: i.message })),
    hint: '把「不可见/隐藏/no X visible」改为正面可验证的物理状态后再保存；确需保留时用 ASSET_DESC_GUARD=0 关闭本闸门。',
  }
}
