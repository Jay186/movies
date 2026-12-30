// 验证退役结构表不会劫持新文本契约（零付费，本地 mock LLM + DB 副本）：
// 模型在给出合法 finalFrame 文本的同时自吐非法 initialState/finalState/finalLight 数组，
// 主生成与单镜重生成仍必须成功走文本路径，不触发 INITIAL_STATE_REQUIRED / 状态枚举连坐中止。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const generated = path.join(serverRoot, 'generated')
const sourceDbPath = process.env.DB_PATH || path.join(serverRoot, 'data.db')
fs.mkdirSync(generated, { recursive: true })
const workDir = fs.mkdtempSync(path.join(generated, 'verify-text-contract-'))
const copyPath = path.join(workDir, 'data.db')
for (const suffix of ['', '-wal', '-shm']) {
  if (fs.existsSync(sourceDbPath + suffix)) fs.copyFileSync(sourceDbPath + suffix, copyPath + suffix)
}
process.env.DB_PATH = copyPath

let mockServer = null
let dbHandle = null
try {
  const { config } = await import('../config.js')
  config.db.path = copyPath
  const doubao = await import('../ai/doubao.js')
  const { loadScriptSceneRows } = await import('../ai/scriptBreakdown.js')
  const { mergeMasterIntoEpisodeCharacters } = await import('../characterLibrary.js')
  const { startMockLlmServer } = await import('./storyboard-mock-llm.mjs')
  const { extractScriptDialogue } = await import('../ai/scriptBlocks.js')
  const { getEffectiveLlm, invalidate } = await import('../modelConfig.js')
  const { getDB } = await import('../db.js')
  dbHandle = getDB()

  const episodeIds = [51, 52]
  const assetsByEpisode = new Map()
  const samples = []
  for (const episodeId of episodeIds) {
    const characters = mergeMasterIntoEpisodeCharacters(dbHandle.prepare(
      'SELECT name, name_en, description, appearance, description_en, description_en_source_fp, image_url, project_character_id, performance_profile FROM characters WHERE episode_id = ?'
    ).all(episodeId))
    const props = dbHandle.prepare('SELECT name, name_en, description, owner FROM props WHERE episode_id = ?').all(episodeId)
    const scenes = dbHandle.prepare('SELECT id, title AS name, summary AS description FROM scenes WHERE episode_id = ?').all(episodeId)
    assetsByEpisode.set(episodeId, { characters, props, scenes })
    const rows = loadScriptSceneRows(episodeId)
    const first = rows[0]
    if (first) samples.push({ key: `${episodeId}:${first.sceneNumber}`, episodeId, sceneNumber: first.sceneNumber, sourceText: first.sourceText })
  }

  mockServer = await startMockLlmServer({ samples, assetsByEpisode, extractDialogue: extractScriptDialogue, extraLegacyFields: true })
  dbHandle.prepare("UPDATE ai_accounts SET base_url = ?, api_key = 'mock-key' WHERE provider_key = 'text'").run(mockServer.baseUrl)
  invalidate()
  assert(String(getEffectiveLlm().baseURL).startsWith(mockServer.baseUrl), '必须指向本地 mock')

  for (const sample of samples) {
    const asset = assetsByEpisode.get(sample.episodeId)
    const assets = { ...asset, styleLabelEn: '' }
    const sceneRow = loadScriptSceneRows(sample.episodeId).find((r) => r.sceneNumber === sample.sceneNumber)
    const storyboard = await doubao.generateStoryboard(sample.sourceText, '吉卜力风格', assets, {
      episodeId: sample.episodeId,
      scriptScenes: [{ id: sceneRow.id, stableKey: sceneRow.stableKey, sceneNumber: sceneRow.sceneNumber, title: sceneRow.title,
        sourceText: sceneRow.sourceText, beat: sceneRow.beat, cast: sceneRow.cast, props: sceneRow.props, location: sceneRow.location }],
      onProgress: () => {},
    })
    const shots = (storyboard.scenes || []).flatMap((s) => s.shots || [])
    assert(shots.length > 0, `场 ${sample.key} 在模型自吐非法结构表时仍须产出分镜`)
    for (const shot of shots) {
      assert(String(shot.finalFrame || '').trim(), '文本末帧非空')
      assert(!String(shot.finalStateJson || '').trim(), '文本路径不得落 finalStateJson')
      assert(!String(shot.initialStateJson || '').trim(), '文本路径不得落 initialStateJson')
    }

    // 单镜重生成同样验证：给 current 带 text contract + timingPlan 为空（避免依赖旧时间计划），模型仍吐结构表
    const s0 = shots[0]
    const regen = await doubao.regenerateShot(
      { current: { ...s0, description: s0.description, scriptSpan: sample.sourceText.slice(0, 20) || s0.scriptSpan }, scriptSpan: s0.scriptSpan, locationRefs: [] },
      assets, '吉卜力风格', { episodeId: sample.episodeId }
    )
    assert(regen?.shot && String(regen.shot.finalFrame || '').trim(), '单镜重生成遇到模型自吐结构表仍须成功返回文本末帧')
    assert(!String(regen.shot.finalStateJson || '').trim(), '单镜重生成文本路径不得落 finalStateJson')
  }

  console.log('verify-storyboard-text-contract OK · shots verified with bogus legacy state arrays attached, mock stats=', mockServer.stats())
} finally {
  try { if (mockServer) await mockServer.close() } catch { /* ignore */ }
  try { dbHandle?.close?.() } catch { /* ignore */ }
  try { fs.rmSync(workDir, { recursive: true, force: true }) } catch { /* ignore */ }
}
