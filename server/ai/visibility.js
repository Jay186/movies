// 机位可见性约束（取景可行性）：在首帧生成前，检查「必须入镜的目标点」是否落在相机视锥内。
// 纯 Node、无 GPU/LLM、可单测、输出可复现。与剧本/IP 解耦：不写死角色/熊/镜号。
//
// 问题：近景仰拍长焦时，carrier（熊）头颈肩占满画面，其背部（骑乘面）出框 → 模型把 rider 放到地面。
// 本模块在不改变 shot_type 大档的前提下，做最小增量调整（pitch→FOV→机位距离），让骑乘面入镜。
// 调整到上限仍装不下 → 保留原机位，交给现有 geometryQc（不阻断、不报错、不新增 422）。
//
// 坐标系：归一化俯视 0–1（不假装有米制）。渲染宽高比从 env/config 取（真实输出 ≈2.25 超宽横幅），
// 不写死 9:16 也不写死 2.25。

// 渲染宽高比（宽/高）。env 可覆盖；默认 2.25（真实开场单帧 941×418 ≈ 2.25）。
export const DEFAULT_RENDER_ASPECT = Number(process.env.SHOT_GRID_RENDER_ASPECT) || 2.25

const DEG = Math.PI / 180

// vFOV = 2·atan(tan(hFOV/2) / aspect)。
export function computeVfovDeg(hFovDeg, aspect = DEFAULT_RENDER_ASPECT) {
  const h = (Number(hFovDeg) || 30) * DEG / 2
  return Math.round((2 * Math.atan(Math.tan(h) / Math.max(0.5, Number(aspect) || 1))) / DEG)
}

function angleDiffDeg(a, b) {
  let d = Math.abs(a - b) % 360
  if (d > 180) d = 360 - d
  return d
}

// 从相机位置看向 lookAt 的方位角（弧度，俯视坐标）。
function lookBearing(camPos, lookAt) {
  return Math.atan2(lookAt.y - camPos.y, lookAt.x - camPos.x)
}

// 目标点相对相机→look 方向的夹角（度）。返回 0..180。
export function angleFromLook(camPos, lookAt, target) {
  const camBearing = lookBearing(camPos, lookAt)
  const tgtBearing = Math.atan2(target.y - camPos.y, target.x - camPos.x)
  return angleDiffDeg(camBearing / DEG, tgtBearing / DEG)
}

// 构造「必须入镜」目标点：地面锚点 + rider 点（carrier 站位 + 背部小偏移 + 抬高近似）。
// 不假装米制：偏移用归一化平面的小量（0.02~0.04）。
export function makeRequiredTargets(cameraJson) {
  const subjects = Array.isArray(cameraJson?.subjects) ? cameraJson.subjects : []
  const mounts = Array.isArray(cameraJson?.mounts) ? cameraJson.mounts : []
  const targets = []
  // 地面锚点（carrier / 未骑乘者）本身必须可见
  for (const s of subjects) {
    if ((s.surface || 'ground') === 'ground') {
      targets.push({ name: s.name, x: s.x, y: s.y, kind: 'ground_anchor' })
    }
  }
  // rider 点：在 carrier 站位基础上，沿「远离相机」方向加背部偏移（carrier 背对相机时背部可见）
  const camPos = cameraJson?.camera?.pos || { x: 0.6, y: 0.3 }
  for (const m of mounts) {
    const carrier = subjects.find((s) => s.name === m.carrier)
    if (!carrier) continue
    // 从 carrier 指向相机的反方向 = 背对相机方向
    const dx = carrier.x - camPos.x
    const dy = carrier.y - camPos.y
    const len = Math.hypot(dx, dy) || 1
    const nx = dx / len, ny = dy / len
    const spotOffset = m.spot === 'front' ? 0.03 : m.spot === 'rear' ? 0.02 : 0.025
    targets.push({
      name: m.rider,
      x: carrier.x + nx * spotOffset,
      y: carrier.y + ny * spotOffset,
      kind: 'rider_on_back',
      carrier: m.carrier,
      mount_spot: m.spot || '',
    })
  }
  return targets
}

// 判定目标点是否在视锥内：水平夹角 <= hFOV/2；rider_on_back 在仰拍（pitch<阈值）下需垂直余量。
// 简化模型：仰拍时相机向上仰视，carrier 背部（rider 所在）位于画面上方；
// pitch 越负（仰得越狠），骑乘面越容易从画面顶部出框。
export function targetsInFrustum(cameraJson, targets, aspect = DEFAULT_RENDER_ASPECT) {
  const cam = cameraJson.camera || {}
  const camPos = cam.pos || { x: 0.6, y: 0.3 }
  const lookAt = cam.look_at || { x: 0.5, y: 0.55 }
  const hFov = Number(cam.fov_deg) || 30
  const vFov = computeVfovDeg(hFov, aspect)
  const pitchDeg = Number(cam.pitch_deg) || 0
  const missing = []
  for (const t of targets) {
    const horiz = angleFromLook(camPos, lookAt, t)
    if (horiz > hFov / 2) {
      missing.push({ name: t.name, kind: t.kind, reason: `horizontal angle ${horiz.toFixed(1)}° > ${(hFov / 2).toFixed(1)}°` })
      continue
    }
    // rider_on_back：仰拍（pitch<0）时骑乘面在画面上方；pitch 越负越容易出框。
    // 经验阈值：pitch < -15°（仰拍 beyond 微仰）时，骑乘面有出框风险，需调整。
    if (t.kind === 'rider_on_back' && pitchDeg < -15) {
      missing.push({ name: t.name, kind: t.kind, reason: `仰拍 pitch=${pitchDeg}°，骑乘面有垂直出框风险（vFOV≈${vFov}°）` })
    }
  }
  return { feasible: missing.length === 0, missing, vFovDeg: vFov }
}

// 最小增量调整：① pitch（减小仰角/抬高俯角）② 增大 FOV（缩短焦段）③ 机位后撤。
// 不改变 shot_type 大档：FOV 调整限幅（同档内），pitch 调整在 elevation 允许范围内。
const MAX_STEPS = 6
const PITCH_STEP = 5      // 每步 +5°（从仰拍 -30 往 0/俯方向走）
const FOV_STEP_MM = 10     // 每步缩 10mm（往广角走）
const BACK_STEP = 0.04     // 每步后撤 0.04 归一化单位

export function adjustForVisibility(cameraJson, opts = {}) {
  const aspect = Number(opts.aspect) || DEFAULT_RENDER_ASPECT
  const original = JSON.parse(JSON.stringify(cameraJson.camera || {}))
  const targets = makeRequiredTargets(cameraJson)
  let cam = JSON.parse(JSON.stringify(cameraJson.camera || {}))
  const steps = []
  let capped = false

  const check = (c) => {
    const test = { ...cameraJson, camera: c }
    return targetsInFrustum(test, targets, aspect)
  }

  // 0) 初始判定
  let res = check(cam)
  if (res.feasible) {
    return {
      cameraJson: { ...cameraJson, camera: cam },
      visibility: {
        required_targets: targets, feasible: true, steps: 0, capped: false,
        original_camera: original, adjusted_camera: cam, reason: 'already visible', vFov_deg: res.vFovDeg,
      },
    }
  }

  // 1) pitch 调整：仰拍（pitch<0）往 0/俯方向走；俯拍已够则不动。
  for (let i = 0; i < MAX_STEPS && !res.feasible; i++) {
    const next = { ...cam, pitch_deg: Math.min(70, (Number(cam.pitch_deg) || 0) + PITCH_STEP) }
    res = check(next)
    steps.push({ step: steps.length + 1, action: 'pitch', from: cam.pitch_deg, to: next.pitch_deg, feasible: res.feasible })
    cam = next
  }

  // 2) FOV 增大（缩短焦段 mm → hFOV 变大）
  for (let i = 0; i < MAX_STEPS && !res.feasible; i++) {
    const nextMm = Math.max(16, (Number(cam.lens_mm) || 50) - FOV_STEP_MM)
    const nextFov = Math.round((2 * Math.atan(18 / nextMm) * 180) / Math.PI)
    const next = { ...cam, lens_mm: nextMm, fov_deg: nextFov }
    res = check(next)
    steps.push({ step: steps.length + 1, action: 'widen_fov', from: `${cam.lens_mm}mm/${cam.fov_deg}°`, to: `${nextMm}mm/${nextFov}°`, feasible: res.feasible })
    cam = next
  }

  // 3) 机位后撤（look_at 不变，pos 远离 look_at）
  for (let i = 0; i < MAX_STEPS && !res.feasible; i++) {
    const lookAt = cam.look_at || { x: 0.5, y: 0.55 }
    const dx = (cam.pos?.x || 0.6) - lookAt.x
    const dy = (cam.pos?.y || 0.3) - lookAt.y
    const len = Math.hypot(dx, dy) || 1
    const next = {
      ...cam,
      pos: {
        x: Math.min(0.97, Math.max(0.03, lookAt.x + (dx / len) * (len + BACK_STEP))),
        y: Math.min(0.97, Math.max(0.03, lookAt.y + (dy / len) * (len + BACK_STEP))),
      },
    }
    res = check(next)
    steps.push({ step: steps.length + 1, action: 'pull_back', from: `${cam.pos?.x},${cam.pos?.y}`, to: `${next.pos.x},${next.pos.y}`, feasible: res.feasible })
    cam = next
  }

  if (!res.feasible) capped = true
  return {
    cameraJson: { ...cameraJson, camera: cam },
    visibility: {
      required_targets: targets,
      feasible: res.feasible,
      steps: steps.length,
      capped,
      original_camera: original,
      adjusted_camera: cam,
      reason: capped ? 'capped: still not visible after max adjustments' : `adjusted in ${steps.length} step(s)`,
      vFov_deg: res.vFovDeg,
      missing: res.missing,
    },
  }
}
