'use strict';
importScripts('outbox.js');
const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|[a-z0-9.-]+\.localhost)(:\d+)?$/i;
async function deliver(message) {
  // A file write belongs to one click. Never retry it on a timeout.
  const write = ['apply','apply-page','undo-run','redo-run'].includes(message.op);
  for (const again of [false, true]) {
    try {
      // The helper leaves this file only while it runs, with a new key at each start.
      const connection = await (await fetch(chrome.runtime.getURL('connection.json'), {cache:'no-store'})).json();
      const reply = await fetch(`http://127.0.0.1:${connection.port}/api`, {method: 'POST', credentials: 'omit',
        headers: {'Content-Type':'application/json','X-Redline-Key':connection.key}, body: JSON.stringify(message), signal: AbortSignal.timeout(write ? 30000 : 6000)});
      if (reply.status === 403 && !again) continue;             // it has just started again, and did nothing with this
      const data = await reply.json();
      return reply.ok ? data : {refused: data.error || 'refused', invalid:reply.status === 400};
    } catch { if (again || write) return {offline:true}; }
  }
}
const storage = {all: () => chrome.storage.local.get(null), set: (k,v) => chrome.storage.local.set({[k]:v}), remove: k => chrome.storage.local.remove(k)};
const box = redlineOutbox(storage, deliver, async (origin, path) => {
  const site = new URL(origin);
  const tabs = await chrome.tabs.query({url:site.protocol + '//' + site.hostname + '/*'}).catch(() => []);
  for (const tab of tabs) {
    if (!tab.url) continue;
    const target = new URL(tab.url);
    if (target.origin === origin && target.pathname + target.search === path)
      chrome.tabs.sendMessage(tab.id, {op:'synced'}).catch(() => {});
  }
});
chrome.alarms.create('retry', {periodInMinutes: 1});
chrome.alarms.onAlarm.addListener(() => box.flush());
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || !sender.url) return;
  const popup = sender.url === chrome.runtime.getURL('popup.html');
  if (popup && message.op === 'review-link') {
    deliver({op:'review-link'}).then(async r => { if (r.url) await chrome.tabs.create({url:r.url}); reply({ok:!!r.url}); }).catch(() => reply({ok:false}));
    return true;
  }
  if (message.op === 'review-link' || !popup && sender.frameId !== 0) return;
  const url = new URL(sender.url), origin = popup ? message.origin : url.origin;
  if (!LOCAL.test(origin)) { reply({refused:'local pages only'}); return; }
  // A site can go to its next page without loading it: the message says which one it is about.
  const path = popup || /^\//.test(message.path) ? message.path : url.pathname + url.search;
  // Only the top-level content script. These commands never enter the device queue.
  if (['apply','apply-page','undo-run','redo-run'].includes(message.op)) {
    if (popup) return;
    const {op, id, proof, edits, run_id} = message;
    box.call({op, origin, path, id, proof, edits, run_id}).then(reply, e => reply({refused:e.message}));
    return true;
  }
  // Only the worker sees the owner link. Forward selection hints, never commands or credentials.
  if (!popup && ['open-queue','open-diff','open-edits'].includes(message.op)) {
    const {ids, revisions, agent_id, merge} = message;
    const hint = message.op === 'open-diff' ? 'run=' + encodeURIComponent(message.id) :
      message.op === 'open-edits' ? 'edit=' + Number(message.id) :
      encodeURIComponent(JSON.stringify({ids, revisions, agent_id, merge}));
    deliver({op:'review-link'}).then(async r => {
      if (r.url) await chrome.tabs.create({url:r.url + '?' + hint});
      reply({ok:!!r.url});
    }).catch(() => reply({ok:false}));
    return true;
  }
  // For this tab only, until the browser closes: is editing on, and the block or the note that is open.
  const modeKey = 'edit-' + sender.tab?.id + '-' + origin, openKey = 'open-' + sender.tab?.id + '-' + origin + path;
  async function handle() {
    if (!popup && message.op === 'editing') {
      await chrome.storage.session.set({[modeKey]:message.value === true});
      return {};
    }
    if (!popup && message.op === 'keep-open') {
      await (message.value ? chrome.storage.session.set({[openKey]:message.value}) : chrome.storage.session.remove(openKey));
      return {};
    }
    const result = await box.call({...message, origin, path, ...(message.op === 'outbox-export' ? {onlyPage:!popup} : {})});
    if (!popup && message.op === 'local') {
      const kept = await chrome.storage.session.get([modeKey, openKey]);
      Object.assign(result, {editing:!!kept[modeKey], open:kept[openKey]});
    }
    return result;
  }
  handle().then(reply, e => reply({refused:e.message}));
  return true;
});
