const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

async function render({ fontStalls = false, imageStalls = false, imageFails = false, imageCached = false, svg = null, elements = [], fonts = '', sections = null } = {}) {
  const events = [], messages = [];
  let layouts = 0;
  const listeners = new Map();
  const image = {
    complete: imageCached, naturalWidth: imageCached ? 100 : 0, naturalHeight: imageCached ? 80 : 0,
    getAttribute: () => 'data:image/png;base64,fixture',
    addEventListener: (name, fn) => listeners.set(name, fn),
    removeEventListener: name => listeners.delete(name),
    // This promise stalls even for an image with valid intrinsic dimensions.
    decode: () => new Promise(() => {}),
    get loading() { return this._loading || 'lazy'; },
    set loading(value) {
      this._loading = value;
      if (value !== 'eager' || imageStalls || imageCached) return;
      setTimeout(() => {
        this.complete = true;
        if (!imageFails) { this.naturalWidth = 100; this.naturalHeight = 80; }
        events.push(imageFails ? 'image-error' : 'image-ready');
        listeners.get(imageFails ? 'error' : 'load')?.();
      }, 5);
    },
  };
  // svg: { after: ms, fails } models an SVG <image>, which only reports load/error events.
  const svgListeners = new Map();
  const svgImages = svg ? [{
    getAttribute: name => name === 'href' ? 'data:image/png;base64,fixture' : null,
    addEventListener: (name, fn) => svgListeners.set(name, fn),
  }] : [];
  if (svg) setTimeout(() => { events.push(svg.fails ? 'svg-error' : 'svg-ready'); svgListeners.get(svg.fails ? 'error' : 'load')?.(); }, svg.after);
  const root = {
    children: [], appendChild(section) { this.children.push(section); }, textContent: '',
    querySelectorAll: selector => selector === 'image' ? svgImages : [image],
    getBoundingClientRect: () => { layouts++; events.push('layout'); return {}; },
  };
  const documentElement = { dataset: {} };
  const head = { children: [], appendChild(node) { this.children.push(node); } };
  // A section's text is its parsed body text plus any font <style> inside it, as in the DOM.
  const document = {
    documentElement, head,
    getElementById: () => root,
    createElement: tag => tag === 'style' ? { textContent: '' } : ({ dataset: {}, textContent: '',
      append(...nodes) { this.textContent += nodes.join(''); }, appendChild(style) { this.textContent += style.textContent; },
      querySelectorAll: () => [image] }),
    fonts: { get ready() {
      assert.ok(layouts > 0, 'layout must request newly inserted fonts before fonts.ready');
      events.push('fonts');
      return fontStalls ? new Promise(() => {}) : Promise.resolve().then(() => events.push('fonts-ready'));
    } },
  };
  const runtime = { sendMessage: async msg => {
    messages.push(msg);
    if (svg && msg.type === 'REFLOW_RENDER_READY') events.push('ready');
    if (msg.type === 'REFLOW_DOCUMENT') return msg.index == null
      ? { ok: true, count: 1 }
      : { ok: true, data: JSON.stringify(sections || [{ html: '章節文字', fonts }]) };
    return { ok: true };
  } };
  let frames = 0;
  const context = vm.createContext({
    location: { search: '?id=fixture' }, URLSearchParams, chrome: { runtime }, document,
    // Section html is plain text here; '|' marks a TOC anchor: an end anchor keeps the text before it, a start anchor the text after it.
    DOMParser: class { parseFromString(html) {
      const body = { text: html, get textContent() { return this.text; }, get childNodes() { return [this.text]; },
        querySelectorAll: () => elements, querySelector: () => null };
      let keep;
      const range = { setStartBefore() { keep = 0; }, setEndBefore() { keep = 1; }, setEnd() {}, setStart() {},
        deleteContents() { body.text = body.text.split('|')[keep] ?? ''; } };
      return { querySelectorAll: () => [], body, getElementById: () => ({}), createRange: () => range };
    } },
    // Model a hidden Chrome tab: animation frame callbacks never execute.
    requestAnimationFrame: () => { frames++; },
    setTimeout: (fn, ms) => setTimeout(fn, ms === 20000 ? 30 : ms), clearTimeout,
  });
  // print.html loads the shared validator before print.js.
  vm.runInContext(fs.readFileSync('extension/reflow-plan.js', 'utf8'), context);
  const execution = vm.runInContext(fs.readFileSync('extension/print.js', 'utf8'), context);
  let watchdog;
  try {
    await Promise.race([execution, new Promise((_, reject) => {
      watchdog = setTimeout(() => reject(new Error('print page did not finish')), 1000);
    })]);
  } finally { clearTimeout(watchdog); }
  return { events, messages, frames, layouts, documentElement, root, head, context };
}

test('background print page waits for resources and reports ready without animation frames', async () => {
  // Run sequential documents as in an all-chapters download.
  for (let chapter = 0; chapter < 3; chapter++) {
    const { events, messages, frames, layouts } = await render();
    const ready = messages.find(msg => msg.type === 'REFLOW_RENDER_READY');
    assert.equal(ready.error, undefined);
    assert.equal(ready.sections, 1);
    assert.equal(ready.images, 1);
    assert.equal(frames, 0);
    assert.equal(layouts, 2);
    assert.deepEqual(events, ['layout', 'fonts', 'fonts-ready', 'image-ready', 'layout']);
  }
});

test('print timeout identifies whether fonts or images are still loading', async () => {
  for (const [options, expected] of [
    [{ fontStalls: true }, '列印字型載入逾時'],
    [{ imageStalls: true }, '列印圖片載入逾時'],
  ]) {
    const { messages } = await render(options);
    assert.ok(messages.find(msg => msg.type === 'REFLOW_RENDER_READY').error.startsWith(expected));
  }
});

test('failed image loading reports failure instead of allowing incomplete printing', async () => {
  const { messages, layouts } = await render({ imageFails: true });
  assert.match(messages.find(msg => msg.type === 'REFLOW_RENDER_READY').error, /圖片 #1 載入失敗.*complete=true size=0×0.*source=data:/);
  assert.equal(layouts, 1);
});

test('cached loaded image proceeds even when decode would never settle', async () => {
  const { messages } = await render({ imageCached: true });
  assert.equal(messages.find(msg => msg.type === 'REFLOW_RENDER_READY').error, undefined);
});

test('SVG image elements are waited for before the page reports ready', async () => {
  const { events, messages } = await render({ svg: { after: 15 } });
  assert.equal(messages.find(msg => msg.type === 'REFLOW_RENDER_READY').error, undefined);
  assert.ok(events.indexOf('svg-ready') >= 0 && events.indexOf('svg-ready') < events.indexOf('ready'), events.join());
  const failed = await render({ svg: { after: 5, fails: true } });
  assert.match(failed.messages.find(msg => msg.type === 'REFLOW_RENDER_READY').error, /SVG 圖片 #1 載入失敗/);
});

// Parsed element with real attribute removal, to exercise print.js's attribute filter.
function element(localName, attributes) {
  return { localName, attributes: Object.entries(attributes).map(([name, value]) => ({ name, value })),
    removeAttribute(name) { this.attributes = this.attributes.filter(attr => attr.name !== name); },
    get kept() { return Object.fromEntries(this.attributes.map(attr => [attr.name, attr.value])); } };
}

test('print document strips script links and remote sources but keeps data-URL images in both SVG attributes', async () => {
  const data = 'data:image/png;base64,QUJD';
  const link = element('a', { 'xlink:href': 'javascript:alert(1)', class: 'note' });
  const svgImage = element('image', { href: data, 'xlink:href': data, width: '10' });
  const remoteImage = element('image', { 'xlink:href': 'https://evil.example/x.png' });
  const img = element('img', { src: data, ping: 'https://evil.example/', onerror: 'x()' });
  const blobImg = element('img', { src: 'blob:chrome-extension://x/1' });
  const remote = element('img', { src: 'https://evil.example/t.png' });
  const table = element('table', { background: 'https://evil.example/b.png' });
  const video = element('video', { poster: 'https://evil.example/p.png' });
  const use = element('use', { 'xlink:href': '#glyph' });
  await render({ elements: [link, svgImage, remoteImage, img, blobImg, remote, table, video, use] });
  assert.deepEqual(link.kept, { class: 'note' });
  assert.deepEqual(svgImage.kept, { href: data, 'xlink:href': data, width: '10' });
  assert.deepEqual(remoteImage.kept, {});
  assert.deepEqual(img.kept, { src: data });
  assert.deepEqual(blobImg.kept, { src: 'blob:chrome-extension://x/1' });
  assert.deepEqual([remote.kept, table.kept, video.kept], [{}, {}, {}]);
  assert.deepEqual(use.kept, { 'xlink:href': '#glyph' });
});

test('injected fonts CSS must consist only of @font-face rules with data: URLs', async () => {
  const face = '@font-face { font-family: "F"; src: url("data:font/woff2;base64,QQ==") format("woff2"); unicode-range: U+4E00-9FFF; }';
  const ready = async fonts => (await render({ fonts })).messages.find(msg => msg.type === 'REFLOW_RENDER_READY');
  assert.equal((await ready(`${face}\n${face}`)).error, undefined);
  for (const fonts of [`@import url("data:text/css,body{color:red}");${face}`, `${face} body { color: red }`,
    '@font-face { font-family: F; src: url("https://evil.example/f.woff2"); }', '@font-face { font-family: F; src: u\\72l("https://evil.example/f"); }',
    `@font-face { font-family: "}"; } body{}`]) {
    assert.match((await ready(fonts)).error, /@font-face 以外/, fonts);
  }
});

test('extension pages run under a CSP that still lets the worker reach the reader hosts', () => {
  const policy = JSON.parse(fs.readFileSync('extension/manifest.json', 'utf8')).content_security_policy.extension_pages;
  const directives = Object.fromEntries(policy.split(';').map(part => part.trim().split(/\s+/)).map(([name, ...values]) => [name, values]));
  assert.deepEqual(directives['script-src'], ["'self'"]);
  assert.deepEqual(directives['img-src'], ['data:', 'blob:']);
  assert.deepEqual(directives['font-src'], ['data:']);
  assert.deepEqual(directives['media-src'], ["'none'"]);
  assert.deepEqual(directives['style-src'], ["'self'", "'unsafe-inline'"]);
  // background.js fetches these two origins; both must stay inside connect-src.
  const background = fs.readFileSync('extension/background.js', 'utf8');
  for (const origin of ['https://streaming-ebook.books.com.tw', 'https://appapi-ebook.books.com.tw']) {
    assert.ok(background.includes(`'${origin}'`));
    assert.ok(directives['connect-src'].some(source => source === origin || (source.startsWith('https://*.') && origin.endsWith(source.slice(9)))), origin);
  }
});

test('print page and content script load the shared @font-face validator before using it', () => {
  const html = fs.readFileSync('extension/print.html', 'utf8');
  assert.ok(html.indexOf('src="reflow-plan.js"') >= 0 && html.indexOf('src="reflow-plan.js"') < html.indexOf('src="print.js"'));
  const scripts = JSON.parse(fs.readFileSync('extension/manifest.json', 'utf8')).content_scripts.find(entry => entry.js.includes('content.js')).js;
  assert.ok(scripts.indexOf('reflow-plan.js') >= 0 && scripts.indexOf('reflow-plan.js') < scripts.indexOf('content.js'));
  assert.equal(typeof require('../extension/reflow-plan.js').fontFacesOnly, 'function');
});

test('print page puts only an allow-listed vertical writing mode on the document root, from the mode with the most text', async () => {
  const rootMode = async (...modes) => (await render({ sections: modes.map(writingMode => ({ html: '直排', writingMode })) })).documentElement.dataset.writingMode;
  assert.equal(await rootMode('vertical-rl'), 'vertical-rl');
  assert.equal(await rootMode('vertical-lr'), 'vertical-lr');
  // Equal text keeps the first section's mode.
  assert.equal(await rootMode('vertical-rl', 'horizontal-tb'), 'vertical-rl');
  assert.equal(await rootMode('horizontal-tb', 'vertical-rl'), undefined);
  // Horizontal, missing and junk values leave the root untouched, so horizontal output does not change.
  for (const junk of ['horizontal-tb', undefined, 'sideways-rl', 'vertical-rl; color: red', ['vertical-rl'], { toString: () => 'vertical-rl' }]) {
    assert.equal(await rootMode(junk), undefined, String(junk));
  }
});

test('a 直排 book whose cover section is horizontal still prints on a vertical root, with the cover in the root mode', async () => {
  // Measured: E050285211 whole book took the cover's horizontal mode, and each vertical section printed as one clipped page.
  const { documentElement, root } = await render({ sections: [
    { section: 0, html: '封面', writingMode: 'horizontal-tb' },
    { section: 2, html: '直排的本文比封面長得多', writingMode: 'vertical-rl' },
    { section: 3, html: '更多直排本文', writingMode: 'vertical-rl' },
  ] });
  assert.equal(documentElement.dataset.writingMode, 'vertical-rl');
  assert.deepEqual(root.children.map(section => [section.dataset.section, section.dataset.mode, 'forcedMode' in section.dataset]),
    [['0', 'horizontal-tb', true], ['2', 'vertical-rl', false], ['3', 'vertical-rl', false]]);
  // A mostly horizontal book keeps a horizontal root; its short vertical section is laid out horizontally.
  const horizontal = await render({ sections: [
    { section: 0, html: '橫排的本文比較長', writingMode: 'horizontal-tb' }, { section: 1, html: '直排', writingMode: 'vertical-rl' },
  ] });
  assert.equal(horizontal.documentElement.dataset.writingMode, undefined);
  assert.deepEqual(horizontal.root.children.map(section => 'forcedMode' in section.dataset), [false, true]);
});

test('a section left empty by TOC anchor cropping is not printed as a blank page, and its fonts still apply', async () => {
  // Measured: E050285211 TOC entry 2 is section 2 plus section 3 up to an anchor at its top: page 2 was blank.
  const face = '@font-face { font-family: "F"; src: url("data:font/woff2;base64,QQ==") format("woff2"); }';
  const { root, head, messages } = await render({ sections: [
    { section: 3, html: '  |前一章的文字', startAnchor: 'a', fonts: face, writingMode: 'vertical-rl' },
    { section: 4, html: '本章文字|下一章', endAnchor: 'b', writingMode: 'vertical-rl' },
    { section: 5, html: '   |下一章', endAnchor: 'c', writingMode: 'vertical-rl' },
  ] });
  assert.deepEqual(root.children.map(section => [section.dataset.section, section.textContent]), [['3', `${face}前一章的文字`], ['4', '本章文字']]);
  assert.equal(head.children.length, 0);
  const ready = messages.find(msg => msg.type === 'REFLOW_RENDER_READY');
  assert.equal(ready.error, undefined);
  assert.equal(ready.textLength, '前一章的文字本章文字'.length);
  // The fonts travel with the first section of a PDF; when that section is the empty one they go to <head>.
  const leading = await render({ sections: [
    { section: 3, html: '  |', endAnchor: 'a', fonts: face, writingMode: 'vertical-rl' }, { section: 4, html: '本章文字', writingMode: 'vertical-rl' },
  ] });
  assert.deepEqual(leading.head.children.map(style => style.textContent), [face]);
  assert.deepEqual(leading.root.children.map(section => section.dataset.section), ['4']);
  // Uncropped sections are never dropped.
  assert.equal((await render({ sections: [{ section: 1, html: '   ' }, { section: 2, html: '文字' }] })).root.children.length, 2);
});

// Elements for booksPrintOverflow: physical size, computed writing mode and display, scroll overflow.
function box(writingMode, { display = 'block', width = 100, height = 100, scrollWidth = width, scrollHeight = height, parent = null, section = '7' } = {}) {
  return { writingMode, display, parentElement: parent, scrollWidth, scrollHeight, clientWidth: width, clientHeight: height,
    getBoundingClientRect: () => ({ width, height }), closest: () => ({ dataset: { section } }) };
}
async function overflow(rootMode, elements, { scrollWidth = 672, scrollHeight = 986 } = {}) {
  const { context, documentElement } = await render();
  const book = box(rootMode);
  for (const el of elements) el.parentElement ||= book;
  Object.assign(documentElement, { clientWidth: 672, clientHeight: 986, scrollWidth, scrollHeight, style: {} });
  if (rootMode !== 'horizontal-tb') documentElement.dataset.writingMode = rootMode;
  context.getComputedStyle = el => ({ writingMode: el.writingMode, display: el.display });
  context.document.querySelectorAll = selector => { assert.equal(selector, '#book *'); return elements; };
  const result = context.booksPrintOverflow();
  assert.equal(documentElement.style.overflow, '', 'scrollbars are hidden only while measuring');
  return result;
}

test('print overflow check passes paginating layouts and names what Chrome would clip or cannot paginate', async () => {
  // Same-mode content paginates however long it is; 縦中横 inline-blocks are small orthogonal boxes.
  assert.equal(await overflow('vertical-rl', [box('vertical-rl', { width: 20000, height: 986 }),
    box('horizontal-tb', { display: 'inline-block', width: 16, height: 16 })], { scrollWidth: 20000 }), '');
  assert.equal(await overflow('horizontal-tb', [box('horizontal-tb', { width: 672, height: 30000 })], { scrollHeight: 30000 }), '');
  // Measured on the old layouts: content wider than the page under a horizontal root (E050285211, E050306089 whole book).
  assert.match(await overflow('horizontal-tb', [box('vertical-rl', { width: 2137, height: 600 })], { scrollWidth: 2540 }), /內容超出紙張（2540×986，紙張 672×986）/);
  assert.match(await overflow('vertical-rl', [], { scrollHeight: 1200 }), /內容超出紙張/);
  // An orthogonal block that fills the page along its own lines (E050363090: one paragraph per page) or does not fit.
  assert.match(await overflow('horizontal-tb', [box('vertical-rl', { width: 45, height: 986 })]), /section 7 含有無法分頁的直橫混排區塊（45×986/);
  assert.match(await overflow('vertical-rl', [box('horizontal-tb', { width: 300, height: 1200 })]), /直橫混排/);
  assert.match(await overflow('vertical-rl', [box('horizontal-tb', { width: 300, height: 400, scrollWidth: 900 })]), /直橫混排/);
  // Hidden and plain inline elements are not blocks Chrome fragments.
  assert.equal(await overflow('horizontal-tb', [box('vertical-rl', { display: 'none', width: 2000, height: 986 }),
    box('vertical-rl', { display: 'inline', width: 0, height: 0 })]), '');
});

test('vertical print rules only apply under the root writing-mode attribute', () => {
  const css = fs.readFileSync('extension/print.css', 'utf8');
  const vertical = css.slice(css.indexOf('html[data-writing-mode="vertical-rl"]'));
  for (const mode of ['vertical-rl', 'vertical-lr']) assert.ok(css.includes(`html[data-writing-mode="${mode}"] { writing-mode: ${mode}; }`), mode);
  assert.equal(css.indexOf('html[data-writing-mode'), css.indexOf('html[data-writing-mode="vertical-rl"]'));
  for (const rule of vertical.split('}').map(r => r.trim()).filter(Boolean)) {
    assert.match(rule, /^(?:\/\*[\s\S]*?\*\/\s*)?html\[data-writing-mode[^\]]*\]/, rule);
  }
});

test('sections laid out in another mode than the root use the root mode, and 直排 images fit the page width', () => {
  const css = fs.readFileSync('extension/print.css', 'utf8');
  assert.ok(css.includes('.book-section[data-forced-mode] * { writing-mode: inherit !important; }'));
  assert.ok(css.includes('html[data-writing-mode] img, html[data-writing-mode] svg { max-inline-size: 100%; max-width: calc(178mm - 1lh) !important; }'));
});
