// ---------- 面板外觀與掛載（腳本）----------
// 浮動按鈕與面板外框；其餘樣式見 src/shared/panel-ui.js。
const PANEL_FRAME_CSS = `
  #bk-fab {
    position:fixed;bottom:24px;right:24px;z-index:2147483647;
    width:56px;height:56px;border-radius:50%;background:#171717;color:#fff;
    border:none;cursor:pointer;box-shadow:0 6px 20px rgba(0,0,0,.18);
    display:flex;align-items:center;justify-content:center;transition:transform .15s, background .15s;
  }
  #bk-fab:hover{background:#000;transform:translateY(-1px)}
  #bk-fab:active{transform:scale(.94)}
  #bk-panel {
    position:fixed;bottom:92px;right:24px;z-index:2147483646;
    width:400px;max-width:calc(100vw - 32px);max-height:84vh;overflow-y:auto;
    background:#fff;color:#171717;border:1px solid #e5e5e5;
    border-radius:16px;padding:18px;
    font-family:"Plus Jakarta Sans",-apple-system,"Segoe UI","PingFang TC",sans-serif;
    font-size:15px;line-height:1.55;box-shadow:0 12px 40px rgba(0,0,0,.14);display:none;
  }`;

function injectPanelStyle(css) {
  GM_addStyle(css);
}

function mountPanelElement(el) {
  document.body.appendChild(el);
}

// 腳本不支援文字 EPUB，面板不需依書籍調整（工作開始時才拒絕）。
function adaptPanelToBook() {}
