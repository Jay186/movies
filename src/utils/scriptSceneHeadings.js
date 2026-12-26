// 场标识别（前端单一事实源）：ScriptView 分场统计/大纲 与 store.parseScenesFromScript 共用。
// 与 server/ai/scriptBlocks.js 的 matchSceneHeading 同口径（前端独立实现，避免跨端 import）：
// 平台「场次N：标题」（容 markdown 标题/无冒号空格分隔）+ 行业标准场标
// （「1. 外景 地点 日」/「EXT. PARK - DAY」）+ 红果「1-1 日 外 地点」。
// 行业/红果场标无概括标题，标题取地点。
const SCENE_HEADER_RE = /^#{0,6}\s*场次\s*[一二三四五六七八九十\d]+\s*[：:]\s*(.*?)\s*#*\s*$/
const SCENE_HEADER_LOOSE_RE = /^[\t ]*场次\s*[一二三四五六七八九十\d]+\s+(.+)$/
const CN_FILM_SCENE_RE = /^\s*\d+\s*[.、．]\s*(?:内景|外景|内|外|日内|日外|夜内|夜外)\s+(.+?)\s+(?:日|夜|晨|昏|清晨|早晨|黄昏|傍晚|凌晨|白天|夜晚)\s*$/
const EN_FILM_SCENE_RE = /^\s*(?:INT\.?|EXT\.?|INT\.?\/EXT\.?|I\/E\.?)\s+(.+?)(?:\s*[-—–]\s*(?:DAY|NIGHT|DAWN|DUSK|CONTINUOUS|LATER|SAME|MORNING|EVENING|AFTERNOON))?\s*$/i
// 时间/内外景槽位允许「（待补充）」：红果格式化器会产出占位场标，识别器必须认得回来
const RF_TIME_SLOT = '(清晨|早晨|黎明|拂晓|白天|上午|中午|正午|午后|下午|日|黄昏|傍晚|夜晚|深夜|凌晨|夜|雨夜|雪夜|晨|昏|（待补充）)'
const RF_SET_SLOT = '(内景|外景|日内|日外|夜内|夜外|内|外|（待补充）)'
const REDFRUIT_SCENE_RE = new RegExp(
  `^\\s*(\\d+)\\s*[-–—]\\s*(\\d+)\\s+${RF_TIME_SLOT}\\s+${RF_SET_SLOT}\\s+(.+?)\\s*$`
)

// 返回场标标题；非场标行返回 null。红果占位头「1-1 （待补充）…」缺时间/内外槽位，不认。
export function sceneHeadingTitle(line) {
  const l = String(line || '').trim()
  if (!l) return null
  let m = l.match(SCENE_HEADER_RE)
  if (m) return (m[1] || '').trim()
  m = l.match(CN_FILM_SCENE_RE)
  if (m) return m[1].trim()
  m = l.match(EN_FILM_SCENE_RE)
  if (m) return m[1].trim()
  m = l.match(REDFRUIT_SCENE_RE)
  if (m) return m[5].trim()
  m = l.match(SCENE_HEADER_LOOSE_RE)
  if (m) return m[1].trim()
  return null
}
