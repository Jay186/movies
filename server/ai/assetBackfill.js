
import { cameraDirectionOf, frameSideForAbsDir } from './blockingDirection.js'
import { parseSemanticArray } from './shotSemantics.js'
import { timingPlanValue } from '../../shared/storyboardTiming.js'

function toNames(list) {
  return (list || [])
    .map((x) => (typeof x === 'string' ? x : (x?.name || x?.title || '')))
    .filter(Boolean)
}

// 角色条目（对象或纯名字两种资产形态）→ {name, nameEn}
function charEntries(list) {
  return (list || [])
    .map((x) => (typeof x === 'string'
      ? { name: x, nameEn: '' }
      : { name: x?.name || x?.title || '', nameEn: x?.name_en || x?.nameEn || x?.title_en || '' }))
    .filter((e) => e.name)
}

// R1 锚点判据同口径的小型复刻（storyboardContractValidator PERF_POSITION_RE / KW；改动需同步）
const FRAME_SIDE_RE = /frame (?:left|right|center)|画面左|画面右|画面中央|画面中心|center frame|at frame/
const POSTURE_RE = /面向|背对|姿态|坐|站|立姿|站姿|蹲|跪|卧|躺|贴伏|蜷缩|倾斜|趴|驮/

function escapeReg(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }

// 从英文末帧推导中文画面侧位：NameEn at frame left/right/center（双轨同义回填，不是编造）
// 词边界匹配：防「Ah Hua」命中「Ah Huang」（短名是长名子串的别名误吸）。
function frameSideFromFinalFrame(finalFrame, nameEn, nameZh) {
  const t = String(finalFrame || '')
  for (const key of [nameEn, nameZh].filter(Boolean)) {
    const re = new RegExp(`(?<![A-Za-z\\u4e00-\\u9fff])${escapeReg(key)}(?![A-Za-z\\u4e00-\\u9fff])`)
    const m = t.match(re)
    if (!m) continue
    const win = t.slice(Math.max(0, m.index - 30), m.index + key.length + 60)
    if (/at frame left|at the left/i.test(win)) return '画面左'
    if (/at frame right|at the right/i.test(win)) return '画面右'
    if (/at center frame|at frame center|at the center/i.test(win)) return '画面中央'
  }
  return ''
}

// 写法归一（2026-10-29 根因层）：模型每轮生成必犯的四类写法错误，落库前无条件归一。
// 全部数据驱动（资产表/末帧为事实源），不依赖模型自觉，换任何剧本都成立。
function normalizeShotWriting(shot, assetNames) {
  // ① 空间证据：开放语境下「围合/环抱」→「环绕」（让步语义保留，与 validator 让步豁免同口径）
  for (const key of ['spaceEvidence', 'space_evidence']) {
    const v = shot[key]
    if (typeof v === 'string' && /围合|环抱/.test(v) && /视野开阔|无遮挡|开敞|露天/.test(v)) {
      shot[key] = v.replaceAll('围合', '环绕').replaceAll('环抱', '环绕')
    }
  }
  // ② 未登记 @引用剥离：@ 是资产绑定语义，指向不存在资产的 @名会触 R8 并误导出片喂图。
  // 剥离 @ 后该名退化为普通画面描述文本（不丢内容）；已登记名（含英文别名）原样保护。
  const allNames = [
    ...toNames(assetNames.characters), ...toNames(assetNames.scenes), ...toNames(assetNames.props),
    ...charEntries(assetNames.characters).map((e) => e.nameEn).filter(Boolean),
  ].sort((a, b) => b.length - a.length)
  const textKeys = ['description', 'actionNote', 'action_note', 'worldStateIn', 'world_state_in',
    'worldStateOut', 'world_state_out', 'finalFrame', 'final_frame']
  for (const key of textKeys) {
    let v = shot[key]
    if (typeof v !== 'string' || !v.includes('@')) continue
    const protectedTokens = []
    for (const name of allNames) {
      const token = `@${name}`
      if (v.includes(token)) {
        protectedTokens.push(token)
        v = v.split(token).join(`\u0000${protectedTokens.length - 1}\u0000`)
      }
    }
    const stripped = []
    v = v.replace(/@/g, (m, offset, s) => {
      const mName = s.slice(offset + 1).match(/^[A-Za-z][A-Za-z0-9 -]{0,19}|^[\u4e00-\u9fff]+/)
      if (mName) stripped.push(mName[0].trim())
      return ''
    })
    protectedTokens.forEach((token, i) => { v = v.split(`\u0000${i}\u0000`).join(token) })
    if (stripped.length) {
      console.warn(`[assetBackfill] 镜头 ${shot.shotNumber || shot.shot_number || shot.id || ''} 剥离未登记资产 @引用：${stripped.join('、')}（保留为普通描述文本）`)
    }
    shot[key] = v
  }
  // ③ ws 位置/姿态锚推导：wso 已有条目缺锚时，从 finalFrame 的英文侧位确定性回填。
  // 无条目不代写（保持 R1 报警交修复循环）；finalFrame 查不到该角色也不写。
  const chars = charEntries(assetNames.characters)
  const ff = shot.finalFrame || shot.final_frame || ''
  const declared = (shot.characters || []).map((x) => String(x || '').replace(/^@/, '').trim()).filter(Boolean)
  for (const key of ['worldStateOut', 'world_state_out']) {
    let wso = shot[key]
    if (typeof wso !== 'string' || !wso.trim()) continue
    for (const c of declared) {
      const entryRe = new RegExp(`@${c}[：:]`)
      const m = wso.match(entryRe)
      if (!m) continue
      const entryStart = m.index
      const rest = wso.slice(entryStart)
      const entryEnd = rest.search(/[；;\n]/)
      const entry = entryEnd >= 0 ? rest.slice(0, entryEnd) : rest
      if (FRAME_SIDE_RE.test(entry) || POSTURE_RE.test(entry)) continue
      const en = chars.find((e) => e.name === c)?.nameEn || ''
      const side = frameSideFromFinalFrame(ff, en, c)
      if (!side) continue
      const newEntry = entry.replace(entryRe, `@${c}：${side}·`)
      wso = wso.slice(0, entryStart) + newEntry + (entryEnd >= 0 ? rest.slice(entryEnd) : '')
    }
    shot[key] = wso
  }
}

export function backfillShotAssets(shot, assetNames) {
  if (!shot || !assetNames) return shot
  const actionNoteBeforeClean = String(shot.actionNote ?? shot.action_note ?? '').trim()

  // 立姿→站姿（2026-10-29 契约姿态词归一）：生成器反复写「立姿」，而契约姿态锚是「站姿」，
  // R1 位置/姿态判据按词表核销。同义替换，无条件安全。
  for (const key of ['worldStateIn', 'world_state_in', 'worldStateOut', 'world_state_out']) {
    if (typeof shot[key] === 'string' && shot[key].includes('立姿')) shot[key] = shot[key].replaceAll('立姿', '站姿')
  }
  normalizeShotWriting(shot, assetNames)

  // 错位过滤（2026-10-28 ep41：场景名「动物园」混进 characters，出片会按角色给它喂参考图）。
  // 无条件不变式：characters ∩ (scenes ∪ props) = ∅。仅剔除「未登记为角色、但登记为
  // 场景/道具」的明确错位条目；同名双注册的资产不受影响。不依赖 @ 提及，无文本的镜也执行。
  const registeredChars = new Set(toNames(assetNames.characters))
  const scenePropNames = new Set([...toNames(assetNames.scenes), ...toNames(assetNames.props)])
  const beforeFilter = shot.characters || []
  const filteredChars = beforeFilter.filter((n) => registeredChars.has(n) || !scenePropNames.has(n))
  if (filteredChars.length !== beforeFilter.length) {
    const removed = beforeFilter.filter((n) => !filteredChars.includes(n))
    console.warn(`[assetBackfill] 镜头 ${shot.shotNumber || shot.shot_number || shot.id || ''} characters 剔除错位场景/道具名：${removed.join('/')}`)
    shot.characters = filteredChars
  }

  const text = [
    shot.finalFrame || shot.final_frame || '',
    shot.description || '',
  ].join('\n')
  const mergeMentioned = (current, candidates) => {
    const set = new Set(current || [])
    const before = new Set(current || [])
    let remaining = text
    const sorted = [...new Set(candidates)].sort((a, b) => b.length - a.length)
    for (const name of sorted) {
      const token = `@${name}`
      if (remaining.includes(token)) {
        set.add(name)
        remaining = remaining.split(token).join(' ')
      }
    }
    return {
      value: [...set],
      added: [...set].filter((n) => !before.has(n)),
    }
  }

  // 结构声明存在时，角色挂载只用 full/partial；@引用也可能是视线对象或画外登记。
  // 不补 mode、不替换现有名单；缺声明或结构错误仍交契约校验。
  const presence = parseSemanticArray(shot.characterPresence ?? shot.character_presence_json)
  const charRes = presence.status === 'valid'
    ? (() => {
      const current = new Set(shot.characters || [])
      const added = []
      for (const entry of presence.entries) {
        if (!['full', 'partial'].includes(entry?.mode) || !registeredChars.has(entry?.name) || current.has(entry.name)) continue
        current.add(entry.name)
        added.push(entry.name)
      }
      return { value: [...current], added }
    })()
    : mergeMentioned(shot.characters, toNames(assetNames.characters))
  const sceneRes = mergeMentioned(shot.sceneAssets, toNames(assetNames.scenes))
  const propRes = mergeMentioned(shot.propAssets, toNames(assetNames.props))

  shot.characters = charRes.value
  shot.sceneAssets = sceneRes.value
  shot.propAssets = propRes.value

  // 只同步「本次清洗自己改掉的 actionNote」快照；不碰 dialogue 快照、不替外部已有的不一致兜底重绑，
  // 避免掩盖用户手改未重绑或台词变更导致的过期（那类仍须由 applyShotTimingPlan 严格拦截）。
  const actionNoteAfterClean = String(shot.actionNote ?? shot.action_note ?? '').trim()
  const rawTiming = shot.timingPlan !== undefined ? shot.timingPlan : shot.timing_plan_json
  const timingPlan = timingPlanValue(rawTiming)
  if (actionNoteAfterClean !== actionNoteBeforeClean
    && timingPlan && typeof timingPlan === 'object' && Array.isArray(timingPlan.events)
    && timingPlan.source && typeof timingPlan.source === 'object' && Array.isArray(timingPlan.source.dialogue)) {
    const nextTiming = { ...timingPlan, source: { ...timingPlan.source, actionNote: actionNoteAfterClean } }
    if (shot.timingPlan !== undefined) shot.timingPlan = nextTiming
    if (shot.timing_plan_json !== undefined) {
      shot.timing_plan_json = typeof shot.timing_plan_json === 'string' ? JSON.stringify(nextTiming) : nextTiming
    }
  }

  const addedAll = [...charRes.added, ...sceneRes.added, ...propRes.added]
  if (addedAll.length > 0) {
    const label = shot.shotNumber || shot.shot_number || shot.id || 'unknown'
    const parts = []
    if (charRes.added.length) parts.push(`characters+=${charRes.added.join('/')}`)
    if (sceneRes.added.length) parts.push(`sceneAssets+=${sceneRes.added.join('/')}`)
    if (propRes.added.length) parts.push(`propAssets+=${propRes.added.join('/')}`)
    console.warn(
      `[assetBackfill] 镜头 ${label} AI 漏登记资产，已程序化补齐：${parts.join(', ')}。` +
      `说明分镜 AI 仍存在输出不一致（prompt @ 提及但 characters 字段未登记），` +
      `若该日志频繁出现需回看 doubao.js 模板硬约束是否生效。`
    )
  }

  return shot
}

// 段计划初始位「画面左/右 → 绝对方位」机械归一（2026-10-29，BLOCKING_FRAME_SIDE 治本）：
// 修复循环结构上管不到段计划，模型每轮都在初始位写「画面偏左/画面左缘」。此处按段计划自己
// 声明的方位基（东=画面右/西=画面左，机位在南朝北时如此；反向机位映射随之反转）做机械换算，
// 只在【人物初始位】节内替换；方位基缺失或东西同侧（无法确定映射）时原样返回，不猜。
export function normalizeBlockingPlanFrameSides(plan) {
  const text = String(plan || '')
  const start = text.indexOf('【人物初始位】')
  if (start < 0) return text
  const endMark = text.indexOf('【', start + 6)
  const end = endMark > start ? endMark : text.length
  let sec = text.slice(start, end)
  if (!/画面[左右]/.test(sec)) return text
  let east = text.match(/东=画面(左|右)/)?.[1]
  let west = text.match(/西=画面(左|右)/)?.[1]
  // 机位锚推导兜底（2026-11-10，ep48 seg478/479 实证）：方位基写「东=画面X」映射是
  // 少数派（生成契约此前没强制），归一机制因此长期空转。方位基有「X=…机位…」锚时
  // 映射可机械推导（机位在南朝北 → 东=画面右/西=画面左；反向机位随之反转），不再空等。
  // 无机位锚照旧不猜，原样返回。
  if (!east || !west || east === west) {
    const camDir = cameraDirectionOf(text)
    const eSide = frameSideForAbsDir('东', camDir)
    const wSide = frameSideForAbsDir('西', camDir)
    if (eSide && wSide) {
      east = eSide === 'L' ? '左' : '右'
      west = wSide === 'L' ? '左' : '右'
    }
  }
  if (!east || !west || east === west) return text
  const dirOf = (side) => (east === side ? '东' : '西')
  // 长词优先，避免「画面左缘」被「画面左」先吃掉
  const rules = [
    ['画面中央偏左', `中央偏${dirOf('左')}`],
    ['画面中央偏右', `中央偏${dirOf('右')}`],
    ['画面偏左', `偏${dirOf('左')}`],
    ['画面偏右', `偏${dirOf('右')}`],
    ['画面左缘', `${dirOf('左')}侧边缘`],
    ['画面右缘', `${dirOf('右')}侧边缘`],
    ['画面左', dirOf('左')],
    ['画面右', dirOf('右')],
  ]
  for (const [from, to] of rules) sec = sec.split(from).join(to)
  return text.slice(0, start) + sec + text.slice(end)
}

export function backfillStoryboardAssets(storyboard, assetNames) {
  for (const s of (storyboard?.scenes || [])) {
    for (const shot of (s?.shots || [])) backfillShotAssets(shot, assetNames)
  }
  return storyboard
}

// 场次级场景兜底：镜头 sceneAssets 为空时，用场次标题与场景资产名做匹配
// 依据：剧本分场标题与资产场景标题天然对应（含"日/夜/内外"后缀差异），比 @ 提及更结构化可靠
export function backfillSceneByTitle(shot, sceneTitle, sceneNames) {
  if (!shot) return shot
  if (toNames(shot.sceneAssets).length) return shot
  const title = String(sceneTitle || '').trim()
  const names = toNames(sceneNames)
  if (!title || !names.length) return shot

  let hit = names.find((n) => n === title)
  if (!hit) hit = names.find((n) => n.includes(title) || title.includes(n))
  if (!hit) {
    // 清洗后再试：去头部时间/氛围修饰（"黄昏的江边"→"江边"）、去尾部场次标记（"客厅-日"→"客厅"），再做包含匹配
    const strip = (s) => s
      .replace(/^((清晨|黄昏|深夜|夜晚|白天|傍晚|凌晨|午后|雨后)[的之]?)+/, '')
      .replace(/([-—·\s]*[（(]?(日|夜|内|外|晨|黄昏|清晨|深夜|傍[晚夜])[）)]?)+$/, '')
      .trim()
    const a = strip(title)
    if (a && a !== title) {
      hit = names.find((n) => {
        const b = strip(n)
        if (!b) return false
        return b === a || (a.length >= 2 && b.length >= 2 && (a.includes(b) || b.includes(a)))
      })
    }
  }
  if (hit) {
    shot.sceneAssets = [hit]
    console.warn(
      `[assetBackfill] 镜头 ${shot.shotNumber || shot.shot_number || shot.id || ''} sceneAssets 为空，` +
        `按场次标题「${title}」兜底匹配场景「${hit}」`
    )
  }
  return shot
}

function sceneValue(scene, ...keys) {
  for (const key of keys) {
    if (scene?.[key] !== undefined && scene?.[key] !== null && String(scene[key]).trim()) {
      return String(scene[key]).trim()
    }
  }
  return ''
}

// 镜头级空间字段必须来自已登记的场景资产；这里不推断新的空间类型。
export function backfillShotSpaceFromScene(shot, scene) {
  if (!shot || !scene) return shot
  const spaceType = sceneValue(scene, 'spaceType', 'space_type')
  const spaceEvidence = sceneValue(scene, 'spaceEvidence', 'space_evidence')
  if (!String(shot.spaceType || shot.space_type || '').trim() && spaceType) shot.spaceType = spaceType
  if (!String(shot.spaceEvidence || shot.space_evidence || '').trim() && spaceEvidence) shot.spaceEvidence = spaceEvidence
  return shot
}

// 生成结果没有稳定的数据库 ID，因此按场次序号/标题匹配场景资产。
export function backfillStoryboardSpace(storyboard, scenes = []) {
  const candidates = Array.isArray(scenes) ? scenes : []
  for (const [sceneIndex, scene] of (storyboard?.scenes || []).entries()) {
    const sceneNumber = Number(scene?.sceneNumber ?? scene?.scene_number ?? sceneIndex + 1)
    const title = String(scene?.title || '').trim()
    const context = candidates.find((item, index) => {
      const itemNumber = Number(item?.sceneNumber ?? item?.scene_number ?? index + 1)
      const itemTitle = String(item?.name || item?.title || '').trim()
      return itemNumber === sceneNumber || (title && itemTitle && (title === itemTitle || title.includes(itemTitle) || itemTitle.includes(title)))
    })
    for (const shot of scene?.shots || []) backfillShotSpaceFromScene(shot, context)
  }
  return storyboard
}
