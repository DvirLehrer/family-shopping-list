import { createMatcher, normalize, parseQuantity } from './matcher.js';

const APP_VERSION = 12;

// ───────────────────────── config & storage ─────────────────────────
const LS = {
  key: 'fsl.key', api: 'fsl.api', catalog: 'fsl.catalog',
  state: 'fsl.state', outbox: 'fsl.outbox', demo: 'fsl.demo'
};
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const save = (k, v) => localStorage.setItem(k, JSON.stringify(v));

// The share link looks like  https://…/#k=SECRET  (optionally &u=API_URL). Store it and clean the address bar.
(() => {
  const h = new URLSearchParams(location.hash.slice(1));
  if (h.get('k')) localStorage.setItem(LS.key, JSON.stringify(h.get('k')));
  if (h.get('u')) localStorage.setItem(LS.api, JSON.stringify(h.get('u')));
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);
})();
const API = load(LS.api, '') || (window.APP_CONFIG || {}).API_URL || '';
const KEY = load(LS.key, '');
const DEMO = !API;

// ───────────────────────── state ─────────────────────────
let categories = [];            // [{id, name, order, icon}]
let catById = new Map();
let serverList = [];            // items as the sheet has them
let rev = null;
let outbox = load(LS.outbox, []); // changes not yet confirmed by the sheet
const inflight = new Set();     // opIds currently being sent
let learned = [];
let frequent = [];              // [name, count, category]
let catalog = load(LS.catalog, { version: null, catalog: [] });
let matcher = createMatcher();
// Departments start folded every time the app opens (shopping goes aisle by aisle); opened ones are kept until reload.
const expanded = new Set();
let epoch = 0;                  // bumps whenever a send succeeds (stale poll answers are ignored)

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const sameName = (a, b) => normalize(a) === normalize(b);

// Department ids from the old 24-department layout (before Dec 2026), still sent by phones that were not reopened.
const LEGACY = {
  cheese: 'dairy', diary: 'dairy', deli: 'salads', fish: 'meat', dry: 'cooking', canned: 'cooking',
  baking: 'cooking', oils: 'cooking', coffee: 'breakfast', alcohol: 'drinks', disposable: 'cleaning',
  hygiene: 'pharm', health: 'pharm', baby: 'pharm', pets: 'other'
};
/** The department an id belongs to now ('other' if unknown). */
const catOf = id => catById.has(id) ? id : catById.has(LEGACY[id]) ? LEGACY[id] : 'other';

function setCategories(rows) {
  categories = rows.map(r => Array.isArray(r) ? { id: r[0], name: r[1], order: +r[2] || 0, icon: r[3] || '' } : r)
    .sort((a, b) => a.order - b.order)
    .filter((c, i, all) => c.id && all.findIndex(x => x.id === c.id) === i); // same id twice in the sheet → keep the first
  if (!categories.some(c => c.id === 'other')) categories.push({ id: 'other', name: 'אחר', order: 999, icon: '🛒' });
  catById = new Map(categories.map(c => [c.id, c]));
}

function rebuildMatcher() {
  matcher = createMatcher({
    catalog: catalog.catalog.map(([t, c]) => [t, catOf(c)]),
    learned: learned.map(([t, c]) => [t, catOf(c)]),
    history: frequent.map(([name, count]) => [name, count])
  });
}

function saveState() {
  save(LS.state, { categories, learned, frequent, list: serverList, rev });
}
function saveOutbox() { save(LS.outbox, outbox); }

// ───────────────────────── backend ─────────────────────────
const backend = DEMO ? demoBackend() : {
  async call(action, payload = {}) {
    // text/plain body = "simple" request, so no CORS preflight (Apps Script can't answer one)
    const res = await fetch(API, { method: 'POST', body: JSON.stringify({ key: KEY, action, ...payload }) });
    const json = await res.json();
    if (!json.ok) throw Object.assign(new Error(json.error || 'error'), { server: true });
    return json;
  }
};

/** Same behaviour as the Apps Script, kept in this phone only. Used until the sheet is connected. */
function demoBackend() {
  const get = () => load(LS.demo, { list: [], history: [], learned: [], rev: '1' });
  let seed;
  return {
    async call(action, p = {}) {
      const s = get();
      if (action === 'init') {
        seed = seed || await fetch('seed.json').then(r => r.json());
        const version = 'seed-' + seed.catalog.length;
        const counts = {};
        for (const h of s.history) (counts[h.name] ||= [h.name, 0, h.category])[1]++;
        return {
          ok: true, categories: seed.categories, learned: s.learned, catalogVersion: version,
          catalog: p.catalogVersion === version ? undefined : seed.catalog,
          frequent: Object.values(counts).sort((a, b) => b[1] - a[1]).slice(0, 60),
          list: s.list, rev: s.rev
        };
      }
      if (action === 'list') return p.rev === s.rev ? { ok: true, unchanged: true, rev: s.rev } : { ok: true, list: s.list, rev: s.rev };
      if (action === 'ops') {
        for (const o of p.ops) {
          const i = s.list.findIndex(x => x.id === (o.id || o.item?.id));
          if (o.op === 'add' && i < 0) s.list.push(o.item);
          if (o.op === 'update' && i >= 0) Object.assign(s.list[i], o.fields);
          if (o.op === 'check' && i >= 0) s.history.push({ ...s.list.splice(i, 1)[0], boughtBy: o.by, boughtAt: new Date().toISOString() });
          if (o.op === 'remove' && i >= 0) s.list.splice(i, 1);
          if (o.op === 'restore' && i < 0) {
            const h = s.history.map(x => x.id).lastIndexOf(o.id);
            if (h >= 0) { const { boughtBy, boughtAt, ...item } = s.history.splice(h, 1)[0]; s.list.push(item); }
          }
          if (o.op === 'learn') { s.learned = s.learned.filter(([t]) => t !== o.term); s.learned.push([o.term, o.category]); }
        }
        s.rev = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
        save(LS.demo, s);
        return { ok: true, list: s.list, rev: s.rev };
      }
    }
  };
}

// ───────────────────────── local view = sheet + pending changes ─────────────────────────
function applyOp(list, o) {
  switch (o.op) {
    case 'add': return list.some(i => i.id === o.item.id) ? list : [...list, { ...o.item }];
    case 'update': return list.map(i => (i.id === o.id ? { ...i, ...o.fields } : i));
    case 'check':
    case 'remove': return list.filter(i => i.id !== o.id);
    case 'restore': return !o.item || list.some(i => i.id === o.id) ? list : [...list, { ...o.item }];
    default: return list;
  }
}
const viewList = () => outbox.reduce(applyOp, serverList);

// ───────────────────────── sync ─────────────────────────
let flushTimer = null, sending = false;

function queue(op) {
  op.opId = uid();
  outbox.push(op);
  saveOutbox();
  render();
  scheduleFlush();
  return op;
}
function scheduleFlush(ms = 700) {
  clearTimeout(flushTimer);
  flushTimer = setTimeout(flush, ms);
}
async function flush() {
  flushTimer = null;
  if (sending || !outbox.length) return updateSync();
  sending = true;
  const batch = outbox.slice();
  batch.forEach(o => inflight.add(o.opId));
  updateSync('pending');
  try {
    const r = await backend.call('ops', { ops: batch.map(({ item, opId, ...o }) => (o.op === 'restore' ? o : { ...o, ...(item && { item }) })) });
    const sent = new Set(batch.map(o => o.opId));
    outbox = outbox.filter(o => !sent.has(o.opId));
    saveOutbox();
    serverList = r.list; rev = r.rev; epoch++;
    saveState();
    updateSync('ok');
  } catch (e) {
    updateSync(e.server ? 'error' : 'offline');
    if (!e.server) scheduleFlush(8000);
  } finally {
    batch.forEach(o => inflight.delete(o.opId));
    sending = false;
    render();
    if (outbox.length && !flushTimer) scheduleFlush(300);
  }
}

let polls = 0;
async function poll(force = false) {
  if (document.hidden) return;
  if (outbox.length) return flush();
  const startEpoch = epoch;
  try {
    const r = await backend.call('list', { rev: force ? null : rev });
    if (epoch !== startEpoch || outbox.length) return; // a newer answer already arrived
    if (!r.unchanged) { serverList = r.list; rev = r.rev; saveState(); render(); }
    updateSync('ok');
  } catch (e) {
    updateSync(e.server ? 'error' : 'offline');
  }
}

function updateSync(state) {
  const el = $('sync');
  if (state) el.dataset.state = state;
  const s = el.dataset.state || 'ok';
  const pending = outbox.length;
  el.className = 'sync ' + (pending && s === 'ok' ? 'pending' : s === 'error' ? 'offline' : s);
  $('syncText').textContent = DEMO ? 'הדגמה'
    : s === 'offline' ? (pending ? `אין חיבור · ${pending} ממתינים` : 'אין חיבור')
    : s === 'error' ? 'שגיאה'
    : pending || s === 'pending' ? 'שומר…' : 'מסונכרן';
}

// ───────────────────────── render ─────────────────────────
function render() {
  const items = viewList();
  const groups = new Map();
  for (const it of items) {
    const cat = catOf(it.category);
    if (!groups.has(cat)) groups.set(cat, []);
    groups.get(cat).push(it);
  }
  const ordered = categories.filter(c => groups.has(c.id));
  const allOpen = ordered.length > 0 && ordered.every(c => expanded.has(c.id));
  $('list').innerHTML = (ordered.length > 1
    ? `<div class="list-tools"><button type="button" data-all="${allOpen ? 'close' : 'open'}">${allOpen ? 'סגור הכל ▴' : 'פתח הכל ▾'}</button></div>` : '')
    + ordered.map(c => {
    const its = groups.get(c.id).sort((a, b) => String(a.addedAt).localeCompare(String(b.addedAt)));
    const open = expanded.has(c.id);
    const preview = its.map(i => i.name).join(' · ');
    return `<section class="dept${open ? ' open' : ''}">
      <button type="button" class="dept-head" data-toggle="${esc(c.id)}" aria-expanded="${open}">
        <span class="dept-icon">${esc(c.icon)}</span>
        <span class="dept-text">
          <span class="dept-name">${esc(c.name)} <span class="n">${its.length}</span></span>
          ${open ? '' : `<span class="dept-preview">${esc(preview)}</span>`}
        </span>
        <span class="chev" aria-hidden="true"><svg viewBox="0 0 24 24" width="22" height="22"><path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg></span>
      </button>
      ${open ? `<div class="dept-items">${its.map(itemHtml).join('')}</div>` : ''}
    </section>`;
  }).join('');
  $('empty').hidden = items.length > 0;
  $('count').textContent = items.length === 0 ? '' : items.length === 1 ? 'פריט אחד' : `${items.length} פריטים`;
  updateSync();
}

function itemHtml(it) {
  const meta = it.note ? `<span class="note">${esc(it.note)}</span>` : '';
  const ask = catOf(it.category) === 'other';
  return `<div class="item" data-id="${esc(it.id)}">
    <button class="check" type="button" data-act="check" aria-label="סמן כנקנה: ${esc(it.name)}"></button>
    <button class="item-main" type="button" data-act="edit">
      <span class="item-name">${esc(it.name)}${it.qty ? `<span class="qty">${esc(it.qty)}</span>` : ''}</span>
      ${meta ? `<span class="item-meta">${meta}</span>` : ''}
    </button>
    ${ask ? `<button class="ask" type="button" data-act="pick">בחר מחלקה</button>` : ''}
  </div>`;
}

$('list').addEventListener('click', e => {
  const all = e.target.closest('[data-all]');
  if (all) {
    if (all.dataset.all === 'open') categories.forEach(c => expanded.add(c.id)); else expanded.clear();
    return render();
  }
  const head = e.target.closest('[data-toggle]');
  if (head) {
    const id = head.dataset.toggle;
    expanded.has(id) ? expanded.delete(id) : expanded.add(id);
    return render();
  }
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const row = btn.closest('.item');
  const item = viewList().find(i => i.id === row.dataset.id);
  if (!item) return;
  if (btn.dataset.act === 'check') checkItem(item, row);
  if (btn.dataset.act === 'edit') openEdit(item);
  if (btn.dataset.act === 'pick') openCategoryPicker(item);
});

// ───────────────────────── actions ─────────────────────────
function addItem(text, forced = null, extra = {}) {
  const r = matcher.classify(text);
  const name = (forced?.name || r.name).trim();
  const qty = (extra.qty || '').trim() || r.qty;
  const note = (extra.note || '').trim();
  if (!name) return;
  const existing = viewList().find(i => sameName(i.name, name));
  if (existing) {
    const fields = {};
    if (qty && qty !== existing.qty) fields.qty = qty;
    if (note && note !== existing.note) fields.note = note;
    if (Object.keys(fields).length) queue({ op: 'update', id: existing.id, fields });
    expanded.add(catOf(existing.category));
    render();
    flashItem(existing.id);
    toast(qty ? `"${existing.name}" כבר ברשימה, עודכנה הכמות` : `"${existing.name}" כבר ברשימה`);
    return;
  }
  const category = catOf(forced?.category || r.category);
  const item = { id: uid(), name, qty, note, category, addedBy: '', addedAt: new Date().toISOString() };
  expanded.add(category); // open the department it went into
  queue({ op: 'add', item });
  flashItem(item.id);
  const c = catById.get(category);
  if (c && category !== 'other') toast(`✓ נוסף ל${c.name}`);
}

function checkItem(item, row) {
  row?.classList.add('leaving');
  setTimeout(() => {
    const op = queue({ op: 'check', id: item.id, by: '' });
    bumpFrequent(item);
    toast(`✓ "${item.name}" נקנה`, 'בטל', () => undo(op, { op: 'restore', id: item.id, item }));
  }, row ? 200 : 0);
}

function removeItem(item) {
  const op = queue({ op: 'remove', id: item.id });
  toast(`"${item.name}" נמחק`, 'בטל', () => undo(op, { op: 'add', item }));
}

/** Undo: if the change was not sent yet just drop it, otherwise send the opposite change. */
function undo(op, opposite) {
  const i = outbox.findIndex(o => o.opId === op.opId);
  if (i >= 0 && !inflight.has(op.opId)) { outbox.splice(i, 1); saveOutbox(); render(); updateSync(); }
  else queue(opposite);
}

function setCategory(item, categoryId) {
  queue({ op: 'update', id: item.id, fields: { category: categoryId } });
  if (categoryId !== 'other') {
    queue({ op: 'learn', term: item.name, category: categoryId, by: '' });
    learned = learned.filter(([t]) => !sameName(t, item.name)).concat([[item.name, categoryId]]);
    matcher.learn(item.name, categoryId);
    saveState();
  }
}

function bumpFrequent(item) {
  const f = frequent.find(([n]) => sameName(n, item.name));
  if (f) f[1]++; else frequent.push([item.name, 1, item.category]);
  frequent.sort((a, b) => b[1] - a[1]);
  saveState();
}

function flashItem(id) {
  requestAnimationFrame(() => {
    const el = document.querySelector(`.item[data-id="${CSS.escape(id)}"]`);
    if (!el) return;
    el.classList.add('flash');
    el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    setTimeout(() => el.classList.remove('flash'), 1300);
  });
}

// ───────────────────────── composer + suggestions ─────────────────────────
const input = $('addInput');
const detailsOpen = () => !$('details').hidden;
function setDetails(open) {
  $('details').hidden = !open;
  $('detailsBtn').textContent = open ? '− בלי פירוט' : '+ כמות / הערה';
  $('detailsBtn').setAttribute('aria-expanded', open);
}
function updateAddBtn() {
  $('addBtn').classList.toggle('ready', input.value.trim().length > 0);
}
$('addForm').addEventListener('submit', e => {
  e.preventDefault();
  const text = input.value.trim();
  if (!text) { input.focus(); return; }
  addItem(text, null, detailsOpen() ? { qty: $('addQty').value, note: $('addNote').value } : {});
  input.value = $('addQty').value = $('addNote').value = '';
  setDetails(false);
  updateAddBtn();
  showSuggestions();
  input.focus();
});
$('detailsBtn').addEventListener('click', () => {
  setDetails(!detailsOpen());
  if (detailsOpen()) (input.value.trim() ? $('addQty') : input).focus();
});
input.addEventListener('input', () => { updateAddBtn(); showSuggestions(); });
input.addEventListener('focus', showSuggestions);
input.addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== input) $('suggest').hidden = true; }, 150));

function showSuggestions() {
  const box = $('suggest');
  const text = input.value.trim();
  const inList = new Set(viewList().map(i => normalize(i.name)));
  if (!text) {
    const chips = frequent.filter(([n]) => !inList.has(normalize(n))).slice(0, 16);
    if (!chips.length || document.activeElement !== input) { box.hidden = true; return; }
    box.innerHTML = `<div class="suggest-title">קונים בדרך כלל</div><div class="chips">${
      chips.map(([n, , c]) => `<button type="button" class="chip" data-name="${esc(n)}" data-cat="${esc(c)}">${esc(n)}</button>`).join('')}</div>`;
    box.hidden = false;
    return;
  }
  const list = matcher.suggest(text, 6).filter(s => !inList.has(normalize(s.term)));
  if (!list.length) { box.hidden = true; return; }
  box.innerHTML = list.map(s => `<button type="button" class="sug" data-name="${esc(s.term)}" data-cat="${esc(s.category || '')}">
      <span class="ic">${esc(catById.get(catOf(s.category))?.icon || '')}</span><span>${esc(s.term)}</span></button>`).join('');
  box.hidden = false;
}

// pointerdown + preventDefault keeps the keyboard open while tapping a suggestion
$('suggest').addEventListener('pointerdown', e => {
  const b = e.target.closest('[data-name]');
  if (!b) return;
  e.preventDefault();
  const { qty } = parseQuantity(input.value);
  addItem((qty ? qty + ' ' : '') + b.dataset.name, { name: b.dataset.name, category: b.dataset.cat || null },
    detailsOpen() ? { qty: $('addQty').value, note: $('addNote').value } : {});
  input.value = $('addQty').value = $('addNote').value = '';
  setDetails(false);
  updateAddBtn();
  showSuggestions();
});

// ───────────────────────── bottom sheet ─────────────────────────
function openSheet(html, onReady) {
  $('sheetBody').innerHTML = html;
  $('sheet').hidden = false;
  $('sheetBackdrop').hidden = false;
  onReady?.($('sheetBody'));
}
function closeSheet() {
  $('sheet').hidden = true;
  $('sheetBackdrop').hidden = true;
}
$('sheetBackdrop').addEventListener('click', closeSheet);

const catChips = selected => `<div class="chips">${categories.map(c =>
  `<button type="button" class="chip${c.id === selected ? ' on' : ''}" data-cat="${esc(c.id)}">${esc(c.icon)} ${esc(c.name)}</button>`).join('')}</div>`;

function openCategoryPicker(item) {
  openSheet(`<h2>לאיזו מחלקה שייך "${esc(item.name)}"?</h2>
    <p class="muted" style="margin-top:-6px;font-size:14px">בפעם הבאה שמישהו יכתוב את זה, זה ייכנס לבד.</p>
    ${catChips(item.category)}`, body => {
    body.querySelector('.chips').addEventListener('click', e => {
      const b = e.target.closest('[data-cat]');
      if (!b) return;
      setCategory(item, b.dataset.cat);
      closeSheet();
    });
  });
}

function openEdit(item) {
  let chosen = catOf(item.category);
  openSheet(`<h2>עריכה</h2>
    <label for="eName">מוצר</label><input id="eName" type="text" value="${esc(item.name)}">
    <div class="row">
      <div><label for="eQty">כמות</label><input id="eQty" type="text" value="${esc(item.qty)}" placeholder="למשל: 2, חצי קילו"></div>
      <div><label for="eNote">הערה</label><input id="eNote" type="text" value="${esc(item.note)}" placeholder="למשל: בלי לקטוז"></div>
    </div>
    <label>מחלקה</label>${catChips(chosen)}
    <div class="actions">
      <button type="button" class="btn primary" id="eSave">שמור</button>
      <button type="button" class="btn ghost" id="eBought">✓ נקנה</button>
      <button type="button" class="btn danger" id="eDel">מחק</button>
    </div>`, body => {
    body.querySelector('.chips').addEventListener('click', e => {
      const b = e.target.closest('[data-cat]');
      if (!b) return;
      chosen = b.dataset.cat;
      body.querySelectorAll('.chip').forEach(c => c.classList.toggle('on', c === b));
    });
    $('eSave').onclick = () => {
      const fields = {};
      const name = $('eName').value.trim() || item.name;
      if (name !== item.name) fields.name = name;
      if ($('eQty').value.trim() !== (item.qty || '')) fields.qty = $('eQty').value.trim();
      if ($('eNote').value.trim() !== (item.note || '')) fields.note = $('eNote').value.trim();
      let cat = chosen;
      if (fields.name && chosen === catOf(item.category)) cat = matcher.classify(name).category || chosen; // renamed → re-sort
      if (Object.keys(fields).length) queue({ op: 'update', id: item.id, fields });
      if (cat !== item.category) { // also fixes an old id
        if (cat === chosen) setCategory({ ...item, name }, cat);
        else queue({ op: 'update', id: item.id, fields: { category: cat } });
      }
      closeSheet();
    };
    $('eBought').onclick = () => { closeSheet(); checkItem(item); };
    $('eDel').onclick = () => { closeSheet(); removeItem(item); };
  });
}

function openSettings() {
  const canShare = !DEMO && KEY;
  openSheet(`<h2>הגדרות</h2>
    <div class="actions"><button type="button" class="btn primary" id="sReload">🔄 רענון (עדכון האפליקציה והמחלקות)</button></div>
    ${canShare ? `<div class="actions"><button type="button" class="btn ghost" id="sShare">📤 שליחת האפליקציה לבן משפחה</button></div>` : ''}
    ${installed() ? '' : `<div class="actions"><button type="button" class="btn ghost" id="sInstall">📲 התקנה כאפליקציה</button></div>`}
    ${viewList().length ? `<div class="actions"><button type="button" class="btn danger" id="sClear">🗑️ מחיקת כל הרשימה</button></div>` : ''}
    <div class="actions"><button type="button" class="btn ghost" id="sPrint">🖨️ הדפסת הרשימה</button></div>
    <p class="muted" style="font-size:14px">במילון: ${catalog.catalog.length.toLocaleString('he')} מוצרים ·
      נלמדו מהמשפחה: ${learned.length} ·
      ${DEMO ? 'מצב הדגמה (לא מחובר לגיליון)' : 'מחובר לגיליון'} · גרסה ${APP_VERSION}</p>`, () => {
    if ($('sShare')) $('sShare').onclick = shareApp;
    if ($('sInstall')) $('sInstall').onclick = () => { closeSheet(); install(); };
    if ($('sClear')) $('sClear').onclick = confirmClearAll;
    $('sPrint').onclick = () => { closeSheet(); window.print(); };
    // fresh code (service worker revalidates), fresh departments + dictionary from the sheet
    $('sReload').onclick = async () => {
      localStorage.removeItem(LS.catalog);
      try { await (await navigator.serviceWorker?.getRegistration())?.update(); } catch {}
      location.reload();
    };
  });
}
$('menuBtn').addEventListener('click', () => openSettings());
$('sync').addEventListener('click', () => (outbox.length ? flush() : poll(true)));

async function shareApp() {
  const url = location.origin + location.pathname + '#k=' + encodeURIComponent(KEY);
  const data = { title: 'רשימת קניות', text: 'רשימת הקניות המשותפת שלנו. פותחים בכרום ובוחרים "הוסף למסך הבית":', url };
  try {
    if (navigator.share) await navigator.share(data);
    else { await navigator.clipboard.writeText(url); toast('הקישור הועתק'); }
  } catch { /* user cancelled */ }
}

// ───────────────────────── clear the whole list ─────────────────────────
function confirmClearAll() {
  const n = viewList().length;
  openSheet(`<h2>למחוק את כל הרשימה?</h2>
    <p>${n === 1 ? 'פריט אחד יימחק' : `${n} פריטים יימחקו`} מהרשימה אצל כל המשפחה. אפשר לבטל מיד אחרי.</p>
    <div class="actions">
      <button type="button" class="btn danger" id="cYes">מחק הכל</button>
      <button type="button" class="btn ghost" id="cNo">ביטול</button>
    </div>`, () => {
    $('cNo').onclick = closeSheet;
    $('cYes').onclick = () => { closeSheet(); clearAll(); };
  });
}
function clearAll() {
  const items = viewList();
  if (!items.length) return;
  const ops = items.map(item => queue({ op: 'remove', id: item.id }));
  toast(`הרשימה נמחקה (${items.length})`, 'בטל', () => items.forEach((item, i) => undo(ops[i], { op: 'add', item })), 10000);
}

// ───────────────────────── print (plain, also on Ctrl/Cmd+P) ─────────────────────────
window.addEventListener('beforeprint', () => {
  const items = viewList();
  const date = new Date().toLocaleDateString('he-IL');
  $('print').innerHTML = `<h1>רשימת קניות · ${esc(date)}</h1>` + categories.map(c => {
    const its = items.filter(i => catOf(i.category) === c.id);
    if (!its.length) return '';
    return `<h2>${esc(c.name)}</h2><ul>${its.map(i =>
      `<li>☐ ${esc(i.name)}${i.qty ? ` – ${esc(i.qty)}` : ''}${i.note ? ` (${esc(i.note)})` : ''}</li>`).join('')}</ul>`;
  }).join('') + (items.length ? '' : '<p>הרשימה ריקה</p>');
});

// ───────────────────────── toast ─────────────────────────
let toastTimer;
function toast(text, actionLabel, action, ms = 7000) {
  $('toastText').textContent = text;
  const b = $('toastAction');
  b.hidden = !actionLabel;
  b.textContent = actionLabel || '';
  b.onclick = () => { $('toast').hidden = true; action?.(); };
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($('toast').hidden = true), actionLabel ? ms : 2500);
}

// ───────────────────────── start ─────────────────────────
async function start() {
  $('demo').hidden = !DEMO;
  const st = load(LS.state, null);
  if (st) {
    setCategories(st.categories || []);
    learned = st.learned || []; frequent = st.frequent || []; serverList = st.list || []; rev = st.rev;
  } else setCategories([]);
  rebuildMatcher();
  render();

  if (!DEMO && !KEY) {
    $('list').innerHTML = `<div class="empty"><div class="empty-icon">🔗</div><p>פתחו את האפליקציה מהקישור ששלחו לכם</p></div>`;
    $('empty').hidden = true;
    $('count').textContent = '';
    return;
  }

  await refreshAll();
  flush();
  setInterval(() => (++polls % 30 === 0 ? refreshAll() : poll(polls % 6 === 0)), 10000);
  document.addEventListener('visibilitychange', () => !document.hidden && refreshAll());
  window.addEventListener('online', () => flush().then(() => poll(true)));
}

/** Departments, dictionary and what the family taught: on open, when the app comes back to the screen, and every 5 minutes. */
let lastRefresh = 0;
async function refreshAll() {
  if (DEMO && lastRefresh) return poll(true);
  if (document.hidden && lastRefresh) return;
  if (Date.now() - lastRefresh < 15000) return poll(true);
  const startEpoch = epoch;
  try {
    const r = await backend.call('init', { catalogVersion: catalog.version });
    lastRefresh = Date.now();
    if (r.catalog) { catalog = { version: r.catalogVersion, catalog: r.catalog }; save(LS.catalog, catalog); }
    setCategories(r.categories);
    learned = r.learned || [];
    frequent = r.frequent || [];
    if (!outbox.length && epoch === startEpoch) { serverList = r.list; rev = r.rev; }
    rebuildMatcher();
    saveState();
    updateSync('ok');
  } catch (e) {
    updateSync(e.server ? 'error' : 'offline');
    if (e.message === 'unauthorized') toast('הקישור לא תקין. בקשו קישור חדש ממי ששיתף אתכם.', null, null, 8000);
  }
  render();
}

// ───────────────────────── "install as app" ─────────────────────────
// Chrome/Edge fire beforeinstallprompt when the page can be installed: then one tap installs.
// Otherwise (other browsers, in-app browsers, Chrome decided not to offer yet) we show how to do it by hand.
const installed = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone;
let installEvent = null;

function installHelp() {
  const ua = navigator.userAgent;
  const android = /Android/i.test(ua);
  if (/wv\)|WhatsApp|FBAN|FBAV|Instagram|Line\//i.test(ua))
    return 'הקישור נפתח בתוך אפליקציה אחרת. לחצו על ⋮ ובחרו "פתיחה ב-Chrome", ושם התקינו.';
  if (/SamsungBrowser/i.test(ua)) return 'בתפריט ☰ למטה ← "הוספת דף אל" ← "מסך הבית".';
  if (/Firefox/i.test(ua)) return android ? 'בתפריט ⋮ ← "התקנה" (או "הוספה למסך הבית").' : 'פיירפוקס במחשב לא תומך בהתקנה. פתחו את הקישור בכרום.';
  if (/Edg\//i.test(ua)) return 'בתפריט ⋯ ← "אפליקציות" ← "התקנת אתר זה כאפליקציה".';
  if (android) return 'בתפריט ⋮ של כרום (למעלה) ← "הוספה למסך הבית" ← "התקנה".';
  if (/Chrome\//i.test(ua)) return 'בשורת הכתובת למעלה, לחצו על סמל ההתקנה (מסך עם חץ), או בתפריט ⋮ ← "העברה, שמירה ושיתוף" ← "התקנת הדף כאפליקציה".';
  if (/Safari/i.test(ua)) return /Mac/i.test(ua) ? 'בתפריט "קובץ" (File) ← "הוספה ל-Dock".' : 'בכפתור השיתוף ← "הוספה למסך הבית".';
  return 'פתחו את הקישור בכרום ובחרו בתפריט "התקנת אפליקציה".';
}

async function install() {
  if (installEvent) {
    installEvent.prompt();
    const { outcome } = await installEvent.userChoice;
    installEvent = null;
    if (outcome === 'accepted') { $('install').hidden = true; return; }
  }
  openSheet(`<h2>📲 התקנה כאפליקציה</h2><p>${esc(installHelp())}</p>
    <p class="muted" style="font-size:14px">אחרי ההתקנה יופיע אייקון "קניות", והאפליקציה תיפתח ממנו במסך מלא.</p>
    <div class="actions"><button type="button" class="btn primary" id="iOk">הבנתי</button></div>`,
    () => { $('iOk').onclick = closeSheet; });
}

function showInstallBanner() {
  if (installed()) return;
  const until = +localStorage.getItem('fsl.installDismissed') || 0;
  if (Date.now() < until) return;
  $('installHint').textContent = installEvent ? 'אייקון במסך הבית, נפתח במסך מלא' : 'לחצו כדי לראות איך';
  $('install').hidden = false;
}
window.addEventListener('beforeinstallprompt', e => {
  e.preventDefault();
  installEvent = e;
  showInstallBanner();
});
$('installBtn').addEventListener('click', install);
$('installClose').addEventListener('click', () => {
  $('install').hidden = true;
  localStorage.setItem('fsl.installDismissed', String(Date.now() + 7 * 864e5)); // back in a week; always in the ⋮ menu
});
window.addEventListener('appinstalled', () => { $('install').hidden = true; });
setTimeout(showInstallBanner, 2500);

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
start();
