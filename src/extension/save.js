// ---------- 下載 ----------
// 內容腳本無法存取 chrome.downloads（僅 background 可用），故含子目錄時
// 經 background 用 chrome.downloads.download 建立真實資料夾結構；
// 失敗或無子目錄則退回 <a download>（瀏覽器會把 / 濾掉，改為底線）。
async function downloadPdf(bytes, filename) {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  async function send(message) {
    const result = await bgSend({ id, ...message });
    if (!result.ok) throw new Error(result.error || 'PDF 儲存失敗');
    return result;
  }
  const started = Date.now();
  const heartbeat = setInterval(() => debugLog('PDF_DOWNLOAD_WAIT', `${Date.now() - started} ms`), 5000);
  try {
    await send({ type: 'PDF_STREAM_START', bytes: bytes.byteLength, filename });
    let index = 0;
    for (let offset = 0; offset < bytes.byteLength; offset += 1024 * 1024) {
      throwIfStopped();
      await send({ type: 'PDF_STREAM_CHUNK', index: index++, b64: bytesToB64(bytes.subarray(offset, offset + 1024 * 1024)) });
    }
    setStatus('儲存 PDF：等待下載完成');
    // 停止時由下方的 PDF_STREAM_ABORT 取消進行中的下載，背景隨後釋放 offscreen 的資料。
    const result = await untilStopped(send({ type: 'PDF_STREAM_FINISH' }));
    debugLog('PDF_DOWNLOAD_COMPLETE', `${result.bytes} bytes，download ${result.downloadId}`);
  } catch (error) {
    await bgSend({ type: 'PDF_STREAM_ABORT', id }).catch(() => {});
    if (error.name !== 'AbortError') error.name = 'PdfStorageError';
    throw error;
  } finally { clearInterval(heartbeat); }
}

// Settles like `promise`, or rejects at once when the user stops the job.
function untilStopped(promise) {
  const signal = taskController?.signal;
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const stop = () => reject(new DOMException('已停止下載', 'AbortError'));
    if (signal.aborted) { stop(); return; }
    signal.addEventListener('abort', stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

// 存檔結果的用語（downloadChapters）。擴充套件確認下載完成才回報，downloadPdf 不會回傳 'unconfirmed'。
const PDF_SAVED_TEXT = '已產生 PDF', PDF_FAILED_TEXT = 'PDF 產生失敗';
// 擴充套件的存檔沒有跨檔案的狀態（腳本在每個工作開始時重設 GM_download 的授權等待）。
function resetSaveState() {}
