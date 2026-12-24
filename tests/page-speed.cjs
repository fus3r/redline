// What redline costs a page: node tests/page-speed.cjs [blocks]. Loads the same page with and without the extension.
const {setup, browser, press, retype} = require('./browser.cjs');
const http = require('http'), fs = require('fs'), path = require('path');
const blocks = Number(process.argv[2] || 2000);
const sentence = n => `Paragraph ${n} explains how a small change to <a href="#p${n}">one sentence</a> reaches the file it came from, <em>without</em> touching the rest of the page.`;
const body = Array.from({length: blocks}, (_, n) => n % 12 ? `<p id="p${n}">${sentence(n)}</p>` : `<h2>Section ${n / 12}</h2>`).join('\n');
const html = `<!doctype html><html lang="en"><title>Long page</title><style>main{max-width:640px;margin:auto}</style><main><p id="clock">0</p>${body}</main>
<script>if (location.search === '?clock') setInterval(() => { clock.textContent = +clock.textContent + 1; }, 500);</script></html>`;

(async () => {
  const test = setup(), root = path.join(test.dir, 'project');
  fs.mkdirSync(root); fs.writeFileSync(path.join(root, 'index.html'), html); fs.writeFileSync(path.join(root, 'package.json'), '{}');
  const site = http.createServer((q, r) => { r.setHeader('Content-Type', 'text/html'); r.end(html); });
  await new Promise(done => site.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${site.address().port}/`;
  test.redline(['map', base, root], {cwd: root});
  const result = {};
  await Promise.all([['without', undefined], ['with', test.extension]].map(async ([name, extension]) => {
    const context = await browser({extension, width: 1200});
    const page = await context.newPage(), cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');
    const busy = async () => { const {metrics} = await cdp.send('Performance.getMetrics'); return metrics.find(m => m.name === 'TaskDuration').value * 1000; };
    const during = async act => { const from = await busy(); await act(); return Math.round(await busy() - from); };
    const out = result[name] = {};
    out.load = await during(async () => { await page.goto(base); await page.waitForTimeout(5000); });
    out.scroll = await during(async () => { for (let i = 0; i < 60; i++) { await page.mouse.wheel(0, 240); await page.waitForTimeout(16); } });
    out.idle = await during(() => page.waitForTimeout(6000));
    if (extension) {
      await page.evaluate(() => scrollTo(0, 0));
      await press(page, 'pill', 'Edit');
      out.type = await during(async () => { await retype(page, '#p1', 'small', 'tiny but measurable'); });
      await page.keyboard.press('Escape');
    }
    await page.goto(base + '?clock'); await page.waitForTimeout(5000);
    out.changing = await during(() => page.waitForTimeout(6000));
    await context.close();
  }));
  site.close(); test.end();
  console.log(`${blocks} blocks, main thread busy (ms)`);
  console.table(result);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
