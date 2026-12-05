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
