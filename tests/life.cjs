// What happens around an edit: helper stopped, agent answers in the wrong order, page changed without a reload, addresses. node tests/life.cjs
const {setup, freePort, browser, ui, press, pill, clickWord, retype, until} = require('./browser.cjs');
const {spawn} = require('child_process');
const http = require('http'), fs = require('fs'), path = require('path');
const PORT = freePort(), test = setup(), root = path.join(test.dir, 'project');
fs.cpSync(path.join(__dirname, 'site'), root, {recursive: true});
fs.writeFileSync(path.join(root, 'package.json'), '{}');
const redline = (...args) => test.redline(args, {cwd: root}), open = (...more) => JSON.parse(redline('--json', ...more));
let bad = 0;
const check = (what, ok, more = '') => { if (!ok) bad++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : '  ' + JSON.stringify(more)}`); };

(async () => {
  // a small site with a live socket, answering on 127.0.0.1 and on [::1]
  const serve = (req, res) => {
    const file = path.join(root, req.url.split('?')[0]);
    if (req.url === '/moved') { res.writeHead(302, {Location: `http://127.0.0.1:${PORT}/article.html`}); return res.end(); }
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Access-Control-Allow-Origin': '*'}); res.end(fs.readFileSync(file));
  };
  const upgrade = (req, socket) => { socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nhello ' + req.headers.host); socket.on('data', d => socket.write('echo ' + d)); socket.on('error', () => {}); };
  const servers = ['127.0.0.1', '::1'].map(host => http.createServer(serve).on('upgrade', upgrade).listen(PORT, host));
  redline('map', `http://localhost:${PORT}/`, root);
  const context = await browser({extension: test.extension, width: 1100}), page = await context.newPage();
  const wait = ms => page.waitForTimeout(ms), away = async () => { await page.mouse.click(1090, 420); await wait(300); };
  const text = s => page.evaluate(s => document.querySelector(s).textContent, s), list = async () => (await ui(page)).list('panel')[0]?.text ?? '';
  try {
    for (const host of [`[::1]:${PORT}`, `docs.localhost:${PORT}`, `localhost:${PORT}`]) {
      await page.goto(`http://${host}/article.html`); await wait(700);
      check(`works on ${host}`, await until(async () => /Edit/.test(await pill(page))), await pill(page));
    }
    await press(page, 'pill', 'Edit');

    // an accent typed with a dead key
    const keys = await context.newCDPSession(page);
    await clickWord(page, 'h1', 'errors'); await page.keyboard.press('End');
    await keys.send('Input.imeSetComposition', {text: '^', selectionStart: 1, selectionEnd: 1});
    await keys.send('Input.insertText', {text: 'ê'}); await page.keyboard.type('t');
    check('an accent typed with a dead key', await until(async () => (await text('h1')).endsWith('errorsêt')), await text('h1'));
    await page.keyboard.press('Escape'); await wait(200);
    check('and cancelled with Escape', await until(async () => (await text('h1')).endsWith('errors') && !open('--unsent').changes.length), await text('h1'));

    // the helper stops and comes back
    redline('stop'); await wait(300);
    await retype(page, 'h2', 'hide', 'sleep'); await away(); await wait(600);
    check('acknowledges a durable device save while offline', await until(async () => /Saved on this device/.test(await pill(page))), await pill(page));
    check('and keeps the wording', await until(async () => (await text('h2')) === 'Where they sleep'));
    redline('start'); await wait(4500);
    check('saves by itself when the helper is back', await until(async () => /1 saved here/.test(await pill(page)) && open('--unsent').changes[0].after === 'Where they sleep'), await pill(page));

    // the helper is there but slow
    const pid = JSON.parse(fs.readFileSync(path.join(test.env.REDLINE_HOME, 'helper.json'), 'utf8')).pid;
    process.kill(pid, 'SIGSTOP');
    await retype(page, '.twice', 'noted', 'said'); await away();
    const slow = await pill(page);
    process.kill(pid, 'SIGCONT');
    check('distinguishes device persistence from helper delivery', /Saving|Saved on this device/.test(slow), slow);
    check('and says it once it is', await until(async () => /2 saved here/.test(await pill(page))), await pill(page));
    await page.keyboard.press('ControlOrMeta+z'); await wait(300);
    check('undone again', await until(async () => open('--unsent').changes.length === 1), await pill(page));

    // sent, read, edited again
    await press(page, 'pill', 'Send'); await until(async () => !/Send|Saving/.test(await pill(page))); await wait(300);
    let hook, second, third;
    await until(async () => (hook = test.redline(['hook', 'claude'], {cwd: root})) !== '');
    check('the hook tells an agent in this folder', hook.startsWith('{') && JSON.parse(hook).hookSpecificOutput.additionalContext.startsWith('redline: the author sent 1 change'), hook);
    check('and says nothing elsewhere', await until(async () => test.redline(['hook', 'claude'], {cwd: test.env.REDLINE_HOME}) === ''));
    const first = open().changes[0].id;
    await wait(3300);
    await retype(page, 'h2', 'sleep', 'rest'); await away(); await wait(400);
    check('a new wording after the agent read it is a new change', await until(async () => open('--unsent').changes.length === 1 && open('--unsent').changes[0].replaces === first), open('--unsent').changes);
    check('the agent cannot close the old one', await until(async () => /edited it again as change/.test(redline('done', String(first)))));
    await press(page, 'pill', 'Send'); await until(async () => !/Send|Saving/.test(await pill(page))); await wait(300);
    check('before is still what the source says', await until(async () => (second = open().changes[0]).before === 'Where they hide' && second.after === 'Where they rest'), second);

    // taken back after it was read
    await wait(3300);
    await page.keyboard.press('ControlOrMeta+z'); await wait(300);
    check('Cmd+Z goes back to the earlier wording', await until(async () => (await text('h2')) === 'Where they sleep'), await text('h2'));
    await press(page, 'pill', /saved here/); await wait(300); await press(page, 'list', 'Restore'); await wait(400);
    check('Restore gives the original', await until(async () => (await text('h2')) === 'Where they hide'), await text('h2'));

    // applied, then restored: the agent gets the way back
    await retype(page, '.twice', 'should be noted', 'is worth saying'); await away(); await press(page, 'pill', 'Send'); await until(async () => !/Send|Saving/.test(await pill(page))); await wait(300);
    await until(async () => (third = open().changes.find(c => c.after?.includes('worth saying'))));
    const file = path.join(root, 'article.html');
    const place = third.source.places[0], lines = fs.readFileSync(file, 'utf8').split('\n');
    check('the words are three times in the file, the line says which', place.edits[0].times === 3 && place.line === 17, place);
    lines[place.line - 1] = lines[place.line - 1].replace(place.edits[0].old, () => place.edits[0].new);
    fs.writeFileSync(file, lines.join('\n'));
    redline('done', String(third.id)); await wait(3600);
    check('applied and on the page', await until(async () => /Applied by Claude Code/.test(await list())), (await list()).slice(0, 200));
    await press(page, 'list', 'Undo applied edit'); await wait(500);
    const back = () => open('--unsent').changes[0];
    check('restoring an applied change asks for the way back', await until(async () => back().before === third.after && back().after === third.before), back());
    await press(page, 'close'); await page.reload(); await wait(900);
    check('and holds after a reload', await until(async () => (await text('.twice')) === third.before), await text('.twice'));

    // the site prints the owner's words with its own typography
    await retype(page, 'li', 'The obvious place', "It's not \"new\" :"); await page.keyboard.press('ControlOrMeta+s'); await away();
    await press(page, 'pill', 'Send'); await until(() => open().changes.some(c => c.before.includes('obvious')));          // the agent has it
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('The obvious place', 'It’s not «&#8239;new&#8239;»&nbsp;:')); await wait(4500);
    check('applied under another typography', await until(async () => !open().changes.some(c => c.before.includes('obvious'))), open().changes.map(c => c.after));

    // two tabs, and leaving without closing the block
    const second_ = await context.newPage(); await second_.goto(`http://localhost:${PORT}/article.html`); await second_.waitForTimeout(800);
    await press(second_, 'pill', 'Edit'); await retype(second_, 'h1', 'field', 'pocket'); await second_.goto(`http://localhost:${PORT}/other.html`); await second_.waitForTimeout(500);
    check('typing is saved when the page is left', await until(async () => open('--unsent').changes.some(c => c.after?.startsWith('A pocket guide'))), open('--unsent').changes.map(c => c.after));
    await page.bringToFront(); await wait(3600);
    check('the other tab follows', await until(async () => (await text('h1')).startsWith('A pocket guide')), await text('h1'));
    await second_.goto(test.redline(['open', '--print', `http://localhost:${PORT}/article.html`]).trim()); await second_.waitForTimeout(900);
    check('one interface when the extension meets the proxy', await until(async () => await second_.evaluate(() => document.querySelectorAll('redline-ui').length) === 1));
    await second_.close(); await page.bringToFront();

    // the page rewrites itself
    await page.evaluate(() => { document.querySelector('main').innerHTML += ''; }); await wait(900);
    check('a page that redraws itself keeps the wording', await until(async () => (await text('.twice')) === third.before), await text('.twice'));

    // a page of its own for what follows
    fs.copyFileSync(path.join(__dirname, 'site/article.html'), path.join(root, 'fresh.html'));
    await page.goto(`http://localhost:${PORT}/fresh.html`); await until(async () => /Done/.test(await pill(page)));
    const mine = (...more) => open(...more).changes.filter(c => c.page.endsWith('/fresh.html')), words = c => c.after || c.note;

    // a paragraph that the agent has read, corrected again with a save in mid-sentence: one change, with the last words
    await retype(page, 'li', 'obvious', 'usual'); await away(); await press(page, 'pill', 'Send'); await until(() => mine().some(c => c.after.includes('usual')));
    await clickWord(page, 'li', 'usual'); await page.keyboard.type(', first'); await page.keyboard.press('ControlOrMeta+s');
    await until(() => mine('--unsent').some(c => c.after.includes('first'))); await wait(300);
    await page.keyboard.type(' and last'); await away();
    check('a second save in mid-sentence is still one change', await until(() => mine('--unsent').length === 1 && mine('--unsent')[0].after.startsWith('The usual, first and last place')), mine('--unsent').map(words));

    // the page is loaded again while the browser is busy: nothing that was typed is lost
    void context.serviceWorkers()[0].evaluate(() => { const end = Date.now() + 2500; while (Date.now() < end); });
    for (const [selector, word, text] of [['h1', 'guide', 'handbook'], ['h2', 'hide', 'sleep'], ['h2', 'What', 'All']]) await retype(page, selector, word, text);
    await page.reload();
    check('edits made while the browser is busy survive a reload', await until(() => ['handbook', 'sleep', 'All'].every(word => mine('--unsent').some(c => c.after.includes(word)))), mine('--unsent').map(words));
    check('and the page shows them', await until(async () => /handbook/.test(await text('h1')) && /sleep/.test(await text('h2'))), [await text('h1'), await text('h2')]);

    // the site loads its page again in the middle of a sentence: the block is open again, with the caret where it was
    await retype(page, 'p', 'slowly', 'gen'); await page.reload(); await until(() => page.evaluate(() => !!document.querySelector('[data-redline-active]'))); await page.keyboard.type('tly'); await away();
    check('typing goes on after a reload', await until(() => mine('--unsent').some(c => c.after.startsWith('Read it aloud, gently, to somebody'))), mine('--unsent').map(words).slice(-1));
    await page.reload(); await wait(900);
    check('and a block that was closed stays closed', !(await page.evaluate(() => !!document.querySelector('[data-redline-active]'))));

    // and on a site that changes page without loading one, an edit stays with the page it was made on
    await until(async () => /Done/.test(await pill(page))); await wait(300);
    void context.serviceWorkers()[0].evaluate(() => { const end = Date.now() + 2500; while (Date.now() < end); });
    await retype(page, 'td', 'aloud', 'out loud'); await retype(page, 'p', 'readily', 'gladly');
    await page.evaluate(() => { history.pushState({}, '', '/other.html'); document.querySelector('main').innerHTML = '<h1>Another page</h1><p>With words of its own, enough of them to be taken for an article by anybody who reads it.</p>'; });
    check('an edit stays with its page when the site goes to the next one', await until(() => ['loud', 'gladly'].every(word => mine('--unsent').some(c => c.after.includes(word)))), open('--unsent').changes.map(c => [c.after, c.page]));
    check('and the next page is not told of it', await until(async () => !/loud|gladly/.test(await list() + await text('main'))), await list());
    await page.goto(`http://localhost:${PORT}/fresh.html`); await until(async () => /Done/.test(await pill(page)));

    // the site loads its page again while a note is being written
    const field = async () => (await ui(page)).all.find(el => el.name === 'textarea');
    await page.evaluate(() => { const p = [...document.querySelectorAll('p')].find(p => p.textContent.startsWith('When two')); p.scrollIntoView({block: 'center'}); getSelection().setBaseAndExtent(p.firstChild, 5, p.firstChild, 14); });
    await page.keyboard.press('ControlOrMeta+Alt+m'); await until(field); await page.keyboard.type('Which on');
    await page.reload(); await until(field); await page.keyboard.type('es?'); await page.keyboard.press('Enter');
    check('a note that is being written survives a reload', await until(() => mine('--unsent').some(c => c.note === 'Which ones?' && c.quote === 'two lists')), mine('--unsent').map(c => [words(c), c.quote]));
    await page.reload(); await wait(900);
    check('and does not open again once it is saved', !(await field()));

    // a dev server draws the page again without loading it, under the owner's hands
    const redraw = (how, gap = 0) => page.evaluate(async ([how, gap]) => {
      const next = new DOMParser().parseFromString(await (await fetch(location.href)).text(), 'text/html'), main = document.querySelector('main');
      const patch = (from, to) => {                              // in place, as Eleventy does: what the new page does not have goes. React leaves it
        if (how === 'patched') for (const {name} of [...from.attributes]) if (!to.hasAttribute(name)) from.removeAttribute(name);
        for (const {name, value} of to.attributes) from.setAttribute(name, value);
        const old = [...from.childNodes], fresh = [...to.childNodes];
        fresh.forEach((node, i) => {
          if (!old[i]) from.append(node); else if (old[i].nodeName !== node.nodeName) old[i].replaceWith(node);
          else if (node.nodeType === 1) patch(old[i], node); else if (old[i].data !== node.data) old[i].data = node.data;
        });
        for (const node of old.slice(fresh.length)) node.remove();
      };
      if (!how.startsWith('drawn')) return patch(document.documentElement, next.documentElement);
      if (gap) { const spot = document.createComment(''); main.replaceWith(spot); await new Promise(done => setTimeout(done, gap)); spot.replaceWith(next.querySelector('main')); }
      else main.replaceWith(next.querySelector('main'));
    }, [how, gap]);
    const opened = () => until(() => page.evaluate(() => !!document.querySelector('[data-redline-active]')));
    fs.copyFileSync(path.join(__dirname, 'site/article.html'), path.join(root, 'drawn.html'));
    await page.goto(`http://localhost:${PORT}/drawn.html`); await until(async () => /Done/.test(await pill(page)));
    const here = () => open('--unsent').changes.filter(c => c.page.endsWith('/drawn.html'));
    await retype(page, 'h2', 'hide', 'sleep'); await away(); await until(() => here().length === 1);
    for (const [how, gap, selector, word, start, rest, left] of [['drawn again', 0, 'p', 'slowly', 'gen', 'tly', 'Read it aloud, gently, to'],
      ['drawn again after a while', 150, 'li', 'obvious', 'usu', 'al', 'The usual place'], ['patched', 0, 'td', 'aloud', 'out lo', 'ud', 'out loud'],
      ['written over', 0, '#last', 'less', 'lit', 'tle', 'with little conviction']]) {
      const count = here().length;
      await retype(page, selector, word, start); await redraw(how, gap);
      check(`a passage that is ${how} stays open`, await opened(), await pill(page));
      check('and shows what was typed', await until(async () => (await page.evaluate(() => document.querySelector('[data-redline-active]')?.textContent ?? '')).includes(start)));
      await page.keyboard.type(rest); await away();
      check('and typing goes on in it', await until(() => here().length === count + 1 && here().some(c => c.after.includes(left))), here().map(words));
      check('with the other edits on the page', await until(async () => (await text('h2')) === 'Where they sleep'), await text('h2'));
      check('and redline still there', await until(async () => /Done/.test(await pill(page))) && await page.evaluate(() => document.documentElement.hasAttribute('data-redline-on')), await pill(page));
    }
    await retype(page, 'h1', 'field', 'pocket'); await redraw('drawn again'); await opened(); await page.keyboard.type('!'); await page.keyboard.press('Escape');
    check('Escape still gives the first words back', await until(async () => /^A field guide/.test(await text('h1'))) && !here().some(c => /pocket/.test(c.after)), await text('h1'));
    await page.evaluate(() => { const p = [...document.querySelectorAll('p')].find(p => p.textContent.startsWith('When two')); p.scrollIntoView({block: 'center'}); getSelection().setBaseAndExtent(p.firstChild, 5, p.firstChild, 14); });
    await page.keyboard.press('ControlOrMeta+Alt+m'); await until(field); await page.keyboard.type('Whos'); await page.keyboard.press('ArrowLeft'); await redraw('patched'); await until(field); await page.keyboard.type('e list'); await page.keyboard.press('Enter');
    check('a note goes on where the caret was', await until(() => here().some(c => c.note === 'Whoe lists' && c.quote === 'two lists')), here().map(c => [words(c), c.quote]));

    // the agent writes a wording, and the owner changes their mind before the page has heard of it
    fs.copyFileSync(path.join(__dirname, 'site/article.html'), path.join(root, 'crossed.html'));
    const crossed = () => fs.readFileSync(path.join(root, 'crossed.html'), 'utf8'), pristine = crossed();
    await page.goto(`http://localhost:${PORT}/crossed.html`); await until(async () => /Done/.test(await pill(page)));
    const crossing = (...more) => open(...more).changes.filter(c => c.page.endsWith('/crossed.html'));
    const send = async (selector, word, text) => {
      await retype(page, selector, word, text); await away(); await until(() => crossing('--unsent').some(c => c.after.includes(text))); await press(page, 'pill', 'Send');
      await until(() => crossing().some(c => c.after.includes(text)));
    }, agent = text => {
      const c = crossing().find(c => c.after.includes(text));
      fs.writeFileSync(path.join(root, 'crossed.html'), crossed().replace(c.before, c.after)); redline('done', String(c.id));
    };
    await send('h2', 'hide', 'sleep'); await retype(page, 'h2', 'sleep', 'rest'); agent('sleep'); await page.keyboard.press('ControlOrMeta+Enter');
    check('a correction that crosses the agent\'s answer reaches the file', await until(() => crossed() === pristine.replace('Where they hide', 'Where they rest')), [/<h2.*/.exec(crossed())[0], await pill(page)]);
    check('and stays on the page', await until(async () => (await text('h2')) === 'Where they rest'), await text('h2'));
    await send('p', 'slowly', 'gently'); agent('gently'); await page.keyboard.press('ControlOrMeta+z');
    const words_ = () => page.evaluate(() => [...document.querySelectorAll('p')].map(p => p.textContent).find(t => t.startsWith('Read it aloud'))), asked = () => crossing('--unsent');
    check('taking it back asks for the way back', await until(() => asked().some(c => c.before.includes('gently') && c.after.includes('slowly'))), asked().map(c => [c.before, c.after]));
    await page.waitForTimeout(3500);
    check('and the page shows it', (await words_()).includes('slowly'), await words_());
    await page.keyboard.press('Escape'); await press(page, 'pill', 'Apply');
    check('and so does the file, after one press', await until(() => crossed() === pristine.replace('Where they hide', 'Where they rest')), [/<p>Read it aloud.{20}/.exec(crossed())?.[0], await pill(page)]);

    // the proxy: redirects and live sockets
    const address = new URL(redline('open', '--print', `http://localhost:${PORT}/moved`).trim());
    const got = await fetch(address, {redirect: 'manual'});
    check('proxy: a redirect stays inside', await until(async () => got.headers.get('location') === address.origin + '/article.html'), got.headers.get('location'));
    const served = await fetch(address.origin + '/article.html', {headers: {Accept: 'text/html'}});
    check('proxy: no other site may read a page that carries the secret', await until(async () => !served.headers.get('access-control-allow-origin') && (await served.text()).includes('data-redline=')), [...served.headers]);
    const said = await new Promise(done => {
      const r = http.request({host: '127.0.0.1', port: address.port, path: '/socket', headers: {Connection: 'Upgrade', Upgrade: 'websocket'}});
      r.on('upgrade', (res, socket, head) => { let s = head.toString(); socket.on('data', d => { s += d; if (s.includes('echo')) { socket.destroy(); done(s); } }); socket.write('ping'); });
      r.on('response', x => done('answer ' + x.statusCode)); r.on('error', e => done(String(e))); r.end(); setTimeout(() => done('timeout'), 3000);
    });
    check('proxy: live reload sockets pass', await until(async () => said.includes(`hello localhost:${PORT}`) && said.includes('echo ping')), said);
  } catch (e) { bad++; console.log('STOP', e.message.split('\n').slice(0, 2).join(' ')); }
  await context.close(); servers.forEach(s => { s.closeAllConnections(); s.close(); }); test.end();
  console.log(bad ? `${bad} failed` : 'all passed');
  process.exit(bad ? 1 : 0);
})();
