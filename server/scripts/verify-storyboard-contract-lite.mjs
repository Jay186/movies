import Database from 'better-sqlite3';
import { stateAnchorRequirements } from '../ai/storyboardContractValidator.js';
import { filterOffscreenStateEntries } from '../ai/videoSemantics.js';

// 轻量契约自检：空间证据（validateSpace 同源逻辑）、末帧状态锚点、台词时间窗重叠。
// 用法：node scripts/verify-storyboard-contract-lite.mjs [episodeId]
// 退出码 0 = 全部通过；1 = 存在必修项。
const EP = Number(process.argv[2]) || 41;
const db = new Database('D:/AI短剧开发平台/server/data.db', { readonly: true });

const textOf = (shot, ...keys) => {
  for (const k of keys) {
    const v = shot[k];
    if (v !== undefined && v !== null && String(v).trim() !== '') return String(v);
  }
  return '';
};

// 与 ai/storyboardContractValidator.js:285-316 逐行同逻辑（修改校验器时需同步此处）。
function validateSpace(shot) {
  const issues = [];
  const type = textOf(shot, 'spaceType', 'space_type');
  const evidence = textOf(shot, 'spaceEvidence', 'space_evidence');
  if (!type || !evidence) { issues.push('SPACE_PAIR_REQUIRED'); return issues; }
  if (!/^(S[1-4]|O[12]|X)$/.test(type)) { issues.push('SPACE_TYPE_INVALID'); return issues; }
  const constrainedRe = /(夹持|夹住|狭窄|窄道|窄巷|狭道|逼仄|只容|仅容|勉强|有遮挡|半封闭|围合|受限|闭塞|壁障|密不透风|压迫|两侧.*(?:墙|建筑|崖|壁)|头顶.*树冠|岩壁|崖壁|峭壁|山壁|陡壁)/i;
  const constrained = String(evidence).split(/[，。；;,.]/).some((clause) => {
    const m = clause.match(constrainedRe);
    if (!m) return false;
    if (/^(?:围合|环抱|环绕|围绕)$/.test(m[1]) && /视野开阔|无遮挡|开敞|露天|无顶棚/.test(evidence)) return false;
    const before = clause.slice(Math.max(0, m.index - 6), m.index);
    return !/(?:无|未|不|没|毫无|并无)[^，。；]{0,4}$/.test(before) && !/没有[^，。；]*、$/.test(before);
  });
  if (type === 'O1' && constrained) issues.push('SPACE_EVIDENCE_CONTRADICTION');
  if (type === 'O2' && !constrained) issues.push('SPACE_EVIDENCE_WEAK');
  return issues;
}

const rows = db.prepare(
  `SELECT s.id, s.shot_number, s.version, s.space_type, s.space_evidence, s.world_state_out, s.final_frame, s.dialogue
   FROM shots s JOIN storyboard_scenes ss ON ss.id = s.storyboard_scene_id
   WHERE ss.episode_id = ? ORDER BY s.id`
).all(EP);

let pair = 0, weak = 0, contra = 0, ff = 0, overlap = 0;
for (const r of rows) {
  const sp = validateSpace(r);
  pair += sp.filter(x => x === 'SPACE_PAIR_REQUIRED').length;
  weak += sp.filter(x => x === 'SPACE_EVIDENCE_WEAK').length;
  contra += sp.filter(x => x === 'SPACE_EVIDENCE_CONTRADICTION').length;

  const ffText = String(r.final_frame || '');
  const out = String(r.world_state_out || '');
  let missing = [];
  if (ffText && out) {
    missing = stateAnchorRequirements(filterOffscreenStateEntries(out))
      .filter(({ pattern }) => !pattern.test(ffText)).map(({ name }) => name);
  }
  if (missing.length) ff++;

  let ol = '';
  try {
    const ws = JSON.parse(r.dialogue || '[]')
      .filter(d => d.startTime !== undefined)
      .map(d => ({ t: d.startTime, end: d.endTime, c: d.character }))
      .sort((a, b) => a.t - b.t);
    for (let i = 1; i < ws.length; i++) if (ws[i].t < ws[i - 1].end - 0.001) { ol = `${ws[i - 1].c}/${ws[i].c}`; overlap++; }
  } catch {}

  if (sp.length || missing.length || ol) {
    console.log(`${r.shot_number} | ${r.space_type} | ${sp.join(',') || '-'} | ff_missing=${missing.join(',') || '-'} | overlap=${ol || '-'}`);
  }
}
console.log(`episode=${EP} shots=${rows.length}`);
console.log(`SPACE_PAIR_REQUIRED=${pair} SPACE_EVIDENCE_WEAK=${weak} SPACE_EVIDENCE_CONTRADICTION=${contra} FINAL_FRAME_STATE_MISMATCH=${ff} DIALOGUE_OVERLAP=${overlap}`);
db.close();
process.exit(pair + weak + contra + ff + overlap > 0 ? 1 : 0);
