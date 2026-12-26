import { queryOne } from '../db.js'
import { scriptHash } from '../scriptHash.js'
import { TYPE_CHARACTER, TYPE_SCENE, TYPE_PROP, assetLabel, assetTable } from './assetTypes.js'

export function assertScriptConfirmed(episodeId) {
  const ep = queryOne('SELECT script_confirmed, outline_confirmed, outline_version, confirmed_outline_version FROM episodes WHERE id = ?', [episodeId])
  if (!ep) {
    const err = new Error('集不存在')
    err.status = 404
    throw err
  }
  if (!ep.script_confirmed) {
    const err = new Error('请先在剧本页确认剧本后再进行此操作')
    err.status = 400
    throw err
  }
  // 剧本与结构化大纲是同一生产版本；只有大纲也已确认且版本一致才允许进入资产/分镜。
  if (!ep.outline_confirmed || Number(ep.confirmed_outline_version || 0) !== Number(ep.outline_version || 0)) {
    const err = new Error('请先在剧本页确认当前分场大纲后再进行此操作')
    err.status = 400
    err.code = 'SCRIPT_OUTLINE_UNCONFIRMED'
    throw err
  }
  // 剧本拍点核对门（2026-11-12 剧本合同化 · D1 决策）：跑过事实抽取的集存在待核对拍点时，
  // 引导先去剧本页核对——候选事实没核对就进分镜/出片，等于把未审的合同当依据。
  // 没跑过抽取的集（无 needs_review 行）不拦，老数据零负担。
  const pending = queryOne(
    "SELECT COUNT(*) AS n FROM episode_script_beats WHERE episode_id = ? AND review_status = 'needs_review'",
    [episodeId]
  )?.n || 0
  if (pending > 0) {
    const err = new Error(`剧本有 ${pending} 个拍点的事实待核对：请在剧本页「拍点」区核对（或点「全部确认」）后再进行此操作`)
    err.status = 400
    err.code = 'SCRIPT_BEATS_UNCONFIRMED'
    throw err
  }
}

// 指纹是否仍对应当前剧本版本。
// 特例：平台导入剧本时会把原稿规范化（清理 ∆/△ 等排版标记），正文因此与原稿不完全相同，
// 但资产/分镜指纹记的是原始导入稿。此时内容并未被修改，不应判「剧本已修改」。
// 用户真正编辑剧本时，script_raw_content 会被同步为编辑稿（与正文一致），不会进入该豁免。
export function scriptVersionMatches(ep, fp) {
  const stored = String(fp || '')
  if (!stored) return true
  const current = String(ep?.script_content || '')
  if (stored === scriptHash(current)) return true
  const raw = String(ep?.script_raw_content || '')
  return !!raw && raw !== current && stored === scriptHash(raw)
}

export function assertNotStale(episodeId, kind) {
  const ep = queryOne('SELECT script_content, script_raw_content, assets_script_fp, storyboard_script_fp FROM episodes WHERE id = ?', [episodeId])
  if (!ep) {
    const err = new Error('集不存在')
    err.status = 404
    throw err
  }
  const fp = kind === 'assets' ? ep.assets_script_fp : ep.storyboard_script_fp
  if (!fp) return
  if (!scriptVersionMatches(ep, fp)) {
    const err = new Error(
      kind === 'assets'
        ? '剧本已修改，资产已过期，请先重新提取资产'
        : '剧本已修改，分镜已过期，请先重新生成分镜'
    )
    err.status = 409
    throw err
  }
}

// 资产存在性守卫：characters/scenes 任一为空即拒绝；道具缺失为「合法态 + 显式确认」。
// 「剧本确实没有道具」（纯对话戏）是真实场景，硬拦会逼用户造假道具污染资产锚，故降级：
// 调用方在用户确认后携带 allowMissingProps 放行；直接调 API 不带该参数仍 409，后端权威防线不变。
// 角色/场景恒为硬拦（fatal）：故事必有人、有场，没有合法缺失态。
// 与 assertNotStale 的区别——后者判「资产是否过期」（指纹比对，fp 为空视为无指纹放行），
// 本函数判「资产是否存在」。分镜的资产锚（characters/sceneAssets/propAssets）是"按名匹配"已建资产，
// 空清单会导致镜头无参考图、出片环境与画风漂移，且下游校验多为静默降级，故必须在入口拦截。
// 表名与中文标签取自 ASSET_META 单一事实源；why 为该类型的守卫说明文案，随类型走。
const ASSET_CLASSES = [
  { table: assetTable(TYPE_CHARACTER), label: assetLabel(TYPE_CHARACTER), fatal: true, why: '角色缺了，characters 字段全空，生图没有人物参考图' },
  { table: assetTable(TYPE_SCENE), label: assetLabel(TYPE_SCENE), fatal: true, why: '场景缺了，sceneAssets 全空，环境与画风会跟着角色参考图漂' },
  { table: assetTable(TYPE_PROP), label: assetLabel(TYPE_PROP), fatal: false, why: '道具缺了，propAssets 全空，关键道具会被模型自由发挥' },
]

export function assertAssetsExist(episodeId, { allowMissingProps = false } = {}) {
  const missing = []
  for (const c of ASSET_CLASSES) {
    if (!c.fatal && allowMissingProps) continue
    const row = queryOne(`SELECT count(*) AS n FROM ${c.table} WHERE episode_id = ?`, [episodeId])
    if (!row || !row.n) missing.push({ label: c.label, fatal: c.fatal, why: c.why })
  }
  if (missing.length) {
    // 仅缺道具（无 fatal 项）时附上跳过方式，给直接调 API 的调用方一个明确出口
    const hint = missing.every((m) => !m.fatal)
      ? '若剧本确实没有道具，可在用户确认后携带 allowMissingProps 重试。'
      : ''
    const err = new Error(
      `本集缺少${missing.map((m) => m.label).join('、')}资产，请先在「设定」页提取/补齐资产后再进行此操作。`
      + `（分镜的资产锚依赖已建资产：${missing.map((m) => m.why).join('；')}）${hint}`
    )
    err.status = 409
    err.code = 'ASSETS_MISSING'
    err.missing = missing.map((m) => m.label)
    throw err
  }
}

// （QC 画风毒词硬门禁 assertNoStylePoison 已随 QC 整体移除：2026-09-26。
//  画风统一改由提示词规则前置约束——storyboardRules.styleLockRule 引用
//  storyboardValidator 的毒词词典，把禁用词写进生成规则，不再做事后拦截。）
