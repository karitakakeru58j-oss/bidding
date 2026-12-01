# 新旧AIのチーム戦（10万局）と失点の分析

同じ10万局（`tools/teammatch.js` のシード 20261201）で、新旧のAIをデュプリケートで対戦させた結果。
採点は実際の配りで、ディクレアラーは敵の手を見ないでプレイする試算（`--layouts=1`。2つのテーブルのコントラクトが分かれた局だけ）。

| フォルダ | 対戦 | 新しいAIの得（1局あたり） |
|---|---|---|
| `run1_v033_vs_v032` | v0.33（グッド・バッド2NT・マルチランディー・4Mへの4NT）対 v0.32 | +0.059 IMP（±0.007） |
| `run2_v0341_vs_v032` | v0.34.1（失点の分析から直した版）対 v0.32 | +0.073 IMP（±0.008） |
| `run2b_v0341_vs_v033` | v0.34.1 対 v0.33（直接） | +0.014 IMP（±0.004） |

- `report.md`：結果とビッドが最初に分かれたところ（新しいAIのルール）ごとの集計、一番勝った・負けた局
- `losses.md`：新しいAIの「実戦でスコアに直結するミス」（`tools/losses.js`）。旧AIとの比較ではなく、ダブルダミー表の8800局で、
  その側が取れたはずの一番良いコントラクト（実際の最初のビッド以上で届くもの、守ったときは敵のコントラクトより上でメイクするもの）との差
- `results.json.gz`：全局の2つのテーブルのオークション・コントラクト・得点・各コールのルール
- `ddtable_8800.jsonl.gz`：ダブルダミー表（i % 4 === 0 の局のうち先に計算できた8800局。AIに関係なく使い回せる）

## 版（戻すとき）

| 版 | コミット | 戻し方 |
|---|---|---|
| v0.32.0（取り決めを入れる前） | 8387cbe | `git checkout 8387cbe -- web/engine.js web/overcall.js` |
| v0.33.0（取り決めを入れた版、run1の新しいAI） | 632ec1b | `git checkout 632ec1b -- web/engine.js web/overcall.js` |
| v0.34.1（失点の分析から直した版） | d2e7bc3 | 今の版 |

同じ対戦をやり直すとき：`git show <コミット>:web/engine.js > old/engine.js`（overcall.js も）として
`node tools/teammatch.js 100000 出力 old --layouts=1 --part=k/n` を並列に回し、`--merge` でまとめる。
失点は `node tools/losses.js results.json ddtable.jsonl losses.md`。
