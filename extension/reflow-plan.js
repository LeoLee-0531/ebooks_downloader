(function (root) {
  'use strict';
  function anchor(target) {
    const hash = String(target || '').indexOf('#');
    return hash < 0 ? '' : decodeURIComponent(String(target).slice(hash + 1));
  }
  function range(start, end, sections) {
    const first = sections.indexOf(start.section);
    const last = end ? sections.indexOf(end.section) : sections.length;
    if (first < 0 || last < 0 || last < first) throw new Error('文字 EPUB 章節順序無效');
    const startAnchor = anchor(start.target), endAnchor = end ? anchor(end.target) : '';
    const stop = end && endAnchor ? last + 1 : last;
    if (stop <= first || (first === last && startAnchor === endAnchor)) throw new Error('同一內容章節缺少不同的錨點，無法確認章節範圍');
    return sections.slice(first, stop).map((section, i, list) => ({
      section, startAnchor: i === 0 ? startAnchor : '',
      endAnchor: end && i === list.length - 1 && section === end.section ? endAnchor : '',
    }));
  }
  // The fonts CSS applies to the whole print document: only @font-face blocks whose URLs are data:.
  // Shared by content.js (asks the user) and print.js (rejects as the last line of defence).
  function fontFacesOnly(css) {
    return /^\s*(?:@font-face\s*\{[^{}]*\}\s*)*$/i.test(css) && !css.includes('\\') &&
      [...css.matchAll(/url\(\s*["']?/gi)].every(match => css.startsWith('data:', match.index + match[0].length));
  }
  const api = { range, fontFacesOnly };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.booksReflowPlan = api;
})(typeof window === 'undefined' ? this : window);
