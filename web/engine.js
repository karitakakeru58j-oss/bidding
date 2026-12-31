/*
 * engine.js — ビッドを決める「AI」本体
 *
 * 仕組み（3段構え）
 *   1. ルール表（RULES）: ビッドシステムを「この流れで、こういう手なら、このビッド」と書いた表。
 *      上から順に調べて、最初に当てはまったものを選ぶ。
 *   2. 汎用判断（fallback）: ルール表にない流れでは、パートナーの示した点数・枚数から
 *      「合計点とフィット」でゲーム/パートスコアを判断する。
 *   3. あなたの回答例（examples）: 同じオークションの流れで、点数・形がほぼ同じ手に
 *      あなたが別のビッドを答えていたら、ルールよりあなたの答えを優先する。
 *
 * ブラウザでもNode.jsでも動くように書いてある。
 */
(function (root) {
  'use strict';

  const ENGINE_VERSION = '0.40.2';
  const SUITS = ['S', 'H', 'D', 'C'];           // 表示順（♠♥♦♣）
  const STRAINS = ['C', 'D', 'H', 'S', 'N'];     // ビッドの順位
  const RANKS = 'AKQJT98765432';
  const SEATS = ['N', 'E', 'S', 'W'];
  const SYM = { S: '♠', H: '♥', D: '♦', C: '♣', N: 'NT' };
  const JA_SUIT = { S: 'スペード', H: 'ハート', D: 'ダイヤ', C: 'クラブ', N: 'ノートランプ' };

  // ------------------------------------------------------------------
  // コール（ビッド）の基本操作。内部表記: "1C".."7N", "P"
  // ------------------------------------------------------------------
  function isBid(c) { return /^[1-7][CDHSN]$/.test(c); }
  function rankOf(c) { return (Number(c[0]) - 1) * 5 + STRAINS.indexOf(c[1]); }
  function levelOf(c) { return Number(c[0]); }
  function strainOf(c) { return c[1]; }
  function callText(c) {
    if (c === 'P') return 'パス';
    if (c === 'X') return 'ダブル';
    if (c === 'XX') return 'リダブル';
    return c[0] + SYM[c[1]];
  }
  function callPbn(c) {
    if (c === 'P') return 'Pass';
    if (!isBid(c)) return c;
    return c[0] + (c[1] === 'N' ? 'NT' : c[1]);
  }
  function parseCall(s) {
    s = String(s).trim().toUpperCase();
    if (s === 'PASS' || s === 'P' || s === 'AP') return 'P';
    if (s === 'X' || s === 'XX') return s;
    const m = s.match(/^([1-7])(NT|N|C|D|H|S)$/);
    return m ? m[1] + m[2][0] : null;
  }
  function gameLevel(strain) { return strain === 'N' ? 3 : (strain === 'H' || strain === 'S') ? 4 : 5; }

  // ------------------------------------------------------------------
  // ハンドの評価
  // hand = {S:'AKQ2', H:'T9', D:'...', C:'...'}（強い順の文字列）
  // ------------------------------------------------------------------
  const HCP = { A: 4, K: 3, Q: 2, J: 1 };
  // パートナーのテイクアウト・ダブル（リオープン・バランシングも）をパスしてペナルティにする条件（v0.39.3の条件＋ギリギリなら合計20点）：
  //   敵のスートが5枚以上で4点以上、または4枚以上でトップ3枚（AKQ）のうち2枚以上。
  //   内容がギリギリ（5枚以上でAKQの2枚、4枚以上でAKQの3枚がそろっていない）なら、パートナーの最低点と合わせてHCPが20点以上
  //   pMin＝パートナーのダブルの最低点。戻り値：パスしてよいなら説明の文字列、だめなら null
  function penaltyPass(h, Y, pMin) {
    const n = h.len[Y];
    if (!((n >= 5 && h.sHcp[Y] >= 4) || (n >= 4 && h.top3(Y) >= 2))) return null;
    const good = (n >= 5 && h.top3(Y) >= 2) || (n >= 4 && h.top3(Y) === 3);
    if (good) return `${JA_SUIT[Y]}が内容の良い${n}枚`;
    const tot = h.rawHcp + pMin;
    return tot >= 20 ? `${JA_SUIT[Y]}が${n}枚（内容はギリギリだが、パートナーの最低${pMin}点と合わせて${tot}点）` : null;
  }
  function evaluate(hand) {
    const len = {}, sHcp = {};
    let hcp = 0;
    for (const s of SUITS) {
      len[s] = hand[s].length;
      sHcp[s] = 0;
      for (const c of hand[s]) sHcp[s] += HCP[c] || 0;
      hcp += sHcp[s];
    }
    const sorted = SUITS.map(s => len[s]).sort((a, b) => b - a);
    const pattern = sorted.join('');
    const balanced = pattern === '4333' || pattern === '4432' || pattern === '5332';
    const count = (s, set) => [...hand[s]].filter(c => set.includes(c)).length;
    const h = {
      hand, len, sHcp, hcp, pattern, balanced,
      top3: s => count(s, 'AKQ'),
      top5: s => count(s, 'AKQJT'),
      stopper: s => {
        const x = hand[s], n = x.length;
        return x.includes('A') || (x.includes('K') && n >= 2) || (x.includes('Q') && n >= 3) || n >= 4; // A／Kの2枚以上／Qの3枚以上／4枚以上
      },
      longest: () => SUITS.slice().sort((a, b) => len[b] - len[a] || STRAINS.indexOf(b) - STRAINS.indexOf(a))[0],
      shortSuits: () => SUITS.filter(s => len[s] <= 1),
      twoLongest: sorted[0] + sorted[1],
    };
    // 強さの補正（端数）：3枚以上のスートの10=1/3、5枚以上のスートのA・K=1/2、Q・J=1/3（1スート最大1点）
    //   内容が標準以上の6枚以上のスートは、6枚目から1枚ごとに+1（そのスートを示すときの強さ：h.adjWith(s)）
    //   2枚以下のスートで、より強い札（A・K）がないQ・Jは0.5点減らす（Qx=1.5、Jx=0.5、QJ=2。QT・JTは減らさない）
    let bonus = 0;
    const lenB = { S: 0, H: 0, D: 0, C: 0 }; // 6枚目以降の加点（スートごと）
    for (const s of SUITS) {
      const x = hand[s];
      const shortBare = x.length <= 2 && !/[AKT]/.test(x);
      let long = 0;
      for (const c of x) {
        if (shortBare && (c === 'Q' || c === 'J')) bonus -= 1 / 2; // Qx=1.5点、Jx=0.5点、QJ=2点
        if (c === 'T' && x.length >= 3) bonus += 1 / 3;
        if (x.length >= 5) long += (c === 'A' || c === 'K') ? 1 / 2 : (c === 'Q' || c === 'J') ? 1 / 3 : 0;
      }
      bonus += Math.min(1, long);
      // 6枚以上のロングスートは、トリックにできる見込みがあれば6枚目から1枚ごとに+1
      //   条件：A・Kのどちらかを持ち、AKQJ10のうち2枚以上（QJ…のようなA・Kのないスートは加点しない）
      //   さらにスートを立ててから使うためのエントリー：AKQのうち2枚以上ならスート自身がエントリー、
      //   そうでなければサイドのAがあれば+1、サイドのKだけなら+1/2、サイドにA・Kがなければ加点なし
      if (x.length >= 6 && /[AK]/.test(x) && [...x].filter(c => 'AKQJT'.includes(c)).length >= 2) {
        const side = SUITS.filter(t => t !== s).map(t => hand[t]).join('');
        const f = count(s, 'AKQ') >= 2 || side.includes('A') ? 1 : side.includes('K') ? 0.5 : 0;
        lenB[s] = (x.length - 5) * f;
      }
      if (x === 'KQ' || x === 'KQJ') bonus -= 1 / 2;                                     // KQの2枚・KQJの3枚
    }
    h.bonus = bonus;
    h.rawHcp = hcp;             // 補正なしのHCP（表示・回答例の比較用）
    const lenSum = lenB.S + lenB.H + lenB.D + lenB.C;
    h.adjNoLen = hcp + bonus;   // 6枚目以降の加点を除いた強さ（オープン・プリエンプト・オウガスト：長さはビッドが約束している）
    h.adj = hcp + bonus + lenSum; // 補正込みの点数（「強め／弱め」を含めた強さ）
    h.hcp = h.adj;              // ルールの点数はすべて補正込みで判断する
    h.lenB = lenB;
    h.adjWith = s => h.adj;
    // そのスートで promised 枚数をすでに約束しているビッドの強さ：約束した枚数を超えた分だけ加点する
    h.adjFor = (s, promised) => h.adj - lenB[s] + (lenB[s] ? Math.max(0, len[s] - promised) * lenB[s] / (len[s] - 5) : 0);
    // 6枚スートのリビッドの強さ：AKQのうち2枚以上を持つ6枚以上のスートは、A・K・Q・Jの加点の上限を1点から2点に広げる
    h.rebidPts = s => {
      if (len[s] < 6 || h.top3(s) < 2) return h.adjFor(s, 6);
      const raw = [...hand[s]].reduce((t, c) => t + ((c === 'A' || c === 'K') ? 1 / 2 : (c === 'Q' || c === 'J') ? 1 / 3 : 0), 0);
      return h.adjFor(s, 6) + Math.min(2, raw) - Math.min(1, raw); // 6枚スートのリビッドは6枚が前提なので7枚目から加点
    };
    // ダミーポイント：スート s にフィットを示すとき、サイドのショートに点を足す（Kのシングルトンは足さない）
    //   pLen = パートナーがそのスートに持っていると分かっている最低枚数
    // 5-5・6-4のように2スートで10枚以上ある手は、そのどちらかがフィットしたら+1.5（11枚なら+2.5…）
    const twoSuiter = s => {
      const top2 = SUITS.slice().sort((a, b) => len[b] - len[a]).slice(0, 2);
      const sum = len[top2[0]] + len[top2[1]];
      const other = top2.find(x => x !== s);
      // もう一方の長いスートの中身が薄いとき（AかKがない、またはAKQJTが1枚だけ）は加点しない（QJT632のような弱い6枚スートなど）
      return top2.includes(s) && len[s] >= 4 && sum >= 10 && other && /[AK]/.test(hand[other]) && count(other, 'AKQJT') >= 2 ? 1.5 + (sum - 10) : 0;
    };
    h.dpBonus = (s, pLen) => {
      const mine = len[s];
      let t1 = null; // [シングルトン, ボイド]
      if (pLen >= 5 && mine === 3) t1 = [1, 2];       // 3枚サポートのボイドは+2（切り札3枚ではラフの回数が限られる）
      else if (pLen === 3 && mine >= 5) t1 = [1, 3];   // 自分の5枚以上にパートナーの3枚（逆向き）
      else if (pLen >= 5 && mine >= 4) t1 = [4, 5];
      else if (pLen === 4 && mine === 4) t1 = [3, 5];
      else if (pLen === 4 && mine >= 5) t1 = [4, 5];
      if (!t1) return 0;
      // 2スーターの加点は長さを数えているので、6枚目以降の加点はその分差し引く。
      // 切り札のスートの長さも「5枚以上のサポートは1枚ごとに+1」で数えるので差し引く
      let b = twoSuiter(s) ? twoSuiter(s) - lenSum : 0;
      if (pLen >= 5 && mine >= 5 && !twoSuiter(s)) b -= lenB[s];
      // 3枚サポートのダミーは、サイドの長いスートの6枚目以降の加点を数えない（ショートとの二重計上を避ける）
      if (pLen >= 5 && mine === 3) for (const o of SUITS) if (o !== s) b -= lenB[o];
      // 4枚サポートのダミーも同じ：サイドの長いスートはショート（シングルトンの加点）として数えているので、
      // 6枚目以降の加点・2スーターの加点は数えない（例：T987.KQ5432.32.2 は1♠に9〜10点）
      if (pLen >= 5 && mine === 4) { b -= twoSuiter(s) ? twoSuiter(s) - lenSum : 0; for (const o of SUITS) if (o !== s) b -= lenB[o]; }
      // 4枚以上サポートのダミーにA・Kが1枚もない（QJばかり）ときは1.5点割り引く（ダブルダミーでもA・Kのない手は約1点弱い）
      if (pLen >= 5 && mine >= 4 && pattern !== '4333' && !SUITS.some(o => /[AK]/.test(hand[o]))) b -= 1.5; // 4333は3枚サポートと同じ扱い
      for (const o of SUITS) if (o !== s && hand[o] === 'K') b -= 1; // フィットした後のシングルトンのKは2点として数える
      if (pLen >= 5 && mine >= 5) b += mine - 4;     // 5枚以上のサポートは1枚ごとに+1
      for (const o of SUITS) if (o !== s) { if (len[o] === 1 && hand[o] !== 'K') b += t1[0]; else if (len[o] === 0) b += t1[1]; }
      return b;
    };
    h.dp = (s, pLen) => h.adj + h.dpBonus(s, pLen); // ダミーポイント（補正込み）
    // 長いスートを切り札にするとき：パートナーの平均枚数 pAvg と合わせたフィットの大きさで、サイドのショートを加点
    //   8枚 → シングルトン+1／ボイド+3、8.5枚 → +2.5／+4、9枚以上 → +4／+5
    h.dpLong = (s, pAvg) => {
      const f = len[s] + pAvg;
      const t1 = f >= 9 ? [4, 5] : f >= 8.5 ? [2.5, 4] : f >= 8 ? [1, 3] : null;
      let b = 0;
      if (t1) for (const o of SUITS) if (o !== s) { if (len[o] === 1 && hand[o] !== 'K') b += t1[0]; else if (len[o] === 0) b += t1[1]; }
      return h.adj + b;
    };
    return h;
  }

  // ------------------------------------------------------------------
  // パターン照合
  // "1M 1N" のように書く。M=メジャー、m=マイナー、X=任意のスート、
  // Y=Xと別のスート。同じ文字は同じスートを指す。'*'=何でも1つ。
  // ------------------------------------------------------------------
  const VAR_OK = {
    M: s => s === 'H' || s === 'S',
    m: s => s === 'C' || s === 'D',
    X: s => s !== 'N',
    Y: s => s !== 'N',
    Z: s => s !== 'N',
  };
  const patCache = {};
  function matchSeq(pattern, seq) {
    const toks = patCache[pattern] || (patCache[pattern] = pattern.trim() ? pattern.trim().split(/\s+/) : []);
    if (toks.length !== seq.length) return null;
    const b = {};
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i], c = seq[i];
      if (t === '*') continue;
      if (t.length !== 2 || !(t[1] in VAR_OK)) { if (t !== c) return null; continue; }
      if (!isBid(c) || c[0] !== t[0]) return null;
      const v = t[1], s = c[1];
      if (!VAR_OK[v](s)) return null;
      if (b[v] && b[v] !== s) return null;
      if (!b[v] && Object.values(b).includes(s)) return null; // 違う文字は違うスート
      b[v] = s;
    }
    return b;
  }
  function fill(tpl, b) {
    if (tpl === 'P') return 'P';
    return tpl.replace(/[MmXYZOW]/g, ch => {
      if (ch === 'O') return b.M === 'H' ? 'S' : 'H'; // O = もう一方のメジャー
      return b[ch];
    });
  }

  // ------------------------------------------------------------------
  // 「何を示したか」の記録（パートナーの点数・枚数の推定に使う）
  // ------------------------------------------------------------------
  function freshKnow() {
    return { hcp: [0, 37], S: [0, 13], H: [0, 13], D: [0, 13], C: [0, 13], bal: false, stop: [] };
  }
  function merge(know, shows) {
    if (!shows) return;
    for (const k of Object.keys(shows)) {
      if (k === 'bal') { know.bal = know.bal || shows.bal; continue; }
      if (k === 'stop') { for (const s of shows.stop) if (!know.stop.includes(s)) know.stop.push(s); continue; }
      if (!Array.isArray(know[k])) continue; // agree / interest / ctrl はスラムの仕組みで使う
      const [a, b] = shows[k];
      const lo = Math.max(know[k][0], a), hi = Math.min(know[k][1], b);
      know[k] = lo <= hi ? [lo, hi] : [a, b];
    }
  }
  const BAL_SHOWS = { S: [2, 5], H: [2, 5], D: [2, 5], C: [2, 5], bal: true };

  // ------------------------------------------------------------------
  // ルール表
  //   seq   : ここまでの自分たちのビッドの流れ
  //   call  : 選ぶビッド（M,m,X,O などはパターンで決まったスート）
  //   test  : (h, c) => このハンドで選ぶか
  //   shows : このビッドが示す内容（パートナーから見た情報）
  //   force : 1=1巡フォーシング, 'GF'=ゲームフォーシング
  //   why   : 説明文
  // ------------------------------------------------------------------
  const RULES = [];
  let ruleSeq = 0;
  function R(seq, call, test, shows, why, force) {
    RULES.push({ id: 'r' + (++ruleSeq), seq, call, test, shows: shows || null, why, force: force || 0 });
  }
  // 手によってビッドが変わるルール：pick(h,c) → {call, why} / null、
  // interp(call, b, seqBefore) → {shows, force} / null（パートナーから見た意味）
  function RD(seq, pick, interp) {
    RULES.push({ id: 'r' + (++ruleSeq), seq, dyn: true, pick, interp });
  }
  // seq には文字列パターンのほか、関数（seq → 束縛 / null）も使える
  const matchRule = (r, seq) => typeof r.seq === 'function' ? r.seq(seq) : matchSeq(r.seq, seq);
  // a以上・(b+1)未満。補正で端数が付いても「6〜8点」に8.67点が入るようにする
  const between = (x, a, b) => x >= a && x < b + 1;
  // オープンの強さ：補正込み11.5点以上。
  //   1・2番手：AAKだけ（Q・Jなし、Aが2枚以上）の11点もオープン
  //   4番手：12点以上、またはスペード5枚以上で「点数＋スペードの枚数」が15以上
  const opens = (h, c) => {
    const pos = c ? c.pos : 0;
    // オープンの強さは、6枚目以降の加点を入れずに判断する（ウィーク2・プリエンプトの範囲と合わせるため）
    const a = h.adjNoLen;
    // 5332：10点以下は絶対にオープンしない。11点は内容の良いスート（AKQの2枚、またはAKQの1枚とJ・10）か、
    //   有効な10（3枚以上のスートの10）が3枚あるときだけオープン
    if (h.pattern === '5332' && h.rawHcp < 12) {
      if (h.rawHcp <= 10) return false;
      const s5 = SUITS.find(s => h.len[s] === 5);
      const good = h.top3(s5) >= 2 || (h.top3(s5) >= 1 && h.hand[s5].includes('J') && h.hand[s5].includes('T'));
      const tens = SUITS.filter(s => h.len[s] >= 3 && h.hand[s].includes('T')).length;
      if (!good && tens < 3) return false;
      if (pos !== 3) return true;
    }
    if (pos === 3) return a >= 12 || (h.len.S >= 5 && a + h.len.S >= 15);
    if (a >= 11.5) return true;
    if (h.pattern === '4441' && h.adj >= 11) return true; // 4441の11点はオープン
    const honors = SUITS.map(s => h.hand[s].replace(/[^AKQJ]/g, '')).join('');
    return pos < 2 && h.adj >= 11 && !/[QJ]/.test(honors) && (honors.match(/A/g) || []).length >= 2;
  };
  // ウィーク2のスートの質：トップ3枚中2枚、またはトップ3枚中1枚＋10以上の札が3枚
  // ウィークのスート以外のメジャーの枚数
  const sideM4 = (h, s) => ['H', 'S'].some(M => M !== s && h.len[M] >= 4);
  const sideMajorOk = (h, s, c) => ['H', 'S'].every(M => M === s || h.len[M] <= 3 || (h.len[M] === 4 && !early(c)));
  // 7枚以上のプリエンプトのスートの内容（点数が5点未満のとき）：AKQのうち2枚以上、またはAKQの1枚とAKQJ10の2枚以上（QT87642など）
  const goodPre = (h, s) => h.top3(s) >= 2 || (h.top3(s) >= 1 && h.top5(s) >= 2);
  const goodWeak = (h, s) => h.top3(s) >= 2 || (h.top3(s) >= 1 && [...h.hand[s]].filter(x => 'AKQJT9'.includes(x)).length >= 3)
    || (h.sHcp[s] >= 3 && h.adjNoLen < 7); // メインスートに3点以上で手が6点以下なら積極的に
  const sideAce = (h, s) => SUITS.some(o => o !== s && h.hand[o].includes('A'));
  const early = c => (c.pos || 0) < 2; // 1番手・2番手

  // ===== パス済みのパートナーの応答へのオープナー =====
  R(seq => seq.length === 2 && seq.every(isBid) && seq[0][0] === '1' && seq[1][0] === '1' && seq[1][1] !== 'N' ? { Y: seq[1][1] } : null,
    'P', (h, c) => c.respPassed && h.len[c.b.Y] >= 4 && h.dp(c.b.Y, 4) < 12,
    null, 'パートナーはパス済みなのでゲームの可能性はない。フィットがあり最低点（ダミーポイント12点未満）なので、低いレベルでプレイするためにパス');
  // ===== オープニング =====
  R('', 'P', (h, c) => c.pos === 3 && h.adj < 22 && !opens(h, c), { hcp: [0, 11.99] }, '4番手で3人がパスしている。ゲームの可能性は低く、スペードが短いのでオープンぎりぎりの強さではパス（4番手は12点以上か、点数＋スペードの枚数が15以上でオープン）');
  R('', '2C', h => h.hcp >= 22 || h.rawHcp >= 22, { hcp: [22, 37] }, '22点以上なのでストロング2♣オープン（22点あれば必ず）', 1);
  R('', '2N', h => h.balanced && between(h.hcp, 20, 21), { hcp: [20, 21], ...BAL_SHOWS }, 'バランスハンド20〜21点なので2NTオープン');
  // 1NTの形：バランスハンド、またはシングルトンがA・K・Qの4441・5431。
  //   5431は、5枚スートの内容が悪い（AKQが1枚以下かつAKQJ10が3枚以下）か、パートナーがパスしているときだけ
  const ntShape = (h, c) => {
    if (h.balanced) return true;
    // 6322で6枚のマイナーの内容が悪い（AKQが1枚以下）なら1NTでもよい
    // 6枚マイナーの6322は1NTでよい（3のレベルのリビッドには弱いことが多い）
    if (h.pattern === '6322') { const six = SUITS.find(s => h.len[s] === 6); if (!isMaj(six)) return true; }
    // 5枚マイナーの5422：5431と同じく、5枚スートの内容が悪い（AKQが1枚以下かつAKQJ10が3枚以下）か、パートナーがパスしているなら1NT
    //   （AQ75.AJ.J6543.A4 など。ダブルトンの内容は問わない）
    if (h.pattern === '5422') {
      const five = SUITS.find(s => h.len[s] === 5);
      if (!isMaj(five) && ((h.top3(five) <= 1 && h.top5(five) <= 3) || (c && c.pos >= 2))) return true;
    }
    // 6331で6枚マイナーの内容が悪く（AKQが1枚以下）、シングルトンがA・K・Q
    if (h.pattern === '6331') {
      const six = SUITS.find(s => h.len[s] === 6), one = SUITS.find(s => h.len[s] === 1);
      if (!isMaj(six) && h.top3(six) <= 1 && /[AKQ]/.test(h.hand[one])) return true;
    }
    const single = SUITS.find(s => h.len[s] === 1);
    if (!single || !/[AKQ]/.test(h.hand[single])) return false;
    if (h.pattern === '4441') return true;
    if (h.pattern !== '5431') return false;
    const five = SUITS.find(s => h.len[s] === 5);
    if (h.len.S >= 4 && h.len.H >= 4) return false; // メジャーの5-4は1NTオープンしない
    return (h.top3(five) <= 1 && h.top5(five) <= 3) || (c && c.pos >= 2);
  };
  R('', '1N', (h, c) => ntShape(h, c) && between(h.adjNoLen, 15, 17), { hcp: [15, 17], ...BAL_SHOWS, S: [1, 5], H: [1, 5], D: [1, 5], C: [1, 5] },
    h => h.balanced ? 'バランスハンド15〜17点なので1NTオープン'
      : h.pattern === '4441' ? '15〜17点で、シングルトンがA・K・Qなので1NTオープン'
      : h.pattern === '5422' ? '15〜17点の5枚マイナーの5422。5枚スートの内容が悪いかパートナーがパスしている（そのスートのスラムを逃す心配が小さい）ので1NTオープン'
      : h.pattern === '6322' || h.pattern === '6331' ? '15〜17点の6枚マイナーで、1NTオープン（3の代のリビッドには弱い）'
      : '15〜17点の5431。シングルトンがA・K・Qで、5枚スートの内容が悪いかパートナーがパスしている（そのスートのスラムを逃す心配が小さい）ので1NTオープン');
  for (const s of ['S', 'H', 'D']) {
    // プリエンプトに点数の下限はない（内容が十分なら2、3点でもビッドする）
    // ほかのメジャー：5枚以上があればウィークしない。4枚はパートナーがパスしているとき（3・4番手）だけ
    //   3番手で6-4・スートの内容が良い（AKQのうち2枚以上）なら、2の代でなく3の代で開ける（下のルール）
    R('', '2' + s, (h, c) => h.len[s] === 6 && h.adjNoLen < 11 && !opens(h, c) && goodWeak(h, s) && !(early(c) && sideAce(h, s)) &&
      sideMajorOk(h, s, c) && !(c.pos === 2 && sideM4(h, s) && h.top3(s) >= 2),
      { hcp: [0, 10.99], [s]: [6, 6] }, `${JA_SUIT[s]}6枚でオープンの強さがなく、スートの内容が十分なのでウィーク2${SYM[s]}`);
  }
  for (const s of ['S', 'H', 'D', 'C']) {
    // 7-4は、スートの内容が十分（AKQのうち2枚以上）なときだけ4の代。7枚は3の代で普通の長さなので、7枚目は加点しない
    if (isMaj(s)) R('', '4' + s, (h, c) => h.len[s] >= 7 && h.adjNoLen < 11 && (h.adjNoLen >= 5 || goodPre(h, s)) && !opens(h, c) && h.longest() === s && (h.len[s] >= 8 || (h.twoLongest >= 11 && h.top3(s) >= 2)),
      { hcp: [0, 10.99], [s]: [7, 13] }, h => h.len[s] >= 8 ? `${JA_SUIT[s]}8枚以上なので4の代のプリエンプト` : `${JA_SUIT[s]}7枚で7-4の形、スートの内容が十分（AKQのうち2枚以上）なので4の代のプリエンプト`);
    // 3番手（パートナーがパス）の6-4：スートの内容が良ければ3の代で開ける（K742.85.AQT852.4 で3♦）
    R('', '3' + s, (h, c) => c.pos === 2 && h.len[s] === 6 && sideM4(h, s) && h.top3(s) >= 2 && h.adjNoLen < 11 && !opens(h, c) && h.longest() === s && ['H', 'S'].every(M => M === s || h.len[M] <= 4),
      { hcp: [0, 10.99], [s]: [6, 13] }, `3番手で${JA_SUIT[s]}6枚・メジャー4枚の6-4、スートの内容が良いので3レベルのプリエンプト（パートナーがパスしているのでメジャー4枚があってもよい）`);
    R('', '3' + s, (h, c) => h.len[s] >= 7 && h.adjNoLen < 11 && (h.adjNoLen >= 5 || goodPre(h, s)) && !opens(h, c) && h.longest() === s,
      { hcp: [0, 10.99], [s]: [7, 13] }, h => h.adjNoLen >= 5 ? `${JA_SUIT[s]}7枚以上・5〜10点なので3レベルのプリエンプト` : `${JA_SUIT[s]}7枚以上で、点数は少ないがスートの内容が十分なので3レベルのプリエンプト`);
  }
  R('', '1S', (h, c) => opens(h, c) && h.len.S >= 5 && h.len.S >= h.len.H, { hcp: [11.5, 21], S: [5, 13] }, 'スペード5枚以上でオープニングの強さがあるので1♠（5枚メジャー）');
  R('', '1H', (h, c) => opens(h, c) && h.len.H >= 5, { hcp: [11.5, 21], H: [5, 13], S: [0, 5] }, 'ハート5枚以上でオープニングの強さがあるので1♥（5枚メジャー）');
  R('', '1D', (h, c) => opens(h, c) && (h.len.D > h.len.C || (h.len.D === h.len.C && h.len.D >= 4)),
    { hcp: [11.5, 21], D: [3, 13], S: [0, 4], H: [0, 4] }, '5枚メジャーがなく、ダイヤが長い（4-4以上の同じ長さもダイヤ）ので1♦');
  R('', '1C', (h, c) => opens(h, c), { hcp: [11.5, 21], C: [2, 13], S: [0, 4], H: [0, 4] }, '5枚メジャーがなく、クラブが長い（3-3はクラブ）ので1♣');
  R('', 'P', () => true, { hcp: [0, 11.49] }, 'オープンする強さ（補正込み11.5点）がないのでパス');

  // ===== 1NTオープン（と1NTオーバーコール）の後のレスポンダーの仕組み =====
  //   1NTは15〜17点。レスポンダーの点数は補正込み（6枚目以降の加点も含む）
  //   メジャー：5-4・5-5・6-4（7-4は6-4、6-5・6-6は5-5のフリ）／マイナー：3mインビ・2NT（♣リレー）・2♠（マイナーステイマン）・3M（mのスラムトライ）
  //   ステイマンで2Mが返ってきてフィットしたときのスラムトライ：3oM＝スプリンター（リレーでショートを示す）、4♣＝バランスのスラムトライ、4♦＝RKCB
  const NT1 = (() => {
    const oth = M => M === 'H' ? 'S' : 'H';
    const ctl = h => SUITS.reduce((t, s) => t + (h.hand[s].includes('A') ? 2 : 0) + (h.hand[s].includes('K') ? 1 : 0), 0);
    // オープナーのスラムへの興味：AK（A=2・K=1）とそのスートのAKQの合計が7以上（最高点なら6以上）
    const slamInt = (h, s, minLen = 3) => h.len[s] >= minLen && (ctl(h) + h.top3(s) >= 7 || (h.adj >= 16.5 && ctl(h) + h.top3(s) >= 6));
    const max = h => h.adj >= 16;            // 招待を受ける強さ
    const superMin = h => h.adj < 15.5;      // スーパーミニマム
    const noM = h => h.len.H <= 3 && h.len.S <= 3;
    const kind = h => {
      const H = h.len.H, S = h.len.S;
      if (H >= 5 && S >= 5) return '55';
      if ((H >= 6 && S === 4) || (S >= 6 && H === 4)) return '64';
      if ((H === 5 && S === 4) || (S === 5 && H === 4)) return '54';
      return null;
    };
    const shortOf = (h, excl) => SUITS.filter(s => !excl.includes(s) && h.len[s] <= 1).sort((a, b) => h.len[a] - h.len[b])[0] || null;
    const longMinor = (h, n) => ['C', 'D'].filter(m => h.len[m] >= n).sort((a, b) => h.len[b] - h.len[a] || (a === 'C' ? -1 : 1))[0] || null;
    // M4枚（もう一方は3枚以下）・m5枚以上のGF
    // マイナーを示すGFのルート（ステイマン→3m、トランスファー→3m）は12点から（10〜11点は3NT）
    const m4m5 = h => (h.len.H === 4) !== (h.len.S === 4) && Math.max(h.len.H, h.len.S) === 4 && longMinor(h, 5) && h.adj >= 12;
    // M5枚以上（もう一方は3枚以下）・m4枚以上のGF
    const m5m4 = h => { const M = h.len.S >= 5 && h.len.H <= 3 ? 'S' : h.len.H >= 5 && h.len.S <= 3 ? 'H' : null; return M && longMinor(h, 4) && h.adj >= 12 ? M : null; };
    // M6枚以上の1スーター（もう一方のMは3枚以下、サイドに4枚スートなし）：スラムトライの強さ（パートナー平均3枚と合わせたダミーポイント）
    //   16点以上＝スラムのチャンス（15〜17点のパートナーと合わせて33点になりうる）、18点以上＝スラム確定（最低の15点とでも33点）
    const m6 = h => { const M = h.len.S >= 6 && h.len.H <= 3 ? 'S' : h.len.H >= 6 && h.len.S <= 3 ? 'H' : null; return M && h.len.C <= 3 && h.len.D <= 3 ? M : null; };
    const m6pts = (h, M) => h.dpLong(M, 3);
    // 3mインビの目安（トリックの見込み）：スートのA4・K3・Q2・J1・10が0.5、7枚目から1枚+1、サイドのA3・K2.5・Q1.2・J0.5。5.5以上でインビ
    //   （インビかサインオフか微妙なら、パスでなくインビ。J85.QJ4.5.KT9754 で3♣）
    //   例：サイドにQ以上なし→AQの6枚・AJの7枚、サイドにK→QJ10・KJの6枚、サイドにA→Q109の7枚・K10の6枚
    const minorTricks = (h, m) => {
      let suit = 0, side = 0;
      for (const c of h.hand[m]) suit += c === 'A' ? 4 : c === 'K' ? 3 : c === 'Q' ? 2 : c === 'J' ? 1 : c === 'T' ? 0.5 : 0;
      for (const s of SUITS) if (s !== m) for (const c of h.hand[s]) side += c === 'A' ? 3 : c === 'K' ? 2.5 : c === 'Q' ? 1.2 : c === 'J' ? 0.5 : 0;
      return { t: suit + Math.max(0, h.len[m] - 6) + side, suit };
    };
    const has = (h, s) => /[AK]/.test(h.hand[s]);
    // lastからlimitの手前までで、A・Kを持つスートのうち一番安いビッド（コントロール紹介）
    const ctrlBid = (h, seq, excl, limit, from) => {
      const lb = lastBid(seq);
      for (let r = Math.max(rankOf(lb), from ? rankOf(from) : -1) + 1; r < rankOf(limit); r++) {
        const s = STRAINS[r % 5], call = (Math.floor(r / 5) + 1) + s;
        if (s === 'N' || excl.includes(s)) continue;
        if (has(h, s)) return { call, s };
      }
      return null;
    };
    const better = (h, a, b) => (h.len[a] - h.len[b]) || (h.sHcp[a] - h.sHcp[b]) || (a === 'S' ? 1 : -1);
    const R_ = (call, why) => ({ call, why });

    function pick(h, s, c, seq) {
      const n = s.length, k = s.join(' '), v = h.adj - SUITS.filter(x => h.hand[x] === 'K').length, kd = kind(h); // シングルトンのKは1点低く
      // ---------- レスポンダーの1回目 ----------
      if (n === 0) {
        if (kd === '55') {
          if (v < 6) return R_('2D', '5-5のメジャーで弱い（〜5点）ので、2♦でトランスファーしてから2♠（サインオフ）');
          if (v < 8) return R_('2C', '5-5のメジャーでインビテーション（6〜7点）なので、ステイマンから');
          if (v < 12) return R_('2C', '5-5のメジャーでゲームフォーシング（8〜11点）なので、ステイマンから');
          return R_('2H', '5-5のメジャーでスラムトライ（12点以上）なので、2♥でトランスファーしてから3♥');
        }
        if (kd === '64') {
          const M = h.len.H >= 6 ? 'H' : 'S';
          if (v >= 12) return R_('2C', `${JA_SUIT[M]}6枚・${JA_SUIT[oth(M)]}4枚でスラムの可能性がある（12点以上）ので、ステイマンから`);
          if (h.dpLong(M, 3) >= 10) return R_(M === 'H' ? '4D' : '4H', `${JA_SUIT[M]}6枚・${JA_SUIT[oth(M)]}4枚。スラムの可能性は薄いので6枚の${JA_SUIT[M]}だけ示す：テキサス・トランスファー`);
          return R_(M === 'H' ? '2D' : '2H', `${JA_SUIT[M]}6枚・${JA_SUIT[oth(M)]}4枚。スラムの可能性は薄いので6枚の${JA_SUIT[M]}だけ示す：トランスファー`);
        }
        if (kd === '54') {
          const M5 = h.len.H === 5 ? 'H' : 'S';
          if (v >= 8) return R_('2C', `メジャーの5-4でインビテーション以上（8点以上）なので、ステイマンから`);
          return R_(M5 === 'H' ? '2D' : '2H', `メジャーの5-4でインビテーションしない強さなので、5枚の${JA_SUIT[M5]}にトランスファーしてパス`);
        }
        const M6 = m6(h);
        if (M6 && m6pts(h, M6) >= 18) return R_(M6 === 'H' ? '4D' : '4H', `${JA_SUIT[M6]}6枚以上でスラム確定の強さ（${fmt(m6pts(h, M6))}点）なので、テキサス・トランスファーしてから4NT（RKCB）`);
        if (M6 && m6pts(h, M6) >= 16) return R_(M6 === 'H' ? '2D' : '2H', `${JA_SUIT[M6]}6枚以上でスラムのチャンスがある（${fmt(m6pts(h, M6))}点）ので、2の代でトランスファーしてから${shortOf(h, [M6]) ? 'ジャンプシフト（スプリンター）' : '4' + SYM[M6] + '（テキサスより強い）'}`);
        const M5 = m5m4(h);
        if (M5) return R_(M5 === 'H' ? '2D' : '2H', `${JA_SUIT[M5]}5枚以上・マイナー4枚以上のGFなので、トランスファーしてから3マイナー`);
        // m6枚以上のサインオフ（4枚メジャーがあってもよい。5枚メジャーは上で扱う）
        if (h.len.H <= 4 && h.len.S <= 4 && !noM(h) && v < 8) {
          const m = longMinor(h, 6);
          if (m && h.len[m] >= 6) return m === 'C' ? R_('2N', 'クラブ6枚以上で弱いので、2NT（3♣を強制）から3♣でサインオフ（4枚メジャーがあってもマイナーでサインオフ）')
            : R_('2S', 'ダイヤ6枚以上で弱いので、2♠（マイナーステイマン）から3♦でサインオフ（4枚メジャーがあってもマイナーでサインオフ）');
        }
        if (noM(h)) {
          const C = h.len.C, D = h.len.D;
          if (C >= 4 && D >= 4 && v >= 14) return R_('2S', 'マイナーの4-4以上でスラムトライ（14点以上）なので2♠（マイナーステイマン）');
          if (C >= 5 && D >= 5 && v < 10) return R_('2S', 'マイナーの5-5以上で弱いので2♠（マイナーステイマン）から、マイナーでサインオフ');
          const m5 = longMinor(h, 5);
          // 6枚以上かショートがあれば13点以上、5枚のバランスハンド（KQ2.A2.KQJ32.K32など）は15点以上
          if (m5 && v >= (h.len[m5] >= 6 || shortOf(h, [m5]) ? 13 : 15))
            return R_(m5 === 'C' ? '3H' : '3S', `${JA_SUIT[m5]}5枚以上でスラムトライ（${h.len[m5] >= 6 || shortOf(h, [m5]) ? '13' : '5枚のバランスハンドは15'}点以上）なので${m5 === 'C' ? '3♥' : '3♠'}（${JA_SUIT[m5]}のスラムトライ）`);
          const m = longMinor(h, 6);
          if (m) {
            const { t, suit } = minorTricks(h, m);
            if (v < 10 && t >= 9) return R_('3N', `${JA_SUIT[m]}6枚以上でトリックが十分見込める（目安${fmt(t)}）ので3NT`);
            if (v < 10 && t >= 5.5 && suit >= 2.5) return R_('3' + m, `${JA_SUIT[m]}6枚以上で、${JA_SUIT[m]}でトリックを取る見込みが招待の強さ（目安${fmt(t)}、5.5以上）なので3${SYM[m]}（インビテーション）`);
            if (v < 8) return m === 'C' ? R_('2N', 'クラブ6枚以上で招待に満たないので、2NT（3♣を強制）から3♣でサインオフ')
              : R_('2S', 'ダイヤ6枚以上で招待に満たないので、2♠（マイナーステイマン）から3♦でサインオフ');
          }
          if (v >= 8 && v < 10) return R_('2C', '4枚メジャーはないがインビテーションの強さ（8〜9点）なので、ステイマンから2NTで招待（1NT-2NTは♣のリレー）');
        }
        return null;
      }
      // ---------- オープナーの2回目 ----------
      if (n === 1) {
        if (k === '3C' || k === '3D') {
          const m = k[1], x = h.hand[m];
          if (/[AK]/.test(x) || (x.includes('Q') && x.length >= 2)) return R_('3N', `パートナーの${JA_SUIT[m]}にフィットするアナー（A・K・Qx以上）があるので、招待を受けて3NT`);
          return R_('P', `パートナーの${JA_SUIT[m]}にフィットするアナーがないので、招待を断ってパス`);
        }
        if (k === '2N') return R_('3C', '2NTは3♣を強制するリレーなので3♣');
        if (k === '2S') {
          if (h.len.C >= 4) return R_('3C', 'マイナーステイマンへの答え：クラブ4枚以上');
          if (h.len.D >= 4) return R_('3D', 'マイナーステイマンへの答え：ダイヤ4枚以上（クラブ4枚なし）');
          return R_('2N', 'マイナーステイマンへの答え：4枚マイナーなし');
        }
        if (k === '3H' || k === '3S') {
          const m = k === '3H' ? 'C' : 'D';
          if (h.len[m] >= 3 && slamInt(h, m)) return R_('4' + m, `${JA_SUIT[m]}3枚以上のサポートがあり、AKが多い・サポートが良いのでスラムに興味あり：4${SYM[m]}`);
          return R_('3N', `${JA_SUIT[m]}のスラムに興味がない（または3枚サポートがない）ので3NT`);
        }
        return null;
      }
      // ---------- レスポンダーの2回目 ----------
      if (n === 2) {
        if (k === '2C 2D') {
          if (kd === '54' && v >= 8) { const M4 = h.len.H === 4 ? 'H' : 'S'; return R_('2' + M4, `4枚メジャーがないと分かった。2${SYM[M4]}で${JA_SUIT[oth(M4)]}5枚・${JA_SUIT[M4]}4枚（5-4）を示す（インビテーション以上）`); }
          if (kd === '55') return v < 8 ? R_('3H', '5-5のメジャーでインビテーションなので3♥') : R_('3S', '5-5のメジャーでゲームフォーシングなので3♠');
          if (kd === '64' && v >= 12) return h.len.H >= 6 ? R_('4C', '4枚メジャーがないと分かった。4♣で♥6枚・♠4枚を示す（スラムの可能性あり）') : R_('4D', '4枚メジャーがないと分かった。4♦で♥4枚・♠6枚を示す（スラムの可能性あり）');
          // 6-4のメジャーでスラムの強さはないがゲームの強さ（7点以上。6枚スートと形の分）：6枚のメジャーでゲーム（2♦でパスしない）
          if (kd === '64' && v >= 7) { const M6 = h.len.H >= 6 ? 'H' : 'S'; return R_('4' + M6, `4枚メジャーがないと分かった。${JA_SUIT[M6]}6枚・もう一方のメジャー4枚で、6枚スートと形の分ゲームの強さがあるので4${SYM[M6]}`); }
          if (m4m5(h)) { const m = longMinor(h, 5); return R_('3' + m, `メジャーのフィットがなかったので、${JA_SUIT[m]}5枚以上を3${SYM[m]}で示す（GF）`); }
          return null;
        }
        if (k === '2C 2H' || k === '2C 2S') {
          const X = k[4], O = oth(X);
          if (h.len[X] >= 4) {
            if (kd === '55') return v < 8 ? R_('4' + X, `${JA_SUIT[X]}で9枚以上のフィット。5-5のインビテーションの手はフィットで評価が上がるので4${SYM[X]}`)
              : R_('3' + O, `${JA_SUIT[X]}でフィット。5-5のGFなのでスラムトライ：3${SYM[O]}（スプリンター。ショートはこの後示す）`);
            const dp = h.dp(X, 4);
            if (dp >= 18) return R_('4D', `${JA_SUIT[X]}でフィットし、ダミーポイント${fmt(dp)}点でスラムが十分ありそうなので4♦（RKCB）`);
            if (dp >= 15 || (kd === '64' && v >= 12)) {
              if (shortOf(h, [X])) return R_('3' + O, `${JA_SUIT[X]}でフィットし、スラムの可能性がある（ダミーポイント${fmt(dp)}点）。ショートがあるので3${SYM[O]}（スプリンター）`);
              return R_('4C', `${JA_SUIT[X]}でフィットし、スラムの可能性がある（ダミーポイント${fmt(dp)}点）。ショートがないので4♣（バランスのスラムトライ）`);
            }
            return null;
          }
          if (m4m5(h)) { const m = longMinor(h, 5); return R_('3' + m, `メジャーのフィットがなかったので、${JA_SUIT[m]}5枚以上を3${SYM[m]}で示す（GF）`); }
          return null;
        }
        if ((k === '2D 2H' || k === '2H 2S') && m6(h) === s[1][1] && m6pts(h, s[1][1]) >= 16) {
          const M = s[1][1], sh = shortOf(h, [M]);
          if (sh) { const ch = cheapest(sh, seq), call = (levelOf(ch) + 1) + sh; return R_(call, `${JA_SUIT[M]}6枚以上でスラムのチャンスがあり、${JA_SUIT[sh]}が1枚以下なのでジャンプシフトの${callText(call)}（スプリンター）`); }
          return R_('4' + M, `${JA_SUIT[M]}6枚以上でスラムのチャンスがある（ショートなし）ので4${SYM[M]}（テキサスより強い手）`);
        }
        if ((k === '4D 4H' || k === '4H 4S') && m6(h) === s[1][1] && m6pts(h, s[1][1]) >= 18) return R_('4N', `${JA_SUIT[s[1][1]]}6枚以上でスラム確定の強さなので4NT（RKCB）`);
        if (k === '2D 2H' && kd === '55' && v < 6) return R_('2S', '5-5のメジャーで弱いので2♠（パートナーに♥か♠を選んでもらう）');
        if (k === '2H 2S' && kd === '55' && v >= 12) return R_('3H', '5-5のメジャーでスラムトライなので3♥');
        if ((k === '2D 2H' || k === '2H 2S') && m5m4(h)) { const m = longMinor(h, 4); return R_('3' + m, `${JA_SUIT[m5m4(h)]}5枚以上・${JA_SUIT[m]}4枚以上のGFなので3${SYM[m]}`); }
        if (k === '2N 3C') return R_('P', 'クラブでサインオフするのでパス');
        if (k === '3H 3N' || k === '3S 3N') {
          // パートナーは興味なし（またはサポートなし）。それでも十分強ければ続ける
          const m = k[1] === 'H' ? 'C' : 'D';
          if (v + 15 >= 33) return R_('6N', `パートナーの興味はないが、自分${fmt(v)}点＋15点以上で合計33点以上あるので6NT`);
          if (v + 17 >= 33) return R_('4N', `パートナーの興味はないが、合計33点あるか分からない（${fmt(v)}点＋15〜17点）ので4NT（クオンティタティブ）`);
          return R_('P', '3NTに決まったのでパス');
        }
        if (k === '3C 3N' || k === '3D 3N') return R_('P', '3NTに決まったのでパス');
        if (/^2S (2N|3C|3D)$/.test(k)) {
          const ans = s[1], C = h.len.C, D = h.len.D;
          if (C >= 4 && D >= 4 && v >= 14) {
            if (ans === '2N') {
              if (C >= 5 && D >= 5) { const sh = shortOf(h, ['C', 'D']); if (sh) return R_('3' + sh, `マイナーの5-5以上でスラムトライ。${JA_SUIT[sh]}が1枚以下なので3${SYM[sh]}（スプリンター）`); }
              const m = longMinor(h, 5);
              if (m) return R_('4' + m, `${JA_SUIT[m]}5枚以上でスラムトライなので4${SYM[m]}（3NTを超えるので強い手）`);
              const lo = v + 15, hi = v + 17;
              const nt = hi < 33 ? '3N' : lo < 33 ? '4N' : hi < 37 ? '6N' : lo < 37 ? '5N' : '7N';
              const txt = { '3N': '合計33点はあり得ない', '4N': '合計33点あるか分からない', '6N': '合計33点はあるが37点はない', '5N': '合計37点あるか分からない', '7N': '合計37点ある' }[nt];
              return R_(nt, `パートナーに4枚マイナーがなかった。${txt}（${fmt(v)}点＋15〜17点）ので${callText(nt)}`);
            }
            const m = ans[1];
            const sh = shortOf(h, [m]);
            if (sh && sh !== (m === 'C' ? 'D' : 'C')) return R_('3' + sh, `${JA_SUIT[m]}でフィット。${JA_SUIT[sh]}が1枚以下なので3${SYM[sh]}（スプリンター）`);
            if (v >= 18) return R_('4N', `${JA_SUIT[m]}でフィットし、十分強いので4NT（RKCB）`);
            return R_('4' + m, `${JA_SUIT[m]}でフィット。ショートがないので4${SYM[m]}（スラムトライ）`);
          }
          if (C >= 5 && D >= 5 && v < 10) return ans === '2N' ? R_('3C', 'マイナーの5-5でサインオフ：3♣') : R_('P', `マイナーの5-5でサインオフ：${callText(ans)}でパス`);
          if (D >= 6 && v < 8) return ans === '3D' ? R_('P', 'ダイヤでサインオフするのでパス') : R_('3D', 'ダイヤ6枚以上のサインオフ：3♦');
          return null;
        }
        return null;
      }
      // ---------- オープナーの3回目 ----------
      if (n === 3) {
        if (k === '2C 2D 2H' || k === '2C 2D 2S') {
          const M5 = k === '2C 2D 2H' ? 'S' : 'H';  // 2♥＝♠5枚・♥4枚、2♠＝♥5枚・♠4枚
          if (h.len[M5] >= 3) {
            if (slamInt(h, M5)) {
              // ♥5枚（2♠）には3♠／4♣／4♦、♠5枚（2♥）には4♣／4♦／4♥（フィットの最低の3♥・2♠や3NTより上）
              const cb = ctrlBid(h, seq, [M5], '4' + M5, M5 === 'H' ? '3H' : '3N');
              if (cb) return R_(cb.call, `${JA_SUIT[M5]}にフィットし、AKが多い・${JA_SUIT[M5]}にアナーが寄っているのでスラムに興味あり：${callText(cb.call)}で${JA_SUIT[cb.s]}のコントロールを示す`);
            }
            if (max(h)) return R_('4' + M5, `${JA_SUIT[M5]}にフィットし、招待を受ける強さなので4${SYM[M5]}`);
            const lo = M5 === 'S' ? '2S' : '3H';
            return R_(lo, `${JA_SUIT[M5]}にフィットしたが最低点なので${callText(lo)}`);
          }
          return max(h) ? R_('3N', `${JA_SUIT[M5]}のフィットがなく、招待を受ける強さなので3NT`) : R_('2N', `${JA_SUIT[M5]}のフィットがなく最低点なので2NT`);
        }
        if (k === '2C 2D 3H') {
          const fits = ['H', 'S'].filter(M => h.len[M] >= 3);
          if (max(h)) {
            if (!fits.length) return R_('3N', 'どちらのメジャーにもフィットせず、招待を受ける強さなので3NT');
            const X = fits.length === 2 ? (better(h, 'H', 'S') >= 0 ? 'H' : 'S') : fits[0];
            return R_('4' + X, `${JA_SUIT[X]}にフィットし、招待を受ける強さなので4${SYM[X]}`);
          }
          if (fits.includes('H')) return R_('P', 'ハートにフィットしたが最低点なのでパス');
          if (fits.includes('S')) return R_('3S', 'スペードにフィットしたが最低点なので3♠');
          return R_('P', 'フィットがなく最低点なのでパス');
        }
        if (k === '2C 2D 3S') {
          const fits = ['H', 'S'].filter(M => h.len[M] >= 3);
          const X = fits.length === 2 ? (better(h, 'H', 'S') >= 0 ? 'H' : 'S') : fits[0];
          if (X && max(h) && slamInt(h, X)) return R_(X === 'H' ? '4C' : '4D', `${JA_SUIT[X]}にフィットし、メジャーにアナーが寄ってとても強いのでスラムを目指す：${X === 'H' ? '4♣（♥）' : '4♦（♠）'}`);
          if (X) return R_('4' + X, `${JA_SUIT[X]}にフィットしたので4${SYM[X]}`);
          return R_('3N', 'どちらのメジャーにもフィットしないので3NT');
        }
        if (k === '2C 2H 3S') return R_('3N', '3♠はスプリンター：ショートを聞くために3NT（リレー）');
        if (k === '2C 2S 3H') return R_('3S', '3♥はスプリンター：ショートを聞くために3♠（リレー）');
        if (k === '2C 2H 4C' || k === '2C 2S 4C') {
          const X = s[1][1];
          if (h.adj >= 16 || ctl(h) + h.top3(X) >= 7) return R_('4D', 'バランスのスラムトライに対して、スラムに興味があるので4♦（4メジャーより下）');
          return R_('4' + X, `スラムに興味がないので4${SYM[X]}`);
        }
        if (k === '2C 2H 4D' || k === '2C 2S 4D') {
          const X = s[1][1], kc = keycards(h, X), q = h.hand[X].includes('Q');
          const call = (kc === 1 || kc === 4 || kc === 5) ? '4H' : (kc === 0 || kc === 3) ? '4S' : q ? '5C' : '4N';
          return R_(call, `4♦はRKCB：キーカード（4枚のAと${JA_SUIT[X]}のK）が${kc}枚${kc === 2 ? (q ? '・切り札のQあり' : '・切り札のQなし') : ''}なので${callText(call)}（4♥＝1・4枚、4♠＝0・3枚、4NT＝2枚Qなし、5♣＝2枚Qあり）`);
        }
        if (k === '2C 2D 4C' || k === '2C 2D 4D') {
          const M = k === '2C 2D 4C' ? 'H' : 'S';
          const int = k === '2C 2D 4C' ? '4D' : '4H';
          if (slamInt(h, M, 2)) return R_(int, `パートナーは${JA_SUIT[M]}6枚。AKが多い・メジャーにアナーが寄っているのでスラムに興味あり：${callText(int)}`);
          return R_('4' + M, `パートナーは${JA_SUIT[M]}6枚。スラムに興味がないので4${SYM[M]}`);
        }
        if (/^2C (2D|2H|2S) (3C|3D)$/.test(k)) {
          const m = s[2][1];
          if (s[1] === '2H' && h.len.S >= 4) return slamInt(h, 'S') ? R_('3S', 'パートナーは♠4枚を持っているので♠でフィット。スラムに興味があるので3♠') : R_('4S', 'パートナーは♠4枚を持っているので♠でフィット。スラムに興味がないので4♠');
          if (h.len[m] >= 3 && h.top3(m) >= 1 && slamInt(h, m)) {
            const cb = ctrlBid(h, seq, [m], '3N');
            if (cb) return R_(cb.call, `${JA_SUIT[m]}のスラムに興味がある（AKが多い・サポートが良い）ので、3NTより下で${JA_SUIT[cb.s]}のコントロールを示す：${callText(cb.call)}`);
          }
          return R_('3N', `${JA_SUIT[m]}のスラムに興味がないので3NT`);
        }
        if (/^(2D 2H|2H 2S) (3C|3D)$/.test(k)) {
          const M = s[1][1], m = s[2][1];
          if (h.len[M] >= 3) return slamInt(h, M) ? R_('3' + M, `${JA_SUIT[M]}にフィットし、スラムに興味があるので3${SYM[M]}（${JA_SUIT[M]}のスラムトライ）`) : R_('4' + M, `${JA_SUIT[M]}にフィットしたがスラムに興味がないので4${SYM[M]}`);
          if (h.len[m] >= 4 && slamInt(h, m)) return R_('4' + m, `${JA_SUIT[m]}にフィットし、スラムに興味があるので4${SYM[m]}（${JA_SUIT[m]}のスラムトライ）`);
          return R_('3N', `${JA_SUIT[M]}のフィットがないので3NT`);
        }
        if (k === '2D 2H 4H' || k === '2H 2S 4S') {
          const M = s[1][1];
          if (slamInt(h, M, 2) || (h.adj >= 16.5 && h.len[M] >= 3)) return R_('4N', `パートナーは${JA_SUIT[M]}6枚以上でスラムのチャンスがある手。こちらも興味がある（AKが多い・最高点）ので4NT（RKCB）`);
          return R_('P', `パートナーは${JA_SUIT[M]}6枚以上でスラムのチャンスがある手だが、こちらは興味がないのでパス`);
        }
        if (/^(2D 2H (3S|4C|4D)|2H 2S (4H|4C|4D))$/.test(k)) {
          const M = s[1][1], sh = s[2][1];
          const waste = h.sHcp[sh] - (h.hand[sh].includes('A') ? 4 : 0);
          if (waste <= 1 && h.adj - waste >= 15 && ctl(h) >= 4) return R_('4N', `パートナーのショートの${JA_SUIT[sh]}に無駄な点がほとんどないので4NT（RKCB）`);
          return R_('4' + M, `パートナーのショートの${JA_SUIT[sh]}に点が無駄になる（${waste}点）か、強さが足りないので4${SYM[M]}で止める`);
        }
        if (k === '2D 2H 2S') return h.len.H >= h.len.S + 2 ? R_('3H', 'ハートの方がずっと長いので3♥') : R_('P', 'スペードでプレイするのでパス');
        if (k === '2H 2S 3H') {
          if (h.len.S >= 3) return superMin(h) ? R_('4S', 'スペードにフィットしたがスーパーミニマムなので4♠') : R_('3S', 'スペードにフィットしたので3♠');
          if (h.len.H >= 3) {
            if (superMin(h)) return R_('4H', 'ハートにフィットしたがスーパーミニマムなので4♥');
            for (const [suit, call] of [['S', '3N'], ['C', '4C'], ['D', '4D']]) if (has(h, suit)) return R_(call, `ハートにフィットした。${JA_SUIT[suit]}のコントロールを示す：${callText(call)}${call === '3N' ? '（♠のコントロール）' : ''}`);
            return R_('4H', 'ハートにフィットしたが、示せるコントロールがないので4♥');
          }
          const X = better(h, 'H', 'S') >= 0 ? 'H' : 'S';
          return R_('4' + X, `どちらのメジャーにもフィットしない（2-2）ので、良い方の4${SYM[X]}`);
        }
        if (k === '2C 2H 2N') {
          if (!max(h)) return R_('P', '最低点なので招待を断ってパス');
          return h.len.S >= 4 ? R_('3S', '招待を受ける強さで、スペード4枚も持っているので3♠（パートナーが♠4枚なら4♠）') : R_('3N', '招待を受けて3NT');
        }
        if (/^2S (2N|3C|3D) (3H|3S)$/.test(k)) {
          const M = s[2][1];
          const m = s[1] === '2N' ? (better(h, 'C', 'D') >= 0 ? 'C' : 'D') : s[1][1];
          if (h.sHcp[M] >= 5) return R_('3N', `パートナーのショートの${JA_SUIT[M]}に5点以上ある（無駄になりやすい）ので3NT`);
          if (superMin(h) && ctl(h) < 6) return R_('5' + m, `${JA_SUIT[M]}に点が少なく、スラムへのやる気がないので5${SYM[m]}`);
          return R_('4' + m, `${JA_SUIT[M]}に点が少ないので4${SYM[m]}（スラムへのやる気は普通〜あり）`);
        }
        if (k === '2S 2N 4C' || k === '2S 2N 4D') {
          const m = s[2][1];
          if (h.len[m] < 3) return R_('4N', `${JA_SUIT[m]}にフィットしないので4NT（サインオフ）`);
          const cb = ctrlBid(h, seq, [m], '5' + m);
          if (cb) return R_(cb.call, `${JA_SUIT[m]}にフィットしたので、${JA_SUIT[cb.s]}のコントロールを示す：${callText(cb.call)}`);
          return R_('5' + m, `${JA_SUIT[m]}にフィットしたが、示せるコントロールがないので5${SYM[m]}`);
        }
        if (k === '2S 2N 4N') return h.adj >= 17 ? R_('6N', '最高点なのでスラムへの招待を受けて6NT') : R_('P', '最高点ではないのでパス');
        if (k === '2S 2N 5N') return h.adj >= 17 ? R_('7N', '最高点なので7NT') : R_('6N', '最高点ではないので6NT');
        if (k === '3H 3N 4N' || k === '3S 3N 4N') return h.adj >= 17 ? R_('6N', '最高点なのでスラムへの招待を受けて6NT') : R_('P', '最高点ではないのでパス');
      }
      // ---------- レスポンダーの3回目 ----------
      if (n === 4) {
        if (k === '2C 2D 2H 2S') return v >= 10 ? R_('4S', 'ゲームの強さがあるので4♠') : R_('P', 'インビテーションの強さで、パートナーが最低点なのでパス');
        if (k === '2C 2D 2S 3H') return v >= 10 ? R_('4H', 'ゲームの強さがあるので4♥') : R_('P', 'インビテーションの強さで、パートナーが最低点なのでパス');
        if (k === '2C 2D 2H 2N' || k === '2C 2D 2S 2N') return v >= 10 ? R_('3N', 'フィットがなく、ゲームの強さがあるので3NT') : R_('P', 'フィットがなく、パートナーが最低点なのでパス');
        if (k === '2C 2H 2N 3S') return h.len.S >= 4 ? R_('4S', 'スペードでフィットしたので4♠') : R_('3N', 'スペード4枚がないので3NT');
        if (k === '2C 2H 3S 3N') { const sh = shortOf(h, ['H']); const call = sh === 'S' ? '4H' : '4' + sh; return R_(call, `ショートを示す：${JA_SUIT[sh]}が1枚以下なので${callText(call)}${sh === 'S' ? '（♠のショート）' : ''}`); }
        if (k === '2C 2S 3H 3S') { const sh = shortOf(h, ['S']); const call = sh === 'H' ? '3N' : '4' + sh; return R_(call, `ショートを示す：${JA_SUIT[sh]}が1枚以下なので${callText(call)}${sh === 'H' ? '（♥のショート）' : ''}`); }
        if (k === '2C 2H 4C 4D' || k === '2C 2S 4C 4D' || k === '2C 2D 4C 4D' || k === '2C 2D 4D 4H') return R_('4N', 'パートナーがスラムに興味を示したので4NT（RKCB）');
        if (/^2C (2H|2S) 4D (4H|4S|4N|5C)$/.test(k)) {
          const X = s[1][1], r = rkFirst(h, { T: X, ask: '4D', resp: s[3], pLen: 4, pMax: 17, total: h.dp(X, 4) + 16 });
          return R_(r.call, r.why);
        }
      }
      // ---------- 4♦（RKCB）の返答の後：切り札のQアスク・サイドのKアスク ----------
      if (n === 5 && /^2C (2H|2S) 4D (4H|4S|4N|5C) \S+$/.test(k) && s[4][1] !== s[1][1] && levelOf(s[4]) <= 6) {
        const X = s[1][1], r = rkAnswer(h, { T: X, ask: '4D', resp: s[3], pLen: 4 }, s[4], []);
        return R_(r.call, r.why);
      }
      if (n === 6 && /^2C (2H|2S) 4D (4H|4S|4N|5C) \S+ \S+$/.test(k) && s[4][1] !== s[1][1] && s[5] !== 'P') {
        const X = s[1][1], r = rkPlace(h, { T: X, ask: '4D', resp: s[3], pLen: 4, pMax: 17, total: h.dp(X, 4) + 16, shown: [] }, s[4], s[5]);
        return R_(r.call, r.why);
      }
      if (n >= 5 && /^2C (2H|2S) 4D (4H|4S|4N|5C)( |$)/.test(k)) return R_('P', 'キーカードを聞いた側がコントラクトを決めたのでパス');
      // ---------- オープナーの4回目：スプリンターのショートを聞いた後 ----------
      if (n === 5 && (/^2C 2H 3S 3N (4C|4D|4H)$/.test(k) || /^2C 2S 3H 3S (3N|4C|4D)$/.test(k))) {
        const X = s[1][1], b = s[4];
        const sh = X === 'H' ? (b === '4H' ? 'S' : b[1]) : (b === '3N' ? 'H' : b[1]);
        const waste = h.sHcp[sh] - (h.hand[sh].includes('A') ? 4 : 0);
        if (waste <= 1 && h.adj - waste >= 15 && ctl(h) >= 4) return R_('4N', `パートナーのショートの${JA_SUIT[sh]}に無駄な点がほとんどないので4NT（RKCB）`);
        const g = '4' + X;
        return legal(g, seq) ? R_(g, `パートナーのショートの${JA_SUIT[sh]}に点が無駄になる（${waste}点）ので${callText(g)}で止める`) : R_('P', `パートナーのショートの${JA_SUIT[sh]}に点が無駄になるのでパス`);
      }
      // 決まったコントラクトへのパス
      if (n === 3 && (/^2S (2N|3C) 3D$/.test(k) || /^2S 2N (3C|3N|6N|7N)$/.test(k) || k === '2C 2H 4H' || k === '2C 2S 4S')) return R_('P', 'パートナーがコントラクトを決めたのでパス');
      if (n === 4 && /^2S 2N 4[CD] 4N$/.test(k)) return R_('P', 'パートナーの4NTはサインオフなのでパス');
      if (n === 6 && (/^2C 2H 3S 3N (4C|4D|4H) 4H$/.test(k) || /^2C 2S 3H 3S (3N|4C|4D) 4S$/.test(k))) return R_('P', 'パートナーはショートに点が無駄になると判断してゲームで止めたのでパス');
      if (n >= 4 && !c.slam.active) {
        const lb = lastBid(seq);
        if (lb && seq.lastIndexOf(lb) === seq.length - 1 && levelOf(lb) >= gameLevel(strainOf(lb)) && lb !== '4N' && lb !== '5N') return R_('P', 'パートナーがゲーム以上のコントラクトに決めたのでパス');
      }
      return null;
    }

    // パートナーから見た意味（shows / force）
    function interp(s, call) {
      const n = s.length, k = s.join(' ');
      const GF = 'GF';
      if (n === 0) {
        if (call === '2C') return { shows: {}, force: 1 };
        if (call === '2N') return { shows: { C: [6, 13], S: [0, 4], H: [0, 4] }, force: 1 };
        if (call === '2S') return { shows: { S: [0, 4], H: [0, 4] }, force: 1 };
        if (call === '3C' || call === '3D') return { shows: { [call[1]]: [6, 13], S: [0, 3], H: [0, 3], hcp: [4, 9.99] } };
        if (call === '3H' || call === '3S') return { shows: { [call === '3H' ? 'C' : 'D']: [5, 13], S: [0, 3], H: [0, 3], hcp: [13, 37] }, force: GF };
        return null;
      }
      if (n === 1) {
        if (k === '2S' && call === '3C') return { shows: { C: [4, 5] } };
        if (k === '2S' && call === '3D') return { shows: { D: [4, 5], C: [2, 3] } };
        if (k === '2S' && call === '2N') return { shows: { C: [2, 3], D: [2, 3] } };
        if ((k === '3H' && call === '4C') || (k === '3S' && call === '4D')) return { shows: { [call[1]]: [3, 5], agree: call[1], interest: true }, force: GF };
        return null;
      }
      if (n === 2) {
        if (k === '2C 2D') {
          if (call === '2H') return { shows: { S: [5, 5], H: [4, 4], hcp: [8, 37] }, force: 1 };
          if (call === '2S') return { shows: { H: [5, 5], S: [4, 4], hcp: [8, 37] }, force: 1 };
          if (call === '3H') return { shows: { H: [5, 6], S: [5, 6], hcp: [6, 7.99] }, force: 1 };
          if (call === '3S') return { shows: { H: [5, 6], S: [5, 6], hcp: [8, 11.99] }, force: GF };
          if (call === '4C') return { shows: { H: [6, 7], S: [4, 4], hcp: [12, 37] }, force: GF };
          if (call === '4D') return { shows: { S: [6, 7], H: [4, 4], hcp: [12, 37] }, force: GF };
          if (call === '3C' || call === '3D') return { shows: { [call[1]]: [5, 13] }, force: GF };
        }
        if (k === '2C 2H' || k === '2C 2S') {
          const X = k[4], O = oth(X);
          if (call === '3' + O || call === '4C' || call === '4D') return { shows: { [X]: [4, 6] }, force: GF };
          if (call === '3C' || call === '3D') return { shows: { [call[1]]: [5, 13] }, force: GF };
        }
        if (k === '2D 2H' && call === '2S') return { shows: { H: [5, 6], S: [5, 6], hcp: [0, 5.99] } };
        if (k === '2H 2S' && call === '3H') return { shows: { H: [5, 6], S: [5, 6], hcp: [12, 37] }, force: GF };
        if ((k === '2D 2H' || k === '2H 2S') && (call === '3C' || call === '3D')) return { shows: { [call[1]]: [4, 13] }, force: GF };
        if (/^(2D 2H|2H 2S)$/.test(k) && /^(3S|4C|4D|4H)$/.test(call) && call !== '4' + k[4] && call !== '3' + k[4]) {
          const M = k[4];
          if (!(k === '2D 2H' && call === '4H')) return { shows: { [call[1]]: [0, 1], [M]: [6, 13], agree: M, ctrl: [call[1]], interest: true }, force: GF };
        }
        if ((k === '2D 2H' && call === '4H') || (k === '2H 2S' && call === '4S')) return { shows: { [k[4]]: [6, 13] } };
        if (/^2S (3C|3D)$/.test(k)) {
          const m = k[4];
          if (call === '3H' || call === '3S') return { shows: { [call[1]]: [0, 1], agree: m, ctrl: [call[1]], interest: true }, force: GF };
          if (call === '4' + m) return { shows: { agree: m, interest: true }, force: GF };
          if (call === '4N') return { shows: { agree: m, rk: true }, force: GF };
        }
        if (k === '2S 2N' && ['3H', '3S', '4C', '4D'].includes(call)) return { shows: {}, force: GF };
        return null;
      }
      if (n === 3) {
        if (k === '2C 2D 2H' || k === '2C 2D 2S') {
          const M5 = k === '2C 2D 2H' ? 'S' : 'H';
          if (isBid(call) && call[1] !== M5 && call[1] !== 'N' && levelOf(call) >= 3) return { shows: { [M5]: [3, 5], agree: M5, interest: true, ctrl: [call[1]], cue: true }, force: GF };
        }
        if (k === '2C 2D 3S' && (call === '4C' || call === '4D')) return { shows: { agree: call === '4C' ? 'H' : 'S', interest: true }, force: GF };
        if ((k === '2C 2H 4C' || k === '2C 2S 4C') && call === '4D') return { shows: { agree: k[4], interest: true }, force: GF };
        if (k === '2C 2D 4C' && call === '4D') return { shows: { agree: 'H', interest: true }, force: GF };
        if (k === '2C 2D 4D' && call === '4H') return { shows: { agree: 'S', interest: true }, force: GF };
        if (/^2C (2D|2H|2S) (3C|3D)$/.test(k) && isBid(call) && levelOf(call) === 3 && call[1] !== 'N') {
          if (k.startsWith('2C 2H') && call === '3S') return { shows: { S: [4, 4], agree: 'S', interest: true }, force: GF };
          return { shows: { agree: k.slice(-1), interest: true, ctrl: [call[1]], cue: true }, force: GF };
        }
        if (/^(2D 2H|2H 2S) (3C|3D)$/.test(k)) {
          const M = k[4], m = k.slice(-1);
          if (call === '3' + M) return { shows: { [M]: [3, 5], agree: M, interest: true }, force: GF };
          if (call === '4' + m) return { shows: { [m]: [4, 5], agree: m, interest: true }, force: GF };
        }
        if (k === '2H 2S 3H') {
          if (call === '3S') return { shows: { S: [3, 5], agree: 'S', interest: true }, force: GF };
          if (call === '3N' || call === '4C' || call === '4D') return { shows: { H: [3, 5], agree: 'H', interest: true, ctrl: [call === '3N' ? 'S' : call[1]], cue: true }, force: GF };
        }
        if (/^2S (2N|3C|3D) (3H|3S)$/.test(k) && /^4[CD]$/.test(call)) return { shows: { agree: call[1], interest: true }, force: GF };
        if ((k === '2S 2N 4C' || k === '2S 2N 4D') && isBid(call) && call !== '4N' && levelOf(call) === 4) return { shows: { agree: k.slice(-1), interest: true, ctrl: [call[1]], cue: true }, force: GF };
        return null;
      }
      if (n === 4) {
        if ((k === '2C 2H 3S 3N' && /^4[CDH]$/.test(call)) || (k === '2C 2S 3H 3S' && /^(3N|4C|4D)$/.test(call))) {
          const X = k[4];
          const sh = X === 'H' ? (call === '4H' ? 'S' : call[1]) : (call === '3N' ? 'H' : call[1]);
          return { shows: { [sh]: [0, 1], agree: X, ctrl: [sh], interest: true }, force: GF };
        }
        if ((k === '2C 2H 4C 4D' || k === '2C 2S 4C 4D' || k === '2C 2D 4C 4D' || k === '2C 2D 4D 4H') && call === '4N') return { shows: {}, force: GF };
        return null;
      }
      return null;
    }
    return { pick, interp };
  })();

  // ===== 敵の介入（ナチュラルなオーバーコール）の後：3番手（レスポンダー）とオープナーのリビッド =====
  //   フリーランの取り決め（2/1 GF・インバーテッドマイナーなど）は使わない
  //   opp = { s: 敵のスート, call: 敵のビッド }
  const COMP = (() => {
    const MAJ = ['H', 'S'];
    const maxBid = (seq, opp) => { const lb = lastBid(seq); return !lb || rankOf(opp.call) > rankOf(lb) ? opp.call : lb; };
    // ダブルできるのは敵のオーバーコールの直後（3番手）と、3番手・4番手がパスした後のオープナー（リオープン）
    const ok = (call, seq, opp) => call === 'P' || (call === 'X' ? !opp.noX && (seq.length === 1 || (seq.length === 2 && seq[1] === 'P')) : isBid(call) && rankOf(call) > rankOf(maxBid(seq, opp)));
    const cheap = (s, seq, opp) => { const mb = maxBid(seq, opp); for (let lv = 1; lv <= 7; lv++) { const c = lv + s; if (rankOf(c) > rankOf(mb)) return c; } return null; };
    const jump = (s, seq, opp, n = 1) => { const c = cheap(s, seq, opp); if (!c) return null; const lv = levelOf(c) + n; return lv <= 7 ? lv + s : null; };
    const ctlOf = h => SUITS.reduce((t, s) => t + (h.hand[s].includes('A') ? 2 : 0) + (h.hand[s].includes('K') ? 1 : 0), 0);
    const unbid = (X, Y) => MAJ.filter(M => M !== X && M !== Y);
    const minDbl = opp => levelOf(opp.call) >= 2 ? 8 : 6;
    const T = (s) => `${JA_SUIT[s]}`;

    // ---------- レスポンダーの1回目 ----------
    function resp(h, seq, opp) {
      const X = seq[0][1], Y = opp.s, v = h.adj, maj = isMaj(X);
      const U = unbid(X, Y), minX = minDbl(opp), stop = h.stopper(Y);
      const R = (call, why) => call && ok(call, seq, opp) ? { call, why } : null;
      const shortS = SUITS.filter(s => s !== X && h.len[s] <= 1).sort((a, b) => h.len[a] - h.len[b])[0] || null;
      const spl = s => s === Y ? jump(s, seq, opp, 1) : jump(s, seq, opp, 2);
      const cue0 = cheap(Y, seq, opp);
      // オープンしたスートの3の代を超えるキュービッドはスラムトライ（インビの手はゲームかダブル）
      const cueHigh = !!cue0 && rankOf(cue0) > rankOf('3' + X);
      const cueSlamOk = cueHigh && rankOf(cue0) < rankOf(gameCall(X));
      const solidStop = /A/.test(h.hand[Y]) || (/K/.test(h.hand[Y]) && h.len[Y] >= 2) || (/QJ/.test(h.hand[Y]) && h.len[Y] >= 3);
      // インビ以上の手：3の代以下ならキュービッド。それより上なら、スラムトライの強さ（16点以上）でキュービッド、
      // インビ〜ゲームの手は、サポートがあればゲーム、なければストッパーがしっかりあれば3NT、なければダブル
      const invOrCue = (pts, sup, label) => {
        if (!cueHigh) return R(cue0, `${label}なのでキュービッド（${callText(cue0)}）`);
        if (pts >= 16 && cueSlamOk) return R(cue0, `${label}でスラムトライの強さ（${fmt(pts)}点）。3の代を超えるキュービッド（${callText(cue0)}）はスラムトライ`);
        if (sup) return R(gameCall(X), `${label}。キュービッドは3の代を超える（スラムトライになる）ので、ゲームを直接ビッド`);
        if (solidStop) return R('3N', `${label}。キュービッドは3の代を超えるので、${T(Y)}のストッパーがしっかりあるので3NT`);
        return R('X', `${label}。キュービッドは3の代を超え、${T(Y)}のストッパーもないので、パスしたくないのでダブル`);
      };
      const cue = cue0;
      let r;
      // スプリンター（ダブルジャンプシフト・ジャンプキュービッド）
      if (shortS && ((maj && h.len[X] >= 4 && (d => d >= 12.5 && d < 16)(h.dp(X, 5))) || (!maj && h.len[X] >= 6 && h.dp(X, 4) >= 16))) {
        const c = spl(shortS);
        if (c && levelOf(c) <= 4 && rankOf(c) < rankOf(gameCall(X)) && !(shortS !== Y && levelOf(c) >= gameLevel(shortS)) && (r = R(c, `${T(X)}に${maj ? '4' : '6'}枚以上のサポートがあり、${T(shortS)}が${h.len[shortS] ? 'シングルトン' : 'ボイド'}なので${shortS === Y ? 'ジャンプキュービッド' : 'ダブルジャンプシフト'}の${callText(c)}（スプリンター）`))) return r;
      }
      // 競り合いでのゲームのビッドは、それをプレイしたいという意味（1♣-(3♥)-4♠＝♠7枚以上くらいで4♠をプレイしたい）
      {
        const L = SUITS.filter(s => s !== X && s !== Y && isMaj(s) && (h.len[s] >= 7 || (h.len[s] >= 6 && v >= 11))).sort((a, b) => h.len[b] - h.len[a])[0];
        if (L && !(maj && h.len[X] >= 3) && rankOf(cheap(L, seq, opp)) <= rankOf('4' + L) && v >= 7 && (r = R('4' + L, `${T(L)}${h.len[L]}枚で、4${SYM[L]}をプレイしたい（競り合いでのゲームのビッドはそれをプレイしたいという意味）`))) return r;
      }
      // 1Mオープン：サポート
      if (maj && h.len[X] >= 3) {
        const dp = h.dp(X, 5);
        if (h.len[X] >= 4) {
          if (dp >= 11 && (r = invOrCue(dp, true, `${T(X)}に4枚以上のサポートがあり、11点以上（ダミーポイント${fmt(dp)}点）`))) return r;
          if (dp >= 7) {
            const fj = SUITS.filter(s => s !== X && s !== Y).map(s => jump(s, seq, opp, 1)).filter(c => c && rankOf(c) <= rankOf('3' + X)).sort((a, b) => rankOf(a) - rankOf(b))[0];
            if (fj && (r = R(fj, `${T(X)}に4枚以上のサポートがあり、ダミーポイント${fmt(dp)}点（7〜10点）なので、3${SYM[X]}以下のジャンプしたニュースート（${callText(fj)}）`))) return r;
            if ((r = R(cheap(X, seq, opp), `${T(X)}に4枚以上のサポートがあり7〜10点。ジャンプできるニュースートがないのでレイズ`))) return r;
          }
          if (dp >= 3 && (r = R('3' + X, `${T(X)}に4枚以上のサポートがあり、6点まで（ダミーポイント${fmt(dp)}点）なので3${SYM[X]}（プリエンプティブ・レイズ）`))) return r;
        } else {
          if (dp >= 10.5 && (r = invOrCue(dp, true, `${T(X)}に3枚サポートがあり、インビテーション以上（ダミーポイント${fmt(dp)}点）。メジャーのサポートはキュービッドで伝える手`))) return r;
          if (dp >= 6 && levelOf(cheap(X, seq, opp)) <= 3 && (r = R(cheap(X, seq, opp), `${T(X)}に3枚サポートがあり、6〜10点（ダミーポイント${fmt(dp)}点）なのでシングルレイズ`))) return r;
        }
      }
      // アンビッドのメジャー
      if (U.length === 1) {
        const M = U[0], c = cheap(M, seq, opp);
        if (!maj && opp.call === '1H' && M === 'S') {
          if (h.len.S >= 5 && v >= 6 && (r = R(c, 'スペード5枚以上なので1♠（1♥のオーバーコールに対しては、1♠＝5枚以上・ダブル＝ちょうど4枚）'))) return r;
          if (h.len.S === 4 && v >= minX && (r = R('X', 'スペードちょうど4枚なのでダブル（1♥のオーバーコールに対しては、1♠＝5枚以上・ダブル＝ちょうど4枚）'))) return r;
        } else if (h.len[M] >= 4) {
          // マイナーのオープン：5枚以上のメジャーと4枚以上のサポートでインビ以上ならジャンプしたニュースート（ノンジャンプより先に）
          if (!maj && h.len[X] >= 4 && h.len[M] >= 5 && v >= 10.5) { const j = jump(M, seq, opp, 1); if (j && levelOf(j) <= 4 && levelOf(j) < gameLevel(M) && rankOf(j) < rankOf('5' + X) && (rankOf(j) < rankOf('3' + X) || v >= 13) && (r = R(j, `${T(M)}5枚以上・${T(X)}4枚以上のサポートで${rankOf(j) > rankOf('3' + X) ? 'ゲームフォーシング' : 'インビテーション以上'}なのでジャンプしたニュースート（${callText(j)}）`))) return r; }
          if (h.len[M] >= 5 && v >= 10.5 && levelOf(c) === 2 && (r = R(c, `${T(M)}5枚以上でインビテーション以上なので、ノンジャンプの${callText(c)}`))) return r;
          if (h.len[M] >= 5 && v >= 13 && levelOf(c) === 3 && (r = R(c, `${T(M)}5枚以上でゲームフォーシングなので、ノンジャンプの${callText(c)}`))) return r;
          if (v >= minX && (r = R('X', `${T(M)}4枚以上なのでダブル（ネガティブ・ダブル）`))) return r;
        }
      } else if (U.length === 2) {
        const H = h.len.H, S = h.len.S;
        const lo = M => levelOf(cheap(M, seq, opp)) === 1;
        if (H >= 4 && S >= 4 && v >= minX) {
          const L5 = H >= 5 && H >= S ? 'H' : S >= 5 ? 'S' : null;
          if (L5 && lo(L5) && (r = R(cheap(L5, seq, opp), `メジャーの${H}-${S}。長い${T(L5)}から1の代でビッド（あとでもう一方を示す）`))) return r;
          if ((r = R('X', '両メジャー4枚以上なのでダブル'))) return r;
        }
        const one = MAJ.filter(M => h.len[M] >= 4).sort((a, b) => h.len[b] - h.len[a])[0];
        if (one && lo(one) && v >= 6 && (r = R(cheap(one, seq, opp), `${T(one)}4枚以上なので1${SYM[one]}`))) return r;
        if (one && h.len[one] >= 5 && v >= 10.5 && levelOf(cheap(one, seq, opp)) === 2 && (r = R(cheap(one, seq, opp), `${T(one)}5枚以上でインビテーション以上なので${callText(cheap(one, seq, opp))}`))) return r;
        // 1の代でメジャーを言えない（2の代以上のオーバーコール）：4枚メジャーが1つでもダブル
        if (one && !lo(one) && v >= minX && (r = R('X', `${T(one)}4枚以上（1の代では言えない）なのでダブル`))) return r;
      } else {
        // アンビッドのメジャーがない（1♠-(2♥) など）：ダブル＝マイナー4-4以上の8点以上、またはストッパーがなく5枚スートのないインビ以上
        if (h.len.C >= 4 && h.len.D >= 4 && v >= 8 && (r = R('X', 'アンビッドのメジャーがなく、マイナー4-4以上・8点以上なのでダブル'))) return r;
        if (v >= 10.5 && !stop && !SUITS.some(s => s !== Y && h.len[s] >= 5) && !(maj && h.len[X] >= 3) && (r = R('X', `${T(Y)}のストッパーがなく5枚スートもないインビテーション以上なので、まずダブル`))) return r;
      }
      // マイナーのオープン：サポート
      if (!maj && h.len[X] >= 4) {
        if (v >= 10.5) {
          const Z = SUITS.filter(s => s !== X && s !== Y && h.len[s] >= 5).sort((a, b) => h.len[b] - h.len[a])[0];
          if (Z) { const j = jump(Z, seq, opp, 1); if (j && levelOf(j) <= 4 && levelOf(j) < gameLevel(Z) && rankOf(j) < rankOf('5' + X) && (r = R(j, `${T(Z)}5枚以上・${T(X)}4枚以上のサポートで${rankOf(j) > rankOf('3' + X) ? 'ゲームフォーシング' : 'インビテーション以上'}なのでジャンプしたニュースート（${callText(j)}）`))) return r; }
          if ((r = invOrCue(v, false, `${T(X)}に4枚以上のサポートがあり、インビテーション以上`))) return r;
        }
        if (v >= 6 && (r = R(cheap(X, seq, opp), `${T(X)}に4枚以上のサポートがあり、6〜10点なのでシングルレイズ（インバーテッドは使わない）`))) return r;
      }
      // ニュースート（5枚以上）とNT
      const noUM = U.every(M => h.len[M] < 4);
      const unbal = SUITS.some(s => h.len[s] >= 6) || SUITS.filter(s => h.len[s] >= 5).length >= 2 || SUITS.some(s => h.len[s] <= 1);
      const newSuit = () => {
        const cands = SUITS.filter(s => s !== X && s !== Y && h.len[s] >= 5 && (!U.includes(s) || h.len[s] >= 5)).sort((a, b) => h.len[b] - h.len[a] || (isMaj(b) ? 1 : 0) - (isMaj(a) ? 1 : 0));
        for (const Z of cands) {
          const c = cheap(Z, seq, opp), lv = levelOf(c);
          if (lv === 2 && v >= 10.5 && (noUM || U.includes(Z))) return R(c, `${T(Z)}5枚以上でインビテーション以上なので、ノンジャンプの${callText(c)}（ダブルで示せるメジャーはない）`);
          if (lv === 3 && v >= 13) return R(c, `${T(Z)}5枚以上でゲームフォーシングなので、ノンジャンプの${callText(c)}`);
        }
        return null;
      };
      const nt = () => {
        if (!noUM) return null;
        if (opp.oc && maj && levelOf(seq[0]) === 1) {
          // パートナーの1Mオーバーコール：1NT＝8〜12点（11〜12点は1NTの後に2NT）、2NT＝13〜14点、3NT＝15点以上
          if (v >= 15 && stop) return R('3N', `${T(Y)}のストッパーがあり15点以上なので3NT`);
          if (v >= 13 && stop) return R('2N', `${T(Y)}のストッパーがあり13〜14点なので2NT`);
          if (v >= 8 && v < 13 && ok('1N', seq, opp)) return R('1N', `8〜12点なので1NT（11〜12点はこの後2NT）${stop ? '' : '（ストッパーがなくても点数があればビッドする）'}`);
          return null;
        }
        if (v >= 13 && stop) return R('3N', `${T(Y)}のストッパーがあり13〜15点なので3NT`);
        if (v >= 11 && v < 13 && stop) return R('2N', `${T(Y)}のストッパーがあり11〜12点なので2NT`);
        if (v >= 8 && v < 11 && ok('1N', seq, opp)) return R('1N', `8〜10点なので1NT${stop ? '' : '（ストッパーがなくても点数があればビッドする）'}`);
        return null;
      };
      if (unbal) { if ((r = newSuit()) || (r = nt())) return r; } else { if ((r = nt()) || (r = newSuit())) return r; }
      if (v >= 10.5 && cueHigh && (r = invOrCue(v, false, `インビテーション以上（${fmt(v)}点）`))) return r;
      if (v >= 13 && (r = R(cue, `ゲームの強さがあるが適当なビッドがないのでキュービッド（${callText(cue)}）`))) return r;
      return { call: 'P', why: '介入されて、ビッドできる形・強さがないのでパス' };
    }

    // ---------- オープナーのリビッド ----------
    function opener(h, seq, opp) {
      const X = seq[0][1], Y = opp.s, r1 = seq[1], v = h.adj, maj = isMaj(X);
      const U = unbid(X, Y), stop = h.stopper(Y);
      const R = (call, why) => call && ok(call, seq, opp) ? { call, why } : null;
      const P = why => ({ call: 'P', why });
      const ntMin = h.balanced && v < 15 && stop;
      let r;
      if (r1 === 'P') return reopen(h, seq, opp);
      if (r1 === 'X') {
        if (U.length) {
          const Ms = U.filter(M => h.len[M] >= 4).sort((a, b) => h.len[b] - h.len[a] || (a === 'H' ? -1 : 1));
          if (Ms.length) {
            const M = Ms[0], dp = h.dp(M, 4), c = cheap(M, seq, opp);
            // 2の代以上のオーバーコールに両メジャーが残っているときのダブルは、どちらか一方の4枚かもしれないのでジャンプしない
            const sure = !(U.length === 2 && levelOf(opp.call) >= 2);
            const call = !sure ? c : dp >= 18 ? '4' + M : dp >= 15 ? (Math.min(levelOf(c) + 1, 4)) + M : c;
            if ((r = R(call, `パートナーのダブルは${T(M)}4枚以上。${T(M)}4枚でフィット（ダミーポイント${fmt(dp)}点）なので${callText(call)}`))) return r;
          }
          if (h.balanced && stop && v >= 18 && (r = R(jump('N', seq, opp, 1).replace(/^[4-7]/, '3'), `${T(Y)}のストッパーがあるバランスハンド18〜19点なのでジャンプのNT`))) return r;
          if (ntMin && levelOf(cheap('N', seq, opp)) <= 2 && (r = R(cheap('N', seq, opp), `${T(Y)}のストッパーがあるバランスハンドの最低点なので${callText(cheap('N', seq, opp))}`))) return r;
        } else {
          if (stop) return R(v >= 15 ? '3N' : cheap('N', seq, opp), `${T(Y)}のストッパーがあるので${v >= 15 ? '3NT' : callText(cheap('N', seq, opp))}`) || P('そのビッドが言えない（代が高すぎる）のでパス');
          if (h.len[X] >= 6 && v >= 15 && (r = R(jump(X, seq, opp, 1), `${T(X)}6枚以上で強いのでジャンプ`))) return r;
          const m = ['C', 'D'].filter(s => s !== X && h.len[s] >= 4).sort((a, b) => h.len[b] - h.len[a])[0];
          if (m && (r = R(cheap(m, seq, opp), `パートナーはマイナー4-4以上が多い。${T(m)}4枚以上なので${callText(cheap(m, seq, opp))}`))) return r;
          return R(cheap(X, seq, opp), `${T(Y)}のストッパーがないので${T(X)}をリビッド`) || P('そのビッドが言えない（代が高すぎる）のでパス');
        }
        if (v >= 15 && stop && (r = R('3N', `${T(Y)}のストッパーがあり強い（${fmt(v)}点）ので3NT`))) return r;
        if (v >= 18 && !stop && h.len[X] < 6 && (r = R(cheap(Y, seq, opp), `18点以上の強い手だが${T(Y)}のストッパーがないので、キュービッド（${callText(cheap(Y, seq, opp))}。GF、ストッパーを探す）`))) return r;
        if (v >= 18 && h.len[X] >= 6 && (r = R(maj ? '4' + X : '5' + X, `${T(X)}6枚以上で18点以上なのでゲーム`))) return r;
        if (h.len[X] >= 6 && (r = R(v >= 15.5 ? jump(X, seq, opp, 1) : cheap(X, seq, opp), v >= 15.5 ? `${T(X)}6枚以上で15.5点以上なのでジャンプしてリビッド（招待）` : `${T(X)}6枚以上なので${T(X)}を一番安くリビッド`))) return r;
        const s2 = SUITS.filter(s => s !== X && s !== Y && !U.includes(s) && h.len[s] >= 4).map(s => cheap(s, seq, opp)).filter(c => c && levelOf(c) <= 2)[0];
        if (s2 && (r = R(s2, `4枚以上の${T(s2[1])}を${callText(s2)}で示す`))) return r;
        return R(cheap(X, seq, opp), `ほかに適当なビッドがないので${T(X)}をリビッド`) || P('そのビッドが言えない（代が高すぎる）のでパス');
      }
      const rs = r1[1], rl = levelOf(r1);
      // パートナーのゲーム以上のビッド（キュービッド以外）は、それをプレイしたいという意味
      if (isBid(r1) && rs !== Y && rl >= gameLevel(rs)) return P(`パートナーの${callText(r1)}はそれをプレイしたいという意味なのでパス`);
      // 3の代を超えるキュービッドはスラムトライ → スラムの仕組みで
      if (rs === Y && rankOf(r1) > rankOf('3' + X)) return null;
      // NTの応答
      if (r1 === '1N') { if (v >= 17 && stop) return R('3N', '1NT（8〜10点）に対してゲームの点数なので3NT'); if (v >= 15) return R('2N', '1NT（8〜10点）に対して強いので2NTで招待'); return h.len[X] >= 6 ? R(cheap(X, seq, opp), `${T(X)}6枚以上なのでリビッド`) || P('そのビッドが言えない（代が高すぎる）のでパス') : P('1NT（8〜10点）でゲームの可能性が低いのでパス'); }
      if (r1 === '2N' && opp.oc && maj && levelOf(seq[0]) === 1) {
        // パートナーの1Mオーバーコールへの直接の2NT＝13〜14点：合わせて25点に届く11点以上なら3NT（6枚以上のメジャーなら4M）
        if (v >= 11) return (h.len[X] >= 6 && R('4' + X, `2NT（13〜14点）に、${T(X)}6枚以上で合わせてゲームの点数なので4${SYM[X]}`)) || R('3N', '2NT（13〜14点）に、合わせてゲームの点数（11点以上）なので3NT') || P('そのビッドが言えない（代が高すぎる）のでパス');
        return h.len[X] >= 6 ? R('3' + X, `2NT（13〜14点）に、最低で${T(X)}6枚以上なので3${SYM[X]}`) || P('そのビッドが言えない（代が高すぎる）のでパス') : P('2NT（13〜14点）に、最低（11点未満）なのでパス');
      }
      if (r1 === '2N') return v >= 13.5 ? R('3N', '2NT（11〜12点）の招待を受けて3NT') || P('そのビッドが言えない（代が高すぎる）のでパス') : P('2NT（11〜12点）の招待を断ってパス');
      if (r1 === '3N') return P('パートナーがゲームを決めたのでパス');
      // レイズ
      if (rs === X) {
        const dp = h.dp(X, maj ? 3 : 4);
        if (maj && rl === 3 && seq[1] === '3' + X && cheap(X, [seq[0]], opp) !== '3' + X) return dp >= 19 ? R('4' + X, 'プリエンプティブ・レイズだがこちらが非常に強いのでゲーム') || P('そのビッドが言えない（代が高すぎる）のでパス') : P('パートナーはプリエンプティブ・レイズ（6点まで）なのでパス');
        if (maj) return dp >= 17 ? R('4' + X, `シングルレイズ（6〜10点）に対して17点以上（ダミーポイント${fmt(dp)}点）なのでゲーム`) || P('そのビッドが言えない（代が高すぎる）のでパス') : P('シングルレイズ（6〜10点）に対してゲームの点数がないのでパス');
        if (v >= 18) return stop ? R('3N', 'シングルレイズに対して18点以上でストッパーがあるので3NT') || P('そのビッドが言えない（代が高すぎる）のでパス') : R('5' + X, 'シングルレイズに対して18点以上なのでゲーム') || P('そのビッドが言えない（代が高すぎる）のでパス');
        return P('シングルレイズ（6〜10点）に対してゲームの点数がないのでパス');
      }
      // キュービッド
      if (rs === Y && r1 === cheap(Y, [seq[0]], opp)) {
        if (maj) {
          const dp = h.dp(X, 3);
          if (dp + 10.5 >= 31 && ctlOf(h) >= 5) { for (let rr = rankOf('3' + X) + 1; rr < rankOf('4' + X); rr++) { const s = STRAINS[rr % 5], c = (Math.floor(rr / 5) + 1) + s; if (s !== 'N' && s !== X && /[AK]/.test(h.hand[s]) && (r = R(c, `キュービッド（${T(X)}3枚以上のインビ以上）に対してスラムの可能性があるので、3${SYM[X]}より高い${callText(c)}でコントロール紹介`))) return r; } }
          if (dp >= 15) return R('4' + X, `キュービッド（インビ以上）に対して招待に乗る（ダミーポイント${fmt(dp)}点）ので4${SYM[X]}`) || R('5' + X, 'ゲーム') || P('そのビッドが言えない（代が高すぎる）のでパス');
          // サインオフは一番安い切り札（不要なジャンプはしない）。2の代でサインオフできるなら、3の代へのジャンプはリインビテーション
          const sx = cheap(X, seq, opp);
          if (dp >= 13.5) {
            if (sx && levelOf(sx) === 2 && (r = R('3' + X, `ゲームするか微妙なので3${SYM[X]}（ジャンプ＝リインビテーション。サインオフは${callText(sx)}）`))) return r;
            const ri = SUITS.filter(s => s !== X).map(s => cheap(s, seq, opp)).filter(c => c && rankOf(c) < rankOf('3' + X)).sort((a, b) => rankOf(a) - rankOf(b))[0]; if (ri && (r = R(ri, `ゲームするか微妙なので、3${SYM[X]}以下のニュースート（${callText(ri)}）でリインビテーション`))) return r;
          }
          return R(sx, `キュービッドに対して弱いので${callText(sx)}（サインオフ。一番安い切り札）`) || R('4' + X, `キュービッドが4の代なので4${SYM[X]}`) || P('そのビッドが言えない（代が高すぎる）のでパス');
        }
        if (stop) return R(v >= 15 ? '3N' : cheap('N', seq, opp), `${T(Y)}のストッパーがあるので${v >= 15 ? '3NT' : 'NT'}`) || P('そのビッドが言えない（代が高すぎる）のでパス');
        return R(v >= 15 ? '4' + X : cheap(X, seq, opp), `${T(Y)}のストッパーがないので${T(X)}に戻る`) || R(cheap(X, seq, opp), `${T(X)}に戻る`) || P('そのビッドが言えない（代が高すぎる）のでパス');
      }
      // ジャンプしたニュースート（1M：4枚以上サポート7〜10点／1m：5枚以上＆4枚以上サポートのインビ以上）
      if (rl >= 2 && r1 === jump(rs, [seq[0]], opp, 1) && rs !== X && rs !== Y) {
        if (maj) return h.dp(X, 4) >= 15 ? R('4' + X, `パートナーは${T(X)}4枚以上のサポートで7〜10点。こちらは15点以上なので4${SYM[X]}`) || P('そのビッドが言えない（代が高すぎる）のでパス') : R('3' + X, `パートナーは${T(X)}4枚以上のサポートで7〜10点。最低点なので3${SYM[X]}`) || P('そのビッドが言えない（代が高すぎる）のでパス');
        const gf = rankOf(r1) > rankOf('3' + X);
        if (isMaj(rs) && h.len[rs] >= 3) return (gf || v >= 14) ? R('4' + rs, `パートナーの${T(rs)}5枚以上にフィットしたので4${SYM[rs]}`) || R('5' + X, 'ゲーム') || P('そのビッドが言えない（代が高すぎる）のでパス') : R(cheap(rs, seq, opp), `パートナーの${T(rs)}にフィットしたが最低点`) || P('そのビッドが言えない（代が高すぎる）のでパス');
        if (gf || v >= 14) return (stop && R('3N', `${T(Y)}のストッパーがあるので3NT`)) || R('5' + X, `${T(X)}のフィットでゲーム`) || P('そのビッドが言えない（代が高すぎる）のでパス');
        return R(cheap(X, seq, opp), `最低点なので${T(X)}に戻る`) || P('そのビッドが言えない（代が高すぎる）のでパス');
      }
      // 2の代のノンジャンプのニュースート（5枚以上のインビ以上）
      if (rl === 2 && r1 === cheap(rs, [seq[0]], opp) && rs !== X && rs !== Y) {
        const sup = h.len[rs] >= 3, game = isMaj(rs) ? '4' + rs : (stop ? '3N' : '5' + rs);
        if (sup) {
          const dp = h.dp(rs, 5);
          if (dp >= 15) return R(cheap(Y, seq, opp), `パートナーの${T(rs)}に3枚サポートがあり、余裕を持って招待に乗るのでキュービッド（GF）`) || R(game, 'ゲーム');
          if (dp >= 13.5) return R(game, `パートナーの${T(rs)}に3枚サポートがあり、招待にギリギリ乗るのでゲーム`) || P('そのビッドが言えない（代が高すぎる）のでパス');
          return R('3' + rs, `パートナーの${T(rs)}に3枚サポートがあるが弱いので3の代にレイズ`) || P('そのビッドが言えない（代が高すぎる）のでパス');
        }
        if (stop && h.balanced) return R(v >= 15 ? '3N' : cheap('N', seq, opp), `${T(Y)}のストッパーがあるので${v >= 15 ? '3NT' : '2NT'}`) || P('そのビッドが言えない（代が高すぎる）のでパス');
        if (h.len[X] >= 6) return R(v >= 15 ? jump(X, seq, opp, 1) : cheap(X, seq, opp), v >= 15 ? `${T(X)}6枚以上で15点以上なのでジャンプしてリビッド（招待）` : `${T(X)}6枚以上なので一番安くリビッド`) || P('そのビッドが言えない（代が高すぎる）のでパス');
        if (v >= 15) return R(cheap(Y, seq, opp), '強い手なのでキュービッド（GF）') || P('そのビッドが言えない（代が高すぎる）のでパス');
        return R(cheap(X, seq, opp), `${T(X)}をリビッド`) || P('そのビッドが言えない（代が高すぎる）のでパス');
      }
      // 3の代のノンジャンプのニュースート（5枚以上GF）
      if (rl === 3 && r1 === cheap(rs, [seq[0]], opp) && rs !== X && rs !== Y) {
        if (isMaj(rs) && h.len[rs] >= 3) return R('4' + rs, `パートナーの${T(rs)}5枚以上にフィットしたので4${SYM[rs]}`);
        if (stop) return R('3N', `${T(Y)}のストッパーがあるので3NT`);
        if (maj && h.len[X] >= 6) return R(cheap(X, seq, opp), `${T(X)}6枚以上なのでリビッド`);
        if (h.len[rs] >= 3) return R(rankOf('4' + rs) > rankOf(maxBid(seq, opp)) ? '4' + rs : '5' + rs, `パートナーの${T(rs)}にフィット`);
        return R(cheap(X, seq, opp), `${T(X)}をリビッド`);
      }
      return null;
    }

    // ---------- オープナーのリオープン（3番手・4番手がパスしたとき） ----------
    //   優先順：NT（18〜19バランス＋ストッパー）→ ニュースート（5-5・6-4、17点まで）→ オープンしたスートのリビッド（6枚以上）→ ダブル
    const twoSuit = (h, X, Y) => SUITS.filter(s => s !== X && s !== Y && ((h.len[X] >= 5 && h.len[s] >= 5) || (h.len[X] >= 6 && h.len[s] >= 4)))
      .sort((a, b) => h.len[b] - h.len[a])[0] || null;
    function reopen(h, seq, opp) {
      const X = seq[0][1], Y = opp.s, v = h.adj, lv = levelOf(opp.call), lenY = h.len[Y];
      const R = (call, why) => call && ok(call, seq, opp) ? { call, why } : null;
      let r;
      // ダブル：敵のスートが2枚以下（4の代以上は枚数に関係なく17点以上）
      // アンビッドのメジャーが3枚以上の手に限る（5134で1♠-(2♣)-P-P は16点でもパス）
      const uOk = unbid(X, Y).every(M => h.len[M] >= 3);
      const dblOk = uOk && (lv >= 4 ? v >= 17 : lenY <= 2 && (lv === 1 || (lv === 2 && v - lenY >= 11) || (lv === 3 && v - lenY >= 13)));
      const dblWhy = lv >= 4 ? `4の代以上のオーバーコールなので、17点以上（${fmt(v)}点）でダブル` : lv === 1 ? `${T(Y)}が${lenY}枚（2枚以下）。1の代のオーバーコールなので強さにかかわらずダブル` : `${T(Y)}が${lenY}枚で、点数−${T(Y)}の枚数＝${fmt(v - lenY)}（${lv === 2 ? 11 : 13}以上）なのでダブル`;
      // NT：18〜19のバランスハンドとストッパー（ノンジャンプ）
      const cn = cheap('N', seq, opp);
      if (h.balanced && v >= 18 && v < 20 && h.stopper(Y) && cn && levelOf(cn) <= 3 && (r = R(cn, `18〜19点のバランスハンドで${T(Y)}のストッパーがあるので、ノンジャンプの${callText(cn)}`))) return r;
      // ニュースート：5-5・6-4（強さの下限なし、17点まで）。それより強ければダブルしてから自分のスートに戻す
      const Z = twoSuit(h, X, Y);
      if (Z && v < 17.5) { const c = cheap(Z, seq, opp); if (c && rankOf(c) < rankOf(gameCall(Z)) && (r = R(c, `${T(X)}${h.len[X]}枚・${T(Z)}${h.len[Z]}枚の2スーター（17点まで）なのでニュースートの${callText(c)}`))) return r; }
      if (Z && v >= 17.5 && (r = R('X', `${T(X)}と${T(Z)}の2スーターで17点より強いので、まずダブル（あとで${T(Z)}をビッドして強さを示す）`))) return r;
      // 5-4：ダブルに向かない手で、2の代以下でビッドできるなら4枚のニュースート（5242で1♠-(2♣)-P-P に2♦）
      if ((!uOk || (lenY >= 3 && lv < 4)) && h.len[X] >= 5 && v < 17.5) { // 形がダブルに向かない（弱いだけならパス）
        const Z4 = SUITS.filter(s => s !== X && s !== Y && h.len[s] >= 4 && levelOf(cheap(s, seq, opp)) <= 2).sort((a, b) => h.len[b] - h.len[a])[0];
        if (Z4 && (r = R(cheap(Z4, seq, opp), `${T(X)}${h.len[X]}枚・${T(Z4)}${h.len[Z4]}枚。ダブルに向かない（アンビッドのメジャーが3枚未満、または敵のスートが3枚以上）ので、2の代以下でビッドできる${callText(cheap(Z4, seq, opp))}`))) return r;
      }
      // オープンしたスートのリビッド（6枚以上・代に応じた強さ、ジャンプで招待も可）。ダブルより優先
      if (h.len[X] >= 6) {
        const c = cheap(X, seq, opp), L = levelOf(c), j = jump(X, seq, opp, 1);
        if (v >= 16 && j && levelOf(j) <= 3 && (r = R(j, `${T(X)}6枚以上で強い（${fmt(v)}点）ので、ジャンプして招待`))) return r;
        const need = L <= 2 ? 0 : L === 3 ? 14 : 17;
        if (v >= need && (r = R(c, `${T(X)}6枚以上で${L}の代にリビッドできる強さ（${fmt(v)}点）なので${callText(c)}`))) return r;
      }
      if (dblOk && (r = R('X', dblWhy))) return r;
      return { call: 'P', why: !uOk ? `アンビッドのメジャーが3枚未満でダブルできず、ほかにビッドできるものもないのでパス（仕方ない）` : lenY >= 3 && lv < 4 ? `${T(Y)}が${lenY}枚あり、リオープンする形ではないのでパス` : 'リオープンする強さ・形ではないのでパス' };
    }
    // リオープンのダブルへのレスポンダー
    function afterReopenX(h, seq, opp) {
      const X = seq[0][1], Y = opp.s, v = h.adj;
      const R = (call, why) => call && ok(call, seq, opp) ? { call, why } : null;
      const hon = [...h.hand[Y]].filter(c => 'AKQJT'.includes(c)).length;
      let r;
      // 1の代：敵のスートの内容と点数で決める（v0.39.3の条件＋ギリギリなら合計20点）。2の代以上：長さで決める（切り札の長さが大事）
      if (levelOf(opp.call) === 1) { const pp = penaltyPass(h, Y, 12); if (pp) return { call: 'P', why: `${pp}なので、リオープンのダブルをパスしてペナルティにする` }; }
      else if (h.len[Y] >= 5 || (h.len[Y] >= 4 && hon >= 2)) return { call: 'P', why: `${T(Y)}が${h.len[Y]}枚あり（ペナルティ）、ダブルをパスして守る` };
      const M = unbid(X, Y).filter(m => h.len[m] >= 4).sort((a, b) => h.len[b] - h.len[a])[0];
      if (M) { const c = v >= 9 ? jump(M, seq, opp, 1) : cheap(M, seq, opp); if ((r = R(c, `${T(M)}4枚以上なので${callText(c)}${v >= 9 ? '（9点以上なのでジャンプ）' : ''}`)) || (r = R(cheap(M, seq, opp), `${T(M)}4枚以上`))) return r; }
      if (isMaj(X) && h.len[X] >= 3 && (r = R(cheap(X, seq, opp), `${T(X)}に3枚サポートがあるので${callText(cheap(X, seq, opp))}`))) return r;
      if (h.stopper(Y) && v >= 8 && (r = R(cheap('N', seq, opp), `${T(Y)}のストッパーがあり8点以上なのでNT`))) return r;
      const L = SUITS.filter(s => s !== Y && s !== X && h.len[s] >= 5).sort((a, b) => h.len[b] - h.len[a])[0];
      if (L && (r = R(cheap(L, seq, opp), `${T(L)}5枚以上なので${callText(cheap(L, seq, opp))}`))) return r;
      const best = SUITS.filter(s => s !== Y).sort((a, b) => (h.len[b] + (b === X ? 1 : 0)) - (h.len[a] + (a === X ? 1 : 0)))[0];
      return R(cheap(best, seq, opp), `ダブルに応えて、一番長い${T(best)}をビッド`) || { call: 'P', why: 'ダブルに応えるビッドが言えない（代が高すぎる）のでパス' };
    }
    // リオープンの後のオープナー
    function afterReopen(h, seq, opp) {
      const X = seq[0][1], Y = opp.s, v = h.adj, r3 = seq[3];
      const R = (call, why) => call && ok(call, seq, opp) ? { call, why } : null;
      let r;
      if (seq[2] === 'X') {
        // 17点より強い2スーター：ダブルの後に2つ目のスートをビッドして強さを示す
        const Z2 = twoSuit(h, X, Y);
        if (Z2 && v >= 17.5 && r3[1] !== Z2 && (r = R(cheap(Z2, seq, opp), `ダブルの後に${T(Z2)}をビッド：${T(X)}と${T(Z2)}の17点より強い2スーターを示す`))) return r;
        if (isBid(r3) && r3[1] !== 'N' && h.len[r3[1]] >= 4) {
          const s = r3[1], dp = h.dp(s, 4);
          if (dp >= 19 && (r = R(gameCall(s), `パートナーの${T(s)}にフィット。強い（ダミーポイント${fmt(dp)}点）のでゲーム`))) return r;
          if (dp >= 16 && (r = R(jump(s, seq, opp, 0) && cheap(s, seq, opp), `パートナーの${T(s)}にフィット。強いのでレイズ`))) return r;
        }
        if (r3[1] === 'N' && v >= 17 && (r = R('3N', 'パートナーのNTに対して強いので3NT'))) return r;
        return { call: 'P', why: 'パートナーの答えでよいのでパス' };
      }
      return null;
    }

    // ---------- レスポンダーの2回目（主な流れ） ----------
    function resp2(h, seq, opp, ctx) {
      if (ctx && ctx.slam.active) return null; // スラムの仕組みで決める
      if (seq[1] === 'P') {
        if (seq[2] === 'X') return afterReopenX(h, seq, opp);
        const o = seq[2], X = seq[0][1], v = h.adj, Y = opp.s;
        const R = (call, why) => call && ok(call, seq, opp) ? { call, why } : null;
        let r;
        // NTのリオープン（18〜19点）：6点以上あればゲーム
        if (isBid(o) && o[1] === 'N' && levelOf(o) < 3) return (v >= 6 && R('3N', `オープナーは18〜19点のバランスハンド。こちらは${fmt(v)}点（6点以上）なので3NT`)) || { call: 'P', why: 'オープナーは18〜19点だが、こちらは6点未満なのでパス' };
        // オープンしたスートのジャンプ（招待・16点以上）：7点以上でゲーム
        if (isBid(o) && o[1] === X && o !== cheap(X, seq.slice(0, 2), opp) && v >= 7) {
          if (isMaj(X) && h.len[X] >= 2 && (r = R('4' + X, `オープナーの${T(X)}6枚以上のジャンプ（招待）に、7点以上で${T(X)}が${h.len[X]}枚あるので4${SYM[X]}`))) return r;
          if (h.stopper(Y) && (r = R('3N', `オープナーの招待に7点以上で、${T(Y)}のストッパーがあるので3NT`))) return r;
          if (!isMaj(X) && h.len[X] >= 2 && (r = R('5' + X, `オープナーの招待に7点以上なので5${SYM[X]}`))) return r;
        }
        return { call: 'P', why: 'オープナーのリオープン。こちらは一度パスしていてゲームの可能性は低いので、パス' };
      }
      const X = seq[0][1], Y = opp.s, r1 = seq[1], o2 = seq[2], v = h.adj, maj = isMaj(X);
      const R = (call, why) => call && ok(call, seq, opp) ? { call, why } : null;
      const P = why => ({ call: 'P', why });
      const stop = h.stopper(Y), U = unbid(X, Y);
      // 自分のキュービッド（1M）の後
      if (r1 === cheap(Y, [seq[0]], opp) && r1[1] === Y && maj) {
        const dp = h.dp(X, 5);
        // オープナーのサインオフ＝一番安い切り札。それが2の代なら、3の代へのジャンプはリインビテーション
        const sx = cheap(X, seq.slice(0, 2), opp);
        if (o2 === sx) return dp >= 13 ? R('4' + X, 'オープナーは弱いが、こちらはゲームフォーシングの強さなので4' + SYM[X]) || P('そのビッドが言えない（代が高すぎる）のでパス') : P(`オープナーは弱く、一番安い${callText(sx)}でサインオフしたのでパス`);
        if (o2 === '3' + X && sx && levelOf(sx) === 2) return dp >= 12 ? R('4' + X, `オープナーの3${SYM[X]}（ジャンプ）はリインビテーション。こちらは上の方（ダミーポイント${fmt(dp)}点）なので4${SYM[X]}`) || P('そのビッドが言えない（代が高すぎる）のでパス') : P(`オープナーの3${SYM[X]}（ジャンプ）はリインビテーション。こちらは下の方なのでパス`);
        if (isBid(o2) && rankOf(o2) < rankOf('3' + X)) return dp >= 12 ? R('4' + X, `オープナーのリインビテーション。こちらは上の方（ダミーポイント${fmt(dp)}点）なので4${SYM[X]}`) || P('そのビッドが言えない（代が高すぎる）のでパス') : R('3' + X, `オープナーのリインビテーション。こちらは下の方なので3${SYM[X]}`) || P('そのビッドが言えない（代が高すぎる）のでパス');
        if (o2 === '4' + X) return P('オープナーが招待に乗ったのでパス');
        return null; // コントロール紹介 → スラムの仕組み
      }
      // 自分のキュービッド（1m）の後
      if (r1 === cheap(Y, [seq[0]], opp) && r1[1] === Y && !maj) {
        if (o2[1] === 'N') return (o2 === '2N' && v >= 13) ? R('3N', 'ゲームの強さがあるので3NT') || P('そのビッドが言えない（代が高すぎる）のでパス') : P('オープナーがNTを選んだのでパス');
        if (o2[1] === X) { if (stop && ok('3N', seq, opp)) return R('3N', `${T(Y)}のストッパーがこちらにあるので3NT`); return v >= 13 ? R('5' + X, `ゲームの強さがあるので5${SYM[X]}`) || P('そのビッドが言えない（代が高すぎる）のでパス') : P('ゲームの強さがないのでパス'); }
        return null;
      }
      // 2の代のニュースートの後
      if (levelOf(r1) === 2 && r1[1] !== X && r1[1] !== Y && r1 === cheap(r1[1], [seq[0]], opp)) {
        const Z = r1[1];
        if (o2 === '3' + Z) return v >= 13 ? R(isMaj(Z) ? '4' + Z : (stop ? '3N' : '5' + Z), 'オープナーのレイズ（弱い）だが、こちらはゲームの強さがあるのでゲーム') || P('そのビッドが言えない（代が高すぎる）のでパス') : P('オープナーは弱いのでパス');
        if (o2 === cheap(Y, seq.slice(0, 2), opp) && o2[1] === Y) return R(stop ? '3N' : isMaj(Z) ? '4' + Z : '5' + Z, `オープナーのキュービッド（GF）。${stop ? `${T(Y)}のストッパーがあるので3NT` : 'ストッパーがないのでスートのゲーム'}`);
        if (isBid(o2) && levelOf(o2) >= gameLevel(o2[1])) return P('オープナーがゲームを決めたのでパス');
        if (o2[1] === 'N') return (o2 === '2N' && v >= 13) ? R('3N', 'ゲームの強さがあるので3NT') || P('そのビッドが言えない（代が高すぎる）のでパス') : P('オープナーのNTに、ゲームの強さがないのでパス');
        if (o2[1] === X && h.len[X] >= 2 && v >= 13) return R(maj ? '4' + X : stop ? '3N' : '5' + X, 'ゲームの強さがあるのでゲーム') || P('そのビッドが言えない（代が高すぎる）のでパス');
        return v >= 13 ? R(stop ? '3N' : (isMaj(Z) && h.len[Z] >= 6 ? '4' + Z : null), 'ゲームの強さがあるので3NT') || P('そのビッドが言えない（代が高すぎる）のでパス') : P('インビテーションの強さで、オープナーが招待に乗らなかったのでパス');
      }
      // ダブルの後
      if (r1 === 'X' && isBid(o2)) {
        const M = o2[1];
        // オープナーの強さの下限：ジャンプ＝15.5点、ジャンプのNT＝18点、それ以外＝11.5点
        const jumpedO = o2 !== cheap(M, seq.slice(0, 2), opp);
        const pMin = M === 'N' ? (jumpedO ? 18 : 11.5) : jumpedO ? 15.5 : 11.5;
        // 2の代以上で両メジャーが残っていたダブル：オープナーの選んだメジャーがなければ、もう一方の5枚以上を示す
        const other = U.find(x => x !== M);
        if (U.length === 2 && U.includes(M) && h.len[M] < 4 && other && h.len[other] >= 5) {
          if (v + pMin >= 25 || h.len[other] >= 6) return R('4' + other, `オープナーの${T(M)}にはフィットしない。${T(other)}${h.len[other]}枚でゲーム`) || P('そのビッドが言えない（代が高すぎる）のでパス');
          return R(cheap(other, seq, opp), `オープナーの${T(M)}にはフィットしない。${T(other)}5枚以上を示す`) || P('そのビッドが言えない（代が高すぎる）のでパス');
        }
        if (!U.includes(M) && M !== 'N' && levelOf(o2) < gameLevel(M) && v + pMin >= 25) {
          if (isMaj(M) && h.len[M] >= 2) return R('4' + M, `オープナー（${pMin}点以上）とでゲームの点数があり、${T(M)}にフィットするので4${SYM[M]}`) || P('そのビッドが言えない（代が高すぎる）のでパス');
          if (stop) return R('3N', `オープナー（${pMin}点以上）とでゲームの点数があり、${T(Y)}のストッパーがあるので3NT`) || R('5' + M, 'ゲーム') || P('そのビッドが言えない（代が高すぎる）のでパス');
          if (h.len[M] >= 3) return R('5' + M, `ゲームの点数があるので5${SYM[M]}`) || P('そのビッドが言えない（代が高すぎる）のでパス');
        }
        if (U.includes(M) && h.len[M] >= 4) {
          const dp = h.dp(M, 4), lv = levelOf(o2), jumped = o2 !== cheap(M, seq.slice(0, 2), opp);
          if (lv >= 4) return P('オープナーがゲームを決めたのでパス');
          if (jumped) return dp >= 8 ? R('4' + M, `オープナーのジャンプレイズ（15〜17点）に対して8点以上なので4${SYM[M]}`) || P('そのビッドが言えない（代が高すぎる）のでパス') : P('オープナーのジャンプレイズの招待を断ってパス');
          if (dp >= 13) return R('4' + M, `${T(M)}のフィットでゲームの強さがあるので4${SYM[M]}`) || P('そのビッドが言えない（代が高すぎる）のでパス');
          if (dp >= 11 && lv <= 2) return R('3' + M, `${T(M)}のフィットで招待の強さなので3${SYM[M]}`) || P('そのビッドが言えない（代が高すぎる）のでパス');
          return P(`${T(M)}のフィットだがゲームの強さがないのでパス`);
        }
        if (M === 'N') { if (levelOf(o2) >= 3) return P('オープナーがゲームを決めたのでパス'); return v >= 13 ? R('3N', 'ゲームの強さがあるので3NT') || P('そのビッドが言えない（代が高すぎる）のでパス') : (v >= 11 ? R('2N', '招待の強さなので2NT') || P('そのビッドが言えない（代が高すぎる）のでパス') : P('オープナーのNTに、招待の強さがないのでパス')); }
        if (v >= 13) return R(stop ? '3N' : (h.len[M] >= 3 && levelOf(o2) < gameLevel(M) ? gameCall(M) : null), 'ゲームの強さがあるのでゲーム') || null;
        if (v >= 11 && h.len[M] >= 3 && levelOf(o2) === 2) return R('3' + M, `${T(M)}のサポートがあり招待の強さなので3${SYM[M]}`) || P('そのビッドが言えない（代が高すぎる）のでパス');
        return P('ゲームの強さがないのでパス');
      }
      // NTの応答の後
      if (/^[12]N$/.test(r1)) {
        if (o2 === '2N') return v >= 9.5 ? R('3N', '招待の上の方なので3NT') || P('そのビッドが言えない（代が高すぎる）のでパス') : P('招待の下の方なのでパス');
        if (o2 === '3N') return P('オープナーがゲームを決めたのでパス');
        return null; // ほかのリビッドは汎用判断に任せる
      }
      // シングルレイズ・ジャンプしたニュースートの後など
      if (isBid(o2) && levelOf(o2) >= gameLevel(o2[1])) return P('オープナーがゲームを決めたのでパス');
      return null;
    }

    function pick(h, seq, opp, ctx) {
      if (seq.length === 1) return resp(h, seq, opp);
      if (seq.length === 2) return opener(h, seq, opp);
      if (seq.length === 3) return resp2(h, seq, opp, ctx);
      if (seq.length === 4 && seq[1] === 'P') return afterReopen(h, seq, opp);
      return null;
    }

    // パートナーから見た意味
    function interp(before, call, opp) {
      const X = before[0][1], Y = opp.s, maj = isMaj(X), U = unbid(X, Y), n = before.length;
      if (n === 1) {
        if (call === 'X') {
          if (U.length === 1) return { shows: { [U[0]]: [4, 13], hcp: [minDbl(opp), 37] }, force: 1 };
          if (U.length === 2) return levelOf(opp.call) === 1 ? { shows: { H: [4, 13], S: [4, 13], hcp: [minDbl(opp), 37] }, force: 1 } : { shows: { hcp: [minDbl(opp), 37] }, force: 1 };
          return { shows: { hcp: [8, 37] }, force: 1 };
        }
        if (!isBid(call)) return { shows: { hcp: [0, 9] } };
        const s = call[1], lv = levelOf(call), ch = cheap(s, before, opp);
        // パートナーの1Mオーバーコール（10点くらいからの手が多い）へのNT：1NT＝8〜12点（1NTの後の2NT＝11〜12点）、2NT＝13〜14点、3NT＝15点以上
        const ocM = opp.oc && maj && levelOf(before[0]) === 1;
        if (call === '1N') return { shows: { hcp: ocM ? [8, 12.99] : [8, 10.99] } };
        if (call === '2N') return { shows: { hcp: ocM ? [13, 14.99] : [11, 12.99], stop: [Y] } };
        if (call === '3N') return { shows: { hcp: ocM ? [15, 17.99] : [13, 15.99], stop: [Y] } };
        if (s === X) {
          if (maj && call === '3' + X && ch !== '3' + X) return { shows: { [X]: [4, 13], hcp: [3, 6.99] } };
          return { shows: { [X]: [maj ? 3 : 4, 13], hcp: [6, 10.99] } };
        }
        if (s !== Y && lv >= gameLevel(s)) return { shows: { [s]: [6, 13] } }; // ゲーム以上＝それをプレイしたい
        if (s === Y) {
          if (call === ch && rankOf(call) > rankOf('3' + X)) return { shows: { [X]: [maj ? 3 : 4, 13], hcp: [16, 37], agree: X, interest: true }, force: 'GF' }; // スラムトライ
          if (call === ch) return { shows: { [X]: [maj ? 3 : 4, 13], hcp: [10.5, 37] }, force: 1 };
          return { shows: { [X]: [maj ? 4 : 6, 13], [Y]: [0, 1], agree: X, ctrl: [Y], interest: true }, force: 'GF' }; // ジャンプキュービッド＝スプリンター
        }
        if (call === ch) {
          if (lv === 1) return { shows: { [s]: [Y === 'H' && s === 'S' && !maj ? 5 : 4, 13], hcp: [6, 37] }, force: 1 };
          if (lv === 2) return { shows: { [s]: [5, 13], hcp: [10.5, 37] }, force: 1 };
          return { shows: { [s]: [5, 13], hcp: [13, 37] }, force: 'GF' };
        }
        if (lv >= 5) return { shows: { [s]: [6, 13] } }; // 5の代以上は自然（ジャンプの取り決めは4の代まで）
        if (levelOf(ch) + 1 === lv) {
          if (maj) return { shows: { [X]: [4, 13], hcp: [7, 10.99] }, force: 1 };
          return { shows: { [s]: [5, 13], [X]: [4, 13], hcp: [10.5, 37] }, force: rankOf(call) > rankOf('3' + X) ? 'GF' : 1 };
        }
        if (levelOf(ch) + 2 === lv) return { shows: { [X]: [maj ? 4 : 6, 13], [s]: [0, 1], agree: X, ctrl: [s], interest: true }, force: 'GF' };
        return { shows: {} };
      }
      if (n === 2 && before[1] === 'P') {
        if (call === 'X') return { shows: { [Y]: [0, 2], hcp: [11.5, 37] }, force: 1 };
        if (!isBid(call)) return null;
        if (call[1] === 'N') return { shows: { hcp: [18, 19.99], stop: [Y] } };
        if (call[1] === X) return { shows: { [X]: [6, 13] } };
        return { shows: { [call[1]]: [4, 13], [X]: [5, 13], hcp: [11.5, 17.99] } };
      }
      if (n === 2) {
        const r1 = before[1];
        // キュービッド（1M）の後の、3Mより高いニュースート＝コントロール紹介
        if (maj && r1[1] === Y && r1 === cheap(Y, [before[0]], opp) && isBid(call) && call[1] !== 'N' && call[1] !== X && rankOf(call) > rankOf('3' + X) && rankOf(call) < rankOf('4' + X))
          return { shows: { agree: X, interest: true, ctrl: [call[1]], cue: true }, force: 'GF' };
        if (isBid(call) && call[1] === Y && !(r1[1] === Y)) return { shows: { hcp: [18, 37] }, force: 'GF' }; // オープナーのキュービッド＝GFの強い手
        if (r1 === 'X' && isBid(call) && U.includes(call[1])) {
          const jumped = call !== cheap(call[1], before, opp);
          return { shows: { [call[1]]: [4, 5], hcp: levelOf(call) >= 4 ? [18, 21] : jumped ? [15, 17.99] : [11.5, 14.99] } };
        }
        return null;
      }
      if (n === 3 && isBid(call)) {
        // レスポンダーの2回目：3の代のレイズ・2NT＝招待、ゲーム＝ゲームの点数
        if (call === '2N' || (levelOf(call) === 3 && call[1] !== 'N' && call[1] === before[2][1])) return { shows: { hcp: [11, 12.99] } };
        return null;
      }
      return null;
    }
    return { pick, interp, ok };
  })();

  // ===== 敵のテイクアウトダブルの後の3番手（レスポンダー） =====
  //   インビ以上のほとんどの手はリダブルから。例外：1Mへの4枚以上のサポート（フリーランのレイズ）、1mへの5枚以上のサポート
  //   （インビ＝3mのジャンプレイズ、GF＝マイナーのジャンプシフト、弱い＝2NTのプリエンプティブ・レイズ）、5枚以上のメジャー（1M）
  //   2/1（ノンジャンプの2の代のニュースート）＝6枚以上・インビ未満のto play
  const XRESP = (() => {
    const T = s => JA_SUIT[s];
    const other = m => m === 'C' ? 'D' : 'C';
    const jsOf = X => X === 'C' ? '2D' : '3C';             // マイナーのジャンプシフト（1♣-(X)-2♦、1♦-(X)-3♣）
    const twoOne = (X, s) => isBid(cheapest(s, ['1' + X])) && levelOf(cheapest(s, ['1' + X])) === 2 && s !== X && !(X === 'C' && s === 'D') && !(X === 'H' && s === 'S');
    function resp(h, seq, pipeline) {
      const X = seq[0][1], v = h.adj, maj = isMaj(X);
      const R = (call, why) => call && legal(call, seq) ? { call, why } : null;
      let r;
      // 1M：4枚以上のサポートはフリーランの各種レイズ
      if (maj && h.len[X] >= 4) { const f = pipeline(); if (f && f.call !== 'XX') return { call: f.call, why: `テイクアウトダブルの後も、4枚以上のサポートはフリーランのレイズ：${f.why}` }; }
      if (maj && h.len[X] === 3) {
        const dp = h.dp(X, 5);
        if (dp >= 10.5) return { call: 'XX', why: `${T(X)}3枚のサポートでインビテーション以上（ダミーポイント${fmt(dp)}点）なのでリダブルから` };
        if (dp >= 6 && (r = R('2' + X, `${T(X)}3枚のサポートで6〜10点なので2${SYM[X]}`))) return r;
      }
      // 1m：5枚以上のサポート
      if (!maj && h.len[X] >= 5) {
        if (v >= 13 && (r = R(jsOf(X), `${T(X)}5枚以上のサポートでゲームフォーシングなので、マイナーのジャンプシフト（${callText(jsOf(X))}）`))) return r;
        if (v >= 10.5 && (r = R('3' + X, `${T(X)}5枚以上のサポートでインビテーションなので、3${SYM[X]}（ジャンプレイズ）`))) return r;
        if (h.adjNoLen < 6 && (r = R('2N', `${T(X)}5枚以上のサポートで弱いので、2NT（プリエンプティブ・レイズ）`))) return r;
        if ((r = R('2' + X, `${T(X)}5枚以上のサポートで6〜9点なので2${SYM[X]}（シングルレイズ）`))) return r;
      }
      // 5枚以上のメジャー：1の代で言えれば1M（強さにかかわらず）
      for (const M of ['S', 'H']) if (M !== X && h.len[M] >= 5 && v >= 6) { const c = cheapest(M, seq); if (levelOf(c) === 1 && (r = R(c, `${T(M)}5枚以上なので1${SYM[M]}（テイクアウトダブルの後も、5枚以上のメジャーはインビ以上でも1M）`))) return r; }
      // インビテーション以上はリダブル
      if (v >= 10.5) return { call: 'XX', why: `インビテーション以上（${fmt(v)}点）なのでリダブル` };
      // 弱い手：4枚メジャーを先に
      for (const M of ['H', 'S']) if (M !== X && h.len[M] >= 4 && v >= 6) { const c = cheapest(M, seq); if (levelOf(c) === 1 && (r = R(c, `${T(M)}4枚以上・6〜9点なので1${SYM[M]}`))) return r; }
      if (!maj && h.len[X] >= 4 && v >= 6 && (r = R('2' + X, `${T(X)}4枚以上のサポートで6〜9点なので2${SYM[X]}（シングルレイズ）`))) return r;
      for (const s of SUITS.filter(s => twoOne(X, s)).sort((a, b) => h.len[b] - h.len[a])) {
        if (h.len[s] >= 6 && v >= 4 && (r = R('2' + s, `${T(s)}6枚以上でインビテーション未満なので、to playの2${SYM[s]}（テイクアウトダブルの後の2/1）`))) return r;
      }
      if (X === 'C' && h.len.D >= 4 && v >= 6 && (r = R('1D', 'ダイヤ4枚以上・6〜9点なので1♦'))) return r;
      if (v >= 6 && (r = R('1N', `6〜9点でほかに適当なビッドがないので1NT`))) return r;
      return { call: 'P', why: 'テイクアウトダブルされて、ビッドする強さ・形がないのでパス' };
    }
    // フリーランと同様に続ける流れ：1の代のスートの応答、メジャーのレイズ
    function freeAfter(seq) {
      const X = seq[0][1], r1 = seq[1];
      if (!isBid(r1)) return false;
      if (levelOf(r1) === 1 && r1[1] !== 'N') return true;
      if (isMaj(X) && r1 !== 'XX' && !(r1[0] === '2' && twoOne(X, r1[1]) && r1[1] !== X) && r1 !== '1N') return true;
      return false;
    }
    function later(h, seq) {
      const X = seq[0][1], r1 = seq[1], v = h.adj, n = seq.length;
      const P = why => ({ call: 'P', why });
      const R = (call, why) => call && legal(call, seq) ? { call, why } : null;
      if (n !== 2) return null;
      if (r1 === 'XX') return P('パートナーのリダブル（インビテーション以上）。敵の動きを待ってパス');
      if (isBid(r1) && r1[0] === '2' && twoOne(X, r1[1]) && r1[1] !== X) return P('パートナーの2/1はto play（6枚以上・インビ未満）なのでパス');
      if (r1 === '2N' && !isMaj(X)) return v >= 19 ? R('5' + X, '強いのでゲーム') || P('そのビッドが言えない（代が高すぎる）のでパス') : R('3' + X, `パートナーの2NTはプリエンプティブ・レイズなので3${SYM[X]}`) || P('そのビッドが言えない（代が高すぎる）のでパス');
      if (r1 === '3' + X) return v >= 14 ? (h.balanced ? R('3N', '招待を受けて3NT') : R('5' + X, '招待を受けて5' + SYM[X])) || P('そのビッドが言えない（代が高すぎる）のでパス') : P('招待を断ってパス');
      if (r1 === jsOf(X)) return h.balanced ? R('3N', `パートナーは${T(X)}5枚以上のサポートでGF。バランスハンドなので3NT`) || R('5' + X, 'ゲーム') : R('5' + X, `パートナーは${T(X)}5枚以上のサポートでGF。5${SYM[X]}`) || P('そのビッドが言えない（代が高すぎる）のでパス');
      if (r1 === '2' + X) return v >= 18 ? (h.balanced ? R('3N', 'シングルレイズに対して強いので3NT') : R('3' + X, '強いので招待')) || P('そのビッドが言えない（代が高すぎる）のでパス') : P('シングルレイズに対してゲームの点数がないのでパス');
      if (r1 === '1N') { if (v >= 19) return R('3N', '1NT（6〜9点）に対して強いので3NT') || P('そのビッドが言えない（代が高すぎる）のでパス'); if (v >= 17) return R('2N', '1NT（6〜9点）に対して招待') || P('そのビッドが言えない（代が高すぎる）のでパス'); if (h.len[X] >= 6) return R(cheapest(X, seq), `${T(X)}6枚以上なのでリビッド`) || P('そのビッドが言えない（代が高すぎる）のでパス'); return P('1NT（6〜9点）でゲームの可能性が低いのでパス'); }
      return null;
    }
    return { resp, freeAfter, later };
  })();

  // ===== テイクアウトダブルへの応答（4番手）：敵のオープン-(パートナーのX)-パス-自分 =====
  //   パスは敵のスートの内容の良い6枚以上・10点以上だけ。NT＝8〜10／11〜12／13〜15。スート：ノンジャンプ＝8点以下、ジャンプ＝インビ。
  //   メジャーのジャンプは枚数で使い分け（1♣-(X)-P-2♠＝ちょうど4枚の9〜11、3♠＝ちょうど5枚の8〜10、4♠＝6枚以上の6〜10）。
  //   GFはキュービッド。1m-(X)-Pのキュービッドはメジャー4-4ちょうどのインビも含む（ダブルした側は4枚メジャー、なければ2NT）
  const TOX = (() => {
    const T = s => JA_SUIT[s];
    function advance(h, Y, ok, cheapOf) {
      const v = h.adj, minorOpen = !isMaj(Y);
      const B = (call, why) => call && ok(call) ? { call, why } : null;
      const cue = cheapOf(Y);
      const jumpOf = (s, n) => { const c = cheapOf(s); return c ? (levelOf(c) + n) + s : null; };
      let r;
      const good = [...h.hand[Y]].filter(c => 'AKQJT'.includes(c)).length >= 3;
      if (h.len[Y] >= 6 && good && v >= 10) return { call: 'P', why: `${T(Y)}を内容の良い${h.len[Y]}枚持ち10点以上なので、ダブルをパスしてペナルティにする` };
      const Us = ['H', 'S'].filter(M => M !== Y);
      // 1m-(X)-P：メジャーちょうど4-4のインビはキュービッド
      if (minorOpen && h.len.H === 4 && h.len.S === 4 && v >= 9 && v < 12 && (r = B(cue, `メジャーちょうど4-4のインビテーション（${fmt(v)}点）なのでキュービッド（${callText(cue)}）。パートナーは4枚メジャーを示す`))) return r;
      const M = Us.filter(x => h.len[x] >= 4).sort((a, b) => h.len[b] - h.len[a] || (a === 'H' ? -1 : 1))[0];
      if (v >= 12 && M && (r = B(cue, `ゲームフォーシングの強さ（${fmt(v)}点）でメジャー4枚以上なのでキュービッド（${callText(cue)}）`))) return r;
      if (M) {
        const c = cheapOf(M), n = h.len[M];
        const roomy = c && levelOf(c) === 1; // ジャンプを枚数で使い分けられる
        if (roomy) {
          if (n >= 6 && v >= 6 && v < 11 && (r = B('4' + M, `${T(M)}6枚以上・6〜10点なので4${SYM[M]}`))) return r;
          if (n === 5 && v >= 8 && v < 12 && (r = B(jumpOf(M, 2), `${T(M)}ちょうど5枚・8〜10点なのでダブルジャンプの${callText(jumpOf(M, 2))}（3NTか4${SYM[M]}かを判断できる）`))) return r;
          if (n === 4 && v >= 9 && v < 12 && (r = B(jumpOf(M, 1), `${T(M)}ちょうど4枚・9〜11点なのでジャンプの${callText(jumpOf(M, 1))}`))) return r;
          if ((r = B(c, `${T(M)}${n}枚。8点以下（または枚数が足りない）なので1${SYM[M]}`))) return r;
        } else {
          if (n >= 6 && v >= 6 && v < 11 && (r = B('4' + M, `${T(M)}6枚以上・6〜10点なので4${SYM[M]}`))) return r;
          if (v >= 9 && v < 12 && jumpOf(M, 1) && levelOf(jumpOf(M, 1)) < 4 && (r = B(jumpOf(M, 1), `${T(M)}${n}枚・9〜11点なのでジャンプの${callText(jumpOf(M, 1))}（インビテーション）`))) return r;
          if (v >= 10 && v < 12 && n >= 5 && (r = B('4' + M, `${T(M)}${n}枚・10〜11点。ジャンプは4${SYM[M]}（ゲーム）になるので4${SYM[M]}`))) return r;
          if (v >= 9 && v < 12 && (r = B(c, `${T(M)}${n}枚。ジャンプすると4の代になるのでノンジャンプの${callText(c)}`))) return r;
          if (v < 9 && (r = B(c, `${T(M)}${n}枚・8点以下なのでノンジャンプの${callText(c)}`))) return r;
        }
      }
      // NT（ストッパーが必要・私の判断）
      if (h.stopper(Y)) {
        if (v >= 13 && v < 16 && (r = B('3N', `${T(Y)}のストッパーがあり13〜15点なので3NT`))) return r;
        if (v >= 11 && v < 13 && (r = B('2N', `${T(Y)}のストッパーがあり11〜12点なので2NT`))) return r;
        if (v >= 8 && v < 11 && (r = B(cheapOf('N'), `${T(Y)}のストッパーがあり8〜10点なので${callText(cheapOf('N'))}`))) return r;
      }
      if (v >= 12 && (r = B(cue, `ゲームフォーシングの強さ（${fmt(v)}点）なのでキュービッド（${callText(cue)}）`))) return r;
      // マイナーなど：ノンジャンプ＝8点以下、ジャンプ＝インビ
      const L = SUITS.filter(s => s !== Y).sort((a, b) => h.len[b] - h.len[a] || (isMaj(b) ? 1 : 0) - (isMaj(a) ? 1 : 0) || rankOf(cheapOf(a) || '7N') - rankOf(cheapOf(b) || '7N'))[0];
      if (v >= 9 && jumpOf(L, 1) && levelOf(jumpOf(L, 1)) < gameLevel(L) && !(!isMaj(L) && levelOf(jumpOf(L, 1)) >= 4) && (r = B(jumpOf(L, 1), `${T(L)}${h.len[L]}枚・9〜11点なのでジャンプの${callText(jumpOf(L, 1))}（インビテーション）`))) return r;
      return B(cheapOf(L), `${T(L)}${h.len[L]}枚。8点以下なのでノンジャンプの${callText(cheapOf(L))}（パートナーのダブルにはパスしない）`) || { call: 'P', why: 'ビッドできる代がないのでパス' };
    }
    // ビッド-ダブル-ビッドで回ってきた4番手：8点以上で4枚以上のスート（敵のスート以外）、なければNT。
    //   GFはキュービッド、ジャンプはインビ。1m-(X)-2m のダブル＝両メジャー4-4以上、1M-(X)-2M のダブル＝両マイナー4-4以上
    function advanceAfterBid(h, Y, R, ok, cheapOf) {
      const v = h.adj, rS = isBid(R) && R[1] !== 'N' ? R[1] : null, raised = rS === Y;
      const B = (call, why) => call && ok(call) ? { call, why } : null;
      const jumpOf = (s, n) => { const c = cheapOf(s); return c ? (levelOf(c) + n) + s : null; };
      const cue = cheapOf(Y);
      let r;
      if (v < 8) return { call: 'P', why: `敵がビッドしたので、8点未満（${fmt(v)}点）ならパス` };
      if (raised) {
        const pair = isMaj(Y) ? ['C', 'D'] : ['H', 'S'];
        if (h.len[pair[0]] >= 4 && h.len[pair[1]] >= 4 && (r = B('X', `敵のレイズに対して、${isMaj(Y) ? '両マイナー' : '両メジャー'}4-4以上なのでダブル`))) return r;
      }
      if (!isMaj(Y) && !raised && h.len.H === 4 && h.len.S === 4 && v >= 9 && v < 12 && (r = B(cue, `メジャーちょうど4-4のインビテーションなのでキュービッド（${callText(cue)}）`))) return r;
      if (v >= 12 && (r = B(cue, `ゲームフォーシングの強さ（${fmt(v)}点）なのでキュービッド（${callText(cue)}）`))) return r;
      const cands = SUITS.filter(s => s !== Y && s !== rS && h.len[s] >= 4).sort((a, b) => (isMaj(b) ? 1 : 0) - (isMaj(a) ? 1 : 0) || h.len[b] - h.len[a]);
      for (const s of cands) {
        const j = jumpOf(s, 1);
        if (v >= 9 && j && levelOf(j) <= 3 && (r = B(j, `${T(s)}${h.len[s]}枚・9〜11点なのでジャンプの${callText(j)}（インビテーション）`))) return r;
        if ((r = B(cheapOf(s), `8点以上で${T(s)}${h.len[s]}枚なので${callText(cheapOf(s))}`))) return r;
      }
      if (v >= 13 && (r = B('3N', `ビッドできる4枚スートがなく13〜15点なので3NT`))) return r;
      if (v >= 11 && (r = B('2N', `ビッドできる4枚スートがなく11〜12点なので2NT`))) return r;
      const nt = cheapOf('N');
      if (nt && levelOf(nt) <= 2 && (r = B(nt, `8点以上でビッドできる4枚スートがないので${callText(nt)}`))) return r;
      return { call: 'P', why: 'ビッドできる形がないのでパス' };
    }
    // ダブルした側：パートナーのキュービッドへの答え（4枚メジャー、なければ2NT）
    function doublerAfterCue(h, Y, ok, cheapOf) {
      const v = h.adj;
      const M = ['H', 'S'].filter(x => x !== Y && h.len[x] >= 4).sort((a, b) => h.len[b] - h.len[a] || (a === 'H' ? -1 : 1))[0];
      if (M && ok(cheapOf(M))) return { call: cheapOf(M), why: `パートナーのキュービッドに、4枚の${T(M)}を示す（${M === 'S' ? 'ハート4枚なし' : ''}）`.replace('（）', '') };
      if (ok('2N')) return { call: '2N', why: 'パートナーのキュービッドに、4枚メジャーがないので2NT' };
      const L = SUITS.filter(s => s !== Y).sort((a, b) => h.len[b] - h.len[a])[0];
      return { call: cheapOf(L), why: `4枚メジャーがないので${T(L)}を示す` };
    }
    // キュービッドした側の2回目
    function advancerAfterReply(h, Y, reply, ok, cheapOf) {
      const v = h.adj, inv44 = !isMaj(Y) && h.len.H === 4 && h.len.S === 4 && v < 12;
      const B = (call, why) => call && ok(call) ? { call, why } : null;
      if (isBid(reply) && isMaj(reply[1]) && h.len[reply[1]] >= 4) {
        const M = reply[1];
        if (inv44) return B('3' + M, `パートナーの${T(M)}4枚にフィット。メジャー4-4のインビテーションなので3${SYM[M]}（これ以外はGF）`) || B('4' + M, 'ゲーム');
        return B('4' + M, `パートナーの${T(M)}4枚にフィットし、ゲームフォーシングの強さなので4${SYM[M]}`) || { call: 'P', why: 'すでにゲーム以上なのでパス' };
      }
      if (inv44) return { call: 'P', why: 'パートナーに4枚メジャーがない。インビテーションの強さなのでパス' };
      return B('3N', 'ゲームフォーシングの強さなので3NT') || { call: 'P', why: 'すでにゲーム以上なのでパス' };
    }
    // ダブルした側のリビッド（パートナーがキュービッド以外）：基本はパス。インビには答える。
    //   動き直す＝ストロングテイクアウト（18点以上）：NT（ノンジャンプ18〜20、ジャンプ21以上）、レイズ（16〜18はノンジャンプ、19〜21はジャンプ。
    //   強さ＝点数＋シングルトンがあれば1：15点の4441・16点の4432が下限）、ニュースート（ノンジャンプ＝5枚ちょうど18〜20、ワンジャンプ＝5枚20〜21か6枚20まで）、
    //   それを超える2♣オープン級はキュービッド
    function doublerRebid(h, Y, adv, jumpN, ok, cheapOf) {
      const v = h.adj;
      const B = (call, why) => call && ok(call) ? { call, why } : null;
      const P = why => ({ call: 'P', why });
      const jumpOf = (s, n) => { const c = cheapOf(s); return c ? (levelOf(c) + n) + s : null; };
      const cue = cheapOf(Y);
      if (adv === 'P') return P('パートナーはペナルティのパス');
      const as = adv[1], al = levelOf(adv);
      let r;
      // パートナーのインビテーションに答える
      if (as === 'N') {
        if (adv === '3N') return P('パートナーがゲームを決めたのでパス');
        if (adv === '2N') return v >= 14 ? B('3N', '2NT（11〜12点）の招待を受けて3NT') || P('そのビッドが言えない（代が高すぎる）のでパス') : P('2NT（11〜12点）の招待を断ってパス');
        if (v >= 16.5 && (r = B('3N', `パートナーの1NT（8〜10点）に対して強い（${fmt(v)}点）ので3NT`))) return r;
        if (v >= 15 && (r = B('2N', 'パートナーの1NT（8〜10点）に対して招待'))) return r;
        return P('パートナーの1NTでよいのでパス');
      }
      if (al >= gameLevel(as)) return P('パートナーがゲームを決めたのでパス');
      if (jumpN >= 1) {
        const sup = h.len[as];
        if (isMaj(as)) {
          if ((sup >= 4 || (jumpN >= 2 && sup >= 3)) && v >= 14) return B('4' + as, `パートナーの${T(as)}のジャンプ（インビ）に、${sup}枚のサポートと14点以上で4${SYM[as]}`) || P('そのビッドが言えない（代が高すぎる）のでパス');
          if (sup < 3 && v >= 15 && h.stopper(Y)) return B('3N', `パートナーの招待に、${T(as)}のサポートはないがストッパーがあり15点以上なので3NT`) || P('そのビッドが言えない（代が高すぎる）のでパス');
          return P(`パートナーの${T(as)}のジャンプ（インビ）を断ってパス`);
        }
        if (v >= 15 && h.stopper(Y) && (r = B('3N', `パートナーのマイナーのジャンプ（インビ）に、ストッパーがあり15点以上なので3NT`))) return r;
        return P('パートナーの招待を断ってパス');
      }
      // ノンジャンプの応答（0〜8点）：ストロングテイクアウトのときだけ動き直す
      const sc = v + (SUITS.some(x => h.len[x] === 1) ? 1 : 0);
      const stop = h.stopper(Y);
      if (h.len[as] >= 4 && sc >= 16 && sc < 22) {
        if (sc >= 19 && (r = B(jumpOf(as, 1), `パートナーの${T(as)}に4枚のサポートがあり、ストロングテイクアウト（${fmt(v)}点）なのでジャンプレイズ`))) return r;
        if ((r = B(cheapOf(as), `パートナーの${T(as)}に4枚のサポートがあり、16〜18点くらい（${fmt(v)}点）なのでレイズ`))) return r;
      }
      if (sc >= 22 && v >= 20 && (r = B(cue, `2♣オープン級の強い手（${fmt(v)}点）なのでキュービッド（${callText(cue)}）`))) return r;
      if (h.balanced && stop && v >= 18) {
        if (v >= 21 && (r = B(jumpOf('N', 1), `ストロングテイクアウトのバランスハンド21点以上なのでジャンプのNT`))) return r;
        if (v < 21 && (r = B(cheapOf('N'), `ストロングテイクアウトのバランスハンド18〜20点で${T(Y)}のストッパーがあるので、ノンジャンプのNT`))) return r;
      }
      const Z = SUITS.filter(x => x !== Y && x !== as && h.len[x] >= 5).sort((a, b) => h.len[b] - h.len[a])[0];
      if (Z) {
        const n = h.len[Z];
        if (((n === 5 && v >= 20 && v < 22) || (n >= 6 && v >= 18 && v < 21)) && (r = B(jumpOf(Z, 1), `${T(Z)}${n}枚の強い手（${fmt(v)}点）なのでワンジャンプの${callText(jumpOf(Z, 1))}`))) return r;
        if (n === 5 && v >= 18 && v < 20 && (r = B(cheapOf(Z), `${T(Z)}ちょうど5枚で18〜20点なので、ノンジャンプの${callText(cheapOf(Z))}`))) return r;
      }
      if (v >= 21 && (r = B(cue, `2♣オープン級の強い手（${fmt(v)}点）なのでキュービッド（${callText(cue)}）`))) return r;
      return P('ダブルした側は基本的にずっとパス（ストロングテイクアウトではない）');
    }
    // ダブルした側：パートナーの3M（メジャー4-4のインビ）への答え
    function doublerAfterInvite(h, M) {
      return h.adj >= 14.5 ? { call: '4' + M, why: `パートナーのインビテーション（メジャー4-4・${T(M)}フィット）を受けて4${SYM[M]}` } : { call: 'P', why: 'パートナーのインビテーションを断ってパス' };
    }
    return { advance, doublerAfterCue, advancerAfterReply, doublerAfterInvite, doublerRebid, advanceAfterBid };
  })();

  // ===== バランシング（パス-パスで回ってきた席）：システムは同じで、下限が下がる =====
  //   敵のオープン-P-P：1NT＝12〜14、1の代のオーバーコール＝6〜7点くらいから、2の代は変えない、ウィーク（ジャンプ）はしない。
  //   ダブルは借りたKの分（3点）だけ下限を下げる
  const BAL = (() => {
    const T = s => JA_SUIT[s];
    function afterOpen(hand, Y, ok, cheapOf) {
      const h = evaluate(hand), a = h.adjNoLen, OC = api.overcall;
      const B = (call, why) => call && ok(call) ? { call, why } : null;
      let r;
      const x = hand[Y];
      const stop = h.stopper(Y) || (x.includes('Q') && x.length >= 2) || (x.includes('J') && x.length >= 3);
      if (ntShape(h, { pos: 0 }) && a >= 12 && a < 15 && stop && (r = B('1N', `バランシング：1NTは12〜14点（${fmt(a)}点）で、${T(Y)}のストッパーがあるので1NT`))) return r;
      if (OC && OC.doubleShape(hand, '1' + Y)) {
        const pd = OC.doubleProb(a + 3, h.len[Y], OC.oppHonors(hand, '1' + Y));
        if (pd >= 0.5 && (r = B('X', `バランシング：ダブルの形で、借りたKの分（3点）を足すとダブルする強さ（${fmt(a)}点）なのでダブル`))) return r;
      }
      // スートのオーバーコール（ノンジャンプのみ）
      const cands = SUITS.filter(s => s !== Y && h.len[s] >= 5).sort((p, q) => h.len[q] - h.len[p] || (isMaj(q) ? 1 : 0) - (isMaj(p) ? 1 : 0));
      for (const s of cands) {
        const c = cheapOf(s);
        if (!c) continue;
        if (levelOf(c) === 1 && a >= 6 && a < 17.5 && (r = B(c, `バランシング：${T(s)}${h.len[s]}枚。1の代のオーバーコールは6〜7点くらいから（${fmt(a)}点）なので${callText(c)}`))) return r;
        if (levelOf(c) === 2 && OC) {
          const d = OC.decide(hand, '1' + Y);
          if (d && d.call === c && (r = B(c, `バランシング：2の代のオーバーコールはふだんと同じ基準で${callText(c)}（${d.why}）`))) return r;
          // ふだんならウィーク（ジャンプ）の手：バランシングではジャンプせず、8点以上なら一番安い代で
          if (d && d.cand && d.cand.type === 'weak' && d.call !== 'P' && a >= 8 && (r = B(c, `バランシング：ウィークオーバーコールはしないので、${T(s)}${h.len[s]}枚を一番安い${callText(c)}で`))) return r;
        }
      }
      if (a >= 15 && (r = B('X', `バランシング：強い手（${fmt(a)}点）なので、まずダブル`))) return r;
      return { call: 'P', why: 'バランシングの席だが、ビッドできる形・強さがないのでパス' };
    }
    // 2の代以下でパス-パスで流れてきたコントラクト（敵のビッド）に積極的に競り合う
    function protect(hand, Y, ok, cheapOf, oursBid, oppShown = []) {
      const h = evaluate(hand), v = h.adj;
      const B = (call, why) => call && ok(call) ? { call, why } : null;
      let r;
      // アンビッドのメジャー：敵が人工的なビッド（マルチランディーの2♣など）で示したスートも敵のスートとして除く
      const uOk = ['H', 'S'].filter(M => M !== Y && !oursBid.includes(M) && !oppShown.includes(M)).every(M => h.len[M] >= 3);
      const long = SUITS.filter(s => s !== Y && !oppShown.includes(s) && h.len[s] >= 5).sort((p, q) => h.len[q] - h.len[p] || (isMaj(q) ? 1 : 0) - (isMaj(p) ? 1 : 0))[0];
      if (long && h.len[long] >= 6 && v >= 7) { const c = cheapOf(long); if (c && levelOf(c) <= 3 && (r = B(c, `2の代以下で流れてきたので競り合う：${T(long)}${h.len[long]}枚で${callText(c)}`))) return r; }
      if (h.len[Y] <= 2 && uOk && v >= 9 && (r = B('X', `2の代以下で流れてきたので競り合う：${T(Y)}が${h.len[Y]}枚で9点以上（${fmt(v)}点）なのでダブル`))) return r;
      if (long && v >= 8) { const c = cheapOf(long); if (c && levelOf(c) <= 2 && (r = B(c, `2の代以下で流れてきたので競り合う：${T(long)}5枚で${callText(c)}`))) return r; }
      return null;
    }
    return { afterOpen, protect };
  })();

  // ===== 自分たちの1NTオープンに敵が介入した後（ユース2011 寺本直志「1NTオーバーコールに対して」「ARTオーバーコールに対して」） =====
  //   2の代のナチュラル（として扱う介入）：レーベンソール、X＝テイクアウト、キュービッド＝ストッパーのないステイマン、
  //     2NT→3♣→キュービッド＝ストッパーのあるステイマン、すぐの3NT＝ストッパーなし、2NT→3NT＝ストッパーあり（FADS）
  //   2♣＝両メジャー：X＝ペナルティ狙い、2♦＝ナチュラル、2♥＝両マイナーのインビ、2♠＝両マイナーのGF、2NT＝レーベンソール、
  //     3m＝GF、3M＝スプリンター（マイナー5-5）、3NT＝to play、4♦・4♥＝テキサス
  //   3の代：X＝ステイマンの代わり、3NT＝パワー、3の代のスート＝5枚以上GF
  //   敵の介入の意味はこちらのマルチランディーと同じとする：2♦（どちらかのメジャー）はナチュラルの2♦と同じに扱い、
  //   2♥・2♠（メジャーとマイナー）はそのメジャーの1スーターと同じに扱い、2NT（両マイナー）はX＝ペナルティ狙い（私の判断）
  const NTI = (() => {
    const T = s => JA_SUIT[s];
    const honors = (h, s) => (h.hand[s].match(/[AKQJT]/g) || []).length;
    const goodStack = (h, s) => h.len[s] >= 4 && honors(h, s) >= 2 && h.top3(s) >= 1;
    const higher = (a, b) => STRAINS.indexOf(a) > STRAINS.indexOf(b);
    function kindOf(oc) {
      if (oc === '2C') return { k: 'bm', O: null };
      if (oc === '2D') return { k: 'nat', O: 'D', multi: true };
      if (oc === '2H' || oc === '2S') return { k: 'nat', O: oc[1] };
      if (oc === '2N') return { k: 'mn', O: null };
      if (/^3[CDHS]$/.test(oc)) return { k: 'nat3', O: oc[1] };
      return null;
    }
    function pick(h, A, oc, ok, cheapOf) {
      const K = kindOf(oc);
      if (!K) return null;
      // 強さはHCPを中心に（長さの補正は1.5点まで割り引く）
      const O = K.O, L = h.len, raw = h.rawHcp, v = Math.max(raw, h.adj - 1.5), n = A.length;
      const B = (call, why) => call && ok(call) ? { call, why } : null;
      const P = why => ({ call: 'P', why });
      const majs = ['S', 'H'].filter(s => s !== O);
      const stopO = O ? (K.multi || h.stopper(O)) : false;
      const cue = O ? (levelOf(oc) + 1) + O : null;
      const longer = arr => arr.slice().sort((a, b) => L[b] - L[a] || STRAINS.indexOf(b) - STRAINS.indexOf(a))[0];
      const M4 = majs.filter(s => L[s] >= 4);
      const stopBM = h.stopper('H') && h.stopper('S');
      let r;
      // ステイマン（キュービッド）への答えの後のレスポンダー
      const afterAns = ans => {
        if (!isBid(ans)) return null;
        const s = ans[1];
        if (s === 'N') return P('パートナーの3NTでパス');
        if (isMaj(s) && L[s] >= 4) return levelOf(ans) <= 3 ? B('4' + s, `パートナーの${T(s)}4枚にフィットしたので4${SYM[s]}`) : P(`パートナーの${T(s)}にフィットしたのでパス`);
        if (isMaj(s)) {
          const o = majs.find(x => x !== s && L[x] >= 4);
          if (o && (r = B(cheapOf(o) && levelOf(cheapOf(o)) === 3 ? cheapOf(o) : null, `パートナーは${T(s)}4枚。こちらは${T(o)}4枚なので${callText(cheapOf(o))}`))) return r;
          return B('3N', `${T(s)}のフィットがないので3NT`) || P('パス');
        }
        // オープナーの4m（ストッパーも4枚のメジャーもない）
        if (L[s] >= 3 && v >= 12 && (r = B('5' + s, `パートナーの${T(s)}に${L[s]}枚、余裕がある（${fmt(v)}点）ので5${SYM[s]}`))) return r;
        return P(`パートナーの${callText(ans)}でパス`);
      };
      // ---------- レスポンダーの1回目 ----------
      if (n === 0) {
        if (K.multi) {
          // 2♦（どちらかのメジャー）：♦は敵のスートではない。3♦＝ナチュラルGF、ステイマンする手（4枚のメジャー）はダブル
          const M6 = majs.find(s => L[s] >= 6);
          if (M6 && v >= 10 && (r = B(M6 === 'H' ? '4D' : '4H', `${T(M6)}${L[M6]}枚でゲームの強さ（${fmt(v)}点）なのでテキサス（4${SYM[M6]}へのトランスファー）`))) return r;
          const M5 = longer(majs.filter(s => L[s] >= 5));
          if (v >= 10 && M5 && (r = B('3' + M5, `${T(M5)}${L[M5]}枚でゲームの強さ（${fmt(v)}点）なので3${SYM[M5]}（5枚以上・ゲームフォーシング）`))) return r;
          if (v >= 8 && v < 10 && M5 && (r = B('2N', `${T(M5)}${L[M5]}枚でインビテーションの強さなので2NT（レーベンソール）。3♣の後に3${SYM[M5]}（インビテーション）`))) return r;
          if (v >= 8 && M4.length && (r = B('X', `4枚のメジャー（${M4.map(T).join('・')}）があり、インビテーション以上なのでダブル（ステイマンの代わり）`))) return r;
          if (v >= 10) {
            const m5 = longer(['C', 'D'].filter(s => L[s] >= 5));
            if (m5 && (r = B('3' + m5, `${T(m5)}${L[m5]}枚でゲームの強さなので3${SYM[m5]}（ナチュラル・ゲームフォーシング）`))) return r;
            if (r = B('3N', `ゲームの強さで4枚のメジャーがないので3NT`)) return r;
          }
          if (v >= 8) {
            if (M5 && (r = B('2N', `${T(M5)}${L[M5]}枚でインビテーションの強さなので2NT（レーベンソール）。3♣の後に3${SYM[M5]}（インビテーション）`))) return r;
            const m6 = longer(['C', 'D'].filter(s => L[s] >= 6));
            if (m6 && (r = B('2N', `${T(m6)}${L[m6]}枚があるので2NT（レーベンソール）。3♣の後に${m6 === 'C' ? 'パス' : '3♦'}`))) return r;
            if (r = B('X', `インビテーション以上の強さ（${fmt(v)}点）があるのでダブル`)) return r;
          }
          if (M5 && v >= 3 && (r = B('2' + M5, `${T(M5)}${L[M5]}枚なので2${SYM[M5]}（5枚以上・競り合い）`))) return r;
          const m6 = longer(['C', 'D'].filter(s => L[s] >= 6));
          if (m6 && v >= 3 && (r = B('2N', `${T(m6)}${L[m6]}枚の弱い手なので2NT（レーベンソール）。3♣の後に${m6 === 'C' ? 'パス' : '3♦'}でサインオフ`))) return r;
          return P('競り合いで言えるスート・強さがないのでパス');
        }
        if (K.k === 'nat') {
          const M6 = majs.find(s => L[s] >= 6);
          if (M6 && v >= 10 && (r = B(M6 === 'H' ? '4D' : '4H', `${T(M6)}${L[M6]}枚でゲームの強さ（${fmt(v)}点）なのでテキサス（4${SYM[M6]}へのトランスファー）`))) return r;
          if (!K.multi && goodStack(h, O) && !M4.length && v >= 8 && v < 12) return P(`敵の${T(O)}に良い${L[O]}枚があるので、パスしてオープナーのテイクアウト・ダブルを待つ（ペナルティにしたい）`);
          // テイクアウト・ダブルの形（敵のスートが1枚以下、ほかの3スートが3枚以上）は、ゲームの強さでもダブルから
          if (v >= 8 && L[O] <= 1 && SUITS.every(s => s === O || L[s] >= 3) && (r = B('X', `${T(O)}が${L[O]}枚で、ほかのスートがそろっている（テイクアウト・ダブルの形）。${v >= 10 ? 'ゲームの強さ' : 'インビテーション以上'}（${fmt(v)}点）なのでダブル`))) return r;
          if (v >= 10) {
            const M5 = longer(majs.filter(s => L[s] >= 5));
            if (M5 && (r = B('3' + M5, `${T(M5)}${L[M5]}枚でゲームの強さ（${fmt(v)}点）なので3${SYM[M5]}（5枚以上・ゲームフォーシング）`))) return r;
            if (M4.length) {
              if (stopO && (r = B('2N', `4枚のメジャー（${M4.map(T).join('・')}）と${T(O)}のストッパーがあり、ゲームの強さなので2NT（レーベンソール）。3♣の後にキュービッド（ストッパーのあるステイマン）`))) return r;
              if (r = B(cue, `4枚のメジャーがあり${T(O)}のストッパーがない、ゲームの強さなので${callText(cue)}（キュービッド＝ストッパーのないステイマン）`)) return r;
            }
            const m5 = longer(['C', 'D'].filter(s => s !== O && L[s] >= 5));
            if (m5 && !stopO && (r = B('3' + m5, `${T(O)}のストッパーがなく${T(m5)}${L[m5]}枚があるので3${SYM[m5]}（5枚以上・ゲームフォーシング）`))) return r;
            if (stopO && (r = B('2N', `4枚のメジャーがなく${T(O)}のストッパーがある、ゲームの強さなので2NT（レーベンソール）。3♣の後に3NT`))) return r;
            if (r = B('3N', `4枚のメジャーも${T(O)}のストッパーもない、ゲームの強さなので3NT（すぐの3NT＝ストッパーなし）`)) return r;
          }
          if (v >= 8) {
            const hi = longer(SUITS.filter(s => s !== O && higher(s, O) && L[s] >= 5));
            if (hi && (r = B('2N', `${T(hi)}${L[hi]}枚でインビテーションの強さ（${fmt(v)}点）なので2NT（レーベンソール）。3♣の後に3${SYM[hi]}（インビテーション）`))) return r;
            // 6枚以上の低いスート（敵のスートより下）はダブルにせず、レーベンソールからそのスートを言う
            const lo6 = longer(SUITS.filter(s => s !== O && !higher(s, O) && L[s] >= 6));
            if (lo6 && (r = B('2N', `${T(lo6)}${L[lo6]}枚があるので、ダブルではなく2NT（レーベンソール）。3♣の後に${lo6 === 'C' ? 'パス' : '3' + SYM[lo6]}`))) return r;
            if (r = B('X', `インビテーション以上の強さ（${fmt(v)}点）があるのでダブル（テイクアウト。競り合い以上の強さ）`)) return r;
          }
          const L2 = longer(SUITS.filter(s => s !== O && higher(s, O) && L[s] >= 5));
          if (L2 && v >= 3 && (r = B('2' + L2, `${T(L2)}${L[L2]}枚なので2${SYM[L2]}（5枚以上・競り合い）`))) return r;
          const lo = longer(SUITS.filter(s => s !== O && !higher(s, O) && L[s] >= 6));
          if (lo && v >= 3 && (r = B('2N', `${T(lo)}${L[lo]}枚の弱い手なので2NT（レーベンソール）。3♣の後に${lo === 'C' ? 'パス' : '3' + SYM[lo]}でサインオフ`))) return r;
          if (v >= 6 && L[O] <= 2 && SUITS.every(s => s === O || L[s] >= 3) && (r = B('X', `${T(O)}が短く、ほかのスートがそろっているので競り合いのダブル（テイクアウト）`))) return r;
          return P('競り合いで言えるスート・強さがないのでパス');
        }
        if (K.k === 'bm') {
          const M6 = ['S', 'H'].find(s => L[s] >= 6);
          if (M6 && v >= 10 && (r = B(M6 === 'H' ? '4D' : '4H', `${T(M6)}${L[M6]}枚でゲームの強さ。敵が4枚以上持っていることを承知で4${SYM[M6]}をプレイするのでテキサス`))) return r;
          const st1 = (h.stopper('H') && L.S >= 3) || (h.stopper('S') && L.H >= 3);
          const mm = L.C >= 4 && L.D >= 4;
          if (v >= 10) {
            if (L.C >= 5 && L.D >= 5) { const sh = L.H <= L.S ? 'H' : 'S'; if (L[sh] <= 1 && (r = B('3' + sh, `マイナー5-5以上でゲームの強さ、${T(sh)}が${L[sh]}枚なので3${SYM[sh]}（スプリンター）`))) return r; }
            if ((stopBM || st1) && (r = B('3N', `両メジャーにストッパー（または片方にストッパーともう片方に3枚）があり、ゲームの強さなので3NT`))) return r;
            const m5 = longer(['C', 'D'].filter(s => L[s] >= 5));
            if (m5 && (r = B('3' + m5, `${T(m5)}${L[m5]}枚でゲームの強さなので3${SYM[m5]}（ナチュラル・ゲームフォーシング）`))) return r;
            if (mm && (r = B('2S', `マイナー4-4以上でゲームの強さなので2♠（両マイナー・ゲームフォーシング）`))) return r;
            if (r = B('X', `ゲームの強さ（${fmt(v)}点）があるのでダブル（ペナルティ狙い。この後のダブルはペナルティ）`)) return r;
          }
          if (v >= 8) {
            if (mm && (r = B('2H', `マイナー4-4以上でインビテーションの強さなので2♥（両マイナー・インビテーション）`))) return r;
            if (r = B('X', `8点以上（${fmt(v)}点）あるのでダブル（ペナルティ狙い。この後のダブルはペナルティ）`)) return r;
          }
          if (L.D >= 5 && v >= 3 && (r = B('2D', `♦${L.D}枚なので2♦（ナチュラル・競り合い）`))) return r;
          if (L.C >= 6 && v >= 3 && (r = B('2N', `♣${L.C}枚の弱い手なので2NT（レーベンソール）。3♣の後にパス`))) return r;
          return P('競り合いで言えるスート・強さがないのでパス');
        }
        if (K.k === 'mn') {
          // 2NT（両マイナー）：2NTオープンの後と同じ。3♣＝ステイマン、3♦・3♥＝トランスファー、3♠は使わない、3NT＝to play
          const M5 = longer(['S', 'H'].filter(s => L[s] >= 5));
          if (M5 && (v >= 3 || L[M5] >= 6) && (r = B(M5 === 'H' ? '3D' : '3H', `${T(M5)}${L[M5]}枚なので${M5 === 'H' ? '3♦' : '3♥'}（${T(M5)}へのトランスファー）`))) return r;
          if (v >= 10 && ['S', 'H'].some(s => L[s] >= 4) && (r = B('3C', `4枚のメジャーがあり、ゲームの強さなので3♣（ステイマン）`))) return r;
          if (v >= 10 && (r = B('3N', `ゲームの強さなので3NT（to play）`))) return r;
          if (v >= 8 && (r = B('X', `8点以上（${fmt(v)}点）あるのでダブル（ペナルティ狙い）`))) return r;
          return P('競り合いで言えるスート・強さがないのでパス');
        }
        // 3の代の介入
        if (goodStack(h, O) && v >= 8 && !M4.length) return P(`敵の${T(O)}に良い${L[O]}枚があるので、パスしてオープナーのダブルを待つ`);
        if (v >= 9) {
          const M5 = longer(majs.filter(s => L[s] >= 5));
          if (M5 && v >= 10) {
            const c = ok('3' + M5) ? '3' + M5 : L[M5] >= 6 ? '4' + M5 : null;
            if (r = B(c, `${T(M5)}${L[M5]}枚でゲームの強さなので${c && callText(c)}`)) return r;
          }
          if (M4.length && (r = B('X', `4枚のメジャー（${M4.map(T).join('・')}）があり、ゲームの見込みがあるのでダブル（ステイマンの代わり）`))) return r;
          const m5 = longer(['C', 'D'].filter(s => s !== O && L[s] >= 5));
          if (m5 && !stopO && v >= 10 && (r = B('3' + m5, `${T(m5)}${L[m5]}枚でゲームの強さなので3${SYM[m5]}（5枚以上・ゲームフォーシング）`))) return r;
          if (r = B('3N', `ゲームの見込みがあるので3NT（ストッパーは約束しない）`)) return r;
        }
        return P('3の代で競る形・強さがないのでパス');
      }
      // ---------- オープナーの2回目 ----------
      if (n === 2) {
        const R = A[0], opp = A[1];
        if (opp !== 'P') {
          if ((K.k === 'bm' || K.k === 'mn') && R === 'X' && isBid(opp) && opp[1] !== 'N') {
            const s = opp[1];
            if ((L[s] >= 4 || (L[s] >= 3 && honors(h, s) >= 2)) && (r = B('X', `パートナーのダブルの後のダブルはペナルティ：${T(s)}に${L[s]}枚あるのでダブル`))) return r;
            return P(`${T(s)}をダブルするほど持っていないのでパス（パートナーに任せる）`);
          }
          if (R === '2N' && K.k !== 'mn') return P('レーベンソールの2NTの後に敵が競ったのでパス（パートナーに任せる）');
          return null;
        }
        if (R === 'P') {
          if (K.k === 'nat' && !K.multi && L[O] <= 2 && SUITS.every(s => s === O || L[s] >= 3) && (O !== 'S' || raw >= 16 || L[O] <= 1) && (r = B('X', `${T(O)}が${L[O]}枚なので、パートナーのペナルティを期待してテイクアウト・ダブル`))) return r;
          if (K.k === 'nat3' && L[O] <= 2 && SUITS.every(s => s === O || L[s] >= 3) && (!isMaj(O) || raw >= 16) && (r = B('X', `${T(O)}が${L[O]}枚なので、パートナーのペナルティを期待してテイクアウト・ダブル`))) return r;
          return P('パートナーはパス。動く理由がないのでパス');
        }
        if (R === '2N' && K.k !== 'mn') return B('3C', 'パートナーの2NTはレーベンソール（3♣へのリレー）なので3♣');
        if ((R === '4D' || R === '4H') && K.k !== 'mn') { const t = R === '4D' ? '4H' : '4S'; return B(t, `パートナーの${callText(R)}はテキサスなので${callText(t)}`); }
        if (R === 'X') {
          if (K.k === 'bm' || K.k === 'mn') return P('パートナーのダブル（ペナルティ狙い）なのでパス');
          if (K.k === 'nat3') {
            const m = longer(M4);
            if (m && (r = B(cheapOf(m), `パートナーのダブル（ステイマンの代わり）に${T(m)}4枚を示す`))) return r;
            if (goodStack(h, O)) return P(`パートナーのダブルに、${T(O)}に良い${L[O]}枚があるのでパス（ペナルティ）`);
            return B('3N', 'パートナーのダブル（ステイマンの代わり）に4枚のメジャーがないので3NT') || P('パス');
          }
          if (!K.multi && goodStack(h, O)) return P(`パートナーのテイクアウト・ダブルに、${T(O)}に良い${L[O]}枚があるのでパス（ペナルティ）`);
          const m = longer(M4);
          if (m && (r = B(cheapOf(m), `パートナーのテイクアウト・ダブルに${T(m)}4枚を示す`))) return r;
          if (stopO && (r = B(cheapOf('N'), `パートナーのテイクアウト・ダブルに、${T(O)}のストッパーがあるので${callText(cheapOf('N'))}`))) return r;
          const o = longer(SUITS.filter(s => s !== O));
          return B(cheapOf(o), `パートナーのテイクアウト・ダブルに一番長い${T(o)}`);
        }
        if (O && R === cue && K.k === 'nat' && !K.multi) {
          const m = longer(M4);
          if (m && (r = B(cheapOf(m), `パートナーのキュービッド（ストッパーのないステイマン）に${T(m)}4枚を示す`))) return r;
          if (stopO && (r = B('3N', `4枚のメジャーはないが${T(O)}のストッパーがあるので3NT`))) return r;
          const mi = longer(['C', 'D'].filter(s => s !== O));
          return B('4' + mi, `4枚のメジャーも${T(O)}のストッパーもないので4${SYM[mi]}`) || B('3N', '3NT');
        }
        if (R === '3N') {
          if (K.k === 'nat' && !stopO) {
            const mi = longer(['C', 'D'].filter(s => s !== O && L[s] >= 4));
            if (mi && !(L[O] >= 3 && /[QJ]/.test(h.hand[O])) && (r = B('4' + mi, `パートナーの3NTはストッパーなし。こちらも${T(O)}を止めていないので4${SYM[mi]}`))) return r;
          }
          return P('パートナーの3NTでパス');
        }
        if (K.k === 'bm') {
          const mi = longer(['C', 'D']);
          if (R === '2H') {
            if (raw >= 16 && stopBM && (r = B('3N', '両マイナーのインビテーションに、最大で両メジャーを止めているので3NT'))) return r;
            return B(cheapOf(mi), `両マイナーのインビテーションに、長い方の${T(mi)}を選ぶ`);
          }
          if (R === '2S') {
            if (stopBM && (r = B('3N', '両マイナーのゲームフォーシングに、両メジャーを止めているので3NT'))) return r;
            return B('4' + mi, `両マイナーのゲームフォーシングに、メジャーを止めていないので4${SYM[mi]}`);
          }
          if (R === '3H' || R === '3S') {
            if (stopBM && (r = B('3N', `パートナーのスプリンターに、両メジャーを止めているので3NT`))) return r;
            return B('5' + mi, `パートナーはマイナー5-5のスプリンター。長い方の${T(mi)}で5${SYM[mi]}`);
          }
          if (R === '3C' || R === '3D') {
            if (stopBM && (r = B('3N', '両メジャーを止めているので3NT'))) return r;
            return L[R[1]] >= 3 ? B('4' + R[1], `パートナーの${T(R[1])}（ゲームフォーシング）に${L[R[1]]}枚あるので4${SYM[R[1]]}`) : B('3N', '3NT');
          }
          if (R === '2D') return P('パートナーの2♦は競り合いなのでパス');
          return null;
        }
        if (K.k === 'mn') {
          if (R === '3C') {
            const m = L.H >= 4 ? 'H' : L.S >= 4 ? 'S' : null;
            return m ? B('3' + m, `パートナーのステイマンに${T(m)}4枚を示す`) : B('3D', 'パートナーのステイマンに、4枚のメジャーがないので3♦');
          }
          if (R === '3D' || R === '3H') { const t = R === '3D' ? '3H' : '3S'; return B(t, `パートナーの${callText(R)}はトランスファーなので${callText(t)}`); }
          return R === '3N' || /^4[HS]$/.test(R) ? P('パートナーのビッドでパス') : null;
        }
        if (isBid(R) && (R[1] !== O || K.multi) && R[1] !== 'N') {
          const s = R[1];
          if (levelOf(R) === 2) return P(`パートナーの${callText(R)}は競り合い（5枚以上）なのでパス`);
          if (levelOf(R) === 3) {
            if (isMaj(s) && L[s] >= 3 && (r = B('4' + s, `パートナーの${T(s)}（5枚以上・ゲームフォーシング）に${L[s]}枚あるので4${SYM[s]}`))) return r;
            if (stopO && (r = B('3N', `${T(O)}のストッパーがあるので3NT`))) return r;
            if (!isMaj(s) && L[s] >= 3 && (r = B('4' + s, `${T(O)}のストッパーがなく、パートナーの${T(s)}に${L[s]}枚あるので4${SYM[s]}`))) return r;
            return B('3N', '3NT');
          }
        }
        return null;
      }
      // ---------- レスポンダーの2回目 ----------
      if (n === 4) {
        const R = A[0];
        if (A[1] !== 'P' || A[3] !== 'P') {
          if ((K.k === 'bm' || K.k === 'mn') && R === 'X' && isBid(A[1]) && A[2] === 'P' && A[3] === 'P' && A[1][1] !== 'N') {
            const s = A[1][1];
            if (L[s] >= 3 && honors(h, s) >= 1 && (r = B('X', `ダブルの後のダブルはペナルティ：${T(s)}に${L[s]}枚あるのでダブル`))) return r;
            const mi = longer(['C', 'D'].filter(x => L[x] >= 5));
            if (mi && (r = B(cheapOf(mi), `${T(mi)}${L[mi]}枚なので${callText(cheapOf(mi))}`))) return r;
            if (v >= 10 && h.stopper(s) && (r = B(cheapOf('N'), `${T(s)}のストッパーがあるので${callText(cheapOf('N'))}`))) return r;
            return P('パス');
          }
          if ((K.k === 'bm' || K.k === 'mn') && R === 'X' && A[2] === 'X' && A[3] === 'P') return P('パートナーのペナルティ・ダブルなのでパス');
          return null;
        }
        const ans = A[2];
        if (R === 'P' && ans === 'X') {
          if (O && L[O] >= 4) return P(`パートナーのテイクアウト・ダブルに、${T(O)}が${L[O]}枚あるのでパス（ペナルティ）`);
          const m = longer(M4) || longer(SUITS.filter(s => s !== O && L[s] >= 5)) || longer(SUITS.filter(s => s !== O));
          return B(cheapOf(m), `パートナーのテイクアウト・ダブルに${T(m)}`);
        }
        if (K.k === 'mn' && R === '3C') return ans === '3D' ? B('3N', 'パートナーは4枚のメジャーなし。3NT') : afterAns(ans);
        if (K.k === 'mn' && ((R === '3D' && ans === '3H') || (R === '3H' && ans === '3S'))) {
          const M = ans[1];
          if (L[M] >= 6 && v >= 8 && (r = B('4' + M, `${T(M)}${L[M]}枚で、ゲームの見込みがあるので4${SYM[M]}`))) return r;
          if (v >= 10 && (r = B('3N', `${T(M)}5枚でゲームの強さなので3NT（パートナーが選ぶ）`))) return r;
          return P(`${T(M)}でサインオフ`);
        }
        if (R === '2N' && ans === '3C' && K.multi) {
          const M5 = longer(majs.filter(x => L[x] >= 5));
          if (v >= 8 && v < 10 && M5 && (r = B('3' + M5, `${T(M5)}${L[M5]}枚のインビテーション（ノンフォーシング）`))) return r;
          if (L.C >= 6 && L.C >= L.D && v < 10) return P('♣の長い手なので3♣でパス');
          if (L.D >= 6 && v < 10 && (r = B('3D', `♦${L.D}枚でサインオフ`))) return r;
          return v >= 10 ? B('3N', '3NT') : P('サインオフ');
        }
        if (R === '2N' && ans === '3C' && K.k === 'nat') {
          if (v < 8) {
            if (L.C >= 6) return P('♣の長い弱い手なので3♣でパス（サインオフ）');
            const lo = longer(SUITS.filter(s => s !== O && s !== 'C' && !higher(s, O) && L[s] >= 6));
            if (lo && (r = B('3' + lo, `${T(lo)}${L[lo]}枚でサインオフ`))) return r;
            return P('サインオフ');
          }
          if (v < 10) {
            const hi = longer(SUITS.filter(s => s !== O && higher(s, O) && L[s] >= 5));
            if (hi && (r = B('3' + hi, `${T(hi)}${L[hi]}枚のインビテーション（ノンフォーシング）`))) return r;
            const lo6 = longer(SUITS.filter(s => s !== O && !higher(s, O) && L[s] >= 6));
            if (lo6 === 'C') return P('♣の長い手なので3♣でパス');
            if (lo6 && (r = B('3' + lo6, `${T(lo6)}${L[lo6]}枚でサインオフ`))) return r;
          }
          if (M4.length && stopO && (r = B(cue, `4枚のメジャーと${T(O)}のストッパーがあるのでキュービッド（ストッパーのあるステイマン）`))) return r;
          return B('3N', `${T(O)}のストッパーがあるので3NT（サインオフ）`) || null;
        }
        if (R === '2N' && ans === '3C' && K.k === 'bm') {
          if (v < 8) return P('♣の長い弱い手なので3♣でパス（サインオフ）');
          if (v < 10 && L.D >= 5 && (r = B('3D', `♦${L.D}枚のインビテーション`))) return r;
          if (h.stopper('H') && !h.stopper('S') && (r = B('3H', '♥のストッパーを示す（♠は不安）'))) return r;
          if (h.stopper('S') && !h.stopper('H') && (r = B('3S', '♠のストッパーを示す（♥は不安）'))) return r;
          return B('3N', 'パワーはあるが両メジャーのストッパーがないので3NT');
        }
        if (O && R === cue && K.k === 'nat') return afterAns(ans);
        if (R === 'X' && K.k === 'nat3') return afterAns(ans);
        if (R === 'X' && K.k === 'nat' && isBid(ans)) {
          if (v < 8) return P('競り合いのダブル。パートナーの答えでパス');
          const s = ans[1];
          if (s !== 'N' && L[s] >= 4) {
            if (v >= 10 && (r = B(gameCall(s), `パートナーの${T(s)}に${L[s]}枚、ゲームの強さなので${callText(gameCall(s))}`))) return r;
            if (levelOf(ans) === 2 && (r = B('3' + s, `パートナーの${T(s)}に${L[s]}枚、インビテーションなので3${SYM[s]}`))) return r;
            return P('パス');
          }
          if (s === 'N') return v >= 9 ? B('3N', 'パートナーは15〜17点で敵のスートを止めているので3NT') : P('パス');
          if (v >= 10) {
            const M5 = longer(majs.filter(x => L[x] >= 5));
            if (M5 && (r = B(cheapOf(M5), `${T(M5)}${L[M5]}枚を示す`))) return r;
            return B('3N', 'ゲームの強さがあるので3NT');
          }
          if (stopO && (r = B('2N', `${T(O)}のストッパーがありインビテーションなので2NT`))) return r;
          return P('パス');
        }
        if (/^4[CD]$/.test(ans)) return afterAns(ans);
        return null;
      }
      // ---------- オープナーの3回目（レーベンソールの後） ----------
      if (n === 6) {
        if (K.k === 'mn' && /^3[DH]$/.test(A[0]) && A.every((c, i) => i % 2 === 0 || c === 'P')) {
          const M = A[2][1], R2 = A[4];
          if (R2 === '3N') return L[M] >= 3 ? B('4' + M, `パートナーは${T(M)}5枚。${L[M]}枚あるので4${SYM[M]}`) : P(`${T(M)}が2枚なので3NTでパス`);
          return P('パス');
        }
        if (A[0] !== '2N' || A[2] !== '3C' || A.some((c, i) => i % 2 === 1 && c !== 'P')) return null;
        const R2 = A[4];
        if (R2 === '3N') return P('パートナーの3NT（ストッパーあり）でパス');
        if (K.k === 'nat') {
          if (R2 === cue && !K.multi) {
            const m = longer(M4);
            if (m && (r = B(cheapOf(m), `パートナーのストッパーのあるステイマンに${T(m)}4枚を示す`))) return r;
            return B('3N', '4枚のメジャーがないので3NT');
          }
          if (isBid(R2) && levelOf(R2) === 3 && higher(R2[1], O)) {
            const s = R2[1];
            if (raw < 16) return P(`パートナーの${T(s)}のインビテーションに、最低なのでパス`);
            if (isMaj(s) && L[s] >= 3 && (r = B('4' + s, `パートナーの${T(s)}のインビテーションに、最大で${L[s]}枚あるので4${SYM[s]}`))) return r;
            if (stopO && (r = B('3N', `パートナーの${T(s)}のインビテーションに、最大で${T(O)}のストッパーがあるので3NT`))) return r;
            return P('パス');
          }
          return P('パートナーのサインオフでパス');
        }
        if (K.k === 'bm') {
          const mi = longer(['C', 'D']);
          if (R2 === '3D') return raw >= 16 && stopBM ? B('3N', '最大で両メジャーを止めているので3NT') : P('パートナーの♦のインビテーションでパス');
          if (R2 === '3H') return h.stopper('S') ? B('3N', 'パートナーは♥を止めている。こちらは♠を止めているので3NT') : B('4' + mi, `♠を止めていないので4${SYM[mi]}`);
          if (R2 === '3S') return h.stopper('H') ? B('3N', 'パートナーは♠を止めている。こちらは♥を止めているので3NT') : B('4' + mi, `♥を止めていないので4${SYM[mi]}`);
        }
        return null;
      }
      // ---------- レスポンダーの3回目（ストッパーのあるステイマンの答えなど） ----------
      if (n === 8) {
        if (A[0] !== '2N' || A[2] !== '3C' || A.some((c, i) => i % 2 === 1 && c !== 'P')) return null;
        return afterAns(A[6]);
      }
      return null;
    }
    return { pick };
  })();

  // ===== 敵の1NTオープンへの防御：マルチランディー（直後・バランシング） =====
  //   X＝強い手（ペナルティ。ふつう17点以上）。パスト・ハンドのX＝♣か♦の1スーター
  //   2♣＝♥と♠（5-4以上）、2♦＝どちらかのメジャーの6枚（1スーター）、2♥＝♥5枚以上とマイナー、2♠＝♠5枚以上とマイナー、
  //   2NT＝♣と♦の5-5以上、3♣・3♦＝良い6枚以上の1スーター、3♥・3♠＝ふつうのプリエンプト
  const ML = (() => {
    const T = s => JA_SUIT[s];
    const minorOf = h => (h.len.C >= h.len.D ? 'C' : 'D');
    // 強さ：2スーターはHCP＋（2スートの枚数の合計−9）が8以上、1スーターは8点以上（私の判断）
    function direct(h, ok, passed) {
      const B = (call, why) => call && ok(call) ? { call, why } : null;
      const raw = h.rawHcp, L = h.len;
      let r;
      if (passed) {
        const m = ['C', 'D'].find(s => L[s] >= 6 && h.top3(s) >= 1);
        if (m && raw >= 6 && (r = B('X', `パスト・ハンドのダブル＝♣か♦の1スーター（${T(m)}${L[m]}枚）`))) return r;
      }
      const flat = SUITS.every(s => L[s] >= 2) && SUITS.every(s => L[s] <= 5);
      if (!passed && raw >= 17 && flat && (r = B('X', `17点以上（${raw}点）なのでダブル（ペナルティ。1NTをダウンさせたい強い手）`))) return r;
      const two = (a, b) => raw + (L[a] + L[b] - 9);
      // 2♣：両メジャー（5-4以上）
      if (L.H >= 4 && L.S >= 4 && L.H + L.S >= 9 && two('H', 'S') >= 8 && (r = B('2C', `ハート${L.H}枚・スペード${L.S}枚の両メジャーなので2♣（マルチランディー）`))) return r;
      // 2♥・2♠：メジャー5枚以上とマイナー（5枚が望ましいが良い4枚でも）
      for (const M of ['H', 'S']) {
        const m = minorOf(h);
        if (L[M] >= 5 && L[m] >= 4 && (L[m] >= 5 || h.top3(m) >= 1) && two(M, m) >= 8 && (r = B('2' + M, `${T(M)}${L[M]}枚と${T(m)}${L[m]}枚なので2${SYM[M]}（メジャーとマイナー）`))) return r;
      }
      if (L.C >= 5 && L.D >= 5 && two('C', 'D') >= 7 && (r = B('2N', `♣と♦の5-5以上なので2NT`))) return r;
      // メジャーの1スーター：6枚以上（良い5枚は除く。私の判断）→2♦。7枚以上で弱ければ3の代のプリエンプト
      for (const M of ['S', 'H']) {
        if (L[M] >= 7 && raw <= 9 && h.top3(M) >= 1 && (r = B('3' + M, `${T(M)}${L[M]}枚で弱いので3${SYM[M]}（ふつうのプリエンプト）`))) return r;
        if (L[M] >= 6 && raw >= 8 && (r = B('2D', `${T(M)}${L[M]}枚の1スーターなので2♦（マルチランディー：どちらかのメジャーの6枚）`))) return r;
      }
      for (const m of ['C', 'D']) if (L[m] >= 6 && h.top3(m) >= 1 && raw >= 8 && (r = B('3' + m, `${T(m)}の良い${L[m]}枚の1スーターなので3${SYM[m]}`))) return r;
      if (!passed && raw >= 17 && (r = B('X', `17点以上（${raw}点）なのでダブル`))) return r;
      return { call: 'P', why: '敵の1NTに、マルチランディーで示せる形・強さがないのでパス' };
    }
    // パートナーのマルチランディーの後（敵がパス）
    function advance(h, ov, ok) {
      const B = (call, why) => call && ok(call) ? { call, why } : null;
      const p = h.rawHcp, L = h.len;
      const cheapOf3 = s => ['3', '4'].map(l => l + s).find(c => ok(c)) || null;
      let r;
      if (ov === '2C') {
        if (L.C >= 6 && L.H <= 1 && L.S <= 1 && (r = B('P', '長くて良い♣があり、メジャーを選ぶよりましなのでパス'))) return r;
        const M4 = ['H', 'S'].filter(M => L[M] >= 4).sort((a, b) => L[b] - L[a])[0];
        if (M4 && p >= 12 && (r = B('4' + M4, `${T(M4)}${L[M4]}枚でゲームの強さがあるので4${SYM[M4]}`))) return r;
        if (M4 && p >= 10 && (r = B('3' + M4, `${T(M4)}${L[M4]}枚で招待の強さなので3${SYM[M4]}（INV）`))) return r;
        if (L.H === L.S && (r = B('2D', `両メジャーが同じ長さ（${L.H}枚ずつ）なので2♦（長い方のメジャーを聞く）`))) return r;
        if (p >= 11 && L.H <= 2 && L.S <= 2 && (r = B('2N', '3枚のメジャーがなく招待の強さなので2NT（ナチュラル）'))) return r;
        for (const m of ['D', 'C']) if (L[m] >= 6 && h.top3(m) >= 1 && p >= 8 && L.H <= 2 && L.S <= 2 && (r = B('3' + m, `${T(m)}の良い6枚なので3${SYM[m]}（コンストラクティブ）`))) return r;
        const M = L.H > L.S ? 'H' : 'S';
        return B('2' + M, `${T(M)}の方が長いので2${SYM[M]}（NF）`);
      }
      if (ov === '2D') {
        if (L.D >= 5 && L.H <= 2 && L.S <= 2 && p < 10 && (r = B('P', 'ダイヤが長くメジャーが短い弱い手なのでパス'))) return r;
        if (p >= 13 && L.H >= 3 && L.S >= 3 && (r = B('2N', '両方のメジャーにサポートがあり、ゲームの可能性があるので2NT（強さを聞く）'))) return r;
        if (p >= 13 && L.H <= 2 && L.S <= 2 && SUITS.every(s => h.stopper(s) || L[s] <= 2) && (r = B('3N', 'NT向きのオープンの強さで、メジャーに興味がないので3NT（to play）'))) return r;
        for (const m of ['C', 'D']) {
          if (L[m] >= 6 && h.top3(m) >= 2 && p >= 15 && (r = B('4' + m, `${T(m)}の良い6枚以上の強い手なので4${SYM[m]}（GF）`))) return r;
          if (L[m] >= 6 && h.top3(m) >= 1 && p >= 10 && L.H <= 2 && L.S <= 2 && (r = B('3' + m, `${T(m)}の良い6枚で招待の強さなので3${SYM[m]}`))) return r;
        }
        if (L.H >= 4 && L.S >= 2 && (r = B('2S', 'パス・オア・コレクトの2♠（♠ならパス、♥なら3♥。♥のサポートがある）'))) return r;
        return B('2H', 'パス・オア・コレクトの2♥（♥ならパス、♠なら2♠）');
      }
      if (ov === '2H' || ov === '2S') {
        const M = ov[1];
        if (L[M] >= 3) {
          if (p >= 12 && (r = B('4' + M, `パートナーの${T(M)}にフィットし、ゲームの強さがあるので4${SYM[M]}`))) return r;
          if (p >= 10 && (r = B('3D', `パートナーの${T(M)}にフィットし招待以上なので3♦（♦とは関係ない）`))) return r;
          if (p >= 7 && (r = B('3' + M, `パートナーの${T(M)}にフィットし、7〜9点なので3${SYM[M]}（コンストラクティブ）`))) return r;
          return { call: 'P', why: `パートナーの${T(M)}でよいのでパス` };
        }
        if (L[M] <= 1 && L.C >= 3 && L.D >= 3) {
          if (p >= 10 && (r = B('2N', `${T(M)}が短く招待以上なので2NT（マイナーを聞く）`))) return r;
          if (r = B('3C', `${T(M)}が短いので3♣（パス・オア・コレクト）`)) return r;
        }
        if (M === 'H' && L.S >= 5 && p >= 8 && (r = B('2S', 'スペード5枚以上なので2♠（ナチュラル・コンストラクティブ、NF）'))) return r;
        if (M === 'S' && L.H >= 5 && h.top3('H') >= 1 && p >= 8 && (r = B('3H', 'ハートの良い5枚以上なので3♥（ナチュラル・コンストラクティブ、NF）'))) return r;
        return { call: 'P', why: `パートナーの${T(M)}でよいのでパス` };
      }
      if (ov === '2N') {
        if (p >= 13 && (L.C >= 4 || L.D >= 4)) { const m = L.D > L.C ? 'D' : 'C'; if (r = B('5' + m, `パートナーのマイナーの2スーターに${T(m)}${L[m]}枚でゲームの強さがあるので5${SYM[m]}`)) return r; }
        for (const M of ['S', 'H']) if (L[M] >= 6 && h.top3(M) >= 1 && (r = B('3' + M, `${T(M)}の良い6枚なので3${SYM[M]}（ナチュラル、NF）`))) return r;
        const m = L.D > L.C ? 'D' : 'C';
        return B('3' + m, `パートナーのマイナーの2スーターに、${m === 'C' ? 'クラブの方が長いか同じ' : 'ダイヤの方が長い'}ので3${SYM[m]}`);
      }
      if (/^3[CD]$/.test(ov)) {
        const m = ov[1];
        for (const M of ['S', 'H']) if (L[M] >= 6 && h.top3(M) >= 1 && L[m] <= 2) {
          if (p >= 10 && (r = B('4' + M, `${T(M)}の良い${L[M]}枚でゲームの強さがあるので4${SYM[M]}`))) return r;
          if (r = B(cheapOf3(M), `${T(M)}の良い${L[M]}枚なので${callText(cheapOf3(M))}（ナチュラル、NF）`)) return r;
        }
        if (L[m] >= 3 && p >= 14 && (r = B('5' + m, `パートナーの${T(m)}にフィットしゲームの強さがあるので5${SYM[m]}`))) return r;
        if (p >= 14 && SUITS.every(s => s === m || h.stopper(s) || L[s] <= 1) && (r = B('3N', 'ストッパーがありゲームの強さがあるので3NT'))) return r;
        return { call: 'P', why: `パートナーの${T(m)}でパス` };
      }
      if (ov === 'X') return { call: 'P', why: 'パートナーのペナルティ・ダブルなのでパス' };
      return null;
    }
    // パスト・ハンドのX（♣か♦の1スーター）へは2♣（パス・オア・コレクト）
    function advancePassedX(h, ok) { return ok('2C') ? { call: '2C', why: 'パスト・ハンドのダブル（♣か♦の1スーター）に2♣（♣ならパス、♦なら2♦）' } : null; }
    // マルチランディーをした人の2回目
    function rebid(h, ov, adv, ok, passed) {
      const B = (call, why) => call && ok(call) ? { call, why } : null;
      const p = h.rawHcp, L = h.len, max = p >= 13, med = p >= 10;
      let r;
      if (ov === 'X' && passed && adv === '2C') {
        if (L.D >= 6 && L.D > L.C) return B('2D', 'パス・オア・コレクト：♦の1スーターなので2♦');
        return { call: 'P', why: 'パス・オア・コレクト：♣の1スーターなのでパス' };
      }
      if (ov === '2C') {
        if (adv === '2D') { const M = L.H > L.S ? 'H' : L.S > L.H ? 'S' : 'H'; const c = (max ? '3' : '2') + M; return B(c, `長い方のメジャー（${T(M)}）を示す${max ? '（強いのでジャンプ）' : ''}`); }
        if (adv === '2N' && p >= 12) return B('3N', '2NT（招待）に、強いので3NT');
        if (/^3[HS]$/.test(adv) && p >= 12) return B('4' + adv[1], '招待に、強いのでゲーム');
        return { call: 'P', why: 'パートナーのビッドでパス' };
      }
      if (ov === '2D') {
        const M = L.S >= 6 || (L.S >= L.H) ? 'S' : 'H';
        if (adv === '2H') return M === 'H' ? { call: 'P', why: 'パス・オア・コレクト：ハートなのでパス' } : B('2S', 'パス・オア・コレクト：スペードなので2♠');
        if (adv === '2S') return M === 'S' ? { call: 'P', why: 'パス・オア・コレクト：スペードなのでパス' } : B('3H', 'パス・オア・コレクト：ハートなので3♥');
        if (adv === '3H') return M === 'H' ? { call: 'P', why: 'パス・オア・コレクト：ハートなのでパス' } : B(max ? '4S' : '3S', 'パス・オア・コレクト：スペードなのでスペード');
        if (adv === '2N') {
          if (!med) return B('3C', '2NT（強さを聞く）に、ミニマムなので3♣（スートは不明）');
          if (!max) return B(M === 'H' ? '3D' : '3H', `2NT（強さを聞く）に、ミディアムで${T(M)}なので${M === 'H' ? '3♦' : '3♥'}`);
          return B(M === 'H' ? '3S' : '3N', `2NT（強さを聞く）に、マキシマムで${T(M)}なので${M === 'H' ? '3♠' : '3NT'}`);
        }
        return { call: 'P', why: 'パートナーのビッドでパス' };
      }
      if (ov === '2H' || ov === '2S') {
        const M = ov[1], m = L.C >= L.D ? 'C' : 'D';
        if (adv === '2N') { const c = max ? (m === 'C' ? '3H' : '3S') : (m === 'C' ? '3C' : '3D'); return B(c, `マイナーを聞かれたので、${T(m)}・${max ? 'マキシマム' : 'ミニマム'}を示す（${callText(c)}）`); }
        if (adv === '3C') return m === 'C' ? { call: 'P', why: 'パス・オア・コレクト：クラブなのでパス' } : B('3D', 'パス・オア・コレクト：ダイヤなので3♦');
        if (adv === '3D') return B(max ? '4' + M : '3' + M, `${T(M)}のフィットの招待に、${max ? 'マキシマムなのでゲーム' : 'ミニマムなので3の代で止める'}`);
        if (adv === '3' + M && max) return B('4' + M, 'コンストラクティブのレイズに、マキシマムなのでゲーム');
        return { call: 'P', why: 'パートナーのビッドでパス' };
      }
      return null;
    }
    // アスキングへの答えの後のパートナー（2回目）
    function adv2(h, ov, adv, ans, ok) {
      const B = (call, why) => call && ok(call) ? { call, why } : null;
      const p = h.rawHcp, L = h.len;
      let r;
      if (ov === '2C' && adv === '2D' && isBid(ans) && /[HS]/.test(ans[1])) {
        const M = ans[1];
        if (L[M] >= 3 && p >= 12 && levelOf(ans) < 4) return B('4' + M, 'ゲームの強さがありフィットしたのでゲーム');
        if (L[M] >= 3 && p >= 10 && ans[0] === '2') return B('3' + M, '3枚のサポートで招待');
        return { call: 'P', why: 'ゲーム・招待の強さかフィットがないのでパス' };
      }
      if (ov === '2D' && adv === '2N') {
        const est = ans === '3C' ? 8 : (ans === '3D' || ans === '3H') ? 11 : 14;
        const M = ans === '3D' || ans === '3S' ? 'H' : ans === '3H' || ans === '3N' ? 'S' : null;
        if (!M) return p >= 15 ? B('3D', 'ミニマムでもゲームの強さがあるので3♦（スートを聞く。3♥＝♠、3♠＝♥）') : B('3H', 'ミニマムなので3♥（パス・オア・コレクト）');
        if (L[M] >= 3 && p + est >= 24) return B('4' + M, `${T(M)}にフィットし、合わせてゲームの強さがあるので4${SYM[M]}`);
        if (ans === '3N') return { call: 'P', why: '3NTでパス' };
        const c = '3' + M;
        if (ok(c)) return { call: c, why: `ゲームの強さがないので3${SYM[M]}で止める` };
        return B('4' + M, `${T(M)}で止める（4の代）`);
      }
      if ((ov === '2H' || ov === '2S') && adv === '2N') {
        const M = ov[1];
        const m = ans === '3C' || ans === '3H' ? 'C' : 'D', max = ans === '3H' || ans === '3S';
        if (L[M] >= 3 && p + (max ? 13 : 9) >= 25) return B('4' + M, `${T(M)}にフィットしてゲームの強さがあるので4${SYM[M]}`);
        if (L[m] >= 4 && p + (max ? 13 : 9) >= 28) return B('5' + m, `${T(m)}にフィットしてゲームの強さがあるので5${SYM[m]}`);
        if (p + (max ? 13 : 9) >= 25 && SUITS.every(s => s === M || s === m || h.stopper(s)) && (r = B('3N', 'ストッパーがありゲームの強さがあるので3NT'))) return r;
        if (!max) return { call: 'P', why: 'ミニマムなのでパス' };
        const c = '4' + m;
        return B(c, `${T(m)}で止める`) || { call: 'P', why: `${T(m)}で止める代がないのでパス` };
      }
      return null;
    }
    return { direct, advance, advancePassedX, rebid, adv2 };
  })();

  // ===== 敵の4Mに対する4NT＝テイクアウト =====
  //   （自分たちのフィットが決まっているときはRKCB、トリックで3NTを言った後に敵が4の代を言ったときはto playなので、ここでは扱わない）
  //   4♥への4NT＝両マイナー（♠は4♠かネガティブ・ダブル）。4♠への4NT＝アンビッドの2スーター（か、♦・♥に戻せる手）
  //   1m (4♥) X は原則ネガティブ（テイクアウト寄り）、1♥ (4♠) X はカード
  const FN = (() => {
    const T = s => JA_SUIT[s];
    // 敵の4Mのオープンの直後
    function direct(h, O, ok, shift) {
      const B = (call, why) => call && ok(call) ? { call, why } : null;
      const raw = h.rawHcp + shift, L = h.len;
      let r;
      if (O === 'H') {
        if (L.S >= 6 && h.top3('S') >= 1 && raw >= 12 && (r = B('4S', 'スペードの良い6枚以上で強いので4♠（ナチュラル）'))) return r;
        if (L.C >= 5 && L.D >= 5 && raw >= 10 && (r = B('4N', '♣と♦の5-5以上なので4NT（4♥に対する4NTは両マイナー）'))) return r;
      } else {
        const two = ['C', 'D', 'H'].filter(s => L[s] >= 5);
        if (two.length >= 2 && raw >= 10 && (r = B('4N', `アンビッドの2スーター（${two.map(T).join('と')}）なので4NT（4♠に対する4NTはテイクアウト）`))) return r;
        if (L.H >= 6 && h.top3('H') >= 2 && raw >= 15 && (r = B('5H', 'ハートの良い6枚以上で強いので5♥'))) return r;
      }
      for (const m of ['C', 'D']) if (L[m] >= 7 && h.top3(m) >= 2 && raw >= 13 && (r = B('5' + m, `${T(m)}の良い${L[m]}枚の1スーターで強いので5${SYM[m]}`))) return r;
      if (L[O] <= 1 && raw >= 15 && (r = B('X', `${T(O)}が${L[O]}枚で15点以上なのでダブル（${O === 'H' ? 'テイクアウト' : 'カード'}）`))) return r;
      if (raw >= 17 && L[O] <= 2 && (r = B('X', '強い手なのでダブル'))) return r;
      return { call: 'P', why: '敵の4Mに、動ける形・強さがないのでパス' };
    }
    // 自分たちの1の代のオープン-(4M)-レスポンダー
    function resp(h, O, M, ok) {
      const B = (call, why) => call && ok(call) ? { call, why } : null;
      const raw = h.rawHcp, L = h.len;
      let r;
      const two = (a, na, b, nb) => L[a] >= na && L[b] >= nb;
      let fn = null;
      if (O === 'C' && M === 'S' && two('D', 5, 'H', 5)) fn = '♦5枚以上と♥5枚以上';
      if (O === 'C' && M === 'H' && two('C', 4, 'D', 6)) fn = '♣4枚以上と♦6枚以上';
      if (O === 'D' && M === 'S' && (two('C', 5, 'H', 5) || two('D', 4, 'H', 5))) fn = L.C >= 5 ? '♣5枚以上と♥5枚以上' : '♦4枚以上と♥5枚以上';
      if (O === 'D' && M === 'H' && two('C', 6, 'D', 4)) fn = '♣6枚以上と♦4枚以上';
      if (O === 'H' && M === 'S' && (two('C', 5, 'D', 5) || (L.H >= 3 && raw >= 13))) fn = L.H >= 3 && raw >= 13 ? '♥3枚以上で6♥への招待' : '♣と♦の5-5以上';
      if (O === 'S' && M === 'H' && two('C', 5, 'D', 5)) fn = '♣と♦の5-5以上';
      if (fn && raw >= 8 && (r = B('4N', `${fn}なので4NT（敵の4Mに対する4NTはテイクアウト）`))) return r;
      if (M === 'H' && L.S >= 6 && raw >= 9 && (r = B('4S', 'スペード6枚以上なので4♠（ナチュラル）'))) return r;
      if (O === M) return null;
      if (L[O] >= (isMaj(O) ? 3 : 5) && raw >= 10) { const c = '5' + O; if (rankOf(c) > rankOf('4' + M) && (r = B(c, `パートナーの${T(O)}にフィットしたので${callText(c)}`))) return r; }
      if (raw >= 9 && (r = B('X', M === 'S' && O === 'H' ? 'ダブル（カード。テイクアウトしたいときは4NT）' : 'ダブル（ネガティブ・ダブル。テイクアウト寄り）'))) return r;
      return { call: 'P', why: '敵の4Mに、動ける形・強さがないのでパス' };
    }
    // 自分たちのオープン-(1♠/2♥のオーバーコール)-X（ネガティブ）-(4M)-オープナー
    function opener(h, O, M, ok) {
      const B = (call, why) => call && ok(call) ? { call, why } : null;
      const raw = h.rawHcp, L = h.len;
      let r;
      if (O === 'C' && M === 'S' && ((L.C >= 6 && L.D >= 4) || (L.H >= 4 && raw >= 15)) && (r = B('4N', L.H >= 4 && raw >= 15 ? 'ハート4枚以上で6♥への招待なので4NT（パートナーのマイナーの後に5♥）' : '♣6枚以上と♦4枚以上なので4NT（テイクアウト）'))) return r;
      if (O === 'D' && M === 'S' && ((L.C >= 4 && L.D >= 6) || (L.H >= 4 && raw >= 15)) && (r = B('4N', L.H >= 4 && raw >= 15 ? 'ハート4枚以上で6♥への招待なので4NT（パートナーのマイナーの後に5♥）' : '♣4枚以上と♦6枚以上なので4NT（テイクアウト）'))) return r;
      if (O === 'S' && M === 'H' && L.S === 5 && L.H === 0 && L.D === 4 && L.C === 4 && (r = B('4N', '5044なので4NT（テイクアウト）'))) return r;
      if (O === 'H' && M === 'S' && ((L.S === 0 && L.H >= 5 && L.D >= 4 && L.C >= 4) || raw >= 15) && (r = B('4N', L.S === 0 ? '0544の形なので4NT（テイクアウト）' : '6♥への招待なので4NT（パートナーのマイナーの後に5♥）'))) return r;
      if (raw >= 16 && L[M] <= 1 && (r = B('X', '強い手なのでダブル'))) return r;
      return null;
    }
    // パートナーの4NT（テイクアウト）への答え：示された2スートのうち長い方（5の代）
    function answer(h, suits, ok) {
      const s = suits.slice().sort((a, b) => h.len[b] - h.len[a] || rankOf('5' + a) - rankOf('5' + b))[0];
      const c = '5' + s;
      return ok(c) ? { call: c, why: `パートナーの4NT（テイクアウト）に、${T(s)}の方が長いので${callText(c)}` } : null;
    }
    return { direct, resp, opener, answer };
  })();

  // ===== 競り合いのオープナーのリビッド：グッド・バッド2NT =====
  //   使う場面：オープナーの1の代のスート（1♠以外）-(LHO：パス・X・1の代のオーバーコール)-レスポンダー（1の代のスート・1NT・ネガティブX）
  //   -(RHO：オープナーのスートより高い2の代のビッド)-オープナー
  //   2NT＝グッド・バッド2NT：①3の代で競り合いたい11〜14点の手（2の代でプレイできないスート）②18〜19点のバランス（次に3NT）
  //   3の代のスート＝15〜17点のINV（NF）、キュービッド＝GF、ゲーム＝プレイしたい、X＝場面によって（サポート・テイクアウト）
  //   1♠オープンでは使わない：2♠＝6枚以上ミニマム、3m＝5-5以上INV、2NT＝ナチュラルINV
  const GB = (() => {
    const T = s => JA_SUIT[s];
    // 文脈：auction の o（自分たちのオープン）から
    function ctx(auction, o) {
      const open = auction[o], L = auction[o + 1], R = auction[o + 2], Y = auction[o + 3];
      if (!/^1[CDHS]$/.test(open || '') || !L || !R || !Y) return null;
      if (!(L === 'P' || L === 'X' || (isBid(L) && levelOf(L) === 1 && L[1] !== 'N'))) return null;
      if (!((isBid(R) && levelOf(R) === 1) || (R === 'X' && isBid(L)))) return null;
      if (!(isBid(Y) && levelOf(Y) === 2 && Y[1] !== 'N' && (rankOf(Y) > rankOf('2' + open[1]) || open[1] === 'S'))) return null;
      const O = open[1], rs = isBid(R) && R[1] !== 'N' ? R[1] : null, ls = isBid(L) ? L[1] : null;
      return { O, rs, ls, R, Y: Y[1], nt: R === '1N', neg: R === 'X' };
    }
    // オープナーの2回目
    function opener(h, c, ok, cheapOf) {
      const B = (call, why) => call && ok(call) ? { call, why } : null;
      const { O, rs, ls, Y, nt, neg } = c, v = h.rawHcp, raw = h.rawHcp, L = h.len; // 点数はHCPで（11〜14・15〜17・18〜19）
      const oppS = [Y, ls].filter(Boolean);
      const stop = oppS.every(s => h.stopper(s));
      const bal = SUITS.every(s => L[s] >= 2) && SUITS.every(s => L[s] <= 5);
      let r;
      // 1♠オープン
      if (O === 'S') {
        if (L.S >= 6 && v < 15 && (r = B('2S', 'スペード6枚以上・ミニマムなので2♠'))) return r;
        if (L.S >= 6 && v >= 15 && (r = B('3S', 'スペード6枚以上・15〜17点なので3♠（INV）'))) return r;
        for (const m of ['C', 'D']) if (m !== Y && L[m] >= 5 && v >= 15 && (r = B(cheapOf(m), `スペードと${T(m)}の5-5以上・INVなので${callText(cheapOf(m))}`))) return r;
        if (bal && raw >= 15 && raw < 18 && stop && (r = B('2N', 'バランスで招待の強さなので2NT（ナチュラルINV）'))) return r;
        if (raw >= 15 && L[Y] <= 2 && (r = B('X', 'ミニマムでなく、敵のスートが短いのでテイクアウト・ダブル'))) return r;
        return { call: 'P', why: '1♠オープンで、競り合う形・強さがないのでパス' };
      }
      // レスポンダーのメジャーへのサポート
      if (rs && isMaj(rs) && rs !== Y) {
        const two = '2' + rs, three = '3' + rs;
        if (ok(two) && L[rs] >= 3 && v < 15 && (r = B(two, `${T(rs)}${L[rs]}枚のサポート・ミニマムなので${callText(two)}`))) return r;
        if (L[rs] >= 4 && v >= 18 && (r = B('4' + rs, `${T(rs)}4枚のサポートで強いので4${SYM[rs]}`))) return r;
        if (L[rs] >= 4 && v >= 15 && (r = B(three, `${T(rs)}4枚のサポートで15〜17点なので${callText(three)}（INV）`))) return r;
        if (L[rs] >= 4 && !ok(two) && (r = B('2N', `${T(rs)}4枚のサポート・ミニマムなのでグッド・バッド2NT（その後で3${SYM[rs]}）`))) return r;
        if (L[rs] === 3 && v >= 15 && (r = B('X', `${T(rs)}3枚で15点以上なのでダブル`))) return r;
      }
      // 18〜19点のバランス
      if (bal && raw >= 18 && raw < 20) {
        if (nt && (r = B('3N', '18〜19点のバランスなので3NT（1NTの応答の後はすぐ3NT）'))) return r;
        if (stop && (r = B('2N', '18〜19点のバランスなのでグッド・バッド2NT（次に3NT）'))) return r;
      }
      // ゲームフォーシングの強い手：キュービッド
      if (v >= 18 && (r = B(cheapOf(Y), `ゲームフォーシングの強い手なのでキュービッド（${callText(cheapOf(Y))}）`))) return r;
      // 自分のスート（1NTの応答の後は5枚以上、それ以外は6枚以上）
      const need = nt ? 5 : 6;
      if (L[O] >= need) {
        if (v >= 15 && (r = B(cheapOf(O), `${T(O)}${L[O]}枚で15〜17点なので${callText(cheapOf(O))}（INV）`))) return r;
        if (levelOf(cheapOf(O)) === 3 && L[O] >= 6 && (r = B('2N', `${T(O)}${L[O]}枚・ミニマムで競り合いたいのでグッド・バッド2NT（その後で3${SYM[O]}）`))) return r;
      }
      // 5-5以上の2スーター
      const Z = SUITS.filter(s => s !== O && !oppS.includes(s) && s !== rs && L[s] >= 5 && L[O] >= 5)[0];
      if (Z) {
        if (v >= 15 && (r = B(cheapOf(Z), `${T(O)}と${T(Z)}の5-5以上・INVなので${callText(cheapOf(Z))}`))) return r;
        if (levelOf(cheapOf(Z)) === 3 && (r = B('2N', `${T(O)}と${T(Z)}の5-5以上・ミニマムで競り合いたいのでグッド・バッド2NT`))) return r;
      }
      // リバース（1♣-(P)-1NT-(2♠)-3♦＝GF）
      if (nt && O === 'C' && L.D >= 4 && v >= 17 && (r = B(cheapOf('D'), 'ダイヤ4枚以上の強い手なので3♦（リバース、GF）'))) return r;
      // レスポンダーのメジャー（5枚以上を示している）にQ以上の2枚：サポートのダブル
      if (rs && isMaj(rs) && ok('2' + rs) && L[rs] === 2 && /[AKQ]/.test(h.hand[rs]) && (r = B('X', `${T(rs)}にQ以上の2枚のサポートなのでダブル（サポート）`))) return r;
      // テイクアウト・ダブル（ミニマムではない）
      if (v >= 14 && L[Y] <= 2 && (r = B('X', `ミニマムでなく（${fmt(v)}点）、${T(Y)}が${L[Y]}枚なのでテイクアウト・ダブル`))) return r;
      return { call: 'P', why: '競り合う形・強さがないのでパス' };
    }
    // グッド・バッド2NTへのレスポンダー（3♣は自動的ではない）
    function responder(h, c, ok, cheapOf) {
      const B = (call, why) => call && ok(call) ? { call, why } : null;
      const { O, rs, ls, Y } = c, v = h.adj, L = h.len;
      let r;
      const oppS = [Y, ls].filter(Boolean);
      if (v >= 12 && oppS.every(s => h.stopper(s)) && (r = B('3N', 'ゲームの強さがあり、敵のスートにストッパーがあるので3NT'))) return r;
      if (v >= 12 && (r = B(cheapOf(Y), 'ゲームの強さがあるがストッパーがないのでキュービッド（GF）'))) return r;
      if (rs && L[rs] >= 6 && (r = B(cheapOf(rs), `${T(rs)}6枚以上なので${callText(cheapOf(rs))}（ナチュラル、NF）`))) return r;
      if (O === 'D' && L.D >= L.C && (r = B('3D', 'ダイヤの方が長いか同じなので3♦（強くない）'))) return r;
      if (O === 'H' && L.H >= 3 && (r = B('3H', 'ハート3枚以上なので3♥（プレファレンス）'))) return r;
      return B('3C', '3♣（リレー。パスされてもよい手）');
    }
    // リレーの後のオープナー
    function opener2(h, c, rr, ok, cheapOf) {
      const B = (call, why) => call && ok(call) ? { call, why } : null;
      const { O, rs, Y } = c, raw = h.rawHcp, L = h.len;
      let r;
      if (raw >= 18 && (r = B('3N', '18〜19点なので3NT'))) return r;
      if (rr !== '3C' && rr !== '3D') return { call: 'P', why: 'パートナーのビッドでパス' };
      // 競り合いたいスート：レスポンダーのメジャー4枚 → 自分の6枚 → 5-5のもう一方
      if (rs && isMaj(rs) && L[rs] >= 4 && (r = B(cheapOf(rs), `競り合いたいのは${T(rs)}（4枚のサポート）`))) return r;
      if (L[O] >= 6) { if (rr[1] === O) return { call: 'P', why: `${T(O)}で競り合いたかったのでパス` }; if (r = B(cheapOf(O), `${T(O)}で競り合う`)) return r; }
      const Z = SUITS.filter(s => s !== O && s !== Y && L[s] >= 5)[0];
      if (Z) { if (rr[1] === Z) return { call: 'P', why: `${T(Z)}で競り合いたかったのでパス` }; if (r = B(cheapOf(Z), `${T(Z)}で競り合う`)) return r; }
      return { call: 'P', why: '競り合えるスート（サポート・6枚・5-5のもう一方）がないのでパス' };
    }
    return { ctx, opener, responder, opener2 };
  })();

  // ===== 敵のウィーク2（2♦・2♥・2♠）・3の代のプリエンプトへの対応 =====
  //   direct：直後の手番（shift＝バランシングで足す点。ウィークへのバランシングは1.5点）
  //   advance：パートナーのダブル・オーバーコール・2NTの後（敵がパス）
  //   doublerRebid / overcallerRebid / lebensohl2：その後
  const WK = (() => {
    const T = s => JA_SUIT[s];
    const ntLike = h => SUITS.every(s => h.len[s] >= 2) && SUITS.filter(s => h.len[s] >= 6).length === 0;
    const goodSuit = (h, s) => h.len[s] >= 6 ? h.top3(s) >= 1 : h.len[s] >= 5 && h.top3(s) >= 2;
    function direct(h, O, lv, ok, cheapOf, shift) {
      const B = (call, why) => call && ok(call) ? { call, why: (shift ? 'バランシング（' + shift + '点足して考える）：' : '') + why } : null;
      const raw = h.rawHcp + shift, adj = h.adj + shift, stop = h.stopper(O);
      const oM = ['H', 'S'].filter(M => M !== O);
      let r;
      // 7枚以上（または強い6枚）の良いメジャー：ゲーム
      for (const M of oM) {
        const g = '4' + M;
        if (h.top3(M) >= 2 && ((h.len[M] >= 7 && adj >= 16) || (h.len[M] >= 6 && adj >= 18 && !(lv === 3 && stop))) && (r = B(g, `${T(M)}${h.len[M]}枚の良いスートで強い（${fmt(adj)}点）ので${callText(g)}（プレイしたい）`))) return r;
      }
      if (lv === 2) {
        if (raw >= 15 && raw < 19 && stop && ntLike(h) && (r = B('2N', `15〜18点（${fmt(raw)}点）で${T(O)}のストッパーがあるので2NT`))) return r;
        if (raw >= 19 && raw < 22 && stop && ntLike(h) && (r = B('3N', `19点以上（${fmt(raw)}点）で${T(O)}のストッパーがあるので3NT`))) return r;
      } else {
        // 3の代のプリエンプト：16点以上でストッパーがあればかなりの割合で3NT
        if (raw >= 16 && stop && !SUITS.some(s => h.len[s] === 0) && (r = B('3N', `16点以上（${fmt(raw)}点）で${T(O)}のストッパーがあるので3NT`))) return r;
      }
      // ナチュラルなオーバーコール（ノンジャンプ）：良い5枚か6枚以上。強さは2の代のオーバーコールと同じ（補正込み11.5点以上・18点未満）
      const cands = SUITS.filter(s => s !== O && goodSuit(h, s)).sort((p, q) => (isMaj(q) - isMaj(p)) || h.len[q] - h.len[p]);
      for (const s of cands) {
        const c = cheapOf(s);
        if (!c || levelOf(c) > 4 || rankOf(c) >= rankOf(gameCall(s)) && levelOf(c) > 4) continue;
        const shapely = SUITS.some(x => h.len[x] === 0) || SUITS.some(x => x !== s && h.len[x] >= 5);
        if (levelOf(c) === 4 && !(isMaj(s) && (adj >= 14 || (adj >= 12 && shapely && h.len[s] >= 6)))) continue;
        // 5枚のスートでも、ほかのアンビッドのメジャーが4枚以上ならダブルの形（そのスートしかアンビッドのメジャーがなければオーバーコール）
        const others = oM.filter(M => M !== s);
        const xShape = h.len[O] <= 2 && others.length > 0 && others.every(M => h.len[M] >= 4) && h.len[s] === 5;
        if (adj >= 11.5 && raw < 18 && !xShape && (r = B(c, `${T(s)}${h.len[s]}枚の${h.len[s] >= 6 ? '' : '良い'}スートで、補正込み${fmt(adj)}点なので${callText(c)}（ナチュラルなオーバーコール）`))) return r;
      }
      // テイクアウト・ダブル：敵のスートが2枚以下、アンビッドのメジャーが3枚以上、13点以上（3の代は14点以上）
      const need = lv === 2 ? 13 : 14;
      if (h.len[O] <= 2 && oM.every(M => h.len[M] >= 3) && raw >= need && (r = B('X', `${T(O)}が${h.len[O]}枚、アンビッドのメジャーが3枚以上で${need}点以上（${fmt(raw)}点）なのでテイクアウト・ダブル`))) return r;
      if (raw >= 18 && h.len[O] <= 3 && (r = B('X', `18点以上の強い手（${fmt(raw)}点）なので、まずダブル（後で自分のスートかNT）`))) return r;
      return { call: 'P', why: (shift ? 'バランシング：' : '') + `敵の${lv === 2 ? 'ウィーク2' : 'プリエンプト'}に、ビッドできる形・強さがないのでパス` };
    }
    // パートナーの行動（敵がパス）の後の4番手
    function advance(h, O, lv, pc, ok, cheapOf) {
      const B = (call, why) => call && ok(call) ? { call, why } : null;
      const v = h.adj, raw = h.rawHcp, stop = h.stopper(O);
      const oM = ['H', 'S'].filter(M => M !== O);
      let r;
      if (pc === 'X') {
        const M4 = oM.filter(M => h.len[M] >= 4).sort((a, b) => h.len[b] - h.len[a])[0];
        const longest = SUITS.filter(s => s !== O).sort((a, b) => (h.len[b] + (isMaj(b) ? 0.5 : 0)) - (h.len[a] + (isMaj(a) ? 0.5 : 0)))[0];
        if (v >= 12) {
          if (M4 && (r = B('4' + M4, `パートナーのテイクアウト・ダブルに、${T(M4)}${h.len[M4]}枚でゲームの強さ（${fmt(v)}点）があるので4${SYM[M4]}`))) return r;
          if (stop && (r = B('3N', `パートナーのテイクアウト・ダブルに、${T(O)}のストッパーがありゲームの強さがあるので3NT`))) return r;
          const cue = cheapOf(O);
          if (cue && rankOf(cue) < rankOf('4C') + 1 && (r = B(cue, `ゲームの強さがあるが、メジャーの4枚もストッパーもないのでキュービッド（${callText(cue)}。ゲームフォーシング）`))) return r;
        }
        if (lv === 2 && isMaj(O)) {
          // レベンソール（ウィーク2Mへのダブルの後だけ）
          if (v >= 8) {
            const s = M4 || longest, c = cheapOf(s);
            if (c && levelOf(c) === 3 && (r = B(c, `レベンソール：8〜11点（${fmt(v)}点）なので、3の代で直接${T(s)}（${callText(c)}）`))) return r;
          }
          if (O === 'H' && h.len.S >= 4 && (r = B('2S', `スペード4枚以上で弱い（0〜7点）ので2♠`))) return r;
          if (r = B('2N', `レベンソール：弱い手（0〜7点）なので2NT（3♣へのリレー。その後でスートを言う）`)) return r;
        }
        if (lv === 2) {
          // 2♦へのダブル：2NT＝ストッパーあり11〜12点、ジャンプ＝9〜11点の招待
          if (stop && raw >= 11 && raw <= 12 && !M4 && (r = B('2N', `${T(O)}のストッパーがあり11〜12点なので2NT（招待）`))) return r;
          if (M4 && v >= 9) { const j = '3' + M4; if (r = B(j, `${T(M4)}${h.len[M4]}枚で9〜11点なので、ジャンプの${callText(j)}（招待）`)) return r; }
          const s = M4 || longest, c = cheapOf(s);
          if (r = B(c, `パートナーのテイクアウト・ダブルに、${T(s)}を一番安い${callText(c)}（0〜8点）`)) return r;
        }
        // 3の代のプリエンプトへのダブル
        const s = M4 || longest, c = cheapOf(s);
        if (v >= 10 && rankOf(c) < rankOf(gameCall(s)) && isMaj(s)) { const g = gameCall(s); if (r = B(g, `パートナーのテイクアウト・ダブルに、${T(s)}${h.len[s]}枚で10点以上なので${callText(g)}`)) return r; }
        if (r = B(c, `パートナーのテイクアウト・ダブルに、${T(s)}を一番安い${callText(c)}`)) return r;
        return null;
      }
      if (pc === '2N') {
        const M = oM.filter(M => h.len[M] >= 5).sort((a, b) => h.len[b] - h.len[a])[0];
        if (M && h.len[M] >= 6 && v >= 7 && (r = B('4' + M, `パートナーの2NT（15〜18点）に、${T(M)}6枚以上なので4${SYM[M]}`))) return r;
        if (M && v >= 8 && (r = B('3' + M, `パートナーの2NT（15〜18点）に、${T(M)}5枚でゲームの強さがあるので3${SYM[M]}（フォーシング）`))) return r;
        if (raw >= 8 && (r = B('3N', `パートナーの2NT（15〜18点）に、8点以上なので3NT`))) return r;
        return { call: 'P', why: 'パートナーの2NT（15〜18点）に、ゲームの強さがないのでパス' };
      }
      if (isBid(pc) && pc[1] !== 'N') {
        const Z = pc[1], sup = h.len[Z] >= (isMaj(Z) ? 3 : 4), dp = sup ? h.dp(Z, isMaj(Z) ? 5 : 6) : v;
        if (sup) {
          const g = gameCall(Z);
          if (dp >= 11 && rankOf(g) > rankOf(pc)) {
            if (!isMaj(Z) && stop && (r = B('3N', `パートナーの${T(Z)}にフィットし、${T(O)}のストッパーがありゲームの強さがあるので3NT`))) return r;
            if (r = B(g, `パートナーの${T(Z)}にフィットし、ゲームの強さ（${fmt(dp)}点）があるので${callText(g)}`)) return r;
          }
          const c = cheapOf(Z);
          if (dp >= 8 && c && rankOf(c) < rankOf(g) && (r = B(c, `パートナーの${T(Z)}にフィットし、8〜10点なので${callText(c)}`))) return r;
          return { call: 'P', why: `パートナーの${T(Z)}にフィットするが、上げる強さがないのでパス` };
        }
        if (raw >= 12 && stop && (r = B('3N', `パートナーの${T(Z)}にフィットはないが、${T(O)}のストッパーがあり12点以上なので3NT`))) return r;
        const own = SUITS.filter(s => s !== O && s !== Z && h.len[s] >= 6)[0];
        if (own && v >= 11) { const c = cheapOf(own); if (r = B(c, `${T(own)}${h.len[own]}枚で11点以上なので${callText(c)}（フォーシング）`)) return r; }
        return { call: 'P', why: `パートナーの${T(Z)}にフィットがなく、動く強さもないのでパス` };
      }
      return null;
    }
    // レベンソールの2NT→3♣の後の4番手：♣ならパス、ほかのスートは3の代で（弱い手、to play）
    function lebensohl2(h, O, ok, cheapOf) {
      const s = SUITS.filter(x => x !== O).sort((a, b) => h.len[b] - h.len[a] || (isMaj(b) - isMaj(a)))[0];
      if (s === 'C' || !s) return { call: 'P', why: 'レベンソール：クラブが一番長いので3♣でパス' };
      const c = cheapOf(s);
      if (c && levelOf(c) === 3 && ok(c)) return { call: c, why: `レベンソール：${T(s)}が一番長いので${callText(c)}（弱い手、to play）` };
      return { call: 'P', why: 'レベンソール：3♣でパス' };
    }
    // ダブルした人の2回目（パートナーの答えの後、敵がパス）
    function doublerRebid(h, O, lv, adv, ok, cheapOf) {
      const B = (call, why) => call && ok(call) ? { call, why } : null;
      const raw = h.rawHcp, stop = h.stopper(O);
      let r;
      if (adv === '2N' && lv === 2 && isMaj(O)) return { call: '3C', why: 'レベンソールの2NT：3♣（リレー）' };
      if (!isBid(adv)) return null;
      const s = adv[1];
      if (s === 'N') {
        if (adv === '2N' && raw >= 15 && (r = B('3N', `パートナーの2NT（11〜12点）に、15点以上なので3NT`))) return r;
        return { call: 'P', why: 'パートナーのNTでパス' };
      }
      if (s === O) { // キュービッド（ゲームフォーシング）
        const M = ['H', 'S'].filter(M => M !== O && h.len[M] >= 4)[0];
        if (M && (r = B('4' + M, `パートナーのキュービッドに、${T(M)}4枚なので4${SYM[M]}`))) return r;
        if (stop && (r = B('3N', `パートナーのキュービッドに、${T(O)}のストッパーがあるので3NT`))) return r;
        const L = SUITS.filter(x => x !== O).sort((a, b) => h.len[b] - h.len[a])[0];
        if (r = B(cheapOf(L), `パートナーのキュービッドに、${T(L)}を示す`)) return r;
        return null;
      }
      if (levelOf(adv) >= gameLevel(s)) return { call: 'P', why: 'パートナーがゲームを決めたのでパス' };
      // 18点以上でまずダブルした手：自分の良い5枚以上のスートを示す（パートナーのスートにフィットがなければ）
      const own = SUITS.filter(x => x !== O && x !== s && h.len[x] >= 5 && h.top3(x) >= 2).sort((a, b) => h.len[b] - h.len[a] || (isMaj(b) - isMaj(a)))[0];
      if (raw >= 18 && own && h.len[s] < (isMaj(s) ? 4 : 5)) {
        const c = cheapOf(own), g = gameCall(own);
        const call = isMaj(own) && c && levelOf(c) >= 3 && raw >= 19 ? g : c;
        if (call && (r = B(call, `18点以上でまずダブルした手。パートナーの${T(s)}にフィットがないので、自分の${T(own)}${h.len[own]}枚を示す（${callText(call)}）`))) return r;
      }
      // パートナーの強さの目安：レベンソールの直接の3の代・ジャンプ＝8〜11点（真ん中9.5）、一番安いビッド＝0〜8点（真ん中4）
      const invite = (lv === 2 && isMaj(O) && levelOf(adv) === 3) || (levelOf(adv) - levelOf(cheapOf(s) || adv) === 0 && false) || (lv === 2 && O === 'D' && levelOf(adv) === 3 && isMaj(s));
      const mid = invite ? 9.5 : 4;
      const fit = h.len[s] >= (isMaj(s) ? 4 : 5) || (isMaj(s) && h.len[s] >= 3);
      if (raw + mid >= 25) {
        if (isMaj(s) && fit && (r = B('4' + s, `パートナーの${T(s)}に${h.len[s]}枚でフィットし、合わせてゲームの強さ（自分${raw}点）があるので4${SYM[s]}`))) return r;
        if (stop && (r = B('3N', `合わせてゲームの強さがあり、${T(O)}のストッパーがあるので3NT`))) return r;
      }
      return { call: 'P', why: `パートナーの${callText(adv)}に、ゲームに届く強さがないのでパス` };
    }
    // オーバーコール・2NTをした人の2回目
    function overcallerRebid(h, O, my, adv, ok) {
      const B = (call, why) => call && ok(call) ? { call, why } : null;
      let r;
      // 2NTの後の敵のスートの3の代（キュービッド）＝もう一方のメジャー4枚を聞く（ステイマンの代わり）
      if (my === '2N' && isBid(adv) && adv[1] === O && levelOf(adv) === 3) {
        const M4 = ['S', 'H'].find(M => M !== O && h.len[M] >= 4 && ok(cheapest(M, [adv])));
        if (M4 && (r = B(cheapest(M4, [adv]), `パートナーのキュービッド（${callText(adv)}：もう一方のメジャーを聞く）に、${T(M4)}4枚なので${callText(cheapest(M4, [adv]))}`))) return r;
        return B('3N', `パートナーのキュービッド（${callText(adv)}）に、4枚のメジャーがないので3NT`);
      }
      if (my === '2N' && /^3[HS]$/.test(adv)) {
        const M = adv[1];
        if (h.len[M] >= 3 && (r = B('4' + M, `パートナーの${T(M)}5枚に3枚以上のサポートがあるので4${SYM[M]}`))) return r;
        return B('3N', `パートナーの${T(M)}に2枚なので3NT`);
      }
      if (isBid(my) && isBid(adv) && my[1] === adv[1] && my[1] !== 'N' && levelOf(adv) < gameLevel(adv[1])) {
        const g = gameCall(adv[1]);
        if (h.adj >= 16 && (r = B(g, `パートナーのレイズに、強いオーバーコール（${fmt(h.adj)}点）なので${callText(g)}`))) return r;
        return { call: 'P', why: 'パートナーのレイズでパス（最低限のオーバーコール）' };
      }
      return null;
    }
    return { direct, advance, lebensohl2, doublerRebid, overcallerRebid };
  })();

  // ===== 4番手：敵のオープン（1の代のスート）→パートナーのパス→敵の応答の後 =====
  //   ダブル＝テイクアウト（アンビッドのスート。12点以上）、スートのオーバーコール＝5枚以上（1の代8点以上、2の代11点以上）、
  //   1NT＝15〜18点（HCPを示すのが大事。オープンされたスートのストッパーはあるのが望ましいくらい、応答のスートは気にしない）、
  //   2NT＝アンビッドの2スートの5-5以上で、弱い手（10点以下）か18点以上の強い手
  const FOURTH = (() => {
    const T = s => JA_SUIT[s];
    // oppSuits：敵がビッドしたスート（省略時はオープンと応答のスート）
    function pick(h, O, R, ok, cheapOf, oppSuits) {
      const B = (call, why) => call && ok(call) ? { call, why } : null;
      const raw = h.rawHcp, a = h.adjNoLen;
      const rS = isBid(R) && R[1] !== 'N' ? R[1] : null;
      const opp = oppSuits || [O, rS].filter(Boolean);
      const unbid = SUITS.filter(s => !opp.includes(s));
      let r;
      if (unbid.length === 2 && unbid.every(s => h.len[s] >= 5) && (raw <= 10 || raw >= 18) && raw >= 5
        && (r = B('2N', `アンビッドの${T(unbid[0])}と${T(unbid[1])}の5-5以上で、${raw >= 18 ? '18点以上の強い手（テイクアウト・ダブルからではフィットが見つけにくい）' : '弱い手'}なので2NT`))) return r;
      if (raw >= 15 && raw <= 18 && SUITS.every(s => h.len[s] >= 2) && (r = B('1N', `15〜18点（${raw}点）なので1NT（点数を示す${h.stopper(O) ? `。${T(O)}のストッパーもある` : ''}）`))) return r;
      // スートのオーバーコール：2番手と同じ基準（overcall.js の候補と介入する確率。ウィークのジャンプも同じ）
      const lastOpp = isBid(R) ? R : '1' + O;
      const oc = api.overcall && api.overcall.suitOvercall ? api.overcall.suitOvercall(h.hand, '1' + O, lastOpp, opp) : null;
      if (oc && oc.call !== 'P' && (r = B(oc.call, oc.why))) return r;
      // 3の代（2番手の基準で扱わないノンジャンプ）：良い6枚以上（AKQのうち2枚以上）で補正込み13点以上
      const cands = unbid.filter(s => h.len[s] >= 6).sort((p, q) => h.len[q] - h.len[p] || (rankOf('1' + q) - rankOf('1' + p)));
      for (const s of cands) {
        const c = cheapOf(s);
        if (c && levelOf(c) === 3 && h.top3(s) >= 2 && h.adj >= 13 && raw < 18 && (r = B(c, `${T(s)}の良い${h.len[s]}枚で強いので${callText(c)}（ナチュラル）`))) return r;
      }
      // テイクアウト・ダブルはアンビッドのスートが2つ以上のときだけ（敵が3スートを示した後のダブルはしない）
      const xOk = unbid.length >= 2 && (unbid.length === 2 ? unbid.every(s => h.len[s] >= 4) : unbid.filter(isMaj).every(s => h.len[s] >= 4) && unbid.every(s => h.len[s] >= 3));
      if (xOk && raw >= 12 && (r = B('X', `アンビッドのスート（${unbid.map(T).join('・')}）を持っていて12点以上なのでテイクアウト・ダブル`))) return r;
      if (raw >= 18 && unbid.length >= 2 && (r = B('X', `18点以上の強い手なので、まずダブル`))) return r;
      return { call: 'P', why: oc && oc.call === 'P' ? '4番手：' + oc.why : '4番手：ビッドできる形・強さがないのでパス' };
    }
    // パートナー（最初にパスした手）の答え
    function advance(h, O, R, our, ok, cheapOf) {
      const B = (call, why) => call && ok(call) ? { call, why } : null;
      const v = h.adj, raw = h.rawHcp;
      const rS = isBid(R) && R[1] !== 'N' ? R[1] : null;
      const unbid = SUITS.filter(s => s !== O && s !== rS);
      let r;
      if (our === 'X' || our === '2N') {
        const s = unbid.slice().sort((a, b) => h.len[b] - h.len[a] || (isMaj(b) - isMaj(a)) || (rankOf('1' + b) - rankOf('1' + a)))[0];
        if (our === 'X' && h.len[s] <= 3 && h.stopper(O) && (!rS || h.stopper(rS)) && raw >= 6) {
          const nt = cheapOf('N');
          if (nt && levelOf(nt) <= 2 && (r = B(nt, `パートナーのテイクアウト・ダブルに、4枚のスートがなく、敵のスートが止まっているので${callText(nt)}`))) return r;
        }
        const c = cheapOf(s);
        if (isMaj(s) && h.len[s] >= 4 && v >= (our === '2N' ? 8 : 10)) { const g = '4' + s; if (r = B(g, `パートナーの${our === 'X' ? 'ダブル' : '2NT'}に、${T(s)}${h.len[s]}枚でゲームの強さがあるので${callText(g)}`)) return r; }
        if (our === 'X' && v >= 8 && c && levelOf(c) + 1 <= 3) { const j = (levelOf(c) + 1) + s; if (r = B(j, `パートナーのダブルに、${T(s)}${h.len[s]}枚で8点以上なのでジャンプの${callText(j)}`)) return r; }
        if (r = B(c, `パートナーの${our === 'X' ? 'テイクアウト・ダブル' : '2NT（アンビッドの2スート）'}に、長い方の${T(s)}（${callText(c)}）`)) return r;
        return null;
      }
      if (our === '1N') {
        if (raw >= 10 && (r = B('3N', `パートナーの1NT（15〜18点）に、10点以上なので3NT`))) return r;
        if (raw >= 8 && (r = B('2N', `パートナーの1NT（15〜18点）に、8〜9点なので2NT（招待）`))) return r;
        const L = SUITS.filter(s => s !== O && h.len[s] >= 6)[0];
        if (L) { const c = cheapOf(L); if (c && levelOf(c) === 2 && (r = B(c, `${T(L)}${h.len[L]}枚なので${callText(c)}（to play）`))) return r; }
        return { call: 'P', why: 'パートナーの1NT（15〜18点）に、ゲームの強さがないのでパス' };
      }
      if (isBid(our) && our[1] !== 'N') {
        const Z = our[1];
        // オーバーコールは5枚以上なので3枚でフィット（マイナーの3枚は3の代に上げるのに8点以上）
        if (h.len[Z] >= 3) {
          const dp = h.dp(Z, 5), g = gameCall(Z), c = cheapOf(Z);
          const need = !isMaj(Z) && h.len[Z] === 3 && c && levelOf(c) >= 3 ? 8 : 6;
          if (dp >= 11 && isMaj(Z) && (r = B(g, `パートナーの${T(Z)}にフィットし、ゲームの強さがあるので${callText(g)}`))) return r;
          if (dp >= need && c && levelOf(c) <= 3 && (r = B(c, `パートナーの${T(Z)}に${h.len[Z]}枚でフィットしたので${callText(c)}`))) return r;
          return { call: 'P', why: `パートナーの${T(Z)}に${h.len[Z]}枚あるが、${c ? callText(c) + 'に上げる' : 'レイズする'}強さ（${need}点）がないのでパス` };
        }
        return { call: 'P', why: `パートナーの${T(Z)}にフィットがない（${h.len[Z]}枚）のでパス` };
      }
      return null;
    }
    return { pick, advance };
  })();

  // ===== 4番手（アドバンサー）：敵のオープン-(パートナーのスートのオーバーコール)-敵の応答（パス以外）の後 =====
  //   info = { O: 敵のオープンのスート, oc: パートナーのオーバーコール, Z: そのスート, R: 敵の応答（ビッドかX） }
  //   ok(call) で合法か判断する（オークション全体）
  // ===== 自分たちのオープンの後、2回目以降に敵が割り込んだ流れ（オープン-(P)-応答-(介入) など） =====
  //   基本：割り込みがなかったものとしてフリーランのルールで決め、言えなければ同じスートの一番安い代へ（上げすぎならやめる）。
  //   人工的なビッド（ステイマン・トランスファーなど）や敵のスートは使わず、競り合いの判断（フィット・トータルトリック・ペナルティ）にする
  const LATE = (() => {
    const T = s => JA_SUIT[s];
    function pick(h, seq, ctx, auction, dealer, oppSuits, pipeline, oppOpened) {
      const d = SEATS.indexOf(dealer), n = auction.length;
      const seatAt = i => SEATS[(d + i) % 4], mine = i => seatAt(i) === 'N' || seatAt(i) === 'S';
      const me = seatAt(n);
      const okA = c => legalInAuction(c, auction, dealer);
      const cheapOf = s => { for (let lv = 1; lv <= 7; lv++) if (okA(lv + s)) return lv + s; return null; };
      const out = (call, why) => ({ call, why, source: 'rule', ruleId: 'late' });
      const pk = ctx && ctx.partner ? ctx.partner : null;
      // 敵がオープンした流れ：パートナーがオーバーコーラーなら8点、アドバンサーなら（ビッドしていれば）6点を最低として数える
      //   （パートナーが最初に1NTなら15点、ダブルなら12点）
      const pFirst = auction.findIndex((c, i) => c !== 'P' && mine(i) && seatAt(i) !== me);
      const myFirst = auction.findIndex((c, i) => c !== 'P' && mine(i) && seatAt(i) === me);
      const pFc = pFirst >= 0 ? auction[pFirst] : null;
      // パートナーのバランシングのダブル（パス-パスで流れてきたところのダブル）は8点くらいから
      const pBalX = pFc === 'X' && pFirst >= 2 && auction[pFirst - 1] === 'P' && auction[pFirst - 2] === 'P';
      // 自分のテイクアウト・ダブルに（敵がパスした後）答えたパートナーのビッドは強制されたもので、0点のこともある
      //   （判断には今までどおり6点くらいの見積もりを使う。0点で数えるとダブルした強い手がゲームに行けなくなる）
      const dblTwice = auction.filter((c, i) => mine(i) && seatAt(i) === me && c === 'X').length >= 2;
      const pForced = pFirst >= 2 && myFirst >= 0 && myFirst < pFirst && auction[pFirst - 2] === 'X' && seatAt(pFirst - 2) === me && auction[pFirst - 1] === 'P';
      const pMin = oppOpened ? (pFirst < 0 ? 0 : (myFirst < 0 || pFirst < myFirst) ? (pFc === '1N' ? 15 : pFc === 'X' ? (pBalX ? 8 : 12) : 8) : 6) : (pk && pk.hcp ? pk.hcp[0] : 0);
      const tot = h.adj + pMin;
      let li = -1; for (let i = n - 1; i >= 0; i--) if (isBid(auction[i])) { li = i; break; }
      const lb = li >= 0 ? auction[li] : null, lastByOpp = li >= 0 && !mine(li);
      let ol = -1; for (let i = n - 1; i >= 0; i--) if (isBid(auction[i]) && mine(i)) { ol = i; break; }
      const ourLast = ol >= 0 ? auction[ol] : null;
      // パートナーのスート：一度パスした後に言った敵のスートはナチュラル（キュービッドではない）なので含める
      //   人工的なビッド（マルチランディーの2♦＝どちらかのメジャーなど）はそのスートを示していない（shownSuits）
      const pSuits = [...new Set(auction.flatMap((c, i) => isBid(c) && c[1] !== 'N' && mine(i) && seatAt(i) !== me && (!oppSuits.includes(c[1]) || naturalOppSuitBid(auction, i)) ? shownSuits(auction, dealer, i) : []))];
      // 自分が言うとき：敵のスートでも、ナチュラルになる（一度パスした手・敵がもう使っていない・3の代まで）なら言える
      const natOpp = s2 => { const c2 = cheapOf(s2); return c2 && naturalOppSuitBid(auction.concat(c2), auction.length); };
      // パートナーの枚数：パートナーが先にビッドしたスートは4枚、自分のスートのレイズは3枚を最低として数える
      const firstOf = s => auction.findIndex((c, i) => isBid(c) && c[1] === s && mine(i));
      // 敵のオープンの後のパートナーの最初のスートのビッド（オーバーコール。5枚以上と数える）。自分たちの最初の行動で、
      //   ジャンプしないものだけ（1NTへの2の代・テイクアウト・ダブルへの答え・プリエンプトは除く）
      const oi0 = auction.findIndex(c => c !== 'P');
      // 敵のスートのオープン（1NTのオープンの後の2の代は約束ごとがあるので除く）に、ジャンプしない（=プリエンプトでない）オーバーコール
      const pOC = oppOpened && pFirst > oi0 && (myFirst < 0 || myFirst > pFirst) && isBid(auction[oi0]) && auction[oi0][1] !== 'N' && isBid(auction[pFirst]) && auction[pFirst][1] !== 'N' && !oppSuits.includes(auction[pFirst][1])
        && (() => { const lb = lastBid(auction.slice(0, pFirst)); return !lb || levelOf(auction[pFirst]) === (rankOf('1' + auction[pFirst][1]) > rankOf('1' + lb[1]) ? levelOf(lb) : levelOf(lb) + 1); })() ? auction[pFirst][1] : null;
      const pLen = s => {
        if (!pSuits.includes(s)) return 0;
        const ctxL = !oppOpened && pk && Array.isArray(pk[s]) ? pk[s][0] : 0;
        return Math.max(ctxL, s === pOC ? 5 : seatAt(firstOf(s)) === me ? 3 : 4);
      };
      const fitLen = s => h.len[s] + pLen(s);
      // 自分たちの1Mオープンに1NTで答えた手が、敵の割り込みの後に2の代で言ったニュースート（6枚以上）
      const sixAfter1N = i => {
        const c = auction[i];
        if (!isBid(c) || levelOf(c) !== 2 || c[1] === 'N' || !mine(i)) return false;
        const oi = auction.findIndex(x => x !== 'P');
        if (oi < 0 || !mine(oi) || !/^1[HS]$/.test(auction[oi]) || auction[oi + 2] !== '1N' || seatAt(i) !== seatAt(oi + 2) || i <= oi + 2) return false;
        if (c[1] === auction[oi][1] || oppSuits.includes(c[1])) return false;
        if (!auction.slice(oi + 1, i).some((x, j) => !mine(oi + 1 + j) && isBid(x))) return false;
        return firstOf(c[1]) === i;
      };
      // 自分たちの1NTオープンに敵が人工的な2スーター（マルチランディーの2♣・2NT）で入ったときは、3NTにストッパーを求めない
      //   （1NTのオープナーはたいてい止めている。私の判断）
      const o1 = auction.findIndex(c => c !== 'P');
      const artTwo = auction[o1] === '1N' && mine(o1) && /^(2C|2N)$/.test(auction[o1 + 1] || '');
      const stopAll = artTwo || oppSuits.every(s => h.stopper(s));
      const gameNeed = s => (s === 'N' || isMaj(s)) ? 25 : 28;
      const pts = pForced ? `（自分${fmt(h.adj)}点＋パートナーは自分のダブルへの強制された答え（0点のこともある）なので${fmt(pMin)}点くらいと見積もる）` : `（自分${fmt(h.adj)}点＋パートナーの最低${fmt(pMin)}点）`;
      // 自分がウィーク2・プリエンプトをオープンし、パートナーがまだビッドしていなければ、もう競らない（手を伝え終えている）
      {
        const myFirstBid = auction.find((c, i) => isBid(c) && seatAt(i) === me);
        const myFirstIdx = auction.findIndex((c, i) => isBid(c) && seatAt(i) === me);
        const firstOurs = auction.findIndex((c, i) => isBid(c) && mine(i));
        const pBid = auction.some((c, i) => c !== 'P' && mine(i) && seatAt(i) !== me);
        if (myFirstBid && myFirstIdx === firstOurs && myFirstIdx === auction.findIndex(c => isBid(c)) && /^([23][DHS]|3C|4[CDHS])$/.test(myFirstBid) && !pBid)
          return out('P', `プリエンプト（${callText(myFirstBid)}）で手を伝え終えていて、パートナーがビッドしていないのでパス`);
      }
      // レスポンシブ・ダブル：敵のオープン-自分のオーバーコール-敵のレイズ-パートナーのダブル（パートナーの最初の行動）
      //   ＝自分のスートにフィットがなく、アンビッドのスートか強さ。自分の手を決める（6枚以上のメジャー→アンビッドの4枚以上→NT→5枚以上のリビッド）
      if (n >= 2 && auction[n - 1] === 'P' && auction[n - 2] === 'X' && mine(n - 2) && myFirst >= 0 && pFirst === n - 2) {
        const oi = auction.findIndex(c => c !== 'P'), O = auction[oi][1], my = auction[myFirst], ri = n - 3;
        const raisedO = !mine(oi) && myFirst > oi && isBid(my) && my[1] !== 'N' && my[1] !== O && isBid(auction[ri]) && auction[ri][1] === O && !mine(ri)
          && auction.slice(myFirst + 1, ri).every(c => c === 'P' || (isBid(c) && c[1] === O));
        if (raisedO) {
          const Z = my[1], pm = levelOf(auction[ri]) === 3 ? 10 : 12, tt = h.adj + pm, pp = `（自分${fmt(h.adj)}点＋パートナーの最低${pm}点）`;
          const unbid = SUITS.filter(x => x !== O && x !== Z && h.len[x] >= 4).sort((a, b) => (isMaj(b) - isMaj(a)) || h.len[b] - h.len[a]);
          const bidAt = (x, need) => { const c = cheapOf(x); if (!c) return null; return tt >= need && okA(gameCall(x)) ? gameCall(x) : c; };
          if (h.len[Z] >= 6 && isMaj(Z)) { const c = bidAt(Z, 25); if (c) return out(c, `パートナーのレスポンシブ・ダブル（フィットなし・アンビッドのスートか強さ）に、${T(Z)}${h.len[Z]}枚なので${callText(c)}${pp}`); }
          for (const x of unbid) { const c = bidAt(x, isMaj(x) ? 25 : 28); if (c && levelOf(c) <= (tt >= 25 ? 5 : 4)) return out(c, `パートナーのレスポンシブ・ダブルに、アンビッドの${T(x)}${h.len[x]}枚があるので${callText(c)}${pp}`); }
          if (h.stopper(O) && tt >= 25 && okA('3N')) return out('3N', `パートナーのレスポンシブ・ダブルに、${T(O)}のストッパーがあり合わせて25点以上${pp}なので3NT`);
          if (h.len[Z] >= 6) { const c = bidAt(Z, 28); if (c) return out(c, `パートナーのレスポンシブ・ダブルに、${T(Z)}${h.len[Z]}枚なので${callText(c)}${pp}`); }
          if (h.len[O] >= 4) return out('P', `パートナーのレスポンシブ・ダブルに、${T(O)}が${h.len[O]}枚あるのでパス（ペナルティにする）`);
          const c = cheapOf(Z); if (c && levelOf(c) <= 3) return out(c, `パートナーのレスポンシブ・ダブルに、ほかに言うことがないので${T(Z)}のリビッド（${callText(c)}）`);
          return out('P', 'パートナーのレスポンシブ・ダブルに、言えるビッドがないのでパス');
        }
      }
      // 自分のオーバーコールに、パートナー（最初の行動）が敵のオープンのスートをキュービッド＝サポートのあるインビテーション以上：
      //   最低限ならオーバーコールのスートの一番安い代、余裕があれば（合わせて25点以上）ゲーム
      {
        const oi = auction.findIndex(c => c !== 'P');
        const my = myFirst >= 0 ? auction[myFirst] : null, pc = auction[n - 2];
        if (oppOpened && n >= 2 && auction[n - 1] === 'P' && pFirst === n - 2 && pFirst === myFirst + 2 && isBid(pc) && !mine(oi) && my && isBid(my) && myFirst > oi
          && my[1] !== 'N' && !oppSuits.includes(my[1]) && pc[1] === auction[oi][1] && auction.slice(myFirst + 1).filter((c, k) => mine(myFirst + 1 + k) && seatAt(myFirst + 1 + k) === me).every(c => c === 'P')) {
          const Z = my[1], g = gameCall(Z), c = cheapOf(Z), tt = h.adj + 10;
          if (tt >= 25 && okA(g)) return out(g, `パートナーのキュービッド（${T(Z)}のサポートがあるインビテーション以上）に、余裕がある（自分${fmt(h.adj)}点＋パートナーの最低10点）のでゲーム`);
          if (c) return out(c, `パートナーのキュービッド（${T(Z)}のサポートがあるインビテーション以上）に、最低限なので${callText(c)}`);
        }
      }
      // パートナーのダブルはペナルティとしてパス
      //   （パートナーの最初の行動のダブル＝ネガティブ・テイクアウトの意味が残る2の代以下は除く。その後に敵がビッドしたときも除く）
      if (n >= 2 && auction[n - 1] === 'P' && auction[n - 2] === 'X' && mine(n - 2)) {
        const pFirstAct = auction.findIndex((c, i) => c !== 'P' && mine(i) && seatAt(i) !== me) === n - 2;
        if (!pFirstAct || (lb && levelOf(lb) >= 3)) return out('P', 'パートナーのダブル（ペナルティ）なのでパス');
      }
      // 自分たちのダブルに敵がリダブルし、パートナーがパスした（守りたい）：パス
      if (n >= 3 && auction[n - 2] === 'P' && auction.slice(li + 1).includes('XX')) {
        const xi = auction.lastIndexOf('X'), xxi = auction.lastIndexOf('XX');
        if (xi > li && mine(xi) && xxi > xi && n - 2 > xxi) return out('P', '自分たちのダブルに敵がリダブルし、パートナーがパスした（守りたい）のでパス');
      }
      // 自分たちがゲームに達した後に敵がさらにビッド（セーブ）：合わせて22点以上ならダブル
      if (ourLast && levelOf(ourLast) >= gameLevel(ourLast[1]) && lastByOpp) {
        if (okA('X') && (tot >= 25 || h.adj >= 16) && (lb[1] === 'N' || h.len[lb[1]] >= 2)) return out('X', `自分たちのゲームの上に敵がビッドした（セーブ）。合わせて25点以上${pts}、または自分が16点以上あり、敵のスートが2枚以上なのでペナルティ・ダブル`);
        return out('P', '自分たちのゲームの上に敵がビッドした。ダブルするほどの強さがないのでパス（パートナーに任せる）');
      }
      // そのビッドが（敵のスート以外の）ナチュラルなビッドか
      const natural = c => {
        if (!isBid(c)) return false;
        const s = c[1];
        // ステイマン・トランスファーなどの人工的なビッドは、ナチュラルとして扱わない（言えなくても上の代に上げない）
        if (s !== 'N' && !shownSuits(auction.concat(c), dealer, auction.length).includes(s)) return false;
        if (s === 'N') return stopAll;
        if (oppSuits.includes(s)) return false;
        return h.len[s] >= 4 || (h.len[s] >= 3 && fitLen(s) >= 8);
      };
      // その代まで競ってよいか（トータルトリックの考え方：フィットの枚数−6の代まで。ゲームは点数が必要）
      const affordable = c => {
        const s = c[1], lv = levelOf(c);
        if (lv >= gameLevel(s)) return tot >= gameNeed(s);
        if (s === 'N') return tot >= 23;
        return lv <= Math.max(2, fitLen(s) - 6) || (lv <= 3 && tot >= 23);
      };
      // 競り合いの判断（フリーランのルールが使えないとき）
      const compete = (tag) => {
        // 最後のビッドが自分たちのもの（敵がパスで止まっている）なら、ゲームに届く強さのときだけ動く
        const onlyGame = !lastByOpp;
        // パートナーがダブル2回の後に、自分のスート（強制された答え）を3の代に上げた（敵はパス）＝招待：5点以上か、キーカードとショートがあれば受ける
        {
          const pX = auction.filter((c, i) => mine(i) && seatAt(i) !== me && c === 'X').length;
          const lc = ol >= 0 ? auction[ol] : null;
          if (!lastByOpp && pX >= 2 && lc && seatAt(ol) !== me && isBid(lc) && isMaj(lc[1]) && levelOf(lc) === 3 && auction.some((c, i) => mine(i) && seatAt(i) === me && isBid(c) && c[1] === lc[1])) {
            const t = lc[1], g = gameCall(t);
            const kc = SUITS.filter(x => h.hand[x].includes('A')).length + (h.hand[t].includes('K') ? 1 : 0);
            const short = SUITS.some(x => x !== t && !oppSuits.includes(x) && h.len[x] <= 1);
            if ((h.adj >= 5 || (kc >= 1 && short)) && okA(g)) return out(g, `${tag}パートナーの${callText(lc)}はダブル2回の後の招待（パートナーは19〜21点くらい）。${h.adj >= 5 ? `5点以上（${fmt(h.adj)}点）` : 'キーカードとショート'}があるので${callText(g)}`);
            return out('P', `${tag}パートナーの${callText(lc)}はダブル2回の後の招待。5点未満（${fmt(h.adj)}点）なのでパス`);
          }
        }
        // パートナーがダブル2回の後に自分のスートでゲーム：2♣オープンよりさらに強い手。
        //   キーカード（4枚のAと切り札のK）が1枚以上あり、示した枚数より多いサポートか、サイドのスートのショート（敵のスート以外）があればスラム
        {
          const pCalls = auction.map((c, i) => ({ c, i })).filter(x => mine(x.i) && seatAt(x.i) !== me && x.c !== 'P');
          const last = pCalls[pCalls.length - 1];
          if (!lastByOpp && last && last.i === ol && pCalls.filter(x => x.c === 'X').length >= 2 && isBid(last.c) && last.c[1] !== 'N'
            && levelOf(last.c) >= gameLevel(last.c[1]) && levelOf(last.c) <= 5) {
            const t = last.c[1], myBidT = auction.findIndex((c, i) => mine(i) && seatAt(i) === me && isBid(c) && c[1] === t);
            if (myBidT >= 0) {
              const kc = SUITS.filter(x => h.hand[x].includes('A')).length + (h.hand[t].includes('K') ? 1 : 0);
              const shownLen = 4, extra = h.len[t] > shownLen;
              const short = SUITS.find(x => x !== t && !oppSuits.includes(x) && h.len[x] <= 1);
              const slamC = '6' + t;
              const why = `パートナーはダブル2回の後に${callText(last.c)}で、2♣オープンよりさらに強い手を示した。`;
              if (kc >= 1 && (extra || short) && okA(slamC))
                return out(slamC, `${tag}${why}キーカード${kc}枚と${extra ? `${T(t)}${h.len[t]}枚（示した${shownLen}枚より多いサポート）` : `${T(short)}のショート`}があるのでスラム（${callText(slamC)}）`);
              return out('P', `${tag}${why}キーカード1枚と余分なサポートかショートがあればスラムだが、${kc ? '余分なサポートもショートもない' : 'キーカードがない'}のでパス`);
            }
          }
        }
        // 自分たちの1Mオープンにパートナーが1NTと答え、敵が割り込んだ後にパートナーが2の代で言ったニュースート＝6枚以上
        //   （5枚で6〜12点なら1NTの後にわざわざ言わない）。敵が止まっていれば、オープナーはダミーポイントで招待・ゲームを決める
        if (!lastByOpp && ol >= 0 && sixAfter1N(ol)) {
          const t = auction[ol][1], g = gameCall(t), c3 = cheapOf(t);
          if (seatAt(ol) !== me && h.len[t] >= 2) {
            const dpS = h.dp(t, 6);
            if (dpS >= 19 && okA(g)) return out(g, `${tag}パートナーの${callText(auction[ol])}は${T(t)}6枚以上（1NTの後に言ったスート）。${h.len[t]}枚のサポートでダミーポイント${fmt(dpS)}点なのでゲーム`);
            if (dpS >= (h.len[t] >= 3 ? 13 : 15) && c3 && levelOf(c3) === 3 && rankOf(c3) < rankOf(g))
              return out(c3, `${tag}パートナーの${callText(auction[ol])}は${T(t)}6枚以上（1NTの後に言ったスート）。${h.len[t]}枚のサポートでダミーポイント${fmt(dpS)}点なので${callText(c3)}で招待`);
          }
        }
        // 自分が1NTの後に言った6枚のスートを、パートナーが3の代に上げた（敵はパス）＝招待：上の方なら受ける
        if (!lastByOpp && ol >= 0 && seatAt(ol) !== me && isBid(auction[ol]) && levelOf(auction[ol]) === 3) {
          const t = auction[ol][1], mi = auction.findIndex((c, i) => mine(i) && seatAt(i) === me && isBid(c) && c[1] === t);
          if (mi >= 0 && sixAfter1N(mi) && isMaj(t)) {
            const g = gameCall(t);
            if (h.adj >= 9 && okA(g)) return out(g, `${tag}パートナーの${callText(auction[ol])}は招待。1NT（6〜12点）の上の方（${fmt(h.adj)}点）なので${callText(g)}`);
            return out('P', `${tag}パートナーの${callText(auction[ol])}は招待。1NT（6〜12点）の下の方（${fmt(h.adj)}点）なのでパス`);
          }
        }
        // フィットしたスート（メジャー優先、長い方）
        const fits = SUITS.filter(s => pSuits.includes(s) && fitLen(s) >= 8 && h.len[s] >= 3).sort((a, b) => fitLen(b) - fitLen(a) || (isMaj(b) - isMaj(a)));
        // パートナーのオーバーコールにまだ自分が何も言っていない：サポートのあるインビテーション以上（ダミーポイント10点以上）は、
        //   敵のオープンのスートのキュービッド（ゲームより下で使えるとき）
        if (pOC && lastByOpp && h.len[pOC] >= (isMaj(pOC) ? 3 : 4) && !auction.some((c, i) => c !== 'P' && seatAt(i) === me)) {
          const dp = h.dp(pOC, 5), oS = auction[oi0][1], cue = cheapOf(oS), g = gameCall(pOC);
          if (dp >= 10 && tot < 25 && cue && levelOf(cue) <= 3 && rankOf(cue) < rankOf(g)) return out(cue, `${tag}パートナーの${T(pOC)}（オーバーコール）に${h.len[pOC]}枚のサポートがあり、インビテーション以上の強さ（ダミーポイント${fmt(dp)}点）なので、敵のオープンのスートのキュービッド（${callText(cue)}）`);
        }
        for (const s of fits) {
          // パートナーの答えが強制（0点のこともある）でも、自分だけで2♣オープン以上の強さ（22点以上）があり9枚以上のフィットならゲーム
          if (pForced && h.adj >= 22 && fitLen(s) >= 9 && okA(gameCall(s)) && levelOf(cheapOf(s)) <= gameLevel(s))
            return out(gameCall(s), `${tag}パートナーの${T(s)}は自分のダブルへの答え（0点のこともある）だが、自分だけで2♣オープン以上の強さ（${fmt(h.adj)}点）があり、${T(s)}に${fitLen(s)}枚以上のフィットがあるのでゲーム（${callText(gameCall(s))}）`);
          // ダブル2回の後のゲームは2♣オープンより強い手（22点以上）を示すので、それより弱ければメジャーは3の代で招待にとどめる
          if (pForced && dblTwice && h.adj < 22) {
            const c3 = cheapOf(s);
            if (isMaj(s) && tot >= gameNeed(s) && c3 && levelOf(c3) === 3 && rankOf(c3) < rankOf(gameCall(s)))
              return out(c3, `${tag}${T(s)}に${fitLen(s)}枚以上のフィット。ダブル2回の後のゲームは2♣オープンより強い手（22点以上）を示すので、${fmt(h.adj)}点では${callText(c3)}で招待`);
          } else if (tot >= gameNeed(s) && okA(gameCall(s)) && levelOf(cheapOf(s)) <= gameLevel(s)) return out(gameCall(s), `${tag}${T(s)}に${fitLen(s)}枚以上のフィットがあり、ゲームの強さ${pts}があるので${callText(gameCall(s))}`);
          const c = cheapOf(s);
          if (c && !onlyGame && h.adj >= 6 && affordable(c) && !(ourLast && ourLast[1] === s && levelOf(ourLast) >= levelOf(c)))
            return out(c, `${tag}${T(s)}に${fitLen(s)}枚以上のフィットがあるので、トータルトリックの考え方で${callText(c)}まで競る`);
        }
        // NT：ゲームの強さで敵のスートのストッパーがあれば3NT
        if (fits.every(s => !isMaj(s)) && stopAll && tot >= 25 && okA('3N')) return out('3N', `${tag}敵のスートのストッパーがあり、ゲームの強さ${pts}があるので3NT${fits.length ? '（マイナーのフィットより3NT）' : ''}`);
        // ペナルティ・ダブル：敵のスートに4枚以上でストッパー、合わせて22点以上、フィットなし
        const honors = s => (h.hand[s].match(/[AKQJ]/g) || []).length;
        if (lastByOpp && lb[1] !== 'N' && oppSuits.includes(lb[1]) && okA('X') && !fits.length && h.len[lb[1]] >= 4 && honors(lb[1]) >= 2 && h.stopper(lb[1]) && h.adj >= 10 && tot >= 24)
          return out('X', `${tag}敵の${T(lb[1])}に${h.len[lb[1]]}枚でオナー2枚以上、合わせて24点以上${pts}・フィットもないのでペナルティ・ダブル`);
        // 強い手（補正込み18点以上）：敵が競り上げても、自分の良いスート（5枚以上でAKQのうち2枚以上）を示す。22点以上のメジャーはゲーム
        //   （例：2♦-(X)-3♦-(P)-(P) で ♠AKQJ92 の24点。パートナーが弱くてもパスしない）
        //   パートナーがパスしかしていないときだけ（パートナーのスート・ダブルがあれば、それを中心に考える）
        if (lastByOpp && h.adj >= 18 && auction.every((c, i) => !(mine(i) && seatAt(i) !== me) || c === 'P')) {
          const G = SUITS.filter(s => !oppSuits.includes(s) && h.len[s] >= 5 && h.top3(s) >= 2).sort((a, b) => h.len[b] - h.len[a] || (isMaj(b) - isMaj(a)))[0];
          if (G) {
            const c = cheapOf(G), g = gameCall(G);
            if (isMaj(G) && h.adj >= 22 && h.len[G] >= 6 && okA(g) && c && levelOf(c) <= 4) return out(g, `${tag}${T(G)}の良い${h.len[G]}枚がある強い手（${fmt(h.adj)}点）なので、パートナーが弱くても${callText(g)}`);
            if (c && levelOf(c) <= 3) return out(c, `${tag}${T(G)}の良い${h.len[G]}枚がある強い手（${fmt(h.adj)}点）なので、敵が競り上げても${callText(c)}で示す`);
          }
        }
        // 自分の長いスート（6枚以上）
        // 自分が一度パスしていれば、敵のスートでも6枚以上ならナチュラルに言える（強いキュービッドとは取られない）
        const L = SUITS.filter(s => (!oppSuits.includes(s) || natOpp(s)) && h.len[s] >= 6).sort((a, b) => h.len[b] - h.len[a])[0];
        if (L && h.adj >= 8 && !onlyGame) {
          const c = cheapOf(L);
          if (c && levelOf(c) < gameLevel(L) && levelOf(c) <= h.len[L] - 4 && !(ourLast && ourLast[1] === L && levelOf(ourLast) >= levelOf(c) - 0 && fitLen(L) < 9 && levelOf(c) > 2))
            return out(c, `${tag}${T(L)}${h.len[L]}枚なので${callText(c)}で競る`);
        }
        // インビテーション以上の強さがあれば、敵の介入にパスしない（パートナーがオープンし、自分がまだ何も言っていないとき）：値のダブル
        if (!oppOpened && lastByOpp && pFirst >= 0 && pFirst === auction.findIndex(c => c !== 'P') && !auction.some((c, i) => i > pFirst && seatAt(i) === me)) {
          const po = auction[pFirst], inv = po === '1N' ? 8 : /^1/.test(po) ? 11 : 15;
          if (h.adj >= inv && okA('X')) return out('X', `${tag}インビテーション以上の強さ（${fmt(h.adj)}点）があるので、敵の介入にパスせずダブル（強さを示す）`);
        }
        // パートナーのダブルに敵がリダブル：パスしてもパートナーにもう一度順番が回る（ダブルは生きている）
        if (auction[n - 1] === 'XX' && auction[n - 2] === 'X') return out('P', `${tag}パートナーのダブルに敵がリダブルした。パスしてもパートナーにもう一度順番が回るので、特に示すものがなければパス`);
        return out('P', `${tag}競り合いで動けるフィット・強さ・長いスートがないのでパス`);
      };
      // 自分たちの流れにパスが入っている（敵の割り込みでパスした後）はフリーランのルールが使えないので競り合いの判断
      if (oppOpened || seq.slice(1).some(c => c === 'P' || c === 'X' || c === 'XX')) return compete('');
      // 自分たちの1NT・2NTオープンの直後に敵がスート・NTで割り込み、レスポンダーが3の代より下でビッドした流れ：
      //   そのビッドはナチュラル（トランスファー・ステイマンは使っていない）なので、割り込みがない流れ（1NT-2♥＝トランスファーなど）に置き換えず、競り合いの判断にする
      //   （3の代以上のビッドは割り込みがなくても同じ意味なので、置き換えてよい）
      {
        const o1i = auction.findIndex(c => c !== 'P');
        if (o1i >= 0 && mine(o1i) && /^[12]N$/.test(auction[o1i])) {
          const ri = auction.findIndex((c, i) => i > o1i && mine(i) && seatAt(i) !== seatAt(o1i) && c !== 'P');
          if (ri >= 0 && isBid(auction[ri]) && levelOf(auction[ri]) < 3 && auction.slice(o1i + 1, ri).some((c, k) => !mine(o1i + 1 + k) && isBid(c))) return compete('');
        }
      }
      let r = null;
      try { r = pipeline(); } catch (e) { r = null; }
      if (!r) return compete('');
      const c = r.call, base = `（割り込みがなければ${callText(c)}：${r.why}）`;
      if (c === 'P') {
        const x = compete('');
        return x.call === 'P' ? out('P', `割り込みがなくてもパスの手なのでパス${base}`) : { ...x, why: x.why + base };
      }
      // RKCB（4NT）の後のQアスク・Kアスクとその答えは、敵が割り込んでも約束どおり使う（決めた切り札でプレイするため）
      if (ctx.slam && ctx.slam.rk && r.ruleId === 'slam' && okA(c)) return r;
      // 1NTリビッドの後の2NT（3♣を強制）とその答えの3♣：敵がダブルしただけ（ビッドしていない）なら約束どおり使う。敵がビッドしていれば使わない
      const puppet = (c === '2N' && nt1Seq(seq)) || (c === '3C' && nt1Ext('2N')(seq));
      if (puppet) {
        if (okA(c) && !auction.some((x, i) => !mine(i) && isBid(x))) return { ...r, why: `敵はダブルしただけなので約束どおり${callText(c)}：${r.why}`, ruleId: r.ruleId || 'late' };
        if (c === '2N') { const x = compete('2NT（3♣を強制）は、敵がビッドした後は使わない。'); return { ...x, why: x.why + base }; }
      }
      if (natural(c)) {
        if (okA(c)) return { ...r, why: `敵が割り込んだが、ナチュラルなビッドなのでフリーランと同じく${callText(c)}：${r.why}`, ruleId: r.ruleId || 'late' };
        const c2 = cheapOf(c[1]);
        if (c2 && levelOf(c2) - levelOf(c) <= 1 && affordable(c2)) return out(c2, `敵の割り込みで${callText(c)}が言えないので、同じ${c[1] === 'N' ? 'NT' : T(c[1])}の一番安い${callText(c2)}${base}`);
        const x = compete(`${callText(c)}が言えず、${c2 ? callText(c2) + 'は上げすぎ。' : ''}`);
        return { ...x, why: x.why + base };
      }
      // パートナーのトランスファーで示したスートへの完了（敵が人工的なビッドで示したスートでも、パートナーの本当のスート）
      if (isBid(c) && c[1] !== 'N' && okA(c) && auction.some((x, i) => mine(i) && seatAt(i) !== me && shownSuits(auction, dealer, i).includes(c[1]) && x[1] !== c[1]))
        return { ...r, why: `敵が割り込んだが、パートナーがトランスファーで${T(c[1])}を示しているので${callText(c)}：${r.why}`, ruleId: r.ruleId || 'late' };
      // 人工的なビッドか：割り込みがない流れ（自分たちのビッドの間に敵のパスを入れたもの）で、そのスートを示すかどうかで判断する
      const A2 = seq.flatMap(x => [x, 'P']), d2 = seq.length % 2 === 0 ? me : SEATS[(SEATS.indexOf(me) + 2) % 4];
      const artificial = isBid(c) && c[1] !== 'N' && !shownSuits(A2.concat(c), d2, A2.length).includes(c[1]);
      const x = compete(isBid(c) && c[1] !== 'N' && oppSuits.includes(c[1]) ? `${callText(c)}は敵のスートなので使えない。` : isBid(c) && c[1] === 'N' ? '敵のスートのストッパーがないのでNTは言わない。'
        : artificial || !isBid(c) ? `${callText(c)}は人工的なビッドなので、敵が割り込んだ後は使わない。` : `${callText(c)}は${T(c[1])}が${h.len[c[1]]}枚だけで、敵が割り込んだ流れではそのまま使えない。`);
      return { ...x, why: x.why + base };
    }
    return { pick };
  })();

  const ADV = (() => {
    const T = s => JA_SUIT[s];
    function pick(h, info, ok, cheapOf) {
      const { O, oc, Z, R } = info, v = h.adj;
      const P = why => ({ call: 'P', why });
      const B = (call, why) => call && ok(call) ? { call, why } : null;
      const lvOC = levelOf(oc);
      // 示されたスート：オープン・オーバーコール・敵の応答（ナチュラルなスート、またはネガティブ・ダブルのアンビッドのメジャー）
      const rSuit = isBid(R) && R[1] !== 'N' ? R[1] : null;
      const raised = rSuit === O;
      const shown = new Set([O, Z]);
      if (rSuit) shown.add(rSuit);
      if (R === 'X') for (const M of ['H', 'S']) if (!shown.has(M)) shown.add(M);
      const unbidS = SUITS.filter(s => !shown.has(s));
      // ジャンプしていないオーバーコール（1の代、または敵のスートより下のスートの2の代）
      const simpleOC = lvOC === 1 || (lvOC === 2 && rankOf('1' + Z) < rankOf('1' + O));
      const caseA = (lvOC === 1 && (raised || R === '1N')) || (lvOC === 2 && simpleOC && raised && levelOf(R) === 3); // 敵がレイズか1NT（2の代のオーバーコールは3の代のレイズ）
      const fourth = shown.size === 3 ? unbidS[0] : null;
      const caseB = fourth && isMaj(fourth);                          // 4thスートがメジャー
      const caseC = fourth && !isMaj(fourth);                         // 4thスートがマイナー
      const dbl = R === 'X' ? 'XX' : 'X';
      const cue = cheapOf(O);
      const supNeed = isMaj(Z) ? 3 : (lvOC >= 2 ? 3 : 4);
      const dp = h.dp(Z, 5);
      const stopO = h.stopper(O), stopR = !rSuit || rSuit === O || h.stopper(rSuit);
      let r;
      // (c) 4thスートがマイナー：パートナーのスートにAKQのどれかを持つちょうど3枚のサポート（シングルレイズの強さ）
      if (caseC && h.len[Z] === 3 && /[AKQ]/.test(h.hand[Z]) && dp >= 6 && dp < 10.5
        && (r = B(dbl, `パートナーの${T(Z)}にAKQのどれかを持つちょうど3枚のサポートで、シングルレイズくらいの強さなので${callText(dbl)}（ディフェンスで攻めるスートを明確にする）`))) return r;
      const majFirst = !isMaj(Z);
      const tryMaj = () => {
      // (b) 4thスートがメジャー：ダブル＝そのメジャー4枚以上（上限なし）。1の代で言えるなら1M＝5枚以上、2の代以上の6枚以上の弱い手はto play
      if (caseB) {
        const F = fourth, c = cheapOf(F);
        if (h.len[F] >= 5 && c && levelOf(c) === 1 && v >= 8 && (r = B(c, `${T(F)}5枚以上なので1${SYM[F]}（4枚ちょうどならダブル）`))) return r;
        if (h.len[F] >= 6 && v < 10.5 && c && levelOf(c) >= 2 && levelOf(c) <= 3 && (r = B(c, `${T(F)}6枚以上でインビテーション未満なので、to playの${callText(c)}`))) return r;
        if (h.len[F] >= 4 && v >= (c && levelOf(c) >= 2 ? 8 : 6) && (r = B(dbl, `アンビッドの${T(F)}4枚以上なので${callText(dbl)}（強さの上限なし）`))) return r;
      }
      // (a) パートナーが1の代でオーバーコールし、敵がレイズか1NT：ダブル＝アンビッドの2スーター（理想は4-4以上）
      if (caseA && unbidS.length === 2) {
        const [A, Bs] = unbidS;
        const lvl = Math.max(levelOf(cheapOf(A) || '7N'), levelOf(cheapOf(Bs) || '7N'));
        const need = lvl <= 2 ? 8 : lvl === 3 ? 10 : 12;
        const both = h.len[A] >= 4 && h.len[Bs] >= 4;
        const shape = both && h.len[A] + h.len[Bs] >= 9;                       // 5-4以上なら点が足りなくても
        const maj4 = unbidS.find(s => isMaj(s) && h.len[s] >= 4);
        if (((both && v >= need) || (shape && v >= need - 2) || (maj4 && v >= need))
          && (r = B(dbl, both ? `アンビッドの${T(A)}と${T(Bs)}の${h.len[A]}-${h.len[Bs]}で、${lvl}の代に必要な強さ${shape && v < need ? 'には少し足りないが形が良い' : `（${need}点以上）がある`}のでダブル` : `示すべき${T(maj4)}4枚以上と点数（${need}点以上）があるのでダブル`))) return r;
      }
        return null;
      };
      if (majFirst && (r = tryMaj())) return r;
      // サポート
      if (h.len[Z] >= supNeed) {
        if (dp >= 10.5) {
          if (cue && rankOf(cue) < rankOf(gameCall(Z)) && (r = B(cue, `パートナーの${T(Z)}にサポートがあり、インビテーション以上（ダミーポイント${fmt(dp)}点）なので、オープンされた敵のスートのキュービッド（${callText(cue)}）`))) return r;
          if ((r = B(gameCall(Z), `パートナーの${T(Z)}にサポートがあり、インビテーション以上。キュービッドがゲームを超えるのでゲーム`))) return r;
        }
        const single = cheapOf(Z);
        if (h.len[Z] >= 4 && dp < 8) {
          const j = single && levelOf(single) + 1 <= 4 ? (levelOf(single) + 1) + Z : null;
          if (j && (r = B(j, `パートナーの${T(Z)}に4枚以上のサポートがあり弱いので、ジャンプのプリエンプティブ・レイズ（${callText(j)}）`))) return r;
        }
        // メジャー：4枚以上のサポートで8〜10点は、3Mより下のジャンプしたニュースート（1♦-(1♠)-2♦-3♥ など）
        if (isMaj(Z) && h.len[Z] >= 4 && dp >= 8) {
          const fj = SUITS.filter(x => x !== Z && x !== O && x !== rSuit).map(x => { const c = cheapOf(x); return c ? (levelOf(c) + 1) + x : null; })
            .filter(c => c && ok(c) && rankOf(c) < rankOf('3' + Z)).sort((a, b) => rankOf(a) - rankOf(b))[0];
          if (fj && (r = B(fj, `パートナーの${T(Z)}に4枚以上のサポートがあり8〜10点（ダミーポイント${fmt(dp)}点）なので、3${SYM[Z]}より下のジャンプしたニュースート（${callText(fj)}）`))) return r;
        }
        if (dp >= 6 && single && levelOf(single) <= 3 && (r = B(single, `パートナーの${T(Z)}にサポートがあり、6〜10点（ダミーポイント${fmt(dp)}点）なのでシングルレイズ`))) return r;
        // 競り上がって4の代以上でしかレイズできないとき：4枚以上のサポート（か強い3枚）なら、ほかのスートより先にレイズ
        //   ただし守りの強い平らな手（12点以上でシングルトン・ボイドがない）は、5の代に上がらずダブル
        if (single && levelOf(single) >= 5 && h.rawHcp >= 12 && SUITS.every(x => h.len[x] >= 2) && (r = B(R === 'X' ? null : 'X', `パートナーの${T(Z)}にサポートはあるが、守りの強い平らな手（${h.rawHcp}点）なので5の代に上がらずダブル`))) return r;
        if (single && levelOf(single) >= 4 && levelOf(single) <= 5 && (h.len[Z] >= 4 || dp >= 10) && dp >= 6
          && (r = B(single, `パートナーの${T(Z)}に${h.len[Z]}枚のサポートがある（ダミーポイント${fmt(dp)}点）ので、ほかのスートより先に${callText(single)}`))) return r;
      }
      if (!majFirst && (r = tryMaj())) return r;
      // 敵がレイズして3の代以上：パートナーのスートにフィットがなく（2枚以下）、強さがある手は、パスせずに動く
      //   （パスト・ハンドでも10点あれば、パートナーのオーバーコールと合わせて競る強さがある）
      //   ストッパーがあり13点以上→3NT、それ以外の強さ（10点以上）→レスポンシブ・ダブル（アンビッドのスートか強さ。パートナーが決める）
      //   （ジャンプしていないオーバーコールに、敵が3の代でレイズしたときだけ。プリエンプトのオーバーコールや4の代のレイズでは使わない）
      if (raised && simpleOC && h.len[Z] <= 2 && rSuit && levelOf(R) === 3) {
        const need = 10;
        if (stopO && v >= 13 && (r = B('3N', `パートナーの${T(Z)}にフィットはないが、${T(O)}のストッパーがあり13点以上（${fmt(v)}点）なので3NT`))) return r;
        if (v >= need && (r = B(dbl, `パートナーの${T(Z)}にフィットはないが、競る強さ（${fmt(v)}点）があるのでレスポンシブ・ダブル（アンビッドのスートか強さを示す。パートナーが決める）`))) return r;
      }
      // 1の代のニュースート：ナチュラル4枚以上・8点以上
      for (const s of SUITS.filter(x => !shown.has(x) || (R === 'X' && x !== O && x !== Z))) {
        const c = cheapOf(s);
        if (c && levelOf(c) === 1 && h.len[s] >= 4 && v >= 8 && !(caseB && s === fourth) && (r = B(c, `${T(s)}4枚以上・8点以上なので1${SYM[s]}（ナチュラル）`))) return r;
      }
      // NT：1NT＝8〜12、2NT＝13〜14、3NT＝15点以上（敵のスートのストッパー）
      if (stopO && stopR) {
        if (v >= 15 && (r = B('3N', `${T(O)}${rSuit && rSuit !== O ? `・${T(rSuit)}` : ''}のストッパーがあり15点以上なので3NT`))) return r;
        if (v >= 13 && v < 15 && (r = B('2N', `ストッパーがあり13〜14点なので2NT`))) return r;
        if (v >= 8 && v < 13 && (r = B('1N', `ストッパーがあり8〜12点なので1NT（オーバーコーラーがオープンの強さならパスできない）`))) return r;
      }
      // 2の代以上のジャンプしていないニュースート＝to play（6枚以上・インビテーション未満）
      for (const s of SUITS.filter(x => !shown.has(x)).sort((a, b) => h.len[b] - h.len[a])) {
        const c = cheapOf(s);
        const longOk = h.len[s] >= 8 || (h.len[s] >= 7 && SUITS.some(x => x !== s && h.len[x] >= 4)); // 8枚以上か7-4なら4・5の代でも
        if (c && levelOf(c) >= 2 && (levelOf(c) <= 3 || (levelOf(c) <= 5 && longOk)) && h.len[s] >= 6 && v < 10.5 && (r = B(c, `${T(s)}${h.len[s]}枚${levelOf(c) >= 4 ? '（十分な長さ）' : '以上'}でインビテーション未満なので、to playの${callText(c)}`))) return r;
      }
      // パートナーのジャンプ・オーバーコール（プリエンプト）のスートが1枚以下：15点未満ならパス（ミスフィット。NTや自分の長いスートがなければ）
      if (!simpleOC && h.len[Z] <= 1 && v < 15) return P(`パートナーのジャンプ・オーバーコール（弱い手）の${T(Z)}が${h.len[Z]}枚のミスフィットで、15点ない（${fmt(v)}点）のでパス`);
      // インビ以上でフィットもストッパーもない：キュービッド（私の判断）
      if (v >= 12 && isMaj(Z)) {
        // パートナーがメジャー：ストッパーがなくてもNT
        const nt = v >= 15 ? '3N' : v >= 13 ? '2N' : (ok('1N') ? '1N' : '2N');
        if ((r = B(nt, `インビテーション以上で、パートナーのメジャーにフィットせずストッパーもないが、${callText(nt)}（${fmt(v)}点）`))) return r;
      }
      if (v >= 12 && cue && levelOf(cue) <= 3 && (r = B(cue, `インビテーション以上の強さだが、パートナーのマイナーにフィットせず${T(O)}のストッパーもないのでキュービッド（${callText(cue)}）`))) return r;
      return P('4番手として、ビッドできる形・強さがないのでパス');
    }
    return { pick };
  })();

  // NTの後の点数：シングルトンのKは1点低く数える（NTでは働きにくい。J942.J87.K.K7653 は1NTにパス）
  const ntPts = h => h.hcp - SUITS.filter(s => h.hand[s] === 'K').length;
  // ===== NTオープン後の仕組み（1NT, 2NT, 2♣-2♦-2NT など共通） =====
  function ntSystem(prefix, lo, hi, L, name) {
    const p = prefix ? prefix + ' ' : '';
    const game = 25 - lo, inv = game - 2, quant = 31 - lo, slam = 33 - lo;
    const mid = (lo + hi) / 2;
    const accept = h => ntPts(h) >= lo + 1;           // 招待を受ける
    const acceptQ = h => ntPts(h) >= hi;              // 4NT（クオンティタティブ）を受ける
    const st = L + 'C', tH = L + 'D', tS = L + 'H'; // ステイマン / トランスファー
    const N2 = L === 2;
    const ntNote = `（${name}は${lo}〜${hi}点）`;
    // --- レスポンス ---
    R(prefix, '4D', h => h.len.H >= 6 && h.len.H >= h.len.S && between(h.dpLong('H', 3), game, quant - 1), { H: [6, 13], hcp: [game, quant - 1] },
      `ハート6枚以上でゲームの点数があるのでテキサス・トランスファー（4♦→4♥）${ntNote}`);
    R(prefix, '4H', h => h.len.S >= 6 && between(h.dpLong('S', 3), game, quant - 1), { S: [6, 13], hcp: [game, quant - 1] },
      `スペード6枚以上でゲームの点数があるのでテキサス・トランスファー（4♥→4♠）${ntNote}`);
    const stOk = h => {
      const four = h.len.H === 4 || h.len.S === 4;
      const five = h.len.H >= 5 || h.len.S >= 5;
      const need = N2 ? inv : game;
      return ntPts(h) >= need && ((four && !five) || (h.len.H >= 4 && h.len.S >= 4));
    };
    R(prefix, st, stOk, { hcp: [N2 ? inv : game, 37] }, `4枚メジャーがあり、${N2 ? '招待' : 'ゲーム'}以上の点数があるのでステイマン${ntNote}`, 1);
    // ウォルシュ・リレー（2NT以上のとき）：3♦→3♥の後の3♠＝3NTへのリレー。3NTの後に
    //   4m＝そのマイナー5枚の5332でスラムトライ（54xxはステイマンなどを使う） / 4♥＝♣6枚以上・4♠＝♦6枚以上でスラムトライ
    const walsh = h => {
      if (L !== 3 || h.len.H >= 5 || h.len.S >= 5) return null;
      const m6 = ['D', 'C'].filter(x => h.len[x] >= 6).sort((a, b) => h.len[b] - h.len[a])[0];
      if (m6) return h.dpLong(m6, 3) >= quant ? { m: m6, long: true } : null;
      const m5 = ['C', 'D'].find(x => h.len[x] === 5);
      if (m5 && h.pattern === '5332' && ntPts(h) + 1 >= quant && ntPts(h) < slam) return { m: m5, long: false };
      return null;
    };
    if (L === 3) {
      RD(prefix, (h, c) => {
        const w = !c.contested && walsh(h);
        return w ? { call: tH, why: `${JA_SUIT[w.m]}${w.long ? h.len[w.m] + '枚' : '5枚の5332'}でスラムの可能性があるので、ウォルシュ・リレーの始め（${callText(tH)}→${L}♥→3♠→3NT）` } : null;
      }, () => null);
    }
    R(prefix, tS, h => h.len.S >= 5 && h.len.S >= h.len.H, { S: [5, 13] }, `スペード5枚以上なのでジャコビー・トランスファー（${callText(tS)}→${L}♠）`, 1);
    R(prefix, tH, h => h.len.H >= 5, { H: [5, 13] }, `ハート5枚以上なのでジャコビー・トランスファー（${callText(tH)}→${L}♥）`, 1);
    if (N2 && prefix !== '1N') R(prefix, '2N', h => between(ntPts(h), inv, game - 1), { hcp: [inv, game - 1], S: [0, 3], H: [0, 3] }, `4枚メジャーがなく${inv}〜${game - 1}点なので2NTで招待${ntNote}`);
    // 2NT以上（20点以上）の後は、5枚以上のスートがあれば1点少なくてもゲーム（T43.98.K8652.J62 で3NT）
    R(prefix, '3N', h => between(ntPts(h) + (L === 3 && SUITS.some(s => h.len[s] >= 5) ? 1 : 0), game, quant - 1), { hcp: [game, quant - 1], S: [0, 4], H: [0, 4] }, `メジャーのフィットを探す必要がなく、ゲームの点数（${game}点以上）があるので3NT${ntNote}`);
    R(prefix, '4N', h => between(ntPts(h), quant, slam - 1) && h.balanced, { hcp: [quant, slam - 1] }, `スラムの可能性があるので4NT（クオンティタティブ＝スラムへの招待）${ntNote}`);
    R(prefix, '6N', h => between(ntPts(h), slam, slam + 3) && h.balanced, { hcp: [slam, slam + 3] }, `合計で33点以上あるので6NT${ntNote}`);
    R(prefix, 'P', h => ntPts(h) < (N2 ? inv : game), { hcp: [0, (N2 ? inv : game) - 1] }, `ゲームの可能性が低いのでパス${ntNote}`);

    // --- ステイマンへの答え ---
    R(p + st, L + 'H', h => h.len.H >= 4, { H: [4, 5] }, 'ステイマンへの答え：ハート4枚あり（スペード4枚の可能性もある）');
    R(p + st, L + 'S', h => h.len.S >= 4, { S: [4, 5], H: [2, 3] }, 'ステイマンへの答え：スペード4枚あり、ハート4枚なし');
    R(p + st, L + 'D', () => true, { S: [2, 3], H: [2, 3] }, 'ステイマンへの答え：4枚メジャーなし');
    // --- ステイマン後のレスポンダー ---
    const afterSt = (ans, fitSuit) => {
      const q = p + st + ' ' + ans;
      if (fitSuit) {
        if (N2) R(q, '3' + fitSuit, h => h.len[fitSuit] >= 4 && between(h.dp(fitSuit, 4), inv, game - 1), { [fitSuit]: [4, 5], hcp: [inv, game - 1] }, `${JA_SUIT[fitSuit]}でフィットが見つかったので3${SYM[fitSuit]}で招待`);
        R(q, '4' + fitSuit, h => h.len[fitSuit] >= 4 && h.dp(fitSuit, 4) >= game, { [fitSuit]: [4, 5], hcp: [game, 37] }, `${JA_SUIT[fitSuit]}でフィットが見つかり、ゲームの点数があるので4${SYM[fitSuit]}`);
      }
      if (N2) R(q, '2N', h => between(ntPts(h), inv, game - 1), { hcp: [inv, game - 1] }, 'メジャーのフィットがなかったので2NTで招待');
      R(q, '3N', h => between(ntPts(h), game, quant - 1), { hcp: [game, quant - 1] }, 'メジャーのフィットがなかったので3NT（もう一方のメジャー4枚を持っている）');
      R(q, '4N', h => between(ntPts(h), quant, slam - 1), { hcp: [quant, slam - 1] }, 'フィットはないがスラムの可能性があるので4NT（クオンティタティブ）');
      R(q, '6N', h => ntPts(h) >= slam, { hcp: [slam, 37] }, '合計33点以上あるので6NT');
      R(q, 'P', () => true, null, 'ゲームの点数がないのでパス');
    };
    afterSt(L + 'D', null);
    afterSt(L + 'H', 'H');
    afterSt(L + 'S', 'S');
    // --- ステイマン後のオープナー ---
    if (N2) {
      R(p + st + ' 2D 2N', '3N', accept, { hcp: [lo + 1, hi] }, '招待を受けるので3NT');
      R(p + st + ' 2D 2N', 'P', () => true, null, '最低点なので招待を断ってパス');
      R(p + st + ' 2H 2N', '4S', h => h.len.S >= 4 && accept(h), { S: [4, 4] }, 'パートナーはスペード4枚を持っているのでスペードのフィット。招待を受けて4♠');
      R(p + st + ' 2H 2N', '3S', h => h.len.S >= 4, { S: [4, 4] }, 'スペードのフィットはあるが最低点なので3♠');
      R(p + st + ' 2H 2N', '3N', accept, null, '招待を受けて3NT');
      R(p + st + ' 2H 2N', 'P', () => true, null, '最低点なのでパス');
      R(p + st + ' 2H 3H', '4H', accept, null, '招待を受けて4♥');
      R(p + st + ' 2H 3H', 'P', () => true, null, '最低点なのでパス');
      R(p + st + ' 2S 2N', '3N', accept, null, '招待を受けて3NT');
      R(p + st + ' 2S 2N', 'P', () => true, null, '最低点なのでパス');
      R(p + st + ' 2S 3S', '4S', accept, null, '招待を受けて4♠');
      R(p + st + ' 2S 3S', 'P', () => true, null, '最低点なのでパス');
    }
    R(p + st + ' ' + L + 'H 3N', '4S', h => h.len.S >= 4, null, 'パートナーはスペード4枚を持っているので4♠に直す');
    for (const a of ['D', 'H', 'S']) {
      R(p + st + ' ' + L + a + ' 4N', '6N', acceptQ, null, '最高点なのでスラムへの招待を受けて6NT');
      R(p + st + ' ' + L + a + ' 4N', 'P', () => true, null, '最高点ではないのでパス');
    }

    // --- トランスファーの完了 ---
    for (const [tr, M] of [[tH, 'H'], [tS, 'S']]) {
      if (N2) R(p + tr, '3' + M, h => h.len[M] >= 4 && ntPts(h) >= hi, { [M]: [4, 5], hcp: [hi, hi] }, `最高点で${JA_SUIT[M]}4枚のサポートがあるのでスーパーアクセプト（3${SYM[M]}）`);
      R(p + tr, L + M, () => true, null, `トランスファーに応じて${L}${SYM[M]}`);
      const done = p + tr + ' ' + L + M;
      if (L === 3 && M === 'H') {
        const w3 = done + ' 3S', w4 = w3 + ' 3N';
        R(done, '3S', h => !!walsh(h), { H: [0, 4], S: [0, 4] }, 'ウォルシュ・リレー：3♠で3NTへのリレー（マイナーでスラムトライをする）', 1);
        R(w3, '3N', () => true, null, 'ウォルシュ・リレーに応じて3NT（強制）');
        const wPick = h => {
          const w = walsh(h);
          if (!w) return null;
          if (w.long) { const call = w.m === 'C' ? '4H' : '4S'; return { call, why: `${JA_SUIT[w.m]}${h.len[w.m]}枚でスラムトライ（${callText(call)}＝${JA_SUIT[w.m]}6枚以上。切り札が決まる）` }; }
          return { call: '4' + w.m, why: `${JA_SUIT[w.m]}5枚の5332でスラムトライ（4${SYM[w.m]}。フィットがなければパートナーは4NTで止める）` };
        };
        RD(w4, (h, c) => c.contested ? null : wPick(h), (call, b) => {
          if (CONTESTED) return null;
          const others = m => Object.fromEntries(SUITS.filter(x => x !== m).map(x => [x, [2, 3]]));
          if (call === '4C' || call === '4D') return { shows: { [call[1]]: [5, 5], ...others(call[1]), bal: true, hcp: [quant - 1, slam - 0.01] }, force: 1 };
          if (call === '4H' || call === '4S') { const m = call === '4H' ? 'C' : 'D'; return { shows: { [m]: [6, 13], hcp: [quant - 1, 37], agree: m, interest: true }, force: 'GF' }; }
          return null;
        });
        for (const m of ['C', 'D']) {
          const q = w4 + ' 4' + m;
          const fitOk = h => ntPts(h) + (h.len[m] - 3) + (h.top3(m) >= 2 ? 1 : 0) >= hi;
          R(q, '6N', h => h.len[m] <= 2 && acceptQ(h) && h.hcp >= hi, null, `${JA_SUIT[m]}は2枚でフィットはないが、最高点なので6NT`);
          R(q, '4N', h => h.len[m] <= 2, null, `${JA_SUIT[m]}が2枚でフィットがないので4NT（サインオフ。RKCBではない）`);
          R(q, '6' + m, fitOk, null, `${JA_SUIT[m]}にフィットがあり、良い手なのでスラム`);
          // フィットがあっても最低点なら、5mより安全な4NTで止める
          R(q, '4N', () => true, null, `${JA_SUIT[m]}にフィットはあるが、良い手ではないので4NTで止める（サインオフ。5${SYM[m]}より1トリック少なくてよい）`);
          for (const e of ['4N', '5' + m, '6' + m, '6N']) R(q + ' ' + e, 'P', () => true, null, 'パートナーが決めたのでパス');
          // ♣6枚以上（4♥）・♦6枚以上（4♠）の後：4NT＝RKCB、5m＝サインオフ（スラムの仕組みより先に見る）
          const lc = m === 'C' ? '4H' : '4S';
          RD(w4 + ' ' + lc, (h, c) => {
            if (c.contested) return null;
            const v = ntPts(h) + (h.len[m] >= 3 ? 1 : 0) + (h.top3(m) >= 1 ? 1 : 0);
            if (v >= lo + 2) return { call: '4N', why: `${JA_SUIT[m]}で切り札が決まった。${h.top3(m) >= 1 ? `${JA_SUIT[m]}にトップの札があり` : ''}スラムを目指せるので4NT（RKCB）` };
            return { call: '5' + m, why: `${JA_SUIT[m]}で切り札が決まったが、良い手ではないので5${SYM[m]}で止める（サインオフ）` };
          }, () => null);
          RULES[RULES.length - 1].pre = true;
          // サインオフ（5m）の後：自分だけでスラムの点数がある強い手（切り札を決めるために使った）は6m
          RD(w4 + ' ' + lc + ' 5' + m, (h, c) => !c.contested && ntPts(h) >= slam ? { call: '6' + m, why: `パートナーはサインオフしたが、自分だけでスラムの点数（${slam}点以上）があるので6${SYM[m]}` } : null, () => null);
          RULES[RULES.length - 1].pre = true;
        }
      }
      if (N2) {
        R(done, '2N', h => h.len[M] === 5 && between(ntPts(h), inv, game - 1), { [M]: [5, 5], hcp: [inv, game - 1] }, `${JA_SUIT[M]}5枚で招待の点数なので2NT`);
        R(done, '3' + M, h => h.len[M] >= 6 && between(h.dpLong(M, 3), inv, game - 1), { [M]: [6, 13], hcp: [inv, game - 1] }, `${JA_SUIT[M]}6枚以上で招待の点数なので3${SYM[M]}`);
      }
      R(done, '3N', h => h.len[M] === 5 && between(ntPts(h), game, quant - 1), { [M]: [5, 5], hcp: [game, quant - 1] }, `${JA_SUIT[M]}5枚でゲームの点数なので3NT（パートナーに4${SYM[M]}か3NTを選んでもらう）`);
      R(done, '4' + M, h => h.len[M] >= 6 && h.dpLong(M, 3) >= game, { [M]: [6, 13], hcp: [game, 37] }, `${JA_SUIT[M]}6枚以上でゲームの点数なので4${SYM[M]}`);
      // 合わせて37点以上なら7NT、33点以上なら6NT（4NTの招待ではなくスラムに直接）
      R(done, '7N', h => h.len[M] === 5 && ntPts(h) >= slam + 4, { [M]: [5, 5], hcp: [slam + 4, 37] }, '合わせて37点以上なので7NT');
      R(done, '6N', h => h.len[M] === 5 && ntPts(h) >= slam, { [M]: [5, 5], hcp: [slam, slam + 3.99] }, '合わせて33点以上なので6NT');
      R(done, '4N', h => h.len[M] === 5 && ntPts(h) >= quant, { [M]: [5, 5], hcp: [quant, slam - 0.01] }, 'スラムの可能性があるので4NT（クオンティタティブ）');
      R(done, 'P', () => true, null, 'ゲームの可能性が低いのでパス（トランスファーでスートを決めた）');
      if (N2) {
        R(p + tr + ' 3' + M, '4' + M, h => ntPts(h) >= inv - 3, null, 'パートナーがスーパーアクセプトしたのでゲームに上がる');
        R(p + tr + ' 3' + M, 'P', () => true, null, '点数がないのでパス');
        R(done + ' 2N', '4' + M, h => h.len[M] >= 3 && accept(h), { [M]: [3, 5], hcp: [lo + 1, hi] }, `${JA_SUIT[M]}3枚以上で招待を受けるので4${SYM[M]}`);
        R(done + ' 2N', '3' + M, h => h.len[M] >= 3, { [M]: [3, 5], hcp: [lo, lo + 0.99] }, `${JA_SUIT[M]}3枚以上あるが最低点なので3${SYM[M]}`);
        R(done + ' 2N', '3N', accept, { [M]: [2, 2], hcp: [lo + 1, hi] }, `${JA_SUIT[M]}2枚で招待を受けるので3NT`);
        R(done + ' 2N', 'P', () => true, { [M]: [2, 2], hcp: [lo, lo + 0.99] }, '最低点なのでパス');
        R(done + ' 3' + M, '4' + M, accept, null, '招待を受けてゲームへ');
        R(done + ' 3' + M, 'P', () => true, null, '最低点なのでパス');
      }
      R(done + ' 3N', '4' + M, h => h.len[M] >= 3, null, `${JA_SUIT[M]}3枚以上あるので4${SYM[M]}を選ぶ`);
      R(done + ' 3N', 'P', () => true, null, `${JA_SUIT[M]}が2枚なので3NTのまま`);
      R(done + ' 4N', '6' + M, h => acceptQ(h) && h.len[M] >= 3, null, '最高点でフィットがあるのでスラム');
      R(done + ' 4N', '6N', acceptQ, null, '最高点なのでスラム');
      R(done + ' 4N', 'P', () => true, null, '最高点ではないのでパス');
    }
    // --- テキサス ---
    R(p + '4D', '4H', () => true, null, 'テキサス・トランスファーに応じて4♥');
    R(p + '4H', '4S', () => true, null, 'テキサス・トランスファーに応じて4♠');
    R(p + '4D 4H', 'P', () => true, null, 'テキサスでゲームに決めたのでパス');
    R(p + '4H 4S', 'P', () => true, null, 'テキサスでゲームに決めたのでパス');
    // --- NTレイズへの対応 ---
    if (N2) {
      R(p + '2N', '3N', accept, null, '招待を受けて3NT');
      R(p + '2N', 'P', () => true, null, '最低点なので招待を断ってパス');
    }
    R(p + '3N', 'P', () => true, null, 'パートナーがゲームを決めたのでパス');
    R(p + '4N', '6N', acceptQ, null, '最高点なのでスラムへの招待を受けて6NT');
    R(p + '4N', 'P', () => true, null, '最高点ではないのでパス');
    R(p + '6N', 'P', () => true, null, 'スラムに決まったのでパス');
  }
  ntSystem('1N', 15, 17, 2, '1NT');
  ntSystem('2N', 20, 21, 3, '2NT');
  ntSystem('2C 2D 2N', 22, 24, 3, '2♣→2NT');
  ntSystem('2C 2H 2N', 22, 24, 3, '2♣→2NT');
  ntSystem('2C 2D 2H 2S 2N', 25, 27, 3, '2♣→コキッシュ→2NT');

  // ===== 1メジャーオープン後 =====
  // 強さはダミーポイント（DP）で数える。サポートがないときはHCP。
  const supDp = (h, c) => h.dp(c.b.M, 5);
  // --- 4枚以上サポート ---
  //   1♥: 2♠=16点以上 / 2NT=強めの6〜8 / 3♣=9〜10 / 3♦=11〜弱めの12 / 3♥=3〜弱めの6
  //       3♠=強めの12〜15（ショートなし）/ 3NT・4♣・4♦=スプリンター（♠・♣・♦が1枚以下、12〜15）
  //   1♠: 2NT / 3♣ / 3♦ / 3♥ / 3♠、3NT=強めの12〜15 / 4♣・4♦・4♥=スプリンター
  const LADDER = {
    H: { gf: '2S', s68: '2N', r910: '3C', r1112: '3D', weak: '3H', s1215: '3S', spl: { S: '3N', C: '4C', D: '4D' } },
    S: { gf: '2N', s68: '3C', r910: '3D', r1112: '3H', weak: '3S', s1215: '3N', spl: { C: '4C', D: '4D', H: '4H' } },
  };
  const sup4 = (h, c) => h.len[c.b.M] >= 4;
  // 4333の4枚サポートはラフバリューがほとんどないので、GFでないレンジでは3枚サポートとして扱う（特に強めの6〜8点は2Mで）
  //   ただしAが2枚以上ある4333は、4枚サポートのレイズ（2M+3＝9〜10点以上）で示す
  const aces = h => SUITS.filter(s => h.hand[s].includes('A')).length;
  const flat4 = (h, M) => h.len[M] === 4 && h.pattern === '4333' && aces(h) < 2;
  const flat4A = (h, M) => h.len[M] === 4 && h.pattern === '4333' && aces(h) >= 2;
  const sup3 = (h, M) => h.len[M] === 3 || flat4(h, M);
  const splSuit = (h, M) => SUITS.filter(o => o !== M && h.len[o] <= 1).sort((a, b) => h.len[a] - h.len[b])[0] || null;
  for (const M of ['H', 'S']) {
    const L = LADDER[M], o = '1' + M, sym = SYM[M], name = JA_SUIT[M];
    // 2NT（強めの6〜8）やそれより強いレイズは、HCPだけで5点以上ある手。足りなければ3M（弱いレイズ）
    const dpOf = h => flat4A(h, M) ? Math.max(h.dp(M, 5), 9) : h.rawHcp >= 5 ? h.dp(M, 5) : Math.min(h.dp(M, 5), 5.99);
    R(o, L.gf, h => h.len[M] >= 4 && dpOf(h) >= 16, { [M]: [4, 13], hcp: [16, 37], agree: M },
      `${name}4枚以上のサポートで16点以上（ダミーポイント）なので${callText(L.gf)}（ゲームフォーシングのレイズ）`, 'GF');
    for (const [short, call] of Object.entries(L.spl)) {
      R(o, call, h => h.len[M] >= 4 && (v => v >= 12.5 && v < 16)(dpOf(h)) && splSuit(h, M) === short, { [M]: [4, 13], [short]: [0, 1], hcp: [12.5, 15.99], agree: M, ctrl: [short] },
        `${name}4枚以上のサポートで強めの12〜15点（ダミーポイント）、${JA_SUIT[short]}が1枚以下なのでスプリンター（${callText(call)}）`, 'GF');
    }
    R(o, L.s1215, h => h.len[M] >= 4 && (v => v >= 12.5 && v < 16)(dpOf(h)), { [M]: [4, 13], hcp: [12.5, 15.99], agree: M },
      `${name}4枚以上のサポートで強めの12〜15点（ダミーポイント）、ショートなしなので${callText(L.s1215)}`, 'GF');
    R(o, L.r1112, h => h.len[M] >= 4 && !flat4(h, M) && (v => v >= 11 && v < 12.5)(dpOf(h)), { [M]: [4, 13], hcp: [11, 12.49] },
      `${name}4枚以上のサポートで11〜弱めの12点（ダミーポイント）なので${callText(L.r1112)}`, 1);
    R(o, L.r910, h => h.len[M] >= 4 && !flat4(h, M) && (v => v >= 9 && v < 11)(dpOf(h)), { [M]: [4, 13], hcp: [9, 10.99] },
      `${name}4枚以上のサポートで9〜10点（ダミーポイント）なので${callText(L.r910)}`, 1);
    R(o, L.s68, h => h.len[M] >= 4 && !flat4(h, M) && (v => v >= 6 && v < 9)(dpOf(h)), { [M]: [4, 13], hcp: [6, 8.99] },
      `${name}4枚以上のサポートで6〜8点（ダミーポイント）なので${callText(L.s68)}`, 1);
    R(o, L.weak, h => h.len[M] >= 4 && !flat4(h, M) && (v => v >= 3 && v < 6)(dpOf(h)), { [M]: [4, 13], hcp: [3, 5.99] },
      h => h.rawHcp < 5 && h.dp(M, 5) >= 6 ? `${name}4枚以上のサポート。ダミーポイントは${fmt(h.dp(M, 5))}点あるが、HCPが5点未満なので${callText(L.weak)}（弱いレイズ）`
        : `${name}4枚以上のサポートで3〜5点（ダミーポイント）なので${callText(L.weak)}（弱いレイズ。4333以外の4枚サポートは2メジャーにしない）`);
  }
  // 5枚以上のスートがあるGFの手は、4枚メジャーより2/1を優先（5枚以上のメジャーなら1♠が最優先）
  R('1H', '1S', h => h.len.S >= 4 && ((h.len.H < 3 && h.adj > 4) || (h.len.H === 3 && h.dp('H', 5) >= 11)) && !(h.len.S === 4 && h.adj >= 13 && (h.len.C >= 5 || h.len.D >= 5)), { S: [4, 13], hcp: [4, 37] },
    h => h.len.H === 3 ? 'スペード4枚以上。ハート3枚のサポートもあるが11点以上なのでまず1♠' : 'スペード4枚以上・4点を超えるので1♠（1巡フォーシング）', 1);
  // --- 3枚サポート: 1NT=3〜5 / 2M=6〜10 / 1NT→3M=11〜12 / 2/1=13以上 ---
  const pts = (h, c) => h.len[c.b.M] === 3 ? supDp(h, c) : h.adj; // 2/1の強さ
  // パス済みのハンドが2NT以下のGFの意味のビッドをするとインビテーション（2のレベルのニュースート＝6枚以上・9.5〜11点）
  RD(seq => seq.length === 1 && /^1[CDHS]$/.test(seq[0]) ? { X: seq[0][1] } : null, (h, c) => {
    const X = c.b.X;
    if (!c.iPassed || h.adj < 9.5 || h.adj >= 11.5) return null;
    if (isMaj(X) ? h.len[X] >= 3 : (h.len.H >= 4 || h.len.S >= 4)) return null;
    const Y = SUITS.find(y => y !== X && RANK(y) < RANK(X) && h.len[y] >= 6);
    return Y ? { call: '2' + Y, why: 'パス済みなので、2のレベルのニュースート（本来GF）は6枚以上のインビテーション' } : null;
  }, (call, b, before) => null);
  R('1S', '2H', (h, c) => pts(h, c) >= 13 && h.len.H >= 5 && h.len.H >= h.len.D && h.len.H >= h.len.C, { H: [5, 13], hcp: [13, 37] }, 'ハート5枚以上・13点以上なので2/1の2♥（ゲームフォーシング）', 'GF');
  // ♦5枚以上・♣5枚以上は♣が長くても2♦から（あとで♣を示して5-5以上・5-4以上を伝える）
  R('1M', '2D', (h, c) => pts(h, c) >= 13 && h.len.D >= 5 && h.len.C >= 5, { D: [5, 13], hcp: [13, 37] }, '13点以上でダイヤ5枚以上・クラブ5枚以上なので、クラブが長くても2/1の2♦から（あとでクラブを示す）', 'GF');
  R('1M', '2D', (h, c) => pts(h, c) >= 13 && h.len.D >= 4 && h.len.D > h.len.C, { D: [4, 13], hcp: [13, 37] }, '13点以上でダイヤが長いので2/1の2♦（ゲームフォーシング）', 'GF');
  R('1M', '2C', (h, c) => pts(h, c) >= 13 && h.len.C >= 3, { C: [3, 13], hcp: [13, 37] }, '13点以上なので2/1の2♣（ゲームフォーシング。クラブは3枚のこともある）', 'GF');
  R('1M', '2D', (h, c) => pts(h, c) >= 13 && h.len.D >= 3, { D: [3, 13], hcp: [13, 37] }, '13点以上なので2/1の2♦（ゲームフォーシング）', 'GF');
  R('1M', '2M', (h, c) => sup3(h, c.b.M) && between(supDp(h, c), 6, 10), (b) => ({ [b.M]: [3, 4], hcp: [4, 10] }), (h, c) => flat4(h, c.b.M) ? '4枚サポートだが4333でラフバリューがないので、3枚サポートと同じに扱って2メジャー（6〜10点）' : 'サポート3枚で6〜10点（ダミーポイント）なので2メジャー');
  R('1M', '1N', (h, c) => sup3(h, c.b.M) && (between(supDp(h, c), 11, 12) || between(supDp(h, c), 4, 5) || (between(supDp(h, c), 3, 3) && h.hand[c.b.M].includes('K'))) || ((h.adj >= 6 || (h.adj > 4 && SUITS.some(s => h.hand[s].includes('A')))) && h.adj < 13),
    (b) => ({ hcp: [3, 12], ...(b.M === 'H' ? { S: [0, 3] } : {}) }), (h, c) => sup3(h, c.b.M) && supDp(h, c) >= 11
      ? `${flat4(h, c.b.M) ? '4333の4枚サポート（ラフバリューがないので3枚と同じに扱う）' : 'サポート3枚'}で11〜12点（ダミーポイント）なので、まずセミフォーシング1NT（次に3メジャーにジャンプ）`
      : sup3(h, c.b.M) && supDp(h, c) < 6 ? (supDp(h, c) < 4 ? '切り札のKを持つサポート3枚で3点（ダミーポイント）なのでセミフォーシング1NT' : `${flat4(h, c.b.M) ? '4333の4枚サポート（3枚と同じに扱う）' : 'サポート3枚'}で4〜5点（ダミーポイント）なのでセミフォーシング1NT`)
      : '6〜12点でほかに適当なビッドがないのでセミフォーシング1NT');
  R('1M', 'P', () => true, { hcp: [0, 5] }, '弱いのでパス');

  // オープナーのリビッド：1M-2M（3枚サポート・6〜10）
  // 中身の薄い6枚以上の切り札（AKQのうち1枚以下）は、長さ・ショートの評価を割り引く（6421などで強く数えすぎないように）
  const weakLong = (h, M) => h.len[M] >= 6 && h.top3(M) <= 1 ? 1.5 : 0;
  const opDp = (h, c) => h.dp(c.b.M, 3) - weakLong(h, c.b.M); // オープナーもフィットが分かったらダミーポイントで数える
  R('1M 2M', '4M', (h, c) => opDp(h, c) >= (c.contested ? 17 : 18), null, 'パートナーは6〜10点なので18点以上（ダミーポイント。競り合いでは17点以上）ならゲーム');
  // メジャーのシングルレイズ後のゲームトライ（1M-2M・1m-1M-2M。1m-1M-2M はオープンのスートを無視して同じ仕組み）
  //   2M+1（1♥-2♥-2♠・1♠-2♠-2NT）＝ショートスートのゲームトライ。レイザーは次の段（+1）を置き、トライした人がショートを示す
  //     1♥-2♥-2♠-2NT-3♣/3♦/3♥＝♣/♦/♠のショート、1♠-2♠-2NT-3♣-3♦/3♥/3♠＝♦/♥/♣のショート
  //   それ以外の3Mより下のビッド＝ヘルプスートのゲームトライ（トランプ♥の2NT＝♠）。ルーザーが出そうな3枚以上のスート
  //   3M＝招待ではなく、9枚以上のフィットが確定している招待未満の手（先に競り合う）
  // 招待の手の分け方（シミュレーションで比べてスタイル2を採用）：
  //   ヘルプにふさわしいスート（3枚以上で Q〜AJ：Qxx・Kxx・KJx・Axx・AJx など）があればそれ → なければショート → なければ一番弱いスートのヘルプ
  //   招待に少し足りない手は招待しない（9枚フィットなら3M、そうでなければパス）
  const SRT = {
    // seq → { M, k:'1M'|'1m', n:2Mまでの長さ }
    base(seq) {
      if (seq.length >= 2 && /^1[HS]$/.test(seq[0]) && seq[1] === '2' + seq[0][1]) return { M: seq[0][1], k: '1M', n: 2 };
      if (seq.length >= 3 && /^1[CD]$/.test(seq[0]) && /^1[HS]$/.test(seq[1]) && seq[2] === '2' + seq[1][1]) return { M: seq[1][1], k: '1m', n: 3 };
      return null;
    },
    shortTry: M => M === 'H' ? '2S' : '2N',
    relay: M => M === 'H' ? '2N' : '3C',
    help: (M, X) => M === 'H' ? { S: '2N', C: '3C', D: '3D' }[X] : { C: '3C', D: '3D', H: '3H' }[X],
    helpSuit: (M, call) => M === 'H' ? { '2N': 'S', '3C': 'C', '3D': 'D' }[call] : { '3C': 'C', '3D': 'D', '3H': 'H' }[call],
    shortShow: (M, X) => M === 'H' ? { C: '3C', D: '3D', S: '3H' }[X] : { D: '3D', H: '3H', C: '3S' }[X],
    shortSuit: (M, call) => M === 'H' ? { '3C': 'C', '3D': 'D', '3H': 'S' }[call] : { '3D': 'D', '3H': 'H', '3S': 'C' }[call],
    // トライする側の強さ（1M-2M：オープナー、1m-1M-2M：レスポンダー）と、ゲーム・招待のしきい値
    str: (h, b) => h.dp(b.M, b.k === '1M' ? 3 : 4) - weakLong(h, b.M),
    G: k => k === '1M' ? 18 : 12.5, I: k => k === '1M' ? 15.5 : 11.5, SL: k => k === '1M' ? 21 : 17,
    // 9枚以上のフィットが確定しているか（1M-2M はサポート3枚、1m-1M-2M はサポート4枚が前提）
    nine: (h, b) => h.len[b.M] >= (b.k === '1M' ? 6 : 5),
    akq: (h, X) => [...h.hand[X]].reduce((t, card) => t + ({ A: 4, K: 3, Q: 2 }[card] || 0), 0),
    kqj: (h, X) => [...h.hand[X]].reduce((t, card) => t + ({ K: 3, Q: 2, J: 1 }[card] || 0), 0),
    // 3枚目までで A・K・Q が埋めていない位置の数（ルーザーの目安）
    losers(h, X) { const t = h.hand[X].slice(0, 3), n = h.len[X]; let l = Math.min(3, n); if (t.includes('A')) l--; if (t.includes('K') && n >= 2) l--; if (t.includes('Q') && n >= 3) l--; return l; },
    // ヘルプにふさわしいスート：3枚以上で Q以上 AJ以下（2〜5点、A・K・Q は1枚まで）
    good: (h, X) => h.len[X] >= 3 && h.sHcp[X] >= 2 && h.sHcp[X] <= 5 && h.top3(X) <= 1,
    // レイザーの基本の強さ（ダミーポイント）
    rbase: (h, b) => h.dp(b.M, b.k === '1M' ? 5 : 4),
  };
  const srSide = M => SUITS.filter(x => x !== M);
  const srHelpOrder = (h, M, xs) => xs.sort((a, b) => SRT.losers(h, b) - SRT.losers(h, a) || h.len[b] - h.len[a] || h.sHcp[a] - h.sHcp[b]);
  // トライする側：ゲーム・招待（ゲームトライ）・3M（9枚フィットで招待未満）・パス
  RD(seq => { const b = SRT.base(seq); return b && seq.length === b.n ? b : null; }, (h, c) => {
    if (c.contested) return null;
    const b = c.b, M = b.M, s = SRT.str(h, b), who = b.k === '1M' ? 'パートナーは6〜10点の3枚サポート' : 'パートナーは11〜14点の4枚サポート';
    if (s >= SRT.SL(b.k) && s < SRT.SL(b.k) + 4) {
      // スラムトライの手：スプリンター以外にスラムトライのビッドがないので、ヘルプスート・トライから始める（パートナーのアドバンスト・キュービッドを待つ）
      //   シングルトン・ボイドがあればスプリンター（ほかの判断）に任せる
      if (srSide(M).some(x => h.len[x] <= 1)) return null;
      const side = srSide(M), goods = srHelpOrder(h, M, side.filter(x => SRT.good(h, x))), any = srHelpOrder(h, M, side.filter(x => h.len[x] >= 3));
      const X = goods[0] || any[0];
      if (X) return { call: SRT.help(M, X), why: `${who}。スラムトライの強さ（${SRT.SL(b.k)}点以上）なので、まず${JA_SUIT[X]}（${h.hand[X]}）のヘルプスート・トライ（パートナーがアドバンスト・キュービッドすればスラムを探す）` };
    }
    if (s >= SRT.G(b.k)) {
      if (b.k === '1M' || s >= 16) return null; // 1M-2M のゲームは従来のルール、スラムの可能性がある強い手はほかの判断に任せる
      return { call: '4' + M, why: `${who}。${SRT.G(b.k)}点以上（ダミーポイント）なのでゲーム` };
    }
    if (s >= SRT.I(b.k)) {
      const side = srSide(M);
      const goods = srHelpOrder(h, M, side.filter(x => SRT.good(h, x)));
      if (goods.length) { const X = goods[0]; return { call: SRT.help(M, X), why: `${who}。招待の強さで、${JA_SUIT[X]}が${h.hand[X]}（ヘルプにふさわしい Q〜AJ の3枚以上）なので${callText(SRT.help(M, X))}で${JA_SUIT[X]}のヘルプスート・ゲームトライ` }; }
      const shorts = side.filter(x => h.len[x] <= 1).sort((a, b2) => h.len[a] - h.len[b2]);
      if (shorts.length) return { call: SRT.shortTry(M), why: `${who}。招待の強さで、ヘルプにふさわしいスートがなく${JA_SUIT[shorts[0]]}が${h.len[shorts[0]] ? 'シングルトン' : 'ボイド'}なので${callText(SRT.shortTry(M))}（ショートスート・ゲームトライ。パートナーの次の段の後でショートを示す）` };
      const any = srHelpOrder(h, M, side.filter(x => h.len[x] >= 3));
      if (any.length) { const X = any[0]; return { call: SRT.help(M, X), why: `${who}。招待の強さで、ヘルプにふさわしいスートもショートもないので、一番弱い${JA_SUIT[X]}（${h.hand[X]}）で${callText(SRT.help(M, X))}のヘルプスート・ゲームトライ` }; }
      return { call: '4' + M, why: `${who}。招待の強さでトライできるスートがないので4${SYM[M]}` };
    }
    if (SRT.nine(h, b)) return { call: '3' + M, why: `${who}。招待には足りないが${SYM[M]}が${h.len[M]}枚で9枚以上のフィットが確定しているので3${SYM[M]}（招待ではなく、先に競り合う）` };
    return { call: 'P', why: `${who}。招待には足りないのでパス` };
  }, (call, b) => {
    if (CONTESTED) return null;
    const M = b.M, lo = b.k === '1M' ? [11, 15.49] : [6, 11.49], inv = b.k === '1M' ? [15.5, 17.99] : [11.5, 12.49];
    if (call === '4' + M) return { shows: { hcp: b.k === '1M' ? [18, 21] : [12.5, 15.99] } };
    if (call === '3' + M) return { shows: { [M]: [b.k === '1M' ? 6 : 5, 13], hcp: lo } };
    if (call === SRT.shortTry(M)) return { shows: { hcp: inv }, force: 1 };
    const X = SRT.helpSuit(M, call);
    if (X) return { shows: { [X]: [3, 13], hcp: inv }, force: 1 };
    return null;
  });
  RULES[RULES.length - 1].pre = true;
  // レイザー：ショートスート・トライには次の段（リレー）
  RD(seq => { const b = SRT.base(seq); return b && seq.length === b.n + 1 && seq[b.n] === SRT.shortTry(b.M) ? b : null; }, (h, c) => {
    if (c.contested) return null;
    const r = SRT.relay(c.b.M);
    return { call: r, why: `${callText(SRT.shortTry(c.b.M))}はショートスート・ゲームトライなので、次の段の${callText(r)}でショートを聞く` };
  }, (call, b) => CONTESTED ? null : call === SRT.relay(b.M) ? { shows: {}, force: 1 } : null);
  RULES[RULES.length - 1].pre = true;
  // トライした側：リレーの後でショートを示す
  RD(seq => { const b = SRT.base(seq); return b && seq.length === b.n + 2 && seq[b.n] === SRT.shortTry(b.M) && seq[b.n + 1] === SRT.relay(b.M) ? b : null; }, (h, c) => {
    if (c.contested) return null;
    const M = c.b.M, shorts = srSide(M).filter(x => h.len[x] <= 1).sort((a, b2) => h.len[a] - h.len[b2]);
    if (!shorts.length) return { call: '3' + M, why: `ショートがないので3${SYM[M]}` };
    const X = shorts[0], call = SRT.shortShow(M, X);
    return { call, why: `${JA_SUIT[X]}が${h.len[X] ? 'シングルトン' : 'ボイド'}なので${callText(call)}でショートを示す（招待）` };
  }, (call, b) => {
    if (CONTESTED) return null;
    const X = SRT.shortSuit(b.M, call);
    return X ? { shows: { [X]: [0, 1] }, force: X === 'C' && b.M === 'S' ? 0 : 1 } : null;
  });
  RULES[RULES.length - 1].pre = true;
  // トライの部分を読む：{ ...base, X（ヘルプのスート／ショートのスート）, t:'H'|'S', e:トライが終わった位置 }
  const srTry = seq => {
    const b = SRT.base(seq); if (!b || seq.length <= b.n) return null;
    const X = SRT.helpSuit(b.M, seq[b.n]);
    if (X) return { ...b, X, t: 'H', e: b.n + 1 };
    if (seq[b.n] === SRT.shortTry(b.M) && seq[b.n + 1] === SRT.relay(b.M) && seq.length > b.n + 2) { const Y = SRT.shortSuit(b.M, seq[b.n + 2]); if (Y) return { ...b, X: Y, t: 'S', e: b.n + 3 }; }
    return null;
  };
  // 3Mより上・4Mより下のアドバンスト・キュービッド（3NT はゲームチョイスなので除く）
  SRT.cues = M => M === 'H' ? ['3S', '4C', '4D'] : ['4C', '4D', '4H'];
  // HCPがばらけたバランスハンド（サイドスートすべてにQ以上）
  SRT.spread = (h, M) => h.balanced && srSide(M).every(x => h.sHcp[x] >= 2);
  // 3NT（ゲームチョイス）を受けた側：バランスハンドで、示した最低の枚数のトランプ（8枚フィット）ならパス、そうでなければ4M
  SRT.choose = (h, M, minLen) => h.balanced && h.len[M] <= minLen ? 'P' : '4' + M;
  const srCtrls = h => SUITS.reduce((t, x) => t + (h.hand[x].includes('A') ? 2 : 0) + (h.hand[x].includes('K') ? 1 : 0), 0);
  // レイザー：ヘルプスート・トライ／ショートへの答え
  //   評価（ヘルプ：そのスートの A・K・Q を高く数え、4枚あれば加点。ボロの3枚・Jの3枚は大きく減点／ショート：そのスートの K・Q・J を割り引く）で
  //   ゲーム：スラムへのやる気が大きければアドバンスト・キュービッド（3Mより上・4Mより下で一番安いA・K）、
  //           ヘルプへの答えでHCPがばらけたバランスハンドなら3NT（ゲームチョイス）、それ以外は4M
  //   少し足りない：3Mより下で値のあるスートをビッド（リインビテーション）。なければ3M（断る）
  RD(seq => { const T = srTry(seq); return T && seq.length === T.e ? T : null; }, (h, c) => {
    if (c.contested) return null;
    const { M, X, t, k } = c.b, base = SRT.rbase(h, c.b), sign = legal('3' + M, c.seq) ? '3' + M : 'P';
    let v, need, head;
    if (t === 'H') {
      const akq = SRT.akq(h, X), bad = h.len[X] >= 3 && akq === 0, four = h.len[X] >= 4;
      v = base + 0.25 * akq + (four ? 1 : 0) - (bad ? 1.5 : 0); need = k === '1M' ? 8 : 13;
      head = `${JA_SUIT[X]}のヘルプスート・トライ。${JA_SUIT[X]}が${h.hand[X] || 'ボイド'}${bad ? '（ボロ・Jだけの3枚以上なので大きく割り引く）' : akq ? '（A・K・Qで助けられる）' : ''}${four ? '・4枚以上で加点' : ''}、評価${Math.round(v * 10) / 10}点（ダミーポイント）`;
    } else {
      const waste = SRT.kqj(h, X), w = k === '1M' ? 0.5 : 1.5;
      v = base - w * waste; need = k === '1M' ? 7 : 12;
      head = `パートナーは${JA_SUIT[X]}がショート。${waste ? `${JA_SUIT[X]}の K・Q・J（${waste}点）は無駄なので割り引いて` : `${JA_SUIT[X]}に無駄な K・Q・J がなく`}有効な点が${Math.round(v * 10) / 10}点`;
    }
    if (v >= need) {
      if (v >= need + 2 && srCtrls(h) >= (k === '1M' ? 3 : 4)) {
        const cue = SRT.cues(M).find(cl => legal(cl, c.seq) && /[AK]/.test(h.hand[cl[1]]));
        if (cue) return { call: cue, why: `${head}。招待に乗り、スラムへのやる気も大きいので${callText(cue)}（アドバンスト・キュービッド：${JA_SUIT[cue[1]]}のコントロール。パートナーがスラムトライの手のとき用）` };
      }
      if (t === 'H' && SRT.spread(h, M) && legal('3N', c.seq)) return { call: '3N', why: `${head}なのでゲーム。HCPがばらけたバランスハンドなので3NT（ゲームチョイス：パートナーはパスか4${SYM[M]}）` };
      return { call: '4' + M, why: `${head}なのでゲーム` };
    }
    if (v >= need - 1) {
      const cand = srSide(M).filter(y => y !== X && h.sHcp[y] >= 3).map(y => [y, ['2', '3'].map(l => l + y).find(cl => legal(cl, c.seq) && rankOf(cl) < rankOf('3' + M))]).filter(([, cl]) => cl)
        .sort((a, b2) => h.sHcp[b2[0]] - h.sHcp[a[0]] || rankOf(a[1]) - rankOf(b2[1]));
      if (cand.length) { const [y, cl] = cand[0]; return { call: cl, why: `${head}で、ゲームには少し足りない。${JA_SUIT[y]}に値（${h.hand[y]}）があるので${callText(cl)}（リインビテーション：パートナーに判断を任せる）` }; }
    }
    return { call: sign, why: `${head}では足りないので招待を断る` };
  }, (call, b) => {
    if (CONTESTED) return null;
    const M = b.M;
    if (call === '3N') return { shows: { bal: true }, force: 0 };
    if (SRT.cues(M).includes(call)) return { shows: { ctrl: [call[1]], agree: M, interest: true }, force: 'GF' };
    if (isBid(call) && call[1] !== M && call[1] !== 'N' && rankOf(call) < rankOf('3' + M)) return { shows: { [call[1]]: [2, 13] }, force: 1 };
    return null;
  });
  RULES[RULES.length - 1].pre = true;
  // トライした側：レイザーの答えの後
  RD(seq => { const T = srTry(seq); return T && seq.length === T.e + 1 ? T : null; }, (h, c) => {
    if (c.contested) return null;
    const { M, k } = c.b, r = c.seq[c.seq.length - 1], s = SRT.str(h, c.b), slam = s >= SRT.SL(k);
    if (r === '4' + M) return { call: 'P', why: 'パートナーが招待を受けてゲームにしたのでパス' };
    if (r === '3' + M) return slam ? { call: '4' + M, why: 'パートナーは招待を断ったが、こちらはスラムトライの強さなのでゲーム' } : { call: 'P', why: 'パートナーが招待を断ったのでパス' };
    if (r === '3N') { const cl = SRT.choose(h, M, k === '1M' ? 5 : 4); return { call: cl, why: cl === 'P' ? 'パートナーのゲームチョイス。こちらもバランスハンドで8枚フィットなので3NTでパス' : `パートナーのゲームチョイス。${h.balanced ? '9枚以上のフィットがある' : 'バランスハンドでない'}ので4${SYM[M]}` }; }
    if (SRT.cues(M).includes(r)) {
      if (!slam) return { call: '4' + M, why: `パートナーのアドバンスト・キュービッド（${JA_SUIT[r[1]]}のコントロール・スラムへのやる気）だが、こちらは招待の強さなので4${SYM[M]}` };
      // パートナーが飛ばしたスート（3Mとキューの間）は、こちらがコントロール（A・K・ショート）を持っていればRKCB
      const skipped = SRT.cues(M).filter(cl => rankOf(cl) < rankOf(r)).map(cl => cl[1]);
      const miss = skipped.filter(y => !(/[AK]/.test(h.hand[y]) || h.len[y] <= 1));
      if (!miss.length && legal('4N', c.seq)) return { call: '4N', why: `パートナーのアドバンスト・キュービッド（${JA_SUIT[r[1]]}のコントロール）。スラムトライの強さで${skipped.length ? `飛ばされた${skipped.map(y => JA_SUIT[y]).join('・')}はこちらがコントロールを持つので` : ''}4NT（RKCB）` };
      return { call: '4' + M, why: `パートナーのアドバンスト・キュービッドだが、飛ばされた${miss.map(y => JA_SUIT[y]).join('・')}のコントロールがないので4${SYM[M]}` };
    }
    // リインビテーション（3Mより下のスート）：そのスートにパートナーの値があるのを評価して判断
    const y = r[1];
    const tv = s + (h.len[y] >= 3 && h.top3(y) <= 1 ? 1 : 0) - (h.len[y] <= 1 ? 1.5 : 0), need = (SRT.I(k) + SRT.G(k)) / 2;
    const note = h.len[y] <= 1 ? `${JA_SUIT[y]}はこちらがショートで値が無駄になりやすい` : h.len[y] >= 3 && h.top3(y) <= 1 ? `${JA_SUIT[y]}はこちらのルーザーを埋めてくれる` : `${JA_SUIT[y]}の値はふつうに数える`;
    if (slam || tv >= need) {
      if (!slam && SRT.spread(h, M) && legal('3N', c.seq)) return { call: '3N', why: `パートナーのリインビテーション（${JA_SUIT[y]}に値）。${note}のでゲーム。HCPがばらけたバランスハンドなので3NT（ゲームチョイス）` };
      return { call: '4' + M, why: `パートナーのリインビテーション（${JA_SUIT[y]}に値）。${note}のでゲーム` };
    }
    return { call: '3' + M, why: `パートナーのリインビテーション（${JA_SUIT[y]}に値）。${note}ので、ゲームには足りず3${SYM[M]}` };
  }, (call, b) => CONTESTED ? null : call === '3N' ? { shows: { bal: true }, force: 0 } : null);
  RULES[RULES.length - 1].pre = true;
  // レイザー：トライした側の最後の答えの後（3M・4M はパス、3NT はパスか4M）
  RD(seq => { const T = srTry(seq); if (!T || seq.length !== T.e + 2) return null; const r = seq[T.e]; return isBid(r) && r[1] !== T.M && r[1] !== 'N' && rankOf(r) < rankOf('3' + T.M) ? T : null; }, (h, c) => {
    if (c.contested) return null;
    const { M, k } = c.b, last = c.seq[c.seq.length - 1];
    if (last === '3N') { const cl = SRT.choose(h, M, k === '1M' ? 3 : 4); return { call: cl, why: cl === 'P' ? 'パートナーのゲームチョイス。こちらもバランスハンドで8枚フィットなので3NTでパス' : `パートナーのゲームチョイス。${h.balanced ? '9枚以上のフィットがある' : 'バランスハンドでない'}ので4${SYM[M]}` }; }
    return { call: 'P', why: last[0] === '4' ? 'パートナーがゲームにしたのでパス' : 'パートナーがリインビテーションを断ったのでパス' };
  }, () => null);
  RULES[RULES.length - 1].pre = true;
  // ゲームチョイスの3NT・アドバンスト・キュービッドの後の4M にトライした側が答えた後：パス
  RD(seq => { const T = srTry(seq); if (!T || seq.length !== T.e + 2) return null; const r = seq[T.e], last = seq[T.e + 1];
    return (r === '3N' || SRT.cues(T.M).includes(r)) && last === '4' + T.M ? T : null; }, (h, c) => c.contested ? null : { call: 'P', why: 'パートナーがゲームを選んだのでパス' }, () => null);
  RULES[RULES.length - 1].pre = true;
  // 競り合いの中では従来どおり3M＝招待
  R('1M 2M', '3M', (h, c) => c.contested && between(opDp(h, c), 15, 16), (b) => ({ hcp: [15, 16.99] }), '競り合いの中で15〜16点（ダミーポイント）なので3メジャーで招待');
  R('1M 2M', 'P', () => true, { hcp: [11, 15] }, '最低点なのでパス');
  R('1M 2M 3M', '4M', (h, c) => c.contested && supDp(h, c) >= 8, null, '6〜10点の上の方（ダミーポイント）なので招待を受けて4メジャー');
  R('1M 2M 3M', 'P', (h, c) => c.contested, null, '6〜10点の下の方なので招待を断ってパス');
  R('1M 2M 3M', 'P', () => true, null, '3メジャーは9枚フィットで招待未満なのでパス');
  R('1m 1M 2M 3M', 'P', () => true, null, '3メジャーは9枚フィットで招待未満なのでパス');
  // 4枚サポートのレイズ（スプリンター以外）の後のオープナーのニュースート
  //   GFでないレイズ（2NT・3♣・3♦・3♥・3M など）：3Mより低いニュースート＝リインビテーション（ゲームするか微妙な手）
  //                                           3Mより高いニュースート＝ショート（スラムトライ）
  //   GFのレイズ（1♥-2♠・1♠-2NT・1♥-3♠・1♠-3NT）：ノンジャンプのニュースート＝ショート
  const RAISE_INFO = M => {
    const L = LADDER[M];
    return { [L.weak]: { g: 20.5, gc: 19, lo: 3, hi: 6 }, [L.s68]: { g: 18, gc: 17, lo: 6, hi: 9 }, [L.r910]: { g: 15, lo: 9, hi: 11 }, [L.r1112]: { g: 13, gc: 14, lo: 11, hi: 12.5 } };
  };
  const GF_RAISE = M => [LADDER[M].gf, LADDER[M].s1215];
  // 3Mより上で、そのスートを示す一番安いビッド（4Mより下）
  const shortCallAbove = (X, M) => { for (const lv of [3, 4]) { const c = lv + X; if (rankOf(c) > rankOf('3' + M) && rankOf(c) < rankOf('4' + M)) return c; } return null; };
  RD(seq => seq.length === 2 && /^1[HS]$/.test(seq[0]) && RAISE_INFO(seq[0][1])[seq[1]] ? { M: seq[0][1], info: RAISE_INFO(seq[0][1])[seq[1]] } : null, (h, c) => {
    const { M } = c.b, dp = h.dp(M, 4) - weakLong(h, M);
    const info = c.contested && c.b.info.gc ? { ...c.b.info, g: c.b.info.gc } : c.b.info; // 競り合いでは少し低めでゲーム
    // ショート（スラムトライ）：パートナーの上限と合わせて32点以上になりうる
    const shorts = SUITS.filter(x => x !== M && h.len[x] <= 1).sort((a, b) => h.len[a] - h.len[b]);
    if (shorts.length && dp + info.hi >= 32) {
      const call = shortCallAbove(shorts[0], M);
      if (call && legal(call, c.seq)) return { call, why: `パートナーの上限と合わせてスラムの可能性がある（ダミーポイント${fmt(dp)}点）。${JA_SUIT[shorts[0]]}が${h.len[shorts[0]] ? 'シングルトン' : 'ボイド'}なので、3${SYM[M]}より上の${callText(call)}でショートを示す（スラムトライ）` };
    }
    // リインビテーション：ゲームするか微妙（ゲームの目安の1.5点下まで）
    if (dp >= info.g - 1.5 && dp < info.g) {
      const call = SUITS.slice().reverse().filter(x => x !== M).map(x => cheapest(x, c.seq)).filter(x => x && rankOf(x) < rankOf('3' + M)).sort((a, b) => rankOf(a) - rankOf(b))[0];
      if (call) return { call, why: `ゲームするか微妙な強さ（ダミーポイント${fmt(dp)}点）なので、3${SYM[M]}より低い${callText(call)}でリインビテーション` };
    }
    return null;
  }, (call, b, before) => {
    if (!isBid(call) || call[1] === 'N' || call[1] === b.M) return null;
    if (rankOf(call) < rankOf('3' + b.M)) return { shows: {}, force: 1 };
    if (rankOf(call) < rankOf('4' + b.M)) return { shows: { [call[1]]: [0, 1], agree: b.M, ctrl: [call[1]], interest: true }, force: 'GF' };
    return null;
  });
  // リインビテーションへのレスポンダー：示した範囲の上半分ならゲーム、下半分なら3M
  RD(seq => seq.length === 3 && /^1[HS]$/.test(seq[0]) && RAISE_INFO(seq[0][1])[seq[1]] && isBid(seq[2]) && seq[2][1] !== 'N' && seq[2][1] !== seq[0][1] && rankOf(seq[2]) < rankOf('3' + seq[0][1])
    ? { M: seq[0][1], info: RAISE_INFO(seq[0][1])[seq[1]] } : null, (h, c) => {
    const { M, info } = c.b, dp = h.dp(M, 5), mid = (info.lo + info.hi) / 2;
    if (dp >= mid) return { call: '4' + M, why: `オープナーのリインビテーション。こちらは示した範囲（${info.lo}〜${fmt(info.hi)}点）の上半分（ダミーポイント${fmt(dp)}点）なので4${SYM[M]}` };
    return { call: '3' + M, why: `オープナーのリインビテーション。こちらは示した範囲（${info.lo}〜${fmt(info.hi)}点）の下半分（ダミーポイント${fmt(dp)}点）なので3${SYM[M]}` };
  }, () => null);
  // 強めの12〜15のレイズ（1♥-3♠・1♠-3NT）の後のオープナー：最初のコントロール紹介はショートだけ
  //   18点以上ならすぐ4NT（RKCB）。15〜17のバランスハンドは1NTでオープンしていることが多いので、
  //   ハンドの噛み合いを探るのは主にショートのあるアンバランスハンド。ショートがなく18点未満なら4M
  //   ショートの示し方：1♥-3♠ の後は 3NT＝♠・4♣・4♦、1♠-3NT の後は 4♣・4♦・4♥
  const s1215Short = (M, X) => M === 'H' && X === 'S' ? '3N' : '4' + X;
  const isS1215Short = seq => seq.length >= 3 && /^1[HS]$/.test(seq[0]) && seq[1] === LADDER[seq[0][1]].s1215
    && (M => (M === 'H' && seq[2] === '3N') || (isBid(seq[2]) && seq[2][0] === '4' && seq[2][1] !== M && seq[2][1] !== 'N'))(seq[0][1]);
  const s1215ShortSuit = seq => seq[2] === '3N' ? 'S' : seq[2][1];
  RD(seq => seq.length === 2 && /^1[HS]$/.test(seq[0]) && seq[1] === LADDER[seq[0][1]].s1215 ? { M: seq[0][1] } : null, (h, c) => {
    const { M } = c.b;
    if (c.contested) return null; // 競り合いでは以前のまま（ショートを示すGFのレイズの一般のルール・スラムの仕組み）
    if (h.adj >= 18 && legal('4N', c.seq)) return { call: '4N', why: `パートナーは強めの12〜15点（ショートなし）。こちらは18点以上（${fmt(h.adj)}点）なのですぐ4NT（RKCB）` };
    const shorts = SUITS.filter(x => x !== M && h.len[x] <= 1).sort((a, b) => h.len[a] - h.len[b]);
    if (shorts.length) {
      const call = s1215Short(M, shorts[0]);
      if (legal(call, c.seq)) return { call, why: `パートナーは強めの12〜15点（ショートなし）。${JA_SUIT[shorts[0]]}が${h.len[shorts[0]] ? 'シングルトン' : 'ボイド'}なので${callText(call)}でショートを示す（最初のコントロール紹介はショートだけ）` };
    }
    return { call: '4' + M, why: `パートナーは強めの12〜15点（ショートなし）。こちらはショートがなく18点未満なので4${SYM[M]}（最初のコントロール紹介はショートだけ）` };
  }, (call, b) => {
    if (CONTESTED) return null;
    if (call === '4N') return { shows: { hcp: [18, 37] }, force: 'GF' };
    if (b.M === 'H' && call === '3N') return { shows: { S: [0, 1], agree: 'H', ctrl: ['S'], interest: true }, force: 'GF' };
    if (isBid(call) && call[0] === '4' && call[1] !== b.M && call[1] !== 'N') return { shows: { [call[1]]: [0, 1], agree: b.M, ctrl: [call[1]], interest: true }, force: 'GF' };
    if (call === '4' + b.M) return { shows: { hcp: [11, 17.99] } };
    return null;
  });
  RULES[RULES.length - 1].pre = true;
  // オープナーのショートへのレイザー：ショートのスートのK・Q・Jを数えずに（Aは数える）コントロール紹介を続けるか決める
  //   続けるなら4Mより下で一番安いコントロール（A・K）を示す。4Mより下で示せなければ、全スートにコントロールがあれば4NT
  const s1215Eff = (h, M, X) => h.dp(M, 5) - [...h.hand[X]].reduce((t, card) => t + ({ K: 3, Q: 2, J: 1 }[card] || 0), 0);
  RD(seq => seq.length === 3 && isS1215Short(seq) ? { M: seq[0][1], X: s1215ShortSuit(seq) } : null, (h, c) => {
    if (c.contested) return null;
    const { M, X } = c.b, eff = s1215Eff(h, M, X), G = '4' + M;
    const waste = h.sHcp[X] - (h.hand[X].includes('A') ? 4 : 0);
    const note = `オープナーは${JA_SUIT[X]}がショート。${JA_SUIT[X]}のK・Q・Jを除くと${fmt(eff)}点${waste > 0 ? `（${waste}点が無駄）` : ''}`;
    if (eff < 13.5) return { call: G, why: `${note}なので${callText(G)}で止める` };
    for (let r = rankOf(c.seq[2]) + 1; r < rankOf(G); r++) {
      const s = STRAINS[r % 5], call = (Math.floor(r / 5) + 1) + s;
      if (s === 'N' || s === M || s === X) continue;
      if (/[AK]/.test(h.hand[s])) return { call, why: `${note}あるので、コントロール紹介を続けて${callText(call)}（${JA_SUIT[s]}のA・K）` };
    }
    const covered = SUITS.every(s => s === M || s === X || /[AK]/.test(h.hand[s]));
    if (covered && legal('4N', c.seq)) return { call: '4N', why: `${note}あり、4${SYM[M]}より下で示せるコントロールはないが全スートにコントロールがあるので4NT（RKCB）` };
    return { call: G, why: `${note}あるが、4${SYM[M]}より下で示せるコントロールがないので${callText(G)}` };
  }, () => null);
  RULES[RULES.length - 1].pre = true;
  // 2M+1（1♥-2♠・1♠-2NT：16点以上の4枚サポート）の後のオープナー
  //   ショートがあれば示す（1♥-2♠の後は 2NT＝♠・3♣・3♦、1♠-2NTの後は 3♣・3♦・3♥）
  //   ショートがなければ：4M＝5332の11点、または12点でやる気0／3♠・3NT（1♥-2♠-3♠・1♠-2NT-3NT）＝12〜14／3M＝15点以上
  //   6枚以上のメジャーは4Mにせず、強さ（6枚目からの加点込み）で3♠・3NTか3M
  const gfNoShort = M => M === 'H' ? '3S' : '3N';
  const gfShortCall = (M, X) => M === 'H' && X === 'S' ? '2N' : '3' + X;
  RD(seq => seq.length === 2 && /^1[HS]$/.test(seq[0]) && seq[1] === LADDER[seq[0][1]].gf ? { M: seq[0][1] } : null, (h, c) => {
    if (c.contested) return null;
    const { M } = c.b, G = '4' + M, mid = gfNoShort(M);
    const shorts = SUITS.filter(x => x !== M && h.len[x] <= 1).sort((a, b) => h.len[a] - h.len[b]);
    if (shorts.length) {
      const call = gfShortCall(M, shorts[0]);
      return { call, why: `GFのレイズ（16点以上）に、${JA_SUIT[shorts[0]]}が${h.len[shorts[0]] ? 'シングルトン' : 'ボイド'}なので${callText(call)}でショートを示す` };
    }
    const six = h.len[M] >= 6, mot = motivation(h, M, c);
    if (!six && ((h.pattern === '5332' && h.adj < 12) || (h.adj < 13 && mot === 0)))
      return { call: G, why: h.pattern === '5332' && h.adj < 12 ? `ショートがなく、5332の11点（最低）なので${callText(G)}` : `ショートがなく、12点でスラムへのやる気がない（A・切り札のKがない）ので${callText(G)}` };
    if (h.adj >= 15) return { call: '3' + M, why: `ショートがなく、15点以上（${fmt(h.adj)}点）なので3${SYM[M]}` };
    return { call: mid, why: `ショートがなく、12〜14点（${fmt(h.adj)}点）なので${callText(mid)}${six ? '（6枚以上のメジャーなので4Mにはしない）' : ''}` };
  }, (call, b) => {
    if (CONTESTED) return null;
    const M = b.M;
    if (call === gfNoShort(M)) return { shows: { hcp: [11, 14.99] }, force: 'GF' };
    if (call === '3' + M) return { shows: { hcp: [15, 37] }, force: 'GF' };
    if (call === '4' + M) return { shows: { hcp: [11, 12.99] } };
    return null;
  });
  RULES[RULES.length - 1].pre = true;
  // 1♥-2♠-3♠・1♠-2NT-3NT（12〜14・ショートなし）へのレイザー：自分の強さ20点以上（合わせて32〜34点）なら、全スートにコントロールがあれば4NT、なければコントロール紹介
  //   （1♥-2♠-3♠-3NT＝♠のコントロール）、全スートにコントロールがあり20点以上ならすぐ4NT。足りなければ4M
  RD(seq => seq.length === 3 && /^1[HS]$/.test(seq[0]) && seq[1] === LADDER[seq[0][1]].gf && seq[2] === gfNoShort(seq[0][1]) ? { M: seq[0][1] } : null, (h, c) => {
    if (c.contested) return null;
    const { M } = c.b, G = '4' + M, str = strengthFor(h, M, c);
    const ctl = x => /[AK]/.test(h.hand[x]) || h.len[x] <= 1;
    const covered = SUITS.every(x => x === M || ctl(x));
    if (str >= 20 && covered) return { call: '4N', why: `オープナーは12〜14点・ショートなし。こちらは${fmt(str)}点で合わせて32点以上、全スートにコントロールがあるので4NT（RKCB）` };
    if (str < 20) return { call: G, why: `オープナーは12〜14点・ショートなし。こちらは${fmt(str)}点で合わせて33点に届かないので${callText(G)}` };
    const order = M === 'H' ? [['3N', 'S'], ['4C', 'C'], ['4D', 'D']] : [['4C', 'C'], ['4D', 'D'], ['4H', 'H']];
    for (const [call, x] of order) if (ctl(x)) return { call, why: `オープナーは12〜14点・ショートなし。こちらは${fmt(str)}点でスラムの可能性があるので${callText(call)}：${JA_SUIT[x]}のコントロール` };
    return { call: G, why: `4${SYM[M]}より下で示せるコントロールがないので${callText(G)}` };
  }, () => null);
  RULES[RULES.length - 1].pre = true;
  // GFのレイズの後：ショートがあればノンジャンプのニュースートで示す
  RD(seq => seq.length === 2 && /^1[HS]$/.test(seq[0]) && GF_RAISE(seq[0][1]).includes(seq[1]) ? { M: seq[0][1] } : null, (h, c) => {
    const { M } = c.b;
    const shorts = SUITS.filter(x => x !== M && h.len[x] <= 1).sort((a, b) => h.len[a] - h.len[b]);
    if (!shorts.length || motivation(h, M, c) < 1) return null;
    const call = cheapest(shorts[0], c.seq);
    if (!call || rankOf(call) >= rankOf('4' + M)) return null;
    return { call, why: `GFのレイズに対して、${JA_SUIT[shorts[0]]}が${h.len[shorts[0]] ? 'シングルトン' : 'ボイド'}なので、ノンジャンプの${callText(call)}でショートを示す` };
  }, () => null);
  RULES[RULES.length - 1].pre = true; // スラムの仕組みより先に見る

  // 4枚サポートのレイズへのオープナー（暫定）
  for (const M of ['H', 'S']) {
    const L = LADDER[M], o = '1' + M, sym = SYM[M];
    const sign = '3' + M, game = '4' + M; // 強さはダミーポイント（パートナーは4枚以上）
    R(`${o} ${L.weak}`, game, (h, c) => h.dp(M, 4) - weakLong(h, M) >= (c.contested ? 19 : 20.5), null, 'パートナーは3〜6点だが、こちらが非常に強い（ダミーポイント20.5点以上）のでゲーム');
    R(`${o} ${L.weak}`, 'P', () => true, null, 'パートナーは3〜6点の弱いレイズなのでパス');
    R(`${o} ${L.s68}`, game, (h, c) => h.dp(M, 4) - weakLong(h, M) >= (c.contested ? 17 : 18), null, 'パートナーは6〜8点の4枚サポート。18点以上なのでゲーム');
    R(`${o} ${L.s68}`, sign, () => true, null, `パートナーは6〜8点の4枚サポート。ゲームには足りないので3${sym}`);
    R(`${o} ${L.r910}`, game, h => h.dp(M, 4) - weakLong(h, M) >= 15, null, 'パートナーは9〜10点の4枚サポート。15点以上なのでゲーム');
    R(`${o} ${L.r910}`, sign, () => true, null, `パートナーは9〜10点の4枚サポート。最低点なので3${sym}`);
    R(`${o} ${L.r1112}`, game, (h, c) => h.dp(M, 4) - weakLong(h, M) >= (c.contested ? 14 : 13), null, 'パートナーは11〜12点の4枚サポート。13点以上なのでゲーム');
    R(`${o} ${L.r1112}`, sign, () => true, null, `パートナーは11〜12点の4枚サポート。最低点なので3${sym}`);
    // 2♠/2NT（16点以上）・強めの12〜15・スプリンターの後は、スラムの仕組み（slamDecide）で決める
    for (const r2 of [L.s68, L.r910, L.r1112]) R(`${o} ${r2} ${sign}`, 'P', () => true, null, 'オープナーがゲームを断ったのでパス');
  }
  R('1M 4M', 'P', () => true, null, 'パートナーがゲームを決めたのでパス');

  // 1M-1NT（セミフォーシング）
  // 1NT応答へのリバース（1stスーツより高いランクの4枚スート、16点以上）
  RD(seq => seq.length === 2 && /^1[CDH]$/.test(seq[0]) && seq[1] === '1N' ? { A: seq[0][1] } : null, (h, c) => {
    const A = c.b.A;
    if (h.balanced || h.adj < 16 || h.len[A] < 5) return null;
    const Z = SUITS.filter(z => RANK(z) > RANK(A) && h.len[z] >= 4 && h.len[z] < h.len[A]).sort((x, y) => h.len[y] - h.len[x] || RANK(x) - RANK(y))[0];
    if (!Z || levelOf(cheapest(Z, c.seq)) !== 2) return null;
    return { call: '2' + Z, why: `${JA_SUIT[Z]}4枚以上・16点以上なのでリバース（2${SYM[Z]}）` };
  }, (call, b) => isBid(call) && call[0] === '2' && RANK(call[1]) > RANK(b.A) && call[1] !== 'N' ? { shows: { [call[1]]: [4, 13], [b.A]: [5, 13], hcp: [16, 21] }, force: 1 } : null);
  R('1M 1N', '2N', h => h.balanced && between(h.hcp, 18, 19), { hcp: [18, 19], bal: true }, 'バランスハンド18〜19点なので2NT');
  R('1M 1N', 'P', h => h.pattern === '5332' && between(h.hcp, 11, 14), { hcp: [11, 14] }, '5332の最低点なのでパス（セミフォーシングなのでパスしてよい）');
  R('1S 1N', '3H', h => h.len.H >= 4 && h.hcp >= 18, { H: [4, 13], hcp: [18, 21] }, 'ハート4枚以上・18点以上なのでジャンプシフト（ゲームフォーシング）', 'GF');
  R('1M 1N', '4M', (h, c) => h.len[c.b.M] >= 6 && h.rebidPts(c.b.M) >= 18, null, 'メジャー6枚以上で18点以上なのでゲーム');
  R('1M 1N', '3M', (h, c) => h.len[c.b.M] >= 6 && h.rebidPts(c.b.M) >= 15.5, (b) => ({ [b.M]: [6, 13], hcp: [15.5, 17.99] }), 'メジャー6枚以上・強い15〜17点なので3メジャーで招待');
  R('1S 1N', '3H', h => h.len.H >= 4 && h.hcp >= 18, { H: [4, 13], hcp: [18, 21] }, 'ハート4枚以上・18点以上なのでジャンプシフト（ゲームフォーシング）', 'GF');
  R('1S 1N', '2H', h => h.len.H >= 4, { H: [4, 13], hcp: [11, 17] }, 'ハート4枚以上なので2♥');
  R('1M 1N', '2M', (h, c) => h.len[c.b.M] >= 6, (b) => ({ [b.M]: [6, 13], hcp: [11, 14] }), 'メジャー6枚以上の最低点なので2メジャー');
  R('1M 1N', '3D', h => h.len.D >= 4 && h.hcp >= 18 && h.len.D >= h.len.C, { D: [4, 13], hcp: [18, 21] }, 'ダイヤ4枚以上・18点以上なのでジャンプシフト（ゲームフォーシング）', 'GF');
  R('1M 1N', '3C', h => h.len.C >= 4 && h.hcp >= 18, { C: [4, 13], hcp: [18, 21] }, 'クラブ4枚以上・18点以上なのでジャンプシフト（ゲームフォーシング）', 'GF');
  R('1M 1N', '2D', h => h.len.D >= 4 && h.len.D > h.len.C, { D: [4, 13], hcp: [11.5, 17.99] }, 'ダイヤが長いので2♦');
  R('1M 1N', '2C', h => h.len.C >= 3, { C: [3, 13], hcp: [11.5, 17.99] }, 'クラブ3枚以上なので2♣（3枚のこともある）');
  R('1M 1N', '2D', h => h.len.D >= 3, { D: [3, 13], hcp: [11.5, 17.99] }, 'ダイヤ3枚以上なので2♦');
  R('1M 1N', '2M', () => true, { hcp: [11.5, 17.99] }, 'ほかに適当なビッドがないのでメジャーをリビッド');

  // オープナーの2つ目のマイナー（2の代）をレスポンダーが3の代にレイズ（1♥-1♠-2♦-3♦・1♥-1NT-2♦-3♦など）＝招待（10〜12点・5枚以上のサポート）
  //   オープナー（強さはフィットしたマイナーのダミーポイントで見る）：
  //   スラムの可能性（ダミーポイント＋パートナー11点で33点以上）があり、3mより上の3の代でショートを示せれば示す（例：1♥-1NT-2♦-3♦-3♠）
  //   1つ目のメジャーが6枚以上でゲームの強さ（12点以上）なら3M（エクストラなメジャーの紹介）
  //   14点以上でアンビッドのスートが止まっていれば（1NTの応答の後はストッパーを問わず）まず3NT
  //   ダミーポイントでゲーム（合わせて28点）に届けば5m。足りなければパス
  RD(seq => seq.length === 4 && /^1[CDHS]$/.test(seq[0]) && /^(1[DHSN])$/.test(seq[1]) && /^2[CD]$/.test(seq[2]) && seq[2][1] !== seq[0][1] && seq[3] === '3' + seq[2][1]
    ? { m: seq[2][1], O: seq[0][1], R: seq[1][1], unbid: SUITS.filter(x => !seq.some(c => c[1] === x)), nt: seq[1] === '1N' } : null, (h, c) => {
    if (c.contested) return null;
    const { m, O, R, unbid, nt } = c.b, dpv = h.dp(m, 5);
    const stopped = unbid.every(x => h.stopper(x));
    if (dpv + 11 >= 33) {
      const sh = SUITS.filter(x => x !== m && x !== O && x !== R && h.len[x] <= 1).map(x => ({ x, call: '3' + x })).find(o => rankOf(o.call) > rankOf('3' + m) && legal(o.call, c.seq));
      if (sh) return { call: sh.call, why: `パートナーの3${SYM[m]}（招待）に、ダミーポイント${fmt(dpv)}点でスラムの可能性がある。${JA_SUIT[sh.x]}が${h.len[sh.x] ? 'シングルトン' : 'ボイド'}なので${callText(sh.call)}でショートを示す（スラムトライ）` };
    }
    if (isMaj(O) && h.len[O] >= 6 && h.adj >= 12 && legal('3' + O, c.seq)) return { call: '3' + O, why: `パートナーの3${SYM[m]}（招待）に、ゲームの強さがあり${JA_SUIT[O]}が${h.len[O]}枚あるので3${SYM[O]}で示す（パートナーは2枚あれば4${SYM[O]}）` };
    if (h.adj >= 14 && (nt || stopped)) return { call: '3N', why: `パートナーの3${SYM[m]}は招待。ゲームの強さ（${fmt(h.adj)}点）が${nt ? 'ある' : `あり、${unbid.map(x => JA_SUIT[x]).join('・')}も止まっている`}ので、まず3NT` };
    if (dpv >= 17) return { call: '5' + m, why: `パートナーの3${SYM[m]}は招待。HCPは${h.rawHcp}点だが、${JA_SUIT[m]}のダミーポイントが${fmt(dpv)}点（パートナーと合わせて28点以上）あるので5${SYM[m]}` };
    return { call: 'P', why: `パートナーの3${SYM[m]}は招待。ゲームには足りない（${fmt(h.adj)}点・ダミーポイント${fmt(dpv)}点）のでパス` };
  }, (call, b) => {
    if (CONTESTED) return null;
    if (call === '3' + b.O && isMaj(b.O)) return { shows: { [b.O]: [6, 13], hcp: [12, 21] }, force: 'GF' };
    if (isBid(call) && call[0] === '3' && call[1] !== b.m && call[1] !== b.O && call[1] !== 'N' && rankOf(call) > rankOf('3' + b.m)) return { shows: { [call[1]]: [0, 1], agree: b.m, ctrl: [call[1]], interest: true }, force: 'GF' };
    return null;
  });
  // オープナーのショート（スラムトライ）へのレスポンダー：ショートのスートに点（3点以上）があり止まっていれば3NT。
  //   ショートのスートのK・Q・Jを除いて10点以上なら、一番安いA・Kを示してコントロール紹介を続ける。足りなければ5m
  RD(seq => seq.length === 5 && /^1[HS]$/.test(seq[0]) && seq[1] === '1N' && /^2[CD]$/.test(seq[2]) && seq[3] === '3' + seq[2][1]
    && /^3[CDHS]$/.test(seq[4]) && seq[4][1] !== seq[0][1] && seq[4][1] !== seq[2][1] ? { m: seq[2][1], X: seq[4][1] } : null, (h, c) => {
    if (c.contested) return null;
    const { m, X } = c.b, G = '5' + m;
    if (h.sHcp[X] >= 3 && h.stopper(X)) return { call: '3N', why: `オープナーのショートの${JA_SUIT[X]}に点がある（無駄になりやすい）ので3NT` };
    const eff = h.adj - [...h.hand[X]].reduce((t, card) => t + ({ K: 3, Q: 2, J: 1 }[card] || 0), 0);
    if (eff >= 10) {
      for (let r = rankOf(c.seq[c.seq.length - 1] === 'P' ? lastBid(c.seq) : c.seq[c.seq.length - 1]) + 1; r < rankOf(G); r++) {
        const s2 = STRAINS[r % 5], call = (Math.floor(r / 5) + 1) + s2;
        if (s2 === 'N' || s2 === m || s2 === X) continue;
        if (/[AK]/.test(h.hand[s2])) return { call, why: `オープナーは${JA_SUIT[X]}がショートのスラムトライ。${JA_SUIT[X]}のK・Q・Jを除いて${fmt(eff)}点あるので、コントロール紹介を続けて${callText(call)}（${JA_SUIT[s2]}のA・K）` };
      }
    }
    return { call: G, why: `オープナーは${JA_SUIT[X]}がショートのスラムトライ。${JA_SUIT[X]}のK・Q・Jを除くと${fmt(eff)}点で足りない（またはコントロールを示せない）ので${callText(G)}` };
  }, () => null);
  RULES[RULES.length - 1].pre = true; // スラムの仕組みより先に見る
  // オープナーの3M（6枚以上・ゲームの強さ）へのレスポンダー：2枚以上あれば4M、なければアンビッドのスートが止まっていれば3NT、止まらなければ5m
  RD(seq => seq.length === 5 && /^1[HS]$/.test(seq[0]) && /^(1[SN])$/.test(seq[1]) && /^2[CD]$/.test(seq[2]) && seq[3] === '3' + seq[2][1] && seq[4] === '3' + seq[0][1]
    ? { m: seq[2][1], O: seq[0][1], unbid: SUITS.filter(x => !seq.some(c => c[1] === x)) } : null, (h, c) => {
    if (c.contested) return null;
    const { m, O, unbid } = c.b;
    if (h.len[O] >= 2) return { call: '4' + O, why: `オープナーは${JA_SUIT[O]}6枚以上。2枚以上あるので4${SYM[O]}` };
    if (unbid.every(x => h.stopper(x))) return { call: '3N', why: `${JA_SUIT[O]}が1枚以下。アンビッドのスートが止まっているので3NT` };
    return { call: '5' + m, why: `${JA_SUIT[O]}が1枚以下で、アンビッドのスートが止まらないので5${SYM[m]}` };
  }, () => null);
  // 1M-1NT-2x のレスポンダー
  R('1M 1N 2m 3M', '4M', (h, c) => h.dp(c.b.M, 3) >= 13, null, 'パートナーは3枚サポートの11〜12点（3〜5点ならジャンプしない）。こちらが上の方なのでゲーム');
  // 1M-1NT-(オープナーの2回目)：6枚以上のスートを持つ11〜12点は、そのスートを3の代で言って招待
  RD(seq => seq.length === 3 && /^1[HS]$/.test(seq[0]) && seq[1] === '1N' && isBid(seq[2]) && seq[2][0] === '2' && !revSeq(seq) ? { M: seq[0][1] } : null, (h, c) => { // リバース（1♥-1NT-2♠）は別扱い
    const { M } = c.b;
    if (h.len[M] >= 3 || (c.seq[2] === '2' + M && h.len[M] >= 2)) return null; // オープナーの6枚のメジャーにフィットがあればそちら
    const s = SUITS.find(x => x !== M && h.len[x] >= 6);
    if (!s || h.adjWith(s) < 10.5 || h.adjWith(s) >= 13 || !legal('3' + s, c.seq)) return null;
    return { call: '3' + s, why: `${JA_SUIT[s]}6枚以上（6枚目からの加点込みで${fmt(h.adjWith(s))}点）で11〜12点なので、${JA_SUIT[s]}を示しながら3${SYM[s]}で招待` };
  }, (call, b, before) => isBid(call) && call[0] === '3' && call[1] !== b.M && call[1] !== 'N' ? { shows: { [call[1]]: [6, 13], hcp: [10.5, 12.99] } } : null);
  R('1M 1N 2m', '3M', (h, c) => h.len[c.b.M] >= 3 && between(supDp(h, c), 11, 12), (b) => ({ [b.M]: [3, 4], hcp: [11, 12.99] }), 'メジャー3枚のサポートで11〜12点（ダミーポイント）なので3メジャーにジャンプ');
  R('1M 1N 2m', '2M', (h, c) => h.len[c.b.M] >= 3 || (h.len[c.b.M] === 2 && h.len[c.b.m] <= 2), null, 'メジャーの方が合うので2メジャーに戻す（プリファレンス）');
  R('1M 1N 2m', '3m', (h, c) => h.len[c.b.m] >= 5 && between(h.hcp, 10, 12), null, 'マイナーのサポートが厚く10〜12点なので3マイナーで招待');
  R('1S 1N 2C', '2D', h => h.len.D >= 6 && h.hcp < 10, null, 'ダイヤ6枚以上で弱いので2♦');
  R('1M 1N 2m', '2H', (h, c) => c.b.M === 'S' && h.len.H >= 6 && h.hcp < 10, null, 'ハート6枚以上で弱いので2♥');
  R('1M 1N 2m', '2N', h => between(h.hcp, 11, 12) && h.balanced, null, '11〜12点のバランスハンドなので2NTで招待');
  R('1M 1N 2m', 'P', () => true, null, 'オープナーの2つ目のスートで止める');
  R('1S 1N 2H', '3H', h => h.len.H >= 4 && between(h.hcp, 10, 12), null, 'ハート4枚以上で10〜12点なので3♥で招待');
  R('1S 1N 2H', '3S', (h, c) => h.len.S >= 3 && between(supDp(h, c), 11, 12), null, 'スペード3枚のサポートで11〜12点（ダミーポイント）なので3♠');
  R('1S 1N 2H', 'P', h => h.len.H >= 3 || (h.len.H === 2 && h.len.S < 2), null, 'ハートで止める');
  R('1S 1N 2H', '2S', () => true, null, 'スペードの方が合うので2♠に戻す');
  R('1M 1N 2M', '4M', (h, c) => h.len[c.b.M] >= 3 && h.dp(c.b.M, 6) >= 11, null, '6枚スートに3枚サポート、11点以上（ダミーポイント）なのでゲーム');
  R('1M 1N 2M', '3M', (h, c) => h.len[c.b.M] >= 2 && between(h.dp(c.b.M, 6), 10, 12), null, '6枚スートに2枚あり10〜12点なので3メジャーで招待');
  R('1M 1N 2M', 'P', () => true, null, '最低点同士なのでパス');
  R('1M 1N 2N', '4M', (h, c) => h.len[c.b.M] >= 3 && supDp(h, c) >= 7, null, '18〜19点に対して7点以上あり、メジャー3枚なので4メジャー');
  R('1M 1N 2N', '3N', h => h.hcp >= 7, null, '18〜19点に対して7点以上あるので3NT');
  R('1M 1N 2N', '3M', (h, c) => h.len[c.b.M] >= 3, null, 'メジャー3枚あるが弱いので3メジャー');
  R('1M 1N 2N', 'P', () => true, null, '弱いのでパス');
  R('1M 1N 3M', '4M', (h, c) => h.dp(c.b.M, 6) >= 8 || (h.hcp >= 7 && h.len[c.b.M] >= 2), null, '招待を受けて4メジャー');
  R('1M 1N 3M', 'P', () => true, null, '弱いので招待を断る');

  // ===== スプリンター（ビッドしたスートが1枚以下。4枚以上のサポートを示すこともある） =====
  //   1. 2/1GFに対するジャンプシフト：レスポンダーのスートに4枚以上・そのスートが1枚以下（やる気に依らない）
  //   2. フィットが決まった後のジャンプシフト：スラムトライ（スラムの可能性があるときだけ）
  //   3. 1Mレスポンスに対するダブルジャンプシフト：Mに4枚以上・1枚以下のスラムトライ（スラムの可能性があるときだけ）
  const jumpIn = (s, seq, n) => { const ch = cheapest(s, seq); return ch && (levelOf(ch) + n) + s; };
  function findSplinter(h, seq, T, excl, n) {
    const cands = SUITS.filter(s => s !== T && !excl.includes(s) && h.len[s] <= 1)
      .sort((a, b) => h.len[a] - h.len[b]);
    for (const s of cands) {
      const call = jumpIn(s, seq, n);
      if (call && levelOf(call) <= 5 && rankOf(call) < rankOf(gameCall(T))) return { s, call };
    }
    return null;
  }
  const isSplinterCall = (call, seq, T, excl, n) => isBid(call) && call[1] !== 'N' && call[1] !== T && !excl.includes(call[1]) &&
    call === jumpIn(call[1], seq, n) && rankOf(call) < rankOf(gameCall(T));
  // ===== 2/1（1M-2X）の後の取り決め（2Mは6枚以上確定） =====
  //   オープナーの2回目（優先順）：
  //     (1♠-2♥で♥3枚以上のレイズ・♣/♦4枚以上のレイズ（スプリンター含む）は後のルール)
  //     7枚以上の良いスート：15点以上でAKQの7枚以上かAKの8枚以上→ジャンプの3M（切り札を決めたスラムトライ）、15点未満→4M
  //     2の代のニュースート（4枚以上）→ 3の代のノンジャンプのニュースート（5-5以上）→ 2M（6枚以上）
  //     → 3の代のノンジャンプのニュースート（5-4で15点以上）→ 2NT（それ以外のすべて。アンビッドのストッパーは保証しない）
  const tw1 = seq => seq.length >= 2 && /^1[HS]$/.test(seq[0]) && isBid(seq[1]) && seq[1][0] === '2' && !['N', seq[0][1]].includes(seq[1][1])
    && seq[1] === cheapest(seq[1][1], [seq[0]]) ? { M: seq[0][1], X: seq[1][1] } : null;
  // 3の代のノンジャンプのニュースート（1♠-2♦-3♣、1♠-2♥-3♣/3♦、1♥-2♦-3♣）
  const tw1New3 = seq => {
    const b = seq.length >= 3 && tw1(seq);
    if (!b || !isBid(seq[2]) || ['N', b.M, b.X].includes(seq[2][1]) || levelOf(seq[2]) !== 3 || seq[2] !== cheapest(seq[2][1], seq.slice(0, 2))) return null;
    return { ...b, Y: seq[2][1] };
  };
  // 平らな手：パートナーのスート以外にシングルトン・ボイドがなく、6枚以上のスートもない
  const flatHand = (h, pSuits) => SUITS.every(s => h.len[s] <= 5 && (h.len[s] >= 2 || pSuits.includes(s)));
  // GFでフィットを示すとき、基本は安い3M（コントロールの紹介の余地を残す）。4Mは平らで切り札にA・Kがなく13点以下の手だけ
  const weakRaise = (h, T, pSuits) => flatHand(h, pSuits) && !/[AK]/.test(h.hand[T]) && h.rawHcp <= 13;
  RD(seq => seq.length === 2 ? tw1(seq) : null, (h, c) => {
    const { M, X } = c.b;
    if (X === 'H' && h.len.H >= 3) return null;                 // 1♠-2♥のレイズ
    if (!isMaj(X) && h.len[X] >= 4) return null;                // マイナーのレイズ（スプリンターを含む）
    if (h.len[M] >= 7 && h.top3(M) >= 2) {
      const solid = (h.len[M] >= 7 && h.top3(M) === 3) || (h.len[M] >= 8 && h.hand[M].startsWith('AK'));
      if (h.rawHcp >= 15 && solid) return { call: '3' + M, why: `${JA_SUIT[M]}が${h.len[M]}枚の良いスート（${h.len[M] >= 8 ? 'AKの8枚以上' : 'AKQの7枚以上'}）で15点以上なので、1つジャンプの3${SYM[M]}（切り札を決めたスラムトライ）` };
      if (h.rawHcp < 15) return { call: '4' + M, why: `${JA_SUIT[M]}が${h.len[M]}枚の良いスートで15点未満なので4${SYM[M]}` };
    }
    // ♥6枚以上で♠4枚（1♥-2X-2♠）は2♥が先（ランクが上のニュースートより6枚目を示す）
    if (M === 'H' && h.len.H >= 6 && h.len.S === 4) return { call: '2H', why: 'ハート6枚以上なので2♥（スペード4枚より先に6枚目を示す）' };
    const new2 = SUITS.filter(s => s !== M && s !== X && h.len[s] >= 4 && levelOf(cheapest(s, c.seq)) === 2)
      .sort((a, b) => h.len[b] - h.len[a] || rankOf(cheapest(a, c.seq)) - rankOf(cheapest(b, c.seq)))[0];
    if (new2) { const call = cheapest(new2, c.seq); return { call, why: `${JA_SUIT[new2]}${h.len[new2]}枚なので${callText(call)}（2の代のニュースートは4枚以上。${h.len[M] >= 6 ? `${JA_SUIT[M]}の6枚目はあとで示す` : '2Mは6枚以上なので'}）` }; }
    const new3 = n => SUITS.filter(s => s !== M && s !== X && h.len[s] >= n && levelOf(cheapest(s, c.seq)) === 3).sort((a, b) => h.len[b] - h.len[a])[0];
    const y5 = new3(5);
    if (y5) { const call = cheapest(y5, c.seq); return { call, why: `${JA_SUIT[M]}と${JA_SUIT[y5]}の5-5以上なので${callText(call)}（3の代のノンジャンプのニュースート＝5-5以上か15点以上）` }; }
    if (h.len[M] >= 6) return { call: '2' + M, why: `${JA_SUIT[M]}6枚以上なので2${SYM[M]}（2Mは6枚以上確定）` };
    // 5332で15〜17点はジャンプの3NT（2NTは12〜14点か18点以上）
    if (h.len[M] === 5 && SUITS.every(s => s === M || (h.len[s] >= 2 && h.len[s] <= 3)) && h.rawHcp >= 15 && h.rawHcp < 18)
      return { call: '3N', why: `${JA_SUIT[M]}5枚の5332で15〜17点（${h.rawHcp}点）なのでジャンプの3NT（2NTは12〜14点か18点以上）` };
    const y4 = new3(4);
    if (y4 && h.rawHcp >= 15) { const call = cheapest(y4, c.seq); return { call, why: `${JA_SUIT[y4]}4枚で15点以上（${fmt(h.adj)}点）なので${callText(call)}（3の代のノンジャンプのニュースート＝5-5以上か15点以上）` }; }
    return { call: '2N', why: `ほかのリビッド（6枚の${JA_SUIT[M]}・4枚の2の代のスート・5-5か15点以上の3の代のスート・サポート）がないので2NT（アンビッドのストッパーは保証しない）` };
  }, (call, b, before) => {
    const { M, X } = b;
    if (call === '3' + M) return { shows: { [M]: [7, 13], hcp: [15, 21.99], agree: M, interest: true } };
    if (call === '4' + M) return { shows: { [M]: [7, 13], hcp: [11.5, 14.99] } };
    if (call === '2' + M) return { shows: { [M]: [6, 13] } };
    if (call === '2N') return { shows: { [M]: [5, 5], ...(isMaj(X) ? {} : { [X]: [0, 3] }) } };
    if (call === '3N') return { shows: { [M]: [5, 5], hcp: [15, 17.99], ...Object.fromEntries(SUITS.filter(s => s !== M).map(s => [s, [2, 3]])) } };
    if (isBid(call) && ![M, X, 'N'].includes(call[1]) && call === cheapest(call[1], before)) return { shows: { [call[1]]: [4, 13], [M]: [5, isMaj(call[1]) ? 13 : 13] } };
    return null;
  });

  // 3の代のノンジャンプのニュースートの後：レスポンダーの一番安いビッド＝アスキング（5-5の15点未満／5-4の15点以上／5-5の15点以上を聞く）
  //   アスキングするのは、オープナーのマイナーにフィットしてスラムの可能性があるか、30点以上のHCPで定量的にスラムの可能性があるとき
  const askOf = seq => { const lb = lastBid(seq), r = lb ? rankOf(lb) + 1 : 0; return (Math.floor(r / 5) + 1) + STRAINS[r % 5]; };
  RD(seq => seq.length === 3 ? tw1New3(seq) : null, (h, c) => {
    const { M, X, Y } = c.b, ask = askOf(c.seq);
    if (h.len[M] >= 3) {
      const three = '3' + M;
      if (three !== ask && legal(three, c.seq) && !weakRaise(h, M, [M, Y])) return { call: three, why: `${JA_SUIT[M]}3枚以上のサポートでフィット（ゲームフォーシング中なので安く3${SYM[M]}）` };
      return { call: '4' + M, why: `${JA_SUIT[M]}3枚以上のサポートがあり、平らで切り札が弱い最低点なので4${SYM[M]}` };
    }
    // オープナーのマイナーに3枚以上（オープナーが5-5ならフィット）で14点以上
    const fitY = h.len[Y] >= 3 && h.rawHcp >= 14, quant = h.rawHcp >= 18;
    if (ask && (fitY || quant)) return { call: ask, why: `${fitY ? `${JA_SUIT[Y]}に${h.len[Y]}枚のサポート（${h.len[Y] >= 4 ? '4枚以上のフィット' : 'パートナーが5-5ならフィット'}）があり14点以上でスラムの可能性がある` : `HCPが${h.rawHcp}点で、パートナーが15点以上なら合わせて30点以上になる`}ので、一番安い${callText(ask)}でアスキング（5-5の15点未満／5-4の15点以上／5-5の15点以上を聞く）` };
    if (h.len[Y] >= 4) { const r4 = '4' + Y; if (legal(r4, c.seq)) return { call: r4, why: `${JA_SUIT[Y]}4枚以上のサポートがあるが、スラムの強さはないので4${SYM[Y]}（レイズ）` }; }
    if (h.len[X] >= 6) { const rb = cheapest(X, c.seq); if (rb && rb !== ask && rankOf(rb) < rankOf('3N')) return { call: rb, why: `${JA_SUIT[X]}6枚以上なので${callText(rb)}（エキストラな枚数を示す）` }; }
    if (h.len[Y] >= 4) {
      const W = SUITS.filter(s => ![M, X, Y].includes(s));
      if (W.every(s => h.stopper(s))) return { call: '3N', why: `${JA_SUIT[Y]}にフィットするがスラムの強さはなく、残りのスートが止まっているので3NT` };
      return { call: '5' + Y, why: `${JA_SUIT[Y]}にフィットし、スラムの強さはなく、ストッパーのないスートがあるので5${SYM[Y]}` };
    }
    return { call: '3N', why: 'スラムの可能性が低く、ほかに示すことがないので3NT' };
  }, (call, b, before) => call === askOf(before) ? { shows: {} } : null);
  // アスキングへのオープナーの答え：
  //   5-5以上で14点以下→1stスートの3の代、5-5以上で15点以上→2つ目のスートの4の代、
  //   5-4ちょうどで15〜17点→3NT、5-4ちょうどで18点以上→ほかの答えに使わない一番安いビッド
  RD(seq => seq.length === 4 && tw1New3(seq) && seq[3] === askOf(seq.slice(0, 3)) ? tw1New3(seq) : null, (h, c) => {
    const { M, Y } = c.b, strong = h.rawHcp >= 15, fiveFive = h.len[Y] >= 5;
    const three = '3' + M;
    if (!fiveFive) {
      if (h.rawHcp < 18) return { call: '3N', why: `アスキングへの答え：${JA_SUIT[M]}と${JA_SUIT[Y]}の5-4ちょうどで15〜17点なので3NT` };
      const other = STRAINS.map(t => cheapest(t, c.seq)).filter(x => x && rankOf(x) < rankOf('3N') && x !== three).sort((a, b) => rankOf(a) - rankOf(b))[0];
      if (other) return { call: other, why: `アスキングへの答え：5-4ちょうどで18点以上なので、ほかの答えに使わない一番安い${callText(other)}` };
      return { call: '3N', why: `アスキングへの答え：5-4ちょうどで18点以上だが、3NTより下にほかのビッドがないので3NT` };
    }
    if (!strong) {
      if (legal(three, c.seq)) return { call: three, why: `アスキングへの答え：5-5以上で14点以下なので1stスートの3${SYM[M]}` };
      return { call: '4' + M, why: `アスキングへの答え：5-5以上で14点以下。3${SYM[M]}が使えないので4${SYM[M]}` };
    }
    return { call: '4' + Y, why: `アスキングへの答え：5-5以上で15点以上なので2つ目のスートの4${SYM[Y]}` };
  }, (call, b, before) => {
    const { M, Y } = b;
    if (call === '3N') return { shows: { [Y]: [4, 4], hcp: [15, 17.99] } };
    if (call === '3' + M || (call === '4' + M && !legal('3' + M, before))) return { shows: { [Y]: [5, 13], hcp: [11.5, 14.99] } };
    if (call === '4' + Y) return { shows: { [Y]: [5, 13], hcp: [15, 21.99], agree: Y }, force: 'GF' };
    if (isBid(call) && rankOf(call) < rankOf('3N')) return { shows: { [Y]: [4, 4], hcp: [18, 21.99] }, force: 'GF' };
    return null;
  });
  // アスキングの答えの後のレスポンダー：オープナーのマイナーにフィット（4枚以上、5-5なら3枚以上）してスラムの可能性があれば、4m（切り札を決める）かRKCB
  RD(seq => seq.length === 5 && tw1New3(seq) && seq[3] === askOf(seq.slice(0, 3)) ? tw1New3(seq) : null, (h, c) => {
    const { M, Y } = c.b, ans = c.seq[4], p = c.partner;
    const fit = h.len[Y] + p[Y][0] >= 8;
    if (!fit) return null;
    const tot = h.rawHcp + p.hcp[0];
    if (ans === '4' + Y) {
      if (tot >= 31 && legal('4N', c.seq)) return { call: '4N', why: `パートナーは5-5以上の15点以上。${JA_SUIT[Y]}でフィットし、合わせて31点以上なので4NT（RKCB）` };
      return { call: '5' + Y, why: `パートナーは5-5以上の15点以上。${JA_SUIT[Y]}でフィットしたがスラムの強さはないので5${SYM[Y]}` };
    }
    if (ans === '3N' || ans === '3' + M) {
      if (tot < 31) return null;
      const four = '4' + Y;
      if (legal(four, c.seq)) return { call: four, why: `${JA_SUIT[Y]}でフィットし、合わせて31点以上（自分${h.rawHcp}点＋パートナーの下限${fmt(p.hcp[0])}点）なので${callText(four)}（切り札を決めてスラムに興味あり）` };
      return null;
    }
    if (isBid(ans) && rankOf(ans) < rankOf('3N')) {
      const four = '4' + Y;
      if (legal(four, c.seq)) return { call: four, why: `パートナーは5-4ちょうどの18点以上。${JA_SUIT[Y]}でフィットしたので${callText(four)}（切り札を決めてスラムに興味あり）` };
    }
    return null;
  }, (call, b) => call === '4' + b.Y ? { shows: { [b.Y]: [3, 13], agree: b.Y, interest: true }, force: 'GF' } : null);

  // レスポンダーの2回目：AKQの7枚以上かAKの8枚以上のマイナーは、ジャンプの4m（切り札を決める強いスラムトライ）
  //   パートナーはコントロールがあればほぼ必ずコントロールの紹介をする
  const solidMinor = (h, X) => !isMaj(X) && ((h.len[X] >= 7 && h.top3(X) === 3) || (h.len[X] >= 8 && /^AK/.test(h.hand[X])));
  RD(seq => seq.length === 3 && tw1(seq) && !isMaj(tw1(seq).X) && isBid(seq[2]) && seq[2][1] !== tw1(seq).X ? tw1(seq) : null, (h, c) => {
    const { X } = c.b, ch = cheapest(X, c.seq), four = '4' + X;
    if (!solidMinor(h, X) || h.rawHcp < 12 || !ch || levelOf(ch) !== 3 || !legal(four, c.seq)) return null;
    return { call: four, why: `${JA_SUIT[X]}が${h.len[X] >= 8 && h.top3(X) < 3 ? 'AKの8枚以上' : 'AKQの7枚以上'}の強いスートなので、ジャンプの${callText(four)}（${JA_SUIT[X]}を切り札に決める強いスラムトライ。パートナーはコントロールがあれば紹介する）` };
  }, (call, b, before) => {
    const ch = cheapest(b.X, before);
    return call === '4' + b.X && ch && levelOf(ch) === 3 ? { shows: { [b.X]: [7, 13], agree: b.X, interest: true, cueAny: true }, force: 'GF' } : null;
  });

  // 2NT（ほかにリビッドのない手）の後のレスポンダー：伝えていない枚数・スートを示す
  //   ♠/♥3枚以上のサポートは後のルール（3M／4M）。自分のスート6枚以上→3の代でリビッド、2つ目の5枚以上のスート→3の代、
  //   18点以上で5枚のスート→リビッド、それ以外は3NT
  RD(seq => seq.length === 3 && seq[2] === '2N' ? tw1(seq) : null, (h, c) => {
    const { M, X } = c.b;
    if (h.len[M] >= 3) return null;
    const rb = cheapest(X, c.seq);
    // 2つ目のスート：オープナーが2NTで否定していないマイナーの4枚以上（メジャーの4枚はオープナーが否定している）
    const y = SUITS.filter(s => s !== M && s !== X && (h.len[s] >= 5 || (!isMaj(s) && h.len[s] >= 4))).sort((a, b) => h.len[b] - h.len[a])[0];
    // 6-5は2つ目の5枚のスートを先に示す（6枚目はあとで）
    if (h.len[X] >= 6 && y && h.len[y] >= 5 && rankOf(cheapest(y, c.seq)) < rankOf('3N')) { const call = cheapest(y, c.seq); return { call, why: `${JA_SUIT[X]}${h.len[X]}枚・${JA_SUIT[y]}${h.len[y]}枚なので、先に2つ目のスートの${callText(call)}（6枚目はあとで示す）` }; }
    if (h.len[X] >= 6 && rb) return { call: rb, why: `${JA_SUIT[X]}${h.len[X]}枚なので${callText(rb)}（6枚目を伝える）` };
    if (y && rankOf(cheapest(y, c.seq)) < rankOf('3N')) { const call = cheapest(y, c.seq); return { call, why: `2つ目のスートの${JA_SUIT[y]}${h.len[y]}枚を示す（${callText(call)}）` }; }
    return { call: '3N', why: 'ほかに伝えることがないので3NT' };
  }, (call, b) => {
    if (isBid(call) && call[1] === b.X && levelOf(call) === 3) return { shows: { [b.X]: [5, 13] } };
    if (isBid(call) && ![b.M, b.X, 'N'].includes(call[1]) && levelOf(call) === 3) return { shows: { [call[1]]: [4, 13] } };
    return null;
  });

  // 2NTの後にレスポンダーがメジャーを3の代でリビッド（6枚以上）：オープナーは2枚以上ならフィット（4M）
  RD(seq => seq.length === 4 && tw1(seq) && seq[2] === '2N' && isMaj(tw1(seq).X) && seq[3] === '3' + tw1(seq).X ? tw1(seq) : null, (h, c) => {
    const { X } = c.b;
    if (h.len[X] < 2 || h.rawHcp >= 17) return null;
    return { call: '4' + X, why: `パートナーは${JA_SUIT[X]}6枚以上。こちらは${h.len[X]}枚あるのでフィットして4${SYM[X]}` };
  }, (call, b) => call === '4' + b.X ? { shows: { [b.X]: [2, 13], agree: b.X } } : null);

  // 2Mリビッド（6枚以上）の後のレスポンダー：2枚以上ならフィット（後のルール）。1枚以下なら、6枚以上の自分のスート→4枚以上の新しいスート→NT
  RD(seq => seq.length === 3 && tw1(seq) && seq[2] === '2' + seq[0][1] ? tw1(seq) : null, (h, c) => {
    const { M, X } = c.b;
    if (h.len[M] >= 2) return null;
    const rb = cheapest(X, c.seq);
    const y = SUITS.filter(s => s !== M && s !== X && h.len[s] >= 4 && rankOf(cheapest(s, c.seq)) < rankOf('3N')).sort((a, b) => h.len[b] - h.len[a])[0];
    if (y) { const call = cheapest(y, c.seq); return { call, why: `${JA_SUIT[M]}のフィットがないので、${JA_SUIT[y]}${h.len[y]}枚を示す（${callText(call)}）` }; }
    // 3の代のリビッド（6枚以上）は、7枚以上（9枚フィットの可能性）・形が尖っている・スラムを見ている強い手だけ。
    //   それ以外の6枚はスラムが無さそうなのでNT（ストッパーは問わない）
    const wild = h.len[X] >= 7 || SUITS.some(s => s !== M && s !== X && h.len[s] <= 1);
    const nt = gfNT(h, c.seq);
    if (h.len[X] >= 6 && rb && (wild || h.rawHcp >= 17)) return { call: rb, why: `${JA_SUIT[M]}のフィットがなく、${JA_SUIT[X]}${h.len[X]}枚で${h.len[X] >= 7 ? '7枚以上' : wild ? '形が尖っている' : `スラムを見ている強さ（${h.rawHcp}点）`}なので${callText(rb)}` };
    if (h.len[X] >= 6) return { call: nt, why: `${JA_SUIT[M]}のフィットがなく、${JA_SUIT[X]}6枚だが形が平らでスラムも無さそうなので${callText(nt)}（3の代のリビッドは7枚以上・尖った形・スラムを見ている強い手）` };
    return { call: nt, why: `${JA_SUIT[M]}のフィットがなく、ほかに示すスートもないので${callText(nt)}` };
  }, () => null);

  // 2の代のニュースートの後のレスポンダー（1♠-2♣-2♦、1♠-2♦-2♥など）
  //   ♠3枚以上のサポートは後のルール。オープナーの2つ目のスートに4枚以上→レイズ、自分のスート6枚以上→リビッド、
  //   4つ目のスートにストッパー→2NT（12〜14・18以上）／3NT（15〜17）、なければ4つ目のスート（ストッパーアスキング）
  RD(seq => {
    const b = seq.length === 3 && tw1(seq);
    if (!b || !isBid(seq[2]) || ['N', b.M, b.X].includes(seq[2][1]) || levelOf(seq[2]) !== 2) return null;
    return { ...b, Y: seq[2][1] };
  }, (h, c) => {
    const { M, X, Y } = c.b;
    // 1stスートに3枚・2つ目のメジャーに4枚なら、4-4のフィットを優先して2つ目のメジャーをレイズ
    if (h.len[M] >= 3 && !(isMaj(Y) && h.len[Y] >= 4 && h.len[M] === 3)) return null;
    // オープナーの2つ目のマイナーに4枚以上：1stスートにちょうど2枚なら、16点以上（スラムを見る）でレイズ、それ以外は2M（#39・#123）
    const minorPref = !isMaj(Y) && h.len[M] === 2 && h.rawHcp < 16 && legal('2' + M, c.seq);
    if (h.len[Y] >= 4 && !minorPref) {
      if (isMaj(Y)) {
        const three = '3' + Y;
        if (!weakRaise(h, Y, [M, Y])) return { call: three, why: `${JA_SUIT[Y]}4枚のサポートでフィット。スラムへのやる気があるので3${SYM[Y]}` };
        return { call: '4' + Y, why: `${JA_SUIT[Y]}4枚のサポートでフィット。スラムへのやる気がないので4${SYM[Y]}` };
      }
      return { call: '3' + Y, why: `${JA_SUIT[Y]}4枚以上のサポートがあるので3${SYM[Y]}（レイズ）` };
    }
    if (h.len[M] === 2 && legal('2' + M, c.seq)) return { call: '2' + M, why: `${JA_SUIT[M]}がちょうど2枚なので2${SYM[M]}（オープナーが6枚以上ならフィット）` };
    const rb = cheapest(X, c.seq);
    // 4つ目のスートの5枚以上（1M-2♦で♦・♣の5-5以上）は3の代でナチュラルに示す
    const W5 = SUITS.find(s => ![M, X, Y].includes(s) && h.len[s] >= 5), w3 = W5 && cheapest(W5, c.seq);
    if (W5 && w3 && levelOf(w3) === 3 && rankOf(w3) < rankOf('3N')) return { call: w3, why: `${JA_SUIT[W5]}${h.len[W5]}枚なので${callText(w3)}（2つ目のスート。${JA_SUIT[X]}と${JA_SUIT[W5]}の5-5以上か、${JA_SUIT[X]}5枚・${JA_SUIT[W5]}6枚以上）` };
    const W = SUITS.find(s => ![M, X, Y].includes(s)), w2 = cheapest(W, c.seq);
    if (h.len[W] >= 4 && w2 && levelOf(w2) === 2) return { call: w2, why: `${JA_SUIT[W]}4枚なので${callText(w2)}（4つ目のスートは4枚か、ストッパーがない手）` };
    if (h.len[X] >= 6 && h.rawHcp >= 17 && rb && rankOf(rb) < rankOf('3N')) return { call: rb, why: `${JA_SUIT[X]}${h.len[X]}枚で強い（${h.rawHcp}点）ので${callText(rb)}（6枚目を伝えてスラムを探す）` };
    if (h.stopper(W)) { const nt = gfNT(h, c.seq); return { call: nt, why: `${JA_SUIT[W]}（4つ目のスート）にストッパーがあるので${callText(nt)}（2NT＝12〜14点か18点以上、3NT＝15〜17点）` }; }
    const w = cheapest(W, c.seq);
    if (w && rankOf(w) < rankOf('3N')) return { call: w, why: `${JA_SUIT[W]}（4つ目のスート）のストッパーがないので${callText(w)}（ストッパーアスキング）` };
    return null;
  }, (call, b) => {
    if (isBid(call) && call[1] === b.Y) return { shows: { [b.Y]: [4, 13], ...(isMaj(b.Y) ? fitShows(call) : {}) } };
    if (isBid(call) && call[1] === b.X) return { shows: { [b.X]: [6, 13] } };
    if (call === '2' + b.M) return { shows: { [b.M]: [2, 2] } };
    return null;
  });

  // 1. 2/1に対するジャンプシフト
  const twoOneSeq = seq => seq.length === 2 && /^1[HS]$/.test(seq[0]) && isBid(seq[1]) && seq[1][0] === '2' && seq[1][1] !== 'N' &&
    seq[1][1] !== seq[0][1] && seq[1] === cheapest(seq[1][1], [seq[0]]) ? { M: seq[0][1], X: seq[1][1] } : null;
  RD(twoOneSeq, (h, c) => {
    const { M, X } = c.b;
    if (h.len[X] < 4) return null;
    const sp = findSplinter(h, c.seq, X, [M], 1);
    // 3NTを超えるスプリンター（1♠-2♦-4♣など）は15点以上を保証する
    if (sp && rankOf(sp.call) > rankOf('3N') && h.adj < 15) return null;
    return sp && { call: sp.call, why: `${JA_SUIT[X]}に4枚以上のサポートがあり、${JA_SUIT[sp.s]}が1枚以下なのでスプリンター（${callText(sp.call)}。${rankOf(sp.call) > rankOf('3N') ? '3NTを超えるので15点以上' : 'GFなのでやる気に依らない'}）` };
  }, (call, b, before) => isSplinterCall(call, before, b.X, [b.M], 1)
    ? { shows: { [b.X]: [4, 13], [call[1]]: [0, 1], agree: b.X, ctrl: [call[1]], ...(rankOf(call) > rankOf('3N') ? { hcp: [15, 21.99] } : {}) }, force: 'GF' } : null);
  // 2. フィットが決まった後のジャンプシフト
  const NONGF_RAISE = { H: ['2H', LADDER.H.weak, LADDER.H.s68, LADDER.H.r910, LADDER.H.r1112], S: ['2S', LADDER.S.weak, LADDER.S.s68, LADDER.S.r910, LADDER.S.r1112] };
  const fitDoneSeq = seq => {
    if (seq.length === 2 && /^1[HS]$/.test(seq[0]) && NONGF_RAISE[seq[0][1]].includes(seq[1])) return { T: seq[0][1], excl: [] };
    if (seq.length === 3 && seq[0][0] === '1' && /^1[HS]$/.test(seq[1]) && seq[2] === '2' + seq[1][1]) return { T: seq[1][1], excl: [seq[0][1]] };
    return null;
  };
  RD(fitDoneSeq, (h, c) => {
    const { T, excl } = c.b, p = c.partner.hcp;
    if (strengthFor(h, T, c) + (p[0] + Math.min(p[1], p[0] + 8)) / 2 < 31) return null;
    const sp = findSplinter(h, c.seq, T, excl, 1);
    return sp && { call: sp.call, why: `${JA_SUIT[T]}のフィットが決まり、スラムの可能性があるので、${JA_SUIT[sp.s]}が1枚以下を示すスプリンター（${callText(sp.call)}）でスラムトライ` };
  }, (call, b, before) => isSplinterCall(call, before, b.T, b.excl, 1)
    ? { shows: { [call[1]]: [0, 1], agree: b.T, ctrl: [call[1]], interest: true }, force: 'GF' } : null);
  // 3. 1Mレスポンスに対するダブルジャンプシフト
  RD(seq => seq.length === 2 && /^1[CDH]$/.test(seq[0]) && /^1[HS]$/.test(seq[1]) && seq[0] !== seq[1] ? { X: seq[0][1], M: seq[1][1] } : null, (h, c) => {
    const { X, M } = c.b;
    // オープナーのスラムトライ：パートナーのA2枚と切り札のQくらいでスモールスラムがほぼメイクする強さ（21点以上）
    if (h.len[M] < 4 || h.dp(M, 4) < 21) return null;
    const sp = findSplinter(h, c.seq, M, [X], 2);
    return sp && { call: sp.call, why: `${JA_SUIT[M]}に4枚以上のフィットがあり、${JA_SUIT[sp.s]}が1枚以下でスラムの可能性があるので、ダブルジャンプのスプリンター（${callText(sp.call)}）` };
  }, (call, b, before) => isSplinterCall(call, before, b.M, [b.X], 2)
    ? { shows: { [b.M]: [4, 13], [call[1]]: [0, 1], hcp: [21, 24.99], agree: b.M, ctrl: [call[1]], interest: true }, force: 'GF' } : null);

  // 1H-1S のオープナー
  R('1H 1S', '4S', h => h.len.S >= 4 && h.dp('S', 4) >= 18, { S: [4, 4], hcp: [14, 21] }, 'スペード4枚のサポートで18点以上（ダミーポイント）なので4♠');
  R('1H 1S', '3S', h => h.len.S >= 4 && between(h.dp('S', 4), 15, 17), { S: [4, 4], hcp: [15, 17] }, 'スペード4枚のサポートで15〜17点なので3♠');
  R('1H 1S', '2S', h => h.len.S >= 4, { S: [4, 4], hcp: [11, 14] }, 'スペード4枚のサポートがあるので2♠');
  R('1H 1S', '1N', h => h.balanced && h.hcp < 15, { hcp: [11.5, 14.99], bal: true, S: [0, 3] }, 'バランスハンドの最低点なので1NT');
  R('1H 1S', '2N', h => h.balanced && between(h.hcp, 18, 19), { hcp: [18, 19], bal: true, S: [0, 3] }, 'バランスハンド18〜19点なので2NT');
  R('1H 1S', '4H', h => h.len.H >= 6 && h.rebidPts('H') >= 18, { H: [6, 13], hcp: [18, 21.99] }, 'ハート6枚以上で18点以上なので4♥');
  R('1H 1S', '3H', h => h.len.H >= 6 && h.rebidPts('H') >= 15.5, { H: [6, 13], hcp: [15.5, 17.99] }, 'ハート6枚以上・強い15〜17点なので3♥');
  R('1H 1S', '3C', h => h.len.C >= 4 && h.hcp >= 18, { C: [4, 13], hcp: [18, 21] }, '18点以上でクラブ4枚以上なのでジャンプシフト（ゲームフォーシング）', 'GF');
  R('1H 1S', '3D', h => h.len.D >= 4 && h.hcp >= 18, { D: [4, 13], hcp: [18, 21] }, '18点以上でダイヤ4枚以上なのでジャンプシフト（ゲームフォーシング）', 'GF');
  R('1H 1S', '2H', h => h.len.H >= 6, { H: [6, 13], hcp: [11, 14] }, 'ハート6枚以上なので2♥');
  R('1H 1S', '2D', h => h.len.D >= 4 && h.len.D > h.len.C, { D: [4, 13], hcp: [11.5, 17.99] }, 'ダイヤ4枚以上なので2♦（低いランクのニュースート：15点まで、強い15〜17点は3回目に招待）');
  R('1H 1S', '2C', h => h.len.C >= 4, { C: [4, 13], hcp: [11.5, 17.99] }, 'クラブ4枚以上なので2♣（低いランクのニュースート：15点まで、強い15〜17点は3回目に招待）');
  R('1H 1S', '2D', h => h.len.D >= 4, { D: [4, 13], hcp: [11.5, 17.99] }, 'ダイヤ4枚以上なので2♦（低いランクのニュースート：15点まで、強い15〜17点は3回目に招待）');
  R('1H 1S', '2H', () => true, null, 'ほかに適当なビッドがないので2♥');

  // 2/1 のあとのオープナー
  R('1S 2H', '3H', (h, c) => h.len.H >= 3 && motivation(h, 'H', c) >= 1, { H: [3, 13], agree: 'H', interest: true },
    (h, c) => `ハート3枚以上のサポートでフィット。ゲームフォーシング中で、スラムへのやる気が${motivation(h, 'H', c)}（1以上）なので3♥（スラムに興味あり）`);
  R('1S 2H', '4H', h => h.len.H >= 3, { H: [3, 13], agree: 'H' }, 'ハート3枚以上のサポートでフィット。スラムへのやる気がない（0）ので4♥（スラムに興味なし）');
  R('1M 2m', '2M', (h, c) => h.len[c.b.M] >= 6, (b) => ({ [b.M]: [6, 13] }), 'メジャー6枚以上なので2メジャー');
  R('1M 2X', '2D', (h, c) => c.b.X === 'C' && h.len.D >= 4, { D: [4, 13] }, 'ダイヤ4枚以上なので2♦');
  R('1M 2X', '2H', (h, c) => c.b.M === 'S' && c.b.X !== 'H' && h.len.H >= 4, { H: [4, 13] }, 'ハート4枚以上なので2♥');
  R('1M 2X', '2S', (h, c) => c.b.M === 'H' && h.len.S >= 4, { S: [4, 13] }, 'スペード4枚以上なので2♠');
  R('1M 2X', '3X', (h, c) => c.b.X !== 'H' && h.len[c.b.X] >= 4, (b) => ({ [b.X]: [4, 13] }), 'パートナーのマイナーに4枚以上のサポートがあるので3マイナー');
  R('1M 2X', '3C', (h, c) => c.b.X === 'D' && h.len.C >= 4, { C: [4, 13] }, 'クラブ4枚以上なので3♣');
  R('1M 2X', '2N', h => h.balanced, { bal: true }, 'バランスハンドなので2NT');
  R('1M 2X', '2M', () => true, (b) => ({ [b.M]: [5, 13] }), 'ほかに適当なビッドがないのでメジャーをリビッド');

  // ===== 1マイナーオープン後 =====
  // ダブルジャンプシフト（スプリンター）：1D-3C（ナチュラルの招待）を除く1mへの3の代のジャンプシフト。
  //   4441のショート（マイナー4枚）を示し、ショート以外に12点以上。4枚メジャーがあっても1Mより優先
  //   （1♦-4♣は♣のショートの4441/5440。従来どおりスラムの仕組みで続ける）
  //   競り合いの中では以前のまま（4441/5440・12〜15点、マイナーの合意）
  const splinter = (m, short) => (h, c) => c.contested
    ? (h.pattern === '4441' || h.pattern === '5440') && h.len[m] >= 4 && h.len[short] <= 1 && between(h.hcp, 12, 15)
    : h.pattern === '4441' && h.len[m] === 4 && h.len[short] === 1 && h.hcp - h.sHcp[short] >= 12;
  for (const [open, short, call] of [['1C', 'D', '3D'], ['1C', 'H', '3H'], ['1C', 'S', '3S'], ['1D', 'H', '3H'], ['1D', 'S', '3S']]) {
    const m = open[1], others = SUITS.filter(x => x !== short);
    R(open, call, splinter(m, short), () => CONTESTED ? { [m]: [4, 5], [short]: [0, 1], hcp: [12, 15.99], agree: m, ctrl: [short] } : { ...Object.fromEntries(others.map(x => [x, [4, 4]])), [short]: [0, 1], hcp: [12, 37] },
      `4441で${JA_SUIT[short]}がシングルトン、ショート以外に12点以上なのでダブルジャンプシフト（スプリンター：${JA_SUIT[short]}のショートを示す）`, 'GF');
  }
  R('1D', '4C', (h) => (h.pattern === '4441' || h.pattern === '5440') && h.len.D >= 4 && h.len.C <= 1 && between(h.hcp, 12, 15),
    { D: [4, 5], C: [0, 1], hcp: [12, 15.99], agree: 'D', ctrl: ['C'] }, 'ダイヤ4枚以上のサポートがあり、クラブがシングルトン以下の4441/5440形なので4♣（スプリンター）', 'GF');
  // 1m-3X（スプリンター）の後のオープナー
  //   スラムに役立つ点（ショート以外）が13点未満で、ショートに4点以上 → 3NT
  //   それ以外はトランプを決める：4枚メジャー → 3M（ゲームより下で言えれば。スラムに興味あり）／4M、マイナー4枚以上 → 4m（スラムに興味あり）／5m
  //   フィットがない（4枚のスートがない）：ショートにJ以上があれば3NT、なければ内容の良い方のメジャーで4M（4-3）
  RD(seq => seq.length === 2 && /^1[CD]$/.test(seq[0]) && /^3[DHS]$/.test(seq[1]) && !(seq[0] === '1D' && seq[1] === '3C') && seq[1][1] !== seq[0][1] ? { m: seq[0][1], X: seq[1][1] } : null, (h, c) => {
    if (c.contested) return null;
    const { m, X } = c.b, s = c.seq;
    const shortPts = h.sHcp[X], useful = h.adj - shortPts;
    if (useful < 13 && shortPts >= 4) return { call: '3N', why: `スラムに役立つ点（${JA_SUIT[X]}以外）が13点未満で、パートナーのショートの${JA_SUIT[X]}に${shortPts}点あるので3NT` };
    const M = ['S', 'H'].find(x => x !== X && h.len[x] >= 4);
    if (M) {
      const ch = cheapest(M, s);
      if (useful >= 13 && rankOf(ch) < rankOf('4' + M)) return { call: ch, why: `${JA_SUIT[M]}4枚でフィット。スラムに役立つ点が13点以上あるので${callText(ch)}（切り札を決めてスラムに興味あり）` };
      return { call: '4' + M, why: `${JA_SUIT[M]}4枚でフィット。${useful >= 13 ? 'ゲームより下で切り札を決められないので' : 'スラムに役立つ点が13点未満なので'}4${SYM[M]}` };
    }
    const mm = [m, m === 'C' ? 'D' : 'C'].find(x => x !== X && h.len[x] >= 4);
    if (mm) {
      if (useful >= 13) return { call: '4' + mm, why: `${JA_SUIT[mm]}4枚以上でフィット。スラムに役立つ点が13点以上あるので4${SYM[mm]}（切り札を決めてスラムに興味あり）` };
      return { call: '5' + mm, why: `${JA_SUIT[mm]}4枚以上でフィット。スラムに役立つ点が13点未満で、${JA_SUIT[X]}に点がない（3点以下）ので5${SYM[mm]}` };
    }
    if (shortPts >= 1) return { call: '3N', why: `4枚のフィットがなく、パートナーのショートの${JA_SUIT[X]}にJ以上があるので3NT` };
    const Ms = ['S', 'H'].filter(x => x !== X).sort((a, b) => h.sHcp[b] - h.sHcp[a] || h.len[b] - h.len[a]);
    return { call: '4' + Ms[0], why: `4枚のフィットがなく、パートナーのショートの${JA_SUIT[X]}にも点がないので、内容の良い方の${JA_SUIT[Ms[0]]}で4${SYM[Ms[0]]}（4-3のフィット）` };
  }, (call, b) => {
    if (!isBid(call) || CONTESTED) return null;
    if (call === '3N') return { shows: { stop: [b.X] } };
    if (levelOf(call) === 3 && isMaj(call[1])) return { shows: { [call[1]]: [4, 13], agree: call[1], interest: true }, force: 'GF' };
    if (levelOf(call) === 4 && !isMaj(call[1])) return { shows: { [call[1]]: [4, 13], agree: call[1], interest: true }, force: 'GF' };
    return { shows: { [call[1]]: [levelOf(call) === 4 ? 3 : 4, 13] } };
  });
  const bidMajorFirst = h => h.len.H >= 4 || h.len.S >= 4;
  // 4点を超えたら応答。ただし6点未満でA・Kが1枚もない（コントロール0）なら4Mのチャンスが薄いのでパス
  // 1のレベルのスートの応答：点数＋形（ボイド+3、シングルトン+1、4枚を超える1枚ごとに+1）が6以上。
  //   A・Kが1枚もない手は、シングルトンかボイドがあるときだけ
  const respPts = h => h.adj + SUITS.reduce((t, s) => t + (h.len[s] === 0 ? 3 : h.len[s] === 1 ? 1 : 0) + Math.max(0, h.len[s] - 4), 0);
  const resp4 = h => respPts(h) >= 6 && (SUITS.some(s => /[AK]/.test(h.hand[s])) || SUITS.some(s => h.len[s] <= 1));
  // 1♣-1NTは♣4枚以上を保証（♣3枚以下の手はほかの応答をする）。♦4枚・♣4枚以上の弱い手は1NTを選ぶことがある
  R('1C', '1N', h => !bidMajorFirst(h) && h.len.C >= 4 && h.len.D === 4 && h.adj >= 6 && h.adj < 11, { hcp: [6, 10.99], C: [4, 13], S: [0, 3], H: [0, 3] },
    '4枚メジャーがなく、♣4枚以上・♦4枚の6〜10点なので1NT（1♣-1NTは♣4枚以上を保証し、♣のレイズとして働く）');
  R('1C', '1D', h => h.adj >= 6 && h.len.D >= 4 && (!bidMajorFirst(h) || (h.len.D >= 5 && h.hcp >= 11 && h.len.D > h.len.H && h.len.D > h.len.S)),
    { D: [4, 13], hcp: [6, 37] }, 'ダイヤ4枚以上（4枚メジャーがないか、ダイヤがずっと長く強い）なので1♦', 1);
  // ♦5枚以上のサポートがあるGFの手は、2♣ではなくインバーテッドの2♦から
  R('1D', '2D', h => h.hcp >= 12 && h.len.D >= 5 && h.len.C >= 5 && Math.max(h.len.H, h.len.S) <= 3, { D: [5, 13], hcp: [12, 37], S: [0, 3], H: [0, 3] },
    'ダイヤ5枚以上のサポートがあるGFの手なので、クラブを示すよりインバーテッドの2♦（ゲームフォーシング）', 'GF');
  // マイナーのジャンプシフト（1♦-3♣、1♣-2♦）：ナチュラルな6枚以上のインビテーション（HCP 9〜11点。私の判断）
  // 1♦-2♣（GF）の強さ：HCP12点以上。ただしHCP12点で中身の薄い♣6枚以上（AKQのうち1枚以下）はGFにしない
  const gf1D2C = h => h.hcp >= 12 && h.rawHcp >= 12 && !(h.rawHcp <= 12 && h.len.C >= 6 && h.top3('C') <= 1);
  R('1D', '3C', h => h.len.C >= 6 && h.rawHcp >= 9 && (h.rawHcp <= 11 || (h.rawHcp <= 12 && h.top3('C') <= 1)) && !gf1D2C(h) && Math.max(h.len.H, h.len.S) <= 3, { C: [6, 13], hcp: [9, 12.99], S: [0, 3], H: [0, 3] },
    h => `クラブ6枚以上でゲームフォーシングの強さはない（${h.rawHcp >= 12 ? 'HCP12点でクラブの中身が薄い' : 'HCP 9〜11点'}）ので、ジャンプシフトの3♣（ナチュラルな6枚以上のインビテーション）`);
  R('1C', '2D', h => h.len.D >= 6 && h.rawHcp >= 9 && h.rawHcp <= 11 && Math.max(h.len.H, h.len.S) <= 3, { D: [6, 13], hcp: [9, 12.99], S: [0, 3], H: [0, 3] },
    'ダイヤ6枚以上でゲームフォーシングの強さはない（HCP 9〜11点）ので、ジャンプシフトの2♦（ナチュラルな6枚以上のインビテーション）');
  // GFの強さで♣6枚以上なら、4枚メジャーがあっても2/1の2♣から（メジャーはあとで示す）
  R('1D', '2C', h => gf1D2C(h) && h.len.C >= 5 && Math.max(h.len.H, h.len.S) <= 4, { C: [5, 13], hcp: [12, 37] }, 'GFの強さでクラブ5枚以上なので、4枚メジャーより2/1の2♣を優先（メジャーはあとで示す。5枚以上のメジャーなら1Mが最優先）', 'GF');
  R('1m', '1S', h => resp4(h) && h.len.S >= 4 && (h.len.S > h.len.H || (h.len.S === h.len.H && h.len.S >= 5)), { S: [4, 13], hcp: [6, 37] }, 'スペード4枚以上（ハートより長い）なので1♠', 1);
  R('1m', '1H', h => resp4(h) && h.len.H >= 4, { H: [4, 13], hcp: [6, 37] }, 'ハート4枚以上なので1♥（4-4のメジャーはハートから）', 1);
  R('1m', '1S', h => resp4(h) && h.len.S >= 4, { S: [4, 13], hcp: [6, 37] }, 'スペード4枚以上なので1♠', 1);
  R('1D', '2C', h => gf1D2C(h) && h.len.C >= 5, { C: [5, 13], hcp: [12, 37], S: [0, 3], H: [0, 3] }, 'クラブ5枚以上・12点以上なので2♣（2/1ゲームフォーシング）', 'GF');
  R('1m', '2m', (h, c) => h.adj >= 13 && h.len[c.b.m] >= (c.b.m === 'C' ? 5 : 4), (b) => ({ [b.m]: [b.m === 'C' ? 5 : 4, 13], hcp: [13, 37], S: [0, 3], H: [0, 3] }),
    '4枚メジャーがなくマイナーのサポートがあり13点以上なのでインバーテッド・マイナーレイズ（ゲームフォーシング）', 'GF');
  R('1m', '2H', (h, c) => h.len[c.b.m] >= 4 && h.adj >= 10.5 && h.adj < 13, (b) => ({ [b.m]: [4, 13], hcp: [10, 12], S: [0, 3], H: [0, 3] }), 'マイナー4枚以上のサポートで強めの10〜12点なので2♥（GFではないレイズ）', 1);
  R('1m', '2S', (h, c) => (h.len[c.b.m] >= 6 || (h.len[c.b.m] === 5 && (SUITS.some(s => s !== c.b.m && h.len[s] >= 5) || SUITS.some(s => h.len[s] <= 1)))) && h.adj >= 7 && h.adj < 10.5, (b) => ({ [b.m]: [5, 13], hcp: [7, 10], S: [0, 3], H: [0, 3] }), 'マイナー6枚以上（5枚なら5-5や1345のような形）のサポートで7〜9点（弱めの10点まで）なので2♠（GFではないレイズ）', 1);
  R('1m', '3m', (h, c) => h.len[c.b.m] >= 5 && h.adj >= 3 && h.adj < 7, (b) => ({ [b.m]: [5, 13], hcp: [3, 6], S: [0, 3], H: [0, 3] }), 'マイナー5枚以上のサポートでとても弱いので3マイナー（プリエンプティブ・レイズ）');
  R('1m', '3N', h => h.balanced && between(h.hcp, 13, 15), { hcp: [13, 15], bal: true, S: [0, 3], H: [0, 3] }, '4枚メジャーがないバランスハンド13〜15点なので3NT');
  R('1m', '2N', h => h.balanced && between(h.hcp, 11, 12), { hcp: [11, 12], bal: true, S: [0, 3], H: [0, 3] }, '4枚メジャーがないバランスハンド11〜12点なので2NTで招待');
  R('1m', '1N', h => h.adj >= 6 && h.adj < 11, (b) => ({ hcp: [6, 10], S: [0, 3], H: [0, 3], ...(b.m === 'C' ? { C: [4, 13] } : {}) }), '4枚メジャーがなく6〜10点なので1NT');
  R('1m', '2m', (h, c) => h.adj >= 13 && h.len[c.b.m] >= 4, (b) => ({ [b.m]: [4, 13], hcp: [13, 37] }), '強いがほかに適当なビッドがないのでインバーテッド・マイナーレイズ（ゲームフォーシング）', 'GF');
  R('1m', 'P', () => true, { hcp: [0, 5] }, '5点以下なのでパス');

  // ===== 1♦-2♣（2/1 GF）の後：機械的に決まる取り決め =====
  // オープナーの2回目（優先順）：♣4枚以上→レイズ（メジャーが1枚以下ならジャンプのスプリンター3M、なければ3♣）
  //   → ♦5枚以上→2♦ → 4枚メジャー→下から → どれもない3343→2NT（12〜14か18〜19。18〜19は後で4NTで6NTに招待）
  R('1D 2C', '3H', h => h.len.C >= 4 && h.len.H <= 1 && h.len.H <= h.len.S, { C: [4, 13], H: [0, 1], agree: 'C', ctrl: ['H'] },
    'クラブ4枚以上のサポートがあり、ハートが1枚以下なのでスプリンターの3♥');
  R('1D 2C', '3S', h => h.len.C >= 4 && h.len.S <= 1, { C: [4, 13], S: [0, 1], agree: 'C', ctrl: ['S'] },
    'クラブ4枚以上のサポートがあり、スペードが1枚以下なのでスプリンターの3♠');
  R('1D 2C', '3C', h => h.len.C >= 4, { C: [4, 13] }, 'クラブ4枚以上のサポートがあるので3♣（レイズが最優先）');
  R('1D 2C', '2D', h => h.len.D >= 5, { D: [5, 13], C: [0, 3] }, 'クラブのサポートがなく、ダイヤ5枚以上なので2♦');
  R('1D 2C', '2H', h => h.len.H >= 4, { H: [4, 13], D: [0, 4], C: [0, 3] }, 'クラブのサポートもダイヤ5枚もなく、ハート4枚なので2♥（4枚メジャーは下から）');
  R('1D 2C', '2S', h => h.len.S >= 4, { S: [4, 13], H: [0, 3], D: [0, 4], C: [0, 3] }, 'クラブのサポートもダイヤ5枚もハート4枚もなく、スペード4枚なので2♠');
  R('1D 2C', '2N', () => true, { bal: true, S: [2, 3], H: [2, 3], D: [4, 4], C: [2, 3], hcp: [11.5, 19.99] },
    'どれにも当てはまらない3343なので2NT（15〜17点は1NTオープンなので、12〜14点か18〜19点。18〜19点なら後で4NTで6NTに招待）');

  // 3♣のレイズの後のレスポンダー：3M＝ストッパーを示す（もう一方のメジャーはない）、3♦＝♣のスラムトライ
  RD('1D 2C 3C', (h, c) => {
    const st = strengthFor(h, 'C', c);
    if (st >= 17) return { call: '3D', why: `クラブのフィットで、スラムの可能性がある強さ（${fmt(st)}点）なので3♦（クラブのスラムトライ）` };
    const hs = h.stopper('H'), ss = h.stopper('S');
    if (hs && ss) return { call: '3N', why: '両方のメジャーにストッパーがあるので3NT' };
    if (hs) return { call: '3H', why: 'ハートにストッパーがある（スペードはない）ので3♥（ストッパーを示す）' };
    if (ss) return { call: '3S', why: 'スペードにストッパーがある（ハートはない）ので3♠（ストッパーを示す）' };
    return { call: '5C', why: 'メジャーのストッパーがなく、スラムの強さもないので5♣' };
  }, call => call === '3D' ? { shows: { agree: 'C', interest: true } } : call === '3H' ? { shows: { stop: ['H'] } } : call === '3S' ? { shows: { stop: ['S'] } } : null);
  R('1D 2C 3C 3H', '3N', h => h.stopper('S'), { stop: ['S'] }, 'パートナーはハートのストッパーを示した。スペードのストッパーがあるので3NT');
  R('1D 2C 3C 3H', '5C', () => true, null, 'スペードのストッパーがないので5♣');
  R('1D 2C 3C 3S', '3N', h => h.stopper('H'), { stop: ['H'] }, 'パートナーはスペードのストッパーを示した。ハートのストッパーがあるので3NT');
  R('1D 2C 3C 3S', '5C', () => true, null, 'ハートのストッパーがないので5♣');
  R('1D 2C 3C 5C', 'P', () => true, null, 'パートナーのサインオフなのでパス');
  R('1D 2C 3C 3N', 'P', () => true, null, 'パートナーが3NTを選んだのでパス');

  // スプリンター（3H/3S）の後のレスポンダー：そこに5点以上あり、サイドが12点未満なら3NT。
  //   サイドに12点以上あればコントロールの紹介（4NT＝RKCB）、それ以外は5♣でサインオフ
  for (const M of ['H', 'S']) {
    RD('1D 2C 3' + M, (h, c) => {
      const w = h.sHcp[M], side = h.rawHcp - w;
      if (w >= 5 && side < 12) return { call: '3N', why: `スプリンターの${JA_SUIT[M]}に${w}点（ストッパー）があり、サイドが12点未満（${side}点）なので3NT` };
      if (side >= 12) {
        if (side >= 16) return { call: '4N', why: `サイドに${side}点あり、スラムの可能性が高いので4NT（RKCB）` };
        const cand = SUITS.filter(s => s !== 'C' && s !== M && hasControl(h, s, c)).map(s => cheapest(s, c.seq)).filter(x => x && rankOf(x) < rankOf('5C'))
          .sort((a, b) => rankOf(a) - rankOf(b));
        if (cand[0]) return { call: cand[0], why: `サイドに${side}点あり、スラムの可能性があるので${callText(cand[0])}（コントロールの紹介）` };
      }
      return { call: '5C', why: `サイドが12点未満（${side}点）で、スプリンターのスートに5点以上のストッパーもないので5♣でサインオフ` };
    }, () => null);
    RULES[RULES.length - 1].pre = true; // スラムの仕組みより先に見る
  }

  // 2♦（♦5枚以上）の後のレスポンダー：4枚メジャー→2M、♦3枚→3♦、♣6枚（5枚なら18点以上）→3♣、
  //   メジャー両方にストッパー→2NT（12〜14・18以上）／3NT（15〜17）、ストッパーのないメジャーがあればそのスートを低い代で
  RD('1D 2C 2D', (h, c) => {
    if (h.len.H >= 4) return { call: '2H', why: 'ハート4枚なので2♥（4枚メジャーの紹介）' };
    if (h.len.S >= 4) return { call: '2S', why: 'スペード4枚なので2♠（4枚メジャーの紹介）' };
    if (h.len.D >= 3) return { call: '3D', why: 'ダイヤ3枚以上なので3♦（レイズ）' };
    if (h.len.C >= 6 || (h.len.C >= 5 && h.adj >= 18)) return { call: '3C', why: h.len.C >= 6 ? 'クラブ6枚以上なので3♣' : 'クラブ5枚で18点以上なので3♣' };
    const hs = h.stopper('H'), ss = h.stopper('S');
    if (hs && ss) { const nt = gfNT(h, c.seq); return { call: nt, why: `両方のメジャーにストッパーがあるので${callText(nt)}（2NT＝12〜14点か18点以上、3NT＝15〜17点）` }; }
    const u = hs ? 'S' : 'H';
    return { call: '2' + u, why: `${JA_SUIT[u]}のストッパーがないので2${SYM[u]}（4枚メジャーのこともストッパーがないこともある）` };
  }, call => /^2[HS]$/.test(call) ? { shows: {} } : call === '3D' ? { shows: { D: [3, 13] } } : call === '3C' ? { shows: { C: [5, 13] } }
    : /^[23]N$/.test(call) ? { shows: { stop: ['H', 'S'] } } : null);

  // 1♦-2♣-2♦-2M（4枚かストッパーなし）のオープナー：M4枚→3M、♣3枚→3♣、もう一方のメジャーのストッパー→2NT、♦6枚以上→3♦、それ以外は2NT
  for (const M of ['H', 'S']) {
    const O = M === 'H' ? 'S' : 'H';
    R('1D 2C 2D 2' + M, '3' + M, h => h.len[M] >= 4, { [M]: [4, 13] }, `${JA_SUIT[M]}4枚あるので3${SYM[M]}`);
    R('1D 2C 2D 2' + M, '3C', h => h.len.C >= 3, { C: [3, 3] }, 'クラブ3枚のサポートがあるので3♣（まだ伝えていないフィット）');
    //   （♦6枚以上は2NTより先：2NTは♣3枚も♦6枚もないことを示す。#70・#191）
    R('1D 2C 2D 2' + M, '3D', h => h.len.D >= 6, { D: [6, 13], C: [0, 2] }, 'ダイヤ6枚以上なので3♦（クラブ3枚はない）');
    R('1D 2C 2D 2' + M, '2N', h => h.stopper(O) && h.stopper(M), { stop: [O, M], D: [5, 5], C: [0, 2] }, `${JA_SUIT[O]}と${JA_SUIT[M]}にストッパーがあるので2NT（クラブ3枚・ダイヤ6枚はない）`);
    R('1D 2C 2D 2' + M, '2N', () => true, { D: [5, 5], C: [0, 2] }, 'ほかに示すことがないので2NT（クラブ3枚・ダイヤ6枚はない）');
  }
  // 1♦-2♣-2♦-2M-2NT（♣3枚・♦6枚なし）-3♣（♣6枚以上）のオープナー：♣2枚でフィット。スラムに興味があり♦にA・Kがあれば3♦
  //   （2NTで♦6枚を否定しているので3♦はナチュラルではなく、♣を切り札に決めた♦のコントロールの紹介。#70）
  R('1D 2C 2D 2M 2N 3C', '3D', (h, c) => h.len.C >= 2 && /[AK]/.test(h.hand.D) && motivation(h, 'C', c) >= 1, { C: [2, 2], agree: 'C', interest: true, ctrl: ['D'], cue: true },
    'パートナーはクラブ6枚以上。2枚でフィットし、スラムに興味があるので3♦（2NTで♦6枚を否定しているので、♣を切り札に決めた♦のコントロールの紹介）', 'GF');
  // 1♦-2♣-2♦-2NTのオープナー：♣3枚→3♣、それ以外は3NT
  R('1D 2C 2D 2N', '3C', h => h.len.C >= 3, { C: [3, 3] }, 'クラブ3枚のサポートがあるので3♣（まだ伝えていないフィット）');
  R('1D 2C 2D 2N', '3N', () => true, null, 'ほかに示すことがないので3NT');
  // 1♦-2♣-2♦-3♣（♣6枚以上）のオープナー：ストッパーを示す（3♥＝♥あり♠なし、3♠＝♠あり♥なし、両方→3NT）
  R('1D 2C 2D 3C', '3N', h => h.stopper('H') && h.stopper('S'), { stop: ['H', 'S'] }, '両方のメジャーにストッパーがあるので3NT');
  R('1D 2C 2D 3C', '3H', h => h.stopper('H'), { stop: ['H'] }, 'ハートにストッパーがある（スペードはない）ので3♥（ストッパーを示す）');
  R('1D 2C 2D 3C', '3S', h => h.stopper('S'), { stop: ['S'] }, 'スペードにストッパーがある（ハートはない）ので3♠（ストッパーを示す）');
  R('1D 2C 2D 3C', '3D', h => h.len.D >= 6, { D: [6, 13] }, 'メジャーのストッパーがなく、ダイヤ6枚以上なので3♦');
  R('1D 2C 2D 3C', '4C', () => true, { C: [2, 2] }, 'メジャーのストッパーがないので4♣');

  // 2♥（♥4枚、♦5枚以上はない）の後のレスポンダー：♥4枚→スラムへのやる気で3♥／4♥、♠4枚→2♠、♣6枚（5枚なら18点以上）→3♣、
  //   ♠のストッパー→2NT（12〜14・18以上）／3NT（15〜17）、ストッパーもなければ2♠（2♠は♠4枚か♠のストッパーなし）
  RD('1D 2C 2H', (h, c) => {
    if (h.len.H >= 4) return motivation(h, 'H', c) >= 1 ? { call: '3H', why: `ハート4枚でフィット。スラムへのやる気が${motivation(h, 'H', c)}（1以上）なので3♥` } : { call: '4H', why: 'ハート4枚でフィット。スラムへのやる気がないので4♥' };
    if (h.len.S >= 4) return { call: '2S', why: 'スペード4枚なので2♠' };
    if (h.len.C >= 6 || (h.len.C >= 5 && h.adj >= 18)) return { call: '3C', why: h.len.C >= 6 ? 'クラブ6枚以上なので3♣' : 'クラブ5枚で18点以上なので3♣' };
    if (h.stopper('S')) { const nt = gfNT(h, c.seq); return { call: nt, why: `スペードのストッパーがあるので${callText(nt)}（2NT＝12〜14点か18点以上、3NT＝15〜17点）` }; }
    return { call: '2S', why: 'スペードのストッパーがないので2♠（2♠はスペード4枚か、スペードのストッパーがない手）' };
  }, call => call === '3H' ? { shows: { H: [4, 13], agree: 'H', interest: true } } : call === '4H' ? { shows: { H: [4, 13], agree: 'H' } }
    : call === '2S' ? { shows: {} } : call === '3C' ? { shows: { C: [5, 13] } } : /^[23]N$/.test(call) ? { shows: { stop: ['S'] } } : null);
  // 1♦-2♣-2♥-2♠のオープナー：♠4枚→3♠、♠のストッパー→2NT、♣3枚→3♣、どれもなければほかのビッド
  R('1D 2C 2H 2S', '3S', h => h.len.S >= 4, { S: [4, 13] }, 'スペード4枚あるので3♠');
  R('1D 2C 2H 2S', '2N', h => h.stopper('S'), { stop: ['S'] }, 'スペード4枚はないが、スペードのストッパーがあるので2NT');
  R('1D 2C 2H 2S', '3C', h => h.len.C >= 3, { C: [3, 3] }, 'スペード4枚もストッパーもないが、クラブ3枚あるので3♣');
  R('1D 2C 2H 2S', '3D', () => true, { D: [4, 13] }, 'スペード4枚もストッパーもクラブ3枚もないので3♦');

  // 1♦-2♣-2NT（12〜14か18〜19）-3NT：18〜19点なら4NT（6NTへの招待）、パートナーは14点以上なら6NT
  R('1D 2C 2N 3N', '4N', h => h.hcp >= 18, { hcp: [18, 19.99] }, '18〜19点なので4NT（6NTへの招待）');
  R('1D 2C 2N 3N', 'P', () => true, null, '12〜14点なのでパス');
  R('1D 2C 2N 3N 4N', '6N', h => h.adj >= 14, null, 'パートナーは18〜19点。こちらが14点以上で合わせて32点以上なので6NT');
  R('1D 2C 2N 3N 4N', 'P', () => true, null, 'パートナーは18〜19点。こちらが14点未満なのでパス');

  // 1m-1M のオープナー
  R('1m 1M', '4M', (h, c) => h.len[c.b.M] >= 4 && h.dp(c.b.M, 4) >= 18, (b) => ({ [b.M]: [4, 4], hcp: [14, 21] }), 'メジャー4枚のサポートで18点以上（ダミーポイント）なのでゲーム');
  R('1m 1M', '3M', (h, c) => h.len[c.b.M] >= 4 && between(h.dp(c.b.M, 4), 15, 17), (b) => ({ [b.M]: [4, 4], hcp: [15, 17] }), 'メジャー4枚のサポートで15〜17点なのでジャンプレイズ');
  R('1m 1M', '2M', (h, c) => h.len[c.b.M] >= 4, (b) => ({ [b.M]: [4, 4], hcp: [11, 14] }), 'メジャー4枚のサポートがあるので2メジャー');
  R('1m 1H', '1S', h => !h.balanced && h.len.S >= 4 && h.hcp < 18, { S: [4, 4], H: [0, 3], hcp: [11.5, 17.99] }, 'スペード4枚があるアンバランスハンドなので1♠（3つ目のスート。バランスハンドなら1NT）');
  R('1m 1M', '1N', h => h.balanced && h.hcp < 15, (b) => ({ hcp: [11.5, 14.99], bal: true, [b.M]: [2, 3] }), 'バランスハンドの最低点なので1NT（4枚スートがあってもバランスハンドは1NT）');
  R('1m 1M', '2N', h => h.balanced && between(h.hcp, 18, 19), (b) => ({ hcp: [18, 19], bal: true, [b.M]: [2, 3] }), 'バランスハンド18〜19点なので2NT');
  R('1D 1M', '2H', (h, c) => c.b.M === 'S' && h.len.H >= 4 && h.len.D >= 5 && h.hcp >= 16, { H: [4, 4], D: [5, 13], hcp: [16, 21] }, 'ハート4枚・16点以上なのでリバース（2♥）', 1);
  R('1C 1S', '2H', h => h.len.H >= 4 && h.len.C >= 5 && h.hcp >= 16, { H: [4, 13], C: [5, 13], hcp: [16, 21] }, 'ハート4枚・16点以上なのでリバース（2♥）', 1);
  R('1C 1M', '2D', h => h.len.D >= 4 && h.len.C >= 5 && h.hcp >= 16, { D: [4, 13], C: [5, 13], hcp: [16, 21] }, 'ダイヤ4枚・16点以上なのでリバース（2♦）', 1);
  // 6枚スートのリビッド：弱い15点以下＝2の代、強い15〜17点＝3の代、それより強い＝3NT
  R('1m 1M', '3N', (h, c) => h.len[c.b.m] >= 6 && h.rebidPts(c.b.m) >= 18, (b) => ({ [b.m]: [6, 13], hcp: [18, 21.99] }), 'マイナー6枚以上で18点以上なので3NT（6枚スートのリビッド：15点以下＝2、強い15〜17＝3、それより強い＝3NT）');
  R('1m 1M', '3m', (h, c) => h.len[c.b.m] >= 6 && h.rebidPts(c.b.m) >= 15.5 && h.rebidPts(c.b.m) < 18, (b) => ({ [b.m]: [6, 13], hcp: [15.5, 17.99] }), 'マイナー6枚以上・強い15〜17点なので3マイナー');
  R('1m 1M', '2N', (h, c) => h.pattern === '4441' && h.len[c.b.M] <= 1 && h.adj >= 18 && h.adj < 20, (b) => ({ hcp: [18, 19.99] }),
    '18〜19点の4441で、パートナーのスートが1枚。リバースには1stスーツ5枚以上が必要なので2NT');
  R('1D 1M', '3C', h => h.len.C >= 4 && h.hcp >= 18, { C: [4, 13], hcp: [18, 21] }, '18点以上でクラブ4枚以上なのでジャンプシフト（ゲームフォーシング）', 'GF');
  R('1D 1M', '2C', h => h.len.C >= 4 && h.len.D < 6, { C: [4, 13], hcp: [11.5, 17.99] }, 'クラブ4枚以上のアンバランスハンドなので2♣（低いランクのニュースート：15点まで、強い15〜17点は3回目に招待）');
  R('1m 1M', '2m', (h, c) => h.len[c.b.m] >= 6 && h.rebidPts(c.b.m) < 15.5, (b) => ({ [b.m]: [6, 13], hcp: [11.5, 15.49] }), 'マイナー6枚以上なので2マイナー（2mのリビッドは6枚以上）');
  R('1m 1M', '2M', (h, c) => h.len[c.b.M] >= 3 && h.hcp < 15, null, 'メジャー3枚サポートで形が悪いので2メジャー');
  R('1m 1M', '1N', h => h.hcp < 15, (b) => ({ hcp: [11, 14] }), 'ほかに適当なビッドがないので1NT（6枚以上を誤魔化すよりバランスハンドを誤魔化す方が良い）');
  R('1m 1M', '2N', () => true, (b) => ({ hcp: [18, 19] }), '18点以上でほかに適当なビッドがないので2NT');
  // 1m-1M-2m のレスポンダー（2のレベルのニュースートはインビテーション以上）
  //   1♣-1♠-2♣：2♦＝インビ以上（♦と無関係・♥4枚なし）／ 2♥＝♥ちょうど4枚・インビ以上 ／ 2♠＝6枚以上のサインオフ
  //     （2♠はニュースートではない。GFは♥の有無で2♦か2♥から）
  //   1♣-1♥-2♣：2♦＝インビ以上（♦と無関係）／ 2♥＝6枚以上のサインオフ ／ 2♠＝GF（♠と無関係。オープナーは♠4枚なし）
  //   1♦-1♥-2♦：2♥＝6枚以上のサインオフ（ニュースートではない）／ 2♠＝GF（♠と無関係）／ 3♣＝♥と♣の5-5以上・インビ
  //   1♦-1♠-2♦：2♥＝♥ちょうど4枚・インビ以上 ／ 2♠＝6枚以上のサインオフ ／ 3♣＝♣と無関係、♥4枚なしのGF
  //   それ以外の3のレベルのニュースート＝5-5以上のインビ
  const M2 = {
    'C S': { inv: '2D', four: '2H', gf: null, sign: '2S' },
    'C H': { inv: '2D', four: null, gf: '2S', sign: '2H' },
    'D H': { inv: null, four: null, gf: '2S', sign: '2H' },
    'D S': { inv: null, four: '2H', gf: '3C', sign: '2S' },
  };
  RD(seq => seq.length === 3 && /^1[CD]$/.test(seq[0]) && /^1[HS]$/.test(seq[1]) && seq[2] === '2' + seq[0][1]
    ? { m: seq[0][1], M: seq[1][1], O: seq[1][1] === 'H' ? 'S' : 'H', t: M2[seq[0][1] + ' ' + seq[1][1]] } : null, (h, c) => {
    const { m, M, O, t } = c.b;
    // オープナーのリビッドしたマイナーに1枚以下（ミスフィット）なら1点低く評価し、6枚目以降の加点も入れない
    const v = h.len[m] <= 1 ? h.adjNoLen - 1 : h.adj;
    // もう一方のメジャーちょうど4枚は、別のフィットの可能性があるのでミスフィットでも示す
    if (h.adj >= 10.5 && t.four && h.len[O] === 4) return { call: t.four, why: `${JA_SUIT[O]}ちょうど4枚でインビテーション以上なので${callText(t.four)}` };
    if (v < 10.5) {
      if (t.sign && h.len[M] >= 6) return { call: t.sign, why: `${JA_SUIT[M]}6枚以上で弱い${h.len[m] <= 1 ? `（パートナーの${JA_SUIT[m]}に1枚以下なので低く評価）` : ''}ので${callText(t.sign)}（サインオフ）` };
      return null;
    }
    if (v >= 13 && m === 'C' && M === 'H') {
      // 1♣-1♥-2♣：GFは2♦からでも2♠からでも示せる。ストッパーがある方、両方あるなら低い方
      const call = !h.stopper('D') && h.stopper('S') ? '2S' : '2D';
      return { call, why: `ゲームの点数がある。GFは2♦でも2♠でも示せるので、${h.stopper('D') && h.stopper('S') ? '両方ストッパーがあるので低い方の2♦' : `ストッパーがある${callText(call)}`}` };
    }
    if (v >= 13 && t.gf) return { call: t.gf, why: `ゲームの点数があるので${callText(t.gf)}（スートに関係ないゲームフォーシング）` };
    if (v >= 13 && t.inv) return { call: t.inv, why: `ゲームの点数があるので、まずインビテーション以上の${callText(t.inv)}（スートに関係ない）から` };
    const X = SUITS.find(x => x !== M && x !== m && h.len[x] >= 5);
    if (h.len[M] >= 5 && X) { const x3 = cheapest(X, c.seq); if (levelOf(x3) === 3 && x3 !== t.gf) return { call: x3, why: `${JA_SUIT[M]}と${JA_SUIT[X]}の5-5以上でインビテーションなので${callText(x3)}` }; }
    if (t.inv) return { call: t.inv, why: `インビテーション以上の点数なので${callText(t.inv)}（スートに関係ないインビテーション以上）` };
    if (h.len[M] >= 6) return { call: '3' + M, why: `${JA_SUIT[M]}6枚以上でインビテーションなので3${SYM[M]}` };
    if (h.len[m] >= 4) return { call: '3' + m, why: `${JA_SUIT[m]}のサポートがありインビテーションなので3${SYM[m]}` };
    return { call: '2N', why: 'インビテーションの点数なので2NT' };
  }, (call, b) => {
    const t = b.t;
    if (call === t.four) return { shows: { [b.O]: [4, 4], hcp: [10.5, 37] }, force: 1 };
    if (call === t.inv) return { shows: { hcp: [10.5, 37] }, force: 1 };
    if (call === t.gf) return { shows: { hcp: [13, 37] }, force: 'GF' };
    if (call === t.sign) return { shows: { [b.M]: [6, 13], hcp: [0, 10.49] } };
    if (isBid(call) && call[0] === '3' && call[1] !== 'N' && call[1] !== b.m && call[1] !== b.M) return { shows: { [b.M]: [5, 13], [call[1]]: [5, 13], hcp: [10.5, 12.99] } };
    return null;
  });
  // 1x-1M-2M-3M（招待）：オープナーは上の方（ダミーポイント13点以上）なら受ける。パートナーがパス済みかどうかは考えない
  R(seq => seq.length === 4 && seq[0][0] === '1' && /^1[HS]$/.test(seq[1]) && seq[2] === '2' + seq[1][1] && seq[3] === '3' + seq[1][1] ? { M: seq[1][1] } : null,
    '4M', (h, c) => h.dp(c.b.M, 4) >= 13, null, (h, c) => `招待に対して上の方（ダミーポイント${fmt(h.dp(c.b.M, 4))}点）なのでゲーム`);
  R(seq => seq.length === 4 && seq[0][0] === '1' && /^1[HS]$/.test(seq[1]) && seq[2] === '2' + seq[1][1] && seq[3] === '3' + seq[1][1] ? { M: seq[1][1] } : null,
    'P', () => true, null, '招待に対して最低点なのでパス');
  // 1m-x-2m-4m：♣のサポートの招待は3mがあるので、4mはスラムトライ（パスできない）
  R(seq => seq.length === 3 && /^1[CD]$/.test(seq[0]) && seq[1][0] === '1' && seq[2] === '2' + seq[0][1] ? { m: seq[0][1] } : null,
    '4m', () => false, (b) => ({ [b.m]: [3, 13], agree: b.m, interest: true }), 'スラムトライ', 'GF');
  // オープナー：インビ以上・GFの人工的なビッドに対して、パートナーのMの3枚サポートを最優先で示す
  RD(seq => {
    if (seq.length !== 4 || !/^1[CD]$/.test(seq[0]) || !/^1[HS]$/.test(seq[1]) || seq[2] !== '2' + seq[0][1]) return null;
    const t = M2[seq[0][1] + ' ' + seq[1][1]];
    return seq[3] === t.inv || seq[3] === t.gf || seq[3] === t.four ? { m: seq[0][1], M: seq[1][1], t } : null;
  }, (h, c) => {
    const { M } = c.b;
    if (h.len[M] >= 3) { const call = cheapest(M, c.seq); return { call, why: `パートナーの${JA_SUIT[M]}に3枚サポートがあるので、フィットの可能性を最優先で示す（${callText(call)}）` }; }
    return null;
  }, (call, b) => isBid(call) && call[1] === b.M ? { shows: { [b.M]: [3, 3] } } : null);
  // フィットが決まった後（ジャンプレイズの後など）、別のスートのビッドはより上を目指す：ノンジャンプの4のレベルはコントロール
  RD(seq => seq.length === 3 && /^1[CDH]$/.test(seq[0]) && /^1[HS]$/.test(seq[1]) && seq[2] === '3' + seq[1][1] ? { M: seq[1][1] } : null, (h, c) => {
    const { M } = c.b;
    // ジャンプレイズ（15〜17）を受けて、合計が29点ぐらいあればコントロールでスラムトライ
    const p = c.partner.hcp;
    if (h.adj + (p[0] + Math.min(p[1], p[0] + 8)) / 2 < 29 || motivation(h, M, c) < 2) return null;
    for (let r = rankOf('3' + M) + 1; r < rankOf('4' + M); r++) {
      const s = STRAINS[r % 5], call = (Math.floor(r / 5) + 1) + s;
      if (s !== 'N' && s !== M && hasControl(h, s, c)) return { call, why: `フィットが決まり、2人の強さを合わせるとスラムの可能性があるので${callText(call)}：${JA_SUIT[s]}のコントロールを示す` };
    }
    return null;
  }, (call, b, before) => isBid(call) && call[1] !== 'N' && call[1] !== b.M && rankOf(call) < rankOf('4' + b.M)
    ? { shows: { agree: b.M, interest: true, ctrl: [call[1]] }, force: 'GF' } : null);
  // 1C-1D のオープナー
  R('1C 1D', '1H', h => !h.balanced && h.len.H >= 4, { H: [4, 13], hcp: [11.5, 17.99] }, 'ハート4枚があるアンバランスハンドなので1♥（3つ目のスート。バランスハンドなら1NT）');
  R('1C 1D', '1S', h => !h.balanced && h.len.S >= 4, { S: [4, 13], H: [0, 3], hcp: [11.5, 17.99] }, 'スペード4枚があるアンバランスハンドなので1♠（3つ目のスート）');
  R('1C 1D', '1N', h => h.balanced && h.hcp < 15, { hcp: [11.5, 14.99], bal: true }, 'バランスハンドの最低点なので1NT');
  R('1C 1D', '2N', h => h.balanced && between(h.hcp, 18, 19), { hcp: [18, 19], bal: true }, 'バランスハンド18〜19点なので2NT');
  R('1C 1D', '2D', h => h.len.D >= 4, { D: [4, 13] }, 'ダイヤ4枚以上のサポートがあるので2♦');
  R('1C 1D', '2C', h => h.len.C >= 6, { C: [6, 13] }, 'クラブ6枚以上なので2♣（2mのリビッドは6枚以上）');
  R('1C 1D', '1N', () => true, null, 'ほかに適当なビッドがないので1NT');
  // 1m-1NT, 1m-2NT, 1m-3NT, 1m-3m
  R('1C 1N', '2C', h => h.len.C >= 4 && h.adj < 18, null, 'パートナーは♣4枚以上を持っているので、1NTより2♣の方がプレイしやすい');
  R('1D 1N', '3C', h => h.len.C >= 4 && h.adj >= 18, { C: [4, 13], hcp: [18, 21] }, '18点以上でクラブ4枚以上なのでジャンプシフト（ゲームフォーシング）', 'GF');
  R('1m 1N', '3N', (h, c) => h.len[c.b.m] >= 7 && h.top5(c.b.m) >= 4 && h.adj >= 16, { hcp: [14, 21.99] }, '長く強いマイナーがトリックになるので3NTをプレイしたい');
  R('1m 1N', 'P', h => h.balanced && h.hcp < 15, { hcp: [11.5, 15.99] }, 'バランスハンドの最低点なのでパス');
  R('1m 1N', '3N', h => h.balanced && h.hcp >= 18, { hcp: [14, 21.99] }, 'バランスハンド18〜19点。1m-1NTの後だけは2NTでなく3NT');
  R('1m 1N', '3N', (h, c) => h.len[c.b.m] >= 6 && h.rebidPts(c.b.m) >= 18, { hcp: [14, 21.99] }, 'マイナー6枚以上で18点以上なので3NT');
  R('1m 1N', '3m', (h, c) => h.len[c.b.m] >= 6 && h.rebidPts(c.b.m) >= 15.5, (b) => ({ [b.m]: [6, 13], hcp: [15.5, 17.99] }), 'マイナー6枚以上・強い15〜17点なので3マイナー');
  R('1C 1N 2C', 'P', () => true, null, 'オープナーが♣でのプレイを選んだのでパス');
  R('1D 1N 2C 2N', '3N', h => h.adj >= 16, null, '強いので招待を受けて3NT');
  R('1D 1N', '2C', h => h.len.C >= 4, null, 'クラブ4枚以上なので2♣');
  R('1m 1N', '2m', (h, c) => h.len[c.b.m] >= 6, (b) => ({ [b.m]: [6, 13], hcp: [11.5, 15.49] }), 'マイナー6枚以上なので2マイナー');
  R('1m 1N', '3N', h => h.adj >= 18, { hcp: [18, 21] }, '18点以上の強い手で、ジャンプシフト・リバースで示すスートがないので、1NTにパスせず3NT');
  R('1m 1N', 'P', () => true, null, 'ほかのリビッドに当てはまらない（ゲームの見込みも、示したいスートもない）のでパス');
  R('1m 2N', '3N', h => h.hcp >= 13, { hcp: [13, 21] }, '招待を受けて3NT');
  R('1m 2N', '3m', (h, c) => h.len[c.b.m] >= 6, null, '最低点でマイナーが長いので3マイナー');
  R('1m 2N', 'P', () => true, null, '最低点なのでパス');
  R('1m 3N', 'P', () => true, null, 'パートナーがゲームを決めたのでパス');
  R('1m 3m', '3N', h => h.hcp >= 18 && h.balanced, null, '強いバランスハンドなので3NT');
  R('1m 3m', 'P', () => true, null, 'パートナーは弱いのでパス');
  // ===== 1m-2♥（リミットレイズ）・1m-2♠（ミックスドレイズ）の後 =====
  //   1m-2♥：2NT・3m＝サインオフ / 2♠＝GF・ショートなし / 3X＝ショート（GF） / 3NT＝プレイ
  //     2♠に対するレイザー：2NT＝4枚サポート・ショートなし / 3m＝5枚以上・ショートなし / 3X＝ショート
  //   1m-2♠：3m＝サインオフ / 2NT＝GF・ショートなし / 3X＝ショート（GF） / 3NT＝プレイ（A・Kの少ない手）
  //     2NTに対するレイザー：3m＝ショートなし / 3X＝ショート
  //   ショートなしどうしの後は、インバーテッドと同じストッパーショーイング（invStopSeq）
  const shortOf = (h, m) => SUITS.filter(x => x !== m && h.len[x] <= 1).sort((a, b) => h.len[a] - h.len[b])[0] || null;
  const shortWhy = (h, x) => `${JA_SUIT[x]}が${h.len[x] ? 'シングルトン' : 'ボイド'}`;
  const ctrlCount = h => SUITS.reduce((t, s) => t + (h.hand[s].includes('A') ? 2 : 0) + (h.hand[s].includes('K') ? 1 : 0), 0);
  const mRaise = (seq, r) => seq.length >= 2 && /^1[CD]$/.test(seq[0]) && seq[1] === r ? seq[0][1] : null;
  const shortInterp = (call, m) => isBid(call) && levelOf(call) === 3 && call[1] !== m && call[1] !== 'N'
    ? { shows: { [call[1]]: [0, 1], agree: m, ctrl: [call[1]] }, force: 'GF' } : null;
  const noShort = m => Object.fromEntries(SUITS.filter(x => x !== m).map(x => [x, [2, 13]]));
  RD(seq => seq.length === 2 && mRaise(seq, '2H') ? { m: seq[0][1] } : null, (h, c) => {
    if (c.contested) return null;
    const { m } = c.b, sh = shortOf(h, m);
    const v = h.adj + (sh ? (h.len[sh] ? 1 : 2) : 0);
    const majStop = h.stopper('H') && h.stopper('S');
    if (v < 14) {
      if (h.balanced && majStop) return { call: '2N', why: 'パートナーは10〜12点のサポート。最低点のバランスハンドでメジャーが止まっているので2NT（サインオフ）' };
      return { call: '3' + m, why: `パートナーは10〜12点のサポート。最低点なので3${SYM[m]}（サインオフ）` };
    }
    if (sh) return { call: '3' + sh, why: `ゲームの点数があり、${shortWhy(h, sh)}なので3${SYM[sh]}（ショート。GF）` };
    if (h.hcp < 18 && ((h.balanced && majStop) || SUITS.filter(x => x !== m).every(x => h.stopper(x))))
      return { call: '3N', why: 'ゲームの点数があり、メジャーが止まっていてスラムの可能性は低いので3NT' };
    return { call: '2S', why: `ゲームの点数があり、ショートがないので2♠（GF。${h.hcp >= 18 ? 'スラムの可能性を探る' : 'ストッパーを探す'}）` };
  }, (call, b) => {
    if (CONTESTED) return null;
    const m = b.m;
    if (call === '2S') return { shows: { ...noShort(m), hcp: [13, 21] }, force: 'GF' };
    if (call === '2N') return { shows: { bal: true, stop: ['H', 'S'], hcp: [11.5, 13.99] } };
    if (call === '3' + m) return { shows: { hcp: [11.5, 13.99] } };
    if (call === '3N') return { shows: { stop: ['H', 'S'], hcp: [13.5, 17.99] } };
    return shortInterp(call, m);
  });
  RD(seq => seq.length === 3 && mRaise(seq, '2H') && seq[2] === '2S' ? { m: seq[0][1] } : null, (h, c) => {
    if (c.contested) return null;
    const { m } = c.b, sh = shortOf(h, m);
    if (sh) return { call: '3' + sh, why: `${shortWhy(h, sh)}なので3${SYM[sh]}（ショート）` };
    if (h.len[m] >= 5) return { call: '3' + m, why: `${JA_SUIT[m]}5枚以上でショートがないので3${SYM[m]}` };
    return { call: '2N', why: `${JA_SUIT[m]}4枚でショートがないので2NT` };
  }, (call, b) => {
    if (CONTESTED) return null;
    const m = b.m;
    if (call === '2N') return { shows: { [m]: [4, 4], ...noShort(m) } };
    if (call === '3' + m) return { shows: { [m]: [5, 13], ...noShort(m) } };
    return shortInterp(call, m);
  });
  RD(seq => seq.length === 2 && mRaise(seq, '2S') ? { m: seq[0][1] } : null, (h, c) => {
    if (c.contested) return null;
    const { m } = c.b, sh = shortOf(h, m);
    const v = h.adj + (sh ? (h.len[sh] ? 1 : 2) : 0);
    if (v < 16) return { call: '3' + m, why: `パートナーは7〜9点のサポート。ゲームの点数がないので3${SYM[m]}（サインオフ）` };
    if (sh) return { call: '3' + sh, why: `ゲームの点数があり、${shortWhy(h, sh)}なので3${SYM[sh]}（ショート。GF）` };
    if (h.balanced && h.stopper('H') && h.stopper('S') && ctrlCount(h) <= 4)
      return { call: '3N', why: `メジャーが止まっていて、A・Kが少ない（コントロール${ctrlCount(h)}）のでスートではなく3NT` };
    return { call: '2N', why: 'ゲームの点数があり、ショートがないので2NT（GF。パートナーのショートを聞く）' };
  }, (call, b) => {
    if (CONTESTED) return null;
    const m = b.m;
    if (call === '2N') return { shows: { ...noShort(m), hcp: [15, 21] }, force: 'GF' };
    if (call === '3' + m) return { shows: { hcp: [11.5, 15.99] } };
    if (call === '3N') return { shows: { bal: true, stop: ['H', 'S'], hcp: [15, 19.99] } };
    return shortInterp(call, m);
  });
  RD(seq => seq.length === 3 && mRaise(seq, '2S') && seq[2] === '2N' ? { m: seq[0][1] } : null, (h, c) => {
    if (c.contested) return null;
    const { m } = c.b, sh = shortOf(h, m);
    if (sh) return { call: '3' + sh, why: `${shortWhy(h, sh)}なので3${SYM[sh]}（ショート）` };
    return { call: '3' + m, why: `ショートがないので3${SYM[m]}` };
  }, (call, b) => {
    if (CONTESTED) return null;
    const m = b.m;
    if (call === '3' + m) return { shows: { [m]: [5, 13], ...noShort(m) } };
    return shortInterp(call, m);
  });
  R('1m 2H 2N', 'P', () => true, null, 'オープナーがサインオフしたのでパス');
  // 競り合いの中では以前のまま
  R('1m 2H', '3N', h => h.hcp >= 14 && (h.balanced || (h.stopper('H') && h.stopper('S'))), null, 'パートナーは10〜12点のサポート。14点以上でメジャーが止まっているので3NT');
  R('1m 2H', '5m', h => h.hcp >= 15, null, 'パートナーは10〜12点のサポート。強いのでマイナーのゲーム');
  R('1m 2H', '3m', () => true, null, 'パートナーは10〜12点のサポート。最低点なので3マイナーで止める');
  R('1m 2S', '3N', h => h.hcp >= 17 && (h.balanced || (h.stopper('H') && h.stopper('S'))), null, 'パートナーは7〜9点のサポート。17点以上でメジャーが止まっているので3NT');
  R('1m 2S', '5m', h => h.hcp >= 18, null, 'パートナーは7〜9点のサポート。とても強いのでマイナーのゲーム');
  R('1m 2S', '3m', () => true, null, 'パートナーは7〜9点のサポート。3マイナーで止める');
  R('1m 2H 3m', 'P', () => true, null, 'オープナーが最低点なのでパス');
  R('1m 2S 3m', 'P', () => true, null, 'オープナーが止めたのでパス');
  // ===== インバーテッド・マイナーレイズ（1m-2m、GF）の後 =====
  // オープナー（優先順）：3X＝スプリンター（4枚メジャーがあれば15点以上のときだけ。1♦-2♦-3♣もスプリンター）
  //   → 2M＝4枚メジャー → 3m＝5枚以上（ショートなし） → 2NT＝バランス（1♣のときはNT向き：4333か両メジャーにストッパー） → 2♦（1♣のみ）＝ほかに言うことがない
  const invSeq = seq => /^1[CD]$/.test(seq[0]) && seq[1] === '2' + seq[0][1] ? seq[0][1] : null;
  RD(seq => seq.length === 2 && invSeq(seq) ? { m: seq[0][1] } : null, (h, c) => {
    if (c.contested) return null;
    const { m } = c.b;
    const has4M = h.len.H >= 4 || h.len.S >= 4;
    const short = SUITS.filter(x => x !== m && h.len[x] <= 1).sort((a, b) => h.len[a] - h.len[b])[0];
    if (short && (!has4M || h.hcp >= 15))
      return { call: '3' + short, why: `${JA_SUIT[short]}が${h.len[short] ? 'シングルトン' : 'ボイド'}なので3${SYM[short]}（スプリンター。${has4M ? '15点以上なので4枚メジャーより優先' : '3マイナーより優先'}）` };
    if (h.len.H >= 4) return { call: '2H', why: 'ハート4枚なので2♥' };
    if (h.len.S >= 4) return { call: '2S', why: 'スペード4枚なので2♠' };
    if (h.len[m] >= 5) return { call: '3' + m, why: `${JA_SUIT[m]}5枚以上でショートがないので3${SYM[m]}（2NTより優先）` };
    if (m === 'D' || h.pattern === '4333' || (h.stopper('H') && h.stopper('S'))) return { call: '2N', why: m === 'C' ? 'NT向きのバランスハンド（4333か両メジャーにストッパー）なので2NT' : 'バランスハンドなので2NT' };
    return { call: '2D', why: 'ほかに言うことがない（NT向きではないバランスハンド）ので2♦' };
  }, (call, b) => {
    const m = b.m;
    if (!isBid(call) || CONTESTED) return null;
    if (levelOf(call) === 3 && call[1] !== m && call[1] !== 'N') return { shows: { [call[1]]: [0, 1], agree: m, ctrl: [call[1]] }, force: 'GF' };
    if (call === '2H') return { shows: { H: [4, 13] } };
    if (call === '2S') return { shows: { S: [4, 13], H: [0, 3] } };
    if (call === '3' + m) return { shows: { [m]: [5, 13], H: [2, 3], S: [2, 3], ...(m === 'C' ? { D: [2, 13] } : { C: [2, 13] }) } };
    if (call === '2N') return { shows: { bal: true, H: [2, 3], S: [2, 3], C: [2, 13], D: [2, 13], hcp: [11.5, 21] } };
    if (call === '2D' && m === 'C') return { shows: { H: [0, 3], S: [0, 3] } };
    return null;
  });
  // 競り合いの中（インバーテッドを使わない）では、以前のステージ・ビッドのまま
  R('1m 2m', '2N', h => h.balanced && h.hcp < 15, { hcp: [11, 14], bal: true }, 'バランスハンドの最低点なので2NT');
  R('1m 2m', '3N', h => h.balanced && h.hcp >= 18, { hcp: [18, 19], bal: true }, 'バランスハンド18〜19点なので3NT');
  R('1m 2m', '2H', h => h.len.H >= 4 || (h.stopper('H') && !h.stopper('S')), { H: [3, 13] }, 'ハートにストッパー（または4枚）があるので2♥（ステージ・ビッド）');
  R('1m 2m', '2S', h => h.len.S >= 4 || h.stopper('S'), { S: [3, 13] }, 'スペードにストッパー（または4枚）があるので2♠（ステージ・ビッド）');
  R('1C 2C', '2D', h => h.len.D >= 4 || h.stopper('D'), { D: [3, 13] }, 'ダイヤにストッパー（または4枚）があるので2♦（ステージ・ビッド）');
  R('1m 2m', '3m', () => true, null, 'ほかに示すものがないので3マイナー');
  // 2M（4枚）・2♦（1♣のみ、言うことがない）に対するレスポンダー：
  //   2♠（2♥のときだけ）＝4枚 → 3X＝スプリンター（マイナー5枚以上） → 3NT＝15〜17（アンビッドが止まっている）
  //   → 2NT＝アンビッドの2スートの両方にストッパー（マイナー4枚、5枚ならスラムへのやる気が低い。5mに興味がない） → 3m＝それ以外（5mに興味がある）
  RD(seq => seq.length === 3 && invSeq(seq) && ['2D', '2H', '2S'].includes(seq[2]) && !(seq[0] === '1D' && seq[2] === '2D') ? { m: seq[0][1], M: seq[2][1] } : null, (h, c) => {
    if (c.contested) return null;
    const { m, M } = c.b, s = c.seq;
    const U2 = SUITS.filter(x => x !== m && x !== M && (M !== 'D' || x !== 'D'));
    const need = M === 'D' ? ['H', 'S'] : U2;
    if (M === 'H' && h.len.S >= 4) return { call: '2S', why: 'スペード4枚なので2♠' };
    const short = SUITS.filter(x => x !== m && x !== M && h.len[x] <= 1).sort((a, b) => h.len[a] - h.len[b])[0];
    if (short && h.len[m] >= 5 && legal('3' + short, s)) return { call: '3' + short, why: `${JA_SUIT[m]}5枚以上で${JA_SUIT[short]}が${h.len[short] ? 'シングルトン' : 'ボイド'}なので3${SYM[short]}（スプリンター）` };
    const allStop = SUITS.filter(x => x !== m).every(x => h.stopper(x) || (x === M && M !== 'D'));
    if (allStop && between(h.hcp, 15, 17)) return { call: '3N', why: `アンビッドのスートが止まっていて15〜17点なので3NT` };
    if (need.every(x => h.stopper(x)) && (h.len[m] === 4 || (h.len[m] === 5 && h.hcp < 16)) && legal('2N', s))
      return { call: '2N', why: `${need.map(x => JA_SUIT[x]).join('・')}の両方にストッパーがあり、5${SYM[m]}に興味がない手なので2NT` };
    return { call: '3' + m, why: `${need.every(x => h.stopper(x)) ? `${JA_SUIT[m]}5枚以上` : 'ストッパーが薄い'}ので3${SYM[m]}（5${SYM[m]}に興味がある）` };
  }, (call, b) => {
    const { m, M } = b;
    if (!isBid(call) || CONTESTED) return null;
    const need = M === 'D' ? ['H', 'S'] : SUITS.filter(x => x !== m && x !== M);
    if (call === '2S' && M === 'H') return { shows: { S: [4, 13] } };
    if (levelOf(call) === 3 && call[1] !== m && call[1] !== 'N') return { shows: { [m]: [5, 13], [call[1]]: [0, 1], agree: m, ctrl: [call[1]] }, force: 'GF' };
    if (call === '3N') return { shows: { hcp: [15, 17.99], stop: SUITS.filter(x => x !== m) } };
    if (call === '2N') return { shows: { stop: need } };
    if (call === '3' + m) return { shows: { [m]: [4, 13] } };
    return null;
  });
  // 2NT・3mの後（オープナー／レスポンダーとも）：3Xはストッパーショーイング（下から）。全部止まっていれば3NT。
  //   2人とも止まっていないスートがあれば5m（2人とも点が十分なら4mでスラムトライ）。2NTに対する3mはスラムに興味あり。
  //   2NT・3mと言う手はショートがほとんどないので、合わせて28点以上が確実ならスラムを目指す
  function invStopSeq(seq) {
    let m = invSeq(seq), k = -1;
    if (!m) {
      // 1m-2♥-2♠-(2NT/3m)、1m-2♠-2NT-3m（ショートなしどうし）
      m = /^1[CD]$/.test(seq[0]) ? seq[0][1] : null;
      if (!m || seq.length < 4) return null;
      if (seq[1] === '2H' && seq[2] === '2S' && (seq[3] === '2N' || seq[3] === '3' + m)) k = 3;
      else if (seq[1] === '2S' && seq[2] === '2N' && seq[3] === '3' + m) k = 3;
      else return null;
    }
    else if (seq.length < 3) return null;
    else if (seq[2] === '2N' || seq[2] === '3' + m) k = 2;
    else if (['2D', '2H', '2S'].includes(seq[2]) && (seq[3] === '2N' || seq[3] === '3' + m)) k = 3;
    if (k < 0 || seq.length <= k) return null;
    if (seq[k] === '2N' && seq[k + 1] === '3' + m) return null; // 2NTに3m＝スラムに興味あり（スラムの仕組みで続ける）
    for (let i = k + 1; i < seq.length; i++) if (!(isBid(seq[i]) && levelOf(seq[i]) === 3 && seq[i][1] !== m && seq[i][1] !== 'N')) return null;
    return { m, k, base: seq[k], baseBy: (seq.length - k) % 2 }; // baseBy：0＝自分、1＝パートナー
  }
  RD(invStopSeq, (h, c) => {
    if (c.contested) return null;
    const { m, k } = c.b, s = c.seq, p = c.partner;
    const U = SUITS.filter(x => x !== m);
    const lb = lastBid(s);
    const stopped = x => h.stopper(x) || p.stop.includes(x);
    const tot = h.adj + p.hcp[0];
    const noShort = SUITS.every(x => h.len[x] >= 2);
    const fitN = h.len[m] + p[m][0];
    // スラム：合わせて30点近く（自分＋パートナーの下限で30点以上）が確実で、8枚以上のフィット
    if (tot >= 30 && noShort && fitN >= 8) {
      if (lb === '2N' && legal('3' + m, s)) return { call: '3' + m, why: `合わせて${fmt(tot)}点以上が確実でスラムの可能性があるので、2NTに3${SYM[m]}（スラムに興味あり）` };
      if (legal('4' + m, s)) return { call: '4' + m, why: `合わせて${fmt(tot)}点以上が確実でスラムの可能性があるので4${SYM[m]}（スラムトライ）` };
    }
    if (U.every(stopped) && legal('3N', s)) return { call: '3N', why: `${U.filter(x => !h.stopper(x)).length ? 'パートナーのストッパーと合わせて' : ''}全部のスートが止まっているので3NT` };
    // ボイドがあり9枚以上のフィット（5-5など）：NTには向かないのでマイナーで（点が足りていれば4mでスラムトライ）
    const voidS = SUITS.find(x => h.len[x] === 0);
    if (voidS && fitN >= 9) {
      if (tot >= 25 && legal('4' + m, s)) return { call: '4' + m, why: `${JA_SUIT[voidS]}がボイドで${JA_SUIT[m]}は合わせて${fitN}枚以上。NTには向かず、点も足りているので4${SYM[m]}（スラムトライ）` };
      if (legal('5' + m, s)) return { call: '5' + m, why: `${JA_SUIT[voidS]}がボイドで${JA_SUIT[m]}は合わせて${fitN}枚以上。NTには向かないので5${SYM[m]}` };
    }
    // 点数が少なめで形でゲームに行きたい手（7枚以上、6枚とシングルトン以下）はすぐ5m
    if (lb === '2N' && (h.len[m] >= 7 || (h.len[m] >= 6 && SUITS.some(x => h.len[x] <= 1))) && h.hcp < 16)
      return { call: '5' + m, why: `点数は多くなく、${JA_SUIT[m]}${h.len[m]}枚の形でゲームに行きたい手なので5${SYM[m]}` };
    const show = U.filter(x => h.stopper(x) && !p.stop.includes(x) && !c.self.stop.includes(x)).map(x => cheapest(x, s)).filter(x => x && rankOf(x) < rankOf('3N')).sort((a, b) => rankOf(a) - rankOf(b))[0];
    if (show) return { call: show, why: `${JA_SUIT[show[1]]}にストッパーがあるので${callText(show)}（ストッパーショーイング）` };
    const holes = U.filter(x => !stopped(x)), hole = holes[0];
    // 3NTは基本的に全部止まっているときだけ。例外：パートナーが3NTより下で示せなかったスート（♦のレイズの後の♣など）だけが
    //   分からないときは、仕方なく3NT（パートナーの直前のコールの時点で、そのスートの3の代がもう使えなかった）
    const pLast = s.length - 1, before = s[pLast - 1];
    const unshowable = y => before && isBid(before) && rankOf(before) >= rankOf('3' + y);
    if (holes.length === 1 && unshowable(hole) && h.len[hole] >= 2 && legal('3N', s))
      return { call: '3N', why: `${JA_SUIT[hole]}は自分は止まっていないが、パートナーは${JA_SUIT[hole]}のストッパーを3NTより下で示せなかった（持っている可能性がある）ので、仕方なく3NT` };
    // 止まっていないスートが自分のショートなら無駄な点がない：点が足りていれば4mでスラムトライ
    if (hole && h.len[hole] <= 1 && tot >= 25 && fitN >= 9 && legal('4' + m, s)) return { call: '4' + m, why: `${JA_SUIT[hole]}は2人とも止まっていないが、自分はシングルトン以下で無駄な点がないので4${SYM[m]}（スラムトライ）` };
    return { call: '5' + m, why: `${hole ? JA_SUIT[hole] + 'が2人とも止まっていない' : '3NTを選べない'}ので5${SYM[m]}` };
  }, (call, b, before) => {
    if (!isBid(call) || CONTESTED) return null;
    const m = b.m;
    if (levelOf(call) === 3 && call[1] !== m && call[1] !== 'N') return { shows: { stop: [call[1]] } };
    if (call === '3' + m && before[before.length - 1] === '2N') return { shows: { agree: m, interest: true }, force: 'GF' };
    if (call === '4' + m) return { shows: { agree: m, interest: true }, force: 'GF' };
    if (call === '3N') return { shows: {} };
    if (call === '5' + m) return { shows: {} };
    return null;
  });
  // ダブルジャンプシフト後のオープナーは、スラムの仕組み（slamDecide）で決める

  // ===== 3つ目のスートとフォース・スート（4th suit forcing） =====
  // オープナーが2回目に3つ目のスートを言ったら、アンバランスハンド（5-4以上など）確定。
  // レスポンダーの4つ目のスートは「追加の情報が欲しい」ゲームフォーシング。
  //   欲しい情報：4つ目のスートのストッパー / レスポンダーのメジャーへの3枚サポート / スラムの可能性
  function thirdSuitSeq(seq) {
    if (seq.length !== 3 || !seq.every(isBid)) return null;
    const [o1, r1, o2] = seq;
    if (o1[0] !== '1') return null;
    const X = o1[1], Y = r1[1], Z = o2[1];
    if ([X, Y, Z].includes('N') || new Set([X, Y, Z]).size !== 3) return null;
    if (r1 !== cheapest(Y, [o1])) return null;                         // ジャンプでない応答
    const gf = r1[0] === '2';
    if (gf && !(isMaj(X) || (X === 'D' && Y === 'C'))) return null;    // 2/1
    if (o2 !== cheapest(Z, [o1, r1]) || levelOf(o2) > 3) return null;   // ジャンプでない3つ目のスート
    const W = SUITS.find(s => ![X, Y, Z].includes(s));
    const fsf = cheapest(W, seq);
    if (!fsf || levelOf(fsf) > 3) return null;
    return { X, Y, Z, W, gf, fsf };
  }
  const fsfSeq = seq => {
    if (seq.length !== 4) return null;
    const b = thirdSuitSeq(seq.slice(0, 3));
    return b && seq[3] === b.fsf ? b : null;
  };
  const fsfAnsSeq = seq => seq.length === 5 && isBid(seq[4]) ? fsfSeq(seq.slice(0, 4)) : null;
  const fitShows = call => ({ agree: call[1], interest: rankOf(call) < rankOf(gameCall(call[1])) });
  const agreeWhy = (h, c, call) => {
    const T = call[1], mot = motivation(h, T, c);
    return rankOf(call) < rankOf(gameCall(T))
      ? `${JA_SUIT[T]}のフィットを示す。ゲームフォーシング中で、スラムへのやる気が${mot}（1以上）なので安く${callText(call)}（スラムに興味あり）`
      : `${JA_SUIT[T]}のフィットを示す。スラムへのやる気が0なので${callText(call)}（スラムに興味なし）`;
  };

  // ===== オープナーの2回目：1stスーツより低いランクのニュースートとリバース =====
  //   ランク：♣<♦<♥<♠
  //   低いランクのニュースート：ノンジャンプ＝15点まで（強い15〜17は3回目に招待）、ジャンプ＝18点以上（GF）
  //   高いランクのニュースート（2のレベル）＝リバース：16点以上
  const RANK = s => 'CDHS'.indexOf(s);
  // [1A, 1B(スートか1NT), 2Z]：Zが1stスーツより低いランクのノンジャンプ
  function lowSuitSeq(seq) {
    if (seq.length !== 3 || !seq.every(isBid)) return null;
    const [o1, r1, o2] = seq;
    if (o1[0] !== '1' || r1[0] !== '1' || o2[0] !== '2') return null;
    const A = o1[1], B = r1[1], Z = o2[1];
    if (A === 'N' || Z === 'N' || Z === A || Z === B || RANK(Z) >= RANK(A)) return null;
    if (o2 !== cheapest(Z, [o1, r1])) return null;
    return { A, B, Z };
  }
  // [1A, 1B(スート), 2Z]：Zが1stスーツより高いランクのノンジャンプ（リバース）
  function revSeq(seq) {
    if (seq.length !== 3 || !seq.every(isBid)) return null;
    const [o1, r1, o2] = seq;
    if (o1[0] !== '1' || r1[0] !== '1' || o2[0] !== '2') return null;
    const A = o1[1], B = r1[1], Z = o2[1];
    if (A === 'N' || Z === 'N' || new Set([A, B, Z]).size !== 3 || RANK(Z) <= RANK(A)) return null;
    if (o2 !== cheapest(Z, [o1, r1])) return null;
    // W：アンビッドスート（1NT応答の後で2つあるときは低い方）
    const unbid = SUITS.filter(s => ![A, B, Z].includes(s)).sort((x, y) => RANK(x) - RANK(y));
    const W = unbid[0];
    const wCall = cheapest(W, seq);
    const lowRelay = rankOf(wCall) < rankOf('2N') ? wCall : '2N';
    const highRelay = lowRelay === '2N' ? wCall : '2N';
    return { A, B, Z, W, unbid, lowRelay, highRelay };
  }
  // [1A, 1B(スート), 3Z]：低いランクのニュースートへのジャンプ（18点以上、GF）
  function jumpShiftSeq(seq) {
    if (seq.length !== 3 || !seq.every(isBid)) return null;
    const [o1, r1, o2] = seq;
    if (o1[0] !== '1' || r1[0] !== '1' || o2[0] !== '3') return null;
    const A = o1[1], B = r1[1], Z = o2[1];
    if ([A, B, Z].includes('N') || new Set([A, B, Z]).size !== 3 || RANK(Z) >= RANK(A)) return null;
    if (levelOf(cheapest(Z, [o1, r1])) !== 2) return null;
    return { A, B, Z, W: SUITS.find(s => ![A, B, Z].includes(s)) };
  }
  const ext = (base, n, tail) => seq => {
    if (seq.length !== n + tail.length) return null;
    const b = base(seq.slice(0, n));
    if (!b) return null;
    for (let i = 0; i < tail.length; i++) {
      const t = tail[i], c = seq[n + i];
      if (typeof t === 'function' ? !t(c, b) : (t !== '*' && t !== c)) return null;
    }
    return b;
  };

  // --- 低いランクのニュースートの後：オープナーの3回目（強い15〜17点は招待） ---
  RD(ext(lowSuitSeq, 3, [(c, b) => isBid(c) && levelOf(c) === 2 && (c[1] === b.A || c[1] === b.B) && c !== '2N']), (h, c) => {
    const { A, B } = c.b, r = c.seq[3];
    // パートナーが自分のスートをリビッドしたとき、3枚以上あればダミーポイントで数える
    const fitB = r[1] === B && B !== 'N' && h.len[B] >= 3;
    const v = fitB ? h.dp(B, c.partner[B][0]) : h.adj;
    if (fitB && isMaj(B) && v >= 18) return { call: '4' + B, why: `パートナーの${JA_SUIT[B]}に3枚以上あり、ダミーポイント${fmt(v)}点なのでゲーム` };
    if (v < 15.5) return { call: 'P', why: '2回目のノンジャンプのニュースートは15点までで、こちらは弱い方なのでパス' };
    if (v >= 18) return null;
    if (r[1] === A) {
      // 1stスーツに戻されたとき：a. 1Mレスポンスに3枚 → 2M ／ b. 1stスーツ6枚 → 3にレイズ ／
      //   c. アンビッドスートに1つ以上ストッパー → 2NT ／ d. アンビッドスート（2つなら低い方）
      const s = c.seq, unbid = SUITS.filter(x => x !== A && x !== B && x !== c.b.Z).sort((x, y) => RANK(x) - RANK(y));
      if (isMaj(B) && h.len[B] === 3 && legal(cheapest(B, s), s) && levelOf(cheapest(B, s)) === 2)
        return { call: cheapest(B, s), why: `強い15〜17点。パートナーの${JA_SUIT[B]}に3枚あるので${callText(cheapest(B, s))}` };
      if (h.len[A] >= 6) return { call: '3' + A, why: `強い15〜17点で${JA_SUIT[A]}6枚以上なので3${SYM[A]}に上げて招待` };
      if (unbid.some(x => h.stopper(x)) && legal('2N', s)) return { call: '2N', why: `強い15〜17点で、アンビッドスートにストッパーがあるので2NTで招待` };
      const u = cheapest(unbid[0], s);
      return { call: u, why: `強い15〜17点。アンビッドスートにストッパーがないので${callText(u)}（アンビッドスート${unbid.length > 1 ? 'の低い方' : ''}）` };
    }
    if (h.len[B] >= 2) return { call: '3' + B, why: `強い15〜17点で、パートナーの${JA_SUIT[B]}に2枚以上あるので3${SYM[B]}で招待` };
    return { call: '2N', why: '強い15〜17点なので2NTで招待' };
  }, (call, b, before) => {
    if (call === '3' + b.B && b.B !== 'N' && b.B !== b.A) return { shows: { hcp: [15.5, 17.99], [b.B]: [2, 3] } }; // パートナーのスートへの招待（2枚以上）
    if (call === '3' + b.A || call === '3' + b.B || call === '2N') return { shows: { hcp: [15.5, 17.99] } };
    if (call === 'P') return { shows: { hcp: [11.5, 15.49] } };
    if (isBid(call) && call[1] === b.B) return { shows: { hcp: [15.5, 17.99], [b.B]: [3, 3] } };
    if (isBid(call) && call[1] !== b.A && call[1] !== b.Z && call[1] !== 'N') return { shows: { hcp: [15.5, 17.99] } };
    return null;
  });

  // --- ジャンプ（18点以上・GF）の後のレスポンダー ---
  RD(jumpShiftSeq, (h, c) => {
    const { A, B, Z, W } = c.b, s = c.seq;
    if (h.len[A] >= 3) return { call: cheapest(A, s), why: `${JA_SUIT[A]}（オープナーの1stスーツ）に3枚以上のサポートがあるので3のレベルで示す` };
    if (h.len[B] >= 5) return { call: cheapest(B, s), why: `${JA_SUIT[B]}が5枚以上あるのでリビッド` };
    if (h.stopper(W)) return { call: '3N', why: `${JA_SUIT[W]}（アンビッドスート）にストッパーがあるので3NT` };
    if (h.len[Z] >= 4 && rankOf(cheapest(Z, s)) < rankOf('3N')) return { call: cheapest(Z, s), why: `${JA_SUIT[Z]}に4枚以上のサポートがあるのでレイズ` };
    const w = cheapest(W, s);
    if (rankOf(w) < rankOf('3N')) return { call: w, why: `3NTを目指しているが、${JA_SUIT[W]}のストッパーがなくて困っているので${callText(w)}（ストッパーアスキング）` };
    return { call: '3N', why: 'ほかに示すものがないので3NT' };
  }, (call, b) => {
    if (!isBid(call)) return null;
    const t = call[1];
    if (t === b.A) return { shows: { [b.A]: [3, 13], agree: b.A } };
    if (t === b.B) return { shows: { [b.B]: [5, 13] } };
    if (t === b.Z) return { shows: { [b.Z]: [4, 13], agree: b.Z } };
    if (call === '3N') return { shows: { stop: [b.W] } };
    if (t === b.W) return { shows: {} };
    return null;
  });
  RD(ext(jumpShiftSeq, 3, [(c, b) => isBid(c) && c[1] === b.W]), (h, c) => {
    const { W } = c.b;
    if (h.stopper(W)) return { call: cheapest('N', c.seq), why: `パートナーは${JA_SUIT[W]}のストッパーを聞いている。ストッパーがあるのでNT` };
    return null;
  }, (call, b) => call[1] === 'N' ? { shows: { stop: [b.W] } } : null);

  // --- リバースの後のレスポンダー ---
  //   1stスーツ＝3枚以上サポートFG ／ 2ndスーツのレイズ＝4枚以上サポートFG ／ 自分の1stスーツ＝5枚以上・8点以下
  //   2NTと4つ目のスートのうち低い方＝8点以下、高い方＝強い8点以上（GF）
  RD(revSeq, (h, c) => {
    const { A, B, Z, W, lowRelay, highRelay } = c.b, s = c.seq;
    if (B === 'N') {
      // 1NT応答の後のリバース：アンビッドの低い方と2NTのうち低い方＝GFでない、高い方＝GF。
      //   ノンジャンプで3のレベルのニュースート＝5枚以上GF
      // 1NTの後で3枚サポートがあるのは、3枚サポートの招待（11〜12点）のハンド。リバースされたので3Aで合意（GF）
      if ((A === 'H' || A === 'S') && h.len[A] >= 3 && h.dp(A, 5) >= 10.5 && legal('3' + A, s)) return { call: '3' + A, why: `${JA_SUIT[A]}3枚サポートの招待の手（1NTから3${SYM[A]}の予定だった）。リバースされたのでゲームフォーシングで3${SYM[A]}（切り札の合意）` };
      if (h.adj < 8.5) return { call: lowRelay, why: `8点以下なので、2NTと${JA_SUIT[W]}のうち低い方の${callText(lowRelay)}（ゲームフォーシングでない）` };
      const five = c.b.unbid.find(x => h.len[x] >= 5 && levelOf(cheapest(x, s)) === 3 && cheapest(x, s) !== highRelay && cheapest(x, s) !== lowRelay);
      if (five) return { call: cheapest(five, s), why: `${JA_SUIT[five]}5枚以上なので3のレベルのニュースート（ゲームフォーシング）` };
      return { call: highRelay, why: `強い8点以上なので、2NTと${JA_SUIT[W]}のうち高い方の${callText(highRelay)}（ゲームフォーシング）` };
    }
    if (h.adj < 8.5) {
      if (h.len[B] >= 5) return { call: cheapest(B, s), why: `${JA_SUIT[B]}5枚以上で8点以下なのでリビッド` };
      return { call: lowRelay, why: `8点以下なので、2NTと${JA_SUIT[W]}のうち低い方の${callText(lowRelay)}` };
    }
    if (h.len[A] >= 3) return { call: cheapest(A, s), why: `${JA_SUIT[A]}（オープナーの1stスーツ）に3枚以上のサポートがあり、強い8点以上なのでゲームフォーシング` };
    if (h.len[Z] >= 4) return { call: cheapest(Z, s), why: `${JA_SUIT[Z]}（オープナーの2ndスーツ）に4枚以上のサポートがあるのでレイズ（ゲームフォーシング）` };
    return { call: highRelay, why: `強い8点以上なので、2NTと${JA_SUIT[W]}のうち高い方の${callText(highRelay)}（ゲームフォーシング）` };
  }, (call, b) => {
    if (!isBid(call)) return null;
    if (call === b.lowRelay) return { shows: { hcp: [0, 8.49] }, force: 1 };
    if (call === b.highRelay) return { shows: { hcp: [8.5, 37] }, force: 'GF' };
    if (b.B === 'N' && (b.A === 'H' || b.A === 'S') && call === '3' + b.A) return { shows: { [b.A]: [3, 3], hcp: [10.5, 12.99], agree: b.A }, force: 'GF' };
    if (b.B === 'N') return b.unbid.includes(call[1]) && levelOf(call) === 3 ? { shows: { [call[1]]: [5, 13], hcp: [8.5, 37] }, force: 'GF' } : null;
    if (call[1] === b.B) return { shows: { [b.B]: [5, 13], hcp: [0, 8.49] }, force: 1 };
    if (call[1] === b.A) return { shows: { [b.A]: [3, 13], hcp: [8.5, 37], agree: b.A }, force: 'GF' };
    if (call[1] === b.Z) return { shows: { [b.Z]: [4, 13], hcp: [8.5, 37], agree: b.Z }, force: 'GF' };
    return null;
  });
  // --- リバースの後のオープナーの3回目（レスポンダーの答えはパスできない） ---
  RD(ext(revSeq, 3, ['*']), (h, c) => {
    const { A, B, Z, W, lowRelay, highRelay } = c.b, s = c.seq, r = s[3];
    const weak = r === lowRelay || (isBid(r) && r[1] === B);
    const unbidStopped = c.b.unbid.every(x => h.stopper(x));
    if (weak) {
      const partnerFive = isBid(r) && r[1] === B && B !== 'N';
      if (h.adj < 18) {
        if (partnerFive && h.len[B] >= 3) return { call: cheapest(B, s), why: `パートナーは${JA_SUIT[B]}5枚以上で8点以下。18点ないので${JA_SUIT[B]}をレイズ` };
        if (h.len[A] < 6 && legal('2N', s)) return { call: '2N', why: 'パートナーは8点以下。18点ないので2NT' };
        const a3 = cheapest(A, s);
        return { call: a3, why: `パートナーは8点以下。18点ないので${callText(a3)}（3のレベルの1stスーツ）` };
      }
      if (partnerFive && h.len[B] >= 3 && isMaj(B)) return { call: '4' + B, why: `パートナーは${JA_SUIT[B]}5枚以上。18点以上あるのでゲーム` };
      if (unbidStopped) return { call: '3N', why: `18点以上あり、アンビッドスートにストッパーがあるので3NT` };
      const z3 = cheapest(Z, s);
      return { call: z3, why: `18点以上あるので${callText(z3)}（ゲームフォーシング）` };
    }
    if (r === highRelay) {
      if (unbidStopped) return { call: cheapest('N', s), why: `パートナーは強い8点以上（GF）。アンビッドスートにストッパーがあるのでNT` };
      if (B !== 'N' && h.len[B] >= 3) return { call: cheapest(B, s), why: `パートナーは強い8点以上（GF）。${JA_SUIT[W]}のストッパーはないが、${JA_SUIT[B]}に3枚あるので示す` };
      if (h.len[A] >= 6) return { call: cheapest(A, s), why: `パートナーは強い8点以上（GF）。${JA_SUIT[A]}6枚以上` };
      if (h.len[Z] >= 5) return { call: cheapest(Z, s), why: `パートナーは強い8点以上（GF）。${JA_SUIT[Z]}5枚以上` };
      const w = cheapest(W, s);
      if (rankOf(w) < rankOf('3N')) return { call: w, why: `パートナーは強い8点以上（GF）。${JA_SUIT[W]}のストッパーがないので${callText(w)}（ストッパーアスキング）` };
    }
    return null;
  }, (call, b, before) => {
    const r = before[3], weak = r === b.lowRelay || (isBid(r) && r[1] === b.B && b.B !== 'N');
    if (!isBid(call)) return null;
    if (weak) {
      if (call === '2N' || call === cheapest(b.A, before) || (call === cheapest(b.B, before) && levelOf(call) <= 3)) return { shows: { hcp: [16, 17.99] } };
      if (reachedGame([call])) return { shows: { hcp: [18, 21.99] } }; // 3NT・4M＝ゲームで止める（フォーシングでない）
      return { shows: { hcp: [18, 21.99] }, force: 'GF' };
    }
    if (r === b.highRelay) {
      if (call[1] === 'N') return { shows: { stop: [b.W] } };
      if (call[1] === b.B) return { shows: { [b.B]: [3, 3] } };
      return { shows: {} };
    }
    return null;
  });
  RD(ext(revSeq, 3, ['*', '*']), (h, c) => !c.gf && !c.forcing ? { call: 'P', why: 'オープナーは18点ないことを示したので、弱いこちらはパス' } : null, () => null);

  // 2/1の後、レスポンダーがオープナーのメジャーへのサポートを示す
  //   3枚以上 → 3M（スラムに興味あり）か4M（興味なし）の2択
  //   2Mが言えるときの2M → ちょうど2枚。オープナーが6枚以上ならそれを3M/4Mにレイズしてフィットが見つかる
  function twoOverOneSeq(seq) {
    if (seq.length !== 3 || !seq.every(isBid)) return null;
    const [o1, r1] = seq;
    if (o1[0] !== '1' || !isMaj(o1[1])) return null;
    const M = o1[1], X = r1[1];
    if (X === 'N' || X === M || r1[0] !== '2' || r1 !== cheapest(X, [o1])) return null;
    return { M, X };
  }
  // 3M（スラムに興味あり）／4M（なし）。平らな手（パートナーのスート以外にシングルトン・ボイド・6枚以上のスートがない）の14点以下は4M
  const raise34 = (h, c, M) => {
    const three = '3' + M, four = '4' + M;
    const pS = SUITS.filter(s => c.partner[s][0] >= 4);
    if (legal(three, c.seq) && !weakRaise(h, M, pS)) return three;
    return legal(four, c.seq) ? four : null;
  };
  RD(twoOverOneSeq, (h, c) => {
    const { M } = c.b, two = '2' + M;
    const fit = h.len[M] >= 3 || (h.len[M] >= 2 && c.partner[M][0] >= 6);
    // オープナーの2M（6枚以上）に3枚以上のサポート：シングルトン以下があり、スラムへのやる気が2以上ならスプリンター
    if (h.len[M] >= 3 && c.seq[2] === '2' + M && motivation(h, M, c) >= 2) {
      const sp = findSplinter(h, c.seq, M, [c.b.X], 1);
      if (sp && rankOf(sp.call) < rankOf('4' + M)) return { call: sp.call, why: `${JA_SUIT[M]}3枚以上で9枚以上のフィット。${JA_SUIT[sp.s]}が1枚以下で、スラムへのやる気が${motivation(h, M, c)}（2以上）なのでスプリンター（${callText(sp.call)}）` };
    }
    // オープナーのジャンプの3NT（5332の15〜17点）：合わせて33点以上なら6M、届く可能性があれば定量的な4NT
    if (fit && c.seq[2] === '3N') {
      if (h.rawHcp + 15 >= 33 && legal('6' + M, c.seq)) return { call: '6' + M, why: `パートナーは5332の15〜17点。${JA_SUIT[M]}でフィットし、合わせて33点以上（自分${h.rawHcp}点）なので6${SYM[M]}` };
      if (h.rawHcp + 17 >= 33 && legal('4N', c.seq)) return { call: '4N', why: `パートナーは5332の15〜17点。合わせて33点に届く可能性（自分${h.rawHcp}点）があるので4NT（定量的：6NTへの招待）` };
    }
    if (fit) {
      const call = raise34(h, c, M);
      if (call) return { call, why: `${JA_SUIT[M]}${h.len[M] >= 3 ? '3枚以上' : '2枚'}でフィットがある（${h.len[M] >= 3 ? '' : 'パートナーは6枚以上、'}ゲームフォーシング中）。` +
        (call[0] === '3' ? `スラムへのやる気が${motivation(h, M, c)}（1以上）なので3${SYM[M]}（スラムに興味あり）` : `スラムへのやる気が0なので4${SYM[M]}（スラムに興味なし）`) };
    }
    if (h.len[M] === 2 && legal(two, c.seq)) return { call: two, why: `${JA_SUIT[M]}がちょうど2枚なので2${SYM[M]}（オープナーが6枚以上ならフィット）` };
    return null;
  }, (call, b, before) => {
    if (call === '2' + b.M) return { shows: { [b.M]: [2, 2] } };
    if (isBid(call) && call[1] === b.M) return { shows: { [b.M]: [2, 13], ...fitShows(call) } };
    if (before[2] === '2' + b.M && isSplinterCall(call, before, b.M, [b.X], 1)) return { shows: { [b.M]: [3, 13], [call[1]]: [0, 1], agree: b.M, ctrl: [call[1]], interest: true }, force: 'GF' };
    return null;
  });
  RD(seq => seq.length === 4 && twoOverOneSeq(seq.slice(0, 3)) && seq[3] === '2' + seq[0][1] ? twoOverOneSeq(seq.slice(0, 3)) : null, (h, c) => {
    const { M } = c.b;
    if (h.len[M] < 6) return null;
    const call = raise34(h, c, M);
    return call && { call, why: `パートナーは${JA_SUIT[M]}2枚、こちらは6枚以上なのでフィット。` +
      (call[0] === '3' ? `スラムへのやる気が${motivation(h, M, c)}（1以上）なので3${SYM[M]}（スラムに興味あり）` : `スラムへのやる気が0なので4${SYM[M]}（スラムに興味なし）`) };
  }, (call, b) => isBid(call) && call[1] === b.M ? { shows: { [b.M]: [6, 13], ...fitShows(call) } } : null);

  // レスポンダー：オープナーが3つ目のスートを言った後
  RD(thirdSuitSeq, (h, c) => {
    const { X, Y, Z, W, gf, fsf } = c.b;
    if (!gf && h.adj < 13) {                            // ゲームの点数がないとき
      const up = (s, n) => { const ch = cheapest(s, c.seq); return ch && (Number(ch[0]) + n) + s; };
      if (isMaj(Z) && h.len[Z] >= 4) {
        const v = h.dp(Z, 4);
        if (v < 11) return { call: up(Z, 0), why: `${JA_SUIT[Z]}4枚のサポートで6〜10点（ダミーポイント）なので${callText(up(Z, 0))}` };
        return { call: up(Z, 1), why: `${JA_SUIT[Z]}4枚のサポートで11〜12点（ダミーポイント）なので${callText(up(Z, 1))}で招待` };
      }
      if (h.len[Y] >= 6) {
        if (h.adj < 11 && levelOf(up(Y, 0)) <= 2) return { call: up(Y, 0), why: `${JA_SUIT[Y]}6枚以上で弱いので${callText(up(Y, 0))}で止める` };
        if (h.adj >= 11 && levelOf(up(Y, 1)) <= 3) return { call: up(Y, 1), why: `${JA_SUIT[Y]}6枚以上で11〜12点なので${callText(up(Y, 1))}で招待` };
      }
      // オープナーの3つ目のスートはノンフォーシングで11.5〜18点（パスすると最大で合計28点ある）。
      //   11〜12点：招待（1つ目のスートのフィット→ジャンプのプリファレンス、4つ目のスートが止まっていれば2NT）
      //   6〜10点（1の代の3つ目のスート）：1NT（4つ目のスートのストッパーは問わない）か1つ目のマイナーへのプリファレンス。6〜7点で3つ目のスートに3枚以上ならパス
      if (h.adj >= 11) {
        if (isMaj(X) && h.len[X] >= 3 && legal(up(X, 1), c.seq) && levelOf(up(X, 1)) <= 3) return { call: up(X, 1), why: `${JA_SUIT[X]}3枚以上のサポートで11〜12点なので${callText(up(X, 1))}で招待（パートナーの3つ目のスートはノンフォーシング）` };
        if (!isMaj(Z) && h.len[Z] >= 4 && legal(up(Z, 0), c.seq) && levelOf(up(Z, 0)) <= 3) return { call: up(Z, 0), why: `${JA_SUIT[Z]}4枚以上のサポートで11〜12点なので${callText(up(Z, 0))}で招待` };
        if (h.stopper(W) && legal('2N', c.seq)) return { call: '2N', why: `11〜12点で${JA_SUIT[W]}（4つ目のスート）にストッパーがあるので2NTで招待` };
        if (!isMaj(X) && h.len[X] >= 4 && legal(up(X, 1), c.seq) && levelOf(up(X, 1)) <= 3) return { call: up(X, 1), why: `${JA_SUIT[X]}4枚以上のサポートで11〜12点なので${callText(up(X, 1))}で招待` };
        if (legal('2N', c.seq)) return { call: '2N', why: '11〜12点なので2NTで招待（パートナーの3つ目のスートはノンフォーシング）' };
        return null;
      }
      if (levelOf(c.seq[2]) === 1 && !isMaj(X) && h.adj >= 6) {
        if (h.adj < 8 && h.len[Z] >= 3) return { call: 'P', why: `6〜7点で${JA_SUIT[Z]}に${h.len[Z]}枚あるのでパス（ゲームの可能性は低い）` };
        const pref = cheapest(X, c.seq);
        if (pref && levelOf(pref) === 2 && (h.len[X] >= 5 || (h.len[X] >= 4 && !h.balanced)))
          return { call: pref, why: `パートナーの3つ目のスートはノンフォーシング（11.5〜18点）。${JA_SUIT[X]}に${h.len[X]}枚あるので${callText(pref)}（プリファレンス、6〜10点）` };
        if (legal('1N', c.seq)) return { call: '1N', why: `パートナーの3つ目のスートはノンフォーシング（11.5〜18点）。パスするとゲームを逃すことがある（合計で最大28点）ので、6〜10点は1NT` };
      }
      return null;
    }
    const slam = slamPossible(h, c);
    let T = null;
    if (isMaj(X) && h.len[X] >= 3) T = X; else if (isMaj(Z) && h.len[Z] >= 4) T = Z;
    if (T) {
      if (gf) { const call = agreeCall(h, c, T); return { call, why: agreeWhy(h, c, call) }; }
      if (!slam) return { call: gameCall(T), why: `${JA_SUIT[T]}のフィットがあり、スラムの可能性はないのでゲームに直行` };
      return { call: fsf, why: `${JA_SUIT[T]}のフィットがあり、スラムの可能性もあるので、まずフォース・スート（${callText(fsf)}）でゲームフォーシングにする` };
    }
    if (isMaj(Y) && h.len[Y] >= 6 && !slam) return { call: gameCall(Y), why: `${JA_SUIT[Y]}6枚以上でゲームの点数があり、スラムの可能性はないので${callText(gameCall(Y))}` };
    const ask3 = isMaj(Y) && h.len[Y] === 5;
    if (!ask3 && !slam && h.stopper(W)) {
      if (gf) { const nt = gfNT(h, c.seq); return { call: nt, why: `${JA_SUIT[W]}（4つ目のスート）にストッパーがあり、ほかに聞きたいこともない。GFなので${nt === '3N' ? 'ジャンプの3NT＝15〜17点' : '2NT＝12〜14点（18点以上も2NTから）'}` }; }
      return { call: '3N', why: `${JA_SUIT[W]}（4つ目のスート）にストッパーがあり、ほかに聞きたいこともないので3NTに直行` };
    }
    // GFでスラムの可能性があるとき：3NT（15〜17）か4つ目のスートかを手で使い分ける
    //   3NT：自分の1stスーツが4枚（5枚ならAKQのうち1枚以下）で、パートナーのスートが2枚以下（メジャーなら1枚以下）
    if (gf && slam && !ask3 && legal('2N', c.seq)) {
      const myOk = h.len[Y] === 4 || (h.len[Y] === 5 && h.top3(Y) <= 1);
      const pOk = [X, Z].every(s => h.len[s] <= (isMaj(s) ? 1 : 2));
      if (myOk && pOk) return { call: '3N', why: `スラムの可能性がある。自分の${JA_SUIT[Y]}が${h.len[Y]}枚${h.len[Y] === 5 ? '（AKQは1枚以下）' : ''}で、パートナーのスートが短いので、4つ目のスートでなくジャンプの3NT（15〜17点）` };
    }
    const need = [!h.stopper(W) && `${JA_SUIT[W]}のストッパー`, ask3 && `${JA_SUIT[Y]}の3枚サポート`, slam && 'スラムの可能性'].filter(Boolean).join('・');
    return { call: fsf, why: `ゲームの点数があり、${need}を知りたいのでフォース・スート（${callText(fsf)}：4つ目のスート、ゲームフォーシング）` };
  }, (call, b, before) => {
    if (call === b.fsf) return { shows: { hcp: [13, 37] }, force: 'GF' };
    if (!b.gf && isBid(call) && call[1] === b.Z && levelOf(call) <= 3) return { shows: { [b.Z]: [4, 13] } };
    if (!b.gf && isBid(call) && call[1] === b.Y && levelOf(call) <= 3) return { shows: { [b.Y]: [6, 13] } };
    if (!b.gf && call === '1N') return { shows: { hcp: [6, 10.99], [b.Z]: [0, 3] } };
    if (!b.gf && call === '2N') return { shows: { hcp: [11, 12.99] } };
    if (!b.gf && isBid(call) && call[1] === b.X && call === cheapest(b.X, before)) return { shows: { [b.X]: [3, 13], hcp: [6, 10.99] } };
    if (!b.gf && isBid(call) && call[1] === b.X && levelOf(call) <= 3) return { shows: { [b.X]: [3, 13], hcp: [11, 12.99] } };
    if (call === '3N') return { shows: { hcp: b.gf && legal('2N', before) ? [15, 17.99] : [13, 37], stop: [b.W] } };
    if (b.gf && call === '2N') return { shows: { stop: [b.W] } };
    if (b.gf && isBid(call) && (call[1] === b.X || call[1] === b.Z) && isMaj(call[1])) return { shows: { [call[1]]: [call[1] === b.X ? 3 : 4, 13], ...fitShows(call) } };
    return null;
  });
  // オープナー：フォース・スートへの答え
  RD(fsfSeq, (h, c) => {
    const { X, Y, Z, W } = c.b, s = c.seq;
    if (isMaj(Y) && h.len[Y] >= 3) return { call: cheapest(Y, s), why: `フォース・スートへの答え：${JA_SUIT[Y]}3枚のサポートがある` };
    if (h.stopper(W)) return { call: cheapest('N', s), why: `フォース・スートへの答え：${JA_SUIT[W]}にストッパーがある` };
    if (h.len[X] >= 6) return { call: cheapest(X, s), why: `フォース・スートへの答え：サポートもストッパーもなく、${JA_SUIT[X]}が6枚以上` };
    if (h.len[Z] >= 5) return { call: cheapest(Z, s), why: `フォース・スートへの答え：サポートもストッパーもなく、${JA_SUIT[Z]}が5枚以上` };
    if (h.len[W] >= 4) return { call: cheapest(W, s), why: `フォース・スートへの答え：サポートもストッパーもなく、${JA_SUIT[W]}が4枚ある` };
    return { call: cheapest(X, s), why: `フォース・スートへの答え：サポートもストッパーもないので${JA_SUIT[X]}をリビッド` };
  }, (call, b) => {
    if (!isBid(call)) return null;
    const t = call[1];
    if (t === b.Y) return { shows: { [b.Y]: [3, 3] } };
    if (t === 'N') return levelOf(call) <= 3 ? { shows: { stop: [b.W] } } : null;
    if (t === b.X) return { shows: { [b.X]: [5, 13] } };
    if (t === b.Z) return { shows: { [b.Z]: [5, 13] } };
    if (t === b.W) return { shows: { [b.W]: [4, 4] } };
    return null;
  });
  // レスポンダー：フォース・スートの答えを聞いた後
  RD(fsfAnsSeq, (h, c) => {
    const { X, Y, Z, W } = c.b, ans = c.seq[4], a = ans[1];
    let T = null;
    if (isMaj(Y) && a === Y && h.len[Y] >= 5) T = Y;
    else if (isMaj(X) && h.len[X] >= 3) T = X;
    else if (isMaj(Z) && h.len[Z] >= 4) T = Z;
    if (T) { const call = agreeCall(h, c, T); return { call, why: agreeWhy(h, c, call) }; }
    if (a === 'N' || h.stopper(W)) {
      if (ans === '3N') return { call: 'P', why: 'メジャーのフィットがなく、ストッパーもそろったので3NTでパス' };
      const nt = gfNT(h, c.seq);
      return { call: nt, why: `メジャーのフィットがなく、${JA_SUIT[W]}にストッパーがある（${a === 'N' ? 'オープナーが示した' : '自分が持っている'}）。GFなので${nt === '3N' ? 'ジャンプの3NT＝15〜17点' : 'NT（2NT＝12〜14点、18点以上も2NTから）'}` };
    }
    return null;
  }, (call) => isBid(call) && call[1] !== 'N' ? { shows: fitShows(call) } : null);

  // ===== オープナーの1NTリビッド後：2ウェイ・チェックバック =====
  //   2♣：11〜12点（2♦を強制。2♦でサインオフにも使う）  2♦：13点以上（ゲームフォーシング）
  //   1NTへのジャンプ：6枚以上の1スートか5-5以上の2スートで、スラムトライ
  function nt1Seq(seq) {
    if (seq.length !== 3 || seq[2] !== '1N') return null;
    const [o1, r1] = seq;
    if (!isBid(o1) || !isBid(r1) || o1[0] !== '1' || r1[0] !== '1') return null;
    const X = o1[1], Y = r1[1];
    if (X === 'N' || Y === 'N' || X === Y) return null;
    return { X, Y };
  }
  const nt1Ext = (...tail) => seq => {
    if (seq.length !== 3 + tail.length) return null;
    for (let i = 0; i < tail.length; i++) if (tail[i] !== '*' && tail[i] !== seq[3 + i]) return null;
    return nt1Seq(seq.slice(0, 3));
  };
  RD(nt1Seq, (h, c) => {
    const { X, Y } = c.b;
    const others = SUITS.filter(s => s !== X && s !== Y);
    const slam = slamPossible(h, c);
    // 6枚以上の1スーターは、パートナーの平均2.5枚と合わせてショートを加点して判断
    const slam1 = h.len[Y] >= 6 && h.dpLong(Y, 2.5) + (c.partner.hcp[0] + Math.min(c.partner.hcp[1], c.partner.hcp[0] + 8)) / 2 >= 31;
    if ((slam || slam1) && h.len[Y] >= 6 && !others.some(s => h.len[s] >= 5))
      return { call: '3' + Y, why: `${JA_SUIT[Y]}6枚以上の1スーターでスラムの可能性があるので、1NTにジャンプして3${SYM[Y]}（スラムトライ）` };
    const Z = others.find(s => h.len[s] >= 5);
    if (slam && h.len[Y] >= 5 && Z)
      return { call: '3' + Z, why: `${JA_SUIT[Y]}と${JA_SUIT[Z]}の5-5以上でスラムの可能性があるので、ジャンプして3${SYM[Z]}（スラムトライ）` };
    const ask = isMaj(Y) ? (h.len[Y] === 5 || (Y === 'H' && h.len.S >= 4)) : (h.len.H >= 4 || h.len.S >= 4);
    if (h.adj >= 13) {
      if (ask) return { call: '2D', why: '13点以上でメジャーについて聞きたいことがあるので2♦（2ウェイ・チェックバック、ゲームフォーシング）' };
      if (isMaj(Y) && h.len[Y] >= 6) return { call: '4' + Y, why: `${JA_SUIT[Y]}6枚以上でゲームの点数があるので4${SYM[Y]}` };
      if (h.balanced) return { call: '3N', why: '13点以上のバランスハンドで、メジャーについて聞くこともないので3NT' };
      return { call: '2D', why: '13点以上なので2♦（2ウェイ・チェックバック、ゲームフォーシング）で形を聞く' };
    }
    const inv = h.len[Y] >= 6 ? h.dpLong(Y, 2.5) : h.adj; // 6枚以上ならパートナーの平均2.5枚と合わせてショートを加点
    if (inv >= 10.5) return { call: '2C', why: `${h.len[Y] >= 6 ? `${JA_SUIT[Y]}6枚以上（ショートを加点して${fmt(inv)}点）` : '11〜12点'}なので2♣（2ウェイ・チェックバック。オープナーは必ず2♦と答える）` };
    if (h.len.D >= 6 && h.adj < 8) return { call: '2C', why: 'ダイヤ6枚以上でとても弱いので、2♣（2♦を強制）を使って2♦で止める' };
    const O = Y === 'S' ? 'H' : null; // ♠5枚・♥4枚以上の弱い手の2♥（低いランクへ下りるサインオフ）
    if (O && h.len[Y] >= 5 && h.len[O] >= 4 && legal('2' + O, c.seq)) return { call: '2' + O, why: `${JA_SUIT[Y]}5枚・${JA_SUIT[O]}4枚以上の弱い手なので2${SYM[O]}（5-4以上のサインオフ）` };
    if (h.len[Y] >= 6 && Y !== 'D') return { call: '2' + Y, why: `${JA_SUIT[Y]}6枚以上で弱いので2${SYM[Y]}で止める` };
    // 弱いクラブの長い手：2NT（3♣を強制）から3♣で止める。1♣オープンなら5枚以上、1♦・1♥オープンなら6枚以上
    const cNeed = X === 'C' ? 5 : 6;
    if (h.len.C >= cNeed && legal('2N', c.seq)) return { call: '2N', why: `インビテーション未満でクラブ${h.len.C}枚（${X === 'C' ? '1♣オープンなので5枚以上' : '6枚以上'}）なので、2NT（オープナーに3♣を強制）から3♣で止める` };
    return { call: 'P', why: 'ゲームの可能性がないのでパス' };
  }, (call, b) => {
    if (call === '2N') return { shows: { C: [b.X === 'C' ? 5 : 6, 13], hcp: [0, 10.49] }, force: 1 };
    if (call === '2C') return { shows: { hcp: [0, 12.99] }, force: 1 };
    if (call === '2D') return { shows: { hcp: [13, 37] }, force: 'GF' };
    if (call === '3' + b.Y) return { shows: { [b.Y]: [6, 13], hcp: [17, 37], agree: b.Y, interest: true }, force: 'GF' };
    if (isBid(call) && call[0] === '3' && call[1] !== b.X && call[1] !== 'N') return { shows: { [b.Y]: [5, 13], [call[1]]: [5, 13], hcp: [17, 37] }, force: 'GF' };
    if (call === '2' + b.Y) return { shows: { [b.Y]: [6, 13], hcp: [0, 10.99] } };
    return null;
  });
  R(seq => seq.length === 4 && nt1Seq(seq.slice(0, 3)) && (seq[3] === '2' + seq[1][1] && seq[1][1] !== 'D' || (seq[1] === '1S' && seq[3] === '2H')) ? {} : null,
    'P', () => true, null, 'レスポンダーのサインオフ（インビテーションの強さはない）なのでパス');
  R(nt1Ext('2C'), '2D', () => true, null, '2♣は2♦を強制するビッド（2ウェイ・チェックバック）なので2♦');
  // 2NT：3♣を強制（レスポンダーは弱いクラブの長い手。招待はすべて2♣・2♦から）
  R(nt1Ext('2N'), '3C', () => true, null, '2NTは3♣を強制するビッド（レスポンダーはクラブが長く弱い手。招待は2ウェイ・チェックバックから）なので3♣');
  R(nt1Ext('2N', '3C'), 'P', () => true, null, 'クラブが長く弱い手なので3♣で止める');
  // 2♣-2♦ のあと（11〜12点の招待、または弱いダイヤでパス）
  const cbInv = (h, c) => h.len[c.b.Y] >= 6 ? h.dpLong(c.b.Y, 2.5) : h.adj;
  R(nt1Ext('2C', '2D'), 'P', (h, c) => cbInv(h, c) < 10.5, null, 'ダイヤが長く弱いので2♦で止める');
  R(nt1Ext('2C', '2D'), '3Y', (h, c) => h.len[c.b.Y] >= 6, (b) => ({ [b.Y]: [6, 13], hcp: [11, 12.99] }), '6枚以上のスートで11〜12点なので3のレベルで招待');
  R(nt1Ext('2C', '2D'), '2Y', (h, c) => isMaj(c.b.Y) && h.len[c.b.Y] === 5, (b) => ({ [b.Y]: [5, 5], hcp: [11, 12.99] }), '5枚のメジャーで11〜12点なので2のレベルで招待（3枚サポートを聞く）');
  R(nt1Ext('2C', '2D'), '2H', (h, c) => c.b.Y !== 'H' && h.len.H >= 4, { H: [4, 13], hcp: [11, 12.99] }, 'ハート4枚で11〜12点なので2♥で招待');
  R(nt1Ext('2C', '2D'), '2S', (h, c) => c.b.Y !== 'S' && h.len.S >= 4, { S: [4, 13], hcp: [11, 12.99] }, 'スペード4枚で11〜12点なので2♠で招待');
  // 3m＝マイナー6枚以上の招待。オープナーのマイナーなら♣5枚以上・♦4枚以上
  const mNeed = (m, b) => m === b.X ? (m === 'C' ? 5 : 4) : 6;
  for (const m of ['D', 'C']) {
    R(nt1Ext('2C', '2D'), '3' + m, (h, c) => h.len[m] >= mNeed(m, c.b), (b) => ({ [m]: [mNeed(m, b), 13], hcp: [11, 12.99] }),
      (h, c) => m === c.b.X ? `オープナーの${JA_SUIT[m]}に${h.len[m]}枚のサポート（${m === 'C' ? '5' : '4'}枚以上）がある11〜12点なので3${SYM[m]}で招待` : `${JA_SUIT[m]}${h.len[m]}枚（6枚以上）の11〜12点なので3${SYM[m]}で招待`);
  }
  R(nt1Ext('2C', '2D'), '2N', () => true, { hcp: [11, 12.99] }, 'メジャーで聞くことがない11〜12点なので2NTで招待');
  const ntMax = h => h.adj >= 13; // 1NTリビッド（11.5〜14点）の上の方
  for (const O of ['H', 'S']) {
    const q = nt1Ext('2C', '2D', '2' + O);
    R(q, '4' + O, (h, c) => h.len[O] >= (c.b.Y === O ? 3 : 4) && ntMax(h), null, `${JA_SUIT[O]}のフィットがあり上の方の点数なので招待を受けて4${SYM[O]}`);
    R(q, '3' + O, (h, c) => h.len[O] >= (c.b.Y === O ? 3 : 4), null, `${JA_SUIT[O]}のフィットはあるが最低点なので3${SYM[O]}`);
    R(q, '3N', ntMax, null, 'フィットはないが上の方の点数なので3NT');
    R(q, '2N', (h, c) => c.b.Y !== O || !/[AKQ]/.test(h.hand[O]), null, (h, c) => c.b.Y !== O ? 'フィットがなく最低点なので2NT'
      : `${JA_SUIT[O]}は2枚でQ以上の札がない（5-2のフィットでは弱い）ので、最低点だが2NT`);
    R(q, 'P', () => true, null, 'フィットがなく最低点なのでパス');
  }
  R(nt1Ext('2C', '2D', '2N'), '3N', ntMax, null, '上の方の点数なので招待を受けて3NT');
  R(nt1Ext('2C', '2D', '2N'), 'P', () => true, null, '最低点なので招待を断ってパス');
  const inv3 = (h, c) => c.seq[5] === '3' + c.b.Y;
  R(nt1Ext('2C', '2D', '*'), '4Y', (h, c) => inv3(h, c) && isMaj(c.b.Y) && ntMax(h), null, '上の方の点数なので招待を受けてゲーム');
  R(nt1Ext('2C', '2D', '*'), '3N', (h, c) => inv3(h, c) && ntMax(h), null, '上の方の点数なので招待を受けて3NT');
  R(nt1Ext('2C', '2D', '*'), 'P', inv3, null, '最低点なので招待を断ってパス');
  const invX = (h, c) => /^3[CD]$/.test(c.seq[5]); // マイナーの3の代の招待（オープナーのマイナーへのサポートか、6枚以上のマイナー）
  R(nt1Ext('2C', '2D', '*'), '3N', (h, c) => invX(h, c) && ntMax(h), null, '上の方の点数なので招待を受けて3NT');
  R(nt1Ext('2C', '2D', '*'), 'P', invX, null, '最低点なので招待を断ってパス');
  R(nt1Ext('2C', '2D', '*', '*'), 'P', () => true, null, 'オープナーが招待への答えを出したのでパス');
  // 2♦（ゲームフォーシング）への答え
  R(nt1Ext('2D'), '2Y', (h, c) => isMaj(c.b.Y) && h.len[c.b.Y] >= 3, (b) => ({ [b.Y]: [3, 3] }), '2♦への答え：パートナーのメジャーに3枚サポートがある');
  R(nt1Ext('2D'), '2H', (h, c) => c.b.Y !== 'H' && h.len.H >= 4, { H: [4, 4] }, '2♦への答え：ハート4枚がある');
  R(nt1Ext('2D'), '2S', (h, c) => c.b.Y !== 'S' && h.len.S >= 4, { S: [4, 4] }, '2♦への答え：スペード4枚がある');
  R(nt1Ext('2D'), '2N', () => true, null, '2♦への答え：メジャーのサポートも4枚スートもない');
  RD(nt1Ext('2D', '*'), (h, c) => {
    const Y = c.b.Y, ans = c.seq[4];
    let T = null;
    if (isMaj(Y) && ans === '2' + Y && h.len[Y] >= 5) T = Y;
    else if (ans !== '2N' && isMaj(ans[1]) && ans[1] !== Y && h.len[ans[1]] >= 4) T = ans[1];
    else if (isMaj(Y) && h.len[Y] >= 6) T = Y;
    if (T) { const call = agreeCall(h, c, T); return { call, why: agreeWhy(h, c, call) }; }
    return { call: '3N', why: 'メジャーのフィットがないので3NT' };
  }, (call) => isBid(call) && call[1] !== 'N' ? { shows: fitShows(call) } : null);
  // 5-5のスラムトライへのオープナー
  RD(nt1Ext('*'), (h, c) => {
    const { X, Y } = c.b, j = c.seq[3];
    if (!isBid(j) || j[0] !== '3' || [X, Y, 'N'].includes(j[1])) return null;
    const Z = j[1];
    let T = null;
    if (isMaj(Y) && h.len[Y] >= 3) T = Y; else if (isMaj(Z) && h.len[Z] >= 3) T = Z;
    else if (h.len[Y] >= 3) T = Y; else if (h.len[Z] >= 3) T = Z;
    if (!T) return { call: '3N', why: 'パートナーの2スートにどちらも3枚サポートがないので3NT' };
    const call = agreeCall(h, c, T);
    return { call, why: agreeWhy(h, c, call) };
  }, (call, b, before) => {
    const j = before[3];
    if (!isBid(j) || j[0] !== '3' || [b.X, b.Y, 'N'].includes(j[1])) return null;
    return isBid(call) && call[1] !== 'N' ? { shows: fitShows(call) } : null;
  });

  // ===== 2♣オープン後 =====
  R('2C', '2H', h => h.hcp < 4, { hcp: [0, 3] }, '0〜3点なのでスーパーネガティブの2♥', 1);
  R('2C', '2D', () => true, { hcp: [4, 37] }, '4点以上なので2♦（ウェイティング）', 1);
  R('2C 2D', '2N', h => h.balanced && between(h.hcp, 22, 24), { hcp: [22, 24], bal: true }, 'バランスハンド22〜24点なので2NT');
  // コキッシュ（2♥）：バランス25点以上、ハート6枚以上、またはハート5枚の5-5以上・5440の2スーター
  const kokishH = h => h.len.H >= 5 && h.len.H >= h.len.S &&
    (h.len.H >= 6 || SUITS.some(s => s !== 'H' && h.len[s] >= 5) || h.pattern === '5440');
  R('2C 2D', '2H', h => (h.balanced && h.hcp >= 25) || kokishH(h), { hcp: [22, 37] }, 'ハート6枚以上か、ハート5枚の5-5以上・5440、またはバランスハンド25点以上なのでコキッシュの2♥（パートナーは2♠と答える）', 1);
  R('2C 2D', '2S', h => h.len.S >= 5, { S: [5, 13] }, 'スペード5枚以上なので2♠', 'GF');
  R('2C 2D', '3D', h => h.len.D >= 5 && h.len.D >= h.len.C, { D: [5, 13] }, 'ダイヤ5枚以上なので3♦', 'GF');
  R('2C 2D', '3C', h => h.len.C >= 5, { C: [5, 13] }, 'クラブ5枚以上なので3♣', 'GF');
  R('2C 2D', '2N', () => true, { hcp: [22, 37] }, 'コキッシュを使う形（ハート6枚以上・5-5以上・5440）でも長いスートでもないので2NT');
  R('2C 2D 2H', '2S', () => true, null, 'コキッシュ・リレーなので必ず2♠と答える', 1);
  R('2C 2D 2H 2S', '2N', h => h.balanced, { hcp: [25, 27], bal: true }, 'コキッシュの後の2NT：バランスハンド25点以上');
  R('2C 2D 2H 2S', '3S', h => h.len.S >= 4, { H: [5, 13], S: [4, 13] }, 'ハートとスペードの2スーター', 'GF');
  R('2C 2D 2H 2S', '3D', h => h.len.D >= 4, { H: [5, 13], D: [4, 13] }, 'ハートとダイヤの2スーター', 'GF');
  R('2C 2D 2H 2S', '3C', h => h.len.C >= 4, { H: [5, 13], C: [4, 13] }, 'ハートとクラブの2スーター', 'GF');
  R('2C 2D 2H 2S', '3H', () => true, { H: [6, 13] }, 'ハートのワンスーター', 'GF');
  R('2C 2H', '2N', h => h.balanced && h.hcp < 25, { hcp: [22, 24], bal: true }, 'バランスハンド22〜24点なので2NT');
  R('2C 2H', '3N', h => h.balanced, { hcp: [25, 27], bal: true }, 'バランスハンド25点以上なので3NT');
  R('2C 2H', '2S', h => h.len.S >= 5 && h.len.S >= h.len.H, { S: [5, 13] }, 'スペード5枚以上なので2♠', 'GF');
  R('2C 2H', '3H', h => h.len.H >= 5, { H: [5, 13] }, 'ハート5枚以上なので3♥（2♥はパートナーの人工的なビッドなので）', 'GF');
  R('2C 2H', '3D', h => h.len.D >= 5 && h.len.D >= h.len.C, { D: [5, 13] }, 'ダイヤ5枚以上なので3♦', 'GF');
  R('2C 2H', '3C', h => h.len.C >= 5, { C: [5, 13] }, 'クラブ5枚以上なので3♣', 'GF');
  R('2C 2H', '2N', () => true, null, '長いスートがないので2NT');

  // ===== ウィーク2オープン後（オウガスト） =====
  R('2X', '2N', (h, c) => h.hcp >= 15 && c.b.X !== 'C', { hcp: [15, 37] }, '15点以上でゲームの可能性があるのでオウガスト（2NT）でパートナーの強さとスートの質を聞く', 1);
  R('2M', '4M', (h, c) => h.len[c.b.M] >= 3 && h.dp(c.b.M, 6) >= 14, null, 'サポートがありゲームの点数があるので4メジャー');
  R('2X', '4X', (h, c) => c.b.X !== 'C' && h.len[c.b.X] >= 4, null, 'サポート4枚以上で10枚フィットなので4のレベルにレイズ（プリエンプティブ）');
  R('2X', '3X', (h, c) => c.b.X !== 'C' && h.len[c.b.X] >= 3, null, 'サポート3枚で9枚フィットなので3のレベルにレイズ（プリエンプティブ）');
  R('2X', 'P', () => true, null, 'ゲームの可能性が低いのでパス');
  const ogMax = h => h.adjNoLen >= 8; // ウィーク2は6枚が前提なので、6枚目の加点は入れない
  const ogGood = (h, s) => h.top3(s) >= 2;
  R('2X 2N', '3N', (h, c) => h.top3(c.b.X) === 3, null, 'オウガストへの答え：AKQがそろったスート');
  R('2X 2N', '3S', (h, c) => ogMax(h) && ogGood(h, c.b.X), { hcp: [8, 10] }, 'オウガストへの答え：最高点（8〜10点）・良いスート（トップ3枚中2枚）');
  R('2X 2N', '3H', (h, c) => ogMax(h), { hcp: [8, 10] }, 'オウガストへの答え：最高点（8〜10点）・悪いスート');
  R('2X 2N', '3D', (h, c) => ogGood(h, c.b.X), { hcp: [5, 7] }, 'オウガストへの答え：最低点（5〜7点）・良いスート（トップ3枚中2枚）');
  R('2X 2N', '3C', () => true, { hcp: [5, 7] }, 'オウガストへの答え：最低点（5〜7点）・悪いスート');
  for (const X of ['D', 'H', 'S']) {
    const g = X === 'D' ? '3N' : '4' + X;
    const so = '3' + X;
    R(`2${X} 2N 3N`, 'P', () => true, null, 'パートナーのスートが固いので3NTで決まり');
    for (const ans of ['3H', '3S']) R(`2${X} 2N ${ans}`, g, () => true, null, 'パートナーは最高点なのでゲーム');
    R(`2${X} 2N 3D`, g, h => h.hcp >= 17, null, 'パートナーは最低点だが良いスートで、こちらが強いのでゲーム');
    R(`2${X} 2N 3D`, X === 'D' ? 'P' : so, () => true, null, 'パートナーが最低点なのでパートスコアで止める');
    R(`2${X} 2N 3C`, g, h => h.hcp >= 19, null, 'パートナーは最低点だが、こちらが非常に強いのでゲーム');
    R(`2${X} 2N 3C`, so, () => true, null, 'パートナーが最低点なのでパートスコアで止める');
    R(`2${X} 2N 3C ${so}`, 'P', () => true, null, 'サインオフなのでパス');
    if (X !== 'D') R(`2${X} 2N 3D ${so}`, 'P', () => true, null, 'サインオフなのでパス');
    R(`2${X} 3${X}`, 'P', () => true, null, 'プリエンプティブ・レイズなのでパス');
    if (X === 'D') R('2D 4D', 'P', () => true, null, 'プリエンプティブ・レイズなのでパス');
  }
  R('2M 4M', 'P', () => true, null, 'パートナーがゲームを決めたのでパス');

  // ===== 3の代・4の代のプリエンプトの後 =====
  //   パートナーは7枚以上・0〜10点（3の代で6トリックくらい）。こちらが強ければパスしない：
  //   メジャー：2枚以上で14点以上（1枚なら16点以上）か3枚以上（プリエンプティブ）→ 4M。19点以上で2枚以上 → 4NT（RKCB）
  //   マイナー：ほかの3スートが止まり、パートナーのスートが走りそう（A・Kを持つか18点以上）→ 3NT。2枚以上で15点以上 → 5m
  //   自分のメジャー5枚以上・14点以上：ノンジャンプのニュースート＝フォーシング（6枚以上でジャンプできないときは4M）
  const preSeq = seq => seq.length === 1 && /^[34][CDHS]$/.test(seq[0]) ? { X: seq[0][1], L: Number(seq[0][0]) } : null;
  RD(preSeq, (h, c) => {
    const { X, L } = c.b, s = c.seq, n = h.len[X], hp = h.rawHcp, pre = callText(s[0]);
    const side = SUITS.filter(t => t !== X), runs = n >= 1 && (h.hand[X].includes('A') || h.hand[X].includes('K'));
    const lg = (call, why) => legal(call, s) ? { call, why: `パートナーの${pre}（プリエンプト：7枚以上・10点まで）に、${why}` } : null;
    let r;
    if (isMaj(X)) {
      if (n >= 2 && hp >= 19 && (r = lg('4N', `${JA_SUIT[X]}${n}枚のフィットで${hp}点あり、スラムの可能性があるので4NT（RKCB）`))) return r;
      if (L === 4) return { call: 'P', why: `パートナーの${pre}（プリエンプト）。スラムの可能性は低いのでパス` };
      const myM = side.filter(t => isMaj(t) && h.len[t] >= 5 && hp >= 14 && n <= 1)[0];
      if (myM && (r = lg(cheapest(myM, s), `${JA_SUIT[myM]}${h.len[myM]}枚で${hp}点あり、${JA_SUIT[X]}のフィットがないので${callText(cheapest(myM, s))}（フォーシング）`))) return r;
      if ((n >= 2 && hp >= 14) || (n >= 1 && hp >= 16)) return lg('4' + X, `${JA_SUIT[X]}${n}枚で${hp}点あり、ゲームのトリックがありそうなので4${SYM[X]}`);
      if (n >= 3) return lg('4' + X, `${JA_SUIT[X]}${n}枚で10枚以上のフィットなので4${SYM[X]}（プリエンプティブ・レイズ）`);
      if (hp >= 16 && side.every(t => h.stopper(t)) && (r = lg('3N', `${JA_SUIT[X]}のフィットはないが、${hp}点でほかのスートが全部止まっているので3NT`))) return r;
      return { call: 'P', why: `パートナーの${pre}（プリエンプト）に、ゲームの見込みが少ないのでパス` };
    }
    if (L === 4) {
      if (n >= 2 && hp >= 14) return lg('5' + X, `${JA_SUIT[X]}${n}枚で${hp}点あるので5${SYM[X]}`);
      if (n >= 3) return lg('5' + X, `${JA_SUIT[X]}${n}枚で10枚以上のフィットなので5${SYM[X]}（プリエンプティブ・レイズ）`);
      return { call: 'P', why: `パートナーの${pre}（プリエンプト）。ゲームの見込みが少ないのでパス` };
    }
    const myM0 = ['S', 'H'].filter(t => h.len[t] >= 5 && hp >= 14).sort((a, b) => h.len[b] - h.len[a])[0];
    if (hp >= 13 && side.every(t => h.stopper(t)) && (runs || (hp >= 18 && !myM0)) && (r = lg('3N', `ほかの3スートが止まり、${runs ? `${JA_SUIT[X]}に${h.hand[X][0]}があってパートナーのスートが走りそうなので` : `${hp}点あるので`}3NT`))) return r;
    const myM = ['S', 'H'].filter(t => h.len[t] >= 5 && hp >= 14).sort((a, b) => h.len[b] - h.len[a])[0];
    if (myM) {
      const ch = cheapest(myM, s);
      if (ch && levelOf(ch) === 3 && (r = lg(ch, `${JA_SUIT[myM]}${h.len[myM]}枚で${hp}点あるので${callText(ch)}（フォーシング）`))) return r;
      if (h.len[myM] >= 6 && (r = lg('4' + myM, `${JA_SUIT[myM]}${h.len[myM]}枚で${hp}点あるので4${SYM[myM]}`))) return r;
    }
    if (n >= 2 && hp >= 15) return lg('5' + X, `${JA_SUIT[X]}${n}枚で${hp}点あり、3NTには止まらないスートがあるので5${SYM[X]}`);
    if (n >= 3 && hp < 13) return lg('4' + X, `${JA_SUIT[X]}${n}枚で10枚以上のフィットなので4${SYM[X]}（プリエンプティブ・レイズ）`);
    return { call: 'P', why: `パートナーの${pre}（プリエンプト）に、ゲームの見込みが少ないのでパス` };
  }, (call, b) => {
    if (call === '4N' && isMaj(b.X)) return { shows: { agree: b.X, rk: true }, force: 'GF' };
    if (!isBid(call) || call === '4N') return null;
    if (call[1] === 'N') return { shows: { hcp: [13, 37], stop: SUITS.filter(t => t !== b.X) } };
    if (call[1] !== b.X && levelOf(call) === b.L) return { shows: { [call[1]]: [5, 13], hcp: [14, 37] }, force: 1 };
    if (call[1] !== b.X) return { shows: { [call[1]]: [6, 13], hcp: [14, 37] } };
    return null;
  });
  // プリエンプトの後のニュースート（フォーシング）への答え：メジャーに3枚か2枚のオナーでレイズ、
  //   マイナーのプリエンプトでほかのスートにストッパーがあれば3NT、それ以外は自分のスートをもう一度
  RD(seq => seq.length === 2 && /^3[CDHS]$/.test(seq[0]) && isBid(seq[1]) && seq[1][0] === '3' && !['N', seq[0][1]].includes(seq[1][1]) ? { X: seq[0][1], Y: seq[1][1] } : null, (h, c) => {
    const { X, Y } = c.b, s = c.seq, y = h.len[Y];
    const sup = y >= 3 || (y >= 2 && h.top3(Y) >= 1);
    if (isMaj(Y) && sup && legal('4' + Y, s)) return { call: '4' + Y, why: `パートナーの${callText(s[1])}（フォーシング）に${JA_SUIT[Y]}が${y}枚${y < 3 ? '（オナー付き）' : ''}あるので4${SYM[Y]}` };
    if (!isMaj(X) && SUITS.filter(t => t !== X && t !== Y).some(t => h.stopper(t)) && legal('3N', s)) return { call: '3N', why: `パートナーの${callText(s[1])}（フォーシング）。${JA_SUIT[Y]}のサポートがなく、ほかのスートにストッパーがあるので3NT` };
    const own = cheapest(X, s);
    if (own && legal(own, s)) return { call: own, why: `パートナーの${callText(s[1])}（フォーシング）。サポートがないので${JA_SUIT[X]}をもう一度（${callText(own)}）` };
    return null;
  }, () => null);
  for (const X of ['C', 'D', 'H', 'S']) {
    R(`3${X} 3N`, 'P', () => true, null, 'パートナーが3NTに決めたのでパス');
    R(`3${X} 4${X}`, 'P', () => true, null, 'パートナーのレイズなのでパス');
    R(`3${X} 5${X}`, 'P', () => true, null, 'パートナーがゲームを決めたのでパス');
    R(`4${X} 5${X}`, 'P', () => true, null, 'パートナーのレイズなのでパス');
  }

  // ------------------------------------------------------------------
  // オークションの解析
  // ------------------------------------------------------------------
  // auction: ディーラーからの全コール。E/W は常にパス（今は競り合いなし）
  // オーバーコーラーの2回目に敵のオープンのスート（マイナー）を言うとき：true＝キュービッド（15〜17点の強い手）、false＝ナチュラル（4枚以上）
  const OC_CUE = true;
  function analyze(auction, dealer) {
    const d = SEATS.indexOf(dealer);
    const ours = [];
    auction.forEach((c, i) => {
      const seat = SEATS[(d + i) % 4];
      if (seat === 'N' || seat === 'S') ours.push({ seat, call: c, idx: i });
    });
    const firstBid = ours.findIndex(o => o.call !== 'P');
    const seq = firstBid < 0 ? [] : ours.slice(firstBid).map(o => o.call);
    const seqSeats = firstBid < 0 ? [] : ours.slice(firstBid).map(o => o.seat);
    const passedSeats = ours.slice(0, firstBid < 0 ? ours.length : firstBid).map(o => o.seat);
    return { seq, seqSeats, passedSeats };
  }

  // auction[i] を言った席が、敵のビッドが始まった後に一度パスしたか（パスした手は強さが限られる）
  function passedAfterOpp(auction, i) {
    for (let j = i - 4; j >= 0; j -= 4) if (auction[j] === 'P' && auction.slice(0, j).some((c, k) => isBid(c) && (i - k) % 2 !== 0)) return true;
    return false;
  }
  // 一度パスした手が、敵がもう使っていない（最後のビッドのスートではない）敵のスートを3の代までで言う＝ナチュラル（6枚以上、そんなに強くない競り合いの手）
  //   例：1♣-(1♥)-1♠-(P); 1NT-(P)-P-(2♣)、1♦-(P)-1♥-(P); 2♥-(P)-P-X; P-(3♦)
  function naturalOppSuitBid(auction, i) {
    const c = auction[i];
    if (!isBid(c) || c[1] === 'N' || levelOf(c) > 3 || !passedAfterOpp(auction, i)) return false;
    let last = null; for (let k = i - 1; k >= 0; k--) if (isBid(auction[k]) && (i - k) % 2 !== 0) { last = auction[k]; break; }
    return !last || last[1] !== c[1];
  }
  // コール（auction[i]）がナチュラルに示すスート。人工的なビッドを考える：
  //   敵（か自分たち）の1NTオープンの直後のマルチランディー（2♣＝♥と♠、2♦＝どちらかのメジャー、2NT＝♣と♦）とその答え（2♦の問い・パス・オア・コレクト）、
  //   1NT・2NTオープンへのステイマン・トランスファー、2♣オープンと2♦の答え
  function shownSuits(auction, dealer, i) {
    const c = auction[i];
    if (!isBid(c)) return [];
    const d = SEATS.indexOf(dealer), side = k => (SEATS.indexOf(SEATS[(d + k) % 4]) % 2);
    const o = auction.findIndex(x => x !== 'P');
    if (o < 0) return [];
    const open = auction[o];
    if (i === o) return open === '2C' ? [] : c[1] === 'N' ? [] : [c[1]];
    const between = (a, b) => auction.slice(a + 1, b);
    // 自分たちの最初のコール（i より前で同じ側）
    const firstOfSide = k => auction.findIndex((x, j) => j > o && x !== 'P' && side(j) === side(k));
    if (open === '2C' && side(i) === side(o) && i === firstOfSide(i) && c === '2D') return [];
    if (open === '1N' || open === '2N') {
      // オープナーのパートナーの最初のビッド（敵が間に入っていてもよい）
      //   敵がスートやNTで割り込んだ後（レベンソールなど）はトランスファーを使わない：敵のコールがパス・ダブルだけのとき
      if (side(i) === side(o) && i === firstOfSide(i) && between(o, i).every((x, j) => side(o + 1 + j) !== side(o) ? (x === 'P' || x === 'X') : x === 'P')) {
        if (open === '1N') { if (c === '2C') return []; if (c === '2D') return ['H']; if (c === '2H') return ['S']; if (c === '2S') return []; }
        else { if (c === '3C') return []; if (c === '3D') return ['H']; if (c === '3H') return ['S']; }
        // テキサス・トランスファー（4♦→♥、4♥→♠）
        if (c === '4D') return ['H']; if (c === '4H') return ['S'];
      }
      // ステイマンへの答えの2♦（2NTオープンなら3♦）＝4枚メジャーなし（ダイヤは示さない）
      {
        const r1 = auction.findIndex((x, j) => j > o && (j - o) % 4 === 2 && x !== 'P'); // レスポンダーの最初のビッド
        const st = open === '1N' ? '2C' : '3C';
        if (side(i) === side(o) && r1 > o && auction[r1] === st && i === r1 + 2 && c === (open === '1N' ? '2D' : '3D')
          && between(o, r1).every((x, j) => side(o + 1 + j) !== side(o) ? (x === 'P' || x === 'X') : x === 'P')) return [];
      }
      if (open === '1N' && side(i) !== side(o)) {
        const ml = firstOfSide(i);
        if (i === ml && between(o, i).every(x => x === 'P')) {
          if (c === '2C') return ['H', 'S']; if (c === '2D') return []; if (c === '2N') return ['C', 'D'];
        } else if (ml >= 0 && i > ml && auction.slice(ml + 1, i).filter((x, j) => side(ml + 1 + j) === side(i)).every(x => x === 'P')) {
          // マルチランディーへのパートナーの最初の答え
          const m = auction[ml];
          if (m === '2C' && c === '2D') return [];
          if (m === '2D' && ['2H', '2S', '3H', '2N'].includes(c)) return [];
          if ((m === '2H' || m === '2S') && ['2N', '3C', '3D'].includes(c)) return [];
        }
      }
    }
    // 一番安い代（auction[i] より前で）
    const cheapLv = (st, k) => { const lb2 = [...auction.slice(0, k)].reverse().find(x => isBid(x)); for (let lv = 1; lv <= 7; lv++) if (!lb2 || rankOf(lv + st) > rankOf(lb2)) return lv; return 8; };
    // 敵の1の代のオープン-(自分たちのオーバーコールZ)-敵の応答-アドバンサーの3Zより下のジャンプしたニュースート＝Zのサポート（4枚以上・8〜10点）
    if (i === o + 3 && /^1[CDHS]$/.test(open) && side(o + 1) !== side(o) && side(i) === side(o + 1) && isBid(auction[o + 1]) && auction[o + 1][1] !== 'N'
      && levelOf(auction[o + 1]) <= 2 && auction[o + 2] !== 'P' && c[1] !== 'N') {
      const Z = auction[o + 1][1];
      const oppS = [open[1], isBid(auction[o + 2]) ? auction[o + 2][1] : null];
      if (isMaj(Z) && c[1] !== Z && !oppS.includes(c[1]) && levelOf(c) === cheapLv(c[1], i) + 1 && rankOf(c) < rankOf('3' + Z)) return [Z];
    }
    // 自分たちの1の代のオープン-(敵のオーバーコール)-レスポンダーのダブルジャンプのニュースート＝オープナーのスートへのサポートとそのスートのショート（スプリンター）
    if (i === o + 2 && /^1[CDHS]$/.test(open) && side(i) === side(o) && isBid(auction[o + 1]) && auction[o + 1][1] !== 'N' && c[1] !== 'N'
      && c[1] !== open[1] && c[1] !== auction[o + 1][1] && levelOf(c) === cheapLv(c[1], i) + 2 && rankOf(c) < rankOf(gameCall(open[1])) && levelOf(c) < gameLevel(c[1])) return [open[1]];
    return c[1] === 'N' ? [] : [c[1]];
  }
  function isOver(auction) {
    const n = auction.length;
    if (n >= 4 && auction.every(c => c === 'P')) return true;
    if (n >= 4 && auction.some(c => c !== 'P') && auction.slice(-3).every(c => c === 'P')) return true;
    return false;
  }
  // 実際のオークション全体で合法か（敵のビッドも含める。ダブルは直前の敵のビッドに対してだけ）
  function legalInAuction(call, auction, dealer) {
    if (call === 'P') return true;
    const d = SEATS.indexOf(dealer);
    const bids = auction.filter(isBid);
    const lb = bids.length ? bids[bids.length - 1] : null;
    if (call === 'X' || call === 'XX') {
      let i = auction.length - 1; while (i >= 0 && auction[i] === 'P') i--;
      if (i < 0) return false;
      if (call === 'X' ? !isBid(auction[i]) : auction[i] !== 'X') return false;
      const seatOf = j => SEATS[(d + j) % 4], me = seatOf(auction.length);
      const sameSide = (a, b) => ((SEATS.indexOf(a) - SEATS.indexOf(b)) % 2 === 0);
      return !sameSide(seatOf(i), me);
    }
    return isBid(call) && (!lb || rankOf(call) > rankOf(lb));
  }
  function lastBid(seq) { for (let i = seq.length - 1; i >= 0; i--) if (isBid(seq[i])) return seq[i]; return null; }
  function legal(call, seq) {
    if (call === 'P') return true;
    if (!isBid(call)) return false;
    const lb = lastBid(seq);
    return !lb || rankOf(call) > rankOf(lb);
  }

  // ルールで「このビッドは何を意味するか」を調べる
  function interpret(seqBefore, call, ctx) {
    if (COMP_OPP && seqBefore.length >= 1) {
      const x = COMP.interp(seqBefore, call, COMP_OPP);
      if (x) return { shows: x.shows || null, force: x.force || 0, rule: null };
    }
    if (seqBefore[0] === '1N') {
      const x = NT1.interp(seqBefore.slice(1), call);
      if (x) return { shows: x.shows || null, force: x.force || 0, rule: null };
    }
    for (const r of RULES) {
      const b = matchRule(r, seqBefore);
      if (!b) continue;
      if (r.dyn) {
        const x = r.interp(call, b, seqBefore);
        if (x) return { shows: x.shows || null, force: x.force || 0, rule: r };
        continue;
      }
      if (fill(r.call, b) !== call) continue;
      const shows = typeof r.shows === 'function' ? r.shows(b) : r.shows;
      return { shows, force: r.force, rule: r };
    }
    // ルールにないビッド：自然なビッドとして解釈する
    const shows = {};
    if (isBid(call) && call[1] !== 'N' && ctx.gf && rankOf(call) < rankOf('3N')) {
      // GFでのアンビッドスート：2スートしか出ていなければストッパーショーイング、3スートならストッパーアスキング
      const bid = new Set(seqBefore.filter(c => isBid(c) && c[1] !== 'N').map(c => c[1]));
      if (!bid.has(call[1])) {
        const unbid = SUITS.filter(x => !bid.has(x));
        if (unbid.length === 2) return { shows: { stop: [call[1]] }, force: 0, rule: null };
        if (unbid.length === 1) return { shows: {}, force: 0, rule: null };
      }
    }
    // GFでルールにない4m（3NTより上）でのマイナーのレイズ・リビッド：切り札の合意とスラムトライ（汎用判断の4m）
    if (ctx.gf && (call === '4C' || call === '4D') && !seqBefore.includes('3N')) {
      const s = call[1], mine = ctx.self, pard = ctx.partner;
      const bidBy = par => seqBefore.some((x, i) => (seqBefore.length - i) % 2 === par && isBid(x) && x[1] === s);
      if (pard[s][0] >= 4 || bidBy(1) || bidBy(0))
        return { shows: { [s]: [pard[s][0] >= 4 || bidBy(1) ? 3 : Math.max(6, mine[s][0]), 13], agree: s, interest: true }, force: 'GF', rule: null };
    }
    // GFで、前に否定した枚数を示すことになる自分のスートのリビッド（例：1♦-2♣-2♦-2♠-2NT-3♣-3♦。2NTで♦6枚を否定している）は、
    //   ナチュラルではなく、パートナーが直前に3の代でビッドした長いスートを切り札に決めたコントロールの紹介（#70）
    if (ctx.gf && isBid(call) && call[1] !== 'N' && levelOf(call) <= 4) {
      const s = call[1], mine = ctx.self, pard = ctx.partner, pl = seqBefore[seqBefore.length - 1];
      if (mine[s][0] >= 4 && mine[s][1] < Math.min(mine[s][0] + 1, 6) && isBid(pl) && pl[1] !== 'N' && pl[1] !== s && levelOf(pl) === 3 && pard[pl[1]][0] >= 5)
        return { shows: { agree: pl[1], interest: true, ctrl: [s], cue: true }, force: 'GF', rule: null };
    }
    if (isBid(call) && call[1] !== 'N') {
      const s = call[1];
      const mine = ctx.self, pard = ctx.partner;
      if (pard[s][0] >= 4) shows[s] = [3, 13];            // パートナーのスートのレイズ
      else if (mine[s][0] >= 4) shows[s] = [Math.min(mine[s][0] + 1, 6), 13]; // 同じスートの再ビッド
      else shows[s] = [4, 13];                              // 新しいスート
    }
    const hcp = inferHcp(seqBefore, call, ctx, shows, true);
    if (hcp) shows.hcp = hcp;
    return { shows, force: 0, rule: null };
  }

  // 点数を示していないビッドの点数の推定（汎用判断の逆算）：2回目以降のビッドでも、パートナーの推定を最初のビッドのままにしない
  //   ゲームのビッド＝自分＋パートナーの下限で25点以上（形の点の分、3点の余裕をみる）
  //   招待（パートナーが示したスートへの3の代のレイズでフィット8枚以上・ルールにない2NT）＝合計が25点をまたぐ
  //   競り合い・GF・1NT/2NTオープンの後（独自の仕組み）では推定しない。それまでの推定と食い違えば変えない
  function inferHcp(seqBefore, call, ctx, shows, natural) {
    if (CONTESTED || ctx.gf || !isBid(call) || levelOf(call) >= 6 || seqBefore.length < 2) return null;
    if (/^(1N|2N|2C)$/.test(seqBefore[0])) return null;
    const p = ctx.partner, me = ctx.self, s = call[1], lv = levelOf(call);
    const pMin = p.hcp[0], pMax = Math.min(p.hcp[1], pMin + 10, pMin === 11.5 ? 14.99 : 99);
    const fitLen = s === 'N' ? 0 : p[s][0] + (shows && shows[s] ? shows[s][0] : me[s][0]);
    let rng = null;
    if (lv >= gameLevel(s)) rng = [22 - pMin, 37]; // 形の点（ダミーポイント・長さ）でゲームにすることもあるので3点の余裕をみる
    else if (call === '2N' && natural) rng = [25 - pMax, 24.99 - pMin];
    else if (s !== 'N' && p[s][0] >= 3 && fitLen >= 8 && lv === 3) rng = [25 - pMax, 24.99 - pMin];
    if (!rng) return null;
    const lo = Math.max(rng[0], me.hcp[0]), hi = Math.min(rng[1], me.hcp[1]);
    if (lo > hi) return null;
    return hi - lo < 1 ? [Math.max(me.hcp[0], hi - 1), hi] : [lo, hi]; // 範囲の端で重なるときは上の1点の幅にする
  }

  // 自分たちの流れを1手ずつたどって、各自の示した内容と「フォーシングか」を計算する
  // respPassed: レスポンダーがパス済みのハンド（11点以下で、最初の応答はフォーシングでない）
  function buildContext(seq, respPassed) {
    const know = [freshKnow(), freshKnow()]; // [0]=オープナー側, [1]=レスポンダー側
    if (respPassed) know[1].hcp = [0, 11.49];
    let gf = false, forcing = false;
    const slam = freshSlam();
    slam.contested = CONTESTED;
    for (let i = 0; i < seq.length; i++) {
      const me = i % 2;
      if (slam.active) {
        // 1M-GFのレイズ-ノンジャンプのニュースート＝ショート
        // 2M+1の後のオープナー：ショート（1♥-2♠-2NT＝♠）・12〜14（3♠・3NT）・15点以上（3M）・最低（4M）
        if (i === 2 && !CONTESTED && /^1[HS]$/.test(seq[0]) && seq[1] === LADDER[seq[0][1]].gf) {
          const M = seq[0][1], c2 = seq[2], side = SUITS.filter(x => x !== M);
          const noShort = () => { for (const x of side) know[me][x] = [Math.max(2, know[me][x][0]), know[me][x][1]]; };
          if (M === 'H' && c2 === '2N') {
            know[me].S = [know[me].S[0], 1];
            slam.splShort = 'S'; slam.splBy = me; slam.interest[me]++; slam.shown[me] += 2; slam.ctrl[me].push('S');
            forcing = false; continue;
          }
          if (c2 === (M === 'H' ? '3S' : '3N')) { noShort(); know[me].hcp = [11, 14.99]; forcing = false; continue; }
          if (c2 === '3' + M) { noShort(); know[me].hcp = [15, 37]; slam.shown[me] = 1; forcing = false; continue; }
          if (c2 === '4' + M) { noShort(); know[me].hcp = [11, 12.99]; forcing = false; continue; }
        }
        // 1♥-2♠-3♠-3NT＝♠のコントロール
        if (i === 3 && !CONTESTED && seq[0] === '1H' && seq[1] === LADDER.H.gf && seq[2] === '3S' && seq[3] === '3N') {
          slam.interest[me]++; slam.shown[me] += 2; slam.ctrl[me].push('S');
          forcing = false; continue;
        }
        if (i === 2 && !CONTESTED && seq[0] === '1H' && seq[1] === LADDER.H.s1215 && seq[2] === '3N') { // 1♥-3♠-3NT＝♠のショート
          know[me].S = [know[me].S[0], 1];
          slam.splShort = 'S'; slam.splBy = me; slam.interest[me]++; slam.shown[me] += 2; slam.ctrl[me].push('S');
          forcing = false; continue;
        }
        if (i === 2 && /^1[HS]$/.test(seq[0]) && GF_RAISE(seq[0][1]).includes(seq[1]) && isBid(seq[2]) && seq[2][1] !== 'N' && seq[2][1] !== seq[0][1] && seq[2] === cheapest(seq[2][1], seq.slice(0, 2))) {
          know[me][seq[2][1]] = [know[me][seq[2][1]][0], 1];
          slam.splShort = seq[2][1]; slam.splBy = me;
        }
        slamInterpret(slam, seq.slice(0, i), seq[i], me);
        if (slam.serious && slam.serious.by === me && slam.serious.idx === undefined) { slam.serious.idx = i; know[me].hcp = [Math.max(know[me].hcp[0], 15), know[me].hcp[1]]; } // シリアス＝15点以上
        forcing = false; continue;
      }
      const r = interpret(seq.slice(0, i), seq[i], { self: know[me], partner: know[1 - me], gf });
      // ルールにない4NT：それまでにフィット（示した枚数で合わせて8枚以上）が見つかっていればRKCB
      //   （切り札は直前のパートナーのスートのビッドを優先、なければメジャー→長い方）。フィットがなければ定量的（6NTへの招待）
      if (seq[i] === '4N' && !r.rule && i >= 1) {
        const fitS = SUITS.filter(s => know[0][s][0] + know[1][s][0] >= 8)
          .sort((a, b) => (isMaj(b) - isMaj(a)) || (know[0][b][0] + know[1][b][0]) - (know[0][a][0] + know[1][a][0]));
        const pl = seq[i - 1], plSuit = isBid(pl) && pl[1] !== 'N' && levelOf(pl) >= 3 ? pl[1] : null;
        //   示した枚数で8枚に届かなくても、パートナーが自分のスートをレイズした（3の代以上）か、パートナーの4の代以上のスートのビッド
        //   （3NTより上）はそのスートを切り札にしたRKCB。パートナーが自分のスートを3の代でリビッドしたり新しいスートを言った後の4NTは、
        //   フィットがあれば安いビッドでスラムへの興味を示せるので、定量的（#128・#191）
        const iBid = plSuit && seq.slice(0, i - 1).some((x, k) => k % 2 === me && isBid(x) && x[1] === plSuit);
        const T = plSuit && fitS.includes(plSuit) ? plSuit : fitS[0] || (plSuit && (iBid || levelOf(pl) >= 4) ? plSuit : null);
        if (T) {
          Object.assign(slam, { T, active: true, agreeIdx: i, rk: { asker: me } });
          gf = true; forcing = false;
          continue;
        }
        slam.quant = me; forcing = true;
        continue;
      }
      let shown = r.shows;
      if (r.rule && !r.force && !(shown && shown.hcp)) {
        const hc = inferHcp(seq.slice(0, i), seq[i], { self: know[me], partner: know[1 - me], gf }, shown, false);
        if (hc) shown = { ...(shown || {}), hcp: hc };
      }
      merge(know[me], shown);
      const passedResp = respPassed && i === 1 && isBid(seq[i]) && levelOf(seq[i]) <= 2; // パス済みの2のレベル以下の応答はフォーシングでない
      if (passedResp) know[1].hcp = [Math.min(know[1].hcp[0], 9.5), 11.49];
      if (r.force === 'GF' && !passedResp) gf = true;
      forcing = !!r.force && !passedResp;
      const sh = r.shows;
      if (sh && sh.agree && gf) {
        Object.assign(slam, { T: sh.agree, active: true, agreeIdx: i });
        if (sh.rk) slam.rk = { asker: me };
        if (sh.cueAny) slam.cueAny = me;
        if (sh.interest) slam.interest[me]++;
        if (sh.ctrl) { slam.ctrl[me].push(...sh.ctrl); if (!sh.cue) { slam.splShort = sh.ctrl[0]; slam.splBy = me; } } // cue＝A・Kのコントロール（ショートではない）
        // 示したやる気：3Mなど＝1、スラムトライのスプリンター・コントロール＝それまでに示したやる気+2
        if (sh.interest) slam.shown[me] = sh.ctrl ? slam.shown[me] + 2 : Math.max(slam.shown[me], 1);
      }
    }
    const meIdx = seq.length % 2;
    return { self: know[meIdx], partner: know[1 - meIdx], gf, forcing, slam };
  }

  function reachedGame(seq) {
    const lb = lastBid(seq);
    return lb && levelOf(lb) >= gameLevel(strainOf(lb));
  }

  // ------------------------------------------------------------------
  // スラムの仕組み
  //   FGでフィットが決まった後：切り札より下のゲーム未満のビッド（3Mなど）はスラムに興味あり、
  //   それ以降の切り札以外のスートのビッドはコントロール（A・K・ショート）を示す。
  //   やる気 = キーカード（4枚のAと切り札のK）の枚数 + 示した点数の下限からの余力2点ごとに1
  //   やる気1以上→1回、3以上→2回、5以上→コントロールのないスートが分かるまで何回でも
  //   全スートにコントロールがあり、2人のやる気の合計が6以上なら4NT（RKCB 1430）
  // ------------------------------------------------------------------
  function isMaj(s) { return s === 'H' || s === 'S'; }
  function gameCall(T) { return gameLevel(T) + T; }
  function keycards(h, T) { return SUITS.filter(s => h.hand[s].includes('A')).length + (h.hand[T].includes('K') ? 1 : 0); }
  // ------------------------------------------------------------------
  // RKCB（1430）の後の流れ：切り札のQ（0.5キーカード）とサイドのKを聞く
  //   返答への次のビッド（切り札のスートのビッドを除いて数える）：1つ上＝切り札のQアスク、2つ上＝サイドのKアスク
  //   返答で切り札のQの有無が分かっている（2枚Qなし・2枚Qあり）ときは、1つ上＝サイドのKアスク
  //   Qアスクへの答え：Qなし→いちばん低い代の切り札、Qあり→サイドのKのあるスートを安い方から（なければ6の代の切り札）
  //   Kアスクへの答え：切り札以外のKのあるスートを安い方から（なければいちばん低い代の切り札）
  //   どちらもコントロールの紹介ですでに示したスートのKは言わない
  //   足りないキーカード（切り札のQは0.5枚）：1.5枚以上→スラムに行かない、1枚・0.5枚→6の代、0→グランドスラムのトライ
  //   RKCBの後は、決めた切り札以外ではプレイしない
  // ------------------------------------------------------------------
  // 返答の意味（RKCBのビッドから1つ上〜4つ上）：[キーカードの候補, 切り札のQ（true/false/null＝不明）]
  function rkInfo(ask, resp) {
    const d = rankOf(resp) - rankOf(ask);
    return d === 1 ? { opts: [1, 4], q: null } : d === 2 ? { opts: [0, 3], q: null } : d === 3 ? { opts: [2], q: false } : d === 4 ? { opts: [2], q: true } : null;
  }
  // callより上で、切り札のスートを除いてn番目のビッド
  function rkStep(call, T, n) {
    for (let r = rankOf(call) + 1, i = 0; r < 35; r++) {
      if (STRAINS[r % 5] === T) continue;
      if (++i === n) return (Math.floor(r / 5) + 1) + STRAINS[r % 5];
    }
    return null;
  }
  // callより上で、いちばん低い代の切り札
  function rkLowT(call, T) { return (levelOf(call) + (STRAINS.indexOf(T) > STRAINS.indexOf(call[1]) ? 0 : 1)) + T; }
  // 返答が2通り（1・4枚、0・3枚）のとき：自分の枚数と合わせて3枚未満になるなら多い方
  //   （パートナーの点数の上限が多い方の最低限（k枚＝4k−1点）に届かなければ少ない方）
  function rkPartnerKeys(myK, opts, pMax = 40) {
    return opts.length > 1 && myK + opts[0] < 3 && myK + opts[1] <= 5 && pMax >= 4 * opts[1] - 1 ? opts[1] : opts[0];
  }
  // 聞いた側の状況：o = { T, ask（RKCBのビッド）, resp, pLen（パートナーが示した切り札の枚数）, total（合計点の目安） }
  function rkState(h, o) {
    const info = rkInfo(o.ask, o.resp), myK = keycards(h, o.T);
    const pK = rkPartnerKeys(myK, info.opts, o.pMax);
    const kMiss = Math.max(0, 5 - myK - pK);
    const fit10 = h.len[o.T] + o.pLen >= 10; // 10枚以上のフィットなら切り札のQはなくてもよい
    const q = h.hand[o.T].includes('Q') || fit10 || info.q === true ? true : info.q === false ? false : null;
    const qStep = info.q === null ? rkStep(o.resp, o.T, 1) : null;
    const kStep = rkStep(o.resp, o.T, info.q === null ? 2 : 1);
    const note = `自分${myK}枚＋パートナー${pK}枚＝キーカード${myK + pK}枚` + (q === true ? '・切り札のQあり' : q === false ? '・切り札のQなし' : '');
    return { info, myK, pK, kMiss, q, qStep, kStep, note, fit10 };
  }
  // 聞いた側の1回目（返答を聞いた後）
  function rkFirst(h, o) {
    const { T, resp } = o, s = rkState(h, o), six = '6' + T, seven = '7' + T;
    const P = why => ({ call: 'P', why });
    const stop = why => {
      if (resp[1] === T) return P(`${why}ので${callText(resp)}でパス`);
      const lo = rkLowT(resp, T);
      if (levelOf(lo) <= 5) return { call: lo, why: `${why}ので${callText(lo)}で止める` };
      return { call: six, why: `${why}が、5の代の${JA_SUIT[T]}で止められないので${callText(six)}` };
    };
    if (s.kMiss >= 2) return stop(`${s.note}で、キーカードが2枚以上足りない`);
    if (s.q !== null) {
      const miss = s.kMiss + (s.q ? 0 : 0.5);
      if (miss >= 1.5) return stop(`${s.note}で、キーカードが1.5枚足りない（切り札のQは0.5枚）`);
      if (miss > 0) return { call: six, why: `${s.note}で、足りないキーカードは${miss}枚（切り札のQは0.5枚）なので${callText(six)}` };
      if (s.kStep && rankOf(s.kStep) < rankOf(six))
        return { call: s.kStep, why: `${s.note}で、キーカードが全部そろっている。グランドスラムのトライ：${callText(s.kStep)}はサイドのKアスク` };
      return o.total >= 37 ? { call: seven, why: `${s.note}で、キーカードが全部そろい、合計点も十分（37点以上）なので${callText(seven)}` }
        : { call: six, why: `${s.note}で、キーカードは全部そろっているがKを聞く余地がないので${callText(six)}` };
    }
    // 切り札のQが分からない
    const noQ = rkLowT(s.qStep, T);
    if (s.kMiss === 1) {
      if (levelOf(noQ) >= 6) return { call: six, why: `${s.note}で、キーカードが1枚足りない。Qアスク（${callText(s.qStep)}）をするとQがないとき5の代を超えるので、パートナーにQがあると信じて${callText(six)}` };
      return { call: s.qStep, why: `${s.note}で、キーカードが1枚足りない。切り札のQがなければ1.5枚足りないので、${callText(s.qStep)}で切り札のQを聞く` };
    }
    if (rankOf(s.qStep) < rankOf(six))
      return { call: s.qStep, why: `${s.note}で、キーカード（Aと切り札のK）は全部そろっている。グランドスラムを考えて${callText(s.qStep)}で切り札のQを聞く` };
    return { call: six, why: `${s.note}で、キーカードはそろっているが切り札のQを聞く余地がないので${callText(six)}` };
  }
  // 聞かれた側：ask＝聞いた側のビッド、shown＝自分がコントロールの紹介で示したスート
  function rkAnswer(h, o, call, shown) {
    const { T, resp } = o, info = rkInfo(o.ask, resp), six = '6' + T, seven = '7' + T;
    const qStep = info.q === null ? rkStep(resp, T, 1) : null;
    const kStep = rkStep(resp, T, info.q === null ? 2 : 1);
    const kSuit = (lim) => {
      for (let r = rankOf(call) + 1; r < rankOf(lim); r++) {
        const s = STRAINS[r % 5];
        if (s === 'N' || s === T || shown.includes(s)) continue;
        if (h.hand[s].includes('K')) return (Math.floor(r / 5) + 1) + s;
      }
      return null;
    };
    const anyK = SUITS.some(s => s !== T && !shown.includes(s) && h.hand[s].includes('K'));
    const skip = shown.length ? `（コントロールの紹介で示した${shown.map(s => JA_SUIT[s]).join('・')}は除く）` : '';
    if (call === qStep) {
      const hasQ = h.hand[T].includes('Q') || h.len[T] + o.pLen >= 10;
      if (!hasQ) { const lo = rkLowT(call, T); return { call: lo, why: `${callText(call)}は切り札のQアスク。Qがないので、いちばん低い代の${callText(lo)}` }; }
      const qWhy = h.hand[T].includes('Q') ? 'Qがある' : '切り札が合わせて10枚以上ある（Qがあるのと同じ）';
      const k = kSuit(six);
      if (k) return { call: k, why: `${callText(call)}は切り札のQアスク。${qWhy}ので、Kのあるスートを安い方から：${callText(k)}${skip}` };
      return { call: six, why: `${callText(call)}は切り札のQアスク。${qWhy}が、${anyK ? '6の代の切り札より下で言えるKがない' : 'サイドのKがない'}ので${callText(six)}${skip}` };
    }
    if (call === kStep) {
      const k = kSuit(seven);
      if (k && rankOf(k) < rankOf(six)) return { call: k, why: `${callText(call)}はサイドのKアスク。Kのあるスートを安い方から：${callText(k)}${skip}` };
      if (anyK) return { call: seven, why: `${callText(call)}はサイドのKアスク（グランドスラムのトライ）。Kがあるが6の代の切り札より下で言えないので${callText(seven)}${skip}` };
      const lo = rkLowT(call, T);
      return { call: lo, why: `${callText(call)}はサイドのKアスク。Kがないので、いちばん低い代の${callText(lo)}${skip}` };
    }
    return { call: 'P', why: 'キーカードを聞いた側がコントラクトを決めたのでパス' };
  }
  // 聞いた側の2回目（Qアスク・Kアスクの答えを聞いた後）
  function rkPlace(h, o, ask, ans) {
    const { T } = o, s = rkState(h, o), six = '6' + T, seven = '7' + T;
    const P = why => ({ call: 'P', why });
    const to6 = why => ans === six ? P(`${why}ので${callText(six)}でパス`) : { call: six, why: `${why}ので${callText(six)}` };
    if (ans[1] === 'N' || rankOf(ans) >= rankOf(seven)) return P('パートナーがコントラクトを決めたのでパス');
    let q = s.q, shownK = null, noK = false;
    if (ask === s.qStep) {
      const lo = rkLowT(ask, T);
      if (ans === lo) q = levelOf(lo) >= 6 ? q : false;
      else { q = true; if (ans[1] === T) noK = true; else shownK = ans[1]; }
      if (q === false) {
        const miss = s.kMiss + 0.5;
        if (miss >= 1.5) return P(`${s.note.replace('・切り札のQなし', '')}で、パートナーに切り札のQもない（1.5枚足りない）ので${callText(ans)}でパス`);
        return to6(`${s.note}で、パートナーに切り札のQはないが足りないのは0.5枚だけな`);
      }
      if (s.kMiss > 0) return to6(`パートナーに切り札のQがあり、足りないキーカードは1枚だけな`);
    } else {
      if (ans[1] === T) noK = true; else shownK = ans[1];
    }
    if (q === null) return to6(`${s.note}な`);
    // キーカードと切り札のQが全部そろっている：グランドスラムを決める
    //   自分にKがなく2枚以上あるスートで、パートナーがKを持っていないと分かったら6の代
    const lim = shownK ? ans : ask === s.qStep ? six : seven; // 答えより安く言えたのに言わなかったスートのKはない
    const denied = SUITS.filter(x => x !== T && !(o.shown || []).includes(x) && rankOf(rkLowT(ask, x)) < rankOf(lim));
    const hole = SUITS.find(x => x !== T && h.len[x] >= 2 && !h.hand[x].includes('K') && denied.includes(x));
    if (hole) return to6(`キーカードと切り札のQは全部そろったが、${JA_SUIT[hole]}のKがない`);
    // パートナーがKを示しても、自分にAもKもない2枚以上のスート（Kがあるか分からない）が残っていれば37点以上
    const weak = SUITS.find(x => x !== T && x !== shownK && h.len[x] >= 2 && !/[AK]/.test(h.hand[x]));
    const need = shownK && !weak ? 35 : 37;
    if (o.total >= need) return { call: seven, why: `キーカードと切り札のQが全部そろい${shownK ? `、パートナーに${JA_SUIT[shownK]}のKもあり` : ''}、合計点も十分（${need}点以上）なので${callText(seven)}` };
    return to6(`キーカードと切り札のQは全部そろったが、合計点が足りない（${need}点未満）`);
  }
  // パートナーのスートのショートは加点しない
  function strengthFor(h, T, c) {
    let v = h.dp(T, c.partner[T][0]);
    const base = h.dpBonus(T, c.partner[T][0]) > 0;
    if (base) for (const s of SUITS) if (s !== T && c.partner[s][0] >= 3 && h.len[s] <= 1) {
      const t = h.dp(T, c.partner[T][0]) - h.adj; // ショートの点の目安を戻す
      v -= h.len[s] === 0 ? Math.min(t, 3) : Math.min(t, 1);
    }
    // パートナーがショート（1枚以下）を示したスートのK・Q・Jは無駄になりやすいので数えない（Aは数える）
    for (const s of SUITS) if (s !== T && c.partner[s][1] <= 1) for (const card of h.hand[s]) v -= ({ K: 3, Q: 2, J: 1 }[card] || 0);
    return v;
  }
  // スラムに有効な点数：次の点数は数えない
  //   パートナーのスートでない：シングルトンのK、2枚以下のスートのQ、A・K・Qと一緒でない単独のJ
  //   パートナーが1枚以下と示したスート：K・Q・Jすべて
  function slamUsefulHcp(h, c) {
    let t = 0;
    for (const s of SUITS) {
      const x = h.hand[s], n = x.length;
      const pSuit = c && c.partner && c.partner[s][0] >= 3;
      const pShort = c && c.partner && c.partner[s][1] <= 1;
      for (const card of x) {
        const v = HCP[card] || 0;
        if (!v) continue;
        if (pShort && card !== 'A') continue;
        if (!pSuit) {
          if (card === 'K' && n === 1) continue;
          if (card === 'Q' && n <= 2) continue;
          if (card === 'J' && !/[AKQ]/.test(x)) continue;
        }
        t += v;
      }
    }
    return t;
  }
  function motivation(h, T, c) {
    const diff = strengthFor(h, T, c) - c.self.hcp[0];
    const spare = Math.max(0, Math.floor(diff / 2));
    // パートナーのショートに点が無駄になって、示した下限より弱くなったら（2点ごとに）やる気を減らす
    const short = Math.max(0, Math.floor(-diff / 2));
    const m = Math.max(0, keycards(h, T) + spare - short);
    return slamUsefulHcp(h, c) < 11 ? Math.max(0, m - 1) : m; // 有効な点数が11点未満ならやる気-1
  }
  // パートナーの推定点数の中央と合わせて31点以上ならスラムの可能性あり
  // スラムの可能性：パートナーの強い方（下限＋6点まで）を想定して、合計32点以上になりうるか
  //   （下限11.5〜上限14点という想定はインビテーションの判断だけに使う）
  function slamPossible(h, c) {
    const p = c.partner.hcp;
    return h.adj + Math.min(p[1], p[0] + 6) >= 32;
  }
  // FGでフィットを示す：やる気があれば安く（3Mなど）、なければゲーム
  function agreeCall(h, c, T) {
    const g = gameCall(T), ch = cheapest(T, c.seq);
    if (ch && rankOf(ch) < rankOf(g) && motivation(h, T, c) >= 1) return ch;
    return legal(g, c.seq) ? g : ch;
  }
  // GFの局面でのNT：2NT＝12〜14（18点以上も2NTから4NT）、ジャンプの3NT＝15〜17
  function gfNT(h, seq) {
    if (!legal('2N', seq)) return '3N';
    return h.rawHcp >= 15 && h.rawHcp < 18 ? '3N' : '2N';
  }
  function hasControl(h, s, c) {
    if (h.hand[s].includes('A') || h.hand[s].includes('K')) return true;
    return h.len[s] <= 1 && !(c && c.partner && c.partner[s][0] >= 3); // パートナーのスートのショートはコントロールにしない
  }
  function freshSlam() {
    return { T: null, active: false, interest: [0, 0], shown: [0, 0], ctrl: [[], []], deny: [[], []], rk: null, ntSign: false, agreeIdx: -1, splShort: null, cueAny: -1, quant: -1, serious: null };
  }
  // シリアス3NT（メジャー限定）：スラムに興味ありの3M（まだコントロールの紹介がない）に対して、3M＋1のビッド
  //   （♠が切り札なら3NT、♥が切り札なら3♠）＝15点以上のハンドでスラムに強い興味。パートナーにコントロールの紹介を強制する
  function seriousCall(st, before) {
    const T = st.T;
    if (!isMaj(T) || st.contested || st.serious || st.rk || st.ntSign || st.ctrl[0].length || st.ctrl[1].length) return null;
    if (before[before.length - 1] !== '3' + T) return null;
    return T === 'S' ? '3N' : '3S';
  }
  // コントロールの紹介のビッドが示すスート（シリアスの後、♥が切り札なら3NT＝♠のコントロール）
  const cueSuit = (st, call, afterSerious) => call === '3N' && afterSerious && st.T === 'H' ? 'S' : (isBid(call) && call[1] !== 'N' && call[1] !== st.T ? call[1] : null);
  // フィットが決まった後のビッドの意味を記録する
  function slamInterpret(st, before, call, me) {
    if (call === 'P') return;
    const T = st.T, G = gameCall(T);
    if (st.rk && st.rk.asker !== me && !st.rk.resp) { st.rk.resp = call; st.rk.log = []; return; }
    if (st.rk && st.rk.resp) { st.rk.log.push(call); return; }
    if (call === '4N') { st.rk = { asker: me }; return; }
    const sc = seriousCall(st, before);
    if (sc && call === sc) { st.serious = { by: me, done: false }; st.interest[me]++; st.shown[me] = Math.max(st.shown[me], 1); return; }
    // シリアスへの答え（強制）：一番安いコントロールの紹介。ゲームの切り札＝ゲームより下にコントロールがない
    if (st.serious && !st.serious.done && st.serious.by !== me) {
      st.serious.done = true;
      const lb = lastBid(before), s0 = rankOf(call) < rankOf(G) ? cueSuit(st, call, true) : null;
      if (s0) {
        for (let r = lb ? rankOf(lb) + 1 : 0; r < rankOf(call); r++) {
          const x = cueSuit(st, (Math.floor(r / 5) + 1) + STRAINS[r % 5], true);
          if (x && !st.ctrl[me].includes(x) && !st.deny[me].includes(x)) st.deny[me].push(x);
        }
        st.ctrl[me].push(s0);
        return;
      }
      if (call === G) { for (const x of SUITS) if (x !== T && !st.ctrl[me].includes(x) && !st.deny[me].includes(x)) st.deny[me].push(x); return; }
    }
    if (sc && call === '3N' && T === 'H') { st.interest[me]++; st.shown[me] += 2; st.ctrl[me].push('S'); return; } // ♥のときの3NT＝♠のコントロール（3♠はシリアス）
    if (call[1] === 'N') { st.ntSign = true; return; }
    if (call[1] === T) { if (rankOf(call) < rankOf(G)) { st.interest[me]++; st.shown[me] = Math.max(st.shown[me], 1); } return; }
    if (rankOf(call) < rankOf(G)) {
      st.interest[me]++;
      st.shown[me] += 2; // コントロール紹介1回あたり、それまでより2多いやる気を示す
      const lb = lastBid(before);
      for (let r = lb ? rankOf(lb) + 1 : 0; r < rankOf(call); r++) {
        const c2 = (Math.floor(r / 5) + 1) + STRAINS[r % 5];
        if (sc && c2 === sc) continue; // シリアス（3♠）を飛ばしても♠のコントロールの否定ではない（♥のときは3NTが♠のコントロール）
        const s = cueSuit(st, c2, !!sc);
        if (s && !st.ctrl[me].includes(s) && !st.deny[me].includes(s)) st.deny[me].push(s);
      }
      if (!st.ctrl[me].includes(call[1])) st.ctrl[me].push(call[1]);
    }
  }
  function slamDecide(h, seq, c) {
    const st = c.slam, me = seq.length % 2, pa = 1 - me, T = st.T, G = gameCall(T);
    const lb = lastBid(seq);
    const P = why => ({ call: 'P', why });
    if (st.ntSign) return P('NTに決まったのでパス');
    if (st.rk) {
      if (st.rk.asker === pa && !st.rk.resp) {
        const k = keycards(h, T), q = h.hand[T].includes('Q');
        // ボイドがあるとき：キーカードが偶数（2・4枚）→ 5NT、奇数（1・3枚）→ 6のレベルでボイドのスート
        //   （ボイドのスートが切り札より上なら6の切り札）
        const voidS = SUITS.find(s => s !== T && h.len[s] === 0);
        if (voidS && (k === 2 || k === 4))
          return { call: '5N', why: `RKCB（1430）への答え：キーカードが${k}枚（偶数）で、ボイドがあるので5NT` };
        if (voidS && (k === 1 || k === 3)) {
          const v6 = rankOf('6' + voidS) < rankOf('6' + T) ? '6' + voidS : '6' + T;
          return { call: v6, why: `RKCB（1430）への答え：キーカードが${k}枚（奇数）で、${JA_SUIT[voidS]}がボイドなので${callText(v6)}` };
        }
        const call = (k === 1 || k === 4) ? '5C' : (k === 0 || k === 3) ? '5D' : k === 2 ? (q ? '5S' : '5H') : '5C';
        return { call, why: `RKCB（1430）への答え：キーカード（4枚のAと${JA_SUIT[T]}のK）が${k}枚${k === 2 ? (q ? '・切り札のQあり' : '・切り札のQなし') : ''}なので${callText(call)}` };
      }
      if (st.rk.resp) {
        const resp = st.rk.resp, log = st.rk.log;
        const total = strengthFor(h, T, c) + c.partner.hcp[0];
        const o = { T, ask: '4N', resp, pLen: c.partner[T][0], pMax: c.partner.hcp[1], total, shown: st.ctrl[pa] };
        const voidResp = resp === '5N' || resp[0] === '6';
        if (!voidResp && !(isBid(resp) && rkInfo('4N', resp))) return lb && levelOf(lb) >= 6 ? P('スラムに決まったのでパス') : P('RKCBの後の流れが分からないのでパス');
        if (st.rk.asker === me && log.length === 0 && !voidResp) return rkFirst(h, o);
        if (st.rk.asker === pa && log.length === 1 && !voidResp) return rkAnswer(h, o, log[0], st.ctrl[me]);
        if (st.rk.asker === me && log.length === 2 && !voidResp && log[0][1] !== T) return rkPlace(h, o, log[0], log[1]);
        if (st.rk.asker === me && log.length === 0) {
          // ボイドを示す返答の後
          const myK = keycards(h, T), opts = resp === '5N' ? [2, 4] : [1, 3];
          const pK = rkPartnerKeys(myK, opts, c.partner.hcp[1]), missing = 5 - myK - pK;
          const five = '5' + T, six = '6' + T, seven = '7' + T;
          const note = `自分${myK}枚＋パートナー${pK}枚＝キーカード${myK + pK}枚（パートナーはボイドあり）`;
          if (lb === six && missing > 0) return P(`${note}。パートナーの答えが${callText(six)}なのでパス`);
          if (missing >= 2) {
            if (legal(five, seq)) return { call: five, why: `${note}で2枚以上足りないので${callText(five)}で止める` };
            return { call: six, why: `${note}。5の代で止められないので${callText(six)}` };
          }
          const qKnown = h.hand[T].includes('Q') || h.len[T] + c.partner[T][0] >= 10;
          if (missing === 0 && qKnown && total >= 37)
            return { call: seven, why: `${note}で全部そろい、切り札のQもあり、合計点も十分（37点以上）なのでグランドスラム` };
          if (lb === six) return P(`${note}。パートナーの答えが${callText(six)}なのでパス`);
          return { call: six, why: `${note}${missing ? 'で足りないのは1枚だけ' : 'で全部そろっている（グランドスラムは確実ではない）'}なのでスモールスラム` };
        }
      }
      return P('キーカードを聞いた側がコントラクトを決めたのでパス');
    }
    if (lb && levelOf(lb) >= 6) return P('スラムに決まったのでパス');
    // 自分がスラムトライ（ショート・コントロール）をした後、パートナーがゲームで止めたら従う（合計33点以上確実なら3回目以降の見直しで続ける）
    if (seq[seq.length - 1] === G && st.interest[me] > 0) return P(`スラムトライに対してパートナーが${callText(G)}で止めたのでパス`);
    // パートナーのシリアス（15点以上でスラムに強い興味）への答え：一番安いコントロールを紹介する（強制）。なければゲーム
    if (st.serious && st.serious.by === pa && !st.serious.done) {
      for (let r = lb ? rankOf(lb) + 1 : 0; r < rankOf(G); r++) {
        const call = (Math.floor(r / 5) + 1) + STRAINS[r % 5], s = cueSuit(st, call, true);
        if (s && hasControl(h, s, c)) return { call, why: `パートナーのシリアス${callText(seq[seq.length - 1])}（15点以上でスラムに強い興味）に対して、一番安いコントロールの紹介（強制）：${callText(call)}＝${JA_SUIT[s]}のコントロール（A・K・ショートのどれか）` };
      }
      if (legal(G, seq)) return { call: G, why: `パートナーのシリアス${callText(seq[seq.length - 1])}に対して、ゲームより下で示せるコントロールがないので${callText(G)}` };
    }
    // マイナーのスプリンターに対して、ショートのスートに点が多いなら3NT
    if (!isMaj(T) && st.splShort && seq.length === st.agreeIdx + 1 && h.sHcp[st.splShort] >= 3 && h.stopper(st.splShort) && legal('3N', seq))
      return { call: '3N', why: `パートナーのショートの${JA_SUIT[st.splShort]}に点がある（無駄になりやすい）のでノートランプを選ぶ` };
    const mot = motivation(h, T, c);
    // パートナーのやる気：これまでのビッドで示した分（3Mなど＝1、コントロール1回ごとに+2）
    const pMot = st.shown[pa];
    const side = SUITS.filter(s => s !== T);
    const covered = side.every(s => hasControl(h, s, c) || st.ctrl[pa].includes(s));
    const hole = side.find(s => !hasControl(h, s, c) && st.deny[pa].includes(s));
    const motTxt = `自分のやる気${mot}・パートナーのやる気${pMot}以上`;
    // 合わせて32点以上が確実（自分の点＋パートナーの下限）でコントロールがそろっていれば、コントロールの紹介をせずすぐ4NT
    const sure = strengthFor(h, T, c) + c.partner.hcp[0];
    //   （2/1のレスポンダー側だけ。オープナーはレスポンダーの強さが分からないのでコントロールの紹介を続ける）
    //   （オープナーが7枚以上の切り札を自分で決めた（ジャンプの3M）ときは、切り札の枚数を知っているオープナーにRKCBを任せる）
    if (covered && !st.rk && sure >= 32 && me === 1 && c.partner[T][0] < 7 && legal('4N', seq))
      return { call: '4N', why: `切り札が決まり、合わせて32点以上（自分${fmt(strengthFor(h, T, c))}点＋パートナーの下限${fmt(c.partner.hcp[0])}点）が確実でコントロールもそろっているので、すぐ4NT（RKCB）` };
    if (covered && mot + pMot >= 6) {
      if (legal('4N', seq)) return { call: '4N', why: `全スートにコントロールがあり、2人のやる気の合計が7以上（${motTxt}）なので4NT（RKCB：キーカードを聞く）` };
      const six = '6' + T;
      if (legal(six, seq)) return { call: six, why: `全スートにコントロールがあり、やる気も十分（${motTxt}）だが4NTが使えないので${callText(six)}` };
    }
    const signoff = why => legal(G, seq) ? { call: G, why } : P(why.replace(/ので[^、]*で止める$/, 'のでパス（すでにゲーム以上）'));
    if (hole) return signoff(`${JA_SUIT[hole]}に2人ともコントロールがないと分かったので${callText(G)}で止める`);
    // パートナーが強いスートで切り札を決めた（ジャンプの4m）ときは、最初はコントロールがあればやる気に依らず紹介する
    const cueAll = st.cueAny === pa && st.shown[me] === 0;
    if (cueAll) for (let r = lb ? rankOf(lb) + 1 : 0; r < rankOf(G); r++) {
      const s = STRAINS[r % 5], call = (Math.floor(r / 5) + 1) + s;
      if (s === 'N' || s === T) continue;
      if (hasControl(h, s, c)) return { call, why: `パートナーは強いスートで${JA_SUIT[T]}を切り札に決めたスラムトライ。コントロールがあるので${callText(call)}：${JA_SUIT[s]}のコントロール（A・K・ショートのどれか）を示す` };
    }
    if (mot === 0) return signoff(`スラムへのやる気がない（${motTxt}）ので${callText(G)}で止める`);
    // シリアス3NT（♥なら3♠）：パートナーのスラムに興味ありの3Mに、15点以上でスラムを見る手
    const sc = seriousCall(st, seq);
    if (sc && h.rawHcp >= 15 && legal(sc, seq))
      return { call: sc, serious: true, why: `パートナーのスラムに興味ありの${callText(seq[seq.length - 1])}に、15点以上（${h.rawHcp}点）でスラムに強い興味があるので${callText(sc)}（シリアス${T === 'S' ? '3NT' : '3♠'}：コントロールの紹介を求める）（${motTxt}）` };
    const ch = cheapest(T, seq);
    if (isMaj(T) && st.interest[0] + st.interest[1] === 0 && ch && rankOf(ch) < rankOf(G))
      return { call: ch, why: `スラムに興味がある（${motTxt}）ので${callText(ch)}（フィットを確かめてスラムに興味を示す）` };
    // コントロール紹介は、自分がそれまでに示したやる気より2多いやる気が必要
    const need = st.shown[me] + 2;
    if (mot < need) return signoff(`コントロールを示すにはやる気${need}以上が必要（すでにやる気${st.shown[me]}以上を示している。${motTxt}）なので${callText(G)}で止める`);
    for (let r = lb ? rankOf(lb) + 1 : 0; r < rankOf(G); r++) {
      const call = (Math.floor(r / 5) + 1) + STRAINS[r % 5], s = cueSuit(st, call, !!sc);
      if (!s || st.ctrl[me].includes(s) || call === sc) continue;
      if (hasControl(h, s, c)) return { call, why: `スラムに興味がある（${motTxt}）ので${callText(call)}：${JA_SUIT[s]}のコントロール（A・K・ショートのどれか）を示す` };
    }
    return signoff(`ゲームより下でコントロールを示せるビッドがないので${callText(G)}で止める`);
  }

  // ------------------------------------------------------------------
  // 汎用判断（ルール表にない流れ）
  // ------------------------------------------------------------------
  // マイナーで5mを積極的に選べる尖った形：自分の5-5・6-4以上、10枚以上のフィット、パートナーが示したショート・2スーター
  const UNSTOP_MAX = 1;
  function shapelyFit(h, p, fit) {
    const ls = SUITS.map(x => h.len[x]).sort((a, b) => b - a);
    const ps = SUITS.map(x => p[x][0]).sort((a, b) => b - a);
    // 自分のシングルトンだけでは尖った形にしない（ストッパーさえあれば3NTの方が良いことが多い）
    return ls[0] + ls[1] >= 10 || fit.tot >= 10 || SUITS.some(x => p[x][1] <= 1) || ps[0] + ps[1] >= 10;
  }
  function fallback(h, seq, ctx) {
    const p = ctx.partner, self = ctx.self;
    // オープンしたパートナーの下限が11.5なら上限は14点と考える（強ければオープナーが招待する）
    const pMin = p.hcp[0], pMax = Math.min(p.hcp[1], p.hcp[0] + 10, pMin === 11.5 ? 14.99 : 99);
    let myPts = h.adj;
    for (const s of ['S', 'H']) if (p[s][0] >= 4 && h.len[s] >= 3 && h.len[s] + p[s][0] >= 8) myPts = Math.max(myPts, h.dp(s, p[s][0]));
    const totMin = myPts + pMin, totMax = myPts + pMax, totMid = (totMin + totMax) / 2;
    const lb = lastBid(seq);
    const mustBid = ctx.forcing || (ctx.gf && !reachedGame(seq));
    const notes = [`パートナーは${fmt(pMin)}〜${fmt(p.hcp[1])}点と推定${pMax < p.hcp[1] ? `（強ければパートナーがもう一度ビッドするので${fmt(pMax)}点までとして計算）` : ''}、合計${fmt(totMin)}〜${fmt(totMax)}点`];

    // フィット（自分の枚数 + パートナーの最低枚数 ≥ 8）
    let fit = null;
    for (const s of ['S', 'H', 'D', 'C']) {
      const tot = h.len[s] + p[s][0];
      if (tot >= 8 && (!fit || (tot > fit.tot && !(fit.s === 'H' || fit.s === 'S')))) fit = { s, tot };
    }
    if (fit) notes.push(`${JA_SUIT[fit.s]}で合計${fit.tot}枚以上のフィット`);
    const pick = (cands, why) => {
      for (const c of cands) if (legal(c, seq)) return { call: c, why: why + '（' + notes.join('、') + '）' };
      return null;
    };
    const major = fit && (fit.s === 'H' || fit.s === 'S');
    const stoppersOk = SUITS.every(s => h.stopper(s) || p[s][0] >= 4 || h.len[s] >= 4 || p.stop.includes(s));

    // パートナーの2/1のマイナーに3枚のサポート：まだ示していなければ3の代までで示す（伝えていない情報）
    if (ctx.gf && !major && lb && seq.length >= 4 && seq.length % 2 === 0 && /^1[HSD]$/.test(seq[0]) && /^2[CD]$/.test(seq[1])) {
      const X = seq[1][1], ch = cheapest(X, seq);
      const shown = seq.some((x, i) => i % 2 === 0 && i > 0 && isBid(x) && x[1] === X);
      if (!shown && h.len[X] === 3 && ch && levelOf(ch) <= 3) return { call: ch, why: `パートナーの${JA_SUIT[X]}に3枚のサポートがあるので${callText(ch)}（まだ伝えていないフィットを示す）（${notes.join('、')}）` };
    }
    // GFでパートナーが3NT（フィットなし）：ゲームフォーシングの手は特に情報がなければ13〜15点と見積もり、
    //   合わせて33点以上が確実なら6NT、33点に届く可能性があれば4NT（6NTへの招待）
    if (ctx.gf && seq[seq.length - 1] === '3N' && !fit && legal('4N', seq)) {
      const lo = p.hcp[0], hi = p.hcp[1] >= 30 ? lo + 2 : Math.min(p.hcp[1], lo + 4);
      if (h.rawHcp + lo >= 33 && legal('6N', seq)) return { call: '6N', why: `パートナーの3NTに、合わせて33点以上（自分${h.rawHcp}点＋パートナー${fmt(lo)}点以上）が確実なので6NT` };
      if (h.rawHcp + hi >= 33) return { call: '4N', why: `パートナーの3NTに、合わせて33点に届く可能性（自分${h.rawHcp}点＋パートナー${fmt(lo)}〜${fmt(hi)}点）があるので4NT（6NTへの招待）` };
    }
    // パートナーの定量的な4NT（フィットが見つかっていない4NT＝6NTへの招待）：示した範囲の上半分なら6NT
    if (seq.length >= 2 && seq[seq.length - 1] === '4N' && ctx.slam.quant === 1 - seq.length % 2 && legal('6N', seq)) {
      // 範囲の上限は実際的に下限＋6点まで（オープナーの11.5〜21点なら11.5〜17.5点）。長いスートの点も数える（補正込みの点数）
      const lo = self.hcp[0], hi = self.hcp[1] >= 30 ? lo + 2 : Math.min(self.hcp[1], lo + 6);
      if (h.adj >= (lo + hi) / 2) return { call: '6N', why: `パートナーの4NT（6NTへの招待）に、示した範囲（${fmt(lo)}〜${fmt(hi)}点）の上の方（${fmt(h.adj)}点）なので6NT` };
      return { call: 'P', why: `パートナーの4NT（6NTへの招待）に、示した範囲の下の方なのでパス` };
    }
    // 伝えていない枚数を伝える：自分が示したスートに、示した枚数より多い枚数（6枚以上、または2つ目のスートの5枚目）があり、
    //   まだフィットが見つかっていなければ、ゲームより下でもう一度そのスートをビッドする（ビッドしない＝エキストラな枚数がない）
    if ((ctx.gf || ctx.forcing) && !fit && lb && rankOf(lb) < rankOf('3N')) {
      const myBid = SUITS.filter(s => seq.some((x, i) => i % 2 === seq.length % 2 && isBid(x) && x[1] === s));
      const extra = myBid.filter(s => self[s][0] < h.len[s] && (h.len[s] >= 6 || (h.len[s] >= 5 && self[s][0] <= 4)))
        .sort((a, b) => (isMaj(b) - isMaj(a)) || h.len[b] - h.len[a]);
      for (const s of extra) {
        const ch = cheapest(s, seq);
        if (ch && rankOf(ch) < rankOf(gameCall(s)) && rankOf(ch) <= rankOf('3N'))
          return { call: ch, why: `${JA_SUIT[s]}が${h.len[s]}枚あり、まだ${self[s][0]}枚までしか伝えていないので${callText(ch)}（エキストラな枚数を伝える）（${notes.join('、')}）` };
      }
    }
    // ストッパー（Mのフィットがないと分かったGF）：
    //   3スートが出ている → 4つ目のスートのストッパーがあればNT、なければそのスート（ストッパーアスキング）
    //   2スートが出ている → アンビッドスートの両方が止まればNT、でなければ内容の良い方（ストッパーショーイング）
    if (ctx.gf && !major && totMin < 33 && lb && rankOf(lb) < rankOf('3N')) {
      const bidS = new Set(seq.filter(c => isBid(c) && c[1] !== 'N').map(c => c[1]));
      const unbid = SUITS.filter(s => !bidS.has(s));
      const stopped = s => h.stopper(s) || p.stop.includes(s);
      const nt = gfNT(h, seq);
      if (unbid.length === 1) {
        const W = unbid[0];
        if (stopped(W)) return { call: nt, why: `${JA_SUIT[W]}（4つ目のスート）のストッパーが${h.stopper(W) ? 'ある' : 'パートナーにある'}のでNT（${notes.join('、')}）` };
        const w = cheapest(W, seq);
        if (rankOf(w) < rankOf('3N')) return { call: w, why: `${JA_SUIT[W]}（4つ目のスート）のストッパーがないので${callText(w)}（ストッパーアスキング）` };
      } else if (unbid.length === 2) {
        if (unbid.every(stopped)) return { call: nt, why: `アンビッドスート（${unbid.map(s => JA_SUIT[s]).join('・')}）が両方止まっているのでNT` };
        const cand = unbid.filter(s => !p.stop.includes(s)).sort((a, b) => (h.stopper(b) - h.stopper(a)) || (h.sHcp[b] - h.sHcp[a]))
          .map(s => cheapest(s, seq)).filter(c => c && rankOf(c) < rankOf('3N'));
        if (cand.length) return { call: cand[0], why: `アンビッドスートのうち内容の良い${JA_SUIT[cand[0][1]]}をビッド（ストッパーショーイング）` };
      }
    }
    // GFで2NT（18点以上を含む）と言った後、パートナーが3NTなら、18点以上は4NT（6NTへの招待）
    if (ctx.gf && !major && lb === '3N' && seq.length >= 3 && seq[seq.length - 2] === '2N' && h.adj >= 18)
      return { call: '4N', why: '18点以上なので、2NTの後に4NTで6NTへ招待（GFで2NT＝12〜14、3NT＝15〜17、18以上は2NTから4NT）' };
    // スラム
    if (totMin >= 33) {
      const r = fit ? pick(['6' + fit.s], 'スラムの点数があるのでフィットのスートでスラム') : pick(['6N'], 'スラムの点数があるので6NT');
      if (r) return r;
    }
    // ゲームに到達している（スラムの点数はない）：パス。パートナーがゲームに決めたなら、それを尊重する
    if (reachedGame(seq) && !mustBid) {
      let li = seq.length - 1; while (li >= 0 && !isBid(seq[li])) li--;
      const byPard = li >= 0 && (seq.length - 1 - li) % 2 === 0;
      return { call: 'P', why: (byPard ? `パートナーが${callText(seq[li])}でゲームに決めたのでパス` : 'すでにゲームに到達しているのでパス') + '（' + notes.join('、') + '）' };
    }
    // ゲーム
    if (totMin >= 25 || ctx.gf) {
      let r = null;
      if (major) r = pick(['4' + fit.s], 'メジャーのフィットがありゲームの点数があるので4メジャー');
      // マイナーのフィット：5mはふつう「3NTを超えてスラムトライをして、強さやコントロールが足りないと分かったとき」に仕方なくプレイするコントラクト。
      //   スラムの可能性があればまず4mでスラムトライ（だめならパートナーが5mで止める）
      if (!r && fit && !major && ctx.gf && slamPossible(h, ctx) && motivation(h, fit.s, ctx) >= 1 && (!h.balanced || totMin >= 31) && legal('4' + fit.s, seq) && !seq.includes('3N'))
        r = pick(['4' + fit.s], `マイナーのフィットがありスラムの可能性があるので、3NTを超えて4${SYM[fit.s]}でスラムトライ（強さやコントロールが足りなければ5${SYM[fit.s]}で止まる）`);
      if (!r && (stoppersOk || !fit)) r = pick(['3N'], 'ゲームの点数があるので3NT');
      //   積極的に5mを選ぶのは尖った形（5-5・6-4・10枚以上のフィット・パートナーのショート）のときだけ。それ以外は基本3NT
      if (!r && fit && !major && !shapelyFit(h, p, fit) && (p.bal ||
          SUITS.filter(x => !(h.stopper(x) || p[x][0] >= 4 || h.len[x] >= 4 || p.stop.includes(x))).length <= UNSTOP_MAX))
        r = pick(['3N'], 'マイナーのフィットはあるが、5-5・6-4・10枚フィットのような尖った形ではないので5マイナーより3NT');
      if (!r && fit) r = pick(['5' + fit.s], 'マイナーのフィットがありゲームの点数があるので5マイナー');
      if (!r) r = pick(['3N', '4H', '4S', '5C', '5D'], 'ゲームを目指す');
      if (r) return r;
      return { call: 'P', why: 'これ以上のビッドが見つからないのでパス（' + notes.join('、') + '）' };
    }
    // 招待の範囲
    if (totMax >= 25 && !reachedGame(seq)) {
      let r = null;
      if (fit && lb) {
        const inv = isMaj(fit.s) ? (gameLevel(fit.s) - 1) + fit.s : '3' + fit.s; // マイナーは3の代で招待（4mは3NTを越える）
        // マイナーの4の代は3NTを越えるので招待に使わない：3mが使えなければ、真ん中の点数で3NT・5mかパスを決める
        if (!isMaj(fit.s) && !legal('3' + fit.s, seq)) {
          if (totMid >= 25 && stoppersOk) r = pick(['3N'], 'マイナーの招待は3の代まで（4の代は3NTを越える）。合計の真ん中が25点以上で敵のスートも止まっているので3NT');
          else if (totMid >= 27) r = pick(['5' + fit.s], 'マイナーの招待は3の代まで（4の代は3NTを越える）。合計の真ん中が27点以上なので5マイナー');
          else return { call: 'P', why: 'マイナーの4の代は3NTを越えるので招待に使わない。ゲームには足りないのでパス（' + notes.join('、') + '）' };
        } else r = pick([inv], 'ゲームの可能性があるのでフィットのスートで招待');
        // メジャーの招待（3M）がもう使えない（パートナーが招待した後など）：合計の真ん中でゲームかパスを決める
        if (!r && isMaj(fit.s)) {
          if (totMid >= 25) r = pick([gameCall(fit.s)], `招待（${callText(inv)}）はもう使えず、合計の真ん中が${fmt(totMid)}点（25点以上）なのでゲーム`);
          else if (!mustBid) return { call: 'P', why: `招待（${callText(inv)}）はもう使えず、合計の真ん中が${fmt(totMid)}点（25点未満）なのでパス（${notes.join('、')}）` };
        }
      }
      if (!r && !fit) {
        r = pick(['2N'], 'ゲームの可能性があるので2NTで招待');
        // 2NTがもう使えない（パートナーが招待した後など）：合計の真ん中が25点以上なら3NT
        if (!r && totMid >= 25) r = pick(['3N'], `2NTの招待はもう使えず、合計の真ん中が${fmt(totMid)}点（25点以上）なので3NT`);
      }
      if (r) return r;
    }
    // パートスコア
    // プリファレンス：パートナーの最後のスートより前のスートの方が長ければ、同じレベルで戻す
    if (!mustBid && lb && lb[1] !== 'N' && seq.length >= 3) {
      const pSuits = seq.filter((c, i) => (seq.length - 1 - i) % 2 === 0 && isBid(c) && c[1] !== 'N').map(c => c[1]);
      const first = pSuits[0];
      // パートナーは1つ目のスートを2つ目以上の枚数持っている（先に言ったので）。同じ枚数なら1つ目に戻す方がフィットが長い
      const back = first && cheapest(first, seq), lbS = lb[1], mine2 = h.len[lbS];
      if (first && first !== lbS && back && mine2 <= 3) {
        const same = levelOf(back) === levelOf(lb);
        if (same && h.len[first] >= 2 && h.len[first] >= mine2)
          return { call: back, why: `ゲームの可能性が低い。パートナーは1つ目の${JA_SUIT[first]}を${JA_SUIT[lbS]}以上の枚数持っているので、${h.len[first] > mine2 ? '長い方の' : '同じ枚数でも'}${JA_SUIT[first]}に戻す（プリファレンス）（${notes.join('、')}）` };
        // 1の代の3つ目のスート（1♣-1♥-1♠など）の後：1つ目のマイナーに3枚以上で2つ目より長ければ2の代で戻す
        if (!same && levelOf(lb) === 1 && levelOf(back) === 2 && !isMaj(first) && h.len[first] >= 3 && h.len[first] > mine2)
          return { call: back, why: `ゲームの可能性が低い。パートナーの${JA_SUIT[lbS]}は${mine2}枚だけで、1つ目の${JA_SUIT[first]}（3つ目のスートを言ったアンバランスハンドなので長い）に${h.len[first]}枚あるので${callText(back)}に戻す（${notes.join('、')}）` };
      }
    }
    if (!mustBid) return { call: 'P', why: 'ゲームの可能性が低いのでパス（' + notes.join('、') + '）' };
    // フォーシングなので何か言う：一番安く自然なビッド
    const cands = [];
    if (lb && lb[1] !== 'N' && h.len[lb[1]] >= 3) cands.push(cheapest(lb[1], seq));
    const ls = h.longest();
    cands.push(cheapest(ls, seq));
    cands.push(cheapest('N', seq));
    for (const s of ['C', 'D', 'H', 'S']) if (h.len[s] >= 4) cands.push(cheapest(s, seq));
    const r = pick(cands.filter(Boolean), 'フォーシングなので、一番自然で安いビッド');
    return r || { call: 'P', why: '言える自然なビッドがないのでパス' };
  }
  function cheapest(strain, seq) {
    for (let lv = 1; lv <= 7; lv++) { const c = lv + strain; if (legal(c, seq)) return c; }
    return null;
  }

  // ------------------------------------------------------------------
  // あなたの回答例を参照する
  // examples: [{seqKey, hcp, len:{S,H,D,C}, call, id, reason}]
  // ------------------------------------------------------------------
  function seqKeyOf(seq, passedBeforeMe) {
    return (passedBeforeMe ? 'p:' : '') + (seq.length ? seq.join('-') : '(open)');
  }
  function distance(h, ex) {
    // メジャーの枚数（4枚・5枚など）が違う手は、ビッドの意味が変わるので参考にしない
    if (h.len.S !== ex.len.S || h.len.H !== ex.len.H) return Infinity;
    let d = Math.abs(h.rawHcp - ex.hcp);
    for (const s of SUITS) d += 0.75 * Math.abs(h.len[s] - ex.len[s]);
    return d;
  }
  const NEAR = 1.5; // これ以下の「近さ」ならあなたの例を優先

  function nearestExample(h, key, examples, seq) {
    let best = null;
    for (const ex of examples || []) {
      if (ex.seqKey !== key) continue;
      if (!legal(ex.call, seq)) continue;
      const d = distance(h, ex);
      if (!best || d < best.d || (d === best.d && (ex.created || '') > (best.ex.created || ''))) best = { ex, d };
    }
    return best;
  }

  // ------------------------------------------------------------------
  // メイン：次のビッドを選ぶ
  //   hand     : {S,H,D,C}
  //   auction  : ディーラーからの全コール
  //   dealer   : 'N'|'E'|'S'|'W'
  //   examples : あなたの回答例（省略可）
  // 戻り値 {call, why, source:'rule'|'fallback'|'example', ruleId, ruleCall, ruleWhy, example}
  // ------------------------------------------------------------------
  // 3回目以降のビッドの見直し（一般原則）：
  //   自分の点数＋パートナーの下限でゲームが確定しているのにゲーム未満で止まろうとしたら、ゲームへ
  //   合計33点以上でスラムがほぼ確定なのに、ゲームで止まろうとしたら（パートナーがゲームで止めても）、RKCB（4NT）か6へ
  function guard(h, seq, ctx, res) {
    if (seq.length < 4) return null;
    const lb = lastBid(seq);
    if (!lb || levelOf(lb) >= 6) return null;
    // ウォルシュ・リレー（2NT-3♦-3♥-3♠-3NT）の後は、スラムトライとサインオフの約束どおりに進める
    if (seq.some((x, i) => x === '2N' && seq[i + 1] === '3D' && seq[i + 2] === '3H' && seq[i + 3] === '3S' && seq[i + 4] === '3N')) return null;
    const st = ctx.slam, p = ctx.partner;
    if (st.rk || st.ntSign || res.serious) return null;
    if (/(^| )1N 2C 2[HS] 4D/.test(seq.join(' '))) return null; // 1NT-2♣-2M-4♦（RKCB）の後はQアスク・Kアスクの約束どおりに進める
    // フィット：自分の枚数＋パートナーが示した枚数で8枚以上（パートナーが今ビッドしたスートに自分が6枚以上も）
    let fit = st.active ? st.T : null;
    if (!fit) for (const s of ['S', 'H', 'D', 'C']) {
      const ok = h.len[s] + p[s][0] >= 8 || (lb[1] === s && h.len[s] >= 6);
      if (ok && (!fit || (isMaj(s) && !isMaj(fit)))) fit = s;
    }
    const pMin = p.hcp[0];
    // フィットの強さ：ダミーポイント（パートナーのスートのショートは加点しない）
    // 自分がショートを示した後にパートナーがゲームで止めたら、ショートの点は数えない（パートナーの点が無駄になっている）
    const declined = st.active && st.splBy === seq.length % 2 && seq[seq.length - 1] === gameCall(st.T);
    const myFit = fit && !declined ? Math.max(h.adj, strengthFor(h, fit, ctx)) : h.adj;
    const totFit = myFit + pMin, totNT = h.adj + pMin;
    const call = res.call;
    // 止まろうとしている：パス、または切り札（フィット）のゲーム〜5の代・3NT・5m
    const stops = call === 'P' || (isBid(call) && levelOf(call) < 6 && call !== '4N' && levelOf(call) >= gameLevel(strainOf(call)) && (call[1] === fit || call[1] === 'N' || !st.active));
    const txt = (t, m) => `自分${fmt(m)}点＋パートナーの下限${fmt(pMin)}点＝${fmt(t)}点`;
    // スラム（合計33点以上）
    if (stops) {
      if (fit && totFit >= 33) {
        // ルール表で4NTが別の意味（クオンティタティブなど）になる流れでは、4NTを使わずスラムに直接
        let q = null; try { q = interpret(seq, '4N', { self: ctx.self, partner: ctx.partner, gf: ctx.gf }); } catch (e) { q = null; }
        // パートナーにもフィットが分かっている（示した枚数で8枚以上）ときだけ4NTはRKCB。分かっていなければ4NTは定量的になる
        const known = ctx.self[fit][0] + p[fit][0] >= 8;
        const rk = legal('4N', seq) && (st.active || known) && !(q && q.rule && !st.active);
        if (rk) return { call: '4N', why: `${txt(totFit, myFit)}でスラムがほぼ確定なので、${JA_SUIT[fit]}を切り札に4NT（RKCB）` };
        // マイナーでも、スラムの仕組みで切り札が決まっていれば（NTに変えずに）6m
        if ((isMaj(fit) || st.active) && legal('6' + fit, seq)) return { call: '6' + fit, why: `${txt(totFit, myFit)}でスラムがほぼ確定なので6${SYM[fit]}` };
      }
      if (totNT >= 33 && (!fit || !isMaj(fit)) && legal('6N', seq)) return { call: '6N', why: `${txt(totNT, h.adj)}でスラムがほぼ確定なので6NT` };
      // 2/1 GF（1M-2X・1♦-2♣）でフィットがなく3NTにしようとしたが、18点以上（GFの2NT・3NTより強い）：定量的な4NT（6NTへの招待）
      if (call === '3N' && !fit && !st.active && ctx.gf && (tw1(seq) || (seq[0] === '1D' && seq[1] === '2C')) && totNT < 33 && SUITS.every(s => h.len[s] >= 2 || (p[s][0] >= 5 && /^[AKQ]$/.test(h.hand[s]))) && h.rawHcp >= 18 && legal('4N', seq)) {
        let q = null; try { q = interpret(seq, '4N', { self: ctx.self, partner: ctx.partner, gf: ctx.gf }); } catch (e) { q = null; }
        if (!(q && q.rule)) return { call: '4N', why: `フィットがなく、18点以上（${h.rawHcp}点。${txt(totNT, h.adj)}）なので3NTではなく4NT（定量的：6NTへの招待）` };
      }
    }
    // ゲーム：メジャーのフィット25点以上→4M、NT（ダミーポイントなし）25点以上→3NT、マイナーのフィット28点以上→5m
    if (call === 'P' && levelOf(lb) < gameLevel(strainOf(lb))) {
      if (fit && isMaj(fit) && totFit >= 25 && legal('4' + fit, seq)) return { call: '4' + fit, why: `${txt(totFit, myFit)}でゲームが確定しているので4${SYM[fit]}` };
      if (totNT >= 25 && legal('3N', seq)) return { call: '3N', why: `${txt(totNT, h.adj)}でゲームが確定しているので3NT` };
      if (fit && !isMaj(fit) && totFit >= 28 && legal('5' + fit, seq)) return { call: '5' + fit, why: `${txt(totFit, myFit)}でゲームが確定しているので5${SYM[fit]}` };
    }
    return null;
  }

  let COMP_OPP = null; // buildContext中の解釈で使う（敵のオーバーコール）
  let CONTESTED = false; // buildContext中の解釈で使う（敵がパス以外のコールをした）
  function chooseCall(hand, auction, dealer, examples, shift = 0) {
    const h = evaluate(hand);
    if (shift) { h.adj += shift; h.hcp += shift; h.adjNoLen += shift; h.rawHcp += shift; }
    const { seq, seqSeats, passedSeats } = analyze(auction, dealer);
    const d = SEATS.indexOf(dealer);
    const mySeat = SEATS[(d + auction.length) % 4];
    if (mySeat === 'E' || mySeat === 'W') return { call: 'P', why: '相手はパス（今は競り合いなし）', source: 'rule' };
    // パートナーのバランシングのスートのオーバーコール（敵の1の代のオープン → P → P → パートナーのノンジャンプのスート）の後：
    //   直接のオーバーコール（1♦-(1♠)-P-?）と同じ仕組みで、アドバンサーは借りたKの分3点を引き、バランシングした人は3点を足して考える
    //   （1♦-P-P-1♠-P-? は 1♦-1♠-P-? と同じに扱う。一度パスしていても、敵のオープンの直後のパスは手を制限しない）
    if (!shift) {
      const b0 = auction.findIndex(c => c !== 'P'), sAt = i => SEATS[(d + i) % 4], oppAt = i => sAt(i) === 'E' || sAt(i) === 'W';
      const z = auction[b0 + 3];
      if (b0 >= 0 && oppAt(b0) && /^1[CDHS]$/.test(auction[b0]) && auction[b0 + 1] === 'P' && auction[b0 + 2] === 'P'
        && isBid(z || '') && z[1] !== 'N' && z === cheapest(z[1], [auction[b0]]) && auction.length >= b0 + 5) {
        const bal = sAt(b0 + 3), meBal = bal === mySeat;
        const hypo = [auction[b0], z, ...auction.slice(b0 + 4)];
        const d2 = SEATS[(SEATS.indexOf(bal) + 3) % 4];
        const r = chooseCall(hand, hypo, d2, examples, meBal ? 3 : -3);
        return { ...r, why: r.why + (meBal ? '（バランシングのオーバーコールなので、借りたKの分3点を足して直接のオーバーコールと同じに考える）' : '（パートナーのバランシングのオーバーコールなので、借りたKの分3点を引いて直接のオーバーコールへの応答と同じに考える）') };
      }
    }
    // 相手のビッドがあるとき：今は「敵のオープンの直後の介入（オーバーコール）」だけに対応
    let compOpp = null; // 敵のオーバーコールの後（3番手・オープナーのリビッド）
    let compX = null;   // 敵のテイクアウトダブルの後
    let compLate = null; // 自分たちのオープンの後、2回目以降に敵が割り込んだ
    const mineSideAt = i => SEATS[(d + i) % 4] === 'N' || SEATS[(d + i) % 4] === 'S';
    // 敵のスート＝そのスートを最初にビッドしたのが敵のもの
    const oppSuitsOf = () => { const f = {}; auction.forEach((c, i) => { for (const t of shownSuits(auction, dealer, i)) if (!(t in f)) f[t] = mineSideAt(i) ? 'us' : 'them'; }); return SUITS.filter(s => f[s] === 'them'); };
    let ntOC = 0; // 1NTオーバーコールの後：1NTオープンの仕組みを、点数を1点ずらして使う
    {
      const oppIdx = auction.findIndex((c, i) => c !== 'P' && (SEATS[(d + i) % 4] === 'E' || SEATS[(d + i) % 4] === 'W'));
      // 敵の1のレベルのオープン → すぐに自分たちの1NT → その後は敵がずっとパス
      const isOC = oppIdx >= 0 && /^1[CDHS]$/.test(auction[oppIdx]) && auction[oppIdx + 1] === '1N'
        && auction.slice(0, oppIdx).every(c => c === 'P')
        && auction.every((c, i) => i <= oppIdx + 1 || c === 'P' || SEATS[(d + i) % 4] === 'N' || SEATS[(d + i) % 4] === 'S');
      if (isOC && auction.length > oppIdx + 2) ntOC = SEATS[(d + oppIdx + 1) % 4] === mySeat ? -1 : 1;
      // バランシングの1NT（12〜14点）：1NTオープンの仕組みを3点ずらして使う
      const isBalNT = oppIdx >= 0 && /^1[CDHS]$/.test(auction[oppIdx]) && auction[oppIdx + 1] === 'P' && auction[oppIdx + 2] === 'P' && auction[oppIdx + 3] === '1N'
        && auction.slice(0, oppIdx).every(c => c === 'P')
        && auction.every((c, i) => i <= oppIdx + 3 || c === 'P' || SEATS[(d + i) % 4] === 'N' || SEATS[(d + i) % 4] === 'S');
      if (isBalNT && auction.length > oppIdx + 4) ntOC = SEATS[(d + oppIdx + 3) % 4] === mySeat ? 3 : -3;
      // 自分たちの1の代のスートのオープン → 敵のナチュラルなオーバーコール（スート） → その後は敵がずっとパス
      const ourIdx = auction.findIndex((c, i) => c !== 'P' && (SEATS[(d + i) % 4] === 'N' || SEATS[(d + i) % 4] === 'S'));
      // パートナーのオーバーコールに敵がパス：オーバーコールを「オープン」、敵のオープンを「介入」とみなして3番手の仕組みを使う
      //   （1♠-(2♦)-P-? は 1♦-(1♠)-? と、1♦-(1♠)-P-? は 1♠-(2♦)-? と同じ考え方）
      if (ourIdx >= 0 && oppIdx >= 0 && ourIdx === oppIdx + 1 && /^1[CDHS]$/.test(auction[oppIdx]) && isBid(auction[ourIdx]) && auction[ourIdx][1] !== 'N'
        && auction.slice(0, oppIdx).every(c => c === 'P') && auction[ourIdx + 1] === 'P' && auction.length >= ourIdx + 2
        && auction.every((c, i) => i === oppIdx || c === 'P' || SEATS[(d + i) % 4] === 'N' || SEATS[(d + i) % 4] === 'S'))
        compOpp = { s: auction[oppIdx][1], call: auction[oppIdx], noX: true, oc: true };
      else if (ourIdx >= 0 && oppIdx === ourIdx + 1 && /^1[CDHS]$/.test(auction[ourIdx]) && isBid(auction[oppIdx]) && auction[oppIdx][1] !== 'N'
        && auction.every((c, i) => i === oppIdx || c === 'P' || SEATS[(d + i) % 4] === 'N' || SEATS[(d + i) % 4] === 'S'))
        compOpp = { s: auction[oppIdx][1], call: auction[oppIdx] };
      // 自分たちの1の代のスートのオープン → 敵の1NTオーバーコール：10点以上はダブル（ペナルティ）、2の代のニュースートはto play
      if (ourIdx >= 0 && oppIdx === ourIdx + 1 && /^1[CDHS]$/.test(auction[ourIdx]) && auction[oppIdx] === '1N'
        && auction.every((c, i) => i === oppIdx || c === 'P' || SEATS[(d + i) % 4] === 'N' || SEATS[(d + i) % 4] === 'S')) {
        const X = auction[ourIdx][1], hh = evaluate(hand), v = hh.adj, k = auction.length - ourIdx;
        const okA = c => legalInAuction(c, auction, dealer);
        const cheapOf = s => { for (let lv = 1; lv <= 7; lv++) if (okA(lv + s)) return lv + s; return null; };
        if (k === 2) {
          if (v >= 10 && okA('X')) return { call: 'X', why: `敵の1NTオーバーコールに、10点以上（${fmt(v)}点）なのでダブル（ペナルティ）`, source: 'rule', ruleId: 'vs1N' };
          const L = SUITS.filter(s => s !== X && hh.len[s] >= 5).sort((a, b) => hh.len[b] - hh.len[a])[0];
          if (L && levelOf(cheapOf(L)) === 2 && okA(cheapOf(L))) return { call: cheapOf(L), why: `敵の1NTオーバーコールの後の2の代のニュースートはto play：${JA_SUIT[L]}${hh.len[L]}枚`, source: 'rule', ruleId: 'vs1N' };
          if (hh.len[X] >= (isMaj(X) ? 3 : 5) && v >= 5 && okA('2' + X)) return { call: '2' + X, why: `パートナーの${JA_SUIT[X]}にサポートがあるので2${SYM[X]}（to play）`, source: 'rule', ruleId: 'vs1N' };
          return { call: 'P', why: '敵の1NTオーバーコール：10点未満でto playのスートもないのでパス', source: 'rule', ruleId: 'vs1N' };
        }
        if (k === 4 && auction[ourIdx + 2] !== 'P') return { call: 'P', why: auction[ourIdx + 2] === 'X' ? 'パートナーのペナルティ・ダブルなのでパス' : 'パートナーのビッドはto playなのでパス', source: 'rule', ruleId: 'vs1N' };
      }
      // バランシング：敵の1の代のオープン → P → P → 自分（4番手）
      {
        const i0 = auction.findIndex(c => c !== 'P');
        const seatAt = i => SEATS[(d + i) % 4], ew = i => seatAt(i) === 'E' || seatAt(i) === 'W';
        const okA = c => legalInAuction(c, auction, dealer);
        const cheapOf = s => { for (let lv = 1; lv <= 7; lv++) if (okA(lv + s)) return lv + s; return null; };
        if (i0 >= 0 && ew(i0) && /^1[CDHS]$/.test(auction[i0]) && auction[i0 + 1] === 'P' && auction[i0 + 2] === 'P' && auction.length === i0 + 3) {
          let x = null;
          try { x = BAL.afterOpen(hand, auction[i0][1], okA, cheapOf); } catch (e) { x = null; }
          if (x && okA(x.call)) return { call: x.call, why: x.why, source: 'rule', ruleId: 'bal' };
        }
        // バランシングのダブルへの応答：パートナーは借りたKの分（3点）を引いて、テイクアウトダブルへの応答と同じに
        if (i0 >= 0 && ew(i0) && /^1[CDHS]$/.test(auction[i0]) && auction[i0 + 1] === 'P' && auction[i0 + 2] === 'P' && auction[i0 + 3] === 'X' && auction[i0 + 4] === 'P' && auction.length === i0 + 5) {
          const hh = evaluate(hand); hh.adj -= 3; hh.hcp -= 3; hh.adjNoLen -= 3;
          let x = null;
          try { x = TOX.advance(hh, auction[i0][1], okA, cheapOf); } catch (e) { x = null; }
          if (x && okA(x.call)) return { call: x.call, why: x.why + '（バランシングのダブルなので、借りたKの分3点を引いて考える）', source: 'rule', ruleId: 'bal' };
        }
      }
      // テイクアウトダブルへの応答：敵の1の代のオープン → パートナーのX → 敵のパス → 自分（その後も敵がパスしている間の流れ）
      {
        const i0 = auction.findIndex(c => c !== 'P');
        const seatAt = i => SEATS[(d + i) % 4], ew = i => seatAt(i) === 'E' || seatAt(i) === 'W';
        const bidX = i0 >= 0 && isBid(auction[i0 + 2] || '');  // ビッド-ダブル-ビッド
        if (i0 >= 0 && ew(i0) && /^1[CDHS]$/.test(auction[i0]) && auction[i0 + 1] === 'X' && auction.length >= i0 + 3
          && auction.every((c, i) => i <= i0 + 1 || (bidX && i === i0 + 2) || !ew(i) || c === 'P')) {
          const Y = auction[i0][1], k = auction.length - i0; // 3＝4番手の1回目、5＝ダブルした側の2回目…
          const okA = c => legalInAuction(c, auction, dealer);
          const cheapOf = s => { for (let lv = 1; lv <= 7; lv++) if (okA(lv + s)) return lv + s; return null; };
          const hh = evaluate(hand), cueC = (c) => isBid(c) && c[1] === Y;
          let x = null;
          try {
            if (k === 3) x = bidX ? TOX.advanceAfterBid(hh, Y, auction[i0 + 2], okA, cheapOf) : TOX.advance(hh, Y, okA, cheapOf);
            else if (k === 5 && cueC(auction[i0 + 3])) x = TOX.doublerAfterCue(hh, Y, okA, cheapOf);
            else if (k === 5 && bidX) {
              // 1♠-(X)-2♠-(P)-P：ダブルした側がもう一度ダブルするのは16点くらいから
              const R = auction[i0 + 2];
              if (auction[i0 + 3] === 'P' && auction[i0 + 4] === 'P' && levelOf(R) <= 2 && hh.adj >= 16 && okA('X'))
                x = { call: 'X', why: `パス-パスで回ってきた。もう一度ダブルするのは16点くらいから（${fmt(hh.adj)}点）なのでダブル` };
              else x = { call: 'P', why: 'もう一度ダブルする強さ（16点くらい）がないのでパス' };
            }
            else if (k === 5) {
              // パートナーの応答が何段ジャンプしたか（ダブルの直後の一番安いビッドとの差）
              const adv = auction[i0 + 3], pre = auction.slice(0, i0 + 3);
              let jumpN = 0;
              if (isBid(adv)) { for (let lv = 1; lv <= 7; lv++) if (legalInAuction(lv + adv[1], pre, dealer)) { jumpN = levelOf(adv) - lv; break; } }
              x = TOX.doublerRebid(hh, Y, adv, jumpN, okA, cheapOf);
            }
            else if (k === 7 && cueC(auction[i0 + 3])) x = TOX.advancerAfterReply(hh, Y, auction[i0 + 5], okA, cheapOf);
            else if (k === 7 && cueC(auction[i0 + 5]) && !cueC(auction[i0 + 3])) {
              // ダブルした人のキュービッド（強い手、フォーシング）：4枚のメジャー → ストッパーがあればNT → 自分のスートをもう一度
              const M = ['H', 'S'].filter(s => s !== Y && hh.len[s] >= 4 && auction[i0 + 3][1] !== s).sort((a, b) => hh.len[b] - hh.len[a])[0];
              const own = isBid(auction[i0 + 3]) ? auction[i0 + 3][1] : null;
              if (M && okA(cheapOf(M))) x = { call: cheapOf(M), why: `パートナーのキュービッド（強い手、フォーシング）に、${JA_SUIT[M]}4枚を示す` };
              else if (hh.stopper(Y) && cheapOf('N') && levelOf(cheapOf('N')) <= 3) x = { call: cheapOf('N'), why: `パートナーのキュービッドに、${JA_SUIT[Y]}のストッパーがあるのでNT` };
              else if (own && own !== 'N' && cheapOf(own)) x = { call: cheapOf(own), why: `パートナーのキュービッドに、${JA_SUIT[own]}をもう一度（パスはしない）` };
              else { const L2 = SUITS.filter(s => s !== Y).sort((a, b) => hh.len[b] - hh.len[a])[0]; x = { call: cheapOf(L2), why: `パートナーのキュービッドに、一番長い${JA_SUIT[L2]}（パスはしない）` }; }
            }
            else if (k === 9 && cueC(auction[i0 + 3]) && /^3[HS]$/.test(auction[i0 + 7])) x = TOX.doublerAfterInvite(hh, auction[i0 + 7][1]);
          } catch (e) { x = null; }
          if (x && okA(x.call)) return { call: x.call, why: x.why, source: 'rule', ruleId: 'tox' };
          // ここで決まらない流れは、下の競り合いの判断（LATE）に任せる
        }
      }
      // 自分たちの1NTオープンに敵が介入した後（レーベンソールなど）
      {
        const i0 = auction.findIndex(c => c !== 'P');
        const seatAt = i => SEATS[(d + i) % 4], ns = i => seatAt(i) === 'N' || seatAt(i) === 'S';
        if (i0 >= 0 && ns(i0) && auction[i0] === '1N' && isBid(auction[i0 + 1] || '')) {
          const okA = c => legalInAuction(c, auction, dealer);
          const cheapOf = s => { for (let lv = 1; lv <= 7; lv++) if (okA(lv + s)) return lv + s; return null; };
          let x = null;
          try { x = NTI.pick(evaluate(hand), auction.slice(i0 + 2), auction[i0 + 1], okA, cheapOf); } catch (e) { if (typeof process !== "undefined" && process.env.NTI_DEBUG) console.error(e); x = null; }
          if (x && x.call && (x.call === 'P' || okA(x.call))) return { call: x.call, why: x.why, source: 'rule', ruleId: 'nti' };
        }
      }
      // 敵の1NTオープン（マルチランディー）・4Mのオープン（4NT＝テイクアウト）：敵がその後パスしている間
      {
        const i0 = auction.findIndex(c => c !== 'P');
        const seatAt = i => SEATS[(d + i) % 4], ew = i => seatAt(i) === 'E' || seatAt(i) === 'W';
        if (i0 >= 0 && ew(i0) && /^(1N|4H|4S)$/.test(auction[i0])) {
          const A = auction.slice(i0 + 1);
          // 1NTの側のダブルの直後のアドバンサーの最初のコールも、マルチランディーの答えを使う（2NTの後は必ずマイナーを選ぶ、など）
          const oppOk = A.every((c, j) => j % 2 === 0 || c === 'P' || (auction[i0] === '1N' && j === 1 && c === 'X' && A.length === 2 && A[0] !== 'P'));
          const ours = A.filter((c, j) => j % 2 === 0);
          const f = ours.findIndex(c => c !== 'P');
          const okA = c => legalInAuction(c, auction, dealer);
          const cheapOf = s => { for (let lv2 = 1; lv2 <= 7; lv2++) if (okA(lv2 + s)) return lv2 + s; return null; };
          const hh = evaluate(hand);
          // まだ自分たちが動いていない：直後（ours が空）かバランシング（ours=[P] で敵がパス2回）
          const mySeat2 = seatAt(auction.length);
          const passedHand = auction.slice(0, i0).some((c, i) => seatAt(i) === mySeat2 && c === 'P');
          let x = null;
          if (oppOk) try {
            const after = f < 0 ? [] : ours.slice(f);
            if (auction[i0] === '1N') {
              if (f < 0 && ours.length <= 1) x = ML.direct(hh, okA, passedHand);
              else if (after.length === 1) {
                const pPassed = auction.slice(0, i0).some((c, i) => seatAt(i) !== mySeat2 && !ew(i) && c === 'P');
                x = after[0] === 'X' && pPassed ? ML.advancePassedX(hh, okA) : ML.advance(hh, after[0], okA);
              }
              else if (after.length === 2) x = ML.rebid(hh, after[0], after[1], okA, passedHand);
              else if (after.length === 3) x = ML.adv2(hh, after[0], after[1], after[2], okA);
            } else {
              const O = auction[i0][1];
              if (f < 0 && ours.length <= 1) x = FN.direct(hh, O, okA, ours.length === 1 ? 1.5 : 0);
              else if (after.length === 1 && after[0] === '4N') x = FN.answer(hh, O === 'H' ? ['C', 'D'] : ['C', 'D', 'H'], okA);
              else if (after.length === 1 && after[0] === 'X') {
                const L5 = SUITS.filter(s => s !== O && hh.len[s] >= 5).sort((a, b) => hh.len[b] - hh.len[a])[0];
                if (O === 'H' && L5 && hh.len.H <= 2) x = { call: cheapOf(L5), why: `パートナーのテイクアウト・ダブルに、${JA_SUIT[L5]}${hh.len[L5]}枚なので${callText(cheapOf(L5))}` };
                else x = { call: 'P', why: 'パートナーのダブルでパス' };
              } else if (after.length === 2 && after[0] === '4N') {
                const s2 = after[1][1], mine = SUITS.filter(s => s !== O && hh.len[s] >= 5);
                if (mine.includes(s2)) x = { call: 'P', why: 'パートナーが自分のスートを選んだのでパス' };
                else { const m = mine.find(s => rankOf(cheapOf(s) || '7N') < rankOf('6C')); if (m) x = { call: cheapOf(m), why: `自分のスートの${JA_SUIT[m]}に直す` }; }
              }
            }
          } catch (e) { x = null; }
          // 自分のマルチランディーの2♦（どちらかのメジャーの6枚）に敵がビッドし、パートナー・敵がパス：自分のメジャーを示す
          //   （パートナーのパスはどちらのメジャーか知らないまま。敵のスートが自分のメジャーならパス）
          if (!x && auction[i0] === '1N' && A.length === 4 && A[0] === '2D' && isBid(A[1]) && A[2] === 'P' && A[3] === 'P') {
            const M = hh.len.S >= 6 || hh.len.S >= hh.len.H ? 'S' : 'H', c = cheapOf(M);
            if (A[1][1] === M) x = { call: 'P', why: `マルチランディーの2♦で示した${JA_SUIT[M]}を敵がビッドしたのでパス` };
            else if (c && levelOf(c) <= 3) x = { call: c, why: `マルチランディーの2♦はどちらかのメジャーの6枚。パートナーは${JA_SUIT[M]}か分からずパスしたので、${JA_SUIT[M]}を示す（${callText(c)}）` };
          }
          if (x && okA(x.call)) return { call: x.call, why: x.why, source: 'rule', ruleId: auction[i0] === '1N' ? 'ml' : 'fn' };
        }
      }
      // 敵のウィーク2・3の代のプリエンプトへの対応（直後・バランシング・パートナーの行動の後）
      {
        const i0 = auction.findIndex(c => c !== 'P');
        const seatAt = i => SEATS[(d + i) % 4], ew = i => seatAt(i) === 'E' || seatAt(i) === 'W';
        if (i0 >= 0 && ew(i0) && /^(2[DHS]|3[CDHS])$/.test(auction[i0])) {
          const O = auction[i0][1], lv = Number(auction[i0][0]), k = auction.length - i0, A = auction.slice(i0 + 1);
          const okA = c => legalInAuction(c, auction, dealer);
          const cheapOf = s => { for (let lv2 = 1; lv2 <= 7; lv2++) if (okA(lv2 + s)) return lv2 + s; return null; };
          const hh = evaluate(hand);
          let x = null;
          try {
            if (k === 1) x = WK.direct(hh, O, lv, okA, cheapOf, 0);
            else if (k === 3 && A[0] === 'P' && A[1] === 'P') x = WK.direct(hh, O, lv, okA, cheapOf, 1.5);
            else if (k === 3 && A[0] !== 'P' && A[1] === 'P') x = WK.advance(hh, O, lv, A[0], okA, cheapOf);
            // バランシングのダブル・オーバーコールへの答え（(3X)-P-P-X-P-? など。ダブルはテイクアウト）
            else if (k === 5 && A[0] === 'P' && A[1] === 'P' && A[2] !== 'P' && A[3] === 'P') x = WK.advance(hh, O, lv, A[2], okA, cheapOf);
            else if (k === 5 && A[0] === 'X' && A[1] === 'P' && A[3] === 'P') x = WK.doublerRebid(hh, O, lv, A[2], okA, cheapOf);
            else if (k === 5 && isBid(A[0]) && A[1] === 'P' && A[3] === 'P') x = WK.overcallerRebid(hh, O, A[0], A[2], okA);
            else if (k === 7 && A[0] === 'X' && A[2] === '2N' && A[4] === '3C' && A[1] === 'P' && A[3] === 'P' && A[5] === 'P') x = WK.lebensohl2(hh, O, okA, cheapOf);
            else if (k === 9 && A[0] === 'X' && A[2] === '2N' && A[4] === '3C' && A.every((c, j) => j % 2 === 0 || c === 'P')) x = { call: 'P', why: 'レベンソール：パートナーの弱い手のスートでパス' };
          } catch (e) { x = null; }
          if (x && okA(x.call)) return { call: x.call, why: x.why, source: 'rule', ruleId: 'wk' };
        }
      }
      // 4番手：敵の1の代のオープン → パートナーのパス → 敵の応答 → 自分（その後のパートナーの答えも）
      {
        const i0 = auction.findIndex(c => c !== 'P');
        const seatAt = i => SEATS[(d + i) % 4], ew = i => seatAt(i) === 'E' || seatAt(i) === 'W';
        if (i0 >= 0 && ew(i0) && /^1[CDHS]$/.test(auction[i0]) && auction[i0 + 1] === 'P' && isBid(auction[i0 + 2] || '')) {
          const O = auction[i0][1], R = auction[i0 + 2], k = auction.length - i0, A = auction.slice(i0 + 1);
          const okA = c => legalInAuction(c, auction, dealer);
          const cheapOf = s => { for (let lv2 = 1; lv2 <= 7; lv2++) if (okA(lv2 + s)) return lv2 + s; return null; };
          let x = null;
          try {
            if (k === 3) x = FOURTH.pick(evaluate(hand), O, R, okA, cheapOf);
            else if (k === 5 && A[2] !== 'P' && A[3] === 'P') x = FOURTH.advance(evaluate(hand), O, R, A[2], okA, cheapOf);
          } catch (e) { x = null; }
          if (x && okA(x.call)) return { call: x.call, why: x.why, source: 'rule', ruleId: 'fourth' };
        }
      }
      // 4番手（アドバンサー）：敵の1の代のオープン → パートナーのスートのオーバーコール → 敵の応答（パス以外） → 自分
      {
        const i0 = auction.findIndex(c => c !== 'P');
        const seatAt = i => SEATS[(d + i) % 4], ew = i => seatAt(i) === 'E' || seatAt(i) === 'W';
        if (i0 >= 0 && ew(i0) && /^1[CDHS]$/.test(auction[i0]) && isBid(auction[i0 + 1] || '') && auction[i0 + 1][1] !== 'N'
          && auction[i0 + 2] && auction[i0 + 2] !== 'P' && auction.length === i0 + 3) {
          const info = { O: auction[i0][1], oc: auction[i0 + 1], Z: auction[i0 + 1][1], R: auction[i0 + 2] };
          const okA = c => legalInAuction(c, auction, dealer);
          const cheapOf = s => { for (let lv = 1; lv <= 7; lv++) if (okA(lv + s)) return lv + s; return null; };
          let x = null;
          try { x = ADV.pick(evaluate(hand), info, okA, cheapOf); } catch (e) { x = null; }
          if (x && okA(x.call)) return { call: x.call, why: x.why, source: 'rule', ruleId: 'adv' };
          // 決まらなければ、下の競り合いの判断（LATE）に任せる
        }
      }
      // 自分たちの1の代のスートのオープン → 敵のテイクアウトダブル → その後は敵がずっとパス
      if (ourIdx >= 0 && oppIdx === ourIdx + 1 && auction[oppIdx] === 'X' && /^1[CDHS]$/.test(auction[ourIdx])
        && auction.every((c, i) => i === ourIdx + 1 || c === 'P' || SEATS[(d + i) % 4] === 'N' || SEATS[(d + i) % 4] === 'S'))
        compX = { s: auction[ourIdx][1] };
      if (oppIdx >= 0 && !ntOC && !compOpp && !compX) {
        const ourBid = auction.some((c, i) => c !== 'P' && (SEATS[(d + i) % 4] === 'N' || SEATS[(d + i) % 4] === 'S'));
        const direct = !ourBid && oppIdx === auction.length - 1 && auction.slice(0, oppIdx).every(c => c === 'P');
        if (direct && api.overcall) {
          const r = api.overcall.decide(hand, auction[oppIdx]);
          return { call: r.call, why: r.why, source: 'rule', ruleId: 'overcall', overcall: r };
        }
        // パートナーのキュービッド（敵のスートのビッド）はフォーシング：パスしない
        {
          const n = auction.length;
          // パートナーの直前のビッド（その後に敵がパスかダブルしていてもよい）
          let pi = -1; if (n >= 2 && isBid(auction[n - 2]) && (auction[n - 1] === 'P' || auction[n - 1] === 'X')) pi = n - 2;
          else { for (let i = n - 1; i >= 0; i--) if (auction[i] !== 'P') { pi = i; break; } }
          const pc = pi >= 0 ? auction[pi] : null;
          const mineSide = i => SEATS[(d + i) % 4] === 'N' || SEATS[(d + i) % 4] === 'S';
          // 敵のスート＝そのスートを最初に（自然に）ビッドしたのが敵のもの
          const firstBy = {};
          auction.forEach((c, i) => { for (const t of shownSuits(auction, dealer, i)) if (!(t in firstBy)) firstBy[t] = mineSide(i) ? 'us' : 'them'; });
          const oppSuits = Object.keys(firstBy).filter(s => firstBy[s] === 'them');
          if (pi >= 0 && pi === n - 2 && mineSide(pi) && SEATS[(d + pi) % 4] !== mySeat && isBid(pc) && pc[1] !== 'N' && oppSuits.includes(pc[1]) && !naturalOppSuitBid(auction, pi)) {
            const okA = c => legalInAuction(c, auction, dealer);
            const cheapOf = s => { for (let lv = 1; lv <= 7; lv++) if (okA(lv + s)) return lv + s; return null; };
            const hh = evaluate(hand), Y = pc[1];
            const myBids = auction.filter((c, i) => isBid(c) && c[1] !== 'N' && SEATS[(d + i) % 4] === mySeat).map(c => c[1]);
            const pBids = auction.filter((c, i) => i !== pi && isBid(c) && c[1] !== 'N' && mineSide(i) && SEATS[(d + i) % 4] !== mySeat).map(c => c[1]);
            const Z = myBids.find(s => !oppSuits.includes(s));
            let x = null;
            // 自分のスートがあれば、強さに応じてそのスートで（パートナーのキュービッドはサポートのあるインビ以上）
            if (Z) {
              const g = gameCall(Z), strong = hh.adj >= 14;
              if (strong && okA(g)) x = { call: g, why: `パートナーのキュービッド（${callText(pc)}。サポートのあるインビ以上）に、余裕があるので${callText(g)}` };
              else if (h.stopper(Y) && hh.balanced && okA('3N') && strong) x = { call: '3N', why: `パートナーのキュービッドに、${JA_SUIT[Y]}のストッパーがあるので3NT` };
              else if (okA(cheapOf(Z))) x = { call: cheapOf(Z), why: `パートナーのキュービッド（フォーシング）に、最低限なので${callText(cheapOf(Z))}` };
            }
            // 4枚以上のメジャー → ストッパーがあればNT → パートナーのスートやほかのスート
            if (!x) { const M = ['H', 'S'].filter(s => !oppSuits.includes(s) && h.len[s] >= 4).sort((a, b) => h.len[b] - h.len[a] || (a === 'H' ? -1 : 1))[0]; if (M && okA(cheapOf(M))) x = { call: cheapOf(M), why: `パートナーのキュービッド（フォーシング）に、${JA_SUIT[M]}${h.len[M]}枚を示す` }; }
            if (!x && h.stopper(Y) && okA(cheapOf('N')) && levelOf(cheapOf('N')) <= 3) x = { call: cheapOf('N'), why: `パートナーのキュービッド（フォーシング）に、${JA_SUIT[Y]}のストッパーがあるのでNT` };
            if (!x) {
              const M = ['H', 'S'].filter(s => !oppSuits.includes(s) && h.len[s] >= 4).sort((a, b) => h.len[b] - h.len[a])[0];
              const P = pBids.find(s => !oppSuits.includes(s) && h.len[s] >= 3);
              const L = M || P || SUITS.filter(s => !oppSuits.includes(s)).sort((a, b) => h.len[b] - h.len[a])[0];
              if (L && okA(cheapOf(L))) x = { call: cheapOf(L), why: `パートナーのキュービッド（フォーシング）にパスはしない：${JA_SUIT[L]}を示す` };
            }
            if (x && okA(x.call)) return { call: x.call, why: x.why, source: 'rule', ruleId: 'cue-reply' };
          }
        }
        // オーバーコールした側の2回目（パートナーがビッドした後）：強い手（15点以上）だけ動く（私の判断）
        {
          const n = auction.length, mineSide = i => SEATS[(d + i) % 4] === 'N' || SEATS[(d + i) % 4] === 'S';
          const i0 = auction.findIndex(c => c !== 'P');
          const meFirst = auction.findIndex((c, i) => c !== 'P' && SEATS[(d + i) % 4] === mySeat);
          if (i0 >= 0 && !mineSide(i0) && meFirst === i0 + 1 && isBid(auction[meFirst]) && auction[meFirst][1] !== 'N' && n >= i0 + 5) {
            const Z = auction[meFirst][1], O = auction[i0][1], hh = evaluate(hand), v = hh.adj;
            const okA = c => legalInAuction(c, auction, dealer);
            const cheapOf = s => { for (let lv = 1; lv <= 7; lv++) if (okA(lv + s)) return lv + s; return null; };
            let pi = -1; for (let i = n - 1; i >= 0; i--) if (auction[i] !== 'P' && mineSide(i) && SEATS[(d + i) % 4] !== mySeat) { pi = i; break; }
            const pc = pi >= 0 ? auction[pi] : null;
            const ourLast = (() => { for (let i = n - 1; i >= 0; i--) if (isBid(auction[i])) return mineSide(i) ? i : -1; return -1; })();
            if (pc && isBid(pc) && pc[1] !== 'N' && pc[1] !== O && ourLast === pi && v >= 15 && levelOf(pc) < gameLevel(pc[1])) {
              const P2 = pc[1];
              let x = null;
              if (h.len[P2] >= 4) { const c = v >= 17 ? gameCall(P2) : cheapOf(P2); if (okA(c)) x = { call: c, why: `オーバーコールした手が強い（${fmt(v)}点）。パートナーの${JA_SUIT[P2]}にフィットしたので${callText(c)}` }; }
              if (!x && h.len[Z] >= 6) { const c = v >= 16 ? (cheapOf(Z) && (levelOf(cheapOf(Z)) + 1) <= 4 ? (levelOf(cheapOf(Z)) + 1) + Z : cheapOf(Z)) : cheapOf(Z); if (c && okA(c)) x = { call: c, why: `オーバーコールした手が強い（${fmt(v)}点）。${JA_SUIT[Z]}${h.len[Z]}枚なので${callText(c)}` }; }
              if (!x && O !== 'N' && h.stopper(O) && okA(cheapOf('N'))) x = { call: v >= 18 && okA('3N') ? '3N' : cheapOf('N'), why: `オーバーコールした手が強く、${JA_SUIT[O]}のストッパーがあるのでNT` };
              if (x) return { call: x.call, why: x.why, source: 'rule', ruleId: 'oc-rebid' };
            }
          }
        }
        // 2の代以下でパス-パスで流れてきた敵のコントラクトには積極的に競り合う（バランシング）
        {
          const n = auction.length;
          let li = -1; for (let i = n - 1; i >= 0; i--) if (auction[i] !== 'P') { li = i; break; }
          const lastBidC = li >= 0 ? auction[li] : null;
          const byOpp = li >= 0 && (SEATS[(d + li) % 4] === 'E' || SEATS[(d + li) % 4] === 'W');
          if (byOpp && isBid(lastBidC) && lastBidC[1] !== 'N' && levelOf(lastBidC) <= 2 && n - li === 3 && auction[n - 1] === 'P' && auction[n - 2] === 'P') {
            const okA = c => legalInAuction(c, auction, dealer);
            const cheapOf = s => { for (let lv = 1; lv <= 7; lv++) if (okA(lv + s)) return lv + s; return null; };
            const oursBid = auction.filter((c, i) => isBid(c) && (SEATS[(d + i) % 4] === 'N' || SEATS[(d + i) % 4] === 'S')).map(c => c[1]);
            let x = null;
            const oppShown = [...new Set(auction.flatMap((c, i) => (SEATS[(d + i) % 4] === 'E' || SEATS[(d + i) % 4] === 'W') ? shownSuits(auction, dealer, i) : []))];
            try { x = BAL.protect(hand, lastBidC[1], okA, cheapOf, oursBid, oppShown); } catch (e) { x = null; }
            if (x && okA(x.call)) return { call: x.call, why: x.why, source: 'rule', ruleId: 'bal' };
          }
          // パートナーのバランシングのダブル（2の代以下）への応答
          if (n >= 2 && auction[n - 1] === 'P' && auction[n - 2] === 'X' && (SEATS[(d + n - 2) % 4] === 'N' || SEATS[(d + n - 2) % 4] === 'S')) {
            let bi = -1; for (let i = n - 3; i >= 0; i--) if (isBid(auction[i])) { bi = i; break; }
            const b = bi >= 0 ? auction[bi] : null;
            if (b && b[1] !== 'N' && levelOf(b) <= 2 && (SEATS[(d + bi) % 4] === 'E' || SEATS[(d + bi) % 4] === 'W') && shownSuits(auction, dealer, bi).includes(b[1])) {
              const okA = c => legalInAuction(c, auction, dealer);
              const cheapOf = s => { for (let lv = 1; lv <= 7; lv++) if (okA(lv + s)) return lv + s; return null; };
              // 流れてきたコントラクトへのダブルは9〜11点くらい：ふつうのテイクアウトダブル（12点以上）より2点少ないとして考える
              //   敵のビッドの直後のダブル（パスした手が2回目以降に入ったときなど）はふつうのテイクアウトダブルなので引かない
              const directX = bi === n - 3;
              const hh = evaluate(hand); if (!directX) { hh.adj -= 2; hh.hcp -= 2; hh.adjNoLen -= 2; }
              // 敵が人工的なビッドで示したスート（マルチランディーの2♣の♥など）は、自分のスートとして選ばない
              const oppShown = auction.flatMap((c, i) => (SEATS[(d + i) % 4] === 'E' || SEATS[(d + i) % 4] === 'W') ? shownSuits(auction, dealer, i) : []).filter(t => t !== b[1]);
              //   ただし一度パスした手は、敵のスートでも6枚以上ならナチュラルに言える（強いキュービッドとは取られない）
              if (oppShown.length) { hh.len = { ...hh.len }; for (const t of oppShown) { const c2 = cheapOf(t); if (!(hh.len[t] >= 6 && c2 && naturalOppSuitBid(auction.concat(c2), n))) hh.len[t] = 0; } }
              // 自分がすでにビッドしている（オーバーコールなど）ときは、テイクアウト・ダブルへの応答ではない：
              //   敵のスートが4枚以上で点があればパス（ペナルティ）、アンビッドの4枚メジャーがあればノンジャンプ、なければ自分のスートを一番安く（ジャンプしない）
              const myBids = auction.filter((c, i) => isBid(c) && i % 4 === n % 4);
              if (myBids.length) {
                const h0 = evaluate(hand), Y = b[1], mine0 = myBids[0][1];
                if (levelOf(b) === 1) { const pp = penaltyPass(h0, Y, directX ? 12 : 8); if (pp) return { call: 'P', why: `パートナーの${directX ? '' : 'バランシングの'}ダブルに、${pp}なのでパス（ペナルティ）`, source: 'rule', ruleId: 'bal' }; }
                else if (h0.len[Y] >= 4 && h0.sHcp[Y] >= 4) return { call: 'P', why: `パートナーのバランシングのダブルに、${JA_SUIT[Y]}が${h0.len[Y]}枚で点もあるのでパス（ペナルティ）`, source: 'rule', ruleId: 'bal' };
                const Mj = ['S', 'H'].find(t => t !== Y && t !== mine0 && h0.len[t] >= 4 && cheapOf(t) && levelOf(cheapOf(t)) <= 3 && !oppShown.includes(t));
                if (Mj) return { call: cheapOf(Mj), why: `パートナーのバランシングのダブルに、${JA_SUIT[Mj]}4枚があるので${callText(cheapOf(Mj))}`, source: 'rule', ruleId: 'bal' };
                if (mine0 !== 'N' && cheapOf(mine0) && levelOf(cheapOf(mine0)) <= 3) return { call: cheapOf(mine0), why: `パートナーのバランシングのダブル（8点くらいから）に、すでに示した${JA_SUIT[mine0]}を一番安く${callText(cheapOf(mine0))}（ジャンプはしない）`, source: 'rule', ruleId: 'bal' };
                return { call: 'P', why: 'パートナーのバランシングのダブルに、ほかに言うことがないのでパス', source: 'rule', ruleId: 'bal' };
              }
              // パートナーがすでに5枚以上を約束したスート（オーバーコール・1♥/1♠のオープン）を持っていれば、2枚以上でそのスートを一番安く
              //   （台が低く、7枚以上のフィットが確定している。ほかのスートは枚数の保証がない）
              {
                const fi = auction.findIndex(c => c !== 'P');
                const pIdx = auction.findIndex((c, i) => isBid(c) && c[1] !== 'N' && (i - (n - 2)) % 4 === 0 && i < n - 2);
                const pc = pIdx >= 0 ? auction[pIdx] : null;
                const oppFirst = fi >= 0 && (SEATS[(d + fi) % 4] === 'E' || SEATS[(d + fi) % 4] === 'W');
                const five = pc && shownSuits(auction, dealer, pIdx).includes(pc[1]) && ((oppFirst && fi < pIdx) || (pIdx === fi && isMaj(pc[1]) && levelOf(pc) === 1));
                const h0 = evaluate(hand), Y = b[1];
                if (five && pc[1] !== Y) {
                  const Z = pc[1], cz = cheapOf(Z);
                  { const pp = h0.len[Z] <= 2 && penaltyPass(h0, Y, directX ? 12 : 8); if (pp) return { call: 'P', why: `パートナーのダブルに、${pp}なのでパス（ペナルティ）`, source: 'rule', ruleId: 'bal' }; }
                  if (h0.len[Z] >= 2 && cz && levelOf(cz) <= 3) return { call: cz, why: `パートナーのダブルに、パートナーが5枚以上を約束した${JA_SUIT[Z]}に${h0.len[Z]}枚（7枚以上のフィットが確定）なので一番安い${callText(cz)}（ほかのスートは枚数の保証がない）`, source: 'rule', ruleId: directX ? 'tox' : 'bal' };
                }
              }
              let x = null;
              try { x = TOX.advance(hh, b[1], okA, cheapOf); } catch (e) { x = null; }
              // バランシングのダブル（8〜9点くらいから）には、15点（HCP）なければゲームにしない
              const raw0 = evaluate(hand).rawHcp;
              if (!directX && x && isBid(x.call) && levelOf(x.call) >= gameLevel(x.call[1]) && raw0 < 15) {
                const s0 = x.call[1];
                const alt = s0 === 'N' ? (okA('2N') ? '2N' : null) : (cheapOf(s0) && levelOf(cheapOf(s0)) < gameLevel(s0) ? cheapOf(s0) : null);
                x = alt ? { call: alt, why: `バランシングのダブル（8〜9点くらいから）なので、15点ない（${raw0}点）手ではゲームにしないで${callText(alt)}` } : { call: 'P', why: `バランシングのダブル（8〜9点くらいから）なので、15点ない（${raw0}点）手ではゲームにしない` };
              }
              if (x && (x.call === 'P' || okA(x.call))) return { call: x.call, why: x.why + (directX ? '（パートナーのダブルは敵のビッドの直後なのでふつうのテイクアウト・ダブル）' : x.why.includes('バランシング') ? '' : '（パートナーのダブルは9〜11点くらいなので2点引いて考える）'), source: 'rule', ruleId: directX ? 'tox' : 'bal' };
            }
          }
        }
        // 自分のキュービッドにパートナーが答えた後：ゲームの強さ（13点以上）ならゲームへ（私の判断）
        {
          const n = auction.length, mineSide = i => SEATS[(d + i) % 4] === 'N' || SEATS[(d + i) % 4] === 'S';
          const firstBy = {};
          auction.forEach((c, i) => { for (const t of shownSuits(auction, dealer, i)) if (!(t in firstBy)) firstBy[t] = mineSide(i) ? 'us' : 'them'; });
          let me = -1; for (let i = n - 4; i >= 0; i -= 4) if (isBid(auction[i])) { me = i; break; }
          const pc = n >= 2 ? auction[n - 2] : null;
          if (me >= 0 && me === n - 4 && auction[me][1] !== 'N' && firstBy[auction[me][1]] === 'them' && isBid(pc) && levelOf(pc) < gameLevel(pc[1])) {
            const hh = evaluate(hand), okA = c => legalInAuction(c, auction, dealer);
            if (hh.adj >= 13) {
              const ps = pc[1];
              let x = null;
              if (ps !== 'N' && isMaj(ps) && hh.len[ps] >= 4 && okA('4' + ps)) x = { call: '4' + ps, why: `自分のキュービッドにパートナーが${JA_SUIT[ps]}を示し、フィットしてゲームの強さがあるので4${SYM[ps]}` };
              else if (hh.stopper(auction[me][1]) && okA('3N')) x = { call: '3N', why: 'ゲームの強さがあり、敵のスートのストッパーがあるので3NT' };
              else if (ps !== 'N' && hh.len[ps] >= 4 && okA(gameCall(ps))) x = { call: gameCall(ps), why: `パートナーの${JA_SUIT[ps]}にフィットしてゲームの強さがあるのでゲーム` };
              if (x) return { call: x.call, why: x.why, source: 'rule', ruleId: 'cue-follow' };
            }
          }
        }
        // 自分たちがオープンした後に敵が割り込んだ（オープン-(P)-応答-(介入) など）：下の compLate でフリーランのルールを使う
        const fi = auction.findIndex(c => c !== 'P');
        const ourFirstCall = auction.find((c, i) => c !== 'P' && mineSideAt(i));
        if (fi >= 0 && mineSideAt(fi)) compLate = { oppSuits: oppSuitsOf() };
        // 敵がオープンし、自分たちがオーバーコール（スート・1NT・ダブル）した後：フリーランのルールは使わず、競り合いの判断だけ
        else if (ourFirstCall && ourFirstCall !== 'XX') compLate = { oppSuits: oppSuitsOf(), oppOpened: true };
        else {
          // 自分たちがまだ何もビッドしていない2回目以降：通常と変えない。
          //   直前の敵のビッドに対して、2番手と同じ基準のオーバーコール（4番手と同じ判断：敵がビッドしたスートを除く）・テイクアウト・ダブル（2の代以下）
          //   パス-パスで回ってきたらバランシング（上の判断）
          const opp1 = auction.find(c => isBid(c)), lastB = [...auction].reverse().find(c => isBid(c));
          const n0 = auction.length, rhoBid = isBid(auction[n0 - 1]) && !mineSideAt(n0 - 1);
          //   敵のオープンが1の代のスートでないとき・パスで回ってきたとき（3の代以上など）も同じ判断にする
          const oSuits = oppSuitsOf().filter(t => t !== 'N');
          const O0 = opp1 && opp1[1] !== 'N' ? opp1[1] : oSuits[0];
          if (lastB && O0) {
            const h0 = evaluate(hand);
            // 敵が1スートだけを示したときのテイクアウト・ダブルは、そのスートが2枚以下のときだけ。敵の1NT・2NTオープンの後の約束ごとの流れ（ステイマン・トランスファーへの答えなど）
            //   では、敵が強さを示しているので15点以上の強い手だけ
            const ntOpen = /^[12]N$/.test(opp1 || '');
            const xBad = (oSuits.length <= 1 && lastB[1] !== 'N' && h0.len[lastB[1]] >= 3) || (ntOpen && h0.rawHcp < 15);
            const okA = c => legalInAuction(c, auction, dealer) && !(c === 'X' && (!rhoBid || levelOf(lastB) >= 3 || lastB[1] === 'N' || xBad));
            const cheapOf = s => { for (let lv2 = 1; lv2 <= 7; lv2++) if (legalInAuction(lv2 + s, auction, dealer)) return lv2 + s; return null; };
            let x = null;
            try { x = FOURTH.pick(h0, O0, lastB, okA, cheapOf, oSuits.length ? oSuits : [O0]); } catch (e) { x = null; }
            // 自分がすでにコールしていれば「2回目以降」、初めてのコール（敵が2回ビッドした後の4番手など）ならそのまま
            const tag = n0 >= 4 ? '2回目以降（通常と同じ判断）：' : '';
            if (x && x.call !== 'P' && okA(x.call)) return { call: x.call, why: tag + x.why, source: 'rule', ruleId: 'fourth' };
            if (x) return { call: 'P', why: tag ? tag + x.why.replace(/^4番手：/, '') : x.why, source: 'rule', ruleId: 'competitive' };
          }
          // 敵がNTだけをビッドしているときなど：自分の長いスート・点数で判断（汎用の競り合いの判断）
          compLate = { oppSuits: oSuits, oppOpened: true };
        }
      }
    }
    // 競り合いの中で、パートナーの人工的なフィットのビッド（アドバンサーのフィットを示すジャンプ・スプリンター）に、自分のスートで答える
    {
      const n = auction.length, pi = n - 2, pc = pi >= 0 ? auction[pi] : null;
      const oppBid = auction.some((c, i) => isBid(c) && (n - i) % 2 === 1);
      if (oppBid && pc && isBid(pc) && pc[1] !== 'N') {
        const sh = shownSuits(auction, dealer, pi);
        const Z = sh.length === 1 && sh[0] !== pc[1] ? sh[0] : null;
        const mineZ = Z && auction.some((c, i) => (n - i) % 4 === 0 && isBid(c) && c[1] === Z);
        if (mineZ) {
          const okA = c => legalInAuction(c, auction, dealer);
          const g = gameCall(Z), three = '3' + Z;
          const splinter = levelOf(pc) >= 4;
          let x = null;
          if (splinter) x = okA(g) ? { call: g, why: `パートナーの${callText(pc)}は${JA_SUIT[Z]}のサポートと${JA_SUIT[pc[1]]}のショート（スプリンター）なので${callText(g)}` } : null;
          else if (h.adj >= 14 && okA(g)) x = { call: g, why: `パートナーの${callText(pc)}は${JA_SUIT[Z]}の4枚以上のサポート（8〜10点）。強いオーバーコールなので${callText(g)}` };
          else if (okA(three)) x = { call: three, why: `パートナーの${callText(pc)}は${JA_SUIT[Z]}の4枚以上のサポート（8〜10点）なので${callText(three)}（${JA_SUIT[pc[1]]}ではない）` };
          if (x) return { call: x.call, why: x.why, source: 'rule', ruleId: 'fitjump' };
        }
      }
    }
    // 1NTオーバーコールは16〜18点なので、レスポンダーは1点多く、オーバーコールした人は1点少なく数えて1NTオープンと同じに扱う
    if (ntOC) { h.adj += ntOC; h.hcp += ntOC; h.adjNoLen += ntOC; }
    const passedBeforeMe = false; // 将来：パス済みハンドを区別する
    const respSeat = seqSeats.length ? (seqSeats[0] === 'N' ? 'S' : 'N') : null;
    const respPassed = !!respSeat && passedSeats.includes(respSeat);
    COMP_OPP = compOpp;
    CONTESTED = auction.some((c, i) => c !== 'P' && !mineSideAt(i));
    let ctx;
    try { ctx = buildContext(seq, respPassed); } finally { COMP_OPP = null; CONTESTED = false; }
    ctx.pos = seq.length ? null : auction.length;   // オープンの何番手か（0〜3）
    ctx.respPassed = respPassed;
    ctx.contested = auction.some((c, i) => c !== 'P' && !mineSideAt(i)); // 敵がパス以外のコールをした（インバーテッドなどの仕組みは使わない）
    ctx.iPassed = passedSeats.includes(mySeat);

    // ルール表による判断（1NT後の仕組み・スラム・ルール表・汎用判断・3回目以降の見直し）
    const pipeline = () => {
      let res = null;
      // 1NTオープン（・オーバーコール）の後の仕組み（スラムの仕組みより先に見る）
      if (seq[0] === '1N') {
        let x = null;
        try { x = NT1.pick(h, seq.slice(1), ctx, seq); } catch (e) { x = null; }
        if (x && x.call && legal(x.call, seq)) res = { call: x.call, why: x.why, source: 'rule', ruleId: 'nt1' };
      }
      if (!res && ctx.slam.active) for (const r of RULES) {
        if (!r.pre) continue;
        const b = matchRule(r, seq);
        if (!b) continue;
        let x = null;
        try { x = r.pick(h, { b, ...ctx, seq }); } catch (e) { x = null; }
        if (x && x.call && legal(x.call, seq)) { res = { call: x.call, why: x.why, source: 'rule', ruleId: r.id }; break; }
      }
      if (!res && ctx.slam.active) {
        const s = slamDecide(h, seq, ctx);
        if (s && legal(s.call, seq)) res = { call: s.call, why: s.why, source: 'rule', ruleId: 'slam', ...(s.serious ? { serious: true } : {}) };
      }
      for (const r of res ? [] : RULES) {
        const b = matchRule(r, seq);
        if (!b) continue;
        if (r.dyn) {
          let x = null;
          try { x = r.pick(h, { b, ...ctx, seq }); } catch (e) { x = null; }
          if (x && x.call && legal(x.call, seq)) { res = { call: x.call, why: x.why, source: 'rule', ruleId: r.id }; break; }
          continue;
        }
        const call = fill(r.call, b);
        if (!legal(call, seq)) continue;
        if (call === 'P' && seq.length && (ctx.forcing || (ctx.gf && !reachedGame(seq)))) continue;
        let ok = false;
        try { ok = r.test(h, { b, ...ctx, seq }); } catch (e) { ok = false; }
        if (ok) { res = { call, why: typeof r.why === 'function' ? r.why(h, { b, ...ctx, seq }) : r.why, source: 'rule', ruleId: r.id }; break; }
      }
      if (!res) {
        const f = fallback(h, seq, ctx);
        res = { call: f.call, why: '【汎用判断】' + f.why, source: 'fallback', ruleId: null };
      }
      { const g = guard(h, seq, ctx, res); if (g) res = { call: g.call, why: g.why, source: 'rule', ruleId: 'guard', ruleCall: res.call, ruleWhy: res.why }; }
      return res;
    };
    let res = null;
    if (compLate && !compLate.oppOpened) {
      const o = auction.findIndex(c => c !== 'P');
      const okA = c => legalInAuction(c, auction, dealer);
      const cheapOf = s => { for (let lv2 = 1; lv2 <= 7; lv2++) if (okA(lv2 + s)) return lv2 + s; return null; };
      const k = auction.length - o;
      let x = null;
      try {
        const g = GB.ctx(auction, o);
        if (g) {
          if (k === 4) x = GB.opener(h, g, okA, cheapOf);
          else if (k === 6 && auction[o + 4] === '2N' && auction[o + 5] === 'P' && g.O !== 'S') x = GB.responder(h, g, okA, cheapOf);
          else if (k === 6 && auction[o + 4] === '2N' && isBid(auction[o + 5]) && g.O !== 'S') {
            // グッド・バッド2NT（ミニマムで3の代で競り合いたい手。18〜19点のバランスではない）の後に敵がビッド：強い手だけ動く
            const oppS = [g.Y, g.ls, auction[o + 5][1]].filter(s => s && s !== 'N');
            if (h.adj >= 13 && oppS.every(s => h.stopper(s)) && okA('3N')) x = { call: '3N', why: `パートナーの2NTはグッド・バッド2NT（ミニマム）だが、こちらが13点以上（${fmt(h.adj)}点）で敵のスートが止まっているので3NT` };
            else x = { call: 'P', why: 'パートナーの2NTはグッド・バッド2NT（ミニマムで、3の代で競り合いたい手。18〜19点ではない）。敵がその上にビッドしたのでパス' };
          }
          else if (k === 8 && auction[o + 4] === '2N' && auction[o + 5] === 'P' && auction[o + 7] === 'P' && g.O !== 'S') x = GB.opener2(h, g, auction[o + 6], okA, cheapOf);
        }
        // 1x-(1♠/2♥)-X-(4M)：オープナーの4NT＝テイクアウト
        const O = auction[o] && auction[o][1], Lc = auction[o + 1], Yc = auction[o + 3];
        if (!x && /^1[CDHS]$/.test(auction[o] || '') && isBid(Lc || '') && auction[o + 2] === 'X' && /^4[HS]$/.test(Yc || '') && Yc[1] === Lc[1]) {
          const M = Yc[1];
          if (k === 4) x = FN.opener(h, O, M, okA);
          else if (k === 6 && auction[o + 4] === '4N' && auction[o + 5] === 'P') x = FN.answer(h, ['C', 'D'], okA);
          else if (k === 8 && auction[o + 4] === '4N' && auction[o + 7] === 'P' && isBid(auction[o + 6])) {
            const s2 = auction[o + 6][1];
            if (h.len.H >= 4 && h.rawHcp >= 15 && s2 !== 'H' && okA('5H')) x = { call: '5H', why: '6♥への招待の4NTだったので5♥に戻す' };
            else if (h.len[s2] >= 4) x = { call: 'P', why: 'パートナーが選んだスートでよいのでパス' };
            else { const m = ['C', 'D'].find(t => t !== s2 && h.len[t] >= 5 && okA('5' + t)); x = m ? { call: '5' + m, why: `自分の${JA_SUIT[m]}に直す` } : { call: 'P', why: '直す長いスートがないのでパス' }; }
          }
        }
      } catch (e) { x = null; }
      if (x && okA(x.call)) return { call: x.call, why: x.why, source: 'rule', ruleId: x.call === '4N' || /^5/.test(x.call) ? 'fn' : 'gb' };
    }
    if (compLate) return LATE.pick(h, seq, ctx, auction, dealer, compLate.oppSuits, pipeline, compLate.oppOpened);
    // 敵のテイクアウトダブルの後
    if (compX) {
      const X = compX.s;
      if (seq.length === 1) { const x = XRESP.resp(h, seq, pipeline); if (x) return { ...x, source: 'rule', ruleId: 'xresp' }; }
      // 1の代のスートの応答・メジャーのレイズの後は、フリーランと同様（4番手がパスしていれば）
      if (XRESP.freeAfter(seq)) return pipeline();
      const x = XRESP.later(h, seq);
      if (x) return { ...x, source: 'rule', ruleId: 'xresp' };
      // 決まらない流れは、ルール表・汎用判断で決める
      return pipeline();
    }
    // 1m-(1x)-1M のように1の代のニュースートで応答した後は、フリーランの1Mレスポンスと同じ（NTは敵のスートのストッパーが必要）
    // パートナーの1Mオーバーコールに1NT（8〜12点）で答えた後は、1M-1NTのフリーランの仕組みを使う。
    //   ただしオーバーコーラーはオープンの点数がなく、セミバランス以下（5422・6322まで）ならパスする
    const compNT = compOpp && compOpp.oc && seq.length >= 2 && /^1[HS]$/.test(seq[0]) && seq[1] === '1N';
    if (compNT && seq.length === 2) {
      const semi = ['4333', '4432', '5332', '5422', '6322'].includes(h.pattern);
      if (semi && h.adj < 11.5) return { call: 'P', why: `パートナーの1NT（8〜12点）に、オープンの点数がなく（${fmt(h.adj)}点）セミバランス以下の形なのでパス`, source: 'rule', ruleId: 'comp' };
    }
    const compFree = compOpp && seq.length >= 2 && ((isBid(seq[1]) && levelOf(seq[1]) === 1 && seq[1][1] !== 'N' && seq[1][1] !== compOpp.s) || compNT);
    // パートナーが2回目以降に敵のスートをビッド（キュービッド＝GFの強い手で、ストッパーを探している）
    // オーバーコーラーの2回目の敵のスート（2の代、ジャンプなし）
    const ocRebidY = compOpp && compOpp.oc && seq.length === 3 && isBid(seq[2]) && seq[2][1] === compOpp.s && levelOf(seq[2]) === 2 && !isMaj(compOpp.s);
    if (ocRebidY && OC_CUE) {
      // キュービッド＝15〜17点の強い手。アドバンサーは最低ならいちばん安く、余裕があればゲーム
      const Y = compOpp.s, ocS = seq[0][1], myS = isBid(seq[1]) && seq[1][1] !== 'N' ? seq[1][1] : null;
      const tot2 = h.adj + 15, okC = c => c && COMP.ok(c, seq, compOpp);
      let call = null, why = '';
      const fitOc = h.len[ocS] >= (isMaj(ocS) ? 3 : 4);
      if (tot2 >= 25) {
        if (fitOc && isMaj(ocS)) { call = '4' + ocS; why = `パートナーのキュービッド（15〜17点）に、${JA_SUIT[ocS]}にフィットしてゲームの強さなので4${SYM[ocS]}`; }
        else if (myS && isMaj(myS) && h.len[myS] >= 6) { call = '4' + myS; why = `パートナーのキュービッド（15〜17点）に、${JA_SUIT[myS]}${h.len[myS]}枚でゲームの強さなので4${SYM[myS]}`; }
        else if (h.stopper(Y)) { call = '3N'; why = `パートナーのキュービッド（15〜17点）に、${JA_SUIT[Y]}のストッパーがありゲームの強さなので3NT`; }
        else if (fitOc) { call = cheapest(ocS, seq) && levelOf(cheapest(ocS, seq)) === 2 ? '3' + ocS : cheapest(ocS, seq); why = `パートナーのキュービッドに、${JA_SUIT[ocS]}にフィットしてゲームの強さ（ジャンプ）`; }
        else { call = myS ? '3' + myS : cheapest(ocS, seq); why = 'パートナーのキュービッドに、ゲームの強さ（ジャンプ）'; }
      } else {
        if (fitOc || h.len[ocS] >= 2 && !(myS && h.len[myS] >= 6)) { call = cheapest(ocS, seq); why = `パートナーのキュービッド（15〜17点）に、最低なのでパートナーの${JA_SUIT[ocS]}をいちばん安く`; }
        else if (myS && h.len[myS] >= 5) { call = cheapest(myS, seq); why = `パートナーのキュービッド（15〜17点）に、最低なので${JA_SUIT[myS]}をもう一度`; }
        else if (h.stopper(Y)) { call = cheapest('N', seq); why = `パートナーのキュービッド（15〜17点）に、最低で${JA_SUIT[Y]}のストッパーがあるのでNT`; }
        else { call = cheapest(ocS, seq); why = `パートナーのキュービッド（15〜17点）に、最低なので${JA_SUIT[ocS]}`; }
      }
      if (okC(call)) return { call, why, source: 'rule', ruleId: 'comp' };
    }
    if (compOpp && seq.length >= 3 && isBid(seq[seq.length - 1]) && seq[seq.length - 1][1] === compOpp.s && !ctx.slam.active && !(ocRebidY && !OC_CUE)
      && !(OC_CUE && compOpp.oc && seq.length === 3 && !isMaj(compOpp.s) && seq[2] === '3' + compOpp.s)) {
      const Y = compOpp.s, mine = seq.filter((c, i) => i % 2 === seq.length % 2 && isBid(c) && c[1] !== 'N' && c[1] !== Y).map(c => c[1]);
      const pSuit = seq.filter((c, i) => i % 2 !== seq.length % 2 && isBid(c) && c[1] !== 'N' && c[1] !== Y).map(c => c[1])[0];
      const okC = c => c && COMP.ok(c, seq, compOpp);
      let call = null, why = '';
      if (h.stopper(Y) && okC('3N')) { call = '3N'; why = `パートナーのキュービッド（GF・ストッパーを探している）。${JA_SUIT[Y]}のストッパーがあるので3NT`; }
      else if (pSuit && h.len[pSuit] >= (isMaj(pSuit) ? 3 : 4)) { call = isMaj(pSuit) ? '4' + pSuit : cheapest(pSuit, seq); why = `パートナーのキュービッド。${JA_SUIT[Y]}のストッパーはないが、${JA_SUIT[pSuit]}にフィットするので${callText(isMaj(pSuit) ? '4' + pSuit : cheapest(pSuit, seq))}`; }
      else { const my = mine.sort((a, b) => h.len[b] - h.len[a])[0] || SUITS.filter(s => s !== Y).sort((a, b) => h.len[b] - h.len[a])[0]; call = cheapest(my, seq); why = `パートナーのキュービッド。${JA_SUIT[Y]}のストッパーがないので、${JA_SUIT[my]}を示す`; }
      if (okC(call)) return { call, why, source: 'rule', ruleId: 'comp' };
    }
    if (compFree) {
      const oppBid = compOpp;
      compOpp = null;
      let r0 = pipeline();
      const Y = oppBid.s;
      // オーバーコーラーの2回目（敵のオープンがマイナー）：キュービッドの取り決め
      if (OC_CUE && oppBid.oc && seq.length === 2 && r0 && !isMaj(Y)) {
        const ocS = seq[0][1], cY = cheapest(Y, seq), lvMin = c => isBid(c) && cheapest(c[1], seq) === c;
        const strong = h.rawHcp >= 15;
        if (strong && h.len[Y] >= 5 && h.len[ocS] >= 5 && cY) {
          const j = (levelOf(cY) + 1) + Y;
          return { call: j, why: `${JA_SUIT[ocS]}と${JA_SUIT[Y]}の5-5以上の強い手なので${callText(j)}（ジャンプ＝ナチュラル。2${SYM[Y]}はキュービッド）`, source: 'rule', ruleId: 'comp' };
        }
        const isY = isBid(r0.call) && r0.call[1] === Y;
        if (strong && cY && levelOf(cY) === 2 && (isY || r0.call === 'P' || (lvMin(r0.call) && levelOf(r0.call) <= 2)))
          return { call: cY, why: `15〜17点の強い手なので、敵のスートのキュービッド（${callText(cY)}）`, source: 'rule', ruleId: 'comp' };
        if (isY) {
          const myS = seq[1][1], c6 = cheapest(ocS, seq);
          if (h.len[ocS] >= 6 && c6 && levelOf(c6) <= 2) r0 = { call: c6, why: `${JA_SUIT[ocS]}${h.len[ocS]}枚をもう一度（2${SYM[Y]}はキュービッドなので${JA_SUIT[Y]}は言わない）` };
          else if (isMaj(myS) && h.len[myS] >= 3 && cheapest(myS, seq) && levelOf(cheapest(myS, seq)) === 2) r0 = { call: cheapest(myS, seq), why: `パートナーの${JA_SUIT[myS]}に${h.len[myS]}枚あるのでレイズ（2${SYM[Y]}はキュービッドなので${JA_SUIT[Y]}は言わない）` };
          else if (cheapest('N', seq) === '1N') r0 = { call: '1N', why: `${JA_SUIT[Y]}は敵のスートでキュービッドになるので、1NT` };
          else if (c6 && levelOf(c6) <= 2) r0 = { call: c6, why: `${JA_SUIT[ocS]}をもう一度（2${SYM[Y]}はキュービッドなので${JA_SUIT[Y]}は言わない）` };
          else r0 = { call: 'P', why: `${JA_SUIT[Y]}は敵のスートなのでパス` };
        }
      }
      if (r0 && /^[12]N$/.test(r0.call) && !h.stopper(Y)) {
        const X = seq[seq.length % 2 === 0 ? 0 : 1][1];
        if (h.adj >= 18) { const cq = cheapest(Y, seq); if (cq) return { call: cq, why: `18点以上の強い手だが${JA_SUIT[Y]}のストッパーがないので、キュービッド（${callText(cq)}。GF、ストッパーを探す。ルールでは${callText(r0.call)}）`, source: 'rule', ruleId: 'comp' }; }
        const alt = cheapest(X, seq);
        return { call: alt, why: `${JA_SUIT[Y]}のストッパーがないのでNTではなく${callText(alt)}（ルールでは${callText(r0.call)}）`, source: 'rule', ruleId: 'comp' };
      }
      return r0;
    }
    if (compOpp && /^4[HS]$/.test(compOpp.call) && !compOpp.oc) {
      const okA = c => legalInAuction(c, auction, dealer);
      const O = seq[0][1], M = compOpp.s;
      let x = null;
      try {
        if (seq.length === 1) x = FN.resp(h, O, M, okA);
        else if (seq.length === 2 && seq[1] === '4N') {
          const suits = O === 'C' && M === 'S' ? ['D', 'H'] : O === 'D' && M === 'S' ? ['C', 'H'] : ['C', 'D'];
          x = FN.answer(h, O === 'H' && M === 'S' && h.len.H >= 3 ? ['H'] : suits, okA);
        } else if (seq.length === 3 && seq[1] === '4N' && isBid(seq[2])) {
          const s2 = seq[2][1];
          if (O === 'H' && M === 'S' && h.len.H >= 3 && s2 !== 'H') x = { call: '5H', why: '6♥への招待の4NTだったので5♥に戻す' };
          else if (h.len[s2] >= 4) x = { call: 'P', why: 'パートナーが選んだスートでよいのでパス' };
          else { const m = SUITS.filter(t => t !== M && t !== s2 && h.len[t] >= 5 && legalInAuction('5' + t, auction, dealer))[0]; x = m ? { call: '5' + m, why: `自分の${JA_SUIT[m]}に直す` } : { call: 'P', why: '直す長いスートがないのでパス' }; }
        }
      } catch (e) { x = null; }
      if (x && okA(x.call)) return { call: x.call, why: x.why, source: 'rule', ruleId: 'fn' };
    }
    if (compOpp) {
      // 敵のオーバーコールの後：フリーランの取り決めは使わない
      let x = null;
      try { x = COMP.pick(h, seq, compOpp, ctx); } catch (e) { x = null; }
      if (x && x.call && COMP.ok(x.call, seq, compOpp)) res = { call: x.call, why: x.why, source: 'rule', ruleId: 'comp' };
      if (!res && ctx.slam.active) { const s2 = slamDecide(h, seq, ctx); if (s2 && COMP.ok(s2.call, seq, compOpp)) res = { call: s2.call, why: s2.why, source: 'rule', ruleId: 'slam' }; }
      if (!res) { const f = fallback(h, seq, ctx); res = COMP.ok(f.call, seq, compOpp) ? { call: f.call, why: '【汎用判断】' + f.why, source: 'fallback', ruleId: null } : { call: 'P', why: '【汎用判断】パス', source: 'fallback', ruleId: null }; }
      // パートナーのゲーム以上の自然なビッドは「それをプレイしたい」なので、見直しでスラムに進めない
      const lp = seq[seq.length - 1];
      const toPlay = isBid(lp) && lp[1] !== compOpp.s && levelOf(lp) >= gameLevel(lp[1]) && !ctx.slam.active;
      const g = toPlay ? null : guard(h, seq, ctx, res);
      if (g && COMP.ok(g.call, seq, compOpp)) res = { call: g.call, why: g.why, source: 'rule', ruleId: 'guard', ruleCall: res.call, ruleWhy: res.why };
      return res;
    }
    res = pipeline();
    // 1NTオープンの範囲（15〜17点）を書いた説明は、実際の範囲に書き直す
    if (ntOC) res.why = res.why.replace(/（1NTは15〜17点）/g, '').replace(/1NTは15〜17点/g, Math.abs(ntOC) === 3 ? 'バランシングの1NTは12〜14点' : '1NTオーバーコールは16〜18点');
    if (ntOC) res.why += Math.abs(ntOC) === 3 ? '（バランシングの1NTは12〜14点なので、1NTオープンの仕組みを点数を3点ずらして使う）' : '（1NTオーバーコールは16〜18点なので、1NTオープンの仕組みを点数を1点ずらして使う）';
    // あなたの回答例
    const key = seqKeyOf(seq, passedBeforeMe);
    let near = nearestExample(h, key, examples, seq);
    // 例のビッドが示す枚数（5枚メジャーなど）をこの手が満たさないときは使わない
    // パスの手で回答例のオープンを使うのは、オープンの強さ（11.5点など）があるときだけ
    if (near && !seq.length) near = null; // オープンはルールで決める（回答例でオープンを変えない）
    if (near && near.ex.call !== res.call) {
      const sh = interpret(seq, near.ex.call, { self: ctx.self, partner: ctx.partner }).shows || {};
      if (SUITS.some(s => Array.isArray(sh[s]) && (h.len[s] < sh[s][0] || h.len[s] > sh[s][1]))) near = null;
    }
    // 過去の回答に合わせるのは、ルールがなく汎用判断になったときだけ（ルールがある所はルールを優先。
    // 点数と枚数だけが近い手に合わせると、4枚メジャーの有無やスートの内容の違いで致命的な間違いが出た）
    if (near && near.d <= NEAR && near.ex.call !== res.call && res.source === 'fallback') {
      return {
        call: near.ex.call,
        why: `あなたの過去の回答に近い手があるのでそれに合わせる（${describeShape(near.ex)} → ${callText(near.ex.call)}${near.ex.reason ? '「' + near.ex.reason + '」' : ''}）`,
        source: 'example', ruleId: res.ruleId, ruleCall: res.call, ruleWhy: res.why, example: near.ex,
      };
    }
    if (near && near.d <= NEAR) res.agreesWithExample = near.ex.id;
    return res;
  }
  function fmt(x) { return Math.round(x * 10) / 10; }
  function describeShape(ex) {
    return `${ex.hcp}点 ♠${ex.len.S}♥${ex.len.H}♦${ex.len.D}♣${ex.len.C}`;
  }

  // 例として保存するための特徴
  function exampleFeatures(hand, auction, dealer) {
    const h = evaluate(hand);
    const { seq } = analyze(auction, dealer);
    return { seqKey: seqKeyOf(seq, false), hcp: h.rawHcp, len: { ...h.len } };
  }

  // ------------------------------------------------------------------
  // カードを配る / PBN
  // ------------------------------------------------------------------
  function shuffle(arr, rnd) {
    for (let i = arr.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [arr[i], arr[j]] = [arr[j], arr[i]]; }
    return arr;
  }
  function deal(rnd = Math.random) {
    const deck = [];
    for (const s of SUITS) for (const r of RANKS) deck.push(s + r);
    shuffle(deck, rnd);
    const hands = {};
    SEATS.forEach((seat, i) => {
      const cards = deck.slice(i * 13, i * 13 + 13);
      const hand = { S: '', H: '', D: '', C: '' };
      for (const s of SUITS) hand[s] = cards.filter(c => c[0] === s).map(c => c[1]).sort((a, b) => RANKS.indexOf(a) - RANKS.indexOf(b)).join('');
      hands[seat] = hand;
    });
    return hands;
  }
  function handToPbn(hand) { return SUITS.map(s => hand[s]).join('.'); }
  function pbnToHand(str) { const p = str.split('.'); return { S: p[0] || '', H: p[1] || '', D: p[2] || '', C: p[3] || '' }; }
  function dealToPbn(hands, first = 'N') {
    const i = SEATS.indexOf(first);
    return first + ':' + [0, 1, 2, 3].map(k => handToPbn(hands[SEATS[(i + k) % 4]])).join(' ');
  }
  function pbnToDeal(str) {
    const [first, rest] = str.split(':');
    const parts = rest.trim().split(/\s+/);
    const i = SEATS.indexOf(first.trim());
    const hands = {};
    parts.forEach((p, k) => { hands[SEATS[(i + k) % 4]] = pbnToHand(p); });
    return hands;
  }

  // AI同士で最後までビッドする
  // どの席でもAIのビッドを決める（東西は席を回して同じAIで）
  function callFor(hands, seat, auction, dealer, examples) {
    const d = SEATS.indexOf(dealer);
    if (seat === 'N' || seat === 'S') return chooseCall(hands[seat], auction, dealer, examples);
    return chooseCall(hands[seat], auction, SEATS[(d + 3) % 4], null);
  }
  // オークションの最終コントラクト：{ level, strain, doubled: 0|1|2, declarer } または null（パスアウト）
  function contractOf(auction, dealer) {
    const d = SEATS.indexOf(dealer), seatAt = i => SEATS[(d + i) % 4];
    let li = -1; for (let i = auction.length - 1; i >= 0; i--) if (isBid(auction[i])) { li = i; break; }
    if (li < 0) return null;
    const bid = auction[li], strain = bid[1];
    let dbl = 0; for (let i = li + 1; i < auction.length; i++) { if (auction[i] === 'X') dbl = 1; if (auction[i] === 'XX') dbl = 2; }
    const side = SEATS.indexOf(seatAt(li)) % 2;
    let declarer = seatAt(li);
    for (let i = 0; i <= li; i++) if (isBid(auction[i]) && auction[i][1] === strain && SEATS.indexOf(seatAt(i)) % 2 === side) { declarer = seatAt(i); break; }
    return { level: Number(bid[0]), strain, doubled: dbl, declarer };
  }
  // opts.oppOvercall：自分たちの1の代のスートのオープンの直後に、敵がナチュラルなオーバーコール（スート）をする
  function autoAuction(hands, dealer, examples, maxCalls = 40, opts = {}) {
    const auction = [], steps = [];
    const d = SEATS.indexOf(dealer);
    while (!isOver(auction) && auction.length < maxCalls) {
      const seat = SEATS[(d + auction.length) % 4];
      let r;
      const prev = auction.length ? auction[auction.length - 1] : null;
      const ourOpen = prev && /^1[CDHS]$/.test(prev) && auction.slice(0, -1).every(c => c === 'P');
      if ((seat === 'E' || seat === 'W') && opts.full4) {
        // 4人ともAI：東西も席を回して同じAIでビッドする
        const rd = SEATS[(d + 3) % 4]; const x = chooseCall(hands[seat], auction, rd, null); r = { call: x.call, why: x.why, source: x.source };
      } else if ((seat === 'E' || seat === 'W') && opts.oppOpenResp) {
        // 敵（東西）のオープンと、ダブルの後の応答（席を回してこのAIで決める）。それ以降はパス
        const i0 = auction.findIndex(c => c !== 'P');
        if (i0 < 0 || auction.length === i0 + 2) { const rd = SEATS[(d + 3) % 4]; const x = chooseCall(hands[seat], auction, rd, examples); r = { call: x.call, why: x.why, source: 'opp' }; }
        else r = { call: 'P', why: '相手はパス', source: 'opp' };
      } else if ((seat === 'E' || seat === 'W') && opts.oppOpenOnly) {
        // 敵（東西）はオープンだけ（席を回してこのAIで決める）、それ以降はパス
        const i0 = auction.findIndex(c => c !== 'P');
        if (i0 < 0) { const rd = SEATS[(d + 3) % 4]; const x = chooseCall(hands[seat], auction, rd, examples); r = { call: x.call, why: x.why, source: 'opp' }; }
        else r = { call: 'P', why: '相手はパス', source: 'opp' };
      } else if ((seat === 'E' || seat === 'W') && opts.oppOpen) {
        // 敵（東西）のオープンと、こちらのオーバーコールの後の応答だけ、席を回してこのAIで決める（それ以外はパス）
        const i0 = auction.findIndex(c => c !== 'P');
        const early = i0 < 0 || auction.length <= i0 + 2;
        if (early) { const rd = SEATS[(d + 3) % 4]; const x = chooseCall(hands[seat], auction, rd, examples); r = { call: x.call, why: x.why, source: 'opp' }; }
        else r = { call: 'P', why: '相手はパス', source: 'opp' };
      } else if ((seat === 'E' || seat === 'W') && opts.oppTakeout && ourOpen && api.overcall) {
        const o = api.overcall.decide(hands[seat], prev);
        r = o && o.call === 'X' ? { call: 'X', why: o.why, source: 'opp' } : { call: 'P', why: '相手はパス', source: 'opp' };
      } else if ((seat === 'E' || seat === 'W') && opts.oppOvercall && ourOpen && api.overcall) {
        const o = api.overcall.decide(hands[seat], prev);
        r = o && isBid(o.call) && o.call[1] !== 'N' ? { call: o.call, why: o.why, source: 'opp' } : { call: 'P', why: '相手はパス', source: 'opp' };
      } else if (seat === 'E' || seat === 'W') r = { call: 'P', why: '相手はパス', source: 'opp' };
      else r = chooseCall(hands[seat], auction, dealer, examples);
      steps.push({ seat, ...r, index: auction.length });
      auction.push(r.call);
    }
    return { auction, steps };
  }

  const api = {
    ENGINE_VERSION, SUITS, SEATS, SYM, JA_SUIT, RULES,
    evaluate, chooseCall, autoAuction, analyze, isOver, legal, lastBid, isBid, rankOf, legalInAuction, callFor, contractOf,
    callText, callPbn, parseCall, deal, dealToPbn, pbnToDeal, handToPbn, pbnToHand,
    exampleFeatures, seqKeyOf, buildContext, matchSeq, ntShape: (h, c) => ntShape(h, c),
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.BridgeEngine = api;
})(typeof window !== 'undefined' ? window : globalThis);
