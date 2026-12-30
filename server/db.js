import Database from 'better-sqlite3'
import { readFileSync } from 'fs'
import { join } from 'path'
import { randomUUID } from 'node:crypto'
import { config } from './config.js'
import { serverDir } from './paths.js'
import { computeAlertFingerprint } from './ai/alertFingerprint.js'
import { parseScriptDocument, detectSourceFormat } from './ai/scriptDocument.js'
import { validateScriptDocument } from './ai/scriptValidation.js'
import { DEFAULT_SCRIPT_META_LABELS } from './ai/scriptMetaLabelDefaults.js'
import { normalizeSceneAssetName } from './ai/assetTypes.js'

let db = null

const RETENTION_RULES = [
  { table: 'ai_calls', dateColumn: 'created_at', days: () => config.retention?.aiCallsDays },
]

function applyRetentionPolicy() {
  for (const rule of RETENTION_RULES) {
    const days = Math.max(0, Number(rule.days?.()) || 0)
    if (!days) continue
    try {
      const r = db.prepare(`DELETE FROM ${rule.table} WHERE ${rule.dateColumn} < datetime('now', ?)`).run(`-${days} days`)
      if (r.changes) console.log(`[DB] 保留策略：${rule.table} 清理 ${r.changes} 条 ${days} 天前的记录`)
    } catch (e) {
      console.warn(`[DB] 保留策略执行失败 ${rule.table}:`, e.message)
    }
  }
}

export function initDB() {
  db = new Database(config.db.path)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')

  const schema = readFileSync(join(serverDir, 'schema.sql'), 'utf-8')
  db.exec(schema)

  const migrations = [
    // 故事板面板链（2026-10-18 · Skill storyboard-sheet-template）：段级产物。
    // storyboard_sheet_url = 一张 N 格 CLEAN_GRID 图；meta 存面板规划（相位/机位/演员），供复核与重绘。
    ['segments', 'storyboard_sheet_url', "TEXT DEFAULT ''"],
    ['segments', 'storyboard_sheet_meta', "TEXT DEFAULT ''"],
    // 画风 11 槽位（2026-10-18 · Skill director-param-library）：JSON，键为槽位 key。
    // 空串 = 该画风仍是纯八段式散文（全链路行为与改造前一致）。
    ['style_presets', 'slots_json', "TEXT DEFAULT ''"],
    // 槽位英文缓存（2026-10-19）：保存槽位后由 refreshStyleSlotsEn 火忘式翻译写入；
    // 空串 = 出片不注入槽位块（翻译未就绪时静默跳过，与 prompt_en 同纪律）。
    ['style_presets', 'slots_en_json', "TEXT DEFAULT ''"],
    // 画风草稿态（2026-10-23 P0-2）：is_draft=1 时 validateStyleSlots 跳过全填硬要求，允许半成品入库；
    // 编译期 buildStyleSlotBlock 已有空串跳过逻辑，草稿不破坏出片链。0=完整画风（默认）。
    ['style_presets', 'is_draft', 'INTEGER DEFAULT 0'],
    ['episodes', 'storyboard_confirmed', 'INTEGER DEFAULT 0'],
    ['episodes', 'ai_chat_history', "TEXT DEFAULT '[]'"],
    ['episodes', 'assets_script_fp', "TEXT DEFAULT ''"],
    ['episodes', 'storyboard_script_fp', "TEXT DEFAULT ''"],
    ['episodes', 'storyboard_source', "TEXT DEFAULT 'unknown'"],
    // 统一剧本生产链路：正文、来源与结构化大纲同版本演进。
    ['episodes', 'script_source', "TEXT DEFAULT 'edited'"],
    ['episodes', 'script_raw_content', "TEXT DEFAULT ''"],
    ['episodes', 'script_format', "TEXT DEFAULT ''"],
    ['episodes', 'outline_version', 'INTEGER DEFAULT 0'],
    ['episodes', 'outline_confirmed', 'INTEGER DEFAULT 0'],
    ['episodes', 'confirmed_outline_version', 'INTEGER DEFAULT 0'],
    ['storyboard_scenes', 'script_scene_id', 'INTEGER'],
    ['scenes', 'image_url', 'TEXT DEFAULT ""'],
    ['scenes', 'prop_names', "TEXT DEFAULT '[]'"],
    ['scenes', 'title_en', "TEXT DEFAULT ''"],
    ['scenes', 'summary_en', "TEXT DEFAULT ''"],
    ['characters', 'name_en', "TEXT DEFAULT ''"],
    ['characters', 'description_en', "TEXT DEFAULT ''"],
    ['project_characters', 'name_en', "TEXT DEFAULT ''"],
    ['project_characters', 'description_en', "TEXT DEFAULT ''"],
    // 角色表演档案（主档侧）：与 characters.performance_profile 同名同义，主档为唯一
    // 事实源、集级行由 syncProjectCharacterToEpisodes 下发。详见下方 characters 那条注释。
    ['project_characters', 'performance_profile', "TEXT DEFAULT ''"],
    ['props', 'name_en', "TEXT DEFAULT ''"],
    ['style_presets', 'prompt_en', "TEXT DEFAULT ''"],
    ['scenes', 'lighting_en', "TEXT DEFAULT ''"],
    ['scenes', 'space_type', "TEXT DEFAULT ''"],
    ['scenes', 'space_evidence', "TEXT DEFAULT ''"],
    // 场景提取时产出的同空间关联（skill asset-rules【同空间关联】节）：JSON {group, role, landmarks, transition}
    // sceneAnchors 优先采用它做空间组归并，LLM 只做缺失兜底，避免二次推断的脏数据（场景元素混入道具清单的实证）
    ['scenes', 'spatial_context', "TEXT DEFAULT ''"],
    // 空气介质层（Skill asset-spatial-ledger.md §四C：每场景显式声明介质状态，留空=模型自由发挥）
    // 默认「清洁空气，无介质」——简单场景用默认，复杂场景（雾/烟/尘/雨雪）按剧本写实
    ['scenes', 'air_medium', "TEXT DEFAULT ''"],
    // 历史缺口补列（2026-10-24）：time_of_day 此前只写在 schema.sql，旧库升级不会补列，
    // 查询直接报 no such column。location 已有迁移（见下方），此处只补漏的那一个。
    ['scenes', 'time_of_day', "TEXT DEFAULT ''"],
    // 出片消费的英文版（2026-10-24）：air_medium/time_of_day 的中文值由提取契约直接产出，
    // 而出片提示词走英文通道（官方 ref-en 要求六个 section 全英文），中文值无法直接注入。
    // 与 name_en/description_en/summary_en 同构：提取期同时产出英文，出片只读 _en。
    ['scenes', 'air_medium_en', "TEXT DEFAULT ''"],
    ['scenes', 'time_of_day_en', "TEXT DEFAULT ''"],
    // SET_STATE 生效区间（Skill asset-spatial-ledger.md §四B：状态变化必写生效区间，防「这镜烧了下镜又好」）
    ['asset_states', 'effective_from', "TEXT DEFAULT ''"],
    ['asset_states', 'effective_to', "TEXT DEFAULT ''"],
    ['shots', 'camera_elevation', "TEXT DEFAULT ''"],
    ['props', 'owner', "TEXT DEFAULT ''"],
    ['characters', 'audio_url', 'TEXT DEFAULT ""'],
    ['characters', 'project_character_id', 'INTEGER'],
    // 【2026-10-25 下线】人物锚卡三件套（age_anchor/body_type/identity_markers）：
    // 全链路零消费（生图/出片/分镜/机检均不读，注释曾声称的 C26c/C26d 机检并不存在），
    // 且要求用户维护与 description 重复的配色配方。列保留（存量数据不破坏），
    // 读写路径已从 characterLibrary.js 摘除；有价值的要求（物种+风格/完整配色配方/
    // 职业硬标识物）已并入提取契约的 description 说明。
    //   anti_drift        反漂移清单——【2026-11-05 下线】与外观描述双事实源冲突，读写路径
    //                    已摘除、存量数据经下方数据清空迁移置空；列保留不物理删除
    ['characters', 'age_anchor', "TEXT DEFAULT ''"],
    ['characters', 'body_type', "TEXT DEFAULT ''"],
    ['characters', 'identity_markers', "TEXT DEFAULT ''"],
    ['characters', 'anti_drift', "TEXT DEFAULT ''"],
    // 三件套·主档侧列（已下线，同上：列保留、不再读写）
    ['project_characters', 'age_anchor', "TEXT DEFAULT ''"],
    ['project_characters', 'body_type', "TEXT DEFAULT ''"],
    ['project_characters', 'identity_markers', "TEXT DEFAULT ''"],
    ['project_characters', 'anti_drift', "TEXT DEFAULT ''"],
    ['project_characters', 'ip_character_id', 'INTEGER'],
    ['ip_characters', 'ip_id', 'INTEGER'],
    ['ip_characters', 'aliases', "TEXT DEFAULT ''"],
    ['shots', 'shot_type', 'TEXT DEFAULT ""'],
    ['shots', 'start_time', 'INTEGER DEFAULT 0'],
    ['shots', 'end_time', 'INTEGER DEFAULT 0'],
    ['shots', 'action_note', 'TEXT DEFAULT ""'],
    ['shots', 'sound_effects', 'TEXT DEFAULT ""'],
    ['shots', 'dialogue', 'TEXT DEFAULT ""'],
    ['shots', 'camera_movement', 'TEXT DEFAULT ""'],
    ['shots', 'camera_angle', 'TEXT DEFAULT ""'],
    ['shots', 'overall_soundscape', 'TEXT DEFAULT ""'],
    ['shots', 'non_diegetic_music', 'TEXT DEFAULT ""'],
    ['shots', 'integrated_multimodal_description', 'TEXT DEFAULT ""'],
    ['shots', 'blocking_plan', "TEXT DEFAULT ''"],
    ['shots', 'final_frame', "TEXT DEFAULT ''"],
    ['shots', 'frame_url2', "TEXT DEFAULT ''"],
    ['shots', 'continuity_url', "TEXT DEFAULT ''"],
    ['shots', 'keyframe_url', "TEXT DEFAULT ''"],
    ['shots', 'seam_check', "TEXT DEFAULT ''"],
    ['shots', 'shot_review', "TEXT DEFAULT ''"],
    ['shots', 'retry_feedback', "TEXT DEFAULT ''"],
    ['shots', 'retry_count', 'INTEGER DEFAULT 0'],
    ['episodes', 'style_anchor_url', "TEXT DEFAULT ''"],
    ['storyboard_scenes', 'grid_image_url', "TEXT DEFAULT ''"],
    ['shots', 'is_combat', 'INTEGER'],
    ['projects', 'aspect_ratio', "TEXT DEFAULT '9:16 (Portrait Widescreen)'"],
    ['props', 'description_en', "TEXT DEFAULT ''"],
    ['scenes', 'location', "TEXT DEFAULT ''"],
    ['shots', 'asset_states_json', "TEXT DEFAULT ''"],
    ['scene_analysis', 'elements_json', "TEXT DEFAULT '[]'"],
    ['scene_analysis', 'shared_env_json', "TEXT DEFAULT '[]'"],
    ['system_alerts', 'scene_id', 'INTEGER'],
    ['system_alerts', 'scene_number', "TEXT DEFAULT ''"],
    // 升级型告警去重键（2026-10-31）：retry 计数类告警（sceneGroupGridRetry）
    // 按「来源+对象」记 dedupe_key，同对象未处置时原地更新计数，不再每次重试新增一行
    //（狮区一天刷 9 条独立告警实证）。由 alerts.js recordAlert 写入，仅该键命中的告警消费。
    ['system_alerts', 'dedupe_key', "TEXT DEFAULT ''"],
    // 议题化告警（2026-11-01 根治重复落库）：同一问题（稳定指纹）至多一行未处置记录，
    // 重复发生 occurrences+1、文案刷新为最新，不再插新行。唯一约束见下方 postMigrationIndexes
    // 的部分唯一索引（须在本列补齐之后创建）。指纹算法：ai/alertFingerprint.js（db.js 与
    // alerts.js 共用，零依赖模块，避开循环引用）。
    ['system_alerts', 'fingerprint', "TEXT DEFAULT ''"],
    ['system_alerts', 'occurrences', 'INTEGER DEFAULT 1'],
    ['system_alerts', 'first_seen_at', "TEXT DEFAULT ''"],
    ['system_alerts', 'last_seen_at', "TEXT DEFAULT ''"],
    // 段内切（2026-10-14，任务#6）：段任务云端 URL 本地化失败时登记打捞，
    // 打捞成功按段回写 segments（成片挂段级）。列由 salvageWorker.js CREATE TABLE 兜底建新库，
    // 这里给已存在的旧表补列。
    ['salvage_queue', 'segment_id', 'INTEGER'],
    // 段级返工门（2026-10-14，任务#6）：段任务重出计数/反馈落段自身，语义同 shots 同名列。
    ['segments', 'retry_count', 'INTEGER DEFAULT 0'],
    ['segments', 'retry_feedback', "TEXT DEFAULT ''"],
    ['scene_anchors', 'source_fingerprint', "TEXT DEFAULT ''"],
    ['shots', 'locked', 'INTEGER DEFAULT 0'],
    ['shots', 'purpose', "TEXT DEFAULT ''"],
    ['shots', 'goal', "TEXT DEFAULT ''"],
    ['shots', 'emotion_tone', "TEXT DEFAULT ''"],
    ['shots', 'info_points', "TEXT DEFAULT '[]'"],
    ['shots', 'world_state_in', "TEXT DEFAULT ''"],
    ['shots', 'world_state_out', "TEXT DEFAULT ''"],
    // 首尾状态的英文副本（2026-09-27）：原实现 world_state_in/out 只有中文自由文本，出片时
    // 靠 LLM 现场盲翻——翻译器看不到前后镜上下文，会把「停步」翻成 paused、把「面向」漏成
    // 中英混排，且 LLM 掉线时英文源整段消失（实测全库 36/36 镜英文落位 0/36）。
    // 改为分镜阶段（LLM 上下文最全：知道上一镜演了什么、本镜要演什么）直接产出英文，
    // 落库后在出片链路优先消费，缺字段才回落翻译。world_state_in_en 与中文同源派生自上一镜 out。
    ['shots', 'world_state_in_en', "TEXT DEFAULT ''"],
    ['shots', 'world_state_out_en', "TEXT DEFAULT ''"],
    // 分镜英文版（2026-10-01）：扩展 world_state_in_en/out_en 的既定模式（分镜期产出、
    // 出片期优先消费、缺字段回落翻译）到画面/动作/声景/配乐/语气五个字段。
    // 英文从"出片期临时翻译的契约缓存"变为分镜数据的普通列，随保存同步更新。
    ['shots', 'description_en', "TEXT DEFAULT ''"],
    ['shots', 'action_note_en', "TEXT DEFAULT ''"],
    ['shots', 'soundscape_en', "TEXT DEFAULT ''"],
    ['shots', 'music_en', "TEXT DEFAULT ''"],
    ['shots', 'tone_en', "TEXT DEFAULT ''"],
    // 英文版的中文源指纹：与 english_* 列配套判断"英文是否与当前中文一致"，
    // 一致则跳过翻译（零 LLM），不一致才重翻——编辑联动失效的精确化（取代契约的粗放全重置）。
    ['shots', 'english_source_fp', "TEXT DEFAULT ''"],
    // 情绪基调英文副本（2026-10-18 治本）：emotion_tone 自由文本长尾由 LLM 分镜期翻译承接
    ['shots', 'emotion_tone_en', "TEXT DEFAULT ''"],
    ['shots', 'shot_role', "TEXT DEFAULT ''"],
    ['shots', 'related_shot_id', 'INTEGER'],
    ['shots', 'script_span', "TEXT DEFAULT ''"],
    ['shots', 'version', 'INTEGER DEFAULT 1'],
    ['shots', 'parent_id', 'INTEGER'],
    ['shots', 'edited_by', "TEXT DEFAULT ''"],
    // 出图依据快照：服务端注入的空间锚（基准/布局/要素/环境）落库，供④分镜页"出图依据"面板展示
    ['shots', 'anchor_refs_snapshot', "TEXT DEFAULT ''"],
    ['shots', 'field_sources_json', "TEXT DEFAULT '{}'"],
    ['shots', 'shot_uid', "TEXT DEFAULT ''"],
    ['shots', 'beat_id', "TEXT DEFAULT ''"],
    ['shots', 'coverage_id', "TEXT DEFAULT ''"],
    ['shots', 'relation_type', "TEXT DEFAULT ''"],
    ['shots', 'related_shots_json', "TEXT DEFAULT '[]'"],
    ['shots', 'composition', "TEXT DEFAULT ''"],
    ['shots', 'lens', "TEXT DEFAULT ''"],
    ['shots', 'depth_of_field', "TEXT DEFAULT ''"],
    // 机位几何统一（Phase 0.5）：本镜相机在归一化俯视坐标系下的确定性推算结果（JSON）。
    // 由 server/ai/cameraPlanner.js 产出，含 camera{pos,yaw,pitch,roll,lens_mm,fov,look_at}、
    // frustum_image_url、first_frame、in_shot_motion 等。空串 = 老镜头未补算（视频链路行为不变）。
    ['shots', 'camera_json', "TEXT DEFAULT ''"],
    ['shots', 'transition_in', "TEXT DEFAULT ''"],
    ['shots', 'transition_out', "TEXT DEFAULT ''"],
    ['shots', 'color_lighting', "TEXT DEFAULT ''"],
    // 镜级空间类型：Skill 契约（skillContract.js）要求每镜自判 S1-S4/O1/O2/X，
    // 此前只有 scenes.space_type，镜级判定产出后无处落库，被静默丢弃。
    ['shots', 'space_type', "TEXT DEFAULT ''"],
    ['shots', 'space_evidence', "TEXT DEFAULT ''"],
    ['shots', 'prompt_provider_id', "TEXT DEFAULT ''"],
    ['shots', 'compiled_prompt', "TEXT DEFAULT ''"],
    ['shots', 'prompt_compiled_at', 'DATETIME'],
    ['shots', 'video_semantics_json', "TEXT DEFAULT ''"],
    ['shots', 'video_semantics_status', "TEXT DEFAULT 'needs_compile'"],
    // L3②（2026-10-10）出片资产快照：出片回写时记录实际引用的资产（名字/URL/英文字段），
    // 分镜接口与当前资产比对得出 videoStale 角标（只提示过时，不动作废）。
    ['shots', 'video_refs_json', "TEXT DEFAULT ''"],
    // L3③（2026-10-10）资产 ID 契约：名字数组的稳定身份副本（角色=project_character_id，
    // 场景/道具=行 id），出片 ID 优先匹配 + 改名传播按 ID 定位。空串=旧数据纯名字匹配。
    ['shots', 'character_ids_json', "TEXT DEFAULT ''"],
    ['shots', 'scene_ids_json', "TEXT DEFAULT ''"],
    ['shots', 'prop_ids_json', "TEXT DEFAULT ''"],
    ['shots', 'video_semantics_version', 'INTEGER DEFAULT 0'],
    ['shots', 'video_semantics_source_fingerprint', "TEXT DEFAULT ''"],
    ['shots', 'video_semantics_error', "TEXT DEFAULT ''"],
    ['shots', 'video_semantics_compiled_at', 'DATETIME'],
    // 快照冗余镜号：整场重存会按时间轴重排镜号，历史版本需能按当时镜号回溯（无此列时回退按 shot_id 关联）
    ['shot_versions', 'shot_number', "TEXT DEFAULT ''"],
    // 生成调用落库的实际提示词（用于「图不满意时查看系统到底说了什么」）
    ['ai_calls', 'prompt', "TEXT DEFAULT ''"],
    // ── 批5 任务系统合一：video_jobs 扩为统一任务表（出片 kind='video' + 集级 kind='full'）──
    ['video_jobs', 'kind', "TEXT NOT NULL DEFAULT 'video'"],
    ['video_jobs', 'progress', 'INTEGER'],
    ['video_jobs', 'message', "TEXT DEFAULT ''"],
    ['video_jobs', 'result_json', "TEXT DEFAULT ''"],
    // ── W2 治理：契约扫描落库（分镜语义契约 R1/R2/R3 扫描结果按镜回写）──
    ['ai_calls', 'payload', "TEXT DEFAULT ''"],
    ['shots', 'contract_issues_json', "TEXT DEFAULT ''"],
    // ── 场景空间关系硬事实（组级，由场景分析产出）：
    // 地标清单只有名词没有物体间关系（断桥挂错侧实证），关系短句存本列，
    // 注入布局示意图与各场生图提示词；与 shared_env_json 同样按组冗余在每行。
    ['scene_analysis', 'relations_json', "TEXT DEFAULT '[]'"],
    // camera_slot（2026-10-30）：标准机位名（sceneCameraMatrix.js 选型），
    // 组图同源出图逐格消费——给格子挂标准机位锚，治取景跨度漂移
    ['scene_analysis', 'camera_slot', "TEXT DEFAULT ''"],
    ['characters', 'appearance_version', 'INTEGER DEFAULT 1'],
    // ── 段内切重构（2026-10-13，任务#2）：shots 挂段。segments 表由 schema.sql 建，
    //    存量数据走下方"每镜一段"回填段（MOVE 语义：段级字段搬入 segments 后清空 shots）。
    ['shots', 'segment_id', 'INTEGER'],
    // ── 任务#4 出片层：出片任务归属段（非空=段任务，NULL=旧镜任务/集级）。
    ['video_jobs', 'segment_id', 'INTEGER'],
    // ── 段内切设计修订 v2 · 改动③：成片内容指纹（出片成功时落，加载时比对）。
    //    段内镜内容（描述/动作/末帧/台词/时长）或段级声景/配乐任一变动 → 指纹不一致
    //    → 段头「成片过时」角标 + 建议重出。空 = 存量成片无记录（不显示角标，不出假阳性）。
    ['segments', 'video_content_fp', "TEXT DEFAULT ''"],
    // ── 段级站位英文版（2026-10-18 镜句化）：逐角色英文画面语句，织入对应 [Shot N] 段落；
    //    blocking_en_source_fp 为中文源 sha256（shots.english_source_fp 同款 staleness 机制）。
    //    语义与生成/消费链见 ai/shotEnglish.js syncSegmentBlockingEn。
    ['segments', 'blocking_plan_en', "TEXT DEFAULT ''"],
    ['segments', 'blocking_en_source_fp', "TEXT DEFAULT ''"],
    // ── 段级声景/配乐英文版（2026-10-29）：中文源是段级唯一权威；
    //    sound_en_source_fp 锁两个中文源 + 翻译提示词版本，消费链见 ai/shotEnglish.js。
    ['segments', 'overall_soundscape_en', "TEXT DEFAULT ''"],
    ['segments', 'non_diegetic_music_en', "TEXT DEFAULT ''"],
    ['segments', 'sound_en_source_fp', "TEXT DEFAULT ''"],
    // ── 表演层（2026-10-19）：镜级表演行的英文版（目标/障碍/战术/反应四段）。
    //    沿用 worldStateOutEn 惯例——分镜阶段 LLM 上下文最全，此时产出的英文语义最准；
    //    goal_en_source_fp 为中文源 sha256（同款 staleness 机制），中文改了即判 stale。
    //    出片编译期只吃英文，故本字段是 goal 进投喂的唯一通道。
    ['shots', 'goal_en', "TEXT DEFAULT ''"],
    ['shots', 'goal_en_source_fp', "TEXT DEFAULT ''"],
    // ── 角色表演档案（《角色表演档案》· acting-rules §四）：每个重复出现的角色一份，
    //    中文 180~280 字一段散文，写一次长期复用；与本表 appearance（外形/服装）正交，
    //    档案内禁写服装、机位、色彩（须能挺过任何换装）。
    ['characters', 'performance_profile', "TEXT DEFAULT ''"],
    // ── 情绪锚点（2026-10-21 · 情绪对齐三步方案）：每镜挂 E01~E15 情境 ID（decision-rules.md
    //    同源清单），生成期契约要求、机检核销（EMOTION_ANCHOR_INVALID error + QG 两条 warn）。
    ['shots', 'emotion_anchor', "TEXT DEFAULT ''"],
    // 角色英文外观事实源指纹（2026-10-24 中英同步根治）：sha256(description+'||'+appearance) 前 16 位。
    // 翻译落库时写入（characterEnglish.applyMasterEnglish）；中文外观变更的写入口负责清空
    // （updateProjectCharacter / generate-image 修图写回）；出片前 ensureCharactersEnglish /
    // ensureShotRefsEnglish 校验「英文缺失或指纹不符即重译」——存量英文指纹为空，首次经过自动重译自愈。
    ['project_characters', 'description_en_source_fp', "TEXT DEFAULT ''"],
    ['characters', 'description_en_source_fp', "TEXT DEFAULT ''"],
    // 反漂移清单英文 + 造型体系（【2026-11-05 下线】）：读写路径已全链路摘除（与
    // description 双事实源冲突，出片稿实测互斥），存量数据由下方清空迁移置空；
    // 列保留（惯例：列不物理删除，存量库不破坏）。
    ['project_characters', 'anti_drift_en', "TEXT DEFAULT ''"],
    ['characters', 'anti_drift_en', "TEXT DEFAULT ''"],
    ['project_characters', 'design_system', "TEXT DEFAULT ''"],
    ['characters', 'design_system', "TEXT DEFAULT ''"],
    // 身体结构（2026-10-27）：权威结构化中文，不是代码枚举。此前只能靠 description 里
    // 节拍（2026-11-03 红果格式全链路重构）：五节拍结构化字段——此前只是 manju-laoli
    // episode-structure-rules.md 的提示词方法论，剧本正文无机器可读落点，分镜生成无法
    // 主动利用。AI 生成场标下「节拍：」元信息行标注、解析落此列、分场面板可改、分镜
    // 生成读此列做镜头密度/时长软引导。取值域见 ai/beatTypes.js。只加列不转数据。
    ['episode_script_scenes', 'beat', "TEXT DEFAULT ''"],
    // ── QC 完成态（2026-11-04）：成片质检从 fire-and-forget 升级为可查询状态。
    //    空 = 未跑（存量兼容）；pending = 正在跑；pass/warn/degraded/error = 终态。
    //    合成门读此列区分"没有告警"到底是"通过了"还是"还没查完"。
    // ── 末帧状态结构化单一事实源（P1 第一刀 · 2026-11-09）：finalState 数组的落库列，
    //    渲染器 ai/renderFinalState.js 据此确定性生成 wso/wso_en/final_frame 三视图。
    //    空串 = 旧链路（LLM 手写三列文本），双轨兼容；试点路径 = 单镜重生成。
    ['shots', 'final_state_json', "TEXT DEFAULT ''"],
    ['shots', 'initial_state_json', "TEXT DEFAULT ''"],
    ['storyboard_scenes', 'location_refs_json', "TEXT DEFAULT ''"],
    ['shots', 'action_intent_json', "TEXT DEFAULT ''"],
    ['shots', 'qc_status', "TEXT DEFAULT ''"],
    ['segments', 'qc_status', "TEXT DEFAULT ''"],
    // ── 剧本合同化（2026-11-12 批次2b）：语义结构三列，schema.sql 注释见 shots 表尾。
    ['shots', 'shot_fact_bindings_json', "TEXT DEFAULT ''"],
    ['shots', 'shot_relations_json', "TEXT DEFAULT ''"],
    ['shots', 'character_presence_json', "TEXT DEFAULT ''"],
    // 主体可见范围声明（方案 A 第二刀）：分镜生成期已硬门校验，这里只做持久化与扫描期可见。
    ['shots', 'visible_scope', "TEXT DEFAULT ''"],
    // ── 表演性人声（2026-11-18 用户拍板启用）：台词之外的表演性人声（喘息/惊呼/低鸣/啜泣）。
    // 契约一直在教 LLM 产出（skillContract humanVoice）、归一白名单一直在透传（doubao），
    // 唯独没有库列——每镜产出后整段蒸发。落库后随声景英文链出片（h3PromptTranslator
    // 并入声景翻译源，与 sound_effects 同车，不设独立 _en 列）。
    ['shots', 'human_voice', "TEXT DEFAULT ''"],
    // 可选导演时间计划；空串表示旧模式，不补造存量动作时段。
    ['shots', 'timing_plan_json', "TEXT DEFAULT ''"],
    ['segments', 'video_review_json', "TEXT DEFAULT ''"],
    // 整本导入分集的集首衔接方式（scene/gap/continuous）；默认 scene 与存量行为一致。
    ['episodes', 'opening_mode', "TEXT NOT NULL DEFAULT 'scene'"],
    // 分镜提取运行台账（2026-12-27 评测闭环）：ai_calls 按 run_id 归因；索引在 postMigrationIndexes 里建。
    ['ai_calls', 'run_id', "TEXT DEFAULT ''"],
  ]
  // 项目级资产命名规则表：CREATE TABLE IF NOT EXISTS 已由 schema.sql 覆盖；老库走上方 db.exec(schema) 同样幂等创建。
  for (const [table, column, definition] of migrations) {
    try {
      const cols = db.prepare(`PRAGMA table_info(${table})`).all()
      if (!cols.find(c => c.name === column)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
        console.log(`[DB] 迁移：${table} 表添加 ${column} 字段`)
      }
    } catch (e) {
      console.warn(`[DB] 迁移失败 ${table}.${column}:`, e.message)
    }
  }

  // 【2026-11-05 下线】反漂移/造型体系存量数据清空：读写路径已全链路摘除，这里把旧值
  // 置空（幂等：只触及仍有非空值的行）。列按项目惯例保留不物理删除。
  try {
    const rc = db.prepare(`UPDATE characters SET anti_drift = '', anti_drift_en = '', design_system = ''
      WHERE COALESCE(anti_drift, '') <> '' OR COALESCE(anti_drift_en, '') <> '' OR COALESCE(design_system, '') <> ''`).run()
    const pc = db.prepare(`UPDATE project_characters SET anti_drift = '', anti_drift_en = '', design_system = ''
      WHERE COALESCE(anti_drift, '') <> '' OR COALESCE(anti_drift_en, '') <> '' OR COALESCE(design_system, '') <> ''`).run()
    if (rc.changes || pc.changes) {
      console.log(`[DB] 迁移：反漂移/造型体系存量数据已清空（characters ${rc.changes} 行、project_characters ${pc.changes} 行）`)
    }
  } catch (e) {
    console.warn('[DB] 迁移失败 反漂移/造型体系数据清空:', e.message)
  }

  // 【废弃参考图字段清理】scenes.grid_image_url 列与 gen_context.gm 键物理删除；旧告警源已摘除，遗留告警一并清扫。
  try {
    const sceneCols = db.prepare('PRAGMA table_info(scenes)').all()
    if (sceneCols.some((c) => c.name === 'grid_image_url')) {
      db.exec('ALTER TABLE scenes DROP COLUMN grid_image_url')
      console.log('[DB] 迁移：已删除废弃列 scenes.grid_image_url')
    }
  } catch (e) {
    console.warn('[DB] 迁移失败 删除 scenes.grid_image_url:', e.message)
  }
  try {
    const gmRows = db.prepare(`UPDATE scenes SET gen_context = json_remove(gen_context, '$.gm')
      WHERE json_valid(gen_context) AND json_extract(gen_context, '$.gm') IS NOT NULL`).run()
    if (gmRows.changes) console.log(`[DB] 迁移：已清理 scenes.gen_context.gm（${gmRows.changes} 行）`)
  } catch (e) {
    console.warn('[DB] 迁移失败 清理 scenes.gen_context.gm:', e.message)
  }
  try {
    const legacyAlerts = db.prepare("DELETE FROM system_alerts WHERE source IN ('sceneGridStale','sceneNinegridRetry','refSupplementaryTrim')").run()
    if (legacyAlerts.changes) console.log(`[DB] 迁移：已清理已下线的废弃告警源（${legacyAlerts.changes} 行）`)
  } catch (e) {
    console.warn('[DB] 迁移失败 清理废弃告警:', e.message)
  }

  // 舞台说明标签种子：存量项目补默认标签（INSERT OR IGNORE 幂等）；用户后续可在剧本页增删。
  try {
    const projects = db.prepare('SELECT id FROM projects').all()
    const seedLabel = db.prepare('INSERT OR IGNORE INTO project_script_meta_labels (project_id, label, sort_order) VALUES (?, ?, ?)')
    for (const project of projects) {
      DEFAULT_SCRIPT_META_LABELS.forEach((label, index) => seedLabel.run(project.id, label, index + 1))
    }
  } catch (e) {
    console.warn('[DB] 迁移失败 舞台说明标签种子:', e.message)
  }

  // 旧剧本文大纲回填：统一解析器按原文建立稳定分场；只有无结构硬错误且原剧本已确认时
  // 继承确认状态。不改正文，避免升级即改写用户已锁定内容。
  try {
    const episodes = db
      .prepare("SELECT id, project_id, script_content, script_confirmed, outline_version FROM episodes WHERE TRIM(COALESCE(script_content, '')) <> ''")
      .all()
    const countStmt = db.prepare('SELECT COUNT(*) AS n FROM episode_script_scenes WHERE episode_id = ?')
    const metaLabelStmt = db.prepare('SELECT label FROM project_script_meta_labels WHERE project_id = ? ORDER BY sort_order, id')
    const insertStmt = db.prepare(`INSERT INTO episode_script_scenes (
      episode_id, stable_key, scene_number, title, summary, purpose,
      set_type, location, time, weather, cast_json, props_json, breakdown_json,
      source_text, source_start, source_end, heading_kind, parse_method
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    const backfillOne = db.transaction((episode) => {
      if (countStmt.get(episode.id).n > 0) return
      const metaLabels = metaLabelStmt.all(episode.project_id).map((row) => row.label || '')
      const doc = parseScriptDocument(episode.script_content || '', { source: 'edited', episodeId: episode.id, metaLabels })
      if (!doc.scenes.length) return
      const validation = validateScriptDocument(doc)
      const canConfirm = validation.errors.length === 0
      const version = Math.max(1, Number(episode.outline_version) || 1)
      doc.scenes.forEach((scene, index) => {
        const breakdown = [
          ...(scene.cast || []).map((name) => ({ category: 'cast', name, sceneNumber: index + 1, sourceText: name })),
          ...(scene.props || []).map((name) => ({ category: 'prop', name, sceneNumber: index + 1, sourceText: name })),
        ]
        insertStmt.run(
          episode.id, scene.id, index + 1, scene.title || '', scene.summary || '', '',
          scene.setType || '', scene.location || '', scene.time || '', scene.weather || '',
          JSON.stringify(scene.cast || []), JSON.stringify(scene.props || []), JSON.stringify(breakdown),
          scene.sourceText || '', scene.sourceStart || 0, scene.sourceEnd || 0, scene.headingKind || '', 'legacy-backfill'
        )
      })
      db.prepare(`UPDATE episodes SET
        script_source = CASE WHEN TRIM(COALESCE(script_source, '')) = '' THEN 'edited' ELSE script_source END,
        script_raw_content = CASE WHEN TRIM(COALESCE(script_raw_content, '')) = '' THEN script_content ELSE script_raw_content END,
        script_format = ?, outline_version = ?,
        outline_confirmed = ?, confirmed_outline_version = ?
        WHERE id = ?`).run(
        detectSourceFormat(doc.scenes, doc.preamble),
        version,
        episode.script_confirmed && canConfirm ? 1 : 0,
        episode.script_confirmed && canConfirm ? version : 0,
        episode.id
      )
    })
    let backfilled = 0
    for (const episode of episodes) {
      backfillOne(episode)
      backfilled += 1
    }
    if (backfilled) console.log(`[DB] 迁移：已检查 ${backfilled} 集旧剧本文大纲回填`)
  } catch (e) {
    console.warn('[DB] 迁移失败 旧剧本文大纲回填:', e.message)
  }

  // 2026-11-03 红果格式重构：存量剧本 script_format 空值回填（无条件不变式）。
  // isRedfruitTrack 判定「script_format 空 → 新集 → 红果轨道」。若存量剧本（有正文）的
  // script_format 为空（老库在 script_format 列引入前已保存过、此后未再保存的集），会被
  // 误判为新集转红果，违反「存量永久锁平台」。此处对所有「有正文 + script_format 空」的
  // 存量集回填 detectSourceFormat 结果——回填后存量全部有非空值（锁平台，或本来就红果），
  // 只有真正的新集（script_content 空）保持空值走红果。幂等：已回填的集下次启动不再命中。
  try {
    const emptyFmtEps = db.prepare("SELECT id, project_id, script_content FROM episodes WHERE TRIM(COALESCE(script_content,'')) <> '' AND TRIM(COALESCE(script_format,'')) = ''").all()
    const metaStmt = db.prepare('SELECT label FROM project_script_meta_labels WHERE project_id = ? ORDER BY sort_order, id')
    let backfilledFmt = 0
    for (const ep of emptyFmtEps) {
      const metaLabels = metaStmt.all(ep.project_id).map((r) => r.label || '')
      const doc = parseScriptDocument(ep.script_content || '', { source: 'edited', episodeId: ep.id, metaLabels })
      db.prepare('UPDATE episodes SET script_format = ? WHERE id = ?').run(detectSourceFormat(doc.scenes, doc.preamble), ep.id)
      backfilledFmt += 1
    }
    if (backfilledFmt) console.log(`[DB] 迁移：存量剧本 script_format 空值回填 ${backfilledFmt} 集`)
  } catch (e) {
    console.warn('[DB] 迁移失败 script_format 回填:', e.message)
  }

  // 2026-12-29：存量 actionIntent 主体类型回填。只补 subject 已在 characters 中的已入画主体；
  // 孤儿主体（群演/衣物/未入画人）保持缺失，由出片主体契约门要求重新规划，不猜类型。
  try {
    const intentRows = db.prepare("SELECT id, characters, action_intent_json FROM shots WHERE TRIM(COALESCE(action_intent_json,'')) <> ''").all()
    const updateIntent = db.prepare('UPDATE shots SET action_intent_json = ? WHERE id = ?')
    const castOf = (raw) => { try { const arr = JSON.parse(raw || '[]'); return Array.isArray(arr) ? arr.map((x) => String(x || '').trim().replace(/^@/, '')).filter(Boolean) : [] } catch { return [] } }
    let backfilledSubjectKind = 0
    const applySubjectKindBackfill = db.transaction(() => {
      for (const row of intentRows) {
        let intent = null
        try { intent = JSON.parse(row.action_intent_json || 'null') } catch { continue }
        if (!intent || typeof intent !== 'object' || Array.isArray(intent) || intent.subjectKind) continue
        const subject = String(intent.subject || '').trim().replace(/^@/, '')
        if (!subject || !castOf(row.characters).includes(subject)) continue
        intent.subjectKind = 'character'
        updateIntent.run(JSON.stringify(intent), row.id)
        backfilledSubjectKind += 1
      }
    })
    applySubjectKindBackfill()
    if (backfilledSubjectKind) console.log(`[DB] 迁移：actionIntent.subjectKind 回填 ${backfilledSubjectKind} 镜（仅补已入画角色；孤儿主体留缺失待重新规划）`)
  } catch (e) {
    console.warn('[DB] 迁移失败 actionIntent.subjectKind 回填:', e.message)
  }

  // 存量场景资产名规范化：剥离混入标题的内外景/时间元信息，并同步 shots.scene_assets 与
  // asset_states.asset_key。无法安全合并的同名冲突保持原名并告警，不猜测。
  try {
    const sceneRows = db.prepare("SELECT id, episode_id, title FROM scenes WHERE TRIM(COALESCE(title, '')) <> ''").all()
    const titleConflict = db.prepare('SELECT 1 AS x FROM scenes WHERE episode_id = ? AND title = ? AND id <> ? LIMIT 1')
    const renames = []
    for (const row of sceneRows) {
      const normalized = normalizeSceneAssetName(row.title)
      if (!normalized || normalized === row.title) continue
      if (titleConflict.get(row.episode_id, normalized, row.id)) continue
      renames.push({ id: row.id, episodeId: row.episode_id, oldName: row.title, newName: normalized })
    }
    const applySceneRenames = db.transaction(() => {
      const shotRows = db.prepare(`SELECT s.id, s.scene_assets
        FROM shots s
        JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
        WHERE ss.episode_id = ?`)
      const updateShotScenes = db.prepare('UPDATE shots SET scene_assets = ? WHERE id = ?')
      const stateTargetExists = db.prepare("SELECT 1 AS x FROM asset_states WHERE asset_type = 'scene' AND asset_key = ? LIMIT 1")
      const updateStateKey = db.prepare("UPDATE asset_states SET asset_key = ? WHERE asset_type = 'scene' AND asset_key = ?")
      for (const rename of renames) {
        db.prepare("UPDATE scenes SET title = ?, title_en = '' WHERE id = ?").run(rename.newName, rename.id)
        for (const shot of shotRows.all(rename.episodeId)) {
          let names = []
          try { const parsed = JSON.parse(shot.scene_assets || '[]'); names = Array.isArray(parsed) ? parsed : [] } catch { names = [] }
          if (!names.includes(rename.oldName)) continue
          const nextNames = names.map((name) => (name === rename.oldName ? rename.newName : name))
          updateShotScenes.run(JSON.stringify(nextNames), shot.id)
        }
        if (stateTargetExists.get(rename.newName)) {
          console.warn(`[DB] 场景状态键冲突，保留旧键待人工处理：${rename.oldName} -> ${rename.newName}`)
        } else {
          updateStateKey.run(rename.newName, rename.oldName)
        }
      }
    })
    if (renames.length) {
      applySceneRenames()
      console.log(`[DB] 迁移：已规范化 ${renames.length} 个场景资产名并同步镜头引用`)
    }
  } catch (e) {
    console.warn('[DB] 迁移失败 场景资产名规范化:', e.message)
  }

  // 存量分镜场回填剧本场关联：场号一致时映射是明确的；场号无法一一对应时保持空值，
  // 保留原有标题/顺序兜底，不猜测。
  try {
    db.exec(`UPDATE storyboard_scenes AS ss
      SET script_scene_id = (
        SELECT es.id FROM episode_script_scenes AS es
        WHERE es.episode_id = ss.episode_id AND es.scene_number = ss.scene_number
        LIMIT 1
      )
      WHERE COALESCE(ss.script_scene_id, 0) = 0
        AND EXISTS (
          SELECT 1 FROM episode_script_scenes AS es
          WHERE es.episode_id = ss.episode_id AND es.scene_number = ss.scene_number
        )`)
  } catch (e) {
    console.warn('[DB] 迁移失败 分镜场剧本关联回填:', e.message)
  }

  // 孤儿拍点绑定清理（2026-12-30）：清空分镜检查点曾漏删 shot_script_beats（shot_id 无外键级联），
  // 残留行不对应任何真实镜头，却会虚增剧本页拍点绑定数、让剧本合同机检误以为拍点仍被承接。
  // 启动时幂等清扫一次；正常保存/生成路径的 syncShotBeatBindings 也会做同样清扫。
  try {
    const orphanBinds = db.prepare('DELETE FROM shot_script_beats WHERE shot_id NOT IN (SELECT id FROM shots)').run()
    if (orphanBinds.changes) console.log(`[DB] 迁移：已清理 ${orphanBinds.changes} 条孤儿镜头拍点绑定`)
  } catch (e) {
    console.warn('[DB] 迁移失败 孤儿拍点绑定清理:', e.message)
  }

  // 2026-09-30：director_notes（用户规则·导演规格）全链路废弃——UI 无入口、仅孤儿 API 可写。
  // 存量库结构收口：列存在即删除，与新库（schema.sql 无此列）保持一致。
  try {
    const episodeCols = db.prepare('PRAGMA table_info(episodes)').all()
    if (episodeCols.some(c => c.name === 'director_notes')) {
      db.exec('ALTER TABLE episodes DROP COLUMN director_notes')
      console.log('[DB] 迁移：episodes 表删除 director_notes 字段')
    }
  } catch (e) {
    console.warn('[DB] 迁移失败 episodes.director_notes 删除:', e.message)
  }

  // 2026-10-23：年代锚点 / 世界锚卡 / 分集规划 / 因果与关系表四件套整体下线
  //（零使用 + 机检零命中）。存量库结构收口：删三张空表 + projects.era_anchor 列，
  // 与新库（schema.sql 无这些结构）保持一致。
  try {
    db.exec('DROP TABLE IF EXISTS world_anchor_cards')
    db.exec('DROP TABLE IF EXISTS series_plans')
    db.exec('DROP TABLE IF EXISTS causality_relation_tables')
    const projectCols = db.prepare('PRAGMA table_info(projects)').all()
    if (projectCols.some(c => c.name === 'era_anchor')) {
      db.exec('ALTER TABLE projects DROP COLUMN era_anchor')
      console.log('[DB] 迁移：projects 表删除 era_anchor 字段')
    }
    console.log('[DB] 迁移：年代锚/世界锚卡/分集规划/因果表四件套表已清理')
  } catch (e) {
    console.warn('[DB] 迁移失败 年代锚四件套清理:', e.message)
  }

  const missingShotUids = db.prepare("SELECT id FROM shots WHERE shot_uid IS NULL OR TRIM(shot_uid) = ''").all()
  const setShotUid = db.prepare('UPDATE shots SET shot_uid = ? WHERE id = ?')
  for (const row of missingShotUids) setShotUid.run(randomUUID(), row.id)

  // 2026-10-12：大白熊爪尖描述与参考图矛盾修正（数据订正，非 schema 迁移——migrations 数组
  // 只做 ALTER TABLE，文本替换走这里，与上方 shot_uid 回填同一约定）。
  // 实测依据：唯一形象锚点 uploads/asset-character-168-1791422971033.png 三视图中爪尖
  // 短钝、深灰棕、外露、与白毛对比清晰；而存量文本写「爪尖完全收进厚密长毛深处 /
  // claws fully sheathed and buried」，与锚点直接冲突——这是出片爪尖形态漂移的根因，
  // 即第 3 集评审报告（generated/_review/ep3-shot-1-1-1-3-review.html）冻结的爪部 v3 定稿。
  // 写法：SQLite replace() 按精确旧串替换，天然幂等（替换过的库不再含旧串，重复执行 0 行）。
  // 范围：project_characters 主档 + 各集 characters 同名行（实测 171/180/198），中英文同步。
  const clawFixes = [
    ['project_characters',
      '肉垫明显，爪尖完全收进厚密长毛深处，从表面只见圆润的爪面',
      '肉垫明显呈灰褐色哑光，每个趾端带一枚短钝的深灰棕色爪尖，与白毛对比清晰但相对爪面很小',
      'prominent paw pads and claws fully sheathed and buried deep within the thick fluffy fur',
      'prominent matte grey-brown paw pads, each toe tipped with a single short, blunt, dark grey-brown claw that contrasts clearly with the white fur while staying small relative to the paw surface'],
    ['characters',
      '肉垫明显，爪尖完全收进厚密长毛深处，从表面只见圆润的爪面',
      '肉垫明显呈灰褐色哑光，每个趾端带一枚短钝的深灰棕色爪尖，与白毛对比清晰但相对爪面很小',
      'prominent paw pads and claws fully sheathed and buried deep within the thick fluffy fur',
      'prominent matte grey-brown paw pads, each toe tipped with a single short, blunt, dark grey-brown claw that contrasts clearly with the white fur while staying small relative to the paw surface'],
  ]
  for (const [table, zhOld, zhNew, enOld, enNew] of clawFixes) {
    try {
      const r1 = db.prepare(`UPDATE ${table} SET description = replace(description, ?, ?) WHERE description LIKE '%' || ? || '%'`).run(zhOld, zhNew, zhOld)
      const r2 = db.prepare(`UPDATE ${table} SET description_en = replace(description_en, ?, ?) WHERE description_en LIKE '%' || ? || '%'`).run(enOld, enNew, enOld)
      if (r1.changes || r2.changes) console.log(`[DB] 订正：${table} 大白熊爪尖描述对齐参考图（zh ${r1.changes} 行 / en ${r2.changes} 行）`)
    } catch (e) {
      console.warn(`[DB] 订正失败 ${table} 爪尖描述:`, e.message)
    }
  }

  // ── 段内切重构（2026-10-13，任务#2）存量迁移："每镜 → 一段"（MOVE，主理人裁定不留冗余）──
  // 机械规则：每镜建一段（segment_number 按场内镜序、duration=镜时长），段级字段
  // （blocking_plan/overall_soundscape/non_diegetic_music/video_url/video_generated/
  //   video_refs_json/continuity_url/compiled_prompt/prompt_compiled_at/locked）
  // 从该镜搬入 segments，随后清空 shots 对应列并回写 segment_id。
  // 幂等：只迁 segment_id 为 NULL 的镜；重复执行 0 行。
  // 影响说明：前端在任务#5 完成前按镜读 video_url 会看不到成片（主理人已知悉并选择 MOVE）；
  // shots 的结构列保留至任务#4（出片链路改读段级后随死代码一并 DROP，不留双份）。
  try {
    const segCols = db.prepare('PRAGMA table_info(segments)').all()
    const shotCols = db.prepare('PRAGMA table_info(shots)').all()
    if (segCols.length && shotCols.find(c => c.name === 'segment_id')) {
      const unmigrated = db.prepare('SELECT COUNT(*) AS n FROM shots WHERE segment_id IS NULL').get().n
      if (unmigrated > 0) {
        const migrateTx = db.transaction(() => {
          const shots = db.prepare(`
            SELECT s.* FROM shots s
            WHERE s.segment_id IS NULL
            ORDER BY s.storyboard_scene_id, s.id
          `).all()
          const insertSeg = db.prepare(`
            INSERT INTO segments (storyboard_scene_id, segment_number, duration,
              blocking_plan, overall_soundscape, non_diegetic_music,
              video_url, video_generated, video_refs_json, continuity_url,
              compiled_prompt, prompt_compiled_at, locked)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `)
          const linkShot = db.prepare(`
            UPDATE shots SET segment_id = ?,
              blocking_plan = '', overall_soundscape = '', non_diegetic_music = '',
              video_url = '', video_generated = 0, video_refs_json = '', continuity_url = '',
              compiled_prompt = '', prompt_compiled_at = NULL, locked = 0
            WHERE id = ?
          `)
          let segNo = 0; let prevScene = null
          for (const s of shots) {
            if (s.storyboard_scene_id !== prevScene) { segNo = 1; prevScene = s.storyboard_scene_id } else { segNo += 1 }
            const r = insertSeg.run(
              s.storyboard_scene_id, segNo, s.duration ?? 0,
              s.blocking_plan ?? '', s.overall_soundscape ?? '', s.non_diegetic_music ?? 'N/A',
              s.video_url ?? '', s.video_generated ?? 0, s.video_refs_json ?? '', s.continuity_url ?? '',
              s.compiled_prompt ?? '', s.prompt_compiled_at ?? null, s.locked ?? 0
            )
            linkShot.run(r.lastInsertRowid, s.id)
          }
          return shots.length
        })
        const n = migrateTx()
        console.log(`[DB] 段内切迁移：${n} 镜各建一段，段级字段已 MOVE 入 segments`)
      }
    }
  } catch (e) {
    console.warn('[DB] 段内切存量迁移失败（不影响启动，需人工处理）:', e.message)
  }

  // ── 告警集号补链（2026-10-17 治本）────────────────────────────────────
  // system_alerts.episode_id 曾长期恒为 NULL：调用方写 `shot.episode_id ?? null`，
  // 而 shots 表物理上无此列 → 存进去就是空。界面按 `episode_id = ?` 过滤，导致
  // 39% 告警（23/59）在集内永不显示（集 8 实有 6 显示 0、集 32 实有 1 显示 0）。
  // 写入侧已在 alerts.js 的 recordAlert 入口收口补链；此处负责存量自愈。
  // 幂等：只补 episode_id IS NULL 且能反查到集的行，补完后再跑 0 行。
  try {
    const n = db.prepare(`
      UPDATE system_alerts SET episode_id = (
        SELECT ss.episode_id FROM shots s
        JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
        WHERE s.id = system_alerts.shot_id
      )
      WHERE episode_id IS NULL AND shot_id IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM shots s2
          JOIN storyboard_scenes ss2 ON ss2.id = s2.storyboard_scene_id
          WHERE s2.id = system_alerts.shot_id
        )
    `).run().changes
    if (n > 0) console.log(`[DB] 告警集号补链：${n} 条历史告警已回填所属集（此前在集内界面不可见）`)
  } catch (e) {
    console.warn('[DB] 告警集号补链失败（不影响启动）:', e.message)
  }

  // ── 告警存量清扫（2026-10-31 治本）────────────────────────────────────
  // 写入侧查重是瞬时判断，进程状态混乱时会失效（2026-10-30 同文案 ×3 落库实证），
  // 且历史删除集/镜时未清告警（现行删除端点已清，存量遗留约 40 条）。此处在每次启动
  // 做一次幂等兜底，让「未处置告警」集合始终可信：
  //   ① 孤儿清扫：引用的集已删除，或无集归属且镜已删除的未处置告警——界面永远无法
  //      归位展示，只会虚增横幅计数。处置而非删除，留 resolved_at 供审计。
  //   ② 重复折叠：同源+同文案+同集的未处置告警只留最新一条（与 alerts.js recordAlert
  //      查重同一不变式，兜住写入侧查重失效的存量）。
  try {
    // ④ 指纹回填（2026-11-01 议题化）：升级前入库的行没有指纹，按 alerts.js 同一算法补齐，
    // 使唯一索引与「已处置知悉抑制」对存量行同样生效。幂等：只补空指纹行，首轮后恒 0 行。
    const fpRows = db
      .prepare("SELECT id, source, episode_id, shot_id, scene_id, dedupe_key, message FROM system_alerts WHERE fingerprint IS NULL OR fingerprint = ''")
      .all()
    const setFp = db.prepare('UPDATE system_alerts SET fingerprint = ? WHERE id = ?')
    for (const r of fpRows) {
      setFp.run(
        computeAlertFingerprint({
          source: r.source,
          episodeId: r.episode_id,
          shotId: r.shot_id,
          sceneId: r.scene_id,
          dedupeKey: r.dedupe_key,
          message: r.message,
        }),
        r.id
      )
    }
    // ⑤ 重复折叠（按指纹，2026-11-01）：同指纹的未处置行只留最新一条（与 alerts.js recordAlert
    // 的唯一索引同一不变式，兜住升级前已落库的存量重复）。幂等：首轮后恒 0 行。
    const n4 = db.prepare(`
      UPDATE system_alerts SET resolved_at = ?
      WHERE (resolved_at IS NULL OR resolved_at = '')
        AND fingerprint <> ''
        AND id NOT IN (
          SELECT MAX(id) FROM system_alerts
          WHERE (resolved_at IS NULL OR resolved_at = '') AND fingerprint <> ''
          GROUP BY fingerprint
        )
    `).run(`${new Date().toISOString()} #fp-sweep`).changes
    const n1 = db.prepare(`
      UPDATE system_alerts SET resolved_at = ?
      WHERE (resolved_at IS NULL OR resolved_at = '')
        AND (
          (episode_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM episodes e WHERE e.id = system_alerts.episode_id))
          OR (episode_id IS NULL AND shot_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM shots s
            JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
            WHERE s.id = system_alerts.shot_id
          ))
        )
    `).run(`${new Date().toISOString()} #orphan-sweep`).changes
    const n2 = db.prepare(`
      UPDATE system_alerts SET resolved_at = ?
      WHERE (resolved_at IS NULL OR resolved_at = '')
        AND id NOT IN (
          SELECT MAX(id) FROM system_alerts
          WHERE (resolved_at IS NULL OR resolved_at = '')
          GROUP BY source, message, IFNULL(episode_id, -1)
        )
    `).run(`${new Date().toISOString()} #dup-sweep`).changes
    // ③ 来源下线清扫（2026-10-31）：已转入内部日志的来源（alerts.js INTERNAL_ALERT_SOURCES，
    //    db.js 不能反向 import alerts.js，此处显式同步该清单）不再属于用户告警，
    //    存量未处置一并处置，避免横幅残留。幂等：首轮后恒 0 行。
    const retiredSources = ['propImage', 'segmentPromptCharOverflow', 'imdCjkResidual']
    const n3 = db.prepare(`
      UPDATE system_alerts SET resolved_at = ?
      WHERE (resolved_at IS NULL OR resolved_at = '')
        AND source IN (${retiredSources.map(() => '?').join(',')})
    `).run(`${new Date().toISOString()} #retired-source`, ...retiredSources).changes
    if (n1 || n2 || n3 || n4) console.log(`[DB] 告警存量清扫：${n1} 条孤儿（引用的集/镜已删除）、${n2} 条重复未处置已折叠留最新、${n3} 条已下线来源（${retiredSources.join(' / ')}）已处置、${n4} 条同指纹重复已折叠留最新（指纹回填 ${fpRows.length} 行）`)
  } catch (e) {
    console.warn('[DB] 告警存量清扫失败（不影响启动）:', e.message)
  }

  const postMigrationIndexes = [
    `CREATE INDEX IF NOT EXISTS idx_system_alerts_scene ON system_alerts(scene_id)`,
    // 议题化告警（2026-11-01）：部分唯一索引保证「同指纹至多一行未处置」由数据库原子裁决
    // （多进程并发下也不重复，recordAlert 走 INSERT .. ON CONFLICT 消费它）。只覆盖已回填
    // 指纹的未处置行——已处置行不占指纹，复发时按新议题落新行。
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_system_alerts_fingerprint_open ON system_alerts(fingerprint)
      WHERE fingerprint <> '' AND (resolved_at IS NULL OR resolved_at = '')`,
    `DROP INDEX IF EXISTS idx_shots_shot_uid`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_shots_shot_uid ON shots(shot_uid) WHERE shot_uid IS NOT NULL AND TRIM(shot_uid) <> ''`,
    `CREATE INDEX IF NOT EXISTS idx_segments_scene ON segments(storyboard_scene_id)`,
    `CREATE INDEX IF NOT EXISTS idx_shots_segment ON shots(segment_id)`,
    // 任务#4：video_jobs.segment_id 由迁移数组补列，索引须在补列之后（放这里不放 schema.sql）
    `CREATE INDEX IF NOT EXISTS idx_video_jobs_segment ON video_jobs(segment_id, status)`,
    // ai_calls.run_id 由迁移数组补列，索引同样须在补列之后（2026-12-27 运行台账归因）。
    `CREATE INDEX IF NOT EXISTS idx_ai_calls_run ON ai_calls(run_id)`,
    // 集号唯一（同项目内，2026-12-24）：此前无约束，并发新增或异常路径可产生重复集号。
    // 存量已核对无重复；若某库仍有重复，本条创建失败只告警（上方 try/catch），不影响启动。
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_episodes_project_number ON episodes(project_id, episode_number)`,
  ]
  for (const sql of postMigrationIndexes) {
    try {
      db.exec(sql)
    } catch (e) {
      console.warn('[DB] 索引创建失败（不影响启动）:', e.message)
    }
  }

  const dropMigrations = [
    ['ai_calls', 'coins'],
    // L17/L3③（2026-10-10）：video_prompt_override 死字段清理——唯一消费者 V3 打斗通道
    // 已整体下线，全链路（读/写/恢复/前端映射）零引用，列存在即删除，与新库口径一致。
    ['shots', 'video_prompt_override'],
  ]
  for (const [table, column] of dropMigrations) {
    try {
      const cols = db.prepare(`PRAGMA table_info(${table})`).all()
      if (cols.find(c => c.name === column)) {
        db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`)
        console.log(`[DB] 迁移：${table} 表删除废弃列 ${column}`)
      }
    } catch (e) {
      console.warn(`[DB] 删列迁移失败 ${table}.${column}:`, e.message)
    }
  }

  // ── 批5 任务系统合一（2026-10-07）────────────────────────────────────────
  // 1) tasks 表退役：唯一写入方（generate-script 一键全流程）与唯一读取方（routes/tasks.js）
  //    同批迁移至 video_jobs（kind='full'）。tasks 行是瞬态任务状态（且全流程本就随进程死亡），
  //    迁移期 DROP 无续存损失。
  // 2) progress_snapshots 建表：progressBus 的 DB 唯一真相镜像（schema.sql 同批新增）。
  try {
    db.exec('DROP TABLE IF EXISTS tasks')
    db.exec(`CREATE TABLE IF NOT EXISTS progress_snapshots (
      episode_id INTEGER NOT NULL,
      task TEXT NOT NULL,
      payload TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (episode_id, task)
    )`)
  } catch (e) {
    console.warn('[DB] 迁移失败 tasks 退役 / progress_snapshots 建表:', e.message)
  }

  // bgm_cues（2026-10-18）：BGM Cue Sheet 的可执行子集（Skill post-music-sound-design 九列中
  // 只需「进出点 / 曲目 / 音量压混 / 淡入淡出 / 备注」——音乐类型、搜索词、情绪强度属设计层，
  // 不落库，避免把散文式设计稿塞进生产表）。无 cue = 沿用整片单曲循环（旧行为不变）。
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS bgm_cues (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      episode_id INTEGER NOT NULL,
      cue_no INTEGER NOT NULL,
      start_sec REAL NOT NULL DEFAULT 0,
      end_sec REAL NOT NULL DEFAULT 0,
      file TEXT NOT NULL DEFAULT '',
      volume REAL NOT NULL DEFAULT 0.22,
      fade_in_sec REAL NOT NULL DEFAULT 0.5,
      fade_out_sec REAL NOT NULL DEFAULT 1,
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )`)
    db.exec('CREATE INDEX IF NOT EXISTS idx_bgm_cues_ep ON bgm_cues(episode_id, cue_no)')
  } catch (e) {
    console.warn('[DB] 迁移失败 bgm_cues 建表:', e.message)
  }

  // director_styles（2026-10-22 L1）：画风锁 74 卡候选库
  // 数据源 = skill V7.4.20 references/style-bible/director-style-catalog-74.md 精编。
  // 选项层用名字（用户看到"王家卫"），交付层绝对不写（C23d1）。
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS director_styles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      style_key TEXT NOT NULL UNIQUE,
      label TEXT NOT NULL,
      label_en TEXT DEFAULT '',
      archetype TEXT DEFAULT '',
      region TEXT DEFAULT '',
      one_liner TEXT DEFAULT '',
      ai_landing TEXT DEFAULT 'A',
      translatable_params TEXT DEFAULT '',
      slots_json TEXT DEFAULT '',
      combat_fit TEXT DEFAULT '',
      banned_keys TEXT DEFAULT '',
      source TEXT DEFAULT 'SYSTEM',
      sort_order INTEGER DEFAULT 0,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )`)
    db.exec('CREATE INDEX IF NOT EXISTS idx_director_styles_region ON director_styles(region)')
    db.exec('CREATE INDEX IF NOT EXISTS idx_director_style_archetype ON director_styles(archetype)')
  } catch (e) {
    console.warn('[DB] 迁移失败 director_styles 建表:', e.message)
  }


  // plot_deduction_grids（2026-10-23 §3.2）：剧情分镜格（推演宫格）·每场一张
  // 对齐 skill plot-deduction-grid.md；与故事板图（每段一张动作相位图）不同——
  // 一场戏的连续叙事瞬间（3×3/2×3/2×2），不占视频投喂素材槽
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS plot_deduction_grids (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      storyboard_scene_id INTEGER NOT NULL,
      layout TEXT DEFAULT '3x3',
      prompt TEXT DEFAULT '',
      image_url TEXT DEFAULT '',
      meta_json TEXT DEFAULT '',
      content_fp TEXT DEFAULT '',
      exemption_reason TEXT DEFAULT '',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (storyboard_scene_id) REFERENCES storyboard_scenes(id) ON DELETE CASCADE
    )`)
    db.exec('CREATE INDEX IF NOT EXISTS idx_plot_grids_scene ON plot_deduction_grids(storyboard_scene_id)')
  } catch (e) {
    console.warn('[DB] 迁移失败 plot_deduction_grids 建表:', e.message)
  }

  // shot_text_cards（2026-10-23 §3.3）：SHOT_TEXT 卡（分镜线稿卡）·每镜一张
  // 顶部俯视走位平面图 + 下方逐镜卡；不进投喂/不入资产图册/不占素材槽
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS shot_text_cards (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      segment_id INTEGER NOT NULL,
      shot_id INTEGER NOT NULL,
      topview_url TEXT DEFAULT '',
      topview_prompt TEXT DEFAULT '',
      shotcard_url TEXT DEFAULT '',
      shotcard_prompt TEXT DEFAULT '',
      meta_json TEXT DEFAULT '',
      content_fp TEXT DEFAULT '',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (segment_id) REFERENCES segments(id) ON DELETE CASCADE,
      FOREIGN KEY (shot_id) REFERENCES shots(id) ON DELETE CASCADE
    )`)
    db.exec('CREATE INDEX IF NOT EXISTS idx_shot_text_cards_segment ON shot_text_cards(segment_id)')
    db.exec('CREATE INDEX IF NOT EXISTS idx_shot_text_cards_shot ON shot_text_cards(shot_id)')
  } catch (e) {
    console.warn('[DB] 迁移失败 shot_text_cards 建表:', e.message)
  }

  // 世界锚卡 / 因果与关系表 / 分集规划三张表已于 2026-10-23 整体下线，
  // 建表代码移除（见上方 DROP 迁移）。新库不再创建这些结构。

  const deferredIndexes = [
    ['idx_characters_project_char', 'characters', 'project_character_id'],
    ['idx_project_characters_ip', 'project_characters', 'ip_character_id'],
    ['idx_ip_characters_ip', 'ip_characters', 'ip_id'],
    ['idx_props_episode', 'props', 'episode_id'],
    ['idx_storyboard_scenes_episode', 'storyboard_scenes', 'episode_id'],
  ]
  for (const [name, table, column] of deferredIndexes) {
    try {
      const cols = db.prepare(`PRAGMA table_info(${table})`).all()
      if (!cols.find((c) => c.name === column)) continue
      db.exec(`CREATE INDEX IF NOT EXISTS ${name} ON ${table}(${column})`)
    } catch (e) {
      console.warn(`[DB] 索引创建失败 ${name}:`, e.message)
    }
  }

  // shot_versions.shot_number 自愈回填：历史版本首次升级时按 shot_id 关联当前镜号补值
  // 仅补空值，不动已有值（避免覆盖掉重排前的真实镜号）
  try {
    const svCols = db.prepare('PRAGMA table_info(shot_versions)').all()
    if (svCols.find((c) => c.name === 'shot_number')) {
      const r = db.prepare(
        `UPDATE shot_versions SET shot_number = COALESCE((
           SELECT s.shot_number FROM shots s WHERE s.id = shot_versions.shot_id
         ), '')
         WHERE shot_number IS NULL OR shot_number = ''`
      ).run()
      if (r.changes) console.log(`[DB] 回填 shot_versions.shot_number：${r.changes} 行`)
    }
  } catch (e) {
    console.warn('[DB] shot_versions.shot_number 回填失败（不影响启动）:', e.message)
  }

  applyRetentionPolicy()

  console.log('[DB] 数据库初始化完成:', config.db.path)
  return db
}

export function getDB() {
  if (!db) initDB()
  return db
}

// 参数绑定兼容两种写法：
//   1) 位置参数 —— 传数组，展开后按 ? 顺序绑定（绝大多数调用）；
//   2) 命名参数 —— 传对象（如 { id, shot_id, ... } 对应 SQL 里的 @id/@shot_id），
//      必须整体透传给 better-sqlite3，不能展开。
// 早期实现无条件 `...params`，一旦调用方传对象就会抛
// `TypeError: Spread syntax requires ...iterable[Symbol.iterator] to be a function`
//（出片建单 createVideoJob 曾因此整条提交失败）。
// 用 Array.isArray 判定：数组走展开（含默认空数组），其余（对象）整体透传给 better-sqlite3 作命名参数。
function hasPositionalBindings(params) {
  return Array.isArray(params)
}

export function query(sql, params = []) {
  const stmt = getDB().prepare(sql)
  return hasPositionalBindings(params) ? stmt.all(...params) : stmt.all(params ?? {})
}

export function queryOne(sql, params = []) {
  const stmt = getDB().prepare(sql)
  return hasPositionalBindings(params) ? stmt.get(...params) : stmt.get(params ?? {})
}

export function execute(sql, params = []) {
  const stmt = getDB().prepare(sql)
  return hasPositionalBindings(params) ? stmt.run(...params) : stmt.run(params ?? {})
}

export function transaction(fn) {
  const tx = getDB().transaction(fn)
  return tx()
}
