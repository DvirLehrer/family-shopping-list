/**
 * Family shopping list — Google Sheets backend (Google Apps Script web app).
 *
 * Sheets:
 *   List        – the live shopping list
 *   History     – bought items (used for "usually bought" suggestions)
 *   Categories  – departments, in store-walking order (edit freely)
 *   Catalog     – product term → department (edit freely; the app picks changes up on next open)
 *   Learned     – departments the family chose for unknown products (overrides Catalog)
 *
 * The app talks to this script with POST requests that carry a secret key.
 */

var SHEET = { list: 'List', history: 'History', categories: 'Categories', catalog: 'Catalog', learned: 'Learned' };
var COLS = {
  List: ['id', 'name', 'qty', 'note', 'category', 'addedBy', 'addedAt'],
  History: ['id', 'name', 'qty', 'note', 'category', 'addedBy', 'addedAt', 'boughtBy', 'boughtAt'],
  Categories: ['id', 'name', 'order', 'icon'],
  Catalog: ['term', 'category'],
  Learned: ['term', 'category', 'by', 'at']
};
var HISTORY_MAX_ROWS = 5000;

// ───────────────────────── menu & first-time setup ─────────────────────────

function onOpen() {
  SpreadsheetApp.getUi().createMenu('🛒 רשימת קניות')
    .addItem('הגדרה ראשונית', 'setup')
    .addItem('קישור לשיתוף', 'showShareLink')
    .addItem('עדכון מחלקות למבנה החדש', 'updateDepartments')
    .addSeparator()
    .addItem('טען מחדש את מילון המוצרים (דורס שינויים ב-Catalog)', 'reloadCatalog')
    .addToUi();
}

/** Creates the sheets, fills departments + catalog, creates the secret key. Safe to run again. */
function setup() {
  var ss = SpreadsheetApp.getActive();
  Object.keys(COLS).forEach(function (name) {
    var sh = ss.getSheetByName(name) || ss.insertSheet(name);
    sh.setRightToLeft(true);
    if (name !== 'Categories') sh.getRange('A:I').setNumberFormat('@'); // plain text: "1/2" must not become a date
    if (sh.getLastRow() === 0) {
      sh.getRange(1, 1, 1, COLS[name].length).setValues([COLS[name]]).setFontWeight('bold');
      sh.setFrozenRows(1);
    }
  });
  var cats = ss.getSheetByName(SHEET.categories);
  if (cats.getLastRow() < 2) cats.getRange(2, 1, CATEGORIES_SEED.length, 4).setValues(CATEGORIES_SEED);
  var catalog = ss.getSheetByName(SHEET.catalog);
  if (catalog.getLastRow() < 2) writeCatalog_(catalog);
  var def = ss.getSheetByName('Sheet1') || ss.getSheetByName('גיליון1');
  if (def && def.getLastRow() === 0 && ss.getSheets().length > 1) ss.deleteSheet(def);
  getKey_();
  bump_();
  try {
    SpreadsheetApp.getUi().alert('✅ ההגדרה הושלמה',
      'נוצרו הגיליונות ומילון של ' + CATALOG_SEED.length + ' מוצרים.\nהשלב הבא: פריסה (Deploy) כ-Web app — לפי המדריך.',
      SpreadsheetApp.getUi().ButtonSet.OK);
  } catch (e) { Logger.log('setup done'); }
}

/**
 * Moves an existing sheet to the current department layout (13 departments, Dec 2026).
 * Rewrites Categories + Catalog from Catalog.gs and re-files every row in List, History and Learned.
 * Safe to run more than once.
 */
var OLD_DEPARTMENTS = {
  cheese: 'dairy', diary: 'dairy', deli: 'salads', fish: 'meat', dry: 'cooking', canned: 'cooking',
  baking: 'cooking', oils: 'cooking', coffee: 'breakfast', alcohol: 'drinks', disposable: 'cleaning',
  hygiene: 'pharm', health: 'pharm', baby: 'pharm', pets: 'other'
};
/** An old department id (sent by a phone that still runs the old layout) → the current one. */
function canon_(id) {
  id = String(id || '').trim();
  return OLD_DEPARTMENTS[id] || id;
}

function updateDepartments() {
  var ss = SpreadsheetApp.getActive();
  var valid = {};
  CATEGORIES_SEED.forEach(function (c) { valid[c[0]] = true; });
  var byTerm = {};
  CATALOG_SEED.forEach(function (r) { byTerm[String(r[0]).trim()] = r[1]; });

  var cats = ss.getSheetByName(SHEET.categories);
  if (cats.getLastRow() > 1) cats.getRange(2, 1, cats.getLastRow() - 1, 4).clearContent();
  cats.getRange(2, 1, CATEGORIES_SEED.length, 4).setValues(CATEGORIES_SEED);
  var catalog = ss.getSheetByName(SHEET.catalog);
  if (catalog.getLastRow() > 1) catalog.getRange(2, 1, catalog.getLastRow() - 1, 2).clearContent();
  writeCatalog_(catalog);

  // [sheet, column of the name, column of the department] (1-based)
  var moved = 0;
  [[SHEET.list, 2, 5], [SHEET.history, 2, 5], [SHEET.learned, 1, 2]].forEach(function (t) {
    var sh = ss.getSheetByName(t[0]);
    if (!sh || sh.getLastRow() < 2) return;
    var range = sh.getRange(2, 1, sh.getLastRow() - 1, t[2]);
    var rows = range.getValues();
    rows.forEach(function (r) {
      var old = String(r[t[2] - 1]).trim();
      if (!old || valid[old]) return;               // already a current department
      var known = byTerm[String(r[t[1] - 1]).trim()];
      r[t[2] - 1] = known || OLD_DEPARTMENTS[old] || 'other';
      moved++;
    });
    range.setValues(rows);
  });
  bump_();
  try {
    SpreadsheetApp.getUi().alert('✅ המחלקות עודכנו',
      CATEGORIES_SEED.length + ' מחלקות, ' + CATALOG_SEED.length + ' מוצרים במילון, ' + moved + ' שורות הועברו למחלקה החדשה.\nבאפליקציה: ⋮ ← רענון.',
      SpreadsheetApp.getUi().ButtonSet.OK);
  } catch (e) { Logger.log('updated, moved ' + moved); }
}

function reloadCatalog() {
  var sh = SpreadsheetApp.getActive().getSheetByName(SHEET.catalog);
  if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, 2).clearContent();
  writeCatalog_(sh);
  bump_();
}

function writeCatalog_(sh) {
  sh.getRange(2, 1, CATALOG_SEED.length, 2).setValues(CATALOG_SEED);
}

function showShareLink() {
  var ui = SpreadsheetApp.getUi();
  var props = PropertiesService.getScriptProperties();
  var appUrl = props.getProperty('APP_URL');
  if (!appUrl) {
    var r = ui.prompt('כתובת האפליקציה', 'הדבק את כתובת האפליקציה (GitHub Pages), למשל:\nhttps://username.github.io/family-shopping-list/', ui.ButtonSet.OK_CANCEL);
    if (r.getSelectedButton() !== ui.Button.OK) return;
    appUrl = r.getResponseText().trim();
    props.setProperty('APP_URL', appUrl);
  }
  var link = appUrl.replace(/#.*$/, '') + '#k=' + getKey_();
  var html = HtmlService.createHtmlOutput(
    '<div dir="rtl" style="font-family:Arial;font-size:14px">' +
    '<p>שלחו את הקישור הזה לבני המשפחה (במייל או בוואטסאפ).<br>מי שיש לו את הקישור יכול לראות ולערוך את הרשימה.</p>' +
    '<textarea style="width:100%;height:80px" dir="ltr" onclick="this.select()">' + link + '</textarea></div>'
  ).setWidth(460).setHeight(200);
  ui.showModalDialog(html, 'קישור לשיתוף');
}

/** Manual edits in the sheet should reach the phones too. */
function onEdit() { bump_(); }

// ───────────────────────── web app ─────────────────────────

function doGet() {
  return json_({ ok: true, app: 'family-shopping-list' });
}

function doPost(e) {
  var req;
  try { req = JSON.parse(e.postData.contents); } catch (err) { return json_({ ok: false, error: 'bad request' }); }
  if (!req || req.key !== getKey_()) return json_({ ok: false, error: 'unauthorized' });
  try {
    switch (req.action) {
      case 'init': return json_(init_(req));
      case 'list': return json_(listIfChanged_(req.rev));
      case 'ops': return json_(applyOps_(req.ops || []));
      default: return json_({ ok: false, error: 'unknown action' });
    }
  } catch (err) {
    return json_({ ok: false, error: String(err && err.message || err) });
  }
}

function init_(req) {
  var ss = SpreadsheetApp.getActive();
  var catalog = rows_(ss.getSheetByName(SHEET.catalog)).filter(function (r) { return r[0] && r[1]; })
    .map(function (r) { return [String(r[0]), String(r[1])]; });
  var version = digest_(JSON.stringify(catalog));
  var categories = rows_(ss.getSheetByName(SHEET.categories)).filter(function (r) { return r[0]; })
    .map(function (r) { return [String(r[0]), String(r[1]), Number(r[2]) || 0, String(r[3] || '')]; })
    .sort(function (a, b) { return a[2] - b[2]; });
  var learned = rows_(ss.getSheetByName(SHEET.learned)).filter(function (r) { return r[0] && r[1]; })
    .map(function (r) { return [String(r[0]), canon_(String(r[1]))]; });
  var out = {
    ok: true,
    categories: categories,
    learned: learned,
    frequent: frequent_(),
    catalogVersion: version,
    list: readList_(),
    rev: rev_()
  };
  if (req.catalogVersion !== version) out.catalog = catalog;
  return out;
}

function listIfChanged_(rev) {
  var cur = rev_();
  if (rev && String(rev) === cur) return { ok: true, unchanged: true, rev: cur };
  return { ok: true, list: readList_(), rev: cur };
}

/** Applies a batch of operations from one phone. Every op is idempotent (safe to resend). */
function applyOps_(ops) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var ss = SpreadsheetApp.getActive();
    var list = ss.getSheetByName(SHEET.list);
    var history = ss.getSheetByName(SHEET.history);
    var now = new Date().toISOString();
    ops.forEach(function (op) {
      var row;
      switch (op.op) {
        case 'add':
          if (findRow_(list, op.item.id)) break;
          op.item.category = canon_(op.item.category);
          list.appendRow(toRow_(COLS.List, op.item));
          break;
        case 'update':
          row = findRow_(list, op.id);
          if (!row) break;
          if (op.fields.category !== undefined) op.fields.category = canon_(op.fields.category);
          ['name', 'qty', 'note', 'category'].forEach(function (f) {
            if (op.fields[f] !== undefined) list.getRange(row, COLS.List.indexOf(f) + 1).setValue(clean_(op.fields[f]));
          });
          break;
        case 'check': // bought → move to History
          row = findRow_(list, op.id);
          if (!row) break;
          var vals = list.getRange(row, 1, 1, COLS.List.length).getValues()[0];
          history.appendRow(vals.concat([clean_(op.by), now]));
          list.deleteRow(row);
          break;
        case 'remove': // deleted by mistake / not needed → no history
          row = findRow_(list, op.id);
          if (row) list.deleteRow(row);
          break;
        case 'restore': // undo of "check"
          if (findRow_(list, op.id)) break;
          row = findRow_(history, op.id, true);
          if (!row) break;
          var h = history.getRange(row, 1, 1, COLS.List.length).getValues()[0];
          list.appendRow(h);
          history.deleteRow(row);
          break;
        case 'learn':
          upsertLearned_(ss.getSheetByName(SHEET.learned), op.term, canon_(op.category), op.by, now);
          break;
      }
    });
    if (history.getLastRow() > HISTORY_MAX_ROWS + 500) history.deleteRows(2, history.getLastRow() - 1 - HISTORY_MAX_ROWS);
    SpreadsheetApp.flush();
    bump_();
    return { ok: true, list: readList_(), rev: rev_() };
  } finally {
    lock.releaseLock();
  }
}

// ───────────────────────── helpers ─────────────────────────

function readList_() {
  return rows_(SpreadsheetApp.getActive().getSheetByName(SHEET.list))
    .filter(function (r) { return r[0] && r[1]; })
    .map(function (r) {
      var o = {};
      COLS.List.forEach(function (c, i) { o[c] = r[i] instanceof Date ? r[i].toISOString() : String(r[i]); });
      return o;
    });
}

/** Most-bought items in the last 6 months: [name, count, category]. */
function frequent_() {
  var since = Date.now() - 183 * 864e5;
  var counts = {};
  rows_(SpreadsheetApp.getActive().getSheetByName(SHEET.history)).forEach(function (r) {
    var at = new Date(r[8]).getTime();
    if (!r[1] || (at && at < since)) return;
    var k = String(r[1]).trim();
    counts[k] = counts[k] || [k, 0, String(r[4] || '')];
    counts[k][1]++;
  });
  return Object.keys(counts).map(function (k) { return counts[k]; })
    .sort(function (a, b) { return b[1] - a[1]; }).slice(0, 60);
}

function upsertLearned_(sh, term, category, by, now) {
  term = clean_(term);
  if (!term || !category) return;
  var data = rows_(sh);
  for (var i = 0; i < data.length; i++) {
    if (String(data[i][0]).trim() === term) {
      sh.getRange(i + 2, 2, 1, 3).setValues([[category, clean_(by), now]]);
      return;
    }
  }
  sh.appendRow([term, category, clean_(by), now]);
}

function rows_(sh) {
  if (!sh || sh.getLastRow() < 2) return [];
  return sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues();
}

function findRow_(sh, id, fromBottom) {
  if (!id || sh.getLastRow() < 2) return 0;
  var ids = sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues();
  if (fromBottom) { for (var i = ids.length - 1; i >= 0; i--) if (String(ids[i][0]) === String(id)) return i + 2; }
  else { for (var j = 0; j < ids.length; j++) if (String(ids[j][0]) === String(id)) return j + 2; }
  return 0;
}

function toRow_(cols, obj) {
  return cols.map(function (c) { return clean_(obj[c]); });
}

/** Plain text only, and never let a cell be read as a formula. */
function clean_(v) {
  var s = v === undefined || v === null ? '' : String(v).slice(0, 200);
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}

function getKey_() {
  var props = PropertiesService.getScriptProperties();
  var key = props.getProperty('API_KEY');
  if (!key) {
    key = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '').slice(0, 8);
    props.setProperty('API_KEY', key);
  }
  return key;
}

function rev_() {
  return PropertiesService.getScriptProperties().getProperty('REV') || '0';
}
function bump_() {
  // unique on every write (two writes in the same millisecond must still look different)
  PropertiesService.getScriptProperties().setProperty('REV', Date.now().toString(36) + Math.random().toString(36).slice(2, 8));
}

function digest_(s) {
  return Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, s, Utilities.Charset.UTF_8));
}

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}
