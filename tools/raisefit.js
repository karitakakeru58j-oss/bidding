// メジャーのレイズの後のオープナーのゲームの判断を、評価の方法ごとに比べ、ゲームの目安（しきい値）を配りから求める
//   node tools/raisefit.js データ.jsonl...（tools/raisedata.js の出力）
//   評価：cur＝今のダミーポイント dp(M, パートナーの枚数) / new＝回帰で求めた重み（opVal）
//   各レイズの種類で、「評価 ≥ しきい値なら4M、そうでなければ部分」のときのIMPの合計（ダブルダミー）を最大にするしきい値を探す
const fs = require('fs');
const files = process.argv.slice(2).filter(a => !a.startsWith('--'));
const E = require('../web/engine.js'), S = require('../web/score.js');
const SUITS = ['S', 'H', 'D', 'C'];
const imp = d => Math.sign(d) * S.imps(Math.abs(d));
const sc = (lv, st, t) => S.scoreOf({ level: lv, strain: st, doubled: 0 }, t, false);
const rows = [];
for (const f of files) for (const l of fs.readFileSync(f, 'utf8').split('\n')) if (l.trim()) rows.push(JSON.parse(l));
function ols(X, y) {
  const k = X[0].length, A = Array.from({ length: k }, () => Array(k + 1).fill(0));
  for (let i = 0; i < X.length; i++) for (let a = 0; a < k; a++) { for (let b = 0; b < k; b++) A[a][b] += X[i][a] * X[i][b]; A[a][k] += X[i][a] * y[i]; }
  for (let i = 0; i < k; i++) { let p = i; for (let j = i + 1; j < k; j++) if (Math.abs(A[j][i]) > Math.abs(A[p][i])) p = j; [A[i], A[p]] = [A[p], A[i]];
    for (let j = 0; j < k; j++) if (j !== i) { const f = A[j][i] / A[i][i]; for (let m = i; m <= k; m++) A[j][m] -= f * A[i][m]; } }
  return A.map((row, i) => row[k] / row[i]);
}
const LAD = { H: { weak: '3H', s68: '2N', r910: '3C', r1112: '3D' }, S: { weak: '3S', s68: '3C', r910: '3D', r1112: '3H' } };
const recs = [];
for (const d of rows) {
  const hands = E.pbnToDeal(d.pbn), M = d.M, o = d.o, r = o === 'N' ? 'S' : 'N';
  const { auction } = E.autoAuction(hands, 'N');
  const { seq } = E.analyze(auction, 'N');
  if (seq[0] !== '1' + M) continue;
  const kind = Object.entries(LAD[M]).find(([, c]) => c === seq[1]);
  recs.push({ d, M, ho: E.evaluate(hands[o]), hr: E.evaluate(hands[r]), seq, kind: kind ? kind[0] : seq[1] === '2' + M ? '2M' : null });
}
// オープナーの成分
const sideOf = (h, M) => SUITS.filter(s => s !== M);
const OF = {
  adj: (h, M) => h.adjNoLen,
  lenM: (h, M) => h.lenB[M],
  lenSide: (h, M) => sideOf(h, M).reduce((t, s) => t + h.lenB[s], 0),
  single: (h, M) => sideOf(h, M).filter(s => h.len[s] === 1).length,
  void: (h, M) => sideOf(h, M).filter(s => h.len[s] === 0).length,
  len6: (h, M) => h.len[M] >= 6 ? 1 : 0,
  len7: (h, M) => h.len[M] >= 7 ? 1 : 0,
  weak6: (h, M) => h.len[M] >= 6 && h.top3(M) <= 1 ? 1 : 0,
  side4: (h, M) => sideOf(h, M).some(s => h.len[s] === 4) ? 1 : 0,
  side5: (h, M) => sideOf(h, M).some(s => h.len[s] >= 5) ? 1 : 0,
};
const ON = Object.keys(OF);
for (const [label, kinds, pLen] of [['4枚サポートのGFでないレイズ', ['weak', 's68', 'r910', 'r1112'], 4], ['2M（3枚サポート）', ['2M'], 3]]) {
  const sub = recs.filter(x => kinds.includes(x.kind));
  // 回帰：トリック ~ オープナーの成分 + レイズの種類（レスポンダーの強さの代わり）
  const X = sub.map(x => [1, ...ON.map(n => OF[n](x.ho, x.M)), ...kinds.slice(1).map(k => x.kind === k ? 1 : 0)]);
  const b = ols(X, sub.map(x => x.d.tM));
  const w = ON.map((n, i) => b[i + 1] / b[1]);
  console.log(`\n## ${label}（${sub.length}局）オープナーの成分の重み（点数換算）`);
  ON.forEach((n, i) => console.log(`  ${n.padEnd(8)} ${w[i].toFixed(2)}`));
  const newVal = (h, M) => ON.reduce((t, n, i) => t + w[i] * OF[n](h, M), 0);
  const curVal = (h, M) => h.dp(M, pLen);
  for (const k of kinds) {
    const g = sub.filter(x => x.kind === k);
    if (g.length < 50) continue;
    const pl = k === '2M' ? 2 : 3;
    const res = {};
    for (const [vn, vf] of [['cur', curVal], ['new', newVal]]) {
      let best = null;
      for (let th = 8; th <= 26; th += 0.25) {
        const tot = g.reduce((t, x) => t + (vf(x.ho, x.M) >= th ? sc(4, x.M, x.d.tM) - 0 : sc(pl, x.M, x.d.tM)) * 0 + imp((vf(x.ho, x.M) >= th ? sc(4, x.M, x.d.tM) : sc(pl, x.M, x.d.tM)) - sc(pl, x.M, x.d.tM)), 0);
        if (!best || tot > best.tot) best = { th, tot };
      }
      res[vn] = best;
    }
    const curTh = { weak: 19, s68: 17, r910: 15, r1112: 14, '2M': 17 }[k];
    const curTot = g.reduce((t, x) => t + imp((curVal(x.ho, x.M) >= curTh ? sc(4, x.M, x.d.tM) : sc(pl, x.M, x.d.tM)) - sc(pl, x.M, x.d.tM)), 0);
    const perfect = g.reduce((t, x) => t + Math.max(0, imp(sc(4, x.M, x.d.tM) - sc(pl, x.M, x.d.tM))), 0);
    console.log(`  ${k}（${g.length}局）今のしきい値${curTh}: ${curTot} IMP / curの最善 ${res.cur.th}: ${res.cur.tot} / newの最善 ${res.new.th}: ${res.new.tot} / 完全: ${perfect}（部分で止めるのとの差）`);
  }
}

// ---- 方針のシミュレーション（ダブルダミー）：2Mの後の招待・ゲーム、4枚サポートのレイズの後のゲーム（リインビテーション込み） ----
{
  const tot = (g, f) => g.reduce((t, x) => t + f(x), 0);
  console.log('\n## 方針のシミュレーション（ダブルダミー、IMPの合計。基準＝いつも部分で止める）');
  const g2 = recs.filter(x => x.kind === '2M');
  const v2 = x => x.ho.dp(x.M, 3), r2 = x => x.hr.dp(x.M, 5);
  const pol2 = (inv, game, acc) => x => { const v = v2(x); const lv = v >= game ? 4 : v >= inv ? (r2(x) >= acc ? 4 : 3) : 2; return imp(sc(lv, x.M, x.d.tM) - sc(2, x.M, x.d.tM)); };
  const cur2 = tot(g2, pol2(15, 17, 8));
  let best = null;
  for (let inv = 13; inv <= 18; inv += 0.5) for (let game = inv; game <= 20; game += 0.5) for (let acc = 6; acc <= 10; acc += 0.5) {
    const t = tot(g2, pol2(inv, game, acc)); if (!best || t > best.t) best = { inv, game, acc, t };
  }
  console.log(`2M（${g2.length}局）：今（招待15・ゲーム17・受ける8）${cur2} / 最善 招待${best.inv}・ゲーム${best.game}・受ける${best.acc}：${best.t}`);
  for (const [inv, game, acc] of [[16, 17, 8], [16, 18, 8], [15.5, 17.5, 8], [16, 17.5, 8.5], [15, 17, 9]]) console.log(`   招待${inv}・ゲーム${game}・受ける${acc}：${tot(g2, pol2(inv, game, acc))}`);
  const INFO = { weak: { g: 19, lo: 3, hi: 6.5 }, s68: { g: 17, lo: 6.5, hi: 9 }, r910: { g: 15, lo: 9, hi: 11 }, r1112: { g: 14, lo: 11, hi: 12.5 } };
  for (const k of Object.keys(INFO)) {
    const g = recs.filter(x => x.kind === k), I = INFO[k], mid = (I.lo + I.hi) / 2;
    const pol = (gg, w) => x => { const v = x.ho.dp(x.M, 4); const lv = v >= gg ? 4 : v >= gg - w ? (x.hr.dp(x.M, 5) >= mid ? 4 : 3) : 3; return imp(sc(lv, x.M, x.d.tM) - sc(3, x.M, x.d.tM)); };
    let b = null;
    for (let gg = 12; gg <= 23; gg += 0.5) for (const w of [0, 1, 1.5, 2, 3]) { const t = tot(g, pol(gg, w)); if (!b || t > b.t) b = { gg, w, t }; }
    console.log(`${k}（${g.length}局）：今（ゲーム${I.g}・リインビテーション幅1.5）${tot(g, pol(I.g, 1.5))} / 最善 ゲーム${b.gg}・幅${b.w}：${b.t}`);
  }
}
