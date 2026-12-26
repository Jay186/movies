// 引擎包共用小工具。
// 文件名以 `_` 开头 —— server/engines/index.js 的发现器会跳过它，不会当成一个引擎。
//
// 这里只放「多个工作流写法完全一样」的机械动作；任何工作流专属的判断都写回各自的
// 引擎文件里，避免出现「改一个工作流要看几个文件」的情况。

/**
 * 把上传好的素材按槽位写进提交参数。
 * 槽位键名是平台与工作流的契约：image0..imageN-1 / audio0..audioN-1 / video。
 * 传进来的数组长度按引擎声明的能力裁剪（由 v4Video 负责补位/截断）。
 */
export function assignSlots(values, { images = [], audios = [], video = '' } = {}) {
  images.forEach((name, i) => {
    if (name) values[`image${i}`] = name
  })
  audios.forEach((name, i) => {
    if (name) values[`audio${i}`] = name
  })
  if (video) values.video = video
  return values
}

/**
 * seed 策略（2026-10-30 用户拍板）：未指定时平台随机下发。
 * 云图默认 seed 固定（如 V5 的 666 + fixed），此前「未指定就不下发」等于所有出片
 * 共用同一种子——同参数「重新生成」会出同一条片。
 * 随机 seed 随 nodeInfoList 归档（generated/submits/<taskId>.json），事后仍可复现；
 * 需要严格复现时由调用方显式传 seed。
 */
export function resolveSeed(seed) {
  return String(seed != null ? seed : Math.floor(Math.random() * 2 ** 32))
}
