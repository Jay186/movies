// 前端真实映射/确认载荷/显式核对操作回放；无模型、网络或数据库写入。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { computed, ref, reactive } from 'vue'
import { parse } from '../../node_modules/@babel/parser/lib/index.js'

const root = fileURLToPath(new URL('../../', import.meta.url))
const clone = (value) => JSON.parse(JSON.stringify(value))
function declarations(source, names, scope = {}) {
  const ast = parse(source, { sourceType: 'module' }), out = []
  const visit = (node) => {
    if (!node || typeof node !== 'object') return
    if (node.type === 'FunctionDeclaration' && names.includes(node.id?.name)) { out.push(source.slice(node.start, node.end)); return }
    if (node.type === 'VariableDeclaration') for (const item of node.declarations) if (names.includes(item.id?.name)) out.push(`${node.kind} ${source.slice(item.start, item.end)};`)
    for (const [key, value] of Object.entries(node)) if (!['loc', 'start', 'end'].includes(key)) {
      if (Array.isArray(value)) value.forEach(visit)
      else if (value && typeof value === 'object') visit(value)
    }
  }
  visit(ast.program)
  assert.equal(out.length, names.length, `实际声明缺失：${names.join(',')}`)
  return vm.runInNewContext(`${out.join('\n')}\n({${names.join(',')}})`, scope)
}
const generated = path.join(root, 'server', 'generated')
const files = fs.readdirSync(generated).filter((name) => name.startsWith('current-storyboard-audit-'))
  .map((name) => path.join(generated, name, 'source.json')).filter(fs.existsSync).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)
assert.ok(files.length, '需要真实UI审核快照，不用空镜代替')
const captured = JSON.parse(fs.readFileSync(files[0], 'utf8'))
assert.ok(captured.shots.length)
const storeSource = fs.readFileSync(path.join(root, 'src/stores/project.js'), 'utf8')
const storeHelpers = declarations(storeSource, ['storyboardSemanticArray', 'mapStoryboardScenes', 'toStoryboardPayload', 'storyboardGenerationReadiness'])
const proof = { version: 1, reviewer: 'model', status: 'uncertain', sourceFp: 'source-proof', shotFp: 'shot-proof', issues: [{ message: 'Needs visual review' }] }
const raw = [{ ...captured.scenes[0], segments: captured.segments, shots: captured.shots.map((shot, index) => ({ ...shot,
  semanticReview: index === 0 ? clone(proof) : undefined,
  semanticReviewState: { status: index === 0 ? 'uncertain' : 'not_checked', sourceChecked: false },
})) }]
const mapped = storeHelpers.mapStoryboardScenes(raw)
assert.deepEqual(clone(mapped[0].shots[0].semanticReview), proof)
assert.equal(mapped[0].shots[0].semanticReviewState.status, 'uncertain')
mapped[0].shots[0].description += ' (local edit for payload regression)'
const payload = storeHelpers.toStoryboardPayload(mapped)
assert.deepEqual(clone(payload[0].shots[0].semanticReview), proof)
assert.deepEqual(clone(payload[0].segments[0].shots[0].semanticReview), proof)
assert.equal(payload[0].shots[0].semanticReviewState.status, 'uncertain')
assert.notEqual(payload[0].shots[0].description, captured.shots[0].description)
assert.equal(storeHelpers.storyboardGenerationReadiness({ ready: false, semanticPending: ['A'], englishPending: ['B'] }, mapped).ready, false)
assert.equal(storeHelpers.storyboardGenerationReadiness({ ready: true, semanticPending: [], englishPending: [] }, mapped).ready, true)
assert.equal(storeHelpers.storyboardGenerationReadiness(undefined, mapped).ready, false)
assert.match(storeHelpers.storyboardGenerationReadiness({ ready: false, semanticPending: ['A'], englishPending: ['B'] }, mapped).detail, /内容待核对 1 镜，英文待更新 1 镜/)

const submitted = []
const confirmScope = { api: { saveStoryboard: async (id, body) => { submitted.push({ id, body }); return { success: true } } },
  storyboardScenes: ref(mapped), totalShots: ref(captured.shots.length), currentEpisodeId: ref(captured.episode.id),
  storyboardConfirmed: ref(false), scriptContent: ref(captured.episode.script_content),
  toStoryboardPayload: storeHelpers.toStoryboardPayload, saveStoryboardInfo() {}, toastWarn() {}, toastError() {} }
const confirm = declarations(storeSource, ['confirmStoryboard'], confirmScope)
assert.equal((await confirm.confirmStoryboard()).success, true)
assert.equal(submitted[0].body.storyboard_confirmed, true)
assert.deepEqual(clone(submitted[0].body.storyboardScenes[0].shots[0].semanticReview), proof)
assert.equal(submitted[0].body.storyboardScenes[0].shots[0].semanticReviewState.status, 'uncertain', '人工确认提交不能伪造前端pass状态')

const viewSource = fs.readFileSync(path.join(root, 'src/views/StoryboardView.vue'), 'utf8')
const viewScript = viewSource.match(/<script setup>([\s\S]*?)<\/script>/)[1]
// 旧稿即使已确认且全锁镜，既有入口仍提交免费人工确认，不绕去收费模型。
const oldConfirmed = storeHelpers.mapStoryboardScenes(raw)
for (const shot of oldConfirmed[0].shots) {
  shot.locked = true; shot.semanticReview = undefined
  shot.semanticReviewState = { status: 'not_checked', sourceChecked: false }
}
confirmScope.storyboardScenes.value = oldConfirmed
confirmScope.storyboardConfirmed.value = true
const navigation = []
const next = declarations(viewScript, ['goNext'], { store: { confirmStoryboard: confirm.confirmStoryboard }, router: { push: async (value) => { navigation.push(value) } } })
await next.goNext()
assert.equal(submitted.length, 2)
assert.equal(submitted[1].body.storyboard_confirmed, true)
assert.equal(submitted[1].body.storyboardScenes[0].shots[0].locked, true)
assert.equal(submitted[1].body.storyboardScenes[0].shots[0].semanticReviewState.status, 'not_checked')
assert.deepEqual(navigation, ['/video'])
const nextButton = viewSource.match(/<button\b[^>]*@click="goNext"[^>]*>/)[0]
const disabled = nextButton.match(/:disabled="([^"]+)"/)[1]
assert.equal(vm.runInNewContext(disabled, { store: { aiLoading: false, storyboardConfirmed: true, totalShots: captured.shots.length }, semanticReviewing: false }), false)
assert.doesNotMatch(nextButton, /v-if=|locked|storyboardConfirmed/)
const viewStore = reactive({ currentEpisodeId: captured.episode.id, aiLoading: false, totalShots: 6,
  storyboardScenes: [{ shots: [
    { semanticReviewState: { status: 'pass', sourceChecked: true } },
    { semanticReviewState: { status: 'pass', sourceChecked: false } },
    { semanticReviewState: { status: 'uncertain', sourceChecked: true } },
    { semanticReviewState: { status: 'clear-conflict', sourceChecked: true } },
    { semanticReviewState: { status: 'not_checked', sourceChecked: false } }, {},
  ] }] })
const toasts = []
let calls = 0, reloads = 0, scans = 0
const uiApi = { reviewStoryboardContent: async () => { calls++; return { success: true, reviewed: 6, total: 6, passed: 1, pending: 5, issues: [{ shotNumber: 'A', message: 'Current conflict' }] } } }
viewStore.loadEpisode = async (id) => { assert.equal(id, captured.episode.id); reloads++; return { success: true } }
const view = declarations(viewScript, ['semanticReviewing', 'semanticReviewIssues', 'semanticStatus', 'semanticReviewSummary', 'semanticPendingShots', 'reviewStoryboardContent'],
  { ref, computed, store: viewStore, api: uiApi, runContractScan: async () => { scans++ },
    toastInfo: (...args) => toasts.push(['info', ...args]), toastWarn: (...args) => toasts.push(['warn', ...args]), toastError: (...args) => toasts.push(['error', ...args]) })
assert.equal(calls, 0, '读取/装载UI不能自动调用收费核对')
assert.equal(view.semanticReviewSummary.value.passed, 1)
assert.equal(view.semanticReviewSummary.value.unchecked, 2)
assert.equal(view.semanticReviewSummary.value.pending, 3)
assert.equal(view.semanticPendingShots.value.length, 5)
const pending = view.reviewStoryboardContent()
await view.reviewStoryboardContent()
await pending
assert.equal(calls, 1, '同一核对运行中重复点击不能重复请求')
assert.equal(reloads, 1); assert.equal(scans, 1)
assert.equal(view.semanticReviewing.value, false)
assert.ok(toasts.some((item) => item[0] === 'warn' && item[1].includes('待复核')))
uiApi.reviewStoryboardContent = async () => { throw new Error('simulated failure') }
await view.reviewStoryboardContent()
assert.equal(view.semanticReviewing.value, false)
assert.ok(toasts.some((item) => item[0] === 'error' && item[2].detail === 'simulated failure'))
uiApi.reviewStoryboardContent = async () => { viewStore.currentEpisodeId = 'different-episode'; return { success: true } }
await view.reviewStoryboardContent()
assert.equal(reloads, 1, '切集后旧核对响应不能加载错误目标或污染当前集')
assert.equal(view.semanticReviewing.value, false)

const apiSource = fs.readFileSync(path.join(root, 'src/services/api.js'), 'utf8')
const apiAst = parse(apiSource, { sourceType: 'module' })
const apiNode = apiAst.program.body.find((node) => node.type === 'ExportNamedDeclaration' && node.declaration?.declarations?.some((item) => item.id.name === 'api'))
const reviewProperty = apiNode.declaration.declarations[0].init.properties.find((property) => property.key.name === 'reviewStoryboardContent')
const transportCalls = []
const transport = vm.runInNewContext(`({${apiSource.slice(reviewProperty.start, reviewProperty.end)}})`, {
  request: (url, options) => transportCalls.push({ url, options }), LLM_LONG_TIMEOUT_MS: 1,
})
transport.reviewStoryboardContent(captured.episode.id)
assert.equal(transportCalls[0].url, `/episodes/${captured.episode.id}/storyboard/semantic-review`)
assert.equal(transportCalls[0].options.method, 'POST')
assert.deepEqual(clone(transportCalls[0].options.body), {})
assert.equal((viewScript.match(/api\.reviewStoryboardContent\(/g) || []).length, 1)
assert.match(viewSource, /@click="reviewStoryboardContent"/)
assert.match(viewSource, /我已核对，确认分镜并进入短片创作/)
assert.match(viewSource, /结构检查/)
console.log(JSON.stringify({ realUiRows: captured.shots.length, proofMappingAndSave: 'PASS', humanConfirmPayload: 'PASS',
  currentSourceRequired: 'PASS', explicitOnlyReview: 'PASS', duplicateClickGuard: 'PASS', failureToast: 'PASS', episodeRaceGuard: 'PASS',
  readinessMessage: 'PASS', actualApiTransport: 'PASS', confirmedLockedHumanReview: 'PASS', modelCalls: 0, databaseWrites: 0 }))
