/**
 * 지우네 가게 찜 저장용 Apps Script
 * 이 코드를 붙여 넣은 구글 시트의 첫 번째 시트에 찜 목록이 쌓여요.
 * 열: 시간 | 물건 | 이름 | 찜ID | 비밀토큰 | 상태
 */
// 찜 마감 시각 (한국 시간). 이 시각부터는 읽기 전용: 찜·취소 불가, 이름 목록도 보내지 않음
const CLOSE_AT = new Date('2026-12-29T00:00:00+09:00');
const isClosed_ = () => new Date() >= CLOSE_AT;

function doGet(e) {
  const p = (e && e.parameter) || {};
  let out;
  try {
    if (p.action === 'list') out = list_();
    else if (p.action === 'add') out = add_(p);
    else if (p.action === 'cancel') out = cancel_(p);
    else out = { ok: false, error: '알 수 없는 요청' };
  } catch (err) {
    out = { ok: false, error: '잠시 후 다시 해 주세요.' };
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

function sheet_() {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
  if (sh.getLastRow() === 0) sh.appendRow(['시간', '물건', '이름', '찜ID', '비밀토큰', '상태']);
  return sh;
}

// 화면에는 가운데 글자를 가린 이름만 보냄 (김지우 → 김*우, 지우 → 지*)
function mask_(n) {
  n = String(n);
  if (n.length <= 1) return n;
  if (n.length === 2) return n[0] + '*';
  return n[0] + '*'.repeat(n.length - 2) + n[n.length - 1];
}

function list_() {
  if (isClosed_()) return { ok: true, items: {}, closed: true };
  const rows = sheet_().getDataRange().getValues().slice(1);
  const items = {};
  rows.forEach(r => {
    if (r[5] !== '찜') return;
    (items[r[1]] = items[r[1]] || []).push({ id: r[3], name: mask_(r[2]) });
  });
  return { ok: true, items };
}

function add_(p) {
  if (isClosed_()) return { ok: false, error: '찜하기가 마감됐어요.' };
  const item = String(p.item || '').slice(0, 40);
  const name = String(p.name || '').replace(/[<>"'&]/g, '').trim().slice(0, 10);
  const token = String(p.token || '').slice(0, 40);
  if (!item || !name || !token) return { ok: false, error: '이름을 적어 주세요.' };
  const lock = LockService.getScriptLock(); lock.waitLock(10000);
  try {
    const sh = sheet_();
    const rows = sh.getDataRange().getValues().slice(1);
    if (rows.some(r => r[5] === '찜' && r[1] === item && r[2] === name)) return { ok: false, error: '이미 찜했어요!' };
    const id = Utilities.getUuid().slice(0, 8);
    sh.appendRow([new Date(), item, name, id, token, '찜']);
    return { ok: true, id };
  } finally { lock.releaseLock(); }
}

function cancel_(p) {
  if (isClosed_()) return { ok: false, error: '찜하기가 마감됐어요.' };
  const lock = LockService.getScriptLock(); lock.waitLock(10000);
  try {
    const sh = sheet_();
    const rows = sh.getDataRange().getValues();
    for (let i = 1; i < rows.length; i++) {
      if (rows[i][3] === p.id && rows[i][4] === p.token && rows[i][5] === '찜') {
        sh.getRange(i + 1, 6).setValue('취소');
        return { ok: true };
      }
    }
    return { ok: false, error: '내가 한 찜만 취소할 수 있어요.' };
  } finally { lock.releaseLock(); }
}
