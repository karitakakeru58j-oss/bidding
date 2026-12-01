// チーム戦の配りのダブルダミー表（AIに関係なく配りだけで決まるので、1回計算して保存し、改善の前後で使い回す）
//   node tools/ddtable.js 局数 出力ファイル [--seed=数] [--step=4] [--part=k/n]
//   チーム戦（tools/teammatch.js）と同じ順に配りを作り、i % step === 0 の局だけ計算する
//   各側・各ストレイン：ディクレアラーは長さの合計が多い方（NTは点の多い方）。最善のディフェンス（オープニングリードも）でのトリック数
const fs = require('fs');
const args = process.argv.slice(2);
const flag = n => { const a = args.find(x => x.startsWith('--' + n + '=')); return a ? a.split('=')[1] : null; };
const pos = args.filter(a => !a.startsWith('--'));
const E = require('../web/engine.js'), D = require('../web/ddsolve.js');
const N = Number(pos[0] || 1000), out = pos[1] || 'ddtable.jsonl';
const SEED = Number(flag('seed') || 20261201), STEP = Number(flag('step') || 4);
const PART = flag('part') ? flag('part').split('/').map(Number) : null;
const seeded = seed => () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const SEATS = ['N', 'E', 'S', 'W'], next = s => SEATS[(SEATS.indexOf(s) + 1) % 4];
const HCP = { A: 4, K: 3, Q: 2, J: 1 }, hcp = h => ['S', 'H', 'D', 'C'].reduce((t, s) => t + [...h[s]].reduce((u, c) => u + (HCP[c] || 0), 0), 0);
const toCards = deal => { const o = {}; for (const s of SEATS) { o[s] = []; for (const su of ['S', 'H', 'D', 'C']) for (const r of deal[s][su]) o[s].push({ suit: su, rank: r }); } return o; };
(async () => {
  const rnd = seeded(SEED), lines = [], t0 = Date.now();
  let done = 0;
  for (let i = 0; i < N; i++) {
    const hands = E.deal(rnd);
    if (i % STEP !== 0) continue;
    if (PART && (i / STEP) % PART[1] !== PART[0]) continue;
    const C = toCards(hands), row = { i, t: {} };
    for (const [side, a, b] of [['NS', 'N', 'S'], ['EW', 'E', 'W']]) {
      row.t[side] = {};
      for (const st of ['N', 'S', 'H', 'D', 'C']) {
        const decl = st === 'N' ? (hcp(hands[a]) >= hcp(hands[b]) ? a : b) : (hands[a][st].length >= hands[b][st].length ? a : b);
        const def = await D.solve(C, [], next(decl), st === 'N' ? 'NT' : st);
        row.t[side][st] = { d: decl, t: 13 - def };
      }
    }
    lines.push(JSON.stringify(row)); done++;
    if (done % 200 === 0) { fs.appendFileSync(out, lines.join('\n') + '\n'); lines.length = 0; console.error(`${done}局 ${Math.round((Date.now() - t0) / 1000)}秒`); }
  }
  if (lines.length) fs.appendFileSync(out, lines.join('\n') + '\n');
})().catch(e => { console.error(e); process.exit(1); });
