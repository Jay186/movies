// node server/scripts/verify-video-submission-scope.mjs <generated实际快照DB> <episodeId>
// 用真实路由、联表查询与完整库副本验证，队列和付费任务在副本里也禁止实跑。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { pathToFileURL } from 'node:url'
import { parse } from '../../node_modules/@babel/parser/lib/index.js'
import { config } from '../config.js'

const root = path.resolve(import.meta.dirname, '..')
const generated = path.join(root, 'generated')
const inputDb = path.resolve(process.argv[2] || '')
const episodeId = Number(process.argv[3])
assert(inputDb.startsWith(generated + path.sep) && fs.existsSync(inputDb), '须提供 generated 中已有的真实数据快照')
assert(Number.isInteger(episodeId) && episodeId > 0, '须提供快照的剧集 ID')
const work = fs.mkdtempSync(path.join(generated, 'video-submit-scope-'))
const copyPath = path.join(work, 'data.db')
const networkCalls = []
const prohibited = () => { networkCalls.push(true); throw new Error('验证禁止外部请求和付费生成') }
globalThis.fetch = prohibited
let db
try {
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(inputDb + suffix)) fs.copyFileSync(inputDb + suffix, copyPath + suffix)
  }
  process.env.DB_PATH = copyPath
  config.db.path = copyPath
  const { getDB, query, queryOne, execute } = await import('../db.js')
  db = getDB()
  assert.equal(path.resolve(db.name), copyPath)

  const file = path.join(root, 'routes/generate-video.js')
  const source = fs.readFileSync(file, 'utf8')
  const ast = parse(source, { sourceType: 'module' }).program.body
  const scope = { console: { log() {}, warn() {}, error() {} }, Buffer, URL, setTimeout, clearTimeout, process }
  for (const statement of ast.filter((node) => node.type === 'ImportDeclaration')) {
    const specifier = statement.source.value
    const imported = await import(specifier.startsWith('.') ? new URL(specifier, pathToFileURL(file)).href : specifier)
    for (const item of statement.specifiers) {
      scope[item.local.name] = item.type === 'ImportNamespaceSpecifier' ? imported : imported[item.imported?.name || 'default']
    }
  }
  const jobs = [], executors = new Map()
  scope.createVideoJob = (job) => {
    jobs.push(job)
    return { job: { id: 'verified-job', status: 'queued' }, duplicated: false }
  }
  scope.registerVideoJobExecutor = (key, executor) => executors.set(key, executor)
  scope.generateShotVideoV4 = prohibited
  scope.recordQualitySnapshot = () => {}
  const router = vm.runInNewContext(ast.filter((node) => !['ImportDeclaration', 'ExportDefaultDeclaration'].includes(node.type)
      && !(node.type === 'ExportNamedDeclaration' && !node.declaration))
    .map((node) => node.type === 'ExportNamedDeclaration' && node.declaration
      ? source.slice(node.declaration.start, node.declaration.end)
      : source.slice(node.start, node.end)).join('\n') + '\nrouter', scope, { filename: file })
  async function post(route, body) {
    const layer = router.stack.find((entry) => entry.route?.path === route && entry.route.methods.post)
    assert(layer, `找不到原路由 ${route}`)
    let status = 200, result
    const res = { status(value) { status = value; return this }, json(value) { result = JSON.parse(JSON.stringify(value)); return this } }
    await layer.route.stack[0].handle({ body }, res)
    return { status, body: result }
  }

  const rows = query(`SELECT s.* FROM shots s JOIN storyboard_scenes ss ON ss.id=s.storyboard_scene_id
    WHERE ss.episode_id=? AND s.segment_id IS NOT NULL ORDER BY s.start_time,s.id`, [episodeId])
  const segmentRows = Map.groupBy(rows, (row) => row.segment_id)
  const sample = [...segmentRows.values()].find((shots) => shots.length > 1 && !(JSON.parse(shots[0].contract_issues_json || '{}').errors || []).length)
  assert(sample, '快照需要含无硬错段首的真实多镜段')
  const [first, later] = sample
  const segmentId = first.segment_id
  const engine = scope.DEFAULT_VIDEO_ENGINE
  const initialJobCount = queryOne('SELECT count(*) AS n FROM video_jobs').n
  const submit = (shotId = first.id, extra = {}) => post('/video-v4', { shotId, engine, ...extra })
  const precheck = (shotIds = [first.id]) => post('/video-precheck', { shotIds, engine })
  const executeSegment = (extra = {}) => executors.get(engine)({ segment_id: segmentId, engine, params_json: JSON.stringify(extra) }, { updateProgress() {} })
  const pass = (message) => console.log(`[PASS] ${message}`)

  const storedLaterError = (JSON.parse(later.contract_issues_json || '{}').errors || [])[0]
  const issue = storedLaterError || { code: 'VERIFY_LATER_CONTRACT_FAILURE', message: '副本验证后续镜错误定位' }
  execute('UPDATE shots SET contract_issues_json = ? WHERE id = ?', [JSON.stringify({ errors: [issue] }), later.id])
  const rejected = await submit()
  assert.equal(rejected.status, 422, rejected.body?.error)
  assert.equal(rejected.body.shotId, later.id)
  assert.equal(rejected.body.shotNumber, later.shot_number)
  assert.equal(rejected.body.segmentId, segmentId)
  assert(rejected.body.contractIssues.some((error) => error.shotId === later.id && error.code === issue.code))
  const contractPrecheck = await precheck([later.id, first.id])
  assert.equal(contractPrecheck.body.issues.length, 1, '同段多镜只检查一次')
  assert.equal(contractPrecheck.body.issues[0].shotId, later.id)
  const executionRejected = await executeSegment()
  assert.equal(executionRejected.success, false)
  assert.equal(executionRejected.shotId, later.id)
  assert.equal(jobs.length, 0)
  pass('三处段门均拦段内后续镜硬错，真实镜号和ID正确，未建任务')

  // 分别注入独立反例，确保不会被前一项硬错抢先拦截。
  for (const shot of sample) execute('UPDATE shots SET contract_issues_json = ? WHERE id = ?', [JSON.stringify({ errors: [] }), shot.id])
  execute('UPDATE shots SET english_source_fp = ? WHERE id = ?', ['', later.id])
  const stale = await submit()
  assert.equal(stale.status, 422, stale.body?.error)
  assert.equal(stale.body.needEnglishResync, true)
  assert.equal(stale.body.shotId, later.id)
  assert.equal(stale.body.shotNumber, later.shot_number)
  const stalePrecheck = (await precheck()).body.issues[0]
  assert.equal(stalePrecheck.needEnglishResync, true)
  assert.equal(stalePrecheck.shotId, later.id)
  assert.equal((await executeSegment()).needEnglishResync, true)
  assert.equal(jobs.length, 0)
  execute('UPDATE shots SET english_source_fp = ? WHERE id = ?', [later.english_source_fp, later.id])
  pass('后续镜英文过期在建任务前拒绝，恢复目标取自实际后续镜')

  const retryFeedback = '副本验证返工门'
  execute('UPDATE shots SET retry_count = ?, retry_feedback = ? WHERE id = ?', [2, retryFeedback, first.id])
  execute('UPDATE segments SET retry_count = 0, retry_feedback = ? WHERE id = ?', ['', segmentId])
  assert.equal((await submit()).status, 201, '镜级返工记录不挡段提交')
  assert.equal(jobs.length, 1)
  execute('UPDATE segments SET retry_count = ?, retry_feedback = ? WHERE id = ?', [2, retryFeedback, segmentId])
  const blockedRetry = await submit(later.id)
  assert.equal(blockedRetry.status, 409)
  assert.equal(blockedRetry.body.retryGate, true)
  assert.equal(blockedRetry.body.shotId, first.id)
  const retryPrecheck = (await precheck([later.id])).body.issues[0]
  assert.equal(retryPrecheck.needForceRetry, true)
  assert.equal(retryPrecheck.level, 'warn')
  assert.equal(retryPrecheck.shotId, first.id)
  assert.equal((await executeSegment()).retryGate, true)
  assert.equal(jobs.length, 1)
  assert.equal((await submit(later.id, { forceRetry: true })).status, 201)
  assert.equal(jobs.length, 2)
  assert.equal(jobs[1].segmentId, segmentId)
  assert.equal(jobs[1].shotId, later.id, '成功任务保留发起镜头身份供既有轮询')
  assert.equal(jobs[1].params.forceRetry, true)
  pass('段返工门读取段记录，预检提示、提交和执行一致，强制重出能进入建任务边界')

  const invalidDuration = Number(config.storyboard?.durationMax || 15) + 1
  execute('UPDATE shots SET duration = ? WHERE id = ?', [invalidDuration, later.id])
  const invalid = await submit(first.id, { forceRetry: true })
  assert.equal(invalid.status, 422)
  assert.equal(invalid.body.segmentDurationInvalid, true)
  assert.equal((await executeSegment({ forceRetry: true })).segmentDurationInvalid, true)
  assert.equal((await precheck()).body.issues[0].level, 'error')
  assert.equal(jobs.length, 2)
  assert.equal(queryOne('SELECT count(*) AS n FROM video_jobs').n, initialJobCount)
  assert.equal(networkCalls.length, 0)
  pass('超限段时长在建任务前拒绝，强制重出也不能跳过硬门')
  console.log(JSON.stringify({ passed: 4, shots: rows.length, route: 'production', queuedJobStubs: jobs.length, modelCalls: 0, productionWrites: 0 }))
} finally {
  if (db) db.close()
  assert(path.resolve(work).startsWith(generated + path.sep))
  fs.rmSync(work, { recursive: true, force: true })
}
