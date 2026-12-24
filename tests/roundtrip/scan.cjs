const { chromium } = require('playwright');
const fs = require('node:fs'), path = require('node:path');
const src = fs.readFileSync(path.join(process.env.REDLINE_EXTENSION, 'redline.js'), 'utf8');
function section(start, end) {
  const a = src.indexOf(start), b = src.indexOf(end, a);
  if (a < 0 || b < 0) throw Error('Cannot locate ' + start);
  return src.slice(a, b);
}

// Compile the original scanner and save payload in the same scope as the simulated edit.
const scanPage = `base => {
  ${section('const INLINE =', '/* ------------------------------------------------------------ differences')}
  ${section('const cut =', '\n')}
  ${section('const connected =', '\n')}
  ${section('function own(', '/** For one of several')}
  ${section('const BESIDE =', '/** Bring the helper')}
  const runs = scan(document.body), active = null;
  return runs.map(run => {
    const where = [];
    for (let el = run.parent; el !== document.body; el = el.parentElement)
      where.push(el.localName + [...el.parentElement.children].indexOf(el));
    const data = common(run);
    const n = base + run.index, position = Math.floor(n / 3) % 3;
    const words = run.segs.flatMap(([s, , atom], i) => atom ? [] :
      [...s.matchAll(/[\\p{L}\\p{N}][\\p{L}\\p{N}\\p{M}]*/gu)].map(m => [i, m.index, m[0].length]));
    if (!words.length) return {where, data};
    let op = ['replace', 'insert', 'remove'][n % 3];
    if (op === 'remove' && words.length === 1) op = 'replace';
    const [i, start, len] = words[[0, Math.floor(words.length / 2), words.length - 1][position]];
    const segs = structuredClone(run.segs), s = segs[i][0];
    const word = 'roundword' + String.fromCharCode(97+n%26, 97+Math.floor(n/26)%26, 97+Math.floor(n/676)%26);
    let at = start, end = start + len, value = word;
    if (op === 'insert') {
      if (position === 2) { at = end; value = ' ' + word; }
      else { end = at; value += ' '; }
    } else if (op === 'remove') {
      value = '';
      if (s[end] === ' ') end++;
      else if (s[at-1] === ' ') at--;
    }
    segs[i][0] = s.slice(0, at) + value + s.slice(end);
    data.after_segs = tidy(segs);
    data.after = plain(data.after_segs);
    return {where, data, edit: op + '-' + ['start', 'middle', 'end'][position]};
  });
}`;

async function main() {
  const root = process.argv[2], pages = JSON.parse(fs.readFileSync(0, 'utf8'));
  const browser = await chromium.launch({channel: process.env.CHANNEL});
  try {
    const page = await browser.newPage({serviceWorkers: 'block'});
    const origin = 'http://site.test';
    await page.route('**/*', route => {
      const req = route.request(), url = new URL(req.url());
      const rel = req.resourceType() === 'document' ? pages[url.pathname] :
        req.resourceType() === 'stylesheet' ? decodeURIComponent(url.pathname.slice(1)) : '';
      const file = rel && path.resolve(root, rel);
      if (url.origin !== origin || !file || !file.startsWith(root + path.sep) || !fs.existsSync(file)) return route.abort();
      return route.fulfill({path: file, headers: {'Content-Security-Policy': "script-src 'none'; frame-src 'none'"}});
    });
    let count = 0;
    const result = {};
    for (const url of Object.keys(pages)) {
      const response = await page.goto(origin + url);
      if (!response.ok()) throw Error(url);
      result[url] = await page.evaluate('(' + scanPage + ')(' + count + ')');
      count += result[url].length;
    }
    process.stdout.write(JSON.stringify(result));
  } finally { await browser.close(); }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
