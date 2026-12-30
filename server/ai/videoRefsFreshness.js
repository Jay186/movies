const stripQuery = (u) => String(u || '').split('?')[0]
// 场景参考槽显示名为 `${title}·场景母版`，而快照存的是显示名。按显示名回查 scenes.title
// 必然找不到，每段刚出片就会被判「资产已删」（2026-11-23 ep48 首段实证）。回查时剥掉平台
// 派生后缀，资产身份仍以本名为准。
const SCENE_SLOT_SUFFIX = '·场景母版'
const sceneBaseName = (name) => {
  const text = String(name || '')
  return text.endsWith(SCENE_SLOT_SUFFIX) ? text.slice(0, -SCENE_SLOT_SUFFIX.length) : text
}

// 分镜角标、看片接受与合成门共享原有素材快照比较口径。
export function videoRefsVerdict(snapshot, { characters = [], scenes = [], props = [] } = {}) {
  if (!Array.isArray(snapshot) || !snapshot.length) return null
  const current = (kind, name) => {
    if (kind === 'character') {
      const c = characters.find((c) => c.name === name)
      return c ? { url: stripQuery(c.image_url), nameEn: c.name_en || '', descEn: c.description_en || '', lightingEn: '', version: c.appearance_version || 1, audioUrl: stripQuery(c.audio_url) } : null
    }
    if (kind === 'scene') {
      const s = scenes.find((s) => s.title === name) || scenes.find((s) => s.title === sceneBaseName(name))
      // 场景参考只挂母版 image_url。
      return s ? { url: stripQuery(s.image_url), nameEn: s.title_en || '', descEn: s.summary_en || '', lightingEn: s.lighting_en || '', airMediumEn: s.air_medium_en || '', timeOfDayEn: s.time_of_day_en || '' } : null
    }
    const p = props.find((p) => p.name === name)
    return p ? { url: stripQuery(p.image_url), nameEn: p.name_en || '', descEn: p.description_en || '', lightingEn: '' } : null
  }
  return snapshot.some((r) => {
    const c = current(r.kind, r.name)
    return !c || stripQuery(r.url) !== c.url || ['nameEn', 'descEn', 'lightingEn', 'airMediumEn', 'timeOfDayEn'].some((key) => String(r[key] || '') !== String(c[key] || ''))
      || r.version != null && c.version != null && Number(r.version) !== Number(c.version)
      // 角色参考音色变更（换声/删声）：仅对含 audioUrl 字段的新快照比对，存量旧快照不误报。
      || (r.kind === 'character' && Object.prototype.hasOwnProperty.call(r, 'audioUrl') && stripQuery(r.audioUrl) !== c.audioUrl)
  })
}
