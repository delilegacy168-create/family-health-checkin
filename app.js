'use strict';

const SETTINGS_KEY = 'family-health-settings-v2';
const DEMO_KEY = 'family-health-demo-v2';
const CACHE_KEY = 'family-health-cloud-cache-v2';
const DEFAULT_SCHEDULES = [
  ['med_stomach', '其他', '胃藥', '藥丸', '', '服用時間請依醫囑確認', 1, true],
  ['med_noon_pills', '中午', '中午常備藥', '藥丸', '12 粒', '', 2, true],
  ['med_noon_liquid', '中午', '中午藥水', '藥水', '1 份', '', 3, true],
  ['med_evening_pills', '晚上', '晚上常備藥', '藥丸', '7 粒半', '', 4, true],
  ['med_evening_liquid', '晚上', '晚上藥水', '藥水', '1 份', '', 5, true]
];
const $ = (id) => document.getElementById(id);
const emptyData = () => ({ bp: [], schedules: DEFAULT_SCHEDULES.map((row) => [...row]), logs: [] });
const state = {
  settings: { url: '', token: '', systolic: 130, diastolic: 80 },
  data: emptyData(), person: '爸爸', period: new Date().getHours() < 12 ? '早上' : '晚上',
  connected: false, connecting: false, busy: false, editing: null
};
const bridge = { nonce: '', source: null, origin: '', ready: null, pending: new Map() };

function status(message, error = false) {
  $('status').textContent = message;
  $('status').classList.toggle('error', error);
  $('status').hidden = !message;
}

function id() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function today(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function isCloud() { return Boolean(state.settings.url); }
function canWrite() { return !state.busy && (!isCloud() || state.connected); }
function truth(value) { return value === true || String(value).toUpperCase() === 'TRUE'; }

function setBusy(value) {
  state.busy = value;
  document.querySelectorAll('[data-write]').forEach((button) => {
    button.disabled = !canWrite() || button.dataset.complete === 'true';
  });
  $('refresh').disabled = value || !isCloud();
  $('refresh-meds').disabled = value || !isCloud();
  $('generate-ai').disabled = value;
  $('settings-form').querySelectorAll('button').forEach((button) => { button.disabled = value; });
  document.querySelectorAll('#schedule-list button').forEach((button) => { button.disabled = !canWrite(); });
}

function readStorage(key) {
  const value = localStorage.getItem(key);
  return value ? JSON.parse(value) : null;
}

function writeStorage(key, value) {
  localStorage.setItem(key, JSON.stringify(value));
}

function validData(data) {
  return data && Array.isArray(data.bp) && Array.isArray(data.schedules) && Array.isArray(data.logs) &&
    data.bp.every((row) => Array.isArray(row) && row.length >= 9) &&
    data.schedules.every((row) => Array.isArray(row) && row.length >= 8) &&
    data.logs.every((row) => Array.isArray(row) && row.length >= 6);
}

function configuredUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.hostname !== 'script.google.com' ||
      !/^\/macros\/s\/[^/]+\/exec$/.test(url.pathname) || url.search || url.hash) {
    throw new Error('請輸入 Google Apps Script 的 HTTPS /exec 網址，不含參數。');
  }
  return url.toString();
}

function resetBridge() {
  if (bridge.ready) {
    clearTimeout(bridge.ready.timer);
    bridge.ready.reject(new Error('連線已重新設定。'));
  }
  for (const pending of bridge.pending.values()) {
    clearTimeout(pending.timer);
    pending.reject(new Error('連線已重新設定。'));
  }
  bridge.pending.clear();
  bridge.nonce = '';
  bridge.source = null;
  bridge.origin = '';
  bridge.ready = null;
  $('bridge').removeAttribute('src');
}

window.addEventListener('message', (event) => {
  const message = event.data;
  if (!message || message.channel !== 'family-health' || message.nonce !== bridge.nonce || !event.source) return;
  let origin;
  try { origin = new URL(event.origin); } catch { return; }
  if (origin.protocol !== 'https:' || !(origin.hostname === 'script.google.com' || /(^|\.)googleusercontent\.com$/.test(origin.hostname))) return;
  if (message.ready && bridge.ready && !bridge.source) {
    bridge.source = event.source;
    bridge.origin = event.origin;
    clearTimeout(bridge.ready.timer);
    bridge.ready.resolve();
    return;
  }
  if (event.source !== bridge.source || event.origin !== bridge.origin) return;
  const pending = bridge.pending.get(message.id);
  if (!pending) return;
  clearTimeout(pending.timer);
  bridge.pending.delete(message.id);
  if (message.ok) pending.resolve(message.result);
  else pending.reject(new Error(message.error || '雲端讀取失敗。'));
});

function connectBridge() {
  resetBridge();
  bridge.nonce = id();
  const url = new URL(state.settings.url);
  url.searchParams.set('bridge', bridge.nonce);
  const promise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('橋接連線逾時。請檢查 ALLOWED_ORIGIN、部署權限及瀏覽器設定。')), 20000);
    bridge.ready = { resolve, reject, timer };
  });
  $('bridge').src = url.toString();
  return promise;
}

async function rpc(method, argument) {
  if (!bridge.source || !bridge.origin) throw new Error('雲端橋接尚未連線。');
  const requestId = id();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      bridge.pending.delete(requestId);
      reject(new Error('雲端讀取逾時。'));
    }, 15000);
    bridge.pending.set(requestId, { resolve, reject, timer });
    bridge.source.postMessage({
      channel: 'family-health', nonce: bridge.nonce, id: requestId,
      token: state.settings.token, method, argument
    }, bridge.origin);
  });
}

function setData(data) {
  if (!validData(data)) throw new Error('雲端或快取資料格式不正確。');
  state.data = data;
  render();
}

function storeCloudCache() {
  writeStorage(CACHE_KEY, { url: state.settings.url, data: state.data, savedAt: new Date().toISOString() });
}

async function refreshCloud(announce = false) {
  if (!isCloud() || state.busy) return;
  setBusy(true);
  state.connecting = true;
  renderMode();
  status('正在連線並讀取雲端資料……');
  try {
    if (!bridge.source) await connectBridge();
    setData(await rpc('snapshot', null));
    state.connected = true;
    try {
      storeCloudCache();
      status(announce ? '雲端資料已更新，本機保留唯讀快取。' : '');
    } catch (error) {
      status(`雲端已連線，但無法儲存本機快取：${error.message}`, true);
    }
  } catch (error) {
    state.connected = false;
    resetBridge();
    status(`雲端連線失敗：${error.message}。目前僅能檢視先前快取，請重新整理連線。`, true);
  } finally {
    state.connecting = false;
    renderMode();
    setBusy(false);
  }
}

function delay(milliseconds) { return new Promise((resolve) => setTimeout(resolve, milliseconds)); }

async function cloudOperation(type, data) {
  const requestId = id();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  let postError = '';
  try {
    await fetch(state.settings.url, {
      method: 'POST', mode: 'no-cors',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ id: requestId, token: state.settings.token,
        ...(type === 'generateAiSummary' ? { action: type } : { type }), data }),
      signal: controller.signal
    });
  } catch (error) {
    postError = error.message;
  } finally {
    clearTimeout(timer);
  }
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    const result = await rpc('operation', requestId);
    if (result) {
      if (!result.ok) throw new Error(result.error || '雲端操作失敗。');
      return result.result;
    }
    await delay(1500);
  }
  throw new Error(`無法確認操作結果${postError ? `（傳送訊息：${postError}）` : ''}；可能已完成，請先重新整理核對，勿立即重複送出。`);
}

function applyDemo(type, data) {
  const next = structuredClone(state.data);
  if (type === 'bp') {
    next.bp.push([data.date, data.period, data.person, data.systolic, data.diastolic, data.pulse, data.result, data.weight, new Date().toISOString()]);
  } else if (type === 'schedule') {
    const row = [data.id, data.period, data.name, data.form, data.dose, data.note, data.order, data.active];
    const index = next.schedules.findIndex((item) => item[0] === data.id);
    if (index < 0) next.schedules.push(row); else next.schedules[index] = row;
  } else if (type === 'checkin') {
    const exists = next.logs.some((row) => row[0] === data.date && row[1] === data.id && truth(row[2]));
    if (!exists) next.logs.push([data.date, data.id, true, new Date().toISOString(), data.id === 'life_washhair' ? '有洗頭' : '', '']);
  } else {
    throw new Error('未知的本機操作。');
  }
  writeStorage(DEMO_KEY, next);
  setData(next);
}

async function save(type, data) {
  if (!canWrite()) {
    status('雲端目前未連線，只能檢視快取。', true);
    return false;
  }
  setBusy(true);
  try {
    if (!isCloud()) {
      applyDemo(type, data);
      status('已儲存至本機模擬資料，未寫入雲端。');
      return true;
    }
    status('正在傳送並確認雲端紀錄……');
    await cloudOperation(type, data);
    try {
      setData(await rpc('snapshot', null));
      try {
        storeCloudCache();
        status('雲端已確認儲存。');
      } catch (error) {
        status(`雲端已確認儲存，但本機快取更新失敗：${error.message}`, true);
      }
    } catch (error) {
      state.connected = false;
      resetBridge();
      status(`雲端已確認儲存，但重新讀取失敗：${error.message}。請重新整理，勿重複送出。`, true);
    }
    return true;
  } catch (error) {
    if (isCloud()) {
      state.connected = false;
      resetBridge();
    }
    status(`儲存未完成或無法確認：${error.message} 請先重新整理核對，勿立即重複送出。`, true);
    return false;
  } finally {
    renderMode();
    setBusy(false);
  }
}

function renderMode() {
  $('mode').hidden = state.connected && !state.connecting;
  $('mode').textContent = !isCloud()
    ? '本機模擬模式：僅供測試，資料不會上傳；打卡不代表實際服藥。'
    : state.connecting ? '正在連線並讀取雲端資料，請稍候。'
      : state.connected ? '雲端已連線：資料同步至 Google Sheets。'
      : '雲端未連線：目前僅顯示本機快取，無法新增或修改。';
  $('connection-state').textContent = !isCloud() ? '⚪ 尚未設定雲端'
    : state.connecting ? '🟠 正在連線' : state.connected ? '🟢 雲端已連線' : '🟠 雲端未連線';
  $('connection-state').classList.toggle('connected', state.connected && !state.connecting);
  $('connection-hint').hidden = isCloud();
}

function activeSchedules() {
  return state.data.schedules.filter((row) => truth(row[7])).sort((a, b) => Number(a[6]) - Number(b[6]));
}

function checkinFor(date, medId) {
  return state.data.logs.find((row) => row[0] === date && row[1] === medId && truth(row[2]));
}

function timeText(value) {
  const date = new Date(value);
  return isNaN(date.getTime()) ? '時間未知' : date.toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false });
}

function scheduleName(row) {
  return `${row[1]}｜${row[2]}（${row[3]}${row[4] ? `／${row[4]}` : ''}）`;
}

function resetScheduleForm() {
  state.editing = null;
  $('schedule-form').reset();
  $('med-order').value = '10';
  $('schedule-title').textContent = '新增藥物';
}

function editSchedule(row) {
  state.editing = String(row[0]);
  $('schedule-title').textContent = '修改藥物';
  $('med-name').value = row[2];
  $('med-period').value = row[1];
  $('med-form').value = row[3];
  $('med-dose').value = row[4];
  $('med-note').value = row[5];
  $('med-order').value = row[6];
  $('med-name').focus();
}

function renderMeds() {
  const cards = $('med-cards');
  const list = $('schedule-list');
  cards.replaceChildren();
  list.replaceChildren();
  const date = $('med-date').value;
  const validDate = Boolean(date) && $('med-date').checkValidity();
  const schedules = activeSchedules();
  if (!schedules.length) cards.textContent = '目前沒有啟用的藥物，請家屬確認藥單。';
  schedules.forEach((row) => {
    const log = checkinFor(date, row[0]);
    const card = document.createElement('button');
    card.type = 'button';
    card.className = `med-card${log ? ' done' : ''}`;
    card.dataset.write = '';
    card.dataset.complete = String(Boolean(log) || !validDate);
    card.disabled = !canWrite() || Boolean(log) || !validDate;
    const title = document.createElement('strong');
    title.textContent = String(row[2]);
    const description = document.createElement('span');
    description.textContent = `${row[1]}｜${row[3]}${row[5] ? `｜${row[5]}` : ''}`;
    const dose = document.createElement('span');
    dose.className = 'number';
    dose.textContent = row[4] ? String(row[4]) : '';
    const mark = document.createElement('span');
    mark.className = 'med-state';
    mark.textContent = log ? `✅ 已吃（${timeText(log[3])}）` : '按此打卡';
    card.append(title, description, dose, mark);
    card.addEventListener('click', () => save('checkin', { date, id: String(row[0]) }));
    cards.append(card);
  });
  const wash = checkinFor(date, 'life_washhair');
  $('washhair').classList.toggle('done', Boolean(wash));
  $('washhair').dataset.complete = String(Boolean(wash) || !validDate);
  $('washhair').textContent = wash ? `🚿 有洗頭 ✅ 已打卡（${timeText(wash[3])}）` : `🚿 有洗頭（${date || '請選擇日期'}）`;
  $('washhair').disabled = !canWrite() || Boolean(wash) || !validDate;
  state.data.schedules.slice().sort((a, b) => Number(a[6]) - Number(b[6])).forEach((row) => {
    const item = document.createElement('div');
    item.className = 'schedule-row';
    const name = document.createElement('span');
    name.textContent = `${scheduleName(row)}${truth(row[7]) ? '' : '（已停用）'}`;
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.textContent = '編輯';
    edit.setAttribute('aria-label', `編輯 ${row[2]}`);
    edit.disabled = !canWrite();
    edit.addEventListener('click', () => editSchedule(row));
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.textContent = truth(row[7]) ? '停用' : '啟用';
    toggle.setAttribute('aria-label', `${toggle.textContent} ${row[2]}`);
    toggle.disabled = !canWrite();
    toggle.addEventListener('click', async () => {
      if (!window.confirm(`確定${toggle.textContent}「${row[2]}」？`)) return;
      await save('schedule', { id: String(row[0]), period: String(row[1]), name: String(row[2]), form: String(row[3]),
        dose: String(row[4]), note: String(row[5]), order: Number(row[6]), active: !truth(row[7]) });
    });
    item.append(name, edit, toggle);
    list.append(item);
  });
}

function addCell(row, value, className) {
  const td = document.createElement('td');
  td.textContent = value === '' || value === null || value === undefined ? '—' : String(value);
  if (className) td.className = className;
  row.append(td);
}

function sortedBp() {
  return [...state.data.bp].sort((a, b) => String(b[0]).localeCompare(String(a[0])) || String(b[8]).localeCompare(String(a[8])));
}

function weekWeights(reference = new Date()) {
  const start = new Date(reference.getFullYear(), reference.getMonth(), reference.getDate());
  start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
  return sortedBp().filter((row) => row[0] >= today(start) && row[0] <= today(reference) &&
    row[7] !== '' && row[7] !== null && Number.isFinite(Number(row[7])) && Number(row[7]) > 0);
}

function nextDate(value) {
  const date = new Date(`${value}T12:00:00`);
  if (!Number.isFinite(date.getTime()) || today(date) !== value) return '';
  date.setDate(date.getDate() + 1);
  return today(date);
}

function buildSummary(reference = new Date()) {
  const end = today(reference);
  const sourceNotice = !isCloud() ? '【本機模擬資料，非真實紀錄】' : !state.connected ? '【離線快取，資料可能過期】' : '';
  const startDate = new Date(reference.getFullYear(), reference.getMonth(), reference.getDate());
  startDate.setDate(startDate.getDate() - 13);
  const start = today(startDate);
  const inWindow = (date) => typeof date === 'string' && date >= start && date <= end && Boolean(nextDate(date));
  const value = (item) => item !== '' && item !== null && Number.isFinite(Number(item)) && Number(item) > 0 && Number(item) <= 300;
  const datedBp = sortedBp().filter((row) => inWindow(row[0]));
  const bloodPressure = datedBp.filter((row) =>
    ['爸爸', '媽媽'].includes(row[2]) && ['早上', '晚上'].includes(row[1]) && value(row[3]) && value(row[4]));
  const marked = bloodPressure.filter((row) => row[6] === 'O' || row[6] === 'X');
  const counts = (rows) => ({ total: rows.length, o: rows.filter((row) => row[6] === 'O').length,
    x: rows.filter((row) => row[6] === 'X').length });
  const known = counts(marked);
  const percentage = (numerator, denominator) => denominator ? `${Math.round(numerator * 100 / denominator)}%` : '資料不足';
  const range = (rows, index) => {
    const min = rows.reduce((lowest, row) => Math.min(lowest, Number(row[index])), Infinity);
    const max = rows.reduce((highest, row) => Math.max(highest, Number(row[index])), -Infinity);
    return min === max ? `${min}` : `${min}～${max}`;
  };
  const weightEntries = weekWeights(reference);
  const observations = [`${sourceNotice}【近 14 天血壓】${start} 至 ${end}；以下僅供生活紀錄參考，非醫療診斷。`,
    `共 ${bloodPressure.length} 筆有效血壓；O ${known.o} 筆、X ${known.x} 筆${marked.length ? `，O ${percentage(known.o, marked.length)}／X ${percentage(known.x, marked.length)}（分母 ${marked.length} 筆有 O／X 的紀錄）` : '，無 O／X 可供計算'}。`,
    'O／X 為各筆儲存時使用的上限比較；不同裝置或不同時間的設定可能不同，O 不代表正常。'];
  if (datedBp.length > bloodPressure.length) observations.push(`${datedBp.length - bloodPressure.length} 筆紀錄的對象、時段或血壓格式不完整，未納入分析，請檢查原始資料。`);
  const invalidDates = state.data.bp.filter((row) => typeof row[0] !== 'string' || !nextDate(row[0])).length;
  if (invalidDates) observations.push(`${invalidDates} 筆紀錄的日期格式不正確，無法判定期間，請檢查原始資料。`);
  const doctorLines = [`${sourceNotice}截至 ${end}，近 14 天血壓 ${bloodPressure.length} 筆：O ${known.o}／X ${known.x}${bloodPressure.length > marked.length ? `／未標示 ${bloodPressure.length - marked.length}` : ''}（依儲存時上限）。`];
  for (const person of ['爸爸', '媽媽']) {
    const personRows = bloodPressure.filter((row) => row[2] === person);
    const periods = ['早上', '晚上'].map((period) => {
      const rows = personRows.filter((row) => row[1] === period);
      if (!rows.length) return `${period}無紀錄`;
      const periodCounts = counts(rows);
      return `${period} ${rows.length} 筆：收縮壓 ${range(rows, 3)}、舒張壓 ${range(rows, 4)} mmHg，O ${periodCounts.o}／X ${periodCounts.x}`;
    });
    observations.push(`${person}：${periods.join('；')}。`);
    const weights = weightEntries.filter((row) => row[2] === person);
    let weight = '本週無體重紀錄';
    if (weights.length === 1) weight = `本週體重 ${weights[0][7]} 公斤（僅一筆，無法比較）`;
    if (weights.length > 1) {
      const change = Number((Number(weights[0][7]) - Number(weights[weights.length - 1][7])).toFixed(1));
      weight = `本週最新 ${weights[0][7]} 公斤，較本週第一筆 ${change > 0 ? '+' : ''}${change} 公斤`;
    }
    observations.push(`${person}：${weight}。`);
    const latestPeriods = ['早上', '晚上'].map((period) => {
      const rows = personRows.filter((row) => row[1] === period);
      return rows.length ? `${period === '早上' ? '早' : '晚'} ${rows[0][3]}/${rows[0][4]}` : `${period === '早上' ? '早' : '晚'}未記錄`;
    });
    const compactWeight = !weights.length ? '體重未記錄' : weights.length === 1 ? `體重 ${weights[0][7]} 公斤（僅一筆）`
      : `體重 ${weights[0][7]} 公斤（較本週第一筆 ${Number((Number(weights[0][7]) - Number(weights[weights.length - 1][7])).toFixed(1))} 公斤）`;
    doctorLines.push(`${person}最新血壓 ${latestPeriods.join('、')} mmHg；本週${compactWeight}。`);
  }
  const morning = counts(marked.filter((row) => row[1] === '早上'));
  const evening = counts(marked.filter((row) => row[1] === '晚上'));
  if (known.x) observations.push(`可與醫師討論的時段：早上 X ${morning.x} 筆、晚上 X ${evening.x} 筆；次數受測量次數影響，不代表診斷。`);

  const schedules = activeSchedules();
  const scheduleIds = new Set(schedules.map((row) => String(row[0])));
  const medicationLogs = state.data.logs.filter((row) => inWindow(row[0]) && row[0] < end &&
    scheduleIds.has(String(row[1])) && truth(row[2]));
  const recordedDays = [...new Set(medicationLogs.map((row) => row[0]))].sort();
  const checked = new Set(medicationLogs.map((row) => `${row[0]}|${row[1]}`));
  const slots = recordedDays.length * schedules.length;
  const checkedCount = schedules.reduce((total, row) =>
    total + recordedDays.filter((date) => checked.has(`${date}|${row[0]}`)).length, 0);
  observations.push('', '【藥物打卡覆蓋率】');
  observations.push(`只計近 14 天中已結束、且至少有一項目前藥物打卡的 ${recordedDays.length} 天；分母假設目前藥單在這些日期每天皆適用。`);
  observations.push('藥單開始、停用或變更日期未知；沒有任何藥物打卡的日子不在分母。未勾選不等於未服藥，這不是實際服藥完成率。');
  if (!schedules.length) observations.push('目前沒有啟用藥單，無法比較。');
  schedules.forEach((row) => {
    const count = recordedDays.filter((date) => checked.has(`${date}|${row[0]}`)).length;
    observations.push(`${row[1]} ${row[2]}：${count}／${recordedDays.length} 天有勾選（${percentage(count, recordedDays.length)}）。`);
  });
  const periods = ['早上', '中午', '晚上', '其他'].map((period) => {
    const items = schedules.filter((row) => row[1] === period);
    const expected = items.length * recordedDays.length;
    const done = items.reduce((total, row) => total + recordedDays.filter((date) => checked.has(`${date}|${row[0]}`)).length, 0);
    return { period, expected, done };
  }).filter((item) => item.expected > 0 && item.done < item.expected);
  if (periods.length) observations.push(`可核對未勾選項目的時段：${periods.map((item) => `${item.period} ${item.expected - item.done} 項`).join('、')}；不代表漏服。`);
  doctorLines.push(`目前藥單打卡 ${checkedCount}／${slots} 項（${recordedDays.length} 個有打卡的已結束日），非實際服藥率。`);

  const lifestyle = new Map();
  state.data.logs.forEach((row) => {
    if (!inWindow(row[0]) || !truth(row[2])) return;
    const tag = typeof row[4] === 'string' && row[4].trim() ? row[4].trim() : row[1] === 'life_washhair' ? '有洗頭' : '';
    if (!tag) return;
    if (!lifestyle.has(row[0])) lifestyle.set(row[0], new Set());
    lifestyle.get(row[0]).add(tag);
  });
  let nextDayMeasurements = 0;
  observations.push('', '【生活標籤與隔天紀錄】');
  if (!lifestyle.size) observations.push('近期沒有生活標籤紀錄，無法對照。');
  [...lifestyle.entries()].sort((a, b) => a[0].localeCompare(b[0])).forEach(([date, tags]) => {
    const next = nextDate(date);
    const rows = next <= end ? bloodPressure.filter((row) => row[0] === next && row[2] === '媽媽') : [];
    nextDayMeasurements += rows.length;
    const readings = rows.slice(0, 6).map((row) => `${row[1]} ${row[3]}/${row[4]}（${row[6] || '未標示'}）`).join('、');
    observations.push(`${date} ${[...tags].join('、')}；${next} 媽媽血壓：${rows.length ? `${readings}${rows.length > 6 ? `（共 ${rows.length} 筆，僅列前 6 筆）` : ''}` : next > end ? '隔天尚未到來' : '未記錄'}。`);
  });
  observations.push('沒有單獨的隔天身體狀態欄位；未標記不代表未發生。上述對照不能證明因果關係。');
  doctorLines.push(`生活標籤 ${lifestyle.size} 天，隔天媽媽血壓 ${nextDayMeasurements} 筆；不代表因果。`);

  const weekStart = new Date(reference.getFullYear(), reference.getMonth(), reference.getDate());
  weekStart.setDate(weekStart.getDate() - 6);
  const weeklyBp = bloodPressure.filter((row) => row[0] >= today(weekStart)).length;
  const weeklyDays = recordedDays.filter((date) => date >= today(weekStart)).length;
  const line = [`${sourceNotice}家人們辛苦了，謝謝大家一起關心健康 💛`,
    `近 7 天有 ${weeklyBp} 筆血壓紀錄，以及 ${weeklyDays} 個已結束的藥物打卡日。`,
    '有需要討論的問題，我們一起記下來，回診時再向醫師請教。未打卡不等於未服藥，大家繼續互相關心。'];
  const questions = ['1. 這些早晚血壓紀錄和目前設定的目標，應如何追蹤與解讀？',
    '2. 目前藥單、服用時段與劑量是否需要再核對？未勾選的紀錄該如何確認？',
    '3. 體重與生活標籤後的紀錄是否值得繼續觀察？還需要補充哪些資訊？'];
  return {
    observation: observations.join('\n'),
    doctor: doctorLines.join('\n') + '\n以上為家庭紀錄，請醫師協助判讀。',
    line: line.join('\n'),
    questions: questions.join('\n'),
    stats: { bpCount: known.total, withinUpperLimit: known.o, aboveUpperLimit: known.x,
      medCheckins: checkedCount, morningCount: morning.total, morningX: morning.x,
      eveningCount: evening.total, eveningX: evening.x, recordedMedicationDays: recordedDays.length,
      medicationSlots: slots, lifestyleDays: lifestyle.size, lifestyleNextDayMeasurements: nextDayMeasurements }
  };
}

function renderSummary() {
  const body = $('bp-rows');
  body.replaceChildren();
  sortedBp().forEach((item) => {
    const row = document.createElement('tr');
    addCell(row, item[0]); addCell(row, item[1]); addCell(row, item[2]);
    addCell(row, `${item[3]} / ${item[4]}`, 'number'); addCell(row, item[5], 'number');
    addCell(row, item[6], item[6] === 'O' ? 'number good' : 'number other');
    body.append(row);
  });
  if (!state.data.bp.length) {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 6;
    cell.textContent = '尚無紀錄。';
    row.append(cell);
    body.append(row);
  }
  const weights = weekWeights();
  const weightBox = $('weight-summary');
  weightBox.replaceChildren();
  for (const person of ['爸爸', '媽媽']) {
    const entries = weights.filter((row) => row[2] === person);
    const p = document.createElement('p');
    if (!entries.length) p.textContent = `${person}：本週尚無體重紀錄。`;
    else {
      const difference = Number(entries[0][7]) - Number(entries[entries.length - 1][7]);
      p.append(document.createTextNode(`${person}：最新 `));
      const current = document.createElement('strong');
      current.className = 'number';
      current.textContent = `${entries[0][7]} 公斤`;
      p.append(current, document.createTextNode(entries.length > 1 ? `；本週變化 ${difference > 0 ? '+' : ''}${Number(difference.toFixed(1))} 公斤` : '（本週僅一筆）'));
    }
    weightBox.append(p);
  }
  const history = $('med-history');
  history.replaceChildren();
  const logs = state.data.logs.filter((row) => row[1] !== 'life_washhair' && truth(row[2]))
    .sort((a, b) => String(b[0]).localeCompare(String(a[0])) || String(b[3]).localeCompare(String(a[3])));
  if (!logs.length) history.textContent = '尚無服藥打卡紀錄。';
  logs.forEach((row) => {
    const schedule = state.data.schedules.find((item) => item[0] === row[1]);
    const p = document.createElement('p');
    p.textContent = `${row[0]} ${timeText(row[3])}｜${schedule ? schedule[2] : `已移除藥品（${row[1]}）`}｜已打卡`;
    history.append(p);
  });
}

function render() {
  renderMode();
  renderMeds();
  renderSummary();
  setBusy(state.busy);
}

document.querySelectorAll('[data-tab]').forEach((button) => button.addEventListener('click', () => {
  document.querySelectorAll('[data-tab]').forEach((tab) => tab.removeAttribute('aria-current'));
  button.setAttribute('aria-current', 'page');
  ['health', 'meds', 'summary'].forEach((name) => { $(`${name}-panel`).hidden = name !== button.dataset.tab; });
  if (button.dataset.tab === 'meds' && isCloud() && !state.busy) refreshCloud();
}));

document.querySelectorAll('[data-person]').forEach((button) => button.addEventListener('click', () => {
  state.person = button.dataset.person;
  document.querySelectorAll('[data-person]').forEach((item) => item.setAttribute('aria-pressed', String(item === button)));
  $('health-panel').className = state.person === '爸爸' ? 'father-theme' : 'mother-theme';
}));

document.querySelectorAll('[data-period]').forEach((button) => button.addEventListener('click', () => {
  state.period = button.dataset.period;
  document.querySelectorAll('[data-period]').forEach((item) => item.setAttribute('aria-pressed', String(item === button)));
}));

$('bp-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const systolic = Number($('systolic').value);
  const diastolic = Number($('diastolic').value);
  const result = systolic < state.settings.systolic && diastolic < state.settings.diastolic ? 'O' : 'X';
  const saved = await save('bp', { date: $('bp-date').value, period: state.period, person: state.person,
    systolic, diastolic, pulse: Number($('pulse').value), result,
    weight: $('weight').value ? Number($('weight').value) : '' });
  if (saved) {
    $('bp-feedback').textContent = result === 'O' ? 'O：兩項都低於設定標準' : 'X：有數值達到或超過設定標準';
    $('systolic').value = ''; $('diastolic').value = ''; $('pulse').value = ''; $('weight').value = '';
  }
});

$('med-date').addEventListener('change', renderMeds);
$('washhair').addEventListener('click', () => save('checkin', { date: $('med-date').value, id: 'life_washhair' }));
$('cancel-edit').addEventListener('click', resetScheduleForm);
$('schedule-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const name = $('med-name').value.trim();
  if (!name) { status('請輸入藥品名稱。', true); return; }
  const existing = state.data.schedules.find((row) => row[0] === state.editing);
  const saved = await save('schedule', { id: state.editing || `med_${id()}`, period: $('med-period').value,
    name, form: $('med-form').value, dose: $('med-dose').value.trim(), note: $('med-note').value.trim(),
    order: Number($('med-order').value), active: existing ? truth(existing[7]) : true });
  if (saved) resetScheduleForm();
});

$('settings-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  let url = $('web-url').value.trim();
  const token = $('app-token').value;
  try {
    if (Boolean(url) !== Boolean(token)) throw new Error('Web App 網址與 APP_TOKEN 請同時填寫，或兩項都留空。');
    if (url) url = configuredUrl(url);
    const settings = { url, token, systolic: Number($('target-sys').value), diastolic: Number($('target-dia').value) };
    const connectionChanged = settings.url !== state.settings.url || settings.token !== state.settings.token;
    if (connectionChanged) {
      const target = url ? '雲端資料' : '獨立的本機模擬資料';
      if (!window.confirm(`切換至${target}？本機模擬資料不會自動上傳。`)) return;
      localStorage.removeItem(CACHE_KEY);
    }
    writeStorage(SETTINGS_KEY, settings);
    state.settings = settings;
    if (connectionChanged) {
      resetBridge();
      state.connected = false;
      const demo = readStorage(DEMO_KEY);
      setData(url ? { bp: [], schedules: [], logs: [] } : (demo || emptyData()));
    }
    render();
    if (url && connectionChanged) await refreshCloud();
    else status('設定已儲存於此瀏覽器。');
  } catch (error) {
    status(`設定失敗：${error.message}`, true);
  }
});

$('clear-settings').addEventListener('click', () => {
  if (!window.confirm('確定清除此瀏覽器的連線設定、雲端快取與本機模擬資料？雲端試算表不會刪除。')) return;
  try {
    [SETTINGS_KEY, DEMO_KEY, CACHE_KEY].forEach((key) => localStorage.removeItem(key));
    resetBridge();
    state.settings = { url: '', token: '', systolic: 130, diastolic: 80 };
    state.connected = false;
    $('web-url').value = ''; $('app-token').value = ''; $('target-sys').value = 130; $('target-dia').value = 80;
    resetScheduleForm();
    setData(emptyData());
    status('已清除本機設定與資料，回到本機模擬模式。');
  } catch (error) {
    status(`無法清除本機資料：${error.message}`, true);
  }
});

$('refresh').addEventListener('click', () => refreshCloud(true));
$('refresh-meds').addEventListener('click', () => refreshCloud(true));
window.addEventListener('offline', () => {
  if (!isCloud()) return;
  state.connected = false;
  resetBridge();
  render();
  status('網路已離線；目前只能檢視快取。恢復網路後請重新整理。', true);
});
$('generate-ai').addEventListener('click', async () => {
  let summary;
  try {
    summary = buildSummary();
  } catch (error) {
    const message = '無法整理資料，請檢查紀錄或重新整理後再試。';
    ['ai-result', 'doctor-summary', 'line-summary', 'doctor-questions'].forEach((field) => { $(field).value = message; });
    $('analysis-source').textContent = '本機分析無法完成。';
    status(`${message} ${error.message}`, true);
    return;
  }
  $('ai-result').value = summary.observation;
  $('doctor-summary').value = summary.doctor;
  $('line-summary').value = summary.line;
  $('doctor-questions').value = summary.questions;
  $('analysis-source').textContent = '已完成本機規則式智慧分析（非 AI 生成）。';
  if (!isCloud() || !state.connected) {
    status(isCloud() ? '雲端未連線，已使用本機快取進行規則式分析。' : '已使用本機模擬資料進行規則式分析。');
    return;
  }
  if (!summary.stats.bpCount && !summary.stats.medCheckins && !summary.stats.lifestyleDays) {
    status('近期資料不足，已提供本機整理；未呼叫 AI。');
    return;
  }
  setBusy(true);
  status('本機懶人包已完成，正在確認 AI 是否可用……');
  try {
    const availability = await rpc('aiAvailability', null);
    if (availability && availability.code === 'AI_KEY_MISSING') {
      $('analysis-source').textContent = '伺服器尚未設定 Gemini 金鑰，已使用本機規則式智慧分析。';
      status('未設定 Gemini 金鑰，已使用本機規則式分析。');
      return;
    }
    if (!availability || availability.code !== 'READY') throw new Error('無法確認 AI 設定。');
    if (!window.confirm('將去識別化的血壓、打卡及生活標籤統計數量送至 Gemini；不包含姓名、藥名、備註或精確日期。小樣本仍可能被識別。已取得家人同意嗎？')) {
      status('未傳送資料；已保留本機規則式分析。');
      return;
    }
    status('本機懶人包已完成，正在取得 AI 補充……');
    const result = await cloudOperation('generateAiSummary', summary.stats);
    if (result && result.code === 'AI_KEY_MISSING') {
      $('analysis-source').textContent = '伺服器尚未設定 Gemini 金鑰，已使用本機規則式智慧分析。';
      status('未設定 Gemini 金鑰，已使用本機規則式分析。');
    } else if (result && result.code === 'OK' && typeof result.text === 'string' && result.text.trim()) {
      $('ai-result').value = `${summary.observation}\n\n【AI 補充（請醫療人員確認）】\n${result.text.trim()}`;
      $('analysis-source').textContent = '上方包含本機規則式分析與 AI 補充；三份懶人包由本機整理。';
      status('已完成本機整理與 AI 補充，請由醫療人員確認。');
    } else {
      throw new Error('AI 回應格式不正確。');
    }
  } catch (error) {
    $('analysis-source').textContent = 'AI 無法使用，已保留本機規則式智慧分析。';
    status(`AI 補充失敗：${error.message} 已保留本機分析。`, true);
  } finally {
    setBusy(false);
  }
});

document.querySelectorAll('[data-copy]').forEach((button) => button.addEventListener('click', async () => {
  const field = $(button.dataset.copy);
  if (!field.value.trim()) {
    status('請先產生回診懶人包。', true);
    return;
  }
  try {
    if (!navigator.clipboard) throw new Error('瀏覽器未提供剪貼簿功能');
    await navigator.clipboard.writeText(field.value);
    status('已複製；分享前請先確認內容與隱私。');
  } catch (error) {
    field.focus();
    field.select();
    status(`無法自動複製：${error.message}。請手動複製選取的文字。`, true);
  }
}));

$('bp-date').value = today();
$('med-date').value = today();
document.querySelectorAll('[data-period]').forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.period === state.period)));
try {
  const saved = readStorage(SETTINGS_KEY);
  if (saved) {
    if (typeof saved.url !== 'string' || typeof saved.token !== 'string' ||
        !Number.isInteger(saved.systolic) || !Number.isInteger(saved.diastolic) ||
        saved.systolic < 1 || saved.systolic > 300 || saved.diastolic < 1 || saved.diastolic > 300 ||
        Boolean(saved.url) !== Boolean(saved.token)) throw new Error('本機設定格式不正確，請清除設定後重新輸入。');
    if (saved.url) saved.url = configuredUrl(saved.url);
    state.settings = saved;
  }
  $('web-url').value = state.settings.url;
  $('app-token').value = state.settings.token;
  $('target-sys').value = state.settings.systolic;
  $('target-dia').value = state.settings.diastolic;
  if (isCloud()) {
    const cache = readStorage(CACHE_KEY);
    if (cache && cache.url === state.settings.url) setData(cache.data);
    else setData({ bp: [], schedules: [], logs: [] });
    render();
    refreshCloud();
  } else {
    const demo = readStorage(DEMO_KEY);
    setData(demo || emptyData());
    status('本機模擬模式已就緒。');
  }
} catch (error) {
  state.connected = false;
  render();
  status(`初始化失敗：${error.message}。請檢查或清除本機設定。`, true);
}
