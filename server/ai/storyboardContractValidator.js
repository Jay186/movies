import { parseDialogue, parseDialogueDetailed } from './dialogue.js'
import { parseSemanticArray, resolveCharacterVisibility } from './shotSemantics.js'
// 剧本场次切分（叶子模块，零依赖）：放 doubao.js 会因「doubao → 本校验器」形成循环引用
import {
  parseScriptSceneBlocks,
  extractScriptDialogue,
  matchScriptBlock,
  storyboardDurationBudgetIssues,
  normDialogueText,
  dialogueTextMatches,
} from './scriptBlocks.js'
import { offscreenStateSubjects, stateSubjects, splitStateEntries, filterOffscreenStateEntries, OFFSCREEN_STATE_MARKERS_CN } from './videoSemantics.js'
// 表演行四段判据族（perfGoalSegs / GOAL_EN_NONE_RE / GOAL_ZH_NONE_SEG_RE）已下沉到
// shared.js（2026-11-11），由 shotEnglish 空段机械保真闸消费（2026-11-22 校验器侧英文判据
// 随中英双轨退役后本文件不再使用）。
import { config } from '../config.js'
import { ruleIdForCode } from './ruleRegistry.js'
import { isHardCutTransition, isContinuityTransition, parseTransition, TECHNIQUE_EXECUTION_WORDS, hasExplicitTailHold } from './postHooks.js'
import { finalFrameHasUndeclaredChinese } from './shotEnglish.js'
import { dialogueTimingIssues, dialogueTailHoldSeconds } from './dialogueTiming.js'
import { applyShotTimingPlan, shotTimingEvaluation, reactionPacingIssues } from './shotTimingPlan.js'
import { ACTION_LIMB_VERBS, ACTION_TRAVEL_VERBS } from './storyboardRules.js'
import { quantGuardrailWarnings, SEAM_TRANSITION_WORDS } from './quantGuardrails.js'
// 演出层级判据：主镜/辅助镜由 shotRole 判定（只认角色标记，不再依赖情绪锚点签名表）。
// 锚点→核心机位组合的签名核销已于 2026-11-22 随情绪锚点退役删除。
import { isMainAnchorShot } from './anchorSignatures.js'
import { splitActionClauses, validateActionIntent } from './actionIntent.js'
// 段级「绝对方位 ↔ 画面方位」映射唯一性判据（2026-10-23）：零依赖叶子模块，
// 只做中文语言事实的识别，不查库、不反向依赖本文件（避免循环 import）。
import {
  collectSegmentBindings,
  findBlockingAbsSideConflicts,
  blockingAbsSideConflictMessage,
  findBlockingWsiFacingConflicts,
  blockingWsiFacingConflictMessage,
  findBlockingSpeakerBackConflicts,
  blockingSpeakerBackConflictMessage,
  scanAbsDirections,
  cameraDirectionOf,
  findFrameSideMirrors,
  SIDE_LABEL,
} from './blockingDirection.js'
import { recordAlert } from './alerts.js'
import { validateShotStates, normalizeLocationRefs, parseStateArray, stateValue } from '../../shared/storyboardState.js'
import { createPhysicalStateLedger, preparePhysicalStateLedger, advancePhysicalStateLedger } from './storyboardStateContinuity.js'
import { hasMotionState } from './stateModifiers.js'
import { normalizeSceneAssetName, sceneAssetNameHasStructuredMeta } from './assetTypes.js'
import { validateContinuityGovernance } from './continuityGovernance.js'
export { validateContinuityGovernance } from './continuityGovernance.js'

// 时长边界读 config（与分镜生成 / 出片 / 补全共用同一口径），不在此处另写副本。
const H3_MIN_DURATION = config.storyboard?.durationMin ?? 4
const H3_MAX_DURATION = config.storyboard?.durationMax ?? 15
// 动词密度上限读 config（与生成期提示词 actionDensityRule 第 5 条同源，单一口径）；
// 词表从 storyboardRules 导入（唯一事实源，提示词文本与机检共用一张表，防漂移）。
const ACTION_VERB_DENSITY_MAX = Number(config.storyboard?.actionVerbDensityMax) || 0.6

// 画风声明判据（单一事实源）：校验两处闸门与 doubao 注入前判重共用同一正则。
// 2026-10-20 补连字符复合写法：模型常写 "Ghibli-style hand-drawn animation"（X-style），
// 原正则只认「空格 + style」，把已声明画风误判为未声明，确认分镜被误拦（ep32 场3 四镜实证）。

const valueOf = (obj, ...keys) => {
  for (const key of keys) {
    if (obj?.[key] !== undefined && obj?.[key] !== null) return obj[key]
  }
  return undefined
}

const textOf = (obj, ...keys) => String(valueOf(obj, ...keys) ?? '').trim()

function arrayOf(value) {
  if (Array.isArray(value)) return value
  if (value == null || value === '') return []
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function nameArray(value) {
  return arrayOf(value).map((item) => {
    if (typeof item === 'string') return item.trim()
    return String(item?.name ?? item?.title ?? '').trim()
  }).filter(Boolean)
}

function numberOf(value, fallback = NaN) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function pushIssue(bucket, code, message, shot = null, extra = {}) {
  const ruleId = ruleIdForCode(code)
  bucket.push({
    code,
    ...(ruleId ? { ruleId } : {}),
    message,
    shotNumber: shot?.shotNumber || shot?.shot_number || '',
    ...extra,
  })
}

function shotRows(document) {
  const rows = []
  for (const [sceneIndex, scene] of (Array.isArray(document?.scenes) ? document.scenes : []).entries()) {
    for (const [shotIndex, raw] of (Array.isArray(scene?.shots) ? scene.shots : []).entries()) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
      rows.push({
        ...raw,
        sceneNumber: scene.sceneNumber ?? scene.scene_number ?? sceneIndex + 1,
        shotNumber: raw.shotNumber ?? raw.shot_number ?? `${sceneIndex + 1}-${shotIndex + 1}`,
      })
    }
  }
  return rows
}

function assetNames(context = {}) {
  const names = (key, aliases = []) => {
    const source = context[key] ?? aliases.flatMap((a) => context[a] || [])
    return new Set((source || []).map((item) => {
      if (typeof item === 'string') return item.trim()
      return String(item?.name ?? item?.title ?? '').trim()
    }).filter(Boolean))
  }
  return {
    characters: names('characters'),
    scenes: names('scenes', ['sceneTitles']),
    props: names('props'),
  }
}

function assetImageMap(context = {}) {
  const mapFor = (key, aliases = []) => {
    const source = context[key] ?? aliases.flatMap((a) => context[a] || [])
    return new Map((source || []).map((item) => {
      if (typeof item === 'string') return [item.trim(), '']
      return [String(item?.name ?? item?.title ?? '').trim(), String(item?.image_url ?? item?.imageUrl ?? '').trim()]
    }).filter(([name]) => name))
  }
  return {
    characters: mapFor('characters'),
    scenes: mapFor('scenes', ['sceneTitles']),
    props: mapFor('props'),
  }
}

export function parseActionPoints(actionNote) {
  const text = String(actionNote || '')
  const points = []
  const re = /(?:\bAt\s*|\baction\s*(?:at)?\s*|(?:动作|开始|转折)\s*)(\d+(?:\.\d+)?)\s*s?/gi
  let match
  while ((match = re.exec(text))) points.push(Number(match[1]))
  return points.filter((v, i) => i === 0 || v !== points[i - 1])
}

// R4d 用：actionNote 里肢体动作动词出现次数（长词优先遮蔽，防「凑近」被 凑+凑近 双计）。
// 口径与生成期提示词 actionDensityRule 第 5 条一致：动词总数 ÷ 时长 ≤ 0.6。
export function countLimbVerbs(actionNote) {
  // 非动作词里的动词字样先遮蔽（2026-12-09 ep51 实测：「圆滚滚」被计成「滚」、「嗅探」被计成「探」）。
  const text = String(actionNote || '').replace(/圆滚滚|嗅探/g, (word) => '\u0000'.repeat(word.length))
  if (!text) return 0
  let masked = text
  let count = 0
  for (const verb of [...ACTION_LIMB_VERBS].sort((a, b) => b.length - a.length)) {
    let idx = masked.indexOf(verb)
    while (idx !== -1) {
      count++
      masked = masked.slice(0, idx) + '\u0000'.repeat(verb.length) + masked.slice(idx + verb.length)
      idx = masked.indexOf(verb)
    }
  }
  return count
}

// R4e/R4f 用：把 actionNote 按时间标记切成拍点，逐拍判定「谁在发力」。
// 口径 = 段内切第 14 条信号①/② + 【单镜动作密度】第 2 条（两处规则文本同源，此处是它俩的机检实现）：
//   · 发力拍 = 含【位移动词】且**不是保持拍**的拍点（保持拍语义是「维持上一拍的状态」，
//     第 14 条明确不计；不排除会把「保持坐姿」里的「坐」误算成一次发力）；
//   · 微动作（转头/缩肩/发抖/竖耳）是反应不是发力，不计；
//   · 发力主体 = 拍点文本里第一个 @角色（平台契约：角色一律 @ 前缀，见 integratedModulesRule）；
//     拍点无 @名（如「两个团子一起滚到枕头上」）时主体留空，不打断主体序列。
// 通用性：只依赖 @ 前缀契约与动词表，不含任何角色名/剧集名——换剧本同样成立。
const BEAT_SPLIT_RE = /\d+(?:\.\d+)?\s*[-~–—]\s*\d+(?:\.\d+)?\s*s|At\s*\d+(?:\.\d+)?\s*s|末\s*\d+(?:\.\d+)?\s*s/gi
const HOLD_BEAT_RE = /保持|静止|不动|停住|维持|定住/
export function detectEffortBeats(actionNote) {
  const text = String(actionNote || '')
  if (!text) return { effort: [], switches: [], travelBeats: 0 }
  const beats = text.split(BEAT_SPLIT_RE).map((s) => s.trim()).filter(Boolean)
  const effort = []
  for (const beat of beats) {
    if (HOLD_BEAT_RE.test(beat)) continue
    const travel = ACTION_TRAVEL_VERBS.filter((v) => beat.includes(v))
    if (!travel.length) continue
    const subject = beat.match(/@([^\s@，。；,、]{1,8})/)?.[1] || ''
    effort.push({ subject, verbs: travel })
  }
  const switches = []
  for (let i = 1; i < effort.length; i++) {
    const prev = effort[i - 1].subject
    const cur = effort[i].subject
    if (prev && cur && prev !== cur) switches.push(`${prev}→${cur}`)
  }
  return { effort, switches, travelBeats: effort.length }
}

// R9 用：所有以秒为单位的时间数字（单点「At 2.0s」+ 区间「0-1.5s」上界 + 中文区间
// 「5—6s」上界）。尾部倒数「末 Ns」豁免（倒数语义天然合法），故不参与越界判定。
const TIME_DIGIT_RE = /(\d+(?:\.\d+)?)\s*s\b/gi
const TIME_RANGE_RE = /\d+(?:\.\d+)?\s*[-~–—]\s*(\d+(?:\.\d+)?)\s*s/gi
const TAIL_PHASE_RE = /(?:末|final|last|through\s+the\s+final|during\s+the\s+final)\s*\d+(?:\.\d+)?\s*s/gi
export function parseActionTimeUpperBounds(actionNote) {
  const text = String(actionNote || '')
  if (!text) return []
  const tailStripped = text.replace(TAIL_PHASE_RE, '')
  const points = []
  let m
  while ((m = TIME_RANGE_RE.exec(tailStripped))) points.push(Number(m[1]))
  while ((m = TIME_DIGIT_RE.exec(tailStripped))) points.push(Number(m[1]))
  return points.filter((v, i, a) => a.indexOf(v) === i)
}

// 区间拍点下界（重定基安全判据用，2026-10-31）：「7-9s」平移 -8s 会产出「-1-1s」这类
// 负数时间文本——上界判据（parseActionTimeUpperBounds）看不见下界。调用方平移前必须
// 校验所有下界 - offset ≥ 0，不满足即放弃平移（保守：维持原状，由越界报错兜底）。
const TIME_RANGE_LOWER_RE = /(\d+(?:\.\d+)?)\s*[-~–—]\s*\d+(?:\.\d+)?\s*s/gi
export function parseActionTimeLowerBounds(actionNote) {
  const text = String(actionNote || '')
  if (!text) return []
  const tailStripped = text.replace(TAIL_PHASE_RE, '')
  const points = []
  let m
  while ((m = TIME_RANGE_LOWER_RE.exec(tailStripped))) points.push(Number(m[1]))
  for (const point of tailStripped.matchAll(/\bAt\s*(-\d+(?:\.\d+)?)\s*s?\b/gi)) points.push(Number(point[1]))
  return points.filter((v, i, a) => a.indexOf(v) === i)
}

// 拍点重定基（auto-fix 用）：把 actionNote 里所有秒数统一减 offsetSec。
// R9 判定拍点用了场次/全片相对时间时，由维护器调用本函数做确定性文本平移。
// 保持原小数位数（6.0→1.0 形态一致）；「末 Ns」不匹配任一模式，天然不动。
// 纯文本变换——是否真要平移、平移是否合法由调用方判据保证，本函数不校验。
export function rebaseActionTimeText(actionNote, offsetSec) {
  const off = Number(offsetSec) || 0
  const text = String(actionNote || '')
  if (!off || !text) return text
  const fmt = (raw) => {
    const dec = Math.min((String(raw).split('.')[1] || '').length, 2)
    let s = (Math.round((Number(raw) - off) * 100) / 100).toFixed(dec)
    if (/^-0\.?0*$/.test(s)) s = '0'
    if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '')
    return s
  }
  // 「末 Ns / final Ns」是尾部倒数语义，不参与平移——用占位符保护，最后还原。
  const tails = []
  const work = text.replace(TAIL_PHASE_RE, (m) => { tails.push(m); return `\u0000T${tails.length - 1}\u0000` })
  // 一条正则交替分支同时吃区间和单点（区间分支在前优先匹配），避免单点分支二次匹配区间输出。
  const rebased = work.replace(
    /(\d+(?:\.\d+)?)(\s*)([-~–—])(\s*)(\d+(?:\.\d+)?)\s*s\b|(\d+(?:\.\d+)?)\s*s\b/gi,
    (_m, a, sp1, dash, sp2, b, c) => dash
      ? `${fmt(a)}${sp1}${dash}${sp2}${fmt(b)}s`
      : `${fmt(c)}s`,
  )
  return rebased.replace(/\u0000T(\d+)\u0000/g, (_, i) => tails[Number(i)])
}

// 4a 主动作超载降级（2026-11-05，生成边界确定性兜底）：契约（skillContract actionNote
// 一镜一主动作纪律，2026-12-22 核查修正：并非官方条文，官方指南只要求切镜引入新信息）
// 要求一镜只放一个主要动作、第二个主动作必须拆新切点——LLM 不遵守时由
// normalizeStoryboard 调用本函数：保留**首个**独立主动作时间戳，去掉后续全部同类
// 时间戳 token（判据与 parseActionPoints 完全同源、同一正则口径）。被去戳的动作文本
// 原样保留，成为无时刻的附带动作描述（正合契约「反应拍/微动作/保持拍可随主动作附带，
// 不另起主动作时间戳」）。纯文本变换——是否触发由调用方判据保证（points>1），
// 本函数不校验语义；「末 Ns」不匹配任一模式，天然不动；区间拍（0-1.5s）无 lead 词，
// 同样不动。实测教训：4s 镜 3 拍点 + 1 台词 → H3 丢拍/压缩/乱序（段436 根因之一）。
export function demoteExtraActionBeats(actionNote) {
  const text = String(actionNote || '')
  if (!text) return { text: '', demoted: 0 }
  const STAMP_RE = /(?:\bAt\s*|\baction\s*(?:at)?\s*|(?:动作|开始|转折)\s*)\d+(?:\.\d+)?\s*s?\b/gi
  let seen = 0
  let demoted = 0
  const out = text.replace(STAMP_RE, (full) => {
    seen++
    if (seen === 1) return full
    demoted++
    return ''
  })
  if (!demoted) return { text, demoted: 0 }
  // 去戳后的标点/空格收缩：防止「，X，」间残留空串、叠标点、中文标点后拖空格
  const cleaned = out
    .replace(/\s{2,}/g, ' ')
    .replace(/([，、；。])\s*([，、；。])/g, '$1')
    .replace(/([，、；。])\s+(?=[^\s])/g, '$1')
  return { text: cleaned, demoted }
}

function hasChinese(text) {
  return /[\u3400-\u9fff]/.test(String(text || ''))
}

function stateTokens(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9\u3400-\u9fff]+/g, ' ').trim()
}

// finalFrame is English while worldStateOut is intentionally compact Chinese.
// Compare only stable, language-independent composition anchors instead of raw
// word overlap (which produces false mismatches for every bilingual shot).
//
// en 字段：每个锚点的英文补齐短语（管线自愈 storyboardMaintenance.computeFinalFrameAnchorPatch
// 复用本词表做确定性修复——提示词已写规范但模型仍会跑偏，自愈不依赖模型自觉）。
// facing/holding 两个锚点的 en 是兜底值，自愈侧会优先从 worldStateOut 的中文方向 /
// worldStateOutEn 的原句里解析更精确的短语。
export function stateAnchorRequirements(text) {
  const source = String(text || '').toLowerCase()
  const requirements = []
  const add = (name, pattern, en) => requirements.push({ name, pattern, en })

  // 方向语境剥离（2026-11-04 ep47 六镜全中实证）：「面朝左侧/朝向右边」里的左/右是
  // 朝向不是画面位置。位置锚判定前先剥掉方向短语，否则 wso「面朝左侧」会凭空要求
  // finalFrame 出现 "at frame left" 位置锚——而末帧实际写的是 "facing left"（朝向，
  // 由 facing 锚覆盖），六镜全误报 FINAL_FRAME_STATE_MISMATCH，确认门禁被卡死。
  const positional = source.replace(/(?:面朝|面向|朝向|朝着|背朝|背向)[^，。；;·]*/g, '')

  // 左右与中央同口径收紧（2026-11-09 ep47 实证）：「地毯右侧/床沿左侧」是场景绝对方位
  // （契约·单一方位权威：wso 只写依托物，画面侧位归 finalFrame），裸词命中会把场景方位
  // 误判成画面位置要求——近景单人构图像 center frame 的合法末帧被判缺 frame-right，自愈
  // 补不进 → anchorHealConflict 永不归档。只认画面/镜头/构图/取景限定词，与 frame-center 同源。
  if (/(?:画面|镜头|构图|取景)(?:的)?(?:左|左侧|左边)/.test(positional)) add('frame-left', /(?:at|on|near|positioned\s+(?:at|on))\s+(?:the\s+)?(?:far\s+)?left(?:\s+side|\s+edge)?|frame\s+left|left\s+of\s+frame|occupying\s+the\s+(?:far\s+)?left/i, 'at frame left')
  if (/(?:画面|镜头|构图|取景)(?:的)?(?:右|右侧|右边)/.test(positional)) add('frame-right', /(?:at|on|near|positioned\s+(?:at|on))\s+(?:the\s+)?(?:far\s+)?right(?:\s+side|\s+edge)?|frame\s+right|right\s+of\s+frame|occupying\s+the\s+(?:far\s+)?right/i, 'at frame right')
  // 「中央/中心」必须带画面限定词才算画面位置（2026-11-05 段424 六镜实证）：分镜的
  // world_state_out 写的是**房间**位置「客厅中央」，裸中央被当成画面位置要求后，校验器要求
  // finalFrame 出现 frame-center 锚，自愈又把 "at frame center" 追加到已经如实写了
  // "at right frame" 的末帧句尾——同一句里两个互斥位置，且与分镜内容相反。
  // 房间/场地/建筑内部的位置词一律不算画面位置；只认画面、镜头、构图、取景、居中。
  if (/(?:画面|镜头|构图|取景)(?:的)?(?:中央|中心)|中央构图|居中构图|居中/.test(positional)) add('frame-center', /(?:at|near|in)\s+(?:the\s+)?center(?:\s+of\s+the\s+frame)?|center\s+frame|frame\s+center|central(?:ly)?|in\s+the\s+middle|middle\s+of\s+the\s+frame/i, 'at frame center')
  if (/(坐|蹲)/.test(source)) add('seated', /\b(?:sit(?:s|ting)?|seated|crouch(?:es|ing)?|perch(?:e|es|ed|ing)?)\b|perched\s+on/i, 'seated')
  // 站姿是形态类目而非静止状态：同一状态条目写了奔跑/行走等运动态时，不再要求
  // finalFrame 出现 standing 锚，避免自愈把它追加成静止指令（2026-10-26 seg-240）。
  const hasStationaryStanding = source.split(/[;；]+/).some((entry) => /(站|立)/.test(entry) && !hasMotionState(entry))
  if (hasStationaryStanding) add('standing', /\bstand(?:s|ing)?\b|\bon\s+(?:their|her|his)\s+feet\b|\bupright\b/i, 'standing')
  if (/(跪)/.test(source)) add('kneeling', /\bkneel(?:s|ing)?\b|on\s+(?:their|her|his)\s+knees\b/i, 'kneeling')
  if (/(趴|俯卧)/.test(source)) add('prone', /\bprone\b|face\s+down(?:ward)?|\blying\s+on\s+(?:its|his|her|their|the)\s+front\b/i, 'face down')
  if (/(躺|卧)/.test(source)) add('lying', /\b(?:lie|lies|lying|laid)\b|lying\s+down|\breclin(?:e|es|ed|ing)\b|stretched\s+out|\bcurl(?:s|ed|ing)?\b|\bcurls?\s+into\s+a\s+(?:tight\s+|rounder\s+|round\s+)?ball/i, 'lying down')
  if (/(手空|空手|未持|没有拿|没有持)/.test(source)) add('hands-empty', /(?:hands?|paws?)\s+(?:are\s+)?empty|empty\s+(?:hands?|paws?)|nothing\s+in\s+(?:their|her|his)\s+(?:hands?|paws?)|\bbare\s+(?:hands?|paws?)\b/i, 'hands empty')
  if (/(手持|拿着|握着|抱着|双手持)/.test(source)) add('holding', /\bhold(?:s|ing)?\b|grasp(?:s|ing)?|carry(?:ing|ies)?|cradl(?:e|es|ing)\b|\bclutch(?:es|ed|ing)?\b|\bgrip(?:s|ping|ped)?\b|\bclasp(?:es|ed|ing)?\b/i, 'holding')
  if (/(背对|背向)/.test(source)) add('back-to-camera', /back\s+to\s+(?:the\s+)?camera|facing\s+away|with\s+their\s+back\s+to|(?:seen|viewed)\s+from\s+behind|\brear\s+view\b/i, 'back to the camera')
  if (/(面向|面朝|朝向|朝着)/.test(source)) add('facing', /\bfacing\b|gazing\s+toward|looking\s+toward|turned\s+toward|\bfaced\s+toward\b|orient(?:ed)?\s+toward/i, 'facing forward')
  return requirements
}

// 受限事实关键词表：与生成器实际用词对齐（2026-10-08 前白名单过窄导致达标描述整批误报；
// 2026-11-02 ep41 再实证补：受限/闭塞/壁障/密不透风/压迫——「视线纵深受限，两侧草浪向内闭合压迫」
// 这类合格证据被漏判成 WEAK）。
// export 为 SPACE_CONSTRAINED_RE 并抽出 spaceEvidenceConstrained 纯函数（B2，2026-11-03）：
// auto-fix 的弱证据覆盖判据（episodes.js autoFixSpaceFields）必须与本表同源，
// 两份词表漂移会出现"校验器判弱、修复器判强"的死循环。
const SPACE_CONSTRAINED_RE = /(夹持|夹住|狭窄|窄道|窄巷|狭道|逼仄|只容|仅容|勉强|有遮挡|半封闭|围合|受限|闭塞|壁障|密不透风|压迫|两侧.*(?:墙|建筑|崖|壁)|头顶.*树冠|岩壁|崖壁|峭壁|山壁|陡壁)/i

// 证据是否陈述了夹持/遮挡/通行受限事实（含否定豁免与让步豁免，与 validateSpace 同口径）。
export function spaceEvidenceConstrained(evidence) {
  // 否定豁免（2026-10-28）：「无夹持」「没有遮挡物」是否定事实，不是受限证据。
  // 逐分句判：命中词前 6 字内以 无/未/不/没 等否定词收尾、或「没有…、…、」顿号列表收尾，该分句不算受限。
  // 让步豁免（2026-10-29）：围合/环抱/环绕 只是"被围栏/草围住"的形式描述，同份证据里
  // 明写视野开阔/无遮挡/开敞/露天时仍是开放空间——「铁栏与高草围合但视野开阔」不该判 O1 矛盾。
  return String(evidence).split(/[，。；;,.]/).some((clause) => {
    const m = clause.match(SPACE_CONSTRAINED_RE)
    if (!m) return false
    if (/^(?:围合|环抱|环绕|围绕)$/.test(m[1]) && /视野开阔|无遮挡|开敞|露天|无顶棚/.test(evidence)) return false
    const before = clause.slice(Math.max(0, m.index - 6), m.index)
    return !/(?:无|未|不|没|毫无|并无)[^，。；]{0,4}$/.test(before) && !/没有[^，。；]*、$/.test(before)
  })
}

function validateSpace(shot, errors, warnings) {
  const type = textOf(shot, 'spaceType', 'space_type')
  const evidence = textOf(shot, 'spaceEvidence', 'space_evidence')
  if (!type || !evidence) {
    pushIssue(errors, 'SPACE_PAIR_REQUIRED', 'spaceType 与 spaceEvidence 必须成对填写', shot)
    return
  }
  if (!/^(S[1-4]|O[12]|X)$/.test(type)) {
    pushIssue(errors, 'SPACE_TYPE_INVALID', `空间类型 ${type} 不属于 S1-S4/O1/O2/X`, shot)
    return
  }
  // 受限判定：与 auto-fix 弱证据覆盖共用 spaceEvidenceConstrained（B2 同源，词表/豁免单一事实源）。
  const constrained = spaceEvidenceConstrained(evidence)
  if (type === 'O1' && constrained) pushIssue(errors, 'SPACE_EVIDENCE_CONTRADICTION', 'O1 不能搭配显示夹持、遮挡或半封闭的证据', shot)
  // 词表同义表达误报面实测高（2026-12-27 ep55 3/3 误报：「受墙体限制/局促/狭小」未命中词表）：
  // 按 R 系先例降为 warn 只提示，不进 contract_issues_json.errors 硬拦出片；空间强证据继承修复仍可用。
  if (type === 'O2' && !constrained) pushIssue(warnings, 'SPACE_EVIDENCE_WEAK', 'O2 建议在 spaceEvidence 中说明夹持、遮挡或通行受限事实（当前证据未命中参考词表，可人工判断或一键修复）', shot)
  if (type.startsWith('S') && /(露天|河滩|山崖|森林|街道|户外|室外)/i.test(evidence)) {
    pushIssue(errors, 'SPACE_INDOOR_OUTDOOR_CONTRADICTION', `${type} 的证据描述为室外空间`, shot)
  }
}

// 参考图缺失只提示（warning），不阻断分镜保存/确认/出片：图是可选增强，文字描述才是必需输入。
// 出片侧 collector 会把无图资产保留为文字主体（详见 compileShot.createRefCollector）。
function validateAssets(shot, names, errors, warnings, context = {}) {
  const images = assetImageMap(context)
  // 场景资产空声明检查（2026-10-29）：镜头不挂任何场景 → 出图没有空间底图参考，背景全靠文字猜；
  // 且提取漏建场景（机位跨门槛这类隐蔽线索，ep41「一二追过门槛…侧身挤进去」实证）会在这里
  // 静默溜过——漏掉的空间只要被镜头用到，就应当在此现形（对任何剧本写法成立的兜底网）。
  // 只发 warning 不阻断：纯特写/黑场/转场可能确实无空间属性；名字与 id 两种挂法都算已声明。
  const sceneNamesDeclared = arrayOf(valueOf(shot, 'sceneAssets', 'scene_assets'))
    .map((value) => (typeof value === 'string' ? value.trim() : String(value?.name ?? value?.title ?? '').trim()))
    .filter(Boolean)
  const rawSceneIds = valueOf(shot, 'scene_ids_json', 'sceneIds')
  let sceneIdsDeclared = false
  if (Array.isArray(rawSceneIds)) sceneIdsDeclared = rawSceneIds.length > 0
  else if (rawSceneIds != null) {
    const s = String(rawSceneIds).trim()
    sceneIdsDeclared = s !== '' && s !== '[]' && s !== '""'
  }
  if (!sceneNamesDeclared.length && !sceneIdsDeclared) {
    pushIssue(warnings, 'SCENE_ASSET_NOT_DECLARED', '本镜未声明任何场景资产：出图时该镜没有空间底图参考，背景全靠文字猜。若本镜发生在已有场景内，请挂对应场景；纯特写/黑场/转场可忽略', shot)
  }
  const checks = [
    ['characters', 'CHARACTER_ASSET_MISSING'],
    ['sceneAssets', 'SCENE_ASSET_MISSING'],
    ['propAssets', 'PROP_ASSET_MISSING'],
  ]
  // 跨空间挂载判据必须与出片侧（compileShot.collectShot 的场景分支）逐字同源：
  // 组名一律取自 scene_analysis.spatial_group——它是出图侧串行锁实际使用的源
  // （generate-image.js:1149 → resolveSceneSpatialGroup → 读本表本列），判据与图的生成
  // 方式同源。scenes.spatial_context.group 是另一套（ep7 实测「悬崖峡谷」vs「cliff_canyon」），
  // 用它会把按同组串行出图的两张图判成跨组。
  // 判据：本镜声明的场景资产**彼此同组**（以声明顺序第一条所属组为准）。
  // 原判据是「场景场号 === 本镜场号」，实测拦掉 102 条声明里的 39 条（38%），而同一片
  // 空间的不同视点被一并拦掉（ep7 三个场景资产同属 cliff_canyon 仍互相拦）。
  // 组名为空/未分析 → 不参与判定（与出片侧兜底一致：放行并大声报告，不用拦截把
  // 「零场景锚」这一静默失败再制造一遍——零锚正是本轮 38 镜事故的成因本身）。
  // ★ 跨组永不升 error：回忆/闪回/梦境/平行空间是合法跨空间挂载。
  const sceneGroupOf = (name) => {
    const raw = context.sceneGroups?.get?.(name) ?? context.sceneGroups?.get?.(normalizeSceneAssetName(name))
    return raw == null ? '' : String(raw).trim()
  }
  const sceneGroupsInShot = arrayOf(valueOf(shot, 'sceneAssets', 'scene_assets'))
    .map((value) => (typeof value === 'string' ? value.trim() : String(value?.name ?? value?.title ?? '').trim()))
    .filter(Boolean)
    .map(sceneGroupOf)
    .filter(Boolean)
  const sceneGroupSet = new Set(sceneGroupsInShot)
  const firstSceneGroup = sceneGroupsInShot.length ? sceneGroupsInShot[0] : ''

  for (const [field, code] of checks) {
    const values = arrayOf(valueOf(shot, field, field.replace(/[A-Z]/g, (m) => `_${m.toLowerCase()}`)))
    const set = names[field === 'sceneAssets' ? 'scenes' : field === 'propAssets' ? 'props' : 'characters']
    for (const value of values) {
      const name = typeof value === 'string' ? value.trim() : String(value?.name ?? value?.title ?? '').trim()
      const lookupName = field === 'sceneAssets' && name ? normalizeSceneAssetName(name) : name
      const effectiveName = name && set.has(name) ? name : lookupName
      if (name && !set.has(name) && !set.has(lookupName)) pushIssue(errors, code, `${field} 引用资产「${name}」不在当前集资产表`, shot)
      if (field === 'sceneAssets' && name && sceneAssetNameHasStructuredMeta(name)) {
        pushIssue(warnings, 'SCENE_ASSET_NAME_CONTAINS_META', `场景资产引用「${name}」混入了内外景或时间元信息，建议规范为「${lookupName}」：元信息应留在结构化字段`, shot, { assetName: name, normalizedName: lookupName })
      }
      // 道具参考图可选：有图时正常装配，无图不阻断分镜提取、保存或确认。
      // 参考图是可选的画面增强，不是分镜提取、保存或确认的前置条件：没图时出片走
      // 文字外观定义（compileShot 的纯文字兜底）。只在分镜阶段提示，不阻断生产。
      if (effectiveName && field !== 'propAssets' && context.requireReferenceImages && set.has(effectiveName)) {
        const imageSet = field === 'sceneAssets' ? images.scenes : images.characters
        if (!imageSet.get(effectiveName)) pushIssue(warnings, 'ASSET_REFERENCE_IMAGE_MISSING', `${field} 引用资产「${effectiveName}」没有参考图：分镜照常可用，出片会按文字描述生成该资产外观/空间；补图可提升跨镜一致性`, shot, { assetName: effectiveName, field })
      }
      if (field === 'sceneAssets' && effectiveName) {
        const g = sceneGroupOf(effectiveName)
        // 组集合 ≥2 且本条不属于第一条所属组 = 本镜混挂了两个物理空间。
        const crossSpace = Boolean(g && sceneGroupSet.size >= 2 && g !== firstSceneGroup)
        if (crossSpace) {
          pushIssue(warnings, 'SCENE_ASSET_CROSS_SCENE', `镜 ${shot.shotNumber || shot.shot_number || ''} 的场景「${effectiveName}」与本镜其他场景不在同一物理空间（${g} ≠ ${firstSceneGroup}）：跨空间挂载会让两张不同空间的场景图互相打架。请改挂同一空间的场景，或把该空间补进场景表`, shot, { assetName: effectiveName, group: g, keptGroup: firstSceneGroup, groupsInShot: [...sceneGroupSet] })
        }
      }
    }
  }
}

// 场景空间分组未提供 → 跨空间挂载这一条**完全没校验**。不判定这件事本身必须可见：
// 恒空字段会把门禁伪装成通过（与 dialogue.offscreen 落库被删、全库 0 命中同类事故）。
function warnSceneGroupContext(warnings, context = {}) {
  const hasScenes = (context.scenes?.length || context.sceneTitles?.length)
  if (hasScenes && !context.sceneGroups) {
    warnings.push({
      code: 'SCENE_GROUP_CONTEXT_MISSING',
      message: '未提供场景空间分组（context.sceneGroups：场景名 → scene_analysis.spatial_group），本集跨空间场景挂载未做校验；请由调用方从 scene_analysis 读入后传入',
      shotNumber: '',
    })
  }
}

// ── R8 资产↔画面双向绑定（2026-10-11 治本）────────────────────────────
// 硬要求：「美术资产和画面必须一一对应」。对应是双向的，缺任何一侧都会出片翻车：
//   反向（画面→资产）：画面文本里 @引用 的每个名字都必须能解析到资产表。解析不到的
//     就是「画面里出现了没有美术资产来源的东西」——凭空多出的骑手一二/布布、
//     无出处的蓝色光柱，都是这一侧的漏。
//   正向（资产→画面）：声明的资产必须绑上 ID。没绑 ID 时出片靠「退回名字匹配」兜底，
//     角色一改名参考图就断链（与镜 1-2 骑手消失同源：绑定缺失只能靠字符串运气）。
//
// 匹配走白名单最长前缀归约，不靠正则切分——资产名可含空格与斜杠
// （「雪山窄道 / 崖壁贴壁段」）、英文名可含多个词（「Great White Bear」），
// 任何按空格切 token 的正则都会把它们切断，进而把「已绑定」误报成「悬空」。
function assetWhitelist(context = {}) {
  const set = new Set()
  const add = (item) => {
    if (!item) return
    if (typeof item === 'string') { if (item.trim()) set.add(item.trim()); return }
    const zh = String(item?.name ?? item?.title ?? '').trim()
    const en = String(item?.name_en ?? item?.nameEn ?? item?.title_en ?? item?.titleEn ?? '').trim()
    if (zh) set.add(zh)
    if (en) set.add(en)
  }
  for (const c of (context.characters || [])) add(c)
  for (const s of (context.scenes || [])) add(s)
  for (const p of (context.props || [])) add(p)
  return set
}

// 把「@大白熊右前爪」这类「资产名+部位」无分隔拼接，归约回白名单里的资产名。
// 长名优先（「大白熊」先于「大白」命中），避免短名抢走前缀。
function reduceToAsset(token, names) {
  const source = String(token || '').trim()
  if (!source) return ''
  for (const n of [...names].sort((a, b) => b.length - a.length)) {
    if (source === n || source.startsWith(n)) return n
  }
  return ''
}

// 扫画面文本里所有 @引用，返回解析不到资产表的悬空 token。
export function findUnboundFrameRefs(text, whitelist) {
  const names = whitelist instanceof Set ? whitelist : new Set(whitelist || [])
  if (!names.size) return []
  const source = String(text || '')
  const seen = new Set()
  const unbound = []
  for (const m of source.matchAll(/@/g)) {
    const window = source.slice(m.index + 1, m.index + 49)
    if (reduceToAsset(window, names)) continue
    const token = String(window.split(/[\s·：:=，,。；;\n]/)[0] || '').trim()
    if (token && !seen.has(token)) { seen.add(token); unbound.push(token) }
  }
  return unbound
}

function validateAssetFrameBinding(shot, errors, warnings, context = {}) {
  // 资产清单必须由调用方完整提供（角色 + 场景 + 道具）。只给角色就开查会把
  // 合法的场景 @引用 全打成悬空，因此三类中任一缺失即整体跳过本镜 R8-A。
  const hasFullContext = Array.isArray(context.characters) && Array.isArray(context.scenes) && Array.isArray(context.props)
  if (!hasFullContext) return
  const whitelist = assetWhitelist(context)
  if (!whitelist.size) return

  const unbound = findUnboundFrameRefs([
    perfField(shot, 'description'),
    perfField(shot, 'finalFrame', 'final_frame'),
    perfField(shot, 'worldStateIn', 'world_state_in'),
    perfField(shot, 'worldStateOut', 'world_state_out'),
    // action_note 同样会写 @资产引用（表演/调度层），漏扫会让悬空引用绕过 R8-A。
    perfField(shot, 'actionNote', 'action_note'),
  ].join('\n'), whitelist)
  if (unbound.length) {
    // R 系启发式统一 warn 级（2026-11-02 整改）：可能是导演意图，不计入 error/红条。
    pushIssue(warnings, 'R8_UNBOUND_FRAME_REF',
      `画面文本引用了资产表中不存在的 @${unbound.join('、@')}——画面出现了没有美术资产来源的元素；`
      + `请改为引用已建资产，或到设定页补建该资产后再出片`, shot, { unbound })
  }

  // 正向：声明资产 ↔ ID 绑定。生成阶段（doubao）没有 *_ids_json，跳过；
  // 只扫 DB 行路径，避免把「还没落库」当成「绑定缺失」。
  const checks = [
    ['characters', 'character_ids_json', 'characterIds', 'character'],
    ['sceneAssets', 'scene_ids_json', 'sceneIds', 'scene'],
    ['propAssets', 'prop_ids_json', 'propIds', 'prop'],
  ]
  for (const [camelName, snakeName, camelId, group] of checks) {
    const declared = nameArray(valueOf(shot, camelName, snakeName))
    if (!declared.length) continue
    const rawIds = valueOf(shot, camelId, snakeName)
    if (rawIds === undefined || rawIds === null || String(rawIds).trim() === '') continue
    const ids = arrayOf(rawIds).map(Number)
    if (!ids.length) {
      pushIssue(warnings, 'R8_ASSET_ID_UNBOUND',
        `声明${group === 'character' ? '角色' : group === 'scene' ? '场景' : '道具'} [${declared.join('、')}] 未绑定资产 ID——`
        + `出片只能退回名字匹配取参考图，角色改名即断链`, shot, { group, declared })
      continue
    }
    if (declared.length !== ids.length) {
      pushIssue(warnings, 'R8_ASSET_ID_UNBOUND',
        `声明${group === 'character' ? '角色' : group === 'scene' ? '场景' : '道具'} ${declared.length} 个，但只绑了 ${ids.length} 个 ID——`
        + `未绑定的那几个出片时退回名字匹配，改名即拿不到参考图`, shot, { group, declared, ids })
    }
    // 归属错配最致命：名字与 ID 位置对错位，会把别人的参考图喂给本角色，
    // 画面直接凭空多出另一个角色（1-3 多出骑手一二/布布的可能成因之一）。
    const byId = context.assetNamesById?.[group]
    if (!byId || typeof byId !== 'object') continue
    declared.forEach((name, i) => {
      const resolved = byId[String(ids[i])]
      if (!resolved) return
      if (String(resolved).trim() !== name) {
        // R 系启发式统一 warn 级（2026-11-02 整改）
        pushIssue(warnings, 'R8_ASSET_ID_MISMATCH',
          `${group === 'character' ? '角色' : group === 'scene' ? '场景' : '道具'}位置 ${i} 错配：名字「${name}」绑定的 ID ${ids[i]} 指向「${resolved}」——`
          + `出片会按 ID 取参考图，画面将凭空出现「${resolved}」`, shot, { group, name, id: ids[i], resolved })
      }
    })
  }
}

// ══ 「画面文本 @ 覆盖」类判据的列口径（2026-10-xx 定死，改之前先读）══════════════
// `@` 是**中文侧的创作标记，英文链路主动剥除**：h3PromptTranslator 翻译 description /
// final_frame 前均 `.replace(/@/g, '')`（:786 / :751），compileShot.js:2326 同样剥除。
// 实测 169 个「声明角色 × 镜」配对：description_en 含 `@` 的镜 0/101（169 个配对全缺）。
// 因此这类判据：
//   ① 必须**排除全部英文列**——英文列 `@` 恒为空，建在上面必然全量误报；
//   ② 必须建在**中文多列并集**上——单列会造成假漏。实测同一批配对：
//      description 单列缺 10 / final_frame 单列缺 150 / 两列并集缺 9。
//      （IMD 已于 2026-12-25 退役，不再是画面文本来源。）
function validateCharacterCoverage(shot, errors, context = {}) {
  const characters = nameArray(valueOf(shot, 'characters'))
  if (!characters.length) return
  const description = textOf(shot, 'description')
  const finalFrame = textOf(shot, 'finalFrame', 'final_frame')
  const source = `${description}\n${finalFrame}`
  // world_state 的「带画面位置的登记」也算在画面里：ws 是**画面视觉主体**的登记
  // （characters 是故事在场），`@一二：画面中央·已松开布布五指` 这种条目比画面文本更权威。
  // 只认带位置词的条目——没有位置词的 ws 登记说明不了它出现在画面里，不算。
  // ★ 注意这条放行只代表**位置锚**有了交代，不代表**动作描述**被覆盖：
  //   ws 给出「他在哪」，画面文本才负责「他在做什么 / 长什么样」。别把放行当成全覆盖。
  const worldStateWithPosition = splitStateEntries(
    `${textOf(shot, 'worldStateIn', 'world_state_in')}\n${textOf(shot, 'worldStateOut', 'world_state_out')}`,
  ).filter((entry) => /画面|frame/i.test(entry))
  const characterRows = new Map((context.characters || []).map((item) => {
    if (typeof item === 'string') return [item.trim(), null]
    return [String(item?.name || '').trim(), item]
  }).filter(([name]) => name))
  // 画外主体不算漏：画外说话人 / world_state 的「画面外」登记本来就不该出现在画面文本里
  // （判据 E——注入型用可见集，保护型才用全集）。画外解析复用 videoSemantics 的同一套
  // 措辞表，不在此另起一份（另起一份必然与出片侧漂移）。
  const offscreenNames = new Set([
    ...offscreenStateSubjects(textOf(shot, 'worldStateIn', 'world_state_in'), textOf(shot, 'worldStateOut', 'world_state_out')),
    ...parseDialogue(valueOf(shot, 'dialogue'))
      .filter((line) => line?.offscreen === true || line?.offScreen === true)
      .map((line) => String(valueOf(line, 'character') ?? '').trim())
      .filter(Boolean),
  ])
  for (const name of characters) {
    if (offscreenNames.has(name)) continue
    const row = characterRows.get(name)
    const nameEn = String(row?.name_en || row?.nameEn || '').trim()
    const escapedEn = nameEn ? nameEn.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : ''
    // ★ 只认精确 @点名 与英文名整词命中，不再用 source.includes(name) 裸名子串。
    //   裸名子串会命中无关子串（「大白」命中「大白熊」、角色名命中场景名里的同字词），
    //   判据因此恒真——本条长期挂着 error 却什么都不拦，就是这一行造成的。
    //   @点名是分镜契约（storyboardRules）规定的画面文本资产指名方式，按契约判定即可。
    const present = source.includes(`@${name}`)
      || (escapedEn && new RegExp(`\\b${escapedEn}\\b`, 'i').test(source))
      || worldStateWithPosition.some((entry) => entry.includes(name))
    if (!present) {
      pushIssue(errors, 'CHARACTER_IMD_COVERAGE_MISSING', `镜 ${shot.shotNumber || shot.shot_number || ''} 的角色「${name}」已在 characters 声明，但画面文本（description / final_frame）里没有 @${name} 点名：出片会照 characters 给它喂参考图，而画面文本没有描述它在画面里的位置与动作——它可能出现在不受文本约束的地方，或整体缺失。请在画面文本里以 @${name} 点名并描述它；若它本就不在画面内，请在台词标 offscreen 或在 world_state 登记为「画面外」`, shot, { assetName: name })
    }
  }
}

// characters 字段与在场状态的一致性：世界状态里明确在场的角色，必须出现在 characters 字段——
// 否则出片按 characters 收集参考图时不会喂该角色（实测镜 1-2：characters 仅剩大白熊，
// world_state 却有三只，两只小熊既无参考图又无「不许消失」约束，成片里凭空消失）。
// 只查「状态提到、characters 未列」方向；反向（characters 有、状态未提）属正常（新入场角色）。
function validateCharacterFieldConsistency(shot, warnings, context = {}) {
  const characters = new Set(nameArray(valueOf(shot, 'characters')))
  // 角色表白名单：状态文本里的「名：」形态会混入场景/部位词，只保留表中真实角色，
  // 避免「碎石」「一二右脚」这类误报。
  const knownCharacters = new Set(nameArray(context.characters))
  const stateNames = new Set([
    ...stateSubjects(filterOffscreenStateEntries(textOf(shot, 'worldStateIn', 'world_state_in'))),
    ...stateSubjects(filterOffscreenStateEntries(textOf(shot, 'worldStateOut', 'world_state_out'))),
  ])
  const missing = [...stateNames].filter((name) => !characters.has(name) && (!knownCharacters.size || knownCharacters.has(name)))
  if (!missing.length) return
  pushIssue(
    warnings,
    'CHARACTER_FIELD_INCONSISTENT',
    `镜 ${shot.shotNumber || shot.shot_number || ''} 的在场状态提到角色「${missing.join('、')}」，但 characters 字段未列出：出片不会为该角色喂参考图，画面中可能凭空缺失。请在 characters 补上，或确认其确已离场`,
    shot,
    { missing },
  )
}

// world_state 条目解析：把「@名：状态」拆成 {name, state}。
// 分隔符兼容现存三种排版（：/:/=，与 storyboardMaintenance.lastKnownStateFor 同口径）。
function worldStateEntries(...texts) {
  const out = []
  for (const text of texts) {
    for (const seg of String(text || '').split(/[；;\n]/)) {
      const m = String(seg || '').trim().match(/^@?([^：:=]{1,24})\s*[：:=]\s*(.+)$/)
      if (m) out.push({ name: String(m[1] || '').trim(), state: String(m[2] || '').trim() })
    }
  }
  return out
}

// 画外标记词表：world_state 条目里带这些词才表示「该实体不在画面内」。
// 没写就当画面主体——不推测、不反推。
// 2026-11-18 单一事实源收口（审计 A3）：词表主体直接引用 videoSemantics.OFFSCREEN_STATE_MARKERS_CN
// ——此前本表私收「依附于」，与主理人 2026-10-11 裁定（骑乘/依附时角色整个入画，≠不在画面）
// 直接相反：offscreen 说话人的矛盾检测被自己的词表豁免，出片侧却按画内可见主体渲染。
// 「画面之外/画外」两个变体保留为历史写法兼容（超集方向安全，只影响豁免面）。
const OFF_FRAME_MARK_RE = new RegExp(`(${[...OFFSCREEN_STATE_MARKERS_CN, '画面之外', '画外'].join('|')})`)

// 局部入画（partial）的 parts 中，能看到嘴/下半张脸的部位词（如 face/mouth/lip/cheek/side_profile）。
// offscreen=true 的真实语义是「这句发声时嘴不在画面里、不对口型」，不是「这个人不能出现在画面里」
// （契约见 shotSemantics.js characterPresenceOutputRule；出片 compileShot 按 presence 决定可见性、
// 按 offscreen 决定是否加 off-screen 与闭嘴保护，两者本就支持「手部特写 + 画外说话」共存）。
const MOUTH_VISIBLE_PART_RE = /(face|mouth|lip|chin|jaw|cheek|profile|muzzle|visage)/i

// 台词说话人校验（2026-10-11；2026-12-28 按 presence 契约收口 offscreen 判据）：
// ① 说话人缺失 → 出片只能落开放指代 the character，模型自由指派一个角色来念（比丢音色更糟）；
// ② offscreen=true 只在「说话人的嘴/面部被声明在画面内」时才冲突：
//    · presence.mode === 'offscreen'：整镜无可见片段，画外发声正确，world_state 里残留的站位条目不算冲突；
//    · presence.mode === 'partial' 且 parts 不含嘴/面部：只露手/肩/袖口/后脑勺等，嘴在画外，不冲突；
//    · presence.mode === 'partial' 且 parts 含嘴/面部：结构化已声明面部入画却标画外发声，报冲突；
//    · 其余（mode='full' 或未显式登记 presence 的存量镜）：回退原 world_state 主体条目判据。
// ★ world_state 记的是场面接力状态（completeCarriedState 会补调度卡站位），不等同镜头拍到谁，
//   因此有明确非面部 partial / offscreen 结构化声明时不再拿 world_state 条目反推画面主体。
function validateDialogueSpeakers(shot, dialogue, label, errors, warnings) {
  if (!Array.isArray(dialogue) || !dialogue.length) return
  const declared = new Set(nameArray(valueOf(shot, 'characters')))
  const presenceRaw = valueOf(shot, 'characterPresence', 'character_presence_json')
  const presenceList = parseSemanticArray(presenceRaw).entries
  const presenceByName = new Map()
  for (const item of presenceList) {
    const name = String(item?.name || '').trim()
    if (name && !presenceByName.has(name)) presenceByName.set(name, item)
  }
  const inText = textOf(shot, 'worldStateIn', 'world_state_in')
  const outText = textOf(shot, 'worldStateOut', 'world_state_out')
  const inEntries = worldStateEntries(inText).map((e) => ({ ...e, field: 'worldStateIn' }))
  const outEntries = worldStateEntries(outText).map((e) => ({ ...e, field: 'worldStateOut' }))
  for (const line of dialogue) {
    const who = String(valueOf(line, 'character') ?? '').trim()
    const lineText = String(valueOf(line, 'text', 'line', 'content') ?? '').trim()
    if (!who) {
      pushIssue(warnings, 'DIALOGUE_SPEAKER_MISSING',
        `镜 ${label} 有台词未写说话人：出片只能落开放指代（the character），模型会自己指派一个角色来念`, shot)
      continue
    }
    if (declared.size && !declared.has(who)) {
      pushIssue(warnings, 'DIALOGUE_SPEAKER_UNDECLARED',
        `镜 ${label} 的台词说话人「${who}」不在 characters 数组中：若是未单独建角色卡的原文说话人（如群众/路人），按群演出片、不绑专属参考图与参考音属正常，无需改写成他人；若是本镜入画的已建角色漏填，请补入 characters 以绑定参考图与音色`,
        shot, { assetName: who })
    }
    const offscreen = line?.offscreen === true || line?.offScreen === true || line?.offscreen === 1
    if (!offscreen) continue
    const pres = presenceByName.get(who)
    if (pres?.mode === 'offscreen') continue
    if (pres?.mode === 'partial') {
      const parts = (Array.isArray(pres.parts) ? pres.parts : []).map((p) => String(p || '').trim()).filter(Boolean)
      // parts 非空才按局部部位判；parts 为空属非法 partial（另有 CHARACTER_PRESENCE_INVALID 报错），不豁免，继续走下方 world_state 兜底
      if (parts.length) {
        if (!parts.some((p) => MOUTH_VISIBLE_PART_RE.test(p))) continue
        pushIssue(errors, 'DIALOGUE_OFFSCREEN_CONFLICT',
          `镜 ${label} 的说话人「${who}」台词标了画外发声（offscreen=true，嘴不在画面里），但在场形态登记了面部/侧脸部位入画（${parts.join('、')}）——`
          + `若说话部位在画面里可见，画外标记会让模型按画外音处理并压住嘴部动作，请确认这句到底算不算画外`,
          shot, { assetName: who, lineText, conflictKind: 'partial_face', conflictParts: parts })
        continue
      }
    }
    const conflictIn = inEntries.filter((e) => e.name === who && !OFF_FRAME_MARK_RE.test(e.state))
    const conflictOut = outEntries.filter((e) => e.name === who && !OFF_FRAME_MARK_RE.test(e.state))
    const visible = [...conflictIn, ...conflictOut]
    if (visible.length) {
      // message 不内嵌状态原文、避开「站位/朝向/位置/开场状态」等词：前端 isPositionIssueItem 按 message 归类，
      // 命中会把本问题的红点拐进「位置检查」弹窗（原文由 conflictSources 带给 guide 展示）。
      pushIssue(errors, 'DIALOGUE_OFFSCREEN_CONFLICT',
        `镜 ${label} 的说话人「${who}」台词标了画外发声（offscreen=true，嘴不在画面里），但${conflictIn.length ? '开头状态' : ''}${conflictIn.length && conflictOut.length ? '和' : ''}${conflictOut.length ? '结尾状态' : ''}`
        + `条目没注明在画面外，两处对不上，请确认这句到底是画内说还是画外说`,
        shot, {
          assetName: who,
          lineText,
          conflictKind: 'world_state',
          conflictSources: [
            ...(conflictIn.length ? [{ field: 'worldStateIn', entries: conflictIn.map((e) => e.state) }] : []),
            ...(conflictOut.length ? [{ field: 'worldStateOut', entries: conflictOut.map((e) => e.state) }] : []),
          ],
        })
    }
  }
}

// ── 剧本台词承接（台词零擅删 · storyboard-rules.md §十）────────────────────
// 规则源：「上游剧本/原文的每一句台词默认全量承接，分镜层无权自行删除、合并或改写」。
// 此前该条只活在提示词文本里，零机检——ep32 场1 剧本两句对白（「一二，起床啦。」
// 「再抱五分钟……」）在分镜里被整体丢弃，全链路无一处报警（分镜只做了 8s / 2 拍）。
// 口径：场次块文本 → 抽「角色名（语气）：「…」」→ 归一化 → 与本场全部镜的 dialogue 比对；
// 剧本有、分镜无 → error（可触发 repairOnContract 重跑，勿进 REPAIR_IMMUNE_CODES）。
// 保险：抽不到台词行、或对不上场次块时**静默跳过**——宁可漏报，不可误报阻断生产。
// 台词行判据（2026-10-21 扩展）：平台剧本生成器产出「角色：「台词」」带引号格式；
// 对话层 SKILL 产出的剧本是「角色（语气）：台词」无引号格式（ep34 实证）——原正则
// 只认引号，无引号剧本提取恒为空，台词承接判据静默失效。故加无引号兜底，但必须有
// 「（语气）」括注才算台词：这是与元信息行（场景：…/人物：…/预估时长：…）的判别线——
// 全库回归实测，那些行恰好都无语气括注。说话人字符集排除【】△[]（分节/旁注标记）。
// 「字幕（后期）：…」带括注但不是角色台词；与生成契约一致，禁止把它逼进 dialogue 变成配音。
// 提取 / 归一化 / 对位 / 承接匹配已下沉到 scriptBlocks.js（零依赖叶子模块），
// 生成侧回填与本校验器共用同一份实现，杜绝“回填判承接、校验判丢失”的口径漂移。

// blocks 由 validateStoryboardPerformance 统一算好传入（按剧本切一次，勿逐场重切）
// ── dialogue 取值的唯一安全入口 ────────────────────────────────────────
// ⚠️ 不要对 dialogue 用 perfField：perfField 末尾 `return String(v)`，而内存态 dialogue 是
// **对象数组** → String() 得到字面量 "[object Object]"，再交给 parseDialogue 必然 JSON 解析失败
// （ai/dialogue.js 的 F5 告警就是为它留的痕），句数恒为 0。DB 扫描路径 dialogue 是 JSON 字符串，
// String() 无损，所以这个 bug 只在**生成路径**发作——典型的"生成时失效、扫描时正常"。
// 实测（2026-10-20，ep32 场1 真跑产物）：R12_BEAT_TIGHT 对两个确实有台词的镜报「台词 0 句」。
// 规则：要按句解析 → parseDialogue(valueOf(row,'dialogue'))；要拼进文本 → dialogueTextOf(row)。
const dialogueTextOf = (row, ...keys) =>
  parseDialogue(valueOf(row, ...keys))
    .map((d) => String(d?.text ?? d?.line ?? d?.content ?? '').trim())
    .filter(Boolean)
    .join(' ')

// ── 表演层词表（Skill acting-rules §五 判据1 的机检口径）─────────────────
// 规则原文：目标「必须是及物动词，指向对手；不能是状态：『要愤怒』『要显得深情』」。
// 只在**目标段**里查（战术段写「展示·把餐盘推到对方面前」是合法的控制式写法）。
// 词表刻意收窄到 Skill 明确点名的两类，宁可漏报不可误报——"要拿到""要抢回"这类
// 正常及物动词不含状态词，不会被误伤。
const PERF_STATE_WORDS = ['生气', '愤怒', '难过', '伤心', '愧疚', '深情', '委屈', '害怕', '紧张', '开心', '高兴', '激动', '失望', '无奈', '温柔', '可怜', '冷静', '镇定', '自信', '霸气', '可爱', '软弱', '强势']
export const PERF_DISPLAY_VERBS = ['显得', '装出', '装作', '表现', '表达', '展示']
const PERF_WANT_STATE_RE = new RegExp(`要(?:想)?(?:显得|装出|装作|表现)?\\s*(${PERF_STATE_WORDS.join('|')})`)

// 【X】节选段：从【X】起至下一个【，调度层门禁按「节」判，不整篇乱搜
const planSectionOf = (plan, name) => {
  const t = String(plan || '')
  const i = t.indexOf(name)
  if (i < 0) return ''
  const j = t.indexOf('【', i + name.length)
  return j > i ? t.slice(i, j) : t.slice(i)
}

// 全集台词索引（2026-10-31）：台词承接判据按「场对场」对位，但生成器的场次切分可能
// 与剧本不同（集41 实证：剧本场3 的三句台词被挪到场4 的镜 4-3 承接——时间与画外标记
// 都正确，剧情时刻也对）。报「丢失」前先全集核对：找到了降级为对位提示（WARN），
// 全集都没有才是真擅删（error）。索引项 text 已按台词匹配口径归一。
// validateStoryboardPerformance（扫描/生成门禁）与 validateStoryboardCoverage（确认门禁）共用。
function buildGlobalDialogueIndex(scenes) {
  const index = []
  for (const scene of (Array.isArray(scenes) ? scenes : [])) {
    for (const s of (Array.isArray(scene?.shots) ? scene.shots : [])) {
      const shotNumber = String(s?.shotNumber ?? s?.shot_number ?? '')
      for (const d of parseDialogue(valueOf(s, 'dialogue'))) {
        const t = normDialogueText(d?.text)
        if (t) index.push({ text: t, shotNumber })
      }
    }
  }
  return index
}

function validateScriptDialogueCoverage(scene, list, blocks, errors, warnings, sceneIndex = -1, globalDialogueIndex = []) {
  if (!blocks.length) return
  const matched = matchScriptBlock(scene, blocks, sceneIndex)
  if (!matched) {
    // 对位彻底失败（场数都对不上）→ 显式告警，不再静默跳过
    pushIssue(warnings, 'SCENE_SCRIPT_UNMATCHED',
      `分镜场「${String(scene?.title || '').trim() || '(无标题)'}」无法对位到任何剧本场次（标题互不含、场数也不一致）——台词承接判据本场未执行，请把分镜场标题改成与剧本场次同源`,
      list[0] || null)
    return
  }
  if (matched.via === 'order') {
    pushIssue(warnings, 'SCENE_SCRIPT_TITLE_MISMATCH',
      `分镜场「${String(scene?.title || '').trim() || '(无标题)'}」与剧本场「${matched.block.title}」标题对不上，已按场次顺序兜底对位——跨链路产物缝合时标题不同源是常态，建议两侧场标题统一口径`,
      list[0] || null)
  }
  const block = matched.block
  const wanted = extractScriptDialogue(block.text)
  if (!wanted.length) return
  const got = []
  for (const s of list) {
    for (const d of parseDialogue(valueOf(s, 'dialogue'))) got.push(normDialogueText(d?.text))
  }
  for (const w of wanted) {
    const key = normDialogueText(w.text)
    if (!key) continue
    // 允许拆分/合并：精确命中、或任一侧包含另一侧，都算承接
    if (got.some((g) => dialogueTextMatches(g, key))) continue
    // 全集核对后再定级（2026-10-31 集41 实证）：台词被挪到其他场承接（时间/画外标记都对、
    // 剧情时刻也正确）不是"丢失"，是场次切分对位口径不同——降为 WARN，避免用户误以为
    // 内容没了。全集都搜不到才是真擅删（error，台词零擅删是硬契约）。
    const foundElsewhere = globalDialogueIndex.filter((it) => dialogueTextMatches(it.text, key))
    if (foundElsewhere.length) {
      const foundAt = [...new Set(foundElsewhere.map((it) => it.shotNumber).filter(Boolean))].join('、')
      pushIssue(warnings, 'SCRIPT_DIALOGUE_MOVED',
        `剧本场「${block.title}」的台词「${w.text}」（${w.speaker}）不在本场「${String(scene?.title || '').trim() || '(无标题)'}」的任何镜里，但已在镜 ${foundAt || '其他场'} 承接——台词没有丢，疑似分镜场次与剧本场次的切分对位不同；剧情时刻正确就无需处理`,
        list[0] || null)
      continue
    }
    pushIssue(errors, 'SCRIPT_DIALOGUE_DROPPED',
      `剧本场「${block.title}」的台词「${w.text}」（${w.speaker}）在分镜里没有承接——台词零擅删：分镜层无权删除剧本台词；请把这句补进本场任一镜的 dialogue（该镜可不入画说话，标 offscreen，但台词本身不得丢）`,
      list[0] || null)
  }
}

// ── 剧本时长承接（分镜覆盖不足）────────────────────────────────────────
// 剧本场自带「预估时长：N秒」时（ep32 实证格式），分镜各镜 duration 之和显著小于它 =
// 该场被压缩，节拍/台词/动作必然有整段被吞。与 SCRIPT_DIALOGUE_DROPPED 同源同病，
// 但那是"丢了哪一句"，这是"丢了多少量"。
// 只报不改（WARN，不进红条）：压缩可能是导演有意为之，不能阻断生产。
// 覆盖声明格式的扩展（2026-10-21）：除 ep32 的「预估时长：N秒」外，对话层 SKILL 产出的
// 剧本用「**【时长】** 18s」格式（ep34 实证）——原正则卡在 markdown 加粗星号上，该集
// 时长覆盖判据从未触发。时长词与数字之间允许 ≤6 个非数字字符（冒号/括号/星号/空格）。
const SCRIPT_DURATION_RE = /(?:预估时长|时长)[^\d]{0,6}(\d+(?:\.\d+)?)\s*(?:秒|s|S)/
// 覆盖率下限：低于此值才报。⚠️ 阈值未经标定——全库仅 ep32 有「预估时长」标注（n=3），
// 实测覆盖 62% / 118% / 288%，70% 这条线只切中已知的问题场（62%）。样本增多后须重标。
const SCRIPT_DURATION_COVERAGE_MIN = Number(config.storyboard?.scriptDurationCoverageMin) || 0.7

function validateScriptDurationCoverage(scene, list, blocks, warnings, sceneIndex = -1) {
  if (!blocks.length) return
  const matched = matchScriptBlock(scene, blocks, sceneIndex)
  if (!matched) return // SCENE_SCRIPT_UNMATCHED 已由台词承接判据报出，此处不重复
  const block = matched.block
  const m = block.text.match(SCRIPT_DURATION_RE)
  const planned = m ? Number(m[1]) : 0
  if (!(planned > 0)) return
  let total = 0
  for (const s of list) total += Number(perfField(s, 'duration')) || 0
  if (!(total > 0)) return
  const ratio = total / planned
  if (ratio >= SCRIPT_DURATION_COVERAGE_MIN) return
  pushIssue(warnings, 'SCRIPT_DURATION_SHORTFALL',
    `剧本场「${block.title}」预估 ${planned}s，分镜只排了 ${total.toFixed(1)}s（覆盖 ${Math.round(ratio * 100)}%）——低于 ${Math.round(SCRIPT_DURATION_COVERAGE_MIN * 100)}% 通常意味着剧本里的节拍/台词/动作被整段吞掉；请补镜或加长本场镜头时长（若为有意压缩可忽略）`,
    list[0] || null)
}

function validateScriptSceneAssociation(scene, sceneIndex, scriptSceneRows, errors, warnings) {
  if (!Array.isArray(scriptSceneRows) || !scriptSceneRows.length) return
  const numberOfRow = (row) => Number(row?.sceneNumber ?? row?.scene_number)
  const linkedId = Number(scene?.scriptSceneId ?? scene?.script_scene_id)
  const linkedNumber = Number(scene?.scriptSceneNumber ?? scene?.script_scene_number)
  const byId = Number.isInteger(linkedId) && linkedId > 0 ? scriptSceneRows.find((row) => Number(row?.id) === linkedId) : null
  const byNumber = Number.isInteger(linkedNumber) && linkedNumber > 0 ? scriptSceneRows.find((row) => numberOfRow(row) === linkedNumber) : null
  if (Number.isInteger(linkedId) && linkedId > 0 && !byId) {
    pushIssue(errors, 'SCENE_SCRIPT_LINK_INVALID', `分镜场「${String(scene?.title || '').trim() || sceneIndex + 1}」关联的剧本场 ID ${linkedId} 已不存在，不能按过期稳定关联确认`, scene)
    return
  }
  if (byId && Number.isInteger(linkedNumber) && linkedNumber > 0 && numberOfRow(byId) !== linkedNumber) {
    pushIssue(errors, 'SCENE_SCRIPT_LINK_CONFLICT', `分镜场「${String(scene?.title || '').trim() || sceneIndex + 1}」同时携带剧本场 ID ${linkedId} 与场号 ${linkedNumber}，但二者指向不同剧本场`, scene)
    return
  }
  if (!byId && Number.isInteger(linkedNumber) && linkedNumber > 0 && !byNumber) {
    pushIssue(errors, 'SCENE_SCRIPT_LINK_INVALID', `分镜场「${String(scene?.title || '').trim() || sceneIndex + 1}」关联的剧本场号 ${linkedNumber} 不存在，不能按过期稳定关联确认`, scene)
    return
  }
  if (!byId && !(Number.isInteger(linkedNumber) && linkedNumber > 0)) {
    pushIssue(warnings, 'SCENE_SCRIPT_LINK_MISSING', `分镜场「${String(scene?.title || '').trim() || sceneIndex + 1}」尚未关联稳定剧本场，当前仍依赖标题/顺序兜底；请重新保存或确认分场大纲后重建关联`, scene)
  }
}

// ── 入库/确认门禁的「内容完整性」子集（2026-10-21）────────────────────────
// 与 validateStoryboardPerformance 的分工：那是全量性能层，含 R 系启发式判据
// （角色锚点/机位/动作密度——可能是导演意图，不能拿来拦确认）；这里只收与创作
// 裁量无关的硬完整性判据：台词全承接（error）+ 时长覆盖（warn）+ 场对位可见性。
// 用途：保存/确认端点把它并入 validation，让「缺段丢台词」从生成期错误升级为
// 「不可确认」——ep34 缺掉整个段 2 仍能 storyboard_confirmed=1 的病根即此。
export function validateStoryboardCoverage(document = {}, context = {}) {
  const errors = []
  const warnings = []
  const scenes = Array.isArray(document?.scenes) ? document.scenes : []
  const blocks = Array.isArray(context?.scriptBlocks) && context.scriptBlocks.length
    ? context.scriptBlocks
    : parseScriptSceneBlocks(context?.script)
  if (!blocks.length) return { ok: true, errors, warnings }
  const scriptSceneRows = Array.isArray(context?.scriptScenes) ? context.scriptScenes : []
  // 与全量扫描同口径：报「丢失」前先全集核对（挪场台词降为对位提示，不拦确认——
  // 门禁的本职是台词不被丢，不是场次对位完美；真丢才 error）。
  const globalDialogueIndex = buildGlobalDialogueIndex(scenes)
  for (const [sceneIdx, scene] of scenes.entries()) {
    validateScriptSceneAssociation(scene, sceneIdx, scriptSceneRows, errors, warnings)
    const list = (scene?.shots || []).map((raw, i) => ({
      ...raw,
      shotNumber: raw.shotNumber ?? raw.shot_number ?? `${scene.sceneNumber ?? scene.scene_number ?? sceneIdx + 1}-${i + 1}`,
    }))
    validateScriptDialogueCoverage(scene, list, blocks, errors, warnings, sceneIdx, globalDialogueIndex)
    validateScriptDurationCoverage(scene, list, blocks, warnings, sceneIdx)
  }
  return { ok: errors.length === 0, errors, warnings }
}

// 本镜是否是所在段的末镜（段内切场景下单镜段自成一段，恒为末镜）。
// 判据用 context.segLastShotIds（validateStoryboardPerformance 归组时算好，与段时长/切点同口径）。
function isSegmentLastShot(shot, context = {}) {
  if (context.normalizationScope === 'shot') return context.isSegmentLast !== false
  if (context.segLastShotKeys instanceof Set) return context.segLastShotKeys.has(timingShotKey(shot))
  const ids = context.segLastShotIds
  if (ids instanceof Set && shot?.id != null) return ids.has(String(shot.id))
  return Boolean(context.isSingleShotSegment)
}

const timingShotKey = (shot) => shot.id != null ? `i${shot.id}` : `n${shot.sceneNumber}:${shot.shotNumber || shot.shot_number}`

//（2026-11-22 中英双轨退役：原「英文稿保真」机检（POSTURE_WORD_DRIFT / GOAL_EN_FABRICATED）
//  读的是镜级英文列，随英文列体系一并删除——出片英文在编译期现场翻译并过同款守恒检查，
//  保真问题改由翻译链路出口闸承担。）

function validateActionTiming(shot, errors, warnings) {
  try { applyShotTimingPlan(shot) } catch (e) { pushIssue(errors, e.code || 'TIMING_PLAN_INVALID', e.message, shot) }
  for (const issue of reactionPacingIssues(shot)) pushIssue(warnings, issue.code, issue.message, shot)
  const label = shot.shotNumber || shot.shot_number || shot.id || ''
  const duration = numberOf(valueOf(shot, 'duration'))
  // ── R9 拍点时刻越界（2026-10-12，集29 第3场实证）──────────────────────
  // actionNote 拍点必须是镜内相对秒（skillContract：0-1s…；At 1.5s…；末 1s…）。
  // 实证：第 3 场 5 个镜的拍点被写成场次相对时间（镜 3-2 定 6s，拍点排到 5-9.5s），
  // 出片提示词的「Every timed action beat … at its stated time」硬指令随之要求模型在
  // 6 秒里演 9 秒的动作。「末 Ns」为尾部倒数语义不查；越界即 error，可由 auto-fix 重定基修复。
  if (Number.isFinite(duration) && duration > 0) {
    const beatGrace = Number(config.storyboard?.beatTimeGraceSec) || 0
    const overs = parseActionTimeUpperBounds(valueOf(shot, 'actionNote', 'action_note'))
      .filter((v) => v > duration + beatGrace)
    const negative = parseActionTimeLowerBounds(valueOf(shot, 'actionNote', 'action_note')).filter((v) => v < 0)
    const tail = dialogueTailHoldSeconds(shot)
    if (negative.length || tail > duration) pushIssue(errors, 'ACTION_BEAT_OUT_OF_RANGE',
      `镜 ${label} 的动作包含负时间或末尾保持 ${tail}s 超过本镜 ${duration}s，请调整时间安排`, shot)
    if (overs.length) {
      pushIssue(errors, 'ACTION_BEAT_OUT_OF_RANGE',
        `镜 ${label} 的动作拍点 ${overs.slice(0, 3).map((v) => v + 's').join('、')}${overs.length > 3 ? ' 等' : ''} 超出本镜 ${duration}s——拍点必须用镜内相对时间（从 0 秒起算），疑似误用了场次或全片绝对时间；可在分镜页点「一键修复」自动换算`, shot)
    }
  }
}

function validatePresenceAndState(shot, knownCharacters, errors, warnings) {
  const visibility = resolveCharacterVisibility(shot, { knownCharacters })
  for (const message of visibility.errors) pushIssue(errors, 'CHARACTER_PRESENCE_INVALID', message, shot)
  const declared = new Set(nameArray(valueOf(shot, 'characters')))
  const presence = parseSemanticArray(shot.characterPresence ?? shot.character_presence_json)
  // registered 仍被下方 CONTINUITY_CHARACTER_DROPPED / CHARACTER_PRESENCE_STATE_CONFLICT 使用：
  // 这两条只在存量结构镜（characterPresence 非空）上才可能命中。
  const registered = new Set(presence.entries.map((entry) => entry?.name))
  // CHARACTER_PRESENCE_MISSING（逐角色「未登记在场形态」warn）已于 2026-11-22 随在场形态退役删除：
  // 创作层不再产出 characterPresence，该告警在新契约下每镜必报且永远无法满足。
  // 按 AGENTS「存量结构镜」口径收口：CONTINUITY_CHARACTER_DROPPED / CHARACTER_PRESENCE_STATE_CONFLICT
  // 只对带合法 final 状态结构的存量镜生效（finalState / finalStateJson / final_state_json 三别名同源，
  // 与本文件其它存量判据统一走 stateValue）。新契约文本镜既可能带 characterPresence 局部选择器
  // （如只露 hand），worldStateIn 又是 completeCarriedState 继承的场面状态（含未入画角色），拿它硬卡
  // characters 会把正常特写/局部镜误判为角色丢失并拦 422（2026-12-27 真实生成实证）。
  const legacyFinal = parseStateArray(stateValue(shot, 'final'))
  if (legacyFinal.status === 'valid' && legacyFinal.entries.length) {
    for (const [camel, snake] of [['worldStateIn', 'world_state_in'], ['worldStateOut', 'world_state_out']]) {
      const text = textOf(shot, camel, snake)
      // 只查「@角色：状态」的主体；朝向、接触对象中的 @引用不证明对方入画。
      const visible = stateSubjects(filterOffscreenStateEntries(text)).filter((name) => !knownCharacters?.size || knownCharacters.has(name))
      const unmounted = [...new Set(visible.filter((name) => !declared.has(name)))]
      if (unmounted.length) pushIssue(errors, 'CONTINUITY_CHARACTER_DROPPED', `${camel} 明确可见的角色 ${unmounted.join('、')} 未挂载到本镜 characters；如当前不入画，请在对应状态条目标明画面外`, shot)
      const conflict = visible.filter((name) => visibility.offscreenNames.includes(name) && registered.has(name))
      if (conflict.length) pushIssue(errors, 'CHARACTER_PRESENCE_STATE_CONFLICT', `${camel} 的可见状态与角色 ${[...new Set(conflict)].join('、')} 整镜画外声明冲突`, shot)
    }
  }
}

function validateShot(shot, index, previousEnd, names, errors, warnings, context = {}) {
  validatePresenceAndState(shot, names?.characters, errors, warnings)
  const scriptSpan = textOf(shot, 'scriptSpan', 'script_span')
  if (scriptSpan && context.script) {
    const normalizedScript = String(context.script).replace(/\s+/g, '')
    const normalizedSpan = String(scriptSpan).replace(/\s+/g, '')
    if (!normalizedScript.includes(normalizedSpan)) {
      pushIssue(errors, 'SCRIPT_SPAN_NOT_IN_SCRIPT', `镜 ${shot.shotNumber || index + 1} 的 scriptSpan 不在当前剧本原文中`, shot)
    }
  }
  const duration = numberOf(valueOf(shot, 'duration'))
  const start = numberOf(valueOf(shot, 'startTime', 'start_time'))
  const end = numberOf(valueOf(shot, 'endTime', 'end_time'))
  const label = shot.shotNumber || `${index + 1}`
  // 段内切口径（2026-10-14）：镜的时长边界取决于段语境（context.segCutInfo 由
  // validateStoryboardDocument 按 segment_id 归组注入）——
  //   多切段的切点：下界用 cutDurationMin，越界只提醒不阻断，物理可行性由段级 Σ
  //     检查把关；单切段（镜=段，一次 H3 生成）与无段语境的旧数据：4-15s
  //     物理边界，硬拦。
  // 此前无差别按「镜 4-15」硬拦——把多切段里的合规切点全报成违规
  //（ep29 实测：段124 的 1-1=3s / 1-2=2s 被误报），单镜时代旧口径未随段内切收口。
  //
  // 沿革：2026-10-14 切点下界 2→3（按官方示例切点 00:04.000 整收紧）；2026-11-09
  // 3→2 放宽（cutPointGate 实测 H3 成片切点常落 2s 档——声明 3s/实测 2.08s，
  // 3s 地板价连模型都不遵守；且反应/情绪/空镜 1-2s 即可承载，硬撑 3s 必然空转
  // 1-2s，是垃圾时间的根因之一）。此处曾硬编码字面量与 config 脱钩，导致
  // 「提取按 3 钳制、校验按 2 放行」的反向缺口 —— **切点边界一律读 config，不写死字面量。**
  const segCutMin = Number(config.storyboard?.cutDurationMin) || 0.33
  const segCutMax = Number(config.storyboard?.cutDurationMax) || 15
  const segInfo = context.segCutInfo?.get(timingShotKey(shot))
  if (context.normalizationScope === 'shot' || segInfo && segInfo.cuts > 1) {
    // 亚秒切点：多切段的切点允许小数秒（毫秒精度），单切段仍走下方 4-15 整数物理边界。
    if (!(Number.isFinite(duration) && duration > 0)) pushIssue(errors, 'DURATION_INVALID', `镜 ${label} 时长必须为正数秒`, shot)
    if (Number.isFinite(duration) && (duration < segCutMin || duration > segCutMax)) {
      pushIssue(warnings, 'SEGMENT_CUT_DURATION_OUT_OF_BAND',
        `镜 ${label} 是${segInfo ? `本段 ${segInfo.cuts} 个切点之一` : '单镜创作切点'}，平台口径 ${segCutMin}-${segCutMax}s，当前 ${duration}s——请核对切点时长`, shot)
    }
  } else if (!(Number.isFinite(duration) && duration >= H3_MIN_DURATION - 0.001 && duration <= H3_MAX_DURATION)) {
    pushIssue(errors, 'DURATION_INVALID', `镜 ${label}（单切段）时长必须在 ${H3_MIN_DURATION}-${H3_MAX_DURATION}s 内（段=一次 H3 生成；允许小数，出片提交时向上对齐整数秒），当前为 ${valueOf(shot, 'duration')}`, shot)
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || (Number.isFinite(duration) && Math.abs(end - start - duration) > 0.001)) {
    pushIssue(errors, 'TIMELINE_INVALID', `镜 ${label} 的 startTime/endTime 必须与 duration 一致`, shot)
  }
  if (index === 0 && start !== 0) pushIssue(errors, 'TIMELINE_NOT_ZERO', '首镜 startTime 必须为 0', shot)
  // 毫秒容差与上一行 TIMELINE_INVALID（0.001s）对齐：库内时间精度为毫秒，小数秒累加/顺延
  // 会产生 1e-14 级浮点表示尾差，不能当断档报给用户；≥1ms 的真实断档/重叠仍照常报错。
  if (index > 0 && Number.isFinite(start) && Number.isFinite(previousEnd) && Math.abs(start - previousEnd) > 0.001) {
    pushIssue(errors, 'TIMELINE_GAP_OR_OVERLAP', `镜 ${label} 未与上一镜连续衔接（应从 ${previousEnd}s 开始）`, shot)
  }

  for (const [field, aliases] of [
    ['finalFrame', ['finalFrame', 'final_frame']],
    ['worldStateOut', ['worldStateOut', 'world_state_out']],
  ]) {
    if (!textOf(shot, ...aliases)) {
      pushIssue(errors, 'REQUIRED_FIELD_MISSING', `${field} 不能为空`, shot, { field })
    }
  }
  const finalFrame = textOf(shot, 'finalFrame', 'final_frame')
  // 下面两条末帧判据只对**带合法 final 结构的存量镜**生效（2026-11-22 双轨退役口径）：
  // 新契约镜的 finalFrame 是中文创作文本，英文由编译期 translateShotForCompile 现场翻译，
  // 拿英文/状态锚点阈值判中文等于每镜一条死 error；且文本镜 finalFrame 与 worldStateOut
  // 同源同句，逻辑上不可能 mismatch——误报全来自 stateAnchorRequirements 误解析叙事文本。
  const hasStructuredFinal = parseStateArray(stateValue(shot, 'final')).status === 'valid'
  // 与出片门禁同口径（shotEnglish.finalFrameHasUndeclaredChinese）：
  // 角色名/场景名保留中文原文是平台既定规则，只有剥掉声明资产名后仍有中文才报漏翻。
  if (hasStructuredFinal && finalFrame && finalFrameHasUndeclaredChinese(finalFrame, shot)) {
    pushIssue(errors, 'FINAL_FRAME_NOT_ENGLISH', 'finalFrame 含未声明主体的中文（角色名/场景名保留原文属合法），请补翻描述性文字', shot)
  }
  // 平台锚点自愈曾整镜追加 `End-state anchors: ...`，主语悬空；紧跟其前的角色会被
  // 误判为背对镜头/空手。自愈已改为逐角色归属补齐，这里拦截存量与任何新写入。
  if (/\bEnd-state\s+anchors\s*:/i.test(finalFrame)) {
    pushIssue(errors, 'FINAL_FRAME_UNOWNED_ANCHOR',
      'finalFrame 末尾有「End-state anchors」整镜级孤立锚点句——姿态/朝向/手位没有挂到具体角色名下，模型可能把它安在错误的角色身上（如让说话人背对镜头）。请把这些锚点分别写进对应角色的英文分句，删除该孤立句', shot)
  }
  const out = textOf(shot, 'worldStateOut', 'world_state_out')
  if (hasStructuredFinal && finalFrame && out) {
    // 画外条目不提末帧锚点要求（2026-10-24 ep39）：注销「画面外」的主体本就不在画面里，
    // 末帧没有义务锚它的姿态——否则就会出现「登记了离画却仍要求末帧写 seated」的死告警。
    // 与英文侧 shotEnglish / 接力刷新同口径，共用 filterOffscreenStateEntries。
    const requirements = stateAnchorRequirements(filterOffscreenStateEntries(out))
    if (requirements.length && !requirements.every(({ pattern }) => pattern.test(finalFrame))) {
      const missing = requirements.filter(({ pattern }) => !pattern.test(finalFrame)).map(({ name }) => name).join(', ')
      pushIssue(errors, 'FINAL_FRAME_STATE_MISMATCH', `finalFrame 缺少 worldStateOut 的状态锚点：${missing}`, shot)
    }
  }
  if (textOf(shot, 'nonDiegeticMusic', 'non_diegetic_music')) pushIssue(errors, 'NON_DIEGETIC_MUSIC_FORBIDDEN', 'nonDiegeticMusic 必须为空字符串', shot)
  validateSpace(shot, errors, warnings)
  validateAssets(shot, names, errors, warnings, context)
  validateCharacterCoverage(shot, errors, context)
  validateCharacterFieldConsistency(shot, warnings, context)
  // 中文列语言机检（2026-11-11 ep48 镜1-2 实证）：description/actionNote 按骨架明文
  // 须用中文，整栏漂成英文（如 "@布布 lies on the bed at frame left…"）——中文 UI 直接
  // 显示英文，且所有中英对照判据（POSTURE_WORD_DRIFT / GOAL_EN_FABRICATED 读中文源）
  // 对该镜失明。判据用**汉字占比**而非"有无汉字"：英文句嵌中文人名（@一二/@布布）会让
  // 有无判据失明；正常中文句嵌资产英文名占比 >60%，病形 <2%，阈值 20% 居中且两侧
  // 安全边际充足。至少 10 个字母/汉字才判（防极短栏误报）。warn 级不拦生成。
  {
    for (const [camel, snake, label] of [['description', 'description', '画面描述'], ['actionNote', 'action_note', '动作注记']]) {
      const v = textOf(shot, camel, snake)
      if (!v) continue
      const letters = (v.match(/[A-Za-z]/g) || []).length
      const cjk = (v.match(/[\u4e00-\u9fff]/g) || []).length
      if (letters + cjk >= 10 && cjk / (letters + cjk) < 0.2) {
        pushIssue(warnings, 'ZH_FIELD_LANGUAGE_DRIFT',
          `镜的${label}整栏漂成了英文——该栏是中文创作栏（中文界面展示）；可在分镜页改写为中文`, shot)
      }
    }
  }
  const dialogueResult = parseDialogueDetailed(valueOf(shot, 'dialogue'))
  if (dialogueResult.error) {
    pushIssue(
      errors,
      'DIALOGUE_JSON_INVALID',
      `镜 ${label} 的台词无法解析（${dialogueResult.error}）。原文不会被当成台词处理，出片会静默丢失；请在分镜编辑器里重存该镜台词，不要直接忽略`,
      shot,
    )
  }
  const dialogue = dialogueResult.lines
  validateDialogueSpeakers(shot, dialogue, label, errors, warnings)
  for (const issue of dialogueTimingIssues(shot, { tailHold: isSegmentLastShot(shot, context) ? dialogueTailHoldSeconds(shot) : 0 })) {
    pushIssue(issue.level === 'error' ? errors : warnings, issue.code, issue.message, shot)
  }
  // ── 说话人面部可读性（2026-10-26 立，与分镜契约「铁律 7」同源）──────────────
  // 画内台词要求说话人的脸与嘴可读：口型、表情、身份特征（如「张嘴吐舌」这类硬约束）
  // 全靠脸。说话人被写成「背对镜头/朝画面深处」时，出片必然二选一——脸看不见（口型与
  // 身份特征丢失），或模型自行把人转向镜头并连带把机位推到人物之间（seg240 实证：
  // 一二背对退远、布布正脸朝镜头跑，间距反向扩大到约 3 个身位）。
  // 合法例外不报：① 台词标 offscreen/voiceover（画外音不需要口型）；② 过肩正反打
  // （两侧轮换各自给正脸，本判据按机位取值判定，过肩不命中「背面」）。
  // 判据结构化：读 dialogue 的 offscreen/voiceover 字段与 wsi 的朝向条目，不靠文本猜意图。
  const wsiIn = String(valueOf(shot, 'worldStateIn', 'world_state_in') || '')
  const inFrameSpeakers = [...new Set(
    dialogue
      .filter((line) => !line?.offscreen && !line?.voiceover)
      .map((line) => String(valueOf(line, 'character', 'speaker', 'name') || '').trim())
      .filter(Boolean),
  )]
  // 过肩正反打豁免（2026-10-26 复核补实）：过肩是合法机位枚举（契约 cameraAngle 五档之一），
  // 前景背对者开口说话是常规手法——观众听声并看听话人的反应，不属于「脸读不到」的缺陷。
  // 上一版注释声称豁免、代码却没豁免（判据①②不看机位），实测过肩镜被误报。
  const cameraAngleRaw = String(valueOf(shot, 'cameraAngle', 'camera_angle') || '').trim()
  const isOverShoulder = cameraAngleRaw === '过肩'
  if (wsiIn && inFrameSpeakers.length && !isOverShoulder) {
    const wsiEntries = wsiIn.split(/[；;]/).map((s) => s.trim()).filter(Boolean)
    const BACK_VIEW_RE = /背对镜头|背朝镜头|背向镜头|面朝画面深处|朝画面深处|面朝纵深|朝纵深/
    // 两条判据，检出层比注入层严（2026-10-26）：
    //   ① 说话人自己的条目写了背对/朝深处；
    //   ② 说话人「面朝 @B」，而 B 的条目朝深处——同向运动下说话人同样是背对机位。
    // 装配层（compileShot）不做 ② 的推断（那是替分镜定机位），但**告警不做机位决策**，
    // 只要几何上脸读不到就该让人看见：seg240 正是 ②（布布「面朝一二」、一二「面朝画面深处」）。
    const subjectOf = (e) => (e.replace(/^@/, '').match(/^[^：:、·]+/) || [])[0] || ''
    const escapeRe = (s) => String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    // 已知主体名：wsi 条目主语 + 本镜 characters。刻意不依赖 context.characters——
    // context 取不全时判据会静默失效（宁可少一个名，不要整条防线掉线）。
    const knownNames = [...new Set([
      ...wsiEntries.map(subjectOf),
      ...nameArray(valueOf(shot, 'characters')),
    ])].filter(Boolean).sort((a, b) => b.length - a.length)
    // 全名边界匹配（2026-10-26 复核修正）：裸 startsWith 会让前缀名互相串台——
    // 角色「一二郎」排在前时，说话人「一二」会匹配到「一二郎」的条目，拿别人的朝向判自己（实测误报）。
    const entryOf = (name) => wsiEntries.find(
      (e) => new RegExp(`^${escapeRe(name)}(?:[：:·\\s]|$)`).test(e.replace(/^@/, '')),
    )
    // 判据②目标名按已知名**最长前缀**匹配（2026-10-26 复核修正）：原实现要求精确相等，
    // 「面朝一二方向跑」这类带后缀写法会让 target 变成「一二方向跑」而静默漏报。
    const matchNameIn = (raw) => knownNames.find((n) => String(raw || '').startsWith(n)) || ''
    const depthFacingSubjects = new Set(
      wsiEntries.filter((e) => BACK_VIEW_RE.test(e)).map(subjectOf).filter(Boolean),
    )
    const unreadable = inFrameSpeakers.filter((name) => {
      const entry = entryOf(name)
      if (!entry) return false
      if (BACK_VIEW_RE.test(entry)) return true
      const target = (entry.match(/面朝@?([^·（(；;]+)/) || [])[1]
      const targetName = matchNameIn(target)
      return targetName ? depthFacingSubjects.has(targetName) : false
    })
    if (unreadable.length) {
      pushIssue(warnings, 'DIALOGUE_FACE_UNREADABLE',
        `镜 ${label}：${unreadable.join('、')} 在本镜有画内台词，但开场状态写的是「背对镜头/朝画面深处」——脸与嘴读不到，口型、表情与身份特征（如张嘴吐舌）无法呈现；出片时模型只能自行把人转向镜头（实测连带把机位推到人物之间、间距反向扩大）。修法三选一：机位移到运动方向前方侧45度并把该角色写成「面朝镜头方向」；把这句台词标 offscreen/画外音；把台词挪到别的镜`, shot)
    }
  }
  // 存量兜底（2026-10-26 复核标注）：生成契约的 cameraAngle 枚举只有 正面/侧45度/侧面/过肩/主观，
  // 不含「背面」，故本判据对新生成的分镜永不命中；它兜的是历史数据与人工录入的「背面」脏值，
  // 不是主力防线——主力是上面 wsi 朝向的两条判据。别把它当成已验证过的拦截点。
  if (inFrameSpeakers.length && cameraAngleRaw === '背面') {
    pushIssue(warnings, 'DIALOGUE_FACE_UNREADABLE',
      `镜 ${label}：机位取「背面」且有画内台词（${inFrameSpeakers.join('、')}）——说话人只剩后脑勺。背拍要保留台词就标 offscreen/画外音，否则换正面系机位（正面/侧45度/过肩）`, shot)
  }
  // ── 说话人面部静态锁（2026-11-06 立，段442 三次单变量出片实证）────────────────
  // 有画内台词的镜，说话人面部若被写成静态造型，模型会照文本演定格：
  //   · 全程闭眼+嘴角下撇 → 台词整句被丢弃且嘴零开合（下午版与 fully_copy 实验双证）；
  //   · 只摘闭眼、保留下撇 → 台词念了但嘴仍不动（textfix 实验）；
  //   · 两者都摘除、写可见开合 → 嘴部开合正常（mouthfix 实验）。
  // 「嘴随台词同步」的编译层从句压不过这些静态锁，故必须在分镜侧告警。
  // 判据读中文权威字段（description / worldStateIn / actionNote）+ 英文 finalFrame；
  // 「先闭后睁」（有睁开变化）与「写了开合运动词」是合法写法，不报。画外/旁白不报。
  if (inFrameSpeakers.length) {
    const faceText = [
      String(valueOf(shot, 'description') || ''),
      wsiIn,
      String(valueOf(shot, 'actionNote', 'action_note') || ''),
      String(valueOf(shot, 'finalFrame', 'final_frame') || ''),
    ].join('；')
    const EYES_OPEN_RE = /睁开|睁眼|eyes?\s+open|opens?\s+(both\s+)?(its\s+)?eyes/i
    const EYES_SHUT_RE = /双眼[^。；]{0,6}(紧闭|闭起|闭着)|紧闭|闭目|eyes?[^.]{0,30}(closed|shut)|pressed shut|shut-eyed|close both eyes/i
    const MOUTH_MOTION_RE = /一张一合|一开一合|开合|翕动|口型|嘴随|嘴部(动作|运动)|mouth movements|opening and closing|opens and closes|sync/i
    const MOUTH_STATIC_RE = /嘴角[^。；]{0,10}(下撇|向下|一撇|抿)|抿嘴|抿成一条|mouth[^.]{0,40}(droop|pout)|lips pursed/i
    const locks = []
    if (EYES_SHUT_RE.test(faceText) && !EYES_OPEN_RE.test(faceText)) locks.push('全程闭眼')
    if (MOUTH_STATIC_RE.test(faceText) && !MOUTH_MOTION_RE.test(faceText)) locks.push('静态嘴形（嘴角下撇/抿嘴）')
    if (locks.length) {
      pushIssue(warnings, 'DIALOGUE_FACE_STATIC_LOCK',
        `镜 ${label}：${inFrameSpeakers.join('、')} 在本镜有画内台词，但面部被写成静态造型（${locks.join(' + ')}）——出片实证会把脸锁成定格：嘴零开合，严重时整句台词被丢弃；编译层「嘴随台词同步」从句压不过它。修法优先改拍法、不要改人物：①把这句话挪到只拍嘴部/局部的镜（眼睛不入画，闭不闭都无所谓）；②或把这句标成 offscreen 画外音；③仅当剧情确实需要睁眼时才写「先闭后睁」的变化。嘴部必须写「小嘴一张一合/嘴随台词开合」的可见过程，不要用嘴角下撇/抿嘴当说话状态（2026-11-06 段442 单变量出片实证）`, shot)
    }
  }
  const points = parseActionPoints(valueOf(shot, 'actionNote', 'action_note'))
  // 拍点数量取决于已定稿分镜的表演节奏。Skill 分镜规则没有按镜头
  // 时长规定固定上限，因此不能用未经来源确认的预算否决或改写原分镜。
  // 普通生成阶段仅保留观测结果；拍点间隔不是 Skill 或 Ref2VA 的失败条件。
  for (let i = 1; i < points.length; i++) if (points[i] <= points[i - 1]) pushIssue(warnings, 'ACTION_POINT_ORDER', '动作拍点未按时间递增', shot)
  // 浮点容差：start/end 是毫秒取整后的绝对时间，end-start 常比 duration 大 1e-15（如 23.85-22.65=1.2000000000000028），
  // 不加容差会把「时间轴正好等于 duration」的镜误报成 DURATION_MISMATCH（ep55 实测 32/69 镜全是这种假阳性）。
  if (duration && Number.isFinite(start) && Number.isFinite(end) && end - start > duration + 0.001) pushIssue(warnings, 'DURATION_MISMATCH', '时间轴长度大于 duration', shot)
  validateActionTiming(shot, errors, warnings)
}
function appendDurationBudgetIssues(document, context, errors, warnings) {
  if (context.normalizationScope === 'shot' || context.singleShot) return
  const issues = [...(document.durationBudgetViolations || []),
    ...storyboardDurationBudgetIssues(document, { script: context.script })]
  const seen = new Set()
  for (const issue of issues) {
    const key = JSON.stringify([issue.scope, issue.scene, issue.kind, issue.budget, issue.total])
    if (seen.has(key)) continue
    seen.add(key)
    ;(issue.level === 'error' ? errors : warnings).push({ ...issue, code: issue.code || 'DURATION_BUDGET_CONFLICT' })
  }
}

// 同一结构校验同时服务生成、保存与忠实导入；缺失旧结构只标待核对。
function appendStructuredStateIssues(document, context, errors, warnings) {
  const names = assetNames(context)
  const knownCharacters = names.characters
  const knownProps = Array.isArray(context.props) ? names.props : null
  for (const scene of Array.isArray(document.scenes) ? document.scenes : []) {
    if (!scene || typeof scene !== 'object' || Array.isArray(scene)) continue
    const sceneDirectory = scene.locationRefs ?? scene.location_refs_json
    const ledger = createPhysicalStateLedger()
    if (context.previousShot) { preparePhysicalStateLedger(ledger, context.previousShot, context); advancePhysicalStateLedger(ledger, context.previousShot) }
    const shots = Array.isArray(scene.shots) ? scene.shots : (Array.isArray(scene.segments) ? scene.segments : []).flatMap((segment) => segment?.shots || [])
    for (const [index, shot] of shots.entries()) {
      if (!shot || typeof shot !== 'object' || Array.isArray(shot)) continue
      // 扫描/补全入口可能把多场DB行放在同一wrapper；每镜必须保有自己的目录与场次边界。
      const locations = normalizeLocationRefs(sceneDirectory ?? shot.locationRefs ?? shot.location_refs_json ?? [])
      const previous = preparePhysicalStateLedger(ledger, shot, context)
      const result = validateShotStates(shot, { knownCharacters, knownProps,
        locationRefs: locations.refs, previousShot: previous, continuousWorld: true })
      advancePhysicalStateLedger(ledger, shot)
      for (const message of locations.errors) pushIssue(errors, 'LOCATION_REFS_INVALID', message, shot)
      for (const issue of result.errors) pushIssue(errors, issue.code, issue.message, shot, { field: issue.field })
      for (const issue of result.warnings) pushIssue(warnings, issue.code, issue.message, shot, { field: issue.field })
      if (result.initial.status === 'missing' && result.final.status === 'valid' && result.final.entries.length) {
        pushIssue(warnings, 'INITIAL_STATE_UNREGISTERED', '本镜尚无结构化开场状态，保留原画面并待核对；不从末态或台词推断', shot)
      }
    }
  }
}

export function validateStoryboardDocument(document = {}, context = {}) {
  const errors = []
  const warnings = []
  appendDurationBudgetIssues(document, context, errors, warnings)
  appendStructuredStateIssues(document, context, errors, warnings)
  const rows = shotRows(document)
  const names = assetNames(context)
  // 跨空间挂载判据已改走 scene_analysis.spatial_group（context.sceneGroups），
  // 不再用「场景场号 vs 本镜场号」——场号与空间不是同一命名空间（ep7 场景资产 3 场、
  // 分镜场次 2 场，「对岸森林」在任何镜上都无法合法挂载）。原 sceneMeta 随之删除。
  warnSceneGroupContext(warnings, context)
  if (!Array.isArray(document?.scenes) || document.scenes.length === 0) errors.push({ code: 'SCENES_EMPTY', message: '分镜至少需要一个场次' })
  if (rows.length === 0) errors.push({ code: 'SHOTS_EMPTY', message: '分镜至少需要一个镜头' })
  // 段内切（2026-10-14）：按 segment_id 现场归组（扫描 doc 由 DB 行组装，镜带 segment_id、
  // 无 scene.segments 载荷）。两个用途：
  //   ① 镜级段语境 → validateShot（单切段 4-15 硬拦 / 多切切点 2-5 提醒）
  //   ② 段级边界 → Σ镜时长必须 4-15（与确认门 validateSegments 同口径——
  //      此前确认门有段检查、扫描没有，扫描却在用单镜时代的「镜 4-15」，两条路各拿半套规则）
  const segCutInfo = new Map()
  const segGroups = new Map()
  // 段末镜（台词预算用）：段内 start_time 最大的那一镜。是否扣除末 1 秒由该镜
  // actionNote 是否显式定格决定，不再对所有段末镜统一扣减。
  const segLastShotIds = new Set()
  const segLastShotKeys = new Set()
  for (const [sceneIndex, scene] of (document?.scenes || []).entries()) {
    if (!scene || !Array.isArray(scene.shots)) continue
    const segmentList = Array.isArray(scene.segments) ? scene.segments : []
    const segmentOf = new Map()
    for (const [segmentIndex, segment] of segmentList.entries()) for (const s of segment.shots || []) {
      segmentOf.set(s.id != null ? `i${s.id}` : `n${s.shotNumber || s.shot_number}`, segmentIndex)
    }
    const segmentNumberById = new Map()
    for (const [segmentIndex, segment] of segmentList.entries()) {
      if (segment?.id != null) segmentNumberById.set(String(segment.id), segment.segmentNumber ?? segment.segment_number ?? segmentIndex + 1)
    }
    for (const [shotIndex, raw] of scene.shots.entries()) {
      const shot = raw && { ...raw, sceneNumber: scene.sceneNumber ?? scene.scene_number ?? sceneIndex + 1,
        segmentNumber: raw.segmentNumber ?? raw.segment_number ?? null,
        shotNumber: raw.shotNumber ?? raw.shot_number ?? `${sceneIndex + 1}-${shotIndex + 1}` }
      if (!shot || typeof shot !== 'object' || Array.isArray(shot)) continue
      const segId = shot.segmentId ?? shot.segment_id ?? null
      const shotKey = timingShotKey(shot)
      const segmentIndex = segmentOf.get(shot.id != null ? `i${shot.id}` : `n${shot.shotNumber}`)
      const key = segId != null ? `g${segId}` : segmentIndex != null ? `s${sceneIndex}g${segmentIndex}` : shotKey
      let g = segGroups.get(key)
      if (!g) {
        const segMeta = segmentIndex != null ? segmentList[segmentIndex] : null
        const segmentNumber = (segId != null ? segmentNumberById.get(String(segId)) : null)
          ?? segMeta?.segmentNumber ?? segMeta?.segment_number ?? shot.segmentNumber ?? (segmentIndex != null ? segmentIndex + 1 : null)
        g = { cuts: 0, sum: 0, shotNumbers: [], firstShot: shot, sceneNumber: shot.sceneNumber, segmentNumber, lastId: null, lastKey: null, lastStart: -Infinity, shots: [] }
        segGroups.set(key, g)
      }
      g.shots.push(shot)
      const st = numberOf(valueOf(shot, 'startTime', 'start_time'))
      if (Number.isFinite(st) && st >= g.lastStart) { g.lastStart = st; g.lastId = shot.id; g.lastKey = shotKey }
      g.cuts += 1
      g.sum += numberOf(valueOf(shot, 'duration')) || 0
      g.shotNumbers.push(shot.shotNumber || shot.shot_number || shot.id || '')
      segCutInfo.set(shotKey, g)
    }
  }
  for (const g of segGroups.values()) if (g.lastId != null) segLastShotIds.add(String(g.lastId))
  for (const g of segGroups.values()) if (g.lastKey) segLastShotKeys.add(g.lastKey)
  context = { ...context, segCutInfo, segLastShotIds, segLastShotKeys }
  let previousEnd = 0
  rows.forEach((shot, index) => {
    validateShot(shot, index, previousEnd, names, errors, warnings, context)
    const end = numberOf(valueOf(shot, 'endTime', 'end_time'))
    if (Number.isFinite(end)) previousEnd = end
  })
  // 段级边界：Σ镜时长 = 段时长（出片提交时长），必须落在 H3 物理边界。
  // 单切段的同一数字已在镜级报 DURATION_INVALID，此处只查多切段避免双重报。
  for (const g of segGroups.values()) {
    if (context.normalizationScope !== 'shot' && g.cuts > 1 && (g.sum < H3_MIN_DURATION - 0.001 || g.sum > H3_MAX_DURATION + 0.001)) {
      const label = g.segmentNumber != null ? `分镜 ${g.sceneNumber}-${g.segmentNumber}` : `分镜（镜头 ${g.shotNumbers.join('、')}）`
      pushIssue(errors, 'SEGMENT_DURATION_INVALID',
        `${label} 总时长 ${Math.round(g.sum * 1000) / 1000}s 超出单次生成时长范围 ${H3_MIN_DURATION}-${H3_MAX_DURATION}s（一个分镜一次生成，含镜头 ${g.shotNumbers.join('、')}，总长必须在范围内）`,
        g.firstShot)
    }
  }
  // 造型体系混排/未标注两项提示已随 design_system 字段下线（2026-11-05）删除：
  // 字段不再产出与维护，检测只会 100% 休眠或全量误报，一并摘除。
  // 镜间角色连续性（软接续镜不得凭空丢角色）。此前该函数定义后从未被调用（死代码）——
  // 实测镜 1-2：承接镜里两只小熊消失却一路绿灯。此处接线，命中的是「上一镜在场、
  // 本镜既未声明离场也未出现在场状态」的角色。
  // 当前可见性由逐镜声明与独立状态核对，上一镜名单不能证明本镜必须同框。
  const expectedSceneCount = numberOf(context.scriptSceneCount, NaN)
  if (!context.singleShot && Number.isFinite(expectedSceneCount) && expectedSceneCount > 0 && document.scenes.length !== expectedSceneCount) {
    pushIssue(errors, 'SCENE_COUNT_MISMATCH', `分镜场次数 ${document.scenes.length} 与剧本场次数 ${expectedSceneCount} 不一致`)
  }
  // L2（2026-10-10）：TOTAL_DURATION_DRIFT 随 targetDuration 死参整链删除——
  // 前端无入口传目标时长，context.targetDuration 恒 undefined，该警告永远触发不了。
  return { ok: errors.length === 0, errors, warnings, shotCount: rows.length, totalDuration: previousEnd }
}

// 段级校验（2026-10-13，任务#3）：scene.segments 存在时检查段结构——
// 段是出片生成单元，段时长超出 H3 物理边界（4-15s）或段内无镜 = 落库后出片必炸。
// 段时长口径与 config.storyboard.durationMin/Max 同源（段语义，不再是镜语义）。
function validateSegments(scene, sceneIndex, errors) {
  if (!Array.isArray(scene?.segments) || !scene.segments.length) return
  const sceneNo = scene.sceneNumber ?? scene.scene_number ?? sceneIndex + 1
  for (const [segIndex, seg] of scene.segments.entries()) {
    if (!seg || typeof seg !== 'object' || Array.isArray(seg)) {
      errors.push({ code: 'SEGMENT_INVALID', message: `分镜 ${sceneNo}-${segIndex + 1} 的数据格式错误（不是对象）` })
      continue
    }
    const segNo = seg.segmentNumber ?? seg.segment_number ?? segIndex + 1
    const label = `分镜 ${sceneNo}-${segNo}`
    const shots = Array.isArray(seg.shots) ? seg.shots : []
    if (!shots.length) {
      errors.push({ code: 'SEGMENT_EMPTY', message: `${label} 没有镜头，无法出片，请补镜或删除该分镜` })
    }
    const declared = numberOf(valueOf(seg, 'duration'))
    if (Number.isFinite(declared) && (declared < H3_MIN_DURATION - 0.001 || declared > H3_MAX_DURATION + 0.001)) {
      errors.push({ code: 'SEGMENT_DURATION_INVALID', message: `${label} 时长 ${declared}s 超出单次生成时长范围 ${H3_MIN_DURATION}-${H3_MAX_DURATION}s（一个分镜一次生成）` })
    }
    const sum = shots.reduce((acc, s) => acc + (numberOf(valueOf(s, 'duration')) || 0), 0)
    if (Number.isFinite(declared) && shots.length && Math.abs(declared - sum) > 0.001) {
      errors.push({ code: 'SEGMENT_DURATION_MISMATCH', message: `${label} 声明时长 ${declared}s ≠ 分镜内镜头时长之和 ${sum}s` })
    }
  }
}

// 已定稿的分镜文件属于“忠实导入”，不应被 H3
// 生成建议二次否决。导入仍阻断结构损坏、时间轴损坏、资产不存在、末帧不可用
// 等会导致落库或出片失败的问题；软接续等需要人工判断的内容只记录 warning。
export function validateStoryboardImport(document = {}, context = {}) {
  // 已定稿文件的导入是数据转换，不是重新导演。Skill 分镜规则
  // 和 H3 Ref2VA 文档没有授权平台按动作密度、角色接续、双语状态锚点、
  // 空间证据或画风声明改写原镜头，因此这些语义检查不能阻断导入。
  // S4（2026-10-10）门禁真正生效：补齐头部注释承诺的三类硬阻断——此前只查
  // 「是不是个数组」，五个闸口传入的资产清单 / requireReferenceImages /
  // targetDuration 全部是死参，坏数据（资产缺失、
  // 时间轴损坏）一路绿灯进库直到出片才炸。忠实导入原则不变：
  // 语义判断（动作密度/接续/措辞）仍不阻断，只拦落库或出片必炸的硬问题。
  const errors = []
  const warnings = []
  for (const issue of document.durationIssues || []) errors.push(issue)
  appendDurationBudgetIssues(document, context, errors, warnings)
  appendStructuredStateIssues(document, context, errors, warnings)
  if (!Array.isArray(document?.scenes) || document.scenes.length === 0) {
    errors.push({ code: 'SCENES_EMPTY', message: '分镜至少需要一个场次' })
  }
  let shotCount = 0
  // 资产清单只在调用方实际提供时启用（未提供则不查，不虚构"必须提供"的约束）
  const hasAssetContext = (Array.isArray(context.characters) && context.characters.length)
    || (Array.isArray(context.scenes) && context.scenes.length)
    || (Array.isArray(context.props) && context.props.length)
  const names = hasAssetContext ? assetNames(context) : null
  warnSceneGroupContext(warnings, context)
  for (const [sceneIndex, scene] of (document?.scenes || []).entries()) {
    if (!scene || typeof scene !== 'object' || !Array.isArray(scene.shots)) {
      errors.push({ code: 'SCENE_SHOTS_INVALID', message: `第 ${sceneIndex + 1} 场缺少 shots 数组` })
      continue
    }
    validateSegments(scene, sceneIndex, errors)
    const segmentIndexByShot = new Map()
    for (const [segmentIndex, segment] of (Array.isArray(scene.segments) ? scene.segments : []).entries()) {
      for (const shot of segment?.shots || []) if (shot && typeof shot === 'object') segmentIndexByShot.set(timingShotKey(shot), segmentIndex)
    }
    const lastShotBySegment = new Map()
    for (const [index, shot] of scene.shots.entries()) {
      if (!shot || typeof shot !== 'object' || Array.isArray(shot)) continue
      const key = shot.segmentId ?? shot.segment_id ?? segmentIndexByShot.get(timingShotKey(shot)) ?? `shot-${index}`
      lastShotBySegment.set(key, shot)
    }
    for (const [shotIndex, shot] of scene.shots.entries()) {
      if (!shot || typeof shot !== 'object' || Array.isArray(shot)) {
        errors.push({ code: 'SHOT_INVALID', message: `第 ${sceneIndex + 1} 场第 ${shotIndex + 1} 镜不是对象` })
        continue
      }
      shotCount += 1
      validatePresenceAndState(shot, names?.characters, errors, warnings)
      // 1) 时间轴损坏：落库后时轴排序/顺延/合成直接炸（生成路径在 normalizeStoryboard
      //    之后才校验，时间必已赋值；DB 行路径时间恒在）
      const start = numberOf(valueOf(shot, 'startTime', 'start_time'))
      const end = numberOf(valueOf(shot, 'endTime', 'end_time'))
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
        pushIssue(errors, 'TIMELINE_INVALID', `第 ${sceneIndex + 1} 场第 ${shotIndex + 1} 镜时间轴非法（start=${start} end=${end}），无法落库排序`, shot)
      }
      // 台词坏 JSON 同样是容器损坏：不能让它在轻量出片门里静默变成无台词。
      const dialogueResult = parseDialogueDetailed(valueOf(shot, 'dialogue'))
      if (dialogueResult.error) {
        pushIssue(errors, 'DIALOGUE_JSON_INVALID', `第 ${sceneIndex + 1} 场第 ${shotIndex + 1} 镜台词无法解析（${dialogueResult.error}），出片会静默丢失，请在分镜编辑器里重存该镜台词`, shot)
      }
      validateActionTiming(shot, errors, warnings)
      const segmentKey = shot.segmentId ?? shot.segment_id ?? segmentIndexByShot.get(timingShotKey(shot)) ?? `shot-${shotIndex}`
      const tailHold = lastShotBySegment.get(segmentKey) === shot ? dialogueTailHoldSeconds(shot) : 0
      for (const issue of dialogueTimingIssues(shot, { tailHold })) {
        pushIssue(issue.level === 'error' ? errors : warnings, issue.code, issue.message, shot)
      }
      // 2) 资产不存在/缺参考图/跨空间挂错（出片 422 或挂错锚），复用全量校验器的同一套判定
      if (names) validateAssets(shot, names, errors, warnings, context)
    }
  }
  if (shotCount === 0 && errors.length === 0) errors.push({ code: 'SHOTS_EMPTY', message: '分镜至少需要一个镜头' })
  // totalDuration 仍返回（调用方可能用于展示），但不再与任何"目标时长"比较（L2 死参删除）。
  let lastEnd = 0
  for (const shot of shotRows(document)) {
    const end = numberOf(valueOf(shot, 'endTime', 'end_time'))
    if (Number.isFinite(end)) lastEnd = end
  }
  return { ok: errors.length === 0, errors, warnings, shotCount, totalDuration: lastEnd || null }
}

// validateStoryboardRows 已删除（2026-11-18 死代码清理）：行式输入的包装器全库零调用，
// 两个真实入口（保存校验 / 扫描）都直接走 validateStoryboardDocument。

export function formatStoryboardValidationError(result, limit = 12) {
  const issues = [...(result?.errors || []), ...(result?.warnings || [])]
  const max = Math.max(1, Number(limit) || 12)
  return issues.slice(0, max).map((issue) => `${issue.shotNumber ? `镜${issue.shotNumber} ` : ''}${issue.message}`).join('；') || '分镜契约校验失败'
}

// ── W2 治理：分镜语义契约（R1 主体在场 / R2 相邻镜机位 / R3 表演下限 / R4 动作容量 / R5 中英方位镜像）──
// 2026-10-07 W2 排障裁定：本次成片五伤中三类（空镜、同机位重放、零表演）的直接作者
// 都是分镜输出，而生成链路此前只跑结构校验（Import），语义检查从未接线。
// 本函数移植自 W2 排障的实测扫描脚本（generated/compose-review/new-contract-scan.mjs，
// 已对集4真实数据跑通：23 镜命中 error 9 / warning 6，与人工看片台账一致）。
// 字段兼容蛇形（DB 行）与驼峰（normalizeStoryboard 产物）双命名。

const PERF_A_TIER = ['大远景', '远景', '全景', '中全景', '中景']
const PERF_STATIC_RE = /保持静止|保持不动|纹丝不动|静止无动作|完全静止|无任何变化|画面凝固|贴伏不动/
// 景别档位（远→近，值即"档"）：G1 段缝景别落差用（Skill 机检 C18m 的「级」口径）。
// 按**五档分组**而非十级细排：平台词汇比 Skill 六档制更细（多出中全景/中近景），
// 十级细排会让「中景→近景」这种业内视作相邻一档的接续被判成 2 级跳切（误报面）。
// 分组后同义词同档：远景组 / 全景组 / 中景组 / 近景组 / 特写组。
const SHOT_SIZE_LADDER = new Map([
  ['大远景', 0], ['远景', 0], ['大全景', 0],
  ['全景', 1], ['中全景', 1],
  ['中景', 2], ['中近景', 2],
  ['近景', 3],
  ['特写', 4], ['大特写', 4],
])
// 段缝过渡手段（任一侧出现即不算跳切）
// 段缝过渡豁免词表已收口至 quantGuardrails.SEAM_TRANSITION_WORDS（2026-11-18，审计 A5）：
// 此前两份词表（此处 6 词 vs QG 10 词），段缝处写「视线匹配」时 QG 侧豁免、本侧照报。

// ── G10/G11 词表（2026-10-17 对齐 Skill 机检 C17b/C17c）──────────────────────
// 站位声明里的人名锚点：@人名（止于空格/标点/括号）。
// 2026-11-06 补 · 与 。：站位行是「@一二：中央偏右·面向西侧@布布·站姿·摆手僵在胸前」，
// 旧版不把 · 当终止符，会把「布布·站姿·摆手僵在胸前」整个当角色名——同一角色每段
// 姿态文案不同，跨段键名必然不同，C17e「新人物未交代」误报（场1 seg442/443 实证）。
// 口径对齐 compileShot/doubao 的 @名解析。
const BLOCKING_NAME_RE = /@([^\s@（）()【】{}，、；;：:·。]+)/g
// C17c 背景锚点词（与 Skill validate_prompt.py ANCHOR_WORDS 同表）：
// 站位连续性靠「人物相对背景不动」，每个人须绑一个身后/侧后的背景物。
const BLOCKING_ANCHOR_WORDS = ['身后', '背后', '侧后', '后方', '背靠', '身后侧', '后侧']
// C17c 豁免（与 Skill ANCHOR_EXEMPT 同表）+ 单角色段（无轴线可言，P3 口径）。
const BLOCKING_ANCHOR_EXEMPT_RE = /无背景锚点|免锚点|无锚点|无背景|空镜|单角色/
// C17b 豁免（Skill 实现只机检「电话·远程」一族；对镜独白/一方离场两类不机检，同口径）。
const PHONE_REMOTE_RE = /电话|通话|听筒|视频通话|对讲机/
// C17b 台词镜门槛：含台词镜 ≥6 才判（Skill 原值；平台段 2-5 镜较短，本条天然低频，
// 不为他降门槛——降了会把普通双人对话段全打成"缺关系镜"）。
const RELATION_SHOT_MIN_DIALOGUE = 6

// ── 第三轮对齐 Skill（2026-10-18）：C17d 跨段站位漂移 / C17e 人数变化 / C18a 段首人物锚 ──
// C17d 位置词与位移词：相邻两段站位声明里同一人位置/锚点变了，且后段未写位移 → 漂移。
const BLOCKING_POS_RE = /画面偏左|画面偏右|画面左|画面右|画面中央|画面中心|画面中间|左前|右前|左后|右后|居中/
const BLOCKING_MOVE_RE = /移动|走到|走来|走过去|挪|换位|起身|站起|坐下|躺下|移位|转到|绕到|移至|走到位/
// C17e 新面孔过渡词（与 Skill 同表）：画内入画/画外先声/空镜转场/末镜过渡 四族。
const SEGMENT_ENTER_WORDS = ['入画', '走进', '进门', '跨门槛', '推门', '从外', '声先入', '传来', '空镜', '转场']
// C18a 空镜声明：段首镜无人是合法的，但要写明是空镜，否则渲染出"忘了放人"的空场景。
const EMPTY_SHOT_DECLARE_RE = /空镜|无人物|无人出镜|环境镜|纯景物|纯环境/

// 解析站位声明为 人名→{位置词, 锚点物}（C17d 用）。窗口取「该 @ 到下个 @」，截到「轴线」
// 标记为止（与 G11 同口径：轴线描述里的词不进个人窗口）。
function parseBlockingPlanMap(planText) {
  const hits = [...String(planText || '').matchAll(BLOCKING_NAME_RE)]
  const map = new Map()
  hits.forEach((m, idx) => {
    const end = idx + 1 < hits.length ? hits[idx + 1].index : planText.length
    const win = planText.slice(m.index, end).split('轴线')[0]
    const posM = win.match(BLOCKING_POS_RE)
    const anchorM = win.match(/(?:身后|背后|侧后|后方|背靠|身后侧|后侧)(?:是|为|的)?([^，。；、\s]{2,8})/)
    map.set(m[1], { pos: posM ? posM[0] : '', anchor: anchorM ? anchorM[1] : '' })
  })
  return map
}

// 段级分组（P2/P3 共用）：①镜行带 segment_id（扫描/存量 DB 路径，站位文本从
// context.segmentBlocking 取）；②生成期 scene.segments[].shots 结构（shotNumber 对回镜行）。
// 两路都无 → 返回空数组，段级校验整体跳过（旧拍平数据段=镜，判定会误报）。
function buildSegmentGroups(scene, list, context = {}) {
  const segBlockMap = context.segmentBlocking || {}
  const bySegId = new Map()
  for (const s of list) {
    const sid = valueOf(s, 'segmentId', 'segment_id')
    if (sid === undefined || sid === null || sid === '') continue
    const key = String(sid)
    if (!bySegId.has(key)) bySegId.set(key, { shots: [], blockingPlan: String(segBlockMap[key] || '') })
    bySegId.get(key).shots.push(s)
  }
  if (bySegId.size) return [...bySegId.values()]
  const groups = []
  if (Array.isArray(scene?.segments) && scene.segments.length) {
    const byNumber = new Map(list.map((s) => [String(s.shotNumber ?? s.shot_number ?? ''), s]))
    for (const seg of scene.segments) {
      const rows = (Array.isArray(seg?.shots) ? seg.shots : [])
        .map((r) => byNumber.get(String(r?.shotNumber || r?.shot_number || '')))
        .filter(Boolean)
      if (rows.length) groups.push({ shots: rows, blockingPlan: String(seg?.blockingPlan || seg?.blocking_plan || '').trim() })
    }
  }
  return groups
}
const PERF_BEAT_RE = /(?:\bAt\s*)?\d+(?:\.\d+)?\s*(?:s|秒)|第\s*\d+(?:\.\d+)?\s*秒|t\s*=\s*\d+(?:\.\d+)?\s*s/i
const PERF_POSITION_RE = /frame (?:left|right|center)|画面左|画面右|画面中央|画面中心|center frame|at frame/
// 画面前景/景深层次词（单实例判据用）。只认明确的前景词，不认"前中后景"里的泛指。
const FG_DEPTH_RE = /前景|foreground|虚化|焦外/i
// 身体部位词（从属表达形态：越过「她的头顶」/「他的肩侧」）。
const BODY_PART_RE = '头顶|头|肩|背影|后脑|侧脸|发|手|手臂|手腕'
// 画面前景里以「越过/跨过/透过 + 角色 + 身体部位」或「前景/虚化 + 角色 + 部位」形态出现的角色。
// 这类写法本身合法（Skill：前景可用人物局部做框架），但同一角色若在中景再被点名一次，
// H3 会把两处各渲染成一个实体（实测 seg-170 1-2 成片出现两个同名角色）。
function foregroundPartNames(text) {
  const t = String(text || '')
  const names = new Set()
  const patterns = [
    new RegExp(`(?:越过|跨过|透过|前景[是为]?)[^，。；\\n]{0,10}?@?([^\\s@，。；·：=]{1,12}?)(?:的)?(?:${BODY_PART_RE})`, 'g'),
    new RegExp(`@?([^\\s@，。；·：=]{1,12}?)(?:的)?(?:${BODY_PART_RE})[^，。；\\n]{0,8}?(?:在前景|位于前景|虚化|焦外)`, 'g'),
  ]
  for (const re of patterns) {
    for (const m of t.matchAll(re)) {
      const n = String(m[1] || '').trim()
      if (n) names.add(n)
    }
  }
  return names
}
// 画面侧位归一（L/R/C）。worldState 排版为「@名=画面右·姿态·…」，取角色名之后 24 字窗口，
// 先判左右再判中央（「画面中央偏左」必须落 L，不能被「画面中央」抢先判成 C）。
function frameSideOf(text, name) {
  const t = String(text || '')
  const n = String(name || '').trim()
  if (!t || !n) return ''
  const idx = t.indexOf(n)
  if (idx < 0) return ''
  // 只取角色名之后、最近分隔符之前的那一段：worldState 排版为「@名=画面右·姿态·…」，
  // 若把整个 24 字窗口都算进来，「小手伸向画面左」这类**目标方向**会被误读成该角色的站位。
  const tail = t.slice(idx + n.length, idx + n.length + 40)
  const seg = tail.split(/[·；;@，,。\n]/)[0] || ''
  if (/画面(?:中央)?偏?左|frame\s*left|left\s*of\s*frame/i.test(seg)) return 'L'
  if (/画面(?:中央)?偏?右|frame\s*right|right\s*of\s*frame/i.test(seg)) return 'R'
  if (/画面中央|center\s*frame|frame\s*cent(?:er|re)/i.test(seg)) return 'C'
  return ''
}
// 词表走 config（env 可整体覆盖），避免把具体剧种的肢体词写死在规则里。
const PERF_INSERT_RE = new RegExp(config.video?.h3InsertShotWords, 'i')

// ── 节奏下限参数（2026-10-12，集29 成片复盘）────────────────────────────────
// 全部读 config.storyboard（单一事实源），此处只做兜底默认值，不另写业务字面量。
const LONG_SHOT_BEAT_MIN_SEC = config.storyboard?.longShotBeatMinDuration ?? 5
const LONG_SHOT_MIN_BEATS = config.storyboard?.longShotMinBeats ?? 2
const DECLARED_STATIC_TAIL_MAX_SEC = config.storyboard?.declaredStaticTailMaxSec ?? 1
// 「末 Ns」尾部相位声明；配合静止词判定这是**导演声明的**静止尾（不是生成缺陷）。
// 声明式静止尾与生成缺陷的处置完全不同：前者合成侧禁止修剪、只能分镜侧收紧；
// 后者走视频侧帧差 QC（阈值 config.video.freezeFrameDiffThreshold）。
const PERF_TAIL_PHASE_RE = /(?:末|最后)\s*(\d+(?:\.\d+)?)\s*s/i
// 只在**尾部相位文本内部**找静止证据（不用 slice(-N)：前一个拍点的「睫毛轻颤」会误伤）。
// 只有「强静止」词才算：平台惯用的「保持…姿态/表情」是合法 hold（常带微动作或台词），
// 全库实测（集29 19 镜）若把「保持」当静止词会命中 9 镜，红条被稀释到不可用——
// 收紧到强静止词后仅命中 1 镜（1-3，正是成片里尾帧冻结+1.5s 静音的那一镜）。
const PERF_TAIL_STILL_RE = /保持不动|静止不动|静止无动作|完全静止|保持静止|纹丝不动|定格|凝固|无任何变化|毫无变化|不动/
// 反向证据：尾部相位里出现运动/台词/运镜即不是死尾，直接放过。
const PERF_TAIL_MOTION_RE = /呼吸|喘|说话|台词|张嘴|颤|抖|拍|晃|摆|转|抬|低|微微|轻轻|继续|镜[头]?(?:缓慢|极缓慢|继续)?(?:拉|推|摇|移|跟)/

// R6 恢复类动作词表：这些动作的语义前提是「开场处于受损/非常态」，而该态只可能来自
// 上一镜收尾——硬切开场自主构图时模型无从得知，动作必然失去参照系。
// 防误报三刀（全库实测收紧）：①「稳住/回稳」歧义大（倾斜中保持、已稳定态描述均用），
// 只收「回正」级明确恢复；②「恢复静(止)/平(静)」是画面回静非受损恢复，负向排除；
// ③「继续/仍/重新迈步」类状态词刻意不收（插入镜常用、误报面大）。
const R6_RECOVERY_RE = /恢复(?!静止|平静)|回正|重新站稳|收势归位/

// perfField：取 shot 行的字符串字段做检查口径。
// ⚠️ 潜伏约束（2026-10-22 加 typeof 守卫）：禁用于 dialogue 等非字符串字段。
// 历史教训（工作记忆）：dialogue 在内存态是对象数组 [{speaker,text}]，String(v) 会得到
// "[object Object]" → 生成路径判据恒不响或恒错响，DB 路径（dialogue 是 string）正常 →
// "生成时失效、扫描时正常"的隐性 bug。R12 台词句数、R2 对话正反打豁免已分别改用
// parseDialogue(valueOf(...)) 与 isDialoguePingPong 修复，但 perfField 通用陷阱仍在。
// 加 typeof throw 强制未来新判据若误传对象字段立刻报错——已 grep 确认现存调用方都是
// 字符串字段（description/final_frame/world_state_*/action_note/duration/shot_type/
// camera_*/goal/goal_en/emotion_anchor/info_points），throw 安全不破坏现存。
const perfField = (row, ...keys) => {
  for (const k of keys) {
    const v = row?.[k]
    if (v !== undefined && v !== null) {
      if (typeof v === 'object' && !Array.isArray(v)) {
        throw new TypeError(`perfField 不支持对象字段（dialogue 等用 valueOf+parseDialogue）：${k}=${JSON.stringify(v).slice(0, 80)}`)
      }
      const s = String(v).trim()
      if (s !== '') return s
    }
  }
  return ''
}
const perfNames = (row) => {
  const raw = row?.characters
  if (Array.isArray(raw)) return raw.map((x) => String(x || '').trim()).filter(Boolean)
  try { const v = JSON.parse(raw || '[]'); return Array.isArray(v) ? v.map((x) => String(x || '').trim()).filter(Boolean) : [] } catch { return [] }
}
// 宽松名匹配：全名命中，或去掉首字后的尾串命中（「大白熊」的动作常写成「白熊…」）
const perfNameHit = (text, name) => {
  if (!text || !name) return false
  if (text.includes(name)) return true
  const short = name.length >= 3 ? name.slice(1) : name
  return short.length >= 2 && text.includes(short)
}

// 角色是否是动作分句的主语。不能用整段 includes：「布布眼睛直视前方的一二」里
// 一二只是视线宾语，并没有自己的动作；goal 反应落地判据只认「一二……」这种主语分句。
function actionSubjectHit(text, name) {
  const bare = String(name || '').replace(/^@/, '').trim()
  if (!text || !bare) return false
  return splitActionClauses(text).some((raw) => {
    const clause = raw
      .replace(/^(?:随后|然后|接着|同时|末拍|台词(?:念|说)(?:完|毕|后)|欢喜念毕)[，,]?\s*/, '')
      // 「左前景布布 / 画面右侧的@布布 / 前景中@布布」仍是该角色主语，纯位置修饰不影响判定。
      // 方位后缀（中/里/处/内/侧/上/边）必须一起剥（2026-11-23 实证）：旧正则只剥到「前景」，
      // 子句保持「前景中@布布…」形态，startsWith('布布') 为 false → hold 事件已承载、actionNote
      // 也写了「前景中@布布的身体维持半躺支撑姿势不动」，机检仍误报 GOAL_REACTION_NOT_ACTED。
      .replace(/^(?:画面)?[左右]?(?:前景|后景|背景|侧)[中里处内上边侧]?的?\s*/, '')
      .replace(/^@/, '')
    return clause.startsWith(bare)
  })
}

// 反应段里的角色名若是「等待/观察/看向」等感知动词的宾语（被等待、被观察的对象），
// 表演主体其实是本镜自己，不能反过来要求 actionNote 出现该角色的动作拍点。
// 反例：反应{等待布布动身}（一二在等）、反应{小心观察一二后背动态}（布布在看）。
// 只在角色名处于动词之后时生效；「布布身体一僵」这类主语型反应照旧硬判。
const REACTION_OBJECT_LEAD_RE = /(?:等待|等候|静候|等|观察|看向|望向|注视|凝望|留意|注意|打量|盯着|察觉|听|看|望)(?:着|了)?\s*@?$/
function reactionNameIsObject(reactionSeg, name) {
  const text = String(reactionSeg || '')
  const idx = text.indexOf(String(name || ''))
  return idx > 0 && REACTION_OBJECT_LEAD_RE.test(text.slice(0, idx))
}

// 反应段接收者识别（2026-11-22 提炼，判据与 validateStoryboardPerformance 内联块一字不差）：
// 反应段能**唯一**识别一个已声明角色、且该角色不在感知动词宾语位时，才是本镜的「反应接收者」。
// 多人/群体反应、宾语型（等待/观察对方）一律返回 ''——不猜，避免误报。
// 两个消费方：①validator 的 GOAL_REACTION_OFFSCREEN / GOAL_REACTION_NOT_ACTED；
// ②计划层硬校验（doubao.preparePlanSegments）：反应接收者必须在本镜时间计划里有主体事件。
export function reactionReceiverOf(goal, characters) {
  const goalSegs = String(goal || '').split('|').map((x) => x.trim()).filter(Boolean)
  const reactionSeg = String(goalSegs[3] || '').replace(/^反应\s*[{(]?/, '').replace(/[})]$/, '').trim()
  if (!reactionSeg) return ''
  const reactors = (Array.isArray(characters) ? characters : [])
    .map((c) => String(c || '').replace(/^@/, '').trim())
    .filter((c) => perfNameHit(reactionSeg, c))
  if (reactors.length !== 1) return ''
  const receiver = reactors[0]
  return reactionNameIsObject(reactionSeg, receiver) ? '' : receiver
}

// 情绪锚点 → 核心机位组合的签名表已于 2026-11-22 退役（机位由计划层直接选型）：
// 本文件不再加载 anchorSignatures 的锚点表，也不再核销锚点↔机位一致性。

// 状态栏里某角色的条目原文（找不到返回 ''）——用于入场矛盾判据引用原文。
function stateEntryOf(stateText, name) {
  for (const entry of splitStateEntries(stateText)) {
    const body = entry.replace(/^@/, '')
    if (body.startsWith(name) || perfNameHit(body.slice(0, 24), name)) return entry.trim()
  }
  return ''
}

// 入场动作判据词形（2026-11-07 段447 镜1-2 实证）：
// description「从左侧画面外的矮柜旁快步跑出」+ actionNote「自左侧边缘快步跑入画面中央地毯边缘」，
// 而 worldStateIn 把布布登记为「地毯右侧·站姿」——t=0 时他已在画面里站定，入场动作无处发生，
// 出片只能二选一：要么首帧没有他、要么"跑出"变成原地平移。二者都不是剧本写的戏。
// 只认「画外 → 画内」的**跨边界**词形；「朝画面外走」「自画面右侧走到左侧」都不算（那是在场移动）。
const ENTRY_CROSSING_RE = new RegExp([
  '(?:从|自)[^，。；;：:]{0,16}(?:画面外|画外|画框外|镜头外)[^，。；;：:]{0,16}(?:跑出|走出|冲出|闯入|跳进|迈入|踏进|赶来|出现|闪出|钻出|现身|进来|跑入|走入|冲入)',
  '(?:跑|走|冲|闯|跳|迈|踏|钻|闪|爬|扑)(?:入|进)(?:画面|镜头|画框|画)',
  '(?:进入|跃入|切入)(?:画面|镜头)',
].join('|'))

export function validateStoryboardPerformance(document = {}, context = {}) {
  const errors = []
  const warnings = []
  const scenes = Array.isArray(document?.scenes) ? document.scenes : []

  // 剧本场次块（台词承接判据的事实源）：调用方可显式传 scriptBlocks（生成路径上传的是模型
  // 实际看到的块）；不传时从 context.script 现切——perfContext 已装 episodes.script_content，
  // 因此两条扫描路径（episodes.js / storyboardScan.js）零改动即可跑该判据，不会静默跳过。
  const scriptBlocks = Array.isArray(context?.scriptBlocks) && context.scriptBlocks.length
    ? context.scriptBlocks
    : parseScriptSceneBlocks(context?.script)

  // R5 中→英角色名映射：final_frame 里角色名中英混用（平台规则允许英文列保留
  // 中文资产原名，但部分镜实际写了 name_en），无映射时 R5 只能命中中文名锚点——
  // 不误报但漏检英文命名的镜。扫描/自愈端点应传 context.characters 补齐。
  const perfAliases = new Map()
  for (const item of (context.characters || [])) {
    if (typeof item === 'string') continue
    const zhName = String(item?.name || '').trim()
    const enName = String(item?.name_en || item?.nameEn || '').trim()
    if (zhName && enName) perfAliases.set(zhName, enName)
  }

  // 全集台词索引：见 buildGlobalDialogueIndex 注释（挪场台词降级为对位提示，不再误报丢失）。
  const globalDialogueIndex = buildGlobalDialogueIndex(scenes)

  // 全集段序列：段缝判据（G1/G2）在 per-scene 循环结束后按此跑。
  // 段挂在 storyboard_scene 下，一场一段时相邻段跨场，只在单场里判会漏掉全部跨场段缝。
  const allSegGroups = []
  // 站位「画面左/右」判罚按【人物初始位】原文去重（2026-10-31 集41 实证：同一段文本
  // 被原样复制到多个段，4 处报错实为 2 份文本）。相同文本只报首个命中段；
  // 文本不同的段照常各报各的（都是独立违规）。
  const reportedFrameSideTexts = new Set()
  for (const [sceneIdx, scene] of scenes.entries()) {
    const list = (scene?.shots || []).map((raw, i) => ({
      ...raw,
      shotNumber: raw.shotNumber ?? raw.shot_number ?? `${scene.sceneNumber ?? ''}-${i + 1}`,
    }))
    // 剧本→分镜承接（场景级，置于逐镜循环之前）：台词零擅删 + 时长覆盖
    // 单镜验收（context.singleShot，2026-10-25）：这两条是**场次级**判据，需要整场上下文。
    // 单镜 scenes=[{shots:[shot]}] 时 sceneIdx=0，会拿剧本第 1 场的全部台词来比这一个镜头，
    // 必报 SCRIPT_DIALOGUE_DROPPED——实测连已保存、通过终验的镜头也报 4-5 项，导致
    // regenerateShot 的验收永不通过、局部修复被迫回退整场重写（白烧 227s）。单镜只跑镜级判据。
    if (!context?.singleShot) {
      validateScriptDialogueCoverage(scene, list, scriptBlocks, errors, warnings, sceneIdx, globalDialogueIndex)
      validateScriptDurationCoverage(scene, list, scriptBlocks, warnings, sceneIdx)
    }
    for (const [shotIndexInScene, s] of list.entries()) {
      const chars = perfNames(s)
      for (const issue of validateActionIntent(s, list.slice(0, shotIndexInScene))) {
        errors.push({ ...issue, shotNumber: String(s.shotNumber ?? s.shot_number ?? shotIndexInScene + 1) })
      }
      const desc = perfField(s, 'description')
      const finalFrame = perfField(s, 'finalFrame', 'final_frame')
      const wso = perfField(s, 'worldStateOut', 'world_state_out')
      const action = perfField(s, 'actionNote', 'action_note')
      const duration = Number(perfField(s, 'duration')) || 0
      // 单镜重生成/计划纠偏只跑 Performance（不跑 Document），这里补反应预算提示，避免单镜路径漏报；
      // 全集扫描会由 Document 路径统一上报，Performance 只在 singleShot 兜底，避免重复两条。
      if (context?.singleShot) {
        for (const issue of reactionPacingIssues(s)) pushIssue(warnings, issue.code, issue.message, s)
      }
      const cameraAngle = perfField(s, 'cameraAngle', 'camera_angle')
      const shotType = perfField(s, 'shotType', 'shot_type')
      // 进镜态提前取出：入场矛盾判据要用（原在 STATUS_LINE_FROZEN 段内声明）。
      // cameraElevation 的逐镜读取随锚点签名核销一并移除——机位一致性另有段级判据。
      const wsiState = perfField(s, 'worldStateIn', 'world_state_in')

      // 情绪锚点核销（EMOTION_ANCHOR_INVALID / EMOTION_ANCHOR_COMPOSITION_MISMATCH）
      // 已于 2026-11-22 随情绪锚点退役整块删除：机位由计划层直接选型（preparePlanSegments
      // 校验景别/机位合法性），不再按锚点反推核销，机位与锚点双事实源由此消除。

      // ── 入场动作 ↔ 进镜态矛盾（2026-11-07 段447 镜1-2 实证）──────────────
      // 画面写「从画面外跑出/跑入画面」，worldStateIn 却把该角色登记为已在场站定：
      // t=0 构图上他已经站好了，「从画外进入」这件事没有地方发生，出片首帧只能二选一——
      // 要么画面里没有他（后续凭空出现），要么「跑出」退化成原地平移。
      // 只在 worldStateIn 有该角色条目时判（条目缺失/整栏为空由 WORLD_STATE_IN_* 系列兜，
      // 不在此重复报）；只在同一分句内认角色名，避免跨句误挂到别人身上。
      if (String(wsiState).trim() && chars.length) {
        const entryClauses = String(`${desc}。${action}`).split(/[，。；;：:]/)
        const offscreenRegistered = new Set(offscreenStateSubjects(wsiState))
        const reported = new Set()
        for (const c of chars) {
          const bare = String(c).replace(/^@/, '')
          if (reported.has(bare) || offscreenRegistered.has(bare)) continue
          const hitClause = entryClauses.find((clause) => ENTRY_CROSSING_RE.test(clause) && perfNameHit(clause, bare))
          if (!hitClause) continue
          const entry = stateEntryOf(wsiState, bare)
          if (!entry) continue
          reported.add(bare)
          pushIssue(errors, 'ENTRY_STATE_CONTRADICTION',
            `「${hitClause.trim()}」写的是${bare}从画外进入画面的入场动作，但 worldStateIn 把他登记为已在场（「${entry}」），`
            + `t=0 时他就在画面里——入场动作没有起点。二选一修好：①进镜态补「画面外」注销（如「@${bare}=画面外·矮柜旁·待入画」，`
            + `worldStateOut 再写他入画后的位次）；②他本就在画内，就把这一拍改成镜内位移（跑近/挪到/转身），不要写「从画面外…跑出/入画」。`, s)
        }
      }

      // ── 机位必填（2026-10-28）：契约早已写「必填不得留空」，缺的是校验核销。─────────
      // 空 cameraAngle 时出片装配层拿不到朝向，模型只能自行补机位（站位/朝向漂移根因）。
      if (!cameraAngle) {
        pushIssue(errors, 'CAMERA_ANGLE_MISSING',
          `本镜 cameraAngle 为空——机位必填五值之一（正面/侧45度/侧面/过肩/主观）；留空出片只能由模型自行补机位，站位与朝向必然漂移`, s)
      }

      // ── 表演层（2026-10-19）：goal 四段（目标|障碍|战术|反应）─────────
      // 实测：提示词与契约都要求了，模型仍会选择性忽略新字段（purpose 出了、goal 全空）。
      // 光在提示词里要求不够——必须进校验错误清单，repairOnContract 才会带错误重试强制补写。
      const offscreenIn = new Set(offscreenStateSubjects(wsiState))
      const offscreenOut = new Set(offscreenStateSubjects(wso))
      const shotDialogue = parseDialogue(valueOf(s, 'dialogue'))
      const fullyOffscreenChars = chars.map((c) => String(c).replace(/^@/, ''))
        .filter((c) => offscreenIn.has(c) && offscreenOut.has(c))
      // 非说话画外角色不得进 characters（2026-11-08 段449 实证）：characters 是参考图与
      // 段内出现镜次的来源；把全程画外、又不开口的人列进去，编译会写成 appears in 本镜，
      // 状态栏的「画面外」压不过它。画外说话人例外（编译有 speaks from off-screen 分支）；
      // 画外→入画只一端标画外，不在此判据内。
      for (const bare of fullyOffscreenChars) {
        const hasLine = shotDialogue.some((d) => String(d?.character || d?.speaker || '').replace(/^@/, '').trim() === bare)
        if (!hasLine) {
          pushIssue(errors, 'OFFSCREEN_NONSPEAKER_LISTED',
            `角色「${bare}」的进镜态与出镜态都标为「画面外」，本镜也没有台词，却仍被列入 characters——出片会因此喂他的参考图并声明他在本镜出现。若他确实不入画：从 characters 移除，worldState 保留「画面外」登记即可；若他实际可见：删掉状态栏的「画面外」，并在 description/actionNote 写明他的可见状态`, s)
        }
      }
      const goalZh = perfField(s, 'goal')
      if (chars.length >= 2 && !goalZh) {
        pushIssue(errors, 'PERFORMANCE_LINE_MISSING',
          `本镜有 ${chars.length} 个角色在场但缺表演行 goal——必须补写「目标{及物动词·指向对手} | 障碍{什么挡着·代价} | 战术{动作动词} | 反应{接收者的可见反应}」一行式。缺表演行的人物交互会退化成物体交互（实测「推人」被演成「拉被角」）`, s)
      } else if (goalZh) {
        const goalSegs = goalZh.split('|').map((x) => x.trim()).filter(Boolean)
        if (goalSegs.length < 4) {
          pushIssue(errors, 'PERFORMANCE_LINE_INCOMPLETE',
            `表演行 goal 只有 ${goalSegs.length} 段，不足四段——必须按「目标{…} | 障碍{…} | 战术{…} | 反应{…}」一行式书写，反应段不可省`, s)
        }
        // ── Skill acting-rules §五 判据1：目标必须是「及物动词·指向对手」──────
        // 规则原文：「必须是及物动词，指向对手……不能是状态：『要愤怒』『要显得深情』——
        // 状态演不出来，目标演得出来」。此前四段齐全就放行，写「表达难过」也判合格。
        // 口径：只在**目标段**里查（战术段用「展示·推盘过去」是合法的），
        // 命中「展示类动词」或「要+情绪状态词」即违规。
        const objSeg = String(goalSegs[0] || '').replace(/^目标\s*[{(]?/, '').replace(/[})]$/, '').trim()
        if (objSeg) {
          // 只查**主句**（2026-10-31 集41 2-2 实证）：目标的可演性由主动词决定——
          // 「劝阻一二离开并表达不安」的主动词是及物「劝阻」，"并表达不安"只是补充子句；
          // 旧整段子串匹配把合法目标整条误杀。并列连接词切开后仅判首句，主句写展示
          // 动词/状态仍照报（「向布布表达亲近」无连接词，主句即全段，照旧命中）。
          const primaryClause = objSeg.split(/以及|并|且|、|，|,|；|;|：|:/)[0].trim() || objSeg
          const displayVerb = PERF_DISPLAY_VERBS.find((v) => primaryClause.includes(v))
          const wantState = PERF_WANT_STATE_RE.exec(primaryClause)
          if (displayVerb || wantState) {
            pushIssue(errors, 'PERFORMANCE_GOAL_IS_STATE',
              `表演行目标段「${objSeg}」的主句「${primaryClause}」写的是${displayVerb ? `展示类动词「${displayVerb}」` : `状态词「${wantState?.[1] || ''}」`}——目标必须是「及物动词·指向对手」，状态与展示演不出来；请改写成他要从**具体某个人**身上拿到什么。冲突场景示例：让他先开口留我 / 逼他承认；非对抗场景（亲密/安抚/守护）用给予与维持型及物动词，同样指向具体对手：哄她安心入睡 / 让她放松下来 / 护着她不被惊醒`, s)
          }
        }
        // ── 反应可见性 + 反应落地（2026-11-08 段449~451 六镜实证）──────────
        // goalEn 会直接织入出片提示词，但「反应」若只停在 goal、不进 actionNote，
        // 接收者就不会真的演；反应写在画外角色身上更不可见（画外只能出声，不能演神情）。
        // 只在反应段能唯一识别一个已声明角色、且该角色处于主语位时判；
        // 多人/群体反应不猜，宾语型（等待/观察对方）也不猜，避免误报。
        const reactionSeg = String(goalSegs[3] || '').replace(/^反应\s*[{(]?/, '').replace(/[})]$/, '').trim()
        // 接收者识别走导出函数（与计划层硬校验同一判据，避免两份口径漂移）；
        // 原内联条件 `reactionSeg && reactors.length===1 && !reactionNameIsObject(...)` 等价于
        // 「receiver 非空」，故改判 receiver。
        const receiver = reactionReceiverOf(goalZh, chars)
        if (receiver) {
          if (fullyOffscreenChars.includes(receiver)) {
            pushIssue(errors, 'GOAL_REACTION_OFFSCREEN',
              `表演行反应段「${reactionSeg}」把可见反应写在画外角色「${receiver}」身上——画外只能出声，神情/目光/姿态观众看不见。请把反应改到本镜画内的接收者身上，并在 actionNote 写出对应拍点`, s)
          } else if (!actionSubjectHit(action, receiver)
            && !/(两人|俩人|二人|两兽|他们|她们|它们|全员)/.test(action)) {
            // 群体动作可能已覆盖接收者，但无法机械确认，交给既有 R3 群指提示，不报硬错。
            // 主语分句前缀匹配对自然中文状语（如「蹲在前景的X」「与此同时…」）有误报（2026-12-27 ep55 4/4 误报）：
            // 降为 warn 只提示不拦出片、不触发重抽重试；计划层 reactionReceiverOf 结构化 subjects 约束不受影响。
            pushIssue(warnings, 'GOAL_REACTION_NOT_ACTED',
              `表演行反应段要求「${reactionSeg}」，但机检未在 actionNote 子句开头匹配到以「${receiver}」为主语的动作拍点（若已带位置/时间状语写出反应可忽略）。请核对是否已补该角色的可见反应；即使设计为“没有反应”，也要写保持不动/停顿/继续注视等可执行状态`, s)
          }
        }
      } else if (chars.length === 1 && !goalZh) {
        // ── Skill acting-rules §五 判据4 反面：单人空镜才豁免 ──────────────
        // 规则：「每个入画角色都有目标……单人空镜可豁免，写『本镜为过场空镜』」。
        // 原有 PERFORMANCE_LINE_MISSING 只管 ≥2 人，单角色表演镜（如"布布抱耳缩成一团"
        // 这种纯反应镜）整片缺表演设计却无人报警——实测 33 镜全缺。
        // 级别=warning：多为历史数据（goal 字段 2026-10-19 才接入，实测新生成 15/15 全覆盖），
        // 不进红条阻断；声明了空镜/无人物的一律豁免。
        const isEmptyShot = /空镜|过场|无人物|纯环境|景物/.test(`${perfField(s, 'description')} ${perfField(s, 'actionNote', 'action_note')}`)
        if (!isEmptyShot) {
          pushIssue(warnings, 'PERFORMANCE_LINE_MISSING_SOLO',
            `本镜有角色「${String(chars[0]).replace(/^@/, '')}」入画但缺表演行 goal——按「目标{及物动词·指向对手} | 障碍{什么挡着·代价} | 战术{动作动词} | 反应{接收者的可见反应}」补一行；单人空镜才可豁免（需写明「本镜为过场空镜」）。缺表演行的角色只会按画面描述做动作，不知道自己要什么`, s)
        }
      }

      // ── 状态栏「前态」冻结（Skill 单镜头模板 `状态：前 → 后` · 2026-10-19）────
      // 前态缺失由下方 W2 的 WORLD_STATE_IN_MISSING 兜（单一判据单码，不重复报）。
      // 有结构的两端只登记当时的事实，不能以首尾相同推断镜内没有动作或表演。
      // 旧文本保留原提示，结构冲突由共享初末态校验处理。
      // wsiState 已在上方提前取出，此处复用，不再重复声明。
      const hasStructuredEndpoints = ['initial', 'final'].every((phase) => parseStateArray(stateValue(s, phase)).status === 'valid')
      if (!hasStructuredEndpoints && String(wsiState).trim() && String(wso).trim()) {
        const normState = (x) => {
          const text = String(x || '')
          // 每个 @角色 条目是独立状态项；条目换序不是状态变化，不能靠字符串顺序制造假变化。
          const entries = text.split(/(?=@)/).map((entry) => entry.replace(/[\s@·:：=，,。；;（）()、]/g, '')).filter(Boolean)
          return entries.length > 1 ? entries.sort().join('|') : text.replace(/[\s@·:：=，,。；;（）()、]/g, '')
        }
        if (normState(wsiState) === normState(wso)) {
          pushIssue(warnings, 'STATUS_LINE_FROZEN',
            'worldStateIn 与 worldStateOut 完全相同——本镜没有任何状态变化；若 actionNote 写了动作拍点，两者必须不同态（卧→坐、手垂→手伸、耳在被外→耳缩进被子），否则节拍无起点', s)
        }
      }

      // ── 同一角色前景/中景双实例（Skill model-adapters §5.0.2 并列主体实证 · 2026-10-19）──
      // Skill 允许前景用人物局部做框架，但身体部位必须从属表达；平台把它写成具名主体两次
      // ⇒ H3 按两个实体渲染（seg-170 1-2 成片出现两个一二）。
      if (chars.length) {
        const fgNames = foregroundPartNames(desc)
        const doubled = []
        for (const raw of chars) {
          const n = String(raw).replace(/^@/, '').trim()
          if (!n || !fgNames.has(n)) continue
          const positions = []
          let idx = -1
          while ((idx = desc.indexOf(n, idx + 1)) >= 0) positions.push(idx)
          if (positions.length < 2) continue
          // 只有「再次作为主体出现」才算第二实例：第二次及以后的提及，其 ±12 字窗口里
          // 必须带姿态/位移动词。仅被当作视线/动作的宾语提到（「没有低头看@布布」）不算
          // ——ep8 2-3 就是这样一镜，泛匹配会误报。
          const secondIsSubject = positions.slice(1).some((pos) => {
            // 只在**本分句内**找姿态词：跨句取窗口会把下一句另一个角色的「站立」算进来
            // （ep8 2-3 就是这样误报的：「没有低头看@布布。@大白熊安静站立」）。
            const seps = ['。', '；', ';', '，', ',', '\n']
            const start = Math.max(...seps.map((p) => desc.lastIndexOf(p, pos))) + 1
            const end = Math.min(...seps.map((p) => {
              const i = desc.indexOf(p, pos)
              return i < 0 ? desc.length : i
            }))
            return /(坐|站|躺|卧|蜷|立|跪|趴|靠|裹|缩|蹲|倚|伏|侧身|俯身)/.test(desc.slice(start, end))
          })
          if (secondIsSubject) doubled.push(n)
        }
        if (doubled.length) {
          pushIssue(errors, 'CHARACTER_DOUBLE_INSTANCE',
            `画面描述里 ${doubled.join('、')} 同时出现在前景框架与中景主体中——同一镜具名两次会被渲染成两个实体（实测成片出现两个同名角色）；前景身体局部必须写成从属形态（「越过她的头顶」「他的肩侧」），中景只保留一处主体描述`, s)
        }
      }
      // ── W2 #5 预算前置（2026-11-18 退役）─────────────────────────
      // BUDGET_OVER_SOFT 已退役：阈值按已作废的 7000 上限写死（6300/×1.9 系数），而真实
      // H3_PROMPT_CHAR_LIMIT 早已调至 20000（enforcePromptBudget 注释自认现配置下不再触发）
      // ——该检查对中文源 >3316 字的镜高频误吓「出片会摘参考图」。真实超限防护在出片编译侧
      //（trimActionKeepBeats 保拍点 + 段路径 segmentPromptCharOverflow 告警），此处不再
      // 重复一套漂移的估算器。
      // （2026-11-22 中英双轨退役：原 W2 #7「英文翻译列 CJK 残留」机检读镜级英文列，随列一并删除；
      //   final_frame 的中文残留仍由 FINAL_FRAME_NOT_ENGLISH / 锚点自愈的注脚清洗承担。）

      // ── W2 连续性：world_state_in 必填（2026-10-19 由「仅承接镜」放宽到全镜）──
      // 旧口径（2026-10-10）只在显式声明承接的镜要求 world_state_in——理由是硬切镜
      // 「自主构图」。实测证明这个口径太窄：硬切镜虽然没有承接语义，但出片时**首帧同样
      // 需要构图约束**（compileShot 的 "The opening frame ... must show exactly" 就是
      // 由它生成的），缺了就是让模型自由开场。全库 117 镜只有 26 镜填了前态（22%），
      // seg-170 的 1-2 因此从"坐起前"直接变成"已经坐好"，坐起节拍被剪掉。
      // 合并自 STATUS_LINE_IN_MISSING：同一判据只留一个码，避免两处手写漂移。
      const wsi = perfField(s, 'worldStateIn', 'world_state_in')
      if (chars.length && !wsi) {
        pushIssue(errors, 'WORLD_STATE_IN_MISSING',
          '本镜有角色但缺进镜态 world_state_in——它是出片「首帧构图」的唯一约束（缺它开场句整句不出现，模型只能自由开场），也是承接链的接力声明；请补写「@角色：位次锚点·姿态·手持·朝向」——开盘镜按 description 的进镜状态写，段内后镜直接沿用上一镜 worldStateOut', s)
      }

      // ── W2-R4 动作容量：一镜一主动作弧 ─────────────────────────
      // 事件数 = At 拍点 + 起幅相位。超载则模型必丢步骤（1-2 实证：4s 排 5 事件，急拉揭示被吃）。
      const atBeats = (action.match(/At\s*\d+(?:\.\d+)?/gi) || []).length
      const hasOpeningPhase = /^\s*0[-~–]\d|起幅|开场/.test(action) ? 1 : 0
      const eventCount = atBeats + hasOpeningPhase
      const capacityCap = duration <= 4 ? 3 : duration <= 6 ? 4 : 5
      if (eventCount > capacityCap) {
        // R 系启发式统一 warn 级（2026-11-02 整改）：超载是导演可裁量的节奏决策
        pushIssue(warnings, 'R4_ACTION_OVERCAP',
          `本镜 ${duration}s 排了约 ${eventCount} 个动作事件（该时长档位上限 ${capacityCap}）——一镜一主动作弧，超载会导致模型丢步骤，请合并或拆分`, s)
      }

      // ── W2-R4d 动词密度机检（2026-10-14，段143 成片复盘）──────────────────
      // 【单镜动作密度】第 5 条（动词 ÷ 时长 ≤0.6）此前只活在生成期提示词文本里，
      // 校验侧只有 R4 事件数口径——事件数管「排了几个节拍」，管不住「节拍里塞了几个
      // 主动作」：2 主动作 + 2 反应拍 = 3 事件恰好贴线通过（4s 档上限 3），成片实测
      // 10 个设计拍点只演成 2 个（首帧→finalFrame 插值）。此处补上同口径机检。
      // 级别=warning：与 DIALOGUE_OVERLAP / R4b 同哲学——已定稿的紧凑排布不回溯否决，
      // 生成期由规则文本硬约束（段内切第 14 条），存量库只提醒不阻断。
      if (action && duration >= 1) {
        const verbCount = countLimbVerbs(action)
        const density = verbCount / duration
        if (density > ACTION_VERB_DENSITY_MAX) {
          pushIssue(warnings, 'R4_ACTION_VERB_DENSITY',
            `本镜 ${duration}s 的 actionNote 肢体动词约 ${verbCount} 个（密度 ${density.toFixed(2)}/s，上限 ${ACTION_VERB_DENSITY_MAX}）——出片会糊成首帧→finalFrame 插值、中间拍点丢失，请把第二个主动作让给相邻切点或拆新切点`, s)
        }
      }

      // ── R12 节拍密度下限（2026-10-17，对齐 Skill 段长倒推纪律；ep32 镜2-4 实证：7s 塞 6 动 2 台词 = 1.17s/拍）──
      // R4 管「事件数硬顶」、R4d 管「动词密度」，都管不住「动作+台词合计的每拍秒数」：
      // 台词不占动词、拍点未标 At 时事件数漏计，紧凑镜可双双贴线通过。
      // 口径：拍数 = max(At拍点事件数, 肢体动词数) + 台词句数；秒/拍 < beatSecMin（默认 2.0）→ WARN 只报不改。
      // 「设计静止」与无角色定场镜豁免（与 R11 同口径）。
      if (duration > 0 && chars.length && !/设计静止/.test(action)) {
        const dlgCount = parseDialogue(valueOf(s, 'dialogue')).length
        const beatCount = Math.max(eventCount, countLimbVerbs(action))
        const beatsR12 = beatCount + dlgCount
        const beatSecMin = Number(config.storyboard?.beatSecMin) || 2.0
        if (beatsR12 > 0 && duration / beatsR12 < beatSecMin) {
          pushIssue(warnings, 'R12_BEAT_TIGHT',
            `本镜 ${duration}s 约排 ${beatsR12} 拍（动作拍 ${beatCount} + 台词 ${dlgCount} 句），平均每拍 ${(duration / beatsR12).toFixed(2)}s（下限 ${beatSecMin}s/拍）——演不完会丢拍，请拆镜、加长或减拍。注意：平台会自动删除第二个及以后的主动作时间戳（一镜一主动作不变式），「补拍点」只能用起幅/收势措辞表达，新增 At 时间戳无效`, s)
        }
      }

      // ── W2-R4e 发力主体切换（2026-10-14 段内切成片复盘，第 14 条信号①·精判）──
      // 【单镜动作密度】第 2 条「一镜出现 ≥2 个角色各自独立发力必须拆镜」此前同样只活在
      // 提示词文本里。主体切换是**比动词密度更准**的丢动作前兆：对照两组实测样本——
      // A 组 4s 两刀位移发力、主体 A→B（密度 1.25），成片把剧情爽点整段糊掉；
      // B 组 4s 一个位移发力 + 一个反应拍（密度 1.50，更高），成片只显平淡、无剧情断裂。
      // 密度（R4d）抓不出这个差别，主体切换能，故 R4e 是本族判据里优先级最高的一条。
      const { effort, switches } = detectEffortBeats(action)
      if (switches.length) {
        pushIssue(warnings, 'R4_ACTION_SUBJECT_SWITCH',
          `本镜出现发力主体切换（${switches.join('、')}）——一镜内 ≥2 个角色各自独立发力时出片会把两个动作都糊成首帧→finalFrame 插值，请按角色拆成两个切点（各配新运镜），或把后一个发力让给相邻切点起笔`, s)
      }
      // ── W2-R4f 位移动词堆叠（第 14 条信号②·辅助）──────────────────────────
      // 主体相同也可能超载：同一角色在多个拍点连续做大幅位移（拽→拉→滚），
      // 模型同样只演首尾、中间过程丢失。≥2 个发力拍即提醒（保持拍与反应拍不计）。
      if (effort.length >= 2) {
        const verbs = effort.flatMap((b) => b.verbs).join('、')
        pushIssue(warnings, 'R4_ACTION_TRAVEL_STACK',
          `本镜 ${duration}s 有 ${effort.length} 个发力拍（位移动词：${verbs}）——同一角色连续大幅位移时出片只演首尾、中间过程丢失，请把后续位移让给相邻切点起笔（动作剪辑对位）或拆新切点`, s)
      }

      // ── W2-R4b 节奏下限：长镜必须承载 ≥N 个动作变化点（2026-10-12，集29 成片复盘）──
      // 与上方 OVERCAP 互补：上限定「别塞太多」，下限管「别注水」。
      // 实证：集29 出片 13.7s/3 镜，镜 1-3 定 5s，帧差在镜尾衰减到 0.12（完全冻结），
      // 成片读作静态贴图。事件数口径与上方完全同源（At 拍点 + 起幅相位），不另立一套。
      // 级别=warning：改法是创作决策（拆镜 or 给镜尾补一个收束拍点），不代用户定；
      // 且本片根因在生成端（声明了拍点未被渲染），分镜侧只负责「别把空镜排长」。
      if (duration >= LONG_SHOT_BEAT_MIN_SEC && eventCount < LONG_SHOT_MIN_BEATS) {
        pushIssue(warnings, 'R4_ACTION_UNDERCAP',
          `本镜 ${duration}s 只有约 ${eventCount} 个动作变化点（≥${LONG_SHOT_BEAT_MIN_SEC}s 的镜要求 ≥${LONG_SHOT_MIN_BEATS} 个）——长镜无变化=节奏注水，成片里它会被动成一张静态图；请补一个收束拍点，或把本镜拆短。注意：平台会自动删除第二个及以后的主动作时间戳，新增 At 时间戳无效——补变化点请用「起幅/开场」相位措辞或收势措辞`, s)
      }

      // ── W2-R4c 声明的镜尾静止时长上限（2026-10-12，集29 成片复盘）────────────────
      // 「末 Ns …保持不动/停住」是**导演声明的**静止尾，按团队裁定不算生成缺陷（合成侧禁止
      // 修剪它，因为那也是承接锚的候选尾帧），因此只能在分镜侧从源头收紧。
      // 实证：集29 镜 1-3 声明「末 2s 被角停住，一二保持不动」→ 成片镜尾 1.5s 静音+冻结，
      // 观感=「视频播完了」而不是「故事讲完了」。
      // 判据（全部同时满足才报，宁可少提）：①尾部相位时长 > 上限；②尾部文本含强静止词；
      // ③尾部文本无运动/台词/运镜等反向证据；④未标注「设计静止」（与 R3 同口径豁免：
      //   整镜留白是合法创作，且出片侧靠它才知道不该补动作）。
      if (!/设计静止/.test(action)) {
        const tailM = action.match(PERF_TAIL_PHASE_RE)
        const tailSec = tailM ? Number(tailM[1]) : 0
        const tailText = tailM ? action.slice(action.search(PERF_TAIL_PHASE_RE)) : ''
        if (tailSec > DECLARED_STATIC_TAIL_MAX_SEC
          && PERF_TAIL_STILL_RE.test(tailText)
          && !PERF_TAIL_MOTION_RE.test(tailText)) {
          pushIssue(warnings, 'R3_STATIC_TAIL_LONG',
            `本镜声明了「末 ${tailSec}s 静止」而总长仅 ${duration}s：静止尾占 ${Math.round((tailSec / (duration || tailSec)) * 100)}%，超过上限 ${DECLARED_STATIC_TAIL_MAX_SEC}s——段落句号不需要这么长空转，请压缩时长或给镜尾补一个收束拍点`, s)
        }
      }

      // ── W2-R5 中英方位镜像：行进/朝向决定画面侧位 ─────────────
      // 实证（集7 场1：镜1-1/1-7/1-8/1-14 五镜返工）：中文「靠前/靠后」位次正确，
      // 英译字段却整对镜像（front→frame left / rear→frame right），而 finalFrame 是
      // 出片最高权威构图——照镜生成座位直接反转。铁律：主体面向 frame right 时行进
      // 前方=frame right，「靠前」角色必须落在行进前方一侧。只检经典整对镜像（位次
      // + 双侧锚点齐全才报），过肩/俯拍/失焦前景等异构构图凑不齐前置条件，不误报。
      if (chars.length >= 2) {
        // （2026-11-22 中英双轨退役：英文源只剩 final_frame 一列——末帧本就是纯英文的出片权威构图。）
        const enSrc = `${finalFrame}`
        const zhSrc = `${desc}；${wso}`
        // 「视线/目光/看向…前方」是视线方向不是身体位次，先剥再判（镜1-8 实证误报源）
        const zhClean = zhSrc.replace(/(?:视线|目光|看向|望向|盯着|眼|瞳孔)[^，。；;\n]{0,6}(?:前方|后方)/g, '')
        // 分句级位次解析：位次词必须与角色名同小句（按 ，。； 切分，防止跨句误取
        // 另一角色的「靠前」）；一名多句取值冲突视为位次不明，放弃判定。
        const zhPosOf = (c) => {
          const found = new Set()
          for (const seg of zhClean.split(/[，。；;\n]/)) {
            if (!seg.includes(c)) continue
            if (/靠前|走在最前|最前面|在前方/.test(seg)) found.add('front')
            if (/靠后|走在最后|最后面|在后方/.test(seg)) found.add('rear')
          }
          return found.size === 1 ? [...found][0] : ''
        }
        const front = chars.find((c) => zhPosOf(c) === 'front')
        const rear = chars.find((c) => zhPosOf(c) === 'rear')
        if (front && rear && front !== rear) {
          const dirRight = /面向右|朝右|向右前|右前方行进/.test(zhSrc)
          const dirLeft = /面向左|朝左|向左前|左前方行进/.test(zhSrc)
          let forward = dirRight !== dirLeft ? (dirRight ? 'right' : 'left') : ''
          if (!forward) {
            const fm = enSrc.match(/facing frame (left|right)/i)
            if (fm) forward = fm[1].toLowerCase()
          }
          if (forward) {
            const rearSide = forward === 'right' ? 'left' : 'right'
            const sideOf = (name) => {
              for (const a of [name, perfAliases.get(name)].filter(Boolean)) {
                let idx = enSrc.indexOf(a)
                while (idx >= 0) {
                  const m = enSrc.slice(idx, idx + 130).match(/\b(?:at|on|near|sits at|stands at)?\s*frame\s+(left|right)\b/i)
                  if (m) return m[1].toLowerCase()
                  idx = enSrc.indexOf(a, idx + a.length)
                }
              }
              return ''
            }
            const fSide = sideOf(front)
            const rSide = sideOf(rear)
            if (fSide && rSide && fSide === rearSide && rSide === forward) {
              // R 系启发式统一 warn 级（2026-11-02 整改）
              pushIssue(warnings, 'R5_POSITION_MIRROR',
                `中文位次「${front}靠前 / ${rear}靠后」但英文侧位整体镜像（${front} at frame ${fSide}、${rear} at frame ${rSide}，行进前方为 frame ${forward}）——finalFrame 是出片最高权威构图，照此生成座位必反转`, s)
            }
          }
        }
      }

      // ── W2-R6 恢复类动作 × 硬切漏标承接 ─────────────────────────
      // 实证（2026-10-10 集2 场1 镜1-7）：actionNote 首拍「身体回正/稳住重心」的语义前提
      // 是开场=上一镜收尾的受损态；transition_in 标「切」→ 出片不挂尾帧锚 → 模型自主
      // 构图无从得知受损态（成片为常态行走），恢复动作整段消失。历史根因：10-01 契约
      // transitionIn 语义空间无「承接」选项（仅切/匹配语义），存量分镜全默认硬切。
      // 只抓高置信恢复词（动作语义硬依赖受损参照系），突发词（猛地/突然）不构成切信号
      // （恢复动作本身可以爆发式执行），防误报优先。
      if (list.indexOf(s) > 0) {
        const transitionInRaw = perfField(s, 'transitionIn', 'transition_in')
        if (!transitionInRaw.trim() || isHardCutTransition(transitionInRaw)) {
          if (R6_RECOVERY_RE.test(action) || R6_RECOVERY_RE.test(desc)) {
            // R 系启发式统一 warn 级（2026-11-02 整改）
            pushIssue(warnings, 'R6_TRANSITION_CARRY_MISS',
              `本镜含恢复类动作（恢复/回正/重新站稳/收势归位），其语义前提是开场=上一镜收尾的受损态；transition_in 为「切」（或空）时出片不挂尾帧锚，模型自主构图无从得知受损态，恢复动作将无处表演——若开场确应承接上镜末态，请把 transition_in 改为「承接」`, s)
          }
        }
      }

      // R1 主体在场
      if (chars.length) {
        // 归一化后再测：分镜常见排版「@大白熊 右前爪」带 @ 前缀与空格，会让旧正则失配，
        // 于是「动作主体就在画面里」却被判成「插入镜却声明角色」（实测 1-3 误伤 大白熊）。
        // 判据只看「该角色是否在描述中被提到」，不枚举部位词——枚举会随剧种失效。
        const descFlat = String(desc || '').replace(/@/g, '').replace(/\s+/g, '')
        if (PERF_INSERT_RE.test(desc) && !chars.some((c) => descFlat.includes(c))) {
          // R 系启发式统一 warn 级（2026-11-02 整改）
          pushIssue(warnings, 'R1_INSERT_CHARACTER_DECLARED',
            `画面是插入镜（${desc.slice(0, 24)}…）却声明角色 [${chars.join('、')}]——声明角色≠画面主体，Ref2VA 会按主体角色绑定参考图`, s)
        }
        for (const c of chars) {
          // 画外豁免（2026-10-28 ep41 #2-7）：wsOut 明确登记「画外/未入画」的角色本就没有
          // 画面位置锚点（如仅手入画、仅屏幕自拍中可见），与 R3 画面外豁免同口径。
          const cEntry = String(wso || '').split(/(?=@)/).find((e) => e.startsWith(`@${c}：`) || e.startsWith(`@${c}:`))
          if (cEntry && /画外|未入画|画面外/.test(cEntry)) continue
          const placed = [finalFrame, wso].some((txt) => {
            if (!txt || !txt.includes(c)) return false
            const idx = txt.indexOf(c)
            const window = txt.slice(Math.max(0, idx - 40), idx + c.length + 80)
            // 「位于右侧/在左侧」是最常见的末态位置写法，旧判据只认「画面左/画面右」全词，
            // 实测 1-4 两角色都写了「@布布位于右侧/@一二位于左侧」仍被判未放置（2026-11-23）。
            return PERF_POSITION_RE.test(window) || /面向|背对|姿态|坐|站|立姿|站姿|蹲|跪|卧|躺|贴伏|蜷缩|倾斜|趴|驮|位于[^，。；]{0,6}[左右中]|在[^，。；]{0,6}[左右中]/.test(window)
          })
          if (!placed) {
            // R 系启发式统一 warn 级（2026-11-02 整改）；位置锚点缺失另由 repairContractFields 确定性补齐
            pushIssue(warnings, 'R1_CHARACTER_NOT_PLACED',
              `声明角色「${c}」在 finalFrame/worldStateOut 中未获得画面位置锚点——报了名字但画面没安排位置`, s)
          }
        }
        // ── R7 末态在场覆盖（上游守门，2026-10-11 治本）──────────────────
        // 承接镜的 world_state_in 是从本镜 world_state_out 派生的纯字符串抄写：
        // 本镜末态漏掉谁，谁就从这条承接链上永久消失（既不给它绑参考图，
        // 也不声明它在场）。这里做确定性覆盖检查——「声明了却没在末态登记」
        // 一律告警，交给人工判定是"确实离场"还是"漏写"。
        // 只在「下一镜是承接镜」时才告警：末态只写视觉主体本身是合理的
        //（如 1-3 末态「雾吞没一切」本就无角色入画），真正致命的是下一镜要靠它派生开场。
        if (chars.length) {
          const nextShot = list[list.indexOf(s) + 1]
          const nextCarries = !!nextShot && isContinuityTransition(nextShot.transition_in ?? nextShot.transitionIn)
          if (nextCarries) {
            const tailText = `${String(finalFrame || '')}；${String(wso || '')}`
            const tailFlat = tailText.replace(/@/g, '').replace(/\s+/g, '')
            const uncovered = chars.filter((c) => !tailFlat.includes(c))
            if (uncovered.length) {
              pushIssue(warnings, 'R7_WSO_COVERAGE',
                `本镜声明角色 [${uncovered.join('、')}] 在 finalFrame/worldStateOut 中均未登记，而下一镜按「承接」派生开场——`
                + `若他们仍在场（被景别裁出画面外、骑在/依附于其它角色身上、被前景遮挡），`
                + `末态须写明「画面外·依附于 X」或「前景遮挡·未入画」，否则后续镜会让他们凭空消失`, s)
            }
          }
        }
        if (['正面', '侧45度'].includes(cameraAngle) && chars.length >= 2) {
          const allBack = chars.every((c) => {
            const idx = finalFrame.indexOf(c)
            if (idx < 0) return false
            return /facing forward|back to (?:the )?camera|back turned|背对/.test(finalFrame.slice(idx, idx + 120))
          })
          if (allBack) {
            pushIssue(warnings, 'R1X_ANGLE_SUBJECT_MISMATCH',
              `声明机位 ${cameraAngle}（应可见面部）但 finalFrame 中全部声明角色背对镜头——机位声明与画面描述矛盾`, s)
          }
        }
        // W2 对称检查：声明侧/背机位，finalFrame 却全部主体正对镜头（反向矛盾，同一代码）
        if (['侧面', '正侧', '背面', '过肩'].includes(cameraAngle) && chars.length && finalFrame) {
          const allFront = chars.every((c) => {
            const idx = finalFrame.indexOf(c)
            if (idx < 0) return false
            return /面向镜头|正对镜头|正面朝向镜头|face the camera|facing the camera|facing the viewer|front-facing/.test(finalFrame.slice(idx, idx + 120))
          })
          if (allFront) {
            pushIssue(warnings, 'R1X_ANGLE_SUBJECT_MISMATCH',
              `声明机位 ${cameraAngle} 但 finalFrame 中全部声明角色正对镜头——机位声明与画面描述矛盾（若为模型不遵机位而非描述错误，需用分镜图锚构图）`, s)
          }
        }
      }

      // ── R1X 视点型机位必须有事主（2026-10-12 补口）─────────────────
      // 依据 storyboardRules「每镜回答观众从谁的视点看」：过肩/主观都是有主的机位。
      // 空镜（characters 为空）声明 过肩/主观 = 机位无主体可依附，属事实性矛盾。
      // 实证：第 3 集 1-3（shots#1343）空镜碎石坠落却写 camera_angle=过肩，出片时被
      // h3PromptTranslator 直译成 "over-the-shoulder framing behind the subject"，
      // 而画面里根本没有 subject。下方既有 R1X 角度矛盾检查带 chars.length 前置，
      // 空镜恰好被跳过——本条补上这个盲区。
      // 级别=warning：改法需要创作决策（换哪个客观机位，或把角色写回画面），不代用户定。
      if (!chars.length && ['过肩', '主观'].includes(cameraAngle)) {
        pushIssue(warnings, 'POV_ANGLE_WITHOUT_SUBJECT',
          `空镜声明机位 ${cameraAngle}，但 ${cameraAngle} 是视点型机位（过肩/主观都必须有在场角色作机位依附）——空镜请改客观机位（侧45度/俯拍等），或把角色写回画面`, s)
      }

      // ── 因果链完整性：空镜不得承接上一镜动作的直接后果（2026-10-12 补口）────
      // 实证：第 3 集 1-3（shots#1343）把剧本里连续的第四拍「碎石与雪块顺着崖壁滚落」
      // 做成了 characters=[] 空镜 → 主角在因果中段消失（"踩塌雪面 → 只剩石头在掉 → 熊又出现"）。
      // 判据（机械可判的那部分）：空镜 + **actionNote 的动作主体**是「角色动作产物/碎屑类」。
      //   ⚠ 只匹配 actionNote，不匹配 description：description 是视觉散文，常把材料当**颜色/质地
      //   参照**说（实证 ep8 的 3-2/#1363 写"与画面前景冷灰碎石形成色温对比"，主体其实是森林与
      //   断桥，属合法环境空镜）——匹配 description 会把它误判。actionNote 才是"谁在做什么"。
      // ⚠ 代理判据，仅在 ep8 的 4 个空镜上验证过：1-3/2-5 命中，合法空镜 1-10/3-2 不命中；
      //   1-3 与 1-10 结构完全同构（空镜/标画面外/硬切/无承接声明），纯结构判据区分不开
      //   ——语义落差由规则侧 causalChainRule 兜。词表见 config.storyboard.causalDebris*。
      // 级别=warning：空镜本身是作者的显式声明（见 videoSemantics.offscreenDeclaredSubjects
      //   注释），本条不否定空镜，只提示"疑似把后果拍做成了空镜"。
      const debrisWords = [
        ...(config.storyboard?.causalDebrisZh || []),
        ...(config.storyboard?.causalDebrisEn || []),
      ]
      if (!chars.length && debrisWords.length) {
        const debrisHit = debrisWords.find((w) => {
          try { return new RegExp(w, 'i').test(action) } catch { return false }
        })
        if (debrisHit) {
          pushIssue(warnings, 'CAUSAL_BEAT_AS_EMPTY_SHOT',
            `空镜的 actionNote 动作主体是「${debrisHit}」——这类物体多由角色动作产生（踩塌/撞落/扬起）。若本镜是上一镜动作的直接后果，动作主体必须在场（至少局部入画：踩空的前爪/前倾的身躯），否则因果链在此断开；若确为独立的环境揭示，可忽略本条。`, s)
        }
      }

      // ── R8 资产↔画面双向绑定 ────────────────────────────────────
      // 对所有镜生效：空镜的画面文本同样可能凭空挂出未建资产的元素。
      validateAssetFrameBinding(s, errors, warnings, context)

      // R3 表演下限（设计静止豁免：actionNote 显式标注「设计静止」= 导演意图的留白/凝固，
      // 降级为 warning 交人工确认，不再按废镜处理——用户合法的留白创作不被误杀）
      if (chars.length) {
        const designedStill = /设计静止/.test(action)
        // 时间计划模式禁止正文另写秒数；不能再把没有旧式时间戳等同于没有表演。
        // 只消费已经通过同源内容绑定、语速及事件依赖校验的窗口；pause 不能代替表演。
        const timing = shotTimingEvaluation(s)
        const hasStructuredPerformance = timing && !timing.errors.length && timing.windows.some((event) =>
          ['action', 'dialogue', 'hold'].includes(event.kind) && event.end > event.start)
        const hasBeat = PERF_BEAT_RE.test(action) || hasStructuredPerformance
        if (PERF_STATIC_RE.test(action) && !hasBeat) {
          const bucket = designedStill ? warnings : errors
          pushIssue(bucket, 'R3_ZERO_PERFORMANCE',
            designedStill
              ? `含角色镜 actionNote 全程静止（已标注「设计静止」）：请人工确认留白意图`
              : `含角色镜 actionNote 无任何拍点且全程静止指令（${action.slice(0, 40)}…），${duration}s 零表演；确属设计静止请在 actionNote 标注「设计静止」及理由`, s)
        }
        if (PERF_A_TIER.includes(shotType)) {
          // 画面外豁免（2026-10-28）：ws 以「：画面外 / ·画面外 / 位于画面外 / 已出画」注销的角色
          // 不在画面里，没有义务给动作指令——与 FINAL_FRAME_STATE_MISMATCH 的
          // filterOffscreenStateEntries 同口径。「朝画面外走」是运动方向不是离画状态，不匹配。
          const offscreenChars = new Set()
          for (const entry of `${perfField(s, 'worldStateIn', 'world_state_in')}\n${wso}`.split(/(?=@)/)) {
            // 词表 2026-11-18 对齐 videoSemantics.OFFSCREEN_STATE_MARKERS_CN（补 不在画面/不在镜头/
            // 离场/退出画面 四个权威词）：本判定是豁免方向（superset 安全），历史写法保留。
            if (!/[：:·]\s*画面?外|位于画面?外|未入画|已出画|已离画|不在画面|不在镜头|离场|退出画面/.test(entry)) continue
            const m = entry.match(/^@([^：:，,；;。]+)/)
            if (m) offscreenChars.add(m[1].trim())
          }
          // 群指降级：actionNote 用「两人/他们」或「与X同时/一起」群体指令时逐名命中不成立，
          // 但群指是否真覆盖该角色需人工确认——降 warning 而非误报 error（同设计静止先例）。
          const groupAction = /(两人|俩人|二人|两兽|他们|她们|它们|全员)|与[^，。；\n]{1,12}(?:同时|一起|一同)/.test(action)
          for (const c of chars) {
            if (offscreenChars.has(c)) continue
            if (!perfNameHit(action, c)) {
              if (groupAction) {
                pushIssue(warnings, 'R3_CHARACTER_ACTION_GROUPED',
                  `声明角色「${c}」未被 actionNote 逐名点名，镜内存在群体动作指令（两人/与X同时等）——请确认群指确实覆盖该角色，否则姿态冻结`, s)
              } else {
                // R 系启发式统一 warn 级（2026-11-02 整改）：A 档群像镜动作缺失，导演可裁量
                pushIssue(warnings, 'R3_CHARACTER_ACTION_MISSING',
                  `A档群像镜中声明角色「${c}」在 actionNote 中没有任何动作指令，将姿态冻结`, s)
              }
            } else {
              const seg = action.split(/[；;。]/).filter((g) => perfNameHit(g, c))
              if (seg.length && seg.every((g) => PERF_STATIC_RE.test(g))) {
                pushIssue(warnings, 'R3_CHARACTER_STATIC_ONLY',
                  `声明角色「${c}」的动作指令仅为静止保持（${seg.join(' / ').slice(0, 40)}）`, s)
              }
            }
          }
        }
      }
    }

    // R2 相邻镜机位多样性（同场内相邻 + 隔一镜签名全同 + 双冻结收尾）
    const freezeTail = (row) => PERF_STATIC_RE.test(perfField(row, 'actionNote', 'action_note').slice(-32))
    // 对话正反打豁免：相邻两镜角色集相同（≥2 人）且台词不同——正反打本就要求
    // 同景别同机位交替，属合法对切语法，不按机位重复报（R2 已整体降为 warn 级）。
    // 台词一字不差的仍报（那是复制粘贴错误，不是正反打）。
    // 连排上限（2026-11-04）：豁免只覆盖「一对」交换（连排第 2 镜）——一对正反打是
    // 两次切镜；连排 ≥3 镜同一签名已不是一次对切，属机位连排单调，不再豁免
    // （ep47 实证漏网：六镜全同签名，每对相邻镜都被逐对豁免，叠加成整场放行）。
    const isDialoguePingPong = (a, b) => {
      const ca = perfNames(a)
      const cb = perfNames(b)
      if (ca.length !== cb.length || ca.length < 2) return false
      const setB = new Set(cb)
      if (!ca.every((c) => setB.has(c))) return false
      const da = dialogueTextOf(a, 'dialogue')
      const db = dialogueTextOf(b, 'dialogue')
      if (!da && !db) return false
      if (da && db && da === db) return false
      return true
    }
    let sigRun = 1
    for (let i = 1; i < list.length; i += 1) {
      const prev = list[i - 1]
      const cur = list[i]
      const sameSig = perfField(prev, 'shotType', 'shot_type') === shotTypeOf(cur) && perfField(prev, 'cameraAngle', 'camera_angle') === cameraAngleOf(cur)
      sigRun = sameSig ? sigRun + 1 : 1
      if (sameSig && !(sigRun <= 2 && isDialoguePingPong(prev, cur))) {
        // R 系启发式统一 warn 级（2026-11-02 整改）：机位重复属导演裁量（正反打/刻意对切）；
        // 正反打豁免只覆盖连排第 2 镜（一对交换），第 3 镜起不再豁免（见上方注释）。
        pushIssue(warnings, 'R2_ADJACENT_CAMERA_REPEAT',
          `与上一镜 ${prev.shotNumber} 的 景别+机位 组合重复（${cameraAngleOf(cur)}+${shotTypeOf(cur)}）${sigRun >= 3 ? `，已连排 ${sigRun} 镜同签名——对话正反打只豁免一对，第 3 镜起须换机位或换景别` : '——同场相邻镜必须换机位或换景别'}`, cur)
      }
      // 冻结双收尾只在**同段相邻**才有意义（同一次生成里的剪辑节奏）：跨段相邻镜是两次
      // 独立生成；段末是否定格由 actionNote 显式设计决定，跨段相邻不因本判据强行豁免。
      const sameSegment = String(valueOf(prev, 'segmentId', 'segment_id') ?? '') === String(valueOf(cur, 'segmentId', 'segment_id') ?? '')
      if (sameSegment && freezeTail(prev) && freezeTail(cur)) {
        pushIssue(warnings, 'R2X_ADJACENT_FREEZE_END',
          `与上一镜 ${prev.shotNumber} 双双冻结收尾——剪辑点两帧皆静止，节奏断裂；静止收尾仅限场末/转场镜（段落句号）`, cur)
      }
    }
    for (let i = 2; i < list.length; i += 1) {
      const a = list[i - 2]
      const b = list[i]
      const sameSig = perfField(a, 'shotType', 'shot_type') === shotTypeOf(b)
        && perfField(a, 'cameraAngle', 'camera_angle') === cameraAngleOf(b)
        && perfField(a, 'cameraElevation', 'camera_elevation') === elevationOf(b)
      const shared = perfNames(a).filter((c) => perfNames(b).includes(c))
      if (sameSig && shared.length >= 2) {
        pushIssue(warnings, 'R2X_NEAR_DUPLICATE_COMPOSITION',
          `与 ${a.shotNumber} 相隔一镜但机位签名全同且共享主体 [${shared.join('、')}]，剪接观感=同镜重放`, b)
      }
    }

    // ── R11 切镜密度（2026-10-12，集29 成片实测：13.7s/3 镜 → 71% 时长帧差 <1.0）──
    // R 系启发式（可能是导演意图）→ warning 且不上 C 端红条，只进 contract_issues_json。
    // 口径：任意连续 cutDensityMinShots 镜的合计时长 > cutDensityWindowSec 即「慢段」，
    // 合并为极大连续段一段一报；整场镜数不足下限且总时长超窗也报（2 镜 12s 这类）。
    // 豁免（整组全豁免才跳过）：「设计静止」镜、场首定场空镜（无角色）——与 R4c/R3 同口径。
    const densityWin = Number(config.storyboard?.cutDensityWindowSec) || 10
    const densityMin = Number(config.storyboard?.cutDensityMinShots) || 3
    if (densityWin > 0 && densityMin >= 2 && list.length >= 2) {
      const durOf = (row) => Number(perfField(row, 'duration')) || 0
      const spanOf = (from, to) => list.slice(from, to).reduce((n, x) => n + durOf(x), 0)
      const isExempt = (row, idx) => {
        if (/设计静止/.test(perfField(row, 'actionNote', 'action_note'))) return true
        return idx === 0 && perfNames(row).length === 0
      }
      const allExempt = (from, to) => list.slice(from, to).every((x, k) => isExempt(x, from + k))
      if (list.length < densityMin && spanOf(0, list.length) > densityWin && !allExempt(0, list.length)) {
        pushIssue(warnings, 'R11_CUT_DENSITY_LOW',
          `本场 ${spanOf(0, list.length)}s 共 ${list.length} 镜（${densityWin}s 内应 ≥${densityMin} 镜）——切镜过疏，成片易读作长镜头拖沓；建议拆镜或给长镜补切点`, list[0])
      }
      let i = 0
      while (i + densityMin <= list.length) {
        if (spanOf(i, i + densityMin) > densityWin && !allExempt(i, i + densityMin)) {
          let end = i + densityMin
          while (end < list.length && spanOf(end - densityMin + 1, end + 1) > densityWin && !isExempt(list[end], end)) end++
          pushIssue(warnings, 'R11_CUT_DENSITY_LOW',
            `镜 ${list[i].shotNumber}–${list[end - 1].shotNumber} 共 ${spanOf(i, end)}s 只切 ${end - i} 镜（${densityWin}s 内应 ≥${densityMin} 镜）——切镜过疏，成片易读作长镜头拖沓；建议拆镜或给长镜补切点`, list[i])
          i = end
        } else i++
      }
    }

    // ── 段级校验（2026-10-17 对齐 Skill：P3 段级站位等结构判据）──────────────────────
    // 段边界两路来源：①扫描/存量路径——镜行带 segment_id（DB segments 表，站位文本由
    //   context.segmentBlocking 传入）；②生成期路径——scene.segments[].shots 结构自带
    //   blockingPlan。两路都没有（旧契约每镜一段的拍平数据）则跳过，避免把"段末=镜末"
    //   退化成逐镜定格要求造成误报。
    // 单镜验收（context.singleShot）：段级判据同样需要段上下文（blocking_plan、段内多镜时轴），
    // 单镜对象没有这些——不是"该镜有问题"，而是"这把尺子量不了单镜"。
    // 置空段分组 = 段级/跨段判据整体不跑，镜级判据（下方逐镜循环）照常。
    // 质量兜底：局部修复合回后 repairOnContract 会再跑**整场**全量校验，段级问题不会漏网。
    const segGroups = context?.singleShot ? [] : buildSegmentGroups(scene, list, context)
    allSegGroups.push(...segGroups)
    for (const g of segGroups) {
      const lastShot = g.shots[g.shots.length - 1]
      // 不能全段都标辅助镜——那等于用角色标记把主镜纪律整体绕开。
      // 旧数据 shot_role 为空按主镜处理，不会误报；只有显式全标「辅助镜」才拦。
      if (!g.shots.some((sh) => isMainAnchorShot(sh))) {
        pushIssue(errors, 'ANCHOR_MAIN_SHOT_MISSING',
          '本段全部镜头都标为「辅助镜」，没有任何主镜承担情绪峰值——每个段至少要有 1 个主镜（主镜承担本段叙事峰值与机位选型）；请把本段最重要的情绪镜改为「主镜」', lastShot)
      }
      // P3 段级站位：多角色同框段必须声明谁左谁右/轴线，否则段内机位可无声翻转（ep32 镜1-1→1-3 实证）。
      const segChars = new Set()
      for (const sh of g.shots) for (const n of perfNames(sh)) segChars.add(n)
      // 级别=error（2026-10-20 升）：段级导演稿是调度层四门禁的**载体**——没稿，
      // BLOCKING_FRAME_SIDE / BEAT_NO_REACTION / POWER_NO_END / PROP_NO_LANDING 四条
      // 全部无从判起（实测：老 3 集 101 段无稿，四条门禁全部 0 命中不是因为写得好）。
      // 升 error 后进 repairOnContract 错误清单 → 带清单重跑强制补写。
      // 代价：生成多一轮重跑（约 1-2 分钟/场），已评估，可接受。
      if (segChars.size >= 2 && !String(g.blockingPlan || '').trim()) {
        pushIssue(errors, 'SEGMENT_BLOCKING_MISSING',
          `本段 ${segChars.size} 个角色出场（${[...segChars].join('、')}）但无段级导演稿（blocking_plan）——段内各镜方位无锚，左右关系可无声翻转；请按六段式补写：①【场景坐标系】北/南/东/西=什么 + 固定物；②【人物初始位】用**绝对方位或依托物**（床西侧/靠窗一侧）+ 朝向{绝对方位·面朝谁} + 姿态——**禁用「画面左/右」**；③【权力几何】场初{…} → 场末{…}；④【节拍闭环】逐拍 ①起势 ②路径 ③接触/阻挡 ④落点 **⑤接收者反应**；⑤【道具账】@道具：持有者/手位/状态/**落点**；⑥【镜头策略】模式 + 决策证据`, lastShot)
      }

      // ── G11 站位声明缺背景锚点（Skill 机检 C17c；2026-10-17）────────────
      // 站位连续性的命脉是「人物相对背景不动」，不是画面坐标——每个 @人 的描述窗
      //（从该 @ 到下一个 @ 或段尾）须含背景锚点词（身后/背后/侧后/后方/背靠…）。
      // 与场景级空间分析（sceneAnchors）不重叠：那条管场景要素，本条管段级站位声明文本。
      // 无站位声明的段由上方 SEGMENT_BLOCKING_MISSING 负责，本条不重复报。
      const planText = String(g.blockingPlan || '').trim()

      // ── 调度层门禁（blocking-rules §7.2；2026-10-20 接线）────────────────────
      // Skill 明文四条此前零机检——提示词说了、模型漏写没人管。规范定级：门禁①② FAIL →
      // error（进 repairOnContract 错误清单，带清单重跑强制补写）；门禁③④ WARN（导演
      // 可能有意为之，只提醒不阻断）。前提：本段有导演稿；无稿段由上方
      // SEGMENT_BLOCKING_MISSING 负责，不重复报（单一判据单码纪律）。
      if (planText) {
        // 门禁①：【人物初始位】禁用「画面左/右」代替绝对方位——画面方位随镜头翻转，
        // 真实方位不会；写了它，换机位后站位必镜像（规范原文 FAIL）。
        // 相同文本只报首个命中段（2026-10-31 集41 实证：同一段初始位文本被复制到
        // 多个段，报 4 处实为 2 份文本）；文本不同的段都是独立违规，照常各报。
        const initSec = planSectionOf(planText, '【人物初始位】')
        const frameSideHit = initSec ? [...new Set(initSec.match(/画面(?:中央)?偏?[左右]/g))] : []
        if (frameSideHit.length && !reportedFrameSideTexts.has(initSec.replace(/\s+/g, ''))) {
          reportedFrameSideTexts.add(initSec.replace(/\s+/g, ''))
          pushIssue(errors, 'BLOCKING_FRAME_SIDE',
            `【人物初始位】用了「${frameSideHit.join('、')}」——画面方位随镜头翻转，真实方位不会，换机位后站位必镜像；改用绝对方位（北/南/东/西或依托物：床东侧/靠窗一侧）+ 朝向{绝对方位·面朝谁}`, lastShot)
        }
        // 门禁②：存在动作节拍但⑤接收者反应缺失——写成两个并列画面即反应链断裂，
        // 必须形成「因为 X 所以 Y」；无反应即该拍表演未完成（规范原文 FAIL）。
        const beatSec = planSectionOf(planText, '【节拍闭环】')
        if (beatSec) {
          for (const bm of beatSec.matchAll(/拍(\d+)[：:]([\s\S]*?)(?=拍\d+[：:]|$)/g)) {
            const body = bm[2] || ''
            if (/[①②③④]/.test(body) && !/⑤|接收者反应/.test(body)) {
              pushIssue(errors, 'BLOCKING_BEAT_NO_REACTION',
                `【节拍闭环】拍${bm[1]} 有动作节拍但缺⑤接收者反应——写成两个并列画面即反应链断裂；补「⑤接收者反应：因为对方做了 X，所以他 Y」（"没反应/蜷得更紧"本身就是戏，但要写出因果）`, lastShot)
            }
          }
        }
        // 门禁③：【权力几何】缺场末态且未声明「过场/不变」——场末必须≠场初（规范原文 WARN）。
        const powerSec = planSectionOf(planText, '【权力几何】')
        if (powerSec && !/场末|过场|不变/.test(powerSec)) {
          pushIssue(warnings, 'BLOCKING_POWER_NO_END',
            '【权力几何】只写了场初态、缺场末态且未声明「过场/不变」——权力关系没有落点，段末站位与姿态无依据；补「场末{谁高谁低/什么变了}」或显式写「过场，权力不变」', lastShot)
        }
        // 门禁④：关键道具离手无落点——道具去向不明，下一镜只能瞎猜它在哪（规范原文 WARN）。
        const propSec = planSectionOf(planText, '【道具账】')
        if (propSec) {
          for (const pl of propSec.split('\n')) {
            if (!/@/.test(pl)) continue
            if (/离手|递出|放下|抛出|交接|脱手|转手|给出|递给/.test(pl) && !/落点/.test(pl)) {
              pushIssue(warnings, 'BLOCKING_PROP_NO_LANDING',
                `【道具账】「${pl.slice(0, 40).trim()}」声明了离手/转手但没有落点——道具去向不明，下镜只能瞎猜；补「落点{离手后去哪}」（如：落点{滑到桌沿停住}）`, lastShot)
            }
          }
        }
        // 朝向一致性（2026-10-26）：段级绝对方位与镜级「面朝/背对镜头」是两套合法写法，
        // 但必须描述同一物理朝向。只按段级自己声明的机位方向换算；未声明/侧对/面朝某人跳过。
        for (const conflict of findBlockingWsiFacingConflicts({ blockingPlan: planText, shots: g.shots })) {
          pushIssue(warnings, 'BLOCKING_WSI_FACING_CONFLICT', blockingWsiFacingConflictMessage(conflict), conflict.shot || lastShot)
        }
        // 机位锚缺失可见性（2026-11-01，seg337 实证）：上面两条换算判据（段级↔镜级朝向、
        // 画内台词说话人背对）都依赖【场景坐标系】声明机位方向；生成契约要求必须写
        // （skillContract 方位基条目），但模型漏写时两条判据静默零命中——缺锚本身必须
        // 可见，否则朝向矛盾无人发现。
        // 门槛放宽（2026-11-10，ep48 seg478/479 实证）：旧版只在「朝向{绝对方位}」括号
        // 格式命中时报；模型把朝向写成裸文本「朝向西侧」就零命中、缺锚彻底静默，画面方位
        // 脑补成整段镜像也无人发现。站位轨用了绝对方位（中央偏西/床东侧）同样需要机位锚
        // 做画面换算——一并纳入触发条件。
        const initSecForAnchor = planSectionOf(planText, '【人物初始位】') || ''
        const facingBraceHits = initSecForAnchor.matchAll(/朝向\s*[{(【]([^})】]+)[})】]/g)
        const hasAbsFacing = [...facingBraceHits].some((m) => scanAbsDirections(m[1] || '').length)
        const hasAbsPosition = scanAbsDirections(initSecForAnchor).some((d) => !d.facing && d.dir.length === 1)
        if ((hasAbsFacing || hasAbsPosition) && !cameraDirectionOf(planText)) {
          pushIssue(warnings, 'BLOCKING_CAMERA_ANCHOR_MISSING',
            '【场景坐标系】没有声明机位方向——段级朝向{绝对方位}无法换算成「面向/背对机位」，朝向一致性机检与画内台词说话人可读性机检本段整体静默跳过（实测后果：说话人面朝机位反侧也无人报警，成片说话人只剩后脑勺）；镜级「画面左/右」也无换算基准，只能脑补（实测 ep48 段1 整段站位镜像）。请在方位基里补机位声明，如「南=来路，也是本段机位所在」', lastShot)
        }
        // 说话人背对机位（绝对方位轨，2026-11-01 seg337 实证补口）：镜头相对措辞
        //（背对镜头/朝画面深处）由镜级 DIALOGUE_FACE_UNREADABLE 负责；调度纪律偏好的
        // 绝对方位写法（进镜态「面朝北」）只有按坐标系机位换算才可判。本判据要求上方
        // 机位锚存在——缺锚时 speakerShots 传入也换算不出，由 BLOCKING_CAMERA_ANCHOR_MISSING
        // 提示补锚，本判据静默（不猜机位）。
        const speakerShots = g.shots.map((sh) => {
          const isOverShoulder = String(valueOf(sh, 'cameraAngle', 'camera_angle') || '').trim() === '过肩'
          const speakers = isOverShoulder ? [] : [...new Set(
            parseDialogue(valueOf(sh, 'dialogue'))
              .filter((line) => !line?.offscreen && !line?.voiceover)
              .map((line) => String(valueOf(line, 'character', 'speaker', 'name') || '').trim())
              .filter(Boolean),
          )]
          return { shot: sh, wsi: perfField(sh, 'worldStateIn', 'world_state_in'), speakers }
        })
        for (const conflict of findBlockingSpeakerBackConflicts({ blockingPlan: planText, shots: speakerShots })) {
          pushIssue(warnings, 'DIALOGUE_FACE_UNREADABLE', blockingSpeakerBackConflictMessage(conflict), conflict.shot || lastShot)
        }
      }

      // ── 段内画面侧位翻转（180° 轴线 · Skill §八 衔接约束；2026-10-19）─────────
      // 病根实证 seg-170：段级 blockingPlan 写「@布布 床头东侧 / keeps the east side
      // throughout」，镜 1-1 worldStateOut 写「画面中央偏左」、镜 1-2 写「画面右」——
      // 同一角色在相邻镜换边，成片里布布从窗侧跳到另一侧，整段空间关系镜像。
      // Skill：正反打严守 180° 轴线，机位始终在两人连线同一侧 ⇒ 同一角色的画面侧位在
      // 段内必须恒定。显式声明越轴（运动越轴/中性镜头过渡）的段放行。
      if (!/越轴|轴线翻转/.test(planText)) {
        const sideMaps = g.shots.map((sh) => {
          const blob = `${perfField(sh, 'worldStateOut', 'world_state_out')} ${perfField(sh, 'finalFrame', 'final_frame')}`
          const m = new Map()
          for (const raw of perfNames(sh)) {
            const n = String(raw).replace(/^@/, '').trim()
            if (!n) continue
            const side = frameSideOf(blob, n)
            if (side && side !== 'C') m.set(n, side)
          }
          return m
        })
        // 「布局没换」门禁（2026-11-18，审计 A2）：机位换侧（camera_angle 变化）后画面侧位
        // 重建是 frameGeographyRule 明文承认的三类合法情形之一（≥90° 机位切换），且 R2 本就
        // 主动要求相邻镜换机位——旧版无门禁会在合法换机位时必然误报 error，模型被迫往
        // 调度卡里写「越轴」撒谎过关。同族 blockingDirection.findBlockingAbsSideConflicts
        // 一直有「布局没换才报」门禁，此处补齐同款。俯仰/景别变化不翻转左右关系，不豁免。
        const camAngleOf = (sh) => String(textOf(sh, 'cameraAngle', 'camera_angle') || '').trim()
        for (let k = 1; k < sideMaps.length; k += 1) {
          if (camAngleOf(g.shots[k - 1]) && camAngleOf(g.shots[k]) && camAngleOf(g.shots[k - 1]) !== camAngleOf(g.shots[k])) continue
          const prevM = sideMaps[k - 1]
          const flipped = []
          for (const [n, side] of sideMaps[k]) {
            if (prevM.has(n) && prevM.get(n) !== side) flipped.push(`${n}（${prevM.get(n)}→${side}）`)
          }
          if (flipped.length) {
            pushIssue(errors, 'FRAME_SIDE_FLIP',
              `镜 ${g.shots[k - 1].shotNumber} → ${g.shots[k].shotNumber} 同一角色画面侧位翻转（机位未变）：${flipped.join('、')}——机位越过了 180° 轴线，成片里人物会换边/镜像；正反打必须让各角色留在同一画面侧，确需越轴请在 blockingPlan 里显式写「越轴」并给叙事理由（机位变化后的侧位重建合法，不在此列）`, g.shots[k])
          }
        }
      }

      // ── 段首镜画面侧镜像（2026-11-10 ep48 seg478/479 实证治本）─────────────────
      // 病根：调度卡方位基写了绝对方位（一二偏西/布布东）但没写机位锚，描述层五镜整齐
      // 写成镜像（一二画面右/布布画面左）。三道旧守卫全部放行——归一机制等「东=画面X」
      // 映射声明（生成侧从不写）而空转；跨段映射唯一性与 FRAME_SIDE_FLIP 查的都是
      // 「不一致」，错得全场一致反而全绿。此处用机位锚把【人物初始位】绝对方位机械换算
      // 成应然画面侧，与段首镜 t=0 态（worldStateIn/description，与初始位同义）比对。
      // 无机位锚时跳过（由上方 BLOCKING_CAMERA_ANCHOR_MISSING 负责可见性），不猜机位。
      if (planText && g.shots.length && cameraDirectionOf(planText)) {
        const mirrors = findFrameSideMirrors({ blockingPlan: planText, shot: g.shots[0] })
        if (mirrors.length) {
          const detail = mirrors.map((m) =>
            `@${m.name}（调度卡：${m.absDir} → 按机位锚应在${SIDE_LABEL[m.expected]}，首镜实写${SIDE_LABEL[m.got]}）`).join('、')
          pushIssue(errors, 'BLOCKING_FRAME_SIDE_MIRROR',
            `段首镜 t=0 画面侧与调度卡绝对方位镜像矛盾：${detail}——画面方位只能由方位基机位锚机械换算（机位换侧映射随之反转），禁止脑补；改首镜 worldStateIn/description 的画面侧（调度卡不动），否则成片站位整段镜像`, g.shots[0])
        }
      }

      if (planText && !BLOCKING_ANCHOR_EXEMPT_RE.test(planText)) {
        // 只核【人物初始位】里的主要人物（2026-10-28 收窄）：C17c 管人物站位连续性，
        // 道具@提及与节拍/道具账里的复述不要求背景锚点；同名多处提及只核一次。
        const initSecAnchor = planSectionOf(planText, '【人物初始位】')
        const nameHits = initSecAnchor ? [...initSecAnchor.matchAll(BLOCKING_NAME_RE)] : []
        const noAnchor = []
        const seenAnchorName = new Set()
        nameHits.forEach((m, idx) => {
          const n = m[1]
          if (seenAnchorName.has(n) || (segChars.size && !segChars.has(n))) return
          seenAnchorName.add(n)
          const end = idx + 1 < nameHits.length ? nameHits[idx + 1].index : initSecAnchor.length
          // 截到「轴线」标记为止：轴线描述（如"背靠背"）里的锚点词不能给末位人物白送锚点
          const windowText = initSecAnchor.slice(m.index, end).split('轴线')[0]
          if (!BLOCKING_ANCHOR_WORDS.some((w) => windowText.includes(w))) noAnchor.push(`@${n}`)
        })
        if (noAnchor.length) {
          pushIssue(warnings, 'SEGMENT_BLOCKING_NO_ANCHOR',
            `站位声明里 ${noAnchor.join('、')} 未绑定身后/侧后背景物——站位连续性靠「人物相对背景不动」：每名主要人物须绑一个身后最可辨识的背景物（墙/门/窗/床/家具），跨段不得变位/消失/增生`, lastShot)
        }
      }

      // ── G10 长对白段关系镜缺失（Skill 机检 C17b；2026-10-17）─────────────
      // 站位 ≥2 人 + 含台词镜 ≥6 + 全段既无过肩反打也无同框关系镜 → 两人各自念稿。
      // 关系镜 = 过肩（机位字段或文本含「过肩」）或 单镜同框 ≥2 站位人（满足其一即过）。
      // 豁免：电话/远程一族（对镜独白/一方离场两类 Skill 也不机检，同口径）。
      const planPeople = [...planText.matchAll(BLOCKING_NAME_RE)].map((m) => m[1])
      if (planPeople.length >= 2) {
        // 台词镜计数与 R12 同口径（parseDialogue 解析后计句），防止 dialogue='[]' 被误判为有台词
        const dlgShots = g.shots.filter((sh) => { try { return parseDialogue(valueOf(sh, 'dialogue')).length > 0 } catch { return false } })
        if (dlgShots.length >= RELATION_SHOT_MIN_DIALOGUE) {
          const blob = `${planText} ${g.shots.map((sh) => `${perfField(sh, 'description')} ${perfField(sh, 'actionNote', 'action_note')} ${dialogueTextOf(sh, 'dialogue')}`).join(' ')}`
          if (!PHONE_REMOTE_RE.test(blob)) {
            const hasOTS = g.shots.some((sh) => perfField(sh, 'cameraAngle', 'camera_angle') === '过肩'
              || `${perfField(sh, 'description')} ${perfField(sh, 'actionNote', 'action_note')}`.includes('过肩'))
            const twoShot = g.shots.some((sh) => {
              // perfNames 返回带 @ 前缀（平台 characters 列惯例），站位声明解析出的是裸名——归一再比
              const ns = perfNames(sh).map((n) => n.replace(/^@/, ''))
              return planPeople.filter((p) => ns.includes(p)).length >= 2
            })
            if (!hasOTS && !twoShot) {
              pushIssue(warnings, 'SEGMENT_RELATION_SHOT_MISSING',
                `长对白段缺关系镜（含台词镜 ${dlgShots.length} 个 / 摆位 ${planPeople.length} 人）：全段既无过肩反打、也无同框关系镜——全程单人正拍轮切，观众读不出「在对谁说话」；段内至少安排 1 个过肩双人反打或 1 镜两人同框（满足其一即可，分镜规则·2.3 第 4 条）`, lastShot)
            }
          }
        }
      }

      // ── C18a 段首镜人物锚（Skill 机检；2026-10-18）────────────────────
      // 段首镜没有站位人名、characters 为空、文本无 @ 锚、也未声明空镜 →
      // 渲染出"忘了放人"的空场景。声明空镜（空镜/纯环境/无人物）是合法写法，放行。
      const firstShot = g.shots[0]
      const firstText = `${perfField(firstShot, 'description')} ${perfField(firstShot, 'actionNote', 'action_note')}`
      if (!perfNames(firstShot).length && !/@[^\s@]/.test(firstText) && !EMPTY_SHOT_DECLARE_RE.test(firstText)) {
        const planNamed = planPeople.some((p) => perfNameHit(firstText, p))
        if (!planNamed) {
          pushIssue(warnings, 'SEGMENT_OPEN_NO_SUBJECT',
            `段首镜 ${firstShot.shotNumber} 无任何人物锚（characters 空、文本无 @人名/站位人名）且未声明空镜——跨段是新一次生成，首镜没有主体会渲染出"忘了放人"的空场景；写明谁入画，或显式声明空镜`, firstShot)
        }
      }
    }
    // ── C17d/C17e 跨段比对（Skill 机检；2026-10-18）────────────────────────
    // 同场相邻段比对（跨场有场景切换天然交代，不在此查）。
    // C17d 站位漂移：同名人物相邻两段站位声明里位置/背景锚点变了，且后段没写位移
    //   ——法则 20·③「相邻段没写移动的人位置不得改变」。只报"两段都写明且不同"
    //   （前段有、后段缺是信息不足，不算漂移）。
    // C17e 人数变化未交代：后段出现本场此前各段都没出现过的新具名人物，且该段
    //   全文无入画/声先入/空镜转场任一过渡词。口径说明：Skill 原版只比紧邻前段，
    //   此处收紧为「本场累计合集」（法则 20·②b 的语义是"新面孔首现要交代"，
    //   老角色隔段回归不算新面孔）—— WARN 参考级，时间跳场景人工复核。
    // 段级「绝对方位 ↔ 画面方位」绑定缓存：同一段最多被相邻两段各消费一次，
    // 缓存一次避免重复扫描全部镜行文本（判据本体在 ai/blockingDirection.js —— 零依赖叶子，
    // 与单测共用同一份口径，口径不许各写一份）。
    const blockingBindings = new Map()
    const bindingsOf = (g) => {
      if (!blockingBindings.has(g)) {
        const shotTexts = []
        for (const sh of g.shots) {
          for (const t of [
            perfField(sh, 'description'),
            perfField(sh, 'actionNote', 'action_note'),
            perfField(sh, 'worldStateIn', 'world_state_in'),
            perfField(sh, 'worldStateOut', 'world_state_out'),
          ]) if (t) shotTexts.push(t)
        }
        blockingBindings.set(g, collectSegmentBindings({ blockingPlan: g.blockingPlan, shotTexts }))
      }
      return blockingBindings.get(g)
    }
    // 段内位移过的角色（2026-12-09 ep51 实测）：某镜 actionNote 里以该角色为主语的句子写了位移
    // （如「@小狗…绕到一二的背后」）。角色在后段换了一侧是剧情位移的结果，不是坐标映射被改。
    const movedPersonsOf = (g) => {
      const moved = new Set()
      for (const sh of g.shots) {
        const note = String(perfField(sh, 'actionNote', 'action_note') || '')
        if (!BLOCKING_MOVE_RE.test(note)) continue
        for (const sentence of note.split(/[；。]/)) {
          if (!BLOCKING_MOVE_RE.test(sentence)) continue
          const person = perfNames(sh).find((n) => sentence.trimStart().startsWith(`@${n.replace(/^@/, '')}`))
          if (person) moved.add(person.replace(/^@/, ''))
        }
      }
      return moved
    }
    for (let gi = 1; gi < segGroups.length; gi++) {
      const prev = segGroups[gi - 1]
      const cur = segGroups[gi]
      // ── 绝对方位 ↔ 画面方位 映射唯一性（跨段；2026-10-23 新增）──────────────
      // 依据 blocking-direction §1.2 硬规则 1：真实方位不随镜头翻转、画面方位会。
      // 相邻两段若画面侧布局没换（同一角色落同一侧）且没声明越轴，则「绝对方位→画面侧」
      // 这套映射在两段之间必须一致；同一方位在两段落到不同侧 = 有人把两套坐标改了一次
      // 却没换机位，出片时该方位上的人物/动作会镜像（ep34 实证：seg207「南=画面右」
      // → seg208「南=画面左」，根因是布布相对一二的南北关系在两段之间翻了个个）。
      // 级别 = WARN：与 SEGMENT_BLOCKING_DRIFT 同档（数据矛盾型，只报不改）。
      // 证据落在后段某位「段内位移过」的角色名下时豁免：画面侧变化来自剧情位移，不是映射矛盾。
      const movedPersons = movedPersonsOf(cur)
      for (const c of findBlockingAbsSideConflicts({
        prev: bindingsOf(prev),
        cur: bindingsOf(cur),
        prevPlan: prev.blockingPlan,
        curPlan: cur.blockingPlan,
      })) {
        if (movedPersons.has(String(c.curEvidence || '').match(/^@(.+?)（站位/)?.[1] || '')) continue
        pushIssue(warnings, 'SEGMENT_BLOCKING_ABS_SIDE_CONFLICT', blockingAbsSideConflictMessage(c), cur.shots[0])
      }
      // C17d
      const prevPlan = parseBlockingPlanMap(prev.blockingPlan)
      const curPlan = parseBlockingPlanMap(cur.blockingPlan)
      if (prevPlan.size && curPlan.size && !BLOCKING_MOVE_RE.test(String(cur.blockingPlan || ''))) {
        const drifted = []
        for (const [name, c] of curPlan) {
          const p = prevPlan.get(name)
          if (!p) continue
          const posDrift = p.pos && c.pos && p.pos !== c.pos
          const anchorDrift = p.anchor && c.anchor && p.anchor !== c.anchor
          if (posDrift || anchorDrift) {
            const what = [posDrift ? `位置「${p.pos}→${c.pos}」` : '', anchorDrift ? `锚点「${p.anchor}→${c.anchor}」` : ''].filter(Boolean).join('、')
            drifted.push(`@${name} ${what}`)
          }
        }
        if (drifted.length) {
          pushIssue(warnings, 'SEGMENT_BLOCKING_DRIFT',
            `跨段站位漂移：${drifted.join('；')}——相邻两段站位声明不一致且后段未写位移交代，跨段生成姿态/位置必漂移；要么后段补「谁怎么移动的」，要么保持与前段一致`, cur.shots[0])
        }
      }
      // C17e
      // 人名只取【人物初始位】节（@名： 规范站位格式）。权力几何/节拍闭环里是
      // 「@一二突然睁开小黑眼僵住」这类名字+动作连写，整卡取键会把动作描述当角色名，
      // 每段措辞不同 → 跨段 newFaces 必非空 → 「新人物未交代」误报（场1 seg442/443 实证）。
      const initNamesOf = (plan) => parseBlockingPlanMap(planSectionOf(plan, '【人物初始位】')).keys()
      const curCast = new Set()
      for (const sh of cur.shots) for (const n of perfNames(sh)) curCast.add(n.replace(/^@/, ''))
      for (const p of initNamesOf(cur.blockingPlan)) curCast.add(p)
      const prevSeen = new Set()
      for (let k = 0; k < gi; k++) {
        for (const sh of segGroups[k].shots) for (const n of perfNames(sh)) prevSeen.add(n.replace(/^@/, ''))
        for (const p of initNamesOf(segGroups[k].blockingPlan)) prevSeen.add(p)
      }
      const newFaces = [...curCast].filter((n) => n && !prevSeen.has(n))
      if (newFaces.length) {
        const segBlob = `${cur.blockingPlan || ''} ${cur.shots.map((sh) => `${perfField(sh, 'description')} ${perfField(sh, 'actionNote', 'action_note')} ${dialogueTextOf(sh, 'dialogue')}`).join(' ')}`
        if (!SEGMENT_ENTER_WORDS.some((w) => segBlob.includes(w))) {
          pushIssue(warnings, 'SEGMENT_CAST_CHANGE_UNMARKED',
            `新人物「${newFaces.join('、')}」在本段首次出场，但全段无任何过渡交代（入画/走进/推门/声先入/传来/空镜/转场）——新面孔首现要交代来路，否则观众读作"突然多个人"；段间时间跳场景可忽略本提示（WARN 参考级）`, cur.shots[0])
        }
      }
    }

  }

  // ── 段缝判据（G1 景别承接 / G2 技巧型转场）：全集口径（2026-10-18 修正范围）──
  // 段缝是「段n→段n+1」，跨场同样是段缝（一场一段时尤其常见）。原实现把这两条放在
  // per-scene 循环里，只能看到本场段 → 跨场段缝整段不判（判据覆盖缺口，不是数据问题）。
  // 段内类判据（站位漂移/人数变化等）仍留在 per-scene 循环内，语义没有变化。
  const SEAM_CLOSE_RE = /(后拉|拉远|拉开|拉出|退至|推近|推到|推向)[^。；;，,]{0,12}?(大远景|远景|大全景|全景|中全景|中景|中近景|近景|特写|大特写)/
  // G1 两套口径：
  //   A. 末镜做了「收束动作」并落到某档 → 下段首镜必须同档（0 级）。
  //      依据 Skill segment-splicing §四·补 规则 2/3：尾帧截的就是这个终点档，
  //      换档等于下段挂的参考图与画面接不上（"挂了等于没挂"）。
  //   B. 末镜未做收束 → 落差 ≤1 级；≥2 级读作跳切。
  // 豁免（有过渡手段即不算跳切）：遮挡 / 甩镜 / 运动模糊 / 叠化 / 黑场 / 闪白。
  // G1 适用范围守卫：本集全部段都是单镜段 ⇒ 段缝 == 镜缝，是旧契约「每镜一段」的拍平数据
  // （MOVE 迁移产物）。Skill 的段缝景别承接律约束的是**两次独立生成之间**的接缝；段内镜间
  // 景别跳跃本就是合法剪辑语言（§七E：一级跳最自然、两级跳用于情绪爆发点）。不加守卫会把
  // 「中景→特写」这类正常切镜判成跳切——实测 ep4/7/8 各炸 6/11/12 条，全是误报。
  // 与段级判据「拍平数据则跳过」同款口径（见上方 buildSegmentGroups 注释）。
  const flatOneShotSegments = allSegGroups.length > 0 && allSegGroups.every((g) => g.shots.length === 1)
  if (!flatOneShotSegments) for (let gi = 1; gi < allSegGroups.length; gi++) {
    const prevTail = allSegGroups[gi - 1].shots[allSegGroups[gi - 1].shots.length - 1]
    const curHead = allSegGroups[gi].shots[0]
    if (!prevTail || !curHead) continue
    const a = SHOT_SIZE_LADDER.get(perfField(prevTail, 'shotType', 'shot_type'))
    const b = SHOT_SIZE_LADDER.get(perfField(curHead, 'shotType', 'shot_type'))
    const bothText = [prevTail, curHead]
      .map((r) => `${perfField(r, 'description')} ${perfField(r, 'actionNote', 'action_note')}`)
      .join(' ')
    if (SEAM_TRANSITION_WORDS.some((w) => bothText.includes(w))) continue
    const tailText = `${perfField(prevTail, 'description')} ${perfField(prevTail, 'actionNote', 'action_note')}`
    const close = tailText.match(SEAM_CLOSE_RE)
    if (close) {
      const closedAt = SHOT_SIZE_LADDER.get(close[2])
      if (Number.isInteger(closedAt) && Number.isInteger(b) && b !== closedAt) {
        pushIssue(warnings, 'QG_SEAM_SIZE_JUMP',
          `段缝未承接收束档：段末镜 ${prevTail.shotNumber} 已「${close[1]}…至${close[2]}」，下段首镜 ${curHead.shotNumber} 却是「${perfField(curHead, 'shotType', 'shot_type')}」——尾帧截的就是${close[2]}那一档，换档后下段挂的参考图与画面接不上（Skill 规则：收束终点档 = 下段起手档，0 级）。请把首镜改为${close[2]}起手，或把末镜收束到与首镜同档`, curHead)
      }
      continue
    }
    if (!Number.isInteger(a) || !Number.isInteger(b)) continue
    const gap = Math.abs(a - b)
    if (gap < 2) continue
    pushIssue(warnings, 'QG_SEAM_SIZE_JUMP',
      `段缝景别落差 ${gap} 级（段末镜 ${prevTail.shotNumber}「${perfField(prevTail, 'shotType', 'shot_type')}」→ 下段首镜 ${curHead.shotNumber}「${perfField(curHead, 'shotType', 'shot_type')}」）——跨段景别须同档、最多差 1 级；落差 ≥2 级读作跳切，请在两侧任一侧写过渡手段（遮挡/甩镜/运动模糊/叠化/黑场/闪白）`, curHead)
  }

  // ── G2 技巧型转场：兑现校验 + 配额（Skill creative-transition-library §1.2/1.3；2026-10-18）──
  // 病根：transition_in 写「甩镜/遮挡/闪白」而在镜行里不落成画面动作时，模型读不到
  // 这两个字该怎么拍（Skill C12：术语禁裸写进投喂稿），接缝照旧跳——必须让"声明了"
  // 与"画面里真做了"对上账，否则枚举只是换了个写法。
  // 配额是「单集」口径，必须用全集段序列计数（per-scene 会把跨场的技巧型漏计）。
  const techShots = []
  for (const g of allSegGroups) {
    for (const sh of g.shots) {
      const p = parseTransition(perfField(sh, 'transitionIn', 'transition_in'))
      // 空镜过渡（kind='empty'）不占技巧型 ≤3 名额（2026-11-18，审计 A4）：空镜有自己
      // 的单集 ≤3 配额（QG_EMPTY_TRANSITION_OVER_QUOTA），挤占技巧型名额会双报——
      // 4 个情绪空镜的集会同时收到「技巧型超 3」与「空镜超配」。
      if (p.className === 'technique' && p.technique?.kind !== 'empty') techShots.push({ shot: sh, seg: g, tech: p.technique })
    }
  }
  for (const t of techShots) {
    const words = TECHNIQUE_EXECUTION_WORDS[t.tech.id] || []
    if (!words.length) continue
    const text = [
      perfField(t.shot, 'description'),
      perfField(t.shot, 'actionNote', 'action_note'),
      perfField(t.shot, 'soundEffects', 'sound_effects'),
      dialogueTextOf(t.shot, 'dialogue'),
    ].join(' ')
    if (words.some((w) => text.includes(w))) continue
    pushIssue(warnings, 'QG_TRANSITION_TECHNIQUE_UNEXECUTED',
      `镜 ${t.shot.shotNumber} 声明「${t.tech.label}」，但画面/声音描述里没有任何对应动作——手法名不能裸写进提示词，模型只会按普通镜头出片、接缝照旧跳。请把它写成本镜可见的画面（如：${words.slice(0, 3).join(' / ')}）`, t.shot)
  }
  if (techShots.length > 3) {
    pushIssue(warnings, 'QG_TRANSITION_TECHNIQUE_QUOTA',
      `本集用了 ${techShots.length} 处技巧型转场（${techShots.map((t) => t.tech.label).join('、')}）——Skill 限额「单集 ≤3 处」：技巧型是视觉巧劲，集邮式使用读作剪辑炫技。请把非关键咬合点退回结构化衔接（尾帧承接 / 换机位硬切）`, techShots[3].shot)
  }
  for (const g of allSegGroups) {
    const inSeg = techShots.filter((t) => t.seg === g)
    if (inSeg.length >= 2) {
      pushIssue(warnings, 'QG_TRANSITION_TECHNIQUE_QUOTA',
      `段内连用 ${inSeg.length} 处技巧型转场（${inSeg.map((t) => t.tech.label).join('、')}）——同一段内不得连用 ≥2 处不同花式，连用即炫技；保留最关键的一处，其余退回硬切/承接`, inSeg[1].shot)
    }
  }

  // ── 量化护栏（漫剧老李口径移植 · 2026-10-16）：打戏四拍/景别、特写配比、台词机械化与密度、固定连排 ──
  // 全部 WARN 级只报不改（不触发修复重试）；豁免口径在各消息内注明。近似判据（四拍词表/特写锚点）见 quantGuardrails 头注。
  //
  // 异常必须留痕（2026-10-18）：本调用点是 quantGuardrails 的唯一入口，其主循环与逐码判定
  // 均无保护——任一码抛异常（数据形态异常/正则爆炸/字段缺失）会让全部 QG 判定静默失效，
  // 界面照常显示「无告警」，比误报危险一个量级（Skill 机检 C7b 治的正是此病）。
  // 原实现为空 catch，仅注释「不阻断主校验」——不阻断是对的，静默是错的：不阻断与留痕不冲突。
  try {
    // aspectRatio：F4 画幅构图词机检用（横竖屏混用判定）；缺省时该条跳过不猜。
    // script：C1 台词完整性（4-gram 比对）；characters：C5 资产状态偏离的锁定项表。
    // 三者缺省时对应条目整条跳过（不猜）。
    // （年代锚/世界锚卡机检已于 2026-10-23 随三件套整体下线，不再转发 eraAnchor/worldAnchor。）
    warnings.push(...quantGuardrailWarnings(scenes, {
      aspectRatio: context?.aspectRatio,
      script: context?.script,
      characters: context?.characters,
      // 接线纪律（2026-10-23）：perfContext 已查这些项，转发给 quantGuardrails。
      styleLabel: context?.styleLabel,
      styleSlotsJson: context?.styleSlotsJson,
      stylePresetSource: context?.stylePresetSource,
      combatFit: context?.combatFit,
    }))
  } catch (e) {
    const msg = String(e?.message || e).slice(0, 300)
    console.error('[validator] 量化护栏扫描异常：本次全部 QG 判定未生效 ——', e)
    recordAlert({
      episodeId: context?.episodeId ?? null,
      level: 'error',
      source: 'guardrailScanFailed',
      message: `量化护栏扫描异常，本次全部 QG 判定未生效（分镜页面不会显示这些护栏结果）：${msg}`,
      detail: String(e?.stack || msg).slice(0, 1000),
    })
  }

  // 出片前角色/场景连续性治理：外观冲突、人物对视方位、布局地物、道具承接、光影连续性。
  // 与上方所有判据同口径汇总，生成期 repairOnContract、scan-contract、auto-fix 后重扫共用。
  const continuityResult = validateContinuityGovernance(document, context)
  errors.push(...continuityResult.errors)
  warnings.push(...continuityResult.warnings)

  return { ok: errors.length === 0, errors, warnings }
}

const shotTypeOf = (row) => perfField(row, 'shotType', 'shot_type')
const cameraAngleOf = (row) => perfField(row, 'cameraAngle', 'camera_angle')
const elevationOf = (row) => perfField(row, 'cameraElevation', 'camera_elevation')
