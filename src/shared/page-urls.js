// ---------- URL 工具 ----------
function buildTemplate(sampleUrl) {
  return sampleUrl.replace(/\/i-(\d+)\.jpg/, (_, digits) => `/i-{page:${digits.length}}.jpg`);
}
function getPageUrl(template, n) {
  return template.replace(/\{page(?::(\d+))?\}/, (_, width) => String(n).padStart(Number(width || 3), '0'));
}

function templateCandidates() {
  const list = [...captured.values()].reverse().flatMap(url => {
    if (!/\/i-\d+\.jpg/.test(url)) return [];
    const template = buildTemplate(url);
    return [template, ...[3, 4, 1].map(width => template.replace(/\{page:\d+\}/, `{page:${width}}`))];
  });
  if (apiLink && apiToken) {
    const base = apiLink.endsWith('/') ? apiLink : apiLink + '/';
    for (const width of [3, 4, 1]) {
      for (const dir of ['item/', '']) {
        for (const token of [encodeURIComponent(apiToken), apiToken]) {
          list.push(`${base}${dir}i-{page:${width}}.jpg?DownloadToken=${token}`);
        }
      }
    }
  }
  return [...new Set(list)];
}

function imageFormat(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'jpg';
  if ([137, 80, 78, 71, 13, 10, 26, 10].every((v, i) => data[i] === v)) return 'png';
  throw new Error('伺服器回傳非 JPEG/PNG 圖片，請重新整理閱讀器後再試');
}
