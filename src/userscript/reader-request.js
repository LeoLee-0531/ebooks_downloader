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
