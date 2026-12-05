#!/usr/bin/env node
'use strict';
// Assembles the shipped scripts from src/, no dependencies.
//   node scripts/build.cjs [--root DIR]           write extension/content.js, extension/reader-bridge.js, books_capture.user.js
//   node scripts/build.cjs --check [--root DIR]   exit 1 if a committed file differs from a fresh build (nothing is written)
//
// A product is a template under src/ plus the files it includes. A line that is only
//   // @include RELATIVE/PATH.js
// is replaced by that file (resolved from the including file's folder), every non-empty line indented like the
// directive; included files may include others. `{{VERSION}}` becomes the product's version:
//   extension  → "version" in extension/manifest.json (the only place to change it)
//   userscript → the `// @version` line of src/userscript/books_capture.user.js (the only place to change it)
// The output starts with a "generated" notice; a userscript keeps its metadata block first and gets the notice after it.
const fs = require('node:fs');
const path = require('node:path');

const VERSION_RE = /^\d+\.\d+\.\d+$/;
const NOTICE = '// 此檔由 scripts/build.cjs 從 src/ 產生，請勿直接修改：請修改 src/ 後執行 npm run build。';
const PRODUCTS = [
  { out: 'extension/content.js', template: 'src/extension/content.js', version: 'extension' },
  { out: 'extension/reader-bridge.js', template: 'src/extension/reader-bridge.js' },
  { out: 'books_capture.user.js', template: 'src/userscript/books_capture.user.js', version: 'userscript' },
];
const INCLUDE_RE = /^([ \t]*)\/\/ @include (\S+)[ \t]*$/;

function expand(file, stack = []) {
  if (stack.includes(file)) throw new Error(`循環 include：${[...stack, file].join(' → ')}`);
  if (!fs.existsSync(file)) throw new Error(`找不到 include 的檔案：${file}（由 ${stack.at(-1) || '建置設定'} 引用）`);
  const text = fs.readFileSync(file, 'utf8');
  if (/\r/.test(text)) throw new Error(`${file}：請使用 LF 換行`);
  if (!text.endsWith('\n')) throw new Error(`${file}：檔案結尾須有換行`);
  const out = [];
  for (const line of text.slice(0, -1).split('\n')) {
    const include = line.match(INCLUDE_RE);
    if (!include) { out.push(line); continue; }
    const [, indent, target] = include;
    for (const inner of expand(path.join(path.dirname(file), target), [...stack, file])) out.push(inner && indent + inner);
  }
  return out;
}

function versions(root) {
  const extension = JSON.parse(fs.readFileSync(path.join(root, 'extension/manifest.json'), 'utf8')).version;
  if (!VERSION_RE.test(String(extension))) throw new Error(`extension/manifest.json：version「${extension}」不是 x.y.z`);
  const template = fs.readFileSync(path.join(root, 'src/userscript/books_capture.user.js'), 'utf8');
  const header = template.slice(0, template.indexOf('// ==/UserScript=='));
  const found = [...header.matchAll(/^\/\/ @version\s+(\S+)\s*$/gm)].map(match => match[1]);
  if (found.length !== 1 || !VERSION_RE.test(found[0])) throw new Error(`src/userscript/books_capture.user.js：@version 應恰有一個 x.y.z，實際 ${JSON.stringify(found)}`);
  return { extension, userscript: found[0] };
}

// Every product as { out, text }, built in memory.
function buildAll(root) {
  const version = versions(root);
  return PRODUCTS.map(product => {
    const lines = expand(path.join(root, product.template));
    let text = `${lines.join('\n')}\n`;
    if (product.version) text = text.split('{{VERSION}}').join(version[product.version]);
    if (/\{\{\w+\}\}/.test(text)) throw new Error(`${product.template}：有未替換的 ${text.match(/\{\{\w+\}\}/)[0]}`);
    if (text.startsWith('// ==UserScript==')) {
      const end = text.indexOf('// ==/UserScript==\n');
      if (end < 0) throw new Error(`${product.template}：metadata 區塊沒有結束行`);
      const at = end + '// ==/UserScript==\n'.length;
      text = `${text.slice(0, at)}${NOTICE}\n${text.slice(at)}`;
    } else text = `${NOTICE}\n${text}`;
    return { out: product.out, text };
  });
}

function writeAll(root) {
  const built = buildAll(root);
  for (const { out, text } of built) fs.writeFileSync(path.join(root, out), text);
  return built.map(item => item.out);
}

// Files whose committed bytes differ from a fresh build: [{ out, line }] (line: first differing line, 1-based).
function staleOutputs(root) {
  return buildAll(root).flatMap(({ out, text }) => {
    const file = path.join(root, out);
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    if (current === text) return [];
    if (current == null) return [{ out, line: 0 }];
    const a = current.split('\n'), b = text.split('\n');
    let line = 0;
    while (line < a.length && line < b.length && a[line] === b[line]) line++;
    return [{ out, line: line + 1 }];
  });
}

function main(argv) {
  const args = [...argv];
  let root = path.join(__dirname, '..');
  const at = args.indexOf('--root');
  if (at >= 0) { root = path.resolve(args[at + 1]); args.splice(at, 2); }
  try {
    if (args[0] === '--check') {
      const stale = staleOutputs(root);
      if (stale.length) {
        console.error(`產物與 src/ 不一致（請執行 npm run build）：\n${stale.map(item => `${item.out}${item.line ? `（第 ${item.line} 行起不同）` : '（不存在）'}`).join('\n')}`);
        return 1;
      }
      console.log(`產物與 src/ 一致：${PRODUCTS.map(product => product.out).join('、')}`);
      return 0;
    }
    if (args.length) { console.error('用法：node scripts/build.cjs [--check] [--root 目錄]'); return 2; }
    console.log(`已產生：${writeAll(root).join('、')}`);
    return 0;
  } catch (error) { console.error(error.message); return 1; }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { PRODUCTS, NOTICE, expand, versions, buildAll, writeAll, staleOutputs, main };
