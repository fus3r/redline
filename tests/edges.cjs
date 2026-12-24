// Odd markup, repeated text, the proxy, and other websites trying to reach the helper: node tests/edges.cjs [shots folder]
const {setup, freePort, browser, ui, press, pill, clickWord, retype, until} = require('./browser.cjs');
const {spawn} = require('child_process');
const http = require('http'), fs = require('fs'), path = require('path');
const shots = process.argv[2], PORT = freePort(), test = setup(), root = path.join(test.dir, 'project');
fs.cpSync(path.join(__dirname, 'site'), root, {recursive: true});
fs.writeFileSync(path.join(root, 'package.json'), '{}');
const redline = (...args) => test.redline(args, {cwd: root});
let bad = 0;
const check = (what, ok, more = '') => { if (!ok) bad++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : '  ' + JSON.stringify(more)}`); };
const ask = (port, {method = 'POST', url = '/api', headers = {}, body = '{"op":"hello","path":"/","origin":"http://localhost:1"}'} = {}) => new Promise(done => {
  const r = http.request({host: '127.0.0.1', port, method, path: url, headers: {'Content-Type': 'application/json', ...headers}}, got => { let s = ''; got.on('data', d => { s += d; }); got.on('end', () => done({status: got.statusCode, headers: got.headers, body: s})); });
  r.on('error', e => done({status: 0, body: String(e)}));
  r.end(method === 'POST' ? body : undefined);
});

(async () => {
  // As python3 -m http.server does, without its look-up of a name, which takes half a minute on some Macs.
  const serve = `import http.server as h, socketserver as s; s.TCPServer.allow_reuse_address = True; s.ThreadingTCPServer(("127.0.0.1", ${PORT}), h.SimpleHTTPRequestHandler).serve_forever()`;
  const start = () => spawn('python3', ['-c', serve], {cwd: root, stdio: 'ignore'});
  let site = start();
  const context = await browser({extension: test.extension, width: 1000}), page = await context.newPage(), errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  const shot = name => shots && page.screenshot({path: path.join(shots, name + '.png')});
  const html = selector => page.evaluate(s => document.querySelector(s).innerHTML, selector);
  const texts = selector => page.evaluate(s => [...document.querySelectorAll(s)].map(e => e.textContent), selector);
  const wait = ms => page.waitForTimeout(ms), away = async () => { await page.mouse.click(990, 420); await wait(250); };
  const url = `http://127.0.0.1:${PORT}/article.html`;
  try {
    await wait(400);
    await page.goto(url); await wait(800);
    await press(page, 'pill', 'Edit');
    const box = await page.evaluate(() => document.querySelector('#rich').getBoundingClientRect().height);
    const rich = await html('#rich');
    await clickWord(page, '#rich', 'counted');
    check('opening a block does not move the text', await until(async () => Math.abs(await page.evaluate(() => document.querySelector('#rich').getBoundingClientRect().height) - box) < 1));
    await shot('cream');
    await page.keyboard.press('Escape'); await wait(100);
    check('Escape leaves the page as it was', await until(async () => (await html('#rich')) === rich), await html('#rich'));
    await retype(page, '#rich', 'counted', 'found'); await away();
    check('sup, links, code, formula and special spaces survive', await until(async () => (await html('#rich')) === rich.replace('counted', 'found').replace(/\n\s+/g, ' ')), await html('#rich'));
    await retype(page, '#rich em', 'survey', 'count'); await away();
    check('emphasis inside a link survives', await until(async () => (await html('#rich')).includes('title="Elsewhere">second <em>count</em></a>')), await html('#rich'));
    await retype(page, '#outer', 'obvious', 'first'); await away();
    check('words before a nested list', await until(async () => /^\s*The first place to look\s*<ul><li>the last row/.test(await html('#outer'))), await html('#outer'));
    await clickWord(page, 'main p', 'for a year.'); await page.keyboard.press('End'); await page.keyboard.press('Enter'); await page.keyboard.type('Then somebody does.'); await away();
    check('Enter starts a paragraph', await until(async () => (await html('main p:nth-of-type(2)')).endsWith('for a year.<br><br>Then somebody does.')), await html('main p:nth-of-type(2)'));
    await clickWord(page, '#last', 'This'); await page.keyboard.press('ControlOrMeta+a'); await page.keyboard.press('Backspace'); await away();
    check('a paragraph can be removed', await until(async () => (await texts('#last'))[0] === ''), await html('#last')); await shot('removed');
    await retype(page, '.twice', 'It should be noted that the', 'The', {nth: 1}); await away();
    const twice = ['It should be noted that the total was checked by hand.', 'The total was checked by hand.', 'It should be noted that the total was checked by hand.'];
    check('one of three equal paragraphs', await until(async () => JSON.stringify(await texts('.twice')) === JSON.stringify(twice)), await texts('.twice'));
    await page.reload(); await wait(900);
    check('the same one after a reload', await until(async () => JSON.stringify(await texts('.twice')) === JSON.stringify(twice)), await texts('.twice'));
    check('all wordings after a reload', await until(async () => (await html('#rich')).includes('found') && (await html('#rich')).includes('<em>count</em>') && (await texts('#last'))[0] === '' && (await texts('#outer'))[0].includes('first place')), await html('#rich'));
    await press(page, 'pill', 'Send'); await until(async () => !/Send|Saving/.test(await pill(page))); await wait(400);

    const sent = () => JSON.parse(redline('--json')).changes, find = word => list.find(c => c.before.includes(word));
    let list; await until(async () => (list = sent()).length === 5);
    check('the agent is told which of the three', find('checked by hand')?.same_text_on_page?.this_is_number === 2, list);
    check('its place in the source is the second', find('checked by hand')?.source.places[0].line === 25, find('checked by hand')?.source.places.map(p => p.line));
    check('formula and links as Markdown', find('1er of May')?.after_markdown?.includes('<sup>er</sup>') && find('1er of May').after_markdown.includes('[second *count*](/other.html)') && find('1er of May').after.includes('$x^2$'), find('1er of May')?.after_markdown);
    const file = path.join(root, 'article.html'), lines = fs.readFileSync(file, 'utf8').split('\n');
    lines[24] = lines[24].replace('It should be noted that the', 'The');
    fs.writeFileSync(file, lines.join('\n'));
    await wait(4500);
    check('applied in the source: marked by itself, only that one', await until(async () => { const left = sent(); return left.length === list.length - 1 && !left.some(c => c.before.includes('checked by hand')); }), sent().map(c => c.before.slice(0, 30)));
    await wait(200); await page.reload(); await wait(900);
    check('nothing shown twice after that', await until(async () => JSON.stringify(await texts('.twice')) === JSON.stringify(twice)), await texts('.twice'));
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/<p id="last">.*<\/p>\n/, '')); await wait(4500);
    check('a removed paragraph is applied when it is gone', await until(async () => !sent().some(c => c.after === '')), sent().map(c => c.after));
    fs.cpSync(path.join(__dirname, 'site/article.html'), file);
    const before = errors.length;

    // pages where it must stay silent, and the switch for a site
    await press(page, 'pill', 'Done');
    await page.goto(`http://127.0.0.1:${PORT}/other.html`); await wait(900);
    check('silent on a page that is not an article', await until(async () => !(await ui(page)).present));
    const worker = context.serviceWorkers()[0];
    const id = new URL(worker.url()).host, popup = await context.newPage();
    check('the extension keeps its fixed id', await until(async () => /^[a-p]{32}$/.test(id)));
    await page.bringToFront();
    const policy = (value, p = '/other.html') => worker.evaluate(([value, origin, path]) => box.call({op: 'policy', value, path, origin}), [value, `http://127.0.0.1:${PORT}`, p]);
    await policy('on'); await page.reload(); await wait(900);
    check('on for every page of the site', await until(async () => (await ui(page)).present));
    await policy('off'); await page.goto(url); await wait(900);
    check('off for the site', await until(async () => !(await ui(page)).present));
    await policy('auto'); await page.goto(`http://localhost:${PORT}/article.html`); await wait(900);
    check('localhost and 127.0.0.1 are one site', await until(async () => (await html('#rich')).includes('found')), await html('#rich'));
    await popup.close();

    // other websites
    const state = JSON.parse(fs.readFileSync(path.join(test.extension, 'connection.json'), 'utf8')), {port, key} = state;
    const good = {'X-Redline-Key': key};
    check('the secret opens the helper', await until(async () => (await ask(port, {headers: good})).status === 200), await ask(port, {headers: good}));
    for (const [what, options] of Object.entries({
      'no secret': {}, 'a wrong secret': {headers: {'X-Redline-Key': 'x'}}, 'another site with the secret': {headers: {...good, Origin: 'https://example.com'}},
      'another extension': {headers: {...good, Origin: 'chrome-extension://' + 'a'.repeat(32)}}, 'another host name (rebinding)': {headers: {...good, Host: `evil.example:${port}`}}, 'a preflight': {method: 'OPTIONS', headers: {Origin: 'https://example.com', 'Access-Control-Request-Headers': 'x-redline-key'}},
    })) { const got = await ask(port, options); check(`refused: ${what}`, await until(async () => got.status === 403 && !Object.keys(got.headers).some(h => h.startsWith('access-control'))), got); }
    check('data folder is private', await until(async () => (fs.statSync(test.env.REDLINE_HOME).mode & 0o777) === 0o700 && (fs.statSync(path.join(test.env.REDLINE_HOME, 'redline.db')).mode & 0o777) === 0o600 && (fs.statSync(path.join(test.extension, 'connection.json')).mode & 0o777) === 0o600));

    // the proxy, in a browser without the extension
    const address = redline('open', '--print', `127.0.0.1:${PORT}/article.html`).trim(), own = new URL(address);
    check('redline open gives an address of its own', await until(async () => /^http:\/\/127\.0\.0\.1:\d+\/article\.html#redline=[\w-]{40,}$/.test(address)), address);
    const other = await browser({}), tab = await other.newPage();
    tab.on('pageerror', e => errors.push('proxy: ' + e));
    await tab.goto(address); await tab.waitForTimeout(1000);
    check('proxy: same wordings, strict page policy', await until(async () => (await tab.evaluate(() => document.querySelector('#rich').innerHTML)).includes('found') && (await ui(tab)).present), await pill(tab));
    if (!/Done/.test(await pill(tab))) await press(tab, 'pill', 'Edit');
    await retype(tab, 'h2', 'hide', 'sleep'); await tab.keyboard.press('Enter'); await tab.waitForTimeout(400);
    check('proxy: an edit is saved', await until(async () => /saved here/.test(await pill(tab)) && JSON.parse(redline('--json', '--unsent')).changes.some(c => c.after === 'Where they sleep')), await pill(tab));
    check('proxy: the page is not told the secret', await until(async () => await tab.evaluate(() => !document.documentElement.outerHTML.match(/data-redline="[^"]/))));
    check('proxy: no secret, no answer', await until(async () => (await ask(+own.port, {url: '/__redline/api', headers: {Origin: own.origin}})).status === 403));
    await other.route('http://evil.example/**', route => route.fulfill({contentType: 'text/html', body: '<h1>evil</h1>'}));
    const evil = await other.newPage(); await evil.goto('http://evil.example/');
    const tried = await evil.evaluate(async ([helper, proxy]) => {
      const out = {};
      const attempt = async (name, url, options) => { try { const r = await fetch(url, options); out[name] = r.type === 'opaque' ? 'opaque' : await r.text(); } catch (e) { out[name] = 'blocked'; } };
      await attempt('read the proxied page', proxy + '/article.html');
      await attempt('call the helper', helper + '/api', {method: 'POST', headers: {'Content-Type': 'application/json', 'X-Redline-Key': 'x'}, body: '{}'});
      await attempt('call the helper blindly', helper + '/api', {method: 'POST', mode: 'no-cors', body: '{"op":"send","path":"/"}'});
      await attempt('call the proxy blindly', proxy + '/__redline/api', {method: 'POST', mode: 'no-cors', body: '{"op":"send","path":"/article.html"}'});
      return out;
    }, [`http://127.0.0.1:${port}`, own.origin]);
    check('a foreign website reads nothing', await until(async () => Object.values(tried).every(v => v === 'blocked' || v === 'opaque')), tried);
    check('and sends nothing', await until(async () => JSON.parse(redline('--json', '--unsent')).changes.some(c => c.after === 'Where they sleep' && c.state === 'saved')));
    await tab.bringToFront(); await tab.goto('about:blank'); await tab.goto(own.origin + '/article.html#redline=x'); await tab.waitForTimeout(800);
    if (!/Done/.test(await pill(tab))) await press(tab, 'pill', 'Edit');
    await retype(tab, 'h2', 'sleep', 'rest'); await tab.keyboard.press('ControlOrMeta+Enter');
    check('proxy: a link with a key of its own does not lock the page', await until(async () => JSON.parse(redline('--json', '--unsent')).changes.some(c => c.after === 'Where they rest')), await pill(tab));
    await other.close();

    // the server of the page stops while its owner goes on, and starts again
    await page.bringToFront(); if (!/Done/.test(await pill(page))) await press(page, 'pill', 'Edit');
    site.kill(); await new Promise(done => site.once('exit', done)); await wait(1200);
    await retype(page, 'h1', 'field', 'pocket'); await page.keyboard.press('Enter');
    const title = () => JSON.parse(redline('--json', '--unsent')).changes.find(c => c.after.includes('pocket'));
    check('an edit made while the server is down keeps its project', await until(async () => title()?.source.places.length === 1), title() ?? await pill(page));
    site = start(); await until(async () => (await ask(PORT, {method: 'GET', url: '/article.html'})).status === 200); await page.reload(); await wait(900);
    check('and can be written once it is back', await until(async () => /Apply/.test(await pill(page))), await pill(page));
    check('no error on the pages', await until(async () => errors.length === before && !errors.length), errors);
  } catch (e) { bad++; console.log('STOP', e.message.split('\n').slice(0, 2).join(' ')); }
  await context.close(); site.kill(); test.end();
  console.log(bad ? `${bad} failed` : 'all passed');
  process.exit(bad ? 1 : 0);
})();
