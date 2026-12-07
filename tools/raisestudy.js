// メジャーのレイズの分析：tools/raisedata.js のデータ（ダブルダミーのトリック数）で、
//   1) 2人のダミーポイントの合計とトリック数の関係（較正）、手の形・スートの質ごとのずれ（何点分の過大評価か）
//   2) レイズの種類ごとに、オープナーのゲームの判断（3Mか4Mか など）のIMPの得失
//   3) スラムの判断
//   node tools/raisestudy.js データ.jsonl... [--engine=フォルダ] [--out=report.md]
const fs = require('fs'), path = require('path');
const args = process.argv.slice(2);
const flag = n => { const a = args.find(x => x.startsWith('--' + n + '=')); return a ? a.split('=')[1] : null; };
const files = args.filter(a => !a.startsWith('--'));
const E = require(flag('engine') ? path.resolve(flag('engine'), 'engine.js') : '../web/engine.js');
const S = require('../web/score.js');
const rows = [];
for (const f of files) for (const l of fs.readFileSync(f, 'utf8').split('\n')) if (l.trim()) rows.push(JSON.parse(l));
const SEATS = ['N', 'E', 'S', 'W'], SUITS = ['S', 'H', 'D', 'C'];
const imp = d => Math.sign(d) * S.imps(Math.abs(d));
const sc = (lv, st, t) => S.scoreOf({ level: lv, strain: st, doubled: 0 }, t, false);

function classify(M, r1) {
  const L = M === 'H' ? { weak: '3H', s68: '2N', r910: '3C', r1112: '3D', s1215: '3S', gf: '2S', spl: ['3N', '4C', '4D'] }
    : { weak: '3S', s68: '3C', r910: '3D', r1112: '3H', s1215: '3N', gf: '2N', spl: ['4C', '4D', '4H'] };
  for (const k of ['weak', 's68', 'r910', 'r1112', 's1215', 'gf']) if (L[k] === r1) return k;
  if (L.spl.includes(r1)) return 'spl';
  if (r1 === '2' + M) return '2M';
  if (r1 === '4' + M) return '4M';
  if (r1 === '1N') return '1N';
  return 'other';
}
const recs = [];
for (const d of rows) {
  const hands = E.pbnToDeal(d.pbn);
  const { auction, steps } = E.autoAuction(hands, 'N');
  const { seq } = E.analyze(auction, 'N');
  if (seq[0] !== '1' + d.M) continue;
  const M = d.M, o = d.o, r = o === 'N' ? 'S' : 'N';
  const ho = E.evaluate(hands[o]), hr = E.evaluate(hands[r]);
  const c = E.contractOf(auction, 'N');
  const t = c && c.strain === M ? d.tM : c && c.strain === 'N' ? d.tN : null;
  const ourSteps = steps.filter(s => s.seat === 'N' || s.seat === 'S');
  recs.push({ d, M, ho, hr, seq, auction, c, t, kind: classify(M, seq[1]), steps: ourSteps,
    opDP: ho.dp(M, hr.len[M] >= 4 ? 4 : 3), rsDP: hr.dp(M, 5) });
}
const out = [];
const P = (...a) => out.push(a.join(' '));
const pct = (a, n) => n ? (100 * a / n).toFixed(0) + '%' : '-';
P(`# メジャーのレイズの分析（${recs.length}局、ダブルダミー、ノンバル）`);
P('');
// ---- 1) 較正 ----
P('## 1. 2人のダミーポイントの合計とトリック数');
P('オープナーはパートナーの枚数（3枚／4枚以上）で dp(M)、レスポンダーは dp(M,5)。');
P('');
P('| 合計 | 局数 | 平均トリック | 10トリック以上 | 12トリック以上 |');
P('|---|---|---|---|---|');
const byTot = {};
for (const x of recs) { const k = Math.floor(x.opDP + x.rsDP); (byTot[k] = byTot[k] || []).push(x); }
for (const k of Object.keys(byTot).map(Number).sort((a, b) => a - b)) {
  const a = byTot[k]; if (a.length < 20) continue;
  P(`| ${k} | ${a.length} | ${(a.reduce((t, x) => t + x.d.tM, 0) / a.length).toFixed(2)} | ${pct(a.filter(x => x.d.tM >= 10).length, a.length)} | ${pct(a.filter(x => x.d.tM >= 12).length, a.length)} |`);
}
// ---- 回帰：トリック ~ 合計 + 特徴 ----
const feats = {
  'オープナー6枚以上': x => x.ho.len[x.M] >= 6,
  'オープナー6枚以上で弱い（AKQが1枚以下）': x => x.ho.len[x.M] >= 6 && x.ho.top3(x.M) <= 1,
  'オープナー6421': x => x.ho.pattern === '6421',
  'オープナー6331・6322': x => x.ho.pattern === '6331' || x.ho.pattern === '6322',
  'オープナー5431・5440': x => x.ho.pattern === '5431' || x.ho.pattern === '5440',
  'オープナー5521・5530': x => x.ho.pattern === '5521' || x.ho.pattern === '5530',
  'オープナー5332': x => x.ho.pattern === '5332',
  'オープナーのMが弱い（AKQが0枚）': x => x.ho.top3(x.M) === 0,
  'レスポンダー3枚': x => x.hr.len[x.M] === 3,
  'レスポンダー4333': x => x.hr.len[x.M] === 4 && x.hr.pattern === '4333',
  'レスポンダー4432': x => x.hr.len[x.M] === 4 && x.hr.pattern === '4432',
  'レスポンダー4枚でシングルトン・ボイド': x => x.hr.len[x.M] === 4 && SUITS.some(s => x.hr.len[s] <= 1),
  'レスポンダー5枚以上': x => x.hr.len[x.M] >= 5,
  'レスポンダーのA2枚以上（4333）': x => x.hr.len[x.M] === 4 && x.hr.pattern === '4333' && SUITS.filter(s => x.hr.hand[s].includes('A')).length >= 2,
};
const names = Object.keys(feats);
function ols(X, y) {
  const k = X[0].length, A = Array.from({ length: k }, () => Array(k + 1).fill(0));
  for (let i = 0; i < X.length; i++) for (let a = 0; a < k; a++) { for (let b = 0; b < k; b++) A[a][b] += X[i][a] * X[i][b]; A[a][k] += X[i][a] * y[i]; }
  for (let i = 0; i < k; i++) { let p = i; for (let j = i + 1; j < k; j++) if (Math.abs(A[j][i]) > Math.abs(A[p][i])) p = j; [A[i], A[p]] = [A[p], A[i]];
    for (let j = 0; j < k; j++) if (j !== i) { const f = A[j][i] / A[i][i]; for (let m = i; m <= k; m++) A[j][m] -= f * A[i][m]; } }
  return A.map((row, i) => row[k] / row[i]);
}
{
  const sub = recs.filter(x => x.opDP + x.rsDP >= 20 && x.opDP + x.rsDP < 34);
  const X = sub.map(x => [1, x.opDP + x.rsDP, ...names.map(n => feats[n](x) ? 1 : 0)]);
  const b = ols(X, sub.map(x => x.d.tM));
  P('');
  P(`回帰（合計20〜33の${sub.length}局）：トリック ≒ ${b[0].toFixed(2)} + ${b[1].toFixed(3)} × 合計 + 特徴ごとのずれ。「点数換算」がマイナスなら、その分だけ点を数えすぎ`);
  P('');
  P('| 特徴 | 局数 | トリックのずれ | 点数換算 |');
  P('|---|---|---|---|');
  names.forEach((n, i) => P(`| ${n} | ${sub.filter(feats[n]).length} | ${b[i + 2] >= 0 ? '+' : ''}${b[i + 2].toFixed(2)} | ${(b[i + 2] / b[1] >= 0 ? '+' : '') + (b[i + 2] / b[1]).toFixed(1)} |`));
}
// ---- 成分ごとの回帰：ダミーポイントの重みを配りから求める ----
{
  const comp = {
    'オープナーの点（長さの加点なし）': x => x.ho.adjNoLen,
    'オープナーの6枚目以降の加点（M）': x => x.ho.lenB[x.M],
    'オープナーの6枚目以降の加点（サイド）': x => SUITS.reduce((t, s) => t + (s !== x.M ? x.ho.lenB[s] : 0), 0),
    'レスポンダーの点': x => x.hr.adj,
    'オープナーのシングルトン（サイド）': x => SUITS.filter(s => s !== x.M && x.ho.len[s] === 1).length,
    'オープナーのボイド': x => SUITS.filter(s => s !== x.M && x.ho.len[s] === 0).length,
    'レスポンダー4枚以上のシングルトン': x => x.hr.len[x.M] >= 4 ? SUITS.filter(s => s !== x.M && x.hr.len[s] === 1).length : 0,
    'レスポンダー4枚以上のボイド': x => x.hr.len[x.M] >= 4 ? SUITS.filter(s => s !== x.M && x.hr.len[s] === 0).length : 0,
    'レスポンダー3枚のシングルトン': x => x.hr.len[x.M] === 3 ? SUITS.filter(s => s !== x.M && x.hr.len[s] === 1).length : 0,
    'レスポンダー3枚のボイド': x => x.hr.len[x.M] === 3 ? SUITS.filter(s => s !== x.M && x.hr.len[s] === 0).length : 0,
    'レスポンダーのサイドに5枚以上（AKQが2枚以上）': x => SUITS.some(s => s !== x.M && x.hr.len[s] >= 5 && x.hr.top3(s) >= 2),
    'レスポンダーのサイドに5枚以上（AKQが1枚以下）': x => SUITS.some(s => s !== x.M && x.hr.len[s] >= 5 && x.hr.top3(s) <= 1),
    'レスポンダーのサイドに6枚以上': x => SUITS.some(s => s !== x.M && x.hr.len[s] >= 6),
    '切り札9枚': x => x.ho.len[x.M] + x.hr.len[x.M] === 9,
    '切り札10枚以上': x => x.ho.len[x.M] + x.hr.len[x.M] >= 10,
    'オープナーのMが6枚以上': x => x.ho.len[x.M] >= 6,
    'オープナーのMが6枚以上でAKQが1枚以下': x => x.ho.len[x.M] >= 6 && x.ho.top3(x.M) <= 1,
    'オープナーのサイドに4枚スート': x => SUITS.some(s => s !== x.M && x.ho.len[s] === 4),
    'オープナーのサイドに5枚以上': x => SUITS.some(s => s !== x.M && x.ho.len[s] >= 5),
    'ショートのスートにパートナーのA以外の点（オープナーのショート）': x => SUITS.filter(s => s !== x.M && x.ho.len[s] <= 1).reduce((t, s) => t + x.hr.sHcp[s] - (x.hr.hand[s].includes('A') ? 4 : 0), 0),
    'ショートのスートにパートナーのA以外の点（レスポンダーのショート）': x => SUITS.filter(s => s !== x.M && x.hr.len[s] <= 1).reduce((t, s) => t + x.ho.sHcp[s] - (x.ho.hand[s].includes('A') ? 4 : 0), 0),
  };
  const cn = Object.keys(comp);
  const sub = recs.filter(x => x.ho.adj >= 11 && x.hr.adj >= 3);
  const X = sub.map(x => [1, ...cn.map(n => Number(comp[n](x)))]);
  const b = ols(X, sub.map(x => x.d.tM));
  P('');
  P(`### 成分ごとの回帰（${sub.length}局）：1トリック＝${(1 / b[1]).toFixed(2)}点（オープナーの点の係数から）`);
  P('');
  P('| 成分 | 係数（トリック） | 点数換算 |');
  P('|---|---|---|');
  cn.forEach((n, i) => P(`| ${n} | ${b[i + 1].toFixed(3)} | ${(b[i + 1] / b[1]).toFixed(2)} |`));
}
// ---- 2) レイズの種類ごとのオープナーのゲームの判断 ----
P('');
P('## 2. レイズの種類ごとの判断（ゲームか部分か）');
P('「4Mの得」＝その局で4Mをプレイしたときと、部分（3M。2Mの後は2M）でプレイしたときのIMPの差の平均（ダブルダミー）。プラスならゲームに行くべき。');
const KIND_JA = { weak: '弱いレイズ(3M)', s68: '強めの6〜8', r910: '9〜10', r1112: '11〜12', '2M': '2M（3枚、6〜10）', '1N': '1NT' };
for (const kind of ['weak', 's68', 'r910', 'r1112', '2M']) {
  const a = recs.filter(x => x.kind === kind);
  P('');
  P(`### ${KIND_JA[kind]}（${a.length}局）：オープナーのダミーポイントごと`);
  P('| オープナーdp | 局数 | 10トリック以上 | 4Mの得(IMP) | AIがゲーム | AIの得点−最善(IMP) |');
  P('|---|---|---|---|---|---|');
  const by = {};
  for (const x of a) { const k = Math.floor(x.opDP); (by[k] = by[k] || []).push(x); }
  for (const k of Object.keys(by).map(Number).sort((p, q) => p - q)) {
    const g = by[k]; if (g.length < 15) continue;
    const pl = kind === '2M' ? 2 : 3;
    const gain = g.reduce((t, x) => t + imp(sc(4, x.M, x.d.tM) - sc(pl, x.M, x.d.tM)), 0) / g.length;
    const game = g.filter(x => x.c && (x.c.level >= 4 || (x.c.level === 3 && x.c.strain === 'N'))).length;
    const ai = g.filter(x => x.t != null);
    const loss = ai.reduce((t, x) => { const s = S.scoreOf(x.c, x.t, false); const best = Math.max(sc(pl, x.M, x.d.tM), sc(4, x.M, x.d.tM)); return t + imp(s - best); }, 0) / (ai.length || 1);
    P(`| ${k} | ${g.length} | ${pct(g.filter(x => x.d.tM >= 10).length, g.length)} | ${gain >= 0 ? '+' : ''}${gain.toFixed(2)} | ${pct(game, g.length)} | ${loss.toFixed(2)} |`);
  }
}
// ---- 3) スラム ----
P('');
P('## 3. スラム：合計ごとの6Mの得（4Mと比べて）');
P('| 合計 | 局数 | 12トリック以上 | 6Mの得(IMP) | AIがスラム |');
P('|---|---|---|---|---|');
for (const k of Object.keys(byTot).map(Number).sort((a, b) => a - b)) {
  if (k < 26) continue;
  const g = byTot[k]; if (g.length < 15) continue;
  const gain = g.reduce((t, x) => t + imp(sc(6, x.M, x.d.tM) - sc(4, x.M, x.d.tM)), 0) / g.length;
  P(`| ${k} | ${g.length} | ${pct(g.filter(x => x.d.tM >= 12).length, g.length)} | ${gain >= 0 ? '+' : ''}${gain.toFixed(2)} | ${pct(g.filter(x => x.c && x.c.level >= 6).length, g.length)} |`);
}
// ---- 4) レイズの種類ごとの全体の損 ----
P('');
P('## 4. レスポンダーの最初のビッドごとの損（AIの最終コントラクト vs そのメジャーの2〜7の代の最善、ダブルダミー）');
P('| 最初のビッド | 局数 | 平均の損(IMP) | 合計の損 |');
P('|---|---|---|---|');
const byKind = {};
for (const x of recs) (byKind[x.kind] = byKind[x.kind] || []).push(x);
const lossOf = x => {
  if (x.t == null) return null;
  const s = S.scoreOf(x.c, x.t, false);
  let best = -1e9; for (let lv = 2; lv <= 7; lv++) best = Math.max(best, sc(lv, x.M, x.d.tM)); best = Math.max(best, sc(3, 'N', x.d.tN));
  return imp(s - best);
};
for (const [k, a] of Object.entries(byKind).sort((p, q) => q[1].length - p[1].length)) {
  const l = a.map(lossOf).filter(v => v != null);
  P(`| ${k} | ${a.length} | ${(l.reduce((t, v) => t + v, 0) / (l.length || 1)).toFixed(2)} | ${l.reduce((t, v) => t + v, 0)} |`);
}
const all = recs.map(lossOf).filter(v => v != null);
P(`| 全体 | ${recs.length} | ${(all.reduce((t, v) => t + v, 0) / all.length).toFixed(3)} | ${all.reduce((t, v) => t + v, 0)} |`);
const outFile = flag('out');
if (outFile) fs.writeFileSync(outFile, out.join('\n') + '\n');
console.log(out.join('\n'));
