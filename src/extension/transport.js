// ---------- 背景 service worker fetch 代理 ----------
// 內容腳本在 MV3 無法跨來源 fetch，改由背景代理（host_permissions 解除 CORS）
function bgSend(message) {
  return new Promise((resolve, reject) => {
    if (!chrome.runtime?.id) { reject(new Error('extension context invalidated')); return; }
    try {
      chrome.runtime.sendMessage(message, (res) => {
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        else resolve(res || {});
      });
    } catch (e) { reject(e); }
  });
}

function b64ToBytes(b64) {
  const bin = atob(b64);
  const len = bin.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function bytesToB64(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

async function fetchImage(url) {
  const r = await bgSend({ type: 'FETCH_IMG', url });
  if (!r.ok) {
    const error = new Error(r.status ? `HTTP ${r.status}` : (r.error || '網路錯誤或擴充套件無法連線'));
    error.status = r.status || 0;
    throw error;
  }
  return b64ToBytes(r.b64);
}

async function gmGet(url) {
  const r = await bgSend({ type: 'GM_GET', url });
  if (!r.ok) throw new Error('request failed');
  return r.json;
}

// 擴充套件接受 API 回傳的任何下載連結：圖片請求由 background.js 的 FETCH_IMG 只送往書頁圖片主機。
// （腳本在這裡就拒絕其他主機的連結，見 src/userscript/transport.js。）
function acceptDownloadLink() {
  return true;
}
