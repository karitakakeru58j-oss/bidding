// メジャーのレイズの分析用データ：南北が1♥・1♠をオープンし（東西はパス）、南北でそのメジャーが8枚以上ある配りを集め、
// ダブルダミーのトリック数（そのメジャー・NT、ディクレアラーはオープナー）を保存する。AIの版に関係ない（オープンだけで選ぶ）
//   node tools/raisedata.js 配りの数 出力.jsonl [--seed=数] [--part=k/n]
const fs = require('fs');
const args = process.argv.slice(2);
const flag = n => { const a = args.find(x => x.startsWith('--' + n + '=')); return a ? a.split('=')[1] : null; };
const pos = args.filter(a => !a.startsWith('--'));
const E = require('../web/engine.js'), D = require('../web/ddsolve.js');
const N = Number(pos[0] || 1000), out = pos[1] || 'raisedata.jsonl';
const SEED = Number(flag('seed') || 777), PART = flag('part') ? flag('part').split('/').map(Number) : null;
const seeded = seed => () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const SEATS = ['N', 'E', 'S', 'W'], next = s => SEATS[(SEATS.indexOf(s) + 1) % 4];
const toCards = deal => { const o = {}; for (const s of SEATS) { o[s] = []; for (const su of ['S', 'H', 'D', 'C']) for (const r of deal[s][su]) o[s].push({ suit: su, rank: r }); } return o; };
(async () => {
  const rnd = seeded(SEED), lines = [], t0 = Date.now();
  let kept = 0;
  for (let i = 0; i < N; i++) {
    const hands = E.deal(rnd);
    if (PART && i % PART[1] !== PART[0]) continue;
    // オープンだけ決める（北がディーラー、東西はパス）
    const auc = [];
    let o = null;
    for (let k = 0; k < 4 && !o; k++) {
      const seat = SEATS[k];
      const call = seat === 'E' || seat === 'W' ? 'P' : E.chooseCall(hands[seat], auc, 'N').call;
      if (call !== 'P') { o = { seat, call }; break; }
      auc.push('P');
    }
    if (!o || !/^1[HS]$/.test(o.call)) continue;
    const M = o.call[1], r = o.seat === 'N' ? 'S' : 'N';
    if (hands[o.seat][M].length + hands[r][M].length < 8) continue;
    const C = toCards(hands);
    const tM = 13 - await D.solve(C, [], next(o.seat), M);
    const tN = 13 - await D.solve(C, [], next(o.seat), 'NT');
    lines.push(JSON.stringify({ i, pbn: E.dealToPbn(hands, 'N'), o: o.seat, pre: auc.length, M, tM, tN }));
    kept++;
    if (lines.length >= 200) { fs.appendFileSync(out, lines.join('\n') + '\n'); lines.length = 0; console.error(`${kept}局 (${i + 1}配り) ${Math.round((Date.now() - t0) / 1000)}秒`); }
  }
  if (lines.length) fs.appendFileSync(out, lines.join('\n') + '\n');
  console.error('done', kept);
})().catch(e => { console.error(e); process.exit(1); });
