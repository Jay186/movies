// 真实库副本核对 H3 编译和提交 JSON。所有上传/提交 HTTP 在本进程模拟。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

const generated = path.resolve(import.meta.dirname, '../generated') + path.sep
const dbPath = path.resolve(process.env.DB_PATH || '')
assert(process.env.DB_PATH && dbPath.startsWith(generated) && fs.existsSync(dbPath), 'DB_PATH 必须是 generated 下的完整数据库副本')
const uploadByContent = new Map()
const uploadedByName = new Map()
const submits = []
const digest = (buffer) => createHash('sha256').update(buffer).digest('hex')
globalThis.fetch = async (input, options) => {
  const url = new URL(input)
  if (url.pathname === '/openapi/v2/media/upload/binary') {
    const file = options.body.get('file')
    const hash = digest(Buffer.from(await file.arrayBuffer()))
    const key = file.name + ':' + hash
    const fileName = 'verified/' + file.name + '-' + hash.slice(0, 10)
    uploadByContent.set(key, fileName)
    uploadedByName.set(fileName, { filename: file.name, hash })
    return Response.json({ code: 0, data: { fileName } })
  }
  if (url.pathname.startsWith('/openapi/v2/run/') || url.pathname === '/task/openapi/create') {
    submits.push(JSON.parse(options.body).nodeInfoList)
    return Response.json({ errorMessage: 'LOCAL_VERIFY_STOP', msg: 'LOCAL_VERIFY_STOP' })
  }
  throw new Error('验证禁止外部请求')
}

await import('../engines/index.js')
const { listEnginePacks } = await import('../ai/videoEngines.js')
const { query, queryOne, execute } = await import('../db.js')
const { compileSegmentCard, loadSegment } = await import('../ai/compileSegment.js')
const { createRefCollector, loadStyleAndAssetRows } = await import('../ai/compileShot.js')
const { withReadOnlyCompile } = await import('../ai/alerts.js')
const { generateShotVideoV4 } = await import('../ai/v4Video.js')
const { uploadsDir, uploadsRelative } = await import('../paths.js')
const { default: episodes } = await import('../routes/episodes.js')
const { DEFAULT_VIDEO_ENGINE } = await import('../ai/videoEngines.js')
const previewHandler = episodes.stack.find((item) => item.route?.path === '/:id/shots/:shotId/video-prompt').route.stack[0].handle

const segmentIds = process.argv.slice(2).map(Number)
assert(segmentIds.length && segmentIds.every(Number.isInteger), '请传需要核对的真实段 ID')
const cases = segmentIds.map(loadSegment)
assert(cases.every((item) => item?.shots?.length), '指定段没有真实分镜')
const compile = (data, engine) => withReadOnlyCompile(() => compileSegmentCard({ ...data, engine, params: { readOnly: true } }))
const report = []
let actualPairs = 0, actualProps = 0
let previews = 0
for (const data of cases) {
  for (const pack of listEnginePacks()) {
    const compiled = await compile(data, pack.engine)
    const prompt = compiled.effectivePrompt
    const subjects = prompt.split('subject_definitions:')[1].split('summary:')[0]
    const pictureRefs = compiled.refs.filter((ref) => ref.image)
    const pictureOf = (ref) => '<Picture ' + (pictureRefs.indexOf(ref) + 1) + '>'
    if (pack.engine === DEFAULT_VIDEO_ENGINE) {
      execute('UPDATE segments SET compiled_prompt = ? WHERE id = ?', ['Explicit old snapshot', data.segment.id])
      const beforeView = queryOne('SELECT total_changes() AS n').n
      for (const shot of data.shots) {
        let status = 200
        let body
        await previewHandler({ params: { id: String(data.segment.episode_id), shotId: String(shot.id) } }, {
          status(code) { status = code; return this },
          json(value) { body = value; return this },
        })
        assert.equal(status, 200)
        assert.equal(body.error, '')
        assert.equal(body.englishSource, 'current')
        assert.equal(body.stale, false)
        assert.equal(body.english, prompt, '当前查看必须与默认引擎正式段编译逐字相符')
        assert.match(body.chinese, /only guides the view of that same environment/)
        previews++
      }
      assert.equal(queryOne('SELECT total_changes() AS n').n, beforeView, '写入旧快照后，查看路由必须完全只读')
    }
    for (const master of compiled.refs.filter((ref) => ref.slotRole === 'scene-master')) {
      const grid = compiled.refs.find((ref) => ref.slotRole === 'scene-grid' && ref.assetId === master.assetId)
      if (!grid) continue
      actualPairs++
      const line = subjects.split('\n').find((value) => value.includes(pictureOf(master)))
      assert(line?.includes('fixed geometry, layout, and appearance'), '母版必须定义同场景固定空间')
      assert(line.includes(pictureOf(grid) + ' only guides the view'), '两张实际参考应关联到同一个主体')
      assert.equal(subjects.split('\n').filter((value) => value.includes(pictureOf(grid))).length, 1)
      const gridIndex = compiled.refs.indexOf(grid) + 1
      assert(!prompt.includes('<Subject ' + gridIndex + '>'), '补充机位图不得成为另一个场景主体')
    }
    for (const prop of pictureRefs.filter((ref) => ref.kind === 'prop')) {
      actualProps++
      const line = subjects.split('\n').find((value) => value.includes(pictureOf(prop)))
      assert(line?.includes('defines its shape, color, and material only'), '道具图只控制该道具的外观')
      assert(line.includes("Each shot directs its location, state, and use."), '道具的位置状态由镜头负责')
      assert(prompt.includes('A matching object in the scene is the same instance.'))
    }
    if (!pictureRefs.some((ref) => ref.slotRole === 'scene-master') || !pictureRefs.some((ref) => ref.slotRole === 'scene-grid')) continue
    // 走上传函数读取本地文件和真实 multipart，再核对三种工作流提交的图槽实际文件名。
    const before = submits.length
    const result = await generateShotVideoV4({ engine: pack.engine, shotId: 'seg-' + data.segment.id,
      duration: compiled.normalizedDuration, prompt, refs: compiled.refs, audioRefs: compiled.audioList })
    assert.equal(result.error, 'LOCAL_VERIFY_STOP', '验证只运行到供应商请求构造')
    assert.equal(submits.length, before + 1)
    const payload = submits.at(-1)
    const mapped = (key) => {
      const expected = pack.nodeMap[key]
      return payload.find((value) => value.nodeId === String(expected.nodeId) && value.fieldName === expected.fieldName)?.fieldValue
    }
    assert.equal(mapped('prompt'), prompt.trim(), '真实提交提示词必须逐字匹配编译结果')
    for (const [index, ref] of pictureRefs.entries()) {
      const abs = path.resolve(uploadsDir, uploadsRelative(ref.image))
      assert(abs.startsWith(uploadsDir + path.sep) && fs.existsSync(abs))
      const key = path.basename(abs) + ':' + digest(fs.readFileSync(abs))
      const fileName = mapped('image' + index)
      assert.equal(fileName, uploadByContent.get(key), '真实图片内容及 provider 文件名必须落在提示词对应图槽')
      assert.equal(uploadedByName.get(fileName).filename, path.basename(abs))
    }
    report.push({ segment: data.segment.id, engine: pack.engine, submittedPictureCount: pictureRefs.length })
  }
}
assert(actualPairs > 0 && actualProps > 0, '真实样本必须覆盖同场景双图与独立道具图')
assert(report.length >= listEnginePacks().length, '至少一个实际段应走到三个工作流的真实请求构造')

const sample = cases.find(({ shots }) => shots.some((shot) => JSON.parse(shot.prop_assets || '[]').length))
assert(sample, '需要包含道具的真实分镜')
const context = loadStyleAndAssetRows(sample.segment.episode_id)
const sceneShot = sample.shots.find((shot) => JSON.parse(shot.scene_assets || '[]').some((name) => context.sceneRows.some((row) =>
  row.title === name && row.image_url && row.grid_image_url)))
assert(sceneShot, '需要具有母版和九宫格的场景')
const collect = (ctx = context, maxVideoRefs = 9) => {
  const collector = createRefCollector({ episodeId: sample.segment.episode_id, ctx, scopeLabel: '段', maxVideoRefs, reportAlerts: false, segmentProps: true })
  collector.collectShot(sceneShot, sceneShot.id)
  collector.normalizeLayout()
  collector.trimToMax()
  return collector
}
const initial = collect()
const grid = initial.refs.find((ref) => ref.slotRole === 'scene-grid')
assert(grid, '真实九宫格必须有效')
const cap = initial.refs.filter((ref) => ref.image).length - 1
const trimmed = collect(context, cap)
assert(!trimmed.droppedByTrim.length, '略去补充图无需牺牲业务参考')
assert(trimmed.refs.some((ref) => ref.slotRole === 'scene-master' && ref.assetId === grid.assetId))
assert(!trimmed.refs.some((ref) => ref.slotRole === 'scene-grid' && ref.assetId === grid.assetId))
const gridOnly = collect({ ...context, sceneRows: context.sceneRows.map((row) => row.id === grid.assetId ? { ...row, image_url: '' } : row) }, cap)
assert(gridOnly.refs.some((ref) => ref.slotRole === 'scene-grid' && ref.assetId === grid.assetId), '仅有九宫格时必须保留唯一场景图')

const propShot = sample.shots.find((shot) => JSON.parse(shot.prop_assets || '[]').length)
const name = JSON.parse(propShot.prop_assets)[0]
const prop = context.propRows.find((row) => row.name === name && row.image_url)
assert(prop, '真实样本必须包含有母图的道具')
const testStates = [
  { key: 'verify-local-open', desc: 'Fully open for the first beat', shotId: sample.shots[0].id },
  { key: 'verify-local-closed', desc: 'Firmly closed for the second beat', shotId: sample.shots[1].id },
]
for (const [index, state] of testStates.entries()) {
  execute(`INSERT OR REPLACE INTO asset_states (asset_type,asset_key,state_key,description_en,image_url) VALUES ('prop',?,?,?,?)`,
    [name, state.key, state.desc, index ? grid.image : context.sceneRows.find((row) => row.id === grid.assetId).image_url])
}
const stateShots = sample.shots.map((shot) => {
  const state = testStates.find((entry) => entry.shotId === shot.id)
  return state ? { ...shot, prop_assets: JSON.stringify([name]), prop_ids_json: JSON.stringify([prop.id]), asset_states_json: JSON.stringify({ prop: { [name]: state.key } }) } : shot
})
const stateResult = await compile({ ...sample, shots: stateShots }, listEnginePacks()[0].engine)
assert.deepEqual(stateResult.refs.filter((ref) => ref.kind === 'prop' && ref.assetId === prop.id).map((ref) => ref.image), [prop.image_url])
const detailed = stateResult.effectivePrompt.split('detailed_description:')[1].split('overall_soundscape:')[0]
const first = detailed.indexOf('[Shot 1] A ')
const second = detailed.indexOf('[Shot 2] At ')
const third = detailed.indexOf('[Shot 3] At ')
assert(first >= 0 && second > first)
const firstBody = detailed.slice(first, second)
const secondBody = detailed.slice(second, third > second ? third : undefined)
assert.match(firstBody, /fully open for the first beat/)
assert.doesNotMatch(firstBody, /firmly closed for the second beat/)
assert.match(secondBody, /firmly closed for the second beat/)
assert.doesNotMatch(secondBody, /fully open for the first beat/)
assert.doesNotMatch(stateResult.effectivePrompt.split('detailed_description:')[0], /first beat|second beat/)
const auditCount = query(`SELECT COUNT(*) AS n FROM ai_calls WHERE task = 'slot-audit'`)[0].n
assert(auditCount >= report.length)
console.log(JSON.stringify({ ok: true, actualPairs, actualProps, actualProviderPayloads: report, previews, fallbackChecks: 2, scopedPropStates: 2, externalCalls: 0 }, null, 2))
