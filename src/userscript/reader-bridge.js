// Reader navigation over the page's own reader objects (reached through unsafeWindow): the same code as
// extension/reader-bridge.js, except that this script calls it directly instead of through postMessage.
// Returns a function (operation, index) → Promise that runs one request at a time.
function installBooksReaderBridge(pageWindow) {
  'use strict';
  if (pageWindow.top !== pageWindow.self) return null;
  // The whole call ends BRIDGE_MARGIN_MS before readerRequest gives up; ENGINE_MS bounds one rendition.display call.
  const DISPLAY_MS = READER_TIMEOUT_MS - BRIDGE_MARGIN_MS, ENGINE_MS = 30000;
  // @include ../shared/reader-bridge.js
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
