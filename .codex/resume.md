# 断点记录（已完成收尾）：2026-12-27 P0+P1+P2 视频质量与编译/排期/合成链路根治

## 当前状态（2026-12-27 12:50 收尾）
- 上轮（凌晨 01:08–01:32）落盘改动 + 本轮收尾已完成；改前备份 `server/generated/code-backup-20261227-p0p1p2/`（30 个目标文件原样备份，generated 易失）。
- 环境：git 仓库（基线 commit b69b2cc）；start.js 守护父进程 22572；后端最新重启：旧 PID 17116 → **32324**（vite 22840 未动），`/api/health` 200、`storyboard-stage-context`(ep55) 200。
- 无在跑视频任务（video_jobs 仅 succeeded/failed/cancelled/interrupted）。

## 已落地（本轮核对，P0/P1 主体 + P2 大部分）
- [x] P0 编译源文保真：停 prepareSegmentShotSource 词表剪句 / 停 filterNovelEnglishFacts 对 Starts/End 删句 / SOURCE_LIGHTING_RE 目光误中已修；`stripCarriedFraming` 已无调用方，整函数从 worldStateCarry.js 删除（本轮）。
- [x] P0 CJK 过滤顺序 + 独立兜底：worldState 兜底 prompt 加专名/正向措辞规则；兜底结果经 cleanStateTranslationEn + salvageStateEn 挽救；无中文资产名误杀。
- [x] P0 worldstate-out 假告警：final_frame_en 译出即不再误报 worldstate-out-lost；preFilter 捕获修正（rawWorldStateInText）。
- [x] P0 切点一对一单调匹配 `alignDeclaredCuts` / `buildBestEffortRenderedTimeline`（插值区段 confident:false）；身份/语义质检在有高置信区间时继续审帧；cutPointGate 改 scdet（阈值 8）+ 毫秒累计口径。
- [x] P0 QC degraded 优先、合成门 QUALITY_GATE_SOURCES 扩到 7 源（含 identityQc/cutPointGate/prompt-degrade/continuityBreak）。
- [x] P0 合成：targetFrames/24 exactDur 帧对齐、PTS 不变式验收（>4ms 帧间隔落 compose-qc）、接缝微淡变、x264 preset 配置化、硬切/叠化决策同源（decideSeamDissolve）。
- [x] P1 三相枚举：计划层 transitionIn 必填（缺省硬切）+ 归一值可回解析（本轮补 TECHNIQUE_BY_TERM 登记 label）；creative 提示词支持 propStates/characterPresence/relations；三条生产路径 + 白名单落库；propStates 状态机（显式默认态可合回）；UI 编辑弹窗新增 transitionIn 下拉与 propStates 选择器（本轮）。
- [x] P1 道具状态句/跃迁保持句/effective 区间兜底；跨段尾帧紧邻配对 + 承接串行依赖；canInheritWorldState 改「同场景 + 声明承接」；occluded_by 枚举 + renderRelationsEn 渲染 + 局部/遮挡参考图声明层分流。
- [x] P2 台词与主动作并行（dialogueLeadInSeconds=0.2）+ renderTimingPlan 扫描合并（不重叠区间）；接缝音频锁长微淡变；silentGap 滑动 RMS 窗（本轮补 ffmpeg.detectSilencesRms，消费 composeSilenceRmsWindowSec/ThresholdDb，失败回退 silencedetect）。
- [x] P2 本轮补机检：QG_PHYSICAL_NEGATION_WORDING（否定式物理措辞正向化提示）、QG_CAMERA_MOVEMENT_STATIC_CONFLICT（运镜声明移动但文字写强静止词；句级判据只认说人/说画面，避开景物误报）。quantGuardrails 头部清单 82 → 84 项。

## 未做 / 待定义（不硬造）
- [x] P2「最小可控镜长规划消解」：用户 2026-12-27 拍板**不拉长**——不做任何改动（关闭）。
- [x] P2「收尾声景正向句」：用户 2026-12-27 拍板要，**只有整集最后一段才收声**（口径经用户二次确认）。已落地：`compileShot.js` 常量 `CLOSING_SOUND_SETTLE_EN`（"By the final frame, the sound settles into quiet stillness."，正向措辞）+ `containsEpisodeTailShot(episodeId, shotIds)`（查该集 `start_time` 最大、同值取 id 大的最后一镜，判断本组镜是否含它）；段路径与单镜路径都只在命中时写进 `overall_soundscape` 段（`allowCjk`/中文简报不写；ctxir/sixseg 不走 builtin 装配不受影响）。调用方必须带 `episode_id`（compileSegmentCard 与 generate-video 的 loadShot 都已带）。验证：ep55 最后一段（588）1 次、段 562/563 各 0 次；单镜最后一镜（4-20）1 次、镜 1-1 0 次；p0_verify 全过；后端重启 36164 → **17116**，health 200。
- [x] P2「整数段时长与切点刻度一致」：库内 42 段实测 segment.duration == Σ镜时长 == start/end 跨度（0 不一致）；编译层已 ceil 整数秒 + 毫秒累计同源，无需改代码。
- 说明：partial/occluded 参考图只做了「声明只供材质」防护（p1bc）；未做参考图真移除（会改槽位编号体系，需单独设计），未消费的 partialCharRefPolicy 配置键已删。

## 验证记录（2026-12-27 收尾）
- node --check：ffmpeg/postHooks/quantGuardrails/generate-post/config/compileShot/doubao/worldStateCarry 全过。
- generated/p0_verify.mjs：ALL P0 OFFLINE CHECKS PASSED（段 562/563 编译 chars=11468/10652，degrades=[]）。
- npm run build：通过（18.48s）。
- silentGap RMS：video_qa_compose55/compose_audio.wav 实测检出 [9.55–10.5(0.95s), 14.8–16.05(1.25s)]，旧 silencedetect 同口径 0 条（中途小声响切断漏报，符合预期）。
- quantGuardrails 单测：夹具命中两条新码；真实库 112 镜估命中 17 条（9 否定 + 8 运镜冲突）。
- postHooks 归一往返：normalize 后 label 可再被 parseTransition 识别为 technique。
- 过期脚本（改动前即因 11-22/12-26 契约变化失效，非本轮回归，未修）：verify-continuity-compilation.mjs（validateVideoSemantics 不存在）、verify-storyboard-continuity.mjs（englishSourceFp 已删）、verify-storyboard-director.mjs（夹具无 blockingPlan/lens，新导演契约不过）、verify-storyboard-presence-save.mjs（缺 fixture 参数）。
- 本轮改动文件：server/ai/ffmpeg.js、server/routes/generate-post.js、server/config.js、server/ai/postHooks.js、server/ai/quantGuardrails.js、server/ai/worldStateCarry.js、server/ai/compileShot.js、src/constants/app.js、src/components/storyboard/ShotEditDialog.vue。
- **补丁完整性审计（2026-12-27 14:10）**：逐个解析 `generated/patch-scripts/*.mjs` 的替换对核对目标文件——94 处中 61 处新文本原样在位；1 处「旧文本仍在」是我删 `partialCharRefPolicy` 后该配置块不再逐字一致（6 个新配置键均在位）；31 处旧新都不在=被后续脚本/本轮改动覆盖，抽查 9 个关键标记（一对一匹配注释、skippedUnaligned、auditedFrames、切点告警口径、alerts 去重、OCCLUSION_PART_EN、prevOnly、尾帧紧邻配对、config 新键）全部在位，无漏应用。
- **本轮再清理**：`filterNovelEnglishFacts` 及其依赖（`englishFactTokens` / `ENGLISH_FACT_STOPWORDS` / `normalizeSourceClause` / `clauseBigrams` / `sourceClauseSimilarity`）——P0 停用剪句后零调用，已删；p0_verify 编译产物字数不变（11468/10652）；后端重启 17116 → 32324，health 200、stage-context 200。

---

# 断点记录（2026-12-25 分镜页三栏工作台正式重构 —— 已完成）

## 2026-12-26 续接：计划层时间计划治本（模型不再写事件表）—— 已完成：生产库重新提取落库 + 检查通过

- **实测背景**：让模型手写每镜事件表（等几秒 / 谁先谁后 / 依赖谁 / 主体是谁）是把精密计算塞进创意输出，
  一个数值失手整份计划作废、重试还照抄错误（ep55 场2：3 次重试，负数等待秒数 2→3→4 个 → 整集只剩第 1 场草稿）。
- **改动**：
  - `server/ai/storyboardDirectorPlan.js`：① `normalizeDirectorTimingPlan`——模型给了计划时只确定性修「无意义数值」
    （负数/非数字等待秒数按 0、缺依据、挂错类型的 scope/stateChanges、指向不存在事件的依赖、非法末尾保持），
    不改内容意图、不整单否决；② `buildDirectorTimingPlan`——模型没给计划时按「主动作 → 原文顺序台词 → goal 反应段点名的
    接收者反应」确定性生成（causeSpan 逐字落在某句台词里则该台词排在动作之前）；`prepareDirectorShot` 缺计划时自动生成。
  - **本轮修掉的两个缺陷**：生成器自检按生产口径传 `source` 却不给计划绑 `source` 快照 → 100% 判「时间计划绑定的动作或台词已改变」
    （自动排布 0 镜成功）；无主动作、只有接收者反应时反应事件排成 `reaction` → 违反「每镜恰好一个主要动作」。
    现自检用 `timingSource` 绑定后校验，且无主动作时该反应排为 `execution`（与 prepareDirectorShot 单事件提升同口径）。
  - `server/ai/doubao.js` 计划层提示词：删掉「输出 timingPlan / duration」，改为【时间排布·不要输出 timingPlan】——
    镜长由平台按动作与台词用时自动计算（毫秒精度，不向上取整）；goal 反应段必须点名接收者并写本镜内可见反应。
  - `server/config.js`：`STORYBOARD_AUTO_TIMING_PLAN`（默认开）、`STORYBOARD_AUTO_ACTION_SECONDS`（默认 1.2s）、
    `STORYBOARD_AUTO_PAUSE_SECONDS`（无主体空镜/字幕卡的停顿默认 2s）。
- **验证（零真实网络）**：`server/generated/verify-auto-timing.mjs` 0 条不通过——6 种形态（动作+台词+反应 / 台词触发动作 /
  纯台词仅接收者反应 / 静态镜 / 纯空镜物证静帧 / 字幕卡）全部走通生产路径 `prepareDirectorShot`，并逐镜过计划层来源绑定闸
  （`validateDirectorSourceBindings` required=true）；归一器对合法计划零改动、脏计划按生产口径绑定后过校验；
  4 份真实失败转储（场1 12 镜 + 场2 23/6/6 镜）剥掉 timingPlan 后自动排布 100% 成功，场2 三份保留模型自写计划走归一也 100% 通过。
- **第一次真实干跑暴露并已补的缺口**：模型已按新提示词执行（场1 转储 12 镜 **0 镜输出 timingPlan**），但纯空镜/物证静帧/字幕卡
  （无角色、无台词、无主动作）被生成器判「无法自动排布」→ 整份计划打回重试。已改：这类镜排成 `pause` 停顿事件
  （不带 subjects/visibleEvidence，默认时长 `STORYBOARD_AUTO_PAUSE_SECONDS`=2s，可在 `.env` 调），不再否决整单。
- **第二次真实干跑（库副本，43 分钟，已停）结论**：场1 计划一次通过、14 镜创作全过；场2（原先 3 次全废的那场）计划**一次通过**；
  场3 计划用满 3 轮才过——第 1 轮单镜内容 16.15s 超 15s 上限、第 2 轮末段 1.2+1.2+4.4+14.15+1.2=22.15s 段内拆不动；
  全程 0 条新告警。据此再补三处（都已单测覆盖）：
  - `resegmentDirectorScene`（`storyboardDirectorPlan.js`）：段内拆不动时把整场镜序重新找合法切分（镜序/内容不变，
    已合法计划零改动；小镜落在全场末尾时无解，仍由模型改内容切分，平台不替模型合并镜头）。
  - 计划重试 3 → 4 轮（只在失败路径多一次），重试提示与段边界诊断改成「镜长由平台推导、不能改秒数，只能并入小镜或拆长镜」。
  - 单测把「单镜内容超上限」归为内容级问题（模型须拆镜），不再算自动排布缺陷。
- **后端已重启五次**（最后一次含全部补丁）：`index.js` PID 33844 → 17656 → 416 → 35156 → 17212 → 15472，`/api/health` 200。
- **生产库真实重新提取已完成并落库**：`POST /api/generate/storyboard {episodeId:55}`（带 `x-api-token`）→ 4 场 **69 镜**，
  `saved:true`、`readiness.ready:true`、导入校验 0 错 0 警。4 场拍摄计划**各 1 次调用即通过**（此前场2 是 3 次全废）。
  落库前还修掉两个会整集拦住的问题（都在干跑副本上复现后才动生产）：
  - 位置标签漂移（`routes/generate-script.js` 新增 `reconcileLocationLabels`）：模型把已落库的「供案」改写成「中轴供案」而英文没变，
    保存闸 `LOCATION_LABEL_EN_STALE` 判 422 → 整集 69 镜生成完却落不了库。现同 key 的中文标签对齐回已落库命名（英文本来就相同），
    新位置与英文有变化的引用不动；用户手工编辑仍走原闸。
  - 契约扫描假阳性（`ai/storyboardContractValidator.js`）：`end-start > duration` 没加浮点容差，把「时间轴正好等于 duration」的镜
    误报 `DURATION_MISMATCH`（实测 32/69 镜全是假阳性）。加 0.001s 容差后复检 0 条。
- **检查结果**（`server/generated/check-storyboard-after-extract.mjs`，只读）：69 镜时间计划**全部平台生成**（模型 0 镜），
  逐镜 `shotTimingEvaluation` 0 错误、推导镜长与落库逐镜一致；事件形态 action:execution 63 / dialogue 46 / action:reaction 30 /
  pause 5（无主体空镜与字幕卡）/ hold 1；语义复核逐镜 69/69 pass；契约扫描 0 条 DURATION_MISMATCH，剩余 error 级仅
  `SPACE_EVIDENCE_WEAK` 3 与 `GOAL_REACTION_NOT_ACTED` 4，其余全是 warn。
- **「中文对照」视图已删除（2026-12-26，用户拍板"没用且容易误导"）**：后端 `server/ai/storyboardStageContext.js`
  删掉 `buildSegmentChinesePrompt` 与 `promptZh`/`promptZhError` 字段（连带清掉只被它用的 import，外层 catch 改为 console.warn）；
  前端 `src/components/storyboard/StoryboardPromptPanel.vue` 去掉「中文对照」页签与全部 zh 分支（`promptLang` 状态、
  zh 空态/横幅/按钮）。出片提示词面板现在只有英文（当次提交稿 / 实时编译稿）。**出片提交稿零变化**（同一装配器的英文路径）。
  备份：`server/generated/code-backup-20261226-remove-zh-view/`。验证：后端 `node --check` 通过、`npm run build` 通过；
  接口实测 26 段不再返回 `promptZh`，槽位数据不变（段 566：maxImageRefs 9 / refs 9 / dropped 0）；后端已重启（PID 33420 → 30236）。
- **分镜页「出片提示词」面板已整体删除（2026-12-26，用户拍板）**：删掉 `src/components/storyboard/StoryboardPromptPanel.vue`，
  以及 `StoryboardView.vue` 的全部接线（import / `promptPanelRef` / 两个定位 handler / 模板 / 只被面板用的 `curOkJobs`·`curCurrentJob`·`curViewingJob`）；
  同时清掉三处「在提示词中定位」入口（镜头卡 `<Audio N>` 标签点击、参考图灯箱两个定位按钮、舞台 `seek-prompt-shot` 事件与列表转发）、
  `src/services/api.js` 里只被面板用的 `getVideoJobPrompt` / `previewSegmentVideoPrompt`，工作区网格三栏改两栏（`workbench.css` 两处）。
  备份：`server/generated/code-backup-20261226-remove-prompt-panel/`（8 个文件）。验证：`npm run build` 通过；残留自查 0。
  **遗留已清（第二轮，2026-12-26）**：后端两个路由 `GET /:id/video-jobs/:jobId/prompt` 与
  `POST /:id/segments/:segmentId/video-prompt-preview` 及其专属 `readJobSubmitPrompt` / `previewSegmentEnglishPrompt` /
  `extractPromptFromSubmitRecord`（连带 `serverDir`/`loadSegment`/`compileSegmentCard` 三个只被它们用的 import）；
  「对照剧本」弹窗 `ScriptCompareDialog.vue` + `StoryboardView` 的 import/`currentScriptText`/模板块；
  `src/utils/storyboardWorkbench.js` 只被面板用的 `H3_SIX_KEYS`/`H3_SEC_META`/`splitSixSections`/`findShotStartsInBody`/
  `parseShotBlocks`/`tokenizePromptLine`。备份：`server/generated/code-backup-20261226-remove-dead-leftovers/`（5 个文件）。
  验证：两个后端文件 `node --check` 通过、`npm run build` 通过、后端重启（PID 30236 → 35216，health 200）、
  `storyboard-stage-context` 仍 200、全仓 grep 已无被删路由与函数。`generated/submits/*.json` 提交归档仍在写（审计留痕），只是不再有读取接口。
- **待用户处理**：① 4 镜（2-4 / 3-6 / 3-9 / 4-7）创作机检纠偏未改善（GOAL_REACTION_NOT_ACTED），已保留首稿并落告警，
  按提示在分镜页对这几镜点「重新生成」；② 本集分镜仍是未确认草稿，核对后点「确认当前分镜」。
- **出片引擎图槽更正（2026-12-26，待一次真实出片验证）**：默认视频通道 = `h3Yj → 2109907990638850050`
  （终极篇-文武双全）。用户导出的工作流 api.json 显示 265 节点 `ref_image_0..8` 九槽齐全（图像7/8/9 = LoadImage
  199/200/201），而 `server/engines/h3yj.js` 仍声明 6 槽 → 分镜页 8 段「参考图槽位超上限」是误报。已改
  `imageRefs: 9` + `nodeMap.image6/7/8 → 199/200/201`（与 h3yz 同口径），并更正过期注释；后端已重启
  （PID 15472 → 14236，health 200）。编译侧实测：26 段 `maxImageRefs=9`、仍超槽 0 段。
  **未验证**：云端是否接受 nodeId 199/200/201（v4Video 会按 9 槽补位提交）；旧注释记过 2026-12-08「提交带 199 被拒
  （NODE_INFO_MISMATCH，未建任务）」，那是当时图里没这组节点。若首次出片报 NODE_INFO_MISMATCH（不扣费），
  立即把 h3yj 回滚到 6 槽。
- **保留脚本（易失，`server/generated/`）**：`verify-auto-timing.mjs`（治根单测，0 失败）、`check-storyboard-after-extract.mjs`（提取后只读检查）。
  干跑副本与一次性排查脚本已删。

## 2026-12-26 续接：sixseg（自写六段）出片管线 —— 深度检查 + 根因修复，已完成并上线

- **根因（纠正此前「数据问题 / 未定位写入口」的说法）**：`shared/storyboardTiming.js` 于 2026-12-25 02:42 把镜长推导
  从「逐镜向上取整」改成「毫秒精度」（只改这一行），规则变更前落库的镜仍是取整后的整数 duration、事件不变，没有任何入口
  回头对齐 → `TIMING_PLAN_CONFLICT` → 出片门校验整集 → ep51/ep52 16 段全被拦。改前规则推导 43/43 与库内相等、现行 31/43。
- **契约门修复（已上线）**：新增 `server/storyboard/timingPlanInvariant.js`——启动期幂等对齐不变量：只处理
  「duration === 旧规则取整值」的行，把取整余量并入 `tailHoldSeconds`（与 PUT / 单镜重写 / 计划补丁三处同口径），
  对齐后用出片门同一函数自证才落库；`server/index.js` 在段级不变量后调用，并对对齐过的集跑 `applyContractScan`。
  **后端已重启：PID 32048 → 8248，`/api/health` 200；生产库 12 镜已对齐**（duration/时间轴/台词逐字节未变，其余 31 镜原样）。
  改前备份 `server/generated/code-backup-20261226-rootfix/`：代码 11 个文件 + `affected-shots.json`（12 镜全部列）
  + `all-shots-timing-plans.json` / `all-shots-contract-issues.json`（全库 43 镜两列）。
- **sixseg 自身修复（已上线）**：`ai/ctxirBrief.js` 简报补台词语气/画外/旁白与时间计划（复用 `renderTimingPlan` 的中文渲染
  + 新增 `renderExplicitHoldZh`），秒区间改毫秒精度（ctxir 简报同步受益，同一事实源）；`ai/sixsegPrompt.js` 机检器改结构化解析
  （标题行首锚定且各一次、其前无正文；镜头标记只认行首/句首或带切点后缀；全角标点复用 `CJK_DIRTY_RE`；标签先定义后引用、
  retention 一标签一行、与绑定表对账；summary 任务类型前缀限官方枚举且与实际参考角色一致），`isSixsegReady` 加「支持图片输入」，
  审计留痕记本次输入；`ai/compileShot.js` 单镜路径 sixseg 改为快照未命中才写稿；`ai/doubao.js` 加可选 `auditPrompt`。
- **验证**：`dryroot.mjs` 16/16、`verify2.mjs` 71/71（含 4 份真实模型稿在其出稿引擎的真实绑定下零误杀、16 段 × 4 引擎端到端、
  路由含图片能力开关）、`verify-d.mjs` 5/5、重启后 `postcheck.mjs` 9/9、`npm run build` 0 警告。全程零真实网络。
  builtin 路径代码行未动（diff 只有 sixseg 分支与快照块；D5 显示 builtin 照常走翻译）。
- **用户待办 / 连带后果（均已如实告知）**：① 12 个对齐镜的语义核对证明过期（证明指纹含末尾保持；平台明令人工确认证明
  不得用于自动迁移，不绕）→ 两集在分镜页各点一次「确认当前分镜」即可；② 已有成片的 5 段（544/553/554/555/556）内容指纹翻「过时」，
  需重出后才算最新；③ 段 540 卡的是镜 3-1 一条既有内容冲突（description 写纸卷仍在狗嘴、原文已丢在地上），与本修复无关、未动。
- **更正的旧说法**：返工反馈 `retryNote` 生产里没有生产者（2026-10-04 已下线），sixseg 没透传不是缺口，未加代码；
  `meta.usage` 恒 null 是原设计（token 用量记 ai_calls，不混入 ctxir 对账字段），未改。
- **未做（有意）**：尾部多余说明 / 否定句式 / 字段标签 / 台词英译复述四类词表型、语义型判据不加码；
  画外说话人在绑定表的 appears-in 写法不改；段路径 sixseg 无内容缓存（每次出片新写一份稿，属产品选择）；
  真实出片画质未做 A/B（补语气/时间计划后成片是否更好需用户实测）。
- **保留脚本（易失，`server/generated/sixseg-audit/`）**：`verify2.mjs` / `verify-d.mjs` / `dryroot.mjs` / `postcheck.mjs` /
  `robot.mjs` / `analyze.mjs` / `live/`（真实稿）。重跑前把 `server/data.db` 连 `-wal`/`-shm` 复制成该目录下 `dryrun.db`。

### 上一轮检查结论（保留，其中第 1、2 条与「小项」里的 retryNote / usage 已被上文更正）
- **状态（检查阶段）：只检查测试，未改产品代码、未动生产库。** 验证全在库副本上做，副本与一次性脚本已清理。
  保留（易失，`server/generated/`）：`server/generated/sixseg-audit/`——`verify2.mjs`（机检对抗 + 端到端 + 路由 + 真实稿）、
  `verify-d.mjs`（执行器接线）、`analyze.mjs`（真实数据绑定表/切点表统计）、`robot.mjs`（桩机器人）、
  `live/`（段 541/557/560 的真实写稿稿子）。重跑前先把 `server/data.db` 连 `-wal`/`-shm` 复制成该目录下 `dryrun.db`。
- 已验证通过：改动范围 = 新增 `sixsegPrompt.js` + 两条编译路径各加分流 + 路由白名单/预检跳过 + 前端 4 处小改；
  16 段 × 4 引擎绑定表零失配、切点表全单调、图片顺序字节级一致、43 镜单镜路径走通；
  机检失败重写 1 次/两次不过抛错不回退；执行器按 `params_json.pipeline` 调起写稿；sixseg 预检零 LLM（对照：标准编译 6 次）；
  未配 Key 时置灰 + 400；`npm run build` 通过；真实模型 4 稿（3 稿新写）全部一次过机检。
- 发现：
  1. **【根因见上，已修待重启】ep51/ep52 全部 16 段过不了出片契约门**：12 镜 `duration` 是整数、时间计划内容时长是小数
     且 `tailHoldSeconds=0`，`TIMING_PLAN_CONFLICT`；出片门校验整集，故全被拦。
  2. **简报（复用 `buildIrBrief`）比标准编译少三类输入**：台词语气 `tone`（17 条只有 3 条能在简报里找到）、
     时间计划的镜内阶段时间轴与显式保持（`renderTimingPlan` / `renderExplicitHoldEn` 未被调用）、
     返工反馈 `retryNote`（sixseg 分流没传，标准编译有 `MANDATORY CORRECTION…` 注入）。
  3. **机检器漏放 15 类 / 误杀 1 类**：标题用 `indexOf` 子串匹配（英文前言、尾部说明、markdown 加粗、重复标题都放行）；
     `CJK_RE` 只认汉字（全角逗号/「」漏）；`<Picture N>` 孤儿、`<Subject N>` 未定义、跳号、appears-in 与绑定表不符、
     缺 `<Audio N>` 行、否定句式、字段标签均无检查；正文散文提到 `[Shot N]` 会被当成镜头块误拦。
     现用 gemini-3.8-flash 不触发这些，换模型才会暴露。
  4. `isSixsegReady()` 只看 Key，不看 `vision`：文本模型标了「不支持图片」仍可选并建任务。
  5. 单镜路径写稿在快照查找之前：快照命中仍调 1 次模型后用旧稿覆盖；写稿失败时即使有快照也任务失败（当前库全走段路径，未触发）。
  6. 画外说话人在绑定表里是 `appears in [Shot N]`（段 560 姜莱）；真实模型自行写成 `weak_reference` + off-screen 化解。
  7. 小项：`ai_calls.prompt` 留痕 4000 字符全是系统提示词，看不到绑定表/简报；重试分支注释称「不重复发送省 token」与实际不符；
     `meta.usage` 恒 null；段路径无缓存每次重出都是新稿、单镜路径用快照，两条路径重出语义不一致；
     分镜页「英文提示词预览」不看管线选择。
- 下一步：等用户拍板修哪些；修生产库的 12 镜时间计划需明确授权。

> **22:44 补充**：第三轮复检发现的 3 个小毛病（弹窗未保存草稿跳转丢失、`locateTag` 慢归档跨段竞态、改用时间计划双发 `timing-preview`）已按最小修法修完并全量回归通过（专项 8/8 + 全量 34/34 + 上轮 15/15 = 57 项断言全 PASS）。备份：`server/generated/code-backup-20261225-sb-round3-fixes/`。仅改前端，用户按 F5 刷新即可。


> **约 22:32 更新**：深查复检发现的 5 个问题（确认框/toast 层级、标签定位误触实时编译、非计划镜转计划死胡同、连播幂等、位置引用入口）与 3 个边角隐患已全部修复并通过 15 项纯真实 UI 断言回归（`verify-deep-fixes.mjs`）。本轮改前备份：`server/generated/code-backup-20261225-sb-deep-fixes/`（含 `DialogHost.vue`）。本轮只改前端，后端无需重启；用户已打开的旧浏览器标签需按 F5 刷新加载新组件。


## 状态：已全部完成并验证通过，无进行中断点
- 方案：`server/generated/storyboard-redesign/REFACTOR-PLAN.md`（§10 用户拍板 4 项结论全部执行）。
- 改前备份：`server/generated/code-backup-20261225-storyboard-redesign/`（含被删除的 `src/components/ShotRow.vue` 原版）。
- 已上线入口：生产 `http://127.0.0.1:5173/storyboard`（后端已由 start.js 自动拉起最新子进程，`/api/health` 200）。

## 已交付内容
- 后端：`compileSegment.js` 抽取 `collectSegmentReferences` / `buildSegmentAudioRefs`（14 段产物与原版逐字节一致）；`compileShot.js` 导出 `computeRefSlotNumbers`；新增 `storyboardStageContext.js` 与 4 个只读端点（`storyboard-stage-context`、`storyboard-video-jobs` 含 `fileExists`、`video-jobs/:jobId/prompt`、`segments/:id/video-prompt-preview`）；`scan-contract` 明细带 `shotId`；`/video/engines` 下发 `capabilities`。
- 前端：重写 `src/views/StoryboardView.vue` 为 `.sb-workbench` 三栏骨架；新增 `src/components/storyboard/` 全套组件与作用域 `workbench.css`；重写 `src/components/ShotTimingDialog.vue` 为人话版（`timing-preview` 权威秒数 + 高级折叠全字段）；`store.refreshStoryboardShots` 同步 `storyboardConfirmed`/`storyboardRev`，`confirmStoryboard` 透出 `e.data` 供 422 明细定位；`VideoView.vue` 支持 `?segmentId=` 定位（`data-segment-id` + 滚动高亮）。
- 按拍板：删除 `ShotRow.vue`（已备份）及拆/合/移/组合核对、站位图、批量分镜图/故事板图/剧情分镜格/线稿卡/文字预演在本页的入口（组件文件均留盘）；分镜页去出片按钮，提供「去短片页出片/重出 →」（未确认先确认再跳 `/video?segmentId=`）。
- 验证：`npm run build` 0 警告；干跑副本写库与 UI 33+ 项全过；生产只读 1524×690 镜头滚动区 306px（≥290）、1440×900 与 1920×1080 无横向溢出、9:16 竖屏画布 0.561、0 JS 异常、0 非预期 API 4xx/5xx、生产库零测试污染。脚本在 `server/generated/storyboard-redesign/`（`verify-step1.mjs` / `e2e-storyboard.mjs`，生成目录易失）。

---


## 2026-12-21 续接：seg539（ep51 场1-2，镜 2317）成片"厕所门大开露出马桶"排查

- 根因已实证（两次出片对照）：**场景参考图把门画开，模型照图画**。文字层（分镜/调度卡/英文提示词）全写"门只留竖直窄缝"，但 14:54 那条用的是旧母版 `asset-scene-303-1796555008504.png`（门开 60–70°）；用户 17:26 重出母版后（新图门仍半开、可见瓷砖，非窄缝），同时生成的九宫格 `scene-303-ninegrid-1797845213998.png` 9 格里 7 格门大开，编译把它当第 2 张场景图一起喂给模型（scene-grid，声明为"同空间其他视角"）→ 18:25 验证片 `shot_seg-539_v4_1797848686464.mp4` 门开得更大、马桶全露。**仅重出图不能治本。**
- 编译层场景参考只写"establishes fixed geometry, layout, and appearance"，无"门/窗等活动物状态以镜头文字为准、不照图"的覆盖声明（角色/道具有 stateClause，场景没有）；`scenes.summary_en` 里的"leaves a vertical gap"不进提示词。
- 本次唯一代码改动：`server/ai/rules/rule-registry.json` `promptBudgets.retentionAnalysis.max` 120 → 160（retention 段全是代码模板句，挂九宫格后多一句 27 词的固定说明 → 146 词被 120 硬闸拦；上限无外部出处）。后端已重启（PID 29684 → 16744，health 200）。
- 云端并发：RunningHub 账号 `currentTaskCounts=3` 时提交会被"api queue limit reached"秒拒（未扣费），本地无运行中任务，是同 Key 下别的提交占槽；自动重试第 3 次被接收。
- **更正（用户追问后逐条核实 ai_calls / scene_analysis）**：门被画开不是出图模型跑偏，是提示词要求它这么画。母版出图提示词由 `scene_analysis` 锚点拼入：「【本场必须可见的要素】…门缝里的浅米色瓷砖」(权重 1.35)、「【同空间共有环境】光照｜…马桶、洗手台…受光明亮」(组级，家中组两场共用)、「【空间关系硬事实】站在门外客厅可透过门缝看见厕所内的浅米色瓷砖墙面」；九宫格用通用 9 机位矩阵（`sceneCameraMatrix.js`：①进门视角=从门/入口向内看、④门框反打=从空间内部回看入口），对"关着门的厕所门口"场景天然要求透过门看进去。锚点由 `sceneAnchors.js analyzeWithLlm` 按"描述里明文写了且必须看得见就列 elements"的规则生成，规则没有区分「固定结构」与「门窗开合/透过开口看到的另一空间」这类镜头状态。场景 303 的 summary 本身也带"从门缝里能看见厕所内浅米色瓷砖墙面的一小条"（剧本原文只写"从门缝挤进厕所"，这句是提取时的发挥）。
- 治本分层（待用户拍板）：① 通用规则：`sceneAnchors.js` 分析提示词加"门窗开合状态、透过开口看到的另一空间内容不进 elements/relations；组级光照受光对象只写同组各视角共有的结构"（代码侧，通用不写死）；② 通用防线：`compileShot.js` 场景参考行加无条件"门窗等可开合物状态只来自镜头文字"；③ 本场数据：改 scenes.summary/scene_analysis 303（门关闭只留窄缝、不可见内部、去掉"门缝里瓷砖"与组级光照里的马桶）→ 重出母版；九宫格对"关门是剧情要素"的场景是否仍作为第 2 张场景图喂出片，需用户定（可先仅用母版验证）；④ 同 seed 出片验证。
- 其他遗留：seg541（镜 3-7 末帧 26 词 > 25）未重试；翻译通道 glm-5.4 不稳定（专名映射后仍含中文 / 输出预算耗尽），干跑编译两次均卡翻译层；`server/generated/_wb_frames/f_4.png`（验证片 4s 帧，证据）与 `_wb_verify_goal_budget.mjs`（12-20 残留脚本）未清理。

## 2026-12-20 续接：机检重复告警收口

## 主线：治本修出片管线（用户核心诉求：镜 2317 / ep51 能稳定出片；提示词精准不冗长；规则不写死、不自相矛盾）

## 2026-12-20 续接：机检重复告警收口

- `server/ai/quantGuardrails.js`：技巧型转场原先有三重判定（同场相邻、全集 ≤3、闪黑 ≤1），与 `storyboardContractValidator.js` G2 的段内连用、全集 ≤3 重叠；且量化护栏按“场”判连用、G2 按“段”判，同一违规会重复或误报。
- 已删量化护栏里的“同场相邻”和“全集 ≤3”，这两类统一由 G2 报 `QG_TRANSITION_TECHNIQUE_QUOTA`；量化护栏只保留 G2 没有的闪黑 ≤1 次，代码名仍为 `QG_TECH_TRANSITION_QUOTA`。
- 用干跑副本里的真实 ep51 镜头行验证（仅内存替换 transition_in，不写库）：同场跨段相邻不报；同段 2 处只报 G2 一条；全集 4 处只报 G2 一条；2 次闪黑仍报量化护栏一条。`node --check`、`npm run build` 通过。
- 后端已重启：旧 PID 30004 → 新 PID 30308，`/api/health` 200。调查脚本与干跑副本已清理。

### 本轮已完成
1. **出片稿去重（切点状态承接句）** — `server/ai/compileShot.js`
   - 原来每镜切点后重复 4 次的 122 字符说明句，改为段首护栏块只声明 1 次（`segGuards.carriedState`）。
   - 单镜路径（无 __segGuards）保留原完整句；非切点「The opening frame … must show exactly:」原样。
   - `server/ai/promptCompilerVersion.js` 版本号 → `2026-12-19-segment-level-carried-state-rule`（旧快照/看片依赖失效）。
   - 验证（只读直连 compileSegmentCard，纯翻译不出片）：2317 21080→20584 字符（含重译自然波动，结构净省约 304 字符），旧句 4→0 次、新句 0→1 次；2312=17612、2322=14997 编译通过。镜头数/标签/表演意图行未变。
2. **规则编号对不上：清理用户可见告警里的「幽灵编号」** — `quantGuardrails.js` / `storyboardContractValidator.js` / `styleLockChecks.js`
   - 事实：快照 md 精编时删掉了原套装「机检码」（C25c/C20k/A2…）；代码注释与告警文案仍在引用 → 快照查无此号（quantGuardrails 注释引 56 个码，49 个查无；其中 A2/A4/A6/E10/E12 在 decision-rules 是同形不同义的情境 ID）。
   - 处理：30 条用户可见告警（QG 20 + validator 6 + styleLock 4）里的死编号 → 能对上快照章节的改写成快照片段名（分镜规则·2.4 / 4.6 第3步 / 2.3 第4条 / 十六衔接约束 30°规则·景别跳跃规则 / 打戏规则·4.5 特效尺度四件套·动词属性铁律·收束四协议 / 台词规则·3.4·6.4 / 视觉质感规则·1.1·二·三）；对不上的直接删码保留白话说明。已逐条核对引用的章节标题确在快照 md 中。
   - quantGuardrails 头部清单：写「覆盖（21 项）」实际代码发 82 个 QG_*；补 10 条漏列、删 2 条已退役（ERA_ANACHRONISM / EMOTION_TONE_NO_OUTLET）、加编号口径说明；现头部 82 条 = 代码实发 82 条（0 漏 0 余）。
   - 验证：node --check 三文件通过；import 两个模块正常；quantGuardrailWarnings 空输入=0 警告。
3. 未改：规则快照 md / manifest（无改动，无需 rehash）。

### 19:42 追加（用户「就先改吧」后）
- 已改：6 处告警文案「重翻本镜英文」→「重新出片」（`h3PromptTranslator.js` ×4、`compileShot.js` ×2）；`config.js:31` 注释更正旧快照不可回退。备份 `server/generated/code-backup-20261219-alert-wording/`。后端已重启（PID 30004，health 200）。
- 未改（待用户决定）：全局负面块「no magic aura or energy effects」（`compileShot.js:3676` / `config.js:494`）与 `combat-xuanhuan-rules.md` 第五节矛盾；可用题材信号只有启发式词表 `sceneCombatStyle`，误摘有风险，需玄幻戏实测。
- 复核结论（只读实证，详见 `.workbuddy/memory/2026-12-19.md`）：「手」误拦已于 12-18 降为仅告警；出片稿 2 万字符是整段合计、单条有 7000 上限裁剪，不构成问题。

### 待处理 / 下一步（不要跑偏）
- 后端 3000 端口当时未监听（health 拒绝连接）；以上改动需用户正常启动/重启后端才生效。
- 出片稿还长（2317 约 2.06 万字符 / 3491 词）：剩余重复是语义级（如「Physical state context at …」与 description 开场句近乎重复、情绪句/表演意图句），删改需真实出片 A/B，无实测结论前不动。
- 旧快照 `server/ai/rules/xiaomo-film-studio/`（4 md，编号空间与 manju-laoli 重叠但含义不同）仍在；config 注释说可当回退，实际 loadSkillRules 会因缺 7 份文件直接抛错——是否删除/归档待用户拍板。
- 机检里 100+ 处注释仍引原套装机检码（仅注释，不影响运行）；未全量改写。

### 环境
- 工作目录 D:\AI短剧开发平台（非 git 仓库，无版本回退）；无 lint/单测；临时脚本放 server/generated/ 用完即删。
