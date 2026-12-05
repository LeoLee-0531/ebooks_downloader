// ---------- 圖片與 API 請求（腳本：GM_xmlhttpRequest，比照擴充套件背景程式的白名單）----------
function fetchImage(url) {
  // 比照擴充套件背景程式：只請求 https 書頁圖片主機。
  if (parseUrl(url)?.origin !== IMAGE_ORIGIN) {
    return Promise.reject(Object.assign(new Error('圖片網址不在允許範圍'), { status: 0 }));
  }
  return new Promise((resolve, reject) => {
    GM_xmlhttpRequest({
      method: 'GET', url, responseType: 'arraybuffer',
      timeout: IMAGE_REQUEST_MS,
      onload: (r) => r.status === 200 ? resolve(r.response) : reject(Object.assign(new Error(`HTTP ${r.status}`), { status: r.status })),
      onerror: () => reject(new Error('網路錯誤')),
      ontimeout: () => reject(new Error('圖片請求逾時')),
    });
  });
}

// ---------- API 自動偵測 ----------
function gmGet(url) {
  const target = parseUrl(url);
  if (target?.origin !== API_ORIGIN || !API_PATHS.has(target.pathname)) return Promise.reject(new Error('request failed'));
  return new Promise((resolve, reject) => {
    GM_xmlhttpRequest({
      method: 'GET', url,
      headers: { 'Accept': 'application/json' },
      timeout: 15000,
      onload: r => {
        try { resolve(JSON.parse(r.responseText)); }
        catch (e) { reject(e); }
      },
      onerror: () => reject(new Error('request failed')),
      ontimeout: () => reject(new Error('request failed')),
    });
  });
}

// 下載連結會組成圖片網址：只接受 https 書頁圖片主機。
function acceptDownloadLink(link) {
  if (parseUrl(link)?.origin === IMAGE_ORIGIN) return true;
  debugLog('API_LINK_REJECTED', '下載連結不在允許的圖片主機，已忽略');
  return false;
}
