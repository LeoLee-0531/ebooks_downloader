// Native PDF printing is restricted to our temporary print document, never the reader tab.
const reflowJobs = new Map();
// One print job holds the whole text PDF. content.js stops a job before sending more than this many characters
// of section data (its MAX_REFLOW_DATA); the worker refuses anything beyond it as well.
const REFLOW_MAX_DATA = 384 * 1024 * 1024;
const REFLOW_CHUNK_MAX = 256 * 1024;
// Waits grow with the data: the print page (print.js) must receive, parse and lay out all of it, and Chrome must print it.
// print.js waits for fonts and images for less than READY: 20 s plus 250 ms per MiB.
const REFLOW_READY_MS = 60000, REFLOW_PRINT_MS = 60000, REFLOW_COMMAND_MS = 15000, REFLOW_PER_MIB_MS = 500;
const reflowWait = (base, job) => base + Math.floor(job.chars / (1024 * 1024)) * REFLOW_PER_MIB_MS;
// A restarted worker has lost its print jobs, so any print document still open is orphaned.
if (chrome.runtime.getContexts) {
  chrome.runtime.getContexts({ contextTypes: ['TAB'] }).then(contexts => {
    const page = chrome.runtime.getURL('print.html');
    for (const { tabId, documentUrl } of contexts) {
      if (tabId >= 0 && documentUrl?.split('?')[0] === page && ![...reflowJobs.values()].some(job => job.tabId === tabId)) {
        chrome.tabs.remove(tabId).catch(() => {});
      }
    }
  }).catch(() => {});
}
async function printCommand(target, method, params = {}, timeoutMs = REFLOW_COMMAND_MS) {
  let timer;
  try {
    return await Promise.race([chrome.debugger.sendCommand(target, method, params), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Chrome PDF 操作逾時：${method}`)), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}
async function releaseReflowJob(job) {
  job.cancelled = true;
  if (job.downloadId != null) await chrome.downloads.cancel(job.downloadId).catch(() => {});
  if (job.target) await chrome.debugger.detach(job.target).catch(() => {});
  if (job.tabId != null) await chrome.tabs.remove(job.tabId).catch(() => {});
  job.rejectReady?.(new Error('文字 PDF 工作已取消'));
  reflowJobs.delete(job.id);
}
async function printReflowJob(job) {
  let stream, pdfId;
  try {
    const ready = new Promise((resolve, reject) => { job.resolveReady = resolve; job.rejectReady = reject; });
    const tab = await chrome.tabs.create({ url: chrome.runtime.getURL(`print.html?id=${encodeURIComponent(job.id)}`), active: false });
    job.tabId = tab.id;
    const timer = setTimeout(() => job.rejectReady(new Error('文字 PDF 排版逾時')), reflowWait(REFLOW_READY_MS, job));
    let result;
    try { result = await ready; } finally { clearTimeout(timer); }
    if (job.cancelled) throw new Error('文字 PDF 工作已取消');
    job.target = { tabId: job.tabId };
    await chrome.debugger.attach(job.target, '1.3');
    // Lay the document out on one page area (print.css: A4 less 16 mm/18 mm margins = 672.8×986.5 CSS px) and
    // refuse to save a PDF that would silently lose content Chrome cannot paginate.
    await printCommand(job.target, 'Emulation.setEmulatedMedia', { media: 'print' });
    await printCommand(job.target, 'Emulation.setDeviceMetricsOverride', { width: 672, height: 986, deviceScaleFactor: 1, mobile: false });
    const layout = await printCommand(job.target, 'Runtime.evaluate', { expression: 'booksPrintOverflow()', returnByValue: true });
    await printCommand(job.target, 'Emulation.clearDeviceMetricsOverride');
    await printCommand(job.target, 'Emulation.setEmulatedMedia', { media: '' });
    const overflow = layout?.result?.value;
    if (overflow !== '') throw new Error(`PDF 版面不完整，已停止儲存：${typeof overflow === 'string' ? overflow : '無法量測版面'}`);
    const printed = await printCommand(job.target, 'Page.printToPDF', {
      printBackground: true, preferCSSPageSize: true, displayHeaderFooter: false,
      transferMode: 'ReturnAsStream', generateTaggedPDF: true,
    }, reflowWait(REFLOW_PRINT_MS, job));
    stream = printed.stream;
    if (!stream) throw new Error('Chrome 未提供 PDF 資料串流');
    await ensurePdfDocument();
    pdfId = `${job.id}-pdf`;
    await pdfDocumentMessage({ action: 'start', id: pdfId, bytes: null });
    let index = 0, bytes = 0;
    while (true) {
      if (job.cancelled) throw new Error('文字 PDF 工作已取消');
      const chunk = await printCommand(job.target, 'IO.read', { handle: stream, size: 1024 * 1024 });
      if (chunk.data) {
        if (!chunk.base64Encoded) throw new Error('Chrome 回傳非二進位 PDF 串流');
        const binary = atob(chunk.data);
        if (index === 0 && !binary.startsWith('%PDF-')) throw new Error('Chrome 回傳非 PDF 資料');
        bytes += binary.length;
        await pdfDocumentMessage({ action: 'chunk', id: pdfId, index: index++, b64: chunk.data });
      }
      if (chunk.eof) break;
    }
    if (!bytes) throw new Error('Chrome 產生空白 PDF 資料');
    await printCommand(job.target, 'IO.close', { handle: stream }); stream = null;
    const pdf = await pdfDocumentMessage({ action: 'finish', id: pdfId, bytes });
    await chrome.debugger.detach(job.target); job.target = null;
    if (job.cancelled) throw new Error('文字 PDF 工作已取消');
    const downloadId = await downloadAndWait({ url: pdf.url, filename: job.filename, saveAs: false, conflictAction: 'uniquify' }, id => {
      job.downloadId = id;
      if (job.cancelled) chrome.downloads.cancel(id).catch(() => {});
    });
    job.downloadId = null;
    return { ok: true, downloadId, bytes, ...result };
  } finally {
    if (stream && job.target) await printCommand(job.target, 'IO.close', { handle: stream }).catch(() => {});
    if (pdfId) await pdfDocumentMessage({ action: 'release', id: pdfId }).catch(() => {});
    await releaseReflowJob(job);
  }
}
async function handleReflowMessage(msg, sender) {
  if (msg.type === 'REFLOW_START') {
    if (!sender.tab?.id || !sender.url?.startsWith('https://viewer-ebook.books.com.tw/viewer/epub_v3/') || reflowJobs.has(msg.id) || !msg.filename?.endsWith('.pdf')) throw new Error('文字 PDF 工作參數無效');
    reflowJobs.set(msg.id, { id: msg.id, owner: sender.tab.id, filename: msg.filename, chunks: [], chars: 0, cancelled: false });
    return { ok: true };
  }
  const job = reflowJobs.get(msg.id);
  if (!job) throw new Error('找不到文字 PDF 工作');
  if (['REFLOW_DOCUMENT','REFLOW_RENDER_READY'].includes(msg.type)) {
    if (sender.tab?.id !== job.tabId || sender.url?.split('?')[0] !== chrome.runtime.getURL('print.html')) throw new Error('列印文件來源無效');
    if (msg.type === 'REFLOW_DOCUMENT') {
      if (msg.index == null) return { ok: true, count: job.chunks.length };
      if (!Number.isInteger(msg.index) || msg.index < 0 || msg.index >= job.chunks.length) throw new Error('文字 PDF 分段索引無效');
      return { ok: true, data: job.chunks[msg.index] };
    }
    if (msg.error) job.rejectReady(new Error(msg.error));
    else if (!msg.textLength && !msg.images) job.rejectReady(new Error('排版內容為空，已拒絕儲存'));
    else job.resolveReady({ textLength: msg.textLength, images: msg.images, sections: msg.sections });
    return { ok: true };
  }
  if (sender.tab?.id !== job.owner) throw new Error('文字 PDF 工作來源無效');
  if (msg.type === 'REFLOW_APPEND') {
    if (job.tabId != null || msg.index !== job.chunks.length || typeof msg.data !== 'string' || msg.data.length > REFLOW_CHUNK_MAX) throw new Error('文字 PDF 分段順序或大小錯誤');
    if (job.chars + msg.data.length > REFLOW_MAX_DATA) throw new Error('文字 PDF 資料量超過單一 PDF 上限');
    job.chunks.push(msg.data); job.chars += msg.data.length; return { ok: true };
  }
  if (msg.type === 'REFLOW_FINISH') {
    if (!job.chunks.length || job.tabId != null) throw new Error('文字 PDF 工作不完整或重複');
    return printReflowJob(job);
  }
  if (msg.type === 'REFLOW_ABORT') { await releaseReflowJob(job); return { ok: true }; }
  throw new Error('未知的文字 PDF 操作');
}
