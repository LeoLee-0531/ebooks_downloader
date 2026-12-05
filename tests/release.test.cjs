const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const release = require('../scripts/release.cjs');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts/release.cjs');

// A scratch copy of the files the release script reads (src/ too: check and zip rebuild the products from it).
function copyRepo(edit = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'books-release-'));
  fs.cpSync(path.join(ROOT, 'extension'), path.join(dir, 'extension'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'src'), path.join(dir, 'src'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'books_capture.user.js'), path.join(dir, 'books_capture.user.js'));
  for (const [file, change] of Object.entries(edit)) {
    const full = path.join(dir, file);
    fs.writeFileSync(full, change(fs.readFileSync(full, 'utf8')));
  }
  return dir;
}
const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });

test('release check: the repository version strings agree, and the CLI exits 0', () => {
  const report = release.versionReport(ROOT);
  assert.deepEqual(report.problems, []);
  assert.equal(report.extension, JSON.parse(fs.readFileSync(path.join(ROOT, 'extension/manifest.json'), 'utf8')).version);
  const result = run('check');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`擴充套件 ${report.extension.replace(/\./g, '\\.')}.*腳本 ${report.script.replace(/\./g, '\\.')}`));
  assert.match(result.stdout, /產物與 src\/ 一致：extension\/content\.js、extension\/reader-bridge\.js、books_capture\.user\.js/);
  assert.deepEqual(release.buildProblems(ROOT), []);
});

test('release check: a generated file that no longer matches src/ fails check and zip, naming the file', () => {
  const cases = [
    // A shared fragment changes both products built from it.
    [{ 'src/shared/page-urls.js': source => source.replace('function getPageUrl(', '// edited\nfunction getPageUrl(') }, ['extension/content.js', 'books_capture.user.js']],
    // A hand edit of a generated file is caught too.
    [{ 'extension/reader-bridge.js': source => source.replace("'閱讀器無法提供書末章節'", "'edited'") }, ['extension/reader-bridge.js']],
    [{ 'books_capture.user.js': source => `${source}// trailing edit\n` }, ['books_capture.user.js']],
  ];
  for (const [edit, stale] of cases) {
    const dir = copyRepo(edit);
    try {
      const problems = release.buildProblems(dir);
      assert.deepEqual(problems.map(problem => problem.split('：')[0]), stale, JSON.stringify(problems));
      const result = run('check', '--root', dir);
      assert.equal(result.status, 1);
      for (const file of stale) assert.match(result.stderr, new RegExp(`${file.replace(/\./g, '\\.')}：與 src/ 重新組裝的結果不同`));
      assert.equal(run('zip', path.join(dir, 'out.zip'), '--root', dir).status, 1, 'zip refuses stale products');
      assert.ok(!fs.existsSync(path.join(dir, 'out.zip')));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
});

test('release check: any disagreeing version string fails with a non-zero exit', () => {
  const cases = [
    ['extension/manifest.json', source => source.replace(/"version": "[^"]+"/, '"version": "9.9.9"'), /content\.js VERSION：.*應為 9\.9\.9/],
    ['extension/content.js', source => source.replace(/const VERSION = '[^']+'/, "const VERSION = '0.0.1'"), /content\.js VERSION：0\.0\.1/],
    ['extension/content.js', source => source.replace("debugLog('READY', `版本 ${VERSION}`)", "debugLog('READY', '版本 0.0.2')"), /content\.js 的「版本 0\.0\.2」/],
    ['books_capture.user.js', source => source.replace(/^(\/\/ @version\s+)\S+/m, '$19.0.0'), /books_capture\.user\.js VERSION：.*應為 9\.0\.0/],
    ['books_capture.user.js', source => source.replace(/const VERSION = '[^']+'/, "const VERSION = '0.0.3'"), /books_capture\.user\.js VERSION：0\.0\.3/],
  ];
  for (const [file, change, expected] of cases) {
    const dir = copyRepo({ [file]: change });
    try {
      assert.match(release.versionReport(dir).problems.join('\n'), expected, file);
      const result = run('check', '--root', dir);
      assert.equal(result.status, 1, file);
      assert.match(result.stderr, expected);
      assert.equal(run('zip', path.join(dir, 'out.zip'), '--root', dir).status, 1, 'zip refuses mismatched versions');
      assert.ok(!fs.existsSync(path.join(dir, 'out.zip')));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
});

test('release lint: node --check reports a syntax error with its file', () => {
  const dir = copyRepo();
  try {
    fs.mkdirSync(path.join(dir, 'scripts'));
    fs.writeFileSync(path.join(dir, 'scripts/broken.cjs'), 'const x = ;\n');
    const { failures } = release.lintFiles(dir);
    assert.equal(failures.length, 1);
    assert.match(failures[0], /^scripts\/broken\.cjs/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

const hasZip = spawnSync('zip', ['-v']).status === 0 && spawnSync('unzip', ['-v']).status === 0;
test('release zip: packs exactly the extension files to the given path and leaves extension.zip alone', { skip: !hasZip && 'zip/unzip not installed' }, () => {
  const existing = path.join(ROOT, 'extension.zip');
  const before = fs.existsSync(existing) ? crypto.createHash('sha256').update(fs.readFileSync(existing)).digest('hex') : null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'books-zip-'));
  try {
    const out = path.join(dir, 'extension.zip');
    fs.writeFileSync(out, 'stale'); // an old archive at the target is replaced, not appended to
    const result = run('zip', out);
    assert.equal(result.status, 0, result.stderr);
    const listed = execFileSync('unzip', ['-Z1', out], { encoding: 'utf8' }).trim().split('\n').sort();
    const { files } = release.extensionFiles(ROOT);
    assert.deepEqual(listed, files);
    for (const file of ['manifest.json', 'background.js', 'content.js', 'print.html', 'pdf-offscreen.html', 'lib/pdf-lib.min.js', 'lib/pdf-lib.LICENSE.md', 'icons/icon_128.png']) {
      assert.ok(listed.includes(file), file);
    }
    assert.ok(!listed.some(file => file.startsWith('.') || file.includes('/.')));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  const after = fs.existsSync(existing) ? crypto.createHash('sha256').update(fs.readFileSync(existing)).digest('hex') : null;
  assert.equal(after, before);
});

test('release zip: a file nothing in the extension refers to is not shipped', () => {
  const dir = copyRepo();
  try {
    fs.writeFileSync(path.join(dir, 'extension/notes.txt'), 'scratch');
    fs.writeFileSync(path.join(dir, 'extension/.DS_Store'), 'hidden');
    const { files, unreferenced } = release.extensionFiles(dir);
    assert.deepEqual(unreferenced, ['notes.txt']);
    assert.ok(!files.includes('.DS_Store'));
    assert.throws(() => release.zipExtension(dir, path.join(dir, 'out.zip')), /沒被任何地方引用的檔案.*notes\.txt/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
