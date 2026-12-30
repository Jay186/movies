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

// 主语短句判定：允许「画面偏右的沈青梧蹲在…」「前景中的小福子站在…」这类带位置/景别修饰的主语
// （旧实现只认句首第 0 个字是角色名，把「画面偏右的沈青梧…」误判为未提及，又从调度卡补一条段首旧站位，
// 造成同一开场态里朝向/动作自相矛盾）。
// 宾语仍不算主语：取角色名前最后一个逗号后的片段，若以「的」结尾且不含动作/介词字，才算位置修饰主语；
// 「朝向沈青梧」「递在一二胸前」不以「的」结尾，仍判为宾语照常补全。
const NON_SUBJECT_PREFIX_RE = /[朝向往对跟和同与把被给递看望指站蹲坐立走躺跑靠说问喊答]/
function isSubjectClause(clause, name) {
  const target = String(name || '').trim()
  if (!target) return false
  const text = String(clause || '').replace(/@/g, '')
  const idx = text.indexOf(target)
  if (idx < 0) return false
  const before = text.slice(0, idx)
  const lastSeg = before.slice(before.lastIndexOf('，') + 1).replace(/[\s·]/g, '')
  if (lastSeg === '') return true
  return /^[一-龥A-Za-z0-9]{1,14}的$/.test(lastSeg) && !NON_SUBJECT_PREFIX_RE.test(lastSeg)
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
