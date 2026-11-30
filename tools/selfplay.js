// AI4体でビッドして、結果をダブルダミー（現実に近づける調整つき）で採点し、損の多い流れを報告する
//   node tools/selfplay.js [局数=100] [出力フォルダ=data/selfplay] [前回のresults.json（同じ配りでやり直して比べる）]
//   採点：web/score.js（敵の手の配り直し・ルールのオープニングリード・シングルダミーの試算。--dd を付けるとダブルダミー＋成功率の割引）
const fs = require('fs'), path = require('path');
const E = require('../web/engine.js');
require('../web/overcall.js');
const S = require('../web/score.js');
const DDS = require('../web/ddsolve.js'); // DDS（web/vendor の WebAssembly）

//   --dd：ダブルダミー＋成功率の割引（速い）。--part=k/n：i % n === k の局だけ（並列に回すため）。
//   --merge 出力フォルダ 部分フォルダ...：部分の結果をまとめて report.md を作る
//   --vul：全員バルとして採点する（ビッドはバルを考えていないので同じ）
const DD_ONLY = process.argv.includes('--dd'), VUL = process.argv.includes('--vul');
const partArg = (process.argv.find(a => a.startsWith('--part=')) || '').slice(7);
const PART = partArg ? partArg.split('/').map(Number) : null;
process.argv = process.argv.filter(a => a !== '--dd' && a !== '--vul' && !a.startsWith('--part='));
if (process.argv[2] === '--merge') {
  const [out, ...parts] = process.argv.slice(3);
  const rows = parts.flatMap(d => JSON.parse(fs.readFileSync(path.join(d, 'results.json'), 'utf8'))).sort((a, b) => a.i - b.i);
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify(rows, null, 1));
  console.log(report(rows));
  fs.writeFileSync(path.join(out, 'report.md'), report(rows));
  process.exit(0);
}
const N = Number(process.argv[2] || 100);
const outDir = process.argv[3] || path.join(__dirname, '..', 'data', 'selfplay');
const replay = process.argv[4] ? JSON.parse(fs.readFileSync(process.argv[4], 'utf8')) : null;
// 配り直しの乱数は局ごとに固定（同じ配りなら同じ配り直しで比べられる）
const seeded = seed => () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
try { E.overcall.train(require('../data/overcalls.json')); } catch (e) { /* 学習データがなければそのまま */ }
const solve = DDS.solve;
const SEATS = ['N', 'E', 'S', 'W'];
const sideOf = s => (s === 'N' || s === 'S') ? 'NS' : 'EW';
const ctext = c => c ? `${c.level}${c.strain === 'N' ? 'NT' : c.strain}${c.doubled === 2 ? 'XX' : c.doubled ? 'X' : ''} ${c.declarer}` : 'パスアウト';

(async () => {
  fs.mkdirSync(outDir, { recursive: true });
  const rows = [];
  const t0 = Date.now();
  const total = replay ? Math.min(N, replay.length) : N;
  for (let i = 0; i < total; i++) {
    if (PART && i % PART[1] !== PART[0]) continue;
    const hands = replay ? E.pbnToDeal(replay[i].deal) : E.deal(), dealer = replay ? replay[i].dealer : SEATS[i % 4];
    const opts = { rnd: seeded(i + 1) };
    const { auction, steps } = E.autoAuction(hands, dealer, null, 60, { full4: true });
    const c = E.contractOf(auction, dealer);
    // 採点はディクレアラー側（パスアウトならNS）から見て、そちらの側の一番良いコントラクトと比べる
    const decSide = c ? sideOf(c.declarer) : 'NS';
    // シングルダミー（ディクレアラーは敵の手を見ないでプレイ）で試算する。--dd ならこれまでのダブルダミー＋割引
    const sdOpt = { ...(DD_ONLY ? {} : { solveAll: DDS.solveAll }), vul: VUL };
    // 実際のコントラクトと一番良いコントラクトは、同じ敵の手の配り直し・同じ試算で比べる（運の差が損に入らない）
    const J = await S.judge(solve, hands, [c], decSide, auction, dealer, { rnd: seeded(i + 1), ...sdOpt });
    const actual = J.actual[0], best = J.best;
    const bestExp = Math.max(best.exp, 0);
    // ディクレアラー側が失ったIMP（＋なら損）。同じ代・同じスートなら0（ディクレアラーの違いだけ）
    const same = c && best.c && best.c.level === c.level && best.c.strain === c.strain;
    const loss = same ? 0 : Math.max(0, S.imps(bestExp - actual.exp));
    const key = auction.filter(x => x !== 'P').slice(0, 3).join('-') || 'パスアウト';
    rows.push({ i, dealer, deal: E.dealToPbn(hands, 'N'), auction, contract: ctext(c), side: decSide,
      exp: Math.round(actual.exp), pMake: Math.round(actual.pMake * 100) / 100, best: ctext(best.c), bestExp: Math.round(bestExp), loss, key,
      fallback: steps.filter(s => s.source === 'fallback').length });
    if (rows.length % 10 === 0) console.error(`${rows.length}局（${i + 1}/${total}） ${Math.round((Date.now() - t0) / 1000)}秒`);
  }
  fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify(rows, null, 1));
  const md = report(rows);
  fs.writeFileSync(path.join(outDir, 'report.md'), md);
  console.log(md);
})().catch(e => { console.error(e); process.exit(1); });

// 集計：損の大きい局、流れ（最初の3つのビッド）ごとの平均損
function report(rows) {
  const total = rows.length;
  const byKey = {};
  for (const r of rows) { const k = byKey[r.key] || (byKey[r.key] = { n: 0, loss: 0 }); k.n++; k.loss += r.loss; }
  const keys = Object.entries(byKey).filter(([, v]) => v.n >= 2).sort((a, b) => b[1].loss - a[1].loss).slice(0, 15);
  const worst = rows.slice().sort((a, b) => b.loss - a.loss).slice(0, 15);
  let md = `# AI4体の自己対戦（${total}局）\n\n平均の損：${(rows.reduce((t, r) => t + r.loss, 0) / total).toFixed(2)} IMP／局\n\n## 損の大きい流れ（2局以上）\n\n| 流れ | 局数 | 損の合計(IMP) |\n|---|---|---|\n`;
  for (const [k, v] of keys) md += `| ${k} | ${v.n} | ${v.loss} |\n`;
  md += `\n## 損の大きい局\n\n| 損 | オークション | 到達 | 期待得点 | 一番良い | 期待得点 | 配り（N:） |\n|---|---|---|---|---|---|---|\n`;
  for (const r of worst) md += `| ${r.loss} | ${r.auction.join(' ')}（ディーラー${r.dealer}） | ${r.contract} | ${r.exp} | ${r.best} | ${r.bestExp} | ${r.deal} |\n`;
  return md;
}
