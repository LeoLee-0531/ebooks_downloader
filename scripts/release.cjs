#!/usr/bin/env node
'use strict';
// Release helper, no dependencies.
//   node scripts/release.cjs check [--root DIR]        each product's version strings agree, and every generated file
//                                                      equals a fresh build from src/ (exit 1 if not)
//   node scripts/release.cjs lint [--root DIR]         `node --check` on every project script, src/ included
//   node scripts/release.cjs zip [OUT] [--root DIR]    check, then pack extension/ into OUT (default: extension.zip)
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const build = require('./build.cjs');

const VERSION_RE = /^\d+\.\d+\.\d+$/;

// The extension's version lives in manifest.json; content.js repeats it for its diagnostics.
// The userscript's lives in its @version header; the script repeats it for its diagnostics.
// scripts/build.cjs writes both repeats from those sources (src/userscript/books_capture.user.js holds the header).
function versionReport(root) {
  const read = file => fs.readFileSync(path.join(root, file), 'utf8');
  const problems = [];
  const same = (label, values, expected) => {
    if (!values.length) problems.push(`${label}：找不到版本字串`);
    for (const value of values) if (value !== expected) problems.push(`${label}：${value}，應為 ${expected}`);
  };
  // Any "版本 x.y.z" text in a product file is a version string too.
  const shown = source => [...source.matchAll(/版本 (\d+\.\d+\.\d+)/g)].map(match => match[1]);
  const declared = source => [...source.matchAll(/\bconst VERSION = '([^']*)'/g)].map(match => match[1]);

  const extension = JSON.parse(read('extension/manifest.json')).version;
  if (!VERSION_RE.test(String(extension))) problems.push(`extension/manifest.json：version「${extension}」不是 x.y.z`);
  const content = read('extension/content.js');
  same('extension/content.js VERSION', declared(content), extension);
  if (declared(content).length > 1) problems.push('extension/content.js：VERSION 宣告不只一個');
  for (const value of shown(content)) if (value !== extension) problems.push(`extension/content.js 的「版本 ${value}」應為 ${extension}`);

  const script = read('books_capture.user.js');
  const header = script.slice(0, script.indexOf('// ==/UserScript=='));
  const headerVersions = [...header.matchAll(/^\/\/ @version\s+(\S+)\s*$/gm)].map(match => match[1]);
  const scriptVersion = headerVersions[0];
  if (headerVersions.length !== 1 || !VERSION_RE.test(String(scriptVersion))) problems.push(`books_capture.user.js：@version 應恰有一個 x.y.z，實際 ${JSON.stringify(headerVersions)}`);
  same('books_capture.user.js VERSION', declared(script), scriptVersion);
  if (declared(script).length > 1) problems.push('books_capture.user.js：VERSION 宣告不只一個');
  for (const value of shown(script)) if (value !== scriptVersion) problems.push(`books_capture.user.js 的「版本 ${value}」應為 ${scriptVersion}`);
  return { extension, script: scriptVersion, problems };
}

function walk(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.name.startsWith('.')) return [];
    return entry.isDirectory() ? walk(full, base) : [path.relative(base, full).split(path.sep).join('/')];
  });
}

function lintFiles(root) {
  const scripts = file => /\.(?:c|m)?js$/.test(file);
  const files = [
    ...walk(path.join(root, 'extension')).filter(scripts).map(file => `extension/${file}`),
    'books_capture.user.js',
    ...['src', 'tests', 'scripts'].flatMap(dir => fs.existsSync(path.join(root, dir)) ? walk(path.join(root, dir)).filter(scripts).map(file => `${dir}/${file}`) : []),
  ];
  const failures = [];
  for (const file of files) {
    try { execFileSync(process.execPath, ['--check', path.join(root, file)], { stdio: 'pipe' }); }
    catch (error) { failures.push(`${file}\n${String(error.stderr || error.message).trim()}`); }
  }
  return { files, failures };
}

// Every non-hidden file in extension/ is packed, and each must be named by the manifest, a page or a script
// (a stray file fails the build instead of shipping); license texts are packed without being referenced.
function extensionFiles(root) {
  const dir = path.join(root, 'extension');
  const files = walk(dir).sort();
  const texts = files.filter(file => /\.(?:json|html|js)$/.test(file) && !file.startsWith('lib/'))
    .map(file => fs.readFileSync(path.join(dir, file), 'utf8')).join('\n');
  const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const unreferenced = files.filter(file => file !== 'manifest.json' && !/LICENSE/i.test(file) &&
    !new RegExp(`["'\`/]${escape(file)}["'\`?#]`).test(texts));
  return { files, unreferenced };
}

// Generated files that differ from a fresh build of src/ (see scripts/build.cjs), as messages.
function buildProblems(root) {
  try {
    return build.staleOutputs(root).map(item => `${item.out}：與 src/ 重新組裝的結果不同${item.line ? `（第 ${item.line} 行起）` : '（檔案不存在）'}，請執行 npm run build`);
  } catch (error) { return [`無法從 src/ 組裝產物：${error.message}`]; }
}

function zipExtension(root, out) {
  const report = versionReport(root);
  if (report.problems.length) throw new Error(`版本字串不一致：\n${report.problems.join('\n')}`);
  const { files, unreferenced } = extensionFiles(root);
  if (unreferenced.length) throw new Error(`extension/ 內有沒被任何地方引用的檔案，未打包：${unreferenced.join('、')}`);
  const stale = buildProblems(root);
  if (stale.length) throw new Error(`產物與 src/ 不一致：\n${stale.join('\n')}`);
  const target = path.resolve(out);
  fs.rmSync(target, { force: true }); // zip would otherwise add to an existing archive
  execFileSync('zip', ['-X', '-D', '-q', target, ...files], { cwd: path.join(root, 'extension'), stdio: 'pipe' });
  return { out: target, files, version: report.extension };
}

function main(argv) {
  const args = [...argv];
  let root = path.join(__dirname, '..');
  const at = args.indexOf('--root');
  if (at >= 0) { root = path.resolve(args[at + 1]); args.splice(at, 2); }
  const [command, out] = args;
  if (command === 'check') {
    const { extension, script, problems } = versionReport(root);
    const stale = buildProblems(root);
    if (problems.length) console.error(`版本字串不一致：\n${problems.join('\n')}`);
    if (stale.length) console.error(`產物與 src/ 不一致：\n${stale.join('\n')}`);
    if (problems.length || stale.length) return 1;
    console.log(`版本一致：擴充套件 ${extension}（manifest.json、content.js）；Tampermonkey 腳本 ${script}（@version、檔內字串）`);
    console.log(`產物與 src/ 一致：${build.PRODUCTS.map(product => product.out).join('、')}`);
    return 0;
  }
  if (command === 'lint') {
    const { files, failures } = lintFiles(root);
    if (failures.length) { console.error(`語法檢查失敗：\n${failures.join('\n\n')}`); return 1; }
    console.log(`語法檢查通過：${files.length} 個檔案`);
    return 0;
  }
  if (command === 'zip') {
    try {
      const result = zipExtension(root, out || path.join(root, 'extension.zip'));
      console.log(`已打包擴充套件 ${result.version}：${result.out}（${result.files.length} 個檔案）`);
      return 0;
    } catch (error) { console.error(error.message); return 1; }
  }
  console.error('用法：node scripts/release.cjs check|lint|zip [輸出路徑] [--root 目錄]');
  return 2;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { versionReport, buildProblems, lintFiles, extensionFiles, zipExtension, main };
