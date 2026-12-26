import path from 'node:path'
import { uploadsUrl, continuityTailImagePath, uploadsDir, continuityDir, shotVideoRelName } from '../paths.js'
import fs from 'node:fs'
import { runWorkflow, uploadMediaFileName, uploadAudioV2, insecureDownload, downloadWithRetry, isPlausibleMp4 } from './runninghub.js'
import { logAiCall } from './aiLog.js'
import { runFfmpeg } from './ffmpeg.js'
import { resolveWorkflowId } from '../modelConfig.js'
import { config } from '../config.js'
import { pickEnglish, stripResidualCjk } from './shared.js'
import { DEFAULT_VIDEO_ENGINE, getEnginePack } from './videoEngines.js'
import { isRetryUselessFailure } from './videoFailure.js'

// v4Video.js 瘦身为「H3 槽位协议 + 提交组装」层（2026-10-07 批3）：
// 提示词组装器与预算防线已迁入 ai/compileShot.js（唯一编译器），本文件只管
// 工作流提交（runWorkflow/上传/下载/尾帧抽取）。两函数仍从这里 re-export，
// 供 alerts/shared/h3PromptTranslator 等存量导入方零改动。
export { pickEnglish, stripResidualCjk }

const BLANK_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

function silenceWavDataUri(seconds = 1) {
  const sampleRate = 16000
  const numSamples = sampleRate * seconds
  const dataSize = numSamples * 2
  const buf = Buffer.alloc(44 + dataSize)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataSize, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(dataSize, 40)
  return 'data:audio/wav;base64,' + buf.toString('base64')
}
const SILENCE_WAV = silenceWavDataUri(1)

export function normalizeVideoParams(params = {}) {
  return {
    aspectRatio: config.video.v4AspectRatios.includes(params.aspectRatio) ? params.aspectRatio : config.video.defaultAspectRatio,
    megapixels: config.video.megapixels.includes(String(params.megapixels)) ? String(params.megapixels) : config.video.defaultMegapixels,
    // 向上取整：段内小数切点时长之和不被 round 抹掉尾量（H3 只收整数秒，多出的零头留在片尾延续末镜）
    duration: Math.min(config.video.shotDurationMax, Math.max(config.video.shotDurationMin, Math.ceil(Number(params.duration) || config.video.shotDefaultDuration))),
  }
}

export async function extractLastFrameForContinuity(shotId, absVideo) {
  fs.mkdirSync(continuityDir, { recursive: true })
  const outPath = continuityTailImagePath(shotId)
  try {
    await runFfmpeg(['-y', '-sseof', '-0.05', '-i', absVideo, '-update', '1', '-frames:v', '1', outPath])
    if (!fs.existsSync(outPath) || fs.statSync(outPath).size === 0) throw new Error('尾帧抽取输出为空')
  } catch (e) {
    // 残留的半截文件会让下一镜把坏图当续接锚，失败时必须清掉
    try { fs.rmSync(outPath, { force: true }) } catch {  }
    throw e
  }
  return outPath
}

// Video continuation 尾部片段时长上限：Ref2VA 参考视频语义，取上一镜末尾若干秒即可锚住
// 运动/环境/色调，短片自然取全长（-sseof 越过片头会自动夹到 0）。
const VC_TAIL_MAX_SECONDS = 15

// 抽上一镜成片尾部片段（≤ VC_TAIL_MAX_SECONDS 秒）作 Ref2VA video continuation 参考视频。
// 重新编码而非 -c copy：copy 从非关键帧起剪会开头花屏/定格，坏参考比没参考更糟。
export async function extractTailClipForContinuity(prevShotId, absVideo) {
  fs.mkdirSync(continuityDir, { recursive: true })
  const outPath = path.join(continuityDir, `shot_${prevShotId}_tail.mp4`)
  try {
    await runFfmpeg(['-y', '-sseof', `-${VC_TAIL_MAX_SECONDS}`, '-i', absVideo, '-t', String(VC_TAIL_MAX_SECONDS), '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', outPath])
    if (!fs.existsSync(outPath) || fs.statSync(outPath).size === 0) throw new Error('尾部片段抽取输出为空')
  } catch (e) {
    // 同尾帧：残留半截文件会被后续镜当有效参考，失败时必须清掉
    try { fs.rmSync(outPath, { force: true }) } catch {  }
    throw e
  }
  return outPath
}

// 占位视频：普通镜（switch=false）不走视频分支，但 ComfyUI 校验要求 LoadVideo 的 file
// 必须是账号里真实存在的文件——每次出片都主动传这个占位文件名，彻底不依赖 JSON 里烙的默认值。
// 占位本身用 ffmpeg 合成 1 秒黑场，落 generated 同级的 continuity 目录（系统自产目录）。
// V5 是唯一出片工作流，所有非续接镜都靠它过 LoadVideo 校验。
let placeholderVideoName = null
async function ensurePlaceholderVideo() {
  if (placeholderVideoName) return placeholderVideoName
  const tmp = path.join(continuityDir, 'placeholder_black_1s.mp4')
  fs.mkdirSync(continuityDir, { recursive: true })
  if (!fs.existsSync(tmp) || fs.statSync(tmp).size === 0) {
    await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'color=black:s=256x256:d=1', '-c:v', 'libx264', '-preset', 'veryfast', tmp])
  }
  placeholderVideoName = await uploadMediaFileName(tmp)
  return placeholderVideoName
}

export async function generateShotVideoV4(params = {}, options = {}) {
  const { prompt, refs = [], audioRefs = [], shotId = 'x' } = params
  // ── 通用编排（与具体工作流无关）──────────────────────────────────────────
  // 每套工作流的全部业务逻辑（节点映射 + 提交参数组装）都在它自己的文件里：
  // server/engines/<name>.js。本文件只做「校验 → 上传素材 → 交给工作流组装参数
  // → 提交 → 下载 → 落盘」这几件与工作流无关的事，换工作流不需要改这里。
  const engine = params.engine || DEFAULT_VIDEO_ENGINE
  const pack = getEnginePack(engine)
  if (!pack) {
    return { success: false, error: `出片引擎「${engine}」未注册：server/engines/ 下缺少对应的 .js 文件` }
  }
  const workflowKey = pack.workflowKey
  // 工作流声明自己支持哪些下发通道；缺省视为都不支持（宁可不传，也不传它没有的槽位）
  const caps = pack.capabilities || {}
  const audioSlotCount = Math.max(0, Number(caps.audioRefs) || 0)

  if (!prompt || !String(prompt).trim()) return { success: false, error: '出片提示词（prompt）不能为空' }
  if (!resolveWorkflowId(workflowKey)) return { success: false, error: `出片工作流未配置：请在「AI 模型配置」的「视频通道」里添加并启用 ${workflowKey} 工作流` }
  const normalized = normalizeVideoParams(params)

  // Set 去重保留（编译期已在 normalizeLayout 里去重，此处是幂等防御）。
  const bySource = new Map()
  for (const ref of Array.isArray(refs) ? refs : []) {
    if (ref?.image && !bySource.has(ref.image)) bySource.set(ref.image, ref)
  }
  const uniq = [...bySource.keys()]
  // 图槽上限断言：引擎自带的 imageRefs 能力（如文武双全 h3yz 声明 6 槽）优先于全局
  // 配置——编译期数量关口（compileShot.js 的 MAX_VIDEO_REFS）只能做全局上限，各引擎
  // 的实际槽数只能在这里收口。此处位于上传循环（下方）之前，抛错时一张图都没传、
  // 零费用，是全链路失败成本最低的点。
  // 此前 slice(0, 9) 静默截断——超限被砍掉的那张常常是场景图（环境布局的唯一权威源），
  // 结果是照常扣费、出一条跨镜穿帮的废片，而用户全程不知情。现「超限即报错」。
  const maxRefImages = Math.max(1, Number(caps.imageRefs) || Number(config.video?.h3RefImageSlots) || 9)
  if (uniq.length > maxRefImages) {
    const kinds = (Array.isArray(refs) ? refs : []).map((r) => `${r?.kind || 'unknown'}「${r?.label || ''}」`)
    return {
      success: false,
      error: `参考图数量 ${uniq.length} 超过出片工作流图槽上限 ${maxRefImages}，已中止出片（未上传任何素材、不产生费用）；超限明细：${kinds.join('、')}。`
        + `请精简本镜资产（拆镜，或减少本镜的角色/道具引用）后重试；若确需更多图槽，请联系管理员调整工作流图槽数。`,
    }
  }
  // 补位到恰好 maxRefImages 个输入是工作流契约（image0..imageN-1 固定 N 个输入位），
  // 不是截断行为——保留。
  const images = [...uniq]
  while (images.length < maxRefImages) images.push(BLANK_PNG)

  // ── 素材上传：传什么由工作流声明的能力决定 ────────────────────────────────
  // 参考图/续接视频上传失败直接中止本次任务（未消耗生成费），不再静默塞空白图产废片；
  // 参考音是可选增强、不做强制校验：上传失败该槽降级为静音占位照常出片，原因随
  // warning 透出（为一条音色卡死整镜出片，比「片出了但该角色音色没挂上」损失更大，
  // 且音色文件丢失/损坏属于数据态问题，重试无意义）。
  const uploaded = { images: [], audios: [], video: '' }
  const audioWarnings = []
  const degradedAudioSlots = new Set()
  let useVc = false
  try {
    options.onProgress?.('uploading', { message: '上传参考图/音色...' })
    for (const src of images) {
      try { uploaded.images.push(await uploadMediaFileName(src)) }
      catch (e) {
        console.warn('[generateShotVideoV4] 参考图上传失败，中止出片:', e.message)
        // 密钥/额度类失败重试无效，提示改为先处理配置（判定表与任务失败分类共用同一份）。
        const retryHint = isRetryUselessFailure(e.message) ? '请先检查出片平台的 API Key 与积分，处理后再出片' : '请重试'
        return { success: false, error: `参考图上传失败，本镜已中止出片（未消耗生成任务）。${retryHint}。原因: ${e.message}` }
      }
    }

    if (audioSlotCount > 0) {
      // 与图槽同策略：音色超槽不再静默 slice 截断——被砍掉的那段若被提示词 <Audio N>
      // 引用，会照常扣费出一条音色不对的片且无任何提示。此处硬中止，未消耗生成任务。
      const audios = (Array.isArray(audioRefs) ? audioRefs : []).filter(Boolean)
      if (audios.length > audioSlotCount) {
        return {
          success: false,
          error: `音色参考数量 ${audios.length} 超过出片工作流音色槽上限 ${audioSlotCount}，已中止出片（未消耗生成任务）。请精简本镜音色引用后重试。`,
        }
      }
      const audioSlots = [...audios]
      while (audioSlots.length < audioSlotCount) audioSlots.push(SILENCE_WAV)
      for (let i = 0; i < audioSlots.length; i++) {
        const src = audioSlots[i]
        if (src === SILENCE_WAV) {
          // 天然空槽：静音占位，不计降级、不告警
          try { uploaded.audios.push(await uploadAudioV2(src)) }
          catch (e) {
            console.warn('[generateShotVideoV4] 静音占位上传失败，中止出片:', e.message)
            return { success: false, error: `音色槽占位上传失败，本镜已中止出片（未消耗生成任务）。请重试。原因: ${e.message}` }
          }
          continue
        }
        try { uploaded.audios.push(await uploadAudioV2(src)) }
        catch (e) {
          // 音色可选（软失败）：该槽降级为静音占位，出片照常，原因随 warning 透出
          degradedAudioSlots.add(i + 1)
          const label = (typeof src === 'object' && src) ? String(src.label || '') : ''
          audioWarnings.push(`音色槽 ${i + 1}${label ? `（${label}）` : ''} 上传失败已跳过：${e.message}`)
          console.warn(`[generateShotVideoV4] 音色槽 ${i + 1} 上传失败，降级为静音占位继续出片:`, e.message)
          try { uploaded.audios.push(await uploadAudioV2(SILENCE_WAV)) }
          catch (e2) {
            console.warn('[generateShotVideoV4] 静音占位上传失败，中止出片:', e2.message)
            return { success: false, error: `音色槽占位上传失败，本镜已中止出片（未消耗生成任务）。请重试。原因: ${e2.message}` }
          }
        }
      }
    }

    if (caps.continuationVideo) {
      // video continuation（Ref2VA 官方续写通道）：上一镜尾部片段作参考视频，
      // duration 保持本镜原值（"参考视频"语义，非接龙生成）。
      if (params.continuationVideoSrc) {
        try {
          options.onProgress?.('uploading', { message: '上传上一镜尾部片段（video continuation）...' })
          uploaded.video = await uploadMediaFileName(params.continuationVideoSrc)
          useVc = true
        } catch (e) {
          // 硬失败而非静默降级：prompt 已在路由层按 <Video 1> 续接语义构建，
          // 视频没挂上 = 提示词引用了不存在的 <Video 1>，必然出废片——浪费一次生成费还误导排查。
          // 中止让调用方重试（上传失败多为瞬态），比带着毒化提示词继续要便宜得多。
          console.warn('[generateShotVideoV4] 上一镜尾部片段上传失败，中止出片（避免失效续接提示词产废片）:', e.message)
          return { success: false, error: `上一镜尾部片段上传失败，本镜已中止出片（未消耗生成任务）。请重试；重试仍失败则上一镜成片可能损坏，需先重生上一镜。原因: ${e.message}` }
        }
      } else {
        // 普通镜也走同一条链路：主动传占位视频过 LoadVideo 校验（switch 缺省=false，视频分支不会执行）。
        // 占位失败无退路——硬失败中止（未消耗生成任务，重试便宜）。
        try {
          uploaded.video = await ensurePlaceholderVideo()
        } catch (e) {
          console.warn('[generateShotVideoV4] 占位视频准备失败，中止出片:', e.message)
          return { success: false, error: `占位视频准备失败，本镜已中止出片（未消耗生成任务）。请重试。原因: ${e.message}` }
        }
      }
    }
  } catch (e) {
    return { success: false, error: `参考图/音色上传失败: ${e.message}` }
  }

  // ── 组装提交参数：交给工作流自己决定（业务逻辑在 server/engines/<name>.js）──
  // realImageCount / realAudioCount 是「真实素材」的数量（去重后的参考图 / 真实音色），
  // 与 uploaded.images / uploaded.audios 的【补位后】数组区分开。槽位式引擎用不上
  // （照旧消费补位后的数组），列表式引擎（如二采高清的 media_state）必须只写真实素材
  // ——空白图/静音占位进了列表就是真实的错误参考。纯透传，不改变补位/上传/审计行为。
  const realAudioCount = audioSlotCount > 0 ? (Array.isArray(audioRefs) ? audioRefs : []).filter(Boolean).length : 0
  const values = pack.buildValues({
    params, normalized, uploaded, continuation: useVc,
    realImageCount: uniq.length,
    realAudioCount,
  })

  // ── 槽位审计（W2 治理#4）：提交前把 9 图槽 + 3 音色槽的最终形态落 ai_calls ──
  // 权威审计记录：kind='audit'/task='slot-audit'，payload 为结构化槽位清单
  // （与 shot_prompt_snapshots.reference_set_json 互为印证；last-submit-params.json
  // 只保留最后一次，不作数）。payload 列由 backend 成员迁移添加，未就绪时
  // logAiCall 自动降级为无 payload 记录，console 行兜底。
  try {
    const realRefs = [...bySource.values()]
    const slots = []
    for (let i = 0; i < maxRefImages; i++) {
      const r = realRefs[i]
      slots.push(r && r.image
        ? { slot: i + 1, kind: r.kind || 'unknown', role: r.slotRole || '', source: String(r.image).split(/[?#]/)[0].split('/').pop(), fileName: uploaded.images[i], blank: false }
        : { slot: i + 1, kind: 'blank', source: 'BLANK_PNG', blank: true })
    }
    // 音色槽数量跟随工作流声明：不支持音色的工作流（audioSlotCount=0）不出现在审计里
    const realAudio = audioSlotCount > 0 ? (Array.isArray(audioRefs) ? audioRefs : []).filter(Boolean).slice(0, audioSlotCount) : []
    const audio = []
    for (let i = 0; i < audioSlotCount; i++) {
      const a = realAudio[i]
      audio.push({ slot: i + 1, label: a && typeof a === 'object' ? String(a.label || '') : '', present: i < realAudio.length, degraded: degradedAudioSlots.has(i + 1) })
    }
    const auditPayload = JSON.stringify({
      shotId, workflowKey, promptChars: String(prompt).length,
      slots, audio,
    })
    console.log(`[slot-audit] shot ${shotId}: ${realRefs.length} real + ${maxRefImages - realRefs.length} blank; kinds=[${slots.filter((s) => !s.blank).map((s) => s.kind).join(',')}]`)
    logAiCall({
      kind: 'audit', model: workflowKey, task: 'slot-audit',
      episodeId: options.usageContext?.episodeId,
      latencyMs: null, success: true,
      prompt: String(prompt).slice(0, 4000),
      payload: auditPayload,
    })
  } catch (e) {
    console.warn(`[slot-audit] 审计留痕失败（不影响提交）: shot ${shotId}: ${e.message}`)
  }

  const result = await runWorkflow(workflowKey, values, {
    timeout: config.timeouts.workflow.video,
    ...options,
    usageContext: { task: 'video', ...options.usageContext },
  })
  if (!result.success || !result.url) return result

  try {
    options.onProgress?.('downloading', { message: '下载成片到本地...' })
    let buf = null
    try {
      buf = await downloadWithRetry(result.url, {
        validate: 'mp4', 
        onRetry: (n, waitMs, err) => console.warn(`[generateShotVideoV4] 成片下载第 ${n} 次失败（shot ${shotId}）: ${err.message}，${waitMs}ms 后重试`),
      })
    } catch (mainErr) {
      const altUrls = (Array.isArray(result.allResults) ? result.allResults : [])
        .map((r) => String(r?.url || '')).filter(Boolean)
        .filter((u) => u !== result.url)
      for (const u of altUrls) {
        try {
          const alt = await insecureDownload(u)
          if (isPlausibleMp4(alt)) {
            console.warn(`[generateShotVideoV4] 主节点下载失败（${mainErr.message}），备用节点救回（shot ${shotId}，${(alt.length / 1048576).toFixed(1)}MB）`)
            buf = alt
            break
          }
        } catch {  }
      }
      if (!buf) throw mainErr 
    }
  const filename = shotVideoRelName(shotId, 'v4')
  const absVideo = path.join(uploadsDir, filename)
  fs.mkdirSync(path.dirname(absVideo), { recursive: true })
  fs.writeFileSync(absVideo, buf)
  // 留痕回填：把成片文件名写进该任务的归档留痕，串起「哪条视频 ↔ 用了哪套配置」。
  try {
    const f = path.resolve(process.cwd(), 'generated', 'submits', `${result.taskId}.json`)
    if (result.taskId && fs.existsSync(f)) {
      const rec = JSON.parse(fs.readFileSync(f, 'utf8'))
      rec.videoFile = filename
      fs.writeFileSync(f, JSON.stringify(rec, null, 2))
    }
  } catch {  }
  // 段内切（任务#6，2026-10-14）：段任务（shotId='seg-<id>'）的尾帧锚由 finalizeV4Segment
  // 按数值段 id 统一抽取（compileSegment 跨段接力只读 continuity/shot_<segId>_tail.png）。
  // 此处 'seg-*' 命名空间的抽帧无人消费，纯浪费一次 ffmpeg——跳过（镜任务行为不变）。
  if (!/^seg-/.test(String(shotId))) {
    try {
      await extractLastFrameForContinuity(shotId, path.join(uploadsDir, filename))
    } catch (e) {
      console.warn(`[generateShotVideoV4] 尾帧抽取失败（不影响本镜成片，仅影响下一镜续接锚）: shot ${shotId}: ${e.message}`)
    }
  }
  return { ...result, videoUrl: `${uploadsUrl(filename)}`, vcApplied: useVc, ...(audioWarnings.length ? { warning: audioWarnings.join('；') } : {}) }
  } catch (e) {
    console.warn(`[generateShotVideoV4] 成片落本地失败（shot ${shotId}），返回 24h 云端 URL:`, e.message)
    return { ...result, videoUrl: result.url, vcApplied: useVc, warning: ['成片下载到本地失败，当前为 24 小时时效的云端链接，请尽快转存', ...audioWarnings].join('；') }
  }
}
