// redline: change the words of a local article where they are, and hand the changes to the coding agent.
// Runs as the extension's content script, or inside the page through `redline open`. No dependencies.
(() => {
'use strict';
const proxied = null /* the reading view asks for its key here */;
const extension = !proxied && globalThis.chrome?.runtime?.id;
if (window !== window.top || !/html/.test(document.contentType)) return;
if (!proxied && (!extension || document.querySelector('script[data-redline]'))) return;
if (document.querySelector('redline-ui, meta[name="redline-desk"]')) return;
const tr = redlineLanguage(navigator.language);
const MAC = /mac|iphone|ipad/i.test(navigator.userAgentData?.platform || navigator.platform || '');   // ⌘ there, Ctrl elsewhere
const load = window.fetch.bind(window);
let applyKey = false;
if (extension) {
  chrome.storage?.local.get('apply-key').then(kept => { applyKey = !!kept['apply-key']; }).catch(() => {});
  chrome.storage?.onChanged.addListener(kept => { if (kept['apply-key']) applyKey = !!kept['apply-key'].newValue; });
}
let offline = false, stale = false, locked = false, phrasePrefs = {enabled: false, phrases: []};
let editRevision = 0;
let sample = null, sampleReady = Promise.resolve(null);
const readerBox = proxied && redlineOutbox({
  all: async () => Object.fromEntries(Object.keys(localStorage).filter(k => k.startsWith('rl-')).map(k => [k, JSON.parse(localStorage[k])])),
  set: async (k,v) => localStorage.setItem(k, JSON.stringify(v)), remove: async k => localStorage.removeItem(k)
}, async m => {
  try {
    const body = JSON.stringify(m);
    let got;
    do {
      got = await load(location.origin + '/__redline/api', {method:'POST', body, keepalive:body.length < 60000,
        headers:{'Content-Type':'application/json','X-Redline-Key':proxied[0]}, signal: AbortSignal.timeout(6000)});
      locked = got.status === 403;
    } while (locked && proxied.length > 1 && proxied.shift());
    if (!locked && proxied.length > 1) { localStorage.setItem('redline-key', proxied[0]); proxied.length = 1; }
    return got.ok ? await got.json() : {refused:(await got.json()).error || String(got.status), invalid:got.status === 400};
  } catch { return {offline:true}; }
}, () => setTimeout(() => beat(true), 0));

const going = new Map();                                        // what the owner wrote and nobody has confirmed yet, by token
/** How long an answer can take, in ms. These come from the worker alone. The others wait for the helper, and for what is queued before them. */
const patience = op => op === 'local' ? 2500 : ['save','drop','draft','wording','editing','keep-open'].includes(op) ? 10000 : 90000;
async function call(op, data = {}) {
  // The page speaks for the project it was opened from, whatever its address answers by now. '': the helper could not say.
  const message = {op, path: location.pathname + location.search, folder: openedFrom || (op === 'save' ? '' : undefined), ...data};
  const revision = editRevision;
  if (op === 'save' || op === 'drop') going.set(message.token ??= crypto.randomUUID(), message);
  try {
    const reply = (proxied ? await readerBox.call({...message, origin:location.origin})
      : await Promise.race([chrome.runtime.sendMessage(message), new Promise(done => setTimeout(done, patience(op)))])) || {offline:true};
    if (!['local','wording','editing','keep-open'].includes(op)) offline = !!(reply.offline || reply.refused);   // these never leave the device
    if (['save','drop','apply','apply-page','undo-run','redo-run'].includes(op) && !reply.offline && !reply.refused) editRevision++;
    // A snapshot requested before a write can arrive after its receipt. The next poll reconciles it: now, when Apply waits for one.
    if ((op === 'hello' || op === 'poll') && revision !== editRevision) return data.flush ? call(op, data) : {...reply, changes: undefined};
    return reply;
  } catch {
    stale = !proxied && !globalThis.chrome?.runtime?.id;
    offline = true;
    return {offline:true};
  } finally { going.delete(message.token); }
}

/* ------------------------------------------------------------ text of the page
   A run is a stretch of text in one block: a paragraph, a heading, a cell, the words of a list item before a nested list.
   Its wording is kept as segments [text, path, atom]: the path gives the places, in the page's own markup, of the links
   and emphasis around the text. Links keep their own element, and no HTML is ever stored or inserted. */

const INLINE = new Set(('a abbr acronym b bdi bdo big br cite code data del dfn em font i img ins kbd label mark math meter nobr output '
  + 'picture progress q rb rp rt rtc ruby s samp small span strike strong sub sup svg time tt u var wbr button input select textarea '
  + 'canvas video audio iframe object script style noscript template link meta').split(' '));
const ATOM = 'svg,img,picture,math,canvas,video,audio,iframe,object,button,input,select,textarea,meter,progress,output,script,style,'
  + 'noscript,template,link,meta,mjx-container,.katex,.MathJax,.MathJax_SVG,[contenteditable="false"]';
const CLOSED = 'pre,textarea,svg,math,script,style,noscript,template,iframe,object,select,[contenteditable],[role="textbox"],'
  + '[role="toolbar"],[role="menu"],dialog,.monaco-editor,.CodeMirror,.cm-editor,[data-redline-ignore],redline-ui';
const KINDS = {p: 'paragraph', li: 'list item', td: 'table cell', th: 'table cell', caption: 'caption', figcaption: 'caption',
  blockquote: 'quote', dt: 'term', dd: 'definition', summary: 'summary'};
const HEADING = /^h[1-6]$/, SEMANTIC = 'h1,h2,h3,h4,h5,h6,' + Object.keys(KINDS).join();

function altOf(node) {
  if (node.matches('script,style,noscript,template,link,meta,button,input,select,textarea')) return '';
  const tex = node.querySelector('annotation[encoding="application/x-tex"]');
  if (tex) return '$' + tex.textContent.trim() + '$';
  if (node.matches('math,mjx-container,.katex,.MathJax')) return '[formula]';
  return node.localName === 'img' || node.localName === 'picture' ? '[image]' : '';
}

/** The sign a generator puts in a heading to link to it: ¶, # or an invisible character. Nobody wrote it. */
const permalink = node => node.localName === 'a' && (node.getAttribute('href') ?? '').includes('#') &&
  !/[\p{L}\p{N}]/u.test(node.textContent) && !node.querySelector('img,picture');

/** Read nodes into segments. While editing, line breaks typed by the owner count; in the page they are only spaces. */
const read = (nodes, refs, editing) => tidy(gather(nodes, refs, editing));

/** The same with every space, up to a point [node, offset] if there is one. */
function gather(nodes, refs, editing, until) {
  const out = [];
  const add = (text, path, atom) => { if (text || atom) out.push(atom ? [text, path, 1] : [text, path]); };
  const visit = (node, path) => {                               // true once the point is reached
    const end = node === until?.[0] ? until[1] : Infinity;
    if (node.nodeType === 3) {
      const data = node.data.slice(0, end);
      add(editing ? data.replace(/[\t\r\f]/g, ' ') : data.replace(/[ \t\r\n\f]+/g, ' '), path);
    } else if (node.localName === 'br') add('\n', path);
    else if (node.nodeType === 1) {
      const place = editing ? node.getAttribute('data-rl') : refs.push(node) - 1, inside = place === null ? path : [...path, +place];
      if (place !== null) {
        if (editing && !node.hasChildNodes() && refs[place]?.hasChildNodes()) return end < Infinity;       // a link emptied by the owner
        if (node.matches(ATOM) || !node.hasChildNodes() || permalink(node)) { add(node.matches(ATOM) ? altOf(node) : '', inside, 1); return end < Infinity; }
      }
      for (const [i, child] of node.childNodes.entries()) if (i >= end || visit(child, inside)) return true;
    }
    return end < Infinity;
  };
  for (const node of nodes) if (visit(node, [])) break;
  return joined(out);
}

/** Neighbours with the same links and emphasis become one segment. */
function joined(segs) {
  const out = [];
  for (const [text, path, atom] of segs) {
    const last = out.at(-1);
    if (!atom && last && !last[2] && last[1].join() === path.join()) last[0] += text;
    else out.push(atom ? [text, path, 1] : [text, path]);
  }
  return out;
}

/** Segments letter by letter, to compare a block before and after an edit. */
const letters = segs => segs.flatMap(([text, path, atom]) => atom ? [[text, path, 1]] : text.split('').map(ch => [ch, path]));

/** Collapse ordinary spaces as the browser does. Non-breaking spaces are kept exactly. */
function tidy(segs) {
  const out = [];
  let last = '\n';
  for (const [text, path, atom] of segs) {
    if (atom) { out.push([text, path, 1]); if (text) last = 'x'; continue; }
    let s = text.replace(/ +/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n');
    if (/[ \n]/.test(last)) s = s.replace(/^ /, '');
    if (last === '\n' && !out.some(seg => seg[0])) s = s.replace(/^[ \n]+/, '');
    if (!s) continue;
    last = s.at(-1);
    out.push([s, path]);
  }
  for (let i = out.length - 1; i >= 0; i--) {
    if (out[i][2]) { if (out[i][0]) break; continue; }
    out[i] = [out[i][0].replace(/[ \n]+$/, ''), out[i][1]];
    if (out[i][0]) break;
    out.splice(i, 1);
  }
  return joined(out);
}

/** The same words whatever the typography: the owner types ' and ", the site may print ’ and « ». */
const loose = text => text.replace(/[’‘]/g, "'").replace(/«\s*|\s*»|[“”]/g, '"').replace(/[\u00a0\u202f]/g, ' ').replace(/[–—−]/g, '-').replace(/…/g, '...').replace(/ (?=[:;!?%])/g, '');
const plain = segs => segs.map(seg => seg[0]).join('');
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Segments back into nodes, each link or emphasis cloned from the page's own element. */
function build(segs, refs, {editing = false} = {}) {
  const root = document.createDocumentFragment(), open = [], used = new Set();
  for (const [text, path, atom, mark] of segs) {
    const depth = atom ? path.length - 1 : path.length;
    let i = 0;
    while (i < open.length && i < depth && open[i].place === path[i]) i++;
    open.length = i;
    const shell = (place, deep) => {
      const from = refs[place];
      if (!from) return document.createElement('span');
      const el = from.cloneNode(deep);
      if (used.has(place)) el.removeAttribute('id');
      used.add(place);
      if (editing) { el.setAttribute('data-rl', place); if (deep) el.contentEditable = 'false'; }
      return el;
    };
    for (; i < depth; i++) {
      const el = shell(path[i], false);
      (open.at(-1)?.el ?? root).append(el);
      open.push({place: path[i], el});
    }
    let into = open.at(-1)?.el ?? root;
    if (mark) into.append(into = document.createElement(mark === '-' ? 'redline-del' : 'redline-ins'));
    if (atom) into.append(shell(path.at(-1), true));
    else if (editing) into.append(text);
    else text.split('\n').forEach((line, n) => into.append(...(n ? [document.createElement('br')] : []), line));
  }
  return root;
}

// Links and spans that the page's style lays out as blocks (cards, flex rows). A page read again from the site has no
// layout, so it goes by what was seen here.
const boxed = new Set();

function scan(root) {
  const runs = [], holds = new WeakMap(), live = root.ownerDocument === document;
  const isBox = el => {
    const key = `${el.localName}.${el.getAttribute('class') ?? ''}`;
    if (!live) return boxed.has(key);
    const box = /^(block|flex|grid|list-item|table|flow-root)/.test(getComputedStyle(el).display);
    if (box) boxed.add(key);
    return box;
  };
  const inline = el => el.matches(ATOM) || (INLINE.has(el.localName) || el.localName.includes('-')) && !hasBlock(el) && !isBox(el);
  const hasBlock = el => {
    if (!holds.has(el)) holds.set(el, [...el.children].some(child => !inline(child)));
    return holds.get(el);
  };
  let heading = '';
  const times = new Map();
  const close = (parent, nodes, part) => {
    if (!nodes.some(node => /[\p{L}\p{N}]/u.test(node.textContent))) return;
    const refs = [], segs = read(nodes, refs), text = plain(segs);
    if (!/[\p{L}\p{N}]/u.test(text)) return;
    const tag = (INLINE.has(parent.localName) && parent.closest(SEMANTIC) || parent).localName, nth = times.get(text) ?? 0;
    times.set(text, nth + 1);
    runs.push({parent, nodes, shown: nodes, refs, segs, text, part, tag, heading, nth, index: runs.length, now: null, edit: null, notes: []});
    if (HEADING.test(tag)) heading = text;
  };
  const walk = parent => {
    const groups = [[]];
    let blocks = false;
    for (const node of parent.childNodes) {
      if (node.nodeType === 3 || node.nodeType === 1 && inline(node)) groups.at(-1).push(node);
      else if (node.nodeType === 1) { blocks = true; groups.push(node, []); }
    }
    for (const group of groups) {
      if (Array.isArray(group)) close(parent, group, blocks);
      else if (!group.matches(CLOSED)) walk(group);
    }
  };
  walk(root);
  for (const run of runs) run.same = times.get(run.text);
  return runs;
}

/* ------------------------------------------------------------ differences */

function pieces(segs, key = s => s) {
  const out = [];
  for (const [text, path, atom] of segs) {
    if (atom) out.push({s: text, path, atom, key: '\0' + path.join()});
    else for (const s of text.match(/\p{N}+(?:[.,\u00a0\u202f]\p{N}+)*|[\p{L}\p{M}]+['’]?|[^]/gu) ?? []) out.push({s, path, key: key(s)});
  }
  return out;
}

const MOST = 6e6;                                               // pairs of words that are compared one by one
/** Changed stretches between two lists of pieces, as [a0, a1, b0, b1]. */
function hunks(a, b) {
  let lo = 0, ea = a.length, eb = b.length;
  while (lo < ea && lo < eb && a[lo].key === b[lo].key) lo++;
  while (ea > lo && eb > lo && a[ea - 1].key === b[eb - 1].key) { ea--; eb--; }
  const n = ea - lo, m = eb - lo;
  if (!n && !m) return [];
  if (!n || !m || n * m > MOST) return [[lo, ea, lo, eb]];
  const w = m + 1, len = new Uint16Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1, weight = a[lo + i].key[0] === ' ' ? 1 : 3; j >= 0; j--) {      // a word tells more than a space
    len[i * w + j] = a[lo + i].key === b[lo + j].key ? len[(i + 1) * w + j + 1] + weight : Math.max(len[(i + 1) * w + j], len[i * w + j + 1]);
  }
  const out = [];
  for (let i = 0, j = 0; i < n || j < m;) {
    if (i < n && j < m && a[lo + i].key === b[lo + j].key) { i++; j++; continue; }
    const h = [lo + i, 0, lo + j, 0];
    while (i < n || j < m) {
      if (i < n && j < m && a[lo + i].key === b[lo + j].key) break;
      if (j >= m || i < n && len[(i + 1) * w + j] >= len[i * w + j + 1]) i++; else j++;
    }
    h[1] = lo + i; h[3] = lo + j;
    out.push(h);
  }
  return out;
}

/** The same, joined when only a space or one short word stands between two changes: easier to read. */
function readable(a, b) {
  const out = [];
  for (const h of hunks(a, b)) {
    const last = out.at(-1), gap = last && a.slice(last[1], h[0]).map(p => p.s).join('');
    if (last && (!gap.trim() || /^\s\S{1,2}\s$/.test(gap))) { last[1] = h[1]; last[3] = h[3]; } else out.push([...h]);
  }
  return out;
}

const segment = (p, mark) => [p.s, p.path, p.atom, mark];

function compared(from, to) {
  const a = pieces(from), b = pieces(to), out = [];
  const push = (p, mark) => {
    const last = out.at(-1);
    if (last && !p.atom && !last[2] && last[3] === mark && last[1].join() === p.path.join()) last[0] += p.s; else out.push(segment(p, mark));
  };
  let j = 0;
  for (const [a0, a1, b0, b1] of readable(a, b)) {
    while (j < b0) push(b[j++]);
    const marked = (list, from, to, mark) => {                 // spaces at either end of a change stay unmarked
      while (from < to && !list[from].s.trim() && !list[from].atom) { if (mark === '+') push(list[from]); from++; }
      let end = to;
      while (end > from && !list[end - 1].s.trim() && !list[end - 1].atom) end--;
      for (; from < end; from++) push(list[from], mark);
      if (mark === '+') for (; end < to; end++) push(list[end]);
    };
    marked(a, a0, a1, '-');
    marked(b, b0, b1, '+');
    j = b1;
  }
  while (j < b.length) push(b[j++]);
  return out;
}

/** Where each of the first n pieces is in the other list, by the stretches that differ. Nowhere: undefined. */
function paired(differing, n) {
  const out = [];
  let i = 0, shift = 0;
  for (const [a0, a1, b0, b1] of [...differing, [n, n, 0, 0]]) {
    for (; i < a0; i++) out[i] = i + shift;
    i = a1; shift = b1 - a1;
  }
  return out;
}

/** The page was rebuilt while the change waited: carry over to the new text what the owner changed, and nothing else of the old one.
 *  clash: the page changed there too. segs is then the new text with the owner's words in place of the page's. */
function rebase(before, after, current, typing = false) {
  const key = loose(plain(before)) === loose(plain(after)) ? s => s : s => s === ' ' || /[\u00a0\u202f]/.test(s) ? ' ' : loose(s);
  const B = pieces(before, key), A = pieces(after, key), N = pieces(current, key);
  // A path counts the elements of the passage, and the page may have one more or less by now. Images and formulas are found by their order.
  if (!same(before, current) && B.some(p => p.atom)) {
    const bare = list => list.map(p => p.atom ? {key: '\0' + p.s} : p), went = paired(hunks(bare(B), bare(N)), B.length), now = new Map();
    B.forEach((p, i) => p.atom && now.set(p.key, N[went[i]] ?? {key: p.key + ' gone'}));
    for (const p of [...B, ...A]) if (p.atom) ({path: p.path, key: p.key} = now.get(p.key) ?? {key: ''});
  }
  const placed = list => list.map(p => ({key: p.key + '\0' + p.path}));         // the owner kept a word if it is still in the same link
  const mine = hunks(placed(B), placed(A)), theirs = hunks(B, N), rest = hunks(A, N), went = paired(theirs, B.length);
  if (!rest.length) return {verdict: 'new'};
  if (theirs.length && mine.some(h => (h[1] - h[0]) * (h[3] - h[2]) > MOST)) return {verdict: 'clash'};      // not compared word by word
  // The owner's words go where the words they replace are now, or those beside them, or others that were in the same link.
  const own = (from, to, x, y) => {
    const paths = new Map(), least = list => list.filter(Boolean).sort((a, b) => a.length - b.length)[0];
    const find = path => {
      const like = i => B[i]?.path?.join() === path, now = i => like(i) ? N[went[i]]?.path : undefined, all = [...B.keys()].filter(like);
      return least(all.filter(i => i >= x && i < y).map(now)) ?? least([now(x - 1), now(y)])
        ?? now(all.filter(i => went[i] !== undefined).sort((a, b) => Math.abs(a - x) - Math.abs(b - x))[0])
        ?? theirs.filter(h => all.some(i => i >= h[0] && i < h[1])).flatMap(h => N.slice(h[2], h[3])).find(p => p.path.join() === path)?.path ?? [];
    };
    return A.slice(from, to).filter(p => p.path).map(p => {
      const path = p.path.join();
      if (!p.atom && !paths.has(path)) paths.set(path, find(path));
      return p.atom ? p : {...p, path: paths.get(path)};
    });
  };
  const meets = (h, x, y) => x === y || h[0] === h[1] ? h[0] <= y && x <= h[1] : h[0] < y && x < h[1];
  const longer = list => list.reduce((n, h) => n + (h[3] - h[2]) - (h[1] - h[0]), 0);
  const out = [], word = /^[\p{L}\p{N}]/u, blank = p => !p.atom && !p.s.trim();
  /** What comes in and goes out from one list to another, whatever the order: word -> how many. */
  const change = (from, to) => {
    const n = new Map(), tally = (list, by) => list.forEach(p => p.path && !blank(p) && n.set(p.key, (n.get(p.key) ?? 0) + by));
    tally(to, 1); tally(from, -1);
    return n;
  };
  const page = change(B, N), carried = [];
  const add = (list, k = -1) => {                               // k: where the seam is in the owner's text, after a conflict
    const last = out.at(-1), [next] = list;
    if (k >= 0 && last && next) {                               // two words get one space, unless they were side by side there
      if (blank(last) && blank(next)) out.pop();
      else if (word.test(last.s) && word.test(next.s) && !(A[k - 1]?.s === last.s && A[k]?.s === next.s)) out.push({s: ' ', path: next.path.filter((n, i) => n === last.path[i])});
    }
    out.push(...list);
  };
  let verdict = 'new', at = 0, seam = -1;
  for (let i = 0; i < mine.length; i++) {
    let [x, y, b0, b1] = mine[i];
    const words = [...change(B.slice(x, y), A.slice(b0, b1))].filter(([, n]) => n);
    if (theirs.length && !rest.some(h => meets(h, b0, b1)) && words.every(([key, n]) => n > 0 ? page.get(key) >= n : page.get(key) <= n)) continue;      // already there
    const beside = theirs.filter(h => (h[1] <= x ? B.slice(h[1], x) : B.slice(y, h[0])).every(p => p.atom || blank(p)));
    const here = change(beside.flatMap(h => B.slice(h[0], h[1])), beside.flatMap(h => N.slice(h[2], h[3])));
    if (words.some(([key, n]) => here.get(key) * n > 0)) verdict = 'clash';      // some of it is there, or it is a word further
    carried.push(mine[i]);
    const mended = [own(b0, b1, x, y)], ends = [b0, b1], shift = longer(theirs.filter(h => h[1] <= x && !meets(h, x, y))), both = new Set();
    for (let size = -1; size !== both.size;) {                 // every change of the page that meets the owner's, and the reverse
      size = both.size;
      for (const h of theirs) if (meets(h, x, y)) { both.add(h); x = Math.min(x, h[0]); y = Math.max(y, h[1]); }
      while (both.size && mine[i + 1] && meets(mine[i + 1], x, y)) { const next = mine[++i]; carried.push(next); mended.push(own(next[2], next[3], next[0], next[1])); ends.push(next[2], next[3]); y = Math.max(y, next[1]); }
    }
    if (both.size) verdict = 'clash'; else if (verdict === 'new') verdict = 'moved';
    add(N.slice(at, x + shift), seam);
    mended.forEach((list, n) => add(list, both.size ? ends[2 * n] : -1));
    at = y + shift + longer([...both]);
    seam = both.size ? ends.at(-1) : -1;
  }
  if (verdict === 'new') return {verdict};
  add(N.slice(at), seam);
  // It is the owner's change only if the same words come in and go out, and stick together only where they do there or on the page.
  const wanted = change(carried.flatMap(h => B.slice(h[0], h[1])), carried.flatMap(h => A.slice(h[2], h[3]))), done = change(N, out);
  const glued = list => list.flatMap((p, i) => i && word.test(p.s) && word.test(list[i - 1].s) ? [list[i - 1].key + '\0' + p.key] : []);
  const allowed = new Set([...glued(A), ...glued(N)]);
  if ([...wanted.keys(), ...done.keys()].some(key => (wanted.get(key) ?? 0) !== (done.get(key) ?? 0)) || glued(out).some(pair => !allowed.has(pair))) verdict = 'clash';
  const segs = joined(out.map(p => [p.s, p.path, p.atom]));
  return {verdict, segs: typing ? segs : tidy(segs)};
}

/* ------------------------------------------------------------ finding a change again on the page */

const bag = text => new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);

function alike(a, b) {
  let n = 0;
  for (const word of a) if (b.has(word)) n++;
  return a.size + b.size ? 2 * n / (a.size + b.size) : 0;
}

/** {run, verdict}: old (still the earlier text), new (the source has it), moved, clash, or gone. */
function locate(c, runs, others, taken) {
  if (c.agent_started) {
    const matches = runs.filter(r => r.text === c.before);
    return matches.length === 1 ? {run:matches[0],verdict:'old'} : {verdict:'gone'};
  }
  // Compared without regard to typography, unless typography is all that the owner changed.
  const typographic = c.kind === 'edit' && loose(c.before) === loose(c.after), form = typographic ? text => text : loose;
  const textOf = run => typographic ? run.text : run.loose ??= loose(run.text);
  const b = c.block ?? {}, texts = [c.before, ...(c.was ?? [])].map(form), after = form(c.after ?? '');
  if (c.kind === 'note' && c.revised_passage) texts.push(form(c.revised_passage));
  const then = text => [text, ...others.filter(o => o.kind === 'edit' && o.before === text).map(o => o.after)];
  const prev = then(b.prev ?? ''), next = then(b.next ?? ''), heading = then(b.heading ?? '');
  const context = run => (heading.some(t => cut(t) === cut(run.heading)) ? 3 : 0) + (prev.some(t => cut(t) === cut(runs[run.index - 1]?.text)) ? 3 : 0)
    + (next.some(t => cut(t) === cut(runs[run.index + 1]?.text)) ? 3 : 0) + (run.tag === b.tag ? 1 : 0);
  const best = list => list.map(run => [context(run) - Math.abs(run.index - (b.index ?? 0)) / 1e5, run]).sort((x, y) => y[0] - x[0])[0];
  const matches = runs.filter(run => texts.includes(textOf(run)) && !(c.kind === 'edit' && taken?.has(run)));
  if (c.kind === 'note' && (matches.length > 1 || b.same > 1)) {
    // Index alone cannot resolve a repeated paragraph after a move.
    const nearby = matches.filter(run => b.prev && prev.includes(cut(runs[run.index - 1]?.text))
      || b.next && next.includes(cut(runs[run.index + 1]?.text)));
    if (nearby.length !== 1) return {verdict:'check'};
    return {run:nearby[0], verdict:'old'};
  }
  const written = c.kind === 'edit' && c.after && !texts.includes(after) ? runs.filter(run => textOf(run) === after) : [];
  const place = c.kind === 'edit' && c.block && fits(b, runs, others), fit = (b.same > 1 || matches.length > 1) && place;
  // Few words can be those of another row by now, or of another section.
  const few = place && b.tag && !HEADING.test(b.tag) && bag(c.before).size < 6, other = few && apart(b, runs, others);
  const likely = run => !few || place(run) || !other(run) || !(b.row || b.column || context(run) < 3);
  let old = fit ? which(matches, b, runs, others) : best(matches.filter(likely)), fresh = fit ? which(written, b, runs, others) ?? which(written, {...b, same: 1}, runs, others) : best(written.filter(likely));
  // An agent has written the edit in its own place, with more beside it: the same earlier words elsewhere are another passage.
  const there = place && c.after_segs && runs.find(run => run.tag === b.tag && place(run) === 8 && !matches.includes(run) && !taken?.has(run)
    && alike(bag(c.after), bag(run.text)) >= .5 && (after.startsWith(texts[0]) && textOf(run).startsWith(after + ' ')
      || rebase(c.before_segs, c.after_segs, run.segs).verdict === 'new'));
  if (there) return {run: there, verdict: 'new'};
  if (fit) {
    if (fresh && fit(fresh) > (old ? fit(old) - (c.state === 'applied') : 0)) return {run: fresh, verdict: 'new'};
  } else {
    // A copy far from the place is another passage.
    if (fresh && (!old || fresh[0] >= 4 && fresh[0] > old[0] + (textOf(old[1]) === texts[0] ? -1e-6 : .5))) return {run: fresh[1], verdict: 'new'};
    old &&= old[1];
  }
  const earlier = old && old.text !== c.before ? texts.indexOf(textOf(old)) : 0, from = c.starts?.[earlier - 1];
  if (from) {                                                   // the page has an earlier wording of the owner's: only what they changed since is new
    const since = rebase(from, c.after_segs, old.segs);
    return {run: old, verdict: since.segs || since.verdict === 'new' ? 'old' : 'clash', segs: since.segs ?? old.segs};
  }
  if (old && (c.kind === 'note' || old.text === c.before || earlier > 0)) {
    const moved = c.kind === 'edit' && old.text === c.before && c.before_segs && c.after_segs && !same(c.before_segs, old.segs);
    return {run: old, verdict: 'old', segs: moved ? rebase(c.before_segs, c.after_segs, old.segs).segs : undefined};       // a link more or less
  }
  if (old) return {run: old, ...rebase(c.before_segs, c.after_segs, old.segs)};
  // A removed paragraph is applied when its neighbours have met.
  if (c.kind === 'edit' && !after && b.prev && b.next && runs.some((run, i) => prev.some(t => cut(t) === cut(run.text)) && next.some(t => cut(t) === cut(runs[i + 1]?.text)))) return {verdict: 'new'};
  // Other words can be those of a similar passage. It is this one under the same heading, between the same neighbours or closer to
  // the earlier words than its neighbours were.
  const words = bag(c.before), beside = Math.max(...[b.prev, b.next].map(text => alike(words, bag(text ?? ''))));
  let top = null, anchored = null;
  for (const run of runs) {
    if (run.tag !== b.tag || taken?.has(run) || matches.includes(run) || run.text.length > c.before.length * 3 + 40 || place && place(run) < 6) continue;
    const likeness = alike(words, bag(run.text)), score = likeness + context(run) / 20, sure = place ? place(run) === 8 : context(run) >= 7;
    if (likeness < (sure ? .3 : .55) || place && !sure && likeness <= beside) continue;
    if (c.kind === 'note' && noteOffset(run.text, c) >= 0) {
      if (anchored) return {verdict:'check'};
      anchored = run;
    }
    if (!top || score > top.score) top = {run, score};
  }
  if (!top) return {verdict: fit && matches.length ? 'check' : 'gone'};
  if (c.kind === 'note') return anchored ? {run:anchored, verdict:'old'} : {verdict:'check'};
  return {run: top.run, ...rebase(c.before_segs, c.after_segs, top.run.segs)};
}

const cut = text => (text ?? '').slice(0, 400);

/** The page's own words in an element, where the owner's edits are shown too. */
function own(el) {
  let text = el?.textContent ?? '';
  for (const r of runs) {
    const open = active?.run === r && active.box;
    if ((open || r.now && connected(r) && !overwritten(r)) && el?.contains(r.parent)) text = text.replace(open ? open.textContent : inked(r), () => r.text);
  }
  return cut(text.replace(/\s+/g, ' ').trim());
}
/** The page's own words in a passage, where it may have written since it was read. */
function says(r) {
  if (!r || active?.run === r || !r.parent.isConnected) return r?.text;
  const mine = connected(r);
  if (mine ? r.now && !overwritten(r) : r.part) return r.text;
  return plain(read(mine ? r.shown : [...r.parent.childNodes], []));
}
const above = run => runs.slice(0, run.index).findLast(r => HEADING.test(r.tag));
/** What a table says about one of its cells: the first words of the row, the head of the column, the caption. In a list of terms, the term. */
function labels(run) {
  const cell = run.parent.closest('td,th,dd'), table = cell?.closest('table'), row = cell?.parentElement, out = {};
  if (!cell) return out;
  if (cell.localName === 'dd') {
    for (let el = cell.previousElementSibling; el && !out.row; el = el.previousElementSibling) if (el.localName === 'dt') out.row = own(el);
    return out;
  }
  const head = table?.tHead?.rows[table.tHead.rows.length - 1];
  if (!cell.closest('thead')) {
    if (head && head !== row) out.column = own(head.cells[cell.cellIndex]);
    if (row?.cells?.[0] !== cell) out.row = own(row?.cells?.[0]);
  }
  out.table = own(table?.caption ?? table?.closest('figure')?.querySelector('figcaption'));
  return out;
}
/** For one of several passages with the same words: is it the one of block b? A cell goes by its row and its column, the others by the
 *  heading above them, or by both neighbours if the heading is another one. 0 is no. The rest by 3 is how many neighbours are the same. */
function fits(b, all, others = [...known.values()]) {
  const [row, column, table, heading, prev, next] = ['row', 'column', 'table', 'heading', 'prev', 'next'].map(key => either(b[key], others));
  return run => {
    const now = run.labels ??= labels(run), after = next.includes(cut(all[run.index + 1]?.text)), near = prev.includes(cut(all[run.index - 1]?.text)) + after;
    if (!row.includes(now.row ?? '') || !column.includes(now.column ?? '')) return 0;
    if (heading.includes(cut(run.heading)) && table.includes(now.table ?? '')) return 6 + near;
    return b.row || near === 2 || after && HEADING.test(b.tag) && HEADING.test(run.tag) ? 3 + near : 0;       // a title moves with what follows it
  };
}
/** The owner can have changed a label or a neighbour as well, before or since. */
const either = (text = '', others) => [text, ...others.flatMap(o => o.kind !== 'edit' ? [] : cut(o.before) === cut(text) ? [o.after] : cut(o.after) === cut(text) ? [o.before] : [])].map(cut);
/** Is a passage in another row, column or section than block b, while that one is still on the page? */
function apart(b, all, others) {
  const names = (b.row || b.column ? ['row', 'column'] : ['heading']).filter(key => b[key]).map(key => [key, either(b[key], others)]);
  const is = (run, key, texts) => texts.includes(cut(key === 'heading' ? run.heading : (run.labels ??= labels(run))[key]));
  return run => names.some(([key, texts]) => !is(run, key, texts) && all.some(r => is(r, key, texts)));
}
/** Which of these passages with the same words is the one of block b? None when nothing tells: a guess takes an edit to another passage. */
function which(list, b, all = runs, others) {
  if (list.length < 2 && !(b.same > 1)) return list[0];
  const fit = fits(b, all, others), best = Math.max(0, ...list.map(fit)), left = best ? list.filter(run => fit(run) === best) : [];
  const twins = all.filter(run => run.text === left[0]?.text), near = best % 3;
  if (left.length > 1) return near === 2 && twins.length === b.same ? left.find(run => run === twins[b.nth]) : undefined;
  if (b.row || near === 2) return left[0];
  // With more or fewer copies, a single neighbour can belong to another one.
  if (twins.length !== b.same) return;
  // In a table the same neighbours can turn up in every row.
  return !b.column && all.some(run => run.tag === b.tag && fit(run) === 8 && !list.includes(run)) ? undefined : left[0];
}
/** The page has written other words above or beside a passage whose own words are the same: this is the row of another one now. */
function strayed(run, b) {
  if (!b || !(run.same > 1 || b.row) || !run.parent.isConnected) return false;
  const now = r => r && {...r, text: says(r)};
  return !fits(b, [now(runs[run.index - 1]), run, now(runs[run.index + 1])])({...run, index: 1, labels: labels(run), heading: says(above(run))});
}

/* ------------------------------------------------------------ the page's state */

let runs = [], byParent = new Map(), known = new Map();        // known: every change of this page, by id
let away = [], listening = [], folder = '', openedFrom = null, recent = [], firstTime = false;   // openedFrom: the project behind the address when the page was opened
let on = false, visible = false, diff = false, panel = false, active = null, newer = false, message = '', messageTimer;
let lost = [];                                                  // changes whose text is no longer on the page
const past = [], future = [];                                   // for undo once a block is left
const unbound = new Set();
const waiting = new Map();                                      // runs that got no answer, with the wording they had before: they go again soon
const unsent = new Set();                                       // saves that wait for their turn
let jobs = Promise.resolve(), writing;

let moved = false;                                              // a block may have come or gone since the last count
const observer = new MutationObserver(list => { moved ||= list.some(moves); follow(); later(); });
/** New text in a block that keeps words is not a new block. A clock or a counter must not cost a full scan. */
function moves({type, target, addedNodes, removedNodes}) {
  if (type === 'attributes') return false;
  if (type === 'childList' && [...addedNodes, ...removedNodes].some(node => node.nodeType === 1)) return true;
  const run = runAt(target);
  return !run?.parent.isConnected || !/[\p{L}\p{N}]/u.test(run.parent.textContent);
}
const quietly = change => { change(); observer.takeRecords(); };

function index() {
  byParent = new Map();
  for (const run of runs) byParent.set(run.parent, [...(byParent.get(run.parent) ?? []), run]);
}

/** Show nodes in place of the run's present ones; null gives the page's own nodes back, with their listeners. */
function put(run, fragment) {
  const spot = document.createComment('');
  run.shown[0].before(spot);
  for (const node of run.shown) node.remove();
  let nodes = fragment ? [...fragment.childNodes] : run.nodes;
  if (!nodes.length) nodes = [document.createComment('')];
  spot.replaceWith(...nodes);
  run.shown = nodes;
  run.drawn = fragment && inked(run);
}

const connected = run => run.shown.every(node => node.isConnected);
const inked = run => run.shown.map(node => node.textContent).join('');

const patched = new Map();                                      // when, by the words that were there
/** Some dev servers write the new page into the old one, and into the words that redline shows there. These are the page's again. */
function overwritten(run) {
  if (run.drawn == null || active?.run === run || !connected(run) || inked(run) === run.drawn) return false;
  if (run.now && !diff && rebase(run.segs, run.now, read(run.shown, [])).verdict === 'new') return false;     // a counter, beside the owner's words
  return (patched.get(run.drawn) ?? []).filter(time => time > Date.now() - 5000).length < 4;      // a script that never leaves them alone
}

function show(run) {
  if (active?.run === run || runs[run.index] !== run || !connected(run)) return;
  if (overwritten(run)) return later();
  quietly(() => {
    if (!run.now) { if (run.shown !== run.nodes) put(run, null); }
    else put(run, build(diff ? compared(run.segs, run.now) : run.now, run.refs));
    run.parent.toggleAttribute('data-redline-empty', !!run.now && !plain(run.now) && !diff);
  });
}

const direct = c => c?.kind === 'edit' && c.run?.provider === 'owner';
// A note that was answered or done, with no wording left to decide: it asks nothing more of the owner.
const closed = c => c?.kind === 'note' && ['answered','applied'].includes(c.state) && c.proposal?.state !== 'pending';

function restoreBaseline(run, c) {
  run.text = c.before;
  run.segs = c.before_segs ?? [[c.before, []]];
  run.loose = undefined;
  run.nodes = [...build(run.segs, run.refs).childNodes];
}

/** The page follows the file: Undo shows the old words again, Redo the new ones, whatever a framework has redrawn. */
function reflectDirect(run, c) {
  if (!direct(c)) return;
  if (c.state === 'undone') {
    if (run.text === c.after) restoreBaseline(run, c);
    run.now = null;
    return show(run);
  }
  if (c.state !== 'applied') return;
  if (!run.now && run.text === c.before) { run.now = c.after_segs ?? [[c.after, []]]; show(run); }
  // Future typing starts with the words on disk. Keep the Undo card attached.
  if (run.now) { settle(run); run.edit = c; }
}

function bind(changes) {
  const list = [...known.values()];
  // An applied change leaves its passage to the one that continues it or takes it back.
  const over = new Set(list.flatMap(c => [c.replaces, c.undo_of]).filter(Boolean)), place = c => JSON.stringify(['heading', 'row', 'column'].map(key => c.block?.[key] ?? ''));
  const next = (c, d) => d.kind === 'edit' && d.state === 'applied' && d.id > c.id && d.before === c.after && place(d) === place(c);
  const behind = c => c?.state === 'applied' && (over.has(c.id) || direct(c) && list.some(d => next(c, d)));
  for (const run of runs) if (behind(run.edit) && !run.unsaved && active?.run !== run) { run.edit = run.now = null; show(run); }
  const taken = new Set(runs.filter(run => run.edit || run.now));
  // Give an open revision first choice of the margin, then the latest direct write.
  const applied = c => direct(c) && c.state === 'applied', written = c => applied(c) || c.state === 'undone';
  const ordered = changes.slice().sort((x, y) => x.id - y.id);
  for (const c of [...ordered.filter(c => !written(c)), ...ordered.filter(written).reverse()]) {
    if (behind(c) || c.state === 'applied' && (c.confirmed || c.kind === 'note') && !c.reply && !c.proposal) continue;
    const found = locate(c, runs, list, taken), run = found.run;
    c.trouble = '';
    if (found.verdict === 'new' && c.kind === 'edit' && !direct(c)) {
      confirm(c);
      if (!run || taken.has(run)) continue;
      // The owner's words are there, and an agent has changed others beside them: the page is right.
      if (loose(run.text) !== loose(c.after)) { taken.add(run); run.edit = c; continue; }
      // A framework can copy our own preview into fresh nodes. Keep the saved
      // baseline for subsequent typing until the helper confirms the source.
      restoreBaseline(run, c);
    }
    // When the words of a closed note change, often by its own accepted suggestion, it stays listed under Answered.
    if (!run) { if (!closed(c) && c.state !== 'undone') { c.trouble = found.verdict; lost.push(c); } continue; }
    if (c.kind === 'note') { run.notes.push(c); continue; }
    if (direct(c) && (taken.has(run) || ![c.before, c.after].includes(run.text))) continue;
    taken.add(run);
    run.edit = c;
    if (c.state === 'undone') { reflectDirect(run, c); continue; }
    if (applied(c) && run.text === c.after) continue;
    if (found.verdict === 'clash') { c.trouble = 'clash'; continue; }
    run.now = found.segs ?? c.after_segs ?? [[c.after, []]];
    risen(run, c);
    // A rebuild can move an edit on screen. Only the author's next edit changes the saved wording.
    if (same(run.now, run.segs)) run.now = null;
    reflectDirect(run, c);
    show(run);
  }
}

async function confirm(c) {
  if (c.device) return;
  const {id, updated} = c;
  const {change} = await call('shown', {id, updated});
  if (!change?.confirmed || known.get(id) !== c || c.updated !== updated) return;
  Object.assign(c, change, {apply:undefined, trouble:''});
  lost = lost.filter(x => x !== c);
  const run = runs.find(r => r.edit === c);
  if (run && !run.unsaved && active?.run !== run) {
    glow.add(run);
    setTimeout(() => { glow.delete(run); update(); }, 5000);
    settle(run);
  }
  update();
}

/** The source has the owner's words now: from here on they are the text of the page. */
function settle(run) {
  if (!run.now) { run.edit = null; return; }
  const view = diff;
  diff = false; show(run); diff = view;
  Object.assign(run, {segs: run.now, text: plain(run.now), loose: undefined, nodes: run.shown, now: null, edit: null});
}

function carried(words, from, to, typing) {
  if (!words || same(from, to)) return words;
  const moved = rebase(from, words, to, typing);
  return moved.segs ?? (moved.verdict === 'new' ? to : words);
}
function carryBlock(block, from, to) {
  for (const state of [block, ...block.undo, ...block.redo]) for (const key of ['start', 'accepted', 'typed', 'segs']) {
    if (state[key]) state[key] = carried(state[key], from, to, key === 'typed');
  }
}

function rescan() {
  if (active) return;
  for (const run of runs) {
    if (overwritten(run)) {
      patched.set(run.drawn, [...(patched.get(run.drawn) ?? []).slice(-3), Date.now()]);
      Object.assign(run, {nodes: run.shown, drawn: null});
    } else if (run.now && connected(run)) quietly(() => put(run, null));
  }
  const last = lastFinished?.edit, held = [...new Set([...runs, ...adrift])].filter(run => run.unsaved || run === composing || run === half?.run), changed = [];
  for (const run of held) if (runs[run.index] === run) run.spot = (run === half?.run ? half.block.spot : (run.sent ?? run.tried)?.info.block) ?? details(run);
  runs = scan(document.body);
  lost = [];
  // A block whose save is on its way keeps its words, and a note that is being written keeps its passage.
  for (const run of held) {
    const equal = runs.filter(r => r.text === run.text && r.tag === run.tag), {now, edit, segs, from, spot} = run;
    const place = which(equal, spot) ?? equal.find(r => r.parent === run.parent && fits(spot, runs)(r) > 6);       // with one neighbour the same, the element tells
    if (!place || held.includes(place) || edit && spot.row && !fits(spot, runs)(place)) continue;
    const carry = words => carried(words, segs, place.segs);     // a link more or less
    runs[place.index] = Object.assign(run, place, {now: carry(now), edit, from: carry(from), loose: undefined, labels: undefined, drawn: null, spot: null});
    if (same(run.now, run.segs)) run.now = null;
    if (run.unsaved && !same(run.now, now)) changed.push(run);
    if (run === half?.run) carryBlock(half.block, segs, place.segs);
  }
  adrift = held.filter(run => !runs.includes(run));
  index();
  for (const run of held) if (run.now && runs.includes(run)) show(run);
  for (const run of changed) sync(run, run.from);
  bind([...known.values()].filter(c => !held.some(run => run.edit === c && runs.includes(run))));
  for (const step of [...past, ...future]) if (step.run.edit) step.run = runs.find(run => run.edit === step.run.edit) ?? step.run;
  if (last) {
    lastFinished = runs.find(r => r.edit === last);
    if (inlineRun) inlineRun = lastFinished;
  }
  resume();
  update();
}
/** The page was drawn again while a change was being saved: every change looks for its place, once no block is open. */
function placeAgain() {
  if (active) setTimeout(placeAgain, 1000); else rescan();
}

const intact = block => block.box.isConnected && block.box.hasAttribute('contenteditable');
/** The page has written over what the owner typed in the open block, or over its own words there. What a script only adds beside
 *  them stays until the next key. */
function covered({run, box, start, accepted, typed, drawn, nativeInput, ime}) {
  if (nativeInput || ime || !box.isConnected || same(held(), typed)) return false;      // or the browser is writing
  const now = wording();
  if (same(now, accepted)) return true;
  if (same(accepted, start) && same(start, run.segs)) return !drawn.every(([node, text]) => node.parentNode === box && node.textContent === text);
  return rebase(run.segs, accepted, now).verdict !== 'new';
}
const EDITING = ['contenteditable', 'data-redline-active', 'spellcheck'];
/** The passage as it was before its block was opened. */
function shut({run, box}) {
  quietly(() => {
    for (const name of EDITING) box.removeAttribute(name);
    if (box !== run.parent) run.shown = [box];
    else run.shown = box.childNodes.length ? [...box.childNodes] : (box.append(document.createComment('')), [...box.childNodes]);
    put(run, run.now ? build(run.now, run.refs) : null);
  });
}
let adrift = [], followed = [];                                 // runs whose passage is gone for the moment; when a block was opened again
/** The page was drawn again under the open block, by a dev server for example. The owner goes on typing in the new one, or as soon as
 *  it is there: see resume(). */
function follow() {
  if (!active) return;
  const over = covered(active), now = Date.now(), block = active, {run, box, caret} = block;
  if (intact(block) && !over && !strayed(run, block.spot)) {
    // The page has written the same words again, and the caret has gone to the start with the nodes that it was in.
    const [a, b] = caret.at;
    if (a > 0 && caret.read()[1] === 0 && caret.moving !== 1 && !block.nativeInput && !block.ime && document.activeElement === box) select(box, a, b);
    return;
  }
  followed = [...followed.filter(time => time > now - 1000), now];
  if (followed.length > 5) return finish();                     // a script that takes every block away
  block.events.abort();
  carets.delete(block.caret);
  active = null;
  if (intact(block) && !over) shut(block);
  else if (box.isConnected) quietly(() => {                     // written over in place
    for (const name of EDITING) box.removeAttribute(name);
    if (box !== run.parent) return put(run, null);
    if (!box.firstChild) box.append(document.createComment(''));
    Object.assign(run, {nodes: [...box.childNodes], shown: [...box.childNodes], drawn: null});
  });
  if (path !== location.pathname + location.search) return reword(run, block.accepted);      // this is the next page already
  half = {kind: 'edit', run, block, caret: block.caret.at, time: now};
  rescan();
  if (active?.run !== run) {                                    // what was typed is saved in any case. The block starts from there if it opens again
    reword(run, block.accepted);
    Object.assign(block, {kept: block.kept || !same(block.accepted, block.start), start: block.accepted});
  }
}

let timer, due = 0;
function later() {
  const now = Date.now(), wait = half?.run ? 40 : 350;
  due ||= now + 2000;                                           // some pages never stand still
  clearTimeout(timer);
  timer = setTimeout(catchUp, Math.max(0, Math.min(wait, due - now)));
}
/** Read the page again, if what was written on it since concerns redline. A click does not wait for the page to stand still. */
function catchUp() {
  clearTimeout(timer);
  due = 0;
  if (active) return later();                                   // once the block is left
  const changed = run => (run.edit || run.now || run.notes.length) && !connected(run) || overwritten(run) || run.edit && strayed(run, run.edit.block)
    || run.notes.length && !run.now && plain(read(run.shown, [])) !== run.text;
  if (runs.some(changed) || !runs.length || moved && (half?.run || runs.some(run => !run.parent.isConnected) || runs.length !== countOf())) rescan();
  moved = false;
}
const countOf = () => { try { return scan(document.body).length; } catch { return runs.length; } };

/* ------------------------------------------------------------ saving */

const BESIDE = 'nav,aside,footer,[role="navigation"],[role="complementary"],[role="contentinfo"]';
/** What the helper and the next page need to find a block again. For one that is gone from the page, what was around it. */
function details(run) {
  if (run.spot && runs[run.index] !== run) return run.spot;
  const twins = runs.filter(r => r === run || r.text === run.text && says(r) === r.text);
  const block = {tag: run.tag, heading: cut(says(above(run))), prev: cut(says(runs[run.index - 1])),
    next: cut(says(runs[run.index + 1])), nth: twins.indexOf(run), same: twins.length, index: run.index,
    kind: HEADING.test(run.tag) ? 'heading' : KINDS[run.tag] ?? (run.parent.closest('td,th') ? 'table cell' : 'text'),
    region: run.parent.closest(BESIDE) ? 'aside' : run.parent.closest('main,article,[role="main"]') ? 'main' : ''};
  // A menu or a list of contents repeats a heading. Another heading with the same words is a different matter.
  if (HEADING.test(run.tag)) block.only = !runs.some(r => r !== run && r.text === run.text && HEADING.test(r.tag));
  return Object.assign(block, labels(run));
}

const common = run => ({before: run.text, before_segs: run.segs, block: details(run), title: document.title,
  refs: run.refs.map(el => ({t: el.localName, h: el.localName === 'a' ? el.getAttribute('href') ?? '' : ''})),
  lang: (run.parent.closest('[lang]') ?? document.documentElement).lang || ''});

/** Bring the helper up to date with one block. Calls wait for each other, and each sends the latest wording.
 *  The page names a new edit itself, so that a later call can speak of it before the first is answered.
 *  from: what the block said when the owner began this correction. */
function sync(run, from) {
  Object.assign(run, {unsaved: true, from});
  message = '';
  // What got no answer belongs to the page where it was typed, which may not be this one any more.
  const {path: pagePath, info} = run.tried && !runs.includes(run) ? run.tried : {path, info: common(run)}, measured = sampleReady;
  let mine, answer;
  const post = sample => {
    unsent.delete(post);
    const {now, tried} = run;
    if (!run.unsaved || run.sent?.now === now) return;          // an earlier call has said it
    // What got no answer goes again under the same token, and a newer wording goes on from its name: it may have arrived.
    const again = tried?.now === now, token = again ? tried.token : crypto.randomUUID();
    const as = again ? tried.as : run.sent ? run.sent.id : tried ? tried.id : run.edit?.id;
    mine = run.sent = {now, token, as, id: as ?? (now ? 'local-' + token : undefined), path: pagePath, info};
    answer = now ? call('save', {...info, path: pagePath, sample, kind: 'edit', id: as, token, after: plain(now), after_segs: now, from_segs: from})
      : as ? call('drop', {...info, path: pagePath, id: as, token, back: true}) : {};
  };
  unsent.add(post);
  jobs = jobs.then(async () => {
    const sample = await measured;
    if (unsent.has(post)) post(sample);
    if (!mine) return;
    const c = run.edit, {now} = mine, reply = await answer;
    if (run.sent === mine) run.sent = null;
    if (reply.offline || reply.refused) {
      run.tried = mine;
      waiting.set(run, from);
      setTimeout(() => waiting.has(run) && sync(run, from), 3000);
    } else {
      run.tried = null;
      waiting.delete(run);
      if (run.now === now) run.unsaved = false;
      if (now) run.edit = reply.change; else if (!run.now) run.edit = null;
      if (path === pagePath) {
        if (c?.id) known.delete(c.id);
        if (now) known.set(reply.change.id, reply.change);
        else if (!run.now) {                                    // an edit below it can be in the file, and ⌘Z goes on with that one
          const below = [...known.values()].filter(d => direct(d) && !runs.some(r => r.edit === d));
          if (active) for (const d of below) unbound.add(d.id); else bind(below);
        }
        if (!runs.includes(run)) placeAgain();
      }
      firstTime = false;
      const wanted = run.now ?? run.segs;
      if (now && reply.change.before !== run.text && risen(run, reply.change)) {
        run.now = same(wanted, run.segs) ? null : wanted;
        if (!run.now && !run.unsaved) sync(run, wanted);        // nothing is left to change
        show(run);
      }
    }
    update();
  });
  update();
}
/** The file has an earlier wording of the owner's by now, and the page did not know. It is the text of the page from here on. */
function risen(run, c) {
  const at = c.earlier?.includes(run.text) ? c.was.indexOf(run.text) : -1, from = c.starts?.[at], {segs} = from && c.before_segs ? rebase(from, c.before_segs, run.segs) : {};
  if (segs) restoreBaseline(run, {before: plain(segs), before_segs: segs});
  return !!segs;
}
/** What waits for its turn goes now: a note follows that speaks of it, or the page is being left. */
function hurry() {
  for (const post of [...unsent]) post(sample);
}
/** The page is being left. A message to a worker that sleeps is lost with its page, so what has no answer yet goes straight to
 *  the queue of outbox.js. The token tells the helper when the same thing comes twice. */
function leave() {
  if (active) keepOpen({kind: 'edit', before: active.run.text, block: details(active.run), typed: active.typed, caret: caretIn(active.box), time: Date.now()});
  finish();
  for (const [run, from] of waiting) sync(run, from);
  hurry();
  if (!extension || !going.size) return;
  const stamp = 'rl-q-' + String(Date.now()).padStart(16, '0') + '-';
  const kept = [...going.values()].map((m, i) => [stamp + String(i).padStart(9, '0') + '-' + m.token, {...m, origin: location.origin}]);
  going.clear();
  try { chrome.storage.local.set(Object.fromEntries(kept)).catch(() => {}); } catch { /* the extension was reloaded: the page says so */ }
}

/** Give a block this wording, as if typed. */
function reword(run, segs, remember = true) {
  const from = run.now ?? run.segs;
  if (same(from, segs)) return;
  if (remember) { past.push({run, from, to: segs}); future.length = 0; }
  if (run.edit?.state === 'applied' && !run.unsaved) settle(run);          // the source already has the earlier change
  if (run.edit?.trouble === 'clash') run.edit.trouble = '';
  run.now = same(segs, run.segs) ? null : segs;
  show(run);
  sync(run, from);
}

/** ⌘Z outside a block. An edit that reached its file is taken back there: a reload forgets the steps, never the edits. */
async function travel(back) {
  const from = back ? past : future, written = c => direct(c) && c.state === (back ? 'applied' : 'undone') && c.run.change_state !== 'conflict';
  let step = from.pop();
  if (step) (back ? future : past).push(step);
  // Take the step before waiting for Apply: the owner can type again meanwhile.
  if (writing) await writing;
  const last = [...known.values()].filter(written).sort((x, y) => y.updated - x.updated)[0];
  // What was typed since on top of the last one that reached its file goes first.
  const over = back && !step && last && runs.find(r => r.now && r.edit !== last && r.text === last.after);
  if (over) future.push(step = {run: over, from: over.segs, to: over.now});
  const run = step && runs.includes(step.run) ? step.run : null;
  const c = run ? run.edit : last;
  if (extension && c && written(c)) {
    await writeSource(back ? 'undo-run' : 'redo-run', {id:c.id, run_id:c.run.id});
    if (written(c)) return;                                     // refused, or a conflict the card explains
    const shown = runs.find(r => r.edit === c);
    if (shown) reveal(shown);
  } else {
    if (!run) return say(back ? tr('Nothing to undo') : tr('Nothing to redo'));
    // The page may say something else by now. A step is what the owner changed, never the whole wording.
    const now = run.now ?? run.segs, [before, after] = back ? [step.to, step.from] : [step.from, step.to];
    const next = same(before, now) ? {segs: after} : rebase(before, after, now);
    reveal(run);
    if (next.verdict === 'clash') return say(tr('The page changed here after your edit'), 5000);
    if (next.segs) reword(run, next.segs, false);
  }
  say(back ? tr('Undone') : tr('Done again'));
}

/* ------------------------------------------------------------ the owner's keys
   A script of the page can type, delete and move the caret in whatever has the focus, and the browser calls the events of
   its words trusted. So redline asks two more questions: was a script at work, and is the caret where the owner left it? */

let sent = null;
/** Calls act(event, native). native: the browser sent this event by itself, for a key, a menu, an accent or an emoji panel.
 *  Between two listeners the browser runs the waiting microtasks, except when a script has not finished. */
function natively(target, kinds, act, options) {
  for (const kind of kinds) {
    target.addEventListener(kind, event => { sent = null; queueMicrotask(() => { sent = event; }); }, options);
    target.addEventListener(kind, event => act(event, event === sent), options);
  }
}

const carets = new Set();
let pressing = false, releasing;                                // a key that writes is being handled now

/** Where the owner left the caret of a block or a field. */
class Caret {
  constructor(el, read) { Object.assign(this, {el, read}); carets.add(this); this.put(); }
  /** redline, or a key that counts, has just put it here. */
  put() { this.at = this.read(); this.moving = 0; }
  /** The owner moves it: 1 until the browser has done so, then 2 until the next key that writes. */
  move() { this.moving = 1; setTimeout(() => this.follow()); }
  follow() { if (this.moving) { this.at = this.read(); this.moving = 2; } }
  /** Where it is now: a fast key can come before the browser's last word on the move. */
  now() { this.follow(); return this.at; }
  /** Is it still there? The accent chosen from a held key takes the place of the letter before it. */
  kept(data) {
    const [x, y] = this.now(), [a, b] = this.read(), letter = text => text.normalize('NFD')[0];
    if (x < 0 || a === x && b === y) return true;
    return !!data && x === y && b === y && a === y - 1 && letter(data) === letter(this.el.value?.slice(a, b) ?? String(getSelection()));
  }
}

/* ------------------------------------------------------------ typing in a block */

function caretAt(x, y) {
  const at = document.caretPositionFromPoint?.(x, y);
  if (at) return [at.offsetNode, at.offset];
  const range = document.caretRangeFromPoint?.(x, y);
  return range && [range.startContainer, range.startOffset];
}

function offsetOf(root, node, offset) {
  const range = document.createRange();
  range.selectNodeContents(root);
  range.setEnd(node, offset);
  return range.toString().length;
}

function spotAt(root, offset) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node, last = null;
  while ((node = walker.nextNode())) {
    last = node;
    if (offset <= node.length) return [node, offset];
    offset -= node.length;
  }
  return last ? [last, last.length] : [root, 0];
}

const select = (root, a, b = a) => getSelection().setBaseAndExtent(...spotAt(root, a), ...spotAt(root, b));

/** The block as it stands now: a script may have rewritten its text, or what it is known by, since the page was read. */
function current(run) {
  const at = byParent.get(run.parent)?.indexOf(run), i = run.index;
  if (due) catchUp();
  if (runs[i] === run) {
    if ([run, runs[i - 1], runs[i + 1], above(run)].every(r => !r || connected(r) && says(r) === r.text)) return run;
    rescan();
  }
  return byParent.get(run.parent)?.[at];
}

function begin(run, at) {
  if (active?.run === run) return;
  if (half?.kind === 'edit') half = null;
  finish();
  run = current(run);
  if (!run || !connected(run)) return;
  if (run.edit?.trouble === 'clash') return openCard(run);
  let range = null;
  const selection = getSelection();
  if (!at && !selection.isCollapsed) {                          // words selected before the block was open
    const flat = flatten(run), a = flat.offset(selection.getRangeAt(0), true), b = flat.offset(selection.getRangeAt(0), false);
    range = [a, b];
  }
  const style = getComputedStyle(run.parent), start = run.now ?? run.segs;
  let box = run.parent;
  quietly(() => {
    put(run, build(start, run.refs, {editing: true}));
    run.parent.removeAttribute('data-redline-empty');
    if (run.part || run.tag === 'summary') {                    // other blocks share this parent: open only the words
      box = document.createElement('redline-run');
      run.shown[0].before(box);
      box.append(...run.shown);
      run.shown = [box];
    }
    box.setAttribute('data-redline-active', /^(nowrap|pre)$/.test(style.whiteSpace) ? 'line' : 'text');
    box.setAttribute('contenteditable', 'plaintext-only');
    if (box.contentEditable !== 'plaintext-only') box.setAttribute('contenteditable', 'true');
    box.spellcheck = false;
  });
  const events = new AbortController(), options = {signal: events.signal};
  active = {run, box, start, accepted: start, typed: start, drawn: [], events, spot: details(run), undo: [], redo: [], last: '', time: 0, dirty: false};
  asTyped();
  natively(box, ['compositionstart', 'compositionend'], (event, native) => { if (native && active) active.ime = event.type === 'compositionstart'; }, options);
  natively(box, ['beforeinput'], beforeInput, options);
  natively(box, ['input'], (event, native) => {
    const input = active?.nativeInput;
    if (!event.isTrusted || !native || !input) return;        // not compared by kind: Chrome names a deletion after the one before it
    active.nativeInput = null;
    // The browser wrote here itself: a composed letter, or a deletion. Only the change it announced is kept.
    const all = letters(held()), last = all.at(-1);
    // An emptied line keeps a break, which nobody typed.
    for (const now of [all, last?.[0] === '\n' && !last[2] && all.slice(0, -1)]) {
      const at = now ? announced(input, now) : -1;
      if (at < 0) continue;
      commit(joined(now));
      const s = getSelection();
      if (!active.ime && lettersTo(s.focusNode, s.focusOffset) !== at) redraw(input.at + at - input.start);
      return;
    }
    redraw(input.at);
  }, options);
  // Tabbing into the note words beside a selection keeps the block open: Escape there brings the caret back.
  natively(box, ['blur'], (event, native) => {
    const block = active, leave = () => offer?.entered || !document.hasFocus() ? finish({stay: true}) : finish();
    // A script that takes the whole passage away has not done so yet. See follow().
    if (native || event.relatedTarget) leave(); else queueMicrotask(() => { if (block && active === block && intact(block)) leave(); });
  }, options);
  box.focus({preventScroll: true});
  if (range) {
    // The editable copy can contain formulas whose DOM text differs from their placeholder.
    const restored = domRange(flatten(run).spots, ...range);
    if (restored) { selection.removeAllRanges(); selection.addRange(restored); }
    else select(box, ...range);
  } else {
    const spot = at && caretAt(at.x, at.y);
    if (spot && box.contains(spot[0])) getSelection().collapse(...spot); else select(box, at ? box.textContent.length : 0);
  }
  active.caret = new Caret(box, () => caretIn(box) ?? [-1, -1]);
  closeCard();
  update();
}

/** Where the caret stands if the text is now what it was with the announced change and no other, or -1.
 *  A deletion at the caret does not say how much it takes. */
function announced({kind, was, start, end, data}, now) {
  const less = was.length - now.length, open = start === end && kind.startsWith('delete');
  const from = open && kind.endsWith('Backward') ? start - less : start, to = open && from === start ? start + less : end;
  const near = [was[from - 1], was[from], was[to], ['', []]].filter(Boolean).map(letter => letter[1].join());
  const added = now.slice(from, now.length - (was.length - to));
  return from >= 0 && to >= from && added.map(letter => letter[0]).join('') === data
    && added.every(letter => !letter[2] && near.includes(letter[1].join())) && same(now, [...was.slice(0, from), ...added, ...was.slice(to)])
    ? from + added.length : -1;
}

const wording = () => read(active.box.childNodes, active.run.refs, true);

/** What the open block holds, up to a point [node, offset] if there is one. */
function held(until) {
  const {box, run} = active;
  return until?.[0] === box ? gather([...box.childNodes].slice(0, until[1]), run.refs, true) : gather(box.childNodes, run.refs, true, until);
}
const lettersTo = (node, offset) => letters(held([node, offset])).length;

/** The accepted wording is the owner's keys and nothing else: a script of the page can change the block, never what is saved. */
function commit(segs) {
  if (inlineRun) dismissOffer();
  Object.assign(active, {typed: segs, accepted: tidy(segs)});
  active.dirty = !same(active.accepted, active.start);
  if (!same(wording(), active.accepted)) redraw(); else { asTyped(); active.caret.put(); }
  update();
}
/** The wording with every space and empty line: a word that comes later needs the space that was typed before it. */
function asTyped() {
  const now = held();
  if (same(tidy(now), active.accepted)) Object.assign(active, {typed: now, drawn: [...active.box.childNodes].map(node => [node, node.textContent])});
}

function redraw(...at) {
  const {box, run} = active, s = getSelection();
  if (!at.length) at = box.contains(s.focusNode) ? [offsetOf(box, s.focusNode, s.focusOffset)] : [box.textContent.length];
  quietly(() => box.replaceChildren(build(active.typed, run.refs, {editing: true})));
  asTyped();
  if (box === run.parent && box.firstChild) run.shown = [...box.childNodes];
  select(box, ...at.map(n => Math.max(0, Math.min(n, box.textContent.length))));
  active.caret.put();
}

function caretIn(box) {
  const s = getSelection();
  return box.contains(s.anchorNode) && box.contains(s.focusNode) ? [offsetOf(box, s.anchorNode, s.anchorOffset), offsetOf(box, s.focusNode, s.focusOffset)] : null;
}
const snapshot = () => ({segs: active.accepted, typed: active.typed, at: active.caret.now()});

function step(back) {
  const from = back ? active.undo : active.redo, to = back ? active.redo : active.undo, state = from.pop();
  if (!state) return;
  to.push(snapshot());
  active.last = '';
  Object.assign(active, {accepted: state.segs, typed: state.typed});
  active.dirty = !same(active.accepted, active.start);
  redraw(...state.at);
  update();
}

/** Type text where the selection starts. Done by hand because browsers push what is typed at the end of a link out of it. */
function type(text, range) {
  const box = active.box, first = node => document.createTreeWalker(box, NodeFilter.SHOW_TEXT, n => n === node || n.parentElement.closest('[contenteditable="false"]') ? 2 : 1);
  let {startContainer: node, startOffset: at, endContainer: last, endOffset: end} = range;
  if (!range.collapsed && node.nodeType === 3 && at === node.length) {       // the selection starts inside the next text: the link, not the space before it
    const walker = first();
    walker.currentNode = node;
    const next = walker.nextNode();
    if (next && range.comparePoint(next, 0) === 0) { node = next; at = 0; }
  }
  const was = letters(held()), path = [];
  for (let el = node.nodeType === 3 ? node.parentElement : node; el && el !== box; el = el.parentElement) if (el.hasAttribute('data-rl')) path.unshift(+el.getAttribute('data-rl'));
  const next = [...was.slice(0, lettersTo(node, at)), ...text.split('').map(ch => [ch, path]), ...was.slice(lettersTo(last, end))];
  quietly(() => {
    const cut = document.createRange();
    cut.setStart(node, at);
    cut.setEnd(last, end);
    if (!cut.collapsed) cut.deleteContents();
    if (node.nodeType !== 3) {
      const fresh = document.createTextNode('');
      node.insertBefore(fresh, node.childNodes[at] ?? null);
      node = fresh; at = 0;
    }
    node.insertData(at, text);
    at += text.length;
    const rest = document.createRange();
    rest.setStart(node, at);
    rest.setEnd(box, box.childNodes.length);
    if (text.endsWith('\n') && !rest.toString()) node.appendData('\n');       // a last empty line is only drawn when something follows
  });
  getSelection().collapse(node, at);
  commit(joined(next));
}

function beforeInput(event, native) {
  if (!event.isTrusted || !native || !active) { event.preventDefault(); return; }
  event.stopImmediatePropagation();
  active.nativeInput = null;
  const kind = event.inputType, breaks = /^(p|blockquote|dd|div)$/.test(active.run.tag), {box, caret} = active;
  // A page can redraw its own words, or move the caret. What the owner types goes in the wording that redline holds, where the
  // owner left the caret. A deletion waits for the next key.
  const at = caret.now(), redrawn = !same(held(), active.typed);
  const moved = redrawn || pressing && !active.ime && !/Composition/.test(kind) && !caret.kept(event.data);
  if (redrawn) redraw(...at);
  else if (moved) { select(box, ...at); caret.put(); }
  if (redrawn && !same(wording(), active.accepted)) { event.preventDefault(); return; }      // the page writes in it again at once
  if (/^format|^history|Drop|Drag/.test(kind)) {
    event.preventDefault();
    if (kind.startsWith('history')) step(kind === 'historyUndo');
    return;
  }
  const range = document.createRange(), target = !moved && event.getTargetRanges?.()[0] || getSelection().getRangeAt(0);
  if (!box.contains(target.startContainer) || !box.contains(target.endContainer)) { event.preventDefault(); return; }
  range.setStart(target.startContainer, target.startOffset);
  range.setEnd(target.endContainer, target.endOffset);
  if (kind === 'insertParagraph' || kind === 'insertLineBreak') {
    event.preventDefault();
    if (!breaks) return finish();
    remember(kind);
    return type(active.shift ? '\n' : '\n\n', range);       // Enter starts a paragraph, Shift+Enter only a line
  }
  if (kind === 'insertFromPaste') {
    event.preventDefault();
    const text = (event.dataTransfer?.getData('text/plain') ?? event.data ?? '').replace(/\r/g, '');
    const parts = text.includes('\n') ? text.trim().split(/\n\s*\n/).map(part => part.replace(/\s*\n\s*/g, ' ').trim()) : [text];
    remember(kind);
    return type(parts.join(breaks ? '\n\n' : ' '), range);
  }
  if (kind === 'insertText' && event.data && !event.isComposing) { event.preventDefault(); remember(kind); return type(event.data, range); }
  if (moved) { event.preventDefault(); return; }
  remember(kind);
  const field = active;
  const input = {kind, was: letters(held()), data: event.data ?? event.dataTransfer?.getData('text/plain') ?? '', at: offsetOf(box, range.startContainer, range.startOffset),
    start: lettersTo(range.startContainer, range.startOffset), end: lettersTo(range.endContainer, range.endOffset)};
  field.nativeInput = input;
  setTimeout(() => { if (field.nativeInput === input) field.nativeInput = null; });
}

/** One step back per run of typing. */
function remember(kind) {
  const now = Date.now();
  if (kind !== active.last || now - active.time > 900 || !active.undo.length) active.undo.push(snapshot());
  Object.assign(active, {last: kind, time: now, redo: []});
}

/** Leave the block. stay: save but keep typing. */
function finish({cancel = false, stay = false} = {}) {
  if (!active) return;
  const {run, start, events, caret} = active, segs = cancel ? start : active.accepted;
  if (!cancel && !same(segs, start) && extension) {
    lastFinished = inlineRun = run;
    inlineBefore = plain(start);
  }
  if (stay) {
    if (!same(segs, start)) {
      if (run.edit?.state === 'applied' && !run.unsaved) {      // as in reword(), for a block that stays open
        if (run.now) restoreBaseline(run, {before: plain(run.now), before_segs: run.now});
        run.edit = null;
      }
      past.push({run, from: start, to: segs});
      future.length = 0;
      run.now = same(segs, run.segs) ? null : segs;
      Object.assign(active, {start: segs, dirty: false, kept: true});
      sync(run, start);
    }
    return;
  }
  const block = active;
  active = null;
  events.abort();
  carets.delete(caret);
  shut(block);                                                  // first as it was, then with the new words
  if (same(segs, run.now ?? run.segs)) show(run); else reword(run, segs);
  update();
}

/* ------------------------------------------------------------ notes on words */

/** Map the normalized text from read/tidy to DOM points. A formula occupies one element. */
function flatten(run) {
  const editing = active?.run === run;
  const text = plain(editing ? active.accepted : run.now ?? run.segs), spots = [];
  const visit = node => {
    if (node.nodeType === 3) {
      for (let i = 0; i < node.length; i++) {
        const ch = node.data[i], blank = /[ \t\r\n\f]/.test(ch);
        if (text[spots.length] === (blank && !(editing && ch === '\n') ? ' ' : ch)) spots.push([node, i]);
      }
    } else if (node.nodeType === 1 && node.localName !== 'redline-del') {
      if (node.localName === 'br' || node.matches(ATOM)) {
        const value = node.localName === 'br' ? '\n' : altOf(node);
        const index = Array.prototype.indexOf.call(node.parentNode.childNodes, node);
        if (text.startsWith(value, spots.length)) {
          for (let i = 0; i < value.length; i++) spots.push([node.parentNode, index]);
        }
      } else for (const child of node.childNodes) visit(child);
    }
  };
  for (const top of editing ? active.box.childNodes : run.shown) visit(top);
  const offset = (range, start) => {
    let n = 0;
    for (const [node, i] of spots) {
      const order = start ? range.comparePoint(node, i) : range.comparePoint(node, i + 1);
      if (start ? order >= 0 : order > 0) break;
      n++;
    }
    return n;
  };
  return {text, spots, offset};
}

const quoted = note => note.quote || note.after || note.before || '';

function noteOffset(text, note) {
  const quote = quoted(note), original = note.after || note.before || text;
  if (!quote) return -1;
  const at = note.start == null ? note.at : [...original].slice(0, note.start).join('').length;
  if (text === original && at != null && text.startsWith(quote, at)) return at;
  const first = text.indexOf(quote);
  if (first < 0) return -1;
  // A different copy may now sit at the old offset, even if only one copy remains.
  if (first === text.lastIndexOf(quote) && original.indexOf(quote) === original.lastIndexOf(quote)) return first;
  if (!note.prefix && !note.suffix) return -1;
  let match = -1;
  for (let i = first; i >= 0; i = text.indexOf(quote, i + 1)) {
    if (!text.endsWith(note.prefix || '', i) || !text.startsWith(note.suffix || '', i + quote.length)) continue;
    if (match >= 0) return -1;
    match = i;
  }
  return match;
}

function domRange(spots, at, end) {
  if (at < 0 || end <= at || !spots[end - 1]) return null;
  const range = document.createRange();
  range.setStart(...spots[at]);
  range.setEnd(spots[end - 1][0], spots[end - 1][1] + 1);
  return range;
}

/** Words selected in one passage: {run, range, back}, back when the owner selected from the end towards the start. */
function selected() {
  const s = getSelection();
  if (s.isCollapsed || !s.rangeCount || !s.toString().trim()) return null;
  let range = s.getRangeAt(0);
  const run = runAt(range.startContainer);
  if (!run) return null;
  if (runAt(range.endContainer) !== run) {
    // A triple click ends at the start of the next passage. It counts when nothing of that passage is selected.
    const last = run.shown.at(-1);
    if (!last?.parentNode) return null;
    const rest = range.cloneRange();
    rest.setStartAfter(last);
    if (range.comparePoint(rest.startContainer, rest.startOffset) !== 0 || rest.toString().trim()) return null;
    range = range.cloneRange();
    range.setEnd(rest.startContainer, rest.startOffset);
  }
  const order = document.createRange();
  order.setStart(s.anchorNode, s.anchorOffset);
  order.setEnd(s.focusNode, s.focusOffset);                    // collapses when the focus comes first
  return {run, range, back: order.collapsed};
}

/** Where a note on a range of the passage begins and ends. Without a range, the whole passage. */
function anchorOf(run, range) {
  const flat = flatten(run);
  let at = range ? flat.offset(range, true) : 0, to = range ? flat.offset(range, false) : flat.text.length;
  while (flat.text[at] === ' ') at++;
  while (to > at && flat.text[to - 1] === ' ') to--;
  if (to <= at) return null;
  const quote = flat.text.slice(at, to), left = [...flat.text.slice(0, at)];
  return {scope: range ? 'selection' : 'paragraph', at, start:left.length, end:left.length + [...quote].length,
    prefix:left.slice(-64).join(''), suffix:[...flat.text.slice(to)].slice(0,64).join(''),
    quote: !range && quote.length > 4000 ? '' : quote};
}

/** The line where the owner stopped selecting: what opens from the selection goes there. */
function spotOf(range, back) {
  const lines = [...range.getClientRects()].filter(r => r.width > 0), whole = range.getBoundingClientRect();
  const first = lines[0] ?? whole, last = lines.at(-1) ?? whole;
  return {x: back ? first.left : last.right, top: first.top, bottom: last.bottom, up: back};
}

function writeNote(paragraph) {
  const attaching = typeof picking === 'object' && picking;
  const found = (!paragraph || attaching) && selected();
  if (!paragraph && !found && getSelection().toString().trim()) return say(tr('Select words in one passage.'));
  const run = paragraph || found?.run || active?.run;
  if (!run || composing) return;
  const range = found?.run === run ? found.range : null, anchor = anchorOf(run, range);
  if (!anchor) return;
  const box = range ? range.getBoundingClientRect() : boxOf(run), at = range && spotOf(range, found.back);
  finish();
  picking = false;
  if (!on) observeDraft();
  compose({run, anchor, box, at, old:attaching, reattach:!!attaching});
}

/** tried: what was sent before and got no answer. The same words go again under the same token, others go on from its name. */
async function saveNote(run, anchor, note, intent, old, reattach, tried = {}) {
  const info = common(run), pagePath = path, after = run.now ? plain(run.now) : '', words = intent + ' ' + note, again = tried.words === words;
  const token = again ? tried.token : crypto.randomUUID(), id = again ? tried.as : tried.id ?? old?.id;
  Object.assign(tried, {words, token, as: id, id: id ?? 'local-' + token});
  hurry();
  const reply = await call('save', {...info, path: pagePath, sample: sample ?? await sampleReady, kind: 'note', after,
    ...anchor, note, intent, id, token, depends_on: after ? (run.sent ?? run.edit)?.id : undefined,
    ...(reattach ? {reattach:true, revision:old.revision} : {})});
  if (reply.offline || reply.refused) return false;
  if (old) {
    for (const r of runs) r.notes = r.notes.filter(n => n.id !== old.id);
    lost = lost.filter(n => n.id !== old.id);
    known.delete(old.id);
  }
  if (path === pagePath) {
    known.set(reply.change.id, reply.change);
    if (runs.includes(run)) run.notes.push(reply.change); else placeAgain();
  }
  recent = [note, ...recent.filter(n => n !== note)].filter(n => n && n.length <= 40).slice(0, 3);
  message = '';
  live.textContent = reply.change.device ? tr('Saved on this device') : tr('Note saved here');
  update();
  return true;
}

async function remove(run, c) {
  if (c.kind === 'edit' && run) return reword(run, run.segs);
  const reply = await call('drop', {id: c.id});
  if (reply.offline || reply.refused) return update();
  known.delete(c.id);
  lost = lost.filter(x => x !== c);
  if (run) run.notes = run.notes.filter(n => n !== c);
  update();
}

/* ------------------------------------------------------------ keeping up with the helper and the site */

function absorb(state) {
  if (!state.changes) return;
  away = state.away || []; listening = state.listening || [];
  if (state.phrases) phrasePrefs = state.phrases;
  const ids = new Set(state.changes.map(c => c.id)), fresh = [], turned = [];
  for (const c of state.changes) {
    let mine = known.get(c.id) || (c.client && known.get(c.client));
    // The first wording is in the file, and what the owner made of it since has a name of its own there. That is the one of this page.
    const next = mine && mine.after !== c.after && c.kind === 'edit' && state.changes.find(n => n.replaces === c.id && n.after === mine.after);
    if (next && !known.has(next.id)) { known.delete(mine.id); known.set(next.id, mine); mine = null; }
    if (!mine) { known.set(c.id, c); unbound.add(c.id); continue; }
    if (mine.id !== c.id) { known.delete(mine.id); known.set(c.id, mine); }
    const changed = mine.after !== c.after || mine.note !== c.note || mine.intent !== c.intent ||
      mine.before !== c.before || mine.start !== c.start || mine.quote !== c.quote;
    if (changed && !active) {
      for (const r of runs) {
        if (r.edit === mine && !r.unsaved) { r.edit = null; r.now = null; show(r); }
        r.notes = r.notes.filter(n => n !== mine);
      }
      unbound.add(c.id);
    }
    const was = mine.state;
    Object.assign(mine, c, {run:c.run, apply:c.apply, withheld:c.withheld, device: !!c.device});
    const run = runs.find(r => r.edit === mine);
    if (direct(mine) && was !== mine.state) turned.push(mine);
    else if (run && !run.unsaved && active?.run !== run) reflectDirect(run, mine);
    if (run && !run.unsaved && !direct(mine) && mine.confirmed && mine.state === 'applied' && active?.run !== run) settle(run);
    if (mine.kind === 'note' && mine.state === 'applied' && !mine.reply && !mine.proposal) for (const r of runs) r.notes = r.notes.filter(n => n !== mine);
  }
  // One block can hold several writes, undone or redone together: take them in the order of the file.
  const back = turned.filter(c => c.state === 'undone').sort((x, y) => y.id - x.id), forth = turned.filter(c => c.state !== 'undone').sort((x, y) => x.id - y.id);
  for (const c of [...back, ...forth]) {
    const run = runs.find(r => r.edit === c) ?? which(runs.filter(r => r.text === (c.state === 'undone' ? c.after : c.before) && !r.now && (!r.edit || direct(r.edit))), c.block ?? {});
    if (!run || run.unsaved) continue;
    if (active?.run === run) {
      if (c.state === 'undone' && run.text === c.after) {        // typing again before Undo answered
        const {segs} = run;
        reflectDirect(run, c);
        carryBlock(active, segs, run.segs);
        redraw();
      }
      continue;
    }
    run.edit = c;
    reflectDirect(run, c);
  }
  for (const run of runs) {                                     // taken back in another tab
    if (run.edit?.id && !ids.has(run.edit.id) && !run.unsaved && active?.run !== run) {
      known.delete(run.edit.id);
      run.edit = run.now = null;
      show(run);
      for (const c of lost.splice(0)) unbound.add(c.id);        // one of them may be waiting for this passage
    }
    run.notes = run.notes.filter(n => ids.has(n.id));
  }
  for (const [id] of known) if (!ids.has(id) && !runs.some(r => r.unsaved && r.edit?.id === id)) known.delete(id);
  if (!active && unbound.size) {
    for (const id of unbound) if (known.has(id)) fresh.push(known.get(id));
    unbound.clear();
    bind(fresh);
  }
  if (card && !rewording() && !card.run.unsaved) {
    const version = threadVersion(card.run);
    if (card.version !== version) { const {run, stay, y} = card; closeCard(); openCard(run, stay, y); }
  }
}

let stamp = null, first = null;
/** Has the site been rebuilt? Read the page as served and compare it with the changes. */
async function look() {
  const open = [...known.values()].filter(c => c.kind === 'edit' && !direct(c) && !(c.state === 'applied' && c.confirmed));
  if (!open.length || active || document.hidden) return;
  let html;
  try {
    const got = await load(location.href, {cache: 'no-cache', redirect:'error', headers: {Accept: 'text/html'}});
    const now = got.headers.get('etag') || got.headers.get('last-modified');
    if (!got.ok || !/text\/html/.test(got.headers.get('content-type')) || now && now === stamp) return got.body?.cancel();
    stamp = now;
    html = await got.text();
  } catch { return; }
  let served;
  try { served = scan(new DOMParser().parseFromString(html, 'text/html').body); } catch { return; }
  const words = served.map(run => run.text), mine = [...known.values()];
  if (first && first.join('\n') !== words.join('\n')) newer = words.join('\n') !== first.map(t => mine.find(c => c.confirmed && c.before === t)?.after ?? t).join('\n');
  first ??= words;
  for (const c of open) {
    if (active || locate(c, served, mine).verdict !== 'new') continue;
    confirm(c);
  }
  if (served.length && newer) newer = served.some((run, i) => !runs.some(r => r.text === run.text || r.now && plain(r.now) === run.text));
  update();
}
const glow = new Set();                                          // just applied: their bar stays green for a moment

async function send() {
  finish();
  await jobs;
  if (waiting.size) return say(tr('Not sent: redline does not answer'));
  const placed = runs.flatMap(run => [run.edit, ...run.notes]).map(c => c?.id).filter(Boolean);
  const reply = await call('send', {placed});
  if (reply.invalid) return say(tr('The helper could not read this edit. Edit it again or export it.'), 6000);
  if (reply.offline || reply.refused) return say(tr('Saved on this device. Start the helper to send.'), 6000);
  absorb(reply);
  say(listening.length ? tr('Sent to {0}', listening.join(tr(' and '))) : tr('Sent. Your agent reads it at your next message'), 6000);
  look();
}

async function sendAgain(c) {
  closeCard();
  const reply = await call('again', {id:c.id});
  if (!reply.sent) return say(tr('Could not send this change. Check its state.'));
  absorb(reply);
  say(tr('{0} sent', reply.sent));
  if (queue) refreshQueue();
}

let path = location.pathname + location.search;
let idlePoll = 0;
async function beat(force = false) {
  if (document.hidden) return;
  if (extension && !globalThis.chrome?.runtime?.id) { stale = true; return update(); }
  if (path !== location.pathname + location.search) return init();
  if (!visible || !force && !known.size && !panel && !offline && Date.now() < idlePoll) return;
  idlePoll = Date.now() + 12000;
  const reply = await call(openedFrom === null ? 'hello' : 'poll');
  if (openedFrom === null && !reply.offline && !reply.refused) folder = openedFrom = reply.folder || '';   // the helper has just started
  else if (!openedFrom && reply.folder) openedFrom = null;      // the project was not known yet: say hello again, with the edits made since
  if (reply.changes) absorb(reply);
  if (queue) await refreshQueue();
  if ([...known.values()].some(c => c.state === 'sent' || c.state === 'applied' && !c.confirmed)) await look();
  update();
}

/* ------------------------------------------------------------ is this an article? */

const APPS = '.jp-Notebook,#notebook-container,[data-jp-theme-name],.monaco-editor,.cm-editor,.CodeMirror,[role="application"],[role="grid"]';

const controls = () => document.querySelectorAll('button,input,select,textarea,[role="button"],[role="tab"],[role="switch"]').length;

/** Dashboards, notebooks and editors: more to press than to read. */
function isApp() {
  return !!document.querySelector(APPS) || /^Index of |^Directory listing/.test(document.title)
    || controls() * 12 > runs.reduce((n, run) => n + run.text.split(/\s+/).length, 0);
}

function isArticle() {
  if (isApp()) return false;
  let prose = 0, all = 0, blocks = 0;
  for (const run of runs) {
    const n = run.text.split(/\s+/).length;
    if (run.parent.closest('table,nav,footer,[role="navigation"],menu,form')) { if (!run.parent.closest('table')) all += n; continue; }
    all += n;
    if (n >= 14 && /[.!?…:;]/.test(run.text)) { prose += n; blocks++; }
  }
  return blocks >= 2 && prose >= 60 && (prose >= 600 || prose >= .45 * all) && controls() * 12 <= prose;
}

/* ------------------------------------------------------------ interface */

const host = document.createElement('redline-ui');
const shadow = host.attachShadow({mode: 'closed'});
const CSS_UI = `
:host { all: initial !important; position: absolute !important; top: 0 !important; left: 0 !important; width: 0 !important; height: 0 !important;
  z-index: 2147483646 !important; color-scheme: light !important; color: var(--ink) !important; -webkit-font-smoothing: antialiased;
  font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif !important;
  --ink: #1d1e20; --soft: #5b5f66; --line: rgb(0 0 0 / .13); --hover: rgb(0 0 0 / .06); --blue: #245f9e; --on-blue: #fff; --green: #23713f;
  --red: #a83a2c; --amber: #8f5600; --paper: color-mix(in srgb, var(--page, #fff) 28%, #fff); --lift: 0 1px 2px rgb(0 0 0 / .07), 0 8px 24px -6px rgb(0 0 0 / .2); }
:host([data-tone="dark"]) { color-scheme: dark !important; --ink: #ededee; --soft: #aeb1b7; --line: rgb(255 255 255 / .17); --hover: rgb(255 255 255 / .09);
  --blue: #93bfec; --on-blue: #10243a; --green: #8bd3a4; --red: #f2a094; --amber: #e8b86d;
  --paper: color-mix(in srgb, var(--page, #111) 86%, #fff); --lift: 0 1px 2px rgb(0 0 0 / .4), 0 8px 28px -6px rgb(0 0 0 / .6); }
@media print { :host { display: none !important; } }
*, ::before, ::after { box-sizing: border-box; }
[hidden] { display: none !important; }
button, textarea, select { font: inherit; color: inherit; letter-spacing: inherit; }
button { border: 0; background: none; margin: 0; padding: 0; cursor: pointer; text-align: left; }
button:disabled { cursor: default; opacity: .5; }
:focus-visible { outline: 2px solid var(--blue); outline-offset: 2px; }
::selection { background: color-mix(in srgb, var(--blue) 28%, transparent); }

.glyph { flex: none; display: inline-block; width: 0; height: 13px; border-left: 2px solid currentColor; border-radius: 1px; color: var(--blue); }
[data-mark="saved"] > .glyph { border-left-style: dotted; border-radius: 0; height: 14px; }
[data-mark="applied"] > .glyph { color: var(--green); }
[data-mark="stuck"] > .glyph { color: var(--amber); }
[data-mark="undone"] > .glyph { color: var(--soft); opacity: .5; }

.marks { position: absolute; top: 0; left: 0; }
.bar { position: absolute; width: 18px; cursor: pointer; color: var(--blue); }
.bar::before, .bar::after { content: ""; position: absolute; top: 2px; bottom: 2px; left: 8px; }
.bar::before { border-left: 2px dotted currentColor; }
.bar::after { width: 2px; border-radius: 1px; background: currentColor; transform: scaleY(0); transform-origin: top; transition: transform .5s cubic-bezier(.16, 1, .3, 1), background-color .2s; }
.bar:not([data-mark="saved"])::after { transform: none; }
.bar[data-mark="applied"] { color: var(--green); }
.bar[data-mark="stuck"] { color: var(--amber); }
.bar[data-mark="undone"] { color: var(--soft); opacity: .5; }
.bar[data-mark="active"]::before, .bar[data-mark="ghost"]::before { display: none; }
.bar[data-mark="ghost"] { pointer-events: none; opacity: .38; }
.bar[data-mark="ghost"]::after { transition: none; }
.bar:hover::after, .bar[aria-expanded="true"]::after { box-shadow: 0 0 0 .75px currentColor; }

.sheet { position: fixed; background: var(--paper); border: 1px solid var(--line); border-radius: 10px; box-shadow: var(--lift); }
@media (prefers-reduced-motion: no-preference) { .sheet { animation: in .14s cubic-bezier(.16, 1, .3, 1); } @keyframes in { from { opacity: 0; transform: translateY(3px); } } }
.link { color: var(--blue); font-weight: 500; border-radius: 4px; white-space: nowrap; }
.link:hover { text-decoration: underline; text-underline-offset: 3px; }
.state { display: flex; gap: 8px; align-items: center; color: var(--soft); min-width: 0; }
.state.stuck { color: var(--amber); align-items: flex-start; }
.state.stuck > .glyph { margin-top: 3px; }
.state > span:last-child { overflow-wrap: anywhere; }
.feet { display: flex; flex-wrap: wrap; gap: 4px 14px; align-items: baseline; justify-content: space-between; }
.acts { display: flex; flex-wrap: wrap; gap: 4px 14px; }
s { color: var(--soft); text-decoration: line-through 1px var(--red); }
b { font-weight: 600; text-decoration: underline 1.5px var(--green); text-underline-offset: 3px; }
.text { overflow-wrap: anywhere; white-space: pre-line; }

.card { padding: 11px 13px 12px; max-height: min(420px, 70vh); overflow: auto; scrollbar-width: thin; scrollbar-color: var(--line) transparent; }
.card > * + * { margin-top: 9px; }
.card section + section { border-top: 1px solid var(--line); padding-top: 10px; }
.card section > * + * { margin-top: 8px; }
.panel header h2,.card .proof { font-family:Georgia,serif; }
.panel header h2 { font-size:18px; font-weight:normal; }
.panel .where { letter-spacing:.015em; }
.thread .proof,.thread .answer { font: 1.08em/1.5 Georgia,serif; white-space: pre-wrap; overflow-wrap:anywhere; }
.thread del { color:var(--red); text-decoration:line-through; }.thread del + ins { margin-left:.22em; }.thread ins { color:var(--green); text-underline-offset:.18em; }
.thread .acts { flex-wrap:wrap; align-items:center; gap:5px 12px; }.thread button { min-height:30px; }
.thread textarea { width:100%; min-height:4rem; border:1px solid var(--line); background:var(--paper); padding:7px; border-radius:4px; }
.thread p { margin:0; }.thread .main { padding:3px 12px; border-radius:14px; }
.card h3 { margin: 0; font-size: 12px; font-weight: 500; color: var(--soft); }
.card h3 + .text { margin-top: 2px; }

/* The intents beside a selection: plain words, the one under the pointer or the focus in ink. */
.offer { display: flex; flex-wrap: wrap; max-width: calc(100vw - 16px); padding: 3px 4px; }
.offer button { padding: 3px 7px; border-radius: 7px; color: var(--soft); font-weight: 500; white-space: nowrap; }
.offer button:hover, .offer button:focus-visible { color: var(--ink); }
.offer button:focus-visible { outline-offset: 0; }
.composer { width: 272px; padding: 11px 12px 12px; }
.composer q { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; color: var(--soft); margin-bottom: 8px; quotes: "“" "”"; }
textarea { display: block; width: 100%; resize: none; border: 1px solid var(--line); border-radius: 6px; padding: 6px 8px; background: color-mix(in srgb, var(--paper) 60%, var(--page, #fff)); caret-color: var(--blue); field-sizing: content; min-height: 52px; max-height: 180px; }
textarea:focus-visible { outline-offset: -1px; }
textarea::placeholder { color: var(--soft); opacity: 1; }
.ready { display: flex; flex-wrap: wrap; gap: 4px 12px; margin: 8px 0 10px; }
.ready button { color: var(--soft); border-radius: 4px; text-decoration: underline dotted 1px; text-underline-offset: 3px; }
.ready button:hover { color: var(--ink); }

.main { background: var(--blue); color: var(--on-blue); font-weight: 600; }
.main:hover { background: color-mix(in srgb, var(--blue) 88%, var(--ink)); }
.composer .main { padding: 4px 12px; border-radius: 14px; }

.pill { position: fixed; right: 16px; bottom: 16px; display: flex; align-items: center; gap: 2px; max-width: calc(100vw - 24px); padding: 3px; background: var(--paper); border: 1px solid var(--line); border-radius: 17px; box-shadow: var(--lift); font-variant-numeric: tabular-nums; transition: opacity .16s, transform .2s cubic-bezier(.16, 1, .3, 1); }
.pill.stack { flex-wrap: wrap; justify-content: flex-end; }
.pill.stack > :first-child:not(:last-child) { flex: 1 0 100%; padding-inline: 6px; }
.pill.stack > button:only-child { flex: none; }
.pill > * { min-height: 26px; padding: 0 11px; border-radius: 13px; display: flex; align-items: center; gap: 8px; white-space: nowrap; }
.pill > button { font-weight: 500; }
.pill > button[data-mark] { min-width: 0; white-space: normal; overflow-wrap: anywhere; }
.pill > button:not(.main):hover { background: var(--hover); }
.pill .hint { white-space: normal; color: var(--soft); line-height: 1.35; padding-block: 3px; }
.pill kbd { font: inherit; font-weight: 400; color: var(--soft); }
.pill .main kbd { color: inherit; opacity: .8; }
.pill .stuck { color: var(--amber); }
.pill[data-fold="true"] { opacity: 0; transform: translateX(14px); pointer-events: none; }
.tab { position: fixed; right: 0; bottom: 18px; width: 14px; height: 48px; display: flex; align-items: center; justify-content: flex-end; opacity: 0; pointer-events: none; transition: opacity .16s; }
.tab::after { content: ""; width: 4px; height: 34px; border-radius: 3px 0 0 3px; background: color-mix(in srgb, var(--ink) 45%, transparent); }
.tab[data-mark]::after { background: var(--blue); }
.tab[data-mark="stuck"]::after { background: var(--amber); }
.tab[data-mark="applied"]::after { background: var(--green); }
.tab[data-fold="true"] { opacity: 1; pointer-events: auto; }

.panel { right: 16px; bottom: 60px; width: 372px; max-width: calc(100vw - 16px); max-height: min(620px, calc(100vh - 84px)); display: flex; flex-direction: column; overflow: hidden; }
.panel header { display: flex; align-items: center; gap: 12px; padding: 11px 10px 10px 16px; border-bottom: 1px solid var(--line); }
.panel h2 { margin: 0; font-size: 14px; font-weight: 600; }
.panel header > :nth-child(2) { margin-right: auto; }
.panel header .view { font: 18px/1.45 Georgia, serif; color: var(--soft); border-radius: 4px; }
.panel header .view:hover { color: var(--ink); }
.switch { display: flex; align-items: center; gap: 8px; color: var(--soft); border-radius: 10px; }
.switch i { width: 26px; height: 16px; border-radius: 8px; background: color-mix(in srgb, var(--ink) 26%, transparent); transition: background-color .15s; }
.switch i::after { content: ""; display: block; width: 12px; height: 12px; margin: 2px; border-radius: 50%; background: var(--paper); transition: transform .15s cubic-bezier(.16, 1, .3, 1); }
.switch[aria-checked="true"] { color: var(--ink); }
.switch[aria-checked="true"] i { background: var(--blue); }
.switch[aria-checked="true"] i::after { transform: translateX(10px); }
.close { width: 26px; height: 26px; border-radius: 13px; display: grid; place-items: center; color: var(--soft); }
.close:hover { background: var(--hover); color: var(--ink); }
.list { overflow: auto; overscroll-behavior: contain; scrollbar-width: thin; scrollbar-color: var(--line) transparent; flex: 1; min-height: 0; }
.list h3 { margin: 0; padding: 14px 16px 2px; font-size: 13px; font-weight: 600; }
.row { padding: 10px 16px 11px; }
.row + .row { border-top: 1px solid var(--line); }
.go { display: block; width: 100%; border-radius: 4px; }
.go > span { display: block; }
.go > .where { color: var(--soft); font-size: 12px; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
.go:hover .where { color: var(--ink); }
.go .text { margin-top: 3px; }
.go .was { color: var(--soft); }
.row .feet { margin-top: 6px; }
.empty { padding: 18px 16px 20px; color: var(--soft); }
.panel footer { padding: 10px 16px 11px; border-top: 1px solid var(--line); color: var(--soft); display: flex; flex-direction: column; gap: 3px; }
.panel footer .link { align-self: flex-start; }
/* Note intents, the Notes view and run progress. Plain words: the chosen intent is ink and underlined. */
.intents { display: flex; flex-wrap: wrap; gap: 2px 13px; margin: 0 0 8px; }
.intents button { color: var(--soft); font-weight: 500; border-radius: 4px; }
.intents button:hover { color: var(--ink); }
.intents [aria-pressed="true"] { color: var(--ink); text-decoration: underline 1.5px; text-underline-offset: 4px; }
.state.run { display: block; }
.state.run strong { font-weight: 500; color: var(--amber); }
select { appearance: none; field-sizing: content; max-width: 100%; border: 0; border-radius: 4px; padding: 1px 15px 1px 0; background: transparent no-repeat; cursor: pointer; text-overflow: ellipsis;
  background-image: linear-gradient(45deg, transparent 50%, currentColor 50%), linear-gradient(135deg, currentColor 50%, transparent 50%);
  background-position: right 5px top 56%, right 1px top 56%; background-size: 4px 4px; }
select:hover { color: var(--ink); }
input[type="checkbox"] { margin: 0; accent-color: var(--blue); }
.filters { position: sticky; top: 0; z-index: 1; display: flex; flex-wrap: wrap; gap: 2px 16px; padding: 7px 16px; background: var(--paper); border-bottom: 1px solid var(--line); }
.filters select { color: var(--soft); }
.filters select:not(:has(option[value=""]:checked)), .filters select:hover { color: var(--ink); }
.queue .row { position: relative; padding-left: 40px; }
.queue .row > label { font-weight: 500; }
.queue .row > label > input { position: absolute; left: 16px; top: 13px; }
.queue .row > label > input:disabled { visibility: hidden; }
.queue .row > span.state { display: inline; }
.queue .go { margin-top: 3px; }
.queue .go .was { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.queue .answer { display: block; font: 14px/1.45 Georgia, serif; white-space: pre-line; overflow-wrap: anywhere; }
.queue .go .answer, .queue .row > :is(.run, .stuck, .text, .answer) { margin-top: 5px; }
.queue .row > .acts { margin-top: 6px; }
a.go { color: inherit; text-decoration: none; }
.queue footer { flex-flow: row wrap; align-items: center; gap: 6px 16px; }
.queue footer > * { flex: 1 0 100%; }
.queue footer > select, .queue footer > label { flex: 0 1 auto; color: var(--ink); }
.queue footer > select { font-weight: 500; }
.queue footer > label { display: flex; align-items: center; gap: 7px; cursor: pointer; }
.tally { color: var(--ink); font-weight: 500; }
.tally span + span::before { content: "·"; margin: 0 6px; font-weight: 400; color: var(--soft); }
.queue footer > textarea { min-height: 72px; max-height: 132px; font-size: 12px; color: var(--soft); }
.queue footer > .acts { align-items: center; margin-top: 2px; }
.queue footer .main { margin-left: auto; padding: 4px 12px; border-radius: 14px; }
.queue footer > .warn, .queue footer > [role="status"] { color: var(--ink); }
.queue footer > [role="status"]:empty { display: none; }

@media (max-width: 560px) {
  .pill { right: 10px; bottom: 10px; }
  .panel { right: 8px; left: 8px; width: auto; bottom: 54px; max-height: min(72vh, calc(100vh - 70px)); }
}
@media (prefers-reduced-motion: reduce) { * { transition: none !important; animation: none !important; } }
.quiet { position: fixed; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
`;
// In the page itself: only redline's own elements and the block being typed in.
const CSS_PAGE = (blue, green, red) => `
[data-redline-active] { outline: none !important; caret-color: ${blue} !important; cursor: text !important; -webkit-user-select: text !important; user-select: text !important; white-space: pre-wrap !important; }
[data-redline-active="line"] { white-space: pre !important; }
[data-redline-active]:empty::before { content: "\\200b"; }
html[data-redline-on] a { -webkit-user-drag: none; cursor: text; }
[data-redline-empty]::before { content: "Text removed"; font-style: italic; opacity: .5; }
redline-del { text-decoration: line-through 1.5px ${red}; opacity: .62; }
redline-del + redline-ins { margin-left: .22em; }
redline-ins { text-decoration: underline 2px ${green}; text-underline-offset: .2em; text-decoration-skip-ink: none; background: color-mix(in srgb, ${green} 11%, transparent); }
::highlight(redline-phrases) { text-decoration: underline dotted ${blue}; text-underline-offset:.2em; }
::highlight(redline-note) { text-decoration: underline 2px ${blue}; text-underline-offset: .22em; background-color: color-mix(in srgb, ${blue} 11%, transparent); }
@media print { redline-del { display: none; } redline-ins { all: unset; } }`;

const sheetOf = css => { const sheet = new CSSStyleSheet(); sheet.replaceSync(css); return sheet; };
shadow.adoptedStyleSheets = [sheetOf(CSS_UI)];
let pageSheet = null, tone = '';

function h(name, props = {}, ...children) {
  const el = document.createElement(name);
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (value === true) el.setAttribute(key, '');
    else if (value !== false && value != null) el.setAttribute(key, value);
  }
  el.append(...children.flat().filter(child => child != null && child !== false));
  return el;
}

const marks = h('div', {class: 'marks'}), cardBox = h('div'), offerBox = h('div'), noteBox = h('div'), panelBox = h('div');
const pill = h('div', {class: 'pill', role: 'region', 'aria-label': tr('Edit this page')});
const tab = h('button', {class: 'tab', 'aria-label': tr('Edit this page'), onclick: () => unfold(4000), onpointerenter: () => unfold(1500)});
const live = h('div', {class: 'quiet', 'aria-live': 'polite'});
shadow.append(marks, cardBox, offerBox, noteBox, panelBox, tab, pill, live);
// A script of the page cannot press these buttons: only the owner can.
for (const kind of ['click', 'keydown', 'input', 'change']) shadow.addEventListener(kind, e => { if (!e.isTrusted) e.stopImmediatePropagation(); }, true);
// Pressing a button must not take the caret away from the text.
pill.addEventListener('mousedown', e => e.preventDefault());
// A press on the rest of redline sends away the words beside a selection, as a press on the page does.
shadow.addEventListener('pointerdown', e => { if ((offer || inlineRun) && !e.composedPath().includes(offer?.el)) dismissOffer(); }, true);

/** Light or dark follows the page itself, not the system. */
function readTone() {
  const pen = readTone.pen ??= h('canvas', {width: 1, height: 1}).getContext('2d', {willReadFrequently: true});
  let color = null;
  for (let el = runs.find(run => run.tag === 'p')?.parent ?? document.body; el && !color; el = el.parentElement) {
    const value = getComputedStyle(el).backgroundColor;
    pen.clearRect(0, 0, 1, 1);
    pen.fillStyle = value;
    pen.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = pen.getImageData(0, 0, 1, 1).data;
    if (a > 200) color = [r, g, b];
  }
  const scheme = getComputedStyle(document.documentElement).colorScheme;
  color ??= /dark/.test(scheme) && (!/light/.test(scheme) || matchMedia('(prefers-color-scheme: dark)').matches) ? [18, 18, 18] : [255, 255, 255];
  const dark = (color[0] * .299 + color[1] * .587 + color[2] * .114) < 128;
  host.dataset.tone = dark ? 'dark' : 'light';
  host.style.setProperty('--page', `rgb(${color.join(' ')})`);
  if (!pageSheet || tone !== host.dataset.tone) {
    tone = host.dataset.tone;
    const colors = dark ? ['#93bfec', '#8bd3a4', '#f2a094'] : ['#245f9e', '#23713f', '#a83a2c'];
    (pageSheet ??= new CSSStyleSheet()).replaceSync(CSS_PAGE(...colors));
  }
  if (!document.adoptedStyleSheets.includes(pageSheet)) document.adoptedStyleSheets = [...document.adoptedStyleSheets, pageSheet];
}

/* -------- the owner's hand only
   A script of the page cannot press a button, but it can slide redline under the pointer or cover it. So a button that writes a
   file or sends something answers once it has stayed in plain view, at one place, for a moment, and until just now: a script can
   keep the browser too busy to say that a button has been covered, so while the owner is there it is asked again and again. */

const STEADY = 300, PRESS_AGAIN = tr('This button was covered or had just moved. Press it again.'), views = new Map();
const near = (a, b) => ['left', 'top', 'right', 'bottom'].every(side => Math.abs(a[side] - b[side]) < 2);

function watch(el) {
  const name = el.dataset.sure, last = views.get(name), box = el.getBoundingClientRect(), page = document.scrollingElement;
  last?.observer.disconnect();
  if (!box.width) return views.delete(name);
  // The same button drawn again at the same place has not moved.
  const {since, seen} = last && near(last.box, box) ? last : {since: 0, seen: 0}, view = {el, box, since, seen};
  const edges = [box.top, (page?.clientWidth ?? innerWidth) - box.right, (page?.clientHeight ?? innerHeight) - box.bottom, box.left];
  view.observer = new IntersectionObserver(entries => {
    const {isVisible = true, intersectionRatio, time} = entries.at(-1);
    view.seen = time;
    view.since = isVisible && intersectionRatio > .9 ? view.since || time : 0;
    if (!el.isConnected) { view.observer.disconnect(); if (views.get(name) === view) views.delete(name); }
    else if (!near(el.getBoundingClientRect(), box)) watch(el);
    attend();
  }, {rootMargin: edges.map(n => `${-Math.floor(n)}px`).join(' '), threshold: [0, .25, .5, .75, .9, 1], trackVisibility: true, delay: 100});
  view.observer.observe(el);
  views.set(name, view);
}
new MutationObserver(() => {
  for (const el of shadow.querySelectorAll('[data-sure]')) if (views.get(el.dataset.sure)?.el !== el) watch(el);
  attend();
}).observe(shadow, {childList: true, subtree: true});

let attending = 0, handAt = 0;                                  // when the owner last moved, pressed or scrolled
function attend() {
  if (attending || document.hidden) return;
  const inSight = [...views.values()].filter(view => view.since && view.el.isConnected);
  if (!inSight.length || performance.now() - handAt > 60000 && !shadow.querySelector('[data-sure]:is(:hover, :focus)')) return;
  attending = setTimeout(() => { attending = 0; attend(); }, 100);
  for (const {observer, el} of inSight) { observer.unobserve(el); observer.observe(el); }
}
for (const kind of ['pointermove', 'pointerdown', 'keydown', 'wheel', 'scroll'])
  addEventListener(kind, event => { if (event.isTrusted) { handAt = performance.now(); attend(); } }, {capture: true, passive: true});

/** Has this button been in plain view until now? If not, redline says why nothing happened. */
function inView(name, event) {
  const view = views.get(name), now = event.timeStamp;
  if (view?.since && view.el.isConnected && now - view.since >= STEADY && now - view.seen <= STEADY && near(view.box, view.el.getBoundingClientRect())) return true;
  say(PRESS_AGAIN, 5000);
}

/** A button that writes or sends. name: what it does, and to what. No two on screen have the same. */
const sure = (name, text, act, props = {}) => button(text, event => { if (event.isTrusted && inView(name, event)) act(event); }, {...props, 'data-sure': name});

/** A field that only the owner's keys can fill, where the owner left the caret. */
function ownField(field, changed = () => {}) {
  let good = field.value, due = null;
  const seen = new Set([good]), caret = new Caret(field, () => [field.selectionStart, field.selectionEnd]);
  const accept = value => { good = value; seen.add(value); if (seen.size > 400) seen.delete(seen.values().next().value); caret.put(); };
  const restore = ([start, end] = caret.now()) => { field.value = good; field.setSelectionRange(start, end); caret.put(); };
  /** A script was in the way: write what the key adds by hand. The other keys do nothing this time. */
  const write = ({kind, start, end, data}) => {
    restore([start, end]);
    if (!data || !/^insert(Text|LineBreak|Paragraph|FromPaste)$/.test(kind)) return;
    field.value = good.slice(0, start) + data + good.slice(end);
    field.setSelectionRange(start + data.length, start + data.length);
    accept(field.value);
    changed(good);
  };
  natively(field, ['beforeinput'], (event, native) => {
    due = null;
    if (!event.isTrusted || !native) return event.preventDefault();
    const kind = event.inputType, composed = event.isComposing || /Composition/.test(kind), at = caret.now();
    const moved = field.value !== good || pressing && !composed && !caret.kept(event.data);
    const [start, end] = moved ? at : caret.read(), room = field.maxLength < 0 ? Infinity : field.maxLength - good.length + end - start;
    const data = (event.data ?? event.dataTransfer?.getData('text/plain') ?? (/Break|Paragraph/.test(kind) ? '\n' : '')).replace(/\r\n?/g, '\n');
    const input = {kind, composed, start, end, data: data.slice(0, room), was: units(good)};
    if (moved) { event.preventDefault(); return write(input); }
    due = input;
    setTimeout(() => { if (due === input) due = null; });
  });
  natively(field, ['input'], (event, native) => {
    if (!event.isTrusted || !native) return restore();
    const value = field.value, input = due;
    due = null;
    if (!input) return restore();
    if (!input.composed && !(input.kind.startsWith('history') ? seen.has(value) : announced(input, units(value)) >= 0)) return write(input);
    accept(value);
    changed(value);
  });
  return {get value() { return good; }, set value(value) { field.value = value; accept(field.value); }};
}
const units = text => text.split('').map(letter => [letter, []]);

/* -------- words for each state */

// Managed runs. The article displays progress but never receives the desk key.
function runLine(c) {
  const r = c.run;
  if (!r) return '';
  if (direct(c)) return r.change_state === 'conflict' ? tr('conflict') : c.state === 'undone' ? tr('Undone') : tr('Applied');
  const provider = r.provider === 'claude' ? 'Claude Code' : 'Codex';
  if (c.intent === 'change' && r.change_state) {
    if (r.change_state === 'undone') return tr('Undone');
    return [c.state === 'applied' ? tr('Changed by {0}', provider) : provider + ' · ' + tr(r.state),
      r.change_state !== 'applied' && tr(r.change_state)].filter(Boolean).join(' · ');
  }
  return [provider, tr(r.state), r.error && tr(r.error)].filter(Boolean).join(' · ');
}

// History opens in the authenticated desk. Article code never sees a patch or an owner key.
function viewDiff(c) {
  return button(tr('View diff'), async () => {
    if (proxied || !(await call('open-diff', {id:c.run.id})).ok)
      say(tr('Run redline review and open History.'));
  }, {class:'link'});
}

function runStatus(c) {
  const line = h('div', {class:'state run'}, runLine(c));
  if (c.run.warning) line.append(' · ', h('strong', {role:'alert'}, tr('Check unexpected files')));
  if (c.run.change_state) line.append(' · ', viewDiff(c));
  return line;
}

async function openDesk(view) {
  if (proxied) {
    view.notice = tr('Run redline review in a terminal. Open Notes and select these IDs again.');
  } else {
    const result = await call('open-queue', {...selectedNotes(view), agent_id:view.profile, merge:view.merge});
    view.notice = result.ok ? tr('Confirm in the Writing desk.') : tr('Open the Writing desk with redline review.');
  }
  if (view === queue) drawQueueFooter(view);
}

function cancelRun(c) {
  return button(tr('Cancel'), async () => {
    const result = await call('cancel-run', {id:c.id, run_id:c.run.id});
    if (!result.ok) say(tr('Cancel in Notes in the Writing desk.'));
    await beat(true);
  }, {class:'link'});
}

function markOf(c) {
  if (c.state === 'assigned') return 'sent';
  if (c.proposal?.state === 'pending') return 'stuck';
  if (c.trouble || c.state === 'skipped') return 'stuck';
  return ['answered','applied'].includes(c.state) ? 'applied' : ['sent','undone'].includes(c.state) ? c.state : 'saved';
}

function stateOf(c, run) {
  if (direct(c)) return runLine(c);
  if (c.run?.change_state && c.intent === 'change') return runLine(c);
  if (c.run && ['assigned','saved'].includes(c.state)) return runLine(c);
  if (c.trouble === 'check') return tr('Check this passage');
  if (c.proposal?.state === 'pending') return tr('Wording to review');
  if (c.problem) return tr('The helper could not read this edit. Edit it again or export it.');
  if (c.device) return tr('Saved on this device');
  const who = c.seen || tr('the agent');
  if (run && waiting.has(run)) return tr('Not saved yet: redline does not answer');
  if (run?.unsaved) return tr('Saving…');
  if (c.trouble === 'clash' && c.state !== 'applied') return tr('The page changed here after your edit');
  if (c.trouble === 'gone' && c.state !== 'applied') return c.state === 'skipped' ? tr('Not applied: {0}', c.why) : tr('This text is no longer on the page');
  if (c.state === 'skipped') return tr('Not applied: {0}', c.why);
  if (c.state === 'answered') return tr('Answered by {0}', who);
  if (c.state === 'applied') return c.kind === 'note' ? tr('Done by {0}', who) : !c.confirmed ? tr('Applied by {0}, not on the page yet', who)
    : c.by && c.by !== 'page' && c.seen ? tr('Applied by {0}', who) : tr('Applied, the page has it');
  if (c.state === 'sent') return c.seen ? tr('Sent, {0} has read it', who) : tr('Sent, not read yet');
  return c.withheld ? tr(c.withheld.reason) : tr('Saved here, not sent');
}

const stateLine = (c, run) => h('span', {class: 'state' + (markOf(c) === 'stuck' ? ' stuck' : ''), 'data-mark': markOf(c)}, h('span', {class: 'glyph'}), h('span', {}, stateOf(c, run)));

function summary() {
  const all = [...known.values()].filter(c => !(c.state === 'applied' && c.confirmed && !fresh.has(c.id)));
  const count = test => all.filter(test).length;
  const unsent = count(c => c.state === 'saved' && c.intent !== 'highlight')
    + away.reduce((n, page) => n + page.saved - (page.highlights || 0), 0)
    + runs.filter(run => run.unsaved && !run.edit?.id && run.now).length;
  const stuck = count(c => c.state === 'skipped' || c.trouble && c.state !== 'applied'), sent = all.filter(c => c.state === 'sent'), read = sent.filter(c => c.seen);
  const done = count(c => c.state === 'applied');
  if (stale) return {text: tr('Reload the page to keep editing'), mark: 'stuck', unsent: 0, reload: true};
  if (locked) return {text: tr('Open this page again with redline open'), mark: 'stuck', unsent: 0};
  if (waiting.size) return {text: tr('Could not save this edit on the device.'), mark: 'stuck', unsent: 0};
  if (runs.some(run => run.unsaved)) return {text: tr('Saving…'), mark: 'saved', unsent};
  if (newer && !unsent) return {text: tr('The page has a new version'), mark: 'sent', unsent, reload: true};
  if (all.some(c => c.device)) return {text: tr('Saved on this device'), mark:'saved', unsent};
  const assigned = all.find(c => c.state === 'assigned');
  if (assigned) return {text:runLine(assigned), mark:'sent', unsent};
  if (unsent) return {text: tr('{0} saved here', unsent), mark: 'saved', unsent};
  if (all.some(c => c.proposal?.state === 'pending')) return {text:tr('Wording to review'), mark:'stuck', unsent};
  if (stuck) return {text: tr('{0} not applied', stuck), mark: 'stuck', unsent};
  if (read.length) return {text: tr('{0} has {1}', read[0].seen, read.length), mark: 'sent', unsent};
  if (sent.length) return {text: tr('{0} sent', sent.length), mark: 'sent', unsent};
  const highlights = count(c => c.state === 'saved' && c.intent === 'highlight');
  if (highlights) return {text: tr('{0} saved here', highlights), mark: 'saved', unsent};
  const answered = count(c => c.state === 'answered');
  if (answered) return {text: tr('{0} answered', answered), mark: 'applied', unsent};
  if (done) return {text: tr('{0} applied', done), mark: 'applied', unsent};
  return {text: '', mark: '', unsent};
}
const fresh = new Set();                                        // applied since this page was opened

function announceSave() {
  live.textContent = summary().text || tr('Saved here');
}

function say(text, time = 2600) {
  message = text;
  live.textContent = text;
  clearTimeout(messageTimer);
  messageTimer = setTimeout(() => { message = ''; update(); }, time);
  update();
}

/* -------- drawing */

let frame = 0;
function update() {
  if (!visible || frame) return;
  frame = requestAnimationFrame(() => { frame = 0; draw(); });
}

function draw() {
  for (const c of known.values()) if (c.state !== 'applied') fresh.add(c.id);
  drawNotes();
  drawPill();
  drawBars();
  drawPhrases();
  drawPanel();
  drawOffer();
  fit();
  fold();
}

const button = (text, act, props = {}) => h('button', {type: 'button', onclick: act, ...props}, text);

function drawPill() {
  const now = summary(), parts = [];
  if (active?.dirty) {
    parts.push(button([tr('Cancel'), h('kbd', {}, 'esc')], () => finish({cancel: true})), button([tr('Save'), h('kbd', {}, '⌘S')], () => finish(), {class: 'main'}));
  } else {
    if (picking) parts.push(h('span', {class:'hint'}, tr('Choose a passage')));
    else if (message) parts.push(h('span', {class: 'hint'}, message));
    else if (now.reload) parts.push(button([h('span', {class: 'glyph'}), now.text], () => location.reload(), {'data-mark': now.mark, title: tr('Reload the page')}));
    else if (now.text) parts.push(button([h('span', {class: 'glyph'}), now.text], () => togglePanel(), {'data-mark': now.mark, class: now.mark === 'stuck' ? 'stuck' : '', 'aria-expanded': String(panel), title: tr('See all changes')}));
    else if (on && (firstTime || !known.size)) parts.push(h('span', {class:'hint', title:tr('Click any text to change it, or select words to leave a note')}, tr('Choose a passage')));
    if (on && !now.text && known.size) parts.push(button(tr('Changes'), () => togglePanel(), {'aria-expanded':String(panel)}));
    const ready = savedEdits().some(exact);
    if (ready) parts.push(sure('apply-page', tr('Apply'), applyPage, {class: 'main', title: tr('Apply exact edits on this page')}));
    if (now.unsent && !waiting.size && (!message || message === PRESS_AGAIN)) parts.push(sure('send', tr('Send'), send, {class: ready ? '' : 'main', title: tr('Tell the agent that these changes are ready')}));
    const toggle = button(on ? tr('Done') : tr('Edit'), () => edit(!on), {title: on ? tr('Stop editing') : tr('Edit the text of this page (Ctrl+Shift+E)'), 'aria-pressed': String(on)});
    const note = noteButton();
    parts.push(...(on ? [note, toggle] : [toggle, note]));
  }
  const key = parts.map(el => el.className + el.textContent + (el.dataset.mark ?? '') + el.getAttribute('aria-expanded')).join('|');
  if (pill.dataset.key === key) return;
  const had = shadow.activeElement && pill.contains(shadow.activeElement);
  pill.dataset.key = key;
  pill.replaceChildren(...parts);
  if (had) pill.lastElementChild.focus();
  if (now.mark) tab.dataset.mark = now.mark; else delete tab.dataset.mark;
}

/** The margin beside a block: outside of its list, table or figure, so that bars line up with the column of text. */
function boxOf(run) {
  const range = document.createRange(), there = connected(run);
  if (there) { range.setStartBefore(run.shown[0]); range.setEndAfter(run.shown.at(-1)); }
  let box = (there ? range : run.parent).getBoundingClientRect();
  if (!box.height && run.parent.matches('[data-redline-empty]') || !run.part) box = run.parent.getBoundingClientRect();
  let edge = run.parent;
  for (let up = edge.parentElement; up && up !== document.body && up.matches('li,ul,ol,dl,dd,dt,table,thead,tbody,tfoot,tr,td,th,blockquote'); up = up.parentElement) edge = up;
  const scroller = edge.parentElement;
  const left = edge.matches('table') && scroller?.scrollWidth > scroller?.clientWidth ? scroller.getBoundingClientRect().left : edge.getBoundingClientRect().left;
  return {top: box.top, bottom: box.bottom, height: box.height, width: box.width, left: Math.max(left, 0), right: box.right};
}

const bars = new Map();
let hovered = null;

function drawBars() {
  const wanted = new Map(), origin = marks.getBoundingClientRect();
  for (const run of runs) {
    const list = [run.edit, ...run.notes].filter(Boolean).map(markOf);
    if (run.unsaved && run.now && !run.edit?.id) list.push('saved');
    if (active?.run === run) wanted.set(run, 'active');
    else if (list.length) wanted.set(run, ['stuck', 'saved', 'sent', 'applied', 'undone'].find(m => list.includes(m)));
    else if (glow.has(run)) wanted.set(run, 'applied');
    else if ((on || picking) && hovered === run) wanted.set(run, 'ghost');
  }
  for (const [run, bar] of bars) if (!wanted.has(run)) { bar.remove(); bars.delete(run); }
  for (const [run, mark] of wanted) {
    let bar = bars.get(run);
    if (!bar) {
      bar = h('button', {type: 'button', class: 'bar', onclick: () => openCard(run, true), onpointerenter: e => e.pointerType !== 'touch' && openCard(run, false, e.clientY), onpointerleave: () => leaveCard()});
      bars.set(run, bar);
      marks.append(bar);
    }
    if (bar.dataset.mark !== mark) {
      bar.dataset.mark = mark;
      const about = run.edit ?? run.notes[0];
      bar.setAttribute('aria-label', about ? `${about.kind === 'note' ? tr('Note') : tr('Changed text')}: ${stateOf(about, run)}` : tr('Text'));
      bar.tabIndex = mark === 'ghost' || mark === 'active' ? -1 : 0;
    }
    const box = connected(run) ? boxOf(run) : {height: 0};
    bar.hidden = !box.height || !box.width;
    if (bar.hidden) continue;
    const x = Math.max(box.left - 22, box.left > 14 ? Math.min(box.left - 18, 0) : -7);
    Object.assign(bar.style, {left: `${x - origin.left}px`, top: `${box.top - origin.top}px`, height: `${box.height}px`});
  }
}

function drawNotes() {
  if (!window.Highlight || !CSS.highlights) return;
  const ranges = [];
  for (const run of runs) {
    if (!run.notes.length && draft?.run !== run || active?.run === run || !connected(run)) continue;
    const {text, spots} = flatten(run);
    for (const note of run.notes) {
      const at = noteOffset(text, note);
      const range = domRange(spots, at, at + quoted(note).length);
      note.trouble = range || closed(note) ? '' : 'check';
      if (range) ranges.push(range);
    }
    // Words being noted keep their mark while the composer has the focus, and the page selection is gone.
    const words = draft?.run === run && text.startsWith(draft.anchor.quote, draft.anchor.at) && domRange(spots, draft.anchor.at, draft.anchor.at + draft.anchor.quote.length);
    if (words) ranges.push(words);
  }
  if (ranges.length) CSS.highlights.set('redline-note', new Highlight(...ranges)); else CSS.highlights.delete('redline-note');
}

let phraseKey = '';
function drawPhrases() {
  if (!window.Highlight || !CSS.highlights) return;
  if (!phrasePrefs.enabled && !phraseKey) return;
  const key = JSON.stringify([on, phrasePrefs, runs.length, active?.run.index, ...runs.map(r => r.now ? plain(r.now) : r.text)]);
  if (phraseKey === key) return;
  phraseKey = phrasePrefs.enabled ? key : '';
  CSS.highlights.delete('redline-phrases');
  if (!on || !phrasePrefs.enabled || !phrasePrefs.phrases.length) return;
  const ranges = [];
  for (const run of runs) {
    if (!connected(run) || run === active?.run) continue;
    const flat = flatten(run), text = flat.text.toLowerCase();
    for (const phrase of phrasePrefs.phrases) {
      const term = phrase.toLowerCase();
      if (!term) continue;
      for (let at = text.indexOf(term); at >= 0; at = text.indexOf(term, at + term.length)) {
        const range = domRange(flat.spots, at, at + term.length);
        if (range) ranges.push(range);
      }
    }
  }
  if (ranges.length) CSS.highlights.set('redline-phrases', new Highlight(...ranges));
}

/* -------- the original, in the margin */

let card = null, cardTimer;

/** Only the changed words with a little around them, as two lines: before and after. */
function aroundChanges(from, to, reach = 12) {
  if (Math.max(plain(from).length, plain(to).length) < 130) reach = 1e4;
  const a = pieces(from), b = pieces(to), list = readable(a, b), was = [], now = [];
  const part = (out, all, i, j, name) => {
    const [, lead, words, tail] = all.slice(i, j).map(p => p.s).join('').match(/^(\s*)([^]*?)(\s*)$/);
    if (lead + words + tail) out.push(lead, ...(words ? [name ? h(name, {}, words) : words] : []), tail);
  };
  let endA = 0, endB = 0;
  for (const [a0, a1, b0, b1] of list) {
    const gap = a0 - endA > 2 * reach * (endA ? 1 : .5);
    if (gap) {
      if (endA) { part(was, a, endA, endA + reach); part(now, b, endB, endB + reach); }
      was.push('… '); now.push('… ');
      part(was, a, a0 - reach, a0); part(now, b, b0 - reach, b0);
    } else { part(was, a, endA, a0); part(now, b, endB, b0); }
    part(was, a, a0, a1, 's'); part(now, b, b0, b1, 'b');
    endA = a1; endB = b1;
  }
  const more = a.length - endA > reach + 2;
  part(was, a, endA, more ? endA + reach : a.length); part(now, b, endB, more ? endB + reach : b.length);
  if (more) { was.push(' …'); now.push(' …'); }
  return {was, now};
}

/** The two sides of a conflict: the page as it is, and the same with the owner's words. Every word that changes is marked. */
function settled(c, run) {
  const {segs} = rebase(c.before_segs, c.after_segs, run.segs), to = segs ?? c.after_segs, {was, now} = aroundChanges(run.segs, to);
  return {segs, was, now: plain(to) ? now : [tr('Text removed')]};
}

function threadVersion(run) {
  return JSON.stringify([run.edit, ...run.notes].filter(Boolean).map(c => [c.id, c.updated, c.state, c.apply, c.withheld, c.device, c.intent, c.note, c.reply, c.proposal, c.run, c.why]));
}
function proposedSegments(original, text) {
  const was = pieces(original), next = pieces([[text, []]]), result = [];
  let at = 0;
  for (const [a,b,x,y] of hunks(was, next)) {
    result.push(...was.slice(at,a));
    const path = was[a]?.path || was[a-1]?.path || [];
    result.push(...next.slice(x,y).map(p => ({...p, path})));
    at = b;
  }
  result.push(...was.slice(at));
  return result.map(p => p.atom ? [p.s,p.path,1] : [p.s,p.path]);
}
// What the owner types into a suggestion, by change. Kept until it is sent: a scroll, a click or a reload may close the card.
const wordings = new Map();
const rewording = () => cardBox.querySelector('textarea:not([hidden])');

function thread(c, run) {
  const section = h('section', {class:'thread'});
  if (c.note) section.append(h('h3', {}, tr('Your note')), h('p', {}, c.note));
  if (c.run) section.append(runStatus(c));
  if (c.reply) section.append(h('h3', {}, tr('Agent reply')), h('p', {class:'answer'}, c.reply));
  const prop = c.proposal;
  if (!prop) return section;
  section.append(h('h3', {}, tr('Suggested wording')));
  const from = c.agent_started ? run.segs : (c.kind === 'edit' && c.state === 'applied' ? c.after_segs : c.before_segs) || [[c.before, []]];
  const segs = proposedSegments(from, prop.text);
  const proof = h('p', {class:'proof'});
  for (const [txt,,,mark] of compared(from, segs)) proof.append(mark ? h(mark === '-' ? 'del' : 'ins', {}, txt) : txt);
  section.append(proof);
  if (prop.state !== 'pending') {
    section.append(h('p', {class:'state'}, prop.state === 'refuse' ? tr('Declined') : tr('Accepted and sent')));
    return section;
  }
  const actions = h('div', {class:'acts'}), field = h('textarea', {hidden:true, rows:3, maxlength:20000, 'aria-label':tr('Edit suggested wording')});
  const id = String(c.id);
  field.value = wordings.get(id)?.text ?? prop.text;
  const own = ownField(field, text => { wordings.set(id, {text, open:true}); call('wording', {id:c.id, text}); });
  let deciding = false;
  const decide = async choice => {
    if (deciding) return;
    if (choice === 'edit' && field.hidden) { swap(true); field.focus(); return; }
    if (choice === 'edit' && !own.value.trim()) return field.focus();
    deciding = true;
    const value = choice === 'edit' ? own.value : prop.text;
    const result = await call('decision', {...(c.agent_started ? common(run) : {}), id:c.id, version:prop.version, choice, text:value, segs:proposedSegments(from,value)});
    deciding = false;
    if (!result.changes) return say(tr('Could not send this decision. Reopen the suggestion and try again.'));
    wordings.delete(id); call('wording', {id:c.id});
    closeCard(); absorb(result); say(choice === 'refuse' ? tr('Declined') : tr('Accepted and sent'));
  };
  const review = [sure('accept-' + id, tr('Accept'), () => decide('accept'), {class:'main', 'aria-keyshortcuts':'A'}),
    button(tr('Edit wording'), () => decide('edit'), {'aria-keyshortcuts':'E'}),
    button(tr('Decline'), () => decide('refuse'), {'aria-keyshortcuts':'R'})];
  const mine = [sure('reword-' + id, tr('Send my wording'), () => decide('edit'), {class:'main', 'aria-keyshortcuts':'Enter'}),
    button(tr('Cancel'), () => { swap(false); review[1].focus(); }, {'aria-keyshortcuts':'Escape'})];
  const hint = h('small', {class:'state'});
  // While the owner rewords, the buttons act on the owner's words. Cancel puts them aside: Edit wording brings them back.
  const swap = open => {
    field.hidden = !open; proof.hidden = open;
    actions.replaceChildren(...open ? mine : review);
    hint.textContent = open ? tr('Enter sends · Esc cancels') : tr('A accepts · E edits · R declines');
    if (open && card) card.stay = true;
    if (!open && wordings.has(id)) { wordings.get(id).open = false; call('wording', {id:c.id}); }
  };
  section.addEventListener('keydown', e => {
    if (!e.isTrusted || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
    const key = e.key.toLowerCase();
    if (key === 'escape' && !field.hidden) { e.preventDefault(); e.stopPropagation(); swap(false); review[1].focus(); return; }
    const choice = e.target === field ? (key === 'enter' && !e.shiftKey ? 'edit' : null)
      : field.hidden ? ({a:'accept', e:'edit', r:'refuse'})[key] : null;
    if (!choice) return;
    e.preventDefault(); e.stopPropagation();
    if (choice !== 'accept' || inView('accept-' + id, e)) decide(choice);
  });
  section.append(field, actions, hint);
  swap(!!wordings.get(id)?.open);
  return section;
}

const savedEdits = () => [...known.values()].filter(c => c.kind === 'edit' && c.state === 'saved');
const exact = c => extension && c?.apply?.proof && c.apply.updated === c.updated && !c.device &&
  ['saved','sent'].includes(c.state) && c.trouble !== 'clash' && !runs.some(r => r.edit === c && r.unsaved);

async function writeSource(op, fields) {
  dismissOffer();
  const answer = writing = call(op, fields), result = await answer;
  if (writing === answer) writing = null;
  if (!result.changes) {
    say(tr(result.refused || 'Check History before trying again.'), 6000);
    await beat(true);
    return;
  }
  absorb(result);
  update();
  return result;
}

async function applyPage(event) {
  if (active?.dirty) return;
  const saved = savedEdits(), edits = saved.filter(exact).map(c => ({id:c.id, proof:c.apply.proof}));
  if (!edits.length) return;
  finish();
  const control = event.currentTarget;
  control.disabled = true;
  const result = await writeSource('apply-page', {edits});
  control.disabled = false;
  if (result) say(tr('Applied {0} and skipped {1} on this page.', result.applied, saved.length - result.applied));
}

async function applyBlock(run) {
  if (active?.run === run) finish();
  await jobs;
  let c = run.edit;
  const {id, after: wording} = c ?? {};
  // Device receipts precede delivery. Wait for this save, never queue a write for later.
  if (c?.device) {
    absorb(await call('poll', {flush:true}));
    // A wording that an agent has had is continued by a new change.
    c = [...known.values()].find(next => next.replaces === id && next.after === wording) ?? c;
  }
  const place = runs.find(r => r.edit === c);                   // the page can have been drawn again meanwhile
  if (!c || !place || known.get(c.id) !== c || c.after !== wording || !exact(c)) {
    if (c?.withheld?.places) openCard(place ?? run, true);      // the choice of the place is beside the words
    return say(tr(c?.withheld?.reason || 'No exact edits to apply.'), 5000);
  }
  return writeSource('apply', {id:c.id, proof:c.apply.proof});
}

function sourceActions(c, run, place = '') {
  if (!extension || c.kind !== 'edit' || !c.id || c.device || run?.unsaved) return [];
  const {id, updated} = c;
  const action = (label, op, fields) => sure(place + op + '-' + id, tr(label), async event => {
    const control = event.currentTarget;
    if (run?.unsaved || c.updated !== updated) return;
    if (active?.run === run && active?.dirty) return;
    if (active?.run === run) finish();
    control.disabled = true;
    await writeSource(op, {id, ...fields});
    control.disabled = false;
  }, {class:'link'});
  if (direct(c)) {
    const fields = {run_id:c.run.id};
    if (c.run.change_state === 'conflict') return [];
    if (c.state === 'applied') return [action('Undo', 'undo-run', fields)];
    if (c.state === 'undone') return [action('Redo', 'redo-run', fields)];
  }
  if (exact(c)) return [action('Apply', 'apply', {proof:c.apply.proof})];
  // File names stay out of the page: the Writing desk shows them, and writes at the chosen one.
  return c.withheld?.places ? [button(tr(c.withheld.places > 1 ? 'Choose the place' : 'See the place'), async event => {
    if (event.isTrusted && !(await call('open-edits', {id})).ok) say(tr('Open the Writing desk with redline review.'), 6000);
  }, {class:'link'})] : [];
}

function openCard(run, stay = false, y = null) {
  clearTimeout(cardTimer);
  if (active?.run === run) return;
  if (card?.run === run) { card.stay ||= stay; return; }
  if (!stay && rewording()) return;
  cardTimer = setTimeout(() => {
    const list = [run.edit ?? (run.now && {kind: 'edit', state: 'saved', after_segs: run.now}), ...run.notes].filter(Boolean);
    if (!list.length || active?.run === run || !connected(run)) return;      // or the page has just been drawn again
    closeCard();
    card = {run, stay, y, version: threadVersion(run)};
    bars.get(run)?.setAttribute('aria-expanded', 'true');
    const sections = list.map(c => {
      if (c.kind === 'note' && (c.reply || c.proposal)) return thread(c, run);
      if (c.state === 'assigned') return h('section', {}, h('p', {}, c.note || intents[c.intent]),
        h('div', {class:'feet'}, stateLine(c, run), cancelRun(c)));
      if (c.kind === 'note') return h('section', {}, h('h3', {}, intents[c.intent || 'question']), h('div', {class: 'text'}, c.note), h('div', {class: 'feet'}, stateLine(c, run), h('span', {class: 'acts'},
        button(tr('Edit note'), () => { const box = boxOf(run); closeCard(); compose({run, box, old: c}); }, {class: 'link'}), button(tr('Delete'), () => { closeCard(); remove(run, c); }, {class: 'link'}))));
      const clash = c.trouble === 'clash' && settled(c, run), body = h('div', {class: 'text'});
      if (clash) body.append(...clash.was);
      else body.append(...compared(c.before_segs ?? run.segs, c.after_segs ?? run.segs).filter(seg => seg[3] !== '+').map(seg => seg[3] ? h('s', {}, seg[0]) : seg[0]));
      return h('section', {}, h('h3', {}, clash ? tr('On the page now') : tr('Original')), body,
        c.id && h('h3', {}, tr('Your wording')),
        c.id && h('div', {class:'text'}, clash ? clash.now : c.after || tr('Text removed')),
        (c.reply || c.proposal) && thread(c, run),
        h('div', {class: 'feet'}, stateLine(c, run), h('span', {class: 'acts'},
        direct(c) && c.run.change_state === 'conflict' && viewDiff(c),
        ...sourceActions(c, run),
        c.state === 'skipped' && sure('again-' + c.id, tr('Send again'), () => sendAgain(c), {class: 'link'}),
        clash?.segs && sure('mine-' + c.id, tr('Use mine'), () => { closeCard(); reword(run, clash.segs); }, {class: 'link'}),
        clash ? button(tr('Keep page wording'), () => { closeCard(); run.edit = null; known.delete(c.id); call('drop', {id: c.id}); update(); }, {class: 'link'})
          : !direct(c) ? button(tr('Restore'), () => { closeCard(); reword(run, run.segs); }, {class: 'link'}) : null)));
    });
    const box = h('div', {class: 'sheet card', role: 'dialog', 'aria-label': tr('Original text'), onpointerenter: () => clearTimeout(cardTimer), onpointerleave: () => leaveCard()}, sections);
    cardBox.replaceChildren(box);
    placeCard(box, run, y);
    if (stay) (rewording() ?? box.querySelector('button'))?.focus();
  }, stay ? 0 : 130);
}

function placeCard(box, run, y) {
  const at = boxOf(run), wide = innerWidth, gutter = at.left - 34;
  Object.assign(box.style, {left:'', right:'', maxHeight:''});
  if (gutter >= 220) {                                          // beside the text, like a note in the margin
    box.style.width = `${Math.min(330, gutter)}px`;
    box.style.maxHeight = 'min(680px, calc(100vh - 40px))';
    box.style.right = `${wide - at.left + 20}px`;
    const top = y === null ? at.top : Math.min(Math.max(at.top, y - 40), at.bottom - 30);
    box.style.top = `${Math.max(10, Math.min(top - 6, innerHeight - box.offsetHeight - 10))}px`;
    return;
  }
  const width = Math.min(440, wide - 20);
  box.style.width = `${width}px`;
  box.style.left = `${Math.max(10, Math.min(at.left, wide - width - 10))}px`;
  const tall = box.offsetHeight, below = at.bottom + 8;
  const top = below + tall < innerHeight - 8 ? below : at.top - tall - 8 > 8 ? at.top - tall - 8 : innerHeight - tall - 60;
  box.style.top = `${Math.max(10, Math.min(top, innerHeight - tall - 10))}px`;
}

/** The page moved under an open card: it closes, unless the owner is typing in it. */
function pageMoved() {
  if (card && rewording()) placeCard(cardBox.firstChild, card.run, null);
  else closeCard();
}

function leaveCard() {
  clearTimeout(cardTimer);
  if (card && !card.stay) cardTimer = setTimeout(closeCard, 260);
}

function closeCard() {
  clearTimeout(cardTimer);
  if (card) bars.get(card.run)?.removeAttribute('aria-expanded');
  card = null;
  cardBox.replaceChildren();
}

/* -------- notes */

let composing = false, choosing = false;                        // choosing: the mouse is still selecting

/* Note controls. The pill picks one passage. The composer remembers the intent for this review. */
let picking = false, lastIntent = 'question';
const intents = {question:tr('Question'), highlight:tr('Highlight'), change:tr('Change'), reword:tr('Reword')};

function noteButton() {
  return button(picking ? tr('Cancel') : tr('Note'), () => {
    if (composing) return;
    if (!picking && selected()) return writeNote();
    finish();
    closeCard();
    picking = !picking;
    hovered = null;
    update();
  }, {title:tr('Choose a passage')});
}

function intentButtons(current, choose) {
  const group = h('div', {class:'intents', role:'group', 'aria-label':tr('Note')});
  function select(intent) {
    for (const item of group.children) item.setAttribute('aria-pressed', String(item.value === intent));
  }
  for (const [value, label] of Object.entries(intents)) {
    group.append(button(label, () => { select(value); choose(value); }, {value}));
  }
  select(current);
  return group;
}
/* End of note controls. */

/* -------- the intents beside a selection. They appear once the words are chosen and never take the focus. */

let lastFinished = null, inlineRun = null, inlineBefore = '';
let offer = null, offerSkip = '', offerTimer = 0;                // offerSkip: the selection the owner sent away

/** The selected words of one passage, ready for a note. Never in a form field, in redline itself or across passages. */
function selectedNote() {
  const found = selected(), focus = document.activeElement;
  if (!found || focus && focus !== active?.box && (focus === host || focus.matches('input,textarea,select') || focus.isContentEditable)) return null;
  const anchor = anchorOf(found.run, found.range);
  return anchor && {run: found.run, anchor, at: spotOf(found.range, found.back), key: [found.run.index, anchor.start, anchor.end].join()};
}

/** Below where the selection ends, or above where it starts when the window has no room. */
function placeNear(el, at) {
  const wide = el.offsetWidth, tall = el.offsetHeight, below = at.bottom + 6, above = at.top - 6 - tall;
  const room = {below: below + tall <= innerHeight - 8, above: above >= 8};
  const top = (at.up ? room.above || !room.below : !room.below && room.above) ? above : below;
  el.style.left = `${Math.max(8, Math.min(at.x - 14, innerWidth - wide - 8))}px`;
  el.style.top = `${Math.max(8, Math.min(top, innerHeight - tall - 8))}px`;
}

function offerNote() {
  clearTimeout(offerTimer);
  offerTimer = 0;
  if (offer?.entered) return;
  const note = visible && !picking && !composing && !choosing ? selectedNote() : null;
  if (!note && inlineRun) return;
  if (!note || note.key === offerSkip) return hideOffer();
  if (offer?.key === note.key) { Object.assign(offer, note); return placeNear(offer.el, note.at); }
  inlineRun = null;
  toolbar(note, 'Note', Object.entries(intents).map(([value, label], i) =>
    button(label, () => takeOffer(value), {tabindex: i ? -1 : 0})));
}

function toolbar(item, label, buttons) {
  hideOffer();
  const el = h('div', {class: 'sheet offer', role: 'toolbar', 'aria-label': tr(label), onmousedown: e => e.preventDefault(),
    onkeydown: roveOffer, onfocusout: leaveOffer}, buttons);
  offer = {...item, el};
  offerBox.replaceChildren(el);
  placeNear(el, item.at);
}

function editSpot(run) {
  const {text, spots} = flatten(run), before = inlineBefore;
  let end = text.length, old = before.length;
  while (end && old && text[end-1] === before[old-1]) { end--; old--; }
  const range = domRange(spots, Math.max(0, end-1), Math.max(1, end));
  if (range) return spotOf(range, !end);
  const box = boxOf(run);
  return {x:box.left, top:box.top, bottom:box.bottom};
}

function drawOffer() {
  const run = inlineRun, c = run?.edit;
  if (run && visible && !picking && !composing && !choosing && connected(run) && exact(c)) {
    if (offer?.apply === c.apply.proof && offer.run === run) return placeNear(offer.el, editSpot(run));
    const control = sure('apply', tr('Apply'), () => {
      if (run.edit === c && exact(c)) applyBlock(run);
    }, {tabindex:0, 'aria-keyshortcuts':'Meta+Enter Control+Enter' + (applyKey ? MAC ? ' Meta+A' : ' Control+A' : '')});
    return toolbar({run, at:editSpot(run), apply:c.apply.proof}, 'Apply', [control]);
  }
  if (offer?.apply) return hideOffer();
  if (!offer || offer.entered) return;
  const note = visible && !picking && !composing && !choosing ? selectedNote() : null;
  if (note?.key !== offer.key) return hideOffer();
  Object.assign(offer, note);
  placeNear(offer.el, note.at);
}

function hideOffer() {
  if (!offer) return;
  offer = null;
  offerBox.replaceChildren();
}

/** Typing, Escape, a press elsewhere or a scroll: the words go, and stay away while this selection lasts.
 *  restore: the focus goes back where it was before Tab brought it to the words. */
function dismissOffer(restore = false) {
  inlineRun = null;
  const key = offer?.key || offerTimer && selectedNote()?.key, back = restore && offer?.entered ? offer.back : null, ends = back && offer.ends;
  clearTimeout(offerTimer);
  offerTimer = 0;
  if (key) offerSkip = key;
  hideOffer();
  if (back?.isConnected) back.focus({preventScroll: true});
  if (ends?.[0]?.isConnected && ends[2]?.isConnected) getSelection().setBaseAndExtent(...ends);    // the same words, still selected
}

/** Tab reaches the words; the arrow keys go from one to the next. */
function enterOffer() {
  const s = getSelection();
  Object.assign(offer, {back: document.activeElement, entered: true, ends: [s.anchorNode, s.anchorOffset, s.focusNode, s.focusOffset]});
  offer.el.querySelector('[tabindex="0"]').focus({preventScroll: true});
}

function roveOffer(event) {
  const items = [...offer?.el.children ?? []], at = items.indexOf(shadow.activeElement);
  const to = {arrowright: at + 1, arrowdown: at + 1, arrowleft: at - 1, arrowup: at - 1, home: 0, end: items.length - 1}[event.key.toLowerCase()];
  if (at < 0 || to === undefined || event.altKey || event.ctrlKey || event.metaKey) return;
  event.preventDefault();
  const next = items[(to + items.length) % items.length];
  for (const item of items) item.tabIndex = item === next ? 0 : -1;
  next.focus();
}

/** The focus left the words for another place: they go, and an open block is left as a blur would leave it. */
function leaveOffer(event) {
  if (offer?.el !== event.currentTarget || offer.el.contains(event.relatedTarget) || !document.hasFocus()) return;
  dismissOffer();
  if (active && event.relatedTarget !== active.box) finish();
}

/** Highlight is saved at once. The other intents open the composer where the words were, with the intent chosen. */
function takeOffer(intent) {
  const note = offer, back = note?.entered && note.back;
  if (!note || composing) return;
  dismissOffer();
  if (!runs.includes(note.run)) return;
  lastIntent = intent;
  finish();
  if (!on) observeDraft();
  if (intent !== 'highlight') return compose({run: note.run, anchor: note.anchor, at: note.at, intent, back});
  getSelection().removeAllRanges();                            // the highlight itself shows that it was saved
  if (back?.isConnected) back.focus({preventScroll: true});
  saveNote(note.run, note.anchor, '', 'highlight').then(saved => saved || say(tr('Not saved: redline does not answer. Try again.')));
}

let draft = null;                                               // the words in the composer, marked on the page
let half = null, spare = '';                                    // what was open when the page was loaded again, and the words of a note whose passage is gone
/** Many sites load their page again whenever a file changes. This tab keeps the block or the note that is open, to go on with it. */
function keepOpen(value) {
  if (!proxied) return call('keep-open', {value});
  try { if (value) sessionStorage.setItem('redline-open', JSON.stringify({...value, path})); else sessionStorage.removeItem('redline-open'); } catch {}
}
function resume() {
  if (!half || !visible || composing || active) return;
  if (half.run) {                                               // the same page, drawn again
    const {run, block, caret, time} = half, {start, undo, redo, last, kept} = block;
    if (!on || time < Date.now() - 10000) { half = null; return; }
    if (!runs.includes(run)) return;
    begin(run);
    if (active?.run !== run) return;
    Object.assign(active, {start, undo, redo, last, kept, time: block.time, accepted: block.accepted, typed: block.typed, dirty: !same(block.accepted, start)});
    redraw(...caret[0] < 0 ? [plain(block.accepted).length] : caret);
    return update();
  }
  const {note, caret, typed, intent, id, time, ...c} = half, old = id && [...known.values()].find(c => c.id === id || c.client === id);
  if (c.kind === 'edit') {
    const run = which(runs.filter(r => r.text === c.before && r.tag === c.block.tag), c.block);
    if (!run || !on) return;
    half = null;
    keepOpen(null);
    begin(run);
    if (active?.run !== run) return;
    if (typed && same(tidy(typed), active.accepted)) { active.typed = typed; redraw(); }
    if (caret) { select(active.box, ...caret); active.caret.put(); }
    return;
  }
  const run = id ? old && runs.find(r => r.notes.includes(old)) : locate(c, runs, [...known.values()]).run;
  if (!run || !connected(run)) return;
  const {text, spots} = flatten(run), at = noteOffset(text, c), range = c.scope === 'selection' && domRange(spots, at, at + quoted(c).length);
  const anchor = anchorOf(run, range);
  if (!anchor) return;
  half = null;
  compose({run, anchor, box: boxOf(run), at: range && spotOf(range), old, kept: {note, caret, intent}});
}

function compose({run, anchor, box, at, old, reattach = false, submit, intent: chosen, back, kept}) {
  composing = run ?? true;
  dismissOffer();
  if (old && !reattach) {
    const {quote, at, start, end, prefix, suffix, scope} = old;
    anchor = {quote, at, start, end, prefix, suffix, scope};
  }
  let intent = kept?.intent ?? (old ? old.intent || 'question' : chosen || lastIntent);
  const field = h('textarea', {rows: 2, placeholder: tr('What should change?'), 'aria-label': tr('Note for the agent'), maxlength: 3000});
  const choices = intentButtons(intent, value => { intent = lastIntent = value; keep(); field.focus(); });
  field.value = kept?.note ?? old?.note ?? spare;
  if (kept) field.setSelectionRange(kept.caret, kept.caret); else if (!old) spare = '';
  const own = ownField(field, () => keep());
  const passage = run && {...(old ? {id: old.id} : anchor), kind: 'note', before: run.text, after: run.now ? plain(run.now) : '', block: details(run)};
  const keep = () => { if (passage && !submit && !reattach) keepOpen({...passage, note: own.value, caret: field.selectionStart, intent}); };
  const tried = {}, close = () => {
    composing = false; draft = null; noteBox.replaceChildren(); keepOpen(null); update();
    if (back?.isConnected) back.focus({preventScroll: true});
  };
  const save = async () => {
    const note = own.value.trim();
    if (add.disabled) return;
    if (!note && intent !== 'highlight') return field.focus();
    add.disabled = true;
    const saved = submit ? submit(note, intent) : saveNote(run, anchor, note, intent, old, reattach, tried);
    keepOpen(null);
    if (await saved) { close(); getSelection().removeAllRanges(); }
    else { add.disabled = false; problem.hidden = false; keep(); }
  };
  const ready = [...recent, tr('Too formal'), tr('Say it once'), tr('Same change everywhere')].filter((n, i, all) => all.findIndex(m => m.toLowerCase() === n.toLowerCase()) === i).slice(0, 3);
  const add = button(old ? tr('Save note') : tr('Add note'), save, {class: 'main'});
  const problem = h('p', {class: 'state stuck', hidden: true, role: 'alert'}, h('span', {}, tr('Not saved: redline does not answer. Try again.')));
  const sheet = h('div', {class: 'sheet composer', role: 'dialog', 'aria-label': tr('Note for the agent')}, h('q', {}, old && !reattach ? quoted(old) : anchor.quote || plain(run.now ?? run.segs)), choices, field,
    h('div', {class: 'ready'}, ready.map(text => button(text, () => { own.value = text; keep(); field.focus(); }))), problem,
    h('div', {class: 'feet'}, button(tr('Cancel'), close, {class: 'link'}), add));
  sheet.addEventListener('keydown', e => {
    if (e.key === 'Escape') { e.stopPropagation(); close(); }
    else if (e.target === field && e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); save(); }
  });
  noteBox.replaceChildren(sheet);
  if (at) {                                                     // selected words: right beside them
    placeNear(sheet, at);
    if (!old) draft = {run, anchor};
  } else {
    const column = run ? boxOf(run) : box, beside = innerWidth - column.right >= 296;
    sheet.style.left = `${beside ? column.right + 12 : Math.max(8, Math.min(box.left, innerWidth - 280))}px`;
    const below = box.bottom + 8 + sheet.offsetHeight < innerHeight - 8;
    sheet.style.top = `${Math.max(8, beside ? Math.min(box.top - 10, innerHeight - sheet.offsetHeight - 60) : below ? box.bottom + 8 : box.top - sheet.offsetHeight - 8)}px`;
  }
  field.focus();
  keep();
  update();
}

/* -------- Notes view in Changes. Only the helper can release a selection. */

let queue = null;
const noteStates = {saved:tr('Saved'), sent:tr('Sent'), answered:tr('Answered'), applied:tr('Applied'),
  assigned:tr('Running'), skipped:tr('Skipped'), review:tr('Wording to review')};

function openQueue() {
  finish();
  queue = {items:[], chosen:new Map(), filters:{}, merge:false, preview:'', notice:'', loading:true};
  refreshQueue();
  update();
}

async function refreshQueue() {
  const view = queue, result = await call('queue');
  if (queue !== view) return;
  view.loading = false;
  if (!result.items) {
    view.notice = tr('Start the helper to see the project queue.');
    view.items = [...known.values()].filter(c => c.kind === 'note' && !c.agent_started)
      .map(c => ({...c, here:true, page:location.origin + path, device:true}));
  } else {
    if (view.notice === tr('Start the helper to see the project queue.')) view.notice = '';
    view.items = result.items;
    view.agents = result.agents;
    if (!view.agents?.profiles.some(p => p.id === view.profile)) view.profile = view.agents?.default;
    view.profileError = result.profile_error;
  }
  for (const [id, revision] of view.chosen) {
    if (!view.items.some(c => c.id === id && c.revision === revision && c.state === 'saved' && !c.device)) {
      view.chosen.delete(id);
      view.preview = '';
      view.notice = tr('The selection changed. Choose the notes again.');
    }
  }
  update();
}

function selectedNotes(view) {
  return {ids:[...view.chosen.keys()], revisions:[...view.chosen.values()]};
}

async function previewNotes(view, copy) {
  const request = {...selectedNotes(view), merge:view.merge};
  if (!view.preview) {
    const reply = await call('preview', request);
    if (queue !== view || !same(request, {...selectedNotes(view), merge:view.merge})) return;
    if (!reply.prompt) {
      view.notice = reply.refused ? tr(reply.refused) : tr('Start the helper to see the project queue.');
      return update();
    }
    view.preview = reply.prompt;
  }
  view.notice = '';
  if (copy) {
    try {
      await navigator.clipboard.writeText(view.preview);
      view.notice = tr('Prompt copied');
    } catch {
      view.notice = tr('Select the preview and copy it.');
    }
  }
  update();
}

async function sendSelected(view) {
  const request = selectedNotes(view);
  const result = await call('send', request);
  if (queue !== view) return;
  if (result.sent) {
    for (const id of request.ids) view.chosen.delete(id);
    view.preview = '';
    absorb(result);
    view.notice = tr('{0} sent', result.sent);
  } else {
    view.notice = result.refused ? tr(result.refused) : tr('Not sent: redline does not answer');
  }
  await refreshQueue();
}

async function reviseNote(c, changes) {
  const result = await call('revise', {ids:[c.id], revisions:[c.revision], ...changes});
  if (result.offline || result.refused) {
    say(result.refused ? tr(result.refused) : tr('Not saved: redline does not answer. Try again.'));
    return false;
  }
  if (queue?.chosen.delete(c.id)) queue.preview = '';
  await beat(true);
  return true;
}

function queueRow(view, c, run) {
  const editable = !c.device && ['saved','sent','skipped'].includes(c.state);
  const check = h('input', {type:'checkbox', 'aria-label':tr('Select note {0}', c.id),
    checked:view.chosen.has(c.id), disabled:!editable || c.state !== 'saved'});
  const toggle = () => {
    if (check.disabled) return;
    if (view.chosen.has(c.id)) view.chosen.delete(c.id);
    else view.chosen.set(c.id, c.revision);
    check.checked = view.chosen.has(c.id);
    view.preview = view.notice = '';
    drawQueueFooter(view);
  };
  check.addEventListener('click', toggle);
  check.addEventListener('keydown', e => {
    if (e.key === ' ') { e.preventDefault(); toggle(); }
  });

  const text = [h('span', {class:'where'}, c.title || c.path), h('span', {class:'text was'}, '“' + quoted(c) + '”'),
    h('span', {class:'text'}, c.note), c.reply && h('span', {class:'answer'}, c.reply)];
  const target = c.here ? button(text, () => {
    togglePanel(false);
    reveal(run);
    if (run.notes.length) openCard(run, true);
  }, {class:'go', title:tr('Go to this text'), disabled:!run}) :
    h('a', {class:'go', title:tr('Go to this text'), href:(c.same_site ? location.origin + c.path : c.page) + '#redline-note-' + c.id}, text);

  const problem = c.here && (known.get(c.id)?.trouble || (!run && editable && 'gone'));
  const actions = h('div', {class:'acts'});
  if (c.state === 'assigned' && c.here) actions.append(cancelRun(c));
  if (editable) {
    if (c.here && c.state === 'skipped') actions.append(sure('row-again-' + c.id, tr('Send again'), () => sendAgain(c), {class:'link'}));
    if (problem) actions.append(button(tr('Attach again'), () => {
      picking = c;
      togglePanel(false);
    }, {class:'link'}));
    actions.append(button(tr('Edit note'), e => {
      const box = e.currentTarget.getBoundingClientRect();
      togglePanel(false, () => compose({box, old:c, submit:(note, intent) => reviseNote(c, {note, intent})}));
    }, {class:'link'}), button(tr('Delete'), () => reviseNote(c, {delete:true}), {class:'link'}));
  }
  return h('div', {class:'row'}, h('label', {}, check, ' #' + c.id + ' · ' + intents[c.intent || 'question']),
    h('span', {class:'state'}, ' · ' + (c.device ? tr('Saved on this device') :
      c.state === 'applied' && c.run?.change_state ? tr(c.run.change_state) : noteStates[c.state])),
    target, c.proposal?.state === 'pending' && h('div', {class:'answer'}, c.proposal.text),
    c.run && runStatus(c), c.why && h('div', {class:'text'}, c.why),
    problem && h('div', {class:'state stuck'}, problem === 'check' ? tr('Check this passage') : tr('Text no longer found')),
    actions);
}

/* -------- Prompt and delivery controls. A profile never starts an agent here. */

function queueSelect(label, options, value, choose) {
  return h('select', {'aria-label':label, onchange:e => choose(e.target.value)},
    Object.entries(options).map(([id, name]) => h('option', {value:id, selected:value === id}, name)));
}

function drawQueueFooter(view) {
  view.footerKey = view.preview + view.notice;
  const count = view.chosen.size, prompts = view.merge && count ? 1 : count;
  const merge = h('input', {type:'checkbox', checked:view.merge, onclick:() => {
    view.merge = !view.merge;
    view.preview = view.notice = '';
    drawQueueFooter(view);
  }});
  const profiles = view.agents?.profiles.map(p => [p.id, p.label]);
  const hasChange = view.items.some(c => view.chosen.has(c.id) && c.intent === 'change');
  const review = button(tr('Review and run'), () => openDesk(view),
    {class:'link', disabled:!count || !profiles});
  const send = sure('send-selected', tr('Send selected'), async () => { send.disabled = true; await sendSelected(view); send.disabled = !view.chosen.size; },
    {class:'main', disabled:!count, title:tr('Send to an existing agent')});
  const preview = view.preview && h('textarea', {readonly:true, 'aria-label':tr('Prompt preview'), rows:5}, view.preview);
  panelBox.querySelector('footer').replaceChildren(
    h('div', {class:'tally'}, h('span', {}, tr('{0} selected', count)), h('span', {}, prompts === 1 ? tr('1 prompt') : tr('{0} prompts', prompts))),
    ...(profiles ? [queueSelect(tr('Agent profile'), Object.fromEntries(profiles), view.profile, id => { view.profile = id; })] : []),
    ...(view.profileError ? [h('span', {class:'stuck'}, tr('Check agents.json.'))] : []),
    h('label', {}, merge, tr('Merge into one')),
    ...(preview ? [preview] : []),
    h('div', {class:'acts'}, button(tr('Preview'), () => previewNotes(view, false), {class:'link', disabled:!count}),
      button(tr('Copy prompt'), () => previewNotes(view, true), {class:'link', disabled:!count}), review, send),
    ...(hasChange ? [h('span', {class:'warn'}, tr('Change runs edit the Git project directly.'))] : []),
    h('span', {}, listening.length ? tr('{0} is waiting for your changes.', listening.join(tr(' and '))) :
      tr('Send selected uses your existing session.')),
    h('span', {role:'status'}, view.notice));
}

function drawQueue(view) {
  const f = view.filters, items = view.items;
  const key = JSON.stringify(['notes', f, items.map(c => [c.id, c.revision, c.updated, c.state, c.seen, c.device,
    c.here && known.get(c.id)?.trouble]), view.agents, view.profileError, view.loading, listening]);
  if (key === panelKey) {
    if (view.footerKey !== view.preview + view.notice) drawQueueFooter(view);
    return;
  }
  panelKey = key;
  const scroll = panelBox.querySelector('.list')?.scrollTop ?? 0;
  const filter = (name, label, options) => queueSelect(label, {'':label, ...options}, f[name] || '',
    value => { f[name] = value; update(); });
  const pages = Object.fromEntries(items.map(c => [c.page, c.same_site ? c.path : c.page]));
  if (f.page && !pages[f.page]) f.page = '';
  const list = h('div', {class:'list'}, h('div', {class:'filters'},
    filter('page', tr('All pages'), pages), filter('intent', tr('All intents'), intents),
    filter('state', tr('All states'), noteStates)));
  const owners = new Map();
  for (const run of runs) for (const c of run.notes) owners.set(c.id, run);
  for (const c of items) {
    if (Object.entries(f).some(([field, value]) => value && c[field] !== value)) continue;
    list.append(queueRow(view, c, owners.get(c.id)));
  }
  if (list.childElementCount === 1) list.append(h('p', {class:'empty'}, view.loading ? tr('Loading…') : tr('No notes here.')));
  panelBox.replaceChildren(h('section', {class:'sheet panel queue', role:'dialog', 'aria-label':tr('Notes')},
    h('header', {}, button(tr('Changes'), () => { queue = null; update(); }, {class:'view'}),
      h('h2', {}, tr('Notes')), button(cross(), () => togglePanel(false), {class:'close', 'aria-label':tr('Close')})),
    list, h('footer')));
  list.scrollTop = scroll;
  drawQueueFooter(view);
}

/* -------- End of Notes view. */

/* -------- the list of changes */

function togglePanel(open = !panel, afterDraw) {
  panel = open;
  if (!open) queue = null;
  panelKey = '';
  if (open) { closeCard(); beat(); }
  update();
  requestAnimationFrame(afterDraw || (() => (open ? panelBox : pill).querySelector('button')?.focus({preventScroll:true})));
}

function reveal(run, behavior = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth') {
  for (let up = run.parent; up; up = up.parentElement) if (up.localName === 'details') up.open = true;
  const box = run.parent.getBoundingClientRect();
  if (box.top < 70 || box.bottom > innerHeight - 90) {
    run.parent.scrollIntoView({block: box.height > innerHeight * .6 ? 'start' : 'center', behavior});
  }
}

let panelKey = '';
function drawPanel() {
  if (!panel) { panelKey = ''; if (panelBox.firstChild) panelBox.replaceChildren(); return; }
  if (queue) return drawQueue(queue);
  const all = [...known.values()], owner = new Map();
  for (const run of runs) for (const c of [run.edit, ...run.notes]) if (c) owner.set(c, run);
  const groups = [[tr('Needs you'), all.filter(c => markOf(c) === 'stuck' && c.state !== 'applied')], [tr('Not sent'), all.filter(c => markOf(c) === 'saved')],
    [tr('Sent'), all.filter(c => markOf(c) === 'sent')], [tr('Answered'), all.filter(c => c.state === 'answered' && !c.trouble)],
    [tr('Applied'), all.filter(c => c.state === 'applied').sort((x, y) => y.updated - x.updated).slice(0, 30)],
    [tr('Undone'), all.filter(c => c.state === 'undone')]].filter(g => g[1].length);
  const key = JSON.stringify([groups.map(([name, list]) => [name, list.map(c => [c.id, c.updated, c.state, c.seen, c.why, c.trouble, c.confirmed, c.reply, c.proposal, c.undone_by, c.run, c.apply, c.withheld, c.device, c.after, c.note, c.intent, owner.has(c)])]), away, listening, diff, waiting.size]);
  if (key === panelKey) return;
  panelKey = key;
  const scroll = panelBox.querySelector('.list')?.scrollTop ?? 0;
  const place = c => owner.get(c)?.index ?? c.block?.index ?? 0;
  const list = h('div', {class: 'list'});
  for (const [name, changes] of groups) {
    if (groups.length > 1) list.append(h('h3', {}, name));
    for (const c of name === tr('Applied') ? changes : changes.sort((x, y) => place(x) - place(y))) list.append(rowOf(c, owner.get(c)));
  }
  if (!groups.length) list.append(h('p', {class: 'empty'}, on ? tr('Nothing changed on this page yet. Click any text to change it.') : tr('Nothing changed on this page yet. Press Edit, then click any text.')));
  if (away.length) {
    list.append(h('h3', {}, tr('On other pages')));
    for (const page of away) list.append(h('div', {class: 'row'}, h('div', {class: 'feet'}, page.here ? h('a', {class: 'link', href: location.origin + page.path, style: 'white-space:normal'}, page.title || page.path) : h('span', {}, page.title || page.path),
      h('span', {class: 'state'}, page.saved ? tr('{0} not sent', page.saved) : tr('{0} sent', page.open)))));
  }
  const where = folder ? folder.split('/').filter(Boolean).slice(-2).join('/') : '';
  panelBox.replaceChildren(h('section', {class: 'sheet panel', role: 'dialog', 'aria-label': tr('Changes')},
    h('header', {}, h('h2', {}, tr('Changes')), button(tr('Notes'), openQueue, {class:'view'}), button([h('i'), tr('Show in the text')], () => { finish(); diff = !diff; for (const run of runs) if (run.now) show(run); panelKey = ''; update(); }, {class: 'switch', role: 'switch', 'aria-checked': String(diff)}),
      button(cross(), () => togglePanel(false), {class: 'close', 'aria-label': tr('Close')})), list,
    h('footer', {}, h('span', {}, listening.length ? tr('{0} is waiting for your changes.', listening.join(tr(' and '))) : tr('No agent is waiting. It reads what you sent at your next message.')),
      h('span', {title: folder}, where ? tr('Project: {0}', where) : tr('No project folder is known for this site.')),
      all.some(c => c.device) && button(tr('Export queued edits'), exportWaiting, {class:'link'}),
      button(tr('Turn off for this site'), () => { call('policy', {value: 'off'}); away = []; setVisible(false); }, {class: 'link'}))));
  panelBox.querySelector('.list').scrollTop = scroll;
}

async function exportWaiting() {
  const result = await call('outbox-export', {onlyPage:true});
  if (!result.items) return;
  const url = URL.createObjectURL(new Blob([JSON.stringify(result,null,2)], {type:'application/json'}));
  const link = h('a', {download:'redline-device-edits.json',href:url});
  shadow.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url),1000);
}

function cross() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'), line = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  for (const [k, v] of Object.entries({width: 12, height: 12, viewBox: '0 0 12 12', 'aria-hidden': 'true'})) svg.setAttribute(k, v);
  for (const [k, v] of Object.entries({d: 'M2 2l8 8M10 2l-8 8', stroke: 'currentColor', 'stroke-width': 1.5, 'stroke-linecap': 'round'})) line.setAttribute(k, v);
  svg.append(line);
  return svg;
}

function rowOf(c, run) {
  const jump = () => { if (!run) return; if (innerWidth < 700) togglePanel(false); reveal(run); if (c.kind === 'note') closeCard(); hovered = run; update(); };
  const clash = c.trouble === 'clash' && run && settled(c, run);
  const where = c.block?.heading && c.block.heading !== c.before ? c.block.heading : c.block?.kind ?? '';
  const kids = [h('span', {class: 'where', title: where}, where.charAt(0).toUpperCase() + where.slice(1))];
  if (c.reply) kids.push(h('span', {class:'answer'}, c.reply));
  if (c.kind === 'note') {
    const quote = quoted(c);
    kids.push(h('span', {class: 'text was'}, `“${quote.length > 120 ? quote.slice(0, 118) + '…' : quote}”`), h('span', {class: 'text'}, c.note || intents[c.intent]));
  }
  else {
    const {was, now} = clash || aroundChanges(c.before_segs, c.after_segs);
    kids.push(h('span', {class: 'text was'}, was), h('span', {class: 'text'}, clash || c.after ? now : tr('Text removed')));
  }
  const open = !['answered','applied','undone'].includes(c.state), back = c.kind === 'edit' && !open && run === undefined && runs.find(r => r.text === c.after);
  const dismissLabel = c.trouble === 'clash' ? 'Keep page wording'
    : c.kind === 'note' || c.trouble ? 'Delete' : 'Restore';
  const acts = [(c.reply || c.proposal) && run && button(tr('View reply'), () => {
    reveal(run, 'instant');
    togglePanel(false, () => openCard(run, true));
  }, {class:'link'}), c.state === 'skipped' && sure('row-again-' + c.id, tr('Send again'), () => sendAgain(c), {class: 'link'}),
    clash?.segs && sure('row-mine-' + c.id, tr('Use mine'), () => reword(run, clash.segs), {class: 'link'}),
    c.state === 'assigned' && cancelRun(c),
    c.run?.change_state && c.state !== 'undone' && viewDiff(c),
    ...sourceActions(c, run, 'row-'),
    open && c.state !== 'assigned' && button(tr(dismissLabel), () => c.kind === 'edit' && c.trouble ? (run && (run.edit = null), remove(null, c)) : remove(run, c), {class: 'link'}),
    c.kind === 'edit' && !direct(c) && !open && !c.undone_by && button(tr('Undo applied edit'), async () => {
      const result = await call('undo', {id:c.id});
      if (result.change) { await beat(true); say(tr('Reversal saved. Send it to your agent.')); }
    }, {class:'link'})].filter(Boolean);
  return h('div', {class: 'row'}, button(kids, jump, {class: 'go', title: run ? tr('Go to this text') : '', disabled: !run && !back}), h('div', {class: 'feet'}, stateLine(c, run), h('span', {class: 'acts'}, acts)));
}

/* -------- the pill keeps clear of the text */

let opened = 0, foldTimer;
const unfold = time => { opened = Date.now() + time; fold(); clearTimeout(foldTimer); foldTimer = setTimeout(fold, time + 60); };

function textUnder(box) {
  for (const x of [box.left + 4, (box.left + box.right) / 2, box.right - 4]) for (const y of [box.top + 3, (box.top + box.bottom) / 2, box.bottom - 3]) {
    const el = document.elementsFromPoint(x, y).find(e => e !== host);
    if (!el || el === document.documentElement || el === document.body) continue;
    if (el.closest('svg,img,video,canvas,pre,table,button,input')) return true;
    const run = runAt(el);
    if (!run || !connected(run)) continue;
    const range = document.createRange();
    range.setStartBefore(run.shown[0]);
    range.setEndAfter(run.shown.at(-1));
    for (const r of range.getClientRects()) if (r.left < box.right + 4 && r.right > box.left - 4 && r.top < box.bottom + 2 && r.bottom > box.top - 2) return true;
  }
  return false;
}

/** Where the column of text leaves a margin, the pill stays inside it, on two lines if it must. The list stands on it. */
let column = 0, view = '';
function fit() {
  // Typing leaves the column where it is, and asking every block of a long page at each key is slow.
  const now = [scrollX, scrollY, innerWidth, innerHeight, document.documentElement.scrollHeight].join();
  if (!active || now !== view) {
    view = now;
    column = 0;
    for (const run of runs) if (/^(p|li|h[1-6]|dd|blockquote)$/.test(run.tag)) {
      const box = run.parent.getBoundingClientRect();
      if (box.top < innerHeight && box.bottom > 0 && box.width) column = Math.max(column, box.right);
    }
  }
  const margin = innerWidth - column - 22;
  pill.classList.remove('stack');
  pill.style.maxWidth = '';
  if (column && margin >= 118 && pill.offsetWidth > margin) { pill.classList.add('stack'); pill.style.maxWidth = `${Math.min(margin, 176)}px`; }
  const sheet = panelBox.firstElementChild, under = pill.offsetHeight + (innerWidth > 560 ? 26 : 18);
  if (sheet) Object.assign(sheet.style, {bottom: `${under}px`, maxHeight: `${Math.min(620, innerHeight - under - raised - 16)}px`});
}

/** At rest, when words pass under the pill, it folds into a line on the edge of the window. */
function fold() {
  const busy = on || picking || panel || composing || message || Date.now() < opened || pill.matches(':hover') || pill.contains(shadow.activeElement);
  lift();
  const box = {left: innerWidth - pill.offsetWidth - 16, right: innerWidth - 10, bottom: innerHeight - 14 - raised, top: innerHeight - 16 - raised - pill.offsetHeight};
  const hide = !busy && textUnder(box);
  pill.dataset.fold = tab.dataset.fold = String(hide);
  pill.inert = hide;
  tab.tabIndex = hide ? 0 : -1;
}

let raised = 0;
/** Another tool may already sit in this corner: stay above it. The pill can be wide, so look under both of its ends
 *  as well as its middle: a small button in the very corner (a site's own redline switch) sits under the right end. */
function lift() {
  const w = pill.offsetWidth;
  let up = 0;
  for (const x of [innerWidth - 22, innerWidth - 30 - w / 2, innerWidth - 10 - w]) {
    for (const el of document.elementsFromPoint(x, innerHeight - 28)) {
      if (el === host) continue;
      for (let e = el; e && e !== document.body && e !== document.documentElement; e = e.parentElement) {
        if (getComputedStyle(e).position !== 'fixed') continue;
        const box = e.getBoundingClientRect();
        if (box.height < innerHeight / 3) up = Math.max(up, innerHeight - box.top - 4);
      }
    }
  }
  if (up !== raised) { raised = up; pill.style.marginBottom = tab.style.marginBottom = panelBox.style.marginBottom = `${up}px`; }
}

/* ------------------------------------------------------------ the owner's gestures */

const ours = event => event.composedPath()[0] instanceof Node && event.composedPath().includes(host) || event.target === host;
const CONTROL = 'button,input,select,textarea,label,option,audio,video,iframe,[role="button"],[role="tab"],[role="switch"],[role="slider"],[data-redline-ignore]';

function runAt(node, y) {
  if (active?.box.contains(node)) return active.run;
  for (let el = node?.nodeType === 3 ? node.parentElement : node; el && el !== document.documentElement; el = el.parentElement) {
    const list = byParent.get(el);
    if (!list) { if (el.matches(CLOSED)) return null; continue; }
    if (list.length === 1 && !list[0].part) return list[0];
    const inside = list.find(run => run.shown.some(n => n === node || n.contains(node)));
    if (inside || y === undefined) return inside ?? null;
    return list.find(run => { const box = boxOf(run); return y >= box.top && y <= box.bottom; }) ?? null;
  }
  return null;
}

/** The text a press is meant for, when editing is on. Buttons and other controls keep working. */
function meant(event) {
  if (!(on || picking) || !event.isTrusted || ours(event) || !(event.target instanceof Element) || event.target.closest(CONTROL)) return null;
  if (due && !active) catchUp();
  const run = runAt(event.target, event.clientY);
  if (run?.tag === 'summary' && active?.run !== run && event.type !== 'dblclick') return null;       // one click opens it, two edit its words
  return run;
}

const listen = (kind, act, target = window) => target.addEventListener(kind, act, true);
// Keys that write count where the owner left the caret. The other keys and the pointer may move it.
const moveCarets = event => { if (event.isTrusted) for (const caret of carets) if (caret.el.isConnected) caret.move(); else carets.delete(caret); };
const firstKey = event => {
  const key = event.key.toLowerCase(), command = event.metaKey || event.ctrlKey && !event.altKey;
  if (!event.isTrusted || /^(shift|control|alt|altgraph|meta|capslock|fn|dead)$/.test(key) || command && /^[zy]$/.test(key)) return;
  if (!/^(backspace|delete|enter)$/.test(key) && !(command ? /^[vx]$/ : /^.$/u).test(key)) return moveCarets(event);
  for (const caret of carets) { caret.now(); caret.moving = 0; }
  pressing = true;
  clearTimeout(releasing);
  releasing = setTimeout(() => { pressing = false; });
};
if (extension) globalThis.redlineFirst = firstKey; else listen('keydown', firstKey);         // first.js calls it before the page's listeners
for (const kind of ['pointerdown', 'pointerup', 'contextmenu']) listen(kind, moveCarets);
for (const root of [window, shadow]) natively(root, ['selectstart'], (event, native) => { if (native) moveCarets(event); }, true);       // Select All in a menu
document.addEventListener('selectionchange', () => { for (const caret of carets) caret.follow(); });
// A page can offer its own switch: a real click on an element marked data-redline-toggle turns editing on or off.
listen('click', event => {
  if (!visible || !event.isTrusted || !(event.target instanceof Element) || !event.target.closest('[data-redline-toggle]')) return;
  event.preventDefault(); event.stopImmediatePropagation();
  edit(!on);
});
for (const kind of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'dblclick']) listen(kind, event => {
  if (kind === 'mousedown') choosing = !ours(event);
  if (kind === 'mouseup') { choosing = false; setTimeout(update); if (!event.button) setTimeout(offerNote); }   // after the click opens a block
  if (!visible) return;
  if (kind === 'pointerdown' && half?.run) half = null;          // the owner has gone elsewhere
  if (kind === 'pointerdown' && !ours(event)) { dismissOffer(); if (card) closeCard(); if (panel && innerWidth < 700) togglePanel(false); }
  const run = meant(event);
  if (!run || event.button) return;
  event.stopImmediatePropagation();                             // the page, or its own editor, stays out of it
  if (kind === 'dblclick' && run.tag === 'summary') begin(run, {x: event.clientX, y: event.clientY});
});

listen('click', event => {
  if (!visible || !event.isTrusted || event.button || ours(event)) return;
  const run = meant(event), link = event.target.closest?.('a[href]');
  if (!run) { if (on && active && !active.box.contains(event.target)) finish(); return; }
  if (link && (event.metaKey || event.ctrlKey)) {
    if (active?.run === run) { event.preventDefault(); window.open(link.href, '_blank', 'noopener'); }
    event.stopImmediatePropagation();
    return;
  }
  event.preventDefault();
  event.stopImmediatePropagation();
  if (picking) return writeNote(run);
  const s = getSelection();
  if (!s.isCollapsed && s.toString().trim()) {
    if (active?.run !== run && runAt(s.anchorNode) === run && runAt(s.focusNode) === run) begin(run);
    return update();
  }
  if (event.detail > 1 && active?.run === run) return;
  begin(run, {x: event.clientX, y: event.clientY});
  if (link) say(tr('⌘-click opens the link'), 3000);
});

listen('keydown', event => {
  if (!visible || !event.isTrusted || event.isComposing) return;
  const key = event.key.toLowerCase(), command = event.metaKey || event.ctrlKey;
  const stop = () => { event.preventDefault(); event.stopImmediatePropagation(); };
  if (event.ctrlKey && event.shiftKey && !event.metaKey && key === 'e') { stop(); return edit(!on); }
  if (key === 'escape' && picking) { stop(); picking = false; return update(); }
  // The words beside a selection. Escape sends them away, Tab reaches them, and typing goes on without them.
  if ((offer || inlineRun?.unsaved || inlineRun?.edit?.device) && key === 'escape') { stop(); return dismissOffer(true); }
  if (offer && !offer.entered && !ours(event) && key === 'tab' && !event.shiftKey && !command && !event.altKey) { stop(); return enterOffer(); }
  if ((offer && !offer.entered || offerTimer || inlineRun && !offer?.entered) && !ours(event) && !command && !/^(shift|control|alt|altgraph|meta|capslock|fn|os)$/.test(key)) dismissOffer();
  if (ours(event)) { if (key === 'escape' && !composing) { if (rewording() && cardBox.contains(shadow.activeElement)) return; stop(); if (card) closeCard(); else if (panel) togglePanel(false); } return; }
  if (key === 'escape' && (card || panel) && !active) { stop(); return card ? closeCard() : togglePanel(false); }
  if (event.ctrlKey && event.shiftKey && key === 'l') { stop(); return togglePanel(); }
  if (!on && command && event.altKey && (key === 'm' || key === 'µ') && selectedNote()) { stop(); return writeNote(); }
  if (!on) return;
  if (command && key === 'enter' && !event.altKey && !event.shiftKey &&
      (active || (lastFinished?.unsaved || lastFinished?.now) && runs.includes(lastFinished) && !event.target.closest?.('input,textarea,select,[contenteditable]'))) {
    stop();
    if (!event.repeat) { if (extension) applyBlock(active?.run ?? lastFinished); else finish(); }              // the reading view writes no file
    return;
  }
  // An option of the popup: ⌘A, beside ⌘S, saves and applies a changed block, or the words Apply is shown beside.
  // Anywhere else it still selects all, and ⌃A on a Mac still goes to the start of the line.
  if (applyKey && key === 'a' && (MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) &&
      !event.altKey && !event.shiftKey && (active ? active.dirty || active.kept
        : offer?.apply && runs.includes(offer.run) && !event.target.closest?.('input,textarea,select,[contenteditable]'))) {
    stop();
    if (!event.repeat) applyBlock(active?.run ?? offer.run);
    return;
  }
  if (event.altKey && !command && (key === 'arrowdown' || key === 'arrowup')) {
    stop();
    const available = runs.filter(r => !r.parent.closest('nav,footer,form'));
    if (!available.length) return;
    const i = available.indexOf(active?.run || hovered);
    const next = available[(i + (key === 'arrowdown' ? 1 : i < 0 ? 0 : -1) + available.length) % available.length];
    reveal(next); begin(next); return;
  }
  if (active) {
    active.shift = event.shiftKey;
    if (key === 'escape') { stop(); finish({cancel: true}); }
    else if (key === 'enter' && !command && !event.shiftKey && !event.altKey && active.dirty) { stop(); finish(); }
    else if (command && key === 's') { stop(); finish({stay: true}); jobs.then(announceSave); }
    else if (command && (key === 'z' || key === 'y')) { stop(); step(key === 'z' && !event.shiftKey); }
    else if (command && event.altKey && (key === 'm' || key === 'µ')) { stop(); writeNote(); }
    else if (command && /^[biu]$/.test(key)) stop();
    else event.stopImmediatePropagation();
    return;
  }
  if (event.target.closest?.('input,textarea,select,[contenteditable]')) return;
  if (key === 'escape') { stop(); edit(false); }
  else if (command && key === 's') {
    stop();
    if (summary().text) { message = ''; update(); jobs.then(announceSave); }
    else say(tr('Everything is saved here'));
  }
  else if (command && key === 'z') { stop(); if (!event.repeat) travel(!event.shiftKey); }
  else if (command && event.altKey && (key === 'm' || key === 'µ')) { stop(); writeNote(); }
});
for (const kind of ['keypress', 'keyup']) listen(kind, event => { if (active && active.box.contains(event.target)) event.stopImmediatePropagation(); });

let pointer = null;
listen('pointermove', event => {
  if (!(on || picking) || !visible || pointer) { if (pointer) pointer = event; return; }
  pointer = event;
  requestAnimationFrame(() => {
    const run = pointer && !ours(pointer) && pointer.target instanceof Element && !pointer.target.closest(CONTROL) ? runAt(pointer.target, pointer.clientY) : null;
    pointer = null;
    if (run !== hovered) { hovered = run; drawBars(); }
  });
});
// The words appear once a keyboard selection has settled. A mouse selection shows them at mouseup.
document.addEventListener('selectionchange', () => {
  if (on && visible && !choosing) update();
  if (!visible || composing || offer?.entered) return;
  if (getSelection().isCollapsed) offerSkip = '';
  if (choosing) return;
  const key = selectedNote()?.key ?? '';
  if (key !== offerSkip) offerSkip = '';
  if (key && inlineRun) inlineRun = null;
  if (offer && !offer.apply && offer.key !== key) hideOffer();
  clearTimeout(offerTimer);
  offerTimer = key && key !== offerSkip && key !== offer?.key ? setTimeout(offerNote, 350) : 0;
});
let resting;
listen('scroll', event => {
  if (!visible) return;
  if ((offer || offerTimer || inlineRun) && (event.target === document || event.target.contains?.((offer?.run ?? inlineRun)?.parent))) dismissOffer(true);
  if (card && !ours(event) && event.target === document) pageMoved();
  if (event.target !== document) drawBars();
  clearTimeout(resting);
  fold();
  resting = setTimeout(fold, 120);
});
listen('resize', () => { if (visible) { pageMoved(); update(); } });
listen('pagehide', leave);
listen('beforeunload', event => { leave(); if (waiting.size) event.preventDefault(); });
listen('focus', event => { if (event.target === window && visible) { beat(); look(); } });
document.addEventListener('visibilitychange', () => { if (document.hidden) finish({stay: true}); else beat(); });

function edit(value) {
  finish();
  picking = false;
  if (!value) { lastIntent = 'question'; lastFinished = null; dismissOffer(); }
  on = value;
  if (on) observeDraft();
  document.documentElement.toggleAttribute('data-redline-on', on);
  if (proxied) { try { sessionStorage.setItem('redline', on ? 'on' : ''); } catch {} }
  else call('editing', {value:on});
  hovered = null;
  if (on) getSelection().removeAllRanges(); else { message = ''; opened = Date.now() + 1200; setTimeout(fold, 1300); }
  update();
}

/* ------------------------------------------------------------ start */

function setVisible(value) {
  finish();
  visible = value;
  if (value) {
    mount();
    readTone();
    if (innerWidth <= 560) unfold(4000);
    update();
    document.fonts?.ready.then(update);
  } else {
    observer.disconnect();
    resizes.disconnect();
    outside.disconnect();
    watched = null;
    document.documentElement.removeAttribute('data-redline');
    on = panel = picking = composing = false;
    queue = null;
    dismissOffer();
    draft = null;
    noteBox.replaceChildren();
    lastIntent = 'question';
    document.documentElement.removeAttribute('data-redline-on');
    for (const run of runs) if (run.now && connected(run)) { put(run, null); run.parent.removeAttribute('data-redline-empty'); }
    CSS.highlights?.delete('redline-note'); CSS.highlights?.delete('redline-phrases'); phraseKey = '';
    host.remove();
  }
}

let watched = null, returned = 0, returning = 0;                // the body that is watched; when redline last had to put itself back
function mount() {
  const root = document.documentElement, {body} = document;
  // Pages may show their own switch for the editor (see [data-redline-toggle]) only while it is here.
  root.toggleAttribute('data-redline', true);
  root.toggleAttribute('data-redline-on', on);
  if (!host.isConnected) root.append(host);
  // In the top layer, a filter or an opacity on the whole page does not reach the interface.
  host.popover = 'manual';
  if (host.showPopover && !host.matches(':popover-open')) host.showPopover();
  if (body && watched !== body) {
    observer.disconnect();
    resizes.disconnect();
    observer.observe(watched = body, {childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['contenteditable']});
    resizes.observe(body);
  }
  outside.observe(root, {childList: true, attributes: true, attributeFilter: ['data-redline', 'data-redline-on']});
}
/** Some dev servers and routers rewrite the whole document, and take away what they do not know. */
function stay() {
  const root = document.documentElement;
  if (!visible || returning || host.isConnected && watched === document.body && root.hasAttribute('data-redline') && root.hasAttribute('data-redline-on') === on) return;
  const field = focused;
  const back = () => {
    returning = 0;
    returned = Date.now();
    if (!visible) return;
    mount();
    for (const [name, {observer}] of views) { observer.disconnect(); views.delete(name); }          // no button was in view meanwhile
    for (const el of shadow.querySelectorAll('[data-sure]')) watch(el);
    if (field?.isConnected && [null, document.body].includes(document.activeElement)) field.focus({preventScroll: true});
    later();
    update();
  };
  const wait = returned + 1000 - Date.now();                    // at most once a second, if a script insists
  if (wait > 0) returning = setTimeout(back, wait); else back();
}
const outside = new MutationObserver(stay);
let focused = null;                                             // what has the focus in the interface, until the end of the task that takes it away
shadow.addEventListener('focusin', event => { focused = event.target; });
shadow.addEventListener('focusout', event => {
  if (document.hasFocus()) setTimeout(() => { if (focused === event.target && shadow.activeElement !== focused) focused = null; });
});

const resizes = new ResizeObserver(() => { if (visible) { drawBars(); fold(); } });
const looks = new MutationObserver(() => setTimeout(() => visible && readTone(), 60));
looks.observe(document.documentElement, {attributes: true, attributeFilter: ['class', 'style', 'data-theme', 'data-mode', 'data-color-mode']});
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => visible && readTone());

let policy = 'auto', turn = 0, asking = 0;
async function measureDraft() {
  const article = document.querySelector('article,main') || document.body;
  const text = runs.filter(r => article.contains(r.parent) && !r.parent.closest('nav,header nav,footer,aside,form')).map(r => r.text).join('\n');
  const words = (text.match(/[\p{L}\p{N}]+(?:[’'-][\p{L}\p{N}]+)*/gu) || []).length;
  if (!words) return null;
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return {stamp:Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2,'0')).join(''), words};
}
function observeDraft() {
  const pagePath = path;
  sampleReady = measureDraft().catch(() => null);
  sampleReady.then(value => { if (value && path === pagePath) { sample = value; call('draft', {sample:value, path:pagePath}); } });
}
async function init(summoned = false) {
  const mine = ++turn;
  finish();
  if (visible) setVisible(false);
  path = location.pathname + location.search;
  lastFinished = inlineRun = null;
  known = new Map(); unbound.clear(); lost = []; adrift = []; past.length = future.length = 0; stamp = first = null; newer = false;
  sample = null; sampleReady = Promise.resolve(null); openedFrom = null;
  runs = scan(document.body); index();
  const article = isArticle();
  function attach(state) {
    policy = state.policy || policy;
    summoned ||= !!state.editing && !isApp();                   // editing follows the author through the site, not into its tools
    const wanted = proxied || policy === 'on' || policy !== 'off' && (article || summoned);
    if (!wanted) { if (visible) setVisible(false); return; }
    folder = state.folder || ''; recent = state.notes || []; firstTime = !!state.new;
    if (!visible) {
      on = !!state.editing;
      if (proxied) { try { on = sessionStorage.getItem('redline') === 'on'; } catch {} }
      document.documentElement.toggleAttribute('data-redline-on', on);
      setVisible(true);
      if (on) observeDraft();
    }
    absorb(state);
    update();
  }
  asking++;
  half = null;
  if (proxied) { try { const kept = JSON.parse(sessionStorage.getItem('redline-open')); if (kept?.path === path) half = kept; } catch {} }
  try {
    let here;
    for (let i = 0; i < 3 && (!here || here.offline); i++) here = await call('local');       // the worker can be slow to start on a busy computer
    for (const [id, text] of Object.entries(here.wordings || {})) if (!wordings.has(id)) wordings.set(id, {text, open:true});
    if (mine !== turn) return;
    half = here.open ?? half;
    if (half?.time < Date.now() - 10000) half = null;           // a block is opened again at once or not at all
    attach(here);
    resume();
    if (half) setTimeout(() => {
      if (mine !== turn || !half) return;
      if (half.note?.trim() && visible) { spare = half.note; say(tr('The passage of your note has changed. Its words are kept for your next note.'), 8000); }
      half = null;
    }, 5000);
    const state = await call('hello');
    if (mine !== turn) return;
    if (!state.offline && !state.refused) openedFrom = state.folder || '';
    attach(state);
    resume();
    const jump = /^#redline-note-(\d+)$/.exec(location.hash);
    if (jump && visible) {
      const run = runs.find(r => r.notes.some(c => c.id === Number(jump[1])));
      if (run) { reveal(run, 'instant'); openCard(run, true); }
    }
    if (on && sample) call('draft', {sample});
    setTimeout(look, 600);
  } finally { asking--; }
}

if (extension) chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message.op === 'status') return reply({visible, on});
  if (message.op === 'edit') { if (visible) edit(!on); else init(true).then(() => edit(true)); return; }
  if (message.op === 'synced') { jobs.then(() => beat(true)); return; }
  if (message.op === 'policy') { policy = message.value; init(); }
});
// Sites that change page without loading a new one, and pages that write their text with a script.
window.navigation?.addEventListener('navigatesuccess', () => { if (path !== location.pathname + location.search) setTimeout(init, 150); });
document.addEventListener('astro:page-load', () => { if (path !== location.pathname + location.search) init(); });
// Poll once a second during managed work. Keep the usual interval otherwise.
let tick = 0;
setInterval(() => {
  if (visible) stay();
  if (++tick % 3 === 0 || [...known.values()].some(c => c.state === 'assigned') ||
      queue?.items.some(c => c.state === 'assigned')) beat();
}, 1000);
// Nothing in the page changes before it has loaded: a framework compares its page with the one the server sent.
const idle = globalThis.requestIdleCallback ?? (job => setTimeout(job));
let started = false;
const begun = () => { if (!started) { started = true; start(); } };
if (document.readyState === 'complete') idle(begun, {timeout: 500});
else { addEventListener('load', () => idle(begun, {timeout: 500}), {once: true}); setTimeout(begun, 3000); }
function start() {
  init();
  if (!proxied) for (const wait of [1500, 4000, 10000]) setTimeout(() => { if (!asking && !visible && !known.size && policy === 'auto') { runs = scan(document.body); if (isArticle()) init(); } }, wait);
}
})();
