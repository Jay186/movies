// 验证 CONTINUITY_CHARACTER_DROPPED 只作用于存量结构镜，不误伤新文本契约特写镜（零付费，DB 副本）。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const generated = path.join(serverRoot, 'generated')
const sourceDbPath = process.env.DB_PATH || path.join(serverRoot, 'data.db')
fs.mkdirSync(generated, { recursive: true })
const workDir = fs.mkdtempSync(path.join(generated, 'verify-presence-scope-'))
const copyPath = path.join(workDir, 'data.db')
for (const suffix of ['', '-wal', '-shm']) {
  if (fs.existsSync(sourceDbPath + suffix)) fs.copyFileSync(sourceDbPath + suffix, copyPath + suffix)
}
process.env.DB_PATH = copyPath

let dbHandle = null
try {
  const { config } = await import('../config.js')
  config.db.path = copyPath
  const { validateStoryboardImport } = await import('../ai/storyboardContractValidator.js')
  const { backfillStoryboardAssets, backfillStoryboardSpace } = await import('../ai/assetBackfill.js')
  const { getDB } = await import('../db.js')
  dbHandle = getDB()

  const context = { characters: [{ name: '一二' }, { name: '小狗' }], props: [], scenes: [], requireReferenceImages: false }
  const baseShot = {
    shotNumber: '1-2', scriptSpan: '△一二伸手摸纸架。', duration: 4,
    description: '画内只有一二伸手摸纸架。', actionNote: '一二伸手摸纸架并停顿。',
    finalFrame: '一二的手停在纸架前。', characters: ['一二'],
    worldStateIn: '画面左侧一二坐在马桶上；@一二：坐姿\n  @小狗：南侧门外门缝处',
    characterPresence: [], shotType: '近景', cameraAngle: '正面', cameraElevation: '平视', cameraMovement: '固定', lens: '标准 35mm',
  }
  const docText = validateStoryboardImport({ scenes: [{ shots: [baseShot] }] }, context)
  assert(!docText.errors.some((e) => ['CONTINUITY_CHARACTER_DROPPED', 'CHARACTER_PRESENCE_STATE_CONFLICT'].includes(e.code)),
    '新文本契约镜（characterPresence 为空）不得因进镜态携带未入画角色而报角色丢失')

  const partialSelectorShot = {
    ...baseShot,
    characterPresence: [{ name: '一二', mode: 'partial', parts: ['hand'], sameInstance: true }],
  }
  const docPartial = validateStoryboardImport({ scenes: [{ shots: [partialSelectorShot] }] }, context)
  assert(!docPartial.errors.some((e) => e.code === 'CONTINUITY_CHARACTER_DROPPED'),
    '文本契约下的局部 presence 选择器（如只露手）不得激活老角色连续性硬门')

  const legacyShot = {
    ...baseShot,
    characterPresence: [{ name: '一二', mode: 'full' }, { name: '小狗', mode: 'full' }],
    finalStateJson: JSON.stringify([{ name: '一二', side: 'left', posture: 'sitting', facing: 'front' }]),
  }
  const docLegacy = validateStoryboardImport({ scenes: [{ shots: [legacyShot] }] }, context)
  assert(docLegacy.errors.some((e) => e.code === 'CONTINUITY_CHARACTER_DROPPED'),
    '存量结构镜（finalStateJson 字符串）的角色丢失判据仍须保留')

  const legacyCamelShot = {
    ...baseShot,
    characterPresence: [{ name: '一二', mode: 'full' }, { name: '小狗', mode: 'full' }],
    finalState: [{ name: '一二', side: 'left', posture: 'sitting', facing: 'front' }],
  }
  const docLegacyCamel = validateStoryboardImport({ scenes: [{ shots: [legacyCamelShot] }] }, context)
  assert(docLegacyCamel.errors.some((e) => e.code === 'CONTINUITY_CHARACTER_DROPPED'),
    '存量结构镜（finalState 驼峰数组合法别名）的角色丢失判据仍须保留')

  // 用本轮真实模型产出的 4 份 A/B 分镜复核（按正式路由先跑 backfill 再校验）
  const sampleDirs = [
    path.join(serverRoot, 'generated', 'rule-ab-CfxwOr'),
    path.join(serverRoot, 'generated', 'rule-ab-9lZb6z'),
  ]
  for (const sd of sampleDirs) {
    const rdir = path.join(sd, 'runs')
    if (!fs.existsSync(rdir)) continue
    for (const f of fs.readdirSync(rdir)) {
      const { meta, storyboard } = JSON.parse(fs.readFileSync(path.join(rdir, f), 'utf8'))
      const epId = meta.episodeId
      const characters = dbHandle.prepare('SELECT name, name_en, description, description_en, image_url FROM characters WHERE episode_id=?').all(epId)
      const props = dbHandle.prepare('SELECT name, name_en, description, description_en, image_url, owner FROM props WHERE episode_id=?').all(epId)
      const scenes = dbHandle.prepare('SELECT id, title AS name, summary AS description, prop_names, space_type, spatial_context FROM scenes WHERE episode_id=?').all(epId).map((s) => ({ ...s, props: [] }))
      const epScript = dbHandle.prepare('SELECT script_content FROM episodes WHERE id=?').get(epId)?.script_content || ''
      backfillStoryboardAssets(storyboard, { characters, props, scenes })
      backfillStoryboardSpace(storyboard, scenes)
      const v = validateStoryboardImport(storyboard, {
        script: epScript, characters, props, scenes, requireReferenceImages: false,
      })
      assert(!v.errors.some((e) => e.code === 'CONTINUITY_CHARACTER_DROPPED'),
        `真实生成 ${meta.sampleKey} ${meta.variant} 不应再报 CONTINUITY_CHARACTER_DROPPED`)
      console.log(`${meta.sampleKey} ${meta.variant}: shotCount=${meta.shotCount} errors=${v.errors.length} codes=${JSON.stringify(v.errors.map((e) => e.code))}`)
    }
  }
  try { dbHandle.close() } catch { /* ignore */ }
  dbHandle = null
  console.log('verify-storyboard-presence-scope OK')
} finally {
  try { dbHandle?.close?.() } catch { /* ignore */ }
  try { fs.rmSync(workDir, { recursive: true, force: true }) } catch { /* ignore */ }
}
