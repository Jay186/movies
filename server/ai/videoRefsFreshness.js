const stripQuery = (u) => String(u || '').split('?')[0]
// 场景参考槽会用显示名区分派生槽（compileShot.pushSceneRef：`${title}·场景母版` /
// `${title}·九宫格多机位`），而快照存的是显示名。按显示名回查 scenes.title 必然找不到，
// 每段刚出片就被判「资产已删」→ videoStale=true（2026-11-23 ep48 首段实证：6 镜全标过时，
// 且 fp 口径实际一致）。回查时剥掉平台自己的派生后缀，资产身份仍以本名为准。
const SCENE_SLOT_SUFFIXES = ['·场景母版', '·九宫格多机位']
const sceneBaseName = (name) => {
  const text = String(name || '')
  const hit = SCENE_SLOT_SUFFIXES.find((suffix) => text.endsWith(suffix))
  return hit ? text.slice(0, -hit.length) : text
}

// 分镜角标、看片接受与合成门共享原有素材快照比较口径。
export function videoRefsVerdict(snapshot, { characters = [], scenes = [], props = [] } = {}) {
  if (!Array.isArray(snapshot) || !snapshot.length) return null
  const current = (kind, name) => {
    if (kind === 'character') {
      const c = characters.find((c) => c.name === name)
      return c ? { url: stripQuery(c.image_url), nameEn: c.name_en || '', descEn: c.description_en || '', lightingEn: '', version: c.appearance_version || 1 } : null
    }
    if (kind === 'scene') {
      const s = scenes.find((s) => s.title === name) || scenes.find((s) => s.title === sceneBaseName(name))
      // 图像槽按派生槽类型取对应图：母版槽 = image_url，九宫格槽 = grid_image_url。
      // 统一拿 image_url 比会让九宫格槽恒判「图变了」，刚出片就标过时。
      const slotUrl = String(name || '').endsWith('·九宫格多机位') ? s?.grid_image_url : s?.image_url
      return s ? { url: stripQuery(slotUrl), nameEn: s.title_en || '', descEn: s.summary_en || '', lightingEn: s.lighting_en || '', airMediumEn: s.air_medium_en || '', timeOfDayEn: s.time_of_day_en || '' } : null
    }
    const p = props.find((p) => p.name === name)
    return p ? { url: stripQuery(p.image_url), nameEn: p.name_en || '', descEn: p.description_en || '', lightingEn: '' } : null
  }
  return snapshot.some((r) => {
    const c = current(r.kind, r.name)
    return !c || stripQuery(r.url) !== c.url || ['nameEn', 'descEn', 'lightingEn', 'airMediumEn', 'timeOfDayEn'].some((key) => String(r[key] || '') !== String(c[key] || ''))
      || r.version != null && c.version != null && Number(r.version) !== Number(c.version)
  })
}
