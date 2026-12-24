// The same words in two files: nothing is written until a place is chosen in the Writing desk, and Undo brings the words back.
const {setup, browser, ui, press, pill, retype, until} = require('./browser.cjs');
const http = require('http'), fs = require('fs'), path = require('path');
const test = setup(), root = path.join(test.dir, 'project');
let bad = 0;
const check = (what, ok, more = '') => { if (!ok) bad++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : '  ' + JSON.stringify(more).slice(0, 400)}`); };
const WORDS = 'The ferry leaves from the old harbour every morning at seven.', NEW = WORDS.replace('morning', 'evening');
const files = {'package.json': '{}', 'content/north.md': `# North\n\n${WORDS}\n`, 'content/south.md': `# South\n\nA line of its own.\n\n${WORDS}\n`};
for (const [name, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, name)), {recursive: true}); fs.writeFileSync(path.join(root, name), text); }
const read = name => fs.readFileSync(path.join(root, name), 'utf8'), untouched = name => read(name) === files[name];

(async () => {
  // The page comes from a program, so nothing says which of the two files it shows.
  const site = http.createServer((req, res) => {
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
    const more = ['Boats run all year and in almost any weather, although a smaller boat with fewer seats is used from November until the end of March.',
      'Tickets are sold on board. A return is valid for two days, and children under six travel free when an adult is with them.',
      'If the wind is too strong the crossing is cancelled, and a notice is put up at the harbour office before six in the morning.'].map(t => `<p>${t}</p>`);
    res.end(`<!doctype html><title>Timetable</title><main><h1>Timetable</h1>${more[0]}<p id="it">${WORDS}</p>${more[1]}${more[2]}</main>`);
  });
  await new Promise(done => site.listen(0, '127.0.0.1', done));
  const url = `http://localhost:${site.address().port}/timetable`;
  test.redline(['map', url, root], {cwd: root});
  const context = await browser({extension: test.extension, width: 1100}), page = await context.newPage(), errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  try {
    await page.goto(url);
    await press(page, 'pill', 'Edit');
    await retype(page, '#it', 'morning', 'evening');
    await page.keyboard.press('ControlOrMeta+Enter');
    check('the page says that the words are in more than one place', await until(async () => (await ui(page)).all.some(el => el.text === 'Choose the place')), await pill(page));
    check('and nothing is written', untouched('content/north.md') && untouched('content/south.md'));

    const opened = context.waitForEvent('page');
    await press(page, 'card', 'Choose the place');
    const desk = await opened;
    desk.on('pageerror', e => errors.push(String(e)));
    const place = name => desk.locator('.place', {hasText: name});
    check('the desk shows both places', await until(async () => await place('content/north.md:3').count() === 1 && await place('content/south.md:5').count() === 1), await desk.locator('body').innerText());
    await place('content/south.md').getByRole('button', {name: 'Write here'}).click();
    check('the chosen file has the new words', await until(() => read('content/south.md') === files['content/south.md'].replace(WORDS, NEW)), read('content/south.md'));
    check('and the other one is untouched', untouched('content/north.md'));

    await page.bringToFront();
    check('the page shows it as applied', await until(async () => (await ui(page)).list('bar').length && /applied/i.test(await pill(page) + (await ui(page)).list('panel').map(el => el.text).join())), await pill(page));
    await page.locator('h1').click(); await page.keyboard.press('Escape');
    await page.keyboard.press('ControlOrMeta+z');
    check('Undo brings the file back', await until(() => untouched('content/south.md')), read('content/south.md'));
    check('and the page', await until(async () => await page.locator('#it').textContent() === WORDS), await page.locator('#it').textContent());
    check('no page errors', !errors.length, errors);
  } catch (e) { bad++; console.log('FAIL threw', e); }
  await context.close();
  test.end();
  console.log(bad ? `${bad} failed` : 'all passed');
  process.exit(bad ? 1 : 0);
})();
