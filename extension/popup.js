'use strict';
const $ = id => document.getElementById(id);
const tr = redlineLanguage(navigator.language);
document.documentElement.lang = navigator.language.startsWith('fr') ? 'fr' : 'en';
for (const el of document.querySelectorAll('[data-label]')) el.textContent = tr(el.textContent);
$('review').addEventListener('click', async e => {
  if (e.isTrusted && !(await chrome.runtime.sendMessage({op:'review-link'}))?.ok) $('note').textContent = tr('Start the helper with redline start.');
});
(async () => {
  const [tab] = await chrome.tabs.query({active:true,currentWindow:true});
  const url = tab?.url && new URL(tab.url);
  if (!url || !/^https?:$/.test(url.protocol) || !/^(localhost|127\.0\.0\.1|\[::1\]|.+\.localhost)$/.test(url.hostname)) {
    $('site').textContent = tr('Local pages only');
    $('note').textContent = tr('Open an article on localhost to edit it.');
    return;
  }
  $('site').textContent = url.host;
  const ask = message => chrome.runtime.sendMessage({...message, origin:url.origin, path:url.pathname+url.search});
  const queue = await ask({op:'outbox-export'});
  if (queue?.items?.length) {
    $('export').hidden = false;
    $('export').addEventListener('click', async e => {
      if (!e.isTrusted) return;
      const data = await ask({op:'outbox-export'}), a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([JSON.stringify(data,null,2)], {type:'application/json'}));
      a.download = 'redline-device-edits.json'; a.click(); setTimeout(() => URL.revokeObjectURL(a.href),1000);
    });
  }
  const now = await ask({op:'hello'});
  if (!now || now.offline || now.refused) { $('note').textContent = tr('Start the helper with redline start.'); return; }
  // A tab opened before the extension was loaded has no editor in it yet.
  const page = await chrome.tabs.sendMessage(tab.id, {op:'status'}).catch(() => null);
  $('choice').hidden = false;
  $('edit').hidden = !page || now.policy === 'off';
  if (page?.on) $('edit').textContent = tr('Stop editing');
  $('edit').addEventListener('click', e => { if (e.isTrusted) chrome.tabs.sendMessage(tab.id, {op:'edit'}).finally(() => window.close()); });
  const mac = /mac/i.test(navigator.userAgentData?.platform || navigator.platform), key = $('key').querySelector('input');
  $('key').hidden = false;
  $('key').querySelector('span').textContent = tr('{0} saves and applies a changed block', mac ? '⌘A' : 'Ctrl+A');
  key.checked = !!(await chrome.storage.local.get('apply-key'))['apply-key'];
  key.addEventListener('change', e => { if (e.isTrusted) chrome.storage.local.set({'apply-key':key.checked}); });
  const input = [...document.querySelectorAll('input')].find(el => el.value === now.policy);
  if (input) input.checked = true;
  const saved = now.changes.filter(c => c.state === 'saved').length + now.away.reduce((sum,p) => sum+p.saved,0);
  $('note').textContent = !page ? tr('Reload the page to start redline here.') :
    !page.visible && now.policy === 'auto' ? tr('This page has little text, so redline stays hidden here.') : saved ? tr('{0} not sent', saved) : '';
  $('choice').addEventListener('change', async e => {
    if (!e.isTrusted) return;
    const value = e.target.value;
    await ask({op:'policy',value});
    chrome.tabs.sendMessage(tab.id,{op:'policy',value}).catch(() => { $('note').textContent = tr('Reload the page to see the change.'); });
  });
})();
