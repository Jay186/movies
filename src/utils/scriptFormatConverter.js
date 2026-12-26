// 剧本格式转换器（纯函数 · 前端规则式，零依赖）
//
// 职责：把任意粘贴文本（已有场次标记的剧本 / 小说式叙述 / 混合文本）
// 转换为剧本格式，两种排版可选：
//
//   industry（行业通用）：
//     场头行：内景 - 客厅 - 白天（全大写输出，中文不受影响）
//     人物行：人物：约翰、玛丽
//     动作行：顶格叙述
//     对白块：角色名顶格，括号提示独立成行，台词缩进 4 空格折行
//
//   platform（平台格式，分镜提取唯一认的形状）：
//     场次1：开门
//     场景：内景·客厅·夜晚
//     人物：李昂、林岚
//     对白行：李昂（低声）："谁在那里？"
//
//
// 识别是启发式的（词表 + 行模式）。识别不了的字段给默认值（内景/白天/
// 未注明地点）、归属不了的说话人给占位符 [说话人待补]，一律靠预览区
// 手动微调兜底——本模块不编造内容。

// ── 词表（语言学料，非业务数据）────────────────────────────────────────────

// 时间词按长度降序排布，先长后短避免「夜晚」被「夜」截胡
const TIME_WORDS = [
  '清晨', '黎明', '拂晓', '早晨', '早上', '上午', '白天', '中午', '正午',
  '午后', '下午', '傍晚', '黄昏', '夜晚', '深夜', '凌晨', '雨夜', '雪夜',
]
const TIME_WORD_RE = new RegExp(TIME_WORDS.join('|'))

// 室内 / 室外地点词（用于地点与内外景推断；判不出的场默认内景）
const INDOOR_WORDS = [
  '客厅', '卧室', '书房', '厨房', '餐厅', '办公室', '会议室', '教室',
  '病房', '医院', '诊所', '药店', '超市', '商店', '便利店', '咖啡馆', '咖啡厅',
  '酒吧', '饭店', '酒店', '旅馆', '房间', '浴室', '卫生间', '走廊', '楼梯',
  '电梯', '地下室', '阁楼', '仓库', '车库', '家里', '家中', '室内', '公寓',
  '宿舍', '包厢', '影厅', '剧院', '银行', '警局', '派出所', '工作室', '健身房',
  '地铁', '车内', '车里', '驾驶室', '客舱', '机舱', '船舱',
]
const OUTDOOR_WORDS = [
  '街道', '马路', '公路', '小巷', '胡同', '十字路口', '路口', '天桥', '桥上',
  '大桥', '公园', '广场', '操场', '校园', '森林', '树林', '山上', '山顶',
  '山脚', '海边', '海滩', '河边', '河岸', '湖边', '田野', '草原', '沙漠',
  '动物园', '游乐园', '景区', '庭院', '院子', '天台', '楼顶', '屋顶', '户外',
  '室外', '街头', '路边', '田间', '山谷', '海滨', '码头', '港口', '机场',
  '车站', '站台',
]

// 元信息开头词：这些词开头的行是资料行，不作说话人
// （生产样本实测补充：片名/一句话钩子/结构/声音/字幕/台词 都是字段行不是角色；
//  漏掉它们会把「声音：狮吼压过一切…」判成对白，角色表里冒出「声音」这个人物）
const META_PREFIXES = [
  '场景', '地点', '时间', '人物', '角色', '道具', '画幅', '类型', '题材',
  '风格', '时长', '集数', '受众', '基调', '备注', '背景', '音乐', '音效', '转场',
  '片名', '一句话钩子', '结构', '声音', '字幕', '台词', '节拍', '时刻', '天气',
]

// ── 行模式正则 ──────────────────────────────────────────────────────────────

// 显式场头：场次N：/ 第N场 / Scene N / 【场次】/ ===场次=== / markdown 标题
// 注意：不用 \b（对中文失效），用前瞻字符类
const SCENE_MARK_RE = /^#{0,6}\s*(?:场次\s*[一二三四五六七八九十\d]+\s*[：:]|第\s*[一二三四五六七八九十百\d]+\s*场(?=[\s：:、.．\-—]|$)|scene\s*\d+[\s：:.\-]|【\s*场次|={2,}\s*场次)/i

// 影视式场头（内景/外景/INT/EXT/红果 1-N）改由 redfruitFormatter.matchHeading 识别，
// 本文件不再自带第二份场标正则——口径分裂会让「转换器不认、格式化器认」的行被二次拆场。

// 「场景：外景·动物园·午后」式元信息行
const SCENE_META_RE = /^\s*(场景|地点)[：:]\s*(.+)$/
// 人物行
const CAST_META_RE = /^\s*\*{0,2}(人物|出场人物)\*{0,2}[：:]\s*(.+)$/
// 人物行噪声：表头字段名、markdown 加粗残留、超长项
const CAST_NOISE_RE =
  /^\*.+\*$|^(?:片名|时长|类型|场景|人物|结构|声音|台词|字幕|一句话钩子|镜头|动作|道具|音乐|音效)$/
function isCastNoise(name) {
  const s = String(name || '').trim()
  return !s || s.length > 10 || CAST_NOISE_RE.test(s)
}

// 从「人物：」的值里抽角色名。
// 生产样本两种写法都要吃下：
//   a) 「人物：苏念 林岚」——空白/顿号分隔的裸名
//   b) 「**人物**：一二（白色圆胖布偶 · …）｜布布（橙棕圆胖布偶 · …）｜狮子（成年雄狮）」
//      ——先按 ｜ 断条目，再剥 markdown、剥字段名前缀、剥括号描述
// 旧实现只按空白/顿号切，b) 会切出「米色草帽配蓝白条纹…」这类描述碎片，
// 而真正的角色名一个都拿不到（角色表空）。
function parseCastNames(value) {
  const out = []
  for (const chunk of String(value || '').split(/[｜|]/)) {
    const s = chunk
      .replace(/\*/g, '')
      .replace(/^[^（(）)｜|]{0,8}[：:]/, '')
      .replace(/[（(].*$/, '')
      .trim()
    if (!s) continue
    if (/[、,，\s]/.test(s) || s.length > 8) {
      for (const t of s.split(/[、,，\s]+/)) {
        const c = t.trim()
        if (c && c.length <= 8 && !isCastNoise(c) && !out.includes(c)) out.push(c)
      }
      continue
    }
    if (!isCastNoise(s) && !out.includes(s)) out.push(s)
  }
  return out
}

// 对白 P1：名（提示）：台词
const DIALOGUE_P1 = /^\s*([^\s：:（()「『"“，。？！、·]{1,12})\s*[（(]([^）)]{1,30})[）)]\s*[：:]\s*(.+)$/
// 平台台词行：「台词：【名（提示）："内容"】」——平台内部记法，须折成红果「名（提示）：内容」。
// 不先摘掉外层，DIALOGUE_P1 会把「台词：【布布」整体当成说话人（实测角色名被写成 台词：【布布）。
const PLATFORM_LINE_RE =
  /^\s*\*{0,2}台词\*{0,2}\s*[：:]\s*【\s*([^：:（(【]{1,12})\s*(?:[（(]([^）)]{1,40})[）)])?\s*[：:]\s*(.+?)\s*】\s*$/
const PLATFORM_SUBTITLE_RE = /^\s*\*{0,2}字幕\*{0,2}\s*[：:]\s*【\s*(.+?)\s*】\s*$/
// 对白 P2：名：台词
const DIALOGUE_P2 = /^\s*([^\s：:（()「『"“，。？！、·]{1,12})\s*[：:]\s*(.+)$/
// 「名：文本」是真歧义（角色台词 vs 小标题），但绝大多数剧本没有「人物：」行，
// 不能因为名不在花名册就把全部对白降级成动作行——那等于把剧本拆没。
// 这里先做一次「强信号」判定：名像人名 + 文本像台词 → 直接定对白，不进可疑行。
const NAME_SHAPE_RE = /^[一-龥A-Za-z·]{1,4}$/
// 小标题形：序号开头（第一段/其二）或以章节量词收尾（注/项/类/集/部/镜头…）
const LABEL_HEAD_RE = /(?:^[第其附][\d一二三四五六七八九十百]+)|(?:[段节章幕项类注期集部篇镜头时后前])$/
// 台词形：以句末标点收尾且不过长（小节正文通常更长，或无标点收尾）
const SPEECH_TAIL_RE = /[。！？!?…~～"”」』]{1,2}$/
const SPEECH_TAIL_MAX = 40
// 说话动词：必须是完整词，长词优先匹配，不接受前缀截断。
// 单字动词（回/叫/笑/叹）同时是普通动词，只有「后面带冒号」才算说话标记——
// 因此匹配从冒号前的 head 反解，而不是用行首正则硬切（旧 P4 会把「林岚回头。」拆成「林岚：头。」）。
const SPEECH_VERBS = [
  '低声说', '大声说', '沉声道', '轻声说', '冷冷地说', '小声说', '高声说',
  '说道', '问道', '喊道', '叫道', '答道', '吼道', '叹道', '笑道', '哭道', '骂道', '回道', '应道', '嚷道',
  '回答', '反问', '追问', '接话', '插话', '嘟囔', '嘀咕', '低语', '呢喃', '大喊', '大叫',
  '说', '喊', '问', '叫', '答', '吼', '叹', '笑', '哭', '骂', '回', '应', '嚷',
].sort((a, b) => b.length - a.length)
const TONE_TAIL_RE = /(?:低声|大声|轻声|沉声|冷冷地|冷冷|缓缓|猛地|急忙|连忙|小声|高声)$/
const TONE_PREFIX_RE = /^(?:低声|大声|轻声|沉声|冷冷地|冷冷|小声|高声)/
const SPEECH_HEAD_RE = /^\s*([^：:]{1,16})[：:]\s*(.+)$/

// 「李昂低声说：…」/「林岚回答：…」→ { name, tone, text }；无冒号一律不匹配
function matchSpeechVerbLine(line) {
  const m = String(line || '').match(SPEECH_HEAD_RE)
  if (!m) return null
  let head = m[1].trim().replace(/[（(][^）)]{1,30}[）)]\s*$/, '').trim()
  // 先剥动词再剥语气副词：语序是「名 + 语气 + 动词」（李昂低声说），顺序反了会丢掉语气
  const verb = SPEECH_VERBS.find((v) => head.length > v.length && head.endsWith(v))
  if (!verb) return null
  head = head.slice(0, -verb.length).trim()
  // 语气可能挂在动词里（低声说）或名字后（李昂低声 说），两处都要看
  let tone = String(verb.match(TONE_PREFIX_RE)?.[0] || '')
  const t = head.match(TONE_TAIL_RE)
  if (t) {
    tone = tone || t[0]
    head = head.slice(0, -t[0].length).trim()
  }
  const name = head.trim()
  if (!name || name.length > 8 || /[*#【】△]/.test(name)) return null
  return { name, tone, text: m[2].trim() }
}

// 本场候选说话人出现频次：同一名字多次开口是对白的强信号（小标题/花名册通常只出现一次）
function collectSpeakerFreq(lines) {
  const freq = new Map()
  for (const raw of lines) {
    const l = String(raw || '').trim()
    if (!l) continue
    const sv = matchSpeechVerbLine(l)
    let name = sv?.name
    if (!name) {
      const m = l.match(DIALOGUE_P1) || l.match(DIALOGUE_P2)
      name = m?.[1]?.trim()
    }
    if (name) freq.set(name, (freq.get(name) || 0) + 1)
  }
  return freq
}
// 引号台词（无说话人）
const QUOTED_LINE_RE = /^\s*[「『“"]([^」』”"]{1,200})[」』”"]\s*$/
// 独立括号提示行
const PAREN_LINE_RE = /^\s*[（(]([^（）()]{1,40})[）)]\s*$/
// 舞台指示判据：代词/群体词开头，或含体态动作动词 → 是动作，不是对白语气提示。
// 旧判据只认「她/他/它」开头，导致「（李昂猛地起身）」被降级成下一条台词的括注。
const ACTION_LEAD_RE = /^(?:[她他它我你]|众人|大家|全场|所有人|屋内|窗外|门外|远处|镜头|画面|身后|身旁|四周)/
const ACTION_VERB_RE =
  /(站起|起身|站|坐下|坐|走|跑|冲|推开|推门|拉住|转身|回头|抬头|低头|看向|望向|颤抖|皱眉|点头|摇头|抱住|抓住|握住|抬起|放下|离开|停下|靠|躺|蹲|跪下|愣住|怔住|掏出|收起|迈步|弯腰)/
// 独立转场行：切至/淡出/叠化/闪回…（可带目标，可带「转场：」前缀）。
// 只匹配整行，避免把「画面在……定格」这类长句叙述误判为转场。
const TRANSITION_RE = /^\s*(?:转场[：:]\s*)?(切至|切到|切回|淡出|淡入|叠化|化至|闪回|闪出|黑场|渐隐|渐显|定格)\s*[：:]?\s*(.{0,30})$/
// 时间码：（00:00–00:15）
const TIMECODE_RE = /[（(]\s*(\d{1,2}:\d{2})\s*[~～\-—–]\s*(\d{1,2}:\d{2})\s*[）)]/

const QUOTE_PAIRS = [
  ['「', '」'], ['『', '』'], ['“', '”'], ['"', '"'], ["'", "'"],
]

// ── 小工具 ─────────────────────────────────────────────────────────────────

function stripQuotes(s) {
  let t = String(s || '').trim()
  for (let i = 0; i < 3; i++) {
    const pair = QUOTE_PAIRS.find(([l, r]) => t.startsWith(l) && t.endsWith(r) && t.length >= 2)
    if (!pair) break
    t = t.slice(1, -1).trim()
  }
  return t
}

function isMetaLine(line) {
  // 容忍 markdown 加粗与括号补注：「**片名**：…」「字幕（后期）：十分钟前」。
  // 旧实现用 startsWith 硬比，加粗的字段行全部漏判 → 被当成对白/动作并加上 △。
  const l = String(line || '').trim()
  const m = l.match(/^\*{0,2}([^：:*（(【]{1,12})\*{0,2}\s*(?:[（(][^）)]{0,20}[）)])?\s*[：:]/)
  if (!m) return false
  return META_PREFIXES.includes(m[1].trim())
}

// 视觉宽度：CJK 记 1，其余记 0.5（折行用）
function charW(ch) {
  return /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF\u3000-\u303F]/.test(ch) ? 1 : 0.5
}

// 台词折行：每行不超过 width 个全角宽，返回行数组（不含缩进）
export function wrapText(text, width = 30) {
  const s = String(text || '').trim()
  if (!s) return ['']
  const lines = []
  let cur = ''
  let w = 0
  for (const ch of s) {
    const cw = charW(ch)
    if (w + cw > width && cur) {
      lines.push(cur)
      cur = ch === ' ' ? '' : ch
      w = cur ? cw : 0
    } else {
      cur += ch
      w += cw
    }
  }
  if (cur) lines.push(cur)
  return lines.length ? lines : ['']
}

function findTimeWord(text) {
  const m = String(text || '').match(TIME_WORD_RE)
  return m ? m[0] : ''
}

// 词表找地点：取全文中位置最靠前的命中词
function findLocationByDict(text) {
  const s = String(text || '')
  const hits = INDOOR_WORDS.map((w) => ({ w, i: s.indexOf(w) }))
    .concat(OUTDOOR_WORDS.map((w) => ({ w, i: s.indexOf(w) })))
    .filter((x) => x.i >= 0)
    .sort((a, b) => a.i - b.i)
  return hits.length ? hits[0].w : ''
}

function classifyLocation(location) {
  const s = String(location || '')
  if (INDOOR_WORDS.some((w) => s.includes(w))) return '内景'
  if (OUTDOOR_WORDS.some((w) => s.includes(w))) return '外景'
  return ''
}

// 「来到客厅」「在动物园里」等模式抽地点（词表 miss 时的兜底）。
// 防误报：抽出的词不能以代词开头、不含「的」（否则会把「阳光在它棕白相间的毛上」
// 的「它棕白相间的毛」当地点）。
const PRONOUN_LEAD = /^[它他她我你这那]/;
const LOC_PATTERN_RES = [
  /(?:来到|走进|回到|进入|踏进|赶到|抵达|到达)([一-龥A-Za-z0-9]{2,10}?)(?:里|中|上|内|旁|边|门口|面前|跟前)?[，。,．\s]/,
  /在([一-龥A-Za-z0-9]{2,8}?)(?:里|中|上|内|旁|边|门口|前)/,
]

function findLocationByPattern(text) {
  const s = String(text || '')
  for (const re of LOC_PATTERN_RES) {
    const m = re.exec(s)
    if (m && m[1] && !META_PREFIXES.includes(m[1]) && !PRONOUN_LEAD.test(m[1]) && !m[1].includes('的')) return m[1]
  }
  return ''
}

// 地点通名后缀：场次标题含这些后缀才可当地点（「熊猫馆奇遇」可以，「对视与欢呼」不行）
const PLACE_SUFFIX_RE = /[馆室厅场店院桥路街巷山海关铺台站港楼]$/

// ── 资料块判定（借鉴 server/ai/scriptBlocks.js 的保守判据）────────────────
// 无台词引号 + 有元信息/花名册信号 + ≥2 个键值行 → 不是戏，移附录
const ROSTER_RE = /^(角色|人物|出场人物|主要角色|角色设定|人物设定)$/
const META_KV_RE = /^[^\s（(「『"《·]{1,12}[：:].{8,}$/
// 作品资料词（不含「场景/人物/地点/时间」——它们是正文里的结构行，出现在一场戏里很正常，
// 拿它们当资料信号会把整场戏判成附录）。容忍 markdown 加粗。
const META_INFO_RE =
  /^\*{0,2}(?:类型|题材|风格|时长|预估时长|画幅|集数|受众|基调|备注|片名|一句话钩子|结构)\*{0,2}\s*[：:]/

function isRosterOrMetaBlock(text) {
  const lines = String(text || '').split('\n').map((l) => l.trim()).filter(Boolean)
  const body = lines.slice(1)
  if (!body.length) return false
  if (body.some((l) => /[「『“"]/.test(l))) return false
  const hasRosterHeading = lines.some((l) => ROSTER_RE.test(l))
  const hasSignal = hasRosterHeading || body.some((l) => META_INFO_RE.test(l))
  if (!hasSignal) return false
  // 明确的花名册标题下，角色描述可长可短；不能因描述少于 8 字就把资料块当成一场戏。
  if (hasRosterHeading) {
    return lines.filter((l) => /^[^\s：:（(「『"“，。？！、·]{1,12}[：:].+$/.test(l)).length >= 2
  }
  // 无花名册标题：只认作品资料行 ≥2 条。旧判据用通用「短名:长文本」密度，
  // 而「场景：内景·客厅·白天」恰好 8 字符、长台词更是必然满足 —— 整场戏会被整块吞进附录。
  return body.filter((l) => META_INFO_RE.test(l)).length >= 2
}

// 头部资料块：首个场标之前的每一行都是片名 / 作品资料 / 花名册标题，且不含台词引号
function isHeaderBlock(lines) {
  const ls = (Array.isArray(lines) ? lines : []).map((l) => String(l).trim()).filter(Boolean)
  if (!ls.length) return false
  if (ls.some((l) => /[「『“"]/.test(l))) return false
  // 「人物：A B」单独出现在首个场标前 = 花名册，不是第一场正文。
  // 旧判据不认带冒号的人物行，于是它自己撑起一场空戏（场号被占、后面场次整体漂移）。
  return ls.every((l) => /^《.+》$/.test(l) || META_INFO_RE.test(l) || ROSTER_RE.test(l) || CAST_META_RE.test(l))
}

// 花名册行「名：长描述」抽名
function collectRosterNames(text) {
  const names = []
  for (const line of String(text || '').split('\n')) {
    const l = line.trim()
    if (ROSTER_RE.test(l)) continue
    const m = l.match(/^([^\s：:（(「『"“，。？！、·]{1,12})[：:]\s*(.+)$/)
    if (m && !META_PREFIXES.includes(m[1])) names.push(m[1])
  }
  return names
}

// 附录排版规范化：片名加《》（首个非键值短行）、花名册标题统一为「主要角色」，
// 其余资料行原样保留（角色造型等对出片有用的信息不删）
function formatAppendix(lines) {
  const out = []
  let titled = false
  for (const raw of lines) {
    const l = raw.trim()
    if (!l) continue
    if (ROSTER_RE.test(l)) {
      out.push('主要角色')
      continue
    }
    if (!titled && !/[：:]/.test(l) && l.length <= 30) {
      out.push(/^《.*》$/.test(l) ? l : `《${l}》`)
      titled = true
      continue
    }
    out.push(l)
  }
  return out
}

// 行分类：dialogue / quoted / paren / action / transition
function classifyDialogueLine(line) {
  const l = line.trim()
  if (!l) return null
  const pm = l.match(PAREN_LINE_RE)
  if (pm) {
    const inner = pm[1].trim()
    // 舞台指示 vs 语气提示：命中上面两条之一即动作；其余（低声/冷笑/哽咽）算语气提示
    if (ACTION_LEAD_RE.test(inner) || ACTION_VERB_RE.test(inner)) return { kind: 'action', text: l }
    return { kind: 'paren', text: inner }
  }
  if (TRANSITION_RE.test(l)) {
    const tm = l.match(TRANSITION_RE)
    const target = (tm[2] || '').replace(/[。．.\s]+$/g, '').trim()
    return { kind: 'transition', verb: tm[1], target }
  }
  // 平台台词行必须先于元信息判定：「台词：【名（提示）："内容"】」虽然以「台词」开头，
  // 但它是真对白（只是被平台记法包了一层），判成元信息就等于把全剧台词原样冻住、对白数归零。
  let m = l.match(PLATFORM_LINE_RE)
  if (m) return { kind: 'dialogue', name: m[1].trim(), paren: (m[2] || '').trim(), text: stripQuotes(m[3]) }
  m = l.match(PLATFORM_SUBTITLE_RE)
  if (m) return { kind: 'meta', text: `字幕：${m[1].trim()}` }
  // 元信息行（时长/画幅/类型/声音/字幕…）：不是戏，也不是动作——原样透传，不加 △
  if (isMetaLine(l)) return { kind: 'meta', text: l.trim() }
  m = l.match(DIALOGUE_P1)
  if (m) return { kind: 'dialogue', name: m[1].trim(), paren: m[2].trim(), text: stripQuotes(m[3]) }
  // 说话动词形（名[语气]说/问/答：台词）先于 P2，否则 name 会带上动词
  const sv = matchSpeechVerbLine(l)
  if (sv) return { kind: 'dialogue', name: sv.name, paren: sv.tone, text: stripQuotes(sv.text) }
  m = l.match(DIALOGUE_P2)
  if (m) {
    // 「名：内容」无法区分角色台词与小标题/花名册，是否判对白由主流程用角色表与出现频次裁决。
    // viaP2 标记这条弱信号路径；quoted 记录台词是否带引号（引号是强信号）。
    const name = m[1].trim()
    const tail = String(m[2] || '').trim()
    // 强信号：名是人名形 + 文本是台词形 → 无需人工确认，直接定对白。
    // 没有这一步，无「人物：」行的剧本会 100% 把对白降级成 △动作（语义结构被打散）。
    const strong =
      NAME_SHAPE_RE.test(name) &&
      !LABEL_HEAD_RE.test(name) &&
      SPEECH_TAIL_RE.test(tail) &&
      tail.length <= SPEECH_TAIL_MAX
    if (strong) return { kind: 'dialogue', name, paren: '', text: stripQuotes(tail) }
    return {
      kind: 'dialogue',
      name,
      paren: '',
      text: stripQuotes(tail),
      viaP2: true,
      quoted: /^[「『“"]/.test(tail),
    }
  }
  const q = l.match(QUOTED_LINE_RE)
  if (q) return { kind: 'quoted', text: q[1].trim() }
  return { kind: 'action', text: l }
}

// 场景行内的时间槽判定（整段相等，含单字「日/夜/晨/昏」）。
// 不复用全局 TIME_WORD_RE 做正文扫描——那样「日记」「日历」会被误判成时间。
const TIME_SLOT_RE = new RegExp(`^(${Object.keys(TIME_MAP).join('|')})$`)

// 「场景：外景·动物园·午后」→ 槽位。末段天气槽位按 WEATHER_RE 剥离（红果场标无天气槽位），
// 否则地点会黏上「晴」等天气字；非末段的气象字（如地点「雨花亭」）不受影响
function parseSceneMeta(content) {
  const parts = String(content || '').split(/[·\-—－、：:，,\s]+/).filter(Boolean)
  let weather = ''
  if (parts.length >= 2 && WEATHER_RE.test(parts[parts.length - 1])) weather = parts.pop()
  let type = ''
  let time = ''
  const locParts = []
  for (const p of parts) {
    if (/^(内景|内|INT)$/i.test(p)) type = '内景'
    else if (/^(外景|外|EXT)$/i.test(p)) type = '外景'
    else if (!time && TIME_SLOT_RE.test(p)) time = p
    else locParts.push(p)
  }
  return { type, time, location: locParts.join(''), weather }
}

// ── 序列化 ─────────────────────────────────────────────────────────────────

// 平台格式单场：场次N：标题 / 场景：… / 人物：… / 动作顶格 / 对白单行
// 与 server/ai/scriptFormat.js 的 canonical 口径对齐（场次N：无空格、场景用·分隔、
// 对白用全角冒号 + 直角双引号）。
function serializePlatformScene(sc, index) {
  const out = []
  const locKnown = sc.location && sc.location !== '未注明地点'
  const title = sc.title || (locKnown ? sc.location : '') || '（标题待补）'
  out.push(`场次${index + 1}：${title}`)
  out.push(locKnown ? `场景：${sc.type}·${sc.location}·${sc.time}` : `场景：（待补充：内景/外景·地点·时间）`)
  // 时间码不能塞进场景行（会被当地点吃掉），单独挂元信息行，原文不丢
  if (sc.timecode) out.push(`时长：${sc.timecode}`)
  if (sc.cast.length) out.push(`人物：${sc.cast.join('、')}`)
  out.push('')
  for (const b of sc.blocks) {
    if (b.kind === 'action') {
      for (const l of b.lines) out.push(l)
    } else if (b.kind === 'meta') {
      out.push(b.text)
    } else if (b.kind === 'transition') {
      out.push(b.target ? `${b.verb}：${b.target}` : b.verb)
    } else {
      const paren = b.paren ? `（${b.paren}）` : ''
      out.push(`${b.name}${paren}："${b.text}"`)
    }
    out.push('')
  }
  return out
}

// ── 红果直接序列化 ──────────────────────────────────────────────────────────
//
// 红果输出不再「先出平台格式、再折回红果」：那样等于把同一份文本解析两遍，
// 而两遍用的正则不同 —— 输入被判成动作的行，在第二遍里会被重新判成对白
//（实测：小标题行丢 △、行业场标被拆成两场、占位场标退化成正文）。
// 本函数直接消费已确定的 blocks，不再做任何二次语义推断。

const PENDING_SLOT = '（待补充）'
const RF_MARKER_RE = /^\s*【[^】]*】\s*$/
const RF_RULE_RE = /^\s*[-=]{3,}\s*$/

function serializeRedfruitScene(sc, index) {
  const out = []
  const locKnown = sc.location && sc.location !== '未注明地点'
  const time = sc.time ? TIME_MAP[sc.time] || sc.time : PENDING_SLOT
  const setting = sc.type === '外景' ? '外' : sc.type === '内景' ? '内' : PENDING_SLOT
  const location = locKnown ? sc.location : PENDING_SLOT
  out.push(`1-${index + 1}  ${time} ${setting} ${location}`)
  if (sc.cast.length) out.push(`人物：${sc.cast.join(' ')}`)
  if (sc.timecode) out.push(`时长：${sc.timecode}`)
  // 天气无红果场标槽位，作为可选元信息行保留（服务端 scriptDocument 同口径）。
  if (sc.weather) out.push(`天气：${sc.weather}`)
  for (const b of sc.blocks) {
    if (b.kind === 'action') {
      for (const l of b.lines) {
        if (!l.trim()) continue
        // 标记行（【闪回】）、分隔线、已有 △ 的行原样保留
        out.push(RF_MARKER_RE.test(l) || RF_RULE_RE.test(l) || /^\s*△/.test(l) ? l.trim() : `△${l}`)
      }
    } else if (b.kind === 'meta') {
      out.push(b.text)
    } else if (b.kind === 'transition') {
      out.push(b.target ? `${b.verb}：${b.target}` : b.verb)
    } else {
      out.push(`${b.name}${b.paren ? `（${b.paren}）` : ''}：${b.text}`)
    }
  }
  return out
}

// ── 主流程 ─────────────────────────────────────────────────────────────────

const DIALOGUE_INDENT = '    '
const DEFAULT_TIME = '白天'
const DEFAULT_TYPE = '内景'
// 归属不了的说话人占位符。它也是转换器自己的产出，回读时必须认得出来，
// 否则二次转换会被当成未知名字降级成动作行（实测：对白变成 △[说话人待补]：…）。
const PLACEHOLDER_SPEAKER = '[说话人待补]'

// 对外输出排版：只有红果一种（用户要求「不要搞多套」，2026-10-27 第十二轮统一）。
// 内部序列化先出平台 canonical，再经 redfruitFormatter 折成红果格式——
// 平台格式容忍缺槽位，红果场标必须填满四要素，缺槽位时格式化器会明示（待补充）而不是编造。
import { TIME_MAP, matchHeading, WEATHER_RE } from './redfruitFormatter.js'

export const OUTPUT_STYLES = [
  {
    value: 'redfruit',
    label: '红果格式',
    hint: '场次1-1 日/夜 内/外 地点｜△动作｜名（提示）：台词（不加引号）。投稿红果与平台生产通用。',
  },
]

/**
 * 转换任意文本为剧本格式（纯函数）。
 * @param {string} rawText 原始粘贴文本
 * @param {{ style?: 'redfruit'|'platform'|'industry', decisions?: Record<string, 'action'|'dialogue'> }} [options]
 *   style 输出排版，默认 redfruit；platform/industry 为内部/历史兼容。
 *   decisions 可疑行的人工裁决，键为 suspects 的 id；不带时按各项 guess 输出。
 * @returns {{ text: string, stats: { scenes: number, dialogues: number, characters: string[], unknownSpeakers: number, headerLines: number, inferredHeadings: number }, suspects: Array<{ id: string, raw: string, guess: string, reason: string, options: string[] }> }}
 */
export function convertScriptFormat(rawText, options = {}) {
  const style = options?.style === 'redfruit' || !options?.style ? 'redfruit' : options.style
  const decisions = options?.decisions || {}
  const suspects = []
  const normalized = String(rawText || '').replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ')
  const emptyStats = { scenes: 0, dialogues: 0, characters: [], unknownSpeakers: 0, headerLines: 0, inferredHeadings: 0 }
  if (!normalized.trim()) return { text: '', stats: emptyStats, suspects }

  const lines = normalized.split('\n')

  // 1) 场边界扫描：显式场头 / 场景元信息行 / 双空行兜底
  const rawScenes = []
  let current = null
  let blankRun = 0
  const headerLines = []

  for (const line of lines) {
    const l = line.trim()
    if (!l) {
      blankRun += 1
      if (current) current.lines.push('')
      else if (headerLines.length) headerLines.push('')
      continue
    }
    const tc = l.match(TIMECODE_RE)

    if (SCENE_MARK_RE.test(l)) {
      const title = l
        .replace(/^#{0,6}\s*/, '')
        .replace(/^(?:场次\s*[一二三四五六七八九十\d]+\s*|第\s*[一二三四五六七八九十百\d]+\s*场\s*|【\s*场次\s*[^】]*】\s*|={2,}\s*场次[^=]*?={2,}\s*|scene\s*\d+)[：:]?\s*/i, '')
        .replace(TIMECODE_RE, '')
        .trim()
      current = { kind: 'mark', title, timecode: tc ? `${tc[1]}–${tc[2]}` : '', lines: [] }
      rawScenes.push(current)
      blankRun = 0
      continue
    }
    // 行业/红果场标统一走 redfruitFormatter 的 matchHeading（唯一实现）：
    // 「1. 外景 地点 夜」「INT. KITCHEN - NIGHT」「1-1 日 内 地点」「内景 - 客厅 - 夜」全覆盖。
    // platform 形（「场次N：标题」）只有标题没有槽位，交给下面的 SCENE_MARK_RE 提取。
    const h = matchHeading(l)
    if (h && h.kind !== 'platform') {
      current = {
        kind: 'film',
        slots: {
          type: h.setting === '外' ? '外景' : '内景',
          time: h.time || '',
          location: h.location || '',
        },
        title: '',
        timecode: tc ? `${tc[1]}–${tc[2]}` : '',
        lines: [],
      }
      rawScenes.push(current)
      blankRun = 0
      continue
    }
    const sm = l.match(SCENE_META_RE)
    if (sm) {
      const slots = parseSceneMeta(sm[2])
      const curEmpty = current && !current.lines.some((x) => x.trim())
      if (curEmpty) {
        // 场景行紧跟场头出现：并入当前场
        current.sceneMeta = slots
        current.lines.push(l)
      } else {
        // 场景行独立成新场
          current = { kind: 'meta', slots, title: '', timecode: '', sceneMeta: slots, lines: [l] }
        rawScenes.push(current)
      }
      blankRun = 0
      continue
    }
    if (!current) {
      // 第一个场头之前的内容：先攒着，后面决定是附录还是第一场正文
      headerLines.push(l)
      continue
    }
    const cls = classifyDialogueLine(l)
    if (blankRun >= 2 && cls?.kind !== 'dialogue' && cls?.kind !== 'quoted') {
      // 双空行兜底切场：新行不是对白续接才切
      current = { kind: 'para', title: '', timecode: '', lines: [l] }
      rawScenes.push(current)
      blankRun = 0
      continue
    }
    blankRun = 0
    current.lines.push(l)
  }

  // 2) 头部块归属：判定为资料块（元信息/角色卡）→ 附录；否则是第一场正文
  //    （小说式文本无显式场头，开头正文不能因「场景：」行出现而被误归附录）
  if (headerLines.length) {
    // 首个场标之前整块都是作品资料（「《雨夜》」+「类型：…」）时留在附录，不要塞成第一场。
    // 旧逻辑只看资料块判据（需 ≥2 条元信息），两行的头部会被判成一场戏。
    if (!(isHeaderBlock(headerLines) || isRosterOrMetaBlock(headerLines.join('\n')))) {
      rawScenes.unshift({ kind: 'para', title: '', timecode: '', lines: [...headerLines, ''] })
      headerLines.length = 0
    }
  }

  // 3) 花名册名（附录文本抽）→ 已知角色表
  const nameSet = new Set(collectRosterNames(headerLines.join('\n')))

  const stats = { ...emptyStats, headerLines: headerLines.filter((l) => l.trim()).length }
  const processed = []
  for (const sc of rawScenes) {
    const bodyWithHead = (sc.kind === 'mark' ? `场次：${sc.title}` : sc.lines[0] || '') + '\n' + sc.lines.join('\n')
    if (isRosterOrMetaBlock(bodyWithHead)) {
      // 资料块场：整场移附录（场次概括标题不再保留，标准场头不承载）
      for (const l of sc.lines) if (l.trim()) headerLines.push(l)
      stats.headerLines = headerLines.filter((l) => l.trim()).length
      // 顺带吸收资料块里的花名册名
      collectRosterNames(sc.lines.join('\n')).forEach((n) => nameSet.add(n))
      continue
    }
    processed.push(sc)
  }

  const serialized = []
  let lastTime = ''

  for (const sc of processed) {
    const blocks = []
    let lastSpeaker = ''
    let parenCarry = ''
    let pendingAction = []
    const castLine = []
    const speakerFreq = collectSpeakerFreq(sc.lines)

    const flushAction = () => {
      if (pendingAction.length) {
        blocks.push({ kind: 'action', lines: pendingAction })
        pendingAction = []
      }
    }

    for (const raw of sc.lines) {
      const l = raw.trim()
      if (!l) {
        if (pendingAction.length) pendingAction.push('')
        continue
      }
      if (SCENE_META_RE.test(l) && sc.sceneMeta) continue // 已并入场头的场景行
      const cm = l.match(CAST_META_RE)
      if (cm) {
        // 人物行可能是被误贴的表头（实测生产剧本出现过「人物：**片名** **时长** … 声音 台词 字幕」，
        // 旧逻辑把 10 个字段名当成了角色）。噪声项直接跳过，不进人物表也不进已知角色表。
        for (const n of parseCastNames(cm[2])) {
          if (castLine.includes(n)) continue
          castLine.push(n)
          nameSet.add(n)
        }
        // 人物行带造型描述时（「**人物**：一二（白色圆胖布偶 · 草帽…）｜布布（…）」）
        // 名字照抽进角色表，但原行必须整条透传——描述是不可再生的信息，
        // 旧逻辑 cm 匹配后直接 continue，把角色造型整段吞掉（内容丢失）。
        if (/[（(]/.test(cm[2])) {
          flushAction()
          blocks.push({ kind: 'meta', text: l.trim() })
        }
        continue
      }

      const cls = classifyDialogueLine(l)
      if (!cls) continue
      if (cls.kind === 'transition') {
        // 转场独立成行，打断对白提示挂接
        flushAction()
        blocks.push({ kind: 'transition', verb: cls.verb, target: cls.target })
        parenCarry = ''
        continue
      }
      if (cls.kind === 'meta') {
        flushAction()
        blocks.push({ kind: 'meta', text: cls.text })
        continue
      }
      if (cls.kind === 'paren') {
        parenCarry = cls.text
        continue
      }
      if (cls.kind === 'quoted') {
        // 无说话人引号台词：仅当紧跟上一条对白（中间无动作块）才归属；否则占位
        flushAction()
        const last = blocks[blocks.length - 1]
        const adjacent = last?.kind === 'dialogue' && lastSpeaker && last.name === lastSpeaker
        const name = adjacent ? lastSpeaker : PLACEHOLDER_SPEAKER
        if (!adjacent) stats.unknownSpeakers += 1
        blocks.push({ kind: 'dialogue', name, paren: parenCarry, text: cls.text })
        parenCarry = ''
        stats.dialogues += 1
        continue
      }
      if (cls.kind === 'dialogue') {
        // 「名：内容」弱信号裁决：已知角色 / 本场多次开口 / 台词带引号 三者满足其一才直接判对白，
        // 否则登记为可疑行，默认按动作原样保留（内容零丢失），由调用方确认后带 decisions 重算。
        const knownSpeaker =
          cls.name === PLACEHOLDER_SPEAKER ||
          castLine.includes(cls.name) ||
          nameSet.has(cls.name) ||
          (speakerFreq.get(cls.name) || 0) >= 2
        if (cls.viaP2 && !cls.quoted && !knownSpeaker) {
          const id = `S${suspects.length + 1}`
          suspects.push({ id, raw: l, guess: 'action', reason: 'name-not-in-cast', options: ['action', 'dialogue'] })
          if (decisions[id] !== 'dialogue') {
            pendingAction.push(l)
            continue
          }
        }
        flushAction()
        const paren = cls.paren || parenCarry
        parenCarry = ''
        blocks.push({ kind: 'dialogue', name: cls.name, paren, text: cls.text })
        lastSpeaker = cls.name
        stats.dialogues += 1
        nameSet.add(cls.name)
        continue
      }
      pendingAction.push(l)
    }
    flushAction()

    // 场头槽位：显式（影视场头/场景行）> 推断（模式/词表）> 缺省
    let type = sc.kind === 'film' ? sc.slots.type : ''
    let time = sc.kind === 'film' ? sc.slots.time : ''
    let location = sc.kind === 'film' ? sc.slots.location : ''
    if (sc.sceneMeta) {
      type = type || sc.sceneMeta.type
      time = time || sc.sceneMeta.time
      location = location || sc.sceneMeta.location
    }
    const bodyAll = sc.lines.join(' ')
    if (!location) {
      location =
        findLocationByDict(`${sc.title} ${bodyAll}`) ||
        (sc.title && PLACE_SUFFIX_RE.test(sc.title) && sc.title.length <= 8 ? sc.title : '') ||
        findLocationByPattern(bodyAll) ||
        '未注明地点'
    }
    if (!time) time = findTimeWord(`${sc.title} ${bodyAll}`)
    if (!type) type = classifyLocation(location)

    let inferred = false
    if (!time) {
      // 剧本惯例：不写时间 = 延续上一场；首场才用默认值
      time = lastTime || DEFAULT_TIME
      if (!lastTime) inferred = true
    }
    lastTime = time
    if (!type) { type = DEFAULT_TYPE; inferred = true }
    if (location === '未注明地点') inferred = true
    if (inferred) stats.inferredHeadings += 1

    // 本场人物：人物行 ∪ 说话人（按出场序，占位符除外）∪ 本场被提及的已知角色（无台词出场）
    const speakers = []
    for (const b of blocks) {
      if (b.kind === 'dialogue' && b.name !== PLACEHOLDER_SPEAKER && !speakers.includes(b.name)) speakers.push(b.name)
    }
    const mentioned = [...nameSet].filter(
      (n) => n && n !== PLACEHOLDER_SPEAKER && bodyAll.includes(n) && !castLine.includes(n) && !speakers.includes(n)
    )
    const cast = [...castLine, ...speakers.filter((s) => !castLine.includes(s)), ...mentioned]

    serialized.push({ type, location, time, weather: sc.sceneMeta?.weather || '', timecode: sc.timecode || '', title: sc.title || '', blocks, cast })
    stats.scenes += 1
  }

  stats.characters = [...nameSet].filter((n) => n && n !== PLACEHOLDER_SPEAKER)

  // 4) 序列化输出
  const out = []
  if (headerLines.length) {
    for (const l of formatAppendix(headerLines)) out.push(l)
    // 红果格式没有附录分隔线；输出它会被下一轮解析当成正文（幂等破裂）
    if (style === 'redfruit') out.push('', '')
    else out.push('', '————————————————', '', '')
  }
  for (let i = 0; i < serialized.length; i++) {
    const sc = serialized[i]
    if (style === 'redfruit') {
      out.push(...serializeRedfruitScene(sc, i))
      if (i < serialized.length - 1) out.push('')
      continue
    }
    if (style === 'platform') {
      out.push(...serializePlatformScene(sc, i))
      if (i < serialized.length - 1) out.push('')
      continue
    }
    out.push(`${sc.type} - ${sc.location} - ${sc.time}${sc.timecode ? ` ${sc.timecode}` : ''}`.toUpperCase())
    if (sc.cast.length) {
      out.push('')
      out.push(`人物：${sc.cast.join('、')}`)
    }
    out.push('')
    for (const b of sc.blocks) {
      if (b.kind === 'action') {
        for (const l of b.lines) out.push(l)
      } else if (b.kind === 'transition') {
        out.push(b.target ? `${b.verb}：${b.target}` : b.verb)
      } else {
        out.push(b.name)
        if (b.paren) out.push(`${DIALOGUE_INDENT}（${b.paren}）`)
        for (const seg of wrapText(b.text)) out.push(DIALOGUE_INDENT + seg)
      }
      out.push('')
    }
    if (i < serialized.length - 1) out.push('')
  }
  // 收敛：红果场间 1 空行，平台块间 1 空行 / 场间 2 空行，结尾单个换行
  const joined = out.join('\n')
  const text =
    (style === 'redfruit'
      ? joined.replace(/\n{3,}/g, '\n\n')
      : joined.replace(/\n{4,}/g, '\n\n\n')
    ).replace(/^\n+|\n+$/g, '') + '\n'

  return { text, stats, suspects }
}

// ── 渲染预览辅助（视图用：按行上下文识别输出行类型做高亮）───────────────────

/**
 * 识别输出文本每行的类型，供渲染预览高亮。
 * kind: heading | note | cast | name | paren | dialogue | transition | action
 */
export function classifyOutputLines(text) {
  const lines = String(text || '').split('\n')
  const result = []
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]
    const t = l.trim()
    let kind = 'action'
    if (!t) kind = 'blank'
    else if (/^(内景|外景|INT|EXT)(?=[\s.．\-—：:]|$)/i.test(t)) kind = 'heading'
    else if (/^—{4,}$/.test(t)) kind = 'note'
    else if (/^(人物[：:]|主要角色$)/.test(t)) kind = 'cast'
    else if (TRANSITION_RE.test(t)) kind = 'transition'
    else if (l.startsWith('    ')) {
      kind = PAREN_LINE_RE.test(t) && t.startsWith('（') ? 'paren' : 'dialogue'
    } else {
      // 顶格短行 + 下一行是对白/括号缩进行 → 角色名
      const next = lines[i + 1] || ''
      if (t.length <= 12 && !/[，。？！：:、]/.test(t) && (next.startsWith('    ') || PAREN_LINE_RE.test(next.trim()))) {
        kind = 'name'
      }
    }
    result.push({ text: l, kind })
  }
  return result
}
