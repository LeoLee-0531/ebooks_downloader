// ==UserScript==
// @name         博客來電子書下載工具
// @namespace    https://github.com/local/ebooks-downloader
// @version      1.3.0
// @description  在博客來電子書閱讀器直接下載圖片並合併成 PDF，無需安裝其他工具
// @author       https://leo-lee.dev
// @license      MIT
// @match        https://viewer-ebook.books.com.tw/viewer/epub_v3/*
// @connect      streaming-ebook.books.com.tw
// @connect      appapi-ebook.books.com.tw
// @grant        GM_xmlhttpRequest
// @grant        GM_download
// @grant        GM_addStyle
// @grant        unsafeWindow
// @require      https://unpkg.com/pdf-lib@1.17.1/dist/pdf-lib.min.js#sha256=0f9a5cad07941f0826586c94e089d89b918c46e5c17cf2d5a3c6f666e3bc694f
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  // 閱讀器的書頁 iframe 與閱讀器同源，頂層即可讀取其中的圖片；腳本只在頂層執行。
  if (window.top !== window.self) return;

  // pdf-lib（@require）未載入時在此停止，不顯示面板；下載時經 PDFLib.PDFDocument 使用同一物件。
  const { PDFDocument } = PDFLib;
  const VERSION = '{{VERSION}}'; // the @version above, filled in by scripts/build.cjs
  // @include ../shared/constants.js
  // Tampermonkey 有 @grant 時，腳本的 window 可能是沙箱物件；閱讀器物件只能經 unsafeWindow 取得。
  const pageWindow = typeof unsafeWindow === 'undefined' ? window : unsafeWindow;
  // 比照擴充套件背景程式的白名單：只請求書頁圖片主機與兩個 API 端點。
  const IMAGE_ORIGIN = 'https://streaming-ebook.books.com.tw';
  const API_ORIGIN = 'https://appapi-ebook.books.com.tw';
  const API_PATHS = new Set(['/V1.7/CMSAPIApp/BookInfo', '/V1.7/CMSAPIApp/BookDownLoadURL']);
  // readerRequest waits READER_TIMEOUT_MS; the bridge below ends each call BRIDGE_MARGIN_MS sooner.
  // 逾時或停止後，橋接端尚未結束的定位仍在佇列中，下一個工作的 `info` 會排在它之後才重設定位狀態。
  const READER_TIMEOUT_MS = 50000, BRIDGE_MARGIN_MS = 6000;
  // GM_xmlhttpRequest gives one image IMAGE_REQUEST_MS; boundedRequest waits a little longer for its answer.
  const IMAGE_REQUEST_MS = 10000, IMAGE_WAIT_MS = IMAGE_REQUEST_MS + 2000, PAGE_BUDGET_MS = 60000;
  function parseUrl(value) {
    try { return new URL(value); } catch (_) { return null; }
  }

  // @include ../shared/state.js

  // @include transport.js

  // @include ../shared/diagnostics.js

  // @include ../shared/page-urls.js

  // @include reader-bridge.js

  // @include reader-request.js

  // @include ../shared/page-images.js

  // @include save.js

  // @include ../shared/toc.js

  // @include ../shared/jobs.js

  // @include text-epub.js

  // @include ../shared/book-meta.js

  // @include ../shared/panel.js

  // @include ../shared/download.js

  // @include ../shared/manual-rows.js

  // @include panel.js

  // @include ../shared/panel-ui.js
})();
