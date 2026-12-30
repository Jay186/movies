
CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL DEFAULT '新项目',
  theme TEXT DEFAULT '',
  art_style TEXT DEFAULT '',
  aspect_ratio TEXT DEFAULT '9:16 (Portrait Widescreen)',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 项目级剧本舞台说明标签：这些标签不会被解析成角色或说话人。
-- 用户可在剧本页调整，属于结构化判断依据，不写死在解析代码里。
CREATE TABLE IF NOT EXISTS project_script_meta_labels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL,
  label TEXT NOT NULL,
  sort_order INTEGER DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(project_id, label),
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_script_meta_labels_project ON project_script_meta_labels(project_id, sort_order);

CREATE TABLE IF NOT EXISTS episodes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL,
  episode_number INTEGER DEFAULT 1,
  title TEXT DEFAULT '',
  script_content TEXT DEFAULT '',
  script_confirmed INTEGER DEFAULT 0,
  storyboard_confirmed INTEGER DEFAULT 0,
  ai_chat_history TEXT DEFAULT '[]',
  storyboard_source TEXT DEFAULT 'unknown',
  -- 统一剧本生产链路：正文与结构化分场同一版本，二者任一变化都会使下游过期。
  script_source TEXT DEFAULT 'edited',
  script_raw_content TEXT DEFAULT '',
  script_format TEXT DEFAULT '',
  outline_version INTEGER DEFAULT 0,
  outline_confirmed INTEGER DEFAULT 0,
  confirmed_outline_version INTEGER DEFAULT 0,
  -- 整本导入分集的集首衔接方式：scene=换场/普通开场（不接上集末镜，默认现状）、continuous=紧接上场连戏、gap=隔了一段时间。
  opening_mode TEXT NOT NULL DEFAULT 'scene',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
);

-- 剧本分场大纲（区别于 scenes 物理场景资产）：每场保留稳定键、原文与制片拆解，
-- 资产提取和分镜通过 stable_key/id 关联，不再按标题或顺序猜测。
CREATE TABLE IF NOT EXISTS episode_script_scenes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  episode_id INTEGER NOT NULL,
  stable_key TEXT NOT NULL DEFAULT '',
  scene_number INTEGER NOT NULL DEFAULT 1,
  title TEXT DEFAULT '',
  summary TEXT DEFAULT '',
  purpose TEXT DEFAULT '',
  set_type TEXT DEFAULT '',
  location TEXT DEFAULT '',
  time TEXT DEFAULT '',
  weather TEXT DEFAULT '',
  cast_json TEXT DEFAULT '[]',
  props_json TEXT DEFAULT '[]',
  breakdown_json TEXT DEFAULT '[]',
  source_text TEXT DEFAULT '',
  source_start INTEGER DEFAULT 0,
  source_end INTEGER DEFAULT 0,
  heading_kind TEXT DEFAULT '',
  parse_method TEXT DEFAULT 'auto',
  -- 五节拍（钩子/建立/升级/转折/高潮）：对齐 manju-laoli episode-structure-rules.md。
  -- AI 生成剧本时场标下「节拍：」元信息行标注，解析提取落此列；分场面板可改；
  -- 分镜生成读此列做镜头密度与时长分配软引导。取值域见 ai/beatTypes.js（领域枚举，
  -- 非业务词表）。空=未标注，不参与分镜软引导。尾钩不单列枚举（集尾留钩子由分镜
  -- 提示词既有规则覆盖）。
  beat TEXT DEFAULT '',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(episode_id, stable_key),
  FOREIGN KEY (episode_id) REFERENCES episodes(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_script_scenes_episode ON episode_script_scenes(episode_id, scene_number);

-- 剧本拍点（2026-11-12 批次1）：把剧本正文解析出的动作/台词/定格行落成有稳定身份的结构化行，
-- 作为「剧本=合同」语义机检（覆盖/禁增/终局闭环）的事实源。与既有两套「beat」概念无关：
--   · episode_script_scenes.beat / ai/beatTypes.js = 场级叙事节拍（钩子/建立/…/高潮）
--   · shots.beat_id = 分镜结构分组键（每镜一个组）
-- 本表是行级拍点：kind=action/dialogue/freeze；beat_key 由 stable_key+kind+归一化正文哈希派生
-- （确定性：行移动不变键、正文一改换键、同文重复行带序号）。episode_script_scenes 每次保存
-- DELETE+重 INSERT 会换 id，故本表锚定 (episode_id, stable_key)，不引用 scene id。
CREATE TABLE IF NOT EXISTS episode_script_beats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  episode_id INTEGER NOT NULL,
  stable_key TEXT NOT NULL DEFAULT '',
  beat_key TEXT NOT NULL,
  ordinal INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL DEFAULT 'action',
  source_text TEXT NOT NULL DEFAULT '',
  source_start INTEGER DEFAULT 0,
  source_end INTEGER DEFAULT 0,
  actors_json TEXT DEFAULT '[]',
  -- 行内语义事实（批次2）：[{factId, kind, type, subject, object?, evidence, required}]，
  -- evidence 必须是 source_text 子串；抽取与核对流程维护，行级解析只保 identities。
  requirements_json TEXT DEFAULT '[]',
  review_status TEXT DEFAULT 'auto',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(episode_id, stable_key, beat_key),
  FOREIGN KEY (episode_id) REFERENCES episodes(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_script_beats_episode ON episode_script_beats(episode_id, stable_key, ordinal);

-- 镜头↔剧本拍点多对多绑定（批次2 起由分镜计划层 scriptBeatIds 显式写入并持久化；
-- 批次1 的 span↔拍点回映射是纯函数计算，不落此表）。
CREATE TABLE IF NOT EXISTS shot_script_beats (
  shot_id INTEGER NOT NULL,
  beat_id INTEGER NOT NULL,
  coverage_role TEXT DEFAULT 'primary',
  ordinal INTEGER DEFAULT 0,
  PRIMARY KEY (shot_id, beat_id),
  FOREIGN KEY (beat_id) REFERENCES episode_script_beats(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS scenes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  episode_id INTEGER NOT NULL,
  scene_number INTEGER DEFAULT 1,
  title TEXT DEFAULT '',
  summary TEXT DEFAULT '',
  location TEXT DEFAULT '',
  time_of_day TEXT DEFAULT '',
  prop_names TEXT DEFAULT '[]',
  space_type TEXT DEFAULT '',
  space_evidence TEXT DEFAULT '',
  spatial_context TEXT DEFAULT '',
  gen_context TEXT DEFAULT '',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (episode_id) REFERENCES episodes(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS characters (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  episode_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  role TEXT DEFAULT '配角',
  description TEXT DEFAULT '',
  name_en TEXT DEFAULT '',
  description_en TEXT DEFAULT '',
  description_en_source_fp TEXT DEFAULT '',
  appearance TEXT DEFAULT '',
  appearance_version INTEGER DEFAULT 1,
  image_url TEXT DEFAULT '',
  color TEXT DEFAULT '#6b9bd1',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (episode_id) REFERENCES episodes(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS ip_characters (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  role TEXT DEFAULT '主角',
  description TEXT DEFAULT '',
  appearance TEXT DEFAULT '',
  image_url TEXT DEFAULT '',
  audio_url TEXT DEFAULT '',
  color TEXT DEFAULT '#6b9bd1',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS ips (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,          
  aliases TEXT DEFAULT '',            
  worldview TEXT DEFAULT '',          
  art_style TEXT DEFAULT '',          
  palette TEXT DEFAULT '',            
  voice_bind TEXT DEFAULT '',         
  relations TEXT DEFAULT '',          
  forbidden TEXT DEFAULT '',          
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS project_characters (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  role TEXT DEFAULT '配角',
  description TEXT DEFAULT '',
  appearance TEXT DEFAULT '',
  image_url TEXT DEFAULT '',
  audio_url TEXT DEFAULT '',
  color TEXT DEFAULT '#6b9bd1',
  description_en_source_fp TEXT DEFAULT '',
  anti_drift_en TEXT DEFAULT '',
  -- 造型体系（designSystemTypes.js 取值域）：写实比例 / 半写实 / 卡通Q版 / 拟物。
  -- 结构化学段而非从 anti_drift 文本反推——同段互斥判定与出片仲裁句都读这一列。
  design_system TEXT DEFAULT '',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS props (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  episode_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  description TEXT DEFAULT '',
  owner TEXT DEFAULT '', 
  image_url TEXT DEFAULT '',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (episode_id) REFERENCES episodes(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS storyboard_scenes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  episode_id INTEGER NOT NULL,
  scene_number INTEGER DEFAULT 1,
  title TEXT DEFAULT '',
  -- 对应 episode_script_scenes.id；存量为空时保留旧标题/顺序匹配，不强制迁移。
  script_scene_id INTEGER,
  -- 本场使用的场景内部位置引用；不另定义房间布局或空间组。
  location_refs_json TEXT DEFAULT '',
  grid_image_url TEXT DEFAULT '', 
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (episode_id) REFERENCES episodes(id) ON DELETE CASCADE
);

-- 段（2026-10-13 段内切重构·任务#2）：H3 官方段内切模式的生成/成片单元。
-- 一场 = N 段，一段 = 1 次视频生成（≤15s，含 [Shot 1..k] 多次切镜），
-- 镜降级为段内切点信息（切点秒数/景别/运镜/内容/锚图，见 shots.segment_id）。
-- 段是创作/生成/成片三重单元：走位/声景/配乐/成片/锁定挂段级；
-- 跨段连续性靠上一段末帧接力（continuity_url，由任务#4 出片链路产出）。
CREATE TABLE IF NOT EXISTS segments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  storyboard_scene_id INTEGER NOT NULL,
  segment_number INTEGER DEFAULT 1,
  duration INTEGER DEFAULT 0,
  -- 段级站位（2026-10-17 对齐 Skill 段级站位纪律）：@角色 位置描述 + 轴线声明，中文原文。
  blocking_plan TEXT DEFAULT '',
  -- 段级站位英文版（2026-10-18 镜句化）：逐角色英文画面语句，格式 `中文名: English sentence;中文名: ...`。
  -- 出片装配器按 shot.characters 织入对应 [Shot N] 段落（替代旧 `blocking_plan:` 中文尾段）；
  -- 由 ai/shotEnglish.js syncSegmentBlockingEn 按下行指纹懒同步（编译期判 stale 才调 LLM）。
  blocking_plan_en TEXT DEFAULT '',
  -- blocking_plan 中文源 sha256（shots.english_source_fp 同款机制）：中文改了即判 stale 触发重翻。
  blocking_en_source_fp TEXT DEFAULT '',
  -- 段级声景/配乐英文版（2026-10-29）：与 blocking_plan_en 同口径，段级中文源是唯一权威，
  -- 出片装配器优先消费这两个字段；sound_en_source_fp 锁「两个中文源 + 翻译提示词版本」。
  overall_soundscape_en TEXT DEFAULT '',
  non_diegetic_music_en TEXT DEFAULT '',
  sound_en_source_fp TEXT DEFAULT '',
  overall_soundscape TEXT DEFAULT '',
  non_diegetic_music TEXT DEFAULT 'N/A',
  video_url TEXT DEFAULT '',
  video_generated INTEGER DEFAULT 0,
  -- 出片资产快照：语义同 shots.video_refs_json（出片成功时记录实际引用的角色/场景/道具）
  video_refs_json TEXT DEFAULT '',
  -- 故事板面板链（2026-10-18 · Skill storyboard-sheet-template）：段级 N 格 CLEAN_GRID 图
  storyboard_sheet_url TEXT DEFAULT '',
  -- 面板规划快照（相位/机位/演员/格数/版式），供复核与"分镜改了要重绘"的过时判定
  storyboard_sheet_meta TEXT DEFAULT '',
  -- 跨段接力用的本段末帧（extractLastFrameForContinuity 产出，任务#4 接入）
  continuity_url TEXT DEFAULT '',
  compiled_prompt TEXT DEFAULT '',
  prompt_compiled_at DATETIME,
  locked INTEGER DEFAULT 0,
  -- 契约扫描（段级门，任务#3 接入）：JSON {scannedAt, errors, warnings}
  contract_issues_json TEXT DEFAULT '',
  -- 段级返工门（任务#6，2026-10-14）：语义同 shots.retry_count/retry_feedback——
  -- 段任务重出的计数与反馈落段自身，不再借段首镜的镜级计数（借镜计数 = 段重出永不涨计数、
  -- retryGate 失效；且镜任务失败会误挡段出片）。
  retry_count INTEGER DEFAULT 0,
  retry_feedback TEXT DEFAULT '',
  -- 成片内容指纹（设计修订 v2 · 改动③，2026-10-14）：出片成功时落，加载时与当前内容比对。
  -- 段内镜内容（描述/动作/末帧/台词/时长）或段级声景/配乐任一变动 → 指纹变化 → 「成片过时」。
  -- 空 = 存量成片无记录（角标不显示，不出假阳性）。计算函数：ai/shared.js computeSegmentContentFp。
  video_content_fp TEXT DEFAULT '',
  -- 用户看片记录绑定产物及输入版本；改变依赖后派生为待复核，不冒充视觉质检通过。
  video_review_json TEXT DEFAULT '',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (storyboard_scene_id) REFERENCES storyboard_scenes(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS shots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  storyboard_scene_id INTEGER NOT NULL,
  -- 段内切（2026-10-13）：本镜所属段。存量迁移"每镜一段"后全部非空；
  -- 新数据由两段式分镜（任务#3）按段写入。外键约束靠应用层维护
  -- （与 related_shot_id 同既有惯例，迁移数组无法补 FOREIGN KEY）。
  segment_id INTEGER,
  shot_number TEXT DEFAULT '',
  duration INTEGER DEFAULT 8,
  description TEXT DEFAULT '',
  characters TEXT DEFAULT '[]', 
  scene_assets TEXT DEFAULT '[]',
  prop_assets TEXT DEFAULT '[]',
  storyboard_url TEXT DEFAULT '',
  frame_url TEXT DEFAULT '',
  frame_url2 TEXT DEFAULT '', 
  continuity_url TEXT DEFAULT '', 
  keyframe_url TEXT DEFAULT '', 
  seam_check TEXT DEFAULT '', 
  blocking_url TEXT DEFAULT '',
  video_url TEXT DEFAULT '',
  video_generated INTEGER DEFAULT 0,
  -- L3②（2026-10-10）出片资产快照：出片成功时记录本镜实际引用的角色/场景/道具
  -- （名字+图片 URL+进 prompt 的英文字段），分镜接口据此与当前资产比对得出
  -- videoStale（"资产已变更，此成片过时"角标）。纯字符串比对，不做文件哈希。
  -- 空串 = 存量成片（无记录，角标不显示）；作废成片时一并清空。
  video_refs_json TEXT DEFAULT '',
  -- L3③（2026-10-10）资产 ID 契约：名字数组（characters/scene_assets/prop_assets）的
  -- 稳定身份副本，与名字数组按位置对齐（未匹配的位为 null）。角色存
  -- project_character_id（主档身份，与 mergeMasterIntoEpisodeCharacters/pushRef
  -- assetId 同口径），场景/道具存本表行 id。出片编译 ID 优先、名字兜底；
  -- 资产改名传播按 ID 定位。空串 = 未回填的旧数据（退化为纯名字匹配，行为同旧版）。
  -- ★ 三列命名空间不同（历史约定，2026-10-11 主理人裁定：不要顺手统一）：
  --   character_ids_json = project_characters.id；scene_ids_json / prop_ids_json = 本集
  --   scenes/props 表行 id。统一要迁全库 + 前端，成本高风险大，且会同时改坏
  --   compileShot.createRefCollector 里各按各命名空间的三处匹配。显式化靠本注释，不加列。
  character_ids_json TEXT DEFAULT '',
  scene_ids_json TEXT DEFAULT '',
  prop_ids_json TEXT DEFAULT '',
  shot_type TEXT DEFAULT '',
  start_time INTEGER DEFAULT 0,
  end_time INTEGER DEFAULT 0,
  action_note TEXT DEFAULT '',
  sound_effects TEXT DEFAULT '',
  dialogue TEXT DEFAULT '',
  camera_movement TEXT DEFAULT '',
  camera_angle TEXT DEFAULT '', 
  overall_soundscape TEXT DEFAULT '',
  non_diegetic_music TEXT DEFAULT '',
  integrated_multimodal_description TEXT DEFAULT '',
  blocking_plan TEXT DEFAULT '', 
  final_frame TEXT DEFAULT '',
  locked INTEGER DEFAULT 0,
  purpose TEXT DEFAULT '',
  goal TEXT DEFAULT '',
  emotion_tone TEXT DEFAULT '',
  -- 情绪锚点（2026-10-21 · 情绪对齐三步方案）：每镜挂 E01~E15 情境 ID（清单与
  -- decision-rules.md 同源），生成期契约要求填写、机检核销（EMOTION_ANCHOR_INVALID
  -- error + QG_EMOTION_FLAT_SEGMENT/QG_EMOTION_NO_FACIAL_EVIDENCE 两条 warn）。
  emotion_anchor TEXT DEFAULT '',
  info_points TEXT DEFAULT '[]',
  world_state_in TEXT DEFAULT '',
  world_state_out TEXT DEFAULT '',
  world_state_in_en TEXT DEFAULT '',
  world_state_out_en TEXT DEFAULT '',
  -- 末帧状态结构化单一事实源（P1 第一刀 · 2026-11-09）：LLM 只输出 finalState 数组
  -- （name/side/posture/facing/holding，见 ai/renderFinalState.js），三列文本
  -- （world_state_out / world_state_out_en / final_frame）由渲染器确定性生成。
  -- 空串 = 旧链路（LLM 手写三列文本），双轨兼容；试点路径 = 单镜重生成 regenerateShot。
  final_state_json TEXT DEFAULT '',
  -- 可选结构化进镜态；空串是历史未核对，不从末态或文本补造。
  initial_state_json TEXT DEFAULT '',
  -- 单镜动作意图：subject/action/target/causeSpan；反应仍由 goal、结果仍由 final_state_json 承载。
  action_intent_json TEXT DEFAULT '',
  -- 分镜英文版（2026-10-01）：与资产 nameEn/descriptionEn 同模型——英文是分镜数据的一部分，
  -- 分镜生成/保存时产出，出片直接读取，不再是出片期才翻译的过程产物。
  description_en TEXT DEFAULT '',
  action_note_en TEXT DEFAULT '',
  soundscape_en TEXT DEFAULT '',
  music_en TEXT DEFAULT '',
  tone_en TEXT DEFAULT '',
  -- 情绪基调英文副本（2026-10-18 治本）：emotion_tone 是自由文本，策展词表只覆盖约两成，
  -- 与其余英文列同模式——分镜期产出、出片期优先消费、缺字段回落翻译。
  emotion_tone_en TEXT DEFAULT '',
  english_source_fp TEXT DEFAULT '',
  shot_role TEXT DEFAULT '',
  related_shot_id INTEGER,
  script_span TEXT DEFAULT '',
  version INTEGER DEFAULT 1,
  parent_id INTEGER,
  edited_by TEXT DEFAULT '',
  anchor_refs_snapshot TEXT DEFAULT '',
  field_sources_json TEXT DEFAULT '{}',
  shot_uid TEXT DEFAULT '',
  beat_id TEXT DEFAULT '',
  coverage_id TEXT DEFAULT '',
  relation_type TEXT DEFAULT '',
  related_shots_json TEXT DEFAULT '[]',
  composition TEXT DEFAULT '',
  lens TEXT DEFAULT '',
  depth_of_field TEXT DEFAULT '',
  -- 机位几何统一（Phase 0.5）：本镜相机在归一化俯视坐标系下的确定性推算结果（JSON，见 cameraPlanner.js）
  camera_json TEXT DEFAULT '',
  transition_in TEXT DEFAULT '',
  transition_out TEXT DEFAULT '',
  color_lighting TEXT DEFAULT '',
  camera_elevation TEXT DEFAULT '',
  space_type TEXT DEFAULT '',
  space_evidence TEXT DEFAULT '',
  prompt_provider_id TEXT DEFAULT '',
  compiled_prompt TEXT DEFAULT '',
  prompt_compiled_at DATETIME,
  video_semantics_json TEXT DEFAULT '',
  video_semantics_status TEXT DEFAULT 'needs_compile',
  video_semantics_version INTEGER DEFAULT 0,
  video_semantics_source_fingerprint TEXT DEFAULT '',
  video_semantics_error TEXT DEFAULT '',
  video_semantics_compiled_at DATETIME,
  -- W2 治理：契约扫描（R1主体在场/R2机位查重/R3表演下限）按镜回写，JSON {scannedAt, errors, warnings}
  contract_issues_json TEXT DEFAULT '',
  -- 剧本合同化（2026-11-12 批次2b）：本镜必须表达的剧本事实的承载声明 / 角色间关系
  -- （finalState.facing 只对镜头，装不下「一二背对布布」这类角色对角色关系）/ 在场形态
  -- （partial+sameInstance 治「过肩局部被整只复制成第二实例」）。结构列，编译期由
  -- ai/shotSemantics.js 确定性渲染中英文，不设 _en 副本。
  shot_fact_bindings_json TEXT DEFAULT '',
  shot_relations_json TEXT DEFAULT '',
  character_presence_json TEXT DEFAULT '',
  visible_scope TEXT DEFAULT '',
  -- 表演性人声（2026-11-18 用户拍板启用）：台词之外的表演性人声（喘息/惊呼/低鸣/啜泣）。
  -- 契约必产字段，此前无列、落库即丢。翻译时并入声景源（与 sound_effects 同车），不设 _en 列。
  human_voice TEXT DEFAULT '',
  timing_plan_json TEXT DEFAULT '',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (storyboard_scene_id) REFERENCES storyboard_scenes(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS shot_prompt_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  episode_id INTEGER NOT NULL,
  shot_id INTEGER NOT NULL,
  shot_version INTEGER NOT NULL DEFAULT 1,
  semantic_fingerprint TEXT NOT NULL DEFAULT '',
  reference_set_json TEXT NOT NULL DEFAULT '{}',
  provider_id TEXT NOT NULL DEFAULT '',
  workflow_id TEXT NOT NULL DEFAULT '',
  template_version TEXT NOT NULL DEFAULT '',
  generation_params_json TEXT NOT NULL DEFAULT '{}',
  retry_feedback_hash TEXT NOT NULL DEFAULT '',
  retry_feedback_text TEXT NOT NULL DEFAULT '',
  input_fingerprint TEXT NOT NULL,
  compiled_prompt TEXT NOT NULL,
  compile_status TEXT NOT NULL DEFAULT 'ready',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (episode_id) REFERENCES episodes(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_prompt_snapshot_shot_fingerprint ON shot_prompt_snapshots(shot_id, input_fingerprint, id);

-- 生产质量快照：只记录阶段、触发方式、版本与错误码计数，不存完整剧本/提示词/敏感配置。
CREATE TABLE IF NOT EXISTS quality_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  episode_id INTEGER NOT NULL,
  stage TEXT NOT NULL,
  trigger_type TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'unknown',
  outline_version INTEGER DEFAULT 0,
  storyboard_source TEXT DEFAULT '',
  error_count INTEGER DEFAULT 0,
  warning_count INTEGER DEFAULT 0,
  issue_counts_json TEXT DEFAULT '{}',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (episode_id) REFERENCES episodes(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_quality_snapshots_episode_stage ON quality_snapshots(episode_id, stage, id);

CREATE TABLE IF NOT EXISTS shot_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shot_id INTEGER NOT NULL,
  episode_id INTEGER NOT NULL,
  storyboard_scene_id INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  edited_by TEXT DEFAULT '',
  reason TEXT DEFAULT '',
  snapshot TEXT NOT NULL DEFAULT '{}',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (episode_id) REFERENCES episodes(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_shot_versions_shot ON shot_versions(shot_id, version);

-- tasks 表已退役（2026-10-07 批5 任务系统合一）：一键全流程任务并入 video_jobs（kind='full'），
-- 由迁移逻辑对存量库执行 DROP TABLE IF EXISTS tasks。

CREATE TABLE IF NOT EXISTS style_categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category_key TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  label_en TEXT DEFAULT '',
  sort_order INTEGER DEFAULT 0,
  source TEXT DEFAULT 'SYSTEM'
);

CREATE TABLE IF NOT EXISTS style_presets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category_key TEXT NOT NULL,
  preset_key TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  label_en TEXT DEFAULT '',
  label_ja TEXT DEFAULT '',
  label_ko TEXT DEFAULT '',
  emoji TEXT DEFAULT '',
  prompt TEXT DEFAULT '',
  prompt_en TEXT DEFAULT '',
  slots_json TEXT DEFAULT '',
  slots_en_json TEXT DEFAULT '',
  cover_path TEXT DEFAULT '',
  sort_order INTEGER DEFAULT 0,
  source TEXT DEFAULT 'SYSTEM',
  FOREIGN KEY (category_key) REFERENCES style_categories(category_key) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_styles_category ON style_presets(category_key);

CREATE INDEX IF NOT EXISTS idx_episodes_project ON episodes(project_id);
CREATE INDEX IF NOT EXISTS idx_scenes_episode ON scenes(episode_id);
CREATE INDEX IF NOT EXISTS idx_characters_episode ON characters(episode_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_project_characters_unique ON project_characters(project_id, name);
CREATE INDEX IF NOT EXISTS idx_shots_storyboard ON shots(storyboard_scene_id);

CREATE TABLE IF NOT EXISTS ai_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  kind TEXT NOT NULL,             
  model TEXT DEFAULT '',          
  episode_id INTEGER,
  run_id TEXT DEFAULT '',
  task TEXT DEFAULT '',
  in_tokens INTEGER,              
  out_tokens INTEGER,             
  frames INTEGER,                 
  latency_ms INTEGER,             
  success INTEGER DEFAULT 0,      
  error_family TEXT DEFAULT '',   
  error_msg TEXT DEFAULT '',
  prompt TEXT DEFAULT '',
  -- W2 治理：AI 调用入参快照（审计留痕，配合 prompt 列还原完整请求）
  payload TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_ai_calls_created ON ai_calls(created_at);
CREATE INDEX IF NOT EXISTS idx_ai_calls_episode ON ai_calls(episode_id);
CREATE INDEX IF NOT EXISTS idx_ai_calls_kind ON ai_calls(kind);

CREATE TABLE IF NOT EXISTS system_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  level TEXT NOT NULL DEFAULT 'error',   
  source TEXT NOT NULL,                  
  episode_id INTEGER,
  shot_id INTEGER,
  shot_number TEXT DEFAULT '',           
  scene_id INTEGER,
  scene_number TEXT DEFAULT '',          
  message TEXT NOT NULL,
  detail TEXT DEFAULT '',
  resolved_at TEXT DEFAULT '',
  dedupe_key TEXT DEFAULT '',
  fingerprint TEXT DEFAULT '',
  occurrences INTEGER DEFAULT 1,
  first_seen_at TEXT DEFAULT '',
  last_seen_at TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_system_alerts_unresolved ON system_alerts(resolved_at, id);
CREATE INDEX IF NOT EXISTS idx_system_alerts_shot ON system_alerts(shot_id);

CREATE TABLE IF NOT EXISTS asset_image_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  asset_type TEXT NOT NULL,        
  asset_id INTEGER NOT NULL,       
  image_url TEXT NOT NULL,         
  description TEXT DEFAULT '',     
  source TEXT DEFAULT 'generate',  
  instruction TEXT DEFAULT ''      
);
CREATE INDEX IF NOT EXISTS idx_asset_hist_asset ON asset_image_history(asset_type, asset_id, id);

CREATE TABLE IF NOT EXISTS scene_analysis (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  episode_id INTEGER NOT NULL,
  scene_id INTEGER NOT NULL,
  scene_number INTEGER DEFAULT 0,
  spatial_group TEXT DEFAULT '',     
  spatial_role TEXT DEFAULT '',      
  camera_slot TEXT DEFAULT '',       
  props_json TEXT DEFAULT '[]',      
  elements_json TEXT DEFAULT '[]',   
  shared_env_json TEXT DEFAULT '[]', 
  relations_json TEXT DEFAULT '[]',
  fingerprint TEXT DEFAULT '',       
  analyzed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(episode_id, scene_id),
  FOREIGN KEY (episode_id) REFERENCES episodes(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_scene_analysis_group ON scene_analysis(episode_id, spatial_group);

CREATE TABLE IF NOT EXISTS scene_group_locks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  episode_id INTEGER NOT NULL,
  scene_id INTEGER NOT NULL,
  spatial_group TEXT NOT NULL,       
  note TEXT DEFAULT '',              
  UNIQUE(episode_id, scene_id),
  FOREIGN KEY (episode_id) REFERENCES episodes(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_scene_group_locks_ep ON scene_group_locks(episode_id);

CREATE TABLE IF NOT EXISTS scene_anchors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  episode_id INTEGER NOT NULL,
  anchor_type TEXT NOT NULL,         
  anchor_key TEXT NOT NULL,          
  scene_id INTEGER DEFAULT 0,        
  scene_number INTEGER DEFAULT 0,
  image_url TEXT NOT NULL,           
  description TEXT DEFAULT '',
  source TEXT DEFAULT 'auto',        
  confirmed INTEGER DEFAULT 0,       
  source_fingerprint TEXT DEFAULT '',
  UNIQUE(episode_id, anchor_type, anchor_key),
  FOREIGN KEY (episode_id) REFERENCES episodes(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_scene_anchors_ep ON scene_anchors(episode_id, anchor_type);

-- ── 场景视图库（机位几何统一 Phase 0.5）────────────────────────────
-- 定场图是 v0（kind='establishing'）；每镜首帧通过几何质检后登记为新视图（v1,v2…）。
-- 后续镜头按相机方位夹角从最近视图派生，而非各自重新想象，几何随镜头数收敛。
-- scene_id 对应 scenes.id（同空间组共享时取代表场景）。纯 better-sqlite3 同步读写，见 server/ai/sceneViewStore.js。
CREATE TABLE IF NOT EXISTS scene_views (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  episode_id INTEGER NOT NULL,
  scene_id   INTEGER NOT NULL,
  view_key   TEXT NOT NULL,
  camera_snapshot TEXT DEFAULT '',
  image_url  TEXT NOT NULL,
  kind       TEXT DEFAULT 'warp',
  source_shot_id INTEGER DEFAULT 0,
  fingerprint TEXT DEFAULT '',
  confirmed  INTEGER DEFAULT 0,
  UNIQUE(episode_id, scene_id, view_key)
);
CREATE INDEX IF NOT EXISTS idx_scene_views_ep_scene ON scene_views(episode_id, scene_id, view_key);

CREATE TABLE IF NOT EXISTS layout_anchor_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  episode_id INTEGER NOT NULL,
  spatial_group TEXT NOT NULL,
  image_url TEXT NOT NULL,
  description TEXT DEFAULT '',
  source_fingerprint TEXT DEFAULT '',
  FOREIGN KEY (episode_id) REFERENCES episodes(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_layout_anchor_history_ep ON layout_anchor_history(episode_id, spatial_group, id);

CREATE TABLE IF NOT EXISTS episode_layout_route (
  episode_id INTEGER PRIMARY KEY,
  route TEXT NOT NULL DEFAULT 'on',
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (episode_id) REFERENCES episodes(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS spatial_group_review (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  episode_id INTEGER NOT NULL,
  spatial_group TEXT NOT NULL,          
  rep_scene_id INTEGER DEFAULT 0,       
  rep_scene_number INTEGER DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',  
  baseline_image_url TEXT DEFAULT '',   
  UNIQUE(episode_id, spatial_group),
  FOREIGN KEY (episode_id) REFERENCES episodes(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_sgr_episode ON spatial_group_review(episode_id, status);

CREATE TABLE IF NOT EXISTS asset_states (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at     DATETIME DEFAULT CURRENT_TIMESTAMP,
  asset_type     TEXT NOT NULL CHECK(asset_type IN ('character','scene','prop')),
  asset_key      TEXT NOT NULL,          
  state_key      TEXT NOT NULL,          
  label_zh       TEXT DEFAULT '',        
  description    TEXT DEFAULT '',        
  description_en TEXT DEFAULT '',        
  image_url      TEXT DEFAULT '',        
  is_default     INTEGER DEFAULT 0,      
  source         TEXT DEFAULT 'manual',  
  UNIQUE(asset_type, asset_key, state_key)
);
CREATE INDEX IF NOT EXISTS idx_asset_states_key ON asset_states(asset_type, asset_key);

-- lighting_checks 已移除（F3 裁决，2026-10-18）：该表是为「LLM 光型一致性检查」建的，
-- 写它的代码早已删除（全库 JS/Vue 零引用），65 行 2026-09-17 的存量判定永久孤儿。
-- 存量行已归档至 server/generated/lighting_checks_archive_2026-10-18.json，表与建表语句一并删除。
-- 若未来复活 LLM 光型检查，请用新表名重建（旧指纹口径已随模型换代失效）。

-- ── AI 模型配置（运行时热生效，唯一事实源在库；.env 仅作首启 seed 初值 / 旧库迁移取值源）──────
-- ai_accounts：用途通道级凭据（provider_key = 'text' | 'image' | 'video'）
--   旧库为两厂商形态（'qimingxing' | 'runninghub'），启动时由 modelConfig.migrateLegacyModelConfig() 幂等重塑。
CREATE TABLE IF NOT EXISTS ai_accounts (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  provider_key TEXT NOT NULL UNIQUE,
  name         TEXT NOT NULL DEFAULT '',
  base_url     TEXT NOT NULL DEFAULT '',
  api_key      TEXT NOT NULL DEFAULT '',
  updated_at   DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- ai_model_entries：通道下的模型条目（kind = text | image | video；account_key 与 kind 一一对应）
--   image=模型ID；video=workflow_id；text=模型ID
--   workflow_key 仅 video 使用（h3V4vc | shotGridApp；h3Combat 已于 2026-10-10 下线）；vision 仅 text 使用
CREATE TABLE IF NOT EXISTS ai_model_entries (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  account_key  TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK(kind IN ('text','image','video')),
  name         TEXT NOT NULL DEFAULT '',
  model_id     TEXT NOT NULL DEFAULT '',
  workflow_key TEXT DEFAULT '',
  vision       INTEGER DEFAULT 0,
  is_default   INTEGER DEFAULT 0,
  enabled      INTEGER DEFAULT 1,
  sort_order   INTEGER DEFAULT 0,
  created_at   DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at   DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_entries_unique ON ai_model_entries(account_key, kind, model_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_entries_default ON ai_model_entries(account_key, kind) WHERE is_default = 1;
CREATE INDEX IF NOT EXISTS idx_ai_entries_list ON ai_model_entries(account_key, kind, sort_order);

CREATE TABLE IF NOT EXISTS ai_model_config_meta (key TEXT PRIMARY KEY, value TEXT);

-- ── 出片任务系统：提交与执行分离，状态落库，重启可恢复 ──────
CREATE TABLE IF NOT EXISTS video_jobs (
  id TEXT PRIMARY KEY,
  episode_id INTEGER NOT NULL,
  -- 出片任务=镜头 id；集级任务（kind='full' 一键全流程）=0（EPISODE_JOB_SHOT_ID，sqlite 松弛 NOT NULL 成本过高，0 为约定值）
  shot_id INTEGER NOT NULL,
  -- 段内切（2026-10-13，任务#4）：出片任务归属段。非空=段任务（shot_id 记段内首镜 id 便于展示）；
  -- NULL=旧镜任务（在途兼容）。集级任务 segment_id 恒 NULL。
  segment_id INTEGER,
  -- 任务种类（2026-10-07 批5 任务系统合一）：'video'=出片任务（排队执行），'full'=一键全流程（集级，进程内执行）
  kind TEXT NOT NULL DEFAULT 'video',
  engine TEXT NOT NULL DEFAULT 'h3v4',
  status TEXT NOT NULL DEFAULT 'queued',  -- queued/running/succeeded/failed/interrupted
  phase TEXT DEFAULT '',
  provider_task_id TEXT DEFAULT '',
  error TEXT DEFAULT '',
  result_url TEXT DEFAULT '',
  -- 集级任务进度（0-100）与展示消息；出片任务不用 progress（phase 即进度语）
  progress INTEGER,
  message TEXT DEFAULT '',
  result_json TEXT DEFAULT '',
  params_json TEXT DEFAULT '{}',
  attempts INTEGER DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  started_at DATETIME,
  finished_at DATETIME
);
CREATE INDEX IF NOT EXISTS idx_video_jobs_episode ON video_jobs(episode_id, status);
CREATE INDEX IF NOT EXISTS idx_video_jobs_shot ON video_jobs(shot_id, status);
-- idx_video_jobs_segment 在 db.js postMigrationIndexes 建（列由迁移数组补，先建索引会炸）

-- 分镜/补全进度快照（2026-10-07 批5）：progressBus 的 DB 唯一真相镜像。
-- 内存 store 是缓存与推送层，重启后从本表恢复（短时重启进度不丢；超时的活动进度按「重启中断」归档）。
CREATE TABLE IF NOT EXISTS progress_snapshots (
  episode_id INTEGER NOT NULL,
  task TEXT NOT NULL,
  payload TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (episode_id, task)
);

-- ── BGM Cue Sheet：按时间码分段铺音乐（Skill post-music-sound-design 九列的可执行子集）──
-- 无 cue 的集沿用整片单曲循环；有 cue 时按 cue 的进出点/音量/淡入淡出混音。
CREATE TABLE IF NOT EXISTS bgm_cues (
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
);
CREATE INDEX IF NOT EXISTS idx_bgm_cues_ep ON bgm_cues(episode_id, cue_no);

-- ── 拼片产物登记：历史成片可回放下载 ──────
CREATE TABLE IF NOT EXISTS compose_outputs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  episode_id INTEGER NOT NULL,
  url TEXT NOT NULL,
  shot_count INTEGER DEFAULT 0,
  total_seconds REAL DEFAULT 0,
  params_json TEXT DEFAULT '{}',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_compose_outputs_episode ON compose_outputs(episode_id, id);

-- ── 画风锁：导演风格候选库（74 卡）─────────────────────
-- 对齐 skill V7.4.20 references/style-bible/director-style-catalog-74.md。
-- 选项层（用户看到"我要王家卫"）→ 转译层（系统取得 11 槽位参数）→ 交付层（提示词只写参数零人名）。
-- source = SYSTEM（数据源 skill 精编）| USER（用户自定义）
-- ai_landing = A 模型直接能出 | B 需特定写法 | C 视频模型难（须降级或改写）
CREATE TABLE IF NOT EXISTS director_styles (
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
);
CREATE INDEX IF NOT EXISTS idx_director_styles_region ON director_styles(region);
CREATE INDEX IF NOT EXISTS idx_director_styles_archetype ON director_styles(archetype);

-- ── 剧情分镜格（推演宫格 · §3.2 L5+ · 每场一张）─────────────────────
-- 对齐 skill V7.4.20 sd-storyboard-engine/references/plot-deduction-grid.md。
-- 一场戏的多格连续叙事图（3×3 默认/2×3 中/2×2 简），与故事板图（每段一张动作相位图）不同：
--   - 故事板图 = 段级·动作相位面板（一镜拆 N 帧）
--   - 剧情分镜格 = 场级·连续叙事瞬间（一场 N 个电影截图瞬间）
-- 必出条件：重场戏/≥2人对手戏/用户点名；豁免须列理由
-- 不占视频投喂素材槽（用途是预演与参考）；图编号 `图PDG-{场号}`
CREATE TABLE IF NOT EXISTS plot_deduction_grids (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  storyboard_scene_id INTEGER NOT NULL,
  layout TEXT DEFAULT '3x3',  -- 3x3 | 2x3 | 2x2
  prompt TEXT DEFAULT '',
  image_url TEXT DEFAULT '',
  -- 元数据 JSON：格位规划 + 景别覆盖清单 + 风格锁 + 必出/豁免判定
  meta_json TEXT DEFAULT '',
  -- 内容指纹：分镜改了"影响画面"的字段后判过时（同 storyboard_sheet_meta.contentFp 哲学）
  content_fp TEXT DEFAULT '',
  exemption_reason TEXT DEFAULT '',  -- 非空=豁免，空=已出
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (storyboard_scene_id) REFERENCES storyboard_scenes(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_plot_grids_scene ON plot_deduction_grids(storyboard_scene_id);

-- ── SHOT_TEXT 卡（分镜线稿卡 · §3.3 L5+ · 每镜一张）─────────────────
-- 对齐 skill V7.4.20 sd-storyboard-engine/references/storyboard-sheet-template.md §十一。
-- 顶部俯视走位平面图 + 下方逐镜卡（线稿画面+摄影参数+台词+调度）。
-- 给人看的预演件：不进投喂、不入资产图册、不占素材槽；登记在「预演件」栏即可。
-- 必出条件：跨 2 镜以上叙事段/打戏段/重场戏；单镜过场段可跳过
CREATE TABLE IF NOT EXISTS shot_text_cards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  segment_id INTEGER NOT NULL,
  shot_id INTEGER NOT NULL,
  -- 部件①：俯视走位平面图（每段一张，置顶）
  topview_url TEXT DEFAULT '',
  topview_prompt TEXT DEFAULT '',
  -- 部件②：逐镜画面格（每镜一张）
  shotcard_url TEXT DEFAULT '',
  shotcard_prompt TEXT DEFAULT '',
  -- 元数据 JSON：机位坐标 / 角色走位路径 / 台词搬运基线 / 时码
  meta_json TEXT DEFAULT '',
  content_fp TEXT DEFAULT '',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (segment_id) REFERENCES segments(id) ON DELETE CASCADE,
  FOREIGN KEY (shot_id) REFERENCES shots(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_shot_text_cards_segment ON shot_text_cards(segment_id);
CREATE INDEX IF NOT EXISTS idx_shot_text_cards_shot ON shot_text_cards(shot_id);

-- ── 已下线（2026-10-23）──────────────────────────────────────────────────
-- 年代锚点(projects.era_anchor) / 世界锚卡(world_anchor_cards) /
-- 分集规划(series_plans) / 因果与关系表(causality_relation_tables) 四件套
-- 经数据验证整体下线：三张表 0 行、era_anchor 0 项目设过、年代穿帮机检 0/102 命中。
-- 存量库由 db.js 迁移统一 DROP；新库 schema.sql 不再创建这些结构。

-- ── 场级断点续传检查点（2026-11-10 · Fix2 治「一炸全损」）───────────────
-- generateSequentialStoryboard 每场完成即存整场 JSON（带运行指纹：剧本/分场/资产/画风）。
-- 下次提取指纹一致且上次未完整落库 → 跳过已完成场从断点续跑；
-- 成功落库或整集校验被拒（422）由路由清除；指纹变化/超48h 自动作废。
-- 语义边界：只有「未完成的上次运行」会被续传——完整落库过的版本不复用（重新提取=要新内容）。
CREATE TABLE IF NOT EXISTS storyboard_scene_checkpoints (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  episode_id INTEGER NOT NULL,
  scene_index INTEGER NOT NULL,
  scene_title TEXT DEFAULT '',
  scene_json TEXT NOT NULL,
  script_fingerprint TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_ssc_episode ON storyboard_scene_checkpoints(episode_id, scene_index);

-- ── 分镜提取运行台账（2026-12-27 评测闭环）────────────────────────────────
-- 每次提取/文件规整/单镜重抽落一行，失败/422/中途异常也落；只做追加式审计，不参与生成主链。
-- status: success | draft_invalid(422) | partial(500 有部分场已落草稿/可续跑) | failed
-- trigger: extract | from_file | regenerate；failure_json 存校验码/告警来源计数等失败原因。
CREATE TABLE IF NOT EXISTS storyboard_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  episode_id INTEGER,
  trigger TEXT NOT NULL DEFAULT 'extract',
  started_at INTEGER,
  finished_at INTEGER,
  wall_ms INTEGER,
  status TEXT NOT NULL DEFAULT 'failed',
  saved INTEGER DEFAULT 0,
  error_message TEXT DEFAULT '',
  validation_error_count INTEGER DEFAULT 0,
  semantic_pending INTEGER DEFAULT 0,
  scene_count INTEGER DEFAULT 0,
  shot_count INTEGER DEFAULT 0,
  llm_calls INTEGER DEFAULT 0,
  llm_failures INTEGER DEFAULT 0,
  in_tokens INTEGER DEFAULT 0,
  out_tokens INTEGER DEFAULT 0,
  failure_json TEXT DEFAULT '{}',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_storyboard_runs_episode ON storyboard_runs(episode_id, created_at);
CREATE INDEX IF NOT EXISTS idx_storyboard_runs_run ON storyboard_runs(run_id);

-- 项目级资产命名规则（角色/道具/场景别名 → 统一主名）：由用户在「全剧命名规则」弹窗维护，
-- 提取时注入提示词、落库前代码强制归一，防止跨集同一角色/道具裂成多个名字。
CREATE TABLE IF NOT EXISTS project_asset_aliases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL,
  asset_type TEXT NOT NULL DEFAULT 'character',
  alias TEXT NOT NULL,
  canonical TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(project_id, asset_type, alias)
);
CREATE INDEX IF NOT EXISTS idx_paa_project ON project_asset_aliases(project_id, asset_type, enabled);
