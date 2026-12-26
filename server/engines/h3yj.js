// ═══════════════════════════════════════════════════════════════════════════
// 出片工作流：终极篇-文武双全（h3yj / 工作流键 h3Yj）
// ───────────────────────────────────────────────────────────────────────────
// 【来源】RunningHub 公开 API「YZ金鱼-MiniMax H3 终极篇-文武双全」，公开工作流 ID
//   2109907990638850050（api-detail 页「接口」一行；任何账号的 Key 都可直接调用）。
//   节点结构取自作者导出的 api.json（38 节点，2026-12-08 逐节点核对）。
//
// 【与 h3yz（文武双全）的差别】
//   1. 节点结构已对齐（2026-12-26 用户导出的 api.json 逐节点核对）：265 的 ref_image_0..8 九个槽齐全
//      （图像1..6 = LoadImage 51/49/50/43/19/23；图像7/8/9 = LoadImage 199/200/201，经 SetNode 202/203/204
//      → GetNode 桥接 ref_image_6/7/8），图内作者备注「参考图像最多只能接入 9 张图像」。因此 imageRefs=9。
//      旧注释「图里没有 199/200/201，所以 imageRefs=6」已过期；2026-12-08 实测「提交带 nodeId=199 被云端拒绝
//      （NODE_INFO_MISMATCH，未建任务）」是当时图里还没有这组节点。
//   2. 图里已有武打 LoRA 组（342/344/345）与速度滑块（366），但本引擎不登记这些键、buildValues 也不下发——
//      沿用图内默认值，文戏武戏都只有图内两条底味 LoRA（53 dmad 0.75 / 400 MysticXXX 0.4）。
//
// 【连线核对（节点 265 MiniMaxH3ReferenceToVideo）】
//   prompt=263.text；ref_image_0..5 = 51/49/50/43/19/23（槽位顺序≠节点号顺序）；
//   ref_image_6..8 = 199/200/201；ref_audio_0..2 = 48/14/15；ref_video_0 = 27（恒连无旁路，普通镜由 v4Video 传
//   1 秒黑场占位）；length 由 259（秒）经 250 公式换算；画幅/像素 = 252；
//   seed = 397；输出节点 364。
// ═══════════════════════════════════════════════════════════════════════════
import { assignSlots, resolveSeed } from './_shared.js'

export default {
  engine: 'h3yj',
  workflowKey: 'h3Yj',

  meta: {
    kind: 'general',
    label: '终极篇-文武双全',
    short: '终极篇',
    desc: 'YZ金鱼 MiniMax H3 终极篇-文武双全（公开版）· 9 参考图 + 3 音色 + 视频参考（武打 LoRA 组沿用图内默认，不下发）',
    isDefault: false,
  },

  capabilities: {
    imageRefs: 9,
    audioRefs: 3,
    continuationVideo: true,
  },

  nodeMap: {
    apiVersion: 'v2',
    kind: 'workflow',
    instanceType: 'default',

    prompt: { nodeId: '263', fieldName: 'text' },
    image0: { nodeId: '51', fieldName: 'image' },
    image1: { nodeId: '49', fieldName: 'image' },
    image2: { nodeId: '50', fieldName: 'image' },
    image3: { nodeId: '43', fieldName: 'image' },
    image4: { nodeId: '19', fieldName: 'image' },
    image5: { nodeId: '23', fieldName: 'image' },
    // 图像7/8/9：经 SetNode(202/203/204)→GetNode 变量桥接 265 的 ref_image_6/7/8，
    // 提交时直接下发 LoadImage 的 image widget，桥链原样传递（与 h3yz 同口径）。
    image6: { nodeId: '199', fieldName: 'image' },
    image7: { nodeId: '200', fieldName: 'image' },
    image8: { nodeId: '201', fieldName: 'image' },
    audio0: { nodeId: '48', fieldName: 'audio' },
    audio1: { nodeId: '14', fieldName: 'audio' },
    audio2: { nodeId: '15', fieldName: 'audio' },
    video: { nodeId: '27', fieldName: 'video' },
    duration: { nodeId: '259', fieldName: 'value' },
    aspectRatio: { nodeId: '252', fieldName: 'aspect_ratio' },
    megapixels: { nodeId: '252', fieldName: 'megapixels' },
    seed: { nodeId: '397', fieldName: 'seed' },
    refImageSize: { nodeId: '265', fieldName: 'ref_image_size' },
  },

  buildValues({ params = {}, normalized, uploaded }) {
    const values = {
      prompt: String(params.prompt || '').trim(),
      aspectRatio: normalized.aspectRatio,
      // 图内 ResolutionSelector 为 1MP，平台按 1 下发保持一致。
      megapixels: '1',
      duration: String(normalized.duration),
      seed: resolveSeed(params.seed),
    }
    // 字符串枚举（match/max）：只传 max，match 不下发沿用图内默认。
    if (params.refImageSize === 'max') values.refImageSize = 'max'
    assignSlots(values, { images: uploaded.images, audios: uploaded.audios, video: uploaded.video })
    return values
  },
}
