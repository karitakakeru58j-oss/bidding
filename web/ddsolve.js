// DDS（ダブルダミー・ソルバー）の呼び出し：ページ（vendor/dds.js を読み込んだ後）と Node（@bridge-tools/dd の wasm）で共通
//   solve(deal, trick, toPlay, trump) → toPlay 側が取れる残りのトリック数
//   deal = { N:[{suit,rank}], ... }（すでにプレイしたカードは除く）、trick＝今のトリックに出たカード（0〜3枚）
(function (root) {
  const SUIT = { S: 0, H: 1, D: 2, C: 3 }, TRUMP = { S: 0, H: 1, D: 2, C: 3, NT: 4 };
  const RANK = { 2: 2, 3: 3, 4: 4, 5: 5, 6: 6, 7: 7, 8: 8, 9: 9, T: 10, J: 11, Q: 12, K: 13, A: 14 };
  const SEATS = ['N', 'E', 'S', 'W'], ORDER = 'AKQJT98765432';
  let inst = null, loading = null;
  function factory() {
    if (typeof module !== 'undefined' && module.exports) return require('./vendor/dds.js');
    return root.create_dds_module;
  }
  async function instance() {
    if (inst) return inst;
    if (!loading) loading = (async () => {
      const node = typeof module !== 'undefined' && module.exports;
      const m = await factory()({ locateFile: p => node ? require('path').join(__dirname, 'vendor', p) : (root.DDS_BASE || '') + p, print: () => {}, printErr: () => {} });
      m._dds_init(); inst = m; return m;
    })();
    return loading;
  }
  const handStr = cards => ['S', 'H', 'D', 'C'].map(s => cards.filter(c => c.suit === s).map(c => c.rank).sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b)).join('')).join('.');
  async function solve(deal, trick, toPlay, trump) {
    const m = await instance();
    const str = 'N:' + SEATS.map(s => handStr(deal[s])).join(' ');
    const dp = m.allocateUTF8(str);
    const rp = m._malloc(13 * 3 * 4);
    for (let i = 0; i < 13 * 3; i++) m.setValue(rp + i * 4, -1, 'i32'); // 結果の欄をすべて -1 に（失敗したとき前のごみを読まない）
    const c = i => trick[i] ? [SUIT[trick[i].suit], RANK[trick[i].rank]] : [0, 0];
    const first = SEATS[(SEATS.indexOf(toPlay) - trick.length + 8) % 4];
    const rc = m._dds_solve_board(TRUMP[trump], SEATS.indexOf(first), ...c(0), ...c(1), ...c(2), dp, rp);
    if (typeof rc === 'number' && rc < 0) { m._free(rp); m._free(dp); throw new Error('DDSのエラー ' + rc + '：' + str); }
    let best = 0;
    for (let i = 0; i < 13; i++) {
      const at = rp + i * 12, rank = m.getValue(at, 'i32');
      if (rank === -1 || rank === 0) break;
      best = Math.max(best, m.getValue(at + 8, 'i32'));
    }
    m._free(rp); m._free(dp);
    return best;
  }
  // 今の手番の人が出せるカードそれぞれについて、出した後にその人の側が取れる残りのトリック数
  //   → [{ suit, rank, score }]（DDSは同じ価値の連続したカードを1枚にまとめて返す）
  async function solveAll(deal, trick, toPlay, trump) {
    const m = await instance();
    const str = 'N:' + SEATS.map(s => handStr(deal[s])).join(' ');
    const dp = m.allocateUTF8(str);
    const rp = m._malloc(13 * 3 * 4);
    for (let i = 0; i < 13 * 3; i++) m.setValue(rp + i * 4, -1, 'i32'); // 結果の欄をすべて -1 に（失敗したとき前のごみを読まない）
    const c = i => trick[i] ? [SUIT[trick[i].suit], RANK[trick[i].rank]] : [0, 0];
    const first = SEATS[(SEATS.indexOf(toPlay) - trick.length + 8) % 4];
    const rc = m._dds_solve_board(TRUMP[trump], SEATS.indexOf(first), ...c(0), ...c(1), ...c(2), dp, rp);
    if (typeof rc === 'number' && rc < 0) { m._free(rp); m._free(dp); throw new Error('DDSのエラー ' + rc + '：' + str); }
    const out = [], SU = ['S', 'H', 'D', 'C'], RK = { 10: 'T', 11: 'J', 12: 'Q', 13: 'K', 14: 'A' };
    for (let i = 0; i < 13; i++) {
      const at = rp + i * 12, rank = m.getValue(at, 'i32');
      if (rank === -1 || rank === 0) break;
      out.push({ rank: RK[rank] || String(rank), suit: SU[m.getValue(at + 4, 'i32')], score: m.getValue(at + 8, 'i32') });
    }
    m._free(rp); m._free(dp);
    return out;
  }
  const api = { solve, solveAll, instance };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.BridgeDDS = api;
})(typeof window !== 'undefined' ? window : globalThis);
