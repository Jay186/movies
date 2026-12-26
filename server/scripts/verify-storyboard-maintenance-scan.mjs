// 当前真实分镜副本验证：英文任务完成后刷新旧扫描，不能清掉仍存在的真实错误。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { parse } from '../../node_modules/@babel/parser/lib/index.js'
import { config } from '../config.js'

const sourcePath = path.resolve(process.argv[2] || '')
const generated = path.resolve(import.meta.dirname, '../generated')
assert(sourcePath.startsWith(generated + path.sep) && fs.existsSync(sourcePath), '需提供 generated 内真实库副本')
const work = fs.mkdtempSync(path.join(generated, 'maintenance-scan-'))
const copy = path.join(work, 'data.db')
for (const suffix of ['', '-wal', '-shm']) if (fs.existsSync(sourcePath + suffix)) fs.copyFileSync(sourcePath + suffix, copy + suffix)
process.env.DB_PATH = copy
config.db.path = copy
globalThis.fetch = () => { throw new Error('本验证禁止外部调用') }
const { getDB, query, execute } = await import('../db.js')
const { applyContractScan } = await import('../routes/storyboardScan.js')
const file = new URL('../ai/storyboardMaintenance.js', import.meta.url)
const source = fs.readFileSync(file, 'utf8')
const node = parse(source, { sourceType: 'module' }).program.body.find((n) => n.type === 'FunctionDeclaration' && n.id?.name === 'englishSyncTask')
assert(node, '需执行实际英文任务函数')
const rows = query('SELECT s.*,ss.episode_id FROM shots s JOIN storyboard_scenes ss ON ss.id=s.storyboard_scene_id ORDER BY s.id')
const shot = rows.find((row) => String(row.description_en || '').trim() && !/sitting/i.test(row.description_en))
assert(shot, '需已有英文的真实镜头')
const errorsOf = () => {
  const row = query('SELECT contract_issues_json FROM shots WHERE id=?', [shot.id])[0]
  return JSON.parse(row.contract_issues_json || '{}').errors || []
}
try {
  for (const failedSync of [false, true]) {
    const baseline = applyContractScan(shot.episode_id)
    const trueErrors = baseline.result.errors.map(({ code, shotNumber }) => [code, shotNumber])
    execute('UPDATE shots SET contract_issues_json=? WHERE id=?', [JSON.stringify({ errors: [{ code: 'STALE_SCAN_FIXTURE', message: '旧扫描记录' }] }), shot.id])
    let rescans = 0
    const task = vm.runInNewContext(source.slice(node.start, node.end) + '\nenglishSyncTask', {
      console: { log() {}, warn() {} },
      syncEpisodeEnglish: async () => { if (failedSync) throw new Error('模拟暂未同步完成') },
      readySegmentIdsForH3: () => new Set(), healFinalFrameAnchors: () => [],
      applyContractScan: (episodeId) => { rescans++; return applyContractScan(episodeId) },
      precompileEpisodeH3Prompts: () => { throw new Error('无就绪段不应预编译') },
    })
    await task(shot.episode_id)
    assert.equal(rescans, 1, '无就绪段或英文未完成也须刷新当前中文与英文的判据')
    assert(!errorsOf().some(({ code }) => code === 'STALE_SCAN_FIXTURE'))
    const actual = applyContractScan(shot.episode_id).result.errors.map(({ code, shotNumber }) => [code, shotNumber])
    assert.deepEqual(actual, trueErrors, '刷新不能清除仍存在的真实错误')
  }
  console.log(JSON.stringify({ cases: 2, actualShots: rows.length, staleScanCleared: true, realErrorsRetained: true, externalCalls: 0 }))
} finally {
  getDB().close()
  fs.rmSync(work, { recursive: true })
}
