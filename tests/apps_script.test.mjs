// Runs Code.gs + Catalog.gs against an in-memory fake of SpreadsheetApp. Run: node tests/apps_script.test.mjs
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import crypto from 'node:crypto';

class Sheet {
  constructor(name) { this.name = name; this.rows = []; }
  getLastRow() { return this.rows.length; }
  getLastColumn() { return Math.max(0, ...this.rows.map(r => r.length)); }
  setRightToLeft() {} setFrozenRows() {}
  appendRow(r) { this.rows.push(r.slice()); }
  deleteRow(i) { this.rows.splice(i - 1, 1); }
  deleteRows(i, n) { this.rows.splice(i - 1, n); }
  getRange(r, c, nr = 1, nc = 1) {
    const sh = this;
    if (typeof r === 'string') return { setNumberFormat() { return this; } };
    return {
      getValues: () => Array.from({ length: nr }, (_, i) => Array.from({ length: nc }, (_, j) => sh.rows[r - 1 + i]?.[c - 1 + j] ?? '')),
      setValues(v) { v.forEach((row, i) => row.forEach((x, j) => { (sh.rows[r - 1 + i] ||= [])[c - 1 + j] = x; })); return this; },
      setValue(x) { (sh.rows[r - 1] ||= [])[c - 1] = x; return this; },
      clearContent() { for (let i = 0; i < nr; i++) for (let j = 0; j < nc; j++) if (sh.rows[r - 1 + i]) sh.rows[r - 1 + i][c - 1 + j] = ''; return this; },
      setFontWeight() { return this; }
    };
  }
}
const sheets = new Map();
const ss = {
  getSheetByName: n => sheets.get(n) || null,
  insertSheet: n => { const s = new Sheet(n); sheets.set(n, s); return s; },
  getSheets: () => [...sheets.values()], deleteSheet: s => sheets.delete(s.name)
};
const props = new Map();
const ctx = {
  SpreadsheetApp: { getActive: () => ss, getUi: () => { throw new Error('no ui'); }, flush() {} },
  PropertiesService: { getScriptProperties: () => ({ getProperty: k => props.get(k) ?? null, setProperty: (k, v) => props.set(k, v) }) },
  LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
  Utilities: {
    getUuid: () => crypto.randomUUID(),
    computeDigest: (_a, s) => [...crypto.createHash('md5').update(s).digest()],
    base64Encode: b => Buffer.from(b).toString('base64'),
    DigestAlgorithm: { MD5: 'md5' }, Charset: { UTF_8: 'utf8' }
  },
  ContentService: { createTextOutput: s => ({ setMimeType() { return JSON.parse(s); } }), MimeType: { JSON: 'json' } },
  Logger: { log() {} }, console
};
vm.createContext(ctx);
for (const f of ['Catalog.gs', 'Code.gs']) vm.runInContext(readFileSync(new URL(`../apps-script/${f}`, import.meta.url), 'utf8'), ctx);

let fail = 0;
const ok = (label, cond, extra = '') => { if (!cond) fail++; console.log(`${cond ? '✓' : '✗'} ${label} ${extra}`); };
const post = body => ctx.doPost({ postData: { contents: JSON.stringify(body) } });

ctx.setup();
ctx.setup(); // running twice must be harmless
const key = props.get('API_KEY');
ok('sheets created', ['List', 'History', 'Categories', 'Catalog', 'Learned'].every(n => sheets.has(n)));
ok('catalog seeded once', sheets.get('Catalog').rows.length === ctx.CATALOG_SEED.length + 1, sheets.get('Catalog').rows.length);
ok('wrong key rejected', post({ key: 'nope', action: 'init' }).error === 'unauthorized');

let r = post({ key, action: 'init' });
ok('init returns catalog', r.ok && r.catalog.length === ctx.CATALOG_SEED.length && r.categories.length === ctx.CATEGORIES_SEED.length);
r = post({ key, action: 'init', catalogVersion: r.catalogVersion });
ok('catalog skipped when version matches', r.ok && r.catalog === undefined);

const item = (id, name, category) => ({ id, name, qty: '', note: '', category, addedBy: 'א', addedAt: new Date().toISOString() });
r = post({ key, action: 'ops', ops: [{ op: 'add', item: item('a', 'חלב', 'dairy') }, { op: 'add', item: item('b', '=HACK()', 'other') }, { op: 'add', item: item('a', 'חלב', 'dairy') }] });
ok('add + idempotent re-add', r.list.length === 2, JSON.stringify(r.list.map(i => i.name)));
ok('formula injection neutralised', r.list[1].name === "'=HACK()");
const rev = r.rev;
ok('poll unchanged', post({ key, action: 'list', rev }).unchanged === true);

r = post({ key, action: 'ops', ops: [{ op: 'update', id: 'a', fields: { qty: '2', note: 'בלי לקטוז' } }, { op: 'check', id: 'a', by: 'ב' }] });
ok('update + check moves to history', r.list.length === 1 && sheets.get('History').rows.length === 2 && sheets.get('History').rows[1][2] === '2');
ok('poll sees change', post({ key, action: 'list', rev }).list.length === 1);
r = post({ key, action: 'ops', ops: [{ op: 'restore', id: 'a' }, { op: 'restore', id: 'a' }] });
ok('restore (undo), twice is harmless', r.list.length === 2 && sheets.get('History').rows.length === 1);
r = post({ key, action: 'ops', ops: [{ op: 'learn', term: 'ממרח פיסטוק', category: 'breakfast', by: 'א' }, { op: 'learn', term: 'ממרח פיסטוק', category: 'snacks', by: 'ב' }, { op: 'remove', id: 'b' }] });
ok('learn upserts, remove skips history', sheets.get('Learned').rows.length === 2 && sheets.get('Learned').rows[1][1] === 'snacks' && r.list.length === 1 && sheets.get('History').rows.length === 1);
post({ key, action: 'ops', ops: [{ op: 'check', id: 'a', by: 'א' }] });
r = post({ key, action: 'init' });
ok('frequent from history', r.frequent.length === 1 && r.frequent[0][0] === 'חלב' && r.learned[0][1] === 'snacks', JSON.stringify(r.frequent));
// ── migration from the old 24-department layout ──
const L = sheets.get('List'), C = sheets.get('Categories'), Lr = sheets.get('Learned');
C.rows = [['id', 'name', 'order', 'icon'], ['dairy', 'מוצרי חלב וביצים', 3, ''], ['dairy', 'גבינות', 4, ''], ['fish', 'דגים', 7, ''], ['deli', 'מעדנייה', 5, '']];
L.rows = [L.rows[0],
  ['x1', 'נקניקיות', '', '', 'deli', '', ''], ['x2', 'חומוס', '', '', 'deli', '', ''], ['x3', 'סלמון', '', '', 'fish', '', ''],
  ['x4', 'קישקע', '', '', 'meat', '', ''], ['x5', 'משהו שלא במילון', '', '', 'canned', '', ''], ['x6', 'קוטג\'', '', '', 'diary', '', '']];
Lr.rows = [Lr.rows[0], ['שימורי שעועית ברוטב עגבניות', 'canned', '', ''], ['קישקע', 'meat', '', '']];
ctx.updateDepartments();
ctx.updateDepartments(); // twice is harmless
const cat = id => L.rows.find(r => r[0] === id)[4];
ok('departments replaced', C.rows.filter(r => r[0] && r[0] !== 'id').length === ctx.CATEGORIES_SEED.length && !C.rows.some(r => r[0] === 'fish'));
ok('deli meat → meat, salad → salads', cat('x1') === 'meat' && cat('x2') === 'salads', cat('x1') + ' ' + cat('x2'));
ok('fish → meat, unchanged stays, unknown canned → cooking, diary → dairy', cat('x3') === 'meat' && cat('x4') === 'meat' && cat('x5') === 'cooking' && cat('x6') === 'dairy');
ok('learned re-filed', Lr.rows[1][1] === 'cooking' && Lr.rows[2][1] === 'meat');
ok('catalog rewritten', sheets.get('Catalog').rows.filter(r => r[0]).length === ctx.CATALOG_SEED.length + 1);
// ── an old phone still sends old department ids ──
ctx.applyOps_([{ op: 'add', item: { id: 'o1', name: 'שמן קנולה', category: 'oils' } }, { op: 'update', id: 'x4', fields: { category: 'fish' } },
  { op: 'learn', term: 'שמן זית', category: 'oils' }]);
ok('old ids stored as new', L.rows.find(r => r[0] === 'o1')[4] === 'cooking' && L.rows.find(r => r[0] === 'x4')[4] === 'meat'
  && Lr.rows.find(r => r[0] === 'שמן זית')[1] === 'cooking');
console.log(fail ? `\n${fail} FAILED` : '\nall passed');
process.exit(fail ? 1 : 0);
