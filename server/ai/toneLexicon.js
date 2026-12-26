// 语气/情绪词表 · 单一事实源（2026-10-18 从 h3PromptTranslator/compileShot 抽成叶子模块）
//
// 抽离原因：quantGuardrails 需要复用同一张表做「无出口」机检，而它不能 import
// h3PromptTranslator（会形成 quantGuardrails → h3PromptTranslator → doubao →
// storyboardContractValidator → quantGuardrails 循环依赖）。本模块零依赖，
// h3PromptTranslator 与 compileShot 从这里 re-export，对外接口不变。
//
// 词表扩充（2026-10-18 深审）：补 Skill dialogue-rules §6.2 语气→语速档联动的全部词族
// （慢档 气音/低语/断续/一字一顿/拖长音、快档 连珠/拔高/抢话、冷笑/嗤笑/讥诮/平直）
// 与存量实漏 5 词（清亮/低沉/迷迷糊糊/软糯/着急/满足）——此前 Skill 教 AI 写的词
// 13 族有 12 族无出口，多语气镜里该句递送方式静默丢失。

const TONE_MAP = {
  '压低声音': 'in a hushed tone',
  '低声': 'in a hushed tone',
  '小声': 'in a quiet tone',
  '小声嘀咕': 'while muttering quietly',
  '耳语': 'in a whisper',
  '兴奋': 'excitedly',
  '好奇': 'curiously',
  '鼓起腮帮': 'while puffing out cheeks',
  '鼓气逞强': 'while putting on a brave front',
  '逞强': 'while putting on a brave front',
  '壮胆': 'while trying to sound brave',
  '大喊': 'while shouting',
  '大喊道': 'while shouting',
  '喊道': 'while shouting',
  '惊呼': 'in a startled cry',
  // 2026-12-09 ep51 真实生成实测：模型高频自造的四个语气说法，原表无出口，出片稿里递送方式静默丢失。
  '惊叫': 'in a startled cry',
  '扬声急喊': 'while shouting loudly',
  // 词表取值须满足 normalizeTone 的约定：以 in/with/through/at/while 开头，或以 -ly 结尾
  //（否则会被包成 "in a ___ tone"）。2026-12-18 段541 实测：'urgently, with urgency' 两头都不满足，
  // 出片稿成了 "says, in a urgently, with urgency tone"。下列三条已按约定改写。
  '扬声催促': 'in a loud, urgent tone',
  '憨声平实': 'in a plain, honest tone',
  '低吼': 'in a low growl',
  '怒吼': 'in a furious roar',
  '咆哮': 'in a roar',
  '喘气': 'while panting',
  '喘息': 'while panting',
  '喘着气': 'while panting for breath',
  '虚弱地呻吟': 'while moaning weakly',
  '呻吟': 'while moaning',
  '虚弱': 'weakly',
  '晃着腿': 'while swinging legs',
  '笑眯眯': 'while smiling gently',
  '微笑': 'while smiling softly',
  '温柔': 'gently',
  '温柔坚定': 'in a gentle but firm tone',
  '胆怯发飘': 'in a timid quavering thin voice',
  '胆怯': 'in a timid quavering tone',
  '发飘': 'in a thin unsteady voice',
  '轻快期待': 'lightly and expectantly',
  '期待': 'expectantly',
  '认真': 'earnestly',
  '坚定': 'determinedly',
  '害怕': 'fearfully',
  '惊恐': 'in terror',
  '紧张': 'nervously',
  '惊讶': 'in surprise',
  '诧异': 'in surprise',
  '开心': 'happily',
  '开心地': 'happily',
  '高兴': 'happily',
  '沮丧': 'dejectedly',
  '愤怒': 'angrily',
  '咬牙': 'through gritted teeth',
  '咬牙切齿': 'through gritted teeth',
  '急切': 'urgently',
  '急促': 'in quick breaths',
  '沉重': 'heavily',
  '颤抖': 'tremblingly',
  '颤声': 'in a trembling voice',
  '平静': 'calmly',
  '沉稳': 'steadily',
  // ── Skill §6.2 词族（慢档/快档/标准档）──
  '气音': 'in a breathy, airy voice',
  '低语': 'in a low murmur',
  '断续': 'in a halting, intermittent delivery',
  '一字一顿': 'enunciating each word slowly and deliberately',
  '拖长音': 'with drawn-out, elongated vowels',
  '连珠': 'in rapid-fire delivery',
  '拔高': 'with a rising pitch',
  '抢话': 'cutting in hastily',
  '冷笑': 'with a cold sneer',
  '嗤笑': 'with a derisive scoff',
  '讥诮': 'mockingly',
  '平直': 'in a flat, even tone',
  // ── 存量实漏（全库审计 2026-10-18）──
  '清亮': 'in a clear, bright voice',
  '低沉': 'in a low, subdued voice',
  '压抑': 'in a restrained, heavy voice',
  '迷迷糊糊': 'in a dazed, muddled mumble',
  '软糯': 'in a soft, mushy voice',
  '着急': 'anxiously, urgently',
  '满足': 'contentedly',
  // ── 实漏（2026-10-28 ep41 QG_TONE_NO_OUTLET 现扫）──
  '亮': 'in a bright tone',
  '快': 'in a quick, brisk delivery',
  '上扬': 'with an upward lilt',
  '中气足': 'in a full, resonant voice',
  '发虚': 'in a weak, hollow voice',
  '尾音散': 'with a trailing, dissipating ending',
  '兴致高': 'in high spirits',
  '松口气': 'with a sigh of relief',
  '气声': 'in a breathy, airy voice',
  '慢': 'in a slow, measured delivery',
  '僵住': 'in a frozen, stiff tone',
  '愣住': 'in a stunned tone',
  '东北腔': 'in a Northeastern (Dongbei) accent',
  '严肃': 'in a stern tone',
  '告知': 'in an informative tone',
  // ── 实漏（2026-11-05 段441-443 tone 契约约束后新声学词，出口率 2/6 现扫）──
  '脆声': 'in a crisp voice',
  '利落': 'briskly and cleanly',
  '拖腔': 'with a drawn-out, elongated cadence',
  '命令': 'in a commanding tone',
  '错愕': 'in a startled tone',
  '试探': 'tentatively',
  '虔诚': 'reverently',
  '恭敬': 'respectfully',
  // ── 实漏（2026-11-08 段449/451 现扫：脆生高扬 / 郑重真挚）──
  '脆生': 'in a crisp, bright voice',
  '高扬': 'in a bright, raised voice',
  '郑重': 'in a solemn, earnest tone',
  '真挚': 'sincerely',
}

export function translateTone(cn) {
  const key = String(cn || '').trim()
  if (!key) return ''
  const segs = key.split(/[，,、/｜|]+/).map((s) => s.trim()).filter(Boolean)
  const hits = []
  for (const seg of segs) {
    let hit = TONE_MAP[seg]
    if (!hit) {
      for (const [k, v] of Object.entries(TONE_MAP)) { if (seg.includes(k)) { hit = v; break } }
    }
    if (hit && !hits.includes(hit)) hits.push(hit)
  }
  if (hits.length) return hits.join(', ')
  if (TONE_MAP[key]) return TONE_MAP[key]
  for (const [k, v] of Object.entries(TONE_MAP)) { if (key.includes(k)) return v }
  return ''
}

// 情绪基调（中文 2-6 字）→ 光色/节奏词素：子串命中即用，无匹配不注入（对自由文本零风险）。
// 注：本表是「策展级视觉词素」，自由文本的长尾由编译期现场翻译的 emotion_tone_en 兜底（见
// compileShot 的消费点）——本表只做高精度命中，不追求穷举。
const EMOTION_VISUAL_MAP = [
  ['明快', 'a bright, warm tonal palette with gentle, unhurried pacing'],
  ['温暖', 'a warm, soft tonal palette with gentle pacing'],
  ['欢快', 'a lively, bright tonal palette with buoyant pacing'],
  ['压抑', 'a muted, low-key tonal palette with heavy, restrained pacing'],
  ['紧绷', 'a tense, high-contrast tonal palette with taut pacing'],
  ['紧张', 'a tense tonal palette with taut pacing'],
  ['不安', 'an uneasy, slightly cool tonal palette with hesitant pacing'],
  ['悲伤', 'a somber, desaturated tonal palette with slow pacing'],
  ['克制', 'a restrained tonal palette with measured pacing'],
  ['释然', 'a calm, open tonal palette with relaxed pacing'],
  ['坚定', 'a steady, clear tonal palette with resolute pacing'],
  ['惊恐', 'a cold, sharp tonal palette with abrupt pacing'],
]

export function emotionVisualOf(tone) {
  const t = String(tone || '').trim()
  if (!t) return ''
  for (const [k, v] of EMOTION_VISUAL_MAP) { if (t.includes(k)) return v }
  return ''
}

// ── Skill dialogue-rules §6.2 语气→语速档联动词族（2026-10-18）──────────
// 慢档词（气音/低语/断续/一字一顿/拖长音）→ 台词时长按慢档 ÷3.5 起算与判定；
// 快档词（急促/连珠/拔高/抢话）→ 可按最快档 ÷6。消费方：dialogueTiming（measureDialogueLine），
// 再经它被时长计划、台词回填、doubao 规划与 storyboardContractValidator 的台词校验使用。
// 词族增减只改这里。
export const SLOW_TONE_WORDS = Object.freeze(['气音', '低语', '断续', '一字一顿', '拖长音', '拖长'])
export const FAST_TONE_WORDS = Object.freeze(['急促', '连珠', '拔高', '抢话'])

// 台词语气命中的语速档：'slow' | 'fast' | 'standard'（子串命中即算，与 translateTone 同口径）
export function toneSpeedTier(toneText) {
  const t = String(toneText || '').trim()
  if (!t) return 'standard'
  if (SLOW_TONE_WORDS.some((w) => t.includes(w))) return 'slow'
  if (FAST_TONE_WORDS.some((w) => t.includes(w))) return 'fast'
  return 'standard'
}
