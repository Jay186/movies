// 硬切词【单一事实源】：JS 正则（本文件）与 episodes.js 刷新开场用的 SQL IN 都由本数组
// 动态生成，只维护这一处，杜绝两份词表日后漂移（2026-10-06）。
import { explicitHoldWindows } from '../../shared/storyboardTiming.js'
export { explicitHoldWindows }

export const HARD_CUT_TERMS = Object.freeze(['cut', '切', '切镜', '硬切', '硬切转场', '跳切', 'hardcut', 'hard cut'])
const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const HARD_CUT_TRANSITION_RE = new RegExp(`^(?:${HARD_CUT_TERMS.map(escapeRegExp).join('|')})$`, 'i')
// 只识别分镜规则明确表达的视觉承接语义。
// 音桥属于声音先行，不代表画面沿用上一镜尾帧，因此不在此列。
const CONTINUITY_TRANSITION_RE = /^(continue|continuity|carry|match.?cut|soft.?continuity|action.?match|eyeline.?match|graphic.?match|visual.?bridge|承接|连续承接|软接续|视桥|动作匹配(?:切)?|视线匹配|图形匹配|匹配切)$/i

// transition_in 统一归一（受控声明值）：硬切 / 承接 / 已知技巧手法标准名；空保持空（存量兼容），未识别文本保留原值。
// 与生产端「计划层必填硬切/承接枚举」配合，消除拼写漂移导致 parseTransition 判 unknown 而静默不承接。
export function normalizeTransitionValue(value) {
  const raw = String(value || '').trim()
  if (!raw) return ''
  const p = parseTransition(raw)
  if (p.className === 'hard-cut') return '硬切'
  if (p.className === 'continuity') return '承接'
  if (p.className === 'technique' && p.technique?.label) return p.technique.label
  return raw
}

export function isHardCutTransition(value) {
  return HARD_CUT_TRANSITION_RE.test(String(value || '').trim())
}

// 「声明了承接」的判定：原承接词表 + align 类手法（相似动作/形状匹配/视线匹配）。
// align 类本质是「画面必须接上」，与直接写「承接」等价，故共用同一判定。
// swallow 类（甩镜/遮挡/闪白…）靠画面内过渡吞接缝，不算承接。
export function isContinuityTransition(value) {
  const raw = String(value || '').trim()
  if (CONTINUITY_TRANSITION_RE.test(raw)) return true
  const tech = TECHNIQUE_BY_TERM.get(raw.toLowerCase())
  return tech?.kind === 'align'
}

// “保持姿态”“躯干静止”不代表所有角色/所有部位停止运动。只有有时间窗的
// 显式全体全身freeze才参与尾端预算；裁尾还必须另有trimSafe安全声明。
function globalTailHolds(shot) {
  const duration = Number(shot?.duration)
  if (!(duration > 0)) return []
  return explicitHoldWindows(shot).filter((hold) => hold.scope.mode === 'freeze' && hold.scope.targets === 'all' && !hold.scope.parts?.length && hold.end >= duration - 0.001 && hold.start < duration)
}

export function hasExplicitTailHold(shot) {
  return globalTailHolds(shot).length > 0
}

export function explicitTailHoldSeconds(shot) {
  const holds = globalTailHolds(shot)
  return holds.length ? Number(shot.duration) - Math.min(...holds.map((hold) => hold.start)) : 0
}

export function tailHoldTrimSafe(shot) {
  return globalTailHolds(shot).some((hold) => hold.scope.trimSafe === true)
}

// ── 技巧型转场手法（Skill creative-transition-library.md · 2026-10-18 移植）────
// 病根：此前 transition_in 只分「硬切 / 承接」两类。技巧型手法（甩镜/遮挡/闪白…）
// 不在词表 → 判为非承接 → 静默退化成无锚自主构图，且不告警（Skill C12 治的正是这个）。
// 解耦方式：kind 决定出片行为，id 供提示词注入与机检兑现校验使用。
//   align   —— 画面必须接上上一镜（动作/形状/视线对位），仍挂尾帧锚（与 D 锁① 兼容）
//   swallow —— 靠画面内的过渡动作吞掉接缝，不挂尾帧锚（D 锁④：技巧型转场）
//   empty   —— 插入新画面承接情绪/时空/BGM 桥，不挂尾帧锚（D 锁③：空镜过渡，单集 ≤3 处）
// 只收 Skill 明确命名且与平台不冲突的 11 式；「定格转场/抽帧/越轴过渡」不收——
// 前两者与段末落幅工作流手法同名易混，后者属轴线纪律而非转场手法。
export const TRANSITION_TECHNIQUES = Object.freeze([
  { id: 'match_action', label: '相似动作转场', kind: 'align', terms: ['相似动作转场', '相似动作', '动作匹配转场'] },
  { id: 'graphic_match', label: '形状匹配转场', kind: 'align', terms: ['形状匹配', '图形匹配'] },
  { id: 'eyeline_match', label: '视线匹配转场', kind: 'align', terms: ['视线匹配转场', '视线匹配'] },
  { id: 'occlusion', label: '前景遮挡转场', kind: 'swallow', terms: ['前景遮挡', '遮挡转场'] },
  { id: 'whip_pan', label: '甩镜转场', kind: 'swallow', terms: ['甩镜转场', '甩镜'] },
  { id: 'flash', label: '闪白闪黑转场', kind: 'swallow', terms: ['闪白转场', '闪黑转场', '闪白', '闪黑'] },
  // 叠化（2026-11-18 补录，审计 A4）：quantGuardrails 旧词表独有、解析器漏收——同一镜
  // 「叠化」只有 QG 看得见、G2 配额看不见。补入统一口径（swallow 类，靠画面渐变吞接缝）。
  { id: 'dissolve', label: '叠化转场', kind: 'swallow', terms: ['叠化转场', '叠化'] },
  { id: 'frame_in_frame', label: '画中画转场', kind: 'swallow', terms: ['画中画转场', '画中画', '画框内画框'] },
  { id: 'j_cut', label: 'J-cut 声先画后', kind: 'swallow', terms: ['j-cut', 'jcut', '声先画后'] },
  { id: 'l_cut', label: 'L-cut 画先声后', kind: 'swallow', terms: ['l-cut', 'lcut', '画先声后'] },
  { id: 'sound_bridge', label: '音桥', kind: 'swallow', terms: ['音桥', 'sound bridge'] },
  { id: 'ellipsis', label: '时间省略转场', kind: 'swallow', terms: ['时间省略转场', '时间省略', '省略转场'] },
  { id: 'contrast', label: '反差错位切', kind: 'swallow', terms: ['对比剪辑', '反差错位', '反差切'] },
  // D 锁③ 空镜过渡三种（Skill segment-splicing §三）：
  //  - 情绪空镜：1~2s 带戏剧任务的画面，BGM 不搭人声
  //  - 音效桥空镜：声音先入（与 J-cut 区别是 J-cut 在同镜内、空镜是独立段）
  //  - 时空转场空镜：搭声不搭皆可，1~2s 独立空镜承接时空跳
  { id: 'emotional_empty', label: '情绪空镜', kind: 'empty', terms: ['情绪空镜', '情绪空镜转场', '情绪承接空镜'] },
  { id: 'sfx_bridge_empty', label: '音效桥空镜', kind: 'empty', terms: ['音效桥空镜', '音效空镜', '声桥空镜'] },
  { id: 'spatial_empty', label: '时空转场空镜', kind: 'empty', terms: ['时空空镜', '时空转场空镜', '时空过渡空镜'] },
])

// D 锁③ 空镜过渡单集配额（Skill 写「单集 ≤3 处」）
export const EMPTY_SHOT_MAX_PER_EPISODE = 3

const TECHNIQUE_BY_TERM = new Map()
for (const t of TRANSITION_TECHNIQUES) {
  // 标准名也要可解析：normalizeTransitionValue 落库的就是 label，不登记会导致归一后的值
  // 再次 parseTransition 判 unknown → 承接/手法行为丢失。
  TECHNIQUE_BY_TERM.set(t.label.trim().toLowerCase(), t)
  for (const term of t.terms) TECHNIQUE_BY_TERM.set(term.trim().toLowerCase(), t)
}

// 解析 transition_in：返回 { className, technique, raw }
//   className ∈ 'empty' | 'hard-cut' | 'continuity' | 'technique'
// 顺序：硬切优先（「切」是最强语义，避免「切+手法」混写被当成手法），再手法，再承接。
export function parseTransition(value) {
  const raw = String(value || '').trim()
  if (!raw) return { className: 'empty', technique: null, raw }
  if (isHardCutTransition(raw)) return { className: 'hard-cut', technique: null, raw }
  const tech = TECHNIQUE_BY_TERM.get(raw.toLowerCase())
  if (tech) return { className: 'technique', technique: tech, raw }
  if (isContinuityTransition(raw)) return { className: 'continuity', technique: null, raw }
  return { className: 'unknown', technique: null, raw }
}

// 完整快照原样继承判据（用于「直接复制上一镜末态全文、不补角色」场景）：
// 保留纯承接词表（不含视线/形状等视觉匹配切——匹配切只对位动作或视线，不搬全态）与同场景/同角色集合/
// 同在场形态约束；2026-12-27 去掉「cameraAngle 与 shotType 必须完全相同」的反物理限制（换机位/换景别物理状态照样延续）。
export function canInheritWorldState(current = {}, previous = null) {
  if (!previous || !/^(continue|continuity|carry|soft.?continuity|承接|连续承接|软接续)$/i.test(String(current.transitionIn ?? current.transition_in ?? '').trim())) return false
  const names = (value) => {
    try { const parsed = Array.isArray(value) ? value : JSON.parse(value || '[]'); return Array.isArray(parsed) ? [...new Set(parsed.map(String))].sort() : [] } catch { return [] }
  }
  const currentScenes = names(current.sceneAssets ?? current.scene_assets)
  const previousScenes = names(previous.sceneAssets ?? previous.scene_assets)
  if (!currentScenes.length || JSON.stringify(currentScenes) !== JSON.stringify(previousScenes)) return false
  if (JSON.stringify(names(current.characters)) !== JSON.stringify(names(previous.characters))) return false
  const presenceSignature = (shot) => {
    const value = shot.characterPresence ?? shot.character_presence_json
    if (value === undefined || value === null || value === '') return null
    try {
      const entries = Array.isArray(value) ? value : JSON.parse(value)
      return Array.isArray(entries) ? JSON.stringify(entries.map((entry) => [entry?.name, entry?.mode, [...(entry?.parts || [])].sort()]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))) : null
    } catch { return null }
  }
  if (presenceSignature(current) !== presenceSignature(previous)) return false
  return true
}

// 转场手法的兑现词表（机检 QG_TRANSITION_TECHNIQUE_UNEXECUTED 用）：
// Skill C12 —— 手法名不得裸写进投喂稿，必须在镜行里落成可执行的画面动作。
// 每条只收「画面里真能看见」的词，不收手法名本身（否则自我兑现、机检恒过）。
export const TECHNIQUE_EXECUTION_WORDS = Object.freeze({
  occlusion: ['遮挡', '擦过镜头', '糊满画面', '擦镜', '掠过镜头', '前景走过', '车驶过'],
  dissolve: ['叠化', '淡入淡出', '画面渐隐', '渐显', '画面渐变'],
  // 不收裸「甩」：动作描述里「甩开胳膊/甩袖」会被误判成已兑现。
  whip_pan: ['甩镜', '甩向', '甩至', '急摇', '运动模糊', '横向急转'],
  // 不收裸「全白/全黑」：布景与服化道描述里会正常出现。
  flash: ['闪白', '闪黑', '画面全白', '画面全黑', '黑场'],
  frame_in_frame: ['屏幕里', '手机屏', '镜中', '取景器', '画框内', '相框里', '监视器'],
  j_cut: ['声音先入', '先于画面', '画外先响', '脚步声先'],
  l_cut: ['声音延续', '声音尾巴', '余音延续', '画外延续'],
  sound_bridge: ['贯穿', '横跨两场', '由远及近', '声音桥'],
  ellipsis: ['已是', '转眼', '三日后', '翌日', '时过', '若干年后'],
  contrast: ['对切', '直接相接', '与此同时', '另一边'],
  match_action: ['同一个动作', '同样的动作', '动作接续', '延续同一动作'],
  graphic_match: ['同一位置', '同形', '弧线对上', '圆形重合', '构图重合'],
  eyeline_match: ['视线落点', '看向的方向', '所看之处', '望向他看的方向'],
})

// 尾帧接力必须由分镜明确声明。空值不再被平台解释为连续承接，
// 因为空值也可能只是原始分镜没有填写转场字段；此时应让 H3 按本镜
// 的构图和资产自主生成。跨场/同场均由同一个字段决定，不追加平台语义。
// 技巧型：align 类仍需画面接上（挂锚），swallow 类靠画面内过渡吞掉接缝（不挂锚）。
export function shouldCarryContinuityToNextShot(nextShot) {
  const p = parseTransition(nextShot?.transition_in ?? nextShot?.transitionIn)
  if (p.className === 'continuity') return true
  if (p.className === 'technique') return p.technique?.kind === 'align'
  // D 锁③ 空镜过渡：kind='empty'，独立段承接情绪/时空/声桥，不挂尾帧锚
  return false
}

// 是否 D 锁③ 空镜过渡（用于配额机检：单集 ≤3 处）
export function isEmptyTransition(value) {
  const p = parseTransition(value)
  return p.className === 'technique' && p.technique?.kind === 'empty'
}

// 计数单集空镜数量超配（返回 []=合规 / [{shotNumber, technique, count, max}]）
export function countEmptyTransitionsOverQuota(shots, max = EMPTY_SHOT_MAX_PER_EPISODE) {
  if (!Array.isArray(shots) || shots.length === 0) return []
  const hits = []
  let count = 0
  for (const s of shots) {
    if (isEmptyTransition(s.transition_in ?? s.transitionIn)) {
      count += 1
      if (count === max + 1) {
        // 第 max+1 个起逐个报（前 max 个合规，超出才告警）
        const p = parseTransition(s.transition_in ?? s.transitionIn)
        hits.push({
          shotNumber: s.shot_number || s.shotNumber || '',
          technique: p.technique?.label || '',
          count,
          max,
        })
      }
    }
  }
  return hits
}

// 合成接缝决策【单一事实源】（L22，2026-10-10 从 generate-post.js 提取）：声明与实际
// 锚状态双查——transition_in 声明承接只代表"应该挂锚"，成片是否真带着上一镜尾帧锚产出
// 要看 continuity_url（出片时上一镜未就绪/旧版出片 → 无锚自主构图）。给两段本无连续性
// 的成片做叠化 = 鬼影/双重曝光错位，必须降级硬切并告警。
// 返回 { dissolve, fadeSec, degraded }：degraded ∈ '' | 'gap' | 'unanchored'
//   gap        —— 接缝跨缺镜（上一镜无成片），即使 fade='all' 也不叠化（M1）
//   unanchored —— 声明承接但成片无锚记录，降级硬切（重出本镜可恢复）
export function decideSeamDissolve(cur, { fade = true, seamAcrossGap = false, defaultFade = 0.5, sameSceneFade = 0.3 } = {}) {
  if (seamAcrossGap) return { dissolve: false, fadeSec: defaultFade, degraded: 'gap' }
  if (fade === false) return { dissolve: false, fadeSec: defaultFade, degraded: '' }
  if (fade === 'all') return { dissolve: true, fadeSec: defaultFade, degraded: '' }
  if (!shouldCarryContinuityToNextShot(cur)) return { dissolve: false, fadeSec: defaultFade, degraded: '' }
  if (String(cur?.continuity_url || '').trim()) return { dissolve: true, fadeSec: sameSceneFade, degraded: '' }
  return { dissolve: false, fadeSec: defaultFade, degraded: 'unanchored' }
}

// ── 客观信号接力（不依赖 transition_in 显式标注）──────────────────────
// 分镜生成可能漏填 transition_in，但同一场景内相邻镜头的“开场状态=上一镜
// 收尾状态”是结构化、近乎零误判的客观证据。以下函数据此兜底，C 端无感。

function normalizeStateText(value) {
  return String(value || '')
    .replace(/@/g, '')
    .replace(/[，。、；;:：\s]+/g, '·')
    .replace(/^[·]+|[·]+$/g, '')
    .trim()
}

// 按 “@角色=状态” 拆成 { 角色名: Set(状态token) }
function parseStateByCharacter(value) {
  const out = {}
  const text = String(value || '').trim()
  if (!text) return out
  for (const part of text.split(/[；;]/)) {
    const m = part.match(/@?([^=]+)=(.*)/)
    if (!m) continue
    const name = m[1].trim()
    const tokens = m[2].split(/[·，,、\s]+/).map((s) => s.trim()).filter(Boolean)
    out[name] = new Set(tokens)
  }
  return out
}

function jaccard(a, b) {
  if (!a.size && !b.size) return 0
  let inter = 0
  for (const x of a) if (b.has(x)) inter++
  return inter / (a.size + b.size - inter)
}

// 本镜开场状态是否承接上一镜收尾状态：先比规范化全文，再做角色级 token 重合
function stateCarriesOver(curIn, prevOut) {
  const ci = String(curIn || '').trim()
  const po = String(prevOut || '').trim()
  if (!ci || !po) return false
  if (normalizeStateText(ci) === normalizeStateText(po)) return true
  const prevMap = parseStateByCharacter(po)
  const curMap = parseStateByCharacter(ci)
  const names = Object.keys(prevMap)
  if (!names.length) return false
  let hits = 0
  for (const n of names) {
    const target = curMap[n]
    if (target && jaccard(prevMap[n], target) >= 0.7) hits++
  }
  return hits >= Math.ceil(names.length * 0.8)
}

function sameScene(cur, prev) {
  const cs = cur?.storyboard_scene_id ?? cur?.storyboardSceneId
  const ps = prev?.storyboard_scene_id ?? prev?.storyboardSceneId
  if (cs != null && cs === ps) return true
  try {
    const a = JSON.parse(cur?.scene_assets || '[]')
    const b = JSON.parse(prev?.scene_assets || '[]')
    if (a.length && a.length === b.length && a.every((x) => b.includes(x))) return true
  } catch { /* ignore */ }
  return false
}

function timeAdjacent(cur, prev) {
  const pe = Number(prev?.end_time ?? prev?.endTime)
  const cs = Number(cur?.start_time ?? cur?.startTime)
  if (Number.isFinite(pe) && Number.isFinite(cs)) return Math.abs(pe - cs) <= 0.5
  return false
}

// 客观信号综合判定。调用方须先排除显式硬切。
// carry=true 表示本镜开场客观上延续上一镜收尾，应挂尾帧锚。
export function detectObjectiveContinuity(curShot, prevShot) {
  if (!curShot || !prevShot) return { carry: false, reason: 'missing-shot' }
  const sceneOk = sameScene(curShot, prevShot)
  const timeOk = timeAdjacent(curShot, prevShot)
  const stateOk = stateCarriesOver(
    curShot.world_state_in ?? curShot.worldStateIn,
    prevShot.world_state_out ?? prevShot.worldStateOut
  )
  if (stateOk && timeOk) return { carry: true, reason: sceneOk ? 'scene-time-state' : 'time-state' }
  return { carry: false, reason: `scene=${sceneOk},time=${timeOk},state=${stateOk}` }
}
