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

// 段内非首镜的承接文本去取景说法（2026-12-18 第 51 集出片稿实证）。
// 同场承接的开场态 = 上镜末帧原文，其中「画面左侧 / 画面中央」「背对镜头 / 正对镜头」
// 「暖白光自画面正前方…打来」都是按**上一镜机位**写的；新镜机位与景别已换，照搬会与本镜
// 画面描述互相矛盾（实测 1-4：脸部正面特写的开场态写着「身体在画面右侧边缘背对镜头」）。
// 只在后面提醒「取景不带入」不够——画面模型会把写出来的内容照着演，故在翻译前删掉：
//   ① 光位条目整条去掉（段首另有统一的场景光照声明，旧镜光位不适用新机位）；
//   ② 其余条目去掉取景词，保留姿态、接触、持物与朝向场景物体的朝向（面朝前方的瓷砖墙）；
//   ③ 去掉后只剩「朝」「在」等残缺半截的短句整句去掉，不把残句交给翻译。
// 只供段内非首镜、无存量结构的文本路径使用；段首镜的调度卡开场位不经过这里。
// 条目以「；」分隔，短句以「，」分隔，与 completeCarriedState 同口径。
const CARRIED_LIGHT_RE = /^[^，,；;]{0,12}?光(?:自|从)/
const CARRIED_FACING_CAM_RE = /(?:侧|斜)?(?:背对镜头|正对镜头|面对镜头|对着镜头|面朝镜头|朝向镜头|朝镜头)/g
// 取景位置。「画面外 / 不在画面内」是在场声明，不是取景位置；「飞出画面」是离场事实，下一镜
// 要靠它知道角色已经不在场——都不匹配（「探进画面左侧」这类「进」是动作趋向，照常处理）。
const CARRIED_LOC = '(?<!出)画面(?!外|内)(?:正|偏)?(?:左|右|上|下|中|一侧|两侧)?(?:侧|边缘|缘|方|前|后|上|下|央|部){0,2}(?:偏(?:左|右|上|下))?'
// 先删「从画面右侧伸进来」「朝画面一侧看去」这类带动作方向的整段，再删单独的位置词。
const CARRIED_FRAME_MOTION_RE = new RegExp(`(?:从|朝|向|往)${CARRIED_LOC}?的?(?:(?:伸|探|递|走|跑|飞|冲|跳|跌|滚|落|挤|扑|穿|飘|流|移|滑|爬|退|扔|抛|甩)(?:进|过|出|来|去|回|上|下)(?:来|去)?|看去|望去|转去)`, 'g')
const CARRIED_FRAME_LOC_RE = new RegExp(CARRIED_LOC + '的?', 'g')
// 残缺判定：短句只剩「朝 / 在」等悬空介词，或「朝看」「向望」这类断了宾语的动词。
// 「…的方向」结尾的「向」是名词的一部分，不算悬空介词（实测：「抬着头朝向画面左侧马桶的方向」
// 删位置词后本应留下「抬着头朝向马桶的方向」，旧判定把它当成悬空介词整句丢弃）。
const CARRIED_DANGLING_PREP_RE = /(?<!方)(?:停|站|坐|躺|蹲|趴|留|悬|浮|立)?(?:朝|向|往|在|到|从)$/
const CARRIED_DANGLING_VERB_RE = /(?:朝|向)(?:看|望|转|偏)/
// 取景动作整段删掉后，若剩下的短句不含任何状态标记（着 / 了 / 过 / 在 / 是 / 有），
// 它只是一个光秃主语或几个名词的并排（「两个黑色圆点眼朝画面一侧看去」→「两个黑色圆点眼」），
// 不成句，也不保留。
const CARRIED_PREDICATE_RE = /[着了过在是有]/

export function stripCarriedFraming(text) {
  const raw = String(text || '').replace(/\s*Standing still\.\s*$/i, '').trim()
  if (!raw) return ''
  const out = []
  for (const clause of raw.split(/[；;]/).map((s) => s.trim()).filter(Boolean)) {
    if (CARRIED_LIGHT_RE.test(clause)) continue
    const kept = []
    for (const part of clause.split(/[，,]/)) {
      const noFacing = part.replace(CARRIED_FACING_CAM_RE, '')
      const noMotion = noFacing.replace(CARRIED_FRAME_MOTION_RE, '')
      const p = noMotion.replace(CARRIED_FRAME_LOC_RE, '').replace(/[。]+\s*$/, '').trim()
      if (!p) continue
      // 本短句删过取景内容（位置词 / 朝向镜头 / 取景动作都算）
      const removed = noMotion.replace(CARRIED_FRAME_LOC_RE, '') !== part
      // 残缺只可能是删取景内容造成的；没删过内容的短句（「还没有碰到」）不做残缺判定。
      if (removed && CARRIED_DANGLING_VERB_RE.test(p)) continue
      if (noMotion !== noFacing && !CARRIED_PREDICATE_RE.test(p)) continue
      if (removed && CARRIED_DANGLING_PREP_RE.test(p)) {
        // 「一二的脸停在画面中央，正对镜头，ω形小嘴张着」：位置词删掉后主语会一起丢失，
        // 若它还是本条目第一个短句，只留主语部分（一二的脸），后面的表情短句才有归属。
        const stub = p.replace(CARRIED_DANGLING_PREP_RE, '').trim()
        if (!kept.length && stub.length >= 2) kept.push(stub)
        continue
      }
      kept.push(p)
    }
    if (kept.length) out.push(kept.join('，'))
  }
  return out.length ? out.join('；') + '。' : ''
}
