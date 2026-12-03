const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const PDFLib = require('../extension/lib/pdf-lib.min.js');

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=', 'base64');
const base = 'https://streaming-ebook.books.com.tw/book/item/';

function load(file, respond) {
  const requests = [], logs = [], downloads = [];
  const listeners = new Set();
  const window = { location: { search: '', origin: 'https://viewer-ebook.books.com.tw' },
    addEventListener(_type, fn) { listeners.add(fn); }, removeEventListener(_type, fn) { listeners.delete(fn); } };
  window.top = window.self = window;
  const context = vm.createContext({
    Uint8Array, URL, URLSearchParams, AbortController, DOMException, window, unsafeWindow: window,
    document: { documentElement: {}, getElementById: () => ({ innerHTML: '' }) },
    MutationObserver: class { observe() {} }, setInterval() {}, clearInterval, setTimeout, clearTimeout,
    console: { debug() {} },
    atob: value => Buffer.from(value, 'base64').toString('binary'),
    chrome: { runtime: { id: 'test', sendMessage(msg, cb) {
      requests.push(msg.url);
      const r = respond(msg.url);
      cb({ ok: r.status === 200, status: r.status, b64: Buffer.from(r.body || '').toString('base64') });
    } } },
    GM_xmlhttpRequest(options) {
      requests.push(options.url);
      const r = respond(options.url);
      options.onload({ status: r.status, response: Uint8Array.from(r.body || []).buffer });
    },
    logs, downloads,
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../extension/lib/pdf-lib.min.js'), 'utf8'), context);
  const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const marker = '  // ---------- UI（只在 top frame）----------';
  assert.ok(source.includes(marker));
  vm.runInContext(source.replace(marker, `
    appendLog = (text, cls) => logs.push({ text, cls });
    downloadPdf = async (bytes, filename) => downloads.push({ bytes, filename });
    setProgress = setStatus = () => {};
    window.test = { buildTemplate, getPageUrl, fetchPageImage, embedPageImage, addUrl, downloadChapters,
      boundedRequest, debugLog, diagnosticLines,
      readCurrentPages, readerRequest,
      setReaderRequest(fn) { readerRequest = fn; },
      setLayoutControl(control) {
        const original = document.getElementById;
        document.getElementById = id => id === 'UiObj-panel-spread-switch' ? control : original(id);
      },
      start() { taskController = new AbortController(); },
      stop() { taskController.abort(); },
      setNavigation(readPages, turn) {
        readCurrentPages = readPages;
        document.getElementById = id => ({
          innerHTML: '',
          getBoundingClientRect: () => ({ left: id.includes('right') ? 1200 : 0, top: 0, width: 40, height: 800 }),
          ownerDocument: { defaultView: { MouseEvent: class { constructor(type, options) { this.type = type; Object.assign(this, options); } } } },
          dispatchEvent: event => { if (event.type === 'click') turn(id, event); },
        });
      },
      setApi(link, token) { apiLink = link; apiToken = token; } };
    return;
${marker}`), context);
  return { api: window.test, requests, logs, downloads, window, emit: event => { for (const listener of listeners) listener(event); } };
}

test('extension: actual exportSection response with numeric image count resolves immediately', async () => {
  const {api,window,emit}=load('extension/content.js',()=>({status:404}));
  window.postMessage=msg=>{
    emit({source:window,origin:window.location.origin,data:{source:'BOOKS_DOWNLOADER_READER_PROGRESS',id:msg.id,detail:'文字章節與資源匯出完成'}});
    emit({source:window,origin:window.location.origin,data:{source:'BOOKS_DOWNLOADER_READER_RESPONSE',id:msg.id,ok:true,result:{section:1,html:'<p>中文</p>',fonts:'',textLength:2,images:0}}});
  };
  const result=await api.readerRequest('exportSection',1);
  assert.equal(result.section,1);assert.equal(result.images,0);assert.equal(result.html,'<p>中文</p>');
});
test('extension: fixed-layout image arrays still resolve through the same receiver', async () => {
  const {api,window,emit}=load('extension/content.js',()=>({status:404}));
  window.postMessage=msg=>emit({source:window,origin:window.location.origin,data:{source:'BOOKS_DOWNLOADER_READER_RESPONSE',id:msg.id,ok:true,result:{section:1,images:[{page:1,url:base+'i-001.jpg'}]}}});
  const result=await api.readerRequest('chapter',1);assert.equal(result.images[0].page,1);
});

for (const file of ['books_capture.user.js', 'extension/content.js']) {
  test(`${file}: preserve captured padding and signed query`, () => {
    const { api } = load(file, () => ({ status: 404 }));
    for (const digits of ['7', '007', '0007']) {
      const sample = `${base}i-${digits}.jpg?DownloadToken=a%2Bb&x=1`;
      assert.equal(api.getPageUrl(api.buildTemplate(sample), 8), `${base}i-${'8'.padStart(digits.length, '0')}.jpg?DownloadToken=a%2Bb&x=1`);
    }
  });

  test(`${file}: stale captured URL falls back to authenticated API`, async () => {
    const { api, requests } = load(file, url => url === `${base}i-0008.jpg?DownloadToken=fresh` ? { status: 200, body: png } : { status: 403 });
    api.addUrl(`${base}i-007.jpg?DownloadToken=expired`);
    api.setApi(base.replace(/\/item\/$/, ''), 'fresh');
    assert.deepEqual(Buffer.from(await api.fetchPageImage(8)), png);
    assert.ok(requests.some(url => url.includes('expired')));
  });

  test(`${file}: newer shorter token and exact per-page URL win`, async () => {
    const current = `${base}i-002.jpg?DownloadToken=new`;
    const { api, requests } = load(file, url => ({ status: url === current ? 200 : 403, body: png }));
    api.addUrl(`${base}i-002.jpg?DownloadToken=very-long-expired-token`);
    api.addUrl(current);
    await api.fetchPageImage(2);
    assert.deepEqual(requests, [current]);
  });

  test(`${file}: PNG served as jpg becomes a real one-page PDF`, async () => {
    const { api, downloads, logs } = load(file, () => ({ status: 200, body: png }));
    api.addUrl(`${base}i-0001.jpg?DownloadToken=current`);
    await api.downloadChapters([{ name: 'TOEIC TEST 02', start: 2, end: 2 }]);
    assert.equal(downloads.length, 1, JSON.stringify(logs));
    const pdf = await PDFLib.PDFDocument.load(downloads[0].bytes);
    assert.equal(pdf.getPageCount(), 1);
    assert.ok(logs.some(log => log.text.includes('完成：1/1')));
  });

  test(`${file}: errors include HTTP status and page without a token`, async () => {
    const { api, downloads, logs } = load(file, () => ({ status: 403 }));
    api.addUrl(`${base}i-001.jpg?DownloadToken=secret`);
    await api.downloadChapters([{ name: 'TOEIC TEST 02', start: 2, end: 2 }]);
    assert.equal(downloads.length, 0);
    assert.ok(logs.some(log => /第 2 頁：HTTP 403/.test(log.text)));
    assert.ok(logs.every(log => !log.text.includes('secret')));
  });

  test(`${file}: HTTP 200 login HTML is rejected as an image`, async () => {
    const { api } = load(file, () => ({ status: 200, body: Buffer.from('<html>Login</html>') }));
    api.addUrl(`${base}i-001.jpg?DownloadToken=current`);
    await assert.rejects(api.fetchPageImage(1), /非 JPEG\/PNG/);
  });

  test(`${file}: stalled request times out instead of hanging`, async () => {
    const { api } = load(file, () => ({ status: 200, body: png }));
    await assert.rejects(api.boundedRequest(new Promise(() => {}), 5), /逾時/);
  });

  test(`${file}: stop immediately rejects an outstanding request`, async () => {
    const { api } = load(file, () => ({ status: 200, body: png }));
    api.start();
    const pending = api.boundedRequest(new Promise(() => {}));
    api.stop();
    await assert.rejects(pending, { name: 'AbortError' });
    await assert.rejects(api.downloadChapters([{ name: 'test', start: 1, end: 2 }]).then(() => {
      // No image URL means the existing early validation exits before any work.
      api.addUrl(`${base}i-001.jpg?DownloadToken=current`);
      return api.downloadChapters([{ name: 'test', start: 1, end: 2 }]);
    }), { name: 'AbortError' });
  });

  test(`${file}: diagnostics identify stages and never export signed URLs`, async () => {
    const { api } = load(file, () => ({ status: 200, body: png }));
    api.addUrl(`${base}i-001.jpg?DownloadToken=private-token`);
    await api.downloadChapters([{ name: 'test', start: 1, end: 1 }]);
    const output = api.diagnosticLines.join('\n');
    for (const event of ['REQUEST', 'RESPONSE', 'EMBED_OK', 'PDF_READY']) assert.ok(output.includes(`[${event}]`));
    api.debugLog('ERROR', `${base}i-001.jpg?DownloadToken=private-token DownloadToken=private-token`);
    assert.ok(!api.diagnosticLines.join('\n').includes('private-token'));
  });

  test(`${file}: signed pages use each page's real reader URL`, async () => {
    const url1 = `${base}i-001.jpg?checksum=book&DownloadToken=page-one`;
    const url2 = `${base}i-002.jpg?checksum=book&DownloadToken=page-two`;
    const { api, requests } = load(file, url => ({ status: url === url2 ? 200 : 400, body: png }));
    api.addUrl(url1);
    let visible = [1];
    const turns = [];
    api.setReaderRequest(async (operation, page) => {
      turns.push({ operation, page });
      return { section: 2, images: [{ page: 2, url: url2 }] };
    });
    assert.deepEqual(Buffer.from(await api.fetchPageImage(2)), png);
    assert.deepEqual(turns, [{ operation: 'page', page: 2 }]);
    assert.deepEqual(requests, [url2]);
  });

  test(`${file}: signed HTTP failure never mutates or reuses another page's token`, async () => {
    const url = `${base}i-002.jpg?checksum=book&DownloadToken=page-two`;
    const { api, requests } = load(file, () => ({ status: 400 }));
    api.addUrl(url);
    await assert.rejects(api.fetchPageImage(2), /HTTP 400/);
    assert.deepEqual(requests, [url]);
  });

  test(`${file}: transient page failure is retried before saving PDF`, async () => {
    let attempts = 0;
    const { api, downloads } = load(file, () => ({ status: ++attempts === 1 ? 400 : 200, body: png }));
    api.addUrl(`${base}i-002.jpg?checksum=book&DownloadToken=page-two`);
    api.setReaderRequest(async () => ({ section: 2, images: [{ page: 2, url: `${base}i-002.jpg?checksum=book&DownloadToken=page-two` }] }));
    await api.downloadChapters([{ name: 'test', start: 2, end: 2 }]);
    assert.equal(attempts, 2);
    assert.equal((await PDFLib.PDFDocument.load(downloads[0].bytes)).getPageCount(), 1);
  });

  test(`${file}: missing page prevents incomplete chapter PDF`, async () => {
    const { api, downloads, logs } = load(file, url => ({ status: url.includes('i-001.jpg') ? 200 : 400, body: png }));
    api.addUrl(`${base}i-001.jpg?checksum=book&DownloadToken=one`);
    api.addUrl(`${base}i-002.jpg?checksum=book&DownloadToken=two`);
    api.setReaderRequest(async () => ({ section: 2, images: [{ page: 2, url: `${base}i-002.jpg?checksum=book&DownloadToken=two` }] }));
    await api.downloadChapters([{ name: 'test', start: 1, end: 2 }]);
    assert.equal(downloads.length, 0);
    assert.ok(logs.some(log => log.text.includes('未產生不完整 PDF')));
  });

  test(`${file}: reader navigation failure stops the batch before later chapters`, async () => {
    const { api, downloads, requests } = load(file, () => ({ status: 200, body: png }));
    api.addUrl(`${base}i-001.jpg?checksum=book&DownloadToken=one`);
    let navigationCalls = 0;
    api.setReaderRequest(async () => {
      navigationCalls++;
      const error = new Error('reader target mismatch');
      error.name = 'ReaderNavigationError';
      throw error;
    });
    await assert.rejects(api.downloadChapters([
      { name: 'first', start: 2, end: 2 }, { name: 'later', start: 3, end: 3 },
    ]), /reader target mismatch/);
    assert.equal(navigationCalls, 1);
    assert.equal(requests.length, 0);
    assert.equal(downloads.length, 0);
  });

  test(`${file}: invalid chapter end cannot silently skip a chapter`, async () => {
    const { api, downloads } = load(file, () => ({ status: 200, body: png }));
    api.addUrl(`${base}i-006.jpg`);
    await assert.rejects(api.downloadChapters([{ name: 'chapter', start: 6, end: -1 }]), /章節頁碼範圍無效/);
    assert.equal(downloads.length, 0);
  });

  test(`${file}: cover has its own signed page zero URL and creates a PDF`, async () => {
    const cover = `${base}cover.jpg?checksum=book&DownloadToken=cover-only`;
    const { api, requests, downloads } = load(file, url => ({ status: url === cover ? 200 : 400, body: png }));
    api.addUrl(cover);
    await api.downloadChapters([{ name: '封面', start: 0, end: 0 }]);
    assert.deepEqual(requests, [cover]);
    assert.equal((await PDFLib.PDFDocument.load(downloads[0].bytes)).getPageCount(), 1);
  });

  test(`${file}: unsigned cover is never reused as a numbered-page template`, async () => {
    const cover = `${base}cover.jpg`;
    const { api, requests } = load(file, () => ({ status: 200, body: png }));
    api.addUrl(cover);
    await assert.rejects(api.fetchPageImage(16), /尚未取得圖片網址/);
    assert.deepEqual(requests, []);
  });

  test(`${file}: visible cover is page zero even when page 15 was previously captured`, () => {
    const { api } = load(file, () => ({ status: 200, body: png }));
    api.addUrl(`${base}i-015.jpg?checksum=book&DownloadToken=fifteen`);
    const image = {
      src: `${base}cover.jpg?checksum=book&DownloadToken=cover`,
      getAttributeNS: () => null,
      getAttribute: () => null,
    };
    const doc = { querySelectorAll: selector => selector === 'img[src], image' ? [image] : [] };
    assert.deepEqual(Array.from(api.readCurrentPages(doc)), [0]);
  });
}
