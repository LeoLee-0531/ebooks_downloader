// ---------- 文字 EPUB：腳本不支援（列印分頁需要擴充套件才有的 debugger 權限）----------
const REFLOW_UNSUPPORTED = '腳本不支援文字 EPUB（重新排版書），請改用 Chrome 擴充套件';
const REFLOW_MANUAL_UNSUPPORTED = REFLOW_UNSUPPORTED;
// 每個工作都先送 `info`：讓閱讀器端清除前一次的定位失敗狀態，並拒絕腳本不支援的文字 EPUB。
function requireSupportedBook(info) {
  if (info.mode === 'reflowable') throw new Error(REFLOW_UNSUPPORTED);
  return info;
}
function downloadReflowBook() {
  throw new Error(REFLOW_UNSUPPORTED);
}
function downloadReflowToc() {
  throw new Error(REFLOW_UNSUPPORTED);
}
