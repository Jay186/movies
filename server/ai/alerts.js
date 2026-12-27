import { execute, query, queryOne } from '../db.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import { computeAlertFingerprint } from './alertFingerprint.js'
import { STORYBOARD_ALERT_SOURCES } from '../../src/data/alertSources.js'

// 只读编译预检：编译期告警本应帮助定位问题，但预检不能把"检查"写成新的用户告警。
// AsyncLocalStorage 让深层 collector/翻译辅助函数也遵守同一只读上下文，且互不影响并发请求。
const readOnlyCompileContext = new AsyncLocalStorage()
export const withReadOnlyCompile = (fn) => readOnlyCompileContext.run(true, fn)
export const isReadOnlyCompile = () => readOnlyCompileContext.getStore() === true

// 分镜生成期告警先缓冲：新版分镜保存成功后才撤旧、绑定真实镜头并写入。
// 生成/保存失败时按原链路直接写回，不丢本轮失败事实，也不误删旧版提醒。
const bufferedAlertContext = new AsyncLocalStorage()
const recordAlertNow = (alert) => bufferedAlertContext.run(undefined, () => recordAlert(alert))

export async function withBufferedAlerts(fn) {
  const alerts = []
  try {
    const value = await bufferedAlertContext.run(alerts, fn)
    return { value, alerts }
  } catch (e) {
    for (const alert of alerts) recordAlertNow(alert)
    throw e
  }
}

export function writeBufferedAlerts(alerts = [], episodeId = null) {
  let written = 0
  for (const alert of Array.isArray(alerts) ? alerts : []) {
    const ep = alert.episodeId ?? episodeId
    const shotId = alert.shotId ?? resolveShotId({ episodeId: ep, shotNumber: alert.shotNumber })
    if (recordAlertNow({ ...alert, episodeId: ep, shotId }) != null) written += 1
  }
  return written
}

// 清理「上一版分镜」遗留的未处置提醒；资产/剧本/系统类来源不在此清单，不受影响。
// beforeId 限定只撤生成开始前已有的行，避免误删保存/同步过程中刚产生的新提醒。
export function clearStoryboardVersionAlerts(episodeId, beforeId = Infinity) {
  const cap = Number(beforeId)
  const capped = Number.isFinite(cap)
  const placeholders = STORYBOARD_ALERT_SOURCES.map(() => '?').join(',')
  const params = [episodeId, ...STORYBOARD_ALERT_SOURCES, ...(capped ? [cap] : [])]
  const result = execute(
    `DELETE FROM system_alerts
       WHERE episode_id = ? AND (resolved_at IS NULL OR resolved_at = '')
         AND source IN (${placeholders})${capped ? ' AND id <= ?' : ''}`,
    params
  )
  return result.changes || 0
}

// —— 出片 prompt 降级 → 告警载荷 ——
// 背景（2026-09-27 实拍事故）：dashscope 额度耗尽时 translate 返回空，中文 description 被
// pickEnglish 静默丢弃，镜内叙事从未送达模型（实测某镜成片角色只是原地走动、并未按剧本执行指定动作）。
// 组装器 v4Video 是纯函数（被估算器与测试复用），只通过 ctx.onDegrade 上报事实；
// 载荷组装与文案在此收口，路由只负责在「重生成功清旧告警」之后落库。
// 同一镜的多项降级**聚合成一条**，避免前端告警面板被刷屏。
const PROMPT_DEGRADE_LABEL = {
  'worldstate-in-lost': '开场 0.00s 物理承接约束缺失（world_state_in 英文译文为空，主翻译与独立兜底均未产出合规英文）',
  'worldstate-out-lost': '收尾末态约束缺失（末帧状态英文译文为空，未写入出片稿）',
  'soundscape-lost': '声景段缺失（overall_soundscape 英文译文为空，未写入出片稿）',
}

export function buildPromptDegradeAlert(degrades = [], { episodeId = null, shotId = null, shotNumber = '', unitLabel = '' } = {}) {
  const list = Array.isArray(degrades) ? degrades : []
  if (!list.length) return null
  // 按「降级类型 + 触发镜号」去重（旧版只按 kind 聚合，段内任一镜缺失都挂到段首镜号标签下，
  // 曾把段内后镜的 world_state_in 丢失误导成「首镜 1-7 丢失」）。未登记的 kind 回退原名。
  const seen = new Set()
  const items = []
  for (const d of list) {
    const k = String(d?.kind || '').trim()
    if (!k) continue
    const sn = String(d?.shotNumber || '').trim()
    const key = `${k}@@${sn}`
    if (seen.has(key)) continue
    seen.add(key)
    items.push(`${sn ? `镜 ${sn} ` : ''}${PROMPT_DEGRADE_LABEL[k] || k}`)
  }
  if (!items.length) return null
  return {
    episodeId,
    shotId,
    shotNumber,
    source: 'prompt-degrade',
    level: 'warn',
    // unitLabel（任务#6，2026-10-14）：段出片传段语义标签（如「段 3（首镜 1-5）」），
    // 镜出片不传保持「镜 X」原文案。
    message: `${unitLabel || `镜 ${shotNumber}`} 出片提示词部分约束缺失（未写入英文出片稿）：${items.join('；')}。建议核对翻译服务可用后重出${unitLabel ? '本段' : '本镜'}。`,
    detail: JSON.stringify({ degrades: list.map((d) => ({ kind: d.kind || '', shotId: d.shotId ?? null, shotNumber: d.shotNumber || '', source: d.source || '' })) }).slice(0, 2000),
  }
}

// 内部日志源（不进用户告警横幅，见 recordAlert 内注释）：用户无可行动作、
// 平台已自动做出正确保守决策的来源。调用方照常 recordAlert，此处收口分流。
//
// 2026-10-22 并入两条（v1 报告 §F §E）：
//   · audioSlotMisaligned：buildAudioRefs 的不变量断言（compileShot.js:1310-1318），
//     正常情况永不触发；一旦触发即为代码层回归，用户无法处理。原文案"请联系开发"
//     走 userWarnings 是噪声，进黑名单让开发自查 generated/ 日志即可。
//   · ddWordOverflow：与 segmentPromptCharOverflow 同根因（dd 段超词→段总长超字符）。
//     已通过 ddWordCap=0 默认值缓解（默认不响）。原为避免同根因双响让后者单独走用户通道；
//     2026-10-31 后者亦转入内部日志（见下），双响顾虑不再存在。
// 2026-10-31 并入两条（用户拍板）：
//   · propImage：道具缺参考图本就不阻断出片（按道具文字描述出片），补图属可选优化；
//     提示只会反复点处置——转内部日志，出片侧判定与保护逻辑原样保留。
//   · segmentPromptCharOverflow：20000 是我方自设软阈值而非官方边界（h3.js:8：本地
//     ComfyUI 链路无官方字符上限，真实边界是文本编码器 token 窗口，当前量级 5-6K token
//     远未触及）；10-20 已拍板超限不阻断、照常提交，段路径亦无任何裁剪。告警只剩
//     「超了自己设的提醒线」一条信息，转内部日志保留观测（实际字数/切点/参考图构成）。
// 2026-11-06 并入两条（用户拍板：C 端只留「任务状态 + 可行动失败」）：
//   · semanticQc：视觉模型按抽帧比对分镜描述，本身「只报不拦」；且告警对应的实测素材
//     常为镜级旧单片（detail.resultUrl），与当前段级成片不同源——用户拿合成片对照时
//     只会被误导（镜1-6 双手合十实证：镜级旧片未扣、段级新片已扣，同一条告警两种真相）。
//   · audioSyncQc：音量启发式、非 ASR，只看声明窗口内电平、不看窗外（audioSyncQc.js:3
//     自述避免环境音误报）。实测镜1-2「小布子在。」ASR 证实台词说了、仅比声明窗口晚
//     ~1s——「该说未说」的猜测对用户是错误引导。台词时间偏移属模型生成漂移，用户改
//     声明值也只能对上当次，无可行动作。
// 两类检测逻辑原样保留照跑，转内部日志供开发排查（generated/ 与控制台），不进横幅。
// 2026-11-07 并入一条（C 端分层）：imdCjkResidual 是英文 IMD 清洗后残留中文的留痕，
// 清洗器按设计不硬删防破坏语义、不阻断生成；用户在 C 端既看不到 IMD 也无可行动作，
// 「请人工核对该镜 IMD」对 C 端是不可执行的技术指令 → 只留控制台日志供开发排查。
const INTERNAL_ALERT_SOURCES = new Set([
  'isCombat',
  'promptBudgetThin',
  'audioSlotMisaligned',
  'ddWordOverflow',
  'propImage',
  'segmentPromptCharOverflow',
  'semanticQc',
  'audioSyncQc',
  'imdCjkResidual',
  'shotLineOverBudget',
])

// 由 shot_id / scene_id 反查所属集。
// shots 表物理上没有 episode_id 列（真实链条是 shots.storyboard_scene_id →
// storyboard_scenes.episode_id），compileSegment.js:27 已就此事留过「后人不要把这行
// JOIN 删回裸查」的警告。本函数与该处同款 JOIN：storyboard_scene_id NOT NULL + 外键
// 保证 JOIN 不丢行，返回 null 只可能是该镜已被删除（此时告警本就该无集归属，不处理）。
function resolveEpisodeId({ shotId = null, sceneId = null } = {}) {
  // 两条路各自 try：合用一个 try 时，sceneId 分支一旦抛错就会被外层 catch 吞掉，
  // shotId 兜底连执行机会都没有（sceneId 目前全库为空，此缺陷尚未发作，
  // 但将来谁开始填 sceneId 就会踩）。
  if (sceneId != null) {
    try {
      const sc = queryOne('SELECT episode_id FROM storyboard_scenes WHERE id = ?', [Number(sceneId)])
      const ep = Number(sc?.episode_id) || 0
      if (ep) return ep
    } catch {  }
  }
  if (shotId != null) {
    try {
      const row = queryOne(
        `SELECT ss.episode_id AS episode_id FROM shots s
         JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
         WHERE s.id = ?`,
        [Number(shotId)]
      )
      return Number(row?.episode_id) || null
    } catch {  }
  }
  return null
}

// 由集号 + 镜号反查镜 ID（与 resolveEpisodeId 同款 JOIN：storyboard_scene_id NOT NULL +
// 外键保证不丢行）。生成期告警（镜尚未落库）恒查不到 → 返回 null，行为不变；镜已存在
// （重生成/局部修复/维护环节）时补上，让告警正确挂镜分流（attached → 出片页镜卡），
// 不再被「shot_id IS NULL → 设定页」的口径错分给资产设定环节（imdCjkResidual 实证：
// 分镜 IMD 的告警被显示成「资产/场景提醒」，用户被要求核对看不见的东西）。
function resolveShotId({ episodeId = null, shotNumber = '' } = {}) {
  if (episodeId == null || !String(shotNumber || '').trim()) return null
  try {
    const row = queryOne(
      `SELECT s.id AS id FROM shots s
       JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
       WHERE ss.episode_id = ? AND s.shot_number = ?
       ORDER BY s.id DESC LIMIT 1`,
      [Number(episodeId), String(shotNumber).trim()]
    )
    return Number(row?.id) || null
  } catch { return null }
}

export function recordAlert(a = {}) {
  if (isReadOnlyCompile()) return null
  const buffered = bufferedAlertContext.getStore()
  if (Array.isArray(buffered)) {
    buffered.push(a)
    return null
  }
  try {
    const detail = a.detail == null
      ? ''
      : String(a.detail?.stack || a.detail?.message || a.detail)
    const source = String(a.source || 'unknown')
    const message = String(a.message || '').slice(0, 500)

    // C 端受众分层（2026-10-09 用户拍板，对标 Runway 等同行：C 端只给「任务状态 + 可行动
    // 失败」，内部质量判断不上界面）：这两类告警用户无可行动作，转为内部日志，不进横幅——
    //   · isCombat：打斗判定本身已由「双视角一致才算打斗」静默做对，误报方向（分类器误判、
    //     分镜标对）用户永远无解，只能反复点处置——纯噪音；
    //   · promptBudgetThin：字符余量属内部参考线指标，用户无法理解也无法精确控制，只进内部日志。
    // 判定与保护逻辑原样保留（调用方不感知），只是不再落库展示。
    if (INTERNAL_ALERT_SOURCES.has(source)) {
      console.log(`[alerts:internal] ${source}: ${message}`)
      return null
    }

    // —— 集号补链（2026-10-17 治本）——
    // 调用方普遍写 `shot.episode_id ?? null`，而该列在 shots 表上不存在 → 恒 undefined
    // → 落库恒 NULL。实测后果：59 条告警里 23 条（39%）在集内界面查不到，集 8（实有 6）
    // 与集 32（实有 1）在界面上显示 0 条 —— 出片质量问题的告警链在此处整段静默。
    // 修法选「落库入口收口」而非逐个改 6 个调用点：2026-10-13 已按后者修过同一类 bug
    // （compileSegment.js 段路径），镜路径漏到今天——逐个补必然再漏。收口后老调用点
    // 零改动，将来新增的调用点自动受益；调用方显式传了正确集号时以传值为准，不覆盖。
    // 位置必须在内部源短路之后：那两类告警本就不落库，先补链等于白查一次库。
    let episodeId = a.episodeId ?? null
    if (episodeId == null) episodeId = resolveEpisodeId({ shotId: a.shotId, sceneId: a.sceneId })

    // —— 镜号补链（2026-11-07 治本）：调用方常只有 shotNumber 没有 shotId（生成期镜未落库
    // 只能传 null）→ 落库恒 NULL → 「shot_id IS NULL → 设定页」的分流口径把分镜/生成环节
    // 的告警错分给资产设定环节。与上方集号补链同原则：落库入口收口，调用方零改动；
    // 镜确实不存在时查不到 → 保持 null，行为不变。
    let shotId = a.shotId ?? null
    if (shotId == null) shotId = resolveShotId({ episodeId, shotNumber: a.shotNumber })

    // —— 议题化写入（2026-11-01 根治重复落库）——
    // 此前两条路（dedupeKey 升级型 / message 全文查重）都是「先查后插」两步，非原子：
    // 多进程并发时双双查空、双双插入（2026-10-30 同文案 ×3、10-31 同文案 ×19 落库实证，
    // 启动折叠清扫只是事后兜底）。现统一为：稳定指纹 + 部分唯一索引 + INSERT .. ON CONFLICT，
    // 由数据库原子裁决「同指纹至多一行未处置」，重复发生计次（occurrences+1）并刷新为最新内容，
    // 不再新增行。指纹算法见 alertFingerprint.js（Sentry fingerprint / PagerDuty dedup_key 同构）。
    const dedupeKey = a.dedupeKey == null ? '' : String(a.dedupeKey)
    const fingerprint = computeAlertFingerprint({
      source, episodeId,
      shotId, sceneId: a.sceneId ?? null,
      dedupeKey, message,
      // 同镜逐元素发射的来源必须传元素键（如 prop:喇叭），否则第二个元素会被 upsert 吞并
      fingerprintHint: a.fingerprintHint == null ? '' : String(a.fingerprintHint),
    })
    const level = a.level === 'info' ? 'info' : (a.level === 'warn' ? 'warn' : 'error')

    // 知悉抑制（保留 2026-10-09 语义）：同指纹的问题用户手动处置过（#manual）、且内容没变 = 已知悉，
    // 不再重复报。内容变了（message 不同）= 上次已知悉之后的新情况，走下方 upsert 落新议题行。
    // 只认 #manual（2026-11-26）：自动处置（#previous-run / #regen / #stale-* / #del）不代表用户知悉，
    // 此前它们同样触发抑制——同一失败被自动归档后再发生就永不提醒（ep48 跨天复发、界面零痕迹实证）。
    try {
      const acked = queryOne(
        `SELECT id, message FROM system_alerts
         WHERE fingerprint = ? AND resolved_at LIKE '% #manual'
         ORDER BY id DESC LIMIT 1`,
        [fingerprint]
      )
      if (acked && acked.message === message) return Number(acked.id) || null
    } catch (e) {
      console.warn('[alerts] 知悉抑制查询失败（降级为继续写入）:', e.message)
    }

    // 部分唯一索引只覆盖未处置行：已处置后同指纹再触发 = 新议题（与升级型告警既有语义一致）。
    const now = new Date().toISOString()
    const row = queryOne(
      `INSERT INTO system_alerts
         (level, source, episode_id, shot_id, shot_number, scene_id, scene_number, message, detail, dedupe_key, fingerprint, occurrences, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT(fingerprint) WHERE fingerprint <> '' AND (resolved_at IS NULL OR resolved_at = '') DO UPDATE SET
         level = excluded.level,
         shot_id = excluded.shot_id,
         shot_number = excluded.shot_number,
         scene_id = excluded.scene_id,
         scene_number = excluded.scene_number,
         message = excluded.message,
         detail = excluded.detail,
         occurrences = system_alerts.occurrences + 1,
         last_seen_at = excluded.last_seen_at
       RETURNING id, occurrences`,
      [
        level,
        source,
        episodeId,
        shotId,
        String(a.shotNumber || ''),
        a.sceneId ?? null,
        String(a.sceneNumber || ''),
        message,
        detail.slice(0, 2000),
        dedupeKey,
        fingerprint,
        now,
        now,
      ]
    )
    return Number(row?.id) || null
  } catch (e) {
    console.warn('[alerts] 记告警失败（已忽略）:', e.message)
    return null
  }
}

export function listAlerts(opts = {}) {
  try {
    const where = []
    const params = []
    if (!opts.includeResolved) where.push("(resolved_at IS NULL OR resolved_at = '')")
    if (!opts.includeInternal) {
      const internal = [...INTERNAL_ALERT_SOURCES]
      where.push(`source NOT IN (${internal.map(() => '?').join(',')})`)
      params.push(...internal)
    }
    if (opts.episodeId != null) { where.push('episode_id = ?'); params.push(Number(opts.episodeId)) }
    const limit = Number.isFinite(opts.limit) ? Math.max(1, Math.min(500, opts.limit)) : 200
    const sql = `SELECT * FROM system_alerts
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY id DESC LIMIT ${limit}`
    return query(sql, params)
  } catch (e) {
    console.warn('[alerts] 查询告警失败（返回空）:', e.message)
    return []
  }
}

export function countUnresolved(episodeId = null) {
  try {
    const internal = [...INTERNAL_ALERT_SOURCES]
    const notInternal = `source NOT IN (${internal.map(() => '?').join(',')})`
    const row = episodeId != null
      ? queryOne(`SELECT COUNT(*) AS n FROM system_alerts WHERE (resolved_at IS NULL OR resolved_at = '') AND ${notInternal} AND episode_id = ?`, [...internal, Number(episodeId)])
      : queryOne(`SELECT COUNT(*) AS n FROM system_alerts WHERE (resolved_at IS NULL OR resolved_at = '') AND ${notInternal}`, internal)
    return Number(row?.n) || 0
  } catch {
    return 0
  }
}

export function resolveAlert(id, by = 'manual') {
  try {
    const r = execute(
      "UPDATE system_alerts SET resolved_at = ? WHERE id = ? AND (resolved_at IS NULL OR resolved_at = '')",
      [`${new Date().toISOString()}${by ? ' #' + by : ''}`, Number(id)]
    )
    return r.changes > 0
  } catch (e) {
    console.warn('[alerts] 处置告警失败:', e.message)
    return false
  }
}

// 跨镜一致性类告警：出片成功**不能**自动清掉。
// 2026-10-03 实锤：镜 1-2 挂 continuity 锚后图数超预算、降级摘掉场景图，同场 1-1 保留着
// 场景图——两镜环境基准就此不一致。该事实是「本镜出片成功」清不掉的：它要的是同场统一重出，
// 而重出恰恰又会触发新一轮降级。若被 resolveAlertsByShot 全清，这条就变成静默行为
// （实测用户完全看不到，只能靠翻库比对快照才发现）。
const STICKY_ALERT_SOURCES = Object.freeze([
  'promptRefOverflow',   // prompt 超限降级摘了参考图（含同场基准不一致风险）
  'firstFrameAnchorMismatch', // 首帧锚与出片画幅失配，本镜按无锚出片
  'sceneCrossScene',     // 跨场场景挂载，需改分镜数据
  // ── 编译期数据类诊断（2026-11-18 扩充）────────────────────────────
  // 病根（审计 P1）：出片成功即 resolveAlertsByShot(keepSticky) 清掉本镜全部非 sticky 未决告警，
  // 连「本次编译几秒前刚记的」数据类诊断一起清——renderMediumCompileGuard 等「先告警量误报面」
  // 的观察闭环被自身清算破坏（出片成功 → 证据立即消失，全片出完再无重记机会）。以下来源
  // 描述的都是「数据缺口」，出片成功≠缺口消失，必须留给面板直到数据真正补齐。
  'sceneMissingZeroAnchor',    // 零场景锚（按文字出片，环境一致性弱）
  'refDedupeDrop',             // 同图去重丢弃（资产无独立参考）
  'continuityBreak',           // 声明承接但无锚（接缝跳变风险）
  'sceneGridStale',            // 九宫格过时
  'renderMediumCompileGuard',  // 出片稿含写实材质/摄影词（渲染媒介漂移风险）
  'noVoiceReference',          // 说话人无参考音色（随机配嗓）
  'audioOverLimitDropped',     // 超音色槽上限丢弃（随机配嗓）
  'goalEnMissing',             // 表演行英文缺失（表演层静默消失）
  'emotionToneEnMissing',      // 情绪基调英文缺失（情绪句静默丢失）
  'framingEnMissing',          // 运动镜头构图优先项英文缺失/失真（该句不入稿）
  'blockingPlanEnMissing',     // 段调度卡英文缺失（调度信息不入稿）
  // isCombat / promptBudgetThin 已于 2026-10-09 转为内部日志（INTERNAL_ALERT_SOURCES），
  // 不再落库，无需在此占粘性位。
])

export function resolveAlertsByShot(shotId, by = 'regen', source = '', options = {}) {
  if (shotId == null) return 0
  try {
    const stamp = `${new Date().toISOString()}${by ? ' #' + by : ''}`
    // keepSticky=true 时只清「本镜自愈型」告警，跨镜一致性类原样保留给告警面板。
    const keepSticky = options.keepSticky === true
    if (source) {
      const r = execute(
        "UPDATE system_alerts SET resolved_at = ? WHERE shot_id = ? AND (resolved_at IS NULL OR resolved_at = '') AND source = ?",
        [stamp, Number(shotId), String(source)]
      )
      return r.changes || 0
    }
    if (keepSticky) {
      const placeholders = STICKY_ALERT_SOURCES.map(() => '?').join(',')
      const r = execute(
        `UPDATE system_alerts SET resolved_at = ?
          WHERE shot_id = ? AND (resolved_at IS NULL OR resolved_at = '')
            AND source NOT IN (${placeholders})`,
        [stamp, Number(shotId), ...STICKY_ALERT_SOURCES]
      )
      return r.changes || 0
    }
    const r = execute(
      "UPDATE system_alerts SET resolved_at = ? WHERE shot_id = ? AND (resolved_at IS NULL OR resolved_at = '')",
      [stamp, Number(shotId)]
    )
    return r.changes || 0
  } catch (e) {
    console.warn('[alerts] 批量处置告警失败:', e.message)
    return 0
  }
}

export function resolveAlertsByScene(sceneId, by = 'regen', source = '') {
  if (sceneId == null) return 0
  try {
    const stamp = `${new Date().toISOString()}${by ? ' #' + by : ''}`
    const r = source
      ? execute(
        "UPDATE system_alerts SET resolved_at = ? WHERE scene_id = ? AND (resolved_at IS NULL OR resolved_at = '') AND source = ?",
        [stamp, Number(sceneId), String(source)]
      )
      : execute(
        "UPDATE system_alerts SET resolved_at = ? WHERE scene_id = ? AND (resolved_at IS NULL OR resolved_at = '')",
        [stamp, Number(sceneId)]
      )
    return r.changes || 0
  } catch (e) {
    console.warn('[alerts] 批量处置场景告警失败:', e.message)
    return 0
  }
}

// 撤销指定资产已不再命中的未处置描述告警（2026-12-23）。
// 按 message 前缀「资产「<name>」的」精确匹配归属资产（substr 比较，避免资产名含 %/_ 触发 LIKE 通配）。
// 标记为自动处置（#auto-clean）而非用户知悉（#manual）：部分唯一索引只覆盖未处置行，
// 且知悉抑制只认 #manual，因此同一问题日后复发仍可正常重新告警。
export function resolveAssetGuardAlerts({ episodeId = null, assetName = '', sources = [] } = {}) {
  const name = String(assetName || '')
  const srcList = (Array.isArray(sources) ? sources : [sources]).map((s) => String(s || '').trim()).filter(Boolean)
  if (!name || !srcList.length) return 0
  const prefix = `资产「${name}」的`
  try {
    const stamp = `${new Date().toISOString()} #auto-clean`
    const epWhere = episodeId == null ? 'episode_id IS NULL' : 'episode_id = ?'
    const params = [stamp, ...(episodeId == null ? [] : [Number(episodeId)]), prefix.length, prefix, ...srcList]
    const r = execute(
      `UPDATE system_alerts SET resolved_at = ?
       WHERE ${epWhere} AND (resolved_at IS NULL OR resolved_at = '')
         AND substr(message, 1, ?) = ? AND source IN (${srcList.map(() => '?').join(',')})`,
      params
    )
    return r.changes || 0
  } catch (e) {
    console.warn('[alerts] 自动撤销资产描述旧告警失败:', e.message)
    return 0
  }
}

const ALERT_REF_COLUMNS = { shot: 'shot_id', scene: 'scene_id', episode: 'episode_id' }

// sources 传数组时只删指定来源（2026-10-31 新增）：成功自愈后清旧失败告警必须用删除
// 而非标记处置——recordAlert 的查重含已处置行，若只标记，同一失败再发生会被"已知悉"
// 查重吞掉、不再提醒；删除后复发可正常重新告警。
export function clearAlertsByRef(refType, refIds, { sources = [] } = {}) {
  const column = ALERT_REF_COLUMNS[refType]
  const ids = (Array.isArray(refIds) ? refIds : [refIds])
    .map((v) => Number(v))
    .filter((v) => Number.isFinite(v))
  if (!column || !ids.length) return 0
  const srcList = (Array.isArray(sources) ? sources : [sources]).map((s) => String(s || '').trim()).filter(Boolean)
  try {
    if (!srcList.length) {
      const r = execute(`DELETE FROM system_alerts WHERE ${column} IN (${ids.map(() => '?').join(',')})`, ids)
      return r.changes || 0
    }
    const placeholders = ids.map(() => '?').join(',')
    const srcPlaceholders = srcList.map(() => '?').join(',')
    const r = execute(
      `DELETE FROM system_alerts WHERE ${column} IN (${placeholders}) AND source IN (${srcPlaceholders})`,
      [...ids, ...srcList],
    )
    return r.changes || 0
  } catch (e) {
    console.warn(`[alerts] 清理${refType}告警失败:`, e.message)
    return 0
  }
}


// 启动即清历史进程告警（2026-10-31）：process 类告警只对「当次运行」有意义——
// 本次成功绑定端口 = 之前那次崩溃（如端口占用）已成历史，留着只会永远挂面板。
export function clearStaleProcessAlerts() {
  try {
    const r = execute("DELETE FROM system_alerts WHERE source = 'process' AND (resolved_at IS NULL OR resolved_at = '')")
    return r.changes || 0
  } catch (e) {
    console.warn('[alerts] 清理历史进程告警失败:', e.message)
    return 0
  }
}

// 运行级失败告警的来源清单（2026-11-09 C 端体验）：generateStoryboard(FromFile) 的
// error 是「一次运行的失败记录」，不是持续状态——修复后或用户放弃后它会永远挂着，
// C 端用户把历史失败当「现在还在失败」。与 alertReconcile.js 的时效归档名单同源。
export const RUN_ALERT_SOURCES = ['generateStoryboard', 'generateStoryboardFromFile', 'finalStateSkipped', 'sceneCoverageGap', 'frameSideMirror', 'creativeRepair', 'creativeLanguageHard']

// 新一轮运行开始时归档上一轮的失败记录（C 端体验）：用户开始重试 = 旧失败已过时，
// 不再挂在当前分镜版本上。由 generate-script.js 两个提取端点入口调用。
export function archivePreviousRunAlerts(episodeId) {
  try {
    const placeholders = RUN_ALERT_SOURCES.map(() => '?').join(',')
    const r = execute(
      `UPDATE system_alerts SET resolved_at = ? WHERE episode_id = ? AND (resolved_at IS NULL OR resolved_at = '') AND source IN (${placeholders})`,
      [`${new Date().toISOString()} #previous-run`, Number(episodeId), ...RUN_ALERT_SOURCES]
    )
    return r.changes || 0
  } catch (e) {
    console.warn('[alerts] 归档上一轮运行告警失败:', e.message)
    return 0
  }
}
