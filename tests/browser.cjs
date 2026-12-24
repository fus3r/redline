// Helpers to drive the real extension in Chromium: the interface sits in a closed shadow root, so it is found through CDP.
const {execFileSync} = require('child_process');
const path = require('path'), fs = require('fs'), os = require('os'), http = require('http');

const COMMAND = path.join(__dirname, '..', 'redline');

function freePort() {
  return Number(execFileSync('python3', ['-c', 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])']));
}

/** A helper with its own data and its own copy of the extension, so that the owner's is left alone. */
function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redline-test-')), extension = path.join(dir, 'extension');
  fs.cpSync(path.join(__dirname, '..', 'extension'), extension, {recursive: true});
  const env = {...process.env, HOME: dir, REDLINE_NOTES: '', REDLINE_HOME: path.join(dir, 'home'), REDLINE_EXTENSION: extension, REDLINE_PORT: String(freePort())};
  delete env.CLAUDE_CODE_SESSION_ID; delete env.CODEX_THREAD_ID;
  const redline = (args, {cwd = dir, agent = true} = {}) => {
    try { return execFileSync(COMMAND, args, {cwd, env: agent ? {...env, CLAUDE_CODE_SESSION_ID: 'test'} : env, encoding: 'utf8'}); } catch (e) { return e.stdout + e.stderr; }
  };
  redline(['start']);
  let open = true;
  const end = () => { if (!open) return; open = false; redline(['stop']); fs.rmSync(dir, {recursive: true, force: true, maxRetries: 8, retryDelay: 100}); };
  process.on('exit', end);
  return {dir, extension, env, redline, end};
}

// Every wait is multiplied by SLOW: use SLOW=3 when the machine is busy.
const SLOW = Number(process.env.SLOW || 1);

async function browser({extension, width = 1280, height = 800, headless = true} = {}) {
  const {chromium} = require(process.env.PLAYWRIGHT || 'playwright');
  const dir = extension, profile = fs.mkdtempSync(path.join(os.tmpdir(), 'redline-'));
  let context;
  for (let left = 2; !context; left--) {                        // a browser can hang as it starts
    context = await chromium.launchPersistentContext(profile, {channel: 'chromium', headless, viewport: {width, height}, deviceScaleFactor: 2, timeout: 60000,
      args: extension ? [`--disable-extensions-except=${dir}`, `--load-extension=${dir}`] : []}).catch(e => { if (!left) throw e; });
  }
  if (extension) await ready(context);
  context.on('page', page => { const wait = page.waitForTimeout.bind(page); page.waitForTimeout = ms => wait(ms * SLOW); });
  context.on('close', () => { try { fs.rmSync(profile, {recursive: true, force: true, maxRetries: 8, retryDelay: 100}); } catch {} });
  return context;
}

/** Wait until the extension answers in a page: one that is opened before that is left alone. */
async function ready(context) {
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker'), page = context.pages()[0] ?? await context.newPage();
  const site = http.createServer((q, r) => { r.setHeader('Content-Type', 'text/html'); r.end('<!doctype html><title>Ready</title>'); });
  await new Promise(done => site.listen(0, '127.0.0.1', done));
  for (let i = 0; i < 40; i++) {
    await page.goto(`http://127.0.0.1:${site.address().port}/`);
    if (await worker.evaluate(async () => {
      for (const {id} of await chrome.tabs.query({})) if (await chrome.tabs.sendMessage(id, {op: 'status'}).catch(() => null)) return true;
    })) break;
    await new Promise(done => setTimeout(done, 100));
  }
  await page.goto('about:blank');
  site.closeAllConnections(); site.close();
}

/** The interface as plain objects: every element of the closed root with its text, and a way to press it. */
async function ui(page) {
  const cdp = page.cdp ??= await page.context().newCDPSession(page);
  const {root} = await cdp.send('DOM.getDocument', {depth: -1, pierce: true});
  const out = [];
  let host = null;
  const find = node => { if (node.nodeName === 'REDLINE-UI') host = node; (node.children ?? []).forEach(find); };
  find(root);
  const text = node => node.nodeType === 3 ? node.nodeValue : (node.children ?? []).map(text).join('');
  const walk = (node, parent) => {
    if (node.nodeType === 1) {
      const attrs = {};
      for (let i = 0; i < (node.attributes ?? []).length; i += 2) attrs[node.attributes[i]] = node.attributes[i + 1];
      out.push({id: node.nodeId, name: node.localName, attrs, text: text(node).trim(), parent});
      parent = out.at(-1);
    }
    (node.children ?? []).forEach(child => walk(child, parent));
  };
  if (host) host.shadowRoots.forEach(shadow => walk(shadow, null));
  const inside = (el, cls) => { for (let e = el; e; e = e.parent) if ((e.attrs.class ?? '').split(' ').includes(cls)) return true; return false; };
  return {
    present: !!host, all: out,
    get: (cls, words, name) => out.find(el => inside(el, cls) && (!words || (words instanceof RegExp ? words.test(el.text) : el.text === words)) && (!name || el.name === name)),
    list: cls => out.filter(el => (el.attrs.class ?? '').split(' ').includes(cls)),
    box: async el => { const {model} = await cdp.send('DOM.getBoxModel', {nodeId: el.id}); const b = model.border; return {x: b[0], y: b[1], width: b[2] - b[0], height: b[5] - b[1]}; },
  };
}

async function press(page, cls, words) {
  let steady = false, again = false;
  for (const end = Date.now() + 10000 * SLOW; Date.now() < end;) {
    const now = await ui(page), el = now.get(cls, words, 'button'), tab = cls === 'pill' && now.list('pill')[0]?.attrs['data-fold'] === 'true' && now.list('tab')[0];
    const b = (tab || el) && await now.box(tab || el).catch(() => null);           // null: drawn again in the meantime
    if (!b) { await page.waitForTimeout(100); continue; }
    const at = [b.x + b.width / 2, b.y + b.height / 2], sure = 'data-sure' in (el?.attrs ?? {});
    if (tab) { await page.mouse.move(...at); await page.waitForTimeout(220); continue; }
    // It writes, so it must have been there a moment. The pointer is on it by then, and the pill does not fold.
    if (sure && !steady) { steady = true; await page.mouse.move(...at); await page.waitForTimeout(500); continue; }
    await page.mouse.click(...at); await page.waitForTimeout(120);
    if (again || !sure || !/had just moved/.test((await ui(page)).list('pill')[0]?.text ?? '')) return el;
    again = true; steady = false;                               // it had just moved: a person presses it again
  }
  throw new Error(`no button ${words} in .${cls}: ${JSON.stringify((await ui(page)).list(cls)[0]?.text ?? null)}`);
}

const pill = async page => ((await ui(page)).list('pill')[0] ?? {text: '(none)'}).text;

/** Press on a word of the page, as the owner would. */
async function clickWord(page, selector, word, {nth = 0, edge = 'end'} = {}) {
  const at = await page.evaluate(([selector, word, nth, edge]) => {
    const el = [...document.querySelectorAll(selector)].filter(e => e.textContent.includes(word))[nth];
    el.scrollIntoView({block: 'center', behavior: 'instant'});
    const walker = document.createTreeWalker(el, 4);
    let node;
    while ((node = walker.nextNode()) && !node.data.includes(word)) ;
    const r = document.createRange(), i = node.data.indexOf(word);
    r.setStart(node, i); r.setEnd(node, i + word.length);
    const b = r.getClientRects()[0];
    return {x: edge === 'end' ? b.right - .5 : b.left + .5, y: b.top + b.height / 2};
  }, [selector, word, nth, edge]);
  await page.waitForTimeout(80);
  await page.mouse.click(at.x, at.y);
  await page.waitForTimeout(80);
}

/** Replace one word by typing: double-click selects it. */
async function retype(page, selector, word, text, options = {}) {
  await clickWord(page, selector, word, {...options, edge: 'start'});
  for (const _ of word) await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.type(text);
}

/** A busy machine answers late: ask again for a while before saying no. */
async function until(test) {
  for (const end = Date.now() + 10000 * SLOW; ;) {
    const ok = await Promise.resolve().then(test).catch(() => false);
    if (ok || Date.now() > end) return ok;
    await new Promise(done => setTimeout(done, 250));
  }
}

module.exports = {freePort, until, SLOW, COMMAND, setup, browser, ui, press, pill, clickWord, retype};
