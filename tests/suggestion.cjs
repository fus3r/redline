// The owner's own words, typed into a suggestion, are never lost and never replaced by the agent's.
const fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const {setup, browser, ui, press, pill, until} = require('./browser.cjs');
let failed = 0;
const check = (ok, words, seen = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${words}${ok || seen === '' ? '' : ` (${seen})`}`); if (!ok) failed++; };

(async () => {
  const local = setup(), folder = path.join(local.dir, 'project');
  fs.cpSync(path.join(__dirname, 'site'), folder, {recursive: true});
  const site = http.createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.end(fs.readFileSync(path.join(folder, 'article.html'))); });
  await new Promise(done => site.listen(0, '127.0.0.1', done));
  const context = await browser({extension: local.extension, width: 1200, height: 700});
  try {
    const url = `http://127.0.0.1:${site.address().port}/article.html`;
    const cli = (...args) => local.redline(args, {cwd: folder});
    cli('map', url, folder);
    const page = await context.newPage(); await page.goto(url);
    await until(async () => (await ui(page)).present);
    // One reading of the interface at a time: a second one gives every element a new number.
    const inCard = async test => { const now = await ui(page), el = now.all.find(el => test(el) && within(el, 'card')); return el && {el, centre: async () => { const b = await now.box(el); return [b.x + b.width / 2, b.y + b.height / 2]; }, sheet: async () => now.box(el)}; };
    const within = (el, cls) => { for (let e = el; e; e = e.parent) if ((e.attrs.class ?? '').split(' ').includes(cls)) return true; return false; };
    const field = () => inCard(el => el.name === 'textarea' && !('hidden' in el.attrs));
    const typed = async () => {
      const found = await field(); if (!found) return null;
      const {object} = await page.cdp.send('DOM.resolveNode', {nodeId: found.el.id});
      return (await page.cdp.send('Runtime.callFunctionOn', {objectId: object.objectId, functionDeclaration: 'function () { return this.value; }', returnByValue: true})).result.value;
    };
    const heading = text => page.evaluate(text => { const el = [...document.querySelectorAll('h2')].find(h => h.textContent === text); el.scrollIntoView({block: 'center', behavior: 'instant'}); const b = el.getBoundingClientRect(); return [b.left, b.top + b.height / 2]; }, text);
    const open = async () => { await press(page, 'pill', /Wording to review/); await press(page, 'list', 'View reply'); await until(async () => (await ui(page)).list('card').length); await page.waitForTimeout(400); };
    const reword = async words => {                              // by hand: the button, then the keyboard
      if (!await field()) await press(page, 'card', 'Edit wording');
      await page.mouse.click(...await (await field()).centre()); await page.keyboard.press('ControlOrMeta+a'); await page.keyboard.type(words); await page.waitForTimeout(150);
    };
    const suggest = (from, to) => cli('propose', url, from, to);
    const kept = async words => { if (await typed() === words) return true; await page.mouse.move(700, 650); await page.waitForTimeout(400); if (!(await ui(page)).list('card').length) await open(); return await typed() === words; };

    suggest('What to do', 'What happens next');
    await until(async () => /Wording to review/.test(await pill(page)));

    await open(); await reword('Next moves');
    await page.mouse.move(800, 400); await page.mouse.wheel(0, 160); await page.waitForTimeout(500);
    check(await kept('Next moves'), 'scrolling the page keeps the words being typed', await typed());

    await reword('Next steps'); await page.setViewportSize({width: 1100, height: 680}); await page.waitForTimeout(500);
    check(await kept('Next steps'), 'resizing the window keeps them', await typed());

    await reword('Next of all'); await page.mouse.click(1050, 300); await page.waitForTimeout(500);
    check(await kept('Next of all'), 'a click elsewhere on the page keeps them', await typed());

    await page.reload(); await until(async () => /Wording to review/.test(await pill(page)));
    const [left, at] = await heading('What to do'); await page.waitForTimeout(400);
    await page.mouse.move(left - 13, at, {steps: 4}); await until(async () => (await ui(page)).list('card').length);
    const sheet = await (await inCard(el => (el.attrs.class ?? '').split(' ').includes('card'))).sheet(); await page.mouse.move(sheet.x + sheet.width - 12, at, {steps: 4});
    await reword('What comes next'); await page.mouse.move(900, 640, {steps: 6}); await page.waitForTimeout(900);
    check(await typed() === 'What comes next', 'the card stays open when the mouse leaves it in mid-sentence', await typed());
    await page.reload(); await until(async () => /Wording to review/.test(await pill(page)));
    await open(); check(await typed() === 'What comes next', 'the words are there after the page reloads', await typed());
    await reword('What comes next');
    await page.keyboard.press('Escape'); await page.waitForTimeout(200);
    const aside = await inCard(el => el.name === 'ins');
    check(!await field() && aside?.el.text === 'happens next', 'Esc shows the suggestion again', aside?.el.text);
    await press(page, 'card', 'Edit wording'); check(await typed() === 'What comes next', 'Edit wording brings the words back', await typed());
    await reword(' '); await page.keyboard.press('Enter'); await page.waitForTimeout(400);
    check(!!await field() && JSON.parse(cli('--json')).changes.every(c => c.before !== 'What to do'), 'an empty wording is not sent');
    await reword('What comes next');

    const main = await inCard(el => el.name === 'button' && (el.attrs.class ?? '').split(' ').includes('main'));
    console.log(`     the blue button says “${main.el.text}”`);
    await page.mouse.click(...await main.centre());
    const sent = await until(() => JSON.parse(cli('--json')).changes.find(c => c.before === 'What to do'));
    check(sent?.after === 'What comes next', 'the blue button sends the words the owner typed', `sent “${sent?.after}”`);

    await until(async () => !/Wording to review/.test(await pill(page)));
    cli('done', String(sent.id));
    suggest('Where they hide', 'Where errors hide');
    await until(async () => /Wording to review/.test(await pill(page)));
    await open(); await press(page, 'card', 'Accept');
    const plain = await until(() => JSON.parse(cli('--json')).changes.find(c => c.before === 'Where they hide'));
    check(plain?.after === 'Where errors hide', 'without rewording, Accept still sends the suggestion', `sent “${plain?.after}”`);
  } finally { await context.close(); await new Promise(done => site.close(done)); local.end(); }
  if (failed) process.exitCode = 1;
})().catch(error => { console.error(error); process.exitCode = 1; });
