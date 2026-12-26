// 编辑选项只呈现用户声明的部位；未知标识原样保留，不用于从文本推断身体结构。
export const CHARACTER_PART_LABELS = Object.freeze({
  back_of_head: '后脑', head_top: '头顶', head: '头部', head_side: '头侧', face: '脸部', shoulder: '肩', arm: '手臂', hand: '手', right_hand: '右手', right_forearm: '右前臂', torso: '躯干', back: '背部', lower_back: '腰背', leg: '腿', foot: '脚', ear: '耳', tail: '尾部',
})
const labelsForExisting = Object.freeze({ ears: '耳', hands: '手', arms: '手臂', shoulders: '肩', feet: '脚', legs: '腿' })
export function characterPartOptions(parts = []) {
  return { ...CHARACTER_PART_LABELS, ...Object.fromEntries(parts.filter((part) => !(part in CHARACTER_PART_LABELS)).map((part) => [part, labelsForExisting[part] ? `${labelsForExisting[part]}（原标识 ${part}）` : part])) }
}
