// チーム戦の結果から、新しいAIの「実戦でスコアに直結するミス」を集める（旧AIとの比較ではなく、その局で取れたはずの結果との差）
//   node tools/losses.js チーム戦のresults.json ダブルダミー表.jsonl [出力report.md]
//   ダブルダミー表（tools/ddtable.js）のある局だけ見る。各テーブルで新しいAIの側（テーブル1＝南北、テーブル2＝東西）について：
//   - 新しいAIの側がディクレアラー：その側の一番良いコントラクト（実際の最初のビッド以上で届くもの）との差（IMP）
//   - 敵がディクレアラー（かパスアウト）：新しいAIの側が自分でプレイすれば取れた得点との差（IMP。ゲームを逃して守った、など）
//   成否はダブルダミーのトリック数で、ぎりぎりのコントラクトは割り引く（余裕0＝75%、1トリック足りない＝10%でメイク）
const fs = require('fs');
const S = require('../web/score.js');
const [resFile, ddFile, outFile] = process.argv.slice(2);
const rows = JSON.parse(fs.readFileSync(resFile, 'utf8'));
const dd = new Map();
for (const line of fs.readFileSync(ddFile, 'utf8').split('\n')) if (line.trim()) { const r = JSON.parse(line); dd.set(r.i, r.t); }
const SEATS = ['N', 'E', 'S', 'W'], sideOf = s => (s === 'N' || s === 'S') ? 'NS' : 'EW';
const STR = 'CDHSN', rank = (l, s) => (l - 1) * 5 + STR.indexOf(s);
const exp = (c, t) => { const need = c.level + 6, m = t - need, pm = m >= 1 ? 1 : m === 0 ? 0.75 : m === -1 ? 0.1 : 0; return pm * S.scoreOf(c, Math.max(t, need)) + (1 - pm) * S.scoreOf(c, Math.min(t, need - 1)); };
const parse = (txt) => { if (txt === 'パスアウト') return null; const m = txt.match(/^(\d)(NT|[CDHS])(X{0,2}) ([NESW])$/); return { level: +m[1], strain: m[2][0], doubled: m[3].length, declarer: m[4] }; };
const kind = c => !c ? 'パスアウト' : c.level >= 6 ? 'スラム' : ((c.strain === 'N' && c.level >= 3) || ('HS'.includes(c.strain) && c.level >= 4) || ('CD'.includes(c.strain) && c.level >= 5)) ? 'ゲーム' : 'パートスコア';
const out = [];
for (const r of rows) {
  const T = dd.get(r.i); if (!T) continue;
  for (const [tb, auc, ctxt, newSide] of [[1, r.a1, r.c1, 'NS'], [2, r.a2, r.c2, 'EW']]) {
    const c = parse(ctxt), d = SEATS.indexOf(r.dealer);
    const seatAt = i => SEATS[(d + i) % 4];
    // 新しいAIの側の最初のビッド（届くコントラクトの下限）
    const fi = auc.findIndex((x, i) => /^[1-7]/.test(x) && sideOf(seatAt(i)) === newSide);
    const floor = fi >= 0 ? rank(+auc[fi][0], auc[fi][1]) : -1;
    // 守った（敵がディクレアラー）ときは、敵の最終コントラクトより上で、メイクする（得点がプラスの）自分たちのコントラクトだけを比べる
    const oppDecl = c && sideOf(c.declarer) !== newSide;
    const lowest = oppDecl ? rank(c.level, c.strain) + 1 : floor;
    let best = { e: -Infinity, c: null };
    for (const st of STR) { const x = T[newSide][st]; for (let l = 1; l <= 7; l++) { if (rank(l, st) < lowest) continue; const cc = { level: l, strain: st, doubled: 0, declarer: x.d }; const e = exp(cc, x.t); if (oppDecl && e <= 0) continue; if (e > best.e) best = { e, c: cc }; } }
    let actual, who;
    if (c && !oppDecl) { const x = T[newSide][c.strain]; actual = exp(c, x.t); who = 'decl'; }
    else if (c) { const opp = newSide === 'NS' ? 'EW' : 'NS', x = T[opp][c.strain]; actual = -exp(c, x.t); who = 'def'; }
    else { actual = 0; who = 'pass'; }
    if (!best.c) continue;
    const loss = Math.max(0, S.imps(best.e - actual));
    if (!loss) continue;
    // 場面：新しいAIの側のビッドの流れ（敵のビッドは「(…)」）を最初の4つまで、と、新しいAIの最後のビッドのルール
    const seq = [], rules = tb === 1 ? r.r1 : r.r2;
    let lastRule = '';
    auc.forEach((x, i) => { if (x === 'P' && seq.length === 0) return; if (sideOf(seatAt(i)) === newSide) { if (x !== 'P') lastRule = rules[i] || ''; seq.push(x); } else if (x !== 'P') seq.push('(' + x + ')'); });
    const situation = seq.filter(x => x !== 'P').slice(0, 4).join('-') || 'パス';
    const cat = who === 'decl' ? (best.c && rank(best.c.level, best.c.strain) < rank(c.level, c.strain) && best.c.level < c.level ? 'オーバービッド' : best.c && best.c.level > c.level ? 'アンダービッド' : 'ストレイン違い') + `（${kind(c)}→${kind(best.c)}）`
      : who === 'def' ? `守ったが自分たちの${kind(best.c)}の方が良い` : `パスアウトしたが${kind(best.c)}`;
    out.push({ i: r.i, tb, loss, cat, situation, lastRule, auction: auc.join(' '), contract: ctxt, best: best.c ? `${best.c.level}${best.c.strain === 'N' ? 'NT' : best.c.strain} ${best.c.declarer}` : '', deal: r.deal });
  }
}
const nBoards = rows.filter(r => dd.has(r.i)).length;
const total = out.reduce((t, x) => t + x.loss, 0);
const group = key => { const g = {}; for (const x of out) { const k = key(x); const v = g[k] || (g[k] = { n: 0, loss: 0 }); v.n++; v.loss += x.loss; } return Object.entries(g).sort((a, b) => b[1].loss - a[1].loss); };
let md = `# 新しいAIの失点（実戦でスコアに直結するミス）\n\n${nBoards}局（2テーブル＝${nBoards * 2}回）。失点の合計 ${total} IMP、1回あたり ${(total / nBoards / 2).toFixed(3)} IMP\n\n`;
md += `## 種類ごと\n\n| 種類 | 回数 | 失点(IMP) | 1回あたり |\n|---|---|---|---|\n`;
for (const [k, v] of group(x => x.cat)) md += `| ${k} | ${v.n} | ${v.loss} | ${(v.loss / v.n).toFixed(2)} |\n`;
md += `\n## 場面（新しいAIの側の流れ、最初の4つ）ごと（上位40）\n\n| 場面 | 回数 | 失点(IMP) |\n|---|---|---|\n`;
for (const [k, v] of group(x => x.situation).slice(0, 40)) md += `| ${k} | ${v.n} | ${v.loss} |\n`;
md += `\n## 最後のビッドのルールごと（上位30）\n\n| ルール | 回数 | 失点(IMP) |\n|---|---|---|\n`;
for (const [k, v] of group(x => x.lastRule || '（なし）').slice(0, 30)) md += `| ${k} | ${v.n} | ${v.loss} |\n`;
md += `\n## 場面×種類（上位40）\n\n| 場面 | 種類 | 回数 | 失点(IMP) |\n|---|---|---|---|\n`;
for (const [k, v] of group(x => x.situation + '｜' + x.cat).slice(0, 40)) { const [a, b] = k.split('｜'); md += `| ${a} | ${b} | ${v.n} | ${v.loss} |\n`; }
if (outFile) { fs.writeFileSync(outFile, md); fs.writeFileSync(outFile.replace(/\.md$/, '.json'), JSON.stringify(out)); }
console.log(md.split('\n').slice(0, 30).join('\n'));
