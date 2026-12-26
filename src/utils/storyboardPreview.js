function dialogueRows(raw) {
  if (typeof raw === 'string') { try { raw = JSON.parse(raw) } catch { return [] } }
  return Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : []
}

// 取实际保存时间；保留间隙，不把缺镜或非法时轴悄悄拼成连续成片。
export function buildStoryboardPreview(scenes = []) {
  const shots = [], issues = []
  let previousEnd = 0
  for (const scene of scenes) for (const shot of scene.shots || []) {
    const start = Number(shot.startTime), end = Number(shot.endTime), duration = Number(shot.duration)
    if (!Number.isFinite(start) || !Number.isFinite(end) || !(duration > 0) || Math.abs(end - start - duration) > 0.001) {
      issues.push(`镜 ${shot.shotNumber || shot.id} 时间轴无效`); continue
    }
    if (start < previousEnd) issues.push(`镜 ${shot.shotNumber || shot.id} 与前镜时间重叠`)
    shots.push({ ...shot, start, end, sceneTitle: scene.title,
      previewImage: shot.frameUrl || '',
      dialogue: dialogueRows(shot.dialogue),
    })
    previousEnd = end
  }
  return { shots, issues, duration: Math.max(0, ...shots.map((s) => s.end)) }
}

export function storyboardPreviewAt(preview, time) {
  const shot = preview.shots.find((s) => time >= s.start && time < s.end)
  if (!shot) return { shot: null, dialogue: [], overlap: false }
  const dialogue = shot.dialogue.filter((d) => {
    const start = Number(d.startTime ?? d.start_time), end = Number(d.endTime ?? d.end_time)
    return Number.isFinite(start) && Number.isFinite(end) && time >= start && time < end
  })
  return { shot, dialogue, overlap: dialogue.length > 1 }
}
