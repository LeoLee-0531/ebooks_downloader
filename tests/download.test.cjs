const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const PDFLib = require('../extension/lib/pdf-lib.min.js');

const crypto = require('node:crypto');

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=', 'base64');
const base = 'https://streaming-ebook.books.com.tw/book/item/';
// Both products wait 500 ms before retrying a failed page (`await sleep(500)`); tests shorten only that wait.
const RETRY_WAIT_MS = 500;
const fastRetry = (fn, ms, ...args) => setTimeout(fn, ms === RETRY_WAIT_MS ? 1 : ms, ...args);

function load(file, respond, extra = {}) {
  const requests = [], logs = [], downloads = [], messages = [];
  const listeners = new Set();
  // `patch` rewrites the product source before it runs (only to shrink a limit a test cannot reach otherwise).
  const { topWindow, patch = source => source, ...contextExtra } = extra;
  const window = { location: { search: '', origin: 'https://viewer-ebook.books.com.tw' },
    addEventListener(_type, fn) { listeners.add(fn); }, removeEventListener(_type, fn) { listeners.delete(fn); } };
  window.self = window; window.top = topWindow || window;
  const context = vm.createContext({
    Uint8Array, URL, URLSearchParams, AbortController, DOMException, window, unsafeWindow: window,
    document: { documentElement: {}, getElementById: () => ({ innerHTML: '' }) },
    MutationObserver: class { observe() {} }, setInterval() {}, clearInterval, setTimeout: fastRetry, clearTimeout,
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
  const source = patch(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'));
  const marker = '  // ---------- UI（只在 top frame）----------';
  assert.ok(source.includes(marker));
  vm.runInContext(source.replace(marker, `
    appendLog = (text, cls) => logs.push({ text, cls });
    const realDownloadPdf = downloadPdf;
    downloadPdf = async (bytes, filename) => downloads.push({ bytes, filename });
    setProgress = setStatus = () => {};
    window.test = { buildTemplate, getPageUrl, fetchPageImage, embedPageImage, addUrl, downloadChapters,
      boundedRequest, debugLog, diagnosticLines, captured, sanitizeName, addChapterRow,
      downloadWholeBook, downloadManualChapters, downloadSelectedToc, planManualRows, fetchBookMeta, gmGet,
      readerRequest,
      setReaderRequest(fn) { readerRequest = fn; },
      // Text EPUB export exists only in the extension (it needs chrome.debugger).
      downloadReflowChapters: typeof downloadReflowChapters === 'function' ? downloadReflowChapters : null,
      setToc(names, selected) {
        tocNodes = names.map((name, idx) => ({ idx, name, indent: 0, level: 0 }));
        tocSelected.clear(); selected.forEach(i => tocSelected.add(i));
      },
      useRealDownloadPdf() { downloadPdf = realDownloadPdf; },
      start() { taskController = new AbortController(); },
      stop() { taskController.abort(); },
      setApi(link, token) { apiLink = link; apiToken = token; } };
    return;
${marker}`), context);
  return { api: window.test, requests, messages, logs, downloads, window, emit: event => { for (const listener of listeners) listener(event); } };
}

// A fresh fixed-layout reader page whose section i shows page i. `name` gives section i's image file name;
// `signed` adds the book-wide checksum. Only the reader objects both bridges use are modelled.
function fakeReader(pages = 5, name = page => page === 0 ? 'cover.jpg' : `i-${String(page).padStart(3, '0')}.jpg`, signed = true) {
  let location = 0;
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
    addEventListener() {}, removeEventListener() {},
  };
  window.top = window.self = window;
  return { window, url, rendition };
}

// The real extension/reader-bridge.js over a fakeReader page, driven through its postMessage protocol.
function readerBridge(pages, name, signed) {
  const reader = fakeReader(pages, name, signed);
  let listener, serial = 0;
  const pending = new Map(), operations = [];
  Object.assign(reader.window, {
    addEventListener: (type, fn) => { if (type === 'message') listener = fn; },
    postMessage: msg => { if (msg.source === 'BOOKS_DOWNLOADER_READER_RESPONSE') { pending.get(msg.id)(msg); pending.delete(msg.id); } },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../extension/reader-bridge.js'), 'utf8'), vm.createContext({
    window: reader.window, URLSearchParams, clearTimeout, setTimeout: (fn, ms) => setTimeout(fn, ms >= 30000 ? ms : Math.min(ms, 1)),
  }));
  async function request(operation, index) {
    operations.push(index == null ? operation : `${operation} ${index}`);
    const id = String(++serial);
    const msg = await new Promise(resolve => {
      pending.set(id, resolve);
      listener({ source: reader.window, origin: reader.window.location.origin, data: { source: 'BOOKS_DOWNLOADER_READER_REQUEST', id, operation, index } });
    });
    if (msg.ok) return msg.result;
    const error = new Error(msg.error); error.name = 'ReaderNavigationError'; throw error;
  }
  return { url: reader.url, request, operations, rendition: reader.rendition };
}

// Opens `file` on a fresh fakeReader. The extension reaches extension/reader-bridge.js through postMessage.
// The userscript installs its own bridge on the page window it receives as unsafeWindow: here a different
// object from its `window`, and neither has postMessage, as in a Tampermonkey @grant sandbox.
const readerOps = api => Array.from(api.diagnosticLines).map(line => line.match(/\[READER_REQUEST\] (.+)$/)?.[1]).filter(Boolean);
function openReader(file, respond, pages, name, signed) {
  if (file === 'extension/content.js') {
    const loaded = load(file, respond);
    const reader = readerBridge(pages, name, signed);
    loaded.api.setReaderRequest(reader.request);
    return { ...loaded, url: reader.url, rendition: reader.rendition, request: reader.request, operations: () => reader.operations };
  }
  const reader = fakeReader(pages, name, signed);
  const loaded = load(file, respond, { unsafeWindow: reader.window });
  assert.notEqual(loaded.window, reader.window);
  assert.equal(loaded.window.postMessage ?? reader.window.postMessage, undefined);
  return { ...loaded, url: reader.url, rendition: reader.rendition, request: loaded.api.readerRequest, operations: () => readerOps(loaded.api) };
}

const both = ['extension/content.js', 'books_capture.user.js'];
// content.js sends one JSON line per text section, cut into REFLOW_APPEND chunks.
const sentSections = appended => appended.map(msg => msg.data).join('').split('\n').filter(Boolean).map(line => JSON.parse(line));

for (const file of both) {
  test(`${file}: whole-book download of a signed book with a blank end seeds the reader and ends at the verified last page`, async () => {
    const { api, downloads, logs, url, operations, requests } = openReader(file, () => ({ status: 200, body: png }), 5);
    api.addUrl(url(3));
    await api.downloadWholeBook('Book', '');
    assert.equal(downloads.length, 1, JSON.stringify(logs));
    assert.equal(downloads[0].filename, 'Book.pdf');
    assert.equal((await PDFLib.PDFDocument.load(downloads[0].bytes)).getPageCount(), 5);
    assert.deepEqual(operations().slice(0, 4), ['info', 'lastPage', 'toc', 'chapter 0']);
    assert.ok(!operations().includes('page 6'));
    assert.deepEqual(requests, [1, 2, 3, 4, 5].map(url));
  });

  test(`${file}: whole-book download of a signed book refuses an end page past the verified last page`, async () => {
    const { api, downloads, url, requests } = openReader(file, () => ({ status: 200, body: png }), 5);
    api.addUrl(url(3));
    await assert.rejects(api.downloadWholeBook('Book', '6'), /結束頁超過書末（第 5 頁）/);
    assert.deepEqual([downloads.length, requests.length], [0, 0]);
    await api.downloadWholeBook('Book', '2');
    assert.equal((await PDFLib.PDFDocument.load(downloads[0].bytes)).getPageCount(), 2);
  });

  test(`${file}: manual range on a fresh signed reader seeds the page mapping first`, async () => {
    const { api, downloads, logs, url } = openReader(file, () => ({ status: 200, body: png }), 5);
    api.addUrl(url(4));
    await api.downloadManualChapters([{ name: 'A', start: 1, end: 2 }]);
    assert.equal(downloads.length, 1, JSON.stringify(logs));
    assert.equal((await PDFLib.PDFDocument.load(downloads[0].bytes)).getPageCount(), 2);
  });

  test(`${file}: a failed reader navigation stops its job, and the next job starts over with info`, async () => {
    const { api, downloads, logs, url, rendition, request } = openReader(file, () => ({ status: 200, body: png }), 5);
    api.addUrl(url(3));
    const display = rendition.display;
    rendition.display = async () => { throw new Error('display failed'); };
    await assert.rejects(api.downloadWholeBook('Book', ''), { name: 'ReaderNavigationError', message: /display failed/ });
    rendition.display = display;
    // Within the failed job the bridge refuses further navigation; a new job's `info` clears that state.
    await assert.rejects(request('lastPage'), /前次閱讀器定位未完成/);
    await api.downloadManualChapters([{ name: 'A', start: 1, end: 1 }]);
    assert.equal(downloads.length, 1, JSON.stringify(logs));
  });
}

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

for (const file of both) test(`${file}: a fixed-end chapter stops at its first missing page and later chapters still run`, async () => {
  const { api, requests, downloads, logs } = load(file, url => ({ status: /i-0*2\.jpg/.test(url) ? 404 : 200, body: png }));
  api.addUrl(`${base}i-001.jpg`);
  await api.downloadChapters([{ name: 'first', start: 1, end: 5 }, { name: 'second', start: 6, end: 6 }]);
  assert.ok(!requests.some(url => /i-0*[345]\.jpg/.test(url)), requests.join('\n'));
  assert.ok(logs.some(log => /first：缺少 1 頁，未產生不完整 PDF（第 2 頁/.test(log.text)), JSON.stringify(logs));
  assert.deepEqual(downloads.map(d => d.filename), ['second.pdf']);
});

for (const file of both) test(`${file}: two adjacent TOC entries starting on the same page do not cancel the batch`, async () => {
  const { api } = load(file, () => ({ status: 200, body: png }));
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

for (const file of both) test(`${file}: TOC entries in reverse page order are still rejected`, async () => {
  const { api } = load(file, () => ({ status: 200, body: png }));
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

for (const file of both) test(`${file}: an unsigned whole book whose end cannot be verified never saves a PDF cut short by transient errors`, async () => {
  const { api, downloads, logs } = load(file, url => {
    const page = Number(url.match(/i-(\d+)\.jpg/)?.[1]);
    return { status: page === 5 || page === 6 ? 503 : page <= 10 ? 200 : 404, body: png };
  });
  api.addUrl(`${base}i-001.jpg`);
  api.setReaderRequest(async operation => {
    if (operation === 'info') return { mode: 'fixed', sections: [] };
    const error = new Error('閱讀器引擎定位逾時'); error.name = 'ReaderNavigationError'; throw error;
  });
  api.start();
  await api.downloadWholeBook('Book', '');
  assert.equal(downloads.length, 0, JSON.stringify(logs));
  assert.ok(logs.some(log => /Book：第 5 頁：HTTP 503，無法確認書末，未產生 PDF/.test(log.text)), JSON.stringify(logs));
  assert.ok(!logs.some(log => log.cls === 'bk-ok'));
});

for (const file of both) test(`${file}: an unsigned whole book whose end cannot be verified still ends at trailing 404 pages`, async () => {
  const { api, downloads, logs } = load(file, url => ({ status: Number(url.match(/i-(\d+)\.jpg/)?.[1]) <= 10 ? 200 : 404, body: png }));
  api.addUrl(`${base}i-001.jpg`);
  api.setReaderRequest(async operation => {
    if (operation === 'info') return { mode: 'fixed', sections: [] };
    const error = new Error('閱讀器引擎定位逾時'); error.name = 'ReaderNavigationError'; throw error;
  });
  api.start();
  await api.downloadWholeBook('Book', '');
  assert.equal(downloads.length, 1, JSON.stringify(logs));
  assert.equal((await PDFLib.PDFDocument.load(downloads[0].bytes)).getPageCount(), 10);
});

test('extension: text-book TOC whose indices skip an entry is rejected like the fixed-layout check', async () => {
  const { api, messages } = load('extension/content.js', () => ({ status: 200 }));
  api.setToc(['一', '二', '三'], [1]);
  const operations = [];
  api.setReaderRequest(async (operation, index) => {
    operations.push(operation);
    if (operation === 'info') return { mode: 'reflowable', sections: [0, 1, 2, 3, 4, 5, 6, 7, 8] };
    if (operation === 'toc') return [{ index: 0, section: 0, target: 's0.xhtml' }, { index: 2, section: 5, target: 's5.xhtml' }, { index: 3, section: 7, target: 's7.xhtml' }];
    throw new Error(operation);
  });
  await assert.rejects(api.downloadSelectedToc(null), /閱讀器目錄與下載選單不一致，請重新載入章節選單/);
  await assert.rejects(api.downloadSelectedToc(null, true), /閱讀器目錄與下載選單不一致，請重新載入章節選單/);
  assert.deepEqual(operations, ['info', 'toc', 'info', 'toc']);
  assert.equal(messages.filter(msg => /^REFLOW_/.test(msg.type)).length, 0);
});

for (const file of ['extension/content.js', 'books_capture.user.js']) test(`${file}: sanitizeName also removes characters Chromium rejects in download file names`, () => {
  const { api } = load(file, () => ({ status: 404 }));
  const cases = [['~序章~', '序章'], ['第一​章', '第一章'], ['A­B', 'AB'], ['X‮FDP.exe', 'XFDP.exe'],
    ['C1\u0085\u009fx', 'C1x'], ['﻿BOM', 'BOM'], ['a‍b', 'ab'], ['n﷐￿c', 'nc'],
    ['​‍~', 'chapter'], ['~ . ~', 'chapter']];
  for (const [input, expected] of cases) assert.equal(api.sanitizeName(input), expected, JSON.stringify(input));
  // A zero-width joiner sequence falls apart into its pieces, which is accepted.
  assert.equal(api.sanitizeName('家\u{1F468}‍\u{1F469}'), '家\u{1F468}\u{1F469}');
});

// Named constants declared in a source file, evaluated as written (e.g. `A = 10000 + 2000`).
function constants(file, names) {
  const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const values = {};
  for (const name of names) {
    const match = source.match(new RegExp(`\\b${name} = ([\\w\\s*+-]+)[,;]`));
    assert.ok(match, `${file}: ${name}`);
    values[name] = Function(...Object.keys(values), `return ${match[1]};`)(...Object.values(values));
  }
  return values;
}

test('extension: reader request timeouts equal the bridge\'s and leave room for its worst case', async () => {
  const content = constants('extension/content.js', ['READER_TIMEOUT_MS', 'READER_EXPORT_TIMEOUT_MS']);
  const bridge = constants('extension/reader-bridge.js', ['READER_TIMEOUT_MS', 'READER_EXPORT_TIMEOUT_MS', 'REPLY_MARGIN_MS',
    'DISPLAY_MS', 'EXPORT_SECTION_MS', 'EXPORT_MS', 'ENGINE_MS']);
  const exporter = constants('extension/reflow-export.js', ['EXPORT_MS', 'FONTS_READY_MS', 'RESOURCE_MS']);
  assert.equal(bridge.READER_TIMEOUT_MS, content.READER_TIMEOUT_MS);
  assert.equal(bridge.READER_EXPORT_TIMEOUT_MS, content.READER_EXPORT_TIMEOUT_MS);
  assert.equal(bridge.EXPORT_MS, exporter.EXPORT_MS);
  assert.ok(bridge.REPLY_MARGIN_MS > 0);
  // One display: the engine call, then verification and re-displays, all before the caller gives up.
  assert.ok(bridge.ENGINE_MS < bridge.DISPLAY_MS && bridge.DISPLAY_MS < content.READER_TIMEOUT_MS);
  // An export: one display plus the whole export fit, and a retry still has a display's worth of time.
  assert.ok(bridge.DISPLAY_MS + bridge.EXPORT_MS <= bridge.EXPORT_SECTION_MS && bridge.EXPORT_SECTION_MS < content.READER_EXPORT_TIMEOUT_MS);
  assert.ok(exporter.FONTS_READY_MS < exporter.EXPORT_MS && exporter.RESOURCE_MS < exporter.EXPORT_MS);
  // readerRequest really uses them.
  const delays = [];
  const { api, window, emit } = load('extension/content.js', () => ({ status: 404 }), {
    setTimeout: (fn, ms) => { delays.push(ms); return setTimeout(fn, Math.min(ms, 1e6)); },
  });
  window.postMessage = msg => emit({ source: window, origin: window.location.origin,
    data: { source: 'BOOKS_DOWNLOADER_READER_RESPONSE', id: msg.id, ok: true, result: { section: 1, images: [] } } });
  await api.readerRequest('exportSection', 1);
  assert.equal(delays.pop(), content.READER_EXPORT_TIMEOUT_MS);
  await api.readerRequest('page', 1);
  assert.equal(delays.pop(), content.READER_TIMEOUT_MS);
});

test('image waits outlast the request they wait for, in the extension and the script', () => {
  const background = constants('extension/background.js', ['IMAGE_FETCH_TIMEOUT_MS']);
  const content = constants('extension/content.js', ['IMAGE_FETCH_TIMEOUT_MS', 'IMAGE_WAIT_MS', 'PAGE_BUDGET_MS']);
  assert.equal(content.IMAGE_FETCH_TIMEOUT_MS, background.IMAGE_FETCH_TIMEOUT_MS);
  assert.ok(content.IMAGE_FETCH_TIMEOUT_MS < content.IMAGE_WAIT_MS && content.IMAGE_WAIT_MS < content.PAGE_BUDGET_MS);
  const script = constants('books_capture.user.js', ['READER_TIMEOUT_MS', 'BRIDGE_MARGIN_MS', 'IMAGE_REQUEST_MS', 'IMAGE_WAIT_MS', 'PAGE_BUDGET_MS', 'ENGINE_MS']);
  assert.ok(script.IMAGE_REQUEST_MS < script.IMAGE_WAIT_MS && script.IMAGE_WAIT_MS < script.PAGE_BUDGET_MS);
  assert.ok(script.BRIDGE_MARGIN_MS > 0 && script.ENGINE_MS < script.READER_TIMEOUT_MS - script.BRIDGE_MARGIN_MS);
});

test('extension: identical section fonts are sent once per text PDF', async () => {
  const { api, messages } = load('extension/content.js', () => ({ status: 200 }));
  const faces = { 1: '@font-face{font-family:A;src:url("data:font/woff2;base64,QQ==")}', 3: '@font-face{font-family:B;src:url("data:font/woff2;base64,Qg==")}' };
  faces[2] = faces[1];
  api.setReaderRequest(async (operation, section) => ({ section, html: '<p>文</p>', fonts: faces[section], textLength: 1, images: 0 }));
  await api.downloadReflowChapters([{ name: 'c', ranges: [{ section: 1 }, { section: 2 }, { section: 3 }] }]);
  const sent = sentSections(messages.filter(msg => msg.type === 'REFLOW_APPEND'));
  assert.deepEqual(sent.map(item => item.fonts), [faces[1], '', faces[3]]);
  assert.deepEqual(sent.map(item => item.section), [1, 2, 3]);
});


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
  await api.downloadWholeBook('A/B:C*?', '1');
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

// Both run only in the reader's top page (@noframes; the manifest's all_frames: false): the reader's page iframes
// are same-origin, so the top frame reads them directly and no frame channel exists.
for (const file of both) {
  test(`${file}: inside a frame the script installs nothing and posts nothing`, () => {
    const posted = [];
    const { window } = load(file, () => ({ status: 404 }), { topWindow: { postMessage: (data, origin) => posted.push(origin) } });
    assert.equal(window.test, undefined);
    assert.deepEqual(posted, []);
  });

  test(`${file}: the top frame ignores captured-URL messages (no frame channel any more)`, () => {
    const { api, emit } = load(file, () => ({ status: 404 }));
    emit({ origin: 'https://viewer-ebook.books.com.tw', source: {}, data: { __bk: 'url', url: `${base}i-005.jpg` } });
    assert.equal(api.captured.size, 0);
  });
}

test('extension: content script and site access are limited to what the reader page needs', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '../extension/manifest.json'), 'utf8'));
  const reader = ['https://viewer-ebook.books.com.tw/viewer/epub_v3/*'];
  for (const entry of manifest.content_scripts) {
    assert.deepEqual(entry.matches, reader, entry.js.join());
    assert.equal(entry.all_frames, false, entry.js.join());
  }
  assert.deepEqual(manifest.host_permissions, ['https://streaming-ebook.books.com.tw/*', 'https://appapi-ebook.books.com.tw/*']);
  // Every origin the worker fetches is covered; nothing else is.
  const background = fs.readFileSync(path.join(__dirname, '../extension/background.js'), 'utf8');
  for (const name of ['IMAGE_ORIGIN', 'API_ORIGIN']) {
    const origin = background.match(new RegExp(`const ${name} = '([^']+)'`))[1];
    assert.ok(manifest.host_permissions.includes(`${origin}/*`), origin);
  }
  assert.equal(manifest.minimum_chrome_version, '118');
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
    await api.downloadChapters([{ name: '第二章', start: 2, end: 2 }]);
    assert.equal(downloads.length, 1, JSON.stringify(logs));
    const pdf = await PDFLib.PDFDocument.load(downloads[0].bytes);
    assert.equal(pdf.getPageCount(), 1);
    assert.ok(logs.some(log => log.text.includes('完成：1/1')));
  });

  test(`${file}: errors include HTTP status and page without a token`, async () => {
    const { api, downloads, logs } = load(file, () => ({ status: 403 }));
    api.addUrl(`${base}i-001.jpg?DownloadToken=secret`);
    await api.downloadChapters([{ name: '第二章', start: 2, end: 2 }]);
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

  test(`${file}: the product still waits 500 ms before retrying a page (tests shorten only that wait)`, async () => {
    let attempts = 0;
    const delays = [];
    const { api, downloads } = load(file, () => ({ status: ++attempts === 1 ? 503 : 200, body: png }), {
      setTimeout: (fn, ms, ...args) => { delays.push(ms); return fastRetry(fn, ms, ...args); } });
    const signed = `${base}i-001.jpg?checksum=book&DownloadToken=one`;
    api.addUrl(signed);
    api.setReaderRequest(async () => ({ section: 1, images: [{ page: 1, url: signed }] }));
    await api.downloadChapters([{ name: 'test', start: 1, end: 1 }]);
    assert.equal(downloads.length, 1);
    assert.equal(attempts, 2);
    assert.equal(delays.filter(ms => ms === RETRY_WAIT_MS).length, 1, JSON.stringify(delays));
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

  // 503, 429 and a network failure or timeout (status 0) never mean "no such page".
  for (const status of [503, 429, 0]) test(`${file}: open-ended download stops without saving when trailing pages fail with status ${status}`, async () => {
    const { api, downloads, logs, requests } = load(file, url => {
      const page = Number(url.match(/i-(\d+)\.jpg/)?.[1]);
      return { status: page === 5 || page === 6 ? status : page <= 10 ? 200 : 404, body: png };
    });
    api.addUrl(`${base}i-001.jpg`);
    await api.downloadChapters([{ name: 'book', start: 1, end: NaN }], 'book', '');
    assert.equal(downloads.length, 0, JSON.stringify(logs));
    assert.ok(logs.some(log => /book：第 5 頁：[^，]+，無法確認書末，未產生 PDF。可能是暫時錯誤，請稍後重試，或填入結束頁/.test(log.text)), JSON.stringify(logs));
    assert.ok(!requests.some(url => /i-0*6\.jpg/.test(url)), 'stops at the first page that is not a 404');
  });

  test(`${file}: a 404 followed by a transient failure is not treated as the end of the book`, async () => {
    const { api, downloads, logs } = load(file, url => {
      const page = Number(url.match(/i-(\d+)\.jpg/)?.[1]);
      return { status: page === 5 ? 404 : page === 6 ? 503 : page <= 10 ? 200 : 404, body: png };
    });
    api.addUrl(`${base}i-001.jpg`);
    await api.downloadChapters([{ name: 'book', start: 1, end: NaN }], 'book', '');
    assert.equal(downloads.length, 0);
    assert.ok(logs.some(log => /第 6 頁：HTTP 503，無法確認書末/.test(log.text)), JSON.stringify(logs));
  });

  test(`${file}: a page is the end of the book only when every candidate URL returns 404`, async () => {
    const { api, downloads, logs } = load(file, url => {
      const page = Number(url.match(/i-(\d+)\.jpg/)?.[1]);
      if (page <= 4) return { status: 200, body: png };
      return { status: url.includes('DownloadToken=api') ? 500 : 404 };
    });
    api.addUrl(`${base}i-001.jpg`);
    api.setApi(base.replace(/\/item\/$/, ''), 'api');
    await api.downloadChapters([{ name: 'book', start: 1, end: NaN }], 'book', '');
    assert.equal(downloads.length, 0);
    assert.ok(logs.some(log => /第 5 頁：HTTP 500，無法確認書末/.test(log.text)), JSON.stringify(logs));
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

for (const file of ['books_capture.user.js', 'extension/content.js']) {
  // The stylesheet the panel really injects at boot (the extension's <style id="bk-style">, the userscript's GM_addStyle),
  // assembled from src/shared/panel-ui.js and the platform's frame CSS.
  test(`${file}: every panel CSS selector is scoped to the panel or button`, () => {
    const injected = loadProduct(file).injectedCss();
    assert.equal(typeof injected, 'string');
    const css = injected.replace(/\/\*[\s\S]*?\*\//g, '')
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

// Saves one 1-page chapter through the userscript's real downloadPdf. `gm(options, events)` plays Tampermonkey's
// GM_download; `events` records blob URL creation/revocation and <a download> clicks in order.
function saveJob(gm, { delays = { 60000: 1 } } = {}) {
  const events = [], clicks = [];
  class TestURL extends URL {
    static createObjectURL() { events.push('create'); return 'blob:https://viewer-ebook.books.com.tw/pdf'; }
    static revokeObjectURL() { events.push('revoke'); }
  }
  const document = { documentElement: { appendChild() {} }, getElementById: () => ({ innerHTML: '' }),
    createElement: () => ({ style: {}, click() { clicks.push(this.download); events.push('anchor'); }, remove() {} }) };
  const loaded = load('books_capture.user.js', () => ({ status: 200, body: png }), {
    document, Blob, URL: TestURL, GM_download: options => gm(options, events),
    setTimeout: (fn, ms, ...args) => fastRetry(fn, delays[ms] ?? ms, ...args),
  });
  loaded.api.useRealDownloadPdf();
  loaded.api.addUrl(`${base}i-001.jpg`);
  return { ...loaded, events, clicks };
}
const until = async check => { for (let i = 0; i < 200 && !check(); i++) await new Promise(r => setTimeout(r, 2)); assert.ok(check()); };

test('books_capture.user.js: success is reported only after GM_download finishes, and the blob URL lives until then', async () => {
  let pending;
  const job = saveJob(options => { pending = options; });
  const run = job.api.downloadChapters([{ name: '第一部/第一章', start: 1, end: 1 }]);
  await until(() => pending);
  assert.equal(pending.name, '第一部/第一章.pdf');
  assert.ok(!job.logs.some(log => /已儲存|已產生|完成/.test(log.text)), JSON.stringify(job.logs));
  assert.deepEqual(job.events, ['create']);
  pending.onload();
  await run;
  assert.deepEqual(job.events, ['create', 'revoke']);
  assert.deepEqual(job.clicks, []);
  assert.ok(job.logs.some(log => log.text === '第一章：已儲存 PDF（1 頁）' && log.cls === 'bk-ok'), JSON.stringify(job.logs));
  assert.ok(job.logs.some(log => log.text === '完成：1/1 個 PDF'));
});

test('books_capture.user.js: when GM_download fails, the <a download> fallback says the save cannot be confirmed', async () => {
  const job = saveJob(options => options.onerror({ error: 'not_whitelisted' }));
  await job.api.downloadChapters([{ name: '第一部/第?一章', start: 1, end: 1 }]);
  // A sanitized TOC path falls back to one flat file name.
  assert.deepEqual(job.clicks, ['第一部_第一章.pdf']);
  assert.ok(job.logs.some(log => /一章：已產生 PDF（1 頁），但 Tampermonkey 未確認存檔，已改用瀏覽器下載連結；無法確認是否存檔成功/.test(log.text) && log.cls !== 'bk-ok'), JSON.stringify(job.logs));
  assert.ok(job.logs.some(log => log.text === '完成：1/1 個 PDF（其中 1 個無法確認是否存檔成功）'));
  assert.match(job.api.diagnosticLines.join('\n'), /\[PDF_DOWNLOAD_FALLBACK\] GM_download 失敗：not_whitelisted/);
  // The blob URL is revoked only after the click, once the browser had time to start the download.
  await until(() => job.events.includes('revoke'));
  assert.deepEqual(job.events, ['create', 'anchor', 'revoke']);
});

// Tampermonkey's own ontimeout ends that download: fall back like onerror, without the "may be two files" note.
test('books_capture.user.js: when GM_download reports a timeout, each chapter falls back to <a download> as unconfirmed', async () => {
  const job = saveJob(options => options.ontimeout());
  await job.api.downloadChapters([{ name: 'first', start: 1, end: 1 }, { name: 'second', start: 1, end: 1 }]);
  assert.deepEqual(job.clicks, ['first.pdf', 'second.pdf']);
  assert.ok(!job.logs.some(log => log.cls === 'bk-ok' || /失敗/.test(log.text)), JSON.stringify(job.logs));
  assert.ok(job.logs.some(log => log.text === '完成：2/2 個 PDF（其中 2 個無法確認是否存檔成功）'), JSON.stringify(job.logs));
  assert.match(job.api.diagnosticLines.join('\n'), /\[PDF_DOWNLOAD_FALLBACK\] Tampermonkey 回報下載逾時/);
});

// The product waits 8 s before the permission hint and 120 s before falling back; tests shorten only those waits.
const PERMISSION_HINT = /Tampermonkey 尚未回應存檔要求：它可能開了一個「Browser API Downloads」授權分頁，請切過去按 Ok；按下後下載會繼續/;
const fastSave = { 8000: 1, 120000: 40, 60000: 1 };

test('books_capture.user.js: silent GM_download shows the permission hint once and keeps the blob URL, then a late OK saves', async () => {
  const pending = [], handles = [];
  const job = saveJob(options => { pending.push(options); const handle = { abort() { handles.push('abort'); } }; return handle; },
    { delays: { 8000: 1, 120000: 60000, 60000: 1 } });
  const run = job.api.downloadChapters([{ name: 'first', start: 1, end: 1 }, { name: 'second', start: 1, end: 1 }]);
  await until(() => job.logs.some(log => PERMISSION_HINT.test(log.text)));
  assert.deepEqual(job.events, ['create'], 'the blob URL is not revoked while waiting for permission');
  assert.equal(pending.length, 1);
  pending[0].onload();
  await until(() => pending.length === 2);
  // The second file keeps waiting for its own answer without a second hint.
  await new Promise(r => setTimeout(r, 20));
  pending[1].onload();
  await run;
  assert.equal(job.logs.filter(log => PERMISSION_HINT.test(log.text)).length, 1, JSON.stringify(job.logs));
  assert.deepEqual(job.events, ['create', 'revoke', 'create', 'revoke']);
  assert.deepEqual(job.clicks, []);
  assert.deepEqual(handles, []);
  assert.ok(job.logs.some(log => log.text === 'first：已儲存 PDF（1 頁）' && log.cls === 'bk-ok'), JSON.stringify(job.logs));
  assert.ok(job.logs.some(log => log.text === '完成：2/2 個 PDF'), JSON.stringify(job.logs));
});

test('books_capture.user.js: when GM_download never answers, the save is cancelled and falls back once, and later files skip the wait', async () => {
  const pending = [], aborted = [];
  const job = saveJob(options => { pending.push(options); return { abort() { aborted.push(options.name); } }; }, { delays: fastSave });
  const started = Date.now();
  await job.api.downloadChapters([1, 2, 3].map(n => ({ name: `ch${n}`, start: 1, end: 1 })));
  assert.ok(Date.now() - started < 2000);
  assert.equal(pending.length, 1, 'only the first file waits on GM_download');
  assert.deepEqual(aborted, ['ch1.pdf'], 'the original GM_download is cancelled before falling back');
  assert.deepEqual(job.clicks, ['ch1.pdf', 'ch2.pdf', 'ch3.pdf']);
  assert.equal(job.logs.filter(log => PERMISSION_HINT.test(log.text)).length, 1, JSON.stringify(job.logs));
  assert.ok(job.logs.some(log => /ch1：已產生 PDF（1 頁），但 Tampermonkey 未確認存檔，已改用瀏覽器下載連結；無法確認是否存檔成功/.test(log.text)));
  assert.ok(job.logs.some(log => log.text === '完成：3/3 個 PDF（其中 3 個無法確認是否存檔成功）'), JSON.stringify(job.logs));
  assert.ok(!job.logs.some(log => log.cls === 'bk-ok' || /失敗/.test(log.text)), JSON.stringify(job.logs));
  const diagnostics = job.api.diagnosticLines.join('\n');
  assert.match(diagnostics, /\[PDF_DOWNLOAD_FALLBACK\] Tampermonkey 120 秒內未回報結果（可能仍在等待授權），已嘗試取消原本的下載/);
  assert.match(diagnostics, /\[PDF_DOWNLOAD_FALLBACK\] 本次工作先前的 GM_download 未回應/);
  // The blob URL is revoked only after its <a download> click.
  await until(() => job.events.filter(e => e === 'revoke').length === 3);
  assert.deepEqual(job.events, ['create', 'anchor', 'create', 'anchor', 'create', 'anchor', 'revoke', 'revoke', 'revoke']);
  // Tampermonkey finishing the cancelled download anyway is reported as a likely duplicate, not as a second success.
  pending[0].onload();
  assert.ok(job.logs.some(log => /ch1：Tampermonkey 在改用瀏覽器下載連結之後才完成原本的下載，下載資料夾可能有兩份相同的 PDF/.test(log.text)), JSON.stringify(job.logs));
  assert.equal(job.logs.filter(log => log.cls === 'bk-ok').length, 0);
});

test('books_capture.user.js: stop while waiting for GM_download ends the job at once without reporting a save', async () => {
  const pending = [], aborted = [];
  const job = saveJob(options => { pending.push(options); return { abort() { aborted.push(options.name); } }; },
    { delays: { 8000: 1, 120000: 60000, 60000: 1 } });
  job.api.start();
  const run = job.api.downloadChapters([{ name: 'first', start: 1, end: 1 }, { name: 'second', start: 1, end: 1 }]);
  await until(() => job.logs.some(log => PERMISSION_HINT.test(log.text)));
  const stopped = Date.now();
  job.api.stop();
  await assert.rejects(run, { name: 'AbortError' });
  assert.ok(Date.now() - stopped < 500);
  assert.equal(pending.length, 1, 'the second chapter never starts');
  assert.deepEqual(aborted, ['first.pdf']);
  assert.deepEqual(job.events, ['create', 'revoke']);
  assert.deepEqual(job.clicks, []);
  assert.ok(!job.logs.some(log => /已儲存|已產生|完成/.test(log.text)), JSON.stringify(job.logs));
  assert.match(job.api.diagnosticLines.join('\n'), /\[PDF_DOWNLOAD_STOPPED\]/);
  // A late answer after stop changes nothing except a note to delete the file.
  pending[0].onload();
  assert.deepEqual(job.events, ['create', 'revoke']);
  assert.ok(!job.logs.some(log => log.cls === 'bk-ok'));
  assert.ok(job.logs.some(log => /first：已停止，但 Tampermonkey 仍完成了下載/.test(log.text)), JSON.stringify(job.logs));
});

test('books_capture.user.js: stop also works when GM_download returns no abort()', async () => {
  let pending;
  const job = saveJob(options => { pending = options; }, { delays: { 8000: 60000, 120000: 60000 } });
  job.api.start();
  const run = job.api.downloadChapters([{ name: 'only', start: 1, end: 1 }]);
  await until(() => pending);
  job.api.stop();
  await assert.rejects(run, { name: 'AbortError' });
  assert.deepEqual(job.events, ['create', 'revoke']);
  assert.match(job.api.diagnosticLines.join('\n'), /\[PDF_DOWNLOAD_ABORT\] GM_download 未提供 abort\(\)/);
});

test('books_capture.user.js: a reader call that never answers times out as a navigation error', async () => {
  const reader = fakeReader(5);
  reader.rendition.display = () => new Promise(() => {});
  const delays = [];
  const { api } = load('books_capture.user.js', () => ({ status: 404 }), { unsafeWindow: reader.window,
    setTimeout: (fn, ms, ...args) => {
      delays.push(ms);
      const timer = setTimeout(fn, ms === 50000 ? 5 : ms, ...args);
      if (ms >= 30000) timer.unref(); // the bridge's own 30 s engine timeout outlives this test
      return timer;
    } });
  await assert.rejects(api.readerRequest('chapter', 0), { name: 'ReaderNavigationError', message: '閱讀器定位介面逾時，請重新整理後再試' });
  // The caller waits longer than the bridge's own 44 s worst case.
  assert.ok(delays.includes(50000), JSON.stringify(delays));
});

test('books_capture.user.js: stop rejects an outstanding reader call at once and blocks further calls', async () => {
  const reader = fakeReader(5);
  reader.rendition.display = () => new Promise(() => {});
  const { api } = load('books_capture.user.js', () => ({ status: 404 }), { unsafeWindow: reader.window,
    setTimeout: (fn, ms, ...args) => { const timer = setTimeout(fn, ms, ...args); if (ms >= 30000) timer.unref(); return timer; } });
  api.start();
  const pending = api.readerRequest('chapter', 0);
  const started = Date.now();
  api.stop();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.ok(Date.now() - started < 1000);
  assert.throws(() => api.readerRequest('info'), { name: 'AbortError' });
});

test('books_capture.user.js: image requests go only to https streaming-ebook', async () => {
  const { api, requests } = load('books_capture.user.js', () => ({ status: 200, body: png }));
  api.addUrl('http://streaming-ebook.books.com.tw/book/item/i-001.jpg?DownloadToken=t');
  await assert.rejects(api.fetchPageImage(1), /圖片網址不在允許範圍/);
  api.setApi('https://evil.example/book', 'fresh');
  await assert.rejects(api.fetchPageImage(2), /圖片網址不在允許範圍/);
  assert.deepEqual(requests, []);
});

test('books_capture.user.js: API requests are limited to the two endpoints and a download link on another host is ignored', async () => {
  const requests = [];
  let link = 'https://evil.example/book';
  const { api, window } = load('books_capture.user.js', () => ({ status: 404 }), {
    GM_xmlhttpRequest(options) {
      requests.push(new URL(options.url).pathname);
      if (options.url.startsWith('https://streaming-ebook.books.com.tw/')) return options.onload({ status: 404 });
      const json = options.url.includes('BookDownLoadURL') ? { download_link: link, download_token: 'api-token' } : { records: [] };
      options.onload({ status: 200, responseText: JSON.stringify(json) });
    },
  });
  window.location.search = '?book_uni_id=E1_fixedlayout_normal';
  await assert.rejects(api.gmGet('https://appapi-ebook.books.com.tw/V1.7/CMSAPIApp/Other'), /request failed/);
  await assert.rejects(api.gmGet('https://evil.example/V1.7/CMSAPIApp/BookInfo'), /request failed/);
  await api.fetchBookMeta();
  assert.deepEqual(requests, ['/V1.7/CMSAPIApp/BookInfo', '/V1.7/CMSAPIApp/BookDownLoadURL']);
  await assert.rejects(api.fetchPageImage(2), /尚未取得圖片網址/);
  assert.match(api.diagnosticLines.join('\n'), /\[API_LINK_REJECTED\]/);
  link = 'https://streaming-ebook.books.com.tw/book';
  await api.fetchBookMeta();
  await assert.rejects(api.fetchPageImage(2), /HTTP 404/);
  assert.ok(requests.includes('/book/item/i-002.jpg'), JSON.stringify(requests));
});

test('books_capture.user.js: the script leaves the page fetch and XMLHttpRequest untouched', () => {
  const fetch = () => {}, open = function () {};
  const page = { location: { origin: 'https://viewer-ebook.books.com.tw', search: '' }, fetch, XMLHttpRequest: { prototype: { open } } };
  page.top = page.self = page;
  load('books_capture.user.js', () => ({ status: 404 }), { unsafeWindow: page });
  assert.equal(page.fetch, fetch);
  assert.equal(page.XMLHttpRequest.prototype.open, open);
});

test('books_capture.user.js: metadata pins pdf-lib to the bundled bytes and runs only in the reader top frame', () => {
  const source = fs.readFileSync(path.join(__dirname, '../books_capture.user.js'), 'utf8');
  const header = source.slice(0, source.indexOf('// ==/UserScript=='));
  const meta = key => [...header.matchAll(new RegExp(`^// @${key}\\s+(.*)$`, 'gm'))].map(m => m[1].trim());
  const bundled = crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '../extension/lib/pdf-lib.min.js'))).digest('hex');
  assert.deepEqual(meta('require'), [`https://unpkg.com/pdf-lib@1.17.1/dist/pdf-lib.min.js#sha256=${bundled}`]);
  assert.deepEqual(meta('match'), ['https://viewer-ebook.books.com.tw/viewer/epub_v3/*']);
  assert.deepEqual(meta('connect'), ['streaming-ebook.books.com.tw', 'appapi-ebook.books.com.tw']);
  assert.deepEqual(meta('run-at'), ['document-idle']);
  assert.match(header, /^\/\/ @noframes$/m);
  assert.deepEqual(meta('all-frames'), []);
  // Version consistency itself is checked by scripts/release.cjs (tests/release.test.cjs).
  assert.equal(meta('version').length, 1);
});

// Text-EPUB job whose sections export the given fonts strings; confirm answers are scripted.
function fontJob(fontsBySection, answers) {
  const loaded = load('extension/content.js', () => ({ status: 200 }));
  const prompts = [];
  loaded.window.confirm = message => { prompts.push(message); return answers.shift(); };
  loaded.api.setReaderRequest(async (operation, section) => ({ section, html: '<p>文</p>', fonts: fontsBySection[section], textLength: 1, images: 0 }));
  const sent = () => {
    const appended = loaded.messages.filter(msg => msg.type === 'REFLOW_APPEND');
    return [...new Set(appended.map(msg => msg.id))].map(id => sentSections(appended.filter(msg => msg.id === id)));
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

for (const file of both) {
  test(`${file}: page_NNNN.jpg book downloads every section in spine order with a blank end`, async () => {
    const { api, downloads, requests, logs, url } = openReader(file, byMagic, 5, i => `page_${String(i + 1).padStart(4, '0')}.jpg`, false);
    await api.downloadWholeBook('Book', '');
    assert.equal(downloads.length, 1, JSON.stringify(logs));
    assert.equal((await PDFLib.PDFDocument.load(downloads[0].bytes)).getPageCount(), 6);
    assert.deepEqual(requests, [0, 1, 2, 3, 4, 5].map(url));
    const diagnostics = api.diagnosticLines.join('\n');
    assert.match(diagnostics, /\[PAGE_NUMBERING\]/);
    assert.match(diagnostics, /\[BOOK_END\] 書末第 6 頁，已核對 section 5/);
    assert.ok(!diagnostics.includes('BOOK_END_UNKNOWN'));
  });

  test(`${file}: cover.jpg + imgNNNN.jpg book is numbered as one book (cover = page 1) and checks the end page`, async () => {
    const { api, downloads, requests, logs, url, operations } = openReader(file, byMagic, 4, i => i === 0 ? 'cover.jpg' : `img${String(i).padStart(4, '0')}.jpg`);
    api.addUrl(url(0)); // the cover seen by the page scan first is page 0 by name; spine numbering replaces it
    await assert.rejects(api.downloadWholeBook('Book', '6'), /結束頁超過書末（第 5 頁）/);
    await api.downloadWholeBook('Book', '3');
    assert.equal(downloads.length, 1, JSON.stringify(logs));
    assert.equal((await PDFLib.PDFDocument.load(downloads[0].bytes)).getPageCount(), 3);
    assert.deepEqual(requests, [0, 1, 2].map(url));
    assert.ok(!operations().includes('page 0'));
  });

  test(`${file}: unordered jpg/png book verifies TOC ranges and downloads each section with its own signed URL`, async () => {
    const { api, downloads, requests, logs, url, operations } = openReader(file, byMagic, 6, i => mixNames[i]);
    api.setToc(['封面', '第一章'], [0, 1]);
    const chapters = await api.downloadSelectedToc(null, true);
    assert.equal(JSON.stringify(chapters.map(c => [c.start, c.end])), '[[1,2],[3,7]]');
    // The book end (and with it the numbering rule) is confirmed before any TOC target.
    assert.deepEqual(operations().slice(0, 3), ['info', 'toc', 'lastPage']);
    await api.downloadSelectedToc();
    assert.equal(downloads.length, 2, JSON.stringify(logs));
    assert.deepEqual(await Promise.all(downloads.map(async d => (await PDFLib.PDFDocument.load(d.bytes)).getPageCount())), [2, 5]);
    assert.deepEqual(requests, [0, 1, 2, 3, 4, 5, 6].map(url));
  });

  test(`${file}: an i-N.jpg book keeps its file-name pages and never switches numbering`, async () => {
    const { api, downloads, requests, url } = openReader(file, () => ({ status: 200, body: png }), 5);
    await api.downloadWholeBook('Book', '');
    assert.equal((await PDFLib.PDFDocument.load(downloads[0].bytes)).getPageCount(), 5);
    assert.deepEqual(requests, [1, 2, 3, 4, 5].map(url));
    assert.ok(!api.diagnosticLines.join('\n').includes('PAGE_NUMBERING'));
  });
}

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

test('extension: a text PDF over the one-job limit stops during export, before anything is sent to the worker', async () => {
  const limit = 1000; // the real limit is 384 MiB of section data (see tests/reflow.test.cjs)
  const { api, messages, logs } = load('extension/content.js', () => ({ status: 200 }), {
    patch: source => source.replace('const MAX_REFLOW_DATA = 384 * 1024 * 1024', `const MAX_REFLOW_DATA = ${limit}`),
  });
  const exported = [];
  api.setReaderRequest(async (operation, section) => {
    exported.push(section);
    return { section, html: `<p>${'文'.repeat(400)}</p>`, fonts: '', textLength: 400, images: 0 };
  });
  api.start();
  await assert.rejects(api.downloadReflowChapters([{ name: '書', ranges: [1, 2, 3, 4, 5].map(section => ({ section })) }], '書'),
    /「書」的文字與圖片資料超過單一 PDF 的上限（約 0\.0 億字元），已在列印前停止。請改用分章節下載/);
  assert.deepEqual(exported, [1, 2, 3]);
  assert.equal(messages.filter(msg => /^REFLOW_/.test(msg.type)).length, 0);
  assert.match(api.diagnosticLines.join('\n'), /\[REFLOW_TOO_LARGE\] section 3/);
  assert.ok(!logs.some(log => log.cls === 'bk-ok'));
});

test('extension: a text PDF under the limit is sent as one JSON line per section in chunks of at most 256 Ki characters', async () => {
  const { api, messages } = load('extension/content.js', () => ({ status: 200 }));
  const big = `<p>${'字'.repeat(300 * 1024)}</p>`;
  api.setReaderRequest(async (operation, section) => ({ section, html: section === 2 ? big : '<p>短</p>', fonts: '', textLength: 1, images: 0 }));
  await api.downloadReflowChapters([{ name: '書', ranges: [{ section: 1 }, { section: 2 }, { section: 3 }] }], '書');
  const appended = messages.filter(msg => msg.type === 'REFLOW_APPEND');
  assert.ok(appended.every(msg => msg.data.length <= 256 * 1024));
  assert.deepEqual(appended.map(msg => msg.index), appended.map((_, i) => i));
  assert.deepEqual(sentSections(appended).map(item => [item.section, item.html.length]), [[1, 8], [2, big.length], [3, 8]]);
});

test('extension: stop while the PDF is being saved ends the job at once and cancels the save', async () => {
  const sent = [];
  let finishSeen = false;
  const chrome = { runtime: { id: 'test', sendMessage(msg, reply) {
    sent.push(msg.type);
    if (msg.type === 'FETCH_IMG') return reply({ ok: true, status: 200, b64: png.toString('base64') });
    if (msg.type === 'PDF_STREAM_FINISH') { finishSeen = true; return; } // the download never completes
    reply({ ok: true });
  } } };
  const { api, logs } = load('extension/content.js', () => ({ status: 200, body: png }), { chrome, btoa });
  api.useRealDownloadPdf();
  api.addUrl(`${base}i-001.jpg`);
  api.start();
  const run = api.downloadChapters([{ name: 'first', start: 1, end: 1 }, { name: 'second', start: 1, end: 1 }]);
  await until(() => finishSeen);
  const stopped = Date.now();
  api.stop();
  await assert.rejects(run, { name: 'AbortError' });
  assert.ok(Date.now() - stopped < 500);
  assert.deepEqual(sent.filter(type => type.startsWith('PDF_STREAM_')), ['PDF_STREAM_START', 'PDF_STREAM_CHUNK', 'PDF_STREAM_FINISH', 'PDF_STREAM_ABORT']);
  assert.ok(!logs.some(log => log.cls === 'bk-ok'), JSON.stringify(logs));
});

// ---------- The whole product, panel included: button handler → withProgress → download → save ----------
// A minimal DOM: elements are plain objects; ids inside innerHTML strings become elements of their own.
function fakeDom() {
  const byId = new Map();
  const make = tag => {
    const el = {
      tagName: tag.toUpperCase(), children: [], style: {}, dataset: {}, listeners: {}, value: '', disabled: false,
      textContent: '', scrollTop: 0, parts: new Map(),
      classList: { add() {}, remove() {}, toggle() {} },
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
      removeEventListener() {},
      appendChild(child) { this.children.push(child); if (child.id) byId.set(child.id, child); return child; },
      // innerHTML: only the ids matter; `querySelector` returns one stable child per selector.
      set innerHTML(html) {
        this.html = html; this.children = []; this.parts.clear();
        for (const [, id] of String(html).matchAll(/id="([^"]+)"/g)) byId.set(id, Object.assign(make('div'), { id }));
      },
      get innerHTML() { return this.html || ''; },
      querySelector(selector) { if (!this.parts.has(selector)) this.parts.set(selector, make('span')); return this.parts.get(selector); },
      querySelectorAll: () => [],
      click() { for (const fn of this.listeners.click || []) fn({ target: this }); },
      remove() {},
    };
    return el;
  };
  const document = {
    documentElement: make('html'), body: make('body'), head: make('head'),
    getElementById: id => byId.get(id) || null,
    createElement: make,
    querySelector: selector => (byId.get(selector) || byId.set(selector, make('div')).get(selector)),
    querySelectorAll: () => [],
    addEventListener() {},
  };
  for (const root of [document.documentElement, document.body]) root.appendChild = function (child) { this.children.push(child); if (child.id) byId.set(child.id, child); return child; };
  const panelLog = () => (byId.get('bk-log')?.children || []).map(line => line.querySelector('span').textContent);
  return { document, byId, panelLog };
}

// Runs the complete file on a fresh fakeReader page. The extension talks to the real reader-bridge.js over the page's
// postMessage and to a fake service worker; the userscript uses the page through unsafeWindow and fake GM_* APIs.
function loadProduct(file, { finish = true } = {}) {
  const reader = fakeReader(5);
  const { document, byId, panelLog } = fakeDom();
  const listeners = new Set(), sent = [], saved = [], gmPending = [], styles = [];
  // One page window shared by the bridge (MAIN world) and the content script, as in Chrome.
  Object.assign(reader.window, {
    location: { ...reader.window.location, hostname: 'viewer-ebook.books.com.tw' },
    addEventListener(type, fn) { if (type === 'message') listeners.add(fn); },
    removeEventListener(type, fn) { listeners.delete(fn); },
    postMessage(data) { setTimeout(() => { for (const fn of [...listeners]) fn({ source: reader.window, origin: reader.window.location.origin, data }); }); },
  });
  const blobs = new Map();
  class TestURL extends URL {
    static createObjectURL(blob) { const url = `blob:test/${blobs.size}`; blobs.set(url, blob); return url; }
    static revokeObjectURL() {}
  }
  let chunks = [];
  const image = () => png;
  const context = vm.createContext({
    Uint8Array, URL: TestURL, URLSearchParams, AbortController, DOMException, Blob, document,
    MutationObserver: class { observe() {} }, setInterval() {}, clearInterval, clearTimeout,
    // withProgress keeps a failed or stopped job's message up for 1.5 s; tests shorten that and the retry wait.
    setTimeout: (fn, ms, ...args) => fastRetry(fn, ms === 1500 ? 1 : ms, ...args),
    console: { debug() {} }, atob: value => Buffer.from(value, 'base64').toString('binary'), btoa,
    chrome: { runtime: { id: 'test', onMessage: { addListener() {} }, sendMessage(msg, reply) {
      sent.push(msg.type);
      if (msg.type === 'FETCH_IMG') return reply({ ok: true, status: 200, b64: image(msg.url).toString('base64') });
      if (msg.type === 'PDF_STREAM_START') { chunks = []; saved.push({ name: msg.filename }); }
      if (msg.type === 'PDF_STREAM_CHUNK') chunks.push(Buffer.from(msg.b64, 'base64'));
      if (msg.type === 'PDF_STREAM_FINISH') {
        if (!finish) return; // the browser download never completes
        saved.at(-1).bytes = Buffer.concat(chunks);
        return reply({ ok: true, downloadId: 1, bytes: saved.at(-1).bytes.length });
      }
      reply({ ok: true });
    } } },
    GM_addStyle(css) { styles.push(css); },
    GM_xmlhttpRequest(options) { setTimeout(() => options.onload({ status: 200, response: Uint8Array.from(image(options.url)).buffer })); },
    GM_download(options) {
      const entry = { name: options.name };
      saved.push(entry);
      gmPending.push(options);
      if (finish) blobs.get(options.url).arrayBuffer().then(buffer => { entry.bytes = Buffer.from(buffer); options.onload(); });
      return { abort() {} };
    },
  });
  if (file === 'extension/content.js') {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../extension/reader-bridge.js'), 'utf8'), vm.createContext({
      window: reader.window, URLSearchParams, clearTimeout, setTimeout: (fn, ms) => setTimeout(fn, ms >= 30000 ? ms : Math.min(ms, 1)),
    }));
    context.window = reader.window;
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../extension/lib/pdf-lib.min.js'), 'utf8'), context);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../extension/reflow-plan.js'), 'utf8'), context);
  } else {
    const window = { location: reader.window.location, addEventListener() {}, removeEventListener() {} };
    window.top = window.self = window;
    Object.assign(context, { window, unsafeWindow: reader.window });
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../extension/lib/pdf-lib.min.js'), 'utf8'), context);
  }
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), context);
  const diagnostics = () => byId.get('bk-debug-log')?.textContent || '';
  const injectedCss = () => file === 'extension/content.js' ? byId.get('bk-style')?.textContent : styles.at(-1);
  return { byId, panelLog, saved, sent, gmPending, diagnostics, injectedCss, ended: () => /\[END\] 工作結束/.test(diagnostics()) };
}

for (const file of both) {
  test(`${file}: the panel's whole-book button runs the download through withProgress and saves one PDF`, async () => {
    const product = loadProduct(file);
    const { byId } = product;
    assert.ok(byId.get('bk-fab'), 'the floating button is added at boot');
    byId.get('bk-whole-title').value = 'Book';
    const button = byId.get('bk-whole-btn');
    button.click();
    // withProgress: the button is hidden and Stop enabled while the job runs.
    assert.equal(button.style.display, 'none');
    assert.equal(byId.get('bk-stop').disabled, false);
    await until(product.ended);
    assert.deepEqual(product.saved.map(entry => entry.name), ['Book.pdf']);
    assert.equal((await PDFLib.PDFDocument.load(product.saved[0].bytes)).getPageCount(), 5);
    const saved = file === 'extension/content.js' ? 'Book：已產生 PDF（5 頁）' : 'Book：已儲存 PDF（5 頁）';
    assert.deepEqual(product.panelLog(), [saved, '完成：1/1 個 PDF']);
    assert.match(product.diagnostics(), /\[START\] 版本 \d+\.\d+\.\d+/);
    // …and everything is restored afterwards.
    assert.deepEqual([button.style.display, byId.get('bk-stop').disabled, byId.get('bk-progress').style.display], ['', true, 'none']);
  });

  test(`${file}: the panel's Stop button ends a job that is waiting for the PDF to be saved`, async () => {
    const product = loadProduct(file, { finish: false });
    const { byId } = product;
    byId.get('bk-whole-title').value = 'Book';
    byId.get('bk-whole-btn').click();
    await until(() => product.sent.includes('PDF_STREAM_FINISH') || product.gmPending.length);
    byId.get('bk-stop').click();
    await until(product.ended);
    assert.deepEqual(product.panelLog(), ['已停止下載。']);
    if (file === 'extension/content.js') assert.equal(product.sent.at(-1), 'PDF_STREAM_ABORT');
    assert.equal(byId.get('bk-whole-btn').style.display, '');
  });
}
