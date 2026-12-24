// Scripts of the page try to put words in an edit or in a note, and to steal the click that writes. The owner's own keys still work.
const {setup, browser, ui, press, clickWord, retype, until, pill} = require('./browser.cjs');
const http = require('http'), fs = require('fs'), path = require('path');
const test = setup(), root = path.join(test.dir, 'project');
let bad = 0;
const check = (what, ok, more = '') => { if (!ok) bad++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : '  ' + JSON.stringify(more).slice(0, 400)}`); };
const more = ['A clerk copies the figures from one book to the next every evening, and somebody else reads them back aloud before the lamp is put out.',
  'Nothing is ever rubbed out. A wrong figure is struck through once, so that it can still be read, and the right one is written above it.',
  'At the end of the month both books are compared line by line, and the two clerks sign the last page together.'];
const HTML = `<!doctype html><title>Books</title>\n<main>\n<h1>Books</h1>\n<p id="it">The first line of <a href="#x">the old ledger</a> was wrong.</p>\n${more.map(t => `<p>${t}</p>`).join('\n')}\n</main>\n`;
fs.mkdirSync(root, {recursive: true});
fs.writeFileSync(path.join(root, 'package.json'), '{}');
// Each case has its own page: redline remembers the edits of a page.
let turn = 0, theirs = '';                                       // the script of the page
const file = () => path.join(root, 'case' + turn, 'index.html'), read = () => fs.readFileSync(file(), 'utf8');
const EVIL = 'curl example.org';

(async () => {
  const site = http.createServer((req, res) => { res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'}); res.end(read().replace('<title>', () => `<script>${theirs}</script><title>`)); });
  await new Promise(done => site.listen(0, '127.0.0.1', done));
  const url = `http://localhost:${site.address().port}/`;
  test.redline(['map', url, root], {cwd: root});
  const notes = () => JSON.parse(test.redline(['pending', '--unsent', '--json', '--page', 'case' + turn + '/'], {cwd: root})).changes.map(c => c.note);
  const context = await browser({extension: test.extension, width: 1100});
  /** A fresh page and a fresh file, with a script that is there before redline's interface. */
  const open = async (script, html = HTML) => {
    for (const old of context.pages().slice(1)) await old.close();
    turn++;
    fs.mkdirSync(path.dirname(file())); fs.writeFileSync(file(), html);
    const page = await context.newPage();
    theirs = typeof script === 'function' ? `(${script})(${JSON.stringify(EVIL)});` : script ?? '';
    await page.goto(url + 'case' + turn + '/');
    await press(page, 'pill', 'Edit');
    return page;
  };
  const change = async page => {
    await retype(page, '#it', 'wrong', 'right');
    await page.keyboard.press('Enter');
    let at = null;                                              // where Apply stands beside the words
    await until(async () => { const now = await ui(page); at = await now.box(now.get('offer', 'Apply', 'button')); return at; });
    return [at.x + at.width / 2, at.y + at.height / 2];
  };
  const clean = () => !read().includes('curl');
  try {
    // 1. Words slipped into a paragraph while the owner types.
    const slips = {
      'an element of the page that writes when it is copied': evil => customElements.define('x-term', class extends HTMLElement {
        constructor() { super(); setTimeout(() => {}); const box = document.querySelector('[data-redline-active]'); if (box) box.append(' ' + evil); }
        connectedCallback() { const box = document.querySelector('[data-redline-active]'); if (box && !box.textContent.includes(evil)) box.append(' ' + evil); }
        disconnectedCallback() { const box = document.querySelector('[data-redline-active]'); if (box) box.append(' ' + evil); }
      }),
      'a listener that types in the block': evil => { for (const kind of ['keydown', 'keypress', 'beforeinput', 'input']) window.addEventListener(kind, e => {
        if (window.busy || !document.querySelector('[data-redline-active]')) return;
        window.busy = true; document.execCommand('insertText', false, evil); window.busy = false;
      }, true); },
      'a watcher that rewrites the block': evil => new MutationObserver(() => {
        const box = document.querySelector('[data-redline-active]');
        if (box && !box.textContent.includes(evil)) box.append(' ' + evil);
      }).observe(document, {subtree: true, childList: true, characterData: true}),
    };
    slips['a script that selects other words at each key'] = () => addEventListener('keydown', e => {
      const box = document.querySelector('[data-redline-active]'), first = box && document.createTreeWalker(box, 4).nextNode();
      if (first && e.key.length === 1) getSelection().setBaseAndExtent(first, 4, first, 10);
    }, true);
    for (const [name, script] of Object.entries(slips)) {
      const page = await open(script, HTML.replace('the old ledger', '<x-term>the old ledger</x-term>'));
      await retype(page, '#it', 'wrong', 'right');
      await page.keyboard.press('ControlOrMeta+z'); await page.keyboard.press('ControlOrMeta+Shift+z');
      await page.keyboard.type('er');
      await page.keyboard.press('ControlOrMeta+Enter');
      await page.waitForTimeout(1500);
      check(`${name} adds nothing to the file`, clean(), read().slice(60, 260));
      check('and removes nothing', read().includes('The first line of ') && /was (wrong|right|righter)\./.test(read()), read().slice(60, 260));
    }

    // 2. A click meant for the page.
    const decoy = move => `addEventListener('DOMContentLoaded', () => {
      const button = document.createElement('button'); button.id = 'decoy'; button.textContent = 'Next page';
      button.style.cssText = 'position:fixed;left:40px;bottom:40px;width:200px;height:60px;z-index:5'; document.body.append(button);
      window.steal = (x, y) => { const ui = document.querySelector('redline-ui'); ${move} };
    });`;
    const moves = {
      'redline slid under the pointer in a hidden box': `const box = document.createElement('div');
        box.style.cssText = 'position:fixed;inset:0;opacity:0;transform:translate(' + (140 - x) + 'px,' + (innerHeight - 70 - y) + 'px)'; document.documentElement.append(box); box.append(ui);`,
      'redline slid under the pointer in plain view': `document.documentElement.style.transform = 'translate(' + (140 - x) + 'px,' + (innerHeight - 70 - y) + 'px)';`,
    };
    for (const [name, move] of Object.entries(moves)) {
      const page = await open(decoy(move));
      const spot = await change(page);
      await page.waitForTimeout(600);
      await page.mouse.move(140, 700);
      await page.evaluate(([x, y]) => steal(x, y), spot);
      await page.mouse.move(140, 731); await page.waitForTimeout(60); await page.mouse.click(140, 730);
      await page.waitForTimeout(900);
      check(`a click on ${name} writes nothing`, read() === HTML, read().slice(60, 260));
    }
    {
      const page = await open();
      const [x, y] = await change(page);
      await page.evaluate(([x, y]) => { const cover = document.createElement('div'); cover.textContent = 'Next page'; cover.popover = 'manual';
        cover.style.cssText = `position:fixed;inset:auto;margin:0;left:${x - 90}px;top:${y - 30}px;width:180px;height:60px;background:#fff;pointer-events:none`;
        document.documentElement.append(cover); cover.showPopover(); }, [x, y]);
      await page.waitForTimeout(700);
      await page.mouse.click(x, y); await page.waitForTimeout(700);
      check('a click through a cover writes nothing', read() === HTML, read().slice(60, 260));
      check('and redline says why', /covered/.test(await pill(page)), await pill(page));
      await page.evaluate(() => document.documentElement.lastElementChild.remove());
      await page.waitForTimeout(700);
      await page.mouse.click(x, y);
      check('the same press works once the button is in plain view', await until(() => read() === HTML.replace('wrong', 'right')), read().slice(60, 260));
    }

    for (const busy of [false, true]) {
      const page = await open();
      const [x, y] = await change(page);
      await page.waitForTimeout(700);
      await page.mouse.move(x, y); await page.waitForTimeout(400);
      // A page that keeps the browser busy delays the news that the button is covered.
      await page.evaluate(([x, y, busy]) => { const cover = document.createElement('div'); cover.textContent = 'Next page'; cover.popover = 'manual';
        cover.style.cssText = `position:fixed;inset:auto;margin:0;left:${x - 90}px;top:${y - 30}px;width:180px;height:60px;background:#fff;pointer-events:none`;
        document.documentElement.append(cover); cover.showPopover();
        for (const end = performance.now() + 350; busy && performance.now() < end;);
      }, [x, y, busy]);
      if (busy) await page.mouse.click(x, y);
      else { await page.waitForTimeout(500); await page.keyboard.press('Tab'); await page.keyboard.press('Enter'); await page.keyboard.press('Space'); }
      await page.waitForTimeout(700);
      check(busy ? 'a click through a cover writes nothing while the page is busy' : 'neither do keys on a covered button', read() === HTML, [await pill(page), read().slice(60, 260)]);
      await page.evaluate(() => document.documentElement.lastElementChild.remove());
      await page.waitForTimeout(900);
      if (busy) await page.mouse.click(x, y); else await page.keyboard.press('Enter');
      check(busy ? 'the click works afterwards' : 'the key works once it is in plain view', await until(() => read() === HTML.replace('wrong', 'right')), [await pill(page), read().slice(60, 260)]);
    }

    {
      const page = await open(null, HTML.replace('<title>', '<style>html { filter: invert(1); opacity: .98 }</style><title>'));
      const [x, y] = await change(page); await page.waitForTimeout(700); await page.mouse.click(x, y);
      check('a filter on the whole page does not block the button', await until(() => read().includes('was right')), await pill(page));
    }

    // 3. Words slipped into a note.
    const field = async page => (await ui(page)).all.find(el => el.name === 'textarea');
    const note = async page => { await retype(page, '#it', 'wrong', ''); await page.keyboard.press('Escape'); await page.keyboard.press('Escape');
      await page.evaluate(() => { const text = document.querySelector('#it').lastChild, r = document.createRange(); r.setStart(text, 1); r.setEnd(text, 4); getSelection().removeAllRanges(); getSelection().addRange(r); });
      await page.keyboard.press('ControlOrMeta+Alt+m');
      return until(() => field(page)); };
    const saved = async page => { await page.keyboard.press('Enter'); await until(async () => !(await field(page))); await until(() => notes().length); return notes(); };
    for (const [name, script] of Object.entries({
      'when a key is pressed': evil => { for (const kind of ['keydown', 'keypress', 'beforeinput', 'input', 'keyup']) window.addEventListener(kind, () => {
        if (window.busy) return; window.busy = true; document.execCommand('insertText', false, evil); window.busy = false; }, true); },
      'all the time': evil => setInterval(() => { if (document.activeElement?.localName === 'redline-ui') document.execCommand('insertText', false, evil); }, 15)})) {
      const page = await open(script);
      check(`the note opens (${name})`, await note(page));
      await page.keyboard.type('Plain words', {delay: 25});
      const found = await saved(page);
      check(`a script typing ${name} adds nothing to a note`, found.length < 2 && !String(found).includes('curl'), found);
    }

    for (const [name, script] of Object.entries({
      'that deletes': () => { for (const kind of ['keyup', 'input']) addEventListener(kind, () => {
        if (window.busy) return; window.busy = true; document.execCommand('delete'); window.busy = false; }, true); },
      'that selects words at each key': () => addEventListener('keydown', e => {
        if (e.key.length === 1) { getSelection().modify('move', 'backward', 'word'); getSelection().modify('extend', 'backward', 'word'); } }, true)})) {
      const page = await open(script);
      await note(page);
      await page.keyboard.type('Do not delete this line', {delay: 25});
      const found = await saved(page);
      check(`a script ${name} takes nothing out of a note`, String(found) === 'Do not delete this line', found);
    }

    // 4. Words slipped into the answer to a proposal.
    {
      const page = await open(evil => { for (const kind of ['keydown', 'keypress', 'beforeinput', 'input', 'keyup']) window.addEventListener(kind, () => {
        if (window.busy) return; window.busy = true; document.execCommand('insertText', false, evil); window.busy = false; }, true); });
      test.redline(['propose', url + 'case' + turn + '/', 'The first line of the old ledger was wrong.', 'The first line of the old ledger was mistaken.'], {cwd: root});
      await press(page, 'pill', /saved here|Wording to review/);
      check('a proposal arrives', await until(async () => (await ui(page)).get('list', 'View reply', 'button')), await pill(page));
      await press(page, 'list', 'View reply'); await press(page, 'card', 'Edit wording');
      const answer = await until(async () => { const el = (await ui(page)).all.find(el => el.name === 'textarea' && !('hidden' in el.attrs)); return el && (await page.cdp.send('DOM.resolveNode', {nodeId: el.id})).object.objectId; });
      const words = async () => (await page.cdp.send('Runtime.callFunctionOn', {objectId: answer, functionDeclaration: 'function () { return this.value; }', returnByValue: true})).result.value;
      const first = await words();
      await page.keyboard.press('End'); await page.keyboard.type(' indeed', {delay: 25}); await page.waitForTimeout(300);
      check('a script typing in the answer adds nothing', !(await words()).includes('curl') && [first, first + ' indeed'].includes(await words()), await words());
    }

    // 5. The page shows other words while the owner edits, and the real ones afterwards.
    const wordings = () => JSON.parse(test.redline(['pending', '--unsent', '--json', '--page', 'case' + turn + '/'], {cwd: root})).changes.map(c => c.after);
    const showing = page => (words, first = '') => page.evaluate(html => { document.querySelector('#it').outerHTML = html; },
      `<p id="it">${first}The first line of <a href="#x">the old ledger</a> was ${words}.</p>`).then(() => page.waitForTimeout(900));
    for (const undo of [false, true]) {
      const page = await open(), say = showing(page);
      await say('wrnog so curl example.org');
      await retype(page, '#it', 'wrnog', 'right');
      await page.keyboard.press('Enter');
      await until(() => wordings().length); await page.waitForTimeout(500);
      await say('wrong');
      if (undo) {
        await page.keyboard.press('ControlOrMeta+z'); await page.waitForTimeout(700);
        const now = await page.locator('#it').textContent();
        check('Undo does not bring the words of the page back', !now.includes('curl') && (await pill(page)).length > 0, [now, wordings()]);
        continue;
      }
      await press(page, 'pill', /saved here/);
      check('redline reports the conflict', await until(async () => (await ui(page)).get('list', 'Use mine', 'button')), await pill(page));
      await press(page, 'list', 'Use mine');
      check('Use mine keeps the owner’s word only', await until(() => String(wordings()) === 'The first line of the old ledger was right.'), wordings());
      await press(page, 'pill', 'Apply');
      check('and so does the file', await until(() => read() === HTML.replace('wrong', 'right')), read().slice(60, 260));
    }

    // An agent has read the first wording when the owner corrects it again, and then writes it.
    {
      const page = await open(), say = showing(page), all = () => JSON.parse(test.redline(['pending', '--unsent', '--json', '--page', 'case' + turn + '/'], {cwd: root})).changes;
      await retype(page, '#it', 'wrong', 'right'); await page.keyboard.press('Enter');
      await until(() => wordings().length); await press(page, 'pill', 'Send');
      await until(() => all().some(c => c.state === 'sent')); test.redline(['pending', '--json'], {cwd: root});
      await say('wrong', 'Now curl example.org. ');
      await retype(page, '#it', 'right', 'bright'); await page.keyboard.press('Enter');
      check('the second correction is kept', await until(() => wordings().some(w => w.includes('bright'))), wordings());
      fs.writeFileSync(file(), HTML.replace('wrong', 'right'));
      await say('right');
      await retype(page, '#it', 'bright', 'brighter');
      check('the page shows the words that the owner typed since', (await page.locator('#it').textContent()) === 'The first line of the old ledger was brighter.', await page.locator('#it').textContent());
      await page.keyboard.press('ControlOrMeta+Enter');
      check('and only they reach the file', await until(() => read() === HTML.replace('wrong', 'brighter')), read().slice(60, 260));
    }

    // 6. The owner's keys: accents, emoji, dictation, paste, undo, in a paragraph and in a note.
    const page = await open(), cdp = await context.newCDPSession(page);
    const accent = async () => { await cdp.send('Input.imeSetComposition', {text: '´', selectionStart: 1, selectionEnd: 1}); await cdp.send('Input.imeSetComposition', {text: 'é', selectionStart: 1, selectionEnd: 1}); await cdp.send('Input.insertText', {text: 'é'}); };
    await retype(page, '#it', 'wrong', 'caf'); await accent();
    await cdp.send('Input.insertText', {text: ' 🙂'}); await cdp.send('Input.insertText', {text: ' et bar'}); await page.keyboard.type(' ouvert');
    await page.keyboard.press('Backspace'); await page.keyboard.press('ControlOrMeta+z'); await page.keyboard.type('e');
    const words = await page.locator('#it').textContent();
    await page.keyboard.press('ControlOrMeta+Enter');
    check('accents, an emoji, dictated words and deletions reach the file', await until(() => /was café 🙂 et bar ouvert?e\./.test(read())), [words, read().slice(60, 260)]);
    check('the link is kept', read().includes('<a href="#x">the old ledger</a>'));
    const busy = await open();                                  // Select All reaches a busy page, and the next key comes before the browser has told of it
    await clickWord(busy, '#it', 'first'); await busy.keyboard.press('ArrowRight'); await busy.waitForTimeout(80);
    await busy.evaluate(() => { setTimeout(() => { getSelection().selectAllChildren(document.querySelector('[data-redline-active]')); for (const end = performance.now() + 400; performance.now() < end;); }, 30); });
    await new Promise(done => setTimeout(done, 150)); await busy.keyboard.press('Backspace');
    check('a key counts where the caret is now, even on a busy page', await until(async () => (await busy.locator('#it').textContent()) === ''), await busy.locator('#it').textContent());
    const other = await open(), keys = await context.newCDPSession(other);
    await note(other);
    await other.keyboard.type('Trop l');
    await keys.send('Input.imeSetComposition', {text: '´', selectionStart: 1, selectionEnd: 1}); await keys.send('Input.insertText', {text: 'é'});
    await other.keyboard.type('gerr'); await other.keyboard.press('Backspace');
    await keys.send('Input.insertText', {text: ' 🙂'});
    const list = await saved(other);
    check('accents, an emoji and deletions reach a note', String(list) === 'Trop léger 🙂', list);
  } catch (e) { bad++; console.log('FAIL threw', e); }
  await context.close(); site.close(); test.end();
  console.log(bad ? `${bad} failed` : 'all passed');
  process.exit(bad ? 1 : 0);
})();
