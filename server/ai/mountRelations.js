// 承载关系解析（机位几何统一 Phase 0.5）：从剧本文本 + world_state @token 双语识别「谁骑/驮/伏在谁背上」。
// 纯字符串正则、关键词驱动，不写死任何角色名/剧名/镜号；rider/carrier 必须对上该镜 characters 名单。
// 供 cameraPlanner（站位）、frustumDiagram（骑乘标记）、geometryQc（OFF_SURFACE 事实要求）三方复用。
//
// 输出：mounts = [{ rider, carrier, spot: 'front'|'middle'|'rear'|'', grip: '' }]
//
// 边界：仅做文本启发式；文本与 world_state 都无任何骑乘证据时返回 []，不臆造。
// 跨句/跨子句指代：剧本常写「大白熊…背上两只幼熊。一二坐在熊背靠前」——carrier 在前面子句确立，
// 后面用尾词「熊/白熊」指代。因此先建 carrier 词表（角色名 + 可作指代的尾词），再配对 rider。

// 承载（背部）相关关键词：命中即表示该句/段在描述「在背上」。
const BACK_KEYS = [
  // 中文
  '背上', '背部', '熊背', '马背', '背毛', '长毛', '脖颈', '肩背', '肩脊', '脊背', '背后',
  '熊毛', '白毛', '抓毛', '抓熊毛', '紧抓', '贴伏', '趴伏', '埋毛', '伏卧',
  '骑', '驮', '伏', '趴', '乘', '攀',
  // 英文
  'back', 'broad back', "bear's back", 'on the back', 'on his back', 'on her back',
  "on 's back", 'riding', 'ride', 'ridden', 'mounted', 'perched',
  'lying', 'lies', 'grips', 'gripping', 'holding on', 'clings', 'cling to',
  'carrying', 'carries', 'upon the', 'fur',
]

// 骑乘证据 token：world_state @角色=... 状态里出现这些词，即判该角色为 rider（抓承载者的毛/伏在背上）。
const MOUNT_EVIDENCE = /(抓.{0,2}毛|抓.{0,2}背|紧抓|贴伏|趴伏|伏卧|埋.{0,2}毛|埋.{0,2}背|白毛深处|骑|驮|riding|grips?|cling|lying|perched)/i

// 「下地/dismounted」证据：当前镜明确表示 rider 已离开背/落地（非 carrier 自己站地），则不继承上一镜的骑乘。
const DISMOUNT_EVIDENCE = /(从.{0,4}背.{0,4}(跳下|跳下到|下到|下到|落地|下地|站到地面|走到地面))|(跳下.{0,4}地|下地|dismount(ed|ing)?|jumped off)/i

const SPOT_FRONT = /(靠前|前位|前侧|前半身|颈前|neck|front|fore|shoulder)/i
const SPOT_REAR = /(靠后|后位|后侧|后半身|臀|haunch|rear|hind|back half)/i
const SPOT_MIDDLE = /(中间|中部|middle|center)/i

function splitSentences(text) {
  return String(text || '')
    .split(/[。！!?？\n.]/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function mentionsBack(text) {
  const lower = text.toLowerCase()
  return BACK_KEYS.some((k) => lower.includes(k.toLowerCase()))
}

// 为每个角色生成可在子句里命中的指代词：全名 + CJK 尾词（末两字/末一字）。
// ASCII 名（如 PolarBear/CubA）不切尾词，避免 "B"/"r" 误匹配到其他名字里。
function buildNameAliases(names) {
  const map = new Map()
  const isCjk = (s) => /[一-龥]/.test(s)
  for (const n of names) {
    const aliases = new Set([n])
    if (isCjk(n)) {
      if (n.length >= 3) aliases.add(n.slice(-2))
      if (n.length >= 2) aliases.add(n.slice(-1))
    }
    for (const a of aliases) {
      if (a && !map.has(a)) map.set(a, n)
    }
  }
  return map
}

function escapeRegExp(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }

function findCarrierInText(text, aliasMap) {
  const lower = text.toLowerCase()
  for (const [alias, canonical] of aliasMap.entries()) {
    const re = new RegExp(escapeRegExp(alias.toLowerCase()) + "(的|'s|\\s+)?\\s*(背|back)")
    if (re.test(lower)) return canonical
  }
  for (const [alias, canonical] of aliasMap.entries()) {
    const re = new RegExp("(驮|骑|乘|riding|ride|carry|upon)\\s*" + escapeRegExp(alias.toLowerCase()))
    if (re.test(lower)) return canonical
  }
  return null
}

function detectSpot(text, rider) {
  const lower = text.toLowerCase()
  const idx = lower.indexOf(rider.toLowerCase())
  const window = idx >= 0 ? text.slice(Math.max(0, idx - 10), idx + 22) : text
  if (SPOT_FRONT.test(window)) return 'front'
  if (SPOT_REAR.test(window)) return 'rear'
  if (SPOT_MIDDLE.test(window)) return 'middle'
  return ''
}

function detectGrip(text, rider) {
  const lower = text.toLowerCase()
  const idx = lower.indexOf(rider.toLowerCase())
  const win = idx >= 0 ? text.slice(Math.max(0, idx - 8), idx + 22) : text
  if (/抓|握|攀|grip|hold|cling/i.test(win)) return /毛|fur|长毛/i.test(win) ? 'fur' : 'grip'
  return ''
}

// 解析 world_state_in / world_state_out 的 `@角色=方位·状态` token，返回 [{ name, state }]。
function parseWorldStateTokens(text) {
  const out = []
  for (const seg of String(text || '').split(/[；;]/)) {
    const m = seg.match(/@([^=：]+)\s*[=：]\s*(.+)/)
    if (m) out.push({ name: m[1].trim(), state: m[2].trim() })
  }
  return out
}

/**
 * 从 shot 文本 + world_state 解析承载关系。
 * @param {object} p
 * @param {string[]} p.characters  本镜出场角色名单（rider/carrier 必须命中其一）
 * @param {object} p.shot           shots 行
 * @param {Array}  [p.prevMounts]   上一相邻镜的 mounts（跨镜继承；当前镜明确下地则不继承）
 * @returns {Array<{rider:string,carrier:string,spot:string,grip:string,source:'text'|'world_state'|'inherit'}>}
 */
export function parseMountRelations({ characters = [], shot = {}, prevMounts = [] } = {}) {
  const names = (Array.isArray(characters) ? characters : [])
    .map((n) => String(n || '').trim())
    .filter(Boolean)
  if (names.length < 2) return []

  const texts = [
    shot.description,
    typeof shot.blocking_plan === 'string' ? shot.blocking_plan : '',
  ].filter(Boolean)

  const aliasMap = buildNameAliases(names)
  const mounts = []
  const seen = new Set()
  let lastCarrier = null

  function pushMount(rider, carrier, spot, grip, source) {
    if (!rider || !carrier || rider === carrier) return
    if (!names.includes(rider) || !names.includes(carrier)) return
    const key = `${rider}|${carrier}`
    if (seen.has(key)) return
    seen.add(key)
    mounts.push({ rider, carrier, spot: spot || '', grip: grip || '', source })
  }

  // 1) 常规文本句解析（description / description_en）
  for (const text of texts) {
    for (const sentence of splitSentences(text)) {
      if (!mentionsBack(sentence)) {
        // 预热：句里提到某角色 + 行进动词 → 记为最近 carrier（供下一句无明确 carrier 时沿用）
        for (const [alias, canonical] of aliasMap.entries()) {
          if (sentence.includes(alias) && /(walk|stand|carry|lead|turn|move|驮|行|走|站|转)/i.test(sentence)) {
            lastCarrier = canonical
          }
        }
        continue
      }
      let carrier = findCarrierInText(sentence, aliasMap)
      if (carrier) lastCarrier = carrier
      else carrier = lastCarrier
      if (!carrier) continue
      for (const [alias, canonical] of aliasMap.entries()) {
        if (canonical === carrier) continue
        if (sentence.includes(alias)) pushMount(canonical, carrier, detectSpot(sentence, canonical), detectGrip(sentence, canonical), 'text')
      }
    }
  }

  // 2) world_state_in/out 的 @token 解析：状态里含骑乘证据 → 该角色为 rider（carrier 用最近 carrier）
  for (const ws of [shot.world_state_in, shot.world_state_out]) {
    for (const { name, state } of parseWorldStateTokens(ws)) {
      if (!names.includes(name)) continue
      if (!MOUNT_EVIDENCE.test(state)) continue
      // 该角色在抓承载者的毛/伏在背上 → rider；carrier 取最近 carrier 或文本里出现的非 rider 角色
      const carrier = lastCarrier || names.find((n) => n !== name)
      if (carrier) pushMount(name, carrier, detectSpot(state, name), detectGrip(state, name), 'world_state')
    }
  }

  // 3) 跨镜继承：上一镜的 rider 默认延续骑乘，除非当前镜文本明确下地。
  const dismountedHere = [shot.description, shot.world_state_in, shot.world_state_out]
    .filter(Boolean).some((t) => DISMOUNT_EVIDENCE.test(String(t)))
  if (!dismountedHere) {
    for (const pm of (Array.isArray(prevMounts) ? prevMounts : [])) {
      if (!names.includes(pm.rider) || !names.includes(pm.carrier)) continue
      pushMount(pm.rider, pm.carrier, pm.spot, pm.grip, 'inherit')
    }
  }

  // 4) 后处理：当前镜明确出现「下地/dismounted」证据时，移除所有 mount（该镜 rider 已落地）。
  if (dismountedHere) {
    for (let i = mounts.length - 1; i >= 0; i--) mounts.splice(i, 1)
  }

  return mounts
}
