// 只读 UI 资产行作为形状来源；原函数隔离后在内存 SQLite 验证，零收费、零生产写入。
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { parse } from '../../node_modules/@babel/parser/lib/index.js'
import { config } from '../config.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const sourceDb = new Database(config.db.path, { readonly: true })
const row = sourceDb.prepare('SELECT * FROM characters LIMIT 1').get()
assert(row, '需要真实 UI 保存的角色行形状')
const master = row.project_character_id
  ? sourceDb.prepare('SELECT * FROM project_characters WHERE id = ?').get(row.project_character_id)
  : sourceDb.prepare('SELECT * FROM project_characters LIMIT 1').get()
assert(master, '需要项目角色主档行形状')
const shapes = Object.fromEntries(['characters', 'project_characters'].map(table => [table, sourceDb.prepare(`PRAGMA table_info(${table})`).all()]))
sourceDb.close()

const quote = name => `"${String(name).replaceAll('"', '""')}"`
const db = new Database(':memory:')
for (const [table, columns] of Object.entries(shapes)) {
  const definitions = columns.map(c => `${quote(c.name)} ${c.type || 'TEXT'}${c.pk ? ' PRIMARY KEY' : ''}`)
  if (!columns.some(c => c.name === 'description_en_source_fp')) definitions.push('description_en_source_fp TEXT DEFAULT \'\'')
  db.exec(`CREATE TABLE ${quote(table)} (${definitions.join(', ')})`)
}
const query = (sql, params = []) => db.prepare(sql).all(...params)
const queryOne = (sql, params = []) => db.prepare(sql).get(...params)
const execute = (sql, params = []) => db.prepare(sql).run(...params)
const transaction = fn => db.transaction(fn)()
const put = (table, value) => {
  const names = query(`PRAGMA table_info(${quote(table)})`).map(c => c.name).filter(name => value[name] !== undefined)
  execute(`INSERT INTO ${quote(table)} (${names.map(quote).join(', ')}) VALUES (${names.map(() => '?').join(', ')})`, names.map(name => value[name]))
}
function isolate(relative, names, scope) {
  const source = fs.readFileSync(path.join(root, relative), 'utf8')
  const ast = parse(source, { sourceType: 'module' })
  const code = []
  for (const item of ast.program.body) {
    const node = item.declaration || item
    if (node.type === 'FunctionDeclaration' && names.includes(node.id?.name)) code.push(source.slice(node.start, node.end))
    if (node.type === 'VariableDeclaration') for (const declaration of node.declarations) {
      if (names.includes(declaration.id?.name)) code.push(`const ${source.slice(declaration.start, declaration.end)};`)
    }
  }
  return vm.runInNewContext(`${code.join('\n')}\n({${names.join(',')}})`, scope)
}
const alerts = []
const quiet = { log() {}, warn() {}, error() {} }
const library = isolate('characterLibrary.js', [
  'MASTER_FIELDS', 'characterDescFields', 'charDescSourceFp', 'resolveCharacterDescriptionEnglish',
  'mergeMasterIntoEpisodeCharacters', 'syncProjectCharacterToEpisodes', 'updateProjectCharacter',
  'createProjectCharacter', 'findProjectCharacter', 'replaceEpisodeCharacters',
], {
  crypto, query, queryOne, execute, transaction, recordAlert: a => alerts.push(a),
  guardAssetDescription() {}, snapshotBeforeExtract() {}, findIpCharacterForName: () => null,
  assetNameKey: value => String(value || '').trim(),
})
const baseMaster = { ...master, description: master.description || '原始外观描述', description_en: 'Verified original appearance.' }
baseMaster.description_en_source_fp = library.charDescSourceFp(baseMaster)
const baseRow = {
  ...row, name: baseMaster.name, project_character_id: baseMaster.id,
  description: baseMaster.description, appearance: baseMaster.appearance || '',
  description_en: baseMaster.description_en, description_en_source_fp: baseMaster.description_en_source_fp,
}
put('project_characters', baseMaster)
put('characters', baseRow)
const currentMaster = () => queryOne('SELECT * FROM project_characters WHERE id = ?', [baseMaster.id])
const currentRow = () => queryOne('SELECT * FROM characters WHERE id = ?', [baseRow.id])
const updateMaster = fields => {
  execute(`UPDATE project_characters SET ${Object.keys(fields).map(name => `${quote(name)}=?`).join(', ')} WHERE id=?`, [...Object.values(fields), baseMaster.id])
}

assert.equal(library.mergeMasterIntoEpisodeCharacters([currentRow()])[0].description_en, baseMaster.description_en)
updateMaster({ description: `${baseMaster.description}（修改后的外观）` })
const changedMaster = currentMaster()
const merged = library.mergeMasterIntoEpisodeCharacters([currentRow()])[0]
assert.equal(merged.description, changedMaster.description)
assert.equal(merged.description_en, '', '新主档中文不得配分集旧英文')
assert.equal(merged.description_en_source_fp, '')

const sameSourceRow = {
  ...currentRow(), description: changedMaster.description, appearance: changedMaster.appearance,
  description_en: 'Verified current appearance.', description_en_source_fp: library.charDescSourceFp(changedMaster),
}
assert.equal(library.mergeMasterIntoEpisodeCharacters([sameSourceRow])[0].description_en, sameSourceRow.description_en, '已核实的同源分集英文可回退')
assert.equal(library.mergeMasterIntoEpisodeCharacters([{ ...sameSourceRow, description_en_source_fp: '' }])[0].description_en, '', '未知指纹不可升级为同源')
library.syncProjectCharacterToEpisodes(baseMaster.id)
assert.equal(currentRow().description, changedMaster.description)
assert.equal(currentRow().description_en, '')
assert.equal(currentRow().description_en_source_fp, '')

library.updateProjectCharacter(baseMaster.id, { description_en: 'Manually updated current appearance.' })
assert.equal(currentMaster().description_en_source_fp, library.charDescSourceFp(currentMaster()), '单独英文编辑维护源指纹')
library.syncProjectCharacterToEpisodes(baseMaster.id)
assert.equal(currentRow().description_en_source_fp, currentMaster().description_en_source_fp, '同步主档同笔回填分集指纹')
library.updateProjectCharacter(baseMaster.id, { description_en: '' }, { allowClear: true })
assert.equal(currentMaster().description_en_source_fp, '')
library.updateProjectCharacter(baseMaster.id, { description_en: currentMaster().description_en })
assert.equal(currentMaster().description_en_source_fp, '', '原样带回未知英文不能制造 fresh')

let translated = { nameEn: '', descriptionEn: '' }
let lastTranslationSource = null
const english = isolate('ai/characterEnglish.js', ['applyMasterEnglish', 'ensureCharactersEnglish'], {
  query, execute, transaction, console: quiet, charDescSourceFp: library.charDescSourceFp,
  screenDerivedEnPair: input => ({ nameEn: input.nameEn, descriptionEn: input.descriptionEn, dropped: [] }),
  translateCharacterAppearance: async (source) => {
    lastTranslationSource = { description: source.description, appearance: source.appearance }
    return translated
  },
})
updateMaster({ description_en: 'Outdated appearance.', description_en_source_fp: baseMaster.description_en_source_fp })
const failed = await english.ensureCharactersEnglish(baseMaster.project_id)
assert.equal(failed.translated, 0)
assert.equal(currentMaster().description_en, '', '更新失败也不能留下已确定过时的英文')
assert.equal(currentRow().description_en, '')

translated = { nameEn: baseMaster.name_en || 'Prepared Character', descriptionEn: 'Prepared current appearance.' }
const successful = await english.ensureCharactersEnglish(baseMaster.project_id)
assert.equal(successful.translated, 1)
assert.equal(currentMaster().description_en_source_fp, library.charDescSourceFp(currentMaster()))
assert.equal(currentRow().description_en_source_fp, currentMaster().description_en_source_fp)
assert.equal(currentRow().description_en, translated.descriptionEn)

translated = { nameEn: '', descriptionEn: '' }
await english.ensureCharactersEnglish(baseMaster.project_id, [baseMaster.id])
assert.equal(currentMaster().description_en, 'Prepared current appearance.', '强制重译失败不清理仍然同源的有效英文')

// 非同源分集行不盖上主档指纹；当前主档的英文仍可由合并读侧正确使用。
execute('UPDATE characters SET description=? WHERE id=?', [baseMaster.description, baseRow.id])
const reapplied = english.applyMasterEnglish(currentMaster(), { nameEn: baseMaster.name_en, descriptionEn: 'Reprepared current appearance.' })
assert(reapplied)
assert.equal(currentRow().description_en, '')
assert.equal(currentRow().description_en_source_fp, '')
assert.equal(library.mergeMasterIntoEpisodeCharacters([currentRow()])[0].description_en, 'Reprepared current appearance.')

// 翻译过程中修改源：旧译文不覆盖已经存在的新源英文。
const oldSource = currentMaster()
const newer = { ...oldSource, description: `${oldSource.description}（再次修改）`, description_en: 'Current newer appearance.' }
newer.description_en_source_fp = library.charDescSourceFp(newer)
updateMaster({ description: newer.description, description_en: newer.description_en, description_en_source_fp: newer.description_en_source_fp })
assert.equal(english.applyMasterEnglish(oldSource, { nameEn: baseMaster.name_en, descriptionEn: 'Old in-flight translation.' }), null)
assert.equal(currentMaster().description_en, newer.description_en)

// 整表保存实际 INSERT 的英文与指纹一起落下，不依赖理想化的手写 INSERT。
library.replaceEpisodeCharacters(baseRow.episode_id, baseMaster.project_id, [{
  ...currentRow(), projectCharacterId: baseMaster.id, description: newer.description,
  appearance: newer.appearance, description_en: newer.description_en,
}], { source: 'edit' })
const inserted = queryOne('SELECT * FROM characters WHERE episode_id = ?', [baseRow.episode_id])
assert.equal(inserted.description_en, newer.description_en)
assert.equal(inserted.description_en_source_fp, library.charDescSourceFp(inserted))
// 默认提取 preserve：逐字段补空也必须保持中文与英文同源，不能借补英文给新内容盖旧源指纹。
updateMaster({ description_en: '', description_en_source_fp: '' })
const preservedMaster = currentMaster()
library.replaceEpisodeCharacters(baseRow.episode_id, baseMaster.project_id, [{
  ...inserted, description: `${preservedMaster.description}（提取出的不同外观）`,
  appearance: preservedMaster.appearance, description_en: 'Different newly extracted appearance.',
}], { source: 'extract' })
let preservedRow = queryOne('SELECT * FROM characters WHERE episode_id = ?', [baseRow.episode_id])
assert.equal(currentMaster().description, preservedMaster.description, '默认 preserve 保留主档中文')
assert.equal(currentMaster().description_en, '', '异源提取英文不能补进保留中文的主档')
assert.equal(currentMaster().description_en_source_fp, '')
assert.equal(preservedRow.description, preservedMaster.description)
assert.equal(preservedRow.description_en, '')
assert.equal(preservedRow.description_en_source_fp, '')
translated = { nameEn: '', descriptionEn: '' }
assert.equal((await english.ensureCharactersEnglish(baseMaster.project_id)).translated, 0)
assert.deepEqual(lastTranslationSource, { description: preservedMaster.description, appearance: preservedMaster.appearance }, '准备通道使用被保留的主档源重译')
assert.equal(currentMaster().description_en, '', '准备失败保持无英文，不回流异源提取英文')
assert.equal(currentMaster().description_en_source_fp, '')

library.replaceEpisodeCharacters(baseRow.episode_id, baseMaster.project_id, [{
  ...preservedRow, description: preservedMaster.description, appearance: preservedMaster.appearance,
  description_en: 'Same-source newly extracted appearance.',
}], { source: 'extract' })
preservedRow = queryOne('SELECT * FROM characters WHERE episode_id = ?', [baseRow.episode_id])
assert.equal(currentMaster().description_en, 'Same-source newly extracted appearance.', '同源提取可补主档空英文')
assert.equal(currentMaster().description_en_source_fp, library.charDescSourceFp(currentMaster()))
assert.equal(preservedRow.description_en, currentMaster().description_en)
assert.equal(preservedRow.description_en_source_fp, library.charDescSourceFp(preservedRow))

// 主档中文也为空时，新提取的中英一起补入，仍是同源并正常落指纹。
updateMaster({ description: '', appearance: '', description_en: '', description_en_source_fp: '' })
library.replaceEpisodeCharacters(baseRow.episode_id, baseMaster.project_id, [{
  ...preservedRow, description: preservedMaster.description, appearance: preservedMaster.appearance,
  description_en: 'Together newly extracted appearance.',
}], { source: 'extract' })
const filledRow = queryOne('SELECT * FROM characters WHERE episode_id = ?', [baseRow.episode_id])
assert.equal(currentMaster().description, preservedMaster.description)
assert.equal(currentMaster().description_en, 'Together newly extracted appearance.')
assert.equal(filledRow.description_en_source_fp, library.charDescSourceFp(filledRow))

db.close()
console.log('PASS character source: UI row shapes, same-source fallback, stale failure, atomic fingerprints, source-change guard, default extraction preserve adversarial cases, actual sync/INSERT SQL; paid calls=0; production writes=0')
