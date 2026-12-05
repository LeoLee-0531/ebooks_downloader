// ---------- UI（只在 top frame）----------

// ---------- 圖示 ----------
function icon(name, size = 20) {
  const paths = {
    book: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>',
    close: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/>',
    chevronRight: '<path d="m9 18 6-6-6-6"/>',
    chevronDown: '<path d="m6 9 6 6 6-6"/>',
    plus: '<path d="M12 5v14"/><path d="M5 12h14"/>',
  };
  return `<svg class="bk-ic" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] || ''}</svg>`;
}

function appendLog(text, cls = '') {
  const log = document.getElementById('bk-log');
  if (!log) return;
  const div = document.createElement('div');
  div.className = 'bk-line ' + cls;
  const ic = cls === 'bk-ok' ? icon('check', 14) : cls === 'bk-err' ? icon('close', 14) : '';
  div.innerHTML = ic + '<span></span>';
  div.querySelector('span').textContent = text;
  log.appendChild(div);
  log.scrollTop = log.scrollHeight;
}

function setStatus(text) {
  const el = document.getElementById('bk-status');
  if (el) el.textContent = text || '';
}

function setProgress(ratio) {
  const bar = document.getElementById('bk-bar');
  const wrap = document.getElementById('bk-progress');
  if (!bar) return;
  if (ratio == null) {
    if (wrap) wrap.classList.add('bk-indet');
    bar.style.width = '40%';
  } else {
    if (wrap) wrap.classList.remove('bk-indet');
    bar.style.width = `${Math.round(ratio * 100)}%`;
  }
}

async function withProgress(btn, fn) {
  if (taskController) { appendLog('下載進行中，請先停止目前工作。', 'bk-err'); return; }
  taskController = new AbortController();
  diagnosticLines.length = 0;
  // 每個工作都從空白紀錄開始，失敗時只顯示本次工作的訊息。
  const log = document.getElementById('bk-log');
  if (log) log.innerHTML = '';
  debugLog('START', `版本 ${VERSION}`);
  resetSaveState();
  const stopBtn = document.getElementById('bk-stop');
  if (stopBtn) stopBtn.disabled = false;
  const prog = document.getElementById('bk-progress');
  if (btn) btn.style.display = 'none';
  if (prog) prog.style.display = 'block';
  setProgress(null);
  setStatus('準備中…');
  try {
    await fn();
  } catch (e) {
    debugLog('TASK_FAILED', e.message || '發生錯誤');
    appendLog(e.name === 'AbortError' ? '已停止下載。' : '下載失敗：' + (e.message || '發生錯誤'), 'bk-err');
    setStatus('✗ ' + (e && e.message ? e.message : '發生錯誤'));
    await new Promise(r => setTimeout(r, 1500));
  } finally {
    taskController = null;
    if (stopBtn) stopBtn.disabled = true;
    debugLog('END', '工作結束');
    if (prog) prog.style.display = 'none';
    setProgress(0);
    setStatus('');
    if (btn) btn.style.display = '';
  }
}
