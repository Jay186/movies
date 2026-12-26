// 从真实 UI 进度快照取样；后端 SQL 只在完整 WAL/SHM 副本执行，前端跑原函数，禁止收费调用。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import Database from 'better-sqlite3'
import { parse } from '../../node_modules/@babel/parser/lib/index.js'
import { parse as parseVue, compileTemplate } from '../../node_modules/@vue/compiler-sfc/dist/compiler-sfc.esm-browser.js'
import { config } from '../config.js'
import { labelOfPhase } from '../ai/progressPhases.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const generated = path.join(root, 'generated')
const sourceDb = new Database(config.db.path, { readonly: true })
const sample = sourceDb.prepare('SELECT * FROM progress_snapshots ORDER BY updated_at DESC LIMIT 1').get()
assert(sample, '必须有真实 UI 产出的进度快照')
const episode = sourceDb.prepare('SELECT * FROM episodes WHERE id=?').get(sample.episode_id)
const assets = Object.fromEntries(['characters', 'scenes', 'props'].map((table) => [table,
  sourceDb.prepare(`SELECT * FROM ${table} WHERE episode_id=?`).all(episode.id)]))
sourceDb.close()
const work = fs.mkdtempSync(path.join(generated, 'progress-verify-'))
assert(work.startsWith(generated + path.sep))
for (const suffix of ['', '-wal', '-shm']) if (fs.existsSync(config.db.path + suffix)) {
  fs.copyFileSync(config.db.path + suffix, path.join(work, 'data.db') + suffix)
}
const db = new Database(path.join(work, 'data.db'))
const quiet = { log() {}, warn() {}, error() {} }
const read = (relative) => {
  const source = fs.readFileSync(path.resolve(root, relative), 'utf8')
  return { source, ast: parse(source, { sourceType: 'module' }) }
}
function find(node, test) {
  if (!node || typeof node !== 'object') return null
  if (test(node)) return node
  for (const value of Object.values(node)) for (const child of Array.isArray(value) ? value : [value]) {
    const result = find(child, test); if (result) return result
  }
  return null
}
const progress = read('ai/progressBus.js')
const progressCode = progress.ast.program.body.filter((node) => node.type !== 'ImportDeclaration')
  .map((node) => progress.source.slice(node.declaration?.start ?? node.start, node.end)).join('\n')
const loadProgress = () => vm.runInNewContext(`${progressCode}\n;({getProgress,reportProgress,makeReporter})`, {
  config, labelOfPhase, console: quiet,
  query: (sql, values = []) => db.prepare(sql).all(...values),
  execute: (sql, values = []) => db.prepare(sql).run(...values),
})
const actual = JSON.parse(sample.payload)
function seed(values) {
  db.prepare('DELETE FROM progress_snapshots').run()
  values.forEach(([task, payload]) => db.prepare('INSERT INTO progress_snapshots VALUES(?,?,?,?)')
    .run(sample.episode_id, task, JSON.stringify(payload), payload.updatedAt))
}
try {
  const now = Date.now()
  seed([['recent', { ...actual, done: false, updatedAt: now - 1 }],
    ['old', { ...actual, done: false, updatedAt: now - config.progress.staleActiveMs - 1 }],
    ['finished', { ...actual, done: true, interrupted: false, finishedAt: now - 1, updatedAt: now - 1 }]])
  let backend = loadProgress()
  for (const task of ['recent', 'old']) {
    const restored = backend.getProgress(sample.episode_id, task)
    assert.equal(restored.active, false)
    assert.equal(restored.interrupted, true)
    assert.equal(restored.phaseLabel, '已中断')
    assert.equal(JSON.parse(db.prepare('SELECT payload FROM progress_snapshots WHERE task=?').get(task).payload).interrupted, true,
      '中断判定必须同笔保存，下一次重启不能复活旧任务')
  }
  assert(!backend.getProgress(sample.episode_id, 'finished').interrupted)
  backend = loadProgress()
  assert.equal(backend.getProgress(sample.episode_id, 'recent').active, false)
  backend.reportProgress(episode.id, 'failed-plan', { phase: 'done', done: 1, total: 1, finished: true, failed: true,
    message: '分镜生成失败：拍点 3 有主要动作，但缺少 actionIntent.subject/action' })
  const failedProgress = backend.getProgress(episode.id, 'failed-plan')
  assert.equal(failedProgress.active, false)
  assert.equal(failedProgress.failed, true)
  assert.equal(failedProgress.phaseLabel, '失败')
  assert.match(failedProgress.message, /actionIntent\.subject\/action/)
  backend.reportProgress(episode.id, 'failed-plan', { phase: 'start', done: 0, total: 0, restart: true, message: '重试中' })
  assert.equal(backend.getProgress(episode.id, 'failed-plan').failed, undefined, '新一轮必须清除旧失败标记')
  const routes = read('routes/generate-script.js')
  assert.match(routes.source, /failed: !ok/)
  const starting = find(routes.ast, (node) => node.type === 'CallExpression' && node.callee?.name === 'reportProgress'
    && routes.source.slice(node.start, node.end).includes('runId:'))
  assert(starting, '真实 POST 入口必须登记本次运行标识')
  const runId = randomUUID()
  vm.runInNewContext(routes.source.slice(starting.start, starting.end), {
    episodeId: episode.id, runId, reportProgress: backend.reportProgress, SB_TASK: { GENERATE: 'recent' }, PHASE: { START: 'start' },
  })
  assert.equal(backend.getProgress(episode.id, 'recent').active, true)
  assert(!backend.getProgress(episode.id, 'recent').interrupted)
  backend.makeReporter(episode.id, 'recent')({ phase: 'scenes', done: 0, total: 1 })
  assert.equal(backend.getProgress(episode.id, 'recent').runId, runId)

  // 前端实际 request + API 转发 + store 的完整中断分支，模拟后端返回上述快照。
  const service = read('../src/services/api.js')
  const requestNode = find(service.ast, (node) => node.type === 'FunctionDeclaration' && node.id?.name === 'request')
  const apiNode = find(service.ast, (node) => node.type === 'VariableDeclarator' && node.id?.name === 'api').init
  const apiProps = ['generateStoryboard', 'getStoryboardProgress'].map((name) => {
    const prop = apiNode.properties.find((item) => item.key?.name === name)
    return `${name}: ${service.source.slice(prop.value.start, prop.value.end)}`
  }).join(',')
  const store = read('../src/stores/project.js')
  const names = ['extractStoryboard', 'startSbProgressPolling', 'stopSbProgressPolling', 'settleSbProgress', 'clearSbProgressAfter']
  const funcs = names.map((name) => {
    const node = find(store.ast, (node) => node.type === 'FunctionDeclaration' && node.id?.name === name)
    assert(node); return store.source.slice(node.start, node.end)
  }).join('\n')
  let progressReply = { ...actual, runId: 'prior-run', active: false, interrupted: true }
  let postRunId, postSignal
  const errors = [], intervals = new Set(), timers = new Set()
  const ref = (value) => ({ value })
  const refs = { currentEpisodeId: ref(episode.id), scriptContent: ref(episode.script_content),
    characters: ref(assets.characters), assetScenes: ref(assets.scenes), props: ref(assets.props),
    aiLoading: ref(false), aiStatus: ref(''), aiProgressMessage: ref(''), sbProgress: ref(null) }
  const forbidden = () => { throw new Error('中断分支禁止落库或收费调用') }
  const context = vm.createContext({ ...refs, console: quiet, crypto: { randomUUID }, AbortController,
    localStorage: { getItem: () => null }, window: { dispatchEvent() {} },
    BATCH_GEN: { STORYBOARD_PROGRESS_POLL_MS: 1, PROGRESS_CLEAR_AFTER_MS: 1 },
    BASE: '/api', DEFAULT_TIMEOUT_MS: 60000, LLM_LONG_TIMEOUT_MS: 1500000, POLL_TIMEOUT_MS: 5000,
    setTimeout: (fn) => { timers.add(fn); return fn }, clearTimeout: (fn) => timers.delete(fn),
    setInterval: (fn) => { intervals.add(fn); return fn }, clearInterval: (fn) => intervals.delete(fn),
    handleAiProgress() {}, toastWarn: forbidden, confirmDialog: async () => true,
    toastError: (...args) => errors.push(args), loadAlerts() {}, saveStoryboardInfo: forbidden,
    loadEpisode: forbidden, toastSuccess: forbidden,
    fetch: async (url, options) => {
      if (url.includes('storyboard-progress')) return { ok: true, text: async () => JSON.stringify(progressReply) }
      assert.equal(url, '/api/generate/storyboard')
      postRunId = JSON.parse(options.body).runId; postSignal = options.signal
      return new Promise((resolve, reject) => {
        const abort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        if (options.signal.aborted) abort(); else options.signal.addEventListener('abort', abort, { once: true })
      })
    },
  })
  const front = vm.runInContext(`let sbRequestRun=null, sbProgressTimer=null, sbPollGeneration=0, sbTickInFlight=false, sbClearToken=0;
    ${service.source.slice(requestNode.start, requestNode.end)}
    const api={${apiProps}};
    ${funcs}
    ({extractStoryboard, run:()=>sbRequestRun})`, context)
  const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve() }
  for (let retry = 0; retry < 2; retry++) {
    const pending = front.extractStoryboard()
    await flush()
    assert(refs.aiLoading.value && !postSignal.aborted, '旧中断快照不能取消新请求')
    assert.equal(intervals.size, 1, '轮询必须继续等待本次运行登记')
    const newRunId = postRunId
    progressReply = { ...actual, active: true, runId: newRunId }
    await [...intervals][0]()
    assert(!postSignal.aborted && refs.sbProgress.value.active)
    progressReply = { ...progressReply, active: false, interrupted: true, message: '服务重启，任务已中断' }
    await [...intervals][0]()
    const result = await pending
    assert(result.interrupted)
    assert.equal(refs.aiLoading.value, false)
    assert.equal(refs.sbProgress.value.active, false)
    assert.equal(intervals.size, 0)
    assert.equal(front.run(), null)
    assert(errors.at(-1)[0].includes('已中断'))
  }
  // 使用真实 Vue 模板编译，确认中断图标条件链与重载显示分支可用。
  for (const relative of ['../src/components/SbProgressBar.vue', '../src/views/StoryboardView.vue']) {
    const file = path.resolve(root, relative)
    const { descriptor } = parseVue(fs.readFileSync(file, 'utf8'))
    const result = compileTemplate({ source: descriptor.template.content, filename: file, id: 'progress-check' })
    assert.equal(result.errors.length, 0)
  }
  assert.match(fs.readFileSync(path.resolve(root, '../src/components/SbProgressBar.vue'), 'utf8'), /v-else-if="failed"/)
  console.log(JSON.stringify({ realUiSnapshots: 1, recentAndOldRestart: 'PASS', persistedInterruption: 'PASS',
    newRunClearsInterruption: 'PASS', actualPostRunId: 'PASS', actualApiAbort: 'PASS',
    oldSnapshotDoesNotCancelNewRun: 'PASS', interruptedUiCanRetry: 'PASS', failedStateIsVisible: 'PASS',
    newRunClearsFailure: 'PASS', vueTemplates: 'PASS', paidCalls: 0, productionWrites: 0 }))
} finally {
  db.close()
  fs.rmSync(work, { recursive: true })
}
