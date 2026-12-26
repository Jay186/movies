import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const serverDir = path.resolve(scriptDir, '..')
const rootDir = path.resolve(serverDir, '..')
const registryPath = path.join(serverDir, 'ai', 'rules', 'rule-registry.json')
const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'))

const errors = []
const entries = Array.isArray(registry?.entries) ? registry.entries : []
const checks = Array.isArray(registry?.checks) ? registry.checks : []
if (!entries.length) errors.push('登记表没有 entries')
if (!checks.length) errors.push('登记表没有 checks')
if (registry.schemaVersion !== 2) errors.push(`schemaVersion 应为 2，实际为 ${registry.schemaVersion}`)

const SKIP_HEADINGS = new Set([
  '道具 N：{道具名称}（{类型标签}）',
  '剧本生成时的工作顺序（过站四步 · 适配为单次生成的自检纪律）',
])
const DOCS = [
  'acting-rules.md',
  'asset-rules.md',
  'blocking-rules.md',
  'combat-real-rules.md',
  'combat-rules.md',
  'combat-xuanhuan-rules.md',
  'decision-rules.md',
  'dialogue-rules.md',
  'episode-structure-rules.md',
  'storyboard-rules.md',
  'visual-quality.md',
]

function tokenForHeading(heading, used) {
  const clean = heading.replace(/\*\*/g, '').trim()
  const numbered = clean.match(/^([〇一二三四五六七八九十]+、|\d+(?:\.\d+)*)/)
  let token = numbered
    ? numbered[1].replace(/、$/, '')
    : clean.replace(/[（(].*$/, '').trim().replace(/\s+/g, '-').slice(0, 32)
  if (!token) token = 'section'
  let unique = token
  let n = 2
  while (used.has(unique)) unique = `${token}-${n++}`
  used.add(unique)
  return unique
}

const expectedSources = new Map()
for (const file of DOCS) {
  const docRef = `server/ai/rules/manju-laoli/${file}`
  const full = path.join(rootDir, docRef)
  if (!fs.existsSync(full)) {
    errors.push(`规则文档不存在：${docRef}`)
    continue
  }
  const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/)
  const used = new Set()
  for (let i = 0; i < lines.length; i += 1) {
    const match = lines[i].match(/^(##|###)\s+(.+)$/)
    if (!match) continue
    const heading = match[2].replace(/\*\*/g, '').trim()
    if (match[1] === '###' && SKIP_HEADINGS.has(heading)) continue
    const sourceKey = `${file}#${tokenForHeading(heading, used)}`
    expectedSources.set(sourceKey, { docRef, docSection: heading, docLine: i + 1 })
  }
}

const ids = new Set()
const sourceKeys = new Set()
const entryByCode = new Map()
const stages = new Set(['script', 'generate', 'review', 'compile', 'route', 'runtime'])
const authorities = new Set(['skill-rule', 'platform-contract'])
const kinds = new Set(['creative-rule', 'platform-contract'])

for (const [index, entry] of entries.entries()) {
  const expectedId = `RULE-${String(index + 1).padStart(4, '0')}`
  if (entry.id !== expectedId) errors.push(`第 ${index + 1} 行编号应为 ${expectedId}，实际为 ${entry.id}`)
  if (ids.has(entry.id)) errors.push(`统一编号重复：${entry.id}`)
  ids.add(entry.id)
  if (!entry.title || !entry.statement || !entry.domain) errors.push(`${entry.id} 缺少标题、规则陈述或领域`)
  if (!authorities.has(entry.authority)) errors.push(`${entry.id} authority 非法：${entry.authority}`)
  if (!kinds.has(entry.kind)) errors.push(`${entry.id} kind 非法：${entry.kind}`)
  if (!Array.isArray(entry.stages) || !entry.stages.length || entry.stages.some((stage) => !stages.has(stage))) {
    errors.push(`${entry.id} stages 非法：${JSON.stringify(entry.stages)}`)
  }
  if (!entry.sourceKey || sourceKeys.has(entry.sourceKey)) errors.push(`${entry.id} sourceKey 缺失或重复：${entry.sourceKey}`)
  sourceKeys.add(entry.sourceKey)
  if (entry.kind === 'creative-rule') {
    const expected = expectedSources.get(entry.sourceKey)
    if (!expected) {
      errors.push(`${entry.id} 引用了不存在的规则文档条目：${entry.sourceKey}`)
    } else {
      if (entry.docRef !== expected.docRef) errors.push(`${entry.id} docRef 不一致：${entry.docRef} ≠ ${expected.docRef}`)
      if (entry.docSection !== expected.docSection) errors.push(`${entry.id} docSection 不一致：${entry.docSection} ≠ ${expected.docSection}`)
      if (entry.docLine !== expected.docLine) errors.push(`${entry.id} docLine 不一致：${entry.docLine} ≠ ${expected.docLine}`)
    }
  } else if (entry.docRef) {
    errors.push(`${entry.id} 是平台契约，不应伪造规则文档来源：${entry.docRef}`)
  }
  for (const code of [...(entry.codes || []), ...(entry.aliases || [])]) {
    if (!code) continue
    const previous = entryByCode.get(code)
    if (previous && previous !== entry.id) {
      const check = checks.find((item) => item.code === code)
      if (!check || check.disposition !== 'mapped') errors.push(`机检码 ${code} 同时属于 ${previous} 与 ${entry.id}`)
    } else {
      entryByCode.set(code, entry.id)
    }
  }
}

for (const [sourceKey, expected] of expectedSources) {
  if (!sourceKeys.has(sourceKey)) errors.push(`规则文档条目未登记：${expected.docRef}:${expected.docLine} ${expected.docSection}`)
}

const entryById = new Map(entries.map((entry) => [entry.id, entry]))
const checkByCode = new Map()
for (const check of checks) {
  if (!check?.code || checkByCode.has(check.code)) {
    errors.push(`检查码缺失或重复：${check?.code || '?'}`)
    continue
  }
  checkByCode.set(check.code, check)
  if (!check.statement) errors.push(`${check.code} 缺少检查陈述`)
  if (!Array.isArray(check.emitters) || !check.emitters.length) errors.push(`${check.code} 缺少代码发射位置`)
  for (const emitter of check.emitters || []) {
    const file = String(emitter).split(':')[0]
    if (!fs.existsSync(path.join(rootDir, file))) errors.push(`${check.code} 的发射文件不存在：${file}`)
  }
  if (!['mapped', 'platform-contract'].includes(check.disposition)) {
    errors.push(`${check.code} disposition 非法：${check.disposition}`)
  }
  if (check.disposition === 'mapped') {
    if (!Array.isArray(check.ruleRefs) || !check.ruleRefs.length) errors.push(`${check.code} 标为 mapped 但没有 ruleRefs`)
    for (const ref of check.ruleRefs || []) {
      const rule = entryById.get(ref)
      if (!rule) errors.push(`${check.code} 指向不存在的规则编号：${ref}`)
      else if (rule.kind !== 'creative-rule') errors.push(`${check.code} 只能映射创作规则，不能映射平台契约：${ref}`)
      else if (!(rule.codes || []).includes(check.code)) errors.push(`${rule.id} 未回写检查码 ${check.code}`)
    }
  } else {
    if ((check.ruleRefs || []).length) errors.push(`${check.code} 标为平台契约却仍有 ruleRefs`)
    const owner = entries.find((entry) => entry.kind === 'platform-contract' && (entry.codes || []).includes(check.code))
    if (!owner) errors.push(`${check.code} 标为平台契约，但没有对应的平台契约条目`)
  }
}

const coreFiles = [
  'server/ai/storyboardContractValidator.js',
  'server/ai/quantGuardrails.js',
  'server/ai/compileShot.js',
  'server/ai/h3PromptTranslator.js',
  'server/ai/shotEnglish.js',
  'server/ai/promptBudget.js',
  'server/ai/directorContract.js',
]
const coreFileSet = new Set(coreFiles)
const literalCodes = new Map()
for (const relative of coreFiles) {
  const text = fs.readFileSync(path.join(rootDir, relative), 'utf8')
  for (const match of text.matchAll(/['"]([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)['"]/g)) {
    literalCodes.set(match[1], relative)
  }
}
for (const [code, file] of literalCodes) {
  if (!checkByCode.has(code)) errors.push(`核心机检文件 ${file} 发现未登记码：${code}`)
}
for (const check of checks.filter((item) => item.core)) {
  if (!literalCodes.has(check.code)) errors.push(`核心检查 ${check.code} 在当前代码中找不到`)
  if (!(check.emitters || []).some((emitter) => coreFileSet.has(String(emitter).split(':')[0]))) {
    errors.push(`核心检查 ${check.code} 的 emitters 没有落到三套来源文件`)
  }
}

const counts = registry.counts || {}
const creativeCount = entries.filter((entry) => entry.kind === 'creative-rule').length
const contractCount = entries.filter((entry) => entry.kind === 'platform-contract').length
const coreCount = checks.filter((check) => check.core).length
const mappedCore = checks.filter((check) => check.core && check.disposition === 'mapped').length
const platformCore = checks.filter((check) => check.core && check.disposition === 'platform-contract').length
if (counts.entries !== entries.length) errors.push(`counts.entries=${counts.entries}，实际 ${entries.length}`)
if (counts.creativeRules !== creativeCount) errors.push(`counts.creativeRules=${counts.creativeRules}，实际 ${creativeCount}`)
if (counts.platformContracts !== contractCount) errors.push(`counts.platformContracts=${counts.platformContracts}，实际 ${contractCount}`)
if (counts.checks !== checks.length) errors.push(`counts.checks=${counts.checks}，实际 ${checks.length}`)
if (counts.coreChecks !== coreCount) errors.push(`counts.coreChecks=${counts.coreChecks}，实际 ${coreCount}`)
if (counts.mappedCoreChecks !== mappedCore) errors.push(`counts.mappedCoreChecks=${counts.mappedCoreChecks}，实际 ${mappedCore}`)
if (counts.platformCoreChecks !== platformCore) errors.push(`counts.platformCoreChecks=${counts.platformCoreChecks}，实际 ${platformCore}`)

const recon = registry.reconciliation || {}
if (recon.baselineCoreChecks !== 210) errors.push(`基线三源核对数应为 210，实际 ${recon.baselineCoreChecks}`)
if (recon.directorExtensionChecks !== 6) errors.push(`导演契约扩展码应为 6，实际 ${recon.directorExtensionChecks}`)
if (recon.coreChecks !== coreCount) errors.push(`reconciliation.coreChecks=${recon.coreChecks}，实际 ${coreCount}`)
if (recon.mappedCoreChecks !== mappedCore) errors.push(`reconciliation.mappedCoreChecks=${recon.mappedCoreChecks}，实际 ${mappedCore}`)
if (recon.platformCoreChecks !== platformCore) errors.push(`reconciliation.platformCoreChecks=${recon.platformCoreChecks}，实际 ${platformCore}`)

const report = {
  ok: errors.length === 0,
  revision: registry.revision,
  entries: entries.length,
  creativeRules: creativeCount,
  platformContracts: contractCount,
  checks: checks.length,
  coreChecks: coreCount,
  baselineCoreChecks: recon.baselineCoreChecks,
  mappedCoreChecks: mappedCore,
  platformCoreChecks: platformCore,
  sourceSections: expectedSources.size,
  literalCoreCodes: literalCodes.size,
  errors: errors.slice(0, 50),
}
console.log(JSON.stringify(report, null, 2))
process.exit(errors.length ? 1 : 0)
