// メジャーのシングルレイズ（1M-2M・1m-1M-2M）の分析用データ：南北だけがビッドし（東西はパス）、2Mまでがこの流れになる配りを集め、
// ダブルダミーのトリック数（そのメジャー。ディクレアラーは先にメジャーを言った人＝ゲームトライをする側）を保存する
//   node tools/singleraisedata.js 配りの数 出力.jsonl [--seed=数] [--part=k/n]
const fs = require('fs');
const args = process.argv.slice(2);
const flag = n => { const a = args.find(x => x.startsWith('--' + n + '=')); return a ? a.split('=')[1] : null; };
const pos = args.filter(a => !a.startsWith('--'));
const E = require('../web/engine.js'), D = require('../web/ddsolve.js');
const N = Number(pos[0] || 1000), out = pos[1] || 'singleraise.jsonl';
const SEED = Number(flag('seed') || 4242), PART = flag('part') ? flag('part').split('/').map(Number) : null;
const seeded = seed => () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const SEATS = ['N', 'E', 'S', 'W'], next = s => SEATS[(SEATS.indexOf(s) + 1) % 4];
const toCards = deal => { const o = {}; for (const s of SEATS) { o[s] = []; for (const su of ['S', 'H', 'D', 'C']) for (const r of deal[s][su]) o[s].push({ suit: su, rank: r }); } return o; };
(async () => {
  const rnd = seeded(SEED), lines = [], t0 = Date.now();
  let kept = 0;
  for (let i = 0; i < N; i++) {
    const hands = E.deal(rnd);
    if (PART && i % PART[1] !== PART[0]) continue;
    const auc = [];
    while (auc.length < 12 && !E.isOver(auc)) {
      const seat = SEATS[auc.length % 4];
      auc.push(seat === 'E' || seat === 'W' ? 'P' : E.chooseCall(hands[seat], auc, 'N').call);
      const { seq } = E.analyze(auc, 'N');
      if (seq.length >= 3 || (seq.length === 2 && !/^1[CD]$/.test(seq[0]))) break;
    }
    const { seq, seqSeats } = E.analyze(auc, 'N');
    let kind = null, M = null, trier = null, raiser = null;
    if (seq.length === 2 && /^1[HS]$/.test(seq[0]) && seq[1] === '2' + seq[0][1]) { kind = '1M2M'; M = seq[0][1]; trier = seqSeats[0]; raiser = seqSeats[1]; }
    if (seq.length === 3 && /^1[CD]$/.test(seq[0]) && /^1[HS]$/.test(seq[1]) && seq[2] === '2' + seq[1][1]) { kind = '1m1M2M'; M = seq[1][1]; trier = seqSeats[1]; raiser = seqSeats[0]; }
    if (!kind) continue;
    const C = toCards(hands);
    const tM = 13 - await D.solve(C, [], next(trier), M);
    lines.push(JSON.stringify({ i, pbn: E.dealToPbn(hands, 'N'), kind, M, trier, raiser, pre: auc.indexOf(seq[0]), tM }));
    kept++;
    if (lines.length >= 200) { fs.appendFileSync(out, lines.join('\n') + '\n'); lines.length = 0; console.error(`${kept}局 (${i + 1}配り) ${Math.round((Date.now() - t0) / 1000)}秒`); }
  }
  if (lines.length) fs.appendFileSync(out, lines.join('\n') + '\n');
  console.error('done', kept);
})().catch(e => { console.error(e); process.exit(1); });
