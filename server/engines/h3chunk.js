// ═══════════════════════════════════════════════════════════════════════════
// 出片工作流：二采高清（h3chunk / 工作流键 h3Chunk）
// ───────────────────────────────────────────────────────────────────────────
// 【这个文件是什么】
//   本工作流的全部内容：节点映射 + 提交参数组装（业务逻辑）+ 前端展示信息。
//   本平台里「一套工作流 = 一个文件」：启用、维护、停用都只涉及这一个文件。
//
// 【来源】作者「T8star-Aix」的 MiniMax-H3 全能生视频二采高清工作流 V5
//   ——「latent 分块 · RH 版」。48 个节点的执行图，权威副本见
//   「MiniMax-H3 全能生视频二采高清工作流V5-latent分块-RH版_api.json」。
//   链路（第一采 → 第二采）：
//     1644 素材/提示词 → 1645 参考切分 → 1744 统一编码 →
//     1723+1718+1721+1717 SamplerCustomAdvanced（steps=8，出 1712 低采）→
//     1733 MinimaxH3LatentUpscaler3D（scale=1.5）→ 1739 MiniMaxH3TiledSampler
//     （latent 分块精修，steps=4 / denoise=0.35，出 1732 高清）。
//   低采节点 1712 与高清节点 1732 都是 save_output=true，两者都会进云端 results。
//
// 【怎么启用】
//   1. 把该工作流（UI/画布版 .json）上传到 RunningHub，拿到工作流 ID；
//   2. 重启后端（引擎发现器才会扫到本文件）；
//   3. 「AI 模型配置 → 视频通道」新增一条：工作流键选「二采高清」，填上 ID；
//   4. 出片页引擎下拉会出现「二采高清」，选中即可用。
//   未配置 ID 时选它会得到「工作流未配置」的可读提示，不会把空 ID 发出去。
//
// 【怎么停用 / 删除】
//   删掉本文件即可。核心代码无需改动：引擎发现器扫不到本文件就不会注册它，
//   前端下拉与工作流键选项都跟随后端清单，会自动少一项。
//
// ═══ [核心] 提示词与全部素材都走 media_state，不是 LoadImage ═══════════════
//   本图【没有】LoadImage / LoadAudio / LoadVideo 节点。所有参考素材与出片提示词
//   都塞在节点 1644（MiniMaxH3MediaLoaderFantastic）的 media_state 这一个 JSON
//   字符串里，由 1645（MiniMaxH3ReferenceSplitter）在云端 partition 成
//   首帧/尾帧/ref_image_N/ref_video_N/ref_audio_N 各路输出。
//   因此本引擎【不用】_shared.js 的 assignSlots()，也【不登记】image0/audio0/video
//   之类的键——登记了也没节点可发（runninghub.js 会静默跳过，是「改了没反应」的历史根因）。
//   media_state 是【列表式】结构：不传就没有对应参考，不需要补位。
//
//   media_state 项结构（实证自 UI 版节点 1644 的 widgets_values 默认值）：
//     picture  {"kind":"picture","file":<fileName>,"name":...,"duration":null,
//               "width":null,"height":null,"has_audio":false,"audio_mode":"off","slot":<n>}
//     audio    {"kind":"audio","file":<fileName>,…,"has_audio":true,"audio_mode":"off","enabled":true}
//     video    {"kind":"video","file":<fileName>,…,"has_audio":false,"audio_mode":"paired","enabled":true}
//     string   {"kind":"string","text":<出片提示词>,"enabled":true}
//   file 字段由 h3_media_io.resolve() → folder_paths.get_annotated_filepath() 解析，
//   与 ComfyUI LoadImage 的 image widget 是同一个函数，所以直接填
//   uploadMediaFileName() 返回的 fileName 即可：【不要】自己拼 " [input]" 后缀、
//   【不要】拼目录（UI 默认值里带 "minimax_h3/xxx.png [input]" 是画布回显形态）。
//
//   提示词必须写成 kind:"string" 项，【不能】下发节点 1744 的 prompt 字段——
//   该输入已被连线 ["1729",0] 占用，而 1729 的输入来自 1645 的 output 20（string_1）。
//   写 1744.prompt 是错的（对已连线的输入下发 widget 值不改变实际数据流）。
//
// ═══ [核心] 图片 slot 必须 ≥ 4，否则第一张参考图会被当成首帧 ═══════════════
//   1645 的 partition 规则：只要列表里有一个 picture 带 slot 字段，就按 slot 分派——
//   slot=1/2/3 分别落到 FirstFrame / LastFrame / image1 三个固定格，其余按 items
//   顺序进队尾。平台下发的第一张图是【角色参考图】，绝不能变成首帧/尾帧。
//   故本文件按 slot = 4 + index 递增写：9 张图时切分结果恰好是
//   [None, None, 图1..图9]，正好占满 output 2..10 → ref_image_1..9。
//   顺带好处：首帧/尾帧留空，1744 的 mode=auto 会自动识别为 ref2va（参考生视频），
//   不像文武双全（h3yz）那样被恒连的 ref_video_0 绑住。
//
// 【与全能V5（h3v4）/ 双采（h3dual）/ 文武双全（h3yz）的能力差】
//   参考图：9 槽（与 V5/h3yz 同档）。1645 的 picture 输出只有 11 个槽，两个被
//     首尾帧固定占用，剩 9 个——这是硬上限，超过 9 张图 v4Video 会在上传前硬中止
//     （零费用），不会静默砍图。
//   音色参考：3 路（官方 H3 参考音频上限），走 media_state 的 audio 项。
//   视频续接：支持。但【只在 continuation === true 时才写 video 项】——
//     本图列表式结构 + 没有旁路开关的差别在于「不传就等于没有」。普通镜一个
//     video 项都不写，因此 v4Video 上传的那 1 秒黑场占位不会进 media_state
//     （uploaded.video 仍会被上传，只是本文件不用它）。别照抄 h3yz「恒传占位」。
//   采样质量：图内第一采 steps=8、第二采 steps=4/denoise=0.35 是作者配好的蒸馏
//     采样计划，平台【不下发】采样参数（nodeMap 里刻意不登记，见下方注释）。
//
// ═══ turbo LoRA 绝对不许归零（与双采的结论【不通用】）═══════════════════════
//   双采把 turbo 归零的结论来自那张图：它的 turbo 是「锦上添花」的加速 LoRA，
//   归零只是变慢。本图【不成立】：1626 lightx2v_turbo_4step(1.0) 与
//   1747 lightx2v_hybrid-4to8step(0.8) 是这套 4/8 步蒸馏采样计划的组成部分
//   （第一采 8 步、第二采 4 步 / denoise 0.35）——它们是「凑够步数」的必要条件，
//   归零直接出糊图。故这两个节点【刻意不登记】在 nodeMap 里，从结构上杜绝误下发。
//   同理 1634 facial-realism(0.3) 与 1753 lms(0.3) 是恒挂底味，文戏武戏都保留，
//   同样不登记。
//
// ═══ 像素账：成片尺寸 = size1 线性 ×1.5（面积 ×2.25）═══════════════════════
//   第二采之前有 1733 MinimaxH3LatentUpscaler3D（mode = scale by multiplier，
//   mode.scale = 1.5）。UI 版 videopreview 实证：size1 = 1152×640 → 成片 1728×960。
//   平台默认档 1.5MP 在 9:16 下会落到 size1 = 928×1664，成片 1392×2496 ≈ 3.5MP，
//   已超出竖屏 1080p 标准且渲染更慢。故本引擎默认把像素预算钳到
//   RH_H3CHUNK_MEGAPIXELS_CAP（默认 '1'）：9:16 下 size1 = 736×1312，
//   成片约 1104×1968 ≈ 2.2MP（1080p 档）。
//   设 RH_H3CHUNK_MEGAPIXELS_CAP=1.5 即恢复平台档。
//   这里是【上限钳制】不是无条件覆盖：前端选了更低的档就听前端的，只在选高时压回来。
//   实际下发值可在 server/generated/submits/<taskId>.json 里核对
//   （节点 1645 的 aspect_ratio.size1）。
//
// 【未验证声明】
//   节点号与字段名是按本地 _api.json（48 节点，静态导出）对齐的，未在 RunningHub
//   线上核对过；合法尺寸表按节点包 h3_resolution.py 的 canvas_for() 复刻，同样未在
//   线上逐档实跑。首次运行前请在线上确认：
//     · nodeId 与线上图一致（尤其 1644 / 1645 / 1723 / 1732）；
//     · query 返回的 results[].nodeId 确实带 nodeId 字段（本引擎靠它挑 1732 的高清
//       成片；字段缺失时会回落 results[0] 并打 warn，不会阻断出片）；
//     · 该账号下 MiniMax-ContextIR 节点包、latent upscaler 3d 模型、Astra 等齐全。
//   确认前不要把它设为默认引擎。
// ═══════════════════════════════════════════════════════════════════════════
import { resolveSeed } from './_shared.js'

// ── 云端实例规格（RunningHub 官方取值）──────────────────────────────────────
//   default = 24G 显存 · plus = 48G 显存 · ultra = 84G 显存
// 本图比双采多一步「latent 分块精修」（1739 MiniMaxH3TiledSampler，n_tiles=2），
// 显存压力至少不低于双采；但作者本图已用 SparkAttention + BlockSparseAttention
// 降峰，故默认仍取 default。线上一旦在采样器抛 torch.OutOfMemoryError，
// 设 RH_H3CHUNK_INSTANCE_TYPE=plus（不用改代码）。
const INSTANCE_TYPE = process.env.RH_H3CHUNK_INSTANCE_TYPE || 'default'

// ── 生成像素档（上限钳制，理由见文件头「像素账」）────────────────────────────
const MEGAPIXELS_CAP = Number(process.env.RH_H3CHUNK_MEGAPIXELS_CAP || '1')

// 二采前潜空间上采样的线性倍率（节点 1733 的 mode.scale）。
// 只用于日志里换算「成片约多少 MP」，不参与提交；改图后记得同步这个数字。
const LATENT_UPSCALE = 1.5

// ── 运动放大 LoRA 的按镜型分档（与 V5/双采/文武双全同口径）─────────────────
//   第一采支链：1623 H3_Combat_V2(图内 0.7) → 1624 Motion_Repair_V2(图内 0.5)
//   第二采支链：1756 H3_Combat_V2(图内 0.5) → 1757 Motion_Repair_V2(图内 0.2)
// 文戏把这四处强度全部下发 '0'——双采实证：这类 LoRA 是【乘性放大】（只要非 0 就在
// 放大包括镜头运动在内的一切位移），调小无效，只能归零。
// 武戏默认【不下发】，沿用图内作者档；RH_H3CHUNK_COMBAT_STRENGTH 显式设置时才覆盖。
// ⚠ 归零的只有这四处；turbo（1626/1747）与底味（1634/1753）不在此列，理由见文件头。
const COMBAT_STRENGTH = process.env.RH_H3CHUNK_COMBAT_STRENGTH || ''

// ── 参考图预缩放（节点 1645 short_edge_max，图内 960）──────────────────────
// 这是本平台唯一会改动参考图尺寸的工作流：云端会把短边超过该值的参考图等比缩小、
// 并对齐到 32px（h3_media_io / h3_fant_nodes 的 Splitter.execute：`if short_edge_max > 0`）。
// 平台现有资产实测：角色 2047×1152、场景与道具 1536×1024 —— 全部超过 960，因此每张
// 参考图都会先被降采样一次（2047×1152 → 约 1696×960，线性 -17%）。
// 【这是「资产喂进工作流」这条链上唯一会损失细节的环节】；角色/场景母版/场景九宫格/
// 道具/尾帧本身都原样进入 media_state.picture，不会被丢弃或截断（9 槽上限除外，
// 超限是编译期硬报错，不静默丢）。
// 默认不下发 = 沿用图内 960（作者为控显存所设）。要保留原图设
// RH_H3CHUNK_SHORT_EDGE_MAX=0（0 = 云端不缩放）；代价是参考图 token 与显存上升，
// 24G 实例若因此 OOM 就配 RH_H3CHUNK_INSTANCE_TYPE=plus，别把缩放又加回去。
const SHORT_EDGE_MAX = process.env.RH_H3CHUNK_SHORT_EDGE_MAX

// ── 合法尺寸表（按节点包 h3_resolution.py 的 canvas_for() 复刻，32 对齐）────
// 【为什么必须用表】节点 1645 的 aspect_ratio.size1 / size2 是字符串预设，
// 云端 parse_size() 拿到表外的值会直接抛 ValueError → 任务失败（照扣费）。
// 所以只能从下表里挑，不能按「宽高比 × 像素数」自己算一个数出来。
// 每档 13~14 个值 = 作者 canvas_for() 在 0.2MP ~ 2.2MP 区间枚举的画布。
const SIZES = {
  '1:1': [
    '448×448', '544×544', '640×640', '736×736', '800×800', '864×864', '896×896',
    '960×960', '1024×1024', '1120×1120', '1248×1248', '1376×1376', '1440×1440',
  ],
  '2:3': [
    '384×576', '448×672', '512×768', '576×864', '640×960', '704×1056', '736×1120',
    '800×1216', '832×1248', '928×1408', '1024×1536', '1120×1696', '1184×1792',
  ],
  '3:2': [
    '576×384', '672×448', '768×512', '864×576', '960×640', '1056×704', '1120×736',
    '1216×800', '1248×832', '1408×928', '1536×1024', '1696×1120', '1792×1184',
  ],
  '3:4': [
    '416×544', '480×640', '544×736', '640×864', '704×928', '736×992', '768×1024',
    '832×1120', '864×1152', '896×1184', '960×1280', '1088×1440', '1184×1568', '1248×1664',
  ],
  '4:3': [
    '544×416', '640×480', '736×544', '864×640', '928×704', '992×736', '1024×768',
    '1120×832', '1152×864', '1184×896', '1280×960', '1440×1088', '1568×1184', '1664×1248',
  ],
  '9:16': [
    '352×640', '416×736', '480×864', '544×960', '608×1088', '640×1152', '672×1184',
    '736×1312', '768×1376', '832×1472', '928×1664', '1024×1824', '1088×1920', '736×1280',
  ],
  '16:9': [
    '608×352', '736×416', '864×480', '960×544', '1056×608', '1152×640', '1216×672',
    '1280×736', '1344×768', '1376×768', '1504×832', '1664×928', '1824×1024', '1920×1088',
  ],
  '21:9': [
    '672×288', '832×352', '960×416', '1120×480', '1184×512', '1344×576', '1504×640',
    '1568×672', '1728×736', '1856×800', '2080×896', '2240×960',
  ],
}

// 画布尺寸字符串的乘号必须与图内预设一字不差（UI 默认值形如 "1152×640"）。
const SIZE_SEP = '×'

/** '736×1312' → 965632（像素数）。表内每一项都合法，解析失败属代码错误。 */
function areaOf(size) {
  const [w, h] = String(size).split(SIZE_SEP).map(Number)
  return w * h
}

/**
 * 在指定画幅的合法尺寸表里，挑面积最接近像素预算的一项。
 * @param {string} ratioKey 形如 '9:16'（从 '9:16 (Portrait Widescreen)' 取第一段）
 * @param {number} megapixels 像素预算（百万像素）
 * @returns {string} 形如 '736×1312'，保证命中 SIZES 表
 */
function pickSize(ratioKey, megapixels) {
  let table = SIZES[ratioKey]
  if (!table) {
    // 平台画幅白名单（config.video.v4AspectRatios）与本表应完全对应；
    // 对不上说明有人改了白名单而没改本表——回落 9:16 保出片，但必须留痕。
    console.warn(`[h3chunk] 画幅「${ratioKey}」不在合法尺寸表内（可用：${Object.keys(SIZES).join('、')}），已回落 9:16`)
    table = SIZES['9:16']
  }
  // 预算非法（NaN/0/负数）时回落引擎默认档，只做「防 0」的兜底下限（0.01MP），
  // 绝不抬档：注意不能写成 Math.max(1, …)——平台档位里有 0.5 / 0.75 这类小于 1 的
  // 合法值，那样会被静默抬成 1MP（出片按更大像素跑，多花钱且用户无从察觉），
  // 与 buildValues 里「前端选了更低档就听前端的，只在选高时压回来」直接矛盾。
  const budget = Number(megapixels)
  const target = Math.max(0.01, Number.isFinite(budget) && budget > 0 ? budget : MEGAPIXELS_CAP) * 1e6
  let best = table[0]
  let bestDiff = Infinity
  for (const size of table) {
    // 相对面积差最小 = 最贴近预算的一档（分母固定，等价于绝对差比较）
    const diff = Math.abs(areaOf(size) - target) / target
    if (diff < bestDiff) {
      bestDiff = diff
      best = size
    }
  }
  return best
}

/** 从上传返回的 fileName 里取一个给人看的名字（media_state 的 name 字段仅用于画布回显）。 */
function displayName(file) {
  return String(file || '').split(/[?#]/)[0].split('/').pop() || 'media'
}

/**
 * 组装 media_state（节点 1644 的唯一输入）。
 * 列表式结构：只写真实素材，不补空白占位——不传就没有对应参考。
 * @param {{prompt:string, images:string[], audios:string[], video:string, continuation:boolean}} ctx
 * @returns {string} JSON 数组字符串
 */
function buildMediaState({ prompt, images, audios, video, continuation }) {
  const items = []

  // 提示词：必须走 kind:"string" 项（1744.prompt 被连线占用，见文件头）。
  items.push({ kind: 'string', text: prompt, enabled: true })

  // 参考图：slot = 4 + index 递增。slot ≥ 4 才不会被当成首帧/尾帧（文件头【核心】）。
  // 注意不要写 enabled 字段：UI 版 picture 项本来就没有它，云端按缺省保留处理。
  images.forEach((file, i) => {
    items.push({
      kind: 'picture',
      file,
      name: displayName(file),
      duration: null,
      width: null,
      height: null,
      has_audio: false,
      audio_mode: 'off',
      slot: 4 + i,
    })
  })

  // 音色参考：顺序即 ref_audio_1..3（1744 的三个 ref_audios 输入接 1645 的 17/18/19）。
  audios.forEach((file) => {
    items.push({
      kind: 'audio',
      file,
      name: displayName(file),
      duration: null,
      width: null,
      height: null,
      has_audio: true,
      audio_mode: 'off',
      enabled: true,
    })
  })

  // 参考视频：只有续接镜才写。普通镜一个 video 项都不写（列表式结构不传即无参考），
  // 这样 v4Video 为普通镜上传的黑场占位不会作为条件注入（与 h3yz 的恒传策略相反）。
  if (continuation && video) {
    items.push({
      kind: 'video',
      file: video,
      name: displayName(video),
      duration: null,
      width: null,
      height: null,
      has_audio: false,
      audio_mode: 'paired',
      enabled: true,
    })
  }

  return JSON.stringify(items)
}

export default {
  engine: 'h3chunk',
  workflowKey: 'h3Chunk',

  // 前端出片引擎下拉 / 计费文案（由 GET /api/generate/video/engines 下发）。
  // 币价区间留空 = 前端显示「按所选引擎计费」；跑出真实账单后对账补 coinLow/coinHigh。
  meta: {
    kind: 'general',
    label: '二采高清工作流',
    short: '二采高清',
    desc: '二采高清 · 低采定结构 + 潜空间上采样 + latent 分块精修 · 9 参考图 + 3 音色 + 视频续接（成片约生成尺寸 ×1.5；文戏自动关死打斗/运动修复 LoRA）',
    isDefault: false,
  },

  // 本工作流支持的下发通道（v4Video 据此决定上传/补位/校验哪些素材）。
  //   imageRefs: 9 —— 1645 的 picture 输出共 11 槽，首帧/尾帧固定占 2 个，剩 9 个
  //     ref_image 槽；超过 9 张参考图的镜在上传前硬中止（零费用）。
  //     注意：v4Video 会把 images 补位到 9 个空白图，本引擎只用真实部分
  //     （按 realImageCount 截取），空白补位图绝不进 media_state。
  //     图没有「降级填充」这条路：参考图上传失败 v4Video 直接硬中止出片，
  //     所以图侧不存在音色那样的降级占位例外（音色的例外见 buildValues 注释）。
  //   audioRefs: 3 —— 官方 H3 参考音频上限（≤3 路）。
  //   continuationVideo: true —— 续接镜把上一镜尾部片段写成 media_state 的 video 项；
  //     普通镜【不用】上传的占位视频（列表式结构不写就不传）。
  capabilities: {
    imageRefs: 9,
    audioRefs: 3,
    continuationVideo: true,
  },

  // ── 节点映射：工作流图里的 nodeId → 提交字段名 ─────────────────────────────
  // 规则：只登记「平台提交层一定会给、且与图内语义一致」的键；未登记的提交键
  // 会被 runninghub.js 静默跳过（「改了没反应」的历史根因）。
  // ⚠ 本表的键名【不是】image0/audio0 那套槽位协议：素材与提示词全在 media_state
  //   这一个字段里（见文件头【核心】），不要按别的引擎的写法往这里加 imageN。
  nodeMap: {
    apiVersion: 'v2',
    kind: 'workflow',
    instanceType: INSTANCE_TYPE,

    // 素材 + 提示词唯一入口（1644 MiniMaxH3MediaLoaderFantastic）
    mediaState: { nodeId: '1644', fieldName: 'media_state' },

    // 尺寸/时长（1645 MiniMaxH3ReferenceSplitter），三个字段都要下发：
    //   aspect_ratio         DynamicCombo，值必须形如 '9:16 (Portrait Widescreen)'
    //                        （平台的 config.video.v4AspectRatios 与之一字不差，直接透传）
    //   aspect_ratio.size1   生成画布，必须命中 SIZES 表
    //   aspect_ratio.size2   同样必须合法，但下游【无消费者】——1744 的 width/height
    //                        只接 1645 的 output 23/24（即 size1），output 25/26 悬空。
    //                        给与 size1 相同的值即可（图内默认 1920×1088 也是这么来的）。
    aspectRatio: { nodeId: '1645', fieldName: 'aspect_ratio' },
    aspectSize1: { nodeId: '1645', fieldName: 'aspect_ratio.size1' },
    aspectSize2: { nodeId: '1645', fieldName: 'aspect_ratio.size2' },
    duration: { nodeId: '1645', fieldName: 'duration' },

    seed: { nodeId: '1723', fieldName: 'noise_seed' },   // RandomNoise

    // ── 运动放大 LoRA 强度（按镜型分档下发，设计见文件头）──
    combatLowA: { nodeId: '1623', fieldName: 'strength_model' },   // 第一采 H3_Combat_V2（图内 0.7）
    motionLow: { nodeId: '1624', fieldName: 'strength_model' },    // 第一采 Motion_Repair_V2（图内 0.5）
    combatHighA: { nodeId: '1756', fieldName: 'strength_model' },  // 第二采 H3_Combat_V2（图内 0.5）
    motionHigh: { nodeId: '1757', fieldName: 'strength_model' },   // 第二采 Motion_Repair_V2（图内 0.2）

    // 成片挑节点：图里 1712（第一采低采，1152×640）与 1732（二采高清）都
    // save_output=true，云端 results 会有两条。runninghub.js 见本字段就按
    // nodeId 精确挑选，找不到回落 results[0] 并 warn。
    outputNodeId: '1732',

    // 仍登记但平台当前不下发的可调项（本文件 buildValues 里不塞值 → 一定不提交）。
    // 需要手工调档时在 buildValues() 里接管即可。
    shortEdgeMax: { nodeId: '1645', fieldName: 'short_edge_max' }, // 图内 960
    alignTo: { nodeId: '1645', fieldName: 'align_to' },            // 图内 32

    // ── 刻意【不】登记的键，删掉注释前请先读理由 ────────────────────────────
    // turboLora 系（1626 lightx2v_turbo_4step 1.0 / 1747 lightx2v_hybrid-4to8step 0.8）：
    //   它们是 4/8 步蒸馏采样计划的组成部分（第一采 8 步、第二采 4 步 / denoise 0.35），
    //   归零直接出糊图。双采「turbo 归零」的结论不适用于本图。不登记 = 从结构上发不出去。
    // 底味 LoRA（1634 facial-realism 0.3 / 1753 lms 0.3）：恒挂底味，文戏武戏都保留，不下发。
    // steps / denoise / sampler / scheduler（1646 / 1721 / 1731 / 1739 / 1758）：
    //   作者配好的蒸馏采样计划，平台不改（h3v4 已实证「本地 JSON 值 ≠ 云端运行值」，
    //   盲下传等于把未经考证的数字盖到作者调过的图上）。
    // prompt：本图提示词走 media_state 的 kind:"string" 项，节点 1744 的 prompt 输入
    //   被连线 ["1729",0] 占用，下发 widget 值无效（见文件头）。
    // unetName / clipName / videoVaeName：本图模型与 V5 不同名
    //   （int8 权重 + 独立 audio vae），沿用 V5 的 env 覆盖值会把节点加载打炸。
    // megapixels：本图没有 megapixels 旋钮，像素由 aspect_ratio.size1 直接指定。
    // refImageSize：1744 的 ref_image_size 已是 'max'（身份准），无需下发。
  },

  /**
   * 组装提交参数（本工作流的业务逻辑：像素档 → 尺寸档 → media_state → LoRA 分档）。
   * @param {{params:object,
   *          normalized:{aspectRatio:string,megapixels:string,duration:number},
   *          uploaded:{images:string[],audios:string[],video:string},
   *          continuation:boolean,
   *          realImageCount:number, realAudioCount:number}} ctx
   *   uploaded.images / uploaded.audios 是【补位后】的数组（v4Video 补齐到能力上限），
   *   本引擎只取前 realImageCount / realAudioCount 个——media_state 是列表式结构，
   *   补齐用的空白图/静音占位塞进去就是真实的错误参考。
   *   ⚠ 唯一例外：音色【上传失败降级】出的静音占位会被计入 realAudioCount 并写进
   *   media_state（保住 <Audio N> 位置对齐，取舍理由见下方「只取真实素材」注释）。
   * @returns {object} values —— 键名须与上面 nodeMap 对应，未登记的键不会下发
   */
  buildValues({ params = {}, normalized, uploaded, continuation = false, realImageCount, realAudioCount }) {
    // ── 1. 像素预算（钳制，理由见文件头「像素账」）──
    const platformMp = Number(normalized.megapixels) || MEGAPIXELS_CAP
    const mp = Math.min(platformMp, MEGAPIXELS_CAP)
    // 钳制发生时留痕：这是唯一能确认「实际下发的是哪一档」的可观测点
    // （另可查 server/generated/submits/<taskId>.json 里节点 1645 的 aspect_ratio.size1）。
    if (platformMp > MEGAPIXELS_CAP) {
      console.log(`[h3chunk] 像素档钳制 ${platformMp}MP → ${mp}MP（本图二采前 1.5× 潜空间上采样，成片约 ${(mp * LATENT_UPSCALE ** 2).toFixed(1)}MP）`)
    }

    // ── 2. 尺寸档：合法表里挑最接近预算的一档（表外值会让云端 parse_size 抛错）──
    // '9:16 (Portrait Widescreen)' → '9:16'
    const ratioKey = String(normalized.aspectRatio || '').split(' ')[0]
    const size = pickSize(ratioKey, mp)

    // ── 3. 只取真实素材：补齐用的空白/静音占位不进 media_state ──
    // 口径说明（2026-11 QA 实测复现，勿按直觉改）：
    //   · v4Video 会把 images/audios 【补齐到能力上限】，补出来的空白图与静音 WAV
    //     绝不能进 media_state —— 那是平台为槽位协议造的填充物，写进列表式结构就是
    //     真实的错误参考（图会直接毁掉角色一致性）。realImageCount/realAudioCount
    //     正是为此透传的，slice 到这里就丢掉全部填充物。
    //   · 但有一个【例外】必须知道：某个音色【上传失败】时 v4Video 会把该槽
    //     降级为静音占位（degradedAudioSlots）并 push 进 uploaded.audios，
    //     而 realAudioCount 按「入参引用数」计，仍包含这个降级槽 → 那个静音文件
    //     会作为 audio 项写进 media_state。
    //     这是【有意的口径选择】：本图 ref_audio_1..3 按 items 顺序分派，剔除中间一项
    //     会让后续音色整体前移，与提示词里按位生成的 <Audio N> 声明错位——「一个静音
    //     参考」远小于「音色错配」的损失。要改成剔除需 v4Video 把降级集合也透传。
    const allImages = Array.isArray(uploaded?.images) ? uploaded.images : []
    const allAudios = Array.isArray(uploaded?.audios) ? uploaded.audios : []
    // 未传 realImageCount 时（不该发生，v4Video 必传）按全长处理，并留痕以便定位。
    const imageCount = Math.min(
      realImageCount == null ? allImages.length : Math.max(0, Number(realImageCount) || 0),
      allImages.length,
    )
    const audioCount = Math.min(
      realAudioCount == null ? allAudios.length : Math.max(0, Number(realAudioCount) || 0),
      allAudios.length,
    )
    if (realImageCount == null || realAudioCount == null) {
      console.warn(`[h3chunk] buildValues 缺少 realImageCount/realAudioCount（收到 ${realImageCount}/${realAudioCount}），已按上传数组全长兜底`)
    }
    const images = allImages.slice(0, imageCount).filter(Boolean)
    const audios = allAudios.slice(0, audioCount).filter(Boolean)
    // 图槽上限 9 是硬约束（1645 只剩 9 个 ref_image 槽）：v4Video 已在上传前拦下超限，
    // 这里再收一次口，避免别处直接调用 buildValues 时写出 slot 13+ 的越界项。
    if (images.length > 9) {
      console.warn(`[h3chunk] 参考图 ${images.length} 张超过 9 槽上限，已截到 9 张（调用方本应提前拦截）`)
      images.length = 9
    }

    const prompt = String(params.prompt || '').trim()

    const values = {
      mediaState: buildMediaState({ prompt, images, audios, video: uploaded?.video || '', continuation }),
      aspectRatio: normalized.aspectRatio,
      aspectSize1: size,
      // size2 下游无消费者（1744 只接 1645 的 size1），给同值即可；但不传会让
      // parse_size 拿到空值，故必须一起下发。
      aspectSize2: size,
      duration: String(normalized.duration),
      seed: resolveSeed(params.seed),
    }

    // 参考图预缩放：只有显式设置才下发（默认沿用图内 960，理由见文件头 SHORT_EDGE_MAX）。
    // 设 0 即关闭云端缩放、按原图喂入——本工作流唯一的资产细节损耗点就收在这里。
    if (SHORT_EDGE_MAX != null && String(SHORT_EDGE_MAX).trim() !== '') {
      values.shortEdgeMax = String(SHORT_EDGE_MAX).trim()
    }

    // ── 4. 运动放大 LoRA 分档（口径与 V5/双采/文武双全一致）──
    //   文戏 → 四处强度全部归 0（乘性放大，非 0 即冲，调小无效）；
    //   武戏 → 默认不下发（沿用图内作者档 0.7/0.5/0.5/0.2），env 显式设置才覆盖。
    // turbo 与底味 LoRA 不在此列：它们不归零（理由见文件头），也没登记在 nodeMap。
    if (params.isCombat === true) {
      if (COMBAT_STRENGTH) {
        values.combatLowA = String(COMBAT_STRENGTH)
        values.motionLow = String(COMBAT_STRENGTH)
        values.combatHighA = String(COMBAT_STRENGTH)
        values.motionHigh = String(COMBAT_STRENGTH)
      }
    } else {
      values.combatLowA = '0'
      values.motionLow = '0'
      values.combatHighA = '0'
      values.motionHigh = '0'
    }

    // 一行可观测摘要：media_state 是一整坨 JSON，出问题时光看 submits 归档不易读。
    // 张数/prompt 字符数/尺寸/是否续接，正好覆盖排查时最常问的几件事。
    const [sizeW, sizeH] = size.split(SIZE_SEP).map(Number)
    console.log(
      `[h3chunk] media_state: ${images.length} 图 + ${audios.length} 音色 + ${continuation && uploaded?.video ? 1 : 0} 视频`
        + ` · 提示词 ${prompt.length} 字 · 生成 ${size} → 成片约 ${Math.round(sizeW * LATENT_UPSCALE)}×${Math.round(sizeH * LATENT_UPSCALE)}`
        + ` · ${normalized.duration}s · ${params.isCombat === true ? '武戏（LoRA 图内档）' : '文戏（LoRA 归零）'}`,
    )

    return values
  },
}
