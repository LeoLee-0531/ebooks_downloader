(function (root) {
  'use strict';
  const family = value => String(value).trim().replace(/^["']|["']$/g, '').toLowerCase();
  function needed(face, used, text) {
    const name = family(face.getPropertyValue('font-family'));
    if (!used.has(name)) return false;
    const ranges = face.getPropertyValue('unicode-range');
    if (!ranges) return true;
    const intervals = ranges.split(',').map(part => {
      const match = part.trim().match(/^U\+([0-9A-F?]+)(?:-([0-9A-F]+))?$/i);
      if (!match) throw new Error('字型 unicode-range 格式不相容');
      return [parseInt(match[1].replace(/\?/g, '0'),16),parseInt(match[2] || match[1].replace(/\?/g,'F'),16)];
    });
    return [...text].some(char => intervals.some(([start,end]) => char.codePointAt(0) >= start && char.codePointAt(0) <= end));
  }
  async function pool(items, action, concurrency = 4) {
    let next = 0;
    const results = new Array(items.length);
    await Promise.all(Array.from({length:Math.min(concurrency,items.length)},async()=>{
      while(next < items.length) { const i=next++;results[i]=await action(items[i],i); }
    }));
    return results;
  }
  const api = { family, needed, pool };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.booksReflowFonts = api;
})(typeof window === 'undefined' ? this : window);
