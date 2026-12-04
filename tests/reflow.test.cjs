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

function setup({ badPdf = false, interrupted = false, renderError = '', slow = false, contexts = null, layout = { result: { type: 'string', value: '' } } } = {}) {
  let ctx, offscreenListener;
  const events = [], blobs = new Map();
  vm.runInNewContext(fs.readFileSync('extension/pdf-offscreen.js','utf8'), {
    chrome:{runtime:{onMessage:{addListener:fn=>{offscreenListener=fn;}}}}, Map, Blob,Uint8Array,atob,
    URL:{createObjectURL:blob=>{blobs.set('blob:pdf',blob);return 'blob:pdf';},revokeObjectURL:url=>events.push(['release',url])},
  });
  const chrome = {
    runtime:{getURL:path=>`chrome-extension://test/${path}`,...(contexts?{getContexts:async query=>{events.push(['contexts',query]);return contexts;}}:{})},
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
        if(method==='Runtime.evaluate')return layout;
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
test('the print document is checked on one emulated page area before printing, then restored',async()=>{
  const {send,events}=setup();
  await send({type:'REFLOW_START',filename:'chapter.pdf'});await send({type:'REFLOW_APPEND',index:0,data:'[]'});
  await send({type:'REFLOW_FINISH'});
  const methods=events.filter(e=>typeof e[0]==='string'&&/^(Emulation|Runtime|Page)\./.test(e[0])).map(e=>e[0]);
  assert.deepEqual(methods,['Emulation.setEmulatedMedia','Emulation.setDeviceMetricsOverride','Runtime.evaluate',
    'Emulation.clearDeviceMetricsOverride','Emulation.setEmulatedMedia','Page.printToPDF']);
  assert.deepEqual(JSON.parse(JSON.stringify(events.find(e=>e[0]==='Emulation.setDeviceMetricsOverride')[2])),{width:672,height:986,deviceScaleFactor:1,mobile:false});
  assert.equal(events.find(e=>e[0]==='Runtime.evaluate')[2].expression,'booksPrintOverflow()');
  assert.deepEqual(events.filter(e=>e[0]==='Emulation.setEmulatedMedia').map(e=>e[2].media),['print','']);
});
test('a layout Chrome would clip, or one that cannot be measured, fails instead of saving an incomplete PDF',async()=>{
  for(const [layout,expected] of [[{result:{type:'string',value:'內容超出紙張（2540×986，紙張 672×986）'}},/PDF 版面不完整，已停止儲存：內容超出紙張/],
    [{exceptionDetails:{text:'Uncaught'}},/無法量測版面/],[{result:{type:'undefined'}},/無法量測版面/]]){
    const {send,events}=setup({layout});
    await send({type:'REFLOW_START',filename:'chapter.pdf'});await send({type:'REFLOW_APPEND',index:0,data:'[]'});
    await assert.rejects(send({type:'REFLOW_FINISH'}),expected);
    assert.ok(!events.find(e=>e[0]==='Page.printToPDF'));assert.ok(!events.find(e=>e[0]==='download'));
    assert.ok(events.find(e=>e[0]==='detach'));assert.ok(events.find(e=>e[0]==='remove'));
  }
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

// Minimal DOM for running the real exporter's style-copy loop in Node: computed values are given per element.
function exportDocument(body, { root = {}, fetchable = {}, sheets = [] } = {}) {
  const computedFor = node => {
    const values = { 'font-family': 'serif', display: 'block', 'background-image': 'none', ...node.computed };
    return { getPropertyValue: prop => values[prop] ?? '', fontFamily: values['font-family'], display: values.display, backgroundImage: values['background-image'] };
  };
  const descendants = node => node.children.flatMap(child => [child, ...descendants(child)]);
  const finish = node => Object.assign(node, {
    attributes: [], removeAttribute() {}, setAttribute() {}, setAttributeNS() {}, getAttribute: () => null,
    querySelectorAll: selector => selector === '*' ? descendants(node) : descendants(node).filter(n => selector.split(',').includes(n.tagName.toLowerCase())),
    cloneNode() {
      const props = new Map();
      const style = { props, setProperty: (k, v) => props.set(k, v), set display(v) { props.set('display', v); },
        set backgroundImage(v) { props.set('background-image', v); }, set maxWidth(v) {}, set height(v) {} };
      return finish({ tagName: node.tagName, text: node.text, style, children: node.children.map(child => child.cloneNode()), remove() {} });
    },
    get textContent() { return (node.text || '') + node.children.map(child => child.textContent).join(''); },
    get innerHTML() { return this.textContent; },
  });
  const make = spec => {
    const node = finish({ tagName: spec.tag || 'p', text: spec.text, computed: spec.computed || {}, children: (spec.children || []).map(make) });
    for (const child of node.children) child.parentElement = node;
    return node;
  };
  const bodyNode = make({ tag: 'body', ...body });
  const clone = bodyNode.cloneNode;
  let copy;
  bodyNode.cloneNode = () => (copy = clone());
  const requested = [];
  const window = {};
  const doc = { body: bodyNode, documentElement: { computed: root }, baseURI: 'https://reader.example/book/', styleSheets: sheets,
    defaultView: { getComputedStyle: computedFor } };
  const ctx = vm.createContext({ window, URL, AbortController, Blob, setTimeout, clearTimeout,
    fetch: async url => { requested.push(url); return url in fetchable ? { ok: true, blob: async () => new Blob(['x']) } : { ok: false, status: 404 }; },
    FileReader: class { readAsDataURL() { setTimeout(() => { this.result = 'data:image/png;base64,QUJD'; this.onload(); this.onloadend?.(); }); } abort() {} },
  });
  vm.runInContext(fs.readFileSync('extension/reflow-fonts.js', 'utf8'), ctx);
  vm.runInContext(fs.readFileSync('extension/reflow-export.js', 'utf8'), ctx);
  return { run: () => window.booksExportReflowDocument(doc), copies: () => copy.querySelectorAll('*'), requested };
}

test('worker startup closes print tabs left over from before a restart, and nothing else', async () => {
  const {events}=setup({contexts:[
    {tabId:5,documentUrl:'chrome-extension://test/print.html?id=old'},
    {tabId:6,documentUrl:'chrome-extension://test/pdf-offscreen.html'},
    {tabId:-1,documentUrl:'chrome-extension://test/print.html?id=x'},
  ]});
  await new Promise(r=>setTimeout(r,1));
  assert.equal(JSON.stringify(events.find(e=>e[0]==='contexts')[1].contextTypes),'["TAB"]');
  assert.deepEqual(events.filter(e=>e[0]==='remove'),[['remove',5]]);
});

test('dark reader theme colours are not copied onto the white print page, author colours are', async () => {
  const theme = { color: 'rgb(238, 238, 238)', 'background-color': 'rgb(17, 17, 17)' };
  const { run, copies } = exportDocument({ computed: theme, children: [
    { text: '正文', computed: theme },
    { tag: 'em', text: '強調', computed: { ...theme, color: 'rgb(157, 41, 41)', 'background-color': 'rgb(255, 240, 200)' } },
    { tag: 'span', text: '隱藏', computed: { ...theme, visibility: 'hidden' } },
  ] });
  await run();
  const [p, em, span] = copies().map(node => node.style.props);
  assert.equal(p.has('color'), false);
  assert.equal(p.has('background-color'), false);
  assert.equal(em.get('color'), 'rgb(157, 41, 41)');
  assert.equal(em.get('background-color'), 'rgb(255, 240, 200)');
  assert.equal(span.get('visibility'), 'hidden');
});

test('dark theme set on the elements (black body text, dark root) drops light text except on the book\'s own backgrounds', async () => {
  // Shape observed in the real reader: html is dark, body stays transparent with black text, each element is light grey.
  const clear = 'rgba(0, 0, 0, 0)', light = 'rgb(195, 195, 195)';
  const { run, copies } = exportDocument({ computed: { color: 'rgb(0, 0, 0)', 'background-color': clear }, children: [
    { text: '正文', computed: { color: light, 'background-color': clear } },
    { tag: 'em', text: '紅字', computed: { color: 'rgb(157, 41, 41)', 'background-color': clear } },
    { tag: 'div', computed: { color: light, 'background-color': 'rgb(40, 60, 120)' }, children: [
      { tag: 'span', text: '色塊內淺字', computed: { color: 'rgb(255, 255, 255)', 'background-color': clear } },
    ] },
  ] }, { root: { 'background-color': 'rgb(30, 30, 30)' } });
  await run();
  const [p, em, box, inner] = copies().map(node => node.style.props);
  assert.equal(p.has('color'), false);
  assert.equal(em.get('color'), 'rgb(157, 41, 41)');
  assert.equal(box.get('background-color'), 'rgb(40, 60, 120)');
  assert.equal(box.get('color'), light);
  assert.equal(inner.get('color'), 'rgb(255, 255, 255)');
});

test('light reader theme keeps copied colours unchanged', async () => {
  const theme = { color: 'rgb(51, 51, 51)', 'background-color': 'rgba(0, 0, 0, 0)' };
  const { run, copies } = exportDocument({ computed: theme, children: [{ text: '正文', computed: theme }] }, { root: { 'background-color': 'rgb(255, 255, 255)' } });
  await run();
  assert.equal(copies()[0].style.props.get('color'), 'rgb(51, 51, 51)');
});

test('quoted CSS URLs containing ) are fetched whole for backgrounds and fonts', async () => {
  const face = { type: 5, cssText: '@font-face { font-family: "F"; src: url("fonts/a)b.woff2") format("woff2"); }',
    style: { getPropertyValue: prop => prop === 'font-family' ? '"F"' : '' } };
  const { run, copies, requested } = exportDocument({ children: [
    { text: '字', computed: { 'font-family': 'F', 'background-image': 'url("https://reader.example/book/a)b.png")' } },
  ] }, { fetchable: { 'https://reader.example/book/a)b.png': 1, 'https://reader.example/css/fonts/a)b.woff2': 1 },
    sheets: [{ href: 'https://reader.example/css/book.css', cssRules: [face] }] });
  const result = await run();
  assert.deepEqual(requested, ['https://reader.example/book/a)b.png', 'https://reader.example/css/fonts/a)b.woff2']);
  assert.equal(copies()[0].style.props.get('background-image'), 'url("data:image/png;base64,QUJD")');
  assert.equal(result.fonts, '@font-face { font-family: "F"; src: url("data:image/png;base64,QUJD") format("woff2"); }');
});

test('exporter returns the source root writing mode, restricted to the three allowed keywords', async () => {
  const mode = async (bodyMode, rootMode) => (await exportDocument({ computed: bodyMode ? { 'writing-mode': bodyMode } : {}, children: [{ text: '直排' }] },
    { root: rootMode ? { 'writing-mode': rootMode } : {} }).run()).writingMode;
  assert.equal(await mode('vertical-rl'), 'vertical-rl');
  assert.equal(await mode('vertical-lr'), 'vertical-lr');
  assert.equal(await mode('horizontal-tb'), 'horizontal-tb');
  assert.equal(await mode('', 'vertical-rl'), 'vertical-rl');
  assert.equal(await mode('sideways-rl'), 'horizontal-tb');
  assert.equal(await mode('vertical-rl; color: red'), 'horizontal-tb');
});
