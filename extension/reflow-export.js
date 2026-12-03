// Runs in MAIN world, on already authorised reader content only.
window.booksExportReflowDocument = async function (doc, notify) {
  'use strict';
  notify = notify || (() => {});
  if (!doc?.body) throw new Error('文字章節尚未載入');
  const controller = new AbortController();
  let rejectExport;
  const expired = new Promise((_, reject) => { rejectExport = reject; });
  const totalTimer = setTimeout(() => {
    const error = new Error('文字章節匯出逾時（35 秒）');
    controller.abort(error); rejectExport(error);
  }, 35000);
  const execute = async () => {
  const deadline = promise => Promise.race([promise, new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error('章節資源載入逾時')), 15000);
    promise.finally(() => clearTimeout(timer)).catch(() => {});
  })]);
  notify('等待目前章節的字型');
  await deadline(doc.fonts?.ready || Promise.resolve());
  const cache = new Map();
  async function resource(url, base = doc.baseURI) {
    if (!url || url.startsWith('data:')) return url;
    const resolved = new URL(url, base).href;
    if (!cache.has(resolved)) cache.set(resolved, (async () => {
      controller.signal.throwIfAborted();
      const request = new AbortController();
      const abort = () => request.abort(controller.signal.reason);
      controller.signal.addEventListener('abort', abort, { once: true });
      const timer = setTimeout(() => request.abort(new Error('章節資源請求逾時（12 秒）')), 12000);
      try {
      const response = await fetch(resolved, { credentials: 'include', signal: request.signal });
      if (!response.ok) throw new Error(`章節資源 HTTP ${response.status}`);
      const blob = await response.blob();
      return await new Promise((resolve, reject) => {
        const reader = new FileReader(); reader.onload = () => resolve(reader.result);
        const stop = () => { reader.abort(); reject(request.signal.reason); };
        request.signal.addEventListener('abort', stop, { once: true });
        reader.onloadend = () => request.signal.removeEventListener('abort', stop);
        reader.onerror = () => reject(new Error('章節資源讀取失敗')); reader.readAsDataURL(blob);
      });
      } finally { clearTimeout(timer); controller.signal.removeEventListener('abort', abort); }
    })());
    return cache.get(resolved);
  }
  const properties = ['font-family','font-size','font-weight','font-style','line-height','color','background-color',
    'text-align','text-indent','text-decoration','letter-spacing','word-spacing','white-space','direction','writing-mode',
    'margin-top','margin-bottom','margin-left','margin-right','padding-top','padding-bottom','padding-left','padding-right',
    'border-top','border-bottom','border-left','border-right','list-style-type','list-style-position','vertical-align'];
  // Pair before removal, so scripts and other excluded nodes cannot shift the matching elements.
  const sourceNodes = [doc.body, ...doc.body.querySelectorAll('*')];
  // Keep stable original-to-copy pairing until all styles have been copied.
  const paired = doc.body.cloneNode(true);
  const copies = [paired, ...paired.querySelectorAll('*')];
  const usedFamilies = new Set();
  notify(`複製 ${sourceNodes.length} 個內容元素與圖片`);
  for (let i = 0; i < sourceNodes.length; i++) {
    const original = sourceNodes[i], copy = copies[i];
    if (!copy?.style) continue;
    const computed = doc.defaultView.getComputedStyle(original);
    computed.fontFamily.split(',').forEach(name => usedFamilies.add(window.booksReflowFonts.family(name)));
    copy.removeAttribute('style');
    for (const prop of properties) copy.style.setProperty(prop, computed.getPropertyValue(prop));
    if (computed.display === 'none') copy.style.display = 'none';
    for (const attr of [...copy.attributes]) {
      if (/^on/i.test(attr.name) || ['href','srcset','formaction','action','contenteditable'].includes(attr.name)) copy.removeAttribute(attr.name);
    }
    if (copy.tagName.toLowerCase() === 'img') {
      const url = original.currentSrc || original.src;
      if (url) copy.setAttribute('src', await resource(url));
      copy.style.maxWidth = '100%'; copy.style.height = 'auto';
    }
    if (copy.tagName.toLowerCase() === 'image') {
      const url = original.getAttribute('href') || original.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
      if (url) { const data = await resource(url); copy.setAttribute('href', data); copy.setAttributeNS('http://www.w3.org/1999/xlink','xlink:href',data); }
    }
    const background = computed.backgroundImage;
    if (background && background !== 'none') {
      let replaced = background;
      for (const match of background.matchAll(/url\(["']?([^"')]+)["']?\)/g)) replaced = replaced.replace(match[0], `url("${await resource(match[1])}")`);
      copy.style.backgroundImage = replaced;
    }
  }
  paired.querySelectorAll('script,noscript,style,link,meta,iframe,object,embed,form').forEach(el => el.remove());
  paired.removeAttribute('style'); // Reader columns/viewport must not constrain print pagination.
  const faces = [];
  function collectFonts(rules, base) {
    for (const rule of rules) {
      if (rule.type === 5) {
        faces.push({ rule, base });
      } else if (rule.cssRules) collectFonts(rule.cssRules, base);
    }
  }
  for (const sheet of doc.styleSheets) {
    let rules;
    try { rules = sheet.cssRules; } catch { throw new Error('無法讀取章節字型樣式，已停止以避免缺字'); }
    collectFonts(rules, sheet.href || doc.baseURI);
  }
  const selected = faces.filter(({rule}) => window.booksReflowFonts.needed(rule.style,usedFamilies,paired.textContent));
  notify(`字型樣式共 ${faces.length} 項，本章需 ${selected.length} 項`);
  let fontDone = 0;
  const fonts = (await window.booksReflowFonts.pool(selected,async ({rule,base}) => {
    let css = rule.cssText;
    for (const match of css.matchAll(/url\(["']?([^"')]+)["']?\)/g)) css = css.replace(match[0], `url("${await resource(match[1], base)}")`);
    notify(`字型資源 ${++fontDone}/${selected.length} 已讀取`);
    return css;
  })).join('\n');
  const html = paired.innerHTML;
  if (!html.trim()) throw new Error('章節內容為空，已拒絕產生空白 PDF');
  notify('文字章節與資源匯出完成');
  return { html, fonts, textLength: paired.textContent.length, images: paired.querySelectorAll('img,image').length };
  };
  try { return await Promise.race([execute(), expired]); }
  finally { clearTimeout(totalTimer); controller.abort(); }
};
