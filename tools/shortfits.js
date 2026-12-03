// 切り札が合わせて6枚以下のスートのコントラクト（多くはビッドの意味の取り違え）を集める
//   node tools/shortfits.js 局数 シード 出力.json
//   オープン・介入がそのままパスで終わった局は除き、最後のビッドとそのスートを最初に言ったビッドのルール・理由を記録する
const E = require('../web/engine.js'); require('../web/overcall.js');
E.overcall.train(require('../data/overcalls.json'));
const fs = require('fs');
let seed = Number(process.argv[3] || 123); const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const N = Number(process.argv[2] || 20000);
const SE = ['N', 'E', 'S', 'W'], side = s => (s === 'N' || s === 'S') ? 'NS' : 'EW', pard = s => SE[(SE.indexOf(s) + 2) % 4];
const out = []; let suitContracts = 0, passedOut = 0;
for (let t = 0; t < N; t++) {
  const h = E.deal(rnd), dealer = SE[t % 4], d = SE.indexOf(dealer), seatAt = i => SE[(d + i) % 4];
  const auction = [], steps = [];
  while (!E.isOver(auction) && auction.length < 60) { const seat = seatAt(auction.length); const r = E.callFor(h, seat, auction, dealer, null); steps.push({ seat, call: r.call, rule: r.ruleId || r.source || '', why: r.why || '' }); auction.push(r.call); }
  const c = E.contractOf(auction, dealer);
  if (!c || c.strain === 'N') continue;
  suitContracts++;
  const len = h[c.declarer][c.strain].length + h[pard(c.declarer)][c.strain].length;
  if (len > 6) continue;
  const bids = auction.map((x, i) => [x, i]).filter(([x]) => /^[1-7]/.test(x));
  // 1つのビッドだけでその後パス（オープン・介入がそのまま）
  if (bids.length === 1) { passedOut++; continue; }
  const fi = auction.findIndex((x, i) => /^[1-7]/.test(x) && x[1] === c.strain && side(seatAt(i)) === side(c.declarer));
  const li = bids[bids.length - 1][1];
  out.push({ t, dealer, deal: E.dealToPbn(h, 'N'), auction: auction.join(' '), contract: `${c.level}${c.strain}${c.doubled ? 'X'.repeat(c.doubled) : ''} ${c.declarer}`, len,
    first: { i: fi, call: auction[fi], rule: steps[fi].rule, why: steps[fi].why.slice(0, 100), seat: seatAt(fi) }, last: { i: li, call: auction[li], rule: steps[li].rule, why: steps[li].why.slice(0, 100), seat: seatAt(li) },
    lens: { [c.declarer]: h[c.declarer][c.strain].length, [pard(c.declarer)]: h[pard(c.declarer)][c.strain].length } });
}
fs.writeFileSync(process.argv[4] || 'short.json', JSON.stringify(out));
console.log(`${N}局、スートのコントラクト ${suitContracts}、切り札6枚以下 ${out.length + passedOut}（うちオープン・介入がそのままパス ${passedOut}、それ以外 ${out.length}）`);
const g = f => { const o = {}; for (const x of out) { const k = f(x); o[k] = (o[k] || 0) + 1; } return Object.entries(o).sort((a, b) => b[1] - a[1]); };
console.log('枚数', g(x => x.len));
console.log('最後のビッドのルール', g(x => x.last.rule).slice(0, 18));
console.log('そのスートを最初に言ったルール', g(x => x.first.rule).slice(0, 18));
