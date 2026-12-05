// ---------- 圖片收集（備援） ----------
const captured = new Map(); // pageNum → url
// 圖片檔名不含頁碼的書由閱讀器依 spine 順序編頁（第 1 頁＝section 0），網址只取自閱讀器核對結果。
let spineNumbering = false;
const READER_IMG_RE = /^https:\/\/streaming-ebook\.books\.com\.tw\/[^\s"'<>?#]+\.(?:jpe?g|png)(?:[?#][^\s"'<>]*)?$/i;

// ---------- API 偵測快取 ----------
let apiLink = null;
let apiToken = null;
let apiBookTitle = null;
let resolvedTemplate = null;

// 目錄樹狀態
let tocNodes = [];
const tocCollapsed = new Set();
const tocSelected = new Set();
