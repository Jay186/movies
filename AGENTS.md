# AGENTS.md

> 给 AI 编码代理的项目指令。核心：**先理解再改；不确定才查官方；不编造；不硬编码；少改、可验证。**
> 本文件只写「不读代码就会踩坑」的纪律。通用编码规范从简。

## 0. 项目定位

- 面向 **C 端用户** 的 AI 短剧创作平台，单机使用，非多人 SaaS。
- 内容是 **数据驱动、可替换** 的：换任何剧本、剧集、角色、分镜，系统都应照常运行。
  **禁止针对某一部具体剧本写死逻辑。**
- 主链路：剧本 → 画风 → 资产提取 → 分镜 → 出片。改动前先确认落在哪一环。

## 1. 技术栈与命令

- 前端：Vue 3 + Vite + Pinia + Vue Router + Tailwind；文档/表格解析用 mammoth、xlsx。
- 后端：`server/`（Express + better-sqlite3），环境变量在 `server/.env`（不提交）。
- 全项目 ESM（`"type": "module"`）：统一 `import` / `export`，不用 `require`。

```text
前端开发  npm run dev        构建  npm run build      预览  npm run preview
后端启动  npm start          后端开发  cd server && npm run dev（--watch）
```

- 服务端口默认 `3000`（`server/config.js`，可被 `PORT` 覆盖）。
- 数据库默认 `server/data.db`（可被 `DB_PATH` 覆盖），库内时间一律 **UTC**，读库展示时 +8。
- **无 lint 配置、无单元测试文件**（`server/test/` 不存在）。`npm test` 形同虚设，不要依赖，也不要临时引入测试框架。
- `server/package.json` 的 `verify:*` 脚本指向 `server/generated/` 下文件。**该目录是生成物、可能被清空**；
  脚本不存在时先重建或改用临时验证脚本，不要假装跑过。

## 2. 核心原则

- 先读相关代码和项目结构，再动手。
- 优先复用现有实现，不重复造轮子。新增同功能模块前，先全库 grep 确认没有第二份。
- 发现代码确实有错误就修，不得为「保持原样」保留错误。
- 不改变无关功能、架构或技术栈。

**优先级**：用户明确要求 > 项目现有约定 > 本规范 > AI 自行推断。冲突时取更高优先级；无法确定先确认，不要猜。

## 3. 改动前 / 改动中 / 需先说明

- **改动前**先确认：相关文件、当前实现、数据流 / 调用关系、影响范围。
- **改动中**：只改完成任务所需内容，保持现有代码风格；不顺手优化相邻代码、不重构没坏的部分、不擅自删除已有功能。
- **需先说明**（给出：改什么 / 为什么 / 影响）：
  - 核心架构变化、数据库结构变化、删除功能
  - 更换技术方案、引入重要依赖（依赖 / 版本 / 用途 / 影响）
  - 大范围或影响多模块的改动
- 普通小修改无需解释，直接改并验证；定位到根因后连续执行到验证通过，不要中途停下等确认。

## 4. 禁止硬编码

**业务侧**不得写死：项目名、用户名、角色名、剧集名、文件名、固定业务 ID、特定业务路径、特定业务类型分支。
→ 改用 **配置 / 枚举 / 映射 / 策略 / 数据驱动**。
→ 新增同类业务（如换一个剧本）时，只增加数据或配置，不修改主流程。

**环境侧**不得硬编码：API 地址、端口、模型名称、密钥、文件路径、超时时间、环境参数。
→ 放 `server/.env` / 环境变量 / `server/config.js`。

**C 端特有加一条**：判定词表既不能写死在代码里，也不能只搬到 `.env`——用户进不去服务器。
需要用户可调整的判断依据，应做成**结构化字段（数据）**，而不是从文本反推。

## 5. 技术信息必须查证

涉及 API / SDK、AI 模型能力与参数限制、框架 / 库功能、版本差异、官方配置或接口格式，
**且无法通过阅读本仓库代码 / 依赖确认时**，必须先查官方：

```text
官方文档 → 官方 GitHub → 官方技术资料 → 其他可靠资料
```

禁止：猜测 API、编造参数、虚构功能、把未经验证的信息当成事实。

> 边界：能从本仓库源码、`package.json`、依赖包内文档确认的，直接读代码即可，无需联网。
> 本条的靶子是「不确定却凭印象编」，不是「禁止读代码」。

## 6. 安全与数据

- 禁止输出或提交：API Key、Token、密码、`.env` 敏感内容、数据库敏感信息、用户隐私。
- 未经明确授权，不执行：删除数据库、修改生产数据、批量删除文件、覆盖重要文件等不可逆操作。
- 改库结构走 `server/schema.sql` + `server/db.js` 迁移数组，**不手改线上库**。
- 鉴权：`/api` 在设置 `API_TOKEN` 后要求请求头 `x-api-token`；本地未设置则无鉴权，属预期。
- 需要动生产库验证时，一律走干跑副本，见 §10。

## 7. 文件与生成物

- 未经要求，不创建无意义文件：README、总结文档、临时说明、随手笔记、调试残留。
- 生成物统一放 **`server/generated/`**（被 `.gitignore` 覆盖，不入库）；目录不存在就先创建。
- 项目根目录不新建 `generated/`；不污染 `src/`、`server/`、`public/` 及项目根目录。
- 中间产物、临时脚本用完即清理。
- **生成物不入库 = 可能随时被清空**。需要长期保留的验证脚本或方案文档，
  要么提交到仓库内合适位置，要么在交付时明确告知用户其易失性。

## 8. 代码质量

- 保持：简洁、清晰、可维护、可扩展、职责明确。
- 避免：重复代码、超长函数、魔法数字、隐藏业务逻辑、特殊业务判断、一次性临时代码。
- 重复逻辑优先抽取为：函数 / 组件 / Service / 工具 / 配置 / 策略。
- 依赖优先用项目已有依赖；新增/升级重要依赖须先说明。
- 未经要求不换框架、不换技术栈、不重写架构。
- 超 3000 行的模块（`compileShot.js` / `doubao.js` / `episodes.js`）只做局部改动；
  **没有对抗测试网之前不做拆分重构**。

## 9. 验证与完成标准

- 按影响范围验证：`npm run build` 通过 + 关键功能手动验证。
- 发现问题：定位 → 修复 → 重新验证。**禁止用删测试、改测试结果、绕过错误、屏蔽报错来「通过验证」。**
- 完成标准：改动全部落地 + 相关验证通过 + 无遗留项。工具输出出现 done / complete / 成功等字样不算完成。
- 中断前存断点：进度写入 `.codex/resume.md`（已完成 / 改一半 / 待处理 / 下一步），新会话先读它再继续。
- 输出：不写与任务无关的长篇总结。

## 10. 项目特有纪律（最容易翻车）

### 改字段：读写两侧 + 全部生产路径

- 分镜契约有 **三条生产路径**，改契约必须分别核：
  主生成 `generateStoryboard`（`skillContract.js`）、从文件生成 `generateStoryboardFromFile`、
  单镜重生成 `regenerateShot`（后两者在 `doubao.js` 内联）。只改其中两条 = 主力路径没改。
- 字段变更要同时核：契约 → 校验器 → `db.js` 迁移 + 路由字段白名单 → 提示词内联骨架 → 编译期消费。
- **读写两侧都查**：只修写入不修读取，UI 看不见且一次保存就抹空。
- 单镜 PUT 端点有独立 body 白名单与 UPDATE 列，与整本保存不是同一处。
- 逐层转发函数（`makeRef` / `pushRef` 等）漏传一个参数，字段就永远到不了提示词——其它层全对也静默失效。
- 拦截清单里的字段必须先在 SELECT 里取全。兜底存在但取不到值，比没写更危险。
- 机位合法枚举 = **正面 / 侧45度 / 侧面 / 正侧 / 背面 / 过肩 / 主观 / 俯拍 / 仰拍**（共 9 档，以 `doubao.js` 的 `CAMERA_ANGLE_VALUES` 为唯一事实源）。
  生成提示词默认引导 5 档（正面/侧45度/侧面/过肩/主观），落库归一接受上述 9 档；两层差异是现状，不要再按旧的 5 档口径去改代码。

### 规则快照

- 规则唯一事实源：`server/ai/rules/manju-laoli/`（11 份 md + `manifest.json` 版本与 sha256）。
- **不要改 `~/.workbuddy/skills/manju-laoli/`**（用户自维护包），规则改动只落工程内快照。
- `skillRules.js` 按 sha256 硬校验，改动快照后必须同步更新 manifest，否则启动/生成直接失败。
- 用 `SKILL_RULES_PATH` 指向无 manifest 的目录可跳过指纹校验，供本地试新版。

### 出片英文（中英双轨已于 2026-11-22 退役）

- **英文出片稿在编译期现场翻译，不落任何镜级英文列**：`shotEnglish.translateShotForCompile`
  （translateShotFields + 三道出口闸 + 名映射清洗，纯内存）由 compileShot/compileSegment 注入。
  首尾状态英文优先用结构化状态的确定性渲染视图（`stateViewsForShot` 预置，与 final_frame 同源）。
- 分镜期/保存期**不做任何英文翻译**（无 `_en` 写入、无指纹、无同步任务、无 422 英文门、无「待更新」横幅）；
  中文源变化天然反映在下一次编译的翻译输入里。**不要再恢复列、指纹或同步机制。**
- 翻译器内容键缓存（`h3PromptTranslator` 的 `translationCache`，进程内 Map）保证同内容重编译零 LLM；
  站位/段级声音转写在 `shotEnglish` 侧有同款内存缓存。重启即清零属预期。
- LLM 翻译硬失败 → 编译报错可重试；专名丢失 → 降级放行 + `translate` 告警。**不要给降级产物静默出片加缓存。**
- 镜级英文 DB 列（`description_en` 等）与 `segments.compiled_prompt`/`video_semantics_*` 仍是惰性死列，
  **没有读写方**：不要新写、不要新读，也不要在字段白名单/SELECT/回退清单里加回它们。
- 资产级英文（characters/props/scenes/style_presets 的 `name_en` / `description_en` 等）是**另一套独立体系**，
  出片提示词直接消费，照常维护——与镜级英文列退役无关，不要混淆。
- 英文清洗覆盖「中文直写」与「英文(中文名)注脚」两种形态的纪律仍然有效：判 CJK 前先剥已声明资产名
  （`stripCjkParentheticals` 专管注脚形态）。

### 规划：H3-Context-IR 接入（2026-11-22 用户定方向；2026-11-24 双轨开关已实施，待真实 A/B 后退役翻译体系）

- **终态**：平台不再自己产出英文提示词散文。H3-Context-IR（模型端能力）对文本/图片/音频/视频
  多模态上下文做深度理解与复杂逻辑推理，转换为结构化表达，在保持用户原始意图的前提下丰富语义细节。
  删除镜级英文双轨体系就是为这条路清场——旧的「翻译式英文」与它互为事实源。
- **平台职责转向「喂准上下文」**：结构化状态（initial/final_state_json）、资产清单+参考图+音色槽、
  机位/时轴/末帧锚等约束作为上下文输入；理解与语义丰富交给模型端。
- **退役清单**（Context-IR 接入验证通过后整体撤）：编译期逐字段翻译（`translateShotFields` 及其
  缓存/分片/守恒机制）、三道出口闸、段级站位/声景内存转写、英文缺口类告警。
  `stateViewsForShot` 确定性渲染保留（仅存量数据兼容）；结构化状态不再由创作期产出——
  Context-IR 若需结构化素材，由出片期从中文文本（创作层唯一事实源）确定性派生，
  不让 AI 手填第二份记录（2026-11-22 减法定案：一个事实一份记录，机器视图编译期派生）。
  **已先行删除**（2026-11-22）：T8 promptEnhancer 平台侧提示词增强（`promptEnhancer.js`、
  `T8_ENHANCE` 开关、出片 `enhance` 参数——语义丰富职责归 Context-IR）；
  死列 `shots.storyboard_url` / `shots.blocking_url`（零生成方、零存量数据）的读写路径
  与 `buildBlockingPrompt` 死函数。两列本体按惯例保留在 schema。
- **接入面**：`ctx.translate` 注入点（逐字段路线）或 `buildSegmentVideoPromptV4` 组装层（整稿路线）；
  实施时以引擎/开关做 A/B，不直接替换现行翻译。
  **已实施（2026-11-24）**：选整稿路线——出片请求带 `pipeline: builtin | ctxir | sixseg`（缺省 builtin）。`sixseg`（自写六段，2026-12-26 上线）由 `server/ai/sixsegPrompt.js` 一次整稿生成英文六段（注入官方 `server/ai/rules/h3-official/ref-en.txt` 快照 + 平台纪律，原样喂模型，代码只做槽位绑定表/归一切点/`buildIrBrief` 简报备料与纯机检，不拼句不改句，机检两次不过即抛错），跳过后段 `stripStateModifiers`/媒介扫描；`/video-precheck` 在 `pipeline === 'sixseg'` 时必须保持零 LLM（前端 `precheckVideo` 传 pipeline）。
  ctxir 时在 compileShotCard / compileSegmentCard 分流：`ctxirBrief.buildIrBrief` 确定性构建中文简报 →
  `ctxir.runContextIr`（RunningHub 模型 API `minimax/hailuo-h3/context-ir-multimodal` 默认 / 官方直连
  `/v2/h3_context_ir` 可选，`CTXIR_*` env 配置）→ IR 稿直接作为 effectivePrompt，旁路全部英文装配。
  **无独立总开关（2026-11-24 用户拍板：页面下拉即开关）**，可用性=通道 Key 就绪（回退视频通道 Key）。
  builtin 路径零变化（回归已证逐字节一致）。ctxir 失败=任务失败可重试，绝不回退 builtin 产物。
  设计文档：`server/generated/ctxir-pipeline-design/system_design.md`（生成物易失）。
- ⚠ 待实测边界：官方此前要求六段正文一律英文（中文正文执行率劣化实证）；Context-IR 是否改变
  「必须英文散文」这一前提，需 A/B 实测后再拆英文要求，不要凭定义直接推。
  （2026-11-24 实验部分回答：Context-IR 输入可中文简报，输出天然英文六段+`<d>[Chinese]`原语言对话，
  见 `server/generated/contextir/ir-final-seg1-v2.txt`；真实 A/B 出片结论待用户实测后回写本节。）

### 防线设计

- 承载防线的必须是 **无条件不变式**，不能是「检测到特定模式才生效」的规则——条件不满足时静默失效。
- **平台机制 > 一次性数据修复**。不要为单个剧本写特例后门。
- 加机检前先量样本量与误报面；个位数样本不加码，词表型判据修到约 13% 误报即收手。
- 机检「0 命中」先分三种：链路断点 / 用户没用过 / 数据缺失空转，不要直接当成「该加码」。

### 服务重启与干跑

- 改 `.js` / `.env` **必须重启后端**：只杀 `index.js` 子进程会被父进程立刻拉起，
  要验 **PID 变化 + `/api/health` 200**。「改了没生效」先对 PID 与文件 mtime。
- 干跑：`cp data.db`（**必须连 `-wal` / `-shm` 一起复制**）→ 用 `DB_PATH` + 独立 `PORT` 起副本 → 验完删副本。

### 验证口径

- **必须用真实 UI 产出的数据形状验证**，不能用手搓的理想形状。
- 验收「已修」看数据流末端：管道接通 ≠ 内容真的流出来。
- 探针也要用真实调用形状（`SELECT s.*` 不带联表字段会误报）。
- 低分辨率拼图判断不可靠，判细节必须用原分辨率单帧。

## 11. 已知禁区（勿恢复 / 勿重复排查）

- **镜级英文双轨体系**（shots 的 `description_en` 等 `_en` 列、`english_source_fp` 指纹、
  `scheduleEnglishSync`/`runEnglishSyncNow` 英文同步、`compileShotEnglish`、
  `segments.compiled_prompt` H3 六段预编译快照、出片 422 英文门、重翻端点与「数据待更新」横幅）
  已于 2026-11-22 全链路删除：出片英文改为编译期现场翻译（`translateShotForCompile`）。
  DB 列保留为惰性死列。**不要恢复列读写、指纹、同步任务或重翻端点。**
- **人物锚卡三件套**（age_anchor / body_type / identity_markers）已下线：DB 列保留，
  读写路径与 UI 已摘除，**不要再加消费点或恢复界面**。
- **反漂移清单（anti_drift）/ 造型体系（design_system）**已于 2026-11-05 全链路下线：
  与 description 双事实源互斥（出片稿实测两个事实源同时注入、成片风格漂移根因）。
  UI、读写路径、提取契约、规则快照均已摘除；DB 列保留、存量数据已清空迁移。
  外观唯一事实源 = description；画风由项目画风统一，渲染媒介由参考图与
  「全段单一渲染媒介」不变式锁定。**不要再加消费点、恢复界面或按文本反推体系。**
- **角色身体结构不写独立 `body_plan` 字段**：身体结构直接写进外观描述（单一事实源），
  不做第二字段、不做 UI、不做关键词反推。
- **创作层结构表已退役**（2026-11-22 第二刀，减法定案落地）：LLM 单镜创作只输出
  `description / actionNote / dialogue / humanVoice / finalFrame` 五字段；不再输出
  `initialState / finalState / finalLight / characterPresence / actionIntent.stateChanges`。
  `finalFrame` 是**中文一句话**（位置+姿态+朝向+持物+光位），落库同时派生 `world_state_out`；
  `world_state_in` 由调度卡【人物初始位】（段首）/ 上一镜末帧文本（同场承接）派生，缺则用
  description 兜底。英文仍由 `translateShotForCompile` 编译期现译。
  旧结构镜只保留兼容读取与确定性渲染路径（`renderFinalState` / `validateShotStates`），
  **不要恢复创作契约里的结构表输出，也不要把结构表加回提示词**。
- **emotionAnchor（E01~E15 情绪锚点）已退役**（2026-11-22）：计划层提示词、骨架校验、
  机位派生、`EMOTION_ANCHOR_*` 机检、`QG_EMOTION_FLAT_SEGMENT`、前端表单全部摘除；
  DB `emotion_anchor` 列保留为死列。机位由计划层 LLM 直接选型（`preparePlanSegments` 只校验
  合法枚举）。规则快照 `decision-rules.md` 未改（其本身声明 E-ID 只作内部设计语言、不输出字段）。
  **不要再加消费点、恢复 UI 或恢复「锚点→机位」派生。**
- **末帧语言口径**：新契约镜的 `final_frame` 是中文，`FINAL_FRAME_NOT_ENGLISH` /
  `FINAL_FRAME_STATE_MISMATCH` 只对「带合法 final 结构」的存量镜生效（`final_state_json` 可解析）。
  不要拿这两条去判新镜，也不要把中文 final_frame 当脏值清洗。
- 上一轮被撤销的「无条件 backs to the camera 兜底」是把设计错误合法化，**不要加回去**。
- `series_plans` / `world_anchor_cards` 五层全通但用户没用过，不是 bug，不要改代码。
