import fs from 'node:fs'

const REGISTRY_URL = new URL('./rules/rule-registry.json', import.meta.url)
const registry = JSON.parse(fs.readFileSync(REGISTRY_URL, 'utf8'))

if (!Array.isArray(registry?.entries)) {
  throw new Error('规则登记表缺少 entries 数组')
}

const byCode = new Map()
const byId = new Map()
const ownerByCode = new Map()
for (const entry of registry.entries) {
  if (!entry?.id || byId.has(entry.id)) throw new Error(`规则登记表编号无效或重复：${entry?.id || '?'}`)
  byId.set(entry.id, entry)
  for (const code of [...(entry.codes || []), ...(entry.aliases || [])]) {
    if (code && !ownerByCode.has(code)) ownerByCode.set(code, entry)
  }
}

const checkByCode = new Map()
for (const check of Array.isArray(registry.checks) ? registry.checks : []) {
  if (!check?.code || checkByCode.has(check.code)) {
    throw new Error(`检查码登记无效或重复：${check?.code || '?'}`)
  }
  checkByCode.set(check.code, check)
  for (const code of [check.code, ...(check.aliases || [])]) {
    if (!code) continue
    const previous = byCode.get(code)
    if (previous && previous.code !== check.code) {
      throw new Error(`检查码 ${code} 同时登记为 ${previous.code} 与 ${check.code}`)
    }
    byCode.set(code, { code: check.code, check })
  }
}

export const RULE_REGISTRY = registry

export function ruleEntryForCode(code) {
  const record = byCode.get(String(code || ''))
  if (!record) return null
  const ref = record.check.ruleRefs?.[0]
  return (ref ? byId.get(ref) : null) || ownerByCode.get(record.code) || null
}

export function ruleIdForCode(code) {
  return ruleEntryForCode(code)?.id || null
}

export function attachRuleMetadata(issue) {
  if (!issue || typeof issue !== 'object') return issue
  const record = byCode.get(String(issue.code || ''))
  if (!record) return issue
  const mapped = (record.check.ruleRefs || []).map((ref) => byId.get(ref)).filter(Boolean)
  const owner = ownerByCode.get(record.code)
  const entries = mapped.length ? mapped : (owner ? [owner] : [])
  const entry = entries[0] || null
  const ruleIds = entries.map((item) => item.id)
  if (issue.ruleId === entry?.id && JSON.stringify(issue.ruleIds || []) === JSON.stringify(ruleIds)) return issue
  return {
    ...issue,
    ...(entry ? { ruleId: entry.id, ruleKind: entry.kind } : {}),
    ...(ruleIds.length ? { ruleIds } : {}),
  }
}

export function attachRuleMetadataToIssues(issues = []) {
  return issues.map(attachRuleMetadata)
}

export function ruleRegistryStats() {
  return {
    revision: registry.revision,
    entries: registry.entries.length,
    creativeRules: registry.entries.filter((entry) => entry.kind === 'creative-rule').length,
    platformContracts: registry.entries.filter((entry) => entry.kind === 'platform-contract').length,
    checks: Array.isArray(registry.checks) ? registry.checks.length : 0,
    coreChecks: Number(registry.counts?.coreChecks) || 0,
    mappedCoreChecks: Number(registry.counts?.mappedCoreChecks) || 0,
    platformCoreChecks: Number(registry.counts?.platformCoreChecks) || 0,
    codes: byCode.size,
  }
}
