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
// 此檔由 scripts/build.cjs 從 src/ 產生，請勿直接修改：請修改 src/ 後執行 npm run build。

(function () {
  'use strict';

  // 閱讀器的書頁 iframe 與閱讀器同源，頂層即可讀取其中的圖片；腳本只在頂層執行。
  if (window.top !== window.self) return;

  // pdf-lib（@require）未載入時在此停止，不顯示面板；下載時經 PDFLib.PDFDocument 使用同一物件。
  const { PDFDocument } = PDFLib;
  const VERSION = '1.3.0'; // the @version above, filled in by scripts/build.cjs
  const XLINK = 'http://www.w3.org/1999/xlink';
  const IMG_RE = /https?:\/\/streaming-ebook\.books\.com\.tw\/[^\s"'<>]+\/(?:i-(\d+)|cover)\.jpg[^\s"'<>]*/;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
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

  // ---------- 圖片收集（備援） ----------
  const captured = new Map(); // pageNum → url
  // 圖片檔名不含頁碼的書由閱讀器依 spine 順序編頁（第 1 頁＝section 0），網址只取自閱讀器核對結果。
  let spineNumbering = false;
  const READER_IMG_RE = /^https:\/\/streaming-ebook\.books\.com\.tw\/[^\s"'<>?#]+\.(?:jpe?g|png)(?:[?#][^\s"'<>]*)?$/i;

  // ---------- API 偵測快取 ----------
  let apiLink = null;
  let apiToken = null;
  let apiBookTitle = null;
  let resolvedTemplate = null;

  // 目錄樹狀態
  let tocNodes = [];
  const tocCollapsed = new Set();
  const tocSelected = new Set();

  // ---------- 圖片與 API 請求（腳本：GM_xmlhttpRequest，比照擴充套件背景程式的白名單）----------
  function fetchImage(url) {
    // 比照擴充套件背景程式：只請求 https 書頁圖片主機。
    if (parseUrl(url)?.origin !== IMAGE_ORIGIN) {
      return Promise.reject(Object.assign(new Error('圖片網址不在允許範圍'), { status: 0 }));
    }
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET', url, responseType: 'arraybuffer',
        timeout: IMAGE_REQUEST_MS,
        onload: (r) => r.status === 200 ? resolve(r.response) : reject(Object.assign(new Error(`HTTP ${r.status}`), { status: r.status })),
        onerror: () => reject(new Error('網路錯誤')),
        ontimeout: () => reject(new Error('圖片請求逾時')),
      });
    });
  }

  // ---------- API 自動偵測 ----------
  function gmGet(url) {
    const target = parseUrl(url);
    if (target?.origin !== API_ORIGIN || !API_PATHS.has(target.pathname)) return Promise.reject(new Error('request failed'));
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET', url,
        headers: { 'Accept': 'application/json' },
        timeout: 15000,
        onload: r => {
          try { resolve(JSON.parse(r.responseText)); }
          catch (e) { reject(e); }
        },
        onerror: () => reject(new Error('request failed')),
        ontimeout: () => reject(new Error('request failed')),
      });
    });
  }

  // 下載連結會組成圖片網址：只接受 https 書頁圖片主機。
  function acceptDownloadLink(link) {
    if (parseUrl(link)?.origin === IMAGE_ORIGIN) return true;
    debugLog('API_LINK_REJECTED', '下載連結不在允許的圖片主機，已忽略');
    return false;
  }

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
  function boundedRequest(promise, timeoutMs = IMAGE_WAIT_MS) {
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
    debugLog('READY', `版本 ${VERSION}`);
  }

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

  // Reader navigation over the page's own reader objects (reached through unsafeWindow): the same code as
  // extension/reader-bridge.js, except that this script calls it directly instead of through postMessage.
  // Returns a function (operation, index) → Promise that runs one request at a time.
  function installBooksReaderBridge(pageWindow) {
    'use strict';
    if (pageWindow.top !== pageWindow.self) return null;
    // The whole call ends BRIDGE_MARGIN_MS before readerRequest gives up; ENGINE_MS bounds one rendition.display call.
    const DISPLAY_MS = READER_TIMEOUT_MS - BRIDGE_MARGIN_MS, ENGINE_MS = 30000;
    // Reader navigation over the page's own reader objects, shared by extension/reader-bridge.js (MAIN world, reached
    // through postMessage) and the userscript (called directly). Included inside installBooksReaderBridge(pageWindow),
    // which declares DISPLAY_MS and ENGINE_MS and provides isReflowable() and exportSection(index, progress).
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
    function info() {
      const { book, rendition } = model();
      const layout = book.package?.metadata?.layout || book.packaging?.metadata?.layout || rendition.settings?.layout;
      const bookId = new URLSearchParams(pageWindow.location.search || '').get('book_uni_id') || '';
      const reflowable = layout === 'reflowable' || (layout !== 'pre-paginated' && /_reflowable(?:_|$)/.test(bookId));
      const sections = book.spine.spineItems?.filter(section => section.linear !== false && section.linear !== 'no').map(section => section.index);
      return { mode: reflowable ? 'reflowable' : 'fixed', sections: sections || [] };
    }
    function documentFor(rendition, section) {
      const collection = rendition.views();
      const views = Array.isArray(collection) ? collection : collection?.all?.();
      const view = views?.find(view => view.index === section);
      return view?.contents?.document || view?.document;
    }
    // `i-N.jpg` / `cover.jpg` books keep the file-name page (cover = 0). A fixed-layout book whose section
    // images carry no page number is numbered by spine order instead: section S = page S + 1. The choice is
    // made once per book, at the first verified section showing a non-cover image, and never changes.
    let spineNumbering = null;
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
          if (m) list.push({ page: m[1] == null ? 0 : Number(m[1]), url, numbered: m[1] != null });
          else if (/^https:\/\/streaming-ebook\.books\.com\.tw\/[^\s"'<>?#]+\.(?:jpe?g|png)(?:[?#]|$)/i.test(url)) list.push({ page: null, url });
        }
      }
      return list;
    }
    function pageImages(found, section, reflowable) {
      if (!reflowable && spineNumbering == null) {
        if (found.some(item => item.numbered)) spineNumbering = false;
        else if (found.some(item => item.page == null)) spineNumbering = true;
      }
      if (reflowable || !spineNumbering) return found.filter(item => item.page != null).map(({ page, url }) => ({ page, url }));
      const urls = [...new Set(found.map(item => item.url))];
      if (urls.length > 1) throw new Error(`section ${section} 有 ${urls.length} 張書頁圖片，無法依章節順序編頁`);
      return urls.map(url => ({ page: section + 1, url }));
    }
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    // A real viewport resize (e.g. Chrome's debugging infobar appearing or leaving) makes the reader
    // re-lay out at its previous location, dropping a display still in progress. Watched only while needed.
    function watchResize() {
      const watch = { count: 0, stop: () => pageWindow.removeEventListener('resize', onResize) };
      function onResize() { watch.count++; }
      pageWindow.addEventListener('resize', onResize);
      return watch;
    }
    // Resize events come in ~120 ms bursts and the reader then re-renders by itself for up to ~2.5 s:
    // wait for 0.5 s without resizes and a rendered view, or 3 s without resizes, at most ~4 s.
    async function settle(rendition, watch, deadline) {
      for (let quiet = 0, n = 0; n < 40 && quiet < 30 && Date.now() < deadline; n++) {
        const count = watch.count;
        await sleep(100);
        quiet = watch.count === count ? quiet + 1 : 0;
        const collection = rendition.views();
        const views = Array.isArray(collection) ? collection : collection?.all?.();
        if (quiet >= 5 && rendition.currentLocation() && views?.length) return;
      }
    }
    // The whole call ends by `deadline`; the target is re-displayed at most twice.
    async function display(target, section, expectedPage, deadline = Date.now() + DISPLAY_MS, progress) {
      if (navigationFailed) throw new Error('前次閱讀器定位未完成，請重新整理後再試');
      const { rendition } = model();
      const watch = watchResize();
      let timer;
      async function locate() {
        try {
          await Promise.race([
            Promise.resolve(rendition.display(target)),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('閱讀器引擎定位逾時')), Math.min(ENGINE_MS, deadline - Date.now())); }),
          ]);
        } finally { clearTimeout(timer); }
      }
      // Accept only the requested spine section, never a stable old page or a neighbouring spread.
      function verified(reflowable) {
        const location = rendition.currentLocation();
        const atTarget = location?.start?.index === section || location?.end?.index === section;
        const list = atTarget ? pageImages(images(rendition, section), section, reflowable) : [];
        const doc = atTarget && reflowable ? documentFor(rendition, section) : null;
        const hasContent = doc?.body && (doc.body.textContent.trim() || doc.body.querySelector('img,svg'));
        if (!(list.length || hasContent) || (expectedPage != null && !list.some(item => item.page === expectedPage))) return null;
        if (!reflowable && spineNumbering) return { section, images: list, numbering: 'spine' };
        for (const item of list) pageSections.set(item.page, section);
        if (list.length === 1) offsets.add(section - list[0].page);
        return { section, images: list };
      }
      // The reader left the target (another section shown, or no view at all) rather than rendering it slowly.
      function elsewhere() {
        const location = rendition.currentLocation();
        const collection = rendition.views();
        const views = Array.isArray(collection) ? collection : collection?.all?.();
        return !views?.length || (location?.start?.index !== section && location?.end?.index !== section);
      }
      try {
        let seen = watch.count, redisplays = 0, t = 0;
        await locate();
        const reflowable = isReflowable();
        while (t++ < 150 && Date.now() < deadline) {
          const result = verified(reflowable);
          if (result) return result;
          // The reader normally confirms within ~1.5 s. A real resize, or its delayed re-layout ~2 s later
          // that fires no event, can snap it back to its old section: display the target again (twice at most).
          const resized = watch.count !== seen;
          if (redisplays < 2 && (resized || (t > 35 && elsewhere()))) {
            if (resized) {
              await settle(rendition, watch, deadline);
              seen = watch.count;
              const shown = verified(reflowable); // the reader may have re-rendered the target by itself
              if (shown) return shown;
            }
            redisplays++;
            progress?.(resized ? `視窗尺寸改變，閱讀器重新排版後重新定位 section ${section}（第 ${redisplays} 次）`
              : `閱讀器未停在目標章節，重新定位 section ${section}（第 ${redisplays} 次）`);
            await locate();
            t = 0; // fresh wait budget
          } else await sleep(100);
        }
        throw new Error(`閱讀器目標未核對成功（section ${section}${expectedPage == null ? '' : `，第 ${expectedPage} 頁`}）`);
      } catch (error) {
        navigationFailed = true;
        throw error;
      } finally { clearTimeout(timer); watch.stop(); }
    }
    async function run(operation, index, progress) {
      if (operation === 'toc') return toc();
      if (operation === 'info') {
        // Every download/verify job starts with `info`, queued after any earlier navigation settles.
        navigationFailed = false;
        return info();
      }
      if (operation === 'lastPage') {
        const section = model().book.spine.last();
        if (!section || !Number.isInteger(section.index)) throw new Error('閱讀器無法提供書末章節');
        return display(section.href, section.index, undefined, undefined, progress);
      }
      if (!Number.isInteger(index) || index < 0) throw new Error('定位索引無效');
      if (operation === 'chapter') {
        const item = chapter(index);
        return display(item.target, item.section, undefined, undefined, progress);
      }
      if (operation === 'exportSection') return exportSection(index, progress);
      if (operation === 'page') {
        const { book } = model();
        let sectionIndex = spineNumbering ? index - 1 : pageSections.get(index);
        // Fixed-layout books often have one numbered image per section. Verify every candidate
        // against the requested image number; an offset is never treated as proof of success.
        if (sectionIndex == null && offsets.size === 1 && pageSections.size >= 2) {
          sectionIndex = index + [...offsets][0];
        }
        if (sectionIndex == null) throw new Error(`第 ${index} 頁尚無可核對的 spine 對應`);
        const section = sectionIndex >= 0 && book.spine.get(sectionIndex);
        if (!section) throw new Error(`第 ${index} 頁超出閱讀器章節範圍`);
        return display(section.href, sectionIndex, index, undefined, progress);
      }
      throw new Error('不支援的定位操作');
    }
    // One request at a time, in call order: each starts after the previous one settles.
    function request(operation, index, progress) {
      const result = navigation.then(() => run(operation, index, progress));
      navigation = result.catch(() => {});
      return result;
    }
    // 腳本不支援文字 EPUB：只以書頁圖片核對，`exportSection` 與其他未知操作一樣拒絕。
    function isReflowable() {
      return false;
    }
    function exportSection() {
      throw new Error('不支援的定位操作');
    }
    return request;
  }
  const readerBridge = installBooksReaderBridge(pageWindow);

  // 有 checksum 的網址由閱讀器逐頁授權，不可替換頁碼沿用。
  // 橋接與呼叫端在同一個腳本內，直接呼叫，不經 postMessage（沙箱的 window 與頁面 window 可能不是同一物件）。
  function readerRequest(operation, index) {
    throwIfStopped();
    const label = `${operation}${index == null ? '' : ` ${index}`}`;
    debugLog('READER_REQUEST', label);
    return new Promise((resolve, reject) => {
      const signal = taskController?.signal;
      let settled = false;
      const timer = setTimeout(() => finish(new Error('閱讀器定位介面逾時，請重新整理後再試')), READER_TIMEOUT_MS);
      function finish(error, result) {
        if (settled) return;
        settled = true;
        if (error && error.name !== 'AbortError') error.name = 'ReaderNavigationError';
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        error ? reject(error) : resolve(result);
      }
      function abort() { finish(new DOMException('已停止下載', 'AbortError')); }
      signal?.addEventListener('abort', abort, { once: true });
      if (!readerBridge) { finish(new Error('找不到閱讀器定位介面，請在閱讀器頁面重新整理後再試')); return; }
      Promise.resolve().then(() => readerBridge(operation, index)).then(result => {
        if (settled) return;
        const imagePages = Array.isArray(result?.images) ? result.images.map(item => item.page).join(',') : '-';
        debugLog('READER_CONFIRMED', `${label}，section ${result?.section ?? '-'}，圖片頁 ${imagePages}`);
        finish(null, result);
      }, error => finish(new Error(error?.message || '閱讀器定位失敗')));
    });
  }

  function hasPageSignatures() {
    return spineNumbering || [...captured.values()].some(url => new URL(url).searchParams.has('checksum'));
  }
  function addReaderImages(result) {
    if (result.numbering === 'spine' && !spineNumbering) {
      spineNumbering = true;
      captured.clear(); resolvedTemplate = null;
      debugLog('PAGE_NUMBERING', '圖片檔名不含頁碼，改依閱讀器章節順序編頁（第 1 頁＝section 0）');
    }
    for (const item of result.images || []) {
      if (!spineNumbering) addUrl(item.url);
      else if (Number.isInteger(item.page) && READER_IMG_RE.test(item.url)) captured.set(item.page, item.url);
    }
  }
  async function captureReaderPage(page, refresh = false) {
    scanAll();
    if (!refresh && captured.has(page)) return captured.get(page);
    if (refresh) captured.delete(page);
    const result = await readerRequest('page', page);
    addReaderImages(result);
    if (!result.images.some(item => item.page === page) || !captured.has(page)) {
      throw new Error(`閱讀器未確認第 ${page} 頁，已拒絕下載`);
    }
    return captured.get(page);
  }

  async function fetchPageImage(page, refresh = false) {
    const signed = hasPageSignatures();
    // 重試時重新向閱讀器取得此頁網址，避免沿用已失效的逐頁簽章。
    if (signed) await captureReaderPage(page, refresh);
    const urls = [captured.get(page)];
    if (!signed && resolvedTemplate) urls.push(getPageUrl(resolvedTemplate, page));
    if (!signed) urls.push(...templateCandidates().map(tmpl => getPageUrl(tmpl, page)));
    const pageStarted = Date.now();
    let attempt = 0;
    let lastError = new Error('尚未取得圖片網址');
    let notFound = 0;
    const candidates = [...new Set(urls.filter(Boolean))];
    for (const url of candidates) {
      throwIfStopped();
      if (Date.now() - pageStarted >= PAGE_BUDGET_MS) throw new Error(`單頁嘗試超過 ${PAGE_BUDGET_MS / 1000} 秒，請匯出診斷紀錄`);
      const started = Date.now();
      const label = `第 ${page} 頁，候選 ${++attempt}/${candidates.length}`;
      setStatus(`請求中：${label}`);
      debugLog('REQUEST', `${label}，${new URL(url).pathname.split('/').pop()}`);
      const heartbeat = setInterval(() => debugLog('WAIT', `${label}，已等待 ${Date.now() - started} ms`), 5000);
      try {
        const bytes = await boundedRequest(fetchImage(url), Math.min(IMAGE_WAIT_MS, PAGE_BUDGET_MS - (Date.now() - pageStarted)));
        debugLog('RESPONSE', `${label}，${Date.now() - started} ms，${bytes.byteLength} bytes`);
        const format = imageFormat(bytes);
        debugLog('FORMAT', `${label}，${format}`);
        // 只有含頁碼的網址可當範本；封面網址套用到其他頁仍會取得封面。
        if (/\/i-\d+\.jpg/.test(url)) resolvedTemplate = buildTemplate(url);
        return bytes;
      } catch (e) {
        debugLog('REQUEST_FAILED', `${label}，${Date.now() - started} ms，${e.message}`);
        if (e.name === 'AbortError' || e.name === 'ReaderNavigationError' || e.name === 'PdfStorageError' || /extension context invalidated/i.test(e.message)) throw e;
        if (e.status === 404) notFound++;
        lastError = e;
      } finally { clearInterval(heartbeat); }
    }
    // 每個候選網址都回 HTTP 404 才代表此頁不存在；未指定結尾的下載只以此判斷書末。
    if (candidates.length && notFound === candidates.length) lastError.pageNotFound = true;
    throw lastError;
  }

  async function embedPageImage(pdfDoc, bytes) {
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    return imageFormat(data) === 'png' ? pdfDoc.embedPng(data) : pdfDoc.embedJpg(data);
  }

  // ---------- 圖片收集邏輯 ----------
  function addUrl(url) {
    if (!url || typeof url !== 'string' || spineNumbering) return;
    const m = url.match(IMG_RE);
    if (!m) return;
    const page = m[1] == null ? 0 : parseInt(m[1], 10);
    captured.set(page, m[0]);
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

  // 書頁圖片在閱讀器同源的 iframe 內：scanDoc 逐層讀取；頂層的 performance 紀錄補充其他已載入的網址。
  // 不改寫頁面的 fetch／XMLHttpRequest。pageWindow 由平台提供（擴充套件：window；腳本：unsafeWindow）。
  function scanAll() {
    scanDoc(document);
    try { pageWindow.performance.getEntriesByType('resource').forEach(e => addUrl(e.name)); } catch (_) {}
  }

  new MutationObserver(scanAll).observe(document.documentElement || document, {
    childList: true, subtree: true,
    attributes: true, attributeFilter: ['src', 'href', 'xlink:href'],
  });
  setInterval(scanAll, 1000);

  // ---------- 存檔（腳本：GM_download，未確認時退回瀏覽器下載連結）----------
  // 等 GM_download 回報結果才算存檔完成；blob URL 在結束後才撤銷。
  // 回傳 'saved'（Tampermonkey 回報完成）或 'unconfirmed'（改用 <a download>，無法得知是否存檔成功）；
  // 使用者按停止時以 AbortError 拒絕。
  // GM_download 的 name 支援子目錄（可建資料夾）；<a download> 會把 / 濾掉，所以退回時以底線取代。
  // Tampermonkey 第一次 GM_download 會另開「Browser API Downloads」授權分頁，使用者回應前不會有任何回呼：
  // 等 PDF_SAVE_HINT_MS 仍無回應就提示一次（每個工作一次）；等到 PDF_SAVE_TIMEOUT_MS 就嘗試取消原本的下載並改用
  // <a download>，同一工作其餘的檔案也直接改用下載連結，不再各等一次。
  const PDF_SAVE_HINT_MS = 8000;
  const PDF_SAVE_TIMEOUT_MS = 120000;
  let saveHintShown = false;
  let gmDownloadStalled = false;
  function resetSaveState() { saveHintShown = false; gmDownloadStalled = false; }
  function downloadPdf(bytes, filename, shortName) {
    setStatus(`儲存 PDF：${shortName}`);
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
    const flat = filename.replace(/\//g, '_');
    const shown = filename.split('/').pop().replace(/\.pdf$/i, '');
    if (typeof GM_download !== 'function') {
      fallbackAnchor(url, flat, 'GM_download 不可用');
      return Promise.resolve('unconfirmed');
    }
    if (gmDownloadStalled) {
      fallbackAnchor(url, flat, '本次工作先前的 GM_download 未回應');
      return Promise.resolve('unconfirmed');
    }
    const signal = taskController?.signal;
    return new Promise((resolve, reject) => {
      let outcome = '';   // 結束後為 saved、fallback 或 stopped
      let handle = null;
      const started = Date.now();
      const hintTimer = setTimeout(showHint, PDF_SAVE_HINT_MS);
      const timer = setTimeout(giveUp, PDF_SAVE_TIMEOUT_MS);
      signal?.addEventListener('abort', stop, { once: true });
      function settle(next) {
        if (outcome) return false;
        outcome = next;
        clearTimeout(hintTimer);
        clearTimeout(timer);
        signal?.removeEventListener('abort', stop);
        return true;
      }
      function cancelGmDownload() {
        try {
          if (typeof handle?.abort === 'function') { handle.abort(); debugLog('PDF_DOWNLOAD_ABORT', '已要求 Tampermonkey 取消原本的下載'); }
          else debugLog('PDF_DOWNLOAD_ABORT', 'GM_download 未提供 abort()');
        } catch (error) { debugLog('PDF_DOWNLOAD_ABORT', `取消失敗：${error.message}`); }
      }
      // 已改用下載連結或已停止之後才到的回呼：不改變結果，只說明可能多出的檔案。
      function late(event) {
        debugLog('PDF_DOWNLOAD_LATE', `${event}，結果已是 ${outcome}`);
        if (event !== 'onload') return;
        if (outcome === 'fallback') appendLog(`${shown}：Tampermonkey 在改用瀏覽器下載連結之後才完成原本的下載，下載資料夾可能有兩份相同的 PDF，請刪除多的一份`, 'bk-err');
        else if (outcome === 'stopped') appendLog(`${shown}：已停止，但 Tampermonkey 仍完成了下載，請到下載資料夾自行刪除`, 'bk-err');
      }
      function showHint() {
        if (outcome) return;
        debugLog('PDF_DOWNLOAD_WAITING', `${PDF_SAVE_HINT_MS} ms 內沒有任何回呼`);
        if (saveHintShown) return;
        saveHintShown = true;
        appendLog(`Tampermonkey 尚未回應存檔要求：它可能開了一個「Browser API Downloads」授權分頁，請切過去按 Ok；按下後下載會繼續。若 ${PDF_SAVE_TIMEOUT_MS / 1000} 秒內仍無回應，會改用瀏覽器下載連結。`);
        setStatus('等待授權：請到 Tampermonkey 的「Browser API Downloads」分頁按 Ok');
      }
      function giveUp() {
        if (!settle('fallback')) return;
        gmDownloadStalled = true;
        cancelGmDownload();
        fallbackAnchor(url, flat, `Tampermonkey ${PDF_SAVE_TIMEOUT_MS / 1000} 秒內未回報結果（可能仍在等待授權），已嘗試取消原本的下載`);
        resolve('unconfirmed');
      }
      // 停止：取消原本的下載並立即撤銷 blob（使用者不要這個檔案）。若 Tampermonkey 尚未讀取 blob，
      // 稍後才授權也存不出檔案；若它仍完成下載，late() 會提示使用者自行刪除。
      function stop() {
        if (!settle('stopped')) return;
        cancelGmDownload();
        URL.revokeObjectURL(url);
        debugLog('PDF_DOWNLOAD_STOPPED', '使用者停止，未存檔');
        reject(new DOMException('已停止下載', 'AbortError'));
      }
      function fallback(event, reason) {
        if (!settle('fallback')) return late(event);
        fallbackAnchor(url, flat, reason);
        resolve('unconfirmed');
      }
      if (signal?.aborted) { stop(); return; }
      try {
        handle = GM_download({
          url, name: filename, saveAs: false,
          onload: () => {
            if (!settle('saved')) return late('onload');
            URL.revokeObjectURL(url);
            debugLog('PDF_DOWNLOAD_COMPLETE', `${Date.now() - started} ms`);
            resolve('saved');
          },
          onerror: (detail) => fallback('onerror', `GM_download 失敗：${detail?.error || '未知原因'}`),
          ontimeout: () => fallback('ontimeout', 'Tampermonkey 回報下載逾時'),
        });
      } catch (error) {
        fallback('throw', `GM_download 無法啟動：${error.message}`);
      }
    });
  }

  // 瀏覽器下載連結不回報結果：blob URL 保留一段時間讓下載開始後才撤銷。
  function fallbackAnchor(url, filename, reason) {
    debugLog('PDF_DOWNLOAD_FALLBACK', `${reason}，改用瀏覽器下載連結，無法確認是否存檔成功`);
    const a = document.createElement('a');
    a.href = url; a.download = filename; a.style.display = 'none';
    (document.body || document.documentElement).appendChild(a);
    a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  // 存檔結果的用語（downloadChapters）；downloadPdf 回傳 'unconfirmed' 時另有說明。
  const PDF_SAVED_TEXT = '已儲存 PDF', PDF_FAILED_TEXT = 'PDF 產生或儲存失敗';

  // ---------- 目錄偵測 ----------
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

  function liIndent(li) {
    const span = li.querySelector('span');
    if (!span) return 0;
    const m = (span.getAttribute('style') || '').match(/padding-left:\s*([\d.]+)/);
    if (m) return parseFloat(m[1]);
    const cs = parseFloat((span.ownerDocument.defaultView || window).getComputedStyle(span).paddingLeft);
    return Number.isFinite(cs) ? cs : 0;
  }

  // 單一路徑元件：移除路徑與控制字元、前後的點與空白，截斷時不拆開代理對，並避開 Windows 保留名稱。
  // ~、Cc（含 C1）、Cf（零寬字元、軟連字號、方向控制、BOM 等）與非字元碼位也移除：依 Chromium
  // IsFilenameLegal 的原始碼記憶推論 chrome.downloads 會以 "Invalid filename" 拒絕，未在瀏覽器實測。
  function sanitizeName(s) {
    const name = Array.from(String(s || '').replace(/\s+/g, ' ').replace(/[\\/:*?"<>|~\p{Cc}\p{Cf}\p{Noncharacter_Code_Point}]/gu, '').trim())
      .slice(0, 80).join('').replace(/^[.\s]+|[.\s]+$/g, '');
    if (!name) return 'chapter';
    return /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(name) ? `_${name}` : name;
  }

  function loadTocTree() {
    const ul = findChapterListUl();
    if (!ul) throw new Error('找不到閱讀器目錄，書本可能尚未載入完成');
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

  async function detectPagesForIndices(indices, onProgress) {
    const targets = await readerRequest('toc');
    if (targets.length !== tocNodes.length || targets.some((target, i) => target.index !== i)) {
      throw new Error('閱讀器目錄與下載選單不一致，請重新載入章節選單');
    }
    // 先核對書末：也藉此在定位章節前確定此書的頁碼規則。
    const lastPage = await readerLastPage();
    const map = new Map();
    for (let k = 0; k < indices.length; k++) {
      const i = indices[k];
      throwIfStopped();
      debugLog('TOC_TARGET', `目錄項目 ${i + 1}，section ${targets[i].section}`);
      const result = await readerRequest('chapter', i);
      if (result.section !== targets[i].section || !result.images?.length) {
        throw new Error(`目錄項目 ${i + 1} 的目標與實際書頁不一致`);
      }
      addReaderImages(result);
      const pg = Math.min(...result.images.map(item => item.page));
      debugLog('TOC_RESULT', `目錄項目 ${i + 1}，起始頁 ${pg}，已核對 section ${result.section}`);
      map.set(i, pg);
      if (onProgress) onProgress(k + 1, indices.length, tocNodes[i].name, pg);
    }
    map.set(tocNodes.length, lastPage);
    return map;
  }

  async function readerLastPage() {
    const last = await readerRequest('lastPage');
    addReaderImages(last);
    const lastPage = Math.max(...last.images.map(item => item.page));
    if (!Number.isFinite(lastPage)) throw new Error('無法確認書末頁碼');
    debugLog('BOOK_END', `書末第 ${lastPage} 頁，已核對 section ${last.section}`);
    return lastPage;
  }

  // 閱讀器 `page` 定位只接受已核對的 spine 對應；比照章節偵測，先核對書末與第一個目錄目標。
  // 依 spine 順序編頁的書不需要額外的對應。
  async function seedReaderPages(lastPage) {
    if (lastPage == null) lastPage = await readerLastPage();
    const targets = spineNumbering ? [] : await readerRequest('toc');
    if (targets.length) {
      const first = await readerRequest('chapter', targets[0].index);
      if (first.section !== targets[0].section) throw new Error('目錄項目 1 的目標與實際書頁不一致');
      addReaderImages(first);
    }
    return lastPage;
  }

  // ---------- 下載工作：整本、手動頁碼、目錄章節 ----------
  // 每個工作都先送 `info`：閱讀器端藉此清除前一次的定位失敗狀態。文字 EPUB（reflowable）交給各平台的
  // downloadReflowBook／downloadReflowToc／REFLOW_MANUAL_UNSUPPORTED（擴充套件支援，腳本拒絕）。
  async function downloadWholeBook(title, endVal) {
    const info = await readerRequest('info');
    if (info.mode === 'reflowable') return downloadReflowBook(title, endVal, info);
    let end = endVal ? parseInt(endVal, 10) : NaN;
    let lastPage;
    if (!hasPageSignatures() && (isNaN(end) || !templateCandidates().length)) {
      // 無簽章網址不需閱讀器定位；書末無法核對時退回自動偵測結尾。檔名不含頁碼的書也在此辨識。
      try { lastPage = await readerLastPage(); }
      catch (error) {
        if (error.name === 'AbortError') throw error;
        debugLog('BOOK_END_UNKNOWN', `${error.message}，改為自動偵測結尾`);
      }
    }
    if (hasPageSignatures()) {
      lastPage = await seedReaderPages(lastPage);
      if (isNaN(end)) end = lastPage;
      else if (end > lastPage) throw new Error(`結束頁超過書末（第 ${lastPage} 頁）`);
    } else if (isNaN(end) && lastPage != null) end = lastPage;
    return downloadChapters([{ name: title, start: 1, end }], title, '');
  }

  async function downloadManualChapters(chapters, skippedNote = '') {
    try {
      if ((await readerRequest('info')).mode === 'reflowable') throw new Error(REFLOW_MANUAL_UNSUPPORTED);
      if (chapters.length && (hasPageSignatures() || !templateCandidates().length)) await seedReaderPages();
      // 手動輸入的名稱是單一檔名，/ 不代表資料夾。
      return await downloadChapters(chapters.map(ch => ({ ...ch, name: sanitizeName(ch.name) })));
    } finally {
      // 略過的列在工作結束時再列出。
      if (skippedNote) appendLog(skippedNote, 'bk-err');
    }
  }

  // 手動頁碼列：完全空白的列忽略；缺頁碼或範圍顛倒的列標示錯誤並略過，其餘照常下載。
  function classifyManualRows(rows) {
    const chapters = [], invalid = [];
    rows.forEach(({ name, start, end }, i) => {
      if (!name && !start && !end) return;
      const s = parseInt(start, 10), e = parseInt(end, 10);
      const [reason, fields] = isNaN(s) && isNaN(e) ? ['請填起始與結束頁', ['start', 'end']]
        : isNaN(e) ? ['請填結束頁', ['end']] : isNaN(s) ? ['請填起始頁', ['start']]
        : e < s ? ['結束頁不可小於起始頁', ['start', 'end']] : ['', []];
      if (reason) invalid.push({ index: i, reason, fields });
      else chapters.push({ name: name || `chapter${i + 1}`, start: s, end: e });
    });
    return { chapters, invalid };
  }

  // ready 為 false 時沒有可下載的列：顯示原因，不啟動下載工作。
  function planManualRows(rows) {
    const { chapters, invalid } = classifyManualRows(rows);
    const note = invalid.length
      ? `已略過 ${invalid.length} 列：${invalid.map(row => `第 ${row.index + 1} 列（${row.reason}）`).join('、')}` : '';
    if (chapters.length) return { ready: true, chapters, invalid, note };
    const log = document.getElementById('bk-log');
    if (log && !taskController) log.innerHTML = '';
    appendLog(note ? `沒有可下載的章節，${note}` : '請填寫至少一個章節的起始與結束頁。', 'bk-err');
    return { ready: false, chapters, invalid, note };
  }

  async function downloadSelectedToc(onProgress, verifyOnly = false) {
    const sel = [...tocSelected].sort((a, b) => a - b);
    if (sel.length === 0) throw new Error('尚未勾選任何章節');
    const readerInfo = await readerRequest('info');
    if (readerInfo.mode === 'reflowable') return downloadReflowToc(sel, readerInfo, onProgress, verifyOnly);
    const need = new Set();
    sel.forEach(i => { need.add(i); const e = subtreeEnd(i); if (e < tocNodes.length) need.add(e); });
    const pages = await detectPagesForIndices([...need].sort((a, b) => a - b), onProgress);

    const chapters = sel.map(i => {
      const e = subtreeEnd(i);
      const start = pages.get(i);
      // 下一個目錄項目與本項同頁起始時，本項只含該頁；順序顛倒（下一項更早）仍視為錯誤。
      const next = pages.get(e);
      const endPage = e < tocNodes.length ? (next === start ? start : next - 1) : pages.get(tocNodes.length);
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

  // ---------- 文字 EPUB：腳本不支援（列印分頁需要擴充套件才有的 debugger 權限）----------
  const REFLOW_UNSUPPORTED = '腳本不支援文字 EPUB（重新排版書），請改用 Chrome 擴充套件';
  const REFLOW_MANUAL_UNSUPPORTED = REFLOW_UNSUPPORTED;
  // 每個工作都先送 `info`：讓閱讀器端清除前一次的定位失敗狀態，並拒絕腳本不支援的文字 EPUB。
  function requireSupportedBook(info) {
    if (info.mode === 'reflowable') throw new Error(REFLOW_UNSUPPORTED);
    return info;
  }
  function downloadReflowBook() {
    throw new Error(REFLOW_UNSUPPORTED);
  }
  function downloadReflowToc() {
    throw new Error(REFLOW_UNSUPPORTED);
  }

  async function fetchBookMeta() {
    const params = new URLSearchParams(window.location.search);
    const bookId = params.get('book_uni_id');
    if (!bookId) return;

    try {
      const data = await gmGet(
        `https://appapi-ebook.books.com.tw/V1.7/CMSAPIApp/BookInfo?book_uni_id=${encodeURIComponent(JSON.stringify([bookId]))}`
      );
      const info = data?.records?.[0]?.item_info;
      if (info?.c_title) { apiBookTitle = info.c_title; setUI('bk-whole-title', info.c_title); }
    } catch (_) {}

    try {
      const data = await gmGet(
        `https://appapi-ebook.books.com.tw/V1.7/CMSAPIApp/BookDownLoadURL?book_uni_id=${encodeURIComponent(bookId)}&t=${Date.now()}`
      );
      if (data.download_link && data.download_token && acceptDownloadLink(data.download_link)) {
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

  // ---------- 圖示 ----------
  function icon(name, size = 20) {
    const paths = {
      book: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>',
      close: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
      check: '<path d="M20 6 9 17l-5-5"/>',
      download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/>',
      chevronRight: '<path d="m9 18 6-6-6-6"/>',
      chevronDown: '<path d="m6 9 6 6 6-6"/>',
      plus: '<path d="M12 5v14"/><path d="M5 12h14"/>',
    };
    return `<svg class="bk-ic" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] || ''}</svg>`;
  }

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
    if (ratio == null) {
      if (wrap) wrap.classList.add('bk-indet');
      bar.style.width = '40%';
    } else {
      if (wrap) wrap.classList.remove('bk-indet');
      bar.style.width = `${Math.round(ratio * 100)}%`;
    }
  }

  async function withProgress(btn, fn) {
    if (taskController) { appendLog('下載進行中，請先停止目前工作。', 'bk-err'); return; }
    taskController = new AbortController();
    diagnosticLines.length = 0;
    // 每個工作都從空白紀錄開始，失敗時只顯示本次工作的訊息。
    const log = document.getElementById('bk-log');
    if (log) log.innerHTML = '';
    debugLog('START', `版本 ${VERSION}`);
    resetSaveState();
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
    const hasFixedEnd = chapters.every(c => !isNaN(c.end));
    const totalPages = hasFixedEnd ? chapters.reduce((s, c) => s + (c.end - c.start + 1), 0) : 0;
    const MAX_MISS = 2;
    let done = 0;
    let okCount = 0;
    let unconfirmed = 0; // 只有腳本的 downloadPdf 會回傳 'unconfirmed'（改用瀏覽器下載連結，無法確認存檔）

    for (let ci = 0; ci < chapters.length; ci++) {
      const ch = chapters[ci];
      const shortName = String(ch.name).split('/').pop();
      throwIfStopped();
      debugLog('CHAPTER', `${ci + 1}/${chapters.length}，範圍 ${ch.start}-${ch.end}`);
      const fixedEnd = !isNaN(ch.end);
      const pdfDoc = await PDFLib.PDFDocument.create();
      let added = 0;
      let consecutiveMiss = 0;
      let firstError = '';
      let missed = 0;
      let unknownEnd = '';
      let page = ch.start;

      while (true) {
        throwIfStopped();
        if (fixedEnd && page > ch.end) break;
        let ok = false;
        try {
          let bytes;
          for (let retry = 0; retry < 3; retry++) {
            try { bytes = await fetchPageImage(page, retry > 0); break; }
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
          if (e.name === 'AbortError' || e.name === 'ReaderNavigationError' || e.name === 'PdfStorageError' || /extension context invalidated/i.test(e.message)) throw e;
          debugLog('PAGE_FAILED', `第 ${page} 頁，${e.message}`);
          missed++;
          if (!firstError) firstError = `第 ${page} 頁：${e.message || '圖片處理失敗'}`;
          if (!fixedEnd) {
            // 只有確定不存在的頁（HTTP 404）可能是書末；5xx、429、逾時、網路錯誤等無法確認書末，停止且不存檔。
            if (!e.pageNotFound) { unknownEnd = `第 ${page} 頁：${e.message || '圖片處理失敗'}`; break; }
            consecutiveMiss++;
            if (consecutiveMiss >= MAX_MISS) break;
            page++;
            continue;
          }
          // 指定結尾的章節缺一頁就不會存檔，不再下載其餘頁面。
          done += ch.end - page + 1;
          break;
        }
        if (ok) consecutiveMiss = 0;
        done++;
        if (hasFixedEnd) setProgress(done / totalPages);
        else setProgress(null);
        setStatus(chapters.length > 1
          ? `下載中 ${ci + 1}/${chapters.length}：${shortName}（${added} 頁）`
          : `下載中：${shortName}（${added} 頁）`);
        page++;
      }

      if (unknownEnd) {
        appendLog(`${shortName}：${unknownEnd}，無法確認書末，未產生 PDF。可能是暫時錯誤，請稍後重試，或填入結束頁後再下載`, 'bk-err');
        continue;
      }
      if (added === 0) {
        appendLog(`${shortName}：無法取得頁面（${firstError || '頁碼範圍無效'}）`, 'bk-err');
        continue;
      }

      // 未指定結尾時，只有最後連續 404 的頁視為書末；之後又成功的缺頁一律拒絕存檔。
      const gaps = fixedEnd ? missed : missed - consecutiveMiss;
      if (gaps) {
        appendLog(`${shortName}：缺少 ${gaps} 頁，未產生不完整 PDF（${firstError}）`, 'bk-err');
        continue;
      }
      try {
        throwIfStopped();
        setStatus(`產生 PDF：${shortName}`);
        debugLog('PDF_SAVE', `${added} 頁`);
        const pdfBytes = await pdfDoc.save();
        throwIfStopped();
        debugLog('PDF_READY', `${pdfBytes.byteLength} bytes`);
        const uiTitle = (document.getElementById('bk-whole-title') || {}).value?.trim() || '';
        const bookTitle = uiTitle || apiBookTitle || '';
        // 目錄章節名稱是刻意以 / 分隔的子資料夾路徑（nodePath），逐段清理；覆寫檔名則是單一元件。
        const path = name => String(name).split('/').map(sanitizeName).join('/');
        const dir = folder === undefined ? (bookTitle ? sanitizeName(bookTitle) + '/' : '') : (folder ? path(folder) + '/' : '');
        const fname = `${dir}${filenameOverride ? sanitizeName(filenameOverride) : path(ch.name)}.pdf`;
        const saved = await downloadPdf(pdfBytes, fname, shortName);
        okCount++;
        if (saved === 'unconfirmed') {
          unconfirmed++;
          appendLog(`${shortName}：已產生 PDF（${added} 頁），但 Tampermonkey 未確認存檔，已改用瀏覽器下載連結；無法確認是否存檔成功，請檢查下載資料夾`);
        } else appendLog(`${shortName}：${PDF_SAVED_TEXT}（${added} 頁）`, 'bk-ok');
      } catch (e) {
        if (e.name === 'AbortError' || e.name === 'ReaderNavigationError' || e.name === 'PdfStorageError' || /extension context invalidated/i.test(e.message)) throw e;
        debugLog('PDF_FAILED', e.message);
        appendLog(`${shortName}：${PDF_FAILED_TEXT}（${e.message}）`, 'bk-err');
      }
    }

    setProgress(1);
    appendLog(`完成：${okCount}/${chapters.length} 個 PDF${unconfirmed ? `（其中 ${unconfirmed} 個無法確認是否存檔成功）` : ''}`);
  }

  function addChapterRow(name = '', start = '', end = '') {
    const tbody = document.getElementById('bk-tbody');
    if (!tbody) return;
    const tr = document.createElement('tr');
    tr.innerHTML =
      `<td><input class="bk-in bk-name" placeholder="章節名"></td>` +
      `<td><input class="bk-in bk-start" type="number" placeholder="1" min="1"></td>` +
      `<td><input class="bk-in bk-end" type="number" placeholder="50" min="1"></td>` +
      `<td><button class="bk-del" title="刪除">${icon('close', 16)}</button></td>`;
    tr.querySelector('.bk-name').value = name;
    tr.querySelector('.bk-start').value = start;
    tr.querySelector('.bk-end').value = end;
    tr.querySelector('.bk-del').addEventListener('click', () => { tr.remove(); updateChapterThead(); });
    tr.addEventListener('input', () => clearManualRow(tr));
    tbody.appendChild(tr);
    updateChapterThead();
  }

  function clearManualRow(tr) {
    tr.querySelector('.bk-row-msg')?.remove();
    tr.querySelectorAll('.bk-in').forEach(input => input.removeAttribute('aria-invalid'));
  }
  function markManualRow(tr, { reason, fields }) {
    clearManualRow(tr);
    const msg = document.createElement('div');
    msg.className = 'bk-err bk-row-msg';
    msg.textContent = reason;
    tr.querySelector('.bk-name').after(msg);
    for (const field of fields) tr.querySelector(`.bk-${field}`).setAttribute('aria-invalid', 'true');
  }

  function updateChapterThead() {
    const thead = document.getElementById('bk-thead');
    const tbody = document.getElementById('bk-tbody');
    if (thead && tbody) thead.style.display = tbody.children.length ? '' : 'none';
  }

  // ---------- 面板外觀與掛載（腳本）----------
  // 浮動按鈕與面板外框；其餘樣式見 src/shared/panel-ui.js。
  const PANEL_FRAME_CSS = `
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
    }`;

  function injectPanelStyle(css) {
    GM_addStyle(css);
  }

  function mountPanelElement(el) {
    document.body.appendChild(el);
  }

  // 腳本不支援文字 EPUB，面板不需依書籍調整（工作開始時才拒絕）。
  function adaptPanelToBook() {}

  // ---------- 面板：樣式、內容、事件與啟動 ----------
  // 平台提供 PANEL_FRAME_CSS（浮動按鈕與面板外框）、injectPanelStyle、mountPanelElement、adaptPanelToBook。
  const PANEL_CSS = `
    #bk-fab, #bk-panel, #bk-panel * { box-sizing:border-box; }${PANEL_FRAME_CSS}
    #bk-panel .bk-ic{display:block;flex:none}
    #bk-panel .bk-head{display:flex;align-items:center;gap:9px;margin-bottom:14px}
    #bk-panel .bk-head-ic{width:30px;height:30px;border-radius:8px;background:#171717;color:#fff;
      display:flex;align-items:center;justify-content:center;flex:none}
    #bk-panel .bk-head h3{margin:0;font-size:17px;font-weight:700;letter-spacing:-.01em;flex:1}
    #bk-panel .bk-close{width:30px;height:30px;border:none;background:transparent;color:#9ca3af;
      border-radius:8px;cursor:pointer;display:flex;align-items:center;justify-content:center;transition:.15s}
    #bk-panel .bk-close:hover{background:#f3f4f6;color:#171717}
    #bk-panel .bk-hint{color:#6b7280;font-size:13.5px;margin:2px 0 12px}
    #bk-panel .bk-switch{position:relative;display:flex;background:#f3f4f6;border-radius:11px;padding:4px;margin-bottom:14px}
    #bk-panel .bk-switch-thumb{position:absolute;top:4px;left:4px;width:calc(50% - 4px);height:calc(100% - 8px);
      background:#fff;border-radius:8px;box-shadow:0 1px 3px rgba(0,0,0,.12);
      transition:transform .22s cubic-bezier(.4,0,.2,1)}
    #bk-panel .bk-switch[data-active="1"] .bk-switch-thumb{transform:translateX(100%)}
    #bk-panel .bk-seg{position:relative;z-index:1;flex:1;border:none;background:transparent;cursor:pointer;
      padding:8px 0;font-size:14px;font-weight:600;color:#6b7280;transition:color .2s;font-family:inherit}
    #bk-panel .bk-seg.active{color:#171717}
    #bk-panel .bk-sec{display:none}#bk-panel .bk-sec.active{display:block}
    #bk-panel .bk-field{margin:12px 0}
    #bk-panel .bk-flabel{font-size:13px;font-weight:600;color:#374151;margin-bottom:5px}
    #bk-panel .bk-finput{width:100%;background:#fff;border:1px solid #e5e5e5;border-radius:10px;
      color:#171717;padding:10px 12px;font-size:15px;font-family:inherit;transition:border .15s, box-shadow .15s}
    #bk-panel .bk-finput::placeholder{color:#9ca3af}
    #bk-panel .bk-finput:focus{outline:none;border-color:#171717;box-shadow:0 0 0 3px rgba(23,23,23,.08)}
    #bk-panel input[type=number].bk-finput, #bk-panel input[type=number].bk-in{-moz-appearance:textfield;appearance:textfield}
    #bk-panel input[type=number].bk-finput::-webkit-outer-spin-button,
    #bk-panel input[type=number].bk-finput::-webkit-inner-spin-button,
    #bk-panel input[type=number].bk-in::-webkit-outer-spin-button,
    #bk-panel input[type=number].bk-in::-webkit-inner-spin-button{-webkit-appearance:none;margin:0}
    #bk-panel table{width:100%;border-collapse:collapse;margin:6px 0 8px}
    #bk-panel th{color:#6b7280;font-size:12px;font-weight:600;padding:4px;text-align:left}
    #bk-panel td{padding:3px 4px}
    #bk-panel .bk-in{width:100%;background:#fff;border:1px solid #e5e5e5;border-radius:8px;
      color:#171717;padding:7px 9px;font-size:14px;font-family:inherit}
    #bk-panel .bk-in:focus{outline:none;border-color:#171717;box-shadow:0 0 0 3px rgba(23,23,23,.07)}
    #bk-panel .bk-in[aria-invalid="true"]{border-color:#dc2626}
    #bk-panel .bk-row-msg{font-size:12px;margin-top:3px}
    #bk-panel .bk-del{background:transparent;color:#9ca3af;border:none;cursor:pointer;padding:5px;
      border-radius:7px;display:flex;align-items:center;justify-content:center;transition:.15s}
    #bk-panel .bk-del:hover{background:#fef2f2;color:#dc2626}
    #bk-panel .bk-btn{border:none;border-radius:11px;padding:10px 16px;font-size:14.5px;font-weight:600;
      cursor:pointer;transition:.15s;font-family:inherit;display:inline-flex;align-items:center;
      justify-content:center;gap:7px}
    #bk-panel .bk-primary{background:#171717;color:#fff;width:100%;padding:13px}
    #bk-panel .bk-primary:hover{background:#000}
    #bk-panel .bk-primary:active{transform:scale(.985)}
    #bk-panel .bk-secondary{background:#fff;color:#171717;border:1px solid #e5e5e5;width:100%}
    #bk-panel .bk-secondary:hover{background:#f9fafb;border-color:#d1d5db}
    #bk-panel .bk-btn:disabled{opacity:.45;cursor:not-allowed}
    #bk-panel #bk-progress{display:none;margin-top:14px}
    #bk-panel .bk-progress-bar{height:6px;background:#f0f0f1;border-radius:99px;overflow:hidden}
    #bk-panel #bk-bar{height:100%;width:0;background:#171717;border-radius:99px;transition:width .25s ease}
    #bk-panel #bk-progress.bk-indet #bk-bar{animation:bk-indet 1.1s ease-in-out infinite}
    @keyframes bk-indet{0%{margin-left:-40%}100%{margin-left:100%}}
    #bk-panel #bk-status{font-size:13px;color:#374151;margin-top:8px;text-align:center;
      white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    #bk-panel #bk-log{margin-top:12px;display:flex;flex-direction:column;gap:3px}
    #bk-panel #bk-log:empty{display:none}
    #bk-panel .bk-line{display:flex;align-items:center;gap:6px;font-size:13px;color:#374151;
      white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    #bk-panel .bk-line span{overflow:hidden;text-overflow:ellipsis}
    #bk-panel .bk-ok{color:#15803d}#bk-panel .bk-err{color:#dc2626}
    #bk-panel .bk-toc-actions{display:flex;align-items:center;gap:6px;margin:12px 0 8px;flex-wrap:wrap}
    #bk-panel .bk-mini{background:#fff;color:#374151;border:1px solid #e5e5e5;border-radius:8px;
      font-size:12.5px;padding:5px 10px;cursor:pointer;font-family:inherit;transition:.15s}
    #bk-panel .bk-mini:hover{background:#f9fafb;border-color:#d1d5db}
    #bk-panel .bk-toc-selinfo{font-size:12.5px;color:#6b7280;margin-left:auto}
    #bk-panel .bk-toc-selinfo b{color:#171717}
    #bk-panel .bk-toc-tree{max-height:260px;overflow-y:auto;background:#fafafa;border:1px solid #e5e5e5;
      border-radius:12px;padding:8px;margin:6px 0 10px}
    #bk-panel .bk-toc-row{display:flex;align-items:center;gap:7px;padding:4px 4px;border-radius:7px;font-size:14px}
    #bk-panel .bk-toc-row:hover{background:#f0f0f1}
    #bk-panel .bk-toc-tgl{width:16px;height:16px;display:flex;align-items:center;justify-content:center;
      color:#9ca3af;flex:none}
    #bk-panel .bk-toc-tgl-on{cursor:pointer;border-radius:5px}
    #bk-panel .bk-toc-tgl-on:hover{background:#e5e7eb;color:#171717}
    #bk-panel .bk-toc-name{cursor:pointer;color:#171717;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1}
    #bk-panel .bk-check{position:relative;display:flex;flex:none;cursor:pointer}
    #bk-panel .bk-check input{position:absolute;opacity:0;width:0;height:0}
    #bk-panel .bk-check-box{width:19px;height:19px;border:1.5px solid #d1d5db;border-radius:6px;background:#fff;
      display:flex;align-items:center;justify-content:center;color:#fff;transition:.15s}
    #bk-panel .bk-check-box .bk-ic{opacity:0;transition:opacity .12s}
    #bk-panel .bk-check input:checked + .bk-check-box{background:#171717;border-color:#171717}
    #bk-panel .bk-check input:checked + .bk-check-box .bk-ic{opacity:1}
    #bk-panel .bk-check input:focus-visible + .bk-check-box{box-shadow:0 0 0 3px rgba(23,23,23,.15)}
    #bk-panel .bk-adv{margin-top:14px;border-top:1px solid #eee;padding-top:10px}
    #bk-panel .bk-adv summary{font-size:13.5px;color:#6b7280;cursor:pointer;user-select:none;list-style:none}
    #bk-panel .bk-adv summary::-webkit-details-marker{display:none}
    #bk-panel .bk-adv summary:hover{color:#171717}
    #bk-panel .bk-adv summary::before{content:"›";display:inline-block;margin-right:6px;transition:transform .2s}
    #bk-panel .bk-adv[open] summary::before{transform:rotate(90deg)}
    #bk-panel ::-webkit-scrollbar, #bk-panel::-webkit-scrollbar{width:9px;height:9px}
    #bk-panel ::-webkit-scrollbar-thumb, #bk-panel::-webkit-scrollbar-thumb{
      background:#d4d4d8;border-radius:99px;border:2px solid transparent;background-clip:content-box}
    #bk-panel ::-webkit-scrollbar-thumb:hover, #bk-panel::-webkit-scrollbar-thumb:hover{background:#a1a1aa;background-clip:content-box}
    #bk-panel ::-webkit-scrollbar-track, #bk-panel::-webkit-scrollbar-track{background:transparent}
    @media (prefers-reduced-motion: reduce){
      #bk-panel *, #bk-fab{transition:none!important;animation:none!important}
    }
  `;

  const PANEL_HTML = `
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
      </div>
      <button class="bk-btn bk-primary" id="bk-whole-btn">${icon('download', 18)}下載整本 PDF</button>
    </div>

    <div class="bk-sec" id="bk-sec-chapter">
      <p class="bk-hint" id="bk-toc-hint">正在讀取閱讀器目錄…若書本載入完成後仍未出現，請重新整理頁面。</p>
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

  let togglePanel = null;

  function initUI() {
    if (document.getElementById('bk-fab')) return;

    injectPanelStyle(PANEL_CSS);

    const fab = document.createElement('button');
    fab.id = 'bk-fab'; fab.title = '電子書下載工具';
    fab.innerHTML = icon('book', 26);
    mountPanelElement(fab);

    const panel = document.createElement('div');
    panel.id = 'bk-panel';
    panel.innerHTML = PANEL_HTML;
    mountPanelElement(panel);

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
    togglePanel = (show) => {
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

    if (apiBookTitle) setUI('bk-whole-title', apiBookTitle);
    adaptPanelToBook();

    initDebugControls();
    document.getElementById('bk-add').addEventListener('click', () => addChapterRow());
    document.querySelector('.bk-adv').addEventListener('toggle', function () {
      if (this.open && !document.getElementById('bk-tbody').children.length) addChapterRow();
    });

    document.getElementById('bk-whole-btn').addEventListener('click', () => {
      const btn = document.getElementById('bk-whole-btn');
      const title = document.getElementById('bk-whole-title').value.trim() || 'ebook';
      const endVal = document.getElementById('bk-whole-end').value.trim();
      withProgress(btn, () => downloadWholeBook(title, endVal));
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
        requireSupportedBook(await readerRequest('info')); // 新工作開始：讓閱讀器端清除前一次的定位失敗狀態
        const seeds = [...new Set([Math.min(2, tocNodes.length - 1), tocNodes.length - 1, 0])];
        let baseline;
        for (let run = 0; run < seeds.length; run++) {
          debugLog('VERIFY_RUN', `${run + 1}/${seeds.length}，從目錄項目 ${seeds[run] + 1} 啟動`);
          await readerRequest('chapter', seeds[run]);
          const chapters = await downloadSelectedToc((done, total, name) => {
            setStatus(`驗證 ${run + 1}/${seeds.length}：${done}/${total} ${String(name).split('/').pop()}`);
          }, true);
          const snapshot = JSON.stringify(chapters);
          if (baseline != null && snapshot !== baseline) throw new Error('不同起始位置的章節範圍不一致，已拒絕下載');
          baseline = snapshot;
        }
        debugLog('VERIFY_MATRIX_OK', `${seeds.length} 種起始位置的章節範圍完全一致`);
        appendLog(`定位驗證通過：${seeds.length} 種起始位置的章節範圍一致`, 'bk-ok');
      });
    });

    document.getElementById('bk-dl-selected').addEventListener('click', () => {
      const btn = document.getElementById('bk-dl-selected');
      withProgress(btn, () => downloadSelectedToc((done, total, name) => {
        setStatus(`偵測頁碼 ${done}/${total}：${String(name).split('/').pop()}`);
      }));
    });

    document.getElementById('bk-chapter-btn').addEventListener('click', () => {
      const rows = Array.from(document.querySelectorAll('#bk-tbody tr'));
      rows.forEach(clearManualRow);
      const plan = planManualRows(rows.map(tr => ({
        name: tr.querySelector('.bk-name').value.trim(),
        start: tr.querySelector('.bk-start').value.trim(),
        end: tr.querySelector('.bk-end').value.trim(),
      })));
      for (const row of plan.invalid) markManualRow(rows[row.index], row);
      if (!plan.ready) return;
      const btn = document.getElementById('bk-chapter-btn');
      withProgress(btn, () => downloadManualChapters(plan.chapters, plan.note));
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
