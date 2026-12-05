// ---------- 目錄偵測 ----------
function findChapterListUl(doc = document) {
  try {
    const ul = doc.getElementById('UiObj-panel-chapter-list');
    if (ul) return ul;
    for (const f of doc.querySelectorAll('iframe')) {
      try { if (f.contentDocument) { const r = findChapterListUl(f.contentDocument); if (r) return r; } } catch (_) {}
    }
  } catch (_) {}
  return null;
}

function liIndent(li) {
  const span = li.querySelector('span');
  if (!span) return 0;
  const m = (span.getAttribute('style') || '').match(/padding-left:\s*([\d.]+)/);
  if (m) return parseFloat(m[1]);
  const cs = parseFloat((span.ownerDocument.defaultView || window).getComputedStyle(span).paddingLeft);
  return Number.isFinite(cs) ? cs : 0;
}

// 單一路徑元件：移除路徑與控制字元、前後的點與空白，截斷時不拆開代理對，並避開 Windows 保留名稱。
// ~、Cc（含 C1）、Cf（零寬字元、軟連字號、方向控制、BOM 等）與非字元碼位也移除：依 Chromium
// IsFilenameLegal 的原始碼記憶推論 chrome.downloads 會以 "Invalid filename" 拒絕，未在瀏覽器實測。
function sanitizeName(s) {
  const name = Array.from(String(s || '').replace(/\s+/g, ' ').replace(/[\\/:*?"<>|~\p{Cc}\p{Cf}\p{Noncharacter_Code_Point}]/gu, '').trim())
    .slice(0, 80).join('').replace(/^[.\s]+|[.\s]+$/g, '');
  if (!name) return 'chapter';
  return /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(name) ? `_${name}` : name;
}

function loadTocTree() {
  const ul = findChapterListUl();
  if (!ul) throw new Error('找不到閱讀器目錄，書本可能尚未載入完成');
  const lis = Array.from(ul.querySelectorAll('li'));
  if (lis.length === 0) throw new Error('目錄是空的');
  const indents = lis.map(liIndent);
  const uniq = [...new Set(indents)].sort((a, b) => a - b);
  tocNodes = lis.map((li, idx) => ({
    idx, li,
    name: (li.textContent || '').trim().replace(/\s+/g, ' ') || `章節${idx + 1}`,
    indent: indents[idx],
    level: uniq.indexOf(indents[idx]),
  }));
  tocCollapsed.clear();
  tocSelected.clear();
  renderTocTree();
}

function nodePath(i) {
  const chain = [tocNodes[i].name];
  let ind = tocNodes[i].indent;
  for (let j = i - 1; j >= 0; j--) {
    if (tocNodes[j].indent < ind) {
      chain.unshift(tocNodes[j].name);
      ind = tocNodes[j].indent;
    }
  }
  return chain.map(sanitizeName).join('/');
}

function subtreeEnd(i) {
  const ind = tocNodes[i].indent;
  let j = i + 1;
  while (j < tocNodes.length && tocNodes[j].indent > ind) j++;
  return j;
}
function isParentNode(i) {
  return i + 1 < tocNodes.length && tocNodes[i + 1].indent > tocNodes[i].indent;
}
function isHidden(i) {
  for (const c of tocCollapsed) {
    if (i > c && i < subtreeEnd(c)) return true;
  }
  return false;
}

function renderTocTree() {
  const box = document.getElementById('bk-toc-tree');
  if (!box) return;
  box.innerHTML = '';
  tocNodes.forEach((n, i) => {
    if (isHidden(i)) return;
    const row = document.createElement('div');
    row.className = 'bk-toc-row';
    row.style.paddingLeft = (n.level * 14) + 'px';

    const tgl = document.createElement('span');
    tgl.className = 'bk-toc-tgl';
    if (isParentNode(i)) {
      tgl.innerHTML = icon(tocCollapsed.has(i) ? 'chevronRight' : 'chevronDown', 14);
      tgl.classList.add('bk-toc-tgl-on');
      tgl.addEventListener('click', () => {
        if (tocCollapsed.has(i)) tocCollapsed.delete(i); else tocCollapsed.add(i);
        renderTocTree();
      });
    }

    const cbWrap = document.createElement('label');
    cbWrap.className = 'bk-check';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = tocSelected.has(i);
    cb.addEventListener('change', () => {
      if (cb.checked) tocSelected.add(i); else tocSelected.delete(i);
      updateSelectedCount();
    });
    const box2 = document.createElement('span');
    box2.className = 'bk-check-box';
    box2.innerHTML = icon('check', 12);
    cbWrap.append(cb, box2);

    const lbl = document.createElement('span');
    lbl.className = 'bk-toc-name';
    lbl.textContent = n.name;
    lbl.addEventListener('click', () => { cb.checked = !cb.checked; cb.dispatchEvent(new Event('change')); });

    row.append(tgl, cbWrap, lbl);
    box.appendChild(row);
  });
  updateSelectedCount();
}

function updateSelectedCount() {
  const el = document.getElementById('bk-toc-count');
  if (el) el.textContent = tocSelected.size;
}

async function detectPagesForIndices(indices, onProgress) {
  const targets = await readerRequest('toc');
  if (targets.length !== tocNodes.length || targets.some((target, i) => target.index !== i)) {
    throw new Error('閱讀器目錄與下載選單不一致，請重新載入章節選單');
  }
  // 先核對書末：也藉此在定位章節前確定此書的頁碼規則。
  const lastPage = await readerLastPage();
  const map = new Map();
  for (let k = 0; k < indices.length; k++) {
    const i = indices[k];
    throwIfStopped();
    debugLog('TOC_TARGET', `目錄項目 ${i + 1}，section ${targets[i].section}`);
    const result = await readerRequest('chapter', i);
    if (result.section !== targets[i].section || !result.images?.length) {
      throw new Error(`目錄項目 ${i + 1} 的目標與實際書頁不一致`);
    }
    addReaderImages(result);
    const pg = Math.min(...result.images.map(item => item.page));
    debugLog('TOC_RESULT', `目錄項目 ${i + 1}，起始頁 ${pg}，已核對 section ${result.section}`);
    map.set(i, pg);
    if (onProgress) onProgress(k + 1, indices.length, tocNodes[i].name, pg);
  }
  map.set(tocNodes.length, lastPage);
  return map;
}

async function readerLastPage() {
  const last = await readerRequest('lastPage');
  addReaderImages(last);
  const lastPage = Math.max(...last.images.map(item => item.page));
  if (!Number.isFinite(lastPage)) throw new Error('無法確認書末頁碼');
  debugLog('BOOK_END', `書末第 ${lastPage} 頁，已核對 section ${last.section}`);
  return lastPage;
}

// 閱讀器 `page` 定位只接受已核對的 spine 對應；比照章節偵測，先核對書末與第一個目錄目標。
// 依 spine 順序編頁的書不需要額外的對應。
async function seedReaderPages(lastPage) {
  if (lastPage == null) lastPage = await readerLastPage();
  const targets = spineNumbering ? [] : await readerRequest('toc');
  if (targets.length) {
    const first = await readerRequest('chapter', targets[0].index);
    if (first.section !== targets[0].section) throw new Error('目錄項目 1 的目標與實際書頁不一致');
    addReaderImages(first);
  }
  return lastPage;
}
