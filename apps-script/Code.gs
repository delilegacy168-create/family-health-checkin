const SCHEMA = {
  bp_logs: ['日期', '量測時段', '對象', '收縮壓', '舒張壓', '脈搏', '達標', '本週體重（公斤）', '建立時間'],
  med_schedules: ['藥品 ID', '服用時段', '藥品品名', '劑型類型', '劑量規格', '叮嚀備註', '排序', '是否啟用'],
  med_logs: ['日期', '藥品 ID', '已打卡', '打卡時間', '生活標籤', '備註']
};
const DEFAULT_MEDICATIONS = [
  ['med_stomach', '其他', '胃藥', '藥丸', '', '服用時間請依醫囑確認', 1, true],
  ['med_noon_pills', '中午', '中午常備藥', '藥丸', '12 粒', '', 2, true],
  ['med_noon_liquid', '中午', '中午藥水', '藥水', '1 份', '', 3, true],
  ['med_evening_pills', '晚上', '晚上常備藥', '藥丸', '7 粒半', '', 4, true],
  ['med_evening_liquid', '晚上', '晚上藥水', '藥水', '1 份', '', 5, true]
];

function properties_() {
  return PropertiesService.getScriptProperties();
}

function authorize_(token) {
  const expected = properties_().getProperty('APP_TOKEN');
  if (!expected) throw new Error('伺服器尚未設定 APP_TOKEN。');
  if (typeof token !== 'string' || token !== expected) throw new Error('連線驗證失敗。');
}

function validId_(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(value);
}

function validRequestId_(value) {
  return typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
}

function validDate_(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}

function string_(value, max, required) {
  if (typeof value !== 'string') throw new Error('文字格式不正確。');
  const result = value.trim();
  if ((required && !result) || result.length > max) throw new Error('文字長度不正確。');
  return result;
}

function safe_(value) {
  return typeof value === 'string' && /^\s*[=+\-@]/.test(value) ? "'" + value : value;
}

function number_(value, max, optional) {
  if (optional && value === '') return '';
  if (typeof value !== 'number' || !isFinite(value) || value <= 0 || value > max) {
    throw new Error('數值格式不正確。');
  }
  return value;
}

function spreadsheet_() {
  const id = properties_().getProperty('SPREADSHEET_ID');
  if (!id) throw new Error('請先設定 SPREADSHEET_ID。');
  return SpreadsheetApp.openById(id);
}

// 呼叫者需先取得 ScriptLock，避免多人初始化或更新時互相覆蓋。
function initialize_() {
  const book = spreadsheet_();
  Object.keys(SCHEMA).forEach(function (name) {
    let sheet = book.getSheetByName(name);
    if (!sheet) sheet = book.insertSheet(name);
    const headers = SCHEMA[name];
    const actual = sheet.getRange(1, 1, 1, headers.length).getValues()[0];
    if (actual.every(function (value) { return value === ''; })) {
      sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    } else if (headers.some(function (value, index) { return actual[index] !== value; })) {
      throw new Error('工作表 ' + name + ' 的表頭不符，請檢查後再使用。');
    }
  });
  const schedules = book.getSheetByName('med_schedules');
  if (schedules.getLastRow() === 1) {
    schedules.getRange(2, 1, DEFAULT_MEDICATIONS.length, SCHEMA.med_schedules.length).setValues(DEFAULT_MEDICATIONS);
  }
  SpreadsheetApp.flush();
}

function locked_(callback) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    initialize_();
    return callback();
  } finally {
    lock.releaseLock();
  }
}

function rows_(name) {
  const sheet = spreadsheet_().getSheetByName(name);
  const last = sheet.getLastRow();
  if (last < 2) return [];
  return sheet.getRange(2, 1, last - 1, SCHEMA[name].length).getValues().map(function (row) {
    return row.map(function (value, index) {
      if (!(value instanceof Date)) return value;
      return index === 0 && name !== 'med_schedules'
        ? Utilities.formatDate(value, Session.getScriptTimeZone(), 'yyyy-MM-dd')
        : value.toISOString();
    });
  });
}

function append_(name, values) {
  const sheet = spreadsheet_().getSheetByName(name);
  const row = sheet.getLastRow() + 1;
  if (name === 'bp_logs' || name === 'med_logs') sheet.getRange(row, 1).setNumberFormat('@');
  sheet.getRange(row, 1, 1, values.length).setValues([values.map(safe_)]);
  SpreadsheetApp.flush();
}

function snapshot_(token) {
  authorize_(token);
  return locked_(function () {
    return { bp: rows_('bp_logs'), schedules: rows_('med_schedules'), logs: rows_('med_logs') };
  });
}

function operationResult_(token, id) {
  authorize_(token);
  if (!validRequestId_(id)) throw new Error('請求識別碼不正確。');
  const result = CacheService.getScriptCache().get('op_' + id);
  return result ? JSON.parse(result) : null;
}

// 僅允許 iframe 呼叫這個入口；每次讀取均重新驗證 Token。
function bridgeCall(token, method, argument) {
  if (method === 'snapshot') return snapshot_(token);
  if (method === 'operation') return operationResult_(token, argument);
  if (method === 'aiAvailability') {
    authorize_(token);
    const key = properties_().getProperty('GEMINI_API_KEY');
    return { code: key && key.trim() ? 'READY' : 'AI_KEY_MISSING' };
  }
  throw new Error('未知的讀取操作。');
}

function origin_() {
  const origin = properties_().getProperty('ALLOWED_ORIGIN') || '';
  if (!/^https:\/\/[a-zA-Z0-9.-]+(?::\d+)?$/.test(origin) &&
      !/^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(origin)) {
    throw new Error('請先設定 ALLOWED_ORIGIN 為前端網站的完整來源，例如 https://example.github.io。');
  }
  return origin;
}

function doGet(e) {
  try {
    const nonce = e && e.parameter && e.parameter.bridge;
    if (!validRequestId_(nonce)) throw new Error('無效的橋接請求。');
    const origin = origin_();
    const html = '<!doctype html><html><head><base target="_top"></head><body><script>' +
      '(function(){var allowed=' + JSON.stringify(origin) + ', nonce=' + JSON.stringify(nonce) + ';' +
      'window.addEventListener("message",function(e){' +
      'if(e.origin!==allowed||e.source!==window.top||!e.data||e.data.channel!=="family-health"||e.data.nonce!==nonce)return;' +
      'var d=e.data;if(typeof d.id!=="string"||typeof d.token!=="string")return;' +
      'google.script.run.withSuccessHandler(function(result){window.top.postMessage({channel:"family-health",nonce:nonce,id:d.id,ok:true,result:result},allowed);})' +
      '.withFailureHandler(function(error){window.top.postMessage({channel:"family-health",nonce:nonce,id:d.id,ok:false,error:String(error.message||error)},allowed);})' +
      '.bridgeCall(d.token,d.method,d.argument);});' +
      'window.top.postMessage({channel:"family-health",nonce:nonce,ready:true},allowed);})();' +
      '</script></body></html>';
    return HtmlService.createHtmlOutput(html).setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
  } catch (error) {
    return HtmlService.createHtmlOutput('橋接初始化失敗：請檢查 Apps Script 設定。');
  }
}

function bp_(data) {
  if (!validDate_(data.date) || ['早上', '晚上'].indexOf(data.period) < 0 ||
      ['爸爸', '媽媽'].indexOf(data.person) < 0 || ['O', 'X'].indexOf(data.result) < 0) {
    throw new Error('血壓紀錄格式不正確。');
  }
  const values = [data.date, data.period, data.person, number_(data.systolic, 300, false),
    number_(data.diastolic, 300, false), number_(data.pulse, 300, false), data.result,
    number_(data.weight, 500, true), new Date().toISOString()];
  append_('bp_logs', values);
}

function schedule_(data) {
  if (!validId_(data.id) || ['早上', '中午', '晚上', '其他'].indexOf(data.period) < 0 ||
      ['藥丸', '藥水'].indexOf(data.form) < 0 || typeof data.active !== 'boolean') {
    throw new Error('藥單格式不正確。');
  }
  const order = Number(data.order);
  if (!Number.isInteger(order) || order < 0 || order > 9999) throw new Error('排序格式不正確。');
  const values = [data.id, data.period, string_(data.name, 100, true), data.form,
    string_(data.dose, 100, false), string_(data.note, 300, false), order, data.active];
  const sheet = spreadsheet_().getSheetByName('med_schedules');
  const rows = rows_('med_schedules');
  const index = rows.findIndex(function (row) { return row[0] === data.id; });
  const target = index < 0 ? sheet.getLastRow() + 1 : index + 2;
  sheet.getRange(target, 1, 1, values.length).setValues([values.map(safe_)]);
  SpreadsheetApp.flush();
}

function checkin_(data) {
  if (!validDate_(data.date) || !validId_(data.id)) throw new Error('打卡資料格式不正確。');
  const lifestyle = data.id === 'life_washhair';
  if (!lifestyle && !rows_('med_schedules').some(function (row) {
    return row[0] === data.id && (row[7] === true || String(row[7]).toUpperCase() === 'TRUE');
  })) throw new Error('藥物不存在或已停用，請重新整理。');
  const existing = rows_('med_logs').find(function (row) {
    return row[0] === data.date && row[1] === data.id && (row[2] === true || String(row[2]).toUpperCase() === 'TRUE');
  });
  if (existing) return;
  append_('med_logs', [data.date, data.id, true, new Date().toISOString(), lifestyle ? '有洗頭' : '', '']);
}

function ai_(stats) {
  const key = properties_().getProperty('GEMINI_API_KEY');
  if (!key || !key.trim()) throw new Error('伺服器尚未設定 GEMINI_API_KEY。');
  const keys = ['bpCount', 'withinUpperLimit', 'aboveUpperLimit', 'medCheckins'];
  const extra = ['morningCount', 'morningX', 'eveningCount', 'eveningX', 'recordedMedicationDays',
    'medicationSlots', 'lifestyleDays', 'lifestyleNextDayMeasurements'];
  const actual = stats && typeof stats === 'object' && !Array.isArray(stats) ? Object.keys(stats).sort().join(',') : '';
  const extended = actual === keys.concat(extra).sort().join(',');
  if (actual !== keys.slice().sort().join(',') && !extended) {
    throw new Error('AI 統計資料格式不正確。');
  }
  (extended ? keys.concat(extra) : keys).forEach(function (name) {
    if (!Number.isInteger(stats[name]) || stats[name] < 0 || stats[name] > 100000) throw new Error('AI 統計數值不正確。');
  });
  if (stats.withinUpperLimit + stats.aboveUpperLimit !== stats.bpCount) throw new Error('AI 統計數量不一致。');
  if (extended && (stats.morningCount + stats.eveningCount !== stats.bpCount ||
      stats.morningX > stats.morningCount || stats.eveningX > stats.eveningCount ||
      stats.morningX + stats.eveningX !== stats.aboveUpperLimit || stats.medCheckins > stats.medicationSlots ||
      stats.recordedMedicationDays > 13 || stats.lifestyleDays > 14 ||
      (!stats.recordedMedicationDays && stats.medicationSlots !== 0) ||
      (stats.recordedMedicationDays && stats.medicationSlots % stats.recordedMedicationDays !== 0))) {
    throw new Error('AI 統計數量不一致。');
  }
  let prompt = '請根據以下家庭自行紀錄的去識別化統計，使用繁體中文整理回診時可以詢問醫師的問題。' +
    '資料很有限，切勿診斷、推斷是否正常、建議調整用藥或將上限內解讀為正常；提醒需由醫師確認。' +
    '血壓紀錄 ' + stats.bpCount + ' 筆，其中低於使用者設定上限 ' + stats.withinUpperLimit +
    ' 筆、達到或超過上限 ' + stats.aboveUpperLimit + ' 筆；服藥打卡共 ' + stats.medCheckins + ' 次。' +
    '打卡不代表實際服藥，亦不能推斷未打卡的狀況。';
  if (extended) {
    prompt += '以上為近14天的彙總，不含個別身分、藥名或日期。早上血壓 ' + stats.morningCount +
      ' 筆、X ' + stats.morningX + ' 筆；晚上血壓 ' + stats.eveningCount + ' 筆、X ' + stats.eveningX +
      ' 筆。已結束且有藥物打卡的日期有 ' + stats.recordedMedicationDays + ' 天，按目前藥單計算有 ' +
      stats.medicationSlots + ' 個項目，其中有 ' + stats.medCheckins + ' 個勾選。藥單生效期間未知，' +
      '不能由未勾選推斷漏服或計算實際服藥率。生活標籤有 ' + stats.lifestyleDays +
      ' 天，對應隔天的媽媽血壓有 ' + stats.lifestyleNextDayMeasurements +
      ' 筆；不可推論因果。未提供體重與血壓數值，不得臆測。';
  }
  let response;
  try {
    response = UrlFetchApp.fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent', {
      method: 'post',
      contentType: 'application/json',
      headers: { 'x-goog-api-key': key },
      payload: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
      muteHttpExceptions: true
    });
  } catch (error) {
    throw new Error('無法連線至 AI 服務，請檢查後端網路設定。');
  }
  if (response.getResponseCode() !== 200) throw new Error('AI 服務呼叫失敗（HTTP ' + response.getResponseCode() + '），請檢查後端設定。');
  const body = JSON.parse(response.getContentText());
  const parts = body.candidates && body.candidates[0] && body.candidates[0].content && body.candidates[0].content.parts;
  if (!Array.isArray(parts)) throw new Error('AI 服務未回傳可用內容。');
  const text = parts.map(function (part) { return part.text || ''; }).join('').trim();
  if (!text) throw new Error('AI 服務未回傳文字。');
  return text.slice(0, 12000);
}

function doPost(e) {
  let request;
  let authorized = false;
  try {
    request = JSON.parse(e.postData.contents);
    authorize_(request.token);
    authorized = true;
    if (!validRequestId_(request.id)) throw new Error('請求識別碼不正確。');
    const cache = CacheService.getScriptCache();
    if (request.action === 'generateAiSummary') {
      if (!cache.get('op_' + request.id)) {
        const key = properties_().getProperty('GEMINI_API_KEY');
        const result = !key || !key.trim()
          ? { code: 'AI_KEY_MISSING' }
          : { code: 'OK', text: ai_(request.data) };
        cache.put('op_' + request.id, JSON.stringify({ ok: true, result: result }), 21600);
      }
    } else if (request.type === 'ai') {
      if (!cache.get('op_' + request.id)) {
        cache.put('op_' + request.id, JSON.stringify({ ok: true, result: ai_(request.data) }), 21600);
      }
    } else {
      locked_(function () {
        if (cache.get('op_' + request.id)) return;
        if (request.type === 'bp') bp_(request.data);
        else if (request.type === 'schedule') schedule_(request.data);
        else if (request.type === 'checkin') checkin_(request.data);
        else throw new Error('未知的寫入操作。');
        cache.put('op_' + request.id, JSON.stringify({ ok: true, result: null }), 21600);
      });
    }
  } catch (error) {
    if (authorized && request && validRequestId_(request.id)) {
      CacheService.getScriptCache().put('op_' + request.id, JSON.stringify({ ok: false, error: String(error.message || error) }), 21600);
    }
  }
  return ContentService.createTextOutput('請透過橋接確認結果。').setMimeType(ContentService.MimeType.TEXT);
}
