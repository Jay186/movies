# 项目长期记忆

## 技术查证纪律（2026-11-25 教训，来源：节奏评估翻车两轮）

评估外部模型/API 能力边界时，分四级标注证据，级别不同的信息不得混在同一句结论里：

1. **官方文档原文**（A 级）：实查后才能写成事实，注明查证日期。
2. **仓库代码**（C 级）：`path:line` 可核，是"平台现状"，不是"能力边界"。
3. **仓库注释/他人转述的官方说法**（B 级）：只能当线索，写结论时必须标"转述，未亲验"。AGENTS §5 的靶子正是这种——注释里写着"官方 4-15s"不等于官方真的如此。
4. **待实测**：模型对参数/切点的实际执行行为（如亚秒切点执行率）不能从任何文档推出，只能 A/B。

高危表述模式（本项目实测踩过的坑）：
- 把「平台配置默认值」说成「官方限制」（cutMin 2s 实为平台自造，env 可降 1）。
- 把「仓库注释声称的官方口径」说成「官方硬边界」（未实查前）。
- 用静态代码阅读给「模型行为」下「不可达/可达」结论。
- 把 subagent 探索报告当一手证据直接转述给用户——关键论断必须自己读 `path:line` 复核。
- 残留扫描只 grep 取整函数（`Math.round` 等）会漏 `isInteger`/`typeof` 类检查——按「字段名」全量过一遍。
- 用手搓的理想形状（自造 `segments` 结构）做验证会得出相反结论——必须按真实调用点的形状跑真实函数。

正确流程：先分清「官方能力 / 平台实现 / 数据存量」三层 → 官方层实查文档 → 平台层读代码 → 行为层留 A/B 实测 → 结论按证据级别分层表述。

## 分镜提取失败排查（2026-11-26，ep48 实证）

- 「重试通过」≠ 概率性问题。先查失败原始输出：`server/generated/storyboard-plan-raw-<ts>.txt`（每次失败尝试一份），用真实校验函数逐份回放再下结论。
- 计划层三类确定性机检：连三镜（`doubao.js:1948`）、反应接收者无主体事件（`doubao.js:2083`）、causeSpan 非逐字（`actionIntent.js:92`）。计划层校验重试轮数已于 12-22 由 2 改 3（`doubao.js:2095`，ep52 两轮实证差一口气；配套：每轮失败都刷新 lastPlanFailure，第 3 轮拿最新失败诊断而非第 1 轮旧数据）。
- 平台侧问题（ep48 实证）：① 告警知悉抑制曾把自动处置（#previous-run/#regen/#stale-*）当用户知悉 → 已修（11-26，只认 #manual，`alerts.js:250-258`）；② 计划层报错曾把单方案多条诊断拼成「备选拍法」→ 已修（11-26，按候选分组，`doubao.js:2059-2064/2157-2162`；`candidateErrors` 扁平数组供修复提示词用，勿改形状）；③ 因果诊断曾把转述报成「诱因尚未发生」→ 文案已修（11-26，`actionIntent.js:96-103` + `contractUserView.js:71`），判据本身未动；④ 未修：反应/因果判据只对「反应{…}」形态 goal 生效，非四段 goal 绕过（计划层只查 goal 非空）。
- 未修、待 A/B：连三镜诊断合并 + 硬约束补行；计划层拦非四段 goal（产品取舍）。尝试轮数 2→3 已于 12-22 落地（用户 12-22 授权「你定」）。其余仍按 11-26 决定保留。
- 协作方式（2026-11-26 用户反馈「看不懂」「跑偏了」）：只被要求查根因时不要擅自改代码/重启服务——先问；回答用大白话，问什么答什么，不加未问的选项与分析。
- 协作方式补充（2026-12-06，用户四次说「没看懂」「跑偏了」）：① 「用 workbuddy 生成分镜」= 走系统管线、模型由我顶；管线失败时**不要绕过管线手工补库**（会跳过平台加工步骤造出新缺陷，ep51 实证），如实报失败并修根因。② 别把「脚本能否全自动」当核心，别建议充值。③ 报问题只报真问题：量化警告（`QG_*`/`R*`）有已知误报面（如情绪判据只读 description 不读 actionNote），抽查判据后再报；资产层/创作选择不算分镜问题。
- 段首镜开场态 bug 已修（2026-12-06）：`videoSemantics.markOffscreenStateEntries` + `doubao.js:1465`。未入画角色条目标「（画面外）」而非删除；不拆开重拼（切分符含 `.` 会改写小数）。回归脚本 `generated/wb-bridge/fix-head-state.mjs`（易失）。
- 回放方法：`db.js` 导入不开库（`initDB()` 才开），回放一律 `DB_PATH` 指向 `generated/` 下副本（连 wal/shm），验完删。计划层拒绝路径可零成本驱动：`globalThis.fetch` 打桩返回真实失败计划原文（`chatCompletion` 走全局 fetch），按 `routes/generate-script.js:705-753` 的入参形状调真实 `generateStoryboard`；会落盘 `storyboard-plan-raw-*.txt`，验完只删自己产生的那几份。

## 出片引擎扩展：media_state 型工作流（2026-11-26，h3chunk）

- 引擎发现器：`server/engines/<name>.js` 一套一文件，`index.js` 启动自动注册；前端下拉与「AI 模型配置」工作流键都跟随后端清单，**新增引擎零前端改动**。当前 4 套：h3v4（默认）/ h3dual / h3yz / h3chunk（二采高清）。
- 两种接法不可混用：槽位式（`image0/audio0` + LoadImage 节点，用 `assignSlots`）vs **列表式**（h3chunk：素材与提示词全塞进节点 1644 的 `media_state` JSON 一项）。
- 通用层新增两个可复用能力：① `buildValues` 入参 `realImageCount` / `realAudioCount`（真实素材数，区别于补位后数组）；② `nodeMap.outputNodeId` + `runninghub.js` 的 `orderByPreferredNode()`（一张图多个 save_output 时按节点挑产物，主轮询与打捞/自愈/备用兜底共用）。
- 该图的一手契约与坑（slot≥4、提示词走 `kind:"string"`、size2 无消费者、turbo 不可归零、成片面积 ×2.25）见 `.workbuddy/memory/2026-11-26.md` 的 18:15 节，改这套图前必读。

## 管线改动纪律（2026-12-09，ep51 分镜治根实证）

- **项目没有 git**：改代码前先把原文件拷到 `server/generated/code-backup-<日期>-<事由>/`（保留相对路径），这是唯一回退依据；`generated/` 易失，交付时告知用户。
- **查「提示词里有没有某条规则」不能只按字段名 grep**：计划层/创作层的系统提示词整段注入规则正文（`taskRules.plan`、`creativeWritingRules()`），枚举条文不含字段名。要拦真实请求看原文（`generated/wb-bridge/req-*.json` 有历史样本），或进程内打桩 `globalThis.fetch` 调真实函数。
- **加机检前先读 `quantGuardrails.js` 头部的检查清单**（60+ 个 `QG_*` 码）：ep51 一轮里先后误判「没有连排检查」（实有 `QG_FIXED_STREAK`，只是限段内/固定/≥4 镜）和「可以往画面描述写厘米级限位」（`QG_MICRO_PARAM` 会拦）。新码不在 `CREATIVE_REPAIRABLE_CODES`（`doubao.js`）里就不会触发创作层纠偏重试。
- **运镜口径**：规则枚举里「摇镜/缓慢推拉/横移/竖移/升降/俯仰」不带方向，出片引擎必须带方向。单一事实源 `server/ai/cameraMovement.js`（计划层提示词 + `QG_CAMERA_MOVEMENT_DIRECTIONLESS` 共用）；翻译表 `CAMERA_MAP` 的精确键不受键顺序影响，子串兜底按键长降序。
- **创作层字段清单单一事实源** `CREATIVE_TEXT_FIELDS`（`doubao.js`）：增删创作层输出字段只改它，锁定纪律与 5 条重试注记自动跟随；合并入口 `mergeCreativeFields`（主生成与单镜重生成共用）。
- **进程内重放做法**（不启第二个服务实例）见 `.workbuddy/memory/2026-12-09.md`「可复用方法」；库行排序按 `start_time, id`。**`DB_PATH` 必须在 import 任何平台模块之前设好**——`config.js` 只在加载时读一次，设晚了 `initDB()` 会直接打开正式库（12-09 差点踩中）。
- **给镜加新字段时，除了三条生产路径还要 grep「只读首镜」的消费方**（`shots[0].xxx`）：`ctxirBrief.soundSection` 原只读首镜音效，字段恒空时无差别，一旦开始逐镜产出就会丢后面的镜。
- **单镜保存接口 `PUT /episodes/:id/shots/:shotId` 有两步写入**：主 UPDATE（`sound_effects` 等只认下划线键）+ 其后的 `applyShotMetadataUpdate → buildStructuralFieldsForInput`（按 `STORYBOARD_FIELD_MAP` 别名表写 `human_voice` 等）。读这个接口要读到函数末尾；「某字段存不进去」必须先用真实处理函数在库副本上实测再下结论（12-09 误判过人声）。音效界面栏已于 12-09 补上（`ShotRow.vue`，发送 `sound_effects`）。
- **用副本环境做真实界面测试**的步骤与防扣费措施见 `.workbuddy/memory/2026-12-09.md`（清密钥 + 未结束任务置失败后再启动；后台任务约 10 分钟被结束）。
- **「测试分镜功能」必须真实跑一遍生成管线**（12-09 用户指出「胡编乱造」后的定论）：代写模型回答只算管线连通性检查，汇报时必须写明是哪一种。真实跑法：`server/generated/realtest/run.mjs`（易失，可重建，方法见 12-09 日志）在库副本上调用真实路由函数，模型请求由会话逐条应答并缓存。
- **开场状态继承**：非段首镜继承上镜收尾画面，再由 `ai/worldStateCarry.js` 的 `completeCarriedState` 补全本镜入画、但上镜画面里没有的角色（同场更早镜头 → 本段调度卡）。`lockedWorldStateIn` 有三条调用路径（主生成 / 单镜重生成 / 文件导入），改它必须三处同改并各跑一遍真实路径。

## 分镜页三栏工作台（2026-12-25 已正式上线，替代旧 ShotRow 平铺页）
- **旧 `src/components/ShotRow.vue` 已删除**（原版备份在 `server/generated/code-backup-20261225-storyboard-redesign/`，原型 v14 与方案 `REFACTOR-PLAN.md` 同在 `server/generated/storyboard-redesign/`）。`StoryboardView.vue` 现为 `.sb-workbench` 三栏编排层，业务组件全在 `src/components/storyboard/`；`ShotTimingDialog.vue` 已重写为人话版（props/emits 契约不变，秒数走 `timing-preview`）。历史日志里提到的「ShotRow 某按钮/某逻辑」请对照新组件查，不要去找已删文件。
- **参考包槽位单一事实源**：后端 `compileSegment.js` 的 `collectSegmentReferences` + `buildSegmentAudioRefs` 与 `compileShot.js` 的 `computeRefSlotNumbers` 同时供出片编译 `compileSegmentCard` 和只读接口 `GET /api/episodes/:id/storyboard-stage-context`（`server/ai/storyboardStageContext.js`）使用，UI 角标 P/Subject 号与真实提交稿不可能漂移。改槽位收集逻辑只改共享函数，勿在前端重写第二份。
- **分镜页边界（用户 12-25 拍板）**：分镜页去出片按钮（空态/过时处跳 `/video?segmentId=`，短片页已支持定位高亮）、无拆/合/移/组合核对入口、无站位图列与批量站位图、无批量分镜图/故事板图/剧情分镜格/线稿卡/文字预演入口（对应组件与后端接口保留未删）。「更多」仅 3 项：重新提取、导入、清空。所有编辑弹窗「保存即落库」，不做原型式顶部再点保存。
- **只读数据端点（勿恢复写库副作用）**：`storyboard-stage-context`、`storyboard-video-jobs`、`video-jobs/:jobId/prompt` 必须保持零 LLM；`video-prompt-preview` 只在用户显式点击「生成实时编译预览」时调（现场翻译会烧文本模型 token），且必须包 `withReadOnlyCompile` 防写 `system_alerts`。
- **右侧英文不会自动重编**：中文对照稿随保存实时重算；英文「当次提交稿」是出片时 `submits` 归档（不可变），看当前稿英文必须走「实时编译稿」按钮——文案里严禁再写「保存后自动重编英文」。
