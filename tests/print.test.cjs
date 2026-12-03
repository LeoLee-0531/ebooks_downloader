const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

async function render({ fontStalls = false, imageStalls = false, imageFails = false, imageCached = false } = {}) {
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
  const root = {
    appendChild() {}, textContent: '',
    querySelectorAll: () => [image],
    getBoundingClientRect: () => { layouts++; events.push('layout'); return {}; },
  };
  const document = {
    getElementById: () => root,
    createElement: () => ({ append() {}, textContent: '章節文字', querySelectorAll: () => [image] }),
    fonts: { get ready() {
      assert.ok(layouts > 0, 'layout must request newly inserted fonts before fonts.ready');
      events.push('fonts');
      return fontStalls ? new Promise(() => {}) : Promise.resolve().then(() => events.push('fonts-ready'));
    } },
  };
  const runtime = { sendMessage: async msg => {
    messages.push(msg);
    if (msg.type === 'REFLOW_DOCUMENT') return msg.index == null
      ? { ok: true, count: 1 }
      : { ok: true, data: JSON.stringify([{ html: '<p>章節文字</p>' }]) };
    return { ok: true };
  } };
  let frames = 0;
  const execution = vm.runInNewContext(fs.readFileSync('extension/print.js', 'utf8'), {
    location: { search: '?id=fixture' }, URLSearchParams, chrome: { runtime }, document,
    DOMParser: class { parseFromString() { return {
      querySelectorAll: () => [], body: { querySelectorAll: () => [], childNodes: [] },
    }; } },
    // Model a hidden Chrome tab: animation frame callbacks never execute.
    requestAnimationFrame: () => { frames++; },
    setTimeout: (fn, ms) => setTimeout(fn, ms === 20000 ? 30 : ms), clearTimeout,
  });
  let watchdog;
  try {
    await Promise.race([execution, new Promise((_, reject) => {
      watchdog = setTimeout(() => reject(new Error('print page did not finish')), 1000);
    })]);
  } finally { clearTimeout(watchdog); }
  return { events, messages, frames, layouts };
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
