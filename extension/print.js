(async function () {
  'use strict';
  const id = new URLSearchParams(location.search).get('id');
  const send = async (type, extra = {}) => {
    const result = await chrome.runtime.sendMessage({ type, id, ...extra });
    if (!result?.ok) throw new Error(result?.error || '文字 PDF 排版工作未回應');
    return result;
  };
  // Only data: images may keep a link attribute (SVG <image> uses href and xlink:href); <use> may point inside the document.
  const keepAttribute = (el, name, value) => {
    if (name === 'href' || name === 'xlink:href') return (el.localName === 'image' && /^\s*data:/i.test(value)) || (el.localName === 'use' && value.startsWith('#'));
    if (name === 'src') return /^\s*(?:data|blob):/i.test(value);
    return !/^on/i.test(name) && !['srcset','action','formaction','ping','background','poster'].includes(name);
  };
  try {
    const info = await send('REFLOW_DOCUMENT');
    const chunks = [];
    for (let i = 0; i < info.count; i++) chunks.push((await send('REFLOW_DOCUMENT', { index: i })).data);
    const sections = JSON.parse(chunks.join(''));
    if (!Array.isArray(sections) || !sections.length) throw new Error('排版章節為空');
    // 直排 must be on the document root: a vertical section inside a horizontal root is an orthogonal
    // flow that overflows sideways instead of paginating. One PDF uses the first section's mode.
    const writingMode = sections[0].writingMode;
    if (writingMode === 'vertical-rl' || writingMode === 'vertical-lr') document.documentElement.dataset.writingMode = writingMode;
    const root = document.getElementById('book');
    let textLength = 0, images = 0;
    for (const item of sections) {
      const section = document.createElement('section'); section.className = 'book-section';
      const parsed = new DOMParser().parseFromString(item.html, 'text/html');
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
      if (item.fonts) {
        if (!booksReflowPlan.fontFacesOnly(item.fonts)) throw new Error('字型樣式含有 @font-face 以外的內容，已停止排版');
        const style = document.createElement('style'); style.textContent = item.fonts; section.appendChild(style);
      }
      section.append(...parsed.body.childNodes);
      textLength += section.textContent.length - (item.fonts?.length || 0);
      images += section.querySelectorAll('img,image').length;
      root.appendChild(section);
    }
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
      await document.fonts.ready;
      loadingStage = '圖片';
      // complete + intrinsic dimensions confirm image loading. Page.printToPDF performs
      // decoding for its own render; do not gate it on a screen-presentation decode promise.
      await Promise.all([...printImages.map(waitImage), ...svgLoads]);
      // Background print tabs may never receive animation frames. Native printing does
      // its own layout; force final metrics here without waiting for a visible paint.
      root.getBoundingClientRect();
    };
    let timer;
    try { await Promise.race([loaded(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`列印${loadingStage}載入逾時${loadingStage === '圖片' ? `：${imageState()}` : ''}`)), 20000); })]); }
    finally { clearTimeout(timer); }
    await send('REFLOW_RENDER_READY', { textLength, images, sections: sections.length });
  } catch (error) {
    document.getElementById('book').textContent = `PDF 排版失敗：${error.message}`;
    await send('REFLOW_RENDER_READY', { error: error.message }).catch(() => {});
  }
})();
