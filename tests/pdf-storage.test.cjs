const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
// Paths are relative to the repository root, whatever the working directory.
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
function setup({ interrupted = false, stalled = false, vanished = false } = {}) {
  let offscreenListener, downloadListener, created = false;
  const tabs = {}, fetched = [];
  let backgroundListener;
  const blobs = new Map(), messages = [], revoked = [], cancelled = [];
  const offscreenChrome = { runtime: { onMessage: { addListener: fn => { offscreenListener = fn; } } } };
  vm.runInNewContext(read('extension/pdf-offscreen.js'), {
    chrome: offscreenChrome, Map, Blob, Uint8Array, atob,
    URL: { createObjectURL: blob => { blobs.set('blob:extension/pdf',blob); return 'blob:extension/pdf'; }, revokeObjectURL: url => revoked.push(url) },
  });
  const chrome = {
    offscreen: { createDocument: async () => { created = true; } },
    runtime: {
      getURL: p => `chrome-extension://test/${p}`,
      getContexts: async () => created ? [{}] : [],
      sendMessage: async msg => { messages.push(msg); return new Promise(resolve => offscreenListener(msg,{},resolve)); },
      onMessage: { addListener: fn => { backgroundListener = fn; } },
      id: 'test',
    },
    downloads: {
      onChanged: { addListener: fn => { downloadListener = fn; }, removeListener: fn => { if(downloadListener === fn)downloadListener = null; } },
      download: (_options, cb) => { cb(7); if (stalled || vanished) return; setTimeout(() => downloadListener?.({ id:7,state:{current:interrupted?'interrupted':'complete'},error:interrupted?{current:'FILE_FAILED'}:undefined }),10); },
      search: (_query, cb) => cb(vanished ? [] : [{ state:'in_progress' }]),
      // Chrome reports a cancelled download as interrupted (USER_CANCELED).
      cancel: async id => { cancelled.push(id); setTimeout(() => downloadListener?.({ id, state: { current: 'interrupted' }, error: { current: 'USER_CANCELED' } }), 1); },
    },
    action: { onClicked: { addListener() {} } },
    tabs: { onRemoved: { addListener: fn => { tabs.removed = fn; } }, onUpdated: { addListener: fn => { tabs.updated = fn; } } },
  };
  const ctx = vm.createContext({ chrome, importScripts() {}, Uint8Array, btoa, URL,
    fetch: async url => { fetched.push(url); return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(1), json: async () => ({}) }; }, AbortSignal, setTimeout: (fn, ms) => setTimeout(fn, ms === 300000 ? 20 : ms), clearTimeout, setInterval, clearInterval, Map });
  vm.runInContext(read('extension/background.js'),ctx);
  // Resolves with the listener's response, or 'no response' when it declines the message.
  const message = (msg, sender) => new Promise(resolve => { if (!backgroundListener(msg, { id: 'test', ...sender }, resolve)) resolve('no response'); });
  return { send: ctx.handlePdfStream, blobs, messages, revoked, tabs, ctx, cancelled, message, fetched, offscreen: (msg, sender, reply) => offscreenListener(msg, sender, reply) };
}

test('70 MiB PDF uses small messages, exact Blob bytes, and releases only after completion', async () => {
  const { send, blobs, messages, revoked } = setup();
  const count = 70, chunk = Buffer.alloc(1024*1024, 65);
  await send({ type:'PDF_STREAM_START',id:'big',bytes:chunk.length*count,filename:'book/answer.pdf' });
  for(let i=0;i<count;i++) await send({ type:'PDF_STREAM_CHUNK',id:'big',index:i,b64:chunk.toString('base64') });
  const promise = send({ type:'PDF_STREAM_FINISH',id:'big' });
  await new Promise(resolve=>setTimeout(resolve,1));
  assert.equal(revoked.length,0);
  const r = await promise;
  assert.equal(r.ok,true);
  assert.equal(r.bytes,70*1024*1024);
  assert.ok(messages.every(msg=>JSON.stringify(msg).length<2*1024*1024));
  const blob=blobs.get('blob:extension/pdf');
  assert.equal(blob.size,r.bytes);
  assert.deepEqual(Buffer.from(await blob.slice(-4).arrayBuffer()),Buffer.from('AAAA'));
  assert.deepEqual(revoked,['blob:extension/pdf']);
});

test('incomplete or out-of-order chunks cannot create a PDF download', async () => {
  const { send, blobs } = setup();
  await send({ type:'PDF_STREAM_START',id:'bad',bytes:3,filename:'book/test.pdf' });
  await assert.rejects(send({type:'PDF_STREAM_CHUNK',id:'bad',index:1,b64:'YWJj'}),/順序錯誤/);
  await assert.rejects(send({type:'PDF_STREAM_FINISH',id:'bad'}),/不完整/);
  assert.equal(blobs.size,0);
});

test('interrupted downloads reject rather than reporting success', async () => {
  const { send, revoked } = setup({ interrupted:true });
  await send({ type:'PDF_STREAM_START',id:'stop',bytes:3,filename:'book/test.pdf' });
  await send({ type:'PDF_STREAM_CHUNK',id:'stop',index:0,b64:'YWJj' });
  await assert.rejects(send({type:'PDF_STREAM_FINISH',id:'stop'}),/儲存中斷/);
  assert.equal(revoked.length,1);
});

test('closing or reloading the reader tab releases its unfinished PDF transfer', async () => {
  const { send, messages, tabs } = setup();
  await send({ type:'PDF_STREAM_START',id:'closed',bytes:3,filename:'a.pdf' },{ tab:{ id:5 } });
  await send({ type:'PDF_STREAM_START',id:'reloaded',bytes:3,filename:'b.pdf' },{ tab:{ id:6 } });
  await send({ type:'PDF_STREAM_START',id:'other',bytes:3,filename:'c.pdf' },{ tab:{ id:7 } });
  tabs.removed(5);
  tabs.updated(6,{ status:'loading' });
  tabs.updated(7,{ title:'x' });
  await new Promise(resolve=>setTimeout(resolve,1));
  assert.deepEqual(messages.filter(msg=>msg.action==='release').map(msg=>msg.id),['closed','reloaded']);
  await assert.rejects(send({ type:'PDF_STREAM_CHUNK',id:'closed',index:0,b64:'YWJj' },{ tab:{ id:5 } }),/找不到/);
  await assert.rejects(send({ type:'PDF_STREAM_CHUNK',id:'other',index:0,b64:'YWJj' },{ tab:{ id:8 } }),/來源無效/);
});

test('abort for a transfer unknown to a restarted worker still frees the offscreen buffer', async () => {
  const { send, messages, ctx } = setup();
  await send({ type:'PDF_STREAM_START',id:'orphan',bytes:3,filename:'a.pdf' });
  vm.runInContext('pdfTransfers.clear()',ctx);
  assert.equal((await send({ type:'PDF_STREAM_ABORT',id:'orphan' })).ok,true);
  assert.ok(messages.some(msg=>msg.action==='release'&&msg.id==='orphan'));
  await send({ type:'PDF_STREAM_START',id:'orphan',bytes:3,filename:'a.pdf' });
});

test('a stalled download is cancelled on timeout and a vanished record fails at once', async () => {
  for (const [option, expected] of [[{ stalled:true }, /儲存逾時/], [{ vanished:true }, /紀錄已消失/]]) {
    const { send, cancelled, revoked } = setup(option);
    await send({ type:'PDF_STREAM_START',id:'slow',bytes:3,filename:'book/test.pdf' });
    await send({ type:'PDF_STREAM_CHUNK',id:'slow',index:0,b64:'YWJj' });
    const started = Date.now();
    await assert.rejects(send({ type:'PDF_STREAM_FINISH',id:'slow' }), expected);
    assert.ok(Date.now() - started < 1000);
    if (option.stalled) assert.deepEqual(cancelled,[7]);
    assert.equal(revoked.length,1);
  }
});

test('background proxy only serves the https reader page and only the endpoints content.js uses', async () => {
  const { message, fetched } = setup();
  const reader = { url: 'https://viewer-ebook.books.com.tw/viewer/epub_v3/?book_uni_id=x', tab: { id: 3 } };
  const image = 'https://streaming-ebook.books.com.tw/book/item/i-001.jpg?checksum=a';
  const info = 'https://appapi-ebook.books.com.tw/V1.7/CMSAPIApp/BookInfo?book_uni_id=%5B%22x%22%5D';
  // content.js is injected only into the reader page; other books.com.tw pages (the shop) get no proxy.
  for (const sender of [{ url: 'https://evil.example/', tab: { id: 3 } }, { url: 'http://viewer-ebook.books.com.tw/', tab: { id: 3 } },
    { url: 'https://books.com.tw.evil.example/', tab: { id: 3 } }, { ...reader, id: 'other-extension' },
    { url: 'https://www.books.com.tw/products/x', tab: { id: 3 } }, { url: 'https://books.com.tw/', tab: { id: 3 } },
    { url: 'https://streaming-ebook.books.com.tw/', tab: { id: 3 } }]) {
    assert.equal((await message({ type: 'FETCH_IMG', url: image }, sender)).error, '訊息來源無效');
  }
  assert.equal((await message({ type: 'FETCH_IMG', url: 'https://evil.example/i-001.jpg' }, reader)).ok, false);
  assert.equal((await message({ type: 'FETCH_IMG', url: 'http://streaming-ebook.books.com.tw/book/item/i-001.jpg' }, reader)).ok, false);
  assert.equal((await message({ type: 'GM_GET', url: 'https://appapi-ebook.books.com.tw/V1.7/CMSAPIApp/Other' }, reader)).ok, false);
  assert.equal((await message({ type: 'GM_GET', url: 'https://www.books.com.tw/V1.7/CMSAPIApp/BookInfo' }, reader)).ok, false);
  assert.equal(await message({ type: 'CHECK_PAGE', url: image }, reader), 'no response');
  assert.deepEqual(fetched, []);
  assert.equal((await message({ type: 'FETCH_IMG', url: image }, reader)).ok, true);
  assert.equal((await message({ type: 'GM_GET', url: info }, reader)).ok, true);
  assert.deepEqual(fetched, [image, info]);
  assert.match((await message({ type: 'PDF_STREAM_START', id: 'exe', bytes: 3, filename: 'book/run.exe' }, reader)).error, /檔名無效/);
});

test('offscreen PDF buffers ignore messages sent directly by content scripts', () => {
  const { offscreen } = setup();
  let replied = false;
  assert.equal(offscreen({ target: 'books-pdf-offscreen', action: 'start', id: 'x', bytes: 3 }, { tab: { id: 3 } }, () => { replied = true; }), false);
  assert.equal(replied, false);
  offscreen({ target: 'books-pdf-offscreen', action: 'start', id: 'x', bytes: 3 }, {}, result => { replied = result.ok; });
  assert.equal(replied, true);
});

test('background proxy fetches streaming-ebook page images whatever their file name or extension', async () => {
  const { message, fetched } = setup();
  const reader = { url: 'https://viewer-ebook.books.com.tw/viewer/epub_v3/?book_uni_id=x', tab: { id: 3 } };
  const images = ['0012.PNG', 'S__123456789.jpg', 'page_0001.jpg', '0013.jpeg'].map(name => `https://streaming-ebook.books.com.tw/book/item/${name}?checksum=a&DownloadToken=t`);
  for (const image of images) assert.equal((await message({ type: 'FETCH_IMG', url: image }, reader)).ok, true);
  assert.deepEqual(fetched, images);
});

test('stop during the save cancels the download at once and frees the offscreen buffer', async () => {
  const { send, cancelled, revoked, messages } = setup({ stalled: true });
  await send({ type: 'PDF_STREAM_START', id: 'stop', bytes: 3, filename: 'book/test.pdf' });
  await send({ type: 'PDF_STREAM_CHUNK', id: 'stop', index: 0, b64: 'YWJj' });
  const finishing = send({ type: 'PDF_STREAM_FINISH', id: 'stop' });
  const outcome = assert.rejects(finishing, /儲存中斷：USER_CANCELED/);
  await new Promise(resolve => setTimeout(resolve, 5));
  const started = Date.now();
  assert.equal((await send({ type: 'PDF_STREAM_ABORT', id: 'stop' })).ok, true);
  await outcome;
  assert.ok(Date.now() - started < 1000);
  assert.deepEqual(cancelled, [7]);
  assert.deepEqual(revoked, ['blob:extension/pdf']);
  assert.ok(messages.some(msg => msg.action === 'release' && msg.id === 'stop'));
  await assert.rejects(send({ type: 'PDF_STREAM_CHUNK', id: 'stop', index: 1, b64: 'YWJj' }), /找不到/);
});

test('stop that arrives before the download starts keeps it from starting', async () => {
  const { send, messages, ctx } = setup();
  await send({ type: 'PDF_STREAM_START', id: 'early', bytes: 3, filename: 'book/test.pdf' });
  await send({ type: 'PDF_STREAM_CHUNK', id: 'early', index: 0, b64: 'YWJj' });
  let downloads = 0;
  const download = ctx.chrome.downloads.download;
  ctx.chrome.downloads.download = (...args) => { downloads++; return download(...args); };
  const finishing = send({ type: 'PDF_STREAM_FINISH', id: 'early' });
  await send({ type: 'PDF_STREAM_ABORT', id: 'early' }); // the offscreen document is still building the Blob
  await assert.rejects(finishing, /PDF 儲存已停止/);
  assert.equal(downloads, 0);
  assert.ok(messages.some(msg => msg.action === 'release' && msg.id === 'early'));
});
