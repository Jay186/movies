// 画风 11 槽位的中文→英文翻译器（2026-10-19）。
// 与 stylePromptEn.js 同型：保存槽位后由 routes/styles.js 火忘式调用，结果缓存进
// style_presets.slots_en_json；出片编译只读缓存，不在编译期调 LLM（确定性 + 零额外调用）。
//
// 输出形态：{ seg8: [9 行英文], seg9: [3~5 行英文] }，行数必须与中文输入一一对应——
// 行数对不上 = 模型漏行/加行，整块拒收（漏一行段 8 就不成立，与 validateStyleSlots 同纪律）。

import { chatCompletion } from './doubao.js'
import { CJK_DIRTY_RE } from './shared.js'
import { config } from '../config.js'

const MAX_LINE_WORDS = 24

function sanitizeLine(raw) {
  let s = String(raw ?? '').trim()
  s = s.replace(/[‘’]/g, "'").replace(/[“”"]/g, '')
  s = s.replace(/\s+/g, ' ').replace(/[。.]+$/, '').trim()
  return s
}

function validateEnLines(lines, expectCount, tag) {
  if (!Array.isArray(lines)) return `${tag} 不是数组`
  if (lines.length !== expectCount) return `${tag} 行数 ${lines.length} ≠ 中文 ${expectCount} 行`
  for (const raw of lines) {
    const s = sanitizeLine(raw)
    if (!s) return `${tag} 有空行`
    if (CJK_DIRTY_RE.test(s)) return `${tag} 含中日韩字符：「${s.slice(0, 20)}…」`
    // 方括号合法（区间语法 [1:2, 1:4] / [28mm, 50mm] 必须保留）；引号/标签/花括号仍禁。
    if (/["`<>{}]/.test(s)) return `${tag} 含引号/标签/代码符号：「${s.slice(0, 20)}…」`
    const words = s.split(/\s+/).filter(Boolean).length
    if (words > MAX_LINE_WORDS) return `${tag} 有一行 ${words} 词，超过 ${MAX_LINE_WORDS} 词上限`
  }
  return ''
}

const SYSTEM_PROMPT = `你是影视 AI 生成管线的「画风参数翻译器」。输入是中文画风参数块（段8 画风锁定 9 行 + 段9 表演与动作若干行），译成英文喂给视频生成模型。

硬性要求：
1. 只输出 JSON：{"seg8": [...], "seg9": [...]}，行数与输入一一对应，不多不少。
2. 每行是逗号分隔的英文参数短语（光比/色温/焦段/帧率/材质/禁项），单行不超过 24 词。
3. 忠实保留全部参数与数值区间：区间保留 [min, max] 写法（如 [1:6, 1:10]、[21mm, 28mm]），不新增、不遗漏。
4. 禁项行译成 "no X, no Y" 短语罗列。
5. 不得出现任何中日韩字符、引号、markdown。`

// slots：normalizeStyleSlots 的产物（{ imaging, ..., motion: [...] }）。
// 返回 { ok, en: { seg8, seg9 }, reason }。
export async function translateStyleSlots(slots, { model } = {}) {
  const seg8Keys = ['imaging', 'physique', 'tone', 'color', 'atmosphere', 'optics', 'material', 'effects', 'ban']
  const seg8 = seg8Keys.map((k) => String(slots?.[k] || '').trim())
  const seg9 = (Array.isArray(slots?.motion) ? slots.motion : []).map((s) => String(s || '').trim()).filter(Boolean)
  if (seg8.some((s) => !s) || seg9.length < 3) return { ok: false, en: null, reason: '槽位不完整（段8 未满 9 行或段9 不足 3 行）' }

  const user = `段8（画风锁定，9 行）：\n${seg8.map((s, i) => `${i + 1}. ${s}`).join('\n')}\n\n段9（表演与动作，${seg9.length} 行）：\n${seg9.map((s, i) => `${i + 1}. ${s}`).join('\n')}`

  let lastReason = ''
  for (let attempt = 1; attempt <= 2; attempt++) {
    let raw = ''
    try {
      const msgs = [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: user },
      ]
      if (attempt === 2 && lastReason) {
        msgs.push({ role: 'user', content: `上一次输出不合格（${lastReason}）。只输出 JSON，行数与输入一一对应，无中日韩字符、无引号。` })
      }
      raw = await chatCompletion(msgs, {
        ...(model ? { model } : {}),
        temperature: 0.2,
        maxTokens: 1200,
        timeoutMs: config.timeouts.llm.translate,
        disableThinking: true,
        usageContext: { task: 'style-slots-en' },
      })
    } catch (e) {
      lastReason = `调用失败：${e.message}`
      continue
    }
    let parsed = null
    try {
      const cleaned = String(raw || '').trim().replace(/^```[a-zA-Z]*\s*/, '').replace(/\s*```$/, '')
      parsed = JSON.parse(cleaned)
    } catch {
      lastReason = '输出不是合法 JSON'
      continue
    }
    const en = {
      seg8: (parsed.seg8 || []).map(sanitizeLine),
      seg9: (parsed.seg9 || []).map(sanitizeLine),
    }
    const err = validateEnLines(en.seg8, 9, 'seg8') || validateEnLines(en.seg9, seg9.length, 'seg9')
    if (!err) return { ok: true, en, reason: '' }
    lastReason = err
  }
  return { ok: false, en: null, reason: lastReason || '未知原因' }
}
