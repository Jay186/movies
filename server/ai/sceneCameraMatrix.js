// 九宫格标准摄影机矩阵（数据化 · 来源 sd-asset-engine/references/scene-grid-template.md §二）
// 用途：场景分析 LLM 为每场从标准机位名中选型（camera_slot），组图/出图提示词消费标准机位语言。
// 纪律：机位名与说明是方法论标准数据，逐字取自模板；LLM 只做选型，代码不做关键词推断（AGENTS.md §4）。
export const SCENE_CAMERA_MATRICES = [
  {
    spaceType: '室外独立建筑（府邸/宫殿/楼阁/民居外观）',
    slots: [
      { name: '正面全景', note: '人眼高度主视角，完整展示建筑整体形态' },
      { name: '正面近景', note: '镜头靠近主体，重点展示入口、中轴线与建筑细节' },
      { name: '侧面全景', note: '展示建筑侧向体量关系，表现整体轮廓与空间纵深' },
      { name: '侧面近景', note: '补充建筑侧向细节，展示立面设计与结构层级' },
      { name: '背面全景', note: '反向机位，完整展示建筑背面结构与布局' },
      { name: '背面近景', note: '重点展示背部建筑细节，表现隐藏空间与装饰系统' },
      { name: '俯视全景', note: '高空鸟瞰视角，展示整体规划布局与空间组织' },
      { name: '俯视近景', note: '聚焦主体建筑群，展示屋顶结构与空间细节' },
      { name: '环境交代景', note: '远景氛围或局部空镜，补充场景叙事' },
    ],
  },
  {
    spaceType: '室内半封闭空间（房间/牢房/山洞/船舱/车厢/廊道）',
    slots: [
      { name: '进门视角', note: '人眼高度从门/入口向内看，交代整体空间与第一印象' },
      { name: '主活动区全景', note: '空间内面积最大、事件最密的区域，交代核心陈设关系' },
      { name: '窗侧光位', note: '靠窗一侧，交代自然光源落点与窗边陈设' },
      { name: '门框反打', note: '从空间内部回看入口，交代出入口位置与纵深' },
      { name: '俯视平面', note: '高位俯拍，交代家具布局、动线与地面关系' },
      { name: '对角长焦压缩', note: '从一角向对角长焦压缩，交代纵深与空间层次' },
      { name: '陈设特写', note: '标志性家具/器物特写（带材质与使用状态）' },
      { name: '墙侧细节', note: '墙面/挂饰/破损/痕迹，交代年代感与空间状态' },
      { name: '窗外或顶光空镜', note: '窗景或顶部结构，交代时令与空间的封闭/通透感' },
    ],
  },
  {
    spaceType: '自然场地/街巷/山路/树林/战场（无固定建筑主体）',
    slots: [
      { name: '入口全景', note: '从进入方向看，交代场地边界与主地貌' },
      { name: '主场地全景', note: '事件核心发生区，交代地面材质与核心标志物' },
      { name: '反向全场', note: '从场地另一头回望，交代反向的空间关系' },
      { name: '侧向全景', note: '沿地形走向，交代纵深与高差关系' },
      { name: '低位贴地视角', note: '贴近地面/草丛，交代地面细节与动作落点' },
      { name: '高位俯瞰', note: '树冠/坡顶/崖上俯视，交代整体地形拓扑' },
      { name: '地貌细节', note: '标志物特写（巨石/断碑/枯树/车辙，带尺度参照）' },
      { name: '通道或窄口', note: '隘口/巷口/桥面，交代唯一动线与卡点' },
      { name: '天际与环境空镜', note: '山势/街景/天光，交代时段与整体氛围' },
    ],
  },
]

// 全部合法机位名（校验用）：LLM 输出不在表内一律作废回空，消费端按无机位兜底
export const CAMERA_SLOT_NAMES = new Set(
  SCENE_CAMERA_MATRICES.flatMap((m) => m.slots.map((s) => s.name))
)

export function cameraNote(name) {
  const n = String(name || '').trim()
  for (const m of SCENE_CAMERA_MATRICES) {
    const hit = m.slots.find((s) => s.name === n)
    if (hit) return hit.note
  }
  return ''
}

// 分析提示词用的候选清单文本（含说明，LLM 据此选型）
export function cameraMatrixPromptText() {
  return SCENE_CAMERA_MATRICES
    .map((m) => `  ▸ ${m.spaceType}：${m.slots.map((s) => `${s.name}（${s.note}）`).join('｜')}`)
    .join('\n')
}
