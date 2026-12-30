// 分镜管线静默维护（治本 A'+D，2026-10-08）
// ---------------------------------------------------------------------------
// 职责：生成/保存/编辑落库后的确定性、非破坏性维护——
//   1) 锚点自愈：finalFrame 缺 worldStateOut 声明的状态锚点时，程序补齐英文锚点短语
//      （提示词已写规范但模型仍会跑偏——自愈不依赖模型自觉，无 LLM 成本）；
//   2) 接力刷新：仅适用的完整画面承接继承同源末态，其余情况保留当前镜进镜态。
// （2026-11-22 中英双轨退役：原「英文同步 + H3 六段预编译」职责随英文列体系一并删除，
//   出片英文改为编译期现场翻译，无预存英文、无指纹同步。）
// 不做（有意保留给用户一键修复 auto-fix）：时间轴重排——repack 会移动用户手动设置的
//   start/end，静默改动用户刚保存的数据违反「用户明确要求」优先级。
// ---------------------------------------------------------------------------
// finalFrame 锚点自愈语义：finalFrame 是"画面描述"而非产物本体，
// 文本写回不作废旧成片（episodes.js 版本回退端点 2026-10-07 已立此口径）。
// 自愈粒度与校验器 FINAL_FRAME_STATE_MISMATCH 一致（整镜级）：锚点短语不归因到具体角色，
// 避免在多角色镜里把锚点错派给画面中正相反朝向的人——宁可笼统，不可错派。
import { query, queryOne, execute, transaction } from '../db.js'
import { config } from '../config.js'
import { timingPlanValue } from './shotTimingPlan.js'
import { canInheritWorldState } from './postHooks.js'
import { stateAnchorRequirements, rebaseActionTimeText, parseActionTimeUpperBounds, parseActionTimeLowerBounds } from './storyboardContractValidator.js'
import { filterOffscreenStateEntries } from './videoSemantics.js'
import { applyContractScan } from '../routes/storyboardScan.js'
import { recordAlert } from './alerts.js'
import { stripCjkParentheticals } from './shared.js'
import { parseStateArray, stateValue } from '../../shared/storyboardState.js'

// 版本快照 diff 排除集：这些列由系统派生/回写，其变化不代表"用户编辑了分镜内容"。
// B3 噪声治理（2026-11-03 ep41 实证）：无编辑保存曾致 19/19 镜头全量升版——
// 587 条版本记录中 77% 为 save 噪声，版本史无法追溯问题引入点。排除原则：
//   - 编译缓存：保存/出片流程会重编译，时间戳与产物必变；源内容列已在 diff 集内，缓存为冗余信号；
//   - 扫描回写：质检结果落库不走快照包装，但会先于保存进入 before 行；
//   - 语义分析/结构化派生：出片流程的状态推进，与分镜编辑无关。
//   （英文列/指纹列已随中英双轨退役不再写入，保留在排除集中防止旧版本快照回放误判。）
const SHOT_VERSION_META_COLS = new Set([
  'version', 'edited_by', 'field_sources_json',
  'compiled_prompt', 'prompt_compiled_at', 'prompt_provider_id',
  'contract_issues_json',
  'english_source_fp', 'goal_en_source_fp', 'blocking_en_source_fp', 'sound_en_source_fp',
  'world_state_in_en',
  'video_semantics_json', 'video_semantics_status', 'video_semantics_version',
  'video_semantics_source_fingerprint', 'video_semantics_error', 'video_semantics_compiled_at',
  'camera_json', 'anchor_refs_snapshot',
])

// shot_versions.shot_number 是后加迁移列：老库在迁移执行前可能尚未存在，探测一次并缓存
let _svNumberColCache = null
export function hasShotVersionNumberCol() {
  if (_svNumberColCache !== null) return _svNumberColCache
  try {
    _svNumberColCache = query('PRAGMA table_info(shot_versions)').some((c) => c.name === 'shot_number')
  } catch {
    _svNumberColCache = false
  }
  return _svNumberColCache
}

// 包装 shots 行更新：仅在内容发生实质变化时，把被覆盖的旧值快照进 shot_versions
export function withShotVersionSnapshot(shotId, episodeId, reason, editedBy, updateFn) {
  return transaction(() => {
  const before = queryOne('SELECT * FROM shots WHERE id = ?', [shotId])
  if (!before) { updateFn(); return }
  const boundIds = () => query(`SELECT sb.beat_id FROM shot_script_beats sb
    JOIN episode_script_beats b ON b.id = sb.beat_id WHERE sb.shot_id = ? AND b.episode_id = ? ORDER BY sb.beat_id`,
  [shotId, episodeId]).map((row) => row.beat_id)
  before.scriptBeatIds = boundIds()
  before.location_refs_json = queryOne('SELECT location_refs_json FROM storyboard_scenes WHERE id = ?', [before.storyboard_scene_id])?.location_refs_json || ''
  updateFn()
  const after = queryOne('SELECT * FROM shots WHERE id = ?', [shotId])
  if (!after) return
  after.scriptBeatIds = boundIds()
  after.location_refs_json = queryOne('SELECT location_refs_json FROM storyboard_scenes WHERE id = ?', [after.storyboard_scene_id])?.location_refs_json || ''
  const changed = Object.keys(after).some(
    (k) => !SHOT_VERSION_META_COLS.has(k) && String(before[k] ?? '') !== String(after[k] ?? '')
  )
  if (!changed) return
  execute(
    `INSERT INTO shot_versions (shot_id, episode_id, storyboard_scene_id, version, edited_by, reason, snapshot, shot_number)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [shotId, episodeId, before.storyboard_scene_id, before.version || 1, editedBy || '', reason || '', JSON.stringify(before), before.shot_number || '']
  )
  execute('UPDATE shots SET version = COALESCE(version, 1) + 1, edited_by = ? WHERE id = ?', [editedBy || '', shotId])
  })
}

// 仅完整画面承接且空间、机位与景别相同时派生前镜末态；匹配切或换视角保留本镜开场。
// 判定与生成入口共用 postHooks.canInheritWorldState，不把画面坐标当成跨镜世界坐标。
// 「无人物」显式声明检测（2026-10-11）：插入镜/POV 镜的描述或末帧以「无人物。」开场声明时，
// 该镜画面自始无角色——承接继承上镜末态（含角色位置）会把角色错误锁进空镜首帧
// （实测第3集 3-2/3-20：描述写「无人物」，world_state_in 却被接力成「@一二：画面中右…」，
// 出片首帧约束可能把角色画进空镜）。
// 只认独立声明句（后接标点/换行），排除「无人物面部」（局部特写，角色仍在场）。
export function hasNoPersonDeclaration(...texts) {
  const source = texts.filter(Boolean).join('\n')
  return /无人物(?!面部|出镜|出现|活动|影像)[。；;，,：:\n]/.test(source) || /^\s*无人物\s*$/.test(source)
}

export function refreshWorldStateIn(episodeId) {
  // 段内切（2026-10-14）：成片挂段级——"本镜已有成片"必须按所属段判定（旧实现读
  // shots.video_generated，MOVE 清空后恒 0，downstreamStale 告警静默失效）。
  const rows = query(
    `SELECT s.*, ss.episode_id, ss.scene_number, COALESCE(g.video_generated, 0) AS video_generated
       FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
       LEFT JOIN segments g ON g.id = s.segment_id
      WHERE ss.episode_id = ?
      ORDER BY s.start_time ASC, s.id ASC`,
    [episodeId]
  )
  let prev = null
  let changed = 0
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]
    // 显式结构是本镜首态权威；维护任务不能用前镜画面覆盖它。
    if (String(row.initial_state_json || '').trim()) { prev = row; continue }
    const noPerson = hasNoPersonDeclaration(row.description, row.final_frame)
    const carry = prev != null && !noPerson && canInheritWorldState(row, prev)
    // 非承接镜（硬切）开场由本镜自主构图：保留既有开场状态，不继承、也不清空。
    // 旧实现对切镜一律写空，等于把本镜 0.00s 首帧约束整个抹掉（2026-10-11 实锤）。
    // 中文侧保留完整登记（含画外条目）：承接链派生与连续性校验都靠它判断角色没被洗掉。
    const nextIn = carry ? String(prev.world_state_out || '') : String(row.world_state_in || '')
    const nextRow = { ...row, world_state_in: nextIn }
    if (String(row.world_state_in || '') !== nextIn) {
      execute('UPDATE shots SET world_state_in = ? WHERE id = ?', [nextIn, row.id])
      changed += 1
      // B11（2026-10-10 专家团核查）：本镜开场状态已随上一镜内容变更刷新，但已有成片是按旧衔接
      // 生成的——接缝语义静默漂移。按总汇裁定「只标记不作废」（重出由用户拍板）：
      // 有片镜升级告警，内容片段入 message 保证再次变更时处置后仍重新报（recordAlert 按消息文本查重）。
      if (Number(row.video_generated) === 1) {
        recordAlert({
          episodeId: Number(episodeId), shotId: row.id, shotNumber: row.shot_number || '',
          source: 'downstreamStale', level: 'warn',
          message: `镜 ${row.shot_number || row.id} 的开场状态已随上一镜内容变更刷新，但本镜已有成片是按旧衔接生成的，画面接缝可能与分镜新语义不符——请人工看片确认，必要时重出本镜` + (nextIn ? `（新开场：${nextIn.slice(0, 40)}${nextIn.length > 40 ? '…' : ''}）` : '（开场已改为自主构图）'),
        })
      }
    }
    prev = nextRow
  }
  return changed
}

// ── 锚点自愈（A' 治本核心）──────────────────────────────────────────────
// facing 的中文方向 → 英文短语；解析不出时返回 ''（由调用方落到 worldStateOutEn / 兜底值）。
// 只认画面方向（右/左/镜头/前/上/下）——东/西是世界方向不是画面方向，故意不映射，
// 让它落空后走 worldStateOutEn 原句提取（更忠实）。
function facingPhraseFromChinese(worldStateOut) {
  const s = String(worldStateOut || '')
  // 「面朝」与 面向/朝向/朝着 同义（ep47 实证模型高频用词，skillContract 示例亦用「面朝 XX」）
  if (/(?:面向|面朝|朝向|朝着)[^，。；·]*?右/.test(s)) return 'facing frame right'
  if (/(?:面向|面朝|朝向|朝着)[^，。；·]*?左/.test(s)) return 'facing frame left'
  if (/(?:面向|面朝|朝向|朝着)[^，。；·]*?镜头/.test(s)) return 'facing the camera'
  if (/(?:面向|面朝|朝向|朝着)[^，。；·]*?前/.test(s)) return 'facing forward'
  if (/(?:面向|面朝|朝向|朝着)[^，。；·]*?上/.test(s)) return 'facing upward'
  if (/(?:面向|面朝|朝向|朝着)[^，。；·]*?下/.test(s)) return 'facing downward'
  return ''
}

// holding 的英文短语：优先从 worldStateOutEn 原句抓「动词+宾语」片段（更精确），
// 抓不到退静态兜底 'holding'。
function holdingPhrase(worldStateOutEn) {
  const m = String(worldStateOutEn || '').match(
    /\b(hold(?:s|ing)?|grasp(?:s|ing)?|carry(?:ing|ies)?|cradl(?:es|ing)|clutch(?:es|ing)|grip(?:s|ping|ped)|clasp(?:es|ing))\s+[^,.;]{1,40}/i
  )
  return m ? m[0].trim() : ''
}

// 姿态类锚的相反词表（2026-10-20，ep「一二布布」seg184 实证）：整镜级粒度下，裸姿态短语
// （lying down）会被模型归到画面里正相反姿态的角色身上（布布坐起的末帧被注"lying down"）。
// 多角色一坐一躺是合法画面——此时缺锚的正确修法是人在 finalFrame 里逐角色写清姿态，
// 而不是让自愈再塞一句无主语的相反姿态词。冲突时：不补该锚、落告警交人处理。
// 朝向/位置/手位类锚无此问题（不构成姿态互斥），照常补。
const POSTURE_OPPOSITE_RE = {
  'lying down': /\b(?:sit(?:s|ting)?|seated|sits?\s+up|stand(?:s|ing)?|upright|ris(?:e|es|ing)|gets?\s+up)\b/i,
  'seated': /\b(?:lie|lies|lying|laid|lying\s+down|stand(?:s|ing)?|upright)\b/i,
  'standing': /\b(?:lie|lies|lying|laid|lying\s+down|sit(?:s|ting)?|seated|sits?\s+up)\b/i,
  'kneeling': /\bstand(?:s|ing)?\b|\bupright\b/i,
  'face down': /\b(?:stand(?:s|ing)?|upright)\b/i,
}

// anchorHealConflict 告警的锚名人话表（2026-11-09）：键与 stateAnchorRequirements 的
// add() 锚名一一对应（码→文案，与 contractUserView.FIX_HINTS 同模式），不引入第二套
// 判据；未知锚名回退原名。原文案写死「有人趴着有人站着」，侧位类冲突（frame-left/right）
// 也被描述成姿态冲突，误导用户修错方向。
const ANCHOR_KIND_ZH = {
  'frame-left': '画面左侧位置', 'frame-right': '画面右侧位置', 'frame-center': '画面中央位置',
  'seated': '坐姿', 'standing': '站姿', 'kneeling': '跪姿', 'prone': '趴卧', 'lying': '躺卧',
  'hands-empty': '空手', 'holding': '手持物', 'back-to-camera': '背对镜头', 'facing': '朝向',
}
const anchorZhOf = (name) => ANCHOR_KIND_ZH[name] || name

// 计算某镜 finalFrame 的锚点补丁：worldStateOut 声明了状态锚点而 finalFrame 缺失时，
// 返回 { finalFrame: 补齐后的全文, missing: [待整镜补的锚点名], conflicts: [被拦的锚点名] }；
// 无需补齐返回 null（conflicts 非空时也返回，供调用方告警——被拦的锚不会进 finalFrame）。
// 纯函数（无 DB、无 LLM），幂等：补齐后的 finalFrame 再算一次必得 null。
export function computeFinalFrameAnchorPatch(finalFrame, worldStateOut, worldStateOutEn = '') {
  const original = String(finalFrame || '').trim()
  let ff = original
  const out = String(worldStateOut || '').trim()
  if (!ff || !out) return null
  // 画外条目不提锚点要求（同 storyboardContractValidator FINAL_FRAME_STATE_MISMATCH 口径）：
  // 注销「画面外」的主体不在画面里，末帧无需锚它的姿态，也不该触发自愈冲突告警。
  const requirements = stateAnchorRequirements(filterOffscreenStateEntries(out))
  const missing = requirements.filter(({ pattern }) => !pattern.test(ff))
  if (!missing.length) return null
  const conflicts = []
  const attributed = []
  // 中英条目配对只在数量一致时启用（_en 同构纪律；数量不齐 = 归属知识不可靠，走冲突告警交人）
  const zhEntries = splitStateEntriesZh(out)
  const enEntries = splitStateEntriesEn(worldStateOutEn)
  const pairingOk = zhEntries.length > 0 && zhEntries.length === enEntries.length
  // 无英文侧归属知识时既不补、也不判冲突（2026-11-23 ep48 八镜实证）：补丁要按英文名
  // 定位分句，冲突语义是「有归属知识却对不上」——两者都以 worldStateOutEn 为前提。
  // 该输入随 2026-11-22 中英双轨退役恒为空，英文锚点模式对中文末帧 0 命中，再逐锚报冲突
  // 会让每一镜都挂一条「末帧姿态冲突」假告警、把分镜列表挤出视口。
  if (!pairingOk) return null
  for (const r of missing) {
    const phrase = r.name === 'facing'
      ? facingPhraseFromChinese(out) || facingPhraseFromEnglish(worldStateOutEn) || r.en
      : r.name === 'holding'
        ? holdingPhrase(worldStateOutEn) || r.en
        : r.en
    const opposite = POSTURE_OPPOSITE_RE[phrase]
    // 所有锚一律带归属补（2026-11-08 段449/450 实证）：旧实现只给「有相反姿态」的锚
    // 尝试归属，其余直接拼 `End-state anchors: ...`，会让紧跟其前的角色背对镜头/空手。
    // 能逐角色补齐就补；归属不明就记冲突交人，不再生成整镜级无主语锚点句。
    let next = pairingOk ? ff : null
    if (next != null) {
      for (let i = 0; i < zhEntries.length; i++) {
        const entryReqs = stateAnchorRequirements(filterOffscreenStateEntries(zhEntries[i].text))
        if (!entryReqs.some((q) => q.name === r.name)) continue
        next = attributePosePhrase(next, enEntries[i]?.name, phrase, opposite)
        if (!next) break
      }
    }
    if (next) { ff = next; attributed.push(r.name); continue }
    conflicts.push(r.name)
  }
  if (!attributed.length) {
    return conflicts.length ? { finalFrame: original, missing: [], conflicts } : null
  }
  return {
    finalFrame: ff,
    missing: [],
    conflicts,
  }
}

// facing 的中文方向解析失败时，从英文状态快照里抓原句朝向短语
function facingPhraseFromEnglish(worldStateOutEn) {
  const m = String(worldStateOutEn || '').match(
    /\b(facing|gazing toward|looking toward|turned toward|faced toward|oriented toward)\s+[^,.;]{1,40}/i
  )
  return m ? m[0].trim() : ''
}

// —— 冲突锚的按角色归属补齐（2026-11-01）——
// 人工修法（见 anchorHealConflict 告警文案）是「在 finalFrame 里逐角色写清姿态」，而系统自己
// 就拥有这份归属知识：worldStateOut 的 @条目 与 worldStateOutEn 严格同序同构（_en 列纪律），
// 英文条目以该角色的英文名开头（"Bubu is at in a prone resting posture, …"）。据此把姿态短语
// 补进 finalFrame 里以该英文名开头的唯一分句（"Bubu stays stiffly curled" → "…, face down"）：
//   ① 声明者找不到唯一归属分句、或该分句自身含相反姿态词（数据真矛盾）、或中英条目数不齐
//     （归属知识不可靠）→ 返回失败，维持原冲突告警交人（宁漏修不误修）；
//   ② 成功则短语落在正确角色名下，finalFrame 含锚原词 → 幂等（补后再算必得 null）。
// 无主语的整镜级盲补仍是禁用口径（2026-10-20 seg184 实证），本函数只做「带归属地补」。
function splitStateEntriesZh(out) {
  return String(out || '')
    .split(/[；;]/)
    .map((s) => s.trim())
    .filter((s) => s.startsWith('@'))
    .map((s) => {
      const m = s.match(/^@([^：:]+)[：:]\s*([\s\S]*)$/)
      return m ? { name: m[1].trim(), text: m[2].trim() } : null
    })
    .filter(Boolean)
}

// 英文条目切分：条目间以句号/分号 + 空白或换行分隔，主语名 = 开头连续大写词直至首个谓语动词。
function splitStateEntriesEn(en) {
  return String(en || '')
    .split(/(?:[.；;]\s+|\r?\n)+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const m = s.match(/^((?:[A-Z][\w'’]*\s+)*[A-Z][\w'’]*)\s+(?:is|are|was|stands?|lies?|sits?|stays?|holds?|keeps?|freezes?|remains?|rests?)\b/)
      return m ? { name: m[1].trim(), text: s } : null
    })
    .filter(Boolean)
}

// 把 phrase 补进 ff 中以 enName 开头的唯一分句（保留原句读），成功返回新 ff，失败返回 null。
function attributePosePhrase(ff, enName, phrase, oppositeRe) {
  if (!enName || !phrase) return null
  const escaped = String(enName).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const subjectRe = new RegExp(`^${escaped}\\b`, 'i')
  const re = /[^,，;；]+/g
  const clauses = []
  let m
  while ((m = re.exec(ff))) clauses.push({ text: m[0], start: m.index, end: m.index + m[0].length })
  const hits = clauses.filter((c) =>
    subjectRe.test(c.text.trim().replace(/^(?:in\s+the\s+)?(?:the\s+)?final\s+frame\s*[:：,，]?\s*/i, ''))
  )
  if (hits.length !== 1) return null
  const clauseText = hits[0].text
  if (oppositeRe && oppositeRe.test(clauseText)) return null
  const trimmed = clauseText.replace(/[\s.。]+$/, '')
  if (!trimmed) return null
  const replacement = `${trimmed}, ${phrase}${/[.。]\s*$/.test(clauseText) ? '.' : ''}`
  return ff.slice(0, hits[0].start) + replacement + ff.slice(hits[0].end)
}

// 集级锚点自愈：逐镜补齐 finalFrame 缺失的状态锚点（带版本快照，reason=anchor_heal）。
// 幂等：已带齐锚点的镜零改动、零快照。
export function healFinalFrameAnchors(episodeId) {
  const rows = query(
    `SELECT s.* FROM shots s JOIN storyboard_scenes ss ON s.storyboard_scene_id = ss.id
      WHERE ss.episode_id = ? ORDER BY ss.scene_number, s.start_time, s.id`,
    [episodeId]
  )
  const healed = []
  const NON_STANDING_POSTURES = new Set(['seated', 'kneeling', 'prone', 'lying'])
  for (const s of rows) {
    // 自愈作用域与校验器 FINAL_FRAME_NOT_ENGLISH / FINAL_FRAME_STATE_MISMATCH 完全一致：
    // 只对带合法 final 结构的存量英文镜跑英文锚点补写与英文注脚清洗。新契约 final_frame 是中文，
    // 原先对全量镜直接跑 stripCjkParentheticals（剥掉一切含中文的括号）会把中文合法姿态括注
    // （如「甲站在门口（双手持剑）」）误删成「甲站在门口」，静默丢失创作信息。
    if (parseStateArray(stateValue(s, 'final')).status !== 'valid') continue
    let ffCurrent = String(s.final_frame || '')
    // 中文注脚清洗（2026-11-05 ep47 镜1-2 实证）：`Yi Er (一二)` / `Bubu (布布)` 这类
    // LLM 手写注脚违反 final_frame 纯 ASCII 硬约束，且能穿过 finalFrameHasUndeclaredChinese
    // （已声明资产名会被剥掉再判，注脚因此合法）。锚点自愈是集级必跑环节，顺手确定性清除，
    // 不在落库边界漏网的存量也在此收敛。
    const glossStripped = stripCjkParentheticals(ffCurrent)
    if (glossStripped !== ffCurrent.trim()) {
      withShotVersionSnapshot(s.id, episodeId, 'english_gloss_strip', 'system', () => {
        execute('UPDATE shots SET final_frame = ? WHERE id = ?', [glossStripped, s.id])
      })
      healed.push({ shotId: s.id, shotNumber: s.shot_number, missing: ['cjk-gloss-strip'] })
      ffCurrent = glossStripped
    }
    // 平台注入回滚（2026-11-02 ep41 实证）：旧 repairContractFields 曾整镜盲注 "Standing still."，
    // 多姿态镜里它与 wso 声明的趴/卧/坐互斥，恰好拦死姿态锚自愈（告警计次 40+/镜）。
    // 该句是平台 artifact 而非创作内容；当 wso 声明了非站立姿态时它必然与声明矛盾——先回滚再自愈。
    // 全站立镜不触发（句子与声明一致，可能是模型原创，不动）。
    const wsoReqs = stateAnchorRequirements(filterOffscreenStateEntries(String(s.world_state_out || '')))
    if (/\bStanding still\./i.test(ffCurrent) && wsoReqs.some((r) => NON_STANDING_POSTURES.has(r.name))) {
      const stripped = ffCurrent.replace(/\s*Standing still\./i, '').trim()
      if (stripped !== ffCurrent.trim()) {
        withShotVersionSnapshot(s.id, episodeId, 'anchor_heal_rollback', 'system', () => {
          execute('UPDATE shots SET final_frame = ? WHERE id = ?', [stripped, s.id])
        })
        healed.push({ shotId: s.id, shotNumber: s.shot_number, missing: ['injected-standing-still-rollback'] })
        ffCurrent = stripped
      }
    }
    const patch = computeFinalFrameAnchorPatch(ffCurrent, s.world_state_out, '')
    if (!patch) continue
    // 写回条件按「finalFrame 实际变化」判定（2026-11-01）：按角色归属补齐的场景 missing 为空
    // 但全文已变，旧的 missing.length 条件会静默丢掉这类修复。
    // 2026-11-05：比较基准改为 ffCurrent（本函数内已改过的值），原用 s.final_frame 会在
    // 回滚/注脚清洗后再判一次「与库值不同」而重复写同一份内容。
    if (patch.finalFrame !== ffCurrent.trim()) {
      withShotVersionSnapshot(s.id, episodeId, 'anchor_heal', 'system', () => {
        execute('UPDATE shots SET final_frame = ? WHERE id = ?', [patch.finalFrame, s.id])
      })
      healed.push({ shotId: s.id, shotNumber: s.shot_number, missing: patch.missing })
    }
    if (patch.conflicts?.length) {
      // 冲突不自动补（裸补丁会被归到相反姿态/错误位置的角色身上）：落可见告警交人写清逐角色状态。
      recordAlert({
        episodeId, shotId: s.id, shotNumber: s.shot_number,
        source: 'anchorHealConflict', level: 'warn',
        // C 端措辞（2026-11-02）：不点名 finalFrame/worldStateOut 内部字段，给唯一可行动的出路。
        // 冲突描述按实际锚类型生成（2026-11-09），不再写死单一姿态场景。
        message: `镜 ${s.shot_number} 的画面收尾和状态栏对不上（状态栏声明了 ${patch.conflicts.map(anchorZhOf).join('、')}，收尾描述没能写清对应画面）——机器不敢自动改，怕把描述安到错误的角色身上。最简单的修法：到分镜页对这一镜点「重新生成」，会自动把每个人的状态写对；确认不影响出片的话，点「处置」标记已知悉即可`,
        detail: JSON.stringify({ conflicts: patch.conflicts, finalFrame: String(s.final_frame || '').slice(0, 300) }).slice(0, 2000),
      })
    }
  }
  return healed
}

// runStoryboardMaintenance 包装已随 /full 管线删除（2026-10-10 用户拍板）：
// 它唯一调用方是 /full；保存/编辑端点本就直接调 refreshWorldStateIn。

// 拍点时刻重定基（2026-10-12，集29 第3场实证）：actionNote 拍点被写成场次相对时间。
// 判据（三条件同时满足才动，宁可漏修不可误修——auto-fix 是静默维护，修错比不修伤害大）：
//   ① 场内偏移 offset = start_time − 场首镜 start_time > 0（场首镜无偏移可解释）；
//   ② 本镜拍点存在且至少一个 > duration + 容差（确有越界，否则不动）；
//   ③ 全部拍点平移 offset 后都落在 [−容差, duration + 容差]（证实「场次相对」解释成立；
//      平移后仍有越界或负值 = 别的原因，不属于本修复的语义，交回校验器报错人工处理）。
// 只改中文列 action_note（出片英文在编译期现场翻译，中文即唯一源）。
export function autoFixActionBeatTimes(episodeId) {
  const rows = query(
    `SELECT s.id, s.shot_number, s.storyboard_scene_id, s.duration, s.start_time, s.action_note, s.timing_plan_json
       FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
      WHERE ss.episode_id = ? ORDER BY ss.scene_number, s.start_time, s.id`,
    [episodeId]
  )
  const grace = Number(config.storyboard?.beatTimeGraceSec) || 0
  const fixed = []
  let sceneKey = null
  let sceneStart = 0
  for (const row of rows) {
    if (row.storyboard_scene_id !== sceneKey) {
      sceneKey = row.storyboard_scene_id
      sceneStart = Number(row.start_time) || 0
    }
    if (timingPlanValue(row.timing_plan_json)) continue
    const duration = Number(row.duration) || 0
    const offset = (Number(row.start_time) || 0) - sceneStart
    const note = String(row.action_note || '')
    if (!duration || offset <= 0 || !note) continue
    const beats = parseActionTimeUpperBounds(note)
    if (!beats.length) continue
    const hasOverflow = beats.some((v) => v > duration + grace)
    const fitsAfterShift = beats.every((v) => v - offset >= -grace && v - offset <= duration + grace)
    // 区间下界保护（2026-10-31）：「7-9s」平移 -8s 会产出「-1-1s」畸形负时间文本——
    // 上界判据看不见区间下界，下界会越零就放弃平移（保守：维持原状，越界报错兜底）。
    const lowersSafe = parseActionTimeLowerBounds(note).every((v) => v - offset >= 0)
    if (!hasOverflow || !fitsAfterShift || !lowersSafe) continue
    const rebased = rebaseActionTimeText(note, offset)
    if (!rebased || rebased === note) continue
    withShotVersionSnapshot(row.id, episodeId, 'auto_fix', 'auto_fix', () => {
      execute('UPDATE shots SET action_note = ? WHERE id = ?', [rebased, row.id])
    })
    fixed.push({ shotId: row.id, shotNumber: row.shot_number, action: 'beat-rebase' })
  }
  return fixed
}
