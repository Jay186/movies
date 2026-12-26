
export function isSceneLocked(sceneId, locks) {
  const id = String(sceneId)
  return (Array.isArray(locks) ? locks : []).some((l) => String(l?.sceneId) === id)
}

export function isGroupLocked(group, locks) {
  const members = group?.memberScenes || []
  if (!members.length) return false
  return members.every((m) => isSceneLocked(m.id, locks))
}

// 图已丢失的残留锚不在组卡上提示：那只是数据库残行，说「参考图还在」会误导。
export function matchOrphanAnchor(group, overview) {
  const anchored = (overview?.orphanAnchors || []).filter(
    (a) => a && String(a.group || '').trim() && a.available !== false
  )
  if (!anchored.length) return null

  const name = String(group?.group || '').trim()

  const direct = anchored.find((a) => String(a.group).trim() === name)
  if (direct) return direct

  if (anchored.some((a) => String(a.group).trim() === name)) return null

  const memberIds = new Set((group?.memberScenes || []).map((m) => String(m.id)))
  if (!memberIds.size) return null

  const locks = Array.isArray(overview?.locks) ? overview.locks : []

  for (const a of anchored) {
    const key = String(a.group).trim()
    const ids = locks.filter((l) => String(l?.group || '').trim() === key).map((l) => String(l?.sceneId))
    if (!ids.length) continue   
    if (!ids.every((id) => memberIds.has(id))) continue
    return a
  }
  return null
}

export function countOrphanAnchors(overview) {
  const names = new Set(
    (overview?.orphanAnchors || []).map((a) => String(a?.group || '').trim()).filter(Boolean),
  )
  return names.size
}

// 图仍可用的孤儿锚：真正「丢了一次基准」，值得提示。
export function countAvailableOrphanAnchors(overview) {
  const names = new Set(
    (overview?.orphanAnchors || [])
      .filter((a) => a?.available !== false)
      .map((a) => String(a?.group || '').trim())
      .filter(Boolean),
  )
  return names.size
}
