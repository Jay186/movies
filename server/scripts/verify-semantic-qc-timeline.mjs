// 用真实 UI 镜头快照与对应源片回放质检。视觉答复模拟，数据库与网络均不参与。
// node server/scripts/verify-semantic-qc-timeline.mjs <source.json> <源片.mp4> <段ID>
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { randomUUID } from 'node:crypto'
import { parse } from '../../node_modules/@babel/parser/lib/index.js'
import * as timelineApi from '../ai/semanticQcTimeline.js'
import { runFfmpeg } from '../ai/ffmpeg.js'
import { timingSource } from '../../shared/storyboardTiming.js'
import { resolveCharacterVisibility } from '../ai/shotSemantics.js'
import { parseLlmJson } from '../ai/shared.js'

const [snapshot, videoPath, segmentId] = process.argv.slice(2)
assert(snapshot && videoPath && Number(segmentId), '请提供实际分镜快照、对应视频和段 ID')
const absPath = path.resolve(videoPath)
const source = JSON.parse(fs.readFileSync(snapshot, 'utf8').replace(/^\uFEFF/, ''))
const shots = source.shots.filter((shot) => Number(shot.segment_id) === Number(segmentId))
  .sort((a, b) => Number(a.start_time) - Number(b.start_time))
assert(shots.length > 1, '验证需要实际多镜段')

function readModule(relative) {
  const text = fs.readFileSync(new URL(relative, import.meta.url), 'utf8')
  return parse(text, { sourceType: 'module' }).program.body
    .filter((node) => node.type !== 'ImportDeclaration')
    .map((node) => ({ name: node.id?.name, code: text.slice((node.declaration || node).start, node.end) }))
}

const { buildRenderedTimeline, matchRenderedCuts, describeEvidenceFrame, selectEventSamples, legacyActionWindows, frameToRenderedShot, videoDurationFromLog } = timelineApi
const cutSource = readModule('../routes/generate-video.js').find(({ name }) => name === 'checkSegmentCutPoints').code
const cutCheck = vm.runInNewContext(cutSource + '\ncheckSegmentCutPoints', { runFfmpeg, ...timelineApi })
const actual = await cutCheck(absPath, shots)
assert.equal(actual.ok, true, actual.detail)
const ffmpegLog = async (args) => (await runFfmpeg(args).catch((error) => error)).stderr || ''
const duration = videoDurationFromLog(await ffmpegLog(['-hide_banner', '-i', absPath]))
const timeline = buildRenderedTimeline(shots, actual.renderedCuts, duration)
assert(timeline)
const splitIndex = actual.declared.findIndex((cut, i) => Math.abs(actual.renderedCuts[i] - cut) > 0.12)
assert(splitIndex >= 0, '该夹具应包含与声明时间有偏差的切点')
const sampleTime = (actual.declared[splitIndex] + actual.renderedCuts[splitIndex]) / 2
const log = await ffmpegLog(['-hide_banner', '-copyts', '-start_at_zero', '-ss', sampleTime.toFixed(6), '-i', absPath,
  '-map', '0:v:0', '-an', '-vf', 'showinfo', '-frames:v', '1', '-f', 'null', '-'])
const pts = Number(log.match(/pts_time:([-\d.eE+]+)/)?.[1])
const intended = actual.renderedCuts[splitIndex] < actual.declared[splitIndex] ? shots[splitIndex + 1] : shots[splitIndex]
const shifted = intended === shots[splitIndex] ? shots[splitIndex + 1] : shots[splitIndex]
assert.equal(frameToRenderedShot(pts, timeline)?.shot.id, intended.id)
assert.equal(describeEvidenceFrame({ shot: shifted, window: { start: 0, end: duration }, evidence: 'mislabeled event' }, pts, timeline).event, null)
assert.equal(matchRenderedCuts(actual.declared, [...actual.renderedCuts, duration]), null)
assert.equal(matchRenderedCuts(actual.declared, actual.renderedCuts.slice(1)), null)
assert.equal(buildRenderedTimeline(shots, null, duration), null)
assert(selectEventSamples(null, duration).every((sample) => !sample.shot))
assert.equal(buildRenderedTimeline([shots[0]], null, duration)[0].end, duration)
console.log(`[PASS] 实测切点 ${actual.renderedCuts.join('/')} 秒，帧 ${pts} 秒归入 ${intended.shot_number}，歧义降级`)

const first = shots[0]
const legacy = legacyActionWindows(first.action_note, first.duration)
assert(legacy.length > 1, '该夹具应包含多项显式动作阶段')
assert.equal(new Set(legacy.map((event) => event.evidence)).size, legacy.length)
assert.equal(legacyActionWindows(first.action_note_en, first.duration).length, legacy.length)
assert(selectEventSamples(timeline, duration).some((sample) =>
  sample.kind === 'dialogue' && sample.window.start === timeline.find(({ shot }) => shot === sample.shot).start))
const actionNote = legacy[0].evidence
const planned = {
  ...first, actionNote,
  timingPlan: {
    version: 1, source: timingSource({ actionNote }, []), tailHoldSeconds: 0,
    events: [{ id: 'execution', kind: 'action', phase: 'execution', after: [], offsetSeconds: 0,
      durationSeconds: first.duration, reason: 'Regression scenario', visibleEvidence: actionNote }],
  },
}
const plannedSample = selectEventSamples(buildRenderedTimeline([planned], null, first.duration), first.duration)
  .find((sample) => sample.kind === 'action')
assert.equal(plannedSample?.evidence, actionNote)
assert.equal(plannedSample?.specific, true)
console.log('[PASS] 中英动作阶段、镜首台词和结构化可见证据')

const alerts = []
const visibleNames = [...new Set(shots.flatMap((row) => resolveCharacterVisibility(row).visibleNames))]
const videoRefs = visibleNames.map((label) => ({ kind: 'character', label, image: 'stubbed-reference' }))
const generated = path.resolve(import.meta.dirname, '../generated')
fs.mkdirSync(generated, { recursive: true })
const work = fs.mkdtempSync(path.join(generated, 'semantic-qc-verify-'))
let scenario = 'semantic'
let visionCalls = 0
const environment = {
  ...timelineApi, fs, path, randomUUID, serverDir: work, parseLlmJson, resolveCharacterVisibility, runFfmpeg: ffmpegLog,
  getEffectiveLlm: () => ({ configured: true, vision: true }),
  readFrameBuffer: async () => ({ mime: 'image/png', buf: Buffer.from('stubbed reference') }),
  recordAlert: (alert) => alerts.push(alert),
  query: () => visibleNames.map((name) => ({ name, description_en: 'flat 2D dot eyes' })),
  chatCompletion: async (messages) => {
    visionCalls++
    if (scenario === 'semantic') {
      const text = messages[1].content[0].text
      const [, index, eventId] = text.match(/^Frame (\d+).*?\[(legacy-action-\d+)\]/m)
      const issue = { code: 'SEMANTIC_ACTION_NOT_PERFORMED', frame: Number(index), eventId, evidence: 'Test: contradictory visible pose' }
      return JSON.stringify({ ok: false, issues: [issue, { ...issue, eventId: 'unsupported-event' }] })
    }
    if (scenario === 'unaligned') throw new Error('逐镜身份质检不应在切点无法归属时使用视觉判断')
    const name = messages[0].content[0].text.match(/A=([^,]+)/)[1]
    return JSON.stringify({ characters: [{
      name, render: 'realistic_3d', confidence: 'high',
      verdict: scenario === 'contradictory' ? 'same' : 'drift', evidence: 'Test: visible feature differs from reference',
    }] })
  },
}
const moduleCode = readModule('../ai/semanticQc.js').map(({ code }) => code).join('\n')
const qc = vm.runInNewContext(moduleCode + '\n({qcSemanticAfterRender,qcIdentityAfterRender})', environment)
const args = { absPath, shots, renderedCuts: actual.renderedCuts, videoRefs }
try {
  const semantic = await qc.qcSemanticAfterRender(args)
  assert.equal(semantic.alerts, 1, JSON.stringify(semantic))
  const detail = JSON.parse(alerts[0].detail)
  assert(detail.eventId && Number.isFinite(detail.t) && detail.shotNumber === first.shot_number)

  scenario = 'contradictory'
  const contradictory = await qc.qcIdentityAfterRender(args)
  assert.equal(contradictory.identityFail, false)
  assert(contradictory.alerts > 0)
  scenario = 'hard'
  assert.equal((await qc.qcIdentityAfterRender(args)).identityFail, true)

  scenario = 'unaligned'
  const priorCalls = visionCalls
  const unaligned = await qc.qcIdentityAfterRender({ ...args, renderedCuts: null })
  assert(unaligned.skipped && unaligned.degraded)
  assert.equal(visionCalls, priorCalls)
  assert.deepEqual(fs.readdirSync(path.join(work, 'generated', 'semantic-qc')), [])
  console.log('[PASS] 真实帧与模拟视觉答复验证拍点归属、身份分级和临时抽帧清理')
} finally {
  assert.equal(path.dirname(path.resolve(work)), generated)
  fs.rmSync(work, { recursive: true, force: true })
}
