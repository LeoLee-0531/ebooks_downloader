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
        const doc = atTarget && info().mode === 'reflowable' ? documentFor(rendition, section) : null;
        const hasContent = doc?.body && (doc.body.textContent.trim() || doc.body.querySelector('img,svg'));
        if ((list.length || hasContent) && (expectedPage == null || list.some(item => item.page === expectedPage))) {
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
  async function run(operation, index, progress) {
    if (operation === 'toc') return toc();
    if (operation === 'info') return info();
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
    if (operation === 'exportSection') {
      if (info().mode !== 'reflowable') throw new Error('此書不是重新排版 EPUB');
      const { book, rendition } = model();
      const section = book.spine.get(index);
      if (!section || !info().sections.includes(index)) throw new Error('內容章節索引無效');
      await display(section.href, index);
      if (typeof pageWindow.booksExportReflowDocument !== 'function') throw new Error('文字 EPUB 匯出模組未載入，請更新套件');
      return { section: index, ...await pageWindow.booksExportReflowDocument(documentFor(rendition, index), progress) };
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
    const request = navigation.then(() => run(msg.operation, msg.index, detail => pageWindow.postMessage({
      source: 'BOOKS_DOWNLOADER_READER_PROGRESS', id: msg.id, detail,
    }, pageWindow.location.origin)));
    navigation = request.catch(() => {});
    request.then(result => reply({ ok: true, result }), error => reply({ ok: false, error: error.message }));
    function reply(result) {
      pageWindow.postMessage({ source: 'BOOKS_DOWNLOADER_READER_RESPONSE', id: msg.id, ...result }, pageWindow.location.origin);
    }
  });
}
installBooksReaderBridge(window);
