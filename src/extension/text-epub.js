// ---------- 文字 EPUB（僅擴充套件：列印分頁需要 debugger 權限）----------
const REFLOW_MANUAL_UNSUPPORTED = '文字 EPUB 請使用章節選單，無法指定固定頁碼';
// 擴充套件可驗證文字 EPUB 的章節定位，不在工作開始時拒絕。
function requireSupportedBook(info) {
  return info;
}

async function downloadReflowBook(title, endVal, info) {
  if (endVal) throw new Error('文字 EPUB 沒有固定頁碼，請清空結束頁數或改選章節下載');
  if (!info.sections.length) throw new Error('無法取得文字 EPUB 內容順序');
  return downloadReflowChapters([{ name: title, ranges: info.sections.map(section => ({ section })) }], title);
}

async function downloadReflowToc(sel, readerInfo, onProgress, verifyOnly) {
  const targets = await readerRequest('toc');
  if (targets.length !== tocNodes.length || targets.some((target, i) => target.index !== i)) {
    throw new Error('閱讀器目錄與下載選單不一致，請重新載入章節選單');
  }
  const chapters = sel.map(i => ({ name: nodePath(i), ranges: window.booksReflowPlan.range(targets[i], targets[subtreeEnd(i)], readerInfo.sections), index: i }));
  if (verifyOnly) {
    for (let i = 0; i < chapters.length; i++) {
      await readerRequest('chapter', chapters[i].index);
      onProgress?.(i + 1, chapters.length, chapters[i].name);
    }
    debugLog('VERIFY_OK', `已核對 ${chapters.length} 個文字章節目標與內容範圍`);
    return chapters;
  }
  return downloadReflowChapters(chapters);
}

async function downloadReflowChapters(chapters, wholeTitle) {
  let fallbackFonts = false; // 使用者已同意（本次工作內不再詢問）以替代字型列印
  for (let ci = 0; ci < chapters.length; ci++) {
    // 每個區段一行 JSON：整本書不會被接成一個字串（V8 字串長度上限約 5.37 億字元）。
    const chapter = chapters[ci], lines = [], sentFonts = new Set();
    let dataLength = 0;
    const shortName = String(chapter.name).split('/').pop();
    let fontWarned = false;
    throwIfStopped();
    debugLog('REFLOW_CHAPTER', `${ci + 1}/${chapters.length}，${chapter.ranges.length} 個內容區段`);
    for (let si = 0; si < chapter.ranges.length; si++) {
      throwIfStopped();
      const item = chapter.ranges[si];
      setStatus(`讀取文字 ${ci + 1}/${chapters.length}：${chapter.name}（${si + 1}/${chapter.ranges.length}）`);
      const exported = await readerRequest('exportSection', item.section);
      if (exported.section !== item.section || !exported.html) throw new Error('文字章節內容與目標不一致');
      debugLog('REFLOW_CONTENT', `section ${item.section}，${exported.textLength} 字元，${exported.images} 張圖片`);
      let fonts = exported.fonts || '';
      // 列印頁只接受純 @font-face；在送出前詢問使用者，而不是讓背景列印分頁失敗。
      if (fonts && !window.booksReflowPlan.fontFacesOnly(fonts)) {
        debugLog('FONT_CSS_UNEXPECTED', `section ${item.section}，${fonts.length} 字元`);
        if (!fallbackFonts && !window.confirm(`「${shortName}」內嵌的字型樣式含有非預期的內容。\n繼續將以替代字型列印（字型可能與閱讀器不同）。\n\n要繼續嗎？`)) {
          taskController?.abort();
          debugLog('STOP', '使用者拒絕以替代字型列印');
          throw new Error(`「${shortName}」的字型樣式含有非預期內容，已依使用者選擇停止下載`);
        }
        fallbackFonts = true;
        fonts = '';
        debugLog('FONT_FALLBACK', `section ${item.section} 改用替代字型`);
        if (!fontWarned) appendLog(`${shortName}：字型樣式含有非預期內容，已改用替代字型`);
        fontWarned = true;
      }
      // @font-face 對整份列印文件生效：同一 PDF 內相同的字型樣式只傳送一次。
      if (sentFonts.has(fonts)) fonts = '';
      if (fonts) sentFonts.add(fonts);
      const line = `${JSON.stringify({ ...exported, ...item, fonts })}\n`;
      // 超過單一列印工作的上限就在匯出途中停止，不等到全部匯出、傳送與排版之後才失敗。
      if (dataLength + line.length > MAX_REFLOW_DATA) {
        debugLog('REFLOW_TOO_LARGE', `section ${item.section}，累計 ${dataLength + line.length} 字元，上限 ${MAX_REFLOW_DATA}`);
        throw new Error(`「${shortName}」的文字與圖片資料超過單一 PDF 的上限（約 ${(MAX_REFLOW_DATA / 1e8).toFixed(1)} 億字元），已在列印前停止。請改用分章節下載，或選擇範圍較小的章節`);
      }
      dataLength += line.length;
      lines.push(line);
    }
    const bookTitle = document.getElementById('bk-whole-title')?.value?.trim() || apiBookTitle || 'ebook';
    const filename = wholeTitle ? `${sanitizeName(wholeTitle)}.pdf` : `${sanitizeName(bookTitle)}/${chapter.name}.pdf`;
    const id = `reflow-${Date.now()}-${ci}`;
    const abort = () => { bgSend({ type: 'REFLOW_ABORT', id }).catch(() => {}); };
    taskController?.signal.addEventListener('abort', abort, { once: true });
    let heartbeat;
    try {
      const start = await bgSend({ type: 'REFLOW_START', id, filename });
      if (!start.ok) throw new Error(start.error);
      let index = 0;
      for (const line of lines) {
        for (let offset = 0; offset < line.length; offset += REFLOW_CHUNK) {
          throwIfStopped();
          const result = await bgSend({ type: 'REFLOW_APPEND', id, index: index++, data: line.slice(offset, offset + REFLOW_CHUNK) });
          if (!result.ok) throw new Error(result.error);
        }
      }
      lines.length = 0;
      setStatus(`排版與儲存 PDF：${chapter.name}`);
      const began = Date.now();
      heartbeat = setInterval(() => debugLog('REFLOW_PRINT_WAIT', `${Date.now() - began} ms`), 5000);
      const result = await bgSend({ type: 'REFLOW_FINISH', id });
      throwIfStopped();
      if (!result.ok) throw new Error(result.error || '文字 PDF 儲存失敗');
      debugLog('PDF_DOWNLOAD_COMPLETE', `${result.bytes} bytes，download ${result.downloadId}，${result.sections} 個文字區段`);
      appendLog(`${chapter.name}：已儲存文字 PDF`, 'bk-ok');
    } catch (error) {
      abort(); throw error;
    } finally {
      clearInterval(heartbeat);
      taskController?.signal.removeEventListener('abort', abort);
    }
    setProgress((ci + 1) / chapters.length);
  }
  appendLog(`完成：${chapters.length}/${chapters.length} 個文字 PDF`);
}
