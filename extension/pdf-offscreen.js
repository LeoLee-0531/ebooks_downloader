const pdfBuffers = new Map();
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  // Only the service worker drives PDF buffers; content scripts (sender.tab) are ignored.
  if (msg?.target !== 'books-pdf-offscreen' || sender.tab) return false;
  try {
    if (msg.action === 'start') {
      if (pdfBuffers.has(msg.id)) throw new Error('重複的 PDF 傳輸');
      pdfBuffers.set(msg.id, { chunks: [], bytes: 0, expected: msg.bytes });
      reply({ ok: true });
    } else if (msg.action === 'chunk') {
      const entry = pdfBuffers.get(msg.id);
      if (!entry || entry.url || msg.index !== entry.chunks.length) throw new Error('PDF 分段順序錯誤');
      const binary = atob(msg.b64);
      const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
      entry.chunks.push(bytes); entry.bytes += bytes.length;
      if (entry.expected != null && entry.bytes > entry.expected) throw new Error('PDF 分段大小超出預期');
      reply({ ok: true });
    } else if (msg.action === 'finish') {
      const entry = pdfBuffers.get(msg.id);
      if (!entry || entry.bytes !== (entry.expected ?? msg.bytes)) throw new Error('PDF 分段不完整');
      entry.url = URL.createObjectURL(new Blob(entry.chunks, { type: 'application/pdf' }));
      entry.chunks = [];
      reply({ ok: true, url: entry.url, bytes: entry.bytes });
    } else if (msg.action === 'release') {
      const entry = pdfBuffers.get(msg.id);
      if (entry?.url) URL.revokeObjectURL(entry.url);
      pdfBuffers.delete(msg.id);
      reply({ ok: true });
    } else throw new Error('不支援的 PDF 傳輸操作');
  } catch (error) { reply({ ok: false, error: error.message }); }
  return false;
});
