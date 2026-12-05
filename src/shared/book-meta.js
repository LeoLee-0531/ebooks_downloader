async function fetchBookMeta() {
  const params = new URLSearchParams(window.location.search);
  const bookId = params.get('book_uni_id');
  if (!bookId) return;

  try {
    const data = await gmGet(
      `https://appapi-ebook.books.com.tw/V1.7/CMSAPIApp/BookInfo?book_uni_id=${encodeURIComponent(JSON.stringify([bookId]))}`
    );
    const info = data?.records?.[0]?.item_info;
    if (info?.c_title) { apiBookTitle = info.c_title; setUI('bk-whole-title', info.c_title); }
  } catch (_) {}

  try {
    const data = await gmGet(
      `https://appapi-ebook.books.com.tw/V1.7/CMSAPIApp/BookDownLoadURL?book_uni_id=${encodeURIComponent(bookId)}&t=${Date.now()}`
    );
    if (data.download_link && data.download_token && acceptDownloadLink(data.download_link)) {
      apiLink = data.download_link;
      apiToken = data.download_token;
    }
  } catch (_) {}
}

function setUI(id, value) {
  const el = document.getElementById(id);
  if (el && !el.dataset.userEdited) el.value = value;
}
