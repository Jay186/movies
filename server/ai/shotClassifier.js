
import { hasDialogue } from './dialogue.js'

// 环境要素词（天气/雾，源自已下线的 continuityGuard 词表内联保留）：区分"环境灾害戏"与"角色打斗戏"，题材中立
const ENV_WORDS = [
  '雪', '积雪', '大雪', '暴雪', '雪粒', '雪片', '飞雪',
  '雨', '暴雨', '细雨', '大雨', '雨幕', '雨点',
  '水汽', '风', '大风', '狂风', '寒风', '风声', '风里', '背风', '迎风',
  '寒气', '凛冽', '刺骨', '湿冷', '潮湿', '干燥',
  '冰', '冰层', '结冰', '薄冰', '浮冰', '积水', '尘土', '沙',
  '浓雾', '大雾', '薄雾', '晨雾', '雾气', '白雾', '雨雾', '雾霾', '瘴气', '阴霾',
  '雾里', '雾中', '雾气弥漫', '雾散', '起雾', '烟尘', '水汽弥漫', '白茫茫',
]

const COMBAT_WORDS = [
  '打斗', '缠斗', '扭打', '对打', '交手', '出手', '还手',
  '扑向', '猛扑', '扑倒', '扑咬', '咬', '撕', '抡', '挥拳', '出拳', '真拳', '拳',
  '攻击', '反击', '击中', '击倒', '击退', '闪避', '格挡', '挣脱', '锁喉',
  '压制', '碾压', '追击', '滑铲', '猛冲', '撞向', '撞上',
  '掀翻', '卷翻', '砸进', '硬碰硬',
  '狂暴', '暴走', '狂化', '变身', '暴涨', '巨兽', '庞然',
  // 对阵/武打通用（2026-10-16 补：玄幻与写实场次的对抗信号词，防"低密度动词场"漏判）
  '对轰', '斗法', '对决', '过招', '厮杀', '激战', '交战', '苦战', '恶斗', '搏斗', '搏击', '肉搏',
  '拔剑', '拔刀', '挥剑', '挥刀', '出剑', '亮剑', '出招', '接招', '迎击', '截击',
  '突袭', '偷袭', '袭击', '围杀', '追杀', '围殴', '群殴', '斗殴', '砍杀', '劈砍', '劈斩', '斩击', '刺击',
  '剑阵', '法阵', '术法', '施法', '催动',
  '扫踢', '鞭腿', '回旋踢', '飞踢', '低扫', '重拳', '勾拳', '摆拳', '直拳', '鞭拳', '肘击',
  '铁山靠', '擒拿', '锁技', '裸绞', '十字固',
]

const PHYSICS_WORDS = [
  '打', '冲', '卷', '撞', '砸', '甩', '甩飞', '掀', '拍', '碎', '裂', '崩', '轰', '爆', '坠', '摔',
  '怒吼', '咆哮', '冲击', '飞溅', '翻滚', '逼近',
  // 受力位移（2026-10-16 补）
  '震飞', '震退', '击飞', '撞飞', '掀飞', '倒飞', '踉跄',
]

const SLICE_WORDS = [
  '说', '道', '聊', '笑', '望', '坐', '走', '看', '对视', '点头', '招手', '夕阳', '黄昏',
  '沉默', '安静', '静', '回忆', '低声', '轻声', '聊天', '讲故事', '安慰', '拥抱', '牵手',
  '凝视', '眺望', '并肩', '探出', '探头', '晒太阳', '发呆', '呆住', '茫然', '愣',
]

function scoreShotCombat(shot = {}) {
  const text = [shot.description, shot.actionNote || shot.action_note, shot.soundEffects || shot.sound_effects].filter(Boolean).join(' ')

  let score = 0
  const hitCombat = COMBAT_WORDS.filter((w) => text.includes(w))
  const hitPhysics = PHYSICS_WORDS.filter((w) => text.includes(w))
  const hitEnv = ENV_WORDS.filter((w) => text.includes(w))
  const hitSlice = SLICE_WORDS.filter((w) => text.includes(w))
  score += hitCombat.length * 2
  score += hitPhysics.length
  score -= hitEnv.length
  score -= hitSlice.length

  const hasDlg = hasDialogue(shot.dialogue)
  score += hasDlg ? -1 : 1

  return { score, hitCombat, hitPhysics, hitEnv, hitSlice, hasDlg }
}

export function classifyShotCombat(shot = {}) {
  return scoreShotCombat(shot).score >= 3
}

// 场景级打斗预判（供分镜生成前置判定：整场文本含显著对抗信号时注入打戏规则）。
// 口径比逐镜判定保守——要求 ≥2 个显性对抗词，或总分 ≥6，避免"打扰/打开"类单字误触发。
export function sceneHasCombat(text = '') {
  const t = String(text || '')
  if (!t) return false
  const { score, hitCombat } = scoreShotCombat({ description: t })
  return hitCombat.length >= 2 || score >= 6
}

// 打戏题材路由（R3 玄幻 / R1 写实）：只在已判定含打斗的场次上二次分流，
// 决定注入哪个专档（xuanhuan → combat-xuanhuan-rules / real → combat-real-rules / '' → 通用 combat-rules）。
// 启发式词表 + 项目画风提示双信号；分不清时回落通用档（保底）。
const XUANHUAN_STYLE_WORDS = [
  '仙', '修', '宗', '剑', '法', '灵', '神', '魔', '妖', '阵', '符', '丹', '玄', '幻', '道',
  '掌门', '弟子', '长老', '飞升', '剑气', '法术', '法宝', '灵力', '神识', '元婴', '金丹', '化神',
  '术法', '法阵', '法相', '渡劫', '灵气', '真气', '妖兽', '修仙', '修真', '仙侠', '神魔',
]
const REAL_STYLE_WORDS = [
  '拳', '格斗', '搏击', '警', '枪', '特工', '杀手', '街头', '巷', '追车', '保镖', '拳击',
  '摔跤', '柔术', '匕首', '刺刀', '擂台', '散打', '泰拳', '擒拿', '侦探', '押解', '扒手',
]

export function sceneCombatStyle(text = '', style = '') {
  if (!sceneHasCombat(text)) return ''
  const t = String(text || '')
  const s = String(style || '')
  const xu = XUANHUAN_STYLE_WORDS.filter((w) => t.includes(w)).length
  const re = REAL_STYLE_WORDS.filter((w) => t.includes(w)).length
  const xuScore = xu + (/玄幻|仙侠|修仙|修真|国漫|水墨|二次元|仙/.test(s) ? 2 : 0)
  const reScore = re + (/写实|真人|现实|现代|都市|警/.test(s) ? 2 : 0)
  if (xuScore >= 2 && xuScore >= reScore) return 'xuanhuan'
  if (reScore >= 2 && reScore > xuScore) return 'real'
  return ''
}

