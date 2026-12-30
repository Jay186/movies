// 角色英文外观：按正确的中文外观翻译并回填（落库闸门后 / 出片前双保险）。
// 出片 prompt 的角色外观消费的是 description_en；落库闸门保证中文外观以 IP 为锚，
// 英文在事务外按中文忠实翻译，避免错误英文（如把白熊猫写成 light brown bear）进入成片。
// 对 IP 角色与原创角色、任意剧本通用，C 端用户无感。
import { query, execute, transaction } from '../db.js'
import { chatCompletion } from './doubao.js'
import { config } from '../config.js'
import { parseJsonLoose, CJK_DIRTY_RE } from './shared.js'
import { screenDerivedEnPair } from './assetDescGuard.js'
import { charDescSourceFp } from '../characterLibrary.js'

const translationCache = new Map()

const SYSTEM_PROMPT = `You translate a character's appearance sheet into concise, faithful English for an AI video generator.
Rules:
- The Chinese source may be a comma-separated list of traits. "description_en" must be ONE dense English sentence that covers EVERY trait the source explicitly lists, one by one, in the source's order (body shape, colors, face features, clothing/accessories, limbs, tail, and any other listed item).
- Never omit a listed trait, never merge two listed traits into one, and never invent a trait the source does not mention. A missing trait or an invented one both corrupt the character's identity.
- Keep every listed color on the exact item it belongs to (e.g. "翠绿圆点领结" is an EMERALD-GREEN polka-dot bow tie — never substitute a different colour such as brown).
- Never substitute a different body part (e.g. "棕色圆耳朵" is brown round EARS, not horns), and keep material/detail qualifiers (e.g. "毛线帽（带球球）" is a knitted hat WITH A POMPOM).
- Species names use their standard English common name, keeping species qualifiers (do not drop or generalize them).
- "name_en": translate the name when it literally describes the character (e.g. 赤狐 -> "Red Fox"); when it is a proper-noun character name (e.g. 阿豆, 小团), romanize it in pinyin (e.g. "A Dou", "Xiao Tuan") — NEVER keep Chinese characters.
- Render-medium/texture declarations must be stated in POSITIVE form: 「表面光滑无绒毛」 -> "a smooth, furless surface" (or "a smooth, non-fuzzy surface"), 「平涂2D卡通风」 -> "flat 2D cartoon style". NEVER use negated forms like "without fluff" / "no fur" — the video generator runs at cfg=1 and renders whatever concept is named, even under negation.
- Output ONLY JSON: {"name_en":"...","description_en":"..."}`

// 翻译单个角色的英文名 + 英文外观（内容键缓存，相同中文不重复扣费）。
// anti_drift 已于 2026-11-05 全链路下线，不再产出 anti_drift_en。
export async function translateCharacterAppearance({ name, description, appearance } = {}) {
  const cnName = String(name || '').trim()
  const cnDesc = String(description || '').trim()
  const cnApp = String(appearance || '').trim()
  const source = [cnDesc, cnApp].filter(Boolean).join('；')
  const key = JSON.stringify({ n: cnName, s: source })
  if (translationCache.has(key)) return translationCache.get(key)
  if (!source) {
    const empty = { nameEn: '', descriptionEn: '' }
    translationCache.set(key, empty)
    return empty
  }
  const call = (extra = '') => chatCompletion(
    [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: `角色名：${cnName}\n外观描述：${source}${extra}` },
    ],
    {
      temperature: 0.2, disableThinking: true,
      responseFormat: { type: 'json_object' },
      timeoutMs: config.timeouts?.llm?.repair,
      usageContext: { task: 'character-english' },
    }
  )
  try {
    let parsed = parseJsonLoose(await call(), null)
    let nameEn = String(parsed?.name_en || '').trim()
    let descriptionEn = String(parsed?.description_en || '').trim()
    // 英文外观残留中文（角色名除外）或为空：再给一次纯英文重试
    const leaked = (s) => CJK_DIRTY_RE.test(String(s || '').split(cnName).join(''))
    // 英文名残留中文字符：出片 prompt 全英，中文名会直接污染 subject_definitions。
    // 专有名词的正确形态是拼音（Bubu），不是原样保留汉字——重试一次，仍失败则置空
    //（置空后出片退回中文名，与中文残留效果相同但语义明确，且描述句不受影响）。
    const nameHasCjk = () => CJK_DIRTY_RE.test(nameEn)
    if (!descriptionEn || leaked(descriptionEn) || nameHasCjk()) {
      parsed = parseJsonLoose(
        await chatCompletion(
          [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: `角色名：${cnName}\n外观描述：${source}\n\nOutput ONLY the JSON, fully in English. "name_en" must be English or pinyin romanization, NEVER Chinese characters.` },
          ],
          {
            temperature: 0.2, disableThinking: true,
            responseFormat: { type: 'json_object' },
            usageContext: { task: 'character-english' },
          }
        ),
        null
      )
      nameEn = String(parsed?.name_en || nameEn).trim()
      descriptionEn = String(parsed?.description_en || descriptionEn).trim()
    }
    if (nameHasCjk()) nameEn = ''
    const result = { nameEn, descriptionEn }
    translationCache.set(key, result)
    return result
  } catch (e) {
    console.warn('[characterEnglish] 角色外观翻译失败:', e.message)
    return { nameEn: '', descriptionEn: '', error: e.message }
  }
}

// 回填一个 master 的英文（project 主档 + 其全部集级行）。
// 这里是角色英文唯一的落库出口，资产描述可见性否定闸门就装在它身上（补「敞口 2」）——
// 事故原文 "hidden retracted claws" 正是从这条 UPDATE 进的库。
// 语义与 route 侧不同：判脏 → 丢弃该段英文 + 记告警（含中文源），**不阻断、不自动重译**。
// 主档是项目级资产、无集归属 → episodeId 传 null（与 characterLibrary 口径一致）。
function applyMasterEnglish(master, { nameEn, descriptionEn }) {
  const screened = screenDerivedEnPair({
    kind: 'character',
    name: master?.name || '',
    nameEn,
    descriptionEn,
    sourceZh: [master?.description, master?.appearance].filter(Boolean).join('；'),
    episodeId: null,
  })
  const finalNameEn = screened.nameEn || master.name_en || ''
  if (!screened.descriptionEn) return null
  // 翻译落库同时记中文事实源指纹：之后任何写入口改动中文外观都会清空指纹/英文，
  // 两个 ensure 读侧据此判定「英文缺失或指纹不符即重译」。
  const fp = charDescSourceFp(master)
  const description = String(master.description || '')
  const appearance = String(master.appearance || '')
  const applied = transaction(() => {
    // 翻译期间源可能被用户修改，旧结果不得覆盖新源已经准备好的英文。
    const updated = execute(`UPDATE project_characters SET name_en=?, description_en=?, description_en_source_fp=?, updated_at=CURRENT_TIMESTAMP
      WHERE id=? AND IFNULL(description, '')=? AND IFNULL(appearance, '')=?`,
    [finalNameEn, screened.descriptionEn, fp, master.id, description, appearance])
    if (!updated.changes) return false
    // 分集仍为旧中文时不能给它盖当前主档的源指纹；合并读侧以主档同源英文为准。
    execute(`UPDATE characters SET name_en=?,
      description_en=CASE WHEN IFNULL(description, '')=? AND IFNULL(appearance, '')=? THEN ? ELSE '' END,
      description_en_source_fp=CASE WHEN IFNULL(description, '')=? AND IFNULL(appearance, '')=? THEN ? ELSE '' END,
      anti_drift_en='' WHERE project_character_id=?`,
    [finalNameEn, description, appearance, screened.descriptionEn, description, appearance, fp, master.id])
    return true
  })
  if (!applied) return null
  return { nameEn: finalNameEn, descriptionEn: screened.descriptionEn, dropped: screened.dropped }
}

// 确保项目角色英文外观齐备：masterIds（落库闸门返回的 pendingEnglish，外观刚被纠正、
// 英文必须重译）或英文缺失的角色，翻译回填。落库主流程在事务外调用。
export async function ensureCharactersEnglish(projectId, masterIds = []) {
  if (!projectId) return { translated: 0 }
  const force = new Set((masterIds || []).map(Number))
  const masters = query('SELECT * FROM project_characters WHERE project_id = ? ORDER BY id', [projectId])
  let translated = 0
  for (const master of masters) {
    // 失效三态：闸门强制 / 英文缺失（描述或英文名任一为空）/ 指纹不符（中文外观已变但英文未重建——含存量指纹为空的自愈）。
    const stale = String(master.description_en_source_fp || '') !== charDescSourceFp(master)
    const need = force.has(master.id) || !String(master.description_en || '').trim()
      || !String(master.name_en || '').trim() || stale
    if (!need) continue
    if (stale) {
      // 已确定失配的旧英文在准备失败时也必须保持失效，不能由分集原值回流。
      transaction(() => {
        const invalidated = execute(`UPDATE project_characters SET description_en='', description_en_source_fp=''
          WHERE id=? AND IFNULL(description, '')=? AND IFNULL(appearance, '')=?`,
        [master.id, String(master.description || ''), String(master.appearance || '')])
        if (invalidated.changes) execute(`UPDATE characters SET description_en='', description_en_source_fp='' WHERE project_character_id=?`, [master.id])
      })
    }
    const r = await translateCharacterAppearance(master)
    if (r.descriptionEn && applyMasterEnglish(master, r)) translated++
  }
  // 判脏被丢弃的英文不计入 translated：它没进库，出片侧会以「英文外观缺失」可见失败
  if (translated) console.log(`[characterEnglish] 项目 ${projectId}：${translated} 个角色英文外观已补齐`)
  return { translated }
}

// 出片前针对本镜 refs 的兜底：角色英文缺失时补齐，并就地更新 refs 的 labelEn/descEn，
// 保证出片 prompt 与工作流拿到正确英文（不依赖抽取路径是否已补齐）。
export async function ensureShotRefsEnglish({ projectId, refs }) {
  const list = Array.isArray(refs) ? refs : []
  const masters = query('SELECT * FROM project_characters WHERE project_id = ? ORDER BY id', [projectId])
  const byName = new Map(masters.map((m) => [m.name, m]))
  // 英文缺失 或 指纹不符（中文外观已变、英文未重建）都重译——refs 里携带的旧英文不得直接进 prompt。
  const missing = list.filter((r) => {
    if (r.kind !== 'character') return false
    if (!String(r.descEn || '').trim()) return true
    const master = byName.get(r.label)
    if (!master) return false
    return String(master.description_en_source_fp || '') !== charDescSourceFp(master)
  })
  if (!missing.length) return { translated: 0 }
  let translated = 0
  for (const ref of missing) {
    const master = byName.get(ref.label)
    if (!master) continue
    const r = await translateCharacterAppearance(master)
    if (!r.descriptionEn) continue
    // 闸门判脏时不写库也**不进 refs**：这里若照旧赋值，脏英文会绕过闸门直接进出片 prompt。
    const applied = applyMasterEnglish(master, r)
    if (!applied) continue
    ref.labelEn = applied.nameEn || ref.labelEn
    ref.descEn = applied.descriptionEn
    translated++
  }
  if (translated) console.log(`[characterEnglish] 出片前补齐 ${translated} 个角色英文外观`)
  return { translated }
}
