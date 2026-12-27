// 进镜态补全（2026-12-09 ep51 真实生成实测）
// 非段首镜「同场即继承上镜收尾画面」时，上镜若是特写或插入镜，收尾画面只写了被特写的对象，
// 本镜入画的其他角色在继承文本里根本不存在（实测：1-3 的开场态是上一镜门缝里小狗的鼻头，
// 2-5 是一条门缝，3-10 是捂着屁股的一二），开场态于是与本镜要拍的画面无关。
// 这里按「一个事实一份记录」补全：继承文本原样保留；对本镜入画、但继承文本里没有以其为主语
// 条目的角色，从同场更早的镜头里找回其最近一次收尾状态补在后面；更早镜头里也没有时用本段
// 调度卡的开场站位。只认「条目开头是该角色名」的句子——「朝向布布」「递在一二胸前」这类
// 把别人当宾语提到的句子不算对方的状态。只补角色条目，不补光位（旧镜光位按旧机位写，未必适用本镜）。

function splitClauses(text) {
  return String(text || '').split(/(?<=[；。])/).map((clause) => clause.trim()).filter(Boolean)
}

function isSubjectClause(clause, name) {
  return clause.replace(/^@/, '').startsWith(name)
}

function stateClauses(text, name) {
  return splitClauses(text)
    .filter((clause) => isSubjectClause(clause, name))
    .map((clause) => clause.replace(/（画面外）/g, '').replace(/[；。\s]+$/, ''))
    .join('；')
}

export function completeCarriedState(carried, characters = [], history = [], planInitial = '') {
  const base = String(carried || '').trim()
  if (!base) return ''
  const names = [...new Set((characters || []).map((name) => String(name || '').trim()).filter(Boolean))]
  const baseClauses = splitClauses(base)
  const missing = names.filter((name) => !baseClauses.some((clause) => isSubjectClause(clause, name)))
  if (!missing.length) return base
  // 收尾态末尾的平台静止锚（Standing still.）只属于上一镜的末帧，不带到补全后的文本中间。
  const parts = [base.replace(/\s*Standing still\.\s*$/i, '').replace(/[；。\s]+$/, '')]
  for (const name of missing) {
    let found = ''
    for (let i = history.length - 1; i >= 0 && !found; i -= 1) {
      const earlier = history[i] || {}
      found = stateClauses(earlier.worldStateOut || earlier.world_state_out || '', name)
    }
    if (!found) found = stateClauses(planInitial, name)
    if (found) parts.push(found)
  }
  return parts.join('；')
}
