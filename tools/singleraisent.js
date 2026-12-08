// tools/singleraisedata.js の出力に NT のトリック（トライ側・レイズ側がディクレアラー：tNt・tNr）を足す
//   node tools/singleraisent.js 入力.jsonl 出力.jsonl
// p*.jsonl に NT のトリック（トライ側・レイズ側がディクレアラー）を追加 → q*.jsonl
const fs=require('fs');const E=require('../web/engine.js'),D=require('../web/ddsolve.js');
const SEATS=['N','E','S','W'],next=s=>SEATS[(SEATS.indexOf(s)+1)%4];
const toCards=deal=>{const o={};for(const s of SEATS){o[s]=[];for(const su of ['S','H','D','C'])for(const r of deal[s][su])o[s].push({suit:su,rank:r});}return o;};
(async()=>{const [inp,out]=process.argv.slice(2);const rows=fs.readFileSync(inp,'utf8').split('\n').filter(Boolean).map(JSON.parse);const L=[];
for(const r of rows){const C=toCards(E.pbnToDeal(r.pbn));r.tNt=13-await D.solve(C,[],next(r.trier),'NT');r.tNr=13-await D.solve(C,[],next(r.raiser),'NT');L.push(JSON.stringify(r));}
fs.writeFileSync(out,L.join('\n')+'\n');console.error('done',L.length);})();
