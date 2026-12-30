// 「自写六段」管线（pipeline='sixseg'）：模型按官方 H3 Ref2VA 规范一次写出完整六段英文全文，
// 代码只做备料（标签绑定表 / 归一切点 / 中文简报 / 降采样参考图）与纯机检，不拼接、不改写句子。
//
// 设计依据：
//   - 官方 HuggingFace README：允许「following the Prompting Guidance to build your own context-processing system」；
//   - 官方规范快照：server/ai/rules/h3-official/ref-en.txt（原样注入，带 manifest sha256 校验，不硬编码外部目录）；
//   - 槽位与简报复用现有单一事实源：computeRefSlotNumbers / buildIrBrief（保证模型写的标签与实际上传工作流一致）。
// 失败语义（与 ctxir 同口径）：机检两次不过或调用失败 = 返回 ok:false，由调用层抛错 → 任务失败可重试，
// 绝不拿残缺稿静默出片，也绝不回退 builtin 产物。
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { config } from '../config.js'
import { chatCompletion } from './doubao.js'
import { getEffectiveLlm } from '../modelConfig.js'
import { runFfmpeg } from './ffmpeg.js'
import { readFrameBuffer } from './geometryQc.js'
import { parseDialogue } from './dialogue.js'
import { normalizeShotType } from './shotTypes.js'
import { SHOT_SIZE_MAX_SCOPE, VISIBLE_SCOPE_EN_HINT } from './shotSizeScope.js'
import { buildIrBrief } from './ctxirBrief.js'
import { loadSkillRules } from './skillRules.js'
import { extractRuleSection } from './storyboardRuleContext.js'
import { clean as cleanShared, CJK_DIRTY_RE, stripQuotedVisibleText } from './shared.js'

export const SIXSEG_PIPELINE_VALUE = 'sixseg'
export const SIXSEG_OPENING_PHRASE = 'Clean uncaptioned raw cinema footage, text-free visual frame, no subtitles, no on-screen text, no watermarks;'

// 景别硬边界（分镜规则快照 §2.4）——写稿层此前拿不到任何导演规则：loadSkillRules 的消费方只有
// doubao.js（分镜/剧本/资产）与规则装配，写稿与装配层一个都不加载，写稿模型只看到字段派生的简报
// + 官方参考模式指南 + 平台自抄的一条纪律（纪律 6），而纪律 6 没有任何机检兜底。段 591 实测稿
// 就是「close-up … stands upright and empty-handed」——特写里要求空手垂立，模型只能拉远成中景。
// 这里把快照章节原样注入写稿系统提示词（单点事实源，不另抄第二份）；章节缺失即硬失败，
// 与 skillRules「缺失即硬失败」同口径，不静默降级成无边界写稿。
export const SHOT_SIZE_RULE_TITLE = '2.4 景别与表演幅度绑定'

// 词数质量门（2026-12-27）：官方 ref-en 建议 detailed_description 约 350-500 词；
// 机检允许 500-600 作为宽容带（只告警），超过 600 或单镜超过 130 词则整稿重试。
// 单镜 100 词为告警线、130 词为硬上限：既覆盖官方整段区间，也防止把 400 词堆进一个镜。
export const SIXSEG_WORD_BUDGET = Object.freeze({
  detailedMin: 350,
  detailedTargetMax: 500,
  detailedHardMax: 600,
  shotWarnMax: 100,
  shotHardMax: 130,
})

export function isSixsegPipeline(params = {}) {
  return String(params?.pipeline || '') === SIXSEG_PIPELINE_VALUE
}

// 写稿要把降采样参考图作为图片输入喂给模型：就绪 = 文本通道 Key 已配 且 当前模型支持图片输入
//（与 geometryQc.js looksVisionCapable 同口径）。只看 Key 时，标了「不支持图片」的模型照常可选并建任务，
// 到执行期才失败。
export function isSixsegReady() {
  try {
    const llm = getEffectiveLlm()
    return Boolean(llm && llm.configured && llm.vision)
  } catch {
    return false
  }
}

export function sixsegUnavailableReason() {
  let llm = null
  try { llm = getEffectiveLlm() } catch { llm = null }
  if (!llm?.configured) return '文本通道未配置 API Key：请在「AI 模型配置」里为「文本通道」填写 API Key 并选择支持图片输入的模型'
  if (!llm.vision) return '文本通道当前模型未开启「该模型支持图片输入」：自写六段写稿需要看参考图，请在「AI 模型配置」里勾选它，或改选支持图片输入的模型'
  return ''
}

// ── 官方规范快照（带 sha256 校验）────────────────────────────────────────────
const RULE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'rules/h3-official')
const GUIDE_FILE = 'ref-en.txt'

export function loadOfficialRefGuide() {
  const manifestPath = path.join(RULE_DIR, 'manifest.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  const expected = String(manifest?.files?.[GUIDE_FILE]?.sha256 || '').trim()
  const buf = fs.readFileSync(path.join(RULE_DIR, GUIDE_FILE))
  const actual = crypto.createHash('sha256').update(buf).digest('hex')
  if (!expected || expected !== actual) {
    throw new Error(`H3 官方规范快照校验失败（${GUIDE_FILE} sha256 不符），请核对快照文件完整性`)
  }
  return buf.toString('utf8').replace(/\r\n/g, '\n').trim()
}

// ── 平台补充纪律（与官方 ref-en.txt 同注入）──────────────────────────────────
const PLATFORM_ADDENDUM = `

────────────────────────────────────────
EXECUTION ADDENDUM (platform rules; follow together with the official guide above)
1. Output PLAIN TEXT only: no markdown code fences, no preface, no explanation. The six headings are verbatim, one per line, in order:
   subject_definitions: / summary: / retention_analysis: / detailed_description: / overall_soundscape: / non_diegetic_music:
2. Label discipline: refer to characters, scenes and props in the body ONLY as <Subject N> from the binding table. Never write a Chinese or English character name outside <d> tags (replace every "@name" marker in the brief with its <Subject N>). Use no label that is not in the binding table. <Picture N> must not exceed the actual picture count and <Audio N> must not exceed the actual audio count. Exception (official §4.5): text physically printed or carved on an in-scene surface (plaque, signboard, banner, edict paper) is preserved verbatim inside English double quotation marks, including original Chinese characters such as a plaque reading "营业中" — that quoted string is not a character name, never wrap visible surface text inside <d> tags, and never translate it.
3. subject_definitions: one line per <Subject N> ("<Subject N> is ... in <Picture j>, <core visible features>"). Keep the facts from the given appearance source (colors, garments, accessories, materials) but drop anatomy filler like "upright torso, two arms and two legs, standing on both feet" and omit age numbers unless essential. For a scene or prop definition, describe only its fixed appearance and material; do not bake per-shot open/closed, held, or visible-content states into the definition, and do not change the number of objects (one referenced object remains one; never turn a single prop into a pair or group). If audio references exist, add official <Audio N> lines using the exact definition sentence given in the binding table (for a speaker mapped to a defined subject: "<Audio N> is the voice-timbre reference for <Subject N> (Sx)."; for a speaker with no <Subject> such as off-screen speech, per official §2.4: "<Audio N> is the voice-timbre reference for the off-screen voice of <english name or speaker id> (Sx)." — never attach an unrelated <Subject> to an audio reference).
4. summary: start with the square-bracket task-type prefix that matches the actual reference roles (e.g. [reference generation] or [reference generation + audio reference]; add keyframe completion when the binding table lists a frame anchor; never audio reuse, video editing or video continuation). Then 1-3 sentences summarizing what happens and naming what the main reference assets are used for (scene, key prop, voice timbre). Do not list shot-by-shot actions. Never introduce labels that are not defined in subject_definitions. Translate Chinese metaphors by their visible meaning (e.g. do NOT translate "人也还你" literally as "returns the man").
5. retention_analysis: one line per label, EXACT official format:
   <Subject 1> (appears in [Shot 1], [Shot 3]): fully_preserved - <what is kept>
   Use the fixed visual markers (fully_preserved / partially_preserved / attribute_transfer / weak_reference) and fixed audio markers (fully_copy / partially_copy / reference / weak_reference). Copy the "appears in [...]" lists EXACTLY from the binding table. <Audio N> lines have no "appears in" list ("<Audio N>: reference - ..."). Write concrete retained features, not "retained exactly as defined". NEVER write (Sx) in this section.
6. detailed_description:
   - Before [Shot 1], the body MUST start with this exact phrase verbatim, character for character: ${SIXSEG_OPENING_PHRASE} Immediately after it, write ONE style/key-light sentence ending with a period "." and then put [Shot 1] after the period and a space (the [Shot 1] marker must be preceded by ". " and followed by a capital letter or "<", never put [Shot 1] right after the semicolon). When the brief explicitly states physical text on an in-scene surface (plaque, signboard, banner, document), render that quoted surface text verbatim per official §4.5 without adding another negative phrase; full-screen transition title cards are never part of the AI shots.
   - Use "[Shot 1]" with NO timestamp; later shots must be "[Shot k] At MM:SS.mmm," copying the cut strings given in the input character-for-character (keep 3-digit milliseconds). Use official cut phrases such as "the camera cuts to" / "the shot cuts to".
   - Do not write the aspect ratio or frame dimensions (e.g. 9:16, 16:9, 1920x1080) in the prompt body; the ratio is supplied separately in the payload.
   - Write each shot as ONE flowing English paragraph: framing, camera angle, movement, positions, facing, action changes and lighting woven into natural sentences. NO field labels like Starts:, End:, Timing:, Tone:, Environment:. NO semicolon chains. Mention the position, facing and current action of important <Subject N> at their first clear appearance; later shots keep the same label without redefining appearance. Do not copy reference picture compositions.
   - Shot size is a hard framing constraint, not a suggestion: 特写 = close-up (head and shoulders only, face fills much of the frame — never waist, legs or full body), 近景 = near shot (head and chest), 中景 = medium shot (waist up), 全景/远景 = full/wide shot. Open each shot with that framing phrase and keep it for the whole shot; when the size is 特写 or 近景 do not describe legs, feet or full-body stance (e.g. avoid "stands upright" alone — anchor the framing to head and shoulders).
   - END EACH SHOT with a natural closing sentence stating the final state that must hold at the end of that shot (e.g. "The shot ends with ..."), reflecting the given end-frame state (who is where, posture, facing, held items) and matching the next shot's opening state.
   - Dialogue: keep the exact Chinese words inside <d>[Chinese] ...</d> without adding or omitting any character. The speaker stays outside <d> as "<Subject N> (Sx) says ..., <d>[Chinese] ...</d>"; cite <Audio N> in that sentence when the speaker has one. Do not repeat the line text outside <d>. If a line time window is given in the brief, you may add a short timing note after the line (e.g. "Complete the line by approximately MM:SS.mmm.").
   - Delivery facts in the brief are directions: render each line's stated manner (语气) in the way it is spoken. A line marked 在画面外说 or 以画外旁白说 is off-screen speech: keep the same speaker form and mark it "off-screen" (official guide), and keep the on-screen characters' mouths closed. Where the brief gives a within-shot schedule (时间计划), stage that shot's action and dialogue in the same order and at the same times, including a stated final hold (保持) until the cut.
   - Length: target 350-500 English words for the whole section (dialogue-dense content prioritizes fitting the complete spoken timeline). Keep each shot at or below 100 words; hard cap: 600 words total and 130 words in any single shot. If over, compress description and transitions, but keep every required fact, exact dialogue, exact time range, and final state.
7. overall_soundscape: ONE paragraph covering the ambience and physical sounds of the whole clip in natural order (merge duplicates; state that physical sounds are generated independently of the voice-reference recordings when <Audio N> exists). Keep dialogue and singing out of this section. Non-verbal performative human voices explicitly listed in the brief's 【段级声音】 as 表演性人声 (such as gasps, sobs, breaths, low groans) MUST be included here as brief English descriptions and never dropped. non_diegetic_music: "N/A" when there is no score.
8. Faithfulness: invent nothing absent from the brief (no extra characters, props, plot events, camera moves or lines). Do not upgrade action intensity ("presses down" not "presses down with force"). Express negative states as positive visible physical facts ("left slightly ajar" not "not fully closed"), avoiding no/not/never/without except inside the required opening phrase "Clean uncaptioned raw cinema footage, text-free visual frame, no subtitles, no on-screen text, no watermarks;". Describe light as concrete illumination on surfaces (e.g. "warm lantern light falls across the stone floor"); do not use light-effect words such as glowing, glow, radiant, luminescent, or emits light.
9. Repair requirements: if the brief contains a 【修复要求】 section (defects listed from a rejected previous take), this take MUST fix EVERY listed item while keeping all other facts, exact dialogue, time windows and final states unchanged.
10. Director-only brief intent: brief items 叙事目的 (purpose), 镜头角色 (主镜/辅助镜) and 表演 are directing guidance, not on-screen facts. Realize them only through concrete staging, framing choices and visible acting; never write labels or meta-intent phrases such as "narrative purpose", "shot role", "main shot" as a role label, or "acting purpose" into the English prompt prose.
11. Partial-body attribution, unbound figures and background crowds (overrides rule 2 <Subject>-only wording and rule 8 "no extra characters" for figures or groups explicitly described in the brief that have NO bound <Subject> and NO reference picture): write an English identity noun phrase from the brief (e.g. "the seated emperor", "the figure behind the bead curtain") as the sentence subject with its posture and position stated, then a possessive ("his" / "her" / "the seated emperor's") body part or garment (e.g. "his bright-yellow dragon-robe hem sways once as his torso leans slightly forward"); NEVER write a garment hem/sleeve as a standalone object hanging beside furniture, NEVER invent a proper character name, NEVER invent a <Subject N> tag or <Picture N> for them. Literary micro-motions (e.g. a faint stir) become small visible body-driven movements without increasing force. Unnamed crowd/extra groups from the brief are written as group noun phrases (group identity + position + collective action, e.g. "several grey-robed attendants along the wall step back half a pace") with shallow depth of field and soft out-of-focus background faces, no individual close-ups, no <Subject> tag and no invented name; keep individually detailed characters to at most 3 per 15-second unit when the brief allows. Visible surface text follows official §4.5 in English double quotation marks "原文" (never inside <d>, never translated into an English meaning).`

// ── 切点与时长归一（切点必须落在提交时长内）────────────────────────────────
const round3 = (n) => Math.round(Number(n) * 1000) / 1000
const mmssMmm = (sec) => {
  const ms = Math.round(Number(sec) * 1000)
  const m = Math.floor(ms / 60000)
  const s = Math.floor((ms % 60000) / 1000)
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`
}

export function buildNormalizedCutTable(shots = [], duration = 0) {
  const list = Array.isArray(shots) ? shots : []
  let acc = 0
  const cutTimes = []
  // 切点必须取计划镜长毫秒累计值（与简报【逐镜描述】秒区间、renderTimingPlan 时间戳、
  // checkSegmentCutPoints 声明切点同一口径）。旧实现按比例把累计切点拉伸到云端整数时长 segDur，
  // 同一份 user 输入里会同时出现「[Shot 2] At 00:02.000」与简报「[镜头2｜1.5-3 秒] / 00:01.500」两套矛盾切点；
  // 云端向上取整多出的零头只落在末镜尾部保持，不改前序切点。
  list.forEach((s, i) => {
    if (i > 0) cutTimes.push(mmssMmm(acc))
    const d = Math.max(0.1, round3(Number(s.duration) || 0))
    acc = round3(acc + d)
  })
  return cutTimes
}

// 段内说话人顺序（与 compileShot.js buildSegmentVideoPromptV4 同口径：按台词首次出现顺序 S1..Sn）
function computeSpeakerIds(shots = []) {
  const m = new Map()
  for (const s of shots) {
    for (const d of parseDialogue(s.dialogue) || []) {
      const text = cleanShared(d?.text || d?.line || d?.content)
      const who = cleanShared(d?.character || d?.speaker || d?.name)
      if (text && who && !m.has(who)) m.set(who, 'S' + (m.size + 1))
    }
  }
  return m
}

// ── 槽位标签绑定表 ─────────────────────────────────────────────────────────
const parseNames = (json) => {
  try { const v = JSON.parse(String(json || '[]')); return Array.isArray(v) ? v.map(String) : [] } catch { return [] }
}

export function buildSixsegBindings({ refs = [], audioRefs = [], shots = [], slotNumbers }) {
  const { picNum } = slotNumbers
  const speakerIds = computeSpeakerIds(shots)
  const declaredNamesPerShot = shots.map((s) => [
    ...parseNames(s.characters), ...parseNames(s.scene_assets), ...parseNames(s.prop_assets),
  ])
  const shotListOf = (names) => {
    const ks = []
    declaredNamesPerShot.forEach((ns, i) => {
      if (names.some((n) => ns.includes(n))) ks.push(`[Shot ${i + 1}]`)
    })
    return ks.length ? ks.join(', ') : ''
  }

  const subjects = []
  const subjectOfRef = new Map()
  let seq = 0
  for (const r of refs) {
    if (r.kind === 'continuity') continue
    seq += 1
    const tag = `<Subject ${seq}>`
    subjectOfRef.set(r, tag)
    const pictures = []
    const p = picNum(r)
    if (p) pictures.push(`<Picture ${p}>`)
    const baseName = String(r.sourceName || r.label || '').replace(/·.*$/, '').trim()
    const labelClean = String(r.label || '').replace(/·.*$/, '').trim()
    const names = [...new Set([baseName, labelClean].filter(Boolean))]
    subjects.push({
      tag, label: names[0] || '', kind: r.kind, pictures,
      appearsIn: shotListOf(names),
      desc: String(r.desc || '').trim(),
    })
  }

  const frameAnchors = refs
    .filter((r) => r.kind === 'continuity' && picNum(r))
    .map((r) => ({ tag: `<Picture ${picNum(r)}>`, label: r.label }))

  const audioList = audioRefs.map((a, i) => {
    const label = String(a.label || '').trim()
    const labelEn = String(a.labelEn || '').trim()
    const sid = speakerIds.get(label) || ''
    // 优先按音色条目携带的 subjectNum（对应 refs 下标 + 1）定位精确 ref，再取其 sixseg Subject 标签；
    // 避免画外无图说话人被错挂，或 Subject 编号因中间夹 continuity 槽而与 builtin 下标错位。
    const refAtSlot = a.subjectNum ? refs[Number(a.subjectNum) - 1] : null
    const exactTag = refAtSlot && refAtSlot.kind === 'character' && String(refAtSlot.label || '') === label ? subjectOfRef.get(refAtSlot) : ''
    const subjTag = exactTag || subjects.find((s) => s.kind === 'character' && s.label === label)?.tag || ''
    const speakerSuffix = sid ? ` (${sid})` : ''
    // 官方 §2.4：无对应 <Subject> 的说话人写「稳定声线描述 + (Sx)」，不挂任何 <Subject>。
    // 声线描述用英文（CJK 门禁禁 <d> 外中文名）；无英文名时用全局说话人号保证唯一可指。
    const voiceDesc = labelEn ? `the off-screen voice of ${labelEn}` : (sid ? `the off-screen speaker ${sid}` : 'the off-screen speaker')
    const tag = `<Audio ${i + 1}>`
    const defLine = subjTag
      ? `${tag} is the voice-timbre reference for ${subjTag}${speakerSuffix}.`
      : `${tag} is the voice-timbre reference for ${voiceDesc}${speakerSuffix}.`
    return { tag, label, labelEn, speakerId: sid, subjectTag: subjTag, voiceDesc, defLine }
  })

  // 提交给模型的标签绑定说明（Subject 与 Picture 的对应由代码给定，模型照用）
  const lines = []
  for (const s of subjects) {
    const kindZh = s.kind === 'character' ? '角色' : s.kind === 'scene' ? '场景' : '道具'
    const picPart = s.pictures.length ? `定义来源：${s.pictures.join(' 和 ')}` : '（纯文字主体，无参考图，不得引用 <Picture>）'
    lines.push(`${s.tag} = ${kindZh}「${s.label}」；${picPart}；appears in 列表：${s.appearsIn || '（未匹配到声明镜次）'}；外观原文：${s.desc || '（无文字描述，按参考图）'}`)
  }
  for (const f of frameAnchors) {
    lines.push(`${f.tag} = 帧锚：上一段末帧（[Shot 1] first frame，不是主体，不要分配 <Subject>，retention 中写 partially_preserved）`)
  }
  for (const a of audioList) {
    lines.push(`${a.tag} = 「${a.label}」的音色参考（说话人编号 ${a.speakerId ? `(${a.speakerId})` : '无'}）；subject_definitions 定义行照写：${a.defLine}`)
  }
  for (const [name, sid] of speakerIds) {
    const subj = subjects.find((s) => s.label === name)
    lines.push(`说话人 (${sid}) = 角色「${name}」${subj ? `（标签 ${subj.tag}）` : ''}`)
  }

  return {
    subjects,
    subjectTags: subjects.map((s) => s.tag),
    // 帧锚与音色槽一并外露：机检据此核对「每个上传图都被定义引用、音色槽都有 <Audio N> 定义行」
    frameAnchors: frameAnchors.map((f) => ({ tag: f.tag })),
    audios: audioList,
    speakerIds: Object.fromEntries(speakerIds),
    bindingText: lines.join('\n'),
  }
}

// ── 参考图降采样（内存按 URL 缓存 dataURL，内容不变零重编码）────────────────
// 容量上限防泄漏：批量出片几十段后无上限缓存会持续占内存，超限按最早写入淘汰。
const IMAGE_CACHE_MAX = 48
const imageDataCache = new Map()

async function prepareDownscaledImages(refs = []) {
  const out = []
  for (const r of refs) {
    const url = String(r?.image || '').trim()
    if (!url) continue
    if (imageDataCache.has(url)) { out.push(imageDataCache.get(url)); continue }
    const frame = await readFrameBuffer(url)
    if (!frame?.buf?.length) throw new Error(`参考图读取失败：${url}`)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h3six-img-'))
    try {
      const inPath = path.join(dir, 'in.png')
      const outPath = path.join(dir, 'out.jpg')
      fs.writeFileSync(inPath, frame.buf)
      await runFfmpeg(['-y', '-i', inPath, '-vf', 'scale=1024:1024:force_original_aspect_ratio=decrease', '-q:v', '4', outPath], { timeout: 30000 })
      const small = fs.readFileSync(outPath)
      const dataUrl = `data:image/jpeg;base64,${small.toString('base64')}`
      if (imageDataCache.size >= IMAGE_CACHE_MAX) {
        const oldest = imageDataCache.keys().next().value
        if (oldest) imageDataCache.delete(oldest)
      }
      imageDataCache.set(url, dataUrl)
      out.push(dataUrl)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
  return out
}

// ── 纯机检（只判过/不过，不改句子）────────────────────────────────────────
const SECTION_HEADINGS = [
  'subject_definitions:', 'summary:', 'retention_analysis:',
  'detailed_description:', 'overall_soundscape:', 'non_diegetic_music:',
]
// 官方 summary 任务类型枚举（ref-en §3：六值封闭集合，多个用 " + " 连接）
const OFFICIAL_TASK_TYPES = Object.freeze(['keyframe completion', 'reference generation', 'video editing', 'video continuation', 'audio reuse', 'audio reference'])
// 中文残留判据复用平台单一事实源（shared.js CJK_DIRTY_RE）：汉字 + 假名/谚文 + CJK 与全角标点（，。「」等）。
const CJK_RUN_RE = new RegExp(`${CJK_DIRTY_RE.source}+`, 'g')
const LABEL_RE = /^<((?:Subject|Picture|Audio) \d+)>/
const labelKey = (tag) => tag.match(/\d+/)?.[0]
const stripPunct = (s) => String(s || '').replace(/[\s\p{P}\p{S}]/gu, '')

// 标题是结构锚点：必须原样出现在行首、各恰好一次、按序排列（官方两种合法形态——标题独占一行，
// 或标题后接正文）。英文前言、markdown 加粗/带编号的标题、重复标题都在这里被拦下；子串匹配拦不住。
function locateSections(text, errors) {
  const counts = SECTION_HEADINGS.map((h) => [...text.matchAll(new RegExp(`^${h.replace(':', '\\:')}`, 'gm'))].length)
  const bad = SECTION_HEADINGS.flatMap((h, i) => (counts[i] === 1 ? [] : [`"${h}" 实测 ${counts[i]} 次`]))
  if (bad.length) {
    errors.push(`六段标题必须齐全且各自在行首原样出现恰好一次（不要前言、加粗、编号或重复）：${bad.join('、')}`)
    return null
  }
  const pos = SECTION_HEADINGS.map((h) => text.search(new RegExp(`^${h.replace(':', '\\:')}`, 'm')))
  if (pos.some((p, i) => i > 0 && p <= pos[i - 1])) {
    errors.push('六段标题必须严格按 subject_definitions → summary → retention_analysis → detailed_description → overall_soundscape → non_diegetic_music 顺序出现')
    return null
  }
  if (text.slice(0, pos[0]).trim()) errors.push('第一个标题 subject_definitions: 之前不得有任何正文（前言、说明、markdown 标记一律不输出）')
  return pos
}

// 镜头标记是结构锚点：k≥2 必须是官方切点形态 "[Shot k] At MM:SS.mmm"（切点后的逗号可有可无，沿用既有宽容）；
// [Shot 1] 无时间戳，只认「行首或句首」的那一个——正文散文里提到 [Shot N]（如 carried over from [Shot 1]）不再被当成镜头块。
function shotMarkers(body) {
  const first = body.match(/(?<=^|[.!?]\s)\[Shot 1\](?=\s+[A-Z<])/m)
  // [Shot 1] 误带时间戳时同时匹配两条规则：以 [Shot 1] 规则为准（留给出下方「不得带时间戳」报一条清晰的错）
  const later = [...body.matchAll(/\[Shot (\d+)\] At (\d{2}:\d{2}\.\d{3})/g)]
    .map((x) => ({ at: x.index, num: Number(x[1]), time: x[2] }))
    .filter((x) => !first || x.at !== first.index)
  return (first ? [{ at: first.index, num: 1, time: '' }, ...later] : later).sort((a, b) => a.at - b.at)
}

export function stripOuterFence(text) {
  return String(text || '').replace(/^\s*```(?:text|markdown)?\s*/i, '').replace(/\s*```\s*$/i, '').trim()
}

export function validateSixsegPrompt(rawText, meta = {}) {
  const text = stripOuterFence(rawText)
  const errors = []
  const warnings = []

  // 1. 六段标题齐全有序（结构锚点：行首、各一次、按序、其前无正文）
  const pos = locateSections(text, errors)
  if (!pos) return { ok: false, text, errors, warnings }
  const sec = (i) => text.slice(pos[i], i + 1 < SECTION_HEADINGS.length ? pos[i + 1] : text.length)
  const linesOf = (s) => s.split('\n').map((l) => l.trim()).filter(Boolean)

  // 2. <d> 与官方 §4.5 英文双引号画内文字之外无中文与全角标点
  const outside = stripQuotedVisibleText(text.replace(/<d>[\s\S]*?<\/d>/g, ''))
  if (CJK_DIRTY_RE.test(outside)) {
    const hits = [...outside.matchAll(CJK_RUN_RE)].map((m) => m[0]).slice(0, 5)
    errors.push(`<d> 标签与英文双引号画内文字之外出现中文或全角标点残留（如：${hits.join('、')}），人物/场景/道具名请改用 <Subject N>，正文写英文并用半角标点`)
  }

  // 3. 台词逐字保真（去标点后比对；跨镜场景全段总账兜底）
  const detail = sec(3)
  const bodyText = detail.replace(/^detailed_description:\s*/, '').trim()
  if (!bodyText.startsWith(SIXSEG_OPENING_PHRASE)) {
    errors.push(`detailed_description 必须以完整无字幕底片声明原句逐字开头：${SIXSEG_OPENING_PHRASE}（紧跟一句句号结尾的风格/光句，再接 [Shot 1]）`)
  }
  const markers = shotMarkers(bodyText)
  const blocks = markers.map((x, i) => bodyText.slice(x.at, i + 1 < markers.length ? markers[i + 1].at : bodyText.length))
  const wordCount = bodyText.split(/\s+/).filter(Boolean).length
  const shotWordCounts = blocks.map((b) => b.split(/\s+/).filter(Boolean).length)
  markers.forEach((x, i) => {
    if (x.num !== i + 1) errors.push(`镜头标记必须从 [Shot 1] 起连续编号：第 ${i + 1} 个镜头块的标记是 [Shot ${x.num}]`)
  })

  const dialogues = Array.isArray(meta.dialogues) ? meta.dialogues : []
  const dlgOfBlock = (b) => [...b.matchAll(/<d>\s*(?:\[[^\]]*\])?\s*([\s\S]*?)<\/d>/g)].map((x) => x[1])
  const hasAnySrc = dialogues.some((lines) => String(lines || '').length > 0)
  if (blocks.length !== dialogues.length) {
    errors.push(`detailed_description 中镜头段落数应为 ${dialogues.length} 个，实测 [Shot N] 块有 ${blocks.length} 个`)
  } else if (hasAnySrc) {
    const bad = []
    let perShotOk = true
    for (let i = 0; i < dialogues.length; i++) {
      const src = stripPunct(dialogues[i])
      const got = stripPunct(dlgOfBlock(blocks[i]).join(''))
      if (src !== got) {
        perShotOk = false
        bad.push(`镜头 ${i + 1}：原台词「${dialogues[i]}」/ 稿中台词「${dlgOfBlock(blocks[i]).join('') || '（缺失）'}」`)
      }
    }
    if (!perShotOk) {
      // 跨镜台词（<scenetrans> 等）允许按全段总账核对，避免误杀
      const srcAll = stripPunct(dialogues.join(''))
      const gotAll = stripPunct(dlgOfBlock(detail).join(''))
      if (srcAll !== gotAll) errors.push(`<d> 台词未逐字保留（字词必须与原中文台词完全一致，不翻译不增删）：${bad.slice(0, 3).join('；')}`)
    }
  } else if (dlgOfBlock(detail).length) {
    errors.push('本段原分镜没有台词，但稿中出现了 <d> 台词标签（不得自编台词）')
  }

  // 4. 标签合法（零悬空、不超槽）
  const allowedSubjects = new Set(meta.subjectTags || [])
  const usedSubjects = new Set([...text.matchAll(/<Subject (\d+)>/g)].map((x) => `<Subject ${x[1]}>`))
  const badSubj = [...usedSubjects].filter((t) => !allowedSubjects.has(t))
  if (badSubj.length) errors.push(`正文使用了绑定表之外的 <Subject> 标签：${badSubj.join('、')}（只允许 ${[...allowedSubjects].join('、')}）`)

  const picNums = [...text.matchAll(/<Picture (\d+)>/g)].map((x) => Number(x[1]))
  const picMax = picNums.length ? Math.max(...picNums) : 0
  const picMin = picNums.length ? Math.min(...picNums) : 1
  if (picMin < 1) errors.push('<Picture> 编号必须从 1 开始（出现 <Picture 0> 属非法标签）')
  if (picMax > (Number(meta.pictureCount) || 0)) errors.push(`<Picture> 编号超出实际上传图槽：最大 ${picMax}，实际图数 ${meta.pictureCount || 0}`)

  const audNums = [...text.matchAll(/<Audio (\d+)>/g)].map((x) => Number(x[1]))
  const audMax = audNums.length ? Math.max(...audNums) : 0
  const audMin = audNums.length ? Math.min(...audNums) : 1
  if (audMin < 1) errors.push('<Audio> 编号必须从 1 开始（出现 <Audio 0> 属非法标签）')
  if (audMax > (Number(meta.audioCount) || 0)) errors.push(`<Audio> 编号超出实际音色槽：最大 ${audMax}，实际音色数 ${meta.audioCount || 0}`)

  // 5. retention 不写 (Sx)
  if (/\(S\d+\)/.test(sec(2))) errors.push('retention_analysis 段内出现了 (Sx) 说话人编号，官方规定此处禁止写说话人编号')

  // 5b. 标签先定义后引用 + retention 一标签一行 + 与绑定表对账
  //（官方 §2：标签一经定义，六段含义不变，且「只作为另一引用项来源的 <Picture N> 写在该项定义行里即可」；
  //  §2.2/§2.4：帧锚与 <Audio N> 是独立引用项，官方示例为单独一行；§4：每个已定义标签一行）
  const defLines = new Map()
  for (const line of linesOf(sec(0))) { const hit = line.match(LABEL_RE); if (hit && !defLines.has(hit[1])) defLines.set(hit[1], line) }
  const definedLabels = new Set([...sec(0).matchAll(/<((?:Subject|Picture|Audio) \d+)>/g)].map((hit) => hit[1]))
  const retention = new Map()
  for (const line of linesOf(sec(2))) { const hit = line.match(LABEL_RE); if (hit && !retention.has(hit[1])) retention.set(hit[1], line) }
  const undefinedUsed = new Set()
  for (let i = 1; i < SECTION_HEADINGS.length; i++) {
    for (const hit of sec(i).matchAll(/<((?:Subject|Picture|Audio) \d+)>/g)) if (!definedLabels.has(hit[1])) undefinedUsed.add(`<${hit[1]}>`)
  }
  if (undefinedUsed.size) errors.push(`正文使用了未在 subject_definitions 定义的标签：${[...undefinedUsed].join('、')}（每个 <Subject>/<Picture>/<Audio> 必须先在 subject_definitions 定义，再在其它段引用）`)
  const noRetention = [...defLines.keys()].filter((k) => !retention.has(k))
  if (noRetention.length) errors.push(`retention_analysis 缺少这些已定义标签的保留分析行（官方要求一标签一行）：${noRetention.map((k) => `<${k}>`).join('、')}`)

  // 5b-2. retention 保留标记硬格式（2026-12-27 实测缺口：模型写成
  // "<Subject 3> (appears in ...): partial visual visibility ... partially_preserved." 也能放行）。
  // 官方固定格式：视觉标签用 fully_preserved / partially_preserved / attribute_transfer / weak_reference，
  // 音频标签用 fully_copy / partially_copy / reference / weak_reference，且标记后必须跟 " - "。
  const VISUAL_RETENTION_MARKERS = ['fully_preserved', 'partially_preserved', 'attribute_transfer', 'weak_reference']
  const AUDIO_RETENTION_MARKERS = ['fully_copy', 'partially_copy', 'reference', 'weak_reference']
  for (const [key, line] of retention.entries()) {
    const marker = line.match(/^<[^>]+>(?:[^:]*):\s*([a-z_]+)\s+-\s+/)?.[1] || ''
    const allowed = key.startsWith('Audio ') ? AUDIO_RETENTION_MARKERS : VISUAL_RETENTION_MARKERS
    if (!allowed.includes(marker)) {
      errors.push(`retention_analysis 的 <${key}> 行必须是官方格式 "<${key}> ...: ${allowed[0]} - <what is kept>"（标记只能用 ${allowed.join(' / ')}，且后跟 " - "），实测该行未按格式写保留标记`)
    }
  }

  const bindings = Array.isArray(meta.bindings?.subjects) ? meta.bindings : null
  const audioCount = Number(meta.audioCount) || 0
  const frameAnchors = bindings ? (bindings.frameAnchors || []) : []
  if (bindings) {
    for (const s of bindings.subjects) {
      const key = `Subject ${labelKey(s.tag)}`
      const def = defLines.get(key)
      if (!def) { errors.push(`绑定表中的 <${key}> 在 subject_definitions 没有定义行（绑定表列出的主体必须逐个定义）`); continue }
      const missingPics = (s.pictures || []).filter((p) => !def.includes(p))
      if (missingPics.length) errors.push(`<${key}> 的定义行必须引用它的绑定图 ${missingPics.join('、')}（定义来源以绑定表为准）`)
      const ret = retention.get(key)
      if (ret && s.appearsIn && !ret.includes(`(appears in ${s.appearsIn})`)) errors.push(`<${key}> 的 appears in 列表必须与绑定表逐字一致 "(appears in ${s.appearsIn})"，实测 "${(ret.match(/\(appears in [^)]*\)/) || [''])[0] || '（无）'}"`)
    }
    for (const s of bindings.subjects) {
      if (s.kind !== 'prop') continue
      const key = `Subject ${labelKey(s.tag)}`
      const def = defLines.get(key)
      if (def && /\b(pair of|multiple|several|a set of)\b/i.test(def)) {
        warnings.push(`<${key}> 是单件道具却出现复数/组数措辞（pair of / multiple / several / a set of），请确认参考图是否真为多件；单件道具不要写成多件`)
      }
    }
    for (const f of frameAnchors) {
      if (!defLines.has(`Picture ${labelKey(f.tag)}`)) errors.push(`帧锚 ${f.tag} 必须在 subject_definitions 单独一行定义（官方：<Picture N> is the first frame of [Shot 1], ...）`)
    }
  }
  for (let n = 1; n <= audioCount; n++) {
    if (!defLines.has(`Audio ${n}`)) errors.push(`<Audio ${n}> 必须在 subject_definitions 定义（官方：<Audio N> is the voice-timbre reference for <Subject N> (Sx).）`)
  }
  // 音色槽 ↔ 说话人绑定对账（官方 §2.4）：防止模型把 <Audio N> 挂到别的 <Subject M> 或写错 (Sx) 串嗓，
  // 或给无 <Subject> 的画外说话人硬挂主体标签。只在调用方提供了 bindings.audios（buildSixsegPrompt 恒提供）时启用。
  const bindingAudios = bindings && Array.isArray(bindings.audios) ? bindings.audios : []
  for (const a of bindingAudios) {
    const key = String(a.tag || '').replace(/[<>]/g, '')
    if (!key) continue
    const def = defLines.get(key)
    if (!def) continue // 缺定义行已由上方 audioCount 循环报出
    const subsInDef = [...def.matchAll(/<Subject \d+>/g)].map((m) => m[0])
    if (a.subjectTag) {
      if (subsInDef.length !== 1 || subsInDef[0] !== a.subjectTag) {
        errors.push(`${a.tag} 的定义行必须且只能绑定到它所属说话人的主体 ${a.subjectTag}，实测为 ${subsInDef.length ? subsInDef.join('、') : '（未引用 <Subject>）'}——音色绑错主体会直接串嗓`)
      }
    } else if (subsInDef.length) {
      errors.push(`${a.tag} 对应未入画/画外说话人「${a.label}」（无 <Subject> 图槽），按官方 §2.4 定义行应写稳定英文声线描述、不得挂靠任何 <Subject>，实测写了 ${subsInDef.join('、')}`)
    }
    if (a.speakerId && !def.includes(`(${a.speakerId})`)) {
      errors.push(`${a.tag} 的定义行必须带所属说话人的全局编号 (${a.speakerId})（官方 §2.4，不得自行重编号），实测缺少或不一致`)
    }
  }

  // 5c. summary 任务类型前缀：官方枚举内的值，且与实际参考角色一致（ref-en §3「按各参考素材的实际角色选任务类型」）
  const prefix = sec(1).replace(/^summary:/, '').trim().match(/^\[([^\]\n]+)\]/)
  if (!prefix) {
    errors.push('summary 必须以方括号任务类型前缀开头（如 [reference generation] / [reference generation + audio reference]）')
  } else {
    const types = prefix[1].split('+').map((t) => t.trim())
    const has = (t) => types.includes(t)
    const unknown = types.filter((t) => !OFFICIAL_TASK_TYPES.includes(t))
    if (unknown.length) errors.push(`summary 任务类型前缀只能用官方枚举（${OFFICIAL_TASK_TYPES.join(' / ')}），实测出现：${unknown.join('、')}`)
    if (audioCount > 0 && !has('audio reference')) errors.push('有音色参考时 summary 前缀必须包含 audio reference')
    if (audioCount === 0 && (has('audio reference') || has('audio reuse'))) errors.push('没有音色参考时 summary 前缀不得声明 audio reference / audio reuse')
    if (has('audio reuse')) errors.push('音色只做参考、不复制原声，summary 前缀不得写 audio reuse')
    if (frameAnchors.length && !has('keyframe completion')) errors.push('有首帧锚图时 summary 前缀必须包含 keyframe completion')
    if (has('video editing') || has('video continuation')) errors.push('本管线没有参考视频，summary 前缀不得声明 video editing / video continuation')
    if (bindings && bindings.subjects.length && !has('reference generation')) errors.push('有参考图主体时 summary 前缀必须包含 reference generation')
  }

  // 6. 切点一致（时间戳必须紧跟 [Shot k] 标记；镜头块只认标记，正文里另提到的 [Shot N] 不算）
  const cutTimes = Array.isArray(meta.cutTimes) ? meta.cutTimes : []
  for (let i = 0; i < blocks.length; i++) {
    if (i === 0) {
      if (/^\[Shot \d+\]\s*At \d{2}:\d{2}\.\d{3}/.test(blocks[i])) errors.push('[Shot 1] 后面不得带时间戳')
      continue
    }
    const want = cutTimes[i - 1]
    if (want == null) continue
    if (markers[i].time !== want) errors.push(`[Shot ${i + 1}] 开头必须紧跟切点时刻 "[Shot ${i + 1}] At ${want},"，实测为 ${markers[i].time ? `[Shot ${i + 1}] At ${markers[i].time},` : '缺失或位置/格式错误'}`)
  }

  // 6b. 词数质量门（2026-12-27）：官方 350-500 词；500-600 仅告警，>600 重试；
  // 单镜 >100 告警，>130 重试。六段机检此前只查字符，导致 982/1115 词稿也直接放行。
  if (wordCount > SIXSEG_WORD_BUDGET.detailedHardMax) {
    errors.push(`detailed_description 共 ${wordCount} 词，超过硬上限 ${SIXSEG_WORD_BUDGET.detailedHardMax}（官方建议 ${SIXSEG_WORD_BUDGET.detailedMin}-${SIXSEG_WORD_BUDGET.detailedTargetMax}）；请压缩环境/光影复述与次要动作，保留全部事实、台词、时间范围和末态`)
  } else if (wordCount > SIXSEG_WORD_BUDGET.detailedTargetMax) {
    warnings.push(`detailed_description 共 ${wordCount} 词，超过官方建议上限 ${SIXSEG_WORD_BUDGET.detailedTargetMax}（硬上限 ${SIXSEG_WORD_BUDGET.detailedHardMax}）；建议再压到 ${SIXSEG_WORD_BUDGET.detailedMin}-${SIXSEG_WORD_BUDGET.detailedTargetMax} 词`)
  } else if (wordCount < SIXSEG_WORD_BUDGET.detailedMin) {
    warnings.push(`detailed_description 仅 ${wordCount} 词，低于官方建议下限 ${SIXSEG_WORD_BUDGET.detailedMin}；请检查是否漏了动作、空间或声音事实`)
  }
  const heavyShots = shotWordCounts.map((n, i) => ({ shot: i + 1, words: n })).filter((x) => x.words > SIXSEG_WORD_BUDGET.shotWarnMax)
  const overHardShots = heavyShots.filter((x) => x.words > SIXSEG_WORD_BUDGET.shotHardMax)
  if (overHardShots.length) {
    errors.push(`以下镜头超过单镜硬上限 ${SIXSEG_WORD_BUDGET.shotHardMax} 词：${overHardShots.map((x) => `Shot ${x.shot}(${x.words}词)`).join('、')}；请拆减次要动作/环境复述，不要删事实与台词`)
  } else if (heavyShots.length) {
    warnings.push(`以下镜头超过单镜建议 ${SIXSEG_WORD_BUDGET.shotWarnMax} 词：${heavyShots.map((x) => `Shot ${x.shot}(${x.words}词)`).join('、')}`)
  }

  // 7. 总长上限（沿用平台现有配置，不擅自改 .env）
  const limit = Number(meta.charLimit) || 20000
  if (text.length > limit) errors.push(`整稿长度 ${text.length} 字符超出上限 ${limit}，请精简 subject_definitions 与 retention_analysis 套话、把正文压回官方 350-500 词区间`)

  // 7b. 光效词软提示（2026-12-27）：feedGate 的 PROP_GLOW_EN 会命中 glowing/radiant/luminescent/emits light，
  // 容易让 H3 给道具加发光描边。这里提前在写稿机检里暴露，不改稿（只告警）。
  const lightEffectHits = [...new Set([...text.matchAll(/\b(glowing|luminescent|radiant|emits?\s+light)\b/gi)].map((m) => m[0].toLowerCase()))]
  if (lightEffectHits.length) {
    warnings.push(`正文出现光效词「${lightEffectHits.join('、')}」：H3 可能给道具/灯笼加发光描边；请改成具体受光描写（如 "warm lantern light falls on ..."）`)
  }

  // 软门（只告警，不重试不阻断）。只看 <Subject> 行：帧锚保留行官方写法是 "<Picture N> ([Shot 1] first frame): ..."，本就不带 appears in。
  const retLines = sec(2).split('\n').filter((l) => /^<Subject \d+>/.test(l.trim()))
  if (retLines.some((l) => !/\(appears in \[Shot \d+/.test(l))) warnings.push('retention_analysis 建议写成官方格式 <Subject N> (appears in [Shot ...]): marker - ...')
  return { ok: errors.length === 0, text, errors, warnings, wordCount }
}

// ── 主入口：一次成稿（机检不过带清单重写整稿 1 次，共最多 2 次 LLM 调用）─────
// token 用量记在 ai_calls（task=h3-sixseg-write），不混入 result_json 的 usage 语义（那是 ctxir 独立通道的对账字段）。
export async function buildSixsegPrompt({
  segment = null, shot = null, shots = [], refs = [], audioRefs = [], slotNumbers = null,
  ctx = {}, duration = 0, ratio = '', episodeId = null, updateProgress = () => {}, repairFeedback = '',
} = {}) {
  if (!slotNumbers) return { ok: false, reason: '缺少参考槽位编号计算结果（slotNumbers）' }
  const unitShots = Array.isArray(shots) && shots.length ? shots : (shot ? [shot] : [])
  if (!unitShots.length) return { ok: false, reason: '编译单元没有任何镜头' }

  let guide = ''
  try { guide = loadOfficialRefGuide() } catch (e) { return { ok: false, reason: e.message } }

  let shotSizeRule = ''
  try {
    shotSizeRule = extractRuleSection(loadSkillRules().storyboard, SHOT_SIZE_RULE_TITLE)
  } catch (e) {
    return { ok: false, reason: `规则快照加载失败：${e.message}` }
  }
  if (!shotSizeRule) {
    return { ok: false, reason: `规则快照缺少「${SHOT_SIZE_RULE_TITLE}」章节：写稿层拿不到景别硬边界，拒绝无边界写稿` }
  }

  const segDur = Math.min(
    config.video?.shotDurationMax ?? 15,
    Math.max(config.video?.shotDurationMin ?? 4, Math.round(Number(duration) || 0)),
  )
  const cutTimes = buildNormalizedCutTable(unitShots, segDur)
  const bindings = buildSixsegBindings({ refs, audioRefs, shots: unitShots, slotNumbers })

  let briefBuilt
  try {
    briefBuilt = buildIrBrief({ segment, shot: unitShots[0], shots: unitShots, refs, audioRefs, ctx, duration: segDur, ratio, repairFeedback })
  } catch (e) {
    return { ok: false, reason: `构建中文简报失败：${e.message}` }
  }

  let images
  try { images = await prepareDownscaledImages(refs) } catch (e) { return { ok: false, reason: e.message } }
  const pictureCount = refs.filter((r) => String(r?.image || '').trim()).length

  const markerLines = unitShots.map((_, i) => (i === 0 ? '[Shot 1]  (no timestamp)' : `[Shot ${i + 1}] At ${cutTimes[i - 1]},`))
  const baseUserText = [
    '=== Binding table (use these labels and appears-in lists verbatim) ===',
    bindings.bindingText,
    '',
    '=== Clip spec and exact shot markers (copy after each marker verbatim) ===',
    `Duration: ${segDur} seconds. Shot count: ${unitShots.length}. Aspect ratio: ${briefBuilt.ratio || ratio}`,
    `Detailed description budget: target ${SIXSEG_WORD_BUDGET.detailedMin}-${SIXSEG_WORD_BUDGET.detailedTargetMax} English words; hard max ${SIXSEG_WORD_BUDGET.detailedHardMax}. Per shot: target <=${SIXSEG_WORD_BUDGET.shotWarnMax} words; hard max ${SIXSEG_WORD_BUDGET.shotHardMax}.`,
    ...markerLines,
    '',
    '=== Per-shot framing envelope (hard limit on how much of the subject may be visible in frame; never widen framing to fit local body parts) ===',
    ...unitShots.map((s, i) => {
      const size = normalizeShotType(s.shot_type ?? s.shotType)
      const maxScope = SHOT_SIZE_MAX_SCOPE[size] || '上半'
      const declared = String(s.visible_scope ?? s.visibleScope ?? '').trim()
      const declaredHint = declared && VISIBLE_SCOPE_EN_HINT[declared] ? `${declared} (${VISIBLE_SCOPE_EN_HINT[declared]})` : declared
      return `[Shot ${i + 1}] shot size: ${size}; max subject visible extent: ${maxScope} (${VISIBLE_SCOPE_EN_HINT[maxScope] || ''})${declared ? `; storyboard declared visibleScope: ${declaredHint}` : ''}`
    }),
    '',
    '=== Chinese storyboard brief (the ONLY source of facts; "参考图N"/"参考音频N" map to <Picture N>/<Audio N> by slot order) ===',
    briefBuilt.brief,
  ].join('\n')

  const system = `${guide}${PLATFORM_ADDENDUM}

────────────────────────────────────────
SHOT-SIZE HARD BOUNDARY (platform storyboard rule §2.4, verbatim from the rule snapshot; where it is stricter than addendum rule 6, it wins).
本节为平台规则原文（中文），只作输入约束；输出仍须全英文，仅 <d> 台词与画内文字保留原语言。
${shotSizeRule}

写稿硬边界执行口径：英文正文必须按上方 Per-shot framing envelope 的逐镜上限控制主体可见范围。当分镜动作句点到手、袖口、指尖、腰带等局部时，只能在允许取景范围内写局部入画或局部动作（如特写里只写唇/下颌/指节边缘、背景虚化不展开全身姿态），绝不为了把某个身体部位拍全而把特写拉成近景/中景、或把近景拉成全身。`
  const dialogues = unitShots.map((s) => (parseDialogue(s.dialogue) || [])
    .map((d) => cleanShared(d?.text || d?.line || d?.content)).filter(Boolean).join(''))
  const validateMeta = {
    dialogues,
    subjectTags: bindings.subjectTags,
    pictureCount,
    audioCount: audioRefs.length,
    cutTimes,
    charLimit: Number(config.storyboard?.h3PromptCharLimit) || 20000,
    // 绑定表对账：定义行须引用绑定图、appears in 逐字一致、帧锚与音色槽必须有定义行
    bindings,
  }

  let lastErrors = []
  let lastPrompt = ''
  const meta = { attempts: 0, warnings: [], usage: null, wordCount: 0, chars: 0 }

  for (let attempt = 0; attempt < 2; attempt++) {
    updateProgress({ phase: attempt === 0 ? '自写六段：按官方规范整稿生成中...' : '自写六段：按机检清单整稿修正中...' })
    // 审计留痕记本次实际喂给模型的输入（绑定表 / 切点 / 简报）。chatCompletion 默认留痕是
    // messages 前 4000 字符，全被系统提示词（官方规范全文）占满，复盘时看不到这次到底喂了什么。
    let auditText = baseUserText
    const messages = [
      { role: 'system', content: system },
      { role: 'user', content: [{ type: 'text', text: baseUserText }, ...images.map((u) => ({ type: 'image_url', image_url: { url: u } }))] },
    ]
    if (attempt > 0) {
      // 重试 = 原样重发同一份输入（接口无状态，绑定表/简报/参考图必须重发）+ 上次全文 + 机检失败清单，
      // 让模型对照原输入整稿改写。
      auditText = `${baseUserText.slice(0, 2400)}\n…\n=== 第 2 次调用：按机检失败清单整稿重写 ===\n${lastErrors.join('\n')}`
      messages.push({ role: 'assistant', content: lastPrompt })
      messages.push({
        role: 'user',
        content: `The draft above failed the deterministic code checks. Fix EVERY issue below and output the corrected COMPLETE six-section plain text again (do not output only the changed parts, no explanations, no code fences):\n${lastErrors.map((e, i) => `${i + 1}. ${e}`).join('\n')}`,
      })
    }

    try {
      const { text } = await chatCompletion(messages, {
        temperature: 0.3,
        maxTokens: null,
        timeoutMs: 240000,
        maxAttempts: 1,
        usageContext: { task: 'h3-sixseg-write', episodeId },
        returnMeta: true,
        auditPrompt: auditText.slice(0, 4000),
      })
      meta.attempts = attempt + 1
      lastPrompt = text || ''
      const check = validateSixsegPrompt(lastPrompt, validateMeta)
      lastErrors = check.errors
      if (check.warnings?.length) console.warn(`[sixseg] 段 ${segment?.segment_number || ''} 机检软提示：${check.warnings.join('；')}`)
      if (check.ok) {
        meta.warnings = check.warnings || []
        meta.wordCount = check.wordCount || 0
        meta.chars = check.text.length
        // 返回机检后的干净文本（只剥了外层可能的 markdown 围栏，未改任何句子）
        return { ok: true, prompt: check.text, meta, brief: briefBuilt.brief || '' }
      }    } catch (e) {
      meta.attempts = attempt + 1
      return { ok: false, reason: `写稿模型调用失败（第 ${attempt + 1} 次）：${e?.message || e}` }
    }
  }

  return { ok: false, reason: `机检两次未通过：${lastErrors.slice(0, 4).join('；')}` }
}
