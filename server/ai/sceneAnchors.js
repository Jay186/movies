
import crypto from 'crypto'
import { query, queryOne, execute, transaction } from '../db.js'
import { chatCompletion } from './doubao.js'
import { SPATIAL_ANCHOR_TYPE, LAYOUT_ANCHOR_TYPE, LAYOUT_ANCHOR_HINT, REVIEW_STATUS, parseElementList, sliceSentence } from './anchorTypes.js'
import { loadGroupLocks, applyGroupLocks, getGroupLockOverview } from './sceneGroupLock.js'
import { bareUrl, parseJsonLoose } from './shared.js'
import { recordAlert, clearAlertsByRef } from './alerts.js'
import { CAMERA_SLOT_NAMES, cameraMatrixPromptText } from './sceneCameraMatrix.js'



const MAX_ELEMENT_COUNT = 5
const MAX_SHARED_ENV_COUNT = 6


const GROUP_ANCHOR_HINT =
  '本空间的「人审基准图」已作为参考图提供：本场景与基准图是同一物理空间，' +
  '各物体的形态、朝向与彼此的相对位置关系必须与基准图连续；' +
  '但透视关系、前后景层次、画面占比、取景范围、视角、机位高度、景别与画面主体占比一律以本场景文字描述为准，严禁照搬基准图的构图；' +
  '光照一致性以随本图注入的组级光照常量（共有环境注记中的光照条目）为准，不由基准图承担；' +
  '光源方向、色温、受光面与背光面关系一律以该组级光照常量为准；' +
  '时段与天气细节仅在不与组级光照常量冲突的范围内以本场景文字描述为准'


export function fingerprintOf(scenes) {
  const h = crypto.createHash('md5')
  // spatial_context 纳入指纹：已确认空间关联属于"场景集内容"，变了就该触发重析（与注释承诺一致）
  for (const s of scenes) h.update(`${s.id}${s.scene_number}${s.title}${s.summary}${s.spatial_context || ''}#`)
  return h.digest('hex')
}

// 分析提示词结构版本：输出结构变化（新增 landmark_relations、光照常量强化为选择性受光关系）时 +1。
// 指纹带版本后，存量剧集的旧指纹自然失配，下次 ensureSceneAnalysis 自动重析一次补齐新字段——
// 不需要手工数据迁移。手动保存场景（episodes.js）也写带版本指纹，保持"手动保存不触发 AI 重析"语义。
// v3（2026-10-30）：新增 camera_slot 标准机位选型（sceneCameraMatrix.js）
// v4（2026-12-21）：门窗开合状态与透过开口可见的另一空间内容不进 elements/relations；组级光照受光对象
//   只写同组各视角共有的结构（ep51 场 1-2 实证："门缝里的瓷砖"被列为必须可见 + 组级光照点名马桶受光
//   → 场景图把厕所门画开 → 出片马桶全露）
const ANALYSIS_PROMPT_VERSION = 4
export function analysisFingerprint(scenes) {
  return `v${ANALYSIS_PROMPT_VERSION}:${fingerprintOf(scenes)}`
}

// 场景页是按「空间组」渲染的：没归组的场景会掉进平铺小卡区，形态和组卡对不上。
// 手动新增或历史遗留的场景可能没有归组（scene_analysis 无行，或 spatial_group 为空）。
// 这里把这类场景兜底补成「一场一组」——组名取场景标题，同名场景自然并成同一组。
// 只补分组、不动指纹（要不要对齐指纹由调用方决定，见 episodes 保存逻辑）。
export function normalizeSceneGrouping(episodeId) {
  const scenes = query(
    'SELECT id, scene_number, title, summary, image_url FROM scenes WHERE episode_id = ? ORDER BY scene_number',
    [episodeId]
  )
  if (!scenes.length) return { grouped: 0 }

  const analyzed = query(
    'SELECT id, scene_id, spatial_group FROM scene_analysis WHERE episode_id = ?',
    [episodeId]
  )
  const bySceneId = new Map(analyzed.map((r) => [r.scene_id, r]))
  // 新增行沿用本剧集已有指纹，避免插出指纹不一致的行导致下次误判「场景变了」
  const analyzedFp = analyzed.length
    ? String(queryOne('SELECT fingerprint FROM scene_analysis WHERE episode_id = ? LIMIT 1', [episodeId])?.fingerprint || '')
    : ''

  let grouped = 0
  for (const s of scenes) {
    const row = bySceneId.get(s.id)
    if (String(row?.spatial_group || '').trim()) continue
    const groupName = String(s.title || '').trim() || `场景${s.scene_number}`
    if (row) {
      execute('UPDATE scene_analysis SET spatial_group = ?, scene_number = ? WHERE id = ?', [
        groupName, s.scene_number, row.id,
      ])
    } else {
      execute(
        `INSERT INTO scene_analysis (episode_id, scene_id, scene_number, spatial_group, spatial_role, props_json, elements_json, shared_env_json, fingerprint)
         VALUES (?, ?, ?, ?, '', '[]', '[]', '[]', ?)`,
        [episodeId, s.id, s.scene_number, groupName, analyzedFp]
      )
    }
    grouped++
  }
  return { grouped }
}

// 解析提取阶段产出的空间关联 JSON（scenes.spatial_context）：{group, role, landmarks}
// 空串/坏 JSON/全空字段一律返回 null，调用方按"无已确认关联"处理
function parseSpatialContext(raw) {
  try {
    const obj = JSON.parse(String(raw || 'null'))
    if (!obj || typeof obj !== 'object') return null
    const ctx = {
      group: String(obj.group || '').trim(),
      role: String(obj.role || '').trim(),
      landmarks: Array.isArray(obj.landmarks) ? obj.landmarks.map((x) => String(x || '').trim()).filter(Boolean) : [],
    }
    return ctx.group || ctx.role || ctx.landmarks.length ? ctx : null
  } catch {
    return null
  }
}

async function analyzeWithLlm(scenes, episodeId) {
  // 提取阶段已确认的空间关联（skill【同空间关联】节产出，scenes.spatial_context JSON）。
  // 分析器从"全量推断"降级为"采用+补全"：已确认字段直接采用，LLM 只推断缺失项与组级共享信息。
  const extractCtx = new Map()
  for (const s of scenes) {
    extractCtx.set(s.id, parseSpatialContext(s.spatial_context))
  }
  const fmtCtx = (s) => {
    const c = extractCtx.get(s.id)
    if (!c || (!c.group && !c.role && !c.landmarks.length)) return ''
    const parts = []
    if (c.group) parts.push(`空间组=${c.group}`)
    if (c.role) parts.push(`组内视角=${c.role}`)
    if (c.landmarks.length) parts.push(`共享地标=${c.landmarks.join('、')}`)
    return `\n【提取时确认的空间关联】${parts.join('；')}`
  }
  const sceneList = scenes
    .map((s) => `【场景${s.scene_number}】(scene_id=${s.id}) ${s.title}\n${s.summary || '（无描述）'}${fmtCtx(s)}`)
    .join('\n\n')

  const messages = [
    {
      role: 'system',
      content: '你是影视美术统筹，负责跨镜头的视觉连续性资产管理。只输出 JSON，不要输出任何解释。',
    },
    {
      role: 'user',
      content:
        `以下是同一集的全部场景（编号/标题/环境描述；部分场景末尾附【提取时确认的空间关联】）：\n\n${sceneList}\n\n` +
        `【优先级规则】场景末尾附有【提取时确认的空间关联】的，其中空间组/组内视角/共享地标是资产提取阶段已确认的关联事实，` +
        `你的输出必须与之逐字一致，不得改动或重新命名；你只负责：①没有该信息的场景（推断其组与视角）；` +
        `②组级的 shared_landmarks 汇总与 shared_env 提取；③检查同组各场视角是否重复，若重复则微调未确认场景的视角措辞。\n` +
        `请完成视觉连续性分析：\n` +
        `1. spatial_group：把发生在同一物理空间的场景归为同组。组名规则：附有【提取时确认的空间关联】的场景，` +
        `组名与其确认值逐字一致（确认值可能是中文，不得改写、翻译或重命名成英文）；` +
        `只有需要你新命名的组才用简短英文 snake_case（如 harbor_pier、palace_hall）。\n` +
        `   判断标准：站在一处能互相看见、或同一地点的不同视角/不同高度/内外关系，都算同组；剧情上完全无关的地点各自成组。\n` +
        `   每个场景都必须有组名（独立空间也要给唯一组名），不允许为空。\n` +
        `2. spatial_role：每个场景在其组内的具体位置或视角，用中文短语（如"殿前丹墀仰望主座""后罩房东头临窗远眺"）。\n` +
        `3. shared_landmarks（场景固定大型物体）：全集中**在 2 个及以上场景重复出现、外观必须保持一致**、且**角色不与之互动的**固定物体——\n` +
        `   即构成空间本身的、角色只"存在其中"而不施加动作的组成部分：建筑结构、地形、大型植物、固定设施（如岩壁、石阶、门洞、古树、井台）。\n` +
        `   【判定标准】同时满足三条才列：① 不可移动；② 大型（不是能拿在手里的小物件）；③ **角色不与之发生动作**（仅位于/站在/倚靠不算动作）。\n` +
        `   不列天气/光照/水面等泛化环境；名字用简短中文（2~6 字）。\n` +
        `   【范围边界】本任务只提取「角色不与之互动的固定大型物体」；**角色会拿起、使用、操作、踩踏、乘坐、破坏的物件**（无论大小，含桥、船、大型载具）不属于本任务范围（由道具资产单独管理），一律不列。\n` +
        `   ⚠️ 判据是「角色碰没碰」，不是「它大不大」：一座被角色踩上去、踩塌的桥是道具，不是本任务的对象。\n` +
        `4. 每个场景的 landmarks：该场景描述中实际出现的、属于 shared_landmarks 的固定大型物体，名称必须与 shared_landmarks 完全一致。\n` +
        `5. 每个场景的 elements：**该场景描述里明文写了、且必须在画面上看得见**的要素，用 2~6 字中文短语，\n` +
        `   按重要性排序，最多 5 条（如"清晨浓雾""褪色门匾""半塌土墙"）。\n` +
        `   只列**描述里真实写了的**，严禁推断或补充；描述没提的一律不得列入。\n` +
        `   判断标准：一条要素若在画面中缺失，这场景就画错了 —— 只有这样的才列。\n` +
        `   ⚠️ **天气与大气现象只要写了就必须列**（雾/云/雨/雪/风/水汽/天光/日晒/光线）：\n` +
        `   这类词最容易被当成"只是氛围"而被省略，而它们恰恰是最常丢的——描述写了雾，就必须画得出雾。\n` +
        `   ⚠️ 描述里写了**具体数量或形态**的，要连形态一起写进短语（"断成两截"→"断成两截的石碑"，\n` +
        `   "爬满整面墙"→"爬满墙的枯藤"）——只写"碑"等于把形态信息丢了。\n` +
        `   ⚠️ **门窗等可开合物的开合状态（开/关/虚掩/留缝）不进 elements；透过门窗缝隙、洞口、开口看到的另一个空间里的东西\n` +
        `   （如"门缝里的瓷砖""门内可见的马桶"）也不进 elements**。场景图是这个空间的固定结构底图，开合状态是某一镜的状态，\n` +
        `   由镜头文字决定；把"门缝里能看到另一空间"列成必须可见，等于强迫场景图把门画开。门本身照列（如"白色平板厕所门"）。\n` +
        `6. 每组（spatial_group）的 shared_env：**同组所有场景共享**的环境特征，用 2~8 字中文短语，最多 6 条。\n` +
        `   从组内各场描述的交集与空间常识中提取属于该地点本身的稳定特征：植被、地质、水体、色调倾向、标志性地形。\n` +
        `   只写"这个地方长什么样"，不写只在某一场出现的天气/时段，不写可移动器物（可移动器物不属于本任务范围）。\n` +
        `   ⚠️ 判断"是否共享"看的是**这个地点本身有没有**，不是"每场都写了没有"：\n` +
        `   某场若明确写了"这里没有雾"（如"院内无雾"），说明雾是该地点的**局部现象**，不得进组卡；\n` +
        `   而植被/地质这类实存特征，哪怕某一场的描述只字未提，也照样进组卡——\n` +
        `   某场没提不代表那个地方没有，那一片山墙不会因为某一镜没写就没有爬藤。\n` +
        `   举例：某组是滨海场景，则"白色沙滩""沿岸礁石""明亮暖色调"都应列出——它们属于该地点，不随场次改变；\n` +
        `   某组是古宅场景，则"青砖灰瓦""木质门廊""暗暖色调"同样都应列出——规则与题材无关。\n` +
        `7. 【必需】每组 shared_env 必须包含且仅包含一条组级光照常量，固定格式：\n` +
        `   "光照｜{时段}；主光源{方向+色温+强度}；{受光对象与背光对象}"\n` +
        `   第三段必须写明**哪些具体对象被照亮、哪些处于阴影**（选择性受光关系），例如：\n` +
        `   "光照｜黄昏；主光源西侧窗棂斜阳，暖橙；窗台与书桌受光明亮，房间深处与地面处于阴影"。\n` +
        `   只写"低处处于阴影"这类笼统话不合格——描述里写了"某处被阳光照亮"的，受光对象必须点名到具体物体，\n` +
        `   该受光对象是同组光效的情绪焦点，漏掉等于把光画没。\n` +
        `   受光对象只写**同组各视角都能看到的共享结构或地标**（墙、顶、门窗、柜体等）；只属于组内某一场、\n` +
        `   被墙或关着的门隔开、从别的视角看不见的物件，不写入组级光照——组级常量会注入同组每一场的出图提示词，\n` +
        `   把隔壁空间的物件写成"受光明亮"，等于要求每一场都把它画出来。\n` +
        `   归并裁决规则：同组场景处于同一物理空间、同一时刻，光照常量全组唯一——组内各场描述矛盾时\n` +
        `   （如一场写"阴天散射"一场写"对岸阳光"），以剧本同一时刻与空间物理为准裁决：有明确光源动机的版本优先，\n` +
        `   阳光只照亮高处时低处必须写阴影。该条目会原样注入同组所有场景的生图提示词，是同组光照一致性的唯一事实源。\n` +
        `8. 每组（spatial_group）的 landmark_relations：组内地标之间、地标与空间方位之间的**相对位置与朝向关系**，\n` +
        `   每条一句简短中文陈述，只说一个关系（如"山门正对石阶路的尽头""古井位于后院中央，井口朝向正屋"）。\n` +
        `   只写场景描述里明文写了、或可由描述直接推出的关系；描述没有明确关系时该组输出空数组，严禁虚构。\n` +
        `   ⚠️ 重点检查：跨场景出现的地标，它"在哪一侧、朝向哪边、与谁相连"——这类关系画反，整组场景图全部报废。\n` +
        `   ⚠️ **不写门窗的开合状态，也不写"可透过门缝/窗口看见另一空间"这类可见关系**（它随开合状态变化，不是固定结构）。\n` +
        `   门作为地标只写它的固定位置与朝向（如"厕所门在客厅东侧，门扇向内开向厕所"）。\n` +
        `   ⚠️ 以上示例只演示格式，与本剧本无关：严禁把示例中的物体、方位或关系写进输出。\n` +
        `   这些句子会注入布局示意图与同组各场的生图提示词，是同组空间一致性的硬事实。\n` +
        `9. 每个场景的 camera_slot：从下方标准摄影机矩阵中**逐字选一个**最贴合该场 spatial_role 视角的机位名，\n` +
        `   严禁自造机位名、严禁改写机位名；同组各场尽量选不重复的机位（一组最多 9 场，超过时可重复）。\n` +
        `   选型判据：该场的观察位置与观看方向（站在哪、朝哪看、什么高度），不是场景里有什么物体。\n` +
        `   标准摄影机矩阵（按空间类型分表，机位名｜说明）：\n${cameraMatrixPromptText()}\n\n` +
        `输出 JSON（严格遵守此结构）：\n` +
        `{"scenes":[{"scene_id":数字,"spatial_group":"...","spatial_role":"...","camera_slot":"...","landmarks":["..."],"elements":["..."]}],` +
        ` "shared_landmarks":["..."],"shared_env":{"组名":["..."]},"landmark_relations":{"组名":["..."]}}`,
    },
  ]

  const text = await chatCompletion(messages, {
    responseFormat: { type: 'json_object' },
    temperature: 0.2,
    maxTokens: 4000,
    usageContext: { task: 'scene_anchor_analysis', episodeId },
  })

  let parsed
  try {
    parsed = parseJsonLoose(text)
  } catch {
    throw new Error('LLM 场景分析返回非 JSON')
  }
  return validateAnalysis(parsed, scenes)
}

function validateAnalysis(parsed, scenes) {
  const validIds = new Set(scenes.map((s) => s.id))
  const rows = []

  const landmarkSet = new Set()
  if (Array.isArray(parsed?.shared_landmarks)) {
    for (const p of parsed.shared_landmarks) {
      const name = String(p || '').trim()
      if (name) landmarkSet.add(name)
    }
  }
  if (Array.isArray(parsed?.scenes)) {
    for (const r of parsed.scenes) {
      if (!Array.isArray(r?.landmarks)) continue
      for (const p of r.landmarks) {
        const name = String(p || '').trim()
        if (name) landmarkSet.add(name)
      }
    }
  }

  for (const r of Array.isArray(parsed?.scenes) ? parsed.scenes : []) {
    const sceneId = Number(r?.scene_id)
    if (!validIds.has(sceneId)) continue
    rows.push({
      scene_id: sceneId,
      spatial_group: String(r?.spatial_group || '').trim(),
      spatial_role: String(r?.spatial_role || '').trim(),
      // 标准机位选型：只收矩阵内机位名，表外输出一律作废回空（消费端按无机位兜底）
      camera_slot: CAMERA_SLOT_NAMES.has(String(r?.camera_slot || '').trim()) ? String(r.camera_slot).trim() : '',
      landmarks: (Array.isArray(r?.landmarks) ? r.landmarks : [])
        .map((p) => String(p || '').trim())
        .filter((p) => p && landmarkSet.has(p)),
      elements: parseElementList(JSON.stringify(Array.isArray(r?.elements) ? r.elements : [])).slice(0, MAX_ELEMENT_COUNT),
    })
  }
  for (const s of scenes) {
    if (!rows.some((r) => r.scene_id === s.id)) {
      rows.push({ scene_id: s.id, spatial_group: '', spatial_role: '', camera_slot: '', landmarks: [], elements: [] })
    }
  }

  const liveGroups = new Set(rows.map((r) => r.spatial_group).filter(Boolean))
  const sharedEnv = {}
  const rawEnv = parsed?.shared_env && typeof parsed.shared_env === 'object' ? parsed.shared_env : {}
  for (const [g, list] of Object.entries(rawEnv)) {
    const name = String(g || '').trim()
    if (!name || !liveGroups.has(name)) continue
    // shared_env 放宽到 80 字：组级光照常量条目（固定前缀"光照｜"）需要容纳时段+光源+受光状态，
    // 48 字曾把常量截成半截话（"…低处冰河与谷底隐在阴"），消费端吃到的是残句
    const cleaned = parseElementList(JSON.stringify(Array.isArray(list) ? list : []), 80).slice(0, MAX_SHARED_ENV_COUNT)
    if (cleaned.length) sharedEnv[name] = cleaned
  }

  // 组级空间关系硬事实：短句（每条≤60字），只对当前生效的组保留；为空是合法输出（描述没写关系时不虚构）
  const relations = {}
  const rawRelations = parsed?.landmark_relations && typeof parsed.landmark_relations === 'object' ? parsed.landmark_relations : {}
  for (const [g, list] of Object.entries(rawRelations)) {
    const name = String(g || '').trim()
    if (!name || !liveGroups.has(name)) continue
    const cleaned = parseElementList(JSON.stringify(Array.isArray(list) ? list : []), 60).slice(0, MAX_SHARED_ENV_COUNT)
    if (cleaned.length) relations[name] = cleaned
  }

  return { rows, sharedEnv, relations }
}

// 场景名 → scene_analysis.spatial_group（跨空间场景挂载判据的事实源，供分镜契约校验器
// 的 context.sceneGroups 使用）。必须与出片侧同源（generate-image.js → resolveSceneSpatialGroup
// 读本表本列）；纯 SELECT，不调 ensureSceneAnalysis（async + 可能触发 LLM + 写库）。
// 抽成单一实现：此前该查询在 QC/出片/扫描三处各写一份，任一处漏接线都会让「跨空间挂载」
// 这条判据静默失效（校验器改报 SCENE_GROUP_CONTEXT_MISSING）。
export function loadSceneSpatialGroups(episodeId) {
  const map = new Map()
  try {
    const rows = query(
      'SELECT sc.title AS title, sa.spatial_group AS spatial_group FROM scenes sc JOIN scene_analysis sa ON sa.scene_id = sc.id WHERE sc.episode_id = ?',
      [episodeId],
    )
    for (const r of rows || []) {
      map.set(String(r.title).trim(), String(r.spatial_group || '').trim())
    }
  } catch (e) {
    console.warn('[sceneAnchors] 读取场景空间分组失败，跨空间挂载校验将跳过:', e.message)
  }
  return map
}

const analysisInFlight = new Map()

export function ensureSceneAnalysis(episodeId, { force = false } = {}) {
  const key = `${episodeId}:${force ? 'force' : 'auto'}`
  const running = analysisInFlight.get(key)
  if (running) return running
  const task = runEnsureSceneAnalysis(episodeId, { force })
    .finally(() => { analysisInFlight.delete(key) })
  analysisInFlight.set(key, task)
  return task
}

// ───────────── 提取确认分组对账（缓存命中分支的零 LLM 自愈） ─────────────
// 病根：分析 LLM 曾把提取判同组的场景改名拆组（ep41「狮区」被拆成「动物园狮区」+「狮区」），
// 写入侧覆盖不变式只在重析真正跑起来时生效；而分析指纹只含场景内容、不含分组结果，
// 修复前落库的坏分组永远命中缓存，不自愈。本函数补上这个断点：
// 未锁定场景若「提取确认组(spatial_context.group)」与「落库组(scene_analysis.spatial_group)」
// 不一致，直接对齐确认值——与写入侧覆盖不变式同一权威序：提取确认 > 分析 LLM。
// 锁语义不变（用户锁定最优先）：锁定场景不改，但矛盾必须大声报告，不能静默钉死。
// 组名「独立空间」与写入侧（assetPipeline 落库归一）同规则换成场景标题，
// 防一集多个独立场景被字面量同名并成一组、被迫共享参考图。
const lockContradictionAlerted = new Set()

export function reconcileExtractConfirmedGroups(episodeId, scenes) {
  const locks = loadGroupLocks(episodeId, { query, queryOne })
  let fixed = 0
  const contradictions = []
  for (const s of scenes) {
    const ctx = parseSpatialContext(s.spatial_context)
    if (!ctx?.group) continue
    let confirmedGroup = ctx.group
    if (confirmedGroup === '独立空间') confirmedGroup = String(s.title || '').trim() || confirmedGroup
    const row = queryOne(
      'SELECT id, spatial_group FROM scene_analysis WHERE episode_id = ? AND scene_id = ?',
      [episodeId, s.id]
    )
    if (!row) continue
    if (String(row.spatial_group || '').trim() === confirmedGroup) continue
    if (locks.has(Number(s.id))) {
      contradictions.push({
        sceneId: Number(s.id),
        title: String(s.title || ''),
        lockedGroup: String(row.spatial_group || ''),
        confirmedGroup,
      })
      continue
    }
    execute('UPDATE scene_analysis SET spatial_group = ? WHERE id = ?', [confirmedGroup, row.id])
    fixed++
  }
  if (fixed) {
    // 组名对齐可能让旧组名消失：清掉指向不存在组名的布局锚及其历史，
    // 与重析路径末尾的孤儿锚清理同口径（缺了会把失效基准当有效用）
    execute(
      `DELETE FROM scene_anchors WHERE episode_id = ? AND anchor_type = '${LAYOUT_ANCHOR_TYPE}'
       AND anchor_key NOT IN (SELECT DISTINCT spatial_group FROM scene_analysis WHERE episode_id = ? AND TRIM(spatial_group) != '')`,
      [episodeId, episodeId]
    )
    execute(
      `DELETE FROM layout_anchor_history WHERE episode_id = ? AND spatial_group NOT IN (SELECT DISTINCT spatial_group FROM scene_analysis WHERE episode_id = ? AND TRIM(spatial_group) != '')`,
      [episodeId, episodeId]
    )
    console.log(`[sceneAnchors] 提取确认分组对账：${fixed} 场组名已对齐提取确认值（episode=${episodeId}）`)
  }
  for (const c of contradictions) {
    const key = `${episodeId}:${c.sceneId}:${c.lockedGroup}:${c.confirmedGroup}`
    if (lockContradictionAlerted.has(key)) continue
    lockContradictionAlerted.add(key)
    console.warn(`[sceneAnchors] 分组矛盾：场景「${c.title}」锁定组「${c.lockedGroup}」≠ 提取确认组「${c.confirmedGroup}」（锁定优先未改动）`)
    recordAlert({
      level: 'warn', source: 'group-lock-contradiction', episodeId,
      message: `场景「${c.title}」的锁定分组「${c.lockedGroup}」与提取确认的空间组「${c.confirmedGroup}」不一致（锁定优先，保持不动）。若确认值才对：解锁该组后重新分析/重新提取资产即可并回同组。`,
    })
  }
  return { fixed, contradictions }
}

// —— 告警"一键修"动作（2026-11-01，C 端从告知升级为解决）——
// 告警的归宿应是：平台能修的静默修；能一键修的给按钮（本函数组）；需要用户创作的给直达入口；
// 无动作的内部化。修复后清告警用 clearAlertsByRef 的**删除**口径而非标记处置：
// "已修复"与"已知悉"语义不同——标记处置的知悉抑制会吞掉修复后同类问题的新告警，
// 删除后复发可正常重新可见（与 db.js 启动清扫、clearStaleProcessAlerts 同一取舍）。

// 清理指向已不存在场景的分组锁定（sceneIdRemap 告警的"待人工处置"项 / 孤儿锁定矛盾的历史残留）。
// 删除后跑一次提取确认分组对账：无存活矛盾时一并清掉 group-lock-contradiction 未处置告警。
// 幂等：重复调用第二轮 removed=0。
export function cleanupOrphanSceneGroupLocks(episodeId) {
  const orphans = query(
    `SELECT id, scene_id, spatial_group FROM scene_group_locks
     WHERE episode_id = ? AND scene_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM scenes sc WHERE sc.id = scene_group_locks.scene_id)`,
    [episodeId]
  )
  if (orphans.length) {
    execute(
      `DELETE FROM scene_group_locks WHERE id IN (${orphans.map(() => '?').join(',')})`,
      orphans.map((o) => o.id)
    )
    console.log(`[sceneAnchors] 清理失效分组锁定：${orphans.length} 行（episode=${episodeId}，指向已删除场景）`)
  }
  const scenes = query(
    'SELECT id, scene_number, title, summary, image_url, spatial_context FROM scenes WHERE episode_id = ? ORDER BY scene_number',
    [episodeId]
  )
  let liveContradictions = []
  try {
    liveContradictions = reconcileExtractConfirmedGroups(episodeId, scenes).contradictions || []
  } catch (e) {
    // 对账失败时保守处理：不清理矛盾类告警（宁可多提醒，不可静默吞掉真矛盾）
    console.warn('[sceneAnchors] 清理失效锁定后的分组对账失败（保留矛盾类告警）:', e.message)
  }
  clearAlertsByRef('episode', episodeId, { sources: ['sceneIdRemap'] })
  if (!liveContradictions.length) {
    clearAlertsByRef('episode', episodeId, { sources: ['group-lock-contradiction'] })
  }
  return { removed: orphans.length, liveContradictions: liveContradictions.length }
}

// 组级光照重析后的告警核销：本集所有 scene_analysis 的 shared_env 都含「光照｜」条目时，
// group-lighting-missing 的条件已客观消失，清掉未处置告警。判据与发射侧（missingLighting
// 的 startsWith 检查）同一口径；无 scene_analysis 行时不核销（无法证明，宁多提醒）。
export function clearLightingAlertsIfResolved(episodeId) {
  const rows = query('SELECT shared_env_json FROM scene_analysis WHERE episode_id = ?', [episodeId])
  if (!rows.length) return false
  for (const r of rows) {
    let env = []
    try { env = JSON.parse(String(r.shared_env_json || '[]')) } catch { env = [] }
    const lit = Array.isArray(env) && env.some((x) => String(x).startsWith('光照｜'))
    if (!lit) return false
  }
  clearAlertsByRef('episode', episodeId, { sources: ['group-lighting-missing'] })
  return true
}

async function runEnsureSceneAnalysis(episodeId, { force = false } = {}) {
  const scenes = query(
    'SELECT id, scene_number, title, summary, image_url, spatial_context FROM scenes WHERE episode_id = ? ORDER BY scene_number',
    [episodeId]
  )
  if (!scenes.length) return { ok: false, reason: 'no_scenes', sceneCount: 0 }

  const fp = analysisFingerprint(scenes)
  const cur = queryOne('SELECT fingerprint FROM scene_analysis WHERE episode_id = ? LIMIT 1', [episodeId])
  if (!force && cur?.fingerprint === fp) {
    // 缓存命中也要对账：分组矛盾（改名/拆组）不随指纹暴露，这里零成本纠正 + 可见化。
    // 失败降级为原样返回，不影响主流程。
    let reconciled = { fixed: 0, contradictions: [] }
    try {
      reconciled = reconcileExtractConfirmedGroups(episodeId, scenes)
    } catch (e) {
      console.warn('[sceneAnchors] 提取确认分组对账失败（降级为原样返回）:', e.message)
    }
    return {
      ok: true,
      cached: true,
      sceneCount: scenes.length,
      reconciledGroups: reconciled.fixed,
      lockGroupContradictions: reconciled.contradictions.length,
    }
  }

  const { rows: llmRows, sharedEnv, relations } = await analyzeWithLlm(scenes, episodeId)

  // 键错位修复（ep41 实证：组级 shared_env 落库为空的真根因）：下面两步（覆盖/锁定）都可能改组名，
  // 而 sharedEnv/relations 以 LLM 的组名做键——不改键映射，改名那一刻组级光照常量与空间关系
  // 就在写库 lookup 处落空、被静默替换成空数组。先记下 LLM 原组名，落库前统一改键。
  for (const r of llmRows) r.__origGroup = String(r.spatial_group || '')

  // 提取已确认关联强制覆盖：LLM 只做增量推断，不推翻已确认事实。
  // 无条件不变式——只补空会让 LLM 填错的值直接落库（ep41 狮区被拆成"动物园狮区"/"lion_area"实证）；
  // 确认值存在即覆盖，与 LLM 是否照办提示词无关。锁在此之后应用，用户锁定仍最优先。
  let overridden = 0
  for (const r of llmRows) {
    const ext = parseSpatialContext(scenes.find((s) => s.id === r.scene_id)?.spatial_context)
    if (!ext) continue
    if (ext.group && r.spatial_group !== ext.group) { r.spatial_group = ext.group; overridden++ }
    if (ext.role && r.spatial_role !== ext.role) { r.spatial_role = ext.role; overridden++ }
    if (ext.landmarks.length) r.landmarks = ext.landmarks.slice()
  }
  if (overridden) console.log(`[sceneAnchors] 提取确认值覆盖 LLM 输出 ${overridden} 处（LLM 未遵守逐字保留规则）`)

  const locks = loadGroupLocks(episodeId, { query, queryOne })
  const { rows, lockedCount, changedCount } = applyGroupLocks(llmRows, locks)
  if (lockedCount) {
    console.log(`[sceneAnchors] 分组锁定生效：${lockedCount} 场已锁（其中 ${changedCount} 场纠正了 LLM 的重组）`)
  }

  // 组级事实改键映射：LLM 原组名 → 落库最终组名（覆盖与锁都可能改名）。多旧组合并到同一新组时
  // 条目合并去重；映射冲突（同一旧组名被两场改到不同新组）保留先到者并告警日志。
  const renameMap = new Map()
  for (const r of rows) {
    const orig = String(r.__origGroup || '')
    const finalGroup = String(r.spatial_group || '')
    if (!orig || !finalGroup || orig === finalGroup) continue
    if (renameMap.has(orig) && renameMap.get(orig) !== finalGroup) {
      console.warn(`[sceneAnchors] 组名改键冲突：${orig} 同时映射到 ${renameMap.get(orig)} 与 ${finalGroup}，保留先到者`)
      continue
    }
    renameMap.set(orig, finalGroup)
  }
  const finalGroups = new Set(rows.map((r) => String(r.spatial_group || '').trim()).filter(Boolean))
  const remapGroupKeyed = (obj) => {
    const out = {}
    for (const [k, list] of Object.entries(obj || {})) {
      let target = k
      if (renameMap.has(target)) target = renameMap.get(target)
      if (!finalGroups.has(target)) continue
      if (!out[target]) out[target] = []
      for (const item of Array.isArray(list) ? list : []) {
        const s = String(item || '').trim()
        if (s && !out[target].includes(s)) out[target].push(s)
      }
    }
    return out
  }
  const finalSharedEnv = remapGroupKeyed(sharedEnv)
  const finalRelations = remapGroupKeyed(relations)
  for (const k of Object.keys(finalSharedEnv)) finalSharedEnv[k] = finalSharedEnv[k].slice(0, MAX_SHARED_ENV_COUNT)
  for (const k of Object.keys(finalRelations)) finalRelations[k] = finalRelations[k].slice(0, MAX_SHARED_ENV_COUNT)

  // 组级光照常量必填校验（分析提示词规则 7 的机检）：缺失 = 同组出图失去唯一光照事实源。
  // 不阻断落库（阻断会让整次重析白跑），告警可见化交人工重析补。
  const missingLighting = [...finalGroups].filter((g) => !(finalSharedEnv[g] || []).some((x) => String(x).startsWith('光照｜')))
  if (missingLighting.length) {
    console.warn(`[sceneAnchors] 组级光照常量缺失：${missingLighting.join('、')}（episode=${episodeId}）`)
    recordAlert({
      level: 'warn', source: 'group-lighting-missing', episodeId,
      message: `空间组「${missingLighting.join('、')}」的组级光照常量缺失（shared_env 无「光照｜」条目），同组出图没有统一光照事实源。请重新分析或重新提取资产补齐。`,
    })
  }

  execute('DELETE FROM scene_analysis WHERE episode_id = ?', [episodeId])
  for (const r of rows) {
    const sn = scenes.find((s) => s.id === r.scene_id)?.scene_number || 0
    const env = (r.spatial_group && finalSharedEnv[r.spatial_group]) || []
    const rel = (r.spatial_group && finalRelations[r.spatial_group]) || []
    execute(
      `INSERT INTO scene_analysis (episode_id, scene_id, scene_number, spatial_group, spatial_role, camera_slot, props_json, elements_json, shared_env_json, relations_json, fingerprint)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [episodeId, r.scene_id, sn, r.spatial_group, r.spatial_role, r.camera_slot || '', JSON.stringify(r.landmarks),
        JSON.stringify(r.elements || []), JSON.stringify(env), JSON.stringify(rel), fp]
    )
  }

  // 场景图不再登记 scene 锚（登记了没人读，已按用户决策移除）。
  // 此 DELETE 保留：每次重析顺带清掉历史遗留的 auto 锚（scene/prop 类），
  // 跑几轮后旧垃圾自然清空；layout/spatial 锚是 manual 来源，不受影响。
  execute(`DELETE FROM scene_anchors WHERE episode_id = ? AND source = 'auto'`, [episodeId])

  // 重析后组名可能变了，清理失效的 layout 锚及其历史（组名在当前分组里已不存在）。
  execute(
    `DELETE FROM scene_anchors WHERE episode_id = ? AND anchor_type = '${LAYOUT_ANCHOR_TYPE}'
     AND anchor_key NOT IN (SELECT DISTINCT spatial_group FROM scene_analysis WHERE episode_id = ? AND TRIM(spatial_group) != '')`,
    [episodeId, episodeId]
  )
  execute(
    `DELETE FROM layout_anchor_history WHERE episode_id = ? AND spatial_group NOT IN (SELECT DISTINCT spatial_group FROM scene_analysis WHERE episode_id = ? AND TRIM(spatial_group) != '')`,
    [episodeId, episodeId]
  )

  return { ok: true, cached: false, sceneCount: scenes.length }
}

export async function resolveSceneSpatialGroup(episodeId, sceneId) {
  const empty = { group: '', role: '', sceneNumber: 0 }
  try {
    await ensureSceneAnalysis(episodeId)
  } catch (e) {
    console.warn(`[sceneAnchors] 空间组解析失败（降级为不串行）: ${e.message}`)
    return empty
  }
  const row = queryOne(
    'SELECT spatial_group, spatial_role, scene_number FROM scene_analysis WHERE episode_id = ? AND scene_id = ?',
    [episodeId, sceneId]
  )
  if (!row) return empty
  return {
    group: String(row.spatial_group || '').trim(),
    role: String(row.spatial_role || '').trim(),
    sceneNumber: Number(row.scene_number || 0),
  }
}

export async function listSceneSpatialGroups(episodeId) {
  try {
    await ensureSceneAnalysis(episodeId)
  } catch (e) {
    console.warn(`[sceneAnchors] 空间分组列表查询失败（降级为空）: ${e.message}`)
    return []
  }
  const rows = query(
    `SELECT sa.scene_id, sa.scene_number, sa.spatial_group, sa.spatial_role, COALESCE(s.image_url, '') AS image_url,
            COALESCE(sgr.status, '') AS review_status
     FROM scene_analysis sa
     LEFT JOIN scenes s ON s.id = sa.scene_id
     LEFT JOIN spatial_group_review sgr ON sgr.episode_id = sa.episode_id AND sgr.spatial_group = sa.spatial_group
     WHERE sa.episode_id = ?
     ORDER BY sa.scene_number ASC`,
    [episodeId]
  )
  return rows.map((r) => ({
    sceneId: Number(r.scene_id),
    sceneNumber: Number(r.scene_number || 0),
    spatialGroup: String(r.spatial_group || '').trim(),
    spatialRole: String(r.spatial_role || '').trim(),
    hasImage: String(r.image_url || '').trim() !== '',
    reviewStatus: String(r.review_status || ''),
  }))
}

// —— 组级空间关系的「按场分发」（只读，不改动落库结构）——
// 背景：relations_json 按 spatial_group 冗余在 scene_analysis 每一行（设计意图是「同一套屋子共享同一套空间事实」）。
// 但场景图是**逐场**画的，把全组家具关系整包下发到每一场，会让每场被迫画出别家的东西——
// 本项目第 1 集实证：卧室（场1）提示词里混进「操作台靠墙，吊柜在操作台上方；木门位于玄关正前方」，
// 且措辞是「不得遗漏」(1.35)，出图结果就是**卧室右侧墙上长出一整套厨房橱柜**；厨房则被迫画出床。
// Skill 口径（three-list-extraction.md §二·2 / §六；asset-rules.md §六）：
//   场景描述只写**本场**的空间结构与陈设，能搬走的归道具且不重复展开——陈设清单是逐场独立的。
// 判定方法：每条关系按「2 字片段与本场物体词表的重合度」打分，判给重合度最高的那一场；
//   ① 同分（这条确实描述跨场结构）→ 多场共有，以保跨场连续；
//   ② 全组都 0 分（判不出归属）→ 保留原样，避免静默丢孤立信息。
const RELATION_STRIP_RE = /[，,。；;、：:（）()「」【】《》\s]/g

function relationFragments(rel) {
  const s = String(rel || '').replace(RELATION_STRIP_RE, '')
  const out = []
  for (let i = 0; i + 2 <= s.length; i++) out.push(s.slice(i, i + 2))
  return out
}

function scoreRelationForTokens(rel, tokens) {
  const r = String(rel || '').replace(RELATION_STRIP_RE, '')
  if (!r) return 0
  let score = 0
  // 片段级：关系里的每个 2 字片段，凡被本场某个物体词含住 → +1
  for (const f of relationFragments(r)) {
    if (tokens.some((t) => t.includes(f))) score += 1
  }
  // 整词级：本场物体词整体出现在关系里 → 加权 +3（如「木门」关系 vs 玄关的「木门」）
  for (const t of tokens) {
    if (t.length >= 2 && r.includes(t)) score += 3
    else if (t.length === 1 && r.includes(t)) score += 1
  }
  return score
}

export function distributeGroupRelations(episodeId) {
  const map = new Map()
  const parse = (raw) => {
    try {
      const v = JSON.parse(raw || '[]')
      return Array.isArray(v) ? v.map((x) => String(x || '').trim()).filter(Boolean) : []
    } catch { return [] }
  }
  try {
    const rows = query(
      `SELECT sa.scene_id AS scene_id, sa.spatial_group AS spatial_group,
              sa.relations_json AS relations_json, sa.elements_json AS elements_json, sa.props_json AS props_json,
              s.title AS title, s.prop_names AS prop_names
         FROM scene_analysis sa
         JOIN scenes s ON s.id = sa.scene_id
        WHERE sa.episode_id = ?`,
      [episodeId]
    )
    const scenes = (rows || []).map((r) => ({
      sceneId: Number(r.scene_id),
      group: String(r.spatial_group || '').trim(),
      relations: parse(r.relations_json),
      tokens: [String(r.title || '').trim(), ...parse(r.elements_json), ...parse(r.props_json), ...parse(r.prop_names)]
        .map((x) => String(x || '').trim()).filter(Boolean),
    }))
    for (const sc of scenes) map.set(sc.sceneId, sc.relations)

    for (const sc of scenes) {
      if (!sc.relations.length || !sc.group) continue
      const peers = scenes.filter((o) => o.group === sc.group)
      if (peers.length <= 1) continue
      const selfIdx = peers.indexOf(sc)
      const kept = []
      for (const rel of sc.relations) {
        const scores = peers.map((o) => scoreRelationForTokens(rel, o.tokens))
        const max = Math.max(...scores)
        if (max <= 0 || scores[selfIdx] === max) kept.push(rel)
      }
      if (kept.length !== sc.relations.length) {
        console.log(
          `[sceneAnchors] 场景#${sc.sceneId} 空间关系按场分发：${sc.relations.length} 条 → 保留 ${kept.length} 条`
        )
      }
      map.set(sc.sceneId, kept)
    }
  } catch (e) {
    console.warn('[sceneAnchors] 空间关系按场分发失败（退回整包）:', e.message)
    map.clear()
  }
  return map
}

export async function buildAnchorRefsForScene(episodeId, sceneId) {
  const empty = { refs: [], promptHints: [], anchors: [], elements: [], sharedEnv: [], relations: [], spatialRole: '' }
  try {
    await ensureSceneAnalysis(episodeId)
  } catch (e) {
    console.warn(`[sceneAnchors] 场景分析失败（降级为无锚点）: ${e.message}`)
    return empty
  }

  const row = queryOne('SELECT * FROM scene_analysis WHERE episode_id = ? AND scene_id = ?', [episodeId, sceneId])
  if (!row) return empty

  const elements = parseElementList(row.elements_json)
  // 对齐写入侧 80 字上限：光照常量条目（"光照｜…"）默认 24 字会被截成半句，
  // 并经分镜锚注入快照（buildShotAnchorInjection）流入出片提示词
  const sharedEnv = parseElementList(row.shared_env_json, 80)
  // 组级关系先按「本场有没有这些东西」分发，避免把别家的家具硬塞进这场（见 distributeGroupRelations）
  const rawRelations = parseElementList(row.relations_json, 60)
  const relations = (() => {
    try {
      const distributed = distributeGroupRelations(episodeId)
      if (distributed.has(Number(sceneId))) return distributed.get(Number(sceneId))
    } catch (e) {
      console.warn('[sceneAnchors] 空间关系按场分发失败（退回整包）:', e.message)
    }
    return rawRelations
  })()

  const refs = []
  const promptHints = []
  const anchors = []

  if (row.spatial_group) {
    // confirmed = 0 表示用户已停用该组的布局图参考：整段跳过，
    // refs / hint / anchors 都不带它，下游提示词与质检上下文随之自动一致。
    const la = queryOne(
      `SELECT anchor_key, image_url FROM scene_anchors
       WHERE episode_id = ? AND anchor_type = '${LAYOUT_ANCHOR_TYPE}' AND anchor_key = ?
         AND confirmed = 1`,
      [episodeId, row.spatial_group]
    )
    const laImg = bareUrl(la?.image_url)
    if (laImg) {
      refs.push(laImg)
      promptHints.push(LAYOUT_ANCHOR_HINT)
      anchors.push({ type: LAYOUT_ANCHOR_TYPE, key: la.anchor_key, image: laImg, role: '空间布局示意图' })
    }
  }

  if (row.spatial_group) {
    const ga = queryOne(
      `SELECT anchor_key, scene_id, scene_number, image_url FROM scene_anchors
       WHERE episode_id = ? AND anchor_type = '${SPATIAL_ANCHOR_TYPE}' AND anchor_key = ?
         AND source = 'manual' AND confirmed = 1`,
      [episodeId, row.spatial_group]
    )
    const gaImg = bareUrl(ga?.image_url)
    if (gaImg) {
      refs.push(gaImg)                       
      promptHints.push(GROUP_ANCHOR_HINT)
      anchors.push({ type: SPATIAL_ANCHOR_TYPE, key: ga.anchor_key, image: gaImg, role: '人审基准图' })
    }
  }

  // 参考图只保留「布局图（开关控制）+ 人审基准图（手动确认的那一张）」。
  // 不再自动拼装同组邻场图与道具图——那套「自动滚雪球」会造成种子不可控、
  // 参考图上限随入口漂移、以及把固定地标误当道具匹配等问题，已按用户决策移除。

  return {
    refs, promptHints, anchors,
    elements, sharedEnv, relations,
    spatialRole: String(row.spatial_role || '').trim(),
    // 标准机位名（scene-grid-template 摄影机矩阵选型）：单场出图与组图同源消费
    cameraSlot: String(row.camera_slot || '').trim(),
  }
}

export async function buildShotAnchorInjection({ episodeId, sceneNames = [] } = {}) {
  // 分镜出图的空间锚注入：按镜头场景名（shot.scene_assets 解析结果，前者优先）
  // 命中 scenes 表首个场景，取其已确认人审基准图 + 启用中的布局图。
  // 快照不含 budget/degraded，由调用方按实际注入结果补记。
  const names = (Array.isArray(sceneNames) ? sceneNames : []).map((n) => String(n || '').trim()).filter(Boolean)
  const empty = {
    sceneId: 0, sceneTitle: '', group: '',
    baselineUrl: '', layoutUrl: '',
    promptHints: [], elements: [], sharedEnv: [], snapshot: null,
  }
  if (!episodeId || !names.length) return empty

  const rows = query(
    `SELECT id, title FROM scenes WHERE episode_id = ? AND title IN (${names.map(() => '?').join(',')})`,
    [episodeId, ...names]
  )
  let scene = null
  for (const n of names) {
    scene = rows.find((r) => r.title === n)
    if (scene) break
  }
  if (!scene) return empty

  const built = await buildAnchorRefsForScene(episodeId, Number(scene.id))
  const anchors = built.anchors || []
  const baseline = anchors.find((a) => a.type === SPATIAL_ANCHOR_TYPE)
  const layout = anchors.find((a) => a.type === LAYOUT_ANCHOR_TYPE)
  const baselineUrl = baseline?.image || ''
  const layoutUrl = layout?.image || ''

  return {
    sceneId: Number(scene.id),
    sceneTitle: scene.title,
    group: baseline?.key || '',
    baselineUrl,
    layoutUrl,
    promptHints: built.promptHints || [],
    elements: built.elements || [],
    sharedEnv: built.sharedEnv || [],
    snapshot: {
      version: 1,
      generated_at: new Date().toISOString(),
      scene: {
        scene_id: Number(scene.id),
        title: scene.title,
        group: baseline?.key || '',
        baseline_url: baselineUrl,
        layout_url: layoutUrl,
      },
      elements: built.elements || [],
      shared_env: built.sharedEnv || [],
    },
  }
}

// ───────────── 组名漂移的锚对账（spatial 锚跟随分组，不再留孤儿） ─────────────
// 病根：spatial 锚以「组名」为键。重析/对账把组名改掉之后，旧锚不会自己跟着走，
// 就永久变成孤儿——图还在磁盘、出图却永远引用不到，界面只能一直报「已失效」等人工清理。
// 本函数按「锚当初指向的场景现在归哪组」把锚迁到新组名，并把同一组的多条历史基准合并成一条
// （保留评审更新更晚的那条，其余只删记录不删图片文件）。
// 另维持一条不变式：review 非 confirmed 的组不保留锚——否则界面说「没定基准」、出图却在用。
export function reconcileGroupAnchors(episodeId) {
  const ep = Number(episodeId)
  const stats = { migrated: 0, dropped: 0, unconfirmed: 0 }
  if (!Number.isFinite(ep) || ep <= 0) return stats

  const groupRows = query(
    "SELECT scene_id, spatial_group FROM scene_analysis WHERE episode_id = ? AND TRIM(COALESCE(spatial_group, '')) != ''",
    [ep]
  ) || []
  if (!groupRows.length) return stats
  const liveGroups = new Set(groupRows.map((r) => String(r.spatial_group || '').trim()))
  const groupOfScene = new Map(groupRows.map((r) => [Number(r.scene_id), String(r.spatial_group || '').trim()]))

  const anchors = query(
    `SELECT id, anchor_key, scene_id, image_url, created_at FROM scene_anchors
     WHERE episode_id = ? AND anchor_type = '${SPATIAL_ANCHOR_TYPE}' AND source = 'manual' AND confirmed = 1`,
    [ep]
  ) || []
  if (!anchors.length) return stats

  const reviews = new Map(
    (query(
      'SELECT spatial_group, status, baseline_image_url, updated_at FROM spatial_group_review WHERE episode_id = ?',
      [ep]
    ) || []).map((r) => [String(r.spatial_group || '').trim(), r])
  )

  // ① 状态一致性：没有 confirmed 评审行的组，基准锚不成立
  const alive = []
  for (const a of anchors) {
    const key = String(a.anchor_key || '').trim()
    const review = reviews.get(key)
    if (review && review.status === REVIEW_STATUS.CONFIRMED) {
      alive.push(a)
      continue
    }
    execute('DELETE FROM scene_anchors WHERE id = ?', [a.id])
    stats.unconfirmed++
  }
  if (!alive.length) return stats

  // ② 孤儿锚按「场景当前归属组」迁移；同组多条时保留评审更新更晚的一条
  const orphans = alive.filter((a) => !liveGroups.has(String(a.anchor_key || '').trim()))
  if (!orphans.length) return stats
  const claimed = new Set(
    alive.filter((a) => liveGroups.has(String(a.anchor_key || '').trim())).map((a) => String(a.anchor_key).trim())
  )
  const rankOf = (a) => String(reviews.get(String(a.anchor_key || '').trim())?.updated_at || a.created_at || '')
  orphans.sort((x, y) => {
    const rx = rankOf(x)
    const ry = rankOf(y)
    if (rx !== ry) return rx < ry ? 1 : -1
    return Number(y.id) - Number(x.id)
  })

  for (const a of orphans) {
    const key = String(a.anchor_key || '').trim()
    const target = groupOfScene.get(Number(a.scene_id))
    // 场景已删/未归组：真孤儿，留给人工清理
    if (!target) continue

    const targetReview = reviews.get(target)
    // 目标组被明确跳过（用户不要基准），或已有更权威的基准：这条属于历史副本，合并掉
    if ((targetReview && targetReview.status === REVIEW_STATUS.SKIPPED) || claimed.has(target)) {
      execute('DELETE FROM scene_anchors WHERE id = ?', [a.id])
      execute('DELETE FROM spatial_group_review WHERE episode_id = ? AND spatial_group = ?', [ep, key])
      stats.dropped++
      continue
    }

    const rep = queryOne(
      `SELECT s.id AS scene_id, s.scene_number AS scene_number
       FROM scene_analysis sa JOIN scenes s ON s.id = sa.scene_id
       WHERE sa.episode_id = ? AND sa.spatial_group = ?
       ORDER BY s.scene_number ASC, s.id ASC LIMIT 1`,
      [ep, target]
    ) || {}

    execute('UPDATE scene_anchors SET anchor_key = ? WHERE id = ?', [target, a.id])
    if (targetReview) {
      execute('DELETE FROM spatial_group_review WHERE episode_id = ? AND spatial_group = ?', [ep, key])
    } else {
      execute('UPDATE spatial_group_review SET spatial_group = ? WHERE episode_id = ? AND spatial_group = ?', [target, ep, key])
    }
    // 锚与评审同生共死：迁移后评审必须是 confirmed，且 baseline 与出图读的锚图一致
    execute(
      `UPDATE spatial_group_review
       SET status = '${REVIEW_STATUS.CONFIRMED}', baseline_image_url = ?,
           rep_scene_id = ?, rep_scene_number = ?, updated_at = CURRENT_TIMESTAMP
       WHERE episode_id = ? AND spatial_group = ?`,
      [bareUrl(a.image_url), Number(rep.scene_id) || 0, Number(rep.scene_number) || 0, ep, target]
    )
    claimed.add(target)
    stats.migrated++
  }

  if (stats.migrated || stats.dropped || stats.unconfirmed) {
    console.log(
      `[sceneAnchors] 锚对账（episode=${ep}）：迁移 ${stats.migrated} 条到当前组名、` +
      `合并删除 ${stats.dropped} 条历史基准、清理 ${stats.unconfirmed} 条未确认组的锚`
    )
  }
  return stats
}

// 按提取确认值（scenes.spatial_context.group）对齐尚未锁定的场景组名。
// 「重新锁定分组」是全量修复入口，必须先把组名对齐事实再落锁，否则锁会把漂移名钉死。
// 「独立空间」与写入侧/对账侧同规则换成场景标题，防同集多个独立场景被并成一组。
function alignGroupsToConfirmed(episodeId) {
  const scenes = query(
    'SELECT id, title, spatial_context FROM scenes WHERE episode_id = ?',
    [episodeId]
  ) || []
  let fixed = 0
  for (const s of scenes) {
    const ctx = parseSpatialContext(s.spatial_context)
    if (!ctx?.group) continue
    let confirmed = ctx.group
    if (confirmed === '独立空间') confirmed = String(s.title || '').trim() || confirmed
    const row = queryOne(
      'SELECT id, spatial_group FROM scene_analysis WHERE episode_id = ? AND scene_id = ?',
      [episodeId, s.id]
    )
    if (!row) continue
    if (String(row.spatial_group || '').trim() === confirmed) continue
    execute('UPDATE scene_analysis SET spatial_group = ? WHERE id = ?', [confirmed, row.id])
    fixed++
  }
  return fixed
}

// 当前组已确认人审基准图（bare URL）：供列表接口与出图快照比对「依据是否已变」。
// 与 buildShotAnchorInjection 取基准的口径完全一致（manual + confirmed 的组基准）。
export function currentBaselineUrlForGroup(episodeId, group) {
  if (!episodeId || !group) return ''
  const row = queryOne(
    `SELECT image_url FROM scene_anchors
      WHERE episode_id = ? AND anchor_type = '${SPATIAL_ANCHOR_TYPE}' AND anchor_key = ?
        AND source = 'manual' AND confirmed = 1`,
    [Number(episodeId), String(group)]
  )
  return bareUrl(row?.image_url)
}

export function lockCurrentGrouping(episodeId, opts = {}) {
  // 传 sceneIds 时只锁这些场景（组卡上的「锁定这组」，与 unlockGrouping 对称）；
  // 不传时锁该剧集当前的全部分组（「重新锁定分组」这类全量修复入口）。
  const ids = Array.isArray(opts.sceneIds)
    ? opts.sceneIds.map(Number).filter((n) => Number.isFinite(n) && n > 0)
    : []
  if (!ids.length) {
    // 全量重锁是修复入口：先把组名对齐提取确认值、把旧锚迁到新组名，再重建锁。
    // 顺序不能反——先锁会把 LLM 漂移出的组名钉死，此后「锁优先」让所有对账都失效
    // （ep41 实证：锁住「狮区草地组」，而提取确认的是「动物园狮区」，旧组名的基准锚永远无法自愈）。
    const aligned = alignGroupsToConfirmed(episodeId)
    if (aligned) {
      console.log(`[sceneAnchors] 重新锁定前按提取确认值对齐 ${aligned} 场组名（episode=${episodeId}）`)
    }
    reconcileGroupAnchors(episodeId)
    // 全量重锁 = 用当前分组重建锁，旧锁先清掉，避免残留的旧组名下次重析又覆盖回来
    execute('DELETE FROM scene_group_locks WHERE episode_id = ?', [episodeId])
  }
  const rows = ids.length
    ? query(
      `SELECT scene_id, spatial_group FROM scene_analysis
       WHERE episode_id = ? AND TRIM(spatial_group) != ''
         AND scene_id IN (${ids.map(() => '?').join(',')})`,
      [episodeId, ...ids]
    )
    : query(
      "SELECT scene_id, spatial_group FROM scene_analysis WHERE episode_id = ? AND TRIM(spatial_group) != ''",
      [episodeId]
    )
  if (!rows.length) return { locked: 0, reason: '无可锁的分组（分析未跑或组名为空）' }
  const note = String(opts.note || '人审确认').slice(0, 200)
  let locked = 0
  for (const r of rows) {
    const sid = Number(r.scene_id)
    const g = String(r.spatial_group || '').trim()
    if (!Number.isFinite(sid) || sid <= 0 || !g) continue
    execute(
      `INSERT INTO scene_group_locks (episode_id, scene_id, spatial_group, note)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(episode_id, scene_id) DO UPDATE SET spatial_group = excluded.spatial_group, note = excluded.note`,
      [episodeId, sid, g, note]
    )
    locked++
  }
  console.log(`[sceneAnchors] 已锁定 ${locked} 场的分组（episode=${episodeId}）`)
  return { locked }
}

export function unlockGrouping(episodeId, opts = {}) {
  const ids = Array.isArray(opts.sceneIds)
    ? opts.sceneIds.map(Number).filter((n) => Number.isFinite(n) && n > 0)
    : []
  if (!ids.length) {
    const before = queryOne('SELECT COUNT(*) AS c FROM scene_group_locks WHERE episode_id = ?', [episodeId])
    execute('DELETE FROM scene_group_locks WHERE episode_id = ?', [episodeId])
    return { removed: Number(before?.c || 0) }
  }
  execute(
    `DELETE FROM scene_group_locks WHERE episode_id = ? AND scene_id IN (${ids.map(() => '?').join(',')})`,
    [episodeId, ...ids]
  )
  return { removed: ids.length }
}

export function describeGroupLocks(episodeId) {
  return getGroupLockOverview(episodeId, { query, queryOne })
}


export function collectGroupLayoutMaterials(episodeId, group) {
  const g = String(group || '').trim()
  if (!g) return null
  const members = query(
    `SELECT s.scene_number, s.title, s.summary, sa.spatial_role, sa.props_json, sa.elements_json, sa.shared_env_json, sa.relations_json
     FROM scene_analysis sa
     JOIN scenes s ON s.id = sa.scene_id
     WHERE sa.episode_id = ? AND sa.spatial_group = ?
     ORDER BY s.scene_number ASC`,
    [episodeId, g]
  )
  if (!members.length) return null

  const roles = []
  const landmarks = []
  const env = []
  const seen = { roles: new Set(), landmarks: new Set(), env: new Set() }
  const parseArr = (raw) => {
    try {
      const v = JSON.parse(raw || '[]')
      return Array.isArray(v) ? v : []
    } catch { return [] }
  }

  for (const m of members) {
    const role = String(m.spatial_role || '').trim()
    if (role && !seen.roles.has(role)) { seen.roles.add(role); roles.push(role) }
    for (const list of [parseArr(m.props_json), parseArr(m.elements_json)]) {
      for (const x of list) {
        const s = String(x || '').trim()
        if (s && !seen.landmarks.has(s)) { seen.landmarks.add(s); landmarks.push(s) }
      }
    }
  }
  for (const x of parseArr(members[0].shared_env_json)) {
    const s = String(x || '').trim()
    if (s && !seen.env.has(s)) { seen.env.add(s); env.push(s) }
  }
  // 组级空间关系硬事实（按组冗余在每行，取首行即可）：布局图必须按这些关系摆放物体
  const relations = parseArr(members[0].relations_json)
    .map((x) => String(x || '').trim())
    .filter(Boolean)

  // 各场实景摘录：元素短语只有 2~6 字（「树干」「围栏石墙」），形态限定词（带冠、低矮）
  // 只活在完整描述里——布局图历史上把「树干」画成无冠枯干、「围栏石墙」放大成高墙（ep41 实证）。
  // 摘录随材料下发布局提示词，与短语冲突时以摘录为准。
  const summaries = members.map((m) => {
    const s = sliceSentence(String(m.summary || ''), 120)
    return s ? `场${m.scene_number}《${String(m.title || '').trim()}》：${s}` : ''
  }).filter(Boolean)

  return { group: g, roles, landmarks, env, relations, summaries, memberCount: members.length }
}

export function layoutMaterialsFingerprint(materials) {
  if (!materials) return ''
  const norm = (arr) => [...new Set((arr || []).map((x) => String(x || '').trim()).filter(Boolean))].sort()
  const payload = [
    norm(materials.roles).join('\u0001'),
    norm(materials.landmarks).join('\u0001'),
    norm(materials.env).join('\u0001'),
    norm(materials.relations).join('\u0001'),
    norm(materials.summaries).join('\u0001'),
  ].join('\u0002')
  if (!payload.replace(/[\u0001\u0002]/g, '')) return ''
  return crypto.createHash('md5').update(payload).digest('hex')
}

// —— 集级布局路线开关：全开/全关是管线路由，不是一次性批量操作 ——
// 'on'  = 布局路线激活：出图注入布局底图，未画的组引导先画
// 'off' = 整集不走布局路线：出图一律不带布局、不再引导画、新画/换版本不自动启用
export function ensureLayoutRouteTable() {
  execute(`CREATE TABLE IF NOT EXISTS episode_layout_route (
    episode_id INTEGER PRIMARY KEY,
    route TEXT NOT NULL DEFAULT 'on',
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`)
}

export function getLayoutRoute(episodeId) {
  const ep = Number(episodeId)
  if (!ep) return 'on'
  ensureLayoutRouteTable()
  const row = queryOne(`SELECT route FROM episode_layout_route WHERE episode_id = ?`, [ep])
  if (row) return String(row.route) === 'off' ? 'off' : 'on'
  // 无持久记录：从存量锚推导（旧数据兼容——曾批量全关过的集自动识别为 off）
  const rows = query(
    `SELECT confirmed FROM scene_anchors WHERE episode_id = ? AND anchor_type = '${LAYOUT_ANCHOR_TYPE}'`,
    [ep]
  )
  if (rows.length && rows.every((r) => Number(r.confirmed) === 0)) return 'off'
  return 'on'
}

export function setLayoutRoute(episodeId, route) {
  const ep = Number(episodeId)
  if (!ep) return
  ensureLayoutRouteTable()
  execute(
    `INSERT INTO episode_layout_route (episode_id, route, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(episode_id) DO UPDATE SET route = excluded.route, updated_at = CURRENT_TIMESTAMP`,
    [ep, route === 'off' ? 'off' : 'on']
  )
}

export function registerLayoutAnchor(episodeId, group, imageUrl, opts = {}) {
  const g = String(group || '').trim()
  const img = bareUrl(imageUrl)
  if (!g || !img) return { registered: false }
  const fp = String(opts.sourceFingerprint || '')
  // 覆盖前把当前版存进历史带：布局图的污染会被放大到组内每张成品图，
  // 重画/换回都必须可逆。同图不重复入历史（A→B→A 反复切换不堆积）。
  const prev = getLayoutAnchor(episodeId, g)
  if (prev?.imageUrl && prev.imageUrl !== img) {
    const dup = queryOne(
      `SELECT id FROM layout_anchor_history WHERE episode_id = ? AND spatial_group = ? AND image_url = ?`,
      [episodeId, g, prev.imageUrl]
    )
    if (!dup) {
      execute(
        `INSERT INTO layout_anchor_history (episode_id, spatial_group, image_url, description, source_fingerprint)
         VALUES (?, ?, ?, ?, ?)`,
        [episodeId, g, prev.imageUrl, prev.description || '', prev.sourceFingerprint || '']
      )
    }
  }
  // 开关语义：重画/上传/换版本不该悄悄改变参考启用状态——
  // 已有锚保留原 confirmed；新锚只有在布局路线激活（集级 route=on）时才默认启用
  const hasPrev = !!prev?.imageUrl
  const nextConfirmed = hasPrev ? (prev.confirmed ? 1 : 0) : (getLayoutRoute(episodeId) === 'off' ? 0 : 1)
  execute(
    `INSERT INTO scene_anchors (episode_id, anchor_type, anchor_key, scene_id, scene_number, image_url, description, source, source_fingerprint, confirmed)
     VALUES (?, '${LAYOUT_ANCHOR_TYPE}', ?, ?, ?, ?, ?, 'manual', ?, ?)
     ON CONFLICT(episode_id, anchor_type, anchor_key) DO UPDATE SET
       image_url = excluded.image_url,
       description = excluded.description,
       scene_id = excluded.scene_id,
       scene_number = excluded.scene_number,
       source = 'manual',
       source_fingerprint = excluded.source_fingerprint,
       confirmed = excluded.confirmed`,
    [
      episodeId, g, Number(opts.repSceneId) || 0, Number(opts.repSceneNumber) || 0, img,
      String(opts.description || `空间组「${g}」布局示意图`), fp, nextConfirmed,
    ]
  )
  return { registered: true, group: g, image: img, sourceFingerprint: fp, confirmed: nextConfirmed === 1 }
}

export function getLayoutAnchorHistory(episodeId, group) {
  const g = String(group || '').trim()
  if (!g) return []
  const cur = getLayoutAnchor(episodeId, g)
  const rows = query(
    `SELECT id, image_url, description, source_fingerprint, created_at FROM layout_anchor_history
     WHERE episode_id = ? AND spatial_group = ?
     ORDER BY id DESC LIMIT 20`,
    [episodeId, g]
  )
  const out = rows
    .map((r) => ({
      id: Number(r.id),
      imageUrl: bareUrl(r.image_url),
      description: r.description || '',
      sourceFingerprint: String(r.source_fingerprint || ''),
      createdAt: String(r.created_at || ''),
      isCurrent: false,
    }))
    .filter((r) => r.imageUrl)
  if (cur?.imageUrl) {
    out.unshift({
      id: 0,
      imageUrl: cur.imageUrl,
      description: cur.description || '',
      sourceFingerprint: cur.sourceFingerprint || '',
      createdAt: '',
      isCurrent: true,
    })
  }
  return out
}

export function restoreLayoutAnchor(episodeId, group, historyId) {
  const g = String(group || '').trim()
  const hid = Number(historyId)
  if (!g || !Number.isFinite(hid) || hid <= 0) return { restored: false }
  const h = queryOne(
    `SELECT image_url, description, source_fingerprint FROM layout_anchor_history
     WHERE id = ? AND episode_id = ? AND spatial_group = ?`,
    [hid, episodeId, g]
  )
  const img = bareUrl(h?.image_url)
  if (!img) return { restored: false }
  // registerLayoutAnchor 会先把当前版存入历史，实现版本对调；三步写包事务保证原子性
  transaction(() => {
    registerLayoutAnchor(episodeId, g, img, {
      description: h.description || `空间组「${g}」布局示意图（换回的历史版本）`,
      sourceFingerprint: String(h.source_fingerprint || ''),
    })
    execute('DELETE FROM layout_anchor_history WHERE id = ?', [hid])
  })
  return { restored: true, group: g, image: img }
}

export function getLayoutAnchor(episodeId, group) {
  const g = String(group || '').trim()
  if (!g) return null
  const row = queryOne(
    `SELECT anchor_key, image_url, description, source_fingerprint, confirmed FROM scene_anchors
     WHERE episode_id = ? AND anchor_type = '${LAYOUT_ANCHOR_TYPE}' AND anchor_key = ?`,
    [episodeId, g]
  )
  if (!row) return null
  const img = bareUrl(row.image_url)
  return img
    ? {
        group: row.anchor_key,
        imageUrl: img,
        description: row.description || '',
        sourceFingerprint: String(row.source_fingerprint || ''),
        confirmed: Number(row.confirmed ?? 1) === 1,
      }
    : null
}
