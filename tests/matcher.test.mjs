// Run: node tests/matcher.test.mjs
import { readFileSync } from 'node:fs';
import { createMatcher, parseQuantity, normalize } from '../docs/matcher.js';

const seed = JSON.parse(readFileSync(new URL('../docs/seed.json', import.meta.url), 'utf8'));
const m = createMatcher({ catalog: seed.catalog });
let fail = 0;
const eq = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) fail++;
  console.log(`${ok ? '✓' : '✗'} ${label}  →  ${JSON.stringify(got)}${ok ? '' : '   (expected ' + JSON.stringify(want) + ')'}`);
};
const cat = s => m.classify(s).category;

console.log('— exact / spelling / plural');
for (const [q, want] of [
  ['עגבניה', 'produce'], ['עגבנייה', 'produce'], ['עַגְבָנִיָּה', 'produce'], ['עגבניות', 'produce'],
  ['מלפפונים', 'produce'], ['מלפפון', 'produce'], ['ביצים', 'dairy'], ['ביצה', 'dairy'],
  ['יוגורט', 'dairy'], ['יגורט', 'dairy'], ['קוטג', 'cheese'], ["קוטג'", 'cheese'], ['קוטג׳ 5%', 'cheese'],
  ['חלב', 'dairy'], ['חלב 3%', 'dairy'], ['חלב סויה', 'dairy'], ['מיץ תפוזים', 'drinks'],
  ['רסק עגבניות', 'canned'], ['תפוחי אדמה', 'produce'], ['שקיות זבל', 'disposable'],
  ['נייר טואלט', 'cleaning'], ['שמפו', 'hygiene'], ['אקמול', 'health'], ['במבה', 'snacks'],
  ['פיתות', 'bakery'], ['לחמניות', 'bakery'], ['חזה עוף', 'meat'], ['סלמון', 'fish'],
  ['גבינה צהובה 28% פרוסה', 'cheese'], ['חלב בקרטון גדול', 'dairy'], ['תנובה קוטג', 'cheese'],
  ['העגבניות', 'produce'], ['טונה', 'canned'], ['שמרים', 'baking'], ['שימורים', 'canned'],
]) eq(q, cat(q), want);

console.log('— typos (fuzzy)');
for (const [q, want] of [
  ['עגבנה', 'produce'], ['אגבניה', 'produce'], ['מלפםון', 'produce'], ['שמפוו', 'hygiene'],
  ['קורנפלקש', 'breakfast'], ['אבוקאדו', 'produce'], ['מיונייז', 'oils'], ['טחינא', 'oils'], ['נייר טואלתט', 'cleaning'],
]) eq(q, cat(q), want);

console.log('— English keyboard');
eq('gdcbhv (=עגבניה)', m.classify('gdcbhv'), { name: 'עגבניה', qty: '', category: 'produce', how: 'keyboard' });
eq('jkc (=חלב)', cat('jkc'), 'dairy');
eq('coca cola', cat('coca cola'), 'drinks');

console.log('— must NOT guess (conservative)');
for (const q of ['מרכך', 'אבג', 'קמ', 'שלום עולם', 'שלום', 'כלב', 'xyzzy', 'מחשב', 'ספה', 'רכב חדש', 'ממרח פיסטוק']) eq(q, cat(q), null);

console.log('— quantity parsing');
eq('2 ק״ג עגבניות', parseQuantity('2 ק״ג עגבניות'), { name: 'עגבניות', qty: '2 ק״ג' });
eq('חלב x2', parseQuantity('חלב x2'), { name: 'חלב', qty: '2' });
eq('חלב 2', parseQuantity('חלב 2'), { name: 'חלב', qty: '2' });
eq('חלב 3%', parseQuantity('חלב 3%'), { name: 'חלב 3%', qty: '' });
eq('חיתולים מידה 4', parseQuantity('חיתולים מידה 4'), { name: 'חיתולים מידה 4', qty: '' });
eq('חצי קילו גבינה צהובה', parseQuantity('חצי קילו גבינה צהובה'), { name: 'גבינה צהובה', qty: 'חצי קילו' });
eq('שני לחמים', parseQuantity('שני לחמים'), { name: 'לחמים', qty: 'שני' });
eq('עגבניות 1.5 קג', parseQuantity('עגבניות 1.5 קג'), { name: 'עגבניות', qty: '1.5 קג' });
eq('3 שקיות זבל', parseQuantity('3 שקיות זבל'), { name: 'שקיות זבל', qty: '3' });
eq('לחמים → bakery', cat('שני לחמים'), 'bakery');

console.log('— learning');
m.learn('מרכך', 'cleaning');
eq('מרכך after learn', cat('מרכך'), 'cleaning');
eq('ממרח פיסטוק (unknown) learn', (m.learn('ממרח פיסטוק', 'breakfast'), cat('ממרח פיסטוק')), 'breakfast');

console.log('— autocomplete');
console.log('  עגב →', m.suggest('עגב').map(s => s.term).join(', '));
console.log('  קוט →', m.suggest('קוט').map(s => s.term).join(', '));
const m2 = createMatcher({ catalog: seed.catalog, history: [['חלב 1%', 12]] });
eq('history first', m2.suggest('חל')[0].term, 'חלב 1%');

// speed
const t = performance.now();
for (let i = 0; i < 100; i++) m.classify('קורנפלקש');
console.log(`\nfuzzy classify: ${((performance.now() - t) / 100).toFixed(2)} ms each`);
console.log(fail ? `\n${fail} FAILED` : '\nall passed');
process.exit(fail ? 1 : 0);
