// 出片引擎注册表（通用层，不含任何具体工作流的知识）。
//
// ── 架构：一套工作流 = 一个文件 ────────────────────────────────────────────
// server/engines/<name>.js 里放该工作流的全部内容（节点映射 + 参数组装逻辑 + 展示信息），
// 启动时由 server/engines/index.js 自动发现并注册到本表。
//
// 因此：
//   · 新增一套工作流 → 往 server/engines/ 丢一个 .js 文件，本文件不用改；
//   · 停用 / 删除     → 删掉那个文件，本文件不用改；
//   · 维护某套工作流   → 只看那一个文件。
//
// 本文件只负责回答三个问题：有哪些引擎、某引擎对应哪个工作流键、某工作流键用哪份节点映射。
// 制片逻辑（编译 / 上传 / 提交 / 回写 / 打捞 / 告警）在 ai/v4Video.js，同样与具体工作流无关。
//
// 历史备注：打斗引擎（combat）已于 2026-10-10 用户拍板整体移除，打斗镜头统一走默认引擎。
export const DEFAULT_VIDEO_ENGINE = 'h3v4'

/** 已注册的引擎标识列表（顺序 = 注册顺序，内置的排在前面） */
export const VIDEO_ENGINES = []

/** engine → 引擎包（含 nodeMap / capabilities / buildValues / meta） */
const PACKS = new Map()

/** workflowKey → 节点映射（供 runninghub.js 按工作流键兜底查找） */
const WORKFLOW_NODE_MAP = new Map()

/**
 * 注册一套工作流。由 server/engines/index.js 在启动时调用。
 * @param {{engine:string, workflowKey:string, nodeMap?:object,
 *          capabilities?:object, meta?:object, buildValues?:Function}} pack
 */
export function registerVideoEngine(pack = {}) {
  const engine = String(pack.engine || '').trim()
  const workflowKey = String(pack.workflowKey || '').trim()
  if (!engine) throw new Error('引擎文件缺少 engine 标识')
  if (!workflowKey) throw new Error(`引擎 ${engine} 缺少 workflowKey`)
  if (!pack.nodeMap || typeof pack.nodeMap !== 'object') throw new Error(`引擎 ${engine} 缺少 nodeMap`)
  if (typeof pack.buildValues !== 'function') throw new Error(`引擎 ${engine} 缺少 buildValues()：提交参数组装逻辑必须写在引擎文件里`)
  if (PACKS.has(engine)) throw new Error(`引擎 ${engine} 重复注册`)

  PACKS.set(engine, pack)
  WORKFLOW_NODE_MAP.set(workflowKey, pack.nodeMap)
  VIDEO_ENGINES.push(engine)
  return engine
}

export function listEnginePacks() {
  return [...PACKS.values()]
}

export function getEnginePack(engine) {
  return PACKS.get(String(engine || '')) || null
}

/** 引擎 → RunningHub 工作流键。未知引擎回落到默认引擎的键（绝不会返回空串）。 */
export function workflowKeyForEngine(engine) {
  const pack = PACKS.get(String(engine || ''))
  if (pack) return pack.workflowKey
  return PACKS.get(DEFAULT_VIDEO_ENGINE)?.workflowKey || ''
}

/** 工作流键 → 节点映射；未注册的工作流键返回 undefined。 */
export function nodeMapForWorkflowKey(workflowKey) {
  return WORKFLOW_NODE_MAP.get(String(workflowKey || '')) || undefined
}

/** 工作流键 → 引擎标识（未注册的工作流键返回空串）。用于「页面标默认的工作流」反查引擎。 */
export function engineForWorkflowKey(workflowKey) {
  const key = String(workflowKey || '').trim()
  if (!key) return ''
  for (const pack of PACKS.values()) {
    if (String(pack.workflowKey || '').trim() === key) return pack.engine
  }
  return ''
}
