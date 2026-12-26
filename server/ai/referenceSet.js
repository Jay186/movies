import crypto from 'node:crypto'
import { UPLOADS_URL_SLASH, UPLOADS_PREFIX_RE } from '../paths.js'
import fs from 'node:fs'
import path from 'node:path'

function clean(value) {
  return String(value || '').trim()
}

function localPathFromUpload(url, uploadsDir) {
  const raw = clean(url)
  if (!raw.startsWith(UPLOADS_URL_SLASH) || !uploadsDir) return null
  const relative = decodeURIComponent(raw.split(/[?#]/)[0]).replace(UPLOADS_PREFIX_RE, '')
  if (!relative) return null
  const root = path.resolve(uploadsDir)
  const resolved = path.resolve(root, relative)
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return null
  return fs.existsSync(resolved) ? resolved : null
}

export function mediaFingerprint(url, { uploadsDir = '' } = {}) {
  const source = clean(url)
  const localPath = localPathFromUpload(source, uploadsDir)
  if (!localPath) return { source, versionKnown: false, revision: '', contentHash: '' }
  try {
    const contentHash = crypto.createHash('sha256').update(fs.readFileSync(localPath)).digest('hex')
    return { source, versionKnown: true, revision: contentHash, contentHash }
  } catch {
    return { source, versionKnown: false, revision: '', contentHash: '' }
  }
}

export function normalizeReferenceSet({ shotId = null, episodeId = null, images = [], audios = [], videos = [], anchor = null, uploadsDir = '' } = {}) {
  const warnings = []
  const seen = new Set()
  const normalizeMedia = (item, slot, kind) => {
    const url = clean(item?.image || item?.audio || item?.url)
    const fp = mediaFingerprint(url, { uploadsDir })
    if (url && seen.has(`${kind}:${url}`)) warnings.push({ code: 'REFERENCE_DUPLICATE', kind, url })
    if (url) seen.add(`${kind}:${url}`)
    if (url && !fp.versionKnown) warnings.push({ code: 'REFERENCE_VERSION_UNKNOWN', kind, url })
    // L3①（2026-10-10）：以下英文字段会原文进 prompt（subject 定义/场景光照/道具状态/
    // 场景时段与空气介质），必须纳入指纹——此前 normalizeMedia 只留 name+图片哈希，改资产
    // 描述文字后快照仍命中旧值，出片用的是旧描述且零提示。字段一经加入，全部存量快照一次性
    // 有意失配。airMediumEn/timeOfDayEn 于 2026-10-24 接入出片消费时加入。
    return {
      slot,
      kind,
      assetId: item?.assetId ?? item?.asset_id ?? null,
      name: clean(item?.label || item?.name || item?.title),
      nameSnapshot: clean(item?.label || item?.name || item?.title),
      labelEn: clean(item?.labelEn || item?.label_en),
      descEn: clean(item?.descEn || item?.desc_en),
      lightingEn: clean(item?.lightingEn || item?.lighting_en),
      stateEn: clean(item?.stateEn || item?.state_en),
      airMediumEn: clean(item?.airMediumEn || item?.air_medium_en),
      timeOfDayEn: clean(item?.timeOfDayEn || item?.time_of_day_en),
      url,
      source: clean(item?.source || 'shot'),
      slotRole: clean(item?.slotRole),
      sourceName: clean(item?.sourceName),
      revision: clean(item?.revision || fp.revision),
      contentHash: fp.contentHash,
      versionKnown: fp.versionKnown,
      subjectNum: item?.subjectNum ?? null,
      previousShotId: item?.previousShotId ?? null,
    }
  }
  const normalizedImages = (Array.isArray(images) ? images : []).map((item, index) => normalizeMedia(item, index + 1, clean(item?.kind || item?.type || 'image')))
  const normalizedAudios = (Array.isArray(audios) ? audios : []).map((item, index) => normalizeMedia(item, index + 1, 'audio'))
  const normalizedVideos = (Array.isArray(videos) ? videos : []).map((item, index) => normalizeMedia(item, index + 1, 'video'))
  const a = anchor || {}
  return {
    shotId,
    episodeId,
    images: normalizedImages,
    audios: normalizedAudios,
    videos: normalizedVideos,
    anchor: {
      baselineUrl: clean(a.baselineUrl || a.baseline_url),
      layoutUrl: clean(a.layoutUrl || a.layout_url),
      sourceFingerprint: clean(a.sourceFingerprint || a.source_fingerprint),
      degraded: Boolean(a.degraded),
      reason: clean(a.reason),
    },
    warnings,
  }
}
