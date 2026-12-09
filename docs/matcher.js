// Product → department matcher. Runs entirely on the device, no server / LLM calls.
// Conservative by design: when unsure it returns null and the app asks the user once.

const NIQQUD = /[֑-ׇ]/g;
const FINALS = { 'ך': 'כ', 'ם': 'מ', 'ן': 'נ', 'ף': 'פ', 'ץ': 'צ' };
const HEB = /[א-ת]/;
const LATIN = /[a-z]/i;

/** Lower-case, strip niqqud / quotes / punctuation, final letters → regular, single spaces. */
export function normalize(s) {
  return String(s || '')
    .normalize('NFC')
    .replace(NIQQUD, '')
    .toLowerCase()
    .replace(/[ךםןףץ]/g, c => FINALS[c])
    .replace(/[׳״'"`´‘’“”]/g, '')
    .replace(/[^0-9a-zא-ת ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Spelling-insensitive key: drops ו and י after the first letter (כתיב מלא/חסר). */
export function skeleton(normalized) {
  return normalized.split(' ').map(w => w[0] + w.slice(1).replace(/[וי]/g, '')).join(' ');
}

// ---------- quantity parsing ----------
const NUM_WORDS = { 'חצי': 'חצי', 'רבע': 'רבע', 'שני': 2, 'שתי': 2, 'שניים': 2, 'שתיים': 2, 'שלוש': 3, 'שלושה': 3,
  'ארבע': 4, 'ארבעה': 4, 'חמש': 5, 'חמישה': 5, 'שש': 6, 'שישה': 6, 'שבע': 7, 'שבעה': 7, 'שמונה': 8,
  'תשע': 9, 'תשעה': 9, 'עשר': 10, 'עשרה': 10 };
const UNIT = String.raw`(?:ק["״']?ג|קילו(?:גרם)?|גרם|גר['׳]?|ג['׳]|ליטר(?:ים)?|ל['׳]|מ["״]?ל|יח['׳]?|יחידות|יחידה|חבילה|חבילות|חב['׳]|בקבוק(?:ים)?|אריזה|אריזות|זוג(?:ות)?|שישי(?:ה|יה|ות|יות)|פחית|פחיות|צרור(?:ות)?|kg|g|l|ml)`;
const NUM = String.raw`(?:\d+(?:[.,]\d+)?|½)`;
const RE_LEAD = new RegExp(String.raw`^(${NUM})\s*(?:[x×*]\s*)?(${UNIT})?(?!\s*%)\s+(.+)$`, 'i');
const RE_TRAIL_UNIT = new RegExp(String.raw`^(.+?)\s+(${NUM})\s*(${UNIT})$`, 'i');
const RE_TRAIL_X = /^(.+?)\s*(?:[x×*]\s*(\d+)|(\d+)\s*[x×])$/i;
const RE_TRAIL_BARE = /^(.+?)\s+(\d{1,2})$/;
const NO_TRAIL_QTY = new Set(['מידה', 'שלב', 'מספר', 'גודל', 'סוג', 'מס']);

/** "2 ק״ג עגבניות" → { name: "עגבניות", qty: "2 ק״ג" }. Returns qty "" when none. */
export function parseQuantity(raw) {
  const s = String(raw || '').trim().replace(/\s+/g, ' ');
  let m = s.match(RE_LEAD);
  if (m) return { name: m[3].trim(), qty: [m[1], m[2]].filter(Boolean).join(' ') };
  m = s.match(RE_TRAIL_UNIT);
  if (m) return { name: m[1].trim(), qty: `${m[2]} ${m[3]}` };
  m = s.match(RE_TRAIL_X);
  if (m) return { name: m[1].trim(), qty: m[2] || m[3] };
  m = s.match(RE_TRAIL_BARE);
  if (m && +m[2] > 0) {
    const words = m[1].split(' ');
    if (!NO_TRAIL_QTY.has(words[words.length - 1])) return { name: m[1].trim(), qty: m[2] };
  }
  const first = s.split(' ');
  if (first.length > 1 && NUM_WORDS[first[0]] !== undefined) {
    const rest = first.slice(1);
    const unit = rest.length > 1 && new RegExp(`^${UNIT}$`, 'i').test(rest[0]) ? rest.shift() : '';
    return { name: rest.join(' '), qty: [first[0], unit].filter(Boolean).join(' ') };
  }
  return { name: s, qty: '' };
}

// ---------- English keyboard typed instead of Hebrew ----------
const KB = { q: '/', w: "'", e: 'ק', r: 'ר', t: 'א', y: 'ט', u: 'ו', i: 'ן', o: 'ם', p: 'פ', a: 'ש', s: 'ד', d: 'ג',
  f: 'כ', g: 'ע', h: 'י', j: 'ח', k: 'ל', l: 'ך', ';': 'ף', ',': 'ת', '.': 'ץ', z: 'ז', x: 'ס', c: 'ב', v: 'ה',
  b: 'נ', n: 'מ', m: 'צ' };
export function fromEnglishKeyboard(s) {
  return String(s).toLowerCase().split('').map(c => KB[c] ?? c).join('');
}

// ---------- Hebrew singular/plural variants ----------
function wordVariants(w) {
  const out = [];
  if (w.length < 3 || !HEB.test(w)) return out;
  // words are already normalized, so final מ is a regular מ here ("ים" → "ימ")
  if (w.endsWith('ות')) { const b = w.slice(0, -2); out.push(b + 'ה', b, b + 'ת'); }
  else if (w.endsWith('ימ')) { const b = w.slice(0, -2); out.push(b, b + 'ה'); }
  else if (w.endsWith('ה')) { const b = w.slice(0, -1); out.push(b + 'ות', b + 'ימ'); }
  else out.push(w + 'ימ', w + 'ות');
  if (w.startsWith('ה') && w.length >= 4) out.push(w.slice(1)); // ה הידיעה
  return out.filter(v => v.length >= 2);
}

// ---------- weighted Damerau-Levenshtein ----------
// Sounds-alike Hebrew letters cost 0.5; adding/dropping ו or י costs 0.5.
const SIMILAR = new Set(['אע', 'עא', 'כח', 'חכ', 'תט', 'טת', 'סש', 'שס', 'קכ', 'כק', 'בו', 'וב', 'אה', 'הא']);
const subCost = (a, b) => (a === b ? 0 : SIMILAR.has(a + b) ? 0.5 : 1);
const indelCost = c => (c === 'ו' || c === 'י' ? 0.5 : 1);
function distance(a, b, max) {
  const n = a.length, m = b.length;
  let prev2 = null, prev = new Array(m + 1), cur;
  prev[0] = 0;
  for (let j = 1; j <= m; j++) prev[j] = prev[j - 1] + indelCost(b[j - 1]);
  for (let i = 1; i <= n; i++) {
    cur = new Array(m + 1);
    cur[0] = prev[0] + indelCost(a[i - 1]);
    let rowMin = cur[0];
    for (let j = 1; j <= m; j++) {
      let v = Math.min(prev[j] + indelCost(a[i - 1]), cur[j - 1] + indelCost(b[j - 1]), prev[j - 1] + subCost(a[i - 1], b[j - 1]));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2] + 1);
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return Infinity;
    prev2 = prev; prev = cur;
  }
  return prev[m];
}
/** How many typos we tolerate, by length (letters only). Short words: none. */
function fuzzBudget(len) {
  if (len <= 3) return 0;
  if (len <= 5) return 0.5; // only "soft" errors: א/ע, כ/ח, ט/ת…, a missing/extra ו or י
  if (len <= 8) return 1;
  return 1.5;
}

// ---------- the matcher ----------
const AMBIG = Symbol('ambiguous');

function addTo(map, key, cat) {
  if (!key) return;
  let set = map.get(key);
  if (!set) map.set(key, (set = new Set()));
  set.add(cat);
}
/** Skeleton key, or null when it is too short to be trusted (< 3 letters). */
const skelKey = n => { const s = skeleton(n); return s.replace(/ /g, '').length >= 3 ? s : null; };
const pick = set => (!set ? null : set.size === 1 ? [...set][0] : AMBIG);

/**
 * @param {{catalog: [string,string][], learned?: [string,string][], history?: [string,number][]}} data
 *   catalog: [term, categoryId]; learned: user corrections [term, categoryId]; history: [name, timesBought]
 */
export function createMatcher({ catalog = [], learned = [], history = [] } = {}) {
  const exact = new Map(), skel = new Map();
  const lExact = new Map(), lSkel = new Map();
  const terms = []; // for autocomplete: {term, n, cat}
  for (const [term, cat] of catalog) {
    const n = normalize(term);
    if (!n || !cat) continue;
    addTo(exact, n, cat);
    addTo(skel, skelKey(n), cat);
    terms.push({ term, n, cat });
  }
  // first words of multi-word products ("ממרח", "מיץ", "רוטב"…): such a word decides the department,
  // so a known word later in the text must not override it ("ממרח פיסטוק" is not nuts)
  const heads = new Set([...exact.keys()].filter(k => k.includes(' ')).map(k => k.split(' ')[0]));
  // typo targets: unambiguous terms of 4+ letters (short words are too easy to "correct" into nonsense)
  const fuzzKeys = [...exact.keys()].filter(k => exact.get(k).size === 1 && k.replace(/ /g, '').length >= 4);

  function learn(term, cat) {
    const n = normalize(term);
    if (!n) return;
    lExact.set(n, new Set([cat]));
    const sk = skelKey(n);
    if (sk) lSkel.set(sk, new Set([cat]));
  }
  for (const [t, c] of learned) learn(t, c);

  const freq = new Map();
  for (const [name, count] of history) {
    const n = normalize(name);
    if (n) freq.set(n, (freq.get(n) || 0) + (+count || 1));
  }

  function lookup(key, exactOnly = false) {
    if (!key) return null;
    let r = pick(lExact.get(key)) || pick(exact.get(key));
    if (r || exactOnly) return r;
    const sk = skelKey(key);
    if (!sk) return null;
    return pick(lSkel.get(sk)) || pick(skel.get(sk));
  }

  function lookupWithVariants(tokens) {
    const direct = lookup(tokens.join(' '));
    if (direct) return direct;
    for (let i = tokens.length - 1; i >= 0; i--) {
      for (const v of wordVariants(tokens[i])) {
        const t = tokens.slice(); t[i] = v;
        const r = lookup(t.join(' '), true); // variants: exact only, never stacked with the skeleton
        if (r) return r;
      }
    }
    return null;
  }

  function fuzzy(q) {
    const len = q.replace(/ /g, '').length;
    const budget = fuzzBudget(len);
    if (!budget) return null;
    let best = Infinity, cats = new Set();
    for (const k of fuzzKeys) {
      if (Math.abs(k.length - q.length) > budget * 2) continue;
      if (k[0] !== q[0] && !SIMILAR.has(k[0] + q[0])) continue;
      const d = distance(q, k, Math.min(best, budget));
      if (d < best) { best = d; cats = new Set(exact.get(k)); }
      else if (d === best) for (const c of exact.get(k)) cats.add(c);
    }
    return best <= budget && cats.size === 1 ? [...cats][0] : null;
  }

  function classifyNormalized(n) {
    const tokens = n.split(' ');
    // 1. the whole text, then shorter prefixes (Hebrew puts the head noun first: "מיץ תפוזים" → מיץ)
    for (let k = tokens.length; k >= 1; k--) {
      const r = lookupWithVariants(tokens.slice(0, k));
      if (r === AMBIG) return null;
      if (r) return { category: r, how: k === tokens.length ? 'exact' : 'prefix' };
    }
    // 2. a known product somewhere inside ("תנובה קוטג'" → קוטג'), unless the first word is a known head word
    if (!heads.has(tokens[0])) for (let k = tokens.length - 1; k >= 1; k--) {
      for (let s = 1; s + k <= tokens.length; s++) {
        const r = lookupWithVariants(tokens.slice(s, s + k));
        if (r && r !== AMBIG) return { category: r, how: 'inner' };
      }
    }
    // 3. typo tolerance: whole text, then the first word
    const f = fuzzy(n) || (tokens.length > 1 && fuzzy(tokens[0]));
    if (f) return { category: f, how: 'fuzzy' };
    return null;
  }

  /** @returns {{name:string, qty:string, category:string|null, how:string|null}} */
  function classify(raw) {
    const { name, qty } = parseQuantity(raw);
    const n = normalize(name);
    if (!n) return { name, qty, category: null, how: null };
    const r = classifyNormalized(n);
    if (r) return { name, qty, ...r };
    if (LATIN.test(n) && !HEB.test(n)) { // typed with English keyboard by mistake?
      const heb = fromEnglishKeyboard(name);
      const r2 = classifyNormalized(normalize(heb));
      if (r2) return { name: heb, qty, ...r2, how: 'keyboard' };
    }
    return { name, qty, category: null, how: null };
  }

  /** Autocomplete: catalog terms + family history, most-bought first. */
  function suggest(input, limit = 6) {
    const q = normalize(parseQuantity(input).name);
    if (!q) return [];
    const qs = q.length >= 3 ? skeleton(q) : null;
    const seen = new Set(), out = [];
    const consider = (term, n, cat, base) => {
      const dedupe = skeleton(n); // "עגבניה" and "עגבנייה" are the same suggestion
      if (seen.has(dedupe)) return;
      let score;
      if (n.startsWith(q)) score = 3;
      else if (n.includes(' ' + q)) score = 2;
      else if (qs && skeleton(n).startsWith(qs)) score = 1;
      else return;
      seen.add(dedupe);
      out.push({ term, category: cat, score: score + base + Math.min(freq.get(n) || 0, 50) / 5 - n.length / 100 });
    };
    for (const [n] of freq) {
      const r = lookup(n);
      consider(historyDisplay.get(n) || n, n, r && r !== AMBIG ? r : null, 2);
    }
    for (const t of terms) consider(t.term, t.n, t.cat, 0);
    return out.sort((a, b) => b.score - a.score).slice(0, limit);
  }
  const historyDisplay = new Map(history.map(([name]) => [normalize(name), name]));

  return { classify, suggest, learn };
}
