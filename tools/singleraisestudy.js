// シングルレイズ後のゲームトライ：スタイル1/2（と参考のショート優先・3M招待だけ）をバル・ノンバル別に比べる
//   node tools/singleraisestudy.js ディレクトリ（tools/singleraisedata.js の出力 p*.jsonl が入ったところ）
//   受け手の判断は「トライの種類×受け手の特徴」の表で半分の局から学び、残り半分で評価（2分割交差検証）
const fs=require('fs');const E=require('../web/engine.js');const SC=require('../web/score.js');
const imp=d=>Math.sign(d)*SC.imps(Math.abs(d));
const dir=process.argv[2]||'.';
const rows=fs.readdirSync(dir).filter(f=>/^p\d\.jsonl$/.test(f)).flatMap(f=>fs.readFileSync(dir+'/'+f,'utf8').split('\n').filter(Boolean).map(JSON.parse));
const SUITS=['S','H','D','C'];const V={A:4,K:3,Q:2,J:1};
const pts=s=>[...s].reduce((t,c)=>t+(V[c]||0),0);
const deals=rows.map(r=>{
  const d=E.pbnToDeal(r.pbn);const T=E.evaluate(d[r.trier]),R=E.evaluate(d[r.raiser]);const M=r.M;
  const pLen=r.kind==='1M2M'?3:4; // トライする側が仮定する相手のサポート
  const weak=T.len[M]>=6&&T.top3(M)<=1?1.5:0;
  const s=T.dp(M,pLen)-weak;
  const fit=T.len[M]+R.len[M];
  const knows9=r.kind==='1M2M'?T.len[M]>=6:T.len[M]>=5; // 1m-1M-2Mは4枚サポート前提
  const side=SUITS.filter(x=>x!==M);
  const shorts=side.filter(x=>T.len[x]<=1).sort((a,b)=>T.len[a]-T.len[b]);
  // ヘルプ候補：3枚以上のサイドスート
  const helps=side.filter(x=>T.len[x]>=3).map(x=>{const hh=T.hand[x];const top=[...hh].filter(c=>'AKQ'.includes(c)).length;const p=pts(hh);
    // ルーザー数（概算：3枚目まで、A/K/Qが無い位置）
    const l3=hh.slice(0,3);let los=Math.min(3,T.len[x]);if(l3.includes('A'))los--;if(l3.includes('K')&&T.len[x]>=2)los--;if(l3.includes('Q')&&T.len[x]>=3)los--;
    return {x,p,top,los,len:T.len[x],desirable:p>=2&&p<=5&&top<=1||(p>=2&&p<=5&&hh.startsWith('AJ'))};});
  const Rf=x=>({hX:R.sHcp[x],akqX:pts(R.hand[x].replace(/J/g,'')),lenX:R.len[x],kqjX:pts(R.hand[x].replace(/A/g,''))});
  const base=R.dp(M,r.kind==='1M2M'?5:4);
  return {r,s,fit,knows9,shorts,helps,Rf,base,Rraw:R.rawHcp,Rtr:R.len[M],tM:r.tM,kind:r.kind,M};
});

const sc=(lv,t,vul,M)=>SC.scoreOf({level:lv,strain:M,doubled:0},t,vul);
const desOf=d=>d.helps.filter(h=>h.desirable).sort((a,b)=>b.los-a.los||b.len-a.len)[0]||null;
const worstOf=d=>[...d.helps].sort((a,b)=>b.los-a.los||b.len-a.len||a.p-b.p)[0]||null;
const bk=(v,cuts)=>cuts.filter(c=>v>=c).length;
// トライ（種類, スート）を決める。戻り値 null=トライなし（level 2 or 4）
function tryOf(d,st,T){
  if(d.s>=T.G)return {lv:4};if(d.s<T.B)return {lv:2};const inv=d.s>=T.I;const w=worstOf(d);
  if(st===0)return inv?{t:'3M',x:null,z:1}:{lv:2};
  if(st===1){if(inv)return w?{t:'H',x:w.x,z:1}:d.shorts.length?{t:'S',x:d.shorts[0],z:1}:{t:'3M',z:1};return d.shorts.length?{t:'S',x:d.shorts[0],z:0}:{lv:2};}
  if(!inv)return {lv:2};
  if(st===2){const de=desOf(d);if(de)return {t:'H',x:de.x,z:1,q:'d'};if(d.shorts.length)return {t:'S',x:d.shorts[0],z:1};return w?{t:'H',x:w.x,z:1,q:'w'}:{t:'3M',z:1};}
  if(st===3){if(d.shorts.length)return {t:'S',x:d.shorts[0],z:1};const de=desOf(d);if(de)return {t:'H',x:de.x,z:1,q:'d'};return w?{t:'H',x:w.x,z:1,q:'w'}:{t:'3M',z:1};}
}
// 受け手が見られる情報のキー
function key(d,tr,kind){const big=kind==='1M2M';const b=Math.floor(d.base-(big?0:5));const bb=Math.max(5,Math.min(10,b));
  if(tr.t==='3M')return `3M|${tr.z}|${bb}`;const f=d.Rf(tr.x);
  if(tr.t==='H')return `H${tr.q||''}|${tr.z}|${bb}|${bk(f.akqX,[2,4])}|${bk(f.lenX,[2,3,4])}`;
  return `S|${tr.z}|${bb}|${bk(f.kqjX,[1,3])}|${f.hX-f.kqjX>0?1:0}|${bk(f.lenX,[2,3])}`;}
// 細かいキーでデータが少ないときは粗いキーに戻す
const coarse=k=>k.split('|').slice(0,3).join('|');
function learn(set,st,T,vul,kind){const m={};for(const d of set){const tr=tryOf(d,st,T);if(tr.lv)continue;const g=imp(sc(4,d.tM,vul,d.M)-sc(3,d.tM,vul,d.M));for(const k of [key(d,tr,kind),coarse(key(d,tr,kind))]){(m[k]=m[k]||[0,0]);m[k][0]++;m[k][1]+=g;}}return m;}
function play(d,st,T,vul,kind,m){const tr=tryOf(d,st,T);if(tr.lv)return tr.lv;const k=key(d,tr,kind);let c=m[k];if(!c||c[0]<12)c=m[coarse(k)];return c&&c[1]>0?4:3;}
const res=(set,st,T,vul,kind,m)=>set.reduce((t,d)=>t+imp(sc(play(d,st,T,vul,kind,m),d.tM,vul,d.M)-sc(2,d.tM,vul,d.M)),0);
for(const kind of ['1M2M','1m1M2M']){const ds=deals.filter(d=>d.kind===kind);const F=[ds.filter((d,k)=>k%2===0),ds.filter((d,k)=>k%2===1)];const big=kind==='1M2M';
 for(const vul of [false,true]){
  const out={};
  for(const st of [0,1,2,3]){
   let best=null;
   for(const G of big?[17,17.5,18,18.5,19]:[12,12.5,13,13.5])for(const I of big?[15,15.5,16,16.5,17]:[10.5,11,11.5,12])for(const bd of st===1?[0.5,1,1.5,2]:[0]){if(I>=G)continue;const T={G,I,B:I-bd};
     // 交差検証
     let tot=0;const per=new Map();for(const f of [0,1]){const m=learn(F[f],st,T,vul,kind);for(const d of F[1-f])per.set(d,imp(sc(play(d,st,T,vul,kind,m),d.tM,vul,d.M)-sc(2,d.tM,vul,d.M)));}
     tot=[...per.values()].reduce((a,b)=>a+b,0);if(!best||tot>best.tot)best={tot,T,per};}
   out[st]=best;
  }
  console.log(`\n=== ${kind} ${vul?'バル':'ノンバル'} ${ds.length}局（受け手は表で学習、交差検証） 2M止まり比 IMP/局`);
  for(const st of [0,1,2,3])console.log(` ${['3M招待のみ','スタイル1','スタイル2','参考:ショート優先'][st]}: ${(out[st].tot/ds.length).toFixed(3)} G=${out[st].T.G} I=${out[st].T.I} B=${out[st].T.B}`);
  for(const [x,y] of [[1,2],[2,0],[1,0],[3,2]]){const diffs=ds.map(d=>out[x].per.get(d)-out[y].per.get(d));const mm=diffs.reduce((a,b)=>a+b,0)/diffs.length;const se=Math.sqrt(diffs.reduce((a,b)=>a+(b-mm)**2,0))/diffs.length;console.log(`  ${x}−${y}: ${mm.toFixed(4)} ±${se.toFixed(4)}`);}
 }}
