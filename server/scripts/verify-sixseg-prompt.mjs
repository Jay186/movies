// sixseg 提示词机检回归（零 LLM、零数据库）：
//   node scripts/verify-sixseg-prompt.mjs
// 覆盖 2026-12-27 新增质量门：detailed 词数硬上限 600 / 单镜 130、500 词软提示、
//   单件道具复数措辞告警、切点标记与台词保真的既有硬门。
import assert from 'node:assert/strict'
import { loadOfficialRefGuide, validateSixsegPrompt, SIXSEG_OPENING_PHRASE } from '../ai/sixsegPrompt.js'

const filler = 'The woman stands quiet beside the table and watches the doorway without moving. '
const words = (n) => Array.from({ length: Math.max(1, Math.ceil(n / 12)) }, () => filler.trim()).join(' ').split(/\s+/).slice(0, n).join(' ')
const padTo = (base, target) => {
  const have = base.trim().split(/\s+/).filter(Boolean).length
  return `${base.trim()} ${words(Math.max(0, target - have))}`.trim()
}

function buildPrompt({
  shotBodies,
  dialogues,
  propDef = '<Subject 2> is the wooden table in <Picture 2>, dark wood with worn corners.',
  subject2Kind = 'prop',
} = {}) {
  const subjects = shotBodies.map((_, i) => `[Shot ${i + 1}]`).join(', ')
  const lines = ['subject_definitions:',
    '<Subject 1> is the young woman in <Picture 1>, wearing a grey jacket.',
    propDef,
    '<Audio 1> is the voice-timbre reference for <Subject 1> (S1).',
    '', 'summary:',
    '[reference generation + audio reference] The woman speaks at the table.',
    '', 'retention_analysis:',
    `<Subject 1> (appears in ${subjects}): fully_preserved - face and grey jacket retained.`,
    `<Subject 2> (appears in ${subjects}): fully_preserved - dark wood table retained.`,
    '<Audio 1>: reference - voice timbre of <Subject 1>.',
    '', 'detailed_description:',
    `${SIXSEG_OPENING_PHRASE} A restrained interior drama.`,
  ]
  shotBodies.forEach((body, i) => {
    const head = i === 0 ? '[Shot 1]' : `[Shot ${i + 1}] At ${`00:0${i}.000`},`
    const cut = i === 0 ? '' : ' the camera cuts to'
    lines.push(`${head}${cut} ${body}`)
  })
  shotBodies.forEach((_, i) => {
    if (dialogues[i]) lines.push(`<d>[Chinese] ${dialogues[i]}</d>`)
  })
  lines.push('', 'overall_soundscape:', 'Quiet room tone continues throughout.', '', 'non_diegetic_music:', 'N/A')
  return lines.join('\n')
}

function metaFor(bodyCount) {
  const cutTimes = Array.from({ length: Math.max(0, bodyCount - 1) }, (_, i) => `00:0${i + 1}.000`)
  return {
    dialogues: Array.from({ length: bodyCount }, () => ''),
    subjectTags: ['<Subject 1>', '<Subject 2>'],
    pictureCount: 2,
    audioCount: 1,
    cutTimes,
    charLimit: 20000,
    bindings: {
      subjects: [
        { tag: '<Subject 1>', kind: 'character', pictures: ['<Picture 1>'], appearsIn: Array.from({ length: bodyCount }, (_, i) => `[Shot ${i + 1}]`).join(', ') },
        { tag: '<Subject 2>', kind: 'prop', pictures: ['<Picture 2>'], appearsIn: Array.from({ length: bodyCount }, (_, i) => `[Shot ${i + 1}]`).join(', ') },
      ],
      frameAnchors: [],
    },
  }
}

const run = (name, fn) => {
  try { fn(); console.log(`[ OK ] ${name}`) } catch (e) { console.error(`[FAIL] ${name}: ${e.message}`); process.exitCode = 1 }
}

run('基线短稿：结构通过，仅提示词数低于下限', () => {
  const text = buildPrompt({ shotBodies: ['A medium shot closes on the woman.', 'A close-up shows her face.'], dialogues: ['', ''] })
  const r = validateSixsegPrompt(text, metaFor(2))
  assert.equal(r.ok, true, r.errors.join('；'))
  assert.ok(r.warnings.some((w) => w.includes('低于官方建议下限')), JSON.stringify(r.warnings))
})

run('detailed 超过硬上限 600 词 → 报错', () => {
  const shotBodies = Array.from({ length: 6 }, () => padTo('A medium shot shows the woman.', 108))
  const text = buildPrompt({ shotBodies, dialogues: Array(6).fill('') })
  const r = validateSixsegPrompt(text, metaFor(6))
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.includes('超过硬上限 600')), JSON.stringify(r.errors))
})

run('单镜超过硬上限 130 词 → 报错', () => {
  const shotBodies = [padTo('A medium shot shows the woman.', 140), 'A close-up shows her face.']
  const text = buildPrompt({ shotBodies, dialogues: ['', ''] })
  const r = validateSixsegPrompt(text, metaFor(2))
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.includes('超过单镜硬上限 130')), JSON.stringify(r.errors))
})

run('detailed 500-600 词 → 仅软告警', () => {
  const shotBodies = Array.from({ length: 6 }, () => padTo('A medium shot shows the woman.', 85))
  const text = buildPrompt({ shotBodies, dialogues: Array(6).fill('') })
  const r = validateSixsegPrompt(text, metaFor(6))
  assert.equal(r.ok, true, r.errors.join('；'))
  assert.ok(r.warnings.some((w) => w.includes('超过官方建议上限 500')), JSON.stringify(r.warnings))
})

run('单件道具写成 pair of → 软告警', () => {
  const text = buildPrompt({
    shotBodies: ['A medium shot closes on the woman.', 'A close-up shows her face.'],
    dialogues: ['', ''],
    propDef: '<Subject 2> is the pair of wooden tables in <Picture 2>, dark wood with worn corners.',
  })
  const r = validateSixsegPrompt(text, metaFor(2))
  assert.equal(r.ok, true, r.errors.join('；'))
  assert.ok(r.warnings.some((w) => w.includes('复数/组数措辞')), JSON.stringify(r.warnings))
})

run('retention 缺少合法保留标记 → 报错', () => {
  const text = buildPrompt({
    shotBodies: ['A medium shot closes on the woman.', 'A close-up shows her face.'],
    dialogues: ['', ''],
  }).replace(': fully_preserved - face and grey jacket retained.', ': partial visibility shown, partially_preserved.')
  const r = validateSixsegPrompt(text, metaFor(2))
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.includes('retention_analysis') && e.includes('<Subject 1>')), JSON.stringify(r.errors))
})

run('正文出现 glowing 光效词 → 软告警', () => {
  const text = buildPrompt({
    shotBodies: ['A medium shot shows a glowing lantern above the woman.', 'A close-up shows her face.'],
    dialogues: ['', ''],
  })
  const r = validateSixsegPrompt(text, metaFor(2))
  assert.equal(r.ok, true, r.errors.join('；'))
  assert.ok(r.warnings.some((w) => w.includes('光效词') && w.includes('glowing')), JSON.stringify(r.warnings))
})

run('后镜缺少切点时间 → 报错', () => {
  const text = buildPrompt({ shotBodies: ['A medium shot closes on the woman.', 'A close-up shows her face.'], dialogues: ['', ''] })
    .replace('[Shot 2] At 00:01.000, the camera cuts to', '[Shot 2] the camera cuts to')
  const r = validateSixsegPrompt(text, metaFor(2))
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => /Shot 2|镜头段落数/.test(e)), JSON.stringify(r.errors))
})

run('缺完整无字幕底片声明全称 → 报错', () => {
  const text = buildPrompt({ shotBodies: ['A medium shot closes on the woman.', 'A close-up shows her face.'], dialogues: ['', ''] })
    .replace(SIXSEG_OPENING_PHRASE, 'A restrained interior drama.')
  const r = validateSixsegPrompt(text, metaFor(2))
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.includes('完整无字幕底片声明')), JSON.stringify(r.errors))
})

run('英文双引号内画内汉字（官方 §4.5）放行，不触发 <d> 外中文报错', () => {
  const text = buildPrompt({ shotBodies: ['A red sign reading "营业中" glows beside the woman.', 'A close-up shows her face.'], dialogues: ['', ''] })
  const r = validateSixsegPrompt(text, metaFor(2))
  assert.equal(r.ok, true, r.errors.join('；'))
})

run('双引号与 <d> 之外的未加引号中文 → 仍硬报错', () => {
  const text = buildPrompt({ shotBodies: ['A medium shot closes on  unknown这里有一段中文 the woman.', 'A close-up shows her face.'], dialogues: ['', ''] })
  const r = validateSixsegPrompt(text, metaFor(2))
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.includes('英文双引号画内文字之外')), JSON.stringify(r.errors))
})

run('official ref 指南快照校验仍可读通过', () => {
  const guide = loadOfficialRefGuide()
  assert.ok(guide.includes('Full-Reference Mode Rewrite Output Format Guide'))
})

if (process.exitCode) console.error('sixseg prompt gate verification FAILED')
else console.log('sixseg prompt gate verification passed')
