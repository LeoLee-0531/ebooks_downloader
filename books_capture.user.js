// ==UserScript==
// @name         博客來電子書下載工具
// @namespace    https://github.com/local/ebooks-downloader
// @version      1.2.2
// @description  在博客來電子書閱讀器直接下載圖片並合併成 PDF，無需安裝其他工具
// @author       https://leo-lee.dev
// @license      MIT
// @match        *://*.books.com.tw/*
// @connect      streaming-ebook.books.com.tw
// @connect      appapi-ebook.books.com.tw
// @grant        GM_xmlhttpRequest
// @grant        GM_download
// @grant        GM_addStyle
// @grant        unsafeWindow
// @require      https://unpkg.com/pdf-lib@1.17.1/dist/pdf-lib.min.js
// @run-at       document-start
// @all-frames   true
// ==/UserScript==

(function () {
  'use strict';

  const { PDFDocument } = PDFLib;
  const XLINK = 'http://www.w3.org/1999/xlink';
  const IMG_RE = /https?:\/\/streaming-ebook\.books\.com\.tw\/[^\s"'<>]+\/(?:i-(\d+)|cover)\.jpg[^\s"'<>]*/;
  const isTop = window.top === window.self;

  // ---------- 圖片收集（備援） ----------
  const captured = new Map(); // pageNum → url

  // ---------- API 偵測快取 ----------
  let apiLink = null;
  let apiToken = null;
  let apiBookTitle = null;
  let resolvedTemplate = null;

  // 目錄樹狀態
  let tocNodes = [];            // [{idx, li, name, indent, level}]
  const tocCollapsed = new Set();
  const tocSelected = new Set();

  const diagnosticLines = [];
  let taskController = null;
  function debugLog(event, detail = '') {
    const safe = String(detail).replace(/https?:\/\/\S+/gi, '[網址已隱藏]')
      .replace(/(DownloadToken[=:]\s*)[^\s&]+/gi, '$1[已隱藏]');
    const line = `${new Date().toISOString()} [${event}] ${safe}`;
    diagnosticLines.push(line);
    if (diagnosticLines.length > 1000) diagnosticLines.shift();
    console.debug('[BooksDownloader]', line);
    const el = document.getElementById('bk-debug-log');
    if (el) { el.textContent = diagnosticLines.join('\n'); el.scrollTop = el.scrollHeight; }
  }
  function throwIfStopped() {
    if (taskController?.signal.aborted) throw new DOMException('已停止下載', 'AbortError');
  }
  function boundedRequest(promise, timeoutMs = 12000) {
    const signal = taskController?.signal;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(reject, new Error(`圖片請求逾時（${Math.ceil(timeoutMs / 1000)} 秒）`)), timeoutMs);
      const stop = () => finish(reject, new DOMException('已停止下載', 'AbortError'));
      function finish(fn, value) {
        clearTimeout(timer);
        signal?.removeEventListener('abort', stop);
        fn(value);
      }
      signal?.addEventListener('abort', stop, { once: true });
      if (signal?.aborted) stop();
      promise.then(value => finish(resolve, value), error => finish(reject, error));
    });
  }
  function initDebugControls() {
    document.getElementById('bk-stop').addEventListener('click', () => {
      taskController?.abort(); debugLog('STOP', '使用者停止下載');
    });
    document.getElementById('bk-export-log').addEventListener('click', () => {
      const url = URL.createObjectURL(new Blob([diagnosticLines.join('\n')], { type: 'text/plain;charset=utf-8' }));
      const a = document.createElement('a');
      a.href = url; a.download = 'books-downloader-debug.log';
      document.documentElement.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    });
    debugLog('READY', '版本 1.2.2');
  }

// Runs in the reader's MAIN world. Only book navigation and page image URLs are exposed.
// Runs in the reader's MAIN world. Only book navigation and page image URLs are exposed.
// Runs in the reader's MAIN world. Only book navigation and page image URLs are exposed.
function installBooksReaderBridge(pageWindow) {
  'use strict';
  if (pageWindow.top !== pageWindow.self) return;
  let navigation = Promise.resolve();
  let navigationFailed = false;
  const pageSections = new Map();
  const offsets = new Set();
  function model() {
    const root = pageWindow.jQuery?.epubViewer || pageWindow.$?.epubViewer;
    const book = root?.serverData?.bookInfo?.book;
    const rendition = book?.rendition;
    const panel = root?.children?.panelManager?.children?.panelInfo;
    if (!book?.spine?.get || !rendition?.display || !panel?.children) {
      throw new Error('閱讀器定位介面尚未就緒，請等書頁載入後再試');
    }
    return { book, rendition, panel };
  }
  function chapter(index) {
    const { book, panel } = model();
    const data = panel.children[`chapterItem-${index}`]?._chapterData;
    const target = data?.displayHref || data?.href;
    const section = target && book.spine.get(target);
    if (!section || !Number.isInteger(section.index)) throw new Error(`目錄項目 ${index + 1} 沒有可確認的章節目標`);
    return { index, target, section: section.index, name: data.label };
  }
  function toc() {
    const { panel } = model();
    return Object.keys(panel.children).filter(k => /^chapterItem-\d+$/.test(k))
      .map(k => chapter(Number(k.slice('chapterItem-'.length)))).sort((a, b) => a.index - b.index);
  }
  function images(rendition, section) {
    const collection = rendition.views();
    const views = Array.isArray(collection) ? collection : collection?.all?.();
    if (!Array.isArray(views)) throw new Error('閱讀器內容視圖介面不相容，已停止定位');
    const matches = views.filter(view => view.index === section);
    const list = [];
    for (const view of matches) {
      const doc = view.contents?.document || view.document;
      if (!doc) continue;
      for (const el of doc.querySelectorAll('img[src], image')) {
        const url = el.getAttributeNS('http://www.w3.org/1999/xlink', 'href') ||
          el.getAttribute('href') || el.getAttribute('xlink:href') || el.src || '';
        const m = url.match(/^https?:\/\/streaming-ebook\.books\.com\.tw\/[^\s"'<>]+\/(?:i-(\d+)|cover)\.jpg(?:[?#]|$)/);
        if (!m) continue;
        const page = m[1] == null ? 0 : Number(m[1]);
        list.push({ page, url });
      }
    }
    return list;
  }
  async function display(target, section, expectedPage) {
    if (navigationFailed) throw new Error('前次閱讀器定位未完成，請重新整理後再試');
    const { rendition } = model();
    let timer;
    try {
      await Promise.race([
        Promise.resolve(rendition.display(target)),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('閱讀器引擎定位逾時')), 30000); }),
      ]);
      clearTimeout(timer);
      // Accept only the requested spine section, never a stable old page or a neighbouring spread.
      for (let t = 0; t < 150; t++) {
        const location = rendition.currentLocation();
        const atTarget = location?.start?.index === section || location?.end?.index === section;
        const list = atTarget ? images(rendition, section) : [];
        if (list.length && (expectedPage == null || list.some(item => item.page === expectedPage))) {
          for (const item of list) pageSections.set(item.page, section);
          if (list.length === 1) offsets.add(section - list[0].page);
          return { section, images: list };
        }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      throw new Error(`閱讀器目標未核對成功（section ${section}${expectedPage == null ? '' : `，第 ${expectedPage} 頁`}）`);
    } catch (error) {
      navigationFailed = true;
      throw error;
    } finally { clearTimeout(timer); }
  }
  async function run(operation, index) {
    if (operation === 'toc') return toc();
    if (operation === 'lastPage') {
      const section = model().book.spine.last();
      if (!section || !Number.isInteger(section.index)) throw new Error('閱讀器無法提供書末章節');
      return display(section.href, section.index);
    }
    if (!Number.isInteger(index) || index < 0) throw new Error('定位索引無效');
    if (operation === 'chapter') {
      const item = chapter(index);
      return display(item.target, item.section);
    }
    if (operation === 'page') {
      const { book } = model();
      let sectionIndex = pageSections.get(index);
      // Fixed-layout books often have one numbered image per section. Verify every candidate
      // against the requested image number; an offset is never treated as proof of success.
      if (sectionIndex == null && offsets.size === 1 && pageSections.size >= 2) {
        sectionIndex = index + [...offsets][0];
      }
      if (sectionIndex == null) throw new Error(`第 ${index} 頁尚無可核對的 spine 對應`);
      const section = book.spine.get(sectionIndex);
      if (!section) throw new Error(`第 ${index} 頁超出閱讀器章節範圍`);
      return display(section.href, sectionIndex, index);
    }
    throw new Error('不支援的定位操作');
  }
  pageWindow.addEventListener('message', event => {
    const msg = event.data;
    if (event.source !== pageWindow || event.origin !== pageWindow.location.origin ||
        msg?.source !== 'BOOKS_DOWNLOADER_READER_REQUEST' || typeof msg.id !== 'string') return;
    const request = navigation.then(() => run(msg.operation, msg.index));
    navigation = request.catch(() => {});
    request.then(result => reply({ ok: true, result }), error => reply({ ok: false, error: error.message }));
    function reply(result) {
      pageWindow.postMessage({ source: 'BOOKS_DOWNLOADER_READER_RESPONSE', id: msg.id, ...result }, pageWindow.location.origin);
    }
  });
}
installBooksReaderBridge(typeof unsafeWindow === "undefined" ? window : unsafeWindow);



  // ---------- URL 工具 ----------
  function buildTemplate(sampleUrl) {
    return sampleUrl.replace(/\/i-(\d+)\.jpg/, (_, digits) => `/i-{page:${digits.length}}.jpg`);
  }
  function getPageUrl(template, n) {
    return template.replace(/\{page(?::(\d+))?\}/, (_, width) => String(n).padStart(Number(width || 3), '0'));
  }

  function templateCandidates() {
    const list = [...captured.values()].reverse().flatMap(url => {
      if (!/\/i-\d+\.jpg/.test(url)) return [];
      const template = buildTemplate(url);
      return [template, ...[3, 4, 1].map(width => template.replace(/\{page:\d+\}/, `{page:${width}}`))];
    });
    if (apiLink && apiToken) {
      const base = apiLink.endsWith('/') ? apiLink : apiLink + '/';
      for (const width of [3, 4, 1]) {
        for (const dir of ['item/', '']) {
          for (const token of [encodeURIComponent(apiToken), apiToken]) {
            list.push(`${base}${dir}i-{page:${width}}.jpg?DownloadToken=${token}`);
          }
        }
      }
    }
    return [...new Set(list)];
  }

  function imageFormat(bytes) {
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'jpg';
    if ([137, 80, 78, 71, 13, 10, 26, 10].every((v, i) => data[i] === v)) return 'png';
    throw new Error('伺服器回傳非 JPEG/PNG 圖片，請重新整理閱讀器後再試');
  }

  // 有 checksum 的網址由閱讀器逐頁授權，不可替換頁碼沿用。
  let readerRequestCounter = 0;
  function readerRequest(operation, index) {
    throwIfStopped();
    const id = `${Date.now()}-${++readerRequestCounter}`;
    debugLog('READER_REQUEST', `${operation}${index == null ? '' : ` ${index}`}`);
    return new Promise((resolve, reject) => {
      const signal = taskController?.signal;
      const timer = setTimeout(() => finish(new Error('閱讀器定位介面逾時，請重新整理後再試')), 45000);
      function finish(error, result) {
        if (error && error.name !== "AbortError") error.name = "ReaderNavigationError";
        clearTimeout(timer);
        window.removeEventListener('message', receive);
        signal?.removeEventListener('abort', abort);
        error ? reject(error) : resolve(result);
      }
      function abort() { finish(new DOMException('已停止下載', 'AbortError')); }
      function receive(event) {
        const msg = event.data;
        if (event.source !== window || event.origin !== window.location.origin ||
            msg?.source !== 'BOOKS_DOWNLOADER_READER_RESPONSE' || msg.id !== id) return;
        if (!msg.ok) finish(new Error(msg.error || '閱讀器定位失敗'));
        else {
          debugLog('READER_CONFIRMED', `${operation}${index == null ? '' : ` ${index}`}，section ${msg.result?.section ?? '-'}，圖片頁 ${msg.result?.images?.map(item => item.page).join(',') ?? '-'}`);
          finish(null, msg.result);
        }
      }
      window.addEventListener('message', receive);
      signal?.addEventListener('abort', abort, { once: true });
      window.postMessage({ source: 'BOOKS_DOWNLOADER_READER_REQUEST', id, operation, index }, window.location.origin);
    });
  }

  function hasPageSignatures() {
    return [...captured.values()].some(url => new URL(url).searchParams.has('checksum'));
  }
  async function captureReaderPage(page, refresh = false) {
    scanAll();
    if (!refresh && captured.has(page)) return captured.get(page);
    if (refresh) captured.delete(page);
    const result = await readerRequest('page', page);
    for (const item of result.images) addUrl(item.url);
    if (!result.images.some(item => item.page === page) || !captured.has(page)) {
      throw new Error(`閱讀器未確認第 ${page} 頁，已拒絕下載`);
    }
    return captured.get(page);
  }

  async function fetchPageImage(page) {
    const signed = hasPageSignatures();
    if (signed) await captureReaderPage(page);
    const urls = [captured.get(page)];
    if (!signed && resolvedTemplate) urls.push(getPageUrl(resolvedTemplate, page));
    if (!signed) urls.push(...templateCandidates().map(tmpl => getPageUrl(tmpl, page)));
    const pageStarted = Date.now();
    let attempt = 0;
    let lastError = new Error('尚未取得圖片網址');
    const candidates = [...new Set(urls.filter(Boolean))];
    for (const url of candidates) {
      throwIfStopped();
      if (Date.now() - pageStarted >= 60000) throw new Error('單頁嘗試超過 60 秒，請匯出診斷紀錄');
      const started = Date.now();
      const label = `第 ${page} 頁，候選 ${++attempt}/${candidates.length}`;
      setStatus(`請求中：${label}`);
      debugLog('REQUEST', `${label}，${new URL(url).pathname.split('/').pop()}`);
      const heartbeat = setInterval(() => debugLog('WAIT', `${label}，已等待 ${Date.now() - started} ms`), 5000);
      try {
        const bytes = await boundedRequest(fetchImage(url), Math.min(12000, 60000 - (Date.now() - pageStarted)));
        debugLog('RESPONSE', `${label}，${Date.now() - started} ms，${bytes.byteLength} bytes`);
        const format = imageFormat(bytes);
        debugLog('FORMAT', `${label}，${format}`);
        resolvedTemplate = buildTemplate(url);
        return bytes;
      } catch (e) {
        debugLog('REQUEST_FAILED', `${label}，${Date.now() - started} ms，${e.message}`);
        if (e.name === 'AbortError' || e.name === 'ReaderNavigationError' || /extension context invalidated/i.test(e.message)) throw e;
        lastError = e;
      } finally { clearInterval(heartbeat); }
    }
    throw lastError;
  }

  async function embedPageImage(pdfDoc, bytes) {
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    return imageFormat(data) === 'png' ? pdfDoc.embedPng(data) : pdfDoc.embedJpg(data);
  }

  // ---------- 圖片收集邏輯 ----------
  function addUrl(url) {
    if (!url || typeof url !== 'string') return;
    const m = url.match(IMG_RE);
    if (!m) return;
    const page = m[1] == null ? 0 : parseInt(m[1], 10);
    const fullUrl = m[0];
    if (isTop) {
      const existing = captured.get(page);
      if (existing !== fullUrl) {
        captured.set(page, fullUrl);
        refreshDetectUI();
      }
    } else {
      try { window.top.postMessage({ __bk: 'url', url: fullUrl }, '*'); } catch (_) {}
    }
  }

  if (isTop) {
    window.addEventListener('message', (e) => {
      if (e.data && e.data.__bk === 'url') addUrl(e.data.url);
    });
  }

  function readHref(el) {
    try { if (el.href && el.href.baseVal) return el.href.baseVal; } catch (_) {}
    return el.getAttributeNS(XLINK, 'href') || el.getAttribute('xlink:href') ||
      el.getAttribute('href') || el.src || '';
  }

  function scanDoc(doc) {
    try {
      doc.querySelectorAll('img[src]').forEach(el => addUrl(el.src));
      doc.querySelectorAll('image').forEach(el => addUrl(readHref(el)));
      doc.querySelectorAll('iframe').forEach(f => {
        try { if (f.contentDocument) scanDoc(f.contentDocument); } catch (_) {}
      });
    } catch (_) {}
  }

  function scanAll() {
    scanDoc(document);
    try {
      (unsafeWindow || window).performance.getEntriesByType('resource').forEach(e => addUrl(e.name));
    } catch (_) {}
  }

  // 攔截 fetch / XHR 補充收集
  try {
    const _win = unsafeWindow || window;
    const origFetch = _win.fetch;
    if (origFetch) {
      _win.fetch = function (...args) {
        try { addUrl(args[0] instanceof Request ? args[0].url : String(args[0] || '')); } catch (_) {}
        return origFetch.apply(this, args);
      };
    }
    const origOpen = _win.XMLHttpRequest.prototype.open;
    _win.XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      try { addUrl(String(url || '')); } catch (_) {}
      return origOpen.apply(this, [method, url, ...rest]);
    };
  } catch (_) {}

  new MutationObserver(scanAll).observe(document.documentElement || document, {
    childList: true, subtree: true,
    attributes: true, attributeFilter: ['src', 'href', 'xlink:href'],
  });

  setInterval(scanAll, 1000);

  // ---------- 下載工具 ----------
  function fetchImage(url) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET', url, responseType: 'arraybuffer',
        timeout: 10000,
        onload: (r) => r.status === 200 ? resolve(r.response) : reject(new Error(`HTTP ${r.status}`)),
        onerror: () => reject(new Error('網路錯誤')),
        ontimeout: () => reject(new Error('圖片請求逾時')),
      });
    });
  }

  function checkPageExists(url) {
    return new Promise(resolve => {
      GM_xmlhttpRequest({
        method: 'GET', url,
        onload: r => resolve(r.status === 200),
        onerror: () => resolve(false),
      });
    });
  }

  function downloadPdf(bytes, filename) {
    const blob = new Blob([bytes], { type: 'application/pdf' });
    const url = URL.createObjectURL(blob);
    // GM_download 的 name 支援子目錄（可建資料夾）；<a download> 會把 / 濾掉
    const hasSubDir = filename.includes('/');
    if (hasSubDir && typeof GM_download === 'function') {
      GM_download({
        url, name: filename, saveAs: false,
        onload: () => setTimeout(() => URL.revokeObjectURL(url), 2000),
        onerror: () => {
          // GM_download 失敗時退回單檔（以底線取代路徑分隔）
          fallbackAnchor(url, filename.replace(/\//g, '_'));
        },
        ontimeout: () => fallbackAnchor(url, filename.replace(/\//g, '_')),
      });
      return;
    }
    fallbackAnchor(url, hasSubDir ? filename.replace(/\//g, '_') : filename);
  }

  function fallbackAnchor(url, filename) {
    const a = document.createElement('a');
    a.href = url; a.download = filename; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  // ---------- API 自動偵測 ----------
  function gmGet(url) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET', url,
        headers: { 'Accept': 'application/json' },
        onload: r => {
          try { resolve(JSON.parse(r.responseText)); }
          catch (e) { reject(e); }
        },
        onerror: () => reject(new Error('request failed')),
      });
    });
  }

  // ---------- 逐章點擊偵測（繞過加密目錄）----------
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  // 找目錄清單 <ul id="UiObj-panel-chapter-list">（含 iframe）
  function findChapterListUl(doc = document) {
    try {
      const ul = doc.getElementById('UiObj-panel-chapter-list');
      if (ul) return ul;
      for (const f of doc.querySelectorAll('iframe')) {
        try { if (f.contentDocument) { const r = findChapterListUl(f.contentDocument); if (r) return r; } } catch (_) {}
      }
    } catch (_) {}
    return null;
  }

  // 讀出目前閱讀器渲染中的頁碼（掃描 iframe 內的圖片）
  function readCurrentPages(doc = document, set = new Set()) {
    try {
      doc.querySelectorAll('img[src], image').forEach(el => {
        const u = readHref(el);
        const m = u && u.match(/\/(?:i-(\d+)|cover)\.jpg/);
        if (m) set.add(m[1] == null ? 0 : parseInt(m[1], 10));
      });
      doc.querySelectorAll('iframe').forEach(f => {
        try { if (f.contentDocument) readCurrentPages(f.contentDocument, set); } catch (_) {}
      });
    } catch (_) {}
    return [...set].sort((a, b) => a - b);
  }

  function liIndent(li) {
    const span = li.querySelector('span');
    if (!span) return 0;
    const m = (span.getAttribute('style') || '').match(/padding-left:\s*([\d.]+)/);
    if (m) return parseFloat(m[1]);
    const cs = parseFloat((span.ownerDocument.defaultView || window).getComputedStyle(span).paddingLeft);
    return Number.isFinite(cs) ? cs : 0;
  }

  // 逐章點擊，偵測每章起始頁（預設只取母章節，即縮排最小者）
  // ---------- 目錄樹：載入、渲染、折疊、選取、下載 ----------
  function sanitizeName(s) {
    return (s || '').replace(/[\\/:*?"<>|]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80) || 'chapter';
  }

  // 載入目錄結構（即時，不點擊）
  function loadTocTree() {
    const ul = findChapterListUl();
    if (!ul) throw new Error('找不到目錄，請先在閱讀器點開「目錄」面板');
    const lis = Array.from(ul.querySelectorAll('li'));
    if (lis.length === 0) throw new Error('目錄是空的');
    const indents = lis.map(liIndent);
    const uniq = [...new Set(indents)].sort((a, b) => a - b);
    tocNodes = lis.map((li, idx) => ({
      idx, li,
      name: (li.textContent || '').trim().replace(/\s+/g, ' ') || `章節${idx + 1}`,
      indent: indents[idx],
      level: uniq.indexOf(indents[idx]),
    }));
    tocCollapsed.clear();
    tocSelected.clear();
    renderTocTree();
  }

  // 節點的完整路徑（祖先鏈 + 自己），各層分別 sanitize，以 / 連接
  function nodePath(i) {
    const chain = [tocNodes[i].name];
    let ind = tocNodes[i].indent;
    for (let j = i - 1; j >= 0; j--) {
      if (tocNodes[j].indent < ind) {
        chain.unshift(tocNodes[j].name);
        ind = tocNodes[j].indent;
      }
    }
    return chain.map(sanitizeName).join('/');
  }

  // 某節點子樹的結束索引（第一個同層或更高層的後續節點）
  function subtreeEnd(i) {
    const ind = tocNodes[i].indent;
    let j = i + 1;
    while (j < tocNodes.length && tocNodes[j].indent > ind) j++;
    return j;
  }
  function isParentNode(i) {
    return i + 1 < tocNodes.length && tocNodes[i + 1].indent > tocNodes[i].indent;
  }
  function isHidden(i) {
    for (const c of tocCollapsed) {
      if (i > c && i < subtreeEnd(c)) return true;
    }
    return false;
  }

  function renderTocTree() {
    const box = document.getElementById('bk-toc-tree');
    if (!box) return;
    box.innerHTML = '';
    tocNodes.forEach((n, i) => {
      if (isHidden(i)) return;
      const row = document.createElement('div');
      row.className = 'bk-toc-row';
      row.style.paddingLeft = (n.level * 14) + 'px';

      const tgl = document.createElement('span');
      tgl.className = 'bk-toc-tgl';
      if (isParentNode(i)) {
        tgl.innerHTML = icon(tocCollapsed.has(i) ? 'chevronRight' : 'chevronDown', 14);
        tgl.classList.add('bk-toc-tgl-on');
        tgl.addEventListener('click', () => {
          if (tocCollapsed.has(i)) tocCollapsed.delete(i); else tocCollapsed.add(i);
          renderTocTree();
        });
      }

      // 自訂 checkbox：label 包 input + 視覺方塊
      const cbWrap = document.createElement('label');
      cbWrap.className = 'bk-check';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = tocSelected.has(i);
      cb.addEventListener('change', () => {
        if (cb.checked) tocSelected.add(i); else tocSelected.delete(i);
        updateSelectedCount();
      });
      const box2 = document.createElement('span');
      box2.className = 'bk-check-box';
      box2.innerHTML = icon('check', 12);
      cbWrap.append(cb, box2);

      const lbl = document.createElement('span');
      lbl.className = 'bk-toc-name';
      lbl.textContent = n.name;
      lbl.addEventListener('click', () => { cb.checked = !cb.checked; cb.dispatchEvent(new Event('change')); });

      row.append(tgl, cbWrap, lbl);
      box.appendChild(row);
    });
    updateSelectedCount();
  }

  function updateSelectedCount() {
    const el = document.getElementById('bk-toc-count');
    if (el) el.textContent = tocSelected.size;
  }

  // 點擊指定索引清單，偵測各自起始頁
  async function detectPagesForIndices(indices, onProgress) {
    const targets = await readerRequest('toc');
    if (targets.length !== tocNodes.length || targets.some((target, i) => target.index !== i)) {
      throw new Error('閱讀器目錄與下載選單不一致，請重新載入章節選單');
    }
    const map = new Map();
    for (let k = 0; k < indices.length; k++) {
      const i = indices[k];
      throwIfStopped();
      debugLog('TOC_TARGET', `目錄項目 ${i + 1}，section ${targets[i].section}`);
      const result = await readerRequest('chapter', i);
      if (result.section !== targets[i].section || !result.images?.length) {
        throw new Error(`目錄項目 ${i + 1} 的目標與實際書頁不一致`);
      }
      for (const item of result.images) addUrl(item.url);
      const pg = Math.min(...result.images.map(item => item.page));
      debugLog('TOC_RESULT', `目錄項目 ${i + 1}，起始頁 ${pg}，已核對 section ${result.section}`);
      map.set(i, pg);
      if (onProgress) onProgress(k + 1, indices.length, tocNodes[i].name, pg);
    }
    const last = await readerRequest('lastPage');
    for (const item of last.images) addUrl(item.url);
    const lastPage = Math.max(...last.images.map(item => item.page));
    if (!Number.isFinite(lastPage)) throw new Error('無法確認書末頁碼');
    map.set(tocNodes.length, lastPage);
    debugLog('BOOK_END', `書末第 ${lastPage} 頁，已核對 section ${last.section}`);
    return map;
  }

  // 下載所有勾選的節點（延後偵測頁碼）
  async function downloadSelectedToc(onProgress, verifyOnly = false) {
    const sel = [...tocSelected].sort((a, b) => a - b);
    if (sel.length === 0) throw new Error('尚未勾選任何章節');
    // 需要頁碼的索引：每個選取節點 + 其子樹邊界節點
    const need = new Set();
    sel.forEach(i => { need.add(i); const e = subtreeEnd(i); if (e < tocNodes.length) need.add(e); });
    const pages = await detectPagesForIndices([...need].sort((a, b) => a - b), onProgress);

    const chapters = sel.map(i => {
      const e = subtreeEnd(i);
      const start = pages.get(i);
      const endPage = e < tocNodes.length ? pages.get(e) - 1 : pages.get(tocNodes.length);
      // name 帶完整層級路徑 → 下載時形成 書名/祖先.../章節.pdf
      return { name: nodePath(i), start, end: endPage };
    }).filter(c => Number.isFinite(c.start));

    if (chapters.length === 0) throw new Error('無法取得所選章節的頁碼');
    if (verifyOnly) {
      for (const ch of chapters) {
        if (!isNaN(ch.end) && ch.end < ch.start) throw new Error(`章節頁碼範圍無效：${ch.name}（${ch.start}–${ch.end}）`);
      }
      debugLog('VERIFY_OK', `已核對 ${need.size} 個定位目標、${chapters.length} 個章節範圍`);
      appendLog(`定位驗證完成：${chapters.length} 個章節，未下載 PDF`, 'bk-ok');
      return chapters;
    }
    await downloadChapters(chapters);
  }

  async function fetchBookMeta() {
    const params = new URLSearchParams(window.location.search);
    const bookId = params.get('book_uni_id');
    if (!bookId) return;

    // 書名 + 讀取進度估算
    try {
      const data = await gmGet(
        `https://appapi-ebook.books.com.tw/V1.7/CMSAPIApp/BookInfo?book_uni_id=${encodeURIComponent(JSON.stringify([bookId]))}`
      );
      const info = data?.records?.[0]?.item_info;
      if (info?.c_title) { apiBookTitle = info.c_title; setUI('bk-whole-title', info.c_title); }
    } catch (_) {}

    // 下載連結與 Token
    try {
      const data = await gmGet(
        `https://appapi-ebook.books.com.tw/V1.7/CMSAPIApp/BookDownLoadURL?book_uni_id=${encodeURIComponent(bookId)}&t=${Date.now()}`
      );
      if (data.download_link && data.download_token) {
        apiLink = data.download_link;
        apiToken = data.download_token;
      }
    } catch (_) {}
  }

  function setUI(id, value) {
    const el = document.getElementById(id);
    if (el && !el.dataset.userEdited) el.value = value;
  }

  // ---------- UI（只在 top frame）----------
  if (!isTop) {
    if (document.body) scanAll();
    else document.addEventListener('DOMContentLoaded', scanAll);
    return;
  }

  // ---------- 圖示（Lucide 風格 inline SVG）----------
  function icon(name, size = 20) {
    const paths = {
      book: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>',
      close: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
      check: '<path d="M20 6 9 17l-5-5"/>',
      list: '<path d="M8 6h13"/><path d="M8 12h13"/><path d="M8 18h13"/><path d="M3 6h.01"/><path d="M3 12h.01"/><path d="M3 18h.01"/>',
      download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/>',
      chevronRight: '<path d="m9 18 6-6-6-6"/>',
      chevronDown: '<path d="m6 9 6 6 6-6"/>',
      plus: '<path d="M12 5v14"/><path d="M5 12h14"/>',
    };
    return `<svg class="bk-ic" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] || ''}</svg>`;
  }

  function refreshDetectUI() { /* DOM 計數已移除，保留空函式相容呼叫端 */ }

  function appendLog(text, cls = '') {
    const log = document.getElementById('bk-log');
    if (!log) return;
    const div = document.createElement('div');
    div.className = 'bk-line ' + cls;
    const ic = cls === 'bk-ok' ? icon('check', 14) : cls === 'bk-err' ? icon('close', 14) : '';
    div.innerHTML = ic + '<span></span>';
    div.querySelector('span').textContent = text;
    log.appendChild(div);
    log.scrollTop = log.scrollHeight;
  }

  function setStatus(text) {
    const el = document.getElementById('bk-status');
    if (el) el.textContent = text || '';
  }

  function setProgress(ratio) {
    const bar = document.getElementById('bk-bar');
    const wrap = document.getElementById('bk-progress');
    if (!bar) return;
    if (ratio == null) {            // 不定量：動畫條
      if (wrap) wrap.classList.add('bk-indet');
      bar.style.width = '40%';
    } else {
      if (wrap) wrap.classList.remove('bk-indet');
      bar.style.width = `${Math.round(ratio * 100)}%`;
    }
  }

  // 執行下載流程：隱藏觸發按鈕 → 顯示進度 → 完成後復原
  async function withProgress(btn, fn) {
    if (taskController) { appendLog('下載進行中，請先停止目前工作。', 'bk-err'); return; }
    taskController = new AbortController();
    diagnosticLines.length = 0;
    debugLog('START', '版本 1.2.2');
    const stopBtn = document.getElementById('bk-stop');
    if (stopBtn) stopBtn.disabled = false;
    const prog = document.getElementById('bk-progress');
    if (btn) btn.style.display = 'none';
    if (prog) prog.style.display = 'block';
    setProgress(null);
    setStatus('準備中…');
    try {
      await fn();
    } catch (e) {
      debugLog('TASK_FAILED', e.message || '發生錯誤');
      appendLog(e.name === 'AbortError' ? '已停止下載。' : '下載失敗：' + (e.message || '發生錯誤'), 'bk-err');
      setStatus('✗ ' + (e && e.message ? e.message : '發生錯誤'));
      await new Promise(r => setTimeout(r, 1500));
    } finally {
      taskController = null;
      if (stopBtn) stopBtn.disabled = true;
      debugLog('END', '工作結束');
      if (prog) prog.style.display = 'none';
      setProgress(0);
      setStatus('');
      if (btn) btn.style.display = '';
    }
  }

  async function downloadChapters(chapters, filenameOverride = null, folder = undefined) {
    if (chapters.length === 0) {
      appendLog('請填寫至少一個章節的起始與結束頁。', 'bk-err');
      return;
    }
    if (!captured.size && templateCandidates().length === 0) {
      appendLog('尚未取得圖片網址，請等候 API 偵測或翻幾頁後再試。', 'bk-err');
      return;
    }
    for (const ch of chapters) {
      if (!Number.isFinite(ch.start) || ch.start < 0 || (!isNaN(ch.end) && (!Number.isFinite(ch.end) || ch.end < ch.start))) {
        throw new Error(`章節頁碼範圍無效：${ch.name}（${ch.start}–${ch.end}），請重新偵測`);
      }
    }
    document.getElementById('bk-log').innerHTML = '';
    const hasFixedEnd = chapters.every(c => !isNaN(c.end));
    const totalPages = hasFixedEnd ? chapters.reduce((s, c) => s + (c.end - c.start + 1), 0) : 0;
    const MAX_MISS = 2;
    let done = 0;
    let okCount = 0;

    for (let ci = 0; ci < chapters.length; ci++) {
      const ch = chapters[ci];
      const shortName = String(ch.name).split('/').pop();
      throwIfStopped();
      debugLog('CHAPTER', `${ci + 1}/${chapters.length}，範圍 ${ch.start}-${ch.end}`);
      const fixedEnd = !isNaN(ch.end);
      const pdfDoc = await PDFDocument.create();
      let added = 0;
      let consecutiveMiss = 0;
      let firstError = '';
      let missed = 0;
      let page = ch.start;

      while (true) {
        throwIfStopped();
        if (fixedEnd && page > ch.end) break;
        let ok = false;
        try {
          let bytes;
          for (let retry = 0; retry < 3; retry++) {
            try { bytes = await fetchPageImage(page); break; }
            catch (error) {
              if (error.name === 'AbortError' || error.name === 'ReaderNavigationError' || /extension context invalidated/i.test(error.message) || retry === 2) throw error;
              debugLog('PAGE_RETRY', `第 ${page} 頁，第 ${retry + 1} 次重試，${error.message}`);
              await sleep(500);
            }
          }
          setStatus(`轉換圖片：第 ${page} 頁`);
          debugLog('EMBED', `第 ${page} 頁開始`);
          const img = await embedPageImage(pdfDoc, bytes);
          debugLog('EMBED_OK', `第 ${page} 頁，${img.width}×${img.height}`);
          const p = pdfDoc.addPage([img.width, img.height]);
          p.drawImage(img, { x: 0, y: 0, width: img.width, height: img.height });
          ok = true;
          added++;
        } catch (e) {
          if (e.name === 'AbortError' || e.name === 'ReaderNavigationError' || /extension context invalidated/i.test(e.message)) throw e;
          debugLog('PAGE_FAILED', `第 ${page} 頁，${e.message}`);
          missed++;
          if (!firstError) firstError = `第 ${page} 頁：${e.message || '圖片處理失敗'}`;
          if (!fixedEnd) {
            consecutiveMiss++;
            if (consecutiveMiss >= MAX_MISS) break;
            page++;
            continue;
          }
        }
        if (ok) consecutiveMiss = 0;
        done++;
        // 進度：有總頁數→精確；否則→不定量並顯示已抓頁數
        if (hasFixedEnd) setProgress(done / totalPages);
        else setProgress(null);
        setStatus(chapters.length > 1
          ? `下載中 ${ci + 1}/${chapters.length}：${shortName}（${added} 頁）`
          : `下載中：${shortName}（${added} 頁）`);
        page++;
      }

      if (added === 0) {
        appendLog(`${shortName}：無法取得頁面（${firstError || '頁碼範圍無效'}）`, 'bk-err');
        continue;
      }

      if (missed && fixedEnd) {
        appendLog(`${shortName}：缺少 ${missed} 頁，未產生不完整 PDF（${firstError}）`, 'bk-err');
        continue;
      }
      try {
        throwIfStopped();
        setStatus(`產生 PDF：${shortName}`);
        debugLog('PDF_SAVE', `${added} 頁`);
        const pdfBytes = await pdfDoc.save();
        throwIfStopped();
        debugLog('PDF_READY', `${pdfBytes.byteLength} bytes`);
        // folder === undefined → 預設用書名建一層資料夾；傳 '' 則不建
        const uiTitle = (document.getElementById('bk-whole-title') || {}).value?.trim() || '';
        const bookTitle = uiTitle || apiBookTitle || '';
        const dir = folder === undefined ? (bookTitle ? sanitizeName(bookTitle) + '/' : '') : (folder ? folder + '/' : '');
        const fname = `${dir}${filenameOverride || ch.name}.pdf`;
        downloadPdf(pdfBytes, fname);
        okCount++;
        appendLog(`${shortName}：已產生 PDF（${added} 頁）`, 'bk-ok');
        if (missed && fixedEnd) appendLog(`${shortName}：缺少 ${missed} 頁（${firstError}）`, 'bk-err');
      } catch (e) {
        if (e.name === 'AbortError' || e.name === 'ReaderNavigationError' || /extension context invalidated/i.test(e.message)) throw e;
        debugLog('PDF_FAILED', e.message);
        appendLog(`${shortName}：PDF 產生失敗（${e.message}）`, 'bk-err');
      }
    }

    setProgress(1);
    appendLog(`完成：${okCount}/${chapters.length} 個 PDF`);
  }

  function addChapterRow(name = '', start = '', end = '') {
    const tbody = document.getElementById('bk-tbody');
    if (!tbody) return;
    const tr = document.createElement('tr');
    tr.innerHTML =
      `<td><input class="bk-in bk-name" value="${name}" placeholder="章節名"></td>` +
      `<td><input class="bk-in bk-start" type="number" value="${start}" placeholder="1" min="1"></td>` +
      `<td><input class="bk-in bk-end" type="number" value="${end}" placeholder="50" min="1"></td>` +
      `<td><button class="bk-del" title="刪除">${icon('close', 16)}</button></td>`;
    tr.querySelector('.bk-del').addEventListener('click', () => { tr.remove(); updateChapterThead(); });
    tbody.appendChild(tr);
    updateChapterThead();
  }

  // thead 只在有章節列時顯示
  function updateChapterThead() {
    const thead = document.getElementById('bk-thead');
    const tbody = document.getElementById('bk-tbody');
    if (thead && tbody) thead.style.display = tbody.children.length ? '' : 'none';
  }

  function initUI() {
    if (document.getElementById('bk-fab')) return;

    GM_addStyle(`
      #bk-fab, #bk-panel, #bk-panel * { box-sizing:border-box; }
      #bk-fab {
        position:fixed;bottom:24px;right:24px;z-index:2147483647;
        width:56px;height:56px;border-radius:50%;background:#171717;color:#fff;
        border:none;cursor:pointer;box-shadow:0 6px 20px rgba(0,0,0,.18);
        display:flex;align-items:center;justify-content:center;transition:transform .15s, background .15s;
      }
      #bk-fab:hover{background:#000;transform:translateY(-1px)}
      #bk-fab:active{transform:scale(.94)}
      #bk-panel {
        position:fixed;bottom:92px;right:24px;z-index:2147483646;
        width:400px;max-width:calc(100vw - 32px);max-height:84vh;overflow-y:auto;
        background:#fff;color:#171717;border:1px solid #e5e5e5;
        border-radius:16px;padding:18px;
        font-family:"Plus Jakarta Sans",-apple-system,"Segoe UI","PingFang TC",sans-serif;
        font-size:15px;line-height:1.55;box-shadow:0 12px 40px rgba(0,0,0,.14);display:none;
      }
      .bk-ic{display:block;flex:none}
      /* header */
      .bk-head{display:flex;align-items:center;gap:9px;margin-bottom:14px}
      .bk-head-ic{width:30px;height:30px;border-radius:8px;background:#171717;color:#fff;
        display:flex;align-items:center;justify-content:center;flex:none}
      .bk-head h3{margin:0;font-size:17px;font-weight:700;letter-spacing:-.01em;flex:1}
      .bk-close{width:30px;height:30px;border:none;background:transparent;color:#9ca3af;
        border-radius:8px;cursor:pointer;display:flex;align-items:center;justify-content:center;transition:.15s}
      .bk-close:hover{background:#f3f4f6;color:#171717}
      /* api badge */
      .bk-api-ok{display:none;align-items:center;gap:6px;font-size:13px;color:#15803d;
        padding:7px 11px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:10px;margin-bottom:12px}
      .bk-hint{color:#6b7280;font-size:13.5px;margin:2px 0 12px}
      /* segmented switch */
      .bk-switch{position:relative;display:flex;background:#f3f4f6;border-radius:11px;padding:4px;margin-bottom:14px}
      .bk-switch-thumb{position:absolute;top:4px;left:4px;width:calc(50% - 4px);height:calc(100% - 8px);
        background:#fff;border-radius:8px;box-shadow:0 1px 3px rgba(0,0,0,.12);
        transition:transform .22s cubic-bezier(.4,0,.2,1)}
      .bk-switch[data-active="1"] .bk-switch-thumb{transform:translateX(100%)}
      .bk-seg{position:relative;z-index:1;flex:1;border:none;background:transparent;cursor:pointer;
        padding:8px 0;font-size:14px;font-weight:600;color:#6b7280;transition:color .2s;font-family:inherit}
      .bk-seg.active{color:#171717}
      .bk-sec{display:none}.bk-sec.active{display:block}
      /* fields */
      .bk-field{margin:12px 0}
      .bk-flabel{font-size:13px;font-weight:600;color:#374151;margin-bottom:5px}
      .bk-finput{width:100%;background:#fff;border:1px solid #e5e5e5;border-radius:10px;
        color:#171717;padding:10px 12px;font-size:15px;font-family:inherit;transition:border .15s, box-shadow .15s}
      .bk-finput::placeholder{color:#9ca3af}
      .bk-finput:focus{outline:none;border-color:#171717;box-shadow:0 0 0 3px rgba(23,23,23,.08)}
      .bk-end-hint{font-size:12.5px;color:#6b7280;margin-top:6px;display:none}
      /* number input: remove native spinners */
      input[type=number].bk-finput, input[type=number].bk-in{-moz-appearance:textfield;appearance:textfield}
      input[type=number].bk-finput::-webkit-outer-spin-button,
      input[type=number].bk-finput::-webkit-inner-spin-button,
      input[type=number].bk-in::-webkit-outer-spin-button,
      input[type=number].bk-in::-webkit-inner-spin-button{-webkit-appearance:none;margin:0}
      /* table */
      table{width:100%;border-collapse:collapse;margin:6px 0 8px}
      th{color:#6b7280;font-size:12px;font-weight:600;padding:4px;text-align:left}
      td{padding:3px 4px}
      .bk-in{width:100%;background:#fff;border:1px solid #e5e5e5;border-radius:8px;
        color:#171717;padding:7px 9px;font-size:14px;font-family:inherit}
      .bk-in:focus{outline:none;border-color:#171717;box-shadow:0 0 0 3px rgba(23,23,23,.07)}
      .bk-del{background:transparent;color:#9ca3af;border:none;cursor:pointer;padding:5px;
        border-radius:7px;display:flex;align-items:center;justify-content:center;transition:.15s}
      .bk-del:hover{background:#fef2f2;color:#dc2626}
      /* buttons */
      .bk-btn{border:none;border-radius:11px;padding:10px 16px;font-size:14.5px;font-weight:600;
        cursor:pointer;transition:.15s;font-family:inherit;display:inline-flex;align-items:center;
        justify-content:center;gap:7px}
      .bk-primary{background:#171717;color:#fff;width:100%;padding:13px}
      .bk-primary:hover{background:#000}
      .bk-primary:active{transform:scale(.985)}
      .bk-secondary{background:#fff;color:#171717;border:1px solid #e5e5e5;width:100%}
      .bk-secondary:hover{background:#f9fafb;border-color:#d1d5db}
      .bk-btn:disabled{opacity:.45;cursor:not-allowed}
      /* progress */
      #bk-progress{display:none;margin-top:14px}
      .bk-progress-bar{height:6px;background:#f0f0f1;border-radius:99px;overflow:hidden}
      #bk-bar{height:100%;width:0;background:#171717;border-radius:99px;transition:width .25s ease}
      #bk-progress.bk-indet #bk-bar{animation:bk-indet 1.1s ease-in-out infinite}
      @keyframes bk-indet{0%{margin-left:-40%}100%{margin-left:100%}}
      #bk-status{font-size:13px;color:#374151;margin-top:8px;text-align:center;
        white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      /* log */
      #bk-log{margin-top:12px;display:flex;flex-direction:column;gap:3px}
      #bk-log:empty{display:none}
      .bk-line{display:flex;align-items:center;gap:6px;font-size:13px;color:#374151;
        white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .bk-line span{overflow:hidden;text-overflow:ellipsis}
      .bk-ok{color:#15803d}.bk-err{color:#dc2626}
      /* toc actions */
      .bk-toc-actions{display:flex;align-items:center;gap:6px;margin:12px 0 8px;flex-wrap:wrap}
      .bk-mini{background:#fff;color:#374151;border:1px solid #e5e5e5;border-radius:8px;
        font-size:12.5px;padding:5px 10px;cursor:pointer;font-family:inherit;transition:.15s}
      .bk-mini:hover{background:#f9fafb;border-color:#d1d5db}
      .bk-toc-selinfo{font-size:12.5px;color:#6b7280;margin-left:auto}
      .bk-toc-selinfo b{color:#171717}
      .bk-toc-tree{max-height:260px;overflow-y:auto;background:#fafafa;border:1px solid #e5e5e5;
        border-radius:12px;padding:8px;margin:6px 0 10px}
      .bk-toc-row{display:flex;align-items:center;gap:7px;padding:4px 4px;border-radius:7px;font-size:14px}
      .bk-toc-row:hover{background:#f0f0f1}
      .bk-toc-tgl{width:16px;height:16px;display:flex;align-items:center;justify-content:center;
        color:#9ca3af;flex:none}
      .bk-toc-tgl-on{cursor:pointer;border-radius:5px}
      .bk-toc-tgl-on:hover{background:#e5e7eb;color:#171717}
      .bk-toc-name{cursor:pointer;color:#171717;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1}
      /* custom checkbox */
      .bk-check{position:relative;display:flex;flex:none;cursor:pointer}
      .bk-check input{position:absolute;opacity:0;width:0;height:0}
      .bk-check-box{width:19px;height:19px;border:1.5px solid #d1d5db;border-radius:6px;background:#fff;
        display:flex;align-items:center;justify-content:center;color:#fff;transition:.15s}
      .bk-check-box .bk-ic{opacity:0;transition:opacity .12s}
      .bk-check input:checked + .bk-check-box{background:#171717;border-color:#171717}
      .bk-check input:checked + .bk-check-box .bk-ic{opacity:1}
      .bk-check input:focus-visible + .bk-check-box{box-shadow:0 0 0 3px rgba(23,23,23,.15)}
      /* advanced */
      .bk-adv{margin-top:14px;border-top:1px solid #eee;padding-top:10px}
      .bk-adv summary{font-size:13.5px;color:#6b7280;cursor:pointer;user-select:none;list-style:none}
      .bk-adv summary::-webkit-details-marker{display:none}
      .bk-adv summary:hover{color:#171717}
      .bk-adv summary::before{content:"›";display:inline-block;margin-right:6px;transition:transform .2s}
      .bk-adv[open] summary::before{transform:rotate(90deg)}
      /* custom scrollbar */
      #bk-panel ::-webkit-scrollbar, #bk-panel::-webkit-scrollbar{width:9px;height:9px}
      #bk-panel ::-webkit-scrollbar-thumb, #bk-panel::-webkit-scrollbar-thumb{
        background:#d4d4d8;border-radius:99px;border:2px solid transparent;background-clip:content-box}
      #bk-panel ::-webkit-scrollbar-thumb:hover, #bk-panel::-webkit-scrollbar-thumb:hover{background:#a1a1aa;background-clip:content-box}
      #bk-panel ::-webkit-scrollbar-track, #bk-panel::-webkit-scrollbar-track{background:transparent}
      @media (prefers-reduced-motion: reduce){
        #bk-panel *, #bk-fab{transition:none!important;animation:none!important}
      }
    `);

    const fab = document.createElement('button');
    fab.id = 'bk-fab'; fab.title = '電子書下載工具';
    fab.innerHTML = icon('book', 26);
    document.body.appendChild(fab);

    const panel = document.createElement('div');
    panel.id = 'bk-panel';
    panel.innerHTML = `
      <div class="bk-head">
        <span class="bk-head-ic">${icon('book', 18)}</span>
        <h3>電子書下載</h3>
        <button class="bk-close" id="bk-close" title="關閉">${icon('close', 18)}</button>
      </div>

      <div class="bk-switch" id="bk-switch" data-active="0">
        <span class="bk-switch-thumb"></span>
        <button class="bk-seg active" data-tab="whole">整本下載</button>
        <button class="bk-seg" data-tab="chapter">分章節下載</button>
      </div>

      <div class="bk-sec active" id="bk-sec-whole">
        <div class="bk-field">
          <div class="bk-flabel">書名（檔名）</div>
          <input class="bk-finput" id="bk-whole-title" placeholder="書名">
        </div>
        <div class="bk-field">
          <div class="bk-flabel">結束頁（書本總頁數）</div>
          <input class="bk-finput" id="bk-whole-end" type="number" min="1" placeholder="留空 = 自動下載至結尾">
          <div class="bk-end-hint" id="bk-whole-end-hint"></div>
        </div>
        <button class="bk-btn bk-primary" id="bk-whole-btn">${icon('download', 18)}下載整本 PDF</button>
      </div>

      <div class="bk-sec" id="bk-sec-chapter">
        <p class="bk-hint" id="bk-toc-hint">請在閱讀器點開「目錄」面板，目錄將自動載入。</p>
        <div id="bk-toc-wrap" style="display:none">
          <div class="bk-toc-actions">
            <button class="bk-mini" id="bk-toc-all">全選</button>
            <button class="bk-mini" id="bk-toc-none">全不選</button>
            <button class="bk-mini" id="bk-toc-top">只選最上層</button>
            <button class="bk-mini" id="bk-toc-collapse">全部收合</button>
            <span class="bk-toc-selinfo">已選 <b id="bk-toc-count">0</b></span>
          </div>
          <div id="bk-toc-tree" class="bk-toc-tree"></div>
          <button class="bk-btn bk-primary" id="bk-dl-selected">${icon('download', 18)}下載所選章節</button>
        <button class="bk-btn bk-secondary" id="bk-verify-selected" style="margin-top:8px">驗證所選章節定位</button>
        </div>

        <details class="bk-adv">
          <summary>進階：手動輸入頁碼範圍</summary>
          <table><thead id="bk-thead" style="display:none"><tr><th>名稱</th><th>起始頁</th><th>結束頁</th><th></th></tr></thead>
            <tbody id="bk-tbody"></tbody></table>
          <button class="bk-btn bk-secondary" id="bk-add">${icon('plus', 16)}新增章節</button>
          <button class="bk-btn bk-primary" id="bk-chapter-btn" style="margin-top:8px">${icon('download', 18)}下載手動章節</button>
        </details>
      </div>

      <div id="bk-progress">
        <div class="bk-progress-bar"><div id="bk-bar"></div></div>
        <div id="bk-status"></div>
      </div>
      <div style="display:flex;gap:8px;margin-top:10px">
      <button class="bk-btn bk-secondary" id="bk-stop" disabled>停止下載</button>
      <button class="bk-btn bk-secondary" id="bk-export-log">匯出診斷紀錄</button>
    </div>
    <details style="margin-top:10px"><summary>即時診斷</summary>
      <pre id="bk-debug-log" style="max-height:220px;overflow:auto;white-space:pre-wrap;word-break:break-all;font-size:11px"></pre>
    </details>
    <div id="bk-log"></div>
    `;
    document.body.appendChild(panel);

    // 分段切換 switch
    const sw = document.getElementById('bk-switch');
    sw.querySelectorAll('.bk-seg').forEach((btn, i) => {
      btn.addEventListener('click', () => {
        sw.dataset.active = String(i);
        sw.querySelectorAll('.bk-seg').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        const tab = btn.dataset.tab;
        document.getElementById('bk-sec-whole').classList.toggle('active', tab === 'whole');
        document.getElementById('bk-sec-chapter').classList.toggle('active', tab === 'chapter');
      });
    });

    let open = false;
    const togglePanel = (show) => {
      open = show != null ? show : !open;
      panel.style.display = open ? 'block' : 'none';
      if (open) scanAll();
    };
    fab.addEventListener('click', () => togglePanel());
    document.getElementById('bk-close').addEventListener('click', () => togglePanel(false));

    ['bk-whole-title', 'bk-whole-end'].forEach(id => {
      document.addEventListener('input', (e) => {
        if (e.target.id === id) e.target.dataset.userEdited = '1';
      });
    });

    // Apply any results that arrived before UI was ready
    if (apiBookTitle) setUI('bk-whole-title', apiBookTitle);

    initDebugControls();
    document.getElementById('bk-add').addEventListener('click', () => addChapterRow());
    document.querySelector('.bk-adv').addEventListener('toggle', function () {
      if (this.open && !document.getElementById('bk-tbody').children.length) addChapterRow();
    });

    document.getElementById('bk-whole-btn').addEventListener('click', () => {
      const btn = document.getElementById('bk-whole-btn');
      const title = document.getElementById('bk-whole-title').value.trim() || 'ebook';
      const endVal = document.getElementById('bk-whole-end').value.trim();
      const end = endVal ? parseInt(endVal, 10) : NaN;
      const ch = isNaN(end)
        ? { name: title, start: 1, end: NaN }  // 留空 → 下載到 404
        : { name: title, start: 1, end };
      withProgress(btn, () => downloadChapters([ch], title, ''));  // 整本：單檔，不建資料夾
    });

    (function startTocPoll() {
      const timer = setInterval(() => {
        try {
          loadTocTree();
          clearInterval(timer);
          document.getElementById('bk-toc-wrap').style.display = '';
          document.getElementById('bk-toc-hint').style.display = 'none';
        } catch (_) {}
      }, 800);
    })();

    document.getElementById('bk-toc-all').addEventListener('click', () => {
      tocNodes.forEach((_, i) => tocSelected.add(i)); renderTocTree();
    });
    document.getElementById('bk-toc-none').addEventListener('click', () => {
      tocSelected.clear(); renderTocTree();
    });
    document.getElementById('bk-toc-top').addEventListener('click', () => {
      tocSelected.clear();
      tocNodes.forEach((n, i) => { if (n.level === 0) tocSelected.add(i); });
      renderTocTree();
    });
    document.getElementById('bk-toc-collapse').addEventListener('click', () => {
      tocCollapsed.clear();
      tocNodes.forEach((_, i) => { if (isParentNode(i)) tocCollapsed.add(i); });
      renderTocTree();
    });

    document.getElementById('bk-verify-selected').addEventListener('click', () => {
      const btn = document.getElementById('bk-verify-selected');
      withProgress(btn, async () => {
        const seeds = [...new Set([Math.min(2, tocNodes.length - 1), tocNodes.length - 1, 0])];
        let baseline;
        for (let run = 0; run < seeds.length; run++) {
          debugLog('VERIFY_RUN', `${run + 1}/${seeds.length}，從目錄項目 ${seeds[run] + 1} 啟動`);
          await readerRequest('chapter', seeds[run]);
          const chapters = await downloadSelectedToc((done, total, name) => {
            setStatus(`驗證 ${run + 1}/${seeds.length}：${done}/${total} ${String(name).split('/').pop()}`);
          }, true);
          const snapshot = JSON.stringify(chapters.map(ch => [ch.name, ch.start, ch.end]));
          if (baseline != null && snapshot !== baseline) throw new Error('不同起始位置的章節範圍不一致，已拒絕下載');
          baseline = snapshot;
        }
        debugLog('VERIFY_MATRIX_OK', `${seeds.length} 種起始位置的章節範圍完全一致`);
        appendLog(`定位驗證通過：${seeds.length} 種起始位置的章節範圍一致`, 'bk-ok');
      });
    });

    document.getElementById('bk-dl-selected').addEventListener('click', () => {
      const btn = document.getElementById('bk-dl-selected');
      withProgress(btn, () => downloadSelectedToc((done, total, name, page) => {
        setStatus(`偵測頁碼 ${done}/${total}：${String(name).split('/').pop()}`);
      }));
    });

    document.getElementById('bk-chapter-btn').addEventListener('click', () => {
      const rows = document.querySelectorAll('#bk-tbody tr');
      const chapters = Array.from(rows).map((tr, i) => ({
        name: tr.querySelector('.bk-name').value.trim() || `chapter${i + 1}`,
        start: parseInt(tr.querySelector('.bk-start').value, 10),
        end: parseInt(tr.querySelector('.bk-end').value, 10),
      })).filter(ch => !isNaN(ch.start) && !isNaN(ch.end) && ch.end >= ch.start);
      const btn = document.getElementById('bk-chapter-btn');
      withProgress(btn, () => downloadChapters(chapters));
    });
  }

  function boot() {
    if (new URLSearchParams(window.location.search).get('readlist')) return;
    initUI();
    scanAll();
    if (window.location.hostname.includes('viewer-ebook')) {
      fetchBookMeta();
    }
  }

  if (document.body) boot();
  else document.addEventListener('DOMContentLoaded', boot);
})();
