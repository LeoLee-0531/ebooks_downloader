(function () {
  'use strict';

  // The manifest injects this script (with pdf-lib and reflow-plan.js) only into the reader's top page. The reader's
  // page iframes are same-origin, so scanDoc reads their images from here; nothing runs inside frames.
  if (window.top !== window.self) return;
  if (new URLSearchParams(window.location.search).get('readlist')) return;

  const VERSION = '{{VERSION}}'; // manifest.json "version", filled in by scripts/build.cjs
  // @include ../shared/constants.js
  // reader-bridge.js answers REPLY_MARGIN_MS before these (its READER_TIMEOUT_MS / READER_EXPORT_TIMEOUT_MS).
  const READER_TIMEOUT_MS = 50000, READER_EXPORT_TIMEOUT_MS = 90000;
  // background.js gives one FETCH_IMG its IMAGE_FETCH_TIMEOUT_MS (the same value); wait a little longer for the answer.
  const IMAGE_FETCH_TIMEOUT_MS = 10000, IMAGE_WAIT_MS = IMAGE_FETCH_TIMEOUT_MS + 2000, PAGE_BUDGET_MS = 60000;
  // One text PDF is one print job; reflow-print.js refuses more than its REFLOW_MAX_DATA (the same value).
  const MAX_REFLOW_DATA = 384 * 1024 * 1024, REFLOW_CHUNK = 256 * 1024;
  // The content script's own window shares the page's DOM and resource timing (scanAll reads pageWindow.performance).
  const pageWindow = window;

  // @include ../shared/state.js

  // @include transport.js

  // @include ../shared/diagnostics.js

  // @include ../shared/page-urls.js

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

  // SPA 清空 body 時重新注入 FAB
  new MutationObserver(() => {
    if (!chrome.runtime?.id) return;
    if (!document.getElementById('bk-fab') && !new URLSearchParams(window.location.search).get('readlist')) {
      initUI();
    }
  }).observe(document.documentElement, { childList: true });

  // 工具列圖示點擊 → 開關面板
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'TOGGLE_PANEL' && togglePanel) togglePanel();
  });
})();
