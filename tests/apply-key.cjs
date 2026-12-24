// The popup's option: ⌘A saves and applies while typing, after ⌘S and while Apply shows. Elsewhere, and by default, it selects all.
// Run with the browser suite (npm run test:browser): its own helper, data and copy of the extension.
const {setup, browser, ui, press, retype, clickWord, SLOW} = require('./browser.cjs');
const http = require('http'), fs = require('fs'), path = require('path');
const test = setup(), root = path.join(test.dir, 'project');
fs.cpSync(path.join(__dirname, 'site'), root, {recursive: true});
fs.writeFileSync(path.join(root, 'package.json'), '{}');
const redline = (...args) => test.redline(args, {cwd: root});
let bad = 0;
const check = (what, ok, more = '') => { if (!ok) bad++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok || !more ? '' : '  ' + JSON.stringify(more).slice(0, 300)}`); };
const file = path.join(root, 'article.html'), read = () => fs.readFileSync(file, 'utf8');
const within = (el, anc) => { for (let e = el; e; e = e.parent) if (e === anc) return true; return false; };
(async () => {
  const site = http.createServer((req, res) => {
    const f = path.join(root, req.url.split('?')[0]);
    if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'}); res.end(fs.readFileSync(f));
  });
  await new Promise(done => site.listen(0, '127.0.0.1', done));
  const PORT = site.address().port;
  redline('map', `http://localhost:${PORT}/`, root);
  const context = await browser({extension: test.extension, width: 1100}), page = await context.newPage(), errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  const wait = ms => page.waitForTimeout(ms);
  const timeToFile = async (ok, limit = 10000 * SLOW) => { const t = Date.now(); while (Date.now() - t < limit) { if (ok(read())) return Date.now() - t; await new Promise(r => setTimeout(r, 5)); } return null; };
  const editing = () => page.evaluate(() => !!document.querySelector('[data-redline-active]'));
  const offerShown = async () => {
    const now = await ui(page), tb = now.all.find(e => e.attrs.role === 'toolbar');
    return !!(tb && now.all.find(e => e.name === 'button' && e.text === 'Apply' && within(e, tb)));
  };
  const times = {};
  try {
    await page.goto(`http://localhost:${PORT}/article.html`); await wait(900);
    await press(page, 'pill', 'Edit');

    // Off by default: ⌘A selects the block being typed in and writes nothing.
    await retype(page, 'p', 'readily', 'quickly');
    await page.keyboard.press('ControlOrMeta+a'); await wait(700);
    check('by default ⌘A selects the block and writes nothing', !read().includes('quickly') && (await editing()) && await page.evaluate(() => getSelection().toString().includes('quickly')));
    // Escape sends the note words away when they are there, then cancels the edit.
    for (let i = 0; i < 2 && await editing(); i++) { await page.keyboard.press('Escape'); await wait(200); }
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    await worker.evaluate(() => chrome.storage.local.set({'apply-key': true})); await wait(200);

    // 1. Typing, then ⌘A at once: saved and written, and the block closes.
    await retype(page, 'p', 'readily', 'easily');
    let t = Date.now(); await page.keyboard.press('ControlOrMeta+a');
    let ms = await timeToFile(s => s.includes('far more easily than')); times.whileTyping = ms === null ? null : Date.now() - t;
    check('⌘A while typing saves and applies', ms !== null);
    await wait(200);
    check('and the block is no longer being edited', !(await editing()));

    // 2. ⌘S first (the block stays open), then ⌘A.
    await retype(page, 'p', 'ledger', 'book'); await page.keyboard.press('ControlOrMeta+s'); await wait(400);
    check('⌘S keeps the block open and writes nothing', (await editing()) && read().includes('one ledger to the next'));
    t = Date.now(); await page.keyboard.press('ControlOrMeta+a');
    ms = await timeToFile(s => s.includes('one book to the next')); times.afterSave = ms === null ? null : Date.now() - t;
    check('⌘A after ⌘S applies', ms !== null);

    // 3. Enter saves and shows Apply beside the words; ⌘A then applies.
    await wait(300);
    await retype(page, 'p', 'clerk', 'scribe'); await page.keyboard.press('Enter');
    let shown = false; for (let i = 0; i < 60 && !shown; i++) { shown = await offerShown(); if (!shown) await wait(50); }
    check('Apply shows beside the words after Enter', shown);
    t = Date.now(); await page.keyboard.press('ControlOrMeta+a');
    ms = await timeToFile(s => s.includes('A scribe copies')); times.fromOffer = ms === null ? null : Date.now() - t;
    check('⌘A while Apply shows applies', ms !== null);

    // 4. A block opened and not changed: ⌘A still selects all of it, and nothing is written.
    await wait(300);
    const before = read();
    await clickWord(page, 'p', 'neighbours'); await wait(200);
    await page.keyboard.press('ControlOrMeta+a'); await wait(300);
    const sel = await page.evaluate(() => { const s = getSelection(), box = document.querySelector('[data-redline-active]'); return {text: s.toString().trim(), block: box && box.textContent.trim()}; });
    check('in an unchanged block ⌘A selects the whole block', sel.block && sel.text === sel.block, sel);
    await wait(500);
    check('and writes nothing', read() === before);
    await page.keyboard.press('Escape'); await wait(200);

    // 5. ⌃A on a Mac is "start of line" in text: it must not apply.
    if (process.platform === 'darwin') {
    await retype(page, 'p', 'slowly', 'gently');
    await page.keyboard.press('Control+a'); await wait(900);
    check('⌃A on a Mac does not apply', read().includes('aloud, slowly,') && (await editing()));
    await page.keyboard.press('Escape'); await wait(300);
    check('and Escape still cancels that edit', !(await page.evaluate(() => document.body.innerText.includes('gently'))));
    }

    check('no page errors', errors.length === 0, errors);
    console.log('times (ms):', JSON.stringify(times));
  } catch (e) { bad++; console.log('FAIL threw', e); }
  await context.close();
  test.end();
  console.log(bad ? `${bad} failed` : 'all passed');
  process.exit(bad ? 1 : 0);
})();
