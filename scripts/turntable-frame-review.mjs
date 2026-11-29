export function renderFrameReview(report, imageDir) {
  const data = JSON.stringify({ ...report, imageDir }).replaceAll("<", "\\u003c");
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>转台成片逐帧回归</title><style>
*{box-sizing:border-box}body{margin:0;background:#f8faf9;color:#172d31;font:16px/1.5 system-ui,sans-serif}
main{max-width:1060px;margin:auto;padding:24px}h1{font-size:1.65rem;margin:0}h2{font-size:1.15rem;margin:0 0 12px}
p{margin:.55rem 0}select,button,input{font:inherit}button,select{padding:5px 9px}button:disabled{opacity:.4}
.bar{display:flex;align-items:center;gap:9px;flex-wrap:wrap;margin:12px 0}.layout{display:grid;grid-template-columns:minmax(200px,380px) 1fr;gap:24px}
.photo{position:relative;line-height:0;align-self:start}.photo img{width:100%;display:block}.photo svg{position:absolute;inset:0;height:100%;width:100%;pointer-events:none}[hidden]{display:none!important}
table{border-collapse:collapse;margin:10px 0}th,td{text-align:left;padding:4px 10px 4px 0;border-bottom:1px solid #cdd8d8}
.human{color:#097558}.detector{color:#a44c00}small{color:#45595a}a{color:#126566}
@media(max-width:680px){main{padding:12px}.layout{grid-template-columns:1fr}.photo{max-width:330px}table{font-size:.87rem}}
</style><main><h1>转台成片逐帧回归</h1>
<p id="overview"></p><small>帧号从 0 开始，时间取自最终 MP4。绿色实线为人工标注，橙色虚线为检测结果。待定帧独立统计。</small>
<div class="bar"><label>成片 <select id="clip"></select></label><label>筛选 <select id="filter"><option value="all">全部帧</option><option value="disagree">漏检或多报</option><option value="defect">人工确认有缺陷</option><option value="good">人工确认正常</option><option value="uncertain">人工待定</option></select></label></div>
<div class="bar"><button id="prev">上一帧</button><button id="next">下一帧</button><label>定位帧 <input id="pos" type="number" min="0" style="width:5rem"></label><input type="range" id="scrub" min="0" aria-label="按筛选范围浏览"><b id="frame"></b></div>
<div class="layout"><div class="photo"><img id="photo" alt="本地解码的成片帧"><svg id="overlay" viewBox="0 0 720 1280"></svg></div>
<section><h2 id="title"></h2><p id="note"></p><p class="human" id="human"></p><p class="detector" id="machine"></p><p id="mismatch"></p>
<a id="full" target="_blank" rel="noopener">打开原尺寸帧</a><p id="ref"></p><p id="start"></p><table><thead><tr><th>成片</th><th>命中</th><th>部分</th><th>漏检</th><th>误报帧</th><th>正常</th><th>待定</th></tr></thead><tbody id="summary"></tbody></table>
<a id="json">完整逐帧记录（JSON）</a></section></div></main>
<script id="report" type="application/json">${data}</script><script>
const report=JSON.parse(document.getElementById('report').textContent), el=id=>document.getElementById(id);
const clipNames={'box':'方盒','headphones-a':'耳机 1','headphones-b':'耳机 2','figure-a':'玩偶 · 28 日','figure-b':'玩偶 · 29 日 15:04','figure-c':'玩偶 · 29 日 16:41'};
const kinds={pinholes:'主体白孔或亮带',reflection:'脚下碎影','shadow-block':'阴影内矩形亮块','background-remnant':'轮廓外的背景残留'};
const outcomes={hit:'缺陷命中',partial:'部分缺陷命中',miss:'缺陷漏检',falseAlarm:'正常帧误报',clear:'正常帧无报警',uncertain:'人工待定'};
const showKinds=list=>list.map(x=>kinds[x]||x).join('、')||'无';
let clip,filtered=[],at=0;
const flagged=f=>f.missed.length||f.extra.length;
const frames=report.clips.flatMap(c=>c.frames), extraFrames=frames.filter(f=>f.extra.length);
el('overview').textContent=report.clips.length+' 条成片，共 '+frames.length+' 帧。确认有缺陷的帧中有 '+extraFrames.filter(f=>f.verdict==='defect').length+' 帧出现额外标记。检测分辨率 '+report.analysisWidth+' × '+report.analysisHeight+'，可打开原尺寸画面对照。';
el('json').href=report.imageDir+'/report.json';
for(const c of report.clips){
 const name=clipNames[c.name]||c.name;el('clip').add(new Option(name,c.name));
 const tr=document.createElement('tr');for(const value of [name,...['hit','partial','miss','falseAlarm','clear','uncertain'].map(k=>c.counts[k])]){const td=document.createElement('td');td.textContent=value;tr.append(td)}el('summary').append(tr);
}
function rect(box,color,dash){
 const [x,y,r,b]=box,a=document.createElementNS('http://www.w3.org/2000/svg','rect');
 for(const [k,v] of Object.entries({x,y,width:r-x,height:b-y,fill:'none',stroke:color,'stroke-width':4,'stroke-dasharray':dash||'none'}))a.setAttribute(k,v);
 el('overlay').append(a);
}
function draw(){
 const f=filtered[at];el('overlay').replaceChildren();el('prev').disabled=!f||at===0;el('next').disabled=!f||at===filtered.length-1;
 el('scrub').max=Math.max(0,filtered.length-1);el('scrub').value=at;el('scrub').disabled=!f;el('pos').max=clip.frames.length-1;el('pos').disabled=!f;
 for(const id of ['photo','full'])el(id).hidden=!f;
 if(!f){el('photo').removeAttribute('src');el('frame').textContent='没有符合条件的帧';for(const id of ['title','note','human','machine','ref','mismatch'])el(id).textContent='';return}
 const url='frames/'+clip.sha256+'/'+String(f.index).padStart(4,'0')+'.jpg';
 el('photo').src=url;el('full').href=url;el('pos').value=f.index;el('frame').textContent='#'+f.index+' · '+f.pts.toFixed(3)+' 秒';
 el('title').textContent=outcomes[f.outcome];el('note').textContent=f.note;
 el('human').textContent='人工标注　'+showKinds(f.issues.map(x=>x.kind));el('machine').textContent='检测结果　'+showKinds(f.findings.map(x=>x.kind));
 el('mismatch').textContent=flagged(f)?'漏检　'+showKinds(f.missed)+'　多报　'+showKinds(f.extra):'';
 el('ref').textContent=f.closestReference?'当前最相近的参考视角　'+f.closestReference:'';
 for(const i of f.issues)rect(i.box,'#008b63');for(const i of f.findings)rect(i.box,'#c45a00','12 6');
}
function select(){
 clip=report.clips.find(c=>c.name===el('clip').value);const filter=el('filter').value;
 const s=clip.startView;el('start').textContent='起始视角独立复核　'+s.note+'　自动判为'+(s.predictedMismatch?'偏离指定视角':'指定视角')+'。';
 filtered=clip.frames.filter(f=>filter==='all'||(filter==='disagree'?flagged(f):f.verdict===filter));at=0;draw();
}
function step(n){if(filtered.length){at=Math.max(0,Math.min(filtered.length-1,at+n));draw()}}
el('clip').onchange=el('filter').onchange=select;el('prev').onclick=()=>step(-1);el('next').onclick=()=>step(1);
el('scrub').oninput=e=>{at=Number(e.target.value);draw()};
el('pos').onchange=e=>{const n=Number(e.target.value),i=filtered.findIndex(f=>f.index>=n);at=i<0?Math.max(0,filtered.length-1):i;draw()};
document.addEventListener('keydown',e=>{if(['SELECT','INPUT'].includes(document.activeElement.tagName))return;if(e.key==='ArrowLeft')step(-1);if(e.key==='ArrowRight')step(1)});
el('clip').value=report.clips.find(c=>c.frames.some(f=>f.verdict==='defect'))?.name||report.clips[0].name;select();
</script></html>`;
}
