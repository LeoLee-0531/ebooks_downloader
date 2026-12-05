// ---------- 面板：樣式、內容、事件與啟動 ----------
// 平台提供 PANEL_FRAME_CSS（浮動按鈕與面板外框）、injectPanelStyle、mountPanelElement、adaptPanelToBook。
const PANEL_CSS = `
  #bk-fab, #bk-panel, #bk-panel * { box-sizing:border-box; }${PANEL_FRAME_CSS}
  #bk-panel .bk-ic{display:block;flex:none}
  #bk-panel .bk-head{display:flex;align-items:center;gap:9px;margin-bottom:14px}
  #bk-panel .bk-head-ic{width:30px;height:30px;border-radius:8px;background:#171717;color:#fff;
    display:flex;align-items:center;justify-content:center;flex:none}
  #bk-panel .bk-head h3{margin:0;font-size:17px;font-weight:700;letter-spacing:-.01em;flex:1}
  #bk-panel .bk-close{width:30px;height:30px;border:none;background:transparent;color:#9ca3af;
    border-radius:8px;cursor:pointer;display:flex;align-items:center;justify-content:center;transition:.15s}
  #bk-panel .bk-close:hover{background:#f3f4f6;color:#171717}
  #bk-panel .bk-hint{color:#6b7280;font-size:13.5px;margin:2px 0 12px}
  #bk-panel .bk-switch{position:relative;display:flex;background:#f3f4f6;border-radius:11px;padding:4px;margin-bottom:14px}
  #bk-panel .bk-switch-thumb{position:absolute;top:4px;left:4px;width:calc(50% - 4px);height:calc(100% - 8px);
    background:#fff;border-radius:8px;box-shadow:0 1px 3px rgba(0,0,0,.12);
    transition:transform .22s cubic-bezier(.4,0,.2,1)}
  #bk-panel .bk-switch[data-active="1"] .bk-switch-thumb{transform:translateX(100%)}
  #bk-panel .bk-seg{position:relative;z-index:1;flex:1;border:none;background:transparent;cursor:pointer;
    padding:8px 0;font-size:14px;font-weight:600;color:#6b7280;transition:color .2s;font-family:inherit}
  #bk-panel .bk-seg.active{color:#171717}
  #bk-panel .bk-sec{display:none}#bk-panel .bk-sec.active{display:block}
  #bk-panel .bk-field{margin:12px 0}
  #bk-panel .bk-flabel{font-size:13px;font-weight:600;color:#374151;margin-bottom:5px}
  #bk-panel .bk-finput{width:100%;background:#fff;border:1px solid #e5e5e5;border-radius:10px;
    color:#171717;padding:10px 12px;font-size:15px;font-family:inherit;transition:border .15s, box-shadow .15s}
  #bk-panel .bk-finput::placeholder{color:#9ca3af}
  #bk-panel .bk-finput:focus{outline:none;border-color:#171717;box-shadow:0 0 0 3px rgba(23,23,23,.08)}
  #bk-panel input[type=number].bk-finput, #bk-panel input[type=number].bk-in{-moz-appearance:textfield;appearance:textfield}
  #bk-panel input[type=number].bk-finput::-webkit-outer-spin-button,
  #bk-panel input[type=number].bk-finput::-webkit-inner-spin-button,
  #bk-panel input[type=number].bk-in::-webkit-outer-spin-button,
  #bk-panel input[type=number].bk-in::-webkit-inner-spin-button{-webkit-appearance:none;margin:0}
  #bk-panel table{width:100%;border-collapse:collapse;margin:6px 0 8px}
  #bk-panel th{color:#6b7280;font-size:12px;font-weight:600;padding:4px;text-align:left}
  #bk-panel td{padding:3px 4px}
  #bk-panel .bk-in{width:100%;background:#fff;border:1px solid #e5e5e5;border-radius:8px;
    color:#171717;padding:7px 9px;font-size:14px;font-family:inherit}
  #bk-panel .bk-in:focus{outline:none;border-color:#171717;box-shadow:0 0 0 3px rgba(23,23,23,.07)}
  #bk-panel .bk-in[aria-invalid="true"]{border-color:#dc2626}
  #bk-panel .bk-row-msg{font-size:12px;margin-top:3px}
  #bk-panel .bk-del{background:transparent;color:#9ca3af;border:none;cursor:pointer;padding:5px;
    border-radius:7px;display:flex;align-items:center;justify-content:center;transition:.15s}
  #bk-panel .bk-del:hover{background:#fef2f2;color:#dc2626}
  #bk-panel .bk-btn{border:none;border-radius:11px;padding:10px 16px;font-size:14.5px;font-weight:600;
    cursor:pointer;transition:.15s;font-family:inherit;display:inline-flex;align-items:center;
    justify-content:center;gap:7px}
  #bk-panel .bk-primary{background:#171717;color:#fff;width:100%;padding:13px}
  #bk-panel .bk-primary:hover{background:#000}
  #bk-panel .bk-primary:active{transform:scale(.985)}
  #bk-panel .bk-secondary{background:#fff;color:#171717;border:1px solid #e5e5e5;width:100%}
  #bk-panel .bk-secondary:hover{background:#f9fafb;border-color:#d1d5db}
  #bk-panel .bk-btn:disabled{opacity:.45;cursor:not-allowed}
  #bk-panel #bk-progress{display:none;margin-top:14px}
  #bk-panel .bk-progress-bar{height:6px;background:#f0f0f1;border-radius:99px;overflow:hidden}
  #bk-panel #bk-bar{height:100%;width:0;background:#171717;border-radius:99px;transition:width .25s ease}
  #bk-panel #bk-progress.bk-indet #bk-bar{animation:bk-indet 1.1s ease-in-out infinite}
  @keyframes bk-indet{0%{margin-left:-40%}100%{margin-left:100%}}
  #bk-panel #bk-status{font-size:13px;color:#374151;margin-top:8px;text-align:center;
    white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  #bk-panel #bk-log{margin-top:12px;display:flex;flex-direction:column;gap:3px}
  #bk-panel #bk-log:empty{display:none}
  #bk-panel .bk-line{display:flex;align-items:center;gap:6px;font-size:13px;color:#374151;
    white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  #bk-panel .bk-line span{overflow:hidden;text-overflow:ellipsis}
  #bk-panel .bk-ok{color:#15803d}#bk-panel .bk-err{color:#dc2626}
  #bk-panel .bk-toc-actions{display:flex;align-items:center;gap:6px;margin:12px 0 8px;flex-wrap:wrap}
  #bk-panel .bk-mini{background:#fff;color:#374151;border:1px solid #e5e5e5;border-radius:8px;
    font-size:12.5px;padding:5px 10px;cursor:pointer;font-family:inherit;transition:.15s}
  #bk-panel .bk-mini:hover{background:#f9fafb;border-color:#d1d5db}
  #bk-panel .bk-toc-selinfo{font-size:12.5px;color:#6b7280;margin-left:auto}
  #bk-panel .bk-toc-selinfo b{color:#171717}
  #bk-panel .bk-toc-tree{max-height:260px;overflow-y:auto;background:#fafafa;border:1px solid #e5e5e5;
    border-radius:12px;padding:8px;margin:6px 0 10px}
  #bk-panel .bk-toc-row{display:flex;align-items:center;gap:7px;padding:4px 4px;border-radius:7px;font-size:14px}
  #bk-panel .bk-toc-row:hover{background:#f0f0f1}
  #bk-panel .bk-toc-tgl{width:16px;height:16px;display:flex;align-items:center;justify-content:center;
    color:#9ca3af;flex:none}
  #bk-panel .bk-toc-tgl-on{cursor:pointer;border-radius:5px}
  #bk-panel .bk-toc-tgl-on:hover{background:#e5e7eb;color:#171717}
  #bk-panel .bk-toc-name{cursor:pointer;color:#171717;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1}
  #bk-panel .bk-check{position:relative;display:flex;flex:none;cursor:pointer}
  #bk-panel .bk-check input{position:absolute;opacity:0;width:0;height:0}
  #bk-panel .bk-check-box{width:19px;height:19px;border:1.5px solid #d1d5db;border-radius:6px;background:#fff;
    display:flex;align-items:center;justify-content:center;color:#fff;transition:.15s}
  #bk-panel .bk-check-box .bk-ic{opacity:0;transition:opacity .12s}
  #bk-panel .bk-check input:checked + .bk-check-box{background:#171717;border-color:#171717}
  #bk-panel .bk-check input:checked + .bk-check-box .bk-ic{opacity:1}
  #bk-panel .bk-check input:focus-visible + .bk-check-box{box-shadow:0 0 0 3px rgba(23,23,23,.15)}
  #bk-panel .bk-adv{margin-top:14px;border-top:1px solid #eee;padding-top:10px}
  #bk-panel .bk-adv summary{font-size:13.5px;color:#6b7280;cursor:pointer;user-select:none;list-style:none}
  #bk-panel .bk-adv summary::-webkit-details-marker{display:none}
  #bk-panel .bk-adv summary:hover{color:#171717}
  #bk-panel .bk-adv summary::before{content:"›";display:inline-block;margin-right:6px;transition:transform .2s}
  #bk-panel .bk-adv[open] summary::before{transform:rotate(90deg)}
  #bk-panel ::-webkit-scrollbar, #bk-panel::-webkit-scrollbar{width:9px;height:9px}
  #bk-panel ::-webkit-scrollbar-thumb, #bk-panel::-webkit-scrollbar-thumb{
    background:#d4d4d8;border-radius:99px;border:2px solid transparent;background-clip:content-box}
  #bk-panel ::-webkit-scrollbar-thumb:hover, #bk-panel::-webkit-scrollbar-thumb:hover{background:#a1a1aa;background-clip:content-box}
  #bk-panel ::-webkit-scrollbar-track, #bk-panel::-webkit-scrollbar-track{background:transparent}
  @media (prefers-reduced-motion: reduce){
    #bk-panel *, #bk-fab{transition:none!important;animation:none!important}
  }
`;

const PANEL_HTML = `
  <div class="bk-head">
    <span class="bk-head-ic">${icon('book', 18)}</span>
    <h3>電子書下載</h3>
    <button class="bk-close" id="bk-close" title="關閉">${icon('close', 18)}</button>
  </div>

  <div class="bk-switch" id="bk-switch" data-active="0">
    <span class="bk-switch-thumb"></span>
    <button class="bk-seg active" data-tab="whole">整本下載</button>
    <button class="bk-seg" data-tab="chapter">分章節下載</button>
  </div>

  <div class="bk-sec active" id="bk-sec-whole">
    <div class="bk-field">
      <div class="bk-flabel">書名（檔名）</div>
      <input class="bk-finput" id="bk-whole-title" placeholder="書名">
    </div>
    <div class="bk-field">
      <div class="bk-flabel">結束頁（書本總頁數）</div>
      <input class="bk-finput" id="bk-whole-end" type="number" min="1" placeholder="留空 = 自動下載至結尾">
    </div>
    <button class="bk-btn bk-primary" id="bk-whole-btn">${icon('download', 18)}下載整本 PDF</button>
  </div>

  <div class="bk-sec" id="bk-sec-chapter">
    <p class="bk-hint" id="bk-toc-hint">正在讀取閱讀器目錄…若書本載入完成後仍未出現，請重新整理頁面。</p>
    <div id="bk-toc-wrap" style="display:none">
      <div class="bk-toc-actions">
        <button class="bk-mini" id="bk-toc-all">全選</button>
        <button class="bk-mini" id="bk-toc-none">全不選</button>
        <button class="bk-mini" id="bk-toc-top">只選最上層</button>
        <button class="bk-mini" id="bk-toc-collapse">全部收合</button>
        <span class="bk-toc-selinfo">已選 <b id="bk-toc-count">0</b></span>
      </div>
      <div id="bk-toc-tree" class="bk-toc-tree"></div>
      <button class="bk-btn bk-primary" id="bk-dl-selected">${icon('download', 18)}下載所選章節</button>
      <button class="bk-btn bk-secondary" id="bk-verify-selected" style="margin-top:8px">驗證所選章節定位</button>
    </div>

    <details class="bk-adv">
      <summary>進階：手動輸入頁碼範圍</summary>
      <table><thead id="bk-thead" style="display:none"><tr><th>名稱</th><th>起始頁</th><th>結束頁</th><th></th></tr></thead>
        <tbody id="bk-tbody"></tbody></table>
      <button class="bk-btn bk-secondary" id="bk-add">${icon('plus', 16)}新增章節</button>
      <button class="bk-btn bk-primary" id="bk-chapter-btn" style="margin-top:8px">${icon('download', 18)}下載手動章節</button>
    </details>
  </div>

  <div id="bk-progress">
    <div class="bk-progress-bar"><div id="bk-bar"></div></div>
    <div id="bk-status"></div>
  </div>
  <div style="display:flex;gap:8px;margin-top:10px">
    <button class="bk-btn bk-secondary" id="bk-stop" disabled>停止下載</button>
    <button class="bk-btn bk-secondary" id="bk-export-log">匯出診斷紀錄</button>
  </div>
  <details style="margin-top:10px"><summary>即時診斷</summary>
    <pre id="bk-debug-log" style="max-height:220px;overflow:auto;white-space:pre-wrap;word-break:break-all;font-size:11px"></pre>
  </details>
  <div id="bk-log"></div>
`;

let togglePanel = null;

function initUI() {
  if (document.getElementById('bk-fab')) return;

  injectPanelStyle(PANEL_CSS);

  const fab = document.createElement('button');
  fab.id = 'bk-fab'; fab.title = '電子書下載工具';
  fab.innerHTML = icon('book', 26);
  mountPanelElement(fab);

  const panel = document.createElement('div');
  panel.id = 'bk-panel';
  panel.innerHTML = PANEL_HTML;
  mountPanelElement(panel);

  const sw = document.getElementById('bk-switch');
  sw.querySelectorAll('.bk-seg').forEach((btn, i) => {
    btn.addEventListener('click', () => {
      sw.dataset.active = String(i);
      sw.querySelectorAll('.bk-seg').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      const tab = btn.dataset.tab;
      document.getElementById('bk-sec-whole').classList.toggle('active', tab === 'whole');
      document.getElementById('bk-sec-chapter').classList.toggle('active', tab === 'chapter');
    });
  });

  let open = false;
  togglePanel = (show) => {
    open = show != null ? show : !open;
    panel.style.display = open ? 'block' : 'none';
    if (open) scanAll();
  };
  fab.addEventListener('click', () => togglePanel());
  document.getElementById('bk-close').addEventListener('click', () => togglePanel(false));

  ['bk-whole-title', 'bk-whole-end'].forEach(id => {
    document.addEventListener('input', (e) => {
      if (e.target.id === id) e.target.dataset.userEdited = '1';
    });
  });

  if (apiBookTitle) setUI('bk-whole-title', apiBookTitle);
  adaptPanelToBook();

  initDebugControls();
  document.getElementById('bk-add').addEventListener('click', () => addChapterRow());
  document.querySelector('.bk-adv').addEventListener('toggle', function () {
    if (this.open && !document.getElementById('bk-tbody').children.length) addChapterRow();
  });

  document.getElementById('bk-whole-btn').addEventListener('click', () => {
    const btn = document.getElementById('bk-whole-btn');
    const title = document.getElementById('bk-whole-title').value.trim() || 'ebook';
    const endVal = document.getElementById('bk-whole-end').value.trim();
    withProgress(btn, () => downloadWholeBook(title, endVal));
  });

  (function startTocPoll() {
    const timer = setInterval(() => {
      try {
        loadTocTree();
        clearInterval(timer);
        document.getElementById('bk-toc-wrap').style.display = '';
        document.getElementById('bk-toc-hint').style.display = 'none';
      } catch (_) {}
    }, 800);
  })();

  document.getElementById('bk-toc-all').addEventListener('click', () => {
    tocNodes.forEach((_, i) => tocSelected.add(i)); renderTocTree();
  });
  document.getElementById('bk-toc-none').addEventListener('click', () => {
    tocSelected.clear(); renderTocTree();
  });
  document.getElementById('bk-toc-top').addEventListener('click', () => {
    tocSelected.clear();
    tocNodes.forEach((n, i) => { if (n.level === 0) tocSelected.add(i); });
    renderTocTree();
  });
  document.getElementById('bk-toc-collapse').addEventListener('click', () => {
    tocCollapsed.clear();
    tocNodes.forEach((_, i) => { if (isParentNode(i)) tocCollapsed.add(i); });
    renderTocTree();
  });

  document.getElementById('bk-verify-selected').addEventListener('click', () => {
    const btn = document.getElementById('bk-verify-selected');
    withProgress(btn, async () => {
      requireSupportedBook(await readerRequest('info')); // 新工作開始：讓閱讀器端清除前一次的定位失敗狀態
      const seeds = [...new Set([Math.min(2, tocNodes.length - 1), tocNodes.length - 1, 0])];
      let baseline;
      for (let run = 0; run < seeds.length; run++) {
        debugLog('VERIFY_RUN', `${run + 1}/${seeds.length}，從目錄項目 ${seeds[run] + 1} 啟動`);
        await readerRequest('chapter', seeds[run]);
        const chapters = await downloadSelectedToc((done, total, name) => {
          setStatus(`驗證 ${run + 1}/${seeds.length}：${done}/${total} ${String(name).split('/').pop()}`);
        }, true);
        const snapshot = JSON.stringify(chapters);
        if (baseline != null && snapshot !== baseline) throw new Error('不同起始位置的章節範圍不一致，已拒絕下載');
        baseline = snapshot;
      }
      debugLog('VERIFY_MATRIX_OK', `${seeds.length} 種起始位置的章節範圍完全一致`);
      appendLog(`定位驗證通過：${seeds.length} 種起始位置的章節範圍一致`, 'bk-ok');
    });
  });

  document.getElementById('bk-dl-selected').addEventListener('click', () => {
    const btn = document.getElementById('bk-dl-selected');
    withProgress(btn, () => downloadSelectedToc((done, total, name) => {
      setStatus(`偵測頁碼 ${done}/${total}：${String(name).split('/').pop()}`);
    }));
  });

  document.getElementById('bk-chapter-btn').addEventListener('click', () => {
    const rows = Array.from(document.querySelectorAll('#bk-tbody tr'));
    rows.forEach(clearManualRow);
    const plan = planManualRows(rows.map(tr => ({
      name: tr.querySelector('.bk-name').value.trim(),
      start: tr.querySelector('.bk-start').value.trim(),
      end: tr.querySelector('.bk-end').value.trim(),
    })));
    for (const row of plan.invalid) markManualRow(rows[row.index], row);
    if (!plan.ready) return;
    const btn = document.getElementById('bk-chapter-btn');
    withProgress(btn, () => downloadManualChapters(plan.chapters, plan.note));
  });
}

function boot() {
  if (new URLSearchParams(window.location.search).get('readlist')) return;
  initUI();
  scanAll();
  if (window.location.hostname.includes('viewer-ebook')) {
    fetchBookMeta();
  }
}

if (document.body) boot();
else document.addEventListener('DOMContentLoaded', boot);
