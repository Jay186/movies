// 镜稿（Shot Card）：出片链路的唯一通货（2026-10-07 批3）。
//
// 一张镜稿 = 一次编译的完整产物（最终提示词 + 参考集 + 生成参数 + 输入指纹），
// 落库于 shot_prompt_snapshots 表（compile_status='ready' 即一张 compiled 镜稿）。
//
// 本模块是镜稿的唯一读写入口：compileShot.js 经此存取，禁止绕过它直接调 promptSnapshots.js——
// 批4（资产 ID 引用/导演层声明）与批5（submitted/accepted 状态列）的表结构演进只在这里开口。
//
// 状态机语义锚点（当前由既有字段承载，不新增无消费者的列）：
//   compiled   = 快照行存在且 compile_status='ready'
//   submitted  = video_jobs 表存在本镜在跑/成功任务（批5 任务系统合一后评估是否落列）
//   accepted   = 人眼看片确认（当前由 shots.video_generated + 人工判断承载，批5 定终态口径）

import { findPromptSnapshot, savePromptSnapshot, buildPromptSnapshotInput } from './promptSnapshots.js'

export const SHOT_CARD_VERSION = 1

export function findShotCard(shotId, inputFingerprint) {
  return findPromptSnapshot(shotId, inputFingerprint)
}

export function saveShotCard({ episodeId, shotId, shotVersion, input, prompt }) {
  return savePromptSnapshot({ episodeId, shotId, shotVersion, input, prompt })
}

export { buildPromptSnapshotInput }

// 导演层声明（2026-10-07 批4 升格为一级访问口）：接力与轴线的结构化事实。
// finalFrame/worldStateOut 是 Skill 分镜契约字段，这里只做双命名（DB 蛇形/LLM camel）
// 归一读取，不新增列。消费方：generateStoryboard 场间接力（prevTailOf）、批5 任务状态机。
export function directorDeclarationsOf(shot = {}) {
  return {
    finalFrame: String(shot.final_frame || shot.finalFrame || '').trim(),
    worldStateOut: String(shot.world_state_out || shot.worldStateOut || '').trim(),
  }
}
