import { SCENE_SET_TYPES, SCENE_TIME_VALUES } from './scriptDocument.js'

export const TYPE_CHARACTER = 'character'

export const TYPE_SCENE = 'scene'

export const TYPE_PROP = 'prop'

export const ASSET_TYPES = [TYPE_CHARACTER, TYPE_SCENE, TYPE_PROP]

// 资产类型的单一事实源：类型 → 中文标签 / 数据表 / 主键字段 / 描述字段 / 列表查询列。
// 新增资产类型只改这张表（+ DB 的 CHECK 约束），主流程代码不动。
// 各处不得再用 'character' / 'scene' / 'prop' 裸字面量，也不得各自定义一份中文标签。
export const ASSET_META = {
  [TYPE_CHARACTER]: {
    label: '角色',
    table: 'characters',
    idField: 'id',
    nameField: 'name',
    descField: 'description',
    listCols: 'id, episode_id',
    // 资产图片历史的 asset_id 归属：project = 项目主档 id（project_characters.id，跨集共享，
    // 删单集不得连带清）；episode = 本集资产行 id（场景/道具，随集删除清理）。
    historyScope: 'project',
  },
  [TYPE_SCENE]: {
    label: '场景',
    table: 'scenes',
    idField: 'id',
    nameField: 'title',
    descField: 'summary',
    listCols: 'id, episode_id, scene_number, summary',
    historyScope: 'episode',
  },
  [TYPE_PROP]: {
    label: '道具',
    table: 'props',
    idField: 'id',
    nameField: 'name',
    descField: 'description',
    listCols: 'id, episode_id',
    historyScope: 'episode',
  },
}

// 类型 → 素材库业务枚举（大写），避免各处再写一份 bizTypeMap
export const ASSET_BIZ_TYPE = {
  [TYPE_CHARACTER]: 'CHARACTER',
  [TYPE_SCENE]: 'SCENE',
  [TYPE_PROP]: 'PROP',
}

const SCENE_SET_TYPE_RE = /^(?:内景|外景|日内|日外|夜内|夜外|内|外)$/
const SCENE_TIME_PART_RE = new RegExp(`^(?:${[...SCENE_TIME_VALUES].sort((a, b) => b.length - a.length).join('|')})$`)

// 场景资产名只保留地点实体；内/外景与时间属于结构化字段，不应拼进名称。
// 供提取落库、手工保存、校验器比对和存量数据订正共用同一口径。
export function normalizeSceneAssetName(name) {
  const original = String(name || '').trim()
  if (!original) return ''
  const parts = original.split(/[·•・]/).map((part) => part.trim()).filter(Boolean)
  if (parts.length > 1) {
    let start = SCENE_SET_TYPE_RE.test(parts[0]) ? 1 : 0
    let end = parts.length
    if (end > start && SCENE_TIME_PART_RE.test(parts[end - 1])) end -= 1
    const core = parts.slice(start, end).join('·').trim()
    if (core) return core
  }
  const spaced = original.match(/^(?:内景|外景|日内|日外|夜内|夜外|内|外)[\s·•・]+(.+?)[\s·•・]+([^\s·•・]+)$/)
  if (spaced && SCENE_TIME_PART_RE.test(spaced[2]) && spaced[1].trim()) return spaced[1].trim()
  return original
}

export function sceneAssetNameHasStructuredMeta(name) {
  const original = String(name || '').trim()
  return Boolean(original) && normalizeSceneAssetName(original) !== original
}

// 上传资源引用列的单一事实源：哪张表的哪个列存 /uploads/ URL。
// 新增资产类型 / 新增一张存资源的表，只在这里加一条数据，清理与引用计数代码不动。
//
// cols        该表记录 uploads URL 的列
// episode     该表如何按「集」归属：null=不随集（全局资源）；'own'=表自带 episode_id；
//             'shot'=需 JOIN storyboard_scenes 才能按集定位
// refTarget   是否算作「素材库封面被引用」的来源（素材库自身不算，否则自己引用自己）
export const UPLOAD_REF_SOURCES = [
  { assetType: TYPE_CHARACTER, table: 'characters', cols: ['image_url', 'audio_url'], episode: 'own', refTarget: true },
  { assetType: TYPE_CHARACTER, table: 'project_characters', cols: ['image_url', 'audio_url'], episode: null, refTarget: true },
  { assetType: TYPE_CHARACTER, table: 'ip_characters', cols: ['image_url', 'audio_url'], episode: null, refTarget: true },
  { assetType: TYPE_PROP, table: 'props', cols: ['image_url'], episode: 'own', refTarget: true },
  // 道具状态版图（2026-10-25 激活）：asset_states 按道具名全局键控（无集列），同上不随集。
  { assetType: TYPE_PROP, table: 'asset_states', cols: ['image_url'], episode: null, refTarget: true },
  { assetType: TYPE_SCENE, table: 'scenes', cols: ['image_url'], episode: 'own', refTarget: true },
  {
    table: 'shots',
    // keyframe_url（2026-11-01 补漏）：关键帧图同属镜头产出文件，此前不在引用清单——
    // 清空分镜/删集的回收流程收集不到它，文件孤儿化在 uploads。
    cols: ['frame_url', 'frame_url2', 'video_url', 'continuity_url', 'keyframe_url'],
    episode: 'shot',
    refTarget: true,
  },
  { table: 'storyboard_scenes', cols: ['grid_image_url'], episode: 'own', refTarget: true },
  // 段内切（2026-10-14）：成片挂段级（segments.video_url），此前不在引用清单——
  // filterUnreferencedUploadUrls 看不到段成片的唯一引用，任何「回收无引用文件」流程
  // （保存失效回收 / 删集 / 清空分镜 / 删项目）都可能把段成片文件清掉而库里还指着它；
  // 同时删集收集清单也必须含段成片，否则整段文件泄漏在 uploads。
  // refTarget:false —— 段成片是生成产物，不算「素材库封面被引用」。
  // storyboard_sheet_url（2026-11-01 补漏）：段级故事板面板图同属段产出文件，此前漏收。
  { table: 'segments', cols: ['video_url', 'continuity_url', 'storyboard_sheet_url'], episode: 'segment', refTarget: false },
  { table: 'library_assets', cols: ['cover_url'], episode: null, refTarget: false },
  // W2 治理补漏（删除审计 2026-10-08）：以下三类 URL 列此前不在引用清单，
  // 会导致「文件被当无引用清掉、数据行还指着」或反向孤儿。
  // episodes 用 episode:null —— episodes 表无 episode_id 列，只进全局保护；
  // 按集收集在 routes/episodes.js 删集处理器里显式补充。
  { table: 'episodes', cols: ['style_anchor_url'], episode: null, refTarget: false },
  { table: 'asset_image_history', cols: ['image_url'], episode: null, refTarget: false },
  { table: 'compose_outputs', cols: ['url'], episode: 'own', refTarget: false },
  // 出片历史版本（2026-12-30）：分镜工作台/短片页历史列表用 video_jobs.result_url 展示与播放旧成片。
  // 此前未纳入全局引用清单：点「删除视频」或编辑失效回收时 filterUnreferencedUploadUrls 看不到
  // 任务行仍引用该文件，会把当前成片移进回收站，历史列表里同一条任务随即变成「文件已不存在」；
  // 而删除历史版本路由又专门检查「其它任务行引用同一 URL 不回收」，两处口径矛盾。纳入后全局保护
  // 与按集收集（删集前先删 video_jobs 行，随后文件仍会被正常清理）都自动覆盖。非素材库封面来源。
  { table: 'video_jobs', cols: ['result_url'], episode: 'own', refTarget: false },
  // 场景组锚点/基准图与版本带（2026-12-30）：布局图、人审基准图、布局历史同属本集产出文件。
  // 此前不在引用清单 → 清空分镜/删集时回收不到（文件泄漏）、其它回收流程也看不到这层引用。
  { table: 'scene_anchors', cols: ['image_url'], episode: 'own', refTarget: true },
  { table: 'layout_anchor_history', cols: ['image_url'], episode: 'own', refTarget: true },
  { table: 'spatial_group_review', cols: ['baseline_image_url'], episode: 'own', refTarget: true },
  { table: 'scene_views', cols: ['image_url'], episode: 'own', refTarget: true },
  // 剧情分镜格 / SHOT_TEXT 卡：表无 episode_id，经所属分镜场/镜头归属到集
  { table: 'plot_deduction_grids', cols: ['image_url'], episode: 'plot_grid', refTarget: true },
  { table: 'shot_text_cards', cols: ['topview_url', 'shotcard_url'], episode: 'shot_card', refTarget: true },
  // 纯 URL 列补全（2026-12-30 孤儿图清理核查实证）：素材库子项 media_url（661 张在用）与画风封面 cover_path（161 张在用）
  // 均为真实在用图片引用，此前不在全局引用清单——任何清理流程若把这些 URL 作为候选传入，会被误判无引用删活图。
  // episode:null / refTarget:false：只进全局保护，不改变按集收集 SQL 参数数与素材库封面引用计数口径。
  { table: 'library_asset_items', cols: ['media_url'], episode: null, refTarget: false },
  { table: 'style_presets', cols: ['cover_path'], episode: null, refTarget: false },
]

// 全库扫描 SQL（每条一个 UNION ALL 组），用于「哪些上传文件已无人引用」
export const uploadRefGlobalSql = () =>
  UPLOAD_REF_SOURCES.map((s) => s.cols.map((c) => `SELECT ${c} AS u FROM ${s.table}`).join(' UNION ALL '))

// 按集扫描 SQL：返回 { sql, paramCount }，参数均为 episodeId
export function uploadRefEpisodeSql() {
  const parts = []
  let paramCount = 0
  for (const s of UPLOAD_REF_SOURCES) {
    if (!s.episode) continue
    for (const c of s.cols) {
      if (s.episode === 'shot') {
        parts.push(
          `SELECT s.${c} AS u FROM shots s JOIN storyboard_scenes ss ON s.storyboard_scene_id = ss.id WHERE ss.episode_id = ?`
        )
      } else if (s.episode === 'segment') {
        // segments 表无 episode_id，经 storyboard_scenes 定位本集（与 'shot' 同法）
        parts.push(
          `SELECT g.${c} AS u FROM segments g JOIN storyboard_scenes ss ON g.storyboard_scene_id = ss.id WHERE ss.episode_id = ?`
        )
      } else if (s.episode === 'plot_grid') {
        // 剧情分镜格经所属分镜场归属到集
        parts.push(
          `SELECT p.${c} AS u FROM plot_deduction_grids p JOIN storyboard_scenes ss ON ss.id = p.storyboard_scene_id WHERE ss.episode_id = ?`
        )
      } else if (s.episode === 'shot_card') {
        // SHOT_TEXT 卡经所属镜头→分镜场归属到集
        parts.push(
          `SELECT t.${c} AS u FROM shot_text_cards t JOIN shots sh ON sh.id = t.shot_id JOIN storyboard_scenes ss ON ss.id = sh.storyboard_scene_id WHERE ss.episode_id = ?`
        )
      } else {
        parts.push(`SELECT ${c} AS u FROM ${s.table} WHERE episode_id = ?`)
      }
      paramCount += 1
    }
  }
  return { sql: parts.join(' UNION ALL '), paramCount }
}

// 素材库封面引用计数 SQL：返回 { sql, paramCount }，参数均为同一个 url
// 剥查询串的列 SQL 表达式：库内图片列常带 ?t= 缓存参数，素材库封面存裸 URL，按原串等值会漏算引用（误删活文件）
const bareColSql = (col) => `CASE WHEN instr(${col}, '?') > 0 THEN substr(${col}, 1, instr(${col}, '?') - 1) ELSE ${col} END`

export function uploadRefCountSql() {
  const parts = []
  let paramCount = 0
  for (const s of UPLOAD_REF_SOURCES) {
    if (!s.refTarget) continue
    for (const c of s.cols) {
      parts.push(`SELECT 1 FROM ${s.table} WHERE ${bareColSql(c)} = ?`)
      paramCount += 1
    }
  }
  return { sql: parts.join(' UNION ALL '), paramCount }
}

// 素材库封面引用分布 SQL（列表页批量算 referencedBy）：输出的 u 统一为剥查询串后的裸 URL
export function uploadRefGroupSql() {
  const parts = []
  for (const s of UPLOAD_REF_SOURCES) {
    if (!s.refTarget) continue
    for (const c of s.cols) {
      parts.push(`SELECT ${bareColSql(c)} AS u FROM ${s.table} WHERE ${c} != ''`)
    }
  }
  return parts.join(' UNION ALL ')
}

export const assetMeta = (type) => ASSET_META[type] || null
export const assetLabel = (type) => ASSET_META[type]?.label || ''
export const assetTable = (type) => ASSET_META[type]?.table || ''
export const assetDescField = (type) => ASSET_META[type]?.descField || 'description'
export const isAssetType = (type) => Object.prototype.hasOwnProperty.call(ASSET_META, type)
