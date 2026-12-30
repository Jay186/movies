// 剧本↔三清单对账（提取后核销，2026-10-25）：LLM 漏提资产此前没有任何代码级防线——
// 漏 5 个角色也静默通过，用户要到出片期「角色无参考图」才倒查。本模块用剧本自身的
// 结构性信号做保守核销：高频对白说话人 ↔ 角色清单、场次标题 ↔ 场景清单。
// 设计取向：宁缺勿滥——只报「高频出现却不在清单」的硬差异；道具在剧本里没有结构性
// 标记（无法与叙述文本区分），不做代码级对账，交给提取 prompt 与人工核对。
import { assetNameKey } from './shared.js'
import { splitScriptScenes, DIALOGUE_LINE_RE } from './scriptFormat.js'
import { sceneLocationOf } from './scriptBlocks.js'

// 非资产角色的常见说话人：旁白/画外声/合唱类。它们出现在对白行里但不应建资产锚，
// 计入对账会制造纯噪声的「疑似漏提」。
// 「声音」「台词」是剧本字段名而非说话人（ep41 实测：声音："…"×4 / 台词："【名：…】"×3
// 全被当成说话人，报出「说话人『声音』(4 句台词)不在角色清单」的纯误报）。
const NON_ASSET_SPEAKERS = new Set(['旁白', '画外音', '画外', '独白', '字幕', '声音', '台词', '众人', '齐声', '合唱', 'OS', 'VO'])

// 说话人核销门槛：台词达到该次数仍不在角色清单才报。单次出现的名字多为跑龙套台词
// 或误切行（动作行恰好带引号），报了基本是误报。
const MIN_SPEAKER_LINES = 2

// 说话人名字上限：对白行捕获组若切出超长串，多半是误匹配（如整句叙述），不是人名。
const MAX_SPEAKER_NAME_LEN = 12

function toNames(list, field) {
  return (Array.isArray(list) ? list : [])
    .map((x) => String(typeof x === 'string' ? x : (x?.[field] || x?.name || '')).trim())
    .filter(Boolean)
}

export function auditExtractVsScript({ scriptContent, characters = [], scenes = [] }) {
  const text = String(scriptContent || '')
  const lines = text.replace(/\r\n/g, '\n').split('\n')

  // ① 高频说话人 ↔ 角色清单
  const speakerCounts = new Map()
  for (const line of lines) {
    const m = line.match(DIALOGUE_LINE_RE)
    if (!m) continue
    const name = String(m[1] || '').trim()
    if (!name || name.length > MAX_SPEAKER_NAME_LEN) continue
    if (NON_ASSET_SPEAKERS.has(name)) continue
    speakerCounts.set(name, (speakerCounts.get(name) || 0) + 1)
  }
  const charKeys = new Set(toNames(characters, 'name').map(assetNameKey))
  const missingCharacters = [...speakerCounts.entries()]
    .filter(([name, n]) => n >= MIN_SPEAKER_LINES && !charKeys.has(assetNameKey(name)))
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count)

  // ② 场景地点 ↔ 场景清单：包含式匹配（地点常带「-夜/外景」等后缀，场景名是核心词；
  // 双向包含覆盖两种省略方向，代价是少量漏报方向保守）。
  // 地点取「场景：」行第二段或行业场标（sceneLocationOf 单源）——平台「场次N：」概括
  // 标题与场景资产名口径天然错位（2026-10-27 修正：此前用标题对账，纯报噪声；
  // 无场景行的场次没有可对账的地点信号，按「宁缺勿滥」跳过）。
  const sceneKeys = toNames(scenes, 'title').map(assetNameKey)
  const unmatchedSceneTitles = splitScriptScenes(text)
    .map((s) => sceneLocationOf(s.text))
    .filter(Boolean)
    .filter((t) => {
      const tk = assetNameKey(t)
      if (!tk) return false
      return !sceneKeys.some((k) => k === tk || k.includes(tk) || tk.includes(k))
    })

  const ok = !missingCharacters.length && !unmatchedSceneTitles.length
  // ③ 疑似编造/群演称谓（2026-12-29）：角色名在剧本原文里查无此词、也不是任何对白说话人——
  // 典型如剧本只写「满殿跪着的人」，提取却编出「百官」并建卡。只告警不删（可能是合理称谓补写），
  // 交给人工核对；真正的硬剔除走契约 crowd 标记（assetPipeline.normalizeExtractedAssets）。
  const compactText = text.replace(/\s+/g, '')
  const suspectCharacters = toNames(characters, 'name')
    .filter((name) => {
      const n = name.replace(/\s+/g, '')
      if (!n) return false
      if (speakerCounts.has(name)) return false
      return !compactText.includes(n)
    })
    .map((name) => ({ name }))
  return { ok, missingCharacters, unmatchedSceneTitles, suspectCharacters }
}
