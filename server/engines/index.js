// ═══════════════════════════════════════════════════════════════════════════
// 出片工作流自动发现
// ───────────────────────────────────────────────────────────────────────────
// 架构约定：【一套工作流 = 一个文件】。本目录下每个 .js 文件都是一套完整的工作流，
// 里面放它的节点映射、参数组装逻辑（buildValues）与前端展示信息。
//
//   新增工作流 → 丢一个 <name>.js 进来
//   停用 / 删除 → 删掉那个文件
//   维护工作流 → 只看那一个文件
//
// 本文件与 ../ai/videoEngines.js 都是通用层，新增/删除工作流都不需要改它们。
//
// 跳过规则：index.js（本文件）、以 `_` 开头的文件（共用工具，如 _shared.js）。
//
// 工作流文件契约（默认导出）：
//   {
//     engine: string          必填，引擎标识（如 'h3v4'），与 video_jobs.engine 同值
//     workflowKey: string     必填，RunningHub 工作流键，须与「AI 模型配置」里的键一致
//     nodeMap: object         必填，节点映射；未登记的提交键不会下发
//     buildValues(ctx)        必填，提交参数组装（本工作流的业务逻辑）
//     capabilities: object    可选，{ audioRefs:number, continuationVideo:boolean }
//                             —— 决定平台要上传哪些素材，缺省视为都不支持
//     meta: object            可选，前端展示信息（label/short/desc/coinLow/coinHigh）
//   }
//
// 单个文件加载失败只记录日志并跳过，不影响其它工作流与服务启动——
// 一套可选工作流不该有能力把整个出片通道拖下水。唯一例外是默认引擎缺失（见下）。
// ═══════════════════════════════════════════════════════════════════════════
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { registerVideoEngine, listEnginePacks, DEFAULT_VIDEO_ENGINE } from '../ai/videoEngines.js'

const here = path.dirname(fileURLToPath(import.meta.url))

const loaded = []
const failed = []

for (const dirent of fs.readdirSync(here, { withFileTypes: true })) {
  if (!dirent.isFile()) continue
  const name = dirent.name
  if (!name.endsWith('.js')) continue
  if (name === 'index.js' || name.startsWith('_')) continue
  try {
    const mod = await import(pathToFileURL(path.join(here, name)).href)
    const pack = mod.default
    if (!pack || typeof pack !== 'object') throw new Error('缺少默认导出或默认导出不是对象')
    registerVideoEngine(pack)
    loaded.push(pack.engine)
  } catch (e) {
    failed.push({ file: name, error: e.message })
    console.error(`[engines] 工作流文件 ${name} 加载失败，已跳过：${e.message}`)
  }
}

// 默认引擎是出片链路的兜底通道：它缺失意味着整套出片不可用，必须 fail loud 而不是静默降级。
if (!listEnginePacks().some((p) => p.engine === DEFAULT_VIDEO_ENGINE)) {
  throw new Error(
    `默认出片引擎「${DEFAULT_VIDEO_ENGINE}」未注册：server/engines/${DEFAULT_VIDEO_ENGINE}.js 缺失或加载失败`
      + `${failed.length ? `（加载失败明细：${failed.map((f) => `${f.file}: ${f.error}`).join('；')}）` : ''}`,
  )
}

console.log(
  `[engines] 已加载出片工作流 ${loaded.length} 套：${loaded.join('、')}`
    + `${failed.length ? `；跳过 ${failed.length} 个（${failed.map((f) => f.file).join('、')}）` : ''}`,
)

export const ENGINE_FILES_LOADED = loaded
export const ENGINE_FILES_FAILED = failed
