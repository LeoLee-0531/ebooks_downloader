// ---------- 下載工作：整本、手動頁碼、目錄章節 ----------
// 每個工作都先送 `info`：閱讀器端藉此清除前一次的定位失敗狀態。文字 EPUB（reflowable）交給各平台的
// downloadReflowBook／downloadReflowToc／REFLOW_MANUAL_UNSUPPORTED（擴充套件支援，腳本拒絕）。
async function downloadWholeBook(title, endVal) {
  const info = await readerRequest('info');
  if (info.mode === 'reflowable') return downloadReflowBook(title, endVal, info);
  let end = endVal ? parseInt(endVal, 10) : NaN;
  let lastPage;
  if (!hasPageSignatures() && (isNaN(end) || !templateCandidates().length)) {
    // 無簽章網址不需閱讀器定位；書末無法核對時退回自動偵測結尾。檔名不含頁碼的書也在此辨識。
    try { lastPage = await readerLastPage(); }
    catch (error) {
      if (error.name === 'AbortError') throw error;
      debugLog('BOOK_END_UNKNOWN', `${error.message}，改為自動偵測結尾`);
    }
  }
  if (hasPageSignatures()) {
    lastPage = await seedReaderPages(lastPage);
    if (isNaN(end)) end = lastPage;
    else if (end > lastPage) throw new Error(`結束頁超過書末（第 ${lastPage} 頁）`);
  } else if (isNaN(end) && lastPage != null) end = lastPage;
  return downloadChapters([{ name: title, start: 1, end }], title, '');
}

async function downloadManualChapters(chapters, skippedNote = '') {
  try {
    if ((await readerRequest('info')).mode === 'reflowable') throw new Error(REFLOW_MANUAL_UNSUPPORTED);
    if (chapters.length && (hasPageSignatures() || !templateCandidates().length)) await seedReaderPages();
    // 手動輸入的名稱是單一檔名，/ 不代表資料夾。
    return await downloadChapters(chapters.map(ch => ({ ...ch, name: sanitizeName(ch.name) })));
  } finally {
    // 略過的列在工作結束時再列出。
    if (skippedNote) appendLog(skippedNote, 'bk-err');
  }
}

// 手動頁碼列：完全空白的列忽略；缺頁碼或範圍顛倒的列標示錯誤並略過，其餘照常下載。
function classifyManualRows(rows) {
  const chapters = [], invalid = [];
  rows.forEach(({ name, start, end }, i) => {
    if (!name && !start && !end) return;
    const s = parseInt(start, 10), e = parseInt(end, 10);
    const [reason, fields] = isNaN(s) && isNaN(e) ? ['請填起始與結束頁', ['start', 'end']]
      : isNaN(e) ? ['請填結束頁', ['end']] : isNaN(s) ? ['請填起始頁', ['start']]
      : e < s ? ['結束頁不可小於起始頁', ['start', 'end']] : ['', []];
    if (reason) invalid.push({ index: i, reason, fields });
    else chapters.push({ name: name || `chapter${i + 1}`, start: s, end: e });
  });
  return { chapters, invalid };
}

// ready 為 false 時沒有可下載的列：顯示原因，不啟動下載工作。
function planManualRows(rows) {
  const { chapters, invalid } = classifyManualRows(rows);
  const note = invalid.length
    ? `已略過 ${invalid.length} 列：${invalid.map(row => `第 ${row.index + 1} 列（${row.reason}）`).join('、')}` : '';
  if (chapters.length) return { ready: true, chapters, invalid, note };
  const log = document.getElementById('bk-log');
  if (log && !taskController) log.innerHTML = '';
  appendLog(note ? `沒有可下載的章節，${note}` : '請填寫至少一個章節的起始與結束頁。', 'bk-err');
  return { ready: false, chapters, invalid, note };
}

async function downloadSelectedToc(onProgress, verifyOnly = false) {
  const sel = [...tocSelected].sort((a, b) => a - b);
  if (sel.length === 0) throw new Error('尚未勾選任何章節');
  const readerInfo = await readerRequest('info');
  if (readerInfo.mode === 'reflowable') return downloadReflowToc(sel, readerInfo, onProgress, verifyOnly);
  const need = new Set();
  sel.forEach(i => { need.add(i); const e = subtreeEnd(i); if (e < tocNodes.length) need.add(e); });
  const pages = await detectPagesForIndices([...need].sort((a, b) => a - b), onProgress);

  const chapters = sel.map(i => {
    const e = subtreeEnd(i);
    const start = pages.get(i);
    // 下一個目錄項目與本項同頁起始時，本項只含該頁；順序顛倒（下一項更早）仍視為錯誤。
    const next = pages.get(e);
    const endPage = e < tocNodes.length ? (next === start ? start : next - 1) : pages.get(tocNodes.length);
    return { name: nodePath(i), start, end: endPage };
  }).filter(c => Number.isFinite(c.start));

  if (chapters.length === 0) throw new Error('無法取得所選章節的頁碼');
  if (verifyOnly) {
    for (const ch of chapters) {
      if (!isNaN(ch.end) && ch.end < ch.start) throw new Error(`章節頁碼範圍無效：${ch.name}（${ch.start}–${ch.end}）`);
    }
    debugLog('VERIFY_OK', `已核對 ${need.size} 個定位目標、${chapters.length} 個章節範圍`);
    appendLog(`定位驗證完成：${chapters.length} 個章節，未下載 PDF`, 'bk-ok');
    return chapters;
  }
  await downloadChapters(chapters);
}
