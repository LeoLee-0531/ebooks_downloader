// ---------- 面板外觀與掛載（擴充套件）----------
// 浮動按鈕與面板外框：位置與顯示屬性加上 !important，避免閱讀器頁面的樣式蓋過。其餘樣式見 src/shared/panel-ui.js。
const PANEL_FRAME_CSS = `
  #bk-fab {
    position:fixed!important;bottom:24px!important;right:24px!important;z-index:2147483647!important;
    width:56px!important;height:56px!important;border-radius:50%!important;background:#171717!important;color:#fff!important;
    border:none!important;cursor:pointer!important;box-shadow:0 6px 20px rgba(0,0,0,.18)!important;
    display:flex!important;align-items:center!important;justify-content:center!important;
    visibility:visible!important;opacity:1!important;overflow:visible!important;
    transition:transform .15s, background .15s;
  }
  #bk-fab:hover{background:#000!important;transform:translateY(-1px)}
  #bk-fab:active{transform:scale(.94)}
  #bk-panel {
    position:fixed!important;bottom:92px!important;right:24px!important;z-index:2147483646!important;
    width:400px;max-width:calc(100vw - 32px);max-height:84vh;overflow-y:auto;
    background:#fff;color:#171717;border:1px solid #e5e5e5;
    border-radius:16px;padding:18px;
    font-family:"Plus Jakarta Sans",-apple-system,"Segoe UI","PingFang TC",sans-serif;
    font-size:15px;line-height:1.55;box-shadow:0 12px 40px rgba(0,0,0,.14);display:none;
  }`;

function injectPanelStyle(css) {
  const style = document.createElement('style');
  style.id = 'bk-style';
  style.textContent = css;
  document.documentElement.appendChild(style);
}

// 掛在 <html> 下：閱讀器清空 body 時面板不會一起消失（另見下方 SPA 重新注入）。
function mountPanelElement(el) {
  document.documentElement.appendChild(el);
}

// 文字 EPUB 沒有固定頁碼：停用結束頁並隱藏手動頁碼。
function adaptPanelToBook() {
  if (/_reflowable(?:_|$)/.test(new URLSearchParams(window.location.search).get('book_uni_id') || '')) {
    const endInput = document.getElementById('bk-whole-end');
    endInput.disabled = true;
    endInput.placeholder = '文字電子書會依內容自動分頁';
    document.querySelector('.bk-adv').style.display = 'none';
  }
}
