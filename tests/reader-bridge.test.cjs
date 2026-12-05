const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
// Paths are relative to the repository root, whatever the working directory.
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

function setup({ initial = 34, delay = 0, wrongImage = false, wrongLocation = false, fail = false, offset = 0, reflowable = false } = {}) {
  let page = initial, location = initial, requests = [], listener;
  const pending = new Map(), resizeListeners = new Set(), progress = [], docs = new Map();
  const children = Object.fromEntries(Array.from({ length: 59 }, (_, i) => [`chapterItem-${i}`, {
    _chapterData: { index: i, label: `Chapter ${i}`, href: `section-${i + offset}.xhtml` },
  }]));
  const get = value => {
    const index = typeof value === 'number' ? value : Number(value.match(/section-(\d+)\.xhtml/)?.[1]);
    return Number.isInteger(index) && index >= 0 && index < 100 ? { index, href: `section-${index}.xhtml` } : null;
  };
  const rendition = {
    async display(target) {
      requests.push(target);
      if (fail) throw new Error('display failed');
      await new Promise(resolve => setTimeout(resolve, delay));
      const section = get(target).index;
      location = wrongLocation ? initial : section;
      page = wrongImage ? initial : section - offset;
    },
    currentLocation: () => ({ start: { index: location }, end: { index: location } }),
    // A rendered view keeps its document until the reader renders that position again (see `rerender`).
    views: () => {
      const key = `${location}:${page}`;
      if (!docs.has(key)) docs.set(key, { index: location, contents: { document: { body: { textContent: '中文文字章節', querySelector: () => null }, querySelectorAll: () => reflowable ? [] : [{
        getAttributeNS: () => null,
        getAttribute: name => name === 'href' ? `https://streaming-ebook.books.com.tw/book/item/${page === 0 ? 'cover' : `i-${String(page).padStart(3, '0')}`}.jpg?checksum=book&DownloadToken=page-${page}` : null,
      }] } } });
      return [docs.get(key)];
    },
  };
  const viewArray = rendition.views;
  rendition.views = () => ({ all: viewArray });
  const window = {
    location: { origin: 'https://viewer-ebook.books.com.tw' },
    jQuery: { epubViewer: { serverData: { bookInfo: { book: { package: { metadata: { layout: reflowable ? 'reflowable' : 'pre-paginated' } }, spine: { get, last: () => get(99), spineItems: Array.from({length:100},(_,i)=>({...get(i),linear:i!==98})) }, rendition } } }, children: { panelManager: { children: { panelInfo: { children } } } } } },
    booksExportReflowDocument: async doc => ({ html: `<p>${doc.body.textContent}</p>`, fonts: '', textLength: doc.body.textContent.length, images: 0 }),
    addEventListener: (type, fn) => { if (type === 'message') listener = fn; else if (type === 'resize') resizeListeners.add(fn); },
    removeEventListener: (type, fn) => { if (type === 'resize') resizeListeners.delete(fn); },
    postMessage: msg => {
      if (msg.source === 'BOOKS_DOWNLOADER_READER_PROGRESS') progress.push(msg.detail);
      if (msg.source === 'BOOKS_DOWNLOADER_READER_RESPONSE') { pending.get(msg.id)(msg); pending.delete(msg.id); }
    },
  };
  window.top = window.self = window;
  const context = vm.createContext({ window, URLSearchParams, setTimeout: (fn, ms) => setTimeout(fn, ms >= 30000 ? ms : Math.min(ms, 1)), clearTimeout, Promise, Map, Set, Number, Object });
  vm.runInContext(read('extension/reader-bridge.js'), context);
  let serial = 0;
  function send(operation, index) {
    const id = String(++serial);
    return new Promise(resolve => {
      pending.set(id, resolve);
      listener({ source: window, origin: window.location.origin, data: { source: 'BOOKS_DOWNLOADER_READER_REQUEST', id, operation, index } });
    });
  }
  // `resize` fires a burst of real-viewport resize events; `goto` moves the reader by itself (no display call).
  const resize = () => { for (let i = 0; i < 8; i++) [...resizeListeners].forEach(fn => fn({ type: 'resize' })); };
  const goto = section => { location = section; page = section - offset; };
  const rerender = () => docs.clear();
  return { send, requests, rendition, window, listener: () => listener, resize, goto, rerender, resizeListeners, progress };
}

test('all 59 chapters use their declared targets, including cover from old page 34', async () => {
  const { send, requests } = setup({ initial: 34 });
  const toc = await send('toc');
  assert.equal(toc.result.length, 59);
  for (let i = 0; i < 59; i++) {
    const r = await send('chapter', i);
    assert.equal(r.ok, true);
    assert.equal(r.result.section, i);
    assert.equal(r.result.images[0].page, i);
  }
  assert.equal(requests.length, 59);
  assert.equal(requests[0], 'section-0.xhtml');
});

test('old page can remain stable for over 450ms without being accepted', async () => {
  const { send } = setup({ initial: 917, delay: 700 });
  const start = Date.now();
  const r = await send('chapter', 0);
  assert.ok(Date.now() - start >= 650);
  assert.equal(r.result.images[0].page, 0);
});

test('wrong engine location is rejected instead of becoming a chapter anchor', async () => {
  const { send } = setup({ initial: 34, wrongLocation: true });
  const r = await send('chapter', 0);
  assert.equal(r.ok, false);
  assert.match(r.error, /目標未核對成功/);
});

test('numbered page candidate must match the actual image page', async () => {
  const { send, rendition } = setup();
  await send('chapter', 0);
  await send('chapter', 1);
  // A misleading fixed-layout offset is rejected using the actual displayed image.
  rendition.views = () => [{ index: 2, contents: { document: { querySelectorAll: () => [{
    getAttributeNS: () => null, getAttribute: () => 'https://streaming-ebook.books.com.tw/book/item/i-034.jpg?checksum=book',
  }] } } }];
  const r = await send('page', 2);
  assert.equal(r.ok, false);
  assert.match(r.error, /目標未核對成功/);
});

test('verified fixed-layout offset does not require page number to equal spine index', async () => {
  const { send } = setup({ offset: 3 });
  await send('chapter', 0);
  await send('chapter', 1);
  const r = await send('page', 16);
  assert.equal(r.ok, true);
  assert.equal(r.result.section, 19);
  assert.equal(r.result.images[0].page, 16);
});

test('display failure prevents subsequent navigation from overlapping unresolved work', async () => {
  const { send, requests } = setup({ fail: true });
  assert.equal((await send('chapter', 0)).ok, false);
  const next = await send('chapter', 1);
  assert.equal(next.ok, false);
  assert.match(next.error, /前次閱讀器定位未完成/);
  assert.equal(requests.length, 1);
});

test('a failed navigation blocks the rest of its job but the next job (info) can navigate again', async () => {
  const { send, rendition } = setup();
  const display = rendition.display;
  rendition.display = async () => { throw new Error('display failed'); };
  assert.equal((await send('chapter', 0)).ok, false);
  rendition.display = display;
  assert.match((await send('chapter', 1)).error, /前次閱讀器定位未完成/);
  assert.equal((await send('info')).ok, true);
  const next = await send('chapter', 1);
  assert.equal(next.ok, true);
  assert.equal(next.result.section, 1);
});

test('concurrent navigation requests are serialized', async () => {
  const { send, requests } = setup({ delay: 15 });
  const [first, second] = await Promise.all([send('chapter', 0), send('chapter', 1)]);
  assert.equal(first.result.images[0].page, 0);
  assert.equal(second.result.images[0].page, 1);
  assert.deepEqual(requests, ['section-0.xhtml', 'section-1.xhtml']);
});

test('requests from another window or origin cannot invoke the reader', () => {
  const { listener, window, requests } = setup();
  const data = { source: 'BOOKS_DOWNLOADER_READER_REQUEST', id: 'bad', operation: 'chapter', index: 0 };
  listener()({ source: {}, origin: window.location.origin, data });
  listener()({ source: window, origin: 'https://example.com', data });
  assert.equal(requests.length, 0);
});


test('book end is obtained from the last actual reader section', async () => {
  const { send } = setup({ offset: 3 });
  const r = await send('lastPage');
  assert.equal(r.ok, true);
  assert.equal(r.result.section, 99);
  assert.equal(r.result.images[0].page, 96);
});

test('reflowable text chapters confirm without a numbered image', async () => {
  const {send}=setup({reflowable:true});
  const info=await send('info'); assert.equal(info.result.mode,'reflowable');
  assert.ok(!info.result.sections.includes(98));
  const result=await send('chapter',1);assert.equal(result.ok,true);assert.equal(result.result.section,1);assert.equal(result.result.images.length,0);
  const exported=await send('exportSection',1);assert.equal(exported.ok,true);assert.match(exported.result.html,/中文文字章節/);
});
test('reflowable export still rejects wrong locations and non-linear sections', async () => {
  const wrong=setup({reflowable:true,wrongLocation:true});
  assert.equal((await wrong.send('chapter',1)).ok,false);
  const {send}=setup({reflowable:true});assert.equal((await send('exportSection',98)).ok,false);
});

// A real viewport resize: the reader drops its views, then shows `back` again by itself a moment later.
function relayouts(t) {
  const { rendition } = t, { currentLocation, views } = rendition;
  return (back, ms = 3) => {
    Object.assign(rendition, { currentLocation: () => null, views: () => [] });
    t.resize();
    setTimeout(() => { t.goto(back); t.rerender?.(); Object.assign(rendition, { currentLocation, views }); }, ms);
  };
}

test('a resize that drops the views and returns the reader to its old section re-displays the target', async () => {
  const t = setup({ initial: 2 }), relayout = relayouts(t), display = t.rendition.display;
  t.rendition.display = async target => { await display(target); if (t.requests.length === 1) relayout(2); };
  const r = await t.send('chapter', 0);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.result.images[0].page, 0);
  assert.deepEqual(t.requests, ['section-0.xhtml', 'section-0.xhtml']);
  assert.deepEqual(t.progress, ['視窗尺寸改變，閱讀器重新排版後重新定位 section 0（第 1 次）']);
  assert.equal(t.resizeListeners.size, 0);
});

test('a resize after which the reader shows the target again needs no second display', async () => {
  const t = setup({ initial: 2 }), relayout = relayouts(t), display = t.rendition.display;
  t.rendition.display = async target => { await display(target); relayout(0); };
  const r = await t.send('chapter', 0);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.result.images[0].page, 0);
  assert.equal(t.requests.length, 1);
  assert.deepEqual(t.progress, []);
  assert.equal(t.resizeListeners.size, 0);
});

test('a reader that never settles on the target fails after two re-displays and blocks the job', async () => {
  const t = setup({ initial: 2 }), relayout = relayouts(t), display = t.rendition.display;
  t.rendition.display = async target => { await display(target); relayout(2); };
  const storm = setInterval(t.resize, 1); // resizes keep coming: the settle wait is capped
  const r = await t.send('chapter', 0);
  clearInterval(storm);
  assert.equal(r.ok, false);
  assert.match(r.error, /閱讀器目標未核對成功（section 0）/);
  assert.equal(t.requests.length, 3);
  assert.equal(t.progress.length, 2);
  assert.equal(t.resizeListeners.size, 0);
  assert.match((await t.send('chapter', 1)).error, /前次閱讀器定位未完成/);
});

test('a target shown at once needs one display and the resize listener is removed', async () => {
  const ok = setup();
  assert.equal((await ok.send('chapter', 3)).ok, true);
  assert.equal(ok.requests.length, 1);
  assert.deepEqual(ok.progress, []);
  assert.equal(ok.resizeListeners.size, 0);
});

test('a reader that snaps back to its old section without a resize event is displayed again once', async () => {
  const t = setup({ initial: 2 }), display = t.rendition.display;
  t.rendition.display = async target => { await display(target); if (t.requests.length === 1) t.goto(2); };
  const r = await t.send('chapter', 0);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.result.images[0].page, 0);
  assert.deepEqual(t.requests, ['section-0.xhtml', 'section-0.xhtml']);
  assert.deepEqual(t.progress, ['閱讀器未停在目標章節，重新定位 section 0（第 1 次）']);
});

test('a target that is merely slow (still on the old section for 25 polls) is not displayed again', async () => {
  const t = setup({ initial: 2 }), display = t.rendition.display, currentLocation = t.rendition.currentLocation;
  let polls = 0;
  t.rendition.display = async target => { await display(target); t.goto(2); };
  t.rendition.currentLocation = () => { if (++polls === 25) t.goto(0); return currentLocation(); };
  const r = await t.send('chapter', 0);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.result.images[0].page, 0);
  assert.equal(t.requests.length, 1);
  assert.deepEqual(t.progress, []);
});

test('a reader that never reaches the target without any resize fails after two re-displays and blocks the job', async () => {
  const bad = setup({ wrongLocation: true });
  const r = await bad.send('chapter', 3);
  assert.equal(r.ok, false);
  assert.match(r.error, /閱讀器目標未核對成功（section 3）/);
  assert.equal(bad.requests.length, 3);
  assert.deepEqual(bad.progress, [1, 2].map(k => `閱讀器未停在目標章節，重新定位 section 3（第 ${k} 次）`));
  assert.equal(bad.resizeListeners.size, 0);
  assert.match((await bad.send('chapter', 1)).error, /前次閱讀器定位未完成/);
});

test('a target shown without any verifiable content is never displayed again', async () => {
  const t = setup({ initial: 2 });
  assert.equal((await t.send('chapter', 0)).ok, true);
  assert.equal((await t.send('chapter', 1)).ok, true);
  // Section 2 is shown but carries page 34's image: verification fails at the target without re-display.
  t.rendition.views = () => [{ index: 2, contents: { document: { querySelectorAll: () => [{
    getAttributeNS: () => null, getAttribute: () => 'https://streaming-ebook.books.com.tw/book/item/i-034.jpg?checksum=book',
  }] } } }];
  const before = t.requests.length;
  const wrong = await t.send('page', 2);
  assert.match(wrong.error, /目標未核對成功/);
  assert.equal(t.requests.length, before + 1);
  assert.deepEqual(t.progress, []);
});

test('a resize during a text export re-verifies the section and exports the new document', async () => {
  const t = setup({ reflowable: true }), relayout = relayouts(t), exportDoc = t.window.booksExportReflowDocument;
  const docs = [];
  t.window.booksExportReflowDocument = async (doc, progress) => {
    docs.push(doc);
    if (docs.length === 1) relayout(1);
    return exportDoc(doc, progress);
  };
  const r = await t.send('exportSection', 1);
  assert.equal(r.ok, true, r.error);
  assert.match(r.result.html, /中文文字章節/);
  assert.deepEqual(t.requests, ['section-1.xhtml', 'section-1.xhtml']);
  assert.equal(docs.length, 2);
  assert.notEqual(docs[0], docs[1]);
  assert.ok(t.progress.includes('閱讀器在匯出時重新排版，重新核對 section 1'));
  assert.equal(t.resizeListeners.size, 0);
});

test('a section document replaced during both export attempts fails loudly instead of exporting it', async () => {
  const t = setup({ reflowable: true }), exportDoc = t.window.booksExportReflowDocument;
  t.window.booksExportReflowDocument = async (doc, progress) => { t.rerender(); return exportDoc(doc, progress); };
  const r = await t.send('exportSection', 1);
  assert.equal(r.ok, false);
  assert.match(r.error, /閱讀器在匯出文字時重新排版（section 1）/);
  assert.equal(t.requests.length, 2);
  assert.equal(t.resizeListeners.size, 0);
  assert.match((await t.send('chapter', 2)).error, /前次閱讀器定位未完成/);
});

// A fixed-layout book with one signed image per section, named freely; the reader shows spreads [0], [1,2], [3,4] …
const XLINK = 'http://www.w3.org/1999/xlink';
const base = 'https://streaming-ebook.books.com.tw/book/item/';
const bridgeSources = {
  'extension/reader-bridge.js': () => read('extension/reader-bridge.js'),
  // The userscript calls its bridge directly: the installed function is exposed as `request`.
  'books_capture.user.js': () => {
    const source = read('books_capture.user.js');
    const from = source.indexOf('function installBooksReaderBridge');
    const to = source.indexOf('const readerBridge = installBooksReaderBridge(pageWindow);', from);
    assert.ok(from >= 0 && to > from);
    // The bridge's deadline derives from the script's reader timeout, declared before it.
    const timeouts = source.match(/^ {2}const READER_TIMEOUT_MS = \d+, BRIDGE_MARGIN_MS = \d+;$/m);
    assert.ok(timeouts);
    return `${timeouts[0]}\n${source.slice(from, to)}globalThis.request = installBooksReaderBridge(window);`;
  },
};
function namedBook(names, { file = 'extension/reader-bridge.js', svg = [], url: makeUrl, extra = {} } = {}) {
  let location = 0, listener, serial = 0;
  const pending = new Map(), requests = [], resizeListeners = new Set();
  const url = i => makeUrl?.(i) || `${base}${names[i]}?checksum=book&DownloadToken=t${i}`;
  const get = value => {
    const index = typeof value === 'number' ? value : Number(String(value).match(/section-(\d+)\.xhtml/)?.[1]);
    return Number.isInteger(index) && index >= 0 && index < names.length ? { index, href: `section-${index}.xhtml` } : null;
  };
  const spread = () => (location === 0 ? [0] : location % 2 ? [location, location + 1] : [location - 1, location]).filter(i => i < names.length);
  const element = i => svg.includes(i)
    ? { getAttributeNS: (ns, name) => ns === XLINK && name === 'href' ? url(i) : null, getAttribute: () => null }
    : { getAttributeNS: () => null, getAttribute: () => null, src: url(i) };
  const rendition = {
    async display(target) { requests.push(target); location = get(target).index; },
    currentLocation: () => ({ start: { index: spread()[0] }, end: { index: spread().at(-1) } }),
    views: () => spread().map(i => ({ index: i, contents: { document: { querySelectorAll: () => [element(i), ...(extra[i] || []).map(src => ({ getAttributeNS: () => null, getAttribute: () => null, src }))] } } })),
  };
  const children = { 'chapterItem-0': { _chapterData: { label: '封面', href: 'section-0.xhtml' } },
    'chapterItem-1': { _chapterData: { label: '第一章', href: `section-${Math.min(3, names.length - 1)}.xhtml` } } };
  const window = {
    location: { origin: 'https://viewer-ebook.books.com.tw', search: '' },
    jQuery: { epubViewer: { serverData: { bookInfo: { book: { package: { metadata: { layout: 'pre-paginated' } }, rendition,
      spine: { get, last: () => get(names.length - 1), spineItems: names.map((_, i) => get(i)) } } } },
    children: { panelManager: { children: { panelInfo: { children } } } } } },
    addEventListener: (type, fn) => { if (type === 'message') listener = fn; else if (type === 'resize') resizeListeners.add(fn); },
    removeEventListener: (type, fn) => { if (type === 'resize') resizeListeners.delete(fn); },
    postMessage: msg => { if (msg.source === 'BOOKS_DOWNLOADER_READER_RESPONSE') { pending.get(msg.id)(msg); pending.delete(msg.id); } },
  };
  window.top = window.self = window;
  const context = vm.createContext({ window, URLSearchParams, setTimeout: (fn, ms) => setTimeout(fn, ms >= 30000 ? ms : Math.min(ms, 1)), clearTimeout, Promise, Map, Set, Number, Object });
  vm.runInContext(bridgeSources[file](), context);
  // Both answer in the extension's message shape ({ ok, result } or { ok: false, error }).
  const send = context.request
    ? (operation, index) => context.request(operation, index).then(result => ({ ok: true, result }), error => ({ ok: false, error: error.message }))
    : (operation, index) => new Promise(resolve => {
      const id = String(++serial);
      pending.set(id, resolve);
      listener({ source: window, origin: window.location.origin, data: { source: 'BOOKS_DOWNLOADER_READER_REQUEST', id, operation, index } });
    });
  const resize = () => [...resizeListeners].forEach(fn => fn({ type: 'resize' }));
  return { send, requests, url, rendition, resizeListeners, resize, goto: section => { location = section; } };
}
const pageNames = n => Array.from({ length: n }, (_, i) => `page_${String(i + 1).padStart(4, '0')}.jpg`);
const mixNames = ['S__123456789.jpg', '00145.jpg', '001.jpg', '0011.jpg', '0012.png', '00144.PNG', '0013.jpeg'];

for (const file of Object.keys(bridgeSources)) {
  test(`${file}: page_NNNN.jpg book is numbered by spine order, section S = page S + 1`, async () => {
    const { send, url } = namedBook(pageNames(6), { file });
    const last = await send('lastPage');
    assert.equal(JSON.stringify(last.result), JSON.stringify({ section: 5, images: [{ page: 6, url: url(5) }], numbering: 'spine' }));
    for (let page = 1; page <= 6; page++) {
      const r = await send('page', page);
      assert.equal(r.result.section, page - 1);
      assert.equal(JSON.stringify(r.result.images), JSON.stringify([{ page, url: url(page - 1) }]));
    }
    assert.match((await send('page', 7)).error, /超出閱讀器章節範圍/);
  });

  test(`${file}: cover.jpg + imgNNNN.jpg is numbered as one book, the cover is page 1 and page 0 does not exist`, async () => {
    const names = ['cover.jpg', ...Array.from({ length: 4 }, (_, i) => `img${String(i + 1).padStart(4, '0')}.jpg`)];
    const { send, url } = namedBook(names, { file });
    assert.equal((await send('lastPage')).result.images[0].page, 5);
    const cover = await send('chapter', 0);
    assert.equal(JSON.stringify(cover.result), JSON.stringify({ section: 0, images: [{ page: 1, url: url(0) }], numbering: 'spine' }));
    assert.equal((await send('page', 2)).result.images[0].url, url(1));
    assert.match((await send('page', 0)).error, /超出閱讀器章節範圍/);
  });

  test(`${file}: unordered jpg/png names (img and SVG image) take the section's own image, never the spread neighbour's`, async () => {
    // Section 2 also carries an <img> fallback with the same signed URL as its SVG <image>.
    const { send, url } = namedBook(mixNames, { file, svg: [2, 4, 5], extra: { 2: [`${base}001.jpg?checksum=book&DownloadToken=t2`] } });
    await send('lastPage');
    const expected = mixNames.map((_, i) => url(i));
    for (const page of [3, 2, 5, 6, 4, 7, 1]) {
      const r = await send('page', page);
      assert.equal(r.ok, true, r.error);
      assert.equal(JSON.stringify(r.result.images), JSON.stringify([{ page, url: expected[page - 1] }]));
    }
  });

  test(`${file}: images outside https streaming-ebook are never accepted`, async () => {
    for (const bad of ['https://evil.example/book/item/0012.png?DownloadToken=x', 'http://streaming-ebook.books.com.tw/book/item/0012.png',
      'https://streaming-ebook.books.com.tw.evil.example/book/0012.png', 'https://streaming-ebook.books.com.tw/book/item/0012.gif']) {
      const { send } = namedBook(pageNames(3), { file, url: i => i === 2 ? bad : null });
      const r = await send('lastPage');
      assert.equal(r.ok, false, bad);
      assert.match(r.error, /目標未核對成功（section 2）/);
    }
  });

  test(`${file}: a spine-numbered section with two different page images is refused`, async () => {
    const { send } = namedBook(pageNames(4), { file, extra: { 3: [`${base}other.png`] } });
    assert.equal((await send('chapter', 0)).result.numbering, 'spine');
    const r = await send('page', 4);
    assert.equal(r.ok, false);
    assert.match(r.error, /section 3 有 2 張書頁圖片/);
  });

  test(`${file}: i-N.jpg books keep file-name pages and never report spine numbering`, async () => {
    const names = ['cover.jpg', ...Array.from({ length: 5 }, (_, i) => `i-${String(i + 1).padStart(3, '0')}.jpg`)];
    const { send, url } = namedBook(names, { file });
    const cover = await send('chapter', 0);
    assert.equal(JSON.stringify(cover.result), JSON.stringify({ section: 0, images: [{ page: 0, url: url(0) }] }));
    const last = await send('lastPage');
    assert.equal(JSON.stringify(last.result), JSON.stringify({ section: 5, images: [{ page: 5, url: url(5) }] }));
    const r = await send('page', 3);
    assert.equal(JSON.stringify(r.result), JSON.stringify({ section: 3, images: [{ page: 3, url: url(3) }] }));
  });

  test(`${file}: a resize that returns the reader to its old spread re-displays the target, then verifies it`, async () => {
    const t = namedBook(pageNames(6), { file }), relayout = relayouts(t), display = t.rendition.display;
    t.rendition.display = async target => { await display(target); if (t.requests.length === 1) relayout(0); };
    const r = await t.send('chapter', 1);
    assert.equal(r.ok, true, r.error);
    assert.equal(r.result.section, 3);
    assert.deepEqual(t.requests, ['section-3.xhtml', 'section-3.xhtml']);
    assert.equal(t.resizeListeners.size, 0);
  });

  test(`${file}: a failed navigation blocks the rest of its job, and the next job's info clears it`, async () => {
    const t = namedBook(pageNames(6), { file }), display = t.rendition.display;
    t.rendition.display = async () => { throw new Error('display failed'); };
    assert.equal((await t.send('chapter', 1)).error, 'display failed');
    t.rendition.display = display;
    assert.match((await t.send('chapter', 0)).error, /前次閱讀器定位未完成/);
    const info = await t.send('info');
    assert.equal(JSON.stringify(info.result), JSON.stringify({ mode: 'fixed', sections: [0, 1, 2, 3, 4, 5] }));
    const r = await t.send('chapter', 1);
    assert.equal(r.ok, true, r.error);
    assert.equal(r.result.section, 3);
  });

  test(`${file}: requests run one at a time in call order`, async () => {
    const t = namedBook(pageNames(6), { file }), display = t.rendition.display;
    t.rendition.display = async target => { await new Promise(r => setTimeout(r, 15)); return display(target); };
    const [a, b] = await Promise.all([t.send('chapter', 1), t.send('chapter', 0)]);
    assert.deepEqual([a.result.section, b.result.section], [3, 0]);
    assert.deepEqual(t.requests, ['section-3.xhtml', 'section-0.xhtml']);
  });

  test(`${file}: a reader that snaps back to its old spread without a resize event is displayed again once`, async () => {
    const t = namedBook(pageNames(6), { file }), display = t.rendition.display;
    t.rendition.display = async target => { await display(target); if (t.requests.length === 1) t.goto(0); };
    const r = await t.send('chapter', 1);
    assert.equal(r.ok, true, r.error);
    assert.equal(r.result.section, 3);
    assert.deepEqual(t.requests, ['section-3.xhtml', 'section-3.xhtml']);
  });
}
