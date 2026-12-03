// Synthetic fixture exercises the production export and print DOM code in real Chrome.
const source = document.getElementById('source');
source.srcdoc = `<!doctype html><html><head><meta charset="utf-8"><style>
body { font: 18px/1.8 serif; width:600px; column-width:600px; column-gap:30px; }
h1 {color:#234e70;} p {text-indent:2em;} em {color:#9d2929;}
</style></head><body><p>不應納入的前文</p><h1 id="start">中文章節排版測試</h1>
<p>保留中文、標點、<em>強調文字</em>與段落縮排。</p><img width="160" height="80" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jN1sAAAAASUVORK5CYII=">
${Array.from({length:120},(_,i)=>`<p>正文段落 ${i+1}：這是一份自行建立的中文測試內容，用來檢查長章節是否保留全部文字，並由瀏覽器依紙張大小自動分頁。</p>`).join('')}
<h1 id="end">下一章</h1><p>不應納入的後文</p><script>void 0;<\/script></body></html>`;
document.getElementById('run').addEventListener('click',async()=>{
  try {
    const exported = await window.booksExportReflowDocument(source.contentDocument);
    const data = JSON.stringify([{...exported,startAnchor:'start',endAnchor:'end'}]);
    source.remove(); document.getElementById('run').remove();
    window.chrome = {runtime:{sendMessage:async msg=>{
      if(msg.type==='REFLOW_DOCUMENT')return msg.index==null?{ok:true,count:1}:{ok:true,data};
      if(msg.type==='REFLOW_RENDER_READY') {
        const root=document.getElementById('book');
        const valid=!msg.error && !root.textContent.includes('不應納入') && root.querySelectorAll('p').length===121 && root.querySelectorAll('script').length===0;
        document.getElementById('result').textContent=valid?`測試通過：${msg.textLength} 字元，${msg.images} 張圖片，120 個正文段落，錨點切分正確`:`測試失敗：${msg.error||root.querySelectorAll('p').length}`;
        return {ok:true};
      }
      throw new Error('未知測試訊息');
    }}};
    const script=document.createElement('script');script.src='../extension/print.js';document.body.appendChild(script);
  } catch(error) {document.getElementById('result').textContent=`測試失敗：${error.message}`;}
});
