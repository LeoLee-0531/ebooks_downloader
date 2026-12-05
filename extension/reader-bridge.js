// 此檔由 scripts/build.cjs 從 src/ 產生，請勿直接修改：請修改 src/ 後執行 npm run build。
// Runs in the reader's MAIN world. Only book navigation and page image URLs are exposed.
function installBooksReaderBridge(pageWindow) {
  'use strict';
  if (pageWindow.top !== pageWindow.self) return;
  // content.js's readerRequest waits READER_TIMEOUT_MS (READER_EXPORT_TIMEOUT_MS for exportSection); every call
  // here answers REPLY_MARGIN_MS sooner. reflow-export.js stops one export after EXPORT_MS.
  const READER_TIMEOUT_MS = 50000, READER_EXPORT_TIMEOUT_MS = 90000, REPLY_MARGIN_MS = 5000;
  const DISPLAY_MS = READER_TIMEOUT_MS - REPLY_MARGIN_MS; // one display and verification, re-displays included
  const EXPORT_SECTION_MS = READER_EXPORT_TIMEOUT_MS - REPLY_MARGIN_MS; // export, with at most one re-verification
  const EXPORT_MS = 35000, ENGINE_MS = 30000; // reflow-export.js's own limit; one rendition.display call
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
  // Text EPUB (extension only): a reflowable section is verified by its content, and can be exported.
  function isReflowable() {
    return info().mode === 'reflowable';
  }
  async function exportSection(index, progress) {
    if (info().mode !== 'reflowable') throw new Error('此書不是重新排版 EPUB');
    const { book, rendition } = model();
    const section = book.spine.get(index);
    if (!section || !info().sections.includes(index)) throw new Error('內容章節索引無效');
    // A resize during the export replaces the section document: re-verify once, never export a stale
    // document. Each attempt leaves EXPORT_MS for the export after its display.
    const end = Date.now() + EXPORT_SECTION_MS;
    for (let attempt = 0; ; attempt++) {
      await display(section.href, index, undefined, Math.min(Date.now() + DISPLAY_MS, end - EXPORT_MS), progress);
      if (typeof pageWindow.booksExportReflowDocument !== 'function') throw new Error('文字 EPUB 匯出模組未載入，請更新套件');
      const doc = documentFor(rendition, index), watch = watchResize();
      let exported, failure;
      try { exported = await pageWindow.booksExportReflowDocument(doc, progress); } catch (error) { failure = error; } finally { watch.stop(); }
      if (!watch.count && documentFor(rendition, index) === doc) {
        if (failure) throw failure;
        return { section: index, ...exported };
      }
      if (attempt || end - Date.now() < DISPLAY_MS) {
        navigationFailed = true;
        throw new Error(`閱讀器在匯出文字時重新排版（section ${index}），已停止以免匯出不完整的內容`);
      }
      progress(`閱讀器在匯出時重新排版，重新核對 section ${index}`);
    }
  }
  pageWindow.addEventListener('message', event => {
    const msg = event.data;
    if (event.source !== pageWindow || event.origin !== pageWindow.location.origin ||
        msg?.source !== 'BOOKS_DOWNLOADER_READER_REQUEST' || typeof msg.id !== 'string') return;
    request(msg.operation, msg.index, detail => pageWindow.postMessage({
      source: 'BOOKS_DOWNLOADER_READER_PROGRESS', id: msg.id, detail,
    }, pageWindow.location.origin)).then(result => reply({ ok: true, result }), error => reply({ ok: false, error: error.message }));
    function reply(result) {
      pageWindow.postMessage({ source: 'BOOKS_DOWNLOADER_READER_RESPONSE', id: msg.id, ...result }, pageWindow.location.origin);
    }
  });
}
installBooksReaderBridge(window);
