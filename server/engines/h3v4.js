// ═══════════════════════════════════════════════════════════════════════════
// 出片工作流：全能V5（h3v4 / 工作流键 h3V4vc）
// ───────────────────────────────────────────────────────────────────────────
// 【这个文件是什么】
//   本工作流的全部内容：节点映射 + 提交参数组装（业务逻辑）+ 采样质量档 + 模型覆盖。
//   原来这些散在 h3Workflow.config.js（映射/档位）与 ai/v4Video.js（参数组装）两处，
//   现已合并到此。新增或维护一套工作流，只需要看它自己的这一个文件。
//
// 【改什么在哪改】
//   · 节点 ID 变动 / 新增可调参数 → 下面 nodeMap（未登记的键会被 runninghub.js 静默跳过，
//     这是「改了没反应」的历史根因）
//   · 提交时怎么组装参数、哪些键要下发 → 下面 buildValues()
//   · 步数 / 低分步 / 精修步 / turbo 强度档位 → QUALITY
//   · 底模 / CLIP / VAE 覆盖（留空 = 不下发 = 沿用云端图内值）→ UNET_NAME 等三个常量
//
// 【工作流简介】
//   云端图 2102948824707854338，SelfLift 单管线：低分前缀定布局 → lift → 高分收尾。
//   普通镜走 1393（无视频路径）+ 占位视频过 LoadVideo 校验；续接镜走 2103 参考视频路径，
//   由 ComfySwitchNode(2104/2105) 切 positive/LATENT。
// ═══════════════════════════════════════════════════════════════════════════
import { config } from '../config.js'
import { assignSlots, resolveSeed } from './_shared.js'

// ── 链路模型文件（可插拔，留空 = 不下发 = 沿用云端图内的值）──────────────────
// 出片链路上有三个被压缩过的模型，画质与「提示词遵循度」的上限就卡在这里：
//   · UNET 主干 [1380]：int8 量化版。
//   · CLIP 文本编码器 [1369]：int8 量化版——它是「读」提示词的那一步，
//     量化会让长句里的空间约束（谁在左谁在右）遵循度打折。
//   · 视频 VAE [1370]：fp16（同一工作流里的音频 VAE 却是 fp32）——
//     latent 解码成像素这一步精度不足，暖色渐变区域容易出色带。
//
// ⚠ 换名之前必须先在 RunningHub 上确认文件真实存在（提交一次即知：不存在会秒报
//   "Model in folder ... not found"）。文件名一旦写错，任务直接失败还可能照扣费。
//
// 2026-10-15 实测结论（同 seed 666 A/B 对照，段143）：UNET 换 bf16 后
//   ✅ 修掉 int8 版的 3.9s 切镜跳变　✅ 修掉 Shot2 开场左右反　✅ 线条/光影/表情更细腻
//   ⚠ 代价：出片耗时约 1.8 倍（10m47s → 约 19min，含 66GB 模型加载）
//   注意：bf16 只验证过这一个文件名；CLIP / VAE 的高精度版尚未在平台上验证过，故保持留空。
const UNET_NAME = process.env.RH_UNET_NAME || ''
const CLIP_NAME = process.env.RH_CLIP_NAME || ''
const VIDEO_VAE_NAME = process.env.RH_VIDEO_VAE_NAME || ''

// ── 采样质量档 ─────────────────────────────────────────────────────────────
// 背景：工作流里同时装着两套彼此冲突的方案——
//   ① Turbo LoRA（节点 1299，文件名自带 turbo_4step）：为 4 步蒸馏而做，
//      开着会把结构定型阶段压扁，角色左右关系最容易在这一步跑偏。
//   ② SelfLiftH3Sampler（2106）：低分辨率阶段定整体布局，高分辨率阶段补细节，
//      必须给足步数才钉得住。
// 工作流出厂停在「预览档」（8 步 / 低分 6 步 / 精修 1 步），不适合出正片。
//
// 为什么不去改工作流 JSON：本地 JSON 是云端导出的副本，实测同一文件在会话期间
// 出现过两组不同取值（steps 4↔8、低分 2↔6、精修 0↔1），且本地值不等于云端运行值。
// 因此改为【提交时显式下传】：nodeInfoList 覆盖优先级高于图内 widgets_values。
//
// preset 取值：
//   'quality'    = 标准质量档（默认，16 步，约 1.9 倍耗时，画质与耗时折中）
//   'qualityMax' = 最高档（25 步，约 2.9 倍耗时，建议只对个别关键镜头用）
//   'preview'    = 出厂预览档（8 步，最快，仅用于快速试稿）
//   'inherit'    = 完全不下传，用工作流图内的值（回归 2026-10-14 前的行为）
const QUALITY_PRESET = process.env.RH_QUALITY_PRESET || 'quality'

const QUALITY = {
  preview: {
    steps: Math.max(1, Number(process.env.RH_PREVIEW_STEPS) || 8),
    transitionStep: Math.max(1, Number(process.env.RH_PREVIEW_TRANSITION_STEP) || 6),
    extraSteps: Math.max(0, Number(process.env.RH_PREVIEW_EXTRA_STEPS ?? 1)),
    turboLoraStrength: Number(process.env.RH_PREVIEW_TURBO_LORA_STRENGTH ?? 1),
  },
  // 标准质量档（默认）：16 步。
  // 关键区分——【布局稳定】由低分阶段负责、【画质细节】由高分阶段负责：
  //   · 低分阶段一律 6 步（与出厂预览档相同），已经达标，不必加；
  //     越轴这类空间错误主要落在这一段，所以提高总步数对它的边际收益很小。
  //   · 真正荒进去的是高分阶段：出厂只有 2 步，画面糊、细节糙由此而来。
  // 16 步 = 低分 6 + 高分 10：把短板从 2 步提到 10 步，成本约 1.9 倍而非 2.9 倍，
  // 是「画质明显变好 / 耗时可接受」的折中点。仍不够时换 qualityMax。
  quality: {
    steps: Math.max(1, Number(process.env.RH_QUALITY_STEPS) || 16),
    transitionStep: Math.max(1, Number(process.env.RH_QUALITY_TRANSITION_STEP) || 6),
    extraSteps: Math.max(0, Number(process.env.RH_QUALITY_EXTRA_STEPS) || 1),
    turboLoraStrength: Number(process.env.RH_QUALITY_TURBO_LORA_STRENGTH ?? 0),
  },
  // 最高档：25 步（低分 6 + 高分 19）。仅在标准档仍不满意时对个别关键镜头用，不要全局开。
  qualityMax: {
    steps: Math.max(1, Number(process.env.RH_QUALITY_MAX_STEPS) || 25),
    transitionStep: Math.max(1, Number(process.env.RH_QUALITY_MAX_TRANSITION_STEP) || 6),
    extraSteps: Math.max(0, Number(process.env.RH_QUALITY_MAX_EXTRA_STEPS) || 1),
    turboLoraStrength: Number(process.env.RH_QUALITY_MAX_TURBO_LORA_STRENGTH ?? 0),
  },
}

export default {
  engine: 'h3v4',
  workflowKey: 'h3V4vc',

  // 本工作流支持的下发通道（v4Video 据此决定要上传哪些素材）
  capabilities: {
    audioRefs: 3,            // 音色参考槽数量
    continuationVideo: true, // 支持上一镜尾部片段续写（Ref2VA video continuation）
  },

  // ── 节点映射：工作流图里的 nodeId → 提交字段名 ─────────────────────────────
  // 换工作流 / 节点 ID 变动时改这里；新增可调参数也要在这里登记，否则下发不出去。
  nodeMap: {
    apiVersion: 'v2',
    kind: 'workflow',
    instanceType: 'default',
    prompt: { nodeId: '1400', fieldName: 'value' },
    image0: { nodeId: '1399', fieldName: 'image' },
    image1: { nodeId: '1395', fieldName: 'image' },
    image2: { nodeId: '1394', fieldName: 'image' },
    image3: { nodeId: '1398', fieldName: 'image' },
    image4: { nodeId: '1397', fieldName: 'image' },
    image5: { nodeId: '1396', fieldName: 'image' },
    image6: { nodeId: '1401', fieldName: 'image' },
    image7: { nodeId: '1403', fieldName: 'image' },
    image8: { nodeId: '1402', fieldName: 'image' },
    // 音色槽 → 上传节点。**本表不可按「节点号递增」的直觉去改**（2026-10-19 踩坑实证）。
    // 工作流 JSON（workflows/4-MiniMaxh-H3-V5-视频参考版-SelfLift融合终版.json）里三个
    // LoadAudio 节点是横向乱序摆的，真正决定槽位语义的是它们连到 MiniMaxH3ReferenceToVideo
    // 的哪个输入口。实测连线（节点 1393 / 2103 两处接法一致）：
    //     节点 1404 (x=-3686) → ref_audios.ref_audio_0   ← 第 1 个音频
    //     节点 1406 (x=-4248) → ref_audios.ref_audio_1   ← 第 2 个音频
    //     节点 1405 (x=-3972) → ref_audios.ref_audio_2   ← 第 3 个音频
    // 故本表 audio0→1404 / audio1→1406 / audio2→1405 是**正确**的。
    // 曾误判为「非递增即笔误」改成 1405/1406，等于把第 2、3 槽对调——已回滚。
    // 换用别的工作流时，必须重新解析连线，不要照抄节点号。
    audio0: { nodeId: '1404', fieldName: 'audio' },
    audio1: { nodeId: '1406', fieldName: 'audio' },
    audio2: { nodeId: '1405', fieldName: 'audio' },
    duration: { nodeId: '1412', fieldName: 'value' },
    aspectRatio: { nodeId: '1410', fieldName: 'aspect_ratio' },
    megapixels: { nodeId: '1410', fieldName: 'megapixels' },
    combatLora: { nodeId: '1414', fieldName: 'lora_name' },
    combatLoraStrength: { nodeId: '1414', fieldName: 'strength_model' },
    unetName: { nodeId: '1380', fieldName: 'unet_name' },
    seed: { nodeId: '2106', fieldName: 'seed' },
    refImageSize: { nodeId: '2111', fieldName: 'switch' },
    video: { nodeId: '2101', fieldName: 'file' },
    vcSwitchC: { nodeId: '2104', fieldName: 'switch' },
    vcSwitchL: { nodeId: '2105', fieldName: 'switch' },
    // ── SelfLift 采样质量参数 ──
    // 登记后才能经 runninghub.js 的 nodeInfoList 下传；未登记即被静默跳过，
    // 实际生效的是工作流图内的值——这是此前「改了没反应」的根因。
    steps: { nodeId: '124', fieldName: 'steps' },
    transitionStep: { nodeId: '2106', fieldName: 'transition_step' },
    extraSteps: { nodeId: '2107', fieldName: 'extra_steps' },
    turboLoraStrength: { nodeId: '1299', fieldName: 'strength_model' },
    // ── 链路模型精度（可插拔）──
    videoVaeName: { nodeId: '1370', fieldName: 'vae_name' },
    clipName: { nodeId: '1369', fieldName: 'clip_name' },
  },

  /**
   * 组装提交参数。平台只负责上传素材，剩下的映射全部由本工作流自己决定。
   * @param {{params:object, normalized:{aspectRatio:string,megapixels:string,duration:number},
   *          uploaded:{images:string[],audios:string[],video:string}, continuation:boolean}} ctx
   * @returns {object} values —— 键名须与上面 nodeMap 对应，未登记的键不会下发
   */
  buildValues({ params = {}, normalized, uploaded, continuation }) {
    const values = {
      prompt: String(params.prompt || '').trim(),
      aspectRatio: normalized.aspectRatio,
      megapixels: normalized.megapixels,
      duration: String(normalized.duration),
    }

    // 底模 / 战斗 LoRA 名称与强度属工作流资源，由 config 提供（env 可覆盖），不在代码里写死文件名。
    values.combatLora = params.combatLora || config.video?.combatLoraName || ''
    values.combatLoraStrength = params.combatLoraStrength != null
      ? String(params.combatLoraStrength)
      : String(config.video?.combatLoraStrength ?? '0.5')
    values.unetName = params.unetName || UNET_NAME

    // 采样参数键（firstPass*/secondPass*/upscaleMegapixels）：nodeMap 未登记，
    // 提交时被静默跳过，实际生效的是工作流图内固定采样值；要启用须先补 nodeMap。
    if (params.firstPassSteps != null) values.firstPassSteps = String(params.firstPassSteps)
    if (params.firstPassDenoise != null) values.firstPassDenoise = String(params.firstPassDenoise)
    if (params.secondPassSteps != null) values.secondPassSteps = String(params.secondPassSteps)
    if (params.secondPassDenoise != null) values.secondPassDenoise = String(params.secondPassDenoise)
    if (params.upscaleMegapixels != null) values.upscaleMegapixels = String(params.upscaleMegapixels)
    values.seed = resolveSeed(params.seed)

    // ref_image_size 开关（节点 2111）是布尔：false=match（云图默认）/ true=max。
    // 与续接开关同款防御：只在需要 max 时传 'true'；match 不下发，走云图默认 false。
    // 此前传 'match'/'max' 字符串——非空字符串在布尔开关里一律为真，match 档因此不可达。
    if (params.refImageSize === 'max') values.refImageSize = 'true'

    // SelfLift 质量档：preset='inherit' 时一个都不下传，沿用工作流图内数值
    const qPreset = params.qualityPreset || QUALITY_PRESET
    if (qPreset !== 'inherit') {
      const q = QUALITY[qPreset]
      if (q) {
        values.steps = String(q.steps)
        values.transitionStep = String(q.transitionStep)
        values.extraSteps = String(q.extraSteps)
        values.turboLoraStrength = String(q.turboLoraStrength)
        console.log(`[quality] preset=${qPreset}: steps=${q.steps} 低分=${q.transitionStep} 步 精修=${q.extraSteps} 步 turbo=${q.turboLoraStrength}`)
      }
    }

    // 模型精度可插拔：只在配置非空时才塞进 values —— 不塞 = nodeInfoList 里不出现 = 沿用云端值。
    // 这条「空就不下发」是安全底线：文件名填错会让节点加载失败跑炸，所以宁可不发。
    if (VIDEO_VAE_NAME) values.videoVaeName = VIDEO_VAE_NAME
    if (CLIP_NAME) values.clipName = CLIP_NAME
    if (values.videoVaeName || values.clipName || values.unetName) {
      console.log(`[model] vae=${values.videoVaeName || '(沿用工作流内值)'} clip=${values.clipName || '(沿用工作流内值)'} unet=${values.unetName || '(沿用工作流内值)'}`)
    }

    // 素材槽位：9 图 + 3 音色 + （续接镜才有意义的）占位/真参考视频
    assignSlots(values, { images: uploaded.images, audios: uploaded.audios, video: uploaded.video })
    // bool("false")==True，所以只在续接镜传 true，绝不传 false；普通镜不传该字段走默认 false 的 A 路径
    if (continuation) {
      values.vcSwitchC = 'true'
      values.vcSwitchL = 'true'
    }
    return values
  },
}
