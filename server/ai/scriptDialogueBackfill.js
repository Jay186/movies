// 剧本台词确定性回填（生成收口 · 零 LLM）
//
// 职责：模型生成分镜后，把「剧本里有、分镜里没有」的台词**程序化补进本场最合适的镜**。
// 这不是某一个剧本的补丁，而是「剧本台词 → 分镜」链路的通用承接机制：
//   · 剧本是唯一事实源，台词零擅删是硬规则；
//   · 模型只负责镜头设计，不负责“决定哪句台词可以丢”；
//   · 回填发生在 contractCheck / repairOnContract 之前，让 SCRIPT_DIALOGUE_DROPPED
//     从“重跑且不保证收敛”变成“零 token 确定性收敛”。
//
// 与校验侧的关系：提取 / 归一化 / 对位 / 承接匹配全部复用 scriptBlocks.js 的同一份实现，
// 本模块只做“把缺失台词放进哪个镜”的调度决策，不做第二套判据。
import {
  parseScriptSceneBlocks,
  extractScriptDialogue,
  matchScriptBlock,
  normDialogueText,
  dialogueTextMatches,
} from './scriptBlocks.js'
import { parseDialogue } from './dialogue.js'
import { config } from '../config.js'
import { measureDialogueLine, scheduleDialogue } from './dialogueTiming.js'

const round3 = (n) => Math.round(Number(n) * 1000) / 1000

// 兼容生成期内存态（驼峰）与库读态（下划线）两种字段名，
// 让回填不只服务生成路径，也能被扫描 / 修复路径直接复用。
const fieldOf = (obj, ...keys) => {
  for (const key of keys) {
    if (obj?.[key] !== undefined && obj?.[key] !== null) return obj[key]
  }
  return undefined
}

// 与生成落库同一规划语速和错峰规则，未声明收口时也不能挤掉已有台词。
const nextAvailableStart = (shot) => {
  const start = Number(fieldOf(shot, 'startTime', 'start_time')) || 0
  const lines = scheduleDialogue(shot?.dialogue, { shotStart: start, duration: Number(shot.duration) || Infinity })
  const lastEnd = lines.reduce((end, line) => Math.max(end, line.endTime), start)
  return round3(lastEnd > start ? lastEnd + config.storyboard.speechLineGapSec : start)
}

const availableSeconds = (shot) => {
  const end = Number(fieldOf(shot, 'endTime', 'end_time')) || 0
  return Math.max(0, round3(end - nextAvailableStart(shot)))
}

const nameArrayOf = (value) => {
  if (Array.isArray(value)) return value
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value || '[]')
      return Array.isArray(parsed) ? parsed : []
    } catch { return [] }
  }
  return []
}

const speakerInShot = (shot, speaker) => {
  const name = String(speaker || '').trim()
  if (!name) return false
  return nameArrayOf(shot?.characters).some((c) => {
    const cn = String(c || '').trim()
    return cn && (cn.includes(name) || name.includes(cn))
  })
}

// 目标镜号推断：用“已承接台词”做锚点，在缺失台词的前后锚之间做线性插值。
// 没有锚点时退化为场的中间镜；只有前锚补后段、只有后锚补前段。
const targetShotIndexOf = (wantedIndex, anchors, shotCount) => {
  if (!anchors.length) return Math.floor(shotCount / 2)
  const prev = [...anchors].reverse().find((a) => a.wantedIndex < wantedIndex)
  const next = anchors.find((a) => a.wantedIndex > wantedIndex)
  if (prev && next) {
    if (next.shotIndex <= prev.shotIndex) return prev.shotIndex
    const ratio = (wantedIndex - prev.wantedIndex) / (next.wantedIndex - prev.wantedIndex)
    const idx = prev.shotIndex + Math.round(ratio * (next.shotIndex - prev.shotIndex))
    return Math.min(Math.max(idx, prev.shotIndex), next.shotIndex)
  }
  if (prev) return Math.min(shotCount - 1, prev.shotIndex + 1)
  if (next) return Math.max(0, next.shotIndex - 1)
  return Math.floor(shotCount / 2)
}

// 选镜评分：离目标镜越近越好、说话人已在镜内更好、装得下最好；
// 全场都装不下时仍选“剩余时间最大”的那一镜——台词零擅删优先于时长完美。
const chooseShotForLine = (shots, targetIndex, line) => {
  if (!shots.length) return null
  const lineSec = measureDialogueLine(line).planSeconds
  let best = null
  let bestScore = Infinity
  for (const [idx, shot] of shots.entries()) {
    const avail = availableSeconds(shot)
    const fits = avail >= lineSec + 0.05
    const distance = Math.abs(idx - targetIndex)
    const score = distance * 10
      + (speakerInShot(shot, line.speaker) ? 0 : 5)
      + (fits ? 0 : 1000)
      - avail
    if (score < bestScore) {
      bestScore = score
      best = { shot, index: idx, fits, available: avail, lineSec }
    }
  }
  return best
}

export function backfillScriptDialogue(storyboard, script) {
  const blocks = parseScriptSceneBlocks(script)
  const scenes = Array.isArray(storyboard?.scenes) ? storyboard.scenes : []
  if (!blocks.length || !scenes.length) return { filled: 0, details: [] }

  const details = []
  for (const [sceneIdx, scene] of scenes.entries()) {
    const shots = Array.isArray(scene?.shots) ? scene.shots : []
    if (!shots.length) continue

    const matched = matchScriptBlock(scene, blocks, sceneIdx)
    if (!matched) continue

    const wanted = extractScriptDialogue(matched.block.text)
    if (!wanted.length) continue

    // 1) 汇总本场已有台词（按镜序 + 镜内顺序），作为承接判定的“实际集”
    const got = []
    for (const [shotIdx, shot] of shots.entries()) {
      for (const [lineIdx, d] of parseDialogue(shot?.dialogue).entries()) {
        const key = normDialogueText(d?.text)
        if (key) got.push({ shotIndex: shotIdx, gotIndex: got.length, lineIdx, key })
      }
    }

    // 2) 顺序对齐：为每句“已承接”的剧本台词找最早的未消费命中，作为插值锚点
    const anchors = []
    let cursor = 0
    for (const [wi, w] of wanted.entries()) {
      const key = normDialogueText(w.text)
      if (!key) continue
      const hit = got.slice(cursor).find((g) => dialogueTextMatches(g.key, key))
      if (!hit) continue
      anchors.push({ wantedIndex: wi, shotIndex: hit.shotIndex })
      cursor = hit.gotIndex + 1
    }

    // 3) 找出“剧本有、分镜无”的台词，逐句补进最合适的镜
    for (const [wi, w] of wanted.entries()) {
      const key = normDialogueText(w.text)
      if (!key) continue
      if (got.some((g) => dialogueTextMatches(g.key, key))) continue

      const targetIndex = targetShotIndexOf(wi, anchors, shots.length)
      const chosen = chooseShotForLine(shots, targetIndex, w)
      if (!chosen) continue

      const shot = chosen.shot
      if (!Array.isArray(shot.dialogue)) shot.dialogue = parseDialogue(shot.dialogue)

      const startTime = nextAvailableStart(shot)
      const lineSec = measureDialogueLine(w).planSeconds
      shot.dialogue.push({
        character: String(w.speaker || ''),
        tone: String(w.tone || ''),
        text: String(w.text || ''),
        startTime,
        endTime: round3(startTime + lineSec),
        offscreen: !speakerInShot(shot, w.speaker),
      })

      details.push({
        sceneIndex: sceneIdx,
        sceneTitle: String(scene?.title || ''),
        shotNumber: String(fieldOf(shot, 'shotNumber', 'shot_number') || ''),
        speaker: String(w.speaker || ''),
        text: String(w.text || ''),
        fits: chosen.fits,
        available: chosen.available,
        lineSec,
      })
    }
  }

  return { filled: details.length, details }
}
