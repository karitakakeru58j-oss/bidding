{
'use strict';
const CARDS = window.TD_CARDS || [];
const META = window.TD_META || {syn:{}, actions:{}};
const BY = new Map(CARDS.map(c => [c.id, c]));
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
};
const toast = msg => { const t = $('#toast'); t.textContent = msg; t.hidden = false; clearTimeout(toast.h); toast.h = setTimeout(() => t.hidden = true, 1800); };

// ------------------------------------------------------------ 定数
const COLORS = ['赤', '黄', '青', '紫'];
const SPECIES = ['戦騎','ドラゴン','ビースト','ナイトメア','マシン','ヴァルキリア','エレメンタル','サメ','アビス','カオス','イデア','ガイア','ヴォイド'];
const OWNERS = [['相手','相手'],['誰でも','誰でも選べる'],['自分','自分の'],['自身','このカード自身'],['全体','全体（自分も）'],['全員','全プレイヤー']];
const SCOPES = [['1つ','1つ'],['複数','複数'],['すべて','すべて']];
const SRCS = [['本体','本体の効果'],['バースト','バースト'],['特殊','特殊能力']];
const TIMINGS = ['登場時','アタック時','起動','誘発','常時','破壊時','墓地起動','ショット','使用時','鬼チャージ','装備補正'];
const REMOVAL = ['destroy','bounce','tograve','steal','toshadow'];
const OWNED = new Set(['destroy','bounce','tograve','rest','powerdown','steal','toshadow','battle','untap','pump','costup','discard','draw','soulmill']);
const ACTION_GROUPS = [
  ['妨害・除去', [['g:removal','除去（破壊・バウンス・墓地送り・奪取・シャドー送り）'],'destroy','bounce','tograve','toshadow','steal','powerdown','rest','battle','soulmill','counter-','discard']],
  ['リソース', ['draw','tutor','recur','reanimate','cheat','decksummon','soulsummon','counter+','color+','soul+','mill']],
  ['強化・その他', ['pump','untap','indestructible','untargetable','noblock','cantblock','fog','dmg','copyburst','copyetb','main2','extraturn','equip','costup']],
  ['コスト（▶より前）', [['cost:自傷','自分にダメージ（ブラッディドライブ）'],['cost:ソウル消費','ソウルを使う（ソウルフレア）'],['cost:カウンター消費','▽カウンターを使う'],['cost:墓地消費','墓地を使う（アビスゲート）'],['cost:設置/装備を破壊','自分の設置/装備を破壊（錬金）'],['cost:手札を捨てる','手札を捨てる'],['cost:合体','合体']]],
];
const ALABEL = Object.assign({}, META.actions, {'g:removal':'除去（まとめて）'});
for (const [, list] of ACTION_GROUPS) for (const x of list) if (Array.isArray(x)) ALABEL[x[0]] = x[1];
const PRESETS = [
  ['相手を破壊', {a:'destroy', o:['相手','誰でも']}],
  ['自分のカードを破壊', {a:'destroy', o:['自分','自身']}],
  ['全体破壊', {a:'destroy', s:['すべて'], o:['全体','誰でも','全員']}],
  ['除去（破壊以外も）', {a:'g:removal', o:['相手','誰でも','全体']}],
  ['バーストで除去', {a:'g:removal', o:['相手','誰でも','全体'], src:['バースト']}],
  ['ドロー', {a:'draw', o:['自分']}],
  ['サーチ', {a:'tutor'}],
  ['墓地から戦場へ', {a:'reanimate'}],
  ['▽カウンターを増やす', {a:'counter+'}],
  ['メインフェイズ2', {a:'main2'}],
];

// ------------------------------------------------------------ 評価（自動＋自分の評価）
const MY = store.get('td-my', {});
const GVAL = {S: 3.4, A: 2.5, B: 1.8, C: 1.2, D: 0.5};
const myMain = c => MY[c.id] ? GVAL[MY[c.id]] : c.rm;
const gradeOf = c => MY[c.id] || c.gm;
const badge = (g, l, mine) => `<span class="gr g${esc(g)}${mine ? ' mine' : ''}" title="${esc(l)}">${esc(l)} <b>${esc(g)}</b></span>`;
function rateBlock(c) {
  const rows = (lst) => lst.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${v ? (v > 0 ? '+' : '') + v.toFixed(2) : ''}</td></tr>`).join('');
  return `<details class="rate"><summary>評価の内訳（メイン ${esc(c.rm.toFixed(2))}${c.gl !== '-' ? '／ライフ ' + esc(c.rl.toFixed(2)) : ''}）</summary>
    <table><tbody><tr><th colspan="2">メインで使ったとき（カード何枚分か）</th></tr>${rows(c.rmi)}
    ${c.gl !== '-' ? `<tr><th colspan="2">ライフでめくれたとき（バースト）</th></tr>${rows(c.rli)}` : ''}</tbody></table>
    <label class="chk">自分の評価 <select data-my="${esc(c.id)}"><option value="">自動（${esc(c.gm)}）</option>${'SABCD'.split('').map(g => `<option ${MY[c.id] === g ? 'selected' : ''}>${g}</option>`).join('')}</select></label>
  </details>`;
}

// ------------------------------------------------------------ 共通表示
const colClass = c => c.col.length === 1 ? 'c-' + c.col[0] : '';
const dots = c => `<span class="dots">${(c.col.length ? c.col : ['無']).map(x => `<i class="dot ${esc(x)}"></i>`).join('')}</span>`;
const costTxt = c => c.cost == null ? (c.type.startsWith('シャドー') ? 'S' : 'X') : c.cost;
const typeTxt = c => c.type + (c.sub ? '・' + c.sub : '');
const tagTxt = f => (ALABEL[f.a] || f.a) + (f.o ? `〈${f.o}${f.s && f.s !== '1つ' ? '・' + f.s : ''}${f.f ? '・' + f.f.join('/') : ''}〉` : '');
function multiStyle(c) {
  if (c.col.length < 2) return '';
  const map = {赤:'var(--red)', 黄:'var(--yel)', 青:'var(--blu)', 紫:'var(--pur)'};
  return ` style="border-top:5px solid transparent;border-image:linear-gradient(90deg,${c.col.map(x => map[x] || 'var(--non)').join(',')}) 1"`;
}
function hl(text, toks) {
  let h = esc(text);
  for (const t of toks) if (t) h = h.split(esc(t)).join('<mark>' + esc(t) + '</mark>');
  return h;
}
function cardTile(c, opt = {}) {
  const hits = opt.hits || new Set();
  const toks = opt.toks || [];
  const abs = c.ab.map((a, i) => {
    const cls = a.src === 'バースト' ? 'burst' : a.src === '特殊' ? 'sp' : '';
    const tags = a.fx.map(f => `<span class="tag o${esc(f.o || '')}">${esc(tagTxt(f))}</span>`)
      .concat(a.costs.map(x => `<span class="tag">コスト:${esc(x)}</span>`)).join('');
    return `<div class="ab ${cls} ${hits.has(i) ? 'hit' : ''}"><span class="tm">${esc(a.src === '本体' ? a.t : a.src === '特殊' ? a.t : 'バースト')}</span>${hl(a.text, toks)}${tags ? `<div class="tags">${tags}</div>` : ''}</div>`;
  }).join('');
  const roles = c.roles.map(r => `<span class="role">${esc(r)}</span>`).join('');
  return `<article class="card ${colClass(c)}"${multiStyle(c)}>
    <div class="ch"><div class="cost">${esc(costTxt(c))}</div>
      <div class="cn"><div class="nm">${hl(c.name, toks)}</div>
        <div class="meta">${dots(c)}${esc(typeTxt(c))}${c.sp.length ? '｜' + esc(c.sp.join('/')) : ''}${c.aura.length ? '｜' + esc(c.aura.join('・')) : ''}</div>
        <div class="meta">${esc(c.set)}・${esc(c.rar)}・${esc(c.id)}</div></div>
      ${c.pow != null ? `<div class="pb">${esc(c.pow)}<small>パワー</small>${c.brk ? esc(c.brk) + '<small>ブレイク</small>' : ''}</div>` : ''}
    </div>
    <div class="abs">${abs || '<div class="ab">（効果なし）</div>'}</div>
    <div class="grs">${badge(gradeOf(c), 'メイン', !!MY[c.id])}${c.gl !== '-' ? badge(c.gl, 'ライフ') : '<span class="seglab">バースト効果なし</span>'}${rateBlock(c)}</div>
    <div class="cf"><div class="roles">${roles}</div>
      <button class="ghost small" data-syn="${esc(c.id)}">シナジー</button>
      <button class="small" data-add="${esc(c.id)}">＋デッキ</button></div>
  </article>`;
}

// ------------------------------------------------------------ 検索
const S = Object.assign({q:'', same:true, conds:[], f:{}, sort:'dex', tags:true}, store.get('td-search', {}));
const normQ = s => s.replace(/[Ａ-Ｚａ-ｚ０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0)).replace(/　/g, ' ').trim();
const sentences = t => t.split(/。|▶|■/).filter(Boolean);

function fxMatch(a, f, cond) {
  if (cond.a === 'g:removal' ? !REMOVAL.includes(f.a) : f.a !== cond.a) return false;
  if (cond.o && cond.o.length && !cond.o.includes(f.o)) return false;
  if (cond.s && cond.s.length && !cond.s.includes(f.s)) return false;
  return true;
}
function abMatch(a, cond) {
  if (cond.src && cond.src.length && !cond.src.includes(a.src)) return false;
  if (cond.t && a.t !== cond.t) return false;
  if (!cond.a) return true;
  if (cond.a.startsWith('cost:')) return a.costs.includes(cond.a.slice(5));
  return a.fx.some(f => fxMatch(a, f, cond));
}
function filterPass(c, f) {
  const has = (k) => f[k] && f[k].length;
  if (has('set') && !f.set.includes(c.set)) return false;
  if (has('col')) {
    const ok = f.col.some(x => x === '多色' ? c.col.length > 1 : x === '無色' ? !c.col.some(y => COLORS.includes(y)) : c.col.includes(x));
    if (!ok) return false;
    if (f.colOnly && c.col.some(y => COLORS.includes(y) && !f.col.includes(y))) return false;
  }
  if (has('type') && !f.type.includes(c.type)) return false;
  if (has('sub') && !f.sub.includes(c.sub || 'なし')) return false;
  if (has('rar') && !f.rar.includes(c.rar)) return false;
  if (has('sp') && !f.sp.some(x => c.sp.includes(x))) return false;
  if (has('kw') && !f.kw.every(x => c.kw.includes(x) || c.aura.includes(x))) return false;
  if (has('role') && !f.role.every(x => c.roles.includes(x))) return false;
  if (has('gm') && !f.gm.includes(gradeOf(c))) return false;
  if (has('gl') && !f.gl.includes(c.gl)) return false;
  if (f.cmin !== '' && f.cmin != null && (c.cost == null || c.cost < +f.cmin)) return false;
  if (f.cmax !== '' && f.cmax != null && (c.cost == null || c.cost > +f.cmax)) return false;
  return true;
}
function textMatch(c, q, same) {
  const toks = q.split(/\s+/).filter(Boolean);
  const pos = toks.filter(t => !t.startsWith('-')), neg = toks.filter(t => t.startsWith('-') && t.length > 1).map(t => t.slice(1));
  const all = [c.name, c.ruby, c.sp.join(' '), c.type, c.sub, c.aura.join(' '), ...c.ab.map(a => a.text)].join(' ');
  if (neg.some(t => all.includes(t))) return null;
  if (!pos.length) return {hits: new Set(), toks: []};
  const hits = new Set();
  const head = [c.name, c.ruby, c.sp.join(' '), c.type, c.sub, c.aura.join(' ')].join(' ');
  if (pos.every(t => head.includes(t))) return {hits, toks: pos};
  if (same) {
    c.ab.forEach((a, i) => { if (sentences(a.text).some(s => pos.every(t => s.includes(t) || head.includes(t)))) hits.add(i); });
    return hits.size ? {hits, toks: pos} : null;
  }
  if (!pos.every(t => all.includes(t))) return null;
  c.ab.forEach((a, i) => { if (pos.some(t => a.text.includes(t))) hits.add(i); });
  return {hits, toks: pos};
}
function runSearch() {
  const q = normQ(S.q);
  const out = [];
  for (const c of CARDS) {
    if (!filterPass(c, S.f)) continue;
    const tm = textMatch(c, q, S.same);
    if (!tm) continue;
    let ok = true;
    const hits = new Set(tm.hits);
    for (const cond of S.conds) {
      if (!cond.a && !cond.t && !(cond.src && cond.src.length)) continue;
      const idx = c.ab.map((a, i) => abMatch(a, cond) ? i : -1).filter(i => i >= 0);
      if (!idx.length) { ok = false; break; }
      idx.forEach(i => hits.add(i));
    }
    if (ok) out.push({c, hits, toks: tm.toks});
  }
  const k = S.sort, num = v => v == null ? -1 : +v;
  const cmp = {
    dex: () => 0,
    cost: (a, b) => num(a.c.cost) - num(b.c.cost),
    'cost-d': (a, b) => num(b.c.cost) - num(a.c.cost),
    'pow-d': (a, b) => num(b.c.pow) - num(a.c.pow),
    'bs-d': (a, b) => b.c.rl - a.c.rl,
    'rm-d': (a, b) => myMain(b.c) - myMain(a.c),
    name: (a, b) => (a.c.ruby || a.c.name).localeCompare(b.c.ruby || b.c.name, 'ja'),
  }[k] || (() => 0);
  out.sort(cmp);
  return out;
}
let shown = 60, lastRes = [];
function renderResults(reset = true) {
  if (reset) { shown = 60; lastRes = runSearch(); }
  const r = lastRes;
  $('#resCount').innerHTML = `${r.length}<small> 枚 / ${CARDS.length}</small>`;
  $('#results').className = 'grid' + (S.tags ? '' : ' notags');
  $('#results').innerHTML = r.length ? r.slice(0, shown).map(x => cardTile(x.c, x)).join('') : '<p class="empty">条件に合うカードがありません。条件を減らしてみてください。</p>';
  $('#more').hidden = r.length <= shown;
  store.set('td-search', S);
}
function optList(sel) {
  return ACTION_GROUPS.map(([g, list]) => `<optgroup label="${esc(g)}">${list.map(x => {
    const [v, l] = Array.isArray(x) ? x : [x, ALABEL[x] || x];
    return `<option value="${esc(v)}" ${v === sel ? 'selected' : ''}>${esc(l)}</option>`;
  }).join('')}</optgroup>`).join('');
}
const seg = (key, i, opts, vals) => `<span class="seg" data-k="${key}" data-i="${i}">${opts.map(([v, l]) => `<button type="button" data-v="${esc(v)}" class="${(vals || []).includes(v) ? 'on' : ''}" aria-pressed="${(vals || []).includes(v)}">${esc(l)}</button>`).join('')}</span>`;
function renderConds() {
  if (!S.conds.length) S.conds.push({a:'', o:[], s:[], src:[], t:''});
  $('#conds').innerHTML = S.conds.map((cd, i) => {
    const owned = !cd.a || cd.a === 'g:removal' || OWNED.has(cd.a);
    return `<div class="cond">
      <select data-ci="${i}" data-f="a" aria-label="動作"><option value="">（動作を選ぶ）</option>${optList(cd.a)}</select>
      ${owned && !(cd.a || '').startsWith('cost:') ? `<span class="seglab">誰の</span>${seg('o', i, OWNERS, cd.o)}<span class="seglab">範囲</span>${seg('s', i, SCOPES, cd.s)}` : ''}
      <span class="seglab">能力</span>${seg('src', i, SRCS, cd.src)}
      <select data-ci="${i}" data-f="t" aria-label="タイミング"><option value="">タイミング：どれでも</option>${TIMINGS.map(t => `<option ${t === cd.t ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select>
      ${S.conds.length > 1 || cd.a ? `<button class="ghost small" data-delc="${i}" aria-label="この条件を消す">×</button>` : ''}
    </div>`;
  }).join('');
}
const FILTERS = () => {
  const kws = [...new Set(CARDS.flatMap(c => c.kw.concat(c.aura)))].sort((a, b) => a.localeCompare(b, 'ja'));
  const roles = [...new Set(CARDS.flatMap(c => c.roles))];
  return [
    ['set', 'セット', ['ブレイズ', 'ファントム']],
    ['col', '色', COLORS.concat(['多色', '無色'])],
    ['type', 'タイプ', ['ユニット', 'スペル', 'シャドーユニット', 'シャドースペル']],
    ['sub', 'サブタイプ', ['ショット', '設置', '装備', 'なし']],
    ['gm', 'メイン評価', ['S', 'A', 'B', 'C', 'D']],
    ['gl', 'ライフ評価', ['S', 'A', 'B', 'C', 'D', '-']],
    ['rar', 'レアリティ', ['エピック', 'レジェンド', 'レア', 'アンコモン', 'コモン']],
    ['sp', '種族', SPECIES],
    ['role', '役割', roles],
    ['kw', 'キーワード', kws],
  ];
};
function renderFilters() {
  const f = S.f;
  $('#filterBody').innerHTML = FILTERS().map(([k, l, vals]) => `<div class="fgrp"><b>${esc(l)}</b>${vals.map(v =>
    `<span class="chip ${k === 'col' ? 'c' + esc(v) : ''} ${(f[k] || []).includes(v) ? 'on' : ''}" role="button" tabindex="0" data-fk="${k}" data-fv="${esc(v)}">${esc(v)}</span>`).join('')}
    ${k === 'col' ? `<label class="chk"><input type="checkbox" id="colOnly" ${f.colOnly ? 'checked' : ''}> 選んだ色だけ（他の色を含まない）</label>` : ''}</div>`).join('')
    + `<div class="fgrp"><b>コスト</b><input type="number" id="cmin" min="0" max="20" value="${esc(f.cmin ?? '')}" aria-label="最小コスト"> 〜 <input type="number" id="cmax" min="0" max="20" value="${esc(f.cmax ?? '')}" aria-label="最大コスト"></div>`;
  const n = Object.entries(f).filter(([k, v]) => Array.isArray(v) ? v.length : (v !== '' && v != null && v !== false)).length;
  $('#filterSummary').textContent = n ? `${n}項目を指定中` : '';
}
function bindSearch() {
  $('#q').value = S.q; $('#sameSent').checked = S.same; $('#sort').value = S.sort; $('#showTags').checked = S.tags;
  $('#q').addEventListener('input', e => { S.q = e.target.value; renderResults(); });
  $('#sameSent').addEventListener('change', e => { S.same = e.target.checked; renderResults(); });
  $('#sort').addEventListener('change', e => { S.sort = e.target.value; renderResults(); });
  $('#showTags').addEventListener('change', e => { S.tags = e.target.checked; renderResults(false); });
  $('#more').addEventListener('click', () => { shown += 60; renderResults(false); });
  $('#addCond').addEventListener('click', () => { S.conds.push({a:'', o:[], s:[], src:[], t:''}); renderConds(); });
  $('#resetSearch').addEventListener('click', () => { S.q = ''; S.conds = []; S.f = {}; $('#q').value = ''; renderConds(); renderFilters(); renderResults(); });
  $('#presets').innerHTML = PRESETS.map(([l], i) => `<button class="ghost" data-pre="${i}">${esc(l)}</button>`).join('');
  $('#presets').addEventListener('click', e => {
    const b = e.target.closest('[data-pre]'); if (!b) return;
    const p = PRESETS[+b.dataset.pre][1];
    S.conds = [Object.assign({a:'', o:[], s:[], src:[], t:''}, JSON.parse(JSON.stringify(p)))];
    renderConds(); renderResults();
  });
  $('#conds').addEventListener('change', e => {
    const el = e.target.closest('[data-ci]'); if (!el) return;
    const cd = S.conds[+el.dataset.ci]; cd[el.dataset.f] = el.value;
    if (el.dataset.f === 'a') { cd.o = []; cd.s = []; }
    renderConds(); renderResults();
  });
  $('#conds').addEventListener('click', e => {
    const d = e.target.closest('[data-delc]');
    if (d) { S.conds.splice(+d.dataset.delc, 1); renderConds(); renderResults(); return; }
    const b = e.target.closest('.seg button'); if (!b) return;
    const sg = b.parentElement, cd = S.conds[+sg.dataset.i], k = sg.dataset.k, v = b.dataset.v;
    cd[k] = cd[k] || [];
    cd[k] = cd[k].includes(v) ? cd[k].filter(x => x !== v) : cd[k].concat(v);
    renderConds(); renderResults();
  });
  const fb = $('#filterBody');
  const tog = el => {
    const k = el.dataset.fk, v = el.dataset.fv; S.f[k] = S.f[k] || [];
    S.f[k] = S.f[k].includes(v) ? S.f[k].filter(x => x !== v) : S.f[k].concat(v);
    renderFilters(); renderResults();
  };
  fb.addEventListener('click', e => { const el = e.target.closest('[data-fk]'); if (el) tog(el); });
  fb.addEventListener('keydown', e => { const el = e.target.closest('[data-fk]'); if (el && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); tog(el); } });
  fb.addEventListener('change', e => {
    if (e.target.id === 'colOnly') S.f.colOnly = e.target.checked;
    if (e.target.id === 'cmin') S.f.cmin = e.target.value;
    if (e.target.id === 'cmax') S.f.cmax = e.target.value;
    renderFilters(); renderResults();
  });
}

// ------------------------------------------------------------ シナジー
const SYN = META.syn;
const synLabel = t => (SYN[t] || [t])[0];
const synDesc = t => (SYN[t] || [t, ''])[1];
// a が欲しいものを b が供給する + b が欲しいものを a が供給する
function synergy(a, b) {
  if (a.id === b.id) return {s: 0, why: []};
  const why = [];
  let s = 0;
  for (const t in a.W) if (b.P[t]) { const v = a.W[t] * b.P[t]; s += v; why.push({t, d: 'in', v}); }
  for (const t in b.W) if (a.P[t]) { const v = b.W[t] * a.P[t] * 0.8; s += v; why.push({t, d: 'out', v}); }
  why.sort((x, y) => y.v - x.v);
  return {s, why};
}
function whyText(a, b, why) {
  return why.slice(0, 3).map(w => w.d === 'in'
    ? `<b>${esc(a.name)}</b>が欲しい<b>${esc(synLabel(w.t))}</b>を供給`
    : `<b>${esc(b.name)}</b>が欲しい<b>${esc(synLabel(w.t))}</b>をこのカードが供給`).join('／');
}
const SY = Object.assign({id: '', sameSet: true, colMode: 'share', n: 40, burst: false}, store.get('td-syn', {}));
function renderSynergy() {
  const a = BY.get(SY.id);
  store.set('td-syn', SY);
  if (!a) return;
  $('#synQ').value = a.name;
  const chips = (obj) => Object.entries(obj).sort((x, y) => y[1] - x[1]).filter(([t, v]) => v >= 1)
    .map(([t]) => `<span class="chip" title="${esc(synDesc(t))}">${esc(synLabel(t))}</span>`).join(' ') || '<span class="seglab">特になし</span>';
  let list = CARDS.filter(b => b.id !== a.id);
  if (SY.sameSet) list = list.filter(b => b.set === a.set);
  const ac = a.col.filter(x => COLORS.includes(x));
  if (SY.colMode === 'share' && ac.length) list = list.filter(b => !b.col.some(x => COLORS.includes(x)) || b.col.some(x => ac.includes(x)) || b.type.startsWith('シャドー'));
  const scored = list.map(b => Object.assign({b}, synergy(a, b))).filter(x => x.s > 0).sort((x, y) => y.s - x.s).slice(0, SY.n);
  const max = scored.length ? scored[0].s : 1;
  $('#synBody').innerHTML = `<div class="synhead">${cardTile(a)}
    <div class="needs"><h3>このカードが欲しいもの</h3><p>${chips(a.W)}</p>
      <h3>このカードが供給するもの</h3><p>${chips(a.P)}</p>
      <p>点数＝「欲しいもの」×相手の「供給するもの」の重みの合計（逆向きは0.8倍）。重みは効果文の機械的な判定なので、目安として使ってください。</p></div></div>
    <div class="synopts">
      <label class="chk"><input type="checkbox" id="synSame" ${SY.sameSet ? 'checked' : ''}> 同じセット（${esc(a.set)}）だけ</label>
      <label>色 <select id="synCol"><option value="share" ${SY.colMode === 'share' ? 'selected' : ''}>共通の色・無色・シャドーだけ</option><option value="all" ${SY.colMode === 'all' ? 'selected' : ''}>すべての色</option></select></label>
      <label>表示 <select id="synN">${[20, 40, 80, 200].map(n => `<option ${n === SY.n ? 'selected' : ''}>${n}</option>`).join('')}</select> 件</label>
    </div>
    <div class="slist">${scored.length ? scored.map(x => synRow(a, x, max)).join('') : '<p class="empty">はっきり噛み合うカードは見つかりませんでした。「すべての色」や他のセットも試してください。</p>'}</div>`;
}
function synRow(a, x, max) {
  const b = x.b;
  return `<div class="srow ${colClass(b)}">
    <div class="score">${x.s.toFixed(1)}<small>点</small></div>
    <div><div class="nm" data-syn="${esc(b.id)}">${esc(b.name)}</div>
      <div class="why">${dots(b)}C${esc(costTxt(b))}・${esc(typeTxt(b))}${b.sp.length ? '・' + esc(b.sp.join('/')) : ''}</div>
      <div class="why">${whyText(a, b, x.why)}</div>
      <details><summary>効果を見る</summary>${b.ab.map(ab => `<div class="ab"><span class="tm">${esc(ab.src === '本体' ? ab.t : ab.src === '特殊' ? ab.t : 'バースト')}</span>${esc(ab.text)}</div>`).join('')}</details>
      <div class="bar" style="width:${Math.max(4, x.s / max * 100)}%"></div></div>
    <div class="acts"><button class="small" data-add="${esc(b.id)}">＋デッキ</button></div>
  </div>`;
}
function openSynergy(id) { SY.id = id; location.hash = 'synergy'; renderSynergy(); window.scrollTo(0, 0); }

// ------------------------------------------------------------ 候補リスト（名前入力）
function suggestBox(input, box, onPick, filter) {
  let sel = -1, items = [];
  const draw = () => {
    const q = normQ(input.value);
    if (!q) { box.innerHTML = ''; return; }
    items = CARDS.filter(c => (c.name.includes(q) || c.ruby.includes(q) || c.id.includes(q)) && (!filter || filter(c))).slice(0, 30);
    sel = items.length ? 0 : -1;
    box.innerHTML = items.map((c, i) => `<div data-i="${i}" class="${i === sel ? 'sel' : ''}">${dots(c)}${esc(c.name)}<small>${esc(c.set)}・C${esc(costTxt(c))}</small></div>`).join('');
  };
  input.addEventListener('input', draw);
  input.addEventListener('focus', draw);
  input.addEventListener('keydown', e => {
    if (!items.length) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault(); sel = (sel + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      [...box.children].forEach((d, i) => d.classList.toggle('sel', i === sel));
    } else if (e.key === 'Enter' && sel >= 0) { e.preventDefault(); onPick(items[sel]); box.innerHTML = ''; }
    else if (e.key === 'Escape') box.innerHTML = '';
  });
  box.addEventListener('mousedown', e => { const d = e.target.closest('[data-i]'); if (d) { e.preventDefault(); onPick(items[+d.dataset.i]); box.innerHTML = ''; } });
  input.addEventListener('blur', () => setTimeout(() => box.innerHTML = '', 150));
}

// ------------------------------------------------------------ デッキ
const D = Object.assign({set: '', cards: []}, store.get('td-deck', {}));
D.cards = D.cards.filter(x => BY.has(x.id));
const saveDeck = () => store.set('td-deck', D);
const isEpic = c => c.rk === '1E';
function addToDeck(id, zone) {
  const c = BY.get(id); if (!c) return;
  D.cards.push({id, zone: zone || (isEpic(c) ? 'epic' : 'rest')});
  saveDeck(); updateCount(); toast(`${c.name} をデッキ画面に追加`);
  if (curTab() === 'deck') renderDeck();
}
function updateCount() { $('#poolCount').textContent = D.cards.length || ''; }
function mainColors() {
  const cnt = {};
  for (const x of D.cards) if (x.zone !== 'epic') for (const col of BY.get(x.id).col) if (COLORS.includes(col)) cnt[col] = (cnt[col] || 0) + 1 / BY.get(x.id).col.length;
  return Object.entries(cnt).sort((a, b) => b[1] - a[1]);
}
function pickScore(c, pool, top2) {
  let s = 0, why = [];
  const agg = {};
  for (const p of pool) {
    const r = synergy(p, c);
    if (r.s > 0) { s += r.s; for (const w of r.why) agg[w.t] = (agg[w.t] || 0) + w.v; }
  }
  s = pool.length ? s / Math.sqrt(pool.length) : 0;
  const cc = c.col.filter(x => COLORS.includes(x));
  let colFit = 0;
  if (c.type.startsWith('シャドー') || !cc.length) colFit = 1;
  else if (top2.length) colFit = cc.every(x => top2.includes(x)) ? 2 : cc.some(x => top2.includes(x)) ? 0.8 : -1;
  // 強さ：メイン評価（色が合わないなら半分）とライフ評価の高いほう寄り
  const power = myMain(c) * (colFit < 0 ? 0.5 : 1);
  const life = Math.max(0, c.rl) * 0.4;
  why = Object.entries(agg).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([t]) => synLabel(t));
  return {s: 0.5 * s + colFit + 1.5 * power + life, syn: s, colFit, power, life, why};
}
function deckRow(x, i) {
  const c = BY.get(x.id);
  const zb = (z, l) => `<button class="${x.zone === z ? 'on' : ''}" data-zone="${z}" data-di="${i}">${l}</button>`;
  return `<div class="dl ${colClass(c)}"><div class="cost">${esc(costTxt(c))}</div>
    <div><div class="nm" data-syn="${esc(c.id)}">${esc(c.name)}</div><div class="meta">${dots(c)}${esc(typeTxt(c))}・メイン${esc(gradeOf(c))}・ライフ${esc(c.gl)}</div></div>
    <div class="acts">${isEpic(c) ? zb('epic', 'エピック') : zb('main', 'メイン') + zb('life', 'ライフ')}${zb('rest', '保留')}<button data-del="${i}" aria-label="削除">×</button></div></div>`;
}
function hbars(rows, max) {
  return rows.map(([l, v, cls]) => `<div class="hb"><span>${esc(l)}</span><i class="${esc(cls || '')}" style="width:${max ? v / max * 100 : 0}%"></i><span>${esc(v)}</span></div>`).join('');
}
function renderDeck() {
  $('#deckSet').value = D.set;
  const zones = {main: [], life: [], epic: [], rest: []};
  D.cards.forEach((x, i) => (zones[x.zone] || zones.rest).push([x, i]));
  const byCost = (a, b) => (BY.get(a[0].id).cost ?? 99) - (BY.get(b[0].id).cost ?? 99);
  for (const z in zones) {
    zones[z].sort(byCost);
    $('#deck' + z[0].toUpperCase() + z.slice(1)).innerHTML = zones[z].map(([x, i]) => deckRow(x, i)).join('') || '<div class="empty">（なし）</div>';
  }
  const tgt = {main: 23, life: 16, epic: 1};
  const nm = (z) => `${zones[z].length}${tgt[z] ? ' / ' + tgt[z] : ''}`;
  $('#mainN').innerHTML = `<span class="${zones.main.length === 23 ? 'ok' : ''}">${nm('main')}</span>`;
  $('#lifeN').innerHTML = `<span class="${zones.life.length === 16 ? 'ok' : ''}">${nm('life')}</span>`;
  $('#epicN').innerHTML = `<span class="${zones.epic.length === 1 ? 'ok' : ''}">${nm('epic')}</span>`;
  $('#restN').textContent = zones.rest.length;
  // 統計
  const main = zones.main.map(([x]) => BY.get(x.id)), life = zones.life.map(([x]) => BY.get(x.id));
  const colCnt = COLORS.map(col => [col, main.filter(c => c.col.includes(col)).length, col]);
  const curve = [[0, 1], [2, 2], [3, 3], [4, 4], [5, 5], [6, 6], [7, 99]].map(([lo, hi]) => [hi === 99 ? '7+' : lo === 0 ? '0-1' : String(lo), main.filter(c => c.cost != null && c.cost >= lo && c.cost <= hi).length]);
  curve.push(['S/X', main.filter(c => c.cost == null).length]);
  const roleNames = ['除去', '全体除去', 'ドロー・回収', 'カウンター', 'カラー加速'];
  const roleCnt = roleNames.map(r => [r, main.filter(c => c.roles.includes(r)).length]);
  const types = ['ユニット', 'スペル', 'シャドーユニット', 'シャドースペル'].map(t => [t.replace('シャドー', 'S'), main.filter(c => c.type === t).length]);
  const lifeAvg = life.length ? (life.reduce((s, c) => s + c.rl, 0) / life.length).toFixed(2) : '-';
  const mainAvg = main.length ? (main.reduce((s, c) => s + myMain(c), 0) / main.length).toFixed(2) : '-';
  const voids = life.filter(c => c.bs < 0).length;
  const mc = mainColors().slice(0, 2).map(x => x[0]);
  $('#deckStats').innerHTML = `
    <div class="stat"><h3>メインの強さ</h3><div class="big">${esc(mainAvg)}<small> 平均（カード何枚分）</small></div>
      <p class="seglab">${'SABCD'.split('').map(g => `${g} ${main.filter(c => gradeOf(c) === g).length}`).join('・')}</p></div>
    <div class="stat"><h3>枚数</h3><div class="big">${D.cards.length}<small> 枚（ドラフトは39枚）</small></div>
      <p class="seglab">メイン ${zones.main.length}/23・ライフ ${zones.life.length}/16・エピック ${zones.epic.length}/1</p></div>
    <div class="stat"><h3>メインの色 <small>（2色が目安）</small></h3>${hbars(colCnt, Math.max(1, ...colCnt.map(x => x[1])))}
      <p class="seglab">プールの主な色：${esc(mc.join('・') || '-')}</p></div>
    <div class="stat"><h3>メインのコスト</h3>${hbars(curve, Math.max(1, ...curve.map(x => x[1])))}</div>
    <div class="stat"><h3>メインの中身</h3>${hbars(types.concat(roleCnt), Math.max(1, ...types.concat(roleCnt).map(x => x[1])))}</div>
    <div class="stat"><h3>ライフデッキ</h3><div class="big">${esc(lifeAvg)}<small> 平均ライフ評価</small></div>
      <p class="seglab">${voids ? `<span class="ng">自分がダメージを受けるカード ${voids}枚</span>` : 'SABCD'.split('').map(g => `${g} ${life.filter(c => c.gl === g).length}`).join('・') + `・バースト効果なし ${life.filter(c => c.gl === '-').length}`}</p></div>`;
  // 次のピック候補
  const pool = D.cards.map(x => BY.get(x.id));
  const inPool = new Set(D.cards.map(x => x.id));
  let cand = CARDS.filter(c => !isEpic(c) && (!D.set || c.set === D.set));
  const top2 = mainColors().slice(0, 2).map(x => x[0]);
  const sc = cand.map(c => Object.assign({c}, pickScore(c, pool, top2))).sort((a, b) => b.s - a.s).slice(0, 30);
  $('#pickSugg').innerHTML = pool.length ? sc.map(x => `<div class="srow ${colClass(x.c)}"><div class="score">${x.s.toFixed(1)}<small>点</small></div>
     <div><div class="nm" data-syn="${esc(x.c.id)}">${esc(x.c.name)}${inPool.has(x.c.id) ? ' <small>（取得済み）</small>' : ''}</div>
       <div class="why">${dots(x.c)}C${esc(costTxt(x.c))}・${esc(typeTxt(x.c))}・${esc(x.c.rar)}</div>
       <div class="why">シナジー ${x.syn.toFixed(1)}${x.why.length ? '（' + esc(x.why.join('・')) + '）' : ''}・色 ${x.colFit > 0 ? '+' : ''}${x.colFit}・強さ ${esc(gradeOf(x.c))}（+${(1.5 * x.power).toFixed(1)}）・ライフ +${x.life.toFixed(1)}</div></div>
     <div class="acts"><button class="small" data-add="${esc(x.c.id)}">＋デッキ</button></div></div>`).join('')
    : '<p class="empty">ピックしたカードを追加すると、プール全体と噛み合うカード・色が合うカード・カードの強さ（評価）・ライフ評価から次の候補を出します。</p>';
}
function autoLife() {
  const top2 = mainColors().slice(0, 2).map(x => x[0]);
  const cand = D.cards.map((x, i) => ({x, i, c: BY.get(x.id)})).filter(o => o.x.zone !== 'epic' && !isEpic(o.c));
  const offColor = c => c.col.some(x => COLORS.includes(x)) && !c.col.some(x => top2.includes(x));
  // ライフ向き＝ライフ評価 − メインで使ったときの価値（メインの色でないカードはメインで使えないので0）
  cand.forEach(o => o.v = o.c.rl - (offColor(o.c) ? 0 : 0.8 * myMain(o.c)));
  cand.sort((a, b) => b.v - a.v);
  // メイン23枚を優先し、余りをライフへ（39枚そろえばちょうど16枚）
  const nLife = Math.max(0, Math.min(16, cand.length - 23));
  cand.forEach((o, k) => o.x.zone = k < nLife ? 'life' : 'main');
  saveDeck(); renderDeck();
  toast(cand.length >= 39 ? 'ライフに16枚、残りをメインに振り分けました' : `まだ${cand.length}枚なので、ライフは${nLife}枚（メイン23枚を優先）`);
}
function deckText() {
  const z = {main: 'メイン', life: 'ライフ', epic: 'エピック', rest: '保留'};
  const lines = [];
  for (const k of Object.keys(z)) {
    const cnt = {};
    D.cards.filter(x => x.zone === k).forEach(x => cnt[x.id] = (cnt[x.id] || 0) + 1);
    for (const id in cnt) lines.push(`${z[k]}: ${BY.get(id).name} x${cnt[id]}`);
  }
  return lines.join('\n');
}
function importText(t) {
  const zmap = {メイン: 'main', ライフ: 'life', エピック: 'epic', 保留: 'rest'};
  let n = 0, miss = [];
  for (let line of t.split(/\r?\n/)) {
    line = line.trim(); if (!line) continue;
    let zone = '', m = line.match(/^(メイン|ライフ|エピック|保留)\s*[:：]\s*(.*)$/);
    if (m) { zone = zmap[m[1]]; line = m[2]; }
    let k = 1; m = line.match(/^(.*?)\s*[x×*]\s*(\d+)$/);
    if (m) { line = m[1]; k = +m[2]; }
    const c = CARDS.find(c => c.name === line) || CARDS.find(c => c.name.includes(line));
    if (!c) { miss.push(line); continue; }
    for (let j = 0; j < k; j++) D.cards.push({id: c.id, zone: zone || (isEpic(c) ? 'epic' : 'rest')});
    n += k;
  }
  saveDeck(); updateCount(); renderDeck();
  toast(`${n}枚を読み込みました` + (miss.length ? `（見つからない：${miss.slice(0, 3).join('、')}）` : ''));
}
function bindDeck() {
  suggestBox($('#deckQ'), $('#deckList'), c => { addToDeck(c.id); $('#deckQ').value = ''; });
  $('#deckSet').addEventListener('change', e => { D.set = e.target.value; saveDeck(); renderDeck(); });
  $('#autoLife').addEventListener('click', autoLife);
  $('#copyDeck').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(deckText()); toast('コピーしました'); }
    catch (e) { $('#importText').value = deckText(); $('#importBox').hidden = false; toast('コピーできないので表示しました'); }
  });
  $('#importDeck').addEventListener('click', () => { $('#importText').value = ''; $('#importBox').hidden = false; $('#importText').focus(); });
  $('#importCancel').addEventListener('click', () => $('#importBox').hidden = true);
  $('#importOk').addEventListener('click', () => { importText($('#importText').value); $('#importBox').hidden = true; });
  let armed = false;
  $('#clearDeck').addEventListener('click', e => {
    if (!armed) { armed = true; e.target.textContent = 'もう一度押すと消えます'; setTimeout(() => { armed = false; e.target.textContent = '全部消す'; }, 3000); return; }
    D.cards = []; saveDeck(); updateCount(); renderDeck(); armed = false; e.target.textContent = '全部消す';
  });
  $('#v-deck').addEventListener('click', e => {
    const z = e.target.closest('[data-zone]');
    if (z) { D.cards[+z.dataset.di].zone = z.dataset.zone; saveDeck(); renderDeck(); return; }
    const d = e.target.closest('[data-del]');
    if (d) { D.cards.splice(+d.dataset.del, 1); saveDeck(); updateCount(); renderDeck(); }
  });
}

// ------------------------------------------------------------ タブ
const TABS = ['search', 'synergy', 'deck', 'help'];
const curTab = () => TABS.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'search';
function route() {
  const t = curTab();
  for (const x of TABS) { $('#v-' + x).hidden = x !== t; }
  document.querySelectorAll('.tabs a').forEach(a => a.classList.toggle('on', a.dataset.tab === t));
  if (t === 'synergy') renderSynergy();
  if (t === 'deck') renderDeck();
}
document.addEventListener('click', e => {
  const s = e.target.closest('[data-syn]'); if (s) { openSynergy(s.dataset.syn); return; }
  const a = e.target.closest('[data-add]'); if (a) { addToDeck(a.dataset.add); }
});
$('#synBody').addEventListener('change', e => {
  if (e.target.id === 'synSame') SY.sameSet = e.target.checked;
  if (e.target.id === 'synCol') SY.colMode = e.target.value;
  if (e.target.id === 'synN') SY.n = +e.target.value;
  renderSynergy();
});
suggestBox($('#synQ'), $('#synList'), c => openSynergy(c.id));
document.addEventListener('change', e => {
  const m = e.target.closest('[data-my]'); if (!m) return;
  if (m.value) MY[m.dataset.my] = m.value; else delete MY[m.dataset.my];
  store.set('td-my', MY); toast('自分の評価を保存しました（ピック候補にも使います）');
  route(); if (curTab() === 'search') renderResults(false);
});
window.addEventListener('hashchange', route);

bindSearch(); renderConds(); renderFilters(); renderResults(); bindDeck(); updateCount(); route();
}
