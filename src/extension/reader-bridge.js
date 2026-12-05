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
  // @include ../shared/reader-bridge.js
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
