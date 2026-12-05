function hasPageSignatures() {
  return spineNumbering || [...captured.values()].some(url => new URL(url).searchParams.has('checksum'));
}
function addReaderImages(result) {
  if (result.numbering === 'spine' && !spineNumbering) {
    spineNumbering = true;
    captured.clear(); resolvedTemplate = null;
    debugLog('PAGE_NUMBERING', '圖片檔名不含頁碼，改依閱讀器章節順序編頁（第 1 頁＝section 0）');
  }
  for (const item of result.images || []) {
    if (!spineNumbering) addUrl(item.url);
    else if (Number.isInteger(item.page) && READER_IMG_RE.test(item.url)) captured.set(item.page, item.url);
  }
}
async function captureReaderPage(page, refresh = false) {
  scanAll();
  if (!refresh && captured.has(page)) return captured.get(page);
  if (refresh) captured.delete(page);
  const result = await readerRequest('page', page);
  addReaderImages(result);
  if (!result.images.some(item => item.page === page) || !captured.has(page)) {
    throw new Error(`閱讀器未確認第 ${page} 頁，已拒絕下載`);
  }
  return captured.get(page);
}

async function fetchPageImage(page, refresh = false) {
  const signed = hasPageSignatures();
  // 重試時重新向閱讀器取得此頁網址，避免沿用已失效的逐頁簽章。
  if (signed) await captureReaderPage(page, refresh);
  const urls = [captured.get(page)];
  if (!signed && resolvedTemplate) urls.push(getPageUrl(resolvedTemplate, page));
  if (!signed) urls.push(...templateCandidates().map(tmpl => getPageUrl(tmpl, page)));
  const pageStarted = Date.now();
  let attempt = 0;
  let lastError = new Error('尚未取得圖片網址');
  let notFound = 0;
  const candidates = [...new Set(urls.filter(Boolean))];
  for (const url of candidates) {
    throwIfStopped();
    if (Date.now() - pageStarted >= PAGE_BUDGET_MS) throw new Error(`單頁嘗試超過 ${PAGE_BUDGET_MS / 1000} 秒，請匯出診斷紀錄`);
    const started = Date.now();
    const label = `第 ${page} 頁，候選 ${++attempt}/${candidates.length}`;
    setStatus(`請求中：${label}`);
    debugLog('REQUEST', `${label}，${new URL(url).pathname.split('/').pop()}`);
    const heartbeat = setInterval(() => debugLog('WAIT', `${label}，已等待 ${Date.now() - started} ms`), 5000);
    try {
      const bytes = await boundedRequest(fetchImage(url), Math.min(IMAGE_WAIT_MS, PAGE_BUDGET_MS - (Date.now() - pageStarted)));
      debugLog('RESPONSE', `${label}，${Date.now() - started} ms，${bytes.byteLength} bytes`);
      const format = imageFormat(bytes);
      debugLog('FORMAT', `${label}，${format}`);
      // 只有含頁碼的網址可當範本；封面網址套用到其他頁仍會取得封面。
      if (/\/i-\d+\.jpg/.test(url)) resolvedTemplate = buildTemplate(url);
      return bytes;
    } catch (e) {
      debugLog('REQUEST_FAILED', `${label}，${Date.now() - started} ms，${e.message}`);
      if (e.name === 'AbortError' || e.name === 'ReaderNavigationError' || e.name === 'PdfStorageError' || /extension context invalidated/i.test(e.message)) throw e;
      if (e.status === 404) notFound++;
      lastError = e;
    } finally { clearInterval(heartbeat); }
  }
  // 每個候選網址都回 HTTP 404 才代表此頁不存在；未指定結尾的下載只以此判斷書末。
  if (candidates.length && notFound === candidates.length) lastError.pageNotFound = true;
  throw lastError;
}

async function embedPageImage(pdfDoc, bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return imageFormat(data) === 'png' ? pdfDoc.embedPng(data) : pdfDoc.embedJpg(data);
}

// ---------- 圖片收集邏輯 ----------
function addUrl(url) {
  if (!url || typeof url !== 'string' || spineNumbering) return;
  const m = url.match(IMG_RE);
  if (!m) return;
  const page = m[1] == null ? 0 : parseInt(m[1], 10);
  captured.set(page, m[0]);
}

function readHref(el) {
  try { if (el.href && el.href.baseVal) return el.href.baseVal; } catch (_) {}
  return el.getAttributeNS(XLINK, 'href') || el.getAttribute('xlink:href') ||
    el.getAttribute('href') || el.src || '';
}

function scanDoc(doc) {
  try {
    doc.querySelectorAll('img[src]').forEach(el => addUrl(el.src));
    doc.querySelectorAll('image').forEach(el => addUrl(readHref(el)));
    doc.querySelectorAll('iframe').forEach(f => {
      try { if (f.contentDocument) scanDoc(f.contentDocument); } catch (_) {}
    });
  } catch (_) {}
}

// 書頁圖片在閱讀器同源的 iframe 內：scanDoc 逐層讀取；頂層的 performance 紀錄補充其他已載入的網址。
// 不改寫頁面的 fetch／XMLHttpRequest。pageWindow 由平台提供（擴充套件：window；腳本：unsafeWindow）。
function scanAll() {
  scanDoc(document);
  try { pageWindow.performance.getEntriesByType('resource').forEach(e => addUrl(e.name)); } catch (_) {}
}

new MutationObserver(scanAll).observe(document.documentElement || document, {
  childList: true, subtree: true,
  attributes: true, attributeFilter: ['src', 'href', 'xlink:href'],
});
setInterval(scanAll, 1000);
