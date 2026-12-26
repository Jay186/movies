// 首帧几何质检（机位几何统一 Phase 0.5）：首帧生成后、登记 scene_views 前执行。
// 检查项：共有地标相对位置、关键结构有无、轴线/屏幕方向、视锥覆盖、地面/地平线、深度次序，
// 以及语义项「角色是否仍在应在的承载面上（如本应在熊背却下到地面）、站位是否符合 camera_json/blocking」。
//
// 【重要边界（必须随交付一起说明）】
// - 语义判定复用项目已有的多模态文本通道 chatCompletion（OpenAI 兼容消息体，content 含 image_url 片段）；
//   这不是模型原生的几何保证，效果随所配视觉模型而定、可能误判/漏判——标注为「待核实」。
// - 确定性项只校验 camera_json 自身结构（无法不看像素就判图像对错）。
// - 全程 try/catch：视觉模型不可用 / 节点缺失 / 调用异常 → degraded=true 且放行（不阻断产能、不新增 422）。
import fs from 'node:fs'
import { uploadsDir } from '../paths.js'
import { uploadsUrlToAbs, parseLlmJson } from './shared.js'
import { chatCompletion } from './doubao.js'
import { getEffectiveLlm } from '../modelConfig.js'

export const QC_CODES = {
  LANDMARK_SHIFT: 'GEOM_LANDMARK_SHIFT',
  STRUCTURE_MISSING: 'GEOM_STRUCTURE_MISSING',
  SCREEN_DIRECTION: 'GEOM_SCREEN_DIRECTION',
  FRUSTUM_COVERAGE: 'FRUSTUM_COVERAGE',
  GROUND_HORIZON: 'GROUND_HORIZON',
  DEPTH_ORDER: 'GEOM_DEPTH_ORDER',
  CHARACTER_OFF_SURFACE: 'GEOM_CHARACTER_OFF_SURFACE',
}

// 本地 /uploads URL → 绝对路径（保留子目录，资产图已分目录落盘）；远程 RunningHub 地址下载为 buffer。失败返回 null。
export async function readFrameBuffer(frameUrl) {
  const u = String(frameUrl || '').trim()
  if (!u) return null
  try {
    if (u.startsWith('/uploads/')) {
      const abs = uploadsUrlToAbs(u, uploadsDir)
      if (abs) return { buf: fs.readFileSync(abs), mime: abs.endsWith('.png') ? 'image/png' : 'image/jpeg' }
    }
    // 远程图：复用 runninghub 的 insecureDownload
    const { insecureDownload } = await import('./runninghub.js')
    const buf = await insecureDownload(u)
    return { buf, mime: 'image/jpeg' }
  } catch {
    return null
  }
}

function looksVisionCapable() {
  try {
    const llm = getEffectiveLlm()
    return Boolean(llm && llm.configured && llm.vision)
  } catch {
    return false
  }
}

// 确定性结构检查：camera_json 自身是否自洽（不看像素）。
function deterministicChecks(cameraJson) {
  const issues = []
  const cam = cameraJson?.camera || {}
  const look = cam.look_at || {}
  const pos = cam.pos || {}
  if (!Number.isFinite(Number(cam.fov_deg)) || Number(cam.fov_deg) <= 5 || Number(cam.fov_deg) > 120) {
    issues.push({ code: QC_CODES.STRUCTURE_MISSING, evidence: `fov_deg 异常: ${cam.fov_deg}` })
  }
  for (const k of ['x', 'y']) {
    if (!Number.isFinite(Number(look[k])) || Number(look[k]) < 0 || Number(look[k]) > 1) {
      issues.push({ code: QC_CODES.STRUCTURE_MISSING, evidence: `look_at.${k} 越界: ${look[k]}` })
    }
    if (!Number.isFinite(Number(pos[k])) || Number(pos[k]) < 0 || Number(pos[k]) > 1) {
      issues.push({ code: QC_CODES.STRUCTURE_MISSING, evidence: `camera.pos.${k} 越界: ${pos[k]}` })
    }
  }
  return issues
}

/**
 * 跑首帧几何质检。
 * @param {object} p
 * @param {string} p.frameUrl        首帧图 URL
 * @param {object} p.cameraJson      cameraPlanner 输出
 * @param {string} [p.sceneLayoutNote] 场景/承载面等文字约束（如「角色应骑在熊背上」）
 * @returns {Promise<{ok:boolean, score:number, issues:Array, degraded:boolean}>}
 */
export async function runGeometryQc({ frameUrl, cameraJson = {}, sceneLayoutNote = '' } = {}) {
  const issues = deterministicChecks(cameraJson)
  if (issues.length) {
    return { ok: false, score: 0, issues, degraded: false }
  }

  // 语义项需视觉模型；不可用时降级放行。
  if (!looksVisionCapable()) {
    return { ok: true, score: 0.5, issues: [], degraded: true }
  }
  const frame = await readFrameBuffer(frameUrl)
  if (!frame) {
    return { ok: true, score: 0.5, issues: [], degraded: true }
  }

  try {
    const dataUri = `data:${frame.mime};base64,${frame.buf.toString('base64')}`
    const subjects = (cameraJson.subjects || []).map((s) => s.name).join('、') || '（未声明）'
    const system = [
      'You are a strict cinematography geometry reviewer. You are given one storyboard first-frame image plus the planned camera geometry.',
      'Judge ONLY geometry/composition consistency — not art quality. Return STRICT JSON only:',
      '{"ok":true|false,"score":0..1,"issues":[{"code":"<one of the codes below>","evidence":"<short>"}]}',
      'Codes: GEOM_LANDMARK_SHIFT (shared landmarks moved relative to each other), GEOM_STRUCTURE_MISSING (expected scene structure/key element absent),',
      'GEOM_SCREEN_DIRECTION (screen direction / 180-degree axis broken), FRUSTUM_COVERAGE (subject/key action outside camera view),',
      'GROUND_HORIZON (ground/horizon wrong), GEOM_DEPTH_ORDER (front/back depth order wrong),',
      'GEOM_CHARACTER_OFF_SURFACE (a character is not on the surface the blocking requires, e.g. should be riding on a bear but stands on the ground).',
      'Empty issues array if the frame is geometrically consistent. Do not invent issues.',
    ].join(' ')
    const user = [
      `Planned subjects: ${subjects}.`,
      `Planned look_at: (${cameraJson.camera?.look_at?.x}, ${cameraJson.camera?.look_at?.y}); camera yaw=${cameraJson.camera?.yaw_deg}deg pitch=${cameraJson.camera?.pitch_deg}deg hFOV=${cameraJson.camera?.fov_deg}deg.`,
      sceneLayoutNote ? `Scene/blocking constraint: ${sceneLayoutNote}` : '',
      'Inspect the attached image and return the JSON verdict.',
    ].filter(Boolean).join('\n')

    let raw = await chatCompletion([
      { role: 'system', content: system },
      { role: 'user', content: [
        { type: 'text', text: user },
        { type: 'image_url', image_url: { url: dataUri } },
      ] },
    ], { temperature: 0, maxTokens: 600, disableThinking: true })

    let verdict = _parseQcVerdict(raw)
    if (!verdict) {
      // 第一次不可解析：带更强 JSON 约束重试 1 次，仍失败才判 degraded（不静默当通过）
      console.warn('[geometryQc] 视觉回复未含合法 JSON，重试 1 次')
      raw = await chatCompletion([
        { role: 'system', content: system + ' Output MUST be a single JSON object only, no prose, no markdown fences.' },
        { role: 'user', content: [
          { type: 'text', text: user },
          { type: 'image_url', image_url: { url: dataUri } },
        ] },
      ], { temperature: 0, maxTokens: 600, disableThinking: true })
      verdict = _parseQcVerdict(raw)
    }
    if (!verdict) {
      // 模型不按 JSON 回答 → degraded，不放行为「已验证通过」
      return { ok: true, score: 0.5, issues: [], degraded: true, unparseable: true }
    }
    return {
      ok: verdict.ok,
      score: Number.isFinite(verdict.score) ? verdict.score : (verdict.ok ? 0.7 : 0.3),
      issues: Array.isArray(verdict.issues) ? verdict.issues.slice(0, 6) : [],
      degraded: false,
    }
  } catch (e) {
    // 视觉调用失败：降级放行，不阻断产能
    console.warn(`[geometryQc] 视觉质检降级放行: ${e.message}`)
    return { ok: true, score: 0.5, issues: [], degraded: true }
  }
}

// issues 字符串 → 标准 code 分类器（关键词驱动，数据驱动，不硬编码角色）。
const ISSUE_KEYWORD_RULES = [
  { re: /ground|floor|stands? on|on the (ground|snow|ice)|sticker overlaid|bottom[- ]left|flat 2D chibi|off[- ]surface|dismount/i, code: QC_CODES.CHARACTER_OFF_SURFACE },
  { re: /landmark|moved relative|shifted|positioned incorrectly/i, code: QC_CODES.LANDMARK_SHIFT },
  { re: /missing|absent|expected.*(element|structure|key)/i, code: QC_CODES.STRUCTURE_MISSING },
  { re: /direction|axis|180[- ]degree|screen direction/i, code: QC_CODES.SCREEN_DIRECTION },
  { re: /outside (the )?frame|out of frame|coverage|clipped|cut off/i, code: QC_CODES.FRUSTUM_COVERAGE },
  { re: /horizon|ground plane|floor line/i, code: QC_CODES.GROUND_HORIZON },
  { re: /depth|front.*back|foreground.*background|occlusion/i, code: QC_CODES.DEPTH_ORDER },
]

// 解析视觉模型回复中的 JSON 判定；无法解析返回 null。
// 2026-11-10 收敛：JSON 提取改用 shared.parseLlmJson（统一实现，含字符串内控制字符转义），
// 本函数只保留业务校验（ok 必须是布尔、issues 规范化）。
export function _parseQcVerdict(raw) {
  const v = parseLlmJson(raw)
  if (!v || typeof v !== 'object' || typeof v.ok !== 'boolean') return null
  // 规范化 issues：字符串 → {code, evidence}
  if (Array.isArray(v.issues)) {
    v.issues = v.issues.map((iss) => {
      if (iss && typeof iss === 'object') return { code: iss.code || 'GEOM_REVIEW_OTHER', evidence: String(iss.evidence || '') }
      // 字符串 issue：按关键词分类
      const text = String(iss || '')
      const rule = ISSUE_KEYWORD_RULES.find((r) => r.re.test(text))
      return { code: rule ? rule.code : 'GEOM_REVIEW_OTHER', evidence: text }
    })
  } else {
    v.issues = []
  }
  return v
}
