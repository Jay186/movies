// 道具/场景英文派生：按中文忠实翻译并回填（保存路由事务外调用）。
// 需求口径：三类资产（角色/场景/道具）用户只维护中文，英文一律由系统按中文生成。
// 角色已有 characterEnglish.js 通道（ensureCharactersEnglish），本模块补齐道具与场景——
// 两者的英文名/英文描述同样被出片 prompt 逐字消费（subject_definitions / retention_analysis）。
//
// 触发语义（与角色一致，见 episodes.js 保存路由）：
//   中文没变 → 保留库内旧英文（不调 LLM，出片文本绝对稳定）；
//   中文变了/新建/英文为空 → 落库时清空英文，保存事务外按新中文重译。
// lighting_en 不在本模块范围：光照由空间组流程统一承载（extractGuard 契约），不属于手填英文。
import { query, execute } from '../db.js'
import { chatCompletion } from './doubao.js'
import { config } from '../config.js'
import { parseJsonLoose, CJK_DIRTY_RE } from './shared.js'
import { screenDerivedEnPair } from './assetDescGuard.js'

const translationCache = new Map()

// 口径与角色翻译（characterEnglish.js）一致：逐项覆盖、按源顺序、不增不减。
// 中文来源是逗号/顿号分隔的白描清单，英文必须逐项对应——漏一项或加一项都是漂移。
const PROMPTS = {
  prop: `You translate a prop's Chinese description into concise, faithful English for an AI video generator.
Rules:
- "description_en" must cover EVERY trait the source explicitly lists, one by one, in the source's order (material, shape, colors, notable features, and any other listed item). Never omit, merge, or invent a trait.
- Keep every color on the exact item it belongs to; keep material and detail qualifiers.
- "name_en": the prop's English name (literal translation of what it is).
- No story info, no scene info.
- Output ONLY JSON: {"name_en":"...","description_en":"..."}`,
  scene: `You translate a scene's Chinese description into concise, faithful English for an AI video generator.
Rules:
- The Chinese source describes the space itself (terrain, structures, surrounding objects, spatial relationships), in a near-to-far / left-to-right order. "description_en" must cover EVERY visible element the source explicitly lists, one by one, in the source's order. Never omit, merge, or invent an element.
- Keep every spatial relationship explicit (what is on the left / right / underfoot / beyond the fog).
- The source opens with the camera viewpoint (standing position, gaze angle/elevation) and usually closes with a lighting sentence (light direction, shadow, colour, overall tone). Translate both faithfully: they ARE part of the source, not additions, and downstream prompts consume them (lighting_en is retired, summary_en is the only place lighting lives).
- Never invent a light source, viewpoint, or element the source does not state.
- "name_en": the location's English name (literal translation of the place).
- No story info, no characters.
- Output ONLY JSON: {"name_en":"...","description_en":"..."}`,
}

// 内容键缓存：相同 kind+中文不重复扣费；同中文永远同英文，保证保存幂等。
function translateCached(kind, name, source) {
  const key = JSON.stringify({ kind, n: String(name || '').trim(), s: String(source || '').trim() })
  if (translationCache.has(key)) return translationCache.get(key)
  if (!source) {
    const empty = { nameEn: '', descriptionEn: '' }
    translationCache.set(key, empty)
    return empty
  }
  const call = () => chatCompletion(
    [
      { role: 'system', content: PROMPTS[kind] },
      { role: 'user', content: `名称：${name}\n描述：${source}` },
    ],
    {
      temperature: 0.2, disableThinking: true,
      responseFormat: { type: 'json_object' },
      timeoutMs: config.timeouts?.llm?.repair,
      usageContext: { task: 'asset-english' },
    }
  )
  return call()
    .then((raw) => {
      const parsed = parseJsonLoose(raw, null)
      const result = {
        nameEn: String(parsed?.name_en || '').trim(),
        descriptionEn: String(parsed?.description_en || '').trim(),
      }
      translationCache.set(key, result)
      return result
    })
    .catch((e) => {
      console.warn(`[assetEnglish] ${kind} 英文派生失败（留空待下次保存重试）:`, e.message)
      return { nameEn: '', descriptionEn: '', error: e.message }
    })
}

// 派生单个资产的英文（kind: 'prop' | 'scene'）。描述含残留中文或为空时返回空串，
// 由调用方保持库内原值不动（不写半成品英文进库）。
export async function translateAssetEnglish({ kind, name, description } = {}) {
  const source = String(description || '').trim()
  const r = await translateCached(kind, name, source)
  const dirty = (s) => s && CJK_DIRTY_RE.test(s)
  const nameEn = !dirty(r.nameEn) ? r.nameEn : ''
  const descriptionEn = !dirty(r.descriptionEn) ? r.descriptionEn : ''
  return { nameEn, descriptionEn }
}

// 场景介质/时段的英文派生（2026-10-24）：与 title_en/summary_en 同一条「中文变了→清空英文→
// 事务外重译」链路。缺了这一段，编辑保存后 air_medium_en / time_of_day_en 会永远空着，
// 出片的 Time of day / Air medium 注入在「用户改中文」这条路径上彻底失效。
// 不走 PROMPTS.scene：那是「逐项覆盖可见元素」的长描述规则，套到短标签上会扭曲语义。
const SCENE_FIELD_PROMPT = `You translate a scene's air-medium and time-of-day labels into concise English for an AI video generator.
Rules:
- "air_medium_en": translate the Chinese air-medium text faithfully. If it states there is no medium (e.g. 清洁空气，无介质), output "clean air, no medium". Otherwise keep the source's structure and order — main medium + source + distribution + density + movement — joined with " · ". Never invent a medium, source or density the source does not mention. Empty if the Chinese field is empty.
- "time_of_day_en": a short English time-of-day phrase (dawn / morning / noon / afternoon / dusk / nightfall / late night). Empty if the Chinese field is empty.
- Output ONLY JSON: {"air_medium_en":"...","time_of_day_en":"..."}`

const sceneFieldCache = new Map()
async function translateSceneMediumTime(airMedium, timeOfDay) {
  const key = JSON.stringify({ a: String(airMedium || '').trim(), t: String(timeOfDay || '').trim() })
  if (sceneFieldCache.has(key)) return sceneFieldCache.get(key)
  const result = await chatCompletion(
    [
      { role: 'system', content: SCENE_FIELD_PROMPT },
      { role: 'user', content: `空气介质：${airMedium || ''}\n时段：${timeOfDay || ''}` },
    ],
    {
      temperature: 0.2, disableThinking: true,
      responseFormat: { type: 'json_object' },
      timeoutMs: config.timeouts?.llm?.repair,
      usageContext: { task: 'asset-english' },
    }
  )
    .then((raw) => {
      const parsed = parseJsonLoose(raw, null)
      // 含残留中文一律丢空：出片提示词走英文通道，半成品英文比空值更糟
      const clean = (v) => {
        const s = String(v || '').trim()
        return s && !CJK_DIRTY_RE.test(s) ? s : ''
      }
      return { airMediumEn: clean(parsed?.air_medium_en), timeOfDayEn: clean(parsed?.time_of_day_en) }
    })
    .catch((e) => {
      console.warn(`[assetEnglish] 场景介质/时段英文派生失败（留空待下次保存重试）:`, e.message)
      return { airMediumEn: '', timeOfDayEn: '' }
    })
  sceneFieldCache.set(key, result)
  return result
}


// 补齐本集道具英文：英文名或英文描述为空、且中文描述非空的行，逐个按中文译并回填。
// 已有英文的行不动（中文没变的保存不会触碰它们——出片文本稳定性优先）。
export async function ensurePropsEnglish(episodeId) {
  if (!episodeId) return { translated: 0 }
  const rows = query('SELECT id, name, description, name_en, description_en FROM props WHERE episode_id = ?', [episodeId])
  let translated = 0
  for (const p of rows) {
    const need = !String(p.name_en || '').trim() || !String(p.description_en || '').trim()
    if (!need || !String(p.description || '').trim()) continue
    const r = await translateAssetEnglish({ kind: 'prop', name: p.name, description: p.description })
    if (!r.nameEn && !r.descriptionEn) continue
    // 资产描述可见性否定闸门（补「敞口 2」）：英文回填是出片 prompt 的直供通道，中文侧拦得住
    // 英文侧拦不住就等于闸门只焊一半。判脏 → 丢弃该段英文 + 记告警，不阻断、不自动重译。
    const sc = screenDerivedEnPair({
      kind: 'prop',
      name: p.name,
      nameEn: r.nameEn,
      descriptionEn: r.descriptionEn,
      sourceZh: p.description,
      episodeId,
    })
    execute('UPDATE props SET name_en = ?, description_en = ? WHERE id = ?',
      [sc.nameEn || p.name_en || '', sc.descriptionEn || p.description_en || '', p.id])
    translated++
  }
  if (translated) console.log(`[assetEnglish] 集 ${episodeId}：${translated} 个道具英文已按中文补齐`)
  return { translated }
}

// 补齐本集场景英文：title_en 或 summary_en 为空、且中文 summary 非空的行，逐个译并回填。
export async function ensureScenesEnglish(episodeId) {
  if (!episodeId) return { translated: 0 }
  const rows = query('SELECT id, title, summary, title_en, summary_en, air_medium, air_medium_en, time_of_day, time_of_day_en FROM scenes WHERE episode_id = ?', [episodeId])
  let translated = 0
  let fieldTranslated = 0
  for (const s of rows) {
    // 介质/时段英文（2026-10-24）：与下方 title_en/summary_en 同纪律——
    // 中文变了保存路由已清空英文，这里按新中文补回；英文已存在的行不重复翻译（出片文本稳定）。
    // 放在主摘要翻译之前且不被 summary 为空跳过：介质/时段是独立字段，与摘要是否填写无关。
    const needMedium = String(s.air_medium || '').trim() && !String(s.air_medium_en || '').trim()
    const needTime = String(s.time_of_day || '').trim() && !String(s.time_of_day_en || '').trim()
    if (needMedium || needTime) {
      const r = await translateSceneMediumTime(s.air_medium, s.time_of_day)
      if (r.airMediumEn || r.timeOfDayEn) {
        execute('UPDATE scenes SET air_medium_en = ?, time_of_day_en = ? WHERE id = ?',
          [r.airMediumEn || s.air_medium_en || '', r.timeOfDayEn || s.time_of_day_en || '', s.id])
        fieldTranslated++
      }
    }
    const need = !String(s.title_en || '').trim() || !String(s.summary_en || '').trim()
    if (!need || !String(s.summary || '').trim()) continue
    const r = await translateAssetEnglish({ kind: 'scene', name: s.title, description: s.summary })
    if (!r.nameEn && !r.descriptionEn) continue
    // 资产描述可见性否定闸门：场景侧的英文列是 summary_en（不是 description_en）。
    // 「无人物/空镜」属存在性否定、是空镜规范的合法表述，闸门已豁免，不会误拦。
    const sc = screenDerivedEnPair({
      kind: 'scene',
      name: s.title,
      nameEn: r.nameEn,
      descriptionEn: r.descriptionEn,
      sourceZh: s.summary,
      episodeId,
    })
    execute('UPDATE scenes SET title_en = ?, summary_en = ? WHERE id = ?',
      [sc.nameEn || s.title_en || '', sc.descriptionEn || s.summary_en || '', s.id])
    translated++
  }
  if (translated) console.log(`[assetEnglish] 集 ${episodeId}：${translated} 个场景英文已按中文补齐`)
  if (fieldTranslated) console.log(`[assetEnglish] 集 ${episodeId}：${fieldTranslated} 个场景介质/时段英文已按中文补齐`)
  return { translated }
}