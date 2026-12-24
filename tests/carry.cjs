// An edit waits while the page is built again with other words, links and formulas. The page then has to show the new text
// with the owner's change in it, or ask. Random passages, checked word by word. SEED=7 CASES=200000 for a longer run.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../extension/redline.js'), 'utf8');
const part = (from, to) => { const a = source.indexOf(from), b = source.indexOf(to, a); assert.ok(a >= 0 && b > a, from); return source.slice(a, b); };
const code = [part('function joined(', '/** Segments letter by letter'), part('function tidy(', '/** Segments back into nodes'), part('function pieces(', '/* ----')];
const {rebase, tidy, plain, same} = new Function(code.join('\n') + '\nreturn {rebase, tidy, plain, same};')();

let seed = Number(process.env.SEED ?? 1), id = 0;
const random = n => {
  seed = seed + 0x6D2B79F5 | 0;
  let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
  t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
  return Math.floor(((t ^ t >>> 14) >>> 0) / 4294967296 * n);
};
/** A word that is nowhere else: W for the page, O for the owner, P for what the page got later. */
const word = kind => { let n = ++id, s = kind; do { s += 'ABCDEGHIJKLMN'[n % 13]; n = Math.floor(n / 13); } while (n); return s; };
const words = (n, make) => Array.from({length: n}, make);

/** A passage is a list of words, links {words} and {formula}. */
function passage(repeated) {
  const make = () => repeated ? ['a', 'the', 'of', 'line'][random(4)] : word('W'), out = words(4 + random(8), make);
  for (let n = random(3); n--;) out.splice(random(out.length), 1 + random(2), {words: words(1 + random(3), make)});
  for (let n = random(3); n--;) out.splice(random(out.length + 1), 0, {formula: `$${word('F')}$`});
  return out;
}
/** As the page reads it: [[text, path, 1 for a formula]], where the path counts the elements. */
function read(passage) {
  const out = [];
  let next = 0;
  const say = (text, path) => { const last = out.at(-1); if (last && !last[2] && last[1].join() === path.join()) last[0] += text; else out.push([text, path]); };
  passage.forEach((item, i) => {
    if (i) say(' ', []);
    if (item.formula) out.push([item.formula, [next++], 1]);
    else if (item.words) say(item.words.join(' '), [next++]);
    else say(item, []);
  });
  return out;
}
/** The page is built again. words: with other words too. */
function rebuilt(passage, words) {
  const out = structuredClone(passage);
  for (let n = 1 + random(2); n--;) {
    const at = random(out.length), item = out[at], text = typeof item === 'string', what = random(words ? 6 : 3);
    if (what < 2 && text) out[at] = {words: [item]};
    else if (what === 2 && item.words) out.splice(at, 1, ...item.words);
    else if (what === 3 && text) out[at] = word('P');
    else if (what === 4) out.splice(at, 0, word('P'));
    else if (what === 5) out.splice(at, 0, {formula: `$${word('F')}$`});
  }
  return out;
}
/** The owner takes out up to four pieces in one or two places, and types a word there or somewhere else. */
function edited(segs) {
  const list = segs.flatMap(([text, path, formula]) => formula ? [[text, path, 1]] : text.match(/\w+|\s/g).map(s => [s, path]));
  for (let n = 1 + random(2); n--;) {
    const at = random(list.length + 1), gone = random(3) ? 0 : 1 + random(4);
    list.splice(at, gone);
    if (gone && random(2)) continue;
    const [, path, formula] = list[at - 1] ?? list[at] ?? ['', []], typed = [word('O'), formula ? path.slice(0, -1) : path];
    list.splice(at, 0, ...(random(2) ? [[' ', typed[1]], typed] : [typed]));
  }
  return tidy(list);
}

const CASES = Number(process.env.CASES ?? 20000), all = text => text.match(/[WOP][A-EG-N]+|\$\w+\$/g) ?? [];

test('a change is carried over to the new text of the page, or the owner is asked', () => {
  const seen = {new: 0, moved: 0, clash: 0};
  for (let n = 0; n < CASES; n++) {
    const repeated = !random(3), only = !random(2), old = passage(repeated), before = read(old), after = edited(before), now = read(rebuilt(old, !only));
    const {verdict, segs = now} = rebase(before, after, now), text = plain(segs), again = rebase(before, after, before);
    const must = (yes, what) => yes || assert.fail(`${what}: ${JSON.stringify({before, after, now, verdict, segs})}`);
    seen[verdict]++;
    must(again.verdict === 'new' ? plain(after) === plain(before) : same(again.segs, after), 'not the words of the owner on the same page');
    must(segs.every(([, path]) => !path.length || now.some(seg => same(seg[1], path))), 'a link that the page does not have');
    if (only) must(text === plain(after), 'other words than the owner has');
    if (verdict === 'clash') { must(!only, 'asked without a reason'); continue; }
    const had = all(plain(before)), kept = all(plain(after)), got = all(text);
    for (const w of kept) if (!had.includes(w)) must(got.filter(x => x === w).length === 1, w + ' was typed once');
    for (const w of had) if (!kept.includes(w)) must(!got.includes(w), w + ' was taken out');
    for (const w of all(plain(now))) if (!had.includes(w) || kept.includes(w)) must(got.includes(w), w + ' is lost');
    // a word that nobody touched is in the link where the page has it
    const alone = (list, w) => list.find(([text]) => ` ${text} `.includes(` ${w} `))?.[1];
    for (const w of repeated ? [] : got) if (w[0] === 'W' && alone(after, w) && alone(segs, w)) must(same(alone(segs, w), alone(now, w)), w + ' is in another link');
  }
  assert.ok(seen.moved > CASES * .8, JSON.stringify(seen));
});

test('what the page has already is not done twice', () => {
  for (let n = 0; n < CASES; n++) {
    const before = read(passage(!random(3))), after = edited(before), now = structuredClone(after), seg = now[random(now.length)];
    if (random(2) && seg && !seg[2]) seg[0] = seg[0].replace(/\w+$/, w => `${w} ${word('P')}`);         // and the page has a new word
    const {verdict, segs = now} = rebase(before, after, now), text = plain(segs);
    if (plain(now) === plain(after) ? verdict !== 'new' : verdict !== 'clash' && text !== plain(now)) assert.fail(JSON.stringify({before, after, now, verdict, segs}));
  }
});
