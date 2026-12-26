// 出片前角色/场景连续性治理（纯函数，零 DB 依赖）。
// 供生成校验、scan-contract、auto-fix 后重扫与出片预检共用，避免各入口各写一份口径。
// 首发只报高置信问题：静态角色外观互斥、人物同向却对视、高置信地物未登记、
// 软承接中持有道具无注销消失、同空间软承接光源方向/色温无依据跳变。
import { isHardCutTransition } from './postHooks.js'
import { findBlockingGazeDirectionConflicts } from './blockingDirection.js'
import { ruleIdForCode } from './ruleRegistry.js'

const COLOR_DEFS = [
  { color: '纯白', en: 'white', re: /纯白|白色|雪白|乳白色/g },
  { color: '奶黄', en: 'cream', re: /奶黄|奶黄色|米白|米色/g },
  { color: '浅棕', en: 'light brown', re: /浅棕|浅棕色|浅褐色/g },
  { color: '金棕', en: 'golden brown', re: /金棕|金棕色/g },
  { color: '深棕', en: 'dark brown', re: /深棕|深棕色/g },
  { color: '棕色', en: 'brown', re: /(?<!浅)(?<!深)(?<!金)棕色?(?!色)/g },
  { color: '黑色', en: 'black', re: /黑色|纯黑/g },
  { color: '灰色', en: 'gray', re: /灰色|灰白色/g },
  { color: '粉色', en: 'pink', re: /粉色|粉红/g },
  { color: '蓝色', en: 'blue', re: /蓝色|天蓝|湖蓝/g },
  { color: '绿色', en: 'green', re: /绿色|草绿/g },
]

const COLOR_WORD_RE = '纯白|白色|雪白|奶黄|奶黄色|米白|米色|浅棕|浅棕色|浅褐色|金棕|金棕色|深棕|深棕色|棕色|褐色|黑色|纯黑|灰色|灰白色|粉色|粉红|蓝色|天蓝|湖蓝|绿色|草绿'
const BODY_PART_RE = '(?:熊猫团子|小熊团子|团子|毛发|皮毛|身体|全身|皮肤|躯体|躯干)'
const ZH_BODY_COLOR_RES = [
  new RegExp(`(${COLOR_WORD_RE})(?:的)?${BODY_PART_RE}`, 'g'),
  // 间隙排除 '@'（2026-11-21 ep48 镜1-3/1-5 实证）：「身体被@蓝色被子覆盖」中 @资产名内含
  // 颜色词，旧间隙类跨过 @ 把道具色算成角色体色（假 CHARACTER_APPEARANCE_CONFLICT）。
  // 颜色归属身体时中间不会出现 @资产引用；@ 后的颜色属于被点名的资产，不是体色。
  // 2026-11-22 补正：颜色词必须在句读/结尾或身体部位前收束，才算「身体是某色」。
  // 反例（ep48 镜1-6 实证）：「身体蜷缩在蓝色被子下」——蓝色是 @蓝色被子 的颜色，
  // 旧间隙类把道具色算成体色，报假 CHARACTER_APPEARANCE_CONFLICT。
  new RegExp(`(?:全身|通体|整体|身体)(?:为|是|呈|覆盖|披着|长着)?[^，。；;@]{0,10}?(${COLOR_WORD_RE})(?=${BODY_PART_RE}|[，。；;]|$)`, 'g'),
  new RegExp(`(?:两人|二人|二者|俩人|两位|他们|她们|它们)[^，。；;@]{0,16}?(${COLOR_WORD_RE})(?:的)?${BODY_PART_RE}`, 'g'),
]
const EN_BODY_COLOR_RES = [
  /\b(pure white|white|cream|light brown|golden brown|dark brown|brown|black|gray|grey|pink|blue|green)\s+(?:fur|body|coat|panda|bear)\b/gi,
  /\b(?:fur|body|coat)\s+(?:is|are|was|were)?\s*(pure white|white|cream|light brown|golden brown|dark brown|brown|black|gray|grey|pink|blue|green)\b/gi,
  /\bboth\s+(?:figures|characters|animals|of them)[^.;]{0,40}?\b(pure white|white|cream|light brown|golden brown|dark brown|brown|black|gray|grey|pink|blue|green)\s+(?:fur|bodies|coats)\b/gi,
]

function canonicalColor(raw) {
  const value = String(raw || '').toLowerCase().replace(/\s+/g, ' ')
  for (const def of COLOR_DEFS) {
    if (value.includes(def.en)) return def.color
  }
  for (const def of COLOR_DEFS) {
    def.re.lastIndex = 0
    if (def.re.test(value)) return def.color
  }
  return ''
}

function collectMatches(text, regexes, source = '') {
  const out = []
  for (const re of regexes) {
    re.lastIndex = 0
    for (const match of String(text || '').matchAll(re)) {
      const raw = String(match[1] || '').trim()
      const color = canonicalColor(raw)
      if (!color) continue
      out.push({ color, raw, source, evidence: String(match[0] || '').trim().slice(0, 80) })
    }
  }
  return out
}

function uniqueColors(facts = []) {
  const seen = new Set()
  return facts.filter((fact) => {
    const key = `${fact.color}|${fact.evidence}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

// 从角色中文资产文本提取“整体体色”事实。只认身体/毛发/团子范围，避免把服饰色算进角色体色。
export function deriveCharacterVisualFacts(character = {}) {
  const source = [character.description, character.appearance]
    .map((x) => String(x || '').trim())
    .filter(Boolean)
    .join('；')
  const facts = uniqueColors(collectMatches(source, ZH_BODY_COLOR_RES, 'zh'))
  if (!facts.length) {
    facts.push(...uniqueColors(collectMatches(source, EN_BODY_COLOR_RES, 'en')))
  }
  return {
    name: String(character.name || '').trim(),
    nameEn: String(character.name_en || character.nameEn || '').trim(),
    bodyColors: facts,
  }
}

function shotNameArray(value) {
  if (Array.isArray(value)) return value.map((x) => String(x || '').trim()).filter(Boolean)
  try {
    const parsed = JSON.parse(String(value || '[]'))
    return Array.isArray(parsed) ? parsed.map((x) => String(x || '').trim()).filter(Boolean) : []
  } catch {
    return []
  }
}

function textOf(row, ...fields) {
  for (const field of fields) {
    const value = row?.[field]
    if (value != null && String(value).trim()) return String(value).trim()
  }
  return ''
}

function rowShotText(row) {
  return [
    textOf(row, 'description'),
    textOf(row, 'finalFrame', 'final_frame'),
    textOf(row, 'worldStateIn', 'world_state_in'),
    textOf(row, 'worldStateOut', 'world_state_out'),
    textOf(row, 'actionNote', 'action_note'),
    textOf(row, 'colorLighting', 'color_lighting'),
  ].filter(Boolean).join('；')
}

function splitClauses(text) {
  return String(text || '').split(/[。；;\n.!?！？]/).map((x) => x.trim()).filter(Boolean)
}

function shotColorDeclarations(row) {
  const names = shotNameArray(row.characters)
  const out = []
  for (const clause of splitClauses(rowShotText(row))) {
    const zhFacts = uniqueColors(collectMatches(clause, ZH_BODY_COLOR_RES, 'zh'))
    const enFacts = uniqueColors(collectMatches(clause, EN_BODY_COLOR_RES, 'en'))
    const facts = [...zhFacts, ...enFacts]
    if (!facts.length) continue
    const directNames = names.filter((name) => clause.includes(name))
    const groupDeclared = /两人|二人|二者|俩人|两位|他们|她们|它们|both/i.test(clause)
    if (directNames.length === 1) {
      for (const fact of facts) out.push({ name: directNames[0], ...fact })
    } else if (directNames.length > 1 && groupDeclared) {
      for (const name of directNames) for (const fact of facts) out.push({ name, ...fact })
    } else if (groupDeclared && names.length >= 2 && names.length <= 3) {
      for (const name of names) for (const fact of facts) out.push({ name, ...fact })
    }
  }
  return out
}

function validateAppearance(rows, continuityCharacters, issue) {
  const characters = (Array.isArray(continuityCharacters) ? continuityCharacters : [])
    .filter((item) => item && typeof item === 'object')
    .map((item) => deriveCharacterVisualFacts(item))
    .filter((item) => item.name && item.bodyColors.length)
  const factByName = new Map(characters.map((item) => [item.name, item]))
  const aliases = new Map()
  for (const item of characters) if (item.nameEn) aliases.set(item.nameEn, item.name)

  for (const row of rows) {
    const names = shotNameArray(row.characters)
    const text = rowShotText(row)
    if (!names.length || !text.trim()) continue
    // 明确换装/变身/滤镜/梦境时，不按静态外观冲突处理。
    if (/换装|变身|染色|滤镜|梦境|回忆|闪回|黑白画面|特效妆/.test(text)) continue
    const declarations = shotColorDeclarations(row)
    const reported = new Set()
    for (const declaration of declarations) {
      const name = aliases.get(declaration.name) || declaration.name
      const expected = factByName.get(name)
      if (!expected || reported.has(name)) continue
      const conflict = expected.bodyColors.some((fact) => fact.color !== declaration.color)
      if (!conflict) continue
      reported.add(name)
      issue(
        'errors',
        'CHARACTER_APPEARANCE_CONFLICT',
        `镜 ${row.shotNumber} 的「${name}」外观与角色资产冲突：资产设定为「${expected.bodyColors.map((f) => f.color).join('/')}」，镜头却写成「${declaration.color}」（${declaration.evidence}）。若为换装/滤镜/变身，请写明触发原因；否则按资产外观改镜头`,
        row,
        {
          assetName: name,
          expected: expected.bodyColors.map((f) => f.color).join('/'),
          actual: declaration.color,
          evidence: declaration.evidence,
        },
      )
    }
  }
}

const FIXED_LAYOUT_FEATURES = [
  { key: '小径', aliases: ['小径', '步道', '山道', '道路', '路径'] },
  { key: '长廊', aliases: ['长廊', '走廊', '连廊'] },
  { key: '台阶', aliases: ['台阶', '阶梯', '石阶'] },
  { key: '桥梁', aliases: ['桥梁', '桥'] },
  { key: '水池', aliases: ['水池', '水塘', '池塘'] },
  { key: '广场', aliases: ['广场', '空地'] },
  { key: '长椅', aliases: ['长椅', '长凳'] },
]

function layoutRegistryText(scene = {}) {
  const list = (value) => (Array.isArray(value) ? value : [])
  // 场景名/宽泛 location 不构成布局账本；只有摘要和空间分析内容能证明“已登记”。
  return [
    ...(scene.summary ? [scene.summary] : []),
    ...list(scene.layoutElements),
    ...list(scene.elements),
    ...list(scene.relations),
    ...list(scene.sharedEnv),
  ].map((x) => String(x || '').trim()).filter(Boolean).join('；')
}

function validateLayout(rows, continuityScenes, issue) {
  const scenes = Array.isArray(continuityScenes) ? continuityScenes : []
  if (!scenes.length) return
  const byName = new Map()
  for (const scene of scenes) {
    const name = String(scene.title || scene.name || '').trim()
    if (name && !byName.has(name)) byName.set(name, scene)
  }
  const contextMissingReported = new Set()
  for (const row of rows) {
    const names = shotNameArray(row.sceneAssets ?? row.scene_assets)
    const text = rowShotText(row)
    if (!text) continue
    for (const sceneName of names) {
      const scene = byName.get(sceneName)
      if (!scene) continue
      const registry = layoutRegistryText(scene)
      const found = FIXED_LAYOUT_FEATURES.filter((feature) => feature.aliases.some((alias) => text.includes(alias)))
      if (!found.length) continue
      if (!registry) {
        if (contextMissingReported.has(sceneName)) continue
        contextMissingReported.add(sceneName)
        issue('warnings', 'CONTINUITY_LAYOUT_CONTEXT_MISSING',
          `场景「${sceneName}」没有可用布局账本（场景摘要与 scene_analysis 均为空），无法判断画面地物是否登记；请先补齐空间分析`,
          row,
          { assetName: sceneName, evidence: text.slice(0, 120) })
        continue
      }
      for (const feature of found) {
        if (feature.aliases.some((alias) => registry.includes(alias))) continue
        issue('warnings', 'SCENE_LAYOUT_ELEMENT_UNREGISTERED',
          `镜 ${row.shotNumber} 使用了场景「${sceneName}」未登记的空间元素「${feature.key}」。当前场景布局只登记：${registry.slice(0, 120)}。请补进场景/空间布局，或改成已登记元素`,
          row,
          { assetName: sceneName, expected: feature.key, actual: registry.slice(0, 160), evidence: text.slice(0, 160) })
      }
    }
  }
}

const PROP_ABSENT_RE = /未入画|不在画面|不在镜头|离开画面|画面外|离手|脱手|放下|放到|交接|交给|收起|摘下|脱下|脱落|甩掉|甩掉|扔掉|丢开|落地|放置|收起|移出|收起/
const PROP_CLOSEUP_RE = /特写|大特写|面部特写|近景/

function validatePropContinuity(rows, issue) {
  for (let index = 1; index < rows.length; index += 1) {
    const previous = rows[index - 1]
    const current = rows[index]
    const transition = textOf(current, 'transitionIn', 'transition_in')
    const hardCut = isHardCutTransition(transition)
    const prevScene = Number(previous.sceneNumber ?? previous.scene_number)
    const currentScene = Number(current.sceneNumber ?? current.scene_number)
    const crossScene = Number.isFinite(prevScene) && Number.isFinite(currentScene) && prevScene !== currentScene
    const carriesAcrossScene = Boolean(textOf(current, 'worldStateIn', 'world_state_in'))
    if (hardCut || (crossScene && !carriesAcrossScene)) continue

    const prevProps = shotNameArray(previous.propAssets ?? previous.prop_assets)
    if (!prevProps.length) continue
    const prevOut = textOf(previous, 'worldStateOut', 'world_state_out')
    const currentText = rowShotText(current)
    const currentProps = new Set(shotNameArray(current.propAssets ?? current.prop_assets))
    const closeup = PROP_CLOSEUP_RE.test(`${textOf(current, 'shotType', 'shot_type')} ${textOf(current, 'cameraAngle', 'camera_angle')}`)
    const reported = new Set()
    for (const prop of prevProps) {
      if (reported.has(prop) || currentProps.has(prop) || closeup) continue
      // 只判断上镜末态仍“持有/佩戴”的道具，避免要求可见地物每镜重复出现。
      const prevClause = splitClauses(prevOut).find((clause) => clause.includes(prop) && /持|拿|握|举|戴|扣|顶|穿|抱着|捧着/.test(clause))
      if (!prevClause) continue
      if (currentText.includes(prop)) continue
      if (PROP_ABSENT_RE.test(`${prevOut}；${currentText}`)) continue
      reported.add(prop)
      issue('warnings', 'CONTINUITY_PROP_DROPPED',
        `镜 ${current.shotNumber} 软承接上一镜，但上镜末态仍持有的道具「${prop}」在本镜既未声明、也无离手/放下/交接/画面外记录（${prevClause.slice(0, 80)}）。如仍持有请补进道具或状态；如已离手请写明`,
        current,
        { assetName: prop, previousShotNumber: previous.shotNumber || previous.shot_number || '', evidence: prevClause.slice(0, 120) })
    }
  }
}

// ── 道具易主跳变（B5，2026-11-03 由草帽断链实证反推）─────────────────────
// CONTINUITY_PROP_DROPPED 只查“道具消失”；“道具跳变/易主无登记”查不出——
// 实证形态：3-3 末帧 wso 登记「小草帽=布布头顶」，4-1 末帧变成「小草帽=狮子头顶」，
// 4-1 描述只写狮子“咬着草帽甩头”，从未交代帽子如何离开布布的头。脚本可过全部
// 既有质检，出片每场随机处理道具，成片必穿帮。
// 判据（承接链上，四条同时满足才报，宁漏勿误）：
//   ① cur 为承接镜（transition_in 声明承接，或 wsi 非空——硬切开场自主构图，不查）；
//   ② 进场态（cur.wsi，缺则取 prev.wso）中道具 X 登记归属主体 A；
//   ③ 出场态（cur.wso）中道具 X 登记归属主体 B，B≠A（主体=条目中等号后出现的
//      角色名；无角色名时取位置短语，位置型跳变不在此报）；
//   ④ cur 的画面过程（description+actionNote）提及道具 X 的转移，但未提及
//      来源主体 A——即“从 A 处获得/离开”没有画面交代。
const PROP_TRANSFER_RE = /咬|叼|衔|夺|抢|接|递|交|放|丢|扔|抛|甩|飞|落|掉|滚|滑|脱|摘|戴|掀|吹|抓|拾|捡|抱|拿|取|顶|挂/

function propOwnerOf(clause, characterNames) {
  const tail = String(clause || '')
  const eq = tail.indexOf('=')
  const source = eq >= 0 ? tail.slice(eq + 1) : tail
  // 去重后再过滤：characterNames 由前后两镜 characters 合并，未去重时同一角色出现两次
  // 会让 owners.length===1 判定永远失败（2026-11-03 调试实证：['甲','乙','甲','乙'] 过滤得
  // ['甲','甲']，长度 2 返回空串，整条规则静默失效）。
  const owners = [...new Set(characterNames)].filter((name) => source.includes(name))
  if (owners.length === 1) return owners[0]
  return ''
}

function propClauseFor(text, prop) {
  return splitClauses(text).find((clause) => clause.includes(`${prop}=`) || clause.includes(`${prop}：`))
}

function validatePropChainJump(rows, issue) {
  for (let index = 1; index < rows.length; index += 1) {
    const previous = rows[index - 1]
    const current = rows[index]
    const transition = textOf(current, 'transitionIn', 'transition_in')
    const hardCut = isHardCutTransition(transition)
    const wsi = textOf(current, 'worldStateIn', 'world_state_in')
    // ① 承接链：硬切且无 wsi 时开场自主构图，跳过
    if (hardCut && !wsi) continue
    const characterNames = [
      ...shotNameArray(previous.characters),
      ...shotNameArray(current.characters),
    ]
    if (!characterNames.length) continue

    const entryText = wsi || textOf(previous, 'worldStateOut', 'world_state_out')
    const outText = textOf(current, 'worldStateOut', 'world_state_out')
    if (!entryText || !outText) continue

    const propNames = new Set([
      ...shotNameArray(previous.propAssets ?? previous.prop_assets),
      ...shotNameArray(current.propAssets ?? current.prop_assets),
    ])
    const processText = [
      textOf(current, 'description'),
      textOf(current, 'actionNote', 'action_note'),
    ].filter(Boolean).join('；')
    if (!processText) continue

    for (const prop of propNames) {
      const entryClause = propClauseFor(entryText, prop)
      const outClause = propClauseFor(outText, prop)
      if (!entryClause || !outClause) continue
      // ② ③ 归属主体提取（角色名型；位置型跳过）
      const ownerIn = propOwnerOf(entryClause, characterNames)
      const ownerOut = propOwnerOf(outClause, characterNames)
      if (!ownerIn || !ownerOut || ownerIn === ownerOut) continue
      // ④ 画面过程须同时交代“道具 + 来源主体”才构成完整转移
      const propInProcess = processText.includes(prop)
      const sourceOwnerInProcess = processText.includes(ownerIn)
      if (propInProcess && sourceOwnerInProcess) continue
      issue('warnings', 'PROP_CHAIN_JUMP',
        `镜 ${current.shotNumber}：道具「${prop}」从「${ownerIn}」跳变为「${ownerOut}」，但本镜画面过程未同时交代「${prop}」与来源主体「${ownerIn}」（进场态：${entryClause.slice(0, 50)}；出场态：${outClause.slice(0, 50)}）。请在 description/actionNote 写明道具如何离开原持有者，或修正状态登记`,
        current,
        { assetName: prop, previousShotNumber: previous.shotNumber || previous.shot_number || '', evidence: `${entryClause.slice(0, 80)} => ${outClause.slice(0, 80)}` })
    }
  }
}

function parseLightingFacts(text) {
  const source = String(text || '')
  const direction = (() => {
    // 「光自X打来/光从X洒下」是中文分镜最常用的光位写法，旧词表只认「光从」+「X侧光」，
    // 实测 8 镜里 7 镜写了明确光位（如「暖黄柔光自画面左前方打来」）却被判「方向缺失」。
    // 2026-12-22：主语常是灯具而非光（「射灯自画面右后方」「顶灯自上方」「嵌灯自上方打亮」），
    // ep52 实测 6 镜因此漏判方向——主语放宽到「光/灯/光源」。
    const zh = source.match(/(?:光|灯|光源)[自从]([^，。；;\s]{1,8})|([^，。；;\s]{1,4})侧光|逆光|顺光|顶光|背光/)
    if (zh) {
      const token = zh[1] || zh[2] || zh[0]
      if (/左/.test(token)) return '左'
      if (/右/.test(token)) return '右'
      if (/上|顶/.test(token)) return '上'
      // 「光从下方映亮下颌」（手机屏幕仰射）是合法光位方向，ep52 场4 两镜漏判（2026-12-22 补）
      if (/下|底/.test(token)) return '下'
      if (/逆|背/.test(token)) return '后'
      if (/前|顺/.test(token)) return '前'
    }
    const en = source.match(/(?:light|lighting|sunlight|rays?)\s+(?:originating\s+|coming\s+)?from\s+(?:the\s+)?(?:frame\s+)?(left|right|above|behind|front|top)(?:\s+side)?/i)
      || (/\b(?:light|lighting|illumination)\b/i.test(source) ? source.match(/\bon\s+the\s+(left|right)\b/i) : null)
    if (en) {
      const value = en[1].toLowerCase()
      if (value === 'left') return '左'
      if (value === 'right') return '右'
      if (value === 'above' || value === 'top') return '上'
      if (value === 'behind') return '后'
      if (value === 'front') return '前'
    }
    return ''
  })()
  const temperature = (() => {
    // 「冷白」是「冷白射灯/冷白顶灯/冷白光」等冷色写法的高频词根（ep52 实测 6 镜漏判），
    // 与暖色表的「暖白」对称（2026-12-22 补）；「冷调」与暖色表「暖调」同理（ep52 第二轮 4-5 漏判）。
    if (/冷光|冷色|冷白|冷调|蓝调|冷蓝|cool|cold/i.test(source)) return '冷色'
    // golden/amber 词根放宽（2026-11-02 ep41 诊断：模型常写 "golden light/bokeh/contour"
    // 这类暖色指示词，旧词表只认 "golden hour" 造成整批漏判）
    // 「暖黄/暖白」是分镜里最常见的色温写法，旧词表只认「暖光/暖色」，导致明确写了暖黄光的
    // 结尾帧被判「色温缺失」（2026-11-23 实测 7/8 镜误报）。
    if (/暖光|暖色|暖黄|暖白|金黄|夕阳|暖调|夕照|橙黄|琥珀|warm|\bgolden\b|amber/i.test(source)) return '暖色'
    // 「冷暖交错」（霓虹等混合光源）显式标记为混合——不归入冷暖单值，避免与相邻镜互斥误报
    if (/冷暖/.test(source)) return '混合'
    if (/月光|夜晚|夜色|夜景|night|moonlight/i.test(source)) return '夜景'
    if (/日光|自然光|白天|上午|正午|正午|daylight|midday|sunlight|natural light/i.test(source)) return '日光'
    return ''
  })()
  return { direction, temperature }
}

function lightingJustified(row) {
  return /开灯|关灯|入夜|傍晚|清晨|黎明|黄昏|天气变化|闪电|雷声|爆炸|火光|转场|跨场|回忆|梦境|闪回|滤镜|调色|时间推移|日夜/.test(rowShotText(row))
}

function incompatibleTemperatures(a = '', b = '') {
  if (!a || !b || a === b) return false
  if ((a === '暖色' && b === '冷色') || (a === '冷色' && b === '暖色')) return true
  if ((a === '日光' && b === '夜景') || (a === '夜景' && b === '日光')) return true
  return false
}

function validateLighting(rows, issue) {
  for (const row of rows) {
    const finalFrame = textOf(row, 'finalFrame', 'final_frame')
    if (finalFrame) {
      const anchor = parseLightingFacts(finalFrame)
      if (!anchor.direction || !anchor.temperature) {
        issue('warnings', 'FINAL_FRAME_LIGHTING_ANCHOR_MISSING',
          `镜 ${row.shotNumber} 的结尾帧缺光源方向或色温锚点：请补一句如「自然日光从画面上方/左侧照入」，避免跨镜光位漂移`,
          row,
          { expected: '光源方向 + 色温', actual: `${anchor.direction || '方向缺失'} / ${anchor.temperature || '色温缺失'}`, evidence: finalFrame.slice(0, 120) })
      }
    }
  }

  for (let index = 1; index < rows.length; index += 1) {
    const previous = rows[index - 1]
    const current = rows[index]
    const transition = textOf(current, 'transitionIn', 'transition_in')
    const hardCut = isHardCutTransition(transition)
    const prevScene = Number(previous.sceneNumber ?? previous.scene_number)
    const currentScene = Number(current.sceneNumber ?? current.scene_number)
    if (hardCut || prevScene !== currentScene) continue
    if (lightingJustified(current)) continue
    // 只比较物理光，不把 color_lighting 的调色参数当成换光源。
    const prevFacts = parseLightingFacts(`${textOf(previous, 'description')}；${textOf(previous, 'finalFrame', 'final_frame')}`)
    const currentFacts = parseLightingFacts(`${textOf(current, 'description')}；${textOf(current, 'finalFrame', 'final_frame')}`)
    const changed = []
    if (prevFacts.direction && currentFacts.direction && prevFacts.direction !== currentFacts.direction) {
      changed.push(`光源方向 ${prevFacts.direction} → ${currentFacts.direction}`)
    }
    if (incompatibleTemperatures(prevFacts.temperature, currentFacts.temperature)) {
      changed.push(`色温 ${prevFacts.temperature} → ${currentFacts.temperature}`)
    }
    if (!changed.length) continue
    issue('warnings', 'LIGHTING_CONTINUITY_UNJUSTIFIED',
      `镜 ${current.shotNumber} 与上一镜同空间软承接，但${changed.join('、')}且无开灯/入夜/天气等剧情依据。请统一光位，或补写变化原因`,
      current,
      { previousShotNumber: previous.shotNumber || previous.shot_number || '', expected: `${prevFacts.direction || prevFacts.temperature || '上一镜光位'}`, actual: `${currentFacts.direction || currentFacts.temperature || '本镜光位'}`, evidence: rowShotText(current).slice(0, 160) })
  }
}

function validateGaze(rows, issue) {
  const conflicts = findBlockingGazeDirectionConflicts(rows.map((row) => ({
    shot: row,
    characters: row.characters,
    worldStateIn: row.worldStateIn ?? row.world_state_in,
    worldStateOut: row.worldStateOut ?? row.world_state_out,
    description: row.description,
    finalFrame: row.finalFrame ?? row.final_frame,
    actionNote: row.actionNote ?? row.action_note,
  })))
  // 同一镜内「A 与 C、B 与 C 同向对视」是同一空间错误，合并成一条，避免用户重复处理。
  const groups = new Map()
  for (const conflict of conflicts) {
    const key = `${conflict.shot?.shotNumber || conflict.shot?.shot_number || ''}|${conflict.dir}`
    if (!groups.has(key)) groups.set(key, { shot: conflict.shot, dir: conflict.dir, names: [], evidence: conflict.evidence })
    const group = groups.get(key)
    for (const name of conflict.names) if (!group.names.includes(name)) group.names.push(name)
  }
  for (const group of groups.values()) {
    issue('errors', 'BLOCKING_GAZE_DIRECTION_CONFLICT',
      `镜 ${group.shot?.shotNumber || group.shot?.shot_number || '?'} 的人物空间朝向无法成立：${group.names.join('、')} 都写「${group.dir}」，却声明对视/看向对方（${group.evidence}）。请改成面对面朝向，或明确写转头/回身后对视`,
      group.shot,
      { expected: '面对面相反朝向', actual: `${group.names.join('、')} 同为「${group.dir}」`, evidence: group.evidence })
  }
}

function normalizeRows(document = {}) {
  const out = []
  for (const [sceneIndex, scene] of (document?.scenes || []).entries()) {
    for (const [shotIndex, raw] of (scene?.shots || []).entries()) {
      out.push({
        ...raw,
        id: raw.id ?? raw.shotId ?? raw.shot_id ?? null,
        sceneNumber: scene.sceneNumber ?? scene.scene_number ?? sceneIndex + 1,
        shotNumber: raw.shotNumber ?? raw.shot_number ?? `${scene.sceneNumber ?? scene.scene_number ?? sceneIndex + 1}-${shotIndex + 1}`,
      })
    }
  }
  return out
}

export function validateContinuityGovernance(document = {}, context = {}) {
  const errors = []
  const warnings = []
  const rows = normalizeRows(document)
  const continuity = context?.continuity || {}
  const characters = continuity.characters ?? context?.characters ?? []
  const scenes = continuity.scenes ?? context?.scenes ?? []

  const push = (bucket, code, message, shot = null, extra = {}) => {
    const target = bucket === 'errors' ? errors : warnings
    const ruleId = ruleIdForCode(code)
    target.push({
      code,
      ...(ruleId ? { ruleId } : {}),
      message,
      shotNumber: shot?.shotNumber || shot?.shot_number || '',
      ...(shot?.id != null ? { shotId: shot.id } : {}),
      ...extra,
    })
  }

  try {
    validateAppearance(rows, characters, push)
    validateGaze(rows, push)
    validateLayout(rows, scenes, push)
    validatePropContinuity(rows, push)
    validatePropChainJump(rows, push)
    validateLighting(rows, push)
  } catch (e) {
    // 连续性治理是增强型机检：自身异常不得让既有分镜校验静默整体失效。
    const code = 'CONTINUITY_GOVERNANCE_SCAN_FAILED'
    warnings.push({
      code,
      ...(ruleIdForCode(code) ? { ruleId: ruleIdForCode(code) } : {}),
      message: `连续性治理扫描异常，本次角色/场景一致性检查未生效：${String(e?.message || e).slice(0, 160)}`,
    })
  }
  return { ok: errors.length === 0, errors, warnings }
}
