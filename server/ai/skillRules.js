import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { config } from '../config.js'

// Skill 规则加载器（默认 manju-laoli 快照 = 分镜/资产生成的规则唯一事实源；目录由 config.skill.rulesPath 指定）
// 设计原则：
//   - 快照制：工程内 server/ai/rules/<skill>/ 存已验证的规则快照 + manifest.json（版本 + sha256）。
//     部署自包含——服务器不装 Skill 也能跑；规则不再随外部 Skill 目录隐式漂移。
//   - 缺失即硬失败 / 指纹不符即硬失败：宁可启动或生成时报错，不静默退回旧规则
//     （静默退回 = 规则双源打架，跨集风格不一致且无法追溯）。
//   - 进程内缓存：规则文件启动后不变，读一次常驻。
//   - 本地试新版：SKILL_RULES_PATH 指向无 manifest 的目录时自动跳过指纹校验。

const REF_FILES = Object.freeze({
  storyboard: 'storyboard-rules.md',               // 模块B 分镜导演全量细则
  visualQuality: 'visual-quality.md',              // 视觉质感总纲（共用）
  asset: 'asset-rules.md',                         // 模块A 资产提取全量细则
  episodeStructure: 'episode-structure-rules.md',  // 剧集结构方法论（剧本层：节拍/场次映射/可拍性/改编）
  dialogue: 'dialogue-rules.md',                   // 台词规则（称呼系统/口语化/七维诊断/语速自检；剧本生成与重写注入）
  decision: 'decision-rules.md',                   // 决策层（镜头选型依据：E01~E15 情境映射/情绪锚点表/构图雷区；分镜生成注入）
  combat: 'combat-rules.md',                       // 打戏方法论 · 通用档（分镜生成按戏种条件注入）
  combatXuanhuan: 'combat-xuanhuan-rules.md',      // 打戏专档 · R3 玄幻（按题材路由时替代通用档注入）
  combatReal: 'combat-real-rules.md',            // 打戏专档 · R1 写实（按题材路由时替代通用档注入）
  blocking: 'blocking-rules.md',                 // 场面调度与站位决策层（★先于逐镜分镜：坐标系/人物初始位/节拍闭环/道具账）
  acting: 'acting-rules.md',                     // 表演指导层（行为与动机：五支柱/身体四参/角色表演档案/镜级表演行）
})

// 供 bootCheck 展示规则份数等元信息（只读）
export function skillRuleFileCount() {
  return Object.keys(REF_FILES).length
}

const MANIFEST_FILE = 'manifest.json'

let cache = null

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

// 快照目录带 manifest → 校验指纹；外部覆盖（SKILL_RULES_PATH）无 manifest → 返回 null 跳过校验
function loadManifest(rulesPath) {
  const p = path.join(rulesPath, MANIFEST_FILE)
  if (!fs.existsSync(p)) return null
  try {
    return JSON.parse(fs.readFileSync(p, 'utf-8'))
  } catch (e) {
    throw new Error(`[skillRules] manifest.json 解析失败：${p} —— ${e.message}`)
  }
}

function readRef(name, fileName, manifest) {
  const filePath = path.join(config.skill.rulesPath, fileName)
  if (!fs.existsSync(filePath)) {
    throw new Error(
      `[skillRules] 找不到 Skill 规则文件：${filePath}\n` +
      '分镜/资产生成依赖 Skill 规则快照（唯一事实源），缺失时不会退回旧规则。\n' +
      '修复：确认快照目录（默认 server/ai/rules/manju-laoli/）完整，或用 SKILL_RULES_PATH 指向规则目录。'
    )
  }
  const buf = fs.readFileSync(filePath)
  const expected = manifest?.files?.[fileName]?.sha256
  if (manifest && typeof manifest === 'object' && manifest.files && !expected) {
    // 无条件不变式（2026-11-18 治洞）：manifest 在场但缺该文件的指纹条目时必须硬失败，
    // 而不是静默放行——「新增规则文件没跑 rehash / manifest 被部分编辑损坏」会让该文件
    // 完全跳过校验且 bootCheck 假绿。manifest 整体缺失（SKILL_RULES_PATH 指向无 manifest
    // 目录的本地试新版通道）仍按既有约定放行。
    throw new Error(
      `[skillRules] manifest 缺少指纹条目：${fileName}\n` +
      '规则快照校验必须全覆盖——请在 manifest.json 补记该文件的 sha256（重跑 sync-from-skill.mjs），不得静默放行。'
    )
  }
  if (expected) {
    const actual = sha256(buf)
    if (actual !== expected) {
      throw new Error(
        `[skillRules] 规则文件指纹不符：${fileName}\n` +
        `  manifest 记录：${expected}\n  实际文件    ：${actual}\n` +
        '文件被改动但未同步 manifest——请重跑 server/ai/rules/sync-from-skill.mjs，' +
        '或确认这是有意改动后同步更新 manifest。'
      )
    }
  }
  return buf.toString('utf-8')
}

export function loadSkillRules() {
  if (cache) return cache
  const manifest = loadManifest(config.skill.rulesPath)
  const rules = {
    version: manifest?.version || '',
    syncedAt: manifest?.syncedAt || '',
  }
  for (const [key, fileName] of Object.entries(REF_FILES)) {
    rules[key] = readRef(key, fileName, manifest)
  }
  cache = Object.freeze(rules)
  return cache
}

// 供 bootCheck 使用：只校验不抛完整错误（返回问题清单，空数组 = 正常）
export function checkSkillRules() {
  const dir = config.skill.rulesPath
  if (!fs.existsSync(dir)) return [`规则目录不存在：${dir}`]
  let manifest = null
  try {
    manifest = loadManifest(dir)
  } catch (e) {
    return [e.message]
  }
  const problems = []
  for (const fileName of Object.values(REF_FILES)) {
    const filePath = path.join(dir, fileName)
    if (!fs.existsSync(filePath)) {
      problems.push(`缺文件 ${fileName}`)
      continue
    }
    const expected = manifest?.files?.[fileName]?.sha256
    if (manifest?.files && !expected) {
      problems.push(`${fileName} 在 manifest 缺指纹条目（校验被跳过=假绿，必须补记 sha256）`)
    }
    if (expected && sha256(fs.readFileSync(filePath)) !== expected) {
      problems.push(`${fileName} 指纹不符`)
    }
  }
  return problems
}

// 快照版本号（供启动自检与分镜落库追溯用）
export function skillRulesVersion() {
  const m = loadManifest(config.skill.rulesPath)
  return m?.version || ''
}

// 测试或热重载用
export function __clearSkillRulesCache() {
  cache = null
}
