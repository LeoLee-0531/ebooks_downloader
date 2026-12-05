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
