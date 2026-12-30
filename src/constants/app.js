
export const STORAGE_KEYS = {
  CURRENT_PROJECT: 'story-current-project-id',
  EPISODE_SELECTION: 'wb_last_episode_selection',
  PENDING_ASSET_GENS: 'wb_pending_asset_gens',
  IMAGE_MODEL: 'assetImageModel',
  VIDEO_MODEL: 'shotVideoModel',
  // 出片提示词管线（builtin/ctxir）：会话级默认选择，模式与 VIDEO_MODEL 完全一致
  PIPELINE: 'shotPromptPipeline.v2',
}
export const STORAGE_KEY_PREFIX = {
  EXTRACT_FP: 'extract-fp-',
  STORYBOARD_FP: 'storyboard-fp-',
  FIX_REMAINING: 'sb-fix-remaining-',
}

export const POLL = {
  INTERVAL_MS: 8000,
  MAX_POLLS: {
    IMAGE_JOB: 40,
    VIDEO_JOB: 60,
  },
}

export const TIMEOUTS = {
  ASSET_GEN_MS: 15 * 60 * 1000, 
}
export const DELAYS = {
  LOAD_RETRY_MS: 1200,
  RESULT_BANNER_MS: 5000,
}

export const BATCH_GEN = {
  IMAGE_CONCURRENCY: 5, 
  FRAME_RETRY: 1, 
  STORYBOARD_PROGRESS_POLL_MS: 1500, 
  PROGRESS_CLEAR_AFTER_MS: 6000,
}

export const DEFAULTS = {
  PROJECT_TITLE: '未命名项目',
  // 题材、画风一律留空：平台不预设任何具体题材/画风，任何剧本都能进。
  // 题材由项目 theme 决定，画风由画风库 / 项目 art_style 决定（与后端 config.defaultArtStyle 留空口径一致）。
  EPISODE_THEME: '',
  ART_STYLE: '',
  EMPTY_SUMMARY: '（暂无摘要）',
  AI_GREETING: '你可以先输入创作想法，我来生成剧本；也可以先导入剧本，再继续告诉我怎么修改。',
  ASPECT_RATIO: '9:16 (Portrait Widescreen)',
}

export const STORYBOARD_EDIT_OPTIONS = {
  shotTypes: ['全景', '中景', '近景', '特写'],
  // 机位 9 档（2026-11-18 对齐服务端 CAMERA_ANGLE_VALUES 唯一事实源）：下拉此前只有
  // 生成引导的 5 档，存量镜的 背面/正侧/俯拍/仰拍（落库合法值）在编辑弹窗显示空白/首项，
  // 视觉误导可能导致误改。俯拍/仰拍在服务端归一属俯仰维，保留选项以正确回显存量值。
  cameraAngles: ['正面', '侧45度', '侧面', '正侧', '背面', '过肩', '主观', '俯拍', '仰拍'],
  cameraElevations: ['', '微俯', '俯拍', '大俯角', '微仰', '仰拍', '大仰角'],
  // 衔接声明（transitionIn）枚举：与后端 postHooks.normalizeTransitionValue 归一后的受控值一致
  // （硬切 / 承接 / TRANSITION_TECHNIQUES 标准名）。空值=未声明，不推断承接。
  transitionIns: [
    '硬切', '承接',
    '相似动作转场', '形状匹配转场', '视线匹配转场',
    '前景遮挡转场', '甩镜转场', '闪白闪黑转场', '叠化转场', '画中画转场',
    'J-cut 声先画后', 'L-cut 画先声后', '音桥', '时间省略转场', '反差错位切',
    '情绪空镜', '音效桥空镜', '时空转场空镜',
  ],
}

export const ASPECT_RATIO_OPTIONS = [
  { value: '9:16 (Portrait Widescreen)', label: '9:16', desc: '竖屏' },
  { value: '16:9 (Widescreen)', label: '16:9', desc: '横屏' },
  { value: '21:9 (Ultrawide)', label: '21:9', desc: '宽银幕' },
  { value: '1:1 (Square)', label: '1:1', desc: '方形' },
  { value: '4:3 (Standard)', label: '4:3', desc: '横向' },
  { value: '3:4 (Portrait Standard)', label: '3:4', desc: '竖向' },
]

// 兜底画风必须是【中性空值】：label/prompt 为空时 getStylePrompt() 返回空串，
// 全链路退回中性画风表述，不会静默套用某个具体画风（吉卜力等）。
// 任何具体画风只能来自画风库或项目配置，不得写死在代码里。
export const FALLBACK_STYLE = {
  key: '',
  label: '',
  labelEn: '',
  emoji: '',
  prompt: '',
  category: '',
}
