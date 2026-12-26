// 校验上下文统一加载器（2026-10-18）
//
// 病根：量化护栏有 4 个调用入口（扫描/生成/单镜重生成/导入），新增的机检项依赖的
// 上下文（画幅/剧本/角色描述）此前只接到扫描入口——生成路径上 F4 画幅构图词、C1 台词
// 完整性、C5 资产状态偏离会**静默跳过**（不报错、不告警，看着像"没违规"）。这正是
// 「规则在 A、执行在 B」的结构性缺口，靠每个入口手写 context 迟早再漏。
//
// 口径：所有入口用本函数取这三个字段，缺省值一律「空」——对应机检项整条跳过（不猜）。
import { query, queryOne } from '../db.js'
import { loadContinuityContext } from './continuityContext.js'

export function loadPerfContext(episodeId, extra = {}) {
  const base = { ...extra }
  if (!episodeId) return base
  const projectRow = queryOne(
    'SELECT p.id AS project_id, p.art_style, p.aspect_ratio FROM projects p JOIN episodes e ON e.project_id = p.id WHERE e.id = ?',
    [episodeId]
  )
  // L3 C23 画风锁机检：项目绑的画风预设（projects.art_style 存 label）→ 取该预设的 slots_json。
  // 有槽位 = 画风锁生效；无槽位 = C23a 报"画风锁未生效"。
  const styleLabel = String(projectRow?.art_style || '').trim()
  const stylePresetRow = styleLabel
    ? queryOne('SELECT slots_json, slots_en_json, source FROM style_presets WHERE label = ? ORDER BY id LIMIT 1', [styleLabel])
    : null
  // C23e 打戏题材越界（2026-10-23 P0-3）：按 styleLabel 反查 director_styles.combat_fit（★0~★3）。
  // style_presets 与 director_styles 无直接外键，短期按 label 反查（去掉 [导演锁] 前缀，74 卡 label 唯一）。
  // 查不到 → combatFit 空 → C23e 不判（回到休眠但不误报，符合"降级而非噪声"）。中期加 director_style_id 列。
  const directorName = styleLabel.replace(/^\[导演锁\]\s*/, '').trim()
  const combatFitRow = directorName
    ? queryOne('SELECT combat_fit FROM director_styles WHERE label = ? OR style_key = ? ORDER BY id LIMIT 1', [directorName, directorName])
    : null
  return {
    // F4 画幅构图词：本项目锁横屏还是竖屏
    aspectRatio: projectRow?.aspect_ratio || '',
    // L3 C23 画风锁：项目绑的画风名 + 该预设的槽位（C23a/C23d2 判据用）
    styleLabel,
    styleSlotsJson: stylePresetRow?.slots_json || '',
    // C23a 只在 USER 自建画风上报（SYSTEM 预设是平台给的散文画风，属正常路径不报）
    stylePresetSource: stylePresetRow?.source || '',
    // C23e 打戏题材越界：director_styles.combat_fit（★0~★3），空=无数据不判
    combatFit: combatFitRow?.combat_fit || '',
    // C1 台词完整性：剧本原文（「」台词逐句 4-gram 比对）
    script: queryOne('SELECT script_content FROM episodes WHERE id = ?', [episodeId])?.script_content || '',
    // 分镜场数一一对应：统一从已持久化分场读取，激活 SCENE_COUNT_MISMATCH。
    scriptSceneCount: queryOne('SELECT COUNT(*) AS n FROM episode_script_scenes WHERE episode_id = ?', [episodeId])?.n || 0,
    // 出片前角色/场景连续性事实：角色外观、场景布局、道具状态与光照基线。
    // 所有 Performance/预检入口都从这里取，避免扫描、生成、出片各写一份派生口径。
    continuity: loadContinuityContext(episodeId),
    // C5 资产状态偏离：角色锁定项（description/appearance 里的服饰配饰名词）
    characters: query('SELECT name, name_en, description, appearance, performance_profile FROM characters WHERE episode_id = ?', [episodeId]),
    ...extra,
  }
}
