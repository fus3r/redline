// Runs in the extension worker or in the script-isolated reading view.
'use strict';
/** The keys of the reading view, latest first. `redline open` puts one in the address, and this browser keeps it for that port.
 *  Any site can link here with a key of its own invention, so the one before it is kept until the helper has taken the new one. */
function redlineReader() {
  const kept = localStorage.getItem('redline-key') || 'none', [, key, place] = /^#redline=([\w-]+):?(.*)$/.exec(location.hash) ?? [];
  if (!key) return [kept];
  history.replaceState(null, '', location.pathname + location.search + (place && '#' + place));
  if (place) document.getElementById(decodeURIComponent(place))?.scrollIntoView();
  return [...new Set([key, kept])];
}
function redlineOutbox(storage, deliver, notify = () => {}) {
  const prefix = 'rl-q-', cache = 'rl-page-', words = 'rl-words-';
  const pageKey = m => cache + m.origin + m.path, wordsKey = m => words + m.origin + m.path;
  const choiceKey = m => 'rl-policy-' + m.origin.replace(/\/\/(127\.0\.0\.1|\[::1\])(?=:|$)/, '//localhost');       // one site, as for the helper
  const empty = {changes: [], away: [], listening: [], notes: [], policy: 'auto'};
  const waiting = new Set();                                   // for each answer on its way: what was delivered in the meantime
  let order = 0, written = 0, draining, storing = Promise.resolve();
  const entries = all => Object.entries(all).filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => a.localeCompare(b));
  const localId = m => m.id || 'local-' + m.token;
  function apply(state, m, change) {
    const id = localId(m);
    if (m.op === 'save' || m.op === 'drop') {
      state.changes = state.changes.filter(c => c.id !== id && c.client !== id && c.replaces !== id && (!change || c.id !== change.id));
      if (m.op === 'save') state.changes.push(change || {...m, id, state: 'saved', device: true, updated: Date.now() / 1000});
    }
  }
  async function local(m, received) {
    const all = await storage.all(), state = {...empty, ...all[pageKey(m)], ...received};
    state.policy = all[choiceKey(m)] || state.policy;
    state.wordings = all[wordsKey(m)] || {};
    const seen = new Set();                                    // the copy that a page left here can be older than what follows
    for (const [, item] of entries(all)) if (pageKey(item) === pageKey(m) && !(item.token && seen.has(item.token))) { seen.add(item.token); apply(state, item); }
    return state;
  }
  async function snapshot(m, state) {
    try {
      const k = pageKey(m);
      await storage.set(k, {...state, cachedAt: Date.now()});
      const all = await storage.all();
      const pages = Object.keys(all).filter(key => key.startsWith(cache)).sort((a,b) => all[b].cachedAt - all[a].cachedAt);
      for (const key of pages.slice(24)) await storage.remove(key);
    } catch { /* The helper holds this snapshot. Device edits take precedence in storage. */ }
  }
  async function drain() {
    const all = await storage.all(), seen = new Set();
    for (const [k, item] of entries(all)) {
      if (item.token && seen.has(item.token)) { await storage.remove(k); continue; }     // the page wrote it here too, as it was left
      seen.add(item.token);
      if (item.problem) continue;
      const result = await deliver(item);
      if (result?.invalid) {                                     // refused for good. Words are kept for the owner, a deletion is not
        if (item.op === 'save') await storage.set(k, {...item, problem:result.refused});
        else { await storage.remove(k); notify(item.origin, item.path); }
        continue;
      }
      if (!result || result.offline || result.refused) return result || {offline: true};
      for (const list of waiting) list.push([item, result.change]);
      const current = await storage.all();
      const state = {...empty, ...current[pageKey(item)]};
      apply(state, item, result.change);
      await snapshot(item, state);
      await storage.remove(k);
      notify(item.origin, item.path);
    }
    return {};
  }
  function flush() {
    if (!draining) {
      const work = globalThis.navigator?.locks ? navigator.locks.request('redline-outbox', drain) : drain();
      draining = work.catch(() => ({offline: true})).finally(() => { draining = null; });
    }
    return draining;
  }
  // Words typed into a suggestion and not sent yet. They never leave the device before the owner sends them.
  async function wording(m) {
    try {
      const k = wordsKey(m), kept = {...(await storage.all())[k]};
      if (typeof m.text === 'string') kept[m.id] = m.text.slice(0, 20000); else delete kept[m.id];
      if (Object.keys(kept).length) await storage.set(k, kept); else await storage.remove(k);
    } catch { /* The words stay in the open page. */ }
    return {};
  }
  /** Keep one write of the owner until the helper has it. The page can give the token, to speak of a new edit before the answer. */
  async function store(m) {
    const pending = m.id || m.depends_on ? entries(await storage.all()) : [];
    const previous = m.id && pending.find(([,v]) => v.problem && localId(v) === m.id && pageKey(v) === pageKey(m));
    if (previous && m.op === 'drop') { await storage.remove(previous[0]); return {}; }
    const token = previous ? previous[1].token : m.token ?? crypto.randomUUID();
    const item = previous ? {...m, id:previous[1].id, token} : {...m, token};
    // A reopened worker can revise a queued edit in the same millisecond. Continue its sequence before adding the UUID.
    const stamp = prefix + String(Date.now()).padStart(16, '0') + '-';
    const last = pending.at(-1)?.[0];
    if (last?.startsWith(stamp)) order = Math.max(order, Number(last.slice(stamp.length, stamp.length + 9)));
    const key = previous ? previous[0] : stamp + String(++order).padStart(9, '0') + '-' + token;
    try { await storage.set(key, item); }
    catch {
      // Cached helper snapshots are replaceable. Pending author edits are not.
      try {
        for (const k of Object.keys(await storage.all())) if (k.startsWith(cache)) await storage.remove(k);
        await storage.set(key,item);
      } catch { return {refused:'Device storage is full or unavailable.'}; }
    }
    // A draft may already be draining an older snapshot without this save.
    if (draining) draining.then(result => { if (!result.offline && !result.refused) flush(); });
    else void flush();
    return m.op === 'save' ? {change: {...m, id: localId(item), state: 'saved', updated: Date.now()/1000, device: true}} : {};
  }
  async function call(m) {
    if (m.op === 'local') return local(m);
    if (m.op === 'wording') return wording(m);
    if (m.op === 'policy' && ['auto', 'on', 'off'].includes(m.value)) {       // this browser keeps the choice, the helper has a copy for the next one
      await storage.set(choiceKey(m), m.value);
      void deliver(m);
      return {};
    }
    if (m.op === 'outbox-export') {
      const items = entries(await storage.all()).map(([, item]) => item);
      return {items: m.onlyPage ? items.filter(v => pageKey(v) === pageKey(m)) : items};
    }
    if (m.op === 'save' || m.op === 'drop' || m.op === 'draft') {
      const stored = storing.then(() => store(m));                // one at a time, in the order they came
      storing = stored.catch(() => {});
      return stored;
    }
    if (m.op === 'poll' && m.flush || ['send','again','undo','decision','queue','preview','revise'].includes(m.op)) {
      const outstanding = await flush();
      if (outstanding.offline || outstanding.refused) return outstanding;
      // A save may have arrived after the drain took its snapshot.
      if (entries(await storage.all()).some(([,v]) => !v.problem)) {
        const more = await flush();
        if (more.offline || more.refused) return more;
      }
    }
    const write = ['apply', 'apply-page', 'undo-run', 'redo-run'].includes(m.op);       // sent once and never kept for later
    if (m.op === 'hello' || m.op === 'poll' || write) {
      const meanwhile = [], writes = written;
      waiting.add(meanwhile);
      const result = await deliver(m);
      if (write) written++;
      if (!result || result.offline || result.refused) { waiting.delete(meanwhile); return write ? result : {...await local(m), offline: true}; }
      const all = await storage.all(), previous = all[pageKey(m)] || {}, chosen = all[choiceKey(m)];
      const state = {...previous, ...result};
      waiting.delete(meanwhile);
      for (const [item, change] of meanwhile) {                  // the helper may have answered before it had these
        const there = change && state.changes?.find(c => c.id === change.id);
        if (pageKey(item) === pageKey(m) && state.changes && !(there?.updated >= change?.updated)) apply(state, item, change);
      }
      if (chosen && result.policy && result.policy !== chosen) void deliver({...m, op: 'policy', value: chosen});
      if (write || writes === written) await snapshot(m, {...state, applied: undefined});       // or this answer is older than a write
      if (m.op === 'hello' && result.changes) {                  // forget the words of a suggestion that was settled elsewhere
        for (const id of Object.keys((await storage.all())[wordsKey(m)] || {}))
          if (!result.changes.some(c => String(c.id) === id && c.proposal?.state === 'pending')) await wording({...m, id, text:null});
      }
      void flush();
      return local(m,state);
    }
    if (m.op === 'send' && entries(await storage.all()).some(([,v]) =>
      v.problem && v.origin === m.origin && (v.folder || '') === (m.folder || '') && (!m.ids || m.ids.includes(v.id)))) {
      return {refused:'Review the waiting edits on this device.', invalid:true};
    }
    return deliver(m);
  }
  return {call, flush};
}
