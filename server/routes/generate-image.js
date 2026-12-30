import { Router } from 'express'
import { UPLOADS_URL_SLASH, uploadsUrl, uploadsDir, assetImageRelName, isLiveRefUrl } from '../paths.js'
import path from 'node:path'
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { query, queryOne, execute } from '../db.js'

import { buildSceneGridPrompt, splitSceneGrid, splitGridCells } from '../ai/directorRequest.js'
import { insecureDownload } from '../ai/runninghub.js'
import { assertScriptConfirmed, assertNotStale } from '../ai/guards.js'
import { recordAlert } from '../ai/alerts.js'
import { buildAnchorRefsForScene, buildShotAnchorInjection, resolveSceneSpatialGroup, listSceneSpatialGroups, collectGroupLayoutMaterials, layoutMaterialsFingerprint, registerLayoutAnchor, getLayoutAnchor, getLayoutAnchorHistory, restoreLayoutAnchor, ensureSceneAnalysis, lockCurrentGrouping, unlockGrouping, describeGroupLocks, getLayoutRoute, setLayoutRoute, normalizeSceneGrouping } from '../ai/sceneAnchors.js'
import { bareUrl, filterUnreferencedUploadUrls, removeLocalUploads } from '../ai/shared.js'
import { swapSceneLightingNote, ANCHOR_PRIORITY_NOTE, buildLayoutImagePrompt, buildGroupGridPrompt, groupGridLayout } from '../ai/sceneAnchorPrompt.js'
import { isSpatialSeriesAnchor, LAYOUT_ANCHOR_TYPE, SPATIAL_ANCHOR_TYPE } from '../ai/anchorTypes.js'
import { buildElementNote, buildSharedEnvNote, ELEMENT_NOTE_TAG, SHARED_ENV_NOTE_TAG, parseElementList } from '../ai/anchorTypes.js'
import { buildRelationNote, RELATION_NOTE_TAG, sceneRoleNeedsHighCamera, sceneFramingClause, SCENE_CAMERA_LOW_CLAUSE, SCENE_CAMERA_HIGH_CLAUSE } from '../ai/anchorTypes.js'
import { CAMERA_SLOT_NAMES, cameraNote } from '../ai/sceneCameraMatrix.js'
import { extractAssetStyle, extractCharacterStyle } from '../ai/assetStyleFilter.js'
import { parseStyleSections, STYLE_SECTION_LABELS_V2 } from '../ai/styleLexicon.js'
import { acquireSpatialGroupLock, releaseSpatialGroupLock } from '../ai/spatialGroupLock.js'
import { generateImage, generateStoryboardImage } from '../ai/image.js'
import { planStoryboardSheet, buildStoryboardSheetPrompt, describePlan, storyboardSheetFp } from '../ai/storyboardSheet.js'
import { config } from '../config.js'
import { ASSET_TYPES, ASSET_META, assetLabel, assetTable, assetDescField } from '../ai/assetTypes.js'
import { mergeMasterIntoEpisodeCharacters, syncProjectCharacterToEpisodes } from '../characterLibrary.js'
import { ensureCharactersEnglish } from '../ai/characterEnglish.js'
import { ensurePropsEnglish, ensureScenesEnglish } from '../ai/assetEnglish.js'
import { correctCharacterDescriptionFromImage } from '../ai/characterVision.js'
import { guardAssetBatch, shouldBlockAssetDesc, descGuardRejection } from '../ai/assetDescGuard.js'

import { normalizeReferenceSet } from '../ai/referenceSet.js'
import {
  buildPlotDeductionGridPrompt,
  describePlotGridMeta,
  shouldPlotGridBeRequired,
  plotGridContentFp,
} from '../ai/plotDeductionGrid.js'
import {
  buildShotTextTopviewPrompt,
  buildShotTextShotcardPrompt,
  shouldShotTextCardBeRequired,
  describeShotTextMeta,
  shotTextContentFp,
} from '../ai/shotTextCard.js'

const router = Router()

// scenes.gen_context：场景图出图时的注入上下文快照（JSON：b=基准图指纹 l=布局图指纹 d=描述hash），
// 是「过时判定」的地基——现在应注入什么 ≠ 当时注入了什么 = 该重出。旧库运行时迁移。
try {
  execute("ALTER TABLE scenes ADD COLUMN gen_context TEXT DEFAULT ''")
} catch (e) {
  if (!/duplicate column/i.test(String(e.message || ''))) throw e
}

// 指纹用裸 URL（去 cache 参数）：换图/换版本必换 URL，天然区分版本
function assetDescHash(text) {
  return createHash('md5').update(String(text || '')).digest('hex').slice(0, 16)
}

// 单张场景图的过时判定（/scene-out-plan 用）。规则与 gen_context 的写入口一一对应：
//   baseline —— 当时注入的基准指纹 ≠ 现在应注入的（换基准/重确认）→ 过时；
//               「有→无」降级（skip/清基准是用户拍板）→ 豁免；
//               基准锚的源头场景（图被确认成基准的那张）→ 豁免：
//               代表场景首次出图时组还未确认、ctx.b 必为空，确认后 curB=自己的图，
//               不豁免会把所有已确认组的代表全判过时，点一次智能补出 = 全集重出
//   layout   —— 布局「无→有」升级或换版 → 过时；「有→无」降级（停用/全关）→ 豁免
//   desc     —— 场景描述 hash 变了（只改描述不清快照，靠 hash 比对兜住）
//   无 b/l/d 母版快照（上传 / 换历史版本 / 存量图）＝ 用户拍板，一律不过时
function judgeSceneOutdated(row, { curBaselineFp = '', baselineSourceSceneId = 0, curLayoutFp = '' } = {}) {
  const hasImage = String(row.image_url || '').trim() !== ''
  const staleReasons = []
  if (hasImage) {
    let ctx = null
    try { ctx = JSON.parse(row.gen_context || '') } catch { ctx = null }
    if (ctx && typeof ctx === 'object') {
      const b = String(ctx.b ?? '')
      const l = String(ctx.l ?? '')
      const d = String(ctx.d ?? '')
      if (Object.prototype.hasOwnProperty.call(ctx, 'b') && b !== curBaselineFp && !(b !== '' && curBaselineFp === '') && Number(baselineSourceSceneId) !== Number(row.id)) {
        staleReasons.push('baseline')
      }
      if (Object.prototype.hasOwnProperty.call(ctx, 'l') && l !== curLayoutFp && !(l !== '' && curLayoutFp === '')) {
        staleReasons.push('layout')
      }
      if (Object.prototype.hasOwnProperty.call(ctx, 'd') && d !== assetDescHash(row.summary)) {
        staleReasons.push('desc')
      }
    }
  }
  return {
    id: Number(row.id),
    sceneNumber: Number(row.scene_number || 0),
    title: String(row.title || ''),
    hasImage,
    missing: !hasImage,
    stale: staleReasons.length > 0,
    staleReasons,
  }
}

const FRAME_DUAL_KEYFRAME_SEC = 7

const MAX_GRID_CHARS = 3

function parseNames(v) {
  if (!v) return []
  try {
    const r = JSON.parse(v)
    return Array.isArray(r) ? r : []
  } catch {
    return []
  }
}

function loadStylePrompt(episodeId) {
  const project = queryOne('SELECT art_style FROM projects WHERE id = (SELECT project_id FROM episodes WHERE id = ?)', [episodeId])
  let stylePrompt = project?.art_style || ''
  try {
    if (stylePrompt) {
      const sp = queryOne('SELECT prompt FROM style_presets WHERE label = ? LIMIT 1', [stylePrompt])
      if (sp?.prompt) stylePrompt = sp.prompt
    }
  } catch {  }
  return stylePrompt
}

// 画风约束必须与前端 buildAssetImagePrompt 的过滤策略对齐（均按资产类型做维度过滤）：
// 场景/道具剔除人物维度（空场景不该出现角色特征），
// 角色剔除环境/镜头维度（纯白背景标准三视图不能被镜头语言与背景空间带跑）。
// 过滤后为空时回退全文，避免画风约束整个丢失。
// W2：结构化预设（八段式，styleLexicon.parseStyleSections 可解析）走「按资产类型选段」的
// 统一声明策略——不再过旧过滤器（旧过滤器会把 54 字吉卜力削到 27 字，见 W2 排障报告）。
const ASSET_TYPE_SECTIONS = {
  // 角色只取渲染技法段：材质质感/色彩基调常含「华丽材质、皮革、金红配色」等服材与固定服色，会压过 description
  character: ['渲染方式', '线条', '上色', '光影', '禁项'],
  scene: ['渲染方式', '线条', '上色', '光影', '材质质感', '色彩基调', '氛围气质', '禁项'],
  prop: ['渲染方式', '线条', '上色', '材质质感', '禁项'],
}
function resolveAssetStyleText(episodeId, type) {
  const full = String(loadStylePrompt(episodeId) || '').trim()
  if (!full) return ''
  const sections = parseStyleSections(full)
  if (sections) {
    const want = ASSET_TYPE_SECTIONS[type] || STYLE_SECTION_LABELS_V2
    return want.map((l) => (sections[l] ? `${l}：${sections[l]}` : '')).filter(Boolean).join('；')
      || (type === 'character' ? extractCharacterStyle(full) : full)
  }
  return (type === 'character' ? extractCharacterStyle(full) : extractAssetStyle(full)) || full
}
function buildAssetStyleNote(episodeId, type) {
  const stylePrompt = resolveAssetStyleText(episodeId, type)
  if (!stylePrompt) return ''
  return `【服务端画风约束】本资产必须统一采用以下项目画风：${stylePrompt}。线条、上色、光影、质感与该画风一致，不得偏离；全画面只允许这一种画风登记，禁止混搭其它渲染方式；画风只约束视觉表现，不改变资产的主体、结构、机位或场景语义。`
}
// 画风去重：前端 buildAssetImagePrompt 已把同一份画风文本（同一预设、同一选段口径）拼进提示词，
// 服务端再追加就变成全段重复（实测同一段画风在一条提示词里出现 3 次，有效语义被稀释）。
// 提示词已含该画风文本时跳过一次追加；缺失时才补（手工改过的提示词仍兜底）。
function promptHasAssetStyle(prompt, episodeId, type) {
  const inner = resolveAssetStyleText(episodeId, type)
  return !!inner && String(prompt || '').includes(inner.slice(0, 24))
}

function loadGridAssets(episodeId, shots) {
  const charRowsAll = mergeMasterIntoEpisodeCharacters(
    query('SELECT id, name, description, image_url FROM characters WHERE episode_id = ?', [episodeId])
  )
  const charRows = []
  for (const shot of shots) {
    for (const n of parseNames(shot.characters)) {
      const c = charRowsAll.find((x) => x.name === n)
      if (c?.image_url && !charRows.some((r) => r.name === c.name)) charRows.push(c)
    }
  }
  const boundChars = charRows.slice(0, MAX_GRID_CHARS)
  const sceneRows = query('SELECT id, title, summary, image_url FROM scenes WHERE episode_id = ?', [episodeId])
  const sceneRow = sceneRows.find((s) => parseNames(shots[0].scene_assets).includes(s.title)) || null
  const refs = [...boundChars.map((c) => c.image_url)]
  if (sceneRow?.image_url) refs.push(sceneRow.image_url)
  // charRows：本批镜头出场的全部有图角色行（不截 MAX_GRID_CHARS），runninghub 四宫格按槽位自行取用
  return { boundChars, charRows, sceneRow, sceneRows, refs }
}

fs.mkdirSync(uploadsDir, { recursive: true })

async function persistRemoteAsset(url, filename) {
  if (!url || url.startsWith(UPLOADS_URL_SLASH)) return url
  try {
    const buf = await insecureDownload(url)
    // filename 可含子目录（资产图分目录落盘），写前建父目录
    const abs = path.join(uploadsDir, filename)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, buf)
    return `${uploadsUrl(filename)}`
  } catch (e) {
    console.warn(`[persistRemoteAsset] 落本地失败（${filename}），保留原 URL:`, e.message)
    return url
  }
}

function resolveStyleAnchorUrl(episodeId) {
  if (!episodeId) return ''
  const ep = queryOne('SELECT style_anchor_url FROM episodes WHERE id = ?', [episodeId])
  const epAnchor = String(ep?.style_anchor_url || '').split('?')[0].trim()
  if (epAnchor) return epAnchor
  const preset = queryOne(
    `SELECT sp.cover_path AS cover_path
       FROM episodes e
       JOIN projects p ON p.id = e.project_id
       LEFT JOIN style_presets sp ON sp.label = p.art_style
      WHERE e.id = ? LIMIT 1`,
    [episodeId]
  )
  return String(preset?.cover_path || '').split('?')[0].trim()
}

const STYLE_ANCHOR_NOTE =
  '（注意：参考图中最后一张为【画风锚图】，仅用于锁定笔触、上色、线条与材质质感；' +
  '禁止继承其中的内容、构图、人物、光照，更不得继承其季节、天气、植被与整体色温倾向；' +
  '必须严格保留本段文字描述中的季节、气候与环境特征（如冰雪、寒冷、雾气等）。' +
  '画面内容、空间与光照一律以本段文字描述为准。）'

// 场景图一律是「无人物空镜」。历史坑：场景描述常写成第一人称视角（「站在…眼前是…」），
// 生图模型把隐含主语当成真人画进画面，场景图里就冒出角色。这里统一追加硬约束消歧。
// 第二个历史坑：只消歧"人物"不锚定"机位高度"，模型把「微俯视」自由发挥成航拍俯瞰，
// 近景地面被画成无信息材质平铺（开阔平台场景实证），所以一并锚定机位与前景密度。
const SCENE_NO_PERSON_TAG = '【空镜硬约束】'
const SCENE_NO_PERSON_NOTE =
  SCENE_NO_PERSON_TAG +
  '本图是场景环境空镜头，画面中禁止出现任何人物、人影、剪影或人物局部（手、脚、背影等）；' +
  '描述中若出现「站在」「眼前是」「望去」「俯视」「仰视」等以人物视角或第一人称口吻的表述，' +
  '一律只理解为对本图机位、视角与拍摄高度的说明，不得据此画出人物或任何人类形象；' +
  SCENE_CAMERA_LOW_CLAUSE +
  '画面下方三分之一的近景地面必须呈现描述中具名地面的具体形态、边界与走向' +
  '（如平台、窄道、坡面、滩地等），禁止把碎石、冰雪、草地等材质无差别地平铺成无信息肌理；' +
  '只搭建文字描述中明确提到的结构与物体，不得自行添加描述之外的关键人造结构或大型物体' +
  '（如桥梁、栈道、吊桥、栅栏、建筑、雕像等）。'

// 机位事实源与 promptBuilder 同源（anchorTypes.buildSceneFramingNote）：
// 本场机位明确要求高机位（俯瞰/俯拍等）时，空镜硬约束里的「严禁俯瞰」句必须让位，
// 否则三套机位指令互相矛盾，模型折中产出半高视角+大前景充数的构图（崖边俯瞰实证）。
function sceneNoPersonNote(spatialRole, summary = '') {
  // 取景构图条款（ep41 实证：门内视角把门画进前景、中景门被画成贴脸近景）——
  // 按描述站位句式追加，与机位句同源注入，不满足句式时为空串。
  return (sceneRoleNeedsHighCamera(spatialRole)
    ? SCENE_NO_PERSON_NOTE.replace(SCENE_CAMERA_LOW_CLAUSE, SCENE_CAMERA_HIGH_CLAUSE)
    : SCENE_NO_PERSON_NOTE) + sceneFramingClause(summary)
}

function buildAnchorNote(frontCount) {
  if (frontCount <= 0) return STYLE_ANCHOR_NOTE
  const frontLabel = frontCount > 1 ? `参考图1-${frontCount}` : '参考图1'
  return `（注意：${frontLabel}只用于锁定空间布局、陈设与形象特征，其画风、笔触、上色、光影、季节与色调倾向一律不作为依据；` +
    `参考图${frontCount + 1}为【画风锚图】，是唯一的画风基准——但只取笔触、上色、线条与材质质感这四项技法，` +
    `严禁继承其内容、构图、季节、天气、植被与整体色温倾向；` +
    `必须严格保留本段文字描述中的季节、气候与环境特征（如冰雪、寒冷、雾气等）。` +
    `画面内容、空间与光照以本段文字描述为准。）`
}

const imageJobsInflight = new Map()

function buildCharLabelByUrl(shotId, charImages) {
  if (!shotId || !charImages?.length) return {}
  const shot = queryOne(
    `SELECT s.id, s.characters FROM shots s WHERE s.id = ?`,
    [shotId]
  )
  if (!shot) return {}
  let charNames = []
  try { charNames = JSON.parse(shot.characters || '[]') } catch { charNames = [] }
  if (!charNames.length) return {}
  const episodeId = queryOne(
    `SELECT ss.episode_id FROM shots s JOIN storyboard_scenes ss ON s.storyboard_scene_id = ss.id WHERE s.id = ?`,
    [shotId]
  )?.episode_id
  if (!episodeId) return {}
  const nameByUrl = new Map()
  for (const c of query(`SELECT name, image_url FROM characters WHERE episode_id = ?`, [episodeId])) {
    if (c.image_url) nameByUrl.set(c.image_url, c.name)
  }
  for (const s of query(`SELECT title AS name, image_url FROM scenes WHERE episode_id = ?`, [episodeId])) {
    if (s.image_url) nameByUrl.set(s.image_url, s.name)
  }
  for (const p of query(`SELECT name, image_url FROM props WHERE episode_id = ?`, [episodeId])) {
    if (p.image_url) nameByUrl.set(p.image_url, p.name)
  }
  const labelByUrl = {}
  for (const url of charImages) {
    const name = nameByUrl.get(url)
    if (name) labelByUrl[url] = name
  }
  return labelByUrl
}
const IMAGE_JOB_STALE_MS = 30 * 60 * 1000 
router.get('/image/inflight', (req, res) => {
  const now = Date.now()
  const jobs = []
  const assets = []
  for (const [key, job] of imageJobsInflight) {
    if (now - job.startedAt > IMAGE_JOB_STALE_MS) {
      imageJobsInflight.delete(key)
      continue
    }
    if (job.assetType) {
      assets.push({ assetType: job.assetType, assetId: job.assetId, startedAt: job.startedAt })
    } else {
      jobs.push({ shotId: job.shotId, imageType: job.imageType, startedAt: job.startedAt })
    }
  }
  res.json({ jobs, assets })
})

const IMAGE_TYPES = ['frame', 'keyframe']

// 单镜头空间锚注入预算（基准图 + 布局图张数上限）：env 可配；超限时布局图让位、基准图必保
const MAX_SHOT_ANCHOR_REFS = Math.max(1, Number(process.env.MAX_SHOT_ANCHOR_REFS) || 4)

// 空间锚注记（锚提示/要素/共有环境）：/image 与 /shot-grid 共用同一拼装逻辑，避免两处漂移。
// 未命中锚（基准图、布局图皆无）时不注入——组未确认人审基准时不做半套注入。
function buildAnchorPromptNotes(injection) {
  if (!injection || (!injection.baselineUrl && !injection.layoutUrl)) return ''
  let note = ''
  if (injection.promptHints?.length) {
    note += `\n（空间锚提示：${injection.promptHints.join('；')}。）`
  }
  const elNote = buildElementNote(injection.elements)
  if (elNote && !note.includes(ELEMENT_NOTE_TAG)) note += elNote
  const envNote = buildSharedEnvNote(injection.sharedEnv)
  if (envNote && !note.includes(SHARED_ENV_NOTE_TAG)) note += envNote
  return note
}

router.post('/image', async (req, res) => {
  const { shotId, prompt, imageType = 'frame', provider } = req.body
  if (!shotId) return res.status(400).json({ error: 'shotId 必填' })
  if (!prompt) {
    return res.status(400).json({ error: 'shotId 和 prompt 必填' })
  }
  if (!IMAGE_TYPES.includes(imageType)) {
    return res.status(400).json({ error: `imageType 必须是 ${IMAGE_TYPES.join('/')}` })
  }

  const shot = queryOne(
    'SELECT s.id, s.shot_number, s.duration, s.final_frame, s.scene_assets, ss.episode_id FROM shots s JOIN storyboard_scenes ss ON s.storyboard_scene_id = ss.id WHERE s.id = ?',
    [shotId]
  )
  if (!shot) return res.status(404).json({ error: '镜头不存在' })
  try {
    assertScriptConfirmed(shot.episode_id)
    assertNotStale(shot.episode_id, 'storyboard')
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message })
  }

  const jobKey = `${imageType}:${shotId}`
  // 服务端防重：单镜首尾帧/尾帧出图也是分钟级长任务，此前直接覆盖写 inflight Map，
  // 双击/并发会双扣费、互相覆盖首帧并让对方先完成时误删 inflight 状态（与资产图 /asset-image 同口径 409）。
  const existingShotJob = imageJobsInflight.get(jobKey)
  if (existingShotJob && Date.now() - (Number(existingShotJob.startedAt) || 0) <= IMAGE_JOB_STALE_MS) {
    return res.status(409).json({ error: '该镜头的该帧正在生成中（进行中），请等待完成后再试' })
  }
  imageJobsInflight.set(jobKey, { shotId, imageType, startedAt: Date.now() })

  try {
    let result
    if (imageType === 'frame' || imageType === 'keyframe') {
      const isKeyframe = imageType === 'keyframe'
      const finalFrameText = String(shot.final_frame || '').trim()
      const charImages = (Array.isArray(req.body.charImages) ? req.body.charImages : []).filter(Boolean)
      let sceneImage = req.body.sceneImage || ''
      const propImages = (Array.isArray(req.body.propImages) ? req.body.propImages : []).filter(Boolean)
      const refs = []
      let framePrompt = prompt

      // —— 空间一致性注入（服务端强制，不依赖前端拼装）：按镜头场景查已确认人审基准图与
      // 启用中的布局图。基准图替换前端传的场景图（服务端优先）；布局图追加；要素/共有环境
      // 注记与锚提示拼进提示词。任何异常降级为前端 refs 照旧出图，快照记 degraded，不阻塞产能。
      let anchorSnapshot = null
      let anchorLayoutUrl = ''
      let anchorSceneTitle = ''
      let sceneImageIsAnchor = false
      try {
        const injection = await buildShotAnchorInjection({
          episodeId: shot.episode_id,
          sceneNames: parseNames(shot.scene_assets),
        })
        anchorSceneTitle = injection.sceneTitle || ''
        anchorLayoutUrl = injection.layoutUrl || ''
        if (injection.baselineUrl) {
          sceneImage = injection.baselineUrl
          sceneImageIsAnchor = true
        }
        if (injection.snapshot) {
          anchorSnapshot = injection.snapshot
          anchorSnapshot.budget = {
            used: (injection.baselineUrl ? 1 : 0) + (injection.layoutUrl ? 1 : 0),
            max: MAX_SHOT_ANCHOR_REFS,
          }
          framePrompt += buildAnchorPromptNotes(injection)
        } else {
          // 场景未命中场景表：如实记"无锚"，面板明示"本图仅凭文字描述生成"
          anchorSnapshot = { version: 1, generated_at: new Date().toISOString(), scene: null }
        }
      } catch (e) {
        console.warn('[/generate/image] 空间锚注入失败（降级为前端 refs）:', e.message)
        anchorSnapshot = { version: 1, generated_at: new Date().toISOString(), degraded: true, reason: String(e.message || '') }
        anchorLayoutUrl = ''
        sceneImageIsAnchor = false
      }

      const allImageUrls = [...charImages, ...(sceneImage ? [sceneImage] : []), ...propImages]
      const labelByUrl = buildCharLabelByUrl(shotId, allImageUrls)
      for (let i = 0; i < charImages.length; i++) {
        const u = charImages[i]
        refs.push(u)
        const name = labelByUrl[u]
        if (name) framePrompt += `\n（注意：参考图${i + 1}（按上传顺序）是@${name}；画面中这些角色必须全部出现并各自保持自己的外形、颜色、特征，禁止把不同角色画成同一种造型。）`
      }
      if (sceneImage) {
        refs.push(sceneImage)
        const sceneName = labelByUrl[sceneImage] || anchorSceneTitle
        framePrompt += sceneImageIsAnchor
          ? `\n（注意：参考图是@${sceneName || '未知场景'}的已确认基准图，必须严格保持同一空间结构、地标物体、色调与光影氛围。）`
          : `\n（注意：参考图是@${sceneName || '未知场景'}场景图，仅用于锁定环境、空间、色调与光影氛围。）`
      }
      if (anchorLayoutUrl && MAX_SHOT_ANCHOR_REFS >= 2) {
        refs.push(anchorLayoutUrl)
        framePrompt += `\n（注意：参考图是@${anchorSceneTitle || '本场景'}的布局示意图（俯视），仅用于锁定空间位置关系与物体相对方位，不代表实际视角与光影。）`
      }
      for (let i = 0; i < propImages.length; i++) {
        const p = propImages[i]
        refs.push(p)
        const name = labelByUrl[p]
        framePrompt += `\n（注意：道具参考图为@${name || '未知道具'}，仅用于锁定其外形、配色与材质，背景与文字标注一律不要出现在画面里。）`
      }
      const projectRow = queryOne(
        'SELECT p.aspect_ratio FROM projects p JOIN episodes e ON e.project_id = p.id WHERE e.id = ?',
        [shot.episode_id]
      )
      const arRaw = String(projectRow?.aspect_ratio || config.video.defaultAspectRatio)
      const arShort = arRaw.split(' ')[0] 
      const isPortrait = /^9:16$|^3:4$|^2:3$/.test(arShort)
      const isSquare = arShort === '1:1'
      const frameWording = isSquare
        ? `标准 ${arShort} 方形构图的单一完整场景`
        : isPortrait
          ? `标准 ${arShort} 竖幅构图的单一完整场景`
          : `标准 ${arShort} 横幅构图的单一完整场景`
      framePrompt += `\n（注意：参考图中每张角色设定图都是同一个角色的多视角展示（正面/侧面/背面/细节标注格），仅用于锁定该角色的外形、配色与服饰，绝对不要把不同视角画成多个角色；设定图中的文字标注、细节小格一律不要出现在画面里。最终画面必须是${frameWording}：把所有角色放进同一个场景中自然互动，每个角色只出现一次，禁止复制、重复任何角色，禁止分栏、拼贴、并排多格或超宽全景长图。）`
      framePrompt += '\n【比例约束】所有出场角色（包括 @角色甲、@角色乙 等）体型大小必须符合场景参考图的真实空间尺度，与场景内的固定陈设、地面等环境元素保持合理比例，禁止放大某个角色或缩小其他角色导致比例失调（刻意的特写镜头除外）。多个角色共处一景时，它们之间的相对大小也必须符合实际空间关系，禁止把"说话者"画得明显大于"沉默者"。'
      const durationSec = Number(shot?.duration) || 0
      const dualKeyframe = !isKeyframe && durationSec >= FRAME_DUAL_KEYFRAME_SEC
      const keyframePrompt = isKeyframe
        ? `${framePrompt}\n（时间锚点：这是本镜头的【尾帧】，定格在动作全部完成后的结束状态——呈现本镜动作造成的结果与最终画面，不包含已经过去的过程。${finalFrameText ? `本镜最终画面描述为：「${finalFrameText}」，请以此为画面内容的准绳。` : ''}）`
        : ''
      const promptStart = dualKeyframe
        ? `${framePrompt}\n（时间锚点：这是本镜头的【首帧】，定格在动作开始前的起始状态——人物处于动作起点、尚未进入后续变化，画面呈现本镜开始的瞬间。）`
        : framePrompt
      const promptEnd = dualKeyframe
        ? `${framePrompt}\n（时间锚点：这是本镜头的【尾帧】，定格在动作全部完成后的结束状态——呈现本镜动作造成的结果与最终画面，不包含已经过去的过程。）`
        : framePrompt
      if (isKeyframe) {
        console.log('[/generate/image] keyframe single-shot', { shotId, durationSec, hasFinalFrame: !!finalFrameText })
      } else if (dualKeyframe) {
        console.log('[/generate/image] frame dual-keyframe', { shotId, durationSec, threshold: FRAME_DUAL_KEYFRAME_SEC })
      } else {
        console.log('[/generate/image] frame single-shot', { shotId, durationSec })
      }
      const promptPerKey = isKeyframe
        ? [keyframePrompt]
        : dualKeyframe
          ? [promptStart, promptEnd]
          : [framePrompt]

      const fileTag = isKeyframe ? 'keyframe' : 'frame'
      const columnForIndex = (i) => {
        if (isKeyframe) return 'keyframe_url'
        return i === 0 ? 'frame_url' : 'frame_url2'
      }

      const generateOne = async (promptText, idx) => {
        const filename = `shot_${shotId}_${fileTag}_${Date.now()}_${idx}.png`
        const gen = await generateStoryboardImage(promptText, refs, { filename, provider })
        if (!gen?.success || !gen.url) return { error: gen?.error || '生成失败' }
        const storedUrl = await persistRemoteAsset(gen.url, filename)
        return { url: storedUrl }
      }

      const settled = await Promise.allSettled(promptPerKey.map((p, idx) => generateOne(p, idx)))
      // 分钟级生图期间镜头可能被删：不得把帧写向已删镜头（UPDATE 0 行 + 付费帧文件孤儿），
      // 明确失败并清理本次已落盘的帧文件。
      if (!queryOne('SELECT id FROM shots WHERE id = ?', [shotId])) {
        const orphanUrls = []
        for (const s of settled) {
          const u = s.status === 'fulfilled' ? s.value?.url : ''
          if (u) orphanUrls.push(u)
        }
        try { removeLocalUploads(orphanUrls, uploadsDir) } catch { }
        return res.json({ success: false, error: '该镜头在生成期间已被删除，已生成帧文件已清理、未落库' })
      }
      const urls = []
      let lastError = ''
      const prevFrameRow = queryOne('SELECT frame_url, frame_url2, keyframe_url FROM shots WHERE id = ?', [shotId]) || {}
      const replacedFrameUrls = []
      for (let i = 0; i < settled.length; i++) {
        const s = settled[i]
        const val = s.status === 'fulfilled' ? s.value : { error: s.reason?.message || String(s.reason) }
        const col = columnForIndex(i)
        const prevColUrl = prevFrameRow[col] || ''
        if (val?.url) {
          execute(`UPDATE shots SET ${col} = ? WHERE id = ?`, [val.url, shotId])
          if (prevColUrl && bareUrl(prevColUrl) !== bareUrl(val.url)) replacedFrameUrls.push(prevColUrl)
          urls.push(val.url)
        } else {
          lastError = val?.error || '生成失败'
          // 失败帧清掉旧图：首尾帧是成对消费的，留旧值会出现「新首帧 + 旧尾帧」跨代混搭，
          // 下游无从得知两帧出自不同版生成（2026-10-25：部分失败可见化一并收口）。
          execute(`UPDATE shots SET ${col} = '' WHERE id = ?`, [shotId])
          if (prevColUrl) replacedFrameUrls.push(prevColUrl)
        }
      }
      if (!dualKeyframe && !isKeyframe) {
        if (prevFrameRow.frame_url2) replacedFrameUrls.push(prevFrameRow.frame_url2)
        execute("UPDATE shots SET frame_url2 = '' WHERE id = ?", [shotId])
      }
      // 被覆盖/被清掉的旧帧若已无任何活引用则回收文件（shot_versions 快照媒体按既定口径允许回收）
      if (replacedFrameUrls.length) {
        try { removeLocalUploads(filterUnreferencedUploadUrls(replacedFrameUrls), uploadsDir) } catch { }
      }
      console.log('[/generate/image] frame batch done', { shotId, imageType, okCount: urls.length, error: lastError || 'none' })
      if (urls.length) {
        const referenceSet = normalizeReferenceSet({
          shotId,
          episodeId: shot.episode_id,
          images: refs.map((url, index) => ({
            url,
            kind: index < charImages.length ? 'character' : (index === charImages.length && sceneImage ? (sceneImageIsAnchor ? 'baseline' : 'scene') : (anchorLayoutUrl && url === anchorLayoutUrl ? 'layout' : 'prop')),
          })),
          anchor: anchorSnapshot || {},
          uploadsDir,
        })
        // 出图依据快照：有锚/无锚/降级都如实落库（失败不出图不写），供④分镜页面板展示
        if (anchorSnapshot) {
          execute('UPDATE shots SET anchor_refs_snapshot = ? WHERE id = ?', [JSON.stringify(anchorSnapshot), shotId])
        }
        result = {
          success: true, url: urls[0], urls, imageType,
          dualKeyframe: !!dualKeyframe && urls.length > 1,
          referenceSet,
          anchor: anchorSnapshot ? {
            anchored: Boolean(anchorSnapshot.scene?.baseline_url),
            degraded: Boolean(anchorSnapshot.degraded),
            baselineUrl: anchorSnapshot.scene?.baseline_url || '',
            layoutUrl: anchorSnapshot.scene?.layout_url || '',
          } : null,
        }
        // 部分失败可见化：成 N-1 帧也曾被当整体成功（失败原因只进 console），用户到出片
        // 才发现锚缺。保留 success（已成帧已落库），但标 partial + 告警，当场可知该补哪帧。
        if (urls.length < settled.length) {
          result.partial = true
          result.failedFrames = settled.length - urls.length
          result.error = lastError
          recordAlert({
            episodeId: shot.episode_id, shotId, shotNumber: shot.shot_number ?? null,
            source: 'imagePartial', level: 'warn',
            message: `镜 ${shot.shot_number ?? shotId} 首尾帧出图部分失败：成功 ${urls.length}/${settled.length}（${lastError}）。已成帧已保存，失败帧已清空，请单独重出失败帧`,
          })
        }
      } else {
        result = { success: false, error: lastError }
      }
    }
    res.json(result)
  } catch (err) {
    console.error('[/generate/image] error', { shotId, error: err.message })
    res.status(err.status || 500).json({ error: err.message })
  } finally {
    imageJobsInflight.delete(jobKey)
  }
})

router.post('/scene-grid', async (req, res) => {
  const { sceneId, provider, model } = req.body
  if (!sceneId) return res.status(400).json({ error: 'sceneId 必填' })
  const scene = queryOne('SELECT * FROM storyboard_scenes WHERE id = ?', [Number(sceneId)])
  if (!scene) return res.status(404).json({ error: `场次不存在 (sceneId=${sceneId})` })

  const shots = query('SELECT * FROM shots WHERE storyboard_scene_id = ? ORDER BY start_time, id', [scene.id]).slice(0, 4)
  if (shots.length === 0) return res.status(400).json({ error: '该场没有镜头，无法生成四宫格' })
  const episodeId = scene.episode_id
  const gridInflightKey = `scene-grid:${scene.id}`
  if (previewGenInflight.has(gridInflightKey)) return res.status(409).json({ error: '该场次的四宫格正在生成中，请等待完成' })
  previewGenInflight.add(gridInflightKey)

  try {
    const stylePrompt = loadStylePrompt(episodeId)
    const { boundChars, sceneRow, refs } = loadGridAssets(episodeId, shots)

    const prompt = buildSceneGridPrompt(shots, stylePrompt, boundChars, sceneRow)
    console.log('[/generate/scene-grid] start', { sceneId, shots: shots.length, refs: refs.length, scene: sceneRow?.title || null, promptLength: prompt.length })

    const result = await generateStoryboardImage(prompt, refs, {
      filename: `scene_${sceneId}_grid_${Date.now()}.png`,
      provider,
      model: model || undefined,
      size: '1:1',
    })
    if (result.success && result.url) {
      const storedUrl = await persistRemoteAsset(result.url, `scene_${sceneId}_grid_${Date.now()}.png`)
      // 生图期间场次可能被删：不得落不存在的场次（UPDATE 0 行 + 付费图孤儿），明确失败并清图
      const liveScene = queryOne('SELECT grid_image_url FROM storyboard_scenes WHERE id = ?', [scene.id])
      if (!liveScene) {
        try { removeLocalUploads([storedUrl], uploadsDir) } catch { }
        return res.json({ success: false, error: '该场次在生成期间已被删除，四宫格未落库' })
      }
      const prevGrid = liveScene.grid_image_url
      execute('UPDATE storyboard_scenes SET grid_image_url = ? WHERE id = ?', [storedUrl, scene.id])
      try {
        if (prevGrid && bareUrl(prevGrid) !== bareUrl(storedUrl)) removeLocalUploads(filterUnreferencedUploadUrls([prevGrid]), uploadsDir)
      } catch (e) { console.warn('[/generate/scene-grid] 旧四宫格文件清理失败（不影响出图）:', e.message) }
      result.url = storedUrl
      result.gridImageUrl = storedUrl
      try {
        const split = await splitSceneGrid(storedUrl, shots, scene.id)
        result.shotUpdates = split.updates
        console.log('[/generate/scene-grid] split cells:', split.updates.length, 'cellSize:', split.cellSize)
      } catch (e) {
        console.warn('[/generate/scene-grid] 切分失败，grid_image_url 已存但单镜图未回写:', e.message)
        result.splitError = e.message
      }
      console.log('[/generate/scene-grid] saved grid_image_url for scene', sceneId)
    }
    res.json(result)
  } catch (err) {
    console.error('[/generate/scene-grid] error:', err)
    res.status(err.status || 500).json({ error: err.message })
  } finally {
    previewGenInflight.delete(gridInflightKey)
  }
})

// 故事板面板链（Skill sd-storyboard-engine storyboard-sheet-template 的平台移植）
// 一段 = 一张 N 格 CLEAN_GRID 图：面板数由动作拍点决定（不机械凑 9 格），每格只搬运
// 文字分镜已有的景别/机位/站位/动作，故事板不新造镜头；画面禁一切文字。
// dryRun=true 只返回规划与提示词、不调模型不计费——格数与相位先给人审，再决定出图。
router.post('/storyboard-sheet', async (req, res) => {
  const { segmentId, provider, model, dryRun } = req.body || {}
  if (!segmentId) return res.status(400).json({ error: 'segmentId 必填' })
  const segment = queryOne('SELECT * FROM segments WHERE id = ?', [Number(segmentId)])
  if (!segment) return res.status(404).json({ error: `段不存在 (segmentId=${segmentId})` })
  const scene = queryOne('SELECT * FROM storyboard_scenes WHERE id = ?', [segment.storyboard_scene_id])
  if (!scene) return res.status(404).json({ error: '段所属场次不存在' })
  const episodeId = scene.episode_id
  const shots = query('SELECT * FROM shots WHERE segment_id = ? ORDER BY start_time, id', [segment.id])
  if (!shots.length) return res.status(400).json({ error: '该段没有镜头，无法生成故事板' })

  try {
    assertScriptConfirmed(episodeId)
    assertNotStale(episodeId, 'assets')
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message })
  }
  const sheetInflightKey = `storyboard-sheet:${segment.id}`
  if (!dryRun) {
    if (previewGenInflight.has(sheetInflightKey)) return res.status(409).json({ error: '该段的故事板正在生成中，请等待完成' })
    previewGenInflight.add(sheetInflightKey)
  }

  try {
    const isCombat = shots.some((s) => Number(s.is_combat) === 1)
    const plan = planStoryboardSheet(shots, { isCombat })
    const { boundChars, sceneRow, refs } = loadGridAssets(episodeId, shots)
    const stylePrompt = loadStylePrompt(episodeId)
    const castLock = boundChars
      // 去掉 description 尾部的句号/分号：这些是资产描述自己的断句，拼进「；」分隔的
      // 锁定行会出现「。；」这种半截标点，读起来像提示词被截断。
      .map((c) => `${c.name}：${String(c.description || '').trim().replace(/[。；;]\s*$/, '')}`)
      .filter((s) => !s.endsWith('：'))
      .join('；')
    const prompt = buildStoryboardSheetPrompt(plan, {
      sceneName: sceneRow?.title || scene.title || '',
      stylePrompt,
      castLock,
      sceneLock: String(sceneRow?.summary || '').trim(),
    })
    const meta = {
      ...describePlan(plan),
      at: new Date().toISOString(),
      isCombat,
      shotCount: shots.length,
      promptLength: prompt.length,
      // 内容指纹：分镜改到"影响画面"的字段后，GET /episodes/:id 会据此标「故事板已过时」。
      // 不含声景/配乐（改音乐不需要重画面板图）。
      contentFp: storyboardSheetFp(shots),
    }
    if (dryRun) {
      return res.json({ success: true, dryRun: true, plan: meta, prompt })
    }

    const filename = `storyboard_sheet_seg_${segment.id}_${Date.now()}.png`
    const result = await generateStoryboardImage(prompt, refs.filter(Boolean), {
      filename,
      provider,
      model: model || undefined,
      // 尺寸走像素档而不是 '16:9'：gpt-image 系不接受比例字符串，传了会回落默认方形
      // （实测：'16:9' → 出方形竖排图）。assetSize 是平台既有的横版档。
      size: config.image?.zikl?.assetSize || '1536x1024',
      usageContext: { episodeId, task: `storyboard-sheet-${segment.id}` },
    })
    if (result.success && result.url) {
      const storedUrl = await persistRemoteAsset(result.url, filename)
      // 生图期间段可能被删：不得落不存在的段（UPDATE 0 行 + 付费图孤儿），明确失败并清图
      const liveSeg = queryOne('SELECT storyboard_sheet_url FROM segments WHERE id = ?', [segment.id])
      if (!liveSeg) {
        try { removeLocalUploads([storedUrl], uploadsDir) } catch { }
        return res.json({ success: false, error: '该段在生成期间已被删除，故事板未落库' })
      }
      const prevSheet = liveSeg.storyboard_sheet_url
      execute('UPDATE segments SET storyboard_sheet_url = ?, storyboard_sheet_meta = ? WHERE id = ?', [
        storedUrl,
        JSON.stringify(meta),
        segment.id,
      ])
      try {
        if (prevSheet && bareUrl(prevSheet) !== bareUrl(storedUrl)) removeLocalUploads(filterUnreferencedUploadUrls([prevSheet]), uploadsDir)
      } catch (e) { console.warn('[/generate/storyboard-sheet] 旧故事板文件清理失败（不影响出图）:', e.message) }
      result.url = storedUrl
      result.storyboardSheetUrl = storedUrl
      console.log(`[/generate/storyboard-sheet] seg ${segment.id} 落库：${meta.gridCount} 格 ${meta.layout}`)
    }
    res.json({ success: result.success === true, plan: meta, prompt, ...result })
  } catch (err) {
    console.error('[/generate/storyboard-sheet] error:', err)
    res.status(err.status || 500).json({ error: err.message })
  } finally {
    if (!dryRun) previewGenInflight.delete(sheetInflightKey)
  }
})

// 组级同源出图（2026-10-30）：同一空间组的 N 个视点合成一张多机位合集图一次生成、
// 按格裁切写回各场景——跨图一致性由同源构造保证（治逐张独立生成的空间幻觉漂移：
// 植被分布/小径/云量等两次脑补对不上的漂移，ep41 狮区实证）。
// v1 栅格形状支持 2~4 个视点（单列横版格 / 2x2）；超过 4 个请逐场出图。
const groupGridInflight = new Set()
// 预演件（剧情分镜格 / SHOT_TEXT 卡）分钟级出图防重：同场/同镜并发只放行一个，
// 否则双击/多端会双发付费请求，后完成者覆盖前者、另一张已落盘图成孤儿。
const previewGenInflight = new Set()

router.post('/scene-group-grid', async (req, res) => {
  const { episodeId, group, provider, model } = req.body || {}
  const ep = Number(episodeId)
  const g = String(group || '').trim()
  if (!ep || !g) return res.status(400).json({ error: 'episodeId、group 必填' })
  if (!queryOne('SELECT id FROM episodes WHERE id = ?', [ep])) return res.status(404).json({ error: 'episode 不存在' })
  try {
    assertScriptConfirmed(ep)
    assertNotStale(ep, 'assets')
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message })
  }
  const members = query(
    `SELECT s.id, s.scene_number, s.title, s.summary, sa.spatial_role, sa.camera_slot, sa.props_json, sa.shared_env_json, sa.relations_json
     FROM scene_analysis sa JOIN scenes s ON s.id = sa.scene_id
     WHERE sa.episode_id = ? AND sa.spatial_group = ? ORDER BY s.scene_number ASC`,
    [ep, g]
  )
  const layout = groupGridLayout(members.length)
  if (!layout) {
    return res.status(400).json({ error: `同源出图要求组内 2~4 个视点，当前组「${g}」有 ${members.length} 个；单场景请用「AI生成」，超 4 个请分批` })
  }
  const inFlightKey = `${ep}:${g}`
  if (groupGridInflight.has(inFlightKey)) return res.status(409).json({ error: '该组同源出图正在进行中' })
  groupGridInflight.add(inFlightKey)
  try {
    // 组锚点：布局图锁位置关系，基准图锁结构/材质/光照（不锁构图）
    const layoutRow = queryOne(
      `SELECT image_url FROM scene_anchors WHERE episode_id = ? AND anchor_type = '${LAYOUT_ANCHOR_TYPE}' AND anchor_key = ? AND confirmed = 1`,
      [ep, g]
    )
    const baseRow = queryOne(
      `SELECT image_url FROM scene_anchors WHERE episode_id = ? AND anchor_type = '${SPATIAL_ANCHOR_TYPE}' AND anchor_key = ? AND source = 'manual' AND confirmed = 1`,
      [ep, g]
    )
    const layoutImg = bareUrl(layoutRow?.image_url)
    const baseImg = bareUrl(baseRow?.image_url)
    const refs = []
    let refNote = ''
    if (layoutImg && isLiveRefUrl(layoutImg)) {
      refs.push(layoutImg)
      refNote += `（参考图${refs.length}为【空间布局示意图】：只参考各物体的位置关系与朝向，不参考其构图、比例与画风。）`
    }
    if (baseImg && isLiveRefUrl(baseImg)) {
      refs.push(baseImg)
      refNote += `（参考图${refs.length}为【组基准图】：只锁定空间结构、固定物形态、材质与光照，严禁照搬其构图与机位——各格机位以文字为准。）`
    }
    const first = members[0]
    // 截断上限对齐写入侧合同（sceneAnchors.validateAnalysis：env≤80 / relations≤60）。
    // 默认 24 字曾把「…更深处为整片高草丛与围栏」砍成「更深处为」残句，纵深事实直接丢失。
    const sharedEnv = parseElementList(first.shared_env_json || '[]', 80)
    const relations = parseElementList(first.relations_json || '[]', 60)
    const prompt = refNote + buildGroupGridPrompt({
      group: g,
      members: members.map((m) => ({ title: m.title, spatialRole: m.spatial_role, cameraSlot: m.camera_slot, landmarks: parseElementList(m.props_json || '[]'), summary: m.summary })),
      sharedEnv,
      relations,
    })
    // 重试治理：24h 内反复重出（第 3 次起）告警提醒先调描述，不阻断
    const taskKey = `scene-groupgrid-${ep}`
    const recentTries = Number(queryOne(
      "SELECT COUNT(*) AS n FROM ai_calls WHERE task = ? AND created_at > datetime('now', '-1 day')",
      [taskKey]
    )?.n) || 0
    if (recentTries >= 2) {
      recordAlert({
        episodeId: ep, source: 'sceneGroupGridRetry', level: 'warn',
        // 升级型去重：同组未处置时原地更新计数，不随重试刷行
        dedupeKey: `groupgrid:ep:${Number(ep)}:group:${g}`,
        message: `空间组「${g}」24 小时内已同源出图 ${recentTries} 次：若反复不满意，建议先调整组内场景描述再生成，避免反复消耗额度`,
        detail: JSON.stringify({ group: g, recentTries }).slice(0, 1000),
      })
    }
    const gridName = `assets/scene/groupgrid_${ep}_${Date.now()}.png`
    const result = await generateStoryboardImage(prompt, refs, {
      filename: gridName,
      provider,
      model: model || undefined,
      size: '1:1',
      usageContext: { episodeId: ep, task: taskKey },
    })
    if (!result.success || !result.url) return res.status(result.status || 500).json(result)

    const storedUrl = await persistRemoteAsset(result.url, gridName)
    const ts = Date.now()
    const cells = members.map((m, i) => ({
      key: String(m.id),
      row: Math.floor(i / layout.cols),
      col: i % layout.cols,
      rows: layout.rows,
      cols: layout.cols,
      outName: `assets/scene/groupgrid_cell_${m.id}_${ts}.png`,
    }))
    // 所有本次裁切格的确定性落盘 URL（含 splitGridCells 中途抛错前已写出的部分格）
    const allCellFileUrls = cells.map((c) => `${UPLOADS_URL_SLASH}${c.outName}`)
    try {
      const split = await splitGridCells(storedUrl, cells)
      const written = []
      const unwrittenCellUrls = []
      for (const m of members) {
        const cell = split.updates.find((u) => u.key === String(m.id))
        if (!cell) continue
        // 分钟级生图期间场景可能被删/重建（id 变）或改组（id 未变但已不属于本空间组）：
        // 两者都不得写入，否则会把 A 组的裁切格盖到 B 组场景母版上。失效格文件并入回收候选。
        const curRow = queryOne('SELECT image_url, gen_context FROM scenes WHERE id = ? AND episode_id = ?', [m.id, ep])
        const stillInGroup = curRow
          ? queryOne('SELECT 1 AS hit FROM scene_analysis WHERE episode_id = ? AND scene_id = ? AND spatial_group = ? LIMIT 1', [ep, m.id, g])
          : null
        if (!curRow || !stillInGroup) {
          unwrittenCellUrls.push(cell.url)
          continue
        }
        let prevCtx = null
        try { prevCtx = JSON.parse(curRow?.gen_context || '') } catch { prevCtx = null }
        if (!prevCtx || typeof prevCtx !== 'object') prevCtx = {}
        prevCtx.b = baseImg || ''
        prevCtx.l = layoutImg || ''
        prevCtx.d = assetDescHash(m.summary)
        prevCtx.g = bareUrl(storedUrl)
        const cacheBust = `${cell.url}?t=${ts}`
        // 同源出图直接覆盖各场景母版图，必须与 /asset-image 同口径进版本带：否则旧图从未入历史，
        // 版本带查不到、无法恢复，且历史接口首次访问只会把当前图补成 initial。
        const oldImg = String(curRow?.image_url || '').split('?')[0]
        const newBare = String(cell.url || '').split('?')[0]
        if (oldImg && oldImg !== newBare) {
          const hasInitial = queryOne('SELECT id FROM asset_image_history WHERE asset_type = ? AND asset_id = ? AND image_url = ?', ['scene', m.id, oldImg])
          if (!hasInitial) {
            execute('INSERT INTO asset_image_history (asset_type, asset_id, image_url, description, source, instruction) VALUES (?, ?, ?, ?, ?, ?)',
              ['scene', m.id, oldImg, m.summary || '', 'initial', '历史版本'])
          }
        }
        execute('UPDATE scenes SET image_url = ?, gen_context = ? WHERE id = ?', [cacheBust, JSON.stringify(prevCtx), m.id])
        execute('INSERT INTO asset_image_history (asset_type, asset_id, image_url, description, source, instruction) VALUES (?, ?, ?, ?, ?, ?)',
          ['scene', m.id, newBare, m.summary || '', 'generate', '同源出图'])
        written.push({ sceneId: m.id, title: m.title, url: cacheBust })
      }
      if (!written.length) {
        // 零落库：本次整图与全部裁切格均无人采用，按全局引用过滤回收文件；HTTP 409 让前端弹失败而非「0 个场景完成」假成功
        const candidates = [bareUrl(storedUrl), ...allCellFileUrls]
        try { removeLocalUploads(filterUnreferencedUploadUrls(candidates), uploadsDir) } catch (e) {
          console.warn('[/generate/scene-group-grid] 零落库文件回收失败:', e.message)
        }
        return res.status(409).json({ success: false, error: `同源出图未落库：生成期间目标场景已被删除或已调整空间分组（原组「${g}」0 个场景可写入），请刷新场景分组后重试` })
      }
      if (unwrittenCellUrls.length) {
        try { removeLocalUploads(filterUnreferencedUploadUrls(unwrittenCellUrls), uploadsDir) } catch (e) {
          console.warn('[/generate/scene-group-grid] 失效裁切格清理失败（不影响其它场景）:', e.message)
        }
      }
      res.json({ success: true, group: g, gridImageUrl: `${bareUrl(storedUrl)}?t=${ts}`, written, failedCells: cells.length - written.length })
    } catch (err) {
      // 切格/写库中途异常：已落盘但未被 DB 引用的整图与部分格文件按引用过滤回收（已提交的场景图受 DB 引用保护）
      try {
        removeLocalUploads(filterUnreferencedUploadUrls([bareUrl(storedUrl), ...allCellFileUrls]), uploadsDir)
      } catch (e) {
        console.warn('[/generate/scene-group-grid] 异常残留文件清理失败:', e.message)
      }
      throw err
    }
  } catch (err) {
    console.error('[/generate/scene-group-grid] error:', err)
    res.status(err.status || 500).json({ error: err.message })
  } finally {
    groupGridInflight.delete(inFlightKey)
  }
})

// 按资产查最近的生成记录（含实际发送的提示词）——「图不满意时看系统到底说了什么」。
router.get('/asset-history', (req, res) => {
  const { type, id } = req.query
  if (!type || !id) return res.status(400).json({ error: 'type, id 必填' })
  const meta = ASSET_META[type]
  if (!meta) return res.status(400).json({ error: `type 必须是 ${ASSET_TYPES.join('/')}` })
  const rows = query(
    `SELECT model, prompt, success, error_family, error_msg, latency_ms, created_at
     FROM ai_calls
     WHERE task = ?
     ORDER BY id DESC
     LIMIT 20`,
    [`asset-${type}-${id}`]
  )
  res.json({ records: rows })
})

router.post('/asset-image', async (req, res) => {
  const { type, id, prompt, provider, refImageUrl, editInstruction, stateKey } = req.body
  if (!type || !id || !prompt) return res.status(400).json({ error: 'type, id, prompt 必填' })

  // 类型 → 表 / 列全部走 ASSET_META 单一事实源，新增资产类型只加数据不改进这里。
  const meta = ASSET_META[type]
  if (!meta) return res.status(400).json({ error: `type 必须是 ${ASSET_TYPES.join('/')}` })

  const asset = queryOne(`SELECT ${meta.listCols} FROM ${meta.table} WHERE id = ?`, [id])
  if (!asset) return res.status(404).json({ error: '资产不存在' })
  // 状态版图（2026-10-25 激活）：type=prop + stateKey = 给道具的某个非默认状态出专属图，
  // 结果挂 asset_states.image_url（出片时替换母版参考图）。仅 prop 支持；状态行必须在
  // 状态库真实存在（防手滑/自造 key）；stateKey 落库前规范化为库内原键。
  let stateKeyCanon = ''
  if (type === 'prop' && String(stateKey || '').trim()) {
    const propName = queryOne('SELECT name FROM props WHERE id = ?', [id])?.name
    if (propName) {
      const row = queryOne(
        "SELECT state_key FROM asset_states WHERE asset_type = 'prop' AND asset_key = ? AND state_key = ?",
        [propName, String(stateKey).trim()]
      )
      if (!row) return res.status(404).json({ error: `道具「${propName}」没有状态「${String(stateKey).trim()}」` })
      stateKeyCanon = row.state_key
    }
  }
  // 名字开跑前留底：生图是分钟级长任务，期间资产列表可能被保存（角色/道具是
  // 删表重插、行 id 会变），完成后要靠名字把结果重挂回当前行（见成功分支的 rowId）
  const startName = String(queryOne(`SELECT ${meta.nameField} AS name FROM ${meta.table} WHERE id = ?`, [id])?.name || '')
  try {
    assertScriptConfirmed(asset.episode_id)
    assertNotStale(asset.episode_id, 'assets')
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message })
  }

  // 场景图出图前置校验：所在组还没定基准图（pending）时拒绝出图。
  // 「代表场景先出图 → 人审定基准 → 其他成员照基准画」是功能成立的先后，
  // 前端成员卡已锁，这里兜底防绕过。单场景组与已跳过的组不受影响。
  // 豁免：代表场景（组内场景号最小）自己必须能出图，否则基准图死锁。
  if (type === 'scene') {
    try {
      const sa = queryOne('SELECT spatial_group FROM scene_analysis WHERE episode_id = ? AND scene_id = ?', [asset.episode_id, id])
      if (sa?.spatial_group) {
        const review = queryOne('SELECT status FROM spatial_group_review WHERE episode_id = ? AND spatial_group = ?', [asset.episode_id, sa.spatial_group])
        if (review?.status === 'pending') {
          const rep = queryOne(
            `SELECT sa.scene_id FROM scene_analysis sa
             JOIN scenes s ON s.id = sa.scene_id
             WHERE sa.episode_id = ? AND sa.spatial_group = ?
             ORDER BY s.scene_number ASC, s.id ASC
             LIMIT 1`,
            [asset.episode_id, sa.spatial_group]
          )
          if (!rep || Number(rep.scene_id) !== Number(id)) {
            return res.status(409).json({ error: `该场景所在组（${sa.spatial_group}）还没定参考图，请先在场景页生成并确认基准图` })
          }
        }
      }
    } catch (err) {
      console.warn('[/generate/asset-image] 组状态校验失败（放行）:', err.message)
    }
  }

  const jobKey = `asset:${type}:${id}${stateKeyCanon ? `#${stateKeyCanon}` : ''}`
  // 服务端防重：出图是分钟级长任务，双击/多端并发会双发请求、双扣额度并叠写
  // description。/shot-grid 早有同款 409，此处对齐（2026-10-25）；过期条目按已死放行。
  const existingJob = imageJobsInflight.get(jobKey)
  if (existingJob && Date.now() - existingJob.startedAt <= IMAGE_JOB_STALE_MS) {
    return res.status(409).json({ error: '该资产正在出图（进行中），请等待完成后再试' })
  }
  imageJobsInflight.set(jobKey, { assetType: type, assetId: id, startedAt: Date.now() })

  let spatialLock = null
  if (type === 'scene') {
    try {
      const g = await resolveSceneSpatialGroup(asset.episode_id, id)
      if (g && g.group) {
        spatialLock = await acquireSpatialGroupLock(`${asset.episode_id}:${g.group}`, `scene#${id}`)
      }
    } catch (e) {
      console.warn('[/generate/asset-image] 空间组串行锁获取失败（降级为不串行）:', e.message)
      spatialLock = null
    }
  }

  try {
    const safeId = String(id).replace(/[^\w-]/g, '')
    // 角色级画风覆盖已随 design_system 字段下线（2026-11-05）移除：角色外观唯一事实源
    // 是 description，画风由项目画风统一。角色普通重画（freshFromText）不挂上一版旧图，
    // 直接走下方「首次出图」分支（仅画风锚图或纯文字），避免旧造型把新描述顶回去；
    // 局部改图走 editInstruction（前端不带 freshFromText），旧参考图与改图分支原样保留。
    const freshFromText = type === 'character' && req.body.freshFromText === true
    const refList = freshFromText
      ? []
      : (Array.isArray(refImageUrl) ? refImageUrl : refImageUrl ? [refImageUrl] : [])
        .map((u) => String(u).split('?')[0].trim()).filter(Boolean)
    const anchorRefs = [...refList]
    if (!anchorRefs.length && !freshFromText) {
      let curUrl = (queryOne(`SELECT image_url FROM ${assetTable(type)} WHERE id = ?`, [id])?.image_url || '').split('?')[0]
      if (type === 'character') {
        const mc = queryOne('SELECT project_character_id FROM characters WHERE id = ?', [id])
        if (mc?.project_character_id) {
          curUrl = (queryOne('SELECT image_url FROM project_characters WHERE id = ?', [mc.project_character_id])?.image_url || '').split('?')[0]
        }
      }
      if (curUrl) anchorRefs.push(curUrl)
    }
    const liveRefs = anchorRefs.filter(isLiveRefUrl)
    const uniqueName = assetImageRelName(type, safeId)
    const subject = assetLabel(type)
    const imgOpts = { filename: uniqueName, provider, usageContext: { episodeId: asset.episode_id, task: `asset-${type}-${id}` } }
    // E3（Skill asset-spatial-ledger.md:183 画幅铁律）：资产图一律走资产通道的横版固定尺寸，
    // 与项目画幅解耦——参考图只锁长相/空间/材质，成片构图由镜头侧控制。
    // 此前只有 character 设 size，scene/prop 回落到通道默认（'1K'，方向不定），
    // 9:16 项目下场景图可能出竖图，与铁律相反。注意 assetSize 默认 1536x1024 是 3:2
    // （gpt-image 系唯一的横版档），要真 16:9 需把 ZIKL_ASSET_SIZE 设为模型支持的 16:9 档。
    const assetSize = config.image.zikl.assetSize
    if (assetSize) imgOpts.size = assetSize
    // W2：角色也挂画风锚图——此前只有场景/道具注入锚图，一致性要求最高的角色反而纯文本生图，
    // 是「角色画风各画各的」的直接成因之一。锚图对角色只贡献笔触/上色/线条/材质四项技法。
    const styleAnchor = resolveStyleAnchorUrl(asset.episode_id)
    const anchorLive = styleAnchor && !liveRefs.includes(styleAnchor) && isLiveRefUrl(styleAnchor) ? styleAnchor : ''

    let sceneAnchorRefs = []
    let sceneAnchorHints = []
    let hasSpatialRef = false
    let sceneElements = []
    let sceneSharedEnv = []
    let sceneRelations = []
    let sceneSpatialRole = ''
    let sceneSummary = ''
    let sceneCameraSlot = ''
    // 本次出图实际注入的锚指纹（成功后写进 scenes.gen_context，供过时判定比对）
    let sceneGenBaselineFp = ''
    let sceneGenLayoutFp = ''
    if (type === 'scene') {
      try {
        const anchorResult = await buildAnchorRefsForScene(asset.episode_id, id)
        sceneAnchorRefs = anchorResult.refs.filter((u) => isLiveRefUrl(u))
        sceneAnchorHints = anchorResult.promptHints
        sceneElements = anchorResult.elements || []
        sceneSharedEnv = anchorResult.sharedEnv || []
        sceneRelations = anchorResult.relations || []
        sceneSpatialRole = String(anchorResult.spatialRole || '').trim()
        sceneCameraSlot = String(anchorResult.cameraSlot || '').trim()
        sceneSummary = String(queryOne('SELECT summary FROM scenes WHERE id = ?', [id])?.summary || '')
        hasSpatialRef = (anchorResult.anchors || []).some(isSpatialSeriesAnchor)
        sceneAnchorRefs = sceneAnchorRefs.filter((u) => !liveRefs.includes(u) && u !== anchorLive)
        for (const a of anchorResult.anchors || []) {
          if (a?.type === LAYOUT_ANCHOR_TYPE && a.image) sceneGenLayoutFp = String(a.image)
          if (a?.type === SPATIAL_ANCHOR_TYPE && a.image) sceneGenBaselineFp = String(a.image)
        }
        if (sceneAnchorRefs.length) {
          console.log(`[/generate/asset-image] 场景锚点 ${sceneAnchorRefs.length} 张:`, sceneAnchorHints)
        }
        if (hasSpatialRef) {
          console.log(`[/generate/asset-image] 组锚生效: ${JSON.stringify(anchorResult.anchors.filter(isSpatialSeriesAnchor).map((a) => a.key))}`)
        }
      } catch (e) {
        console.warn('[/generate/asset-image] 场景锚点查询失败（降级为无锚点）:', e.message)
      }
    }

    const styleNote = buildAssetStyleNote(asset.episode_id, type)
    let promptFinal = String(prompt || '')
    if (styleNote && !promptFinal.includes('【服务端画风约束】') && !promptHasAssetStyle(promptFinal, asset.episode_id, type)) promptFinal += `。${styleNote}`
    if (type === 'scene') {
      const elNote = buildElementNote(sceneElements)
      if (elNote && !promptFinal.includes(ELEMENT_NOTE_TAG)) promptFinal += elNote
      const envNote = buildSharedEnvNote(sceneSharedEnv)
      if (envNote && !promptFinal.includes(SHARED_ENV_NOTE_TAG)) promptFinal += envNote
      const relNote = buildRelationNote(sceneRelations)
      if (relNote && !promptFinal.includes(RELATION_NOTE_TAG)) promptFinal += relNote
      if (!promptFinal.includes(SCENE_NO_PERSON_TAG)) promptFinal += sceneNoPersonNote(sceneSpatialRole, sceneSummary)
      // 标准机位锚（与组图同源出图同源）：单场出图同样挂机位语义，治取景跨度漂移
      const camSlot = CAMERA_SLOT_NAMES.has(sceneCameraSlot) ? sceneCameraSlot : ''
      if (camSlot && !promptFinal.includes('本场标准机位')) {
        promptFinal += `（本场标准机位：「${camSlot}」——${cameraNote(camSlot)}。机位高度、视角与取景范围按该标准机位语义执行，与同组其它机位区分开。）`
      }
    }

    // —— scene 专用参考图装配 ——
    // 参考图按角色排序：基准图（空间+光照锚）→ 布局图（位置关系锚）→ 本场旧图（仅画风质感）→ 画风锚图，
    // 并生成逐张编号的角色注记。旧版把本场旧图放参考图1，还写「以参考图1为视角、构图基准，
    // 严格保持一致」，每场都被锁死在上一版构图上（组内越画越像），与「本场机位」的文字视角要求
    // 直接冲突；这里改为视角一律以本场文字描述为准，旧图只允许贡献笔触与质感。
    const isSceneAsset = type === 'scene'
    let sceneOrderedRefs = []
    let sceneRefNotes = ''
    if (isSceneAsset) {
      const pushSceneRef = (url, role) => {
        const u = String(url || '').split('?')[0].trim()
        if (!u || !isLiveRefUrl(u) || sceneOrderedRefs.includes(u)) return
        sceneOrderedRefs.push(u)
        sceneRefNotes += `（参考图${sceneOrderedRefs.length}为${role}。）`
      }
      pushSceneRef(sceneGenBaselineFp, '人审基准图（与本场同一物理空间）：各物体的形态、朝向与彼此的相对位置关系必须与它保持连续，但透视关系、前后景层次、画面占比、取景范围、视角、机位高度、景别一律以本场文字描述为准，严禁照搬它的构图；光照以共有环境注记中的组级光照常量为准')
      pushSceneRef(sceneGenLayoutFp, '布局示意图（俯视/轴测示意画法）：只约束各物体的相对位置、朝向与距离比例，严禁继承它的示意画法与俯视视角')
      pushSceneRef(liveRefs[0] || '', '本场上一版图：只用于保持画风笔触、线条与材质质感，严禁继承它的视角、构图与光照')
      pushSceneRef(anchorLive, '画风锚图：只取笔触、上色、线条与材质质感四项技法，严禁继承其内容、构图、季节、天气与整体色温倾向')
    }

    let result
    const runSceneGeneration = async (retryNote = '', fileName = uniqueName) => {
    const promptWithRetry = retryNote ? promptFinal + retryNote : promptFinal
    const basePrompt = hasSpatialRef ? swapSceneLightingNote(promptWithRetry) : promptWithRetry
    const imgOptsAttempt = { ...imgOpts, filename: fileName }
    const sceneHintNote = sceneAnchorHints.length
      ? `特别注意：${sceneAnchorHints.join('；')}。${hasSpatialRef ? ANCHOR_PRIORITY_NOTE : ''}`
      : ''
    if (refList.length && liveRefs.length) {
      let instruction = String(editInstruction || basePrompt).trim()
      if (styleNote && !instruction.includes('【服务端画风约束】') && !promptHasAssetStyle(instruction, asset.episode_id, type)) instruction += `。${styleNote}`
      if (isSceneAsset && !instruction.includes(SCENE_NO_PERSON_TAG)) instruction += sceneNoPersonNote(sceneSpatialRole, sceneSummary)
      const saRefs = sceneAnchorRefs.slice(0, Math.max(0, config.asset.maxRefs - liveRefs.length))
      const editPrompt =
        `以参考图中的${subject}为唯一形象基准，` +
        `严格保持其外形/结构/五官/表情风格/配色/描边等一切既有特征完全不变，` +
        `仅按以下要求修改画面：${instruction}。` +
        sceneHintNote +
        (anchorLive
          ? `除该修改外，其余形象细节与参考图保持一致，不要新增参考图中不存在的元素。` + buildAnchorNote(liveRefs.length + saRefs.length)
          : `除该修改外，其余所有细节与参考图保持一致，不要新增参考图中不存在的元素。`)
      result = await generateStoryboardImage(editPrompt, [...liveRefs, ...saRefs, ...(anchorLive ? [anchorLive] : [])], imgOptsAttempt)
    } else if (refList.length) {
      const refs2 = [...sceneAnchorRefs, ...(anchorLive ? [anchorLive] : [])]
      if (!refs2.length) {
        result = await generateImage(basePrompt, imgOptsAttempt)
      } else {
        const lead = sceneAnchorRefs.length
          ? `以参考图${anchorLive ? `1~${sceneAnchorRefs.length}` : ''}为【空间与道具锚点】，严格保持同一物理空间的结构、地标物体形态与光照方向连续；按以下描述绘制：`
          : ''
        const p2 = lead + basePrompt + sceneHintNote + (anchorLive ? buildAnchorNote(sceneAnchorRefs.length) : '')
        result = await generateStoryboardImage(p2, refs2, imgOptsAttempt)
      }
    } else if (liveRefs.length) {
      if (isSceneAsset && sceneOrderedRefs.length) {
        const sceneRedrawPrompt =
          `按本场文字描述重绘场景图，视角、机位高度、景别与画面主体占比一律以本场文字描述为准，与同组其它场景的构图区分开。` +
          `按以下描述绘制：${basePrompt}。${sceneRefNotes}`
        result = await generateStoryboardImage(sceneRedrawPrompt, sceneOrderedRefs, imgOptsAttempt)
      } else {
      const saRefs = sceneAnchorRefs.slice(0, Math.max(0, config.asset.maxRefs - liveRefs.length))
      const saRoleNote = saRefs.length
        ? `（参考图${liveRefs.length + 1}${saRefs.length > 1 ? `~${liveRefs.length + saRefs.length}` : ''}为【同空间邻场锚点】：` +
          `仅用于校准与本场共有物体的形态、颜色、材质与破损状态，以及跨场空间结构的连续性；` +
          `严禁继承其视角、构图与光照——本图的视角、构图与空间布局一律以文字描述为准。）`
        : ''
      // 纯重新生成（前端未带参考图，参考图1是服务端自动挂的上一版图）：文字描述是唯一基准，
      // 旧图降级为「只保持笔触质感」（对齐上方场景分支的同款语义）。此前这里把旧图硬锁为
      // 「形象基准，严格保持外形/结构/比例完全一致」，纠错性重生成（改描述/改造型体系后再
      // 生成）会被旧图顶回旧形态——七仔 2026-10-25 二次实证：写实材质+四足文案全在，
      // 仍被旧人形参考图锁死。
      const styleRoleNote = anchorLive
        ? `（参考图${liveRefs.length + saRefs.length + 1}为【画风锚图】，仅用于锁定笔触、上色、线条与材质质感；禁止继承其内容、构图、季节、天气与整体色温倾向。）`
        : ''
      const freshRegenPrompt =
        `按以下描述重新绘制${subject}设定图，视角、构图、体态与比例一律以本次文字描述为准：${basePrompt}。` +
        sceneHintNote + saRoleNote +
        `（参考图1为${subject}的上一版图：仅用于保持笔触、上色与材质质感的大方向，` +
        `严禁继承它的构图、体态、站姿与比例，严禁以旧图为准覆盖文字描述；文字与旧图冲突时一律以文字为准。）` +
        styleRoleNote
      result = await generateStoryboardImage(freshRegenPrompt, [...liveRefs, ...saRefs, ...(anchorLive ? [anchorLive] : [])], imgOptsAttempt)
      }
    } else if (anchorLive) {
      if (isSceneAsset && sceneOrderedRefs.length) {
        const sceneFreshPrompt =
          `按本场文字描述绘制一张全新的场景环境空镜头，视角、机位高度、景别与画面主体占比一律以本场文字描述为准。` +
          `按以下描述绘制：${basePrompt}。${sceneRefNotes}`
        result = await generateStoryboardImage(sceneFreshPrompt, sceneOrderedRefs, imgOptsAttempt)
      } else {
      // W2：subject 感知——场景叫环境空镜，角色/道具按各自主体称谓，不再一律写「环境空镜头」
      const subjectNoun = isSceneAsset ? '环境空镜头' : `全新的${subject}图（${type === 'character' ? '四格设定稿版式（面部特写+无脸三视角全身）' : '四格设定图版式（正面/45°侧/俯视/细节）'}）`
      const anchorOnlyPrompt =
        `按以下描述绘制一张${subjectNoun}：${basePrompt}。` +
        sceneHintNote +
        buildAnchorNote(sceneAnchorRefs.length)
      const allRefs = [...sceneAnchorRefs, anchorLive]
      result = await generateStoryboardImage(anchorOnlyPrompt, allRefs, imgOptsAttempt)
      }
    } else if (sceneAnchorRefs.length) {
      const sceneAnchorPrompt =
        `按本场文字描述绘制场景环境空镜头，视角、机位高度、景别与画面主体占比一律以本场文字描述为准。` +
        `按以下描述绘制：${basePrompt}。${sceneRefNotes}`
      result = await generateStoryboardImage(sceneAnchorPrompt, sceneOrderedRefs, imgOptsAttempt)
    } else {
      result = await generateImage(basePrompt, imgOptsAttempt)
    }
    return result
    }   

    result = await runSceneGeneration('', uniqueName)
    if (result.success) {
      let storedUrl = result.url
      if (!storedUrl.startsWith(UPLOADS_URL_SLASH)) {
        let lastErr = null
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            const buf = await insecureDownload(storedUrl)
            const localAbs = path.join(uploadsDir, uniqueName)
            fs.mkdirSync(path.dirname(localAbs), { recursive: true })
            fs.writeFileSync(localAbs, buf)
            storedUrl = `${uploadsUrl(uniqueName)}`
            lastErr = null
            break
          } catch (e) {
            lastErr = e
            console.warn(`[/asset-image] 远程图落本地第 ${attempt} 次失败：`, e.message)
          }
        }
        if (lastErr) {
          return res.json({ success: false, error: '图片已生成但本地保存失败（远程链接无法下载），请重试' })
        }
      }
      const cacheBust = `${storedUrl}${storedUrl.includes('?') ? '&' : '?'}t=${Date.now()}`
      const newBareUrl = storedUrl.split('?')[0]

      // —— 回写前重挂目标行 ——：生成期间资产列表可能被保存过（角色/道具保存是
      // 删表重插，行 id 每次都变）。按 id 找不到行时，用开跑前留底的名字在同一集
      // 里找回当前行；找不回（资产已被删）则记告警并如实返回失败——按旧 id 打
      // 空 UPDATE 会把已计费的图无声丢掉，还向前端报成功。
      let rowId = id
      if (!queryOne(`SELECT id FROM ${meta.table} WHERE id = ?`, [rowId])) {
        const relink = startName
          ? queryOne(
              `SELECT id FROM ${meta.table} WHERE episode_id = ? AND ${meta.nameField} = ? ORDER BY id DESC LIMIT 1`,
              [asset.episode_id, startName]
            )
          : null
        if (relink) {
          rowId = Number(relink.id)
          console.log(`[/asset-image] 生成期间资产行已重建（旧 id=${id}），按名字「${startName}」重挂到 id=${rowId}`)
        } else {
          recordAlert({
            level: 'warn', source: 'assetImageOrphan', episodeId: asset.episode_id ?? null,
            message: `${assetLabel(type)}「${startName || id}」的图已生成，但其资产行在生成期间被删除，图片未能落库`,
            detail: `type=${type} oldId=${id} url=${newBareUrl}`,
          })
          // 落库失败：已生成的新图若无人引用则回收文件，避免生成失败分支在 uploads 留下孤儿文件
          try { removeLocalUploads(filterUnreferencedUploadUrls([newBareUrl]), uploadsDir) } catch { }
          return res.json({ success: false, error: `图已生成，但该${assetLabel(type)}在生成期间被删除，未能落库` })
        }
      }

      const histAssetId = type === 'character'
        ? (queryOne('SELECT project_character_id FROM characters WHERE id = ?', [rowId])?.project_character_id || null)
        : rowId

      const descCol = assetDescField(type)
      const oldRow = queryOne(`SELECT image_url, ${descCol} AS description FROM ${assetTable(type)} WHERE id = ?`, [rowId])
      let oldDesc = oldRow?.description || ''
      let oldImg = (oldRow?.image_url || '').split('?')[0]
      if (histAssetId && type === 'character') {
        const master = queryOne('SELECT image_url, description FROM project_characters WHERE id = ?', [histAssetId])
        if (master) { oldImg = (master.image_url || '').split('?')[0]; oldDesc = master.description || '' }
      }
      if (histAssetId && oldImg && oldImg !== newBareUrl) {
        const hasInitial = queryOne('SELECT id FROM asset_image_history WHERE asset_type = ? AND asset_id = ? AND image_url = ?', [type, histAssetId, oldImg])
        if (!hasInitial) {
          execute('INSERT INTO asset_image_history (asset_type, asset_id, image_url, description, source, instruction) VALUES (?, ?, ?, ?, ?, ?)',
            [type, histAssetId, oldImg, oldDesc, 'initial', '历史版本'])
        }
      }

      // 「以当前图按指令改造」对三类资产统一语义：新指令并入中文描述（资产唯一事实源），旧英文清空后
      // 按新中文重译；否则道具/场景图已变但文字仍是旧版（UI 明确承诺「描述自动同步」），后续出片
      // 文字定义与参考图互斥。
      const editApplied = Boolean(refList.length && editInstruction)
      const descWithInstruction = (base) => {
        const cur = String(base || '').replace(/[。；;\s]*$/, '')
        return (cur ? cur + '，' : '') + String(editInstruction || '').trim() + '。'
      }
      const finalEditedDesc = editApplied ? descWithInstruction(oldDesc) : oldDesc

      if (type === 'scene') {
        // 记录本次出图的注入上下文：之后基准/布局换了版本、或场景描述改了，
        // 比对 gen_context 即可判定这张图「过时」该不该重出。
        const genCtx = JSON.stringify({
          b: sceneGenBaselineFp,
          l: sceneGenLayoutFp,
          d: assetDescHash(editApplied ? finalEditedDesc : asset.summary),
        })
        if (editApplied) {
          execute('UPDATE scenes SET image_url = ?, gen_context = ?, summary = ?, summary_en = ? WHERE id = ?',
            [cacheBust, genCtx, finalEditedDesc, '', rowId])
          await ensureScenesEnglish(asset.episode_id ?? null)
        } else {
          execute('UPDATE scenes SET image_url = ?, gen_context = ? WHERE id = ?', [cacheBust, genCtx, rowId])
        }
      } else if (type === 'prop' && stateKeyCanon) {
        // 状态版图：挂到 asset_states 行（按道具名定位——生成期间道具表可能删表重插换 id，
        // 与上方 relink 后的 rowId 取当前名同口径）。状态行被删则如实失败，不静默丢图。
        const propName = queryOne('SELECT name FROM props WHERE id = ?', [rowId])?.name || startName
        const oldStateImg = queryOne("SELECT image_url FROM asset_states WHERE asset_type = 'prop' AND asset_key = ? AND state_key = ?", [propName, stateKeyCanon])?.image_url || ''
        const updated = execute(
          "UPDATE asset_states SET image_url = ? WHERE asset_type = 'prop' AND asset_key = ? AND state_key = ?",
          [cacheBust, propName, stateKeyCanon]
        )
        if (!updated.changes) {
          try { removeLocalUploads(filterUnreferencedUploadUrls([newBareUrl]), uploadsDir) } catch { }
          recordAlert({
            level: 'warn', source: 'assetImageOrphan', episodeId: asset.episode_id ?? null,
            message: `道具「${propName || startName}」的状态「${stateKeyCanon}」图已生成，但状态行在生成期间被删除，图片未能落库`,
            detail: `type=propState key=${stateKeyCanon} url=${newBareUrl}`,
          })
          return res.json({ success: false, error: '图已生成，但该状态在生成期间被删除，未能落库' })
        }
        // 状态图重出直接覆盖 asset_states.image_url 且不进母版版本带：旧状态图若已无任何引用则回收，避免磁盘孤儿。
        if (oldStateImg) {
          try { removeLocalUploads(filterUnreferencedUploadUrls([oldStateImg]), uploadsDir) } catch { }
        }
      } else if (editApplied && type === 'prop') {
        execute('UPDATE props SET image_url = ?, description = ?, description_en = ? WHERE id = ?',
          [cacheBust, finalEditedDesc, '', rowId])
        await ensurePropsEnglish(asset.episode_id ?? null)
      } else {
        execute(`UPDATE ${assetTable(type)} SET image_url = ? WHERE id = ?`, [cacheBust, rowId])
      }
      if (type === 'character' && histAssetId) {
        const newDesc = editApplied
          ? (() => { const cur = queryOne('SELECT description FROM project_characters WHERE id = ?', [histAssetId])?.description || ''; const base = cur.replace(/[。；;\s]*$/, ''); return (base ? base + '，' : '') + editInstruction + '。' })()
          : oldDesc
        // 资产描述可见性否定闸门（补「敞口 3」）：newDesc 里含用户手输的「改造」指令，会被
        // 写进主档并同步到所有集，随后逐字进出片 prompt。用户手输 → 按 route 口径判定，
        // ASSET_DESC_GUARD_BLOCK=1 时 400，让他改写指令后重来（此处在 try/finally 内，
        // return 不影响空间锁与 inflight 的释放）。
        const newDescIssues = guardAssetBatch({
          kind: 'character',
          episodeId: asset.episode_id ?? null,
          mode: 'route',
          items: [{
            // ASSET_META.character.listCols 只含 id/episode_id，名字要单独取
            name: queryOne('SELECT name FROM characters WHERE id = ?', [rowId])?.name || '',
            fields: [{ label: 'description', value: newDesc, lang: 'zh' }],
          }],
        }).issues
        if (shouldBlockAssetDesc(newDescIssues)) return res.status(400).json(descGuardRejection(newDescIssues))
        // 中英同步根治（2026-10-24）：修图指令追加进中文 description 后，旧英文外观必须失效——
        // 否则出片英文通道照旧值渲染（seg218 黑白熊猫事故根因）。此处中文既已改写，
        // 事务外立即按新中文重译回填，不能让资产停在「英文缺失」态（出片前校验会直接 422 拦下）。
        // 【2026-10-25】原这里还落告警提醒用户复核 identity_markers——该字段已下线
        // （全链路零消费），告警一并删除。
        const descChanged = newDesc !== oldDesc
        execute(
          `UPDATE project_characters SET image_url = ?, description = ?, updated_at = CURRENT_TIMESTAMP
             ${descChanged ? ", description_en = '', description_en_source_fp = ''" : ''} WHERE id = ?`,
          [cacheBust, newDesc, histAssetId]
        )
        if (descChanged) {
          const charName = queryOne('SELECT name FROM characters WHERE id = ?', [rowId])?.name || '未命名'
          recordAlert({
            level: 'warn', source: 'characterEditZhEnStale', episodeId: asset.episode_id ?? null,
            message: `角色「${charName}」的外观描述已通过修图更新，正在按新中文重译英文外观`,
            detail: `新中文描述：${newDesc.slice(0, 300)}`,
          })
        }
        syncProjectCharacterToEpisodes(histAssetId)
        if (descChanged) {
          const projectId = asset.episode_id
            ? queryOne('SELECT project_id FROM episodes WHERE id = ?', [asset.episode_id])?.project_id
            : null
          if (projectId) await ensureCharactersEnglish(projectId)
        }
        execute('INSERT INTO asset_image_history (asset_type, asset_id, image_url, description, source, instruction) VALUES (?, ?, ?, ?, ?, ?)',
          [type, histAssetId, newBareUrl, newDesc, refList.length ? 'edit' : 'generate', editInstruction || ''])
      } else if (histAssetId && !(type === 'prop' && stateKeyCanon)) {
        // 状态版图不进 asset_image_history：历史版本表按母版资产组织，状态图的版本管理
        // 由 asset_states 行自身承担（重出直接覆盖），避免历史列表被状态图刷屏
        execute('INSERT INTO asset_image_history (asset_type, asset_id, image_url, description, source, instruction) VALUES (?, ?, ?, ?, ?, ?)',
          [type, histAssetId, newBareUrl, finalEditedDesc, refList.length ? 'edit' : 'generate', editInstruction || ''])
      }
      result.url = cacheBust
      result.styleAnchor = anchorLive || null
      if (type === 'scene') {
        result.sceneElements = sceneElements
        result.sceneSharedEnv = sceneSharedEnv
      }
      result.description = histAssetId
        ? (type === 'character'
          ? (queryOne('SELECT description FROM project_characters WHERE id = ?', [histAssetId])?.description || '')
          : (editApplied ? finalEditedDesc : undefined))
        : undefined

    }
    res.json(result)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message })
  } finally {
    releaseSpatialGroupLock(spatialLock)
    imageJobsInflight.delete(jobKey)
  }
})

router.get('/scene-spatial-groups', async (req, res) => {
  const episodeId = Number(req.query.episodeId)
  if (!episodeId) return res.status(400).json({ error: 'episodeId 必填' })
  try {
    const rows = await listSceneSpatialGroups(episodeId)
    const groups = {}
    for (const r of rows) {
      groups[String(r.sceneId)] = {
        group: r.spatialGroup || '',
        role: r.spatialRole || '',
        sceneNumber: r.sceneNumber || 0,
        hasImage: !!r.hasImage,
        status: r.reviewStatus || '',
      }
    }
    res.json({ success: true, episodeId, groups })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// 智能批量出图的计划接口：一次查全每组的管线状态（组 status / 布局三态 / 集级
// route / 基准指纹）+ 每张图的判定（missing / stale / staleReasons）。
// 前端「补出全部」「整组出图」据此分波执行（W1 布局 → W2 代表+自动确认 → W3 组员），
// 波次编排在前端，这里只负责给判定，不发起任何生成。
router.get('/scene-out-plan', async (req, res) => {
  const episodeId = Number(req.query.episodeId)
  if (!episodeId) return res.status(400).json({ error: 'episodeId 必填' })
  try {
    const ep = queryOne('SELECT id FROM episodes WHERE id = ?', [episodeId])
    if (!ep) return res.status(404).json({ error: 'episode 不存在' })
    try { await ensureSceneAnalysis(episodeId) } catch (e) {
      console.warn('[/scene-out-plan] 场景分析失败（降级为无组）:', e.message)
    }
    // 未归组场景兜底成一场一组：与 /spatial-group-review/status 的行为保持一致，
    // 否则场景页显示组卡、plan 却把它归进 ungrouped，两边对不上
    try { normalizeSceneGrouping(episodeId) } catch (e) {
      console.warn('[/scene-out-plan] 兜底归组失败（降级为原样）:', e.message)
    }
    const route = getLayoutRoute(episodeId)

    const groupRows = query(
      `SELECT spatial_group, COUNT(*) AS member_count
       FROM scene_analysis
       WHERE episode_id = ? AND TRIM(COALESCE(spatial_group, '')) != ''
       GROUP BY spatial_group
       ORDER BY MIN(scene_number) ASC`,
      [episodeId]
    )
    const reviewMap = new Map(
      query('SELECT * FROM spatial_group_review WHERE episode_id = ?', [episodeId])
        .map((r) => [r.spatial_group, r])
    )

    const groups = []
    let missingCount = 0
    let staleCount = 0
    for (const g of groupRows) {
      const groupName = g.spatial_group
      const memberCount = Number(g.member_count || 0)
      const review = reviewMap.get(groupName)
      // 无 review 行时按 syncSpatialGroupReview 会写入的值推导：solo → skipped，多成员 → pending
      const status = review?.status || (memberCount <= 1 ? 'skipped' : 'pending')
      const rep = queryOne(
        `SELECT s.id AS scene_id, s.scene_number, s.title
         FROM scene_analysis sa JOIN scenes s ON s.id = sa.scene_id
         WHERE sa.episode_id = ? AND sa.spatial_group = ?
         ORDER BY s.scene_number ASC, s.id ASC LIMIT 1`,
        [episodeId, groupName]
      )
      // 当前应注入的基准 / 布局指纹：与 buildAnchorRefsForScene 的筛法逐字对齐
      // （基准 source='manual' AND confirmed=1；布局 confirmed=1 才算注入）
      const ga = queryOne(
        `SELECT image_url, scene_id FROM scene_anchors
         WHERE episode_id = ? AND anchor_type = '${SPATIAL_ANCHOR_TYPE}' AND anchor_key = ?
           AND source = 'manual' AND confirmed = 1`,
        [episodeId, groupName]
      )
      const baselineFp = bareUrl(ga?.image_url)
      const baselineSourceSceneId = Number(ga?.scene_id || 0)
      const la = getLayoutAnchor(episodeId, groupName)
      const layoutFp = la?.imageUrl || ''
      const layoutState = !la ? 'none' : (la.confirmed ? 'on' : 'off')
      const curLayoutFp = layoutState === 'on' ? layoutFp : ''

      // 布局图自身的过时（成员素材指纹变了）：与 /spatial-group-review/status 同算法
      let layoutStale = false
      if (la && la.sourceFingerprint) {
        try {
          const curFp = layoutMaterialsFingerprint(collectGroupLayoutMaterials(episodeId, groupName))
          layoutStale = !!curFp && curFp !== la.sourceFingerprint
        } catch (e) {
          console.warn('[/scene-out-plan] 布局时效比对失败（降级为不过时）:', e.message)
        }
      }

      const members = query(
        `SELECT s.id, s.scene_number, s.title, s.image_url, s.summary, s.gen_context, sa.spatial_role
         FROM scene_analysis sa JOIN scenes s ON s.id = sa.scene_id
         WHERE sa.episode_id = ? AND sa.spatial_group = ?
         ORDER BY s.scene_number ASC, s.id ASC`,
        [episodeId, groupName]
      ).map((m) => judgeSceneOutdated(m, { curBaselineFp: baselineFp, baselineSourceSceneId, curLayoutFp }))
      for (const m of members) {
        if (m.missing) missingCount++
        else if (m.stale) staleCount++
      }

      groups.push({
        group: groupName,
        status,
        memberCount,
        repSceneId: Number(rep?.scene_id || 0),
        repSceneNumber: Number(rep?.scene_number || 0),
        repSceneTitle: String(rep?.title || ''),
        baselineFp,
        layoutState,
        layoutFp,
        layoutStale,
        members,
      })
    }

    const ungrouped = query(
      `SELECT s.id, s.scene_number, s.title, s.image_url, s.summary, s.gen_context
       FROM scene_analysis sa JOIN scenes s ON s.id = sa.scene_id
       WHERE sa.episode_id = ? AND TRIM(COALESCE(sa.spatial_group, '')) = ''
       ORDER BY s.scene_number ASC, s.id ASC`,
      [episodeId]
    ).map((m) => judgeSceneOutdated(m, {}))
    for (const m of ungrouped) {
      if (m.missing) missingCount++
      else if (m.stale) staleCount++
    }

    // W1（要画的布局）只统计 route=on、成员>1、未停用、且「从未画过或素材过时」的组；
    // 停用（layoutState='off'）是用户拍板，即便过时也不自动重画
    const layoutsNeeded = route === 'off' ? 0 : groups.filter((g) =>
      g.memberCount > 1 && g.layoutState !== 'off' && (g.layoutState === 'none' || g.layoutStale)
    ).length

    res.json({
      success: true,
      episodeId,
      route,
      groups,
      ungrouped,
      summary: {
        totalScenes: groups.reduce((n, g) => n + g.members.length, 0) + ungrouped.length,
        missingCount,
        staleCount,
        groupsPending: groups.filter((g) => g.status === 'pending' && g.memberCount > 1).length,
        layoutsNeeded,
      },
    })
  } catch (e) {
    console.error('[/scene-out-plan] GET 失败:', e.message)
    res.status(500).json({ error: e.message })
  }
})

router.get('/layout-anchor', async (req, res) => {
  const episodeId = Number(req.query.episodeId)
  const group = String(req.query.group || '').trim()
  if (!episodeId || !group) return res.status(400).json({ error: 'episodeId/group 必填' })
  try {
    try { await ensureSceneAnalysis(episodeId) } catch (e) {
      console.warn('[/layout-anchor] 场景分析失败（降级为读现有锚）：', e.message)
    }
    const materials = collectGroupLayoutMaterials(episodeId, group)
    if (!materials) return res.status(404).json({ error: 'group 不存在（无成员场景）' })
    const anchor = getLayoutAnchor(episodeId, group)
    res.json({ success: true, episodeId, group, anchor, materials })
  } catch (e) {
    console.error('[/layout-anchor] GET 失败:', e.message)
    res.status(500).json({ error: e.message })
  }
})

router.post('/layout-anchor', async (req, res) => {
  const { episodeId, group, provider } = req.body || {}
  const ep = Number(episodeId)
  const g = String(group || '').trim()
  if (!ep || !g) return res.status(400).json({ error: 'episodeId/group 必填' })
  const layoutInflightKey = `layout-anchor:${ep}:${g}`
  if (previewGenInflight.has(layoutInflightKey)) return res.status(409).json({ error: '该空间组的布局图正在生成中，请等待完成' })
  previewGenInflight.add(layoutInflightKey)
  try {
    assertScriptConfirmed(ep)
    try { await ensureSceneAnalysis(ep) } catch (e) {
      console.warn('[/layout-anchor] 场景分析失败（素材可能不全）:', e.message)
    }
    const materials = collectGroupLayoutMaterials(ep, g)
    if (!materials) return res.status(404).json({ error: 'group 不存在（无成员场景）' })

    const layoutStyleText = (() => {
      const proj = queryOne(
        'SELECT p.art_style FROM projects p JOIN episodes e ON e.project_id = p.id WHERE e.id = ?',
        [ep]
      )
      const label = String(proj?.art_style || '').trim()
      if (!label) return ''
      const sp = queryOne('SELECT prompt FROM style_presets WHERE label = ? LIMIT 1', [label])
      return String(sp?.prompt || label).trim()
    })()
    const layoutPrompt = buildLayoutImagePrompt({
      group: g,
      roles: materials.roles,
      landmarks: materials.landmarks,
      env: materials.env,
      relations: materials.relations,
      summaries: materials.summaries,
      styleText: layoutStyleText,
    })
    console.log(`[/layout-anchor] 生成布局图 group=${g} 素材: roles=${materials.roles.length} landmarks=${materials.landmarks.length} env=${materials.env.length} relations=${(materials.relations || []).length}`)

    const filename = `layout-${String(g).replace(/[^\w-]/g, '')}-${Date.now()}.png`
    const gen = await generateImage(layoutPrompt, { filename, provider })
    if (!gen?.success || !gen.url) {
      return res.json({ success: false, error: gen?.error || '布局图生成失败' })
    }
    let storedUrl = gen.url
    if (!storedUrl.startsWith(UPLOADS_URL_SLASH)) {
      let lastErr = null
      for (let d = 1; d <= 3; d++) {
        try {
          const buf = await insecureDownload(storedUrl)
          fs.writeFileSync(path.join(uploadsDir, filename), buf)
          storedUrl = `${uploadsUrl(filename)}`
          lastErr = null
          break
        } catch (e) {
          lastErr = e
          console.warn(`[/layout-anchor] 远程图落本地第 ${d} 次失败：`, e.message)
        }
      }
      if (lastErr) {
        return res.json({ success: false, error: '布局图本地保存失败' })
      }
    }
    const bareStored = storedUrl.split('?')[0]

    // 分钟级生图期间剧集/空间组可能被删（重提取/删集）：不得为已不存在的组登记锚（外键报错 +
    // 付费图孤儿），明确失败并清掉刚保存的图。
    const liveEp = queryOne('SELECT id FROM episodes WHERE id = ?', [ep])
    const liveGroup = liveEp ? queryOne('SELECT 1 AS hit FROM scene_analysis WHERE episode_id = ? AND spatial_group = ? LIMIT 1', [ep, g]) : null
    if (!liveEp || !liveGroup) {
      try { removeLocalUploads([bareStored], uploadsDir) } catch { }
      return res.json({ success: false, error: !liveEp ? '剧集在生成期间已被删除，布局图未落库' : '空间组在生成期间已不存在，布局图未落库' })
    }

    const rep = queryOne(
      `SELECT s.id AS scene_id, s.scene_number FROM scene_analysis sa
       JOIN scenes s ON s.id = sa.scene_id
       WHERE sa.episode_id = ? AND sa.spatial_group = ?
       ORDER BY s.scene_number ASC LIMIT 1`,
      [ep, g]
    )
    const materialsFp = layoutMaterialsFingerprint(materials)
    const reg = registerLayoutAnchor(ep, g, bareStored, {
      repSceneId: rep?.scene_id, repSceneNumber: rep?.scene_number,
      description: `空间组「${g}」布局示意图（${materials.landmarks.length} 个地标 · ${materials.memberCount} 个视角）`,
      sourceFingerprint: materialsFp,
    })
    console.log(`[/layout-anchor] 已登记 layout 锚 group=${g}: ${bareStored}（素材指纹 ${materialsFp.slice(0, 8) || '空'}）`)
    res.json({
      success: true,
      group: g,
      url: bareStored,
      registered: !!reg.registered,
      materials,
      cacheBust: `${bareStored}?t=${Date.now()}`,
    })
  } catch (err) {
    console.error('[/layout-anchor] POST 失败:', err.message)
    res.status(err.status || 500).json({ error: err.message })
  } finally {
    previewGenInflight.delete(layoutInflightKey)
  }
})

router.post('/layout-anchor/toggle', async (req, res) => {
  const { episodeId, group, enabled } = req.body || {}
  const ep = Number(episodeId)
  const g = String(group || '').trim()
  if (!ep || !g) return res.status(400).json({ error: 'episodeId/group 必填' })
  try {
    const r = execute(
      `UPDATE scene_anchors SET confirmed = ? WHERE episode_id = ? AND anchor_type = '${LAYOUT_ANCHOR_TYPE}' AND anchor_key = ?`,
      [enabled ? 1 : 0, ep, g]
    )
    if (!Number(r?.changes)) return res.status(404).json({ error: '该组还没有布局图' })
    console.log(`[/layout-anchor/toggle] group=${g} confirmed=${enabled ? 1 : 0}（episode=${ep}）`)
    res.json({ success: true, group: g, confirmed: enabled ? 1 : 0 })
  } catch (e) {
    console.error('[/layout-anchor/toggle] 失败:', e.message)
    res.status(500).json({ error: e.message })
  }
})

// 集级布局路线状态：门禁、串联链、界面收起都以它为准（全开/全关的真正持久层）
router.get('/layout-route', (req, res) => {
  const ep = Number(req.query.episodeId)
  if (!ep) return res.status(400).json({ error: 'episodeId 必填' })
  res.json({ route: getLayoutRoute(ep) })
})

router.post('/layout-anchor/toggle-all', async (req, res) => {
  const { episodeId, enabled } = req.body || {}
  const ep = Number(episodeId)
  if (!ep) return res.status(400).json({ error: 'episodeId 必填' })
  try {
    // 全开/全关是集级管线路由：先固化路线状态，再批量对齐各组 confirmed
    const route = enabled ? 'on' : 'off'
    setLayoutRoute(ep, route)
    const r = execute(
      `UPDATE scene_anchors SET confirmed = ? WHERE episode_id = ? AND anchor_type = '${LAYOUT_ANCHOR_TYPE}'`,
      [enabled ? 1 : 0, ep]
    )
    console.log(`[/layout-anchor/toggle-all] episode=${ep} route=${route} confirmed=${enabled ? 1 : 0} changes=${r?.changes || 0}`)
    res.json({ success: true, enabled: enabled ? 1 : 0, route, changes: r?.changes || 0 })
  } catch (e) {
    console.error('[/layout-anchor/toggle-all] 失败:', e.message)
    res.status(500).json({ error: e.message })
  }
})

router.delete('/layout-anchor', async (req, res) => {
  const ep = Number(req.query.episodeId || req.body?.episodeId)
  const g = String(req.query.group || req.body?.group || '').trim()
  if (!ep || !g) return res.status(400).json({ error: 'episodeId/group 必填' })
  try {
    const r = execute(
      `DELETE FROM scene_anchors WHERE episode_id = ? AND anchor_type = '${LAYOUT_ANCHOR_TYPE}' AND anchor_key = ?`,
      [ep, g]
    )
    if (!Number(r?.changes)) return res.status(404).json({ error: '该组还没有布局图' })
    console.log(`[/layout-anchor] 删除 group=${g} 的布局图锚（episode=${ep}，历史版本保留）`)
    res.json({ success: true, group: g })
  } catch (e) {
    console.error('[/layout-anchor] 删除失败:', e.message)
    res.status(500).json({ error: e.message })
  }
})

router.post('/layout-anchor/upload', async (req, res) => {
  const { episodeId, group, imageBase64, filename } = req.body || {}
  const ep = Number(episodeId)
  const g = String(group || '').trim()
  if (!ep || !g) return res.status(400).json({ error: 'episodeId/group 必填' })
  const dataUrl = String(imageBase64 || '')
  const match = dataUrl.match(/^data:image\/(\w+);base64,(.+)$/)
  if (!match) return res.status(400).json({ error: 'imageBase64 必须是 data URL 格式（data:image/xxx;base64,...）' })
  const ext = match[1] === 'jpeg' ? 'jpg' : match[1]
  const buf = Buffer.from(match[2], 'base64')
  const safeGroup = g.replace(/[^a-zA-Z0-9]/g, '_').slice(0, 40)
  const name = `layout_${ep}_${safeGroup}_${Date.now()}.${ext}`
  try {
    fs.writeFileSync(path.join(uploadsDir, name), buf)
    const imageUrl = `${uploadsUrl(name)}`
    registerLayoutAnchor(ep, g, imageUrl, {
      description: `空间组「${g}」布局示意图（用户上传）`,
      sourceFingerprint: '',
    })
    console.log(`[/layout-anchor/upload] group=${g} 用户上传布局图 → ${imageUrl}`)
    res.json({ success: true, group: g, imageUrl })
  } catch (e) {
    // 写盘后登记锚失败（如组不存在/外键约束）：按引用过滤回收刚落盘且未被引用的文件
    try { removeLocalUploads(filterUnreferencedUploadUrls([`${UPLOADS_URL_SLASH}${name}`]), uploadsDir) } catch { }
    console.error('[/layout-anchor/upload] 失败:', e.message)
    res.status(e.status || 500).json({ error: e.message })
  }
})

router.get('/layout-anchor/history', (req, res) => {
  const ep = Number(req.query.episodeId)
  const g = String(req.query.group || '').trim()
  if (!ep || !g) return res.status(400).json({ error: 'episodeId/group 必填' })
  try {
    const history = getLayoutAnchorHistory(ep, g)
    res.json({ success: true, group: g, history })
  } catch (e) {
    console.error('[/layout-anchor/history] 失败:', e.message)
    res.status(500).json({ error: e.message })
  }
})

router.post('/layout-anchor/restore', async (req, res) => {
  const { episodeId, group, historyId } = req.body || {}
  const ep = Number(episodeId)
  const g = String(group || '').trim()
  const hid = Number(historyId)
  if (!ep || !g || !Number.isFinite(hid)) return res.status(400).json({ error: 'episodeId/group/historyId 必填' })
  try {
    const r = restoreLayoutAnchor(ep, g, hid)
    if (!r.restored) return res.status(404).json({ error: '历史版本不存在' })
    console.log(`[/layout-anchor/restore] group=${g} 换回历史版（episode=${ep}）`)
    res.json({ success: true, ...r })
  } catch (e) {
    console.error('[/layout-anchor/restore] 失败:', e.message)
    res.status(500).json({ error: e.message })
  }
})

router.get('/scene-groups/locks', (req, res) => {
  const ep = Number(req.query.episodeId)
  if (!ep) return res.status(400).json({ error: 'episodeId 必填' })
  try {
    const overview = describeGroupLocks(ep)
    res.json({ success: true, episodeId: ep, ...overview })
  } catch (e) {
    console.error('[/scene-groups/locks] GET 失败:', e.message)
    res.status(500).json({ error: e.message })
  }
})

router.post('/scene-groups/locks', (req, res) => {
  const { episodeId, note, sceneIds } = req.body || {}
  const ep = Number(episodeId)
  if (!ep) return res.status(400).json({ error: 'episodeId 必填' })
  try {
    const r = lockCurrentGrouping(ep, { note, sceneIds })
    res.json({ success: true, episodeId: ep, ...r, ...describeGroupLocks(ep) })
  } catch (e) {
    console.error('[/scene-groups/locks] POST 失败:', e.message)
    res.status(500).json({ error: e.message })
  }
})

router.delete('/scene-groups/locks', (req, res) => {
  const ep = Number(req.query.episodeId || req.body?.episodeId)
  if (!ep) return res.status(400).json({ error: 'episodeId 必填' })
  try {
    const sceneIds = req.body?.sceneIds
    const r = unlockGrouping(ep, { sceneIds })
    res.json({ success: true, episodeId: ep, ...r, ...describeGroupLocks(ep) })
  } catch (e) {
    console.error('[/scene-groups/locks] DELETE 失败:', e.message)
    res.status(500).json({ error: e.message })
  }
})

router.get('/asset-image/history', (req, res) => {
  const { type, id } = req.query
  
  if (!type || !id || !assetTable(type)) return res.status(400).json({ error: 'type, id 必填' })

  let histAssetId = Number(id)
  let currentImg = ''
  let currentDesc = ''
  if (type === 'character') {
    const row = queryOne('SELECT project_character_id FROM characters WHERE id = ?', [id])
    if (!row?.project_character_id) return res.json({ success: true, history: [] })
    histAssetId = row.project_character_id
    const master = queryOne('SELECT image_url, description FROM project_characters WHERE id = ?', [histAssetId])
    currentImg = (master?.image_url || '').split('?')[0]
    currentDesc = master?.description || ''
  } else {
    const descCol2 = assetDescField(type)
    const row = queryOne(`SELECT image_url, ${descCol2} AS description FROM ${assetTable(type)} WHERE id = ?`, [id])
    currentImg = (row?.image_url || '').split('?')[0]
    currentDesc = row?.description || ''
  }

  const history = query(
    'SELECT id, image_url, description, source, instruction, created_at FROM asset_image_history WHERE asset_type = ? AND asset_id = ? ORDER BY id DESC LIMIT 30',
    [type, histAssetId]
  ).map((h) => ({ ...h, is_current: h.image_url === currentImg }))

  if (!history.length && currentImg) {
    execute('INSERT INTO asset_image_history (asset_type, asset_id, image_url, description, source, instruction) VALUES (?, ?, ?, ?, ?, ?)',
      [type, histAssetId, currentImg, currentDesc, 'initial', '当前版本'])
    const lid = queryOne('SELECT last_insert_rowid() AS lid').lid
    history.unshift({ id: lid, image_url: currentImg, description: currentDesc, source: 'initial', instruction: '当前版本', is_current: true })
  }

  res.json({ success: true, history, current: { image_url: currentImg, description: currentDesc } })
})

router.post('/asset-image/restore', async (req, res) => {
  const { type, id, historyId } = req.body
  
  if (!type || !id || !historyId || !assetTable(type)) return res.status(400).json({ error: 'type, id, historyId 必填' })

  try {
    let histAssetId = Number(id)
    if (type === 'character') {
      const row = queryOne('SELECT project_character_id FROM characters WHERE id = ?', [id])
      if (!row?.project_character_id) return res.status(400).json({ error: '该角色未关联项目库，无历史可恢复' })
      histAssetId = row.project_character_id
    }
    const hist = queryOne('SELECT * FROM asset_image_history WHERE id = ? AND asset_type = ? AND asset_id = ?',
      [historyId, type, histAssetId])
    if (!hist) return res.status(404).json({ error: '历史版本不存在' })

    const cacheBust = `${hist.image_url}?t=${Date.now()}`
    // 资产描述可见性否定闸门（补「敞口 3」）：历史版本恢复换回的是用户当时**主动拍板**的
    // 描述，拦下来等于替他否决他自己选的版本 → 只告警、不阻断（pipeline 口径）。
    // 表名/列名一律走 ASSET_META 单一事实源，不写裸字面量。
    const metaNow = ASSET_META[type]
    const restoreRow = queryOne(
      `SELECT episode_id, ${metaNow.nameField} AS asset_name FROM ${metaNow.table} WHERE id = ?`,
      [id]
    )
    guardAssetBatch({
      kind: type,
      episodeId: restoreRow?.episode_id ?? null,
      mode: 'pipeline',
      items: [{
        name: restoreRow?.asset_name || '',
        fields: [{ label: metaNow.descField, value: hist.description, lang: 'zh' }],
      }],
    })
    if (type === 'character') {
      execute('UPDATE project_characters SET image_url = ?, description = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
        [cacheBust, hist.description, histAssetId])
      syncProjectCharacterToEpisodes(histAssetId)
      // 描述回滚后角色英文按源指纹判定失效，立即重译补齐（不补会以「英文外观缺失」卡住出片）。
      const projectId = restoreRow?.episode_id
        ? queryOne('SELECT project_id FROM episodes WHERE id = ?', [restoreRow.episode_id])?.project_id
        : null
      if (projectId) await ensureCharactersEnglish(projectId)
    } else {
      const descCol = assetDescField(type)
      // 历史母版由用户主动拍板，清 b/l/d 母版快照（gen_context 置空）。
      const ctxCol = type === 'scene' ? ", gen_context = ''" : ''
      // 道具/场景没有角色那样的英文源指纹：中文描述回滚时若不清空英文列，
      // ensure 只补空不重译，旧英文会一直与新中文错配进 prompt。
      const prev = queryOne(`SELECT ${descCol} AS description FROM ${assetTable(type)} WHERE id = ?`, [id])
      const descChanged = String(prev?.description || '') !== String(hist.description || '')
      const enCol = type === 'scene' ? 'summary_en' : 'description_en'
      const enClear = descChanged ? `, ${enCol} = ''` : ''
      execute(`UPDATE ${assetTable(type)} SET image_url = ?, ${descCol} = ?${enClear}${ctxCol} WHERE id = ?`,
        [cacheBust, hist.description, id])
      if (type === 'scene') await ensureScenesEnglish(restoreRow?.episode_id ?? null)
      else await ensurePropsEnglish(restoreRow?.episode_id ?? null)
    }
    console.log('[/asset-image/restore] restored', { type, histAssetId, historyId })
    res.json({ success: true, url: cacheBust, description: hist.description })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// 上传皮肤图：替换当前形象，并按图校正身体结构描述；旧版本进 asset_image_history 可回滚。
// 写库路径与 /asset-image/restore 同构：角色走 project_characters 主档 + 同步到各集（characters 行）。
router.post('/asset-image/upload', async (req, res) => {
  const { type, id, imageBase64 } = req.body || {}
  if (!type || !id || !assetTable(type)) return res.status(400).json({ error: 'type, id 必填' })
  const match = String(imageBase64 || '').match(/^data:image\/(\w+);base64,(.+)$/)
  if (!match) return res.status(400).json({ error: 'imageBase64 必须是 data URL 格式（data:image/xxx;base64,...）' })
  const ext = match[1] === 'jpeg' ? 'jpg' : match[1]
  const buf = Buffer.from(match[2], 'base64')
  if (!buf.length) return res.status(400).json({ error: '图片内容为空' })

  try {
    let histAssetId = Number(id)
    let character = null
    if (type === 'character') {
      character = queryOne('SELECT * FROM characters WHERE id = ?', [id])
      if (!character?.project_character_id) return res.status(400).json({ error: '该角色未关联项目库，无法换肤' })
      histAssetId = character.project_character_id
    }

    const descCol = assetDescField(type)
    let oldImg = ''
    let oldDesc = ''
    if (type === 'character') {
      const master = queryOne('SELECT image_url, description FROM project_characters WHERE id = ?', [histAssetId])
      oldImg = (master?.image_url || '').split('?')[0]
      oldDesc = master?.description || ''
    } else {
      const row = queryOne(`SELECT image_url, ${descCol} AS description FROM ${assetTable(type)} WHERE id = ?`, [id])
      if (!row) return res.status(404).json({ error: '资产不存在' })
      oldImg = (row.image_url || '').split('?')[0]
      oldDesc = row.description || ''
    }

    const safeId = String(id).replace(/\D/g, '') || '0'
    const rel = `assets/${type}/asset-${type}-${safeId}-${Date.now()}.${ext}`
    fs.mkdirSync(path.join(uploadsDir, 'assets', type), { recursive: true })
    fs.writeFileSync(path.join(uploadsDir, rel), buf)
    const newBareUrl = uploadsUrl(rel)
    const cacheBust = `${newBareUrl}?t=${Date.now()}`
    let nextDesc = oldDesc
    let descriptionCorrected = false
    if (type === 'character') {
      const vision = await correctCharacterDescriptionFromImage({
        name: character.name, description: oldDesc, imageUrl: cacheBust, episodeId: character.episode_id,
      })
      descriptionCorrected = vision.changed
      nextDesc = vision.description
    }

    // 首版守卫与生成管线同口径：旧图未入过历史则先补一条 initial，保证回滚能回到换肤前
    if (oldImg && oldImg !== newBareUrl) {
      const hasInitial = queryOne('SELECT id FROM asset_image_history WHERE asset_type = ? AND asset_id = ? AND image_url = ?', [type, histAssetId, oldImg])
      if (!hasInitial) {
        execute('INSERT INTO asset_image_history (asset_type, asset_id, image_url, description, source, instruction) VALUES (?, ?, ?, ?, ?, ?)',
          [type, histAssetId, oldImg, oldDesc, 'initial', '历史版本'])
      }
    }

    if (type === 'character') {
      execute(
        `UPDATE project_characters SET image_url = ?, description = ?, updated_at = CURRENT_TIMESTAMP
           ${descriptionCorrected ? ", description_en = '', description_en_source_fp = ''" : ''} WHERE id = ?`,
        [cacheBust, nextDesc, histAssetId]
      )
      syncProjectCharacterToEpisodes(histAssetId)
      if (descriptionCorrected) {
        const episode = queryOne('SELECT project_id FROM episodes WHERE id = ?', [character.episode_id])
        if (episode?.project_id) await ensureCharactersEnglish(episode.project_id, [histAssetId])
      }
    } else {
      // 场景换图与 restore 同纪律：清母版快照 gen_context。
      const ctxCol = type === 'scene' ? ", gen_context = ''" : ''
      execute(`UPDATE ${assetTable(type)} SET image_url = ?${ctxCol} WHERE id = ?`,
        [cacheBust, id])
    }
    execute('INSERT INTO asset_image_history (asset_type, asset_id, image_url, description, source, instruction) VALUES (?, ?, ?, ?, ?, ?)',
      [type, histAssetId, newBareUrl, nextDesc, 'upload', '上传皮肤图'])
    console.log(`[/asset-image/upload] type=${type} id=${id} 上传皮肤图 → ${newBareUrl} 描述校正=${descriptionCorrected}`)
    res.json({ success: true, url: cacheBust, description: nextDesc, descriptionCorrected })
  } catch (e) {
    console.error('[/asset-image/upload] 失败:', e.message)
    res.status(500).json({ error: e.message })
  }
})

// ── §3.2 剧情分镜格（推演宫格）·每场一张 ──────────────────────────
// 对齐 skill sd-storyboard-engine/references/plot-deduction-grid.md。
// 一场戏的多格连续叙事图（3×3 默认/2×3 中/2×2 简），与故事板图（每段一张动作相位图）不同。
// 必出：重场戏 / ≥2 人对手戏 / 用户点名；豁免须列理由。
// 不占视频投喂素材槽；图编号 图PDG-{场号}。
//
// 实现链路：dryRun=true 返回提示词 + 元数据；dryRun=false 走 generateStoryboardImage 出图落库。
router.post('/plot-deduction-grid', async (req, res) => {
  const { sceneId, layout = '3x3', dryRun = true, heavyScene = false, userRequested = false, provider, model } = req.body || {}
  if (!sceneId) return res.status(400).json({ error: 'sceneId 必填' })
  const scene = queryOne('SELECT * FROM storyboard_scenes WHERE id = ?', [Number(sceneId)])
  if (!scene) return res.status(404).json({ error: '场次不存在' })
  const episodeId = scene.episode_id
  const shots = query('SELECT * FROM shots WHERE storyboard_scene_id = ? ORDER BY start_time, id', [scene.id])
  if (!shots.length) return res.status(400).json({ error: '该场没有镜头，无法生成剧情分镜格' })

  try {
    assertScriptConfirmed(episodeId)
    assertNotStale(episodeId, 'assets')
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message })
  }
  const inflightKey = `plot-grid:${scene.id}`
  if (!dryRun) {
    if (previewGenInflight.has(inflightKey)) return res.status(409).json({ error: '该场次的剧情分镜格正在生成中，请等待完成' })
    previewGenInflight.add(inflightKey)
  }

  try {
    const stylePrompt = loadStylePrompt(episodeId)
    const { boundChars, sceneRow, refs } = loadGridAssets(episodeId, shots)
    const castLock = boundChars
      .map((c) => `${c.name}：${String(c.description || '').trim().replace(/[。；;]\s*$/, '')}`)
      .filter((s) => !s.endsWith('：'))
      .join('；')
    const prompt = buildPlotDeductionGridPrompt({ scene, shots, stylePrompt, layout, castLock })
    const judgement = shouldPlotGridBeRequired(scene, shots, { heavyScene, userRequested })
    const meta = describePlotGridMeta({ scene, shots, layout, required: judgement.required, reason: judgement.reason })
    meta.promptLength = prompt.length
    meta.contentFp = plotGridContentFp(shots)

    if (dryRun) {
      return res.json({ success: true, dryRun: true, prompt, meta, judgement })
    }

    const filename = `plot_grid_scene_${scene.id}_${Date.now()}.png`
    const result = await generateStoryboardImage(prompt, refs.filter(Boolean), {
      filename,
      provider,
      model: model || undefined,
      size: config.image?.zikl?.assetSize || '1536x1024',
      usageContext: { episodeId, task: `plot-grid-${scene.id}` },
    })
    if (result.success && result.url) {
      const storedUrl = await persistRemoteAsset(result.url, filename)
      // 生图期间场次可能被删（分钟级任务）：不得往已删场次插行（FK 报错 + 付费图文件孤儿），
      // 明确失败并清掉刚保存的图。
      if (!queryOne('SELECT id FROM storyboard_scenes WHERE id = ?', [scene.id])) {
        try { removeLocalUploads([storedUrl], uploadsDir) } catch { }
        return res.json({ success: false, error: '该场次在生成期间已被删除，剧情分镜格未落库' })
      }
      // upsert：同场次只留一条最新；被替换的旧图删行后无人引用即清文件（此前直接删行，旧文件孤儿化）
      const prevUrls = query('SELECT image_url FROM plot_deduction_grids WHERE storyboard_scene_id = ?', [scene.id])
        .map((r) => r.image_url).filter(Boolean)
      execute('DELETE FROM plot_deduction_grids WHERE storyboard_scene_id = ?', [scene.id])
      execute(
        'INSERT INTO plot_deduction_grids (storyboard_scene_id, layout, prompt, image_url, meta_json, content_fp) VALUES (?, ?, ?, ?, ?, ?)',
        [scene.id, layout, prompt, storedUrl, JSON.stringify(meta), meta.contentFp],
      )
      try { removeLocalUploads(filterUnreferencedUploadUrls(prevUrls), uploadsDir) } catch (e) {
        console.warn('[/generate/plot-deduction-grid] 旧剧情格文件清理失败（不影响出图）:', e.message)
      }
      result.url = storedUrl
      result.plotGridUrl = storedUrl
      console.log(`[/generate/plot-deduction-grid] scene ${scene.id} 落库：${layout} ${meta.cells} 格`)
    }
    res.json({ success: result.success === true, meta, prompt, ...result })
  } catch (err) {
    console.error('[/generate/plot-deduction-grid] error:', err)
    res.status(err.status || 500).json({ error: err.message })
  } finally {
    if (!dryRun) previewGenInflight.delete(inflightKey)
  }
})

// ── §3.3 SHOT_TEXT 卡（分镜线稿卡）·每镜一张 ──────────────────────
// 对齐 skill sd-storyboard-engine/references/storyboard-sheet-template.md §十一。
// 顶部俯视走位平面图 + 下方逐镜卡（线稿画面+摄影参数+台词+调度）。
// 给人看的预演件：不进投喂、不入资产图册、不占素材槽。
// 必出：跨 2 镜以上叙事段/打戏段/重场戏；单镜过场段可跳过。
//
// 实现链路：dryRun=true 返回双部件提示词；dryRun=false 走 generateStoryboardImage 分别出两张图。
router.post('/shot-text-card', async (req, res) => {
  const { shotId, dryRun = true, userRequested = false, provider, model } = req.body || {}
  if (!shotId) return res.status(400).json({ error: 'shotId 必填' })
  const shot = queryOne('SELECT * FROM shots WHERE id = ?', [Number(shotId)])
  if (!shot) return res.status(404).json({ error: '镜不存在' })
  const segmentId = shot.segment_id
  if (!segmentId) return res.status(400).json({ error: '该镜未挂段（无法定位 SHOT_TEXT 卡）' })
  const segment = queryOne('SELECT * FROM segments WHERE id = ?', [segmentId])
  if (!segment) return res.status(404).json({ error: '段不存在' })
  const scene = queryOne('SELECT * FROM storyboard_scenes WHERE id = ?', [segment.storyboard_scene_id])
  const episodeId = scene?.episode_id
  try {
    if (episodeId) {
      assertScriptConfirmed(episodeId)
      assertNotStale(episodeId, 'assets')
    }
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message })
  }
  const cardInflightKey = `shot-text-card:${shot.id}`
  if (!dryRun) {
    if (previewGenInflight.has(cardInflightKey)) return res.status(409).json({ error: '该镜的 SHOT_TEXT 卡正在生成中，请等待完成' })
    previewGenInflight.add(cardInflightKey)
  }

  try {
    const segShots = query('SELECT * FROM shots WHERE segment_id = ? ORDER BY start_time, id', [segmentId])
    const isCombat = segShots.some((s) => Number(s.is_combat) === 1)
    const heavyScene = false // 重场戏判定后续接（需剧本侧标注）
    const judgement = shouldShotTextCardBeRequired(segShots, { userRequested, isCombat, heavyScene })
    const topviewPrompt = buildShotTextTopviewPrompt({ scene, shots: segShots, blockingPlan: segment.blocking_plan })
    const shotcardPrompt = buildShotTextShotcardPrompt({ shot, scene, prevShot: null, nextShot: null })
    const meta = describeShotTextMeta({ segment, shot, blockingPlan: segment.blocking_plan, required: judgement.required, reason: judgement.reason })
    meta.topviewPromptLength = topviewPrompt.length
    meta.shotcardPromptLength = shotcardPrompt.length
    meta.contentFp = shotTextContentFp(shot)

    if (dryRun) {
      return res.json({ success: true, dryRun: true, topviewPrompt, shotcardPrompt, meta, judgement })
    }

    const { refs } = loadGridAssets(episodeId, segShots)
    // 部件①俯视走位平面图（每段一张）
    const topviewFilename = `shottext_topview_seg_${segmentId}_${Date.now()}.png`
    const topResult = await generateStoryboardImage(topviewPrompt, refs.filter(Boolean), {
      filename: topviewFilename,
      provider,
      model: model || undefined,
      size: config.image?.zikl?.assetSize || '1536x1024',
      usageContext: { episodeId, task: `shottext-topview-${segmentId}` },
    })
    // 部件②逐镜画面格（每镜一张）
    const shotcardFilename = `shottext_card_shot_${shotId}_${Date.now()}.png`
    const cardResult = await generateStoryboardImage(shotcardPrompt, refs.filter(Boolean), {
      filename: shotcardFilename,
      provider,
      model: model || undefined,
      size: config.image?.zikl?.assetSize || '1536x1024',
      usageContext: { episodeId, task: `shottext-card-${shotId}` },
    })

    const topviewUrl = topResult.success ? await persistRemoteAsset(topResult.url, topviewFilename) : ''
    const shotcardUrl = cardResult.success ? await persistRemoteAsset(cardResult.url, shotcardFilename) : ''
    // 生图期间镜头可能被删/被移动：删了不得插空壳行（FK 报错 + 图文件孤儿），
    // 移段则挂到镜头当前所在段（避免旧段 id 与镜头实际归属不一致）。
    const freshShot = queryOne('SELECT segment_id FROM shots WHERE id = ?', [Number(shotId)])
    if (!freshShot) {
      try { removeLocalUploads([topviewUrl, shotcardUrl].filter(Boolean), uploadsDir) } catch { }
      return res.json({ success: false, error: '该镜在生成期间已被删除，SHOT_TEXT 卡未落库' })
    }
    const targetSegmentId = Number(freshShot.segment_id) || segmentId
    const prevCard = queryOne('SELECT topview_url, shotcard_url FROM shot_text_cards WHERE shot_id = ?', [shotId])
    if (!topviewUrl && !shotcardUrl) {
      // 两部件全失败：不得删旧卡换成空行（已有预演件仍有效，删了等于静默清空）
      return res.json({
        success: false,
        error: topResult.error || cardResult.error || 'SHOT_TEXT 卡生成失败',
        meta, topviewPrompt, shotcardPrompt, topviewUrl, shotcardUrl,
      })
    }
    // 部分成功时保留失败部件的旧图（不因一次局部失败把已有预演件弄空）
    const nextTopview = topviewUrl || prevCard?.topview_url || ''
    const nextShotcard = shotcardUrl || prevCard?.shotcard_url || ''
    const replacedUrls = []
    if (topviewUrl && prevCard?.topview_url && bareUrl(prevCard.topview_url) !== bareUrl(topviewUrl)) replacedUrls.push(prevCard.topview_url)
    if (shotcardUrl && prevCard?.shotcard_url && bareUrl(prevCard.shotcard_url) !== bareUrl(shotcardUrl)) replacedUrls.push(prevCard.shotcard_url)
    // upsert：同镜只留一条最新；被替换的旧图无人引用即清文件
    execute('DELETE FROM shot_text_cards WHERE shot_id = ?', [shotId])
    execute(
      `INSERT INTO shot_text_cards (segment_id, shot_id, topview_url, topview_prompt, shotcard_url, shotcard_prompt, meta_json, content_fp) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [targetSegmentId, shotId, nextTopview, topviewPrompt, nextShotcard, shotcardPrompt, JSON.stringify(meta), meta.contentFp],
    )
    try { if (replacedUrls.length) removeLocalUploads(filterUnreferencedUploadUrls(replacedUrls), uploadsDir) } catch (e) {
      console.warn('[/generate/shot-text-card] 旧预演件文件清理失败（不影响出图）:', e.message)
    }
    console.log(`[/generate/shot-text-card] shot ${shotId} 落库：topview=${topviewUrl ? '✓' : '✗'} shotcard=${shotcardUrl ? '✓' : '✗'}`)
    res.json({
      success: topResult.success === true || cardResult.success === true,
      meta,
      topviewPrompt,
      shotcardPrompt,
      topviewUrl: nextTopview,
      shotcardUrl: nextShotcard,
    })
  } catch (err) {
    console.error('[/generate/shot-text-card] error:', err)
    res.status(err.status || 500).json({ error: err.message })
  } finally {
    if (!dryRun) previewGenInflight.delete(cardInflightKey)
  }
})

export default router
