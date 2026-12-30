// 告警指纹（2026-11-01 议题化根治）：同一问题在库内至多一行未处置记录，重复发生计次不换行。
// 归组靠稳定指纹而非文案——文案会变（计数/快照/措辞），指纹只由「来源 + 归属对象」决定
// （Sentry fingerprint / PagerDuty dedup_key 同构）。alerts.js（写入）与 db.js（存量回填）共用
// 本实现，格式必须一致——放独立零依赖模块，正是为了避开 db.js ⇄ ai/alerts.js 的循环引用
//（见 db.js 告警存量清扫处的既有注释）。
import { createHash } from 'node:crypto'

const seg = (v) => (v == null || v === '' ? '' : String(v))

// 三种指纹形态：
//   dk|  调用方显式声明的升级型对象键（dedupeKey，如 group-grid:scene:12）——计数类告警的
//        message 每次必变，身份只能由对象键承担；
//   ref| 有镜/场归属：同源同对象 = 同一议题（重复发生原地计次，文案刷新为最新）。
//        同镜逐元素发射的来源（道具名/场景名/跨空间拦截等，一个镜可能同时命中多个元素）
//        必须传 fingerprintHint（元素键，如 prop:喇叭）——否则第二个元素会被 upsert 吞并、
//        只留最后一条消息（Sentry 的指纹从内容派生，不同元素天然不同指纹，本参数即等价物）；
//   msg| 无镜/场归属（集级/全局快照类）：以消息内容哈希为身份（内容相同 = 同一议题，
//        内容变 = 新议题）。
export function computeAlertFingerprint({ source, episodeId = null, shotId = null, sceneId = null, dedupeKey = '', fingerprintHint = '', message = '' } = {}) {
  const src = seg(source) || 'unknown'
  if (seg(dedupeKey)) return `dk|${src}|${seg(dedupeKey)}|ep${seg(episodeId)}`
  if (shotId != null || sceneId != null) {
    const hint = seg(fingerprintHint) ? `|${seg(fingerprintHint)}` : ''
    return `ref|${src}|ep${seg(episodeId)}|sh${seg(shotId)}|sc${seg(sceneId)}${hint}`
  }
  const hash = createHash('sha1').update(String(message || '')).digest('hex').slice(0, 16)
  return `msg|${src}|ep${seg(episodeId)}|${hash}`
}
