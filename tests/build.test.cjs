const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const vm = require('node:vm');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const build = require('../scripts/build.cjs');

const ROOT = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'books-build-'));

test('build: an include is replaced by the file, indented like the directive, nested includes too', () => {
  const dir = scratch();
  try {
    fs.mkdirSync(path.join(dir, 'a'));
    fs.writeFileSync(path.join(dir, 'main.js'), 'start\n  // @include a/one.js\nend\n');
    fs.writeFileSync(path.join(dir, 'a/one.js'), 'function one() {\n\n  // @include ../two.js\n}\n');
    fs.writeFileSync(path.join(dir, 'two.js'), 'const two = `\n  x`;\n');
    // Empty lines stay empty; a template literal's lines move with the code around them.
    assert.deepEqual(build.expand(path.join(dir, 'main.js')), ['start', '  function one() {', '', '    const two = `', '      x`;', '  }', 'end']);
    fs.writeFileSync(path.join(dir, 'two.js'), '// @include main.js\n');
    assert.throws(() => build.expand(path.join(dir, 'main.js')), /循環 include/);
    fs.writeFileSync(path.join(dir, 'two.js'), '// @include missing.js\n');
    assert.throws(() => build.expand(path.join(dir, 'main.js')), /找不到 include 的檔案/);
    fs.writeFileSync(path.join(dir, 'two.js'), 'x\r\n');
    assert.throws(() => build.expand(path.join(dir, 'main.js')), /LF/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('build: the committed products equal a fresh build, which is deterministic', () => {
  const first = build.buildAll(ROOT), second = build.buildAll(ROOT);
  assert.deepEqual(first, second);
  assert.deepEqual(first.map(item => item.out), ['extension/content.js', 'extension/reader-bridge.js', 'books_capture.user.js']);
  for (const { out, text } of first) assert.equal(read(out), text, out);
  assert.deepEqual(build.staleOutputs(ROOT), []);
  const result = spawnSync(process.execPath, [path.join(ROOT, 'scripts/build.cjs'), '--check'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('build: each product says it is generated, keeps the userscript metadata first and leaves no directive behind', () => {
  for (const { out, text } of build.buildAll(ROOT)) {
    assert.ok(!/\/\/ @include |\{\{\w+\}\}/.test(text), out);
    new vm.Script(text, { filename: out }); // parses as one classic script
    if (out === 'books_capture.user.js') {
      assert.ok(text.startsWith('// ==UserScript==\n'));
      const end = text.indexOf('// ==/UserScript==\n') + '// ==/UserScript==\n'.length;
      assert.equal(text.slice(end, end + build.NOTICE.length + 1), `${build.NOTICE}\n`);
      // One IIFE after the metadata block and the notice, nothing else at the top level.
      const body = text.slice(end + build.NOTICE.length + 1);
      assert.ok(body.startsWith('\n(function () {\n') && body.endsWith('\n})();\n'));
      assert.equal(body.match(/^\S/gm).length, 2, 'only the IIFE opens and closes at column 0');
    } else {
      assert.ok(text.startsWith(`${build.NOTICE}\n`), out);
    }
  }
});

test('build: versions come from one place each — manifest.json and the userscript template header', () => {
  const dir = scratch();
  try {
    fs.cpSync(path.join(ROOT, 'src'), path.join(dir, 'src'), { recursive: true });
    fs.cpSync(path.join(ROOT, 'extension'), path.join(dir, 'extension'), { recursive: true });
    const manifest = path.join(dir, 'extension/manifest.json');
    fs.writeFileSync(manifest, fs.readFileSync(manifest, 'utf8').replace(/"version": "[^"]+"/, '"version": "9.8.7"'));
    const header = path.join(dir, 'src/userscript/books_capture.user.js');
    fs.writeFileSync(header, fs.readFileSync(header, 'utf8').replace(/^(\/\/ @version\s+)\S+/m, '$15.4.3'));
    const built = Object.fromEntries(build.buildAll(dir).map(item => [item.out, item.text]));
    assert.match(built['extension/content.js'], /const VERSION = '9\.8\.7';/);
    assert.match(built['books_capture.user.js'], /^\/\/ @version {6}5\.4\.3$/m);
    assert.match(built['books_capture.user.js'], /const VERSION = '5\.4\.3';/);
    fs.writeFileSync(header, fs.readFileSync(header, 'utf8').replace(/^(\/\/ @version\s+)\S+/m, '$1next'));
    assert.throws(() => build.buildAll(dir), /@version 應恰有一個 x\.y\.z/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// Pure helpers run straight from their single source, without either product around them.
function shared(file, names) {
  const context = vm.createContext({ URL, Uint8Array });
  vm.runInContext(`${read(file)}\nglobalThis.exported = { ${names.join(', ')} };`, context);
  return context.exported;
}

test('src/shared: URL, image-format, file-name and manual-row helpers work on their own', () => {
  const { buildTemplate, getPageUrl, imageFormat } = shared('src/shared/page-urls.js', ['buildTemplate', 'getPageUrl', 'imageFormat']);
  const sample = 'https://streaming-ebook.books.com.tw/book/item/i-007.jpg?DownloadToken=a%2Bb';
  assert.equal(getPageUrl(buildTemplate(sample), 12), sample.replace('i-007', 'i-012'));
  assert.equal(imageFormat(Uint8Array.from([0xff, 0xd8, 0xff, 0])), 'jpg');
  assert.equal(imageFormat(Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10])), 'png');
  assert.throws(() => imageFormat(Uint8Array.from([60, 104])), /非 JPEG\/PNG/);
  const { sanitizeName } = shared('src/shared/toc.js', ['sanitizeName']);
  assert.equal(sanitizeName('A/B:C*?'), 'ABC');
  assert.equal(sanitizeName('CON'), '_CON');
  const { classifyManualRows } = shared('src/shared/jobs.js', ['classifyManualRows']);
  const { chapters, invalid } = classifyManualRows([{ name: '', start: '1', end: '2' }, { name: 'x', start: '3', end: '' }]);
  assert.equal(JSON.stringify(chapters), JSON.stringify([{ name: 'chapter1', start: 1, end: 2 }]));
  assert.equal(JSON.stringify(invalid), JSON.stringify([{ index: 1, reason: '請填結束頁', fields: ['end'] }]));
});
