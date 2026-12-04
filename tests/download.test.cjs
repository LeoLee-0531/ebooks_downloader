const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const PDFLib = require('../extension/lib/pdf-lib.min.js');

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=', 'base64');
const base = 'https://streaming-ebook.books.com.tw/book/item/';

function load(file, respond, extra = {}) {
  const requests = [], logs = [], downloads = [], messages = [];
  const listeners = new Set();
  const { topWindow, ...contextExtra } = extra;
  const window = { location: { search: '', origin: 'https://viewer-ebook.books.com.tw' },
    addEventListener(_type, fn) { listeners.add(fn); }, removeEventListener(_type, fn) { listeners.delete(fn); } };
  window.self = window; window.top = topWindow || window;
  const context = vm.createContext({
    Uint8Array, URL, URLSearchParams, AbortController, DOMException, window, unsafeWindow: window,
    document: { documentElement: {}, getElementById: () => ({ innerHTML: '' }) },
    MutationObserver: class { observe() {} }, setInterval() {}, clearInterval, setTimeout, clearTimeout,
    console: { debug() {} },
    atob: value => Buffer.from(value, 'base64').toString('binary'),
    chrome: { runtime: { id: 'test', sendMessage(msg, cb) {
      requests.push(msg.url); messages.push(msg);
      const r = respond(msg.url);
      cb({ ok: r.status === 200, status: r.status, b64: Buffer.from(r.body || '').toString('base64') });
    } } },
    GM_xmlhttpRequest(options) {
      requests.push(options.url);
      const r = respond(options.url);
      options.onload({ status: r.status, response: Uint8Array.from(r.body || []).buffer });
    },
    logs, downloads, ...contextExtra,
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../extension/lib/pdf-lib.min.js'), 'utf8'), context);
  // The manifest loads reflow-plan.js before content.js in the same isolated world.
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../extension/reflow-plan.js'), 'utf8'), context);
  const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const marker = '  // ---------- UI（只在 top frame）----------';
  assert.ok(source.includes(marker));
  vm.runInContext(source.replace(marker, `
    appendLog = (text, cls) => logs.push({ text, cls });
    const realDownloadPdf = downloadPdf;
    downloadPdf = async (bytes, filename) => downloads.push({ bytes, filename });
    setProgress = setStatus = () => {};
    window.test = { buildTemplate, getPageUrl, fetchPageImage, embedPageImage, addUrl, downloadChapters,
      boundedRequest, debugLog, diagnosticLines, captured, sanitizeName, addChapterRow,
      downloadWholeBook: typeof downloadWholeBook === 'function' ? downloadWholeBook : null,
      downloadManualChapters: typeof downloadManualChapters === 'function' ? downloadManualChapters : null,
      readerRequest,
      setReaderRequest(fn) { readerRequest = fn; },
      setLayoutControl(control) {
        const original = document.getElementById;
        document.getElementById = id => id === 'UiObj-panel-spread-switch' ? control : original(id);
      },
      downloadReflowChapters: typeof downloadReflowChapters === 'function' ? downloadReflowChapters : null,
      downloadSelectedToc: typeof downloadSelectedToc === 'function' ? downloadSelectedToc : null,
      setToc(names, selected) {
        tocNodes = names.map((name, idx) => ({ idx, name, indent: 0, level: 0 }));
        tocSelected.clear(); selected.forEach(i => tocSelected.add(i));
      },
      planManualRows: typeof planManualRows === 'function' ? planManualRows : null,
      useRealDownloadPdf() { downloadPdf = realDownloadPdf; },
      start() { taskController = new AbortController(); },
      stop() { taskController.abort(); },
      setApi(link, token) { apiLink = link; apiToken = token; } };
    return;
${marker}`), context);
  return { api: window.test, requests, messages, logs, downloads, window, emit: event => { for (const listener of listeners) listener(event); } };
}

// The real extension/reader-bridge.js over a fixed-layout book whose section i shows signed page i.
// `name` gives section i's image file name; `signed` adds the book-wide checksum.
function readerBridge(pages = 5, name = page => page === 0 ? 'cover.jpg' : `i-${String(page).padStart(3, '0')}.jpg`, signed = true) {
  let location = 0, listener, serial = 0;
  const pending = new Map(), operations = [];
  const url = page => `${base}${name(page)}?${signed ? 'checksum=book&' : ''}DownloadToken=page-${page}`;
  const get = value => {
    const index = typeof value === 'number' ? value : Number(String(value).match(/section-(\d+)\.xhtml/)?.[1]);
    return Number.isInteger(index) && index >= 0 && index <= pages ? { index, href: `section-${index}.xhtml` } : null;
  };
  const rendition = {
    async display(target) { location = get(target).index; },
    currentLocation: () => ({ start: { index: location }, end: { index: location } }),
    views: () => [{ index: location, contents: { document: { querySelectorAll: () => [{
      getAttributeNS: () => null, getAttribute: name => name === 'href' ? url(location) : null,
    }] } } }],
  };
  const children = { 'chapterItem-0': { _chapterData: { label: '封面', href: 'section-0.xhtml' } },
    'chapterItem-1': { _chapterData: { label: '第一章', href: 'section-2.xhtml' } } };
  const book = { package: { metadata: { layout: 'pre-paginated' } }, rendition,
    spine: { get, last: () => get(pages), spineItems: Array.from({ length: pages + 1 }, (_, i) => get(i)) } };
  const window = {
    location: { origin: 'https://viewer-ebook.books.com.tw', search: '' },
    jQuery: { epubViewer: { serverData: { bookInfo: { book } }, children: { panelManager: { children: { panelInfo: { children } } } } } },
    addEventListener: (type, fn) => { if (type === 'message') listener = fn; }, removeEventListener() {},
    postMessage: msg => { if (msg.source === 'BOOKS_DOWNLOADER_READER_RESPONSE') { pending.get(msg.id)(msg); pending.delete(msg.id); } },
  };
  window.top = window.self = window;
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../extension/reader-bridge.js'), 'utf8'), vm.createContext({
    window, URLSearchParams, clearTimeout, setTimeout: (fn, ms) => setTimeout(fn, ms >= 30000 ? ms : Math.min(ms, 1)),
  }));
  async function request(operation, index) {
    operations.push(index == null ? operation : `${operation} ${index}`);
    const id = String(++serial);
    const msg = await new Promise(resolve => {
      pending.set(id, resolve);
      listener({ source: window, origin: window.location.origin, data: { source: 'BOOKS_DOWNLOADER_READER_REQUEST', id, operation, index } });
    });
    if (msg.ok) return msg.result;
    const error = new Error(msg.error); error.name = 'ReaderNavigationError'; throw error;
  }
  return { url, request, operations };
}

test('extension: whole-book download of a signed book with a blank end seeds the reader and ends at the verified last page', async () => {
  const { api, downloads, logs } = load('extension/content.js', () => ({ status: 200, body: png }));
  const reader = readerBridge(5);
  api.addUrl(reader.url(3));
  api.setReaderRequest(reader.request);
  await api.downloadWholeBook('Book', '');
  assert.equal(downloads.length, 1, JSON.stringify(logs));
  assert.equal((await PDFLib.PDFDocument.load(downloads[0].bytes)).getPageCount(), 5);
  assert.ok(!reader.operations.includes('page 6'));
});

test('extension: manual range on a fresh signed reader seeds the page mapping first', async () => {
  const { api, downloads, logs } = load('extension/content.js', () => ({ status: 200, body: png }));
  const reader = readerBridge(5);
  api.addUrl(reader.url(4));
  api.setReaderRequest(reader.request);
  await api.downloadManualChapters([{ name: 'A', start: 1, end: 2 }]);
  assert.equal(downloads.length, 1, JSON.stringify(logs));
  assert.equal((await PDFLib.PDFDocument.load(downloads[0].bytes)).getPageCount(), 2);
});

for (const file of ['extension/content.js', 'books_capture.user.js']) test(`${file}: a failed signed page is re-captured from the reader before retrying`, async () => {
  const stale = `${base}i-002.jpg?checksum=book&DownloadToken=stale`;
  const fresh = `${base}i-002.jpg?checksum=book&DownloadToken=fresh`;
  const { api, requests, downloads } = load(file, url => ({ status: url === fresh ? 200 : 403, body: png }));
  api.addUrl(stale);
  const operations = [];
  api.setReaderRequest(async (operation, page) => {
    operations.push(`${operation} ${page}`);
    return { section: 2, images: [{ page: 2, url: fresh }] };
  });
  await api.downloadChapters([{ name: 'test', start: 2, end: 2 }]);
  assert.deepEqual(requests, [stale, fresh]);
  assert.deepEqual(operations, ['page 2']);
  assert.equal(downloads.length, 1);
});

test('extension: a fixed-end chapter stops at its first missing page and later chapters still run', async () => {
  const { api, requests, downloads, logs } = load('extension/content.js', url => ({ status: /i-0*2\.jpg/.test(url) ? 404 : 200, body: png }));
  api.addUrl(`${base}i-001.jpg`);
  await api.downloadChapters([{ name: 'first', start: 1, end: 5 }, { name: 'second', start: 6, end: 6 }]);
  assert.ok(!requests.some(url => /i-0*[345]\.jpg/.test(url)), requests.join('\n'));
  assert.ok(logs.some(log => /first：缺少 1 頁，未產生不完整 PDF（第 2 頁/.test(log.text)), JSON.stringify(logs));
  assert.deepEqual(downloads.map(d => d.filename), ['second.pdf']);
});

test('extension: two adjacent TOC entries starting on the same page do not cancel the batch', async () => {
  const { api } = load('extension/content.js', () => ({ status: 200, body: png }));
  api.setToc(['序', '目錄', '第一章'], [0, 1, 2]);
  const starts = [3, 3, 5];
  api.setReaderRequest(async (operation, index) => {
    if (operation === 'info') return { mode: 'fixed', sections: [] };
    if (operation === 'toc') return starts.map((_, i) => ({ index: i, section: i }));
    if (operation === 'chapter') return { section: index, images: [{ page: starts[index], url: `${base}i-00${starts[index]}.jpg` }] };
    if (operation === 'lastPage') return { section: 9, images: [{ page: 9, url: `${base}i-009.jpg` }] };
    throw new Error(operation);
  });
  const chapters = await api.downloadSelectedToc(null, true);
  assert.equal(JSON.stringify(chapters.map(c => [c.start, c.end])), "[[3,3],[3,4],[5,9]]");
});

test('extension: TOC entries in reverse page order are still rejected', async () => {
  const { api } = load('extension/content.js', () => ({ status: 200, body: png }));
  api.setToc(['後', '前'], [0]);
  const starts = [6, 2];
  api.setReaderRequest(async (operation, index) => {
    if (operation === 'info') return { mode: 'fixed', sections: [] };
    if (operation === 'toc') return starts.map((_, i) => ({ index: i, section: i }));
    if (operation === 'chapter') return { section: index, images: [{ page: starts[index], url: `${base}i-00${starts[index]}.jpg` }] };
    return { section: 9, images: [{ page: 9, url: `${base}i-009.jpg` }] };
  });
  await assert.rejects(api.downloadSelectedToc(null, true), /章節頁碼範圍無效/);
});

test('extension: reader request timeouts outlast the bridge worst case for each operation', async () => {
  const delays = [];
  const { api, window, emit } = load('extension/content.js', () => ({ status: 404 }), {
    setTimeout: (fn, ms) => { delays.push(ms); return setTimeout(fn, Math.min(ms, 1e6)); },
  });
  window.postMessage = msg => emit({ source: window, origin: window.location.origin,
    data: { source: 'BOOKS_DOWNLOADER_READER_RESPONSE', id: msg.id, ok: true, result: { section: 1, images: [] } } });
  await api.readerRequest('exportSection', 1);
  assert.ok(delays.pop() > 30000 + 15000 + 35000);
  await api.readerRequest('page', 1);
  assert.ok(delays.pop() > 30000 + 15000);
});

test('extension: identical section fonts are sent once per text PDF', async () => {
  const { api, messages } = load('extension/content.js', () => ({ status: 200 }));
  const faces = { 1: '@font-face{font-family:A;src:url("data:font/woff2;base64,QQ==")}', 3: '@font-face{font-family:B;src:url("data:font/woff2;base64,Qg==")}' };
  faces[2] = faces[1];
  api.setReaderRequest(async (operation, section) => ({ section, html: '<p>文</p>', fonts: faces[section], textLength: 1, images: 0 }));
  await api.downloadReflowChapters([{ name: 'c', ranges: [{ section: 1 }, { section: 2 }, { section: 3 }] }]);
  const sent = JSON.parse(messages.filter(msg => msg.type === 'REFLOW_APPEND').map(msg => msg.data).join(''));
  assert.deepEqual(sent.map(item => item.fonts), [faces[1], '', faces[3]]);
  assert.deepEqual(sent.map(item => item.section), [1, 2, 3]);
});

for (const file of ['extension/content.js', 'books_capture.user.js']) {
  test(`${file}: frames send captured URLs only to the reader origin`, () => {
    const posted = [];
    const { api } = load(file, () => ({ status: 404 }), { topWindow: { postMessage: (data, origin) => posted.push(origin) } });
    api.addUrl(`${base}i-005.jpg?checksum=a`);
    assert.deepEqual(posted, ['https://viewer-ebook.books.com.tw']);
  });
}

for (const file of ['extension/content.js', 'books_capture.user.js']) test(`${file}: sanitizeName yields one safe path component`, () => {
  const { api } = load(file, () => ({ status: 404 }));
  const cases = [['A/B:C*?', 'ABC'], ['..', 'chapter'], ['. 第一章 .', '第一章'], ['a\u0000b\u007fc\td', 'abc d'],
    ['CON', '_CON'], ['lpt9.txt', '_lpt9.txt'], ['Console', 'Console'], ['com0', 'com0'], ['', 'chapter']];
  for (const [input, expected] of cases) assert.equal(api.sanitizeName(input), expected, JSON.stringify(input));
  assert.equal(api.sanitizeName('a'.repeat(79) + '𠮷' + 'b'), 'a'.repeat(79) + '𠮷');
  assert.equal(api.sanitizeName('a'.repeat(79) + ' b'), 'a'.repeat(79));
});

for (const file of ['extension/content.js', 'books_capture.user.js']) test(`${file}: whole-book, manual and TOC filenames all pass through sanitizeName`, async () => {
  const { api, downloads } = load(file, () => ({ status: 200, body: png }));
  api.addUrl(`${base}i-001.jpg`);
  api.setReaderRequest(async operation => { if (operation === 'info') return { mode: 'fixed', sections: [] }; throw new Error(operation); });
  // The userscript's whole-book button calls downloadChapters([{ name: title, start: 1, end }], title, '') directly.
  if (api.downloadWholeBook) await api.downloadWholeBook('A/B:C*?', '1');
  else await api.downloadChapters([{ name: 'A/B:C*?', start: 1, end: 1 }], 'A/B:C*?', '');
  await api.downloadManualChapters([{ name: '../x|y', start: 1, end: 1 }, { name: 'NUL', start: 1, end: 1 }]);
  await api.downloadChapters([{ name: '第一部/第一章：開始?', start: 1, end: 1 }]);
  assert.deepEqual(downloads.map(d => d.filename), ['ABC.pdf', 'xy.pdf', '_NUL.pdf', '第一部/第一章：開始.pdf']);
});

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

function receiverTest(file) {
  test(`${file}: top frame accepts captured URLs only from https books.com.tw frames`, () => {
    const { api, emit } = load(file, () => ({ status: 404 }));
    const send = (origin, page) => emit({ origin, source: {}, data: { __bk: 'url', url: `${base}i-00${page}.jpg` } });
    send('http://viewer-ebook.books.com.tw', 1);
    send('https://evil.example', 2);
    send('https://books.com.tw.evil.example', 3);
    send('null', 4);
    assert.equal(api.captured.size, 0);
    send('https://viewer-ebook.books.com.tw', 5);
    assert.deepEqual([...api.captured.keys()], [5]);
  });
}
receiverTest('extension/content.js');
receiverTest('books_capture.user.js');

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

  test(`${file}: open-ended download refuses to save when a middle page is missing`, async () => {
    const { api, downloads, logs } = load(file, url => {
      const page = Number(url.match(/i-(\d+)\.jpg/)?.[1]);
      return { status: page >= 1 && page <= 5 && page !== 3 ? 200 : 404, body: png };
    });
    api.addUrl(`${base}i-001.jpg`);
    await api.downloadChapters([{ name: 'book', start: 1, end: NaN }], 'book', '');
    assert.equal(downloads.length, 0);
    assert.ok(logs.some(log => /缺少 1 頁，未產生不完整 PDF（第 3 頁/.test(log.text)), JSON.stringify(logs));
  });

  test(`${file}: open-ended download treats only trailing misses as the end of the book`, async () => {
    const { api, downloads } = load(file, url => ({ status: /i-00[1-4]\.jpg/.test(url) ? 200 : 404, body: png }));
    api.addUrl(`${base}i-001.jpg`);
    await api.downloadChapters([{ name: 'book', start: 1, end: NaN }], 'book', '');
    assert.equal((await PDFLib.PDFDocument.load(downloads[0].bytes)).getPageCount(), 4);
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

  test(`${file}: a fetched unsigned cover never becomes the template for later pages`, async () => {
    const cover = `${base}cover.jpg`;
    const { api, requests, downloads } = load(file, () => ({ status: 200, body: png }));
    api.addUrl(cover);
    await api.downloadChapters([{ name: 'test', start: 0, end: 1 }]);
    assert.deepEqual(requests, [cover]);
    assert.equal(downloads.length, 0);
  });
}

for (const [file, start, end] of [['books_capture.user.js', 'GM_addStyle(`', '`);'], ['extension/content.js', 'const PANEL_CSS = `', '`;']]) {
  test(`${file}: every panel CSS selector is scoped to the panel or button`, () => {
    const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    const from = source.indexOf(start) + start.length;
    const css = source.slice(from, source.indexOf(end, from)).replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/@keyframes[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, '');
    const selectors = [...css.matchAll(/([^{}]+)\{/g)].map(m => m[1].trim()).filter(sel => !sel.startsWith('@'));
    assert.ok(selectors.length > 50);
    for (const part of selectors.flatMap(sel => sel.split(',').map(s => s.trim()))) {
      assert.match(part, /^#bk-(?:panel|fab)\b/, part);
    }
  });
}

for (const file of ['books_capture.user.js', 'extension/content.js']) {
  test(`${file}: manual chapter rows set input values instead of parsing them as HTML`, () => {
    const inputs = {};
    let html = '';
    const tr = { set innerHTML(value) { html = value; }, get innerHTML() { return html; }, addEventListener() {},
      querySelector: selector => (inputs[selector] ||= { value: '', addEventListener() {} }) };
    const document = { documentElement: {}, createElement: () => tr,
      getElementById: id => id === 'bk-tbody' ? { appendChild() {}, children: [tr] } : { style: {}, innerHTML: '' } };
    const { api } = load(file, () => ({ status: 404 }), { document });
    const payload = '"><img src=x onerror=alert(1)>';
    api.addChapterRow(payload, '1', '2');
    assert.ok(!html.includes('onerror'), html);
    assert.deepEqual([inputs['.bk-name'].value, inputs['.bk-start'].value, inputs['.bk-end'].value], [payload, '1', '2']);
  });
}

test('books_capture.user.js: when GM_download fails, a sanitized TOC path still falls back to one flat file name', async () => {
  const saved = [];
  const document = { documentElement: {}, getElementById: () => ({ innerHTML: '' }),
    createElement: () => ({ click() { saved.push(this.download); } }) };
  const { api } = load('books_capture.user.js', () => ({ status: 200, body: png }), {
    document, Blob, setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 1)),
    GM_download: options => options.onerror(),
  });
  api.useRealDownloadPdf();
  api.addUrl(`${base}i-001.jpg`);
  await api.downloadChapters([{ name: '第一部/第?一章', start: 1, end: 1 }]);
  assert.deepEqual(saved, ['第一部_第一章.pdf']);
});

// Text-EPUB job whose sections export the given fonts strings; confirm answers are scripted.
function fontJob(fontsBySection, answers) {
  const loaded = load('extension/content.js', () => ({ status: 200 }));
  const prompts = [];
  loaded.window.confirm = message => { prompts.push(message); return answers.shift(); };
  loaded.api.setReaderRequest(async (operation, section) => ({ section, html: '<p>文</p>', fonts: fontsBySection[section], textLength: 1, images: 0 }));
  const sent = () => {
    const appended = loaded.messages.filter(msg => msg.type === 'REFLOW_APPEND');
    return [...new Set(appended.map(msg => msg.id))].map(id => JSON.parse(appended.filter(msg => msg.id === id).map(msg => msg.data).join('')));
  };
  return { ...loaded, prompts, sent };
}
const goodFace = '@font-face { font-family: "A"; src: url("data:font/woff2;base64,QQ==") format("woff2"); }';
const badFace = `${goodFace} body { color: red; }`;

test('extension: unexpected fonts CSS asks once per job and, if agreed, prints with fallback fonts', async () => {
  const job = fontJob({ 1: badFace, 2: goodFace, 3: badFace }, [true]);
  job.api.start();
  await job.api.downloadReflowChapters([{ name: '書/第一章', ranges: [{ section: 1 }, { section: 2 }] }, { name: '書/第二章', ranges: [{ section: 3 }] }]);
  assert.equal(job.prompts.length, 1);
  assert.match(job.prompts[0], /「第一章」內嵌的字型樣式含有非預期的內容/);
  assert.deepEqual(job.sent().map(sections => sections.map(item => item.fonts)), [['', goodFace], ['']]);
  assert.equal(job.messages.filter(msg => msg.type === 'REFLOW_FINISH').length, 2);
  assert.ok(job.logs.some(log => /第一章：字型樣式含有非預期內容，已改用替代字型/.test(log.text)));
  assert.ok(job.logs.some(log => log.text.includes('完成：2/2')));
});

test('extension: declining the fallback-font prompt stops the job before that chapter is sent', async () => {
  const job = fontJob({ 1: goodFace, 2: badFace }, [false]);
  job.api.start();
  await assert.rejects(job.api.downloadReflowChapters([{ name: '第一章', ranges: [{ section: 1 }] }, { name: '第二章', ranges: [{ section: 2 }] }]),
    /「第二章」的字型樣式含有非預期內容，已依使用者選擇停止下載/);
  assert.equal(job.prompts.length, 1);
  // Only the first, valid chapter was sent and finished; nothing of the second chapter reached the worker.
  assert.equal(job.messages.filter(msg => msg.type === 'REFLOW_START').length, 1);
  assert.deepEqual(job.sent().map(sections => sections.map(item => item.section)), [[1]]);
  // The job's controller is aborted exactly as the Stop button does.
  assert.throws(() => job.api.readerRequest('info'), { name: 'AbortError' });
});

test('extension: valid @font-face fonts never prompt', async () => {
  const job = fontJob({ 1: goodFace, 2: goodFace }, []);
  await job.api.downloadReflowChapters([{ name: '第一章', ranges: [{ section: 1 }, { section: 2 }] }]);
  assert.equal(job.prompts.length, 0);
  assert.deepEqual(job.sent()[0].map(item => item.fonts), [goodFace, '']);
});

for (const file of ['extension/content.js', 'books_capture.user.js']) {
  const empty = { name: '', start: '', end: '' };
  test(`${file}: manual rows missing a page are flagged and skipped while valid rows still download`, async () => {
    const { api, downloads, logs } = load(file, () => ({ status: 200, body: png }));
    api.addUrl(`${base}i-001.jpg`);
    api.setReaderRequest(async () => ({ mode: 'fixed', sections: [] }));
    const plan = api.planManualRows([{ name: '好', start: '1', end: '1' }, { name: '缺', start: '2', end: '' }, empty,
      { name: '', start: '', end: '3' }, { name: '反', start: '3', end: '2' }]);
    assert.equal(plan.ready, true);
    assert.equal(JSON.stringify(plan.invalid.map(row => [row.index, row.reason, row.fields])),
      JSON.stringify([[1, '請填結束頁', ['end']], [3, '請填起始頁', ['start']], [4, '結束頁不可小於起始頁', ['start', 'end']]]));
    await api.downloadManualChapters(plan.chapters, plan.note);
    assert.deepEqual(downloads.map(d => d.filename), ['好.pdf']);
    assert.ok(logs.some(log => log.text === '已略過 3 列：第 2 列（請填結束頁）、第 4 列（請填起始頁）、第 5 列（結束頁不可小於起始頁）'), JSON.stringify(logs));
  });

  test(`${file}: when no manual row is valid no job is started and the reason is shown`, () => {
    const { api, logs } = load(file, () => ({ status: 200, body: png }));
    const plan = api.planManualRows([{ name: '第一章', start: '5', end: '' }, empty]);
    // The click handler returns without calling withProgress when ready is false.
    assert.equal(plan.ready, false);
    assert.equal(plan.invalid.length, 1);
    assert.ok(logs.some(log => log.text === '沒有可下載的章節，已略過 1 列：第 1 列（請填結束頁）'), JSON.stringify(logs));
  });

  test(`${file}: completely empty manual rows are ignored without a flag`, () => {
    const { api, logs } = load(file, () => ({ status: 200, body: png }));
    const plan = api.planManualRows([empty, { name: '', start: '1', end: '2' }, empty]);
    assert.deepEqual([plan.ready, plan.invalid.length, plan.note], [true, 0, '']);
    assert.equal(JSON.stringify(plan.chapters), JSON.stringify([{ name: 'chapter2', start: 1, end: 2 }]));
    assert.equal(api.planManualRows([empty]).invalid.length, 0);
    assert.ok(logs.some(log => log.text === '請填寫至少一個章節的起始與結束頁。'));
  });
}

test('extension: each text section carries its writing mode to the print page, with font checks intact', async () => {
  const job = fontJob({ 1: badFace, 2: goodFace }, [true]);
  const modes = { 1: 'vertical-rl', 2: 'vertical-rl' };
  job.api.setReaderRequest(async (operation, section) => ({ section, html: '<p>直</p>', fonts: { 1: badFace, 2: goodFace }[section], textLength: 1, images: 0, writingMode: modes[section] }));
  await job.api.downloadReflowChapters([{ name: '直排', ranges: [{ section: 1 }, { section: 2 }] }]);
  assert.equal(job.prompts.length, 1);
  assert.equal(JSON.stringify(job.sent()[0].map(item => [item.section, item.fonts, item.writingMode])),
    JSON.stringify([[1, '', 'vertical-rl'], [2, goodFace, 'vertical-rl']]));
});

// Fixed-layout books whose image names carry no page number: section S is page S + 1.
const jpg = Buffer.from('ffd8ffc0000b080001000101011100ffd9', 'hex');
const byMagic = url => ({ status: 200, body: /\.png(?:\?|$)|S__/i.test(url) ? png : jpg });
const mixNames = ['S__123456789.jpg', '00145.jpg', '001.jpg', '0011.jpg', '0012.png', '00144.PNG', '0013.jpeg'];

test('extension: page_NNNN.jpg book downloads every section in spine order with a blank end', async () => {
  const { api, downloads, requests, logs } = load('extension/content.js', byMagic);
  const reader = readerBridge(5, i => `page_${String(i + 1).padStart(4, '0')}.jpg`, false);
  api.setReaderRequest(reader.request);
  await api.downloadWholeBook('Book', '');
  assert.equal(downloads.length, 1, JSON.stringify(logs));
  assert.equal((await PDFLib.PDFDocument.load(downloads[0].bytes)).getPageCount(), 6);
  assert.deepEqual(requests, [0, 1, 2, 3, 4, 5].map(reader.url));
  const diagnostics = api.diagnosticLines.join('\n');
  assert.match(diagnostics, /\[PAGE_NUMBERING\]/);
  assert.match(diagnostics, /\[BOOK_END\] 書末第 6 頁，已核對 section 5/);
  assert.ok(!diagnostics.includes('BOOK_END_UNKNOWN'));
});

test('extension: cover.jpg + imgNNNN.jpg book is numbered as one book (cover = page 1) and checks the end page', async () => {
  const { api, downloads, requests, logs } = load('extension/content.js', byMagic);
  const reader = readerBridge(4, i => i === 0 ? 'cover.jpg' : `img${String(i).padStart(4, '0')}.jpg`);
  api.addUrl(reader.url(0)); // the cover seen by the page scan first is page 0 by name; spine numbering replaces it
  api.setReaderRequest(reader.request);
  await assert.rejects(api.downloadWholeBook('Book', '6'), /結束頁超過書末（第 5 頁）/);
  await api.downloadWholeBook('Book', '3');
  assert.equal(downloads.length, 1, JSON.stringify(logs));
  assert.equal((await PDFLib.PDFDocument.load(downloads[0].bytes)).getPageCount(), 3);
  assert.deepEqual(requests, [0, 1, 2].map(reader.url));
  assert.ok(!reader.operations.includes('page 0'));
});

test('extension: unordered jpg/png book verifies TOC ranges and downloads each section with its own signed URL', async () => {
  const { api, downloads, requests, logs } = load('extension/content.js', byMagic);
  const reader = readerBridge(6, i => mixNames[i]);
  api.setReaderRequest(reader.request);
  api.setToc(['封面', '第一章'], [0, 1]);
  const chapters = await api.downloadSelectedToc(null, true);
  assert.equal(JSON.stringify(chapters.map(c => [c.start, c.end])), '[[1,2],[3,7]]');
  // The book end (and with it the numbering rule) is confirmed before any TOC target.
  assert.deepEqual(reader.operations.slice(0, 3), ['info', 'toc', 'lastPage']);
  await api.downloadSelectedToc();
  assert.equal(downloads.length, 2, JSON.stringify(logs));
  assert.deepEqual(await Promise.all(downloads.map(async d => (await PDFLib.PDFDocument.load(d.bytes)).getPageCount())), [2, 5]);
  assert.deepEqual(requests, [0, 1, 2, 3, 4, 5, 6].map(reader.url));
});

test('extension: an i-N.jpg book keeps its file-name pages and never switches numbering', async () => {
  const { api, downloads, requests } = load('extension/content.js', () => ({ status: 200, body: png }));
  const reader = readerBridge(5);
  api.setReaderRequest(reader.request);
  await api.downloadWholeBook('Book', '');
  assert.equal((await PDFLib.PDFDocument.load(downloads[0].bytes)).getPageCount(), 5);
  assert.deepEqual(requests, [1, 2, 3, 4, 5].map(reader.url));
  assert.ok(!api.diagnosticLines.join('\n').includes('PAGE_NUMBERING'));
});

for (const file of ['extension/content.js', 'books_capture.user.js']) {
  test(`${file}: spine-numbered TOC chapters use the reader's per-section URLs`, async () => {
    const { api, downloads, requests, logs } = load(file, byMagic);
    const url = section => `${base}${mixNames[section]}?DownloadToken=t${section}`;
    const confirm = section => ({ section, images: [{ page: section + 1, url: url(section) }], numbering: 'spine' });
    const operations = [];
    api.setReaderRequest(async (operation, index) => {
      operations.push(operation);
      if (operation === 'info') return { mode: 'fixed', sections: [] };
      if (operation === 'toc') return [{ index: 0, section: 0 }, { index: 1, section: 2 }];
      if (operation === 'chapter') return confirm([0, 2][index]);
      if (operation === 'lastPage') return confirm(4);
      if (operation === 'page') return confirm(index - 1);
      throw new Error(operation);
    });
    api.setToc(['封面', '第一章'], [0, 1]);
    await api.downloadSelectedToc();
    assert.equal(operations.filter(op => op !== 'info' && op !== 'toc')[0], 'lastPage');
    assert.equal(downloads.length, 2, JSON.stringify(logs));
    assert.deepEqual(requests, [0, 1, 2, 3, 4].map(url));
  });

  test(`${file}: a spine-numbered reader URL outside https streaming-ebook is refused before any request`, async () => {
    const { api, requests } = load(file, byMagic);
    const confirm = (section, url) => ({ section, images: [{ page: section + 1, url }], numbering: 'spine' });
    api.setReaderRequest(async operation => operation === 'info' ? { mode: 'fixed', sections: [] }
      : operation === 'toc' ? [{ index: 0, section: 1 }] : confirm(1, `${base}0011.jpg?DownloadToken=t1`));
    api.setToc(['A'], [0]);
    await api.downloadSelectedToc(null, true); // the reader reports spine numbering
    for (const bad of ['https://evil.example/book/item/0012.png', 'http://streaming-ebook.books.com.tw/book/item/0012.png', `${base}0012.gif`]) {
      api.setReaderRequest(async () => confirm(0, bad));
      await assert.rejects(api.fetchPageImage(1, true), /閱讀器未確認第 1 頁/);
    }
    assert.deepEqual(requests, []);
  });

  test(`${file}: page images are embedded by their bytes, not their file extension`, async () => {
    const { api } = load(file, () => ({ status: 404 }));
    const pdfDoc = { embedPng: async () => 'png', embedJpg: async () => 'jpg' };
    assert.equal(await api.embedPageImage(pdfDoc, png), 'png');
    assert.equal(await api.embedPageImage(pdfDoc, jpg), 'jpg');
    assert.equal(await api.embedPageImage(pdfDoc, png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength)), 'png');
  });
}
