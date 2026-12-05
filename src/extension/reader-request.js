// 有 checksum 的網址由閱讀器逐頁授權，不可替換頁碼沿用。
let readerRequestCounter = 0;
function readerRequest(operation, index) {
  throwIfStopped();
  const id = `${Date.now()}-${++readerRequestCounter}`;
  debugLog('READER_REQUEST', `${operation}${index == null ? '' : ` ${index}`}`);
  return new Promise((resolve, reject) => {
    const signal = taskController?.signal;
    // 閱讀器端會比這個時間早 5 秒回覆（定位與核對含重新定位、文字匯出含重新核對）。
    const timeoutMs = operation === 'exportSection' ? READER_EXPORT_TIMEOUT_MS : READER_TIMEOUT_MS;
    const timer = setTimeout(() => finish(new Error('閱讀器定位介面逾時，請重新整理後再試')), timeoutMs);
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
      if (event.source !== window || event.origin !== window.location.origin || msg?.id !== id) return;
      if (msg.source === 'BOOKS_DOWNLOADER_READER_PROGRESS') {
        debugLog('READER_PROGRESS', msg.detail);
        if (operation === 'exportSection') setStatus(`匯出文字：${msg.detail}`);
        return;
      }
      if (msg.source !== 'BOOKS_DOWNLOADER_READER_RESPONSE') return;
      if (!msg.ok) finish(new Error(msg.error || '閱讀器定位失敗'));
      else {
        const imagePages = Array.isArray(msg.result?.images) ? msg.result.images.map(item => item.page).join(',') : '-';
        debugLog('READER_CONFIRMED', `${operation}${index == null ? '' : ` ${index}`}，section ${msg.result?.section ?? '-'}，圖片頁 ${imagePages}`);
        finish(null, msg.result);
      }
    }
    window.addEventListener('message', receive);
    signal?.addEventListener('abort', abort, { once: true });
    window.postMessage({ source: 'BOOKS_DOWNLOADER_READER_REQUEST', id, operation, index }, window.location.origin);
  });
}
