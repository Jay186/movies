// 红果/影视场标识别（纯函数 · 零依赖 · 前端规则式）
//
// 职责：红果/行业场标的统一识别入口 matchHeading 与时间/天气词表，
// 供 scriptFormatConverter（文本转换器）复用——同一套口径只此一份。
// 原「红果格式化」一键重排版式入口（formatToRedfruit + ScriptView 按钮）已移除：
// 重排需求由 AI 编剧改稿与导入归一化覆盖；红果格式剧本的「识别」（粘贴/导入解析）
// 不受影响，服务端同口径在 server/ai/scriptBlocks.js。

// ── 词表 ────────────────────────────────────────────────────────────────────

// 时间词归一到红果口径（日/夜/清晨/黄昏），不在表内的原样保留
// 导出供 scriptFormatConverter 复用（相同口径只此一份）
export const TIME_MAP = {
  白天: '日', 日: '日', 上午: '日', 中午: '日', 正午: '日', 午后: '日', 下午: '日',
  夜晚: '夜', 夜: '夜', 深夜: '夜', 凌晨: '夜', 雨夜: '夜', 雪夜: '夜',
  清晨: '清晨', 早晨: '清晨', 黎明: '清晨', 拂晓: '清晨',
  黄昏: '黄昏', 傍晚: '黄昏',
}

// 天气词（平台场景行第 4 槽「内/外景·地点·时间·天气」）：导出供
// scriptFormatConverter.parseSceneMeta 剥离末段天气，避免地点黏上「晴」等天气字。
// 闭集词表与 TIME_MAP 同策略：表外词原样保留（只会退回黏连现状，不会误删地点）。
export const WEATHER_RE = /^(晴|阴|雨|雪|雾|风|雷|电|雹|霜|多云|晴天|阴天|雨天|雪天|小雨|中雨|大雨|暴雨|阵雨|雷雨|冻雨|雨夹雪|小雪|中雪|大雪|暴雪|冰雹|大雾|浓雾|雾霾|扬沙|浮尘|沙尘|微风|大风|台风)$/

function timeOf(w) {
  return TIME_MAP[w] || w
}

function settingOf(s) {
  return /^(外景|外|日外|夜外)$/.test(s) ? '外' : '内'
}

// ── 行模式 ──────────────────────────────────────────────────────────────────

const SCENE_TITLE_RE = /^#{0,6}\s*场次\s*[一二三四五六七八九十\d]+\s*[：:]\s*(.+?)\s*#*\s*$/
// 「1. 外景 熊猫馆 日」（编号 + 内/外在前 + 地点 + 时间在后）
const CN_FILM_RE = /^\s*(\d+)\s*[.、．]\s*(内景|外景|内|外|日内|日外|夜内|夜外)\s+(.+?)\s+(清晨|早晨|黎明|拂晓|白天|上午|中午|正午|午后|下午|日|黄昏|傍晚|夜晚|深夜|凌晨|夜|雨夜|雪夜)\s*$/
// 「INT. KITCHEN - NIGHT」
const EN_FILM_RE = /^\s*(INT\.?\/EXT\.?|I\/E\.?|INT\.?|EXT\.?)\s+(.+?)(?:\s*[-—–]\s*(DAY|NIGHT|DAWN|DUSK|MORNING|EVENING|AFTERNOON))?\s*$/i
// 「内景 - 客厅 - 夜晚」（分隔符形）
const DASH_FILM_RE = /^\s*(内景|外景|内|外|日内|日外|夜内|夜外)\s*[-—–·]\s*(.+?)\s*[-—–·]\s*(.+?)\s*$/
// 「1-1 日 内 九重天」（红果场标）。时间/内外景槽位允许「（待补充）」：
// 外部红果剧本常见占位场标，识别器必须认得回来，否则整场切分失效。
const RF_TIME_SLOT = '(清晨|早晨|黎明|拂晓|白天|上午|中午|正午|午后|下午|日|黄昏|傍晚|夜晚|深夜|凌晨|夜|雨夜|雪夜|晨|昏|（待补充）)'
const RF_SET_SLOT = '(内景|外景|日内|日外|夜内|夜外|内|外|（待补充）)'
const REDFRUIT_RE = new RegExp(
  `^\\s*(\\d+)\\s*[-–—]\\s*(\\d+)\\s+${RF_TIME_SLOT}\\s+${RF_SET_SLOT}\\s+(.+?)\\s*$`
)

// 场标统一识别入口（scriptFormatConverter 复用，避免同一套口径出现第二份实现）。
export function matchHeading(l) {
  let m
  if ((m = l.match(REDFRUIT_RE))) {
    return { kind: 'redfruit', time: timeOf(m[3]), setting: settingOf(m[4]), location: m[5].trim() }
  }
  if (SCENE_TITLE_RE.test(l)) return { kind: 'platform' } // 槽位取正文里的「场景：」行
  if ((m = l.match(CN_FILM_RE))) {
    return { kind: 'cnfilm', setting: settingOf(m[2]), location: m[3].trim(), time: timeOf(m[4]) }
  }
  if ((m = l.match(EN_FILM_RE))) {
    const tag = m[1].toUpperCase()
    const setting = tag.includes('INT') && !tag.includes('EXT') ? '内' : '外'
    const enTime = { DAY: '日', NIGHT: '夜', DAWN: '清晨', DUSK: '黄昏', MORNING: '日', EVENING: '夜', AFTERNOON: '日' }
    return { kind: 'enfilm', setting, location: m[2].trim(), time: m[3] ? enTime[m[3].toUpperCase()] : '' }
  }
  if ((m = l.match(DASH_FILM_RE))) {
    return { kind: 'dashfilm', setting: settingOf(m[1]), location: m[2].trim(), time: timeOf(m[3].trim()) }
  }
  return null
}
