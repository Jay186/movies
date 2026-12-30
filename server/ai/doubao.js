import fs from 'node:fs'
import path from 'node:path'
import { config } from '../config.js'
import { parseDialogueDetailed } from './dialogue.js'
import { getEffectiveLlm } from '../modelConfig.js'
import { openaiChatUrl } from './openaiUrl.js'
import { logAiCall, classifyError, networkErrorDetail } from './aiLog.js'
import { currentStoryboardRunId } from './storyboardRuns.js'
import { recordAlert } from './alerts.js'
import { estimateH3ShotVideoPromptChars as estimateShotVideoPromptChars, h3ProviderProfile } from '../storyboard/providers/h3.js'
import { PHASE } from './progressPhases.js'
import { pickContainmentCandidate } from './propNameMatch.js'
import { canonicalizeName } from './assetAliasRules.js'
import {
  assetNameRule, styleLockRule,
  dialogueOffscreenRule, antiMorphDriftRule, frameSideConversionRule,
} from './storyboardRules.js'
import { loadSkillRules } from './skillRules.js'
import { selectStoryboardContextAssets } from './storyboardAssetContext.js'
import { storyboardRuleContext, extractRuleSection, selectCreativeRuleBlocks, creativePromptBlocks, resolveCreativeCombatDecision, normalizeCreativeRuleVariant, creativeWritingRulesFromText, actingPlanningRulesFromText, actingExecutionRulesFromText } from './storyboardRuleContext.js'
// 情绪锚点（E01~E15）已于 2026-11-22 整体退役：本文件不再 import anchorSignatures.js
// ——机位由计划层直接选型，锚点清单/签名表不再进入任何生成期判据。
import { normalizeActionIntent, validateActionIntent, dialogueOrderIssues } from './actionIntent.js'
import { buildSpaceTypeTable } from './skillContract.js'
import { parseScriptSceneBlocks, parseScriptDurationHint, storyboardDurationBudgetIssues } from './scriptBlocks.js'
import { scheduleDialogue, dialogueContentSeconds, dialogueTailHoldSeconds } from './dialogueTiming.js'
import { applyShotTimingPlan, timingPlanValue, shotTimingEvaluation } from './shotTimingPlan.js'
import { bindDirectorTiming, prepareDirectorShot, splitOverlongDirectorSegment, resegmentDirectorScene, validateDirectorDialogue } from './storyboardDirectorPlan.js'
import { buildScriptBeats } from './scriptBeats.js'
import { parseScriptDocument } from './scriptDocument.js'
import { validateStoryboardImport, validateStoryboardPerformance, validateStoryboardDocument, parseActionTimeUpperBounds, parseActionTimeLowerBounds, rebaseActionTimeText, parseActionPoints, demoteExtraActionBeats, stateAnchorRequirements, PERF_DISPLAY_VERBS, reactionReceiverOf } from './storyboardContractValidator.js'
import { filterOffscreenStateEntries, markOffscreenStateEntries } from './videoSemantics.js'
import { normalizeFinalStateEntries, validateFinalState, renderFinalStateViews, renderStoryboardFinalStates, finalStateOutputRule, initialStateOutputRule, locationRefsOutputRule, renderStoryboardInitialStates, renderInitialStateViews } from './renderFinalState.js'
import { parseStateArray, stateValue, validateShotStates } from '../../shared/storyboardState.js'
import { bindLocationRefs, storyboardCharacterScopeRule, storyboardCreativeScopeRule, normalizeCreativeStateChanges } from './storyboardStateContract.js'
import { applyShotStates } from './shotState.js'
import { directorPlanIssues, directorShotIssues } from './directorContract.js'
import { physicalStatePrevious } from './storyboardStateContinuity.js'
import { backfillStoryboardAssets, backfillStoryboardSpace } from './assetBackfill.js'
import { reviewDirectorPlan, reviewCreativeScene, createManualReviewProof } from './storyboardSemanticReview.js'
import { storyboardReviewOptions, semanticReviewNotes, prepareSceneReview, stampSceneReview, semanticReviewIssue, temporaryReviewBeats, currentBeatsForSource } from './storyboardReviewFlow.js'
import { ensureRegenerationPlan, buildFallbackRegenerationPlan } from './storyboardPlanRepair.js'
import { computeSpanCoverageGaps } from './spanCoverage.js'
import { normalizeShotSemantics, normalizePresence, normalizeRelations, OCCLUSION_PART_EN, factLabelZh, parseSemanticArray, characterPresenceOutputRule } from './shotSemantics.js'
import { checkVisibleScope } from './shotSizeScope.js'
import { findFrameSideMirrors, fixFrameSideMirrors } from './blockingDirection.js'
import { computeRunFingerprint, saveSceneCheckpoint, loadSceneCheckpoints } from './storyboardCheckpoint.js'
import { completeCarriedState } from './worldStateCarry.js'
import { isContinuityTransition, hasExplicitTailHold, canInheritWorldState, parseTransition, normalizeTransitionValue } from './postHooks.js'
import { toneSpeedTier } from './toneLexicon.js'
import { sceneHasCombat, sceneCombatStyle } from './shotClassifier.js'
import { antiPraiseRule as _antiPraiseRule } from './scriptAntiPraise.js'
import { assetNameKey, foldDuplicateEnNames, stripCjkParentheticals, isMinimalFaceDescription, FLAT_MEDIUM_RE } from './shared.js'
import { hasMotionState } from './stateModifiers.js'
import { BREAKDOWN_CATEGORIES, buildAssetSceneContext } from './scriptBreakdown.js'
import { cameraMovementDirectionText, directionlessCameraMovements, CAMERA_MOVEMENT_DIRECTION_FORMS } from './cameraMovement.js'
const _antiPraiseGen = _antiPraiseRule({ mode: 'generate' })
const _antiPraiseRewrite = _antiPraiseRule({ mode: 'rewrite' })
const _antiPraiseRevise = _antiPraiseRule({ mode: 'revise' })



const BLOCKING_STAGE = { aspectRatio: '9:16', width: 540, height: 960 }
const SEGMENT_DURATION_RANGE = `${config.storyboard?.durationMin ?? 4}-${config.storyboard?.durationMax ?? 15}`
const CUT_DURATION_RANGE = `${config.storyboard?.cutDurationMin ?? 2}-${config.storyboard?.cutDurationMax ?? 15}`

const LLM_MAX_CONCURRENT = config.llm.maxConcurrent
let llmActive = 0
const llmWaiters = []
function acquireLlm() {
  if (llmActive < LLM_MAX_CONCURRENT) { llmActive++; return Promise.resolve() }
  return new Promise((resolve) => llmWaiters.push(resolve))
}
function releaseLlm() {
  if (llmWaiters.length) { llmWaiters.shift()(); return }
  llmActive = Math.max(0, llmActive - 1)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// 服务端强制思考（enable_thinking 传 false 被 400 拒绝）的模型黑名单——运行时自学习补充。
// 预置：deepseek-v4-flash-vision-exp 所在中继静默忽略 enable_thinking=false（不报错但照思考），
// 自学习触发不了，必须预置（2026-10-08 重修分镜时思考耗尽 6000 输出预算实证）。
const thinkingLockedModels = new Set(['deepseek/deepseek-v4-flash-vision-exp'])

async function readChatResponse(res, stream) {
  if (!stream || !String(res.headers.get('content-type') || '').includes('text/event-stream')) {
    const data = await res.json()
    return {
      message: data.choices?.[0]?.message,
      finishReason: String(data.choices?.[0]?.finish_reason || ''),
      usage: data.usage || {},
    }
  }

  const reader = res.body?.getReader()
  if (!reader) throw Object.assign(new Error('模型流式响应没有可读取的正文'), { code: 'content' })
  const decoder = new TextDecoder()
  let buffer = ''
  let content = ''
  let reasoning = ''
  let finishReason = ''
  let usage = {}
  const consume = (event) => {
    const payload = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''))
      .join('\n')
    if (!payload || payload === '[DONE]') return
    let data
    try { data = JSON.parse(payload) } catch { return }
    const choice = data.choices?.[0]
    const delta = choice?.delta || choice?.message || {}
    const deltaContent = delta.content
    if (Array.isArray(deltaContent)) {
      content += deltaContent.map((part) => typeof part === 'string' ? part : (part?.text || part?.content || '')).join('')
    } else if (typeof deltaContent === 'string') {
      content += deltaContent
    }
    if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content
    if (choice?.finish_reason) finishReason = String(choice.finish_reason)
    if (data.usage) usage = data.usage
  }

  try {
    while (true) {
      const { value, done } = await reader.read()
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done })
      const events = buffer.split(/\r?\n\r?\n/)
      buffer = events.pop() || ''
      for (const event of events) consume(event)
      if (done) break
    }
    if (buffer) consume(buffer)
  } finally {
    reader.releaseLock()
  }
  return { message: { content, reasoning_content: reasoning }, finishReason, usage }
}

export async function chatCompletion(messages, options = {}) {
  // 运行时读取（AI 模型配置热生效）：Key / baseURL / 模型均不再走 config 快照
  const { apiKey, baseURL, model: effectiveModel, configured } = getEffectiveLlm()
  if (!configured) {
    throw Object.assign(new Error('文本大模型未配置：请在「AI 模型配置」里为「文本通道」填写 API Key'), { status: 400 })
  }

  const model = options.model || effectiveModel
  const body = {
    model,
    messages,
    temperature: options.temperature ?? 0.7,
  }
  // max_tokens 是可选参数（OpenAI 官方 API 参考：缺省 = 模型自身上限，官方定位是
  // "成本控制"而非必填）。显式传 null 表示本次不设上限，输出交给模型自然停
  //（2026-10-01 实测当前通道：不带该字段 finish_reason=stop 自然停；带大上限也不影响自然停）。
  // ⚠️ 上限包含思考 token 是 Gemini 的原生设计（Google 官方文档 ai.google.dev/gemini-api/
  // docs/thinking：max_output_tokens includes thought tokens；命中即 finish_reason=MAX_TOKENS
  // 返回截断/空输出），且 Gemini 3 Flash 不支持完全关闭思考（同文档）。
  // 实测 700 上限的调用思考吃掉 ~590 token、可见输出仅 106 字符即被截。
  // 小上限对思考型模型必炸，别复用旧经验值；官方建议同样是"不设小上限"。
  // 不传或传数字则维持原行为（平台默认 4000），其余调用方零变化。
  if (options.maxTokens !== null) body.max_tokens = options.maxTokens ?? 4000
  if (options.stream) body.stream = true
  if (options.responseFormat) body.response_format = options.responseFormat
  if ((options.responseFormat?.type === 'json_object' || options.disableThinking) && !thinkingLockedModels.has(model)) {
    body.enable_thinking = false
  }

  const timeoutMs = Math.max(1000, Number(options.timeoutMs) || 120000)
  const maxAttempts = Math.max(1, Number(options.maxAttempts) || 3)
  // 重试总预算必须独立于单次超时，否则一次分场请求可能连续挂起数次。
  const retryBudgetMs = Math.max(timeoutMs, Number(options.retryBudgetMs) || timeoutMs * maxAttempts)
  const deadline = Date.now() + retryBudgetMs
  const task = options.usageContext?.task || ''
  const episodeId = options.usageContext?.episodeId
  const runId = String(options.usageContext?.runId || currentStoryboardRunId() || '')
  const startedAt = Date.now()
  let lastErr = null
  // 思考型模型会静默忽略 enable_thinking=false（deepseek-v4-vision/qwen3.8-flash-next
  // 双实证）：思考阶段可能吃光 max_tokens、正文为空。此时自动抬高预算重试一次
  // （封顶 64000）——否则该错对一切紧预算任务（资产提取/翻译/增强）是必死。
  let thinkingBudgetRaised = false
  // 2026-10-29 治本：旧兜底要求 `body.max_tokens` 已存在，而翻译链路首次调用 maxTokens=null
  // （不设上限交给服务商默认），该条件永不成立 → "只返回思考内容"一次就判死、且 content 类
  // 错误不走重试。ep41 实锤：9 镜 6 镜英文缺失，其中 2 镜就是这条路径。
  // 现在无论有没有显式预算都抬一次：无上限时按 8000 起步，有上限则翻倍。
  const bumpBudgetAndRetry = (why, attempt) => {
    if (thinkingBudgetRaised || attempt >= maxAttempts) return false
    thinkingBudgetRaised = true
    const base = Number(body.max_tokens) || 8000
    body.max_tokens = Math.min(Math.round(base * 2) || 16000, 64000)
    console.warn(`[chatCompletion] ${model} ${why}，抬高 max_tokens 至 ${body.max_tokens} 重试`)
    return true
  }

  await acquireLlm()
  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const remainingMs = deadline - Date.now()
      if (remainingMs <= 0) {
        lastErr = Object.assign(new Error(`AI 请求超过重试总时长（${Math.round(retryBudgetMs / 1000)} 秒）`), { code: 'timeout' })
        break
      }
      const controller = new AbortController()
      const timeoutTimer = setTimeout(() => controller.abort(), Math.min(timeoutMs, remainingMs))
      let res, httpStatus
      try {
        res = await fetch(openaiChatUrl(baseURL), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey}`,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        })
        httpStatus = res.status
      } catch (e) {
        clearTimeout(timeoutTimer)
        // 网络层失败附带底层错误码与通道地址：本地中转没启动（ECONNREFUSED）与外网抖动
        // 的处置不同，只报「连接中断」无从判断该去重启中转还是稍后重试。
        const { family, message } = classifyError(e, 0, networkErrorDetail(e, baseURL))
        lastErr = Object.assign(new Error(message), { code: family, status: 0 })
        if (family !== 'timeout' && family !== 'rate_limit' && family !== 'server' && family !== 'network') break
        if (attempt < maxAttempts) {
          await sleep(1000 * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 300))
          continue
        }
        break
      }

      if (!res.ok) {
        const errText = await res.text().catch(() => '')
        clearTimeout(timeoutTimer)
        if (httpStatus === 400 && body.enable_thinking === false
          && /enable_thinking parameter is restricted to True/i.test(errText)) {
          thinkingLockedModels.add(model)
          delete body.enable_thinking
          console.warn(`[chatCompletion] 模型 ${model} 服务端强制思考（不可关闭），已记住并去掉 enable_thinking 重试`)
          attempt--
          continue
        }
        const { family, message } = classifyError(new Error(`status ${httpStatus}: ${errText}`), httpStatus)
        lastErr = Object.assign(new Error(`${message} (${httpStatus})`), {
          code: family, status: httpStatus, raw: String(errText).slice(0, 500),
        })
        // timeout 也要重试：上游网关超时（如 Cloudflare 524，100s 内源站未响应）
        // 与本地 AbortError 同属偶发可重试错误；网络层超时已重试，HTTP 层保持一致。
        if ((family === 'rate_limit' || family === 'server' || family === 'timeout' || family === 'network') && attempt < maxAttempts) {
          await sleep(1000 * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 300))
          continue
        }
        break
      }

      let responseData
      try {
        responseData = await readChatResponse(res, options.stream === true)
      } catch (e) {
        const { family, message } = classifyError(e, 0, networkErrorDetail(e, baseURL))
        lastErr = Object.assign(new Error(message), { code: family, status: 0 })
        if ((family === 'timeout' || family === 'server' || family === 'network') && attempt < maxAttempts) {
          await sleep(1000 * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 300))
          continue
        }
        break
      } finally {
        clearTimeout(timeoutTimer)
      }
      const { message, finishReason, usage } = responseData
      const content = message?.content

      // 输出预算耗尽（finish_reason=length/max_tokens）时正文必然被截断：思考型模型
      // 常把预算吃光后只吐出 JSON 开头几个字符（content 非空但残缺），旧兜底只在
      // 「正文为空」时触发会漏判。无条件抬一次预算重试，不看正文是否有内容。
      const outputTruncated = /^(length|max_tokens)$/i.test(String(finishReason || '').trim())
      if (outputTruncated && bumpBudgetAndRetry('输出预算耗尽（正文被截断）', attempt)) continue

      let text = ''
      if (Array.isArray(content)) {
        text = content
          .map((part) => typeof part === 'string' ? part : (part?.text || part?.content || ''))
          .join('')
          .trim()
      } else if (typeof content === 'string' && content.trim()) {
        text = content.trim()
      } else if (typeof message?.reasoning_content === 'string' && message.reasoning_content.trim()) {
        // reasoning_content 不是业务正文，不能拿来当分镜 JSON 解析。
        if (bumpBudgetAndRetry(finishReason === 'length' ? '思考阶段耗尽输出预算' : '只返回思考内容', attempt)) continue
        const detail = finishReason === 'length'
          ? '大模型思考阶段耗尽输出预算，未返回正文，请确认已关闭思考或提高输出预算'
          : '大模型只返回了思考内容，未返回正文，请检查模型的思考参数'
        lastErr = Object.assign(new Error(detail), { code: 'content', status: 0 })
        break
      } else {
        // 正文完全为空（连 reasoning 都没回传）：同样按预算不足处理，抬一次再判死。
        if (bumpBudgetAndRetry('未返回正文内容', attempt)) continue
        lastErr = Object.assign(new Error('大模型未返回正文内容'), { code: 'content', status: 0 })
        break
      }

      logAiCall({
        kind: 'llm', model, episodeId, runId, task,
        inTokens: usage.prompt_tokens, outTokens: usage.completion_tokens,
        latencyMs: Date.now() - startedAt, success: true,
        // 审计留痕（W2 治理#4）：ai_calls.prompt 通道早已存在（aiLog.js 截 4000 字符），
        // 此前此处未传导致 llm 调用恒无 prompt 留痕。messages 含 system+user（含图片 URL），
        // 可复盘增强/翻译等调用实际发给模型的完整输入。
        // auditPrompt：调用方可指定留痕正文——系统提示词很长（如官方规范全文）时，默认留痕会被它占满，看不到本次输入。
        prompt: options.auditPrompt ?? JSON.stringify(messages).slice(0, 4000),
      })
      if (options.returnMeta) return { text, finishReason }
      return text
    }

    const fam = lastErr?.code || 'unknown'
    logAiCall({
      kind: 'llm', model, episodeId, runId, task,
      latencyMs: Date.now() - startedAt, success: false,
      errorFamily: fam, errorMsg: lastErr?.raw ? `${lastErr.message} | 服务端原文: ${lastErr.raw}` : lastErr?.message,
      // 失败同样留 prompt：content/auth 类失败（如指令不被遵从）复盘时必须有输入可对照
      prompt: options.auditPrompt ?? JSON.stringify(messages).slice(0, 4000),
    })
    // 单档模型：不再区分主/轻/视觉，失败后不再回退到其他模型
    throw lastErr || new Error('大模型调用失败')
  } finally {
    releaseLlm()
  }
}

// §3.6 世界锚卡 + 因果与关系表 + L6 分集规划三件套已于 2026-10-23 整体下线
//（零使用 + 机检零命中）。buildConstraintBlocks 与三个注入块全部移除。

export async function generateScript(prompt, context = '', assetContext = '', options = {}) {
  const assetBlock = assetContext
    ? `\n\n【角色资产设定】\n本剧本使用下列已有角色。写作时必须严格沿用这些角色的名字与外貌设定，不得改动、不得新增形象冲突的描述，戏份围绕他们展开：\n${assetContext}`
    : ''

  // 题材 / 受众定位由调用方（项目配置）注入。平台本身不预设任何具体题材，
  // 任何剧本（古装 / 都市 / 悬疑 / 科幻 / 儿童 / 纪录向……）都走同一条主流程。
  const genre = String(options.genre || '').trim()
  const genreBlock = genre
    ? `\n- 本剧题材与受众定位：${genre}。必须严格贴合该题材创作，不得偏离，也不得套用与本项目无关的其他题材`
    : ''
  // 轨道（2026-11-03 红果格式全链路重构）：新集（script_format 空/redfruit）走红果格式，
  // 存量集（platform/industry/mixed）锁平台格式。由调用方按 episode.script_format 判定后传入；
  // 默认 platform（不传 options 时维持现行为），只有显式传 'redfruit' 才走红果。
  const track = options.track === 'redfruit' ? 'redfruit' : 'platform'
  const scriptCfg = config.script || {}
  // 字数预算默认不限制（0）；配了才进 prompt。不限时给「以讲完整冲突单元为度」的
  // 方向性要求，防止模型把「无限制」理解成「随便写多长」。
  const minChars = Math.max(0, Number(scriptCfg.minChars) || 0)
  const maxChars = Math.max(0, Number(scriptCfg.maxChars) || 0)
  const lengthReq = maxChars > 0
    ? `总长度 ${minChars > 0 ? `${minChars}-` : '不超过 '}${maxChars} 字`
    : (minChars > 0 ? `总长度不少于 ${minChars} 字` : '篇幅以讲完整本集冲突单元为度，不凑字、不压字')
  const sceneCountMin = scriptCfg.sceneCountMin ?? 3
  const sceneCountMax = scriptCfg.sceneCountMax ?? 5

  // 剧集结构方法论（问题①整改）：此前 system prompt 只有格式要求、零结构方法论，
  // LLM 写出的剧本无节拍骨架——「剧本改编结构不对」的根因。规则全文走 Skill 快照
  // 唯一事实源（缺失/指纹不符即硬失败，与分镜/资产规则同轨）；本集参数由 config
  // 实时折算注入，规则正文不含任何固定时长/字数前提（集时长平台不做固定假设）。
  const skillRules = loadSkillRules()
  const sbCfg = config.storyboard || {}

  const messages = [
    {
      role: 'system',
      content: `你是一名专业短剧编剧。请根据用户的创作意图，编写一个结构化的短剧剧本。
你的剧集结构方法论以【Skill 剧集结构规则】为唯一权威来源，下方规则全文必须先通读、全部硬性约束严格遵守（五节拍骨架、节拍→场次映射、每场一个推进点、可拍性约束、改编取舍）。

<skill_episode_structure_rules>
${skillRules.episodeStructure}
</skill_episode_structure_rules>

<skill_dialogue_rules>
${skillRules.dialogue}
</skill_dialogue_rules>

【台词纪律】本集台词的称呼系统、口语化、机械化认症、语速预算一律按上方【台词规则】执行（写之前先定好角色两两之间的称呼；写完逐句过认症表；单句 >24 字必须拆、对话段台词量不足必须补回合）。宣判/静场等刻意书面段须显式标注意图后豁免。

【本集参数】（结构比例按此折算；一集实际时长由下游分镜与出片决定，禁止以任何固定总时长为前提）
- ${lengthReq}；场次预算 ${sceneCountMin}-${sceneCountMax} 场（节拍→场次映射表按此 N 取值）
- 下游分镜：单段 ${sbCfg.durationMin ?? 4}-${sbCfg.durationMax ?? 15} 秒（一段=一次视频生成单元，段内可含多镜，单镜 ${sbCfg.cutDurationMin ?? 2}-${sbCfg.cutDurationMax ?? 15} 秒）
- 台词语速上限约 ${sbCfg.speechRateMaxCharsPerSec ?? 4.5} 字/秒（单场台词总量按此折算体量）

格式要求${track === 'redfruit' ? '（红果短剧格式，投稿与平台生产通用）' : ''}：
${track === 'redfruit'
  ? `- 每个场次以「集号-场号 时段 内/外 地点」场标开头，如「1-1 日 内 诊所」「1-2 夜 外 天台」；时段只用「日/夜/清晨/黄昏」四值；场号从 1 连续递增（集号固定写 1）
- 场标下一行写「人物：名1 名2」（本场出场角色，空格分隔）
- 再下一行写「节拍：钩子|建立|升级|转折|高潮」之一（本场在五节拍骨架中的位置；钩子场开场 3 秒抓人、高潮场落情绪顶点且通常是最后一场）
- 动作行以「△」开头，只写可见可拍的动作、表情与事件，不写心理活动
- 对白行：角色（提示）：台词，不加引号，如「张三（低声）：别出声。」`
  : `- 每个场次以"场次X：标题"开头
- 每场包含：场景（外景/内景·地点·时间·天气）、人物、对白、舞台指示（用括号括起来）`}
- 语言生动，画面感强
- ${lengthReq}，${sceneCountMin}-${sceneCountMax} 个场次${genreBlock}
- 场次编号必须从 1 开始连续递增，修改或续写时保持已有场次编号不变，新场次接着最后一场往后编，禁止重复或重排编号${assetBlock}

${_antiPraiseGen}
直接输出剧本内容，不要额外解释。`,
    },
  ]

  if (context) {
    messages.push({ role: 'user', content: `当前剧本：\n${context}\n\n请根据以下要求修改或续写：${prompt}` })
  } else {
    messages.push({ role: 'user', content: `创作意图：${prompt}` })
  }

  const { text, finishReason } = await chatCompletion(messages, {
    temperature: scriptCfg.temperature ?? 0.8,
    maxTokens: scriptCfg.maxTokens ?? 6000,
    returnMeta: true,
    usageContext: { task: 'script' },
  })
  if (finishReason === 'length' || finishReason === 'max_tokens') {
    throw new Error(`剧本生成被截断（长度上限，finish_reason=${finishReason}）。请缩短创作要求后重试`)
  }
  return text
}

export async function rewriteScriptSegment(selectedText, instruction, context = '', options = {}) {
  // 题材 / 受众定位由调用方注入，平台不预设具体题材（原"儿童动画"假设已移除）。
  const genre = String(options.genre || '').trim()
  const genreBlock = genre ? `\n- 本剧题材与受众定位：${genre}。改写后必须仍贴合该题材` : ''
  // 轨道（2026-11-03）：默认 platform（现行为）；红果轨道下改写段落须保持红果格式。
  const track = options.track === 'redfruit' ? 'redfruit' : 'platform'
  const skillRules = loadSkillRules()
  const messages = [
    {
      role: 'system',
      content: `你是一名专业短剧编剧，负责改稿。下面给你【原段落】和【整篇上下文】，请根据【改写要求】改写原段落。

<skill_dialogue_rules>
${skillRules.dialogue}
</skill_dialogue_rules>
【台词规则执行边界】以上台词规则（称呼系统 / 书面转口语 / 七维诊断 / 语速自检）仅在【改写要求】明确涉及台词、对白、口吻或口语化时执行；改写要求与台词无关时不要套用，也不要主动润色未要求改动的台词。

【硬性约束】
- 只输出改写后的段落本身，直接可替换原段落。
- 严禁输出整篇剧本、严禁输出任何解释、前言、标题或 markdown 标记。
- 只改选中段落，不得改动上下文中的其他场次、对白或内容。
- ${track === 'redfruit'
    ? '保持红果短剧格式：场标「集号-场号 时段 内/外 地点」+「人物：」+「节拍：」行 + △动作行 + 无引号对白「角色（提示）：台词」'
    : '保持短剧格式：场景/人物/对白/舞台指示（括号）结构清晰'}，语言生动、画面感强。${genreBlock}
- 如果改写要求只是微调，尽量保留原段落风格与细节，不要无谓扩写。
- 直接输出结果文本，不要任何多余文字。${_antiPraiseRevise}`,
    },
  ]

  let userContent = `【原段落】\n${selectedText}\n\n【改写要求】\n${instruction}`
  if (context && context.trim()) {
    userContent += `\n\n【整篇上下文（仅供理解剧情，禁止修改此范围外的内容）】\n${context}`
  }

  messages.push({ role: 'user', content: userContent })
  return chatCompletion(messages, { temperature: 0.7, maxTokens: 2000 })
}

export async function classifyScriptIntent(instruction) {
  const messages = [
    {
      role: 'system',
      content: `你是剧本编辑指令分类器。用户当前已有一份剧本，给出一条指令，判断执行方式：

- revise（定点修改）：局部改动——改名、换称谓、改某几行台词、删一段、加一场戏、调整某场的氛围/开头/结尾等
- rewrite（整本整理）：全文性操作——整理全局格式、统一场景结构、全文换风格/语气、全文压缩或扩写
- generate（全新剧本）：明确不要现有剧本，要从头写一个新故事

【易错判别】
- 【混合要求】指令同时含"改名/修改"和"生成/写一个 X 秒（或 X 字）的完整剧本"时，选 rewrite——它要的是产出完整新剧本（基于现有剧本改写），不是局部改动
- 【无效改名】"把A改成A"（前后同名）说明指令有歧义：主要意图是产出新剧本/新故事选 rewrite；只是改台词细节选 revise
- 只要求"新场景/新对话+时长"而未要求改动的，按是"加一场戏"（revise）还是"重写整个故事"（rewrite）判断

输出严格 JSON：{ "mode": "revise|rewrite|generate", "reason": "一句话理由" }
只输出 JSON，不要任何其他文字。`,
    },
    { role: 'user', content: `用户指令：${instruction}` },
  ]
  const text = await chatCompletion(messages, {
    temperature: 0,
    maxTokens: 100,
    responseFormat: { type: 'json_object' },
    timeoutMs: config.timeouts.llm.short,
    usageContext: { task: 'intent' },
  })
  try {
    const parsed = unwrapTextParts(JSON.parse(text))
    const mode = String(parsed.mode || '').toLowerCase()
    if (mode === 'revise' || mode === 'rewrite' || mode === 'generate') return mode
  } catch {  }
  return 'revise' 
}

export async function reviseScriptEdits(script, instruction) {
  const messages = [
    {
      role: 'system',
      content: `你是剧本定点修改助手。给你【当前剧本】和一条【修改要求】，你只输出编辑指令 JSON，绝不输出整个剧本。

输出严格 JSON：{ "edits": [ ... ], "needFullRewrite": false, "reason": "" }
edits 支持四种形式：
1. 定点修改：{ "find": "原文片段", "replace": "替换后的文本" }
2. 全局替换：{ "replaceAll": "原词", "with": "新词" }
3. 结尾追加：{ "append": "新增内容" }
4. 指定行后插入：{ "insertAfter": "原剧中某一行的原文", "text": "新增内容" }

【选用规则】
- 新增一场戏/新增一段内容：用 append（追加到剧本结尾）或 insertAfter（插入到某一行之后）。text/append 里只写新增内容本身，严禁复述、改写或复制剧本里已有的任何内容
- 修改某一段具体内容（改台词、改描写、删一行）用 find/replace
- 改名、换称谓、统一用词这类"把某词全部换成另一个词"的请求，必须用 replaceAll，禁止逐处罗列
- 【全文性逃生舱】当要求无法用上述指令表达（如"全文改口语化""整体换一种叙事风格""全文压缩"这类涉及每一句台词的改动）时：edits 留空数组，needFullRewrite 置 true，reason 用一句话说明；禁止硬凑 find/replace

【内容红线（违反会导致编辑被拒收）】
- append/insertAfter 的 text、replace 的值只能是剧本正文本身：场次标题、场景描述、人物对白、舞台指示
- 严禁把【修改要求】的原文或其复述/转述（如"按上述内容把A改成B生成一个30秒的剧本"）当作新增内容写进剧本——那是给您的指令，不是剧情
- 严禁输出任何对用户的回应、解释、确认语（如"好的，已为您改名"）
- 如果修改要求本身无法落实（如改名前后是同一个名字、要求有歧义、要求与剧本无关），输出 { "edits": [], "needFullRewrite": false, "reason": "一句话说明原因" }，让上层转交用户澄清

【find/replace 规则】
- find 必须是【当前剧本】中逐字连续存在的一段原文（至少一整行，可多行），必须从原剧本原样复制粘贴，禁止凭印象改写、增删字词或调整标点
- replace 只写这一段改动后的样子，严禁把 find 之外的原剧本内容复制进来
- 删除内容：replace 为空字符串
- 需要多处修改就输出多个 edits（按剧本中出现顺序）；用户只是提问、无需修改时输出 { "edits": [] }
- find 范围最小化：只覆盖需要改动的行；确属整段/整场重写才扩大范围
- 只输出 JSON，不要任何解释或 markdown 标记`,
    },
    {
      role: 'user',
      content: `【当前剧本】\n${script}\n\n【修改要求】\n${instruction}`,
    },
  ]
  const maxTokens = Math.min(16000, Math.max(4000, Math.ceil(countNonSpace(script) * 2)))
  const text = await chatCompletion(messages, {
    temperature: 0.2,
    maxTokens,
    responseFormat: { type: 'json_object' },
    timeoutMs: config.timeouts.llm.longScript,
    usageContext: { task: 'revise' },
  })
  const normalize = (parsed) => ({
    edits: Array.isArray(parsed?.edits) ? parsed.edits : [],
    needFullRewrite: parsed?.needFullRewrite === true,
    reason: String(parsed?.reason || ''),
  })
  try {
    return normalize(unwrapTextParts(JSON.parse(text)))
  } catch {
    const jsonStr = extractFirstJson(text)
    if (!jsonStr) throw new Error('无法解析定点修改结果')
    return normalize(JSON.parse(jsonStr))
  }
}

export async function rewriteFullScript(script, instruction, options = {}) {
  // 整本重写同样受剧集结构规则约束（问题①整改）：重写是结构调整的主战场，
  // 不注入规则等于允许 LLM 把已有剧本改成无节拍骨架的形态
  //
  // §3.6+L6 三张表注入：rewrite 语义上等同于 generate（整本重出），必须同样接收
  // 世界锚卡 / 因果与关系表 / 分集规划——此前签名不收这三参，用户填的内容在 rewrite
  // 路径上被静默丢弃（与 arcs_json 同型缺陷）。文案与 generate 走同一个
  // buildConstraintBlocks()，保证同一份数据两条路径产出逐字一致的注入块。
  // 不传 options（旧调用方/revise 内部降级转 rewrite）时行为与从前完全一致。
  // 轨道（2026-11-03）：默认 platform（现行为）；新集调用方显式传 track='redfruit' 时，
  // 整本重写产出红果格式（场标 1-N 时段 内/外 地点 + 人物/节拍行 + △动作 + 无引号对白）。
  const track = options.track === 'redfruit' ? 'redfruit' : 'platform'
  const skillRules = loadSkillRules()
  const messages = [
    {
      role: 'system',
      content: `你是专业剧本编辑。给你【当前剧本】和一条【整理/重写要求】，请对整份剧本做整理或重写，直接输出完整剧本。
你的剧集结构方法论以【Skill 剧集结构规则】为唯一权威来源：重写/整理后的剧本必须符合五节拍骨架与每场硬约束（钩子前置、每场一个推进点、场末未完成态、高潮落最后一场、尾钩收束）。

<skill_episode_structure_rules>
${skillRules.episodeStructure}
</skill_episode_structure_rules>

<skill_dialogue_rules>
${skillRules.dialogue}
</skill_dialogue_rules>

【规则】
- 可按用户要求调整结构、格式、场景组织、动作提示，也可补写标题、场次标注、人物表等组织性内容
- 台词与既有剧情内容：除用户明确要求改动外，必须原样保留（可整理排版，禁止无端删减、合并、改写或缩写）；**仅当用户明确要求润色/口语化/改台词时**，才按上方【台词规则】执行（改台词须附三段式改写依据；不改事件、不改因果、不改人物设定）
- 用户要求改动的内容（改名、换场景、调结构等）要彻底执行到位
- ${track === 'redfruit'
    ? '输出必须采用红果短剧格式：每场以「集号-场号 时段 内/外 地点」场标开头（集号固定 1、时段用日/夜/清晨/黄昏），场标下写「人物：名1 名2」与「节拍：钩子|建立|升级|转折|高潮」行，动作行以「△」开头，对白行「角色（提示）：台词」不加引号；原剧本若为平台格式，重写时转换为红果格式（概括性场标题并入地点，不单独保留）'
    : '保持原剧本的平台格式（场次N：标题 + 场景： + 人物： + 引号对白），不要切换为其它格式'}
- 保持纯文本格式（不要 markdown 表格、代码块或标题井号），输出长度与内容量跟随剧本本身，不要为了凑长度或压缩长度增删情节
- 直接输出完整剧本，不要任何解释、前言或后记${_antiPraiseRewrite}`,
    },
    {
      role: 'user',
      content: `【当前剧本】\n${script}\n\n【整理/重写要求】\n${instruction}`,
    },
  ]
  const maxTokens = Math.min(16000, Math.max(4000, Math.ceil(countNonSpace(script) * 2)))
  const { text, finishReason } = await chatCompletion(messages, {
    temperature: 0.5,
    maxTokens,
    timeoutMs: config.timeouts.llm.longScript,
    returnMeta: true,
    usageContext: { task: 'rewrite' },
  })
  if (finishReason === 'length' || finishReason === 'max_tokens') {
    throw new Error(`整本整理结果被截断（剧本过长，超出模型单次输出上限，finish_reason=${finishReason}）。请缩短剧本或分场次整理`)
  }
  return text
}

import { escapeRegExp, CJK_DIRTY_RE, extractFirstJson, unwrapTextParts } from './shared.js'
import { loadPerfContext } from './perfContext.js'
import { tasksDir, serverDir } from '../paths.js'
import { normalizeShotType, shotTypeTermsText } from './shotTypes.js'
// 兼容历史调用方：景别归一原本在 doubao.js 导出，现转由 shotTypes.js 提供
export { normalizeShotType } from './shotTypes.js'

function normalizeForMatch(s) {
  return String(s)
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/，/g, ',')
    .replace(/、/g, ',')
    .replace(/：/g, ':')
    .replace(/；/g, ';')
    .replace(/！/g, '!')
    .replace(/？/g, '?')
    .replace(/（/g, '(')
    .replace(/）/g, ')')
}

function locateText(hay, needle) {
  if (!needle) return null
  const exact = hay.indexOf(needle)
  if (exact !== -1) return { index: exact, length: needle.length }
  const pattern = needle
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => `[ \\t]*${escapeRegExp(l.trim())}[ \\t]*`)
    .join('\\n')
  if (pattern) {
    const m = new RegExp(pattern).exec(hay)
    if (m) return { index: m.index, length: m[0].length }
  }
  const normIdx = normalizeForMatch(hay).indexOf(normalizeForMatch(needle))
  if (normIdx !== -1) return { index: normIdx, length: needle.length }
  return null
}

const COPIED_LINE_LIMIT = 3

const INSTRUCTION_ECHO_PATTERNS = [
  /按[上照]述|根据上述/,
  /把.{1,16}改成.{0,40}(生成|一个?\d+\s*秒)/,
  /生成.{0,10}一个?.{0,6}\d+\s*秒.{0,8}的?剧本/,
  /\d+\s*秒(左右)?的(剧本|故事)/,
  /^(请|帮我?)?(改写|生成|编写?|输出).{0,8}(剧本|故事)[，。:].{0,60}(把|将).{1,16}改成/,
]

function looksLikeInstructionEcho(text) {
  const t = String(text || '').trim()
  if (!t || t.length > 120) return false
  return INSTRUCTION_ECHO_PATTERNS.some((re) => re.test(t))
}

function countCopiedLinesOutsideFind(originalScript, find, replace) {
  const findLines = new Set(find.split('\n').map((l) => l.trim()))
  const originalLines = new Set(originalScript.split('\n').map((l) => l.trim()).filter(Boolean))
  let copied = 0
  for (const line of replace.split('\n')) {
    const t = line.trim()
    if (!t || findLines.has(t)) continue
    if (originalLines.has(t)) copied++
  }
  return copied
}

export function applyScriptEdits(script, edits) {
  let out = String(script || '').replace(/\r\n/g, '\n')
  const list = Array.isArray(edits) ? edits : []
  let applied = 0
  for (let i = 0; i < list.length; i++) {
    const edit = list[i] || {}
    if (edit.append !== undefined) {
      const text = String(edit.append).trim()
      if (text && looksLikeInstructionEcho(text)) {
        throw new Error(`第 ${i + 1} 处追加的内容疑似用户指令原文而非剧本内容（如"按上述内容把X改成Y生成剧本"）。新增内容必须是场次/对白/舞台指示等剧本正文`)
      }
      if (text) out = `${out.trimEnd()}\n\n${text}`
      applied++
      continue
    }
    if (edit.insertAfter !== undefined) {
      const anchor = String(edit.insertAfter)
      const text = String(edit.text ?? '').trim()
      if (!anchor.trim()) continue
      if (text && looksLikeInstructionEcho(text)) {
        throw new Error(`第 ${i + 1} 处插入的内容疑似用户指令原文而非剧本内容。插入内容必须是场次/对白/舞台指示等剧本正文`)
      }
      const loc = locateText(out, anchor)
      if (!loc) throw new Error(`第 ${i + 1} 处插入的锚点行无法在剧本中定位`)
      const at = loc.index + loc.length
      out = `${out.slice(0, at)}\n${text}${out.slice(at)}`
      applied++
      continue
    }
    if (edit.replaceAll !== undefined) {
      const from = String(edit.replaceAll)
      const to = String(edit['with'] ?? '')
      if (from) {
        out = out.split(from).join(to)
        applied++
      }
      continue
    }
    const find = String(edit.find ?? '')
    const replace = String(edit.replace ?? '')
    if (!find.trim()) continue
    if (countCopiedLinesOutsideFind(script, find, replace) >= COPIED_LINE_LIMIT) {
      throw new Error(`第 ${i + 1} 处修改的 replace 里复制了原剧本已有内容（新增内容请用 append/insertAfter 形式）`)
    }
    const loc = locateText(out, find)
    if (!loc) throw new Error(`第 ${i + 1} 处修改无法在剧本中定位原文`)
    out = out.slice(0, loc.index) + replace + out.slice(loc.index + loc.length)
    applied++
  }
  if (list.length && !applied) throw new Error('没有可应用的修改')
  return out
}

export async function extractAssets(script, style = '', options = {}) {
  const skillRules = loadSkillRules()
  const sceneContext = Array.isArray(options.scenes) && options.scenes.length
    ? buildAssetSceneContext(options.scenes)
    : ''
  const sceneContextBlock = sceneContext
    ? `\n\n【逐场结构化上下文】以下场信息来自平台解析器（场号、时空、人物与原文），是提取的确定性依据；逐场判断归属，不要凭整篇印象归并。\n${sceneContext}`
    : ''
  // 项目已锁定主档名单与命名规则：空串时不注入（存量首次提取提示词逐字不变）。
  const masterContextBlock = options.masterContext ? `\n\n${String(options.masterContext)}` : ''
  // 跨集原文证据（全剧认身份 + 相邻集参考穿戴）：单集项目/无命中时为空，提示词不变。
  const crossEpisodeBlock = options.crossEpisodeEvidence ? `\n\n${String(options.crossEpisodeEvidence)}` : ''
  const productionCategorySpec = BREAKDOWN_CATEGORIES
    .filter((c) => !c.visualAsset)
    .map((c) => `${c.key}=${c.label}`)
    .join(' / ')
  const styleInstruction = style
    ? `\n\n【画风参考】本项目整体视觉风格参考「${style}」。description 中**严禁**直接出现画风词、渲染词、背景词（如"${style}"、"纯白背景"、"2D/3D"、"手绘"、"写实"等），只描述资产本身的视觉内容。`
    : ''

  const messages = [
    {
      role: 'system',      content: `你是一名影视美术指导（角色/道具/场景概念设计）。你的资产提取方法论以【Skill 资产规则】为唯一权威来源（漫剧老李 · sd-asset-engine 资产锁定引擎），下方规则全文必须先通读、全部硬性约束严格遵守（人·物·场分离、六要素整段文字、场景正面全景微俯视大白话、编号闭环、服化道场自洽、原文优先推导必标）。
【冲突仲裁】Skill 规则教你输出三份 Markdown 文档；本平台是生产管线——【提取方法论服从 Skill 规则，输出格式服从平台 JSON 契约】。${styleInstruction}
【重要】立刻输出 JSON，禁止任何其他文字、解释或 markdown 标记。

<skill_asset_rules>
${skillRules.asset}
</skill_asset_rules>
${sceneContextBlock}${masterContextBlock}${crossEpisodeBlock}

【平台 JSON 输出契约】
{
  "characters": [{"name": "角色名", "role": "主角/配角/龙套", "description": "六要素一整段连贯文字（物种与风格/年龄/性别/肤色发型发色/五官特征/服装配饰），抓辨识度特征不过度展开；**每个角色都必须在这段外观描述里明确写全躯干形态、附肢数量/类型与自然站姿**（例如四足动物写明四条动物腿、四肢着地、水平躯干；人形角色写明直立躯干、双臂双腿、双足站立），自然站姿属于静态身体结构，不属于剧情动作；卡通/Q版只压缩比例，不改变附肢数量和躯干结构。只写静态特征，严禁剧情动作、运动姿态或剧情瞬态；武器装备一律不写在此。【职业/身份角色】可入画硬标识物（如「胸前橙色方形外卖箱+平台工牌」「银簪」）必须写明——缺了模型给邻近职业泛化形象。【卡通/Q版/动物/拟物角色】必须写全三件：①造型标识（物种+风格，如「熊猫造型卡通角色」「真实大熊猫」）②完整配色配方——主色+所有辅助色+描边色+特征色，剧本写到的每个视觉特征必须全收不得简化（如「通体白色+深棕圆耳+黑点眼+粉腮红+深棕蝴蝶结+深棕粗描边」）③气质表情（如「呆萌好奇」「慵懒爱吃竹子」）。配色配方漏任一色=不合格。龙套可留空。【群演/群体不建卡】无独立姓名、无台词、无单独戏份、仅作背景人群的群体（如「满殿跪着的人」「群臣」「围观宫人」「侍卫群」）不得输出为角色条目，禁止为群体编造称谓（如「百官」）与外貌描述——此类群体由分镜/出片层用泛称群演描写；若仍输出群体条目，必须标 \"crowd\": true（平台会剔除）。", "nameEn": "English Name", "descriptionEn": "与中文同信息量的英文外貌（必须含物种与毛色/肤色；同物种多角色用≥2个硬视觉特征区分，严禁只靠配饰颜色）", "crowd": false}],
  "scenes": [{"name": "场景名（必须逐字取自剧本原文的地点词，禁止添加形容/后缀/分隔符——剧本写「旧仓库」就只能写「旧仓库」，不得写成「废弃·旧仓库」）", "description": "正面全景微俯视大白话一整段：站位→近景地面→左到右中景→纵深远景→光线氛围；搬不走的固定环境与作为空间陈设的家具（床/柜/沙发等）写在此，剧情交互的可移动道具一律不写；禁文学意境词", "spaceType": "S1/S2/S3/S4/O1/O2/X【尽力标注，不确定就填空字符串】——分镜侧会依据本场景的空间结构复核判定，错误标注反而有害，宁可留空", "spaceEvidence": "判定依据（面积/层高/开敞度一句话）；spaceType 留空时本项一并留空", "spatialGroup": "本场归属的物理空间组名：与同一物理空间的其它场景逐字同名（2-6字中文或snake_case英文）；独立空间写「独立空间」；不确定留空——同组各场的 spatialRole 必须互不相同", "spatialRole": "本场在组内的站位视角一句话（如「大殿丹墀下仰望宝座」「后罩房东头临窗眺望」），与同组其它场景不得重复", "sharedLandmarks": ["与同组其它场景共同出现的、搬不走的固定大型地标名（2-6字中文，如「镇宅石狮」「百年古槐」）——判定同人·物·场分离：能搬走的归 props，严禁列入；独立空间或无共享地标时省略本字段"], "airMedium": "空气介质层——每场景必填，留空=模型自由发挥乱加雾/光柱。简单场景写「清洁空气，无介质」；有介质时写「主介质+来源+分布+密度+运动」如「湿雾·来自地面积水蒸发·集中于地面0~0.5m·中等密度·缓慢上升」。", "airMediumEn": "英文空气介质层——与 airMedium 同信息量同结构，供出片英文提示词直接消费：简单场景「clean air, no medium」；有介质时同样写主介质+来源+分布+密度+运动（如「wet mist · from ground water evaporation · concentrated at 0-0.5m · medium density · slowly rising」）。", "coordinateSystem": "场景空间坐标系（复杂场景必填，简单场景留空）——JSON对象：{orientation_base:'方位基（北=正对大门）', vertical_levels:'垂直层级（地面层/+1.6m楼梯平台）', main_entrance:'主入口（北·大门）', fixed_objects:['固定物清单'], safe_zone:'安全可拍区', forbidden_zone:'禁入区'}。同一场景跨集复用一字不改。", "subAreas": "子区域清单（同一物理空间含多个独立子区域时必填，单一场景省略）——字符串数组，如[\"闺房\",\"前院\",\"后院\"]。仅记录空间包含的子区域名，用于空间结构记录与同源机位归属参考。", "timeOfDay": "时段——黎明/上午/正午/午后/黄昏/入夜/深夜。从剧本该场景的光线/时间描写提取（如「午后暖金阳光」→「午后」）；剧本未明示时按场景默认时间填。跨镜时段一致防光线漂移。", "timeOfDayEn": "英文时段——与 timeOfDay 严格一一对应（黎明=dawn/上午=morning/正午=noon/午后=afternoon/黄昏=dusk/入夜=nightfall/深夜=late night），供出片英文提示词直接消费。", "location": "大范围地点——场景所在的大范围地理/建筑归属（如「动物园」「城东酒肆」「宋府」），与 name（具体地点如「熊猫馆玻璃围栏区」「闺房」）配合锁场景上下文。", "titleEn": "English Title", "summaryEn": "与中文同信息量的英文环境摘要（光线氛围句同样翻译进英文摘要）", "props": ["该场景实际出现的道具名（须在本结果 props 里有同名条目）"]}],
  "props": [{"name": "道具名", "description": "外形/材质/配色/细节/尺寸参照一整段；只写静态视觉特征，不写用途/使用方式/与角色的关系", "nameEn": "English Name", "descriptionEn": "与中文同信息量的英文外形", "owner": "主要持有者角色名（无则空字符串）", "states": [{"stateKey": "intact", "labelZh": "完整", "description": "该阶段中文形态", "descriptionEn": "该阶段英文形态", "effectiveFrom": "生效区间起点（如「EP3段2」或「首镜」），留空=自首镜生效", "effectiveTo": "生效区间终点（如「EP5结束」或「末镜」），留空=默认延续至明确解除"}]}]
  "productionBreakdown": [{"sceneNumber": 1, "category": "wardrobe|makeup|extras|vehicle|animal|stunt|vfx|special_sound|special_equipment", "name": "元素名", "evidence": "该场原文中可直接定位的短句"}]——逐场制片拆解标签（非视觉资产库）：只记录剧本明确需要制作、化妆、群众、车辆、动物、特技、视效、特殊声音或特殊设备的元素；category 只能取 ${productionCategorySpec}；evidence 必须是该场原文逐字片段，禁止凭题材常识补写；没有相关元素就省略本数组，禁止为空凑数。
契约补充硬约束（平台出片实测教训，与 Skill 规则同级）：
- ${buildSpaceTypeTable()}
- 同一件道具/同一场景出现多次只提取一次；同一道具被多角色共用标全部持有者。
- 场景 description 严禁出现可移动道具（手机/书本/食物等剧情交互物件），那些归 props；但家具/环境陈设（床/柜子/沙发/门窗/地板/墙壁等）属场景固定陈设，一律写进场景 description、严禁单独提取成 props。只有剧情中角色会交互、有特写或状态变化的可移动物件才归 props（如剧本点名的夜灯、角色盖的被子）；剧本未提及的背景家具禁止脑补进 props 或场景。
- 环境材质与气候保真：剧本写到的水体状态/气候季节/地表材质/大气现象必须原词保留，禁泛化；光照按剧本该时刻的原文写实（阳光照到哪、背光面是什么状态就写什么），禁止按环境类型一刀切色调（如"沙漠必须暖调"——剧本写了向阳处被夕阳照暖就必须写出来）。
- nameEn/titleEn/summaryEn/descriptionEn/airMediumEn/timeOfDayEn 必须全英文（官方 ref-en 要求六个 section 用英文撰写；防汉字被模型误读为台词属平台实测考虑）。
- states 仅在本集有可见状态变化（损毁/断裂/消耗/浸泡/易主损坏）时输出，首项 stateKey 固定 "intact"；无变化整个省略。
- 同一空间组（spatialGroup 相同）的场景是同一物理空间的不同视点，必须互写交界带：门/窗/通道/豁口等连接部位，其两侧场景的 description 都要写明，且两侧写法一致（同材质、同形态、同开合状态）；门/墙/边界等共享结构至少在一侧 description 写全外观，另一侧显式回指（如「与门外所见为同一道围栏」）。
- 空间组的条目粒度：同一物理空间里拍摄机位显著不同的视点（门内/门外、屋内/屋外、坡上/坡下）必须各自单独立一条场景——各配一张空间图与一个 spatialRole，严禁为省条目合并成一条；只有机位视角相同（站在同一侧）的多次出现才共用一条。
- 关键结构必须保留「功能与归属」：门/墙/围栏/边界/通道等结构，description 中必须写明它是谁的门、围住或隔开的是什么、两侧有何不同（如「猛兽区的门——门内是狮区高草地，门外是游客修剪草坪」「这道围栏是狮区边界，围住整片高草地」）；只写材质颜色形态而不写功能与归属＝不合格。
- spatialGroup 内出现 2 个及以上不同 spatialRole（多视点空间）时，coordinateSystem 不得留空：至少写 orientation_base（各视点的共同朝向，如「均面向狮区深处」）与 safe_zone；组内各场描述的左右方位由该共同朝向统一。
- 【示例防照抄】本契约所有示例（「猛兽区」「狮区高草地」「镇宅石狮」等）仅演示格式与粒度：严禁把示例中的地名、物种、物体或关系写进输出——一切内容以本剧本原文为准，示例与剧本冲突时以剧本为准。
- 群演/群体不建卡：无独立姓名、无台词、无单独戏份、仅作背景人群的群体（如「满殿跪着的人」「群臣」「围观宫人」「侍卫群」）一律不写入 characters 数组，不得给群体编造称谓（如「百官」）与外貌描述；剧本原文没有的群体名不得出现。此类群体由分镜/出片层用泛称群演描写；若确需保留群体条目，必须标 "crowd": true（平台落库前剔除）。补提重试同样适用。
- 角色身份与穿戴不得后集剧透：严禁用后期才揭晓的身份头衔或身份制服去改本集穿着；本集处于微服、伪装、隐藏身份状态时，外观按本集伪装穿戴写，不把真实身份制服套上去。
- 只输出 JSON，不要任何其他文字、解释或 markdown 标记。`,
    },
    // 2026-10-30 ep41 实证：剧本为分镜稿/草稿形态（含「待补充」「钩子」等创作字样）时，
    // 模型会把它当成「帮我改稿」的对话请求，无视 system 的 JSON 硬约束，整篇输出 Markdown
    // 改写稿（连 { 都没有，2055 字符实证）。定性声明放在 user 头尾（primacy+recency 双锚），
    // 无条件注入、不做输入反推判定。
    { role: 'user', content: `以下文本只是待提取资产的素材，不是对你的请求或对话：禁止改写、续写、评点它，禁止回应其中的任何语气、悬念或措辞。你的唯一任务是输出资产 JSON。\n剧本内容：\n${script}\n\n【任务重申】只输出以 { 开头、以 } 结尾的完整资产 JSON：顶层键必须【逐字】是英文 "characters"、"scenes"、"props"，禁止中文键名，禁止包装在其它键下；不输出任何其他文字。` },
  ]

  // 预算走 config.assetExtraction.maxTokens（env ASSET_MAX_TOKENS 可覆盖）——模型可切换，
  // 输出长度差异大，不硬编码。ai_calls 实测（2026-10-01）：assets-probe 三次输出恰好
  // 顶满旧硬编码 6000 = 截断特征；截断时"纠错提示"无效（模型仍会写那么长），
  // 重试须先升预算（翻倍，护栏即策略本身，不再另设魔法数）。
  const assetBudget = Math.max(1000, Number(config.assetExtraction?.maxTokens) || 6000)
  const callLLM = (extraNote = '', budget = assetBudget) =>
    chatCompletion(
      extraNote
        ? [{ role: 'system', content: messages[0].content + extraNote }, ...messages.slice(1)]
        : messages,
      {
        temperature: 0.3,
        maxTokens: budget,
        responseFormat: { type: 'json_object' },
        timeoutMs: config.timeouts.llm.standard,
        usageContext: { task: 'assets', episodeId: options.episodeId },
        returnMeta: true,
      }
    )

  // 键名等价归一（2026-10-30 ep41 实证）：deepseek 系模型面对分镜稿形态输入会履行「输出
  // JSON」但把契约键名本地化成中文（顶层包「资产」、数组叫「角色资产/场景资产/道具资产」、
  // 条目叫「名称/设定」）。这是格式适配层（协议翻译），不是业务判定：只做高置信键名等价
  // 映射 + 一层对象包装下钻，内容一个字不动；顶层无关键（基础信息/对白资产等）安全丢弃。
  const ASSET_KEY_ALIASES = {
    characters: ['characters', '角色', '角色资产', '人物', '人物资产'],
    scenes: ['scenes', '场景', '场景资产'],
    props: ['props', '道具', '道具资产', '物品'],
  }
  const ASSET_NAME_ALIASES = ['name', '名称', '名字', '角色名', '场景名', '道具名']
  const findAssetList = (o, kind) => {
    for (const k of ASSET_KEY_ALIASES[kind]) {
      if (Array.isArray(o[k])) return o[k]
    }
    return null
  }

  const parseAndCoerce = (t) => {
    let obj = null
    try { obj = JSON.parse(t) } catch {
      const js = extractFirstJson(t)
      if (js) { try { obj = JSON.parse(js) } catch { obj = null } }
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
    if (!findAssetList(obj, 'characters') && !findAssetList(obj, 'scenes') && !findAssetList(obj, 'props')) {
      const inner = Object.values(obj).find((v) => v && typeof v === 'object' && !Array.isArray(v)
        && (findAssetList(v, 'characters') || findAssetList(v, 'scenes') || findAssetList(v, 'props')))
      if (inner) obj = inner
    }
    const withName = (list) =>
      (Array.isArray(list) ? list : [])
        .map((x) => {
          if (typeof x === 'string') return { name: x }
          if (!x || typeof x !== 'object' || String(x.name || '').trim()) return x
          const nameKey = ASSET_NAME_ALIASES.find((k) => String(x[k] || '').trim())
          return nameKey ? { ...x, name: x[nameKey] } : x
        })
        .filter((x) => x && typeof x === 'object' && String(x.name || '').trim())
    const productionBreakdown = ['productionBreakdown', 'production_breakdown', 'productionElements', '制片拆解']
      .map((key) => obj[key])
      .find((value) => Array.isArray(value)) || []
    return {
      characters: withName(findAssetList(obj, 'characters') || []),
      scenes: withName(findAssetList(obj, 'scenes') || []),
      props: withName(findAssetList(obj, 'props') || []),
      productionBreakdown,
    }
  }

  const isEmptyAssets = (p) => !p || (!p.characters.length && !p.scenes.length && !p.props.length)
  // 失败病因分类（2026-10-30）：no_json=输出里根本没有 JSON（模型聊天化，实证 2055 字符
  // Markdown 改写稿）；bad_json=有 JSON 但语法坏/截断；bad_shape=合法 JSON 但缺三数组结构。
  // 三类病因的纠偏注记不同——对 no_json 继续讲「结构需三个数组」等于没告诉模型它没进任务态。
  const classifyAssetFailure = (t) => {
    const js = extractFirstJson(t)
    if (!js) return 'no_json'
    try { JSON.parse(js) } catch { return 'bad_json' }
    return 'bad_shape'
  }
  const assetExpect = '完整资产 JSON（顶层固定为 "characters"/"scenes"/"props" 三个数组，每项含 name 字段）'
  let { text, finishReason } = await callLLM(options.retryNote || '')
  const firstText = text
  let parsed = parseAndCoerce(text)
  if (isEmptyAssets(parsed)) {
    const failKind = classifyAssetFailure(text)
    const retryNote = failKind === 'no_json'
      ? buildJsonRetryNote({ code: 'no_json' }, assetExpect)
      : failKind === 'bad_shape'
      ? `\n\n【纠错重试】上一次输出是合法 JSON，但顶层不是平台契约的键。顶层必须【逐字】是英文键 "characters"、"scenes"、"props"（禁止中文键名如「资产」「角色资产」「名称」，禁止包装在其它键下），形如：\n{"characters":[{"name":"角色名","description":"外观"}],"scenes":[{"name":"场景名","description":"环境"}],"props":[{"name":"道具名","description":"外形"}]}\n请重新输出${assetExpect}，只输出 JSON 不要任何其他文字。`
      : `\n\n【纠错重试】上一次输出无法解析为合法资产结构（JSON 存在语法错误或被截断；需 {characters,scenes,props} 三个数组，每项含 name 字段）。请重新输出${assetExpect}，只输出 JSON 不要任何其他文字。`
    // 截断是预算问题（finish_reason=length），纠错提示救不了——翻倍预算重试
    //（assetBudget 来自 config.assetExtraction.maxTokens，模型可切换可配）；
    // 非截断的解析/格式问题维持原预算 + 纠错提示。
    const retryBudget = (finishReason === 'length' || finishReason === 'max_tokens')
      ? assetBudget * 2
      : assetBudget
    ;({ text, finishReason } = await callLLM(retryNote, retryBudget))
    parsed = parseAndCoerce(text)
    if (isEmptyAssets(parsed)) {
      // 两次均失败必须落原始输出：资产路径此前无 dump，排障只能靠现场盲猜（ep41 实证）。
      try {
        const dumpPath = path.join(tasksDir, `assets-raw-${Date.now()}.txt`)
        fs.mkdirSync(tasksDir, { recursive: true })
        fs.writeFileSync(dumpPath, `=== 第1次输出（病因 ${failKind}） ===\n${firstText}\n\n=== 第2次输出（重试，病因 ${classifyAssetFailure(text)}） ===\n${text}`)
        console.warn(`[extractAssets] 资产提取两次输出均无法解析，原始输出已存 ${dumpPath}`)
      } catch {  }
      throw new Error('AI 资产提取结果结构异常，请重试')
    }
  }
  return parsed
}

// 与全项目资产名匹配同口径（shared.assetNameKey）：资产名映射（未登记名检测/承接补全），
// 口径分叉会出现「落库侧认为是同一资产、另一侧按两个名字处理」的错位。
const normalizeAssetName = assetNameKey

function buildAssetMaps(assets) {
  const maps = { characters: new Map(), scenes: new Map(), props: new Map() }
  const add = (list, keyField, map) => {
    for (const item of list || []) {
      const name = typeof item === 'string' ? item : (item[keyField] || item.name || '')
      if (!name) continue
      const norm = normalizeAssetName(name)
      map.set(norm, name)
      map.set(name, name)
    }
  }
  add(assets?.characters, 'name', maps.characters)
  add(assets?.scenes, 'title', maps.scenes)
  add(assets?.props, 'name', maps.props)
  return maps
}

function matchAssetName(input, map) {
  if (!input || !map) return null
  const raw = String(input).trim()
  if (!raw) return null
  if (map.has(raw)) return map.get(raw)
  const norm = normalizeAssetName(raw)
  if (map.has(norm)) return map.get(norm)
  const candidates = [...new Set(map.values())]
  const hit = pickContainmentCandidate(raw, candidates, { normalize: normalizeAssetName })
  return hit != null ? hit : null
}

function normalizeShotAssets(shot, assetMaps) {
  const norm = (names, map) => {
    const result = []
    const dropped = []
    const seen = new Set()
    for (const n of names || []) {
      const matched = matchAssetName(n, map)
      if (matched && !seen.has(matched)) {
        seen.add(matched)
        result.push(matched)
      } else if (!matched) {
        dropped.push(String(n))
      }
    }
    return { result, dropped }
  }
  const c = norm(shot.characters, assetMaps.characters)
  const s = norm(shot.sceneAssets, assetMaps.scenes)
  const p = norm(shot.propAssets, assetMaps.props)
  const droppedAssets = {
    characters: c.dropped,
    scenes: s.dropped,
    props: p.dropped,
  }
  const hasDropped = c.dropped.length || s.dropped.length || p.dropped.length
  return {
    ...shot,
    characters: c.result,
    sceneAssets: s.result,
    propAssets: p.result,
    ...(hasDropped ? { droppedAssets } : {}),
  }
}

// 计划层文本字段「空话」判据（2026-12-26，只作定向重写触发，不作整单否决）：
// 实测依据（45 份失败转储、324 镜样本）：visualIntent 纯资产名 36%（集中于「太庙享殿」13/13 镜整场退化）、
// 有 execution 事件的镜 visibleEvidence 纯资产名 34%（如「沈青梧动作」）、purpose/composition ≤3 字（「变化」「看清」）。
// 刻意不判 actionIntent.action 的字数——「抬手」「转身」这类 2 字短语是具体动作，判短会误伤。
const EMPTY_TEXT_ASSET_SUFFIX_RE = /^(?:动作|变化|反应|说话|移动|表情|状态|行为|台词|镜头)$/

function isAssetOnlyText(value, assetNames) {
  const t = String(value || '').trim().replace(/^@/, '')
  if (!t || !(assetNames instanceof Set) || !assetNames.size) return false
  if (assetNames.has(t)) return true
  for (const n of assetNames) {
    if (n && t.startsWith(n) && EMPTY_TEXT_ASSET_SUFFIX_RE.test(t.slice(n.length).trim())) return true
  }
  return false
}

// 返回 [{ field, value, reason }]：field ∈ visualIntent / purpose / composition / visibleEvidence
export function planEmptyTextIssues(shot, assetNames = new Set()) {
  const issues = []
  const visualIntent = String(shot?.visualIntent || '').trim()
  if (visualIntent && isAssetOnlyText(visualIntent, assetNames)) {
    issues.push({ field: 'visualIntent', value: visualIntent, reason: '拍摄意图只写了资产名，没有拍什么' })
  }
  const purpose = String(shot?.purpose || '').trim()
  if (purpose && [...purpose].length <= 3) {
    issues.push({ field: 'purpose', value: purpose, reason: '叙事任务过短（≤3 字），看不出本镜要交代什么' })
  }
  const composition = String(shot?.director?.composition || '').trim()
  if (composition && [...composition].length <= 3) {
    issues.push({ field: 'composition', value: composition, reason: '构图说明过短（≤3 字），看不出优先看清什么' })
  }
  const execEvent = (Array.isArray(shot?.timingPlan?.events) ? shot.timingPlan.events : [])
    .find((e) => e?.kind === 'action' && e?.phase === 'execution')
  if (execEvent) {
    const evidence = String(execEvent.visibleEvidence || '').trim()
    if (evidence && isAssetOnlyText(evidence, assetNames)) {
      issues.push({ field: 'visibleEvidence', value: evidence, reason: '可见结果只写了资产名/资产名+动作，没有可辨认的画面结果' })
    }
  }
  return issues
}

// 计划层空话定向改写的提示词与结果应用（模块级纯逻辑，便于单独验证）。
const PLAN_TEXT_FIX_HINTS = {
  visualIntent: '一句具体拍摄意图（要让观众看清什么变化），不是人名',
  purpose: '一句叙事任务（本镜在剧情上的作用），不少于 5 字',
  composition: '优先看清什么、如何避免遮挡，不少于 6 字',
  visibleEvidence: '本镜主动作可被观众直接辨认的可见画面结果',
}

export function buildPlanTextFixMessages(pending) {
  const descOf = (item) => {
    const span = String(item.shot?.scriptSpan || '').replace(/\s+/g, ' ').slice(0, 100)
    return `key=${item.key} 字段=${item.field}（现值「${item.value}」，问题：${item.reason}）｜本镜原文「${span}」｜角色=${(item.shot?.characters || []).join('、') || '无'}`
  }
  return [
    {
      role: 'system',
      content: `你是电影分镜导演。下面这份拍摄计划里有若干文字字段写得过简或只写了资产名，请逐条改写成具体可拍的中文短句。
改写口径：${Object.entries(PLAN_TEXT_FIX_HINTS).map(([k, v]) => `${k}=${v}`).join('；')}。
通用要求：每条 4~45 字、一句话、纯中文；不得只写角色名或「资产名+动作」；不得新增原文没有的人物、道具或剧情事件；保持与 given 原文和角色名单一致；不要解释。
只输出 JSON：{"fixes":[{"key":0,"text":"改写后的中文"}]}，必须覆盖每一个给出的 key。`,
    },
    { role: 'user', content: pending.map(descOf).join('\n') },
  ]
}

export function applyPlanTextFixes(pending, textByKey, assetNames) {
  let rewritten = 0
  const left = []
  for (const item of pending) {
    const text = textByKey.get(item.key)
    const ok = text && [...text].length >= 4 && [...text].length <= 60
      && !isAssetOnlyText(text, assetNames) && !/[a-zA-Z]{4,}/.test(text)
    if (!ok) { left.push(item); continue }
    const { shot, field } = item
    if (field === 'visualIntent') shot.visualIntent = text
    else if (field === 'purpose') shot.purpose = text
    else if (field === 'composition') {
      if (shot.director && typeof shot.director === 'object') shot.director.composition = text
      if (shot.timingPlan?.director && typeof shot.timingPlan.director === 'object') shot.timingPlan.director.composition = text
    } else if (field === 'visibleEvidence') {
      const ev = (Array.isArray(shot?.timingPlan?.events) ? shot.timingPlan.events : [])
        .find((e) => e?.kind === 'action' && e?.phase === 'execution')
      if (ev) ev.visibleEvidence = text
    }
    rewritten += 1
  }
  return { rewritten, left }
}

// characters 归一为名字数组：兼容已归一化的数组与 DB 行的 JSON 字符串两种形态。
function toNameArr(value) {
  if (Array.isArray(value)) return value.map((x) => String(x || '').trim()).filter(Boolean)
  try {
    const v = JSON.parse(value || '[]')
    return Array.isArray(v) ? v.map((x) => String(x || '').trim()).filter(Boolean) : []
  } catch { return [] }
}

// 自动补挂载只依据本镜明确可见的结构声明，不把上一镜在场等同本镜入画。
export function mergeContinuityPresenceCharacters(storyboard, opts = {}) {
  const known = opts.knownCharacters
  const isKnown = (name) => known && (known.has(name) || known.has(normalizeAssetName(name)))
  for (const scene of storyboard?.scenes || []) {
    for (const shot of scene.shots || []) {
      const current = new Set(toNameArr(shot.characters))
      const presence = parseSemanticArray(shot.characterPresence ?? shot.character_presence_json).entries
      const finalState = Array.isArray(shot.finalState) ? shot.finalState : parseSemanticArray(shot.finalStateJson ?? shot.final_state_json).entries
      const initialState = parseStateArray(shot.initialState ?? shot.initialStateJson ?? shot.initial_state_json).entries
      const visible = [
        ...initialState.filter((entry) => entry?.side && entry.side !== 'offscreen'),
        ...presence.filter((entry) => entry?.mode === 'full' || entry?.mode === 'partial'),
        ...finalState.filter((entry) => entry?.side && entry.side !== 'offscreen'),
      ]
      for (const entry of visible) {
        const name = String(entry?.name || '').trim()
        if (name && isKnown(name)) current.add(name)
      }
      shot.characters = [...current]
    }
  }
  return storyboard
}
// 剧本场次切分已抽到叶子模块 ai/scriptBlocks.js —— 校验器（台词承接判据）与
// routes/episodes.js 都要用，放 doubao 会与「doubao → 校验器」形成循环引用。
// 需要本文件内使用的符号在此显式导入（不再本地定义，避免两份实现漂移）。
const AUTO_CHUNK_MIN_CHARS = 2400
const AUTO_CHUNK_MAX_CHARS = 2000
// 文件规整的单批上限必须低于上游网关常见等待窗口；规整输出字段多，
// 比剧本生成使用更保守的输入批次，避免 524 后整份文件重跑。
const FILE_NORMALIZE_CHUNK_MIN_CHARS = 5200
const FILE_NORMALIZE_CHUNK_MAX_CHARS = 7000

function countNonSpace(text) {
  return String(text || '').replace(/\s/g, '').length
}

function chunkScriptByParagraphs(text, maxChars = AUTO_CHUNK_MAX_CHARS) {
  const source = String(text || '').replace(/\r\n/g, '\n').trim()
  if (!source) return []

  const units = [] 
  for (const para of source.split(/\n{2,}/)) {
    units.push(para.split('\n'))
  }
  const fineUnits = []
  for (const lines of units) {
    let cur = []
    let curLen = 0
    for (let line of lines) {
      while (line.length > maxChars) {
        const cutAt = Math.max(
          line.lastIndexOf('。', maxChars),
          line.lastIndexOf('！', maxChars),
          line.lastIndexOf('？', maxChars),
          maxChars
        )
        fineUnits.push([line.slice(0, cutAt + 1)])
        line = line.slice(cutAt + 1)
      }
      if (!line) continue
      if (curLen + line.length + 1 > maxChars && cur.length) {
        fineUnits.push(cur)
        cur = []
        curLen = 0
      }
      cur.push(line)
      curLen += line.length + 1
    }
    if (cur.length) fineUnits.push(cur)
  }

  const chunks = []
  let cur = []
  let curLen = 0
  for (const unit of fineUnits) {
    const unitLen = unit.join('\n').length
    if (curLen + unitLen + 2 > maxChars && cur.length) {
      chunks.push(cur.join('\n\n'))
      cur = []
      curLen = 0
    }
    cur.push(unit.join('\n'))
    curLen += unitLen + 2
  }
  if (cur.length) chunks.push(cur.join('\n\n'))
  return chunks
}

function splitStoryboardFileIntoChunks(text, maxChars = FILE_NORMALIZE_CHUNK_MAX_CHARS) {
  const source = String(text || '').replace(/\r\n/g, '\n').trim()
  if (!source) return []
  const headerRe = /^\s*(?:#{0,6}\s*)?(?:镜头|shot)\s*\d+\b.*$/i
  const sceneRe = /^\s*(?:#{0,6}\s*)?(?:场次|第\s*[一二三四五六七八九十\d]+场)\s*\d*[：:]?.*$/
  const lines = source.split('\n')
  const shots = []
  let preamble = []
  let current = []
  for (const line of lines) {
    if ((headerRe.test(line) || sceneRe.test(line)) && current.length) {
      shots.push(current.join('\n').trim())
      current = []
    }
    if ((headerRe.test(line) || sceneRe.test(line)) && !shots.length && preamble.length) {
      current.push(...preamble)
      preamble = []
    }
    if (current.length || headerRe.test(line) || sceneRe.test(line)) current.push(line)
    else preamble.push(line)
  }
  if (current.length) shots.push(current.join('\n').trim())
  if (!shots.length) return chunkScriptByParagraphs(source, maxChars)
  const chunks = []
  let bucket = []
  let length = 0
  for (const shot of shots) {
    if (bucket.length && length + shot.length + 2 > maxChars) {
      chunks.push(bucket.join('\n\n'))
      bucket = []
      length = 0
    }
    bucket.push(shot)
    length += shot.length + 2
  }
  if (bucket.length) chunks.push(bucket.join('\n\n'))
  return chunks
}

function reportProgressForFileChunks(onProgress, total) {
  if (typeof onProgress !== 'function') return
  try {
    onProgress({ phase: PHASE.NORMALIZE, done: 0, total, message: `文件较大，已拆为 ${total} 批规整，避免上游网关超时…` })
  } catch { }
}

// 导出供回归脚本直接验证注入结果（纯函数，无副作用）——表演档案这类"填进去看不见"的
// 字段必须有可断言的验证入口，否则只能靠肉眼看提示词。
export function buildAssetListPrompt(assets, scriptText = '', opts = {}) {
  if (!assets) return ''
  const detailAssets = opts.context ? selectStoryboardContextAssets(assets, opts.context) : assets
  // 文件导入只做忠实规整，不按平台生成约束改写用户原稿。
  const includeFaceRule = opts.faceRule !== false
  // 场景「关联道具」白名单：scenes.prop_names 是提取期的场景挂载记录，可能残留**不在
  // props 表**的历史条目（换剧本/重新提取/手工删道具后尤甚）。若不原样过滤，模型会被同时
  // 要求「道具必须来自上方道具清单」和「必须用本场景关联道具」——两条互斥，模型只能违反其一，
  // 产出的 propAssets 必然被契约校验判「不在当前集资产表」（2026-10-13 实测「被子/圆形小闹钟」）。
  // 关联道具只在资产表内呈现，判据与校验器/出片侧的资产清单口径一致。
  const propNameSet = new Set()
  for (const p of (assets.props || [])) {
    const n = typeof p === 'string' ? p : (p?.name || '')
    if (String(n || '').trim()) propNameSet.add(String(n).trim())
    const ne = typeof p === 'string' ? '' : (p?.name_en || '')
    if (String(ne || '').trim()) propNameSet.add(String(ne).trim())
  }
  const descriptionOf = (en, cn) => {
    const e = String(en || '').trim()
    const c = String(cn || '').trim()
    return c || e
  }
  const narrowed = ['characters', 'scenes', 'props'].some((group) => (detailAssets[group] || []).length < (assets[group] || []).length)
  const nameIndex = narrowed ? [
    '\n【完整资产名称索引】（用于合法引用；下面仅展开当前范围的详情，未展开不等于可另造外观）',
    ...[['characters', '角色'], ['scenes', '场景'], ['props', '道具']].map(([group, title]) =>
      `${title}：${(assets[group] || []).map((asset) => typeof asset === 'string' ? asset : (asset.name || asset.title || '')).join('、') || '（无）'}`),
    '\n【当前范围资产详情】',
  ].join('\n') : ''
  const charLines = (detailAssets.characters || []).map((c) => {
    const name = typeof c === 'string' ? c : (c.name || '')
    const desc = typeof c === 'string' ? '' : descriptionOf(c.description_en, c.description)
    const hasRef = typeof c !== 'string' && (c.image_url || c.imageUrl)
    const label = name
    // 权威指令仅在英文外观真实存在时挂（中英同步根治 2026-10-24）：英文缺失时挂着
    // 「逐字复制英文」是空转指令，模型会自行编造英文外貌——中文变更后英文清空重建的
    // 窗口期最怕这个。缺失时不挂指令：中文描述照常呈现（与无参考图角色同一行为）。
    const descEnFresh = typeof c !== 'string' && String(c.description_en || '').trim()
      && !CJK_DIRTY_RE.test(c.description_en)
    const refNote = !hasRef ? '' : (descEnFresh
      ? '【该角色已有参考图（参考图由本 description 生成），外观与服饰以本条描述为唯一权威，禁止增删改】'
      : '')
    // 极简脸约束跟着角色外观数据走：换角色/换描述自动生效，普通五官角色不注入。
    const faceSource = typeof c === 'string' ? '' : [c.description, c.description_en].filter(Boolean).join('\n')
    const faceNote = includeFaceRule && isMinimalFaceDescription(faceSource)
      ? '【极简脸表演约束：只用点眼睁开、视线方向、身体姿态与停顿外化情绪；禁写眼睛睁大、睁圆、眼神发亮、眼中闪烁光芒】'
      : ''
    return `${desc ? `- ${label}：${desc}` : `- ${label}`}${refNote}${faceNote}`
  })
  // ── 角色表演档案（acting-rules §四 · 导演层）──────────────────────────
  // 与上方角色清单严格分工：清单管「长什么样」，本块管「怎么演」
  // （惯性/反应速度/情绪外化方式/克制点），只影响表演设计。
  // 空串不注入：没填档案的角色一个字都不加，避免给提示词塞无效噪声。
  const perfLines = (detailAssets.characters || [])
    .filter((c) => c && typeof c !== 'string' && String(c.performance_profile || '').trim())
    .map((c) => `- ${c.name}：${String(c.performance_profile).trim()}`)
  const sceneLines = (detailAssets.scenes || []).map((s) => {
    const name = typeof s === 'string' ? s : (s.title || s.name || '')
    const desc = typeof s === 'string' ? '' : descriptionOf(s.summary_en, s.description || s.summary || '')
    const hasRef = typeof s !== 'string' && (s.image_url || s.imageUrl)
    const label = name
    let line = desc ? `- ${label}：${desc}` : `- ${label}`
    const spaceTypeRaw = typeof s === 'string' ? '' : String(s.space_type || s.spaceType || '').trim()
    if (spaceTypeRaw) {
      line += `【空间类型：${spaceTypeRaw}——本场景所有镜头的景别上限与运镜禁令按 Skill 分镜规则·场景空间适配的 ${spaceTypeRaw} 条款执行】`
    }
    const sceneProps = (typeof s === 'string' ? [] : (s.props || s.propNames || []))
      .map(String)
      .map((x) => x.trim())
      .filter((x) => x && propNameSet.has(x))
    if (sceneProps.length) {
      line += `（该场景关联道具：${sceneProps.join('、')}）`
    }
    const lightingRaw = typeof s === 'string' ? '' : String(s.lightingEn || s.lighting_en || '').trim()
    const lighting = lightingRaw && !CJK_DIRTY_RE.test(lightingRaw) ? lightingRaw : ''
    if (lighting) {
      line += `；【场景光影常量】${lighting}（此英文句是该场景唯一权威光照描述：本场景所有镜头的光影叙事必须与它一致，禁止改写或另造光照）`
    }
    // 同角色清单：英文权威指令仅在 summary_en 真实存在时挂，缺失不挂（中英同步根治 2026-10-24）。
    if (hasRef && String(s.summary_en || '').trim() && !CJK_DIRTY_RE.test(s.summary_en)) line += '【该场景已有参考图（由本 description 生成），场景结构与陈设以本条描述为唯一权威，禁止增删改】'
    return line
  })
  const propLines = (detailAssets.props || []).map((p) => {
    const name = typeof p === 'string' ? p : (p.name || '')
    const desc = typeof p === 'string' ? '' : descriptionOf(p.description_en, p.description)
    const owner = typeof p === 'string' ? '' : (p.owner || '')
    const hasRef = typeof p !== 'string' && (p.image_url || p.imageUrl)
    const label = name
    let line = desc ? `- ${label}：${desc}` : `- ${label}`
    if (owner) line += `（专属角色：${owner}，其他角色不持有此道具）`
    // 列出全部已登记状态（含默认态）供 propStates 枚举选择器选用：显式选默认态可表达「合回默认状态」，未选则平台自动保持此前状态。
    const states = (typeof p !== 'string' && Array.isArray(p.states) ? p.states : [])
      .map((st) => ({
        key: String(st?.state_key || '').trim(),
        label: String(st?.label_zh || '').trim(),
        isDefault: Number(st?.is_default) === 1,
      }))
      .filter((st) => st.key)
    if (states.length) {
      line += `【可用状态：${states.map((st) => `${st.key}=${st.label || '（未命名状态）'}${st.isDefault ? '(默认态)' : ''}`).join(' / ')}——propStates 枚举选择器只能从这里选 key：本镜若某道具状态相对此前发生变化，在创作 JSON 附带 "propStates":{"道具名":"key"}（也可显式选默认态 key 表示合回）；未发生变化的道具不要写进 propStates（平台自动保持此前状态）。propStates 只是机器标签，物理变化仍照常写进 description/actionNote 文字】`
    }
    // 同角色清单：英文权威指令仅在 description_en 真实存在时挂，缺失不挂（中英同步根治 2026-10-24）。
    if (hasRef && String(p.description_en || '').trim() && !CJK_DIRTY_RE.test(p.description_en)) line += '【该道具已有参考图（由本 description 生成），道具外观以本条描述为唯一权威，禁止增删改】'
    return line
  })
  return `

═══════════════════════════════════════
【本项目已确认的资产清单】（必须严格复用这些资产，禁止重新提取或创造新资产）
═══════════════════════════════════════
${nameIndex}
角色：
${charLines.join('\n') || '（无）'}
${perfLines.length ? `\n【角色表演档案】（导演层：这些角色"怎么演"——动作惯性、反应快慢、情绪怎么外化、什么情况下克制。写一次长期复用，与外貌/服装无关）\n${perfLines.join('\n')}\n【使用纪律】档案只用于决定本场表演设计（goal/动作拍点/反应拍点/台词语气），也禁止据此改动角色外貌描述。\n` : ''}场景：
${sceneLines.join('\n') || '（无）'}
道具：
${propLines.join('\n') || '（无）'}

强制关联规则：
- characters/sceneAssets/propAssets 数组中的每个名字必须严格出现在上方对应清单中。
- description 中用 @名字 标记的角色/场景/道具也必须来自上方清单。
- 如果剧本中出现了清单外的实体，只在 description 中用文字描述，不要把它加入数组，也不要用 @标记。
- **propAssets 只能从上方「道具」清单中选择**。场景标注的「关联道具」是该空间的常见固定陈设（供参考），不限制本镜实际道具：剧本中角色实际手持、携带、递送或接触的道具，只要在上文道具清单内，必须如实写入 propAssets（即使它不在该场景的关联道具里）。
- **严禁把家具或环境陈设当作道具**：沙发、茶几、电视、柜子、床、门窗、地板、墙壁等属于场景固定陈设，绝不能写入 propAssets，也不要写入道具清单中没有的其他物品。
- sceneAssets 空间归属例外于「清单外不列」：每个镜头必须声明【本镜实际所在空间】的场景条目——门内/门外、屋内/屋外等不同视点各挂各的条目，严禁就近挂别的场景；该空间不在场景清单时，仍用剧本原文地点词如实声明（校验会报「不在资产表」，由用户补建资产），不要为避开报错挂错空间。
- 【角色外貌唯一来源】角色外貌/服装/体态只能沿用上方「角色」清单的描述，禁止为角色添加清单外的帽子/服装/性别/年龄/体型；道具外形同理，禁止添加清单外的细节。`
}


async function generateWithVerify(gen, validate, opts = {}) {
  const attempts = Math.max(1, opts.attempts ?? 2)
  const label = opts.label || 'rewrite'
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const val = await gen(attempt)
      if (validate(val)) return val
      console.warn(`[${label}] 第 ${attempt}/${attempts} 次产出未通过验收${attempt < attempts ? '，重试' : '，放弃'}`)
    } catch (e) {
      console.warn(`[${label}] 第 ${attempt}/${attempts} 次调用异常：${e.message}${attempt < attempts ? '，重试' : ''}`)
    }
  }
  return null
}

// repairFinalFrameForContract 及其 5 组 FINAL_FRAME_* 正则已删除（2026-11-18 死代码清理）：
// 全库零调用方，且与 renderFinalState 结构渲染链（末帧单一事实源）口径重复。

// 景别归一已抽到 ai/shotTypes.js（档位表 / 归并表 / 英文映射三处共用同一份数据）


// 「重跑不收敛」错误码（2026-10-19 实证）：这些码走完契约修复流程后照样残留，LLM 重跑治不好。
// 模块级常量（2026-10-25 提升）：此前定义在 generateStoryboard 闭包内，单镜重生成验收
// （regenerateShot）因此只能用「零错误」硬门槛，与主流程口径冲突——主流程本就接受这些码残留，
// 单镜却要求它们为零，等于永不通过。两处必须共用同一份清单。
// 2026-11-02 整改：R 系启发式已整体降为 warn、不再出现在 errors——免疫表的 R 系成员全部移除
// （它们既不触发 LLM 重跑也不该再被"接受残留"）。剩余成员须同时满足：① 是 error 级
// ② LLM 重跑治不好 ③ 确定性修复也补不齐（真数据缺口）。
const REPAIR_IMMUNE_CODES = new Set([
  'SPACE_EVIDENCE_WEAK', // 场景证据词表参考（已降 warn，保留免疫兜底防旧快照残留）
  'SPACE_EVIDENCE_CONTRADICTION', // 同一张空间词表判据：C 端列表（INTERNAL_ONLY）与出片门本就不拦，重抽也不应为它重试 3 次
])

// 主生成逐镜机检只把「创作层确实能修」的问题送回小契约；段级配比、翻译缺口与骨架问题不在这里误修。
// 2026-11-22 收口三类错位成员：
//  · R4/R12（warn 级启发式）——2026-11-02 整改明令 R 系不触发 LLM 重跑，却在本清单里
//    为它们白花纠偏调用；静态亲密戏的持续姿态词（枕着/贴着）被计成动作拍 → 纠偏改不动
//    → 再刷 creativeRepair「请重新生成」噪声（ep48 镜1-4/1-5 实证）。warn 只报不改。
//  · ZH_FIELD_LANGUAGE_DRIFT——语言漂移由后方硬门禁两轮重试全权负责；此处先纠偏未改善
//    就记「已保留首稿」告警，硬门禁随后修好 → 过时告警挂着已自愈的镜（ep48 镜1-6 实证）。
// FINAL_FRAME_LIGHTING_ANCHOR_MISSING 同属 warn（continuityGovernance 发 warnings），16/16 整镜重抽零改善，不触发 LLM 重跑。
const CREATIVE_REPAIRABLE_CODES = new Set([
  'DIALOGUE_FACE_STATIC_LOCK',
  'CAMERA_OVER_SHOULDER_NO_FOREGROUND',
  'SPATIAL_APPROACH_DIRECTION_CONFLICT',
  // GOAL_REACTION_NOT_ACTED 已降为 warn（2026-12-27 词表主语前缀误报实测 4/4），不再进创作纠偏；上方注释说 warn 只报不改。
  // 过肩前景局部 + 中景再次具名主体：创作小契约可直接改写 description 消除，勿落库后才拦出片。
  'CHARACTER_DOUBLE_INSTANCE',
])

// 中文创作栏语言校验住在 document 校验器；生成期只取该码进既有定向纠偏，不复制第二份判据。
function creativeLanguageIssuesOf(shot, locationRefs = shot.locationRefs ?? shot.location_refs_json ?? []) {
  const result = validateStoryboardDocument({ scenes: [{ locationRefs, shots: [shot] }] })
  return [...(result.errors || []), ...(result.warnings || [])]
    .filter((issue) => issue?.code === 'ZH_FIELD_LANGUAGE_DRIFT')
}

// 解析失败的两类病因必须用不同的纠偏注记（2026-10-29 ep41 实证）：
// 输入是对话式/半成品草稿时，deepseek-v4.1-flash 会无视 system 的 JSON 硬约束，
// 以聊天口吻反问「要我做什么」而非输出 JSON——此时纠错注记若仍说「你的 JSON 存在
// 语法错误」，等于没告诉模型它压根没进任务态，重试照旧失败（21:58 首跑+重试双 dump 实证）。
// no_json 分支先打断聊天模式，再重申输出契约；语法错误分支维持教语法。
function buildJsonRetryNote(parseError, expectDesc) {
  if (parseError?.code === 'no_json') {
    return `\n\n【纠错重试】你上一次的回复不是 JSON——输出了普通文本/Markdown。本次是无人值守的自动化数据管线调用，不存在多轮对话：禁止反问、确认需求、给建议或任何解释。请把下方输入只当作素材，直接输出${expectDesc}：回复必须以 { 开头、以 } 结尾，中间是合法 JSON，不得包含任何其他文字。`
  }
  return `\n\n【纠错重试】你上一次输出的 JSON 存在语法错误（${parseError?.message}）。请重新输出${expectDesc}：确保所有数组元素之间有逗号、字符串值内不出现未转义的双引号和换行、括号完整闭合。`
}

// 单镜创作层输出的文字字段清单（唯一事实源）：锁定纪律与各条纠错重试注记都从这里取。
// 漏列一处，该字段在那条重试路径上就会被模型省略，再被下一次输出冲空。
// soundEffects（2026-12-08 补入）：分镜规则·十八要求每镜把「音效」与「人声」分别标注，
// 此前创作层只开了 humanVoice 一栏，剧本里的画外声、动作音没有出口（ep51 镜 3-7 实证）。
const CREATIVE_TEXT_FIELDS = ['description', 'actionNote', 'dialogue', 'humanVoice', 'soundEffects', 'finalFrame']
const creativeTextFieldsText = (sep = '/') => CREATIVE_TEXT_FIELDS.join(sep)

// 存量结构校验或末帧文本失败的定向纠偏，重新创作仍只输出现行文字字段契约（见 CREATIVE_TEXT_FIELDS）。
export function buildFinalStateRetryNote(skips = []) {
  if (!Array.isArray(skips) || !skips.length) return ''
  const issues = skips
    .map((s) => `镜 ${s.shotNumber || '?'}：${(s.errors || []).join('；') || '末帧内容不符合契约'}`)
    .join('；')
  return `\n\n【纠错重试 · 末帧结构】你上一次输出的镜头末帧不符合平台契约（${issues}）。${storyboardCreativeScopeRule()}请将 finalFrame 写成本镜最后一刻的中文一句话画面，逐个写清实际可见角色的位置、姿态、朝向、持物和稳定光位。请只重新输出单镜创作 JSON（${creativeTextFieldsText()}；可选枚举选择器 propStates/characterPresence/relations 按需保留；visibleScope（有角色的镜必填）），锁定骨架不变，不补写另一份结构状态。`
}

// 剧本合同化（批次2b · 2026-11-12）：语义结构失手的定向纠偏注记——与
// buildFinalStateRetryNote 同型。2026-11-22 减法第一刀后仅保留在场形态/进镜态校验，
// 不再要求 relations/factBindings（剧本事实由文字承载）。
export function buildSemanticRetryNote(skips = [], { beatFacts = [] } = {}) {
  if (!Array.isArray(skips) || !skips.length) return ''
  const issues = skips
    .map((s) => `镜 ${s.shotNumber || '?'}：${(s.errors || []).join('；') || '未按契约输出语义结构'}`)
    .join('；')
  return `\n\n【纠错重试 · 剧本合同】你上一次输出的镜头创作不符合平台契约（${issues}）。要求：${storyboardCreativeScopeRule()}${storyboardCharacterScopeRule()}按本镜机位建立开场画面；硬切、换空间、换机位和匹配切不能复制旧画面侧位与旧空间依托物，同空间只保留上一镜已完成的动作结果。
本镜承接的剧本事实必须全部表达在 description / actionNote 的文字里，不得改写或省略；不得新增剧本没有的角色、角色实例或接触关系。请只重新输出单镜创作 JSON（${creativeTextFieldsText()}；可选枚举选择器 propStates/characterPresence/relations 按需保留；visibleScope（有角色的镜必填）），锁定骨架与已合格字段保持不变。`
}

export function buildScopeRetryNote(scopeIssues = []) {
  const issues = (scopeIssues || []).filter(Boolean).join('；')
  return `\n\n【纠错重试 · 景别与主体可见范围】你上一次输出的 visibleScope 声明不符合本镜景别容纳范围（${issues}）。本镜景别由平台锁定不可改：若正文要求入画的范围超出景别，请改写 description/actionNote/finalFrame，把要求入画的范围收进景别允许范围内；同时必须输出合法的 visibleScope 字段（只能填「细节、局部、上半、大部、全貌、全貌+环境」之一，且必须覆盖文字里要求入画的范围）。请只重新输出单镜创作 JSON（${creativeTextFieldsText()}；visibleScope 必填，可选枚举选择器 propStates/characterPresence/relations 按需保留），锁定骨架与已合格内容保持不变。`
}

// Fix3（2026-11-10 门禁前移）：计划层覆盖缺口的纠偏注记。缺口来自
// spanCoverage.computeSpanCoverageGaps（归一化区间对照，带容差），把漏掉的原文片段
// 直接点名给模型——比「请完整承接」的抽象要求有效（模型缺的就是知道漏了哪段）。
export function buildPlanCoverageRetryNote(gaps = []) {
  if (!Array.isArray(gaps) || !gaps.length) return ''
  const parts = gaps.map((g) => `「${g.snippet}」`).join('、')
  return `\n\n【纠错重试 · 覆盖缺口】你上一次的拍摄计划漏掉了以下剧本内容，没有任何镜头的 scriptSpan 承接它们：${parts}。每个剧本信息点都必须有且仅有一个镜头承接、scriptSpan 必须从本场原文逐字复制——请把遗漏内容补进计划（可并入相邻镜头或新增镜头），并重新输出完整计划 JSON。`
}

// Fix4（2026-11-10 ep48 seg478/479 站位镜像实证）：段首镜把画面左/右写反（与调度卡
// 方位基+机位锚的机械换算结果镜像）。此前单镜生成上下文里没有调度卡，画面方位只能
// 脑补；现在调度卡已进上下文（singleCtx.blockingPlan），本注记点名镜像条目定向纠偏。
export function buildFrameSideRetryNote(mismatches = []) {
  if (!Array.isArray(mismatches) || !mismatches.length) return ''
  const lines = mismatches.map((m) =>
    `@${m.name}：调度卡绝对方位「${m.absDir}」，按方位基机位锚换算应在${m.expected === 'L' ? '画面左' : '画面右'}，上一稿写成了${m.got === 'L' ? '画面左' : '画面右'}`).join('；')
  return `\n\n【纠错重试 · 画面方位镜像】你上一次输出的首镜 worldStateIn/description 画面侧与【本段调度卡】方位基+机位锚矛盾——画面左/右必须由调度卡机械换算（机位换侧映射随之反转），禁止脑补：${lines}。逐条改正 description 与 finalFrame 文字中的画面侧写法，进镜态由平台派生，调度卡本身不改。其余创作内容保持不变，只重新输出单镜创作 JSON（${creativeTextFieldsText()}；可选枚举选择器 propStates/characterPresence/relations 按需保留；visibleScope（有角色的镜必填））。`
}

// 同场判据（2026-11-22 补正）：sceneAssets 数组归一后逐项相等才算「同场」。
// 任一侧为空一律判非同场——判不了就不继承，绝不拿上一场尾镜的末态当本镜开场。
function sameSceneAssets(a, b) {
  const names = (value) => {
    try {
      const parsed = Array.isArray(value) ? value : JSON.parse(value || '[]')
      return Array.isArray(parsed) ? [...new Set(parsed.map(String))].sort() : []
    } catch { return [] }
  }
  const left = names(a)
  return left.length > 0 && JSON.stringify(left) === JSON.stringify(names(b))
}

// 进镜态派生（2026-11-22 第二刀 + 补正）：创作层不再输出 initialState 结构，worldStateIn 只能从文字派生。
// 优先级：段首镜取调度卡【人物初始位】（段开场态的唯一事实源，不跨越硬切继承上段末帧）→
// 非段首且同场承接通镜直接继承上镜 worldStateOut（同场换机位只改变投影、不改变物理状态）→
// 承接判据继承 → 本镜自报 → 调度卡【人物初始位】兜底。
// 结构化老契约路径不受影响：随后 renderStoryboardInitialStates 会用 initialState 结构覆盖本值。
// history = 同场更早的镜头（按时间顺序），供继承上镜收尾画面时补全本镜入画、但上镜画面里没有的角色。
function lockedWorldStateIn(current, prev, blockingPlan, characters = [], creative = {}, { segmentHead = false, history = [] } = {}) {
  const planInitial = markOffscreenStateEntries(String(blockingPlan || '').match(/【人物初始位】([\s\S]*?)(?=【[^】]+】|$)/)?.[1]?.trim() || '', toNameArr(characters))
  // 段首镜显式声明「纯承接」且与上一段尾镜同场：跨段继承上一段末镜物理末态并用 completeCarriedState
  // 补回本镜入画但上一镜特写里没出现的角色（修复段首只拿调度卡初始位而丢掉段末「棺盖微启/护片在手」的断链）。
  const rawTrIn = String(current?.transitionIn ?? current?.transition_in ?? '').trim()
  const pureCarryIn = /^(continue|continuity|carry|soft.?continuity|承接|连续承接|软接续)$/i.test(rawTrIn)
  if (segmentHead && prev && pureCarryIn && sameSceneAssets(current?.sceneAssets ?? current?.scene_assets, prev.sceneAssets ?? prev.scene_assets)) {
    const carried = String(prev.worldStateOut || prev.world_state_out || '').trim()
    if (carried) return completeCarriedState(carried, characters, history, planInitial)
  }
  if (segmentHead && planInitial) return planInitial
  // 计划层 schema 不含 transitionIn（p.transitionIn 恒空）→ canInheritWorldState 恒 false，
  // 只靠它会令同段第 2 镜起全部回落【人物初始位】、开场态倒回段首、连续性断言失效。
  // 故非段首镜改为「同场即继承」：跨场不继承（prev 可能是上一场尾镜）。
  if (!segmentHead && prev && sameSceneAssets(current?.sceneAssets ?? current?.scene_assets, prev.sceneAssets ?? prev.scene_assets)) {
    const carried = String(prev.worldStateOut || prev.world_state_out || '').trim()
    // 上镜是特写/插入镜时收尾画面只含被特写的对象，本镜入画的其他角色要从前文补回（见 worldStateCarry.js）。
    if (carried) return completeCarriedState(carried, characters, history, planInitial)
  }
  if (canInheritWorldState({ ...current, characterPresence: creative.characterPresence ?? current.characterPresence }, prev)) {
    const inherited = String(prev?.worldStateOut || prev?.world_state_out || '').trim()
    if (inherited) return inherited
  }
  const own = String(creative.worldStateIn || current?.worldStateIn || current?.world_state_in || '').trim()
  if (own) return own
  if (planInitial) return planInitial
  // 段首镜且调度卡无【人物初始位】（单角色段常见）：用本镜 description 的 t=0 画面兜底——
  // 它本来就是开场状态文本，缺 world_state_in 会让出片首帧约束整句消失（scan 报 WORLD_STATE_IN_MISSING）。
  return String(creative.description || '').trim()
}

// 单镜小契约与锁定骨架合并：三条创作字段必须同笔透传，漏键会在规整/落库前静默丢数据。
export function mergeCreativeFields(base = {}, creative = {}) {
  return {
    ...base,
    // 道具状态选择器：仅当创作给出合法纯对象时写入（未给出不返回该键，保存端 COALESCE 保留原值）
    ...(creative.propStates && typeof creative.propStates === 'object' && !Array.isArray(creative.propStates)
      ? { propStates: creative.propStates } : {}),
    description: String(creative.description || '').trim(),
    actionNote: String(creative.actionNote || '').trim(),
    humanVoice: String(creative.humanVoice || '').trim(),
    // 模型没给音效时保留这一镜原有的音效：单镜重生成的 base 是库里的现有镜头，可能存着用户
    // 从文件导入或手填的音效。开这一栏之前重生成不碰音效栏，不能因此把已有内容冲空。
    soundEffects: String(creative.soundEffects ?? creative.sound_effects ?? '').trim()
      || String(base.soundEffects ?? base.sound_effects ?? '').trim(),
    actionIntent: normalizeActionIntent({ ...(normalizeActionIntent(base.actionIntent ?? base.action_intent_json) || {}),
      ...(creative.actionIntent && Object.hasOwn(creative.actionIntent, 'stateChanges')
        ? { stateChanges: normalizeCreativeStateChanges(creative.actionIntent.stateChanges) } : {}) }),
  }
}

function flatMediumCreativeRule(assets, current = {}) {
  const wanted = new Set((current?.characters || []).map((name) => String(name || '').trim()))
  const characters = (assets?.characters || []).filter((c) => {
    if (!wanted.size || typeof c === 'string') return true
    return wanted.has(String(c?.name || '').trim())
  })
  const declaredFlat = characters.some((c) => typeof c !== 'string'
    && FLAT_MEDIUM_RE.test(`${c?.description || ''}\n${c?.description_en || ''}`))
  if (!declaredFlat) return ''
  return '【平涂角色媒介硬约束】本镜角色外观已声明平涂/无毛发媒介。description/actionNote 禁写皮毛、毛发、毛绒、写实纹理，也禁写浅景深、背景虚化、虚焦、散景、胶片颗粒等真人摄影效果；前后景层次用清晰轮廓、平涂色块与位置关系表达。通用摄影规则若要求浅景深或材质扩写，与本条冲突时一律以本条为准。'
}

// 「画面内容约束」章（分镜规则第十七章）注入创作层（2026-11-23）。
// 此前这一章两头落空：计划层用 storyboardRuleContext 主动 omit 掉（理由「规划不写 description」），
// 创作层从未加载任何 storyboard 规则 —— 模型写 description 时只看得到一句「3-6 句写 t=0 状态」，
// 于是产出摆拍清单与「营造出……氛围」式观感总结（ep48 1-1 实证）。
// 注入时做两处最小适配，不改写用户自维护的规则原文（快照有 sha256 校验）：
//   ① 去掉「（+finalFrame 英文复述）」——中英双轨已于 2026-11-22 退役，末帧是中文；
//   ② 附一句平台口径覆盖，压过该章末尾「结构表三栏必填」的旧口径。
let creativeWritingRulesCache = null
function creativeWritingRules() {
  if (creativeWritingRulesCache == null) {
    creativeWritingRulesCache = creativeWritingRulesFromText(loadSkillRules().storyboard)
  }
  return creativeWritingRulesCache
}

// 表演与调度规则保持规则快照原文：计划层只取决策所需章节，创作层只取执行所需章节。
// 这样不复制一套“导演提示词”，规则更新后三层自动同源。
let actingPlanningRulesCache = null
function actingPlanningRules() {
  if (actingPlanningRulesCache == null) {
    actingPlanningRulesCache = actingPlanningRulesFromText(loadSkillRules().acting)
  }
  return actingPlanningRulesCache
}

let actingExecutionRulesCache = null
function actingExecutionRules() {
  if (actingExecutionRulesCache == null) {
    actingExecutionRulesCache = actingExecutionRulesFromText(loadSkillRules().acting)
  }
  return actingExecutionRulesCache
}

const PARTIAL_SUBJECT_AND_CROWD_RULE = '【局部归属与群体背景层口径】本口径覆盖上文「不得新增角色/不得新增资产清单外的角色」对文字描述的歧义：那些禁令指不得新增具名角色、不得把新名字写进角色名单或用 @ 引用，不限制你按剧本片段在 description/actionNote/finalFrame 正文里描写未露脸人物的身份称谓与群演群体状态；characters 资产名单仍严格锁定不变。① 局部归属：袍摆、衣角、袖口、手、背影、人影等局部出现时，先写人（本镜已绑角色名或身份称谓）当主语、写清坐姿或站姿与位置，再写「他的/她的 + 部位或衣物」（如「珠帘后高台龙椅上端坐着一位穿明黄龙袍的人，上半身隐在珠帘暗影里，他的明黄袍摆垂在膝前」），禁止把袍摆/袖口写成挂在龙椅旁的一块布；已绑角色局部可见时仍按【锁定纪律】声明 characterPresence/parts。② 未露脸/未建卡人物：写身份称谓（如「端坐的皇帝 / 珠帘后的掌权者」），不编姓名、不加 @、不写进角色名单。③ 微动作具象化但不升级力度：把「轻轻一动/微微一颤」展开为小幅可见的身体带动（如身体微微前倾、手指轻扣扶手带动袍摆晃开一下又垂落），保持遮挡与姿态，不改写或复述剧本锚。④ 群演背景层：未具名群体（宫人、差役、百官、围观人群等）写成「群体身份 + 空间位置 + 群体动作 + 浅景深/背景面孔柔化」（如「殿门两侧垂手而立的侍卫群齐齐后退半步」），不给个体特写、不进角色名单、不用 @；单段 15 秒内单独细描人物控制在 3 人以内。'
// 计划层同源口径（2026-12-29）：actionIntent.subject 会派生为 timingPlan 的事件主体，
// 只靠创作层改写无法纠正下游主体，所以局部/衣物动作必须在计划期先归属到人。
const SUBJECT_ATTRIBUTION_PLAN_RULE = '【局部主体归属与微动作】袍摆、衣角、袖口、手、背影等局部或衣物入画时，动作发起者必须写该局部所属的人（清单内角色写资产名；未建卡的明确身份写身份称谓，如「珠帘后的皇帝」，只写进文字与 actionIntent.subject，不写进 characters、不加 @），禁止把袍摆/衣物/局部本身写成 actionIntent.subject。把「轻轻一动/微微一颤」写成人物的小幅可见身体带动（如手指扣紧扶手、身体极轻前倾带动袍摆晃开又垂落），不升级为剧本外的位移或暴露，保持原文的遮挡关系。同时必须输出 actionIntent.subjectKind：character=已建卡角色、group=已建卡群演资产、unbound_identity=未建卡但可见人物、object=非人物物件（无人物发起者时才用；衣物/身体局部的动作必须把人写成 subject，不得用 object 绕过）、environment=无明确人物的环境动效；character/group 的 subject 必须在 characters 中，object 必须同时给 subjectOwner（谁或什么带动它），未建卡人物不得标成 character/group，不得把衣物或身体局部标成 unbound_identity。'

export function buildShotCreativeMessages({ current: p = {}, shotNumber = '', blockingPlan = '', segmentHead = false, prev = null, next = null, style = '', assetListPrompt = '', combatBlock = '', renderMediumRule = '', retryNote = '', instruction = '', beatFacts = [], locationRefs = [], previousPhysical = null, creativeTextBlocks = null }) {
  const promptBlocks = creativeTextBlocks
    ? creativePromptBlocks(creativeTextBlocks)
    : {
      antiMorph: `${antiMorphDriftRule()}\n`,
      writing: creativeWritingRules(),
      acting: `【表演执行规则（表演规则原文·逐条执行）】\n${actingExecutionRules()}\n`,
    }
  const facts = Array.isArray(beatFacts) ? beatFacts : []
// 2026-11-22 减法第一刀：剧本事实改由 description/actionNote 文字承载。
// hasBoundFacts 只用于决定是否输出「事实清单」提示文字，不再要求结构化承载声明；
// relations/factBindings 即使模型仍输出，也只做存量格式校验（shotSemantics），读写两侧不变。
  const hasBoundFacts = facts.some((b) => Array.isArray(b.facts) && b.facts.length)
  const factLines = facts.flatMap((b) => (Array.isArray(b.facts) && b.facts.length
    ? b.facts.map((f) => `- 拍点#${b.ordinal}/${f.factId}：${factLabelZh(f)}（原文证据：${f.evidence}）`)
    : []))
  const timing = timingPlanValue(p.timingPlan ?? p.timing_plan_json)
  return [
    {
      role: 'system',
      content: `你是电影分镜导演，只负责单镜创作表达。立刻输出合法 JSON，不得输出解释。
画风：${style || config.defaultArtStyle}。${assetListPrompt}
${promptBlocks.antiMorph}${renderMediumRule}
${combatBlock}${combatBlock ? `【打戏写法口径】以上打戏规则只管打斗动作设计与节奏比例；本镜时长已锁定，时间轴支持小数且由平台排定，actionNote 只写完整动作过程，不写整数秒时间轴、不写 At 时间戳或正文秒数；文戏镜仍以分镜规则为准。\n` : ''}
【锁定纪律】镜界、时长、时间轴、景别、机位、俯仰、资产、叙事任务与台词原文由平台锁定；你输出 ${creativeTextFieldsText('、')} 共 ${CREATIVE_TEXT_FIELDS.length} 个文字字段，以及枚举选择器（①②③ 按需附带，普通镜头不需要时一律不输出；④ 每镜必填；禁止输出除此之外的其他字段）：① "propStates"：只写本镜发生状态变化的道具对象（如 {"道具名":"key"}，key 取道具【可用状态】里的 key，含默认态 key）；② "characterPresence"：只给非完整画内形态的角色标注，数组元素 {"name":"角色名","mode":"partial","parts":["back_of_head"],"sameInstance":true} 或 {"name":"角色名","mode":"offscreen"}（mode 只取 partial/offscreen/full；partial 必须给非空 parts 与 sameInstance:true；正常画内角色不必列）；③ "relations"：仅当本镜有角色被场景物/道具遮挡只露局部时输出 [{"a":"被遮挡角色名","type":"occluded_by","phase":"start","b":"遮挡物名称","aPart":"可见局部标识"}]（type 这里只用 occluded_by；b 用场景/道具中实际存在的遮挡物名；aPart 从 ${Object.keys(OCCLUSION_PART_EN).join('、')} 中选）。**不再输出 initialState / finalState / finalLight / actionIntent.stateChanges 等结构表**——开场进镜态与末帧状态由平台按你的文字派生；上述三个可选键只是机器可读的枚举选择器，物理与画面事实仍必须完整写进 description/actionNote/finalFrame 文字。④ "visibleScope"（**本镜有角色时必填**；纯道具/环境空镜不输出）：本镜画面把**主体**拍到哪一档，只能填「细节、局部、上半、大部、全貌、全貌+环境」之一——细节=只拍到一小块（眼/唇/爪尖/纹理）；局部=主体的一部分（头肩/物件一角）；上半=主体上半（头胸）；大部=主体大半（腰上）；全貌=主体完整入画；全貌+环境=主体与所处环境同框。声明必须覆盖 description/actionNote/finalFrame 里**要求入画**的范围：例如写了「空手垂立于身侧」就至少是「大部」，写了「腰带/靴子」就至少是「大部」。平台按这份声明核对本镜景别装不装得下（超出上限即打回重写）。
【开场结构】本镜开场（进镜态）由平台按上镜末帧与【本段调度卡】派生，你不输出结构。${storyboardCreativeScopeRule()}转场=${p.transitionIn || p.transition_in || '原稿未填'}。${segmentHead && /【人物初始位】/.test(blockingPlan) ? '本镜是本段第一镜：开场状态以调度卡【人物初始位】为准，description 第一帧里每个角色的位置、姿态与持物都必须与它一致；本镜要发生的动作（捡起、拿起、走到、转身等）在第一帧尚未发生，不要提前写进 description，过程由 actionNote 写出。' : canInheritWorldState(p, prev) ? '本镜为同空间同机位的完整承接，开场沿用上镜动作末态。' : '按本镜机位建立开场画面。硬切、换空间、换机位和匹配切不能复制旧画面侧位与旧空间依托物；同空间只保留上一镜已完成的动作结果，不把人物重置到调度卡初始姿态。'}故事仍在场但当前不可见的角色可在文字里注明画外，不因此新增 characters。
【在场形态】${storyboardCharacterScopeRule()}名单中的每个名字必须来自资产清单，不得新增角色。
【画面】description 用 3-6 句写本镜**第一帧正在进行中的画面**——不是摆好姿势等人拍照的静态清单。写每个画内角色此刻**正在做什么**、手与身体停在哪个位置、脸上什么表情、光从哪个方向落在什么位置、背景里有什么在动或有层次。❌「两人保持静止的睡姿，面部表情平和放松」「双手自然放在身侧」—✅「一二的脸正压着布布的脸颊，被子随呼吸轻微起伏，床头墙上是深色阴影」。不写镜内动作的起点与终点（动作过程归 actionNote），也不写「营造出…氛围／画面充满…张力」这类观感总结——只写屏幕上看得见的东西。资产名用 @点名；不得新增资产。description/actionNote 必须使用与剧本片段相同的语言；中文剧本禁止写成英文。
【人物状态】剧本片段写明的人物状态（睁眼/闭眼/姿态/位置）一律照原文写，不得改写：闭眼角色有台词时只写嘴部开合，不得为了口型可见把眼睛改成睁开；确实无法兼顾就保留原文状态、只描述嘴部动作。
【画面写法规则（分镜规则·十七、画面内容约束，逐条遵守）】
${promptBlocks.writing}
${promptBlocks.acting}【平台口径覆盖】本模板不输出 initialState / finalState 结构表——进镜态与末帧由平台按你的文字派生。你只需把状态变化过程写进 actionNote、把最后一刻的画面写进 finalFrame；description 只写开场那一帧。三栏必须接得上：某个角色在 finalFrame 里的画面位置（左/中/右）、姿态或持物与开场不同时，要在 actionNote 既有的动作过程里带出他怎样从开场状态变过去（如「走到纸卷旁捡起」「转身递出」），不要为这段位移另起一个主动作；若画面位置的变化是镜头自己在动（摇/移/跟）造成的，不要写成人物位移。开场与末帧位置相同的角色，不要在 actionNote 里写位移。本章中「禁模糊方位词左边/右边」只约束人物相对位置关系，finalFrame 里的画面左/中/右位置仍须按契约写明；背景环境行为只用场景既有元素或自然动态（如帘动/风扇转），不得新增资产清单外的角色。
${PARTIAL_SUBJECT_AND_CROWD_RULE}
【动作】${timingPlanValue(p.timingPlan ?? p.timing_plan_json) ? `本镜已启用导演时间计划，actionNote 只写该计划内的完整动作过程，不写秒数；沿用这些相对阶段，不增添独立主动作：${JSON.stringify(timingPlanValue(p.timingPlan ?? p.timing_plan_json).events)}。` : (Number(p.duration) < Math.ceil(Number(config.storyboard?.beatSecMin) || 2.0) ? '亚秒短镜（不足一个动作拍）不写 At 时间戳拍点，actionNote 只写表情/视线级的静态变化；' : `actionNote 从本镜 0 秒起写拍点，只放一个主动作，计划要求/剧情需要的反应必须落地；总拍点（含台词）最多 ${Math.max(1, Math.floor((Number(p.duration) || 2) / 2))} 个，超过必须合并删减；`)}时间计划里每个事件 subjects 点名的角色，actionNote 必须有对应的可见动作或保持；goal 反应段点名的接收者即使只是停顿/未回应/继续注视，也要以该角色为主语写一拍，不能只写发起者。有画内台词必须写嘴随台词开合的可见过程，结尾保持动作或明确收势，禁止空转。
【可见动作结果】${timing ? '各阶段的 visibleEvidence 是必须拍清的画面目标。把发生过程及可见结果自然写在 actionNote 中，不必复制目标措辞。不可省略或反转动作。' : ''}
【台词语气】${timing ? '规划已按锁定语气计算台词长度，dialogue 返回 []。' : 'dialogue 只按原顺序返回 [{"character":"说话人","tone":"2-8字声学递送状语"}]；不得返回或改写 text，不得增删句、换说话人；无台词返回 []。'}
【人声】humanVoice 写台词之外的表演性人声（喘息/惊呼/低鸣/哽咽/喉咙滚动的呜咽等），一句话，作为成片音轨的表演指令；本镜没有就输出空字符串；不得重复台词内容。
【音效】soundEffects 写本镜新增的声音（分镜规则·十八：音效与人声分别标注，不能混写）：环境声与动作音，如脚步声、门吱呀声、物件落地声，也包括画外传来的声音。剧本片段或叙事任务里点名的声音必须写进来；只写本镜新出现的声源，不重复段级环境底噪，不写台词、不写人声（人声归 humanVoice）、不写任何背景音乐；本镜没有就输出空字符串。不得把音效写成 dialogue 里的台词行。
【末帧】finalFrame 必填：一句话中文，写本镜最后一刻的画面——逐个写出画内角色此刻在画面左/中/右的位置、姿态、朝向与持物，并写明光位（色温 + 方向，如「暖光自画面左打来」）；不用 @ 引用，不写镜头语言（景别/运镜/焦段），不写英文。${hasBoundFacts ? `
【剧本合同】本镜承接拍点的下列事实是合同条款，必须全部表达在 description / actionNote 的文字里，不得改写或省略；不要求输出 relations / factBindings 等结构化承载声明：\n${factLines.join('\n')}\n【导演自由范围】机位/景别/运镜/光色与非冲突表演细节可自由发挥；不得新增角色、角色实例或剧本没有的接触关系。` : ''}${retryNote}`,
    },
    {
      role: 'user',
      content: [
        `【本镜锁定骨架】\n镜号：${shotNumber || p.shotNumber || ''}\n时长：${p.duration}s（固定）\n景别/机位/俯仰：${[p.shotType, p.cameraAngle, p.cameraElevation].filter(Boolean).join(' / ') || '辅助镜沿用计划选型'}\n焦段：${p.lens || '按场景与景别适配'}\n运镜：${p.cameraMovement || p.camera_movement || '（计划未指定，按固定理解）'}（仅供把握开场画面的取景范围；镜头运动本身不得写进 description/actionNote）\n色彩与光位：${p.colorLighting || '沿用场景资产光位，不得自造基调'}\n动作意图：${p.actionIntent ? `${p.actionIntent.subject || ''} ${p.actionIntent.action || ''} ${p.actionIntent.target ? `→ ${p.actionIntent.target}` : ''}` : '按剧本片段与表演行执行'}\n${p.cameraAngle === '过肩' ? '本镜锁定过肩：description 必须明确谁的肩背/后脑作前景、焦点落在谁身上。' : ''}\n剧本片段：${p.scriptSpan || ''}\n${facts.length ? `承接拍点：${facts.map((b) => `#${b.ordinal} [${b.kind === 'freeze' ? '定格' : b.kind === 'dialogue' ? '台词' : '动作'}] ${b.sourceText}`).join(' ｜ ')}\n` : ''}拍摄意图：${p.visualIntent || p.purpose || ''}\n叙事任务：${p.purpose || ''}\n表演行：${p.goal || ''}\n情绪基调：${p.emotionTone || ''}\n画面内角色：${(p.characters || []).join('、')}\n场景：${(p.sceneAssets || []).join('、')}\n道具：${(p.propAssets || []).join('、')}`,
        Array.isArray(p.dialogue) && p.dialogue.length ? `【锁定台词】\n${p.dialogue.map((d, i) => `${i + 1}. ${d.character}：${d.text}（offscreen=${!!d.offscreen}）`).join('\n')}` : '',
        timing?.director ? `【本镜导演决策】视点：${timing.director.viewpoint}\n构图：${timing.director.composition}\n只提供本镜拍点应揭示的信息。` : '',
        locationRefs.length ? `【本场已绑定位置引用（只引用，不重建）】\n${JSON.stringify(locationRefs)}` : '【本场位置引用】当前无已确认的局部位置目录，supportRef 未知时省略，不编造家具或引用。',
        blockingPlan ? `【本段调度卡 · 段首空间与站位参考】\n${blockingPlan}\n${frameSideConversionRule()}` : '',
        previousPhysical?.finalState?.length ? `【本场最后已确认物理状态（仅事实承接，不表示本镜同框）】\n${JSON.stringify(previousPhysical.finalState.filter((entry) => (p.characters || []).includes(entry.name)))}\n临时画外不抹去已知物理状态；已登记动作改变而新值未知的字段已从台账删去，不据此补造。` : '',
        prev ? `【上一镜衔接】最终画面：${prev.finalFrame || prev.final_frame || ''}\n收尾状态：${prev.worldStateOut || prev.world_state_out || ''}` : '',
        next ? `【下一镜衔接】入场状态：${next.worldStateIn || next.world_state_in || ''}` : '',
        instruction ? `【本次创作指令】\n${instruction}` : '',
      ].filter(Boolean).join('\n\n'),
    },
  ]
}

export async function generateStoryboard(script, style = config.defaultArtStyle, assets = null, options = {}) {
  const assetMaps = assets ? buildAssetMaps(assets) : null
  const knownPropNames = Array.isArray(assets?.props) ? new Set(assetMaps.props.values()) : null
  // P1 第二刀：finalState 渲染用中文名→英文名映射（无英文名的角色回退中文名——
  // 已声明资产名保留中文是 finalFrameHasUndeclaredChinese 的合法口径）。
  const finalStateNameEnOf = (zhName) => {
    const n = String(zhName || '').trim()
    for (const c of assets?.characters || []) {
      if (String(c?.name || '').trim() === n) {
        const en = String(c?.name_en || c?.nameEn || '').trim()
        return en || n
      }
    }
    // 道具名同映射（2026-11-11 ep48 镜1-5 实证）：holding 中文道具名在翻译失败/降级时
    // 留中文进末帧出片句（"holding the 被单"——汉字会被当台词念）。此前靠翻译器顺带
    // 英文化掩盖缺口，翻译一失败就暴露。
    for (const p of assets?.props || []) {
      if (String(p?.name || '').trim() === n) {
        const en = String(p?.name_en || p?.nameEn || '').trim()
        return en || n
      }
    }
    return n
  }
  // 补全判据（2026-11-13 治本）：角色是否在资产清单内——finalState 里出现的合法角色
  // 据此补入 characters（见 renderStoryboardFinalStates 的 isKnownCharacter 参数）。
  const knownCharNames = new Set((assets?.characters || []).map((c) => String(c?.name || '').trim()).filter(Boolean))
  const isKnownCharacter = (name) => knownCharNames.has(String(name || '').trim())
  // 剧本「时长：N秒」标注 = 全集总时长预算（分镜侧唯一事实源，parseScriptDurationBudget）。
  // 场块内有本场标注的，分场路径按场块解析（下 generateSceneAt）；只有头块标注的，回退整场值。
  const wholeBudget = parseScriptDurationHint(script)
  // 主生成只产中文创作字段。
  // Skill 规则按任务使用；方法论服从快照原文，格式/物理边界服从契约。
  // 计划层规则按场路由（2026-12-27）：场内根据拍点/演员上下文裁剪，见 planRuleContextOf。
  const RULE_ASSEMBLY_VERSION = 2
  const skillRules = loadSkillRules()
  const planRuleContextOf = (scope) => {
    if (!config.storyboard?.ruleRouting) return {}
    const beats = Array.isArray(scope?.beats) ? scope.beats : []
    if (!beats.length) return {}
    const hasDialogue = beats.some((beat) => beat?.kind === 'dialogue')
    const actors = new Set()
    for (const name of Array.isArray(scope?.cast) ? scope.cast : []) {
      const v = String(name || '').trim()
      if (v) actors.add(v)
    }
    for (const beat of beats) {
      for (const name of Array.isArray(beat?.actors) ? beat.actors : []) {
        const v = String(name || '').trim()
        if (v) actors.add(v)
      }
    }
    return { hasDialogue, ...(actors.size === 1 ? { singleActor: true } : {}) }
  }
  const buildCreativeCombatBlock = (mode) => mode === 'xuanhuan'
    ? `\n<skill_combat_xuanhuan_rules>\n${skillRules.combatXuanhuan}\n</skill_combat_xuanhuan_rules>\n【本场判为玄幻/仙侠档（R3）——以上玄幻打戏专档为 R3 打斗域的唯一权威（三轮攻守换位 / 13 种三层复合元素 / 大场面比例尺 / 阵营色锁；大场面与术法对轰按档放行）。打斗镜的设计必须逐条遵守；文戏镜仍以分镜规则为准。】\n`
    : mode === 'real'
    ? `\n<skill_combat_real_rules>\n${skillRules.combatReal}\n</skill_combat_real_rules>\n【本场判为写实/现代档（R1）——以上写实打戏专档为 R1 打斗域的唯一权威（11 环动力链 / 招式序列化 / 防守三态 / 合规转译 / 多人调度；允许克制收势或悬念收尾）。打斗镜的设计必须逐条遵守；文戏镜仍以分镜规则为准。】\n`
    : mode === 'general'
    ? `\n<skill_combat_rules>\n${skillRules.combat}\n</skill_combat_rules>\n【本场含打斗——以上打戏方法论为打斗域的唯一权威规则（构思层先行 / 黄金颗粒度 / 一镜一动一反馈 / 尺度四件套 / 五维交替 / 豁免表按戏型放行），打斗镜的设计必须逐条遵守；文戏镜仍以分镜规则为准。】\n`
    : ''
  const buildAndRun = async (retryNote, singleShotPlan) => {
    const assetListPrompt = buildAssetListPrompt(assets, '', { context: singleShotPlan })
    // 创作层打戏档：A（默认）沿用 scriptSpan+visualIntent+purpose 逐镜判；B（creative-slim）场级定档 + 本镜 scriptSpan/action 判。
    const creativeVariant = normalizeCreativeRuleVariant(singleShotPlan?.creativeRuleVariant || options.creativeRuleVariant)
    const planned = singleShotPlan.current || {}
    const combatDecision = resolveCreativeCombatDecision({
      variant: creativeVariant,
      current: planned,
      style,
      sceneCombatStyleTag: singleShotPlan?.sceneCombatStyleTag || '',
    })
    const combatBlock = buildCreativeCombatBlock(combatDecision.mode)
    const creativeTextBlocks = selectCreativeRuleBlocks({
      writingRules: creativeWritingRules(),
      actingRules: actingExecutionRules(),
      antiMorphText: antiMorphDriftRule(),
      skillRules,
      variant: creativeVariant,
      current: planned,
    })
    const messages = buildShotCreativeMessages({
      current: singleShotPlan?.current,
      shotNumber: singleShotPlan?.shotNumber,
      blockingPlan: singleShotPlan?.blockingPlan,
      segmentHead: singleShotPlan?.segmentHead === true,
      prev: singleShotPlan?.prev,
      style,
      assetListPrompt,
      combatBlock,
      renderMediumRule: flatMediumCreativeRule(assets, singleShotPlan?.current),
      retryNote,
      beatFacts: singleShotPlan?.beatFacts || [],
      locationRefs: singleShotPlan?.locationRefs || [],
      previousPhysical: physicalStatePrevious(singleShotPlan?.previousShots || (singleShotPlan?.prev ? [singleShotPlan.prev] : []), singleShotPlan?.current || {}),
      creativeTextBlocks,
    })

    // 截断感知预算递增：思考型中继 + 整集分镜 JSON 可超 24000 预算（2026-10-08 四连调用
    // out 全部顶满 24000、JSON 拦腰截断实证）。finish_reason=length 时翻倍重试一次（封顶 64000）；
    // 日常调用零变化。
    let sbBudget = Math.max(1000, Number(config.storyboard.maxOutputTokens) || 24000)
    let sbResult = null
    for (let budgetTry = 0; budgetTry < 2; budgetTry++) {
      sbResult = await chatCompletion(messages, {
        temperature: 0.5,
        maxTokens: sbBudget,
        responseFormat: { type: 'json_object' },
        timeoutMs: config.timeouts.llm.longScript,
        // 瞬时错误重试（2026-11-10 ep48 实证）：上游网关（Cloudflare 前置）过载时返回
        // 524（源站 ~100s 未响应），此前 maxAttempts:1 → 一次 524 直接打死整单提取
        //（当日 12:45 单镜调用 127s 收到 524 HTML 错误页，整集作废）。重试循环只对
        // timeout/network/rate_limit/server 家族生效，content/auth 类仍一枪判死不加费。
        maxAttempts: 2,
        retryBudgetMs: config.timeouts.llm.longScript * 2,
        disableThinking: true,
        stream: true,
        returnMeta: true,
        usageContext: { task: 'storyboard', episodeId: options.episodeId },
      })
      const finish = String(sbResult?.finishReason || '')
      if ((finish === 'length' || finish === 'max_tokens') && budgetTry === 0) {
        sbBudget = Math.min(sbBudget * 2, 64000)
        console.warn(`[generateStoryboard] 输出截断（finish_reason=${finish}）：预算翻倍至 ${sbBudget} 重试一次`)
        continue
      }
      break
    }
    const text = sbResult?.text ?? ''

    // Fix1（2026-11-10）：finalState 契约失手信息透出给调用方（finalStateSkips）——
    // 顺序管线据此定向重试；finalStateSkipped 告警由调用方在重试耗尽后发（避免重试
    // 过程中产生重复告警）。
    let finalStateSkips = []
    // 语义结构（在场形态/进镜态）契约失手走定向重试通道（semanticSkips）——
    // 2026-11-22 减法第一刀后错误清单只来自在场形态与进镜态校验。
    let semanticSkips = []
    // 景别 × 主体可见范围（visibleScope）：走独立轻量重试（scopeIssues），不进 semanticSkips——
    // 后者两轮失败会 throw 中止整场提取，单镜可见范围声明失手不该让 C 端整场分镜作废。
    let scopeIssues = []
    // P1（2026-11-21 治本）：finalLight 原值在渲染后即被删除（renderFinalState delete），
    // 落库门禁须赶在渲染前取值。提示词已写「必填」但模型系统性忽略（ep48 实证 12/12
    // 全空 → FINAL_FRAME_LIGHTING_ANCHOR_MISSING ×12 + 跨镜光位互跳 ×3）。
    let finalLightRaw = ''
    // 2026-11-22 第二次减法：本次解析是否走了老结构化状态契约（模型仍自吐
    // initialState/finalState/characterPresence）。只有结构化路径才渲染首末帧、才可能产生
    // finalStateSkips / semanticSkips；文本路径（新契约）全程零结构 → 零重试、零告警。
    let structuredStatesUsed = false
    const parseStoryboardJson = async (raw) => {
      const jsonStr = extractFirstJson(raw)
      if (jsonStr) {
        try {
          let parsed = JSON.parse(jsonStr)
          if (singleShotPlan) {
            const p = singleShotPlan.current || {}
            const creative = parsed?.shot || parsed
            // 兼容分支仅限「模型没给 finalFrame 文本、只给了结构数组」的兜底：现行创作契约的
            // characterPresence 是合法枚举选择器，模型在给出 finalFrame 文本时顺带自吐 initialState
            // 也不代表切换老契约——若切进老校验会因 initialState 枚举/必填连坐把整集 throw（实测
            // ep51/52 真实提取 12 次中 8 次死于此）。有 finalFrame 文本一律走文本路径。
            const hasStructuredStates = !String(creative?.finalFrame || '').trim()
              && (Array.isArray(creative?.finalState) || Array.isArray(creative?.initialState))
            structuredStatesUsed = hasStructuredStates
            // 必填判据：description/actionNote 恒定必填；末帧要么给文本（新契约），要么给
            // finalState 结构（老契约）。缺则 throw，走既有 JSON/契约重试通道。
            if (!creative || typeof creative !== 'object' || !String(creative.description || '').trim() || !String(creative.actionNote || '').trim()
              || (!hasStructuredStates && !String(creative.finalFrame || '').trim())) {
              throw new Error('单镜创作结果缺少 description/actionNote/finalFrame')
            }
            // 语气按锁定台词的顺序合并；模型没有修改原文、说话人、offscreen 与时间轴的通道。
            const tones = Array.isArray(creative.dialogue) ? creative.dialogue : []
            const dialogue = (Array.isArray(p.dialogue) ? p.dialogue : []).map((line, index) => ({
              ...line,
              tone: String(p.timingPlan ? line.tone || '' : tones[index]?.tone || line.tone || '').trim(),
            }))
            if (hasStructuredStates) {
              const presenceScope = { characters: toNameArr(p.characters), characterPresence: creative.characterPresence, initialState: creative.initialState,
                finalState: normalizeFinalStateEntries(creative.finalState) }
              // 与末帧渲染/资产挂载同一口径，先核对明确可见的已登记角色，再校验形态。
              // 只补名单，不推断 mode；未登记角色和缺形态仍报错。
              mergeContinuityPresenceCharacters({ scenes: [{ shots: [presenceScope] }] }, { knownCharacters: knownCharNames })
              const semantics = normalizeShotSemantics(creative, {
                characters: presenceScope.characters,
                knownCharacters: new Set((assets?.characters || []).map((c) => String(c?.name || c).trim())),
                requireComplete: true,
                beatFacts: singleShotPlan.beatFacts || [],
                fields: {
                  description: String(creative.description || ''),
                  actionNote: String(creative.actionNote || ''),
                  finalState: JSON.stringify(creative.finalState || []),
                },
              })
              const openingState = lockedWorldStateIn(p, singleShotPlan.prev, singleShotPlan.blockingPlan, p.characters, creative,
                { segmentHead: singleShotPlan.segmentHead === true, history: singleShotPlan.previousShots || (singleShotPlan.prev ? [singleShotPlan.prev] : []) })
              if ((p.characters || []).length && !openingState && !Array.isArray(creative.initialState)) semantics.errors.push('本镜缺少 worldStateIn 进镜态，不能用上镜旧画面代替')
              if (semantics.errors.length) {
                semanticSkips = [{ shotNumber: singleShotPlan.shotNumber, errors: semantics.errors }]
                console.warn(`[generateStoryboard] 镜 ${singleShotPlan.shotNumber} 语义结构契约失手：${semantics.errors.join('；')}`)
              }
              const merged = {
                ...mergeCreativeFields(p, creative),
                ...(creative.initialState !== undefined ? { initialState: normalizeFinalStateEntries(creative.initialState) } : {}),
                characters: presenceScope.characters,
                dialogue,
                finalState: presenceScope.finalState,
                finalLight: String(creative.finalLight || '').trim(),
                worldStateIn: openingState,
                // 合法语义条目先规整；错误清单透出，由逐镜管线纠偏并拒绝不合格结果。
                relations: semantics.relations,
                characterPresence: semantics.presence,
                factBindings: semantics.bindings,
              }
              finalLightRaw = String(merged.finalLight || '').trim()
              if (p.timingPlan) {
                merged.timingPlan = bindDirectorTiming(merged, p.timingPlan)
                const timingIssues = shotTimingEvaluation(merged)?.errors || []
                if (timingIssues.length) {
                  throw Object.assign(new Error(timingIssues.join('；')), { code: 'DIRECTOR_TIMING_CONFLICT' })
                }
              }
              const states = validateShotStates(merged, { characters: merged.characters, knownCharacters: knownCharNames, knownProps: knownPropNames,
                locationRefs: singleShotPlan.locationRefs || [], previousShot: physicalStatePrevious(singleShotPlan.previousShots || (singleShotPlan.prev ? [singleShotPlan.prev] : []), merged),
                continuousWorld: singleShotPlan.continuousWorld === true && parseTransition(p.transitionIn ?? p.transition_in).technique?.id !== 'ellipsis' })
              // 解析后的物理事实先落回结构，再派生首末帧；省略字段不抹去已知覆盖。
              if (!states.errors.length) {
                merged.initialState = states.initial.entries
                merged.finalState = states.final.entries
              }
              if (!Array.isArray(creative.initialState)) states.errors.push({ code: 'INITIAL_STATE_REQUIRED', message: '新创作镜头必须输出 initialState 数组；不能用旧文本或上镜画面代替' })
              if (states.errors.length) semanticSkips = [{ shotNumber: singleShotPlan.shotNumber,
                errors: [...new Set([...(semanticSkips[0]?.errors || []), ...states.errors.map((issue) => issue.message)])] }]
              parsed = { scenes: [{ locationRefs: singleShotPlan.locationRefs || [], segments: [{ overallSoundscape: String(singleShotPlan.overallSoundscape || ''), nonDiegeticMusic: String(singleShotPlan.nonDiegeticMusic || ''), blockingPlan: singleShotPlan.blockingPlan || '', shots: [merged] }] }] }
            } else {
              // 文本路径（新契约）：只采文本字段。末帧一句话同时落 finalFrame 与 worldStateOut
              // （同源派生，两列不可能互相矛盾）；worldStateIn 由调度卡/上镜末态派生。
              // 不产 initial/final_state_json、character_presence、relations/factBindings、finalLight。
              const finalFrame = String(creative.finalFrame || '').trim()
              const openingState = lockedWorldStateIn(p, singleShotPlan.prev, singleShotPlan.blockingPlan, p.characters, creative,
                { segmentHead: singleShotPlan.segmentHead === true, history: singleShotPlan.previousShots || (singleShotPlan.prev ? [singleShotPlan.prev] : []) })
              const merged = {
                ...mergeCreativeFields(p, creative),
                characters: toNameArr(p.characters),
                dialogue,
                finalFrame,
                worldStateOut: finalFrame,
                worldStateIn: openingState,
                // 显式空语义数组（2026-11-22 第二刀）：保存端对语义三列走 COALESCE，
                // 缺键会连同名旧列一起保留（原地重生成实测：presence/facts/relations 残留旧结构）。
                // 显式 [] 落 '[]' = 按既有约定「显式清空」。
                // 枚举选择器：只落经校验的合法条目；未提供则 []（显式清空残留旧结构）
                relations: normalizeRelations(creative.relations).relations,
                characterPresence: normalizePresence(creative.characterPresence, {
                  characters: toNameArr(p.characters), knownCharacters: knownCharNames, requireComplete: false,
                }).presence,
                factBindings: [],
              }
              // 景别 × 主体可见范围（方案 A · 通用版）：序数比较，零文本反推。
              // 越界 / 非法 / 有角色却漏声明 → 交 scopeIssues 轻量重试 1 次，仍不合格保留首稿+告警（不中止整场）；
              // 无角色镜不判。合法声明写入 merged.visibleScope（越界值不写入，避免把坏声明落库后扫描报错）。
              const scopeCheck = checkVisibleScope({
                shotType: p.shotType ?? p.shot_type,
                raw: creative.visibleScope,
                hasCharacter: toNameArr(p.characters).length > 0,
              })
              if (!scopeCheck.skipped) {
                const list = [...scopeCheck.errors]
                if (!scopeCheck.scope && !scopeCheck.errors.length) list.push('有角色镜未输出 visibleScope（只能填 细节/局部/上半/大部/全貌/全貌+环境 之一）')
                scopeIssues = list
              }
              if (scopeCheck.scope && !scopeCheck.errors.length) merged.visibleScope = scopeCheck.scope
              if (p.timingPlan) {
                merged.timingPlan = bindDirectorTiming(merged, p.timingPlan)
                const timingIssues = shotTimingEvaluation(merged)?.errors || []
                if (timingIssues.length) {
                  throw Object.assign(new Error(timingIssues.join('；')), { code: 'DIRECTOR_TIMING_CONFLICT' })
                }
              }
              parsed = { scenes: [{ locationRefs: singleShotPlan.locationRefs || [], segments: [{ overallSoundscape: String(singleShotPlan.overallSoundscape || ''), nonDiegeticMusic: String(singleShotPlan.nonDiegeticMusic || ''), blockingPlan: singleShotPlan.blockingPlan || '', shots: [merged] }] }] }
            }
          }
          // P1 第二刀（2026-11-09）：主生成也走 finalState 结构渲染——LLM 只输出末帧
          // 结构数组，worldStateOut/finalFrame 两列由渲染器确定性生成
          // （一致性由构造保证）。结构非法的镜保留 LLM 手写三列（旧链路兜底，词表机检
          // 与告警链兜底），不炸流程；正常镜零行为差异。
          // 2026-11-22 第二刀：文本路径没有结构可渲染，整段渲染/形态/光位门禁一律跳过——
          // 缺结构不得产生任何重试或告警（结构化老路径保留，行为不变）。
          if (!singleShotPlan || structuredStatesUsed) {
            const openingResult = renderStoryboardInitialStates(parsed, { nameEnOf: finalStateNameEnOf, isKnownCharacter, knownProps: knownPropNames })
            if (singleShotPlan && openingResult.skippedShots?.length) semanticSkips = [{ shotNumber: singleShotPlan.shotNumber, errors: [...new Set([...(semanticSkips[0]?.errors || []), ...openingResult.skippedShots.flatMap((issue) => issue.errors || [issue.reason])])] }]
            const renderResult = renderStoryboardFinalStates(parsed, { nameEnOf: finalStateNameEnOf, isKnownCharacter, knownProps: knownPropNames })
            if (singleShotPlan) {
              const shot = parsed.scenes?.[0]?.segments?.[0]?.shots?.[0]
              const presence = normalizePresence(shot?.characterPresence, { characters: shot?.characters || [], knownCharacters: knownCharNames, requireComplete: true })
              if (presence.errors.length) semanticSkips = [{ shotNumber: singleShotPlan.shotNumber, errors: [...new Set([...(semanticSkips[0]?.errors || []), ...presence.errors])] }]
            }
            finalStateSkips = renderResult.skippedShots || []
            // P1（2026-11-21 治本）续：finalLight 缺失按 finalState 契约失手处理，并入既有
            // Fix1 定向重试通道（buildFinalStateRetryNote 注记本就点名「finalLight 必填英文
            // 光位短语」）；重试稿补上即随结构渲染进 finalFrame。finalState 本身已失手的镜
            // 不重复登记（firstSkips 已含该镜，重试注记两要求同发）。
            if (singleShotPlan && !finalLightRaw
              && !finalStateSkips.some((s) => String(s.shotNumber) === String(singleShotPlan.shotNumber))) {
              finalStateSkips.push({
                shotNumber: String(singleShotPlan.shotNumber),
                reason: 'finalLight',
                errors: ['未输出 finalLight 英文光位短语（色温 + 方向，如 warm light from frame left）——末帧缺光位锚'],
              })
            }
            if (renderResult.skipped) {
              console.warn(`[generateStoryboard] finalState 契约失手跳过渲染 ${renderResult.skipped} 镜（${finalStateSkips.map((s) => `${s.shotNumber || '?'}:${s.reason}`).join('、')}）`)
            }
          }
          return normalizeStoryboard(parsed, { characters: assets?.characters || [], deriveDuration: false,
            normalizationScope: singleShotPlan ? 'shot' : 'document', isSegmentLast: singleShotPlan?.isSegmentLast !== false })
        } catch (parseError) {
          try {
            const dumpPath = path.join(tasksDir, `storyboard-raw-${Date.now()}.txt`)
            fs.mkdirSync(tasksDir, { recursive: true })
            fs.writeFileSync(dumpPath, raw)
            console.warn(`[generateStoryboard] JSON 解析失败，原始输出已存 ${dumpPath}:`, parseError.message)
          } catch {  }
          // 保留契约错误的 code，定向重试才不会把时间/状态问题当作 JSON 语法错误。
          throw parseError instanceof Error ? parseError : new Error(parseError.message || '无法解析分镜生成结果')
        }
      }
      try {
        const dumpPath = path.join(tasksDir, `storyboard-raw-${Date.now()}.txt`)
        fs.mkdirSync(tasksDir, { recursive: true })
        fs.writeFileSync(dumpPath, raw)
        console.warn(`[generateStoryboard] 输出中未提取到 JSON，原始输出已存 ${dumpPath}（长度 ${String(raw || '').length}）`)
      } catch {  }
      throw Object.assign(new Error('无法从模型输出中提取 JSON'), { code: 'no_json' })
    }

    const storyboard = await parseStoryboardJson(text)
      .catch((e) => ({ parseError: e }))
    if (storyboard.parseError) {
      return { storyboard: null, rawText: text, parseError: storyboard.parseError }
    }

    if (assetMaps) {
      const unmatched = []
      storyboard.scenes.forEach((scene, sceneIdx) => {
        ;(scene.shots || []).forEach((shot, shotIdx) => {
          const normalized = normalizeShotAssets(shot, assetMaps)
          if (normalized.droppedAssets) {
            const d = normalized.droppedAssets
            if (d.characters.length || d.scenes.length || d.props.length) {
              unmatched.push({
                shotNumber: normalized.shotNumber || `${sceneIdx + 1}-${shotIdx + 1}`,
                characters: d.characters,
                scenes: d.scenes,
                props: d.props,
              })
            }
          }
          scene.shots[shotIdx] = normalized
        })
      })
      // 承接镜在场角色程序补全：normalize 只做过滤（可删不可增），AI 在景别切换镜
      // 常把在场陪衬角色漏成视觉主体，此处按承接关系确定性补回（见函数注释）。
      // 补回在白名单内做（knownCharacters）：部位词/道具词不会混入 characters。
      mergeContinuityPresenceCharacters(storyboard, { knownCharacters: assetMaps.characters })
      return { storyboard, rawText: text, parseError: null, unmatched, finalStateSkips, semanticSkips, scopeIssues }
    }
    return { storyboard, rawText: text, parseError: null, unmatched: [], finalStateSkips, semanticSkips, scopeIssues }
  }

  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null
  const report = (payload) => {
    if (!onProgress) return
    try { onProgress(payload) } catch {  }
  }

  // 严格逐镜生成（2026-11-08）：计划调用只决定镜头边界与原文承接，不写完整镜头内容。
  // 随后每镜依次「单镜中文生成 → 单镜英文翻译/出口闸」，全部完成才进入下一镜。
  // 对白、动作和收势先走同一套镜内时间计划；结构校验通过后，再锁定镜长与镜头骨架。
  const planSegMin = Math.max(1, Number(config.storyboard?.durationMin) || 4)
  const planSegMax = Math.max(planSegMin, Number(config.storyboard?.durationMax) || 15)
  const planCutMin = Math.max(0.1, Number(config.storyboard?.cutDurationMin) || 0.33)
  const planCutMax = Math.max(planCutMin, Number(config.storyboard?.cutDurationMax) || 15)
  const preparePlanSegments = (segments, scope, diagnostics = []) => {
    const beatOrdinals = new Set(scope.beats.map((b) => b.ordinal))
    const previousOrdinals = new Set()
    let lastOrdinal = 0
    const prepared = segments.map((seg, segmentIndex) => {
      const shots = (Array.isArray(seg?.shots) ? seg.shots : []).map((shot, index) => {
        const ordinals = (Array.isArray(shot?.scriptBeatIds) ? shot.scriptBeatIds : []).map(Number)
        const shotLabel = `拍点 ${ordinals.join('、') || `第 ${segmentIndex + 1} 段第 ${index + 1} 镜`}`
        try {
          const rawRole = String(shot.shotRole || '').trim()
          if (!['主镜', '辅助镜'].includes(rawRole)) throw new Error(`计划第 ${index + 1} 镜缺少合法 shotRole（主镜/辅助镜）`)
          const shotRole = rawRole
          if (ordinals.some((ordinal, i) => ordinal < (i > 0 ? ordinals[i - 1] : lastOrdinal))) {
            throw new Error('镜头安排打乱了原文拍点顺序')
          }
          const timing = prepareDirectorShot(shot, { sceneText: scope.text, beatOrdinals, previousOrdinals })
          const skeleton = {
            ...shot,
            ...timing,
            shotRole,
            actionIntent: normalizeActionIntent(shot.actionIntent),
          }
          // 机位由计划层直接选型（2026-11-22 情绪锚点退役）：不再由锚点反推覆盖。
          if (!String(skeleton.shotType || '').trim() || !CAMERA_ANGLE_VALUES.includes(skeleton.cameraAngle)) {
            throw new Error(`计划第 ${index + 1} 镜必须提供合法景别与机位（当前景别=${JSON.stringify(skeleton.shotType || '')}，机位=${JSON.stringify(skeleton.cameraAngle || '')}；合法机位=${CAMERA_ANGLE_VALUES.join('、')}）。cameraAngle 不得填组合值`)
          }
          if (!String(skeleton.cameraElevation || '').trim()) skeleton.cameraElevation = '平视'
          if (!String(skeleton.spaceType || '').trim()) {
            const firstScene = (skeleton.sceneAssets || []).map((n) => (assets?.scenes || []).find((s) => String(typeof s === 'string' ? s : s?.title || s?.name || '') === String(n))).find(Boolean)
            const assetSpace = String(typeof firstScene === 'object' ? firstScene?.space_type || firstScene?.spaceType || '' : '').trim()
            if (/^(S[1-4]|O[12]|X)$/.test(assetSpace)) skeleton.spaceType = assetSpace
          }
          return skeleton
        } catch (error) {
          diagnostics.push(`${shotLabel} 的镜头计划：${error.message}`)
          return null
        } finally {
          // 继续核对后镜时保留原计划顺序；任一责任镜失败都会阻止整份计划进入创作。
          for (const ordinal of ordinals) previousOrdinals.add(ordinal)
          lastOrdinal = ordinals.at(-1) ?? lastOrdinal
        }
      })
      // 连排在骨架期核销：第三镜仍同「景别+机位+俯仰」时重规划，不把非法骨架送入逐镜层。
      for (let i = 2; i < shots.length; i++) {
        if (shots.slice(i - 2, i + 1).some((shot) => !shot)) continue
        const signature = (s) => [s.shotType, s.cameraAngle, s.cameraElevation].map((v) => String(v || '').trim()).join('|')
        if (signature(shots[i]) !== '||' && signature(shots[i]) === signature(shots[i - 1]) && signature(shots[i]) === signature(shots[i - 2])) {
          diagnostics.push(`第 ${segmentIndex + 1} 段计划第 ${i - 1}-${i + 1} 镜连续三镜同景别/机位/俯仰，请更换其中一镜的选型`)
        }
      }
      return { ...seg, shots }
    })
    if (diagnostics.length) {
      const issues = [...new Set(diagnostics)]
      throw Object.assign(new Error(issues.join('；')), { diagnostics: issues })
    }
    return prepared
  }
  const planDurationViolations = (segments) => segments.flatMap((seg, i) => {
    const parts = (seg.shots || []).map((s) => Number(s.duration) || 0)
    const sum = Math.round(parts.reduce((n, d) => n + d, 0) * 1000) / 1000
    return sum < planSegMin || sum > planSegMax ? [`第 ${i + 1} 段 ${sum}s（${parts.join('+')}s）不在段边界 ${planSegMin}-${planSegMax}s；镜长由平台按内容推导、不能改秒数：请把装不进任何段的小镜内容并入相邻镜，或把超长镜按台词/动作拆成两镜，不为凑段长拖长短镜`] : []
  })
  const validatePlanCausality = (segments, diagnostics) => {
    const previous = []
    for (const seg of segments) {
      for (const shot of seg.shots || []) {
        if (!shot || typeof shot !== 'object') continue
        const shotLabel = `拍点 ${Array.isArray(shot.scriptBeatIds) && shot.scriptBeatIds.length ? shot.scriptBeatIds.map(Number).join('、') : previous.length + 1}`
        const issues = validateActionIntent(shot, previous, { checkCamera: false, checkSpatial: false, requireSubjectKind: true })
        for (const issue of issues) diagnostics.push(`${shotLabel} 的计划动作因果不成立：${issue.message}`)
        // goal 在逐镜创作前已被锁定。必须在计划期用同一判据纠偏，不能留到保存后拦出片。
        const goals = validateStoryboardPerformance({ scenes: [{ shots: [shot] }] }, { singleShot: true })
          .errors.filter((issue) => issue.code === 'PERFORMANCE_GOAL_IS_STATE')
        for (const issue of goals) diagnostics.push(`${shotLabel} 的计划表演目标不可执行：${issue.message}`)
        previous.push(shot)
      }
    }
    for (const issue of directorPlanIssues(segments)) diagnostics.push(issue.message)
  }

  // extraNote（Fix3 · 2026-11-10）：覆盖缺口纠偏注记——计划漏了原文内容时由调用方
  // 构造（buildPlanCoverageRetryNote），追加到 user 消息尾部让重规划有的放矢。
  const sceneReviewContexts = new WeakMap()
  const sceneReviewOptions = async (scope) => {
    if (!sceneReviewContexts.has(scope)) sceneReviewContexts.set(scope,
      prepareSceneReview(scope, assets || {}, storyboardReviewOptions(options.episodeId, chatCompletion)))
    return sceneReviewContexts.get(scope)
  }
  // 计划层「空话」字段定向重写（2026-12-26）：只对命中字段做一轮 LLM 重写并逐条验收。
  // 失败安全：调用失败 / 解析失败 / 结果仍不达标 → 保留原文并告警，绝不抛错、绝不否决整场计划。
  const rewriteEmptyPlanTexts = async (shots, scope) => {
    const assetNames = new Set([
      ...knownCharNames,
      ...(assets?.scenes || []).map((s) => String((typeof s === 'string' ? s : s?.title || s?.name) || '').trim()),
      ...(assets?.props || []).map((p) => String((typeof p === 'string' ? p : p?.name) || '').trim()),
    ].filter(Boolean))
    const pending = []
    for (const shot of shots || []) {
      for (const item of planEmptyTextIssues(shot, assetNames)) {
        pending.push({ key: pending.length, shot, ...item })
      }
    }
    if (!pending.length) return
    let textByKey = new Map()
    try {
      const raw = await chatCompletion(buildPlanTextFixMessages(pending), {
        temperature: 0.3,
        maxTokens: 3000,
        responseFormat: { type: 'json_object' },
        timeoutMs: config.timeouts.llm.repair,
        disableThinking: true,
        usageContext: { task: 'storyboard-plan-text-fix', episodeId: options.episodeId, sceneIndex: scope.index },
      })
      const parsed = JSON.parse(extractFirstJson(raw))
      for (const f of Array.isArray(parsed?.fixes) ? parsed.fixes : []) {
        const k = Number(f?.key)
        const text = String(f?.text ?? '').trim().replace(/\s+/g, ' ')
        if (Number.isInteger(k) && k >= 0 && k < pending.length && !textByKey.has(k)) textByKey.set(k, text)
      }
    } catch (e) {
      console.warn(`[planSequentialScene] 第 ${scope.index} 场空话字段定向重写调用失败，保留原文：${e.message}`)
      recordAlert({
        episodeId: options.episodeId, source: 'storyboardPlanTextFix', level: 'warn',
        message: `第 ${scope.index} 场计划有 ${pending.length} 处计划文字过简（如「${pending[0].value}」），自动改写未成功，已保留原文继续生成——请核对这几镜的拍摄意图`,
        detail: pending.slice(0, 20).map((p) => `${p.field}: ${p.value}`).join('；'),
      })
      return
    }
    const { rewritten, left } = applyPlanTextFixes(pending, textByKey, assetNames)
    if (rewritten) console.log(`[planSequentialScene] 第 ${scope.index} 场计划空话字段定向改写 ${rewritten}/${pending.length} 处`)
    if (left.length) {
      recordAlert({
        episodeId: options.episodeId, source: 'storyboardPlanTextFix', level: 'warn',
        message: `第 ${scope.index} 场计划有 ${left.length} 处计划文字仍偏空（如 ${left.slice(0, 3).map((p) => `「${p.value}」`).join('、')}），已保留原文继续生成，请核对拍摄意图`,
        detail: left.slice(0, 20).map((p) => `${p.field}: ${p.value}`).join('；'),
      })
    }
  }

  // 项目命名别名（route 层按 project_asset_aliases 传入；缺省为空映射，不查库）。
  // 计划层资产归一用它把「剧本称谓/别名」对回清单主名，避免把可归一的名字当成清单外名字裁掉。
  const planAssetAliases = {
    characters: options.assetAliases?.character || {},
    scenes: options.assetAliases?.scene || {},
    props: options.assetAliases?.prop || {},
  }
  const planSequentialScene = async (scope, extraNote = '') => {
    const semanticOptions = await sceneReviewOptions(scope)
    const taskRules = storyboardRuleContext(skillRules, planRuleContextOf(scope))
    const assetListPrompt = buildAssetListPrompt(assets, '', { context: { scene: scope, beatFacts: scope.beats } })
    // 剧本合同化（批次2b）：本场有结构化拍点时，计划从「自由引用原文」升级为「选择拍点」——
    // 每镜声明承接哪些拍点（scriptBeatIds），全部拍点必须被承接。无持久拍点时仅使用
    // 当前场临时解析的序号，不生成数据库主键。
    // 自动候选只用于规划与核对，不写入已确认事实合同或数据库。
    const scopeBeats = semanticOptions.sourceBaseline.beats
    // 打戏切镜/景别规则前移到计划层：切点密度、景别机位交替在计划期定，创作层骨架已锁定改不了。
    // 与创作层同源 sceneCombatStyle / sceneHasCombat 词表；格式与段切边界仍由下方【计划硬约束】约束。
    const planCombatStyle = sceneCombatStyle(scope.text || '', style)
    const planCombatBlock = planCombatStyle === 'xuanhuan'
      ? `<skill_combat_xuanhuan_rules>\n${skillRules.combatXuanhuan}\n</skill_combat_xuanhuan_rules>`
      : planCombatStyle === 'real'
      ? `<skill_combat_real_rules>\n${skillRules.combatReal}\n</skill_combat_real_rules>`
      : sceneHasCombat(scope.text || '')
      ? `<skill_combat_rules>\n${skillRules.combat}\n</skill_combat_rules>`
      : ''
    const beatListBlock = scopeBeats.length
      ? `\n\n【本场剧本拍点（合同条款，共 ${scopeBeats.length} 个）】\n${scopeBeats.map((b) => `#${b.ordinal} [${b.kind === 'freeze' ? '定格' : b.kind === 'dialogue' ? '台词' : '动作'}] ${b.sourceText}${Array.isArray(b.facts) && b.facts.length ? ` ｜ 事实: ${b.facts.map((f) => factLabelZh(f)).join('; ')}` : ''}`).join('\n')}`
      : ''
    const messages = [
      {
        role: 'system',
        content: `你是电影分镜导演。本次只输出【拍摄计划】及事件依赖，不得输出完整画面描述、动作文案、末帧或英文提示词。只输出合法 JSON。
<skill_storyboard_rules>
${taskRules.plan}
</skill_storyboard_rules>
<skill_decision_rules>
${taskRules.decisionPlan}
</skill_decision_rules>
${taskRules.visualQualityPlan ? `<skill_visual_quality_rules>\n${taskRules.visualQualityPlan}\n</skill_visual_quality_rules>` : ''}
${planCombatBlock ? `${planCombatBlock}\n【打戏规则适用范围】以上打戏规则用于决定本场打斗镜的切点密度、景别机位交替与运镜选型；其输出格式、JSON 字段、时长与段/切边界一律服从下方【计划硬约束】与【时间排布】（不写 description、不写 At 时间戳或正文秒数）。文戏镜仍以分镜规则为准。` : ''}
<skill_blocking_rules>
${skillRules.blocking}
</skill_blocking_rules>
<skill_acting_rules>
${actingPlanningRules()}
</skill_acting_rules>
${assetListPrompt}
已注册场景来源ID（只作引用）：${JSON.stringify((selectStoryboardContextAssets(assets || {}, { scene: scope }).scenes || []).filter((row) => row && typeof row === 'object').map((row) => ({ id: row.id, name: row.title || row.name })))}
${styleLockRule(style, options.styleCategory || '')}
【计划硬约束】
1. 先找每个原文拍点必须让观众看到的变化，再决定景别、机位和切点。段 ${planSegMin}-${planSegMax} 秒、镜 ${planCutMin}-${planCutMax} 秒。若主拍法会遮住关键结果或装不下先后动作，可附一个覆盖同样内容的 alternativeSegments 数组（与 segments 同构），将接触、动作或反应改用前后镜交代；完整台词不得重复。系统按实际事件与台词用时校验，选择首个可执行方案。每段至少留一镜承担本段主要叙事。切点与镜数服务于叙事需要，不是拍点数量的机械映射：无位移冲突的静态/亲密/氛围戏优先单段少镜（可一镜到底），台词密集前置，段尾可用无动作的停留镜做氛围留白（数秒级，保留呼吸微动）；时长按事件真实所需分配——微动作（表情/视线/轻蹭/挪动）0.6-1 秒即可，大位移或姿态变化 2-4 秒，不为凑时长拖长事件；反应/视线/特写插入拍可用亚秒短切（${planCutMin}-1s，仅限无台词的短促画面；有台词的镜时长须装下完整台词）。亚秒短镜应在同一段内与其他镜混排，每段总时长仍须落在 ${planSegMin}-${planSegMax}s 内，不要把一串亚秒短镜单独凑成不足 ${planSegMin}s 的小段。唯一例外——剧本拍点明确写整屏「黑底白字」转场字卡时，该字卡拍必须单独成镜，不并入前后人物动作或台词镜：characters 填 []、dialogue 填 []（字卡文字只保留在该镜 scriptSpan 原文里，严禁写进 dialogue）、goal 填 ""、actionIntent 填 null、transitionIn 填 "硬切"，并把它与相邻实拍镜编进同一段（使段总长落在 ${planSegMin}-${planSegMax}s 内），平台会把这种无角色无台词的黑底白字镜在本地渲染成字卡、不提交云端。镜长由平台按你写的动作与台词用时自动计算（支持小数毫秒精度，平台不再把镜长向上取整为整数秒），你不要写 duration。
2. 每个剧本信息点都要有明确的主承担镜；必要时可让紧邻镜头分担同一拍点的动作和反应，但不重复台词。scriptSpan 必须从本场原文逐字复制，不得概括、跨段拼接或遗漏台词。
3. dialogue 逐句保留原文与说话人（dialogue.character 逐字照抄剧本原说话人——即使该说话人不在角色资产清单也照抄，不得改成清单内的群体角色名或他人名；与下方 characters 入画资产栏分工不同），tone 写 2-8 字声学递送状语（语速偏慢须含「低语/拖长/一字一顿」等词、偏快须含「急促/连珠/拔高/抢话」等词，以便平台识别语速档位估时）；不得提前写 startTime/endTime，平台统一排轴。同一镜头最多 3 个不同说话人（出片引擎音色槽上限 3）：超过时必须拆成多镜分摊说话人，否则第 4 人起没有参考音色。
${storyboardCharacterScopeRule()} 资产名单纪律：characters/sceneAssets/propAssets 只填上方资产清单里逐字存在的名称（不带 @ 前缀、不用剧本称谓/外号代替清单名）；不在清单的名字平台会先按项目别名与包含关系归一；仍无法归一的会从入画资产栏移除并告警（不再整单打回），该镜入画资产以归一后的清单名为准。此纪律只管入画资产栏，不管 dialogue.character：原文台词的说话人未建角色卡时，不要写进 characters，改填本镜实际入画的清单内角色（围观群众戏通常填对应的群体角色资产），dialogue.character 仍保留原文说话人。
4. visualIntent 只写一句拍摄意图（独立必填），供后续单镜生成展开，不得写成完整 description。每条可解析台词必须在其原文所在镜按顺序完整出现一次。purpose 与 goal 是两个独立字段，不得合并或互相替代：purpose 只写一句叙事任务（本镜叙事功能），不得包含目标/障碍/战术/反应分段；goal 是表演行四段式（目标 | 障碍 | 战术 | 反应），凡 characters 非空（有角色/画外说话人）的镜必须独立完整输出——把四段写进 purpose 而省略 goal 属于缺字段，计划会被拒；characters 为空的纯空镜/环境镜可填 goal:""。goal 的「反应」段只能写本镜 scriptSpan/拍点内接收者真实发生的可见反应（平台会据此把接收者的反应排进本镜时间）；属于后续镜的反应不得提前写进本镜，本镜写接收者的即时反应（未回应/停顿/保持）。
5. shotRole 标「主镜/辅助镜」；每镜必须明确 shotType/cameraAngle/cameraElevation/cameraMovement。cameraAngle 必须从 ${CAMERA_ANGLE_VALUES.join('、')} 中选择一个单值，俯仰单独写 cameraElevation，不得将角度、方位或多个机位拼进 cameraAngle。cameraMovement 从上文《运镜枚举》中选；其中本身不带方向的运镜必须写明方向——${cameraMovementDirectionText()}——不得只写不带方向的词（出片引擎需要方向，缺方向时成片的运镜方向会与设计不符）。机位由你直接选型落地，逐镜层不得重新选型。shotType 必须装得下本镜调度：同一镜内有角色走位或位移（走到、跑向、起身、退开、被打飞）、要在两个角色之间递送或接触、或要看清脚下与重心时，用中景或更松的景别；近景/特写只承载不改变位置的小幅动作（表情、视线、手部细节），既要走位又要紧景别细节时拆成前后两镜。「情绪越强景别越紧」只适用于没有位移的镜。每镜必须输出 spaceType（S1~S4/O1/O2/X 之一；默认与本镜所挂场景资产标注的空间类型一致，本镜视点跨入其他空间时按实际空间选并让 sceneAssets 挂对应空间条目）与 spaceEvidence（写一句客观物理特征依据，如「约20㎡客厅」「两侧高墙夹持仅容一人」，不必硬抄原文，但须与 spaceType 自洽：O2 须写明受限/夹持，室内 S 类不要写成露天/街道）。
6. ${locationRefsOutputRule()}场级 locationRefs 仅登记实际需要的局部支撑位置；sourceSceneId 取下方已注册场景ID，sourceFingerprint 留空由平台绑定，证据逐字引自场景说明或本场原文。有主要动作时输出 actionIntent：subject=发起者、subjectKind=主体类型（character/group/unbound_identity/object/environment，详见下方主体口径）、subjectOwner=object 的带动者（非 object 可空，不能等于 subject）、action=主动作、target=作用对象（无则空）、causeSpan=诱因的剧本原文逐字片段（无则空）、dialogueOrder（可选，只填 parallel 或 after_action；默认 parallel 与主动作并行开口，可不写；只有「必须先把动作做完/站定，之后才开口」的镜头才写 after_action）。dialogueOrder="after_action" 与 causeSpan 互斥（causeSpan 是「这句台词触发动作」，方向相反，二者只能留一个）。反应由 goal 的反应段承载（点名接收者），动作结果写进 actionIntent.action，不重复输出结构状态。接触、支撑或持物是本镜关键事实时，composition 须说明画面如何让观众辨认该关系；不能只写情绪或意图。反应不得早于诱因，靠近目标的动作方向必须与站位一致。
7. ${scopeBeats.length ? `【剧本拍点】每镜必须输出 scriptBeatIds（本场拍点序号，如 [1,2]）；每个拍点至少被一镜承接，且镜序与原文一致。` : ''}director.viewpoint 写观众随谁或从哪里观察，composition 写优先看清什么以及如何避免遮挡。同镜内的因果用 actionIntent.causeSpan（逐字引原文）表达，不要写事件依赖。
【衔接选择器 transitionIn 与初始位静态纪律】每镜必须输出 transitionIn：只填 "硬切" 或 "承接"（本场第一镜填 "硬切"；确需技巧转场时填技巧标准名如 相似动作转场/视线匹配，不要留空字符串）。同空间连续动作延续、紧接上一镜动作结果或对话回合顺承时填 "承接"；换空间/换时间、跳切、或刻意景别机位跳变制造冲击时填 "硬切"。调度卡 blockingPlan 的【人物初始位】只写本段开场 t=0 静态站位/姿态/朝向/持物，禁写「由X转为Y」过程词。
【时间排布·不要输出 timingPlan】时间排布由平台按你给的内容自动生成，你**不要**输出 timingPlan / events / 任何秒数或时间戳，也**不要**写单镜 duration。平台排布规则：非触发主线首句台词与主动作并行推进（首句台词在镜首留短促换气缓冲后即开口，主动作同步开始，不再空等动作做完才说话）；同镜多句台词按原文顺序依次发声；goal 反应段点名的接收者反应排在动作与发言落定之后。若 actionIntent.causeSpan 逐字落在某句台词里，说明该动作由这句台词触发，平台会把该台词排在动作之前；若显式写 actionIntent.dialogueOrder="after_action" 且未命中 causeSpan，平台把首句台词排在主动作完成之后（保留短促换气缓冲），后续台词依次接续——注意这会把动作与台词串行累加、拉长镜长，非必要不要标，以免撑爆 4-15 秒段边界。你要做的是把内容写准：① actionIntent.subject/action 写清谁做了什么（无动作的静态镜可留空）；② dialogue 逐句保留原文与顺序（每句恰好一次，说话人逐字照抄原文）；③ goal 的「反应」段必须点名接收者并写他在本镜内可见的反应（未回应/停顿/保持也要写），下一镜才发生的反应不得写进本镜；④ 每镜 scriptBeatIds 写全本镜承接的拍点序号。
【主体与依据】动作主体写在 actionIntent.subject；接收者反应主体写在 goal 反应段（点名角色名，用资产清单里的名字）。不要写事件表，也不要写 subjects / sourceRefs / visibleEvidence / reason —— 这些由平台派生。自动候选事实是对原文的待核对解释，原文与资产 description 高于候选，不得复制候选中的明显错误。\n${SUBJECT_ATTRIBUTION_PLAN_RULE}
【外观红线】动作、visibleEvidence 及一切可见证据描述只能使用对应资产 description 已声明的身体结构与部位；description 明确否定的部位（如「无四肢分指」）禁止出现对应的独立活动词汇（如手指、指节、握拳、分指动作）。角色没有的部位不得成为动作主体或可见证据——语义复核员会按资产 description 逐条比对外观事实，此类违规直接导致整单计划被毙。
8. 输出结构：{"title":"场次标题","locationRefs":[],"segments":[{"overallSoundscape":"环境底噪","nonDiegeticMusic":"","blockingPlan":"六段式调度卡（见调度规则）：【场景坐标系】方位基必须写明机位在哪一侧（如「南=床尾，也是本段机位所在」）——不写机位锚，下游镜级的画面左/右无换算基准，只能脑补，实测会整段镜像；【人物初始位】用绝对方位+依托物+朝向+姿态，禁画面左/右","shots":[{"scriptSpan":"原文片段"${scopeBeats.length ? ',"scriptBeatIds":[1]' : ''},"visualIntent":"一句拍摄意图","director":{"viewpoint":"观察视点","composition":"让关键变化可见的构图"},"dialogue":[{"character":"说话人","tone":"声学语气","text":"原文台词","offscreen":false}],"purpose":"一句叙事任务（不含目标/障碍/战术/反应）","goal":"目标{及物动词·指向对手，写他要从具体某个人身上拿到什么；非对抗场景（亲密/安抚/守护）用给予与维持型及物动词（哄…安心入睡/让…放松下来/护着…不被惊醒），同样必须指向具体对手；禁止状态词或展示类动词（${PERF_DISPLAY_VERBS.join('/')}），否则计划被拒} | 障碍{什么挡着·代价} | 战术{动作动词} | 反应{接收者的可见反应}","emotionTone":"情绪基调","shotRole":"主镜","transitionIn":"硬切","shotType":"中景","cameraAngle":"侧45度","cameraElevation":"微俯","cameraMovement":"固定","lens":"标准 35mm","colorLighting":"主色调/高光与阴影色/色温/光源方向（供逐镜画面与末帧光位使用）。色温与光源方向必须与对应场景资产描述里已声明的光位一致，不得自造冷暖基调、不得给资产已声明的光源改色（如资产声明冷白光，禁止写成暖光）","spaceType":"S2","spaceEvidence":"室内客厅约20㎡","actionIntent":{"subject":"发起者","subjectKind":"character","subjectOwner":"","action":"主动作","target":"作用对象或空","causeSpan":"诱因剧本原文或空","dialogueOrder":"parallel"},"characters":["画面内角色"],"sceneAssets":["场景"],"propAssets":[]}]}]}`,
      },
      { role: 'user', content: `本场剧本（第 ${scope.index}/${scope.total} 场「${scope.title || ''}」）：\n${scope.text}${beatListBlock}${parseScriptDurationHint(scope.text, { scope: 'scene' }) ? `\n本场时长标注：${JSON.stringify(parseScriptDurationHint(scope.text, { scope: 'scene' }))}。预估仅供参考；目标允许核对，明确上限不可超出，不为凑秒数删事件或拉长空镜。` : ''}${wholeBudget ? `\n全集时长标注：${JSON.stringify(wholeBudget)}。它属于全集，不能每场重复套用；估计值不强制锚定。` : ''}${Number.isFinite(scope.secondsRemaining) ? `\n全集硬预算当前剩余可用：${scope.secondsRemaining}s（本场计划总时长不得超过此剩余值）。` : ''}${Number.isFinite(scope.budgetTargetSeconds) ? `\n本场时长参考配额：约 ${scope.budgetTargetSeconds}s（按剩余场次均摊的建议目标，可在全集剩余预算内按剧情轻重前后浮动；不删减剧本事件与完整台词）。` : ''}${String(scope.prevFinalFrame || '').trim() ? `\n上一场末镜收尾画面（供本场开场站位与承接参考，不替代本场原文）：${String(scope.prevFinalFrame).trim()}` : ''}${extraNote}` },
    ]
    let lastError = null
    let lastPlanFailure = null
    let lastDumpPath = ''
    // 4 轮尝试（2026-12-22 ep52 两轮实证：attempt 1 常已修好多数问题只差最后一处；
    // 2026-12-26 ep55 场3 实证：镜长改由平台推导后，「小镜落在全场末尾装不进任何段」这类
    // 结构性诊断要靠模型改内容切分，3 轮刚好用尽才过——第 4 轮只在失败路径发生，成功路径零开销）
    for (let attempt = 0; attempt < 4; attempt++) {
      let raw = ''
      let failedParsedPlan = null
      try {
        raw = await chatCompletion(attempt === 0 ? messages : [
          ...messages,
          { role: 'assistant', content: String(lastPlanFailure?.raw || JSON.stringify(lastPlanFailure?.plan || {})) },
          { role: 'user', content: `上一次完整计划未通过校验。请针对诊断修复，不要只重写无关计划。每项诊断标明责任拍点或字段；只修对应责任镜/字段，同时保留全部 scriptBeatIds、逐字剧本文段、台词原文与顺序、段镜结构、空间调度及未被指认的机位。若诊断缺 goal：goal 不得省略或并入 purpose——把「目标 | 障碍 | 战术 | 反应」四段写进独立 goal 字段，purpose 只保留一句叙事任务。若事件缺少主体或唯一 execution 阶段，修正该事件；action 事件缺 actionIntent 时：确有可见动作才补全 actionIntent.subject/action，静态定场/持续状态镜应把该事件 kind 改为 hold，不得为通过校验编造原文不存在的动作。镜长由平台按你写的动作与台词用时推导，你无法靠改秒数解决时长问题：若诊断说某段超出段边界或某镜超过上限，只能改内容切分——把装不进任何段的小镜内容并入相邻镜（scriptSpan 顺延合并、台词按原文顺序并入），或把超长镜按台词/动作拆成两镜；每镜仍须逐字承接原文、台词不重不漏。修复后仍须符合上述完整格式与全部约束，并完整输出 JSON。\n<failed_plan_diagnostics_json>\n${JSON.stringify({ diagnostics: lastPlanFailure?.diagnostics || [lastError?.message || '上一份计划未通过校验'] })}\n</failed_plan_diagnostics_json>\n<end_failed_plan_data>` },
        ], {
          temperature: 0.4,
          maxTokens: Number(config.storyboard.maxOutputTokens) || 24000,
          responseFormat: { type: 'json_object' },
          timeoutMs: config.timeouts.llm.longScript,
          disableThinking: true,
          usageContext: { task: 'storyboard-plan', episodeId: options.episodeId, attempt: attempt + 1 },
        })
        const parsed = JSON.parse(extractFirstJson(raw))
        failedParsedPlan = parsed
        const candidates = [parsed?.segments, parsed?.alternativeSegments].filter((value) => value !== undefined)
        if (!candidates.length) throw new Error('拍摄计划缺少 segments')
        const candidateErrors = []
        const candidateMessages = []
        for (const segments of candidates) {
          // 「备选拍法」只标在备选方案自己的诊断前（2026-11-26）：此前逐条诊断都用它拼接，
          // 单方案的多条诊断被误读成"主方案 vs 备选冲突"。
          const candidateLabel = segments === parsed?.alternativeSegments ? '备选拍法：' : ''
          try {
            if (!Array.isArray(segments) || !segments.length || segments.some((s) => !Array.isArray(s?.shots) || !s.shots.length)) {
              // 原始输出在下方统一失败分支保存，覆盖结构错误和镜头骨架错误。
              // 报错带实际顶层键：纠错注记透传 lastError.message → 模型知道自己错成什么样
              //（此前只说「缺 segments/shots」，模型无从比对自身输出形状）。
              throw new Error(`拍摄计划缺少 segments/shots（实际返回的顶层键：${Object.keys(parsed || {}).join('、') || '空对象'}；输出 ${String(raw || '').length} 字）`)
            }
            const structureErrors = []
            // 计划层资产白名单（2026-12-26）：从「整单否决」改为「确定性归一优先 + 告警」。
            // 实测根因（ep55 场2）：模型把原文说话人「宫人甲/宫人乙」写进入画资产栏，资产表只有
            // 群体角色「永巷宫人」（同镜 timingPlan.subjects 反而写对了）；白名单只做精确比对 →
            // 整单否决 → 3 次重试确定性复现（第 3 次从 1 处变 3 处）→ 整集 0 镜落库。
            // 归一顺序与下游创作层 normalizeShotAssets 同口径：项目别名 → 精确/归一 → 包含匹配；
            // 仍无法归一的从入画资产栏移除并落 system_alerts（dialogue.character 保留原文说话人不变）。
            const assetDrops = []
            const normalizePlanAssets = (names, kind, shotLabel) => {
              const map = assetMaps?.[kind]
              // 清单为空时不做裁剪（与原「known*NormSet.size 为 0 时不校验」口径一致）。
              if (!map || !map.size) return names
              const kept = []
              for (const name of names) {
                const hit = matchAssetName(canonicalizeName(String(name || '').trim(), planAssetAliases[kind] || {}), map)
                if (hit) { if (!kept.includes(hit)) kept.push(hit) }
                else assetDrops.push({ shot: shotLabel, kind, name })
              }
              return kept
            }
            for (const [shotIndex, shot] of segments.flatMap((s) => s.shots).entries()) {
              const shotLabel = `拍点 ${Array.isArray(shot?.scriptBeatIds) && shot.scriptBeatIds.length ? shot.scriptBeatIds.map(Number).join('、') : shotIndex + 1}`
              const shotChars = Array.isArray(shot?.characters) ? shot.characters.map((x) => String(x || '').trim()).filter(Boolean) : []
              if (!String(shot?.scriptSpan || '').trim()) structureErrors.push(`${shotLabel} 的镜头计划缺少 scriptSpan`)
              if (!String(shot?.visualIntent || '').trim()) structureErrors.push(`${shotLabel} 的镜头计划缺少 visualIntent 拍摄意图`)
              // 空镜（characters 为空）豁免 goal 四段，与 directorPlanIssues / 落库校验同口径
              if (shotChars.length > 0 && !String(shot?.goal || '').trim()) structureErrors.push(`${shotLabel} 的镜头计划缺少 goal 目标段（目标{及物动词·指向对手} | 障碍 | 战术 | 反应）`)
              // 入画资产栏就地归一（下游创作层/落库层读的是归一后的名字，不再各自再裁一次）。
              shot.characters = normalizePlanAssets(shotChars, 'characters', shotLabel)
              const shotScenes = Array.isArray(shot?.sceneAssets) ? shot.sceneAssets.map((x) => String(x || '').trim()).filter(Boolean) : []
              shot.sceneAssets = normalizePlanAssets(shotScenes, 'scenes', shotLabel)
              const shotProps = Array.isArray(shot?.propAssets) ? shot.propAssets.map((x) => String(x || '').trim()).filter(Boolean) : []
              shot.propAssets = normalizePlanAssets(shotProps, 'props', shotLabel)
              // 运镜方向前移到计划期（与 QG_CAMERA_MOVEMENT_DIRECTIONLESS 同一判据，零新词表）
              const dirless = directionlessCameraMovements(shot?.cameraMovement)
              if (dirless.length) {
                structureErrors.push(`${shotLabel} 的运镜「${dirless.join('、')}」未写明方向——请改为带方向写法（${dirless.map((w) => `「${w}」→ ${CAMERA_MOVEMENT_DIRECTION_FORMS[w]}`).join('，')}）`)
              }
              if (String(shot?.spaceType || '').trim() && !/^(S[1-4]|O[12]|X)$/.test(String(shot.spaceType).trim())) {
                structureErrors.push(`${shotLabel} 的 spaceType「${shot.spaceType}」非法，只能是 S1~S4/O1/O2/X 之一`)
              }
              // 反应接收者必须在本镜时间计划里有主体事件（2026-11-22 治本）：
              // 计划常把「下一镜才发生的反应」写进本镜 goal 的反应段（剧本拍点 1-3 承接 beat4-5，
              // 一二维的摇头在 beat6 属 1-4，却写成 1-3 的「反应一二摇头拒绝」）。逐镜创作按本镜
              // 拍点写动作，不会去演别镜的反应 → 保存后必报 GOAL_REACTION_NOT_ACTED，且创作层
              // 纠偏改不动（本镜确实没有那个反应）。计划期就在此挡下，重试时重排切点/改写反应。
              // 只比接收者本人：事件 subjects 里可能是道具名；群体/多角色反应 reactionReceiverOf
              // 已返回 ''，天然跳过。
              const planReceiver = reactionReceiverOf(shot?.goal, Array.isArray(shot?.characters) ? shot.characters : [])
              // 时间计划治本（2026-12-26）：模型没给事件表时由平台按「动作 → 台词 → 反应」确定性生成，
              // 接收者事件由平台补，这条只在模型自己交了事件表时才核。
              const modelGaveEvents = Array.isArray(shot?.timingPlan?.events) && shot.timingPlan.events.length > 0
              if (planReceiver && modelGaveEvents) {
                const planEvents = Array.isArray(shot?.timingPlan?.events) ? shot.timingPlan.events : []
                const receiverCarried = planEvents.some((e) => (e?.kind === 'action' || e?.kind === 'hold')
                  && Array.isArray(e?.subjects)
                  && e.subjects.some((x) => String(x ?? '').replace(/^@/, '').trim() === planReceiver))
                if (!receiverCarried) {
                  structureErrors.push(`${shotLabel} 的表演行反应段要求「${planReceiver}」做出可见反应，但本镜时间计划没有以他为主体的动作/保持事件——反应只能是本镜内发生的；若该反应属于后续镜，本镜请改写为接收者的即时反应（未回应/停顿/保持），不得把后镜反应写进本镜。`)
                }
              }
              const intent = normalizeActionIntent(shot?.actionIntent)
              for (const message of dialogueOrderIssues(shot?.actionIntent, Array.isArray(shot?.dialogue) ? shot.dialogue : [])) structureErrors.push(`${shotLabel}：${message}`)
              if (Array.isArray(shot?.timingPlan?.events) && shot.timingPlan.events.some((e) => e?.kind === 'action')
                && (!intent?.subject || !intent.action)) structureErrors.push(`${shotLabel} 含 action 动作事件但缺少 actionIntent.subject/action——确有可见人物/道具动作则补全 actionIntent；若实为静态定场或持续状态（无主动作，如已躺卧、呼吸微动），把该事件 kind 改为 hold 并保留 visibleEvidence，不得编造原文不存在的动作`)
              // 剧本合同化（批次2b）：有拍点的场每镜必须声明承接拍点，且序号必须真实存在。
              if (scopeBeats.length) {
                const ids = Array.isArray(shot?.scriptBeatIds) ? shot.scriptBeatIds.map(Number).filter((n) => Number.isFinite(n)) : []
                if (!ids.length) structureErrors.push(`${shotLabel} 的镜头计划缺少 scriptBeatIds（本场拍点清单序号数组）`)
                if (ids.some((o) => !scopeBeats.some((b) => b.ordinal === o))) structureErrors.push(`${shotLabel} 的 scriptBeatIds 含未知拍点序号（合法范围 1-${scopeBeats.length}）`)
              }
              // 音色槽上限（2026-11-18）：出片引擎只有 3 个音色槽，第 4+ 说话人此前在编译期被
              // 静默丢弃、随机配嗓。治本在计划层：超限直接判失败，让重试拆镜分摊说话人。
              const planSpeakers = [...new Set((Array.isArray(shot?.dialogue) ? shot.dialogue : []).map((d) => String(d?.character || '').trim()).filter(Boolean))]
              if (planSpeakers.length > 3) {
                structureErrors.push(`${shotLabel} 的计划镜「${planSpeakers.join('、')}」共 ${planSpeakers.length} 人说话，超过出片音色槽上限 3——必须拆成多镜分摊说话人`)
              }
            }
            // 全部拍点必须被承接——漏演的拍点逐镜生成永远不会补回来（与 Fix3 同理，最早拦截）。
            if (scopeBeats.length) {
              const covered = new Set(segments.flatMap((s) => s.shots || []).flatMap((sh) => (Array.isArray(sh?.scriptBeatIds) ? sh.scriptBeatIds : []).map(Number)))
              const missed = scopeBeats.filter((b) => !covered.has(b.ordinal))
              if (missed.length) {
                structureErrors.push(`拍摄计划漏了 ${missed.length} 个剧本拍点（#${missed.map((b) => b.ordinal).join('、#')}）：每个拍点至少被一镜承接`)
              }
            }
            validatePlanCausality(segments, structureErrors)
            const splitSegments = preparePlanSegments(segments, scope, structureErrors).flatMap((segment) =>
              splitOverlongDirectorSegment(segment, { minSeconds: planSegMin, maxSeconds: planSegMax }))
            // 段内拆不动（长镜与装不成段的小镜同处一段）时，整场镜序重新分组；已合法的计划零改动。
            const prepared = resegmentDirectorScene(splitSegments, { minSeconds: planSegMin, maxSeconds: planSegMax })
            // 拆段后重跑导演契约（2026-12-26）：拆段会改写段级调度卡，拆前跑过的 directorPlanIssues
            // 覆盖不到拆后的每一段——此前续段只剩【场景坐标系】，必需章节缺失却无人校验。
            const splitDirectorIssues = directorPlanIssues(prepared)
            if (splitDirectorIssues.length) throw new Error(splitDirectorIssues.map((issue) => issue.message).join('；'))
            const shots = prepared.flatMap((segment) => segment.shots)
            shots.forEach((shot, index) => { shot.shotNumber = `${scope.index || 1}-${index + 1}` })
            validateDirectorDialogue(scope.text, shots, knownCharNames)
            const violations = planDurationViolations(prepared)
            if (violations.length) throw new Error(violations.join('；'))
            const sceneBudgetIssues = storyboardDurationBudgetIssues({ scenes: [{ title: scope.title, shots }] },
              { script: scope.text, durationBudget: { kind: 'estimate' } }).filter((issue) => issue.level === 'error')
            if (sceneBudgetIssues.length) throw new Error(sceneBudgetIssues.map((issue) => issue.message).join('；'))
            if (Number.isFinite(scope.secondsRemaining) && Math.round(shots.reduce((sum, shot) => sum + shot.duration, 0) * 1000) / 1000 > scope.secondsRemaining) {
              throw new Error(`本场计划超过全集剩余的 ${scope.secondsRemaining}s，请重排动作和切点，保留剧本事件`)
            }
            const locations = bindLocationRefs(parsed.locationRefs || [], assets || {}, { sceneAssetNames: [...new Set(prepared.flatMap((segment) => segment.shots.flatMap((shot) => shot.sceneAssets || [])))], sourceText: scope.text })
            if (locations.errors.length) throw new Error(locations.errors.join('；'))
            // 空话字段定向重写：放在确定性校验全部通过之后、语义复核之前——只润色文字字段，
            // 不动镜界/时长/事件结构；无论成败都不再触发整场计划重跑。
            await rewriteEmptyPlanTexts(shots, scope)
            const contentReview = await reviewDirectorPlan(scope, prepared, assets || {}, { ...semanticOptions, requireEventBindings: true })
            // 只有「明确冲突」才中止重试：clear-conflict 含机检通过的可定位矛盾或绑定机检
            // 确定性错误。uncertain（复核员拿不准/证据定位不合法/结论与清单不一致等机检
            // 降级）不整单毙——与创作层复核同口径（reviewCreativeScene 不通过只告警保留
            // 草稿），且创作层复核在后面兜底。此前 uncertain 即抛错，ep48 实证复核员把
            // 「符合规则」合规说明写进 issues + 3 条证据定位不合法 → 强制 uncertain →
            // 用户看到通篇「符合规则」却提取失败。
            // 只有「确定性绑定机检」才整单毙：clear-conflict 现在有两种来源——bindingIssues
            // （结构化绑定机检，确定性）与 issues（复核模型主观判断）。后者不能消灭整次提取：
            // 2026-11-23 实测同一份剧本两次提取，第一次因「确保嘴型与眼神可见」被判「暗示睁眼、
            // 与闭眼事实冲突」而整单 500，第二次换了个说法就 200——成败取决于模型措辞的运气，
            // 用户拿不到任何可执行动作。LLM 复核对计划的否定降级为告警，由创作层复核与确定性
            // 契约机检（storyboardContractValidator）在后续环节兜底。
            if (contentReview.bindingIssues?.length) throw semanticReviewIssue(contentReview, 'plan')
            if (contentReview.verdict !== 'pass') recordAlert({ episodeId: options.episodeId,
              source: 'storyboardSemanticReview', level: 'warn',
              message: '拍摄计划复核未完全确认（已继续生成，请核对）：' + semanticReviewNotes(contentReview),
              detail: JSON.stringify({ verdict: contentReview.verdict, issues: contentReview.issues, diagnostics: contentReview.diagnostics }).slice(0, 4000) })
            // 归一失败被裁掉的入画资产名：计划已接受才告警（失败轮次的裁剪无意义，避免刷屏）。
            if (assetDrops.length) {
              recordAlert({ episodeId: options.episodeId, source: 'storyboardPlanAssets', level: 'warn',
                message: `第 ${scope.index} 场计划有 ${assetDrops.length} 个入画资产名不在资产清单且无法归一，已从入画资产栏移除（台词说话人不变）：${assetDrops.slice(0, 5).map((d) => `${d.shot} ${d.kind}「${d.name}」`).join('、')}${assetDrops.length > 5 ? ' 等' : ''}——请补建对应资产或改用清单内名称后重新提取该场`,
                detail: JSON.stringify(assetDrops).slice(0, 4000) })
            }
            return { title: String(parsed.title || scope.title || ''), locationRefs: locations.refs, segments: prepared }
          } catch (e) {
            const errors = Array.isArray(e.diagnostics) ? e.diagnostics : [e.message]
            candidateErrors.push(...errors)
            candidateMessages.push(candidateLabel + errors.join('；'))
          }
        }
        throw Object.assign(new Error(candidateMessages.join('；')), { candidateErrors })
      } catch (e) {
        lastError = e
        // 每轮失败都刷新修复上下文（2026-12-22 配套轮数 2→3）：第 3 轮必须拿最新失败的
        // 诊断与底稿——若沿用第 1 轮的旧数据，会重复已失败的修法
        lastPlanFailure = { diagnostics: Array.isArray(e?.candidateErrors) && e.candidateErrors.length ? e.candidateErrors : [e.message],
          plan: failedParsedPlan, raw: failedParsedPlan == null ? raw : undefined }
        if (raw) {
          try {
            const dumpRoot = path.join(serverDir, 'generated')
            const dumpPath = path.join(dumpRoot, `storyboard-plan-raw-${Date.now()}.txt`)
            fs.mkdirSync(dumpRoot, { recursive: true })
            fs.writeFileSync(dumpPath, raw)
            lastDumpPath = dumpPath
            console.warn(`[planSequentialScene] 第 ${attempt + 1} 次规划未通过校验：${e.message}；原始输出已存 ${dumpPath}`)
          } catch { }
        }
      }
    }
    // 计划层失败此前只进 console + dump（用户只看到「提取失败」，拿不到可行动作）。
    // 落 system_alerts：场号 + 责任诊断 + 原始输出路径（2026-12-26）。
    try {
      recordAlert({ episodeId: options.episodeId, source: 'storyboardPlanFailed', level: 'error',
        message: `第 ${scope.index}/${scope.total} 场「${scope.title || ''}」拍摄计划 4 次均未通过校验：${String(lastPlanFailure?.diagnostics?.[0] || lastError?.message || '').slice(0, 200)}`,
        detail: JSON.stringify({ sceneIndex: scope.index, title: scope.title, diagnostics: lastPlanFailure?.diagnostics || [], dumpPath: lastDumpPath }).slice(0, 4000) })
    } catch { /* 告警落库失败不阻断错误抛出 */ }
    throw lastError || new Error('拍摄计划生成失败')
  }

  const prepareSequentialShot = async (shot, context) => {
    shot.shotNumber = context.shotNumber
    shot.scriptSpan = String(context.current.scriptSpan || shot.scriptSpan || '')
    const base = Number(shot.startTime) || 0
    const delta = Math.round((context.startTime - base) * 1000) / 1000
    if (delta && Array.isArray(shot.dialogue)) shot.dialogue = shot.dialogue.map((line) => ({ ...line,
      startTime: Math.round(((Number(line.startTime) || 0) + delta) * 1000) / 1000,
      endTime: Math.round(((Number(line.endTime) || 0) + delta) * 1000) / 1000,
    }))
    shot.startTime = context.startTime
    shot.endTime = context.startTime + (Number(shot.duration) || context.current.duration)
    // 资产补齐会剥除 actionNote 未登记的 @引用，必须先收束再绑定核对时间计划；此后不再改动源文本。
    const document = { scenes: [{ shots: [shot] }] }
    backfillStoryboardAssets(document, assets)
    backfillStoryboardSpace(document, assets?.scenes || [])
    if (timingPlanValue(shot.timingPlan)) shot.timingPlan = bindDirectorTiming(shot, shot.timingPlan)
    const timingCheck = normalizeStoryboard({ scenes: [{ shots: [shot] }] }, { normalizationScope: 'shot', isSegmentLast: context.isSegmentLast })
    if (timingCheck.durationIssues.length) throw new Error(timingCheck.durationIssues.map((issue) => issue.message).join('；'))
    return shot
  }

  // 中途失败时把已完成场交给路由（2026-12-26）：此前 500 = 零产出，已完成场只存在检查点里、UI 不可见。
  let completedScenes = null
  const generateSequentialStoryboard = async () => {
    // Fix2（2026-11-10 断点续传）：运行指纹一致（剧本/分场/资产/画风未变）且上次未
    // 完整落库 → 复用已完成场，从断点续跑。指纹变化由 loadSceneCheckpoints 自动作废。
    const runFingerprint = computeRunFingerprint({
      script, style, assets,
      scriptScenes: options.scriptScenes,
      scriptBeats: options.scriptBeats,
      rules: {
        ruleAssemblyVersion: RULE_ASSEMBLY_VERSION,
        storyboard: skillRules.storyboard,
        decision: skillRules.decision,
        blocking: skillRules.blocking,
        acting: skillRules.acting,
        combat: skillRules.combat,
        combatXuanhuan: skillRules.combatXuanhuan,
        combatReal: skillRules.combatReal,
      },
      generationSettings: {
        styleCategory: options.styleCategory || '',
        model: getEffectiveLlm().model,
        storyboard: Object.fromEntries(Object.entries(config.storyboard || {})
          .filter(([key]) => !['enrichConcurrency', 'repairConcurrency'].includes(key))),
        integrated: config.video?.integrated || {},
        assetStateEnabled: Boolean(config.assetState?.enabled),
        creativeRuleVariant: normalizeCreativeRuleVariant(options.creativeRuleVariant),
      },
    })
    const checkpoints = new Map(loadSceneCheckpoints(options.episodeId, runFingerprint).map((cp) => [cp.sceneIndex, cp]))
    const allScenes = []
    completedScenes = allScenes
    const sequentialUnmatched = []
    let prevTailShot = null
    for (let i = 0; i < sceneBlocks.length; i++) {
      const block = sceneBlocks[i]
      // 断点续传：本场已有合格检查点 → 直接复用（段衔接从检查点末镜重建 prevTailShot）
      const cp = checkpoints.get(i + 1)
      if (cp) {
        allScenes.push(cp.scene)
        prevTailShot = cp.scene.shots[cp.scene.shots.length - 1] || prevTailShot
        console.log(`[storyboard-sequential] 第 ${i + 1} 场命中检查点，续传跳过（${cp.scene.shots.length} 镜）`)
        report({ phase: PHASE.SCENES, done: i + 1, total: sceneBlocks.length, currentLabel: cp.scene.title || block.title, message: `第 ${i + 1}/${sceneBlocks.length} 场沿用上次断点成果（续传）` })
        continue
      }
      const scope = {
        title: block.title,
        text: block.text,
        index: i + 1,
        total: sceneBlocks.length,
        scriptSceneId: block.scriptSceneId || null,
        stableKey: block.stableKey || '',
        beat: block.beat || '',
        cast: block.cast,
        props: block.props,
        location: block.location,
        prevFinalFrame: prevTailShot?.finalFrame || '',
        // 硬上限判据用「真实全集剩余预算」（永不为负），避免把均摊建议值当死线误伤合理长场次；
        // 均摊值只作提示词参考目标 budgetTargetSeconds（见 planSequentialScene user 提示）。
        secondsRemaining: wholeBudget && ['maximum', 'exact'].includes(wholeBudget.kind)
          ? Math.max(1, wholeBudget.maxSeconds - allScenes.reduce((sum, scene) => sum + scene.shots.reduce((n, shot) => n + (Number(shot.duration) || 0), 0), 0))
          : null,
        budgetTargetSeconds: wholeBudget && ['maximum', 'exact'].includes(wholeBudget.kind)
          ? (() => {
              const usedSec = allScenes.reduce((sum, scene) => sum + scene.shots.reduce((n, shot) => n + (Number(shot.duration) || 0), 0), 0)
              const remScenes = Math.max(1, sceneBlocks.length - i)
              const remBudget = wholeBudget.maxSeconds - usedSec
              const baseShare = Math.max(1, Math.floor(wholeBudget.maxSeconds / Math.max(1, sceneBlocks.length)))
              return remBudget > 0 ? Math.max(baseShare, Math.floor(remBudget / remScenes)) : baseShare
            })()
          : null,
        // 剧本合同化（批次2b）：该场结构化拍点（route 层经 options.scriptBeats 传入，
        // 按 stableKey 分组）；旧集从本场原文临时解析，无事实和数据库 ID。
        beats: currentBeatsForSource(block.text, options.scriptBeats?.[block.stableKey] || [], block.stableKey),
      }
      const sceneCombatStyleTag = sceneCombatStyle(scope.text || '', style)
      report({ phase: PHASE.SCENES, done: i, total: sceneBlocks.length, currentLabel: block.title, message: `正在规划第 ${i + 1}/${sceneBlocks.length} 场镜头顺序…` })
      // 整本导入刀口标为「紧接上场」时：把上一集末镜交接参考只注入本集第 1 场的计划提示，
      // 让计划层把它写进首段调度卡【人物初始位】，再由既有段首进镜态派生（不改动跨场状态继承代码）。
      const openingCarryNote = i === 0 ? String(options.openingCarryNote || '').trim() : ''
      let plan = await planSequentialScene(scope, openingCarryNote)
      let plannedSegments = plan.segments
      const remainingPlanTiming = planDurationViolations(plannedSegments)
      if (remainingPlanTiming.length) throw new Error(`拍摄计划仍不可执行：${remainingPlanTiming.join('；')}`)
      // Fix3（2026-11-10 门禁前移 · 计划层覆盖核对）：所有镜的 scriptSpan 拼起来必须
      // 盖住本场原文（归一化区间对照，带标点/碎片容差）。漏了 → 点名缺口重规划一次；
      // 仍漏 → 可见告警（不阻断——部分成果好于全无）。这是「计划漏的段，逐镜生成永远
      // 不会补回来」结构性缺口的最早拦截点，比保存时才发现早 30+ 分钟。
      {
        const spansOf = (segs) => segs.flatMap((s) => s.shots || []).map((sh) => String(sh.scriptSpan || ''))
        const coverageOf = (segments) => computeSpanCoverageGaps({
          blockText: block.text,
          spans: spansOf(segments),
          requiredSpans: scope.beats.map((beat) => beat.sourceText),
        })
        let gapResult = coverageOf(plannedSegments)
        if (gapResult.gaps.length) {
          report({ phase: PHASE.SCENES, done: i, total: sceneBlocks.length, currentLabel: block.title, message: `第 ${i + 1} 场规划漏了 ${gapResult.gaps.length} 段内容，正在自动补规划…` })
          // 覆盖补规划是可选纠偏（下方本就按「部分成果好于全无」降级告警）：补规划自身失败时保留首次成果，不得未捕获炸掉整集。
          let plan2 = null
          try {
            plan2 = await planSequentialScene(scope, [openingCarryNote, buildPlanCoverageRetryNote(gapResult.gaps)].filter(Boolean).join('\n'))
          } catch (replanErr) {
            console.warn(`[storyboard-sequential] 第 ${i + 1} 场覆盖补规划失败，保留首次规划：${replanErr.message}`)
            recordAlert({
              episodeId: options.episodeId, source: 'sceneCoverageGap', level: 'warn',
              message: `第 ${i + 1} 场「${block.title || ''}」覆盖自动补规划未成功（${String(replanErr.message || '').slice(0, 120)}），已保留首次规划成果并继续，请事后核对该场承接`,
            })
          }
          if (plan2) {
            const segs2 = plan2.segments
            const gap2 = coverageOf(segs2)
            // 取缺口更少的一版；重规划更差就留首次（不让纠偏变成退化）
            if (gap2.gaps.length <= gapResult.gaps.length) {
              plannedSegments = segs2
              plan = plan2
              gapResult = gap2
            }
          }
          if (gapResult.gaps.length) {
            console.warn(`[storyboard-sequential] 第 ${i + 1} 场覆盖核对：重规划后仍漏 ${gapResult.gaps.length} 段（覆盖率 ${(gapResult.coverage * 100).toFixed(0)}%）`)
            recordAlert({
              episodeId: options.episodeId, source: 'sceneCoverageGap', level: 'warn',
              message: `第 ${i + 1} 场「${block.title || ''}」有 ${gapResult.gaps.length} 处剧本内容未被分镜承接（如：${gapResult.gaps.slice(0, 3).map((g) => `「${g.snippet.slice(0, 30)}」`).join('、')}）——已自动重规划 1 次仍遗漏；请核对该场剧本，必要时在分镜页补镜并填入对应原文片段`,
              detail: JSON.stringify(gapResult).slice(0, 2000),
            })
          } else {
            console.log(`[storyboard-sequential] 第 ${i + 1} 场覆盖缺口经重规划补齐`)
          }
        }
      }
      const plannedShots = plannedSegments.flatMap((s) => s.shots)
      // 剧本合同化（批次2b）：计划层的 scriptBeatIds 是拍点清单序号，这里确定性解析成
      // episode_script_beats.id（shot_script_beats 外键口径），随镜对象流到落库层。
      const beatById = new Map((scope.beats || []).map((b) => [b.id, b]))
      for (const sh of plannedShots) {
        const ordinals = Array.isArray(sh.scriptBeatIds) ? sh.scriptBeatIds.map(Number).filter((n) => Number.isFinite(n)) : []
        const mapped = [...new Set(ordinals.map((o) => (scope.beats || []).find((b) => b.ordinal === o)?.id)
          .filter((id) => Number.isSafeInteger(Number(id))))].map(Number)
        if (mapped.length === new Set(ordinals).size && mapped.every(Number.isSafeInteger)) sh.scriptBeatIds = mapped
        else delete sh.scriptBeatIds
      }
      const scene = { title: plan.title || block.title, scriptSceneId: block.scriptSceneId || null, stableKey: block.stableKey || '', locationRefs: plan.locationRefs || [], segments: [], shots: [] }
      let done = 0
      const creativeContexts = new Map()
      for (const plannedSeg of plannedSegments) {
        const seg = {
          overallSoundscape: String(plannedSeg.overallSoundscape || ''),
          nonDiegeticMusic: '',
          blockingPlan: String(plannedSeg.blockingPlan || ''),
          shots: [],
        }
        for (const [plannedIdx, planned] of plannedSeg.shots.entries()) {
          const shotNumber = `${i + 1}-${done + 1}`
          const startTime = scene.shots.length ? Number(scene.shots[scene.shots.length - 1].endTime) || 0 : 0
          const duration = Math.max(planCutMin, Math.min(planCutMax, Number(planned.duration) || computeShotContentFloor(planned)))
          const current = {
            ...planned,
            shotNumber,
            startTime,
            endTime: startTime + duration,
            duration,
            description: String(planned.visualIntent || planned.purpose || ''),
          }
          report({ phase: PHASE.ENRICH, done, total: plannedShots.length, currentLabel: shotNumber, message: `正在生成镜 ${shotNumber}（${done + 1}/${plannedShots.length}）…` })
          const prevShot = scene.shots[scene.shots.length - 1] || prevTailShot
          const singleCtx = {
            current,
            shotNumber,
            locationRefs: scene.locationRefs,
            previousShots: scene.shots,
            continuousWorld: scene.shots.length > 0,
            startTime,
            prev: prevShot,
            blockingPlan: seg.blockingPlan,
            overallSoundscape: seg.overallSoundscape,
            nonDiegeticMusic: seg.nonDiegeticMusic,
            // 本镜绑定拍点的事实（合同条款）——单镜生成注入与语义结构校验的事实源
            beatFacts: (current.scriptBeatIds || []).map((id) => beatById.get(id)).filter(Boolean),
            isSegmentLast: plannedIdx === plannedSeg.shots.length - 1,
            // 段首镜（2026-11-22 第二刀）：进镜态以调度卡【人物初始位】为准，不跨硬切继承上段末帧。
            segmentHead: plannedIdx === 0,
            // 创作层规则实验开关（缺省 '' = A，逐字沿用现行提示词）；场级打戏定档只供创作层选档。
            creativeRuleVariant: normalizeCreativeRuleVariant(options.creativeRuleVariant),
            sceneCombatStyleTag,
          }
          creativeContexts.set(shotNumber, singleCtx)
          let r = await buildAndRun('', singleCtx)
          if (r.parseError) {
            const note = r.parseError.code === 'DIRECTOR_TIMING_CONFLICT'
              ? `\n【动作纠偏】${r.parseError.message}。按锁定的事件依赖写进动作栏，镜长、台词和机位不变。`
              : buildJsonRetryNote(r.parseError, '单镜分镜 JSON')
            r = await buildAndRun(note, singleCtx)
          }
          if (r.parseError || !r.storyboard) throw r.parseError || new Error(`镜 ${shotNumber} 未返回有效内容`)
          let shot = r.storyboard.scenes?.[0]?.shots?.[0]
          if (!shot) throw new Error(`镜 ${shotNumber} 未返回镜头内容`)
          // 资产名对账可见化（2026-11-18）：parseStoryboardJson 逐镜算出的 unmatched（掉出
          // 资产表的名字）此前在此被整批丢弃——模型想引用的名字与资产表不符时零可见，保存
          // 校验只查留存的名字。此处随镜告警，聚合结果随返回值带出。
          if ((r.unmatched || []).length) {
            sequentialUnmatched.push(...r.unmatched)
            const u = r.unmatched[0]
            recordAlert({
              episodeId: options.episodeId, source: 'assetNameUnmatched', level: 'warn',
              message: `镜 ${shotNumber} 的部分资产名不在资产清单，已被规整裁掉：${[...(u.characters || []), ...(u.scenes || []), ...(u.props || [])].map((n) => `@${n}`).join('、')}。请核对是模型写错名还是资产表漏登`,
            })
          }
          // Fix1（2026-11-10 定向自动重试 · 治「完成≠干净」）：finalState 契约失手（未输出/
          // 手写旧字段/结构非法）时，带校验错误重试一次——重试产物有结构才采用，否则保留
          // 首次结果走旧链路兜底；两轮都失手才发 finalStateSkipped 告警。此前这里是
          // 「降级+告警留给用户点重新生成」，是「每次提取完都剩人工待办」的主因。
          if ((r.finalStateSkips || []).length) {
            const firstSkips = r.finalStateSkips
            report({ phase: PHASE.ENRICH, done, total: plannedShots.length, currentLabel: shotNumber, message: `镜 ${shotNumber} 末帧结构未按契约生成，正在自动重试…` })
            const r2 = await buildAndRun(buildFinalStateRetryNote(firstSkips), singleCtx)
            const shot2 = !r2.parseError && r2.storyboard?.scenes?.[0]?.shots?.[0]
            if (shot2 && String(shot2.finalStateJson || '').trim()) {
              r = r2
              shot = shot2
              console.log(`[storyboard-sequential] 镜 ${shotNumber} finalState 定向重试成功（结构渲染）`)
            }
            if (!String(shot.finalStateJson || '').trim()) {
              const why = (firstSkips[0]?.errors || []).join('；') || '未按契约输出 finalState'
              console.warn(`[storyboard-sequential] 镜 ${shotNumber} finalState 定向重试后仍失手（${why}），走旧链路兜底+告警`)
              recordAlert({
                episodeId: options.episodeId, source: 'finalStateSkipped', level: 'warn',
                message: `镜 ${shotNumber} 的末帧未按结构化契约生成（${why}；已自动重试 1 次仍不合格）——已按旧写法兜底，建议出片前对该镜点「重新生成」，让末帧按新结构重写（末帧一致性由结构保证）`,
                detail: JSON.stringify(firstSkips).slice(0, 2000),
              })
            }
          }
          // 剧本合同化（批次2b 定向自动重试）：语义结构（relations/presence/factBindings）
          // 契约失手带校验错误重试一次——重试稿合格且不回退已有 finalState 成果才采用；
          // 重试仍失败时记录两轮诊断并中止提取，禁止将不合格语义送入保存链路。
          if ((r.semanticSkips || []).length) {
            const firstSemanticSkips = r.semanticSkips
            report({ phase: PHASE.ENRICH, done, total: plannedShots.length, currentLabel: shotNumber, message: `镜 ${shotNumber} 剧本合同语义结构未按契约生成，正在自动重试…` })
            // 最多两轮（2026-11-22，与语言漂移硬门禁同构）：首轮带契约诊断；重试稿若因
            // 解析失败等格式波动失手，第二轮带首轮失败原因再修一次——单轮重试把格式
            // 波动升级成整单中止（语言门禁同日同款实证）。
            let semLastWhy = ''
            let semFixed = false
            for (let semAttempt = 0; semAttempt < 2 && !semFixed; semAttempt++) {
              const semNote = buildSemanticRetryNote(firstSemanticSkips, { beatFacts: singleCtx.beatFacts })
                + (semLastWhy ? `\n上一次纠偏稿未被接受：${semLastWhy}——本次必须在满足语义契约的同时修正这个问题。` : '')
              const r2s = await buildAndRun(semNote, singleCtx)
              const shot2s = !r2s.parseError && r2s.storyboard?.scenes?.[0]?.shots?.[0]
              const fsKept2 = !String(shot.finalStateJson || '').trim() || !!String(shot2s?.finalStateJson || '').trim()
              // 采用判据 = 重试稿语义校验干净（semanticSkips 为空）。不再额外要求 relations/
              // factBindings 非空：有事实时校验器 required 检查已保证「干净 ⇒ 绑定非空」，
              // 无事实时空语义本来就合法——旧判据会把无事实镜的合规重试稿误拒成告警。
              if (shot2s && fsKept2 && !(r2s.semanticSkips || []).length) {
                r = r2s
                shot = shot2s
                semFixed = true
                console.log(`[storyboard-sequential] 镜 ${shotNumber} 剧本合同语义结构定向重试成功（第 ${semAttempt + 1} 轮）`)
                break
              }
              const retryErrors = (r2s.semanticSkips || []).flatMap((entry) => entry.errors || [])
              semLastWhy = r2s.parseError ? `纠偏稿解析失败：${r2s.parseError.message || r2s.parseError}`
                : !shot2s ? '纠偏稿未返回有效镜头'
                  : retryErrors.length ? retryErrors.join('；')
                    : !fsKept2 ? '纠偏稿丢失了已合格的 finalState 末帧结构' : '纠偏稿未通过语义契约'
            }
            if (!semFixed) {
              const why = semLastWhy
              console.warn(`[storyboard-sequential] 镜 ${shotNumber} 语义结构定向重试后仍失手（${why}），已中止提取`)
              recordAlert({
                episodeId: options.episodeId, source: 'scriptSemanticSkipped', level: 'warn',
                message: `镜 ${shotNumber} 的剧本合同语义结构未按契约生成（${why}；已自动重试 1 次仍不合格），本次提取已中止，请重试提取并核对分镜内容`,
                detail: JSON.stringify({ initial: firstSemanticSkips, retryFailure: why }).slice(0, 2000),
              })
              throw new Error(`镜 ${shotNumber} 在场/进镜语义未通过自动纠偏：${why}`)
            }
          }
          // Fix4（2026-11-10 ep48 seg478/479 站位镜像实证治本）：段首镜 t=0 画面侧与调度卡
          // 绝对方位机械比对（findFrameSideMirrors：方位基机位锚 ×【人物初始位】站位轨）。
          // 平台代算（2026-11-11 P2-3 治本）：镜像先走 fixFrameSideMirrors 确定性翻转（与机检
          // 同判据同窗口：worldStateIn/description 取票窗口内侧位词 + finalState 结构位），
          // 翻完复检通过直接采用——把「教模型算几何」改成「平台算」；翻不动/翻完仍镜像才走
          // LLM 带点名注记重试一次，仍镜像发 frameSideMirror 告警。只查段首镜——
          // 【人物初始位】是段开场态，后续镜的合法位移不构成镜像。
          if (plannedIdx === 0 && seg.blockingPlan) {
            let mirrors = findFrameSideMirrors({ blockingPlan: seg.blockingPlan, shot })
            if (mirrors.length) {
              const fix = fixFrameSideMirrors({ blockingPlan: seg.blockingPlan, shot })
              if (fix) {
                // 结构位换边后重渲染末帧三列：渲染器吃 finalState 数组、确定性覆盖三列文本；
                // 渲染后形态（finalStateJson 串）先解回数组，渲染完按原键形态同步回去。
                if ((fix.fields || []).includes('finalState')) {
                  if (!Array.isArray(shot.finalState)) {
                    try { shot.finalState = JSON.parse(String(shot.finalStateJson ?? shot.final_state_json ?? '') || 'null') } catch { /* 解析失败保持无数组，文本侧已翻 */ }
                  }
                  if (Array.isArray(shot.finalState)) {
                    renderStoryboardFinalStates({ scenes: [{ segments: [{ shots: [shot] }] }] }, { nameEnOf: finalStateNameEnOf, isKnownCharacter, knownProps: knownPropNames })
                    if ('finalStateJson' in shot && String(shot.final_state_json || '').trim()) shot.finalStateJson = shot.final_state_json
                  }
                }
                mirrors = findFrameSideMirrors({ blockingPlan: seg.blockingPlan, shot })
                if (!mirrors.length) {
                  console.log(`[storyboard-sequential] 镜 ${shotNumber} 画面方位镜像平台代算纠偏成功（翻转 @${fix.flipped.join('、@')}；字段 ${fix.fields.join('/')}）`)
                }
              }
            }
            if (mirrors.length) {
              report({ phase: PHASE.ENRICH, done, total: plannedShots.length, currentLabel: shotNumber, message: `镜 ${shotNumber} 画面方位与调度卡镜像矛盾，正在自动纠偏…` })
              const r3 = await buildAndRun(buildFrameSideRetryNote(mirrors), singleCtx)
              const shot3 = !r3.parseError && r3.storyboard?.scenes?.[0]?.shots?.[0]
              // 采用条件与 finalState 重试同纪律：纠偏稿不得回退已有成果——首稿已有
              // finalStateJson 的，纠偏稿必须保住它，否则镜像治好了、末帧结构没了。
              const fsKept = !String(shot.finalStateJson || '').trim() || !!String(shot3?.finalStateJson || '').trim()
              if (shot3 && fsKept && !(r3.semanticSkips || []).length && !findFrameSideMirrors({ blockingPlan: seg.blockingPlan, shot: shot3 }).length) {
                shot = shot3
                console.log(`[storyboard-sequential] 镜 ${shotNumber} 画面方位镜像纠偏重试成功`)
              } else {
                const detail = mirrors.map((m) => `@${m.name} 应${m.expected === 'L' ? '画面左' : '画面右'}实写${m.got === 'L' ? '画面左' : '画面右'}`).join('、')
                console.warn(`[storyboard-sequential] 镜 ${shotNumber} 画面方位镜像纠偏重试后仍矛盾（${detail}）`)
                recordAlert({
                  episodeId: options.episodeId, source: 'frameSideMirror', level: 'warn',
                  message: `镜 ${shotNumber} 的画面左右与段调度卡绝对方位镜像矛盾（${detail}；已自动纠偏重试 1 次仍不一致）——出片人物会站错边，请在分镜页对该镜点「重新生成」或手工改正首镜描述的左右`,
                  detail: JSON.stringify(mirrors).slice(0, 2000),
                })
              }
            }
          }
          // 创作层机检闭环：只处理本镜创作字段能修的错误；段级比例、翻译与骨架问题不在这里重抽。
          const perfCtx = options.episodeId
            ? loadPerfContext(options.episodeId, { scenes: assets?.scenes || [], props: assets?.props || [] })
            : { characters: assets?.characters || [], scenes: assets?.scenes || [], props: assets?.props || [] }
          const creativeIssuesOf = (candidate) => {
            const sem = validateStoryboardPerformance({ scenes: [{ shots: [candidate] }] }, { ...perfCtx, singleShot: true })
            return [...(sem.errors || []), ...(sem.warnings || []), ...creativeLanguageIssuesOf(candidate, scene.locationRefs)]
              .filter((issue) => CREATIVE_REPAIRABLE_CODES.has(issue?.code))
          }
          const creativeIssues = creativeIssuesOf(shot)
          if (creativeIssues.length) {
            report({ phase: PHASE.ENRICH, done, total: plannedShots.length, currentLabel: shotNumber, message: `镜 ${shotNumber} 创作机检发现 ${creativeIssues.length} 项问题，正在定向修正…` })
            const note = `\n\n【创作机检纠偏】只重新输出单镜创作 JSON（${creativeTextFieldsText()}；可选枚举选择器 propStates/characterPresence/relations 按需保留；visibleScope（有角色的镜必填））；锁定骨架不变。逐项修复：${creativeIssues.map((issue) => `[${issue.code}] ${issue.message}`).join('；')}。动作过密时把第二个主动作让给相邻切点；节拍过紧时拆镜或用起幅/收势措辞补变化点（不要新增 At 时间戳或「N秒」时长字样——动作栏只写动作过程，时间由时间计划统一管理，平台会自动去戳降级）；不得改时长；缺末帧光位时在 finalFrame 文字中补清色温与方向。`
            const repaired = await buildAndRun(note, singleCtx)
            const candidate = !repaired.parseError && repaired.storyboard?.scenes?.[0]?.shots?.[0]
            // 采纳前提是「末帧成果仍在」，不是「末帧结构仍在」（2026-11-22 治本）：
            // 减法契约下末帧只有 finalFrame 文本，finalStateJson 恒空——旧判据
            // `String(candidate.finalStateJson||'').trim()` 对新契约镜恒 false，每次纠偏都走
            // 「未改善，保留首稿」分支，GOAL_REACTION_NOT_ACTED 永不可能被修掉（日志实证：
            // 每镜「创作机检纠偏未改善」）。结构与文本二者有其一即算保住末帧。
            const candidateHasEndState = !!String(candidate?.finalStateJson || '').trim() || !!String(candidate?.finalFrame || '').trim()
            if (candidate && candidateHasEndState && !(repaired.semanticSkips || []).length
              && creativeIssuesOf(candidate).length < creativeIssues.length
              && !(plannedIdx === 0 && seg.blockingPlan && findFrameSideMirrors({ blockingPlan: seg.blockingPlan, shot: candidate }).length)) {
              shot = candidate
              console.log(`[storyboard-sequential] 镜 ${shotNumber} 创作机检纠偏成功（${creativeIssues.length}→${creativeIssuesOf(shot).length}）`)
            } else {
              console.warn(`[storyboard-sequential] 镜 ${shotNumber} 创作机检纠偏未改善，保留首稿并交最终机检呈现`)
              // 可见化（2026-11-11 ep48 镜1-3/1-5 实证）：此前只 console.warn——机检链各环节
              // 都在位（判据/白名单/纠偏重试），纠偏未改善后静默保留首稿，扫描又不自动跑，
              // 用户端=「没报错也没修好」的假绿。对齐 finalStateSkipped 纪律：重试耗尽即告警。
              recordAlert({
                episodeId: options.episodeId, source: 'creativeRepair', level: 'warn',
                message: `镜 ${shotNumber} 的创作机检自动纠偏重试后仍未改善（${creativeIssues.map((i) => i.code).join('、')}），已保留首稿——请在分镜页对该镜点「重新生成」`,
                detail: JSON.stringify(creativeIssues.map((i) => ({ code: i.code, message: String(i.message || '').slice(0, 120) }))).slice(0, 2000),
              })
            }
          }
          // P0-2（2026-11-21 治本）：中文创作栏语言漂移落库硬门禁。此前漂移→纠偏 1 次失败→
          // 保留英文首稿+告警，坏数据照样落库（ep48 镜1-6 实证：description/actionNote 整栏
          // 英文入库，中文界面与中英对照机检的中文源双双失效）。中文栏是双轨契约的源侧，
          // 与 scriptSemanticSkipped 同纪律：不合格稿禁止进入保存链路。流程：判据命中→带
          // 全中文硬约束再重试 1 次（此前那轮纠偏即使被采纳也可能残留漂移）→仍漂移→告警
          // 并中止提取。regenerateShot 路径本就有同款硬门禁（验收 !languageIssues.length）。
          if (creativeLanguageIssuesOf(shot, scene.locationRefs).length) {
            const driftFields = creativeLanguageIssuesOf(shot, scene.locationRefs)
              .map((i) => String(i.message || '').slice(0, 80)).join('；')
            report({ phase: PHASE.ENRICH, done, total: plannedShots.length, currentLabel: shotNumber, message: `镜 ${shotNumber} 中文创作栏漂成英文，正在强制中文重试…` })
            const langNote = `\n\n【纠错重试 · 中文创作栏】你上一次输出的镜头创作稿把中文栏整栏写成了英文（${driftFields}）。description、actionNote 与 finalFrame 是中文创作栏：中文界面直接展示它们，英文版在出片编译期另行翻译；资产名引用保留原名。请把画面描述、动作注记和末帧文字全部改用中文重写，锁定骨架与已合格字段保持不变，只重新输出单镜创作 JSON（${creativeTextFieldsText()}；可选枚举选择器 propStates/characterPresence/relations 按需保留；visibleScope（有角色的镜必填））。\n格式红线（与语言无关，违反同样被拒）：动作栏只写完整动作过程，禁止写入任何秒数/时长/时间戳（如「2秒」「At 0s」）——镜长与时间轴由平台时间计划统一管理，锁定骨架里的时长仅供核对，不得抄进动作栏；保持静态时写「全程保持…姿态，仅呼吸微动」即可，无需标注时长；finalFrame 必须完整保留末态可见事实。`
            // 最多两轮（2026-11-22）：首轮只带语言约束，模型重写时可能引入格式问题
            // （ep48 镜1-2 实证：中文已改好，但把锁定骨架的「2s」抄成动作栏「2秒」→
            // 解析失败被当成纠偏失败整单中止）。第二轮带首轮失败诊断，格式波动不再一票否决。
            let langLastWhy = ''
            let langFixed = false
            for (let langAttempt = 0; langAttempt < 2 && !langFixed; langAttempt++) {
              const retryNote = langNote + (langLastWhy ? `\n上一次纠偏稿未被接受：${langLastWhy}——本次必须在全中文重写的同时修正这个问题。` : '')
              const langRetry = await buildAndRun(retryNote, singleCtx)
              const langShot = !langRetry.parseError && langRetry.storyboard?.scenes?.[0]?.shots?.[0]
              const langFsKept = !String(shot.finalStateJson || '').trim() || !!String(langShot?.finalStateJson || '').trim()
              if (langShot && langFsKept && !(langRetry.semanticSkips || []).length
                && !creativeLanguageIssuesOf(langShot, scene.locationRefs).length
                && !(plannedIdx === 0 && seg.blockingPlan && findFrameSideMirrors({ blockingPlan: seg.blockingPlan, shot: langShot }).length)) {
                shot = langShot
                langFixed = true
                console.log(`[storyboard-sequential] 镜 ${shotNumber} 中文栏语言漂移强制重试成功（第 ${langAttempt + 1} 轮）`)
                break
              }
              langLastWhy = langRetry.parseError ? `纠偏稿解析失败：${langRetry.parseError.message || langRetry.parseError}`
                : !langShot ? '纠偏稿未返回有效镜头'
                  : !langFsKept ? '纠偏稿丢失了已合格的 finalState 末帧结构'
                    : (langRetry.semanticSkips || []).length ? '纠偏稿未通过语义契约'
                      : creativeLanguageIssuesOf(langShot, scene.locationRefs).length ? '纠偏稿中文栏仍为英文' : '纠偏稿画面方位与调度卡镜像矛盾'
            }
            if (!langFixed) {
              const why = langLastWhy
              console.warn(`[storyboard-sequential] 镜 ${shotNumber} 中文栏语言漂移强制重试后仍未修复（${why}），中止提取`)
              recordAlert({
                episodeId: options.episodeId, source: 'creativeLanguageHard', level: 'error',
                message: `镜 ${shotNumber} 的中文创作栏两轮重试后仍为英文（${why}），本次提取已中止、未落库——请重试提取`,
                detail: driftFields.slice(0, 500),
              })
              throw new Error(`镜 ${shotNumber} 中文创作栏语言漂移未通过强制纠偏：${why}`)
            }
          }
          // 景别 × 主体可见范围轻量重试（1 次）：修好且不回退合格稿则采用；仍不合格保留当前稿并告警，
          // 绝不因单镜 visibleScope 中止整场提取（越界声明未写入 visibleScope，不会把坏声明落库）。
          if ((r.scopeIssues || []).length) {
            const firstScopeIssues = r.scopeIssues
            report({ phase: PHASE.ENRICH, done, total: plannedShots.length, currentLabel: shotNumber, message: `镜 ${shotNumber} 可见范围与景别不匹配，正在定向修正…` })
            const r2 = await buildAndRun(buildScopeRetryNote(firstScopeIssues), singleCtx).catch(() => null)
            const shot2 = r2 && !r2.parseError ? r2.storyboard?.scenes?.[0]?.shots?.[0] : null
            if (shot2 && String(shot2.finalFrame || '').trim() && !(r2.scopeIssues || []).length && !(r2.semanticSkips || []).length
              && !creativeLanguageIssuesOf(shot2, scene.locationRefs).length) {
              r = r2
              shot = shot2
              console.log(`[storyboard-sequential] 镜 ${shotNumber} 景别×可见范围定向重试成功`)
            } else {
              recordAlert({
                episodeId: options.episodeId, source: 'visibleScope', level: 'warn',
                message: `镜 ${shotNumber} 的主体可见范围声明（visibleScope）未按契约落定（${firstScopeIssues.join('；')}；已自动重试 1 次），已保留当前稿——请在分镜页核对该镜景别与画面描述范围`,
                detail: JSON.stringify(firstScopeIssues).slice(0, 1000),
              })
            }
          }
          await prepareSequentialShot(shot, { ...singleCtx, done, total: plannedShots.length })
          scene.shots.push(shot)
          seg.shots.push(shot)
          done++
          report({ phase: PHASE.ENRICH, done, total: plannedShots.length, currentLabel: shotNumber, message: `镜 ${shotNumber} 中文已完成（${done}/${plannedShots.length}）` })
        }
        seg.duration = Math.round(seg.shots.reduce((n, s) => n + (Number(s.duration) || 0), 0) * 1000) / 1000
        scene.segments.push(seg)
      }
      const reviewOptions = await sceneReviewOptions(scope)
      let contentReview = await reviewCreativeScene(scope, scene, assets || {}, reviewOptions)
      for (let attempt = 0; contentReview.verdict === 'clear-conflict' && attempt < config.storyboard.semanticReview.repairAttempts; attempt++) {
        const targets = new Set((contentReview.issues || []).map((issue) => String(issue.shotNumber || '')).filter(Boolean))
        if (!targets.size) break
        let repairedAny = false
        for (let shotIndex = 0; shotIndex < scene.shots.length; shotIndex++) {
          const original = scene.shots[shotIndex]
          if (!targets.has(original.shotNumber)) continue
          const responsible = contentReview.issues.filter((issue) => String(issue.shotNumber) === original.shotNumber)
          // 规划字段不能交给锁定骨架的创作调用盲修，留明确证据给责任阶段。
          if (responsible.some((issue) => /(?:^|\.)(?:timingPlan|director|cameraAngle|shotType)(?:\.|$)/.test(issue.field || ''))) continue
          const locked = creativeContexts.get(original.shotNumber)
          if (!locked) continue
          const context = { ...locked, previousShots: scene.shots.slice(0, shotIndex),
            prev: scene.shots[shotIndex - 1] || prevTailShot, next: scene.shots[shotIndex + 1] || null }
          const repair = await buildAndRun('\n【语义核对纠偏】保留已锁定计划和合格字段，只修复：' + semanticReviewNotes({ issues: responsible }), context)
          const candidate = !repair.parseError && !(repair.semanticSkips || []).length && repair.storyboard?.scenes?.[0]?.shots?.[0]
          if (!candidate) continue
          await prepareSequentialShot(candidate, { ...context, done, total: plannedShots.length })
          scene.shots[shotIndex] = candidate
          for (const segment of scene.segments) {
            const at = segment.shots.indexOf(original)
            if (at >= 0) segment.shots[at] = candidate
          }
          repairedAny = true
        }
        if (!repairedAny) break
        contentReview = await reviewCreativeScene(scope, scene, assets || {}, reviewOptions)
      }
      stampSceneReview(scene, contentReview)
      if (contentReview.verdict !== 'pass') recordAlert({ episodeId: options.episodeId,
        source: 'storyboardSemanticReview', level: 'warn', message: '本场分镜已保留草稿，内容仍需核对：' + semanticReviewNotes(contentReview),
        detail: JSON.stringify({ verdict: contentReview.verdict, issues: contentReview.issues, diagnostics: contentReview.diagnostics }).slice(0, 4000) })
      allScenes.push(scene)
      prevTailShot = scene.shots[scene.shots.length - 1] || prevTailShot
      // Fix2：本场逐镜生成与结构/时间计划校验已完成即存检查点。
      // 语义复核 uncertain / clear-conflict 的草稿策略本就是保留+告警（逐镜结论已随 shot.semanticReview 存入），
      // 不得因复核未 pass 丢弃整场断点——否则复核员引文格式抖动会让整集断点续传 100% 失效。
      saveSceneCheckpoint(options.episodeId, i + 1, scene.title, scene, runFingerprint)
      report({ phase: PHASE.SCENES, done: i + 1, total: sceneBlocks.length, currentLabel: scene.title, message: `第 ${i + 1}/${sceneBlocks.length} 场 ${scene.shots.length} 镜已按序完成` })
    }
    const normalized = normalizeStoryboard({ scenes: allScenes }, {
      durationBudget: wholeBudget,
      script,
      characters: assets?.characters || [],
      deriveDuration: false,
      preserveDurations: true,
    })
    normalized.unmatched = sequentialUnmatched
    enforcePromptBudget(normalized, assets)
    return normalized
  }

  // 主路径优先消费已确认的结构化分场；不再按字数/空行切出伪场次。
  let sceneBlocks = Array.isArray(options.scriptScenes) && options.scriptScenes.length
    ? options.scriptScenes.map((scene) => ({
      title: scene.title || `场次${scene.sceneNumber || ''}`,
      text: scene.sourceText || '',
      scriptSceneId: scene.id || null,
      stableKey: scene.stableKey || '',
      beat: scene.beat || '',
      cast: scene.cast,
      props: scene.props,
      location: scene.location,
    }))
    : parseScriptSceneBlocks(script)

  if (!sceneBlocks.length) throw new Error('当前剧本没有有效分场，请先保存并确认分场大纲')

  // 严格逐镜生成（唯一路径，2026-11-08 方案A）：整场一次生成分支已删除，逐镜成为唯一生成方式。
  // 链路：planSequentialScene 定镜头边界 → 每镜 buildAndRun 单镜中文（出片英文在编译期现编）。
  try {
    return await generateSequentialStoryboard()
  } catch (err) {
    // 部分成果随错误带给路由（2026-12-26）：已完成场此前只存在检查点里，500 时用户看不到任何产出。
    // 这里按与成功路径同一口径做归一与预算收束，路由负责落库（AI 层不写分镜表）。
    if (completedScenes?.length && err && typeof err === 'object') {
      try {
        const partial = normalizeStoryboard({ scenes: completedScenes }, {
          durationBudget: wholeBudget, script, characters: assets?.characters || [],
          deriveDuration: false, preserveDurations: true,
        })
        partial.unmatched = []
        enforcePromptBudget(partial, assets)
        err.partialScenes = partial.scenes
      } catch (partialErr) {
        console.warn('[storyboard] 部分成果归一失败，按原样交给路由：', partialErr.message)
        err.partialScenes = [...completedScenes]
      }
    }
    throw err
  }
}

// 大文件分批规整的合并入口：同名场次不仅要合并平铺 shots，也必须保留各批次的
// segments。落库优先按 segments 还原段归属，漏掉它会让后续镜头失去生成单元。
export function mergeStoryboardChunkScenes(scenes, mergedScenes = []) {
  for (const scene of (Array.isArray(scenes) ? scenes : [])) {
    const segments = (Array.isArray(scene?.segments) ? scene.segments : []).map((seg) => ({
      ...seg,
      shots: [...(seg?.shots || [])],
    }))
    const shots = [...(scene?.shots || [])]
    const existing = mergedScenes.find((item) => String(item.title || '') === String(scene?.title || ''))
    if (existing) {
      existing.shots = [...(existing.shots || []), ...shots]
      existing.segments = [...(existing.segments || []), ...segments]
    } else {
      mergedScenes.push({ ...scene, shots, segments })
    }
  }
  return mergedScenes
}

export async function generateStoryboardFromFile(fileContent, style = config.defaultArtStyle, assets = null, options = {}) {
  const normalizedFileText = String(fileContent || '').replace(/\r\n/g, '\n').trim()
  if (countNonSpace(normalizedFileText) > FILE_NORMALIZE_CHUNK_MIN_CHARS && !options.__fileChunk) {
      const chunks = splitStoryboardFileIntoChunks(normalizedFileText)
      if (chunks.length > 1) {
      const mergedScenes = []
      const unmatched = []
      reportProgressForFileChunks(options.onProgress, chunks.length)
        for (let index = 0; index < chunks.length; index += 1) {
          console.log(`[generateStoryboardFromFile] 文件分批规整 ${index + 1}/${chunks.length}（${countNonSpace(chunks[index])} 字）`)
        const chunkResult = await generateStoryboardFromFile(chunks[index], style, assets, {
          ...options,
          __fileChunk: true,
          onProgress: (payload) => {
            if (typeof options.onProgress !== 'function') return
            try {
              options.onProgress({ ...payload, done: index + (payload.done ? 1 : 0), total: chunks.length, message: `正在分批规整分镜：${index + 1}/${chunks.length}…` })
            } catch { }
          },
        })
        if (Array.isArray(chunkResult.scenes)) {
          mergeStoryboardChunkScenes(chunkResult.scenes, mergedScenes)
        }
        if (Array.isArray(chunkResult.unmatched)) unmatched.push(...chunkResult.unmatched)
      }
      const normalized = normalizeStoryboard({ scenes: mergedScenes }, { sourceText: normalizedFileText, preserveDurations: true })
      return { ...normalized, unmatched }
    }
  }
  const assetMaps = assets ? buildAssetMaps(assets) : null
  const knownPropNames = Array.isArray(assets?.props) ? new Set(assetMaps.props.values()) : null
  const assetListPrompt = assets ? buildAssetListPrompt(assets, '', { faceRule: false }) : ''
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null
  const report = (payload) => {
    if (!onProgress) return
    try { onProgress(payload) } catch {  }
  }
  report({ phase: PHASE.NORMALIZE, done: 0, total: 1, message: '正在规整分镜结构（首次调用，约 1-3 分钟）…' })

  const buildAndRun = async (retryNote) => {
    const messages = [
      {
        role: 'system',
        content: `你是一个专业的分镜结构规整器（不是分镜创作师）。输入是一份【已经是分镜】的内容——可能是从 Excel/Word 导出的表格文本、Markdown 列表、或不规范的纯文本分镜脚本，字段顺序混乱、措辞口语化、甚至可能缺失某些字段。你的唯一任务是对它做【忠实提取 + 结构规整】，把它映射到标准镜头 JSON，绝不要把它当成剧本去重新创作。

【核心铁律·不可违反】
1. 不创作：原文件有几个镜头，就输出几个镜头。禁止新增镜头、禁止凭空补充画面内容、禁止合并或拆分镜头。
2. 不改写画面含义：保留用户原有的镜头语义。只允许把口语/不规范表述规整成标准字段写法，不允许改变"拍什么"。如果用户原文描述已连贯合规，尽量保留字面原话。
3. 用户给定的镜长如实输出，未给定时先按对白（中文按字、西文按词）、动作、明确停顿与反应估时，区分先后和同时发生。镜内切点 ${CUT_DURATION_RANGE}s，真实生成段 ${SEGMENT_DURATION_RANGE}s；不要把段下限套到每个切点。原时长不合法或内容放不下时保留原值，交平台明确报冲突，不自动拖长镜头或删台词。
4. 不合并/不重建场次：若原文件本身有场景/场次划分（如"第1场""场景A"），原样保留为 scenes；若原文件没有分场，则把所有镜头归到一个 scene（title 可写"全片"或留空）。禁止自创分场。
5. ${assetNameRule()}清单外出现的 @名 一律不要写进资产数组，改为在输出末尾的 __unmatched 里列出（见下方格式）。清单里没有的角色/道具/场景，宁可不列也不要编造新名。
6. 时间轴：若用户给了每镜时长，按 startTime 累加（首镜 startTime=0，后续=上一镜 endTime），连续不重叠；否则从 0 起按估算时长累加。
7. 【伪台词识别】原文中"台词：音效(...)「...」""台词：字幕淡入(...)「...」""台词：题材(...)「...」"这类行【不是任何角色的台词】——音效内容并入该镜 soundEffects 字段；字幕内容写入 description 末尾（前缀"片尾字幕："）或直接丢弃；题材/角色表/风格等元信息直接丢弃。绝不能把 character 写成"音效/字幕/题材"塞进 dialogue——对话生成模型会把它们当成台词念出来，属于严重缺陷。
8. 【字段保真】保留原文件已有的 transitionIn/transitionOut、propStates、characterPresence、relations、visibleScope 枚举选择器原值（未含这些键时不凭空编造）。开场、动作变化及末帧事实分别写入 description/actionNote/finalFrame，进出镜状态由平台派生；不输出另一份结构状态，不为了补字段改写原镜头语义。
9. 【时间轴保真】原文件已有的动作、台词、声音和时长语义必须保留；非中文文件的画面、动作和末帧只做必要的中文适配，台词原文与说话人不变，不为了平台自定义格式删除、合并或改写事件。

每个镜头必须输出以下字段（缺失字段填空字符串或 null，不要省略键）：
- shotType: 景别，取值（Skill 分镜规则·景别约束）：${shotTypeTermsText()}（用户原文明确标注其他写法则原样保留；未标注按描述推断，至少给"中景"）
- spaceType: 空间类型代号 S1/S2/S3/S4/O1/O2/X（用户原文有则提取，无则按场景尺度推断）
- spaceEvidence: 空间判定依据中文一句话（用户原文有则提取，无则按场景结构写一句，如「两侧高墙夹持的窄巷，只容一人通过」）；与 spaceType 成对，不得留空
- lens: 焦段（如「中长焦 85mm」「广角 24mm」，用户原文有则提取，无则空字符串）
- cameraAngle: 水平机位（Skill 分镜规则·机位体系·方向轴）：正面/侧45度/侧面/过肩/主观（用户原文有则提取；如「侧45度+微俯」拆为 cameraAngle=侧45度 + cameraElevation=微俯）
- cameraElevation: 俯仰：平视/微俯/俯拍/大俯角/微仰/仰拍/大仰角（无则空字符串）
- startTime/endTime: 秒数（支持小数，如 2.5、0.8；切点时长不必凑整）
- duration: 秒数（支持小数，与原稿时长一致；切点时长不必凑整）
- description: 中文画面描述，用 @角色名/@道具名/@场景名 标记出现的资产；若用户原描述已合规则保留原话，不写"音效：""角色："等带冒号小标题；原文的「画面内容」「光影」两段合并进本字段
- colorLighting: 色调方案整行（原文「色调」字段原样提取，无则空字符串）
- humanVoice: 表演性人声（原文「人声」字段提取，"无"则空字符串）
- actionNote: 中文动作说明，忠实保留原有过程与结果（无则空字符串）
- cameraMovement: 运镜（原文表头「推镜/跟拍/手持剧烈晃动/微运镜（极缓慢推）」等原样提取；可复合；俯拍/仰拍属 cameraElevation 不写这里；无则"固定"）
- soundEffects: 画内音效（原文「音效」字段提取"音桥入/出"标注，无则空字符串）
- overallSoundscape: 环境声（无则空字符串）
- nonDiegeticMusic: 一律空字符串 ""（Skill 规则全程无 BGM；原文若含配乐建议也丢弃）
- dialogue: 台词对象或数组 {character, tone, text, startTime, offscreen, voiceover}；character 必须是真实角色名（与资产清单 characters 匹配）；无台词为 null（"台词：音效/字幕/题材"这类伪台词行禁止进入本字段，见铁律 7）。${dialogueOffscreenRule()}
- locationRefs: 仅场级输出原稿已明确的引用；${locationRefsOutputRule()}未知则省略，不能凭空新建家具。
${storyboardCreativeScopeRule()}
- transitionIn/transitionOut: 入/出场转场原值；不得根据平台自定义连续性规则改写角色在场、离场或硬切语义
- isCombat: 布尔，本镜有无动作对抗（原文表头「人物镜头/非人物镜头」不是本字段；按内容判定，无把握填 false）
- purpose: 本镜叙事任务一句话（可从原文推断，10-30 字）
- emotionTone: 情绪基调 2-6 字（可从原文推断）
- characters/sceneAssets/propAssets: 资产名数组，逐字匹配资产清单。${storyboardCharacterScopeRule()}sceneAssets 必须挂【本镜实际所在空间】的场景条目——门内/门外、屋内/屋外等不同视点各挂各的，严禁就近挂别的场景；清单没有对应空间时仍用原文地点词如实声明（校验会报缺失，由用户补建），不要为避开报错挂错空间
- shotRole: 原稿标明「主镜/辅助镜」时原样保留，未标明则留空，不替用户重新判断主镜
- finalFrame: 必填，本镜最终画面的中文一句话，写清本镜最后一刻各可见角色的位置、姿态、朝向、持物及光位，不写景别、机位或焦段。原稿已明确的末帧事实必须保留；只有来源明确时才从原稿的动作结果补写，不编造新状态。持续接触或支撑关系须写清当时可见的身体部位和落点，局部仍属于同一角色；不得为了末帧完整强迫所有在场角色入画。

输出格式（严格合法 JSON，以 { 开头 } 结尾）：
{
  "scenes": [
    { "title": "场次标题或空字符串",
      "shots": [ { 上述字段... } ] }
  ],
  "__unmatched": [ "清单外出现的资产名1", "资产名2" ]
}

${assetListPrompt}【JSON 语法要求】字符串值内部禁止未转义双引号和裸换行；数组元素间必须有逗号；只输出 JSON 不输出其他文字。${retryNote}`,
      },
      {
        role: 'user',
        content: `以下是需要规整的分镜内容：\n${fileContent}`,
      },
    ]

    const text = await chatCompletion(messages, {
      temperature: 0.3,
      maxTokens: 12000,
      responseFormat: { type: 'json_object' },
      timeoutMs: config.timeouts.llm.longScript,
      // 同单镜生成路径（见上）：524/网络抖动给一次自动重试，content/auth 不重试
      maxAttempts: 2,
      retryBudgetMs: config.timeouts.llm.longScript * 2,
      disableThinking: true,
      stream: true,
      usageContext: { task: 'storyboard', episodeId: options.episodeId },
    })

    const parseStoryboardJson = async (raw) => {
      const jsonStr = extractFirstJson(raw)
      if (jsonStr) {
        try {
          const parsed = JSON.parse(jsonStr)
          // sourceText 传原始分镜文本（不是 LLM 的 JSON 输出）：表头是确定性来源，
          // 机位/俯仰/焦段的权威值在原文表头里，不在模型的 JSON 里。
          for (const scene of parsed.scenes || []) {
            if (scene.locationRefs !== undefined || scene.location_refs_json !== undefined) {
              const locations = bindLocationRefs(scene.locationRefs ?? scene.location_refs_json, assets || {}, { sourceText: fileContent })
              if (locations.errors.length) throw new Error(locations.errors.join('；'))
              scene.locationRefs = locations.refs
            }
          }
          const nameEnOf = (name) => [...(assets?.characters || []), ...(assets?.props || [])].find((row) => row?.name === name)?.name_en || name
          renderStoryboardInitialStates(parsed, { nameEnOf, knownProps: knownPropNames, isKnownCharacter: (name) => (assets?.characters || []).some((row) => (row?.name || row) === name) })
          renderStoryboardFinalStates(parsed, { nameEnOf, knownProps: knownPropNames, isKnownCharacter: (name) => (assets?.characters || []).some((row) => (row?.name || row) === name) })
          const storyboard = normalizeStoryboard({ ...parsed,
            scenes: ensureFileSegments(parsed.scenes, config.storyboard?.durationMin ?? 4, config.storyboard?.durationMax ?? 15),
          }, { sourceText: fileContent })
          const unmatched = []
          const fileUnmatched = Array.isArray(parsed.__unmatched) ? parsed.__unmatched.map(String) : []
          if (fileUnmatched.length) {
            unmatched.push({ shotNumber: 'file', characters: [], scenes: [], props: fileUnmatched })
          }
          if (assetMaps) {
            storyboard.scenes.forEach((scene, sceneIdx) => {
              ;(scene.shots || []).forEach((shot, shotIdx) => {
                const normalized = normalizeShotAssets(shot, assetMaps)
                if (normalized.droppedAssets) {
                  const d = normalized.droppedAssets
                  if (d.characters.length || d.scenes.length || d.props.length) {
                    unmatched.push({
                      shotNumber: normalized.shotNumber || `${sceneIdx + 1}-${shotIdx + 1}`,
                      characters: d.characters,
                      scenes: d.scenes,
                      props: d.props,
                    })
                  }
                }
                Object.assign(shot, normalized)
              })
            })
            // 承接镜在场角色程序补全（与生成路径同口径，见函数注释）。
            mergeContinuityPresenceCharacters(storyboard, { knownCharacters: assetMaps.characters })
          }
          // 文件导入不猜测未知事实；已有物理结构走与生成/保存相同的有效状态解析。
          for (const scene of storyboard.scenes || []) {
            const segmentByShot = new Map()
            for (const segment of scene.segments || []) {
              for (const [index, shot] of (segment.shots || []).entries()) {
                segmentByShot.set(shot, { segmentHead: index === 0, blockingPlan: segment.blockingPlan || '' })
              }
            }
            const history = []
            for (const shot of scene.shots || []) {
              const presence = normalizePresence(shot.characterPresence, { characters: shot.characters || [], knownCharacters: assets?.characters ? new Set(assets.characters.map((character) => String(character?.name || character).trim())) : new Set(toNameArr(shot.characters)) })
              if (presence.errors.length) throw new Error(`镜 ${shot.shotNumber} 在场形态无效：${presence.errors.join('；')}`)
              if (shot.characterPresence !== undefined) shot.characterPresence = presence.presence
              // 主体可见范围声明（方案 A）：文件导入不凭空编造——原文件没这个键就不要求、不补；
              // 给了就按同一套封闭枚举与景别上限校验，非法的直接拦下（与在场形态同口径）。
              if (shot.visibleScope !== undefined) {
                const scopeCheck = checkVisibleScope({ shotType: shot.shotType ?? shot.shot_type, raw: shot.visibleScope, hasCharacter: toNameArr(shot.characters).length > 0 })
                if (scopeCheck.errors.length) throw new Error(`镜 ${shot.shotNumber} 主体可见范围声明无效：${scopeCheck.errors.join('；')}`)
                if (scopeCheck.scope) shot.visibleScope = scopeCheck.scope
              }
              Object.assign(shot, applyShotStates(shot, { assets, nameEnOf,
                locationRefs: scene.locationRefs ?? scene.location_refs_json ?? [],
                previousShot: physicalStatePrevious(history, shot), continuousWorld: history.length > 0,
                knownCharacters: new Set((assets?.characters || []).map((character) => String(character?.name || character).trim())), knownProps: knownPropNames }))
              if (parseStateArray(stateValue(shot, 'final')).status !== 'valid') {
                shot.worldStateOut = shot.finalFrame
              }
              if (parseStateArray(stateValue(shot, 'initial')).status !== 'valid') {
                const { segmentHead, blockingPlan } = segmentByShot.get(shot)
                shot.worldStateIn = lockedWorldStateIn(shot, segmentHead ? null : history.at(-1), blockingPlan,
                  shot.characters, { description: shot.description }, { segmentHead, history })
              }
              history.push(shot)
            }
          }
          return { storyboard, rawText: text, parseError: null, unmatched }
        } catch (parseError) {
          try {
            const dumpPath = path.join(tasksDir, `storyboard-file-raw-${Date.now()}.txt`)
            fs.mkdirSync(tasksDir, { recursive: true })
            fs.writeFileSync(dumpPath, raw)
            console.warn(`[generateStoryboardFromFile] JSON 解析失败，原始输出已存 ${dumpPath}:`, parseError.message)
          } catch {  }
          throw new Error(parseError.message || '无法解析规整结果')
        }
      }
      try {
        const dumpPath = path.join(tasksDir, `storyboard-file-raw-${Date.now()}.txt`)
        fs.mkdirSync(tasksDir, { recursive: true })
        fs.writeFileSync(dumpPath, raw)
        console.warn(`[generateStoryboardFromFile] 输出中未提取到 JSON，原始输出已存 ${dumpPath}（长度 ${String(raw || '').length}）`)
      } catch {  }
      throw Object.assign(new Error('无法从模型输出中提取 JSON'), { code: 'no_json' })
    }

    const storyboard = await parseStoryboardJson(text).catch((e) => ({ parseError: e }))
    if (storyboard.parseError) return { storyboard: null, rawText: text, parseError: storyboard.parseError }
    return { storyboard: storyboard.storyboard, rawText: text, parseError: null, unmatched: storyboard.unmatched || [] }
  }

  let result = await buildAndRun('')
  if (result.parseError) {
    console.warn('[generateStoryboardFromFile] JSON 解析失败，自动重试:', result.parseError.message)
    report({ phase: PHASE.RETRY, done: 0, total: 1, message: '首次规整结果格式有误，正在自动重试…' })
    const retryNote = buildJsonRetryNote(result.parseError, '完整分镜 JSON')
    result = await buildAndRun(retryNote)
    if (result.parseError) throw result.parseError
  }
   report({ phase: PHASE.NORMALIZE, done: 1, total: 1, message: '结构规整完成，正在对齐资产…' })

  const storyboard = result.storyboard
  if (!storyboard.scenes || !storyboard.scenes.length) throw new Error('规整结果缺少 scenes')
  storyboard.unmatched = Array.isArray(result.unmatched) ? result.unmatched : []
  backfillStoryboardAssets(storyboard, assets)
  backfillStoryboardSpace(storyboard, assets?.scenes || [])
  for (let index = 0; index < storyboard.scenes.length; index++) {
    const scene = storyboard.scenes[index]
    const available = options.reviewScopes || []
    const reviewScope = available.find((scope) => scene.scriptSceneId && Number(scope.scriptSceneId) === Number(scene.scriptSceneId))
      || available[index]
      || { text: options.script || fileContent, beats: temporaryReviewBeats(options.script || fileContent) }
    const reviewAssets = options.reviewAssets || assets || {}
    const reviewOptions = await prepareSceneReview(reviewScope, reviewAssets, storyboardReviewOptions(options.episodeId, chatCompletion))
    const review = await reviewCreativeScene(reviewScope, scene, reviewAssets, reviewOptions)
    stampSceneReview(scene, review)
  }
  return storyboard
}

// ---- 单镜重生成（供 POST /episodes/:id/shots/:shotId/regenerate 使用）----

// 16000：思考型模型的 max_tokens 同时覆盖思考与正文（见 config.storyboard.maxOutputTokens 注释）。
// 6000 时 deepseek-v4-flash-vision-exp 的思考阶段就能耗尽全部预算、正文为空（2026-10-08 实证）。
const REGEN_SHOT_MAX_TOKENS = 16000
const REGEN_SHOT_ATTEMPTS = 2

// 单镜重生成：以前镜承接（Airlock）+ 本镜叙事任务 + 后镜期望状态为上下文，LLM 重写整镜。
// ctx: { current, prev, next, related, sceneTitle, scriptSpan, instruction }，字段驼峰。
// 返回 { shot, rawText }：shot 为归一后的单镜对象（含叙事四件套；时轴字段由调用方决定是否采用）。
export async function regenerateShot(ctx, assets, style = '', opts = {}) {
  let { current } = ctx || {}
  const { prev, next, sceneTitle, scriptSpan, instruction, blockingPlan } = ctx || {}
  if (!current || !current.description) {
    throw new Error('本镜缺少可重生成的内容')
  }
  // 剧本合同化（批次2b）：重生成按当前镜的绑定拍点重载事实（路由侧从 shot_script_beats
  // 取好传入）——不允许只拿 scriptSpan 重新自由发挥（三条生产路径同一契约）。
  const beatFacts = Array.isArray(ctx?.beatFacts) ? ctx.beatFacts : []
  // 清理锁定骨架中已不属本镜 scriptSpan 的旧 causeSpan（2026-12-27 ep55 镜3-6 实证）：
  // actionIntent 在单镜创作契约里是锁定字段、模型不许改，而创作验收 validateActionIntent 在单镜模式只比本镜 scriptSpan
  // （previousShots=[]）。若库内旧 causeSpan 非逐字原文（如「永……和……宫」转写省略号），模型连改 3 次也修不了、必 502。
  // 这里只在本次重抽本地骨架把非法旧诱因置空（合法 causeSpan 逐字保留不动），不放宽创作验收判据。
  {
    const rawIntent = typeof current.actionIntent === 'string'
      ? (() => { try { return JSON.parse(current.actionIntent) } catch { return null } })()
      : current.actionIntent
    const staleCause = String(rawIntent?.causeSpan || '').trim()
    if (staleCause) {
      const segs = String(current.goal || '').split('|').map((x) => x.trim())
      const goalReaction = String(segs[3] || '').replace(/^反应\s*[{(]?/, '').replace(/[})]\s*$/, '').trim()
      const compactCause = (v) => String(v ?? '').trim().replace(/[\s，。；;、,.!?！？]/g, '')
      const ownSpan = String(scriptSpan || current.scriptSpan || '')
      if (goalReaction && !compactCause(ownSpan).includes(compactCause(staleCause))) {
        current = { ...current, actionIntent: { ...rawIntent, causeSpan: '' } }
        console.warn(`[regenerateShot] 旧骨架 causeSpan「${staleCause}」不在本镜 scriptSpan 原文中（锁定字段模型不可改），已在本次重抽骨架置空`)
      }
    }
  }
  let planFallback = null
  if (ctx?.reviewScope && timingPlanValue(current.timingPlan ?? current.timing_plan_json)) {
    const reviewAssets = ctx.reviewAssets || assets || {}
    const reviewOptions = await prepareSceneReview(ctx.reviewScope, reviewAssets, storyboardReviewOptions(opts.episodeId, chatCompletion))
    // scriptSpan 必须随 current 一起进计划核对（2026-11-22 实测 502 根因之一）：路由构造的
    // ctx.current 不含 scriptSpan（它挂在 ctx 层，只有后面创作消息那步才并进 current），
    // 于是 planProjection 拿到的 span 为空 → scriptBeatIds=[] → 绑定判据把每个时间事件的
    // sourceRefs 都判成「不在本镜承接的原文中」→ 确定性 clear-conflict → 补丁失败 → 502。
    // 这里补的正是本函数后半段已经在用的同一个 span，不改任何判据。
    const currentWithSpan = { ...current, scriptSpan: scriptSpan || current.scriptSpan }
    const repaired = await ensureRegenerationPlan(currentWithSpan, ctx.reviewScope, reviewAssets, {
      ...reviewOptions, repairAttempts: config.storyboard.semanticReview.repairAttempts, fallbackMode: true,
    })
    if (repaired.degraded) {
      // AI 计划复核冲突补丁未修好：本地基准骨架已对齐锁定镜长，直接用它继续写画面，不再 502。
      current = repaired.current
      planFallback = { kind: 'original-aligned', reason: String(repaired.degradeReason || '').slice(0, 500) }
    } else if (repaired.baselineFailed) {
      // 旧骨架本身装不下锁定镜长或结构坏：平台自动排轴重排 → 再不行退原生 legacy 路径，避免跳过检查后在 parseRegenShot 连烧 3 次再 502。
      const fb = buildFallbackRegenerationPlan(currentWithSpan, ctx.reviewScope)
      current = fb.current
      planFallback = { kind: fb.kind, reason: String(repaired.degradeReason || '').slice(0, 500) }
    } else {
      current = repaired.current
    }
    // 复核「不确定」不是「有冲突」（2026-11-22）：uncertain 多为复核员拿不准或那次 LLM 抖动，
    // 旧逻辑直接 fail() → 整个单镜重生成被一刀切死成 502。现在按原计划继续重生成并留痕；
    // 真冲突（clear-conflict）仍在 ensureRegenerationPlan 内走补丁，补不出来才抛错。
    if (repaired.uncertain) {
      console.warn(`[regenerateShot] 旧计划复核不确定，按原计划继续重生成：${semanticReviewNotes(repaired.review)}`)
    }
  }
  const assetMaps = assets ? buildAssetMaps(assets) : null
  const knownPropNames = Array.isArray(assets?.props) ? new Set(assetMaps.props.values()) : null
  const assetListPrompt = buildAssetListPrompt(assets, '', { context: { current, prev, next, beatFacts, blockingPlan, instruction } })

  const skillRules = loadSkillRules()

  // 打戏条件注入（与 generateStoryboard 同源口径 2026-10-17）：单镜重生成同样按三档路由——
  // 玄幻/仙侠 → R3 专档；写实/现代 → R1 专档；分不清题材但含对抗信号 → 通用档保底。
  // 判定文本取本镜剧本片段 + 场次名 + 本镜画面/动作描述（单镜语境下没有整本可用）。
  const combatSource = [scriptSpan, sceneTitle, current.description, current.actionNote]
    .filter(Boolean).map(String).join('\n')
  const combatStyle = sceneCombatStyle(combatSource, style)
  const combatBlock = combatStyle === 'xuanhuan'
    ? `\n<skill_combat_xuanhuan_rules>\n${skillRules.combatXuanhuan}\n</skill_combat_xuanhuan_rules>\n【本镜判为玄幻/仙侠档（R3）——以上玄幻打戏专档为 R3 打斗域的唯一权威（三轮攻守换位 / 13 种三层复合元素 / 大场面比例尺 / 阵营色锁）。若重写内容涉及打斗，必须逐条遵守。】\n`
    : combatStyle === 'real'
    ? `\n<skill_combat_real_rules>\n${skillRules.combatReal}\n</skill_combat_real_rules>\n【本镜判为写实/现代档（R1）——以上写实打戏专档为 R1 打斗域的唯一权威（11 环动力链 / 招式序列化 / 防守三态 / 合规转译 / 多人调度）。若重写内容涉及打斗，必须逐条遵守。】\n`
    : sceneHasCombat(combatSource)
    ? `\n<skill_combat_rules>\n${skillRules.combat}\n</skill_combat_rules>\n【本镜含打斗——以上打戏方法论为打斗域的唯一权威规则（构思层先行 / 黄金颗粒度 / 一镜一动一反馈 / 尺度四件套 / 五维交替 / 豁免表按戏型放行）。若重写内容涉及打斗，必须逐条遵守。】\n`
    : ''

  const messages = buildShotCreativeMessages({
    current: { ...current, scriptSpan: scriptSpan || current.scriptSpan },
    shotNumber: current.shotNumber,
    locationRefs: ctx?.locationRefs || [],
    previousPhysical: physicalStatePrevious(ctx?.previousShots || (prev ? [prev] : []), current),
    blockingPlan,
    prev,
    next,
    style,
    assetListPrompt,
    combatBlock,
    renderMediumRule: flatMediumCreativeRule(assets, current),
    segmentHead: ctx?.segmentHead === true,
    instruction: (instruction || '').trim() || '在保持锁定骨架与前后镜衔接不变的前提下，重写本镜创作字段。',
    beatFacts,
  })


  // 解析 + 归一：extractFirstJson → 单镜对象 → 包 scenes 壳复用整场归一（duration clamp、对白 endTime）→ 资产名匹配
  let lastDurationClamps = []
  let lastTimingIssues = []
  // P1 第一刀（2026-11-09）：finalState 渲染用中文名→英文名映射——无英文名的角色
  // 回退中文名（已声明资产名保留中文是 finalFrameHasUndeclaredChinese 的合法口径）。
  const finalStateNameEnOf = (zhName) => {
    const n = String(zhName || '').trim()
    for (const c of assets?.characters || []) {
      if (String(c?.name || '').trim() === n) {
        const en = String(c?.name_en || c?.nameEn || '').trim()
        return en || n
      }
    }
    // 道具名也要映射（2026-11-11 ep48 镜1-5 实证）：holding 的中文道具名在翻译失败/降级时
    // 会以中文形态留在 final_frame（"holding the 被单"）——末帧是出片硬约束句，汉字会被
    // 当台词念出（骨架契约）。此前靠翻译器顺带英文化掩盖了本缺口，翻译一失败就暴露。
    for (const p of assets?.props || []) {
      if (String(p?.name || '').trim() === n) {
        const en = String(p?.name_en || p?.nameEn || '').trim()
        return en || n
      }
    }
    return n
  }
  // 补全判据（2026-11-13 治本）：同 generateStoryboard 口径——finalState 的合法角色据此补入 characters。
  const knownCharNames = new Set((assets?.characters || []).map((c) => String(c?.name || '').trim()).filter(Boolean))
  const isKnownCharacter = (name) => knownCharNames.has(String(name || '').trim())
  let lastRegenScopeFail = ''
  const parseRegenShot = (raw) => {
    lastRegenScopeFail = ''
    try {
      const jsonStr = extractFirstJson(raw)
      if (!jsonStr) return null
      const data = JSON.parse(jsonStr)
      const creative = data?.shot || data
      // 兼容分支（2026-11-22 第二刀）：模型仍按老契约给 finalState 结构时，沿用原结构化
      // 校验+渲染路径（行为不变）；只给文本时走文本路径——description/actionNote 恒定必填，
      // 末帧要么给文本、要么给结构。
      // 兼容分支仅限「没给 finalFrame 文本、只给 finalState 结构」：有文本末帧就走现行文本契约，
      // 忽略模型顺带吐出的 initialState/finalState 数组（防被老校验 requireInitial 打死）。
      const hasStructuredFinal = !String(creative?.finalFrame || '').trim() && Array.isArray(creative?.finalState)
      if (!creative || typeof creative !== 'object'
        || !String(creative.description || '').trim() || !String(creative.actionNote || '').trim()
        || (!hasStructuredFinal && !String(creative.finalFrame || '').trim())) return null
      const tones = Array.isArray(creative.dialogue) ? creative.dialogue : []
      const existingTiming = timingPlanValue(current.timingPlan ?? current.timing_plan_json)
      const baseShot = {
        ...mergeCreativeFields(current, creative),
        scriptSpan: scriptSpan || current.scriptSpan,
        dialogue: (Array.isArray(current.dialogue) ? current.dialogue : []).map((line, index) => ({
          ...line,
          tone: String(existingTiming ? line.tone || '' : tones[index]?.tone || line.tone || '').trim(),
        })),
      }
      // 两条路径共用同一个 shotRaw 变量：结构路径随后用渲染器确定性覆盖三列文本，
      // 文本路径直接采信 finalFrame 一句话（同源派生 worldStateOut，不可能互相矛盾）。
      let shotRaw = baseShot
      if (hasStructuredFinal) {
        shotRaw = {
          ...baseShot,
          ...(creative.initialState !== undefined ? { initialState: normalizeFinalStateEntries(creative.initialState) } : {}),
          finalState: normalizeFinalStateEntries(creative.finalState),
          finalLight: String(creative.finalLight || '').trim(),
          worldStateIn: lockedWorldStateIn(current, prev, blockingPlan, current.characters, creative, { segmentHead: ctx?.segmentHead === true, history: ctx?.previousShots || (prev ? [prev] : []) }),
        }
      } else {
        const finalFrame = String(creative.finalFrame || '').trim()
        shotRaw = {
          ...baseShot,
          finalFrame,
          worldStateOut: finalFrame,
          worldStateIn: lockedWorldStateIn(current, prev, blockingPlan, current.characters, creative, { segmentHead: ctx?.segmentHead === true, history: ctx?.previousShots || (prev ? [prev] : []) }),
          // 枚举选择器：模型显式给出则用校验后合法条目；未给出时保留 current 原值（避免单镜重写误清手工标注）
          relations: creative.relations !== undefined ? normalizeRelations(creative.relations).relations : (Array.isArray(current.relations) ? current.relations : []),
          characterPresence: creative.characterPresence !== undefined ? normalizePresence(creative.characterPresence, { characters: toNameArr(current.characters), knownCharacters: knownCharNames, requireComplete: false }).presence : (Array.isArray(current.characterPresence) ? current.characterPresence : []),
          factBindings: [],
        }
        // 景别 × 主体可见范围（方案 A · 通用版）：越界 / 非法值打回修复重试（模型改文字即可修好）；
        // 缺声明只告警不拦；无角色镜不判。
        const scopeCheck = checkVisibleScope({
          shotType: current.shotType ?? current.shot_type,
          raw: creative.visibleScope,
          hasCharacter: toNameArr(current.characters).length > 0,
        })
        if (scopeCheck.errors.length) {
          lastSemIssues = scopeCheck.errors.map((message) => ({ code: 'SHOT_SIZE_SCOPE', message }))
          lastRegenScopeFail = scopeCheck.errors.join('；')
          return null
        }
        if (scopeCheck.warnings.length) console.warn(`[regenerateShot] 镜 ${current.shotNumber || current.shot_number || ''}：${scopeCheck.warnings.join('；')}`)
        if (scopeCheck.scope) shotRaw.visibleScope = scopeCheck.scope
      }
      if (existingTiming) {
        // 单镜重写锁定原镜长与时轴（与 UI「保持时长与时轴不变」一致）：把末尾保持余量对齐到原镜长，
        // 使时间计划推导值 = 原 duration，既避免拿模型不可改的时长差去死磕重试，也保证 timingPlan 落库自洽。
        const targetDuration = Number(current.duration)
        const boundPlan = bindDirectorTiming(shotRaw, existingTiming)
        const probe = shotTimingEvaluation({ ...shotRaw, timingPlan: boundPlan })
        if (!probe || probe.errors.length) {
          lastSemIssues = (probe?.errors || ['时间计划校验失败']).map((message) => ({ code: 'DIRECTOR_TIMING_CONFLICT', message }))
          return null
        }
        let finalPlan = boundPlan
        if (Number.isFinite(targetDuration) && targetDuration >= 0.33) {
          const tail = Math.round((targetDuration - probe.contentSeconds) * 1000) / 1000
          if (tail < 0) {
            lastSemIssues = [{ code: 'DIRECTOR_TIMING_CONFLICT', message: `本镜时间计划内容至少需 ${probe.contentSeconds}s，超过原镜长 ${targetDuration}s` }]
            return null
          }
          finalPlan = { ...boundPlan, tailHoldSeconds: tail,
            tailReason: tail > 0 ? String(boundPlan.tailReason || '').trim() || '延续末态以保持原镜长' : String(boundPlan.tailReason || '') }
        }
        shotRaw.timingPlan = finalPlan
        const applied = applyShotTimingPlan({ ...shotRaw, duration: targetDuration, startTime: 0, start_time: undefined,
          dialogue: shotRaw.dialogue.map(({ startTime, endTime, ...d }) => d), endTime: undefined, end_time: undefined })
        Object.assign(shotRaw, applied)
      }
      if (hasStructuredFinal) {
        // 剧本合同化（批次2b）：语义结构与末帧同闸——错误进 lastSemIssues 走
        // generateWithVerify 修复重试通道；合格才挂到 shotRaw（含绑定拍点为空的镜零行为差异）。
        shotRaw.characterPresence = creative.characterPresence
        mergeContinuityPresenceCharacters({ scenes: [{ shots: [shotRaw] }] }, { knownCharacters: knownCharNames })
        const semantics = normalizeShotSemantics(creative, {
          characters: toNameArr(shotRaw.characters),
          knownCharacters: knownCharNames,
          requireComplete: true,
          beatFacts,
          fields: {
            description: String(creative.description || ''),
            actionNote: String(creative.actionNote || ''),
            finalState: JSON.stringify(creative.finalState || []),
          },
        })
        const semanticIssues = semantics.errors.map((message) => ({ code: 'SHOT_SEMANTICS_INVALID', message }))
        if (!Array.isArray(creative.initialState)) semanticIssues.push({ code: 'INITIAL_STATE_REQUIRED', message: '新创作镜头必须输出 initialState 数组；不能沿用旧结构冒充本次创作' })
        if (toNameArr(shotRaw.characters).length && !shotRaw.worldStateIn && !Array.isArray(creative.initialState)) semanticIssues.push({ code: 'WORLD_STATE_IN_MISSING', message: '本镜缺少 worldStateIn 进镜态，不能用上镜旧画面代替' })
        const stateResult = validateShotStates(shotRaw, { knownCharacters: knownCharNames, knownProps: knownPropNames, locationRefs: ctx?.locationRefs || [],
          previousShot: physicalStatePrevious(ctx?.previousShots || (prev ? [prev] : []), shotRaw), requireInitial: true,
          continuousWorld: ctx?.continuousWorld === true && parseTransition(current.transitionIn ?? current.transition_in).technique?.id !== 'ellipsis' })
        semanticIssues.push(...stateResult.errors)
        if (!stateResult.errors.length) { shotRaw.initialState = stateResult.initial.entries; shotRaw.finalState = stateResult.final.entries }
        // 末帧只接受结构数组；其余三列由平台确定性渲染，无旧文本双轨。
        {
          // 已在语义校验前统一名单，末帧不得再拿补人前的 current.characters 二次校验。
          const regenChars = toNameArr(shotRaw.characters)
          const stateErrors = validateFinalState(shotRaw.finalState, { characters: regenChars, knownCharacters: knownCharNames, knownProps: knownPropNames, locationRefs: ctx?.locationRefs || [] })
          if (stateErrors.length || semanticIssues.length) {
            lastSemIssues = [...semanticIssues, ...stateErrors.map((message) => ({ code: 'FINAL_STATE_INVALID', message }))]
            return null
          }
          const openingViews = renderInitialStateViews(stateResult.initial.entries, { nameEnOf: finalStateNameEnOf, locationRefs: ctx?.locationRefs || [] })
          shotRaw.initialStateJson = JSON.stringify(stateResult.initial.entries)
          shotRaw.worldStateIn = openingViews.zh
          delete shotRaw.initialState
          const views = renderFinalStateViews(shotRaw.finalState, {
            locationRefs: ctx?.locationRefs || [],
            nameEnOf: finalStateNameEnOf,
            light: String(shotRaw.finalLight || '').trim(),
          })
          shotRaw.worldStateOut = views.zh
          shotRaw.finalFrame = views.finalFrame
          shotRaw.final_state_json = JSON.stringify(shotRaw.finalState)
          shotRaw.finalStateJson = shotRaw.final_state_json
          shotRaw.relations = semantics.relations
          shotRaw.characterPresence = semantics.presence
          shotRaw.factBindings = semantics.bindings
          delete shotRaw.finalState
          delete shotRaw.finalLight
        }
      }
      const normalized = normalizeStoryboard(
        { scenes: [{ title: sceneTitle || '单镜', locationRefs: ctx?.locationRefs || [], shots: [shotRaw] }] },
        { normalizationScope: 'shot', isSegmentLast: ctx.isSegmentLast !== false }
      )
      lastDurationClamps = Array.isArray(normalized.durationClamps) ? normalized.durationClamps : []
      lastTimingIssues = normalized.durationIssues || []
      let shot = normalized.scenes[0].shots[0]
      mergeContinuityPresenceCharacters({ scenes: [{ shots: [shot] }] }, { knownCharacters: assetMaps?.characters })
      if (assetMaps) shot = normalizeShotAssets(shot, assetMaps)
      if (!shot.description || !shot.finalFrame) return null
      return shot
    } catch (e) {
      // 不再静默吞掉结构性异常（2026-11-18）：normalizeStoryboard 抛的「场次 1 没有镜头」
      // 等根因此前连同解析失败一起被吞成 null，重试耗尽只剩一句泛化错误无处归因。
      console.warn(`[regenerateShot] 单镜解析/归一失败：${e?.message || e}`)
      return null
    }
  }

  // generateWithVerify 返回的是原始产出文本（validate 仅做验收），验收通过后再解析归一。
  // W2：验收 = 结构解析 + 分镜语义契约（主体在场/表演下限），语义不过把错误清单注入下一轮重试。
  let lastSemIssues = []
  const rawResult = await generateWithVerify(
    (attempt) => {
      let attemptMessages = messages
      if (attempt > 1 && lastSemIssues.length) {
        attemptMessages = [...messages]
        attemptMessages[1] = {
          role: 'user',
          content: `${messages[1].content}\n\n【平台分镜契约修复重试】上一次产出存在以下契约问题，请逐条修复（只修所列项，保留其余内容与时长）：\n${lastSemIssues.map((e) => `- [${e.code}] ${e.message}`).join('\n')}`,
        }
      }
      return chatCompletion(attemptMessages, {
        temperature: attempt === 1 ? 0.6 : 0.3,
        maxTokens: REGEN_SHOT_MAX_TOKENS,
        responseFormat: { type: 'json_object' },
        timeoutMs: config.timeouts.llm.standard,
        maxAttempts: 2,
        disableThinking: true,
        usageContext: { task: 'shot-regenerate', attempt, episodeId: opts.episodeId },
      })
    },
    (raw) => {
      const shot = parseRegenShot(raw)
      if (!shot) return false
      // 单镜重生成同样补齐画幅/剧本/角色描述（口径与整篇生成一致；episodeId 缺省退回旧口径）。
      const semCtx = opts?.episodeId
        ? loadPerfContext(opts.episodeId, { scenes: (assets && assets.scenes) || [], props: (assets && assets.props) || [] })
        : { characters: (assets && assets.characters) || [], scenes: (assets && assets.scenes) || [], props: (assets && assets.props) || [] }
      const sem = validateStoryboardPerformance({ scenes: [{ shots: [shot] }] }, { ...semCtx, singleShot: true })
      const directorIssues = directorShotIssues(shot, {
        requireGoal: Boolean(String(current.goal || '').trim()),
      })
      const languageIssues = creativeLanguageIssuesOf(shot, ctx?.locationRefs || [])
      lastSemIssues = [...sem.errors, ...directorIssues, ...languageIssues, ...lastTimingIssues]
      // 与主流程同口径（2026-10-25 免疫表；2026-12-27 词表降级更新）：R 系启发式、GOAL_REACTION_NOT_ACTED
      // 与 SPACE_EVIDENCE_WEAK 均已降为 warn、不进 sem.errors。硬契约错误（时长/时间轴/资产等）必须重写到达标；
      // 免疫表内非错误级残留不卡重抽。空数组 every() 恒 true = 零硬错误即通过。
      return !lastTimingIssues.length && !languageIssues.length && !directorIssues.length
        && sem.errors.every((e) => REPAIR_IMMUNE_CODES.has(e?.code))
    },
    { attempts: REGEN_SHOT_ATTEMPTS + 1, label: 'regenerateShot' }
  )
  const regenShot = rawResult ? parseRegenShot(rawResult) : null
  if (!regenShot || lastTimingIssues.length) {
    const detail = lastTimingIssues.length
      ? lastTimingIssues.map((issue) => issue.message).join('；')
      : (lastRegenScopeFail || (lastSemIssues.length ? lastSemIssues.map((issue) => issue?.message || String(issue)).filter(Boolean).join('；') : ''))
    throw new Error(detail || 'AI 未产出有效的单镜重写结果')
  }
  backfillStoryboardAssets({ scenes: [{ shots: [regenShot] }] }, assets)
  backfillStoryboardSpace({ scenes: [{ shots: [regenShot] }] }, assets?.scenes || [])
  const reviewScope = ctx.reviewScope || { text: scriptSpan || current.scriptSpan,
    beats: beatFacts.length ? beatFacts : temporaryReviewBeats(scriptSpan || current.scriptSpan || '') }
  const reviewAssets = ctx.reviewAssets || assets || {}
  let review = null
  try {
    const reviewOptions = await prepareSceneReview(reviewScope, reviewAssets, storyboardReviewOptions(opts.episodeId, chatCompletion))
    review = await reviewCreativeScene(reviewScope, { shots: [regenShot] }, reviewAssets, reviewOptions)
    stampSceneReview({ shots: [regenShot] }, review)
  } catch (e) {
    // 2026-12-27：单镜已生成成功，生成后复核的基线准备异常不得再 502 丢弃成果。
    // 降级为 uncertain proof（出片按"未确认"警告、用户可确认放行），保留新画面落库。
    const message = String(e?.message || e)
    console.warn('[regenerateShot] 生成后复核基线异常，保留已生成稿并降级为待核对:', message)
    try {
      const proof = createManualReviewProof(regenShot, { scope: reviewScope, assets: reviewAssets })
      regenShot.semanticReview = { ...proof, status: 'uncertain', reviewer: 'model', issues: [] }
    } catch { /* 无法签 proof 时保持无 proof，出片侧按未核对处理 */ }
    review = { verdict: 'uncertain', issues: [], diagnostics: [`复核未完成：${message}`], failed: true }
  }
  // 保留重生成草稿，明确冲突由当前版本证明呈现，不能以结构通过宣称内容通过。
  return { shot: regenShot, durationClamps: lastDurationClamps, semanticErrors: lastSemIssues,
    planFallback,
    semanticReview: { verdict: review.verdict, issues: review.issues, diagnostics: review.diagnostics } }
}

// 出片提示词预算守卫：按「对成片影响最小」的顺序自动瘦身——先移除道具引用（道具图是为近景交互准备的，仅出现在
// 远景/背景中的道具纯属冗余，靠场景图与文字描述即可），仍超再移除次要场景引用（保留首个 = 本场主场景）。
// ratio 为安全系数（默认 0.98，留 2% 余量防英译长度波动，实测残差可达 ±500）。
// 2026-10-10 用户拍板：H3_PROMPT_CHAR_LIMIT 已调高至 20000，本守卫在现配置下不再触发
// （estimate 超不过 20000×0.98）；仅当上限调回低位时复活。
export function enforcePromptBudget(storyboard, assets, ratio = 0.98) {
  const limit = h3ProviderProfile.capabilities.promptCharLimit * ratio
  const budgetCtx = { assetNames: assets }
  let trimmedProp = 0
  let trimmedScene = 0
  for (const scene of (storyboard?.scenes || [])) {
    for (const shot of (scene.shots || [])) {
      let est = estimateShotVideoPromptChars(shot, budgetCtx).estimated
      while (est > limit && (shot.propAssets || []).length) {
        shot.propAssets = shot.propAssets.slice(0, -1)
        trimmedProp++
        est = estimateShotVideoPromptChars(shot, budgetCtx).estimated
      }
      while (est > limit && (shot.sceneAssets || []).length > 1) {
        shot.sceneAssets = shot.sceneAssets.slice(0, 1)
        trimmedScene++
        est = estimateShotVideoPromptChars(shot, budgetCtx).estimated
      }
    }
  }
  if (trimmedProp || trimmedScene) {
    console.log(`[generateStoryboard] 出片提示词预算守卫：自动瘦身 ${trimmedProp} 个道具引用 + ${trimmedScene} 个次要场景引用（保证 ≤ H3 上限）`)
  }
  return trimmedProp + trimmedScene
}

const FAKE_SPEAKER_WORDS = new Set(['音效', '音效台词', '字幕', '字幕淡入', '片尾字幕', '题材', '旁白字幕', 'BGM', 'bgm', '音乐'])
const isFakeSpeaker = (name) => FAKE_SPEAKER_WORDS.has(String(name || '').trim())

// 水平机位枚举（2026-09-26 对齐 Skill 分镜规则·机位体系：侧45度为对话与叙事默认机位，新增侧45度/正侧/主观）
const CAMERA_ANGLE_VALUES = ['正面', '侧45度', '侧面', '正侧', '背面', '过肩', '主观', '俯拍', '仰拍']
// 俯仰枚举（与水平机位正交的第二维）
const CAMERA_ELEVATION_VALUES = ['平视', '微俯', '俯拍', '大俯角', '微仰', '仰拍', '大仰角']

// ─── Skill 表头 → 结构化字段的确定性解析（2026-09-27）───────────────────────
// 根因：Skill 分镜表头形如「### 镜头 01 | O2 室外半封闭 | 中景 | 标准 35mm | 侧45度+微俯 | 跟拍 | 人物镜头」，
// 七个槽位中「侧45度+微俯」是两个正交维度（水平机位 × 俯仰）、「标准 35mm」是焦段——
// 但规整链路只有 LLM 一条入口，表头从未被结构化解析。实测全库 camera_elevation 全空、
// camera_angle 只剩「正面/侧面」两档（LLM 把复合机位拍扁成一档），lens 全空：
// 下游 h3PromptTranslator 明明完整支持 侧45度/微俯/大俯角 与 mm 焦段，却永远收不到值——
// 分镜设计的机位体系在入库这一步就丢了，出片侧只能按「正面/侧面」重建，镜间衔接必然跳。
// 解法：表头是确定性文本，不依赖 LLM 自觉。规整后按镜头序号回读原始文本表头，补全空缺字段
// （只填空缺，LLM 已正确拆出的值不覆盖）。
const HEADER_ANGLE_PATTERNS = [
  // 长词优先：「侧45度」含「侧」，「大俯角」含「俯」，必须先匹配更具体的
  { value: '侧45度', re: /侧\s*45\s*度/ },
  { value: '正侧', re: /正侧/ },
  { value: '侧面', re: /侧面/ },
  { value: '正面', re: /正面/ },
  { value: '过肩', re: /过肩/ },
  { value: '背面', re: /背面/ },
  { value: '主观', re: /主观|POV/i },
]
const HEADER_ELEVATION_PATTERNS = [
  { value: '大俯角', re: /大俯角/ },
  { value: '大仰角', re: /大仰角/ },
  { value: '微俯', re: /微俯/ },
  { value: '微仰', re: /微仰/ },
  { value: '俯拍', re: /俯拍|俯视/ },
  { value: '仰拍', re: /仰拍|仰视/ },
  { value: '平视', re: /平视/ },
]
// 从表头槽位文本解析水平机位 + 俯仰（两维独立，可同时命中，如「侧45度+微俯」）
function parseHeaderAngleElevation(slot) {
  const s = String(slot || '')
  const angle = HEADER_ANGLE_PATTERNS.find((p) => p.re.test(s))?.value || ''
  const elevation = HEADER_ELEVATION_PATTERNS.find((p) => p.re.test(s))?.value || ''
  return { angle, elevation }
}
// 从表头槽位解析焦段：「标准 35mm」「中长焦 85mm」「微距 100mm」原样返回该槽
function parseHeaderLens(slot) {
  const s = String(slot || '').trim()
  if (!s) return ''
  // 必须含 mm 数字或镜头类型词，否则不是焦段槽（避免把景别/运镜误当焦段）
  if (/\d+\s*mm/i.test(s) || /超广角|广角|中长焦|长焦|微距|标准/.test(s)) return s
  return ''
}
// 景别槽：整槽即景别词（十档口径，与 skillContract 一致；归一到产线四档由 normalizeShotType 负责）
const HEADER_SHOT_TYPE_RE = new RegExp(`^(${shotTypeTermsText('|')})$`)
// 空间类型槽：槽首即代号（S1-S4/O1/O2/X），后可跟名称，如「O2 室外半封闭」「S4 室内超大型」
const HEADER_SPACE_TYPE_RE = /^(S[1-4]|O[12]|X)(?=[\s\u4e00-\u9fa5]|$)/
// 运镜词（与 h3PromptTranslator.CAMERA_MAP 的中文键同族；俯拍/仰拍属机位俯仰，不在此列）
const HEADER_MOVEMENT_RE = /固定|推|拉|摇|移|跟|升|降|环绕|旋转|手持|甩/
// 从表头槽位解析景别：整槽精确命中才认（避免把「中近景的镜头缓缓推近」这类长句误当景别槽）
function parseHeaderShotType(slot) {
  const s = String(slot || '').trim()
  return HEADER_SHOT_TYPE_RE.test(s) ? s : ''
}
// 从表头槽位解析空间类型代号
function parseHeaderSpaceType(slot) {
  const m = String(slot || '').trim().match(HEADER_SPACE_TYPE_RE)
  return m ? m[1] : ''
}
// 从表头槽位解析运镜：含运镜词即认（运镜词集合与机位/景别/焦段/空间/主体槽词汇不相交，不会误挂）
function parseHeaderMovement(slot) {
  const s = String(slot || '').trim()
  return HEADER_MOVEMENT_RE.test(s) ? s : ''
}
// 把一份原始分镜文本切成「镜头序号 → 表头槽位数组」。
// 兼容 Skill 的 `### 镜头 01 | ... | ...` 与规整前的 `镜头 1 | ...` 等写法。
export function parseStoryboardTextHeaders(sourceText) {
  const map = new Map()
  const lines = String(sourceText || '').split('\n')
  for (const line of lines) {
    const t = line.trim()
    if (!t) continue
    // 必须含竖线分隔且首段以「镜头」开头（Skill 表头特征）
    if (!t.includes('|') || !/^#{0,6}\s*\**\s*(?:镜头|shot)\s*\d+/i.test(t)) continue
    const cells = t
      .replace(/^#{0,6}\s*/, '')   // 去 Markdown 标题标记
      .replace(/\*\*/g, '')         // 去加粗标记
      .split('|')
      .map((c) => c.trim())
    if (cells.length < 3) continue
    const numMatch = cells[0].match(/(?:镜头|shot)\s*(\d+)/i)
    if (!numMatch) continue
    const shotNo = Number(numMatch[1])
    if (Number.isFinite(shotNo)) map.set(shotNo, cells)
  }
  return map
}
// 按镜头序号对应的表头，补全 LLM 漏拆的机位/俯仰/焦段/景别/空间类型/运镜。
// 槽位归属不靠猜位置：全表头扫一遍，用「模式命中」直接定位（机位槽含角度词、焦段槽含 mm、
// 景别槽整槽即景别词、空间槽槽首是代号、运镜槽含运镜词），位置漂移（少槽/多槽/表头被改）都不会误挂。
export function backfillFromHeader(shot, cells) {
  if (!cells || !cells.length) return shot
  const joined = cells.join(' | ')
  const { angle, elevation } = parseHeaderAngleElevation(joined)
  const lens = cells.map(parseHeaderLens).find(Boolean) || ''
  const shotType = cells.map(parseHeaderShotType).find(Boolean) || ''
  const spaceType = cells.map(parseHeaderSpaceType).find(Boolean) || ''
  const movement = cells.map(parseHeaderMovement).find(Boolean) || ''
  const next = { ...shot }
  if (!next.cameraAngle && !next.camera_angle) {
    if (angle) next.cameraAngle = angle
  }
  if (!next.cameraElevation && !next.camera_elevation) {
    if (elevation) next.cameraElevation = elevation
  }
  if (!String(next.lens || '').trim() && lens) next.lens = lens
  if (!String(next.shotType || next.shot_type || '').trim() && shotType) next.shotType = shotType
  if (!String(next.spaceType || next.space_type || '').trim() && spaceType) next.spaceType = spaceType
  // 运镜特例：规整契约默认「固定」，LLM 漏拆时库里的「固定」与真空无法区分——
  // 表头是权威：只要表头有运镜且不是「固定」，而当前值是空或默认「固定」，就以表头为准。
  if (movement && movement !== '固定') {
    const cur = String(next.cameraMovement || next.camera_movement || '').trim()
    if (!cur || cur === '固定') next.cameraMovement = movement
  } else if (movement === '固定' && !String(next.cameraMovement || '').trim()) {
    next.cameraMovement = movement
  }
  return next
}

// 与 storyboardValidator 的台词语速估算保持同一口径（chars / speechRateMaxCharsPerSec），
// 用于推导每句台词的 endTime（AI 不输出该字段，程序统一计算）
const DIALOGUE_SPEECH_RATE = Number(config.storyboard?.speechRateMaxCharsPerSec) || 4.5
const DIALOGUE_SPEECH_MIN_CHARS = Number(config.storyboard?.speechRateMinChars) || 3
const DIALOGUE_MIN_LINE_SEC = config.storyboard.speechMinLineSec
// 镜内两句台词的最小间隔（B1 错峰口径：后句开口 ≥ 前句收口 + 0.2s）。
// 与 scriptDialogueBackfill 的 nextAvailableStart、episodes.js autoFixDialogueOverlap 的 GAP
// 同值——三处是同一条铁律的三个执行点，此处是生成期（生产管线内）的确定性执行。
const DIALOGUE_LINE_GAP_SEC = config.storyboard.speechLineGapSec

// L2（2026-10-10）targetDuration 死参整链删除：前端无任何入口传该值（全仓 grep 零命中），
// 后端恒为 0——"时长目标"prompt 分支、按场分配时长（allocateSceneDurations）、总时长漂移
// 警告全部是永远走不到的死代码。镜头时长只受物理边界 [durationMin, durationMax] 约束（见下）。
// 超时段按镜边界确定性拆分（2026-10-19）：段是「一次 H3 生成」的物理单元，上限是模型硬边界。
// 只动段分组：镜时长、镜顺序、时间轴、台词全部不变；拆出的各段继承原段的段级字段
//（声景/配乐/站位声明，同一场内成立）。段末时间行为始终由 actionNote 决定；
// 出片编译期只加强已显式声明的定格，不给连续动作补定格，拆段不改变该口径。
// 贪心：从左到右尽量装满（段数最少）；末段不足下限时从上一段末尾匀镜（上一段须仍 ≥ 下限）。
function splitSegmentShots(shots, segMax, segMin) {
  // 毫秒取整累加，避免 0.3+0.7 类小数浮点尾差误判 >segMax / <segMin
  const sumOf = (p) => Math.round(p.reduce((n, x) => n + (Number(x.duration) || 0), 0) * 1000) / 1000
  const parts = []
  let cur = []
  let curSum = 0
  for (const shot of shots) {
    const d = Number(shot.duration) || 0
    if (cur.length && Math.round((curSum + d) * 1000) / 1000 > segMax) {
      parts.push(cur)
      cur = []
      curSum = 0
    }
    cur.push(shot)
    curSum = Math.round((curSum + d) * 1000) / 1000
  }
  if (cur.length) parts.push(cur)
  if (parts.length <= 1) return parts
  const last = parts[parts.length - 1]
  while (sumOf(last) < segMin) {
    const prev = parts[parts.length - 2]
    if (!prev || prev.length <= 1 || sumOf(prev) - (Number(prev[prev.length - 1].duration) || 0) < segMin) break
    last.unshift(prev.pop())
  }
  return parts
}

// 文件导入未显式给出 segments 时，把同场连续短镜按 4–15s 出片段边界合并成段（不再一镜一段），
// 让 2.5s / 0.8s 这类短切点作为段内切点校验，而不是每镜单独按单切段 >=4s 误拒。
function ensureFileSegments(scenes, segMin, segMax) {
  return (Array.isArray(scenes) ? scenes : []).map((scene) => {
    if (!scene || (Array.isArray(scene.segments) && scene.segments.length)) return scene
    const shots = (Array.isArray(scene.shots) ? scene.shots : []).map((s) => ({ ...s, duration: Number(s?.duration) || 0 }))
    const parts = splitSegmentShots(shots, segMax, segMin)
    return {
      ...scene,
      segments: parts.map((part) => ({
        duration: Math.round(part.reduce((n, x) => n + (Number(x.duration) || 0), 0) * 1000) / 1000,
        overallSoundscape: '', nonDiegeticMusic: '', blockingPlan: '', shots: part,
      })),
    }
  })
}

function parseJsonish(v, fallback) {
  if (Array.isArray(v)) return v
  if (v && typeof v === 'object') return v
  try { const p = JSON.parse(String(v ?? '')); return p ?? fallback } catch { return fallback }
}

// 契约字段确定性补齐：把"字段写法不合规"在落库前机械补齐，不再消耗 LLM 重跑。
// 返回统计（供调用方记日志/回执），不改结构、不动创作内容。
// 资产 @ 标注（2026-11-05，治「分镜描述不着色」与 CHARACTER_IMD_COVERAGE_MISSING 的同源病）：
// 契约要求画面文本用 @角色名/@道具名 标记资产（见本文件主生成提示词字段清单），但模型会退化成
// 裸名字。UI 着色（ShotRow.parsedDescription 只匹配 `@名字`）与校验器角色覆盖判定
// （storyboardContractValidator:593 只认 `@名字`/英文名/带位次的世界状态）都只认 @ —— 同一处
// 写法漂移同时表现为「描述不高亮」和「角色覆盖缺失 error」。与 repairContractFields 同哲学：
// 写法不合规就在落库边界机械补齐，只加 @ 前缀，不动一个字、不改语义。
// 只标 characters/propAssets（场景名多为主题词，「@客厅中央」会把短语切碎，收益为负）。
// 单趟替换：长名优先匹配、已带 @ 的保留，避免短名二次切走长名的一段。
export function annotateAssetMentions(text, names = []) {
  let out = String(text || '')
  if (!out) return out
  const list = [...new Set(names.map((n) => String(n || '').trim()).filter((n) => n.length >= 2))]
    .sort((a, b) => b.length - a.length)
  if (!list.length) return out
  const alt = list.map((n) => escapeRegExp(n)).join('|')
  // 同名注脚去重：「@名字（@名字）/（名字）」是同一实体的二次点名——出片侧会把同一主体
  // 当两个实体（与契约「前景单实例」同理），落库边界先收敛成单次 @点名，再走常规补 @。
  out = out.replace(new RegExp(`@?(${alt})[（(]@?\\1[）)]`, 'g'), '@$1')
  const re = new RegExp(`@?(?:${alt})`, 'g')
  return out.replace(re, (m) => (m.startsWith('@') ? m : `@${m}`))
}

export function repairContractFields(scenes, { characters = [], repairDialogueTimes = false } = {}) {
  const nameMap = new Map()
  for (const c of characters || []) {
    const zh = String(c?.name || '').trim()
    const en = String(c?.name_en || c?.nameEn || '').trim()
    if (zh && en) nameMap.set(zh, en)
  }
  const stats = { finalFrameName: 0, mentionAt: 0, dialogueShift: 0, stateAnchor: 0, skippedNoMap: 0 }
  for (const scene of scenes || []) {
    for (const shot of scene?.shots || []) {
      // ① finalFrame 注入中文角色名（治 R1）：英文名旁补 (中文名)，位置描述沿用原句，不编造位置
      const ffKey = shot.finalFrame != null ? 'finalFrame' : (shot.final_frame != null ? 'final_frame' : 'finalFrame')
      const ffRaw = String(shot[ffKey] || '')
      let ff = ffRaw
      const chars = parseJsonish(shot.characters, [])
      for (const zh of (Array.isArray(chars) ? chars : []).map((x) => String(x || '').trim()).filter(Boolean)) {
        if (!ff || ff.includes(zh)) continue
        const en = nameMap.get(zh)
        if (!en) { stats.skippedNoMap += 1; continue }
        if (ff.includes(en)) { ff = ff.replace(en, `${en} (${zh})`); stats.finalFrameName += 1 }
      }
      // ② worldStateOut 派生的状态锚点（治 FINAL_FRAME_STATE_MISMATCH）
      // 姿态类目词 ≠ 静止（2026-10-26）：「站姿/立姿」只描述身体形态；与「奔跑中/行走中」
      // 等运动状态并存时角色在动，追加 "Standing still." 等于给奔跑末帧硬钉站定指令。
      const wso = String(shot.worldStateOut ?? shot.world_state_out ?? '')
      const wsoHasMotion = hasMotionState(wso)
      // 整镜级盲补的追加门槛（2026-11-02 ep41 4-2/4-4 实证收紧）：画面内全部主体的姿态要求
      // 都是「站立」时才允许追加全局 "Standing still."。多姿态画面（一站一卧）追加会把站词
      // 写进含趴卧角色的末帧，触发 POSTURE_OPPOSITE_RE 冲突、拦死锚点自愈（自愈器宁漏修不误修），
      // 制造出平台自己无法收敛的死错误。姿态要求混合时交给 computeFinalFrameAnchorPatch
      // 按角色归属补齐（storyboardMaintenance）。判据与校验器/自愈器同一份（stateAnchorRequirements）。
      const postureNames = new Set(['seated', 'standing', 'kneeling', 'prone', 'lying'])
      const postureReqs = stateAnchorRequirements(filterOffscreenStateEntries(wso)).filter((r) => postureNames.has(r.name))
      const allStandingPosture = postureReqs.length > 0 && postureReqs.every((r) => r.name === 'standing')
      if (ff && allStandingPosture && !wsoHasMotion && !/\bstanding\b/i.test(ff)) {
        ff = `${ff.trim()} Standing still.`
        stats.stateAnchor += 1
      }
      if (ff !== ffRaw) shot[ffKey] = ff
      // ③ 台词时间轴平移进镜范围（治 DIALOGUE_OUTSIDE_SHOT；判据查绝对时间轴，不是镜内相对时间）
      // 2026-11-05 ep47 二轮修正：强推 startTime 到「镜首+0.5s」时必须**同 delta 平移 endTime**——
      // 此前只动起点不动收口，落库出现 endTime < startTime 的双基准畸形（下游 audioSyncQc 的
      // end-start 为负、compileShot 截断判定失真）。平移保持句时长不变，两键永远同一时间轴。
      const st = Number(shot.startTime ?? shot.start_time)
      const en = Number(shot.endTime ?? shot.end_time)
      const raw = shot.dialogue
      const lines = parseJsonish(raw, null)
      if (repairDialogueTimes && Array.isArray(lines) && lines.length && Number.isFinite(st) && Number.isFinite(en)) {
        let changed = false
        for (const l of lines) {
          if (!l || typeof l !== 'object') continue
          const t = Number(l.startTime ?? l.start_time)
          if (Number.isFinite(t) && (t < st || t > en)) {
            const newStart = Math.round((st + 0.5) * 1000) / 1000
            const shift = newStart - t
            l.startTime = newStart
            l.start_time = newStart
            const oldEnd = Number(l.endTime)
            if (Number.isFinite(oldEnd)) {
              l.endTime = Math.round((oldEnd + shift) * 1000) / 1000
            }
            changed = true
          }
        }
        if (changed) {
          shot.dialogue = Array.isArray(raw) ? lines : JSON.stringify(lines)
          stats.dialogueShift += 1
        }
      }
      // ④ description 资产 @ 标注（2026-11-05）：只补 @ 前缀，不动文字。字符名取自 characters，
      // 道具名取自 propAssets——两者都是"画面里必须点名"的实体（校验器/UI 着色都按 @ 认）。
      const descRaw = String(shot.description || '')
      if (descRaw) {
        const mentionNames = [
          ...(Array.isArray(chars) ? chars : []),
          ...parseJsonish(shot.propAssets ?? shot.prop_assets, []),
        ]
        const annotated = annotateAssetMentions(descRaw, mentionNames)
        if (annotated !== descRaw) {
          shot.description = annotated
          stats.mentionAt += 1
        }
      }
    }
  }
  return stats
}

// 计算单镜的内容最低时长（2026-11-04）：台词说不完 + 动作演不完 = 不能压到这么短。
// 用于时长预算分配的 floor——按比例压缩时不会把台词密集的镜压到念不完。
// 口径与校验器一致：failRate（最快档 6 字/秒）判"至少几秒才能念完"；beatSecMin 判"至少几秒才能演完"。
// 台词和动作可并行（边说边动），取较大值而非累加。
function computeShotContentFloor(shot, { segmentLast = true } = {}) {
  const beatSecMin = Number(config.storyboard?.beatSecMin) || 2.0
  const cutMin = Math.max(0.1, Number(config.storyboard?.cutDurationMin) || 0.33)

  // 台词下限口径与 normDialogue 同源（规划语速 + 句间隙）——此前用「最快语速 + 取单句
  // 最大值」：多句镜下限只按最长一句算，而落库 endTime 按全句之和排，双台词镜必然超载
  // （ep47 实证：4s 镜装 6.25s 台词，1-3 被切到只剩 1.5s）。下限要保证「错峰后全部
  // 台词装得下」，必须是 Σ句 + 0.2×(n-1)；单句镜行为不变（无间隙项）。
  // 慢档联动（2026-11-18，审计 A6 三口径错位修复）：语气位含慢档词的台词按慢档 3.5 字/秒
  // 计划与判定（toneSpeedTier 单点），此前一律 ÷4.5 → 慢档长句 floor 偏小、R10 按慢档判
  // 必然 DIALOGUE_TOO_LONG_FOR_SHOT 每次生成白跑一轮无效重试。failFit 取「错峰后末句按
  // 最快档也念得完」的下限（与 R10 fail 口径同源），与 dialogueSec 取较大者。
  const dialogueSec = dialogueContentSeconds(shot)

  // 动作拍点不参与「靠延长镜长装下多个主动作」：MiniMax H3 官方约束是一个短镜头
  // 只放一个主要动作，复杂事件必须拆镜头（skillContract.js:165 / config.js:105-111，
  // 官方原文「时间戳表示新镜头从什么时候开始，不是动作要持续多久」）。用更长的
  // 片段保留过载动作序列只会继续丢拍，正确做法是减拍点 / 拆切点，不是抬 duration。
  const actionText = String(shot.actionNote || '')
  const atBeats = (actionText.match(/At\s*\d+(?:\.\d+)?\s*s?/gi) || []).length
  // 拍点数不计入时长（2026-11-08 ep47 实证）：本函数在 normalizeStoryboard 里先于
  // 「4a 主动作超载降级」执行——模型多写的 At 拍点随后会被抹成 1 戳，若按原始拍点数
  // 派生时长，撑起时长的拍点被抹掉、时长却留下（3 拍点×2s=6s 镜只剩 1 拍 = 垃圾时间）。
  // 时长必须按降级后的最终形态（≤1 个带戳主动作）派生，与上方"不靠延长镜长装多动作"一致。
  const actionSec = atBeats > 0 ? beatSecMin : 0

  // 段末定格预留（2026-11-18）：R10 对显式定格的段末镜扣末 1 秒说话预算——floor 先把这
  // 1 秒预留出来，避免「floor 满足、R10 扣完超时」的必然误报。
  const tailHoldReserve = segmentLast ? dialogueTailHoldSeconds(shot) : 0
  return Math.max(cutMin, Math.ceil(Math.max(dialogueSec + tailHoldReserve, actionSec)))
}

export function normalizeStoryboard(storyboard, { minDuration = config.storyboard?.durationMin ?? 4, sourceText = '', script = '', characters = [], durationBudget = null, deriveDuration = false, normalizationScope = 'document', isSegmentLast = true, preserveDurations = false } = {}) {
  const shotOnly = normalizationScope === 'shot'
  const scenes = Array.isArray(storyboard?.scenes) ? storyboard.scenes : []
  if (!scenes.length) throw new Error('分镜结果缺少 scenes')

  // ── 段内切三层规整（2026-10-13，任务#3）────────────────────────────────
  // 输出结构 scenes → segments → shots。兼容两种输入：
  //   ① LLM 按新契约输出 segments：镜按【切点】口径 clamp（cutDurationMin/Max，默认 0.33-15s），
  //     段时长 = Σ镜时长（clamp 到 durationMin..durationMax，默认 4-15s，Σ<下限自动补齐末镜）；
  //   ② 旧输出无 segments（文件导入/存量路径）：每镜自动包一段，走原 minDuration..durationMax 口径。
  // 规整后 scene 同时携带 segments（段层真相）与 shots（拍平镜像）——下游既有代码
  // （scene.shots 迭代）零改动，落库时按 segments 写段表、按 shots 写镜表。
  const segMin = Math.max(1, Number(config.storyboard?.durationMin) || 4)
  const segMax = Math.max(segMin, Number(config.storyboard?.durationMax) || 15)
  const cutMin = Math.max(0.1, Number(config.storyboard?.cutDurationMin) || 0.33)
  const cutMax = Math.max(cutMin, Number(config.storyboard?.cutDurationMax) || 15)

  // Skill 表头确定性回填（2026-09-27）：源文本里的表头是机位/俯仰/焦段/景别/空间/运镜的唯一权威来源，
  // LLM 拍扁或漏拆时在此补全。按「全局镜头序号」对齐表头（分镜文件的镜头编号全场连续；
  // 若 LLM 把场次划错，全局序号仍然对得上——匹配不到就不补，绝不猜）。
  const headerIndex = parseStoryboardTextHeaders(sourceText)
  let headerFilled = 0
  let globalShotNo = 0

  const durationCeil = config.storyboard?.durationMax ?? 15
  let cursor = 0
  let clampedCount = 0
  const durationClamps = []
  const durationIssues = []
  const segmentSplits = []
  // 拍点时间基准归一计数（见 normalizedShots 内的逐镜判据）
  let beatRebaseCount = 0
  const beatRebases = []
  let beatDemoteCount = 0
  const beatDemotes = []
  const normalizedScenes = scenes.map((scene, sceneIndex) => {
    // 场起点：cursor 此刻的值 = 本场第一个镜的绝对开始秒（拍点归一的平移基准）
    const sceneStartTime = cursor
    // 模型自报时间轴的场起点（首镜 startTime）：拍点归一优先用模型自己的时间轴平移——
    // 时长派生会改写镜长，派生后的新时间轴与模型写拍点用的时间轴错位（2026-11-08 ep47：
    // 模型按 3s/镜写拍点、派生成 6s/镜，按新轴平移全成负数 → 归一静默放弃、拍点越界）。
    let sceneStartAi = null
    const hasSegments = Array.isArray(scene.segments) && scene.segments.length > 0
    // 段层分组：新契约用 LLM 输出的 segments；旧输出（文件导入/存量路径）每镜自动包一段。
    // 空段（有段对象、shots 为空）必须丢弃：段=一次 H3 生成单元，没有镜头就没有可生成的内容，
    // 留着会被契约校验判 SEGMENT_EMPTY / 段时长 0s 拦死整集（2026-10-13 实测场2第3/4段空段）。
    // 段号在下方按序重排，丢段不留空号。
    const rawGroups = hasSegments
      ? scene.segments.map((seg) => ({ raw: seg || {}, shots: Array.isArray(seg?.shots) ? seg.shots : [] }))
      : (Array.isArray(scene.shots) ? scene.shots : []).map((s) => ({ raw: {}, shots: [s] }))
    const segmentGroups = rawGroups.filter((g) => g.shots.length)
    if (segmentGroups.length !== rawGroups.length) {
      console.warn(`[normalizeStoryboard] 场次 ${sceneIndex + 1}：丢弃 ${rawGroups.length - segmentGroups.length} 个空段（无镜头的段不是生成单元）`)
    }
    if (!segmentGroups.length) {
      throw new Error(`场次 ${sceneIndex + 1} 没有镜头`)
    }
    // 镜时长 clamp 边界：段内切点口径（默认 0.33-15s）；无段结构走段边界 4-15s（导入/存量兼容）
    const shotMin = hasSegments || shotOnly ? cutMin : minDuration
    const shotMax = hasSegments || shotOnly ? cutMax : durationCeil
    let shotSeq = 0

    const normalizedSegments = segmentGroups.map((group) => {
      const normalizedShots = group.shots.map((rawShot) => {
      const shotIndex = shotSeq
      shotSeq += 1
      // 表头回填：按全局序号（1-based）取表头。只在 LLM 未给出对应字段时补，已拆出的一律保留。
      // 用别名而非改参数——下游大量 shot.xxx 引用必须读到回填后的值。
      globalShotNo += 1
      const headerCells = headerIndex.get(globalShotNo)
      // 规整入口按当前 actionNote/dialogue 重派生绑定快照；用户手改路径走 applyShotTimingPlan 直连校验，不经此处。
      const rawTimingPlan = timingPlanValue(rawShot.timingPlan ?? rawShot.timing_plan_json)
      const timedRawShot = rawTimingPlan ? { ...rawShot, timingPlan: bindDirectorTiming(rawShot, rawTimingPlan) } : rawShot
      const shot = applyShotTimingPlan(headerCells ? backfillFromHeader(timedRawShot, headerCells) : timedRawShot)
      if (shot !== rawShot) {
        const key = (s) =>
          `${s.cameraAngle || ''}|${s.cameraElevation || ''}|${s.lens || ''}|${s.shotType || ''}|${s.spaceType || ''}|${s.cameraMovement || ''}`
        if (key(shot) !== key(rawShot)) headerFilled++
      }
      const shotNumberKey = String(shot.shotNumber || shot.shot_number || `${sceneIndex + 1}-${shotIndex + 1}`).trim()
      const declaredDuration = shot.duration == null || shot.duration === '' ? null : Number(shot.duration)
      const rawDur = declaredDuration == null ? computeShotContentFloor(shot) : declaredDuration
      // 内容时长下限·无条件化（2026-11-04 治本）：此前 contentFloor 只在「剧本标注了总时长
      // 且需压缩」的 budget 分支内生效——没标注时长的剧本（ep47 实证：1-6 台词 20 字留 3s，
      // 生成于内容下限上线之后仍漏）整块跳过，条件性防线静默失效（AGENTS §10 无条件不变式）。
      // 现改为逐镜无条件钳制：低于内容下限（台词 ÷ 最快语速 + 拍点倒推，computeShotContentFloor）
      // 一律抬到下限，随 durationClamps 明细走既有告警链；上限仍以 shotMax 收口。三条生产路径
      // （主生成/文件规整/单镜重生成）共用本归一器，一处生效三路同治。
      const contentFloorNow = shotTimingEvaluation(shot)?.minimumSeconds ?? computeShotContentFloor(shot, { segmentLast: shotOnly ? isSegmentLast : group.shots[group.shots.length - 1] === rawShot })
      // 时长派生（2026-11-08 P1 治根，仅 AI 整本生成路径）：不再采用模型自报的 duration——
      // 模型按「先有时长再填内容」的思路把镜拉长，是成片垃圾时间的根因。改为直接采用
      // 内容预算时长（computeShotContentFloor：台词 ÷ 规划语速 + 拍点 × 2s），时长由内容决定，
      // 没有余量需要「保持到最后一帧」去填。文件导入与单镜重生成不走派生（尊重用户原稿/锁定时长）。
      const preserveDuration = !!timingPlanValue(shot.timingPlan) || preserveDurations || shotOnly || !!sourceText || shot.locked === true || shot.locked === 1
      // 亚秒切点：精度保留到毫秒（round3），不再 Math.round 归整——0.33s 极短镜若被
      // 归成 0 会直接丢镜；段总时长在提交层仍 clamp 到官方 4-15 整数秒，两者不冲突
      // （Σ镜时长 = 整数时切点表与提交时长一致）。
      const round3 = (n) => Math.round(Number(n) * 1000) / 1000
      const duration = preserveDuration ? rawDur : deriveDuration
        ? round3(Math.max(shotMin, Math.min(shotMax, contentFloorNow)))
        : round3(Math.max(shotMin, Math.min(shotMax, Math.max(rawDur, contentFloorNow))))
      if (duration < shotMin || duration > shotMax || duration < contentFloorNow) {
        durationIssues.push({ shotNumber: shotNumberKey, code: 'SHOT_TIMING_CONFLICT', duration, minRequired: contentFloorNow,
          message: `镜 ${shotNumberKey} 时长 ${duration}s 与当前语速/动作规划约需 ${contentFloorNow}s 或切点边界 ${shotMin}-${shotMax}s 冲突；保留明确时长，请核对语速和时间安排或重规划` })
      }
      if (!deriveDuration && duration !== rawDur) {
        clampedCount++
        // L1（2026-10-10）：clamp 明细随返回值带出——生成/规整入口据此向用户告警，
        // 不再只进 server 日志（用户原稿的 3s/20s 被静默改成 4s/15s 属于"骗用户"）。
        durationClamps.push({ shotNumber: shotNumberKey, raw: rawDur, clamped: duration })
      }
      const startTime = cursor
      const endTime = round3(startTime + duration)
      cursor = endTime

      const aiStart = Number(shot.startTime ?? shot.start_time ?? 0)
      if (shotIndex === 0 && Number.isFinite(aiStart)) sceneStartAi = aiStart

      // ★ dialogue 重建白名单必须带上 offscreen / voiceover（2026-10-11）：这两个布尔是出片侧
      // 画外音/旁白分支的**唯一驱动**（compileShot 台词行循环读 d.offscreen / d.voiceover）。
      // 此前本处按固定 5 字段重建、把它们静默丢弃——契约（skillContract.js:65）与三处生成模板
      // （:1293/:1638/:1966）都写了，字段却到不了库，全库实测「offscreen 键 0 次」即由此。
      // 改提示词不改这里等于没改：**提示词 → 本处白名单 → 落库**是三段，缺任何一段都是死字段。
      // 只在模型**写了**这个键时透传（写了 false 也落 false），未写则不落键——这样"写了 false"
      // 与"压根没写"可区分，将来才能查"必填的 offscreen 是否漏写"（规则写的是每句必填）。
      // 取值按三种写法归一（true / 1 / 字符串 "true"），与下游 compileShot 的读法同口径。
      const normBool = (v) => {
        if (v === true || v === 1) return true
        if (typeof v === 'string' && v.trim().toLowerCase() === 'true') return true
        return false
      }
      let dialogue = null
      let fakeSfx = ''
      const collectDialogue = (rawList, { preserveSourceOrder = false } = {}) => {
        const list = []
        for (const d of rawList) {
          const n = { ...d, character: String(d?.character || ''), tone: String(d?.tone || ''),
            text: String(d?.text ?? d?.line ?? d?.content ?? '') }
          if (isFakeSpeaker(n.character)) {
            fakeSfx = [fakeSfx, n.text].filter(Boolean).join('；')
            continue
          }
          if (n.text) list.push(n)
        }
        // A timing plan addresses dialogue by source-array index. Preserve that order through
        // normalization so the later binding check sees the same lines at the same indexes.
        const scheduled = preserveSourceOrder ? list : scheduleDialogue(list, { shotStart: startTime, sourceStart: aiStart, duration: rawDur })
        return scheduled.map((d) => ({
          character: d.character, tone: d.tone, text: d.text, startTime: d.startTime, endTime: d.endTime,
          ...(d.offscreen != null || d.offScreen != null ? { offscreen: normBool(d.offscreen ?? d.offScreen) } : {}),
          ...(d.voiceover != null || d.voiceOver != null ? { voiceover: normBool(d.voiceover ?? d.voiceOver) } : {}),
          ...(d.pauseSeconds != null ? { pauseSeconds: d.pauseSeconds } : {}),
        }))
      }
      const rawDialogue = shot.dialogue
      const parsedDialogue = parseDialogueDetailed(rawDialogue)
      if (parsedDialogue.error) {
        durationIssues.push({ shotNumber: shotNumberKey, code: 'DIALOGUE_JSON_INVALID', message: `镜 ${shotNumberKey} 台词无法解析：${parsedDialogue.error}，请修正原数据` })
      } else {
        const list = collectDialogue(parsedDialogue.lines, { preserveSourceOrder: !!timingPlanValue(shot.timingPlan) })
        dialogue = list.length ? list : null
      }
      if (fakeSfx) {
        shot.soundEffects = [shot.soundEffects, fakeSfx].filter(Boolean).join('；')
      }

      // ── 拍点时间基准归一（2026-10-31）：契约要求 actionNote 拍点用**镜内相对秒**（从 0
      // 起算），模型却惯写场次相对秒（10-12 集29 第3场 5 镜、10-31 集41 6 镜，同病两次实证
      // ——台词是全片绝对秒，模型自然把拍点也统一成同一基准）。判据与维护器
      // autoFixActionBeatTimes 完全同套：拍点越出本镜时长、且整体平移「场次起点差」后
      // 恰好落进镜窗才动，绝不猜。在生成边界直接归一，用户不再需要点「一键修复」；
      // 只动中文 actionNote，不动结构化状态与末帧。
      let actionNote = String(shot.actionNote || '').trim()
      {
        const grace = Number(config.storyboard?.beatTimeGraceSec) || 0
        // 平移基准优先取模型自报时间轴（aiStart - 模型场起点），与模型写拍点用的轴同轴；
        // 模型没写 startTime 时才退回派生轴（旧行为）。
        const sceneOffset = Number.isFinite(aiStart) && sceneStartAi != null
          ? aiStart - sceneStartAi
          : startTime - sceneStartTime
        if (actionNote && duration && sceneOffset > 0) {
          const beats = parseActionTimeUpperBounds(actionNote)
          const hasOverflow = beats.some((v) => v > duration + grace)
          const fitsAfterShift = beats.every((v) => v - sceneOffset >= -grace && v - sceneOffset <= duration + grace)
          // 区间下界保护：「7-9s」平移 -8s 会产出「-1-1s」畸形负时间——有下界越零就放弃平移
          const lowersSafe = parseActionTimeLowerBounds(actionNote).every((v) => v - sceneOffset >= 0)
          if (hasOverflow && fitsAfterShift && lowersSafe) {
            const rebased = rebaseActionTimeText(actionNote, sceneOffset)
            if (rebased && rebased !== actionNote) {
              beatRebases.push({ shotNumber: shotNumberKey, raw: sceneOffset })
              actionNote = rebased
              beatRebaseCount++
            }
          }
        }
      }

      // ── 4a 主动作超载降级（2026-11-05，确定性兜底）：契约要求一镜一个主要动作、
      // 第二个主动作拆新切点（一镜一主动作纪律，2026-12-22 核查修正：并非官方条文；
      // skillContract actionNote），但 LLM 约束是
      // 概率性的——超载分镜漏进来时校验只有 warn（R4/R12），出片模型实测会丢拍/压缩/
      // 乱序（段436：4s 镜 3 拍点+1 台词，成片逐拍错位）。本处在生成边界做不变式兜底：
      // 独立主动作时间戳 >1（parseActionPoints，与 R4 事件数同口径）→ 保留首个、去掉
      // 其余时间戳，被去戳动作降级为无时刻的附带动作描述。镜数/时长/时间轴不动，
      // 只动中文 actionNote。
      {
        const stampPoints = parseActionPoints(actionNote)
        const outOfWindow = parseActionTimeUpperBounds(actionNote).some((value) => value > duration)
          || parseActionTimeLowerBounds(actionNote).some((value) => value < 0) || dialogueTailHoldSeconds({ ...shot, actionNote, duration }) > duration
        if (outOfWindow) durationIssues.push({ shotNumber: shotNumberKey, code: 'ACTION_BEAT_OUT_OF_RANGE', duration,
          message: `镜 ${shotNumberKey} 的动作拍点超出 ${duration}s，保留原拍点，请调整时间或重规划` })
        if (stampPoints.length > 1 && !outOfWindow) {
          const { text: demotedText, demoted } = demoteExtraActionBeats(actionNote)
          if (demotedText && demoted > 0 && demotedText !== actionNote) {
            beatDemotes.push({ shotNumber: shotNumberKey, from: stampPoints.length, removed: demoted })
            actionNote = demotedText
            beatDemoteCount++
          }
        }
      }

      const normalizedShot = {
        ...(shot.locked !== undefined ? { locked: !!shot.locked } : {}),
        shotNumber: shotNumberKey,
        shotType: normalizeShotType(shot.shotType),
        startTime,
        endTime,
        duration,
        description: String(shot.description || '').trim(),
        actionNote,
        scriptSpan: String(shot.scriptSpan || shot.script_span || '').trim(),
        cameraMovement: String(shot.cameraMovement || '固定').trim(),
        soundEffects: String(shot.soundEffects || '').trim(),
        overallSoundscape: String(shot.overallSoundscape || '').trim(),
        nonDiegeticMusic: String(shot.nonDiegeticMusic || '').trim(),
        dialogue,
        characters: Array.isArray(shot.characters) ? shot.characters.map(String) : [],
        sceneAssets: Array.isArray(shot.sceneAssets) ? shot.sceneAssets.map(String) : [],
        propAssets: Array.isArray(shot.propAssets) ? shot.propAssets.map(String) : [],
        finalFrame: stripCjkParentheticals(String(shot.finalFrame || '').trim()),
        purpose: String(shot.purpose || '').trim(),
        goal: String(shot.goal || '').trim(),
        emotionTone: String(shot.emotionTone || shot.emotion_tone || '').trim(),
        actionIntent: normalizeActionIntent(shot.actionIntent ?? shot.action_intent_json),
        // 主镜/辅助镜：段级判据用它核销「每段至少一主镜」（复用既有 shots.shot_role）。
        shotRole: ['主镜', '辅助镜'].includes(String(shot.shotRole || shot.shot_role || '').trim())
          ? String(shot.shotRole || shot.shot_role || '').trim()
          : '',
        infoPoints: (Array.isArray(shot.infoPoints) ? shot.infoPoints : (Array.isArray(shot.info_points) ? shot.info_points : []))
          .map((p) => String(p || '').trim()).filter(Boolean),
        worldStateOut: String(shot.worldStateOut || shot.world_state_out || '').trim(),
        // 末帧状态结构化单一事实源（P1 第一刀 · 2026-11-09）：regenerateShot 渲染前的
        // 原始结构透传落库（shots.final_state_json）。此处漏收会被固定键集合静默丢弃——
        // UPDATE 落库写空、结构断链（与当年情绪锚点「漏④」同型）。空串 = 旧链路。
        ...(shot.initialState !== undefined || shot.initialStateJson !== undefined || shot.initial_state_json !== undefined ? {
          initialStateJson: typeof (shot.initialStateJson ?? shot.initial_state_json) === 'string' ? (shot.initialStateJson ?? shot.initial_state_json) : JSON.stringify(shot.initialState ?? shot.initialStateJson ?? shot.initial_state_json),
        } : {}),
        finalStateJson: String(shot.finalStateJson || shot.final_state_json || (Array.isArray(shot.finalState) ? JSON.stringify(shot.finalState) : '')).trim(),
        // 剧本合同化（批次2b 断链修复 2026-11-18）：语义结构三列与拍点绑定此前被本固定键
        // 白名单整组丢弃——生成期产出（relations/characterPresence/factBindings、计划层
        // scriptBeatIds）到不了落库层，语义机检空转、scriptBeatIds 退化为 span 回映射，
        // 且单镜重生成路由会按「空数组落 '[]' = 显式清空」把旧结构抹掉。三条生产路径全部
        // 经过本归一器，此处透传一处即三路同治。仅透传已过 normalizeShotSemantics 校验的
        // 数组形态；畸形形状丢弃交保存端兜底。
        ...(shot.relations !== undefined ? { relations: parseSemanticArray(shot.relations).status === 'invalid' ? shot.relations : parseSemanticArray(shot.relations).entries } : {}),
        // 主体可见范围声明（方案 A 第二刀）：与上面语义三列同型——固定键白名单漏收即静默丢弃，
        // 生成期硬门校验过的声明到不了落库层（列建好也永远写不进去）。三条生产路径都过本归一器，
        // 此处透传一处即三路同治；未声明不补键（扫描期不报缺声明）。
        ...(shot.visibleScope !== undefined || shot.visible_scope !== undefined
          ? { visibleScope: String(shot.visibleScope ?? shot.visible_scope ?? '').trim() } : {}),
        ...(shot.characterPresence !== undefined ? { characterPresence: parseSemanticArray(shot.characterPresence).status === 'invalid' ? shot.characterPresence : parseSemanticArray(shot.characterPresence).entries } : {}),
        ...(shot.factBindings !== undefined ? { factBindings: parseSemanticArray(shot.factBindings).status === 'invalid' ? shot.factBindings : parseSemanticArray(shot.factBindings).entries } : {}),
        ...(Array.isArray(shot.scriptBeatIds) ? { scriptBeatIds: shot.scriptBeatIds } : {}),
        ...(shot.semanticReview ? { semanticReview: shot.semanticReview } : {}),
        // ─── Skill 新增字段（2026-09-26）：此前本函数的固定键集合会把它们整段丢弃，
        // 导致镜头契约产出的焦段/机位俯仰/五层色彩/人声/空间类型全部到不了下游。
        // 保留条件：枚举型字段做取值校验（防模型吐垃圾），文本型字段直接透传。
        spaceType: String(shot.spaceType || shot.space_type || '').trim(),
        spaceEvidence: String(shot.spaceEvidence || shot.space_evidence || '').trim(),
        lens: String(shot.lens || '').trim(),
        colorLighting: String(shot.colorLighting || shot.color_lighting || '').trim(),
        humanVoice: String(shot.humanVoice || shot.human_voice || '').trim(),
        // 接续字段必须在规整时保真，否则下游会把原本声明的硬切/离场降级成软接续。
        transitionIn: normalizeTransitionValue(shot.transitionIn || shot.transition_in),
        transitionOut: String(shot.transitionOut || shot.transition_out || '').trim(),
        worldStateIn: String(shot.worldStateIn || shot.world_state_in || '').trim(),
        // 镜级道具状态（2026-11-04 断链修复）：契约/提示词/落库三段本就齐全
        //（道具清单【可用状态】引导 → 本键 → episodes 整本保存 resolveShotPropStates 落 asset_states_json），
        // 唯独本白名单无此键——LLM 产出被规整层静默丢弃，asset_states_json 生成期恒空，
        // compileShot 的 propStateDescEn 状态替换永不触发。透传条件：纯对象（{道具名: 状态key}）；
        // 数组/字符串等畸形形状丢弃，保存端 resolveShotPropStates 会再校验并告警。
        ...(shot.propStates && typeof shot.propStates === 'object' && !Array.isArray(shot.propStates)
          ? { propStates: shot.propStates }
          : (shot.prop_states && typeof shot.prop_states === 'object' && !Array.isArray(shot.prop_states)
              ? { propStates: shot.prop_states }
              : {})),
        ...(typeof shot.isCombat === 'boolean' ? { isCombat: shot.isCombat } : {}),
        ...(CAMERA_ANGLE_VALUES.includes(shot.cameraAngle || shot.camera_angle)
          ? { cameraAngle: shot.cameraAngle || shot.camera_angle }
          : {}),
        ...(CAMERA_ELEVATION_VALUES.includes(shot.cameraElevation || shot.camera_elevation)
          ? { cameraElevation: shot.cameraElevation || shot.camera_elevation }
          : {}),
        // 兼容旧数据键：历史分镜若仍带驼峰/下划线 camera_angle 亦一并保留
        ...(CAMERA_ANGLE_VALUES.includes(shot.camera_angle) ? { camera_angle: shot.camera_angle } : {}),
      }

      // 机位派生（2026-11-08 P0 治根）已于 2026-11-22 随情绪锚点退役整段删除：
      // 机位由计划层直接选型（preparePlanSegments 校验 shotType/cameraAngle 合法性），
      // 规整层不再按锚点覆盖模型选型。
      if (timingPlanValue(shot.timingPlan)) {
        normalizedShot.timingPlan = bindDirectorTiming(normalizedShot, shot.timingPlan)
        Object.assign(normalizedShot, applyShotTimingPlan(normalizedShot, { checkDerived: false }))
      }
      return normalizedShot
      })

      // 段时长 = Σ镜时长；不足段下限（4s）自动补齐末镜（单切段 2-3s 收齐到 4s）；
      // 超出段上限（15s）在下方按镜边界确定性拆段（splitSegmentShots）——上限是 H3 单次
      // 生成的物理边界，不是创作裁决（2026-10-19：实测带拆段指引重试 12 次不收敛，改由规整层兜底）。
      let segDur = Math.round(normalizedShots.reduce((sum, s) => sum + s.duration, 0) * 1000) / 1000
      if (!shotOnly && segDur < segMin && normalizedShots.length) {
        durationIssues.push({ shotNumber: normalizedShots[0].shotNumber, code: 'SEGMENT_DURATION_INVALID', duration: segDur,
          message: `生成段总长 ${segDur}s 低于 ${segMin}s，请与兼容邻镜组合或明确调整时长；系统未延长末镜` })
      }

      return {
        duration: segDur,
        overallSoundscape: String(group.raw.overallSoundscape || group.raw.overall_soundscape || '').trim(),
        nonDiegeticMusic: String(group.raw.nonDiegeticMusic || group.raw.non_diegetic_music || '').trim(),
        // 段级站位（2026-10-17 对齐 Skill 段级站位纪律）：LLM 输出透传，落库 segments.blocking_plan，
        // 校验侧据此判「多角色段缺站位声明」；空串=未声明（老数据/LLM 漏写）。
        blockingPlan: String(group.raw.blockingPlan || group.raw.blocking_plan || '').trim(),
        shots: normalizedShots,
      }
    })

    // 段超上限确定性拆段：只动段分组（shots 数组边界），镜时长/镜顺序/时间轴/台词全部不变。
    const expandedSegments = []
    for (const seg of normalizedSegments) {
      if (shotOnly || seg.duration <= segMax) { expandedSegments.push(seg); continue }
      const parts = splitSegmentShots(seg.shots, segMax, segMin)
      if (parts.length > 1) {
        segmentSplits.push({ sceneIndex: sceneIndex + 1, rawSum: seg.duration, parts: parts.map((p) => p.reduce((n, x) => n + x.duration, 0)) })
      }
      for (const part of parts) {
        expandedSegments.push({
          duration: Math.round(part.reduce((n, x) => n + x.duration, 0) * 1000) / 1000,
          overallSoundscape: seg.overallSoundscape,
          nonDiegeticMusic: seg.nonDiegeticMusic,
          blockingPlan: seg.blockingPlan,
          shots: part,
        })
      }
    }

    // 段值回填镜：声景/配乐是段级字段，出片链路（任务#4 前仍按镜读）需要镜级值
    const flatShots = []
    for (const seg of expandedSegments) {
      for (const s of seg.shots) {
        if (!s.overallSoundscape && seg.overallSoundscape) s.overallSoundscape = seg.overallSoundscape
        if (!s.nonDiegeticMusic && seg.nonDiegeticMusic) s.nonDiegeticMusic = seg.nonDiegeticMusic
        flatShots.push(s)
      }
    }

    return {
      ...scene,
      title: String(scene.title || `场次${sceneIndex + 1}`).trim(),
      ...(scene.locationRefs !== undefined || scene.location_refs_json !== undefined ? { locationRefs: parseStateArray(scene.locationRefs ?? scene.location_refs_json).status === 'invalid' ? (scene.locationRefs ?? scene.location_refs_json) : parseStateArray(scene.locationRefs ?? scene.location_refs_json).entries } : {}),
      segments: expandedSegments,
      shots: flatShots,
    }
  })

  // 预算校验不改声画内容；估计、建议目标和明确硬预算分别处理。
  const durationBudgetFit = null
  const durationBudgetViolations = shotOnly ? [] : storyboardDurationBudgetIssues({ scenes: normalizedScenes }, { script, durationBudget })

  let contractFieldRepairs = null
  if (config.storyboard?.contractFieldRepair !== false) {
    contractFieldRepairs = repairContractFields(normalizedScenes, { characters, repairDialogueTimes: false })
  }

  if (headerFilled > 0) {
    console.log(
      `[generateStoryboard] Skill 表头确定性回填：${headerFilled} 个镜头的机位/俯仰/焦段/景别/空间/运镜由表头补全（LLM 未拆出的表头信息在此归位，下游不再只拿到「正面/侧面」两档）`
    )
  }
  if (clampedCount > 0) {
    console.warn(
      `[generateStoryboard] ${clampedCount} 个镜头/段的输出时长被归一（段 ${SEGMENT_DURATION_RANGE}s、段内切点 ${CUT_DURATION_RANGE}s）：${durationClamps.map((c) => `${c.shotNumber}(${c.raw}s→${c.clamped}s)`).join('、')}`
    )
  }
  if (segmentSplits.length) {
    console.warn(
      `[normalizeStoryboard] ${segmentSplits.length} 个段的总时长超出上限 ${segMax}s（H3 单次生成物理边界），已按镜边界拆段：${segmentSplits.map((s) => `场${s.sceneIndex} 段 ${s.rawSum}s→${s.parts.map((n) => `${n}s`).join('+')}`).join('；')}。拆点未按叙事节拍裁决，跨段衔接请复核`
    )
  }
  if (contractFieldRepairs) {
    const s = contractFieldRepairs
    console.log(
      `[normalizeStoryboard] 契约字段确定性补齐：finalFrame 中文角色名 ${s.finalFrameName} 处、状态锚点 ${s.stateAnchor} 处、台词时间轴 ${s.dialogueShift} 处、描述资产@标注 ${s.mentionAt} 镜${s.skippedNoMap ? `（${s.skippedNoMap} 处因无中英名映射跳过，未编造）` : ''}`
    )
  }
  if (beatRebaseCount > 0) {
    console.log(
      `[normalizeStoryboard] 拍点时间基准归一：${beatRebaseCount} 个镜头的 actionNote 拍点按场次起点差平移回镜内相对秒（模型写成场次相对时间）：${beatRebases.map((b) => `${b.shotNumber}(-${b.raw}s)`).join('、')}`
    )
  }
  if (beatDemoteCount > 0) {
    console.log(
      `[normalizeStoryboard] 主动作超载降级（4a）：${beatDemoteCount} 个镜头的 actionNote 独立主动作时间戳 >1（契约上限 1 个/镜），已保留首个、去除其余时间戳，多余动作降级为无时刻附带描述（镜数/时长/时间轴未动）：${beatDemotes.map((b) => `${b.shotNumber}(${b.from}→1，去 ${b.removed} 戳)`).join('、')}`
    )
  }
  return { scenes: normalizedScenes, durationClamps, durationIssues, segmentSplits, contractFieldRepairs, beatRebases, beatDemotes, durationBudgetFit, durationBudgetViolations }
}

const BLOCKING_REGIONS = [
  { id: 'C3', label: '正中区', x: 270, y: 600 },
  { id: 'C4', label: '左后区', x: 195, y: 475 },
  { id: 'C5', label: '右后区', x: 345, y: 475 },
  { id: 'C6', label: '高台/远景', x: 270, y: 335 },
  { id: 'C7', label: '左前区', x: 195, y: 750 },
  { id: 'C8', label: '右前区', x: 345, y: 750 },
]

const CHAR_COLOR_POOL = ['#6b9bd1', '#e8a849', '#a86bd1', '#6bd1a8', '#d16b9b', '#d1a86b']


export async function extractBlockingForScene(sceneInfo, shots, assets = null) {
  const charDetailLines = (assets?.characters || [])
    .map((c) => `- ${c.name}${c.description ? '：' + c.description : ''}`)
    .join('\n')

  const shotsText = (shots || [])
    .map((s, i) => {
      const dl = s.dialogueText ? `台词：${s.dialogueText}` : '台词：无'
      const fp = s.finalFrame ? `finalFrame（本镜结束画面的权威描述）：${s.finalFrame}` : 'finalFrame：无'
      return `【第 ${i + 1} 镜（${s.shotNumber || i + 1}）】
画面描述：${s.description || ''}
动作说明：${s.actionNote || '无'}
出场角色：${(s.characters || []).join('、') || '无'}
镜头道具：${(s.propAssets || []).join('、') || '无'}
${dl}
${fp}`
    })
    .join('\n\n')

  const systemPrompt = `你是一个专业的舞台调度设计师。给你一整场戏（含若干连续镜头），请输出整场的俯视站位调度 JSON，用于程序化渲染。

【生成原则（最高优先级）】
1. 场景布局只排一次：sceneLayout 描述该场的完整空间（墙壁、家具、固定陈设），全场所有镜头共享同一布局，物件命名全场一致。
2. 镜头链式衔接：按镜头顺序排位，第 N 镜每个角色的 start 必须与第 N-1 镜该角色的 end 完全一致（坐标和区域都相同）；第 1 镜的 start 由画面描述合理推导。
3. finalFrame 是唯一权威：每镜每个角色/道具的 end 位置和朝向，必须严格符合该镜的 finalFrame 描述；finalFrame 说什么就排什么，禁止另行想象。
4. 命名一致：角色/道具/家具名字全场统一（用资产清单和镜头道具的原名），叙事元素（脚印、蒸汽、黑影等）也要全场同名。
5. 跨角色关系显式化：剧情中有遮挡（"挡在面前"）、拉拽、跟随、躲藏等关系时，用 relation 字段写明（如 "shielding @角色甲" / "hidden behind 遮挡物 with @角色乙"），并且用前后景深坐标体现（前景 y 更大，遮挡者必须比被遮挡者更靠近威胁方向）。
6. 每镜坐标独立完整：每个镜头对象里都要有该镜的全部角色（含 start/end/facing/gaze/actions）、道具、机位、交汇点，不许省略或引用其他镜头。

画布与坐标系：
- 9:16 竖屏画布，尺寸 540 × 960 像素（俯视图，y 越小越远/越高，y 越大越近/越低）
- 坐标原点在左上角，x 向右增，y 向下增
- 舞台是梯形（顶窄底宽，模拟透视），中心 x ≈ 270
- 前景区域：y > 700；中景区域：y 450-700；后景区域：y < 450

区域编号（固定使用）：
${BLOCKING_REGIONS.map((r) => `- ${r.id} ${r.label}：(${r.x}, ${r.y})`).join('\n')}

输出格式（严格 JSON，只输出 JSON）：
{
  "sceneLayout": {
    "description": "整场空间布局简述（1-2 句）",
    "walls": [{ "id": "back", "label": "后墙", "points": [[80,180],[460,180]] }],
    "furniture": [{ "name": "物件名", "x": 270, "y": 600, "width": 120, "height": 60, "rotation": 0 }]
  },
  "shots": [
    {
      "shotNumber": "镜头号（原样返回）",
      "characters": [
        {
          "name": "角色名",
          "start": { "x": 100, "y": 700, "region": "C4" },
          "end": { "x": 270, "y": 600, "region": "C3" },
          "facing": "左/右/上/下",
          "gaze": "看向@另一角色名 / 看向@道具名 / 看向镜头 / 左 / 右 / 上 / 下",
          "relation": "与他人的空间关系，没有则为空字符串",
          "actions": [{ "seq": 1, "label": "转身", "to": { "x": 200, "y": 650, "region": "C3" } }]
        }
      ],
      "props": [{ "name": "道具名", "x": 270, "y": 600, "region": "C3" }],
      "cameras": [{ "id": "A", "label": "全景高处俯拍", "x": 270, "y": 200 }],
      "intersections": [{ "id": "X1", "x": 270, "y": 600, "label": "C3 交汇", "characters": ["角色1", "角色2"] }],
      "dialogue": [{ "character": "角色名", "text": "台词", "x": 250, "y": 580 }]
    }
  ]
}

强制要求：
- sceneLayout.furniture 列出该场全部固定物件；walls 列出主要墙壁/边界线段
- 角色站位不能与家具重叠（除非坐在椅子上或站在桌旁）
- 每镜 cameras 1-2 个机位，id 为字母（A/B/C/D）；action.label 不超过 4 个汉字
- 台词气泡坐标放在说话角色 end 位置附近（偏移 20-40 像素）
- 多角色镜头至少一个交汇点；单角色镜头 intersections 为空数组
- 所有坐标为整数且在 540×960 范围内；静态镜头 start 可以等于 end
- 不适用的字段返回空数组，不要捏造`

  const messages = [
    { role: 'system', content: systemPrompt },
    {
      role: 'user',
      content: `场次：${sceneInfo?.title || ''}
场景设定（布局以此为准）：${sceneInfo?.description || '（无，按画面描述合理构建）'}
场景关联道具：${(sceneInfo?.propNames || []).join('、') || '无'}

角色详情：
${charDetailLines || '（无）'}

本场全部镜头（按顺序）：
${shotsText}

请先在脑海中构建整场统一的三维空间，再按镜头顺序输出整场站位调度 JSON。`,
    },
  ]

  const text = await chatCompletion(messages, {
    temperature: 0.3,
    maxTokens: 8000,
    responseFormat: { type: 'json_object' },
    timeoutMs: config.timeouts.llm.extended, 
  })

  let parsed
  try {
    parsed = unwrapTextParts(JSON.parse(text))
  } catch {
    const jsonStr = extractFirstJson(text)
    if (!jsonStr) throw new Error('无法解析整场站位调度结果')
    parsed = JSON.parse(jsonStr)
  }
  if (!Array.isArray(parsed.shots) || !parsed.shots.length) {
    throw new Error('站位调度结果缺少 shots 数组')
  }
  return parsed
}

export function assembleBlockingPlan(shotPlan, sceneLayout = {}) {
  const characters = Array.isArray(shotPlan.characters) ? shotPlan.characters : []
  const props = Array.isArray(shotPlan.props) ? shotPlan.props : []
  const usedRegions = new Set()
  for (const c of characters) {
    for (const p of [c.start, c.end, ...(c.actions || []).map((a) => a?.to)]) {
      if (p && p.region) usedRegions.add(p.region)
    }
  }
  for (const p of props) if (p && p.region) usedRegions.add(p.region)
  const regions = BLOCKING_REGIONS.filter((r) => usedRegions.has(r.id))
  return {
    stage: { ...BLOCKING_STAGE },
    sceneLayout,
    regions: regions.length ? regions : BLOCKING_REGIONS.slice(0, 4),
    characters: characters.map((c, i) => ({
      ...c,
      color: CHAR_COLOR_POOL[i % CHAR_COLOR_POOL.length],
    })),
    props,
    cameras: Array.isArray(shotPlan.cameras) ? shotPlan.cameras : [],
    intersections: Array.isArray(shotPlan.intersections) ? shotPlan.intersections : [],
    dialogue: Array.isArray(shotPlan.dialogue) ? shotPlan.dialogue : [],
  }
}
