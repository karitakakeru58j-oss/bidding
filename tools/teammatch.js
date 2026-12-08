// 新旧のAIのチーム戦（デュプリケート）
//   node tools/teammatch.js 局数 出力フォルダ 古いAIのフォルダ [--part=k/n] [--seed=数] [--dd] [--layouts=数]
//   --layouts=1：敵の手を配り直さず、実際の配りだけで採点する（速い。10万局のような大きなチーム戦向け）
//   node tools/teammatch.js --merge 出力フォルダ 部分フォルダ...
//   古いAIのフォルダには engine.js と overcall.js を置く（例：git show <版>:web/engine.js > old/engine.js）
//   同じ配りを2つのテーブルでビッドする：テーブル1＝新しいAIが南北・古いAIが東西、テーブル2＝逆
//   新しいチームの得点＝テーブル1の南北の得点−テーブル2の南北の得点（IMPにする）。競り合いで敵を押し上げた得もそのまま数える
//   採点はシングルダミーの試算（web/score.js。--dd ならダブルダミー＋割引）。2つのテーブルのコントラクトが同じなら0
const fs = require('fs'), path = require('path');
const args = process.argv.slice(2);
const flag = (name) => { const a = args.find(x => x.startsWith('--' + name)); return a ? (a.includes('=') ? a.split('=')[1] : true) : null; };
const pos = args.filter(a => !a.startsWith('--'));
const S = require('../web/score.js'), DDS = require('../web/ddsolve.js');

function report(rows) {
  const n = rows.length, sum = rows.reduce((t, r) => t + r.imp, 0);
  const mean = sum / n, sd = Math.sqrt(rows.reduce((t, r) => t + (r.imp - mean) ** 2, 0) / Math.max(1, n - 1)), se = sd / Math.sqrt(n);
  const diff = rows.filter(r => r.c1 !== r.c2);
  // 最初にビッドが分かれたところ（新しいAIのルール）ごとの集計
  const by = {};
  for (const r of diff) { const k = r.split || '（不明）'; const v = by[k] || (by[k] = { n: 0, imp: 0 }); v.n++; v.imp += r.imp; }
  const keys = Object.entries(by).sort((a, b) => Math.abs(b[1].imp) - Math.abs(a[1].imp));
  let md = `# 新旧AIのチーム戦（${n}局）\n\n新しいAIの得：合計 ${sum >= 0 ? '+' : ''}${sum} IMP、1局あたり ${mean >= 0 ? '+' : ''}${mean.toFixed(3)} IMP（誤差の目安 ±${(2 * se).toFixed(3)}、95%）\n\n`;
  md += `結果が分かれた局：${diff.length}局（新しいAIの勝ち ${diff.filter(r => r.imp > 0).length}・負け ${diff.filter(r => r.imp < 0).length}・同点 ${diff.filter(r => r.imp === 0).length}）\n\n`;
  md += `## ビッドが最初に分かれたところ（新しいAIのルール）ごと\n\n| ルール | 局数 | 新しいAIの得(IMP) | 1局あたり |\n|---|---|---|---|\n`;
  for (const [k, v] of keys) md += `| ${k} | ${v.n} | ${v.imp >= 0 ? '+' : ''}${v.imp} | ${(v.imp / v.n).toFixed(2)} |\n`;
  const show = diff.slice().sort((a, b) => a.imp - b.imp);
  const line = r => `| ${r.imp >= 0 ? '+' : ''}${r.imp} | ${r.a1.join(' ')} → ${r.c1}（${r.ns1}） | ${r.a2.join(' ')} → ${r.c2}（${r.ns2}） | ${r.split} | ${r.deal}（ディーラー${r.dealer}） |\n`;
  md += `\n## 新しいAIが一番負けた局\n\n| IMP | テーブル1（新が南北） | テーブル2（旧が南北） | 分かれたところ | 配り |\n|---|---|---|---|---|\n`;
  for (const r of show.slice(0, 15)) md += line(r);
  md += `\n## 新しいAIが一番勝った局\n\n| IMP | テーブル1（新が南北） | テーブル2（旧が南北） | 分かれたところ | 配り |\n|---|---|---|---|---|\n`;
  for (const r of show.slice(-15).reverse()) md += line(r);
  return md;
}

if (pos[0] === '--merge' || args[0] === '--merge') {
  const [out, ...parts] = pos;
  const rows = parts.flatMap(d => JSON.parse(fs.readFileSync(path.join(d, 'results.json'), 'utf8'))).sort((a, b) => a.i - b.i);
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify(rows));
  const md = report(rows);
  fs.writeFileSync(path.join(out, 'report.md'), md);
  console.log(md.split('\n').slice(0, 6).join('\n'));
  process.exit(0);
}

const N = Number(pos[0] || 100), outDir = pos[1] || 'data/teammatch', oldDir = path.resolve(pos[2] || 'old');
const PART = flag('part') ? String(flag('part')).split('/').map(Number) : null;
const SEED = Number(flag('seed') || 20261201), DD_ONLY = !!flag('dd'), LAYOUTS = Number(flag('layouts') || 16);
const NEW = require('../web/engine.js'); require('../web/overcall.js');
const OLD = require(path.join(oldDir, 'engine.js')); require(path.join(oldDir, 'overcall.js'));
for (const E of [NEW, OLD]) { try { E.overcall.train(require('../data/overcalls.json')); } catch (e) { /* なければそのまま */ } }
const seeded = seed => () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const SEATS = ['N', 'E', 'S', 'W'];
const ctext = c => c ? `${c.level}${c.strain === 'N' ? 'NT' : c.strain}${c.doubled === 2 ? 'XX' : c.doubled ? 'X' : ''} ${c.declarer}` : 'パスアウト';
// 南北と東西で別のAIを使ってビッドする
function bid(hands, dealer, nsAI, ewAI) {
  const auction = [], steps = [], d = SEATS.indexOf(dealer);
  while (!NEW.isOver(auction) && auction.length < 60) {
    const seat = SEATS[(d + auction.length) % 4], AI = seat === 'N' || seat === 'S' ? nsAI : ewAI;
    let r;
    try { r = AI.callFor(hands, seat, auction, dealer, null); } catch (e) { r = { call: 'P', ruleId: 'error' }; }
    if (!NEW.legalInAuction(r.call, auction, dealer)) r = { call: 'P', ruleId: 'illegal' };
    steps.push({ seat, call: r.call, ruleId: r.ruleId || r.source || '' });
    auction.push(r.call);
  }
  return { auction, steps };
}
(async () => {
  fs.mkdirSync(outDir, { recursive: true });
  const rnd = seeded(SEED), rows = [], t0 = Date.now();
  for (let i = 0; i < N; i++) {
    const hands = NEW.deal(rnd), dealer = SEATS[i % 4];   // 配りはパートに関係なく同じ順に作る
    if (PART && i % PART[1] !== PART[0]) continue;
    const T1 = bid(hands, dealer, NEW, OLD), T2 = bid(hands, dealer, OLD, NEW);
    const c1 = NEW.contractOf(T1.auction, dealer), c2 = NEW.contractOf(T2.auction, dealer);
    const row = { i, dealer, deal: NEW.dealToPbn(hands, 'N'), a1: T1.auction, a2: T2.auction, c1: ctext(c1), c2: ctext(c2), ns1: 0, ns2: 0, imp: 0, split: '',
      r1: T1.steps.map(x => x.ruleId), r2: T2.steps.map(x => x.ruleId) };
    if (row.c1 !== row.c2) {
      // 最初にビッドが分かれたところ：新しいAIの側のルール
      const k = T1.auction.findIndex((x, j) => x !== T2.auction[j]);
      if (k >= 0) {
        const seat = T1.steps[k].seat, newT = (seat === 'N' || seat === 'S') ? T1 : T2;
        row.split = `${newT.steps[k].ruleId || '?'}（${newT === T1 ? '南北' : '東西'}・${k + 1}番目のコール）`;
      }
      // 同じ敵の手の配り直しで採点（南北から見た期待得点）
      const opts = { rnd: seeded(SEED + i * 7 + 1), layouts: LAYOUTS, ...(flag('vul') ? { vul: true } : {}), ...(DD_ONLY ? {} : { solveAll: DDS.solveAll }) };
      const nsScore = async (c, auc) => {
        if (!c) return 0;
        const r = await S.evalContract(DDS.solve, hands, c, auc, dealer, { ...opts, rnd: seeded(SEED + i * 7 + 1) });
        return (c.declarer === 'N' || c.declarer === 'S' ? 1 : -1) * r.exp;
      };
      row.ns1 = Math.round(await nsScore(c1, T1.auction));
      row.ns2 = Math.round(await nsScore(c2, T2.auction));
      row.imp = S.imps(row.ns1 - row.ns2);
    }
    rows.push(row);
    if (rows.length % 50 === 0) console.error(`${rows.length}局（${i + 1}/${N}） ${Math.round((Date.now() - t0) / 1000)}秒 計${rows.reduce((t, r) => t + r.imp, 0)}IMP`);
  }
  fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify(rows));
  const md = report(rows);
  fs.writeFileSync(path.join(outDir, 'report.md'), md);
  console.log(md.split('\n').slice(0, 6).join('\n'));
})().catch(e => { console.error(e); process.exit(1); });
