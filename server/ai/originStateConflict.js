// 原文状态 vs 镜头描述 确定性对撞机检（零 LLM / 零模型调用 / 零新增模型调用）
// ---------------------------------------------------------------------------
// 缺陷（已实证）：分镜创作会把剧本写明的人物状态"合理化"改写——原文「布布睁着眼睛」被写成
// 「两者均闭眼静止」，原文「一二闭着眼睛」被为了让口型可见改写成「双眼睁开」。模型不是乱写，
// 是在替剧本做选择，但结果就是输出与原文不符。唯一的语义防线是 LLM 复核员，同一份稿两次结论
// 不同（一次报错一次放过），不可作为防线（见 storyboardScan.js 里复核降级的注释）。
//
// 本模块回答一个纯确定性的事实问题：**某角色在某一镜的有效原文状态，与该镜文字里的写法是否相反**。
// 输入全部是库内结构化行（episode_script_beats 的 requirements_json + shots 行的中文字段），
// 同一份数据跑两次结果完全一致。
//
// 判据边界（克制优先，宁可漏报不要误报）：
//   · 只判 kind=state 且能归一到「睁眼/闭眼」这一族的事实（type 含「闭」→ closed，含「睁」→ open）；
//     其余 state（姿态/位置/表情/环境）本批不判。
//   · 只用 review_status=confirmed 的拍点：未核对的事实可能是抽取错误，不得拿去指认用户；
//     required=false 的事实视为可选，不判。
//   · 状态词表只收明确表述，**不收「睡眠/睡着/静止」**——那是推断（闭眼≠睡着），误伤面大。
//   · 归因按**小句**判定：点名全称（本小句点了 ≥2 个角色 + 「均/都」/强全称词）优先套到点名的
//     每个角色；否则状态词必须与本小句内的角色名直接相邻（前 8 字 / 后 6 字内，或中间只有「的/之」）；
//     本小句没有点名时，只在「上一个点名小句以某角色名开头且唯一」的情况下承接。其余一律不归因——
//     宁可漏报，绝不错记到旁边的角色头上（实证：镜1-6「一二保持脸部贴合布布的姿势不动…始终闭眼」
//     用 ±60 字窗口会把「闭眼」错记给布布，进而对原文一致的合法描述误报）。
//   · 变化态豁免**必须有原文依据**：同一字段里同一角色正反两种状态都被写到（写了变化）时，
//     只有满足其一才豁免——① 本集拍点事实里该角色**闭过也睁过**（剧本支持这个角色会变化）；
//     ② 本镜 script_span 自己写到了与该角色有效事实相反的状态（这一镜原文就描述了变化）。
//     两条都不满足 = 分镜自造了一个原文没有的变化阶段，照常判冲突
//     （ep48 实证：「一二闭着眼，随后睁开看向布布」是「闭眼角色为了让口型可见而睁眼」最自然的写法，
//     不能整类放行）。豁免按角色分组，两人各写一句（「一二闭眼，布布睁眼」）不会被连带豁免。
//   · 时间窗：事实自其所属拍点对应的那一镜起生效，直到该角色出现相反状态事实的那一镜；
//     在此之前不约束，也**不倒推**更早的镜（后续拍点的事实不能反推本镜更早的状态，
//     与 ai/storyboardSemanticReview.js 的复核口径一致）。拍点→镜的映射复用 scriptBeatCoverage
//     的归一化包含匹配，匹配不上的镜不参与判定。
import { mapShotToBeats } from './scriptBeatCoverage.js'

// ── 眼睛状态词表（唯一事实源，克制：只收明确表述，不收推断）─────────────────
// 长词在前：同一位置优先取最长匹配，消息里引用的「写成了什么」才不会被截断成半句。
const EYE_WORDS = {
  closed: [
    '闭着眼睛', '闭着双眼', '闭着两眼', '闭上双眼', '闭上眼睛', '闭上眼',
    '双眼闭合', '眼睛闭合', '双眼紧闭', '紧闭双眼',
    '闭着眼', '闭目', '闭眼',
  ],
  open: [
    '睁着眼睛', '睁着双眼', '睁开双眼', '睁开眼睛', '双眼睁开', '眼睛睁开',
    '睁着眼', '睁开眼', '睁眼', '睁开', '眼神可见', '半睁',
  ],
}
const EYE_RE_SOURCE = {
  closed: EYE_WORDS.closed.join('|'),
  open: EYE_WORDS.open.join('|'),
}

// 变化短语：平台自己就在指导用户这么写（storyboardContractValidator.js 的 R 侧修法提示原话
// 「仅当剧情确实需要睁眼时才写「先闭后睁」的变化」）。「先闭后睁」里的「闭」不是独立状态词，
// 词表抓不到，若不单独识别，这类写法只会被归成 open——而它实际同时写了两个状态。
// 只收这几种无歧义的固定搭配，不做「闭…后…睁」这类模糊正则。
const EYE_CHANGE_RE_SOURCE = '先闭后睁|先睁后闭|闭后睁|睁后闭|闭转睁|睁转闭|闭→睁|睁→闭'
// 变化连接词（判断"这一句是不是变化句"的唯一依据，见 resolveSubjects ⑥）。
// 只认紧贴在状态词之前的这几个词：它们是"承前主语 + 状态改变"的中文标准连接方式。
// 「便/再」是单字，靠"紧贴状态词"这一步把误伤面压住（「方便」「再次」后面不会紧跟状态词）。
const CHANGE_CONNECTIVE_RE = /(?:随后|然后|接着|之后|继而|转而|便|再)$/
// 取状态词前多少个字来判连接词（「随后」2 字、「然后」2 字，留 4 字余量）
const CONNECTIVE_LOOKBACK = 4

// 小句切分：状态词的归属以「小句」为单位判定，跨小句不继承主语（见文件头「判据边界」）。
const CLAUSE_BOUNDARY = new Set(['，', '。', '；', '、', '！', '？', '：', ',', ';', '!', '?', ':', '…', '\n'])
// 状态词与角色名的直接粘连距离：中文语序里「一二闭着眼睛」「布布的双眼闭合」都在此范围内。
const ADHESION_BEFORE = 8
const ADHESION_AFTER = 6
// 全称说法：显式统称，或「均/都」+ 本小句出现多个角色名（「两者均闭眼」「一二和布布都睁着眼」）。
const STRONG_COLLECTIVE_RE = /两人|俩人|二人|两个角色|二个角色|两角色|两者|二者|双方|两边|所有人|全员|全部角色/

const FIELD_SPECS = [
  ['description', 'description'],
  ['action_note', 'actionNote'],
  ['final_frame', 'finalFrame'],
]

const STATE_LABEL = { closed: '闭眼', open: '睁眼' }

const textOf = (value) => String(value ?? '').trim()

/**
 * 把事实值归一到眼睛状态。只认「闭」/「睁」两个标记字符，二者同时出现视为歧义（如「半睁半闭」）不判；
 * 「睁不开/睁不了」语义其实是闭，词面却含「睁」，同样交回人工复核。
 * @param {string} type 事实 type（如「闭着眼睛」「睁着眼睛」）
 * @returns {'closed'|'open'|null}
 */
export function normalizeEyeState(type) {
  const value = textOf(type)
  if (!value) return null
  if (/睁不开|睁不了|睁不动/.test(value)) return null
  const closed = value.includes('闭')
  const open = value.includes('睁')
  if (closed && open) return null
  if (closed) return 'closed'
  if (open) return 'open'
  return null
}

// 小句区间（不保留分隔符，位置相对整段文本）
function clauseRanges(text) {
  const ranges = []
  let start = 0
  for (let index = 0; index < text.length; index++) {
    if (CLAUSE_BOUNDARY.has(text[index])) {
      if (index > start) ranges.push([start, index])
      start = index + 1
    }
  }
  if (start < text.length) ranges.push([start, text.length])
  return ranges
}

// 角色名出现位置：同一位置取最长匹配，避免「一二」把「一二郎」的前两个字当成自己。
function findNameOccurrences(text, names) {
  const out = []
  if (!names.length) return out
  const sorted = [...names].sort((a, b) => b.length - a.length)
  let index = 0
  while (index < text.length) {
    const hit = sorted.find((name) => text.startsWith(name, index))
    if (hit) {
      out.push({ name: hit, start: index, end: index + hit.length })
      index += hit.length
    } else {
      index += 1
    }
  }
  return out
}

// 状态词匹配（每次新建正则，避免 /g 的 lastIndex 让同一份数据两次结果不同）
// 变化短语（先闭后睁）同时产出 closed 与 open 两条归属：它字面就写了两个状态，
// 让上层「写了变化但原文没依据」的判据能看见。
function stateWordMatches(text) {
  const out = []
  for (const state of ['closed', 'open']) {
    const re = new RegExp(EYE_RE_SOURCE[state], 'g')
    let match = re.exec(text)
    while (match) {
      out.push({ state, word: match[0], start: match.index, end: match.index + match[0].length })
      match = re.exec(text)
    }
  }
  const changeRe = new RegExp(EYE_CHANGE_RE_SOURCE, 'g')
  let change = changeRe.exec(text)
  while (change) {
    for (const state of ['closed', 'open']) {
      out.push({ state, word: change[0], start: change.index, end: change.index + change[0].length })
    }
    change = changeRe.exec(text)
  }
  return out.sort((a, b) => a.start - b.start)
}

const isCollectiveClause = (clause, nameCount) => STRONG_COLLECTIVE_RE.test(clause)
  || (nameCount >= 2 && /均|都/.test(clause))

// 小句句首装饰的剥离：剧本动作行以 `△` 开头（ep48 八条 script_span 有 5 条是 `△…`），
// 还有 ▲●「——@ 空白 等同类装饰。判「句首是不是角色名」时必须先剥掉它们，
// 否则「△一二闭着眼睛，随后睁开眼」不算自带主语 → 话题建不起来 → 变化句的第二小句
// 无人可归因（依据② 在真实数据上直接形同虚设）。
// 按字符类剥（非字母/数字一律视为装饰），不枚举具体符号：换一套剧本装饰符号时判据不会静默失效；
// 也只剥小句起点，正文里的「施压·用手推肩」那个「·」不受影响。
const CLAUSE_HEAD_NOISE_RE = /^[^\p{L}\p{N}]+/u
const clauseHeadText = (clause) => clause.replace(CLAUSE_HEAD_NOISE_RE, '')

// 状态词归属：解析不出唯一主语就放弃（宁可漏报）。
// 返回角色名数组，或 'ALL'（全称说法且本小句没点名 = 套到本镜在场的每个角色）。
// 只有六种可确证的归属，其余一律不归因：
//   ① 点名全称（本小句点了 ≥2 个角色 + 「均/都」或强全称词）：状态套到点名的每个角色
//      （「一二和布布都睁着眼」不能因为布布紧挨着状态词就只算布布）；
//   ② 角色名紧挨在状态词之前（「@一二半睁」「布布的双眼闭合」）；
//   ③ 状态词在角色名之前且中间只有「的/之」（「闭着眼睛的一二」）；
//   ④ 全称说法（「两者均闭眼」「两人都睁着眼」）——小句没点名时套到本镜在场每个角色；
//   ⑤ 本小句完全没有点名 → 承接上文话题，但**只在能证明这是同一主语的谓语延续时**：
//      状态词紧跟变化连接词（「随后睁开」），或该话题在本字段里已经有过相反状态的归属
//      （「闭着眼，睁开眼说…」——主语已由上文锁定，这是变化对的后半）；
//   ⑥ 本小句只出现宾语、主语承前，且状态词紧跟变化连接词（「随后睁开看向布布」）。
// 反例（实测误报）：镜1-4 形状「@布布怀里蜷着，双眼闭合。」（真实主语是一二，整句只点了布布）
// ——没有连接词、也没有"布布已闭/已睁"的前文，⑤ 一旦无条件承接就会把「双眼闭合」记给布布，
// 对与原文一致的合法描述报冲突。所以⑤与⑥同口径：必须有"同一主语谓语延续"的正面证据。
function resolveSubjects(word, clauseNames, collective, topicName, clauseHasSubject, topicStates, otherNameBetween) {
  const unique = [...new Set(clauseNames.map((o) => o.name))]
  if (unique.length >= 2 && collective) return unique
  const before = clauseNames.filter((o) => o.end <= word.start && word.start - o.end <= ADHESION_BEFORE)
  if (before.length) return [before[before.length - 1].name]
  const after = clauseNames.filter((o) => o.start >= word.end
    && o.start - word.end <= ADHESION_AFTER
    && /^[的之]?$/.test(String(word.clauseText || '').slice(word.end - word.clauseStart, o.start - word.clauseStart)))
  if (after.length) return [after[0].name]
  if (collective) return unique.length ? unique : 'ALL'
  if (!topicName) return null
  const connective = CHANGE_CONNECTIVE_RE.test(word.connectiveBefore)
  const opposite = word.state === 'closed' ? 'open' : 'closed'
  // 话题在本字段里已经出现过相反状态 = 变化对已由前文成立，本小句是它的后半
  const topicAlreadyOpposite = Boolean(topicStates && topicStates.has(topicName) && topicStates.get(topicName).has(opposite))
  if (!connective && !topicAlreadyOpposite) return null
  // 中间隔了别的角色名 → 本小句很可能换主语了（省略主语的定语结构），不承接。
  // 实证误报（QA 构造，6/8 自然写法可触发）：「@布布睁着眼睛，怀里蜷着一二，双眼闭合。」
  // ——「双眼闭合」说的是被抱的一二，中间那句只有一个宾语名不会清话题，
  // 于是整段承接给布布，对与原文一致的合法描述报冲突。代价是「中间提到别人再回到同一主语」
  // 会漏报（漏报方向）。这条只在"主语承前"的两条路径上生效，②③①①邻近归因不受影响。
  if (otherNameBetween) return null
  // ⑤ 本小句没有任何角色名：主语承前
  if (!clauseNames.length) return [topicName]
  // ⑥ 本小句只出现宾语、主语承前
  if (!clauseHasSubject) return [topicName]
  return null
}

/**
 * 把一段文字里的眼睛状态词归属到角色。
 * @param {string} text 镜头中文字段（description / actionNote / finalFrame）
 * @param {string[]} names 本集角色名（事实主体与画面点名都按此识别）
 * @returns {{state:'closed'|'open', word:string, subjects:string[]|'ALL'}[]}
 */
export function attributeEyeStates(text, names = [], { includeUnattributed = false } = {}) {
  const value = textOf(text)
  const out = []
  if (!value) return out
  const occurrences = findNameOccurrences(value, names)
  // 话题名：最近一个"自带主语"的小句里的那个角色（多角色小句会把它清空）。
  let topicName = ''
  // 本字段里各角色已被归属到的状态：⑤ 用它判断"变化对是否已由前文成立"。
  const attributedStates = new Map()
  const noteStates = (character, state) => {
    if (!attributedStates.has(character)) attributedStates.set(character, new Set())
    attributedStates.get(character).add(state)
  }
  // 该角色最近一次状态词的结束位置（判「中间有没有换主语」用）；没有状态词的用话题锚点。
  const lastStateEnd = new Map()
  let topicAnchorEnd = 0
  for (const [clauseStart, clauseEnd] of clauseRanges(value)) {
    const clause = value.slice(clauseStart, clauseEnd)
    if (!clause) continue
    const clauseNames = occurrences.filter((o) => o.start >= clauseStart && o.end <= clauseEnd)
    const uniqueNames = [...new Set(clauseNames.map((o) => o.name))]
    const words = stateWordMatches(clause).map((word) => ({
      state: word.state,
      word: word.word,
      start: word.start + clauseStart,
      end: word.end + clauseStart,
      // 归属判定要读「状态词与本角色名之间」的原文，带上小句与偏移
      clauseStart,
      clauseText: clause,
      // 状态词紧前方的一小段（判变化连接词用）
      connectiveBefore: clause.slice(Math.max(0, word.start - CONNECTIVE_LOOKBACK), word.start),
    }))
    // 主语判定：小句开头（剥掉行首装饰如 `△`、前置 @）就是这个角色名 = 小句自带主语。
    const clauseHasSubject = uniqueNames.length === 1 && clauseNames.length === 1
      && clauseHeadText(clause).startsWith(uniqueNames[0])
    if (words.length) {
      const collective = isCollectiveClause(clause, clauseNames.length)
      for (const word of words) {
        // 主语承前时，判「上一次状态归属 → 本次状态词」之间有没有出现别的角色名。
        let otherNameBetween = false
        if (topicName) {
          const from = lastStateEnd.has(topicName) ? lastStateEnd.get(topicName) : topicAnchorEnd
          if (word.start > from) {
            otherNameBetween = findNameOccurrences(value.slice(from, word.start), names)
              .some((o) => o.name !== topicName)
          }
        }
        const subjects = resolveSubjects(word, clauseNames, collective, topicName, clauseHasSubject, attributedStates, otherNameBetween)
        // 无法归因（主语缺失 / 承前话题被中间角色打断）默认丢弃——冲突检测宁可漏报也不能错记到
        // 旁边角色头上。但「无法归因」本身是一个可观测缺陷（多角色镜里状态词不绑主体，模型只能
        // 自己猜），故提供 includeUnattributed 让歧义检测拿到它；冲突检测仍走默认 false。
        if (!subjects) {
          if (includeUnattributed) out.push({ state: word.state, word: word.word, subjects: null })
          continue
        }
        out.push({ state: word.state, word: word.word, subjects })
        if (subjects !== 'ALL') {
          for (const character of subjects) {
            noteStates(character, word.state)
            lastStateEnd.set(character, word.end)
          }
        }
      }
    }
    // 话题维护：中文主语在句首，只有句首名字才能成为话题；句中出现多个角色名 = 话题不唯一，清空。
    // 句中的单个名字是宾语（「视线正落在…@一二身上」），既不能成为话题、也不该清掉已有话题
    // ——否则「一二闭着眼，随后睁开看向布布」里后一小句的主语就丢了（实测漏报）。
    if (clauseHasSubject) {
      topicName = uniqueNames[0]
      topicAnchorEnd = clauseEnd
    } else if (uniqueNames.length >= 2) topicName = ''
  }
  return out
}

// 事实主体 → 角色名（「一二」「一二的眼睛」「布布的胳膊」都归到「一二」「布布」）。
function resolveSubjectName(subject, names) {
  const value = textOf(subject)
  if (!value) return ''
  const sorted = [...names].sort((a, b) => b.length - a.length)
  return sorted.find((name) => value === name || value.startsWith(name)) || ''
}

// 单个拍点上的眼睛状态事实（只收 state + 可归一 + required!==false + 主体能对上角色）
function eyeFactsOf(beat, names) {
  const facts = Array.isArray(beat?.facts)
    ? beat.facts
    : (Array.isArray(beat?.requirements) ? beat.requirements : [])
  const out = []
  for (const fact of facts) {
    if (!fact || fact.kind !== 'state') continue
    if (fact.required === false) continue
    const state = normalizeEyeState(fact.type)
    if (!state) continue
    const subjectName = resolveSubjectName(fact.subject, names)
    if (!subjectName) continue
    out.push({ fact, state, subjectName })
  }
  return out
}

// 本镜在场角色：三个中文字段 + characters 列点名过的角色（全称说法要落到具体人身上）。
function presentCharacters(shot, names) {
  const sources = FIELD_SPECS.map(([key]) => textOf(shot?.[key]))
  try {
    const listed = JSON.parse(shot?.characters || '[]')
    if (Array.isArray(listed)) sources.push(listed.map((n) => textOf(n)).join('、'))
  } catch { /* characters 非 JSON 时只按文字判定 */ }
  const joined = sources.join('；')
  return [...new Set(findNameOccurrences(joined, names).map((o) => o.name))]
}

function buildIssue({ shotNumber, field, subject, word, state, event }) {
  const factType = textOf(event.fact.type)
  const evidence = textOf(event.fact.evidence)
  const written = STATE_LABEL[state] || state
  return {
    code: 'ORIGIN_STATE_CONFLICT',
    shotNumber,
    message: `镜 ${shotNumber}：剧本原文及事实层写明「${subject}${factType}」（拍点${event.beat.ordinal ?? ''}/证据：${evidence}），`
      + `但本镜 ${field} 把${subject}写成相反状态（「${word}」＝${written}）——人物状态必须照原文写，不得改写；`
      + `若台词/出片需要${subject}${written}，改拍法（只拍嘴部、标画外音），不要改人物状态。`,
    expected: `${subject}${factType}`,
    actual: word,
    evidence,
    field,
    beatOrdinal: event.beat.ordinal ?? '',
    factId: textOf(event.fact.factId),
  }
}

/**
 * 原文状态 vs 镜头描述对撞（纯函数：不查库、不调模型、无副作用）。
 * @param {object} input
 * @param {object[]} input.beats loadEpisodeBeats 行（需要 kind/reviewStatus/ordinal/facts|requirements/sourceText）
 * @param {object[]} input.shots shots 表行（已按时间轴排序；蛇形列 script_span/action_note/final_frame）
 * @param {string[]} input.knownCharacters 本集角色名
 * @returns {{code:string, message:string, shotNumber:string, expected:string, actual:string,
 *   evidence:string, field:string, beatOrdinal:number|string, factId:string}[]} 告警（warn 级）
 */
// ── 眼睛状态时间轴（detect 与 effectiveEyeStatesPerShot 共用）─────────────────
// 时间轴：拍点 → 镜（归一化包含匹配，复用 scriptBeatCoverage 的口径），再按镜序展开成
// 「角色 → 事实事件序列」。事件只记首次落点（同一拍点被多个镜承接时以最早的一镜为准）。
// 只有「已核对 + 能归一到睁闭眼」的拍点才参与：未核对事实可能抽取错了，不能拿去指认用户。
function buildEyeTimeline({ beats = [], shots = [], names = [] }) {
  const candidates = new Map()
  for (const beat of Array.isArray(beats) ? beats : []) {
    if (!beat || beat.kind === 'dialogue') continue
    if (beat.reviewStatus !== 'confirmed') continue
    const eyeFacts = eyeFactsOf(beat, names)
    if (eyeFacts.length) candidates.set(beat, eyeFacts)
  }
  const beatList = [...candidates.keys()]
  const timeline = new Map()
  shots.forEach((shot, index) => {
    const span = shot?.script_span ?? shot?.scriptSpan ?? ''
    if (!textOf(span)) return
    for (const beat of mapShotToBeats(span, beatList)) {
      for (const eyeFact of candidates.get(beat) || []) {
        if (!timeline.has(eyeFact.subjectName)) timeline.set(eyeFact.subjectName, [])
        const events = timeline.get(eyeFact.subjectName)
        if (events.some((ev) => ev.index === index && ev.fact === eyeFact.fact)) continue
        events.push({ index, beat, fact: eyeFact.fact, state: eyeFact.state })
      }
    }
  })
  for (const events of timeline.values()) events.sort((a, b) => a.index - b.index)
  return { candidates, timeline }
}

/**
 * 正向状态查询（纯函数，2026-11-23）：每镜各角色的**有效**眼睛状态（confirmed 拍点事实，
 * 时间窗口径与 detectOriginStateConflicts 完全同源——「本镜或更早最近一条，不倒推」）。
 * 消费方：出片编译期段级 retention 状态声明（ep48 实证：状态在 retention 层声明可显著
 * 提升成片一致性）。只回答「是什么」，不做冲突判定。
 * @returns {Map<string, {character:string, state:'open'|'closed'}[]>} key = 镜号字符串
 */
export function effectiveEyeStatesPerShot({ beats = [], shots = [], knownCharacters = [] } = {}) {
  const out = new Map()
  const names = [...new Set((knownCharacters || []).map((name) => textOf(name)).filter(Boolean))]
  if (!names.length || !Array.isArray(shots) || !shots.length) return out
  const { timeline } = buildEyeTimeline({ beats, shots, names })
  if (!timeline.size) return out
  shots.forEach((shot, index) => {
    const perShot = []
    for (const [character, events] of timeline) {
      let current = null
      for (const event of events) {
        if (event.index > index) break
        current = event
      }
      if (current) perShot.push({ character, state: current.state })
    }
    if (perShot.length) out.set(String(shot?.shot_number ?? shot?.shotNumber ?? ''), perShot)
  })
  return out
}

/**
 * 状态歧义检测（纯函数，2026-11-23 二改）：多角色镜里，状态词**没有绑定到具体角色**、
 * 而本镜在场角色的有效事实状态并不一致时，报 warn。
 *
 * 与 detectOriginStateConflicts 的分工：后者判「写反了」（需要能归因才敢指认），前者判
 * 「写不清」（归因失败本身就是缺陷）。二者互补——对照实证里，IR 版靠逐句绑主体避开了这类
 * 歧义，平台不改稿，只能把「这句没绑主体」显式报出来让人决定。
 *
 * 判据边界（克制）：
 *   · 只报 subjects === null 的（完全无法归因）。集合说法（两人/都）若与事实相反，属冲突，
 *     已由 detectOriginStateConflicts 报出，此处不重复。
 *   · 只在「本镜在场角色里确实存在相反有效状态」时才报——状态一致时集合说法不会画错。
 *   · 只报 confirmed 拍点事实（与冲突检测同源同时间窗），未核对事实不参与。
 * @returns {{code:string,message:string,shotNumber:string,field:string,word:string}[]} 告警（warn 级）
 */
export function detectEyeStateAmbiguity({ beats = [], shots = [], knownCharacters = [] } = {}) {
  const warnings = []
  const names = [...new Set((knownCharacters || []).map((name) => textOf(name)).filter(Boolean))]
  if (!names.length || !Array.isArray(shots) || !shots.length) return warnings
  const { timeline } = buildEyeTimeline({ beats, shots, names })
  if (!timeline.size) return warnings

  shots.forEach((shot, index) => {
    const active = new Map()
    for (const [character, events] of timeline) {
      let current = null
      for (const event of events) {
        if (event.index > index) break
        current = event
      }
      if (current) active.set(character, current.state)
    }
    if (active.size < 2) return
    const present = presentCharacters(shot, names)
    const presentStates = new Map()
    for (const character of present) {
      if (active.has(character)) presentStates.set(character, active.get(character))
    }
    if (new Set(presentStates.values()).size < 2) return
    const shotNumber = String(shot?.shot_number ?? shot?.shotNumber ?? '')
    const pairText = [...presentStates].map(([c, st]) => `${c}（${STATE_LABEL[st] || st}）`).join('、')
    const reported = new Set()
    for (const [fieldKey, fieldLabel] of FIELD_SPECS) {
      const text = textOf(shot?.[fieldKey])
      if (!text) continue
      for (const attribution of attributeEyeStates(text, names, { includeUnattributed: true })) {
        if (attribution.subjects !== null) continue
        // 精度闸（2026-11-23）：只收「双/两」这类**天然指两人**的表述（双眼闭合 / 两眼睁开）。
        // 单数泛指（睁着眼睛 / 闭眼）不报——它通常能由上一个小句的主语承接，实测 8 镜里
        // 这类未归因有 8 处是明确属于某一个人的（1-4「睁着眼睛低头看向怀里」显然是布布），
        // 全报等于把合格描述也标红。宁可漏报，不制造噪声。
        if (!/双眼|两眼|俩眼/.test(String(attribution.word || ''))) continue
        if (reported.has(attribution.word)) continue
        reported.add(attribution.word)
        warnings.push({
          code: 'EYE_STATE_AMBIGUOUS',
          shotNumber,
          field: fieldLabel,
          word: attribution.word,
          expected: pairText,
          actual: attribution.word,
          evidence: '',
          beatOrdinal: '',
          factId: '',
          message: `镜 ${shotNumber}：${fieldLabel}里的「${attribution.word}」没有绑定到具体角色，而本镜在场角色在剧本里的状态并不一致（${pairText}）——模型可能把所有人画成同一状态。请把状态词绑到角色名上（谁闭眼、谁睁眼各写一句）。`,
        })
      }
    }
  })
  return warnings
}

export function detectOriginStateConflicts({ beats = [], shots = [], knownCharacters = [] } = {}) {
  const warnings = []
  const names = [...new Set((knownCharacters || []).map((name) => textOf(name)).filter(Boolean))]
  if (!names.length || !Array.isArray(shots) || !shots.length) return warnings

  const { candidates, timeline } = buildEyeTimeline({ beats, shots, names })
  if (!timeline.size) return warnings

  // 原文依据①（变化态豁免的准入）：该角色在本集**已核对**拍点事实里出现过的眼睛状态。
  // 「闭过也睁过」= 剧本自己支持这个角色会发生睁闭变化，这时分镜写出变化阶段才可能合法；
  // 只出现过一种状态的角色，分镜写出相反阶段必然是自造（ep48：一二只有闭眼事实、布布只有睁眼事实）。
  // 只收 confirmed：豁免是"放行"，拿一条没人核对过的抽取结果当依据去放行真错，
  // 与平台「未核对事实不参与判定」的口径冲突（QA 的 B4 实测）。
  const episodeStates = new Map()
  for (const beat of Array.isArray(beats) ? beats : []) {
    if (!beat || beat.kind === 'dialogue') continue
    if (beat.reviewStatus !== 'confirmed') continue
    for (const eyeFact of eyeFactsOf(beat, names)) {
      if (!episodeStates.has(eyeFact.subjectName)) episodeStates.set(eyeFact.subjectName, new Set())
      episodeStates.get(eyeFact.subjectName).add(eyeFact.state)
    }
  }

  // 时间轴构建与正向状态查询共用 buildEyeTimeline（见下方定义）。

  shots.forEach((shot, index) => {
    // 某镜的有效事实 = 该角色在本镜或更早的镜里最近的一条眼睛状态事实（后续事实不倒推）。
    const active = new Map()
    for (const [character, events] of timeline) {
      let current = null
      for (const event of events) {
        if (event.index > index) break
        current = event
      }
      if (current) active.set(character, current)
    }
    if (!active.size) return
    const shotNumber = String(shot?.shot_number ?? shot?.shotNumber ?? '')
    // 全称说法（两人/均/都）只有真命中时才需要解析在场角色，按需计算一次。
    let present = null
    const presentOf = () => {
      if (!present) present = presentCharacters(shot, names)
      return present
    }
    // 原文依据②（变化态豁免的准入）：本镜 script_span 自己写到了与该角色有效事实相反的状态。
    // 按需解析一次（只有真写了正反两种状态的角色才会问到）。
    let spanStates = null
    const spanStatesOf = (character) => {
      if (!spanStates) {
        spanStates = new Map()
        const span = shot?.script_span ?? shot?.scriptSpan ?? ''
        for (const attribution of attributeEyeStates(span, names)) {
          const subjects = attribution.subjects === 'ALL' ? presentOf() : attribution.subjects
          for (const name of subjects) {
            if (!spanStates.has(name)) spanStates.set(name, new Set())
            spanStates.get(name).add(attribution.state)
          }
        }
      }
      return spanStates.get(character)
    }
    // 变化必须有原文依据：① 本集事实支持该角色两种状态都出现过；② 本镜原文片段自己写了相反状态。
    // 两条都没有 → 不豁免，照常判冲突（分镜自己编了一个原文没有的变化阶段）。
    const changeIsScriptBacked = (character, factState) => {
      if ((episodeStates.get(character)?.size || 0) > 1) return true
      const states = spanStatesOf(character)
      if (!states) return false
      for (const state of states) if (state !== factState) return true
      return false
    }
    // 每镜每角色只报一次：首个命中字段即代表，避免同一处改写刷出三条。
    const reported = new Set()
    for (const [fieldKey, fieldLabel] of FIELD_SPECS) {
      const text = textOf(shot?.[fieldKey])
      if (!text) continue
      const attributions = attributeEyeStates(text, names)
      if (!attributions.length) continue
      // 变化态豁免（按角色、按字段）：同一字段里同一角色正反两种状态都被写到 = 写了一段变化。
      // 但「写了变化」不等于「剧本允许这段变化」——还必须changeIsScriptBacked（原文依据①/②），
      // 否则就是分镜自造变化阶段（ep48 实证：「一二闭着眼，随后睁开看向布布」正是
      // 「闭眼角色为了让口型可见而睁眼」最自然的写法，不能整类放行）。
      // 判据按角色分组，所以「一二闭眼，布布睁眼」（两人各说一句）不会被连带豁免。
      const statesByCharacter = new Map()
      const subjectsOf = (attribution) => (attribution.subjects === 'ALL' ? presentOf() : attribution.subjects)
      for (const attribution of attributions) {
        for (const character of subjectsOf(attribution)) {
          if (!statesByCharacter.has(character)) statesByCharacter.set(character, new Set())
          statesByCharacter.get(character).add(attribution.state)
        }
      }
      for (const attribution of attributions) {
        for (const character of subjectsOf(attribution)) {
          const event = active.get(character)
          if (!event || event.state === attribution.state) continue
          if ((statesByCharacter.get(character)?.size || 0) > 1 && changeIsScriptBacked(character, event.state)) continue
          if (reported.has(character)) continue
          reported.add(character)
          warnings.push(buildIssue({
            shotNumber,
            field: fieldLabel,
            subject: character,
            word: attribution.word,
            state: attribution.state,
            event,
          }))
        }
      }
    }
  })
  return warnings
}
