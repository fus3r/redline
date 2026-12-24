// Pages that change by themselves, pages with little text, the popup, undo by keyboard, and parts a site keeps to itself.
const {setup, browser, ui, press, pill, retype, until} = require('./browser.cjs');
const http = require('http'), fs = require('fs'), path = require('path');
let bad = 0;
const check = (what, ok, more = '') => { if (!ok) bad++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok || more === '' ? '' : '  ' + JSON.stringify(more).slice(0, 300)}`); };
const prose = n => `<p id="p${n}">Paragraph ${n} keeps enough plain words, one sentence after another, for the page to count as an article. It says nothing else, and it says it calmly.</p>`;
const pages = {
  '/article.html': `<main><h1>A page that moves</h1><p id="live">The first wording comes from the server.</p>${[1, 2, 3, 4, 5, 6, 7, 8].map(prose).join('')}
    <h2 id="signed">A signed heading<a class="headerlink" href="#signed">¶</a></h2>
    <div data-redline-ignore><p id="tool">These words belong to a tool of the site.</p></div></main>
    <script>setTimeout(() => { live.textContent = 'The second wording comes from a script.'; }, 600);</script>`,
  '/index.html': '<main><h1>Home</h1><p id="line">A short line.</p><a href="/other.html">Other</a></main>',
  '/tool.html': '<main><h1>Queue</h1><p>Three jobs are waiting.</p><button>Run</button><button>Stop</button><input></main>',
  '/other.html': '<main><h1>Other</h1><p id="line">Another short line.</p></main>',
};
(async () => {
  const test = setup(), root = path.join(test.dir, 'project');
  fs.mkdirSync(root);
  for (const [name, body] of Object.entries(pages)) fs.writeFileSync(path.join(root, name), `<!doctype html><html lang="en"><title>Test</title>${body}</html>`);
  const site = http.createServer((req, res) => {
    const file = path.join(root, req.url);
    res.writeHead(fs.existsSync(file) ? 200 : 404, {'Content-Type': 'text/html; charset=utf-8'}); res.end(fs.existsSync(file) ? fs.readFileSync(file) : '');
  });
  await new Promise(done => site.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${site.address().port}`;
  test.redline(['map', base + '/', root], {cwd: root});
  const context = await browser({extension: test.extension, width: 1100}), page = await context.newPage(), errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  // The popup opened as a page: it is told which tab the author was looking at.
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const popup = async () => {
    const view = await context.newPage();
    await view.addInitScript(() => { const all = chrome.tabs.query.bind(chrome.tabs); chrome.tabs.query = async () => all({url: 'http://127.0.0.1/*'}); });
    await view.goto(await worker.evaluate(() => chrome.runtime.getURL('popup.html')));
    await until(async () => await view.locator('#choice').isVisible());
    return view;
  };
  try {
    await page.goto(base + '/article.html');
    await until(async () => /second/.test(await page.locator('#live').textContent()));
    await page.waitForTimeout(700);
    await press(page, 'pill', 'Edit');
    await retype(page, '#live', 'second', 'final');
    check('a paragraph rewritten by a script opens with its present words', await page.locator('#live').textContent() === 'The final wording comes from a script.', await page.locator('#live').textContent());
    await page.keyboard.press('Escape');
    await page.locator('#tool').click(); await page.waitForTimeout(200);
    check('a part marked data-redline-ignore cannot be edited', !await page.locator('[data-redline-active]').count());

    const article = path.join(root, 'article.html'), first = fs.readFileSync(article, 'utf8');
    const p1 = () => page.locator('#p1').textContent(), has = words => until(() => fs.readFileSync(article, 'utf8').includes(words));
    await retype(page, '#p1', 'plain', 'simple'); await page.keyboard.press('ControlOrMeta+Enter');
    check('⌘↩ writes a passage', await has('enough simple words'), await pill(page)); await page.waitForTimeout(400);
    await page.keyboard.press('ControlOrMeta+z');
    check('⌘Z takes the last write back out of the file', await until(() => fs.readFileSync(article, 'utf8') === first));
    check('and the page shows the old words', await until(async () => /enough plain words/.test(await p1())), await p1());
    await page.waitForTimeout(300); await page.keyboard.press('ControlOrMeta+Shift+z');
    check('with Shift it is written again', await has('enough simple words') && await until(async () => /enough simple words/.test(await p1())), await p1());
    await page.reload(); await until(async () => /applied/.test(await pill(page))); await page.waitForTimeout(500);
    await page.keyboard.press('ControlOrMeta+z');
    check('⌘Z still knows it after a reload', await until(() => fs.readFileSync(article, 'utf8') === first) && await until(async () => /enough plain words/.test(await p1())), [await pill(page), await p1()]);
    check('nothing is left to send or apply', !/saved|Apply|Send/.test(await pill(page)), await pill(page));
    await page.waitForTimeout(300); await retype(page, '#p1', 'plain', 'short'); await page.keyboard.press('ControlOrMeta+Enter');
    check('the same words can be edited again after that', await has('enough short words'), await pill(page));
    await retype(page, '#signed', 'signed', 'linked'); await page.keyboard.press('ControlOrMeta+Enter');
    check('a permalink sign is not part of its heading', await has('>A linked heading<a class="headerlink" href="#signed">¶</a></h2>'), await pill(page));
    check('and stays on the page', await page.locator('#signed a.headerlink').count() === 1);
    await press(page, 'pill', 'Done');

    await page.goto(base + '/index.html'); await page.waitForTimeout(1200);
    check('redline stays off a page with little text', !(await ui(page)).present);
    let view = await popup();
    check('the popup says so', /little text/.test(await view.locator('#note').textContent()), await view.locator('#note').textContent());
    await page.bringToFront();
    await view.locator('#edit').click();
    check('Edit this page starts the editor there', await until(async () => await page.locator('html[data-redline-on]').count() === 1));
    await page.goto(base + '/tool.html'); await page.waitForTimeout(1200);
    check('editing does not follow into a tool of the site', !(await ui(page)).present);
    await page.goto(base + '/other.html');
    check('and editing goes on to the next page of the site', await until(async () => await page.locator('html[data-redline-on]').count() === 1));
    await retype(page, '#line', 'short', 'brief'); await page.keyboard.press('ControlOrMeta+Enter');
    check('where an edit reaches the file', await until(() => fs.readFileSync(path.join(root, 'other.html'), 'utf8').includes('Another brief line.')));
    view = await popup();
    check('the popup then offers to stop', await view.locator('#edit').textContent() === 'Stop editing');
    await view.locator('#key input').check(); await view.close();
    check('and keeps the ⌘A option', await worker.evaluate(async () => (await chrome.storage.local.get('apply-key'))['apply-key']) === true);
    check('no page errors', errors.length === 0, errors);
  } catch (e) { bad++; console.log('FAIL threw', e); }
  await context.close(); site.close(); test.end();
  console.log(bad ? `${bad} failed` : 'all passed');
  process.exit(bad ? 1 : 0);
})();
