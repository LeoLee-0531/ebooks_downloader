function addChapterRow(name = '', start = '', end = '') {
  const tbody = document.getElementById('bk-tbody');
  if (!tbody) return;
  const tr = document.createElement('tr');
  tr.innerHTML =
    `<td><input class="bk-in bk-name" placeholder="章節名"></td>` +
    `<td><input class="bk-in bk-start" type="number" placeholder="1" min="1"></td>` +
    `<td><input class="bk-in bk-end" type="number" placeholder="50" min="1"></td>` +
    `<td><button class="bk-del" title="刪除">${icon('close', 16)}</button></td>`;
  tr.querySelector('.bk-name').value = name;
  tr.querySelector('.bk-start').value = start;
  tr.querySelector('.bk-end').value = end;
  tr.querySelector('.bk-del').addEventListener('click', () => { tr.remove(); updateChapterThead(); });
  tr.addEventListener('input', () => clearManualRow(tr));
  tbody.appendChild(tr);
  updateChapterThead();
}

function clearManualRow(tr) {
  tr.querySelector('.bk-row-msg')?.remove();
  tr.querySelectorAll('.bk-in').forEach(input => input.removeAttribute('aria-invalid'));
}
function markManualRow(tr, { reason, fields }) {
  clearManualRow(tr);
  const msg = document.createElement('div');
  msg.className = 'bk-err bk-row-msg';
  msg.textContent = reason;
  tr.querySelector('.bk-name').after(msg);
  for (const field of fields) tr.querySelector(`.bk-${field}`).setAttribute('aria-invalid', 'true');
}

function updateChapterThead() {
  const thead = document.getElementById('bk-thead');
  const tbody = document.getElementById('bk-tbody');
  if (thead && tbody) thead.style.display = tbody.children.length ? '' : 'none';
}
