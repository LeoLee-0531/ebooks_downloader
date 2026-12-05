importScripts('reflow-print.js');
const DOWNLOAD_TIMEOUT_MS = 300000; // a saved PDF must reach "complete" within this long
const IMAGE_FETCH_TIMEOUT_MS = 10000; // content.js waits a little longer for each FETCH_IMG answer
let creatingPdfDocument;
const pdfTransfers = new Map();
async function ensurePdfDocument() {
  const url = chrome.runtime.getURL('pdf-offscreen.html');
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [url] });
  if (contexts.length) return;
  if (!creatingPdfDocument) creatingPdfDocument = chrome.offscreen.createDocument({
    url: 'pdf-offscreen.html', reasons: ['BLOBS'], justification: 'Assemble PDF chunks and retain a Blob until its download completes',
  }).finally(() => { creatingPdfDocument = null; });
  await creatingPdfDocument;
}
async function pdfDocumentMessage(message) {
  const result = await chrome.runtime.sendMessage({ target: 'books-pdf-offscreen', ...message });
  if (!result?.ok) throw new Error(result?.error || 'PDF 背景文件未回應');
  return result;
}
function downloadAndWait(options, onId) {
  return new Promise((resolve, reject) => {
    let id, interval, timer;
    function finish(error) {
      clearInterval(interval); clearTimeout(timer);
      chrome.downloads.onChanged.removeListener(changed);
      error ? reject(error) : resolve(id);
    }
    function inspect(item) {
      if (item?.state === 'complete') finish();
      else if (item?.state === 'interrupted') finish(new Error(`PDF 儲存中斷：${item.error || '未知原因'}`));
    }
    function changed(delta) {
      if (delta.id === id && delta.state) inspect({ state: delta.state.current, error: delta.error?.current });
    }
    function check() {
      chrome.downloads.search({ id }, items => {
        if (chrome.runtime.lastError) finish(new Error(chrome.runtime.lastError.message));
        else if (!items?.length) finish(new Error('PDF 下載紀錄已消失，請確認檔案是否完整'));
        else inspect(items[0]);
      });
    }
    chrome.downloads.onChanged.addListener(changed);
    chrome.downloads.download(options, downloadId => {
      if (chrome.runtime.lastError || downloadId == null) { finish(new Error(chrome.runtime.lastError?.message || 'PDF 下載未啟動')); return; }
      id = downloadId;
      onId?.(id);
      interval = setInterval(check, 1000);
      timer = setTimeout(() => {
        chrome.downloads.cancel(id).catch(() => {});
        finish(new Error('PDF 儲存逾時'));
      }, DOWNLOAD_TIMEOUT_MS);
      check();
    });
  });
}
async function handlePdfStream(msg, sender = {}) {
  if (msg.type === 'PDF_STREAM_START') {
    if (typeof msg.filename !== 'string' || !msg.filename.endsWith('.pdf')) throw new Error('PDF 檔名無效');
    await ensurePdfDocument();
    if (pdfTransfers.has(msg.id)) throw new Error('PDF 傳輸 ID 重複');
    await pdfDocumentMessage({ action: 'start', id: msg.id, bytes: msg.bytes });
    pdfTransfers.set(msg.id, { filename: msg.filename, bytes: msg.bytes, tabId: sender.tab?.id });
    return { ok: true };
  }
  const transfer = pdfTransfers.get(msg.id);
  if (transfer && transfer.tabId !== sender.tab?.id) throw new Error('PDF 傳輸來源無效');
  if (msg.type === 'PDF_STREAM_ABORT') {
    // Stop during the save: cancel the download; PDF_STREAM_FINISH then fails and releases the buffer itself.
    if (transfer?.finishing) {
      transfer.cancelled = true;
      if (transfer.downloadId != null) await chrome.downloads.cancel(transfer.downloadId).catch(() => {});
      return { ok: true };
    }
    // The worker map is lost on restart while the offscreen buffer may survive: always release.
    await pdfDocumentMessage({ action: 'release', id: msg.id }).catch(() => {});
    pdfTransfers.delete(msg.id);
    return { ok: true };
  }
  if (!transfer) throw new Error('找不到 PDF 傳輸');
  if (msg.type === 'PDF_STREAM_CHUNK') {
    return pdfDocumentMessage({ action: 'chunk', id: msg.id, index: msg.index, b64: msg.b64 });
  }
  if (msg.type === 'PDF_STREAM_FINISH') {
    transfer.finishing = true;
    try {
      const result = await pdfDocumentMessage({ action: 'finish', id: msg.id });
      if (transfer.cancelled) throw new Error('PDF 儲存已停止');
      const downloadId = await downloadAndWait({ url: result.url, filename: transfer.filename, saveAs: false, conflictAction: 'uniquify' }, id => {
        transfer.downloadId = id;
        if (transfer.cancelled) chrome.downloads.cancel(id).catch(() => {});
      });
      return { ok: true, downloadId, bytes: result.bytes };
    } finally {
      await pdfDocumentMessage({ action: 'release', id: msg.id }).catch(() => {});
      pdfTransfers.delete(msg.id);
    }
  }
  throw new Error('不支援的 PDF 傳輸');
}
// A reader tab that closes or reloads mid-transfer never finishes it. A transfer already
// downloading is left to its own cleanup so the saved file is not cut off.
function releaseTabTransfers(tabId) {
  for (const [id, transfer] of pdfTransfers) {
    if (transfer.tabId !== tabId || transfer.finishing) continue;
    pdfTransfers.delete(id);
    pdfDocumentMessage({ action: 'release', id }).catch(() => {});
  }
}
chrome.tabs.onRemoved.addListener(tabId => releaseTabTransfers(tabId));
chrome.tabs.onUpdated.addListener((tabId, change) => { if (change.status === 'loading') releaseTabTransfers(tabId); });

// Service worker acts as a cross-origin fetch proxy for the content script.
// Content scripts cannot make cross-origin requests in MV3; the SW can via host_permissions.

function abToB64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

// Only the exact endpoints content.js requests (fetchBookMeta) and the page-image host (IMG_RE).
// These two origins are the manifest's whole host_permissions and connect-src.
const IMAGE_ORIGIN = 'https://streaming-ebook.books.com.tw';
const API_ORIGIN = 'https://appapi-ebook.books.com.tw';
const API_PATHS = new Set(['/V1.7/CMSAPIApp/BookInfo', '/V1.7/CMSAPIApp/BookDownLoadURL']);
// content.js runs only in the reader's top page (manifest content_scripts).
const READER_ORIGIN = 'https://viewer-ebook.books.com.tw';
function parseUrl(value) {
  try { return new URL(value); } catch { return null; }
}
function fromReaderPage(sender) {
  return parseUrl(sender.url)?.origin === READER_ORIGIN;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return false;
  // The print page is checked against its own job in handleReflowMessage; everything else is a content script.
  const fromPrintPage = msg.type === 'REFLOW_DOCUMENT' || msg.type === 'REFLOW_RENDER_READY';
  if (sender.id !== chrome.runtime.id || (!fromPrintPage && !fromReaderPage(sender))) {
    sendResponse({ ok: false, error: '訊息來源無效' });
    return false;
  }
  if (msg.type.startsWith('REFLOW_')) {
    handleReflowMessage(msg, sender).then(sendResponse, error => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (msg.type === 'FETCH_IMG') {
    const url = parseUrl(msg.url);
    if (url?.origin !== IMAGE_ORIGIN) { sendResponse({ ok: false, status: 0, error: '圖片網址不在允許範圍' }); return false; }
    fetch(url.href, { credentials: 'include', signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS) })
      .then(async (r) => {
        if (!r.ok) { sendResponse({ ok: false, status: r.status }); return; }
        const buf = await r.arrayBuffer();
        sendResponse({ ok: true, status: r.status, b64: abToB64(buf) });
      })
      .catch(() => sendResponse({ ok: false, status: 0, error: `圖片請求失敗或逾時（${IMAGE_FETCH_TIMEOUT_MS / 1000} 秒）` }));
    return true;
  }

  if (msg.type.startsWith('PDF_STREAM_')) {
    handlePdfStream(msg, sender).then(sendResponse, error => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (msg.type === 'GM_GET') {
    const url = parseUrl(msg.url);
    if (url?.origin !== API_ORIGIN || !API_PATHS.has(url.pathname)) { sendResponse({ ok: false }); return false; }
    fetch(url.href, { credentials: 'include', headers: { Accept: 'application/json' } })
      .then(async (r) => {
        try { sendResponse({ ok: true, json: await r.json() }); }
        catch { sendResponse({ ok: false }); }
      })
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  return false;
});

// Toolbar icon click → toggle the in-page panel
chrome.action.onClicked.addListener((tab) => {
  if (tab?.id != null) {
    chrome.tabs.sendMessage(tab.id, { type: 'TOGGLE_PANEL' }, () => void chrome.runtime.lastError);
  }
});
