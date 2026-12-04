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
    appendChild() {}, textContent: '',
    querySelectorAll: selector => selector === 'image' ? svgImages : [image],
    getBoundingClientRect: () => { layouts++; events.push('layout'); return {}; },
  };
  const documentElement = { dataset: {} };
  const document = {
    documentElement,
    getElementById: () => root,
    createElement: () => ({ append() {}, appendChild() {}, textContent: '章節文字', querySelectorAll: () => [image] }),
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
      : { ok: true, data: JSON.stringify(sections || [{ html: '<p>章節文字</p>', fonts }]) };
    return { ok: true };
  } };
  let frames = 0;
  const context = vm.createContext({
    location: { search: '?id=fixture' }, URLSearchParams, chrome: { runtime }, document,
    DOMParser: class { parseFromString() { return {
      querySelectorAll: () => [], body: { querySelectorAll: () => elements, childNodes: [] },
    }; } },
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
  return { events, messages, frames, layouts, documentElement };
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

test('print page puts only an allow-listed vertical writing mode on the document root, from the first section', async () => {
  const rootMode = async (...modes) => (await render({ sections: modes.map(writingMode => ({ html: '<p>直排</p>', writingMode })) })).documentElement.dataset.writingMode;
  assert.equal(await rootMode('vertical-rl'), 'vertical-rl');
  assert.equal(await rootMode('vertical-lr'), 'vertical-lr');
  assert.equal(await rootMode('vertical-rl', 'horizontal-tb'), 'vertical-rl');
  // Horizontal, missing and junk values leave the root untouched, so horizontal output does not change.
  for (const junk of ['horizontal-tb', undefined, 'sideways-rl', 'vertical-rl; color: red', ['vertical-rl'], { toString: () => 'vertical-rl' }]) {
    assert.equal(await rootMode(junk), undefined, String(junk));
  }
  assert.equal(await rootMode('horizontal-tb', 'vertical-rl'), undefined);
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
