const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const plan = require('../extension/reflow-plan.js');
const fonts = require('../extension/reflow-fonts.js');
test('font subsets include only used families and actual Unicode characters',()=>{
  const face=(name,range)=>({getPropertyValue:prop=>prop==='font-family'?name:range});
  const used=new Set(['noto serif tc']);
  assert.equal(fonts.needed(face('"Noto Serif TC"','U+4E00-9FFF'),used,'中文字'),true);
  assert.equal(fonts.needed(face('Noto Serif TC','U+0-FF'),used,'中文字'),false);
  assert.equal(fonts.needed(face('Other Font','U+0-10FFFF'),used,'中文字'),false);
  assert.equal(fonts.needed(face('Noto Serif TC','U+4E??'),used,'一'),true);
  assert.equal(fonts.needed(face('Noto Serif TC','U+20000-2FFFF'),used,'𠮷'),true);
});
test('font resource pool preserves order and limits concurrent requests',async()=>{
  let active=0,maximum=0;
  const result=await fonts.pool([0,1,2,3,4,5,6,7],async item=>{
    maximum=Math.max(maximum,++active);await new Promise(r=>setTimeout(r,2));active--;return item;
  },4);
  assert.equal(maximum,4);assert.deepEqual(result,[0,1,2,3,4,5,6,7]);
});

test('reflow chapter ranges use actual linear sections, including unlisted sections', () => {
  assert.deepEqual(plan.range({ section: 2, target: 'a.xhtml' }, { section: 9, target: 'b.xhtml' }, [0,2,4,7,9]), [
    { section:2,startAnchor:'',endAnchor:'' }, { section:4,startAnchor:'',endAnchor:'' }, { section:7,startAnchor:'',endAnchor:'' },
  ]);
  assert.deepEqual(plan.range({ section:9,target:'last.xhtml' },undefined,[0,2,9]),[{ section:9,startAnchor:'',endAnchor:'' }]);
});
test('shared-section fragment boundaries preserve the exact start and end', () => {
  assert.deepEqual(plan.range({section:2,target:'a.xhtml#%E7%AC%AC%E4%B8%80'}, {section:2,target:'a.xhtml#second'},[0,2,9]), [
    {section:2,startAnchor:'第一',endAnchor:'second'},
  ]);
  assert.deepEqual(plan.range({section:0,target:'a.xhtml#start'}, {section:2,target:'b.xhtml#end'},[0,2,9]), [
    {section:0,startAnchor:'start',endAnchor:''}, {section:2,startAnchor:'',endAnchor:'end'},
  ]);
});
test('missing anchors and reverse chapter order cannot produce overlapping PDFs', () => {
  assert.throws(()=>plan.range({section:2,target:'a'}, {section:2,target:'a'},[0,2]),/錨點/);
  assert.throws(()=>plan.range({section:2,target:'b'}, {section:0,target:'a'},[0,2]),/順序/);
});

function setup({ badPdf = false, interrupted = false, renderError = '', slow = false } = {}) {
  let ctx, offscreenListener;
  const events = [], blobs = new Map();
  vm.runInNewContext(fs.readFileSync('extension/pdf-offscreen.js','utf8'), {
    chrome:{runtime:{onMessage:{addListener:fn=>{offscreenListener=fn;}}}}, Map, Blob,Uint8Array,atob,
    URL:{createObjectURL:blob=>{blobs.set('blob:pdf',blob);return 'blob:pdf';},revokeObjectURL:url=>events.push(['release',url])},
  });
  const chrome = {
    runtime:{getURL:path=>`chrome-extension://test/${path}`},
    tabs:{
      create:async options=>{
        events.push(['create',options]);
        setTimeout(async()=>{
          if(slow)return;
          const msg={type:'REFLOW_RENDER_READY',id:'job',textLength:100,images:1,sections:2,error:renderError};
          await ctx.handleReflowMessage(msg,{tab:{id:42},url:'chrome-extension://test/print.html?id=job'});
        },5);
        return {id:42};
      },
      remove:async id=>events.push(['remove',id]),
    },
    debugger:{
      attach:async target=>events.push(['attach',target]),
      detach:async target=>events.push(['detach',target]),
      sendCommand:async(target,method,params)=>{
        events.push([method,target,params]);
        if(method==='Page.printToPDF')return {stream:'pdf-stream'};
        if(method==='IO.read')return {base64Encoded:true,data:Buffer.from(badPdf?'not-a-pdf':'%PDF-1.7\nfixture').toString('base64'),eof:true};
        return {};
      },
    },
    downloads:{cancel:async id=>events.push(['cancel',id])},
  };
  ctx=vm.createContext({chrome,Map,Number,Promise,atob,setTimeout,clearTimeout,encodeURIComponent,
    ensurePdfDocument:async()=>{},
    pdfDocumentMessage:async msg=>new Promise((resolve,reject)=>offscreenListener({target:'books-pdf-offscreen',...msg},{},r=>r.ok?resolve(r):reject(new Error(r.error)))),
    downloadAndWait:async(options,onId)=>{events.push(['download',options]);onId(7);if(interrupted)throw new Error('PDF 儲存中斷');return 7;},
  });
  vm.runInContext(fs.readFileSync('extension/reflow-print.js','utf8'),ctx);
  const sender={tab:{id:11},url:'https://viewer-ebook.books.com.tw/viewer/epub_v3/?book_uni_id=other_reflowable_normal'};
  const send=msg=>ctx.handleReflowMessage({id:'job',...msg},sender);
  return {send,events,blobs,ctx,sender};
}
test('native print attaches only to its own print document and saves a verified PDF', async()=>{
  const {send,events,blobs}=setup();
  await send({type:'REFLOW_START',filename:'book/chapter.pdf'});
  await send({type:'REFLOW_APPEND',index:0,data:'[]'});
  const result=await send({type:'REFLOW_FINISH'});
  assert.equal(result.ok,true);assert.equal(result.downloadId,7);
  assert.equal(await blobs.get('blob:pdf').text(),'%PDF-1.7\nfixture');
  assert.deepEqual(JSON.parse(JSON.stringify(events.find(e=>e[0]==='attach')[1])),{tabId:42});
  assert.equal(events.find(e=>e[0]==='Page.printToPDF')[2].transferMode,'ReturnAsStream');
  assert.equal(events.find(e=>e[0]==='download')[1].filename,'book/chapter.pdf');
  assert.ok(events.find(e=>e[0]==='detach')); assert.ok(events.find(e=>e[0]==='remove'));assert.ok(events.find(e=>e[0]==='release'));
});
test('invalid native PDF and interrupted storage fail with cleanup',async()=>{
  for(const option of [{badPdf:true},{interrupted:true},{renderError:'圖片未載入'}]){
    const {send,events}=setup(option);
    await send({type:'REFLOW_START',filename:'chapter.pdf'});await send({type:'REFLOW_APPEND',index:0,data:'[]'});
    await assert.rejects(send({type:'REFLOW_FINISH'}),/非 PDF|儲存中斷|圖片未載入/);
    assert.ok(events.find(e=>e[0]==='remove'));
  }
});
test('out of order chunks and another reader cannot mutate a print job',async()=>{
  const {send,ctx}=setup();await send({type:'REFLOW_START',filename:'chapter.pdf'});
  await assert.rejects(send({type:'REFLOW_APPEND',index:1,data:'[]'}),/順序/);
  await assert.rejects(ctx.handleReflowMessage({type:'REFLOW_ABORT',id:'job'},{tab:{id:99}}),/來源/);
  await send({type:'REFLOW_ABORT'});
});
test('stopping a job waiting for rendering removes the tab and rejects completion',async()=>{
  const {send,events}=setup({slow:true});await send({type:'REFLOW_START',filename:'chapter.pdf'});
  await send({type:'REFLOW_APPEND',index:0,data:'[]'});
  const finishing=send({type:'REFLOW_FINISH'});
  const rejected=assert.rejects(finishing,/取消/);
  await new Promise(r=>setTimeout(r,2));await send({type:'REFLOW_ABORT'});await rejected;
  assert.ok(events.find(e=>e[0]==='remove'));assert.ok(!events.find(e=>e[0]==='download'));
});
