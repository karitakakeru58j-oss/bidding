// コントラクトの採点（ダブルダミーを現実に近づける調整つき）
//   1. 敵（ディフェンダー）の2人の手を、オークションと合う形で何通りも配り直して平均する（その局の配りの運を除く）
//   2. オープニングリードはルールで現実的に選び、その後だけダブルダミーで計算する
//   3. ぎりぎりのコントラクトは成功率を割り引く（余裕0トリック＝MARGIN0、1トリック足りない＝MINUS1 の確率でメイク）
// ダブルダミーの計算（solver）は外から渡す：solve(deal, trick, toPlay, trump) → toPlay側が取れる残りのトリック数（Promise）
//   deal = { N:[{suit,rank}], E:[...], S:[...], W:[...] }、trump = 'S'|'H'|'D'|'C'|'NT'
(function (root) {
  const E = typeof module !== 'undefined' && module.exports ? require('./engine.js') : root.BridgeEngine;
  const SEATS = ['N', 'E', 'S', 'W'], SUITS = ['S', 'H', 'D', 'C'], RANKS = 'AKQJT98765432';
  // sd：シングルダミーの試算をする（solveAll を渡したとき）。worlds＝ディクレアラーが考える敵の手の数。sdStrains＝試算し直すスートの数。
  //   シングルダミーのときは、余裕0のメイク・1ダウンの割引（MARGIN0・MINUS1）は使わない（当てものの失敗は試算に入っている）
  // sdMax：1つのコントラクトでシングルダミーを試算する配りの上限（それ以上は試算した配りでの成功の割合を当てはめる）
  const CONFIG = { vul: false, layouts: 16, MARGIN0: 0.75, MINUS1: 0.1, worlds: 6, sdStrains: 2, sdMax: 4 };
  const next = s => SEATS[(SEATS.indexOf(s) + 1) % 4];
  const partner = s => SEATS[(SEATS.indexOf(s) + 2) % 4];
  const side = s => (s === 'N' || s === 'S') ? 'NS' : 'EW';
  const HCP = { A: 4, K: 3, Q: 2, J: 1 };
  const hcpOf = h => SUITS.reduce((t, s) => t + [...h[s]].reduce((u, c) => u + (HCP[c] || 0), 0), 0);

  // 得点（vul＝バルなら true）
  function scoreOf(c, tricks, vul = false) {
    if (!c) return 0;
    const need = c.level + 6, minor = c.strain === 'C' || c.strain === 'D';
    if (tricks < need) {
      const down = need - tricks, x = c.doubled === 2 ? 2 : 1;
      if (!c.doubled) return -down * (vul ? 100 : 50);
      if (vul) return -x * (200 + (down - 1) * 300);
      return -x * (down === 1 ? 100 : down === 2 ? 300 : down === 3 ? 500 : 500 + (down - 3) * 300);
    }
    const per = minor ? 20 : 30, mult = c.doubled === 2 ? 4 : c.doubled ? 2 : 1;
    let trickPts = (c.level * per + (c.strain === 'N' ? 10 : 0)) * mult;
    let s = trickPts + (trickPts >= 100 ? (vul ? 500 : 300) : 50);
    if (c.level === 6) s += vul ? 750 : 500; if (c.level === 7) s += vul ? 1500 : 1000;
    if (c.doubled) s += c.doubled === 2 ? 100 : 50;
    const over = tricks - need;
    s += over * (c.doubled ? (c.doubled === 2 ? 200 : 100) * (vul ? 2 : 1) : per);
    return s;
  }
  function imps(diff) {
    const t = [20, 50, 90, 130, 170, 220, 270, 320, 370, 430, 500, 600, 750, 900, 1100, 1300, 1500, 1750, 2000, 2250, 2500, 3000, 3500, 4000];
    const a = Math.abs(diff); let i = 0; while (i < t.length && a >= t[i]) i++;
    return diff < 0 ? -i : i;
  }

  // オープニングリード（ルール）
  function leadCard(hand, trump, partnerSuits, oppSuits) {
    const ranks = s => [...hand[s]];
    const cand = SUITS.filter(s => hand[s].length && s !== trump);
    const seqTop = s => { const x = hand[s]; for (let i = 0; i + 1 < x.length; i++) { const a = RANKS.indexOf(x[i]), b = RANKS.indexOf(x[i + 1]); if (b === a + 1 && a <= RANKS.indexOf('T')) return x[i]; } return null; };
    const pick = (s, card) => ({ suit: s, rank: card });
    // パートナーのスート
    for (const s of partnerSuits) if (hand[s].length && s !== trump) {
      const x = ranks(s);
      if (x.length <= 2) return pick(s, x[0]);
      if (x[0] === 'A' && trump !== 'NT') return pick(s, 'A');
      return pick(s, /[AKQJ]/.test(x[0]) && seqTop(s) ? seqTop(s) : x[x.length - 1]);
    }
    if (trump === 'NT') {
      const s = cand.filter(x => !oppSuits.includes(x)).sort((a, b) => hand[b].length - hand[a].length || hcpS(hand, b) - hcpS(hand, a))[0] || cand[0];
      const x = ranks(s), st = seqTop(s);
      if (st && RANKS.indexOf(st) <= RANKS.indexOf('Q')) return pick(s, st);
      return pick(s, x.length >= 4 ? x[3] : x[x.length - 1]);
    }
    // スートのコントラクト：AK・KQ・QJなどのシークエンス → サイドのシングルトン → 何もないスートのトップ → それ以外は小さいカード
    for (const s of cand) { const st = seqTop(s); if (st && (st === 'A' ? hand[s].includes('K') : true) && RANKS.indexOf(st) <= RANKS.indexOf('J')) return pick(s, st); }
    const single = cand.find(s => hand[s].length === 1 && !hand[s].includes('A') && hand[trump].length <= 3);
    if (single) return pick(single, hand[single]);
    const nothing = cand.filter(s => !/[AKQ]/.test(hand[s]) && !oppSuits.includes(s)).sort((a, b) => hand[b].length - hand[a].length)[0];
    if (nothing) return pick(nothing, hand[nothing][0]);
    const s = cand.filter(x => !hand[x].startsWith('A')).sort((a, b) => hand[b].length - hand[a].length)[0] || cand[0] || trump;
    const x = ranks(s); return pick(s, x[x.length - 1]);
  }
  function hcpS(hand, s) { return [...hand[s]].reduce((u, c) => u + (HCP[c] || 0), 0); }

  // ディフェンダーの手の条件（オークションから大まかに）
  function constraintsOf(auction, dealer) {
    const d = SEATS.indexOf(dealer), cons = {};
    for (const s of SEATS) cons[s] = { minLen: {}, minHcp: 0, maxHcp: 37 };
    let opened = false;
    auction.forEach((c, i) => {
      const seat = SEATS[(d + i) % 4], k = cons[seat];
      if (E.isBid(c)) {
        const lv = Number(c[0]), s = c[1];
        if (!opened) { k.minHcp = Math.max(k.minHcp, lv === 1 ? 11 : 5); opened = true; }
        else k.minHcp = Math.max(k.minHcp, 5);
        if (s !== 'N' && lv <= 3) k.minLen[s] = Math.max(k.minLen[s] || 0, (lv === 1 && (s === 'C' || s === 'D') && !Object.keys(k.minLen).length) ? 3 : 5);
      } else if (c === 'P' && !opened) k.maxHcp = Math.min(k.maxHcp, 12);
    });
    return cons;
  }
  function okHand(h, k) {
    const p = hcpOf(h);
    if (p < k.minHcp || p > k.maxHcp) return false;
    for (const s in k.minLen) if (h[s].length < k.minLen[s]) return false;
    return true;
  }
  // ディクレアラーとダミーの手はそのまま、ディフェンダー2人の26枚を配り直す
  function layouts(deal, declarer, auction, dealer, n, rnd = Math.random) {
    const dum = partner(declarer), d1 = next(declarer), d2 = partner(d1);
    const cons = constraintsOf(auction, dealer);
    const pool = [];
    for (const s of [d1, d2]) for (const su of SUITS) for (const r of deal[s][su]) pool.push(su + r);
    const out = [deal];
    for (let tries = 0; out.length < n && tries < n * 300; tries++) {
      for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]]; }
      const mk = cards => { const h = { S: '', H: '', D: '', C: '' }; for (const su of SUITS) h[su] = cards.filter(c => c[0] === su).map(c => c[1]).sort((a, b) => RANKS.indexOf(a) - RANKS.indexOf(b)).join(''); return h; };
      const h1 = mk(pool.slice(0, 13)), h2 = mk(pool.slice(13));
      if (!okHand(h1, cons[d1]) || !okHand(h2, cons[d2])) continue;
      out.push({ [declarer]: deal[declarer], [dum]: deal[dum], [d1]: h1, [d2]: h2 });
    }
    return out;
  }
  const toCards = deal => { const D = {}; for (const s of SEATS) { D[s] = []; for (const su of SUITS) for (const r of deal[s][su]) D[s].push({ suit: su, rank: r }); } return D; };

  // ===== シングルダミー（ディクレアラーは敵の手を見ないでプレイする）の試算 =====
  //   ディフェンダー：本当の配りのダブルダミーで最善のカード
  //   ディクレアラー（ダミーのカードも）：まだ見えていない敵のカードを、それまでに分かったこと（ショウアウト）と矛盾しないように
  //   何通りも配り直し、その平均でトリックが一番多くなるカードを選ぶ（2wayフィネスのような当てものは当たったり外れたりする）
  const RV = r => 14 - RANKS.indexOf(r);
  const sameCard = (a, b) => a.suit === b.suit && a.rank === b.rank;
  // 残りのカード全体の中で、同じ人のカードが続いていれば同じ価値（DDSは代表の1枚だけ返す）
  function scoreOfCard(list, card, hands) {
    const hit = list.find(x => sameCard(x, card));
    if (hit) return hit.score;
    const owner = SEATS.find(s => hands[s].some(x => sameCard(x, card)));
    const all = [];
    for (const s of SEATS) for (const x of hands[s]) if (x.suit === card.suit) all.push({ ...x, s });
    all.sort((a, b) => RV(b.rank) - RV(a.rank));
    const i = all.findIndex(x => x.rank === card.rank);
    for (const dir of [-1, 1]) for (let j = i + dir; j >= 0 && j < all.length && all[j].s === owner; j += dir) {
      const h = list.find(x => sameCard(x, all[j])); if (h) return h.score;
    }
    return null;
  }
  function trickWinner(cards, seats, trump) {
    let w = 0;
    for (let i = 1; i < cards.length; i++) {
      const a = cards[w], b = cards[i];
      if (b.suit === a.suit ? RV(b.rank) > RV(a.rank) : (trump !== 'NT' && b.suit === trump && a.suit !== trump)) w = i;
    }
    return seats[w];
  }
  // rows：[{ L, lead, t }]（t＝ダブルダミーのトリック）。余裕0か1トリックの配りをシングルダミーで試算して t を置き換える。
  //   上限（sdMax）を超えた分は、試算した配りで「ダブルダミーのトリックが取れた割合」q を付けておく
  async function sdRows(rows, need, declarer, trump, cfg) {
    const marg = rows.filter(r => r.t - need >= 0 && r.t - need <= 1);
    let kept = 0, done = 0;
    for (const r of marg.slice(0, cfg.sdMax)) {
      const t = await sdPlay(cfg.solveAll, toCards(r.L), declarer, trump, r.lead, cfg.worlds, cfg.rnd || Math.random);
      if (t >= r.t) kept++;
      r.t = t; done++;
    }
    const q = done ? kept / done : 1;
    for (const r of marg.slice(cfg.sdMax)) r.q = q;
  }
  // deal：本当の配り（{N:[{suit,rank}],...}）。lead：オープニングリード。戻り値：ディクレアラー側のトリック数
  async function sdPlay(solveAll, deal, declarer, trump, lead, worlds, rnd) {
    const H = {}; for (const s of SEATS) H[s] = deal[s].slice();
    const dum = partner(declarer), d1 = next(declarer), d2 = partner(d1);
    const voids = { [d1]: new Set(), [d2]: new Set() };
    let leader = d1, won = 0, first = true;
    for (let t = 0; t < 13; t++) {
      const trick = [], seats = [];
      let seat = leader;
      for (let k = 0; k < 4; k++, seat = next(seat)) {
        let card;
        const led = trick[0] && trick[0].suit;
        const legal = H[seat].filter(x => !led || x.suit === led);
        const cands = legal.length ? legal : H[seat];
        if (first && k === 0) card = lead;
        else if (cands.length === 1) card = cands[0];
        else if (seat === d1 || seat === d2) {
          // 同じ価値のカードからはランダムに選ぶ（いつも同じ捨て方をして、ディクレアラーに枚数を読ませない）
          const list = await solveAll(H, trick, seat, trump);
          const best = Math.max(...cands.map(x => scoreOfCard(list, x, H) ?? -1));
          const tops = cands.filter(x => (scoreOfCard(list, x, H) ?? -1) === best);
          card = tops[Math.floor(rnd() * tops.length)] || cands[0];
        } else if (await (async () => {
          // 本当の配りで、どのカードを出しても取れるトリックが同じなら当てものはないので、そのまま小さいカードを出す（計算を省く）
          const list = await solveAll(H, trick, seat, trump);
          const v = cands.map(x => scoreOfCard(list, x, H));
          if (v.every(x => x === v[0])) { card = cands.slice().sort((p, q) => RV(p.rank) - RV(q.rank))[0]; return true; }
          return false;
        })()) {
          // 決まった
        } else {
          // ディクレアラー側：見えていない敵のカードを配り直して平均
          const unseen = [...H[d1], ...H[d2]], n1 = H[d1].length;
          const sum = new Map(cands.map(x => [x.suit + x.rank, 0]));
          let got = 0;
          const nw = t < 2 ? Math.max(3, Math.ceil(worlds / 2)) : worlds; // 最初の2トリックは計算が重いので半分
          for (let w = 0, tries = 0; w < nw && tries < nw * 50; tries++) {
            const pool = unseen.slice();
            for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]]; }
            const a = pool.slice(0, n1), b = pool.slice(n1);
            if (a.some(x => voids[d1].has(x.suit)) || b.some(x => voids[d2].has(x.suit))) continue;
            w++;
            const W = { [declarer]: H[declarer], [dum]: H[dum], [d1]: a, [d2]: b };
            const list = await solveAll(W, trick, seat, trump);
            for (const x of cands) { const v = scoreOfCard(list, x, W); if (v != null) sum.set(x.suit + x.rank, sum.get(x.suit + x.rank) + v); }
            got++;
          }
          let best = -Infinity;
          // 同じ平均なら小さいカード
          for (const x of cands.slice().sort((p, q) => RV(p.rank) - RV(q.rank))) { const v = sum.get(x.suit + x.rank); if (v > best) { best = v; card = x; } }
          if (!got) card = cands[0];
        }
        if (led && card.suit !== led && (seat === d1 || seat === d2)) voids[seat].add(led);
        H[seat] = H[seat].filter(x => !sameCard(x, card));
        trick.push({ suit: card.suit, rank: card.rank }); seats.push(seat);
        first = false;
      }
      leader = trickWinner(trick, seats, trump);
      if (leader === declarer || leader === dum) won++;
    }
    return won;
  }

  // 1つのコントラクトを採点する：{ tricks: 平均トリック, pMake: 成功率, exp: 期待得点（ディクレアラー側から）, n }
  async function evalContract(solve, deal, c, auction, dealer, opts = {}) {
    const cfg = { ...CONFIG, ...opts };
    if (!c) return { tricks: 0, pMake: 0, exp: 0, n: 0 };
    const trump = c.strain === 'N' ? 'NT' : c.strain;
    const leader = next(c.declarer), dummy = partner(c.declarer);
    const dd = SEATS.indexOf(dealer);
    const bidsOf = seat => auction.filter((x, i) => E.isBid(x) && SEATS[(dd + i) % 4] === seat && x[1] !== 'N').map(x => x[1]);
    const sd = !!cfg.solveAll;
    const lays = layouts(deal, c.declarer, auction, dealer, cfg.layouts, cfg.rnd);
    const need = c.level + 6;
    let tSum = 0, pSum = 0, sSum = 0;
    const rows = [];
    for (const L of lays) {
      const lead = leadCard(L[leader], trump, bidsOf(partner(leader)), [...bidsOf(c.declarer), ...bidsOf(dummy)]);
      const D = toCards(L);
      D[leader] = D[leader].filter(x => !(x.suit === lead.suit && x.rank === lead.rank));
      rows.push({ L, lead, t: await solve(D, [lead], dummy, trump) });
    }
    // シングルダミーはダブルダミー以下。ダブルダミーで余裕0か1トリックの配りだけ試算する（ダウンはそのまま、余裕2以上はほぼメイク）
    if (sd) await sdRows(rows, need, c.declarer, trump, cfg);
    for (const { t, q } of rows) {
      // q：シングルダミーで試算しなかった配りに当てはめる「ダブルダミーのトリックが取れる割合」（取れなければ1トリック少ない）
      for (const [tt, w] of q == null ? [[t, 1]] : [[t, q], [t - 1, 1 - q]]) {
        if (!w) continue;
        const m = tt - need;
        const pm = sd ? (m >= 0 ? 1 : 0) : m >= 1 ? 1 : m === 0 ? cfg.MARGIN0 : m === -1 ? cfg.MINUS1 : 0;
        tSum += w * tt; pSum += w * pm;
        // 成功：DDのトリック（余裕0・-1なら、ちょうどメイク）、失敗：余裕0・-1なら1ダウン、それ以外はDDのダウン
        const make = scoreOf(c, Math.max(tt, need), cfg.vul), fail = scoreOf(c, Math.min(tt, need - 1), cfg.vul);
        sSum += w * (pm * make + (1 - pm) * fail);
      }
    }
    const n = lays.length;
    return { tricks: tSum / n, pMake: pSum / n, exp: sSum / n, n };
  }
  const bidsOf2 = (auction, dealer, seat) => { const dd = SEATS.indexOf(dealer); return auction.filter((x, i) => E.isBid(x) && SEATS[(dd + i) % 4] === seat && x[1] !== 'N').map(x => x[1]); };
  // トリック数の一覧から、届くコントラクトのうち期待得点が最大の代
  function bestLevel(tr, strain, decl, cfg, reach) {
    let best = { exp: -Infinity, c: null };
    for (let level = 1; level <= 7; level++) {
      const c = { level, strain, doubled: 0, declarer: decl };
      if (!reach(c)) continue;
      let s = 0;
      for (const x of tr) for (const [t, w] of typeof x === 'number' ? [[x, 1]] : [[x.t, x.q], [x.t - 1, 1 - x.q]]) {
        if (!w) continue;
        const m = t - (level + 6); const pm = cfg.sdMode ? (m >= 0 ? 1 : 0) : m >= 1 ? 1 : m === 0 ? cfg.MARGIN0 : m === -1 ? cfg.MINUS1 : 0;
        s += w * (pm * scoreOf(c, Math.max(t, level + 6), cfg.vul) + (1 - pm) * scoreOf(c, Math.min(t, level + 5), cfg.vul));
      }
      s /= tr.length;
      if (s > best.exp) best = { exp: s, c };
    }
    return best;
  }
  // ある側の一番良いコントラクト（同じ配り直しで、各スートの最善ディフェンスのDDから成功率の割引をかけて期待得点が最大のもの）
  async function bestFor(solve, deal, seatSide, auction, dealer, opts = {}) {
    const cfg = { ...CONFIG, ...opts };
    const decls = seatSide === 'NS' ? ['N', 'S'] : ['E', 'W'];
    // 実際のオークションでその側が最初にしたビッドより低いコントラクトには届かない（確実に1♠オープンする手があるのに1♥など）
    const dd0 = SEATS.indexOf(dealer);
    const fi = auction.findIndex((x, i) => E.isBid(x) && decls.includes(SEATS[(dd0 + i) % 4]));
    const floor = fi >= 0 ? auction[fi] : null;
    const reach = c => !floor || (c.level - 1) * 5 + 'CDHSN'.indexOf(c.strain) >= (Number(floor[0]) - 1) * 5 + 'CDHSN'.indexOf(floor[1]);
    const perStrain = [];
    let best = { exp: -Infinity, c: null };
    for (const strain of ['N', 'S', 'H', 'D', 'C']) {
      // ディクレアラーは長さの合計が多い方（NTは点の多い方）
      const decl = strain === 'N' ? (hcpOf(deal[decls[0]]) >= hcpOf(deal[decls[1]]) ? decls[0] : decls[1]) : (deal[decls[0]][strain].length >= deal[decls[1]][strain].length ? decls[0] : decls[1]);
      const lays = layouts(deal, decl, auction, dealer, cfg.layouts, cfg.rnd);
      const tr = [], trump = strain === 'N' ? 'NT' : strain, leader = next(decl), dd = SEATS.indexOf(dealer);
      const bidsOf = seat => auction.filter((x, i) => E.isBid(x) && SEATS[(dd + i) % 4] === seat && x[1] !== 'N').map(x => x[1]);
      for (const L of lays) {
        // 実際のコントラクトと同じく、オープニングリードはルールで選ぶ
        const lead = leadCard(L[leader], trump, bidsOf(partner(leader)), [...bidsOf(decl), ...bidsOf(partner(decl))]);
        const D = toCards(L); D[leader] = D[leader].filter(x => !(x.suit === lead.suit && x.rank === lead.rank));
        tr.push(await solve(D, [lead], partner(decl), trump));
      }
      const sb = bestLevel(tr, strain, decl, cfg, reach);
      if (cfg.debug) console.log('DD', strain, decl, tr.join(','), sb.c && sb.c.level, Math.round(sb.exp));
      perStrain.push({ strain, decl, lays, tr, ...sb });
      if (sb.exp > best.exp) best = sb;
    }
    if (!cfg.solveAll) return best;
    // シングルダミー：ダブルダミーで良かったスートの上位だけ試算し直す
    best = { exp: -Infinity, c: null };
    for (const x of perStrain.filter(x => x.c).sort((a, b) => b.exp - a.exp).slice(0, cfg.sdStrains)) {
      const trump = x.strain === 'N' ? 'NT' : x.strain, leader = next(x.decl);
      // ダブルダミーで一番良かった代に対して、余裕0か1トリックの配りだけシングルダミーで試算し直す
      const need = x.c.level + 6;
      const rows = x.lays.map((L, k) => ({ L, t: x.tr[k], lead: leadCard(L[leader], trump, bidsOf2(auction, dealer, partner(leader)), [...bidsOf2(auction, dealer, x.decl), ...bidsOf2(auction, dealer, partner(x.decl))]) }));
      await sdRows(rows, need, x.decl, trump, cfg);
      const tr = rows.map(r => r.q == null ? r.t : { t: r.t, q: r.q });
      if (cfg.debug) console.log('SD', x.strain, x.decl, 'DD', x.tr.join(','), '→', tr.map(v => typeof v === 'number' ? v : v.t + '(' + v.q + ')').join(','));
      const sb = bestLevel(tr, x.strain, x.decl, { ...cfg, sdMode: true }, reach);
      if (sb.exp > best.exp) best = sb;
    }
    return best;
  }

  // ===== 実際のコントラクトと一番良いコントラクトを、同じ条件で比べる =====
  //   敵の手の配り直し・オープニングリード・シングルダミーの試算の結果を、全部の候補で共通に使う（運の差が損に入らない）
  //   contracts：比べたいコントラクトの配列（null＝パスアウト）。戻り値：{ actual: [{exp, pMake, tricks}], best: {c, exp} }
  //   一番良いは、その側の届くコントラクトと、比べたいコントラクト（その側のもの）の中の最大
  function scoreTr(tr, c, cfg) {
    let s = 0, p = 0, tt = 0, n = 0;
    for (const x of tr) for (const [t, w] of typeof x === 'number' ? [[x, 1]] : [[x.t, x.q], [x.t - 1, 1 - x.q]]) {
      if (!w) continue;
      const need = c.level + 6, m = t - need;
      const pm = cfg.sdMode ? (m >= 0 ? 1 : 0) : m >= 1 ? 1 : m === 0 ? cfg.MARGIN0 : m === -1 ? cfg.MINUS1 : 0;
      s += w * (pm * scoreOf(c, Math.max(t, need), cfg.vul) + (1 - pm) * scoreOf(c, Math.min(t, need - 1), cfg.vul));
      p += w * pm; tt += w * t; n += w;
    }
    return { exp: s / n, pMake: p / n, tricks: tt / n };
  }
  async function judge(solve, deal, contracts, seatSide, auction, dealer, opts = {}) {
    const cfg = { ...CONFIG, ...opts }, sd = !!cfg.solveAll;
    const decls = seatSide === 'NS' ? ['N', 'S'] : ['E', 'W'];
    const dd0 = SEATS.indexOf(dealer);
    const fi = auction.findIndex((x, i) => E.isBid(x) && decls.includes(SEATS[(dd0 + i) % 4]));
    const floor = fi >= 0 ? auction[fi] : null;
    const reach = c => !floor || (c.level - 1) * 5 + 'CDHSN'.indexOf(c.strain) >= (Number(floor[0]) - 1) * 5 + 'CDHSN'.indexOf(floor[1]);
    const bidsOf = seat => auction.filter((x, i) => E.isBid(x) && SEATS[(dd0 + i) % 4] === seat && x[1] !== 'N').map(x => x[1]);
    // 敵の手の配り直しは1回だけ（ディクレアラーがどちらでも、配り直すのは同じ敵の2人）
    const lays = layouts(deal, decls[0], auction, dealer, cfg.layouts, cfg.rnd);
    const mine = contracts.map(c => c && decls.includes(c.declarer) ? c : null);
    const cache = {};
    const rowsFor = async (strain, decl) => {
      const key = strain + decl;
      if (cache[key]) return cache[key];
      const trump = strain === 'N' ? 'NT' : strain, leader = next(decl), dum = partner(decl);
      const rows = [];
      for (const L of lays) {
        const lead = leadCard(L[leader], trump, bidsOf(partner(leader)), [...bidsOf(decl), ...bidsOf(dum)]);
        const D = toCards(L); D[leader] = D[leader].filter(x => !(x.suit === lead.suit && x.rank === lead.rank));
        rows.push({ L, lead, t: await solve(D, [lead], dum, trump) });
      }
      return (cache[key] = { strain, decl, trump, rows });
    };
    // ダブルダミーで全部のスートを比べる（ディクレアラーは長さの合計が多い方、NTは点の多い方。比べたいコントラクトのスートはそのディクレアラー）
    const groups = [];
    for (const strain of ['N', 'S', 'H', 'D', 'C']) {
      const given = mine.find(c => c && c.strain === strain);
      const decl = given ? given.declarer : strain === 'N' ? (hcpOf(deal[decls[0]]) >= hcpOf(deal[decls[1]]) ? decls[0] : decls[1]) : (deal[decls[0]][strain].length >= deal[decls[1]][strain].length ? decls[0] : decls[1]);
      const g = await rowsFor(strain, decl);
      groups.push({ ...g, dd: bestLevel(g.rows.map(r => r.t), strain, decl, cfg, reach), given: mine.filter(c => c && c.strain === strain) });
    }
    // シングルダミー：ダブルダミーで上位のスートと、比べたいコントラクトのスートだけ試算する
    const sdGroups = sd ? groups.filter(g => g.dd.c).sort((a, b) => b.dd.exp - a.dd.exp).slice(0, cfg.sdStrains) : [];
    for (const g of groups) if (sd && g.given.length && !sdGroups.includes(g)) sdGroups.push(g);
    const trOf = new Map();
    for (const g of sdGroups) {
      const needs = [g.dd.c ? g.dd.c.level + 6 : null, ...g.given.map(c => c.level + 6)].filter(Boolean);
      const rows = g.rows.map(r => ({ ...r }));
      const marg = rows.filter(r => needs.some(n => r.t - n >= 0 && r.t - n <= 1));
      let kept = 0, done = 0;
      for (const r of marg.slice(0, cfg.sdMax)) {
        const t = await sdPlay(cfg.solveAll, toCards(r.L), g.decl, g.trump, r.lead, cfg.worlds, cfg.rnd || Math.random);
        if (t >= r.t) kept++;
        r.t = t; done++;
      }
      const q = done ? kept / done : 1;
      for (const r of marg.slice(cfg.sdMax)) r.q = q;
      trOf.set(g, rows.map(r => r.q == null ? r.t : { t: r.t, q: r.q }));
    }
    const cfgS = sd ? { ...cfg, sdMode: true } : cfg;
    const trFor = g => trOf.get(g) || g.rows.map(r => r.t);
    let best = { exp: -Infinity, c: null };
    for (const g of sd ? sdGroups : groups) { const b = bestLevel(trFor(g), g.strain, g.decl, cfgS, reach); if (b.exp > best.exp) best = b; }
    const actual = contracts.map(c => {
      if (!c) return { exp: 0, pMake: 0, tricks: 0 };
      const g = groups.find(x => x.strain === c.strain && x.decl === c.declarer);
      if (!g) return null; // 反対側のコントラクト（このときは別に計算する）
      return scoreTr(trFor(g), c, cfgS);
    });
    // 比べたいコントラクトの方が良ければ、それが一番良い
    contracts.forEach((c, i) => { if (c && actual[i] && actual[i].exp > best.exp) best = { c, exp: actual[i].exp }; });
    return { actual, best };
  }

  const api = { CONFIG, judge, scoreTr, scoreOf, imps, leadCard, layouts, constraintsOf, evalContract, bestFor, toCards, sdPlay };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.BridgeScore = api;
})(typeof window !== 'undefined' ? window : globalThis);
