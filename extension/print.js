(async function () {
  'use strict';
  // Book content goes into this document later. Take the document objects first: an element with a `name`
  // (or an <object> with an `id`) would otherwise shadow document.fonts, document.documentElement and the like.
  const html = document.documentElement, head = document.head, fonts = document.fonts, root = document.getElementById('book');
  const parser = new DOMParser(), createElement = document.createElement.bind(document);
  // Fonts and images get 20 s, plus 250 ms per MiB of section data (reflow-print.js waits longer for the whole page).
  const RESOURCE_WAIT_MS = 20000, RESOURCE_PER_MIB_MS = 250;
  const id = new URLSearchParams(location.search).get('id');
  const send = async (type, extra = {}) => {
    const result = await chrome.runtime.sendMessage({ type, id, ...extra });
    if (!result?.ok) throw new Error(result?.error || '文字 PDF 排版工作未回應');
    return result;
  };
  // Only data: images may keep a link attribute (SVG <image> uses href and xlink:href); <use> may point inside the document.
  // `name` is dropped so no element becomes a named property of `document`.
  const keepAttribute = (el, name, value) => {
    if (name === 'href' || name === 'xlink:href') return (el.localName === 'image' && /^\s*data:/i.test(value)) || (el.localName === 'use' && value.startsWith('#'));
    if (name === 'src') return /^\s*(?:data|blob):/i.test(value);
    return !/^on/i.test(name) && !['srcset','action','formaction','ping','background','poster','name'].includes(name);
  };
  // The worker calls this before printing, with the viewport set to one page area and print media emulated.
  // Chrome clips what extends past the page across the axis pages do not advance along. A block whose writing
  // mode is orthogonal to its parent cannot be split across pages: one larger than a page is clipped, and one
  // whose lines fill the page wraps against Chrome's print-time size instead, printing one block per page.
  globalThis.booksPrintOverflow = () => {
    const slack = 2;
    html.style.overflow = 'hidden'; // scrollbars would take part of the emulated page
    try {
      const width = html.clientWidth, height = html.clientHeight;
      const vertical = mode => mode.startsWith('vertical');
      if (html.dataset.writingMode ? html.scrollHeight > height + slack : html.scrollWidth > width + slack) {
        return `內容超出紙張（${html.scrollWidth}×${html.scrollHeight}，紙張 ${width}×${height}）`;
      }
      for (const el of root.querySelectorAll('*')) {
        const style = getComputedStyle(el), own = vertical(style.writingMode);
        if (['none', 'inline', 'contents'].includes(style.display) || own === vertical(getComputedStyle(el.parentElement).writingMode)) continue;
        const box = el.getBoundingClientRect();
        if ((own ? box.height : box.width) >= (own ? height : width) - slack || box.width > width + slack || box.height > height + slack ||
            el.scrollWidth > el.clientWidth + slack || el.scrollHeight > el.clientHeight + slack) {
          return `section ${el.closest('.book-section')?.dataset.section ?? '?'} 含有無法分頁的直橫混排區塊（${Math.round(box.width)}×${Math.round(box.height)}，紙張 ${width}×${height}）`;
        }
      }
      return '';
    } finally { html.style.overflow = ''; }
  };
  try {
    // One JSON line per section (content.js): the whole book is never joined into one string.
    const info = await send('REFLOW_DOCUMENT');
    const sections = [];
    let parts = [], dataLength = 0;
    for (let i = 0; i < info.count; i++) {
      const chunk = (await send('REFLOW_DOCUMENT', { index: i })).data;
      dataLength += chunk.length;
      let start = 0, end;
      while ((end = chunk.indexOf('\n', start)) >= 0) {
        parts.push(chunk.slice(start, end));
        sections.push(JSON.parse(parts.join('')));
        parts = []; start = end + 1;
      }
      if (start < chunk.length) parts.push(chunk.slice(start));
    }
    if (parts.length) throw new Error('排版資料不完整');
    if (!sections.length || sections.some(item => !item || typeof item !== 'object')) throw new Error('排版章節為空');
    // 直排 must be on the document root: Chrome prints a section whose writing mode is orthogonal to the root
    // as one page and clips the rest. A 直排 book's cover and illustration sections are often horizontal, so the
    // root takes the mode carrying the most text, and sections in another mode are laid out in the root's mode.
    const modeOf = item => item.writingMode === 'vertical-rl' || item.writingMode === 'vertical-lr' ? item.writingMode : 'horizontal-tb';
    const modeText = new Map();
    let textLength = 0, images = 0;
    for (const item of sections) {
      const section = createElement('section'); section.className = 'book-section';
      const parsed = parser.parseFromString(item.html, 'text/html');
      parsed.querySelectorAll('script,noscript,style,link,meta,iframe,object,embed,form,animate,animateMotion,animateTransform,set').forEach(el => el.remove());
      for (const el of parsed.body.querySelectorAll('*')) for (const attr of [...el.attributes]) {
        if (!keepAttribute(el, attr.name.toLowerCase(), attr.value)) el.removeAttribute(attr.name);
      }
      // Crop at actual EPUB fragment anchors when two TOC entries share one section.
      if (item.endAnchor) {
        const anchor = parsed.getElementById(item.endAnchor);
        if (!anchor) throw new Error('章節結束錨點不存在，已停止避免內容重複');
        const range = parsed.createRange(); range.setStartBefore(anchor); range.setEnd(parsed.body, parsed.body.childNodes.length); range.deleteContents();
      }
      if (item.startAnchor) {
        const anchor = parsed.getElementById(item.startAnchor);
        if (!anchor) throw new Error('章節起始錨點不存在，已停止避免內容缺漏');
        const range = parsed.createRange(); range.setStart(parsed.body, 0); range.setEndBefore(anchor); range.deleteContents();
      }
      // A TOC entry often starts at an anchor at the top of the next section; what is left before it is
      // empty and would only print as a blank page. Its fonts still apply to the following sections.
      // The exporter writes CSS background images into the style attribute: such an element is content.
      const empty = (item.startAnchor || item.endAnchor) && !parsed.body.textContent.trim() &&
        !parsed.body.querySelector('img,image,svg,video,canvas,table,hr,[style*="background-image"]');
      if (item.fonts) {
        if (!booksReflowPlan.fontFacesOnly(item.fonts)) throw new Error('字型樣式含有 @font-face 以外的內容，已停止排版');
        const style = createElement('style'); style.textContent = item.fonts;
        (empty ? head : section).appendChild(style);
      }
      if (empty) continue;
      section.dataset.mode = modeOf(item); section.dataset.section = String(item.section);
      section.append(...parsed.body.childNodes);
      const length = section.textContent.length - (item.fonts?.length || 0);
      textLength += length;
      modeText.set(section.dataset.mode, (modeText.get(section.dataset.mode) || 0) + length);
      images += section.querySelectorAll('img,image').length;
      root.appendChild(section);
    }
    let writingMode = modeOf(sections[0]);
    for (const [mode, length] of modeText) if (length > (modeText.get(writingMode) || 0)) writingMode = mode;
    if (writingMode !== 'horizontal-tb') html.dataset.writingMode = writingMode;
    for (const section of root.children) if (section.dataset.mode !== writingMode) section.dataset.forcedMode = '';
    // SVG <image> has no complete/naturalWidth; attach load/error now, before any await, so a
    // load that finishes early is not missed. The 20 s cap below still bounds the wait.
    const svgLoads = [...root.querySelectorAll('image')]
      .filter(image => image.getAttribute('href') || image.getAttribute('xlink:href'))
      .map((image, index) => {
        const settled = new Promise((resolve, reject) => {
          image.addEventListener('load', () => resolve(), { once: true });
          image.addEventListener('error', () => reject(new Error(`列印 SVG 圖片 #${index + 1} 載入失敗`)), { once: true });
        });
        settled.catch(() => {});
        return settled;
      });
    let loadingStage = '字型';
    const printImages = [...root.querySelectorAll('img')];
    // Reading-mode lazy loading must not survive into a background print document.
    for (const img of printImages) img.loading = 'eager';
    const imageState = () => printImages.map((img, index) => {
      const src = img.getAttribute('src') || '';
      const source = src.startsWith('data:') ? `data:${src.length}字元` : src.startsWith('blob:') ? 'blob' : src ? '外部網址' : '無來源';
      return `#${index + 1} complete=${img.complete} size=${img.naturalWidth}×${img.naturalHeight} loading=${img.loading} source=${source}`;
    }).join('；');
    const waitImage = (img, index) => new Promise((resolve, reject) => {
      const cleanup = () => { img.removeEventListener('load', loaded); img.removeEventListener('error', failed); };
      const loaded = () => {
        cleanup();
        if (img.naturalWidth > 0) resolve();
        else reject(new Error(`列印圖片 #${index + 1} 無有效尺寸：${imageState()}`));
      };
      const failed = () => { cleanup(); reject(new Error(`列印圖片 #${index + 1} 載入失敗：${imageState()}`)); };
      img.addEventListener('load', loaded, { once: true });
      img.addEventListener('error', failed, { once: true });
      if (img.complete) loaded();
    });
    const loaded = async () => {
      // Trigger layout before reading fonts.ready so newly inserted text requests its fonts.
      root.getBoundingClientRect();
      await fonts.ready;
      loadingStage = '圖片';
      // complete + intrinsic dimensions confirm image loading. Page.printToPDF performs
      // decoding for its own render; do not gate it on a screen-presentation decode promise.
      await Promise.all([...printImages.map(waitImage), ...svgLoads]);
      // Background print tabs may never receive animation frames. Native printing does
      // its own layout; force final metrics here without waiting for a visible paint.
      root.getBoundingClientRect();
    };
    let timer;
    const waitMs = RESOURCE_WAIT_MS + Math.floor(dataLength / (1024 * 1024)) * RESOURCE_PER_MIB_MS;
    try { await Promise.race([loaded(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`列印${loadingStage}載入逾時${loadingStage === '圖片' ? `：${imageState()}` : ''}`)), waitMs); })]); }
    finally { clearTimeout(timer); }
    await send('REFLOW_RENDER_READY', { textLength, images, sections: sections.length });
  } catch (error) {
    root.textContent = `PDF 排版失敗：${error.message}`;
    await send('REFLOW_RENDER_READY', { error: error.message }).catch(() => {});
  }
})();
