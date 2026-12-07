// レスポンダーの最初のビッド（メジャーのレイズ）の反実仮想：同じ配りで最初の応答だけを入れ替え、その後はAIに続けさせて、
// 最終コントラクトの得点（ダブルダミー）を比べる。どの手でどのレイズが良いかを、ダミーポイント・形ごとに集計する
//   node tools/raisecf.js データ.jsonl... [--engine=フォルダ]（tools/raisedata.js の出力）
const fs = require('fs'), path = require('path');
const args = process.argv.slice(2);
const flag = n => { const a = args.find(x => x.startsWith('--' + n + '=')); return a ? a.split('=')[1] : null; };
const files = args.filter(a => !a.startsWith('--'));
const E = require(flag('engine') ? path.resolve(flag('engine'), 'engine.js') : '../web/engine.js');
const S = require('../web/score.js');
const SEATS = ['N', 'E', 'S', 'W'], SUITS = ['S', 'H', 'D', 'C'];
const imp = d => Math.sign(d) * S.imps(Math.abs(d));
const rows = [];
for (const f of files) for (const l of fs.readFileSync(f, 'utf8').split('\n')) if (l.trim()) rows.push(JSON.parse(l));
const LAD = { H: { '2M': '2H', weak: '3H', s68: '2N', r910: '3C', r1112: '3D', s1215: '3S', gf: '2S', game: '4H' }, S: { '2M': '2S', weak: '3S', s68: '3C', r910: '3D', r1112: '3H', s1215: '3N', gf: '2N', game: '4S' } };
function finish(hands, auction) {
  const a = auction.slice();
  while (!E.isOver(a) && a.length < 40) {
    const seat = SEATS[a.length % 4];
    a.push(seat === 'E' || seat === 'W' ? 'P' : E.chooseCall(hands[seat], a, 'N').call);
  }
  return a;
}
const out = [];
for (const d of rows) {
  const hands = E.pbnToDeal(d.pbn), M = d.M, o = d.o, r = o === 'N' ? 'S' : 'N';
  const hr = E.evaluate(hands[r]);
  if (hr.len[M] < 3) continue;
  const pre = Array(d.pre).fill('P');
  const a0 = finish(hands, [...pre, '1' + M]);
  const ri = pre.length + 2;
  if (a0[ri - 1] !== 'P') continue; // 東西はパスのはず
  const actual = a0[ri];
  const res = {};
  for (const [k, call] of Object.entries(LAD[M])) {
    const a = call === actual ? a0 : finish(hands, [...pre, '1' + M, 'P', call]);
    const c = E.contractOf(a, 'N');
    if (!c) { res[k] = 0; continue; }
    const t = c.strain === M ? d.tM : c.strain === 'N' ? d.tN : null;
    if (t == null) { res[k] = null; continue; }
    // 得点は南北から
    const ns = c.declarer === 'N' || c.declarer === 'S';
    res[k] = (ns ? 1 : -1) * S.scoreOf(c, t, false);
  }
  const act = Object.entries(LAD[M]).find(([, c]) => c === actual);
  out.push({ M, hr, ho: E.evaluate(hands[o]), dp: hr.dp(M, 5), actual: act ? act[0] : actual, res });
}
// 集計：実際の応答と比べた各候補のIMPの平均（ダミーポイントの区切りごと）
const KINDS = ['2M', 'weak', 's68', 'r910', 'r1112', 's1215', 'gf', 'game'];
const table = (title, list, keyOf) => {
  console.log(`\n## ${title}`);
  console.log('| 区切り | 局数 | 今のAIの応答 | ' + KINDS.join(' | ') + ' |');
  console.log('|---|---|---|' + KINDS.map(() => '---').join('|') + '|');
  const by = {};
  for (const x of list) { const k = keyOf(x); if (k == null) continue; (by[k] = by[k] || []).push(x); }
  for (const k of Object.keys(by).sort((a, b) => (Number(a) - Number(b)) || (a < b ? -1 : 1))) {
    const g = by[k]; if (g.length < 20) continue;
    const acts = {}; for (const x of g) acts[x.actual] = (acts[x.actual] || 0) + 1;
    const actTxt = Object.entries(acts).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([a, n]) => `${a} ${Math.round(100 * n / g.length)}%`).join(', ');
    const cells = KINDS.map(kd => {
      const v = g.filter(x => x.res[kd] != null && x.res[x.actual] != null);
      if (!v.length) return '-';
      const m = v.reduce((t, x) => t + imp(x.res[kd] - x.res[x.actual]), 0) / v.length;
      return (m >= 0 ? '+' : '') + m.toFixed(2);
    });
    console.log(`| ${k} | ${g.length} | ${actTxt} | ${cells.join(' | ')} |`);
  }
};
const sup4 = out.filter(x => x.hr.len[x.M] >= 4);
table('4枚以上サポート：レスポンダーのダミーポイントごと（今のAIの応答と比べた平均IMP）', sup4, x => Math.floor(x.dp));
table('4333の4枚サポート：HCPごと', sup4.filter(x => x.hr.pattern === '4333'), x => Math.floor(x.hr.adj));
table('4枚サポートでシングルトン・ボイドあり：ダミーポイントごと', sup4.filter(x => SUITS.some(s => x.hr.len[s] <= 1)), x => Math.floor(x.dp));
table('4枚サポートでサイドに6枚以上：ダミーポイントごと', sup4.filter(x => SUITS.some(s => s !== x.M && x.hr.len[s] >= 6)), x => Math.floor(x.dp / 2) * 2);
table('3枚サポート：ダミーポイントごと', out.filter(x => x.hr.len[x.M] === 3), x => Math.floor(x.dp));
