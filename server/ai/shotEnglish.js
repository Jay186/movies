// 分镜英文出片稿：编译期现场翻译（2026-11-22 中英双轨退役）。
// 旧体系（逐镜英文列 + english_source_fp 指纹 + 后台同步 + 预编译快照）已整体下线：
// DB 列保留为惰性死列，读写路径全部摘除。出片/预览编译时由本模块现场翻译：
//   translateShotForCompile            单镜十字段翻译 + 出口闸（否定措辞/面部/渲染媒介），纯内存
//   translateSegmentBlockingForCompile 段级站位内存转写（内容键缓存）
//   translateSegmentSoundForCompile    段级声景/配乐内存翻译（内容键缓存）
// 设计不变式：
//   - 翻译产物不落库、不写指纹——中文源变化天然反映在下一次编译的翻译输入里。
//   - LLM 硬失败（掉线/降级）向上抛错，出片任务可重试；专名丢失降级放行 + 告警，
//     沿用旧「降级不阻断出片」哲学（只缺专名时译文与中文语义等价）。
//   - 资产级英文（characters/props/scenes/style_presets 的 *_en）是另一套独立数据，
//     由 loadEpisodeAssetNameMap 供名映射，不在本模块职责内。
import crypto from 'node:crypto'
import { query } from '../db.js'
import { config } from '../config.js'
import { chatCompletion } from './doubao.js'
import { translateShotFields, translationOutputQualityReasons } from './h3PromptTranslator.js'
import {
  CJK_DIRTY_RE, stripResidualCjk, hasCjkOutsideDialogue, applyAssetNameMap, foldDuplicateEnNames,
  stripCjkParentheticals, clean as cleanShared, perfGoalSegs, GOAL_EN_NONE_RE, GOAL_ZH_NONE_SEG_RE,
  unwrapTextParts,
} from './shared.js'
import { filterOffscreenStateEntries } from './videoSemantics.js'
import { recordAlert } from './alerts.js'
import { stripStateModifiers } from './stateModifiers.js'
import { enforcePositivePhrasing } from './positivePhrasing.js'
import { enforceFaceFeatureConsistency, declaredFacesOf } from './faceFeatureGuard.js'
import { enforceRenderMediumConsistency } from './renderMediumGuard.js'
import { planSectionOf } from './blockingDirection.js'

const text = (...values) => values.map((v) => String(v || '').trim()).find(Boolean) || ''

const jsonArray = (value) => {
  try {
    const parsed = JSON.parse(String(value || '[]'))
    return Array.isArray(parsed) ? parsed.map((item) => String(item || '').trim()).filter(Boolean) : []
  } catch {
    return []
  }
}

// ── 剧集级中→英资产名映射 ─────────────────────────────────────────────
// 与编译器 makeAssetNameTranslator 同口径（长名优先整体替换），
// 但数据源是全剧资产表——翻译落库时没有"本镜参考图"概念，
// 用剧集全集才能覆盖 action_note_en 里提到的任何已登记资产。
// 段 124 教训：只做 stripResidualCjk 会把 "as 布布 shifts" 剥成 "as shifts"（角色名整个丢失），
// 必须先按名映射替换、再剥残余 CJK。
export async function loadEpisodeAssetNameMap(episodeId) {
  const map = new Map()
  if (!episodeId) return map
  const put = (zh, en) => {
    const k = String(zh || '').trim()
    const v = String(en || '').trim()
    if (k && v && k !== en && !CJK_DIRTY_RE.test(v)) map.set(k, v)
  }
  try {
    for (const r of query('SELECT name, name_en FROM characters WHERE episode_id = ?', [episodeId])) put(r.name, r.name_en)
    for (const r of query('SELECT name, name_en FROM props WHERE episode_id = ?', [episodeId])) put(r.name, r.name_en)
    for (const r of query('SELECT title, title_en FROM scenes WHERE episode_id = ?', [episodeId])) put(r.title, r.title_en)
  } catch { /* 映射加载失败不阻断翻译 */ }
  return map
}

// 用名映射替换英文稿里的中文资产名，再剥残余 CJK。
// 返回 { cleaned, replacedNames, strippedCjk }：strippedCjk=true 表示替换后仍有中文残留
// （多为翻译器漏翻的普通中文词），调用方据此告警。
// 专名重复折叠：LLM 产出「Yi Er (Yi Er)」「Bu Bu (Bubu)」型双写在此归一为规范名。
export function cleanEnglishFieldValue(value, nameMap) {
  const src = String(value || '').trim()
  if (!src) return { cleaned: '', replacedNames: [], strippedCjk: false }
  // 中文括号注脚先删（`Yi Er (一二)` → `Yi Er`）：先删再映射，避免映射把括号内中文
  // 换成英文后与括号外词干构成「英文 (英文)」双写，再多走一轮折叠（结果相同、路径更短）。
  const noGloss = stripCjkParentheticals(src)
  // 名映射替换与翻译期删残前共用 applyAssetNameMap（长名优先口径强制一致）
  const { text: mapped, replaced: replacedNames } = applyAssetNameMap(noGloss, nameMap)
  let out = foldDuplicateEnNames(mapped)
  const strippedCjk = hasCjkOutsideDialogue(out)
  if (strippedCjk) out = stripResidualCjk(out)
  return { cleaned: out, replacedNames, strippedCjk }
}

// 专名先归一再过英文出口闸。只替换已登记的名称，不删除普通中文，
// 否则合法中文名会被整字段 CJK 门误拒，漏译正文又可能被删残伪装成成功。
function normalizeTranslatedAssetNames(fields = {}, nameMap) {
  const failures = []
  for (const [field, value] of Object.entries(fields)) {
    if (!field.endsWith('_en') || typeof value !== 'string') continue
    fields[field] = foldDuplicateEnNames(applyAssetNameMap(value, nameMap).text)
    if (hasCjkOutsideDialogue(fields[field])) failures.push({ field, code: 'UNTRANSLATED_CJK', reason: '已登记专名归一后仍有中文正文' })
  }
  return failures
}

// 力度增写检测（2026-10-12，第3集 1-2 实证）：中文源无力度词、译文却出现
// "impact 动词 ± 力度副词"组合（如 presses down ... with force）时告警。
// H3 照词表演，力度词直接改变动作强度（一步走路被演成蓄力重击）。
// 只告警不拦截：程度副词的合法用法多（heavily defocused/blurred），误杀成本高于漏报。
// 词表全部来自 config.translation（env 可覆盖），本文件不写死业务词。
function detectIntensityAmplification(zhText, enText) {
  const zh = String(zhText || '')
  const en = String(enText || '')
  if (!zh || !en) return []
  if (config.translation.intensityCharsZh.some((w) => zh.includes(w))) return []
  const hits = []
  for (const adv of config.translation.intensityAdverbsEn) {
    let idx = en.toLowerCase().indexOf(adv.toLowerCase())
    while (idx >= 0) {
      const window = en.slice(Math.max(0, idx - 40), idx + adv.length + 40).toLowerCase()
      // 取最长命中：impactVerbsEn 里 press/presses/pressing 互为前缀，短词先匹配会吃掉长词
      const verb = config.translation.impactVerbsEn
        .filter((v) => window.includes(v.toLowerCase()))
        .sort((a, b) => b.length - a.length)[0]
      if (verb) { hits.push({ adverb: adv, verb }); break }
      idx = en.toLowerCase().indexOf(adv.toLowerCase(), idx + adv.length)
    }
  }
  return hits
}

// 末帧是否含"未声明主体"的中文：@角色名/场景名引用（角色名保留原文）不算，
// 剥掉已声明资产名与 @ 后仍有 CJK 才算。enrich 校验与出片门禁共用同一口径。
export function finalFrameHasUndeclaredChinese(finalFrame, shot = {}) {
  const frame = text(finalFrame)
  if (!frame) return true
  let probe = frame.replace(/@/g, '')
  const declared = [
    ...jsonArray(shot.characters),
    ...jsonArray(shot.scene_assets),
    ...jsonArray(shot.prop_assets),
  ]
  for (const name of declared) {
    if (name) probe = probe.split(name).join('')
  }
  return CJK_DIRTY_RE.test(probe)
}

// ── 表演行空段机械保真（2026-11-11，ep48 镜1-5 实证）────────────────────
// 翻译层把中文「障碍{无}」扩写成环境描写（"an entirely serene and undisturbed
// nighttime environment"）——goal_en 直接进投喂词，多出的段会被模型当真演出来。
// 中文段为「无/没有/空」而英文段非 none 形态时机械替换为 none。零 LLM、确定性；
// 判据与 validator GOAL_EN_FABRICATED 同源（perfGoalSegs 切段 + GOAL_EN_NONE_RE
// 形态 + GOAL_ZH_NONE_SEG_RE 空段口径，单一事实源）。
const GOAL_EN_SEG_NAMES = ['objective', 'obstacle', 'tactic', 'reaction']
function fixGoalEnNoneSegments(goalZh, goalEn) {
  const zhSegs = perfGoalSegs(goalZh)
  const enSegs = perfGoalSegs(goalEn)
  const changed = []
  for (let i = 0; i < 4; i++) {
    const z = zhSegs[i]
    const e = enSegs[i]
    if (!z || !e) continue
    if (!GOAL_ZH_NONE_SEG_RE.test(z)) continue
    if (GOAL_EN_NONE_RE.test(e)) continue
    changed.push({ seg: GOAL_EN_SEG_NAMES[i], from: e })
    enSegs[i] = 'none'
  }
  if (!changed.length) return null
  // 拼回四段竖线格式（纯值；组装器统一加 goal/obstacle/tactic/reaction 标签）
  const value = enSegs
    .map((seg) => seg || '')
    .filter(Boolean)
    .join(' | ')
  return { value, changed }
}

// ═══════════════════════════════════════════════════════════════════════════
// 出片编译期现场翻译（单镜）
// ───────────────────────────────────────────────────────────────────────────
// 吸收旧 compileShotEnglish 的翻译+清洗+三道出口闸内核，纯内存、不落库、不写指纹。
// 返回 { ok, translated, reason? }：
//   ok=true  → translated 为 translateShotFields 契约形状（description_en / ... /
//              world_state_en / world_state_end_en / final_frame_en），组装器直接消费；
//              专名丢失等质量降级已放行并告警（沿用旧「降级不阻断出片」哲学）。
//   ok=false → LLM 硬失败（掉线/两次含中文/主字段缺失），reason 为人话原因；
//              调用方（编译注入层）抛错让出片任务失败可重试。
// options：{ wordBudget, characterNames, sceneNames, voiceClone, voicedNames,
//            nameMap, episodeId } —— 前五项由组装器透传（进翻译缓存键）。
export async function translateShotForCompile(shot = {}, options = {}) {
  const shotId = Number(shot.id) || null
  const episodeId = Number(options.episodeId ?? shot.episode_id) || null
  const shotNumber = shot.shot_number || ''
  let lastReason = ''

  // LLM 瞬态故障重试（与逐镜生成管线旧口径一致，2 次退避）。
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 1200))
    try {
      // 名映射提前到翻译**之前**：漏译的中文绝大多数是资产名，翻译器拿到它就能在
      // 删残之前先把名字换成英文，绕开"只删不补"的悬空结构。
      const episodeNameMap = options.nameMap instanceof Map ? options.nameMap : await loadEpisodeAssetNameMap(episodeId)
      // 角色外观档案随翻译任务下发（规则 13）：翻译器据此把情绪约束在动作/姿态层。
      const characterFaces = declaredFacesOf(shot)
      // 表演行已退出投喂（2026-12-21，见 compileShot 的「镜级表演行」说明）：goal 不再进
      // 出片稿，这里同步不再翻译它——源文置空后翻译器按 `if (!source) continue` 跳过该字段，
      // 既不判失败也不触发定向修复，省掉每镜多轮 goal_en 词数重试。中文 goal 仍是分镜层
      // 导演数据，照常落库与校验，只是不进编译。
      const translated = await translateShotFields({ ...shot, goal: '' }, {
        characterNames: jsonArray(shot.characters),
        sceneNames: jsonArray(shot.scene_assets),
        wordBudget: options.wordBudget ?? null,
        nameMap: episodeNameMap,
        characterFaces,
        voiceClone: options.voiceClone === true,
        voicedNames: options.voicedNames,
      })

      const failures = [...(translated.failures || []), ...normalizeTranslatedAssetNames(translated, episodeNameMap)]
      if (failures.some((f) => f.code === 'UNTRANSLATED_CJK')) {
        translated.failed = true
        translated.reason = '译文仍有未翻译的中文正文，已保留合格字段等待定向修复'
        for (const { field, code } of failures) if (code === 'UNTRANSLATED_CJK') translated[field] = ''
      }

      // 翻译输出加 stripStateModifiers：英文字段从生成起就不含部位染情
      // （耳朵尖泛红/ears flattened back 等会被视频模型当形态指令重画）。
      for (const k of Object.keys(translated)) {
        if (k.endsWith('_en') && typeof translated[k] === 'string') {
          translated[k] = stripStateModifiers(translated[k])
        }
      }

      // 否定措辞出口闸：翻译交卷即查危险词（not visible / invisible / no visible），
      // 命中摘出病句定向重写（每字段只 1 次 LLM），任何一关不过保留原文走编译期兜底。
      try {
        const negReport = translated.failed ? [] : await enforcePositivePhrasing(translated)
        if (negReport.length) {
          const rewritten = negReport.filter((r) => r.ok)
          console.log(`[shotEnglish] 否定措辞出口闸：镜 ${shotNumber || shotId} 命中 ${negReport.length} 字段，改写成功 ${rewritten.length}（${negReport.map((r) => `${r.field}:${r.ok ? 'ok' : r.reason}`).join('、')}）`)
        }
      } catch (e) {
        console.warn('[shotEnglish] 否定措辞出口闸异常（保留原文）:', e.message)
      }

      // 面部结构一致性出口闸：翻译扩写的眼神/情绪措辞会让 H3 给极简脸角色凭空补画
      // 面部结构。触发条件数据驱动——出场角色声明极简脸（圆点眼）才启用。
      try {
        const faceReport = translated.failed ? [] : await enforceFaceFeatureConsistency(translated, { shot })
        const faceOk = faceReport.filter((r) => r.ok)
        if (faceReport.length) {
          console.log(`[shotEnglish] 面部结构出口闸：镜 ${shotNumber || shotId} 命中 ${faceReport.length} 字段，改写成功 ${faceOk.length}（${faceReport.map((r) => `${r.field}:${r.ok ? 'ok' : r.reason}${r.residual ? `(残留${r.residual})` : ''}`).join('、')}）`)
        }
        if (faceReport.length && faceReport.some((r) => !r.ok || r.residual)) {
          recordAlert({
            episodeId,
            shotId,
            shotNumber,
            source: 'faceFeatureGuard',
            level: 'warn',
            message: `镜 ${shotNumber || shotId} 的眼神/面部措辞与角色声明外观不完全一致（${faceReport.map((r) => `${r.field}:${r.ok ? 'ok' : r.reason}${r.residual ? `残留${r.residual}句` : ''}`).join('、')}），出片可能凭空补画面部结构（眉毛等）——可改分镜措辞后重出`,
          })
        }
      } catch (e) {
        console.warn('[shotEnglish] 面部结构出口闸异常（保留原文）:', e.message)
      }

      // 渲染媒介一致性出口闸：平涂/贴纸角色的英文稿混入写实材质或真人电影摄影词时，
      // H3 会把平涂团子渲染成毛绒 3D。与面部闸同构、触发条件数据驱动。
      let mediumClean = true
      try {
        const mediumReport = translated.failed ? [] : await enforceRenderMediumConsistency(translated, { shot })
        if (mediumReport.length) {
          const mediumOk = mediumReport.filter((r) => r.ok)
          console.log(`[shotEnglish] 渲染媒介出口闸：镜 ${shotNumber || shotId} 命中 ${mediumReport.length} 字段，改写成功 ${mediumOk.length}（${mediumReport.map((r) => `${r.field}:${r.ok ? 'ok' : r.reason}${r.residual ? `(残留${r.residual})` : ''}`).join('、')}）`)
        }
        mediumClean = !mediumReport.some((r) => !r.ok || r.residual)
        if (mediumReport.length && !mediumClean) {
          const pending = mediumReport.filter((r) => !r.ok || r.residual).flatMap((r) => r.conflicts || [])
          recordAlert({
            episodeId,
            shotId,
            shotNumber,
            source: 'renderMediumGuard',
            level: 'warn',
            message: `镜 ${shotNumber || shotId} 的英文媒介校验未完成：${pending.filter((r) => r.classification === 'positive_conflict').length} 处正向冲突、${pending.filter((r) => r.classification === 'negated_mention').length} 处否定提及待正向改写（${mediumReport.map((r) => `${r.field}:${r.ok ? 'ok' : r.reason}`).join('、')}），本镜英文按现状出片`,
            detail: JSON.stringify({ failures: mediumReport.filter((r) => !r.ok || r.residual) }).slice(0, 2000),
          })
        }
      } catch (e) {
        console.warn('[shotEnglish] 渲染媒介出口闸异常（保留原文）:', e.message)
      }

      // 专名保留校验失败——降级放行 + 告警供人工核对（沿用旧哲学：只缺专名时译文
      // 与中文语义等价，为它把出片卡死比「英文稍差」更糟）。
      if (Array.isArray(translated.droppedNames) && translated.droppedNames.length) {
        recordAlert({
          episodeId,
          shotId,
          shotNumber,
          source: 'translate',
          level: 'warn',
          message: `镜 ${shotNumber || shotId} 的英文翻译丢失专名（${translated.droppedNames.join('、')}），已按降级译文出片并标记人工复核`,
          detail: JSON.stringify({ droppedNames: translated.droppedNames, reason: translated.reason || '' }).slice(0, 2000),
        })
        translated.failed = false
      }

      // 力度增写告警：译文相对中文源的力度升级只告警不拦截。
      const ampHits = [
        ['action_note', text(shot.action_note, shot.actionNote), text(translated.action_note_en)],
        ['description', text(shot.description), text(translated.description_en)],
        ['soundscape', text(shot.overall_soundscape, shot.soundscape), text(translated.soundscape_en)],
      ]
        .map(([field, zh, en]) => ({ field, hits: detectIntensityAmplification(zh, en) }))
        .filter((r) => r.hits.length)
      if (ampHits.length) {
        recordAlert({
          episodeId,
          shotId,
          shotNumber,
          source: 'translate',
          level: 'warn',
          message: `镜 ${shotNumber || shotId} 的英文译文出现原文没有的力度表述（${ampHits.map((r) => `${r.field}: ${r.hits.map((h) => `${h.verb}…${h.adverb}`).join('、')}`).join('；')}），H3 会照词加强表演——请核对分镜中文原意`,
          detail: JSON.stringify({ ampHits }).slice(0, 2000),
        })
      }

      // 画外条目不得进英文稿（规则 8/9）：画外判定的是"主体是否在画面内"，
      // "off-screen" 在 H3 cfg=1 下反而把该实体钉进首帧/末帧构图，确定性过滤兜底。
      translated.world_state_en = filterOffscreenStateEntries(text(translated.world_state_en))
      translated.world_state_end_en = filterOffscreenStateEntries(text(translated.world_state_end_en))

      // 表演行空段机械保真：修翻译层「凑内容把『无』扩写成环境描写」的编造。
      const goalEnFix = fixGoalEnNoneSegments(text(shot.goal), text(translated.goal_en))
      if (goalEnFix) {
        translated.goal_en = goalEnFix.value
        console.log(`[shotEnglish] 表演行空段保真：镜 ${shotNumber || shotId} ${goalEnFix.changed.map((c) => `${c.seg}{${c.from.slice(0, 40)}…}→none`).join('、')}`)
      }

      // 出口清洗：按剧集名映射替换残留中文资产名，再剥残余 CJK；剥完仍有过中文
      // （普通中文词漏翻）时告警，让人工能看见。
      const residueFields = []
      const cleanOne = (label, val) => {
        const r = cleanEnglishFieldValue(val, episodeNameMap)
        if (r.strippedCjk) residueFields.push(label)
        return r.cleaned
      }
      for (const key of Object.keys(translated)) {
        if (key.endsWith('_en') && typeof translated[key] === 'string' && translated[key]) {
          translated[key] = cleanOne(key, translated[key])
        }
      }
      if (residueFields.length) {
        recordAlert({
          episodeId,
          shotId,
          shotNumber,
          source: 'translate',
          level: 'warn',
          message: `镜 ${shotNumber || shotId} 的英文译文（${residueFields.join('、')}）出现资产名映射无法覆盖的中文残留，已剥除——请复核该镜中文源是否混入了未登记资产的名称`,
        })
      }

      // 翻译器已自行完成「整镜 + 定向修复」仍被验收规则拒绝（retryable=false）= 确定性内容问题：
      // 外层再整镜重翻只会把同一结果重算一遍（实测一镜白耗 4 次调用后仍失败），直接带原因返回。
      // 服务调用失败（retryable=true 或未标记）保持原有瞬态重试口径，不走这条分支。
      if (translated.failed === true && translated.retryable === false) {
        return { ok: false, reason: translated.reason || '本镜英文出片稿翻译未通过验收' }
      }

      // 硬失败判定（翻译器降级 = 主字段全空；或中文主源有值而译文主字段为空）：
      // 无库内旧英文可兜底，直接判失败交出片任务重试，绝不拿空稿静默出片。
      const droppedAccepted = Array.isArray(translated.droppedNames) && translated.droppedNames.length > 0
      const degraded = translated.failed === true && !droppedAccepted
      if (degraded || (text(shot.description) && !text(translated.description_en)) || (text(shot.action_note, shot.actionNote) && !text(translated.action_note_en))) {
        lastReason = (translated.failed && translated.reason) || '本镜英文出片稿翻译未产出主字段'
        continue
      }
      return { ok: true, translated }
    } catch (e) {
      lastReason = e?.message || String(e)
    }
  }
  return { ok: false, reason: lastReason || '本镜英文出片稿翻译未完成（AI 翻译服务暂时不可用），请稍后重试出片' }
}

// ═══════════════════════════════════════════════════════════════════════════
// 段级站位英文版（编译期内存转写）
// ───────────────────────────────────────────────────────────────────────────
// H3 官方明文六段正文一律英文。中文站位声明转写成逐角色英文画面语句，由段装配器
// （compileShot.js buildSegmentVideoPromptV4）按 shot.characters 织入对应 [Shot N] 段落。
// 数据契约：`中文名: English sentence;中文名: ...`——前缀中文名 = 与 shots.characters
// 逐字一致的角色名（织入时的 join key），句体纯英文、正向陈述。
// 中英双轨退役后不再落 segments 英文列：编译期按内容键缓存现转（进程内，重启清零）。
// ═══════════════════════════════════════════════════════════════════════════

// 条目名归一：条目前缀必须是**中文名**——下游 `renderBlockingLine` 按中文名与
// `shot.characters` 对号，才能把站位句织进对应 `[Shot N]`。
// 模型偶发输出英文名前缀（段 219 实证），按译名表反查中文名救回；
// 查不到返回空串（交调用方丢弃，不硬猜）。
function resolveBlockingEntryName(raw, nameMap) {
  const name = String(raw || '').replace(/^@/, '').trim()
  if (!name) return ''
  if (CJK_DIRTY_RE.test(name)) return name
  if (!(nameMap instanceof Map) || !nameMap.size) return ''
  const target = name.toLowerCase()
  for (const [zh, en] of nameMap.entries()) {
    if (String(en || '').trim().toLowerCase() === target) return String(zh).trim()
  }
  return ''
}

// 解析 blocking_plan_en → [{ name, body }]。机械校验：前缀必须是中文名（join key），
// 句体必须纯英文（翻译脏输出整条丢弃，不污染提示词）。半角/全角冒号都认。
export function parseBlockingPlanEn(en, nameMap = null) {
  const raw = String(en || '').trim()
  if (!raw) return []
  const out = []
  for (const part of raw.split(';')) {
    const m = part.trim().match(/^([^:：]+)[:：]\s*(.+)$/)
    if (!m) continue
    const name = resolveBlockingEntryName(m[1], nameMap)
    const body = m[2].trim()
    if (!name || !body) continue
    if (!CJK_DIRTY_RE.test(name)) continue
    if (CJK_DIRTY_RE.test(body)) continue
    out.push({ name, body })
  }
  return out
}

const BLOCKING_EN_SYSTEM_PROMPT = `你是 AI 短剧出片提示词工程师。把「段级站位声明」转写成供视频生成模型阅读的英文画面语句。

规则：
1. 输出 STRICT JSON：{"entries":[{"name":"角色中文名","body":"English sentence"}]}。每个出场角色一条，条目顺序与声明一致；body 句内禁用分号。
2. body 以该角色英文名开头，只写画面里看得见的事实：绝对方位（场景坐标系方向词，如 west side of the bed / by the north wall）或依托物锚点（near the window / against the nightstand）、纵深位置、姿态、朝向、身后/侧后的背景锚点物。【人物初始位】是 0 秒起点，不是全程锚点：声明含持续移动语义（奔跑中 / 行走中 / 推进 / 收窄 / 追赶 等）时，位置句只写起点（starts at / begins near ...），随后用现在分词写持续动作（running northward ...），禁止用 stays/keeps/remains ... throughout the segment 描述位置——那会把移动中的角色钉死在起点（实测出片停步）。仅当声明明确段内位置不变时，才可用 keeps/stays ... throughout the segment 表达位置不变。严禁输出画面方位词（frame left / frame right / left side of the frame 等）：本环节拿不到机位，画面方位由镜头级句承担——段级钉左右一旦与镜级机位不符，会给模型喂一对互相矛盾的左右指令（实测整对镜像）。【人物初始位】只描述 0 秒那一瞬：后续拍点的位移（跨过门槛、走进某处、捡起道具等）属于各镜自己的段落，严禁折叠进位置句——转写输入只会包含【人物初始位】一节，任何 then/afterward/and then 后续动作从句都是错的（实测把「布布挤进门内」折成 then moving past the threshold，织进固定机位自拍镜，模型在自拍拍到一半时让人走出门）。
3. 丢弃轴线与机位条款（「轴线=…」「机位…」「不得越过…」）：不要出现 axis / camera line / 180-degree / crossing 等术语，也不要改写成任何镜头指令——左右一致性由第 2 条的位置句本身承载。
4. 全程正向陈述（禁 no / not / never / must not）；禁 @ 锚点符号；除 name 字段必须是声明里的角色中文名外，不得出现任何中文。
5. 不得从姓名、外观或中文语境推断角色性别。body 内禁用 he / she / his / her / him / hers / himself / herself；需要重复指代时复用该角色英文名，或使用单数 they / them / their，并保证语法一致。
6. 若声明只有「单角色」「无轴线」这类没有位置信息的措辞、没有可转写的内容，输出 {"entries":[]}。
7. 【朝向镜头语义直译，禁止地标替代】中文出现「朝镜头 / 面向镜头 / 正对镜头 / 朝画面外」时，body 必须写 facing the camera（或 toward the camera）；出现「背对镜头 / 背朝镜头 / 朝画面深处 / 朝纵深」时，必须写 facing away from the camera（或 with their back to the camera）。严禁把「朝镜头方向」改写或合并成地标、方位词（如 toward the Panda House Glass Fence）——地标不带机位关系，模型读不出该角色是否露脸，只能自行补机位（实测把机位推到两个人物之间、本该正脸的角色被改成背对）。同一角色既有绝对方位又有镜头朝向时两者都写：facing north toward the camera。反向同样禁止：中文朝向写的是具体地标/空间而非镜头（如 朝向{北·面向门内}）时，只写绝对方位+地标（facing north into the gate），禁止补 toward/away from the camera——镜头措辞是硬机位断言，面向门内被写成 toward the camera 会与进镜态「面朝北」互相打架，模型逐镜乱选边（实测成片朝向翻覆：前一镜正脸、后一镜背影）。
只输出 JSON 本身，不要解释、不要 markdown 围栏。`

// 站位声明里的位置词：用于防「声明明明有位置、翻译却输出 EMPTY」的静默丢信息
//（EMPTY 只对「单角色，无轴线」这类无位置措辞合法）。
const BLOCKING_POSITION_WORDS_RE = /[左右前后侧]|身后|纵深|旁|中央/

// 画面方位词判脏（seg184 镜像教训）：翻译环节无机位上下文，模型一旦输出
// frame left/right 即默认机位猜测，与镜级锚句矛盾即整对镜像。含画面方位词的条目
// 按脏输出丢弃（与 CJK 脏输出同待遇），逼模型重写或本条不织入。
const BLOCKING_FRAME_SIDE_RE = /\bframe[-\s]?(?:left|right|center)\b|(?:left|right)\s+side\s+of\s+the\s+frame|(?:far\s+)?(?:left|right)\s+(?:foreground|edge\s+of\s+frame)/i
// 站位声明不含性别事实；性别代词只能是模型臆造，整份打回重试。
const BLOCKING_GENDERED_PRONOUN_RE = /\b(?:he|she|his|her|him|hers|himself|herself)\b/i

// 结构化翻译统一重试：第一次让模型自由完成，第二次只修输出格式。
// 这不替代内容校验——每次返回都必须通过 parse；两次都不合格才允许告警降级。
async function translateWithFormatRetry(messages, options, parse, retryInstruction) {
  let lastErr = null
  let previous = ''
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const current = attempt === 0 || !previous
        ? messages
        : [...messages, { role: 'assistant', content: previous }, { role: 'user', content: `${retryInstruction}\n上一次的具体错误：${lastErr?.message || '输出不合格'}` }]
      previous = await chatCompletion(current, {
        ...options,
        usageContext: { ...(options.usageContext || {}), attempt: attempt + 1 },
      })
      return parse(previous)
    } catch (e) {
      lastErr = e
    }
  }
  throw lastErr || new Error('翻译输出连续两次不合格')
}

// 站位转写 JSON 输出解析（JSON 契约根治）：按条目校验（name 反查中文名 join key、
// body 纯英文、无画面方位词），坏条目逐条丢弃、全 0 条目才按 EMPTY 不变式处理。
function parseBlockingEnJson(rawOutput, { src = '', nameMap = null } = {}) {
  let parsed = extractSoundJson(rawOutput)
  // 外壳归一（2026-12-18，实测 qwen4-max）：条目数组直接返回「[{name,body},…]」、或对象被
  // 单元素数组包裹「[{"entries":[…]}]」时，内容合规只是外壳不同——按内容归一后再逐条校验。
  if (Array.isArray(parsed)) parsed = parsed.length === 1 && parsed[0] && Array.isArray(parsed[0].entries) ? parsed[0] : { entries: parsed }
  if (!parsed || !Array.isArray(parsed.entries)) {
    throw new Error(`站位英文转写输出不符合 JSON 契约（模型原始输出前 200 字：${String(rawOutput || '').trim().slice(0, 200)}）`)
  }
  const entries = []
  let frameSideDropped = 0
  for (const item of parsed.entries) {
    const name = resolveBlockingEntryName(item?.name, nameMap)
    const { cleaned } = cleanEnglishFieldValue(item?.body, nameMap)
    if (!name || !cleaned) continue
    if (BLOCKING_GENDERED_PRONOUN_RE.test(cleaned)) throw new Error('站位英文含模型臆造的性别代词；请改用角色英文名或单数 they/them/their')
    if (BLOCKING_FRAME_SIDE_RE.test(cleaned)) { frameSideDropped++; continue }
    entries.push(`${name}: ${cleaned}`)
  }
  if (frameSideDropped) console.warn(`[shotEnglish] 段站位英文转写：${frameSideDropped} 条含画面方位词，按脏输出丢弃`)
  if (!entries.length) {
    // 与旧契约同一不变式：声明明明有位置词、条目却全空 = 静默丢信息，抛错重试；
    // 声明本无位置信息（EMPTY 合法）才返回空。
    if (BLOCKING_POSITION_WORDS_RE.test(src)) throw new Error('站位声明含位置信息但转写结果为空')
    return { en: '' }
  }
  return { en: entries.join(';') }
}

async function translateBlockingPlanEn(zh, nameMap, ctx = {}) {
  const src = String(zh || '').trim()
  if (!src) return { en: '' }
  // 只转写【人物初始位】节（seg337 实证）：整卡喂入会把节拍闭环里的后续位移折进
  // 0 秒站位句。站位句的职责就是 0 秒起点，后续动作由各镜 actionNote/进镜态承载。
  // 无小节标题的老卡回退整卡（planSectionOf 同口径，不猜）。
  const initSection = planSectionOf(src, '【人物初始位】')
  const mapEntries = [...(nameMap instanceof Map ? nameMap : new Map()).entries()]
  const mapLines = mapEntries.map(([k, v]) => `${k} → ${v}`).join('\n')
  const messages = [
    { role: 'system', content: BLOCKING_EN_SYSTEM_PROMPT },
    {
      role: 'user',
      content: `中文名→英文名映射（name 字段用中文原名，body 句首用英文名）：
${mapLines || '（无）'}

段级站位声明（仅【人物初始位】节，0 秒起点站位，不含后续动作）：
${initSection}`,
    },
  ]
  const parse = (out) => parseBlockingEnJson(out, { src: initSection, nameMap })
  return translateWithFormatRetry(messages, {
    temperature: 0.3,
    maxTokens: null,
    // JSON 契约的 API 层约束（与声景翻译/整镜翻译同款）：json_object 让中继在协议层
    // 拦住对话式前言；中继无视该参数时仍靠 parseBlockingEnJson 逐条校验 + 格式重试兜底。
    responseFormat: { type: 'json_object' },
    timeoutMs: config.timeouts.llm.repair,
    usageContext: { task: 'segmentBlockingEn', episodeId: ctx.episodeId ?? null },
  }, parse, '上一次输出不是有效 JSON 契约。只输出 {"entries":[{"name":"角色中文名","body":"English sentence"}]}，无可转写位置信息时输出 {"entries":[]}；不要解释、前言或 Markdown 围栏。')
}

// 新鲜度指纹退役后，可用性仍是独立硬门槛：非空英文必须有可解析条目，
// 且至少一个中文名与本段 shots.characters 精确重合（防止零织入）。
function isBlockingPlanEnUsable(en, expectedNames = []) {
  const raw = String(en || '').trim()
  if (!raw) return true // EMPTY 是合法结果：声明本来就没有可转写的位置信息
  const expected = new Set(expectedNames.map((n) => String(n || '').trim()).filter(Boolean))
  if (!expected.size) return true
  return parseBlockingPlanEn(raw).some((entry) => expected.has(entry.name))
}

// 段级站位内存转写（内容键缓存；进程内，重启清零）。
// 返回 { en }；段声明为空 → { en: '' }；转写失败 → null（调用方清空 in-memory 值，
// 装配器按无站位英文回退中文尾段，不阻断出片，下次编译自动重试）。
export async function translateSegmentBlockingForCompile(segment, { expectedNames = [], nameMap = null, episodeId = null } = {}) {
  const zh = cleanShared(segment?.blocking_plan || '')
  if (!zh) return { en: '' }
  const mapEntries = nameMap instanceof Map ? [...nameMap.entries()] : []
  const cacheKey = crypto.createHash('sha256')
    .update(`blocking:${BLOCKING_EN_SYSTEM_PROMPT.length}:${zh}:${JSON.stringify(mapEntries)}`)
    .digest('hex')
  if (segmentBlockingCache.has(cacheKey)) return segmentBlockingCache.get(cacheKey)
  try {
    const map = nameMap instanceof Map ? nameMap : await loadEpisodeAssetNameMap(episodeId)
    const { en } = await translateBlockingPlanEn(zh, map, { episodeId })
    if (!isBlockingPlanEnUsable(en, expectedNames)) {
      throw new Error('站位英文条目与本段出场角色零匹配（防止站位零织入）')
    }
    const value = { en }
    segmentBlockingCache.set(cacheKey, value)
    if (en) console.log(`[shotEnglish] 段 ${segment.segment_number || segment?.id || ''} 站位英文版已转写：${parseBlockingPlanEn(en).length} 条`)
    return value
  } catch (e) {
    console.warn(`[shotEnglish] 段 ${segment.segment_number || segment?.id || ''} 站位英文转写失败（本次出片回退中文站位段）：${e.message}`)
    return null
  }
}
const segmentBlockingCache = new Map()

// ═══════════════════════════════════════════════════════════════════════════
// 段级声景/配乐英文版（编译期内存翻译）
// ───────────────────────────────────────────────────────────────────────────
// 段级中文声景/配乐是唯一权威。段头改声音后，英文稿随下次编译现场重翻。
// ═══════════════════════════════════════════════════════════════════════════

const SEGMENT_SOUND_EN_SYSTEM_PROMPT = `You are an AI video prompt translator. Translate two segment-level audio fields into English for a video generation model.

Return STRICT JSON only:
{"overall_soundscape_en":"...", "non_diegetic_music_en":""}

Rules:
1. overall_soundscape_en: Describe the audible environment and physical sound layers concisely; keep every concrete sound from the source, merging only repeated layers without dropping distinct sound events. Do not add padding or ambient filler.
2. non_diegetic_music_en: Describe background music the characters cannot hear. Keep the instruments, tempo, rhythm, and dynamics stated in the source; do not explain emotional function. If the source is empty, return "".
3. Preserve concrete named subjects using the provided Chinese-to-English name map. Do not invent sound events that are absent from the source.
4. Positive, concrete, filmable audio language. No CJK characters in the output. No markdown fences or explanations.`

// 部分模型（实测 qwen4-max）会把 JSON 对象再多包一层单元素数组「[{...}]」——包装层不承载
// 信息，内容本身合规。只解「数组里恰好一个对象」这一种；多元素数组保持原样（是否为条目
// 数组由调用方按各自契约判断）。
function unwrapSingleObjectArray(value) {
  return Array.isArray(value) && value.length === 1 && value[0] && typeof value[0] === 'object' && !Array.isArray(value[0])
    ? value[0]
    : value
}

function extractSoundJson(raw) {
  const cleaned = String(raw || '').replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/i, '').trim()
  try { return unwrapTextParts(JSON.parse(cleaned)) } catch {  }
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try { return JSON.parse(cleaned.slice(start, end + 1)) } catch {  }
  }
  return null
}

async function translateSegmentSoundEn(soundscape, music, nameMap, ctx = {}) {
  const srcSoundscape = String(soundscape || '').trim()
  const srcMusic = String(music || '').trim()
  if (!srcSoundscape && !srcMusic) return { soundscapeEn: '', musicEn: '' }
  const mapEntries = [...(nameMap instanceof Map ? nameMap : new Map()).entries()]
  const mapLines = mapEntries.map(([k, v]) => `${k} → ${v}`).join('\n')
  const messages = [
    { role: 'system', content: SEGMENT_SOUND_EN_SYSTEM_PROMPT },
    {
      role: 'user',
      content: `Chinese-to-English name map:
${mapLines || '(none)'}

overall_soundscape:
${srcSoundscape || '(empty)'}

non_diegetic_music:
${srcMusic || '(empty)'}`,
    },
  ]
  const parse = (out) => {
    const parsed = unwrapSingleObjectArray(extractSoundJson(out))
    if (!parsed) throw new Error('段级声景/配乐翻译输出无法解析为 JSON')
    const cleanOne = (value) => cleanEnglishFieldValue(value, nameMap).cleaned.trim()
    const soundscapeEn = srcSoundscape ? cleanOne(parsed.overall_soundscape_en) : ''
    const musicEn = srcMusic && !/^n\/?a$/i.test(srcMusic) ? cleanOne(parsed.non_diegetic_music_en) : ''
    if (CJK_DIRTY_RE.test(soundscapeEn) || CJK_DIRTY_RE.test(musicEn)) {
      throw new Error('段级声景/配乐英文输出仍含中文残留')
    }
    const soundQuality = translationOutputQualityReasons(srcSoundscape, soundscapeEn, '', nameMap)
    if (soundQuality.length) throw new Error(`段级声景英文输出未通过内容验收：${soundQuality.join('；')}`)
    if (srcSoundscape && !soundscapeEn) throw new Error('段级声景英文输出为空')
    if (srcMusic && !/^n\/?a$/i.test(srcMusic) && !musicEn) throw new Error('段级配乐英文输出为空')
    return { soundscapeEn, musicEn }
  }
  return translateWithFormatRetry(messages, {
    temperature: 0.2,
    maxTokens: null,
    responseFormat: { type: 'json_object' },
    timeoutMs: config.timeouts.llm.repair,
    usageContext: { task: 'segmentSoundEn', episodeId: ctx.episodeId ?? null },
  }, parse, '上一次输出不是有效 JSON。只输出 {"overall_soundscape_en":"...","non_diegetic_music_en":""}，不要解释、前言或 Markdown 围栏。')
}

// 段级声景/配乐内存翻译（内容键缓存；进程内，重启清零）。
// 返回 { soundscapeEn, musicEn }；两个中文源都空 → 空值；翻译失败 → null
// （调用方清空 in-memory 值，装配器回落首镜译文，下次编译自动重试）。
export async function translateSegmentSoundForCompile(segment, { nameMap = null, episodeId = null } = {}) {
  const soundscape = cleanShared(segment?.overall_soundscape || '')
  const music = cleanShared(segment?.non_diegetic_music || '')
  if (!soundscape && !music) return { soundscapeEn: '', musicEn: '' }
  const mapEntries = nameMap instanceof Map ? [...nameMap.entries()] : []
  const cacheKey = crypto.createHash('sha256')
    .update(`sound:v2-no-word-cap:${SEGMENT_SOUND_EN_SYSTEM_PROMPT}:${soundscape}:${music}:${JSON.stringify(mapEntries)}`)
    .digest('hex')
  if (segmentSoundCache.has(cacheKey)) return segmentSoundCache.get(cacheKey)
  try {
    const map = nameMap instanceof Map ? nameMap : await loadEpisodeAssetNameMap(episodeId)
    const { soundscapeEn, musicEn } = await translateSegmentSoundEn(soundscape, music, map, { episodeId })
    const value = { soundscapeEn, musicEn }
    segmentSoundCache.set(cacheKey, value)
    console.log(`[shotEnglish] 段 ${segment.segment_number || segment?.id || ''} 声景/配乐英文版已翻译`)
    return value
  } catch (e) {
    console.warn(`[shotEnglish] 段 ${segment.segment_number || segment?.id || ''} 声景/配乐英文翻译失败（本次出片回落首镜译文）：${e.message}`)
    return null
  }
}
const segmentSoundCache = new Map()
