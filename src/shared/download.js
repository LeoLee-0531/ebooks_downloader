async function downloadChapters(chapters, filenameOverride = null, folder = undefined) {
  if (chapters.length === 0) {
    appendLog('請填寫至少一個章節的起始與結束頁。', 'bk-err');
    return;
  }
  if (!captured.size && templateCandidates().length === 0) {
    appendLog('尚未取得圖片網址，請等候 API 偵測或翻幾頁後再試。', 'bk-err');
    return;
  }
  for (const ch of chapters) {
    if (!Number.isFinite(ch.start) || ch.start < 0 || (!isNaN(ch.end) && (!Number.isFinite(ch.end) || ch.end < ch.start))) {
      throw new Error(`章節頁碼範圍無效：${ch.name}（${ch.start}–${ch.end}），請重新偵測`);
    }
  }
  const hasFixedEnd = chapters.every(c => !isNaN(c.end));
  const totalPages = hasFixedEnd ? chapters.reduce((s, c) => s + (c.end - c.start + 1), 0) : 0;
  const MAX_MISS = 2;
  let done = 0;
  let okCount = 0;
  let unconfirmed = 0; // 只有腳本的 downloadPdf 會回傳 'unconfirmed'（改用瀏覽器下載連結，無法確認存檔）

  for (let ci = 0; ci < chapters.length; ci++) {
    const ch = chapters[ci];
    const shortName = String(ch.name).split('/').pop();
    throwIfStopped();
    debugLog('CHAPTER', `${ci + 1}/${chapters.length}，範圍 ${ch.start}-${ch.end}`);
    const fixedEnd = !isNaN(ch.end);
    const pdfDoc = await PDFLib.PDFDocument.create();
    let added = 0;
    let consecutiveMiss = 0;
    let firstError = '';
    let missed = 0;
    let unknownEnd = '';
    let page = ch.start;

    while (true) {
      throwIfStopped();
      if (fixedEnd && page > ch.end) break;
      let ok = false;
      try {
        let bytes;
        for (let retry = 0; retry < 3; retry++) {
          try { bytes = await fetchPageImage(page, retry > 0); break; }
          catch (error) {
            if (error.name === 'AbortError' || error.name === 'ReaderNavigationError' || /extension context invalidated/i.test(error.message) || retry === 2) throw error;
            debugLog('PAGE_RETRY', `第 ${page} 頁，第 ${retry + 1} 次重試，${error.message}`);
            await sleep(500);
          }
        }
        setStatus(`轉換圖片：第 ${page} 頁`);
        debugLog('EMBED', `第 ${page} 頁開始`);
        const img = await embedPageImage(pdfDoc, bytes);
        debugLog('EMBED_OK', `第 ${page} 頁，${img.width}×${img.height}`);
        const p = pdfDoc.addPage([img.width, img.height]);
        p.drawImage(img, { x: 0, y: 0, width: img.width, height: img.height });
        ok = true;
        added++;
      } catch (e) {
        if (e.name === 'AbortError' || e.name === 'ReaderNavigationError' || e.name === 'PdfStorageError' || /extension context invalidated/i.test(e.message)) throw e;
        debugLog('PAGE_FAILED', `第 ${page} 頁，${e.message}`);
        missed++;
        if (!firstError) firstError = `第 ${page} 頁：${e.message || '圖片處理失敗'}`;
        if (!fixedEnd) {
          // 只有確定不存在的頁（HTTP 404）可能是書末；5xx、429、逾時、網路錯誤等無法確認書末，停止且不存檔。
          if (!e.pageNotFound) { unknownEnd = `第 ${page} 頁：${e.message || '圖片處理失敗'}`; break; }
          consecutiveMiss++;
          if (consecutiveMiss >= MAX_MISS) break;
          page++;
          continue;
        }
        // 指定結尾的章節缺一頁就不會存檔，不再下載其餘頁面。
        done += ch.end - page + 1;
        break;
      }
      if (ok) consecutiveMiss = 0;
      done++;
      if (hasFixedEnd) setProgress(done / totalPages);
      else setProgress(null);
      setStatus(chapters.length > 1
        ? `下載中 ${ci + 1}/${chapters.length}：${shortName}（${added} 頁）`
        : `下載中：${shortName}（${added} 頁）`);
      page++;
    }

    if (unknownEnd) {
      appendLog(`${shortName}：${unknownEnd}，無法確認書末，未產生 PDF。可能是暫時錯誤，請稍後重試，或填入結束頁後再下載`, 'bk-err');
      continue;
    }
    if (added === 0) {
      appendLog(`${shortName}：無法取得頁面（${firstError || '頁碼範圍無效'}）`, 'bk-err');
      continue;
    }

    // 未指定結尾時，只有最後連續 404 的頁視為書末；之後又成功的缺頁一律拒絕存檔。
    const gaps = fixedEnd ? missed : missed - consecutiveMiss;
    if (gaps) {
      appendLog(`${shortName}：缺少 ${gaps} 頁，未產生不完整 PDF（${firstError}）`, 'bk-err');
      continue;
    }
    try {
      throwIfStopped();
      setStatus(`產生 PDF：${shortName}`);
      debugLog('PDF_SAVE', `${added} 頁`);
      const pdfBytes = await pdfDoc.save();
      throwIfStopped();
      debugLog('PDF_READY', `${pdfBytes.byteLength} bytes`);
      const uiTitle = (document.getElementById('bk-whole-title') || {}).value?.trim() || '';
      const bookTitle = uiTitle || apiBookTitle || '';
      // 目錄章節名稱是刻意以 / 分隔的子資料夾路徑（nodePath），逐段清理；覆寫檔名則是單一元件。
      const path = name => String(name).split('/').map(sanitizeName).join('/');
      const dir = folder === undefined ? (bookTitle ? sanitizeName(bookTitle) + '/' : '') : (folder ? path(folder) + '/' : '');
      const fname = `${dir}${filenameOverride ? sanitizeName(filenameOverride) : path(ch.name)}.pdf`;
      const saved = await downloadPdf(pdfBytes, fname, shortName);
      okCount++;
      if (saved === 'unconfirmed') {
        unconfirmed++;
        appendLog(`${shortName}：已產生 PDF（${added} 頁），但 Tampermonkey 未確認存檔，已改用瀏覽器下載連結；無法確認是否存檔成功，請檢查下載資料夾`);
      } else appendLog(`${shortName}：${PDF_SAVED_TEXT}（${added} 頁）`, 'bk-ok');
    } catch (e) {
      if (e.name === 'AbortError' || e.name === 'ReaderNavigationError' || e.name === 'PdfStorageError' || /extension context invalidated/i.test(e.message)) throw e;
      debugLog('PDF_FAILED', e.message);
      appendLog(`${shortName}：${PDF_FAILED_TEXT}（${e.message}）`, 'bk-err');
    }
  }

  setProgress(1);
  appendLog(`完成：${okCount}/${chapters.length} 個 PDF${unconfirmed ? `（其中 ${unconfirmed} 個無法確認是否存檔成功）` : ''}`);
}
