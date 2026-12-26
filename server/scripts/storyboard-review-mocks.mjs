// 回归测试专用：替换收费应答，保留真实语义复核输入、证据解析和逐镜覆盖校验。
export const semanticReviewTasks = new Set(['storyboard-source-prepare', 'storyboard-plan-review', 'storyboard-creative-review'])

export function semanticMockReply(messages, options) {
  const task = options.usageContext?.task
  if (!semanticReviewTasks.has(task)) return undefined
  const input = JSON.parse(messages.at(-1).content)
  if (task === 'storyboard-source-prepare') {
    if (!Array.isArray(input.beats) || !input.beats.length) throw new Error('mock准备必须收到真实的待准备拍点')
    return JSON.stringify({ beats: input.beats.map((beat) => ({ ordinal: beat.ordinal, facts: [],
      emptyReason: '本回归显式mock空候选，仅验证准备/复核管道，不验证真实语义抽取质量' })) })
  }
  if (!Array.isArray(input.sources) || !input.sources.some((source) => source.kind === 'script')
    || !Array.isArray(input.candidate?.shots) || !input.candidate.shots.length) throw new Error('mock复核必须收到原文来源与全部真实候选镜头')
  return JSON.stringify({ verdict: 'pass', reviewedShots: input.candidate.shots.map((shot) => shot.shotNumber), issues: [] })
}

// 旧测试快照只补新增的来源元数据，不清空或改写事件语义/动作/时间/状态。
export function fixturePlanSources(plan, beats = []) {
  const result = structuredClone(plan)
  for (const segments of [result.segments, result.alternativeSegments].filter(Array.isArray)) {
    for (const shot of segments.flatMap((segment) => segment.shots || [])) {
      const ordinals = shot.scriptBeatIds?.length ? shot.scriptBeatIds : beats.filter((beat) =>
        String(shot.scriptSpan || '').includes(beat.sourceText) || String(beat.sourceText).includes(String(shot.scriptSpan || '').trim())).map((beat) => beat.ordinal)
      if (!shot.scriptBeatIds?.length) shot.scriptBeatIds = ordinals
      for (const event of shot.timingPlan?.events || []) {
        event.sourceRefs ??= ordinals.map((beatOrdinal) => ({ beatOrdinal }))
        if (['action', 'hold'].includes(event.kind)) event.subjects ??= shot.actionIntent?.subject
          ? [shot.actionIntent.subject] : [...(shot.characters || [])]
      }
    }
  }
  return result
}
