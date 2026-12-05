// Runs in MAIN world, on already authorised reader content only.
window.booksExportReflowDocument = async function (doc, notify) {
  'use strict';
  notify = notify || (() => {});
  if (!doc?.body) throw new Error('文字章節尚未載入');
  // reader-bridge.js budgets EXPORT_MS for this whole call; one resource request gets RESOURCE_MS of it.
  const EXPORT_MS = 35000, FONTS_READY_MS = 15000, RESOURCE_MS = 12000;
  const controller = new AbortController();
  let rejectExport;
  const expired = new Promise((_, reject) => { rejectExport = reject; });
  const totalTimer = setTimeout(() => {
    const error = new Error(`文字章節匯出逾時（${EXPORT_MS / 1000} 秒）`);
    controller.abort(error); rejectExport(error);
  }, EXPORT_MS);
  const execute = async () => {
  const deadline = promise => Promise.race([promise, new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error('章節資源載入逾時')), FONTS_READY_MS);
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
      const timer = setTimeout(() => request.abort(new Error(`章節資源請求逾時（${RESOURCE_MS / 1000} 秒）`)), RESOURCE_MS);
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
  // url("a)b.png") must not end at the ) inside the quoted URL.
  const cssUrls = css => [...css.matchAll(/url\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^"')\s]*))\s*\)/g)]
    .map(match => ({ text: match[0], url: (match[1] ?? match[2] ?? match[3]).replace(/\\(.)/g, '$1') }));
  async function inlineUrls(css, base) {
    for (const { text, url } of cssUrls(css)) {
      const data = String(await resource(url, base)).replace(/["\\]/g, '\\$&');
      css = css.replace(text, () => `url("${data}")`);
    }
    return css;
  }
  const properties = ['font-family','font-size','font-weight','font-style','line-height','color','background-color',
    'text-align','text-indent','text-decoration','letter-spacing','word-spacing','white-space','direction','writing-mode',
    'margin-top','margin-bottom','margin-left','margin-right','padding-top','padding-bottom','padding-left','padding-right',
    'border-top','border-bottom','border-left','border-right','list-style-type','list-style-position','vertical-align','visibility',
    // 直排: 縱中橫, upright or sideways glyphs, and emphasis marks (longhands: the shorthand has no computed value).
    'text-combine-upright','text-orientation','text-emphasis-style','text-emphasis-color','text-emphasis-position'];
  // A dark reader theme paints every element light-on-dark, which is unreadable on white paper.
  // Drop only values equal to the theme's inherited colours, so author-specified colours survive.
  const view = doc.defaultView;
  const bodyStyle = view.getComputedStyle(doc.body), rootStyle = view.getComputedStyle(doc.documentElement || doc.body);
  const luminance = value => {
    const m = String(value).match(/rgba?\(([^)]*)\)/);
    const [r, g, b, a = 1] = m ? m[1].split(/[\s,/]+/).filter(Boolean).map(Number) : [];
    return m && a > 0 ? 0.2126 * r + 0.7152 * g + 0.0722 * b : null;
  };
  const bodyBackground = bodyStyle.getPropertyValue('background-color');
  const themeBackground = luminance(bodyBackground) == null ? rootStyle.getPropertyValue('background-color') : bodyBackground;
  const themeColor = bodyStyle.getPropertyValue('color');
  const darkTheme = (luminance(themeBackground) ?? 255) < 128 || (luminance(themeColor) ?? 0) > 160;
  // Pair before removal, so scripts and other excluded nodes cannot shift the matching elements.
  const sourceNodes = [doc.body, ...doc.body.querySelectorAll('*')];
  // Keep stable original-to-copy pairing until all styles have been copied.
  const paired = doc.body.cloneNode(true);
  const copies = [paired, ...paired.querySelectorAll('*')];
  const usedFamilies = new Set(), boxed = new WeakSet();
  notify(`複製 ${sourceNodes.length} 個內容元素與圖片`);
  for (let i = 0; i < sourceNodes.length; i++) {
    const original = sourceNodes[i], copy = copies[i];
    if (!copy?.style) continue;
    const computed = doc.defaultView.getComputedStyle(original);
    computed.fontFamily.split(',').forEach(name => usedFamilies.add(window.booksReflowFonts.family(name)));
    copy.removeAttribute('style');
    // The reader's dark theme sets light text on the elements themselves (body stays black), so
    // light text is also dropped unless it sits on a background the book itself painted.
    const ownBackground = computed.getPropertyValue('background-color');
    if ((luminance(ownBackground) != null && ownBackground !== themeBackground) || boxed.has(original.parentElement)) boxed.add(original);
    for (const prop of properties) {
      const value = computed.getPropertyValue(prop);
      // Emphasis marks default to the text colour, so they follow the same rule as the text.
      if (darkTheme && (prop === 'color' || prop === 'text-emphasis-color') && (value === themeColor || (!boxed.has(original) && (luminance(value) ?? 0) > 160))) continue;
      if (darkTheme && prop === 'background-color' && value === themeBackground) continue;
      copy.style.setProperty(prop, value);
    }
    if (computed.display === 'none') copy.style.display = 'none';
    // `name` would make an element a named property of the print document (DOM clobbering). An SVG <use>
    // keeps an href that points inside the document (print.js allows only those).
    const internalUse = copy.tagName.toLowerCase() === 'use';
    for (const attr of [...copy.attributes]) {
      if (attr.name === 'href' && internalUse && attr.value.startsWith('#')) continue;
      if (/^on/i.test(attr.name) || ['href','srcset','formaction','action','contenteditable','name'].includes(attr.name)) copy.removeAttribute(attr.name);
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
    if (background && background !== 'none') copy.style.backgroundImage = await inlineUrls(background);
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
    const css = await inlineUrls(rule.cssText, base);
    notify(`字型資源 ${++fontDone}/${selected.length} 已讀取`);
    return css;
  })).join('\n');
  const html = paired.innerHTML;
  if (!html.trim()) throw new Error('章節內容為空，已拒絕產生空白 PDF');
  // Only body's content is serialised, so the root's writing mode (直排 sets it on html) must travel
  // separately; print.js applies it to its own root so columns paginate instead of overflowing.
  const writingMode = bodyStyle.getPropertyValue('writing-mode') || rootStyle.getPropertyValue('writing-mode');
  notify('文字章節與資源匯出完成');
  return { html, fonts, textLength: paired.textContent.length, images: paired.querySelectorAll('img,image').length,
    writingMode: ['horizontal-tb', 'vertical-rl', 'vertical-lr'].includes(writingMode) ? writingMode : 'horizontal-tb' };
  };
  try { return await Promise.race([execute(), expired]); }
  finally { clearTimeout(totalTimer); controller.abort(); }
};
