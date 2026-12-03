const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function setup({ initial = 34, delay = 0, wrongImage = false, wrongLocation = false, fail = false, offset = 0, reflowable = false } = {}) {
  let page = initial, location = initial, requests = [], listener;
  const pending = new Map();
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
    views: () => [{ index: location, contents: { document: { body: { textContent: '中文文字章節', querySelector: () => null }, querySelectorAll: () => reflowable ? [] : [{
      getAttributeNS: () => null,
      getAttribute: name => name === 'href' ? `https://streaming-ebook.books.com.tw/book/item/${page === 0 ? 'cover' : `i-${String(page).padStart(3, '0')}`}.jpg?checksum=book&DownloadToken=page-${page}` : null,
    }] } } }],
  };
  const viewArray = rendition.views;
  rendition.views = () => ({ all: viewArray });
  const window = {
    location: { origin: 'https://viewer-ebook.books.com.tw' },
    jQuery: { epubViewer: { serverData: { bookInfo: { book: { package: { metadata: { layout: reflowable ? 'reflowable' : 'pre-paginated' } }, spine: { get, last: () => get(99), spineItems: Array.from({length:100},(_,i)=>({...get(i),linear:i!==98})) }, rendition } } }, children: { panelManager: { children: { panelInfo: { children } } } } } },
    booksExportReflowDocument: async doc => ({ html: `<p>${doc.body.textContent}</p>`, fonts: '', textLength: doc.body.textContent.length, images: 0 }),
    addEventListener: (_, fn) => { listener = fn; },
    postMessage: msg => { if (msg.source === 'BOOKS_DOWNLOADER_READER_RESPONSE') { pending.get(msg.id)(msg); pending.delete(msg.id); } },
  };
  window.top = window.self = window;
  const context = vm.createContext({ window, URLSearchParams, setTimeout: (fn, ms) => setTimeout(fn, ms >= 30000 ? ms : Math.min(ms, 1)), clearTimeout, Promise, Map, Set, Number, Object });
  vm.runInContext(fs.readFileSync('extension/reader-bridge.js', 'utf8'), context);
  let serial = 0;
  function send(operation, index) {
    const id = String(++serial);
    return new Promise(resolve => {
      pending.set(id, resolve);
      listener({ source: window, origin: window.location.origin, data: { source: 'BOOKS_DOWNLOADER_READER_REQUEST', id, operation, index } });
    });
  }
  return { send, requests, rendition, window, listener: () => listener };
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
