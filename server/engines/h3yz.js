// ═══════════════════════════════════════════════════════════════════════════
// 出片工作流：文武双全（h3yz / 工作流键 h3Yz）
// ───────────────────────────────────────────────────────────────────────────
// 【这个文件是什么】
//   本工作流的全部内容：节点映射 + 提交参数组装（业务逻辑）+ 前端展示信息。
//   本平台里「一套工作流 = 一个文件」：启用、维护、停用都只涉及这一个文件。
//
// 【来源】作者「YZ金鱼」的 MiniMax-H3 终极篇工作流（文武双全版）。
//   SelfLift 单管线（低分前缀定布局 → lift → 高分收尾），图内预挂两条 LoRA：
//   节点 53 = minimax_h3_dmad_full_dareties_v4 @0.8、节点 400 = MysticXXX_MMH3-V1 @0.35
//   （链路：UNET 192 → 53 → 400 → 331 → 332 → 333 → 401 → 329 → SelfLift 397）。
//
// 【怎么启用】
//   1. 把 server/workflows/5-YZ金鱼-MiniMaxH3-终极篇-文武双全.json（UI/画布版，
//      不带 _api 后缀、保持 199-204「图像7/8/9」组启用态）上传到 RunningHub，
//      拿到工作流 ID；同目录 _api.json 是旧版导出，只作节点号参考，不要拿它导入；
//   2. 重启后端（引擎发现器才会扫到本文件）；
//   3. 「AI 模型配置 → 视频通道」新增一条：工作流键选「文武双全」，填上 ID；
//   4. 出片页引擎下拉会出现「文武双全」，选中即可用。
//   未配置 ID 时选它会得到「工作流未配置」的可读提示，不会把空 ID 发出去。
//
// 【怎么停用 / 删除】
//   删掉本文件即可。核心代码无需改动：引擎发现器扫不到本文件就不会注册它，
//   前端下拉与工作流键选项都跟随后端清单，会自动少一项。
//
// 【与全能V5（h3v4）的能力差 —— 用之前必须知道】
//   参考图槽：9 个（与 V5 同档）。265 的 ref_image_0..8 全部连通：前 6 路直连
//     LoadImage(51/49/50/43/19/23)，图像7/8/9 三路经 SetNode/GetNode 变量桥接
//     #199/#200/#201——这三组在作者原版里是旁路的，2026-10-31 用户在画布上启用，
//     本引擎随之按 9 槽对接（capabilities.imageRefs=9）。
//     ⚠ 上传 RunningHub 的必须是 199-204 启用态的 UI 版；若传回作者原版（该组旁路），
//       平台下发的第 7-9 张图会指向旁路节点、静默不生效。同目录 _api.json 是
//       6 槽期的旧导出（ref_image_6..8 未连），仅作节点号参考。
//     超过 9 张参考图时编译期即硬中止（未提交、未扣费），不会静默砍图
//     （砍掉的常常是场景图，照常扣费出跨镜穿帮废片是平台治理过的老坑）。
//   参考视频：本图 ref_videos.ref_video_0 恒连在节点 265 上，【没有】V5 那套
//     ComfySwitchNode(2104/2105) 旁路开关——视频参考路径不可绕开。因此所有镜都
//     必须给视频：续接镜传上一镜尾部片段，普通镜传 1 秒黑场占位
//     （ai/v4Video.js 的 ensurePlaceholderVideo 自动处理，与本表无关）。
//     ⚠ 占位黑场同样会作为 ref_video_0 参与条件注入（作者图如此设计）。
//       首次实跑若发现普通镜被带偏（暗部渗色/节奏漂移），修法在图侧
//       （仿 V5 加 switch 旁路），不要在平台侧写特例。
//   采样质量：图内 steps=12 / transition_step=6 是作者调好的档位，平台默认
//     【不下发】采样参数（沿用图内值）。要试验时设 RH_H3YZ_STEPS /
//     RH_H3YZ_TRANSITION_STEP（见文件尾 env 说明）。
//   LoRA 分档（2026-10-31 按镜型自动文武切换，口径与 V5/双采一致）：
//     恒挂底味 53(dmad 0.8) / 400(MysticXXX 0.35) 文戏武戏都保留，平台不下发；
//     「武打lora」组串在 400 之后：342 H3_Combat_V2 @0.65 → 344 Motion_Repair @0.35 →
//     345 Fight_Flow @0.35 → 343 speed_slider（强度由 366 速度滑块控制，图内 3）。
//     文戏镜四项强度全部下发 0（防 speed/Combat 类 LoRA 放大一切运动——双采实证，
//     非 0 即冲）；武戏镜默认不下发、沿用图内作者档，RH_H3YZ_COMBAT_STRENGTH /
//     RH_H3YZ_COMBAT_SPEED 可覆盖武戏档。组启停无法经提交修改（只能改 widget 值），
//     分档只能靠强度归 0 实现。
//     ⚠ 上传 RunningHub 的图必须保持武打组启用态（342/343/344/345/366 mode=0），
//       否则下发的强度指向旁路节点不生效——文戏无碍（旁路本就不参与），武戏吃不到加强。
//     平台编译的武戏触发词 prfight1 正是 H3_Combat_V2 的配套触发词，组启用后自动有支撑。
//   底模/CLIP/VAE：本图模型文件与 V5 完全不同名（int8 权重 + 双 VAE），
//     【刻意不登记】unetName / clipName / videoVaeName 覆盖键——
//     沿用 V5 的 env 覆盖值（RH_UNET_NAME 等）会把节点加载打炸。
//
// 【未验证声明】
//   节点 ID 是按本地 JSON（UI 版 workflows/5-…文武双全.json 的连线解析 + 旧 _api.json）
//   静态对齐的，未在 RunningHub 线上核对过。首次运行前请在线上确认：nodeId 与线上图
//   一致（尤其 199-204 图像7/8/9 组与 342/343/344/345/366 武打组均处于启用态），且
//   SelfLiftH3Sampler / BlockSparseAttention / ModelPreviewOverrideKJ / Text(𝙆) /
//   KJNodes(SetNode/GetNode) / GoohaiUniversalSlider / 忽略多组孤海 等节点包在该账号下
//   齐全。确认前不要把它设为默认引擎。
// ═══════════════════════════════════════════════════════════════════════════
import { assignSlots, resolveSeed } from './_shared.js'

// ── 云端实例规格（RunningHub 官方取值：default=24G / plus=48G / ultra=84G）────
// 本图全程 int8 量化 + 稀疏注意力（sol-attn）+ 分块 FFN（chunks=2）+ 低分前缀
// lowres_scale 0.6，作者按低显存调优，默认 24G。OOM 时设 RH_H3YZ_INSTANCE_TYPE=plus。
const INSTANCE_TYPE = process.env.RH_H3YZ_INSTANCE_TYPE || 'default'

// 采样参数覆盖（默认留空 = 不下发 = 沿用图内值 steps=12 / transition_step=6）。
// 不默认下发的理由：h3v4 实证过「本地 JSON 值 ≠ 云端运行值」，本图作者档位未经
// 平台实测，盲下传等于把未经考证的数字盖到作者调过的图上。env 显式设置才生效。
const STEPS_OVERRIDE = process.env.RH_H3YZ_STEPS || ''
const TRANSITION_STEP_OVERRIDE = process.env.RH_H3YZ_TRANSITION_STEP || ''

// 引擎级像素档：上传版图内 ResolutionSelector 已调为 1MP（2026-10-31 用户改定）。
// 平台每次出片都会下发 megapixels 覆盖图内值——图内改档对平台出片不生效，故引擎
// 默认下发 1 与上传版保持一致；想回 1.5/2.0 设 RH_H3YZ_MEGAPIXELS 即可。
const MEGAPIXELS = process.env.RH_H3YZ_MEGAPIXELS || '1'

// 武戏档覆盖（默认留空 = 沿用图内作者档）：文戏镜一律下发 0（武打组关死，见文件头）；
// 武戏镜只在 env 显式设置时才下发对应值，否则沿用图内 H3_Combat_V2 0.65 / 速度滑块 3。
const COMBAT_STRENGTH = process.env.RH_H3YZ_COMBAT_STRENGTH || ''
const COMBAT_SPEED = process.env.RH_H3YZ_COMBAT_SPEED || ''

export default {
  engine: 'h3yz',
  workflowKey: 'h3Yz',

  // 前端出片引擎下拉 / 计费文案（由 GET /api/generate/video/engines 下发）。
  // 币价区间留空 = 前端显示「按所选引擎计费」；跑出真实账单后对账补 coinLow/coinHigh。
  meta: {
    kind: 'general',
    label: '文武双全工作流',
    short: '文武双全',
    desc: 'YZ金鱼 终极篇 · SelfLift 单管线 + 图内置双 LoRA · 9 参考图 + 3 音色 + 视频参考（支持镜间视频续写；武戏镜自动启用打斗 LoRA 档，文戏自动关死）',
    isDefault: false,
  },

  // 本工作流支持的下发通道（v4Video 据此决定上传/补位/校验哪些素材）。
  //   imageRefs: 9 —— ref_image_0..8 全连通（图像7/8/9 组启用后），缺位由空白图补
  //     （凑位不是截断）；超过 9 张参考图的镜在上传前硬中止（零费用）。
  //   audioRefs: 3 —— 与官方 H3 规格的参考音频上限一致（≤3 路）。
  //   continuationVideo: true —— 图内 LoadVideo(27) 恒连 ref_video_0 无旁路：
  //     续接镜传上一镜尾部片段，普通镜传 1 秒黑场占位（v4Video 自动处理）。
  capabilities: {
    imageRefs: 9,
    audioRefs: 3,
    continuationVideo: true,
  },

  // ── 节点映射：工作流图里的 nodeId → 提交字段名 ─────────────────────────────
  // 规则：只登记「平台提交层一定会给、且与图内语义一致」的键；未登记的提交键
  // 会被 runninghub.js 静默跳过（「改了没反应」的历史根因）。
  // ⚠ 槽位号 ≠ 节点号顺序：本表按图内连线（节点 265 MiniMaxH3ReferenceToVideo 的
  //   ref_images.ref_image_N / ref_audios.ref_audio_N 实际接的是谁）对齐，两处都
  //   不是节点号递增——与 h3v4 音色槽 1404/1406/1405 的教训同源。换图必须重新
  //   解析连线，不要照抄节点号，也不要按「递增才对」的直觉改本表。
  nodeMap: {
    apiVersion: 'v2',
    kind: 'workflow',
    instanceType: INSTANCE_TYPE,

    // 平台必需的最小集
    prompt: { nodeId: '263', fieldName: 'text' },         // Text(𝙆) 节点，出片提示词唯一入口
    image0: { nodeId: '51', fieldName: 'image' },         // 9 个参考图槽，顺序即 ref_image_0..8
    image1: { nodeId: '49', fieldName: 'image' },
    image2: { nodeId: '50', fieldName: 'image' },
    image3: { nodeId: '43', fieldName: 'image' },
    image4: { nodeId: '19', fieldName: 'image' },
    image5: { nodeId: '23', fieldName: 'image' },
    // 图像7/8/9：经 SetNode(202/203/204)→GetNode 变量桥接 265 的 ref_image_6/7/8，
    // 提交时直接下发 LoadImage 的 image widget，桥链原样传递。
    image6: { nodeId: '199', fieldName: 'image' },
    image7: { nodeId: '200', fieldName: 'image' },
    image8: { nodeId: '201', fieldName: 'image' },
    // 参考音频：ref_audio_0→48 / ref_audio_1→14 / ref_audio_2→15（非节点号序，已按连线核对）
    audio0: { nodeId: '48', fieldName: 'audio' },
    audio1: { nodeId: '14', fieldName: 'audio' },
    audio2: { nodeId: '15', fieldName: 'audio' },
    // 参考视频（恒连无旁路）：普通镜=1s 黑场占位，续接镜=上一镜尾部片段
    video: { nodeId: '27', fieldName: 'video' },
    // 秒数 → 图内公式（节点 250）对齐到 ≡5 (mod 17) 帧后接 265 的 length
    duration: { nodeId: '259', fieldName: 'value' },      // PrimitiveFloat「视频时长（秒）」
    aspectRatio: { nodeId: '252', fieldName: 'aspect_ratio' },
    megapixels: { nodeId: '252', fieldName: 'megapixels' },
    seed: { nodeId: '397', fieldName: 'seed' },
    // ref_image_size 是字符串枚举（match/max），与 V5 的布尔开关（节点 2111）不同——
    // 这里直接下发 'max'，match 不下发沿用图内默认。
    refImageSize: { nodeId: '265', fieldName: 'ref_image_size' },

    // ── 采样质量参数（默认不下发，env 覆盖见文件头 STEPS_OVERRIDE）──
    steps: { nodeId: '261', fieldName: 'steps' },                     // BasicScheduler（图内 12）
    transitionStep: { nodeId: '397', fieldName: 'transition_step' },  // SelfLift 低分前缀（图内 6）

    // ── 恒挂底味双 LoRA（文戏武戏都保留，永不下发）──
    loraAStrength: { nodeId: '53', fieldName: 'strength_model' },     // 图内 0.8
    loraBStrength: { nodeId: '400', fieldName: 'strength_model' },    // 图内 0.35

    // ── 「武打lora」组强度（按镜型分档下发，设计见文件头）──
    // 串联链：400 → 342 → 344 → 345 → 343（全旁路时直通，启用后叠加生效）。
    combatLora: { nodeId: '342', fieldName: 'strength_model' },       // H3_Combat_V2（图内 0.65）
    motionRepair: { nodeId: '344', fieldName: 'strength_model' },     // Motion_Repair_V2（图内 0.35）
    fightFlow: { nodeId: '345', fieldName: 'strength_model' },        // H3_Fight_Flow_V1（图内 0.35）
    // 速度滑块：343 的 strength_model 输入被 366 GoohaiUniversalSlider 占住（link 579），
    // 速度强度只能经 366 的「值」下发（-10~+10，图内 3）。中文 fieldName 有
    // h3dual dualAstraStrength「增强强度」先例。
    speedSlider: { nodeId: '366', fieldName: '值' },

    // ── 刻意【不】登记的键，删掉注释前请先读理由 ────────────────────────────
    // unetName / clipName / videoVaeName：本图模型与 V5 不同名（int8 权重 + 双 VAE），
    //   沿用 V5 的 env 覆盖值会把节点加载打炸。
    // combatLora / combatLoraName：LoRA 已预挂图内，语义未验证前平台不接管（见文件头）。
    // extraSteps / turboLoraStrength：本图 SelfLiftH3Sampler 无 extra_steps 输入、
    //   无独立 turbo LoRA 节点，V5 的质量档旋钮在本图没有对应参数。
    // vcSwitchC / vcSwitchL：本图没有 ComfySwitchNode，视频路径恒通。
  },

  /**
   * 组装提交参数（本工作流的业务逻辑）。
   * @param {{params:object, normalized:{aspectRatio:string,megapixels:string,duration:number},
   *          uploaded:{images:string[],audios:string[],video:string}, continuation:boolean}} ctx
   * @returns {object} values —— 键名须与上面 nodeMap 对应，未登记的键不会下发
   */
  buildValues({ params = {}, normalized, uploaded }) {
    const values = {
      prompt: String(params.prompt || '').trim(),
      aspectRatio: normalized.aspectRatio,
      // 引擎级像素档（默认 1MP，与上传版图内值一致；理由见文件头 MEGAPIXELS），
      // 留空语义不存在——env 显式设空串时回落平台档。
      megapixels: String(MEGAPIXELS || normalized.megapixels),
      // 秒数 → 工作流内公式自动对齐到合法帧长（不变量：帧数 ≡ 5 mod 17）
      duration: String(normalized.duration),
      seed: resolveSeed(params.seed),
    }

    // ref_image_size（节点 265，字符串枚举）：match=快（图内默认，不下发）/
    // max=身份准（参考图按原尺寸喂入，强化角色复现）。只传 max，绝不传 'match'——
    // 与 V5「bool('false')==True 所以只传 true」同款防御。
    if (params.refImageSize === 'max') values.refImageSize = 'max'

    // 采样质量：env 显式设置才下发，否则沿用作者图内档位（理由见文件头）。
    if (STEPS_OVERRIDE) values.steps = String(Math.max(1, Number(STEPS_OVERRIDE) || 1))
    if (TRANSITION_STEP_OVERRIDE) values.transitionStep = String(Math.max(1, Number(TRANSITION_STEP_OVERRIDE) || 1))

    // 素材槽位：9 图 + 3 音色 + 视频（恒传：普通镜=占位黑场，续接镜=尾部片段）。
    // uploaded.images 已由 v4Video 按 capabilities.imageRefs 补位到恰好 9 个。
    assignSlots(values, { images: uploaded.images, audios: uploaded.audios, video: uploaded.video })

    // 武打组分档（按镜型自动文武切换，口径与 V5/双采一致）：
    //   文戏 → 武打组四项强度全部归 0（等效关死，防 speed/Combat 类 LoRA 放大一切运动）；
    //   武戏 → 默认不下发（沿用图内作者档 0.65/0.35/0.35/速度 3），env 显式设置才覆盖。
    // 恒挂底味（53/400）文戏武戏都保留，不下发。
    if (params.isCombat === true) {
      if (COMBAT_STRENGTH) values.combatLora = String(COMBAT_STRENGTH)
      if (COMBAT_SPEED) values.speedSlider = String(COMBAT_SPEED)
    } else {
      values.combatLora = '0'
      values.motionRepair = '0'
      values.fightFlow = '0'
      values.speedSlider = '0'
    }

    return values
  },
}
