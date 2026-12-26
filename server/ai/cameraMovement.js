// 运镜「方向」口径的单一事实源。
// 规则快照 storyboard-rules §五的运镜枚举里，有几个词本身不带方向（摇镜、缓慢推拉、横移、竖移、
// 俯仰、升降），而出片引擎的运镜语法必须带方向（左摇/右摇、推/拉……）。此前两个口径没有对齐：
// 计划层照枚举写「摇镜」，出片翻译只能按惯例取一个默认方向，分镜设计的与成片拍的可能不是同一回事。
// 本表两处共用：计划层提示词（要求写明方向）、量化提醒（查出没写方向的镜）。
// 增删不带方向的运镜词只改这张表。

// 不带方向的运镜词 → 计划层应写成的带方向写法
export const CAMERA_MOVEMENT_DIRECTION_FORMS = Object.freeze({
  '摇镜': '左摇/右摇',
  '缓慢推拉': '缓慢推镜/缓慢拉镜',
  '横移': '左移/右移',
  '竖移': '升镜/降镜',
  '升降': '升镜/降镜',
  '俯仰': '摇上/摇下',
})

// 提示词里给模型的写法说明（如「摇镜」写 左摇/右摇；…）
export const cameraMovementDirectionText = () =>
  Object.entries(CAMERA_MOVEMENT_DIRECTION_FORMS).map(([from, to]) => `「${from}」写 ${to}`).join('；')

// 同样不带方向的常见同义写法 → 归到上表哪个词。只用于查出没写方向的镜；提示词仍只教标准词。
const DIRECTIONLESS_ALIASES = Object.freeze({
  '横摇': '摇镜', '摇镜头': '摇镜', '微摇': '摇镜', '缓慢摇镜': '摇镜', '缓摇': '摇镜', '急摇': '摇镜', '快甩': '摇镜', '大范围摇': '摇镜',
  '平移': '横移', '移镜': '横移',
  '升降镜头': '升降',
})

// 运镜值里没写方向的词，返回它们归属的上表标准词。复合运镜按「+」拆开逐段判；只认整段等于
// 上表键或别名表的写法，不做子串推断（「缓慢推近」「左摇」这类已带方向或本就不在表内的写法不报）。
export function directionlessCameraMovements(raw) {
  const out = []
  for (const part of String(raw || '').split(/[+＋]/).map((s) => s.trim())) {
    if (!part) continue
    const word = Object.hasOwn(CAMERA_MOVEMENT_DIRECTION_FORMS, part) ? part : DIRECTIONLESS_ALIASES[part]
    if (word && !out.includes(word)) out.push(word)
  }
  return out
}

// 机位不动的运镜写法（以此开头的整段）。构图栏写的是「这一镜要优先看清什么、如何避免遮挡」；
// 只有机位会移动的镜头才把这句话写进英文出片稿——运动过程中「看清什么、不被遮挡」才需要单独交代，
// 固定机位的画面已由画面描述与开场状态定死。增删不动的运镜词只改这张表。
const STATIC_CAMERA_MOVEMENT_RE = /^(固定|静止|不动|焦点转换)/

// 本镜机位是否移动。复合运镜按主运镜段（「+」前第一段）判定，与 translateCameraMovement 取主段的口径一致。
export function cameraMovesFraming(raw) {
  const primary = String(raw || '').split(/[+＋]/).map((s) => s.trim()).filter(Boolean)[0] || ''
  if (!primary) return false
  return !STATIC_CAMERA_MOVEMENT_RE.test(primary)
}
