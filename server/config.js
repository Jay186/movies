import path from 'node:path'
import dotenv from 'dotenv'
import { serverDir } from './paths.js'

dotenv.config({ path: path.join(serverDir, '.env') })

const LOCAL_PROXY_URL = process.env.ZIKL_PROXY || 'http://127.0.0.1:7897'

// 正则源列表：env 覆盖时按英文分号切分。
// 注意：正则源内部**不能出现分号**（含字符类里的 `;`）——否则会被这里切坏。
// （初版 `\\bno\\b[^.;]{0,40}\\bvisible\\b` 就因字符类里的 `;` 被切成 `]{0,40}\bvisible\b`，
//   把 "a strip of gravel is visible" 这类正面表述误判成否定。）
const reList = (envValue, fallback) => String(envValue ?? fallback)
  .split(';')
  .map((s) => s.trim())
  .filter(Boolean)

export const config = {
  port: process.env.PORT || 3000,

  host: process.env.SERVER_HOST || '127.0.0.1',

  // 默认画风不写死具体画风：由 DEFAULT_ART_STYLE 环境变量或项目 art_style 决定。
  // 留空时全链路退回中性画风表述，不静默套用某个画风。
  defaultArtStyle: process.env.DEFAULT_ART_STYLE || '',

  skill: {
    // Skill 规则快照目录（manju-laoli = 漫剧老李 V7.4.20 套装精编版）：分镜与资产生成的【规则唯一事实源】。
    // 服务器生成时从此目录加载 asset-rules / storyboard-rules / visual-quality / episode-structure-rules / combat-rules（打戏·按戏种条件注入）等规则 + manifest.json。
    // 【部署自包含】默认读工程内快照，服务器不装 Skill 也能跑；部署包自带规则，不依赖外部环境。
    // 本地要试其它规则目录时，用 SKILL_RULES_PATH 覆盖（目录须含 skillRules.js REF_FILES 列出的全部规则文件）。
    // 旧快照 server/ai/rules/xiaomo-film-studio/ 已退役：只剩 4 份文件，缺 7 份，指向它会直接抛错，不能用于回退。
    // 快照内容变更：直接编辑后跑 server/ai/rules/rehash-manifest.mjs <目录名> 同步 manifest 指纹与版本号。
    rulesPath: process.env.SKILL_RULES_PATH || path.join(serverDir, 'ai', 'rules', 'manju-laoli'),
  },

  // ── 文本大模型 ──────────────────────────────────────────────────────────
  // 唯一调用入口：server/ai/doubao.js → chatCompletion()（OpenAI 兼容协议）。
  // 运行时取值一律来自库（「AI 模型配置」的文本通道，热生效）；本段仅作【首启 seed 初值 / 旧库迁移取值源】，
  // 运行期【不再回退】本段，未在抽屉里配置会得到可读错误而不是静默套用 .env。
  llm: {
    // Key 统一入口：LLM_API_KEY > DASHSCOPE_API_KEY，配其一即可
    apiKey: process.env.LLM_API_KEY || process.env.DASHSCOPE_API_KEY || '',
    baseURL: process.env.LLM_BASE_URL || 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    // 与当前可配置的文本模型保持一致；运行期仍以 AI 模型配置库为准。
    model: process.env.LLM_MODEL || 'deepseek-v4.1-flash',
    // 全局并发上限（默认 6）
    maxConcurrent: Math.max(1, Number(process.env.LLM_MAX_CONCURRENT) || 6),
  },

  timeouts: {
    llm: {
      short: Math.max(1000, Number(process.env.LLM_TIMEOUT_SHORT_MS) || 30000),
      translate: Math.max(1000, Number(process.env.LLM_TIMEOUT_TRANSLATE_MS) || 60000),
      repair: Math.max(1000, Number(process.env.LLM_TIMEOUT_REPAIR_MS) || 90000),
      standard: Math.max(1000, Number(process.env.LLM_TIMEOUT_STANDARD_MS) || 180000),
      extended: Math.max(1000, Number(process.env.LLM_TIMEOUT_EXTENDED_MS) || 240000),
      // longScript：分镜 / 整本生成等 maxTokens 30000 的长输出任务。
      // 5 分钟对推理模型（强制 thinking，如 qwen3.8-2.4t-a95b）不够——
      // 思考 2-4k token + 正文 1-2 万 token，按持续输出 ~50 tokens/s 需 8-10 分钟。
      // dashscope 直连无 100s 网关掐断风险；前端 LLM_LONG_TIMEOUT_MS=25 分钟留有余量。
      longScript: Math.max(1000, Number(process.env.LLM_TIMEOUT_LONG_SCRIPT_MS) || 720000),
    },
    http: {
      default: Math.max(1000, Number(process.env.HTTP_TIMEOUT_DEFAULT_MS) || 30000),
      upload: Math.max(1000, Number(process.env.HTTP_TIMEOUT_UPLOAD_MS) || 60000),
      download: Math.max(1000, Number(process.env.HTTP_TIMEOUT_DOWNLOAD_MS) || 180000),
      generate: Math.max(1000, Number(process.env.HTTP_TIMEOUT_GENERATE_MS) || 300000),
    },
    workflow: {
      poll: Math.max(1000, Number(process.env.WORKFLOW_POLL_TIMEOUT_MS) || 600000),
      // 出片轮询上限。原 1200000（20 分钟）对「双采」这类两趟式工作流不够：
      // 实测 48G 实例上跑一个 8 秒段约需 21~25 分钟，20 分钟会被判超时——
      // 云端其实跑成功了，只是平台先放弃，只能靠 24h 打捞兜回（成片延迟、且不算正常完成）。
      // 40 分钟留足余量；任务提前完成会立即返回，不会白等。仍可用 VIDEO_JOB_TIMEOUT_MS 覆盖。
      video: Math.max(1000, Number(process.env.VIDEO_JOB_TIMEOUT_MS) || 2400000),
    },
  },


  storyboard: {
    // 旧美学检查门控（2026-09-26）：分镜美学规则已切换为 Skill 规则快照（现为 manju-laoli），
    // 按旧规则写就的检查（切镜收益/景别搭配/集级配比/声弧/留白互斥等）默认关闭，避免误报。
    // 置 1 可临时恢复旧口径用于回归对比。
    legacyAestheticChecks: process.env.STORYBOARD_LEGACY_AESTHETIC_CHECKS === '1',
    // 计划层规则按场路由（2026-12-27）：无台词场省略纯台词章节、单演员场省略群像章节；
    // 置 false 回退全量注入（逐字恢复改造前行为）。开关值进运行指纹。
    ruleRouting: process.env.STORYBOARD_RULE_ROUTING !== 'false',
    // 分场生成固定场间串行（2026-10-07 批4）：串行是跨场接力的结构前提（第 N 场需
    // 第 N-1 场末镜摘要），并行路径已删；STORYBOARD_PARALLEL 配置随之退役。
    // fixAxis 配置同步删除：越轴修复链（fixAxisFlips）已于批1整链删除，此键无消费方。
    // DeepSeek 思考模型的 max_tokens 同时覆盖思考与正文；分镜 JSON 需要较大预算，避免只返回 reasoning_content。
    maxOutputTokens: Math.max(1000, Number(process.env.STORYBOARD_MAX_OUTPUT_TOKENS) || 24000),
    // 语义核对以场为界；独立于结构纠偏，有界重试，不让错误计划进入逐镜生产。
    semanticReview: {
      maxOutputTokens: Math.max(1000, Number(process.env.STORYBOARD_REVIEW_MAX_OUTPUT_TOKENS) || 8000),
      repairAttempts: Math.min(2, Math.max(0, Number(process.env.STORYBOARD_REVIEW_REPAIR_ATTEMPTS ?? 1) || 0)),
      temperature: Math.min(1, Math.max(0, Number(process.env.STORYBOARD_REVIEW_TEMPERATURE ?? 0.1) || 0)),
    },
    enrichConcurrency: Math.max(1, Number(process.env.ENRICH_CONCURRENCY) || 4),
    // 契约局部修复并发（2026-10-25）：修复是逐镜独立 LLM 调用（实测单次 10-60s、输入约 41k），
    // 此前硬编码 2 —— 14 个待修镜要排 7 轮，占整段提取墙钟约 44%。默认 4，上限仍受全局
    // LLM_MAX_CONCURRENT 并发池约束（超出自动排队，不会打爆上游）。
    repairConcurrency: Math.max(1, Number(process.env.STORYBOARD_REPAIR_CONCURRENCY) || 4),
    // ── 计划层时间计划治本（2026-12-26）──
    // autoTimingPlan：模型不再必填 timingPlan——缺失时由平台按「动作 → 台词 → 接收者反应」确定性生成
    //（storyboardDirectorPlan.buildDirectorTimingPlan）；模型给了则做确定性归一（负数等待秒数等
    // 无意义数值就地修正，不再因此整单否决）。置 false 恢复「必须模型给事件表」的旧口径。
    autoTimingPlan: process.env.STORYBOARD_AUTO_TIMING_PLAN !== 'false',
    // 自动排布时单个动作/反应事件的默认时长（秒）；镜长仍由事件总时长推导，不另设镜长下限。
    autoActionSeconds: Math.max(0.1, Number(process.env.STORYBOARD_AUTO_ACTION_SECONDS) || 1.2),
    // 非触发主动作与首句台词并行时的开口缓冲（秒）：首句台词在镜首 + 本值即起声、与动作同步推进，
    // 不再默认串行 after act_main（旧版让四句台词全部晚 1.2s 起声并产生镜首死寂）。仅留短促换气缓冲。
    dialogueLeadInSeconds: Math.max(0, Number(process.env.STORYBOARD_DIALOGUE_LEAD_IN_SECONDS ?? 0.2) || 0),
    // 台词收口后的反应留白下限（秒）：最后一句台词结束距镜尾小于本值、且时间计划无反应事件时告警。
    dialogueTailReactionMinSec: Math.max(0, Number.isFinite(Number(process.env.STORYBOARD_DIALOGUE_TAIL_REACTION_SEC ?? 0.4)) ? Number(process.env.STORYBOARD_DIALOGUE_TAIL_REACTION_SEC ?? 0.4) : 0.4),
    // 台词尾部静默余量下限（秒，硬不变式）：有台词的镜由时间计划推导镜长时，保证最后一句台词
    // 收口距镜尾至少留本值秒数（模型开口延迟、不服从精确结束时间的物理兜底；0 可关闭）。
    dialogueTailSilenceMinSec: Math.max(0, Number.isFinite(Number(process.env.STORYBOARD_DIALOGUE_TAIL_SILENCE_SEC ?? 0.4)) ? Number(process.env.STORYBOARD_DIALOGUE_TAIL_SILENCE_SEC ?? 0.4) : 0.4),
    // 多人无台词反应镜最短时长（秒，仅提示）：群像反应需要足够时长演完，避免反应拍点被切碎。
    groupReactionMinSec: Math.max(0, Number.isFinite(Number(process.env.STORYBOARD_GROUP_REACTION_MIN_SEC ?? 1.8)) ? Number(process.env.STORYBOARD_GROUP_REACTION_MIN_SEC ?? 1.8) : 1.8),
    // 无角色、无台词、无主动作的空镜/物证静帧/字幕卡：没有主体可「保持」，排成「停顿」事件的默认时长（秒）。
    // 比动作默认略长——这类镜要留给观众看清画面/读完字幕的时间；仍是数据可调，不写死业务判断。
    autoPauseSeconds: Math.max(0.1, Number(process.env.STORYBOARD_AUTO_PAUSE_SECONDS) || 2),
    // ── 段内切重构（2026-10-13，任务#3）：时长口径双层化 ──
    // durationMin/Max 语义为【段】= 一次 H3 生成的物理边界 4-15s。
    //   官方依据（platform.minimax.io，2026-09-30 复核）：duration 取 4-15 整数秒，
    //   传 3 会被官方参数校验 400 打回。见下方 video.shotDurationMin 同源约束。
    // cutDurationMin/Max 为【切点】边界。官方从未给过切点下限——官方只规定
    //   「整条视频 4-15 整数秒」与「一个短镜头只放一个主要动作」（后者管的是
    //   动作数，不是秒数）。沿革：最初 2-5s（自造）→ 2026-10-14 收紧到 3
    //   （按官方示例切点 00:04.000 整推「2 秒装不下一件事」）→ 2026-11-09
    //   放宽回 2。放宽依据（cutPointGate 成片对账实测）：① H3 实测切点常落在
    //   2s 档（声明 3s/实测 2.08s），3s 地板价连模型都不遵守；② 反应/情绪/
    //   空镜类「半件事」1-2s 即可承载，硬撑 3s 必然空转 1-2s——垃圾时间根因：
    //   时长派生 computeShotContentFloor 已让时长由内容决定，却被下限
    //   Math.max(3,…) 抵消。2s = beatSecMin（一个主动作拍下限），维持
    //   beatSecMin <= cutDurationMin 不变式；短镜不足段下限 4s 由段级兜底
    //   并段/补齐（normalizeStoryboard），不得独立成段。
    // 2026-11-25 二次放宽 2→0.33（亚秒切点）：官方只约束整条 4-15 整数秒，切点
    //   无官方下限（platform.minimax.io API 实查，无切点参数——切点是提示词层
    //   Camera Control 能力，MM:SS.mmm 毫秒精度）。0.33 依据参考快节奏视频实测
    //   最短镜（15s/8 镜节奏）。新语义：cutDurationMin 管「无台词无动作的空镜/
    //   反应镜」下限；有台词/动作的镜下限由 computeShotContentFloor 的内容下限
    //   （beatSecMin 1s / 台词估时）决定——两者分管不同情形，旧不变式
    //   beatSecMin <= cutDurationMin 不再成立，为预期。
    // cutDurationMax 只保留段总时长 4-15s 这一条官方硬边界反推的兜底值 15，
    //   **不设独立切点上限**——官方从未给过切点时长上限；官方只规定「整条视频
    //   4-15 整数秒」。此前设的 5s 上限会把 6/7/8/10s 的真实切点全部判越界
    //   （现存 101 镜中 25 条超过 5 秒），这是自造口径伤害真实数据。
    //   切点时长真正的约束来自官方那句「一个镜头只放一个主要动作」与
    //   Σ切点 ≤ 段时长，由 storyboardRules 的动作量约束负责，而非硬数字上限。
    // 注意：存量单镜数据（每镜一段）天然兼容——单切段 = 段，镜=段同界。
    // 旧版前端/文件导入路径仍按镜读写时长，镜超出 cut 边界只在生成期规整，
    // 存量库与导入路径不做追溯 clamp。
    durationMin: Math.max(1, Number(process.env.SEGMENT_DURATION_MIN) || Number(process.env.SHOT_DURATION_MIN) || 4),
    durationMax: Math.max(1, Number(process.env.SEGMENT_DURATION_MAX) || Number(process.env.SHOT_DURATION_MAX) || 15),
    cutDurationMin: Math.max(0.1, Number(process.env.SHOT_CUT_DURATION_MIN) || 0.33),
    cutDurationMax: Math.max(1, Number(process.env.SHOT_CUT_DURATION_MAX) || 15),
    // 单镜默认时长 / 默认景别：分镜生成、入库、补全、出片各处的兜底值统一读这里，
    // 不再在各文件里各写一份 8 / '中景' 的硬编码副本。
    defaultDuration: Math.max(1, Number(process.env.SHOT_DEFAULT_DURATION) || 8),
    defaultShotType: process.env.SHOT_DEFAULT_TYPE || '中景',
    // H3 出片 prompt 字符预算单一来源（默认 7000，可用 H3_PROMPT_CHAR_LIMIT 覆盖）。
    // 2026-10-10 用户拍板：.env 已设 20000——ComfyUI 开源权重链路无官方 7000 端点校验，
    // 调高后词预算/LLM 压缩/确定性裁剪/参考图摘除防线全部停用（见 compileShot.js 预算段）。
    h3PromptCharLimit: Math.max(1000, Number(process.env.H3_PROMPT_CHAR_LIMIT) || 7000),
    // S2（2026-10-10）：默认 4.5 与 skillContract 的台词规划口径（台词字数÷4.5）统一——
    // 此前平台按 5 字/秒算台词结束时间，AI 设计的拍点被系统性提前。
    speechRateMaxCharsPerSec: Math.max(1, Number(process.env.DIALOGUE_SPEECH_RATE_MAX) || 4.5),
    // 台词"念得完"判定档（台词规则 §6.1）：最快可行语速——只有连「字数÷本值+停顿」都塞不进镜长
    // 才算真念不完（ERROR）；规划语速（上项）只作偏快提示参考，不得用它误判"精简台词"。
    speechRateFailCharsPerSec: Math.max(1, Number(process.env.DIALOGUE_SPEECH_RATE_FAIL) || 6),
    speechRateMinChars: Math.max(1, Number(process.env.DIALOGUE_SPEECH_RATE_MIN_CHARS) || 3),
    // 慢档语速（台词规则 §6.2，2026-10-18）：语气位含慢档词（气音/低语/断续/一字一顿/拖长音）
    // 的台词注定念不快——"念得完吗"判定从最快档 ÷6 收紧到本值，规划侧同步按本值起算时长。
    speechRateSlowCharsPerSec: Math.max(1, Number(process.env.DIALOGUE_SPEECH_RATE_SLOW) || 3.5),
    // 西文台词按「词/秒」判（2026-10-18）：中文字数口径不能直接套拉丁文本——
    // 一句 10 词英文按字母数是 50「字」，会算出 8.3 秒（实际 3.3~4.5 秒），系统性误判超时。
    // 口径来源：台词规则英文 2.2~3.0 词/秒（判定用最快档 3.0，与中文 6 字/秒同义）。
    speechRateMaxWordsPerSec: Math.max(1, Number(process.env.DIALOGUE_SPEECH_RATE_MAX_EN) || 2.2),
    speechRateFailWordsPerSec: Math.max(1, Number(process.env.DIALOGUE_SPEECH_RATE_FAIL_EN) || 3),
    speechRateMinWords: Math.max(1, Number(process.env.DIALOGUE_SPEECH_RATE_MIN_WORDS) || 2),
    speechMinLineSec: Math.max(0.1, Number(process.env.DIALOGUE_MIN_LINE_SEC) || 1),
    speechTailHoldSec: Math.max(0, Number(process.env.DIALOGUE_TAIL_HOLD_SEC ?? 1) || 0),
    speechLineGapSec: Math.max(0, Number.isFinite(Number(process.env.DIALOGUE_LINE_GAP_SEC ?? 0.2)) ? Number(process.env.DIALOGUE_LINE_GAP_SEC ?? 0.2) : 0.2),
    durationBudgetMax: Math.max(1, Number(process.env.STORYBOARD_DURATION_BUDGET_MAX) || 600),
    axisVerify: process.env.STORYBOARD_AXIS_VERIFY !== '0',

    // ── 节奏下限：长镜必须承载 ≥N 个动作变化点（2026-10-12，集29 成片复盘）──────
    // 事故：集29 出片 13.7s/3 镜，镜 1-3 定 5s 但几乎无动作变化，成片实测帧差在镜尾
    // 衰减到 0.12（完全冻结），观众感知=静态贴图而非动画短片。
    // 既有 R4_ACTION_OVERCAP 只管「超载」（事件排太多 → 模型丢步骤），缺一条下限口径：
    // 长镜排不出足够变化点就是「节奏注水」。事件数口径与 R4 完全同源
    //（事件数 = actionNote 里 At 拍点数 + 起幅相位 0-x s）。
    // 只对 ≥ longShotBeatMinDuration 秒的镜生效；更短的镜天然短促，不设下限。
    // 【项目级数据】：这是节奏参数，不是具体剧本逻辑，换题材只调数值不改校验代码。
    longShotBeatMinDuration: Math.max(1, Number(process.env.STORYBOARD_LONG_SHOT_MIN_SEC) || 5),
    longShotMinBeats: Math.max(1, Number(process.env.STORYBOARD_LONG_SHOT_MIN_BEATS) || 2),
    // 已声明的镜尾静止时长上限（秒）：actionNote 写「末 Ns …保持不动/停住」属**导演声明的**
    // 静止尾，不是生成缺陷——按团队裁定，合成侧禁止修剪这类尾帧，只能由分镜侧在此收紧。
    // 实证：集29 镜 1-3 声明「末 2s 被角停住」，成片镜尾 1.5s 静音+冻结，观感=「视频播完了」。
    declaredStaticTailMaxSec: Math.max(0.5, Number(process.env.STORYBOARD_STATIC_TAIL_MAX_SEC) || 1),

    // ── 拍点越界 / 切镜密度（2026-10-12，集29 出片复盘）──────────────────────
    // 拍点越界判定容差（秒）：actionNote 拍点值 > duration + 容差 即 error。
    // 实证：集29 第 3 场 5 个镜把拍点写成了场次相对时间（镜 3-2 定 6s，拍点排到
    // 5-9.5s），出片提示词的「at its stated time」硬指令随之为要求模型在 6 秒里演 9 秒。
    beatTimeGraceSec: Math.max(0, Number(process.env.STORYBOARD_BEAT_TIME_GRACE_SEC) || 0.01),
    // 切镜密度（R11，warning 级）：任意连续 cutDensityWindowSec 秒内应 ≥ cutDensityMinShots 镜。
    // 实证：集29 成片 13.7s/3 镜，71% 时长帧差 <1.0，观感=长镜头拖沓。
    // 默认值是团队校准项：治愈系/慢节奏题材调低、快节奏题材调高，只改 .env 不改代码。
    cutDensityWindowSec: Math.max(1, Number(process.env.STORYBOARD_CUT_DENSITY_WINDOW_SEC) || 10),
    cutDensityMinShots: Math.max(2, Number(process.env.STORYBOARD_CUT_DENSITY_MIN_SHOTS) || 3),

    // ── 动词密度上限（R4d，warning 级，2026-10-14 段143 成片复盘）────────────
    // actionNote 肢体动作动词总数 ÷ 镜时长 > 此值 = 动作超载（出片糊成首帧→finalFrame
    // 插值、中间拍点全丢）。口径与 storyboardRules.actionDensityRule 第 5 条同源（0.6/秒）
    // ——该口径此前只存在于生成期提示词文本、无机械校验；R4 事件数口径（4s ≤3 事件）
    // 管不住「2 主动作+2 反应拍」这种贴线排布（恰好 3 事件通过，成片实测 10 个设计
    // 拍点只演成 2 个）。词表唯一事实源：storyboardRules.ACTION_LIMB_VERBS。
    // 这是节奏参数不是剧本逻辑：换题材只调 .env（STORYBOARD_ACTION_VERB_DENSITY_MAX）。
    actionVerbDensityMax: Number(process.env.STORYBOARD_ACTION_VERB_DENSITY_MAX) || 0.6,

    // ── 节拍密度下限（R12，warning 级，2026-10-17 对齐 Skill 段长倒推纪律）──────
    // 拍数 = max(At拍点事件数, 肢体动词数) + 台词句数；镜时长 ÷ 拍数 < 此值 → 演不完会丢拍。
    // 实证：ep32 镜 2-4 用 7s 排 6 动 2 台词 = 1.17s/拍（此前 R4/R4d 双双贴线通过，管不到）。
    // 2026-11-22 调 2.0 → 1.0（ep48 样片对标实证）：2s 一刀切把微动作拍（表情/视线/轻蹭/
    // 挪动一下）也按「至少 2s 才演得完」计 floor，亲密/静态戏 12 拍被抬成 27s 两段——
    // 而对标样片的真实节奏是「微动作 1s、台词 1s/句、段尾留白」。降到 1s 后：
    // 事件级 floor 允许 1s 微动作（computeShotContentFloor 的 actionSec），镜级下限仍由
    // cutDurationMin=2 兜底（不变式 beatSecMin ≤ cutDurationMin 保持成立）；R12 阈值
    // 同步降为 1s/拍。大动作时长不靠此参数兜底——由计划提示词引导「大位移 2-4s」。
    // 与其他阈值同口径：这是节奏参数不是剧本逻辑，换题材只调 .env。
    beatSecMin: Math.max(0.5, Number(process.env.STORYBOARD_BEAT_SEC_MIN) || 1.0),

    // ── 因果链完整性：空镜里的「角色动作产物/碎屑类」词表（2026-10-12）──────────
    // 用途：空镜（characters=[]）若其主对象是"由角色动作产生的物体"（被踩塌的碎石、
    // 被撞落的木屑…），多半是把上一镜动作的**后果拍**做成了空镜，主角在因果中段消失。
    // 实证：第 3 集 1-3（shots#1343，碎石灰雪块）命中；同集的合法空镜 1-10（雾气/冰河/
    // 断桥等环境本体）不命中。
    // ⚠ 局限（勿夸大，AGENTS.md §4 词表入配置的同一理由）：这是**代理判据**，只在 ep8
    // 的 2 个空镜上验证过；1-3 与 1-10 在结构上完全同构（都是空镜/都标"画面外"/都是硬切/
    // 都无承接声明），纯结构判据区分不开——语义落差只能靠规则侧 causalChainRule 约束。
    // 换题材只改这里，不动校验代码。
    causalDebrisZh: String(process.env.STORYBOARD_CAUSAL_DEBRIS_ZH
      || '碎石;雪块;岩块;石块;冰块;冰碴;木屑;木片;碎木;断木;尘土;扬尘;沙土;碎屑;残渣;碎片')
      .split(/[;,]/).map((s) => s.trim()).filter(Boolean),
    causalDebrisEn: String(process.env.STORYBOARD_CAUSAL_DEBRIS_EN
      || 'debris;rubble;gravel;splinter;shard;fragment;dust;\\bchunk of\\b;\\bchunks of\\b')
      .split(';').map((s) => s.trim()).filter(Boolean),

    // Airlock 开场冻结已在 2026-09-24 事故整改中整体废除，默认 0 = 不做开场冻结
    //（承接即刻完成、动作与台词可从第 0 秒直接开始）。AIRLOCK_SEC>0 可恢复旧 Airlock 冻结行为，
    // 仅用于对照排查，非推荐值。跨场连戏改由「尾帧参考图 + 提示词承接句」承担。
    airlockSec: process.env.AIRLOCK_SEC != null && process.env.AIRLOCK_SEC !== '' ? Math.max(0, Number(process.env.AIRLOCK_SEC)) : 0,
    // 对话反打是否强制切镜（默认 false=允许合并）：对白驱动的连续戏（双主角对话）若强制切镜，
    // 整场被锁成 6-7s 短镜（2026-09-24 1-1/1-2 节奏稀烂事故）；H3 一镜多说话人由 v4Video 时间轴承载。
    dialogueReverseBlock: process.env.DIALOGUE_REVERSE_BLOCK === '1',
  },

  assetState: {
    enabled: process.env.ASSET_STATE !== '0',
  },

  // ── 剧本生成 ──────────────────────────────────────────────────────────
  // 平台通用：不预设任何具体题材/受众。题材由项目配置经 generateScript 的 options.genre 注入，
  // 平台只提供与题材无关的结构与体量默认值。
  script: {
    // 字数上下限：默认 0 = 不限制（2026-10-11 用户拍板移除：一集篇幅由题材与冲突单元决定，
    // 硬字数预算会把 LLM 推向凑字/压字）。需要限制时设 SCRIPT_MIN_CHARS / SCRIPT_MAX_CHARS 恢复。
    minChars: Math.max(0, Number(process.env.SCRIPT_MIN_CHARS) || 0),
    maxChars: Math.max(0, Number(process.env.SCRIPT_MAX_CHARS) || 0),
    sceneCountMin: Math.max(1, Number(process.env.SCRIPT_SCENE_COUNT_MIN) || 3),
    sceneCountMax: Math.max(1, Number(process.env.SCRIPT_SCENE_COUNT_MAX) || 5),
    temperature: Number(process.env.SCRIPT_TEMPERATURE ?? 0.8),
    maxTokens: Math.max(1, Number(process.env.SCRIPT_MAX_TOKENS) || 6000),
  },

  // ── 分镜字段翻译（出片链路前置步骤） ─────────────────────────────────
  // 翻译首次尝试不设 max_tokens（OpenAI 官方 API 参考：该参数可选、缺省即模型自身
  // 上限、官方定位是"成本控制"；2026-10-01 实测当前通道不带时模型自然停）。
  // 本值仅作兜底：个别服务商对缺省请求强加小上限（finish_reason=length）时，
  // 翻译器用它显式重试一次。批量字段翻译与首尾状态翻译两个通道共用。
  // 属部署运维旋钮（与 SCRIPT_MAX_TOKENS 同类），C 端用户无感知。
  translation: {
    maxTokens: Math.max(500, Number(process.env.TRANSLATION_MAX_TOKENS) || 6000),
    // 力度增写检测（2026-10-12，第3集 1-2 实证：中文「压向雪面」被译成
    // "presses down onto the snow surface with force"，H3 照词演成蓄力重击）。
    // 只做告警不拦截：全库实测 "heavily defocused/blurred" 这类程度副词是合法
    // 扩写，误杀成本高于漏报；检出即记 alerts 供人工复核。
    intensityAdverbsEn: String(process.env.TRANSLATION_INTENSITY_EN
      || 'with force;with great force;forcefully;forcibly;violently;fiercely;powerfully;brutally;slams;slamming;slammed;stomps;stomping;pounds;pounding')
      .split(';').map((s) => s.trim()).filter(Boolean),
    impactVerbsEn: String(process.env.TRANSLATION_IMPACT_EN
      || 'press;presses;pressing;push;pushes;pushing;slam;slams;slamming;slammed;stamp;stamps;stamping;stomp;stomps;stomping;pound;pounds;pounding;strike;strikes;striking;smash;smashes;smashing;drive;drives;driving;jam;jams;jamming;ram;rams;ramming;shove;shoves;shoving;thrust;thrusts;thrusting;kick;kicks;kicking')
      .split(';').map((s) => s.trim()).filter(Boolean),
    intensityCharsZh: String(process.env.TRANSLATION_INTENSITY_ZH
      || '力;重;猛;狠;砸;使劲;用力;发力;剧烈;猛烈;大力;沉重;狠狠;粗暴;狂')
      .split(';').map((s) => s.trim()).filter(Boolean),
  },

  // ── 剧本资产提取 ─────────────────────────────────────────────────
  // 资产 JSON（characters/scenes/props）较长；ai_calls 实测（2026-10-01）输出恰好
  // 顶满旧硬编码 6000 = 截断特征。模型可切换、输出长度差异大，预算必须可配；
  // 截断时重试自动翻倍本值（策略见 doubao.js extractAssets）。
  assetExtraction: {
    maxTokens: Math.max(1000, Number(process.env.ASSET_MAX_TOKENS) || 6000),
    // 跨集原文证据预算：每个角色最多投喂的身份原句条数、整段证据块最大字符数
    crossEpisodePerCharLines: Math.max(4, Number(process.env.ASSET_CROSS_EP_PER_CHAR_LINES) || 32),
    crossEpisodeMaxChars: Math.max(1000, Number(process.env.ASSET_CROSS_EP_MAX_CHARS) || 24000),
  },

  progress: {
    ttlAfterDoneMs: Math.max(1000, Number(process.env.PROGRESS_TTL_AFTER_DONE_MS) || 30_000),
    staleActiveMs: Math.max(60_000, Number(process.env.PROGRESS_STALE_ACTIVE_MS) || 30 * 60 * 1000),
    maxEntries: Math.max(10, Number(process.env.PROGRESS_MAX_ENTRIES) || 200),
  },

  runninghub: {
    // apiKey 仅作【首启 seed 初值 / 旧库迁移取值源】：运行时取「AI 模型配置」视频通道的值（热生效），不回退此处。
    apiKey: process.env.RUNNINGHUB_API_KEY || '',
    // baseURL 仅作【首启 seed 初值 / 旧库迁移取值源 / 运行时兜底】：运行时取「AI 模型配置」视频通道的值（热生效）。
    // workflows 各 ID 仅作 seed / 迁移取值源。
    baseURL: (process.env.RUNNINGHUB_BASE_URL || 'https://www.runninghub.cn').replace(/\/+$/, ''),
    // RunningHub 请求代理：Node 全局 fetch 不走系统代理，显式交给 undici dispatcher；设为 direct 可强制直连。
    proxy: process.env.RUNNINGHUB_PROXY || process.env.HTTPS_PROXY || LOCAL_PROXY_URL,
    connectTimeoutMs: Number(process.env.RUNNINGHUB_CONNECT_TIMEOUT_MS) || 30000,
    workflows: {
      // ↓ 以下 3 个为【休眠配置（无代码引用）】：保留定义以便将来需要时直接接线，当前无任何调用点。
      imageGenerator: process.env.RH_IMAGE_GENERATOR_WORKFLOW_ID || '2092078813630001153',
      storyboardGenerator: process.env.RH_STORYBOARD_GENERATOR_WORKFLOW_ID || '2092895275319910402',
      frameGridGenerator: process.env.RH_FRAME_GRID_WORKFLOW_ID || '',
      // ↓ 以下为在用工作流（经「AI 模型配置」视频通道管理，seed 初值取此处）。
      //   shotGridApp（分镜网格出图）已于 2026-11-26 按用户要求整体移除。
      // h3Combat（打斗工作流）已于 2026-10-10 用户拍板移除——打斗镜头统一走 h3V4vc。
      // 唯一出片工作流（2026-09-24 起：V5-SelfLift 融合改造版替换原 V5 2102257672056827905）：
      // 普通镜走占位视频（switch=false 的 1393 无视频路径），续接镜走真 video continuation
      // （switch=true 的 2103 参考视频路径）。ID 缺省即本账号工作流，可用 env 覆盖。
      h3V4vc: process.env.RH_H3_V4_VC_WORKFLOW_ID || '2102948824707854338',
    },
    nodeMap: {
      imageGenerator: {
        prompt: { nodeId: '17', fieldName: 'prompt' },
      },
      storyboardGenerator: {
        apiVersion: 'v2',
        kind: 'workflow',
        instanceType: 'default',
        prompt: { nodeId: '1', fieldName: 'prompt' },
        negativePrompt: { nodeId: '13', fieldName: 'prompt' },
        image1: { nodeId: '22', fieldName: 'image' },
        image2: { nodeId: '30', fieldName: 'image' },
        llmApiBaseUrl: { nodeId: '27', fieldName: 'api_baseurl' },
        llmApiKey: { nodeId: '27', fieldName: 'api_key' },
        llmModel: { nodeId: '27', fieldName: 'model' },
      },
      frameGridGenerator: {
        apiVersion: 'v2',
        kind: 'workflow',
        instanceType: 'default',
        image1: { nodeId: '22', fieldName: 'image' },          
        image2: { nodeId: '30', fieldName: 'image' },          
        image3: { nodeId: '31', fieldName: 'image' },          
        userPrompt: { nodeId: '24', fieldName: 'text' },       
        target_vl_size: { nodeId: '1', fieldName: 'target_vl_size' },
        llmApiBaseUrl: { nodeId: '27', fieldName: 'api_baseurl' },
        llmApiKey: { nodeId: '27', fieldName: 'api_key' },
        llmModel: { nodeId: '27', fieldName: 'model' },
      },
      // Ref2VA video continuation 单图 Switch 版（V5-SelfLift 融合改造版，唯一出片工作流）：
      // 1393 无视频链 / 1393B(2103) 带 LoadVideo(2101)→GetVideoComponents(2102)→ref_video_0，
      // 两个 ComfySwitchNode(2104/2105) 切 positive/LATENT。普通镜传占位视频不传 switch
      // （默认 false 走 A 路径），续接镜传 video + switch="true" 走 B。
      // bool("false")==True，所以只传 true、绝不传 false。
      // SelfLift 单管线（2026-09-24 改造）：原一采(124)+二采(1329)双管线已删，换
      // SelfLiftH3Sampler(2106)。质量治理（2026-10-13）：BasicScheduler(124) 8 步为
      // 预览档，生产提到 25 步（+Refiner extra 1 = 26 次评估）；SigmaShift(1376)
      // shift_video 12→20 提运动量。低分前缀 transition_step 仍 6 步@0.5，高分收尾 20 步。
      // 步数/分辨率由工作流内置调参，路由层不再覆盖（覆盖值会让高分收尾被挤掉）。
      // seed 落在 2106 的 seed widget；原 129 noise_seed、1329、1407(悬空) 节点均已不可用。
      // 新增 2111 ref_image_size 开关（match=快/max=身份准），默认 match，已接入 video values。
      // H3 出片工作流的节点映射已随「一套工作流 = 一个文件」的改造迁到
      // server/engines/<引擎名>.js（如 h3v4.js / h3dual.js），由引擎注册表按
      // 工作流键提供，本文件不再内联任何出片工作流的节点 ID。
    },
  },

  image: {
    ref: {
      maxBytes: Number(process.env.IMAGE_REF_MAX_BYTES) || 400 * 1024,
      maxEdge: Number(process.env.IMAGE_REF_MAX_EDGE) || 1024,
    },
    // 网关偶发「HTTP 200 但返回体无图片数据」的有界自动重试（不含首次；0=不重试）。
    // 该故障为瞬时态（2026-10-08 三连发实锤），一次即时重试的额度成本远低于整条生成流中断返错。
    emptyDataRetries: Number(process.env.IMAGE_EMPTY_DATA_RETRIES ?? 1),
    // HTTP 429 限流的有界退避重试（不含首次；0=不重试）：批量出图撞限流时退避等待
    // 而不是立即失败，退避基数与上限同用配置，Retry-After 响应头优先且封顶同上限。
    rateLimitRetries: Number(process.env.IMAGE_RATE_LIMIT_RETRIES ?? 2),
    rateLimitBackoffMs: Number(process.env.IMAGE_RATE_LIMIT_BACKOFF_MS ?? 3000),
    rateLimitMaxWaitMs: Number(process.env.IMAGE_RATE_LIMIT_MAX_WAIT_MS ?? 30000),
    // 生图通道（OpenAI 兼容）的【首启 seed 初值 / 旧库迁移取值源】；运行时不读本段，
    // 实际生效值见 modelConfig.js（「AI 模型配置」的生图通道），无配置时报可读错误而非静默回退。
    zikl: {
      apiKey: process.env.ZIKL_API_KEY || '',
      baseURL: process.env.ZIKL_BASE_URL || 'https://img.zikl.dev',
      model: process.env.ZIKL_IMAGE_MODEL || 'gpt-image-2',
      size: process.env.ZIKL_IMAGE_SIZE || '1K',
      assetSize: process.env.ZIKL_ASSET_SIZE || '1536x1024',
      // 图生图协议：auto（默认）= 先走 multipart /v1/images/edits，404（该地址无此路由）时
      // 自动改走 /v1/images/generations + image 字段并按 baseURL 记忆；edits / inline = 强制其一。
      // 百炼兼容层官方明确不支持 edits 与 multipart（2026-11-19 实测 + 文档），auto 即可覆盖，无需手改。
      protocol: process.env.ZIKL_IMAGE_PROTOCOL || 'auto',
      proxy: LOCAL_PROXY_URL,
      // TCP/CONNECT 握手超时：undici 默认 10s，经本地代理握手偏慢时常误报 UND_ERR_CONNECT_TIMEOUT
      connectTimeoutMs: Number(process.env.ZIKL_CONNECT_TIMEOUT_MS) || 30000,
    },
  },

  qmx: {
    // 启明星模型广场（免鉴权只读）：抽屉里「从启明星拉取模型列表」的唯一数据源。
    // 注意：广场路径 /api/v1/model-plaza 与 OpenAI 兼容 baseURL 前缀 /v1 的路径规则
    // 不兼容（先有 /api 段，且 model-plaza 不属 OpenAI 兼容面），不能由 qmxBaseURL 拼接，
    // 故此处必须独立配置，不复用 QMX_BASE_URL。
    plazaUrl: process.env.QMX_PLAZA_URL || 'https://api.aisj.ai/api/v1/model-plaza',
    plazaTimeoutMs: Number(process.env.QMX_PLAZA_TIMEOUT_MS) || 8000,
    plazaCacheTtlMs: Number(process.env.QMX_PLAZA_CACHE_TTL_MS) || 10 * 60 * 1000,
  },

  db: {
    path: process.env.DB_PATH || path.join(serverDir, 'data.db'),
  },

  retention: {
    aiCallsDays: Math.max(0, Number(process.env.AI_CALL_RETENTION_DAYS) || 180),
  },

  video: {
    defaultAspectRatio: process.env.DEFAULT_ASPECT_RATIO || '9:16 (Portrait Widescreen)',
    aspectRatios: [
      '4:3 (Standard)',
      '9:16 (Portrait Widescreen)',
      '16:9 (Widescreen)',
      '21:9 (Ultrawide)',
      '1:1 (Square)',
      '3:4 (Portrait Standard)',
    ],
    // V4 出片支持的画幅白名单（原名 combatAspectRatios：打斗通道已移除，此表实为 V4 唯一出片通道的画幅校验源）
    v4AspectRatios: [
      '1:1 (Square)',
      '2:3 (Portrait Photo)',
      '3:2 (Photo)',
      '3:4 (Portrait Standard)',
      '4:3 (Standard)',
      '9:16 (Portrait Widescreen)',
      '16:9 (Widescreen)',
      '21:9 (Ultrawide)',
    ],
    megapixels: String(process.env.VIDEO_MEGAPIXELS || '0.5,0.75,1.0,1.5,2.0').split(',').map((s) => s.trim()).filter(Boolean),
    // 默认像素预算（2026-10-13 升档）：0.75 → 1.5。实测 0.75 档在 9:16 下输出 672×1184（≈0.8MP），
    // 短边远低于竖屏短剧标准 1080。1.5 档在 9:16 下约 896×1592（≈1.43MP，短边约 896），显著改善；
    // 2.0 档约 1056×1888（≈2.0MP，短边约 1056 ≈ 1080）接近标准。1.5 为安全起步，VRAM/耗时
    // 允许时可用 VIDEO_DEFAULT_MEGAPIXELS=2.0 提到标准。quantized to multiples of 32 by ResolutionSelector。
    defaultMegapixels: process.env.VIDEO_DEFAULT_MEGAPIXELS || '1.5',
    // MiniMax-H3 官方 API 文档（platform.minimax.io，2026-09-30 复核）：duration 取值 4-15 整数秒。
    // 下限不得低于 4——传 3 会被官方参数校验直接打回（400）。
    shotDurationMin: Math.max(4, Number(process.env.VIDEO_SHOT_MIN_SEC) || 4),
    shotDurationMax: Math.max(1, Number(process.env.VIDEO_SHOT_MAX_SEC) || 15),
    shotDefaultDuration: Math.max(1, Number(process.env.VIDEO_SHOT_DEFAULT_SEC) || 5),
    // 纯黑底白字卡本地渲染：字体文件由环境变量/配置指定，默认值仅作本机兜底候选，找不到则在云端调用前报错。
    titleCardFontFile: process.env.TITLE_CARD_FONT_FILE || '',
    // 强杀重启（taskkill /F 不执行 finally）遗留的合成/字卡隐藏临时目录兜底清理阈值（毫秒）：
    // 只清理目录修改时间早于该阈值的目录，避免误删仍在运行的其它进程临时目录。
    tempScratchMaxAgeMs: Math.max(60000, Number(process.env.UPLOAD_TEMP_MAX_AGE_MS) || 3600000),
    titleCardFontCandidates: process.env.TITLE_CARD_FONT_CANDIDATES
      ? String(process.env.TITLE_CARD_FONT_CANDIDATES).split(',').map((s) => s.trim()).filter(Boolean)
      : ['C:/Windows/Fonts/msyh.ttc', 'C:/Windows/Fonts/simhei.ttf'],
    titleCardSizeByRatio: { '9:16': [720, 1280], '16:9': [1280, 720], '1:1': [1080, 1080], '3:4': [720, 960] },
    // ── 冻结尾量化口径【单一事实源】（2026-10-12，集29 成片复盘）──────────────
    // 分镜侧（判定「已声明的静止尾」）与合成侧（受限死尾修剪）必须读同一套帧差指标，
    // 否则两处各说各话、口径漂移。指标 = 相邻帧 luma 平均绝对差（ffmpeg signalstats
    // /tblend 口径，单位 0-255），越高越动。
    // 实证（集29，每 0.25s 帧差均值）：活跃镜 6.4-11.4，近冻结 1.9-2.8，完全冻结 0.12-0.5。
    // 默认阈值取 1：低于它算「冻结尾」，高于它算「仍在动」。
    freezeFrameDiffThreshold: Math.max(0, Number(process.env.VIDEO_FREEZE_DIFF_THRESHOLD) || 1),
    // 受限死尾修剪上限（团队裁定 2026-10-12）：实剪上限 = min(该镜 duration × ratio, maxSec)。
    // 边界（六条，实现方不得放宽）：仅尾部不剪头；不得删除已声明的动作拍；承接/匹配下游的镜
    // （下一镜 transition_in ∈ {承接, 匹配}）禁止尾剪；超上限不剪、改落质量告警；可关闭且必留痕。
    freezeTrimMaxRatio: Math.max(0, Number(process.env.VIDEO_FREEZE_TRIM_MAX_RATIO) || 0.1),
    freezeTrimMaxSec: Math.max(0, Number(process.env.VIDEO_FREEZE_TRIM_MAX_SEC) || 0.5),
    h3SingleTakeBlock: process.env.H3_SINGLE_TAKE_BLOCK !== '0',
    // 段末定格加强：跨段接力需要可提取的末帧，但末帧不等于末秒静止。
    // 仅 actionNote 末拍显式要求定格时，出片侧才追加英文加强句；连续奔跑/行走不再被补冻结。
    // 只注入段末镜（段内后镜误加会打断动作）。
    // 视频级段缝承接（Ref2VA）：把上一段尾片段直接喂进去做接续，比「尾帧截图当参考图」的
    // 图级承接多保留动态细节（衣褶走向、光角度变化）。置 H3_VIDEO_CONTINUATION=1 开启。
    // 2026-10-23：本键此前从未登记（config.js / .env / .env.example 三处皆无），
    // compileShot.js 的启用条件恒为 false，该通道实为死代码。登记后默认仍关闭——
    // 需实拍对比（图级锚 vs 视频级锚各出一次）验证效果后再决定是否常开。
    h3VideoContinuation: process.env.H3_VIDEO_CONTINUATION === '1',
    // 定格是否成立由 actionNote 显式声明决定；本句只做加强，不承担补齐。
    // 措辞全正面：H3 cfg=1 下正向 prompt 里的否定句权重为 1（写 no X 反而引出 X）。
    // 置 H3_SEGMENT_END_HOLD=0 关闭；H3_SEGMENT_END_HOLD_BLOCK 显式设置时整体替换措辞。
    // 措辞默认值**只在 compileShot.js 落一份**（双措辞：有/无处方末帧各一句）——此处若再垫
    // 默认串，会把 compileShot 的双措辞坍缩成同一句（2026-10-26 seg-240 治理时实锤），故只透传。
    h3SegmentEndHold: process.env.H3_SEGMENT_END_HOLD !== '0',
    h3SegmentEndHoldBlock: process.env.H3_SEGMENT_END_HOLD_BLOCK || '',
    h3EmotionToneVisual: process.env.H3_EMOTION_TONE_VISUAL !== '0',
    // 镜头级色调（color_lighting → 五层色彩参数）接入出片，置 H3_COLOR_GRADE=0 可关。
    // 与 h3EmotionToneVisual 的区别：情绪句是 2-6 字档位映射出的粗粒度调性词素，
    // 本项是分镜逐镜写定的 palette/色温/胶片/颗粒/光晕，是影调的权威来源。
    h3ColorGrade: process.env.H3_COLOR_GRADE !== '0',
    // 画面描述段（detailed_description）词数告警阈值（2026-10-19 用户拍板「不设置上限」）。
    // 0（默认）= 跟随词预算：字符上限宽裕时 wordBudget 停用 → 不告警；上限收紧时才按预算告警。
    // 此前本项**根本没登记**，代码里 Number(config.video?.h3DdWordCap) || 500 走的是硬兜底 500，
    // 与 H3_PROMPT_CHAR_LIMIT=20000 彻底脱节——上限放开、阈值没动，每镜必报且无法处理。
    // 需要固定阈值时用 H3_DD_WORD_CAP 显式覆盖（>0 生效，单位：英文词）。
    h3DdWordCap: Math.max(0, Number(process.env.H3_DD_WORD_CAP) || 0),
    // 段末定格保护：仅 actionNote 显式设计末秒定格的段启用；连续运动段按声明时长裁剪，
    // 不把没有定格的源视频当成「探测失败」而保留整条长尾。
    // segmentHoldMin：显式定格段至少保留多少秒的静止画面。源本身定格不足此值时，
    // 砍后长度回退到源长（等于不砍）。
    segmentHoldMin: Math.max(0, Number(process.env.SEGMENT_HOLD_MIN) || 1),
    // segmentHoldMad：判定"这一帧还在动"的相邻帧平均绝对差阈值（64x36 灰度、0~255 尺度，
    // 实测标定 1.2）。调大 → 定格起点判得更早 → 保留更长（更保守）；调小则相反。
    segmentHoldMad: Math.max(0.05, Number(process.env.SEGMENT_HOLD_MAD) || 1.2),
    // 切点检测改用现代 scdet 过滤器的 lavfi.scd.score（0–100 量纲），替代旧 scene（0–1 量纲）。
    // 实测标定（ep55 段1-1/段1-2 全帧扫描）：真切点 scd.score 在 10.1~17.7，常规运动噪声最高 2.8；
    // 旧 select=gt(scene,0.3) 漏检同色调真切点（3.75s、12.92s）造成 -3.9s 假超差与 QC 帧镜对齐连锁失败。
    cutDetectScdThreshold: Math.max(1, Number(process.env.CUT_DETECT_SCD_THRESHOLD) || 8),
    // 混合段切点检测的平台拼接点豁免窗口（秒）：本地拼接点按精确帧数定位（PTS = 帧数/fps），
    // 窗口内实测到的画面切换视为平台自身拼接产生，只拦截窗口之外的模型自加切镜。
    spliceCutExemptSec: Math.max(0.05, Number(process.env.SPLICE_CUT_EXEMPT_SEC) || 0.15),
    // 高频闪烁连发簇过滤：相邻检出间隔 ≤ clusterGap 归为一簇；多帧连发且整簇跨度 < minSpan 视为闪光/抖动，不当切镜。
    // 实测 28 条 H3 真片：闪光簇间隔 0.08~0.125s、跨度 ≤0.25s，正常切镜间隔均 ≥1.2s。
    cutFlickerClusterGapSec: Math.max(0.05, Number(process.env.CUT_FLICKER_CLUSTER_GAP_SEC) || 0.35),
    cutFlickerMinSpanSec: Math.max(0.05, Number(process.env.CUT_FLICKER_MIN_SPAN_SEC) || 0.3),
    // 片尾收束忽略窗口（秒）：紧贴片尾最后这一小段的淡黑/收束不计入多余切点判定。
    cutTailIgnoreSec: Math.max(0, Number(process.env.CUT_TAIL_IGNORE_SEC) || 0.25),
    // 部分切点未检出时，插值切点之间的最小间隔秒数（保证时间轴严格递增）。
    cutMinPairGapSeconds: Math.max(0.04, Number(process.env.CUT_MIN_PAIR_GAP_SECONDS) || 0.1),
    // 合成硬切接缝音频微淡变秒数（两侧对称微淡，不改总时长、不引起下一段音画偏移）。
    composeSeamAudioFadeSec: Math.min(0.2, Math.max(0.01, Number(process.env.COMPOSE_SEAM_AUDIO_FADE_SEC) || 0.06)),
    // 合成段间软接续 xfade 重编码时的 x264 preset（旧写死 veryfast 易涂抹纹理细节）。
    composeX264Preset: process.env.COMPOSE_X264_PRESET || 'medium',
    // 死寂滑动 RMS 窗判据：单段 silencedetect 易被 0.05s 小声响切断漏报（实测 1s 死寂被中途一声 -38dB 切短不报）。
    composeSilenceRmsWindowSec: Math.max(0.2, Number(process.env.COMPOSE_SILENCE_RMS_WINDOW_SEC) || 0.4),
    composeSilenceRmsThresholdDb: Math.max(-70, Math.min(-25, Number(process.env.COMPOSE_SILENCE_RMS_THRESHOLD_DB) || -46)),
    // 合成尾音保护：非定格段源片比声明时长长时，若声明切点仍落在人声活跃区，向后延长到第一处
    // 连续静音并加尾音衰减余量（上限 composeSpeechTailMaxExtra 秒），避免硬砍人声尾字。
    composeSpeechTailMaxExtra: Math.min(4, Math.max(0, Number(process.env.COMPOSE_SPEECH_TAIL_MAX_EXTRA) || 1.5)),
    composeSpeechTailPad: Math.min(0.5, Math.max(0, Number(process.env.COMPOSE_SPEECH_TAIL_PAD) || 0.1)),
    // 逐段只做真峰值上限保护（纯线性衰减、不抬升安静段，保留耳语与怒吼的响度层次），
    // 整片响度目标统一由终片一次 loudnorm 完成。
    composeShotPeakCeiling: Math.max(-6, Math.min(0, Number(process.env.COMPOSE_SHOT_PEAK_CEILING) || -2)),
    // 终片 loudnorm 的目标 LRA：短剧混音天然 LRA 常在 11~19，若按 11 会强制 linear 模式失败并
    // 回退 dynamic 动态压缩；20 使正常戏剧动态范围走纯线性增益。
    finalLoudnormLra: Math.max(11, Math.min(30, Number(process.env.FINAL_LOUDNORM_LRA) || 20)),
    // 全局负面约束（2026-10-11 治本）：H3 出片无独立 negative 槽（v4Video 只提交一个 prompt
    // 文本字段），负面约束只能作为 detailed_description 的强制文本块注入，覆盖普通镜与打斗镜
    //（旧实现只有打斗镜 COMBAT_STYLE_EN 带 no magic aura/no energy effects，普通镜无任何负面块，
    // 实测被 "cold blue-white beam / void of absolute darkness" 诱导画出发光深渊）。
    // 置 H3_GLOBAL_NEGATIVE=0 整体关闭；H3_GLOBAL_NEGATIVE_BLOCK 可整体替换措辞（逗号分句）。
    h3GlobalNegative: process.env.H3_GLOBAL_NEGATIVE !== '0',
    // 第二件（状态移段首）A/B 开关：默认关；真机对比连续性通过后再置 1 成为默认。
    h3HoistOpeningState: process.env.H3_HOIST_OPENING_STATE === '1',
    h3GlobalNegativeBlock: process.env.H3_GLOBAL_NEGATIVE_BLOCK || 'Clean uncaptioned raw cinema footage, text-free visual frame, no subtitles, no on-screen text, no watermarks; the frame stays free of logos and added glow, with natural exposure.',
    // 出片工作流的参考图图槽数（工作流契约：image0..imageN-1 恰好 N 个输入，缺位由空白图补位，
    // 那不是截断、是凑满输入位）。编译期（ai/compileShot.js 的数量关口 MAX_VIDEO_REFS）与
    // 提交期（ai/v4Video.js 的提交断言）同读此值——此前两边各写字面量 9，且提交侧用
    // slice(0,9) 静默截断：超限时少传的那张常常是场景图（环境布局的唯一权威源），
    // 结果是照常扣费、出一条跨镜穿帮的废片。现统一为「超限即报错」，两处读同一常量。
    // 换工作流（图槽数变化）改这里即可，不要把 9 写回代码。
    // 注：可插拔引擎可在自己的 capabilities.imageRefs 里声明更小的实际槽数
    //（如文武双全 h3yz = 6），提交层优先生效；本值仍是编译期的全局上限。
    h3RefImageSlots: Math.max(1, Number(process.env.H3_REF_IMAGE_SLOTS) || 9),
    // 插入镜（局部肢体/无人物）识别词表（2026-10-11）：分镜描述里写明「无人物面部/不露脸/
    // 局部肢体/只有某部位」时，该镜不应把角色当画面主体声明。默认覆盖常见肢体与末端词，
    // 换剧种出现新部位（如触手、鳍、甲壳）时用 H3_INSERT_SHOT_WORDS 整体覆盖；
    // 词表属【项目级数据】，不得在流程里写死具体角色名或剧本名。
    h3InsertShotWords: process.env.H3_INSERT_SHOT_WORDS
      || '无人物面部|不露脸|局部肢体|无人物|只有.{0,4}(?:腿|爪|脚|手掌|手|尾|翅|蹄|角|鳍|触手)|no characters|only a .{0,12}(?:paw|leg|hand|arm|tail|wing|hoof|horn|fin|tentacle)',
    // 台词语言标签自动判定（<d>[Language]），置 H3_LANG_TAG=0 可关（回退恒 [Chinese]）。
    // 官方 base-en §4.4 要求标签反映台词实际语言；标错会导致音色/口型按错误语言处理。
    h3LangTag: process.env.H3_LANG_TAG !== '0',
    // 出片任务并发数：同一时刻最多并行执行的镜头出片任务数（排队任务按提交顺序执行）。
    // 默认 1（串行）：尾帧软接续锚要求「上一镜已出片」才能挂载，
    // 并行出片时相邻镜同时开跑、互相拿不到锚，跨镜一致性失效（2026-10-10 审计裁定）。
    // 要提速可 env VIDEO_JOB_CONCURRENCY 调大，代价是承接镜拿不到锚的概率上升。
    jobConcurrency: Math.max(1, Number(process.env.VIDEO_JOB_CONCURRENCY) || 1),
    // （2026-11-22）原 T8_ENHANCE「编译期提示词增强」开关随 promptEnhancer.js 删除——
    // 提示词增强改由 H3-Context-IR（模型端）承担，见 AGENTS.md 规划节。
    // subject_definitions 只写官方 ref-en §2 要求的「main features to follow」（2026-09-30 在线核对官方原文属实）：
    // 资产 description_en 是生图用的完整外观，出片按官方口径压到 h3SubjectFeaturesCap 以内
    //（9 张图走独立 image 通道，不占 7000 预算）。
    // 默认 300 是实测标定值，不是保守起步值：cap 过小（如 260）会把多角色之间靠外观细节
    // 区分的特征句（毛色/肤色等）挤出，只剩次要配饰，单边丢特征会加剧角色混淆；
    // 实测 cap=300 时全部角色的特征句存活（角色特征合计 839 字符，占 7000 预算 12%，
    // 远低于 cap=360 的 1034），整条 prompt 4378 字符。
    // 置 H3_SUBJECT_FULL_DESC=1 可回退「原样复述完整外观」，用于出片质量对比。
    h3SubjectFullDesc: process.env.H3_SUBJECT_FULL_DESC === '1',
    h3SubjectFeaturesCap: Math.max(80, Number(process.env.H3_SUBJECT_FEATURES_CAP) || 300),

    // ── 打斗能力（V4 内置）契约 ──────────────────────────────────────────
    // 打斗通道（h3Combat 工作流）已于 2026-10-10 移除；以下配置服务于 V4 出片工作流
    // 内置的 combat LoRA 挂载：武戏镜（is_combat=1）出片时自动挂 LoRA 与触发词
    //（消费方 v4Video.js / compileShot.js / generate-video.js），属【工作流契约】。
    combatLoraTrigger: process.env.RH_COMBAT_LORA_TRIGGER || 'prfight1',
    combatLoraTriggerKnockdown: process.env.RH_COMBAT_LORA_TRIGGER_KNOCKDOWN || 'prfight1, prfin1',
    // 命中"击倒"语义时追加击倒触发词；词表数据驱动，不写死在路由里。
    combatKnockdownWords: String(process.env.RH_COMBAT_KNOCKDOWN_WORDS || '倒进,倒地,瘫倒,击倒,轰然倒')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    // 出片底模 / 战斗 LoRA 与其强度：属【工作流资源】，换工作流或换底模改配置即可，代码不再写死文件名。
    combatLoraName: process.env.RH_COMBAT_LORA_NAME || 'H3_Combat_V2.safetensors',
    combatLoraStrength: process.env.RH_COMBAT_LORA_STRENGTH || '0.5',
    // 出片工作流 h3V4vc 的 ref_image_size 开关（节点 2111）：
    // match=快（参考图按目标分辨率裁切）/ max=身份准（参考图按原尺寸喂入，显著强化参考图
    // 角色面部与造型的复现）。需要高角色一致性时置 RH_REF_IMAGE_SIZE=max。
    refImageSize: process.env.RH_REF_IMAGE_SIZE || 'match',
    // ── H3 出片的【工作流专属】参数（质量档 / 模型文件覆盖 / 采样）──────────
    // 已随「一套工作流 = 一个文件」的改造迁到 server/engines/h3v4.js，
    // 由该文件自己读取 env 并在 buildValues() 里下发；config 不再中转，
    // 避免出现两个地方都能改同一件事。
    // ── IMD（分镜多模态提示词）清洗规则 ────────────────────────────────
    // 平台通用口径：默认【全空 = 不做任何清洗】。
    // 此前代码里写死了一份某一部剧角色外观的专属禁词表（已移除）——
    // 换一部剧会把合法特征（服饰、体型、性别）静默删掉。
    // 某项目确需禁词时用 env 配置，平台主流程不内置任何剧集专属词表。
    integrated: {
      // 命中的从句（"@X, exactly as shown, …"）整段剔除；逗号分隔英文片段
      prohibitedHints: String(process.env.INTEGRATED_PROHIBITED_HINTS || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      // 无条件剔除的从句正则；用 || 分隔多条，留空即不剔除
      stripClausePatterns: String(process.env.INTEGRATED_STRIP_CLAUSE_PATTERNS || '')
        .split('||')
        .map((s) => s.trim())
        .filter(Boolean),
    },
    // 打斗 idea 模板与机位约束句（combatIdeaTemplate / combatCameraLock）随打斗通道一并移除
    //（2026-10-10）：V4 出片不消费它们，唯一消费者 combatVideo.js 已删除。
  },

  // ── Context-IR 出片管线（ctxir · 设计定稿 v2 §5.2）─────────────────────────
  // pipeline=ctxir 时的通道适配配置：全部 env 驱动，业务代码零硬编码。
  // 无独立总开关（2026-11-24 用户拍板：页面下拉即开关，不把配置负担甩给用户）：
  // 可用性判定 = 本通道 Key 就绪（runninghub 通道回退视频通道 Key），见 ai/ctxir.js isCtxirReady()。
  // channel=runninghub 走 RunningHub 模型 API（submitModelTask），
  // channel=minimax 走官方直连（POST {base}/v2/h3_context_ir）。
  ctxir: {
    channel: String(process.env.CTXIR_CHANNEL || 'runninghub').trim().toLowerCase() === 'minimax' ? 'minimax' : 'runninghub',
    // RunningHub 企业级-共享 Key / 官方直连 MINIMAX_KEY；空则 runninghub 通道回退视频通道 Key。
    key: process.env.CTXIR_KEY || '',
    baseUrl: (process.env.CTXIR_BASE_URL || 'https://api.minimax.io').replace(/\/+$/, ''),
    timeoutMs: Math.max(1000, Number(process.env.CTXIR_TIMEOUT_MS) || 300000),
    pollIntervalMs: Math.max(500, Number(process.env.CTXIR_POLL_INTERVAL_MS) || 5000),
    // 适配器契约版本：进内容缓存键，升级 +1 使旧缓存整体失效。
    schemaVersion: Math.max(1, Number(process.env.CTXIR_SCHEMA_VERSION) || 1),
    // RunningHub「标准模型 API」端点（设计 §4.3 官方事实，实现方不得改动）。
    model: 'minimax/hailuo-h3/context-ir-multimodal',
  },

  asset: {
    maxRefs: Math.max(1, Number(process.env.ASSET_MAX_REFS) || 4),

    // ── 资产描述可见性否定闸门（assetDescGuard.js 消费）──────────────────────
    // 起因（2026-10-11 实锤）：大白熊 description_en 写着 "hidden retracted claws"，
    // 被逐字注入出图与出片提示词；H3 cfg=1 下正向 prompt 里的否定词权重是 1（不是 0），
    // 等于把 claws 点名进提示词 → 模型画出爪尖。描述类字段写"某特征不可见"必然反效果。
    // 词表一律走 env，不硬编码（AGENTS.md §4）：换题材/换语种只改配置，不动主流程。
    descGuard: {
      enabled: process.env.ASSET_DESC_GUARD !== '0',
      // 路由侧（人工编辑保存）可升级为 400 阻断；提取/一键流程内永远只告警——
      // 那里在事务里，抛错会整批回滚，代价远大于一条脏描述。
      blockOnRoute: process.env.ASSET_DESC_GUARD_BLOCK === '1',
      // **只有这里列出的 code 才允许升级为 400**，其余判据一律只告警（见 shouldBlockAssetDesc）。
      // 依据（2026-10-12 实测）：cfg=1 下正向 prompt 的否定句权重是 1（不是 0）—— 两条判据里
      // **只有 ① 可见性否定**会把「被否定的对象」点名进 attention，是「爪尖可见」的唯一真根因，
      // 必须拦。② NO_MATERIAL 是「建议补材质/遮挡」类提醒，它拦的是「爪尖为黑色」这类**完全
      // 正常**的描述（判据只认"有没有遮挡介质"、不认颜色词），用户没写错却无从改起 ——
      // 误伤代价高于漏报，降为纯告警。置空串 = 一条都不阻断（纯告警模式）。
      blockCodes: String(process.env.ASSET_DESC_GUARD_BLOCK_CODES ?? 'ASSET_DESC_VISIBILITY_NEGATION')
        .split(/[;,]/).map((s) => s.trim()).filter(Boolean),
      // 下列均为「正则源」列表，用英文分号分隔（不能用逗号：量词 {0,40} 本身含逗号）。
      // ① 可见性否定：点名一个对象并否定其可见 → 拦。
      visibilityNegationZh: reList(
        process.env.ASSET_DESC_NEG_ZH,
        '不可见;看不见;看不到;隐藏;隐匿;不外露;无可见;没有.{0,6}可见;不得露出;看不出'
      ),
      visibilityNegationEn: reList(
        process.env.ASSET_DESC_NEG_EN,
        '\\bhidden\\b;\\binvisible\\b;\\bnot visible\\b;\\bconcealed\\b;\\bcannot be seen\\b;' +
        '\\bcan not be seen\\b;\\bout of sight\\b;\\bno\\b[^.]{0,40}\\bvisible\\b'
      ),
      // 英文可见性否定的「非否定搭配」豁免（2026-12-23）：只豁免落在这些短语区间内的那次命中，
      // 同句其它位置的真否定词照常拦截——
      //   ① half-hidden / partly hidden 等「半遮/部分遮挡」仍部分可见，不是否定可见性（如 half-hidden by snow）；
      //   ② hidden layer(s) 指箱体/器物的「夹层/暗层」结构（如验箱夹层被译作 hidden layer），不是「看不见」。
      visibilityNegationExemptEn: reList(
        process.env.ASSET_DESC_NEG_EXEMPT_EN,
        '\\b(?:half|partly|partially|semi)[-\\s](?:hidden|concealed)\\b;\\bhidden\\s+layers?\\b'
      ),
      // ② 存在性否定（豁免）：「无人物/空镜」是场景空镜规范里的合法表述，
      //    它否定的是"有没有"而不是"看不看得见"，不进提示词的可见集，必须放行。
      existentialNegationZh: reList(
        process.env.ASSET_DESC_EXIST_ZH,
        '无人物;无人;空无一人;没有人物;没有人;不见人;无角色;无动物;空镜;无生命'
      ),
      existentialNegationEn: reList(
        process.env.ASSET_DESC_EXIST_EN,
        '\\bno people\\b;\\bno characters\\b;\\bno animals\\b;\\bno humans\\b;\\bno figures\\b;' +
        '\\bno creatures\\b;\\bno person\\b;\\bempty scene\\b'
      ),
      // ③ 肢体末端特征（角色专属）：一旦被画出来就必须有介质遮挡。
      extremityZh: reList(
        process.env.ASSET_DESC_EXTREMITY_ZH,
        '爪尖;爪子;利爪;趾甲;指甲;獠牙;利齿;牙尖;蹄尖;角尖;毒牙;趾尖'
      ),
      extremityEn: reList(
        process.env.ASSET_DESC_EXTREMITY_EN,
        '\\bclaw\\b;\\bclaws\\b;\\btalon\\b;\\btusk\\b;\\bfang\\b;\\bfangs\\b;\\bnail\\b;' +
        '\\bnails\\b;\\bhoof\\b;\\bhorn\\b;\\btooth\\b;\\bteeth\\b'
      ),
      // ④ 自身遮挡介质：有它就不用申请变体图，改措辞即可。
      materialZh: reList(
        process.env.ASSET_DESC_MATERIAL_ZH,
        '毛;毛发;绒毛;皮毛;厚毛;长毛;羽毛;鳞片;甲壳;皮肤;皮革;外皮;绒'
      ),
      materialEn: reList(
        process.env.ASSET_DESC_MATERIAL_EN,
        '\\bfur\\b;\\bfurs\\b;\\bfurry\\b;\\bfurred\\b;\\bfluff\\b;\\bfluffy\\b;\\bfeather\\b;' +
        '\\bplumage\\b;\\bscale\\b;\\bscales\\b;\\bhide\\b;\\bskin\\b;\\bwool\\b;\\bshell\\b;' +
        '\\bcarapace\\b;\\bleather\\b;\\bcoat\\b;\\bpelt\\b'
      ),
      // ⑥ 渲染媒介声明（角色专属，2026-11-08 一二实证）：描述自称「卡通」却不锁定渲染媒介
      //    （平涂/描边/表面材质），翻译档案注入（规则13）、媒介出口闸、编译压缩保护三层
      //    机制全部因「无声明可守」而空转 → 出片写实漂移。判据 = 有卡通自称 且 无媒介声明，
      //    写实角色（无卡通自称）不命中、不误伤。级别：只告警，不进 blockCodes。
      cartoonHintZh: reList(
        process.env.ASSET_DESC_CARTOON_HINT_ZH,
        '卡通;动画风;动漫;二次元;Q版;贴纸风;扁平风'
      ),
      cartoonHintEn: reList(
        process.env.ASSET_DESC_CARTOON_HINT_EN,
        '\\bcartoon\\b;\\banime\\b;\\bchibi\\b;\\bsticker\\b'
      ),
      renderMediumDeclZh: reList(
        process.env.ASSET_DESC_MEDIUM_DECL_ZH,
        '平涂;2D卡通;赛璐璐;细描边;描边;无绒毛;光滑无毛;哑光表面'
      ),
      renderMediumDeclEn: reList(
        process.env.ASSET_DESC_MEDIUM_DECL_EN,
        '\\bflat[\\s-]*\\d?d\\b;\\bfurless\\b;\\bwithout\\s+fluff\\b;\\bcel[\\s-]*shad\\w*\\b;' +
        '\\bmatte\\s+(?:finish|surface|shading)\\b;\\bsmooth\\s+surface\\b;\\bthin\\s+outlines?\\b'
      ),
      // ⑤ 属性/状态否定（覆盖性扩展，2026-10-12 实测）：与 ① 同源，但否定的是「属性」而非
      //    「可见性」——如「爪尖从不长/弯曲/收窄」或中文「不发光、不呈饱和蓝」。cfg=1 下否定句
      //    权重是 1，它同样会把被否定的属性词（long / curved / 发光 / 饱和蓝）点名进 attention。
      //    实测边界（server/test/descGuard.test.mjs）：① 覆盖不到本类；
      //    合成句「冰晶不发光、不呈饱和蓝」在旧词表下 **PASS（漏检）** —— 本项即补此缺口。
      //    ⚠ 事实边界（勿夸大）：2026-10-12 对全库 characters/props/project_characters 扫描，
      //    **存量资产 0 命中**本类句式；本项是能力补齐（前置防线），不是对已发事故的追认。
      //    ⚠ 级别：只告警，不进 blockCodes —— 与 ② 同理（判据靠词表，词表可能误伤；
      //    本项目的既定裁定是"误伤代价高于漏报"，硬门只留给机制上唯一的真根因 ①）。
      attributeNegationZh: reList(
        process.env.ASSET_DESC_ATTRNEG_ZH,
        '不发光;不反光;不透光;不透明;不饱和;不呈;不显;不锐利;不尖锐;不锋利;不弯曲;不突出;' +
        '不明显;不光滑;不粗糙;不圆润;不复杂;不规整;不对称;不会(发光|反光|发亮|变形|移动|改变)'
      ),
      attributeNegationEn: reList(
        process.env.ASSET_DESC_ATTRNEG_EN,
        '\\bnever\\b;\\bnot\\b\\s+(?:long|short|curved|tapered|sharp|pointed|glowing|shiny|' +
        'bright|saturated|transparent|smooth|rough|round|thick|thin|uniform|symmetric)\\b;' +
        '\\bno\\b\\s+(?:glow|shine|sheen|reflection|hue|saturation)\\b'
      ),
    },
  },

  ipRouter: {
    highConfidenceScore: Number(process.env.IP_ROUTER_HIGH_SCORE ?? 4),
    scoreIpName: Number(process.env.IP_ROUTER_SCORE_IP ?? 3),
    scoreCharacter: Number(process.env.IP_ROUTER_SCORE_CHAR ?? 2),
    scoreAlias: Number(process.env.IP_ROUTER_SCORE_ALIAS ?? 1),
    scoreMultiCharacter: Number(process.env.IP_ROUTER_SCORE_MULTI ?? 2),
    scoreBoundIp: Number(process.env.IP_ROUTER_SCORE_BOUND ?? 2),
    enableLlm: process.env.IP_ROUTER_ENABLE_LLM !== '0',
  },

  security: {
    downloadAllowHosts: String(process.env.DOWNLOAD_ALLOW_HOSTS || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  },
}

