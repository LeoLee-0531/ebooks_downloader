const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
function setup({ interrupted = false } = {}) {
  let offscreenListener, downloadListener, created = false;
  const blobs = new Map(), messages = [], revoked = [];
  const offscreenChrome = { runtime: { onMessage: { addListener: fn => { offscreenListener = fn; } } } };
  vm.runInNewContext(fs.readFileSync('extension/pdf-offscreen.js','utf8'), {
    chrome: offscreenChrome, Map, Blob, Uint8Array, atob,
    URL: { createObjectURL: blob => { blobs.set('blob:extension/pdf',blob); return 'blob:extension/pdf'; }, revokeObjectURL: url => revoked.push(url) },
  });
  const chrome = {
    offscreen: { createDocument: async () => { created = true; } },
    runtime: {
      getURL: p => `chrome-extension://test/${p}`,
      getContexts: async () => created ? [{}] : [],
      sendMessage: async msg => { messages.push(msg); return new Promise(resolve => offscreenListener(msg,{},resolve)); },
      onMessage: { addListener() {} },
    },
    downloads: {
      onChanged: { addListener: fn => { downloadListener = fn; }, removeListener: fn => { if(downloadListener === fn)downloadListener = null; } },
      download: (_options, cb) => { cb(7); setTimeout(() => downloadListener?.({ id:7,state:{current:interrupted?'interrupted':'complete'},error:interrupted?{current:'FILE_FAILED'}:undefined }),10); },
      search: (_query, cb) => cb([{ state:'in_progress' }]),
    },
    action: { onClicked: { addListener() {} } },
  };
  const ctx = vm.createContext({ chrome, importScripts() {}, Uint8Array, btoa, AbortSignal, setTimeout, clearTimeout, setInterval, clearInterval, Map });
  vm.runInContext(fs.readFileSync('extension/background.js','utf8'),ctx);
  return { send: ctx.handlePdfStream, blobs, messages, revoked };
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
